// Routes that would collide on one Gateway. validate-bicep.mjs checks the
// compiled model at every stage.
//
// Every Radius.Compute/routes resource in an Environment attaches to the same
// Gateway. The default Kubernetes Recipe (Compute/routes/recipes/kubernetes in
// radius-project/resource-types-contrib) turns each rule into a PathPrefix
// match on the rule's first `httpPath`, `/` when it has none, and sets the
// route's `hostnames` only when the model gives them. A Gateway accepts one
// route for a given host name and path and rejects the others, so the deploy
// fails with a rule that never receives requests. Gateway API ignores a
// trailing `/` in a PathPrefix, and a route with no host names matches every
// host name.
//
// The check compares only rules whose first match is a plain path. A method,
// header, or query match can keep two rules apart under a Recipe that the
// Environment supplies, so those rules are left to the deploy, which checks
// what the Gateway accepted. Only values the model fixes are compared: a
// resource that is `existing`, conditional, or in a loop, and a path, host
// name, or kind that is an expression, is skipped. Bicep compiles a `for`
// expression on a property to a `copy` entry beside the other properties, so a
// route or match with one is skipped too.

const ROUTES_TYPE = "radius.compute/routes";
const DEPLOYMENTS_TYPE = "microsoft.resources/deployments";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Bicep compiles a string that starts with `[` to `[[`, so only a single `[`
// starts an expression.
function isExpression(value) {
  return (
    typeof value === "string" &&
    value.startsWith("[") &&
    !value.startsWith("[[")
  );
}

function isLiteralString(value) {
  return typeof value === "string" && !isExpression(value);
}

function resourceEntries(resources) {
  if (Array.isArray(resources))
    return resources.map((resource, index) => [String(index), resource]);
  return isPlainObject(resources) ? Object.entries(resources) : [];
}

// Whether the resource is always deployed by this template.
function deployedAlways(resource) {
  if (resource.existing === true || resource.copy !== undefined) return false;
  return !("condition" in resource) || resource.condition === true;
}

function typeOf(resource) {
  return typeof resource.type === "string" ? resource.type.toLowerCase() : "";
}

function normalizedPath(path) {
  return path.replace(/\/+$/u, "") || "/";
}

// Headers or query parameters that are absent or an empty list don't narrow the
// match. Anything else, including an expression, might.
function isPlainPath(match) {
  const unset = (value) =>
    value === undefined || (Array.isArray(value) && value.length === 0);
  return (
    match.copy === undefined &&
    match.httpMethod === undefined &&
    unset(match.httpHeaders) &&
    unset(match.httpQueryParams)
  );
}

function routeRules(symbol, resource) {
  const body = resource.properties?.properties;
  if (!isPlainObject(body) || !Array.isArray(body.rules)) return [];
  if (body.copy !== undefined) return [];
  if ((body.kind ?? "HTTP") !== "HTTP") return [];
  const hostnames = body.hostnames ?? [];
  if (!Array.isArray(hostnames) || !hostnames.every(isLiteralString)) return [];
  const name = resource.properties?.name;
  const route = isLiteralString(name) ? `${symbol} ('${name}')` : symbol;
  const hosts = [...new Set(hostnames.map((host) => host.toLowerCase()))];
  const rules = [];
  body.rules.forEach((rule, index) => {
    const first = Array.isArray(rule?.matches) ? rule.matches[0] : undefined;
    if (!isPlainObject(first) || !isPlainPath(first)) return;
    const path = first.httpPath ?? "/";
    if (!isLiteralString(path)) return;
    rules.push({ route, index, path: normalizedPath(path), hosts });
  });
  return rules;
}

function collectRules(template, parentPath, rules) {
  if (!isPlainObject(template)) return;
  for (const [symbol, resource] of resourceEntries(template.resources)) {
    if (!isPlainObject(resource) || !deployedAlways(resource)) continue;
    const qualified = parentPath ? `${parentPath}.${symbol}` : symbol;
    const type = typeOf(resource);
    if (type === DEPLOYMENTS_TYPE) {
      collectRules(resource.properties?.template, qualified, rules);
    } else if (type === ROUTES_TYPE || type.startsWith(`${ROUTES_TYPE}@`)) {
      rules.push(...routeRules(qualified, resource));
    }
  }
}

// The host names both rules match, [] when neither names any, or null when
// they share none.
function sharedHosts(first, second) {
  if (first.hosts.length === 0 && second.hosts.length === 0) return [];
  const shared = first.hosts.filter((host) => second.hosts.includes(host));
  return shared.length > 0 ? shared : null;
}

function conflictMessage(first, second, hosts) {
  const subject =
    first.route === second.route ?
      `rules ${first.index + 1} and ${second.index + 1} of ${first.route}`
    : `${first.route} and ${second.route}`;
  const where =
    hosts.length === 0 ?
      "with no host name"
    : `for host name ${hosts.map((host) => `'${host}'`).join(", ")}`;
  return (
    `route-conflict: ${subject} both route path '${first.path}' ${where}. ` +
    "All routes share one Gateway, which sends those requests to only one of them. " +
    "Give one route the distinct path or host name that the app's deployment files give it; " +
    "if they give none, ask the user how clients tell the workloads apart, and do not invent one. " +
    "If both send to the same container and port, use one route that keeps every host name. " +
    "Routes belong to radius-app-model: in a later stage, abort and report this for Stage 1."
  );
}

export function routeConflictProblems(template) {
  const rules = [];
  collectRules(template, "", rules);
  const problems = [];
  const reported = new Set();
  for (let i = 0; i < rules.length; i++) {
    for (let j = i + 1; j < rules.length; j++) {
      const first = rules[i];
      const second = rules[j];
      if (first.path !== second.path) continue;
      const hosts = sharedHosts(first, second);
      if (hosts === null) continue;
      const message = conflictMessage(first, second, hosts);
      if (reported.has(message)) continue;
      reported.add(message);
      problems.push(message);
    }
  }
  return problems;
}
