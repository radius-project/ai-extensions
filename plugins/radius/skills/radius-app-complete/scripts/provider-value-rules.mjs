// The values that a cloud provider rejects in a Radius application model.
// validate-bicep.mjs --provider checks them in the compiled model, so that
// radius-app-plan finds them before a deployment fails on them. The skill ships
// its own copy of the rules.
//
// Azure: the rules come from the Azure documentation for each service and from
// the Azure Verified Modules that the Azure Recipes deploy. The Azure Recipes do
// not check these values, so without this check Azure rejects them during the
// deployment. Where Azure publishes no complete grammar, a rule checks only
// what is documented.
//
// AWS: the rules are the limits of Amazon RDS, Amazon DocumentDB, and Amazon MQ
// that the AWS Recipes check before they create an AWS resource. The reserved
// words are compared in any case.
//
// A rule applies to each resource of its type, because it is a limit of the
// provider's managed service. Only a value that the model fixes is checked: a
// string literal, or a variable or parameter whose value or default leads to
// one. A module's parameter takes the value that its caller passes. An unset
// property takes its schema default, and each default meets the rules.

function words(text) {
  return new Set(text.trim().split(/\s+/u));
}

const AZURE_POSTGRES_DATABASES = new Set([
  "postgres",
  "azure_maintenance",
  "azure_sys",
  "template0",
  "template1"
]);
const AZURE_POSTGRES_USERNAMES = new Set([
  "azure_pg_admin",
  "azuresu",
  "azure_superuser"
]);
const AZURE_MYSQL_DATABASES = new Set([
  "information_schema",
  "mysql",
  "performance_schema",
  "sys"
]);
const AZURE_MYSQL_USERNAMES = new Set([
  "azure_superuser",
  "admin",
  "administrator",
  "root",
  "guest",
  "sa",
  "public"
]);
const AZURE_SQL_DATABASES = new Set(["master", "tempdb"]);
const AZURE_SQL_USERNAMES = new Set([
  "admin",
  "administrator",
  "sa",
  "root",
  "dbmanager",
  "loginmanager",
  "dbo",
  "guest",
  "public"
]);
// The schema's default modelVersion, and the models that support it. The
// Recipe deploys the resource's modelVersion, so a model is checked only when
// the resource uses this version.
const AZURE_MODEL_VERSION = "2025-08-07";
const AZURE_MODELS = new Set(["gpt-5", "gpt-5-mini", "gpt-5-nano"]);

const RDS_MYSQL_RESERVED = words(`
  accessible add all alter analyze and as asc asensitive before between bigint
  binary blob both by call cascade case change char character check collate
  column condition constraint continue convert create cross current_date
  current_time current_timestamp current_user cursor database databases
  day_hour day_microsecond day_minute day_second dec decimal declare default
  delayed delete desc describe deterministic distinct distinctrow div double
  drop dual each else elseif enclosed escaped exists exit explain false fetch
  float float4 float8 for force foreign from fulltext grant group having
  high_priority hour_microsecond hour_minute hour_second if ignore in index
  infile inner innodb inout insensitive insert int int1 int2 int3 int4 int8
  integer interval into is iterate join key keys kill leading leave left like
  limit linear lines load localtime localtimestamp lock long longblob longtext
  loop low_priority master_ssl_verify_server_cert match mediumblob mediumint
  mediumtext middleint minute_microsecond minute_second mod modifies mysql
  natural no_write_to_binlog not null numeric on optimize option optionally or
  order out outer outfile precision primary procedure purge range rdsadmin
  rdsrepladmin read read_write reads real references regexp release rename
  repeat replace require restrict return revoke right rlike schema schemas
  second_microsecond select sensitive separator set show smallint spatial
  specific sql sql_big_result sql_calc_found_rows sql_small_result
  sqlexception sqlstate sqlwarning ssl starting straight_join table terminated
  then tinyblob tinyint tinytext to trailing trigger true undo union unique
  unlock unsigned update usage use using utc_date utc_time utc_timestamp
  values varbinary varchar varcharacter varying when where while with write
  xor year_month zerofill
`);
const RDS_POSTGRES_RESERVED = words(`
  abort absent absolute access action add admin after aggregate all also alter
  always analyse analyze and any array as asc asensitive assertion assignment
  asymmetric at atomic attribute authorization backward before begin between
  bigint binary bit boolean both breadth by cache call called cascade cascaded
  case cast catalog chain char character characteristics check checkpoint
  class close cluster coalesce collate collation column columns comment
  comments commit committed concurrently configuration connection constraint
  constraints content continue conversion copy cost create cross csv cube
  current current_catalog current_date current_role current_schema
  current_time current_timestamp current_user cursor cycle data database day
  deallocate dec decimal declare default defaults deferrable deferred definer
  delete delimiter delimiters depth desc dictionary disable discard distinct
  do document domain double drop each else enable encoding encrypted end enum
  escape except exclude excluding exclusive execute exists explain expression
  extension external extract false family fetch filter first float following
  for force foreign forward freeze from full function functions generated
  global grant granted greatest group grouping groups handler having header
  hold hour identity if ilike immediate immutable implicit import in including
  increment indent index indexes inherit inherits initially inline inner inout
  input insensitive insert instead int integer intersect interval into invoker
  is isnull isolation join key label language large last lateral leading
  leakproof least left level like limit listen load local localtime
  localtimestamp location lock mapping match matched maxvalue merge method
  minute minvalue mode month move name names national natural nchar new next
  nfc nfd nfkc nfkd no none normalize normalized not nothing notify notnull
  nowait null nullif nulls numeric object of off offset oids old on only
  operator option options or order ordinality others out outer over overlaps
  overlay overriding owned owner parameter parser partial partition passing
  password placing plans position preceding precision prepare prepared
  preserve primary prior privileges procedural procedure public quote range
  rds_ad rds_iam rds_password rds_replication rds_superuser rdsadmin
  rdsrepladmin rdstopmgr read real reassign recheck recursive ref references
  referencing reindex relative release rename repeatable replace replica reset
  restart restrict return returning returns revoke right role rollback rollup
  routine row rows rule savepoint schema scroll search second security select
  sequence sequences serializable server session session_user set setof sets
  share show similar simple smallint snapshot some sql stable standalone start
  statement statistics stdin stdout storage strict strip substring symmetric
  sysid system system_user table tables tablesample tablespace temp template
  template0 temporary text then ties time timestamp to trailing transaction
  transform treat trigger trim true truncate trusted type types uescape
  unbounded uncommitted unencrypted union unique unknown unlisten unlogged
  until update user using vacuum valid validate validator value values varchar
  variadic varying verbose version view views volatile when where whitespace
  window with within without work wrapper write xml xmlattributes xmlconcat
  xmlelement xmlexists xmlforest xmlnamespaces xmlparse xmlpi xmlroot
  xmlserialize xmltable year yes zone
`);
// SQL Server creates these databases itself, and RDS adds rdsadmin.
const RDS_SQL_SERVER_DATABASES = new Set([
  "master",
  "model",
  "msdb",
  "tempdb",
  "rdsadmin"
]);
const RDS_SQL_SERVER_RESERVED = words(`
  add all alter and any as asc authorization backup begin between break browse
  bulk by cascade case check checkpoint close clustered coalesce collate
  column commit compute constraint contains containstable continue convert
  create cross current current_date current_time current_timestamp
  current_user cursor database dbcc dbo deallocate declare default delete deny
  desc disk distinct distributed double drop dump else end errlvl escape
  except exec execute exists exit external fetch file fillfactor for foreign
  freetext freetexttable from full function goto grant group guest having
  holdlock identity identity_insert identitycol if in index information_schema
  inner insert intersect into is join key kill left like lineno load merge
  national nocheck nonclustered not null nullif of off offsets on open
  opendatasource openquery openrowset openxml option or order outer over
  percent pivot plan precision primary print proc procedure public raiserror
  rdsa rdsadmin read readtext reconfigure references replication restore
  restrict return revert revoke right rollback rowcount rowguidcol rule sa
  save schema securityaudit select session_user set setuser shutdown some
  statistics sys sysadmin system_user table tablesample textsize then to top
  tran transaction trigger truncate tsequal union unique unpivot update
  updatetext use user values varying view waitfor when where while with
  writetext
`);

// Azure counts some limits in Unicode characters.
function characters(value) {
  return [...value].length;
}

function asciiLower(value) {
  return value.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());
}

function utf8Bytes(value) {
  return Buffer.byteLength(value, "utf8");
}

function rdsName(value, maximum, reserved, service) {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/u.test(value) || value.length > maximum)
    return `must be 1 to ${maximum} characters, start with an ASCII letter, and contain only ASCII letters, digits, and underscores in ${service}`;
  return reserved.has(value.toLowerCase()) ?
      `is a reserved word in ${service}`
    : undefined;
}

// RDS for PostgreSQL also accepts some letters outside ASCII. The Recipe checks
// only ASCII characters and leaves the others to RDS, and so does this rule.
function rdsPostgresName(value) {
  if (
    value.length < 1 ||
    value.length > 63 ||
    !/^(?:[A-Za-z]|[^\x00-\x7F])(?:[A-Za-z0-9_]|[^\x00-\x7F])*$/u.test(value)
  )
    return "must be 1 to 63 characters, start with a letter, and contain only letters, digits, and underscores in Amazon RDS for PostgreSQL";
  return RDS_POSTGRES_RESERVED.has(value.toLowerCase()) ?
      "is a reserved word in Amazon RDS for PostgreSQL"
    : undefined;
}

// The Azure database Recipes make the server reachable from the internet, so
// `tls: 'optional'`, which Stage 1 sets for a client that can't use TLS, would
// let that client send its password and data over the internet unencrypted.
const azureTls = (value) =>
  value === "optional" ?
    "lets a client connect without TLS, and the Azure Recipe makes the server reachable from the internet, so the password and data would cross it unencrypted"
  : undefined;

// Properties whose rule guards security, so a value that the check can't
// resolve is reported instead of skipped.
const FAIL_CLOSED = new Set(["tls"]);

// For each provider and type, a function for each property that returns why a
// value breaks the rule, or undefined. Its second argument reads another
// property of the same resource, as literalValue returns it, or undefined when
// the property is unset.
const PROVIDERS = {
  azure: {
    "Radius.Data/postgreSqlDatabases": {
      database: (value) =>
        !/^[A-Za-z_][A-Za-z0-9_-]{0,62}$/u.test(value) ?
          "must be 1 to 63 characters: an ASCII letter or underscore, then ASCII letters, digits, hyphens, or underscores"
        : AZURE_POSTGRES_DATABASES.has(value) ?
          "already exists on every Azure Database for PostgreSQL server, so the Recipe cannot create it"
        : undefined,
      username: (value) =>
        !/^[A-Za-z0-9]{1,63}$/u.test(value) ?
          "must be 1 to 63 ASCII letters or digits in Azure Database for PostgreSQL"
        : AZURE_POSTGRES_USERNAMES.has(value) ?
          "is reserved by Azure Database for PostgreSQL"
        : undefined,
      tls: azureTls
    },
    "Radius.Data/mySqlDatabases": {
      database: (value) =>
        AZURE_MYSQL_DATABASES.has(asciiLower(value)) ?
          "is a schema that Azure creates on every MySQL flexible server"
        : undefined,
      username: (value) =>
        characters(value) < 1 || characters(value) > 32 ?
          "must be 1 to 32 characters in Azure Database for MySQL"
        : AZURE_MYSQL_USERNAMES.has(value) ?
          "is reserved by Azure Database for MySQL"
        : undefined,
      tls: azureTls
    },
    "Radius.Data/sqlServerDatabases": {
      database: (value) =>
        characters(value) < 1 || characters(value) > 128 ?
          "must be 1 to 128 characters in Azure SQL Database"
        : /[<>*%&:\\/?\p{Cc}]/u.test(value) ?
          "contains one of <>*%&:\\/? or a control character, which Azure SQL Database rejects"
        : /[. ]$/u.test(value) ?
          "ends with a period or a space, which Azure SQL Database rejects"
        : AZURE_SQL_DATABASES.has(asciiLower(value)) ?
          "is a system database of Azure SQL Database"
        : undefined,
      username: (value) =>
        characters(value) < 1 || characters(value) > 128 ?
          "must be 1 to 128 characters in Azure SQL Database"
        : AZURE_SQL_USERNAMES.has(asciiLower(value)) ?
          "is reserved by Azure SQL Database"
        : undefined
    },
    "Radius.Storage/objectStorage": {
      containerName: (value) =>
        /^[a-z0-9](?:[a-z0-9]|-(?!-)){1,61}[a-z0-9]$/u.test(value) ? undefined
        : "must be 3 to 63 lowercase ASCII letters, digits, or hyphens, start and end with a letter or digit, and have no two hyphens in a row in Azure Blob Storage"
    },
    "Radius.Messaging/kafka": {
      topic: (value) =>
        (
          value.length <= 249 &&
          /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/u.test(value)
        ) ?
          undefined
        : "must be 1 to 249 ASCII letters, digits, periods, underscores, or hyphens, and start and end with a letter or digit, for Azure Event Hubs"
    },
    "Radius.Data/mongoDatabases": {
      database: (value) =>
        /^[A-Za-z0-9_.()-]{1,42}$/u.test(value) ? undefined : (
          "must be 1 to 42 ASCII letters, digits, underscores, periods, parentheses, or hyphens, because the Recipe's Azure module puts it in a 64-character deployment name"
        )
    },
    "Radius.AI/models": {
      model: (value, propertyValue) => {
        const version = propertyValue("modelVersion");
        if (version !== undefined && version !== AZURE_MODEL_VERSION)
          return undefined;
        return AZURE_MODELS.has(value) ? undefined : (
            `is not gpt-5, gpt-5-mini, or gpt-5-nano, the models that support model version ${AZURE_MODEL_VERSION}, which this resource deploys`
          );
      }
    }
  },
  aws: {
    "Radius.Data/mySqlDatabases": {
      database: (value) =>
        rdsName(value, 64, RDS_MYSQL_RESERVED, "Amazon RDS for MySQL"),
      username: (value) =>
        rdsName(value, 32, RDS_MYSQL_RESERVED, "Amazon RDS for MySQL")
    },
    "Radius.Data/postgreSqlDatabases": {
      database: rdsPostgresName,
      // RDS rejects only a lowercase pg_.
      username: (value) =>
        rdsPostgresName(value) ??
        (value.startsWith("pg_") ?
          "starts with pg_, which PostgreSQL reserves for its roles"
        : undefined),
      initSql: (value) =>
        value.trim() === "" ?
          undefined
        : "is not supported by the AWS Recipe, so the app must create its own schema"
    },
    "Radius.Data/sqlServerDatabases": {
      database: (value) =>
        rdsName(value, 123, new Set(), "Amazon RDS for SQL Server") ??
        (RDS_SQL_SERVER_DATABASES.has(value.toLowerCase()) ?
          "is a system database name in Amazon RDS for SQL Server"
        : undefined),
      username: (value) =>
        rdsName(
          value,
          128,
          RDS_SQL_SERVER_RESERVED,
          "Amazon RDS for SQL Server"
        )
    },
    "Radius.Data/mongoDatabases": {
      database: (value) =>
        (
          utf8Bytes(value) >= 1 &&
          utf8Bytes(value) <= 63 &&
          !/[/\\."$ \x00]/u.test(value)
        ) ?
          undefined
        : 'must be 1 to 63 bytes in UTF-8, without /, \\, ., ", $, spaces, or null characters, in Amazon DocumentDB'
    },
    "Radius.Messaging/rabbitMQ": {
      username: (value) =>
        !/^[A-Za-z0-9._-]{2,100}$/u.test(value) ?
          "must be 2 to 100 ASCII letters, digits, hyphens, periods, or underscores in Amazon MQ"
        : value.toLowerCase() === "guest" ? "is reserved by Amazon MQ"
        : undefined,
      // RabbitMQ reserves names that start with a lowercase amq.
      queue: (value) =>
        (
          utf8Bytes(value) >= 1 &&
          utf8Bytes(value) <= 255 &&
          !value.startsWith("amq.") &&
          !/[\r\n]/u.test(value)
        ) ?
          undefined
        : "must be 1 to 255 bytes in UTF-8, without line breaks, and not start with amq., which RabbitMQ reserves"
    }
  }
};

// The reserved words of the AWS database Recipes, by the Recipe's variable.
// radius-type-definition.live.test.ts compares them with the Recipes in the
// aws-eks pack that the AWS deploy pins.
export const AWS_RESERVED_WORDS = {
  mySqlDatabases: { rdsReservedWords: RDS_MYSQL_RESERVED },
  postgreSqlDatabases: { rdsReservedWords: RDS_POSTGRES_RESERVED },
  sqlServerDatabases: {
    reservedUsernames: RDS_SQL_SERVER_RESERVED,
    reservedDatabaseNames: RDS_SQL_SERVER_DATABASES
  }
};

// What the stage does about a value that breaks a rule. Stage 1 owns
// usernames, and an existing server cannot rename its admin login, so a
// username is never renamed. initSql is sensitive, so its value is not shown.
function fixFor(property) {
  if (property === "username")
    return "Do not rename a username: abort the run and report the conflict.";
  if (property === "initSql") return "Abort the run and report the conflict.";
  if (property === "tls")
    return "Do not change it. Abort the run and report the conflict: the user can ask radius-app-model to run the database in the cluster, or change the source so that the client uses TLS. Ask before you change the source.";
  return "If the app reads this value from a setting, change it to a value that meets the rule. Otherwise keep it, abort the run, and report the conflict.";
}

// A compiled string that starts with `[` and ends with `]` is an expression,
// unless it starts with `[[`, which escapes a literal `[`.
function plainText(text) {
  if (text.startsWith("[[")) return text.slice(1);
  return text.startsWith("[") && text.endsWith("]") ? null : text;
}

const REFERENCE = /^\[(variables|parameters)\('([^']+)'\)\]$/u;

// The string that a compiled property value fixes, or null. It follows
// variables and parameter defaults until it reaches a literal, and stops at a
// cycle. A module's parameter takes the value that the caller passes, which the
// caller already resolved in its own template.
function literalValue(value, template, parameterValues) {
  const seen = new Set();
  let current = value;
  while (typeof current === "string") {
    const reference = REFERENCE.exec(current);
    if (reference === null) return plainText(current);
    const [, kind, name] = reference;
    if (kind === "parameters" && parameterValues.has(name)) {
      const passed = parameterValues.get(name);
      return typeof passed === "string" ? plainText(passed) : null;
    }
    const key = `${kind}:${name}`;
    if (seen.has(key)) return null;
    seen.add(key);
    current =
      kind === "variables" ?
        template.variables?.[name]
      : template.parameters?.[name]?.defaultValue;
  }
  return null;
}

/**
 * Each value in the resources of a compiled template that `provider` rejects,
 * as a line that names the property, the rule, and the fix. It does not walk
 * into modules: validate-bicep.mjs calls it for each module's template, with
 * the module's path and the values that the caller passes to its parameters.
 */
export function providerValueProblems(
  template,
  provider,
  parentPath = "",
  parameterValues = new Map()
) {
  if (!Object.hasOwn(PROVIDERS, provider))
    throw new RangeError(`Unknown provider "${provider}".`);
  const rules = PROVIDERS[provider];
  const problems = [];
  for (const [symbol, resource] of Object.entries(template.resources ?? {})) {
    if (typeof resource?.type !== "string") continue;
    const type = resource.type.split("@")[0];
    if (!Object.hasOwn(rules, type)) continue;
    const properties = resource.properties?.properties;
    const propertyValue = (name) =>
      properties?.[name] === undefined ?
        undefined
      : literalValue(properties[name], template, parameterValues);
    const resourcePath = parentPath ? `${parentPath}.${symbol}` : symbol;
    for (const [property, problemOf] of Object.entries(rules[type])) {
      const value = propertyValue(property);
      if (value === null && FAIL_CLOSED.has(property)) {
        problems.push(
          `${resourcePath}.properties.${property}: the check can't resolve this value, so it may be "optional", which ${problemOf("optional", propertyValue)}. Replace it only with the literal string that it always gives, and run the check again. If that is "optional", or you can't tell: ${fixFor(property)}`
        );
        continue;
      }
      if (typeof value !== "string") continue;
      const problem = problemOf(value, propertyValue);
      if (problem === undefined) continue;
      const shown =
        property === "initSql" ? "the value" : JSON.stringify(value);
      problems.push(
        `${resourcePath}.properties.${property}: ${shown} ${problem}. ${fixFor(property)}`
      );
    }
  }
  return problems;
}
