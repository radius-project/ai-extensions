---
"radius": patch
---

**Fixed:** A deploy or delete that fails before it changes anything, such as a failed preflight check, no longer hides the app that is still running from the previous deploy. The Deployments list keeps showing that app with Delete enabled, plus a note linking to the failed run. This applies to both AWS and Azure.
