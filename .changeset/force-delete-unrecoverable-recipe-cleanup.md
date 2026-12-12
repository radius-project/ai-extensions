---
"radius": patch
---

**Fixed:** An application delete that Radius refuses because it can't confirm what a failed recipe deployment created no longer leaves the deployment stuck. The canvas now offers force delete, names the recipe deployments involved, and after the forced delete lists the deployments Radius skipped so you can check for leftover resources. An environment delete that fails for the same reason now names those deployments and explains what to do; force delete isn't offered for environments.
