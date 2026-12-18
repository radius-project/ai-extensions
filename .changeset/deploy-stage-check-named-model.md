---
"radius": patch
---

**Fixed:** `radius_deploy` now refuses to deploy `.radius/app.bicep` when the model still needs `radius-app-plan` or `radius-app-complete`, also when the call names that file, instead of starting a deploy that fails because the model has no settings.
