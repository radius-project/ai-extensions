#!/bin/bash

# Tests aws-subnet-check.sh against a fake aws CLI. The fake keeps the real
# API's rules that the check relies on: describe-subnets fails the whole call
# with InvalidSubnetID.NotFound when any ID is unknown and otherwise returns
# only the requested subnets, describe-availability-zones returns only the
# requested zones, and an Outpost subnet reports its parent zone.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT="${SCRIPT_DIR}/aws-subnet-check.sh"
TEST_ROOT="$(mktemp -d)"
readonly TEST_ROOT
readonly OUTPUT="${TEST_ROOT}/output.log"
readonly CALLS="${TEST_ROOT}/calls.log"
trap 'rm -rf "${TEST_ROOT}"' EXIT

fail() {
    echo "FAIL: $*" >&2
    cat "${OUTPUT}" >&2
    exit 1
}

mkdir -p "${TEST_ROOT}/bin"
cat >"${TEST_ROOT}/fixture.json" <<'JSON'
{
  "Subnets": [
    {"SubnetId": "subnet-0a1", "VpcId": "vpc-1", "AvailabilityZone": "us-west-2a",
     "AvailabilityZoneId": "usw2-az1", "CidrBlock": "10.0.0.0/24", "State": "available"},
    {"SubnetId": "subnet-0a2", "VpcId": "vpc-1", "AvailabilityZone": "us-west-2a",
     "AvailabilityZoneId": "usw2-az1", "CidrBlock": "10.0.1.0/24", "State": "available"},
    {"SubnetId": "subnet-0b1", "VpcId": "vpc-1", "AvailabilityZone": "us-west-2b",
     "AvailabilityZoneId": "usw2-az2", "CidrBlock": "10.0.2.0/24", "State": "available"},
    {"SubnetId": "subnet-0c1", "VpcId": "vpc-1", "AvailabilityZone": "us-west-2c",
     "AvailabilityZoneId": "usw2-az3", "CidrBlock": "10.0.3.0/24", "State": "available"},
    {"SubnetId": "subnet-0d1", "VpcId": "vpc-2", "AvailabilityZone": "us-west-2b",
     "AvailabilityZoneId": "usw2-az2", "CidrBlock": "10.1.0.0/24", "State": "available"},
    {"SubnetId": "subnet-0e1", "VpcId": "vpc-1", "AvailabilityZone": "us-west-2-lax-1a",
     "AvailabilityZoneId": "usw2-lax1-az1", "CidrBlock": "10.0.4.0/24", "State": "available"},
    {"SubnetId": "subnet-0f1", "VpcId": "vpc-1", "AvailabilityZone": "us-west-2c",
     "AvailabilityZoneId": "usw2-az3", "CidrBlock": "10.0.5.0/24", "State": "available",
     "OutpostArn": "arn:aws:outposts:us-west-2:111122223333:outpost/op-0abc"}
  ],
  "AvailabilityZones": [
    {"ZoneName": "us-west-2a", "ZoneType": "availability-zone", "State": "available"},
    {"ZoneName": "us-west-2b", "ZoneType": "availability-zone", "State": "available"},
    {"ZoneName": "us-west-2c", "ZoneType": "availability-zone", "State": "available"},
    {"ZoneName": "us-west-2-lax-1a", "ZoneType": "local-zone", "State": "available"}
  ]
}
JSON

cat >"${TEST_ROOT}/bin/aws" <<'BASH'
#!/bin/bash
set -euo pipefail
printf '%s\n' "$*" >>"${TEST_CALLS}"
readonly GLOBAL="--cli-connect-timeout 5 --cli-read-timeout 10 --no-cli-pager \
--region us-west-2 --output json"
args="$*"
[[ "${args}" == "${GLOBAL} "* ]] || { echo "unexpected: $*" >&2; exit 97; }
set -- ${args#"${GLOBAL} "}
fixture="${TEST_FIXTURE}"
case "$1 $2" in
    "eks describe-cluster")
        [[ "$*" == "eks describe-cluster --name radius-cluster --query \
cluster.resourcesVpcConfig.vpcId" ]] || exit 97
        if [[ "${SCENARIO}" == cluster-denied ]]; then
            echo "aws: [ERROR]: An error occurred (AccessDeniedException) when calling the \
DescribeCluster operation: User is not authorized to perform: \
eks:DescribeCluster" >&2
            exit 254
        fi
        echo '"vpc-1"'
        ;;
    "ec2 describe-subnets")
        [[ "$3" == --subnet-ids ]] || exit 97
        shift 3
        if [[ "${SCENARIO}" == subnets-denied ]]; then
            echo "aws: [ERROR]: An error occurred (UnauthorizedOperation) when calling the \
DescribeSubnets operation: You are not authorized to perform this operation." >&2
            exit 254
        fi
        if [[ "${SCENARIO}" == subnets-denied-long ]]; then
            echo >&2
            echo "aws: [ERROR]: An error occurred (AccessDeniedException) when calling the " \
            "DescribeSubnets operation: User: arn:aws:sts::111122223333:assumed-role/" \
            "deploy/run is not authorized to perform: ec2:DescribeSubnets on resource: " \
                        "arn:aws:ec2:us-west-2:111122223333:subnet/subnet-0a1 with an explicit deny in an identity-based policy" >&2
                                    exit 254
                                            fi
        for id in "$@"; do
            if ! jq -e --arg id "${id}" \
                'any(.Subnets[]; .SubnetId == $id)' "${fixture}" >/dev/null; then
                echo "aws: [ERROR]: An error occurred (InvalidSubnetID.NotFound) when calling \
the DescribeSubnets operation: The subnet ID '${id}' does not exist" >&2
                exit 254
            fi
        done
        jq --args '{Subnets: [.Subnets[]
            | select(.SubnetId | IN($ARGS.positional[]))]}' "$@" <"${fixture}"
        ;;
    "ec2 describe-availability-zones")
        [[ "$3 $4" == "--all-availability-zones --zone-names" ]] || exit 97
        shift 4
        if [[ "${SCENARIO}" == zones-failed ]]; then
            echo "Could not connect to the endpoint URL: \
\"https://ec2.us-west-2.amazonaws.com/\"" >&2
            exit 255
        fi
        jq --args '{AvailabilityZones: [.AvailabilityZones[]
            | select(.ZoneName | IN($ARGS.positional[]))]}' "$@" <"${fixture}"
        ;;
    *)
        echo "unexpected: $*" >&2
        exit 97
        ;;
esac
BASH
chmod +x "${TEST_ROOT}/bin/aws"

# run <scenario> <subnet IDs>
run() {
    local status=0
    : >"${CALLS}"
    : >"${TEST_ROOT}/github-output"
    env -i PATH="${TEST_ROOT}/bin:${PATH}" TEST_CALLS="${CALLS}" \
        GITHUB_OUTPUT="${TEST_ROOT}/github-output" \
        TEST_FIXTURE="${TEST_ROOT}/fixture.json" SCENARIO="$1" \
        AWS_REGION=us-west-2 AWS_EKS_CLUSTER_NAME=radius-cluster \
        RADIUS_SUBNET_IDS="$2" REQUIRE_CLUSTER="${REQUIRE_CLUSTER:-false}" \
        bash "${SCRIPT}" >"${OUTPUT}" 2>&1 || status=$?
    echo "${status}"
}

# checked_output prints the checked= lines the script wrote.
checked_output() {
    grep '^checked=' "${TEST_ROOT}/github-output" | tr '\n' ' '
}

expect_pass() {
    local status
    status="$(run ok "$1")"
    [[ "${status}" == 0 ]] || fail "expected $1 to pass, got ${status}"
    [[ "$(checked_output)" == "checked=true " ]] ||
        fail "expected checked=true for $1, got '$(checked_output)'"
    grep -q "^Subnets .* are in vpc-1, one in each of $2.$" "${OUTPUT}" ||
        fail "missing success line for $1"
    if grep -q '^::' "${OUTPUT}"; then
        fail "unexpected annotation for $1"
    fi
}

# expect_errors <subnet IDs> <code>...
expect_errors() {
    local subnets="$1" status code
    shift
    status="$(run ok "${subnets}")"
    [[ "${status}" == 1 ]] || fail "expected ${subnets} to fail, got ${status}"
    for code in "$@"; do
        grep -q "^::error title=.*::\[${code}\] .*Rerun environment setup" \
            "${OUTPUT}" || fail "expected ${code} for ${subnets}"
    done
    [[ "$(grep -c '^::error' "${OUTPUT}")" == "$#" ]] ||
        fail "expected exactly $# errors for ${subnets}"
}

expect_pass subnet-0a1,subnet-0b1 "us-west-2a, us-west-2b"
expect_pass subnet-0c1,subnet-0a1,subnet-0b1 \
    "us-west-2a, us-west-2b, us-west-2c"
if grep -vE ' (eks describe-cluster|ec2 describe-(subnets|availability-zones)) ' \
    "${CALLS}"; then
    fail "the check made a call that isn't a read"
fi

expect_errors subnet-0a1,subnet-0a2,subnet-0b1 AWS_SUBNET_SHARED_ZONE
grep -q "more than one subnet in the same zone (us-west-2a: subnet-0a1 and \
subnet-0a2)" "${OUTPUT}" || fail "shared zone message"
grep -q 'a VPC endpoint takes one subnet per Availability Zone' "${OUTPUT}" ||
    fail "shared zone reason"

expect_errors subnet-0a1,subnet-0a2 AWS_SUBNET_TOO_FEW_ZONES \
    AWS_SUBNET_SHARED_ZONE
grep -q 'covers 1 standard Availability Zone(s) (us-west-2a)' "${OUTPUT}" ||
    fail "too few zones message"

expect_errors subnet-0a1,subnet-0d1 AWS_SUBNET_OUTSIDE_CLUSTER_VPC
grep -q "not in vpc-1, the VPC of EKS cluster 'radius-cluster'.*: \
subnet-0d1\." "${OUTPUT}" || fail "outside VPC message"

expect_errors subnet-0a1,subnet-0b1,subnet-0e1 AWS_SUBNET_ZONE_UNSUPPORTED
grep -q "Outpost, but managed data services need subnets in standard \
Availability Zones: subnet-0e1 (us-west-2-lax-1a)." "${OUTPUT}" ||
    fail "local zone message"

# An Outpost subnet reports its parent zone, which is standard, but neither
# counts as a standard zone nor escapes the one-per-zone rule.
expect_errors subnet-0a1,subnet-0f1 AWS_SUBNET_ZONE_UNSUPPORTED \
    AWS_SUBNET_TOO_FEW_ZONES
expect_errors subnet-0a1,subnet-0c1,subnet-0f1 AWS_SUBNET_ZONE_UNSUPPORTED \
    AWS_SUBNET_SHARED_ZONE
expect_errors subnet-0e1,subnet-0f1 AWS_SUBNET_ZONE_UNSUPPORTED \
    AWS_SUBNET_TOO_FEW_ZONES
grep -q 'covers 0 standard Availability Zone(s) (none)' "${OUTPUT}" ||
    fail "no standard zones message"

status="$(run ok subnet-0a1,subnet-0ff)"
[[ "${status}" == 1 ]] || fail "expected an unknown subnet to fail"
grep -q "^::error title=Subnet not found::\[AWS_SUBNET_NOT_FOUND\] .*The \
subnet ID 'subnet-0ff' does not exist.*Rerun environment setup" "${OUTPUT}" ||
    fail "subnet not found message"

status="$(run subnets-denied subnet-0a1,subnet-0b1)"
[[ "${status}" == 1 ]] || fail "expected a refused DescribeSubnets to fail"
grep -q "^::error title=AWS request failed::\[AWS_API_ERROR\] \
ec2:DescribeSubnets failed: aws: \\[ERROR\\]: An error occurred (UnauthorizedOperation)" \
    "${OUTPUT}" || fail "DescribeSubnets error message"
    status="$(run subnets-denied-long subnet-0a1,subnet-0b1)"
    [[ "${status}" == 1 ]] || fail "expected a refused DescribeSubnets to fail"
    grep -q "with an explicit deny in an identity-based policy" "${OUTPUT}" ||
        fail "long DescribeSubnets error lost its reason"
        grep -q "failed:  " "${OUTPUT}" && fail "leading blank line became a double space"

status="$(run zones-failed subnet-0a1,subnet-0b1)"
[[ "${status}" == 1 ]] || fail "expected a failed zone lookup to fail"
grep -q '\[AWS_API_ERROR\] ec2:DescribeAvailabilityZones failed: Could not' \
    "${OUTPUT}" || fail "DescribeAvailabilityZones error message"

# A cluster this step can't read is left to Verify EKS Access, without
# printing the AWS error that step classifies.
status="$(run cluster-denied subnet-0a1,subnet-0b1)"
[[ "${status}" == 0 ]] || fail "expected an unreadable cluster to pass"
grep -q "^::notice::Subnets were not checked because EKS cluster \
'radius-cluster' could not be read. Verify EKS Access reports why.$" \
    "${OUTPUT}" || fail "unreadable cluster notice"
# Verify rechecks the subnets after Verify EKS Access when this is false.
[[ "$(checked_output)" == "checked=false " ]] ||
    fail "expected checked=false for an unreadable cluster, got '$(checked_output)'"
if grep -qiE 'denied|authorized' "${OUTPUT}"; then
    fail "the AWS error leaked into the log"
fi
if grep -q ' ec2 ' "${CALLS}"; then
    fail "subnets were read without the cluster's VPC"
fi

# A deploy requires the check, so a cluster it can't read fails it rather than
# letting an unchecked subnet set through.
status="$(REQUIRE_CLUSTER=true run cluster-denied subnet-0a1,subnet-0b1)"
[[ "${status}" == 1 ]] || fail "expected a required check to fail on an unreadable cluster"
grep -q "^::error title=AWS request failed::\[AWS_API_ERROR\] \
eks:DescribeCluster for 'radius-cluster' failed: " "${OUTPUT}" ||
    fail "required check error message"
[[ -z "$(checked_output)" ]] ||
    fail "a failed required check wrote '$(checked_output)'"
if grep -q ' ec2 ' "${CALLS}"; then
    fail "subnets were read without the cluster's VPC"
fi
status="$(REQUIRE_CLUSTER=true run ok subnet-0a1,subnet-0b1)"
[[ "${status}" == 0 ]] || fail "expected a required check to pass with a readable cluster"
status="$(REQUIRE_CLUSTER=yes run ok subnet-0a1,subnet-0b1)"
[[ "${status}" == 2 ]] || fail "expected a bad REQUIRE_CLUSTER to stop the script"

echo "aws-subnet-check tests passed"
