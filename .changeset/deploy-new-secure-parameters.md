---
"radius": patch
---

**Fixed:** Deploying a model that adds a `@secure()` parameter, such as a MongoDB password, to an environment that was already deployed no longer fails for a missing parameter. Before it starts the deploy, the extension now generates and stores each secure parameter the environment doesn't have yet as its own `RADIUS_PARAM_<NAME>` environment secret, and never changes one that is already stored. The deploy workflow passes these only to the secure parameters the model declares, and a value in `RADIUS_DEPLOY_PARAMS` still wins. On an environment this version deploys, deploys from older Radius Canvas versions stop for a missing parameter instead of replacing stored values, so update Canvas everywhere that deploys to it.
