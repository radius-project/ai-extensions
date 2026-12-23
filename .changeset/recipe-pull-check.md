---
"radius": patch
---

**Fixed:** After `radius_publish_recipe` pushes a Recipe to GHCR, it checks whether the package can be pulled without credentials, as a deploy pulls it. If it cannot, the result names the package and links to its GitHub settings page, so you can make the package public before you deploy instead of finding out when the deploy fails.
