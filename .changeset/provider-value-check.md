---
"radius": minor
---

**Changed:** `validate-bicep.mjs --provider azure|aws` checks the values that the provider rejects, such as a reserved database name or username, in place of the Azure rules that `radius-app-plan` described in prose. `radius-app-plan` runs it, so a model with such a value no longer publishes a plan for Azure either.
