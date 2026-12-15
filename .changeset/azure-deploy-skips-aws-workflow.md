---
"radius": patch
---

**Fixed:** An Azure deploy no longer tries to add the AWS deploy workflow to the deploy branch when that branch's workflows don't use it. On a protected branch, this removes a warning that said the dispatch would fail.
