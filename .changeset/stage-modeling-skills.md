---
"radius": minor
---

**Added:** Three app modeling skills that split modeling into stages. `radius-app-model` writes the application graph in `.radius/app.bicep`, `radius-app-plan` plans it for Azure, and `radius-app-complete` makes it ready to deploy. They run the same scripts as `radius-app-bicep`. `write-app-origin.mjs` takes `--stage` and `--provider`, and records them in `.radius/app.origin.json`.
