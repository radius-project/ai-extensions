import {
  asRecord,
  awsDetail,
  awsError,
  succeeded,
  text,
  type AwsRunPorts
} from "./aws-cleanup-primitives.js";
import {
  emptyBucket,
  readOneBucketContents,
  type AwsRecipeScope
} from "./aws-recipe-services.js";

// The S3 case from #1102: the app is deleted while its bucket still has the
// object the connection check wrote. Radius retries the bucket's delete for
// about 41 minutes and then fails (radius-project/radius#14106). That delete
// must keep the bucket and the object; the test then empties the bucket the
// way the cleanup sweep does, and the retried app delete removes it. Every
// S3 call names the account as the bucket's owner, so S3 refuses a call
// aimed at a bucket another account owns.

/** What S3 says when it refuses to delete a bucket that has objects. */
export const BUCKET_NOT_EMPTY = "The bucket you tried to delete is not empty";

function bucketArgs(scope: AwsRecipeScope, bucket: string): string[] {
  return [
    "--region",
    scope.region,
    "--bucket",
    bucket,
    "--expected-bucket-owner",
    scope.accountId
  ];
}

function where(scope: AwsRecipeScope, bucket: string): string {
  return `S3 bucket ${bucket} in ${scope.region}`;
}

/**
 * How the failed delete's workflow run differs from one Radius failed on the
 * bucket: it must have concluded `failure`, and its log must name the bucket
 * and S3's refusal.
 */
export function judgeBlockedDeleteRun(input: {
  readonly runId: string;
  readonly conclusion: string;
  readonly log: string;
  readonly bucket: string;
}): string[] {
  const run = `Delete workflow run ${input.runId}`;
  if (input.conclusion !== "failure")
    return [
      `${run} concluded ${input.conclusion || "with no conclusion"}, not failure.${input.conclusion === "success" ? " Radius deleted a bucket that had an object, which radius-project/radius#14106 says it can't; check whether that changed." : ""}`
    ];
  return [
    ...(input.log.includes(input.bucket) ?
      []
    : [`${run}'s log doesn't name bucket ${input.bucket}.`]),
    ...(input.log.includes(BUCKET_NOT_EMPTY) ?
      []
    : [`${run}'s log doesn't say "${BUCKET_NOT_EMPTY}".`])
  ];
}

/**
 * How the bucket differs from what the failed delete must keep: the bucket,
 * owned by the account, holding exactly the probe's object. The test role may
 * list the bucket but not read its objects, so the listing decides. A read
 * that fails for another reason throws.
 */
export async function checkBucketKept(
  ports: AwsRunPorts,
  scope: AwsRecipeScope,
  bucket: string,
  key: string
): Promise<string[]> {
  const label = where(scope, bucket);
  const head = await ports.runAws([
    "s3api",
    "head-bucket",
    ...bucketArgs(scope, bucket)
  ]);
  if (awsError(head, "404") || awsError(head, "NoSuchBucket"))
    return [`${label} is gone; the failed app delete must keep it.`];
  if (awsError(head, "403"))
    return [
      `S3 refused to find ${label} for account ${scope.accountId}: another account owns it, or the test role can't see it.`
    ];
  if (!succeeded(head))
    throw new Error(`aws s3api head-bucket: ${awsDetail(head)}`);
  const listing = await ports.runAws([
    "s3api",
    "list-objects-v2",
    ...bucketArgs(scope, bucket),
    "--output",
    "json"
  ]);
  if (!succeeded(listing))
    throw new Error(`Listing the objects of ${label}: ${awsDetail(listing)}`);
  const contents = asRecord(JSON.parse(listing.stdout) as unknown)?.Contents;
  const keys = (Array.isArray(contents) ? contents : []).map((item) =>
    text(asRecord(item)?.Key)
  );
  const extra = keys.filter((item) => item !== key);
  return [
    ...(keys.includes(key) ?
      []
    : [
        `${label} doesn't have the connection check's object ${key}, so the delete didn't run against a bucket with an object.`
      ]),
    ...(extra.length > 0 ?
      [
        `${label} has objects the connection check didn't write: ${extra.join(", ")}.`
      ]
    : [])
  ];
}

/**
 * Empty the bucket with the cleanup sweep's own steps, every version and
 * delete marker included, then check S3 lists nothing in it. Answers what
 * went wrong; a listing that fails throws.
 */
export async function emptyRecipeBucket(
  ports: AwsRunPorts,
  scope: AwsRecipeScope,
  bucket: string
): Promise<string[]> {
  const label = where(scope, bucket);
  const gone = [`${label} is gone before the test emptied it.`];
  const contents = await readOneBucketContents(ports, scope, bucket);
  if (contents === null) return gone;
  const failure = await emptyBucket(ports, scope, bucket, contents);
  if (failure !== null) return [failure];
  const left = await readOneBucketContents(ports, scope, bucket);
  if (left === null) return gone;
  return left.uploads.length + left.versions.length === 0 ?
      []
    : [
        `${label} still has ${left.versions.length} object versions or delete markers and ${left.uploads.length} unfinished uploads after the test emptied it.`
      ];
}
