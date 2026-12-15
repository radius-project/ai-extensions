#!/bin/bash

# Discovers the parameters declared by the application template and appends only
# compatible extension-generated values to a rad deploy argument array.

declare -a DECLARED_APP_PARAMS=()
declare -a DECLARED_SECURE_APP_PARAMS=()
DECLARED_APP_PARAMS_LOADED=false
declare -a GENERATED_APP_PARAMS=()
declare -a SECRET_APP_PARAMS=()
declare -a DEPLOY_JSON_APP_PARAMS=()

# Parameters rad deploy supplies itself, by exact name, as the extension's
# WORKFLOW_MANAGED_PARAMS does. A RADIUS_PARAM_* secret never replaces them.
readonly RAD_SUPPLIED_APP_PARAMS=" environment application "

load_declared_app_params() {
    local app_file="$1"
    local bicep_bin="${BICEP_BIN:-${BICEP:-${HOME}/.rad/bin/bicep}}"
    local compiled_template
    local declared_parameters
    local declared_secure_parameters

    if [[ "${DECLARED_APP_PARAMS_LOADED}" == "true" ]]; then
        return 0
    fi

    # Fast-fail with a clear message when the application file is missing on the
    # deployed branch/commit, rather than surfacing a confusing Bicep compile
    # error below. This commonly happens when a deploy is dispatched before the
    # generated app.bicep has been committed and pushed to the deployed branch.
    if [[ ! -f "${app_file}" ]]; then
        # Escape workflow-command metacharacters in the interpolated path before
        # embedding it in the ::error:: annotation: '%' is the escape character
        # (must be first), and CR/LF would otherwise break or inject the command.
        # The assignments are intentionally unquoted so the single quotes around
        # the patterns/replacements are treated as quoting, not literal text.
        local escaped_app_file="${app_file}"
        escaped_app_file=${escaped_app_file//'%'/'%25'}
        escaped_app_file=${escaped_app_file//$'\r'/'%0D'}
        escaped_app_file=${escaped_app_file//$'\n'/'%0A'}
        echo "::error::Application file ${escaped_app_file} not found on this branch/commit. Generate it (ask Copilot to \"create app.bicep\") and commit it to the deployed branch before deploying." >&2
        return 1
    fi

    if [[ -d "${bicep_bin}" ]]; then
        bicep_bin="${bicep_bin}/bicep"
    fi
    if [[ ! -x "${bicep_bin}" ]]; then
        echo "::error::Bicep compiler not found at ${bicep_bin}." >&2
        return 1
    fi

    if ! compiled_template="$(
        mktemp "${TMPDIR:-/tmp}/radius-app-template.XXXXXX"
    )"; then
        echo "::error::Failed to create temporary Bicep output file." >&2
        return 1
    fi
    if ! "${bicep_bin}" build "${app_file}" --outfile "${compiled_template}"; then
        rm -f "${compiled_template}"
        echo "::error::Failed to compile ${app_file} before deployment." >&2
        return 1
    fi

    if ! jq -e '(.parameters // {}) | type == "object"' \
        "${compiled_template}" >/dev/null; then
        rm -f "${compiled_template}"
        echo "::error::Compiled template parameters are not a JSON object." >&2
        return 1
    fi

    if ! declared_parameters="$(
        jq -r '(.parameters // {}) | keys[]' "${compiled_template}"
    )"; then
        rm -f "${compiled_template}"
        echo "::error::Failed to read parameters from compiled template." >&2
        return 1
    fi

    if ! declared_secure_parameters="$(
        jq -r '(.parameters // {}) | to_entries[]
            | select((.value.type // "") | ascii_downcase | startswith("secure"))
            | .key' "${compiled_template}"
    )"; then
        rm -f "${compiled_template}"
        echo "::error::Failed to read parameters from compiled template." >&2
        return 1
    fi

    DECLARED_APP_PARAMS=()
    while IFS= read -r parameter; do
        if [[ -n "${parameter}" ]]; then
            DECLARED_APP_PARAMS+=("${parameter}")
        fi
    done <<<"${declared_parameters}"
    DECLARED_SECURE_APP_PARAMS=()
    while IFS= read -r parameter; do
        if [[ -n "${parameter}" ]]; then
            DECLARED_SECURE_APP_PARAMS+=("${parameter}")
        fi
    done <<<"${declared_secure_parameters}"
    rm -f "${compiled_template}"
    DECLARED_APP_PARAMS_LOADED=true
}

app_declares_parameter() {
    local expected="$1"
    local parameter

    for parameter in "${DECLARED_APP_PARAMS[@]-}"; do
        if [[ "${parameter}" == "${expected}" ]]; then
            return 0
        fi
    done

    return 1
}

append_generated_app_params() {
    GENERATED_APP_PARAMS=()

    if [[ -n "${APP_IMAGE}" ]] && app_declares_parameter "image"; then
        GENERATED_APP_PARAMS+=(--parameters "image=${APP_IMAGE}")
    fi
    if [[ -n "${REGISTRY_USERNAME}" ]] &&
        app_declares_parameter "registryUsername" &&
        ! deploy_params_has_key "registryUsername"; then
        GENERATED_APP_PARAMS+=(
            --parameters "registryUsername=${REGISTRY_USERNAME}"
        )
    fi
    if [[ -n "${REGISTRY_PASSWORD}" ]] &&
        app_declares_parameter "registryPassword" &&
        ! deploy_params_has_key "registryPassword"; then
        GENERATED_APP_PARAMS+=(
            --parameters "registryPassword=${REGISTRY_PASSWORD}"
        )
    fi
    # Target-cluster architecture-aware container builds. When the deploy computed
    # an effective platform list (see compute-build-platforms.sh) and the app
    # declares a `platforms` parameter, pass it so Radius.Compute/containerImages
    # builds only the needed platform(s) instead of the recipe's multi-arch
    # default (which builds arm64 under QEMU emulation on an amd64 runner). Apps
    # that do not declare `platforms` are unaffected, and a value already supplied
    # via RADIUS_DEPLOY_PARAMS is not overridden.
    if [[ -n "${RADIUS_EFFECTIVE_BUILD_PLATFORMS:-}" ]] &&
        app_declares_parameter "platforms" &&
        ! deploy_params_has_key "platforms"; then
        GENERATED_APP_PARAMS+=(
            --parameters "platforms=${RADIUS_EFFECTIVE_BUILD_PLATFORMS}"
        )
    fi
}

# True when append_generated_app_params already passes the parameter. It
# matches names exactly, like the extension, which generates a value for
# `RegistryPassword` but not for `registryPassword`.
generated_app_params_supply() {
    local argument

    for argument in "${GENERATED_APP_PARAMS[@]-}"; do
        [[ "${argument}" == "$1="* ]] && return 0
    done
    return 1
}

# True when RADIUS_DEPLOY_PARAMS (DEPLOY_PARAMS_JSON) has the parameter, ignoring
# case as ARM does.
deploy_params_supply() {
    [[ -n "${DEPLOY_PARAMS_JSON:-}" ]] || return 1
    printf '%s' "${DEPLOY_PARAMS_JSON}" |
        jq -e --arg k "$1" \
            'keys | map(ascii_downcase) | index($k | ascii_downcase) != null' \
            >/dev/null 2>&1
}

app_declares_parameter_ignoring_case() {
    local expected parameter

    expected="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
    for parameter in "${DECLARED_APP_PARAMS[@]-}"; do
        [[ "$(printf '%s' "${parameter}" | tr '[:upper:]' '[:lower:]')" == "${expected}" ]] &&
            return 0
    done
    return 1
}

# Appends each RADIUS_DEPLOY_PARAMS (DEPLOY_PARAMS_JSON) key that the template
# declares, ignoring case as ARM does. rad deploy rejects a parameter the
# template doesn't declare, such as one an earlier model used and this one
# dropped, so that key is skipped with a notice. Call after
# load_declared_app_params.
append_deploy_params_json_params() {
    local name value
    local -a skipped=()

    DEPLOY_JSON_APP_PARAMS=()
    [[ -n "${DEPLOY_PARAMS_JSON:-}" ]] || return 0
    while IFS= read -r name; do
        [[ -n "${name}" ]] || continue
        if ! app_declares_parameter_ignoring_case "${name}"; then
            skipped+=("${name}")
            continue
        fi
        value="$(printf '%s' "${DEPLOY_PARAMS_JSON}" |
            jq -r --arg k "${name}" '.[$k]' 2>/dev/null)"
        DEPLOY_JSON_APP_PARAMS+=(--parameters "${name}=${value}")
    done < <(printf '%s' "${DEPLOY_PARAMS_JSON}" | jq -r 'keys_unsorted[]' 2>/dev/null)
    if ((${#skipped[@]} > 0)); then
        # Escape workflow-command metacharacters, as for the missing-file error.
        name="${skipped[*]}"
        name=${name//'%'/'%25'}
        name=${name//$'\r'/'%0D'}
        name=${name//$'\n'/'%0A'}
        echo "::notice::RADIUS_DEPLOY_PARAMS has ${name}, which the application template doesn't declare, so they aren't passed to rad deploy."
    fi
}

# Appends each RADIUS_PARAM_<NAME> secret (in PARAM_SECRETS_JSON) whose name
# matches a secure parameter the template declares. Deploy creates one of these
# for every generated @secure() parameter. GitHub secret names are upper case,
# so the match ignores case. A key in RADIUS_DEPLOY_PARAMS wins, so a value an
# earlier deploy used never changes. When the secrets could not be collected
# (PARAM_SECRETS_COLLECTED=false), a secure parameter RADIUS_DEPLOY_PARAMS
# doesn't supply stops the deploy, since a stored value would be skipped.
# Call it after append_generated_app_params, whose parameters it skips.
append_param_secret_params() {
    local parameter secret other value
    local -a uncovered=()
    local -A seen=()

    SECRET_APP_PARAMS=()

    for parameter in "${DECLARED_SECURE_APP_PARAMS[@]-}"; do
        [[ -n "${parameter}" ]] || continue
        [[ "${RAD_SUPPLIED_APP_PARAMS}" == *" ${parameter} "* ]] && continue
        generated_app_params_supply "${parameter}" && continue
        if [[ "${PARAM_SECRETS_COLLECTED:-true}" != "true" ]]; then
            deploy_params_supply "${parameter}" || uncovered+=("${parameter}")
            continue
        fi
        [[ -n "${PARAM_SECRETS_JSON:-}" ]] || continue
        secret="RADIUS_PARAM_$(printf '%s' "${parameter}" | tr '[:lower:]' '[:upper:]')"
        printf '%s' "${PARAM_SECRETS_JSON}" |
            jq -e --arg k "${secret}" 'has($k)' >/dev/null 2>&1 || continue
        other="${seen[${secret}]:-}"
        if [[ -n "${other}" ]]; then
            echo "::error::The secure parameters ${other} and ${parameter} both use the environment secret ${secret}, because GitHub secret names ignore case. Rename one of them." >&2
            return 1
        fi
        seen[${secret}]="${parameter}"
        deploy_params_supply "${parameter}" && continue
        # The sentinel keeps trailing newlines, which command substitution
        # would strip from the stored value.
        value="$(printf '%s' "${PARAM_SECRETS_JSON}" |
            jq -j --arg k "${secret}" '.[$k]' && printf '.')"
        value="${value%.}"
        SECRET_APP_PARAMS+=(--parameters "${parameter}=${value}")
    done

    if ((${#uncovered[@]} > 0)); then
        echo "::error::The RADIUS_PARAM_* secrets were not collected, so the secure parameters ${uncovered[*]} would deploy without their stored values. See the \"Collect application parameter secrets\" step, then rerun the deploy." >&2
        return 1
    fi
}
