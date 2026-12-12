import { describe, expect, it } from "vitest";
import { FakeAws, isFakeAwsWrite } from "./fake-aws.js";

const REGION = "us-east-2";
const TAGS = [{ Key: "radapp.io/environment", Value: "env-id" }];

function run(fake: FakeAws, ...args: string[]) {
  return fake.run([...args.slice(0, 2), "--region", REGION, ...args.slice(2)]);
}

function json(stdout: string): Record<string, any> {
  return JSON.parse(stdout);
}

describe("fake recipe services", () => {
  it("counts every delete as a write, and no read", () => {
    for (const command of [
      "elasticache delete-serverless-cache",
      "opensearch delete-domain",
      "mq delete-broker",
      "s3api abort-multipart-upload",
      "s3api delete-objects",
      "s3api delete-bucket",
      "docdb delete-db-instance",
      "docdb delete-db-cluster",
      "docdb delete-db-subnet-group",
      "docdb delete-db-cluster-snapshot"
    ])
      expect(isFakeAwsWrite(command.split(" "))).toBe(true);
    for (const command of [
      "elasticache describe-serverless-caches",
      "opensearch describe-domains",
      "mq describe-broker",
      "s3api list-object-versions",
      "rds describe-db-clusters"
    ])
      expect(isFakeAwsWrite(command.split(" "))).toBe(false);
  });
});

describe("FakeElastiCache", () => {
  function aws(status?: string) {
    const fake = new FakeAws();
    fake.elasticache.addCache({
      name: "redis-a",
      region: REGION,
      securityGroupIds: ["sg-1"],
      tags: TAGS,
      ...(status ? { status } : {})
    });
    return fake;
  }

  it("lists caches without tags, and gives their tags by ARN", () => {
    const fake = aws();
    const [cache] = json(
      run(fake, "elasticache", "describe-serverless-caches").stdout
    ).ServerlessCaches;
    expect(cache).toMatchObject({
      ServerlessCacheName: "redis-a",
      Status: "available",
      SecurityGroupIds: ["sg-1"]
    });
    expect(cache).not.toHaveProperty("TagList");
    expect(
      json(
        run(
          fake,
          "elasticache",
          "list-tags-for-resource",
          "--resource-name",
          cache.ARN
        ).stdout
      ).TagList
    ).toEqual(TAGS);
    expect(
      fake.run([
        "elasticache",
        "describe-serverless-caches",
        "--region",
        "us-west-1"
      ]).stdout
    ).toContain('"ServerlessCaches": []');
  });

  it("deletes asynchronously, refuses a cache in another state, and then answers not found", () => {
    const fake = aws();
    const remove = () =>
      run(
        fake,
        "elasticache",
        "delete-serverless-cache",
        "--serverless-cache-name",
        "redis-a"
      );
    const describe = () =>
      run(
        fake,
        "elasticache",
        "describe-serverless-caches",
        "--serverless-cache-name",
        "redis-a"
      );
    expect(remove().code).toBe(0);
    expect(remove().stderr).toContain("(InvalidServerlessCacheStateFault)");
    // Its tags can't be read while it is deleted.
    expect(
      run(
        fake,
        "elasticache",
        "list-tags-for-resource",
        "--resource-name",
        "arn:aws:elasticache:us-east-2:123456789012:serverlesscache:redis-a"
      ).stderr
    ).toContain("(InvalidServerlessCacheStateFault)");
    expect(json(describe().stdout).ServerlessCaches[0].Status).toBe("deleting");
    describe();
    describe();
    expect(describe().stderr).toContain("(ServerlessCacheNotFoundFault)");
    expect(remove().stderr).toContain("(ServerlessCacheNotFoundFault)");
    expect(
      run(
        fake,
        "elasticache",
        "list-tags-for-resource",
        "--resource-name",
        "arn:aws:elasticache:us-east-2:123456789012:serverlesscache:redis-a"
      ).stderr
    ).toContain("(ServerlessCacheNotFoundFault)");
  });

  it("refuses to delete a cache still being created", () => {
    const fake = aws("creating");
    expect(
      run(
        fake,
        "elasticache",
        "delete-serverless-cache",
        "--serverless-cache-name",
        "redis-a"
      ).stderr
    ).toContain("(InvalidServerlessCacheStateFault)");
  });
});

describe("FakeOpenSearch", () => {
  function aws() {
    const fake = new FakeAws();
    fake.opensearch.addDomain({
      name: "search-a",
      region: REGION,
      vpcId: "vpc-1",
      tags: TAGS
    });
    return fake;
  }

  it("lists names, describes at most five at once, and gives tags by ARN", () => {
    const fake = aws();
    expect(
      json(
        run(
          fake,
          "opensearch",
          "list-domain-names",
          "--engine-type",
          "OpenSearch"
        ).stdout
      ).DomainNames
    ).toEqual([{ DomainName: "search-a", EngineType: "OpenSearch" }]);
    const [domain] = json(
      run(
        fake,
        "opensearch",
        "describe-domains",
        "--domain-names",
        "search-a",
        "missing"
      ).stdout
    ).DomainStatusList;
    expect(domain).toMatchObject({
      DomainName: "search-a",
      Deleted: false,
      VPCOptions: { VPCId: "vpc-1" }
    });
    expect(
      run(
        fake,
        "opensearch",
        "describe-domains",
        "--domain-names",
        "a",
        "b",
        "c",
        "d",
        "e",
        "f"
      ).stderr
    ).toContain("(ValidationException)");
    expect(
      json(run(fake, "opensearch", "list-tags", "--arn", domain.ARN).stdout)
        .TagList
    ).toEqual(TAGS);
    expect(() => run(fake, "opensearch", "list-domain-names")).toThrow(
      "--engine-type OpenSearch"
    );
  });

  it("reports a deleted domain as Deleting until it is gone, and refuses a second delete", () => {
    const fake = aws();
    const remove = () =>
      run(fake, "opensearch", "delete-domain", "--domain-name", "search-a");
    const describe = () =>
      run(fake, "opensearch", "describe-domain", "--domain-name", "search-a");
    expect(json(remove().stdout).DomainStatus).toMatchObject({
      DomainProcessingStatus: "Deleting",
      Deleted: false
    });
    expect(remove().stderr).toContain("(ValidationException)");
    expect(json(describe().stdout).DomainStatus.DomainProcessingStatus).toBe(
      "Deleting"
    );
    describe();
    describe();
    expect(describe().stderr).toContain("(ResourceNotFoundException)");
    expect(remove().stderr).toContain("(ResourceNotFoundException)");
    expect(
      run(
        fake,
        "opensearch",
        "list-tags",
        "--arn",
        "arn:aws:es:us-east-2:123456789012:domain/search-a"
      ).stderr
    ).toContain("(ResourceNotFoundException)");
  });
});

describe("FakeMq", () => {
  it("lists brokers without tags, describes them with tags as a map, and deletes asynchronously", () => {
    const fake = new FakeAws();
    const broker = fake.mq.addBroker({
      name: "rabbitmq-a",
      region: REGION,
      securityGroups: ["sg-1"],
      tags: { "radapp.io/environment": "env-id" }
    });
    const [summary] = json(
      run(fake, "mq", "list-brokers").stdout
    ).BrokerSummaries;
    expect(summary).toMatchObject({
      BrokerId: broker.id,
      BrokerName: "rabbitmq-a",
      BrokerState: "RUNNING"
    });
    expect(summary).not.toHaveProperty("Tags");
    const describe = () =>
      run(fake, "mq", "describe-broker", "--broker-id", broker.id);
    expect(json(describe().stdout)).toMatchObject({
      SecurityGroups: ["sg-1"],
      Tags: { "radapp.io/environment": "env-id" }
    });
    const remove = () =>
      run(fake, "mq", "delete-broker", "--broker-id", broker.id);
    expect(remove().code).toBe(0);
    expect(remove().stderr).toContain("(BadRequestException)");
    expect(json(describe().stdout).BrokerState).toBe("DELETION_IN_PROGRESS");
    describe();
    describe();
    expect(describe().stderr).toContain("(NotFoundException)");
    expect(remove().stderr).toContain("(NotFoundException)");
  });

  it("refuses to delete a broker still being created", () => {
    const fake = new FakeAws();
    const broker = fake.mq.addBroker({
      name: "rabbitmq-a",
      region: REGION,
      securityGroups: [],
      tags: {},
      state: "CREATION_IN_PROGRESS"
    });
    expect(
      run(fake, "mq", "delete-broker", "--broker-id", broker.id).stderr
    ).toContain("(BadRequestException)");
  });
});

describe("FakeS3", () => {
  const BUCKET = "objectstorage-a-123456789012-us-east-2-an";

  function aws() {
    const fake = new FakeAws();
    fake.s3.addBucket({
      name: BUCKET,
      region: REGION,
      tags: TAGS,
      objects: 2,
      deleteMarkers: 1,
      uploads: 1
    });
    return fake;
  }

  function s3(fake: FakeAws, verb: string, ...args: string[]) {
    return fake.run([
      "s3api",
      verb,
      "--region",
      REGION,
      "--bucket",
      BUCKET,
      "--expected-bucket-owner",
      fake.accountId,
      ...args
    ]);
  }

  it("lists buckets by region and prefix, and refuses another owner's", () => {
    const fake = aws();
    fake.s3.addBucket({
      name: "objectstorage-b-999999999999-us-east-2-an",
      region: REGION,
      tags: TAGS,
      owner: "999999999999"
    });
    fake.s3.addBucket({ name: "other", region: REGION, tags: [] });
    const list = (region: string) =>
      json(
        fake.run([
          "s3api",
          "list-buckets",
          "--region",
          region,
          "--bucket-region",
          region,
          "--prefix",
          "objectstorage-"
        ]).stdout
      ).Buckets.map((item: { Name: string }) => item.Name);
    expect(list(REGION)).toEqual([BUCKET]);
    expect(list("us-west-1")).toEqual([]);
    expect(
      fake.run([
        "s3api",
        "get-bucket-tagging",
        "--bucket",
        "objectstorage-b-999999999999-us-east-2-an",
        "--expected-bucket-owner",
        fake.accountId
      ]).stderr
    ).toContain("(AccessDenied)");
    expect(
      fake.run([
        "s3api",
        "head-bucket",
        "--bucket",
        "objectstorage-b-999999999999-us-east-2-an",
        "--expected-bucket-owner",
        fake.accountId
      ]).stderr
    ).toContain("(403)");
  });

  it("lists each key whose latest version isn't a delete marker", () => {
    const fake = aws();
    expect(json(s3(fake, "list-objects-v2").stdout)).toEqual({
      Name: BUCKET,
      KeyCount: 2,
      Contents: [
        { Key: "object-0", Size: 9 },
        { Key: "object-1", Size: 9 }
      ]
    });
    s3(
      fake,
      "delete-objects",
      "--delete",
      JSON.stringify({ Objects: [{ Key: "object-0" }, { Key: "object-1" }] })
    );
    expect(json(s3(fake, "list-objects-v2").stdout)).toEqual({
      Name: BUCKET,
      KeyCount: 0
    });
    fake.s3.putObject(BUCKET, "object-1");
    expect(
      json(s3(fake, "list-objects-v2").stdout).Contents.map(
        (item: { Key: string }) => item.Key
      )
    ).toEqual(["object-1"]);
    expect(
      fake.run(["s3api", "list-objects-v2", "--bucket", "missing"]).stderr
    ).toContain("(NoSuchBucket)");
  });

  it("answers NoSuchTagSet for a bucket without tags, and NoSuchBucket for none", () => {
    const fake = aws();
    expect(json(s3(fake, "get-bucket-tagging").stdout).TagSet).toEqual(TAGS);
    fake.s3.addBucket({ name: "untagged", region: REGION, tags: [] });
    expect(
      fake.run(["s3api", "get-bucket-tagging", "--bucket", "untagged"]).stderr
    ).toContain("(NoSuchTagSet)");
    expect(
      fake.run(["s3api", "list-object-versions", "--bucket", "missing"]).stderr
    ).toContain("(NoSuchBucket)");
  });

  it("deletes a bucket only once it has no version, delete marker, or upload", () => {
    const fake = aws();
    expect(s3(fake, "delete-bucket").stderr).toContain("(BucketNotEmpty)");
    const listed = json(s3(fake, "list-object-versions").stdout);
    const keys = [...listed.Versions, ...listed.DeleteMarkers].map(
      (item: { Key: string; VersionId: string }) => ({
        Key: item.Key,
        VersionId: item.VersionId
      })
    );
    expect(keys).toHaveLength(3);
    expect(
      s3(
        fake,
        "delete-objects",
        "--delete",
        JSON.stringify({ Objects: keys, Quiet: true })
      ).code
    ).toBe(0);
    expect(json(s3(fake, "list-object-versions").stdout)).toEqual({
      Name: BUCKET
    });
    expect(s3(fake, "delete-bucket").stderr).toContain("(BucketNotEmpty)");
    const [upload] = json(s3(fake, "list-multipart-uploads").stdout).Uploads;
    // The CLI takes its parameters as flags or as --cli-input-json.
    expect(
      s3(
        fake,
        "abort-multipart-upload",
        "--key",
        upload.Key,
        "--upload-id",
        "other"
      ).stderr
    ).toContain("(NoSuchUpload)");
    const abort = () =>
      fake.run([
        "s3api",
        "abort-multipart-upload",
        "--region",
        REGION,
        "--cli-input-json",
        JSON.stringify({
          Bucket: BUCKET,
          Key: upload.Key,
          UploadId: upload.UploadId,
          ExpectedBucketOwner: fake.accountId
        })
      ]);
    expect(abort().code).toBe(0);
    expect(abort().stderr).toContain("(NoSuchUpload)");
    expect(json(s3(fake, "list-multipart-uploads").stdout)).toEqual({
      Bucket: BUCKET
    });
    expect(s3(fake, "delete-bucket").code).toBe(0);
    expect(s3(fake, "delete-bucket").stderr).toContain("(NoSuchBucket)");
  });

  it("adds a delete marker for a key without a version, and takes at most 1000 keys", () => {
    const fake = aws();
    s3(
      fake,
      "delete-objects",
      "--delete",
      JSON.stringify({ Objects: [{ Key: "object-0" }], Quiet: true })
    );
    expect(
      json(s3(fake, "list-object-versions").stdout).DeleteMarkers
    ).toHaveLength(2);
    const many = Array.from({ length: 1001 }, (_, index) => ({
      Key: `k${index}`,
      VersionId: "v"
    }));
    expect(
      s3(fake, "delete-objects", "--delete", JSON.stringify({ Objects: many }))
        .stderr
    ).toContain("(MalformedXML)");
  });

  it("still finds a deleted bucket for a few reads, then answers 404", () => {
    const fake = new FakeAws();
    fake.s3.addBucket({ name: BUCKET, region: REGION, tags: TAGS });
    expect(s3(fake, "delete-bucket").code).toBe(0);
    expect(s3(fake, "head-bucket").code).toBe(0);
    expect(s3(fake, "head-bucket").code).toBe(0);
    expect(s3(fake, "head-bucket").stderr).toContain("(404)");
    fake.s3.addBucket({ name: "other", region: REGION, tags: TAGS });
    fake.s3.putObject("other", "late");
    expect(fake.s3.buckets.get("other")?.versions).toHaveLength(1);
  });

  it("forgets a deleted bucket when it settles", () => {
    const fake = new FakeAws();
    fake.s3.addBucket({ name: BUCKET, region: REGION, tags: TAGS });
    s3(fake, "delete-bucket");
    fake.settle();
    expect(s3(fake, "head-bucket").stderr).toContain("(404)");
  });
});

describe("FakeRds DocumentDB", () => {
  function aws() {
    const fake = new FakeAws();
    fake.rds.addDocDbDatabase({
      name: "mongo-a",
      region: REGION,
      vpcId: "vpc-1",
      tags: TAGS
    });
    fake.rds.addRecipeDatabase({
      name: "mysql-a",
      region: REGION,
      vpcId: "vpc-1",
      tags: TAGS
    });
    return fake;
  }

  const DOCDB = ["--filters", "Name=engine,Values=docdb"];

  it("narrows instances and clusters by engine, with their tags", () => {
    const fake = aws();
    const ids = (...filters: string[]) =>
      json(run(fake, "rds", "describe-db-instances", ...filters).stdout)
        .DBInstances.map(
          (item: { DBInstanceIdentifier: string }) => item.DBInstanceIdentifier
        )
        .sort();
    expect(ids()).toEqual(["mongo-a", "mysql-a"]);
    expect(ids(...DOCDB)).toEqual(["mongo-a"]);
    expect(ids("--filters", "Name=engine,Values=mysql")).toEqual(["mysql-a"]);
    const [cluster] = json(
      run(fake, "rds", "describe-db-clusters", ...DOCDB).stdout
    ).DBClusters;
    expect(cluster).toMatchObject({
      DBClusterIdentifier: "mongo-a",
      Engine: "docdb",
      DBSubnetGroup: "mongo-a",
      DBClusterMembers: [{ DBInstanceIdentifier: "mongo-a" }],
      TagList: TAGS
    });
    expect(
      json(
        run(
          fake,
          "rds",
          "describe-db-clusters",
          "--filters",
          "Name=engine,Values=aurora-mysql"
        ).stdout
      ).DBClusters
    ).toEqual([]);
    expect(
      json(
        run(
          fake,
          "rds",
          "list-tags-for-resource",
          "--resource-name",
          cluster.DBClusterArn
        ).stdout
      ).TagList
    ).toEqual(TAGS);
  });

  it("refuses to delete a cluster or its subnet group while an instance is in it", () => {
    const fake = aws();
    const deleteCluster = (...flags: string[]) =>
      run(
        fake,
        "docdb",
        "delete-db-cluster",
        "--db-cluster-identifier",
        "mongo-a",
        ...flags
      );
    expect(deleteCluster().stderr).toContain("(InvalidParameterCombination)");
    expect(
      deleteCluster(
        "--skip-final-snapshot",
        "--final-db-snapshot-identifier",
        "s"
      ).stderr
    ).toContain("(InvalidParameterCombination)");
    expect(deleteCluster("--skip-final-snapshot").stderr).toContain(
      "(InvalidDBClusterStateFault)"
    );
    expect(
      run(
        fake,
        "docdb",
        "delete-db-subnet-group",
        "--db-subnet-group-name",
        "mongo-a"
      ).stderr
    ).toContain("(InvalidDBSubnetGroupStateFault)");
    expect(() =>
      run(
        fake,
        "docdb",
        "delete-db-instance",
        "--db-instance-identifier",
        "mongo-a",
        "--skip-final-snapshot"
      )
    ).toThrow("takes no final-snapshot flag");
    expect(
      run(
        fake,
        "docdb",
        "delete-db-instance",
        "--db-instance-identifier",
        "mysql-a"
      ).stderr
    ).toContain("(DBInstanceNotFound)");
  });

  it("deletes the instance, then the cluster with a tagged final snapshot, then the group", () => {
    const fake = aws();
    const removeInstance = () =>
      run(
        fake,
        "docdb",
        "delete-db-instance",
        "--db-instance-identifier",
        "mongo-a"
      );
    expect(removeInstance().code).toBe(0);
    expect(removeInstance().stderr).toContain("(InvalidDBInstanceState)");
    for (let read = 0; read < 3; read += 1)
      run(fake, "rds", "describe-db-instances", ...DOCDB);
    expect(
      run(
        fake,
        "rds",
        "describe-db-instances",
        "--db-instance-identifier",
        "mongo-a"
      ).stderr
    ).toContain("(DBInstanceNotFound)");
    expect(
      run(
        fake,
        "docdb",
        "delete-db-cluster",
        "--db-cluster-identifier",
        "mongo-a",
        "--final-db-snapshot-identifier",
        "mongo-a-final-20261114-022300"
      ).code
    ).toBe(0);
    expect(
      run(
        fake,
        "docdb",
        "delete-db-cluster",
        "--db-cluster-identifier",
        "mongo-a",
        "--skip-final-snapshot"
      ).stderr
    ).toContain("(InvalidDBClusterStateFault)");
    const snapshots = () =>
      json(
        run(
          fake,
          "rds",
          "describe-db-cluster-snapshots",
          "--snapshot-type",
          "manual",
          ...DOCDB
        ).stdout
      ).DBClusterSnapshots;
    // The copied tags lag the snapshot, which is still being created.
    expect(snapshots()[0]).toMatchObject({
      DBClusterSnapshotIdentifier: "mongo-a-final-20261114-022300",
      Status: "creating",
      VpcId: "vpc-1",
      TagList: []
    });
    expect(
      run(
        fake,
        "docdb",
        "delete-db-cluster-snapshot",
        "--db-cluster-snapshot-identifier",
        "mongo-a-final-20261114-022300"
      ).stderr
    ).toContain("(InvalidDBClusterSnapshotStateFault)");
    snapshots();
    expect(snapshots()[0]).toMatchObject({
      Status: "available",
      TagList: TAGS
    });
    for (let read = 0; read < 3; read += 1)
      run(fake, "rds", "describe-db-clusters", ...DOCDB);
    expect(
      run(
        fake,
        "rds",
        "describe-db-clusters",
        "--db-cluster-identifier",
        "mongo-a"
      ).stderr
    ).toContain("(DBClusterNotFoundFault)");
    expect(
      run(
        fake,
        "docdb",
        "delete-db-subnet-group",
        "--db-subnet-group-name",
        "mongo-a"
      ).code
    ).toBe(0);
    expect(
      run(
        fake,
        "docdb",
        "delete-db-cluster-snapshot",
        "--db-cluster-snapshot-identifier",
        "mongo-a-final-20261114-022300"
      ).code
    ).toBe(0);
    for (let read = 0; read < 3; read += 1) snapshots();
    expect(
      run(
        fake,
        "rds",
        "describe-db-cluster-snapshots",
        "--db-cluster-snapshot-identifier",
        "mongo-a-final-20261114-022300"
      ).stderr
    ).toContain("(DBClusterSnapshotNotFoundFault)");
    expect(
      run(
        fake,
        "docdb",
        "delete-db-cluster-snapshot",
        "--db-cluster-snapshot-identifier",
        "missing"
      ).stderr
    ).toContain("(DBClusterSnapshotNotFoundFault)");
    expect(
      run(
        fake,
        "docdb",
        "delete-db-cluster",
        "--db-cluster-identifier",
        "missing",
        "--skip-final-snapshot"
      ).stderr
    ).toContain("(DBClusterNotFoundFault)");
  });

  it("deletes only an available cluster, and refuses a final snapshot name already taken", () => {
    const fake = aws();
    fake.rds.instances.delete(`${REGION}:mongo-a`);
    fake.rds.addClusterSnapshot({
      id: "taken",
      region: REGION,
      vpcId: "vpc-1",
      tags: []
    });
    const remove = (...flags: string[]) =>
      run(
        fake,
        "docdb",
        "delete-db-cluster",
        "--db-cluster-identifier",
        "mongo-a",
        ...flags
      );
    expect(remove("--final-db-snapshot-identifier", "taken").stderr).toContain(
      "(DBClusterSnapshotAlreadyExistsFault)"
    );
    fake.rds.clusters.get(`${REGION}:mongo-a`)!.deletionProtection = true;
    expect(remove("--skip-final-snapshot").stderr).toContain(
      "(InvalidParameterCombination)"
    );
    fake.rds.clusters.get(`${REGION}:mongo-a`)!.deletionProtection = false;
    fake.rds.clusters.get(`${REGION}:mongo-a`)!.status = "stopped";
    expect(remove("--skip-final-snapshot").stderr).toContain(
      "(InvalidDBClusterStateFault)"
    );
    expect(fake.rds.snapshot().clusters).toEqual([
      { region: REGION, id: "mongo-a", status: "stopped" }
    ]);
  });

  it("finishes every cluster delete and snapshot when it settles", () => {
    const fake = aws();
    fake.rds.instances.delete(`${REGION}:mongo-a`);
    run(
      fake,
      "docdb",
      "delete-db-cluster",
      "--db-cluster-identifier",
      "mongo-a",
      "--final-db-snapshot-identifier",
      "mongo-a-final"
    );
    fake.settle();
    expect(fake.rds.snapshot()).toMatchObject({
      clusters: [],
      clusterSnapshots: [
        { region: REGION, id: "mongo-a-final", status: "available" }
      ]
    });
  });
});
