---
"radius": minor
---

**Changed:** The Radius canvas models an app for its graph with `radius-app-model` in place of `radius-app-bicep`. When the model still needs `radius-app-plan` or `radius-app-complete` for the environment's provider, **Deploy** deploys nothing and asks Copilot to run them in the session. Copilot leaves the files uncommitted. Commit and push `.radius/`, then click **Deploy** again. For a model on another branch, **Deploy** names the skills to run. A model without a recorded stage deploys as before.
