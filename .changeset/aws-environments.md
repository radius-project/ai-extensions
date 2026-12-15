---
"radius": minor
---

**Added:** The Radius canvas now supports AWS. Create an AWS credential profile, then use **Create Env** to set up an environment on an existing Amazon EKS cluster, and deploy and delete applications there with the `aws-eks` Recipe Pack, the same way you do on Azure.

The canvas now keeps the AWS deploy and delete workflows in every repository it manages, including repositories that only use Azure, and adds an AWS job to the deploy and delete dispatcher workflows. The AWS jobs run only for environments set up for AWS.

AWS environments run Radius edge, because no Radius release yet has the fixes AWS needs. The installer and recipe catalog are pinned, but the CLI and control-plane images follow the `edge` tag, so two deploys can run different Radius builds.
