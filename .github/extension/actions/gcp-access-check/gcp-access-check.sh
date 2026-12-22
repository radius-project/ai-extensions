#!/usr/bin/env bash

# See action.yml. GCP_STS_URL, GCP_STORAGE_URL, and GCP_PUBSUB_URL exist so the
# test can point them at a stub; workflows never set them.

set -euo pipefail

readonly STS_URL="${GCP_STS_URL:-https://sts.googleapis.com/v1/token}"
readonly STORAGE_URL="${GCP_STORAGE_URL:-https://storage.googleapis.com/storage/v1}"
readonly PUBSUB_URL="${GCP_PUBSUB_URL:-https://pubsub.googleapis.com/v1}"
readonly CURL=(curl -sS --connect-timeout 10 --max-time 30)

fail() {
    echo "::error::$*" >&2
    exit 1
}

# Google's error message, or the raw body when it isn't one.
google_error() {
    jq -r '(.error | objects | .message) // .error_description // .error // empty' <<<"$1" 2>/dev/null || true
}

for variable in ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL; do
    [[ -n "${!variable:-}" ]] || fail "GitHub gave this job no OIDC token request. The workflow needs id-token: write."
done

audience="https://iam.googleapis.com/${GCP_WORKLOAD_IDENTITY_PROVIDER}"
github_token="$("${CURL[@]}" -f -H "Authorization: bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}" \
    --get --data-urlencode "audience=${audience}" "${ACTIONS_ID_TOKEN_REQUEST_URL}" |
    jq -er '.value | strings | select(length > 0)')" ||
    fail "GitHub returned no OIDC token for ${audience}. Rerun the workflow."
echo "::add-mask::${github_token}"

request="$(jq -n --arg audience "//iam.googleapis.com/${GCP_WORKLOAD_IDENTITY_PROVIDER}" --arg token "${github_token}" '{
    grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
    audience: $audience,
    scope: "https://www.googleapis.com/auth/cloud-platform",
    requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
    subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
    subjectToken: $token
}')"
response="$("${CURL[@]}" -X POST -H 'Content-Type: application/json' --data-binary @- "${STS_URL}" <<<"${request}")" ||
    fail "Could not reach Google STS."
if ! access_token="$(jq -er '.access_token | strings | select(length > 0)' <<<"${response}" 2>/dev/null)"; then
    fail "Google STS refused this repository's GitHub token for ${GCP_WORKLOAD_IDENTITY_PROVIDER}: $(google_error "${response}"). Rerun environment setup in Radius Canvas so the provider trusts this repository and environment."
fi
echo "::add-mask::${access_token}"
echo "✅ Google STS accepted the GitHub token."

check_read() {
    local what="$1" url="$2" body status
    body="$("${CURL[@]}" -w '\n%{http_code}' -H "Authorization: Bearer ${access_token}" "${url}")" ||
        fail "Could not reach Google to list ${what}."
    status="${body##*$'\n'}"
    body="${body%$'\n'*}"
    if [[ "${status}" != 200 ]]; then
        fail "The deploy identity can't list ${what} in ${GCP_PROJECT_ID} (HTTP ${status}): $(google_error "${body}"). Rerun environment setup in Radius Canvas to grant it access."
    fi
    echo "✅ The deploy identity can list ${what}."
}
check_read "Cloud Storage buckets" "${STORAGE_URL}/b?project=${GCP_PROJECT_ID}&maxResults=1"
check_read "Pub/Sub topics" "${PUBSUB_URL}/projects/${GCP_PROJECT_ID}/topics?pageSize=1"
