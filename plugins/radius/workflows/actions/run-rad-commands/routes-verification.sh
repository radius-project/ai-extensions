#!/bin/bash

# Route verification for the "Run rad commands" step. Sourced, not run.
#
# After the app deploys, the manage-routes-gateway script checks that the
# Gateway accepted each of the app's routes. Rad reports success as soon as the
# route objects exist, so this is the only place a rejected route shows up.
#
# The caller owns ROUTES_REJECTED_JSON, which the step's EXIT trap writes into
# rad-commands-result.json.

readonly ROUTES_VERIFY_EXIT_REJECTED=3
readonly ROUTES_VERIFY_EXIT_INCOMPLETE=4

ROUTES_VERIFY_APP_DEPLOYED=false
ROUTES_VERIFY_SKIP_REASON=""
ROUTES_VERIFY_GROUP_SWITCHED=false

# Records a caller-supplied command before it runs. A `group switch` leaves
# the app's resource group unknown, whenever the app deploys.
routes_verify_note_command() {
    local -a words
    read -ra words <<<"$1"
    if [[ "${words[0]:-}" == "group" && "${words[1]:-}" == "switch" ]]; then
        ROUTES_VERIFY_GROUP_SWITCHED=true
    fi
}

# Records a successful deploy of the app file from its rad argv (the verb and
# the file are optional). The latest such deploy decides: one that names
# another workspace, resource group, application, or environment went
# somewhere this check can't see, so the check is skipped with a warning. The
# restore-state action creates and selects workspace and group `default`.
routes_verify_note_app_deploy() {
    local -a argv=("$@")
    local i=0
    local token
    local flag
    local value

    ROUTES_VERIFY_APP_DEPLOYED=true
    ROUTES_VERIFY_SKIP_REASON=""
    while ((i < ${#argv[@]})); do
        token="${argv[i]}"
        flag="${token%%=*}"
        value=""
        if [[ "${token}" =~ ^-[A-Za-z]. ]]; then
            # A short flag with its value attached, as in -edev or -e=dev.
            flag="${token:0:2}"
            value="${token:2}"
            value="${value#=}"
        elif [[ "${token}" == *=* ]]; then
            value="${token#*=}"
        elif ((i + 1 < ${#argv[@]})); then
            value="${argv[i + 1]}"
        fi
        case "${flag}" in
            -w | --workspace | -g | --group)
                if [[ "${value}" != "default" ]]; then
                    ROUTES_VERIFY_SKIP_REASON="the deploy command sets ${flag}"
                    return 0
                fi
                ;;
            -a | --application)
                ROUTES_VERIFY_SKIP_REASON="the deploy command sets ${flag}"
                return 0
                ;;
            -e | --environment)
                if [[ "${value}" != "${ENVIRONMENT}" ]]; then
                    ROUTES_VERIFY_SKIP_REASON="the deploy command targets another environment"
                    return 0
                fi
                ;;
        esac
        i=$((i + 1))
    done
}

# Returns non-zero only when the Gateway rejected a route. Every other outcome
# keeps the deploy's result: verification that can't finish only warns.
run_routes_verification() {
    local script="$1"
    local result_file
    local code=0

    [[ "${ROUTES_VERIFY_APP_DEPLOYED}" == "true" ]] || return 0
    # ensure prepared no Gateway: the app has no routes, or a custom Recipe.
    [[ -n "${RADIUS_ROUTES_VERIFY_GATEWAY:-}" ]] || return 0
    if [[ "${ROUTES_VERIFY_GROUP_SWITCHED}" == "true" ]]; then
        ROUTES_VERIFY_SKIP_REASON="the commands switch the resource group"
    fi
    if [[ -n "${ROUTES_VERIFY_SKIP_REASON}" ]]; then
        echo "::warning::Route verification skipped: ${ROUTES_VERIFY_SKIP_REASON}."
        return 0
    fi

    result_file="$(mktemp)"
    echo "::group::Verify routes"
    MODE=verify \
        ENVIRONMENT_NAME="${ENVIRONMENT}" \
        APP_FILE="${APP_FILE}" \
        TARGET_KUBECONFIG="${RADIUS_TARGET_KUBECONFIG:-}" \
        VERIFY_GATEWAY="${RADIUS_ROUTES_VERIFY_GATEWAY:-}" \
        ROUTES_VERIFY_RESULT="${result_file}" \
        bash "${script}" || code=$?
    echo "::endgroup::"

    case "${code}" in
        0 | "${ROUTES_VERIFY_EXIT_INCOMPLETE}") ;;
        "${ROUTES_VERIFY_EXIT_REJECTED}")
            # The caller's EXIT trap writes ROUTES_REJECTED_JSON.
            # shellcheck disable=SC2034
            if ! ROUTES_REJECTED_JSON="$(
                jq -ce 'if type == "array" and length > 0 then .
                        else error("no rejected routes") end' \
                    "${result_file}"
            )"; then
                # shellcheck disable=SC2034
                ROUTES_REJECTED_JSON='[]'
            fi
            ;;
        *)
            echo "::warning::Route verification stopped unexpectedly (exit ${code}); the deploy result stands."
            code=0
            ;;
    esac
    rm -f "${result_file}"
    [[ "${code}" != "${ROUTES_VERIFY_EXIT_REJECTED}" ]]
}
