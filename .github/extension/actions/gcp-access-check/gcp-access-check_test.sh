#!/bin/bash

# Tests gcp-access-check.sh with a stub curl standing in for GitHub and Google.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT="${SCRIPT_DIR}/gcp-access-check.sh"
TEMP_DIR="$(mktemp -d)"
readonly TEMP_DIR
trap 'rm -rf "${TEMP_DIR}"' EXIT
readonly PROVIDER="projects/123456789012/locations/global/workloadIdentityPools/radius-github/providers/github"

mkdir -p "${TEMP_DIR}/bin"
cat >"${TEMP_DIR}/bin/curl" <<'STUB'
#!/bin/bash
set -euo pipefail
args="$*"
printf '%s\n' "${args}" >>"${CURL_LOG}"
case "${args}" in
    *github.example*) [[ "${GITHUB_FAILS:-}" == 1 ]] && exit 22; echo '{"value":"github-token"}' ;;
    *sts.example*)
        cat >"${STS_REQUEST}"
        if [[ "${STS_REFUSES:-}" == 1 ]]; then
            echo '{"error":"invalid_grant","error_description":"The audience in the token does not match"}'
        else
            echo '{"access_token":"access-token","token_type":"Bearer"}'
        fi ;;
    *storage.example*) printf '%s\n%s' '{"kind":"storage#buckets"}' "${STORAGE_STATUS:-200}" ;;
    *pubsub.example*)
        if [[ "${PUBSUB_STATUS:-200}" == 200 ]]; then printf '{}\n200'; else printf '{"error":{"message":"Permission denied"}}\n%s' "${PUBSUB_STATUS}"; fi ;;
    *) exit 7 ;;
esac
STUB
chmod +x "${TEMP_DIR}/bin/curl"

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

run() {
    : >"${TEMP_DIR}/curl.log"
    : >"${TEMP_DIR}/sts.json"
    env PATH="${TEMP_DIR}/bin:${PATH}" CURL_LOG="${TEMP_DIR}/curl.log" STS_REQUEST="${TEMP_DIR}/sts.json" \
        ACTIONS_ID_TOKEN_REQUEST_TOKEN=request ACTIONS_ID_TOKEN_REQUEST_URL="https://github.example/token?api-version=2.0" \
        GCP_STS_URL=https://sts.example/v1/token GCP_STORAGE_URL=https://storage.example/storage/v1 \
        GCP_PUBSUB_URL=https://pubsub.example/v1 GCP_PROJECT_ID=contoso-dev \
        GCP_WORKLOAD_IDENTITY_PROVIDER="${PROVIDER}" "$@" bash "${SCRIPT}" 2>&1
}

test_passes_when_sts_and_both_reads_succeed() {
    local output
    output="$(run)" || fail "expected success: ${output}"
    grep -qF "audience=https://iam.googleapis.com/${PROVIDER}" "${TEMP_DIR}/curl.log" || fail "wrong GitHub audience"
    [[ "$(jq -r .audience "${TEMP_DIR}/sts.json")" == "//iam.googleapis.com/${PROVIDER}" ]] || fail "wrong STS audience"
    [[ "$(jq -r .subjectToken "${TEMP_DIR}/sts.json")" == github-token ]] || fail "GitHub token not exchanged"
    grep -qF "Authorization: Bearer access-token https://storage.example/storage/v1/b?project=contoso-dev&maxResults=1" "${TEMP_DIR}/curl.log" ||
        fail "buckets not listed with the access token"
    grep -qF "https://pubsub.example/v1/projects/contoso-dev/topics?pageSize=1" "${TEMP_DIR}/curl.log" || fail "topics not listed"
    grep -qF '::add-mask::access-token' <<<"${output}" || fail "the access token was not masked"
}

test_names_the_sts_refusal() {
    local output
    output="$(run STS_REFUSES=1)" && fail "passed after STS refused"
    grep -qF 'The audience in the token does not match' <<<"${output}" || fail "STS's reason not shown: ${output}"
    ! grep -q storage.example "${TEMP_DIR}/curl.log" || fail "read Google without an access token"
}

test_names_a_missing_permission() {
    local output
    output="$(run PUBSUB_STATUS=403)" && fail "passed without Pub/Sub access"
    grep -qF 'list Pub/Sub topics in contoso-dev (HTTP 403): Permission denied' <<<"${output}" || fail "unclear error: ${output}"
    output="$(run STORAGE_STATUS=404)" && fail "passed without storage access"
    grep -qF 'Cloud Storage buckets in contoso-dev (HTTP 404)' <<<"${output}" || fail "unclear error: ${output}"
}

test_fails_without_a_github_token() {
    run GITHUB_FAILS=1 >/dev/null && fail "passed without a GitHub token"
    run ACTIONS_ID_TOKEN_REQUEST_TOKEN= >/dev/null && fail "passed without id-token: write"
    true
}

test_passes_when_sts_and_both_reads_succeed
test_names_the_sts_refusal
test_names_a_missing_permission
test_fails_without_a_github_token
echo "PASS: gcp-access-check"
