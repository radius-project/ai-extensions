#!/bin/bash

# ============================================================================
# Behavior tests for steps 1 and 3 of the AWS one-time setup in
# docs/eng/CLOUD_E2E_RUNBOOK.md.
#
# Each step's bash block is extracted from the runbook and executed for real
# against stubs for `aws`, `eksctl` and `sleep` on PATH: no AWS account, no
# network. An administrator pastes these blocks, so a broken stop or retry
# leaves a cluster on extended support or a half-configured role unnoticed.
# The blocks also run under zsh when it is installed, since that is the
# default shell on macOS.
# ============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
readonly REPO_ROOT
readonly RUNBOOK="${REPO_ROOT}/docs/eng/CLOUD_E2E_RUNBOOK.md"

TEST_ROOT="$(mktemp -d)"
readonly TEST_ROOT
trap 'rm -rf "${TEST_ROOT}"' EXIT

readonly STUB_BIN="${TEST_ROOT}/bin"
mkdir -p "${STUB_BIN}"

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

pass() {
    echo "ok - $*"
}

assert_contains() {
    local haystack="$1" needle="$2" label="$3"
    case "${haystack}" in
    *"${needle}"*) ;;
    *) fail "${label}: expected to find '${needle}' in:
${haystack}" ;;
    esac
}

assert_equals() {
    local actual="$1" expected="$2" label="$3"
    [[ "${actual}" == "${expected}" ]] ||
        fail "${label}: expected '${expected}', got '${actual}'"
}

# ---------------------------------------------------------------------------
# Extract the first bash block after a numbered step. Keyed on the step's
# opening words so a rename breaks the extraction loudly rather than silently
# testing nothing.
# ---------------------------------------------------------------------------
extract_step() {
    awk -v start="$1" '
        index($0, start) == 1 { found = 1; next }
        found && $0 == "   ```bash" { capture = 1; next }
        capture && $0 == "   ```" { exit }
        capture { sub(/^   /, ""); print }
    ' "${RUNBOOK}"
}

readonly STEP1="${TEST_ROOT}/step1.sh"
readonly STEP3="${TEST_ROOT}/step3.sh"
extract_step "1. Create the clusters" >"${STEP1}"
extract_step "3. Create the test role" >"${STEP3}"
grep -q "upgrade-policy supportType=STANDARD" "${STEP1}" ||
    fail "could not extract step 1 (cluster creation) from ${RUNBOOK}"
grep -q "create-access-entry" "${STEP3}" ||
    fail "could not extract step 3 (test role) from ${RUNBOOK}"

readonly MAIN_CLUSTER="main-c"
readonly SECOND_CLUSTER="second-c"
readonly INVALID_PRINCIPAL="An error occurred (InvalidParameterException) when calling the CreateAccessEntry operation: The specified principalArn is invalid: invalid principal"

# ---------------------------------------------------------------------------
# Stubs. Every call is logged. `describe-update` reports InProgress on its
# first call for each cluster, then STUB_UPDATE_STATUS. `create-access-entry`
# fails with EKS's invalid-principal error for its first
# STUB_INVALID_PRINCIPAL_CALLS calls.
# ---------------------------------------------------------------------------
cat >"${STUB_BIN}/aws" <<'STUB'
#!/bin/bash
printf '%s\n' "$*" >>"${AWS_CALL_LOG}"
name=""
previous=""
for arg in "$@"; do
    [[ "${previous}" == "--name" ]] && name="${arg}"
    previous="${arg}"
done

count() {
    local file="${STUB_STATE}/$1" n
    n="$(cat "${file}" 2>/dev/null || echo 0)"
    n=$((n + 1))
    printf '%s' "${n}" >"${file}"
    echo "${n}"
}

case "$1 $2" in
"eks describe-cluster-versions")
    printf '%s\n' "${STUB_VERSION-1.37}"
    ;;
"eks create-addon" | "eks associate-access-policy" | "iam create-role" | "iam put-role-policy" | "iam wait") ;;
"eks update-cluster-config")
    if [[ -n "${STUB_UPDATE_REFUSED:-}" ]]; then
        echo "An error occurred (InvalidParameterException) when calling the UpdateClusterConfig operation: refused" >&2
        exit 254
    fi
    printf 'update-%s\n' "${name}"
    ;;
"eks describe-update")
    if [[ "$(count "describe-update-${name}")" == 1 ]]; then
        echo InProgress
    else
        printf '%s\n' "${STUB_UPDATE_STATUS:-Successful}"
    fi
    ;;
"eks describe-cluster")
    printf '%s\n' "${STUB_SUPPORT_TYPE:-STANDARD}"
    ;;
"eks create-access-entry")
    if [[ "$(count access-entry)" -le "${STUB_INVALID_PRINCIPAL_CALLS:-0}" ]]; then
        printf '%s\n' "${INVALID_PRINCIPAL}" >&2
        exit 254
    fi
    if [[ -n "${STUB_ACCESS_ENTRY_ERROR:-}" ]]; then
        printf '%s\n' "${STUB_ACCESS_ENTRY_ERROR}" >&2
        exit 254
    fi
    echo '{"accessEntry":{}}'
    ;;
*)
    echo "unstubbed aws call: $*" >&2
    exit 90
    ;;
esac
STUB
chmod +x "${STUB_BIN}/aws"

# Records the Kubernetes version in the config eksctl is handed.
cat >"${STUB_BIN}/eksctl" <<'STUB'
#!/bin/bash
config=""
previous=""
for arg in "$@"; do
    [[ "${previous}" == "-f" ]] && config="${arg}"
    previous="${arg}"
done
printf '%s | %s\n' "$*" "$(grep '^  version:' "${config}" | tr -d ' ')" >>"${EKSCTL_CALL_LOG}"
STUB
chmod +x "${STUB_BIN}/eksctl"

cat >"${STUB_BIN}/sleep" <<'STUB'
#!/bin/bash
printf 'sleep %s\n' "$*" >>"${SLEEP_CALL_LOG}"
STUB
chmod +x "${STUB_BIN}/sleep"

# ---------------------------------------------------------------------------
# Run a step from the repository root, as the runbook says to, with clean
# logs. Echoes combined output plus a trailing exit marker.
# ---------------------------------------------------------------------------
run_step() {
    local shell="$1" step="$2"
    shift 2

    rm -rf "${TEST_ROOT}/state" "${TEST_ROOT}/work"
    mkdir -p "${TEST_ROOT}/state" "${TEST_ROOT}/work"
    : >"${TEST_ROOT}/aws.log"
    : >"${TEST_ROOT}/eksctl.log"
    : >"${TEST_ROOT}/sleep.log"

    local exit_code=0
    (
        cd "${REPO_ROOT}"
        env -i \
            PATH="${STUB_BIN}:${PATH}" \
            HOME="${HOME}" \
            AWS_CALL_LOG="${TEST_ROOT}/aws.log" \
            EKSCTL_CALL_LOG="${TEST_ROOT}/eksctl.log" \
            SLEEP_CALL_LOG="${TEST_ROOT}/sleep.log" \
            STUB_STATE="${TEST_ROOT}/state" \
            INVALID_PRINCIPAL="${INVALID_PRINCIPAL}" \
            WORK="${TEST_ROOT}/work" \
            ACCOUNT=123456789012 \
            MAIN_REGION=us-east-2 MAIN_CLUSTER="${MAIN_CLUSTER}" \
            SECOND_REGION=us-west-1 SECOND_CLUSTER="${SECOND_CLUSTER}" \
            "$@" \
            "${shell}" "${step}" 2>&1
    ) || exit_code=$?
    echo "__exit__${exit_code}"
}

calls() {
    grep -c -- "$1" "${TEST_ROOT}/$2.log" || true
}

test_step1() {
    local shell="$1" output

    output="$(run_step "${shell}" "${STEP1}")"
    assert_contains "${output}" "__exit__0" "${shell} step 1 success: exits 0"
    assert_equals "$(calls 'version:"1.37"' eksctl)" "2" \
        "${shell} step 1 success: both clusters get the looked-up version"
    for file in main-cluster second-cluster; do
        assert_equals "$(grep -c '^  version: "1.37"$' "${TEST_ROOT}/work/${file}.yaml")" "1" \
            "${shell} step 1 success: ${file}.yaml has one version line"
    done
    grep -q "^  name: ${MAIN_CLUSTER}$" "${TEST_ROOT}/work/main-cluster.yaml" ||
        fail "${shell} step 1 success: main-cluster.yaml is rendered"
    assert_equals "$(calls "update-cluster-config" aws)" "2" \
        "${shell} step 1 success: both clusters are put on STANDARD"
    assert_equals "$(calls "sleep" sleep)" "2" \
        "${shell} step 1 success: waits while each update is in progress"
    pass "${shell}: step 1 creates both clusters on the version and waits for STANDARD"

    for version in None ""; do
        output="$(run_step "${shell}" "${STEP1}" STUB_VERSION="${version}")"
        assert_contains "${output}" "__exit__1" "${shell} step 1 lookup '${version}': exits 1"
        assert_contains "${output}" "isn't in standard support" \
            "${shell} step 1 lookup '${version}': says why"
        assert_equals "$(calls "create cluster" eksctl)" "0" \
            "${shell} step 1 lookup '${version}': creates nothing"
    done
    pass "${shell}: step 1 stops before creating anything without a standard-support version"

    output="$(run_step "${shell}" "${STEP1}" STUB_UPDATE_REFUSED=1)"
    assert_contains "${output}" "__exit__1" "${shell} step 1 refused: exits 1"
    assert_contains "${output}" "EKS refused to put ${MAIN_CLUSTER} on standard support" \
        "${shell} step 1 refused: names the cluster"
    assert_equals "$(calls "update-cluster-config" aws)" "1" \
        "${shell} step 1 refused: stops at the first cluster"
    pass "${shell}: step 1 stops when EKS refuses the STANDARD policy"

    output="$(run_step "${shell}" "${STEP1}" STUB_UPDATE_STATUS=Failed)"
    assert_contains "${output}" "__exit__1" "${shell} step 1 failed update: exits 1"
    assert_contains "${output}" "update update-${MAIN_CLUSTER} is Failed" \
        "${shell} step 1 failed update: reports the status"
    pass "${shell}: step 1 stops when the update fails"

    output="$(run_step "${shell}" "${STEP1}" STUB_UPDATE_STATUS=InProgress)"
    assert_contains "${output}" "__exit__1" "${shell} step 1 stuck update: exits 1"
    assert_contains "${output}" "update update-${MAIN_CLUSTER} is InProgress" \
        "${shell} step 1 stuck update: reports the status"
    assert_equals "$(calls "describe-update" aws)" "30" \
        "${shell} step 1 stuck update: polls a bounded number of times"
    pass "${shell}: step 1 stops when the update doesn't finish in time"

    output="$(run_step "${shell}" "${STEP1}" STUB_SUPPORT_TYPE=EXTENDED)"
    assert_contains "${output}" "__exit__1" "${shell} step 1 extended: exits 1"
    assert_contains "${output}" "support type is EXTENDED" \
        "${shell} step 1 extended: reports the support type"
    pass "${shell}: step 1 stops when a cluster isn't on STANDARD afterwards"
}

test_step3() {
    local shell="$1" output

    output="$(run_step "${shell}" "${STEP3}" STUB_INVALID_PRINCIPAL_CALLS=2)"
    assert_contains "${output}" "__exit__0" "${shell} step 3 lag: exits 0"
    wait_line="$(grep -n "iam wait role-exists" "${TEST_ROOT}/aws.log" | head -n 1 | cut -d: -f1)"
    entry_line="$(grep -n "create-access-entry" "${TEST_ROOT}/aws.log" | head -n 1 | cut -d: -f1)"
    [[ -n "${wait_line}" && "${wait_line}" -lt "${entry_line}" ]] ||
        fail "${shell} step 3 lag: waits for the role before the first access entry"
    assert_equals "$(calls "create-access-entry" aws)" "4" \
        "${shell} step 3 lag: retries the invalid-principal error"
    assert_equals "$(calls "sleep" sleep)" "2" "${shell} step 3 lag: backs off between attempts"
    assert_equals "$(calls "associate-access-policy" aws)" "2" \
        "${shell} step 3 lag: associates the policy on both clusters"
    pass "${shell}: step 3 retries EKS's invalid-principal error until the role propagates"

    output="$(run_step "${shell}" "${STEP3}" STUB_INVALID_PRINCIPAL_CALLS=99)"
    assert_contains "${output}" "__exit__1" "${shell} step 3 exhausted: exits 1"
    assert_contains "${output}" "${INVALID_PRINCIPAL}" "${shell} step 3 exhausted: shows the error"
    assert_equals "$(calls "create-access-entry" aws)" "6" "${shell} step 3 exhausted: tries 6 times"
    assert_equals "$(calls "associate-access-policy" aws)" "0" \
        "${shell} step 3 exhausted: associates nothing"
    pass "${shell}: step 3 gives up after 6 attempts"

    output="$(run_step "${shell}" "${STEP3}" STUB_ACCESS_ENTRY_ERROR="AccessDeniedException: denied")"
    assert_contains "${output}" "__exit__1" "${shell} step 3 other error: exits 1"
    assert_contains "${output}" "AccessDeniedException: denied" "${shell} step 3 other error: shows it"
    assert_equals "$(calls "create-access-entry" aws)" "1" "${shell} step 3 other error: doesn't retry"
    assert_equals "$(calls "associate-access-policy" aws)" "0" \
        "${shell} step 3 other error: associates nothing"
    pass "${shell}: step 3 stops at once on any other error"
}

shells=(bash)
if command -v zsh >/dev/null 2>&1; then
    shells+=(zsh)
else
    echo "zsh isn't installed, so the steps run under bash only."
fi
for shell in "${shells[@]}"; do
    test_step1 "${shell}"
    test_step3 "${shell}"
done

echo "All AWS setup runbook tests passed."
