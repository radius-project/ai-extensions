#!/usr/bin/env bash

# Sourced. The GCP deploy identity's Google credentials, without gcloud: a
# GitHub OIDC token exchanged with Google STS through the environment's
# workload identity provider, and a GKE kubeconfig built from that access
# token. The token goes into the kubeconfig as a bearer token, the same way
# AWS's EKS kubeconfig carries its token, because the Radius pods have no
# gcloud or GKE auth plugin to run.
#
# Each function prints its result on stdout, and on failure prints why on
# stderr and returns 1, so the caller adds its own context. GCP_STS_URL and
# GCP_CONTAINER_URL exist so tests can point them at a stub; workflows never
# set them.

GCP_CREDENTIALS_CURL=(curl -sS --connect-timeout 10 --max-time 30)
# Where the Radius chart mounts the target-kubeconfig Secret
# (global.targetCluster.mountPath), so the path of its `token` key in the pods.
# The Go clients re-read it; the Deployment Engine re-reads the kubeconfig.
GKE_POD_TOKEN_FILE="/etc/radius/target-kubeconfig/token"

# Google's error message, or the raw body when it isn't one.
gcp_google_error() {
    jq -r '(.error | objects | .message) // .error_description // .error // empty' <<<"$1" 2>/dev/null || true
}

# A GitHub OIDC token whose audience is the provider's default allowed audience.
gcp_github_oidc_token() {
    local provider="$1" audience token
    audience="https://iam.googleapis.com/${provider}"
    if [[ -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" || -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ]]; then
        echo "GitHub gave this job no OIDC token request. The workflow needs id-token: write." >&2
        return 1
    fi
    if ! token="$("${GCP_CREDENTIALS_CURL[@]}" -f -H "Authorization: bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}" \
        --get --data-urlencode "audience=${audience}" "${ACTIONS_ID_TOKEN_REQUEST_URL}" |
        jq -er '.value | strings | select(length > 0)')"; then
        echo "GitHub returned no OIDC token for ${audience}." >&2
        return 1
    fi
    printf '%s' "${token}"
}

# The GitHub token exchanged for a Google federated access token, which lasts
# an hour.
gcp_sts_access_token() {
    local provider="$1" github_token="$2" request response token
    request="$(jq -n --arg audience "//iam.googleapis.com/${provider}" --arg token "${github_token}" '{
        grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
        audience: $audience,
        scope: "https://www.googleapis.com/auth/cloud-platform",
        requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
        subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
        subjectToken: $token
    }')"
    if ! response="$("${GCP_CREDENTIALS_CURL[@]}" -X POST -H 'Content-Type: application/json' \
        --data-binary @- "${GCP_STS_URL:-https://sts.googleapis.com/v1/token}" <<<"${request}")"; then
        echo "Could not reach Google STS." >&2
        return 1
    fi
    if ! token="$(jq -er '.access_token | strings | select(length > 0)' <<<"${response}" 2>/dev/null)"; then
        echo "Google STS refused this repository's GitHub token for ${provider}: $(gcp_google_error "${response}")." >&2
        return 1
    fi
    printf '%s' "${token}"
}

# The GKE cluster's description from the GKE API.
gke_describe_cluster() {
    local access_token="$1" project="$2" location="$3" cluster="$4" body status
    local url="${GCP_CONTAINER_URL:-https://container.googleapis.com/v1}/projects/${project}/locations/${location}/clusters/${cluster}"
    if ! body="$("${GCP_CREDENTIALS_CURL[@]}" -w '\n%{http_code}' -H "Authorization: Bearer ${access_token}" "${url}")"; then
        echo "Could not reach the GKE API." >&2
        return 1
    fi
    status="${body##*$'\n'}"
    body="${body%$'\n'*}"
    if [[ "${status}" != 200 ]]; then
        echo "Could not read GKE cluster ${cluster} in ${location} (HTTP ${status}): $(gcp_google_error "${body}")." >&2
        return 1
    fi
    printf '%s' "${body}"
}

# The API server to reach, and its CA when it needs one, as "server<TAB>ca".
# The public IP endpoint comes with the cluster's own CA. A cluster without one
# is reached through its DNS endpoint, which serves a publicly trusted
# certificate, so the system roots verify it.
gke_cluster_endpoint() {
    local description="$1" endpoint
    endpoint="$(jq -r '
        if ((.endpoint // "") != "" and .controlPlaneEndpointsConfig.ipEndpointsConfig.enablePublicEndpoint != false)
        then "https://\(.endpoint)\t\(.masterAuth.clusterCaCertificate // "")"
        elif ((.controlPlaneEndpointsConfig.dnsEndpointConfig.endpoint // "") != ""
            and .controlPlaneEndpointsConfig.dnsEndpointConfig.allowExternalTraffic == true)
        then "https://\(.controlPlaneEndpointsConfig.dnsEndpointConfig.endpoint)\t"
        else empty end' <<<"${description}" 2>/dev/null)"
    if [[ -z "${endpoint}" || "${endpoint}" == $'https://\t'* ]]; then
        echo "The cluster has no public IP endpoint and no DNS endpoint that allows external traffic, so the runner can't reach it." >&2
        return 1
    fi
    if [[ "${endpoint}" == https://[0-9]* && "${endpoint}" == *$'\t' ]]; then
        echo "The cluster's IP endpoint came without its CA certificate." >&2
        return 1
    fi
    printf '%s' "${endpoint}"
}

# Writes a kubeconfig that sends the access token. With a token file, the
# kubeconfig names it too, so the Radius pods pick up refreshed tokens.
gke_write_kubeconfig() {
    local server="$1" ca="$2" token="$3" out="$4" token_file="${5:-}" cluster_lines user_lines
    cluster_lines="    server: ${server}"
    if [[ -n "${ca}" ]]; then
        cluster_lines="    certificate-authority-data: ${ca}"$'\n'"${cluster_lines}"
    fi
    user_lines="    token: ${token}"
    if [[ -n "${token_file}" ]]; then
        user_lines="${user_lines}"$'\n'"    tokenFile: ${token_file}"
    fi
    mkdir -p "$(dirname "${out}")"
    (
        umask 077
        printf 'apiVersion: v1\nkind: Config\nclusters:\n- cluster:\n%s\n  name: gke\ncontexts:\n- context:\n    cluster: gke\n    user: gke-deploy\n  name: gke\ncurrent-context: gke\nusers:\n- name: gke-deploy\n  user:\n%s\n' \
            "${cluster_lines}" "${user_lines}" >"${out}"
    )
}
