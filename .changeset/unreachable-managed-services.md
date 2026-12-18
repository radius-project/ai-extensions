---
"radius": patch
---

**Fixed:** Modeling no longer gives an app a managed database or cache that its code can't reach. When a MySQL or PostgreSQL client can't use TLS, `radius-app-model` sets the database's `tls` to `optional` and says the connection is unencrypted. On Azure, whose database Recipes make the server reachable from the internet, `radius-app-plan` stops and asks you to run the database in the cluster or change the source. When the code fixes a service's host or password, or a Redis, MongoDB, or SQL Server client can't use TLS, `radius-app-model` asks whether to run the service in the cluster or change the source, and runs it in the cluster when nobody answers. The modeling and deploy repair skills no longer change the app's source without asking.
