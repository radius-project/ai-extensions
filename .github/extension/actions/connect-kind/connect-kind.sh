#!/usr/bin/env bash

# Copies the kind cluster's kubeconfig that the runner kit mounted to
# RADIUS_TARGET_KUBECONFIG and checks that the runner can reach the cluster.
#
# The runner kit sets, in the runner's own environment:
#   RADIUS_KIND_KUBECONFIG        `kind get kubeconfig --internal` for the cluster
#   RADIUS_RUNNER_DOCKER_NETWORK  the Docker network the runner shares with kind
#
# The internal kubeconfig names the control-plane container, which the runner
# and the control plane's pods both resolve on that network. The default one
# names a host port, which neither can reach.

set -euo pipefail

fail() {
    echo "::error::$*" >&2
    exit 1
}

[[ -n "${RADIUS_TARGET_KUBECONFIG:-}" ]] ||
    fail "RADIUS_TARGET_KUBECONFIG is not set, so there is nowhere to write the kind kubeconfig."
[[ -n "${RADIUS_RUNNER_DOCKER_NETWORK:-}" ]] ||
    fail "This runner doesn't set RADIUS_RUNNER_DOCKER_NETWORK, so it isn't a runner that shares a Docker network with kind. Run the job on the Radius runner kit."
[[ -n "${RADIUS_KIND_KUBECONFIG:-}" && -f "${RADIUS_KIND_KUBECONFIG}" ]] ||
    fail "This runner doesn't have the kind kubeconfig at RADIUS_KIND_KUBECONFIG. Start the runner kit with the cluster's internal kubeconfig."

server="$(kubectl --kubeconfig "${RADIUS_KIND_KUBECONFIG}" config view --minify -o jsonpath='{.clusters[0].cluster.server}')"
host="${server#https://}"
host="${host%%[:/]*}"
case "${host}" in
    "" | localhost | 127.* | 0.0.0.0 | "["* | host.docker.internal)
        fail "The kind kubeconfig names ${server:-no server}, which isn't reachable from the control plane. Use the output of kind get kubeconfig --internal."
        ;;
esac

mkdir -p "$(dirname "${RADIUS_TARGET_KUBECONFIG}")"
(umask 077 && cp "${RADIUS_KIND_KUBECONFIG}" "${RADIUS_TARGET_KUBECONFIG}")
if ! kubectl --kubeconfig "${RADIUS_TARGET_KUBECONFIG}" version --request-timeout=10s >/dev/null; then
    fail "Could not reach the kind cluster at ${server} from this runner. Check that the runner and kind share the ${RADIUS_RUNNER_DOCKER_NETWORK} Docker network."
fi
echo "Connected to the kind cluster at ${server}."
