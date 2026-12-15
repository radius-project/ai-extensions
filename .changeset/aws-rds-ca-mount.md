---
"radius": patch
---

**Fixed:** On AWS, apps that use MySQL, PostgreSQL, SQL Server, or MongoDB now verify TLS with the Amazon RDS CA. Completing the model mounts the CA that each database's Recipe stores and points the client at it, instead of adding a CA parameter that deploy filled with random characters. The model check fails a missing mount or an invented CA parameter.

**Fixed:** A deploy no longer fails when the environment stores a parameter that the model no longer declares. The deploy skips it with a notice.
