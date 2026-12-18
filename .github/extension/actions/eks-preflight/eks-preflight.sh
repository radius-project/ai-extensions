#!/bin/bash

# Read-only EKS preflight: can this runner reach and use the target cluster
# the way a deploy or delete will? In order, it checks that the cluster exists
# and is ACTIVE (UPDATING only warns), uses EKS access entries, has an API
# server this runner can connect to, accepts the deploy role's token, and lets
# the role make the Kubernetes requests the operation makes. Each problem
# becomes a coded error annotation, and every request has a short time limit.
#
# Canvas classifies a failed verify run from this step's name and the words in
# the job log, so the messages keep that contract: a connection failure says
# "could not connect", a refused role says "401" or "403 Forbidden" and never
# "could not connect", and other problems use neither.
#
# Environment: AWS_REGION, AWS_EKS_CLUSTER_NAME (validated by
# validate-aws-inputs first), and EKS_PREFLIGHT_OPERATION: "deploy" (the
# default) checks create permissions, "delete" checks delete permissions.
# Needs aws, jq, curl, and kubectl.
# kubectl auth can-i sends SelfSubjectAccessReviews, which change nothing.

set -euo pipefail

# shellcheck source=.github/extension/scripts/workflow-annotation.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/workflow-annotation.sh"

readonly SETUP_FIX="Rerun environment setup to grant the deploy role access."
readonly RBAC_FIX="Rerun environment setup. It associates \
AmazonEKSClusterAdminPolicy with the role's access entry."
readonly ENDPOINT_FIX="Check the cluster's endpoint access settings and \
security groups, then rerun the workflow."
# What a deploy creates on the target and a delete removes: Radius and the
# recipes manage namespaces, workloads, services, secrets, and service
# accounts, and the routes Gateway steps install and remove CRDs and cluster
# RBAC.
readonly RESOURCES=(
    "namespaces"
    "deployments.apps --all-namespaces"
    "services --all-namespaces"
    "secrets --all-namespaces"
    "serviceaccounts --all-namespaces"
    "customresourcedefinitions.apiextensions.k8s.io"
    "clusterroles.rbac.authorization.k8s.io"
    "clusterrolebindings.rbac.authorization.k8s.io"
)
readonly OPERATION="${EKS_PREFLIGHT_OPERATION:-deploy}"
case "${OPERATION}" in
    deploy) readonly VERB=create ;;
    delete) readonly VERB=delete ;;
    *)
        echo "EKS_PREFLIGHT_OPERATION must be 'deploy' or 'delete', got \
'${OPERATION}'." >&2
        exit 2
        ;;
esac

CLUSTER="${AWS_EKS_CLUSTER_NAME}"
WORK=""

cleanup() {
    if [[ -n "${WORK}" ]]; then
        rm -rf "${WORK}"
    fi
}
trap cleanup EXIT

aws_read() {
    aws --cli-connect-timeout 5 --cli-read-timeout 10 --no-cli-pager \
        --region "${AWS_REGION}" --output json "$@"
}

kc() {
    kubectl --kubeconfig "${WORK}/kubeconfig" --request-timeout=10s "$@"
}

error_text() {
    sed -e :a -e '/./,$!d' "${WORK}/err" | head -c 2000 | tr '\r\n' '  '
}

cluster_field() {
    jq -r "$1" "${WORK}/cluster.json"
}

stop() {
    annotate error "$1" "$2" "$3"
    exit 1
}

describe_cluster() {
    if aws_read eks describe-cluster --name "${CLUSTER}" \
        >"${WORK}/cluster.json" 2>"${WORK}/err"; then
        return 0
    fi
    if grep -q ResourceNotFoundException "${WORK}/err"; then
        stop EKS_CLUSTER_NOT_FOUND "EKS cluster not found" \
            "EKS cluster '${CLUSTER}' does not exist in ${AWS_REGION}. Check \
AWS_EKS_CLUSTER_NAME and AWS_REGION, or rerun environment setup."
    fi
    stop AWS_API_ERROR "AWS request failed" \
        "eks:DescribeCluster for '${CLUSTER}' failed: $(error_text)"
}

check_cluster_state() {
    local status mode
    status="$(cluster_field '.cluster.status // "UNKNOWN"')"
    case "${status}" in
        ACTIVE) ;;
        UPDATING)
            annotate warning EKS_CLUSTER_UPDATING "EKS cluster is updating" \
                "EKS cluster '${CLUSTER}' is UPDATING. The run continues, \
but requests to the cluster can fail until the update finishes."
            ;;
        *)
            stop EKS_CLUSTER_NOT_ACTIVE "EKS cluster is not active" \
                "EKS cluster '${CLUSTER}' is ${status}, not ACTIVE. Wait \
until it is ACTIVE, then rerun the workflow."
            ;;
    esac

    mode="$(cluster_field '.cluster.accessConfig.authenticationMode //
        "CONFIG_MAP"')"
    if [[ "${mode}" == CONFIG_MAP ]]; then
        stop EKS_ACCESS_ENTRIES_DISABLED "EKS access entries are off" \
            "EKS cluster '${CLUSTER}' uses the CONFIG_MAP authentication \
mode, but Radius gives the deploy role access with an EKS access entry. \
Change the cluster's authentication mode to API_AND_CONFIG_MAP or API, then \
rerun environment setup."
    fi

    cluster_field '.cluster.certificateAuthority.data // empty' |
        tr -d '\r\n' >"${WORK}/ca.b64"
    if ! base64 -d <"${WORK}/ca.b64" >"${WORK}/ca.pem" 2>/dev/null ||
        [[ ! -s "${WORK}/ca.pem" ]] ||
        [[ "$(cluster_field '.cluster.endpoint // ""')" != https://* ]]; then
        stop EKS_CLUSTER_NOT_ACTIVE "EKS cluster is not active" \
            "EKS cluster '${CLUSTER}' has no API server endpoint or \
certificate authority yet. Wait until it is ACTIVE, then rerun the workflow."
    fi
}

ipv4_number() {
    local a b c d
    IFS=. read -r a b c d <<<"$1"
    echo $(((10#${a} << 24) + (10#${b} << 16) + (10#${c} << 8) + 10#${d}))
}

# True when the IPv4 address is inside one of the cluster's publicAccessCidrs.
allowed_by_public_cidrs() {
    local ip cidr base bits mask
    ip="$(ipv4_number "$1")"
    while read -r cidr; do
        [[ "${cidr}" =~ ^([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)/([0-9]+)$ ]] ||
            continue
        base="$(ipv4_number "${BASH_REMATCH[1]}")"
        bits="$((10#${BASH_REMATCH[2]}))"
        ((bits <= 32)) || continue
        mask=$(((0xFFFFFFFF << (32 - bits)) & 0xFFFFFFFF))
        if (((ip & mask) == (base & mask))); then
            return 0
        fi
    done < <(cluster_field '.cluster.resourcesVpcConfig.publicAccessCidrs[]?')
    return 1
}

check_endpoint() {
    local endpoint egress cidrs fix
    endpoint="$(cluster_field .cluster.endpoint)"
    # Any HTTP status, even 401, proves the runner reached the API server.
    if curl -sS --cacert "${WORK}/ca.pem" --connect-timeout 5 --max-time 10 \
        -o /dev/null -w '%{http_code}' "${endpoint}/version" \
        >/dev/null 2>"${WORK}/err"; then
        return 0
    fi

    if [[ "$(cluster_field .cluster.resourcesVpcConfig.endpointPublicAccess)" \
        != true ]]; then
        stop EKS_ENDPOINT_UNREACHABLE "EKS API server unreachable" \
            "The runner could not connect to the API server of \
'${CLUSTER}', and the cluster's public endpoint is off. Run the workflow on a \
runner in the cluster's VPC or on a network connected to it."
    fi

    # Only explains the failure, so a failed lookup is not reported.
    egress="$(curl -fsS --connect-timeout 5 --max-time 10 \
        https://checkip.amazonaws.com 2>/dev/null | tr -d '[:space:]')" ||
        egress=""
    if [[ "${egress}" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] &&
        ! allowed_by_public_cidrs "${egress}"; then
        cidrs="$(cluster_field \
            '.cluster.resourcesVpcConfig.publicAccessCidrs // [] | join(", ")')"
        fix="Add a CIDR that covers this runner to the cluster's public \
endpoint allow list, or run the workflow on a runner the cluster allows, such \
as a self-hosted runner in its VPC."
        if [[ "$(cluster_field \
            .cluster.resourcesVpcConfig.endpointPrivateAccess)" == true ]]; then
            fix+=" The cluster's private endpoint is on, so a runner on a \
network connected to its VPC can also use it."
        fi
        stop EKS_ENDPOINT_NOT_ALLOWED \
            "Runner blocked by the EKS endpoint allow list" \
            "The runner could not connect to the API server of \
'${CLUSTER}'. The runner's address ${egress} is not in the cluster's \
publicAccessCidrs (${cidrs}). ${fix}"
    fi

    stop EKS_ENDPOINT_UNREACHABLE "EKS API server unreachable" \
        "The runner could not connect to the API server of '${CLUSTER}': \
$(error_text) ${ENDPOINT_FIX}"
}

write_kubeconfig() {
    if ! aws_read eks get-token --cluster-name "${CLUSTER}" \
        >"${WORK}/token.json" 2>"${WORK}/err"; then
        stop AWS_API_ERROR "AWS request failed" \
            "eks get-token for '${CLUSTER}' failed: $(error_text)"
    fi
    jq -r '.status.token // empty' "${WORK}/token.json" >"${WORK}/token"
    rm -f "${WORK}/token.json"
    if [[ ! -s "${WORK}/token" ]]; then
        stop AWS_API_ERROR "AWS request failed" \
            "eks get-token for '${CLUSTER}' returned no token."
    fi
    jq -n --arg server "$(cluster_field .cluster.endpoint)" \
        --arg ca "${WORK}/ca.pem" --arg token "${WORK}/token" '{
            apiVersion: "v1", kind: "Config", "current-context": "eks",
            clusters: [{name: "eks", cluster: {
                server: $server, "certificate-authority": $ca}}],
            users: [{name: "eks", user: {tokenFile: $token}}],
            contexts: [{name: "eks", context: {cluster: "eks", user: "eks"}}]
        }' >"${WORK}/kubeconfig"
}

# kubectl's own error line, without the API discovery noise before it. If no
# line has kubectl's usual prefix, the whole error is shown instead.
kubectl_error() {
    local line
    line="$(grep -m 1 -E '^(Error from server|error:)' "${WORK}/err" || true)"
    if [[ -z "${line}" ]]; then
        line="$(error_text)"
    fi
    printf '%s' "${line}" | head -c 2000 | sed -E 's/[. ]+$//'
}

# Stops when the API server refused the request rather than being out of
# reach: 401 rejects the role's token, and 403 means the role signed in but
# may not make the request. Run it before reporting a connection failure.
stop_if_refused() {
    local request="$1"
    if grep -qiE 'Unauthorized|must be logged in|provide credentials' \
        "${WORK}/err"; then
        stop EKS_UNAUTHORIZED "EKS rejected the deploy role" \
            "The API server of '${CLUSTER}' answered 401 Unauthorized to the \
deploy role's token when it ${request}. The usual cause is that the role has \
no EKS access entry on this cluster. ${SETUP_FIX}"
    fi
    if grep -qE '\(Forbidden\)' "${WORK}/err"; then
        stop EKS_RBAC_MISSING "Missing Kubernetes permissions" \
            "Kubernetes on '${CLUSTER}' refused the deploy role with 403 \
Forbidden when it ${request}: $(kubectl_error). ${RBAC_FIX}"
    fi
}

check_authentication() {
    if kc version -o json >/dev/null 2>"${WORK}/err"; then
        return 0
    fi
    stop_if_refused "asked for the server version"
    stop EKS_ENDPOINT_UNREACHABLE "EKS API server unreachable" \
        "kubectl could not connect to '${CLUSTER}': $(error_text) \
${ENDPOINT_FIX}"
}

check_permissions() {
    local resource permission answer missing=""
    for resource in "${RESOURCES[@]}"; do
        permission="${VERB} ${resource}"
        # shellcheck disable=SC2086 # each entry is a list of arguments
        if answer="$(kc auth can-i ${permission} 2>"${WORK}/err")"; then
            continue
        fi
        if [[ "${answer}" == no* ]]; then
            missing+="; ${permission}"
            continue
        fi
        stop_if_refused "checked its permissions"
        stop EKS_ENDPOINT_UNREACHABLE "EKS API server unreachable" \
            "kubectl could not connect to '${CLUSTER}' while checking \
permissions: $(error_text) ${ENDPOINT_FIX}"
    done
    if [[ -n "${missing}" ]]; then
        stop EKS_RBAC_MISSING "Missing Kubernetes permissions" \
            "Kubernetes on '${CLUSTER}' would refuse these requests from the \
deploy role with 403 Forbidden: ${missing#; }. ${RBAC_FIX}"
    fi
}

main() {
    WORK="$(mktemp -d)"
    describe_cluster
    check_cluster_state
    check_endpoint
    write_kubeconfig
    check_authentication
    check_permissions
    echo "✅ EKS cluster '${CLUSTER}' accepts the deploy role, which has the \
Kubernetes permissions a ${OPERATION} needs."
}

main
