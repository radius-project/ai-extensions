---
"radius": minor
---

**Added:** `radius-app-model` writes a `Radius.Security/secrets` resource named `<database>-mongodb-credentials` for each MongoDB database, with its `password` key from a `@secure()` parameter, and makes the database depend on it. The MongoDB Recipes for AWS and Kubernetes read the administrator password from this secret, so a model no longer needs a hand-made Kubernetes Secret before it deploys a MongoDB database on AWS. `validate-bicep.mjs` fails a model that lacks the secret, its secure parameter, or the `dependsOn`, at every stage.
