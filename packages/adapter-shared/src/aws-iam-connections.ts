import { parse } from "yaml";

// On AWS, a resource that apps reach with IAM credentials returns the policy
// they need in its `awsIamPolicy` property. The `aws-eks` containers Recipe
// adds that policy to a container's EKS Pod Identity role only for resources
// in the container's `connections`. A container that reaches the resource
// through a reference or `dependsOn` alone deploys, and its role denies the
// call.
export const AWS_IAM_POLICY_PROPERTY = "awsIamPolicy";

// The predefined types whose `aws-eks` Recipes, at the pack commit that
// AWS_EKS_RECIPE_PACK in @radius-project/core pins, return `awsIamPolicy`:
// Amazon S3, Amazon Bedrock, and Amazon OpenSearch Service. Listed here
// because the Radius release that modeling resolves types from can predate the
// schemas that declare the property, while the AWS deploy uses Radius edge.
export const AWS_EKS_IAM_POLICY_TYPES: readonly string[] = [
  "Radius.AI/models",
  "Radius.AI/search",
  "Radius.Storage/objectStorage"
];

const CONTAINERS_TYPE = "Radius.Compute/containers@";

// A `dependsOn` entry for one instance of a resource loop, such as
// `[format('buckets[{0}]', 1)]`.
const LOOP_INSTANCE =
  /^\[format\('([A-Za-z_][A-Za-z0-9_]*)\[\{0\}\]', (.+)\)\]$/u;

// What `<symbol>.id` and `<symbol>[<index>].id` compile to.
const REFERENCE_ID = /^\[reference\((.+)\)\.id\]$/u;
const QUOTED_SYMBOL = /^'([A-Za-z_][A-Za-z0-9_]*)'$/u;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function typeName(type: unknown): string | null {
  return typeof type === "string" ? type.split("@")[0] : null;
}

/**
 * The custom types in a `custom-types.yaml` whose schema, in any API version,
 * declares `awsIamPolicy`. Throws when the file is not the shape the custom
 * type extension compiles, so a check never passes on a file it misread.
 */
export function customTypesWithAwsIamPolicy(text: string): string[] {
  let document: unknown;
  try {
    document = parse(text);
  } catch (error) {
    throw new Error(
      `custom-types.yaml is not valid YAML: ${(error as Error).message}`,
      { cause: error }
    );
  }
  if (
    !isObject(document) ||
    typeof document.namespace !== "string" ||
    !isObject(document.types)
  ) {
    throw new Error("custom-types.yaml has no namespace string and types map.");
  }
  const found: string[] = [];
  for (const [name, type] of Object.entries(document.types)) {
    const versions = isObject(type) ? type.apiVersions : undefined;
    if (!isObject(versions)) {
      throw new Error(`custom-types.yaml type "${name}" has no apiVersions.`);
    }
    const declares = Object.values(versions).some((version) => {
      const properties =
        isObject(version) && isObject(version.schema) ?
          version.schema.properties
        : undefined;
      return isObject(properties) && AWS_IAM_POLICY_PROPERTY in properties;
    });
    if (declares) found.push(`${document.namespace}/${name}`);
  }
  return found;
}

/**
 * The resolved types, keyed `<type>@<version>` with their property names, that
 * declare `awsIamPolicy`.
 */
export function resolvedTypesWithAwsIamPolicy(
  types: Readonly<Record<string, Readonly<Record<string, boolean>>>>
): string[] {
  return Object.entries(types)
    .filter(([, properties]) => AWS_IAM_POLICY_PROPERTY in properties)
    .map(([key]) => key.split("@")[0]);
}

export interface MissingAwsIamConnection {
  // The container's symbolic name in the compiled template.
  container: string;
  // The symbolic name of the resource it uses.
  target: string;
  // How the model names that resource: `bucket` or `buckets[1]`.
  reference: string;
  // A connection name for it: `bucket` or `buckets1`.
  connection: string;
  // Whether the container uses every instance of a resource loop.
  everyInstance: boolean;
  // Whether that loop's size is known only at deployment, such as a loop over
  // a parameter, so the check cannot tell which instances need a connection.
  uncountedLoop: boolean;
}

// The size of a resource loop, from the count Bicep compiles: a number,
// `[length(range(<start>, <count>))]`, `[length(variables('<name>'))]` for an
// array variable, or `[length(createArray(...))]` for an array literal. Null
// for a size known only at deployment, such as a parameter's length.
const RANGE_COUNT = /^\[length\(range\(\s*-?\d+\s*,\s*(\d+)\s*\)\)\]$/u;
const VARIABLE_COUNT = /^\[length\(variables\('([^']+)'\)\)\]$/u;
const ARRAY_COUNT = /^\[length\(createArray\((.*)\)\)\]$/u;

function topLevelArguments(text: string): number {
  if (text.trim() === "") return 0;
  let depth = 0;
  let quoted = false;
  let count = 1;
  for (const character of text) {
    if (character === "'") quoted = !quoted;
    else if (quoted) continue;
    else if (character === "(" || character === "[") depth++;
    else if (character === ")" || character === "]") depth--;
    else if (character === "," && depth === 0) count++;
  }
  return count;
}

function loopSize(count: unknown, variables: JsonObject): number | null {
  if (typeof count === "number") return Number.isInteger(count) ? count : null;
  if (typeof count !== "string") return null;
  const range = RANGE_COUNT.exec(count);
  if (range !== null) return Number(range[1]);
  const variable = VARIABLE_COUNT.exec(count)?.[1];
  if (variable !== undefined) {
    const value = variables[variable];
    return Array.isArray(value) ? value.length : null;
  }
  const array = ARRAY_COUNT.exec(count)?.[1];
  return array === undefined ? null : topLevelArguments(array);
}

function finding(
  container: string,
  target: string,
  index: string | null,
  loop: "none" | "counted" | "uncounted" = "none"
): MissingAwsIamConnection {
  return {
    container,
    target,
    reference: index === null ? target : `${target}[${index}]`,
    connection:
      index !== null && /^\d+$/u.test(index) ? `${target}${index}` : target,
    everyInstance: loop !== "none",
    uncountedLoop: loop === "uncounted"
  };
}

// The `dependsOn` forms that a connection source covers: a resource, or one
// instance of a resource loop.
function connectedDependencies(container: JsonObject): Set<string> {
  const covered = new Set<string>();
  const properties =
    isObject(container.properties) ? container.properties.properties : null;
  const connections = isObject(properties) ? properties.connections : null;
  if (!isObject(connections)) return covered;
  for (const connection of Object.values(connections)) {
    const source = isObject(connection) ? connection.source : null;
    const inner =
      typeof source === "string" ? REFERENCE_ID.exec(source)?.[1] : undefined;
    if (inner === undefined) continue;
    const symbol = QUOTED_SYMBOL.exec(inner)?.[1];
    if (symbol !== undefined) {
      covered.add(symbol);
      continue;
    }
    const loop = LOOP_INSTANCE.exec(`[${inner}]`);
    if (loop !== null) covered.add(`[${inner}]`);
  }
  return covered;
}

/**
 * Each container in a compiled model that uses a resource of one of `iamTypes`
 * without a connection to it. Only top-level resources are checked, like the
 * other connection checks: the modeling stages do not write modules.
 */
export function missingAwsIamConnections(
  template: unknown,
  iamTypes: ReadonlySet<string>
): MissingAwsIamConnection[] {
  const resources =
    isObject(template) && isObject(template.resources) ?
      template.resources
    : {};
  const variables =
    isObject(template) && isObject(template.variables) ?
      template.variables
    : {};
  const missing: MissingAwsIamConnection[] = [];
  for (const [container, resource] of Object.entries(resources)) {
    if (
      !isObject(resource) ||
      typeof resource.type !== "string" ||
      !resource.type.startsWith(CONTAINERS_TYPE) ||
      !Array.isArray(resource.dependsOn)
    ) {
      continue;
    }
    const covered = connectedDependencies(resource);
    for (const dependency of resource.dependsOn) {
      if (typeof dependency !== "string" || covered.has(dependency)) continue;
      const loop = LOOP_INSTANCE.exec(dependency);
      const target = loop?.[1] ?? dependency;
      const targetResource = resources[target];
      if (!isObject(targetResource)) continue;
      const type = typeName(targetResource.type);
      if (type === null || !iamTypes.has(type)) continue;
      if (loop === null && isObject(targetResource.copy)) {
        // A dependency on a whole loop uses every instance, so each one needs
        // its own connection.
        const size = loopSize(targetResource.copy.count, variables);
        if (size === null) {
          missing.push(finding(container, target, "0", "uncounted"));
          continue;
        }
        const uncovered = [...Array(size).keys()].find(
          (index) => !covered.has(`[format('${target}[{0}]', ${index})]`)
        );
        if (uncovered === undefined) continue;
        missing.push(finding(container, target, String(uncovered), "counted"));
        continue;
      }
      missing.push(finding(container, target, loop?.[2] ?? null));
    }
  }
  return missing;
}
