// How a completed model gives its clients the CA of a managed database.
// validate-bicep.mjs --stage complete checks these in the compiled model.
//
// On AWS, RDS and DocumentDB certificates chain to the Amazon RDS regional root
// CA, which default trust stores lack, so a client that verifies TLS fails
// without it. Each aws-eks Recipe for these types stores the regional bundle as
// `ca.pem` in a Kubernetes Secret, which a workload mounts. The Secret name is
// rdsCaSecretExpression, the rule of `rdsCaSecretName` in the Recipes' shared
// Data/shared/aws-rds-ca/rds-ca.bicep in resource-types-contrib. Its engine
// word keeps databases of different types with the same name apart.
//
// On any provider, deploy fills a @secure() parameter that has no default with
// random characters, so a CA certificate can't come from one.

const RDS_CA_TYPES = new Map([
  ["Radius.Data/mySqlDatabases", { label: "MySQL", engine: "mysql" }],
  [
    "Radius.Data/postgreSqlDatabases",
    { label: "PostgreSQL", engine: "postgresql" }
  ],
  [
    "Radius.Data/sqlServerDatabases",
    { label: "SQL Server", engine: "sqlserver" }
  ],
  ["Radius.Data/mongoDatabases", { label: "MongoDB", engine: "mongodb" }]
]);
const CONTAINERS_TYPE = "Radius.Compute/containers";
const SECRETS_TYPE = "Radius.Security/secrets";
const RDS_CA_SUFFIX = "-rds-ca";

// The Bicep expression that gives a database's CA Secret name, for the
// symbolic name of its resource and its engine word. references/wiring.md shows
// the same text.
export function rdsCaSecretExpression(symbol, engine) {
  const name = `${symbol}.name`;
  return `'\${length(${name}) <= 43 && ${name} == toLower(${name}) ? ${name} : '\${toLower(take(${name}, 29))}-\${uniqueString(${name})}'}-${engine}-rds-ca'`;
}

// ARM's uniqueString: MurmurHash64 of the UTF-8 arguments joined with `-`, in
// 13 base32 characters.
export function uniqueString(...values) {
  const data = Buffer.from(values.join("-"), "utf8");
  const mul = (a, b) => Math.imul(a, b) >>> 0;
  const rotl = (x, r) => ((x << r) | (x >>> (32 - r))) >>> 0;
  const fmix = (h) => {
    h = mul(h ^ (h >>> 16), 0x85ebca6b);
    h = mul(h ^ (h >>> 13), 0xc2b2ae35);
    return (h ^ (h >>> 16)) >>> 0;
  };
  const c1 = 0x239b961b;
  const c2 = 0xab0e9789;
  const mix1 = (h1, k1) => (h1 ^ mul(rotl(mul(k1, c1), 15), c2)) >>> 0;
  const mix2 = (h2, k2) => (h2 ^ mul(rotl(mul(k2, c2), 17), c1)) >>> 0;
  const word = (start, count) => {
    let value = 0;
    for (let j = count - 1; j >= 0; j--)
      value = ((value << 8) | data[start + j]) >>> 0;
    return value;
  };
  let h1 = 0;
  let h2 = 0;
  let i = 0;
  for (; i + 7 < data.length; i += 8) {
    h1 = rotl(mix1(h1, word(i, 4)), 19);
    h1 = (mul((h1 + h2) >>> 0, 5) + 0x561ccd1b) >>> 0;
    h2 = rotl(mix2(h2, word(i + 4, 4)), 13);
    h2 = (mul((h2 + h1) >>> 0, 5) + 0x0bcaa747) >>> 0;
  }
  const tail = data.length - i;
  if (tail > 0) h1 = mix1(h1, word(i, Math.min(tail, 4)));
  if (tail > 4) h2 = mix2(h2, word(i + 4, tail - 4));
  h1 = (h1 ^ data.length) >>> 0;
  h2 = (h2 ^ data.length) >>> 0;
  h1 = (h1 + h2) >>> 0;
  h2 = (h2 + h1) >>> 0;
  h1 = fmix(h1);
  h2 = fmix(h2);
  h1 = (h1 + h2) >>> 0;
  h2 = (h2 + h1) >>> 0;
  let value = (BigInt(h2) << 32n) | BigInt(h1);
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let result = "";
  for (let n = 0; n < 13; n++) {
    result += alphabet[Number(value >> 59n)];
    value = (value << 5n) & 0xffffffffffffffffn;
  }
  return result;
}

export function rdsCaSecretName(resourceName, engine) {
  const base =
    resourceName.length <= 43 && resourceName === resourceName.toLowerCase() ?
      resourceName
    : `${resourceName.slice(0, 29).toLowerCase()}-${uniqueString(resourceName)}`;
  return `${base}-${engine}${RDS_CA_SUFFIX}`;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The ARM functions that a CA Secret name uses. An expression with any other
// function, or a value that the model doesn't fix, evaluates to undefined.
const FUNCTIONS = {
  format: (text, ...args) => {
    if (typeof text !== "string") return undefined;
    let known = true;
    const result = text.replace(/\{(\d+)\}/gu, (_, n) => {
      const arg = args[Number(n)];
      if (!["string", "number", "boolean"].includes(typeof arg)) known = false;
      return String(arg);
    });
    return known ? result : undefined;
  },
  if: (condition, yes, no) =>
    typeof condition === "boolean" ?
      condition ? yes
      : no
    : undefined,
  and: (...args) =>
    args.every((arg) => typeof arg === "boolean") ?
      args.every(Boolean)
    : undefined,
  equals: (a, b) => (a === undefined || b === undefined ? undefined : a === b),
  lessOrEquals: (a, b) =>
    typeof a === "number" && typeof b === "number" ? a <= b : undefined,
  length: (a) => (typeof a === "string" ? a.length : undefined),
  toLower: (a) => (typeof a === "string" ? a.toLowerCase() : undefined),
  take: (a, n) =>
    typeof a === "string" && typeof n === "number" ?
      a.slice(0, Math.max(n, 0))
    : undefined,
  uniqueString: (...args) =>
    args.length > 0 && args.every((arg) => typeof arg === "string") ?
      uniqueString(...args)
    : undefined
};

function tokenize(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (/\s/u.test(char)) {
      i++;
    } else if (char === "'") {
      let value = "";
      i++;
      for (;;) {
        if (i >= text.length) return null;
        if (text[i] === "'") {
          if (text[i + 1] === "'") {
            value += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        value += text[i++];
      }
      tokens.push({ kind: "string", value });
    } else if (/[0-9-]/u.test(char)) {
      const match = /^-?\d+/u.exec(text.slice(i));
      if (match === null) return null;
      tokens.push({ kind: "number", value: Number(match[0]) });
      i += match[0].length;
    } else if (/[A-Za-z_]/u.test(char)) {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/u.exec(text.slice(i));
      tokens.push({ kind: "name", value: match[0] });
      i += match[0].length;
    } else if ("(),.".includes(char)) {
      tokens.push({ kind: char });
      i++;
    } else {
      return null;
    }
  }
  return tokens;
}

// Evaluates a template string. `names` maps a resource's symbolic name to its
// `name`, for `reference('<symbol>').name`.
function evaluate(value, context, depth = 0) {
  if (typeof value !== "string") return undefined;
  if (!value.startsWith("[") || !value.endsWith("]") || value.startsWith("[["))
    return value.startsWith("[[") ? value.slice(1) : value;
  if (depth > 8) return undefined;
  const tokens = tokenize(value.slice(1, -1));
  if (tokens === null) return undefined;
  let position = 0;
  const peek = () => tokens[position];
  const expect = (kind) =>
    tokens[position]?.kind === kind ? tokens[position++] : null;
  const parse = () => {
    const token = tokens[position++];
    if (token === undefined) return undefined;
    if (token.kind === "string" || token.kind === "number") return token.value;
    if (token.kind !== "name" || expect("(") === null) return undefined;
    const args = [];
    if (peek()?.kind !== ")") {
      for (;;) {
        args.push(parse());
        if (expect(",") === null) break;
      }
    }
    if (expect(")") === null) return undefined;
    let result;
    if (token.value === "parameters") {
      result = context.parameter(args[0], depth);
    } else if (token.value === "variables") {
      result = context.variable(args[0], depth);
    } else if (token.value === "reference") {
      result = { reference: args[0] };
    } else {
      const fn =
        Object.hasOwn(FUNCTIONS, token.value) ? FUNCTIONS[token.value] : null;
      result = fn === null ? undefined : fn(...args);
    }
    while (peek()?.kind === ".") {
      position++;
      const property = expect("name");
      if (property === null) return undefined;
      result =
        isPlainObject(result) && "reference" in result ?
          property.value === "name" ?
            context.name(result.reference)
          : undefined
        : undefined;
    }
    return result;
  };
  const result = parse();
  return position === tokens.length ? result : undefined;
}

function evaluationContext(template, names) {
  const context = {
    name: (symbol) => (typeof symbol === "string" ? names(symbol) : undefined),
    parameter: (name, depth) => {
      const declaration = template.parameters?.[name];
      return isPlainObject(declaration) && "defaultValue" in declaration ?
          evaluate(declaration.defaultValue, context, depth + 1)
        : undefined;
    },
    variable: (name, depth) =>
      Object.hasOwn(template.variables ?? {}, name) ?
        evaluate(template.variables[name], context, depth + 1)
      : undefined
  };
  return context;
}

function radiusType(resource) {
  return typeof resource?.type === "string" ? resource.type.split("@")[0] : "";
}

function body(resource) {
  const properties = resource?.properties?.properties;
  return isPlainObject(properties) ? properties : {};
}

// Different spellings of names, chosen so that the rule takes each branch.
const PROBE_NAMES = [
  "db",
  "orders-db",
  "Orders",
  "a".repeat(43),
  "b".repeat(44),
  `${"c".repeat(30)}-Data-${"d".repeat(20)}`
];

// Whether `secretName` is the CA Secret of the resource `symbol`. When the
// model fixes the resource's name, the value must equal the rule's result for
// it; otherwise the expression must give the rule's result for every name.
function namesRdsCaSecret(secretName, symbol, engine, template, names) {
  const own = names(symbol);
  const probes = own === undefined ? PROBE_NAMES : [own];
  return probes.every((probe) => {
    const value = evaluate(
      secretName,
      evaluationContext(template, (other) =>
        other.replace(/\[\d+\]$/u, "") === symbol ? probe : names(other)
      )
    );
    return value === rdsCaSecretName(probe, engine);
  });
}

function containerEntries(resource) {
  const containers = body(resource).containers;
  return isPlainObject(containers) ? Object.entries(containers) : [];
}

function mountedVolumes(resource) {
  const mounted = new Set();
  for (const [, container] of containerEntries(resource)) {
    for (const mount of Array.isArray(container?.volumeMounts) ?
      container.volumeMounts
    : []) {
      if (typeof mount?.volumeName === "string")
        mounted.add(mount.volumeName.toLowerCase());
    }
  }
  return mounted;
}

function volumeEntries(resource) {
  const volumes = body(resource).volumes;
  return isPlainObject(volumes) ?
      Object.entries(volumes).filter(([, volume]) => isPlainObject(volume))
    : [];
}

const LOOP_INSTANCE =
  /^\[format\('([A-Za-z_][A-Za-z0-9_]*)\[\{0\}\]', .+\)\]$/u;

function dependencySymbols(resource) {
  return (Array.isArray(resource?.dependsOn) ? resource.dependsOn : [])
    .filter((entry) => typeof entry === "string")
    .map((entry) => LOOP_INSTANCE.exec(entry)?.[1] ?? entry);
}

function resourceNames(template) {
  const resources = template.resources;
  const cache = new Map();
  const names = (symbol) => {
    const key = symbol.replace(/\[\d+\]$/u, "");
    if (cache.has(key)) return cache.get(key);
    cache.set(key, undefined);
    const resource = resources[key];
    const value =
      !isPlainObject(resource) || "copy" in resource ?
        undefined
      : evaluate(
          resource?.properties?.name,
          evaluationContext(template, names)
        );
    const name = typeof value === "string" ? value : undefined;
    cache.set(key, name);
    return name;
  };
  return names;
}

function mountProblems(template, path, names) {
  const problems = [];
  const resources = template.resources;
  for (const [symbol, resource] of Object.entries(resources)) {
    if (radiusType(resource) !== CONTAINERS_TYPE) continue;
    const mounted = mountedVolumes(resource);
    const volumes = volumeEntries(resource);
    for (const target of new Set(dependencySymbols(resource))) {
      const database = RDS_CA_TYPES.get(radiusType(resources[target]));
      if (database === undefined) continue;
      // With `tls: 'optional'`, the server accepts clients without TLS, which need no CA.
      const tls = evaluate(
        body(resources[target]).tls,
        evaluationContext(template, names)
      );
      if (tls === "optional") continue;
      const { label, engine } = database;
      const expression = rdsCaSecretExpression(target, engine);
      const matching = volumes.filter(([, volume]) =>
        namesRdsCaSecret(volume.secretName, target, engine, template, names)
      );
      if (matching.some(([key]) => mounted.has(key.toLowerCase()))) continue;
      const own = names(target);
      const secret =
        own === undefined ? "Kubernetes Secret" : (
          `Kubernetes Secret ${rdsCaSecretName(own, engine)}`
        );
      const volume = `${target}Ca`;
      problems.push(
        matching.length > 0 ?
          `${path(symbol)}: the volume ${matching[0][0]} holds the Amazon RDS CA of ${target}, and no container mounts it. Mount it in each container that connects to ${target}, and point the client's CA setting at <mountPath>/ca.pem, as references/wiring.md shows.`
        : `${path(symbol)}: ${symbol} connects to the AWS ${label} database ${target}, whose certificate chains to the Amazon RDS CA, which default trust stores lack. Its Recipe stores the CA as ca.pem in the ${secret}. ` +
            `Add \`volumes: { ${volume}: { secretName: ${expression} } }\` to ${symbol}, mount ${volume} in each container that connects to ${target}, and point the client's CA setting at <mountPath>/ca.pem, as references/wiring.md shows. Do not add a parameter for the CA.`
      );
    }
  }
  return problems;
}

function azureMountProblems(template, path, names) {
  const problems = [];
  for (const [symbol, resource] of Object.entries(template.resources)) {
    if (radiusType(resource) !== CONTAINERS_TYPE) continue;
    for (const [key, volume] of volumeEntries(resource)) {
      const value = evaluate(
        volume.secretName,
        evaluationContext(template, names)
      );
      const named =
        typeof value === "string" ?
          value.endsWith(RDS_CA_SUFFIX)
        : typeof volume.secretName === "string" &&
          volume.secretName.includes(RDS_CA_SUFFIX);
      if (!named) continue;
      problems.push(
        `${path(symbol)}.properties.volumes.${key}: the Azure Recipes create no Amazon RDS CA Secret, so the pod would wait for this volume forever. Remove the volume and its volumeMounts, and the CA setting that reads the file: Azure's managed databases use certificates that default trust stores have.`
      );
    }
  }
  return problems;
}

const CA_WORDS = [
  "ca",
  "cabundle",
  "cacert",
  "cacerts",
  "cafile",
  "capath",
  "rootcert",
  "truststore",
  "certificateauthority",
  "rdsca",
  "sslcertfile",
  "sslcertdir"
];

// The password of a trust store or CA key is an ordinary secret. Only password
// words count: a CA certificate itself is often named `caSecret` or `caKey`.
const PASSWORD_WORDS = new Set([
  "pass",
  "passphrase",
  "passwd",
  "password",
  "pwd"
]);

// Whether a setting, parameter, or secret key names a CA certificate: one of
// CA_WORDS spelled as whole words, such as `CA_FILE` or `tlsCAFile`, or at the
// end of one word, such as `PGSSLROOTCERT`, and not a password for one.
export function namesCaCertificate(name) {
  const tokens = name
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token !== "");
  if (tokens.some((token) => PASSWORD_WORDS.has(token))) return false;
  return tokens.some((token, start) => {
    if (CA_WORDS.some((word) => word.length > 2 && token.endsWith(word)))
      return true;
    let words = "";
    return tokens
      .slice(start)
      .some((next) => CA_WORDS.includes((words += next)));
  });
}

const PARAMETER_REFERENCE = /^\[parameters\('([^']+)'\)\]$/u;

function secureParameters(template) {
  return new Set(
    Object.entries(template.parameters ?? {})
      .filter(
        ([, declaration]) =>
          isPlainObject(declaration) &&
          typeof declaration.type === "string" &&
          declaration.type.toLowerCase() === "securestring"
      )
      .map(([name]) => name)
  );
}

// The Radius secret resources, by their symbolic names and by the names a
// secretName can give.
function appSecrets(template, names) {
  const secrets = [];
  for (const [symbol, resource] of Object.entries(template.resources)) {
    if (radiusType(resource) !== SECRETS_TYPE) continue;
    const data = body(resource).data;
    secrets.push({
      symbol,
      name: names(symbol),
      data: isPlainObject(data) ? data : {}
    });
  }
  return secrets;
}

function secretFor(secretName, secrets, template, names) {
  const value = evaluate(secretName, evaluationContext(template, names));
  return typeof value === "string" ?
      secrets.find((secret) => secret.name === value)
    : undefined;
}

function parameterOf(value, secure) {
  const match = PARAMETER_REFERENCE.exec(
    isPlainObject(value) ? value.value : value
  );
  return match !== null && secure.has(match[1]) ? match[1] : null;
}

// The containers that connect to a database whose managed Recipe gives its CA,
// by symbolic name.
function databaseClients(template) {
  const clients = new Set();
  for (const [symbol, resource] of Object.entries(template.resources)) {
    if (radiusType(resource) !== CONTAINERS_TYPE) continue;
    if (
      dependencySymbols(resource).some((target) =>
        RDS_CA_TYPES.has(radiusType(template.resources[target]))
      )
    )
      clients.add(symbol);
  }
  return clients;
}

// A @secure() parameter that reaches a CA setting, CA secret key, or mounted CA
// file of a container that connects to MySQL, PostgreSQL, SQL Server, or
// MongoDB. A CA for another service, such as a company CA that the user
// supplies at deploy, is the app's own input and is not checked.
function caParameterProblems(template, names) {
  const secure = secureParameters(template);
  if (secure.size === 0) return [];
  const clients = databaseClients(template);
  if (clients.size === 0) return [];
  const feeds = new Map();
  const add = (parameter, target) => {
    if (parameter === null) return;
    if (!feeds.has(parameter)) feeds.set(parameter, new Set());
    feeds.get(parameter).add(target);
  };
  const secrets = appSecrets(template, names);
  const caKeys = (secret, target) => {
    for (const [key, entry] of Object.entries(secret?.data ?? {})) {
      if (namesCaCertificate(key))
        add(parameterOf(entry, secure), `${target}, key ${key}`);
    }
  };
  for (const symbol of clients) {
    const resource = template.resources[symbol];
    const volumes = new Map(
      volumeEntries(resource).map(([key, volume]) => [
        key.toLowerCase(),
        volume
      ])
    );
    for (const [containerKey, container] of containerEntries(resource)) {
      const env = isPlainObject(container?.env) ? container.env : {};
      const mounts =
        Array.isArray(container?.volumeMounts) ? container.volumeMounts : [];
      for (const mount of mounts) {
        const volume = volumes.get(String(mount?.volumeName).toLowerCase());
        caKeys(
          secretFor(volume?.secretName, secrets, template, names),
          `${symbol}.containers.${containerKey}.volumeMounts ${mount?.mountPath}`
        );
      }
      for (const [name, entry] of Object.entries(env)) {
        if (!isPlainObject(entry)) continue;
        const setting = `${symbol}.containers.${containerKey}.env.${name}`;
        const keyRef = entry.valueFrom?.secretKeyRef;
        const keyed =
          isPlainObject(keyRef) ?
            secretFor(keyRef.secretName, secrets, template, names)
          : undefined;
        if (isPlainObject(keyRef) && namesCaCertificate(keyRef.key))
          add(parameterOf(keyed?.data[keyRef.key], secure), setting);
        if (!namesCaCertificate(name)) continue;
        add(parameterOf(entry.value, secure), setting);
        if (isPlainObject(keyRef))
          add(parameterOf(keyed?.data[keyRef.key], secure), setting);
        const file = evaluate(entry.value, evaluationContext(template, names));
        if (typeof file !== "string") continue;
        for (const mount of mounts) {
          const mountPath =
            typeof mount?.mountPath === "string" ?
              mount.mountPath.replace(/\/+$/u, "")
            : null;
          if (mountPath === null || !file.startsWith(`${mountPath}/`)) continue;
          const volume = volumes.get(String(mount.volumeName).toLowerCase());
          const secret = secretFor(
            volume?.secretName,
            secrets,
            template,
            names
          );
          const key = file.slice(mountPath.length + 1);
          add(parameterOf(secret?.data[key], secure), setting);
        }
      }
    }
  }
  return [...feeds].map(
    ([parameter, targets]) =>
      `parameters.${parameter}: the @secure() parameter ${JSON.stringify(parameter)} feeds the CA of a managed database client (${[...targets].join("; ")}). Deploy fills a @secure() parameter that has no default with random characters, so the client gets no CA and fails TLS verification. ` +
      "Remove the parameter and the secret entry and setting it feeds. On AWS, mount the database's Amazon RDS CA Secret and point the client's CA setting at its ca.pem, as references/wiring.md shows. Azure's managed databases need no CA file."
  );
}

// Each problem as `<rule> <path>: <message>`, for the model and each local
// module, for a completed model on `provider`, or on any provider when it is
// null. The rules describe the provider's managed Recipes: with `recipes` set
// to "supplied", the target Environment's own Recipes decide each database's
// CA, so nothing is checked.
export function tlsCaProblems(
  template,
  provider,
  parentPath = "",
  recipes = "managed"
) {
  if (recipes === "supplied") return [];
  if (!isPlainObject(template) || !isPlainObject(template.resources)) return [];
  const names = resourceNames(template);
  const path = (symbol) => (parentPath ? `${parentPath}.${symbol}` : symbol);
  const problems = [
    ...(provider === "aws" ? mountProblems(template, path, names) : []).map(
      (problem) => `rds-ca-mount: ${problem}`
    ),
    ...(provider === "azure" ?
      azureMountProblems(template, path, names)
    : []
    ).map((problem) => `rds-ca-mount: ${problem}`),
    ...caParameterProblems(template, names).map(
      (problem) =>
        `ca-parameter: ${parentPath ? `${parentPath}.` : ""}${problem}`
    )
  ];
  for (const [symbol, resource] of Object.entries(template.resources)) {
    if (resource?.type !== "Microsoft.Resources/deployments") continue;
    problems.push(
      ...tlsCaProblems(
        resource?.properties?.template,
        provider,
        path(symbol),
        recipes
      )
    );
  }
  return problems;
}
