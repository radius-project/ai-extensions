#!/bin/bash

# Hermetic tests for the routes Gateway action's verify mode: after a deploy,
# each of the app's routes must be accepted by the Gateway it attaches to.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
readonly SCRIPT="${SCRIPT_DIR}/routes-gateway.sh"

TEST_ROOT="$(mktemp -d)"
readonly TEST_ROOT
trap 'rm -rf "${TEST_ROOT}"' EXIT
readonly BIN="${TEST_ROOT}/bin"
readonly STATE="${TEST_ROOT}/state"
readonly CALLS="${TEST_ROOT}/calls.log"
readonly OUTPUT="${TEST_ROOT}/output.log"
readonly RESULT="${TEST_ROOT}/result.json"
readonly APP_FILE="${TEST_ROOT}/app.bicep"
readonly COMPILED="${TEST_ROOT}/compiled.json"
readonly CONTOUR="projectcontour.io/gateway-controller"
readonly APP_ID="/planes/radius/local/resourcegroups/default/providers/Radius.Compute/routes"

ACTION_EXIT=0

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

write_fakes() {
    mkdir -p "${BIN}"

    cat >"${BIN}/bicep" <<'EOF'
#!/bin/bash
set -euo pipefail
cp "${COMPILED}" "$4"
EOF

    cat >"${BIN}/rad" <<'EOF'
#!/bin/bash
set -euo pipefail
printf 'rad %s\n' "$*" >>"${CALLS}"
if [[ "$*" != "resource list --application ${EXPECTED_APP} -o json" ]]; then
    echo "unexpected rad command: $*" >&2
    exit 91
fi
sleep "${RAD_LIST_SLEEP}"
if [[ "${RAD_LIST_FAIL}" == "true" ]]; then
    echo 'synthetic resource list failure' >&2
    exit 1
fi
printf '%s\n' "${RAD_RESOURCES_JSON}"
EOF

    # Route reads honor kind, name, and namespace. A route's status advances
    # one file per read (<key>.1.json, <key>.2.json, ...) and then stays on
    # the last one, so a verdict can arrive later than the first read.
    cat >"${BIN}/kubectl" <<'EOF'
#!/bin/bash
set -euo pipefail
printf 'kubectl %s\n' "$*" >>"${CALLS}"
[[ "${1:-}" == "--kubeconfig" ]] && shift 2
[[ "${1:-}" == "get" ]] || { echo "unexpected kubectl: $*" >&2; exit 93; }
resource="$2"
args=" $* "
case "${resource}" in
    gateway)
        [[ "$3" == "${GATEWAY_NAME_EXPECTED}" &&
            "${args}" == *" -n ${GATEWAY_NAMESPACE_EXPECTED} "* ]] || {
            echo 'Error from server (NotFound): gateways "x" not found' >&2
            exit 1
        }
        printf '%s' "${GATEWAY_CLASS}"
        ;;
    gatewayclass)
        [[ "$3" == "${GATEWAY_CLASS}" ]] || exit 1
        printf '%s' "${GATEWAY_CONTROLLER}"
        ;;
    httproutes.gateway.networking.k8s.io | \
    tlsroutes.gateway.networking.k8s.io | \
    tcproutes.gateway.networking.k8s.io | \
    udproutes.gateway.networking.k8s.io)
        if [[ "${args}" == *" -A "* ]]; then
            if [[ "${ALL_ROUTES_FAIL}" == "true" ]]; then
                echo 'Error from server (Forbidden): cannot list httproutes at the cluster scope' >&2
                exit 1
            fi
            printf '%s\n' "${ALL_ROUTES_JSON}"
            exit 0
        fi
        name="$3"
        sleep "${ROUTE_READ_SLEEP}"
        namespace="$(sed -E 's/.* -n ([^ ]+) .*/\1/' <<<"${args}")"
        key="${STATE}/${namespace}__${resource%%.*}__${name}"
        count_file="${key}.reads"
        reads=0
        [[ -f "${count_file}" ]] && reads="$(cat "${count_file}")"
        reads=$((reads + 1))
        printf '%s' "${reads}" >"${count_file}"
        file=""
        for ((i = reads; i >= 1; i--)); do
            if [[ -f "${key}.${i}.json" ]]; then
                file="${key}.${i}.json"
                break
            fi
        done
        [[ -n "${file}" ]] || {
            echo "Error from server (NotFound): ${resource} \"${name}\" not found" >&2
            exit 1
        }
        cat "${file}"
        ;;
    *)
        echo "unexpected kubectl get: $*" >&2
        exit 94
        ;;
esac
EOF
    chmod +x "${BIN}"/*
}

# compile_template <application name or ARM expression> <route name>...
compile_template() {
    local app="$1"
    shift
    jq -nc --arg app "${app}" '
      {resources: ([
        {type: "Radius.Core/applications@2025-08-01-preview",
         properties: {name: $app, properties: {}}}
      ] + ($ARGS.positional | map({
        type: "Radius.Compute/routes@2025-08-01-preview",
        properties: {name: ., properties: {kind: "HTTP"}}
      })))}
    ' --args "$@" >"${COMPILED}"
}

# rad_route <resource name> <namespace> <kubernetes route name>
rad_route() {
    jq -nc --arg name "$1" --arg ns "$2" --arg route "$3" --arg id "${APP_ID}/$1" '
      {id: $id, name: $name, type: "Radius.Compute/routes",
       properties: {provisioningState: "Succeeded", status: {outputResources: [
         {id: ("/planes/kubernetes/local/namespaces/" + $ns +
               "/providers/gateway.networking.k8s.io/HTTPRoute/" + $route)}
       ]}}}'
}

# route_object <namespace> <name> <generation> <parents JSON> [path] [created] [labels JSON] [hostnames JSON]
route_object() {
    jq -nc --arg ns "$1" --arg name "$2" --argjson gen "$3" \
        --argjson parents "$4" --arg path "${5:-/}" \
        --arg created "${6:-2026-12-16T00:00:00Z}" \
        --argjson labels "${7:-{\}}" --argjson hosts "${8:-[]}" '
      {metadata: {namespace: $ns, name: $name, generation: $gen,
                  creationTimestamp: $created, labels: $labels},
       spec: ({rules: [{matches: [{path: {type: "PathPrefix", value: $path}}]}]}
              + (if ($hosts | length) > 0 then {hostnames: $hosts} else {} end)),
       status: {parents: $parents}}'
}

# parent <controller> <gateway namespace or ""> <conditions JSON>
parent() {
    jq -nc --arg controller "$1" --arg ns "$2" --argjson conditions "$3" '
      {controllerName: $controller,
       parentRef: ({name: "radius"} +
                   (if $ns == "" then {} else {namespace: $ns} end)),
       conditions: $conditions}'
}

condition() {
    jq -nc --arg type "$1" --arg status "$2" --argjson gen "$3" \
        --arg reason "${4:-}" --arg message "${5:-}" '
      {type: $type, status: $status, observedGeneration: $gen,
       reason: $reason, message: $message}'
}

# set_route_reads <namespace> <name> <route JSON>... : one JSON per read
set_route_reads() {
    local ns="$1"
    local name="$2"
    local i=1
    shift 2
    for json in "$@"; do
        printf '%s\n' "${json}" >"${STATE}/${ns}__httproutes__${name}.${i}.json"
        i=$((i + 1))
    done
}

accepted_parent() {
    parent "${CONTOUR}" radius-system \
        "[$(condition Accepted True "$1" Accepted)]"
}

reset_case() {
    rm -rf "${STATE}"
    mkdir -p "${STATE}"
    : >"${CALLS}"
    : >"${OUTPUT}"
    rm -f "${RESULT}"
    touch "${APP_FILE}"
    compile_template shop front
    RAD_RESOURCES_JSON="[$(rad_route front default-shop routes-front)]"
    EXPECTED_APP="shop"
    RAD_LIST_FAIL="false"
    GATEWAY_NAME_EXPECTED="radius"
    GATEWAY_NAMESPACE_EXPECTED="radius-system"
    GATEWAY_CLASS="contour"
    GATEWAY_CONTROLLER="${CONTOUR}"
    ALL_ROUTES_JSON="$(jq -nc '{items: []}')"
    ALL_ROUTES_FAIL="false"
    VERIFY_GATEWAY_VALUE="radius-system/radius"
    VERIFY_SECONDS_VALUE=60
    RETRY_DELAY_VALUE=0
    ROUTE_READ_SLEEP=0
    RAD_LIST_SLEEP=0
    export ROUTE_READ_SLEEP RAD_LIST_SLEEP
    export RAD_RESOURCES_JSON EXPECTED_APP RAD_LIST_FAIL
    export GATEWAY_NAME_EXPECTED GATEWAY_NAMESPACE_EXPECTED GATEWAY_CLASS
    export GATEWAY_CONTROLLER ALL_ROUTES_JSON ALL_ROUTES_FAIL
}

run_verify() {
    set +e
    (
        export PATH="${BIN}:${PATH}" CALLS STATE COMPILED
        export MODE=verify ENVIRONMENT_NAME=prod APP_FILE
        export BICEP_BIN="${BIN}/bicep"
        export VERIFY_GATEWAY="${VERIFY_GATEWAY_VALUE}"
        export ROUTES_VERIFY_RESULT="${RESULT}"
        export RADIUS_ROUTES_RETRY_ATTEMPTS=3
        export RADIUS_ROUTES_RETRY_DELAY="${RETRY_DELAY_VALUE}"
        export RADIUS_ROUTES_VERIFY_SECONDS="${VERIFY_SECONDS_VALUE}"
        export GITHUB_ENV="${TEST_ROOT}/github-env"
        unset TARGET_KUBECONFIG
        bash "${SCRIPT}"
    ) >"${OUTPUT}" 2>&1
    ACTION_EXIT=$?
    set -e
}

assert_exit() {
    ((ACTION_EXIT == $1)) ||
        fail "$2: expected exit $1, got ${ACTION_EXIT}
$(cat "${OUTPUT}")"
}

assert_output() {
    grep -qF -- "$1" "${OUTPUT}" ||
        fail "expected output '$1'
$(cat "${OUTPUT}")"
}

assert_no_output() {
    if grep -qF -- "$1" "${OUTPUT}"; then
        fail "unexpected output '$1'
$(cat "${OUTPUT}")"
    fi
}

assert_result() {
    local filter="$1"
    jq -e "${filter}" "${RESULT}" >/dev/null ||
        fail "result does not satisfy ${filter}: $(cat "${RESULT}")
$(cat "${OUTPUT}")"
}

assert_no_call() {
    if grep -qF -- "$1" "${CALLS}"; then
        fail "unexpected call '$1'
$(cat "${CALLS}")"
    fi
}

write_fakes

# Without a Gateway from ensure (no routes, custom Recipe) verify is a no-op.
reset_case
VERIFY_GATEWAY_VALUE=""
run_verify
assert_exit 0 "no Gateway"
assert_output "route verification is a no-op"
assert_result '. == []'
[[ ! -s "${CALLS}" ]] || fail "no Gateway: expected no calls"

reset_case
jq -nc '{resources: [{type: "Radius.Compute/containers", properties: {name: "c"}}]}' \
    >"${COMPILED}"
run_verify
assert_exit 0 "no routes"
assert_output "declares no non-existing Radius.Compute/routes"
assert_no_call "kubectl"

# An accepted route passes, read in its own namespace.
reset_case
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 1 "[$(accepted_parent 1)]")"
run_verify
assert_exit 0 "accepted route"
assert_output "accepted every route of application shop"
assert_result '. == []'
grep -qF "get httproutes.gateway.networking.k8s.io routes-front -n default-shop" \
    "${CALLS}" || fail "accepted route: expected a namespaced route read"
assert_no_call " -A "

# The reported case: the Gateway rejects the newer route at the same path and
# keeps another app's older route. Only that older route is named: not one
# with another hostname, and not one created later.
reset_case
rejected_parent="$(parent "${CONTOUR}" radius-system "[$(condition Accepted False 1 RuleMatchConflict "HTTPRoute's Match has conflict with other HTTPRoute's Match")]")"
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 1 "[${rejected_parent}]" / 2026-12-16T00:00:00Z)"
ALL_ROUTES_JSON="$(jq -nc \
    --argjson self "$(cat "${STATE}/default-shop__httproutes__routes-front.1.json")" \
    --argjson winner "$(route_object default-miniflux routes-old 1 "[$(accepted_parent 1)]" / 2026-12-15T00:00:00Z '{"radapp.io/application":"miniflux","radapp.io/environment":"dev"}')" \
    --argjson hosted "$(route_object default-blog routes-blog 1 "[$(accepted_parent 1)]" / 2026-12-14T00:00:00Z '{}' '["blog.example.test"]')" \
    --argjson newer "$(route_object default-late routes-late 1 "[$(accepted_parent 1)]" / 2026-12-17T00:00:00Z)" \
    '{items: [$self, $winner, $hosted, $newer]}')"
export ALL_ROUTES_JSON
run_verify
assert_exit 3 "rejected route"
assert_output "::error::Gateway radius-system/radius did not accept HTTPRoute default-shop/routes-front (routes resource 'front', application 'shop', environment 'prod'): RuleMatchConflict"
assert_output "It likely conflicts with default-miniflux/routes-old (application 'miniflux', environment 'dev'), which the Gateway accepted first."
assert_output "Give one of them a hostname or a different path"
assert_no_output "routes-blog"
assert_no_output "routes-late"
assert_result "length == 1 and .[0].resourceId == \"${APP_ID}/front\" and .[0].reason == \"RuleMatchConflict\" and (.[0].message | contains(\"routes-old\"))"

# Naming the other route is best effort; the verdict doesn't depend on it.
ALL_ROUTES_FAIL="true"
export ALL_ROUTES_FAIL
rm -f "${STATE}"/*.reads
run_verify
assert_exit 3 "rejected route without cluster-wide list"
assert_no_output "likely conflicts"
assert_output "Give one of them a hostname or a different path"

# Contour keeps a partly conflicting route Accepted but drops those rules.
reset_case
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 2 "[$(parent "${CONTOUR}" radius-system "[$(condition Accepted True 2 Accepted),$(condition PartiallyInvalid True 2 RuleMatchPartiallyConflict "Dropped Rule")]")]")"
run_verify
assert_exit 3 "partial conflict"
assert_output "::error::Gateway radius-system/radius dropped some rules of HTTPRoute default-shop/routes-front"
assert_output "RuleMatchPartiallyConflict"

# Gateway API lets Accepted stay on the last good generation while the
# current one is partly invalid. That is still a rejection.
reset_case
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 3 "[$(parent "${CONTOUR}" radius-system "[$(condition Accepted True 2 Accepted),$(condition PartiallyInvalid True 3 RuleMatchPartiallyConflict)]")]")"
run_verify
assert_exit 3 "partial conflict with older Accepted"

# A verdict from an earlier generation is never this deploy's verdict: a
# fixed route that still shows its old rejection waits for the new one.
reset_case
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 2 "[$(parent "${CONTOUR}" radius-system "[$(condition Accepted False 1 RuleMatchConflict)]")]")" \
    "$(route_object default-shop routes-front 2 "[$(accepted_parent 2)]")"
run_verify
assert_exit 0 "stale rejection then accepted"
assert_output "accepted every route"
assert_no_output "::error::"

# Status from another controller, or for another Gateway, doesn't count.
reset_case
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 1 "[$(parent other.io/controller radius-system "[$(condition Accepted False 1 NotAllowedByListeners)]"),$(jq -c '.parentRef.name = "other"' <<<"$(parent "${CONTOUR}" radius-system "[$(condition Accepted False 1 NoMatchingParent)]")"),$(accepted_parent 1)]")"
run_verify
assert_exit 0 "other controllers and Gateways"
assert_no_output "::error::"

# A parentRef without a namespace means the route's own namespace.
reset_case
RAD_RESOURCES_JSON="[$(rad_route front radius-system routes-front)]"
export RAD_RESOURCES_JSON
set_route_reads radius-system routes-front \
    "$(route_object radius-system routes-front 1 "[$(parent "${CONTOUR}" "" "[$(condition Accepted False 1 NotAllowedByListeners)]")]")"
run_verify
assert_exit 3 "parentRef namespace defaults to the route namespace"
assert_output "Check the route and the Gateway's listeners."

# No verdict in time keeps the deploy result and warns.
reset_case
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 1 '[]')"
run_verify
assert_exit 0 "no verdict"
assert_output "::warning::Gateway radius-system/radius reported no verdict in time for: HTTPRoute default-shop/routes-front"
assert_result '. == []'
reads="$(cat "${STATE}/default-shop__httproutes__routes-front.reads")"
[[ "${reads}" == "3" ]] || fail "no verdict: expected 3 reads, got ${reads}"

# One deadline bounds the whole wait, so a slow cluster can't hold the deploy:
# the second route is never read, and both are reported without a verdict.
reset_case
compile_template shop front admin
RAD_RESOURCES_JSON="[$(rad_route front default-shop routes-front),$(rad_route admin default-shop routes-admin)]"
# The window is several seconds wide because SECONDS counts whole seconds: a
# one-second window can end before the first read starts.
ROUTE_READ_SLEEP=4
VERIFY_SECONDS_VALUE=3
export RAD_RESOURCES_JSON ROUTE_READ_SLEEP
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 1 '[]')"
set_route_reads default-shop routes-admin \
    "$(route_object default-shop routes-admin 1 '[]')"
run_verify
assert_exit 0 "deadline"
assert_result '. == []'
assert_output "reported no verdict in time for: HTTPRoute default-shop/routes-admin, HTTPRoute default-shop/routes-front"
[[ "$(grep -c 'get httproutes.* routes-admin ' "${CALLS}")" == "1" ]] ||
    fail "deadline: expected one route read before the deadline
$(cat "${CALLS}")"
assert_no_call " routes-front -n default-shop "
grep -qE -- "routes-admin -n default-shop --request-timeout=[1-3]s( |$)" "${CALLS}" ||
    fail "deadline: a read must not outlast the time left
$(cat "${CALLS}")"

# A fractional retry delay still works.
reset_case
RETRY_DELAY_VALUE=0.1
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 1 '[]')" \
    "$(route_object default-shop routes-front 1 "[$(accepted_parent 1)]")"
run_verify
assert_exit 0 "fractional retry delay"
assert_output "accepted every route of application shop"

# A slow listing uses up the window: it isn't retried and no route is read.
reset_case
RAD_LIST_SLEEP=2
VERIFY_SECONDS_VALUE=1
export RAD_LIST_SLEEP
run_verify
assert_exit 0 "slow listing"
[[ "$(grep -c '^rad resource list' "${CALLS}")" == "1" ]] ||
    fail "slow listing: expected one listing
$(cat "${CALLS}")"
assert_no_call "get httproutes"

# A route resource that isn't listed yet keeps verify waiting, then warns.
reset_case
compile_template shop front admin
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 1 "[$(accepted_parent 1)]")"
run_verify
assert_exit 0 "declared route missing"
assert_output "reported no verdict in time for: routes resource 'admin'"

# Routes resources this model file does not deploy are not this deploy's.
reset_case
RAD_RESOURCES_JSON="[$(rad_route front default-shop routes-front),$(rad_route stale default-shop routes-stale)]"
export RAD_RESOURCES_JSON
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 1 "[$(accepted_parent 1)]")"
set_route_reads default-shop routes-stale \
    "$(route_object default-shop routes-stale 1 "[$(parent "${CONTOUR}" radius-system "[$(condition Accepted False 1 RuleMatchConflict)]")]")"
run_verify
assert_exit 0 "undeclared routes resource"
assert_no_call "routes-stale"

# A route name built from a parameter can't be matched to a resource, so it is
# skipped with a warning, and any other routes resource stays out of the check.
reset_case
compile_template shop "[parameters('route')]"
RAD_RESOURCES_JSON="[$(rad_route stale default-shop routes-stale)]"
export RAD_RESOURCES_JSON
set_route_reads default-shop routes-stale \
    "$(route_object default-shop routes-stale 1 "[$(parent "${CONTOUR}" radius-system "[$(condition Accepted False 1 RuleMatchConflict)]")]")"
run_verify
assert_exit 0 "expression route name"
assert_output "::warning::Could not verify 1 routes resources whose names come from parameters."
assert_no_call "routes-stale"

# The literal names are still checked, including one not listed yet.
reset_case
compile_template shop front "[parameters('route')]" admin
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 1 "[${rejected_parent}]")"
run_verify
assert_exit 3 "literal names beside an expression name"
assert_output "Could not verify 1 routes resources whose names come from parameters."
assert_output "reported no verdict in time for: routes resource 'admin'"

# A condition without observedGeneration can't be tied to this deploy.
reset_case
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 2 "[$(parent "${CONTOUR}" radius-system '[{"type":"Accepted","status":"False","reason":"RuleMatchConflict"}]')]")"
run_verify
assert_exit 0 "condition without a generation"
assert_output "reported no verdict in time for: HTTPRoute default-shop/routes-front"

# A renamed routes resource leaves the old one in Radius, and its older route
# holds the path. The hint says this model file doesn't deploy it, and says to
# delete it only if it was renamed or removed, since another model file of the
# same app may deploy it. The route is read in its own namespace even when the
# cluster-wide list is forbidden. The same app's route in another environment
# is not this app's, so it stays a "likely" conflict.
reset_case
RAD_RESOURCES_JSON="[$(rad_route front default-shop routes-front),$(rad_route web-route default-shop routes-web)]"
ALL_ROUTES_FAIL="true"
export RAD_RESOURCES_JSON ALL_ROUTES_FAIL
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 1 "[${rejected_parent}]" / 2026-12-16T00:00:00Z)"
set_route_reads default-shop routes-web \
    "$(route_object default-shop routes-web 1 "[$(accepted_parent 1)]" / 2026-12-15T00:00:00Z '{"radapp.io/application":"shop","radapp.io/environment":"prod"}')"
run_verify
assert_exit 3 "renamed routes resource"
assert_output "It conflicts with default-shop/routes-web (routes resource 'web-route'), which ${APP_FILE} does not deploy. If you renamed or removed that resource, delete it, for example by deploying with rad_commands 'resource delete Radius.Compute/routes web-route --yes', then deploy again. If another model file deploys it, keep it, and give one of the routes a hostname or a different path."
assert_result '.[0].message | contains("If another model file deploys it, keep it")'
assert_no_output "Ask the owner"
assert_no_output "likely conflicts"
assert_no_output "behind a condition or loop"

# A routes resource the model only references as existing is not deployed by
# it either, so it gets the same careful advice. So does each of two old
# routes on the same path.
reset_case
jq '.resources += [{type: "Radius.Compute/routes@2025-08-01-preview",
      existing: true, properties: {name: "web-route"}}]' "${COMPILED}" \
    >"${COMPILED}.next"
mv "${COMPILED}.next" "${COMPILED}"
RAD_RESOURCES_JSON="[$(rad_route front default-shop routes-front),$(rad_route web-route default-shop routes-web),$(rad_route old-route default-shop routes-old)]"
export RAD_RESOURCES_JSON
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 1 "[${rejected_parent}]" / 2026-12-16T00:00:00Z)"
set_route_reads default-shop routes-web \
    "$(route_object default-shop routes-web 1 "[$(accepted_parent 1)]" / 2026-12-15T00:00:00Z)"
set_route_reads default-shop routes-old \
    "$(route_object default-shop routes-old 1 "[$(accepted_parent 1)]" / 2026-12-14T00:00:00Z)"
ALL_ROUTES_FAIL="true"
export ALL_ROUTES_FAIL
run_verify
assert_exit 3 "existing and two old routes resources"
assert_output "which ${APP_FILE} does not deploy. Delete each one you renamed or removed, for example by deploying with rad_commands 'resource delete Radius.Compute/routes"
assert_output "--yes' or 'resource delete Radius.Compute/routes"
assert_output "Keep any that another model file deploys, and give one of the routes a hostname or a different path."
assert_output "(routes resource 'web-route')"
assert_output "(routes resource 'old-route')"

reset_case
RAD_RESOURCES_JSON="[$(rad_route front default-shop routes-front)]"
ALL_ROUTES_JSON="$(jq -nc \
    --argjson other "$(route_object default-shop routes-dev 1 "[$(accepted_parent 1)]" / 2026-12-15T00:00:00Z '{"radapp.io/application":"shop","radapp.io/environment":"dev"}')" \
    '{items: [$other]}')"
export RAD_RESOURCES_JSON ALL_ROUTES_JSON
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 1 "[${rejected_parent}]" / 2026-12-16T00:00:00Z)"
run_verify
assert_exit 3 "same app in another environment"
assert_output "It likely conflicts with default-shop/routes-dev (application 'shop', environment 'dev')"
assert_no_output "does not deploy"

# With a route name from a parameter, no resource can be called undeclared.
reset_case
compile_template shop front "[parameters('route')]"
RAD_RESOURCES_JSON="[$(rad_route front default-shop routes-front),$(rad_route web-route default-shop routes-web)]"
ALL_ROUTES_FAIL="true"
export RAD_RESOURCES_JSON ALL_ROUTES_FAIL
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 1 "[${rejected_parent}]" / 2026-12-16T00:00:00Z)"
set_route_reads default-shop routes-web \
    "$(route_object default-shop routes-web 1 "[$(accepted_parent 1)]" / 2026-12-15T00:00:00Z)"
run_verify
assert_exit 3 "undeclared hint needs every name"
assert_no_output "does not deploy"
assert_no_call "routes-web"

# A route behind a false condition, on the resource or on a module around it,
# may never deploy: it is checked when Radius has it, never waited for.
optional_template() {
    jq -nc '
      def route($name): {type: "Radius.Compute/routes@2025-08-01-preview",
        properties: {name: $name, properties: {kind: "HTTP"}}};
      {resources: ([
        {type: "Radius.Core/applications@2025-08-01-preview",
         properties: {name: "shop", properties: {}}},
        route("front"),
        (route("extra") + {condition: "[parameters(\u0027extra\u0027)]"}),
        {type: "Microsoft.Resources/deployments",
         condition: "[parameters(\u0027admin\u0027)]",
         properties: {template: {resources: [route("admin")]}}},
        (route("looped") + {copy: {name: "looped", count: 1}}),
        (route("off") + {condition: false}),
        (route("FRONT") + {condition: "[parameters(\u0027extra\u0027)]"})
      ] + ($ARGS.positional | map(route(.))))}' --args "$@" >"${COMPILED}"
}
reset_case
optional_template
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 1 "[$(accepted_parent 1)]")"
run_verify
assert_exit 0 "conditional routes not deployed"
assert_no_output "no verdict in time"
assert_output "accepted every route of application shop"
[[ "$(grep -c '^rad resource list' "${CALLS}")" == "1" ]] ||
    fail "conditional routes not deployed: expected no wait
$(cat "${CALLS}")"

reset_case
optional_template
RAD_RESOURCES_JSON="[$(rad_route front default-shop routes-front),$(rad_route admin default-shop routes-admin)]"
export RAD_RESOURCES_JSON
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 1 "[$(accepted_parent 1)]")"
set_route_reads default-shop routes-admin \
    "$(route_object default-shop routes-admin 1 "[${rejected_parent}]")"
run_verify
assert_exit 3 "conditional route that deployed"
assert_output "did not accept HTTPRoute default-shop/routes-admin"
assert_output "Its routes resource is behind a condition or loop in ${APP_FILE}, and Radius keeps it after a deploy stops creating it. If this deploy no longer creates it and no other model file deploys it, delete it, for example by deploying with rad_commands 'resource delete Radius.Compute/routes admin --yes', then deploy again."
assert_result '.[0].message | contains("behind a condition or loop")'
assert_no_output "does not deploy"

# A route in a loop, or behind a condition that is false as written, is
# verified like any conditional route and gets the same advice. A required
# route that shares a name with a conditional one, in another case, is
# required.
for name in looped off front; do
    reset_case
    optional_template
    if [[ "${name}" != "front" ]]; then
        RAD_RESOURCES_JSON="[$(rad_route front default-shop routes-front),$(rad_route "${name}" default-shop "routes-${name}")]"
        export RAD_RESOURCES_JSON
        set_route_reads default-shop routes-front \
            "$(route_object default-shop routes-front 1 "[$(accepted_parent 1)]")"
    fi
    set_route_reads default-shop "routes-${name}" \
        "$(route_object default-shop "routes-${name}" 1 "[${rejected_parent}]")"
    run_verify
    assert_exit 3 "conditional route ${name}"
    assert_output "did not accept HTTPRoute default-shop/routes-${name}"
    if [[ "${name}" == "front" ]]; then
        assert_no_output "behind a condition or loop"
    else
        assert_output "If this deploy no longer creates it and no other model file deploys it, delete it, for example by deploying with rad_commands 'resource delete Radius.Compute/routes ${name} --yes', then deploy again."
    fi
done

# With a route name from a parameter, that route may be the same resource, so
# the advice names no delete command.
reset_case
optional_template "[parameters('route')]"
RAD_RESOURCES_JSON="[$(rad_route front default-shop routes-front),$(rad_route admin default-shop routes-admin)]"
export RAD_RESOURCES_JSON
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 1 "[$(accepted_parent 1)]")"
set_route_reads default-shop routes-admin \
    "$(route_object default-shop routes-admin 1 "[${rejected_parent}]")"
run_verify
assert_exit 3 "conditional route beside a parameter name"
assert_output "If this deploy no longer creates it and no other model file deploys it, delete it, then deploy again."
assert_no_output "resource delete Radius.Compute/routes admin"

# A rejection that is not a conflict gets the listener advice, and no search
# for a conflicting route.
reset_case
ALL_ROUTES_JSON="$(jq -nc \
    --argjson older "$(route_object default-blog routes-blog 1 "[$(accepted_parent 1)]" / 2026-12-14T00:00:00Z)" \
    '{items: [$older]}')"
export ALL_ROUTES_JSON
set_route_reads default-shop routes-front \
    "$(route_object default-shop routes-front 1 "[$(parent "${CONTOUR}" radius-system "[$(condition Accepted False 1 NotAllowedByListeners "No listener allows this route")]")]")"
run_verify
assert_exit 3 "rejection that is not a conflict"
assert_output "Check the route and the Gateway's listeners."
assert_no_output "behind a condition or loop"
assert_no_output "likely conflicts"
assert_no_call " -A "

# Failures to reach a verdict warn and keep the deploy result.
reset_case
RAD_LIST_FAIL="true"
export RAD_LIST_FAIL
run_verify
assert_exit 0 "resource list failure"
assert_output "::warning::Could not verify routes: failed to list the routes of application shop: synthetic resource list failure"

reset_case
compile_template "[parameters('app')]" front
run_verify
assert_exit 4 "application name is an expression"
assert_output "::warning::Could not verify routes:"
assert_output "does not declare one application with a literal name"
assert_no_call "kubectl"

reset_case
GATEWAY_CLASS=""
export GATEWAY_CLASS
run_verify
assert_exit 4 "unreadable Gateway controller"
assert_output "could not read the controller of Gateway radius-system/radius"

reset_case
VERIFY_GATEWAY_VALUE=$'radius-system/radius\nEVIL=1'
run_verify
assert_exit 4 "malformed Gateway hand-off"
assert_output "is not a namespace/name pair"
[[ ! -s "${CALLS}" ]] || fail "malformed Gateway hand-off: expected no calls"

echo "routes verify tests passed"
