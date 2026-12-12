#!/bin/bash

# Read-only checks of the subnets the AWS recipes place managed services in.
# Every subnet must exist, sit in the EKS cluster's VPC, and be in a standard
# Availability Zone. The set must span at least two zones, because Amazon RDS
# and DocumentDB subnet groups need two, and hold at most one subnet per zone,
# because Amazon ElastiCache Serverless puts a VPC interface endpoint in them
# and an interface endpoint takes one subnet per zone. Each problem becomes a
# coded error annotation.
#
# Environment: AWS_REGION, AWS_EKS_CLUSTER_NAME, RADIUS_SUBNET_IDS (all
# validated by validate-aws-inputs first), and REQUIRE_CLUSTER: "true" fails
# when the cluster can't be read instead of leaving that to the EKS check.
# When GITHUB_OUTPUT is set, writes checked=true after a full check and
# checked=false when the cluster couldn't be read, so verify can check again
# after the EKS check passes. Needs aws and jq.

set -euo pipefail

# shellcheck source=.github/extension/scripts/workflow-annotation.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/workflow-annotation.sh"

readonly FIX="Rerun environment setup and choose one private subnet in each \
of at least two Availability Zones in the cluster's VPC."

WORK=""
problems=0

cleanup() {
    if [[ -n "${WORK}" ]]; then
        rm -rf "${WORK}"
    fi
}
trap cleanup EXIT

aws_read() {
    aws --cli-connect-timeout 5 --cli-read-timeout 10 --no-cli-pager \
        --region "${AWS_REGION}" --output json "$@"
}

subnet_problem() {
    annotate error "$1" "$2" "$3 ${FIX}"
    problems=$((problems + 1))
}

set_checked() {
    if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
        echo "checked=$1" >>"${GITHUB_OUTPUT}"
    fi
}

# The AWS CLI's error text, without its leading blank line, cut only
# far past a full AccessDenied message so the reason survives.
error_text() {
    sed -e :a -e '/./,$!d' "${WORK}/err" | head -c 2000 | tr '\r\n' '  '
    }
    
api_error() {
    annotate error AWS_API_ERROR "AWS request failed" \
        "$1 failed: $(error_text)"
    exit 1
}

# Joins a jq array of strings for a message, such as "a, b".
joined() {
    jq -r 'if length == 0 then "none" else join(", ") end'
}

main() {
    local vpc subnet_ids outside zones non_standard standard shared
    case "${REQUIRE_CLUSTER:-false}" in
        true | false) ;;
        *)
            echo "REQUIRE_CLUSTER must be 'true' or 'false', got \
'${REQUIRE_CLUSTER}'." >&2
            exit 2
            ;;
    esac
    WORK="$(mktemp -d)"

    # In verify, Verify EKS Access reports a cluster it can't read, with the
    # AWS error that classifies the failure. Printing that error here too
    # would change how a later failure is classified, so it is kept unless the
    # caller requires the check, as a deploy does.
    if ! vpc="$(aws_read eks describe-cluster \
        --name "${AWS_EKS_CLUSTER_NAME}" \
        --query cluster.resourcesVpcConfig.vpcId 2>"${WORK}/err" |
        jq -r .)"; then
        if [[ "${REQUIRE_CLUSTER:-false}" == true ]]; then
            api_error "eks:DescribeCluster for '${AWS_EKS_CLUSTER_NAME}'"
        fi
        echo "::notice::Subnets were not checked because EKS cluster \
'${AWS_EKS_CLUSTER_NAME}' could not be read. Verify EKS Access reports why."
        set_checked false
        return 0
    fi

    IFS=, read -r -a subnet_ids <<<"${RADIUS_SUBNET_IDS}"
    if ! aws_read ec2 describe-subnets --subnet-ids "${subnet_ids[@]}" \
        >"${WORK}/subnets.json" 2>"${WORK}/err"; then
        if grep -q 'InvalidSubnetID.NotFound' "${WORK}/err"; then
            subnet_problem AWS_SUBNET_NOT_FOUND "Subnet not found" \
                "RADIUS_SUBNET_IDS names a subnet that does not exist in \
${AWS_REGION}: $(error_text)"
            exit 1
        fi
        api_error "ec2:DescribeSubnets"
    fi

    outside="$(jq -c --arg vpc "${vpc}" \
        '[.Subnets[] | select(.VpcId != $vpc) | .SubnetId]' \
        "${WORK}/subnets.json")"
    if [[ "${outside}" != "[]" ]]; then
        subnet_problem AWS_SUBNET_OUTSIDE_CLUSTER_VPC \
            "Subnet outside the cluster's VPC" \
            "These subnets are not in ${vpc}, the VPC of EKS cluster \
'${AWS_EKS_CLUSTER_NAME}', so its pods could not use services placed in \
them: $(joined <<<"${outside}")."
    fi

    zones="$(jq -r '[.Subnets[].AvailabilityZone] | unique | .[]' \
        "${WORK}/subnets.json")"
    # shellcheck disable=SC2086 # one zone name per word
    if ! aws_read ec2 describe-availability-zones --all-availability-zones \
        --zone-names ${zones} >"${WORK}/zones.json" 2>"${WORK}/err"; then
        api_error "ec2:DescribeAvailabilityZones"
    fi

    # A subnet on an Outpost reports its parent zone, so OutpostArn decides.
    jq --slurpfile zones "${WORK}/zones.json" '
        ($zones[0].AvailabilityZones
            | map({key: .ZoneName, value: .ZoneType}) | from_entries) as $type
        | [.Subnets[] | {
            id: .SubnetId,
            zone: .AvailabilityZone,
            standard: (.OutpostArn == null
                and $type[.AvailabilityZone] == "availability-zone")
          }]' "${WORK}/subnets.json" >"${WORK}/placed.json"

    non_standard="$(jq -c '[.[] | select(.standard | not)
        | "\(.id) (\(.zone))"]' "${WORK}/placed.json")"
    if [[ "${non_standard}" != "[]" ]]; then
        subnet_problem AWS_SUBNET_ZONE_UNSUPPORTED \
            "Subnet outside a standard Availability Zone" \
            "These subnets are in a Local Zone, Wavelength Zone, or \
Outpost, but managed data services need subnets in standard Availability \
Zones: $(joined <<<"${non_standard}")."
    fi

    standard="$(jq -c '[.[] | select(.standard) | .zone] | unique' \
        "${WORK}/placed.json")"
    if (($(jq length <<<"${standard}") < 2)); then
        subnet_problem AWS_SUBNET_TOO_FEW_ZONES \
            "Subnets span fewer than two Availability Zones" \
            "RADIUS_SUBNET_IDS covers $(jq length <<<"${standard}") standard \
Availability Zone(s) ($(joined <<<"${standard}")). Amazon RDS and DocumentDB \
need subnets in at least two."
    fi

    shared="$(jq -c 'group_by(.zone) | map(select(length > 1))
        | map("\(.[0].zone): \(map(.id) | join(" and "))")' \
        "${WORK}/placed.json")"
    if [[ "${shared}" != "[]" ]]; then
        subnet_problem AWS_SUBNET_SHARED_ZONE \
            "More than one subnet in an Availability Zone" \
            "RADIUS_SUBNET_IDS has more than one subnet in the same zone \
($(jq -r 'join("; ")' <<<"${shared}")). Amazon ElastiCache Serverless puts a \
VPC endpoint in these subnets, and a VPC endpoint takes one subnet per \
Availability Zone."
    fi

    if ((problems > 0)); then
        exit 1
    fi
    echo "Subnets $(tr ',' ' ' <<<"${RADIUS_SUBNET_IDS}") are in ${vpc}, one \
in each of $(joined <<<"${standard}")."
    set_checked true
}

main
