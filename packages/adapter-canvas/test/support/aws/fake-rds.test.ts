import { describe, expect, it } from "vitest";
import { FakeAws, isFakeAwsWrite } from "./fake-aws.js";
import { RDS_DOCDB_NOT_OFFERED } from "./recorded-errors.js";

const REGION = "us-east-2";
const DOCDB_FILTER = "Name=engine,Values=docdb";
const TAGS = [{ Key: "radapp.io/environment", Value: "env-id" }];

function aws() {
  const fake = new FakeAws();
  fake.rds.addRecipeDatabase({
    name: "mysql-abc",
    region: REGION,
    vpcId: "vpc-1",
    tags: TAGS
  });
  return fake;
}

function rds(fake: FakeAws, verb: string, ...args: string[]) {
  return fake.run(["rds", verb, "--region", REGION, ...args]);
}

function json(stdout: string): Record<string, any> {
  return JSON.parse(stdout);
}

describe("FakeRds", () => {
  it("counts every RDS delete as a write", () => {
    for (const verb of [
      "delete-db-instance",
      "delete-db-subnet-group",
      "delete-db-parameter-group",
      "delete-db-snapshot"
    ])
      expect(isFakeAwsWrite(["rds", verb])).toBe(true);
    expect(isFakeAwsWrite(["rds", "describe-db-instances"])).toBe(false);
  });

  it.each([
    [[], "FinalDBSnapshotIdentifier is required"],
    [
      ["--skip-final-snapshot", "--final-db-snapshot-identifier", "snap"],
      "Cannot specify both"
    ]
  ])(
    "requires exactly one of the final-snapshot flags (%j)",
    (flags, message) => {
      const fake = aws();
      const result = rds(
        fake,
        "delete-db-instance",
        "--db-instance-identifier",
        "mysql-abc",
        ...flags
      );
      expect(result.code).toBe(254);
      expect(result.stderr).toContain("(InvalidParameterCombination)");
      expect(result.stderr).toContain(message);
      expect(fake.rds.snapshot().instances[0]?.status).toBe("available");
    }
  );

  it("deletes an instance asynchronously and refuses a second delete while it runs", () => {
    const fake = aws();
    fake.rds.deletingReads = 1;
    const deleted = rds(
      fake,
      "delete-db-instance",
      "--db-instance-identifier",
      "MYSQL-ABC",
      "--skip-final-snapshot"
    );
    expect(json(deleted.stdout).DBInstance.DBInstanceStatus).toBe("deleting");
    expect(
      rds(
        fake,
        "delete-db-instance",
        "--db-instance-identifier",
        "mysql-abc",
        "--skip-final-snapshot"
      ).stderr
    ).toContain("(InvalidDBInstanceState)");
    const describe = () =>
      rds(
        fake,
        "describe-db-instances",
        "--db-instance-identifier",
        "mysql-abc"
      );
    expect(json(describe().stdout).DBInstances[0].DBInstanceStatus).toBe(
      "deleting"
    );
    expect(describe().stderr).toContain("(DBInstanceNotFound)");
    expect(fake.rds.snapshot().snapshots).toEqual([]);
  });

  it("finishes every delete and snapshot when it settles", () => {
    const fake = aws();
    fake.rds.deletingReads = 1000;
    fake.rds.creatingReads = 1000;
    rds(
      fake,
      "delete-db-instance",
      "--db-instance-identifier",
      "mysql-abc",
      "--final-db-snapshot-identifier",
      "final"
    );
    fake.rds.addSnapshot({
      id: "old",
      region: REGION,
      vpcId: "vpc-1",
      tags: TAGS
    });
    rds(fake, "delete-db-snapshot", "--db-snapshot-identifier", "old");
    fake.settle();
    const state = fake.rds.snapshot();
    expect(state.instances).toEqual([]);
    expect(
      state.snapshots.map((item: { id: string; status: string }) => [
        item.id,
        item.status
      ])
    ).toEqual([["final", "available"]]);
  });

  it("takes a tagged final snapshot that becomes available, and refuses a taken name", () => {
    const fake = aws();
    rds(
      fake,
      "delete-db-instance",
      "--db-instance-identifier",
      "mysql-abc",
      "--final-db-snapshot-identifier",
      "rds-snapshot-1"
    );
    const listed = () =>
      json(
        rds(fake, "describe-db-snapshots", "--snapshot-type", "manual").stdout
      ).DBSnapshots[0];
    expect(
      rds(
        fake,
        "delete-db-snapshot",
        "--db-snapshot-identifier",
        "rds-snapshot-1"
      ).stderr
    ).toContain("(InvalidDBSnapshotState)");
    // The copied tags show two reads after the snapshot does.
    expect(listed()).toMatchObject({
      Status: "creating",
      TagList: [],
      VpcId: "vpc-1"
    });
    expect(listed()).toMatchObject({ Status: "available", TagList: [] });
    expect(listed()).toMatchObject({ Status: "available", TagList: TAGS });
    fake.rds.addInstance({
      id: "mysql-two",
      region: REGION,
      vpcId: "vpc-1",
      subnetGroup: "mysql-abc",
      parameterGroup: "mysql-abc",
      tags: []
    });
    expect(
      rds(
        fake,
        "delete-db-instance",
        "--db-instance-identifier",
        "mysql-two",
        "--final-db-snapshot-identifier",
        "rds-snapshot-1"
      ).stderr
    ).toContain("(DBSnapshotAlreadyExists)");
    expect(
      rds(
        fake,
        "delete-db-snapshot",
        "--db-snapshot-identifier",
        "rds-snapshot-1"
      ).code
    ).toBe(0);
    expect(
      rds(
        fake,
        "delete-db-snapshot",
        "--db-snapshot-identifier",
        "rds-snapshot-1"
      ).stderr
    ).toContain("(InvalidDBSnapshotState)");
  });

  it("keeps listing a deleted snapshot as deleting until RDS finishes", () => {
    const fake = new FakeAws();
    fake.rds.deletingReads = 1;
    fake.rds.addSnapshot({
      id: "rds-snapshot-1",
      region: REGION,
      vpcId: "vpc-1",
      tags: TAGS
    });
    const one = () =>
      rds(
        fake,
        "describe-db-snapshots",
        "--db-snapshot-identifier",
        "rds-snapshot-1"
      );
    expect(
      json(
        rds(
          fake,
          "delete-db-snapshot",
          "--db-snapshot-identifier",
          "rds-snapshot-1"
        ).stdout
      ).DBSnapshot.Status
    ).toBe("deleted");
    expect(json(one().stdout).DBSnapshots[0].Status).toBe("deleting");
    expect(one().stderr).toContain("(DBSnapshotNotFound)");
    expect(
      json(
        rds(fake, "describe-db-snapshots", "--snapshot-type", "manual").stdout
      ).DBSnapshots
    ).toEqual([]);
  });

  it.each([
    [
      "describe-db-subnet-groups",
      "--db-subnet-group-name",
      "DBSubnetGroups",
      "DBSubnetGroupNotFoundFault"
    ],
    [
      "describe-db-parameter-groups",
      "--db-parameter-group-name",
      "DBParameterGroups",
      "DBParameterGroupNotFound"
    ],
    [
      "describe-db-instances",
      "--db-instance-identifier",
      "DBInstances",
      "DBInstanceNotFound"
    ]
  ])(
    "filters %s to one name, and answers its NotFound fault",
    (verb, nameFlag, list, notFound) => {
      const fake = aws();
      fake.rds.addRecipeDatabase({
        name: "mysql-other",
        region: REGION,
        vpcId: "vpc-1",
        tags: []
      });
      expect(
        json(rds(fake, verb, nameFlag, "MYSQL-ABC").stdout)[list]
      ).toHaveLength(1);
      expect(json(rds(fake, verb).stdout)[list]).toHaveLength(2);
      expect(rds(fake, verb, nameFlag, "mysql-gone").stderr).toContain(
        `(${notFound})`
      );
    }
  );

  it("deletes a failed instance only without a final snapshot", () => {
    const fake = new FakeAws();
    fake.rds.addRecipeDatabase({
      name: "mysql-bad",
      region: REGION,
      vpcId: "vpc-1",
      tags: [],
      status: "failed"
    });
    expect(
      rds(
        fake,
        "delete-db-instance",
        "--db-instance-identifier",
        "mysql-bad",
        "--final-db-snapshot-identifier",
        "snap"
      ).stderr
    ).toContain("(InvalidDBInstanceState)");
    expect(
      rds(
        fake,
        "delete-db-instance",
        "--db-instance-identifier",
        "mysql-bad",
        "--skip-final-snapshot"
      ).code
    ).toBe(0);
  });

  it.each([
    [
      "delete-db-subnet-group",
      "--db-subnet-group-name",
      "InvalidDBSubnetGroupStateFault",
      "DBSubnetGroupNotFoundFault"
    ],
    [
      "delete-db-parameter-group",
      "--db-parameter-group-name",
      "InvalidDBParameterGroupState",
      "DBParameterGroupNotFound"
    ]
  ])(
    "refuses %s while an instance uses the group, then deletes it once",
    (verb, nameFlag, inUse, notFound) => {
      const fake = aws();
      fake.rds.deletingReads = 0;
      expect(rds(fake, verb, nameFlag, "mysql-abc").stderr).toContain(
        `(${inUse})`
      );
      rds(
        fake,
        "delete-db-instance",
        "--db-instance-identifier",
        "mysql-abc",
        "--skip-final-snapshot"
      );
      expect(rds(fake, verb, nameFlag, "mysql-abc").stderr).toContain(
        `(${inUse})`
      );
      rds(fake, "describe-db-instances");
      expect(rds(fake, verb, nameFlag, "mysql-abc").code).toBe(0);
      expect(rds(fake, verb, nameFlag, "mysql-abc").stderr).toContain(
        `(${notFound})`
      );
    }
  );

  it("lists groups without tags, and gives their tags only through ListTagsForResource", () => {
    const fake = aws();
    const subnets = json(rds(fake, "describe-db-subnet-groups").stdout)
      .DBSubnetGroups[0];
    const parameters = json(rds(fake, "describe-db-parameter-groups").stdout)
      .DBParameterGroups[0];
    expect(subnets).toEqual({
      DBSubnetGroupName: "mysql-abc",
      VpcId: "vpc-1",
      SubnetGroupStatus: "Complete",
      DBSubnetGroupArn: `arn:aws:rds:${REGION}:123456789012:subgrp:mysql-abc`
    });
    expect(parameters).not.toHaveProperty("TagList");
    for (const arn of [
      subnets.DBSubnetGroupArn,
      parameters.DBParameterGroupArn
    ])
      expect(
        json(rds(fake, "list-tags-for-resource", "--resource-name", arn).stdout)
          .TagList
      ).toEqual(TAGS);
    expect(
      rds(
        fake,
        "list-tags-for-resource",
        "--resource-name",
        "arn:aws:rds:us-west-1:123456789012:subgrp:mysql-abc"
      ).code
    ).toBe(254);
  });

  it("keeps each region's resources apart", () => {
    const fake = aws();
    expect(
      json(
        fake.run(["rds", "describe-db-instances", "--region", "us-west-1"])
          .stdout
      ).DBInstances
    ).toEqual([]);
    expect(
      fake.run([
        "rds",
        "delete-db-instance",
        "--region",
        "us-west-1",
        "--db-instance-identifier",
        "mysql-abc",
        "--skip-final-snapshot"
      ]).stderr
    ).toContain("(DBInstanceNotFound)");
  });

  it("answers a DocumentDB read in a Region without DocumentDB as RDS does", () => {
    const fake = aws();
    const west = (verb: string, ...args: string[]) =>
      fake.run(["rds", verb, "--region", "us-west-1", ...args]);
    expect(west("describe-db-instances", "--filters", DOCDB_FILTER)).toEqual({
      code: RDS_DOCDB_NOT_OFFERED.code,
      stdout: RDS_DOCDB_NOT_OFFERED.stdout,
      stderr: RDS_DOCDB_NOT_OFFERED.stderr
    });
    for (const [verb, operation, ...args] of [
      ["describe-db-clusters", "DescribeDBClusters"],
      [
        "describe-db-cluster-snapshots",
        "DescribeDBClusterSnapshots",
        "--snapshot-type",
        "manual"
      ],
      ["describe-db-instances", "DescribeDBInstances"]
    ] as const)
      expect(
        west(verb, ...args, "--filters", "Name=engine,Values=mysql,docdb")
          .stderr
      ).toBe(
        `\naws: [ERROR]: An error occurred (InvalidParameterValue) when calling the ${operation} operation: Unrecognized engine name: docdb\n`
      );
    // Without the docdb filter, and where DocumentDB is offered, it answers.
    expect(json(west("describe-db-instances").stdout).DBInstances).toEqual([]);
    expect(
      json(
        west("describe-db-clusters", "--filters", "Name=engine,Values=mysql")
          .stdout
      ).DBClusters
    ).toEqual([]);
    expect(
      json(rds(fake, "describe-db-clusters", "--filters", DOCDB_FILTER).stdout)
        .DBClusters
    ).toEqual([]);
  });

  it("refuses to hold DocumentDB in a Region without it", () => {
    const fake = aws();
    const west = { region: "us-west-1", vpcId: "vpc-2", tags: TAGS };
    expect(() =>
      fake.rds.addDocDbDatabase({ ...west, name: "mongo-abc" })
    ).toThrow("DocumentDB isn't offered in us-west-1");
    expect(() =>
      fake.rds.addClusterSnapshot({ ...west, id: "mongo-abc-final" })
    ).toThrow("DocumentDB isn't offered in us-west-1");
    expect(() =>
      fake.rds.addInstance({
        ...west,
        id: "mongo-abc",
        subnetGroup: "mongo-abc",
        parameterGroup: "default.docdb5.0",
        engine: "docdb"
      })
    ).toThrow("DocumentDB isn't offered in us-west-1");
    fake.rds.addInstance({
      ...west,
      id: "postgresql-abc",
      subnetGroup: "postgresql-abc",
      parameterGroup: "postgresql-abc",
      engine: "postgres"
    });
    expect(fake.rds.snapshot()).toMatchObject({
      instances: [
        { region: REGION, id: "mysql-abc" },
        { region: "us-west-1", id: "postgresql-abc" }
      ],
      clusters: [],
      clusterSnapshots: []
    });
  });
});

describe("FakeAws node groups", () => {
  function cluster() {
    const fake = new FakeAws();
    fake.addCluster("main", REGION, "API", "vpc-main");
    fake.addNodegroup(REGION, "main", "default", {
      minSize: 1,
      maxSize: 2,
      desiredSize: 2
    });
    return fake;
  }

  const update = (fake: FakeAws, config: string) =>
    fake.run([
      "eks",
      "update-nodegroup-config",
      "--region",
      REGION,
      "--cluster-name",
      "main",
      "--nodegroup-name",
      "default",
      "--scaling-config",
      config
    ]);
  const describe = (fake: FakeAws) =>
    json(
      fake.run([
        "eks",
        "describe-nodegroup",
        "--region",
        REGION,
        "--cluster-name",
        "main",
        "--nodegroup-name",
        "default"
      ]).stdout
    ).nodegroup;

  it("reports the cluster's VPC", () => {
    expect(
      json(
        cluster().run([
          "eks",
          "describe-cluster",
          "--region",
          REGION,
          "--name",
          "main"
        ]).stdout
      ).cluster.resourcesVpcConfig
    ).toMatchObject({ vpcId: "vpc-main" });
  });

  it.each([
    "minSize=0,maxSize=0,desiredSize=0",
    "minSize=2,maxSize=2,desiredSize=1",
    "desiredSize=3",
    "minSize=-1",
    "nodes=0"
  ])("refuses the scaling config %s", (config) => {
    const fake = cluster();
    expect(update(fake, config).stderr).toContain(
      "(InvalidParameterException)"
    );
    expect(describe(fake)).toMatchObject({
      status: "ACTIVE",
      scalingConfig: { minSize: 1, maxSize: 2, desiredSize: 2 }
    });
  });

  it("scales to zero, merging unset sizes, and refuses another update until it ends", () => {
    let now = Date.parse("2026-11-01T00:00:00Z");
    const fake = new FakeAws({ now: () => now });
    fake.addCluster("main", REGION, "API", "vpc-main");
    fake.addNodegroup(REGION, "main", "default", {
      minSize: 1,
      maxSize: 2,
      desiredSize: 2
    });
    expect(update(fake, "minSize=0,desiredSize=0").code).toBe(0);
    expect(describe(fake)).toMatchObject({
      status: "ACTIVE",
      scalingConfig: { minSize: 1, maxSize: 2, desiredSize: 2 }
    });
    expect(update(fake, "minSize=0,desiredSize=0").stderr).toContain(
      "(ResourceInUseException)"
    );
    expect(describe(fake)).toMatchObject({
      status: "UPDATING",
      scalingConfig: { minSize: 1, maxSize: 2, desiredSize: 2 }
    });
    now += fake.nodegroupUpdateMs;
    expect(describe(fake)).toMatchObject({
      status: "ACTIVE",
      scalingConfig: { minSize: 0, maxSize: 2, desiredSize: 0 }
    });
  });

  it("answers ResourceNotFoundException for a group that does not exist", () => {
    expect(
      cluster().run([
        "eks",
        "describe-nodegroup",
        "--region",
        REGION,
        "--cluster-name",
        "main",
        "--nodegroup-name",
        "gpu"
      ]).stderr
    ).toContain("(ResourceNotFoundException)");
    expect(() =>
      new FakeAws().addNodegroup(REGION, "none", "x", {
        minSize: 0,
        maxSize: 1,
        desiredSize: 0
      })
    ).toThrow(/no cluster/);
  });
});
