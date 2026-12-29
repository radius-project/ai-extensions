import { describe, expect, it } from "vitest";
import {
  ACCOUNT,
  addAwsEnvironment,
  clusterSecurityGroup,
  docdbFinalSnapshot,
  addOrphanedAppRole,
  APP_ROLES_POLICY,
  appBoundary,
  appResources,
  appRoleName,
  containerTags,
  createCleanupScenario,
  APP_NAMESPACE,
  APPLICATION,
  MAIN,
  MAIN_VPC,
  NAMESPACE,
  POD_IDENTITY_TRUST,
  SECOND,
  nextDay,
  recipeSecrets,
  recipeTags,
  REPO,
  retryInputs,
  ROLE,
  runSweep,
  runVerify,
  tagList,
  type CleanupScenario
} from "../../support/aws/cleanup-scenario.js";
import {
  awsResourcesDeleted,
  statePackageName
} from "../../e2e-cloud/support/aws-cloud-cleanup.js";
import type { StopKind } from "../../support/aws/stop-points.js";

// The AWS cleanup sweep, stopped at each outside call in turn: the call
// failing, a crash before it reaches the service, and, for a write, a crash
// after it lands with the answer lost. The sweep keeps no state of its own, so
// the next run starts from what AWS, GitHub, and the clusters hold. At each
// stop, an environment that still has app resources keeps everything a retry
// needs, nothing outside the suite's scope is touched, and the next day's run
// finishes the job.

const OLD = "radtest-aws-aaaa11112222";
const SECOND_ENV = "radtest-aws-bbbb33334444";
const ORPHAN = "radtest-aws-cccc55556666";
const ENVIRONMENTS = [OLD, SECOND_ENV];
const CONNECTIONS = { connections: { Version: "2012-10-17", Statement: [] } };
const RADIUS_TAG = { RadiusCreationTimestamp: "1" };
// App roles and associations that look like the suite's but aren't its to
// delete: another repository's app role, an association whose role is
// outside the app path, and a role and association carrying Radius's own
// cleanup tag.
const LOOK_ALIKE_ROLES = [
  "radius-app-web-otherrepo0000",
  "radius-app-api-outside00000",
  "radius-app-web-radius0000000"
];

const LOOK_ALIKE_SECRETS = [
  ["registry-credentials", {}],
  ["cloud-e2e-notes", { app: APPLICATION }],
  ["other-db", { app: "other", resource: "other-db" }]
] as const;

async function world(): Promise<CleanupScenario> {
  const s = createCleanupScenario();
  // The app wrote to its bucket, so the sweep has to empty it.
  await addAwsEnvironment(s, OLD, { deployed: true, bucketObjects: 2 });
  await addAwsEnvironment(s, SECOND_ENV, { cluster: "second" });
  // Radius lost track of the database, so the sweep deletes it.
  s.appDelete.set(OLD, "leave");
  // A final snapshot from an earlier app delete.
  s.aws.rds.addSnapshot({
    id: "rds-snapshot-earlier",
    region: MAIN.region,
    vpcId: MAIN_VPC,
    tags: recipeTags(OLD)
  });
  // A final DocumentDB snapshot from an earlier app delete.
  s.aws.rds.addClusterSnapshot({
    id: docdbFinalSnapshot("mongo-earlier"),
    region: MAIN.region,
    vpcId: MAIN_VPC,
    tags: recipeTags(OLD)
  });
  addServiceLookAlikes(s);
  // State of an environment that is already gone.
  s.deployments.push({
    id: 7,
    environment: ORPHAN,
    created_at: "2026-11-01T00:00:00Z"
  });
  const orphan = statePackageName(REPO, ORPHAN);
  s.packages.set(orphan, {
    name: orphan,
    visibility: "private",
    repository: REPO,
    updated_at: "2026-11-01T00:00:00Z"
  });
  // Secrets beside the recipe's that it didn't write: one with no labels,
  // one without the recipe's resource label, and another app's.
  for (const [name, labels] of LOOK_ALIKE_SECRETS)
    s.kube.addWorkload(`${MAIN.region}/${MAIN.name}`, {
      kind: "Secret",
      name,
      namespace: APP_NAMESPACE,
      labels,
      creationTimestamp: "2026-11-01T00:00:00Z"
    });
  // A probe Job left on the second cluster.
  s.kube.addWorkload(`${SECOND.region}/${SECOND.name}`, {
    kind: "Job",
    name: "probe",
    namespace: NAMESPACE,
    labels: {
      "radapp.io/environment": OLD,
      "radapp.io/application": APPLICATION
    },
    creationTimestamp: "2026-11-01T00:00:00Z"
  });
  addOrphanedAppRole(s, ORPHAN);
  s.aws.addRole({
    name: LOOK_ALIKE_ROLES[0]!,
    trust: POD_IDENTITY_TRUST,
    path: `/radius/apps/42/${OLD}/`,
    tags: tagList(containerTags(OLD)),
    inline: CONNECTIONS
  });
  const outside = s.aws.addRole({
    name: LOOK_ALIKE_ROLES[1]!,
    trust: POD_IDENTITY_TRUST,
    tags: tagList(containerTags(OLD)),
    inline: CONNECTIONS
  });
  s.aws.addPodIdentityAssociation(MAIN.region, MAIN.name, {
    namespace: NAMESPACE,
    serviceAccount: "radius-app-api",
    roleArn: outside.Arn,
    tags: containerTags(OLD)
  });
  const radius = s.aws.addRole({
    name: LOOK_ALIKE_ROLES[2]!,
    trust: POD_IDENTITY_TRUST,
    path: appBoundary(OLD).path,
    tags: tagList({ ...containerTags(OLD), ...RADIUS_TAG }),
    inline: CONNECTIONS
  });
  s.aws.addPodIdentityAssociation(SECOND.region, SECOND.name, {
    namespace: NAMESPACE,
    serviceAccount: "radius-app-web",
    roleArn: radius.Arn,
    tags: { ...containerTags(OLD), ...RADIUS_TAG }
  });
  // Radius's own database, which the sweep must never touch.
  s.aws.rds.addInstance({
    id: "mysql-radius",
    region: MAIN.region,
    vpcId: MAIN_VPC,
    subnetGroup: "default",
    parameterGroup: "default.mysql8.4",
    tags: [...recipeTags(OLD), { Key: "RadiusCreationTimestamp", Value: "1" }]
  });
  s.aws.addNodegroup(MAIN.region, MAIN.name, "default", {
    minSize: 1,
    maxSize: 2,
    desiredSize: 1
  });
  return s;
}

// Recipe resources that look like the suite's but aren't its to delete:
// Radius's own, ones outside the test clusters' VPCs or security groups,
// an Azure environment's, and buckets not named or tagged the recipe's way.
// Those outside the clusters carry the tag of an environment that is gone,
// so only the scope checks keep the sweep from deleting them.
const LOOK_ALIKE_SERVICES = [
  "mongo-radius",
  "redis-radius",
  "redis-othersg",
  "search-othervpc",
  "rabbitmq-azure",
  `objectstorage-ours-${ACCOUNT}-${MAIN.region}`,
  `objectstorage-untagged00000-${ACCOUNT}-${MAIN.region}-an`
];

function addServiceLookAlikes(s: CleanupScenario): void {
  const tags = recipeTags(OLD);
  const orphan = recipeTags(ORPHAN);
  const securityGroup = clusterSecurityGroup(MAIN);
  s.aws.rds.addDocDbDatabase({
    name: "mongo-radius",
    region: MAIN.region,
    vpcId: MAIN_VPC,
    tags: [...tags, { Key: "RadiusCreationTimestamp", Value: "1" }]
  });
  s.aws.elasticache.addCache({
    name: "redis-radius",
    region: MAIN.region,
    securityGroupIds: [securityGroup],
    tags: [...tags, { Key: "RadiusCreationTimestamp", Value: "1" }]
  });
  s.aws.elasticache.addCache({
    name: "redis-othersg",
    region: MAIN.region,
    securityGroupIds: ["sg-radius"],
    tags: orphan
  });
  s.aws.opensearch.addDomain({
    name: "search-othervpc",
    region: MAIN.region,
    vpcId: "vpc-radius",
    tags: orphan
  });
  s.aws.mq.addBroker({
    name: "rabbitmq-azure",
    region: MAIN.region,
    securityGroups: [securityGroup],
    tags: Object.fromEntries(
      recipeTags("radtest-abc123def456").map((tag) => [tag.Key, tag.Value])
    )
  });
  s.aws.s3.addBucket({
    name: LOOK_ALIKE_SERVICES[5]!,
    region: MAIN.region,
    tags: orphan,
    objects: 1
  });
  s.aws.s3.addBucket({
    name: LOOK_ALIKE_SERVICES[6]!,
    region: MAIN.region,
    tags: [],
    objects: 1
  });
}

// The look-alike recipe resources still there.
function serviceLookAlikes(s: CleanupScenario): string[] {
  const { rds, elasticache, opensearch, mq, s3 } = s.aws;
  return [
    ...[...rds.clusters.values()].map((item) => item.id),
    ...[...elasticache.caches.values()].map((item) => item.name),
    ...[...opensearch.domains.values()].map((item) => item.name),
    ...[...mq.brokers.values()].map((item) => item.name),
    ...[...s3.buckets.values()]
      .filter((item) => item.versions.length > 0)
      .map((item) => item.name)
  ].filter((name) => LOOK_ALIKE_SERVICES.includes(name));
}

interface Point {
  at: number;
  command: string;
  args: readonly string[];
  kind: StopKind;
}

const KINDS: readonly StopKind[] = ["fail", "crash-before", "crash-after"];

// The same world, where a role outside the app path, which the sweep doesn't
// own, still uses the second environment's app boundary, so IAM refuses to
// delete it. Step 4 keeps it through both removal attempts, then deletes the
// environment.
const KEPT_BOUNDARY = appBoundary(SECOND_ENV).arn;
const KEPT_ROLE = `radius-app-web-${SECOND_ENV}`;

async function keptBoundaryWorld(): Promise<CleanupScenario> {
  const s = await world();
  s.aws.addRole({
    name: KEPT_ROLE,
    trust: { Version: "2012-10-17", Statement: [] },
    boundary: KEPT_BOUNDARY
  });
  return s;
}

// The managed policies left under the fixture repository's app path.
function appBoundaries(s: CleanupScenario): string[] {
  return [...s.aws.policies.values()]
    .filter((policy) => policy.Path.startsWith("/radius/apps/"))
    .map((policy) => policy.Arn);
}

async function discover(
  build: () => Promise<CleanupScenario> = world,
  expectedFailures = 0
): Promise<Point[]> {
  const s = await build();
  const report = await runSweep(s);
  if (report.failures.length !== expectedFailures)
    throw new Error(
      `The first sweep had ${report.failures.length} failures, not ${expectedFailures}: ${report.failures.join("; ")}`
    );
  return s.outside.calls.flatMap((call) =>
    KINDS.filter((kind) => kind !== "crash-after" || call.write).map(
      (kind) => ({
        at: call.index,
        command: call.command,
        args: call.args,
        kind
      })
    )
  );
}

// What the sweep must never touch: Radius's own database, the app roles
// and associations that only look like the suite's, and the Secrets the
// recipe didn't write.
function lookAlikes(s: CleanupScenario): string[] {
  return [
    ...s.kube
      .objects(`${MAIN.region}/${MAIN.name}`)
      .filter(
        (item) =>
          item.kind === "Secret" &&
          LOOK_ALIKE_SECRETS.some(([name]) => name === item.name)
      )
      .map((item) => `Secret ${item.name}`),
    ...(s.aws.rds.instances.has(`${MAIN.region}:mysql-radius`) ?
      ["mysql-radius"]
    : []),
    ...serviceLookAlikes(s),
    ...LOOK_ALIKE_ROLES.filter((name) => s.aws.role(name)),
    ...[...s.aws.clusters.values()].flatMap((cluster) =>
      [...cluster.podIdentity.values()]
        .filter((item) =>
          LOOK_ALIKE_ROLES.some((name) => item.roleArn.endsWith(`/${name}`))
        )
        .map((item) => `${cluster.name} ${item.serviceAccount}`)
    )
  ];
}
const LOOK_ALIKES = [
  ...LOOK_ALIKE_SECRETS.map(([name]) => `Secret ${name}`),
  "mysql-radius",
  ...LOOK_ALIKE_SERVICES,
  ...LOOK_ALIKE_ROLES,
  `${MAIN.name} radius-app-api`,
  `${SECOND.name} radius-app-web`
];

// A sweep that removed some of an environment's deploy-role access but kept
// its GitHub environment leaves an app delete that can't sign in. The next
// run's delete fails, but the sweep finds nothing of the environment left and
// finishes step 4.
function accessPartlyRemoved(s: CleanupScenario, name: string): boolean {
  const inputs = retryInputs(s, name);
  return (
    inputs.includes("GitHub environment") &&
    (!inputs.includes("policy") ||
      !inputs.some((item) => item.startsWith("trust ")))
  );
}

// The same world, where the Radius application delete always fails, as it
// does with RecipeDeletionFailed after a failed first deploy. Nothing the
// delete would remove is gone, so the sweep deletes all of it.
async function failingDeleteWorld(): Promise<CleanupScenario> {
  const s = await world();
  for (const name of ENVIRONMENTS) s.appDelete.set(name, "fail");
  return s;
}

function deleteFailed(name: string): string {
  return `Deleting the Radius application in ${name} failed: delete-application.yml run 9 ended failure.`;
}

const points = await discover();
const keptBoundaryPoints = await discover(keptBoundaryWorld, 1);
const failingDeletePoints = await discover(
  failingDeleteWorld,
  ENVIRONMENTS.length
);

// The same world, where each delete run is still going when the sweep stops
// waiting for it.
async function runningDeleteWorld(): Promise<CleanupScenario> {
  const s = await world();
  for (const name of ENVIRONMENTS)
    s.appDelete.set(name, {
      unfinished: "delete-application.yml run 9 did not finish in time."
    });
  return s;
}
const runningDeletePoints = await discover(
  runningDeleteWorld,
  ENVIRONMENTS.length
);

describe("AWS cleanup sweep, stopped at each outside call", () => {
  it("stops at each DocumentDB read in the Region without DocumentDB", () => {
    const reads = (kind: StopKind) =>
      points
        .filter(
          (point) =>
            point.kind === kind &&
            point.args.includes(SECOND.region) &&
            point.args.includes("Name=engine,Values=docdb")
        )
        .map((point) => point.command);
    for (const kind of ["fail", "crash-before"] as const)
      expect(new Set(reads(kind))).toEqual(
        new Set([
          "rds describe-db-instances",
          "rds describe-db-clusters",
          "rds describe-db-cluster-snapshots"
        ])
      );
  });

  it("has a write of every kind the sweep makes", () => {
    const writes = new Set(
      points
        .filter((point) => point.kind === "crash-after")
        .map((point) => point.command)
    );
    expect([...writes].sort()).toEqual(
      [
        "DELETE deployment 1000",
        "DELETE deployment 7",
        `DELETE environment ${OLD}`,
        `DELETE environment ${SECOND_ENV}`,
        `DELETE package ${statePackageName(REPO, OLD)}`,
        `DELETE package ${statePackageName(REPO, SECOND_ENV)}`,
        `DELETE package ${statePackageName(REPO, ORPHAN)}`,
        `dispatch delete-application ${OLD}`,
        `dispatch delete-application ${SECOND_ENV}`,
        "docdb delete-db-cluster",
        "docdb delete-db-cluster-snapshot",
        "docdb delete-db-instance",
        "docdb delete-db-subnet-group",
        "eks delete-access-entry",
        "eks delete-pod-identity-association",
        "eks update-nodegroup-config",
        "elasticache delete-serverless-cache",
        "iam create-policy",
        "iam delete-policy",
        "iam delete-role",
        "iam delete-role-policy",
        "iam update-assume-role-policy",
        `kubectl delete Deployment web ${MAIN.name}`,
        `kubectl delete Job probe ${SECOND.name}`,
        `kubectl delete Pod web-aaaa11112222-a ${MAIN.name}`,
        `kubectl delete ReplicaSet web-aaaa11112222 ${MAIN.name}`,
        `kubectl delete ServiceAccount radius-app-web ${MAIN.name}`,
        `kubectl delete Secret cloud-e2e-late-write ${MAIN.name}`,
        `kubectl delete Secret cloud-e2e-mysql-client ${MAIN.name}`,
        `kubectl delete namespace ${MAIN.name}`,
        `kubectl delete namespace ${SECOND.name}`,
        "mq delete-broker",
        "opensearch delete-domain",
        "rds delete-db-instance",
        "rds delete-db-parameter-group",
        "rds delete-db-snapshot",
        "rds delete-db-subnet-group",
        "s3api abort-multipart-upload",
        "s3api delete-bucket",
        "s3api delete-objects"
      ].sort()
    );
  });

  it("stops at each app role, association, and boundary delete", () => {
    const target = (point: Point) => {
      const flag =
        point.command.startsWith("eks") ? "--cluster-name"
        : point.command === "iam delete-policy" ? "--policy-arn"
        : "--role-name";
      return `${point.command} ${point.args[point.args.indexOf(flag) + 1]}`;
    };
    const writes = new Set(
      points
        .filter(
          (point) =>
            point.kind === "crash-after" &&
            /^(iam delete-role|iam delete-policy|eks delete-pod-identity)/.test(
              point.command
            )
        )
        .map(target)
    );
    for (const write of [
      `eks delete-pod-identity-association ${MAIN.name}`,
      `iam delete-role-policy ${appRoleName(OLD)}`,
      `iam delete-role ${appRoleName(OLD)}`,
      `iam delete-role-policy ${appRoleName(ORPHAN)}`,
      `iam delete-role ${appRoleName(ORPHAN)}`,
      `iam delete-policy ${appBoundary(ORPHAN).arn}`,
      `iam delete-policy ${appBoundary(OLD).arn}`
    ])
      expect(writes).toContain(write);
  });

  it.each(points)("$at $command ($kind)", async ({ at, kind }) => {
    const s = await world();
    const before = new Map(
      ENVIRONMENTS.map((name) => [name, retryInputs(s, name)])
    );
    s.outside.arm(at, kind);
    let failures: string[] = [];
    const outcome = await s.outside.until(async () => {
      failures = (await runSweep(s)).failures;
    });
    expect(outcome).toBe(kind === "fail" ? "done" : "crashed");
    expect(s.outside.calls.filter((call) => call.afterCrash)).toEqual([]);

    for (const name of ENVIRONMENTS) {
      // Cleanup never removes what a retry needs, including the app-roles
      // policy the app delete deletes app roles with.
      if (appResources(s, name).length > 0) {
        expect(retryInputs(s, name)).toEqual(before.get(name));
        expect(s.aws.role(ROLE)?.inline.has(APP_ROLES_POLICY)).toBe(true);
      }
      // The GitHub environment goes last, so nothing is stranded without it.
      if (!s.github.environment(name)) expect(retryInputs(s, name)).toEqual([]);
    }
    expect(lookAlikes(s)).toEqual(LOOK_ALIKES);
    // A refused call fails the job, unless a retry inside the product absorbed
    // it and the run still finished.
    if (kind === "fail" && failures.length === 0)
      expect((await runVerify(s)).findings).toEqual([]);

    nextDay(s);
    const stuck = ENVIRONMENTS.filter((name) => accessPartlyRemoved(s, name));
    const rerun = await runSweep(s);
    expect(lookAlikes(s)).toEqual(LOOK_ALIKES);
    expect(rerun.failures).toEqual(
      stuck.map(
        (name) =>
          `Deleting the Radius application in ${name} failed: delete-application.yml run 9 ended failure: Could not assume the deploy role.`
      )
    );
    expect(await runVerify(s)).toEqual({ findings: [], warnings: [] });
    // A clean check means the outside world holds nothing of the suite.
    expect(s.deployments).toEqual([]);
    expect([...s.packages.keys()]).toEqual([]);
    expect(s.aws.role(ROLE)?.inline.size).toBe(0);
    expect([...s.aws.policies.keys()]).toEqual([]);
    expect(
      [...s.aws.roles.values()].map((role) => role.RoleName).sort()
    ).toEqual([ROLE, ...LOOK_ALIKE_ROLES].sort());
    for (const name of ENVIRONMENTS) {
      expect(retryInputs(s, name)).toEqual([]);
      expect(appResources(s, name)).toEqual([]);
    }
    expect(recipeSecrets(s)).toEqual([]);
  });
});

describe("AWS cleanup sweep with an app boundary step 4 must keep, stopped at each outside call", () => {
  it.each(keptBoundaryPoints)("$at $command ($kind)", async ({ at, kind }) => {
    const s = await keptBoundaryWorld();
    s.outside.arm(at, kind);
    await s.outside.until(async () => {
      await runSweep(s);
    });
    // Whatever the stop, the boundary stays while its app role uses it, and
    // no later run's check passes until it is gone.
    for (let day = 0; day < 2; day += 1) {
      nextDay(s);
      await runSweep(s);
      expect(appBoundaries(s)).toContain(KEPT_BOUNDARY);
      expect((await runVerify(s)).findings).toContain(
        `permissions boundary ${KEPT_BOUNDARY}`
      );
    }
    // Once a person deletes the app role and the boundary, the check no
    // longer reports it. A stop partway through step 4 can leave other state
    // that a person finishes by hand, which the matrix above covers.
    s.aws.roles.delete(KEPT_ROLE.toLowerCase());
    expect(
      s.aws.run(["iam", "delete-policy", "--policy-arn", KEPT_BOUNDARY]).code
    ).toBe(0);
    nextDay(s);
    expect((await runVerify(s)).findings).not.toContain(
      `permissions boundary ${KEPT_BOUNDARY}`
    );
  });
});

describe("AWS cleanup sweep whose app deletes always fail, stopped at each outside call", () => {
  it("goes on to step 4 for each environment when nothing stops it", async () => {
    const s = await failingDeleteWorld();
    const report = await runSweep(s);
    expect(report.failures).toEqual(ENVIRONMENTS.map(deleteFailed));
    // Only the Radius deletes failed, so the fixture branch can be reset.
    expect(awsResourcesDeleted(report)).toBe(true);
    for (const name of ENVIRONMENTS) {
      expect(retryInputs(s, name)).toEqual([]);
      expect(appResources(s, name)).toEqual([]);
    }
    expect(await runVerify(s)).toEqual({ findings: [], warnings: [] });
  });

  it.each(failingDeletePoints)("$at $command ($kind)", async ({ at, kind }) => {
    const s = await failingDeleteWorld();
    const before = new Map(
      ENVIRONMENTS.map((name) => [name, retryInputs(s, name)])
    );
    s.outside.arm(at, kind);
    let first: Awaited<ReturnType<typeof runSweep>> | undefined;
    await s.outside.until(async () => {
      first = await runSweep(s);
    });
    expect(s.outside.calls.filter((call) => call.afterCrash)).toEqual([]);
    // The sweep reports everything deleted only when no app resource is
    // left. What step 4 keeps, such as an app boundary or a GitHub
    // environment, the leak check and reset-fixture's gate find instead.
    if (first && awsResourcesDeleted(first))
      for (const name of ENVIRONMENTS)
        expect(appResources(s, name)).toEqual([]);
    for (const name of ENVIRONMENTS) {
      // While anything of the environment is left, it keeps everything a
      // retry needs, and it loses its GitHub environment only once nothing is.
      if (appResources(s, name).length > 0)
        expect(retryInputs(s, name)).toEqual(before.get(name));
      if (!s.github.environment(name)) {
        expect(retryInputs(s, name)).toEqual([]);
        expect(appResources(s, name)).toEqual([]);
      }
    }
    expect(lookAlikes(s)).toEqual(LOOK_ALIKES);

    // The next day's delete fails again for each environment still there,
    // and the sweep still finishes the job.
    nextDay(s);
    const left = ENVIRONMENTS.filter((name) => s.github.environment(name));
    const rerun = await runSweep(s);
    expect(rerun.failures).toEqual(left.map(deleteFailed));
    expect(awsResourcesDeleted(rerun)).toBe(true);
    expect(await runVerify(s)).toEqual({ findings: [], warnings: [] });
    expect(lookAlikes(s)).toEqual(LOOK_ALIKES);
    for (const name of ENVIRONMENTS) {
      expect(retryInputs(s, name)).toEqual([]);
      expect(appResources(s, name)).toEqual([]);
    }
    expect(recipeSecrets(s)).toEqual([]);
  });
});

describe("AWS cleanup sweep whose app deletes are still going, stopped at each outside call", () => {
  it.each(runningDeletePoints)("$at $command ($kind)", async ({ at, kind }) => {
    const s = await runningDeleteWorld();
    const before = new Map(
      ENVIRONMENTS.map((name) => [name, retryInputs(s, name)])
    );
    s.outside.arm(at, kind);
    await s.outside.until(async () => {
      await runSweep(s);
    });
    expect(s.outside.calls.filter((call) => call.afterCrash)).toEqual([]);
    // A run that may still be deleting keeps the access it signs in with.
    for (const name of ENVIRONMENTS)
      expect(retryInputs(s, name)).toEqual(before.get(name));
    expect(lookAlikes(s)).toEqual(LOOK_ALIKES);

    nextDay(s);
    expect(s.strandedDeletes).toEqual([]);
    for (const name of ENVIRONMENTS) s.appDelete.set(name, "fail");
    expect((await runSweep(s)).failures).toEqual(
      ENVIRONMENTS.map(deleteFailed)
    );
    expect(await runVerify(s)).toEqual({ findings: [], warnings: [] });
    for (const name of ENVIRONMENTS) expect(retryInputs(s, name)).toEqual([]);
  });
});
