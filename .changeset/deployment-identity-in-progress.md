---
"radius": patch
---

**Fixed:** While a deploy or delete run is still in progress, the Deployments table shows the application the run was started for and says the run hasn't reported its application yet, instead of "Application identity unavailable" with a message that the identity artifact is missing or expired. That message now appears only after a run finishes without one.
