---
"radius": patch
---

**Fixed:** `promote-app-model.mjs --begin` now prints the canonical staging directory when it creates `.radius` under a symlinked path, such as macOS's `/tmp` or `/var`, so publishing or aborting that run no longer refuses the path it printed.
