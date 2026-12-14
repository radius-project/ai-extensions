---
"radius": patch
---

**Fixed:** Deleting an environment no longer deletes the GHCR state package of an environment set up again with the same name. If a delete stopped after removing the GitHub environment and the environment was set up again, Retry deletion keeps the package and says so. A delete that can't read the repository's environments stops without deleting the package.
