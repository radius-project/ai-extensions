---
"radius": patch
---

**Fixed:** For Azure, the Radius type lookup reads the PostgreSQL Recipe that the `azure-aks` Recipe pack uses since Radius v0.63.0. Before this fix, `radius-app-plan` and `radius-app-complete` reported that deployment readiness was not confirmed for every Azure app with PostgreSQL.
