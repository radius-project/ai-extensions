#!/bin/bash

# Tests validate-gcp-inputs.sh.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT="${SCRIPT_DIR}/validate-gcp-inputs.sh"
readonly PROVIDER="projects/123456789012/locations/global/workloadIdentityPools/radius-github/providers/github"

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

run() {
    env -i PATH="${PATH}" \
        GCP_PROJECT_ID=contoso-dev GCP_PROJECT_NUMBER=123456789012 GCP_REGION=us-central1 \
        GCP_WORKLOAD_IDENTITY_PROVIDER="${PROVIDER}" KUBERNETES_NAMESPACE=demo \
        RADIUS_GCP_CLUSTER=kind RADIUS_GCP_FAKE=false GCP_BUCKET_PREFIX=contoso-dev-demo \
        REQUIRE_BUCKET_PREFIX=true "$@" bash "${SCRIPT}"
}

accepts() {
    run "$@" >/dev/null 2>&1 || fail "rejected: $*"
}

rejects() {
    local output
    if output="$(run "$@" 2>&1)"; then
        fail "accepted: $*"
    fi
    grep -q '::error::' <<<"${output}" || fail "no annotation for: $*"
}

accepts
accepts RADIUS_GCP_CLUSTER=runner RADIUS_GCP_FAKE=true
accepts RADIUS_GCP_CLUSTER=gke GCP_GKE_CLUSTER=demo GCP_GKE_LOCATION=us-central1
accepts RADIUS_GCP_CLUSTER=gke "GCP_GKE_CLUSTER=a$(printf 'b%.0s' {1..39})" GCP_GKE_LOCATION=us-central1-a
accepts RADIUS_GCP_CLUSTER=gke GCP_GKE_CLUSTER=demo GCP_GKE_LOCATION=us-central1 \
    GCP_GKE_RBAC_USER=principal://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/radius-github/subject/gh:42:dev
accepts RADIUS_GCP_CLUSTER=kind GCP_GKE_CLUSTER=Ignored
accepts GCP_PROJECT_ID=abcdef GCP_REGION=northamerica-northeast1
accepts "GCP_PROJECT_ID=a$(printf 'b%.0s' {1..29})"
accepts GCP_APP_WORKLOAD_IDENTITY_PROVIDER=projects/123456789012/locations/global/workloadIdentityPools/radius/providers/kubernetes
accepts GCP_BUCKET_PREFIX= REQUIRE_BUCKET_PREFIX=false
accepts "GCP_BUCKET_PREFIX=a$(printf 'b%.0s' {1..48})"

rejects GCP_PROJECT_ID=abcde
rejects "GCP_PROJECT_ID=a$(printf 'b%.0s' {1..30})"
rejects GCP_PROJECT_ID=1contoso
rejects GCP_PROJECT_ID=contoso-
rejects "GCP_PROJECT_ID=contoso';x"
rejects GCP_PROJECT_NUMBER=0123456
rejects GCP_PROJECT_NUMBER=abc
rejects GCP_REGION=US-CENTRAL1
rejects GCP_REGION=us
rejects KUBERNETES_NAMESPACE=Demo
rejects RADIUS_GCP_CLUSTER=eks
rejects RADIUS_GCP_CLUSTER=gke
rejects RADIUS_GCP_CLUSTER=gke GCP_GKE_CLUSTER=Demo GCP_GKE_LOCATION=us-central1
rejects RADIUS_GCP_CLUSTER=gke GCP_GKE_CLUSTER="demo;x" GCP_GKE_LOCATION=us-central1
rejects "RADIUS_GCP_CLUSTER=gke" "GCP_GKE_CLUSTER=a$(printf 'b%.0s' {1..40})" GCP_GKE_LOCATION=us-central1
rejects RADIUS_GCP_CLUSTER=gke GCP_GKE_CLUSTER=demo GCP_GKE_LOCATION=
rejects RADIUS_GCP_CLUSTER=gke GCP_GKE_CLUSTER=demo GCP_GKE_LOCATION=us-central1-ab
rejects RADIUS_GCP_CLUSTER=gke GCP_GKE_CLUSTER=demo GCP_GKE_LOCATION=us-central1 GCP_GKE_RBAC_USER=alice@example.com
rejects RADIUS_GCP_FAKE=yes
rejects GCP_WORKLOAD_IDENTITY_PROVIDER=
rejects GCP_WORKLOAD_IDENTITY_PROVIDER=projects/999/locations/global/workloadIdentityPools/radius-github/providers/github
rejects GCP_WORKLOAD_IDENTITY_PROVIDER=projects/contoso-dev/locations/global/workloadIdentityPools/radius-github/providers/github
rejects GCP_APP_WORKLOAD_IDENTITY_PROVIDER=projects/999/locations/global/workloadIdentityPools/radius/providers/kubernetes
rejects GCP_BUCKET_PREFIX=
rejects "GCP_BUCKET_PREFIX=a$(printf 'b%.0s' {1..49})"
rejects GCP_BUCKET_PREFIX=-demo
rejects GCP_BUCKET_PREFIX=googdemo
rejects GCP_BUCKET_PREFIX=my-google-demo
rejects GCP_BUCKET_PREFIX=Demo
echo "PASS: validate-gcp-inputs"
