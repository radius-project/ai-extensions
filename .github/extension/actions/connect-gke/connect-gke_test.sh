#!/bin/bash

# Tests connect-gke.sh with a stub curl standing in for GitHub, Google STS, and
# the GKE API, and a stub kubectl standing in for the cluster.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT="${SCRIPT_DIR}/connect-gke.sh"
TEMP_DIR="$(mktemp -d)"
readonly TEMP_DIR
trap 'rm -rf "${TEMP_DIR}"' EXIT
readonly PROVIDER="projects/123456789012/locations/global/workloadIdentityPools/radius-github/providers/github"
readonly RBAC_USER="principal://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/radius-github/subject/gh:42:dev"

REAL_KUBECTL="$(command -v kubectl || true)"
readonly REAL_KUBECTL
mkdir -p "${TEMP_DIR}/bin"
cat >"${TEMP_DIR}/bin/curl" <<'STUB'
#!/bin/bash
set -euo pipefail
args="$*"
printf '%s\n' "${args}" >>"${CURL_LOG}"
case "${args}" in
    *github.example*) echo '{"value":"github-token"}' ;;
    *sts.example*)
        cat >"${STS_REQUEST}"
        if [[ "${STS_REFUSES:-}" == 1 ]]; then echo '{"error":"invalid_grant","error_description":"unknown subject"}'; else echo '{"access_token":"gke-access-token"}'; fi ;;
    *container.example*) printf '%s\n%s' "$(cat "${CLUSTER_FILE}")" "${CLUSTER_STATUS:-200}" ;;
    *) exit 7 ;;
esac
STUB
cat >"${TEMP_DIR}/bin/kubectl" <<'STUB'
#!/bin/bash
set -euo pipefail
printf '%s\n' "$*" >>"${KUBECTL_LOG}"
case "$*" in
    *"auth whoami"*) printf '%s' "${GKE_USER:-principal://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/radius-github/subject/gh:42:dev}" ;;
    *"auth can-i"*) echo "${CAN_MANAGE:-yes}" ;;
    *version*) [[ "${UNREACHABLE:-}" != 1 ]] || { echo "Unable to connect to the server: dial tcp: i/o timeout" >&2; exit 1; } ;;
    *) exit 1 ;;
esac
STUB
chmod +x "${TEMP_DIR}/bin/curl" "${TEMP_DIR}/bin/kubectl"

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

cluster() {
    printf '%s' "$1" >"${TEMP_DIR}/cluster.json"
}

readonly IP_CLUSTER='{"name":"demo","endpoint":"34.1.2.3","masterAuth":{"clusterCaCertificate":"Q0EtREFUQQ=="},"autopilot":{"enabled":true}}'
readonly DNS_CLUSTER='{"name":"demo","endpoint":"34.1.2.3","masterAuth":{"clusterCaCertificate":"Q0E="},"controlPlaneEndpointsConfig":{"ipEndpointsConfig":{"enablePublicEndpoint":false},"dnsEndpointConfig":{"endpoint":"gke-abc.us-central1.gke.goog","allowExternalTraffic":true}}}'

run() {
    rm -rf "${TEMP_DIR}/work"
    : >"${TEMP_DIR}/curl.log"
    : >"${TEMP_DIR}/kubectl.log"
    : >"${TEMP_DIR}/github_env"
    env PATH="${TEMP_DIR}/bin:${PATH}" CURL_LOG="${TEMP_DIR}/curl.log" KUBECTL_LOG="${TEMP_DIR}/kubectl.log" \
        STS_REQUEST="${TEMP_DIR}/sts.json" CLUSTER_FILE="${TEMP_DIR}/cluster.json" GITHUB_ENV="${TEMP_DIR}/github_env" \
        ACTIONS_ID_TOKEN_REQUEST_TOKEN=request ACTIONS_ID_TOKEN_REQUEST_URL="https://github.example/token?api-version=2.0" \
        GCP_STS_URL=https://sts.example/v1/token GCP_CONTAINER_URL=https://container.example/v1 \
        RADIUS_TARGET_KUBECONFIG="${TEMP_DIR}/work/.radius-target-kubeconfig" \
        GCP_PROJECT_ID=contoso-dev GKE_CLUSTER=demo GKE_LOCATION=us-central1 \
        GCP_WORKLOAD_IDENTITY_PROVIDER="${PROVIDER}" GKE_RBAC_USER="${RBAC_USER}" RADIUS_GCP_FAKE=false \
        "$@" bash "${SCRIPT}" 2>&1
}

test_writes_a_bearer_kubeconfig_for_the_public_ip_endpoint() {
    local output kubeconfig="${TEMP_DIR}/work/.radius-target-kubeconfig"
    cluster "${IP_CLUSTER}"
    output="$(run)" || fail "expected success: ${output}"
    [[ "$(jq -r .audience "${TEMP_DIR}/sts.json")" == "//iam.googleapis.com/${PROVIDER}" ]] || fail "wrong STS audience"
    grep -qF "Authorization: Bearer gke-access-token https://container.example/v1/projects/contoso-dev/locations/us-central1/clusters/demo" \
        "${TEMP_DIR}/curl.log" || fail "the cluster was not described with the access token"
    grep -qF 'server: https://34.1.2.3' "${kubeconfig}" || fail "wrong server"
    grep -qF 'certificate-authority-data: Q0EtREFUQQ==' "${kubeconfig}" || fail "the cluster CA is missing"
    grep -qF 'token: gke-access-token' "${kubeconfig}" || fail "the token is missing"
    grep -qF 'tokenFile: /etc/radius/target-kubeconfig/token' "${kubeconfig}" || fail "the pods' token file is missing"
    [[ "$(cat "${kubeconfig}.token")" == gke-access-token ]] || fail "the token file is wrong"
    grep -qxF "RADIUS_TARGET_TOKEN_FILE=${kubeconfig}.token" "${TEMP_DIR}/github_env" || fail "RADIUS_TARGET_TOKEN_FILE not exported"
    [[ "$(stat -c %a "${kubeconfig}" 2>/dev/null || stat -f %Lp "${kubeconfig}")" == 600 ]] || fail "the kubeconfig is readable by others"
    grep -qF '::add-mask::gke-access-token' <<<"${output}" || fail "the access token was not masked"
    grep -qF "can-i * * --all-namespaces" "${TEMP_DIR}/kubectl.log" || fail "cluster-admin access was not checked"
    grep -qF 'Connected to GKE cluster demo in us-central1' <<<"${output}" || fail "no success line"
    # The real kubectl, when the machine has one, parses what was written.
    if [[ -n "${REAL_KUBECTL}" ]]; then
        [[ "$("${REAL_KUBECTL}" config view --raw --kubeconfig "${kubeconfig}" -o jsonpath='{.users[0].user.token} {.clusters[0].cluster.server}')" == \
            "gke-access-token https://34.1.2.3" ]] || fail "kubectl can't read the kubeconfig"
    fi
}

test_uses_the_dns_endpoint_without_a_ca_when_the_ip_endpoint_is_private() {
    local kubeconfig="${TEMP_DIR}/work/.radius-target-kubeconfig"
    cluster "${DNS_CLUSTER}"
    run >/dev/null || fail "expected success"
    grep -qF 'server: https://gke-abc.us-central1.gke.goog' "${kubeconfig}" || fail "the DNS endpoint was not used"
    ! grep -q 'certificate-authority-data' "${kubeconfig}" || fail "a CA was pinned for the publicly trusted DNS endpoint"
}

test_refuses_a_cluster_it_cannot_reach() {
    local output
    cluster '{"name":"demo","endpoint":"","controlPlaneEndpointsConfig":{"dnsEndpointConfig":{"endpoint":"gke-abc.goog","allowExternalTraffic":false}}}'
    output="$(run)" && fail "accepted an unreachable cluster"
    grep -qF 'no public IP endpoint and no DNS endpoint that allows external traffic' <<<"${output}" || fail "unclear error: ${output}"
    cluster '{"name":"demo","endpoint":"34.1.2.3"}'
    output="$(run)" && fail "accepted an IP endpoint without its CA"
    grep -qF 'without its CA certificate' <<<"${output}" || fail "unclear error: ${output}"
}

test_names_the_missing_cluster_viewer_grant() {
    local output
    cluster '{"error":{"message":"Required \"container.clusters.get\" permission(s)"}}'
    output="$(run CLUSTER_STATUS=403)" && fail "passed without cluster access"
    grep -qF 'Could not read GKE cluster demo in us-central1 (HTTP 403): Required "container.clusters.get" permission(s)' <<<"${output}" ||
        fail "unclear error: ${output}"
    grep -qF 'roles/container.clusterViewer' <<<"${output}" || fail "no remedy: ${output}"
}

test_names_the_sts_refusal() {
    local output
    cluster "${IP_CLUSTER}"
    output="$(run STS_REFUSES=1)" && fail "passed after STS refused"
    grep -qF 'unknown subject' <<<"${output}" || fail "STS's reason not shown: ${output}"
    ! grep -q container.example "${TEMP_DIR}/curl.log" || fail "described the cluster without an access token"
}

test_names_the_user_gke_saw_when_rbac_does_not_match() {
    local output
    cluster "${IP_CLUSTER}"
    output="$(run CAN_MANAGE=no GKE_USER=other-user)" && fail "passed without cluster-admin"
    grep -qF "bound cluster-admin to ${RBAC_USER}, but GKE sees other-user" <<<"${output}" || fail "the mismatch was not named: ${output}"
    output="$(run CAN_MANAGE=no)" && fail "passed without cluster-admin"
    grep -qF 'Rerun environment setup in Radius Canvas to bind it cluster-admin' <<<"${output}" || fail "unclear error: ${output}"
}

test_fails_when_the_cluster_is_unreachable() {
    local output
    cluster "${IP_CLUSTER}"
    output="$(run UNREACHABLE=1)" && fail "passed without reaching the cluster"
    grep -qF 'Could not reach GKE cluster demo at https://34.1.2.3: Unable to connect to the server' <<<"${output}" || fail "unclear error: ${output}"
}

test_refuses_bad_names_before_any_call() {
    local output
    for args in GKE_CLUSTER=Demo GKE_CLUSTER= "GKE_CLUSTER=demo;x" GKE_LOCATION=us GKE_LOCATION=US-CENTRAL1 RADIUS_TARGET_KUBECONFIG=; do
        output="$(run "${args}")" && fail "accepted ${args}"
        [[ ! -s "${TEMP_DIR}/curl.log" ]] || fail "called Google with ${args}"
    done
    run GKE_LOCATION=us-central1-a >/dev/null || fail "refused a zone"
}

test_fake_mode_uses_the_runner_kits_kind_cluster() {
    local output
    printf 'apiVersion: v1\n' >"${TEMP_DIR}/kind.kubeconfig"
    cat >"${TEMP_DIR}/bin/kubectl" <<'STUB'
#!/bin/bash
case "$*" in *"config view"*) echo https://gcp-demo-control-plane:6443 ;; *version*) exit 0 ;; *) exit 1 ;; esac
STUB
    output="$(run RADIUS_GCP_FAKE=true RADIUS_RUNNER_DOCKER_NETWORK=kind RADIUS_KIND_KUBECONFIG="${TEMP_DIR}/kind.kubeconfig")" ||
        fail "fake mode failed: ${output}"
    grep -qF 'kind cluster stands in for GKE cluster demo' <<<"${output}" || fail "fake mode not explained"
    cmp -s "${TEMP_DIR}/kind.kubeconfig" "${TEMP_DIR}/work/.radius-target-kubeconfig" || fail "the kind kubeconfig was not used"
    [[ ! -s "${TEMP_DIR}/curl.log" ]] || fail "fake mode called Google"
}

test_writes_a_bearer_kubeconfig_for_the_public_ip_endpoint
test_uses_the_dns_endpoint_without_a_ca_when_the_ip_endpoint_is_private
test_refuses_a_cluster_it_cannot_reach
test_names_the_missing_cluster_viewer_grant
test_names_the_sts_refusal
test_names_the_user_gke_saw_when_rbac_does_not_match
test_fails_when_the_cluster_is_unreachable
test_refuses_bad_names_before_any_call
test_fake_mode_uses_the_runner_kits_kind_cluster
echo "PASS: connect-gke"
