---
"radius": minor
---

**Removed:** The `RADIUS_CANVAS_AWS` setting. AWS environments are always on, and starting the extension with `RADIUS_CANVAS_AWS=0` no longer turns them off. That setting also made the canvas rewrite a repository's deploy and delete workflows without their AWS jobs, which stopped AWS deploys and deletes from running; that no longer happens.
