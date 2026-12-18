---
"radius": patch
---

**Fixed:** Deleting an AWS environment, or exiting an AWS setup that didn't finish, now removes the deploy role's access entry on the EKS cluster when the repository's other environments on that cluster use different deploy roles. Before, Radius kept the entry whenever any other environment used the cluster. It still keeps the entry while another environment on the cluster uses the same role or has an `AWS_ROLE_ARN` Radius can't read, and while the role's trust still lets in an environment on that cluster that uses another role.
