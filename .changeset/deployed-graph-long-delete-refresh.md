---
"radius": patch
---

**Fixed:** The Deployed graph page now follows a deploy or delete until it finishes, for up to 30 minutes, and then shows the result, including the graph, without a reload. Before, it stopped checking after 3 minutes, and it never checked again while a running delete had not yet reported its application or while the lookup of its environment's deployment had failed. The page checks every 4 seconds for the first 2 minutes and then once a minute, so a long run does not use more GitHub API requests than necessary.
