#!/usr/bin/env bash

# See action.yml. Needs kubectl pointed at the control plane, and the
# ACTIONS_ID_TOKEN_REQUEST_* variables a job with id-token: write gets.

set -euo pipefail

readonly TOKEN_DIR="/var/run/secrets/radius/gcp"
readonly PROVIDER_PATTERN='^projects/[0-9]+/locations/global/workloadIdentityPools/[a-z0-9-]{4,32}/providers/[a-z0-9-]{4,32}$'

if [[ ! "${GCP_WORKLOAD_IDENTITY_PROVIDER:-}" =~ ${PROVIDER_PATTERN} ]]; then
    echo "::error::GCP_WORKLOAD_IDENTITY_PROVIDER is not a workload identity provider name." >&2
    exit 1
fi

audience="https://iam.googleapis.com/${GCP_WORKLOAD_IDENTITY_PROVIDER}"
GCP_OIDC_AUDIENCE="${audience}" bash "${GITHUB_ACTION_PATH}/../../scripts/refresh-gcp-oidc-token.sh" --prepare

# The control plane is new in every run, so the mount is added exactly once
# and a failed patch is a real error.
kubectl patch deployment ucp -n radius-system --type=json -p="[
  {\"op\":\"add\",\"path\":\"/spec/template/spec/volumes/-\",\"value\":{\"name\":\"gcp-oidc-token\",\"secret\":{\"secretName\":\"gcp-oidc-token\"}}},
  {\"op\":\"add\",\"path\":\"/spec/template/spec/containers/0/volumeMounts/-\",\"value\":{\"name\":\"gcp-oidc-token\",\"mountPath\":\"${TOKEN_DIR}\",\"readOnly\":true}}
]"
kubectl rollout status deployment/ucp -n radius-system --timeout=300s

credential_file="${RUNNER_TEMP}/gcp-credential.json"
jq -n --arg audience "//iam.googleapis.com/${GCP_WORKLOAD_IDENTITY_PROVIDER}" --arg file "${TOKEN_DIR}/token" '{
    type: "external_account",
    audience: $audience,
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    token_url: "https://sts.googleapis.com/v1/token",
    credential_source: { file: $file, format: { type: "text" } }
}' >"${credential_file}"
{
    printf 'credential-file=%s\n' "${credential_file}"
    printf 'oidc-audience=%s\n' "${audience}"
} >>"${GITHUB_OUTPUT}"
echo "GCP OIDC token projected into UCP."
