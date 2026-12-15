---
"radius": patch
---

**Added:** On AWS, a container connected to a search resource now gets the Amazon OpenSearch Service domain's Region as `CONNECTION_SEARCH_REGION`, and `radius-app-complete` wires the search resource's `region` into the app's own Region setting, so apps can sign OpenSearch requests without relying on `AWS_REGION`.
