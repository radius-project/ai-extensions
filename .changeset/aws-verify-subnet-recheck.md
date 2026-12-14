---
"radius": patch
---

**Fixed:** AWS credential verification no longer passes without checking the environment's subnets when a brief AWS error kept it from reading the EKS cluster. It now checks the subnets again after the EKS access check passes. When Kubernetes refuses the deploy role and kubectl's error has no `Error from server` or `error:` line, the message now shows the full error instead of an empty quote.
