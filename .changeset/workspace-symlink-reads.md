---
"radius": patch
---

**Security:** Radius no longer reads a workspace file through a symlink that resolves outside the repository. It refuses the file and reports an error, as the application graph already does, so the deploy model check, model change detection, and session startup cannot read files elsewhere on your machine.
