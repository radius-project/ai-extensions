---
"radius": minor
---

**Fixed:** On AWS, Stage 3 now connects each container to the object storage, AI models, search, and custom-type resources it uses that grant access through the app's EKS Pod Identity role, and its check fails a model that misses one. Before, these apps deployed with a role that denied every call. **Added:** Stage 1 declares `awsIamPolicy` on a custom type for a service that apps reach with IAM credentials, such as Amazon SQS, SNS, DynamoDB, or Kinesis, and the Plan skill gains guidance for AWS Recipes of such types: a least-privilege grant on the one resource, no keys, and a report instead of a Recipe for resources the Environment can't deploy.
