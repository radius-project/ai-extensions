#!/bin/bash

# Refreshes the GitHub OIDC token that UCP exchanges with Google STS through
# the environment's workload identity provider. UCP reads the token file only
# when its Google access token expires, and the kubelet updates the mounted
# Secret in place, so nothing restarts.

set -euo pipefail

# shellcheck source=.github/extension/scripts/token-refresh-watch.sh
source "$(dirname "${BASH_SOURCE[0]}")/token-refresh-watch.sh"

readonly MODE="${1:-}"
readonly MAX_REFRESHES="${2:-0}"
readonly NAMESPACE="radius-system"
readonly SECRET_NAME="gcp-oidc-token"
readonly TOKEN_KEY="token"
# GitHub Actions OIDC tokens expire after 5 minutes, so refresh well inside that
# window and leave room for kubelet to propagate the updated Secret volume.
readonly REFRESH_INTERVAL_SECONDS="${GCP_OIDC_REFRESH_INTERVAL_SECONDS:-120}"
readonly CONNECT_TIMEOUT_SECONDS=5
readonly REQUEST_TIMEOUT_SECONDS=20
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

if [[ ! "${REFRESH_INTERVAL_SECONDS}" =~ ^[1-9][0-9]*$ ]]; then
    echo "GCP_OIDC_REFRESH_INTERVAL_SECONDS must be a positive integer." >&2
    exit 1
fi

if [[ ! "${MAX_REFRESHES}" =~ ^[0-9]+$ ]]; then
    echo "Refresh count must be a non-negative integer." >&2
    exit 1
fi

refresh_token() {
    local token

    token="$(curl -fsS \
        --connect-timeout "${CONNECT_TIMEOUT_SECONDS}" \
        --max-time "${REQUEST_TIMEOUT_SECONDS}" \
        -H "Authorization: bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}" \
        --get --data-urlencode "audience=${GCP_OIDC_AUDIENCE}" \
        "${ACTIONS_ID_TOKEN_REQUEST_URL}" |
        jq -er '.value | strings | select(length > 0)')" || return 1

    kubectl create secret generic "${SECRET_NAME}" \
        --namespace "${NAMESPACE}" \
        --from-literal="${TOKEN_KEY}=${token}" \
        --dry-run=client -o yaml |
        kubectl apply --request-timeout="${REQUEST_TIMEOUT_SECONDS}s" -f - >/dev/null
}

case "${MODE}" in
    --prepare)
        refresh_token
        echo "GCP OIDC token refreshed."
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
