#!/bin/bash

# Tests validate-aws-inputs.sh: valid settings pass, each bad or empty
# variable fails with a coded annotation that names it, every problem is
# reported in one run, the optional checks run only when required, and a value
# can't inject a workflow command.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT="${SCRIPT_DIR}/validate-aws-inputs.sh"
TEST_ROOT="$(mktemp -d)"
readonly TEST_ROOT
readonly OUTPUT="${TEST_ROOT}/output.log"
trap 'rm -rf "${TEST_ROOT}"' EXIT

readonly ACCOUNT=111122223333
readonly REPO_ID=987654
readonly BOUNDARY="arn:aws:iam::${ACCOUNT}:policy/radius/apps/${REPO_ID}/dev/\
radius-app-boundary-${REPO_ID}-dev"

fail() {
    echo "FAIL: $*" >&2
    cat "${OUTPUT}" >&2
    exit 1
}

# Runs the script with valid settings, overridden by NAME=value arguments.
run() {
    local status=0
    env -i PATH="${PATH}" \
        AWS_ROLE_ARN="arn:aws:iam::${ACCOUNT}:role/radius/radius-deploy" \
        AWS_ACCOUNT_ID="${ACCOUNT}" \
        AWS_REGION=us-west-2 \
        AWS_EKS_CLUSTER_NAME=radius-cluster \
        RADIUS_SUBNET_IDS=subnet-0a1,subnet-0b2 \
        REQUIRE_SUBNET_IDS=true \
        AWS_APP_BOUNDARY_ARN="${BOUNDARY}" \
        REQUIRE_APP_BOUNDARY_ARN=true \
        GITHUB_REPOSITORY_ID="${REPO_ID}" \
        "$@" bash "${SCRIPT}" >"${OUTPUT}" 2>&1 || status=$?
    echo "${status}"
}

expect_pass() {
    local status
    status="$(run "$@")"
    [[ "${status}" == 0 ]] || fail "expected pass for $*, got ${status}"
    grep -q '^AWS environment variables are valid.$' "${OUTPUT}" ||
        fail "missing success line for $*"
    if grep -q '^::error' "${OUTPUT}"; then
        fail "unexpected error annotation for $*"
    fi
}

# expect_error <code> <variable> NAME=value...
expect_error() {
    local code="$1" variable="$2" status
    shift 2
    status="$(run "$@")"
    [[ "${status}" == 1 ]] || fail "expected exit 1 for $*, got ${status}"
    grep -q "^::error title=${variable} is .*::\[${code}\] ${variable} " \
        "${OUTPUT}" || fail "expected ${code} for ${variable} with $*"
    [[ "$(grep -c '^::error' "${OUTPUT}")" == 1 ]] ||
        fail "expected one error for $*"
}

expect_pass
expect_pass AWS_ROLE_ARN="arn:aws-us-gov:iam::${ACCOUNT}:role/deploy" \
    AWS_REGION=us-gov-west-1
expect_pass AWS_EKS_CLUSTER_NAME="a$(printf 'b%.0s' {1..99})"
expect_pass AWS_EKS_CLUSTER_NAME=0_cluster-name
expect_pass RADIUS_SUBNET_IDS= REQUIRE_SUBNET_IDS=false
expect_pass AWS_APP_BOUNDARY_ARN= REQUIRE_APP_BOUNDARY_ARN=false \
    GITHUB_REPOSITORY_ID=

expect_error AWS_INPUT_MISSING AWS_ROLE_ARN AWS_ROLE_ARN=
expect_error AWS_INPUT_INVALID AWS_ROLE_ARN AWS_ROLE_ARN=radius-deploy
expect_error AWS_INPUT_INVALID AWS_ROLE_ARN \
    AWS_ROLE_ARN="arn:aws:iam::${ACCOUNT}:user/someone"
expect_error AWS_INPUT_INVALID AWS_ROLE_ARN \
    AWS_ROLE_ARN="arn:aws:iam::444455556666:role/deploy"
grep -q 'AWS_ROLE_ARN is in AWS account 444455556666, but AWS_ACCOUNT_ID is' \
    "${OUTPUT}" || fail "account mismatch message"

expect_error AWS_INPUT_MISSING AWS_ACCOUNT_ID AWS_ACCOUNT_ID=
expect_error AWS_INPUT_INVALID AWS_ACCOUNT_ID AWS_ACCOUNT_ID=11112222333
expect_error AWS_INPUT_INVALID AWS_ACCOUNT_ID AWS_ACCOUNT_ID=1111222233334

expect_error AWS_INPUT_MISSING AWS_REGION AWS_REGION=
expect_error AWS_INPUT_INVALID AWS_REGION AWS_REGION=us-west
expect_error AWS_INPUT_INVALID AWS_REGION AWS_REGION=US-WEST-2

expect_error AWS_INPUT_MISSING AWS_EKS_CLUSTER_NAME AWS_EKS_CLUSTER_NAME=
expect_error AWS_INPUT_INVALID AWS_EKS_CLUSTER_NAME \
    AWS_EKS_CLUSTER_NAME="a$(printf 'b%.0s' {1..100})"
expect_error AWS_INPUT_INVALID AWS_EKS_CLUSTER_NAME \
    AWS_EKS_CLUSTER_NAME=-cluster
expect_error AWS_INPUT_INVALID AWS_EKS_CLUSTER_NAME \
    AWS_EKS_CLUSTER_NAME=my.cluster

expect_error AWS_INPUT_MISSING RADIUS_SUBNET_IDS RADIUS_SUBNET_IDS=
expect_error AWS_INPUT_INVALID RADIUS_SUBNET_IDS \
    "RADIUS_SUBNET_IDS=subnet-0a1, subnet-0b2"
expect_error AWS_INPUT_INVALID RADIUS_SUBNET_IDS \
    'RADIUS_SUBNET_IDS=["subnet-0a1","subnet-0b2"]'
expect_error AWS_INPUT_INVALID RADIUS_SUBNET_IDS \
    RADIUS_SUBNET_IDS=subnet-0a1,subnet-0b2,subnet-0a1
grep -q 'RADIUS_SUBNET_IDS lists subnet-0a1 more than once.' "${OUTPUT}" ||
    fail "duplicate subnet message"

expect_error AWS_INPUT_MISSING AWS_APP_BOUNDARY_ARN AWS_APP_BOUNDARY_ARN=
expect_error AWS_INPUT_INVALID AWS_APP_BOUNDARY_ARN \
    AWS_APP_BOUNDARY_ARN="${BOUNDARY/${REPO_ID}\/dev/111\/dev}"
expect_error AWS_INPUT_INVALID AWS_APP_BOUNDARY_ARN \
    AWS_APP_BOUNDARY_ARN="${BOUNDARY/${ACCOUNT}/444455556666}"

# One run reports every problem, and an account it can't read doesn't add
# account mismatch errors for the role or boundary.
status="$(run AWS_ACCOUNT_ID=bad AWS_REGION= AWS_EKS_CLUSTER_NAME=-x \
    RADIUS_SUBNET_IDS=subnet-x)"
[[ "${status}" == 1 ]] || fail "expected several problems to fail"
[[ "$(grep -c '^::error' "${OUTPUT}")" == 4 ]] ||
    fail "expected four errors for four bad variables"
grep -q 'Found 4 invalid AWS setting(s). Nothing was changed.' "${OUTPUT}" ||
    fail "missing problem count"

# A crafted value can't end the annotation or start another command.
status="$(run AWS_EKS_CLUSTER_NAME=$'x\n::warning::injected %0A')"
[[ "${status}" == 1 ]] || fail "expected injected value to fail"
if grep -q '^::warning' "${OUTPUT}"; then
    fail "a value started a workflow command"
fi
grep -q "is 'x%0A::warning::injected %250A'" "${OUTPUT}" ||
    fail "value was not escaped"

readonly PACK_REF=0123456789abcdef0123456789abcdef01234567
readonly PACK_URL="https://raw.githubusercontent.com/radius-project/\
resource-types-contrib/${PACK_REF}/recipe-packs/aws-eks/aws-eks.bicep"
expect_pass REQUIRE_RECIPE_PACK=true RECIPE_PACK_URL="${PACK_URL}" \
    RECIPE_PACK_REF="${PACK_REF}"
expect_pass RECIPE_PACK_URL= RECIPE_PACK_REF=
for ref in "" main "${PACK_REF:1}" "${PACK_REF^^}" \
    fedcba9876543210fedcba9876543210fedcba98 "{{AWS_EKS_RECIPE_PACK_REF}}"; do
    expect_error RECIPE_PACK_INVALID RECIPE_PACK_REF REQUIRE_RECIPE_PACK=true \
        RECIPE_PACK_URL="${PACK_URL}" RECIPE_PACK_REF="${ref}"
done
expect_error RECIPE_PACK_INVALID RECIPE_PACK_REF REQUIRE_RECIPE_PACK=true \
    RECIPE_PACK_URL= RECIPE_PACK_REF="${PACK_REF}"

# Commands run-rad-commands accepts today still pass.
expect_pass RAD_COMMANDS=
expect_pass "RAD_COMMANDS= "
expect_pass "RAD_COMMANDS=deploy .radius/app.bicep --environment dev"
expect_pass 'RAD_COMMANDS=["deploy app.bicep","app graph app -o json"]'
expect_pass 'RAD_COMMANDS=[]'
expect_pass 'RAD_COMMANDS=["", "  ", "version"]'
expect_pass $'RAD_COMMANDS= [ "app list" ]\n'
for commands in '[] ["deploy app.bicep"]' '["deploy app.bicep"]["version"]' \
    '"deploy app.bicep"' '{"deploy": "app.bicep"}' 42 \
    '["deploy app.bicep", 1]' '[["deploy app.bicep"]]' \
    'install kubernetes' ' deploy app.bicep' '["deploy app.bicep","upgrade"]' \
    '["deploy app.bicep"' $'["version","deploy a.bicep\\nworkspace create"]'; do
    expect_error RAD_COMMANDS_INVALID rad_commands "RAD_COMMANDS=${commands}"
done
# The command text can carry parameters, so it is not printed.
status="$(run 'RAD_COMMANDS=["deploy a.bicep --parameters pw=hunter2","hunter2"]')"
[[ "${status}" == 1 ]] || fail "expected a disallowed command to fail"
if grep -q hunter2 "${OUTPUT}"; then
    fail "rad_commands text was printed"
fi

expect_pass RADIUS_DEPLOY_PARAMS=
expect_pass $'RADIUS_DEPLOY_PARAMS= \n'
expect_pass 'RADIUS_DEPLOY_PARAMS={}'
expect_pass 'RADIUS_DEPLOY_PARAMS={"password": "p@ss", "count": 2}'
for params in '{"password": "s3cr3t-value"' \
    '{"password": "s3cr3t-value"} {}' '[{"password": "s3cr3t-value"}]' \
    '"s3cr3t-value"' 's3cr3t-value' 'null' '{"count": 01, "k": "s3cr3t-value"}' \
    '{"k": "s3cr3t-value", "n": NaN}' '{"k": "s3cr3t-value",}'; do
    expect_error DEPLOY_PARAMS_INVALID RADIUS_DEPLOY_PARAMS \
        "RADIUS_DEPLOY_PARAMS=${params}"
    if grep -q s3cr3t "${OUTPUT}"; then
        fail "RADIUS_DEPLOY_PARAMS was printed for ${params}"
    fi
done

status="$(run REQUIRE_SUBNET_IDS=yes)"
[[ "${status}" == 2 ]] || fail "expected a bad flag to stop the script"
grep -q "REQUIRE_SUBNET_IDS must be 'true' or 'false', got 'yes'." \
    "${OUTPUT}" || fail "bad flag message"
status="$(run GITHUB_REPOSITORY_ID=)"
[[ "${status}" == 2 ]] || fail "expected a missing repository ID to stop"

echo "validate-aws-inputs tests passed"
