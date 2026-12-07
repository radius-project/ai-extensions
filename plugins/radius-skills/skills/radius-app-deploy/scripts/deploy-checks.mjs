// The Stage 3 checks that deploy.mjs runs: a comparison with the model that
// the run started from, which lets only Stage 3 settings change, the wiring of
// each container's environment, credentials and @secure() parameters, image
// builds, and provider username rules.

import {
  declarationChanges,
  declarationsUsed,
  dependencyOf,
  resourcesOf,
  templateValue,
  typeOf
} from "./bicep.mjs";

const SECRET_TYPE = "Radius.Security/secrets";
const CONTAINERS_TYPE = "Radius.Compute/containers";
const REGISTRY_SECRET = "radius-ghcr-registry-creds";
// Properties that Stage 3 owns. A value under one of them may change.
export const STAGE_3_KEYS = new Set([
  "env",
  "command",
  "args",
  "readinessProbe",
  "livenessProbe",
  "volumeMounts",
  "workingDir",
  "resources",
  "username",
  "password",
  "platforms",
  "connections",
  "volumes",
  "secrets"
]);
const OWNER = "Stage 1 and Stage 2 own this value.";
// Azure administrator username rules, from the Azure documentation for each service.
const USERNAME_RULES = {
  "Radius.Data/postgreSqlDatabases": {
    rule: "1 to 63 ASCII letters or digits, not azure_superuser, azure_pg_admin, azuresu, admin, administrator, root, guest, or public, and not starting with pg_",
    ok: (v) =>
      /^[A-Za-z0-9]{1,63}$/.test(v) &&
      ![
        "azure_superuser",
        "azure_pg_admin",
        "azuresu",
        "admin",
        "administrator",
        "root",
        "guest",
        "public"
      ].includes(v.toLowerCase())
  },
  "Radius.Data/mySqlDatabases": {
    rule: "1 to 32 characters, not azure_superuser, admin, administrator, root, guest, sa, or public",
    ok: (v) =>
      v.length >= 1 &&
      v.length <= 32 &&
      ![
        "azure_superuser",
        "admin",
        "administrator",
        "root",
        "guest",
        "sa",
        "public"
      ].includes(v)
  },
  "Radius.Data/sqlServerDatabases": {
    rule: "1 to 128 characters, not admin, administrator, sa, root, dbmanager, loginmanager, dbo, guest, or public, in any case",
    ok: (v) =>
      v.length >= 1 &&
      v.length <= 128 &&
      ![
        "admin",
        "administrator",
        "sa",
        "root",
        "dbmanager",
        "loginmanager",
        "dbo",
        "guest",
        "public"
      ].includes(v.toLowerCase())
  }
};

const isObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const nameOf = (resource, symbol) => resource?.properties?.name ?? symbol;
const describe = (value) =>
  value === undefined ? "nothing" : JSON.stringify(value);

/** Connections between resources other than the application and secrets. */
export function edges(template) {
  const resources = template?.resources ?? {};
  const skip = (r) =>
    !r || typeOf(r) === SECRET_TYPE || typeOf(r) === "Radius.Core/applications";
  const result = new Set();

  for (const [symbol, resource] of resourcesOf(template))
    for (const entry of resource.dependsOn ?? []) {
      const { symbol: dependency, label } = dependencyOf(entry);

      if (!skip(resource) && !skip(resources[dependency]))
        result.add(
          `${nameOf(resource, symbol)} -> ${label ?? nameOf(resources[dependency], dependency)}`
        );
    }

  return result;
}

/** Each leaf value of `value` that Stage 1 or Stage 2 owns, by path. */
function ownedLeaves(value, prefix = "", out = new Map()) {
  if (value && typeof value === "object")
    for (const [key, child] of Object.entries(value)) {
      if (!STAGE_3_KEYS.has(key))
        ownedLeaves(child, prefix ? `${prefix}.${key}` : key, out);
    }
  else out.set(prefix, value);

  return out;
}

/**
 * The problems with the changes from the start model `before` to `after`.
 * Stage 3 adds and removes no resource other than secrets, and changes no
 * value that Stage 1 or Stage 2 owns: no property outside STAGE_3_KEYS, no
 * condition or copy loop, no variable or parameter default that one of those
 * reads, no connection, and no username that the start model sets, because an
 * existing server cannot rename its admin login.
 */
export function stageChanges(before, after) {
  const problems = [];
  const resources = after.resources ?? {};
  const owned = [];

  for (const [symbol, resource] of resourcesOf(before)) {
    if (typeOf(resource) === SECRET_TYPE) continue;
    const now = resources[symbol];

    if (!now) {
      problems.push(
        `${symbol} was removed. Fix: restore it. Stage 3 removes no resources; if the app does not need it, tell the user to correct the model with Stage 1.`
      );
      continue;
    }
    // dependsOn is compared as connections below.
    const was = ownedLeaves(resource.properties);
    const is = ownedLeaves(now.properties);

    owned.push(...was.values(), resource.condition, resource.copy);

    for (const [leaf, value] of was)
      if (JSON.stringify(is.get(leaf)) !== JSON.stringify(value))
        problems.push(
          `${symbol}: ${leaf} changed from ${describe(value)} to ${describe(is.get(leaf))}. Fix: restore it. ${OWNER}`
        );

    for (const [leaf, value] of is)
      if (!was.has(leaf))
        problems.push(
          `${symbol}: ${leaf} was added as ${JSON.stringify(value)}. Fix: remove it. ${OWNER} If the app needs it, tell the user to add it with Stage 1.`
        );

    for (const key of ["condition", "copy"])
      if (JSON.stringify(resource[key]) !== JSON.stringify(now[key]))
        problems.push(
          `${symbol}: ${key} changed from ${describe(resource[key])} to ${describe(now[key])}. Fix: restore it. Stage 1 decides whether and how many times a resource deploys.`
        );
    const username = templateValue(
      before,
      resource.properties?.properties?.username
    );
    const kept = templateValue(after, now.properties?.properties?.username);

    if (username !== undefined && kept !== username)
      problems.push(
        `${symbol}: the username was '${username}' and is now ${kept === undefined ? "a value that the template does not fix" : `'${kept}'`}. Fix: keep '${username}'. An existing server cannot rename its admin login.`
      );
  }

  for (const [symbol, resource] of resourcesOf(after))
    if (!before.resources?.[symbol] && typeOf(resource) !== SECRET_TYPE)
      problems.push(
        `${symbol} (${typeOf(resource)}) was added. Fix: remove it. Stage 3 adds only secrets; if the app needs it, tell the user to add it with Stage 1.`
      );
  const [startEdges, endEdges] = [edges(before), edges(after)];

  for (const edge of endEdges)
    if (!startEdges.has(edge))
      problems.push(
        `New connection ${edge}. Fix: remove the reference. Stage 3 adds no connections; if the app needs it, tell the user to add it with Stage 1.`
      );

  for (const edge of startEdges)
    if (!endEdges.has(edge))
      problems.push(
        `Connection ${edge} is gone. Fix: keep a reference, a connection, or dependsOn for it.`
      );

  problems.push(
    ...declarationChanges(before, after, declarationsUsed(before, owned), OWNER)
  );

  return problems;
}

/** The containers of each Radius.Compute/containers resource, as [symbol, key, container]. */
function containersOf(template) {
  return resourcesOf(template)
    .filter(([, resource]) => typeOf(resource) === CONTAINERS_TYPE)
    .flatMap(([symbol, resource]) =>
      Object.entries(resource.properties?.properties?.containers ?? {})
        .filter(
          ([, container]) => isObject(container) && isObject(container.env)
        )
        .map(([key, container]) => [symbol, key, container])
    );
}

/** The plain values of an env map, by name. */
function plainValues(env) {
  return new Map(
    Object.entries(env)
      .filter(([, entry]) => isObject(entry) && "value" in entry)
      .map(([name, entry]) => [name, entry.value])
  );
}

/** The text that a template value deploys, or the expression itself when the template does not fix it. */
function textOf(template, value) {
  return templateValue(template, value) ?? value;
}

// Everything between $( and the first ) is a name, as the kubelet reads it.
const RUNTIME_VARIABLE = /(\$*)\$\(([^)]*)\)/gu;

/** The names that a value reads with $(NAME). Kubernetes reads $$ as a literal $, so $$(NAME) reads nothing. */
function expandedNames(value) {
  return new Set(
    [...String(value).matchAll(RUNTIME_VARIABLE)]
      .filter(([, dollars]) => dollars.length % 2 === 0)
      .map(([, , name]) => name)
  );
}

// The containers Recipe sets the variables in the order of their names. A
// check counts an order only when it is the same in every letter case, so it
// never refuses a model that deploys.
const sortsBefore = (a, b) =>
  a < b &&
  a.toUpperCase() < b.toUpperCase() &&
  a.toLowerCase() < b.toLowerCase();
const setAtOrAfter = (a, b) => a === b || sortsBefore(b, a);

/**
 * A problem for each plain env value that reads $(NAME) of a plain value that
 * the containers Recipe sets at or after it. The Recipe sets secret-backed
 * variables first, then plain values in the order of their names, and
 * Kubernetes replaces $(NAME) only with a variable that comes earlier.
 */
export function runtimeVariableProblems(template) {
  const problems = [];

  for (const [symbol, key, container] of containersOf(template)) {
    const values = plainValues(container.env);

    for (const [name, raw] of values)
      for (const read of expandedNames(textOf(template, raw)))
        if (values.has(read) && setAtOrAfter(read, name))
          problems.push(
            `${symbol}: env ${name} on ${key} reads $(${read}), which the containers Recipe sets ${read === name ? "as this same variable" : "after it"}, so Kubernetes never replaces it. Fix: ${read === name ? "do not let a variable read itself" : `set ${read} with valueFrom.secretKeyRef, which the Recipe sets before every plain value; if the app fixes both names, report the conflict to the user`}.`
          );
  }

  return problems;
}

const SECRET_NAME = /^\[reference\(.+\)\.properties\.secrets\.name\]$/u;

/** A problem for each connection whose source is a Recipe secret's name, not a resource ID. */
export function connectionSourceProblems(template) {
  const problems = [];

  for (const [symbol, resource] of resourcesOf(template)) {
    const connections = resource?.properties?.properties?.connections;

    if (typeOf(resource) !== CONTAINERS_TYPE || !isObject(connections))
      continue;

    for (const [name, connection] of Object.entries(connections))
      if (SECRET_NAME.test(String(connection?.source)))
        problems.push(
          `${symbol}: connection ${name} has a Recipe secret name as its source, but a connection takes a resource ID. Fix: use the resource's ID, such as <resource>.id; use <resource>.properties.secrets.name only as the secretName of a valueFrom.secretKeyRef.`
        );
  }

  return problems;
}

const RECIPE_SECRET =
  /^\[reference\('([^']+)'(?:,[^)]*)?\)\.properties\.secrets\.name\]$/u;
const AGGREGATE_KEYS = new Set(["connectionstring", "dsn", "uri", "url"]);
const ADDRESS_PARTS = new Set(["addr", "address", "host", "hostname", "port"]);

/** The words of a setting name, such as ["redis", "host"] for REDIS_HOST or redisHost. */
function nameTokens(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
}

/**
 * The Recipe secret key with a whole connection value, such as a URL, that
 * the env variable `name` reads, directly or through plain values that read
 * $(NAME) of an earlier variable, as `{ key, helpers, passThrough }`.
 */
function aggregateSource(template, env, name, visited = new Set()) {
  const entry = env[name];
  const reference = entry?.valueFrom?.secretKeyRef;

  if (isObject(reference)) {
    const key = templateValue(template, reference.key);

    return (
        RECIPE_SECRET.test(String(reference.secretName)) &&
          AGGREGATE_KEYS.has(
            String(key)
              .toLowerCase()
              .replace(/[^a-z0-9]/gu, "")
          )
      ) ?
        { key, helpers: [], passThrough: true }
      : undefined;
  }

  if (!isObject(entry) || !("value" in entry) || visited.has(name))
    return undefined;
  const value = String(textOf(template, entry.value));

  for (const helper of expandedNames(value)) {
    // A plain helper that the Recipe sets after `name` is never read.
    if (
      isObject(env[helper]) &&
      "value" in env[helper] &&
      !sortsBefore(helper, name)
    )
      continue;
    const found = aggregateSource(
      template,
      env,
      helper,
      new Set([...visited, name])
    );

    if (found)
      return {
        ...found,
        helpers: [helper, ...found.helpers],
        passThrough: found.passThrough && value.trim() === `$(${helper})`
      };
  }

  return undefined;
}

/**
 * A problem for each env variable whose name names an address part, such as
 * REDIS_HOST, but that reads a Recipe secret key with a whole connection
 * value, such as `url`. The app parses the whole value as a host or port.
 */
export function aggregateSecretProblems(template) {
  const problems = [];

  for (const [symbol, key, container] of containersOf(template))
    for (const name of Object.keys(container.env)) {
      const found =
        nameTokens(name).some((token) => ADDRESS_PARTS.has(token)) &&
        aggregateSource(template, container.env, name);

      if (found)
        problems.push(
          `${symbol}: env ${name} on ${key} names an address part, but it reads the whole value of the Recipe secret key '${found.key}'${found.helpers.length > 0 ? ` through ${found.helpers.map((helper) => `$(${helper})`).join(" and ")}` : ""}. ${found.passThrough ? "A variable that only reads another one does not convert the value." : "Putting the whole value into a longer value does not convert it either."} Fix: find the setting in the app's source, and bind a setting that takes the whole value, or the part that the resource's outputs provide; if the app takes neither, report the gap to the user.`
        );
    }

  return problems;
}

const USER_SETTING = /user|login/u;
const isExpression = (value) =>
  value.startsWith("[") && value.endsWith("]") && !value.startsWith("[[");

/**
 * The literal username that a value deploys: a literal, or a variable with a
 * literal value. Undefined for a parameter, which a deployment can change, and
 * for any other expression.
 */
function usernameLiteral(template, value) {
  const variable =
    typeof value === "string" &&
    /^\[variables\('([^']+)'\)\]$/.exec(value)?.[1];
  const literal = variable ? template.variables?.[variable] : value;

  return typeof literal === "string" && !isExpression(literal) ?
      literal.replace(/^\[\[/, "[")
    : undefined;
}

/**
 * A problem for each env value of a setting such as DB_USER that repeats the
 * username that a resource sets, instead of reading the same variable, so the
 * two can drift apart.
 */
export function usernameCopyProblems(template) {
  const usernames = resourcesOf(template)
    .filter(
      ([, resource]) =>
        String(resource?.type).startsWith("Radius.") &&
        typeOf(resource) !== CONTAINERS_TYPE &&
        typeof resource.properties?.properties?.username === "string"
    )
    .map(([symbol, resource]) => {
      const raw = resource.properties.properties.username;

      return { symbol, raw, value: usernameLiteral(template, raw) };
    });
  const problems = [];

  for (const [symbol, key, container] of containersOf(template))
    for (const [name, value] of plainValues(container.env)) {
      // The expression that the resource's username uses is the one source.
      const shared =
        typeof value === "string" &&
        isExpression(value) &&
        usernames.some(({ raw }) => raw === value);
      const copy = usernameLiteral(template, value);
      const sources = usernames.filter(
        (username) => copy !== undefined && username.value === copy
      );

      if (
        USER_SETTING.test(name.toLowerCase()) &&
        !shared &&
        sources.length > 0
      )
        problems.push(
          `${symbol}: env ${name} on ${key} repeats the username that ${sources.map((source) => source.symbol).join(" and ")} set${sources.length > 1 ? "" : "s"}, so the two can drift apart. Fix: read the same variable that the resource's username reads.`
        );
    }

  return problems;
}

/** The wiring problems of the containers in a compiled model. */
export function wiringProblems(template) {
  return [
    ...connectionSourceProblems(template),
    ...runtimeVariableProblems(template),
    ...aggregateSecretProblems(template),
    ...usernameCopyProblems(template)
  ];
}

/** The problems with image builds: each sets build.platforms and depends on the registry secret. */
export function imageProblems(template) {
  const resources = resourcesOf(template);
  const images = resources.filter(
    ([, r]) => typeOf(r) === "Radius.Compute/containerImages"
  );
  const registry = resources.find(
    ([, r]) =>
      typeOf(r) === SECRET_TYPE && r.properties?.name === REGISTRY_SECRET
  );
  const problems = [];

  for (const [symbol, image] of images) {
    if (!(image.properties?.properties?.build?.platforms?.length > 0))
      problems.push(
        `${symbol}: build.platforms is missing. Fix: set the platforms that the Dockerfile builds for, as references/wiring.md says. Without it the Recipe builds for both amd64 and arm64, and it cannot emulate, so a Dockerfile that does not cross-compile fails.`
      );

    if (registry && !(image.dependsOn ?? []).includes(registry[0]))
      problems.push(
        `${symbol}: does not depend on the ${REGISTRY_SECRET} secret. Fix: add dependsOn: [${registry[0]}].`
      );
  }

  if (images.length > 0 && !registry)
    problems.push(
      `The model builds images but has no Radius.Security/secrets resource named '${REGISTRY_SECRET}'. Fix: add it, with username and password from @secure() parameters. The deploy workflow configures the containerImages Recipe to read it by that name.`
    );

  return problems;
}

/** The problems with usernames that break the provider's rules. */
export function usernameRuleProblems(template) {
  const problems = [];

  for (const [symbol, resource] of resourcesOf(template)) {
    const rule = USERNAME_RULES[typeOf(resource)];
    const username = templateValue(
      template,
      resource.properties?.properties?.username
    );

    if (rule && username !== undefined && !rule.ok(username))
      problems.push(
        `${symbol}: username '${username}' breaks the Azure rule: ${rule.rule}. Fix: use another name, such as myadmin. If the app's code fixes this username, tell the user about the conflict.`
      );
  }

  return problems;
}

/**
 * Each value in a Radius resource's properties that is exactly a @secure()
 * string parameter, as `{ symbol, type, keys, parameter }`, where `keys` is
 * the path from the properties object. Custom types are skipped, because the
 * Radius types package does not describe them.
 */
export function secureTargets(template) {
  const secure = new Set(
    Object.entries(template.parameters ?? {})
      .filter(([, declaration]) =>
        /^securestring$/i.test(String(declaration?.type))
      )
      .map(([name]) => name)
  );
  const targets = [];

  const walk = (value, visit, keys = []) => {
    const parameter = /^\[parameters\('([^']+)'\)\]$/.exec(String(value))?.[1];

    if (typeof value === "string" && secure.has(parameter))
      visit(keys, parameter);
    else if (value && typeof value === "object")
      for (const [key, child] of Object.entries(value))
        walk(child, visit, [...keys, key]);
  };

  for (const [symbol, resource] of resourcesOf(template)) {
    const type = String(resource?.type);

    if (type.startsWith("Radius.") && !type.startsWith("Radius.Resources/"))
      walk(resource.properties?.properties, (keys, parameter) =>
        targets.push({ symbol, type, keys, parameter })
      );
  }

  return targets;
}

/**
 * A problem for each target of secureTargets on a property that
 * `sensitive(type, keys)`, from sensitivity in radius-types.mjs, does not
 * mark sensitive. Such a property stores the value as plain text, and a
 * property that takes a secret resource ID reads it as that ID.
 */
export function secureTargetProblems(targets, sensitive) {
  return targets
    .filter(({ type, keys }) => sensitive(type, keys) !== true)
    .map(
      ({ symbol, type, keys, parameter }) =>
        `${symbol}: ${keys.join(".")} takes the @secure() parameter ${parameter}, but ${typeOf({ type })} does not mark ${keys.join(".")} sensitive, so the value is not kept secret there. Fix: when the type card says that the property takes a Radius.Security/secrets resource ID, put the value in a secret resource under the data key that the card names, and set the property to that secret's id; otherwise, read the value from a secret with valueFrom.secretKeyRef.`
    );
}
