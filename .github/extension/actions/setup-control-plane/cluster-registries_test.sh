#!/bin/bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMP_DIR="$(mktemp -d)"
readonly SCRIPT_DIR TEMP_DIR
trap 'rm -rf "${TEMP_DIR}"' EXIT
FILE="${TEMP_DIR}/registries.yaml"

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

run() {
    env -u PLAIN_HTTP_REGISTRY -u GHCR_TOKEN "$@" bash "${SCRIPT_DIR}/cluster-registries.sh" "${FILE}" 2>&1
}

run >/dev/null
[[ ! -e "${FILE}" ]] || fail "wrote a file with nothing to set"

output="$(run PLAIN_HTTP_REGISTRY=registry:5000 GHCR_TOKEN=ghs_not-a-real.token)"
[[ -z "${output}" ]] || fail "printed: ${output}"
[[ "$(cat "${FILE}")" == 'mirrors:
  "registry:5000":
    endpoint:
      - "http://registry:5000"
configs:
  "ghcr.io":
    auth:
      username: x-access-token
      password: "ghs_not-a-real.token"' ]] || fail "wrong settings: $(cat "${FILE}")"
[[ "$(ls -l "${FILE}")" == -rw-------* ]] || fail "others can read the token"

run 'PLAIN_HTTP_REGISTRY=registry:5000"' >/dev/null && fail "took a bad registry"
output="$(run $'GHCR_TOKEN=secret"\nx: y')" && fail "took a bad token"
[[ "${output}" != *secret* ]] || fail "printed the token"

echo "PASS: cluster-registries"
