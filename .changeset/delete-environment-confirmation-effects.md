---
"radius": patch
---

**Fixed:** The Delete environment confirmation now says that deletion also permanently deletes the environment's GHCR state package. For Azure, it says Radius deletes only the federated credentials it can prove it created for this environment alone and that are unchanged, and warns in the progress panel about any it keeps. For AWS, it names the IAM items Radius removes from the deploy role and when it keeps them. Before, it did not mention the state package, said the Azure credential was always deleted, and gave an incomplete list of the AWS changes.
