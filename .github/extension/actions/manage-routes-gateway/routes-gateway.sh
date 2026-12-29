#!/bin/bash

# Manages the target-cluster Gateway API lifecycle for Radius.Compute/routes.

set -euo pipefail

readonly CONTOUR_CHART_REPO="https://projectcontour.github.io/helm-charts"
readonly CONTOUR_CHART_VERSION="0.1.0"
readonly CONTOUR_RELEASE="contour"
readonly GATEWAY_API_VERSION="v1.2.1"
readonly GATEWAY_API_URL="https://github.com/kubernetes-sigs/gateway-api/releases/download/${GATEWAY_API_VERSION}/experimental-install.yaml"
readonly MANAGED_BY="radius-repo"
readonly MANAGED_LABEL="app.kubernetes.io/managed-by"
readonly OWNERSHIP_ANNOTATION="radius-project.io/routes-gateway-lifecycle"
readonly OWNERSHIP_VALUE="v1"
readonly DEFAULT_GATEWAY_NAME="radius"
readonly DEFAULT_GATEWAY_NAMESPACE="radius-system"
readonly DEFAULT_GATEWAY_CLASS="contour"
readonly CONTOUR_CONTROLLER="projectcontour.io/gateway-controller"
readonly DEFAULT_ROUTES_SOURCE_PREFIX="ghcr.io/radius-project/kube-recipes/routes:"
readonly WAIT_TIMEOUT="${RADIUS_ROUTES_WAIT_TIMEOUT:-5m}"
readonly RETRY_DELAY="${RADIUS_ROUTES_RETRY_DELAY:-5}"
readonly RETRY_ATTEMPTS="${RADIUS_ROUTES_RETRY_ATTEMPTS:-12}"
# How long the deploy waits for the Gateway to judge its routes, across every
# route and read, so a slow or unreachable cluster cannot hold the deploy.
readonly VERIFY_SECONDS="${RADIUS_ROUTES_VERIFY_SECONDS:-60}"
readonly KUBE_NAME_PAIR_PATTERN='^[a-z0-9]([-a-z0-9.]*[a-z0-9])?/[a-z0-9]([-a-z0-9.]*[a-z0-9])?$'
readonly GATEWAY_API_GROUP="gateway.networking.k8s.io"
readonly EXIT_ROUTES_REJECTED=3
readonly EXIT_VERIFY_INCOMPLETE=4

readonly -a REQUIRED_CRDS=(
    "gatewayclasses.gateway.networking.k8s.io"
    "gateways.gateway.networking.k8s.io"
    "httproutes.gateway.networking.k8s.io"
    "backendtlspolicies.gateway.networking.k8s.io"
    "referencegrants.gateway.networking.k8s.io"
    "grpcroutes.gateway.networking.k8s.io"
    "tcproutes.gateway.networking.k8s.io"
    "tlsroutes.gateway.networking.k8s.io"
    "udproutes.gateway.networking.k8s.io"
)
readonly -a GATEWAY_API_OBJECTS=(
    "gatewayclasses.gateway.networking.k8s.io"
    "gateways.gateway.networking.k8s.io"
    "httproutes.gateway.networking.k8s.io"
    "backendtlspolicies.gateway.networking.k8s.io"
    "grpcroutes.gateway.networking.k8s.io"
    "tcproutes.gateway.networking.k8s.io"
    "tlsroutes.gateway.networking.k8s.io"
    "udproutes.gateway.networking.k8s.io"
    "referencegrants.gateway.networking.k8s.io"
)
# Together with GATEWAY_API_OBJECTS and networking.k8s.io Ingresses, this is the
# complete set of Kubernetes APIs watched by the pinned Contour chart. Direct
# external clients of the Envoy Service cannot be discovered from API objects.
readonly -a CONTOUR_OBJECTS=(
    "httpproxies.projectcontour.io"
    "tlscertificatedelegations.projectcontour.io"
    "extensionservices.projectcontour.io"
    "contourconfigurations.projectcontour.io"
    "contourdeployments.projectcontour.io"
)

MODE="${MODE:-}"
TARGET_KUBECONFIG="${TARGET_KUBECONFIG:-}"
ENVIRONMENT_NAME="${ENVIRONMENT_NAME:-}"
APPLICATION_NAME="${APPLICATION_NAME:-}"
APP_FILE="${APP_FILE:-}"
GATEWAY_NAME="${GATEWAY_NAME-}"
GATEWAY_NAMESPACE="${GATEWAY_NAMESPACE-}"
GATEWAY_EXPLICIT="${GATEWAY_EXPLICIT:-false}"
EXPOSURE="${EXPOSURE:-}"
VERIFY_GATEWAY="${VERIFY_GATEWAY:-}"
ROUTES_VERIFY_RESULT="${ROUTES_VERIFY_RESULT:-}"

declare -a KUBE_ARGS=()
declare -a HELM_KUBE_ARGS=()

TEMP_DIR=""

cleanup_temp() {
    if [[ -n "${TEMP_DIR}" && -d "${TEMP_DIR}" ]]; then
        rm -rf "${TEMP_DIR}"
    fi
}
trap cleanup_temp EXIT

fail() {
    # Verify mode runs after a successful deploy. When it can't reach a
    # verdict, the deploy keeps its result and the run gets a warning.
    if [[ "${MODE}" == "verify" ]]; then
        echo "::warning::Could not verify routes: $(escape_annotation "$*")" >&2
        exit "${EXIT_VERIFY_INCOMPLETE}"
    fi
    echo "::error::$*" >&2
    exit 1
}

escape_annotation() {
    local value="$1"
    value="${value//'%'/'%25'}"
    value="${value//$'\r'/'%0D'}"
    value="${value//$'\n'/'%0A'}"
    printf '%s' "${value}"
}

kube() {
    kubectl "${KUBE_ARGS[@]}" "$@"
}

helm_target() {
    helm "${HELM_KUBE_ARGS[@]}" "$@"
}

require_detection_tools() {
    local command
    for command in jq rad; do
        command -v "${command}" >/dev/null 2>&1 ||
            fail "${command} is required to manage the routes Gateway"
    done
}

require_gateway_tools() {
    local command
    for command in helm kubectl; do
        command -v "${command}" >/dev/null 2>&1 ||
            fail "${command} is required to manage the routes Gateway"
    done
    if [[ "${MODE}" == "ensure" ]]; then
        command -v curl >/dev/null 2>&1 ||
            fail "curl is required to manage the routes Gateway"
    fi
}

validate_basic_inputs() {
    case "${MODE}" in
        ensure | verify | cleanup) ;;
        *) fail "mode must be 'ensure', 'verify', or 'cleanup', got '${MODE}'" ;;
    esac
    [[ -n "${ENVIRONMENT_NAME}" ]] ||
        fail "environment-name is required"
}

validate_gateway_inputs() {
    case "${GATEWAY_EXPLICIT}" in
        true | false) ;;
        *)
            fail "gateway-explicit must be 'true' or 'false', got '${GATEWAY_EXPLICIT}'"
            ;;
    esac

    case "${EXPOSURE}" in
        "" | private | public) ;;
        *)
            fail "RADIUS_ROUTES_EXPOSURE must be 'private' or 'public', got '${EXPOSURE}'"
            ;;
    esac

    if [[ "${GATEWAY_EXPLICIT}" == "true" ]]; then
        [[ -n "${GATEWAY_NAME}" ]] ||
            fail "RADIUS_ROUTES_GATEWAY_NAME cannot be empty when explicitly configured"
        [[ -n "${GATEWAY_NAMESPACE}" ]] ||
            fail "RADIUS_ROUTES_GATEWAY_NAMESPACE is required with RADIUS_ROUTES_GATEWAY_NAME"
        if [[ -n "${EXPOSURE}" ]]; then
            fail "RADIUS_ROUTES_EXPOSURE cannot be set with an explicit BYO Gateway"
        fi
    else
        if [[ -n "${GATEWAY_NAMESPACE}" ]]; then
            fail "RADIUS_ROUTES_GATEWAY_NAMESPACE cannot be set without RADIUS_ROUTES_GATEWAY_NAME"
        fi
        GATEWAY_NAME="${DEFAULT_GATEWAY_NAME}"
        GATEWAY_NAMESPACE="${DEFAULT_GATEWAY_NAMESPACE}"
    fi

    use_target_kubeconfig
}

use_target_kubeconfig() {
    if [[ -n "${TARGET_KUBECONFIG}" ]]; then
        if [[ ! -f "${TARGET_KUBECONFIG}" ||
            ! -r "${TARGET_KUBECONFIG}" ]]; then
            fail "target kubeconfig is not a readable regular file at ${TARGET_KUBECONFIG}"
        fi
        KUBE_ARGS=(--kubeconfig "${TARGET_KUBECONFIG}")
        HELM_KUBE_ARGS=(--kubeconfig "${TARGET_KUBECONFIG}")
    fi
}

compile_app() {
    local bicep_bin="${BICEP_BIN:-${BICEP:-${HOME}/.rad/bin/bicep}}"
    local output="$1"

    [[ -n "${APP_FILE}" ]] || fail "app-file is required in ${MODE} mode"
    [[ -f "${APP_FILE}" ]] || fail "application file not found at ${APP_FILE}"
    if [[ -d "${bicep_bin}" ]]; then
        bicep_bin="${bicep_bin}/bicep"
    fi
    [[ -x "${bicep_bin}" ]] ||
        fail "Bicep compiler not found at ${bicep_bin}"
    "${bicep_bin}" build "${APP_FILE}" --outfile "${output}" ||
        fail "failed to compile ${APP_FILE} before routes Gateway detection"
}

app_route_kinds() {
    local compiled="$1"
    jq -ce '
      def resource_values:
        if type == "object" or type == "array" then
          .[]
        else
          error("compiled template resources must be an object or array")
        end;
      def is_nested_deployment:
        ((.type // "") | ascii_downcase) ==
          "microsoft.resources/deployments";
      def is_routes_resource:
        (((.type // "") | ascii_downcase) |
          . == "radius.compute/routes" or
          startswith("radius.compute/routes@")) and
        ((.existing // false) != true);
      def route_kinds:
        if type != "object" and type != "array" then
          error("compiled template resources must be an object or array")
        else
          [
            resource_values |
            if type != "object" then
              error("compiled template resource entries must be objects")
            elif is_routes_resource then
              (
                (.properties // {}) |
                if type != "object" then
                  error("routes resource properties must be an object")
                else
                  (.properties // {}) as $body |
                  if ($body | type) != "object" then
                    error("routes resource body must be an object")
                  else
                    ($body.kind // .kind // "HTTP")
                  end
                end
              ) as $kind |
              if (
                ($kind | type) == "string" and
                ($kind == "HTTP" or $kind == "TLS" or
                 $kind == "TCP" or $kind == "UDP")
              ) then
                $kind
              else
                error("routes resource kind must be HTTP, TLS, TCP, or UDP")
              end
            elif (
              is_nested_deployment and
              (.properties | type) == "object" and
              (.properties | has("template"))
            ) then
              if (.properties.template | type) != "object" then
                error("nested deployment template must be an object")
              else
                .properties.template.resources | route_kinds[]
              end
            else
              empty
            end
          ] | unique
        end;
      .resources | route_kinds
    ' "${compiled}"
}

environment_recipe_pack_ids_json() {
    local environment_json
    environment_json="$(
        rad env show "${ENVIRONMENT_NAME}" -o json
    )" || fail "failed to inspect Radius environment ${ENVIRONMENT_NAME}"
    jq -sc '
      if length == 0 then
        error("environment lookup returned no JSON")
      elif (.[0] | type) != "object" then
        error("environment lookup must return an object")
      elif (.[0].properties | type) != "object" then
        error("environment properties must be an object")
      elif .[0].properties.recipePacks != null and
           (.[0].properties.recipePacks | type) != "array" then
        error("environment recipePacks must be an array")
      elif any((.[0].properties.recipePacks // [])[];
               type != "string" or length == 0) then
        error("environment recipePacks contains an invalid resource ID")
      else
        .[0].properties.recipePacks // []
      end
    ' <<<"${environment_json}" ||
        fail "environment '${ENVIRONMENT_NAME}' returned invalid recipe-pack data"
}

radius_environment_state() {
    local environments_json
    environments_json="$(rad env list -o json)" ||
        fail "failed to list Radius environments"
    environments_json="$(
        normalize_items_json \
            "${environments_json}" "Radius environment discovery" true
    )" || return 1
    jq -r --arg name "${ENVIRONMENT_NAME}" '
      if any(.[];
             type != "object" or
             (.name | type) != "string" or
             (.name | length) == 0) then
        error("environment entries require non-empty names")
      elif any(.[]; (.name | ascii_downcase) == ($name | ascii_downcase)) then
        "present"
      else
        "absent"
      end
    ' <<<"${environments_json}" ||
        fail "Radius environment discovery returned invalid environment entries"
}

# Prints the first effective routes recipe source, or nothing when the
# environment has no routes recipe. Callers run this in a command substitution,
# where errexit is not inherited, so failures are propagated explicitly.
effective_routes_source() {
    local pack_ids
    local pack_id
    local pack_json
    local route_source

    pack_ids="$(environment_recipe_pack_ids_json)" || return 1
    while IFS= read -r pack_id; do
        [[ -n "${pack_id}" ]] || continue
        pack_json="$(rad recipe-pack show "${pack_id}" -o json)" ||
            fail "failed to inspect recipe pack ${pack_id}"
        route_source="$(
            jq -sc '
              if length != 1 then
                error("recipe pack lookup must return one JSON document")
              elif (.[0].properties.recipes | type) != "object" then
                error("recipe pack recipes must be an object")
              else
                [
                  .[0].properties.recipes | to_entries[] |
                  select(.key | ascii_downcase == "radius.compute/routes")
                ] |
                if length == 0 then null
                elif length != 1 or
                     (.[0].value.source | type) != "string" or
                     (.[0].value.source | length) == 0 then
                  error("routes recipe must have one non-empty string source")
                else
                  .[0].value.source
                end
              end
            ' <<<"${pack_json}"
        )" || fail "recipe pack ${pack_id} returned invalid recipe data"
        if [[ "${route_source}" != "null" ]]; then
            jq -r . <<<"${route_source}"
            return 0
        fi
    done < <(jq -r '.[]' <<<"${pack_ids}")
}

uses_default_routes_recipe() {
    local source
    source="$(effective_routes_source)" ||
        fail "failed to determine the effective Radius.Compute/routes recipe for environment '${ENVIRONMENT_NAME}'"
    if [[ -z "${source}" ]]; then
        # Cleanup can't tell whether this environment's routes ever used the
        # managed Gateway, so it keeps whatever infrastructure exists.
        if [[ "${MODE}" == "cleanup" ]]; then
            echo "Environment '${ENVIRONMENT_NAME}' has no effective Radius.Compute/routes recipe; Gateway cleanup is a no-op."
            return 1
        fi
        fail "environment '${ENVIRONMENT_NAME}' has no effective Radius.Compute/routes recipe"
    fi
    if [[ "${source}" == "${DEFAULT_ROUTES_SOURCE_PREFIX}"* &&
        "${source#"${DEFAULT_ROUTES_SOURCE_PREFIX}"}" != "" ]]; then
        echo "Effective routes recipe is the Radius default: ${source}"
        return 0
    fi
    echo "Custom routes recipe detected (${source}); Gateway lifecycle is a no-op."
    return 1
}

gateway_crd_state() {
    local crd="$1"
    local result

    if result="$(
        kube get "customresourcedefinition/${crd}" -o name 2>&1
    )"; then
        case "${result}" in
            "customresourcedefinition.apiextensions.k8s.io/${crd}" | \
                "customresourcedefinition/${crd}")
                printf 'present\n'
                ;;
            *)
                fail "Gateway API CRD ${crd} discovery returned unexpected output"
                ;;
        esac
        return 0
    fi
    if grep -Eqi 'not found|notfound' <<<"${result}"; then
        printf 'missing\n'
        return 0
    fi
    printf '%s\n' "${result}" >&2
    fail "failed to inspect Gateway API CRD ${crd}"
}

gateway_crds_state() {
    local crd
    local state
    local incomplete=false

    for crd in "${REQUIRED_CRDS[@]}"; do
        if ! state="$(gateway_crd_state "${crd}")"; then
            return 1
        fi
        if [[ "${state}" == "missing" ]]; then
            incomplete=true
        fi
    done
    if [[ "${incomplete}" == "true" ]]; then
        printf 'incomplete\n'
    else
        printf 'complete\n'
    fi
}

wait_for_crds() {
    local crd
    for crd in "${REQUIRED_CRDS[@]}"; do
        kube wait --for=condition=Established \
            "customresourcedefinition/${crd}" \
            --timeout="${WAIT_TIMEOUT}" ||
            fail "Gateway API CRD ${crd} did not become Established"
    done
}

install_missing_crds() {
    local crd
    local object
    local state
    local manifest="${TEMP_DIR}/gateway-api.yaml"

    curl -fsSL "${GATEWAY_API_URL}" -o "${manifest}" ||
        fail "failed to download Gateway API ${GATEWAY_API_VERSION} CRDs"

    for crd in "${REQUIRED_CRDS[@]}"; do
        state="$(gateway_crd_state "${crd}")" ||
            fail "failed to determine Gateway API CRD ${crd} state"
        if [[ "${state}" == "present" ]]; then
            continue
        fi

        object="$(
            kube create --dry-run=client -f "${manifest}" -o json |
                jq -sc --arg name "${crd}" \
                    --arg label "${MANAGED_LABEL}" \
                    --arg managed_by "${MANAGED_BY}" \
                    --arg annotation "${OWNERSHIP_ANNOTATION}" \
                    --arg value "${OWNERSHIP_VALUE}" '
                      [
                        .[] |
                        if .kind == "List" then .items[] else . end |
                        select(.kind == "CustomResourceDefinition" and
                               .metadata.name == $name) |
                        .metadata.labels[$label] = $managed_by |
                        .metadata.annotations[$annotation] = $value
                      ][0] // error("CRD not found in pinned Gateway API manifest")
                    '
        )" || fail "failed to render Gateway API CRD ${crd}"

        if ! printf '%s\n' "${object}" | kube create -f -; then
            state="$(gateway_crd_state "${crd}")" ||
                fail "failed to determine Gateway API CRD ${crd} state"
            [[ "${state}" == "present" ]] ||
                fail "failed to create Gateway API CRD ${crd}"
        fi
    done
    wait_for_crds
}

resource_ownership_state() {
    local resource="$1"
    local namespace="${2:-}"
    local name="$3"
    local result
    declare -a namespace_args=()
    if [[ -n "${namespace}" ]]; then
        namespace_args=(-n "${namespace}")
    fi
    if result="$(
        kube get "${resource}" "${name}" "${namespace_args[@]}" \
            -o "jsonpath={.metadata.annotations.${OWNERSHIP_ANNOTATION//./\\.}}" \
            2>&1
    )"; then
        if [[ "${result}" == "${OWNERSHIP_VALUE}" ]]; then
            printf 'owned\n'
        else
            printf 'unowned\n'
        fi
        return 0
    fi
    if grep -Eqi 'not found|notfound' <<<"${result}"; then
        printf 'missing\n'
        return 0
    fi
    printf '%s\n' "${result}" >&2
    return 1
}

create_namespace_if_missing() {
    if kube get namespace "${DEFAULT_GATEWAY_NAMESPACE}" >/dev/null 2>&1; then
        return 0
    fi
    if ! cat <<EOF | kube create -f -
apiVersion: v1
kind: Namespace
metadata:
  name: ${DEFAULT_GATEWAY_NAMESPACE}
  labels:
    ${MANAGED_LABEL}: ${MANAGED_BY}
  annotations:
    ${OWNERSHIP_ANNOTATION}: ${OWNERSHIP_VALUE}
EOF
    then
        kube get namespace "${DEFAULT_GATEWAY_NAMESPACE}" >/dev/null 2>&1 ||
            fail "failed to create namespace ${DEFAULT_GATEWAY_NAMESPACE}"
    fi
}

contour_release_state() {
    local stderr_file="${TEMP_DIR}/contour-status.stderr"
    local status
    local values

    if status="$(
        helm_target status "${CONTOUR_RELEASE}" \
            -n "${DEFAULT_GATEWAY_NAMESPACE}" -o json 2>"${stderr_file}"
    )"; then
        if [[ -s "${stderr_file}" ]]; then
            cat "${stderr_file}" >&2
        fi
        jq -e --arg name "${CONTOUR_RELEASE}" \
            --arg namespace "${DEFAULT_GATEWAY_NAMESPACE}" '
              type == "object" and
              .name == $name and
              .namespace == $namespace
            ' <<<"${status}" >/dev/null ||
            fail "Contour Helm release status returned invalid JSON"
    elif grep -Eqi \
        'release: not found|release: "[^"]+" not found' \
        "${stderr_file}"; then
        printf 'absent\n'
        return 0
    else
        cat "${stderr_file}" >&2
        if [[ -n "${status}" ]]; then
            printf '%s\n' "${status}" >&2
        fi
        fail "failed to inspect Contour Helm release"
    fi

    values="$(
        helm_target get values "${CONTOUR_RELEASE}" \
            -n "${DEFAULT_GATEWAY_NAMESPACE}" -o json
    )" || fail "failed to inspect Contour Helm release ownership"
    jq -e 'type == "object"' <<<"${values}" >/dev/null ||
        fail "Contour Helm release values returned invalid JSON"
    if jq -e --arg key "${OWNERSHIP_ANNOTATION}" \
        --arg value "${OWNERSHIP_VALUE}" \
        '.commonAnnotations[$key] == $value' <<<"${values}" >/dev/null; then
        printf 'owned\n'
    else
        printf 'unowned\n'
    fi
}

contour_components_state() {
    local deployments
    local services
    deployments="$(
        kube get deployment -n "${DEFAULT_GATEWAY_NAMESPACE}" \
            -l app.kubernetes.io/component=contour -o json |
            jq '.items | length'
    )" || fail "failed to discover existing Contour deployments"
    services="$(
        kube get service -n "${DEFAULT_GATEWAY_NAMESPACE}" \
            -l app.kubernetes.io/component=envoy -o json |
            jq '.items | length'
    )" || fail "failed to discover existing Envoy Services"
    printf '%s:%s\n' "${deployments}" "${services}"
}

desired_service_type() {
    if [[ "${EXPOSURE}" == "public" ]]; then
        printf 'LoadBalancer\n'
    else
        printf 'ClusterIP\n'
    fi
}

desired_external_traffic_policy() {
    if [[ "${EXPOSURE}" == "public" ]]; then
        # Preserve client IPs; AKS/EKS health-check Local endpoints and route only to nodes with Envoy pods.
        printf 'Local\n'
    else
        printf '\n'
    fi
}

upgrade_managed_contour() {
    local service_type
    local external_traffic_policy
    local attempt
    service_type="$(desired_service_type)"
    external_traffic_policy="$(desired_external_traffic_policy)"
    for ((attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++)); do
        if helm_target upgrade --install "${CONTOUR_RELEASE}" contour \
            --repo "${CONTOUR_CHART_REPO}" \
            --version "${CONTOUR_CHART_VERSION}" \
            --namespace "${DEFAULT_GATEWAY_NAMESPACE}" \
            --set gatewayAPI.manageCRDs=false \
            --set-string \
            "configInline.gateway.gatewayRef.name=${DEFAULT_GATEWAY_NAME}" \
            --set-string \
            "configInline.gateway.gatewayRef.namespace=${DEFAULT_GATEWAY_NAMESPACE}" \
            --set-string "envoy.service.type=${service_type}" \
            --set-string \
            "envoy.service.externalTrafficPolicy=${external_traffic_policy}" \
            --set-string \
            "commonLabels.app\\.kubernetes\\.io/managed-by=${MANAGED_BY}" \
            --set-string \
            "commonAnnotations.radius-project\\.io/routes-gateway-lifecycle=${OWNERSHIP_VALUE}" \
            --wait --timeout "${WAIT_TIMEOUT}"; then
            return 0
        fi
        if ((attempt < RETRY_ATTEMPTS)); then
            echo "Contour reconciliation is busy; retrying (${attempt}/${RETRY_ATTEMPTS})."
            sleep "${RETRY_DELAY}"
        fi
    done
    return 1
}

ensure_contour() {
    local release_state
    local state
    release_state="$(contour_release_state)" ||
        fail "failed to determine Contour Helm release state"
    case "${release_state}" in
        owned)
            upgrade_managed_contour
            return 0
            ;;
        absent | unowned) ;;
        *) fail "unexpected Contour Helm release state: ${release_state}" ;;
    esac

    state="$(contour_components_state)"
    if [[ "${release_state}" == "unowned" ]]; then
        [[ "${state}" == "1:1" ]] ||
            fail "pre-existing Contour release is incomplete and is not Radius-owned"
        return 0
    fi

    case "${state}" in
        0:0)
            if ! upgrade_managed_contour; then
                release_state="$(contour_release_state)" ||
                    fail "failed to determine Contour Helm release state"
                if [[ "${release_state}" == "owned" ]]; then
                    upgrade_managed_contour
                else
                    fail "failed to install pinned Contour ${CONTOUR_CHART_VERSION}"
                fi
            fi
            ;;
        1:1)
            echo "Reusing complete pre-existing Contour resources without adopting them."
            ;;
        *)
            fail "pre-existing Contour resources are incomplete; refusing to adopt them"
            ;;
    esac
}

gateway_class_valid() {
    local class_name="$1"
    local expected_controller="${2:-}"
    local controller
    controller="$(
        kube get gatewayclass "${class_name}" \
            -o jsonpath='{.spec.controllerName}' 2>/dev/null
    )" || return 1
    if [[ -n "${expected_controller}" &&
        "${controller}" != "${expected_controller}" ]]; then
        return 1
    fi
}

managed_gateway_spec_valid() {
    local gateway_json="$1"
    jq -e --arg expected_class "${DEFAULT_GATEWAY_CLASS}" '
      (.spec.listeners // []) as $listeners |
      .spec.gatewayClassName == $expected_class and
      ([
        $listeners[] |
        select(
          .name == "http" and
          .protocol == "HTTP" and
          .port == 80 and
          .allowedRoutes.namespaces.from == "All"
        )
      ] | length) == 1 and
      ([
        $listeners[] |
        select(
          .name == "tls" and
          .protocol == "TLS" and
          .port == 443 and
          .tls.mode == "Passthrough" and
          .allowedRoutes.namespaces.from == "All"
        )
      ] | length) == 1
    ' <<<"${gateway_json}" >/dev/null
}

gateway_supports_route_kinds() {
    local gateway_json="$1"
    local route_kinds="$2"
    jq -e --argjson route_kinds "${route_kinds}" '
      (.spec.listeners // []) as $listeners |
      [
        $route_kinds[] as $kind |
        any(
          $listeners[]?;
          ($kind == "HTTP" and
            (.protocol == "HTTP" or .protocol == "HTTPS")) or
          ($kind == "TLS" and .protocol == "TLS" and
            .tls.mode == "Passthrough") or
          ($kind == "TCP" and .protocol == "TCP") or
          ($kind == "UDP" and .protocol == "UDP")
        )
      ] | all
    ' <<<"${gateway_json}" >/dev/null
}

gateway_valid() {
    local name="$1"
    local namespace="$2"
    local expected_class="${3:-}"
    local route_kinds="${4:-[]}"
    local gateway_json
    local class_name
    gateway_json="$(
        kube get gateway "${name}" -n "${namespace}" -o json 2>/dev/null
    )" || return 1
    class_name="$(jq -er '.spec.gatewayClassName' <<<"${gateway_json}")" ||
        return 1
    if [[ -n "${expected_class}" &&
        "${class_name}" != "${expected_class}" ]]; then
        return 1
    fi
    if [[ -n "${expected_class}" ]] &&
        ! managed_gateway_spec_valid "${gateway_json}"; then
        return 1
    fi
    gateway_supports_route_kinds "${gateway_json}" "${route_kinds}" ||
        return 1
    gateway_class_valid "${class_name}" &&
        kube wait --for=condition=Programmed \
            "gateway/${name}" -n "${namespace}" \
            --timeout="${WAIT_TIMEOUT}" >/dev/null
}

validate_managed_gateway_conflicts() {
    local controller
    local gateway_json

    if ! kube get \
        "customresourcedefinition/gateways.gateway.networking.k8s.io" \
        >/dev/null 2>&1; then
        return 0
    fi

    if controller="$(
        kube get gatewayclass "${DEFAULT_GATEWAY_CLASS}" \
            -o jsonpath='{.spec.controllerName}' 2>/dev/null
    )"; then
        [[ "${controller}" == "${CONTOUR_CONTROLLER}" ]] ||
            fail "GatewayClass contour conflicts with the Radius Contour controller"
    fi

    if gateway_json="$(
        kube get gateway "${DEFAULT_GATEWAY_NAME}" \
            -n "${DEFAULT_GATEWAY_NAMESPACE}" -o json 2>/dev/null
    )"; then
        managed_gateway_spec_valid "${gateway_json}" ||
            fail "Gateway radius conflicts with the required Radius listeners"
    fi
}

validate_byo() {
    local route_kinds="$1"
    local crd_state
    crd_state="$(gateway_crds_state)" ||
        fail "BYO Gateway validation failed: could not inspect Gateway API CRDs"
    [[ "${crd_state}" == "complete" ]] ||
        fail "BYO Gateway validation failed: Gateway API CRDs are incomplete"
    wait_for_crds
    gateway_valid "${GATEWAY_NAME}" "${GATEWAY_NAMESPACE}" "" \
        "${route_kinds}" ||
        fail "BYO Gateway validation failed: Gateway, compatible listeners, GatewayClass, or controller is not ready"
    echo "BYO Gateway ${GATEWAY_NAMESPACE}/${GATEWAY_NAME} is ready; no resources changed."
}

validate_managed_route_kinds() {
    local route_kinds="$1"
    local unsupported
    unsupported="$(
        jq -r '[.[] | select(. != "HTTP" and . != "TLS")] | join(", ")' \
            <<<"${route_kinds}"
    )"
    [[ -z "${unsupported}" ]] ||
        fail "Radius-managed Gateway supports only HTTP and TLS routes; configure a compatible BYO Gateway for: ${unsupported}"
}

create_gateway_class_if_missing() {
    local controller
    if controller="$(
        kube get gatewayclass "${DEFAULT_GATEWAY_CLASS}" \
            -o jsonpath='{.spec.controllerName}' 2>/dev/null
    )"; then
        [[ "${controller}" == "${CONTOUR_CONTROLLER}" ]] ||
            fail "GatewayClass contour conflicts with the Radius Contour controller"
        return 0
    fi
    if ! cat <<EOF | kube create -f -
apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata:
  name: ${DEFAULT_GATEWAY_CLASS}
  labels:
    ${MANAGED_LABEL}: ${MANAGED_BY}
  annotations:
    ${OWNERSHIP_ANNOTATION}: ${OWNERSHIP_VALUE}
spec:
  controllerName: ${CONTOUR_CONTROLLER}
EOF
    then
        kube get gatewayclass "${DEFAULT_GATEWAY_CLASS}" >/dev/null 2>&1 ||
            fail "failed to create GatewayClass ${DEFAULT_GATEWAY_CLASS}"
    fi
}

create_gateway_if_missing() {
    local gateway_json
    if gateway_json="$(
        kube get gateway "${DEFAULT_GATEWAY_NAME}" \
            -n "${DEFAULT_GATEWAY_NAMESPACE}" -o json 2>/dev/null
    )"; then
        managed_gateway_spec_valid "${gateway_json}" ||
            fail "Gateway radius conflicts with the Radius Contour Gateway"
        return 0
    fi
    if ! cat <<EOF | kube create -f -
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: ${DEFAULT_GATEWAY_NAME}
  namespace: ${DEFAULT_GATEWAY_NAMESPACE}
  labels:
    ${MANAGED_LABEL}: ${MANAGED_BY}
  annotations:
    ${OWNERSHIP_ANNOTATION}: ${OWNERSHIP_VALUE}
spec:
  gatewayClassName: ${DEFAULT_GATEWAY_CLASS}
  listeners:
    - name: http
      protocol: HTTP
      port: 80
      allowedRoutes:
        namespaces:
          from: All
    - name: tls
      protocol: TLS
      port: 443
      tls:
        mode: Passthrough
      allowedRoutes:
        namespaces:
          from: All
EOF
    then
        kube get gateway "${DEFAULT_GATEWAY_NAME}" \
            -n "${DEFAULT_GATEWAY_NAMESPACE}" >/dev/null 2>&1 ||
            fail "failed to create Gateway radius"
    fi
}

validate_managed_gateway_ready() {
    gateway_class_valid \
        "${DEFAULT_GATEWAY_CLASS}" "${CONTOUR_CONTROLLER}" ||
        fail "GatewayClass contour conflicts with the Radius Contour controller"
    gateway_valid "${DEFAULT_GATEWAY_NAME}" \
        "${DEFAULT_GATEWAY_NAMESPACE}" "${DEFAULT_GATEWAY_CLASS}" ||
        fail "Gateway radius did not become Programmed"
}

envoy_service_json() {
    kube get service -n "${DEFAULT_GATEWAY_NAMESPACE}" \
        -l app.kubernetes.io/component=envoy -o json |
        jq -e '
          if (.items | length) == 1 then .items[0]
          else error("expected exactly one Envoy Service")
          end
        '
}

validate_envoy_service() {
    local expected_type
    local service
    local service_name
    local actual_type
    expected_type="$(desired_service_type)"
    service="$(envoy_service_json)" ||
        fail "failed to find the Contour Envoy Service"
    service_name="$(jq -r '.metadata.name' <<<"${service}")"
    actual_type="$(jq -r '.spec.type' <<<"${service}")"
    [[ "${actual_type}" == "${expected_type}" ]] ||
        fail "Envoy Service ${service_name} is ${actual_type}; expected ${expected_type}"

    kube get endpoints "${service_name}" \
        -n "${DEFAULT_GATEWAY_NAMESPACE}" -o json |
        jq -e 'any(.subsets[]?.addresses[]?; .ip != null)' >/dev/null ||
        fail "Envoy Service ${service_name} has no ready endpoints"

    if [[ "${expected_type}" == "LoadBalancer" ]]; then
        kube wait \
            --for=jsonpath='{.status.loadBalancer.ingress[0]}' \
            "service/${service_name}" \
            -n "${DEFAULT_GATEWAY_NAMESPACE}" \
            --timeout="${WAIT_TIMEOUT}" ||
            fail "public Envoy Service ${service_name} has no load balancer address"
    fi
}

normalize_items_json() {
    local json="$1"
    local context="$2"
    local allow_null="${3:-false}"
    jq -sce --argjson allow_null "${allow_null}" '
      if length != 1 then
        error("expected one JSON document")
      elif (.[0] | type) == "array" then .[0]
      elif (.[0].items | type) == "array" then .[0].items
      elif (.[0].value | type) == "array" then .[0].value
      elif $allow_null and .[0] == null then []
      else error("expected an array, items array, or value array")
      end
    ' <<<"${json}" ||
        fail "${context} returned invalid JSON"
}

radius_app_names_json() {
    local apps_json
    apps_json="$(rad app list -o json)" ||
        fail "failed to list Radius applications"
    apps_json="$(
        normalize_items_json "${apps_json}" "Radius application discovery" true
    )"
    jq -ce '
      if any(.[];
             type != "object" or
             ((.name // .properties.name) | type) != "string" or
             ((.name // .properties.name) | length) == 0) then
        error("application entries require non-empty names")
      else
        map(.name // .properties.name)
      end
    ' <<<"${apps_json}" ||
        fail "Radius application discovery returned invalid application entries"
}

app_resources_json() {
    local app="$1"
    local resources_json
    resources_json="$(
        rad resource list --application "${app}" -o json
    )" || fail "failed to inspect resources for Radius application ${app}"
    resources_json="$(
        normalize_items_json \
            "${resources_json}" "resource discovery for application ${app}" true
    )"
    jq -ce '
      if any(.[];
             type != "object" or
             ((.type // .resourceType) | type) != "string" or
             ((.type // .resourceType) | length) == 0) then
        error("resource entries require non-empty types")
      else
        .
      end
    ' <<<"${resources_json}" ||
        fail "resource discovery for application ${app} returned invalid entries"
}

resources_include_routes() {
    local resources_json="$1"
    jq -e '
      any(.[];
        ((.type // .resourceType) | ascii_downcase) as $type |
        $type == "radius.compute/routes" or
        ($type | startswith("radius.compute/routes@")))
    ' <<<"${resources_json}" >/dev/null
}

radius_apps_using_routes() {
    local apps
    local resources_json
    local app
    apps="$(radius_app_names_json)" ||
        fail "failed to discover applications for the public exposure warning"
    while IFS= read -r app; do
        [[ -n "${app}" ]] || continue
        resources_json="$(app_resources_json "${app}")" ||
            fail "failed to inspect ${app} for the public exposure warning"
        if resources_include_routes "${resources_json}"; then
            printf '%s\n' "${app}"
        fi
    done < <(jq -r '.[]' <<<"${apps}")
}

warn_public_exposure() {
    local apps
    apps="$(radius_apps_using_routes)" ||
        fail "failed to identify applications affected by public exposure"
    if [[ -z "${apps}" ]]; then
        apps="(none currently deployed)"
    else
        apps="$(paste -sd ',' - <<<"${apps}" | sed 's/,/, /g')"
    fi
    echo "::warning::PUBLIC ROUTES EXPOSURE: the shared Gateway will expose every Radius application using routes. Affected applications: ${apps}"
}

remaining_routes_exist() {
    local apps
    local resources_json
    local app
    apps="$(radius_app_names_json)" ||
        fail "failed to discover remaining Radius applications; preserving Gateway infrastructure"
    while IFS= read -r app; do
        [[ -n "${app}" ]] || continue
        resources_json="$(app_resources_json "${app}")" ||
            fail "failed to inspect ${app}; preserving Gateway infrastructure"
        if resources_include_routes "${resources_json}"; then
            echo "Application ${app} still uses Radius.Compute/routes."
            return 0
        fi
    done < <(jq -r '.[]' <<<"${apps}")
    return 1
}

non_radius_gateway_objects_exist() {
    local resource
    local objects
    for resource in "${GATEWAY_API_OBJECTS[@]}"; do
        objects="$(kube get "${resource}" -A -o json)" ||
            fail "failed to inspect cluster-wide ${resource}; preserving Gateway infrastructure"
        objects="$(
            normalize_items_json \
                "${objects}" "cluster-wide ${resource} discovery"
        )" || fail "cluster-wide ${resource} discovery returned invalid JSON"
        objects="$(
            jq -ce '
              if any(.[];
                     type != "object" or
                     (.metadata | type) != "object" or
                     ((.metadata.annotations // {}) | type) != "object") then
                error("Gateway API entries require metadata and annotations")
              else
                .
              end
            ' <<<"${objects}"
        )" || fail "cluster-wide ${resource} discovery returned invalid entries"
        if jq -e --arg annotation "${OWNERSHIP_ANNOTATION}" \
            --arg value "${OWNERSHIP_VALUE}" '
              any(.[];
                (.metadata.annotations[$annotation] // "") != $value)
            ' <<<"${objects}" >/dev/null; then
            return 0
        fi
    done
    return 1
}

objects_exist() {
    local resource="$1"
    local context="$2"
    local objects
    objects="$(kube get "${resource}" -A -o json)" ||
        fail "failed to inspect ${context}; preserving Gateway infrastructure"
    objects="$(normalize_items_json "${objects}" "${context}")" ||
        fail "${context} returned invalid JSON"
    jq -e 'length > 0' <<<"${objects}" >/dev/null
}

optional_contour_objects_exist() {
    local resource="$1"
    local crd="$2"
    local context="$3"
    local crd_result

    if crd_result="$(
        kube get customresourcedefinition "${crd}" -o json 2>&1
    )"; then
        objects_exist "${resource}" "${context}"
        return $?
    fi
    if grep -Eqi 'not found|notfound' <<<"${crd_result}"; then
        return 1
    fi
    fail "failed to discover ${crd}; preserving Gateway infrastructure"
}

shared_contour_consumers_exist() {
    local resource
    if objects_exist \
        "ingresses.networking.k8s.io" "cluster-wide Kubernetes Ingresses"; then
        return 0
    fi
    for resource in "${CONTOUR_OBJECTS[@]}"; do
        if optional_contour_objects_exist \
            "${resource}" "${resource}" \
            "cluster-wide Contour ${resource} objects"; then
            return 0
        fi
    done
    return 1
}

delete_resource_for_ownership_state() {
    local state="$1"
    local resource="$2"
    local namespace="${3:-}"
    local name="$4"
    declare -a namespace_args=()
    if [[ -n "${namespace}" ]]; then
        namespace_args=(-n "${namespace}")
    fi
    case "${state}" in
        missing) ;;
        owned)
            kube delete "${resource}" "${name}" "${namespace_args[@]}" \
                --ignore-not-found --wait=true
            ;;
        unowned)
            echo "Preserving pre-existing ${resource} ${namespace:+${namespace}/}${name}."
            ;;
        *) fail "unexpected ${resource} ownership state '${state}'" ;;
    esac
}

gateway_crd_ownership_states() {
    local crd
    local state
    for crd in "${REQUIRED_CRDS[@]}"; do
        state="$(
            resource_ownership_state customresourcedefinition "" "${crd}"
        )" || {
            echo "::error::failed to inspect ownership of Gateway API CRD ${crd}; preserving Gateway infrastructure" >&2
            return 1
        }
        printf '%s %s\n' "${crd}" "${state}"
    done
}

delete_owned_crds() {
    local states="$1"
    local crd
    local state
    while read -r crd state; do
        [[ -n "${crd}" ]] || continue
        if [[ "${state}" == "owned" ]]; then
            kube delete customresourcedefinition "${crd}" \
                --ignore-not-found --wait=true
        fi
    done <<<"${states}"
}

# Tells the deploy which Gateway its default-Recipe routes attach to, so it can
# check each route's status after `rad deploy`. Cleared first, so a run that
# stops on a no-op path never leaves an earlier value behind.
publish_verify_gateway() {
    local gateway="$1"
    [[ -n "${GITHUB_ENV:-}" ]] || return 0
    if [[ -n "${gateway}" && ! "${gateway}" =~ ${KUBE_NAME_PAIR_PATTERN} ]]; then
        fail "Gateway ${gateway} is not a valid namespace/name pair"
    fi
    printf 'RADIUS_ROUTES_VERIFY_GATEWAY=%s\n' "${gateway}" >>"${GITHUB_ENV}"
}

ensure_gateway() {
    local compiled="${TEMP_DIR}/app.json"
    local route_kinds
    publish_verify_gateway ""
    compile_app "${compiled}"
    route_kinds="$(app_route_kinds "${compiled}")" ||
        fail "compiled application template has invalid resources data"
    if [[ "${route_kinds}" == "[]" ]]; then
        echo "Application declares no non-existing Radius.Compute/routes resources; no-op."
        return 0
    fi
    if ! uses_default_routes_recipe; then
        return 0
    fi
    validate_gateway_inputs
    if [[ "${GATEWAY_EXPLICIT}" != "true" ]]; then
        validate_managed_route_kinds "${route_kinds}"
    fi
    require_gateway_tools
    if [[ "${GATEWAY_EXPLICIT}" == "true" ]]; then
        validate_byo "${route_kinds}"
        publish_verify_gateway "${GATEWAY_NAMESPACE}/${GATEWAY_NAME}"
        return 0
    fi

    validate_managed_gateway_conflicts

    if [[ "${EXPOSURE}" == "public" ]]; then
        warn_public_exposure
    fi

    create_namespace_if_missing
    install_missing_crds
    ensure_contour
    create_gateway_class_if_missing
    create_gateway_if_missing
    validate_managed_gateway_ready
    validate_envoy_service
    publish_verify_gateway "${GATEWAY_NAMESPACE}/${GATEWAY_NAME}"
    echo "Routes Gateway is ready with $(desired_service_type) exposure."
}

cleanup_gateway() {
    local crd_state
    local crd_ownership_states
    local environment_state
    local fresh_release_state
    local gateway_class_ownership_state
    local gateway_ownership_state
    local release_state

    # The deploy workflow creates the Radius environment, so an environment
    # that was never deployed has no applications or routes to clean up.
    environment_state="$(radius_environment_state)" ||
        fail "failed to determine whether Radius environment '${ENVIRONMENT_NAME}' exists; preserving Gateway infrastructure"
    if [[ "${environment_state}" == "absent" ]]; then
        echo "Radius environment '${ENVIRONMENT_NAME}' does not exist; Gateway cleanup is a no-op."
        return 0
    fi
    if ! uses_default_routes_recipe; then
        return 0
    fi
    validate_gateway_inputs
    require_gateway_tools
    if [[ "${GATEWAY_EXPLICIT}" == "true" ]]; then
        echo "BYO Gateway is never deleted by Radius; cleanup is a no-op."
        return 0
    fi
    if remaining_routes_exist; then
        echo "Routes remain; retaining shared Gateway infrastructure."
        return 0
    fi
    release_state="$(contour_release_state)" ||
        fail "failed to determine Contour Helm release state"
    if [[ "${release_state}" == "unowned" ]]; then
        echo "Pre-existing Contour Helm release is not Radius-owned; retaining all Gateway infrastructure."
        return 0
    fi

    crd_state="$(gateway_crds_state)" ||
        fail "failed to determine Gateway API CRD state"
    if [[ "${crd_state}" == "incomplete" ]]; then
        echo "Gateway API CRDs are absent or incomplete; nothing safe to remove."
        return 0
    fi

    if shared_contour_consumers_exist; then
        echo "Ingress or Contour objects use the controller; retaining all Gateway infrastructure."
        return 0
    fi

    if non_radius_gateway_objects_exist; then
        echo "Non-Radius Gateway API objects exist; retaining all Gateway infrastructure."
        return 0
    fi

    gateway_ownership_state="$(
        resource_ownership_state gateway \
            "${DEFAULT_GATEWAY_NAMESPACE}" "${DEFAULT_GATEWAY_NAME}"
    )" || fail "failed to inspect ownership of Gateway ${DEFAULT_GATEWAY_NAMESPACE}/${DEFAULT_GATEWAY_NAME}; preserving Gateway infrastructure"
    gateway_class_ownership_state="$(
        resource_ownership_state gatewayclass "" "${DEFAULT_GATEWAY_CLASS}"
    )" || fail "failed to inspect ownership of GatewayClass ${DEFAULT_GATEWAY_CLASS}; preserving Gateway infrastructure"
    crd_ownership_states="$(gateway_crd_ownership_states)" ||
        fail "failed to inspect Gateway API CRD ownership; preserving Gateway infrastructure"

    delete_resource_for_ownership_state "${gateway_ownership_state}" gateway \
        "${DEFAULT_GATEWAY_NAMESPACE}" "${DEFAULT_GATEWAY_NAME}"

    if non_radius_gateway_objects_exist; then
        echo "Gateway API objects appeared during cleanup; retaining shared controller and CRDs."
        return 0
    fi

    delete_resource_for_ownership_state \
        "${gateway_class_ownership_state}" gatewayclass "" \
        "${DEFAULT_GATEWAY_CLASS}"
    fresh_release_state="$(contour_release_state)" ||
        fail "failed to refresh Contour Helm release state before uninstall"
    if [[ "${fresh_release_state}" != "${release_state}" ]]; then
        echo "Contour Helm release state changed during cleanup; retaining the controller and CRDs."
        return 0
    fi
    if [[ "${release_state}" == "owned" ]]; then
        helm_target uninstall "${CONTOUR_RELEASE}" \
            -n "${DEFAULT_GATEWAY_NAMESPACE}" --wait \
            --timeout "${WAIT_TIMEOUT}"
    fi

    if non_radius_gateway_objects_exist; then
        echo "Gateway API objects appeared during cleanup; retaining CRDs."
        return 0
    fi
    delete_owned_crds "${crd_ownership_states}"
    echo "Unused Radius-owned routes Gateway infrastructure removed."
}

# Shared jq definitions for reading Gateway API route status. A route's parent
# entry counts only when it names our Gateway (with the spec's defaults for
# namespace, group, and kind) and comes from the GatewayClass's controller.
# Each condition counts only when its observedGeneration reaches the route's
# current generation, so a verdict left over from an earlier deploy, or one with
# no generation at all, is never read as this deploy's verdict.
# shellcheck disable=SC2016  # jq variables, not shell expansions
readonly ROUTE_STATUS_JQ='
  def parent_verdict($gw_ns; $gw_name; $controller; $group):
    (.metadata.namespace // "") as $route_ns |
    (.metadata.generation // 0) as $gen |
    [
      (.status.parents // [])[] |
      select(.controllerName == $controller) |
      select(
        (.parentRef.name // "") == $gw_name and
        (.parentRef.namespace // $route_ns) == $gw_ns and
        ((.parentRef.group // $group) |
          if . == "" then $group else . end) == $group and
        (.parentRef.kind // "Gateway") == "Gateway"
      ) |
      [(.conditions // [])[] |
        select((.observedGeneration | type) == "number" and
               .observedGeneration >= $gen)] as $current |
      ([$current[] |
        select(.type == "PartiallyInvalid" and .status == "True")][0]
      ) as $partial |
      ([$current[] | select(.type == "Accepted")][0]) as $accepted |
      if $partial != null then
        {state: "rejected", partial: true,
         reason: ($partial.reason // ""), message: ($partial.message // "")}
      elif $accepted.status == "False" then
        {state: "rejected", partial: false,
         reason: ($accepted.reason // ""),
         message: ($accepted.message // "")}
      elif $accepted.status == "True" then {state: "accepted"}
      else {state: "pending"}
      end
    ] as $verdicts |
    if ($verdicts | length) == 0 then {state: "pending"}
    elif any($verdicts[]; .state == "rejected") then
      first($verdicts[] | select(.state == "rejected"))
    elif all($verdicts[]; .state == "accepted") then {state: "accepted"}
    else {state: "pending"}
    end;
'

# Prints the application name from the compiled template, null when it is not
# a literal, and the declared route names that are literals: `routes` always
# deploy, and `optional` sit behind a `condition` or a loop, on the resource or
# on a module around it, so the deploy may not create them. Names built from a
# parameter are only counted, because they can't be matched to a resource.
app_route_identity() {
    local compiled="$1"
    jq -ce '
      def literal:
        type == "string" and length > 0 and (startswith("[") | not);
      def typed($t):
        ((.type // "") | ascii_downcase) as $x |
        $x == $t or ($x | startswith($t + "@"));
      def maybe: ((has("condition") and .condition != true) or has("copy"));
      def resources($optional):
        if type == "object" or type == "array" then
          .[] | select(type == "object") |
          ($optional or maybe) as $o |
          if typed("microsoft.resources/deployments") and
             ((.properties.template.resources // null) != null) then
            .properties.template.resources | resources($o)
          else
            . + {_optional: $o}
          end
        else
          empty
        end;
      [.resources | resources(false)] as $all |
      ([$all[] |
        select(typed("radius.core/applications") or
               typed("applications.core/applications")) |
        .properties.name] | unique) as $apps |
      [$all[] |
        select(typed("radius.compute/routes") and
               ((.existing // false) != true))] as $route_resources |
      [$route_resources[] | .properties.name] as $routes |
      def names($o):
        [$route_resources[] | select(._optional == $o) | .properties.name |
         select(literal) | ascii_downcase] | unique;
      {
        application:
          (if ($apps | length) == 1 and ($apps[0] | literal) then
             $apps[0]
           else
             null
           end),
        routes: names(false),
        optional: (names(true) - names(false)),
        unnamed: ([$routes[] | select(literal | not)] | length)
      }
    ' "${compiled}"
}

gateway_controller() {
    local class_name
    local controller
    class_name="$(
        kube get gateway "${GATEWAY_NAME}" -n "${GATEWAY_NAMESPACE}" \
            --request-timeout=10s -o jsonpath='{.spec.gatewayClassName}'
    )" || return 1
    [[ -n "${class_name}" ]] || return 1
    controller="$(
        kube get gatewayclass "${class_name}" --request-timeout=10s \
            -o jsonpath='{.spec.controllerName}'
    )" || return 1
    [[ -n "${controller}" ]] || return 1
    printf '%s\n' "${controller}"
}

# Runs a command for at most the given seconds when `timeout` is available.
bounded() {
    local seconds="$1"
    shift
    if command -v timeout >/dev/null 2>&1; then
        timeout "${seconds}" "$@"
    else
        "$@"
    fi
}

# Prints the Kubernetes routes behind the application's Radius routes resources
# in this environment, from each resource's recorded output resources, and
# whether the model declares each resource.
app_route_targets() {
    local app="$1"
    local declared="$2"
    local seconds="$3"
    local resources_json
    resources_json="$(
        bounded "${seconds}" rad resource list --application "${app}" -o json
    )" || return 1
    resources_json="$(
        jq -sce '
          if length != 1 then error("expected one JSON document")
          elif (.[0] | type) == "array" then .[0]
          elif (.[0].value | type) == "array" then .[0].value
          elif .[0] == null then []
          else error("expected an array")
          end
        ' <<<"${resources_json}"
    )" || return 1
    jq -ce --argjson declared "${declared}" '
      def kinds: {
        "httproute": "HTTPRoute", "tlsroute": "TLSRoute",
        "tcproute": "TCPRoute", "udproute": "UDPRoute"
      };
      [
        .[] | select(type == "object") |
        select(
          ((.type // .resourceType // "") | ascii_downcase) as $t |
          $t == "radius.compute/routes" or
          ($t | startswith("radius.compute/routes@"))
        ) |
        (((.name // "") | ascii_downcase) as $n |
          any($declared[]; . == $n)) as $is_declared |
        . as $resource |
        (.properties.status.outputResources // [])[]? |
        (.id // empty) | strings |
        capture(
          "^/planes/kubernetes/local/namespaces/(?<namespace>[^/]+)" +
          "/providers/gateway\\.networking\\.k8s\\.io" +
          "/(?<kind>httproute|tlsroute|tcproute|udproute)/(?<name>[^/]+)$";
          "i") |
        {
          resourceId: ($resource.id // ""),
          resourceName: ($resource.name // ""),
          declared: $is_declared,
          namespace: .namespace,
          kind: kinds[.kind | ascii_downcase],
          name: .name,
          key: (.namespace + "/" + kinds[.kind | ascii_downcase] + "/" +
                .name)
        }
      ] | unique_by(.key)
    ' <<<"${resources_json}"
}

route_verdict() {
    local controller="$1"
    jq -ce --arg gw_ns "${GATEWAY_NAMESPACE}" --arg gw_name "${GATEWAY_NAME}" \
        --arg controller "${controller}" --arg group "${GATEWAY_API_GROUP}" \
        "${ROUTE_STATUS_JQ}"'
        parent_verdict($gw_ns; $gw_name; $controller; $group)'
}

# Best effort: finds other HTTPRoutes that the Gateway accepted earlier for
# the same hostnames and matches, as {leftover, other}. A leftover is the route
# of a routes resource in this environment's app that this run's model file
# does not deploy, matched by the resource's output ID. Another model file of
# the same app may still deploy it, so it is never called unused. The lookup
# never decides the verdict, so a failed one only leaves the hint out.
conflict_candidates() {
    local route_file="$1"
    local all_routes="$2"
    local controller="$3"
    local leftovers="$4"
    jq -c --slurpfile routes "${route_file}" \
        --slurpfile leftovers "${leftovers}" \
        --arg gw_ns "${GATEWAY_NAMESPACE}" --arg gw_name "${GATEWAY_NAME}" \
        --arg controller "${controller}" --arg group "${GATEWAY_API_GROUP}" \
        "${ROUTE_STATUS_JQ}"'
      def match_key:
        {
          path: ((.path // {}) |
            {type: (.type // "PathPrefix"), value: (.value // "/")}),
          headers: ((.headers // []) | sort),
          queryParams: ((.queryParams // []) | sort),
          method: (.method // null)
        };
      def match_keys:
        [
          (.spec.rules // [])[] |
          (if ((.matches // []) | length) == 0 then [{}]
           else .matches end)[] |
          match_key
        ];
      def order_key:
        [(.metadata.creationTimestamp // ""),
         ((.metadata.namespace // "") + "/" + (.metadata.name // ""))];
      $routes[0] as $route |
      ($route | match_keys) as $route_matches |
      ($route.spec.hostnames // []) as $route_hosts |
      ($route | order_key) as $route_order |
      [
      ((.items // []) | unique_by(.metadata.namespace + "/" + .metadata.name))[] |
      select(
        ((.metadata.namespace // "") + "/" + (.metadata.name // "")) !=
        (($route.metadata.namespace // "") + "/" +
         ($route.metadata.name // ""))
      ) |
      select(order_key < $route_order) |
      select(
        parent_verdict($gw_ns; $gw_name; $controller; $group).state ==
        "accepted"
      ) |
      select(
        (.spec.hostnames // []) as $hosts |
        (($hosts | length) == 0 and ($route_hosts | length) == 0) or
        (($hosts - ($hosts - $route_hosts)) | length) > 0
      ) |
      select(
        match_keys as $matches |
        any($matches[]; . as $m | any($route_matches[]; . == $m))
      ) |
      (.metadata.namespace + "/" + .metadata.name) as $id |
      (.metadata.labels // {}) as $labels |
      ([$leftovers[0][] | select(.kind == "HTTPRoute" and
         .namespace + "/" + .name == $id) | .resourceName][0]) as $leftover |
      if $leftover != null then
        {leftover: ($id + " (routes resource \u0027" + $leftover + "\u0027)"),
         name: $leftover}
      else
      {other: ($id +
      (if ($labels["radapp.io/application"] // "") != "" then
         " (application \u0027" + $labels["radapp.io/application"] +
         "\u0027" +
         (if ($labels["radapp.io/environment"] // "") != "" then
            ", environment \u0027" + $labels["radapp.io/environment"] +
            "\u0027"
          else "" end) + ")"
       else "" end))}
      end] |
      {leftover: ([.[].leftover | strings] | join(", ")),
       names: [.[].name | strings],
       other: ([.[].other | strings] | join(", "))}
    ' "${all_routes}"
}

# Writes the HTTPRoutes a conflict hint looks at: every HTTPRoute the cluster
# lists, when it lets us, and the routes of the app's undeclared routes
# resources, read in their own namespaces.
collect_conflict_routes() {
    local output="$1"
    local leftovers="$2"
    local deadline="$3"
    local left
    local route
    local items="${output}.items"

    left=$((deadline - SECONDS))
    if ((left <= 0)) ||
        ! bounded "${left}" kubectl "${KUBE_ARGS[@]}" get \
            "httproutes.${GATEWAY_API_GROUP}" -A \
            --request-timeout="$((left < 10 ? left : 10))s" \
            -o json >"${output}"; then
        printf '{"items":[]}\n' >"${output}"
    fi
    : >"${items}"
    while IFS= read -r route; do
        left=$((deadline - SECONDS))
        ((left > 0)) || break
        bounded "${left}" kubectl "${KUBE_ARGS[@]}" get \
            "httproutes.${GATEWAY_API_GROUP}" \
            "$(jq -r '.name' <<<"${route}")" \
            -n "$(jq -r '.namespace' <<<"${route}")" \
            --request-timeout="$((left < 10 ? left : 10))s" \
            -o json >>"${items}" || true
    done < <(jq -c '.[] | select(.kind == "HTTPRoute")' "${leftovers}")
    jq -c --slurpfile extra "${items}" '.items = ((.items // []) + $extra)' \
        "${output}" >"${output}.next" || cp "${output}" "${output}.next"
    mv "${output}.next" "${output}"
}

# The advice to delete a routes resource is always conditional: the script
# reads one model file, and another model file of the same app, or this file
# with other parameters, may still deploy that resource.
rejection_message() {
    local app="$1"
    local target="$2"
    local verdict="$3"
    local candidates="$4"
    local optional="$5"
    local unnamed="$6"
    jq -r --arg app "${app}" --arg environment "${ENVIRONMENT_NAME}" \
        --arg gateway "${GATEWAY_NAMESPACE}/${GATEWAY_NAME}" \
        --arg file "${APP_FILE}" --argjson optional "${optional}" \
        --argjson unnamed "${unnamed}" \
        --argjson candidates "${candidates}" --argjson verdict "${verdict}" '
      def delete_command($name):
        "\u0027resource delete Radius.Compute/routes " + $name + " --yes\u0027";
      ($verdict.message // "" | .[0:500]) as $detail |
      ($verdict.reason // "") as $reason |
      ($candidates.leftover // "") as $leftover |
      ($candidates.other // "") as $other |
      (.kind + " " + .namespace + "/" + .name +
       " (routes resource \u0027" + .resourceName +
       "\u0027, application \u0027" + $app +
       "\u0027, environment \u0027" + $environment + "\u0027)") as $route |
      (if $verdict.partial then
         "Gateway " + $gateway + " dropped some rules of " + $route
       else
         "Gateway " + $gateway + " did not accept " + $route
       end) +
      (if $reason != "" then ": " + $reason else "" end) +
      (if $detail != "" then " (" + $detail + ")" else "" end) + "." +
      (if $leftover != "" then
         " It conflicts with " + $leftover + ", which " + $file +
         " does not deploy." +
         (if ($candidates.names | length) == 1 then
            " If you renamed or removed that resource, delete it, for" +
            " example by deploying with rad_commands " +
            delete_command($candidates.names[0]) + ", then deploy again." +
            " If another model file deploys it, keep it, and give one of" +
            " the routes a hostname or a different path."
          else
            " Delete each one you renamed or removed, for example by" +
            " deploying with rad_commands " +
            ([$candidates.names[] | delete_command(.)] | join(" or ")) +
            ", then deploy again. Keep any that another model file" +
            " deploys, and give one of the routes a hostname or a" +
            " different path."
          end)
       else "" end) +
      (if $other != "" then
         " It likely conflicts with " + $other +
         ", which the Gateway accepted first."
       else "" end) +
      (if $leftover != "" and $other == "" then
         ""
       elif ($reason + " " + $detail | test("conflict"; "i")) then
         " Two routes on one Gateway cannot serve the same hostname and" +
         " path. Give one of them a hostname or a different path, or" +
         " deploy to a different Gateway. Ask the owner before changing" +
         " another application\u0027s route."
       else
         " Check the route and the Gateway\u0027s listeners."
       end) +
      (.resourceName as $name |
       if any($optional[]; . == ($name | ascii_downcase)) then
         " Its routes resource is behind a condition or loop in " + $file +
         ", and Radius keeps it after a deploy stops creating it. If this" +
         " deploy no longer creates it and no other model file deploys" +
         " it, delete it" +
         (if $unnamed == 0 then
            ", for example by deploying with rad_commands " +
            delete_command($name)
          else "" end) +
         ", then deploy again."
       else "" end)
    ' <<<"${target}"
}

# Records a verdict for one route in the verdicts file. A read's route object
# is kept in its own file, so the verdicts stay small whatever the routes hold.
record_verdict() {
    local verdicts="$1"
    local key="$2"
    local target="$3"
    local verdict="$4"
    local route_file="$5"
    jq -c --arg key "${key}" --argjson target "${target}" \
        --argjson verdict "${verdict}" --arg route_file "${route_file}" '
          .[$key] = ($verdict + {target: $target, routeFile: $route_file})
        ' "${verdicts}" >"${verdicts}.next"
    mv "${verdicts}.next" "${verdicts}"
}

route_state() {
    jq -r --arg key "$2" '.[$key].state // "pending"' "$1"
}

verify_routes() {
    local compiled="${TEMP_DIR}/app.json"
    local verdicts="${TEMP_DIR}/verdicts.json"
    local targets="${TEMP_DIR}/targets.json"
    local leftovers="${TEMP_DIR}/leftovers.json"
    local required
    local route_kinds
    local identity
    local app
    local declared
    local unnamed
    local controller
    local listed="false"
    local list_error=""
    local attempt
    local deadline
    local left
    local target
    local key
    local route_file
    local reads=0
    local verdict
    local unresolved
    local missing="[]"
    local all_routes=""
    local rejected="[]"
    local candidates
    local message
    local pending

    [[ -n "${ROUTES_VERIFY_RESULT}" ]] ||
        fail "ROUTES_VERIFY_RESULT is required in verify mode"
    printf '[]\n' >"${ROUTES_VERIFY_RESULT}"
    if [[ -z "${VERIFY_GATEWAY}" ]]; then
        echo "No routes Gateway was prepared for the default routes Recipe; route verification is a no-op."
        return 0
    fi
    [[ "${VERIFY_GATEWAY}" =~ ${KUBE_NAME_PAIR_PATTERN} ]] ||
        fail "routes Gateway '${VERIFY_GATEWAY}' is not a namespace/name pair"
    GATEWAY_NAMESPACE="${VERIFY_GATEWAY%%/*}"
    GATEWAY_NAME="${VERIFY_GATEWAY#*/}"
    use_target_kubeconfig
    command -v kubectl >/dev/null 2>&1 ||
        fail "kubectl is required to verify routes"

    compile_app "${compiled}"
    route_kinds="$(app_route_kinds "${compiled}")" ||
        fail "compiled application template has invalid resources data"
    if [[ "${route_kinds}" == "[]" ]]; then
        echo "Application declares no non-existing Radius.Compute/routes resources; route verification is a no-op."
        return 0
    fi
    identity="$(app_route_identity "${compiled}")" ||
        fail "could not read the application and routes from ${APP_FILE}"
    app="$(jq -r '.application // empty' <<<"${identity}")"
    [[ -n "${app}" ]] ||
        fail "${APP_FILE} does not declare one application with a literal name"
    required="$(jq -c '.routes' <<<"${identity}")"
    declared="$(jq -c '.routes + .optional' <<<"${identity}")"
    unnamed="$(jq -r '.unnamed' <<<"${identity}")"
    if ((unnamed > 0)); then
        echo "::warning::Could not verify ${unnamed} routes resources whose names come from parameters."
    fi
    [[ "${declared}" != "[]" ]] || return 0
    controller="$(gateway_controller)" ||
        fail "could not read the controller of Gateway ${GATEWAY_NAMESPACE}/${GATEWAY_NAME}"

    printf '{}\n' >"${verdicts}"
    printf '[]\n' >"${targets}"
    printf '[]\n' >"${leftovers}"
    deadline=$((SECONDS + VERIFY_SECONDS))
    for ((attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++)); do
        left=$((deadline - SECONDS))
        ((left > 0)) || break
        if app_route_targets "${app}" "${declared}" "${left}" \
            >"${TEMP_DIR}/listing.json" 2>"${TEMP_DIR}/list.err"; then
            jq -c '[.[] | select(.declared)]' "${TEMP_DIR}/listing.json" \
                >"${targets}"
            # Without every name, a resource can't be called undeclared.
            if ((unnamed == 0)); then
                jq -c '[.[] | select(.declared | not)]' \
                    "${TEMP_DIR}/listing.json" >"${leftovers}"
            fi
            list_error=""
            listed="true"
        else
            list_error="$(tr '\r\n' '  ' <"${TEMP_DIR}/list.err" | cut -c1-300)"
        fi
        missing="$(
            jq -c --slurpfile targets "${targets}" '
              [.[] | . as $n |
               select(any($targets[0][];
                 (.resourceName | ascii_downcase) == $n) | not)]
            ' <<<"${required}"
        )"
        while IFS= read -r target; do
            [[ -n "${target}" ]] || continue
            key="$(jq -r '.key' <<<"${target}")"
            [[ "$(route_state "${verdicts}" "${key}")" == "pending" ]] ||
                continue
            left=$((deadline - SECONDS))
            ((left > 0)) || break
            reads=$((reads + 1))
            route_file="${TEMP_DIR}/route-${reads}.json"
            if bounded "${left}" kubectl "${KUBE_ARGS[@]}" get \
                "$(jq -r '.kind | ascii_downcase' <<<"${target}")s.${GATEWAY_API_GROUP}" \
                "$(jq -r '.name' <<<"${target}")" \
                -n "$(jq -r '.namespace' <<<"${target}")" \
                --request-timeout="$((left < 10 ? left : 10))s" \
                -o json >"${route_file}" &&
                verdict="$(route_verdict "${controller}" <"${route_file}")"; then
                record_verdict "${verdicts}" "${key}" "${target}" \
                    "${verdict}" "${route_file}"
            fi
        done < <(jq -c '.[]' "${targets}")
        unresolved="$(
            jq --slurpfile targets "${targets}" --argjson missing "${missing}" \
                --argjson listed "${listed}" '
              . as $verdicts |
              ([$targets[0][] |
                select(($verdicts[.key].state // "pending") == "pending")] |
                length) +
              ($missing | length) + (if $listed then 0 else 1 end)
            ' "${verdicts}"
        )"
        ((unresolved == 0)) && break
        left=$((deadline - SECONDS))
        if ((attempt < RETRY_ATTEMPTS && left > 0)); then
            sleep "$(awk -v delay="${RETRY_DELAY}" -v left="${left}" \
                'BEGIN { print (delay + 0 < left) ? delay : left }')"
        fi
    done

    while IFS= read -r verdict; do
        [[ -n "${verdict}" ]] || continue
        target="$(jq -c '.target' <<<"${verdict}")"
        route_file="$(jq -r '.routeFile' <<<"${verdict}")"
        candidates='{}'
        # Naming the other route is a hint for a conflict only, and it waits
        # for no one once the window is over.
        if [[ "$(jq -r '.kind' <<<"${target}")" == "HTTPRoute" ]] &&
            jq -e '(.reason // "") + " " + (.message // "") |
                test("conflict"; "i")' <<<"${verdict}" >/dev/null &&
            ((SECONDS < deadline)); then
            if [[ -z "${all_routes}" ]]; then
                all_routes="${TEMP_DIR}/all-routes.json"
                collect_conflict_routes "${all_routes}" "${leftovers}" \
                    "${deadline}"
            fi
            candidates="$(
                conflict_candidates "${route_file}" "${all_routes}" \
                    "${controller}" "${leftovers}"
            )" || candidates='{}'
        fi
        message="$(
            rejection_message "${app}" "${target}" \
                "$(jq -c 'del(.target, .routeFile)' <<<"${verdict}")" \
                "${candidates}" "$(jq -c '.optional' <<<"${identity}")" \
                "${unnamed}"
        )"
        echo "::error::$(escape_annotation "${message}")"
        rejected="$(
            jq -c --argjson target "${target}" --arg message "${message}" \
                --argjson verdict "${verdict}" '
              . + [{
                resourceId: $target.resourceId,
                resourceName: $target.resourceName,
                kind: $target.kind,
                route: ($target.namespace + "/" + $target.name),
                reason: ($verdict.reason // ""),
                message: $message
              }]
            ' <<<"${rejected}"
        )"
    done < <(jq -c '.[] | select(.state == "rejected")' "${verdicts}")
    printf '%s\n' "${rejected}" >"${ROUTES_VERIFY_RESULT}"

    pending="$(
        jq -r --slurpfile targets "${targets}" --argjson missing "${missing}" '
          . as $verdicts |
          [($targets[0][] |
             select(($verdicts[.key].state // "pending") == "pending") |
             .kind + " " + .namespace + "/" + .name),
           ($missing[] | "routes resource \u0027" + . + "\u0027")] |
          join(", ")
        ' "${verdicts}"
    )"
    if [[ "${listed}" != "true" ]]; then
        echo "::warning::Could not verify routes: failed to list the routes of application ${app}: $(escape_annotation "${list_error}")"
    elif [[ -n "${pending}" ]]; then
        echo "::warning::Gateway ${GATEWAY_NAMESPACE}/${GATEWAY_NAME} reported no verdict in time for: $(escape_annotation "${pending}"). The deploy result does not include them."
    fi
    if [[ "${rejected}" != "[]" ]]; then
        exit "${EXIT_ROUTES_REJECTED}"
    fi
    if [[ "${listed}" == "true" && -z "${pending}" ]]; then
        echo "Gateway ${GATEWAY_NAMESPACE}/${GATEWAY_NAME} accepted every route of application ${app}."
    fi
}

main() {
    validate_basic_inputs
    require_detection_tools
    TEMP_DIR="$(mktemp -d)"
    case "${MODE}" in
        ensure) ensure_gateway ;;
        verify) verify_routes ;;
        cleanup) cleanup_gateway ;;
    esac
}

main "$@"
