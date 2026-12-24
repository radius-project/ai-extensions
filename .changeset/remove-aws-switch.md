---
"radius": minor
---

**Removed:** The `RADIUS_CANVAS_AWS` setting. AWS environments are always on, and starting the extension with `RADIUS_CANVAS_AWS=0` no longer turns them off. That setting also made the canvas rewrite a repository's deploy and delete workflows without their AWS jobs, which stopped AWS deploys and deletes from running; that no longer happens.

If you started the extension with `RADIUS_CANVAS_AWS=0`, the first time you open the canvas after this update it commits to your repository, including the default branch: it adds the three AWS workflow files and updates the deploy, application delete, and environment delete dispatchers to call them. Azure deploys and deletes don't run the AWS files.
