---
"radius": patch
---

**Fixed:** A deploy now fails when the Gateway rejects one of the app's routes, for example because another app already routes the same path with no host name, instead of reporting success while the route never receives requests. The error and the route's node in the canvas name the rejected route and the route that likely holds its path. App modeling also rejects two routes in one model that use the same path and host name.
