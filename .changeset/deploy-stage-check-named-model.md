---
"radius": patch
---

**Fixed:** `radius_deploy` now refuses a model that still needs `radius-app-plan` or `radius-app-complete` when the call names `.radius/app.bicep` as `appFile`, as it already did when the call names no model. A later deploy that repeats that model, including one from the Deploy button, runs the same check. Before, the tool started the deploy, and the deploy failed because the model had no settings.
