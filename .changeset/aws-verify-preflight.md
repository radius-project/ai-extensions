---
"radius": patch
---

**Changed:** AWS environment verification now checks the AWS settings, the recipe subnets, and EKS access, and fails with an error that names the problem and the fix. Subnets must be in the cluster's VPC, with one subnet in each of at least two standard availability zones. The EKS cluster must be active, use access entries, be reachable from the runner, and give the deploy role the Kubernetes permissions a deploy needs. A bad setting or subnet set can't be bypassed; rerun environment setup to fix it.
