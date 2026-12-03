---
"radius": patch
---

**Fixed:** Keep Canvas deletion tied to the deployment, workflow attempt, cloud provider, and GitHub account you confirmed. The workflow refuses to delete if that run was retried after confirmation and rechecks force-delete evidence before touching cloud resources. Canvas saves a reservation before dispatch so an unresolved run can block another deploy or delete after a restart. If GitHub explicitly rate-limits a delete, you can retry after the limit clears.
