import {
  AWS_EKS_CLUSTER_ADMIN_POLICY_ARN,
  AWS_MANAGED_TAG,
  AWS_REPOSITORY_ID_TAG,
  AWS_REPOSITORY_TAG,
  buildAwsAppBoundaryPolicy,
  buildAwsAppRolesPolicy,
  buildAwsAppRolesPolicyName,
  buildEnvironmentSuffix,
  buildGitHubTrustPolicy,
  removeGitHubTrustSubject
} from "@radius-project/core";
import {
  awsAppBoundary,
  awsEnvironmentPolicyName,
  defaultAwsDeployRoleName
} from "../../../src/aws-deploy-role-name.js";
import { resolveOidcSubject } from "../../../src/azure-oidc.js";
import { FIXTURE_AWS_SECRET_NAMES } from "../../e2e-cloud/support/fixture-repository.js";
import { RECIPE_PREFIX } from "../../e2e-cloud/support/aws-recipe-names.js";
import { RADIUS_CLEANUP_KINDS } from "../../e2e-cloud/support/radius-workload-kinds.js";
import {
  ApplicationDeleteFailed,
  sweepAwsCloudE2E,
  findAwsLeftovers,
  statePackageName,
  type AwsCleanupConfig,
  type AwsCleanupGitHub,
  type AwsCleanupKubernetes,
  type AwsLeftoverOptions,
  type AwsCleanupPorts,
  type AwsCleanupReport
} from "../../e2e-cloud/support/aws-cloud-cleanup.js";
import {
  createAwsCleanupAccessRemoval,
  NAMESPACE_CONTENT_KINDS,
  readRepositoryId,
  WORKLOAD_SELECTOR
} from "../../e2e-cloud/support/aws-cloud-cleanup-ports.js";
import {
  FakeAws,
  type FakeIamRole,
  type FakeManagedPolicy
} from "./fake-aws.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeKubernetes } from "./fake-kubernetes.js";
import { MemoryDisk, OutsideWorld } from "./stop-points.js";

// The world the AWS Cloud E2E cleanup sweep runs against: the two test
// clusters, the fixture's deploy role, the fixture repository's environments,
// deployment records, and state packages, each environment's app boundary,
// app roles, and Pod Identity associations, and each cluster's workloads. The
// sweep's deploy-role removal is the product's own, composed as the workflow
// composes it, over the same fake AWS and GitHub. Every outside call goes
// through one OutsideWorld, so a test can stop the sweep at any of them.

export const ACCOUNT = "123456789012";
export const REPO = "radius-project/ai-extensions-fixture";
export const REPO_ID = 1361595003;
export const APPLICATION = "cloud-e2e";
export const NAMESPACE = "default-cloud-e2e";
export const PREFIX = "radtest-aws-";
export const MAIN = { region: "us-east-2", name: "ai-extensions-e2e-use2" };
export const SECOND = { region: "us-west-1", name: "ai-extensions-e2e-usw1" };
export const MAIN_VPC = "vpc-main";
export const SECOND_VPC = "vpc-second";
export const ROLE = defaultAwsDeployRoleName(REPO);
export const ROLE_ARN = `arn:aws:iam::${ACCOUNT}:role/${ROLE}`;
export const APP_ROLES_POLICY = buildAwsAppRolesPolicyName(REPO_ID);
// The fixture app's one container.
export const CONTAINER = "web";
// The environment's Kubernetes namespace, where the recipes render the app.
export const APP_NAMESPACE = "default";
const START = Date.parse("2026-11-14T02:23:00Z");
const DAY = 24 * 3600 * 1000;

export interface FakeDeploymentRecord {
  id: number;
  environment: string;
  created_at: string;
}

export interface FakePackage {
  name: string;
  visibility: string;
  repository: string;
  updated_at: string;
}

export interface CleanupScenario {
  readonly outside: OutsideWorld;
  readonly aws: FakeAws;
  readonly github: FakeGitHub;
  readonly kube: FakeKubernetes;
  readonly deployments: FakeDeploymentRecord[];
  readonly packages: Map<string, FakePackage>;
  readonly clock: { now: number };
  ports: AwsCleanupPorts;
  // How delete-application.yml behaves for each environment: "fail" ends
  // failed, "leave" succeeds but leaves the database, the app role, its Pod
  // Identity association, and the recipe Secrets, as when Radius loses
  // track, and `unfinished`
  // throws that error while its run keeps going until the next day.
  readonly appDelete: Map<string, AppDeleteBehavior>;
  // Runs still going, by environment, and the ones that then couldn't sign
  // in because the sweep had removed the access they needed.
  readonly runningDeletes: string[];
  readonly strandedDeletes: string[];
  readonly log: string[];
  // Each environment's trust subjects and cluster, as setup added them.
  readonly subjects: Map<string, string[]>;
  readonly clusters: Map<string, { region: string; name: string }>;
}

export type AppDeleteBehavior = "fail" | "leave" | { unfinished: string };

export function cleanupConfig(
  scenario: Pick<CleanupScenario, "clock">,
  maxAgeHours = 6
): AwsCleanupConfig {
  return {
    repository: REPO,
    application: APPLICATION,
    namespace: NAMESPACE,
    environmentPrefix: PREFIX,
    accountId: ACCOUNT,
    clusters: [MAIN, SECOND],
    deployRoleName: ROLE,
    cutoff: new Date(
      scenario.clock.now - maxAgeHours * 3600 * 1000
    ).toISOString(),
    operationId: "cloud-e2e-cleanup-77"
  };
}

function clusterKey(cluster: { region: string; name: string }): string {
  return `${cluster.region}/${cluster.name}`;
}

function iso(milliseconds: number): string {
  return new Date(milliseconds).toISOString();
}

export function environmentId(name: string): string {
  return `/planes/radius/local/resourcegroups/default/providers/Radius.Core/environments/${name}`;
}

export function recipeTags(environment: string) {
  return [
    {
      Key: "radapp.io/application",
      Value: `/planes/radius/local/resourcegroups/default/providers/Radius.Core/applications/${APPLICATION}`
    },
    { Key: "radapp.io/environment", Value: environmentId(environment) },
    {
      Key: "radapp.io/resource",
      Value: `/planes/radius/local/resourcegroups/default/providers/Radius.Data/mySqlDatabases/db`
    }
  ];
}

/** The cluster security group the fake EKS reports, which recipes attach. */
export function clusterSecurityGroup(cluster: { name: string }): string {
  return `sg-cluster-${cluster.name}`;
}

export function databaseName(environment: string): string {
  return `${RECIPE_PREFIX.mysql}${environment.slice(PREFIX.length).replace(/[^a-z0-9]/g, "")}`;
}

// The 13-character uniqueString the recipes put in their names, here made
// from the environment's name.
function recipeHash(environment: string): string {
  return environment
    .slice(PREFIX.length)
    .replace(/[^a-z0-9]/g, "")
    .padEnd(13, "0")
    .slice(0, 13);
}

/**
 * The names the other aws-eks recipes give an environment's resources:
 * PostgreSQL and SQL Server on RDS, MongoDB on DocumentDB, Redis on
 * ElastiCache Serverless, search on OpenSearch, RabbitMQ on Amazon MQ, and
 * object storage on S3.
 */
export function serviceNames(environment: string, region: string) {
  const hash = recipeHash(environment);
  const prefix = RECIPE_PREFIX;
  return {
    postgresql: `${prefix.postgresql}${hash}`,
    sqlserver: `${prefix.sqlserver}${hash}`,
    mongo: `${prefix.mongo}${hash}`,
    redis: `${prefix.redis}${hash}`,
    search: `${prefix.search}${hash}`,
    rabbitmq: `${prefix.rabbitmq}${hash}`,
    bucket: `${prefix.objectstorage}${hash}-${ACCOUNT}-${region}-an`
  };
}

/** The final cluster snapshot Radius takes when it deletes a DocumentDB cluster. */
export function docdbFinalSnapshot(cluster: string): string {
  return `${cluster}-final-20261114-022300`;
}

/** Both databases the fixture app deploys: the first, then the late one. */
export function databaseNames(environment: string): [string, string] {
  const first = databaseName(environment);
  return [first, `${first}late`];
}

/** The containers Recipe's tags on a container's app role and association. */
export function containerTags(environment: string): Record<string, string> {
  return {
    "radapp.io/application": `/planes/radius/local/resourcegroups/default/providers/Radius.Core/applications/${APPLICATION}`,
    "radapp.io/environment": environmentId(environment),
    "radapp.io/resource": `/planes/radius/local/resourcegroups/default/providers/Radius.Compute/containers/${CONTAINER}`
  };
}

export function tagList(tags: Record<string, string>) {
  return Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
}

/**
 * The containers Recipe's role name: `take('radius-app-<name>', 50)`, a dash,
 * and a 13-character uniqueString, here made from the environment's name.
 */
export function appRoleName(environment: string): string {
  const unique = environment
    .slice(PREFIX.length)
    .replace(/[^a-z0-9]/g, "")
    .padEnd(13, "0")
    .slice(0, 13);
  return `radius-app-${CONTAINER}-${unique}`;
}

/** The environment's app boundary, as setup names it. */
export function appBoundary(environment: string) {
  return awsAppBoundary(ACCOUNT, REPO_ID, environment);
}

/**
 * The deploy role's trust policy for `subjects`, as setup and delete leave it.
 * With none, it is the single deny statement the product writes when the
 * last environment goes.
 */
export function deployRoleTrust(subjects: readonly string[]): unknown {
  if (subjects.length > 0) return buildGitHubTrustPolicy(ACCOUNT, subjects);
  const last = `repo:${REPO}:environment:last`;
  return removeGitHubTrustSubject(
    buildGitHubTrustPolicy(ACCOUNT, [last]),
    ACCOUNT,
    last
  ).policy;
}

function rebuildTrust(scenario: CleanupScenario): void {
  const role = scenario.aws.role(ROLE);
  if (!role) throw new Error("The scenario's deploy role is missing.");
  role.AssumeRolePolicyDocument = deployRoleTrust(
    [...scenario.subjects.values()].flat()
  );
}

function githubPort(scenario: CleanupScenario): AwsCleanupGitHub {
  const { outside, github } = scenario;
  return {
    // As the workflow's port reads it: `gh api repos/<repo>`.
    readRepositoryId: () => readRepositoryId(outside.readGitHubJson, REPO),
    listEnvironments: () =>
      outside.outside("GET environments", false, () => [
        {
          total_count: github.environments.size,
          environments: [...github.environments.values()].map((item) => ({
            name: item.name,
            id: item.id,
            created_at: item.createdAt
          }))
        }
      ]),
    readEnvironmentVariables: (environment) =>
      outside.outside(`GET ${environment} variables`, false, () => {
        const found = github.environment(environment);
        if (!found) throw new Error(`HTTP 404 for ${environment}`);
        return Object.fromEntries(found.variables);
      }),
    deleteApplication: (environment, application) =>
      outside.outside(
        `dispatch delete-application ${environment}`,
        true,
        () => {
          if (application !== APPLICATION)
            throw new Error(`Unexpected application ${application}`);
          const behavior = scenario.appDelete.get(environment);
          // As the port does, a run that ended, failed or not, while an
          // earlier one for the environment is still going doesn't count.
          if (
            typeof behavior !== "object" &&
            scenario.runningDeletes.includes(environment)
          )
            throw new Error(
              `delete-application.yml run 9 ${behavior === "fail" ? "ended failure" : "succeeded"}. Run 8 for ${environment} is still going.`
            );
          if (behavior === "fail")
            throw new ApplicationDeleteFailed(
              "delete-application.yml run 9 ended failure."
            );
          if (typeof behavior === "object") {
            scenario.runningDeletes.push(environment);
            throw new Error(behavior.unfinished);
          }
          // The delete workflow signs in as the deploy role through the
          // environment's trust subject and acts with its inline policy.
          if (!canSignIn(scenario, environment))
            throw new ApplicationDeleteFailed(
              "delete-application.yml run 9 ended failure: Could not assume the deploy role."
            );
          // Cloud Control deletes the app role with the deploy role's
          // app-roles policy.
          if (
            scenario.aws.role(appRoleName(environment)) &&
            !scenario.aws.role(ROLE)?.inline.has(APP_ROLES_POLICY)
          )
            throw new ApplicationDeleteFailed(
              "delete-application.yml run 9 ended failure: AccessDenied for iam:DeleteRole."
            );
          deleteApplication(scenario, environment, behavior === "leave");
        }
      ),
    listDeployments: () =>
      outside.outside("GET deployments", false, () => [
        scenario.deployments.map((item) => ({ ...item }))
      ]),
    deleteDeployment: (id) =>
      outside.outside(`DELETE deployment ${id}`, true, () => {
        const index = scenario.deployments.findIndex((item) => item.id === id);
        if (index >= 0) scenario.deployments.splice(index, 1);
      }),
    listPackages: () =>
      outside.outside("GET packages", false, () => [
        [...scenario.packages.values()].map((item) => ({ ...item }))
      ]),
    deletePackage: (name) =>
      outside.outside(`DELETE package ${name}`, true, () =>
        scenario.packages.delete(name) ? "deleted" : "absent"
      ),
    deleteEnvironment: (environment) =>
      outside.outside(`DELETE environment ${environment}`, true, () => {
        github.deleteEnvironment(environment);
      })
  };
}

function kubernetesPort(scenario: CleanupScenario): AwsCleanupKubernetes {
  const { outside, kube } = scenario;
  return {
    listWorkloads: (cluster) =>
      outside.outside(`kubectl get workloads ${cluster.name}`, false, () =>
        kube.list(clusterKey(cluster), RADIUS_CLEANUP_KINDS, WORKLOAD_SELECTOR)
      ),
    deleteWorkload: (cluster, workload) =>
      outside.outside(
        `kubectl delete ${workload.kind} ${workload.name} ${cluster.name}`,
        true,
        () =>
          kube.delete(
            clusterKey(cluster),
            workload.kind,
            workload.name,
            workload.namespace,
            "foreground"
          )
      ),
    namespaceExists: (cluster, namespace) =>
      outside.outside(`kubectl get namespace ${cluster.name}`, false, () =>
        kube.namespaceExists(clusterKey(cluster), namespace)
      ),
    listNamespaceWorkloads: (cluster, namespace) =>
      outside.outside(
        `kubectl get -n ${namespace} ${cluster.name}`,
        false,
        () =>
          kube.listNamespace(
            clusterKey(cluster),
            namespace,
            NAMESPACE_CONTENT_KINDS.split(",")
          )
      ),
    deleteNamespace: (cluster, namespace) =>
      outside.outside(`kubectl delete namespace ${cluster.name}`, true, () =>
        kube.deleteNamespace(clusterKey(cluster), namespace)
      ),
    listSecrets: (cluster, selector) =>
      outside.outside(`kubectl get secrets ${cluster.name}`, false, () =>
        kube.list(clusterKey(cluster), ["secrets"], selector)
      ),
    deleteSecret: (cluster, namespace, name) =>
      outside.outside(
        `kubectl delete Secret ${name} ${cluster.name}`,
        true,
        () => kube.delete(clusterKey(cluster), "Secret", name, namespace)
      )
  };
}

// What the other aws-eks recipes create for one deploy: PostgreSQL and SQL
// Server on RDS, and the services below. DocumentDB isn't
// offered in the second cluster's region, so the MongoDB recipe only runs on
// the main cluster.
function addRecipeServices(
  scenario: CleanupScenario,
  environment: string,
  cluster: { region: string; name: string },
  vpc: string,
  bucketObjects: number
): void {
  const names = serviceNames(environment, cluster.region);
  const tags = recipeTags(environment);
  const securityGroup = clusterSecurityGroup(cluster);
  for (const [name, engine] of [
    [names.postgresql, "postgres"],
    [names.sqlserver, "sqlserver-ex"]
  ] as const)
    scenario.aws.rds.addRecipeDatabase({
      name,
      region: cluster.region,
      vpcId: vpc,
      tags,
      engine
    });
  if (cluster.region === MAIN.region)
    scenario.aws.rds.addDocDbDatabase({
      name: names.mongo,
      region: cluster.region,
      vpcId: vpc,
      tags
    });
  scenario.aws.elasticache.addCache({
    name: names.redis,
    region: cluster.region,
    securityGroupIds: [securityGroup],
    tags
  });
  scenario.aws.opensearch.addDomain({
    name: names.search,
    region: cluster.region,
    vpcId: vpc,
    tags
  });
  scenario.aws.mq.addBroker({
    name: names.rabbitmq,
    region: cluster.region,
    securityGroups: [securityGroup],
    tags: Object.fromEntries(tags.map((tag) => [tag.Key, tag.Value]))
  });
  scenario.aws.s3.addBucket({
    name: names.bucket,
    region: cluster.region,
    tags,
    objects: bucketObjects,
    deleteMarkers: bucketObjects > 0 ? 1 : 0,
    uploads: bucketObjects > 0 ? 1 : 0
  });
}

/**
 * What delete-application.yml does for an environment: Cloud Control deletes
 * the database with a final snapshot that carries its tags, and the
 * container's Pod Identity association and app role, and Radius deletes the
 * workloads it rendered. When the workflow ends, the snapshot is still being
 * created and its copied tags haven't shown yet, and IAM still counts the
 * deleted role against its boundary for a while.
 */
function deleteApplication(
  scenario: CleanupScenario,
  environment: string,
  leave: boolean
): void {
  const variables = scenario.github.environment(environment)?.variables;
  const region = variables?.get("AWS_REGION") ?? "";
  const cluster = variables?.get("AWS_EKS_CLUSTER_NAME") ?? "";
  const rds = scenario.aws.rds;
  for (const name of databaseNames(environment)) {
    const instance = rds.instances.get(`${region}:${name}`);
    if (!instance || leave) continue;
    rds.addSnapshot({
      id: `rds-snapshot-${name}`,
      region,
      instanceId: name,
      vpcId: instance.vpcId,
      tags: instance.tags,
      status: "creating",
      tagReads: rds.copiedTagReads
    });
    rds.instances.delete(`${region}:${name}`);
    rds.subnetGroups.delete(`${region}:${name}`);
    rds.parameterGroups.delete(`${region}:${name}`);
  }
  const bucketKept =
    leave ? false : deleteRecipeServices(scenario, environment, region);
  const appRole = scenario.aws.role(appRoleName(environment));
  if (appRole && !leave) {
    const podIdentity = scenario.aws.clusters.get(
      `${region}:${cluster}`
    )?.podIdentity;
    for (const [id, item] of podIdentity ?? [])
      if (item.roleArn === appRole.Arn) podIdentity?.delete(id);
    scenario.aws.removeRole(appRole.RoleName);
  }
  // Radius deletes what it rendered, and the probe Jobs go with it, in the
  // background: the ReplicaSets and Pods outlive their Deployment a while.
  const key = `${region}/${cluster}`;
  for (const item of scenario.kube.objects(key))
    if (
      !item.owner &&
      item.terminating === undefined &&
      item.labels["radapp.io/environment"] === environment
    )
      scenario.kube.delete(key, item.kind, item.name, item.namespace);
  // And the recipe Secrets, by the IDs it recorded for them.
  if (!leave)
    for (const item of scenario.kube.objects(key))
      if (isRecipeSecret(item) && item.terminating === undefined)
        scenario.kube.delete(key, item.kind, item.name, item.namespace);
  // Cloud Control can't delete a bucket that has objects, so the delete
  // fails, as radius-project/radius#14106 describes.
  if (bucketKept)
    throw new ApplicationDeleteFailed(
      "delete-application.yml run 9 ended failure: BucketNotEmpty."
    );
}

// What Radius deletes of the other recipes' resources: DocumentDB takes a
// final cluster snapshot with the cluster's tags, still being created when
// the delete ends. Answers whether it had to keep a bucket with objects.
function deleteRecipeServices(
  scenario: CleanupScenario,
  environment: string,
  region: string
): boolean {
  const names = serviceNames(environment, region);
  const { rds, elasticache, opensearch, mq, s3 } = scenario.aws;
  for (const name of [names.postgresql, names.sqlserver]) {
    const instance = rds.instances.get(`${region}:${name}`);
    if (!instance) continue;
    rds.addSnapshot({
      id: `rds-snapshot-${name}`,
      region,
      instanceId: name,
      vpcId: instance.vpcId,
      tags: instance.tags,
      status: "creating",
      tagReads: rds.copiedTagReads
    });
    rds.instances.delete(`${region}:${name}`);
    rds.subnetGroups.delete(`${region}:${name}`);
    rds.parameterGroups.delete(`${region}:${name}`);
  }
  const cluster = rds.clusters.get(`${region}:${names.mongo}`);
  if (cluster) {
    rds.addClusterSnapshot({
      id: docdbFinalSnapshot(names.mongo),
      region,
      clusterId: names.mongo,
      vpcId: rds.subnetGroups.get(`${region}:${names.mongo}`)?.vpcId ?? "",
      tags: cluster.tags,
      status: "creating",
      tagReads: rds.copiedTagReads
    });
    rds.instances.delete(`${region}:${names.mongo}`);
    rds.clusters.delete(`${region}:${names.mongo}`);
    rds.subnetGroups.delete(`${region}:${names.mongo}`);
  }
  elasticache.caches.delete(`${region}:${names.redis}`);
  opensearch.domains.delete(`${region}:${names.search}`);
  for (const [id, broker] of mq.brokers)
    if (broker.region === region && broker.name === names.rabbitmq)
      mq.brokers.delete(id);
  const bucket = s3.buckets.get(names.bucket);
  if (bucket && bucket.versions.length + bucket.uploads.length > 0) return true;
  s3.buckets.delete(names.bucket);
  return false;
}

// A new process's ports: nothing a crashed run cached carries over.
function createPorts(scenario: CleanupScenario): AwsCleanupPorts {
  const { outside, github, clock, log } = scenario;
  const sleep = async (milliseconds: number) => {
    clock.now += milliseconds;
  };
  return {
    runAws: outside.runAws,
    github: githubPort(scenario),
    kubernetes: kubernetesPort(scenario),
    removeAccess: createAwsCleanupAccessRemoval({
      repository: REPO,
      runAws: outside.runAws,
      runGitHubJson: outside.readGitHubJson,
      // The production ports answer a failed read with ok: false.
      environments: {
        listEnvironmentNames: (repo) =>
          outside
            .outside(`GET /repos/${repo}/environments`, false, () => ({
              ok: true as const,
              names: [...github.environments.values()].map(({ name }) => name)
            }))
            .catch((error: Error) => ({
              ok: false as const,
              reason: error.message
            })),
        readEnvironmentVariables: (repo, name) =>
          outside
            .outside(
              `GET /repos/${repo}/environments/${name}/variables`,
              false,
              () => {
                const found = github.environment(name);
                return found ?
                    {
                      ok: true as const,
                      variables: Object.fromEntries(found.variables)
                    }
                  : { ok: false as const, reason: "HTTP 404" };
              }
            )
            .catch((error: Error) => ({
              ok: false as const,
              reason: error.message
            }))
      },
      sleep,
      now: () => clock.now
    }),
    sleep,
    now: () => clock.now,
    log: (line: string) => log.push(line)
  };
}

/** The two clusters, the deploy role with no environment, and nothing else. */
export function createCleanupScenario(): CleanupScenario {
  const clock = { now: START };
  const aws = new FakeAws({
    accountId: ACCOUNT,
    now: () => (clock.now += 1000)
  });
  aws.accessEntryLagReads = 1;
  aws.iamSettleMs = 10_000;
  aws.addCluster(MAIN.name, MAIN.region, "API", MAIN_VPC);
  aws.addCluster(SECOND.name, SECOND.region, "API", SECOND_VPC);
  aws.addNodegroup(MAIN.region, MAIN.name, "default", {
    minSize: 0,
    maxSize: 2,
    desiredSize: 0
  });
  aws.addNodegroup(MAIN.region, MAIN.name, "isolated", {
    minSize: 0,
    maxSize: 1,
    desiredSize: 0
  });
  aws.addGitHubProvider();
  aws.addRole({
    name: ROLE,
    trust: deployRoleTrust([]),
    tags: [
      { Key: "radius-managed", Value: "true" },
      { Key: "radius-repository", Value: REPO },
      { Key: "radius-repository-id", Value: String(REPO_ID) }
    ]
  });
  const github = new FakeGitHub(REPO, REPO_ID, 7);
  const kube = new FakeKubernetes();
  for (const cluster of [MAIN, SECOND]) kube.addCluster(clusterKey(cluster));
  const outside = new OutsideWorld(aws, github, new MemoryDisk());
  const log: string[] = [];
  const scenario = {
    outside,
    aws,
    github,
    kube,
    deployments: [],
    packages: new Map(),
    clock,
    appDelete: new Map(),
    runningDeletes: [],
    strandedDeletes: [],
    log,
    subjects: new Map(),
    clusters: new Map(),
    ports: undefined as never
  } as CleanupScenario;
  scenario.ports = createPorts(scenario);
  return scenario;
}

export interface AwsEnvironmentOptions {
  readonly cluster?: "main" | "second";
  // Hours before the sweep starts.
  readonly ageHours?: number;
  // Deployed: a database, its workloads and recipe Secrets, a deployment
  // record, and state.
  readonly deployed?: boolean;
  // Objects the app wrote to its bucket, which the app delete can't delete.
  readonly bucketObjects?: number;
  // A role outside the app path that still uses the environment's app
  // boundary. The sweep doesn't own it, so IAM keeps refusing to delete the
  // boundary.
  readonly appRoleKeepsBoundary?: boolean;
}

/**
 * An AWS environment as setup and a deploy leave it: the GitHub environment
 * and its variables, the role's trust subjects, inline policy, and the
 * repository's app-roles policy, the environment's app boundary, and the
 * cluster's access entry, and, once deployed, the recipe's database, the
 * container's app role and Pod Identity association, the app's workloads,
 * the recipe Secrets, a deployment record, and the state package.
 */
export async function addAwsEnvironment(
  scenario: CleanupScenario,
  name: string,
  options: AwsEnvironmentOptions = {}
): Promise<void> {
  const cluster = options.cluster === "second" ? SECOND : MAIN;
  const vpc = options.cluster === "second" ? SECOND_VPC : MAIN_VPC;
  const created = iso(
    scenario.clock.now - (options.ageHours ?? 30) * 3600 * 1000
  );
  const oidc = await resolveOidcSubject(
    {
      targetRepo: REPO,
      envName: name,
      suffix: buildEnvironmentSuffix(name)
    },
    async (apiPath) => scenario.github.readJson(apiPath)
  );
  const subjects = oidc.federatedCredentials.map((item) => item.subject);
  scenario.subjects.set(name, subjects);
  scenario.clusters.set(name, cluster);
  rebuildTrust(scenario);
  scenario.aws.role(ROLE)?.inline.set(awsEnvironmentPolicyName(REPO_ID, name), {
    Version: "2012-10-17",
    Statement: []
  });
  scenario.aws
    .role(ROLE)
    ?.inline.set(APP_ROLES_POLICY, buildAwsAppRolesPolicy(ACCOUNT, REPO_ID));
  if (!scenario.aws.policies.has(appBoundary(name).arn))
    addAppBoundary(scenario, name, cluster.region);
  if (options.appRoleKeepsBoundary)
    scenario.aws.addRole({
      name: `radius-app-web-${name}`,
      trust: { Version: "2012-10-17", Statement: [] },
      boundary: appBoundary(name).arn
    });
  const entries = scenario.aws.clusters.get(
    `${cluster.region}:${cluster.name}`
  )?.entries;
  if (!entries?.has(ROLE_ARN))
    scenario.aws.addAccessEntry(
      cluster.region,
      cluster.name,
      ROLE_ARN,
      { "radius-managed": "true", "radius-operation": `op-${name}` },
      [AWS_EKS_CLUSTER_ADMIN_POLICY_ARN]
    );
  const environment = scenario.github.addEnvironment(name, {
    AWS_ROLE_ARN: ROLE_ARN,
    AWS_REGION: cluster.region,
    AWS_ACCOUNT_ID: ACCOUNT,
    AWS_EKS_CLUSTER_NAME: cluster.name,
    AWS_TRUST_SUBJECTS: JSON.stringify(subjects),
    RADIUS_MANAGED: "true",
    KUBERNETES_NAMESPACE: APP_NAMESPACE
  });
  environment.createdAt = created;
  scenario.kube.addNamespace(clusterKey(cluster), NAMESPACE);
  if (!options.deployed) return;
  for (const database of databaseNames(name))
    scenario.aws.rds.addRecipeDatabase({
      name: database,
      region: cluster.region,
      vpcId: vpc,
      tags: recipeTags(name)
    });
  addRecipeServices(scenario, name, cluster, vpc, options.bucketObjects ?? 0);
  const appRole = addAppRole(scenario, name);
  scenario.aws.addPodIdentityAssociation(cluster.region, cluster.name, {
    namespace: NAMESPACE,
    serviceAccount: `radius-app-${CONTAINER}`,
    roleArn: appRole.Arn,
    tags: containerTags(name)
  });
  addRenderedContainer(scenario, clusterKey(cluster), name, created);
  addRecipeSecrets(scenario, clusterKey(cluster), created);
  addDeployRecord(scenario, name, created);
}

// The environment's app boundary, as setup creates it.
function addAppBoundary(
  scenario: CleanupScenario,
  environment: string,
  region: string
): FakeManagedPolicy {
  const boundary = appBoundary(environment);
  return scenario.aws.addManagedPolicy({
    path: boundary.path,
    name: boundary.name,
    document: buildAwsAppBoundaryPolicy(ACCOUNT, region),
    tags: [
      { Key: AWS_MANAGED_TAG, Value: "true" },
      { Key: AWS_REPOSITORY_TAG, Value: REPO },
      { Key: AWS_REPOSITORY_ID_TAG, Value: String(REPO_ID) }
    ]
  });
}

export const POD_IDENTITY_TRUST = {
  Version: "2012-10-17",
  Statement: [
    {
      Effect: "Allow",
      Principal: { Service: "pods.eks.amazonaws.com" },
      Action: ["sts:AssumeRole", "sts:TagSession"]
    }
  ]
};

// The container's app role, as the containers Recipe creates it.
function addAppRole(
  scenario: CleanupScenario,
  environment: string
): FakeIamRole {
  const boundary = appBoundary(environment);
  return scenario.aws.addRole({
    name: appRoleName(environment),
    trust: POD_IDENTITY_TRUST,
    path: boundary.path,
    boundary: boundary.arn,
    tags: tagList(containerTags(environment)),
    inline: { connections: { Version: "2012-10-17", Statement: [] } }
  });
}

/**
 * What the containers Recipe renders for the app's container, and what the
 * Deployment's controllers make from it, all with the Recipe's labels: the
 * ServiceAccount, the Deployment, its ReplicaSet, and its Pod.
 */
function addRenderedContainer(
  scenario: CleanupScenario,
  key: string,
  environment: string,
  created: string
): void {
  const suffix = environment.slice(PREFIX.length);
  const labels = {
    "radapp.io/environment": environment,
    "radapp.io/application": APPLICATION,
    "radapp.io/resource": CONTAINER
  };
  const add = (
    kind: string,
    name: string,
    owner?: { kind: string; name: string }
  ) =>
    scenario.kube.addWorkload(key, {
      kind,
      name,
      namespace: NAMESPACE,
      labels,
      creationTimestamp: created,
      ...(owner ? { owner } : {})
    });
  add("ServiceAccount", `radius-app-${CONTAINER}`);
  add("Deployment", CONTAINER);
  add("ReplicaSet", `${CONTAINER}-${suffix}`, {
    kind: "Deployment",
    name: CONTAINER
  });
  add("Pod", `${CONTAINER}-${suffix}-a`, {
    kind: "ReplicaSet",
    name: `${CONTAINER}-${suffix}`
  });
}

function isRecipeSecret(item: {
  kind: string;
  labels: Record<string, string>;
}): boolean {
  return (
    item.kind === "Secret" &&
    item.labels.app === APPLICATION &&
    "resource" in item.labels
  );
}

/**
 * What the secrets recipe renders for the app's `Radius.Security/secrets`
 * resources: a Secret named after each, labelled only `app` and `resource`.
 * Every environment's have the same names, so a deploy on a cluster that
 * still has them updates them in place.
 */
function addRecipeSecrets(
  scenario: CleanupScenario,
  key: string,
  created: string
): void {
  for (const name of FIXTURE_AWS_SECRET_NAMES)
    if (
      !scenario.kube
        .objects(key)
        .some(
          (item) =>
            item.kind === "Secret" &&
            item.name === name &&
            item.namespace === APP_NAMESPACE
        )
    )
      scenario.kube.addWorkload(key, {
        kind: "Secret",
        name,
        namespace: APP_NAMESPACE,
        labels: { app: APPLICATION, resource: name },
        creationTimestamp: created
      });
}

/** The recipe Secrets on every cluster, as `cluster Secret namespace/name`. */
export function recipeSecrets(scenario: CleanupScenario): string[] {
  return [...scenario.kube.clusters]
    .flatMap(([key, cluster]) =>
      cluster.workloads
        .filter(isRecipeSecret)
        .map((item) => `${key} Secret ${item.namespace}/${item.name}`)
    )
    .sort();
}

/**
 * What the failed-deploy stage leaves on an environment's cluster once its
 * fixed redeploy succeeded: the `rejected` Secret, in the environment's
 * namespace, with the recipe's two labels.
 */
export function addFailedDeploySecret(
  scenario: CleanupScenario,
  cluster: { region: string; name: string }
): void {
  scenario.kube.addWorkload(clusterKey(cluster), {
    kind: "Secret",
    name: "rejected",
    namespace: APP_NAMESPACE,
    labels: { app: APPLICATION, resource: "rejected" },
    creationTimestamp: iso(scenario.clock.now - 30 * 3600 * 1000)
  });
}

/**
 * The GitHub deployment record and state package a deploy leaves, whether it
 * succeeded or failed.
 */
export function addDeployRecord(
  scenario: CleanupScenario,
  environment: string,
  created = iso(scenario.clock.now - 30 * 3600 * 1000)
): void {
  scenario.deployments.push({
    id: 1000 + scenario.deployments.length,
    environment,
    created_at: created
  });
  const statePackage = statePackageName(REPO, environment);
  scenario.packages.set(statePackage, {
    name: statePackage,
    visibility: "private",
    repository: REPO,
    updated_at: created
  });
}

/**
 * What an environment deleted a week ago left when its app delete lost track
 * of its app role: the role, and the app boundary it still uses.
 */
export function addOrphanedAppRole(
  scenario: CleanupScenario,
  environment: string
): FakeIamRole {
  addAppBoundary(scenario, environment, MAIN.region).CreateDate = iso(
    scenario.clock.now - 7 * DAY
  );
  return addAppRole(scenario, environment);
}

/**
 * An app role in the environment's folder without the Recipe's environment
 * tag, as when Cloud Control made the role but its tags didn't apply. The
 * sweep can't tie it to the environment, so it keeps it, and the environment
 * keeps everything step 4 removes while it is there.
 */
export function addUntaggedAppRole(
  scenario: CleanupScenario,
  environment: string
): FakeIamRole {
  return scenario.aws.addRole({
    name: `radius-app-untagged-${environment.slice(PREFIX.length)}`,
    trust: POD_IDENTITY_TRUST,
    path: appBoundary(environment).path
  });
}

/** Run the sweep once, as one scheduled cleanup run does. */
export function runSweep(
  scenario: CleanupScenario,
  maxAgeHours = 6
): Promise<AwsCleanupReport> {
  return sweepAwsCloudE2E(cleanupConfig(scenario, maxAgeHours), scenario.ports);
}

/** The leftover check, as the job's last step runs it. */
export function runVerify(
  scenario: CleanupScenario,
  options: AwsLeftoverOptions = {}
) {
  return findAwsLeftovers(cleanupConfig(scenario), scenario.ports, options);
}

// The delete workflow signs in as the deploy role through the environment's
// trust subject and acts with its inline policy.
function canSignIn(scenario: CleanupScenario, environment: string): boolean {
  const access = retryInputs(scenario, environment);
  return (
    access.includes("policy") &&
    access.some((item) => item.startsWith("trust "))
  );
}

/**
 * The next day's run: a new process, a day later. Each delete run still going
 * has ended by then, and records whether it could still sign in.
 */
export function nextDay(scenario: CleanupScenario): void {
  for (const environment of scenario.runningDeletes.splice(0))
    if (!canSignIn(scenario, environment))
      scenario.strandedDeletes.push(environment);
  scenario.outside.startProcess();
  scenario.ports = createPorts(scenario);
  scenario.clock.now += DAY;
  scenario.aws.settle();
  scenario.kube.settle();
}

/** What one environment still has that a retry of its cleanup needs. */
export function retryInputs(scenario: CleanupScenario, name: string): string[] {
  const role = scenario.aws.role(ROLE);
  const trust = JSON.stringify(role?.AssumeRolePolicyDocument ?? {});
  const cluster = scenario.clusters.get(name);
  return [
    scenario.github.environment(name) ? "GitHub environment" : "",
    ...(scenario.subjects.get(name) ?? []).map((subject) =>
      trust.includes(subject) ? `trust ${subject}` : ""
    ),
    role?.inline.has(awsEnvironmentPolicyName(REPO_ID, name)) ? "policy" : "",
    scenario.aws.policies.has(appBoundary(name).arn) ? "boundary" : "",
    (
      scenario.aws.clusters
        .get(`${cluster?.region}:${cluster?.name}`)
        ?.entries.has(ROLE_ARN)
    ) ?
      "access entry"
    : "",
    scenario.packages.has(statePackageName(REPO, name)) ? "state" : ""
  ].filter(Boolean);
}

/** The app resources one environment still has in AWS and Kubernetes. */
export function appResources(
  scenario: CleanupScenario,
  name: string
): string[] {
  const tag = environmentId(name);
  const rds = scenario.aws.rds;
  // A resource with Radius's cleanup tag is Radius's, whatever else it says.
  const tagged = (tags: Array<{ Key: string; Value: string }>) =>
    tags.some((item) => item.Value === tag) &&
    !tags.some((item) => item.Key === "RadiusCreationTimestamp");
  // App roles are the environment's only in its folder of the fixture
  // repository's app path.
  const folder = `arn:aws:iam::${ACCOUNT}:role${appBoundary(name).path}`;
  return [
    ...[...rds.instances.values()]
      .filter((item) => tagged(item.tags))
      .map((item) => `instance ${item.id}`),
    ...[...rds.subnetGroups.values()]
      .filter((item) => tagged(item.tags))
      .map((item) => `subnet group ${item.name}`),
    ...[...rds.parameterGroups.values()]
      .filter((item) => tagged(item.tags))
      .map((item) => `parameter group ${item.name}`),
    ...[...rds.snapshots.values()]
      .filter((item) => tagged(item.tags))
      .map((item) => `snapshot ${item.id}`),
    ...[...rds.clusters.values()]
      .filter((item) => tagged(item.tags))
      .map((item) => `DocumentDB cluster ${item.id}`),
    ...[...rds.clusterSnapshots.values()]
      .filter((item) => tagged(item.tags))
      .map((item) => `cluster snapshot ${item.id}`),
    ...[...scenario.aws.elasticache.caches.values()]
      .filter((item) => tagged(item.tags))
      .map((item) => `cache ${item.name}`),
    ...[...scenario.aws.opensearch.domains.values()]
      .filter((item) => tagged(item.tags))
      .map((item) => `domain ${item.name}`),
    ...[...scenario.aws.mq.brokers.values()]
      .filter((item) => tagged(tagList(item.tags)))
      .map((item) => `broker ${item.name}`),
    ...[...scenario.aws.s3.buckets.values()]
      .filter((item) => tagged(item.tags))
      .map((item) => `bucket ${item.name}`),
    ...[...scenario.aws.roles.values()]
      .filter((item) => item.Arn.startsWith(folder) && tagged(item.Tags))
      .map((item) => `app role ${item.RoleName}`),
    ...[...scenario.aws.clusters.values()].flatMap((cluster) =>
      [...cluster.podIdentity.values()]
        .filter(
          (item) =>
            item.roleArn.startsWith(folder) && tagged(tagList(item.tags))
        )
        .map(
          (item) =>
            `${cluster.name} association ${item.namespace}/${item.serviceAccount}`
        )
    ),
    ...[...scenario.kube.clusters].flatMap(([key, cluster]) =>
      cluster.workloads
        .filter((item) => item.labels["radapp.io/environment"] === name)
        .map((item) => `${key} ${item.kind} ${item.namespace}/${item.name}`)
    )
  ];
}
