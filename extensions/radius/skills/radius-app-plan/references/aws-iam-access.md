# AWS Recipes for services that use IAM access

Some AWS services, such as Amazon S3, SQS, SNS, DynamoDB, and Kinesis, accept only IAM credentials. A Recipe for such a service returns no key. It returns the IAM permissions that the app needs in the type's `awsIamPolicy` property. The `aws-eks` containers Recipe adds them to the IAM role of each container that connects to the resource, and the pods get short-lived credentials for that role through EKS Pod Identity. The app uses its AWS SDK's default credentials.

## Check that the Recipe can deploy

The Environment deploys Recipes with a role that can manage the services of the Environment's AWS Region, but no IAM. Before you write a Recipe, check each AWS resource that it needs. Do not write the Recipe or its pack entry when a resource needs one of these. Name the type first in your reply, as a gap, with the service and the reason, such as "AWS Lambda needs an execution role, which the Environment's deploy role can't create or pass":

- **No type in the `aws` Bicep extension.** The resource must be an `AWS.<Service>/<Type>` type in the extension. Writing data, such as an S3 object, a DynamoDB item, or an SQS message, is not a resource.
- **IAM resources,** such as roles, users, policies, access keys, and instance profiles.
- **A role that the service itself assumes,** such as the execution role of a Lambda function, an ECS task, or a Step Functions state machine, or the delivery role of a Firehose stream. The deploy role can pass only the app roles, and only to EKS Pod Identity.
- **A service-linked role that the service creates on first use,** except for Amazon RDS, Amazon DocumentDB, Amazon ElastiCache, Amazon OpenSearch Service, and Amazon MQ.
- **A global service or another Region,** such as Amazon Route 53, Amazon CloudFront, or AWS Global Accelerator.

Resources whose ID AWS generates, such as SQS queues and SNS topics, deploy like any other: give every AWS resource an `alias`.

## The type

The custom type must declare `awsIamPolicy` as a read-only string. Radius saves only the properties that the type declares, so without it the container's role gets no access. If `custom-types.yaml` lacks it, do not change the schema: report it for Stage 1 to fix.

## The Recipe

```bicep
extension aws

@description('Information about the resource that calls this Recipe. Radius sets it.')
param context object

@description('Name of the EKS cluster that runs the app. Used only in the queue name.')
param eksClusterName string

// Names are unique per account and Region, and Radius resource IDs repeat
// across installations, so the hash covers the cluster and namespace too.
var namespace = context.runtime.?kubernetes.?namespace ?? ''
var queueName = '${take(context.resource.name, 40)}-${uniqueString('${eksClusterName}/${namespace}', context.resource.id)}'

resource queue 'AWS.SQS/Queue@default' = {
  alias: queueName
  properties: {
    QueueName: queueName
    SqsManagedSseEnabled: true
    Tags: [
      {
        Key: 'radapp.io/resource'
        Value: context.resource.id
      }
    ]
  }
}

output result object = {
  values: {
    queueUrl: queue.properties.QueueUrl
    region: context.aws.region
    awsIamPolicy: string({
      Version: '2012-10-17'
      Statement: [
        {
          Effect: 'Allow'
          Action: [
            'sqs:SendMessage'
            'sqs:ReceiveMessage'
            'sqs:DeleteMessage'
            'sqs:ChangeMessageVisibility'
            'sqs:GetQueueAttributes'
          ]
          Resource: queue.properties.Arn
        }
      ]
    })
  }
}
```

- **Scope each statement to the resources that the Recipe created,** by their ARNs, such as `queue.properties.Arn`, or a path under one, such as `${bucketArn}/*` for S3 objects or `${tableArn}/index/*` for DynamoDB indexes. Never use `"Resource": "*"`.
- **List only the actions that the app's code calls,** such as `sns:Publish` for an app that only publishes. Never use a service wildcard, such as `sqs:*`, or an IAM or STS action.
- **Use only `Effect: 'Allow'`, `Action`, and `Resource`,** with an optional `Condition`. The containers Recipe drops each `Sid`.
- **Return `awsIamPolicy` as a string,** with `string({ ... })`. The containers Recipe parses it, and an object fails the deploy.
- **Use encryption that needs no key grant,** such as `SqsManagedSseEnabled` for SQS or S3 managed keys for S3. A customer managed KMS key also needs a grant on the key.
- **Return what the app needs to reach the resource,** such as its URL, name, ARN, and Region, under `values`. Return no key, password, or other credential, and no `secrets`.
- **Pass `eksClusterName` from the pack.** In `custom-recipe-pack-aws.bicep`, declare `param eksClusterName string` and set `parameters: { eksClusterName: eksClusterName }` in the type's entry. The deploy fills it.

The permissions boundary on the app roles caps what the policy can grant: the services of the Environment's Region, never IAM. A statement outside it deploys but grants nothing.
