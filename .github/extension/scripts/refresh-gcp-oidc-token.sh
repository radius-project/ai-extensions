#!/bin/bash

# Refreshes the GitHub OIDC token that UCP exchanges with Google STS through
# the environment's workload identity provider. UCP reads the token file only
# when its Google access token expires, and the kubelet updates the mounted
# Secret in place, so nothing restarts.
#
# With RADIUS_GKE_CLUSTER set, the target is a GKE cluster, and each refresh
# also exchanges the new GitHub token for a Google access token, which lasts an
# hour, and writes it to the target-kubeconfig Secret the way the EKS refresh
# does: as the `token` key the kubeconfig names in `tokenFile`, which the Go
# clients re-read, and inline in the kubeconfig, which the Deployment Engine
# re-reads. The runner's RADIUS_TARGET_KUBECONFIG gets the new kubeconfig too.

set -euo pipefail

# shellcheck source=.github/extension/scripts/token-refresh-watch.sh
source "$(dirname "${BASH_SOURCE[0]}")/token-refresh-watch.sh"
# shellcheck source=.github/extension/scripts/gcp-credentials.sh
source "$(dirname "${BASH_SOURCE[0]}")/gcp-credentials.sh"

readonly MODE="${1:-}"
readonly MAX_REFRESHES="${2:-0}"
readonly NAMESPACE="radius-system"
readonly SECRET_NAME="gcp-oidc-token"
readonly TOKEN_KEY="token"
# GitHub Actions OIDC tokens expire after 5 minutes, so refresh well inside that
# window and leave room for kubelet to propagate the updated Secret volume.
readonly REFRESH_INTERVAL_SECONDS="${GCP_OIDC_REFRESH_INTERVAL_SECONDS:-120}"
readonly REQUEST_TIMEOUT_SECONDS=20
readonly KUBECONFIG_SECRET_NAME="target-kubeconfig"
readonly GKE_CLUSTER="${RADIUS_GKE_CLUSTER:-}"
# The provider's default allowed audience:
# https://iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>
readonly AUDIENCE_PATTERN='^https://iam\.googleapis\.com/projects/[0-9]+/locations/global/workloadIdentityPools/[a-z0-9-]+/providers/[a-z0-9-]+$'

for variable in ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL GCP_OIDC_AUDIENCE; do
    if [[ -z "${!variable:-}" ]]; then
        echo "Missing required environment variable: ${variable}" >&2
        exit 1
    fi
done

if [[ ! "${GCP_OIDC_AUDIENCE}" =~ ${AUDIENCE_PATTERN} ]]; then
    echo "GCP_OIDC_AUDIENCE must be the workload identity provider's https://iam.googleapis.com/ audience." >&2
    exit 1
fi
readonly PROVIDER="${GCP_OIDC_AUDIENCE#https://iam.googleapis.com/}"

if [[ ! "${REFRESH_INTERVAL_SECONDS}" =~ ^[1-9][0-9]*$ ]]; then
    echo "GCP_OIDC_REFRESH_INTERVAL_SECONDS must be a positive integer." >&2
    exit 1
fi

if [[ ! "${MAX_REFRESHES}" =~ ^[0-9]+$ ]]; then
    echo "Refresh count must be a non-negative integer." >&2
    exit 1
fi

GKE_SERVER=""
GKE_CA=""
if [[ -n "${GKE_CLUSTER}" ]]; then
    if [[ -z "${RADIUS_TARGET_KUBECONFIG:-}" || ! -f "${RADIUS_TARGET_KUBECONFIG}" ]]; then
        echo "No GKE kubeconfig at RADIUS_TARGET_KUBECONFIG; the Connect to the GKE cluster step creates it." >&2
        exit 1
    fi
    GKE_SERVER="$(kubectl config view --raw --kubeconfig "${RADIUS_TARGET_KUBECONFIG}" \
        -o jsonpath='{.clusters[0].cluster.server}')"
    # Empty for a DNS endpoint, whose certificate the system roots verify.
    GKE_CA="$(kubectl config view --raw --kubeconfig "${RADIUS_TARGET_KUBECONFIG}" \
        -o jsonpath='{.clusters[0].cluster.certificate-authority-data}')"
    if [[ -z "${GKE_SERVER}" ]]; then
        echo "The GKE kubeconfig at RADIUS_TARGET_KUBECONFIG has no cluster server." >&2
        exit 1
    fi
fi

# The tokens are written to files only this user can read, so they never
# appear in a command line.
TOKEN_DIR="$(mktemp -d "${RUNNER_TEMP:-/tmp}/radius-gcp-tokens.XXXXXX")"
readonly TOKEN_DIR
trap 'rm -rf "${TOKEN_DIR}"' EXIT
chmod 700 "${TOKEN_DIR}"

apply_secret() {
    local name="$1"
    shift
    kubectl create secret generic "${name}" \
        --namespace "${NAMESPACE}" \
        "$@" \
        --dry-run=client -o yaml |
        kubectl apply --request-timeout="${REQUEST_TIMEOUT_SECONDS}s" -f - >/dev/null
}

refresh_gke_token() {
    local github_token="$1" access_token
    access_token="$(gcp_sts_access_token "${PROVIDER}" "${github_token}")" || return 1
    printf '%s' "${access_token}" >"${TOKEN_DIR}/gke-token"
    gke_write_kubeconfig "${GKE_SERVER}" "${GKE_CA}" "${access_token}" \
        "${TOKEN_DIR}/kubeconfig" "${GKE_POD_TOKEN_FILE}"
    apply_secret "${KUBECONFIG_SECRET_NAME}" \
        --from-file=kubeconfig="${TOKEN_DIR}/kubeconfig" \
        --from-file=token="${TOKEN_DIR}/gke-token" || return 1
    # Moving it out of the token directory leaves no partial copy outside that
    # directory if the watcher is stopped mid-refresh.
    mv "${TOKEN_DIR}/kubeconfig" "${RADIUS_TARGET_KUBECONFIG}"
}

refresh_token() {
    local token

    token="$(gcp_github_oidc_token "${PROVIDER}")" || return 1
    printf '%s' "${token}" >"${TOKEN_DIR}/oidc-token"
    apply_secret "${SECRET_NAME}" --from-file="${TOKEN_KEY}=${TOKEN_DIR}/oidc-token" || return 1
    if [[ -n "${GKE_CLUSTER}" ]]; then
        refresh_gke_token "${token}" || return 1
    fi
}

case "${MODE}" in
    --prepare)
        if ! refresh_token; then
            echo "Could not refresh the GitHub token${GKE_CLUSTER:+ or the GKE token}. Check that the workload identity provider trusts this repository's GitHub environment." >&2
            exit 1
        fi
        echo "GCP OIDC token refreshed${GKE_CLUSTER:+, and the GKE token for ${GKE_CLUSTER}}."
        ;;
    --watch)
        watch_token_refresh refresh_token \
            "GCP OIDC token refreshed." \
            "GCP OIDC token refresh failed; retrying." \
            "${REFRESH_INTERVAL_SECONDS}" "${MAX_REFRESHES}"
        ;;
    *)
        echo "Usage: $0 --prepare | --watch [refresh-count]" >&2
        exit 2
        ;;
esac
