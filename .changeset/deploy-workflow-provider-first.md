---
"radius": patch
---

**Fixed:** When a deploy publishes its workflows to a branch that doesn't have them yet, the provider workflow is committed before the dispatcher that runs it. A failed commit no longer leaves an invalid deploy workflow on that branch.
