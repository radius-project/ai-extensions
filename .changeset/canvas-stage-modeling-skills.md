---
"radius": minor
---

**Changed:** The Radius canvas models an app for its graph with `radius-app-model` in place of `radius-app-bicep`. When the model still needs `radius-app-plan` or `radius-app-complete` for the environment's provider, **Deploy** deploys nothing, says that the app is not ready to deploy yet, and asks Copilot in the session to make it ready. Copilot leaves the files uncommitted. Commit and push `.radius/`, then click **Deploy** again. For a model on another branch, **Deploy** says what to ask Copilot in a session on that branch. When you deploy from the chat, `radius_deploy` names the skills to run. A model without a recorded stage deploys as before. When the graph finds a stale model, the refresh now updates the existing model from the current source instead of writing a new one, so the model keeps its earlier names and choices.
