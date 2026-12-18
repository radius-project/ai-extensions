# Recipes for custom resource types

The provider's Recipe pack has no Recipe for a custom type (`Radius.Resources/*`), so write one in the provider's custom pack in the run directory: `custom-recipe-pack.bicep` for Azure, and `custom-recipe-pack-aws.bicep` for AWS. Give each custom type a Recipe with a fixed version. At deployment, the deploy workflow deploys the pack for the Environment's cloud and adds it to the Environment. A model can have both packs. Keep the other cloud's pack as it is. A deploy stops when the model has a pack only for the other cloud.

## Choose the Recipe

1. **For Azure, use an Azure Verified Module (AVM) when one deploys the service exactly.** It needs no code and no publishing. Pin a version, and take its parameter and output names from that version:
   - First, look for the module path, such as `avm/res/service-bus/namespace`, in the provider's Recipe pack: `recipe-packs/<pack>/<pack>.bicep` in `radius-project/resource-types-contrib`. The `recipe.recipePack` that `show-radius-type.mjs` prints for a predefined type names the pack. A pack entry gives a tested version, parameter names, required settings, and output names. Change only the `{{context...}}` values and the output keys to your type's properties.
   - Otherwise, read `main.bicep` at the version's tag: `https://raw.githubusercontent.com/Azure/bicep-registry-modules/avm/res/<service>/<resource>/<x.y.z>/avm/res/<service>/<resource>/main.bicep`. Do not take names from the README or the main branch. A deployment fails when an output name does not exist in the pinned version.
2. **Write a Recipe when no module fits, and always for AWS.** See [Authored Recipe](#authored-recipe).

## The pack

```bicep
extension radius

resource customRecipes 'Radius.Core/recipePacks@2025-08-01-preview' = {
  name: 'custom-recipes'
  properties: {
    recipes: {
      'Radius.Resources/messageQueues': {
        kind: 'bicep'
        source: 'mcr.microsoft.com/bicep/avm/res/service-bus/namespace:0.16.2'
        parameters: {
          name: 'sbns-{{context.azure.resourceNameHash}}'
          skuObject: {
            name: 'Standard'
          }
          zoneRedundant: false
          disableLocalAuth: false
          queues: [
            {
              name: '{{context.resource.properties.queue}}'
            }
          ]
          enableTelemetry: false
        }
        outputs: {
          secrets: {
            connectionString: 'primaryConnectionString'
          }
        }
      }
    }
  }
}
```

- Each cloud's pack holds the Recipes of all the custom types for that cloud. Do not add a type that the provider's pack already has.
- A `parameters` value can read the resource's properties with `{{context.resource.properties.<name>}}`. Each `<name>` must be a property in `custom-types.yaml`.
- `outputs` maps each read-only property of the type to a module output, and each key under the type's `secrets` to a secure module output under `secrets`. Map every one, except the reserved `secrets.name`.
- Set the module parameters that the outputs depend on. For example, a connection string needs `disableLocalAuth: false`.

### The AWS pack

`custom-recipe-pack-aws.bicep` has the same shape, with a different pack name. An AWS Recipe that attaches a service to the EKS cluster's network, as the AWS Redis Recipe does, needs the cluster name and the subnet IDs. Declare `param eksClusterName string` and `param subnetIds string` in the pack only when a Recipe needs them, and pass them to that Recipe's `parameters`. The AWS deploy fills in both. Give every other pack parameter a default.

```bicep
extension radius

param eksClusterName string
param subnetIds string

resource customRecipesAws 'Radius.Core/recipePacks@2025-08-01-preview' = {
  name: 'custom-recipes-aws'
  properties: {
    recipes: {
      'Radius.Resources/caches': {
        kind: 'bicep'
        source: 'ghcr.io/<owner>/<repo>/recipes/caches-aws:<version>'
        parameters: {
          eksClusterName: eksClusterName
          subnetIds: subnetIds
        }
      }
    }
  }
}
```

## Authored Recipe

Write `<type>-recipe.bicep` in the run directory, for example `messageQueues-recipe.bicep`. For AWS, write `<type>-aws-recipe.bicep` with the type in lowercase, for example `messagequeues-aws-recipe.bicep`, so that it does not replace an Azure Recipe for the same type:

```bicep
@description('Information about the resource that calls this Recipe. Radius sets it.')
param context object

// Deploy the service here. Read inputs from context.resource.properties.

output result object = {
  resources: [
    // The ID of each resource that the Recipe deploys.
  ]
  values: {
    // Each read-only property that is not a secret.
  }
  secrets: {
    // Each read-only property that is a secret.
  }
}
```

For AWS, add `extension aws` and deploy AWS resource types, as the AWS Recipes under `<Namespace>/<type>/recipes/aws/bicep/` in `radius-project/resource-types-contrib` do. The run's `bicepconfig.json` registers the `aws` extension. A Recipe that needs the cluster's network declares `param eksClusterName string` and `param subnetIds string`, which its entry in the AWS pack passes.

`values` and `secrets` use the type's property names, so its pack entry needs no `outputs`. The entry's `source` is `ghcr.io/<owner>/<repo>/recipes/<type>:<version>`, in lowercase. For AWS, it is `ghcr.io/<owner>/<repo>/recipes/<type>-aws:<version>`.

The Recipe must be in that registry before the app deploys. A push changes a registry, so push only after the plan is published and the user agrees:

- If the `radius_publish_recipe` tool is available, use it with the Recipe's file in `.radius/` and the target `br:<source>`.
- Otherwise, give the user this command. It needs `docker login ghcr.io` with a token that can write packages: `rad bicep publish --file .radius/<file> --target br:<source>`.

The Environment pulls the Recipe without credentials, so its package must be public. A package that you push from your machine starts private. If `radius_publish_recipe` says that the deploy cannot pull the package, give the user its message. After `rad bicep publish`, tell the user to make the package public.

For an AWS service that apps reach with IAM credentials, such as Amazon S3, SQS, SNS, DynamoDB, or Kinesis, follow [aws-iam-access.md](aws-iam-access.md). It also lists the AWS resources that the Environment cannot deploy, which you report instead of writing a Recipe.
