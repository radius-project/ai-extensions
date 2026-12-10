---
"radius": minor
---

**Changed:** The Radius canvas models an app for its graph with `radius-app-model` in place of `radius-app-bicep`. When the model on the branch still needs `radius-app-plan` or `radius-app-complete` for the environment's provider, **Deploy** deploys nothing and asks Copilot once to run them, push `.radius/`, and deploy. A model without a recorded stage deploys as before.
