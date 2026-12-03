---
"radius": patch
---

**Fixed:** Keep Canvas deletion tied to the deployment, cloud provider, and GitHub account you confirmed. The workflow rechecks force-delete evidence before touching cloud resources. On the same machine, Canvas blocks new deploys and deletes for an environment while an earlier dispatch is unresolved. If GitHub explicitly rate-limits a delete, you can retry after the limit clears.
