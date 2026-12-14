---
"radius": minor
---

**Added:** `radius-app-plan` plans the app model for AWS. It checks each resource type against the `aws-eks` Recipe pack that the AWS deploy uses, and changes values that AWS rejects, such as a reserved database name, when the app's source allows another value. A type that the pack lacks is named first in the reply. `show-radius-type.mjs` takes `--provider aws`, and registers the `aws` Bicep extension for a Recipe that a custom type needs on AWS. Plan writes AWS Recipes for custom types to `.radius/custom-recipe-pack-aws.bicep`, which the AWS deploy reads, and keeps an Azure pack as it is. Deploy to an AWS environment now runs `radius-app-plan` and then `radius-app-complete`, as Deploy to Azure does.
