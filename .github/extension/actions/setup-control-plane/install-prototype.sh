#!/usr/bin/env bash

# Installs a prototype Radius build instead of a release: the rad CLI is built
# from the pinned Radius commit, and the control-plane images are copied from
# the prototype registry into the k3d registry the cluster pulls from, so the
# chart needs no pull secret. Only the GCP templates set a prototype.
#
# The k3d registry is published on host port 5050, because macOS keeps 5000
# for AirPlay. The Docker daemon pushes images through that port. Clients
# that run in the runner, such as `rad bicep publish`, use it too on a hosted
# runner, but a runner in a container on a Docker network reaches the registry
# by name. Pods always reach it by name, on its own port.
#
#   install-prototype.sh check     validate RADIUS_PROTOTYPE and export its pins
#   install-prototype.sh install   build rad and copy the images

set -euo pipefail

readonly HOST_PORT=5050
readonly LOCAL_REGISTRY="localhost:${HOST_PORT}"
readonly IMAGES=(ucpd applications-rp dynamic-rp controller pre-upgrade bicep deployment-engine)

fail() {
    echo "::error::$*" >&2
    exit 1
}

check() {
    local client
    jq -se '
        length == 1 and (.[0] |
        type == "object" and
        (.registry | type == "string" and test("^(ghcr\\.io|localhost:[0-9]{2,5})/[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*\\z")) and
        (.tag | type == "string" and test("^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}\\z")) and
        (.radiusCommit | type == "string" and test("^[0-9a-f]{40}\\z")))
    ' <<<"${RADIUS_PROTOTYPE}" >/dev/null ||
        fail "RADIUS_GCP_PROTOTYPE must be a JSON object with a ghcr.io or localhost registry, an image tag, and a 40-character radiusCommit."
    if [[ "${RADIUS_GCP_FAKE:-false}" != "true" && "${RADIUS_GCP_FAKE:-false}" != "false" ]]; then
        fail "RADIUS_GCP_FAKE must be true or false."
    fi
    if [[ -n "${RADIUS_RUNNER_DOCKER_NETWORK:-}" ]]; then
        client="k3d-radius-registry:5000"
    else
        client="${LOCAL_REGISTRY}"
    fi
    {
        printf 'RADIUS_CLUSTER_REGISTRY=k3d-radius-registry:%s\n' "${HOST_PORT}"
        printf 'RADIUS_CLUSTER_REGISTRY_IN_CLUSTER=k3d-radius-registry:5000\n'
        printf 'RADIUS_CLUSTER_REGISTRY_CLIENT=%s\n' "${client}"
        printf 'RADIUS_PROTOTYPE_REGISTRY=%s\n' "$(jq -r .registry <<<"${RADIUS_PROTOTYPE}")"
        printf 'RADIUS_PROTOTYPE_TAG=%s\n' "$(jq -r .tag <<<"${RADIUS_PROTOTYPE}")"
        printf 'RADIUS_PROTOTYPE_COMMIT=%s\n' "$(jq -r .radiusCommit <<<"${RADIUS_PROTOTYPE}")"
    } >>"${GITHUB_ENV}"
}

install() {
    local source="$1" bin image
    [[ -f "${source}/go.mod" ]] || fail "The Radius prototype checkout is missing at ${source}."

    bin="${HOME}/.local/bin"
    mkdir -p "${bin}"
    (cd "${source}" && CGO_ENABLED=0 go build -o "${bin}/rad" ./cmd/rad)
    echo "${bin}" >>"${GITHUB_PATH}"
    "${bin}/rad" version

    images=("${IMAGES[@]}")
    if [[ "${RADIUS_GCP_FAKE:-false}" == "true" ]]; then
        images+=(gcp-fake)
    fi
    for image in "${images[@]}"; do
        docker pull --quiet "${RADIUS_PROTOTYPE_REGISTRY}/${image}:${RADIUS_PROTOTYPE_TAG}"
        docker tag "${RADIUS_PROTOTYPE_REGISTRY}/${image}:${RADIUS_PROTOTYPE_TAG}" \
            "${LOCAL_REGISTRY}/radius/${image}:${RADIUS_PROTOTYPE_TAG}"
        docker push --quiet "${LOCAL_REGISTRY}/radius/${image}:${RADIUS_PROTOTYPE_TAG}"
    done

    # load-contrib-catalog reads the catalog at the commit the CLI came from.
    printf 'RADIUS_INSTALL_COMMIT=%s\n' "${RADIUS_PROTOTYPE_COMMIT}" >>"${GITHUB_ENV}"
}

case "${1:-}" in
    check) check ;;
    install) install "${2:?usage: install-prototype.sh install <radius checkout>}" ;;
    *)
        echo "usage: install-prototype.sh check | install <radius checkout>" >&2
        exit 2
        ;;
esac
