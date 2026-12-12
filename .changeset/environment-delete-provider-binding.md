---
"radius": patch
---

**Security:** Deleting an Azure environment now stops, and keeps its credentials, GitHub environment, and state, if the GitHub environment no longer names Azure when the delete workflow runs. Before, that run could report success without deleting the Radius environment or checking for deployed applications, and cleanup then went ahead.
