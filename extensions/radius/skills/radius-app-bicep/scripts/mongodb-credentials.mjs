// The secret that holds a MongoDB database's administrator password.
// validate-bicep.mjs checks it in the compiled model at every stage and for
// every provider, so that one model deploys on each. Azure's Recipe makes its
// own keys and does not read the secret.
//
// The Kubernetes and AWS Recipes of Radius.Data/mongoDatabases read the
// password from the `password` key of the Kubernetes Secret
// `<resource name>-mongodb-credentials` in the Environment's namespace, and a
// Radius.Security/secrets resource renders a Kubernetes Secret with its own
// name there. The Recipes use that Secret name only for a resource name of at
// most 43 characters with no uppercase letter, and a hashed name otherwise
// (radius-project/resource-types-contrib, Data/mongoDatabases/recipes). Radius
// deploys resources that do not depend on each other at the same time, so the
// database must depend on the secret for the Recipe to find it.
//
// Radius v0.64 adds a sensitive `password` property to the type, which the AWS
// Recipe reads instead of the Secret. When the skills model with v0.64 types,
// switch radius-app-model and this check to that property (#1130).

const MONGO_TYPE = "Radius.Data/mongoDatabases@";
const SECRET_TYPE = "Radius.Security/secrets@";
const SUFFIX = "-mongodb-credentials";
const MAXIMUM_NAME_LENGTH = 43;
const PARAMETER_REFERENCE = /^\[parameters\('([^']+)'\)\]$/u;
const FORMATTED_PARAMETER =
  /^\[format\('([^'{}]*\{0\}[^'{}]*)', parameters\('([^']+)'\)\)\]$/u;

// The string that a compiled name fixes in a template, or null for an
// expression. A name can come from a parameter, which a module's caller sets,
// and Bicep compiles `'${name}-suffix'` to a format of that parameter. A
// Kubernetes Secret name cannot contain `[`, so an escaped `[[` cannot name
// one either.
function literalName(value, scope) {
  if (typeof value !== "string") return null;
  const formatted = FORMATTED_PARAMETER.exec(value);
  if (formatted !== null) {
    const name = parameterValue(formatted[2], scope);
    return name === null ? null : formatted[1].replace("{0}", name);
  }
  const reference = PARAMETER_REFERENCE.exec(value);
  if (reference !== null) return parameterValue(reference[1], scope);
  return value.startsWith("[") ? null : value;
}

function parameterValue(name, scope) {
  return (
    scope.values.get(name) ??
    literalName(scope.template.parameters?.[name]?.defaultValue, scope)
  );
}

function ofType(resource, prefix) {
  return typeof resource?.type === "string" && resource.type.startsWith(prefix);
}

// Whether `value` is a whole reference to a @secure() string parameter with no
// default, so that each deployment supplies the password.
function fromSecureParameter(value, template) {
  const reference = PARAMETER_REFERENCE.exec(
    typeof value === "string" ? value : ""
  );
  const declaration =
    reference === null ? undefined : template.parameters?.[reference[1]];
  return (
    declaration?.type === "securestring" &&
    !Object.hasOwn(declaration, "defaultValue")
  );
}

// `dependsOn` names only resources of its own template, so the secret must be
// in the same file as the database.
function problemsFor(symbol, resource, secrets, scope) {
  const at = `${scope.path}${symbol}`;
  const name = literalName(resource.properties?.name, scope);
  if (
    name === null ||
    name.length > MAXIMUM_NAME_LENGTH ||
    name !== name.toLowerCase()
  )
    return [
      `${at}.name: the MongoDB Recipes find the database's credentials secret by its name only when the name is a literal of at most ${MAXIMUM_NAME_LENGTH} characters with no uppercase letter. Give ${symbol} such a name.`
    ];
  const expected = `${name}${SUFFIX}`;
  const found = secrets.find(
    ([, secret]) => literalName(secret.properties?.name, scope) === expected
  );
  if (found === undefined)
    return [
      `${at}: the MongoDB Recipes read the administrator password from the password key of a Radius.Security/secrets resource named "${expected}", and the file that declares ${symbol} has none. Add it there with the database's codeReference and data: { password: { value: ${symbol}Password } }, where ${symbol}Password is a @secure() parameter with no default. Then add it to ${symbol}'s dependsOn.`
    ];
  const [secretSymbol, secret] = found;
  const problems = [];
  if (
    !fromSecureParameter(
      secret.properties?.properties?.data?.password?.value,
      scope.template
    )
  )
    problems.push(
      `${scope.path}${secretSymbol}.properties.data.password.value: set the MongoDB password from a @secure() parameter with no default, so that each deployment supplies it.`
    );
  if (
    !Array.isArray(resource.dependsOn) ||
    !resource.dependsOn.includes(secretSymbol)
  )
    problems.push(
      `${at}: add ${secretSymbol} to dependsOn. Without it, Radius can deploy the database before its credentials secret, and the Recipe fails when it does not find the secret.`
    );
  return problems;
}

function templateProblems(scope) {
  const resources = Object.entries(scope.template.resources ?? {});
  const secrets = resources.filter(([, resource]) =>
    ofType(resource, SECRET_TYPE)
  );
  const modules = resources.flatMap(([symbol, resource]) => {
    const template = resource?.properties?.template;
    if (
      resource?.type !== "Microsoft.Resources/deployments" ||
      template === null ||
      typeof template !== "object"
    )
      return [];
    const values = new Map();
    for (const [name, argument] of Object.entries(
      resource.properties.parameters ?? {}
    )) {
      const value = literalName(argument?.value, scope);
      if (value !== null) values.set(name, value);
    }
    return templateProblems({
      template,
      path: `${scope.path}${symbol}.`,
      values
    });
  });
  return [
    ...resources
      .filter(([, resource]) => ofType(resource, MONGO_TYPE))
      .flatMap(([symbol, resource]) =>
        problemsFor(symbol, resource, secrets, scope)
      ),
    ...modules
  ];
}

/**
 * Each problem with the credentials secret of each MongoDB database in a
 * compiled model and its local modules, as a line that names the resource and
 * the fix.
 */
export function mongoCredentialsProblems(template) {
  return templateProblems({ template, path: "", values: new Map() });
}
