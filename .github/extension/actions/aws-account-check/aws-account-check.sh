#!/bin/bash

# Fails unless the signed-in AWS role is in ENVIRONMENT_ACCOUNT_ID
# (vars.AWS_ACCOUNT_ID). The delete workflows run the same check inline, and
# scripts/aws-account-check_test.sh holds every copy to the same messages.
#
# Environment: ENVIRONMENT_ACCOUNT_ID, plus the role's AWS credentials and
# Region.

set -euo pipefail

if ! [[ "${ENVIRONMENT_ACCOUNT_ID:-}" =~ ^[0-9]{12}$ ]]; then
    echo "::error::AWS_ACCOUNT_ID is not a 12-digit AWS account ID. Set it in this GitHub environment's variables to the account of AWS_ROLE_ARN."
    exit 1
fi
role_account_id="$(aws --cli-connect-timeout 5 --cli-read-timeout 10 \
    sts get-caller-identity --query Account --output text)"
if ! [[ "${role_account_id}" =~ ^[0-9]{12}$ ]]; then
    echo "::error::aws sts get-caller-identity returned no account for AWS_ROLE_ARN."
    exit 1
fi
if [[ "${role_account_id}" != "${ENVIRONMENT_ACCOUNT_ID}" ]]; then
    echo "::error::AWS_ROLE_ARN is in AWS account ${role_account_id}, but AWS_ACCOUNT_ID is ${ENVIRONMENT_ACCOUNT_ID}. Fix AWS_ROLE_ARN or AWS_ACCOUNT_ID in this GitHub environment's variables so both name the same account."
    exit 1
fi
echo "AWS_ROLE_ARN is in AWS account ${role_account_id}, matching AWS_ACCOUNT_ID."
