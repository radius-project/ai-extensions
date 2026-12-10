#!/bin/bash

# Tests the AWS provider recipe-pack setup by extracting and executing the
# workflow's real run block with deterministic rad, curl, and contrib-catalog
# stubs. The pack it downloads is the pinned aws-eks pack snapshot. The values
# the step writes into Bicep are checked earlier by "Check AWS deployment
# inputs", so this also holds that step to the same values and runs its real
# script against the values the step must never receive.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
readonly REPO_ROOT
readonly WORKFLOW_FILE="${SCRIPT_DIR}/run-rad-commands-aws.yml"
readonly PACK_FIXTURE="${REPO_ROOT}/packages/core/src/modeling/testdata/aws-eks.bicep"

TEST_ROOT="$(mktemp -d)"
readonly TEST_ROOT
trap 'rm -rf "${TEST_ROOT}"' EXIT

readonly BODY_SCRIPT="${TEST_ROOT}/provider-setup.sh"
readonly STUB_BIN="${TEST_ROOT}/bin"
readonly CATALOG_HELPER="${TEST_ROOT}/contrib-catalog.sh"
readonly CALLS="${TEST_ROOT}/calls.log"
readonly OUTPUT="${TEST_ROOT}/output.log"
readonly PACK_REF="0123456789abcdef0123456789abcdef01234567"
readonly PACK_URL="https://raw.githubusercontent.com/radius-project/resource-types-contrib/${PACK_REF}/recipe-packs/aws-eks/aws-eks.bicep"
readonly BOUNDARY_ARN="arn:aws:iam::123456789012:policy/radius/apps/4242/dev/radius-app-boundary-4242-dev"
readonly INPUTS_SCRIPT="${SCRIPT_DIR}/actions/validate-aws-inputs/validate-aws-inputs.sh"

fail() {
    echo "FAIL: $*" >&2
    if [ -f "${OUTPUT}" ]; then
        cat "${OUTPUT}" >&2
    fi
    exit 1
}

if ! command -v python3 >/dev/null 2>&1; then
    fail "python3 is required to parse run-rad-commands-aws.yml"
fi

extract_provider_setup_step() {
    python3 - "${WORKFLOW_FILE}" "${BODY_SCRIPT}" <<'PYTHON'
import re
import sys

workflow_file, out_file = sys.argv[1], sys.argv[2]
lines = open(workflow_file, encoding="utf-8").read().splitlines()
step = "Create Radius environment and deploy provider recipe pack"

names = [
    i for i, line in enumerate(lines)
    if re.match(r"^\s*-\s+name:\s+" + re.escape(step) + r"\s*$", line)
]
if len(names) != 1:
    sys.exit("expected one '%s' step, found %d" % (step, len(names)))

run_at = None
pack_url = None
pack_ref = None
step_indent = len(lines[names[0]]) - len(lines[names[0]].lstrip(" "))
for i in range(names[0] + 1, len(lines)):
    line = lines[i]
    indent = len(line) - len(line.lstrip(" "))
    if line.strip() and indent <= step_indent:
        break
    match = re.match(r"^\s*RECIPE_PACK_URL:\s*(.+?)\s*$", line)
    if match:
        pack_url = match.group(1)
    match = re.match(r"^\s*RECIPE_PACK_REF:\s*(.+?)\s*$", line)
    if match:
        pack_ref = match.group(1)
    if re.match(r"^\s*run:\s*\|\s*$", line):
        run_at = i
        break

if pack_url != "'{{AWS_EKS_RECIPE_PACK_URL}}'":
    sys.exit("RECIPE_PACK_URL must come from the generator's pinned pack, got %r" % pack_url)
if pack_ref != "'{{AWS_EKS_RECIPE_PACK_REF}}'":
    sys.exit("RECIPE_PACK_REF must come from the generator's pinned pack, got %r" % pack_ref)
if run_at is None:
    sys.exit("provider setup step has no 'run: |' block")

body, base = [], None
for line in lines[run_at + 1:]:
    if not line.strip():
        body.append("")
        continue
    indent = len(line) - len(line.lstrip(" "))
    if base is None:
        base = indent
    if indent < base:
        break
    body.append(line[base:])

while body and not body[-1]:
    body.pop()
open(out_file, "w", encoding="utf-8").write("\n".join(body) + "\n")
PYTHON
}

write_stubs() {
    mkdir -p "${STUB_BIN}"
    cat >"${STUB_BIN}/rad" <<'STUB'
#!/bin/bash
echo "rad $*" >>"${CALLS}"
STUB
    cat >"${STUB_BIN}/curl" <<'STUB'
#!/bin/bash
echo "curl $*" >>"${CALLS}"
out=""
while [ "$#" -gt 0 ]; do
    if [ "$1" = "-o" ]; then
        out="$2"
        shift
    fi
    shift
done
cp "${PACK_FIXTURE}" "${out}"
STUB
    # The workflow runs on GNU sed. Map its in-place form for a BSD sed host.
    if ! sed --version >/dev/null 2>&1; then
        cat >"${STUB_BIN}/sed" <<'STUB'
#!/bin/bash
if [ "$1" = "-i" ]; then
    shift
    exec /usr/bin/sed -i '' "$@"
fi
exec /usr/bin/sed "$@"
STUB
    fi
    chmod +x "${STUB_BIN}"/*
    # The real helper pins the pack; only the catalog lookup is stubbed.
    cat >"${CATALOG_HELPER}" <<STUB
source "${REPO_ROOT}/.github/extension/scripts/contrib-catalog.sh"
STUB
    cat >>"${CATALOG_HELPER}" <<'STUB'
radius_contrib_kube_recipe_source() {
    printf 'ghcr.io/radius-project/kube-recipes/%s:pinned0123\n' "$2"
}
STUB
}

# Run the extracted step in a fresh workspace. Extra arguments are NAME=value
# overrides for the environment the step reads.
run_step() {
    rm -rf "${TEST_ROOT}/work" "${CALLS}" "${OUTPUT}"
    mkdir -p "${TEST_ROOT}/work"
    : >"${CALLS}"
    (
        cd "${TEST_ROOT}/work"
        env \
            PATH="${STUB_BIN}:${PATH}" \
            CALLS="${CALLS}" \
            PACK_FIXTURE="${PACK_FIXTURE}" \
            RADIUS_CONTRIB_CATALOG_HELPER="${CATALOG_HELPER}" \
            GITHUB_OUTPUT="${TEST_ROOT}/work/github-output" \
            ENVIRONMENT=dev \
            APP_FILE=.radius/app.bicep \
            KUBERNETES_NAMESPACE=apps \
            RADIUS_BUILD_REGISTRY=ghcr.io/Octo/App \
            RADIUS_ROUTES_GATEWAY_NAME=radius \
            RADIUS_ROUTES_GATEWAY_NAMESPACE=radius-system \
            AWS_ACCOUNT_ID=123456789012 \
            AWS_REGION=us-west-2 \
            AWS_EKS_CLUSTER_NAME=dev-cluster \
            RADIUS_SUBNET_IDS=subnet-0a1,subnet-0b2 \
            GITHUB_REPOSITORY_ID=4242 \
            AWS_APP_BOUNDARY_ARN="${BOUNDARY_ARN}" \
            RECIPE_PACK_URL="${PACK_URL}" \
            RECIPE_PACK_REF="${PACK_REF}" \
            "$@" \
            bash -e "${BODY_SCRIPT}"
    ) >"${OUTPUT}" 2>&1
}

test_deploys_the_pinned_pack_with_its_parameters() {
    run_step || fail "valid AWS inputs should deploy the recipe pack"
    local work="${TEST_ROOT}/work"
    grep -qxF "curl -fsSL ${PACK_URL} -o .radius/radius-recipe-pack.bicep" "${CALLS}" ||
        fail "the pack was not downloaded from the pinned URL"
    grep -qxF "rad deploy .radius/radius-environment.bicep" "${CALLS}" ||
        fail "the environment was not deployed"
    grep -qxF "rad deploy .radius/radius-recipe-pack.bicep --environment dev --parameters eksClusterName=dev-cluster --parameters subnetIds=subnet-0a1,subnet-0b2 --parameters routesGatewayName=radius --parameters routesGatewayNamespace=radius-system --parameters containerImagesRegistry=ghcr.io/octo/app --parameters containerImagesRegistrySecretName=radius-ghcr-registry-creds --parameters appPermissionsBoundaryArn=${BOUNDARY_ARN}" "${CALLS}" ||
        fail "the recipe pack was not deployed with the aws-eks parameters"
    grep -qF "accountId: '123456789012'" "${work}/.radius/radius-environment.bicep" ||
        fail "the environment does not carry the AWS account"
    grep -qF "region: 'us-west-2'" "${work}/.radius/radius-environment.bicep" ||
        fail "the environment does not carry the AWS region"
    grep -qF "namespace: 'apps'" "${work}/.radius/radius-environment.bicep" ||
        fail "the environment does not carry the Kubernetes namespace"
    if grep -q "kube-recipes/[a-z]*:latest" "${work}/.radius/radius-recipe-pack.bicep"; then
        fail "a Kubernetes recipe was left on its mutable latest tag"
    fi
    grep -qF "kube-recipes/secrets:pinned0123" "${work}/.radius/radius-recipe-pack.bicep" ||
        fail "the Kubernetes recipes were not pinned"
    grep -qF "source: 'ghcr.io/radius-project/aws-eks-recipes/containers:${PACK_REF}'" "${work}/.radius/radius-recipe-pack.bicep" ||
        fail "the containers recipe was not pinned to the pack's commit"
    grep -qF "source: 'ghcr.io/radius-project/aws-eks-recipes/mysqldatabases:${PACK_REF}'" "${work}/.radius/radius-recipe-pack.bicep" ||
        fail "the MySQL recipe was not pinned to the pack's commit"
    if grep -q "aws-eks-recipes/[a-z]*:latest" "${work}/.radius/radius-recipe-pack.bicep"; then
        fail "an aws-eks recipe was left on its mutable latest tag"
    fi
    grep -qxF "provider-pack=aws-eks" "${work}/github-output" ||
        fail "the provider pack name was not exposed"
}

# "Check AWS deployment inputs" must check every value the provider setup step
# writes into Bicep, read from the same expressions, and run before the
# workflow signs in or changes anything.
check_inputs_step() {
    python3 - "${WORKFLOW_FILE}" <<'PYTHON'
import re
import sys

lines = open(sys.argv[1], encoding="utf-8").read().splitlines()
step_re = re.compile(r"^(\s*)-\s+name:\s+(.+?)\s*$")
starts = [(i, m.group(2), len(m.group(1))) for i, l in enumerate(lines) if (m := step_re.match(l))]

def parse(index):
    start, _, indent = starts[index]
    end = starts[index + 1][0] if index + 1 < len(starts) else len(lines)
    fields, maps, current = {}, {"with": {}, "env": {}}, None
    for line in lines[start + 1:end]:
        if not line.strip() or line.strip().startswith("#"):
            continue
        level = len(line) - len(line.lstrip(" "))
        key = re.match(r"^\s*([A-Za-z_-]+):\s*(.*?)\s*$", line)
        if level == indent + 2 and key:
            current = key.group(1) if key.group(1) in maps else None
            fields[key.group(1)] = key.group(2)
            if key.group(1) == "run":
                break
        elif current and key and level == indent + 4:
            maps[current][key.group(1)] = key.group(2)
    return fields, maps

names = [name for _, name, _ in starts]
def step(name):
    if names.count(name) != 1:
        sys.exit("expected one '%s' step, found %d" % (name, names.count(name)))
    return parse(names.index(name))

check = "Check AWS deployment inputs"
fields, maps = step(check)
if fields.get("uses") != "radius-project/ai-extensions/.github/extension/actions/validate-aws-inputs@{{RADIUS_REF}}":
    sys.exit("%s must run validate-aws-inputs, got %r" % (check, fields.get("uses")))
if "if" in fields:
    sys.exit("%s must always run, got if=%r" % (check, fields["if"]))
expected = {
    "role-arn": "${{ vars.AWS_ROLE_ARN }}",
    "account-id": "${{ vars.AWS_ACCOUNT_ID }}",
    "region": "${{ vars.AWS_REGION }}",
    "cluster-name": "${{ vars.AWS_EKS_CLUSTER_NAME }}",
    "subnet-ids": "${{ vars.RADIUS_SUBNET_IDS }}",
    "require-subnet-ids": '"true"',
    "app-boundary-arn": "${{ vars.AWS_APP_BOUNDARY_ARN }}",
    "require-app-boundary-arn": '"true"',
    "recipe-pack-url": "'{{AWS_EKS_RECIPE_PACK_URL}}'",
    "recipe-pack-ref": "'{{AWS_EKS_RECIPE_PACK_REF}}'",
    "require-recipe-pack": '"true"',
    "rad-commands": "${{ inputs.rad_commands || vars.RADIUS_RAD_COMMANDS }}",
    "deploy-params": "${{ secrets.RADIUS_DEPLOY_PARAMS }}",
}
if maps["with"] != expected:
    sys.exit("%s inputs differ:\n%r\nexpected:\n%r" % (check, maps["with"], expected))

# The provider setup step writes these into Bicep, so they must be the values
# the check saw.
_, setup = step("Create Radius environment and deploy provider recipe pack")
for variable, field in [
    ("AWS_ACCOUNT_ID", "account-id"), ("AWS_REGION", "region"),
    ("AWS_EKS_CLUSTER_NAME", "cluster-name"), ("RADIUS_SUBNET_IDS", "subnet-ids"),
    ("AWS_APP_BOUNDARY_ARN", "app-boundary-arn"),
    ("RECIPE_PACK_URL", "recipe-pack-url"), ("RECIPE_PACK_REF", "recipe-pack-ref"),
]:
    if setup["env"].get(variable) != expected[field]:
        sys.exit("the provider setup step's %s is %r, not the checked %r"
                 % (variable, setup["env"].get(variable), expected[field]))

# The run commands step reads the same override and parameters.
_, run = step("Run rad commands")
for field in ("rad-commands", "deploy-params"):
    if run["with"].get(field) != expected[field]:
        sys.exit("Run rad commands' %s is %r, not the checked %r"
                 % (field, run["with"].get(field), expected[field]))

at = names.index(check)
if names[:at] != ["Checkout", "Validate declared application identity"]:
    sys.exit("%s must run right after the identity check, before any AWS sign-in or change; steps before it: %r" % (check, names[:at]))
PYTHON
}

# Runs the real validate-aws-inputs script with the provider setup step's
# valid values, overridden by NAME=value.
test_refuses_invalid_input_before_any_change() {
    local name="$1" value="$2" message="$3" status=0
    env -i PATH="${PATH}" \
        AWS_ROLE_ARN="arn:aws:iam::123456789012:role/radius-deploy" \
        AWS_ACCOUNT_ID=123456789012 \
        AWS_REGION=us-west-2 \
        AWS_EKS_CLUSTER_NAME=dev-cluster \
        RADIUS_SUBNET_IDS=subnet-0a1,subnet-0b2 \
        REQUIRE_SUBNET_IDS=true \
        GITHUB_REPOSITORY_ID=4242 \
        AWS_APP_BOUNDARY_ARN="${BOUNDARY_ARN}" \
        REQUIRE_APP_BOUNDARY_ARN=true \
        RECIPE_PACK_URL="${PACK_URL}" \
        RECIPE_PACK_REF="${PACK_REF}" \
        REQUIRE_RECIPE_PACK=true \
        "${name}=${value}" \
        bash "${INPUTS_SCRIPT}" >"${OUTPUT}" 2>&1 || status=$?
    [ "${status}" -eq 1 ] || fail "${name}=${value} should be refused, got ${status}"
    grep -qF "${message}" "${OUTPUT}" || fail "${name}=${value} did not explain: ${message}"
}

# A pack whose aws-eks recipe carries some other tag cannot be pinned to the
# pack's commit, so the deploy stops before deploying the pack.
test_refuses_an_aws_recipe_on_another_tag() {
    local pack="${TEST_ROOT}/edge-pack.bicep"
    sed "s|aws-eks-recipes/mysqldatabases:latest|aws-eks-recipes/mysqldatabases:edge|" "${PACK_FIXTURE}" >"${pack}"
    if run_step PACK_FIXTURE="${pack}"; then
        fail "an aws-eks recipe on the edge tag should be refused"
    fi
    grep -qF "aws-eks-recipes/mysqldatabases:edge" "${OUTPUT}" ||
        fail "the refusal did not name the unpinned recipe"
    if grep -qF "rad deploy .radius/radius-recipe-pack.bicep" "${CALLS}"; then
        fail "the recipe pack was deployed with an unpinned aws-eks recipe"
    fi
}

extract_provider_setup_step
check_inputs_step || fail "Check AWS deployment inputs does not guard the provider setup step"
write_stubs
test_deploys_the_pinned_pack_with_its_parameters
test_refuses_invalid_input_before_any_change AWS_ACCOUNT_ID 12345678901 "] AWS_ACCOUNT_ID "
test_refuses_invalid_input_before_any_change AWS_ACCOUNT_ID "123456789012'" "] AWS_ACCOUNT_ID "
test_refuses_invalid_input_before_any_change AWS_REGION "us-west-2'}" "] AWS_REGION "
test_refuses_invalid_input_before_any_change AWS_REGION "" "] AWS_REGION "
test_refuses_invalid_input_before_any_change AWS_EKS_CLUSTER_NAME "dev cluster" "] AWS_EKS_CLUSTER_NAME "
test_refuses_invalid_input_before_any_change AWS_EKS_CLUSTER_NAME "" "] AWS_EKS_CLUSTER_NAME "
test_refuses_invalid_input_before_any_change RADIUS_SUBNET_IDS "subnet-0a1, subnet-0b2" "] RADIUS_SUBNET_IDS "
test_refuses_invalid_input_before_any_change RADIUS_SUBNET_IDS '["subnet-0a1"]' "] RADIUS_SUBNET_IDS "
test_refuses_invalid_input_before_any_change RADIUS_SUBNET_IDS "" "] RADIUS_SUBNET_IDS "
test_refuses_invalid_input_before_any_change AWS_APP_BOUNDARY_ARN "" "] AWS_APP_BOUNDARY_ARN "
test_refuses_invalid_input_before_any_change AWS_APP_BOUNDARY_ARN "arn:aws:iam::210987654321:policy/radius/apps/4242/dev/radius-app-boundary-4242-dev" "] AWS_APP_BOUNDARY_ARN "
test_refuses_invalid_input_before_any_change AWS_APP_BOUNDARY_ARN "arn:aws:iam::123456789012:policy/radius/apps/4243/dev/radius-app-boundary-4243-dev" "] AWS_APP_BOUNDARY_ARN "
test_refuses_invalid_input_before_any_change RECIPE_PACK_REF "main" "[RECIPE_PACK_INVALID] RECIPE_PACK_REF "
test_refuses_invalid_input_before_any_change RECIPE_PACK_REF "" "[RECIPE_PACK_INVALID] RECIPE_PACK_REF "
test_refuses_invalid_input_before_any_change RECIPE_PACK_REF "fedcba9876543210fedcba9876543210fedcba98" "[RECIPE_PACK_INVALID] RECIPE_PACK_REF "
test_refuses_an_aws_recipe_on_another_tag

echo "AWS provider recipe-pack setup tests passed"
