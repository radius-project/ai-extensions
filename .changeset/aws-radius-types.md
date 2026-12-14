---
"radius": patch
---

**Fixed:** An app model planned for AWS now compiles against Radius main's types, pinned by digest, instead of v0.63's. So a model can read the AWS outputs that v0.63 lacks, such as the `region` of an S3 bucket or a Bedrock model, and `radius-app-complete` passes that Region to the app. Azure models stay on v0.63. When a model completed for AWS is planned for Azure, the check says to remove each setting that reads an output the Azure types lack, and `radius-app-complete` for Azure wires it again.
