---
"radius": patch
---

**Fixed:** An AWS environment delete that stopped after removing the deploy role's policy can now be finished from any Copilot session. Before, a delete started from another session failed at the delete workflow's EKS access check.
