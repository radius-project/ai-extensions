---
"radius": patch
---

**Fixed:** Keep Canvas deletion tied to the deployment, workflow attempt, cloud provider, and GitHub account you confirmed. Canvas saves a reservation before dispatch and lets you clear it after verifying the original workflow finished or the original process stopped before a workflow or secret write could start. If GitHub does not confirm whether the operation started, Canvas keeps the reservation and does not retry.
