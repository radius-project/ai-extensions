import type { AwsCommandResult } from "../../../src/server/services/aws-cli-session.js";
import { RDS_DOCDB_NOT_OFFERED } from "./recorded-errors.js";

// The RDS state the Cloud E2E cleanup sweep reads and deletes: DB instances,
// DB subnet groups, DB parameter groups, and manual DB snapshots, each in one
// region, and the DocumentDB clusters and cluster snapshots that share the
// RDS API. It enforces the rules the RDS API reference documents, so a sweep
// that sends a call the real service refuses fails here too:
//
// - DeleteDBInstance takes exactly one of SkipFinalSnapshot or
//   FinalDBSnapshotIdentifier. Without SkipFinalSnapshot the identifier is
//   required, and the two together are an error. Deletion is asynchronous: the
//   instance reports `deleting` until RDS removes it, and a second delete of a
//   `deleting` instance is refused with InvalidDBInstanceState.
//   https://docs.aws.amazon.com/AmazonRDS/latest/APIReference/API_DeleteDBInstance.html
// - DeleteDBSubnetGroup refuses a group any DB instance uses
//   (InvalidDBSubnetGroupStateFault), and an unknown group is
//   DBSubnetGroupNotFoundFault.
//   https://docs.aws.amazon.com/AmazonRDS/latest/APIReference/API_DeleteDBSubnetGroup.html
// - DeleteDBParameterGroup refuses a group any DB instance uses
//   (InvalidDBParameterGroupState), and an unknown group is
//   DBParameterGroupNotFound.
//   https://docs.aws.amazon.com/AmazonRDS/latest/APIReference/API_DeleteDBParameterGroup.html
// - DeleteDBSnapshot deletes only an `available` snapshot
//   (InvalidDBSnapshotState otherwise), and an unknown one is
//   DBSnapshotNotFound. Accepting the delete doesn't remove the snapshot at
//   once: until RDS finishes, it is still listed, as `deleting`.
//   https://docs.aws.amazon.com/AmazonRDS/latest/APIReference/API_DeleteDBSnapshot.html
// - A describe filtered to one name answers that resource's NotFound fault
//   when it doesn't exist: DBInstanceNotFound, DBSubnetGroupNotFoundFault,
//   DBParameterGroupNotFound, or DBSnapshotNotFound.
// - DescribeDBInstances and DescribeDBSnapshots return each resource's
//   TagList. DescribeDBSubnetGroups and DescribeDBParameterGroups do not, so
//   their tags come from ListTagsForResource.
//   https://docs.aws.amazon.com/AmazonRDS/latest/APIReference/API_DBSubnetGroup.html
//   https://docs.aws.amazon.com/AmazonRDS/latest/APIReference/API_DBParameterGroup.html
// - A DB instance created with CopyTagsToSnapshot copies its tags to the
//   final snapshot.
// - An instance has an Endpoint (Address and Port) only once RDS has created
//   it, so one still `creating` has none.
// - DocumentDB uses the RDS API, so `aws rds` lists its instances, clusters,
//   subnet groups, and cluster snapshots, with their TagList, and the
//   DescribeDBInstances, DescribeDBClusters, and DescribeDBClusterSnapshots
//   filters narrow them by engine. `aws docdb` deletes them:
//   - DeleteDBInstance takes no final-snapshot flag; a cluster's instance
//     has none.
//     https://docs.aws.amazon.com/documentdb/latest/developerguide/API_DeleteDBInstance.html
//   - DeleteDBCluster takes exactly one of SkipFinalSnapshot or
//     FinalDBSnapshotIdentifier (InvalidParameterCombination otherwise), and
//     deletes only an `available` cluster with no instance
//     (InvalidDBClusterStateFault otherwise) and without deletion protection
//     (InvalidParameterCombination, as RDS answers; the code isn't
//     documented for DocumentDB). A final snapshot name already
//     taken is DBClusterSnapshotAlreadyExistsFault, and an unknown cluster
//     DBClusterNotFoundFault.
//     https://docs.aws.amazon.com/documentdb/latest/developerguide/db-cluster-delete.html
//     https://docs.aws.amazon.com/documentdb/latest/developerguide/API_DeleteDBCluster.html
//   - DeleteDBSubnetGroup refuses a group a cluster or instance uses.
//     https://docs.aws.amazon.com/documentdb/latest/developerguide/API_DeleteDBSubnetGroup.html
//   - DeleteDBClusterSnapshot deletes only an `available` snapshot
//     (InvalidDBClusterSnapshotStateFault), and an unknown one is
//     DBClusterSnapshotNotFoundFault.
//     https://docs.aws.amazon.com/documentdb/latest/developerguide/API_DeleteDBClusterSnapshot.html
//   - A DBCluster names its subnet group, not its VPC; a DBClusterSnapshot
//     has its VpcId.
//     https://docs.aws.amazon.com/AmazonRDS/latest/APIReference/API_DBCluster.html
//     https://docs.aws.amazon.com/AmazonRDS/latest/APIReference/API_DBClusterSnapshot.html
// - DocumentDB isn't offered in every Region. In one without it, a
//   DescribeDBInstances, DescribeDBClusters, or DescribeDBClusterSnapshots
//   whose engine filter names docdb, alone or beside other engines, is
//   refused with InvalidParameterValue (`Unrecognized engine name: docdb`),
//   as RDS answered in us-west-1 on 2026-12-11; the same reads without the
//   filter answer as usual.
//   https://docs.aws.amazon.com/documentdb/latest/devguide/regions-and-azs.html
// - Not stated by AWS, so taken pessimistically: the tags copied to a final
//   snapshot show up a few describe reads after the snapshot itself, and
//   a deleted cluster, like an instance, is listed as `deleting` for a few
//   reads.
//   https://docs.aws.amazon.com/AmazonRDS/latest/APIReference/API_DBInstance.html

export type RdsTag = { Key: string; Value: string };

export interface FakeDbInstance {
  id: string;
  region: string;
  // "mysql", "postgres", "sqlserver-ex", or "docdb".
  engine: string;
  // The DocumentDB cluster it is in, or "".
  cluster: string;
  status: string;
  vpcId: string;
  subnetGroup: string;
  parameterGroup: string;
  tags: RdsTag[];
  copyTagsToSnapshot: boolean;
  createTime: string;
  // Describe reads left before a `deleting` instance is gone.
  deletingReads: number;
}

export interface FakeDbSubnetGroup {
  name: string;
  region: string;
  vpcId: string;
  tags: RdsTag[];
}

export interface FakeDbParameterGroup {
  name: string;
  region: string;
  tags: RdsTag[];
}

export interface FakeDbCluster {
  id: string;
  region: string;
  status: string;
  deletionProtection: boolean;
  subnetGroup: string;
  tags: RdsTag[];
  copyTagsToSnapshot: boolean;
  // Describe reads left before a `deleting` cluster is gone.
  deletingReads: number;
}

export interface FakeDbClusterSnapshot {
  id: string;
  region: string;
  clusterId: string;
  vpcId: string;
  status: string;
  tags: RdsTag[];
  createTime: string;
  creatingReads: number;
  deletingReads: number;
  tagReads: number;
}

export interface FakeDbSnapshot {
  id: string;
  region: string;
  instanceId: string;
  vpcId: string;
  status: string;
  tags: RdsTag[];
  createTime: string;
  // Describe reads left before a `creating` snapshot is `available`.
  creatingReads: number;
  // Describe reads left before a `deleting` snapshot is gone.
  deletingReads: number;
  // Describe reads left before its tags show.
  tagReads: number;
}

export interface FakeRdsSnapshot {
  instances: Array<{ region: string; id: string; status: string }>;
  subnetGroups: string[];
  parameterGroups: string[];
  snapshots: Array<{ region: string; id: string; status: string }>;
  clusters: Array<{ region: string; id: string; status: string }>;
  clusterSnapshots: Array<{ region: string; id: string; status: string }>;
}

function serviceError(
  code: string,
  operation: string,
  message: string
): AwsCommandResult {
  return {
    code: 254,
    stdout: "",
    stderr: `\nAn error occurred (${code}) when calling the ${operation} operation: ${message}\n`
  };
}

function ok(value: unknown): AwsCommandResult {
  return { code: 0, stdout: `${JSON.stringify(value, null, 4)}\n`, stderr: "" };
}

function flag(args: readonly string[], name: string): string {
  const index = args.indexOf(name);
  return index >= 0 ? (args[index + 1] ?? "") : "";
}

function key(region: string, name: string): string {
  return `${region}:${name.toLowerCase()}`;
}

// Each read moves a `creating` snapshot one step closer to available, and a
// `deleting` one closer to gone.
function advanceSnapshots(
  snapshots: Map<
    string,
    { status: string; creatingReads: number; deletingReads: number }
  >
): void {
  for (const [id, snapshot] of snapshots) {
    if (snapshot.status === "creating") {
      if (snapshot.creatingReads <= 0) snapshot.status = "available";
      else snapshot.creatingReads -= 1;
    } else if (snapshot.status === "deleting") {
      if (snapshot.deletingReads <= 0) snapshots.delete(id);
      else snapshot.deletingReads -= 1;
    }
  }
}

// The engines `--filters Name=engine,Values=a,b` keeps, or null for no filter.
function engineFilter(args: readonly string[]): Set<string> | null {
  const filter = /^Name=engine,Values=(.+)$/.exec(flag(args, "--filters"));
  return filter ? new Set((filter[1] ?? "").split(",")) : null;
}

export const RDS_WRITES: ReadonlySet<string> = new Set([
  "rds delete-db-instance",
  "rds delete-db-subnet-group",
  "rds delete-db-parameter-group",
  "rds delete-db-snapshot",
  "docdb delete-db-instance",
  "docdb delete-db-cluster",
  "docdb delete-db-subnet-group",
  "docdb delete-db-cluster-snapshot"
]);

const DOCDB_FILTERED_READS: ReadonlyMap<string, string> = new Map([
  ["rds describe-db-instances", "DescribeDBInstances"],
  ["rds describe-db-clusters", "DescribeDBClusters"],
  ["rds describe-db-cluster-snapshots", "DescribeDBClusterSnapshots"]
]);

export class FakeRds {
  // The Regions that don't offer DocumentDB.
  readonly regionsWithoutDocDb: ReadonlySet<string> = new Set(["us-west-1"]);
  readonly instances = new Map<string, FakeDbInstance>();
  readonly subnetGroups = new Map<string, FakeDbSubnetGroup>();
  readonly parameterGroups = new Map<string, FakeDbParameterGroup>();
  readonly snapshots = new Map<string, FakeDbSnapshot>();
  readonly clusters = new Map<string, FakeDbCluster>();
  readonly clusterSnapshots = new Map<string, FakeDbClusterSnapshot>();
  // How many describe reads a delete or a snapshot takes to finish.
  deletingReads = 2;
  creatingReads = 1;
  // How many describe reads a final snapshot's copied tags take to show.
  copiedTagReads = 2;

  constructor(
    private readonly accountId: string,
    private readonly time: () => string
  ) {}

  /**
   * An RDS recipe's three resources, all named `name`, as one deploy makes:
   * MySQL's unless `engine` says otherwise.
   */
  addRecipeDatabase(input: {
    name: string;
    region: string;
    vpcId: string;
    tags: RdsTag[];
    status?: string;
    engine?: string;
  }): void {
    this.subnetGroups.set(key(input.region, input.name), {
      name: input.name,
      region: input.region,
      vpcId: input.vpcId,
      tags: [...input.tags]
    });
    this.parameterGroups.set(key(input.region, input.name), {
      name: input.name,
      region: input.region,
      tags: [...input.tags]
    });
    this.addInstance({
      id: input.name,
      region: input.region,
      vpcId: input.vpcId,
      subnetGroup: input.name,
      parameterGroup: input.name,
      tags: input.tags,
      ...(input.status ? { status: input.status } : {}),
      ...(input.engine ? { engine: input.engine } : {})
    });
  }

  /**
   * The MongoDB recipe's DocumentDB subnet group, cluster, and instance, all
   * named `name`, as one deploy makes them.
   */
  addDocDbDatabase(input: {
    name: string;
    region: string;
    vpcId: string;
    tags: RdsTag[];
  }): void {
    this.requireDocDb(input.region);
    this.addSubnetGroup({
      name: input.name,
      region: input.region,
      vpcId: input.vpcId,
      tags: input.tags
    });
    this.clusters.set(key(input.region, input.name), {
      id: input.name,
      region: input.region,
      status: "available",
      deletionProtection: false,
      subnetGroup: input.name,
      tags: [...input.tags],
      copyTagsToSnapshot: true,
      deletingReads: this.deletingReads
    });
    this.addInstance({
      id: input.name,
      region: input.region,
      vpcId: input.vpcId,
      subnetGroup: input.name,
      parameterGroup: "default.docdb5.0",
      tags: input.tags,
      engine: "docdb",
      cluster: input.name
    });
  }

  addClusterSnapshot(input: {
    id: string;
    region: string;
    vpcId: string;
    tags: RdsTag[];
    status?: string;
    clusterId?: string;
    tagReads?: number;
  }): void {
    this.requireDocDb(input.region);
    this.clusterSnapshots.set(key(input.region, input.id), {
      id: input.id,
      region: input.region,
      clusterId: input.clusterId ?? "",
      vpcId: input.vpcId,
      status: input.status ?? "available",
      tags: [...input.tags],
      createTime: this.time(),
      creatingReads: this.creatingReads,
      deletingReads: this.deletingReads,
      tagReads: input.tagReads ?? 0
    });
  }

  addInstance(input: {
    id: string;
    region: string;
    vpcId: string;
    subnetGroup: string;
    parameterGroup: string;
    tags: RdsTag[];
    status?: string;
    engine?: string;
    cluster?: string;
  }): void {
    if (input.engine === "docdb") this.requireDocDb(input.region);
    this.instances.set(key(input.region, input.id), {
      id: input.id,
      region: input.region,
      engine: input.engine ?? "mysql",
      cluster: input.cluster ?? "",
      status: input.status ?? "available",
      vpcId: input.vpcId,
      subnetGroup: input.subnetGroup,
      parameterGroup: input.parameterGroup,
      tags: [...input.tags],
      copyTagsToSnapshot: true,
      createTime: this.time(),
      deletingReads: this.deletingReads
    });
  }

  addSubnetGroup(group: FakeDbSubnetGroup): void {
    this.subnetGroups.set(key(group.region, group.name), {
      ...group,
      tags: [...group.tags]
    });
  }

  addParameterGroup(group: FakeDbParameterGroup): void {
    this.parameterGroups.set(key(group.region, group.name), {
      ...group,
      tags: [...group.tags]
    });
  }

  addSnapshot(input: {
    id: string;
    region: string;
    vpcId: string;
    tags: RdsTag[];
    status?: string;
    instanceId?: string;
    tagReads?: number;
  }): void {
    this.snapshots.set(key(input.region, input.id), {
      id: input.id,
      region: input.region,
      instanceId: input.instanceId ?? "",
      vpcId: input.vpcId,
      status: input.status ?? "available",
      tags: [...input.tags],
      createTime: this.time(),
      creatingReads: this.creatingReads,
      deletingReads: this.deletingReads,
      tagReads: input.tagReads ?? 0
    });
  }

  snapshot(): FakeRdsSnapshot {
    const sorted = <T extends { region: string }>(
      items: Iterable<T>,
      name: (item: T) => string
    ) =>
      [...items].sort((a, b) =>
        `${a.region}:${name(a)}`.localeCompare(`${b.region}:${name(b)}`)
      );
    return {
      instances: sorted(this.instances.values(), (item) => item.id).map(
        ({ region, id, status }) => ({ region, id, status })
      ),
      subnetGroups: sorted(this.subnetGroups.values(), (item) => item.name).map(
        (group) => `${group.region}:${group.name}`
      ),
      parameterGroups: sorted(
        this.parameterGroups.values(),
        (item) => item.name
      ).map((group) => `${group.region}:${group.name}`),
      snapshots: sorted(this.snapshots.values(), (item) => item.id).map(
        ({ region, id, status }) => ({ region, id, status })
      ),
      clusters: sorted(this.clusters.values(), (item) => item.id).map(
        ({ region, id, status }) => ({ region, id, status })
      ),
      clusterSnapshots: sorted(
        this.clusterSnapshots.values(),
        (item) => item.id
      ).map(({ region, id, status }) => ({ region, id, status }))
    };
  }

  private requireDocDb(region: string): void {
    if (this.regionsWithoutDocDb.has(region))
      throw new Error(`fake rds: DocumentDB isn't offered in ${region}`);
  }

  run(command: string, args: readonly string[]): AwsCommandResult | null {
    const region = flag(args, "--region");
    const operation = DOCDB_FILTERED_READS.get(command);
    if (
      operation &&
      this.regionsWithoutDocDb.has(region) &&
      engineFilter(args)?.has("docdb")
    )
      return {
        code: RDS_DOCDB_NOT_OFFERED.code,
        stdout: RDS_DOCDB_NOT_OFFERED.stdout,
        stderr: RDS_DOCDB_NOT_OFFERED.stderr.replace(
          "DescribeDBInstances",
          operation
        )
      };
    switch (command) {
      case "rds describe-db-instances":
        return this.describeInstances(
          region,
          flag(args, "--db-instance-identifier"),
          engineFilter(args)
        );
      case "rds describe-db-clusters":
        return this.describeClusters(region, args);
      case "rds describe-db-cluster-snapshots":
        return this.describeClusterSnapshots(region, args);
      case "docdb delete-db-instance":
        return this.deleteDocDbInstance(region, args);
      case "docdb delete-db-cluster":
        return this.deleteCluster(region, args);
      case "docdb delete-db-subnet-group":
        return this.deleteGroup(
          region,
          flag(args, "--db-subnet-group-name"),
          this.subnetGroups,
          "DeleteDBSubnetGroup",
          "DBSubnetGroupNotFoundFault",
          "InvalidDBSubnetGroupStateFault",
          (instance) => instance.subnetGroup
        );
      case "docdb delete-db-cluster-snapshot":
        return this.deleteClusterSnapshot(
          region,
          flag(args, "--db-cluster-snapshot-identifier")
        );
      case "rds delete-db-instance":
        return this.deleteInstance(region, args);
      case "rds describe-db-subnet-groups":
        return (
          this.named(
            this.subnetGroups,
            region,
            flag(args, "--db-subnet-group-name"),
            "DescribeDBSubnetGroups",
            "DBSubnetGroupNotFoundFault"
          ) ??
          ok({
            DBSubnetGroups: this.inRegion(
              this.subnetGroups,
              region,
              flag(args, "--db-subnet-group-name")
            ).map((group) => ({
              DBSubnetGroupName: group.name,
              VpcId: group.vpcId,
              SubnetGroupStatus: "Complete",
              DBSubnetGroupArn: this.arn(group.region, "subgrp", group.name)
            }))
          })
        );
      case "rds describe-db-parameter-groups":
        return (
          this.named(
            this.parameterGroups,
            region,
            flag(args, "--db-parameter-group-name"),
            "DescribeDBParameterGroups",
            "DBParameterGroupNotFound"
          ) ??
          ok({
            DBParameterGroups: this.inRegion(
              this.parameterGroups,
              region,
              flag(args, "--db-parameter-group-name")
            ).map((group) => ({
              DBParameterGroupName: group.name,
              DBParameterGroupFamily: "mysql8.4",
              DBParameterGroupArn: this.arn(group.region, "pg", group.name)
            }))
          })
        );
      case "rds list-tags-for-resource":
        return this.listTags(region, flag(args, "--resource-name"));
      case "rds delete-db-subnet-group":
        return this.deleteGroup(
          region,
          flag(args, "--db-subnet-group-name"),
          this.subnetGroups,
          "DeleteDBSubnetGroup",
          "DBSubnetGroupNotFoundFault",
          "InvalidDBSubnetGroupStateFault",
          (instance) => instance.subnetGroup
        );
      case "rds delete-db-parameter-group":
        return this.deleteGroup(
          region,
          flag(args, "--db-parameter-group-name"),
          this.parameterGroups,
          "DeleteDBParameterGroup",
          "DBParameterGroupNotFound",
          "InvalidDBParameterGroupState",
          (instance) => instance.parameterGroup
        );
      case "rds describe-db-snapshots":
        return this.describeSnapshots(region, args);
      case "rds delete-db-snapshot":
        return this.deleteSnapshot(
          region,
          flag(args, "--db-snapshot-identifier")
        );
    }
    return null;
  }

  private arn(region: string, type: string, name: string): string {
    return `arn:aws:rds:${region}:${this.accountId}:${type}:${name}`;
  }

  // Every resource in `region`, or only the one named `name`.
  private inRegion<T extends { region: string }>(
    map: Map<string, T>,
    region: string,
    name = ""
  ): T[] {
    return [...map.entries()]
      .filter(
        ([mapKey, item]) =>
          item.region === region && (!name || mapKey === key(region, name))
      )
      .map(([, item]) => item);
  }

  // The NotFound fault for a describe filtered to a name that doesn't exist.
  private named<T>(
    map: Map<string, T>,
    region: string,
    name: string,
    operation: string,
    notFound: string
  ): AwsCommandResult | null {
    if (!name || map.has(key(region, name))) return null;
    return serviceError(notFound, operation, `${name} not found.`);
  }

  private instanceView(instance: FakeDbInstance) {
    return {
      DBInstanceIdentifier: instance.id,
      DBInstanceArn: this.arn(instance.region, "db", instance.id),
      DBInstanceStatus: instance.status,
      Engine: instance.engine,
      ...(instance.cluster ? { DBClusterIdentifier: instance.cluster } : {}),
      InstanceCreateTime: instance.createTime,
      DBSubnetGroup: {
        DBSubnetGroupName: instance.subnetGroup,
        VpcId: instance.vpcId
      },
      DBParameterGroups: [
        {
          DBParameterGroupName: instance.parameterGroup,
          ParameterApplyStatus: "in-sync"
        }
      ],
      CopyTagsToSnapshot: instance.copyTagsToSnapshot,
      ...(instance.status === "creating" ?
        {}
      : {
          Endpoint: {
            Address: `${instance.id}.abc123.${instance.region}.rds.amazonaws.com`,
            Port: 3306,
            HostedZoneId: "Z2XHWR1WZ565X2"
          }
        }),
      TagList: instance.tags.map((tag) => ({ ...tag }))
    };
  }

  /** Finish every delete and snapshot, as RDS has a day later. */
  settle(): void {
    for (const instance of this.instances.values()) instance.deletingReads = 0;
    for (const cluster of this.clusters.values()) cluster.deletingReads = 0;
    for (const snapshot of this.clusterSnapshots.values()) {
      snapshot.creatingReads = 0;
      snapshot.deletingReads = 0;
    }
    for (const snapshot of this.snapshots.values()) {
      snapshot.creatingReads = 0;
      snapshot.deletingReads = 0;
    }
    this.advance();
  }

  // Each read moves a `deleting` instance one step closer to gone, as RDS
  // finishes the delete while the caller polls.
  private advance(): void {
    for (const [id, instance] of this.instances) {
      if (instance.status !== "deleting") continue;
      if (instance.deletingReads <= 0) this.instances.delete(id);
      else instance.deletingReads -= 1;
    }
    for (const [id, cluster] of this.clusters) {
      if (cluster.status !== "deleting") continue;
      if (cluster.deletingReads <= 0) this.clusters.delete(id);
      else cluster.deletingReads -= 1;
    }
    for (const snapshots of [this.snapshots, this.clusterSnapshots])
      advanceSnapshots(snapshots);
  }

  private describeInstances(
    region: string,
    id: string,
    engines: Set<string> | null
  ): AwsCommandResult {
    this.advance();
    if (id) {
      const instance = this.instances.get(key(region, id));
      if (!instance) {
        return serviceError(
          "DBInstanceNotFound",
          "DescribeDBInstances",
          `DBInstance ${id} not found.`
        );
      }
      return ok({ DBInstances: [this.instanceView(instance)] });
    }
    return ok({
      DBInstances: this.inRegion(this.instances, region)
        .filter((instance) => !engines || engines.has(instance.engine))
        .map((instance) => this.instanceView(instance))
    });
  }

  private deleteInstance(
    region: string,
    args: readonly string[]
  ): AwsCommandResult {
    const id = flag(args, "--db-instance-identifier");
    const skip = args.includes("--skip-final-snapshot");
    const finalSnapshot = flag(args, "--final-db-snapshot-identifier");
    if (skip && finalSnapshot) {
      return serviceError(
        "InvalidParameterCombination",
        "DeleteDBInstance",
        "Cannot specify both SkipFinalSnapshot and FinalDBSnapshotIdentifier."
      );
    }
    if (!skip && !finalSnapshot) {
      return serviceError(
        "InvalidParameterCombination",
        "DeleteDBInstance",
        "FinalDBSnapshotIdentifier is required unless SkipFinalSnapshot is specified."
      );
    }
    const instance = this.instances.get(key(region, id));
    if (!instance) {
      return serviceError(
        "DBInstanceNotFound",
        "DeleteDBInstance",
        `DBInstance ${id} not found.`
      );
    }
    if (instance.status === "deleting") {
      return serviceError(
        "InvalidDBInstanceState",
        "DeleteDBInstance",
        `Instance ${id} is already being deleted.`
      );
    }
    if (
      ["failed", "incompatible-restore", "incompatible-network"].includes(
        instance.status
      ) &&
      !skip
    ) {
      return serviceError(
        "InvalidDBInstanceState",
        "DeleteDBInstance",
        `Instance ${id} is ${instance.status}; only SkipFinalSnapshot can delete it.`
      );
    }
    if (finalSnapshot) {
      if (this.snapshots.has(key(region, finalSnapshot))) {
        return serviceError(
          "DBSnapshotAlreadyExists",
          "DeleteDBInstance",
          `Cannot create the snapshot because a snapshot with the identifier ${finalSnapshot} already exists.`
        );
      }
      this.addSnapshot({
        id: finalSnapshot,
        region,
        instanceId: instance.id,
        vpcId: instance.vpcId,
        status: "creating",
        tags: instance.copyTagsToSnapshot ? instance.tags : [],
        tagReads: instance.copyTagsToSnapshot ? this.copiedTagReads : 0
      });
    }
    instance.status = "deleting";
    instance.deletingReads = this.deletingReads;
    return ok({ DBInstance: this.instanceView(instance) });
  }

  private listTags(region: string, arn: string): AwsCommandResult {
    const match =
      /^arn:aws:rds:([^:]+):\d{12}:(db|subgrp|pg|snapshot|cluster|cluster-snapshot):(.+)$/.exec(
        arn
      );
    const maps: Record<string, Map<string, { tags: RdsTag[] }>> = {
      subgrp: this.subnetGroups,
      pg: this.parameterGroups,
      db: this.instances,
      snapshot: this.snapshots,
      cluster: this.clusters,
      "cluster-snapshot": this.clusterSnapshots
    };
    const tags =
      match?.[1] === region ?
        maps[match[2] ?? ""]?.get(key(region, match[3] ?? ""))?.tags
      : undefined;
    if (!tags) {
      return serviceError(
        "DBInstanceNotFound",
        "ListTagsForResource",
        `Resource ${arn} not found.`
      );
    }
    return ok({ TagList: tags.map((tag) => ({ ...tag })) });
  }

  private deleteGroup<T>(
    region: string,
    name: string,
    groups: Map<string, T>,
    operation: string,
    notFound: string,
    inUse: string,
    usedBy: (instance: FakeDbInstance) => string
  ): AwsCommandResult {
    if (!groups.has(key(region, name))) {
      return serviceError(notFound, operation, `Group ${name} not found.`);
    }
    const user =
      this.inRegion(this.instances, region).find(
        (instance) => usedBy(instance).toLowerCase() === name.toLowerCase()
      ) ??
      (operation === "DeleteDBSubnetGroup" ?
        this.inRegion(this.clusters, region).find(
          (cluster) => cluster.subnetGroup.toLowerCase() === name.toLowerCase()
        )
      : undefined);
    if (user) {
      return serviceError(
        inUse,
        operation,
        `Group ${name} is in use by ${user.id}.`
      );
    }
    groups.delete(key(region, name));
    return { code: 0, stdout: "", stderr: "" };
  }

  private describeSnapshots(
    region: string,
    args: readonly string[]
  ): AwsCommandResult {
    this.advance();
    const type = flag(args, "--snapshot-type");
    const id = flag(args, "--db-snapshot-identifier");
    const missing = this.named(
      this.snapshots,
      region,
      id,
      "DescribeDBSnapshots",
      "DBSnapshotNotFound"
    );
    if (missing) return missing;
    const listed = this.inRegion(this.snapshots, region, id)
      // Every snapshot here is manual, as a final snapshot is.
      .filter(() => type === "" || type === "manual");
    const lagging = new Set(listed.filter((snapshot) => snapshot.tagReads > 0));
    for (const snapshot of lagging) snapshot.tagReads -= 1;
    return ok({
      DBSnapshots: listed.map((snapshot) => ({
        DBSnapshotIdentifier: snapshot.id,
        DBSnapshotArn: this.arn(snapshot.region, "snapshot", snapshot.id),
        DBInstanceIdentifier: snapshot.instanceId,
        SnapshotType: "manual",
        Status: snapshot.status,
        VpcId: snapshot.vpcId,
        SnapshotCreateTime: snapshot.createTime,
        TagList:
          lagging.has(snapshot) ? [] : snapshot.tags.map((tag) => ({ ...tag }))
      }))
    });
  }

  private deleteSnapshot(region: string, id: string): AwsCommandResult {
    const snapshot = this.snapshots.get(key(region, id));
    if (!snapshot) {
      return serviceError(
        "DBSnapshotNotFound",
        "DeleteDBSnapshot",
        `DBSnapshot ${id} not found.`
      );
    }
    if (snapshot.status !== "available") {
      return serviceError(
        "InvalidDBSnapshotState",
        "DeleteDBSnapshot",
        `Snapshot ${id} is ${snapshot.status}, not available.`
      );
    }
    snapshot.status = "deleting";
    snapshot.deletingReads = this.deletingReads;
    return ok({ DBSnapshot: { DBSnapshotIdentifier: id, Status: "deleted" } });
  }

  private clusterView(cluster: FakeDbCluster) {
    return {
      DBClusterIdentifier: cluster.id,
      DBClusterArn: this.arn(cluster.region, "cluster", cluster.id),
      Status: cluster.status,
      Engine: "docdb",
      DBSubnetGroup: cluster.subnetGroup,
      DBClusterMembers: this.inRegion(this.instances, cluster.region)
        .filter((instance) => instance.cluster === cluster.id)
        .map((instance) => ({ DBInstanceIdentifier: instance.id })),
      CopyTagsToSnapshot: cluster.copyTagsToSnapshot,
      TagList: cluster.tags.map((tag) => ({ ...tag }))
    };
  }

  private describeClusters(
    region: string,
    args: readonly string[]
  ): AwsCommandResult {
    this.advance();
    const id = flag(args, "--db-cluster-identifier");
    const missing = this.named(
      this.clusters,
      region,
      id,
      "DescribeDBClusters",
      "DBClusterNotFoundFault"
    );
    if (missing) return missing;
    const engines = engineFilter(args);
    return ok({
      DBClusters: this.inRegion(this.clusters, region, id)
        .filter(() => !engines || engines.has("docdb"))
        .map((cluster) => this.clusterView(cluster))
    });
  }

  private describeClusterSnapshots(
    region: string,
    args: readonly string[]
  ): AwsCommandResult {
    this.advance();
    const id = flag(args, "--db-cluster-snapshot-identifier");
    const missing = this.named(
      this.clusterSnapshots,
      region,
      id,
      "DescribeDBClusterSnapshots",
      "DBClusterSnapshotNotFoundFault"
    );
    if (missing) return missing;
    const type = flag(args, "--snapshot-type");
    const engines = engineFilter(args);
    const listed = this.inRegion(this.clusterSnapshots, region, id).filter(
      () =>
        (type === "" || type === "manual") && (!engines || engines.has("docdb"))
    );
    const lagging = new Set(listed.filter((snapshot) => snapshot.tagReads > 0));
    for (const snapshot of lagging) snapshot.tagReads -= 1;
    return ok({
      DBClusterSnapshots: listed.map((snapshot) => ({
        DBClusterSnapshotIdentifier: snapshot.id,
        DBClusterSnapshotArn: this.arn(
          snapshot.region,
          "cluster-snapshot",
          snapshot.id
        ),
        DBClusterIdentifier: snapshot.clusterId,
        SnapshotType: "manual",
        Status: snapshot.status,
        Engine: "docdb",
        VpcId: snapshot.vpcId,
        SnapshotCreateTime: snapshot.createTime,
        TagList:
          lagging.has(snapshot) ? [] : snapshot.tags.map((tag) => ({ ...tag }))
      }))
    });
  }

  private deleteDocDbInstance(
    region: string,
    args: readonly string[]
  ): AwsCommandResult {
    if (
      args.includes("--skip-final-snapshot") ||
      args.includes("--final-db-snapshot-identifier")
    )
      throw new Error(
        "fake aws: aws docdb delete-db-instance takes no final-snapshot flag."
      );
    const id = flag(args, "--db-instance-identifier");
    const instance = this.instances.get(key(region, id));
    if (!instance || instance.engine !== "docdb")
      return serviceError(
        "DBInstanceNotFound",
        "DeleteDBInstance",
        `DBInstance ${id} not found.`
      );
    if (instance.status === "deleting")
      return serviceError(
        "InvalidDBInstanceState",
        "DeleteDBInstance",
        `Instance ${id} is already being deleted.`
      );
    instance.status = "deleting";
    instance.deletingReads = this.deletingReads;
    return ok({ DBInstance: this.instanceView(instance) });
  }

  private deleteCluster(
    region: string,
    args: readonly string[]
  ): AwsCommandResult {
    const id = flag(args, "--db-cluster-identifier");
    const skip = args.includes("--skip-final-snapshot");
    const finalSnapshot = flag(args, "--final-db-snapshot-identifier");
    if (skip === Boolean(finalSnapshot))
      return serviceError(
        "InvalidParameterCombination",
        "DeleteDBCluster",
        skip ?
          "Cannot specify both SkipFinalSnapshot and FinalDBSnapshotIdentifier."
        : "FinalDBSnapshotIdentifier is required unless SkipFinalSnapshot is specified."
      );
    const cluster = this.clusters.get(key(region, id));
    if (!cluster)
      return serviceError(
        "DBClusterNotFoundFault",
        "DeleteDBCluster",
        `DBCluster ${id} not found.`
      );
    const member = this.inRegion(this.instances, region).find(
      (instance) => instance.cluster === cluster.id
    );
    if (cluster.deletionProtection)
      return serviceError(
        "InvalidParameterCombination",
        "DeleteDBCluster",
        "Cannot delete protected Cluster, please disable deletion protection and try again."
      );
    // DocumentDB deletes only an available cluster without instances.
    if (cluster.status !== "available" || member)
      return serviceError(
        "InvalidDBClusterStateFault",
        "DeleteDBCluster",
        member ?
          `Cluster ${id} still has instance ${member.id}.`
        : `Cluster ${id} is ${cluster.status}.`
      );
    if (finalSnapshot && this.clusterSnapshots.has(key(region, finalSnapshot)))
      return serviceError(
        "DBClusterSnapshotAlreadyExistsFault",
        "DeleteDBCluster",
        `Cannot create the snapshot because a snapshot with the identifier ${finalSnapshot} already exists.`
      );
    if (finalSnapshot) {
      const subnetGroup = this.subnetGroups.get(
        key(region, cluster.subnetGroup)
      );
      this.addClusterSnapshot({
        id: finalSnapshot,
        region,
        clusterId: cluster.id,
        vpcId: subnetGroup?.vpcId ?? "",
        status: "creating",
        tags: cluster.copyTagsToSnapshot ? cluster.tags : [],
        tagReads: cluster.copyTagsToSnapshot ? this.copiedTagReads : 0
      });
    }
    cluster.status = "deleting";
    cluster.deletingReads = this.deletingReads;
    return ok({ DBCluster: this.clusterView(cluster) });
  }

  private deleteClusterSnapshot(region: string, id: string): AwsCommandResult {
    const snapshot = this.clusterSnapshots.get(key(region, id));
    if (!snapshot)
      return serviceError(
        "DBClusterSnapshotNotFoundFault",
        "DeleteDBClusterSnapshot",
        `DBClusterSnapshot ${id} not found.`
      );
    if (snapshot.status !== "available")
      return serviceError(
        "InvalidDBClusterSnapshotStateFault",
        "DeleteDBClusterSnapshot",
        `Snapshot ${id} is ${snapshot.status}, not available.`
      );
    snapshot.status = "deleting";
    snapshot.deletingReads = this.deletingReads;
    return ok({
      DBClusterSnapshot: { DBClusterSnapshotIdentifier: id, Status: "deleting" }
    });
  }
}
