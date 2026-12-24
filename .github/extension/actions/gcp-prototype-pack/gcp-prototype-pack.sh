#!/usr/bin/env bash

# See action.yml. Reads the registry names install-prototype.sh exported.

set -euo pipefail

fail() {
    echo "::error::$*" >&2
    exit 1
}

for variable in RADIUS_CLUSTER_REGISTRY_CLIENT RADIUS_CLUSTER_REGISTRY_IN_CLUSTER; do
    [[ -n "${!variable:-}" ]] || fail "${variable} is not set. The GCP recipes need a prototype control plane."
done
[[ -f "${PROTOTYPE_SOURCE}/hack/bicep-types-gcp/generated/index.json" ]] ||
    fail "The prototype Radius source has no GCP Bicep types."
readonly PACK="recipe-packs/gcp-kubernetes/gcp-kubernetes.bicep"
[[ -f "${CONTRIB_SOURCE}/${PACK}" ]] || fail "resource-types-contrib has no ${PACK} at this commit."
readonly QUEUES_TYPE="${CONTRIB_SOURCE}/Messaging/queues/queues.yaml"
[[ -f "${QUEUES_TYPE}" ]] || fail "resource-types-contrib has no Messaging/queues/queues.yaml at this commit."

# rad downloads Bicep on first use. Its binary is bicep or rad-bicep,
# depending on the Radius version.
rad bicep download >/dev/null
bicep="${HOME}/.rad/bin/bicep"
[[ -x "${bicep}" ]] || bicep="${HOME}/.rad/bin/rad-bicep"
[[ -x "${bicep}" ]] || fail "rad didn't download Bicep."

extension="${RUNNER_TEMP}/gcp.tgz"
"${bicep}" publish-extension "${PROTOTYPE_SOURCE}/hack/bicep-types-gcp/generated/index.json" \
    --target "${extension}" --force
# The app's bicepconfig.json maps gcp to ./gcp.tgz next to it, and the pack
# goes next to the app too, so Bicep resolves the same extensions for both.
app_dir="$(cd "$(dirname "${APP_FILE}")" && pwd)"
cp "${extension}" "${app_dir}/gcp.tgz"
# No Radius release has Radius.Messaging/queues, so the app's bicepconfig.json
# maps it to ./queues.tgz next to it too.
rad bicep publish-extension --from-file "${QUEUES_TYPE}" --target "${app_dir}/queues.tgz"

pack_file="${app_dir}/radius-recipe-pack.bicep"
(
    cd "${CONTRIB_SOURCE}"
    GCP_BICEP_EXTENSION="${extension}" bash .github/scripts/update-bicepconfig.sh
    RECIPE_REGISTRY_HOST="${RADIUS_CLUSTER_REGISTRY_CLIENT}" \
        RECIPE_REGISTRY_CLUSTER_HOST="${RADIUS_CLUSTER_REGISTRY_IN_CLUSTER}" \
        bash .github/scripts/prepare-local-recipe-pack.sh "${PACK}" "${pack_file}"
)
{
    printf 'pack-file=%s\n' "${pack_file}"
    printf 'object-storage-type-file=%s\n' "${CONTRIB_SOURCE}/Storage/objectStorage/objectStorage.yaml"
    printf 'queues-type-file=%s\n' "${QUEUES_TYPE}"
} >>"${GITHUB_OUTPUT}"
echo "Published the gcp-kubernetes recipes to ${RADIUS_CLUSTER_REGISTRY_IN_CLUSTER}."
