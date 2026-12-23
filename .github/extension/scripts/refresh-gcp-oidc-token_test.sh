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
case "$*" in
    *sts.example*)
        request="$(cat)"
        printf '%s\n' "${request}" >>"${STS_REQUESTS_FILE}"
        if [[ "${STS_FAIL:-}" == 1 ]]; then echo '{"error":"invalid_grant"}'; else printf '{"access_token":"gke-%s"}\n' "${count}"; fi
        ;;
    *) printf '{"value":"token-%s"}\n' "${count}" ;;
esac
STUB

cat >"${TEMP_DIR}/bin/kubectl" <<'STUB'
#!/bin/bash
set -euo pipefail
case "${1:-}" in
    config) cat "${KUBECTL_VIEW_FILE}"; exit 0 ;;
    create)
        line="$*"
        for argument in "$@"; do
            case "${argument}" in
                --from-file=*)
                    spec="${argument#--from-file=}"
                    line="${line} [${spec%%=*}: $(tr '\n' '|' <"${spec#*=}")]"
                    ;;
            esac
        done
        printf '%s\n' "${line}" >>"${KUBECTL_CREATE_FILE}"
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
    export STS_REQUESTS_FILE="${TEMP_DIR}/sts.log"
    touch "${CURL_ARGS_FILE}" "${KUBECTL_CREATE_FILE}" "${KUBECTL_APPLY_FILE}" "${STS_REQUESTS_FILE}"
}

run() {
    PATH="${TEMP_DIR}/bin:${PATH}" \
        ACTIONS_ID_TOKEN_REQUEST_TOKEN=request-token \
        ACTIONS_ID_TOKEN_REQUEST_URL="https://token.actions.example/token?api-version=2.0" \
        GCP_OIDC_REFRESH_INTERVAL_SECONDS=1 GCP_STS_URL=https://sts.example/v1/token \
        RUNNER_TEMP="${TEMP_DIR}" \
        bash "${SCRIPT}" "$@"
}

test_prepare_writes_the_token_for_the_provider_audience() {
    reset
    GCP_OIDC_AUDIENCE="${AUDIENCE}" run --prepare >/dev/null
    grep -qF -- "--data-urlencode audience=${AUDIENCE}" "${CURL_ARGS_FILE}" ||
        fail "the token was not requested for the provider audience"
    grep -qF 'secret generic gcp-oidc-token --namespace radius-system' "${KUBECTL_CREATE_FILE}" ||
        fail "the gcp-oidc-token Secret was not written"
    grep -qF -- '--from-file=token=' "${KUBECTL_CREATE_FILE}" || fail "the token must come from a file, not the command line"
    grep -qF '[token: token-1]' "${KUBECTL_CREATE_FILE}" || fail "the token was not written to the gcp-oidc-token Secret"
    ! grep -q target-kubeconfig "${KUBECTL_CREATE_FILE}" || fail "a kind or runner target got a GKE token"
}

test_watch_refreshes_the_requested_number_of_times() {
    reset
    GCP_OIDC_AUDIENCE="${AUDIENCE}" run --watch 2 >/dev/null
    [[ "$(cat "${CURL_COUNT_FILE}")" == "2" ]] || fail "expected two refreshes"
    grep -qF '[token: token-2]' "${KUBECTL_CREATE_FILE}" || fail "the second token was not written"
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

gke_kubeconfig() {
    printf 'apiVersion: v1\n' >"${TEMP_DIR}/target-kubeconfig"
    printf '%s' "$1" >"${TEMP_DIR}/view"
    export KUBECTL_VIEW_FILE="${TEMP_DIR}/view"
}

test_gke_refresh_writes_a_new_access_token_to_the_target_secret() {
    reset
    gke_kubeconfig https://34.1.2.3
    RADIUS_GKE_CLUSTER=demo RADIUS_TARGET_KUBECONFIG="${TEMP_DIR}/target-kubeconfig" \
        GCP_OIDC_AUDIENCE="${AUDIENCE}" run --prepare >/dev/null || fail "GKE refresh failed"
    [[ "$(jq -r .subjectToken "${STS_REQUESTS_FILE}")" == token-1 ]] || fail "the new GitHub token was not exchanged"
    [[ "$(jq -r .audience "${STS_REQUESTS_FILE}")" == "//${AUDIENCE#https://}" ]] || fail "wrong STS audience"
    grep -qF 'secret generic target-kubeconfig --namespace radius-system' "${KUBECTL_CREATE_FILE}" || fail "target-kubeconfig not written"
    grep -qF '[token: gke-2]' "${KUBECTL_CREATE_FILE}" || fail "the access token was not the Secret's token key"
    grep -qF 'token: gke-2|    tokenFile: /etc/radius/target-kubeconfig/token|' "${KUBECTL_CREATE_FILE}" ||
        fail "the kubeconfig does not carry the token and the pods' token file"
    grep -qF 'server: https://34.1.2.3' "${TEMP_DIR}/target-kubeconfig" || fail "the runner's kubeconfig was not replaced"
    grep -qF 'token: gke-2' "${TEMP_DIR}/target-kubeconfig" || fail "the runner's kubeconfig has an old token"
}

test_gke_refresh_fails_when_sts_refuses() {
    reset
    gke_kubeconfig https://34.1.2.3
    if STS_FAIL=1 RADIUS_GKE_CLUSTER=demo RADIUS_TARGET_KUBECONFIG="${TEMP_DIR}/target-kubeconfig" \
        GCP_OIDC_AUDIENCE="${AUDIENCE}" run --prepare >/dev/null 2>&1; then
        fail "a refused exchange must fail --prepare"
    fi
    ! grep -q target-kubeconfig "${KUBECTL_CREATE_FILE}" || fail "wrote a kubeconfig without a token"
}

test_gke_refresh_needs_the_connected_kubeconfig() {
    reset
    gke_kubeconfig ""
    if RADIUS_GKE_CLUSTER=demo RADIUS_TARGET_KUBECONFIG="${TEMP_DIR}/missing" \
        GCP_OIDC_AUDIENCE="${AUDIENCE}" run --prepare >/dev/null 2>&1; then
        fail "refreshed without a kubeconfig"
    fi
    if RADIUS_GKE_CLUSTER=demo RADIUS_TARGET_KUBECONFIG="${TEMP_DIR}/target-kubeconfig" \
        GCP_OIDC_AUDIENCE="${AUDIENCE}" run --prepare >/dev/null 2>&1; then
        fail "refreshed a kubeconfig without a server"
    fi
    [[ ! -s "${CURL_ARGS_FILE}" ]] || fail "requested a token before checking the kubeconfig"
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
test_gke_refresh_writes_a_new_access_token_to_the_target_secret
test_gke_refresh_fails_when_sts_refuses
test_gke_refresh_needs_the_connected_kubeconfig
test_refuses_an_unknown_mode
echo "PASS: refresh-gcp-oidc-token"
