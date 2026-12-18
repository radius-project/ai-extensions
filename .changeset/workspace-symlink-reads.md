---
"radius": patch
---

**Security:** Radius no longer reads a workspace file through a symlink that resolves outside the repository. Deploy refuses such an application model with an error, as the application graph already does, and model change detection and session startup no longer read the linked file.
