#!/bin/bash

# Tests refresh-gcp-oidc-token.sh without cloud or cluster access.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
readonly SCRIPT="${SCRIPT_DIR}/refresh-gcp-oidc-token.sh"
TEMP_DIR="$(mktemp -d)"
readonly TEMP_DIR
trap 'rm -rf "${TEMP_DIR}"' EXIT
readonly AUDIENCE="https://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/radius-github/providers/github"

mkdir -p "${TEMP_DIR}/bin"

cat >"${TEMP_DIR}/bin/curl" <<'STUB'
#!/bin/bash
set -euo pipefail
count=0
if [[ -f "${CURL_COUNT_FILE}" ]]; then
    count="$(cat "${CURL_COUNT_FILE}")"
fi
((count += 1))
printf '%s' "${count}" >"${CURL_COUNT_FILE}"
printf '%s\n' "$*" >>"${CURL_ARGS_FILE}"
if [[ "${CURL_FAIL:-}" == "1" ]]; then
    exit 22
fi
printf '{"value":"token-%s"}\n' "${count}"
STUB

cat >"${TEMP_DIR}/bin/kubectl" <<'STUB'
#!/bin/bash
set -euo pipefail
case "${1:-}" in
    create)
        printf '%s\n' "$*" >>"${KUBECTL_CREATE_FILE}"
        for argument in "$@"; do
            case "${argument}" in
                --from-literal=*) printf '%s\n' "${argument#*=}"; exit 0 ;;
            esac
        done
        exit 1
        ;;
    apply) cat >>"${KUBECTL_APPLY_FILE}"; exit 0 ;;
    *) printf 'unexpected kubectl %s\n' "$*" >&2; exit 1 ;;
esac
STUB
chmod +x "${TEMP_DIR}/bin/curl" "${TEMP_DIR}/bin/kubectl"

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

reset() {
    rm -f "${TEMP_DIR}"/*.log "${TEMP_DIR}/count"
    export CURL_COUNT_FILE="${TEMP_DIR}/count"
    export CURL_ARGS_FILE="${TEMP_DIR}/curl.log"
    export KUBECTL_CREATE_FILE="${TEMP_DIR}/create.log"
    export KUBECTL_APPLY_FILE="${TEMP_DIR}/apply.log"
    touch "${CURL_ARGS_FILE}" "${KUBECTL_CREATE_FILE}" "${KUBECTL_APPLY_FILE}"
}

run() {
    PATH="${TEMP_DIR}/bin:${PATH}" \
        ACTIONS_ID_TOKEN_REQUEST_TOKEN=request-token \
        ACTIONS_ID_TOKEN_REQUEST_URL="https://token.actions.example/token?api-version=2.0" \
        GCP_OIDC_REFRESH_INTERVAL_SECONDS=1 \
        bash "${SCRIPT}" "$@"
}

test_prepare_writes_the_token_for_the_provider_audience() {
    reset
    GCP_OIDC_AUDIENCE="${AUDIENCE}" run --prepare >/dev/null
    grep -qF -- "--data-urlencode audience=${AUDIENCE}" "${CURL_ARGS_FILE}" ||
        fail "the token was not requested for the provider audience"
    grep -q 'secret generic gcp-oidc-token --namespace radius-system --from-literal=token=token-1' "${KUBECTL_CREATE_FILE}" ||
        fail "the token was not written to the gcp-oidc-token Secret"
}

test_watch_refreshes_the_requested_number_of_times() {
    reset
    GCP_OIDC_AUDIENCE="${AUDIENCE}" run --watch 2 >/dev/null
    [[ "$(cat "${CURL_COUNT_FILE}")" == "2" ]] || fail "expected two refreshes"
    grep -q 'token=token-2' "${KUBECTL_CREATE_FILE}" || fail "the second token was not written"
}

test_prepare_fails_when_github_returns_no_token() {
    reset
    if CURL_FAIL=1 GCP_OIDC_AUDIENCE="${AUDIENCE}" run --prepare >/dev/null 2>&1; then
        fail "a failed token request must fail --prepare"
    fi
    [[ ! -s "${KUBECTL_CREATE_FILE}" ]] || fail "nothing may be written after a failed request"
}

test_refuses_an_audience_that_is_not_a_workload_identity_provider() {
    local audience
    for audience in "" "sts.amazonaws.com" "https://iam.googleapis.com/projects/p/locations/global/workloadIdentityPools/x/providers/y" "${AUDIENCE}&x=1"; do
        reset
        if GCP_OIDC_AUDIENCE="${audience}" run --prepare >/dev/null 2>&1; then
            fail "audience '${audience}' was accepted"
        fi
        [[ ! -s "${CURL_ARGS_FILE}" ]] || fail "audience '${audience}' requested a token"
    done
}

test_refuses_an_unknown_mode() {
    reset
    local status=0
    GCP_OIDC_AUDIENCE="${AUDIENCE}" run --nope >/dev/null 2>&1 || status=$?
    [[ "${status}" == "2" ]] || fail "an unknown mode must exit 2, got ${status}"
}

test_prepare_writes_the_token_for_the_provider_audience
test_watch_refreshes_the_requested_number_of_times
test_prepare_fails_when_github_returns_no_token
test_refuses_an_audience_that_is_not_a_workload_identity_provider
test_refuses_an_unknown_mode
echo "PASS: refresh-gcp-oidc-token"
