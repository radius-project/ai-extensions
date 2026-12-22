#!/bin/bash

# Tests the route verification helpers that the "Run rad commands" step sources.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
TEST_ROOT="$(mktemp -d)"
readonly TEST_ROOT
trap 'rm -rf "${TEST_ROOT}"' EXIT
readonly FAKE_SCRIPT="${TEST_ROOT}/routes-gateway.sh"
readonly FAKE_ENV="${TEST_ROOT}/fake-env"
readonly OUTPUT="${TEST_ROOT}/output"

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

# Stands in for manage-routes-gateway/routes-gateway.sh: records what it was
# given, writes FAKE_RESULT to the result file, and exits with FAKE_EXIT.
cat >"${FAKE_SCRIPT}" <<'EOF'
#!/bin/bash
set -euo pipefail
printf 'MODE=%s\nENVIRONMENT_NAME=%s\nAPP_FILE=%s\nTARGET_KUBECONFIG=%s\nVERIFY_GATEWAY=%s\nRESULT=%s\n' \
    "${MODE}" "${ENVIRONMENT_NAME}" "${APP_FILE}" "${TARGET_KUBECONFIG}" \
    "${VERIFY_GATEWAY}" "${ROUTES_VERIFY_RESULT}" >"${FAKE_ENV}"
printf '%s' "${FAKE_RESULT}" >"${ROUTES_VERIFY_RESULT}"
exit "${FAKE_EXIT}"
EOF
export FAKE_ENV

# shellcheck source=.github/extension/actions/run-rad-commands/routes-verification.sh
source "${SCRIPT_DIR}/routes-verification.sh"

reset() {
    ROUTES_VERIFY_APP_DEPLOYED=false
    ROUTES_VERIFY_SKIP_REASON=""
    ROUTES_VERIFY_GROUP_SWITCHED=false
    ROUTES_REJECTED_JSON='[]'
    ENVIRONMENT="prod"
    APP_FILE=".radius/app.bicep"
    RADIUS_TARGET_KUBECONFIG="/tmp/target-kubeconfig"
    RADIUS_ROUTES_VERIFY_GATEWAY="radius-system/radius"
    FAKE_RESULT='[]'
    FAKE_EXIT=0
    export FAKE_RESULT FAKE_EXIT RADIUS_TARGET_KUBECONFIG
    export RADIUS_ROUTES_VERIFY_GATEWAY
    rm -f "${FAKE_ENV}"
}

# Runs the helper in this shell, so its variables are visible afterwards.
verify() {
    local code=0
    run_routes_verification "${FAKE_SCRIPT}" >"${OUTPUT}" 2>&1 || code=$?
    VERIFY_CODE="${code}"
}

# Nothing runs until the app file deploys.
reset
verify
[[ "${VERIFY_CODE}" == 0 && ! -f "${FAKE_ENV}" ]] ||
    fail "verification ran without an app deploy"

# A default deploy runs it with the step's environment, app, and Gateway.
reset
routes_verify_note_app_deploy
verify
[[ "${VERIFY_CODE}" == 0 ]] || fail "accepted routes must not fail the step"
grep -qx 'MODE=verify' "${FAKE_ENV}" || fail "verify mode was not requested"
grep -qx 'ENVIRONMENT_NAME=prod' "${FAKE_ENV}" || fail "environment not passed"
grep -qx 'APP_FILE=.radius/app.bicep' "${FAKE_ENV}" || fail "app file not passed"
grep -qx 'TARGET_KUBECONFIG=/tmp/target-kubeconfig' "${FAKE_ENV}" ||
    fail "target kubeconfig not passed"
grep -qx 'VERIFY_GATEWAY=radius-system/radius' "${FAKE_ENV}" ||
    fail "the Gateway from ensure was not passed"
result_file="$(sed -n 's/^RESULT=//p' "${FAKE_ENV}")"
[[ ! -e "${result_file}" ]] || fail "the verify result file was left behind"
[[ "${ROUTES_REJECTED_JSON}" == '[]' ]] || fail "accepted routes recorded rejections"

# Without a Gateway from ensure, nothing runs.
reset
RADIUS_ROUTES_VERIFY_GATEWAY=""
routes_verify_note_app_deploy
verify
[[ "${VERIFY_CODE}" == 0 && ! -f "${FAKE_ENV}" ]] ||
    fail "verification ran without a Gateway from ensure"

# A rejection fails the step and hands the rejected routes to the result.
reset
routes_verify_note_app_deploy deploy .radius/app.bicep -e prod
FAKE_EXIT=3
FAKE_RESULT="$(jq -nc '[{resourceId: "/r/front", message: "rejected"}]')"
export FAKE_EXIT FAKE_RESULT
verify
[[ "${VERIFY_CODE}" != 0 ]] || fail "a rejected route must fail the step"
[[ "${ROUTES_REJECTED_JSON}" == "${FAKE_RESULT}" ]] ||
    fail "rejected routes not recorded: ${ROUTES_REJECTED_JSON}"

# Still a failure when the result can't be read; the annotation carries it.
reset
routes_verify_note_app_deploy
FAKE_EXIT=3
FAKE_RESULT='not json'
export FAKE_EXIT FAKE_RESULT
verify
[[ "${VERIFY_CODE}" != 0 ]] || fail "a rejection with a bad result must fail"
[[ "${ROUTES_REJECTED_JSON}" == '[]' ]] || fail "a bad result must record nothing"

# Verification that can't finish keeps the deploy's result.
for code in 4 7; do
    reset
    routes_verify_note_app_deploy
    FAKE_EXIT="${code}"
    export FAKE_EXIT
    verify
    [[ "${VERIFY_CODE}" == 0 ]] || fail "exit ${code} must not fail the step"
done
grep -qF '::warning::Route verification stopped unexpectedly (exit 7)' "${OUTPUT}" ||
    fail "an unexpected exit must warn: $(cat "${OUTPUT}")"

# A deploy aimed somewhere else is not this check's to verify.
for args in \
    "deploy app.bicep -g other" \
    "deploy app.bicep --group=other" \
    "deploy app.bicep -w other" \
    "deploy app.bicep --application other" \
    "deploy app.bicep -e dev" \
    "deploy app.bicep -edev" \
    "deploy app.bicep -gother" \
    "deploy app.bicep --environment=dev"; do
    reset
    # shellcheck disable=SC2086
    routes_verify_note_app_deploy ${args}
    verify
    [[ "${VERIFY_CODE}" == 0 && ! -f "${FAKE_ENV}" ]] ||
        fail "${args}: verification should be skipped"
    grep -qF '::warning::Route verification skipped:' "${OUTPUT}" ||
        fail "${args}: expected a skip warning"
done

for args in "deploy app.bicep -e prod" "deploy app.bicep --environment=prod" \
    "deploy app.bicep -eprod" "deploy app.bicep -e=prod" \
    "deploy app.bicep -e prod -g default" "deploy app.bicep --workspace=default" \
    "deploy app.bicep -p image=x"; do
    reset
    # shellcheck disable=SC2086
    routes_verify_note_app_deploy ${args}
    verify
    [[ -f "${FAKE_ENV}" ]] || fail "${args}: verification should run"
done

# The latest app deploy decides, so an earlier skipped one doesn't stick.
reset
routes_verify_note_app_deploy deploy app.bicep -g other
routes_verify_note_app_deploy deploy app.bicep -e prod
verify
[[ -f "${FAKE_ENV}" ]] || fail "a later eligible deploy should be verified"

# A group switch anywhere in the commands leaves the target unknown.
for order in before after; do
    reset
    [[ "${order}" == before ]] && routes_verify_note_command "group switch other"
    routes_verify_note_command "deploy app.bicep -e prod"
    routes_verify_note_app_deploy deploy app.bicep -e prod
    [[ "${order}" == after ]] && routes_verify_note_command "group switch other"
    verify
    [[ ! -f "${FAKE_ENV}" ]] || fail "group switch ${order}: verification should be skipped"
    grep -qF 'skipped: the commands switch the resource group' "${OUTPUT}" ||
        fail "group switch ${order}: expected a skip warning"
done
reset
routes_verify_note_command "group show default"
routes_verify_note_app_deploy
verify
[[ -f "${FAKE_ENV}" ]] || fail "other group commands must not skip verification"

echo "route verification tests passed"
