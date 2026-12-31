#!/bin/bash

# Tests plugin-cloud.sh with stub rad, kubectl, curl, and bicep commands.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT="${SCRIPT_DIR}/plugin-cloud.sh"
DIGEST="sha256:$(printf 'a%.0s' {1..64})"
COMMIT="$(printf 'b%.0s' {1..40})"
readonly DIGEST COMMIT
TEMP_DIR="$(mktemp -d)"
readonly TEMP_DIR
trap 'rm -rf "${TEMP_DIR}"' EXIT

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

mkdir -p "${TEMP_DIR}/bin" "${TEMP_DIR}/home/.rad/bin"
cat >"${TEMP_DIR}/bin/kubectl" <<'STUB'
#!/bin/bash
case "$*" in
    *"config view"*) cat "${KUBECONFIG_JSON}" ;;
    "get pods -n radius-system"*) printf '%s' "${DATABASE_POD-database-0}" ;;
    *"psql -U radius -d dynamic_rp"*) [[ -z "${DATABASE_DOWN:-}" ]] || exit 2; printf '%s' "${LEFTOVERS:-}" ;;
    *"psql -U radius"*) ;;
    *"can-i create deployments.apps"*) echo "${CAN_DEPLOY:-yes}" ;;
    *"can-i"*) echo "${CAN_MANAGE_GATEWAY:-no}" ;;
    *) exit 1 ;;
esac
STUB
cat >"${TEMP_DIR}/bin/rad" <<'STUB'
#!/bin/bash
printf '%s\n' "$*" >>"${RAD_LOG}"
case "$*" in
    "env show"*) [[ "${ENV_EXISTS:-}" == 1 ]] || exit 1 ;;
    "resource-type show Radius.Messaging/queues") exit 1 ;;
    "credential register"*)
        for arg in "$@"; do
            [[ "${arg}" == *=* ]] && { printf '%s:' "${arg%%=*}"; cat "${arg#*=}"; echo; } >>"${RAD_LOG}.fields"
        done
        ;;
esac
exit 0
STUB
cat >"${TEMP_DIR}/bin/curl" <<'STUB'
#!/bin/bash
url="" out=""
while (($#)); do
    case "$1" in
        https://*) url="$1" ;;
        -o) out="$2"; shift ;;
    esac
    shift
done
printf '%s\n' "${url}" >>"${CURL_LOG}"
printf "'Radius.Messaging/queues': {\n  source: 'localhost:5012/recipes/queues:test'\n}\n'Radius.Storage/objectStorage' : {}\n" >"${out}"
STUB
cat >"${TEMP_DIR}/home/.rad/bin/bicep" <<'STUB'
#!/bin/bash
while (($#)); do
    if [[ "$1" == --outfile ]]; then cp "${PACK_JSON}" "$2"; fi
    shift
done
STUB
chmod +x "${TEMP_DIR}/bin/"* "${TEMP_DIR}/home/.rad/bin/bicep"
printf 'radius_contrib_pin_kube_recipes() { :; }\n' >"${TEMP_DIR}/catalog.sh"
cat >"${TEMP_DIR}/pack.json" <<'JSON'
{"parameters": {"containerImagesRegistry": {"type": "string"}},
 "resources": {"pack": {"type": "Radius.Core/recipePacks@2025-08-01-preview",
  "properties": {"name": "fabrikam-kubernetes", "properties": {"recipes": {
   "Radius.Messaging/queues": {}, "Radius.Storage/objectStorage": {}}}}}}}
JSON

reset() {
    rm -rf "${TEMP_DIR}/run"
    mkdir -p "${TEMP_DIR}/run/app"
    : >"${TEMP_DIR}/rad.log"
    : >"${TEMP_DIR}/curl.log"
    rm -f "${TEMP_DIR}/rad.log.fields"
    cat >"${TEMP_DIR}/run/secrets.json" <<'JSON'
{"RADIUS_CLOUD_FIELD_ACCESS_KEY": "access value", "RADIUS_CLOUD_FIELD_SECRET_KEY": "line 1\nline 2", "RADIUS_CLOUD_KUBECONFIG": "kubeconfig text"}
JSON
    printf '{"clusters":[{"cluster":{"server":"%s"}}],"users":[{"user":{"token":"t"}}]}' \
        "${1:-https://apps.fabrikam.example:6443}" >"${TEMP_DIR}/kubeconfig.json"
}

run() {
    local mode="$1"
    shift
    env -i PATH="${TEMP_DIR}/bin:${PATH}" HOME="${TEMP_DIR}/home" RUNNER_TEMP="${TEMP_DIR}/run" \
        RAD_LOG="${TEMP_DIR}/rad.log" CURL_LOG="${TEMP_DIR}/curl.log" PACK_JSON="${TEMP_DIR}/pack.json" \
        KUBECONFIG_JSON="${TEMP_DIR}/kubeconfig.json" GITHUB_OUTPUT="${TEMP_DIR}/run/output" \
        RADIUS_TARGET_KUBECONFIG="${TEMP_DIR}/run/kubeconfig" SECRETS_FILE="${TEMP_DIR}/run/secrets.json" \
        RADIUS_CONTRIB_CATALOG_HELPER="${TEMP_DIR}/catalog.sh" \
        REPOSITORY_PRIVATE=true RUNNER_KIND=self-hosted \
        RADIUS_CLOUD=fabrikam RADIUS_CLOUD_IMAGE="localhost:5012/plugin-fabrikam@${DIGEST}" \
        RADIUS_CLOUD_SCOPE=projects/demo/regions/region-1 RADIUS_CLOUD_CREDENTIAL=apiKey \
        RADIUS_CLOUD_CREDENTIAL_FIELDS=access_key,secret_key KUBERNETES_NAMESPACE=shop "$@" \
        bash "${SCRIPT}" "${mode}"
}

rejects() {
    local output what="$1"
    shift
    if output="$(run check "$@" 2>&1)"; then
        fail "accepted ${what}"
    fi
    grep -q '::error::' <<<"${output}" || fail "no annotation for ${what}: ${output}"
}

mode_of() {
    stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"
}

test_check_writes_the_key_and_kubeconfig() {
    reset
    local output
    output="$(run check 2>&1)"
    [[ "$(cat "${TEMP_DIR}/run/radius-plugin-cloud/fields/secret_key")" == $'line 1\nline 2' ]] || fail "the key was changed"
    [[ "$(mode_of "${TEMP_DIR}/run/radius-plugin-cloud/fields/secret_key")" == 600 ]] || fail "others can read the key"
    [[ "$(mode_of "${TEMP_DIR}/run/kubeconfig")" == 600 ]] || fail "others can read the kubeconfig"
    [[ ! -e "${TEMP_DIR}/run/secrets.json" ]] || fail "the collected secrets were left behind"
    [[ "${output}" != *"access value"* && "${output}" != *"line 1"* ]] || fail "printed a key"
}

test_check_refuses_bad_settings() {
    local value
    reset
    for value in "" azure radius Fabrikam 'fab;rm' $'fabrikam\nx'; do rejects "cloud ${value}" "RADIUS_CLOUD=${value}"; done
    for value in localhost:5012/plugin-fabrikam:latest "--env@${DIGEST}" "ghcr.io/a b@${DIGEST}" "ghcr.io/a\$(id)@${DIGEST}"; do
        rejects "image ${value}" "RADIUS_CLOUD_IMAGE=${value}"
    done
    # shellcheck disable=SC2016
    for value in projects 'projects/$(id)' projects/../regions/x projects/a/regions "projects/a b"; do
        rejects "scope ${value}" "RADIUS_CLOUD_SCOPE=${value}"
    done
    for value in "" "a,,b" "../a" "a b" "a=b"; do rejects "fields ${value}" "RADIUS_CLOUD_CREDENTIAL_FIELDS=${value}"; done
    rejects "namespace" KUBERNETES_NAMESPACE=Shop
    rejects "credential" "RADIUS_CLOUD_CREDENTIAL=api key"
    # shellcheck disable=SC2016
    for value in '[]' '{"endpoint":"https://x"}' '{"endpoint":"http://x/$(id)"}' '{"other":1}' '{"registry":{"from":"a:80"}}' '{}{}'; do
        rejects "test servers ${value}" "RADIUS_CLOUD_TEST_SERVERS=${value}"
    done
    rejects "a changed cloud" EXPECTED_CLOUD=contoso
}

test_check_refuses_a_self_hosted_runner_on_a_public_repository() {
    reset
    rejects "a public repository" REPOSITORY_PRIVATE=false
    rejects "an unknown visibility" REPOSITORY_PRIVATE=
    run check REPOSITORY_PRIVATE=false RUNNER_KIND=github-hosted >/dev/null || fail "refused a hosted runner"
}

test_check_names_the_missing_secret() {
    reset
    local output
    output="$(run check RADIUS_CLOUD_CREDENTIAL_FIELDS=access_key,user-id 2>&1)" && fail "accepted a missing secret"
    grep -q 'RADIUS_CLOUD_FIELD_USER_ID' <<<"${output}" || fail "didn't name the secret: ${output}"
    reset
    rejects "two fields with one secret" RADIUS_CLOUD_CREDENTIAL_FIELDS=access_key,access-key
    reset
    echo '{"RADIUS_CLOUD_FIELD_ACCESS_KEY":"a","RADIUS_CLOUD_FIELD_SECRET_KEY":"b"}' >"${TEMP_DIR}/run/secrets.json"
    rejects "no kubeconfig"
}

test_check_refuses_an_unusable_kubeconfig() {
    local server
    for server in https://127.0.0.1:6443 https://localhost:6443 http://apps.fabrikam.example ""; do
        reset "${server:- }"
        rejects "a kubeconfig for ${server}"
    done
    reset
    echo '{"clusters":[{"cluster":{"server":"https://a.example"}}],"users":[{"user":{"exec":{"command":"sh"}}}]}' >"${TEMP_DIR}/kubeconfig.json"
    rejects "a kubeconfig that runs a command"
    reset
    echo '{"clusters":[{"cluster":{"server":"https://a.example","certificate-authority":"/ca"}}],"users":[]}' >"${TEMP_DIR}/kubeconfig.json"
    rejects "a kubeconfig that names a file"
    reset
    rejects "a kubeconfig without access" CAN_DEPLOY=no
}

test_install_runs_the_plugin_and_deploys_the_pack() {
    reset
    run check >/dev/null
    run install ENVIRONMENT=demo APP_FILE="${TEMP_DIR}/run/app/app.bicep" BUILD_REGISTRY=ghcr.io/Contoso/Shop \
        ROUTES_GATEWAY_NAME=radius \
        "RADIUS_CLOUD_RECIPE_PACK=fabrikam/recipes//packs/fabrikam.bicep@${COMMIT}" >/dev/null
    grep -qx "cloud install localhost:5012/plugin-fabrikam@${DIGEST}" "${TEMP_DIR}/rad.log" || fail "the plugin wasn't run by digest"
    grep -q "^credential register cloud fabrikam --kind apiKey --file access_key=.* --file secret_key=" "${TEMP_DIR}/rad.log" ||
        fail "the credential wasn't registered"
    grep -q "^secret_key:line 1$" "${TEMP_DIR}/rad.log.fields" || fail "the credential has the wrong value"
    [[ ! -e "${TEMP_DIR}/run/radius-plugin-cloud/fields" ]] || fail "the key files were left behind"
    grep -qx "env create demo --kubernetes-namespace shop --cloud-scope fabrikam=projects/demo/regions/region-1" "${TEMP_DIR}/rad.log" ||
        fail "the environment wasn't created"
    grep -qx "https://raw.githubusercontent.com/fabrikam/recipes/${COMMIT}/packs/fabrikam.bicep" "${TEMP_DIR}/curl.log" ||
        fail "the pack wasn't read at its commit"
    grep -qx "https://raw.githubusercontent.com/fabrikam/recipes/${COMMIT}/Messaging/queues/queues.yaml" "${TEMP_DIR}/curl.log" ||
        fail "the missing type wasn't read at the pack's commit"
    grep -q "^resource-type create queues " "${TEMP_DIR}/rad.log" || fail "the missing type wasn't added"
    grep -q "^resource-type create objectStorage " "${TEMP_DIR}/rad.log" && fail "replaced a type Radius has"
    grep -q "^deploy .*/app/radius-recipe-pack.bicep --environment demo --parameters containerImagesRegistry=ghcr.io/contoso/shop$" "${TEMP_DIR}/rad.log" ||
        fail "the pack got the wrong parameters: $(cat "${TEMP_DIR}/rad.log")"
    grep -qx "provider-pack=fabrikam-kubernetes" "${TEMP_DIR}/run/output" || fail "the pack's name wasn't returned"
}

test_install_updates_a_restored_environment() {
    reset
    run check >/dev/null
    run install ENVIRONMENT=demo ENV_EXISTS=1 APP_FILE="${TEMP_DIR}/run/app/app.bicep" \
        "RADIUS_CLOUD_RECIPE_PACK=fabrikam/recipes//packs/fabrikam.bicep@${COMMIT}" >/dev/null
    grep -qx "env update demo --cloud-scope fabrikam=projects/demo/regions/region-1" "${TEMP_DIR}/rad.log" || fail "not updated"
}

# Radius drops a type added to a built-in namespace when it restarts, and then
# leaves that type's resources behind when it deletes an app.
test_install_for_a_delete_adds_the_missing_type_and_no_environment() {
    reset
    run check >/dev/null
    run install "RADIUS_CLOUD_RECIPE_PACK=fabrikam/recipes//packs/fabrikam.bicep@${COMMIT}" >/dev/null
    grep -q "^resource-type create queues " "${TEMP_DIR}/rad.log" || fail "the missing type wasn't added"
    grep -q "^resource-type create objectStorage " "${TEMP_DIR}/rad.log" && fail "replaced a type Radius has"
    grep -qE "^(env|deploy) " "${TEMP_DIR}/rad.log" && fail "changed an environment: $(cat "${TEMP_DIR}/rad.log")"
    return 0
}

test_check_says_whether_the_kubeconfig_manages_the_gateway() {
    reset
    run check >/dev/null
    [[ ! -e "${TEMP_DIR}/run/output" ]] || fail "a namespace's kubeconfig can't manage the Gateway"
    reset
    run check CAN_MANAGE_GATEWAY=yes >/dev/null
    grep -qx "manages-gateway=true" "${TEMP_DIR}/run/output" || fail "an admin's kubeconfig can"
}

test_install_refuses_a_bad_pack() {
    local value
    # shellcheck disable=SC2016
    for value in "" "fabrikam/recipes//packs/f.bicep@main" "fabrikam/recipes//../f.bicep@${COMMIT}" "fabrikam/recipes//a/../f.bicep@${COMMIT}" 'a/b//$(id).bicep@'"${COMMIT}"; do
        reset
        run install ENVIRONMENT=demo APP_FILE=app.bicep "RADIUS_CLOUD_RECIPE_PACK=${value}" >/dev/null 2>&1 && fail "accepted the pack ${value}"
        [[ ! -s "${TEMP_DIR}/rad.log" ]] || fail "ran rad for the pack ${value}"
    done
}

test_test_servers_change_the_registry_and_endpoint() {
    reset
    local servers='{"endpoint":"http://test-servers:30480","registry":{"from":"localhost:5012","to":"registry:5000"}}'
    run check "RADIUS_CLOUD_TEST_SERVERS=${servers}" >/dev/null
    grep -qx "plain-http-registry=registry:5000" "${TEMP_DIR}/run/output" || fail "the registry wasn't returned"
    run install "RADIUS_CLOUD_TEST_SERVERS=${servers}" GITHUB_STEP_SUMMARY="${TEMP_DIR}/run/summary" ENVIRONMENT=demo \
        APP_FILE="${TEMP_DIR}/run/app/app.bicep" "RADIUS_CLOUD_RECIPE_PACK=fabrikam/recipes//f.bicep@${COMMIT}" >/dev/null
    grep -qx "cloud install registry:5000/plugin-fabrikam@${DIGEST} --plain-http --env RADIUS_PLUGIN_CLOUD_ENDPOINT=http://test-servers:30480" \
        "${TEMP_DIR}/rad.log" || fail "the plugin wasn't pointed at the test servers: $(cat "${TEMP_DIR}/rad.log")"
    grep -q "'registry:5000/recipes/queues:test'" "${TEMP_DIR}/run/app/radius-recipe-pack.bicep" || fail "the pack kept the old registry"
    grep -q "not to the real cloud" "${TEMP_DIR}/run/summary" || fail "the summary doesn't say test servers were used"
}

test_check_deleted_fails_and_names_what_is_left() {
    reset
    run check-deleted APPLICATION=shop >/dev/null || fail "refused a complete delete"
    local output left="queues/jobs in the cloud as Fabrikam.Queues/Queue/jobs-1"
    output="$(run check-deleted APPLICATION=shop "LEFTOVERS=${left}" 2>&1)" && fail "passed with a resource left"
    grep -qF "Not deleted: ${left}" <<<"${output}" || fail "didn't name the resource: ${output}"
    run check-deleted APPLICATION=shop DATABASE_DOWN=1 >/dev/null 2>&1 && fail "passed without reading the records"
    run check-deleted APPLICATION=shop DATABASE_POD= >/dev/null 2>&1 && fail "passed without a database"
    run check-deleted "APPLICATION=shop' OR true" >/dev/null 2>&1 && fail "took a bad application name"
    return 0
}

# A registry can be local while the cloud is real.
test_install_says_where_the_calls_go() {
    local registry='"registry":{"from":"localhost:5012","to":"registry:5000"}' output
    reset
    run check >/dev/null
    output="$(run install "RADIUS_CLOUD_RECIPE_PACK=fabrikam/recipes//f.bicep@${COMMIT}" \
        "RADIUS_CLOUD_TEST_SERVERS={${registry}}" GITHUB_STEP_SUMMARY="${TEMP_DIR}/run/summary")"
    grep -q "go to the real cloud" <<<"${output}" || fail "didn't say the cloud is real: ${output}"
    grep -q "RADIUS_PLUGIN_CLOUD_ENDPOINT" "${TEMP_DIR}/rad.log" && fail "sent calls to an endpoint"
    [[ ! -e "${TEMP_DIR}/run/summary" ]] || fail "the summary says test servers were used"
}

test_forget_deletes_the_key_and_kubeconfig() {
    reset
    run check >/dev/null
    run forget
    [[ ! -e "${TEMP_DIR}/run/kubeconfig" && ! -e "${TEMP_DIR}/run/radius-plugin-cloud" ]] || fail "left the key or kubeconfig"
}

test_check_writes_the_key_and_kubeconfig
test_check_refuses_bad_settings
test_check_refuses_a_self_hosted_runner_on_a_public_repository
test_check_names_the_missing_secret
test_check_refuses_an_unusable_kubeconfig
test_install_runs_the_plugin_and_deploys_the_pack
test_install_updates_a_restored_environment
test_install_for_a_delete_adds_the_missing_type_and_no_environment
test_check_says_whether_the_kubeconfig_manages_the_gateway
test_install_refuses_a_bad_pack
test_test_servers_change_the_registry_and_endpoint
test_check_deleted_fails_and_names_what_is_left
test_install_says_where_the_calls_go
test_forget_deletes_the_key_and_kubeconfig
echo "PASS: plugin-cloud"
