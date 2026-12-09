#!/usr/bin/env bash

# Tests aws-fingerprint-key.sh with fake oras and kubectl on PATH. The fake
# registry keeps manifests and digest-checked blobs per repository, and the fake
# cluster keeps one Secret and the key IDs a restored control-plane database
# holds, so each case runs the script's real restore and save across fresh
# control planes that share one registry, the way workflow runs do.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
readonly SCRIPT="${SCRIPT_DIR}/aws-fingerprint-key.sh"
TEST_ROOT="$(mktemp -d)"
readonly TEST_ROOT
trap 'rm -rf "${TEST_ROOT}"' EXIT

readonly REPO=ghcr.io/octo/app-radius-state-dev-123456789abc
readonly TAG=radius-state-aws-fingerprint-key
readonly TYPE=application/vnd.radius.aws-fingerprint-key.v1

fail() {
    echo "FAIL: ${CURRENT_TEST}: $*" >&2
    exit 1
}

mkdir -p "${TEST_ROOT}/bin"

cat >"${TEST_ROOT}/bin/oras" <<'ORAS'
#!/usr/bin/env bash
# Fake oras: a registry of one repository under $FAKE_REGISTRY.
set -euo pipefail
printf 'oras' >>"${FAKE_LOG}"
printf ' %q' "$@" >>"${FAKE_LOG}"
printf '\n' >>"${FAKE_LOG}"
if [[ "$1" == push ]]; then
    command=push
    shift
else
    command="$1 $2"
    shift 2
fi
plain=false artifact_type="" output="" args=()
while (($#)); do
    case "$1" in
        --plain-http) plain=true ;;
        --artifact-type) artifact_type="$2"; shift ;;
        --output) output="$2"; shift ;;
        *) args+=("$1") ;;
    esac
    shift
done
[[ "${plain}" == "${FAKE_EXPECT_PLAIN_HTTP:-false}" ]] || { echo "unexpected --plain-http=${plain}" >&2; exit 9; }
[[ ",${FAKE_ORAS_FAIL:-}," != *",${command// /-},"* ]] || { echo "Error: ${command} failed: 503 Service Unavailable" >&2; exit 1; }
repository_of() { [[ "$1" == "${FAKE_REPO}"* ]] || { echo "Error: ${1}: not found" >&2; exit 1; }; }
case "${command}" in
    "repo tags")
        repository_of "${args[0]}"
        [[ "${args[0]}" == "${FAKE_REPO}" ]] || { echo "Error: repository name not known to registry" >&2; exit 1; }
        count="$(cat "${FAKE_REGISTRY}/tag-lists" 2>/dev/null || echo 0)"
        echo $((count + 1)) >"${FAKE_REGISTRY}/tag-lists"
        # Another run saves a key once this run has looked.
        if [[ -n "${FAKE_RACE_AFTER_LISTS:-}" && "${count}" -ge "${FAKE_RACE_AFTER_LISTS}" ]]; then
            printf '{}' >"${FAKE_REGISTRY}/manifests/${FAKE_TAG}"
        fi
        ls "${FAKE_REGISTRY}/manifests"
        ;;
    "manifest fetch")
        repository_of "${args[0]}"
        tag="${args[0]##*:}"
        [[ -f "${FAKE_REGISTRY}/manifests/${tag}" ]] || { echo "Error: ${args[0]}: not found" >&2; exit 1; }
        cat "${FAKE_REGISTRY}/manifests/${tag}"
        ;;
    "blob fetch")
        repository_of "${args[0]}"
        digest="${args[0]##*@sha256:}"
        [[ -f "${FAKE_REGISTRY}/blobs/${digest}" ]] || { echo "Error: ${args[0]}: not found" >&2; exit 1; }
        # Like oras, refuse content that doesn't match its digest.
        [[ "$(sha256sum <"${FAKE_REGISTRY}/blobs/${digest}" | cut -d' ' -f1)" == "${digest}" ]] ||
            { echo "Error: digest mismatch" >&2; exit 1; }
        cp "${FAKE_REGISTRY}/blobs/${digest}" "${output}"
        ;;
    "push")
        repository_of "${args[0]}"
        tag="${args[0]##*:}"
        file="${args[1]%%:*}" media_type="${args[1]#*:}"
        [[ -f "${file}" ]] || { echo "Error: ${file}: no such file" >&2; exit 1; }
        content="${file}"
        if [[ -n "${FAKE_PUSH_OTHER_CONTENT:-}" ]]; then
            content="$(mktemp)"
            printf '%s' "${FAKE_PUSH_OTHER_CONTENT}" >"${content}"
        fi
        digest="$(sha256sum <"${content}" | cut -d' ' -f1)"
        cp "${content}" "${FAKE_REGISTRY}/blobs/${digest}"
        jq -n --arg type "${artifact_type}" --arg media "${media_type}" --arg digest "sha256:${digest}" \
            --arg title "${file}" --argjson size "$(wc -c <"${content}")" '{
                schemaVersion: 2,
                mediaType: "application/vnd.oci.image.manifest.v1+json",
                artifactType: $type,
                layers: [{mediaType: $media, digest: $digest, size: $size,
                          annotations: {"org.opencontainers.image.title": $title}}]
            }' >"${FAKE_REGISTRY}/manifests/${tag}"
        echo "Pushed [registry] ${args[0]}"
        ;;
    *) echo "fake oras: unsupported ${command}" >&2; exit 2 ;;
esac
ORAS

cat >"${TEST_ROOT}/bin/kubectl" <<'KUBECTL'
#!/usr/bin/env bash
# Fake kubectl: one control plane under $FAKE_CLUSTER.
set -euo pipefail
printf 'kubectl' >>"${FAKE_LOG}"
printf ' %q' "$@" >>"${FAKE_LOG}"
printf '\n' >>"${FAKE_LOG}"
case "$*" in
    "create namespace radius-system --dry-run=client -o yaml")
        printf 'apiVersion: v1\nkind: Namespace\nmetadata:\n  name: radius-system\n' ;;
    "apply -f -")
        cat >/dev/null
        echo "namespace/radius-system created" ;;
    "create -f -")
        secret="$(cat)"
        name="$(jq -r .metadata.name <<<"${secret}")"
        if [[ -f "${FAKE_CLUSTER}/secret.json" ]]; then
            echo "Error from server (AlreadyExists): secrets \"${name}\" already exists" >&2
            exit 1
        fi
        printf '%s' "${secret}" >"${FAKE_CLUSTER}/secret.json"
        echo "secret/${name} created" ;;
    "get secret radius-aws-fingerprint-key -n radius-system -o jsonpath={.data.key}")
        [[ -f "${FAKE_CLUSTER}/secret.json" ]] || { echo 'Error from server (NotFound): secrets "radius-aws-fingerprint-key" not found' >&2; exit 1; }
        jq -j .data.key "${FAKE_CLUSTER}/secret.json" ;;
    "get pods -n radius-system -l app.kubernetes.io/name=database -o jsonpath={.items[0].metadata.name}")
        [[ -f "${FAKE_CLUSTER}/no-database" ]] || printf 'database-0' ;;
    "exec -n radius-system database-0 -- psql -U radius -d ucp -AtX -v ON_ERROR_STOP=1 -c "*)
        [[ ! -f "${FAKE_CLUSTER}/psql-fails" ]] || { echo 'psql: error: connection refused' >&2; exit 2; }
        cat "${FAKE_CLUSTER}/key-ids" 2>/dev/null || true ;;
    *) echo "fake kubectl: unsupported $*" >&2; exit 2 ;;
esac
KUBECTL
cat >"${TEST_ROOT}/bin/gh" <<'GH'
#!/usr/bin/env bash
# Fake gh api: one GitHub account and its state package. Like the REST API, a
# package is found only under the path for the account's type.
set -euo pipefail
printf 'gh' >>"${FAKE_LOG}"
printf ' %q' "$@" >>"${FAKE_LOG}"
printf '\n' >>"${FAKE_LOG}"
[[ "$1 $3" == "api --jq" && -n "${GH_TOKEN:-}" ]] || { echo "fake gh: unsupported $*" >&2; exit 2; }
[[ -z "${FAKE_GH_FAIL:-}" ]] || { echo "gh: Server Error (HTTP 502)" >&2; exit 1; }
type="${FAKE_GH_ACCOUNT_TYPE:-User}"
scope=users
[[ "${type}" == Organization ]] && scope=orgs
case "$2" in
    users/octo) jq -nr --arg type "${type}" '$type' ;;
    "${scope}/octo/packages/container/${FAKE_REPO#ghcr.io/octo/}")
        jq -nr --arg visibility "${FAKE_GH_VISIBILITY-private}" '$visibility' ;;
    *) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
esac
GH
chmod +x "${TEST_ROOT}/bin/oras" "${TEST_ROOT}/bin/kubectl" "${TEST_ROOT}/bin/gh"

export PATH="${TEST_ROOT}/bin:${PATH}"
export FAKE_TAG="${TAG}" GH_TOKEN=fake-token

# A new environment: an empty package with only the canvas bootstrap tag.
new_environment() {
    CURRENT_TEST="$1"
    export FAKE_REGISTRY="${TEST_ROOT}/${CURRENT_TEST}/registry"
    mkdir -p "${FAKE_REGISTRY}/manifests" "${FAKE_REGISTRY}/blobs"
    printf '{}' >"${FAKE_REGISTRY}/manifests/bootstrap"
    RUN=0
    unset FAKE_ORAS_FAIL FAKE_RACE_AFTER_LISTS FAKE_PUSH_OTHER_CONTENT FAKE_EXPECT_PLAIN_HTTP \
        RADIUS_ARCHIVE_PLAIN_HTTP GITHUB_ACTIONS FAKE_GH_FAIL FAKE_GH_ACCOUNT_TYPE FAKE_GH_VISIBILITY
    export RADIUS_STATE_REGISTRY="${REPO}" RADIUS_STATE_ARCHIVE=radius-state FAKE_REPO="${REPO}"
    new_run
}

# A workflow run: a fresh control plane and runner.
new_run() {
    RUN=$((RUN + 1))
    local dir="${TEST_ROOT}/${CURRENT_TEST}/run${RUN}"
    mkdir -p "${dir}/cluster" "${dir}/temp"
    export FAKE_CLUSTER="${dir}/cluster" RUNNER_TEMP="${dir}/temp" FAKE_LOG="${dir}/commands"
    OUT="${dir}/out"
    : >"${FAKE_LOG}"
}

# The restored database has fingerprints made with these key IDs.
restored_key_ids() {
    printf '%s\n' "$@" >"${FAKE_CLUSTER}/key-ids"
}

run_script() {
    if bash "${SCRIPT}" "$1" >"${OUT}" 2>&1; then
        return 0
    fi
    return 1
}

# The deploy workflow restores before `rad install` and saves after `rad startup`.
deploy() {
    run_script restore || return 1
    run_script save
}

assert_output() {
    grep -qF -- "$1" "${OUT}" || fail "expected output '$1', got: $(cat "${OUT}")"
}

key_file() { echo "${RUNNER_TEMP}/radius-aws-fingerprint-key/key"; }

key_id_of() {
    { printf 'radius-aws-fingerprint-key\0'; base64 -d <"$1"; } | sha256sum | cut -c1-12
}

saved_key() {
    local digest
    digest="$(jq -r '.layers[0].digest | ltrimstr("sha256:")' "${FAKE_REGISTRY}/manifests/${TAG}")"
    cat "${FAKE_REGISTRY}/blobs/${digest}"
}

push_count() { grep -c '^oras push' "${FAKE_LOG}" || true; }

assert_no_secret() {
    [[ ! -f "${FAKE_CLUSTER}/secret.json" ]] || fail "a Secret was created"
}

assert_not_saved() {
    [[ ! -f "${FAKE_REGISTRY}/manifests/${TAG}" ]] || fail "a key was saved"
}

# The key never reaches a command line or the log.
assert_key_hidden() {
    local key
    key="$(tr -d '\n' <"$(key_file)")"
    if grep -qF -- "${key}" "${FAKE_LOG}"; then fail "the key was passed as a command argument"; fi
    if grep -v '^::add-mask::' "${OUT}" | grep -qF -- "${key}"; then fail "the key was printed"; fi
}

# Saves a key file as the tag, the way the script does.
save_tag() {
    local file="$1"
    shift
    (cd "$(dirname "${file}")" && oras push "$@" "${REPO}:${TAG}" "$(basename "${file}"):${TYPE}" >/dev/null)
}

test_first_deploy_generates_and_saves_a_key() {
    new_environment first-deploy
    run_script restore || fail "restore failed: $(cat "${OUT}")"
    assert_output "has no saved AWS fingerprint key"
    [[ "$(wc -c <"$(key_file)")" -eq 44 && "$(base64 -d <"$(key_file)" | wc -c)" -eq 32 ]] ||
        fail "the new key is not 32 random bytes"
    jq -e --arg key "$(cat "$(key_file)")" '
        .metadata.name == "radius-aws-fingerprint-key" and .metadata.namespace == "radius-system" and
        .metadata.labels["app.kubernetes.io/managed-by"] == "Helm" and
        .metadata.annotations["meta.helm.sh/release-name"] == "radius" and
        .metadata.annotations["meta.helm.sh/release-namespace"] == "radius-system" and
        .immutable == true and .type == "Opaque" and .data == {key: $key}' \
        "${FAKE_CLUSTER}/secret.json" >/dev/null || fail "the Secret is not one the chart reuses"
    assert_not_saved

    run_script save || fail "save failed: $(cat "${OUT}")"
    assert_output "Saved AWS fingerprint key $(key_id_of "$(key_file)")"
    jq -e --arg type "${TYPE}" '.artifactType == $type and (.layers | length) == 1' \
        "${FAKE_REGISTRY}/manifests/${TAG}" >/dev/null || fail "the saved manifest is wrong"
    [[ "$(saved_key)" == "$(cat "$(key_file)")" ]] || fail "the saved key differs"
    assert_key_hidden
}

# The regression: a redeploy into a fresh control plane gives UCP the key that
# made the saved fingerprints, so it can tell the write-only values are
# unchanged and doesn't send them again.
test_redeploy_after_a_fresh_restore_keeps_the_key() {
    new_environment fresh-restore
    deploy || fail "first deploy failed: $(cat "${OUT}")"
    local first_key id
    first_key="$(cat "$(key_file)")"
    id="$(key_id_of "$(key_file)")"

    new_run
    run_script restore || fail "restore failed: $(cat "${OUT}")"
    assert_output "Restored AWS fingerprint key ${id}"
    [[ "$(jq -r .data.key "${FAKE_CLUSTER}/secret.json")" == "${first_key}" ]] ||
        fail "the fresh control plane got another key"
    restored_key_ids "${id}"
    run_script save || fail "save failed: $(cat "${OUT}")"
    assert_output "AWS fingerprint key ${id} is already saved"
    [[ "$(push_count)" -eq 0 ]] || fail "a saved key was pushed again"
    assert_key_hidden
}

test_lost_key_with_fingerprints_fails_without_saving() {
    new_environment lost-key
    run_script restore || fail "restore failed: $(cat "${OUT}")"
    restored_key_ids 0123456789ab
    run_script save && fail "a new key was accepted for fingerprints made with another key"
    assert_output "made with key 0123456789ab, but this environment has no saved key"
    assert_output "Nothing was deployed"
    assert_output "An environment deployed before Radius saved this key can't get it back. To fix it, delete the environment's AWS applications, then deploy again."
    assert_not_saved
    [[ "$(push_count)" -eq 0 ]] || fail "the new key was pushed"
}

test_saved_key_that_did_not_make_the_fingerprints_fails() {
    new_environment replaced-key
    deploy || fail "first deploy failed: $(cat "${OUT}")"
    local id
    id="$(key_id_of "$(key_file)")"
    new_run
    run_script restore || fail "restore failed: $(cat "${OUT}")"
    restored_key_ids "${id}" 0123456789ab fedcba987654
    run_script save && fail "fingerprints made with another key were accepted"
    assert_output "made with key 0123456789ab,fedcba987654, but this environment's saved key is ${id}"
    assert_output "Otherwise delete the environment's AWS applications, then deploy again."
}

# An environment whose state predates the saved key, with no AWS write-only
# values, starts saving one.
test_state_without_fingerprints_saves_a_new_key() {
    new_environment no-fingerprints
    printf '{}' >"${FAKE_REGISTRY}/manifests/radius-state"
    run_script restore || fail "restore failed: $(cat "${OUT}")"
    restored_key_ids
    run_script save || fail "save failed: $(cat "${OUT}")"
    [[ "$(saved_key)" == "$(cat "$(key_file)")" ]] || fail "the key was not saved"
}

test_corrupted_keys_are_never_replaced() {
    local name content
    for name in short not-base64 two-lines unpadded empty; do
        case "${name}" in
            short) content="$(head -c 16 /dev/urandom | base64)" ;;
            not-base64) content="!$(head -c 32 /dev/urandom | base64 | cut -c2-)" ;;
            two-lines) content="$(head -c 32 /dev/urandom | base64)"$'\n'"$(head -c 32 /dev/urandom | base64)" ;;
            unpadded) content="$(head -c 32 /dev/urandom | base64 | tr -d '=')" ;;
            empty) content="" ;;
        esac
        new_environment "corrupted-${name}"
        printf '%s' "${content}" >"${TEST_ROOT}/${CURRENT_TEST}/key"
        save_tag "${TEST_ROOT}/${CURRENT_TEST}/key" --artifact-type "${TYPE}"
        local before
        before="$(cat "${FAKE_REGISTRY}/manifests/${TAG}")"
        run_script restore && fail "a corrupted key was accepted"
        assert_output "is corrupted. Radius won't replace it"
        assert_no_secret
        [[ "$(cat "${FAKE_REGISTRY}/manifests/${TAG}")" == "${before}" ]] || fail "the corrupted key was replaced"
    done
}

test_tags_that_are_not_a_key_are_never_replaced() {
    local key="${TEST_ROOT}/key"
    head -c 32 /dev/urandom | base64 | tr -d '\n' >"${key}"

    new_environment wrong-type
    save_tag "${key}" --artifact-type application/vnd.oci.image.config.v1+json
    run_script restore && fail "an artifact of another type was accepted"
    assert_output "is not a saved AWS fingerprint key"
    assert_no_secret

    new_environment two-layers
    save_tag "${key}" --artifact-type "${TYPE}"
    jq '.layers += .layers' "${FAKE_REGISTRY}/manifests/${TAG}" >"${TEST_ROOT}/m" &&
        mv "${TEST_ROOT}/m" "${FAKE_REGISTRY}/manifests/${TAG}"
    run_script restore && fail "a manifest with two layers was accepted"
    assert_output "is not a saved AWS fingerprint key"

    new_environment oversized
    head -c 2048 /dev/urandom | base64 | tr -d '\n' >"${TEST_ROOT}/big"
    save_tag "${TEST_ROOT}/big" --artifact-type "${TYPE}"
    run_script restore && fail "an oversized key was accepted"
    assert_output "is not a saved AWS fingerprint key"
    assert_no_secret
}

test_registry_failures_fail_before_install() {
    new_environment list-fails
    export FAKE_ORAS_FAIL=repo-tags
    run_script restore && fail "a tag listing failure was taken as no saved key"
    assert_output "Could not list the tags of ${REPO}"
    assert_no_secret
    [[ ! -f "$(key_file)" ]] || fail "a key was generated"

    new_environment blob-fails
    local key="${TEST_ROOT}/key"
    head -c 32 /dev/urandom | base64 | tr -d '\n' >"${key}"
    save_tag "${key}" --artifact-type "${TYPE}"
    export FAKE_ORAS_FAIL=blob-fetch
    run_script restore && fail "an unreadable key was accepted"
    assert_output "Could not read the saved AWS fingerprint key"
    assert_no_secret

    new_environment manifest-fails
    save_tag "${key}" --artifact-type "${TYPE}"
    export FAKE_ORAS_FAIL=manifest-fetch
    run_script restore && fail "an unreadable manifest was accepted"
    assert_output "Could not read the saved AWS fingerprint key"
}

test_existing_secret_fails_restore() {
    new_environment existing-secret
    printf '{}' >"${FAKE_CLUSTER}/secret.json"
    run_script restore && fail "an existing Secret was overwritten"
    assert_output "AlreadyExists"
}

test_save_failures_deploy_nothing() {
    new_environment replaced-by-chart
    run_script restore || fail "restore failed"
    jq '.data.key = "b3RoZXI="' "${FAKE_CLUSTER}/secret.json" >"${TEST_ROOT}/s" && mv "${TEST_ROOT}/s" "${FAKE_CLUSTER}/secret.json"
    run_script save && fail "a replaced Secret was accepted"
    assert_output "Radius replaced the AWS fingerprint key"
    assert_not_saved

    new_environment secret-missing
    run_script restore || fail "restore failed"
    rm "${FAKE_CLUSTER}/secret.json"
    run_script save && fail "a missing Secret was accepted"
    assert_output "Could not read the radius-aws-fingerprint-key Secret"

    new_environment no-database
    run_script restore || fail "restore failed"
    touch "${FAKE_CLUSTER}/no-database"
    run_script save && fail "save passed without a database"
    assert_output "Could not find the control-plane database"
    assert_not_saved

    new_environment psql-fails
    run_script restore || fail "restore failed"
    touch "${FAKE_CLUSTER}/psql-fails"
    run_script save && fail "save passed without reading the fingerprints"
    assert_output "Could not read the restored fingerprints"
    assert_not_saved

    new_environment push-fails
    run_script restore || fail "restore failed"
    export FAKE_ORAS_FAIL=push
    run_script save && fail "save passed without saving the key"
    assert_output "Could not save the AWS fingerprint key"

    new_environment pushed-other-content
    run_script restore || fail "restore failed"
    export FAKE_PUSH_OTHER_CONTENT=other
    run_script save && fail "save passed when the registry holds another key"
    assert_output "doesn't hold the AWS fingerprint key this run saved"

    new_environment not-restored
    run_script save && fail "save passed without a restored key"
    assert_output "setup-control-plane action needs aws-fingerprint-key"
}

# Another run saved a key after this one looked: never overwrite it.
test_save_never_overwrites_a_key_saved_meanwhile() {
    new_environment race
    export FAKE_RACE_AFTER_LISTS=1
    run_script restore || fail "restore failed: $(cat "${OUT}")"
    run_script save && fail "a key saved meanwhile was overwritten"
    assert_output "Another run saved an AWS fingerprint key"
    [[ "$(push_count)" -eq 0 ]] || fail "the key was pushed"
}

# Like `rad shutdown`, never save to a GHCR package that isn't private.
test_save_requires_a_private_package() {
    local visibility
    for visibility in public ""; do
        new_environment "visibility-${visibility:-unknown}"
        export FAKE_GH_VISIBILITY="${visibility}"
        run_script restore || fail "restore failed: $(cat "${OUT}")"
        run_script save && fail "a key was saved to a ${visibility:-unknown} package"
        assert_output "so the AWS fingerprint key wasn't saved. Make the package private"
        [[ "$(push_count)" -eq 0 ]] || fail "the key was pushed"
    done

    new_environment organization-internal
    export FAKE_GH_ACCOUNT_TYPE=Organization FAKE_GH_VISIBILITY=internal
    deploy || fail "an internal organization package was refused: $(cat "${OUT}")"
    grep -qF "gh api orgs/octo/packages/container/app-radius-state-dev-123456789abc --jq .visibility" "${FAKE_LOG}" ||
        fail "the organization package path was not read"

    new_environment bot-account
    export FAKE_GH_ACCOUNT_TYPE=Bot
    run_script restore || fail "restore failed"
    run_script save && fail "an unsupported account type was accepted"
    assert_output "unsupported type Bot"

    new_environment api-fails
    export FAKE_GH_FAIL=1
    run_script restore || fail "restore failed"
    run_script save && fail "save passed without reading the visibility"
    assert_output "Could not read the GitHub account octo"
    [[ "$(push_count)" -eq 0 ]] || fail "the key was pushed"

    new_environment local-registry
    export RADIUS_STATE_REGISTRY=localhost:5000/octo/state FAKE_REPO=localhost:5000/octo/state
    deploy || fail "a registry outside GHCR failed: $(cat "${OUT}")"
    if grep -q '^gh ' "${FAKE_LOG}"; then fail "GitHub was asked about a registry outside GHCR"; fi
}

test_configuration_errors() {
    new_environment no-registry
    export RADIUS_STATE_REGISTRY=""
    run_script restore && fail "an empty registry was accepted"
    assert_output "RADIUS_STATE_REGISTRY is not set"

    new_environment tagged-registry
    export RADIUS_STATE_REGISTRY="${REPO}:radius-state"
    run_script restore && fail "a registry with a tag was accepted"
    assert_output "is not a registry repository without a tag"

    new_environment bad-archive
    export RADIUS_STATE_ARCHIVE="bad/archive"
    run_script restore && fail "an archive name that can't make a tag was accepted"
    assert_output "can't name the tag"

    new_environment default-archive
    unset RADIUS_STATE_ARCHIVE
    deploy || fail "the default archive failed: $(cat "${OUT}")"
    [[ -f "${FAKE_REGISTRY}/manifests/radius-state-aws-fingerprint-key" ]] || fail "the default tag was not used"

    new_environment usage
    if bash "${SCRIPT}" upload >"${OUT}" 2>&1; then fail "an unknown command was accepted"; else
        [[ $? -eq 2 ]] || fail "an unknown command did not exit 2"
    fi
}

test_plain_http_reaches_every_registry_call() {
    new_environment plain-http
    export RADIUS_ARCHIVE_PLAIN_HTTP=true FAKE_EXPECT_PLAIN_HTTP=true
    deploy || fail "a plain-HTTP registry failed: $(cat "${OUT}")"
    new_run
    run_script restore || fail "a plain-HTTP restore failed: $(cat "${OUT}")"
}

test_the_key_is_masked_in_actions() {
    new_environment masked
    export GITHUB_ACTIONS=true
    run_script restore || fail "restore failed"
    [[ "$(grep -c '^::add-mask::' "${OUT}")" -eq 1 ]] || fail "the key was not masked once"
    grep -qxF "::add-mask::$(cat "$(key_file)")" "${OUT}" || fail "the mask is not the key"
    run_script save || fail "save failed"
    grep -qxF "::add-mask::$(cat "$(key_file)")" "${OUT}" || fail "save did not mask the key"
    assert_key_hidden
    [[ "$(stat -c %a "${RUNNER_TEMP}/radius-aws-fingerprint-key" 2>/dev/null ||
        stat -f %Lp "${RUNNER_TEMP}/radius-aws-fingerprint-key")" == 700 ]] || fail "the key directory is not private"
}

for test in $(declare -F | awk '{print $3}' | grep '^test_'); do
    "${test}"
    echo "ok - ${test}"
done
echo "PASS: aws-fingerprint-key"
