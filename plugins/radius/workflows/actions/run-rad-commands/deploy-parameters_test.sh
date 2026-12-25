#!/bin/bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
TEST_ROOT="$(mktemp -d)"
readonly TEST_ROOT
trap 'rm -rf "${TEST_ROOT}"' EXIT

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

if ! command -v jq >/dev/null 2>&1; then
    fail "jq is required; run 'make install-jq'"
fi
REAL_JQ="$(command -v jq)"
readonly REAL_JQ

assert_param_present() {
    local expected="$1"
    local actual

    for actual in "${DEPLOY_ARGS[@]-}"; do
        if [[ "${actual}" == "${expected}" ]]; then
            return 0
        fi
    done

    fail "expected deploy parameters to contain '${expected}'"
}

assert_param_absent() {
    local unexpected="$1"
    local actual

    for actual in "${DEPLOY_ARGS[@]-}"; do
        if [[ "${actual}" == "${unexpected}" ]]; then
            fail "did not expect deploy parameters to contain '${unexpected}'"
        fi
    done
}

deploy_params_has_key() {
    [[ -n "${DEPLOY_PARAMS_JSON}" ]] || return 1
    printf '%s' "${DEPLOY_PARAMS_JSON}" |
        jq -e --arg k "$1" \
            'has($k) and (.[$k] != null) and (.[$k] != "")' \
            >/dev/null
}

reset_discovery() {
    DECLARED_APP_PARAMS=()
    DECLARED_SECURE_APP_PARAMS=()
    DECLARED_APP_PARAMS_LOADED=false
    GENERATED_APP_PARAMS=()
    SECRET_APP_PARAMS=()
    DEPLOY_ARGS=()
    : >"${BICEP_CALLS}"
}

write_template() {
    local parameters="$1"
    jq -n --argjson parameters "${parameters}" \
        '{parameters:$parameters, resources:[]}' >"${FAKE_ARM_TEMPLATE}"
}

run_generated_params_case() {
    local parameters="$1"

    reset_discovery
    write_template "${parameters}"
    load_declared_app_params "${APP_FILE}"
    append_generated_app_params
    if ((${#GENERATED_APP_PARAMS[@]} > 0)); then
        DEPLOY_ARGS+=("${GENERATED_APP_PARAMS[@]}")
    fi
}

run_secret_params_case() {
    local parameters="$1"

    reset_discovery
    write_template "${parameters}"
    load_declared_app_params "${APP_FILE}"
    append_generated_app_params
    append_param_secret_params
    if ((${#SECRET_APP_PARAMS[@]} > 0)); then
        DEPLOY_ARGS+=("${SECRET_APP_PARAMS[@]}")
    fi
}

readonly FAKE_ARM_TEMPLATE="${TEST_ROOT}/app.json"
readonly BICEP_CALLS="${TEST_ROOT}/bicep-calls"
readonly BICEP_BIN="${TEST_ROOT}/bicep"
readonly APP_FILE="${TEST_ROOT}/models/custom.bicep"

cat >"${BICEP_BIN}" <<'EOF'
#!/bin/bash
set -euo pipefail

printf '%s\n' "$*" >>"${BICEP_CALLS}"
if [[ "${BICEP_SHOULD_FAIL:-false}" == "true" ]]; then
    echo "synthetic compile failure" >&2
    exit 1
fi
[[ "$1" == "build" && "$3" == "--outfile" ]]
cp "${FAKE_ARM_TEMPLATE}" "$4"
EOF
chmod +x "${BICEP_BIN}"
mkdir -p "${TEST_ROOT}/models"
touch "${APP_FILE}" "${TEST_ROOT}/app.bicep" "${BICEP_CALLS}"
export BICEP_BIN BICEP_CALLS FAKE_ARM_TEMPLATE

# The production helper is sourced by the composite action.
# shellcheck source=.github/extension/actions/run-rad-commands/deploy-parameters.sh
source "${SCRIPT_DIR}/deploy-parameters.sh"

APP_IMAGE="ghcr.io/example/app:sha"
REGISTRY_USERNAME="octocat"
REGISTRY_PASSWORD="token"
DEPLOY_PARAMS_JSON=""

run_generated_params_case \
    '{"environment":{},"registryUsername":{},"registryPassword":{}}'
assert_param_absent "image=${APP_IMAGE}"
assert_param_present "registryUsername=${REGISTRY_USERNAME}"
assert_param_present "registryPassword=${REGISTRY_PASSWORD}"

run_generated_params_case \
    '{"environment":{},"image":{},"registryUsername":{},"registryPassword":{}}'
assert_param_present "image=${APP_IMAGE}"
assert_param_present "registryUsername=${REGISTRY_USERNAME}"
assert_param_present "registryPassword=${REGISTRY_PASSWORD}"

run_generated_params_case '{"environment":{}}'
assert_param_absent "image=${APP_IMAGE}"
assert_param_absent "registryUsername=${REGISTRY_USERNAME}"
assert_param_absent "registryPassword=${REGISTRY_PASSWORD}"

DEPLOY_PARAMS_JSON='{"registryUsername":"configured-user"}'
run_generated_params_case \
    '{"image":{},"registryUsername":{},"registryPassword":{}}'
assert_param_present "image=${APP_IMAGE}"
assert_param_absent "registryUsername=${REGISTRY_USERNAME}"
assert_param_present "registryPassword=${REGISTRY_PASSWORD}"
DEPLOY_PARAMS_JSON=""

# Architecture-aware build platforms: injected only when the app declares a
# `platforms` parameter and the deploy computed an effective platform list.
RADIUS_EFFECTIVE_BUILD_PLATFORMS="linux/amd64"

run_generated_params_case '{"platforms":{}}'
assert_param_present "platforms=linux/amd64"

# App does not declare `platforms`: nothing injected.
run_generated_params_case '{"environment":{}}'
assert_param_absent "platforms=linux/amd64"

# No effective platforms computed (feature off/undetermined): nothing injected.
RADIUS_EFFECTIVE_BUILD_PLATFORMS=""
run_generated_params_case '{"platforms":{}}'
assert_param_absent "platforms=linux/amd64"

# A value supplied via RADIUS_DEPLOY_PARAMS is not overridden by the computed one.
RADIUS_EFFECTIVE_BUILD_PLATFORMS="linux/amd64"
DEPLOY_PARAMS_JSON='{"platforms":"linux/arm64"}'
run_generated_params_case '{"platforms":{}}'
assert_param_absent "platforms=linux/amd64"
DEPLOY_PARAMS_JSON=""
RADIUS_EFFECTIVE_BUILD_PLATFORMS=""

reset_discovery
write_template '{"image":{}}'
load_declared_app_params "${APP_FILE}"
load_declared_app_params "${APP_FILE}"
[[ "$(wc -l <"${BICEP_CALLS}" | tr -d ' ')" == "1" ]] ||
    fail "expected the app template to compile once"
grep -Fq "build ${APP_FILE} --outfile" "${BICEP_CALLS}" ||
    fail "expected parameter discovery to compile the selected nested model"

reset_discovery
export BICEP_SHOULD_FAIL=true
if load_declared_app_params "${APP_FILE}"; then
    fail "expected a Bicep compilation failure to stop parameter discovery"
fi
unset BICEP_SHOULD_FAIL
[[ "${DECLARED_APP_PARAMS_LOADED}" == "false" ]] ||
    fail "failed compilation must not populate the parameter cache"

# A missing application file must fast-fail before the Bicep compiler is invoked.
reset_discovery
missing_app_file="${TEST_ROOT}/missing-app.bicep"
rm -f "${missing_app_file}"
if load_declared_app_params "${missing_app_file}" 2>"${TEST_ROOT}/missing-app.err"; then
    fail "expected a missing application file to stop parameter discovery"
fi
[[ "$(wc -l <"${BICEP_CALLS}" | tr -d ' ')" == "0" ]] ||
    fail "a missing application file must not invoke the Bicep compiler"
grep -q "not found on this branch/commit" "${TEST_ROOT}/missing-app.err" ||
    fail "expected a helpful not-found error for a missing application file"
[[ "${DECLARED_APP_PARAMS_LOADED}" == "false" ]] ||
    fail "a missing application file must not populate the parameter cache"

# A missing-file path containing workflow-command metacharacters must be escaped
# in the ::error:: annotation so it cannot break or inject the workflow command.
reset_discovery
injecting_app_file="${TEST_ROOT}/pct%evil.bicep"
rm -f "${injecting_app_file}"
if load_declared_app_params "${injecting_app_file}" 2>"${TEST_ROOT}/inject.err"; then
    fail "expected a missing application file to stop parameter discovery"
fi
grep -q 'pct%25evil.bicep' "${TEST_ROOT}/inject.err" ||
    fail "expected '%' in the app-file path to be escaped as %25 in the error"
grep -q 'pct%evil.bicep' "${TEST_ROOT}/inject.err" &&
    fail "expected the raw '%' app-file path to not appear unescaped in the error"

fake_jq_dir="${TEST_ROOT}/fake-jq"
mkdir "${fake_jq_dir}"
cat >"${fake_jq_dir}/jq" <<'EOF'
#!/bin/bash
set -euo pipefail

if [[ "$*" == *'(.parameters // {}) | keys[]'* ]]; then
    echo "synthetic parameter extraction failure" >&2
    exit 1
fi
exec "${REAL_JQ}" "$@"
EOF
chmod +x "${fake_jq_dir}/jq"
export REAL_JQ

reset_discovery
write_template '{"image":{}}'
original_path="${PATH}"
PATH="${fake_jq_dir}:${PATH}"
if load_declared_app_params "${APP_FILE}"; then
    PATH="${original_path}"
    fail "expected parameter extraction failure to stop discovery"
fi
PATH="${original_path}"
[[ "${DECLARED_APP_PARAMS_LOADED}" == "false" ]] ||
    fail "failed parameter extraction must not populate the parameter cache"

# Each RADIUS_PARAM_* secret goes to the declared secure parameter whose name
# matches without case. One the template doesn't declare (another app's, or a
# parameter the model dropped) is not passed, since rad deploy rejects it.
PARAM_SECRETS_JSON='{"RADIUS_PARAM_MONGODBPASSWORD":"m0ngo","RADIUS_PARAM_POSTGRESPASSWORD":"p=g w\"x","RADIUS_PARAM_REMOVED":"old","RADIUS_PARAM_PORT":"1"}'
run_secret_params_case \
    '{"mongoDbPassword":{"type":"securestring"},"postgresPassword":{"type":"secureString"},"port":{"type":"int"}}'
assert_param_present "mongoDbPassword=m0ngo"
assert_param_present 'postgresPassword=p=g w"x'
assert_param_absent "removed=old"
assert_param_absent "REMOVED=old"
# A parameter that is no longer secure is inlined by the extension instead.
assert_param_absent "port=1"
[[ "${#DEPLOY_ARGS[@]}" == "4" ]] ||
    fail "expected exactly two secret parameters, got ${DEPLOY_ARGS[*]}"

# A key in RADIUS_DEPLOY_PARAMS wins, so a value an earlier deploy used never
# changes.
DEPLOY_PARAMS_JSON='{"mongodbpassword":"legacy"}'
run_secret_params_case '{"mongoDbPassword":{"type":"securestring"}}'
assert_param_absent "mongoDbPassword=m0ngo"
DEPLOY_PARAMS_JSON=""

# A parameter the workflow passes itself is never replaced by a parameter
# secret, and neither are the ones rad deploy injects.
PARAM_SECRETS_JSON='{"RADIUS_PARAM_REGISTRYPASSWORD":"stolen","RADIUS_PARAM_IMAGE":"evil","RADIUS_PARAM_ENVIRONMENT":"x"}'
run_secret_params_case \
    '{"registryPassword":{"type":"securestring"},"image":{"type":"securestring"},"environment":{"type":"securestring"}}'
[[ "${#DEPLOY_ARGS[@]}" == "0" ]] ||
    fail "expected no secret parameters for workflow-supplied names, got ${DEPLOY_ARGS[*]}"

# The workflow matches names exactly, like the extension, which generates and
# stores a value for `RegistryPassword`. That value is passed.
run_secret_params_case '{"RegistryPassword":{"type":"securestring"}}'
assert_param_present "RegistryPassword=stolen"
[[ "${#DEPLOY_ARGS[@]}" == "2" ]] ||
    fail "expected only the stored RegistryPassword, got ${DEPLOY_ARGS[*]}"

# A value the workflow doesn't compute here, such as `platforms` with no
# computed list, comes from its secret.
PARAM_SECRETS_JSON='{"RADIUS_PARAM_PLATFORMS":"linux/arm64"}'
run_secret_params_case '{"platforms":{"type":"securestring"}}'
assert_param_present "platforms=linux/arm64"

# Stored values reach rad exactly, trailing newlines included.
PARAM_SECRETS_JSON='{"RADIUS_PARAM_PEM":"line1\nline2\n\n"}'
run_secret_params_case '{"pem":{"type":"securestring"}}'
assert_param_present $'pem=line1\nline2\n\n'

# No collected secrets: nothing to add.
PARAM_SECRETS_JSON=""
run_secret_params_case '{"mongoDbPassword":{"type":"securestring"}}'
[[ "${#DEPLOY_ARGS[@]}" == "0" ]] ||
    fail "expected no secret parameters without collected secrets"

# Two secure parameters that differ only by case would share one secret, so the
# deploy stops instead of passing one parameter's value to the other.
PARAM_SECRETS_JSON='{"RADIUS_PARAM_PW":"one"}'
reset_discovery
write_template '{"pw":{"type":"securestring"},"PW":{"type":"securestring"}}'
load_declared_app_params "${APP_FILE}"
if append_param_secret_params 2>"${TEST_ROOT}/collision.err"; then
    fail "expected a case collision to stop the deploy"
fi
grep -q "both use the environment secret RADIUS_PARAM_PW" \
    "${TEST_ROOT}/collision.err" ||
    fail "expected the collision error to name the shared secret"
PARAM_SECRETS_JSON=""

# Secrets that weren't collected stop a deploy that needs a stored value, but
# not one whose secure parameters RADIUS_DEPLOY_PARAMS supplies.
PARAM_SECRETS_COLLECTED=false
DEPLOY_PARAMS_JSON='{"postgresPassword":"legacy"}'
run_secret_params_case \
    '{"postgresPassword":{"type":"securestring"},"registryPassword":{"type":"securestring"},"port":{"type":"int"}}'
[[ "${#DEPLOY_ARGS[@]}" == "0" ]] ||
    fail "expected no secret parameters when they weren't collected"
reset_discovery
write_template \
    '{"postgresPassword":{"type":"securestring"},"dbPassword":{"type":"securestring","defaultValue":"[newGuid()]"}}'
load_declared_app_params "${APP_FILE}"
if append_param_secret_params 2>"${TEST_ROOT}/uncollected.err"; then
    fail "expected uncollected secrets to stop a deploy that needs a stored value"
fi
grep -q "the secure parameters dbPassword would deploy without their stored values" \
    "${TEST_ROOT}/uncollected.err" ||
    fail "expected the error to name the parameter without a value"
PARAM_SECRETS_COLLECTED=true
DEPLOY_PARAMS_JSON=""

run_deploy_params_json_case() {
    local parameters="$1"

    reset_discovery
    write_template "${parameters}"
    load_declared_app_params "${APP_FILE}"
    append_deploy_params_json_params >"${TEST_ROOT}/json-params.out"
    if ((${#DEPLOY_JSON_APP_PARAMS[@]} > 0)); then
        DEPLOY_ARGS+=("${DEPLOY_JSON_APP_PARAMS[@]}")
    fi
}

# A model that no longer declares a parameter an earlier model stored, such as
# a generated CA bundle, deploys with every other stored value unchanged. This
# is the same on Azure and AWS, which share this action. rad deploy rejects an
# undeclared parameter.
DEPLOY_PARAMS_JSON='{"postgresPassword":"p=g w\"x","documentDbCaBundle":"random","registryUsername":"octocat"}'
run_deploy_params_json_case \
    '{"postgresPassword":{"type":"securestring"},"registryUsername":{"type":"string"}}'
assert_param_present 'postgresPassword=p=g w"x'
assert_param_present "registryUsername=octocat"
assert_param_absent "documentDbCaBundle=random"
[[ "${#DEPLOY_ARGS[@]}" == "4" ]] ||
    fail "expected only the declared parameters, got ${DEPLOY_ARGS[*]}"
grep -q "RADIUS_DEPLOY_PARAMS has documentDbCaBundle, which the application template doesn't declare" \
    "${TEST_ROOT}/json-params.out" ||
    fail "expected a notice that names the skipped key"
grep -q "random" "${TEST_ROOT}/json-params.out" &&
    fail "the notice must not print a stored value"

# A key can't add a workflow command of its own.
DEPLOY_PARAMS_JSON='{"bad\n::error::forged":"x","pct%":"y"}'
run_deploy_params_json_case '{}'
[[ "$(wc -l <"${TEST_ROOT}/json-params.out")" -eq 1 ]] ||
    fail "expected the notice on one line"
grep -q 'has bad ::error::forged pct%25,' "${TEST_ROOT}/json-params.out" ||
    fail "expected escaped key names in the notice"

# Names match without case, as ARM does, and keep the stored spelling.
DEPLOY_PARAMS_JSON='{"MONGODBPASSWORD":"m0ngo"}'
run_deploy_params_json_case '{"mongoDbPassword":{"type":"securestring"}}'
assert_param_present "MONGODBPASSWORD=m0ngo"
[[ ! -s "${TEST_ROOT}/json-params.out" ]] ||
    fail "expected no notice when every key is declared"

# Nothing stored: nothing passed.
DEPLOY_PARAMS_JSON=""
run_deploy_params_json_case '{"mongoDbPassword":{"type":"securestring"}}'
[[ "${#DEPLOY_ARGS[@]}" == "0" ]] ||
    fail "expected no parameters without RADIUS_DEPLOY_PARAMS"

# The same model with the dropped key stored in the other format,
# RADIUS_PARAM_*: only the declared secure parameter is passed.
PARAM_SECRETS_JSON='{"RADIUS_PARAM_POSTGRESPASSWORD":"keep","RADIUS_PARAM_DOCUMENTDBCABUNDLE":"random"}'
run_secret_params_case '{"postgresPassword":{"type":"securestring"}}'
assert_param_present "postgresPassword=keep"
[[ "${#DEPLOY_ARGS[@]}" == "2" ]] ||
    fail "expected only postgresPassword from the parameter secrets, got ${DEPLOY_ARGS[*]}"
PARAM_SECRETS_JSON=""

action_file="${SCRIPT_DIR}/action.yml"
[[ "$(grep -c 'append_deploy_params_json_params' "${action_file}")" == "2" ]] ||
    fail "expected both deploy paths to pass only declared RADIUS_DEPLOY_PARAMS keys"
grep -q '_pval=' "${action_file}" &&
    fail "expected no deploy path to pass every RADIUS_DEPLOY_PARAMS key"
[[ "$(grep -c 'append_param_secret_params' "${action_file}")" == "2" ]] ||
    fail "expected both deploy paths to pass parameter secrets"
[[ "$(grep -c 'append_generated_app_params' "${action_file}")" == "2" ]] ||
    fail "expected both deploy paths to use generated parameter filtering"

# The "Verify app namespace" step must tolerate a missing app file so it cannot
# pre-empt the actionable not-found error raised in Run rad commands. Guard
# against regression by requiring the grep there to use the `|| true` form.
grep -qE "grep -oP .*head -1 \|\| true" "${action_file}" ||
    fail "expected the app-name grep in action.yml to tolerate a missing file via '|| true'"

grep -q 'deploy-progress/progress.sh' "${action_file}" ||
    fail "expected run-rad-commands to source the live progress helper"
[[ "$(grep -c 'start_live_deploy_progress' "${action_file}")" == "2" ]] ||
    fail "expected live progress around the custom and default app deploy paths"
[[ "$(grep -c 'stop_live_deploy_progress' "${action_file}")" -ge "5" ]] ||
    fail "expected live progress cleanup on success, failure, and EXIT"
grep -q 'artifact-uploader/dist/index.js' "${action_file}" ||
    fail "expected live progress to use the bundled official artifact client"

echo "run-rad-commands deploy parameter tests passed"
