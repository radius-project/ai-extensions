# Naming Conventions

| Element                              | Convention                                  | Example                               |
|--------------------------------------|---------------------------------------------|---------------------------------------|
| Bicep symbolic name                  | camelCase, descriptive                      | `todoApp`, `mysqlDb`, `todoContainer` |
| Data store symbolic name             | `<engine>` + role suffix, camelCase         | `mysqlDb`, `postgresDb`, `redisCache` |
| Secret symbolic name                 | `<engine>Secret` or `appSecrets`, camelCase | `appSecrets`                          |
| Resource `name` property             | kebab-case, matches app/repo name           | `'todo-list-app'`, `'my-database'`    |
| Connection keys                      | lowercase, engine + role                    | `mysqldb`, `postgresdb`, `rediscache` |
| Application name                     | kebab-case, matches repository name         | `'todo-list-app'`                     |
| Container keys (in `containers` map) | camelCase, describes the container role     | `todo`, `frontend`, `api`             |
| Port keys (in `ports` map)           | camelCase, describes the protocol/use       | `web`, `http`, `grpc`                 |
| Volume keys (in `volumes` map)       | camelCase, describes the data               | `data`, `cache`, `secrets`            |

## Rules

- Bicep symbolic names (left side of `=`) are always camelCase
- Resource `name` properties (string values) are always kebab-case
- Map keys inside `containers`, `ports`, and `volumes` are camelCase; `connections` keys are lowercase (engine + role)
- Never use spaces, underscores, or special characters in any name
- Explicit deployment-contract names and parameters take precedence over defaults. Preserve a documented resource-name parameter when a target Environment Recipe or verification couples it to a provider resource with naming or uniqueness constraints.
- A [fixed peer hostname](runtime-contract.md#fixed-peer-hostnames) in the selected image is a runtime constraint, not a naming preference. Choose resource names and container keys only after proving how the exact selected Recipe maps them to DNS names. Default app/repo-based resource names and container-role keys can change to satisfy that mapping, but all names must still meet the selected Recipe's constraints. Preserve explicit deployment-contract names; when they conflict with a fixed hostname and no consumed override exists, report the incompatibility and stop rather than changing the Recipe naming rule or publishing a broken model.

## Deterministic naming rules

These rules eliminate ambiguity. Apply them exactly. Explicit profile-required names take precedence, as [SKILL.md](../SKILL.md#deterministic-naming-rules) describes.

### Symbolic names (left side of `=` in Bicep)

| Resource                          | Symbolic name                                                                                                                                                                    |
|-----------------------------------|----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Application                       | `<shortName>App` where `<shortName>` is the app name without hyphens, camelCase (e.g., `todo-list-app` → `todoApp`)                                                              |
| Container                         | `<serviceName>Container` — service short name camelCase; single-container apps use `<shortName>Container` (e.g., `todoContainer`)                                                |
| Container image                   | `<serviceName>Image` (e.g., `todoImage`)                                                                                                                                         |
| Data store (database/cache/queue) | `<engine>` + role suffix, camelCase: `mysqlDb`, `postgresDb`, `neo4jDb`, `redisCache`. Multiple of the same engine: prefix with the source store name (e.g., `ordersPostgresDb`) |
| Data store secret                 | `<engine>Secret` when the type's schema defines a secret-reference credential property; app secrets use `appSecrets`                                                             |
| Route                             | `<serviceName>Route` (e.g., `todoRoute`)                                                                                                                                         |

### Resource `name` properties (string values in Bicep)

| Resource          | Name value                                                                                                                             |
|-------------------|----------------------------------------------------------------------------------------------------------------------------------------|
| Application       | Repository name in kebab-case (e.g., `'todo-list-app'`)                                                                                |
| Container         | Service name in kebab-case; single-container apps use the app name (e.g., `'todo-list-app'`)                                           |
| Container image   | `'<service-name>-image'` (e.g., `'todo-list-app-image'`)                                                                               |
| Data store        | Engine short name in kebab-case (`'mysql'`, `'postgres'`, `'neo4j'`, `'redis'`); multiple of the same engine use the source store name |
| Data store secret | `'<engine>-secret'` (when the schema defines a secret-reference credential property); app secrets `'app-secrets'`                      |

### Connection keys

| Connection | Key                                                                                                                                        |
|------------|--------------------------------------------------------------------------------------------------------------------------------------------|
| Data store | Engine + role, lowercase: `mysqldb`, `postgresdb`, `neo4jdb`, `rediscache`. Multiple of the same engine: prefix with the source store name |

### Other fixed values

| Field                              | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
|------------------------------------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Provisioned service username       | The username a provisioned data store or broker is created with, such as `username` on `Radius.Data/mySqlDatabases` or `Radius.Messaging/rabbitMQ`. Usually `myadmin`. When an existing `.radius/app.bicep` already sets it on the same resource, keep that value, whether the run is a refresh or a regenerate. Set it on the resource and give every consumer the same value from one source. See [Provisioned service usernames](secrets-handling.md#provisioned-service-usernames). |
| Data store `database` name         | Derived from source (e.g., `MYSQL_DATABASE`/`POSTGRES_DB`, or the database segment of a connection string). If the data store type's resolved Recipe meets the applicability check in [azure-provider-value-rules.md](azure-provider-value-rules.md), the database name must also satisfy those rules. Do not rename a source-required database to make it pass.                                                                                                                        |
| Data store `version`               | Derived from source (e.g., the image tag `mysql:8.0` → `'8.0'`)                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Container key in `containers` map  | Service short name camelCase (single-container: derived from app, e.g., `todo`)                                                                                                                                                                                                                                                                                                                                                                                                         |
| Port key in `ports` map            | `web` for the primary HTTP port; additional ports derive from protocol/use (`http`, `grpc`)                                                                                                                                                                                                                                                                                                                                                                                             |
| `build.source` for containerImages | Repo git URL pinned to the modeled checkout: `git::https://github.com/<org>/<repo>.git//<subdir>?ref=<checked-out-sha-or-explicit-immutable-tag>` (`//<subdir>` only when the Dockerfile isn't at the repo root)                                                                                                                                                                                                                                                                        |
