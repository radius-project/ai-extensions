---
"radius": patch
---

**Fixed:** The Delete environment confirmation now lists every permanent effect. It says the environment's private GHCR state package is deleted, and that Radius deletes the environment's Azure federated credential only when Radius created it for this environment, no other environment uses it, and it has not changed. Before, it did not mention the state package and said the credential was always deleted.
