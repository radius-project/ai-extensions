---
"radius": patch
---

Deleting or deploying to an AWS environment now runs only the AWS workflow job. Before, a repository-level `AZURE_CLIENT_ID` variable made the workflow run the Azure job instead, and an environment delete could then report success without running the AWS delete. Now the run stops when the GitHub environment doesn't name only AWS, and an environment delete keeps the credentials, GitHub environment, and state so it can be retried.
