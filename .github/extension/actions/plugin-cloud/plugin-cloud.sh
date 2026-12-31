#!/usr/bin/env bash

# Runs a cloud that a Radius plugin adds. See action.yml for the modes.
#
# Every setting is untrusted: it comes from a GitHub variable that anyone with
# write access to the repository can change. Only the shapes environment setup
# writes pass, and no value reaches a shell, a file path, or a flag unchecked.

set -euo pipefail

readonly CLOUD_DIR="${RUNNER_TEMP:?}/radius-plugin-cloud"
readonly PACK_PATTERN='^([A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_-][A-Za-z0-9._-]*)//([A-Za-z0-9_-][A-Za-z0-9._-]*(/[A-Za-z0-9_-][A-Za-z0-9._-]*)*\.bicep)@([0-9a-f]{40})$'
errors=()

fail() {
    echo "::error::$*" >&2
    exit 1
}

need() {
    local name="$1" value="$2" pattern="$3" what="$4"
    if [[ ! "${value}" =~ ${pattern} ]]; then
        errors+=("${name} must be ${what}.")
    fi
}

stop_on_errors() {
    ((${#errors[@]} == 0)) && return 0
    local error
    for error in "${errors[@]}"; do
        echo "::error::${error}" >&2
    done
    echo "Create the environment again in Radius Canvas to write these settings again." >&2
    exit 1
}

# The GitHub secret that holds a credential's field.
secret_name() {
    local name="${1//-/_}"
    printf 'RADIUS_CLOUD_FIELD_%s' "$(tr '[:lower:]' '[:upper:]' <<<"${name}")"
}

test_server() {
    jq -r "$1 // \"\"" <<<"${RADIUS_CLOUD_TEST_SERVERS:-null}"
}

check_settings() {
    # A public repository's self-hosted runner would run anyone's pull request.
    if [[ "${RUNNER_KIND:-}" == self-hosted && "${REPOSITORY_PRIVATE:-}" != true ]]; then
        fail "Radius uses self-hosted runners only in a private repository. Remove RADIUS_RUNNER_LABELS from this one."
    fi
    if [[ -n "${EXPECTED_CLOUD:-}" && "${EXPECTED_CLOUD}" != "${RADIUS_CLOUD:-}" ]]; then
        fail "This environment is no longer on the cloud that was approved for this run."
    fi

    need RADIUS_CLOUD "${RADIUS_CLOUD:-}" '^[a-z][a-z0-9]{0,62}$' "a plugin cloud's name: lowercase letters and digits"
    case "${RADIUS_CLOUD:-}" in
        azure | aws | gcp | kubernetes | local | radius | system)
            errors+=("RADIUS_CLOUD must not be ${RADIUS_CLOUD}, a name that Radius uses itself.")
            ;;
    esac
    need RADIUS_CLOUD_IMAGE "${RADIUS_CLOUD_IMAGE:-}" \
        '^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{2,5})?(/[a-z0-9][a-z0-9._-]*)+@sha256:[0-9a-f]{64}$' \
        "the plugin's image by digest: <registry>/<path>@sha256:<digest>"
    need RADIUS_CLOUD_SCOPE "${RADIUS_CLOUD_SCOPE:-}" \
        '^[A-Za-z][A-Za-z0-9_-]*/[A-Za-z0-9][A-Za-z0-9._-]{0,127}(/[A-Za-z][A-Za-z0-9_-]*/[A-Za-z0-9][A-Za-z0-9._-]{0,127})*$' \
        "pairs of a name and a value, such as regions/region-1"
    need RADIUS_CLOUD_CREDENTIAL "${RADIUS_CLOUD_CREDENTIAL:-}" '^[A-Za-z][A-Za-z0-9_-]{0,62}$' "a kind of credential, such as apiKey"
    need RADIUS_CLOUD_CREDENTIAL_FIELDS "${RADIUS_CLOUD_CREDENTIAL_FIELDS:-}" \
        '^[A-Za-z][A-Za-z0-9_-]{0,62}(,[A-Za-z][A-Za-z0-9_-]{0,62}){0,15}$' "a comma-separated list of the credential's fields"
    if [[ "$1" == install ]]; then
        need RADIUS_CLOUD_RECIPE_PACK "${RADIUS_CLOUD_RECIPE_PACK:-}" "${PACK_PATTERN}" \
            "a file on GitHub at one commit: <owner>/<repository>//<path>.bicep@<commit>"
    fi
    need KUBERNETES_NAMESPACE "${KUBERNETES_NAMESPACE:-}" '^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$' "a Kubernetes namespace name"
    if [[ -n "${RADIUS_CLOUD_TEST_SERVERS:-}" ]]; then
        jq -se '
            def local: type == "string" and test("^[a-z0-9]([a-z0-9.-]*[a-z0-9])?:[0-9]{2,5}\\z");
            length == 1 and (.[0] | type == "object" and
            (keys - ["endpoint", "registry"] == []) and
            (.endpoint == null or (.endpoint | type == "string" and test("^http://[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{2,5})?\\z"))) and
            (.registry == null or (.registry | type == "object" and (keys == ["from", "to"]) and (.from | local) and (.to | local))))
        ' <<<"${RADIUS_CLOUD_TEST_SERVERS}" >/dev/null 2>&1 ||
            errors+=("RADIUS_CLOUD_TEST_SERVERS must be a JSON object with an http:// endpoint, a registry's from and to, or both.")
    fi
    stop_on_errors
}

# The image as the runner and the control plane reach it.
image() {
    local from
    from="$(test_server .registry.from)"
    if [[ -n "${from}" && "${RADIUS_CLOUD_IMAGE}" == "${from}/"* ]]; then
        printf '%s/%s' "$(test_server .registry.to)" "${RADIUS_CLOUD_IMAGE#"${from}/"}"
    else
        printf '%s' "${RADIUS_CLOUD_IMAGE}"
    fi
}

write_credential() {
    local field name seen=" "
    [[ -f "${SECRETS_FILE:-}" ]] || fail "Could not read this environment's secrets."
    rm -rf "${CLOUD_DIR}"
    (umask 077 && mkdir -p "${CLOUD_DIR}/fields")
    while IFS= read -r field; do
        name="$(secret_name "${field}")"
        if [[ "${seen}" == *" ${name} "* ]]; then
            errors+=("The credential has two fields that would both be saved as ${name}.")
            continue
        fi
        seen+="${name} "
        if ! jq -e --arg name "${name}" '.[$name] | type == "string" and . != ""' "${SECRETS_FILE}" >/dev/null; then
            errors+=("The secret ${name} isn't set on this environment.")
            continue
        fi
        (umask 077 && jq -j --arg name "${name}" '.[$name]' "${SECRETS_FILE}" >"${CLOUD_DIR}/fields/${field}")
    done < <(tr ',' '\n' <<<"${RADIUS_CLOUD_CREDENTIAL_FIELDS}")
    if ! jq -e '.RADIUS_CLOUD_KUBECONFIG | type == "string" and . != ""' "${SECRETS_FILE}" >/dev/null; then
        errors+=("The secret RADIUS_CLOUD_KUBECONFIG isn't set on this environment.")
    else
        (umask 077 && jq -j .RADIUS_CLOUD_KUBECONFIG "${SECRETS_FILE}" >"${RADIUS_TARGET_KUBECONFIG:?}")
    fi
    rm -f "${SECRETS_FILE}"
    stop_on_errors
}

can_i() {
    kubectl --kubeconfig "${RADIUS_TARGET_KUBECONFIG}" --request-timeout=20s auth can-i "$1" "$2" \
        --namespace "$3" 2>/dev/null || true
}

# Refuses a kubeconfig that would run a command here, or that works only on the
# machine it came from. Radius's own pods read it too.
check_cluster() {
    local config server
    config="$(kubectl --kubeconfig "${RADIUS_TARGET_KUBECONFIG}" config view --raw --minify -o json 2>/dev/null)" ||
        fail "RADIUS_CLOUD_KUBECONFIG isn't a kubeconfig with a current context."
    if jq -e '[.users[]?.user // {} | (has("exec") or has("auth-provider"))] | any' <<<"${config}" >/dev/null; then
        fail "RADIUS_CLOUD_KUBECONFIG runs a command to sign in. Use one that holds a token or a client certificate."
    fi
    if jq -e '[.users[]?.user // {} | (has("tokenFile") or has("client-certificate") or has("client-key"))] +
              [.clusters[]?.cluster // {} | has("certificate-authority")] | any' <<<"${config}" >/dev/null; then
        fail "RADIUS_CLOUD_KUBECONFIG names files on another machine. Create it with kubectl config view --raw --flatten."
    fi
    server="$(jq -r '.clusters[0].cluster.server // ""' <<<"${config}")"
    if [[ ! "${server}" =~ ^https:// ]] ||
        [[ "${server}" =~ ^https://(127\.|localhost|0\.0\.0\.0|\[::1\]|host\.docker\.internal) ]]; then
        fail "RADIUS_CLOUD_KUBECONFIG must name a cluster address that the workflow's runner can reach."
    fi
    if [[ "$(can_i create deployments.apps "${KUBERNETES_NAMESPACE}")" != yes ]]; then
        fail "The kubeconfig can't create deployments in the namespace ${KUBERNETES_NAMESPACE}, or the runner can't reach the cluster."
    fi
}

install() {
    local plugin args=() endpoint field flags=()
    plugin="$(image)"
    endpoint="$(test_server .endpoint)"
    if [[ "${plugin}" != "${RADIUS_CLOUD_IMAGE}" ]]; then
        args+=(--plain-http)
    fi
    if [[ -n "${endpoint}" ]]; then
        args+=(--env "RADIUS_PLUGIN_CLOUD_ENDPOINT=${endpoint}")
        {
            echo "## This run used test servers"
            echo "Every call to ${RADIUS_CLOUD} went to ${endpoint}, not to the real cloud."
        } >>"${GITHUB_STEP_SUMMARY:-/dev/null}"
        echo "Calls to ${RADIUS_CLOUD} go to the test servers at ${endpoint}."
    else
        echo "Calls to ${RADIUS_CLOUD} go to the real cloud."
    fi
    # Install writes the cloud's Bicep extension to the current folder.
    if [[ ! -x "${HOME}/.rad/bin/bicep" ]]; then
        rad bicep download
    fi
    mkdir -p "${CLOUD_DIR}/extension"
    (cd "${CLOUD_DIR}/extension" && rad cloud install "${plugin}" "${args[@]}")

    while IFS= read -r field; do
        flags+=(--file "${field}=${CLOUD_DIR}/fields/${field}")
    done < <(tr ',' '\n' <<<"${RADIUS_CLOUD_CREDENTIAL_FIELDS}")
    rad credential register cloud "${RADIUS_CLOUD}" --kind "${RADIUS_CLOUD_CREDENTIAL}" "${flags[@]}"
    rm -rf "${CLOUD_DIR}/fields"

    [[ "${RADIUS_CLOUD_RECIPE_PACK}" =~ ${PACK_PATTERN} ]]
    PACK_BASE="https://raw.githubusercontent.com/${BASH_REMATCH[1]}/${BASH_REMATCH[4]}"
    download "${PACK_BASE}/${BASH_REMATCH[2]}" "${CLOUD_DIR}/pack.bicep"
    add_missing_types

    [[ -n "${ENVIRONMENT:-}" ]] || return 0
    # A restored environment is updated.
    if rad env show "${ENVIRONMENT}" >/dev/null 2>&1; then
        rad env update "${ENVIRONMENT}" --cloud-scope "${RADIUS_CLOUD}=${RADIUS_CLOUD_SCOPE}"
    else
        rad env create "${ENVIRONMENT}" --kubernetes-namespace "${KUBERNETES_NAMESPACE}" \
            --cloud-scope "${RADIUS_CLOUD}=${RADIUS_CLOUD_SCOPE}"
    fi
    deploy_pack
}

download() {
    curl --proto '=https' --tlsv1.2 -fsSL --retry 5 --retry-connrefused "$1" -o "$2" ||
        fail "Could not download $1."
}

# Adds each type the pack has a recipe for that this Radius doesn't list. The
# pack's repository keeps a type's definition at <namespace>/<type>/<type>.yaml.
#
# A delete needs this too, as a workaround: when Radius restarts, it drops the
# types that were added to its built-in namespaces, and `rad app delete` then
# leaves their resources in the cloud and reports success. Remove it from
# deletes once the Radius that they install has radius-project/radius#14374.
add_missing_types() {
    local type file
    while IFS= read -r type; do
        rad resource-type show "${type}" >/dev/null 2>&1 && continue
        [[ "${type}" =~ ^Radius\.([A-Za-z]+)/([A-Za-z]+)$ ]]
        file="${CLOUD_DIR}/${BASH_REMATCH[2]}.yaml"
        echo "This Radius doesn't list ${type}. Adding it from the recipe pack's repository."
        download "${PACK_BASE}/${BASH_REMATCH[1]}/${BASH_REMATCH[2]}/${BASH_REMATCH[2]}.yaml" "${file}"
        rad resource-type create "${BASH_REMATCH[2]}" --from-file "${file}"
    done < <(grep -oE "'Radius\.[A-Za-z]+/[A-Za-z]+'[[:space:]]*:" "${CLOUD_DIR}/pack.bicep" | cut -d"'" -f2 | sort -u)
}

deploy_pack() {
    local pack template from name
    local parameters=()
    # Next to the app file, where its bicepconfig.json applies.
    pack="$(dirname "${APP_FILE:?}")/radius-recipe-pack.bicep"
    cp "${CLOUD_DIR}/pack.bicep" "${pack}"

    # shellcheck source=/dev/null
    source "${RADIUS_CONTRIB_CATALOG_HELPER:?}"
    radius_contrib_pin_kube_recipes "${pack}" "${RADIUS_CLOUD}"
    from="$(test_server .registry.from)"
    if [[ -n "${from}" ]]; then
        sed "s#'${from}/#'$(test_server .registry.to)/#g" "${pack}" >"${pack}.local"
        mv "${pack}.local" "${pack}"
    fi
    echo "Recipe pack file:"
    cat "${pack}"

    template="${CLOUD_DIR}/pack.json"
    "${HOME}/.rad/bin/bicep" build "${pack}" --outfile "${template}"

    # Only the parameters the pack declares.
    add_parameter() {
        if [[ -n "$2" ]] && jq -e --arg name "$1" '.parameters // {} | has($name)' "${template}" >/dev/null; then
            parameters+=(--parameters "$1=$2")
        fi
    }
    add_parameter routesGatewayName "${ROUTES_GATEWAY_NAME:-}"
    add_parameter routesGatewayNamespace "${ROUTES_GATEWAY_NAMESPACE:-}"
    add_parameter containerImagesRegistry "$(tr '[:upper:]' '[:lower:]' <<<"${BUILD_REGISTRY:-}")"
    add_parameter containerImagesRegistrySecretName radius-ghcr-registry-creds
    rad deploy "${pack}" --environment "${ENVIRONMENT}" "${parameters[@]}"

    name="$(jq -er '[.resources[] | select((.type // "") | ascii_downcase | startswith("radius.core/recipepacks")) |
        .properties.name // .name] | if length == 1 then .[0] else error("one recipe pack expected") end' "${template}")" ||
        fail "The recipe pack file must have exactly one recipe pack."
    echo "provider-pack=${name}" >>"${GITHUB_OUTPUT}"
}

# Reads the resources that Radius still has recorded for an application. It asks
# the database, because rad lists only the types that Radius knows about.
readonly LEFTOVERS_QUERY="
SELECT original_id || ' in the cloud as ' || COALESCE(
         (SELECT string_agg(output->>'id', ', ')
          FROM jsonb_path_query(resource_data, '\$.properties.status.outputResources[*]') AS output),
         'nothing recorded')
FROM resources
WHERE lower(regexp_replace(resource_data->'properties'->>'application', '^.*/', '')) = lower(:'app')
ORDER BY original_id;"

# A delete must not report success while the application's resources remain.
check_deleted() {
    [[ "${APPLICATION:-}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || fail "The application's name isn't valid."
    local pod database rows left=""
    pod="$(kubectl get pods -n radius-system -l app.kubernetes.io/name=database -o jsonpath='{.items[0].metadata.name}')" &&
        [[ -n "${pod}" ]] ||
        fail "Could not find Radius's database, so this run can't tell whether ${APPLICATION}'s resources are gone."
    for database in applications_rp dynamic_rp; do
        rows="$(kubectl exec -i -n radius-system "${pod}" -- psql -U radius -d "${database}" -AtX \
            -v ON_ERROR_STOP=1 -v app="${APPLICATION}" <<<"${LEFTOVERS_QUERY}")" ||
            fail "Could not read Radius's records, so this run can't tell whether ${APPLICATION}'s resources are gone."
        left+="${rows:+${rows}$'\n'}"
    done
    if [[ -z "${left}" ]]; then
        echo "Radius has no resource left for ${APPLICATION}."
        return 0
    fi
    while IFS= read -r rows; do
        errors+=("Not deleted: ${rows}")
    done <<<"${left%$'\n'}"
    printf '::error::%s\n' "${errors[@]}" >&2
    fail "Radius deleted ${APPLICATION} but left the resources above, which can still cost money. Deploy ${APPLICATION} to this environment again and then delete it, or delete them in the cloud."
}

case "${1:-}" in
    check)
        check_settings check
        write_credential
        check_cluster
        if [[ "$(image)" != "${RADIUS_CLOUD_IMAGE}" ]]; then
            echo "plain-http-registry=$(test_server .registry.to)" >>"${GITHUB_OUTPUT}"
        fi
        if [[ "$(can_i create gateways.gateway.networking.k8s.io "${ROUTES_GATEWAY_NAMESPACE:-radius-system}")" == yes &&
            "$(can_i list secrets "${ROUTES_GATEWAY_NAMESPACE:-radius-system}")" == yes ]]; then
            echo "manages-gateway=true" >>"${GITHUB_OUTPUT}"
        fi
        echo "The ${RADIUS_CLOUD} settings are valid, and the cluster is reachable."
        ;;
    install)
        check_settings install
        install
        ;;
    check-deleted)
        check_deleted
        ;;
    forget)
        rm -rf "${CLOUD_DIR}"
        rm -f "${RADIUS_TARGET_KUBECONFIG:?}"
        ;;
    *)
        echo "usage: plugin-cloud.sh check | install | check-deleted | forget" >&2
        exit 2
        ;;
esac
