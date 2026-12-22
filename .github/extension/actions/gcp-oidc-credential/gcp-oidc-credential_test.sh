#!/bin/bash

# Tests gcp-oidc-credential.sh with stub kubectl and refresher.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMP_DIR="$(mktemp -d)"
readonly TEMP_DIR
trap 'rm -rf "${TEMP_DIR}"' EXIT
readonly PROVIDER="projects/123456789012/locations/global/workloadIdentityPools/radius-github/providers/github"

# The script finds the refresher relative to its action path.
mkdir -p "${TEMP_DIR}/actions/gcp-oidc-credential" "${TEMP_DIR}/scripts" "${TEMP_DIR}/bin" "${TEMP_DIR}/tmp"
cp "${SCRIPT_DIR}/gcp-oidc-credential.sh" "${TEMP_DIR}/actions/gcp-oidc-credential/"
cat >"${TEMP_DIR}/scripts/refresh-gcp-oidc-token.sh" <<'STUB'
printf 'refresh %s %s\n' "$*" "${GCP_OIDC_AUDIENCE}" >>"${CALLS}"
[[ "${REFRESH_FAILS:-}" != 1 ]]
STUB
cat >"${TEMP_DIR}/bin/kubectl" <<'STUB'
#!/bin/bash
printf 'kubectl %s\n' "$*" >>"${CALLS}"
STUB
chmod +x "${TEMP_DIR}/bin/kubectl"

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

reset() {
    rm -f "${TEMP_DIR}/tmp/"* "${TEMP_DIR}/calls" "${TEMP_DIR}/output"
    touch "${TEMP_DIR}/calls" "${TEMP_DIR}/output"
}

run() {
    PATH="${TEMP_DIR}/bin:${PATH}" CALLS="${TEMP_DIR}/calls" RUNNER_TEMP="${TEMP_DIR}/tmp" \
        GITHUB_OUTPUT="${TEMP_DIR}/output" GITHUB_ACTION_PATH="${TEMP_DIR}/actions/gcp-oidc-credential" \
        bash "${TEMP_DIR}/actions/gcp-oidc-credential/gcp-oidc-credential.sh"
}

test_projects_the_token_and_writes_the_configuration() {
    reset
    GCP_WORKLOAD_IDENTITY_PROVIDER="${PROVIDER}" run >/dev/null
    grep -qx "refresh --prepare https://iam.googleapis.com/${PROVIDER}" "${TEMP_DIR}/calls" || fail "token not minted for the provider"
    grep -q 'kubectl patch deployment ucp -n radius-system' "${TEMP_DIR}/calls" || fail "ucp not patched"
    grep -q '"mountPath":"/var/run/secrets/radius/gcp"' "${TEMP_DIR}/calls" || fail "token not mounted"
    grep -q 'kubectl rollout status deployment/ucp' "${TEMP_DIR}/calls" || fail "rollout not awaited"
    local config="${TEMP_DIR}/tmp/gcp-credential.json"
    [[ "$(jq -r .audience "${config}")" == "//iam.googleapis.com/${PROVIDER}" ]] || fail "wrong STS audience"
    [[ "$(jq -r .credential_source.file "${config}")" == /var/run/secrets/radius/gcp/token ]] || fail "wrong token file"
    [[ "$(jq -r .type "${config}")" == external_account ]] || fail "wrong credential type"
    [[ "$(jq -r 'keys | join(",")' "${config}")" == audience,credential_source,subject_token_type,token_url,type ]] ||
        fail "the configuration must hold no other fields"
    grep -qx "credential-file=${config}" "${TEMP_DIR}/output" || fail "credential-file output missing"
    grep -qx "oidc-audience=https://iam.googleapis.com/${PROVIDER}" "${TEMP_DIR}/output" || fail "oidc-audience output missing"
}

test_refuses_a_malformed_provider_before_any_change() {
    local provider
    for provider in "" "projects/1/locations/global/workloadIdentityPools/p/providers/g" \
        "${PROVIDER}\"},{\"x\":\"" "projects/p/locations/global/workloadIdentityPools/radius-github/providers/github"; do
        reset
        GCP_WORKLOAD_IDENTITY_PROVIDER="${provider}" run >/dev/null 2>&1 && fail "accepted '${provider}'"
        [[ ! -s "${TEMP_DIR}/calls" ]] || fail "changed something for '${provider}'"
    done
}

test_stops_when_the_token_is_unavailable() {
    reset
    REFRESH_FAILS=1 GCP_WORKLOAD_IDENTITY_PROVIDER="${PROVIDER}" run >/dev/null 2>&1 && fail "passed without a token"
    ! grep -q kubectl "${TEMP_DIR}/calls" || fail "patched ucp without a token"
}

test_projects_the_token_and_writes_the_configuration
test_refuses_a_malformed_provider_before_any_change
test_stops_when_the_token_is_unavailable
echo "PASS: gcp-oidc-credential"
