#!/usr/bin/env bash

# Writes RADIUS_TARGET_KUBECONFIG for the environment's GKE cluster and checks
# that the deploy identity can manage it. See action.yml.
#
# The kubeconfig names a token file next to it, RADIUS_TARGET_TOKEN_FILE, which
# setup-control-plane puts in the target-kubeconfig Secret beside the
# kubeconfig, the way the EKS connection does.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=.github/extension/scripts/gcp-credentials.sh
source "${SCRIPT_DIR}/../../scripts/gcp-credentials.sh"

fail() {
    echo "::error::$*" >&2
    exit 1
}

[[ -n "${RADIUS_TARGET_KUBECONFIG:-}" ]] ||
    fail "RADIUS_TARGET_KUBECONFIG is not set, so there is nowhere to write the GKE kubeconfig."
[[ "${GKE_CLUSTER:-}" =~ ^[a-z]([-a-z0-9]{0,38}[a-z0-9])?$ ]] ||
    fail "GCP_GKE_CLUSTER must be a GKE cluster name. Rerun environment setup in Radius Canvas."
[[ "${GKE_LOCATION:-}" =~ ^[a-z]+-[a-z]+[0-9]{1,2}(-[a-z])?$ ]] ||
    fail "GCP_GKE_LOCATION must be a region or zone. Rerun environment setup in Radius Canvas."

if [[ "${RADIUS_GCP_FAKE:-false}" == true ]]; then
    echo "GCP fake: no Google to ask, so the runner kit's kind cluster stands in for GKE cluster ${GKE_CLUSTER} in ${GKE_LOCATION}."
    exec bash "${SCRIPT_DIR}/../connect-kind/connect-kind.sh"
fi

error_file="$(mktemp)"
trap 'rm -f "${error_file}"' EXIT
github_token="$(gcp_github_oidc_token "${GCP_WORKLOAD_IDENTITY_PROVIDER}" 2>"${error_file}")" ||
    fail "$(cat "${error_file}") Rerun the workflow."
echo "::add-mask::${github_token}"
access_token="$(gcp_sts_access_token "${GCP_WORKLOAD_IDENTITY_PROVIDER}" "${github_token}" 2>"${error_file}")" ||
    fail "$(cat "${error_file}") Rerun environment setup in Radius Canvas so the provider trusts this repository and environment."
echo "::add-mask::${access_token}"

description="$(gke_describe_cluster "${access_token}" "${GCP_PROJECT_ID}" "${GKE_LOCATION}" "${GKE_CLUSTER}" 2>"${error_file}")" ||
    fail "$(cat "${error_file}") Environment setup grants the deploy identity roles/container.clusterViewer; rerun it in Radius Canvas, or check that the cluster still exists."
endpoint="$(gke_cluster_endpoint "${description}" 2>"${error_file}")" ||
    fail "GKE cluster ${GKE_CLUSTER}: $(cat "${error_file}")"
server="${endpoint%%$'\t'*}"
ca="${endpoint#*$'\t'}"

token_file="${RADIUS_TARGET_KUBECONFIG}.token"
mkdir -p "$(dirname "${RADIUS_TARGET_KUBECONFIG}")"
(umask 077 && printf '%s' "${access_token}" >"${token_file}")
gke_write_kubeconfig "${server}" "${ca}" "${access_token}" "${RADIUS_TARGET_KUBECONFIG}" "${GKE_POD_TOKEN_FILE}"
if [[ -n "${GITHUB_ENV:-}" ]]; then
    echo "RADIUS_TARGET_TOKEN_FILE=${token_file}" >>"${GITHUB_ENV}"
fi

# On the runner the pod token path doesn't exist, and client-go then sends the
# inline token, as it does for the EKS kubeconfig.
kube=(kubectl --kubeconfig "${RADIUS_TARGET_KUBECONFIG}" --request-timeout=15s)
"${kube[@]}" version >/dev/null 2>"${error_file}" ||
    fail "Could not reach GKE cluster ${GKE_CLUSTER} at ${server}: $(tail -n 1 "${error_file}")"

# GKE names a federated identity its own way, so say which user it saw. When
# that isn't the user setup bound, this is why the deploy has no access.
user="$("${kube[@]}" auth whoami -o jsonpath='{.status.userInfo.username}' 2>/dev/null || true)"
echo "GKE sees the deploy identity as ${user:-an unknown user}."
if [[ "$("${kube[@]}" auth can-i '*' '*' --all-namespaces 2>/dev/null || true)" != yes ]]; then
    hint="Rerun environment setup in Radius Canvas to bind it cluster-admin."
    if [[ -n "${GKE_RBAC_USER:-}" && -n "${user}" && "${user}" != "${GKE_RBAC_USER}" ]]; then
        hint="Environment setup bound cluster-admin to ${GKE_RBAC_USER}, but GKE sees ${user}. Bind cluster-admin to ${user} instead."
    fi
    fail "The deploy identity reached GKE cluster ${GKE_CLUSTER} but can't manage it. ${hint}"
fi
echo "Connected to GKE cluster ${GKE_CLUSTER} in ${GKE_LOCATION} at ${server}."
