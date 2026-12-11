---
"radius": patch
---

**Changed:** AWS application and environment deletes now check their target before they start Radius or restore state: the AWS settings, the deploy role's account, EKS access and delete permissions, and permission to save state. A failed check stops the delete with an error that names the problem and the fix, and changes nothing. A delete no longer falls back to the runner's temporary cluster when the AWS role or cluster is missing, and an environment delete keeps its AWS tokens current so a long delete doesn't fail on an expired token. When an environment delete fails, Canvas now names the failed workflow step and links the run.
