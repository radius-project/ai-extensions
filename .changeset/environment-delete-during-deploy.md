---
"radius": patch
---

**Fixed:** An environment delete no longer leaves an application undeletable. **Delete Env** now refuses while a deploy or deployment delete is still running in the environment, even before the run writes its first GitHub deployment record, and Radius refuses new deploys there while the delete workflow runs. The environment delete workflow also stops writing a GitHub deployment record, so a refused environment delete no longer makes **Delete Deployment** fail with "The approved deployment is not the newest GitHub deployment record" until the app is deployed again.
