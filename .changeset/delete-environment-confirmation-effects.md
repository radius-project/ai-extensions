---
"radius": patch
---

**Fixed:** The Delete environment confirmation now lists every permanent effect. It says the environment's private GHCR state package is deleted, and that Radius deletes the environment's Azure federated credentials only when it can prove it created them for this environment alone and they have not changed. Before, it did not mention the state package and said the credential was always deleted.
