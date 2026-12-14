import type { AwsCommandResult } from "../../../src/server/services/aws-cli-session.js";

// The ElastiCache Serverless, OpenSearch, Amazon MQ, and S3 state the Cloud
// E2E cleanup sweep reads and deletes, as the aws-eks recipes leave it. Each
// fake enforces the rules its API reference documents, so a sweep that sends
// a call the real service refuses fails here too. Where the reference is
// silent, each takes the pessimistic side, listed under "Not stated by AWS".

export type ServiceTag = { Key: string; Value: string };

function serviceError(
  code: string,
  operation: string,
  message: string
): AwsCommandResult {
  return {
    code: 254,
    stdout: "",
    stderr: `\naws: [ERROR]: An error occurred (${code}) when calling the ${operation} operation: ${message}\n`
  };
}

function ok(value?: unknown): AwsCommandResult {
  return {
    code: 0,
    stdout: value === undefined ? "" : `${JSON.stringify(value, null, 4)}\n`,
    stderr: ""
  };
}

function flag(args: readonly string[], name: string): string {
  const index = args.indexOf(name);
  return index >= 0 ? (args[index + 1] ?? "") : "";
}

// Every value after `--flag` up to the next flag.
function flagValues(args: readonly string[], name: string): string[] {
  const index = args.indexOf(name);
  if (index < 0) return [];
  const values: string[] = [];
  for (const value of args.slice(index + 1)) {
    if (value.startsWith("--")) break;
    values.push(value);
  }
  return values;
}

function key(region: string, name: string): string {
  return `${region}:${name}`;
}

// Each read moves a `deleting` resource one step closer to gone.
function advance<T extends { deleting: boolean; deletingReads: number }>(
  items: Map<string, T>
): void {
  for (const [id, item] of items) {
    if (!item.deleting) continue;
    if (item.deletingReads <= 0) items.delete(id);
    else item.deletingReads -= 1;
  }
}

function settle<T extends { deletingReads: number }>(
  items: Map<string, T>
): void {
  for (const item of items.values()) item.deletingReads = 0;
}

// --- ElastiCache Serverless --------------------------------------------------

// - DescribeServerlessCaches lists a region's caches, or only the one named,
//   and answers ServerlessCacheNotFoundFault for a name it doesn't have. It
//   leaves out tags; ListTagsForResource returns them, and answers
//   ServerlessCacheNotFoundFault for a cache that is gone.
//   https://docs.aws.amazon.com/AmazonElastiCache/latest/APIReference/API_DescribeServerlessCaches.html
//   https://docs.aws.amazon.com/AmazonElastiCache/latest/APIReference/API_ListTagsForResource.html
// - DeleteServerlessCache is asynchronous: the cache is `deleting` until it
//   is gone. An unknown one is ServerlessCacheNotFoundFault.
//   https://docs.aws.amazon.com/AmazonElastiCache/latest/APIReference/API_DeleteServerlessCache.html
// - Not stated by AWS: which states a delete is accepted in. Only
//   `available` and `create-failed` are; any other is
//   InvalidServerlessCacheStateFault, which the API lists. ListTagsForResource
//   lists the same fault, so it answers it for a cache being deleted.

export interface FakeServerlessCache {
  name: string;
  region: string;
  status: string;
  securityGroupIds: string[];
  tags: ServiceTag[];
  deleting: boolean;
  deletingReads: number;
}

export class FakeElastiCache {
  readonly caches = new Map<string, FakeServerlessCache>();
  deletingReads = 2;

  constructor(private readonly accountId: string) {}

  addCache(input: {
    name: string;
    region: string;
    securityGroupIds: string[];
    tags: ServiceTag[];
    status?: string;
  }): void {
    this.caches.set(key(input.region, input.name), {
      name: input.name,
      region: input.region,
      status: input.status ?? "available",
      securityGroupIds: [...input.securityGroupIds],
      tags: [...input.tags],
      deleting: input.status === "deleting",
      deletingReads: this.deletingReads
    });
  }

  settle(): void {
    settle(this.caches);
    advance(this.caches);
  }

  private arn(cache: FakeServerlessCache): string {
    return `arn:aws:elasticache:${cache.region}:${this.accountId}:serverlesscache:${cache.name}`;
  }

  run(command: string, args: readonly string[]): AwsCommandResult | null {
    const region = flag(args, "--region");
    switch (command) {
      case "elasticache describe-serverless-caches": {
        advance(this.caches);
        const name = flag(args, "--serverless-cache-name");
        if (name && !this.caches.has(key(region, name)))
          return serviceError(
            "ServerlessCacheNotFoundFault",
            "DescribeServerlessCaches",
            `Serverless cache with name ${name} not found.`
          );
        return ok({
          ServerlessCaches: [...this.caches.values()]
            .filter(
              (cache) =>
                cache.region === region && (!name || cache.name === name)
            )
            .map((cache) => ({
              ServerlessCacheName: cache.name,
              Status: cache.status,
              Engine: "valkey",
              MajorEngineVersion: "8",
              SecurityGroupIds: [...cache.securityGroupIds],
              SubnetIds: ["subnet-a", "subnet-b"],
              ARN: this.arn(cache)
            }))
        });
      }
      case "elasticache list-tags-for-resource": {
        const cache = [...this.caches.values()].find(
          (item) =>
            item.region === region &&
            this.arn(item) === flag(args, "--resource-name")
        );
        if (!cache)
          return serviceError(
            "ServerlessCacheNotFoundFault",
            "ListTagsForResource",
            "The requested serverless cache was not found."
          );
        if (cache.deleting)
          return serviceError(
            "InvalidServerlessCacheStateFault",
            "ListTagsForResource",
            `Serverless cache ${cache.name} is deleting.`
          );
        return ok({ TagList: cache.tags.map((tag) => ({ ...tag })) });
      }
      case "elasticache delete-serverless-cache": {
        const name = flag(args, "--serverless-cache-name");
        const cache = this.caches.get(key(region, name));
        if (!cache)
          return serviceError(
            "ServerlessCacheNotFoundFault",
            "DeleteServerlessCache",
            `Serverless cache with name ${name} not found.`
          );
        if (!["available", "create-failed"].includes(cache.status))
          return serviceError(
            "InvalidServerlessCacheStateFault",
            "DeleteServerlessCache",
            `Serverless cache ${name} is ${cache.status}.`
          );
        cache.status = "deleting";
        cache.deleting = true;
        cache.deletingReads = this.deletingReads;
        return ok({
          ServerlessCache: { ServerlessCacheName: name, Status: "deleting" }
        });
      }
    }
    return null;
  }
}

// --- OpenSearch --------------------------------------------------------------

// - ListDomainNames lists a region's domains of an engine type.
//   https://docs.aws.amazon.com/opensearch-service/latest/APIReference/API_ListDomainNames.html
// - DescribeDomains takes at most 5 names (ValidationException otherwise),
//   and leaves out a name it doesn't have. DescribeDomain answers
//   ResourceNotFoundException for one.
//   https://docs.aws.amazon.com/opensearch-service/latest/APIReference/API_DescribeDomains.html
// - DeleteDomain is asynchronous: until the domain is gone, its
//   DomainProcessingStatus is `Deleting`. `Deleted` is documented as true
//   only once deletion is complete, when the domain is no longer returned,
//   so it stays false here. An unknown one is ResourceNotFoundException.
//   https://docs.aws.amazon.com/opensearch-service/latest/APIReference/API_DomainStatus.html
//   https://docs.aws.amazon.com/opensearch-service/latest/APIReference/API_DeleteDomain.html
// - ListTags returns a domain's tags, and answers ResourceNotFoundException
//   for one that is gone.
//   https://docs.aws.amazon.com/opensearch-service/latest/APIReference/API_ListTags.html
// - Not stated by AWS: whether a domain already being deleted may be deleted
//   again. This one refuses it (ValidationException).

export interface FakeDomain {
  name: string;
  region: string;
  vpcId: string;
  tags: ServiceTag[];
  processing: boolean;
  deleting: boolean;
  deletingReads: number;
}

export class FakeOpenSearch {
  readonly domains = new Map<string, FakeDomain>();
  deletingReads = 2;

  constructor(private readonly accountId: string) {}

  addDomain(input: {
    name: string;
    region: string;
    vpcId: string;
    tags: ServiceTag[];
    deleting?: boolean;
  }): void {
    this.domains.set(key(input.region, input.name), {
      name: input.name,
      region: input.region,
      vpcId: input.vpcId,
      tags: [...input.tags],
      processing: false,
      deleting: input.deleting ?? false,
      deletingReads: this.deletingReads
    });
  }

  settle(): void {
    settle(this.domains);
    advance(this.domains);
  }

  private arn(domain: FakeDomain): string {
    return `arn:aws:es:${domain.region}:${this.accountId}:domain/${domain.name}`;
  }

  private view(domain: FakeDomain) {
    return {
      DomainName: domain.name,
      ARN: this.arn(domain),
      Created: true,
      Deleted: false,
      Processing: domain.processing,
      DomainProcessingStatus: domain.deleting ? "Deleting" : "Active",
      EngineVersion: "OpenSearch_2.19",
      VPCOptions: {
        VPCId: domain.vpcId,
        SubnetIds: ["subnet-a"],
        SecurityGroupIds: ["sg-domain"]
      }
    };
  }

  run(command: string, args: readonly string[]): AwsCommandResult | null {
    const region = flag(args, "--region");
    const inRegion = () =>
      [...this.domains.values()].filter((item) => item.region === region);
    switch (command) {
      case "opensearch list-domain-names":
        advance(this.domains);
        if (flag(args, "--engine-type") !== "OpenSearch")
          throw new Error(
            "fake aws: list-domain-names without --engine-type OpenSearch"
          );
        return ok({
          DomainNames: inRegion().map((item) => ({
            DomainName: item.name,
            EngineType: "OpenSearch"
          }))
        });
      case "opensearch describe-domains": {
        advance(this.domains);
        const names = flagValues(args, "--domain-names");
        if (names.length === 0 || names.length > 5)
          return serviceError(
            "ValidationException",
            "DescribeDomains",
            "DomainNames must have between 1 and 5 items."
          );
        return ok({
          DomainStatusList: inRegion()
            .filter((item) => names.includes(item.name))
            .map((item) => this.view(item))
        });
      }
      case "opensearch describe-domain": {
        advance(this.domains);
        const name = flag(args, "--domain-name");
        const domain = this.domains.get(key(region, name));
        return domain ?
            ok({ DomainStatus: this.view(domain) })
          : serviceError(
              "ResourceNotFoundException",
              "DescribeDomain",
              `Domain not found: ${name}`
            );
      }
      case "opensearch list-tags": {
        const domain = inRegion().find(
          (item) => this.arn(item) === flag(args, "--arn")
        );
        return domain ?
            ok({ TagList: domain.tags.map((tag) => ({ ...tag })) })
          : serviceError(
              "ResourceNotFoundException",
              "ListTags",
              `Domain not found: ${flag(args, "--arn")}`
            );
      }
      case "opensearch delete-domain": {
        const name = flag(args, "--domain-name");
        const domain = this.domains.get(key(region, name));
        if (!domain)
          return serviceError(
            "ResourceNotFoundException",
            "DeleteDomain",
            `Domain not found: ${name}`
          );
        if (domain.deleting)
          return serviceError(
            "ValidationException",
            "DeleteDomain",
            `Domain ${name} is already being deleted.`
          );
        domain.deleting = true;
        domain.processing = true;
        domain.deletingReads = this.deletingReads;
        return ok({ DomainStatus: this.view(domain) });
      }
    }
    return null;
  }
}

// --- Amazon MQ ---------------------------------------------------------------

// - ListBrokers lists a region's brokers with their state, and leaves out
//   their security groups and tags; DescribeBroker returns them, tags as a
//   map. Both DescribeBroker and DeleteBroker answer NotFoundException for
//   an unknown broker ID.
//   https://docs.aws.amazon.com/amazon-mq/latest/api-reference/brokers.html
//   https://docs.aws.amazon.com/amazon-mq/latest/api-reference/brokers-broker-id.html
// - DeleteBroker is asynchronous: the broker is DELETION_IN_PROGRESS until
//   it is gone.
// - Not stated by AWS: which states a delete is accepted in. A broker still
//   being created, rebooted, or deleted is refused (BadRequestException).

export interface FakeBroker {
  id: string;
  name: string;
  region: string;
  state: string;
  securityGroups: string[];
  tags: Record<string, string>;
  deleting: boolean;
  deletingReads: number;
}

export class FakeMq {
  readonly brokers = new Map<string, FakeBroker>();
  deletingReads = 2;
  private ids = 0;

  constructor(private readonly accountId: string) {}

  addBroker(input: {
    name: string;
    region: string;
    securityGroups: string[];
    tags: Record<string, string>;
    state?: string;
  }): FakeBroker {
    this.ids += 1;
    const id = `b-${String(this.ids).padStart(8, "0")}-0000-0000-0000-000000000000`;
    const broker: FakeBroker = {
      id,
      name: input.name,
      region: input.region,
      state: input.state ?? "RUNNING",
      securityGroups: [...input.securityGroups],
      tags: { ...input.tags },
      deleting: input.state === "DELETION_IN_PROGRESS",
      deletingReads: this.deletingReads
    };
    this.brokers.set(key(input.region, id), broker);
    return broker;
  }

  settle(): void {
    settle(this.brokers);
    advance(this.brokers);
  }

  private arn(broker: FakeBroker): string {
    return `arn:aws:mq:${broker.region}:${this.accountId}:broker:${broker.name}:${broker.id}`;
  }

  private notFound(operation: string, id: string): AwsCommandResult {
    return serviceError(
      "NotFoundException",
      operation,
      `Cannot find broker ID [${id}]. Verify that your broker exists or check broker permissions.`
    );
  }

  run(command: string, args: readonly string[]): AwsCommandResult | null {
    const region = flag(args, "--region");
    const id = flag(args, "--broker-id");
    switch (command) {
      case "mq list-brokers":
        advance(this.brokers);
        return ok({
          BrokerSummaries: [...this.brokers.values()]
            .filter((item) => item.region === region)
            .map((item) => ({
              BrokerArn: this.arn(item),
              BrokerId: item.id,
              BrokerName: item.name,
              BrokerState: item.state,
              EngineType: "RABBITMQ",
              DeploymentMode: "SINGLE_INSTANCE"
            }))
        });
      case "mq describe-broker": {
        advance(this.brokers);
        const broker = this.brokers.get(key(region, id));
        if (!broker) return this.notFound("DescribeBroker", id);
        return ok({
          BrokerArn: this.arn(broker),
          BrokerId: broker.id,
          BrokerName: broker.name,
          BrokerState: broker.state,
          EngineType: "RABBITMQ",
          SecurityGroups: [...broker.securityGroups],
          SubnetIds: ["subnet-a"],
          Tags: { ...broker.tags }
        });
      }
      case "mq delete-broker": {
        const broker = this.brokers.get(key(region, id));
        if (!broker) return this.notFound("DeleteBroker", id);
        if (
          [
            "CREATION_IN_PROGRESS",
            "DELETION_IN_PROGRESS",
            "REBOOT_IN_PROGRESS"
          ].includes(broker.state)
        )
          return serviceError(
            "BadRequestException",
            "DeleteBroker",
            `Broker ${id} is ${broker.state}.`
          );
        broker.state = "DELETION_IN_PROGRESS";
        broker.deleting = true;
        broker.deletingReads = this.deletingReads;
        return ok({ BrokerId: id });
      }
    }
    return null;
  }
}

// --- S3 ----------------------------------------------------------------------

// - ListBuckets narrows by BucketRegion and Prefix, and returns each bucket's
//   region.
//   https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListBuckets.html
// - Every bucket call with ExpectedBucketOwner fails with AccessDenied (403)
//   when another account owns the bucket.
//   https://docs.aws.amazon.com/AmazonS3/latest/userguide/bucket-owner-condition.html
// - GetBucketTagging answers NoSuchTagSet for a bucket without tags.
//   https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetBucketTagging.html
// - ListObjectsV2 returns each key whose latest version isn't a delete
//   marker, and leaves Contents out when there is none.
//   https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListObjectsV2.html
// - ListObjectVersions returns every version and delete marker, and leaves
//   the Versions and DeleteMarkers fields out when there are none.
//   ListMultipartUploads leaves out Uploads the same way.
//   https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListObjectVersions.html
//   https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListMultipartUploads.html
// - DeleteObjects takes at most 1000 keys (MalformedXML otherwise), and with
//   Quiet reports only the keys it couldn't delete.
//   https://docs.aws.amazon.com/AmazonS3/latest/API/API_DeleteObjects.html
// - DeleteBucket refuses a bucket that still has an object version or a
//   delete marker (BucketNotEmpty).
//   https://docs.aws.amazon.com/AmazonS3/latest/API/API_DeleteBucket.html
// - HeadBucket answers 404 for a bucket that doesn't exist.
// - Not stated by AWS, so taken pessimistically: an unfinished multipart
//   upload also keeps DeleteBucket refusing, and a deleted bucket still
//   answers HeadBucket for a few reads.

export interface FakeObjectVersion {
  key: string;
  versionId: string;
  deleteMarker: boolean;
}

export interface FakeBucket {
  name: string;
  region: string;
  owner: string;
  tags: ServiceTag[];
  versions: FakeObjectVersion[];
  uploads: Array<{ key: string; uploadId: string }>;
}

export class FakeS3 {
  readonly buckets = new Map<string, FakeBucket>();
  // Deleted buckets HeadBucket still finds, with the reads left for each.
  private readonly lingering = new Map<string, number>();
  lingeringReads = 2;
  private ids = 0;

  constructor(private readonly accountId: string) {}

  addBucket(input: {
    name: string;
    region: string;
    tags: ServiceTag[];
    owner?: string;
    objects?: number;
    deleteMarkers?: number;
    uploads?: number;
    // Objects with these exact keys.
    keys?: string[];
  }): FakeBucket {
    const bucket: FakeBucket = {
      name: input.name,
      region: input.region,
      owner: input.owner ?? this.accountId,
      tags: [...input.tags],
      versions: [],
      uploads: []
    };
    for (let index = 0; index < (input.objects ?? 0); index += 1)
      bucket.versions.push(this.version(`object-${index}`, false));
    for (let index = 0; index < (input.deleteMarkers ?? 0); index += 1)
      bucket.versions.push(this.version(`deleted-${index}`, true));
    for (let index = 0; index < (input.uploads ?? 0); index += 1)
      bucket.uploads.push({
        key: `upload-${index}`,
        uploadId: `upload-id-${index}`
      });
    for (const objectKey of input.keys ?? [])
      bucket.versions.push(this.version(objectKey, false));
    this.buckets.set(input.name, bucket);
    return bucket;
  }

  /** Write an object, as an app still running would. */
  putObject(bucket: string, objectKey: string): void {
    this.buckets.get(bucket)?.versions.push(this.version(objectKey, false));
  }

  settle(): void {
    this.lingering.clear();
  }

  private version(objectKey: string, deleteMarker: boolean): FakeObjectVersion {
    this.ids += 1;
    return { key: objectKey, versionId: `v${this.ids}`, deleteMarker };
  }

  // The bucket a call names, or the error S3 answers for it.
  private target(
    args: readonly string[],
    operation: string
  ): FakeBucket | AwsCommandResult {
    const bucket = this.buckets.get(flag(args, "--bucket"));
    if (!bucket)
      return serviceError(
        "NoSuchBucket",
        operation,
        "The specified bucket does not exist"
      );
    const owner = flag(args, "--expected-bucket-owner");
    if (owner && owner !== bucket.owner)
      return serviceError("AccessDenied", operation, "Access Denied");
    return bucket;
  }

  run(command: string, args: readonly string[]): AwsCommandResult | null {
    switch (command) {
      case "s3api list-buckets": {
        const region = flag(args, "--bucket-region");
        const prefix = flag(args, "--prefix");
        return ok({
          Buckets: [...this.buckets.values()]
            .filter(
              (item) =>
                item.owner === this.accountId &&
                (!region || item.region === region) &&
                item.name.startsWith(prefix)
            )
            .map((item) => ({
              Name: item.name,
              CreationDate: "2026-11-01T00:00:00+00:00",
              BucketRegion: item.region
            })),
          Owner: { ID: "owner-id" },
          ...(prefix ? { Prefix: prefix } : {})
        });
      }
      case "s3api get-bucket-tagging": {
        const bucket = this.target(args, "GetBucketTagging");
        if (!("name" in bucket)) return bucket;
        if (bucket.tags.length === 0)
          return serviceError(
            "NoSuchTagSet",
            "GetBucketTagging",
            "The TagSet does not exist"
          );
        return ok({ TagSet: bucket.tags.map((tag) => ({ ...tag })) });
      }
      case "s3api list-multipart-uploads": {
        const bucket = this.target(args, "ListMultipartUploads");
        if (!("name" in bucket)) return bucket;
        return ok({
          Bucket: bucket.name,
          ...(bucket.uploads.length > 0 ?
            {
              Uploads: bucket.uploads.map((item) => ({
                Key: item.key,
                UploadId: item.uploadId
              }))
            }
          : {})
        });
      }
      case "s3api abort-multipart-upload": {
        // The CLI reads parameters from --cli-input-json as well as flags.
        const input = JSON.parse(flag(args, "--cli-input-json") || "{}") as {
          Bucket?: string;
          Key?: string;
          UploadId?: string;
          ExpectedBucketOwner?: string;
        };
        const target = [
          "--bucket",
          input.Bucket ?? flag(args, "--bucket"),
          "--expected-bucket-owner",
          input.ExpectedBucketOwner ?? flag(args, "--expected-bucket-owner")
        ];
        const bucket = this.target(target, "AbortMultipartUpload");
        if (!("name" in bucket)) return bucket;
        const index = bucket.uploads.findIndex(
          (item) =>
            item.key === (input.Key ?? flag(args, "--key")) &&
            item.uploadId === (input.UploadId ?? flag(args, "--upload-id"))
        );
        if (index < 0)
          return serviceError(
            "NoSuchUpload",
            "AbortMultipartUpload",
            "The specified upload does not exist."
          );
        bucket.uploads.splice(index, 1);
        return ok();
      }
      case "s3api list-objects-v2": {
        const bucket = this.target(args, "ListObjectsV2");
        if (!("name" in bucket)) return bucket;
        const latest = new Map<string, FakeObjectVersion>();
        for (const version of bucket.versions) latest.set(version.key, version);
        const keys = [...latest.values()]
          .filter((item) => !item.deleteMarker)
          .map((item) => item.key)
          .sort();
        return ok({
          Name: bucket.name,
          KeyCount: keys.length,
          ...(keys.length > 0 ?
            { Contents: keys.map((item) => ({ Key: item, Size: 9 })) }
          : {})
        });
      }
      case "s3api list-object-versions": {
        const bucket = this.target(args, "ListObjectVersions");
        if (!("name" in bucket)) return bucket;
        const versions = bucket.versions.filter((item) => !item.deleteMarker);
        const markers = bucket.versions.filter((item) => item.deleteMarker);
        return ok({
          Name: bucket.name,
          ...(versions.length > 0 ?
            {
              Versions: versions.map((item) => ({
                Key: item.key,
                VersionId: item.versionId,
                IsLatest: true
              }))
            }
          : {}),
          ...(markers.length > 0 ?
            {
              DeleteMarkers: markers.map((item) => ({
                Key: item.key,
                VersionId: item.versionId,
                IsLatest: true
              }))
            }
          : {})
        });
      }
      case "s3api delete-objects": {
        const bucket = this.target(args, "DeleteObjects");
        if (!("name" in bucket)) return bucket;
        const request = JSON.parse(flag(args, "--delete")) as {
          Objects: Array<{ Key: string; VersionId?: string }>;
          Quiet?: boolean;
        };
        if (request.Objects.length === 0 || request.Objects.length > 1000)
          return serviceError(
            "MalformedXML",
            "DeleteObjects",
            "The XML you provided was not well-formed or did not validate against our published schema"
          );
        for (const item of request.Objects) {
          // Without a version, S3 adds a delete marker rather than deleting.
          if (!item.VersionId) {
            bucket.versions.push(this.version(item.Key, true));
            continue;
          }
          bucket.versions = bucket.versions.filter(
            (version) =>
              !(
                version.key === item.Key && version.versionId === item.VersionId
              )
          );
        }
        return ok(request.Quiet ? {} : { Deleted: request.Objects });
      }
      case "s3api delete-bucket": {
        const bucket = this.target(args, "DeleteBucket");
        if (!("name" in bucket)) return bucket;
        if (bucket.versions.length > 0 || bucket.uploads.length > 0)
          return serviceError(
            "BucketNotEmpty",
            "DeleteBucket",
            "The bucket you tried to delete is not empty"
          );
        this.buckets.delete(bucket.name);
        this.lingering.set(bucket.name, this.lingeringReads);
        return ok();
      }
      case "s3api head-bucket": {
        const name = flag(args, "--bucket");
        const reads = this.lingering.get(name);
        if (reads !== undefined) {
          if (reads <= 0) this.lingering.delete(name);
          else {
            this.lingering.set(name, reads - 1);
            return ok({ BucketRegion: "lingering" });
          }
        }
        const bucket = this.buckets.get(name);
        if (!bucket) return serviceError("404", "HeadBucket", "Not Found");
        const owner = flag(args, "--expected-bucket-owner");
        if (owner && owner !== bucket.owner)
          return serviceError("403", "HeadBucket", "Forbidden");
        return ok({ BucketRegion: bucket.region });
      }
    }
    return null;
  }
}

export const SERVICE_WRITES: ReadonlySet<string> = new Set([
  "elasticache delete-serverless-cache",
  "opensearch delete-domain",
  "mq delete-broker",
  "s3api abort-multipart-upload",
  "s3api delete-objects",
  "s3api delete-bucket"
]);
