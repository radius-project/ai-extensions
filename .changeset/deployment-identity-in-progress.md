---
"radius": patch
---

**Fixed:** While a deploy or delete run is starting or still in progress, the Deployments table shows the application the run was started for and says the run hasn't reported its application yet, instead of "Application identity unavailable" with a message that the identity artifact is missing or expired or that the GitHub deployment couldn't be identified. That message now appears only after a run finishes without one. A delete that has to wait for the run now says nothing was deleted and to try again after the run finishes.
