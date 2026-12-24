#!/bin/bash

# Tests gcp-prototype-pack.sh with stub rad, Bicep, and contrib scripts.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT="${SCRIPT_DIR}/gcp-prototype-pack.sh"
TEMP_DIR="$(mktemp -d)"
readonly TEMP_DIR
trap 'rm -rf "${TEMP_DIR}"' EXIT

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

reset() {
    rm -rf "${TEMP_DIR:?}"/*
    mkdir -p "${TEMP_DIR}"/{bin,home/.rad/bin,tmp,app/.radius,radius/hack/bicep-types-gcp/generated}
    mkdir -p "${TEMP_DIR}"/contrib/{.github/scripts,recipe-packs/gcp-kubernetes,Storage/objectStorage,Messaging/queues}
    echo queues >"${TEMP_DIR}/contrib/Messaging/queues/queues.yaml"
    echo '{}' >"${TEMP_DIR}/radius/hack/bicep-types-gcp/generated/index.json"
    echo pack >"${TEMP_DIR}/contrib/recipe-packs/gcp-kubernetes/gcp-kubernetes.bicep"
    : >"${TEMP_DIR}/calls" "${TEMP_DIR}/output"
    cat >"${TEMP_DIR}/bin/rad" <<STUB
#!/bin/bash
printf 'rad %s\n' "\$*" >>"${TEMP_DIR}/calls"
STUB
    cat >"${TEMP_DIR}/home/.rad/bin/${1:-bicep}" <<STUB
#!/bin/bash
printf 'bicep %s\n' "\$*" >>"${TEMP_DIR}/calls"
while [[ \$# -gt 0 ]]; do [[ "\$1" == --target ]] && echo tgz >"\$2"; shift; done
STUB
    cat >"${TEMP_DIR}/contrib/.github/scripts/update-bicepconfig.sh" <<STUB
printf 'update-bicepconfig %s %s\n' "\${GCP_BICEP_EXTENSION}" "\${PWD}" >>"${TEMP_DIR}/calls"
STUB
    cat >"${TEMP_DIR}/contrib/.github/scripts/prepare-local-recipe-pack.sh" <<STUB
printf 'prepare %s %s %s %s\n' "\${RECIPE_REGISTRY_HOST}" "\${RECIPE_REGISTRY_CLUSTER_HOST}" "\$1" "\$2" >>"${TEMP_DIR}/calls"
STUB
    chmod +x "${TEMP_DIR}/bin/rad" "${TEMP_DIR}/home/.rad/bin/${1:-bicep}"
}

run() {
    (
        cd "${TEMP_DIR}/app"
        PATH="${TEMP_DIR}/bin:${PATH}" HOME="${TEMP_DIR}/home" RUNNER_TEMP="${TEMP_DIR}/tmp" \
            GITHUB_OUTPUT="${TEMP_DIR}/output" APP_FILE=.radius/app.bicep \
            CONTRIB_SOURCE="${TEMP_DIR}/contrib" PROTOTYPE_SOURCE="${TEMP_DIR}/radius" \
            "$@" bash "${SCRIPT}"
    )
}

test_publishes_the_recipes_and_the_extension() {
    reset
    run env RADIUS_CLUSTER_REGISTRY_CLIENT=k3d-radius-registry:5000 RADIUS_CLUSTER_REGISTRY_IN_CLUSTER=k3d-radius-registry:5000 >/dev/null
    grep -qx "bicep publish-extension ${TEMP_DIR}/radius/hack/bicep-types-gcp/generated/index.json --target ${TEMP_DIR}/tmp/gcp.tgz --force" "${TEMP_DIR}/calls" ||
        fail "the extension was not packaged from the prototype types"
    [[ -f "${TEMP_DIR}/app/.radius/gcp.tgz" ]] || fail "gcp.tgz was not put next to the app"
    grep -qx "update-bicepconfig ${TEMP_DIR}/tmp/gcp.tgz ${TEMP_DIR}/contrib" "${TEMP_DIR}/calls" || fail "contrib bicepconfig not updated"
    grep -qx "prepare k3d-radius-registry:5000 k3d-radius-registry:5000 recipe-packs/gcp-kubernetes/gcp-kubernetes.bicep ${TEMP_DIR}/app/.radius/radius-recipe-pack.bicep" "${TEMP_DIR}/calls" ||
        fail "recipes not published to the cluster registry"
    grep -qx "pack-file=${TEMP_DIR}/app/.radius/radius-recipe-pack.bicep" "${TEMP_DIR}/output" || fail "pack-file output missing"
    grep -qx "object-storage-type-file=${TEMP_DIR}/contrib/Storage/objectStorage/objectStorage.yaml" "${TEMP_DIR}/output" ||
        fail "object storage type output missing"
    grep -qx "rad bicep publish-extension --from-file ${TEMP_DIR}/contrib/Messaging/queues/queues.yaml --target ${TEMP_DIR}/app/.radius/queues.tgz" "${TEMP_DIR}/calls" ||
        fail "the queues extension was not put next to the app"
    grep -qx "queues-type-file=${TEMP_DIR}/contrib/Messaging/queues/queues.yaml" "${TEMP_DIR}/output" ||
        fail "queues type output missing"
}

test_uses_rad_bicep_on_older_radius() {
    reset rad-bicep
    run env RADIUS_CLUSTER_REGISTRY_CLIENT=localhost:5050 RADIUS_CLUSTER_REGISTRY_IN_CLUSTER=k3d-radius-registry:5000 >/dev/null
    grep -q '^bicep publish-extension' "${TEMP_DIR}/calls" || fail "rad-bicep was not used"
}

test_needs_a_prototype_control_plane() {
    reset
    run env RADIUS_CLUSTER_REGISTRY_IN_CLUSTER=k3d-radius-registry:5000 >/dev/null 2>&1 && fail "ran without a client registry"
    [[ ! -s "${TEMP_DIR}/calls" ]] || fail "ran commands without a prototype"
}

test_needs_the_pack_at_the_commit() {
    reset
    rm "${TEMP_DIR}/contrib/recipe-packs/gcp-kubernetes/gcp-kubernetes.bicep"
    run env RADIUS_CLUSTER_REGISTRY_CLIENT=localhost:5050 RADIUS_CLUSTER_REGISTRY_IN_CLUSTER=k3d-radius-registry:5000 >/dev/null 2>&1 &&
        fail "ran without the pack"
    [[ ! -s "${TEMP_DIR}/calls" ]] || fail "ran commands without the pack"
}

test_needs_the_queues_type_at_the_commit() {
    reset
    rm "${TEMP_DIR}/contrib/Messaging/queues/queues.yaml"
    run env RADIUS_CLUSTER_REGISTRY_CLIENT=localhost:5050 RADIUS_CLUSTER_REGISTRY_IN_CLUSTER=k3d-radius-registry:5000 >/dev/null 2>&1 &&
        fail "ran without the queues type"
    [[ ! -s "${TEMP_DIR}/calls" ]] || fail "ran commands without the queues type"
}

test_publishes_the_recipes_and_the_extension
test_uses_rad_bicep_on_older_radius
test_needs_a_prototype_control_plane
test_needs_the_pack_at_the_commit
test_needs_the_queues_type_at_the_commit
echo "PASS: gcp-prototype-pack"
