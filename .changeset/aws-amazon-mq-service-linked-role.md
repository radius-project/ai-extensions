---
"radius": patch
---

**Added:** AWS environment deploy roles can now create Amazon MQ's service-linked role, which an account's first Amazon MQ broker needs. The larger permission policy means a deploy role now holds about 14 environments instead of about 15.

Environments set up by an earlier build must be set up again to get this permission.
