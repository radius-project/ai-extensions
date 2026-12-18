---
"radius": patch
---

**Fixed:** The Deployed graph page keeps checking a deployment that is deploying or deleting until it finishes, for up to 30 minutes, instead of stopping after 3 minutes and showing "Deleting…" until you reload the page. It checks every 4 seconds for the first 2 minutes and then once a minute, so a long delete does not use more GitHub API requests than necessary.
