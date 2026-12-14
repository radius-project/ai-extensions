# Custom resource types

A resource type describes a resource that a Recipe creates for the app when it deploys. Define a custom resource type only when all of these are true:

- The app needs the service for its main feature.
- A deployment must create the service for this app. A typical case is a managed cloud service that the app's SDK calls, such as a message broker, an email service, or a cloud AI service.
- No Radius type fits the service. Do not stretch a type to cover a different service. Do not define a new type only to get a different property or credential shape: report that gap instead.
- The deployment files do not run the service as a container from a published image. When they do, model it as a container.

These are not resources of the app, so do not define a type for them:

- The platform that the app runs on or manages, such as the Kubernetes API of a cluster dashboard, the container runtime, or a cloud account that the app administers. The app reaches it with its own service account or credentials.
- An existing service that the user configures by URL or account, such as a third-party API or a mail relay. Name its setting in your reply.

Do not use `Applications.Core/extenders`. Radius deprecates them.

## Write the schema

Write `custom-types.yaml` in the run directory. Then compile it into the local Bicep extension `custom-types.tgz` with the `radius_publish_custom_type_extension` tool: pass `stagingDir` with the run directory's name only, such as `.staging-<id>`, or, in a run that the Radius canvas started, only the `requestToken`. Compile it again after each change. In the run's `bicepconfig.json`, add `"customTypes": "./custom-types.tgz"` to `extensions`, beside `radius`, and in `app.bicep` add `extension customTypes`. At deployment, the deploy workflow registers the types from this file.

```yaml
namespace: Radius.Resources
types:
  messageQueues:
    description: A message queue that the app sends orders to.
    apiVersions:
      '2025-08-01-preview':
        schema:
          type: object
          properties:
            environment:
              type: string
              description: (Required) The Radius Environment ID.
            application:
              type: string
              description: (Optional) The Radius Application ID.
            codeReference:
              type: string
              description: (Optional) The source line that uses the resource.
            queue:
              type: string
              description: (Required) The name of the queue that the app uses.
            secrets:
              type: object
              description: (Read only) The secrets that the Recipe returns.
              properties:
                name:
                  type: string
                  readOnly: true
                  description: (Reserved) The name of the Radius secret that holds them.
                connectionString:
                  type: string
                  readOnly: true
                  description: The connection string of the queue.
          required: [environment, queue]
```

- Use the `Radius.Resources` namespace and a lowerCamelCase plural noun for the type name.
- Declare only the properties that the app sets or reads, in the app's terms. A Stage 2 Recipe maps them to a provider.
- Always declare `environment`, `application`, and `codeReference`. The extension accepts only declared properties, so a `codeReference` that the schema lacks does not compile. Do not list `codeReference` in `required`.
- An output that the Recipe sets has `readOnly: true`.
- A secret that the Recipe returns goes under `secrets`, beside the reserved `name`, as above. A container reads it with `secretKeyRef: { secretName: <resource>.properties.secrets.name, key: '<key>' }`.
- A secret that the app supplies, such as an API key, is an input with `x-radius-sensitive: true`. Stage 3 sets it from a `@secure()` parameter.
- When the app reaches the service through an AWS SDK with the SDK's default credentials, not a key or password, such as Amazon SQS, SNS, DynamoDB, or Kinesis, declare `awsIamPolicy` as below. On AWS, the Recipe returns the access that the app needs in it, and each container that connects to the resource gets that access through its own IAM role. Radius saves only the properties that the type declares, so without it the app gets no access. Declare no key or secret for such a service. This applies only to custom types. The predefined object storage, AI models, and search types get `awsIamPolicy` from the AWS deploy even when their type cards lack it, so their cards are not a gap to report.

```yaml
            awsIamPolicy:
              type: string
              readOnly: true
              description: (Read only) The JSON IAM policy that lets a connected container use the resource. Set by the AWS Recipe.
```

## Use the type in the model

Declare the extension beside `extension radius`, and give the resource the same properties as any backing service:

```bicep
extension radius
extension customTypes

resource ordersQueue 'Radius.Resources/messageQueues@2025-08-01-preview' = {
  name: 'orders'
  properties: {
    environment: environment
    application: shopApp.id
    codeReference: 'api/queue.go#L12'
    queue: 'orders'
  }
}
```

Connect each workload that uses it with `dependsOn`. Stage 2 writes its Recipe, and Stage 3 wires its outputs and secrets.
