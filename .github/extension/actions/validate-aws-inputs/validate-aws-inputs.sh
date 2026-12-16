#!/bin/bash

# Offline checks of the AWS settings an AWS workflow reads from its GitHub
# environment. Each problem becomes a coded error annotation that names the
# variable and the fix. Every variable is checked before the script fails, so
# one run lists every problem.
#
# Environment:
#   AWS_ROLE_ARN, AWS_ACCOUNT_ID, AWS_REGION, AWS_EKS_CLUSTER_NAME  checked
#   RADIUS_SUBNET_IDS     checked when REQUIRE_SUBNET_IDS is "true"
#   AWS_APP_BOUNDARY_ARN  checked when REQUIRE_APP_BOUNDARY_ARN is "true";
#                         needs GITHUB_REPOSITORY_ID
#   RECIPE_PACK_URL, RECIPE_PACK_REF  checked when REQUIRE_RECIPE_PACK is "true"
#   RAD_COMMANDS          checked when set
#   RADIUS_DEPLOY_PARAMS  checked when set; a secret, so never printed
# Needs jq, and node when RADIUS_DEPLOY_PARAMS is set.

set -euo pipefail

# shellcheck source=.github/extension/scripts/workflow-annotation.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/workflow-annotation.sh"
# shellcheck source=.github/extension/actions/run-rad-commands/allowed-commands.sh
source "$(dirname "${BASH_SOURCE[0]}")/../run-rad-commands/allowed-commands.sh"

readonly FIX="Rerun environment setup to record it again, or correct it in \
this GitHub environment's variables."
# The same patterns as the deploy workflow and core's isEksClusterName.
readonly ACCOUNT_PATTERN='^[0-9]{12}$'
readonly REGION_PATTERN='^[a-z]{2}(-gov)?-[a-z]+-[0-9]$'
readonly CLUSTER_PATTERN='^[0-9A-Za-z][A-Za-z0-9_-]{0,99}$'
readonly SUBNETS_PATTERN='^subnet-[0-9a-f]+(,subnet-[0-9a-f]+)*$'
readonly ROLE_PATTERN='^arn:aws(-cn|-us-gov)?:iam::([0-9]{12}):role/[A-Za-z0-9+=,.@_/-]+$'
readonly NAME_CHARS='[A-Za-z0-9+=,.@_-]+'
readonly COMMANDS_FIX="Pass one rad command, such as 'deploy app.bicep', or \
one JSON array of them, in the rad_commands input or the RADIUS_RAD_COMMANDS \
variable."

problems=0

invalid() {
    local variable="$1" message="$2"
    annotate error AWS_INPUT_INVALID "${variable} is not valid" \
        "${message} ${FIX}"
    problems=$((problems + 1))
}

# A problem with a fix of its own, rather than the environment variables' FIX.
problem() {
    annotate error "$1" "$2" "$3"
    problems=$((problems + 1))
}

missing() {
    annotate error AWS_INPUT_MISSING "${1} is not set" \
        "${1} is empty in this GitHub environment. ${FIX}"
    problems=$((problems + 1))
}

require_flag() {
    case "$2" in
        true | false) ;;
        *)
            echo "$1 must be 'true' or 'false', got '$2'." >&2
            exit 2
            ;;
    esac
}

check_account() {
    if [[ -z "${AWS_ACCOUNT_ID:-}" ]]; then
        missing AWS_ACCOUNT_ID
    elif ! [[ "${AWS_ACCOUNT_ID}" =~ ${ACCOUNT_PATTERN} ]]; then
        invalid AWS_ACCOUNT_ID "AWS_ACCOUNT_ID is '${AWS_ACCOUNT_ID}', \
not a 12-digit AWS account ID."
    else
        return 0
    fi
    return 1
}

check_role() {
    local account_valid="$1"
    if [[ -z "${AWS_ROLE_ARN:-}" ]]; then
        missing AWS_ROLE_ARN
    elif ! [[ "${AWS_ROLE_ARN}" =~ ${ROLE_PATTERN} ]]; then
        invalid AWS_ROLE_ARN "AWS_ROLE_ARN is '${AWS_ROLE_ARN}', not an IAM \
role ARN such as arn:aws:iam::111122223333:role/radius-deploy."
    elif [[ "${account_valid}" == true &&
        "${BASH_REMATCH[2]}" != "${AWS_ACCOUNT_ID}" ]]; then
        invalid AWS_ROLE_ARN "AWS_ROLE_ARN is in AWS account \
${BASH_REMATCH[2]}, but AWS_ACCOUNT_ID is ${AWS_ACCOUNT_ID}. Radius would act \
in one account and record resources under the other."
    fi
}

check_region() {
    if [[ -z "${AWS_REGION:-}" ]]; then
        missing AWS_REGION
    elif ! [[ "${AWS_REGION}" =~ ${REGION_PATTERN} ]]; then
        invalid AWS_REGION "AWS_REGION is '${AWS_REGION}', not an AWS Region \
such as us-west-2."
    fi
}

check_cluster() {
    if [[ -z "${AWS_EKS_CLUSTER_NAME:-}" ]]; then
        missing AWS_EKS_CLUSTER_NAME
    elif ! [[ "${AWS_EKS_CLUSTER_NAME}" =~ ${CLUSTER_PATTERN} ]]; then
        invalid AWS_EKS_CLUSTER_NAME "AWS_EKS_CLUSTER_NAME is \
'${AWS_EKS_CLUSTER_NAME}'. An EKS cluster name has 1 to 100 letters, digits, \
hyphens, and underscores, and starts with a letter or digit."
    fi
}

check_subnets() {
    local duplicates
    if [[ -z "${RADIUS_SUBNET_IDS:-}" ]]; then
        missing RADIUS_SUBNET_IDS
    elif ! [[ "${RADIUS_SUBNET_IDS}" =~ ${SUBNETS_PATTERN} ]]; then
        invalid RADIUS_SUBNET_IDS "RADIUS_SUBNET_IDS is \
'${RADIUS_SUBNET_IDS}', not a comma-separated list of subnet IDs with no \
spaces, such as subnet-0abc,subnet-0def."
    else
        duplicates="$(tr ',' '\n' <<<"${RADIUS_SUBNET_IDS}" | sort | uniq -d |
            paste -sd, -)"
        if [[ -n "${duplicates}" ]]; then
            invalid RADIUS_SUBNET_IDS "RADIUS_SUBNET_IDS lists \
${duplicates//,/, } more than once."
        fi
    fi
}

check_boundary() {
    local account_valid="$1" pattern
    if [[ -z "${AWS_APP_BOUNDARY_ARN:-}" ]]; then
        missing AWS_APP_BOUNDARY_ARN
        return 0
    fi
    # A bad AWS_ACCOUNT_ID is already reported, and the boundary must be in
    # that account, so there is nothing to match it against.
    [[ "${account_valid}" == true ]] || return 0
    pattern="^arn:aws:iam::${AWS_ACCOUNT_ID}:policy/radius/apps/"
    pattern+="${GITHUB_REPOSITORY_ID}/${NAME_CHARS}/"
    pattern+="radius-app-boundary-${GITHUB_REPOSITORY_ID}-${NAME_CHARS}\$"
    if ! [[ "${AWS_APP_BOUNDARY_ARN}" =~ ${pattern} ]]; then
        invalid AWS_APP_BOUNDARY_ARN "AWS_APP_BOUNDARY_ARN is \
'${AWS_APP_BOUNDARY_ARN}', not one of this repository's permissions \
boundaries in AWS account ${AWS_ACCOUNT_ID}."
    fi
}

check_recipe_pack() {
    if ! [[ "${RECIPE_PACK_REF:-}" =~ ^[0-9a-f]{40}$ ]] ||
        [[ "${RECIPE_PACK_URL:-}" != *"/${RECIPE_PACK_REF:-}/"* ]]; then
        problem RECIPE_PACK_INVALID "RECIPE_PACK_REF is not valid" \
            "RECIPE_PACK_REF is '${RECIPE_PACK_REF:-}', but it must be the \
40-character commit that RECIPE_PACK_URL ('${RECIPE_PACK_URL:-}') reads the \
aws-eks recipe pack from, because the pack's recipes are tagged with that \
commit. Update the Radius extension and deploy again so it commits its \
current workflows."
    fi
}

# Reads the override the way run-rad-commands does: one JSON array is a list
# of commands, one per line of its entries, and text that isn't JSON is one
# command. A stream of JSON values would run every value's commands, so it is
# refused. Command text is not printed, because it can carry parameters.
check_rad_commands() {
    local commands_text="${RAD_COMMANDS:-}" shape command reason=""
    local -a commands=()
    [[ -n "${commands_text//[[:space:]]/}" ]] || return 0
    if shape="$(printf '%s' "${commands_text}" | jq -sr '
        if length != 1 then "values"
        elif (.[0] | type) != "array" then "not-array"
        elif any(.[0][]; type != "string") then "not-strings"
        else "array" end' 2>/dev/null)"; then
        case "${shape}" in
            values) reason="is more than one JSON value" ;;
            not-array) reason="is JSON but not an array" ;;
            not-strings) reason="is a JSON array with an entry that is not \
a string" ;;
            *) mapfile -t commands < <(jq -r '.[]' <<<"${commands_text}") ;;
        esac
    else
        commands=("${commands_text}")
    fi
    for command in "${commands[@]}"; do
        if [[ -n "${command//[[:space:]]/}" ]] && ! is_allowed "${command}"; then
            reason="has a command that does not start with an allowed rad \
command (${ALLOWED_VERBS// /, })"
            break
        fi
    done
    if [[ -n "${reason}" ]]; then
        problem RAD_COMMANDS_INVALID "rad_commands is not valid" \
            "rad_commands ${reason}. ${COMMANDS_FIX}"
    fi
}

# JSON.parse is strict JSON and takes one value, where jq also reads streams
# and forms such as 01. Its errors quote the input, so they are discarded to
# keep the secret out of the log.
check_deploy_params() {
    local params="${RADIUS_DEPLOY_PARAMS:-}"
    [[ -n "${params//[[:space:]]/}" ]] || return 0
    if ! printf '%s' "${params}" | node -e '
        const value = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
        if (value === null || typeof value !== "object" || Array.isArray(value))
            process.exit(1);' >/dev/null 2>&1; then
        problem DEPLOY_PARAMS_INVALID "RADIUS_DEPLOY_PARAMS is not valid" \
            "RADIUS_DEPLOY_PARAMS is not exactly one JSON object. Set this \
GitHub environment secret to one object such as {\"name\": \"value\"}, or \
delete it."
    fi
}

main() {
    local account_valid=false
    require_flag REQUIRE_SUBNET_IDS "${REQUIRE_SUBNET_IDS:-false}"
    require_flag REQUIRE_APP_BOUNDARY_ARN "${REQUIRE_APP_BOUNDARY_ARN:-false}"
    require_flag REQUIRE_RECIPE_PACK "${REQUIRE_RECIPE_PACK:-false}"
    if check_account; then
        account_valid=true
    fi
    check_role "${account_valid}"
    check_region
    check_cluster
    if [[ "${REQUIRE_SUBNET_IDS:-false}" == true ]]; then
        check_subnets
    fi
    if [[ "${REQUIRE_APP_BOUNDARY_ARN:-false}" == true ]]; then
        if ! [[ "${GITHUB_REPOSITORY_ID:-}" =~ ^[0-9]+$ ]]; then
            echo "GITHUB_REPOSITORY_ID must be the repository's ID." >&2
            exit 2
        fi
        check_boundary "${account_valid}"
    fi
    if [[ "${REQUIRE_RECIPE_PACK:-false}" == true ]]; then
        check_recipe_pack
    fi
    check_rad_commands
    check_deploy_params
    if ((problems > 0)); then
        echo "Found ${problems} invalid AWS setting(s). Nothing was changed." >&2
        exit 1
    fi
    echo "AWS environment variables are valid."
}

main
