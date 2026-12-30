#!/usr/bin/env bash

# Writes the k3d registry settings that let the control plane's nodes pull a
# plugin cloud's image, and prints nothing. Writes no file when there is
# nothing to set.
#
#   cluster-registries.sh <file>
#
# Env: PLAIN_HTTP_REGISTRY, a local registry's host:port. GHCR_TOKEN, the job's
# own token, for a private image on ghcr.io. The file can hold that token, so
# only its owner can read it, and the caller deletes it.

set -euo pipefail

file="$1"
umask 077
rm -f "${file}"

if [[ -n "${PLAIN_HTTP_REGISTRY:-}" ]]; then
    if [[ ! "${PLAIN_HTTP_REGISTRY}" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?:[0-9]{2,5}$ ]]; then
        echo "::error::The plain HTTP registry must be a host and a port." >&2
        exit 1
    fi
    printf 'mirrors:\n  "%s":\n    endpoint:\n      - "http://%s"\n' \
        "${PLAIN_HTTP_REGISTRY}" "${PLAIN_HTTP_REGISTRY}" >>"${file}"
fi

if [[ -n "${GHCR_TOKEN:-}" ]]; then
    if [[ ! "${GHCR_TOKEN}" =~ ^[A-Za-z0-9._-]+$ ]]; then
        echo "::error::The ghcr.io token has a character that a token can't have." >&2
        exit 1
    fi
    printf 'configs:\n  "ghcr.io":\n    auth:\n      username: x-access-token\n      password: "%s"\n' \
        "${GHCR_TOKEN}" >>"${file}"
fi
