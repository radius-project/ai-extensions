---
"radius": patch
---

**Fixed:** Radius releases stalled authoring requests when saved source changes. Cancelled runs show a stopped status and offer Refresh in the Modeled and Planned views without clearing an existing graph. Radius also avoids duplicate refreshes while Git stages the model and publishes queued recipes from the checkout where they were requested.
