---
"radius": patch
---

**Fixed:** Modeling an app for AWS now compiles AWS Recipes against the AWS Bicep types that AWS deploys support. Before, a custom Recipe that used a newer AWS type, such as `AWS.SNS/PlatformApplication` or `AWS.Redshift/CustomDomainAssociation`, failed modeling with BCP029. An app that an earlier build already modeled for AWS gets the new types on its next AWS run: an AWS run replaces an `extensions.aws` entry in `bicepconfig.json` that is a `ghcr.io/radius-project/bicep-types-aws` digest pin, or that uses the same release tag as the Radius CLI, even if you set it yourself. Any other `extensions.aws` entry is kept.
