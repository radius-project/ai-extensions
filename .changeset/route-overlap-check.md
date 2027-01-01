---
"radius": patch
---

**Fixed:** The model check now rejects routes that claim the same requests, such as two front ends that both use the path `/` with no host name. All routes share one Gateway, which sends those requests to only one route, so the other front end stopped answering without any error. The check names the routes and asks for the path or host name that the app's deployment files give each workload.
