#!/usr/bin/env bash

# Validates the GCP environment variables. Each value is later written into
# Bicep or a credential file, so only the shapes environment setup writes pass.

set -euo pipefail

errors=()
need() {
    local name="$1" value="$2" pattern="$3" what="$4"
    if [[ ! "${value}" =~ ${pattern} ]]; then
        errors+=("${name} must be ${what}.")
    fi
}

# https://cloud.google.com/resource-manager/docs/creating-managing-projects
need GCP_PROJECT_ID "${GCP_PROJECT_ID:-}" '^[a-z][a-z0-9-]{4,28}[a-z0-9]$' \
    "a project ID: 6 to 30 lowercase letters, digits, and hyphens, starting with a letter"
need GCP_PROJECT_NUMBER "${GCP_PROJECT_NUMBER:-}" '^[1-9][0-9]{5,18}$' "a project number"
need GCP_REGION "${GCP_REGION:-}" '^[a-z]+-[a-z]+[0-9]{1,2}$' "a region such as us-central1"
need KUBERNETES_NAMESPACE "${KUBERNETES_NAMESPACE:-}" '^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$' \
    "a Kubernetes namespace name"
need RADIUS_GCP_CLUSTER "${RADIUS_GCP_CLUSTER:-}" '^(kind|runner|gke)$' "kind, runner, or gke"
if [[ "${RADIUS_GCP_CLUSTER:-}" == gke ]]; then
    # https://cloud.google.com/kubernetes-engine/docs/how-to/creating-a-zonal-cluster
    need GCP_GKE_CLUSTER "${GCP_GKE_CLUSTER:-}" '^[a-z]([-a-z0-9]{0,38}[a-z0-9])?$' \
        "a GKE cluster name: up to 40 lowercase letters, digits, and hyphens, starting with a letter"
    need GCP_GKE_LOCATION "${GCP_GKE_LOCATION:-}" '^[a-z]+-[a-z]+[0-9]{1,2}(-[a-z])?$' \
        "the cluster's region or zone, such as us-central1 or us-central1-a"
    if [[ -n "${GCP_GKE_RBAC_USER:-}" ]]; then
        need GCP_GKE_RBAC_USER "${GCP_GKE_RBAC_USER}" \
            '^principal://iam\.googleapis\.com/projects/[0-9]+/locations/global/workloadIdentityPools/[a-z0-9-]{4,32}/subject/gh:[0-9]+:[^[:space:]/]{1,120}$' \
            "the deploy identity's principal:// name"
    fi
fi
need RADIUS_GCP_FAKE "${RADIUS_GCP_FAKE:-false}" '^(true|false)$' "true or false"

provider_pattern='^projects/([0-9]+)/locations/global/workloadIdentityPools/[a-z0-9-]{4,32}/providers/[a-z0-9-]{4,32}$'
check_provider() {
    local name="$1" value="$2"
    if [[ ! "${value}" =~ ${provider_pattern} ]]; then
        errors+=("${name} must be a workload identity provider: projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>.")
    elif [[ "${BASH_REMATCH[1]}" != "${GCP_PROJECT_NUMBER:-}" ]]; then
        errors+=("${name} must be in project number ${GCP_PROJECT_NUMBER:-<unset>}, not ${BASH_REMATCH[1]}.")
    fi
}
check_provider GCP_WORKLOAD_IDENTITY_PROVIDER "${GCP_WORKLOAD_IDENTITY_PROVIDER:-}"
if [[ -n "${GCP_APP_WORKLOAD_IDENTITY_PROVIDER:-}" ]]; then
    check_provider GCP_APP_WORKLOAD_IDENTITY_PROVIDER "${GCP_APP_WORKLOAD_IDENTITY_PROVIDER}"
fi

if [[ "${REQUIRE_BUCKET_PREFIX:-false}" == true || -n "${GCP_BUCKET_PREFIX:-}" ]]; then
    prefix="${GCP_BUCKET_PREFIX:-}"
    need GCP_BUCKET_PREFIX "${prefix}" '^[a-z0-9][a-z0-9-]{0,48}$' \
        "1 to 49 lowercase letters, digits, and hyphens"
    if [[ "${prefix}" == goog* || "${prefix}" == *google* ]]; then
        errors+=("GCP_BUCKET_PREFIX must not start with goog or contain google.")
    fi
fi

if ((${#errors[@]} > 0)); then
    for error in "${errors[@]}"; do
        echo "::error::${error}" >&2
    done
    echo "Rerun environment setup in Radius Canvas to write these variables again." >&2
    exit 1
fi
echo "GCP deployment inputs are valid."
