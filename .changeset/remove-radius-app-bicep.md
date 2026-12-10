---
"radius": major
---

**Removed:** The `radius-app-bicep` skill. Ask for `radius-app-model` to model an app, `radius-app-plan` to plan it for Azure, and `radius-app-complete` to make it ready to deploy. Models that `radius-app-bicep` wrote still render. They deploy as before until a modeling skill updates them, after which **Deploy** asks for the later stages first. `show-radius-type.mjs` now prints a readable card for each type, with each property's description, and saves the full JSON outside the repository.
