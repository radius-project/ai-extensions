#!/bin/bash

# Tests connect-kind.sh with a stub kubectl.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT="${SCRIPT_DIR}/connect-kind.sh"
TEMP_DIR="$(mktemp -d)"
readonly TEMP_DIR
trap 'rm -rf "${TEMP_DIR}"' EXIT

mkdir -p "${TEMP_DIR}/bin"
cat >"${TEMP_DIR}/bin/kubectl" <<'STUB'
#!/bin/bash
set -euo pipefail
printf '%s\n' "$*" >>"${KUBECTL_LOG}"
case "$*" in
    *"config view"*) cat "${KUBECTL_SERVER_FILE}" ;;
    *version*) [[ "${KUBECTL_UNREACHABLE:-}" != 1 ]] ;;
    *) exit 1 ;;
esac
STUB
chmod +x "${TEMP_DIR}/bin/kubectl"

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

reset() {
    rm -rf "${TEMP_DIR}/work"
    mkdir -p "${TEMP_DIR}/work"
    printf 'apiVersion: v1\n' >"${TEMP_DIR}/kind.kubeconfig"
    printf '%s' "${1-https://gcp-demo-control-plane:6443}" >"${TEMP_DIR}/server"
    : >"${TEMP_DIR}/kubectl.log"
}

run() {
    PATH="${TEMP_DIR}/bin:${PATH}" \
        KUBECTL_LOG="${TEMP_DIR}/kubectl.log" KUBECTL_SERVER_FILE="${TEMP_DIR}/server" \
        RADIUS_TARGET_KUBECONFIG="${TEMP_DIR}/work/.radius-target-kubeconfig" \
        bash "${SCRIPT}"
}

test_writes_the_target_kubeconfig() {
    reset
    RADIUS_RUNNER_DOCKER_NETWORK=kind RADIUS_KIND_KUBECONFIG="${TEMP_DIR}/kind.kubeconfig" run >/dev/null
    cmp -s "${TEMP_DIR}/kind.kubeconfig" "${TEMP_DIR}/work/.radius-target-kubeconfig" || fail "kubeconfig not copied"
    [[ "$(stat -c %a "${TEMP_DIR}/work/.radius-target-kubeconfig" 2>/dev/null || stat -f %Lp "${TEMP_DIR}/work/.radius-target-kubeconfig")" == 600 ]] ||
        fail "the kubeconfig must be readable only by the runner"
    grep -q "version --request-timeout=10s" "${TEMP_DIR}/kubectl.log" || fail "the cluster was not checked"
}

test_refuses_a_kubeconfig_that_names_the_host() {
    local server
    for server in https://127.0.0.1:58673 https://localhost:6443 https://0.0.0.0:6443 https://host.docker.internal:6443 "https://[::1]:6443" ""; do
        reset "${server}"
        if RADIUS_RUNNER_DOCKER_NETWORK=kind RADIUS_KIND_KUBECONFIG="${TEMP_DIR}/kind.kubeconfig" run >/dev/null 2>&1; then
            fail "accepted ${server:-an empty server}"
        fi
        [[ ! -e "${TEMP_DIR}/work/.radius-target-kubeconfig" ]] || fail "wrote a kubeconfig for ${server}"
    done
}

test_fails_off_the_runner_kit() {
    reset
    RADIUS_KIND_KUBECONFIG="${TEMP_DIR}/kind.kubeconfig" run >/dev/null 2>&1 && fail "ran without a Docker network"
    RADIUS_RUNNER_DOCKER_NETWORK=kind run >/dev/null 2>&1 && fail "ran without a kubeconfig"
    RADIUS_RUNNER_DOCKER_NETWORK=kind RADIUS_KIND_KUBECONFIG="${TEMP_DIR}/missing" run >/dev/null 2>&1 &&
        fail "ran with a missing kubeconfig"
    [[ ! -s "${TEMP_DIR}/kubectl.log" ]] || fail "called kubectl off the runner kit"
}

test_fails_when_the_cluster_is_unreachable() {
    reset
    if KUBECTL_UNREACHABLE=1 RADIUS_RUNNER_DOCKER_NETWORK=kind RADIUS_KIND_KUBECONFIG="${TEMP_DIR}/kind.kubeconfig" run >/dev/null 2>&1; then
        fail "passed with an unreachable cluster"
    fi
}

test_writes_the_target_kubeconfig
test_refuses_a_kubeconfig_that_names_the_host
test_fails_off_the_runner_kit
test_fails_when_the_cluster_is_unreachable
echo "PASS: connect-kind"
