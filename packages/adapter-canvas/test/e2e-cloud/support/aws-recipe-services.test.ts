import { describe, expect, it } from "vitest";
import {
  ACCOUNT,
  addAwsEnvironment,
  createCleanupScenario,
  docdbFinalSnapshot,
  MAIN,
  MAIN_VPC,
  nextDay,
  PREFIX,
  recipeTags,
  retryInputs,
  runSweep,
  runVerify,
  SECOND,
  serviceNames,
  type CleanupScenario
} from "../../support/aws/cleanup-scenario.js";
import {
  deleteBatches,
  describedBroker,
  recipeBucketName,
  selectBrokerCandidates,
  selectBucketCandidates,
  selectCacheCandidates,
  selectDocDbClusters,
  selectDocDbClusterSnapshots,
  selectDocDbInstances,
  selectDomainCandidates,
  serviceLabels,
  type AwsRecipeScope
} from "./aws-recipe-services.js";
import { RDS_DELETE_TIMEOUT_MS } from "./aws-cloud-cleanup.js";

const OLD = "radtest-aws-aaaa11112222";
const SECOND_ENV = "radtest-aws-bbbb33334444";
const REGION = MAIN.region;
const SCOPE: AwsRecipeScope = {
  region: REGION,
  vpcIds: new Set([MAIN_VPC]),
  prefix: PREFIX,
  accountId: ACCOUNT,
  securityGroupIds: new Set(["sg-cluster"])
};
const RADIUS_TAGS = [
  ...recipeTags(OLD),
  { Key: "RadiusCreationTimestamp", Value: "1" }
];
const NAMES = serviceNames(OLD, REGION);
const RECIPE_WRITES =
  /^(docdb|elasticache|opensearch|mq|s3api|rds) (delete|abort)/;

function rdsArn(
  type: string,
  name: string,
  region = REGION,
  account = ACCOUNT
) {
  return `arn:aws:rds:${region}:${account}:${type}:${name}`;
}

async function deployed(
  options: { bucketObjects?: number } = {}
): Promise<CleanupScenario> {
  const s = createCleanupScenario();
  await addAwsEnvironment(s, OLD, { deployed: true, ...options });
  await addAwsEnvironment(s, SECOND_ENV, { cluster: "second" });
  // Radius lost track of the app's resources, so the sweep deletes them.
  s.appDelete.set(OLD, "leave");
  return s;
}

// The recipe resource deletes the sweep sent, as `service verb`, in order.
function recipeWrites(s: CleanupScenario): string[] {
  return s.outside.calls
    .filter((call) => call.write && call.service === "aws")
    .map((call) => call.command)
    .filter((command) => RECIPE_WRITES.test(command));
}

// Run `answer` instead of the fake for the commands it answers. Answers a
// function that puts the fake back.
function intercept(
  s: CleanupScenario,
  answer: (
    args: readonly string[]
  ) => ReturnType<CleanupScenario["aws"]["run"]> | null
): () => void {
  const original = s.aws.run;
  const run = original.bind(s.aws);
  s.aws.run = (args) => answer(args) ?? run(args);
  return () => {
    s.aws.run = original;
  };
}

function refused(code: string, operation: string) {
  return {
    code: 254,
    stdout: "",
    stderr: `\naws: [ERROR]: An error occurred (${code}) when calling the ${operation} operation: Refused by the test.\n`
  };
}

describe("aws-recipe-services selectors", () => {
  function instance(
    id: string,
    options: {
      engine?: string;
      region?: string;
      account?: string;
      vpc?: string;
      tags?: unknown;
    } = {}
  ) {
    return {
      DBInstanceIdentifier: id,
      DBInstanceArn: rdsArn("db", id, options.region, options.account),
      DBInstanceStatus: "available",
      Engine: options.engine ?? "docdb",
      DBSubnetGroup: { VpcId: options.vpc ?? MAIN_VPC },
      TagList: options.tags ?? recipeTags(OLD)
    };
  }

  it("selects only the MongoDB recipe's DocumentDB instances of a test environment", () => {
    expect(
      selectDocDbInstances(
        {
          DBInstances: [
            instance("mongo-ours"),
            instance("mongo-mysql", { engine: "mysql" }),
            instance("docdb-ours"),
            instance("mongo-west", { region: "us-west-2" }),
            instance("mongo-otheraccount", { account: "999999999999" }),
            instance("mongo-othervpc", { vpc: "vpc-radius" }),
            instance("mongo-radius", { tags: RADIUS_TAGS }),
            instance("mongo-azure", {
              tags: recipeTags("radtest-abc123def456")
            }),
            "not an instance"
          ]
        },
        SCOPE
      )
    ).toEqual([{ id: "mongo-ours", status: "available", environment: OLD }]);
    expect(() => selectDocDbInstances({}, SCOPE)).toThrow(
      "did not include a DBInstances array"
    );
  });

  it("places a DocumentDB cluster by its subnet group's VPC", () => {
    const cluster = (
      id: string,
      options: { group?: string; engine?: string; tags?: unknown } = {}
    ) => ({
      DBClusterIdentifier: id,
      DBClusterArn: rdsArn("cluster", id),
      Status: "available",
      Engine: options.engine ?? "docdb",
      DBSubnetGroup: options.group ?? "group-main",
      TagList: options.tags ?? recipeTags(OLD)
    });
    const groups = new Map([
      ["group-main", MAIN_VPC],
      ["group-other", "vpc-radius"]
    ]);
    expect(
      selectDocDbClusters(
        {
          DBClusters: [
            cluster("mongo-ours"),
            cluster("mongo-othervpc", { group: "group-other" }),
            cluster("mongo-nogroup", { group: "missing" }),
            cluster("mongo-aurora", { engine: "aurora-mysql" }),
            cluster("mongo-radius", { tags: RADIUS_TAGS }),
            cluster("aurora-ours")
          ]
        },
        SCOPE,
        groups
      )
    ).toEqual([{ id: "mongo-ours", status: "available", environment: OLD }]);
  });

  it("selects final cluster snapshots by Radius's name, and only reports untagged ones", () => {
    const snapshot = (
      id: string,
      options: {
        type?: string;
        vpc?: string;
        tags?: unknown;
        region?: string;
      } = {}
    ) => ({
      DBClusterSnapshotIdentifier: id,
      DBClusterSnapshotArn: rdsArn("cluster-snapshot", id, options.region),
      SnapshotType: options.type ?? "manual",
      Status: "available",
      VpcId: options.vpc ?? MAIN_VPC,
      TagList: options.tags ?? recipeTags(OLD)
    });
    const ours = docdbFinalSnapshot("mongo-ours");
    expect(
      selectDocDbClusterSnapshots(
        {
          DBClusterSnapshots: [
            snapshot(ours),
            // A shortened name keeps a hash before the time.
            snapshot(
              "mongo-0123456789abcdefghijklmnopqr-1a2b3c4d-final-20261114-022300"
            ),
            snapshot("mongo-ours-manual"),
            snapshot(docdbFinalSnapshot("mongo-auto"), { type: "automated" }),
            snapshot(docdbFinalSnapshot("mongo-west"), { region: "us-west-2" }),
            snapshot(docdbFinalSnapshot("mongo-othervpc"), {
              vpc: "vpc-radius"
            }),
            snapshot(docdbFinalSnapshot("mongo-radius"), {
              tags: [{ Key: "RadiusCreationTimestamp", Value: "1" }]
            }),
            snapshot(docdbFinalSnapshot("mongo-untagged"), { tags: [] }),
            snapshot(docdbFinalSnapshot("mongo-azure"), {
              tags: recipeTags("radtest-abc123def456")
            })
          ]
        },
        SCOPE
      )
    ).toEqual({
      tagged: [
        { id: ours, status: "available", environment: OLD },
        {
          id: "mongo-0123456789abcdefghijklmnopqr-1a2b3c4d-final-20261114-022300",
          status: "available",
          environment: OLD
        }
      ],
      untagged: [docdbFinalSnapshot("mongo-untagged")]
    });
  });

  it("selects serverless caches by name, ARN, and the cluster's security group", () => {
    const cache = (
      name: string,
      options: { region?: string; account?: string; groups?: unknown } = {}
    ) => ({
      ServerlessCacheName: name,
      ARN: `arn:aws:elasticache:${options.region ?? REGION}:${options.account ?? ACCOUNT}:serverlesscache:${name}`,
      Status: "available",
      SecurityGroupIds: options.groups ?? ["sg-other", "sg-cluster"]
    });
    expect(
      selectCacheCandidates(
        {
          ServerlessCaches: [
            cache("redis-ours"),
            cache("valkey-ours"),
            cache("redis-west", { region: "us-west-2" }),
            cache("redis-otheraccount", { account: "999999999999" }),
            cache("redis-othersg", { groups: ["sg-radius"] }),
            cache("redis-nogroups", { groups: "sg-cluster" })
          ]
        },
        SCOPE
      )
    ).toEqual([
      {
        name: "redis-ours",
        arn: `arn:aws:elasticache:${REGION}:${ACCOUNT}:serverlesscache:redis-ours`,
        status: "available"
      }
    ]);
  });

  it("selects domains in a cluster's VPC, with their state", () => {
    const domain = (
      name: string,
      options: { vpc?: string; deleted?: boolean; processing?: boolean } = {}
    ) => ({
      DomainName: name,
      ARN: `arn:aws:es:${REGION}:${ACCOUNT}:domain/${name}`,
      Deleted: options.deleted ?? false,
      Processing: options.processing ?? false,
      VPCOptions: { VPCId: options.vpc ?? MAIN_VPC }
    });
    expect(
      selectDomainCandidates(
        {
          DomainStatusList: [
            domain("search-ours"),
            domain("search-gone", { deleted: true, processing: true }),
            {
              ...domain("search-deleting"),
              DomainProcessingStatus: "Deleting"
            },
            domain("search-busy", { processing: true }),
            domain("search-othervpc", { vpc: "vpc-radius" }),
            domain("logs-ours"),
            {
              DomainName: "search-public",
              ARN: `arn:aws:es:${REGION}:${ACCOUNT}:domain/search-public`
            }
          ]
        },
        SCOPE
      ).map((item) => `${item.name} ${item.status}`)
    ).toEqual([
      "search-ours active",
      "search-gone deleting",
      "search-deleting deleting",
      "search-busy processing"
    ]);
  });

  it("selects brokers by name and ARN, and owns one only with the cluster's group and a test tag", () => {
    const summary = (name: string, region = REGION, id = "b-1") => ({
      BrokerName: name,
      BrokerId: id,
      BrokerArn: `arn:aws:mq:${region}:${ACCOUNT}:broker:${name}:${id}`
    });
    expect(
      selectBrokerCandidates(
        {
          BrokerSummaries: [
            summary("rabbitmq-ours"),
            summary("activemq-ours"),
            summary("rabbitmq-west", "us-west-2"),
            summary("rabbitmq-noid", REGION, "")
          ]
        },
        SCOPE
      )
    ).toEqual([{ name: "rabbitmq-ours", brokerId: "b-1" }]);
    const tags = Object.fromEntries(
      recipeTags(OLD).map((tag) => [tag.Key, tag.Value])
    );
    expect(
      describedBroker(
        { BrokerState: "RUNNING", SecurityGroups: ["sg-cluster"], Tags: tags },
        SCOPE
      )
    ).toEqual({ environment: OLD, status: "RUNNING" });
    for (const broker of [
      { SecurityGroups: ["sg-radius"], Tags: tags },
      {
        SecurityGroups: ["sg-cluster"],
        Tags: { ...tags, RadiusCreationTimestamp: "1" }
      },
      { SecurityGroups: ["sg-cluster"] },
      "not a broker"
    ])
      expect(describedBroker(broker, SCOPE)).toBeNull();
  });

  it("owns a bucket only with the recipe's name for the account and region", () => {
    const name = `objectstorage-abcdefghijklm-${ACCOUNT}-${REGION}-an`;
    expect(recipeBucketName(name, SCOPE)).toBe(true);
    for (const other of [
      `objectstorage-abcdefghijkl-${ACCOUNT}-${REGION}-an`,
      `objectstorage-abcdefghijklmn-${ACCOUNT}-${REGION}-an`,
      `objectstorage-ABCDEFGHIJKLM-${ACCOUNT}-${REGION}-an`,
      `objectstorage-abcdefghijklm-999999999999-${REGION}-an`,
      `objectstorage-abcdefghijklm-${ACCOUNT}-us-west-2-an`,
      `objectstorage-abcdefghijklm-${ACCOUNT}-${REGION}`,
      `storage-abcdefghijklm-${ACCOUNT}-${REGION}-an`
    ])
      expect(recipeBucketName(other, SCOPE)).toBe(false);
    expect(
      selectBucketCandidates(
        {
          Buckets: [
            { Name: name, BucketRegion: REGION },
            { Name: name, BucketRegion: "us-west-1" },
            { Name: "objectstorage-other", BucketRegion: REGION }
          ]
        },
        SCOPE
      )
    ).toEqual([name]);
    expect(() => selectBucketCandidates({}, SCOPE)).toThrow(
      "did not include a Buckets array"
    );
  });

  it("labels each kind with its state, when it has one", () => {
    const item = (id: string, status = "") => ({
      id,
      status,
      environment: OLD
    });
    expect(
      serviceLabels(REGION, {
        docdbInstances: [item("mongo-a", "available")],
        docdbClusters: [item("mongo-a", "deleting")],
        docdbSubnetGroups: [item("mongo-a")],
        docdbSnapshots: [item("mongo-a-final", "creating")],
        untaggedDocdbSnapshots: ["ignored"],
        caches: [item("redis-a", "available")],
        domains: [item("search-a", "active")],
        brokers: [{ ...item("rabbitmq-a", "RUNNING"), brokerId: "b-1" }],
        buckets: [item("objectstorage-a")],
        unresolved: ["ignored too"],
        deletingCaches: []
      }).map((entry) => entry.label)
    ).toEqual([
      `DocumentDB instance mongo-a (available) in ${REGION}`,
      `DocumentDB cluster mongo-a (deleting) in ${REGION}`,
      `DocumentDB subnet group mongo-a in ${REGION}`,
      `DocumentDB cluster snapshot mongo-a-final (creating) in ${REGION}`,
      `ElastiCache serverless cache redis-a (available) in ${REGION}`,
      `OpenSearch domain search-a (active) in ${REGION}`,
      `Amazon MQ broker rabbitmq-a (RUNNING) in ${REGION}`,
      `S3 bucket objectstorage-a in ${REGION}`
    ]);
  });
});

describe("sweeping the recipes' other services", () => {
  it("deletes owners first, DocumentDB clusters next, then groups, then final snapshots", async () => {
    const s = await deployed();
    s.aws.rds.addClusterSnapshot({
      id: docdbFinalSnapshot("mongo-earlier"),
      region: REGION,
      vpcId: MAIN_VPC,
      tags: recipeTags(OLD)
    });
    expect((await runSweep(s)).failures).toEqual([]);
    const order = recipeWrites(s);
    const last = (command: string) => order.lastIndexOf(command);
    const first = (command: string) => order.indexOf(command);
    for (const owner of [
      "rds delete-db-instance",
      "docdb delete-db-instance",
      "elasticache delete-serverless-cache",
      "opensearch delete-domain",
      "mq delete-broker",
      "s3api delete-bucket"
    ])
      expect(last(owner)).toBeLessThan(first("docdb delete-db-cluster"));
    expect(last("docdb delete-db-cluster")).toBeLessThan(
      first("docdb delete-db-subnet-group")
    );
    expect(last("docdb delete-db-subnet-group")).toBeLessThan(
      first("docdb delete-db-cluster-snapshot")
    );
    expect(await runVerify(s)).toEqual({ findings: [], warnings: [] });
    expect(retryInputs(s, OLD)).toEqual([]);
  });

  it("empties a bucket, every version, delete marker, and upload, in batches S3 takes, then deletes it", async () => {
    const s = await deployed({ bucketObjects: 1500 });
    expect((await runSweep(s)).failures).toEqual([]);
    const batches = s.outside.calls.filter(
      (call) => call.command === "s3api delete-objects"
    );
    expect(batches).toHaveLength(2);
    for (const call of batches) {
      expect(call.args).toContain("--expected-bucket-owner");
      expect(call.args).toContain(ACCOUNT);
    }
    expect(s.aws.s3.buckets.has(NAMES.bucket)).toBe(false);
    expect(await runVerify(s)).toEqual({ findings: [], warnings: [] });
  });

  it("keeps the environment when S3 keeps an object, and finishes the next day", async () => {
    const s = await deployed({ bucketObjects: 2 });
    const restore = intercept(s, (args) =>
      args[1] === "delete-objects" ?
        {
          code: 0,
          stdout: JSON.stringify({
            Errors: [{ Key: "object-0", Code: "AccessDenied" }]
          }),
          stderr: ""
        }
      : null
    );
    const before = retryInputs(s, OLD);
    const report = await runSweep(s);
    expect(report.failures).toContain(
      `Emptying S3 bucket ${NAMES.bucket} in ${REGION}: S3 kept 1 objects: object-0 (AccessDenied)`
    );
    expect(retryInputs(s, OLD)).toEqual(before);
    expect(
      recipeWrites(s).some((line) => line.startsWith("s3api delete-bucket"))
    ).toBe(false);
    expect(
      recipeWrites(s).some((line) => line.startsWith("docdb delete-db-cluster"))
    ).toBe(false);

    restore();
    nextDay(s);
    expect((await runSweep(s)).failures).toEqual([]);
    expect(await runVerify(s)).toEqual({ findings: [], warnings: [] });
  });

  it("keeps the environment when an object lands after the bucket is emptied", async () => {
    const s = await deployed({ bucketObjects: 2 });
    let wrote = false;
    intercept(s, (args) => {
      if (args[1] === "delete-bucket" && !wrote) {
        wrote = true;
        s.aws.s3.putObject(NAMES.bucket, "late");
      }
      return null;
    });
    const before = retryInputs(s, OLD);
    const report = await runSweep(s);
    expect(report.failures).toEqual([
      expect.stringMatching(
        new RegExp(
          `^Deleting S3 bucket ${NAMES.bucket} in ${REGION}: .*\\(BucketNotEmpty\\)`
        )
      )
    ]);
    expect(retryInputs(s, OLD)).toEqual(before);
    nextDay(s);
    expect((await runSweep(s)).failures).toEqual([]);
    expect(s.aws.s3.buckets.has(NAMES.bucket)).toBe(false);
  });

  it.each([
    ["docdb delete-db-instance", `DocumentDB instance ${NAMES.mongo}`],
    [
      "elasticache delete-serverless-cache",
      `ElastiCache serverless cache ${NAMES.redis}`
    ],
    ["opensearch delete-domain", `OpenSearch domain ${NAMES.search}`],
    ["mq delete-broker", `Amazon MQ broker ${NAMES.rabbitmq}`]
  ])(
    "fails and keeps the environment when AWS refuses %s, and keeps what depends on the owners",
    async (command, label) => {
      const s = await deployed();
      s.aws.refuseOnce(command, "AccessDenied");
      const before = retryInputs(s, OLD);
      const report = await runSweep(s);
      expect(report.failures).toEqual([
        expect.stringMatching(
          new RegExp(`^Deleting ${label} in ${REGION}: .*\\(AccessDenied\\)`)
        )
      ]);
      expect(retryInputs(s, OLD)).toEqual(before);
      // Nothing after the owners was deleted.
      expect(
        recipeWrites(s).filter((line) =>
          /delete-db-cluster|subnet-group|parameter-group|snapshot/.test(line)
        )
      ).toEqual([]);
      nextDay(s);
      expect((await runSweep(s)).failures).toEqual([]);
      expect(await runVerify(s)).toEqual({ findings: [], warnings: [] });
    }
  );

  it("waits on a cache, domain, broker, or DocumentDB instance already being deleted, without deleting it again", async () => {
    const s = await deployed();
    s.aws.elasticache.caches.get(`${REGION}:${NAMES.redis}`)!.status =
      "deleting";
    s.aws.elasticache.caches.get(`${REGION}:${NAMES.redis}`)!.deleting = true;
    const domain = s.aws.opensearch.domains.get(`${REGION}:${NAMES.search}`)!;
    domain.deleting = true;
    const broker = [...s.aws.mq.brokers.values()].find(
      (item) => item.name === NAMES.rabbitmq
    )!;
    broker.state = "DELETION_IN_PROGRESS";
    broker.deleting = true;
    const instance = s.aws.rds.instances.get(`${REGION}:${NAMES.mongo}`)!;
    instance.status = "deleting";
    // Still listed when the sweep reads it.
    instance.deletingReads = 10;
    const report = await runSweep(s);
    expect(report.failures).toEqual([]);
    for (const label of [
      `ElastiCache serverless cache ${NAMES.redis}`,
      `OpenSearch domain ${NAMES.search}`,
      `Amazon MQ broker ${NAMES.rabbitmq}`,
      `DocumentDB instance ${NAMES.mongo}`
    ])
      expect(report.done).toContain(`Deleted ${label} in ${REGION}`);
    expect(
      recipeWrites(s).filter((line) =>
        /^(elasticache|opensearch|mq|docdb delete-db-instance)/.test(line)
      )
    ).toEqual([]);
  });

  it("waits on a cache, DocumentDB instance, or cluster whose delete is refused because it is already being deleted", async () => {
    const s = await deployed();
    for (const [command, code, start] of [
      [
        "delete-serverless-cache",
        "InvalidServerlessCacheStateFault",
        () => {
          const cache = s.aws.elasticache.caches.get(
            `${REGION}:${NAMES.redis}`
          )!;
          cache.status = "deleting";
          cache.deleting = true;
        }
      ],
      [
        "delete-db-instance",
        "InvalidDBInstanceState",
        () => {
          s.aws.rds.instances.get(`${REGION}:${NAMES.mongo}`)!.status =
            "deleting";
        }
      ],
      [
        "delete-db-cluster",
        "InvalidDBClusterStateFault",
        () => {
          s.aws.rds.clusters.get(`${REGION}:${NAMES.mongo}`)!.status =
            "deleting";
        }
      ]
    ] as const)
      intercept(s, (args) => {
        if (args[0] === "rds" || args[1] !== command) return null;
        // The app delete started this delete after the sweep read the list.
        start();
        return refused(code, command);
      });
    expect((await runSweep(s)).failures).toEqual([]);
    expect(await runVerify(s)).toEqual({ findings: [], warnings: [] });
  });

  it("waits on every owner under one deadline, not one each", async () => {
    const s = await deployed();
    s.aws.rds.deletingReads = 100_000;
    s.aws.elasticache.deletingReads = 100_000;
    s.aws.opensearch.deletingReads = 100_000;
    s.aws.mq.deletingReads = 100_000;
    const start = s.clock.now;
    const report = await runSweep(s);
    expect(report.failures).toEqual(
      expect.arrayContaining([
        `DocumentDB instance ${NAMES.mongo} in ${REGION} was still there after ${RDS_DELETE_TIMEOUT_MS / 60000} minutes.`,
        `ElastiCache serverless cache ${NAMES.redis} in ${REGION} was still there after ${RDS_DELETE_TIMEOUT_MS / 60000} minutes.`,
        `OpenSearch domain ${NAMES.search} in ${REGION} was still there after ${RDS_DELETE_TIMEOUT_MS / 60000} minutes.`,
        `Amazon MQ broker ${NAMES.rabbitmq} in ${REGION} was still there after ${RDS_DELETE_TIMEOUT_MS / 60000} minutes.`
      ])
    );
    // Six owners each waited on alone would take six times as long. The
    // rest of the sweep's waits are minutes, not this.
    expect(s.clock.now - start).toBeLessThan(2 * RDS_DELETE_TIMEOUT_MS);
    expect(
      recipeWrites(s).filter((line) =>
        /delete-db-cluster |group|snapshot/.test(line)
      )
    ).toEqual([]);
  });

  it("waits for an untagged DocumentDB snapshot's tags, and only reports one that never gets them", async () => {
    const s = await deployed();
    s.aws.rds.addClusterSnapshot({
      id: docdbFinalSnapshot("mongo-lagging"),
      region: REGION,
      vpcId: MAIN_VPC,
      tags: recipeTags(OLD),
      tagReads: 3
    });
    s.aws.rds.addClusterSnapshot({
      id: docdbFinalSnapshot("mongo-untagged"),
      region: REGION,
      vpcId: MAIN_VPC,
      tags: []
    });
    const report = await runSweep(s);
    expect(report.failures).toEqual([]);
    expect(report.warnings).toEqual([
      `DocumentDB cluster snapshot ${docdbFinalSnapshot("mongo-untagged")} in ${REGION} has no environment tag, so the sweep kept it. See the AWS section of docs/eng/CLOUD_E2E_RUNBOOK.md.`
    ]);
    expect(report.done).toContain(
      `Deleted DocumentDB cluster snapshot ${docdbFinalSnapshot("mongo-lagging")} in ${REGION}`
    );
    expect(s.aws.rds.snapshot().clusterSnapshots).toEqual([
      {
        region: REGION,
        id: docdbFinalSnapshot("mongo-untagged"),
        status: "available"
      }
    ]);
  });

  it.each([
    "mq list-brokers",
    "opensearch describe-domains",
    "s3api get-bucket-tagging",
    "rds describe-db-clusters",
    "elasticache list-tags-for-resource"
  ])("deletes no recipe resource when %s fails", async (command) => {
    const s = await deployed();
    s.aws.refuseOnce(command, "AccessDenied");
    const before = retryInputs(s, OLD);
    const report = await runSweep(s);
    expect(report.failures).toEqual([
      expect.stringMatching(
        /^Recipe resource sweep stopped without deleting further: .*AccessDenied/
      )
    ]);
    expect(recipeWrites(s)).toEqual([]);
    expect(retryInputs(s, OLD)).toEqual(before);
  });

  it("deletes no recipe resource when S3 answers something that isn't JSON", async () => {
    const s = await deployed();
    intercept(s, (args) =>
      args[1] === "get-bucket-tagging" ?
        { code: 0, stdout: "<Tagging/>", stderr: "" }
      : null
    );
    expect((await runSweep(s)).failures).toEqual([
      "Recipe resource sweep stopped without deleting further: aws s3api did not return JSON."
    ]);
    expect(recipeWrites(s)).toEqual([]);
  });

  it("stops when a bucket listing fails partway, and keeps the environment", async () => {
    const s = await deployed({ bucketObjects: 1 });
    s.aws.refuseOnce("s3api list-object-versions", "InternalError");
    const before = retryInputs(s, OLD);
    const report = await runSweep(s);
    expect(report.failures).toEqual([
      expect.stringMatching(
        new RegExp(
          `^Recipe resource sweep stopped without deleting further: Listing the object versions of S3 bucket ${NAMES.bucket} in ${REGION}: .*InternalError`
        )
      )
    ]);
    expect(retryInputs(s, OLD)).toEqual(before);
    // Listing comes before every delete, so nothing was deleted.
    expect(recipeWrites(s)).toEqual([]);
  });

  describe("after an app delete that failed", () => {
    // The sweep deletes everything, so the check after it finds nothing and
    // settles with fresh reads before the environment loses its access.
    async function failedDelete(): Promise<CleanupScenario> {
      const s = await deployed();
      s.appDelete.set(OLD, "fail");
      return s;
    }

    const LATE = "redis-late000000000";

    // AWS lists a recipe cache from the `from`th region-wide cache list on,
    // and won't give its tags. The sweep's own read is the first list, the
    // check after the sweep the second, and its settling reads the rest.
    function lateUnreadableCache(s: CleanupScenario, from: number): void {
      let lists = 0;
      intercept(s, (args) => {
        if (args[0] !== "elasticache") return null;
        if (
          args[1] === "list-tags-for-resource" &&
          args.join(" ").includes(LATE)
        )
          return refused("ServerlessCacheNotFoundFault", "ListTagsForResource");
        if (
          args[1] !== "describe-serverless-caches" ||
          args.includes("--serverless-cache-name") ||
          !args.includes(REGION)
        )
          return null;
        lists += 1;
        if (lists < from) return null;
        return {
          code: 0,
          stdout: JSON.stringify({
            ServerlessCaches: [
              {
                ServerlessCacheName: LATE,
                ARN: `arn:aws:elasticache:${REGION}:${ACCOUNT}:serverlesscache:${LATE}`,
                Status: "available",
                SecurityGroupIds: [`sg-cluster-${MAIN.name}`]
              }
            ]
          }),
          stderr: ""
        };
      });
    }

    it.each([
      ["the check after the sweep", 2],
      ["only a settling read", 3]
    ])(
      "keeps its access when %s finds a recipe resource whose tags AWS won't give",
      async (_, from) => {
        const s = await failedDelete();
        lateUnreadableCache(s, from);
        const before = retryInputs(s, OLD);
        const report = await runSweep(s);
        const unread = `ElastiCache serverless cache ${LATE} (available) in ${REGION} is listed, but AWS didn't give its tags`;
        expect(report.failures).toContainEqual(expect.stringContaining(unread));
        // Step 4 left everything a retry needs.
        expect(retryInputs(s, OLD)).toEqual(before);
        expect(report.warnings.join("\n")).not.toContain(
          "so the sweep goes on to remove its access"
        );
      }
    );
  });

  it("keeps every environment while AWS lists a recipe resource but won't say whose it is", async () => {
    const s = await deployed();
    const restores = [
      ["list-tags-for-resource", "ServerlessCacheNotFoundFault"],
      ["list-tags", "ResourceNotFoundException"],
      ["describe-broker", "NotFoundException"],
      ["get-bucket-tagging", "NoSuchBucket"]
    ].map(([command, code]) =>
      intercept(s, (args) =>
        args[0] !== "rds" && args[1] === command ?
          refused(code!, command!)
        : null
      )
    );
    const before = [OLD, SECOND_ENV].map((name) => retryInputs(s, name));
    const report = await runSweep(s);
    const unread = [
      `ElastiCache serverless cache ${NAMES.redis} (available)`,
      `OpenSearch domain ${NAMES.search} (active)`,
      `Amazon MQ broker ${NAMES.rabbitmq}`,
      `S3 bucket ${NAMES.bucket}`
    ].map(
      (label) => `${label} in ${REGION} is listed, but AWS didn't give its tags`
    );
    expect(report.failures).toEqual(
      unread.map(
        (label) =>
          `${label}, so every environment keeps its access and GitHub state for a retry.`
      )
    );
    // None of them was deleted, and no environment lost its access.
    expect(
      recipeWrites(s).filter((line) =>
        /^(elasticache|opensearch|mq|s3api)/.test(line)
      )
    ).toEqual([]);
    expect([OLD, SECOND_ENV].map((name) => retryInputs(s, name))).toEqual(
      before
    );
    expect((await runVerify(s)).findings).toEqual(
      expect.arrayContaining(unread)
    );
    for (const restore of restores.reverse()) restore();
    nextDay(s);
    expect((await runSweep(s)).failures).toEqual([]);
    expect(await runVerify(s)).toEqual({ findings: [], warnings: [] });
  });

  it("keeps a DocumentDB cluster AWS won't delete, and every environment that uses it", async () => {
    const s = await deployed();
    s.aws.rds.clusters.get(`${REGION}:${NAMES.mongo}`)!.deletionProtection =
      true;
    const before = retryInputs(s, OLD);
    const report = await runSweep(s);
    expect(report.failures).toEqual([
      expect.stringMatching(
        new RegExp(
          `^Deleting DocumentDB cluster ${NAMES.mongo} in ${REGION}: .*\\(InvalidParameterCombination\\)`
        )
      )
    ]);
    expect(retryInputs(s, OLD)).toEqual(before);
    // What depends on the cluster stays.
    expect(
      recipeWrites(s).filter((line) =>
        /subnet-group|cluster-snapshot/.test(line)
      )
    ).toEqual([]);
  });

  it("counts a domain DescribeDomains leaves out as unresolved", async () => {
    const s = await deployed();
    intercept(s, (args) =>
      args[1] === "describe-domains" ?
        {
          code: 0,
          stdout: JSON.stringify({ DomainStatusList: [] }),
          stderr: ""
        }
      : null
    );
    const unread = `OpenSearch domain ${NAMES.search} in ${REGION} is listed, but AWS didn't give its tags`;
    expect((await runSweep(s)).failures).toContain(
      `${unread}, so every environment keeps its access and GitHub state for a retry.`
    );
    expect((await runVerify(s)).findings).toContain(unread);
  });

  it("empties keys that look like CLI options or files, and splits batches the command line can carry", async () => {
    const s = await deployed();
    const bucket = s.aws.s3.buckets.get(NAMES.bucket)!;
    const long = "k".repeat(1000);
    for (let index = 0; index < 150; index += 1)
      s.aws.s3.putObject(NAMES.bucket, `${long}${index}`);
    s.aws.s3.putObject(NAMES.bucket, "--endpoint-url");
    bucket.uploads.push(
      { key: "--debug", uploadId: "u1" },
      { key: "file:///etc/passwd", uploadId: "u2" }
    );
    expect((await runSweep(s)).failures).toEqual([]);
    expect(s.aws.s3.buckets.has(NAMES.bucket)).toBe(false);
    const sent = s.outside.calls.filter((call) =>
      /^s3api (delete-objects|abort-multipart-upload)$/.test(call.command)
    );
    // Each argument fits in Linux's 128 KiB limit for one argument.
    for (const call of sent)
      for (const arg of call.args)
        expect(Buffer.byteLength(arg)).toBeLessThan(128 * 1024);
    expect(
      sent.filter((call) => call.command === "s3api delete-objects")
    ).toHaveLength(2);
    // No key went to the CLI as an argument of its own.
    for (const call of sent)
      expect(
        call.args.filter(
          (arg) => arg.startsWith("--") && !/^--[a-z-]+$/.test(arg)
        )
      ).toEqual([]);
    for (const call of sent) expect(call.args).not.toContain("--debug");
  });

  it("splits deletes at 1000 keys and at the byte limit", () => {
    const keys = (count: number, size: number) =>
      Array.from({ length: count }, (_, index) => ({
        Key: `${index}`.padEnd(size, "k"),
        VersionId: "v"
      }));
    expect(deleteBatches([])).toEqual([]);
    expect(deleteBatches(keys(1000, 1)).map((batch) => batch.length)).toEqual([
      1000
    ]);
    expect(deleteBatches(keys(1001, 1)).map((batch) => batch.length)).toEqual([
      1000, 1
    ]);
    for (const batch of deleteBatches(keys(500, 1024)))
      expect(
        Buffer.byteLength(JSON.stringify({ Objects: batch, Quiet: true }))
      ).toBeLessThan(128 * 1024);
  });

  describe("in a Region without DocumentDB", () => {
    const WEST = serviceNames(SECOND_ENV, SECOND.region);
    const DOCDB_READS = [
      "rds describe-db-instances",
      "rds describe-db-clusters",
      "rds describe-db-cluster-snapshots"
    ];

    async function deployedWest(): Promise<CleanupScenario> {
      const s = createCleanupScenario();
      await addAwsEnvironment(s, SECOND_ENV, {
        cluster: "second",
        deployed: true,
        bucketObjects: 1
      });
      s.appDelete.set(SECOND_ENV, "leave");
      return s;
    }

    // The DocumentDB reads the sweep sent to the second cluster's Region.
    function westDocDbReads(s: CleanupScenario): string[] {
      return s.outside.calls
        .filter(
          (call) =>
            DOCDB_READS.includes(call.command) &&
            call.args.includes(SECOND.region) &&
            call.args.includes("Name=engine,Values=docdb")
        )
        .map((call) => call.command);
    }

    it("reads no DocumentDB there, and sweeps and verifies everything else", async () => {
      const s = await deployedWest();
      expect(s.aws.rds.clusters.size).toBe(0);
      expect((await runSweep(s)).failures).toEqual([]);
      expect(new Set(westDocDbReads(s))).toEqual(new Set(DOCDB_READS));
      for (const id of [WEST.postgresql, WEST.sqlserver])
        expect(s.aws.rds.instances.has(`${SECOND.region}:${id}`)).toBe(false);
      expect(
        s.aws.elasticache.caches.has(`${SECOND.region}:${WEST.redis}`)
      ).toBe(false);
      expect(
        s.aws.opensearch.domains.has(`${SECOND.region}:${WEST.search}`)
      ).toBe(false);
      expect(
        [...s.aws.mq.brokers.values()].map((broker) => broker.name)
      ).not.toContain(WEST.rabbitmq);
      expect(s.aws.s3.buckets.has(WEST.bucket)).toBe(false);
      expect(await runVerify(s)).toEqual({ findings: [], warnings: [] });
    });

    it("still finds what else an earlier run left there", async () => {
      const s = await deployedWest();
      const { findings } = await runVerify(s);
      expect(findings).toEqual(
        expect.arrayContaining([
          expect.stringContaining(
            `ElastiCache serverless cache ${WEST.redis} (available) in ${SECOND.region}`
          ),
          expect.stringContaining(
            `RDS DB instance ${WEST.postgresql} (available) in ${SECOND.region}`
          )
        ])
      );
      expect(findings.join("\n")).not.toContain("DocumentDB");
    });

    const notOffered = (operation: string, engine = "docdb") => ({
      code: 254,
      stdout: "",
      stderr: `\naws: [ERROR]: An error occurred (InvalidParameterValue) when calling the ${operation} operation: Unrecognized engine name: ${engine}\n`
    });
    it.each([
      [
        "another engine name RDS doesn't know",
        "describe-db-instances",
        true,
        notOffered("DescribeDBInstances", "bogus")
      ],
      [
        "an engine name that only starts with docdb",
        "describe-db-clusters",
        true,
        notOffered("DescribeDBClusters", "docdb-elastic")
      ],
      [
        "another InvalidParameterValue",
        "describe-db-cluster-snapshots",
        true,
        refused("InvalidParameterValue", "DescribeDBClusterSnapshots")
      ],
      [
        "AccessDenied",
        "describe-db-instances",
        true,
        refused("AccessDenied", "DescribeDBInstances")
      ],
      [
        "the docdb answer to RDS's own read, which has no engine filter",
        "describe-db-instances",
        false,
        notOffered("DescribeDBInstances")
      ],
      [
        "the docdb answer to the subnet group read",
        "describe-db-subnet-groups",
        false,
        notOffered("DescribeDBSubnetGroups")
      ]
    ] as const)(
      "deletes nothing when RDS answers %s",
      async (_case, verb, filtered, answer) => {
        const s = await deployed();
        s.appDelete.set(SECOND_ENV, "leave");
        intercept(s, (args) =>
          (
            args[0] === "rds" &&
            args[1] === verb &&
            args.includes(SECOND.region) &&
            args.includes("Name=engine,Values=docdb") === filtered
          ) ?
            answer
          : null
        );
        const before = retryInputs(s, OLD);
        expect((await runSweep(s)).failures).toEqual([
          `Recipe resource sweep stopped without deleting further: aws rds ${verb}: ${answer.stderr.trim()}`
        ]);
        expect(recipeWrites(s)).toEqual([]);
        expect(retryInputs(s, OLD)).toEqual(before);
      }
    );
  });
});
