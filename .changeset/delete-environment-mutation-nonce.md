---
"radius": patch
---

**Security:** Deleting an environment now requires the open Radius page's mutation nonce and a same-origin request, like the other destructive canvas actions, so a request that does not come from that page can no longer delete an environment.
