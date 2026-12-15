---
"radius": patch
---

**Fixed:** Modeling an app for AWS now compiles AWS Recipes against the AWS Bicep types that AWS deploys support. Before, a custom Recipe that used a newer AWS type, such as `AWS.SNS/PlatformApplication` or `AWS.Redshift/CustomDomainAssociation`, failed modeling with BCP029. An app that an earlier build already modeled for AWS gets the new types on its next AWS run. An `extensions.aws` entry you set yourself in `bicepconfig.json` is still kept.
