import type { AwsCleanupCluster, RecipeSecret } from "./aws-cloud-cleanup.js";
import type { AwsJourneyProfile } from "./aws-journey-profile.js";
import { asRecord, list, text } from "./aws-journey-support.js";
import { RECIPE_PREFIX } from "./aws-recipe-names.js";
import {
  serviceLabels,
  type RecipeServiceFootprint,
  type RecipeServiceResource
} from "./aws-recipe-services.js";
import { AWS_RECIPE_POD_POLL_MS } from "./aws-timeout-budget.js";
import { FIXTURE_AWS_SECRET_NAMES } from "./fixture-repository.js";

// What the AWS journey expects of the app each profile deploys, and the
// recipe stage's checks of it. The baseline is the two MySQL databases and
// their client. The recipes baseline adds every other aws-eks recipe service
// on the main environment, and a container, services-client, connected to
// all of them (radius-project/ai-extensions-fixture, baselines/aws-recipes).

/** One Radius resource the RDS recipes back with a DB instance. */
export interface RdsResource {
  readonly type: string;
  readonly name: string;
}

export interface AwsJourneyExpectations {
  // In the order they're created.
  readonly databases: readonly RdsResource[];
  // The containers that get an app role and a Pod Identity association.
  readonly containers: readonly string[];
  // The Secrets the app's `Radius.Security/secrets` resources render.
  readonly secrets: readonly string[];
  // The app's resources whose recipes may return secrets, which Radius
  // keeps in a managed Secret it names after the resource.
  readonly managedSecretOwners: readonly string[];
  // Whether the app has the recipe stage's services.
  readonly recipes: boolean;
}

const MYSQL = "Radius.Data/mySqlDatabases";
const BASELINE_DATABASES: readonly RdsResource[] = [
  { type: MYSQL, name: "cloud-e2e-mysql" },
  { type: MYSQL, name: "cloud-e2e-mysql-late" }
];

/** The container the recipe stage's services are connected to. */
export const SERVICES_CLIENT = "services-client";
/** The Kubernetes container in services-client's Deployment. */
export const SERVICES_CLIENT_CONTAINER = "client";
/** The baseline's client of the first database. */
export const MYSQL_CLIENT = "mysql-client";
/** The MongoDB resource, whose DocumentDB cluster leaves a final snapshot. */
export const MONGO_RESOURCE = "cloud-e2e-mongo";
// The Amazon MQ broker's password, which the RabbitMQ recipe reads.
const RABBITMQ_PASSWORD_SECRET = "cloud-e2e-rabbitmq-password";

const RECIPE_RESOURCES = [
  "cloud-e2e-postgres",
  "cloud-e2e-sqlserver",
  "cloud-e2e-redis",
  MONGO_RESOURCE,
  RABBITMQ_PASSWORD_SECRET,
  "cloud-e2e-rabbitmq",
  "cloud-e2e-search",
  "cloud-e2e-storage",
  "cloud-e2e-models",
  SERVICES_CLIENT
] as const;

/** What the app of a profile is made of. */
export function awsJourneyExpectations(
  profile: AwsJourneyProfile
): AwsJourneyExpectations {
  if (profile === "baseline")
    return {
      databases: BASELINE_DATABASES,
      containers: [MYSQL_CLIENT],
      secrets: FIXTURE_AWS_SECRET_NAMES,
      managedSecretOwners: [],
      recipes: false
    };
  return {
    databases: [
      ...BASELINE_DATABASES,
      { type: "Radius.Data/postgreSqlDatabases", name: "cloud-e2e-postgres" },
      { type: "Radius.Data/sqlServerDatabases", name: "cloud-e2e-sqlserver" }
    ],
    containers: [MYSQL_CLIENT, SERVICES_CLIENT],
    secrets: [...FIXTURE_AWS_SECRET_NAMES, RABBITMQ_PASSWORD_SECRET],
    managedSecretOwners: [
      ...BASELINE_DATABASES.map((item) => item.name),
      MYSQL_CLIENT,
      ...RECIPE_RESOURCES
    ],
    recipes: true
  };
}

// --- Secrets -----------------------------------------------------------------

// Radius names the managed `Radius.Security/secrets` resource it makes from a
// recipe's `result.secrets` `<owner>-<first 8 hex of the owner ID's
// SHA-256>-secrets`, and the Secrets recipe names the Kubernetes Secret after
// that resource (radius-project/radius,
// pkg/dynamicrp/backend/secret/materializer.go, ManagedSecretName). The owner
// ID includes the resource group, so only the pattern is checked.
const MANAGED_SECRET = /^(.+)-[0-9a-f]{8}-secrets$/;

/**
 * How the app's Secrets differ from what its resources render: each fixture
 * Secret must be there, and any other must be a managed Secret of one of the
 * app's resources. Empty when they match.
 */
export function judgeAppSecrets(
  secrets: readonly RecipeSecret[],
  expected: {
    readonly namespace: string;
    readonly known: readonly string[];
    readonly managedSecretOwners: readonly string[];
  }
): string[] {
  const label = (name: string) => `${expected.namespace}/${name}`;
  const found = new Set(secrets.map((item) => label(item.name)));
  const known = new Set(expected.known.map(label));
  const owners = new Set(expected.managedSecretOwners);
  return [
    ...[...known]
      .filter((name) => !found.has(name))
      .map((name) => `Secret ${name} is missing.`),
    ...secrets
      .filter((item) => {
        if (
          item.namespace === expected.namespace &&
          known.has(label(item.name))
        )
          return false;
        const owner = MANAGED_SECRET.exec(item.name)?.[1] ?? "";
        return item.namespace !== expected.namespace || !owners.has(owner);
      })
      .map(
        (item) =>
          `Secret ${item.namespace}/${item.name} carries the app's label but isn't one of its Secrets or a managed Secret <resource>-<hash>-secrets of one of its resources in ${expected.namespace}.`
      )
  ];
}

// --- The services client ------------------------------------------------------

/**
 * The one Deployment named `name` in `namespace` of a `kubectl get -o json`
 * listing. Throws unless there is exactly one.
 */
export function selectDeployment(
  payload: unknown,
  namespace: string,
  name: string
): unknown {
  const matches = list(asRecord(payload)?.items).filter((entry) => {
    const item = asRecord(entry);
    const metadata = asRecord(item?.metadata);
    return (
      text(item?.kind) === "Deployment" &&
      text(metadata?.namespace) === namespace &&
      text(metadata?.name) === name
    );
  });
  if (matches.length !== 1)
    throw new Error(
      `Expected one Deployment ${namespace}/${name}, found ${matches.length}.`
    );
  return matches[0];
}

// --- AWS services --------------------------------------------------------------

const SERVICE_KINDS = [
  ["docdbClusters", "DocumentDB cluster"],
  ["docdbInstances", "DocumentDB instance"],
  ["caches", "ElastiCache serverless cache"],
  ["domains", "OpenSearch domain"],
  ["brokers", "Amazon MQ broker"],
  ["buckets", "S3 bucket"]
] as const;

function ofEnvironment(
  items: readonly RecipeServiceResource[],
  environment: string
): RecipeServiceResource[] {
  return items.filter((item) => item.environment === environment.toLowerCase());
}

/**
 * How the environment's recipe services besides RDS differ from one of each:
 * a DocumentDB cluster and instance, a cache, a domain, a broker, and the
 * bucket the app's storage connection names. Answers the domain too.
 */
export function judgeServiceFootprint(
  footprint: RecipeServiceFootprint,
  environment: string,
  bucket: string
): { readonly problems: string[]; readonly domain: string } {
  const problems: string[] = [];
  for (const [field, noun] of SERVICE_KINDS) {
    const items = ofEnvironment(footprint[field], environment);
    if (items.length !== 1)
      problems.push(
        `Expected one ${noun} for environment ${environment}, found ${items.length}${items.length > 0 ? `: ${items.map((item) => item.id).join(", ")}` : ""}.`
      );
  }
  const only = (items: readonly RecipeServiceResource[]) => {
    const [item, ...extra] = ofEnvironment(items, environment);
    return extra.length === 0 ? item?.id : undefined;
  };
  const found = only(footprint.buckets);
  if (found !== undefined && found !== bucket)
    problems.push(
      `The app's storage connection names bucket ${bucket}, but the environment's bucket is ${found}.`
    );
  // AWS lists these but didn't say whose they are, so none can be counted.
  for (const label of footprint.unresolved)
    problems.push(
      `${label}, so it can't be counted for environment ${environment}.`
    );
  return { problems, domain: only(footprint.domains) ?? "" };
}

/**
 * The environment's recipe services besides RDS that are left, as labels.
 * The DocumentDB final snapshot isn't counted; its own check deletes it. A
 * resource AWS lists but whose tags it didn't give, such as a cache it is
 * deleting, has no environment to filter on, so it always counts as left:
 * the run holds the fixture's lease and started from a clean slate, so a
 * recipe resource in the region is its own.
 */
export function serviceFootprintLeft(
  region: string,
  footprint: RecipeServiceFootprint,
  environment: string
): string[] {
  return [
    ...serviceLabels(region, { ...footprint, docdbSnapshots: [] })
      .filter((item) => item.environment === environment.toLowerCase())
      .map((item) => item.label),
    ...footprint.unresolved
  ];
}

// --- The app role's grants ------------------------------------------------------

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return list(value).map(text);
}

// A policy's statements. IAM allows one statement without the array.
function statements(document: unknown): Array<Record<string, unknown>> {
  const statement = asRecord(document)?.Statement;
  return (Array.isArray(statement) ? statement : [statement])
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
}

/**
 * How services-client's `connections` inline policy differs from the grants
 * its Search, object storage, and models connections return: it must allow
 * something, and name the bucket, the domain, and the Bedrock model. A
 * deny-all policy is what the containers recipe writes when Radius's types
 * don't return `awsIamPolicy` yet (#1373), so it is named as such.
 */
export function judgeConnectionsPolicy(
  document: unknown,
  expected: {
    readonly accountId: string;
    readonly region: string;
    readonly bucket: string;
    readonly domain: string;
    readonly model: string;
  }
): string[] {
  const subject = `The ${SERVICES_CLIENT} app role's connections policy`;
  const allowed = statements(document).filter(
    (item) => text(item.Effect) === "Allow"
  );
  if (allowed.length === 0)
    return [
      `${subject} denies everything, so the containers recipe got no awsIamPolicy from its Search, object storage, or models connections. Radius edge's resource types don't have #1373 yet.`
    ];
  const resources = new Set(allowed.flatMap((item) => strings(item.Resource)));
  const bedrock = [
    `arn:aws:bedrock:${expected.region}:${expected.accountId}:inference-profile/${expected.model}`,
    `arn:aws:bedrock:${expected.region}::foundation-model/${expected.model}`
  ];
  const missing = [
    { arn: `arn:aws:s3:::${expected.bucket}`, type: "object storage" },
    {
      arn: `arn:aws:es:${expected.region}:${expected.accountId}:domain/${expected.domain}`,
      type: "Search"
    }
  ].filter(({ arn }) => !resources.has(arn));
  return [
    ...missing.map(
      ({ arn, type }) =>
        `${subject} doesn't grant ${arn}, so Radius edge's ${type} type may not have #1373's awsIamPolicy yet.`
    ),
    ...(bedrock.some((arn) => resources.has(arn)) ?
      []
    : [
        `${subject} doesn't grant ${bedrock.join(" or ")}, so Radius edge's models type may not have #1373's awsIamPolicy yet.`
      ])
  ];
}

// --- Recipe Pods -----------------------------------------------------------------

/** A Pod a recipe runs once, which Radius doesn't wait for. */
export interface RecipePod {
  // The Radius resource whose recipe makes it, on its `radapp.io/resource`.
  readonly resource: string;
  // Its name: `<recipe name><infix><hash>`.
  readonly prefix: string;
  readonly infix: string;
  readonly what: string;
}

/** The recipe stage's Pods, each of which logs in to its service. */
export const RECIPE_PODS: readonly RecipePod[] = [
  {
    resource: "cloud-e2e-sqlserver",
    prefix: RECIPE_PREFIX.sqlserver,
    infix: "-db-",
    what: "The SQL Server recipe's create-database Pod"
  },
  {
    resource: "cloud-e2e-rabbitmq",
    prefix: RECIPE_PREFIX.rabbitmq,
    infix: "-queue-",
    what: "The RabbitMQ recipe's queue Pod"
  }
];

/** The selector `kubectl get pods` lists the recipe Pods with. */
export function recipePodSelector(pods: readonly RecipePod[]): string {
  return `radapp.io/resource in (${pods.map((pod) => pod.resource).join(",")})`;
}

export interface RecipePodKubernetes {
  // `kubectl get pods --namespace <namespace> --selector <selector> -o json`.
  listPods(
    cluster: AwsCleanupCluster,
    namespace: string,
    selector: string
  ): Promise<unknown>;
}

function describeRestarts(pod: Record<string, unknown> | null): string {
  const status = asRecord(list(asRecord(pod?.status)?.containerStatuses)[0]);
  const restarts = status?.restartCount;
  const last = asRecord(asRecord(status?.lastState)?.terminated);
  if (typeof restarts !== "number" || restarts === 0) return "";
  return ` Its container restarted ${restarts} times${last ? `, last ${text(last.reason) || "exiting"} with code ${String(last.exitCode)}` : ""}.`;
}

/**
 * Where each recipe Pod is: done (Succeeded), failed for good, or still
 * waiting, from a `kubectl get pods -o json` listing.
 */
export function judgeRecipePods(
  payload: unknown,
  pods: readonly RecipePod[]
): { readonly failures: string[]; readonly waiting: string[] } {
  const items = list(asRecord(payload)?.items).map(asRecord);
  const failures: string[] = [];
  const waiting: string[] = [];
  for (const pod of pods) {
    const matches = items.filter((item) => {
      const metadata = asRecord(item?.metadata);
      const name = text(metadata?.name);
      return (
        text(asRecord(metadata?.labels)?.["radapp.io/resource"]) ===
          pod.resource &&
        name.startsWith(pod.prefix) &&
        name.includes(pod.infix)
      );
    });
    const [item, ...extra] = matches;
    if (!item) {
      waiting.push(`${pod.what} for ${pod.resource} doesn't exist.`);
      continue;
    }
    if (extra.length > 0) {
      failures.push(
        `${pod.what} for ${pod.resource} has ${matches.length} Pods, not one.`
      );
      continue;
    }
    const name = text(asRecord(item.metadata)?.name);
    const phase = text(asRecord(item.status)?.phase) || "Pending";
    if (phase === "Succeeded") continue;
    const line = `${pod.what} ${name} is ${phase}.${describeRestarts(item)}`;
    if (phase === "Failed") failures.push(line);
    else waiting.push(line);
  }
  return { failures, waiting };
}

/**
 * Waits up to `timeoutMs` for each recipe Pod to succeed, and answers what
 * still hasn't. A Pod that failed for good ends the wait. A read that fails
 * throws.
 */
export async function waitForRecipePods(
  ports: {
    readonly kubernetes: RecipePodKubernetes;
    sleep(milliseconds: number): Promise<void>;
    now(): number;
  },
  input: {
    readonly cluster: AwsCleanupCluster;
    readonly namespace: string;
    readonly pods: readonly RecipePod[];
    readonly timeoutMs: number;
  }
): Promise<string[]> {
  const deadline = ports.now() + input.timeoutMs;
  for (;;) {
    const { failures, waiting } = judgeRecipePods(
      await ports.kubernetes.listPods(
        input.cluster,
        input.namespace,
        recipePodSelector(input.pods)
      ),
      input.pods
    );
    if (failures.length > 0 || waiting.length === 0) return failures;
    if (ports.now() >= deadline)
      return waiting.map(
        (line) =>
          `${line} Radius doesn't wait for it; it had ${input.timeoutMs / 60_000} more minutes after the deploy.`
      );
    await ports.sleep(AWS_RECIPE_POD_POLL_MS);
  }
}
