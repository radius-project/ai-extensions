import { describe, expect, it } from "vitest";
import { stateRegistryForEnvironment } from "@radius-project/core";
import { awsAppBoundary } from "../../../src/aws-deploy-role-name.js";
import {
  ACCOUNT,
  MAIN,
  MAIN_VPC,
  recipeTags,
  REPO,
  REPO_ID,
  ROLE,
  ROLE_ARN,
  SECOND
} from "../../support/aws/cleanup-scenario.js";
import { createJourneyWorld } from "../../support/aws/journey-scenario.js";
import {
  readAwsEnvironment,
  readRecipeDatabases,
  readRecipeDocDbCluster,
  resolveAwsJourneyConfig,
  type AwsEnvironmentExpectation
} from "./aws-environment-journey.js";
import { AWS_ENVIRONMENT_NAME_PREFIX } from "./fixture-repository.js";

const NOW = Date.parse("2026-11-19T04:23:00Z");
const VARIABLES = {
  AIEXT_CLOUD_E2E_AWS_ROLE_ARN: `arn:aws:iam::${ACCOUNT}:role/ai-extensions-cloud-e2e`,
  AIEXT_CLOUD_E2E_AWS_REGION: MAIN.region,
  AIEXT_CLOUD_E2E_AWS_EKS_CLUSTER_NAME: MAIN.name,
  AIEXT_CLOUD_E2E_AWS_SECOND_REGION: SECOND.region,
  AIEXT_CLOUD_E2E_AWS_SECOND_EKS_CLUSTER_NAME: SECOND.name
};

describe("resolveAwsJourneyConfig", () => {
  it("is null when no AWS variable is set", () => {
    expect(resolveAwsJourneyConfig({}, REPO, NOW)).toBeNull();
  });

  it("reads the five variables into the cleanup's config, at any age", () => {
    expect(
      resolveAwsJourneyConfig({ ...VARIABLES, GITHUB_RUN_ID: "42" }, REPO, NOW)
    ).toEqual({
      testRoleArn: VARIABLES.AIEXT_CLOUD_E2E_AWS_ROLE_ARN,
      cleanup: {
        repository: REPO,
        application: "cloud-e2e",
        namespace: "default-cloud-e2e",
        environmentPrefix: AWS_ENVIRONMENT_NAME_PREFIX,
        accountId: ACCOUNT,
        clusters: [MAIN, SECOND],
        deployRoleName: ROLE,
        cutoff: new Date(NOW).toISOString(),
        operationId: "cloud-e2e-cleanup-42"
      }
    });
  });

  it("names every missing variable when only some are set", () => {
    expect(() =>
      resolveAwsJourneyConfig(
        {
          AIEXT_CLOUD_E2E_AWS_ROLE_ARN: VARIABLES.AIEXT_CLOUD_E2E_AWS_ROLE_ARN
        },
        REPO,
        NOW
      )
    ).toThrow(
      "Missing: AIEXT_CLOUD_E2E_AWS_REGION, AIEXT_CLOUD_E2E_AWS_EKS_CLUSTER_NAME, AIEXT_CLOUD_E2E_AWS_SECOND_REGION, AIEXT_CLOUD_E2E_AWS_SECOND_EKS_CLUSTER_NAME."
    );
  });

  it("refuses Radius's own test region, as the cleanup does", () => {
    expect(() =>
      resolveAwsJourneyConfig(
        { ...VARIABLES, AIEXT_CLOUD_E2E_AWS_SECOND_REGION: "us-west-2" },
        REPO,
        NOW
      )
    ).toThrow("AWS_SECOND_REGION must be an AWS region other than us-west-2");
  });
});

describe("readAwsEnvironment", () => {
  const NAME = "radtest-aws-run1-main";
  const EXPECTED: AwsEnvironmentExpectation = {
    name: NAME,
    accountId: ACCOUNT,
    repositoryId: REPO_ID,
    repository: REPO,
    deployRoleArn: ROLE_ARN,
    cluster: MAIN,
    namespace: "default",
    trustSubjects: [`repo:${REPO}:environment:${NAME}`]
  };
  const SUBJECT = `repo:${REPO}:environment:${NAME}`;

  function variables(
    overrides: Record<string, string | undefined> = {}
  ): Map<string, string> {
    const all: Record<string, string | undefined> = {
      AWS_ROLE_ARN: ROLE_ARN,
      AWS_ACCOUNT_ID: ACCOUNT,
      AWS_REGION: MAIN.region,
      AWS_EKS_CLUSTER_NAME: MAIN.name,
      KUBERNETES_NAMESPACE: "default",
      AWS_APP_BOUNDARY_ARN: awsAppBoundary(ACCOUNT, REPO_ID, NAME).arn,
      RADIUS_STATE_REGISTRY: stateRegistryForEnvironment(REPO, NAME),
      AWS_TRUST_SUBJECTS: JSON.stringify([SUBJECT]),
      ...overrides
    };
    return new Map(
      Object.entries(all).filter(
        (entry): entry is [string, string] => entry[1] !== undefined
      )
    );
  }

  it("reads the environment and its trust subjects when everything matches", () => {
    expect(readAwsEnvironment(EXPECTED, variables())).toEqual({
      live: {
        name: NAME,
        region: MAIN.region,
        cluster: MAIN.name,
        trustSubjects: [SUBJECT]
      },
      problems: []
    });
  });

  it("names each variable that differs from what the form asked for", () => {
    const { problems } = readAwsEnvironment(
      EXPECTED,
      variables({
        AWS_ROLE_ARN: `arn:aws:iam::${ACCOUNT}:role/other`,
        AWS_REGION: SECOND.region,
        KUBERNETES_NAMESPACE: undefined
      })
    );
    expect(problems).toEqual([
      `GitHub environment ${NAME} has AWS_ROLE_ARN=arn:aws:iam::${ACCOUNT}:role/other, not ${ROLE_ARN}.`,
      `GitHub environment ${NAME} has AWS_REGION=${SECOND.region}, not ${MAIN.region}.`,
      `GitHub environment ${NAME} has KUBERNETES_NAMESPACE=(none), not default.`
    ]);
  });

  it("refuses missing trust subjects and a subject of another environment", () => {
    expect(
      readAwsEnvironment(EXPECTED, variables({ AWS_TRUST_SUBJECTS: undefined }))
        .problems
    ).toEqual([
      `GitHub environment ${NAME} has no AWS_TRUST_SUBJECTS, so its removal can't tell which subjects it added.`
    ]);
    const other = `repo:${REPO}:environment:${NAME}-other`;
    expect(
      readAwsEnvironment(
        EXPECTED,
        variables({ AWS_TRUST_SUBJECTS: JSON.stringify([SUBJECT, other]) })
      ).problems
    ).toEqual([
      `GitHub environment ${NAME} records trust subject ${other}, which isn't one this repository's environment presents.`
    ]);
  });

  it("refuses a subject of another repository for the same environment, next to the right one", () => {
    const foreign = `repo:someone/else:environment:${NAME}`;
    const { live, problems } = readAwsEnvironment(
      EXPECTED,
      variables({ AWS_TRUST_SUBJECTS: JSON.stringify([SUBJECT, foreign]) })
    );
    expect(problems).toEqual([
      `GitHub environment ${NAME} records trust subject ${foreign}, which isn't one this repository's environment presents.`
    ]);
    // The footprint check is held to the expected subjects, not the recorded.
    expect(live.trustSubjects).toEqual([SUBJECT]);
  });

  it("names an expected subject the environment doesn't record", () => {
    const immutable = `repo:owner@1/repo@${REPO_ID}:environment:${NAME}`;
    expect(
      readAwsEnvironment(
        { ...EXPECTED, trustSubjects: [SUBJECT, immutable] },
        variables()
      ).problems
    ).toEqual([
      `GitHub environment ${NAME} doesn't record trust subject ${immutable}.`
    ]);
  });
});

describe("readRecipeDatabases", () => {
  const ENVIRONMENT = "radtest-aws-run1-main";
  const SCOPE = {
    region: MAIN.region,
    vpcIds: new Set([MAIN_VPC]),
    prefix: AWS_ENVIRONMENT_NAME_PREFIX
  };
  const RESOURCES = ["cloud-e2e-mysql", "cloud-e2e-mysql-late"];
  const tagsFor = (environment: string, resource: string) =>
    recipeTags(environment).map((tag) =>
      tag.Key === "radapp.io/resource" ?
        {
          ...tag,
          Value: `/planes/radius/local/resourcegroups/default/providers/Radius.Data/mySqlDatabases/${resource}`
        }
      : tag
    );
  const addInstance = (
    world: ReturnType<typeof createJourneyWorld>,
    name: string,
    resource: string,
    extra: { status?: string; environment?: string; vpcId?: string } = {}
  ) =>
    world.aws.rds.addRecipeDatabase({
      name,
      region: MAIN.region,
      vpcId: extra.vpcId ?? MAIN_VPC,
      tags: tagsFor(extra.environment ?? ENVIRONMENT, resource),
      ...(extra.status ? { status: extra.status } : {})
    });

  it("answers each resource's available instance, in the order asked, with its endpoint and tags", async () => {
    const world = createJourneyWorld();
    // Listed in the other order, to show the answer follows the resources.
    addInstance(world, "mysql-late1", "cloud-e2e-mysql-late");
    addInstance(world, "mysql-first1", "cloud-e2e-mysql");
    // Another environment's, and a look-alike in another VPC.
    addInstance(world, "mysql-run2main", "cloud-e2e-mysql", {
      environment: "radtest-aws-run2-main"
    });
    addInstance(world, "mysql-elsewhere", "cloud-e2e-mysql", {
      vpcId: "vpc-other"
    });
    const databases = await readRecipeDatabases(
      world.ports,
      SCOPE,
      ENVIRONMENT,
      RESOURCES
    );
    expect(
      databases.map(({ resource, id, port }) => [resource, id, port])
    ).toEqual([
      ["cloud-e2e-mysql", "mysql-first1", 3306],
      ["cloud-e2e-mysql-late", "mysql-late1", 3306]
    ]);
    expect(databases[0]).toMatchObject({
      host: `mysql-first1.abc123.${MAIN.region}.rds.amazonaws.com`,
      tags: Object.fromEntries(
        tagsFor(ENVIRONMENT, "cloud-e2e-mysql").map((tag) => [
          tag.Key,
          tag.Value
        ])
      )
    });
  });

  it("reads the PostgreSQL and SQL Server recipes' instances beside the two MySQL ones", async () => {
    const world = createJourneyWorld();
    addInstance(world, "mysql-first1", "cloud-e2e-mysql");
    addInstance(world, "mysql-late1", "cloud-e2e-mysql-late");
    addInstance(world, "postgresql-pg1", "cloud-e2e-postgres");
    addInstance(world, "sqlserver-ss1", "cloud-e2e-sqlserver");
    // A MongoDB instance shows in RDS's list too, but isn't an RDS recipe's.
    world.aws.rds.addDocDbDatabase({
      name: "mongo-db1",
      region: MAIN.region,
      vpcId: MAIN_VPC,
      tags: tagsFor(ENVIRONMENT, "cloud-e2e-mongo")
    });
    expect(
      (
        await readRecipeDatabases(world.ports, SCOPE, ENVIRONMENT, [
          ...RESOURCES,
          "cloud-e2e-postgres",
          "cloud-e2e-sqlserver"
        ])
      ).map((item) => item.id)
    ).toEqual([
      "mysql-first1",
      "mysql-late1",
      "postgresql-pg1",
      "sqlserver-ss1"
    ]);
  });

  it("fails when the environment has fewer instances than resources", async () => {
    const world = createJourneyWorld();
    addInstance(world, "mysql-first1", "cloud-e2e-mysql");
    await expect(
      readRecipeDatabases(world.ports, SCOPE, ENVIRONMENT, RESOURCES)
    ).rejects.toThrow(
      `Expected 2 RDS recipe DB instances in ${MAIN.region} for environment ${ENVIRONMENT}, one each for cloud-e2e-mysql, cloud-e2e-mysql-late, found 1: mysql-first1.`
    );
  });

  it("fails when two instances belong to the same resource", async () => {
    const world = createJourneyWorld();
    addInstance(world, "mysql-first1", "cloud-e2e-mysql");
    addInstance(world, "mysql-first2", "cloud-e2e-mysql");
    await expect(
      readRecipeDatabases(world.ports, SCOPE, ENVIRONMENT, RESOURCES)
    ).rejects.toThrow(
      `Expected one RDS recipe DB instance in ${MAIN.region} for environment ${ENVIRONMENT} for cloud-e2e-mysql, found 2.`
    );
  });

  it("fails while an instance is still being created", async () => {
    const world = createJourneyWorld();
    addInstance(world, "mysql-first1", "cloud-e2e-mysql");
    addInstance(world, "mysql-late1", "cloud-e2e-mysql-late", {
      status: "creating"
    });
    await expect(
      readRecipeDatabases(world.ports, SCOPE, ENVIRONMENT, RESOURCES)
    ).rejects.toThrow(
      "mysql-late1 for cloud-e2e-mysql-late in us-east-2 for environment radtest-aws-run1-main is creating, not available."
    );
  });
});

describe("readRecipeDocDbCluster", () => {
  const ENVIRONMENT = "radtest-aws-run1-main";
  const SCOPE = {
    region: MAIN.region,
    vpcIds: new Set([MAIN_VPC]),
    prefix: AWS_ENVIRONMENT_NAME_PREFIX,
    accountId: ACCOUNT,
    securityGroupIds: new Set<string>()
  };
  const tagsFor = (environment: string, resource: string) =>
    recipeTags(environment).map((tag) =>
      tag.Key === "radapp.io/resource" ?
        {
          ...tag,
          Value: `/planes/radius/local/resourcegroups/default/providers/Radius.Data/mongoDatabases/${resource}`
        }
      : tag
    );
  const addCluster = (
    world: ReturnType<typeof createJourneyWorld>,
    name: string,
    resource = "cloud-e2e-mongo",
    environment = ENVIRONMENT
  ) =>
    world.aws.rds.addDocDbDatabase({
      name,
      region: MAIN.region,
      vpcId: MAIN_VPC,
      tags: tagsFor(environment, resource)
    });
  const read = (world: ReturnType<typeof createJourneyWorld>) =>
    readRecipeDocDbCluster(world.ports, SCOPE, ENVIRONMENT, "cloud-e2e-mongo");

  it("answers the environment's one available cluster with its tags", async () => {
    const world = createJourneyWorld();
    addCluster(world, "mongo-db1");
    addCluster(
      world,
      "mongo-other",
      "cloud-e2e-mongo",
      "radtest-aws-run2-main"
    );
    expect(await read(world)).toEqual({
      id: "mongo-db1",
      tags: Object.fromEntries(
        tagsFor(ENVIRONMENT, "cloud-e2e-mongo").map((tag) => [
          tag.Key,
          tag.Value
        ])
      )
    });
  });

  it("fails with none, with two, with another resource's, or with one not available", async () => {
    const none = createJourneyWorld();
    await expect(read(none)).rejects.toThrow(
      `Expected one MongoDB recipe DocumentDB cluster in ${MAIN.region} for environment ${ENVIRONMENT}, for cloud-e2e-mongo, found 0.`
    );
    const two = createJourneyWorld();
    addCluster(two, "mongo-db1");
    addCluster(two, "mongo-db2");
    await expect(read(two)).rejects.toThrow("found 2: mongo-db1, mongo-db2.");
    const other = createJourneyWorld();
    addCluster(other, "mongo-db1", "cloud-e2e-other");
    await expect(read(other)).rejects.toThrow(
      "DocumentDB cluster mongo-db1 in us-east-2 for environment radtest-aws-run1-main belongs to cloud-e2e-other, not cloud-e2e-mongo."
    );
    const busy = createJourneyWorld();
    addCluster(busy, "mongo-db1");
    for (const cluster of busy.aws.rds.clusters.values())
      cluster.status = "modifying";
    await expect(read(busy)).rejects.toThrow(
      "DocumentDB cluster mongo-db1 for cloud-e2e-mongo in us-east-2 for environment radtest-aws-run1-main is modifying, not available."
    );
  });
});
