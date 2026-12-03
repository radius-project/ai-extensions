import { stateRegistryForEnvironment } from "@radius-project/core";
import { awsAppBoundary } from "../../../src/aws-deploy-role-name.js";
import {
  DELETE_APP_DISPATCHER_FILE,
  DELETE_AWS_FILE,
  DELETE_ENV_AWS_FILE,
  DELETE_ENV_DISPATCHER_FILE,
  DEPLOY_AWS_FILE,
  DEPLOY_DISPATCHER_FILE
} from "../../../src/infra.js";
import { parseTrustSubjects } from "../../../src/server/services/environment-target.js";
import {
  readAws,
  resolveAwsCleanupConfig,
  selectRecipeDbInstances,
  type AwsCleanupCluster,
  type AwsCleanupConfig,
  type AwsRdsScope
} from "./aws-cloud-cleanup.js";
import type { AwsLiveEnvironment } from "./aws-footprint.js";
import {
  asRecord,
  list,
  text,
  type AwsJourneyPorts
} from "./aws-journey-support.js";
import { REQUIRED_DEFAULT_BRANCH_WORKFLOWS } from "./create-environment-journey.js";
import {
  AWS_ENVIRONMENT_NAME_PREFIX,
  FIXTURE_APPLICATION_NAME,
  FIXTURE_RADIUS_ENVIRONMENT_NAMESPACE
} from "./fixture-repository.js";

// What the AWS Cloud E2E spec reads and decides that the support modules of
// each check don't already cover: its configuration, an environment's GitHub
// variables, and the recipe's database.

/**
 * The workflows an AWS environment's lifecycle needs on the default branch:
 * verify, the deploy and delete dispatchers, and their AWS workflows.
 */
export const AWS_REQUIRED_LIFECYCLE_WORKFLOWS: readonly string[] = [
  ...REQUIRED_DEFAULT_BRANCH_WORKFLOWS,
  ...[
    DEPLOY_DISPATCHER_FILE,
    DEPLOY_AWS_FILE,
    DELETE_APP_DISPATCHER_FILE,
    DELETE_AWS_FILE,
    DELETE_ENV_DISPATCHER_FILE,
    DELETE_ENV_AWS_FILE
  ].map((file) => `.github/workflows/${file}`)
];

/** The repository variables the Cloud E2E job passes to the AWS run. */
export const AWS_JOURNEY_VARIABLES = [
  "AIEXT_CLOUD_E2E_AWS_ROLE_ARN",
  "AIEXT_CLOUD_E2E_AWS_REGION",
  "AIEXT_CLOUD_E2E_AWS_EKS_CLUSTER_NAME",
  "AIEXT_CLOUD_E2E_AWS_SECOND_REGION",
  "AIEXT_CLOUD_E2E_AWS_SECOND_EKS_CLUSTER_NAME"
] as const;

export interface AwsJourneyConfig {
  readonly testRoleArn: string;
  // The cleanup's view of the same run, which the leftover check reads with.
  readonly cleanup: AwsCleanupConfig;
}

/**
 * The run's AWS settings, validated by the cleanup's own rules: all five
 * variables or none, neither region Radius's, and two different clusters.
 * Null when none is set. The leftover check reads with them at any age.
 */
export function resolveAwsJourneyConfig(
  env: Readonly<Record<string, string | undefined>>,
  repository: string,
  now: number
): AwsJourneyConfig | null {
  const value = (name: string) => (env[name] ?? "").trim();
  const missing = AWS_JOURNEY_VARIABLES.filter((name) => !value(name));
  if (missing.length === AWS_JOURNEY_VARIABLES.length) return null;
  if (missing.length > 0)
    throw new Error(
      `Set ${AWS_JOURNEY_VARIABLES.join(", ")} together. Missing: ${missing.join(", ")}.`
    );
  const cleanup = resolveAwsCleanupConfig(
    {
      AWS_TEST_ROLE_ARN: value("AIEXT_CLOUD_E2E_AWS_ROLE_ARN"),
      AWS_MAIN_REGION: value("AIEXT_CLOUD_E2E_AWS_REGION"),
      AWS_MAIN_CLUSTER: value("AIEXT_CLOUD_E2E_AWS_EKS_CLUSTER_NAME"),
      AWS_SECOND_REGION: value("AIEXT_CLOUD_E2E_AWS_SECOND_REGION"),
      AWS_SECOND_CLUSTER: value("AIEXT_CLOUD_E2E_AWS_SECOND_EKS_CLUSTER_NAME"),
      FIXTURE_REPOSITORY: repository,
      AWS_ENVIRONMENT_PREFIX: AWS_ENVIRONMENT_NAME_PREFIX,
      MAX_AGE_HOURS: "0",
      FIXTURE_APPLICATION: FIXTURE_APPLICATION_NAME,
      RADIUS_ENVIRONMENT_NAMESPACE: FIXTURE_RADIUS_ENVIRONMENT_NAMESPACE,
      GITHUB_RUN_ID: value("GITHUB_RUN_ID")
    },
    now
  );
  if (!cleanup)
    throw new Error("The AWS Cloud E2E variables could not be read.");
  return { testRoleArn: value("AIEXT_CLOUD_E2E_AWS_ROLE_ARN"), cleanup };
}

export interface AwsEnvironmentExpectation {
  readonly name: string;
  readonly accountId: string;
  readonly repositoryId: number;
  readonly repository: string;
  readonly deployRoleArn: string;
  readonly cluster: AwsCleanupCluster;
  // The namespace picked in the form.
  readonly namespace: string;
  /**
   * The subjects the deploy role must trust for this environment, derived
   * from the repository's identity and OIDC settings rather than from what
   * the product recorded.
   */
  readonly trustSubjects: readonly string[];
}

/**
 * The environment the product created, as its GitHub variables describe it,
 * and everything in them that differs from what the form asked for. The
 * recorded trust subjects must be exactly the expected ones, and the
 * footprint check then proves the deploy role trusts exactly those.
 */
export function readAwsEnvironment(
  expected: AwsEnvironmentExpectation,
  variables: ReadonlyMap<string, string>
): { readonly live: AwsLiveEnvironment; readonly problems: string[] } {
  const problems: string[] = [];
  const read = (name: string) => (variables.get(name) ?? "").trim();
  const check = (name: string, want: string) => {
    const have = read(name);
    if (have !== want)
      problems.push(
        `GitHub environment ${expected.name} has ${name}=${have || "(none)"}, not ${want}.`
      );
  };
  check("AWS_ROLE_ARN", expected.deployRoleArn);
  check("AWS_ACCOUNT_ID", expected.accountId);
  check("AWS_REGION", expected.cluster.region);
  check("AWS_EKS_CLUSTER_NAME", expected.cluster.name);
  check("KUBERNETES_NAMESPACE", expected.namespace);
  check(
    "AWS_APP_BOUNDARY_ARN",
    awsAppBoundary(expected.accountId, expected.repositoryId, expected.name).arn
  );
  check(
    "RADIUS_STATE_REGISTRY",
    stateRegistryForEnvironment(expected.repository, expected.name)
  );
  const recorded = parseTrustSubjects(variables.get("AWS_TRUST_SUBJECTS"));
  if (recorded.length === 0)
    problems.push(
      `GitHub environment ${expected.name} has no AWS_TRUST_SUBJECTS, so its removal can't tell which subjects it added.`
    );
  for (const subject of recorded)
    if (!expected.trustSubjects.includes(subject))
      problems.push(
        `GitHub environment ${expected.name} records trust subject ${subject}, which isn't one this repository's environment presents.`
      );
  if (recorded.length > 0)
    for (const subject of expected.trustSubjects)
      if (!recorded.includes(subject))
        problems.push(
          `GitHub environment ${expected.name} doesn't record trust subject ${subject}.`
        );
  return {
    live: {
      name: expected.name,
      region: expected.cluster.region,
      cluster: expected.cluster.name,
      trustSubjects: [...expected.trustSubjects]
    },
    problems
  };
}

export interface AwsSecretKubernetes {
  // `kubectl get secrets --namespace <namespace> --selector <selector> -o json`.
  listSecrets(
    cluster: AwsCleanupCluster,
    namespace: string,
    selector: string
  ): Promise<unknown>;
}

/**
 * The selector for the Secrets the `Radius.Security/secrets` recipe renders
 * for `application`. The recipe labels them `app` and `resource`, not with
 * the `radapp.io` labels Radius's own workloads carry, so the label reads
 * the cleanup uses don't see them.
 */
export function recipeSecretSelector(application: string): string {
  return `app=${application}`;
}

/**
 * The names in a `kubectl get secrets -o json` listing, sorted. A listing
 * without an items array throws, so it can't read as "no Secrets left".
 */
export function readSecretNames(payload: unknown): string[] {
  const items = asRecord(payload)?.items;
  if (!Array.isArray(items))
    throw new Error('kubectl get secrets carried no "items" array.');
  return items
    .map((item, index) => {
      const name = text(asRecord(asRecord(item)?.metadata)?.name);
      if (!name)
        throw new Error(
          `kubectl get secrets carried an entry at index ${index} with no name.`
        );
      return name;
    })
    .sort();
}

export interface RecipeDatabase {
  /** The Radius resource the instance belongs to. */
  readonly resource: string;
  readonly id: string;
  readonly host: string;
  readonly port: number;
  readonly tags: Readonly<Record<string, string>>;
}

/**
 * The available DB instances the MySQL recipe made for `environment`, one per
 * Radius resource in `resources`, in that order, with their endpoints and
 * tags. Throws unless each resource has exactly one available instance and
 * no other instance belongs to the environment.
 */
export async function readRecipeDatabases(
  ports: Pick<AwsJourneyPorts, "runAws">,
  scope: AwsRdsScope,
  environment: string,
  resources: readonly string[]
): Promise<RecipeDatabase[]> {
  const payload = await readAws(ports, [
    "rds",
    "describe-db-instances",
    "--region",
    scope.region
  ]);
  const ours = selectRecipeDbInstances(payload, scope).filter(
    (item) => item.environment === environment.toLowerCase()
  );
  const where = `in ${scope.region} for environment ${environment}`;
  const raw = new Map(
    list(asRecord(payload)?.DBInstances)
      .map(asRecord)
      .map((item) => [text(item?.DBInstanceIdentifier), item] as const)
  );
  const tagsOf = (id: string) => {
    const tags: Record<string, string> = {};
    for (const tag of list(raw.get(id)?.TagList).map(asRecord))
      tags[text(tag?.Key)] = text(tag?.Value);
    return tags;
  };
  // The recipe tags each instance with its Radius resource's ID, which ends
  // with the resource's name.
  const resourceOf = (id: string) =>
    (tagsOf(id)["radapp.io/resource"] ?? "").split("/").at(-1) ?? "";
  if (ours.length !== resources.length)
    throw new Error(
      `Expected ${resources.length} MySQL recipe DB instances ${where}, one each for ${resources.join(" and ")}, found ${ours.length}${ours.length > 0 ? `: ${ours.map((item) => item.id).join(", ")}` : ""}.`
    );
  return resources.map((resource) => {
    const matches = ours.filter((item) => resourceOf(item.id) === resource);
    if (matches.length !== 1)
      throw new Error(
        `Expected one MySQL recipe DB instance ${where} for ${resource}, found ${matches.length}.`
      );
    const [instance] = matches;
    if (instance.status !== "available")
      throw new Error(
        `RDS DB instance ${instance.id} for ${resource} ${where} is ${instance.status}, not available.`
      );
    const endpoint = asRecord(raw.get(instance.id)?.Endpoint);
    const host = text(endpoint?.Address);
    const port = endpoint?.Port;
    if (!host || typeof port !== "number")
      throw new Error(
        `RDS DB instance ${instance.id} for ${resource} ${where} has no endpoint.`
      );
    return { resource, id: instance.id, host, port, tags: tagsOf(instance.id) };
  });
}
