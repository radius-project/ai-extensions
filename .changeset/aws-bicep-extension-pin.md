---
"radius": patch
---

**Fixed:** Modeling an app for AWS now compiles AWS Recipes against the AWS Bicep types that AWS deploys support. Before, a custom Recipe that used a newer AWS type, such as `AWS.SNS/PlatformApplication` or `AWS.Redshift/CustomDomainAssociation`, failed modeling with BCP029. An `extensions.aws` entry you set in `bicepconfig.json` is still kept.
