// The AWS IAM connection rule that validate-bicep.mjs applies to a model
// completed for AWS. The plugin build bundles this file with its imports.
export {
  AWS_EKS_IAM_POLICY_TYPES,
  customTypesWithAwsIamPolicy,
  missingAwsIamConnections,
  resolvedTypesWithAwsIamPolicy
} from "../../../../../packages/adapter-shared/src/aws-iam-connections.ts";
