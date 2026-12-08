#!/usr/bin/env bash

# Keeps the Radius AWS fingerprint key across the ephemeral control planes of
# an environment.
#
# UCP fingerprints write-only AWS values, such as passwords, with the key in the
# radius-aws-fingerprint-key Secret, so a redeploy can leave an unchanged value
# out. `rad shutdown` and `rad startup` don't save that Secret
# (radius-project/radius#14109), and the Helm chart generates a new key when it
# is missing, so every run would make the saved fingerprints useless and send
# those values to AWS again. Amazon MQ for RabbitMQ rejects that.
#
# The key is saved as its own tag in the environment's state package, next to
# the state archive, so it has the same access as the Terraform state that
# archive already holds, and is deleted with the package.
#
#   restore  Before `rad install`: create the Secret from the saved key, or from
#            a new key when none is saved. The chart reuses an existing Secret.
#   save     After `rad startup`: check that the Secret still has that key and
#            that the restored state has no fingerprints made with another key,
#            then save a new key. Run it before anything deploys.
#
# Reads RADIUS_STATE_REGISTRY, RADIUS_STATE_ARCHIVE (default radius-state),
# RADIUS_ARCHIVE_PLAIN_HTTP, RUNNER_TEMP, and, for save to GHCR, GH_TOKEN. The key only ever goes to files
# under RUNNER_TEMP, the Secret, and the registry; it is never printed or passed
# as a command argument.

set -euo pipefail

readonly NAMESPACE=radius-system
readonly SECRET_NAME=radius-aws-fingerprint-key
readonly RELEASE_NAME=radius
readonly ARTIFACT_TYPE=application/vnd.radius.aws-fingerprint-key.v1
readonly MIN_KEY_BYTES=32
readonly MAX_KEY_FILE_BYTES=1024

# Every fingerprint UCP saves records the ID of its key in keyId.
readonly FINGERPRINT_KEY_IDS_QUERY="
SELECT DISTINCT key_id
FROM resources,
     LATERAL (VALUES
       (resource_data->'properties'->'fingerprints'->>'keyId'),
       (resource_data->'properties'->'pendingFingerprints'->>'keyId')
     ) AS ids(key_id)
WHERE key_id IS NOT NULL AND key_id <> ''
ORDER BY key_id"

error() {
    echo "::error title=AWS fingerprint key::$*" >&2
    exit 1
}

configure() {
    registry="${RADIUS_STATE_REGISTRY:-}"
    [[ -n "${registry}" ]] ||
        error "RADIUS_STATE_REGISTRY is not set, so the AWS fingerprint key can't be saved with the Radius state. Rerun environment setup in Radius canvas."
    [[ "${registry}" =~ ^[a-z0-9.:-]+(/[a-z0-9._-]+)+$ ]] ||
        error "RADIUS_STATE_REGISTRY is not a registry repository without a tag."

    local archive="${RADIUS_STATE_ARCHIVE:-radius-state}"
    tag="${archive}-aws-fingerprint-key"
    [[ "${tag}" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$ ]] ||
        error "RADIUS_STATE_ARCHIVE can't name the tag of the AWS fingerprint key."
    ref="${registry}:${tag}"

    key_dir="${RUNNER_TEMP:?RUNNER_TEMP is not set}/radius-aws-fingerprint-key"
    oras_flags=()
    if [[ "${RADIUS_ARCHIVE_PLAIN_HTTP:-}" =~ ^[Tt][Rr][Uu][Ee]$ ]]; then
        oras_flags+=(--plain-http)
    fi
}

# Hides the key in the job log if anything ever prints it.
mask_key() {
    if [[ "${GITHUB_ACTIONS:-}" == true ]]; then
        printf '::add-mask::%s\n' "$(<"${key_dir}/key")"
    fi
}

# A key is one line of padded base64 that decodes to at least 32 bytes, the
# shortest key UCP accepts.
valid_key_file() {
    local file="$1" bytes
    [[ -f "${file}" && "$(wc -c <"${file}")" -le "${MAX_KEY_FILE_BYTES}" ]] || return 1
    [[ "$(grep -c '' "${file}")" -eq 1 ]] || return 1
    LC_ALL=C grep -qxE '([A-Za-z0-9+/]{4})+([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?|([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)' "${file}" ||
        return 1
    bytes="$(base64 -d <"${file}" | wc -c)" || return 1
    [[ "${bytes}" -ge "${MIN_KEY_BYTES}" ]]
}

# The ID UCP gives the key (ucp/aws.NewFingerprintKey): the first 12 hex digits
# of the SHA-256 of the Secret name, a NUL byte, and the key.
key_id() {
    { printf '%s\0' "${SECRET_NAME}"; base64 -d <"${key_dir}/key"; } | sha256sum | cut -c1-12
}

# Lists the registry's tags rather than reading the key's tag, so a missing key
# can't be mistaken for a registry or sign-in failure.
key_is_saved() {
    local tags
    if ! tags="$(oras repo tags "${oras_flags[@]}" "${registry}")"; then
        error "Could not list the tags of ${registry}, so it isn't known whether this environment has a saved AWS fingerprint key. Check that the workflow is signed in to the registry and can read the package, then rerun."
    fi
    grep -qxF "${tag}" <<<"${tags}"
}

fetch_saved_key() {
    local manifest digest
    if ! manifest="$(oras manifest fetch "${oras_flags[@]}" "${ref}")"; then
        error "Could not read the saved AWS fingerprint key ${ref}. Check registry access, then rerun."
    fi
    if ! digest="$(jq -er --arg type "${ARTIFACT_TYPE}" --argjson max "${MAX_KEY_FILE_BYTES}" '
        select(.artifactType == $type and (.layers | length) == 1) |
        .layers[0] |
        select(.size <= $max and (.digest | test("^sha256:[0-9a-f]{64}$"))) |
        .digest' <<<"${manifest}")"; then
        error "${ref} is not a saved AWS fingerprint key. Radius won't replace it, because the restored state may have fingerprints made with the saved key. Restore the original tag, or delete the environment's AWS applications and then the tag to start over with a new key."
    fi
    if ! oras blob fetch "${oras_flags[@]}" --output "$1" "${registry}@${digest}" >/dev/null; then
        error "Could not read the saved AWS fingerprint key ${ref}. Check registry access, then rerun."
    fi
}

# Like `rad shutdown` does for the state archive, save to GHCR only when the
# package is private or internal. GH_TOKEN reads the GitHub Packages API.
require_private_package() {
    [[ "${registry}" == ghcr.io/* ]] || return 0
    local path="${registry#ghcr.io/}" owner package account scope visibility
    owner="${path%%/*}"
    package="$(jq -rn --arg name "${path#*/}" '$name | @uri')"
    if ! account="$(gh api "users/${owner}" --jq .type)"; then
        error "Could not read the GitHub account ${owner}, so the visibility of ${registry} can't be checked. Nothing was deployed."
    fi
    case "${account}" in
        Organization) scope=orgs ;;
        User) scope=users ;;
        *) error "GitHub account ${owner} has unsupported type ${account}. Nothing was deployed." ;;
    esac
    if ! visibility="$(gh api "${scope}/${owner}/packages/container/${package}" --jq .visibility)"; then
        error "Could not read the visibility of ${registry}, so the AWS fingerprint key wasn't saved. Nothing was deployed."
    fi
    case "${visibility}" in
        private | internal) ;;
        *) error "${registry} is ${visibility:-of unknown visibility}, so the AWS fingerprint key wasn't saved. Make the package private, then rerun. Nothing was deployed." ;;
    esac
}

restore() {
    configure
    rm -rf "${key_dir}"
    mkdir -m 700 "${key_dir}"

    if key_is_saved; then
        fetch_saved_key "${key_dir}/key"
        valid_key_file "${key_dir}/key" ||
            error "The saved AWS fingerprint key ${ref} is corrupted. Radius won't replace it, because the restored state may have fingerprints made with the saved key. Restore the original tag, or delete the environment's AWS applications and then the tag to start over with a new key."
        mask_key
        echo "Restored AWS fingerprint key $(key_id) from ${ref}."
    else
        head -c "${MIN_KEY_BYTES}" /dev/urandom | base64 | tr -d '\n' >"${key_dir}/key"
        touch "${key_dir}/unsaved"
        mask_key
        echo "${ref} has no saved AWS fingerprint key, so this run uses new key $(key_id). A deploy saves it after checking the restored state."
    fi

    kubectl create namespace "${NAMESPACE}" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
    # The chart reuses an existing Secret of this name. The Helm ownership
    # labels let `rad install` take it over instead of refusing to install.
    jq -n --rawfile key "${key_dir}/key" \
        --arg name "${SECRET_NAME}" --arg namespace "${NAMESPACE}" --arg release "${RELEASE_NAME}" '{
            apiVersion: "v1",
            kind: "Secret",
            metadata: {
                name: $name,
                namespace: $namespace,
                labels: {
                    "app.kubernetes.io/name": "ucp",
                    "app.kubernetes.io/part-of": "radius",
                    "app.kubernetes.io/managed-by": "Helm"
                },
                annotations: {
                    "meta.helm.sh/release-name": $release,
                    "meta.helm.sh/release-namespace": $namespace
                }
            },
            type: "Opaque",
            immutable: true,
            data: { key: ($key | rtrimstr("\n")) }
        }' | kubectl create -f - >/dev/null
}

save() {
    configure
    valid_key_file "${key_dir}/key" ||
        error "No AWS fingerprint key was restored in this job. The setup-control-plane action needs aws-fingerprint-key: \"true\"."
    mask_key
    local id cluster_key="${key_dir}/cluster-key"
    id="$(key_id)"

    if ! kubectl get secret "${SECRET_NAME}" -n "${NAMESPACE}" -o jsonpath='{.data.key}' >"${cluster_key}"; then
        error "Could not read the ${SECRET_NAME} Secret from the control plane."
    fi
    if ! cmp -s <(tr -d '\n' <"${key_dir}/key") "${cluster_key}"; then
        rm -f "${cluster_key}"
        error "Radius replaced the AWS fingerprint key ${id} that this run restored, so it can't check write-only AWS values. Nothing was deployed."
    fi
    rm -f "${cluster_key}"

    local pod ids others
    if ! pod="$(kubectl get pods -n "${NAMESPACE}" -l app.kubernetes.io/name=database -o jsonpath='{.items[0].metadata.name}')" ||
        [[ -z "${pod}" ]]; then
        error "Could not find the control-plane database, so the restored fingerprints can't be checked. Nothing was deployed."
    fi
    if ! ids="$(kubectl exec -n "${NAMESPACE}" "${pod}" -- psql -U radius -d ucp -AtX -v ON_ERROR_STOP=1 -c "${FINGERPRINT_KEY_IDS_QUERY}")"; then
        error "Could not read the restored fingerprints from the control-plane database. Nothing was deployed."
    fi
    others="$(grep -vxF "${id}" <<<"${ids}" | grep . | paste -sd ',' - || true)"
    if [[ -n "${others}" ]]; then
        local problem="The restored Radius state has fingerprints of write-only AWS values, such as passwords, made with key ${others}"
        local risk="A deploy would send those values to AWS again, and some services, such as Amazon MQ for RabbitMQ, reject that. Nothing was deployed."
        if [[ -f "${key_dir}/unsaved" ]]; then
            error "${problem}, but this environment has no saved key at ${ref}. ${risk} An environment deployed before Radius saved this key can't get it back. To fix it, delete the environment's AWS applications, then deploy again. If you deleted the saved key, push the original back to ${ref} instead."
        fi
        error "${problem}, but this environment's saved key is ${id}. ${risk} If ${ref} was replaced, push the original back. Otherwise delete the environment's AWS applications, then deploy again."
    fi

    if [[ ! -f "${key_dir}/unsaved" ]]; then
        echo "The restored state has no fingerprints made with another key; AWS fingerprint key ${id} is already saved."
        return 0
    fi
    require_private_package
    # Never overwrite a key another run saved after this one looked.
    if key_is_saved; then
        error "Another run saved an AWS fingerprint key to ${ref} while this run was starting. Nothing was deployed; rerun to use the saved key."
    fi
    if ! (cd "${key_dir}" && oras push "${oras_flags[@]}" --artifact-type "${ARTIFACT_TYPE}" "${ref}" "key:${ARTIFACT_TYPE}" >/dev/null); then
        error "Could not save the AWS fingerprint key to ${ref}. Nothing was deployed. Check that the workflow can push to the package, then rerun."
    fi
    fetch_saved_key "${key_dir}/pushed-key"
    if ! cmp -s "${key_dir}/key" "${key_dir}/pushed-key"; then
        rm -f "${key_dir}/pushed-key"
        error "${ref} doesn't hold the AWS fingerprint key this run saved. Nothing was deployed; rerun to use the saved key."
    fi
    rm -f "${key_dir}/pushed-key" "${key_dir}/unsaved"
    echo "Saved AWS fingerprint key ${id} to ${ref}."
}

case "${1:-}" in
    restore) restore ;;
    save) save ;;
    *)
        echo "usage: $0 restore|save" >&2
        exit 2
        ;;
esac
