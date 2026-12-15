---
"radius": patch
---

**Fixed:** An AWS environment delete that skips the delete workflow, because an earlier delete already deleted the Radius environment, now checks again once it holds the deploy role's lock. If a setup in another session restored the environment in between, the delete runs the workflow and its check for deployed applications instead of removing the restored environment. Retry deletion checks the same way, including a Retry after the GitHub environment delete failed, and runs the workflow again when the delete stopped before it recorded itself.
