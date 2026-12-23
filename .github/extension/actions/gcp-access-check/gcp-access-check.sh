#!/usr/bin/env bash

# See action.yml. GCP_STS_URL, GCP_STORAGE_URL, and GCP_PUBSUB_URL exist so the
# test can point them at a stub; workflows never set them.

set -euo pipefail

readonly STORAGE_URL="${GCP_STORAGE_URL:-https://storage.googleapis.com/storage/v1}"
readonly PUBSUB_URL="${GCP_PUBSUB_URL:-https://pubsub.googleapis.com/v1}"
readonly CURL=(curl -sS --connect-timeout 10 --max-time 30)

# shellcheck source=.github/extension/scripts/gcp-credentials.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/gcp-credentials.sh"

fail() {
    echo "::error::$*" >&2
    exit 1
}

error_file="$(mktemp)"
trap 'rm -f "${error_file}"' EXIT
github_token="$(gcp_github_oidc_token "${GCP_WORKLOAD_IDENTITY_PROVIDER}" 2>"${error_file}")" ||
    fail "$(cat "${error_file}") Rerun the workflow."
echo "::add-mask::${github_token}"
access_token="$(gcp_sts_access_token "${GCP_WORKLOAD_IDENTITY_PROVIDER}" "${github_token}" 2>"${error_file}")" ||
    fail "$(cat "${error_file}") Rerun environment setup in Radius Canvas so the provider trusts this repository and environment."
echo "::add-mask::${access_token}"
echo "✅ Google STS accepted the GitHub token."

check_read() {
    local what="$1" url="$2" body status
    body="$("${CURL[@]}" -w '\n%{http_code}' -H "Authorization: Bearer ${access_token}" "${url}")" ||
        fail "Could not reach Google to list ${what}."
    status="${body##*$'\n'}"
    body="${body%$'\n'*}"
    if [[ "${status}" != 200 ]]; then
        fail "The deploy identity can't list ${what} in ${GCP_PROJECT_ID} (HTTP ${status}): $(gcp_google_error "${body}"). Rerun environment setup in Radius Canvas to grant it access."
    fi
    echo "✅ The deploy identity can list ${what}."
}
check_read "Cloud Storage buckets" "${STORAGE_URL}/b?project=${GCP_PROJECT_ID}&maxResults=1"
check_read "Pub/Sub topics" "${PUBSUB_URL}/projects/${GCP_PROJECT_ID}/topics?pageSize=1"
