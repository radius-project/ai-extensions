// The names the aws-eks recipes give the AWS resources they create, pinned to
// the recipe source they come from. The cleanup sweep's selectors, the test
// role's delete scopes, the test fixtures, and the runbook all take their
// prefixes from here, and aws-recipe-names.test.ts checks each of them, so
// none can drift from a recipe again. When a recipe renames what it creates,
// update its entry from the recipe file at a new commit.

export const RECIPE_CONTRIB_REPO = "radius-project/resource-types-contrib";
// resource-types-contrib `main` when these were last checked.
export const RECIPE_CONTRIB_COMMIT = "3cad9c86b1956c79d4ac11c62122bc370a10dda5";

export interface RecipeName {
  // The recipe file, at `commit`.
  readonly path: string;
  readonly commit: string;
  // The line of `path` that names the resource, and its text there.
  readonly line: number;
  readonly expression: string;
}

/** The literal a recipe's name expression starts with, before `${`. */
export function recipePrefix(name: RecipeName): string {
  const match = /^'([a-z]+-)\$\{uniqueString\(/.exec(name.expression);
  if (!match)
    throw new Error(
      `The name expression at ${name.path}:${name.line} doesn't start with a literal prefix.`
    );
  return match[1] ?? "";
}

export const RECIPE_NAMES = {
  mysql: {
    path: "Data/mySqlDatabases/recipes/aws/bicep/aws-rds-mysql.bicep",
    commit: RECIPE_CONTRIB_COMMIT,
    line: 104,
    expression:
      "'mysql-${uniqueString('${eksClusterName}/${namespace}', context.resource.id)}'"
  },
  postgresql: {
    path: "Data/postgreSqlDatabases/recipes/aws/bicep/aws-rds-postgresql.bicep",
    commit: RECIPE_CONTRIB_COMMIT,
    line: 138,
    expression:
      "'postgresql-${uniqueString('${eksClusterName}/${namespace}', context.resource.id)}'"
  },
  sqlserver: {
    path: "Data/sqlServerDatabases/recipes/aws/bicep/aws-rds-sqlserver.bicep",
    commit: RECIPE_CONTRIB_COMMIT,
    line: 110,
    expression:
      "'sqlserver-${uniqueString('${eksClusterName}/${namespace}', context.resource.id)}'"
  },
  mongo: {
    path: "Data/mongoDatabases/recipes/aws/bicep/aws-documentdb-mongo.bicep",
    commit: RECIPE_CONTRIB_COMMIT,
    line: 94,
    expression:
      "'mongo-${uniqueString('${eksClusterName}/${namespace}', context.resource.id)}'"
  },
  redis: {
    path: "Data/redisCaches/recipes/aws/bicep/aws-elasticache-redis.bicep",
    commit: RECIPE_CONTRIB_COMMIT,
    line: 30,
    expression:
      "'redis-${uniqueString('${eksClusterName}/${namespace}', context.resource.id)}'"
  },
  // Still in radius-project/resource-types-contrib#557, at its head.
  search: {
    path: "AI/search/recipes/aws/bicep/aws-opensearch.bicep",
    commit: "8d1666c212ab9506713bbc203f9cf64d34510248",
    line: 41,
    expression:
      "'search-${uniqueString('${eksClusterName}/${namespace}', context.resource.id)}'"
  },
  rabbitmq: {
    path: "Messaging/rabbitMQ/recipes/aws/bicep/aws-mq-rabbitmq.bicep",
    commit: RECIPE_CONTRIB_COMMIT,
    line: 84,
    expression:
      "'rabbitmq-${uniqueString('${region}/${eksClusterName}/${namespace}', context.resource.id)}'"
  },
  // The bucket name goes on: `-${account}-${region}-an`.
  objectstorage: {
    path: "Storage/objectStorage/recipes/aws/bicep/aws-s3-objectstorage.bicep",
    commit: RECIPE_CONTRIB_COMMIT,
    line: 29,
    expression:
      "'objectstorage-${uniqueString('${eksClusterName}/${namespace}', context.resource.id)}-${account}-${region}-an'"
  }
} as const satisfies Record<string, RecipeName>;

/** Each recipe's name prefix, such as `postgresql-`. */
export const RECIPE_PREFIX = Object.fromEntries(
  Object.entries(RECIPE_NAMES).map(([recipe, name]) => [
    recipe,
    recipePrefix(name)
  ])
) as { readonly [K in keyof typeof RECIPE_NAMES]: string };
