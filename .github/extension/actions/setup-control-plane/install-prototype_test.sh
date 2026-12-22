#!/bin/bash

# Tests install-prototype.sh with stub go, docker, and rad commands.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT="${SCRIPT_DIR}/install-prototype.sh"
TEMP_DIR="$(mktemp -d)"
readonly TEMP_DIR
trap 'rm -rf "${TEMP_DIR}"' EXIT
readonly COMMIT="4fb3b864d9e4e48c2cf9110765251801d5cac78d"

mkdir -p "${TEMP_DIR}/bin" "${TEMP_DIR}/source" "${TEMP_DIR}/home"
touch "${TEMP_DIR}/source/go.mod"
for tool in go docker; do
    cat >"${TEMP_DIR}/bin/${tool}" <<STUB
#!/bin/bash
printf '${tool} %s\n' "\$*" >>"${TEMP_DIR}/calls.log"
if [[ "${tool}" == go ]]; then
    while [[ \$# -gt 0 ]]; do
        if [[ "\$1" == -o ]]; then printf '#!/bin/bash\necho rad-stub\n' >"\$2"; chmod +x "\$2"; fi
        shift
    done
fi
STUB
    chmod +x "${TEMP_DIR}/bin/${tool}"
done

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

reset() {
    : >"${TEMP_DIR}/calls.log"
    : >"${TEMP_DIR}/env"
    : >"${TEMP_DIR}/path"
}

run() {
    PATH="${TEMP_DIR}/bin:${PATH}" HOME="${TEMP_DIR}/home" \
        GITHUB_ENV="${TEMP_DIR}/env" GITHUB_PATH="${TEMP_DIR}/path" \
        bash "${SCRIPT}" "$@"
}

prototype() {
    jq -cn --arg registry "$1" --arg tag "$2" --arg commit "$3" \
        '{registry: $registry, tag: $tag, radiusCommit: $commit}'
}

test_check_exports_the_pins_for_a_hosted_runner() {
    reset
    RADIUS_PROTOTYPE="$(prototype ghcr.io/contoso/radius-gcp-demo gcp-dev "${COMMIT}")" run check
    grep -qx 'RADIUS_PROTOTYPE_REGISTRY=ghcr.io/contoso/radius-gcp-demo' "${TEMP_DIR}/env" || fail "registry not exported"
    grep -qx 'RADIUS_PROTOTYPE_TAG=gcp-dev' "${TEMP_DIR}/env" || fail "tag not exported"
    grep -qx "RADIUS_PROTOTYPE_COMMIT=${COMMIT}" "${TEMP_DIR}/env" || fail "commit not exported"
    grep -qx 'RADIUS_CLUSTER_REGISTRY=k3d-radius-registry:5050' "${TEMP_DIR}/env" || fail "cluster registry not exported"
    grep -qx 'RADIUS_CLUSTER_REGISTRY_IN_CLUSTER=k3d-radius-registry:5000' "${TEMP_DIR}/env" || fail "in-cluster registry not exported"
    grep -qx 'RADIUS_CLUSTER_REGISTRY_CLIENT=localhost:5050' "${TEMP_DIR}/env" || fail "a hosted runner pushes through the published port"
}

test_check_names_the_registry_for_a_runner_on_a_docker_network() {
    reset
    RADIUS_RUNNER_DOCKER_NETWORK=kind \
        RADIUS_PROTOTYPE="$(prototype localhost:5011/radius gcp-dev "${COMMIT}")" run check
    grep -qx 'RADIUS_CLUSTER_REGISTRY_CLIENT=k3d-radius-registry:5000' "${TEMP_DIR}/env" ||
        fail "a containerized runner must reach the registry by name"
}

test_check_refuses_malformed_pins() {
    local value
    for value in \
        "" "not json" '[]' '{}' \
        "$(prototype docker.io/contoso/x gcp-dev "${COMMIT}")" \
        "$(prototype ghcr.io/Contoso/x gcp-dev "${COMMIT}")" \
        "$(prototype 'ghcr.io/contoso/x;rm' gcp-dev "${COMMIT}")" \
        "$(prototype ghcr.io/contoso/x '' "${COMMIT}")" \
        "$(prototype ghcr.io/contoso/x 'tag with space' "${COMMIT}")" \
        "$(prototype ghcr.io/contoso/x gcp-dev 4fb3b864d)" \
        "$(prototype ghcr.io/contoso/x gcp-dev "${COMMIT}0")"; do
        reset
        if RADIUS_PROTOTYPE="${value}" run check >/dev/null 2>&1; then
            fail "accepted '${value}'"
        fi
        [[ ! -s "${TEMP_DIR}/env" ]] || fail "exported pins for '${value}'"
    done
}

test_check_refuses_a_fake_flag_that_is_not_a_boolean() {
    reset
    if RADIUS_GCP_FAKE=yes RADIUS_PROTOTYPE="$(prototype ghcr.io/contoso/x gcp-dev "${COMMIT}")" run check >/dev/null 2>&1; then
        fail "accepted RADIUS_GCP_FAKE=yes"
    fi
}

test_install_builds_rad_and_copies_the_images() {
    reset
    RADIUS_PROTOTYPE_REGISTRY=ghcr.io/contoso/x RADIUS_PROTOTYPE_TAG=gcp-dev RADIUS_PROTOTYPE_COMMIT="${COMMIT}" \
        run install "${TEMP_DIR}/source" >/dev/null
    grep -q "^go build -o ${TEMP_DIR}/home/.local/bin/rad ./cmd/rad$" "${TEMP_DIR}/calls.log" || fail "rad was not built"
    grep -qx "${TEMP_DIR}/home/.local/bin" "${TEMP_DIR}/path" || fail "rad is not on PATH"
    for image in ucpd applications-rp dynamic-rp controller pre-upgrade bicep deployment-engine; do
        grep -qx "docker push --quiet localhost:5050/radius/${image}:gcp-dev" "${TEMP_DIR}/calls.log" ||
            fail "${image} was not copied"
    done
    ! grep -q gcp-fake "${TEMP_DIR}/calls.log" || fail "the fake was copied without RADIUS_GCP_FAKE"
    grep -qx "RADIUS_INSTALL_COMMIT=${COMMIT}" "${TEMP_DIR}/env" || fail "the catalog commit was not exported"
}

test_install_copies_the_fake_when_asked() {
    reset
    RADIUS_GCP_FAKE=true RADIUS_PROTOTYPE_REGISTRY=ghcr.io/contoso/x RADIUS_PROTOTYPE_TAG=gcp-dev \
        RADIUS_PROTOTYPE_COMMIT="${COMMIT}" run install "${TEMP_DIR}/source" >/dev/null
    grep -qx 'docker push --quiet localhost:5050/radius/gcp-fake:gcp-dev' "${TEMP_DIR}/calls.log" || fail "the fake was not copied"
}

test_install_fails_without_the_source() {
    reset
    if run install "${TEMP_DIR}/missing" >/dev/null 2>&1; then
        fail "installed without a checkout"
    fi
    [[ ! -s "${TEMP_DIR}/calls.log" ]] || fail "ran commands without a checkout"
}

test_refuses_an_unknown_mode() {
    local status=0
    run nope >/dev/null 2>&1 || status=$?
    [[ "${status}" == 2 ]] || fail "an unknown mode must exit 2, got ${status}"
}

test_check_exports_the_pins_for_a_hosted_runner
test_check_names_the_registry_for_a_runner_on_a_docker_network
test_check_refuses_malformed_pins
test_check_refuses_a_fake_flag_that_is_not_a_boolean
test_install_builds_rad_and_copies_the_images
test_install_copies_the_fake_when_asked
test_install_fails_without_the_source
test_refuses_an_unknown_mode
echo "PASS: install-prototype"
