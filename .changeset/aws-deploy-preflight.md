---
"radius": patch
---

**Changed:** An AWS deploy now checks its target before it starts Radius or restores state: the AWS settings, the recipe subnets, EKS access, the deploy role's account, and permission to save state. It fails with an error that names the problem and the fix, and changes nothing. It no longer falls back to the runner's temporary cluster when the AWS role or cluster is missing. `RADIUS_DEPLOY_PARAMS` must be exactly one JSON object, and a command override must be one command or one JSON array of commands; an invalid value now stops the deploy instead of being ignored.
