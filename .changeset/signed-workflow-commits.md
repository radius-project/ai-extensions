---
"radius": patch
---

**Fixed:** Radius now creates its workflow commits through GitHub's signed-commit API, so environment setup, deploy, and application delete commits show as Verified, and branches that require signed commits accept them. Setup on a repository with no commits now stops before it changes anything and asks you to push an initial commit first.
