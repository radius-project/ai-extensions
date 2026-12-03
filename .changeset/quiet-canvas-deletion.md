---
"radius": patch
---

**Fixed:** Keep Canvas deletion tied to the deployment, workflow attempt, cloud provider, and GitHub account you confirmed. Canvas saves a reservation before dispatch. It lets you clear the reservation after verifying that the original and latest workflow attempts finished or that the original process stopped before it could dispatch a workflow or write a secret. On Linux, Canvas can use kernel boot evidence to recover an unissued reservation after a reboot. If Canvas cannot verify the outcome of an attempted dispatch or secret write, it keeps the reservation and does not retry.
