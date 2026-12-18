---
"radius": patch
---

**Fixed:** Modeling no longer gives an app a managed database or cache that its code can't reach. When a MySQL or PostgreSQL client has no TLS setting, `radius-app-model` sets the database's `tls` to `optional` and says the connection is unencrypted. When the code fixes a service's host or password, or a client of another service can't use TLS, it asks whether to run the service in the cluster or change the source. Without an answer, it runs the service in the cluster. The modeling and deploy repair skills no longer change the app's source without asking.
