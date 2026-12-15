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

// The size of a resource loop, from the `copy.count` Bicep compiles. Bicep
// writes a fixed size as an ARM expression over literals and variables, such
// as `[length(variables('names'))]`, `[length(createArray('a', 'b'))]`, or
// `[length(range(0, length(variables('names'))))]`, and a variable built by a
// `for` expression as an entry in `variables.copy`. The evaluator handles the
// functions those forms use, including `flatten`, which a spread compiles to.
// Anything else, such as `parameters(...)`, is a size known only at
// deployment, and the size is null.
type Expression =
  | { kind: "number"; value: number }
  | { kind: "string"; value: string }
  | { kind: "call"; name: string; args: Expression[] };

const UNKNOWN = Symbol("unknown");
const MAX_DEPTH = 32;

// Parses one ARM expression body, or returns null for syntax it doesn't
// support, such as property access or indexing.
function parseExpression(text: string): Expression | null {
  let position = 0;
  const skipSpace = () => {
    while (text[position] === " ") position++;
  };
  const parse = (): Expression | null => {
    skipSpace();
    const rest = text.slice(position);
    const number = /^-?\d+/u.exec(rest);
    if (number !== null) {
      position += number[0].length;
      return { kind: "number", value: Number(number[0]) };
    }
    if (rest.startsWith("'")) {
      let value = "";
      position++;
      for (;;) {
        if (position >= text.length) return null;
        if (text[position] === "'") {
          if (text[position + 1] !== "'") break;
          position++;
        }
        value += text[position];
        position++;
      }
      position++;
      return { kind: "string", value };
    }
    const name = /^[A-Za-z][A-Za-z0-9]*/u.exec(rest);
    if (name === null) return null;
    position += name[0].length;
    if (text[position] !== "(") return null;
    position++;
    const args: Expression[] = [];
    skipSpace();
    if (text[position] === ")") {
      position++;
      return { kind: "call", name: name[0].toLowerCase(), args };
    }
    for (;;) {
      const argument = parse();
      if (argument === null) return null;
      args.push(argument);
      skipSpace();
      if (text[position] === ",") {
        position++;
        continue;
      }
      if (text[position] !== ")") return null;
      position++;
      return { kind: "call", name: name[0].toLowerCase(), args };
    }
  };
  const expression = parse();
  skipSpace();
  return position === text.length ? expression : null;
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

// The script runs this file through Node's type stripping, which allows only
// erasable TypeScript, so this is a closure rather than a class with
// parameter properties.
function loopSizer(variables: JsonObject): (count: unknown) => number | null {
  // A template value: a literal, or an ARM expression in `[...]`.
  const value = (raw: unknown, depth: number): unknown => {
    if (depth > MAX_DEPTH) return UNKNOWN;
    if (typeof raw !== "string") return raw;
    if (!raw.startsWith("[") || raw.startsWith("[[") || !raw.endsWith("]"))
      return raw;
    const expression = parseExpression(raw.slice(1, -1));
    return expression === null ? UNKNOWN : evaluate(expression, depth);
  };

  const variable = (name: unknown, depth: number): unknown => {
    if (typeof name !== "string") return UNKNOWN;
    const copies = variables.copy;
    const copy =
      Array.isArray(copies) ?
        copies.find((entry) => isObject(entry) && entry.name === name)
      : undefined;
    if (isObject(copy)) {
      // A `for` expression's elements don't matter here, only how many.
      const count = value(copy.count, depth + 1);
      return isNonNegativeInteger(count) ?
          Array.from({ length: count }, () => UNKNOWN)
        : UNKNOWN;
    }
    return Object.hasOwn(variables, name) ?
        value(variables[name], depth + 1)
      : UNKNOWN;
  };

  const evaluate = (expression: Expression, depth: number): unknown => {
    if (expression.kind !== "call") return expression.value;
    const args = expression.args.map((argument) => evaluate(argument, depth));
    const [first, second] = args;
    switch (expression.name) {
      case "variables":
        return variable(first, depth);
      case "createarray":
        return args;
      case "range":
        return (
            Number.isInteger(first) &&
              isNonNegativeInteger(second) &&
              args.length === 2
          ) ?
            Array.from(
              { length: second },
              (_, index) => (first as number) + index
            )
          : UNKNOWN;
      case "length":
        return Array.isArray(first) ? first.length : UNKNOWN;
      case "items":
        return isObject(first) ? Object.entries(first) : UNKNOWN;
      case "concat":
        return args.every(Array.isArray) ? args.flat(1) : UNKNOWN;
      // Bicep compiles a spread, `[...a, 'b']`, to flatten(createArray(...)).
      case "flatten":
        return Array.isArray(first) && first.every(Array.isArray) ?
            first.flat(1)
          : UNKNOWN;
      case "take":
      case "skip":
        if (!Array.isArray(first) || !Number.isInteger(second)) return UNKNOWN;
        return expression.name === "take" ?
            first.slice(0, Math.max(0, second as number))
          : first.slice(Math.max(0, second as number));
      default:
        return UNKNOWN;
    }
  };

  return (count) => {
    const size = value(count, 0);
    return isNonNegativeInteger(size) ? size : null;
  };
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
  const loopSize = loopSizer(
    isObject(template) && isObject(template.variables) ? template.variables : {}
  );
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
        const size = loopSize(targetResource.copy.count);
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
