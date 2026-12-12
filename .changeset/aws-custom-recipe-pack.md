---
"radius": minor
---

**Added:** An application model can carry a custom-type Recipe pack for each cloud, and each deploy uses only the pack for its environment's cloud. On AWS, the pack's Recipes get the environment's EKS cluster and subnets, so a Recipe for a networked service such as Amazon ElastiCache can deploy. Models with one pack keep deploying on Azure as before, and an AWS deploy of a model with only an Azure pack stops with a message to model the app for AWS.

Existing generated provider workflows need to be refreshed to pick up this change.
