#!/bin/bash

# Tests eks-preflight.sh against fake aws, curl, and kubectl commands. The
# fakes answer the way the real tools do: the AWS CLI's error text and exit
# status, curl's "000" status with exit 7 or 28 when it can't connect, kubectl
# "Unauthorized" for a rejected token, and kubectl auth can-i "yes" (exit 0) or
# "no" (exit 1).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT="${SCRIPT_DIR}/eks-preflight.sh"
TEST_ROOT="$(mktemp -d)"
readonly TEST_ROOT
readonly OUTPUT="${TEST_ROOT}/output.log"
readonly CALLS="${TEST_ROOT}/calls.log"
readonly CLUSTER_JSON="${TEST_ROOT}/cluster.json"
readonly TOKEN="k8s-aws-v1.secret-token-value"
trap 'rm -rf "${TEST_ROOT}"' EXIT

fail() {
    echo "FAIL: $*" >&2
    cat "${OUTPUT}" >&2
    exit 1
}

mkdir -p "${TEST_ROOT}/bin"

cat >"${TEST_ROOT}/bin/aws" <<'BASH'
#!/bin/bash
set -euo pipefail
printf 'aws %s\n' "$*" >>"${TEST_CALLS}"
readonly GLOBAL="--cli-connect-timeout 5 --cli-read-timeout 10 --no-cli-pager \
--region us-east-2 --output json"
case "$*" in
    "${GLOBAL} eks describe-cluster --name radius-cluster")
        case "${DESCRIBE}" in
            ok) cat "${TEST_CLUSTER_JSON}" ;;
            not-found)
                echo "aws: [ERROR]: An error occurred (ResourceNotFoundException) when \
calling the DescribeCluster operation: No cluster found for name: \
radius-cluster." >&2
                exit 254
                ;;
            denied)
                echo >&2
                echo "aws: [ERROR]: An error occurred (AccessDeniedException) when calling \
the DescribeCluster operation: User: arn:aws:sts::111122223333:assumed-role/\
deploy/run is not authorized to perform: eks:DescribeCluster on resource: \
arn:aws:eks:us-east-2:111122223333:cluster/radius-cluster with an explicit deny in an identity-based policy" >&2
                exit 254
                ;;
        esac
        ;;
    "${GLOBAL} eks get-token --cluster-name radius-cluster")
        if [[ "${GET_TOKEN}" == fail ]]; then
            echo "Unable to locate credentials." >&2
            exit 253
        fi
        printf '{"kind":"ExecCredential","status":{"token":"%s"}}\n' \
            "${TEST_TOKEN}"
        ;;
    *)
        echo "unexpected: aws $*" >&2
        exit 97
        ;;
esac
BASH

cat >"${TEST_ROOT}/bin/curl" <<'BASH'
#!/bin/bash
set -euo pipefail
printf 'curl %s\n' "$*" >>"${TEST_CALLS}"
url="${*: -1}"
case "${url}" in
    https://ABC.gr7.us-east-2.eks.amazonaws.com/version)
        [[ "$*" == "-sS --cacert "*"/ca.pem --connect-timeout 5 --max-time 10 \
-o /dev/null -w %{http_code} ${url}" ]] || exit 97
        grep -q 'BEGIN CERTIFICATE' "$3" || exit 96
        case "${ENDPOINT}" in
            ok) printf '401' ;;
            blocked)
                echo "curl: (28) Connection timed out after 5002 milliseconds" >&2
                printf '000'
                exit 28
                ;;
        esac
        ;;
    https://checkip.amazonaws.com)
        [[ "$*" == "-fsS --connect-timeout 5 --max-time 10 ${url}" ]] ||
            exit 97
        if [[ "${EGRESS}" == fail ]]; then
            echo "curl: (7) Failed to connect to checkip.amazonaws.com" >&2
            exit 7
        fi
        printf '%s\n' "${EGRESS}"
        ;;
    *) exit 97 ;;
esac
BASH

cat >"${TEST_ROOT}/bin/kubectl" <<'BASH'
#!/bin/bash
set -euo pipefail
printf 'kubectl %s\n' "$*" >>"${TEST_CALLS}"
[[ "$1" == --kubeconfig && "$3" == --request-timeout=10s ]] || exit 97
jq -e '
    (.users[0].user | has("token") | not)
    and .clusters[0].cluster.server
        == "https://ABC.gr7.us-east-2.eks.amazonaws.com"' "$2" >/dev/null ||
    exit 96
[[ "$(cat "$(jq -r '.users[0].user.tokenFile' "$2")")" == "${TEST_TOKEN}" ]] ||
    exit 96
shift 3
case "$1 $2" in
    "version -o")
        case "${KUBECTL_VERSION}" in
            ok) echo '{"serverVersion":{"gitVersion":"v1.33.1-eks"}}' ;;
            unauthorized)
                echo "error: You must be logged in to the server \
(the server has asked for the client to provide credentials)" >&2
                exit 1
                ;;
            unreachable)
                echo "Unable to connect to the server: dial tcp \
192.0.2.10:443: i/o timeout" >&2
                exit 1
                ;;
            forbidden)
                echo "Error from server (Forbidden): forbidden: User \
\"arn:aws:sts::111122223333:assumed-role/deploy/run\" cannot get path \
\"/version\"" >&2
                exit 1
                ;;
            forbidden-unprefixed)
                echo "W1211 10:02:41.118205 51234 request.go:700] the \
server answered (Forbidden): User \
\"arn:aws:sts::111122223333:assumed-role/deploy/run\" cannot get path \
\"/version\"." >&2
                exit 1
                ;;
        esac
        ;;
    "auth can-i")
        shift 2
        # kubectl 1.32 runs API discovery first, so its own error line
        # follows discovery noise.
        case "${CAN_I}" in
            error)
                echo "Unable to connect to the server: net/http: TLS \
handshake timeout" >&2
                exit 1
                ;;
            unauthorized)
                echo "E1210 09:11:33.358607 94733 memcache.go:265] \
\"Unhandled Error\" err=\"couldn't get current server API group list: the \
server has asked for the client to provide credentials\"" >&2
                echo "error: You must be logged in to the server \
(Unauthorized)" >&2
                exit 1
                ;;
            forbidden)
                echo "E1210 09:11:08.330569 94553 memcache.go:265] \
\"Unhandled Error\" err=\"couldn't get current server API group list: \
unknown\"" >&2
                echo "Warning: the server doesn't have a resource type \
'namespaces'" >&2
                echo "Error from server (Forbidden): forbidden: User \
\"arn:aws:sts::111122223333:assumed-role/deploy/run\" cannot create \
resource \"selfsubjectaccessreviews\" in API group \
\"authorization.k8s.io\" at the cluster scope" >&2
                exit 1
                ;;
        esac
        if [[ ",${CAN_I}," == *",$*,"* ]]; then
            echo no
            exit 1
        fi
        echo yes
        ;;
    *) exit 97 ;;
esac
BASH
chmod +x "${TEST_ROOT}/bin/"*

CA_DATA="$(printf -- '-----BEGIN CERTIFICATE-----\nMIIB\n' |
    base64 | tr -d '\n')"
readonly CA_DATA

# cluster [jq update applied to a ready cluster]
cluster() {
    jq -n --arg ca "${CA_DATA}" '{cluster: {
        name: "radius-cluster", status: "ACTIVE",
        endpoint: "https://ABC.gr7.us-east-2.eks.amazonaws.com",
        certificateAuthority: {data: $ca},
        accessConfig: {authenticationMode: "API_AND_CONFIG_MAP"},
        resourcesVpcConfig: {vpcId: "vpc-1", endpointPublicAccess: true,
            endpointPrivateAccess: false,
            publicAccessCidrs: ["198.51.100.0/24", "203.0.113.7/32"]}
    }}' | jq "${1:-.}" >"${CLUSTER_JSON}"
}

# run NAME=value... (overrides the passing defaults)
run() {
    local status=0
    : >"${CALLS}"
    env -i PATH="${TEST_ROOT}/bin:${PATH}" TEST_CALLS="${CALLS}" \
        TEST_CLUSTER_JSON="${CLUSTER_JSON}" TEST_TOKEN="${TOKEN}" \
        DESCRIBE=ok GET_TOKEN=ok ENDPOINT=ok EGRESS=192.0.2.44 \
        KUBECTL_VERSION=ok CAN_I= \
        AWS_REGION=us-east-2 AWS_EKS_CLUSTER_NAME=radius-cluster \
        "$@" bash "${SCRIPT}" >"${OUTPUT}" 2>&1 || status=$?
    if grep -q "${TOKEN}" "${OUTPUT}"; then
        fail "the EKS token was printed"
    fi
    echo "${status}"
}

# expect_error <code> <message pattern> NAME=value...
expect_error() {
    local code="$1" pattern="$2" status
    shift 2
    status="$(run "$@")"
    [[ "${status}" == 1 ]] || fail "expected ${code} to fail, got ${status}"
    grep -qE "^::error title=[^:]+::\[${code}\] ${pattern}" "${OUTPUT}" ||
        fail "expected ${code} matching '${pattern}'"
    [[ "$(grep -c '^::error' "${OUTPUT}")" == 1 ]] ||
        fail "expected one error for ${code}"
}

cluster
status="$(run)"
[[ "${status}" == 0 ]] || fail "expected a ready cluster to pass"
grep -q "^✅ EKS cluster 'radius-cluster' accepts the deploy role" \
    "${OUTPUT}" || fail "missing success line"
if grep -q '^::' "${OUTPUT}"; then
    fail "unexpected annotation for a ready cluster"
fi
[[ "$(grep -c 'kubectl .* auth can-i ' "${CALLS}")" == 8 ]] ||
    fail "expected eight permission checks"
grep -q 'auth can-i create secrets --all-namespaces$' "${CALLS}" ||
    fail "secrets permission not checked cluster-wide"
if grep -q checkip "${CALLS}"; then
    fail "the runner address was looked up for a reachable cluster"
fi
if grep -qiE 'timed? ?out|forbidden|\b40[13]\b|could not connect' "${OUTPUT}"; then
    fail "a passing run printed words Canvas reads as a failure cause"
fi

cluster '.cluster.status = "UPDATING"'
status="$(run)"
[[ "${status}" == 0 ]] || fail "expected an updating cluster to pass"
grep -q "^::warning title=EKS cluster is updating::\[EKS_CLUSTER_UPDATING\] \
EKS cluster 'radius-cluster' is UPDATING." "${OUTPUT}" ||
    fail "missing UPDATING warning"

cluster
expect_error EKS_CLUSTER_NOT_FOUND \
    "EKS cluster 'radius-cluster' does not exist in us-east-2\." \
    DESCRIBE=not-found
expect_error AWS_API_ERROR "eks:DescribeCluster for 'radius-cluster' failed: \
aws: \\[ERROR\\]: An error occurred \(AccessDeniedException\).* is not authorized to perform: \
eks:DescribeCluster.* with an explicit deny in an identity-based policy" DESCRIBE=denied

for status in CREATING DELETING FAILED PENDING; do
    cluster ".cluster.status = \"${status}\""
    expect_error EKS_CLUSTER_NOT_ACTIVE \
        "EKS cluster 'radius-cluster' is ${status}, not ACTIVE\."
done

cluster '.cluster.accessConfig.authenticationMode = "CONFIG_MAP"'
expect_error EKS_ACCESS_ENTRIES_DISABLED \
    "EKS cluster 'radius-cluster' uses the CONFIG_MAP authentication mode"
cluster 'del(.cluster.accessConfig)'
expect_error EKS_ACCESS_ENTRIES_DISABLED "EKS cluster 'radius-cluster' uses"
cluster '.cluster.accessConfig.authenticationMode = "API"'
[[ "$(run)" == 0 ]] || fail "expected API authentication mode to pass"

cluster 'del(.cluster.certificateAuthority)'
expect_error EKS_CLUSTER_NOT_ACTIVE "EKS cluster 'radius-cluster' has no API"
cluster 'del(.cluster.endpoint)'
expect_error EKS_CLUSTER_NOT_ACTIVE "EKS cluster 'radius-cluster' has no API"

cluster
expect_error EKS_ENDPOINT_NOT_ALLOWED "The runner could not connect to the API \
server of 'radius-cluster'\. The runner's address 192\.0\.2\.44 is not in the \
cluster's publicAccessCidrs \(198\.51\.100\.0/24, 203\.0\.113\.7/32\)\. Add a \
CIDR" ENDPOINT=blocked
if grep -q 'private endpoint is on' "${OUTPUT}"; then
    fail "suggested a private endpoint the cluster doesn't have"
fi
cluster '.cluster.resourcesVpcConfig.endpointPrivateAccess = true'
expect_error EKS_ENDPOINT_NOT_ALLOWED ".*private endpoint is on" \
    ENDPOINT=blocked

# Allowed addresses, so the allow list doesn't explain the failure.
cluster
for egress in 203.0.113.7 198.51.100.0 198.51.100.255; do
    expect_error EKS_ENDPOINT_UNREACHABLE "The runner could not connect to \
the API server of 'radius-cluster': curl: \(28\) Connection timed out" \
        ENDPOINT=blocked EGRESS="${egress}"
done
cluster '.cluster.resourcesVpcConfig.publicAccessCidrs = ["0.0.0.0/0"]'
expect_error EKS_ENDPOINT_UNREACHABLE "The runner could not connect to the \
API server of 'radius-cluster': curl" ENDPOINT=blocked
cluster
for egress in 203.0.113.8 198.51.101.0 fail not-an-ip; do
    status="$(run ENDPOINT=blocked EGRESS="${egress}")"
    [[ "${status}" == 1 ]] || fail "expected a blocked endpoint to fail"
    if [[ "${egress}" == 203.0.113.8 || "${egress}" == 198.51.101.0 ]]; then
        grep -q '\[EKS_ENDPOINT_NOT_ALLOWED\]' "${OUTPUT}" ||
            fail "${egress} is outside the allow list"
    else
        grep -q '\[EKS_ENDPOINT_UNREACHABLE\]' "${OUTPUT}" ||
            fail "an unknown runner address can't be blamed on the allow list"
    fi
done
cluster '.cluster.resourcesVpcConfig.endpointPublicAccess = false'
expect_error EKS_ENDPOINT_UNREACHABLE "The runner could not connect to the API \
server of 'radius-cluster', and the cluster's public endpoint is off\." \
    ENDPOINT=blocked
if grep -q checkip "${CALLS}"; then
    fail "looked up the runner address for a private-only cluster"
fi

cluster
expect_error AWS_API_ERROR "eks get-token for 'radius-cluster' failed: \
Unable to locate credentials\." GET_TOKEN=fail
expect_error EKS_UNAUTHORIZED "The API server of 'radius-cluster' answered \
401 Unauthorized to the deploy role's token when it asked for the server \
version\. The usual cause is that the role has no EKS access entry" \
    KUBECTL_VERSION=unauthorized
expect_error EKS_RBAC_MISSING "Kubernetes on 'radius-cluster' refused the \
deploy role with 403 Forbidden when it asked for the server version: Error \
from server \(Forbidden\): forbidden: User .* cannot get path \"/version\"\. \
Rerun environment setup\." KUBECTL_VERSION=forbidden
# Without kubectl's usual "Error from server" or "error:" line, the message
# still carries the whole error instead of an empty quote.
expect_error EKS_RBAC_MISSING "Kubernetes on 'radius-cluster' refused the \
deploy role with 403 Forbidden when it asked for the server version: W1211 \
10:02:41\.118205 51234 request\.go:700\] the server answered \(Forbidden\): \
User .* cannot get path \"/version\"\. Rerun environment setup\." \
    KUBECTL_VERSION=forbidden-unprefixed
expect_error EKS_UNAUTHORIZED "The API server of 'radius-cluster' answered \
401 Unauthorized to the deploy role's token when it checked its permissions\." \
    CAN_I=unauthorized
expect_error EKS_RBAC_MISSING "Kubernetes on 'radius-cluster' refused the \
deploy role with 403 Forbidden when it checked its permissions: Error from \
server \(Forbidden\): .* cannot create resource \"selfsubjectaccessreviews\"" \
    CAN_I=forbidden
if grep -q 'memcache' "${OUTPUT}"; then
    fail "the refusal message kept kubectl's discovery noise"
fi
# A refusal is not a connection failure, which Canvas would let the user skip.
for scenario in KUBECTL_VERSION=unauthorized KUBECTL_VERSION=forbidden \
    CAN_I=unauthorized CAN_I=forbidden; do
    run "${scenario}" >/dev/null
    if grep -qiE 'could not connect|unreachable' "${OUTPUT}"; then
        fail "${scenario} was reported as a connection failure"
    fi
done
expect_error EKS_ENDPOINT_UNREACHABLE "kubectl could not connect to \
'radius-cluster': Unable to connect to the server: dial tcp" \
    KUBECTL_VERSION=unreachable

expect_error EKS_RBAC_MISSING "Kubernetes on 'radius-cluster' would refuse \
these requests from the deploy role with 403 Forbidden: create namespaces; \
create customresourcedefinitions\.apiextensions\.k8s\.io\. Rerun environment \
setup\." \
    CAN_I="create namespaces,create customresourcedefinitions.apiextensions.k8s.io"
expect_error EKS_ENDPOINT_UNREACHABLE "kubectl could not connect to \
'radius-cluster' while checking permissions: Unable to connect" CAN_I=error

# A delete asks for the delete verb on the same resources.
status="$(run EKS_PREFLIGHT_OPERATION=delete)"
[[ "${status}" == 0 ]] || fail "expected a delete check to pass"
grep -q "Kubernetes permissions a delete needs\.$" "${OUTPUT}" ||
    fail "missing delete success line"
[[ "$(grep -c 'kubectl .* auth can-i delete ' "${CALLS}")" == 8 ]] ||
    fail "expected eight delete permission checks"
if grep -q 'auth can-i create ' "${CALLS}"; then
    fail "a delete asked for create permissions"
fi
expect_error EKS_RBAC_MISSING "Kubernetes on 'radius-cluster' would refuse \
these requests from the deploy role with 403 Forbidden: delete secrets \
--all-namespaces\. Rerun environment setup\." \
    EKS_PREFLIGHT_OPERATION=delete CAN_I="delete secrets --all-namespaces"

for operation in "" Delete create; do
    status="$(run EKS_PREFLIGHT_OPERATION="${operation}")"
    if [[ -z "${operation}" ]]; then
        [[ "${status}" == 0 ]] || fail "expected an empty operation to deploy"
        grep -q 'auth can-i create namespaces$' "${CALLS}" ||
            fail "an empty operation did not check create permissions"
        continue
    fi
    [[ "${status}" == 2 ]] ||
        fail "expected operation '${operation}' to be rejected, got ${status}"
    grep -q "EKS_PREFLIGHT_OPERATION must be 'deploy' or 'delete'" \
        "${OUTPUT}" || fail "missing message for operation '${operation}'"
    [[ ! -s "${CALLS}" ]] || fail "operation '${operation}' called a tool"
done

echo "eks-preflight tests passed"
