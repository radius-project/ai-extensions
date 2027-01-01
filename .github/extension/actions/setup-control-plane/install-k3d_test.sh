#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
TEST_ROOT="$(mktemp -d)"
readonly TEST_ROOT
trap 'rm -rf -- "${TEST_ROOT}"' EXIT

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

mkdir -p "${TEST_ROOT}/bin" "${TEST_ROOT}/tmp"
export PATH="${TEST_ROOT}/bin:${PATH}"
export TMPDIR="${TEST_ROOT}/tmp"
export CURL_LOG="${TEST_ROOT}/curl.log"
export INSTALL_LOG="${TEST_ROOT}/install.log"
export INSTALLER_FIXTURE="${TEST_ROOT}/installer.sh"
export K3D_VERSION=v5.9.0
export LC_ALL=C
cat >"${INSTALLER_FIXTURE}" <<'BASH'
#!/usr/bin/env bash
set -euo pipefail
printf 'verified %s\n' "${TAG}" >>"${INSTALL_LOG}"
exit "${INSTALLER_STATUS}"
BASH
cat >"${TEST_ROOT}/bin/curl" <<'BASH'
#!/usr/bin/env bash
set -euo pipefail
[[ " $* " == *" -fsSL "* && "${@: -3:1}" == "https://raw.githubusercontent.com/k3d-io/k3d/${K3D_VERSION}/install.sh" && "${@: -2:1}" == -o ]]
destination="${@: -1}"
mapfile -t calls <"${CURL_LOG}"
read -r -a downloads <<<"${DOWNLOADS}"
result="${downloads[${#calls[@]}]:-unexpected}"
echo "${result}" >>"${CURL_LOG}"
case "${result}" in
    verified) cp "${INSTALLER_FIXTURE}" "${destination}" ;;
    bad) printf '%s\n' 'echo unverified >>"${INSTALL_LOG}"' >"${destination}" ;;
    unavailable) echo 'curl: (22) The requested URL returned error: 503' >&2; exit 22 ;;
    *) echo "Unexpected download" >&2; exit 1 ;;
esac
BASH
cat >"${TEST_ROOT}/bin/sleep" <<'BASH'
#!/usr/bin/env bash
exit 0
BASH
chmod +x "${TEST_ROOT}/bin/curl" "${TEST_ROOT}/bin/sleep"
K3D_INSTALL_SHA256="$(sha256sum "${INSTALLER_FIXTURE}" | cut -d ' ' -f 1)"
export K3D_INSTALL_SHA256

run_install() {
    local downloads="$1" expected_status="$2" installer_status="${3:-0}" status=0
    : >"${CURL_LOG}"
    : >"${INSTALL_LOG}"
    output="$(DOWNLOADS="${downloads}" INSTALLER_STATUS="${installer_status}" \
        bash "${SCRIPT_DIR}/install-k3d.sh" 2>&1)" || status=$?
    [[ "${status}" == "${expected_status}" ]] || fail "got exit ${status}, wanted ${expected_status}: ${output}"
    [[ "$(paste -sd ' ' "${CURL_LOG}")" == "${downloads}" ]] || fail "wrong download sequence: ${output}"
    [[ -z "$(find "${TMPDIR}" -mindepth 1 -print -quit)" ]] || fail "installer file was not removed"
}

run_install "verified" 0
[[ "$(cat "${INSTALL_LOG}")" == "verified ${K3D_VERSION}" ]] || fail "verified installer did not receive the pin"

run_install "unavailable bad verified" 0
[[ "${output}" == *"error: 503"* && "${output}" == *"did NOT match"* ]] || fail "retry lost the original errors"
[[ "$(cat "${INSTALL_LOG}")" == "verified ${K3D_VERSION}" ]] || fail "retry ran an unverified installer"

for result in bad unavailable; do
    run_install "${result} ${result} ${result}" 1
    [[ ! -s "${INSTALL_LOG}" && "${output}" == *"after 3 attempts"* ]] ||
        fail "persistent ${result} was not reported or reached installation"
done

run_install "verified" 42 42
[[ "$(cat "${INSTALL_LOG}")" == "verified ${K3D_VERSION}" ]] || fail "installer failure did not propagate"

(
    unset K3D_VERSION
    run_install "" 1
    [[ "${output}" == *"Set the pinned k3d version"* ]] || fail "missing version was not reported"
)
(
    unset K3D_INSTALL_SHA256
    run_install "" 1
    [[ "${output}" == *"Set the pinned k3d installer checksum"* ]] || fail "missing checksum was not reported"
)

echo "k3d installer tests passed"
