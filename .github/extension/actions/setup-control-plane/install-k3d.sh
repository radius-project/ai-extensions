#!/usr/bin/env bash

# Download and verify the pinned k3d installer before running it.
set -euo pipefail

: "${K3D_VERSION:?Set the pinned k3d version}"
: "${K3D_INSTALL_SHA256:?Set the pinned k3d installer checksum}"

installer="$(mktemp)"
readonly installer
trap 'rm -f -- "${installer}"' EXIT
readonly url="https://raw.githubusercontent.com/k3d-io/k3d/${K3D_VERSION}/install.sh"
readonly max_attempts=3

for ((attempt = 1; attempt <= max_attempts; attempt++)); do
    if curl --proto '=https' --tlsv1.2 -fsSL --max-time 30 "${url}" -o "${installer}" &&
        printf '%s  %s\n' "${K3D_INSTALL_SHA256}" "${installer}" | sha256sum -c -; then
        TAG="${K3D_VERSION}" bash "${installer}"
        exit 0
    fi

    if ((attempt < max_attempts)); then
        echo "k3d installer download or checksum check failed (attempt ${attempt}/${max_attempts}). Retrying." >&2
        sleep "${attempt}"
    fi
done

echo "::error::Could not download and verify the pinned k3d installer after ${max_attempts} attempts." >&2
exit 1
