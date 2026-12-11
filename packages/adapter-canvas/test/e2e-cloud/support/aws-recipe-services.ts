import type { AwsCommandResult } from "../../../src/server/services/aws-cli-session.js";
import {
  asRecord,
  awsDetail,
  awsError,
  ENVIRONMENT_TAG,
  parseAwsJson,
  RADIUS_CREATION_TAG,
  readAws,
  readAwsIfFound,
  readTags,
  recipeEnvironment,
  requireList,
  succeeded,
  tagMapList,
  text,
  type AwsRunPorts,
  startAll,
  startDelete,
  type PendingDelete,
  type StartedDeletes,
  type SweepReport
} from "./aws-cleanup-primitives.js";
import { RECIPE_PREFIX } from "./aws-recipe-names.js";

// The AWS resources the aws-eks recipes create besides RDS: MongoDB on
// DocumentDB, Redis on ElastiCache Serverless, search on OpenSearch, RabbitMQ
// on Amazon MQ, and object storage on S3. Bedrock models create nothing.
//
// A resource is the suite's only when all of these hold, as for RDS:
//
//   - it is named the way its recipe names it: `<prefix>-<uniqueString>`;
//   - its ARN is in the account and one of the two test regions;
//   - its `radapp.io/environment` tag names an AWS test environment, and it
//     doesn't carry Radius's own cleanup tag;
//   - it is tied to a test cluster: in a cluster's VPC (DocumentDB,
//     OpenSearch), or using a cluster's security group, which the recipe
//     attaches (ElastiCache, Amazon MQ). An S3 bucket is in no VPC, so its
//     name must carry the account and the region, the way the recipe names
//     it, and every S3 call names the account as the bucket's owner.
//
// DocumentDB uses the RDS API: its resources are read with `aws rds`, which
// returns their tags, and deleted with `aws docdb`, whose deletes take only
// what DocumentDB accepts.

export const DOCDB_PREFIX = RECIPE_PREFIX.mongo;
export const CACHE_PREFIX = RECIPE_PREFIX.redis;
export const DOMAIN_PREFIX = RECIPE_PREFIX.search;
export const BROKER_PREFIX = RECIPE_PREFIX.rabbitmq;
export const BUCKET_PREFIX = RECIPE_PREFIX.objectstorage;
// Radius's DocumentDB handler names a final cluster snapshot
// `<cluster>-final-<UTC time>`, keeping its first 32 characters and a hash
// when the name would be longer than 63.
const DOCDB_FINAL_SNAPSHOT_PATTERN = new RegExp(
  `^${DOCDB_PREFIX}[a-z0-9-]+-final-\\d{8}-\\d{6}$`
);
// How many domains one DescribeDomains call takes.
const DESCRIBE_DOMAINS_BATCH = 5;
// How many keys one DeleteObjects call takes.
const DELETE_OBJECTS_BATCH = 1000;
// The most bytes of keys one DeleteObjects call carries, well under the
// 128 KiB Linux allows one command-line argument.
const DELETE_OBJECTS_BYTES = 100_000;

export interface AwsRecipeScope {
  readonly region: string;
  readonly vpcIds: ReadonlySet<string>;
  readonly prefix: string;
  readonly accountId: string;
  // The clusters' security groups in the region, which the recipes attach.
  readonly securityGroupIds: ReadonlySet<string>;
}

export interface RecipeServiceResource {
  readonly id: string;
  readonly status: string;
  readonly environment: string;
}

export interface RecipeBroker extends RecipeServiceResource {
  readonly brokerId: string;
}

export interface RecipeServiceFootprint {
  readonly docdbInstances: RecipeServiceResource[];
  readonly docdbClusters: RecipeServiceResource[];
  readonly docdbSubnetGroups: RecipeServiceResource[];
  readonly docdbSnapshots: RecipeServiceResource[];
  readonly untaggedDocdbSnapshots: string[];
  readonly caches: RecipeServiceResource[];
  readonly domains: RecipeServiceResource[];
  readonly brokers: RecipeBroker[];
  readonly buckets: RecipeServiceResource[];
  // Resources a recipe named that AWS lists but whose ownership it didn't
  // answer for, as labels. Never deleted; always reported.
  readonly unresolved: string[];
  // Of those, the caches ElastiCache is already deleting, which the sweep
  // only waits on.
  readonly deletingCaches: string[];
}

/** A final snapshot the sweep deletes once whatever it was taken of is gone. */
export interface FinalSnapshotTarget {
  // Such as `RDS DB snapshot rds-snapshot-x in us-east-2`.
  readonly label: string;
  readonly status: string;
  readonly environment: string;
  // Its status, or "gone" once it isn't listed.
  readStatus(): Promise<string>;
  delete(): Promise<AwsCommandResult>;
  readonly notFound: string;
  readonly invalidState: string;
  gone(): Promise<boolean>;
}

// The region and account of an ARN of `service`, or null for another.
function arnPlace(
  arn: unknown,
  service: string
): { region: string; account: string } | null {
  const match = new RegExp(`^arn:aws:${service}:([a-z0-9-]+):(\\d{12}):`).exec(
    text(arn)
  );
  return match ? { region: match[1] ?? "", account: match[2] ?? "" } : null;
}

function inScope(arn: unknown, service: string, scope: AwsRecipeScope) {
  const place = arnPlace(arn, service);
  return place?.region === scope.region && place.account === scope.accountId;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.map(text) : [];
}

function usesClusterGroup(value: unknown, scope: AwsRecipeScope): boolean {
  return strings(value).some((id) => scope.securityGroupIds.has(id));
}

// --- DocumentDB -------------------------------------------------------------

/**
 * DocumentDB instances the MongoDB recipe made, from `aws rds
 * describe-db-instances --filters Name=engine,Values=docdb`.
 */
export function selectDocDbInstances(
  payload: unknown,
  scope: AwsRecipeScope
): RecipeServiceResource[] {
  return requireList(payload, "DBInstances", "aws rds describe-db-instances")
    .map(asRecord)
    .flatMap((item) => {
      const id = text(item?.DBInstanceIdentifier);
      const environment = recipeEnvironment(item?.TagList, scope.prefix);
      return (
          text(item?.Engine) === "docdb" &&
            id.startsWith(DOCDB_PREFIX) &&
            inScope(item?.DBInstanceArn, "rds", scope) &&
            scope.vpcIds.has(text(asRecord(item?.DBSubnetGroup)?.VpcId)) &&
            environment
        ) ?
          [{ id, status: text(item?.DBInstanceStatus), environment }]
        : [];
    });
}

/**
 * DocumentDB clusters the MongoDB recipe made, from `aws rds
 * describe-db-clusters --filters Name=engine,Values=docdb`. A cluster names
 * its subnet group, not its VPC, so `subnetGroupVpcs` places it.
 */
export function selectDocDbClusters(
  payload: unknown,
  scope: AwsRecipeScope,
  subnetGroupVpcs: ReadonlyMap<string, string>
): RecipeServiceResource[] {
  return requireList(payload, "DBClusters", "aws rds describe-db-clusters")
    .map(asRecord)
    .flatMap((item) => {
      const id = text(item?.DBClusterIdentifier);
      const environment = recipeEnvironment(item?.TagList, scope.prefix);
      const vpc = subnetGroupVpcs.get(text(item?.DBSubnetGroup)) ?? "";
      return (
          text(item?.Engine) === "docdb" &&
            id.startsWith(DOCDB_PREFIX) &&
            inScope(item?.DBClusterArn, "rds", scope) &&
            scope.vpcIds.has(vpc) &&
            environment
        ) ?
          [{ id, status: text(item?.Status), environment }]
        : [];
    });
}

/**
 * Final cluster snapshots Radius took when it deleted a recipe's cluster, in
 * a cluster's VPC. As for RDS, one with no environment tag can't be tied to
 * the suite, so it is only reported.
 */
export function selectDocDbClusterSnapshots(
  payload: unknown,
  scope: AwsRecipeScope
): { tagged: RecipeServiceResource[]; untagged: string[] } {
  const tagged: RecipeServiceResource[] = [];
  const untagged: string[] = [];
  for (const item of requireList(
    payload,
    "DBClusterSnapshots",
    "aws rds describe-db-cluster-snapshots"
  ).map(asRecord)) {
    const id = text(item?.DBClusterSnapshotIdentifier);
    if (
      !DOCDB_FINAL_SNAPSHOT_PATTERN.test(id) ||
      text(item?.SnapshotType) !== "manual" ||
      !inScope(item?.DBClusterSnapshotArn, "rds", scope) ||
      !scope.vpcIds.has(text(item?.VpcId))
    )
      continue;
    const tags = readTags(item?.TagList);
    if (!tags.has(ENVIRONMENT_TAG) && !tags.has(RADIUS_CREATION_TAG)) {
      untagged.push(id);
      continue;
    }
    const environment = recipeEnvironment(item?.TagList, scope.prefix);
    if (environment)
      tagged.push({ id, status: text(item?.Status), environment });
  }
  return { tagged, untagged };
}

function inRegion(scope: AwsRecipeScope, ...rest: string[]): string[] {
  return ["--region", scope.region, ...rest];
}

const DOCDB_ENGINE = ["--filters", "Name=engine,Values=docdb"];
// DocumentDB isn't offered in every Region. There, RDS refuses the docdb
// engine filter with exactly this error, which means the Region has none.
const DOCDB_NOT_OFFERED =
  /\(InvalidParameterValue\) when calling the DescribeDB(?:Instances|Clusters|ClusterSnapshots) operation: Unrecognized engine name: docdb$/m;

// A DocumentDB list read: `field` empty in a Region without DocumentDB. Any
// other failure, including another InvalidParameterValue, throws.
async function readDocDbList(
  ports: AwsRunPorts,
  scope: AwsRecipeScope,
  verb: string,
  field: string,
  ...rest: string[]
): Promise<unknown> {
  const args = ["rds", verb, ...inRegion(scope, ...rest, ...DOCDB_ENGINE)];
  const result = await ports.runAws([...args, "--output", "json"]);
  if (!succeeded(result) && DOCDB_NOT_OFFERED.test(result.stderr))
    return { [field]: [] };
  return parseAwsJson(result, args);
}

async function readDocDb(
  ports: AwsRunPorts,
  scope: AwsRecipeScope
): Promise<
  Pick<
    RecipeServiceFootprint,
    | "docdbInstances"
    | "docdbClusters"
    | "docdbSubnetGroups"
    | "docdbSnapshots"
    | "untaggedDocdbSnapshots"
  >
> {
  const instances = selectDocDbInstances(
    await readDocDbList(ports, scope, "describe-db-instances", "DBInstances"),
    scope
  );
  const groupsPayload = requireList(
    await readAws(ports, [
      "rds",
      "describe-db-subnet-groups",
      ...inRegion(scope)
    ]),
    "DBSubnetGroups",
    "aws rds describe-db-subnet-groups"
  ).map(asRecord);
  const subnetGroupVpcs = new Map(
    groupsPayload.map((item) => [
      text(item?.DBSubnetGroupName),
      text(item?.VpcId)
    ])
  );
  const clustersPayload = await readDocDbList(
    ports,
    scope,
    "describe-db-clusters",
    "DBClusters"
  );
  const clusters = selectDocDbClusters(clustersPayload, scope, subnetGroupVpcs);
  // A group a cluster outside the sweep's scope uses is not the suite's.
  const ours = new Set(clusters.map((item) => item.id));
  const usedElsewhere = new Set(
    requireList(clustersPayload, "DBClusters", "aws rds describe-db-clusters")
      .map(asRecord)
      .filter((item) => !ours.has(text(item?.DBClusterIdentifier)))
      .map((item) => text(item?.DBSubnetGroup))
  );
  const docdbSubnetGroups: RecipeServiceResource[] = [];
  for (const item of groupsPayload) {
    const name = text(item?.DBSubnetGroupName);
    if (
      !name.startsWith(DOCDB_PREFIX) ||
      usedElsewhere.has(name) ||
      !inScope(item?.DBSubnetGroupArn, "rds", scope) ||
      !scope.vpcIds.has(text(item?.VpcId))
    )
      continue;
    // DescribeDBSubnetGroups leaves out tags. As for RDS's own groups, a
    // tag read that fails stops the sweep.
    const tags = await readAws(ports, [
      "rds",
      "list-tags-for-resource",
      ...inRegion(scope, "--resource-name", text(item?.DBSubnetGroupArn))
    ]);
    const environment = recipeEnvironment(
      asRecord(tags)?.TagList,
      scope.prefix
    );
    if (environment)
      docdbSubnetGroups.push({ id: name, status: "", environment });
  }
  const snapshots = await readDocDbSnapshots(ports, scope);
  return {
    docdbInstances: instances,
    docdbClusters: clusters,
    docdbSubnetGroups,
    docdbSnapshots: snapshots.tagged,
    untaggedDocdbSnapshots: snapshots.untagged
  };
}

async function readDocDbSnapshots(ports: AwsRunPorts, scope: AwsRecipeScope) {
  return selectDocDbClusterSnapshots(
    await readDocDbList(
      ports,
      scope,
      "describe-db-cluster-snapshots",
      "DBClusterSnapshots",
      "--snapshot-type",
      "manual"
    ),
    scope
  );
}

// Whether RDS no longer has one named DocumentDB resource: a describe
// filtered to the name answers `notFound`. Any other failure throws.
async function rdsGone(
  ports: AwsRunPorts,
  scope: AwsRecipeScope,
  verb: string,
  nameFlag: string,
  name: string,
  notFound: string
): Promise<boolean> {
  const listed = await readAwsIfFound(
    ports,
    ["rds", verb, ...inRegion(scope, nameFlag, name)],
    notFound
  );
  return listed === undefined;
}

// The status a describe filtered to one name reports, or "gone".
async function rdsStatus(
  ports: AwsRunPorts,
  scope: AwsRecipeScope,
  describe: {
    verb: string;
    nameFlag: string;
    notFound: string;
    list: string;
    status: string;
  },
  name: string
): Promise<string> {
  const listed = await readAwsIfFound(
    ports,
    ["rds", describe.verb, ...inRegion(scope, describe.nameFlag, name)],
    describe.notFound
  );
  if (listed === undefined) return "gone";
  const items = asRecord(listed)?.[describe.list];
  return text(
    asRecord(Array.isArray(items) ? items[0] : null)?.[describe.status]
  );
}

const DOCDB_INSTANCE = {
  verb: "describe-db-instances",
  nameFlag: "--db-instance-identifier",
  notFound: "DBInstanceNotFound",
  list: "DBInstances",
  status: "DBInstanceStatus"
};
const DOCDB_CLUSTER = {
  verb: "describe-db-clusters",
  nameFlag: "--db-cluster-identifier",
  notFound: "DBClusterNotFoundFault",
  list: "DBClusters",
  status: "Status"
};

// --- ElastiCache Serverless --------------------------------------------------

export interface CacheCandidate {
  readonly name: string;
  readonly arn: string;
  readonly status: string;
}

/**
 * Serverless caches the Redis recipe made, from `aws elasticache
 * describe-serverless-caches`, which leaves out tags.
 */
export function selectCacheCandidates(
  payload: unknown,
  scope: AwsRecipeScope
): CacheCandidate[] {
  return requireList(
    payload,
    "ServerlessCaches",
    "aws elasticache describe-serverless-caches"
  )
    .map(asRecord)
    .flatMap((item) => {
      const name = text(item?.ServerlessCacheName);
      return (
          name.startsWith(CACHE_PREFIX) &&
            inScope(item?.ARN, "elasticache", scope) &&
            usesClusterGroup(item?.SecurityGroupIds, scope)
        ) ?
          [{ name, arn: text(item?.ARN), status: text(item?.Status) }]
        : [];
    });
}

// A recipe's resource whose ownership read didn't answer: AWS lists it, but
// says its tags or details are gone, or can't give them in its state. It is
// never deleted, and the checks report it until the two reads agree.
const UNREADABLE = "is listed, but AWS didn't give its tags";

interface Read<T> {
  readonly items: T[];
  readonly unresolved: string[];
  readonly deleting?: string[];
}

async function readCaches(
  ports: AwsRunPorts,
  scope: AwsRecipeScope
): Promise<Read<RecipeServiceResource>> {
  const items: RecipeServiceResource[] = [];
  const unresolved: string[] = [];
  const deleting: string[] = [];
  for (const candidate of selectCacheCandidates(
    await readAws(ports, [
      "elasticache",
      "describe-serverless-caches",
      ...inRegion(scope)
    ]),
    scope
  )) {
    const result = await ports.runAws([
      "elasticache",
      "list-tags-for-resource",
      ...inRegion(scope, "--resource-name", candidate.arn, "--output", "json")
    ]);
    if (
      awsError(result, "ServerlessCacheNotFoundFault") ||
      awsError(result, "InvalidServerlessCacheStateFault")
    ) {
      unresolved.push(
        `ElastiCache serverless cache ${withStatus(candidate.name, candidate.status)} in ${scope.region} ${UNREADABLE}`
      );
      if (candidate.status === "deleting") deleting.push(candidate.name);
      continue;
    }
    if (!succeeded(result))
      throw new Error(
        `aws elasticache list-tags-for-resource: ${awsDetail(result)}`
      );
    const environment = recipeEnvironment(
      asRecord(parseJson(result.stdout, "elasticache"))?.TagList,
      scope.prefix
    );
    if (environment)
      items.push({
        id: candidate.name,
        status: candidate.status,
        environment
      });
  }
  return { items, unresolved, deleting };
}

// --- OpenSearch ------------------------------------------------------------

export interface DomainCandidate {
  readonly name: string;
  readonly arn: string;
  readonly status: string;
}

/** The domains a DescribeDomains answer lists that the Search recipe made. */
export function selectDomainCandidates(
  payload: unknown,
  scope: AwsRecipeScope
): DomainCandidate[] {
  return requireList(
    payload,
    "DomainStatusList",
    "aws opensearch describe-domains"
  )
    .map(asRecord)
    .flatMap((item) => {
      const name = text(item?.DomainName);
      return (
          name.startsWith(DOMAIN_PREFIX) &&
            inScope(item?.ARN, "es", scope) &&
            scope.vpcIds.has(text(asRecord(item?.VPCOptions)?.VPCId))
        ) ?
          [
            {
              name,
              arn: text(item?.ARN),
              // DomainProcessingStatus says what is in progress;
              // Deleted is true once a delete has been accepted.
              status:
                (
                  text(item?.DomainProcessingStatus) === "Deleting" ||
                  item?.Deleted === true
                ) ?
                  "deleting"
                : item?.Processing === true ? "processing"
                : "active"
            }
          ]
        : [];
    });
}

async function readDomains(
  ports: AwsRunPorts,
  scope: AwsRecipeScope
): Promise<Read<RecipeServiceResource>> {
  const names = requireList(
    await readAws(ports, [
      "opensearch",
      "list-domain-names",
      ...inRegion(scope, "--engine-type", "OpenSearch")
    ]),
    "DomainNames",
    "aws opensearch list-domain-names"
  )
    .map((item) => text(asRecord(item)?.DomainName))
    .filter((name) => name.startsWith(DOMAIN_PREFIX));
  const items: RecipeServiceResource[] = [];
  const unresolved: string[] = [];
  for (let start = 0; start < names.length; start += DESCRIBE_DOMAINS_BATCH) {
    const batch = names.slice(start, start + DESCRIBE_DOMAINS_BATCH);
    const described = await readAws(ports, [
      "opensearch",
      "describe-domains",
      ...inRegion(scope, "--domain-names", ...batch)
    ]);
    // DescribeDomains leaves out a name it doesn't have.
    const answered = new Set(
      requireList(
        described,
        "DomainStatusList",
        "aws opensearch describe-domains"
      ).map((item) => text(asRecord(item)?.DomainName))
    );
    for (const name of batch.filter((item) => !answered.has(item)))
      unresolved.push(
        `OpenSearch domain ${name} in ${scope.region} ${UNREADABLE}`
      );
    for (const candidate of selectDomainCandidates(described, scope)) {
      const tags = await readAwsIfFound(
        ports,
        ["opensearch", "list-tags", ...inRegion(scope, "--arn", candidate.arn)],
        "ResourceNotFoundException"
      );
      if (tags === undefined) {
        unresolved.push(
          `OpenSearch domain ${withStatus(candidate.name, candidate.status)} in ${scope.region} ${UNREADABLE}`
        );
        continue;
      }
      const environment = recipeEnvironment(
        asRecord(tags)?.TagList,
        scope.prefix
      );
      if (environment)
        items.push({
          id: candidate.name,
          status: candidate.status,
          environment
        });
    }
  }
  return { items, unresolved };
}

// --- Amazon MQ ---------------------------------------------------------------

export interface BrokerCandidate {
  readonly name: string;
  readonly brokerId: string;
}

/**
 * Brokers named the way the RabbitMQ recipe names them, from `aws mq
 * list-brokers`, which leaves out their security groups and tags.
 */
export function selectBrokerCandidates(
  payload: unknown,
  scope: AwsRecipeScope
): BrokerCandidate[] {
  return requireList(payload, "BrokerSummaries", "aws mq list-brokers")
    .map(asRecord)
    .flatMap((item) => {
      const name = text(item?.BrokerName);
      const brokerId = text(item?.BrokerId);
      return (
          name.startsWith(BROKER_PREFIX) &&
            brokerId &&
            inScope(item?.BrokerArn, "mq", scope)
        ) ?
          [{ name, brokerId }]
        : [];
    });
}

/** A described broker, when it is the suite's: its environment and state. */
export function describedBroker(
  payload: unknown,
  scope: AwsRecipeScope
): { environment: string; status: string } | null {
  const broker = asRecord(payload);
  const environment = recipeEnvironment(tagMapList(broker?.Tags), scope.prefix);
  return environment && usesClusterGroup(broker?.SecurityGroups, scope) ?
      { environment, status: text(broker?.BrokerState) }
    : null;
}

async function readBrokers(
  ports: AwsRunPorts,
  scope: AwsRecipeScope
): Promise<Read<RecipeBroker>> {
  const items: RecipeBroker[] = [];
  const unresolved: string[] = [];
  for (const candidate of selectBrokerCandidates(
    await readAws(ports, ["mq", "list-brokers", ...inRegion(scope)]),
    scope
  )) {
    const described = await readAwsIfFound(
      ports,
      [
        "mq",
        "describe-broker",
        ...inRegion(scope, "--broker-id", candidate.brokerId)
      ],
      "NotFoundException"
    );
    if (described === undefined) {
      unresolved.push(
        `Amazon MQ broker ${candidate.name} in ${scope.region} ${UNREADABLE}`
      );
      continue;
    }
    const broker = describedBroker(described, scope);
    if (broker)
      items.push({
        id: candidate.name,
        brokerId: candidate.brokerId,
        ...broker
      });
  }
  return { items, unresolved };
}

// --- S3 --------------------------------------------------------------------

/**
 * Whether a bucket name is the object storage recipe's in the scope's account
 * and region: `objectstorage-<uniqueString>-<account>-<region>-an`, in the
 * account's regional namespace.
 */
export function recipeBucketName(name: string, scope: AwsRecipeScope): boolean {
  const suffix = `-${scope.accountId}-${scope.region}-an`;
  return (
    name.startsWith(BUCKET_PREFIX) &&
    name.endsWith(suffix) &&
    /^[a-z0-9]{13}$/.test(name.slice(BUCKET_PREFIX.length, -suffix.length))
  );
}

/** Buckets `aws s3api list-buckets` lists that the recipe named. */
export function selectBucketCandidates(
  payload: unknown,
  scope: AwsRecipeScope
): string[] {
  return requireList(payload, "Buckets", "aws s3api list-buckets")
    .map(asRecord)
    .map((item) => ({
      name: text(item?.Name),
      region: text(item?.BucketRegion)
    }))
    .filter(
      (item) =>
        item.region === scope.region && recipeBucketName(item.name, scope)
    )
    .map((item) => item.name);
}

// An answer's JSON, or {} for the nothing the CLI prints for an empty list.
function parseJson(stdout: string, service: string): unknown {
  if (!stdout.trim()) return {};
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(`aws ${service} did not return JSON.`);
  }
}

function listed(value: unknown): Array<Record<string, unknown> | null> {
  return Array.isArray(value) ? value.map(asRecord) : [];
}

// Every S3 call names the region it is sent to and the bucket's owner, so S3
// refuses one aimed at a bucket another account owns.
function s3Args(scope: AwsRecipeScope, bucket: string, ...rest: string[]) {
  return [
    "--region",
    scope.region,
    "--bucket",
    bucket,
    "--expected-bucket-owner",
    scope.accountId,
    ...rest
  ];
}

async function readBuckets(
  ports: AwsRunPorts,
  scope: AwsRecipeScope
): Promise<Read<RecipeServiceResource>> {
  const items: RecipeServiceResource[] = [];
  const unresolved: string[] = [];
  for (const name of selectBucketCandidates(
    await readAws(ports, [
      "s3api",
      "list-buckets",
      ...inRegion(
        scope,
        "--bucket-region",
        scope.region,
        "--prefix",
        BUCKET_PREFIX
      )
    ]),
    scope
  )) {
    const result = await ports.runAws([
      "s3api",
      "get-bucket-tagging",
      ...s3Args(scope, name, "--output", "json")
    ]);
    // A bucket without tags isn't the suite's.
    if (awsError(result, "NoSuchTagSet")) continue;
    if (awsError(result, "NoSuchBucket")) {
      unresolved.push(`S3 bucket ${name} in ${scope.region} ${UNREADABLE}`);
      continue;
    }
    if (!succeeded(result))
      throw new Error(`aws s3api get-bucket-tagging: ${awsDetail(result)}`);
    const environment = recipeEnvironment(
      asRecord(parseJson(result.stdout, "s3api"))?.TagSet,
      scope.prefix
    );
    if (environment) items.push({ id: name, status: "", environment });
  }
  return { items, unresolved };
}

// --- Reading and labels ------------------------------------------------------

/** Every recipe resource besides RDS of an AWS test environment in a region. */
export async function readServiceFootprint(
  ports: AwsRunPorts,
  scope: AwsRecipeScope
): Promise<RecipeServiceFootprint> {
  const caches = await readCaches(ports, scope);
  const domains = await readDomains(ports, scope);
  const brokers = await readBrokers(ports, scope);
  const buckets = await readBuckets(ports, scope);
  return {
    ...(await readDocDb(ports, scope)),
    caches: caches.items,
    domains: domains.items,
    brokers: brokers.items,
    buckets: buckets.items,
    unresolved: [
      ...caches.unresolved,
      ...domains.unresolved,
      ...brokers.unresolved,
      ...buckets.unresolved
    ],
    deletingCaches: caches.deleting ?? []
  };
}

function withStatus(id: string, status: string): string {
  return status ? `${id} (${status})` : id;
}

export function serviceLabels(
  region: string,
  footprint: RecipeServiceFootprint
): Array<{ environment: string; label: string }> {
  const label =
    (noun: string) =>
    (item: RecipeServiceResource): { environment: string; label: string } => ({
      environment: item.environment,
      label: `${noun} ${withStatus(item.id, item.status)} in ${region}`
    });
  return [
    ...footprint.docdbInstances.map(label("DocumentDB instance")),
    ...footprint.docdbClusters.map(label("DocumentDB cluster")),
    ...footprint.docdbSubnetGroups.map(label("DocumentDB subnet group")),
    ...footprint.docdbSnapshots.map(label("DocumentDB cluster snapshot")),
    ...footprint.caches.map(label("ElastiCache serverless cache")),
    ...footprint.domains.map(label("OpenSearch domain")),
    ...footprint.brokers.map(label("Amazon MQ broker")),
    ...footprint.buckets.map(label("S3 bucket"))
  ];
}

// --- Deleting ----------------------------------------------------------------

/**
 * Start deleting the resources nothing else depends on: DocumentDB
 * instances, serverless caches, domains, brokers, and buckets, each emptied
 * first of what `buckets` listed. Answers what AWS accepted.
 */
export async function startServiceOwnerDeletes(
  ports: AwsRunPorts,
  scope: AwsRecipeScope,
  footprint: RecipeServiceFootprint,
  buckets: ReadonlyMap<string, BucketContents | null>,
  sweepable: (environment: string) => boolean,
  report: SweepReport
): Promise<StartedDeletes> {
  const region = scope.region;
  const ours = <T extends RecipeServiceResource>(items: readonly T[]) =>
    items.filter((item) => sweepable(item.environment));
  return startAll([
    ...ours(footprint.docdbInstances).map(
      (item) => () =>
        startDelete(
          {
            label: `DocumentDB instance ${item.id} in ${region}`,
            deleting: item.status === "deleting",
            send: () =>
              ports.runAws([
                "docdb",
                "delete-db-instance",
                ...inRegion(scope, "--db-instance-identifier", item.id)
              ]),
            notFound: "DBInstanceNotFound",
            invalidState: "InvalidDBInstanceState",
            readStatus: () => rdsStatus(ports, scope, DOCDB_INSTANCE, item.id),
            deletingStatus: "deleting",
            gone: async () =>
              (await rdsStatus(ports, scope, DOCDB_INSTANCE, item.id)) ===
              "gone"
          },
          report
        )
    ),
    // No delete is sent, so ownership needn't be proven.
    ...footprint.deletingCaches.map(
      (name) => async (): Promise<PendingDelete> => ({
        label: `ElastiCache serverless cache ${name} in ${region}`,
        gone: async () => (await cacheStatus(ports, scope, name)) === "gone"
      })
    ),
    ...ours(footprint.caches).map(
      (item) => () =>
        startDelete(
          {
            label: `ElastiCache serverless cache ${item.id} in ${region}`,
            deleting: item.status === "deleting",
            send: () =>
              ports.runAws([
                "elasticache",
                "delete-serverless-cache",
                ...inRegion(scope, "--serverless-cache-name", item.id)
              ]),
            notFound: "ServerlessCacheNotFoundFault",
            invalidState: "InvalidServerlessCacheStateFault",
            readStatus: () => cacheStatus(ports, scope, item.id),
            deletingStatus: "deleting",
            gone: async () =>
              (await cacheStatus(ports, scope, item.id)) === "gone"
          },
          report
        )
    ),
    ...ours(footprint.domains).map(
      (item) => () =>
        startDelete(
          {
            label: `OpenSearch domain ${item.id} in ${region}`,
            deleting: item.status === "deleting",
            send: () =>
              ports.runAws([
                "opensearch",
                "delete-domain",
                ...inRegion(scope, "--domain-name", item.id)
              ]),
            notFound: "ResourceNotFoundException",
            gone: async () =>
              (await readAwsIfFound(
                ports,
                [
                  "opensearch",
                  "describe-domain",
                  ...inRegion(scope, "--domain-name", item.id)
                ],
                "ResourceNotFoundException"
              )) === undefined
          },
          report
        )
    ),
    ...ours(footprint.brokers).map(
      (item) => () =>
        startDelete(
          {
            label: `Amazon MQ broker ${item.id} in ${region}`,
            deleting: item.status === "DELETION_IN_PROGRESS",
            send: () =>
              ports.runAws([
                "mq",
                "delete-broker",
                ...inRegion(scope, "--broker-id", item.brokerId)
              ]),
            notFound: "NotFoundException",
            gone: async () =>
              (await readAwsIfFound(
                ports,
                [
                  "mq",
                  "describe-broker",
                  ...inRegion(scope, "--broker-id", item.brokerId)
                ],
                "NotFoundException"
              )) === undefined
          },
          report
        )
    ),
    ...ours(footprint.buckets).map(
      (item) => () =>
        startBucketDelete(
          ports,
          scope,
          item.id,
          buckets.get(item.id) ?? null,
          report
        )
    )
  ]);
}

async function cacheStatus(
  ports: AwsRunPorts,
  scope: AwsRecipeScope,
  name: string
): Promise<string> {
  const listed = await readAwsIfFound(
    ports,
    [
      "elasticache",
      "describe-serverless-caches",
      ...inRegion(scope, "--serverless-cache-name", name)
    ],
    "ServerlessCacheNotFoundFault"
  );
  if (listed === undefined) return "gone";
  const caches = asRecord(listed)?.ServerlessCaches;
  return text(asRecord(Array.isArray(caches) ? caches[0] : null)?.Status);
}

async function bucketGone(
  ports: AwsRunPorts,
  scope: AwsRecipeScope,
  bucket: string
): Promise<boolean> {
  const result = await ports.runAws([
    "s3api",
    "head-bucket",
    ...s3Args(scope, bucket)
  ]);
  if (awsError(result, "404") || awsError(result, "NoSuchBucket")) return true;
  if (!succeeded(result))
    throw new Error(`aws s3api head-bucket: ${awsDetail(result)}`);
  return false;
}

export interface BucketContents {
  readonly uploads: ReadonlyArray<{ Key: string; UploadId: string }>;
  // Every object version and delete marker.
  readonly versions: ReadonlyArray<{ Key: string; VersionId: string }>;
}

/**
 * What one recipe bucket holds: its unfinished multipart uploads, object
 * versions, and delete markers, or null for a bucket already gone. A listing
 * that fails throws.
 */
export async function readOneBucketContents(
  ports: AwsRunPorts,
  scope: AwsRecipeScope,
  bucket: string
): Promise<BucketContents | null> {
  const label = `S3 bucket ${bucket} in ${scope.region}`;
  // A listing, or null once the bucket is gone.
  const list = async (verb: string, what: string) => {
    const result = await ports.runAws([
      "s3api",
      verb,
      ...s3Args(scope, bucket, "--output", "json")
    ]);
    if (awsError(result, "NoSuchBucket")) return null;
    if (!succeeded(result))
      throw new Error(`Listing the ${what} of ${label}: ${awsDetail(result)}`);
    return asRecord(parseJson(result.stdout, "s3api")) ?? {};
  };
  const uploads = await list("list-multipart-uploads", "multipart uploads");
  const versions =
    uploads && (await list("list-object-versions", "object versions"));
  return uploads && versions ?
      {
        uploads: listed(uploads.Uploads).map((item) => ({
          Key: text(item?.Key),
          UploadId: text(item?.UploadId)
        })),
        versions: [
          ...listed(versions.Versions),
          ...listed(versions.DeleteMarkers)
        ].map((item) => ({
          Key: text(item?.Key),
          VersionId: text(item?.VersionId)
        }))
      }
    : null;
}

/**
 * What each recipe bucket the sweep deletes holds, or null for a bucket
 * already gone. Read before the sweep deletes anything, so a listing that
 * fails stops it first.
 */
export async function readBucketContents(
  ports: AwsRunPorts,
  scope: AwsRecipeScope,
  footprint: RecipeServiceFootprint,
  sweepable: (environment: string) => boolean
): Promise<Map<string, BucketContents | null>> {
  const contents = new Map<string, BucketContents | null>();
  for (const bucket of footprint.buckets.filter((item) =>
    sweepable(item.environment)
  ))
    contents.set(
      bucket.id,
      await readOneBucketContents(ports, scope, bucket.id)
    );
  return contents;
}

/**
 * Split object versions into DeleteObjects batches: at most 1000 keys, and
 * small enough to pass as one command-line argument. S3 keys can be 1024
 * bytes, and Linux limits one argument to 128 KiB.
 */
export function deleteBatches(
  versions: ReadonlyArray<{ Key: string; VersionId: string }>
): Array<Array<{ Key: string; VersionId: string }>> {
  const batches: Array<Array<{ Key: string; VersionId: string }>> = [];
  let batch: Array<{ Key: string; VersionId: string }> = [];
  let bytes = 0;
  for (const version of versions) {
    const size = Buffer.byteLength(JSON.stringify(version)) + 1;
    if (
      batch.length > 0 &&
      (batch.length === DELETE_OBJECTS_BATCH ||
        bytes + size > DELETE_OBJECTS_BYTES)
    ) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(version);
    bytes += size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

/**
 * Empty a recipe bucket of what was listed in it. S3 deletes only an empty
 * bucket, and empty means no object version, delete marker, or unfinished
 * multipart upload. Keys are an app's data, so they go to the CLI only inside
 * JSON, where one that starts with `--` or `file://` is still a key. Answers
 * what failed, or null.
 */
export async function emptyBucket(
  ports: AwsRunPorts,
  scope: AwsRecipeScope,
  bucket: string,
  contents: BucketContents
): Promise<string | null> {
  const label = `S3 bucket ${bucket} in ${scope.region}`;
  const failed = (what: string, result: AwsCommandResult) =>
    `${what} ${label}: ${awsDetail(result)}`;
  for (const upload of contents.uploads) {
    const result = await ports.runAws([
      "s3api",
      "abort-multipart-upload",
      ...inRegion(
        scope,
        "--cli-input-json",
        JSON.stringify({
          Bucket: bucket,
          Key: upload.Key,
          UploadId: upload.UploadId,
          ExpectedBucketOwner: scope.accountId
        })
      )
    ]);
    if (!succeeded(result) && !awsError(result, "NoSuchUpload"))
      return failed("Aborting a multipart upload in", result);
  }
  for (const batch of deleteBatches(contents.versions)) {
    const result = await ports.runAws([
      "s3api",
      "delete-objects",
      ...s3Args(
        scope,
        bucket,
        "--delete",
        JSON.stringify({ Objects: batch, Quiet: true }),
        "--output",
        "json"
      )
    ]);
    if (!succeeded(result)) return failed("Emptying", result);
    const errors = asRecord(parseJson(result.stdout, "s3api"))?.Errors;
    if (Array.isArray(errors) && errors.length > 0)
      return failed("Emptying", {
        code: 1,
        stdout: "",
        stderr: `S3 kept ${errors.length} objects: ${errors
          .map(
            (item) =>
              `${text(asRecord(item)?.Key)} (${text(asRecord(item)?.Code)})`
          )
          .join(", ")}`
      });
  }
  return null;
}

/**
 * Empty a recipe bucket of what the sweep listed and delete it. A bucket
 * gone already is only waited on.
 */
async function startBucketDelete(
  ports: AwsRunPorts,
  scope: AwsRecipeScope,
  bucket: string,
  contents: BucketContents | null,
  report: SweepReport
): Promise<PendingDelete | null> {
  const label = `S3 bucket ${bucket} in ${scope.region}`;
  const pending = { label, gone: () => bucketGone(ports, scope, bucket) };
  if (contents === null) return pending;
  const emptied = await emptyBucket(ports, scope, bucket, contents);
  if (emptied !== null) {
    report.fail(emptied);
    return null;
  }
  const result = await ports.runAws([
    "s3api",
    "delete-bucket",
    ...s3Args(scope, bucket)
  ]);
  if (succeeded(result) || awsError(result, "NoSuchBucket")) return pending;
  report.fail(`Deleting ${label}: ${awsDetail(result)}`);
  return null;
}

/**
 * Start deleting the recipe's DocumentDB clusters, once their instances are
 * gone: DocumentDB refuses to delete a cluster that still has one. The
 * sweep takes no final snapshot.
 */
export async function startDocDbClusterDeletes(
  ports: AwsRunPorts,
  scope: AwsRecipeScope,
  footprint: RecipeServiceFootprint,
  sweepable: (environment: string) => boolean,
  report: SweepReport
): Promise<StartedDeletes> {
  return startAll(
    footprint.docdbClusters
      .filter((item) => sweepable(item.environment))
      .map(
        (item) => () =>
          startDelete(
            {
              label: `DocumentDB cluster ${item.id} in ${scope.region}`,
              deleting: item.status === "deleting",
              send: () =>
                ports.runAws([
                  "docdb",
                  "delete-db-cluster",
                  ...inRegion(
                    scope,
                    "--db-cluster-identifier",
                    item.id,
                    "--skip-final-snapshot"
                  )
                ]),
              notFound: "DBClusterNotFoundFault",
              invalidState: "InvalidDBClusterStateFault",
              readStatus: () => rdsStatus(ports, scope, DOCDB_CLUSTER, item.id),
              deletingStatus: "deleting",
              gone: async () =>
                (await rdsStatus(ports, scope, DOCDB_CLUSTER, item.id)) ===
                "gone"
            },
            report
          )
      )
  );
}

/** Start deleting the recipe's DocumentDB subnet groups, once their clusters are gone. */
export async function startDocDbGroupDeletes(
  ports: AwsRunPorts,
  scope: AwsRecipeScope,
  footprint: RecipeServiceFootprint,
  sweepable: (environment: string) => boolean,
  report: SweepReport
): Promise<StartedDeletes> {
  return startAll(
    footprint.docdbSubnetGroups
      .filter((item) => sweepable(item.environment))
      .map(
        (item) => () =>
          startDelete(
            {
              label: `DocumentDB subnet group ${item.id} in ${scope.region}`,
              deleting: false,
              send: () =>
                ports.runAws([
                  "docdb",
                  "delete-db-subnet-group",
                  ...inRegion(scope, "--db-subnet-group-name", item.id)
                ]),
              notFound: "DBSubnetGroupNotFoundFault",
              gone: () =>
                rdsGone(
                  ports,
                  scope,
                  "describe-db-subnet-groups",
                  "--db-subnet-group-name",
                  item.id,
                  "DBSubnetGroupNotFoundFault"
                )
            },
            report
          )
      )
  );
}

/** One final DocumentDB cluster snapshot, as the sweep deletes it. */
export function docdbSnapshotTarget(
  ports: AwsRunPorts,
  scope: AwsRecipeScope,
  item: RecipeServiceResource
): FinalSnapshotTarget {
  return {
    label: `DocumentDB cluster snapshot ${item.id} in ${scope.region}`,
    status: item.status,
    environment: item.environment,
    readStatus: async () =>
      (await readDocDbSnapshots(ports, scope)).tagged.find(
        (snapshot) => snapshot.id === item.id
      )?.status ?? "gone",
    delete: () =>
      ports.runAws([
        "docdb",
        "delete-db-cluster-snapshot",
        ...inRegion(scope, "--db-cluster-snapshot-identifier", item.id)
      ]),
    notFound: "DBClusterSnapshotNotFoundFault",
    invalidState: "InvalidDBClusterSnapshotStateFault",
    gone: () =>
      rdsGone(
        ports,
        scope,
        "describe-db-cluster-snapshots",
        "--db-cluster-snapshot-identifier",
        item.id,
        "DBClusterSnapshotNotFoundFault"
      )
  };
}

/** The recipe's final DocumentDB cluster snapshots the sweep deletes. */
export function docdbSnapshotTargets(
  ports: AwsRunPorts,
  scope: AwsRecipeScope,
  footprint: RecipeServiceFootprint,
  sweepable: (environment: string) => boolean
): FinalSnapshotTarget[] {
  return footprint.docdbSnapshots
    .filter((item) => sweepable(item.environment))
    .map((item) => docdbSnapshotTarget(ports, scope, item));
}
