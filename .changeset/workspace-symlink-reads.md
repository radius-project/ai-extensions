---
"radius": patch
---

**Security:** Radius no longer reads a workspace file through a symlink that points outside the repository. Deploy now stops with an error when the application model is such a symlink. Deploy also stops when the model is a symlink that does not resolve, for example because its target does not exist, where it used to fall back to the copy on GitHub. Deploy and application graph errors name the refused symlink.
