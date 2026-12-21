---
"radius": patch
---

**Security:** Radius no longer reads a workspace file through a symlink that resolves outside the repository. Deploy refuses such an application model with an error, as the application graph already does. Deploy also stops with an error, where it used to deploy the copy on GitHub, when the model is a symlink whose target does not exist or when Radius cannot resolve the repository folder. Errors for a refused symlink now name the symlink. Model change detection and session startup no longer read the linked file, and a refused `.radius/app.bicep` still loads Radius guidance at session startup.
