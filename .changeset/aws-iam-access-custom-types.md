---
"radius": minor
---

**Added:** On AWS, the modeling skills give apps IAM access to Amazon S3, Bedrock, OpenSearch, and custom types for IAM-only services such as Amazon SQS, SNS, DynamoDB, and Kinesis. Stage 1 declares `awsIamPolicy` on such a custom type, Stage 2 writes an AWS Recipe that grants least-privilege access to the resource it creates through the app's EKS Pod Identity role, with no keys, and reports services the Environment can't deploy instead of writing a Recipe. Stage 3 connects each container to those resources, and its check now fails a model completed for AWS when a container uses one without a connection, which before deployed with an app role that denied every call.
