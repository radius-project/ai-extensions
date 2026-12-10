import { describe, expect, it } from "vitest";
import {
  ACCOUNT,
  MAIN,
  MAIN_VPC,
  recipeTags
} from "../../support/aws/cleanup-scenario.js";
import {
  awsWrites,
  createJourneyWorld,
  type JourneyWorld
} from "../../support/aws/journey-scenario.js";
import {
  BUCKET_NOT_EMPTY,
  checkBucketKept,
  emptyRecipeBucket,
  judgeBlockedDeleteRun
} from "./aws-bucket-case.js";
import { AWS_ENVIRONMENT_NAME_PREFIX } from "./fixture-repository.js";

const ENVIRONMENT = "radtest-aws-run1-main";
const BUCKET = `objectstorage-abcdefghijklm-${ACCOUNT}-${MAIN.region}-an`;
const KEY = "cloud-e2e/probe-run1.txt";
const SCOPE = {
  region: MAIN.region,
  vpcIds: new Set([MAIN_VPC]),
  prefix: AWS_ENVIRONMENT_NAME_PREFIX,
  accountId: ACCOUNT,
  securityGroupIds: new Set<string>()
};
const LABEL = `S3 bucket ${BUCKET} in ${MAIN.region}`;

function withBucket(
  input: Partial<{
    owner: string;
    keys: string[];
    objects: number;
    deleteMarkers: number;
    uploads: number;
  }> = {}
): JourneyWorld {
  const world = createJourneyWorld();
  world.aws.s3.addBucket({
    name: BUCKET,
    region: MAIN.region,
    tags: recipeTags(ENVIRONMENT),
    keys: [KEY],
    ...input
  });
  return world;
}

describe("judgeBlockedDeleteRun", () => {
  const log = `rad app delete ... deleting ${BUCKET}: ${BUCKET_NOT_EMPTY}`;
  const judge = (conclusion: string, text = log) =>
    judgeBlockedDeleteRun({
      runId: "42",
      conclusion,
      log: text,
      bucket: BUCKET
    });

  it("accepts a failed run whose log names the bucket and S3's refusal", () => {
    expect(judge("failure")).toEqual([]);
  });

  it.each([
    [
      "success",
      "Delete workflow run 42 concluded success, not failure. Radius deleted a bucket that had an object, which radius-project/radius#14106 says it can't; check whether that changed."
    ],
    ["cancelled", "Delete workflow run 42 concluded cancelled, not failure."],
    ["", "Delete workflow run 42 concluded with no conclusion, not failure."]
  ])("fails a run that concluded %j", (conclusion, message) => {
    expect(judge(conclusion)).toEqual([message]);
  });

  it("names what the failed run's log is missing", () => {
    expect(judge("failure", "rad app delete failed: timeout")).toEqual([
      `Delete workflow run 42's log doesn't name bucket ${BUCKET}.`,
      `Delete workflow run 42's log doesn't say "${BUCKET_NOT_EMPTY}".`
    ]);
  });
});

describe("checkBucketKept", () => {
  it("accepts the bucket holding exactly the probe's object, read with the bucket owner named", async () => {
    const world = withBucket();
    expect(await checkBucketKept(world.ports, SCOPE, BUCKET, KEY)).toEqual([]);
    expect(
      world.calls.every((args) =>
        args.join(" ").includes(`--expected-bucket-owner ${ACCOUNT}`)
      )
    ).toBe(true);
    expect(awsWrites(world)).toEqual([]);
  });

  it("fails a missing bucket, or one another account owns", async () => {
    expect(
      await checkBucketKept(createJourneyWorld().ports, SCOPE, BUCKET, KEY)
    ).toEqual([`${LABEL} is gone; the failed app delete must keep it.`]);
    expect(
      await checkBucketKept(
        withBucket({ owner: "999999999999" }).ports,
        SCOPE,
        BUCKET,
        KEY
      )
    ).toEqual([
      `S3 refused to find ${LABEL} for account ${ACCOUNT}: another account owns it, or the test role can't see it.`
    ]);
  });

  it("fails a bucket without the probe's object, or with others", async () => {
    expect(
      await checkBucketKept(withBucket({ keys: [] }).ports, SCOPE, BUCKET, KEY)
    ).toEqual([
      `${LABEL} doesn't have the connection check's object ${KEY}, so the delete didn't run against a bucket with an object.`
    ]);
    expect(
      await checkBucketKept(
        withBucket({ keys: [KEY, "app/data.json"] }).ports,
        SCOPE,
        BUCKET,
        KEY
      )
    ).toEqual([
      `${LABEL} has objects the connection check didn't write: app/data.json.`
    ]);
  });

  it("throws when S3 can't be read", async () => {
    const head = withBucket();
    head.aws.refuseOnce("s3api head-bucket", "SlowDown");
    await expect(
      checkBucketKept(head.ports, SCOPE, BUCKET, KEY)
    ).rejects.toThrow("aws s3api head-bucket");
    const listing = withBucket();
    listing.aws.refuseOnce("s3api list-objects-v2", "AccessDenied");
    await expect(
      checkBucketKept(listing.ports, SCOPE, BUCKET, KEY)
    ).rejects.toThrow(`Listing the objects of ${LABEL}`);
  });
});

describe("emptyRecipeBucket", () => {
  it("removes every version, delete marker, and upload, and leaves the bucket", async () => {
    const world = withBucket({ objects: 2, deleteMarkers: 1, uploads: 1 });
    expect(await emptyRecipeBucket(world.ports, SCOPE, BUCKET)).toEqual([]);
    const bucket = world.aws.s3.buckets.get(BUCKET);
    expect(bucket?.versions).toEqual([]);
    expect(bucket?.uploads).toEqual([]);
    expect(awsWrites(world)).toEqual([
      "s3api abort-multipart-upload",
      "s3api delete-objects"
    ]);
  });

  it("fails when the bucket is gone before or while it is emptied", async () => {
    expect(
      await emptyRecipeBucket(createJourneyWorld().ports, SCOPE, BUCKET)
    ).toEqual([`${LABEL} is gone before the test emptied it.`]);
    const world = withBucket();
    const runAws = world.ports.runAws;
    const vanishing = {
      ...world.ports,
      runAws: async (args: string[]) => {
        const result = await runAws(args);
        if (args[1] === "delete-objects") world.aws.s3.buckets.delete(BUCKET);
        return result;
      }
    };
    expect(await emptyRecipeBucket(vanishing, SCOPE, BUCKET)).toEqual([
      `${LABEL} is gone before the test emptied it.`
    ]);
  });

  it("fails when S3 refuses the delete", async () => {
    const world = withBucket();
    world.aws.refuseOnce("s3api delete-objects", "AccessDenied");
    expect((await emptyRecipeBucket(world.ports, SCOPE, BUCKET))[0]).toMatch(
      new RegExp(`^Emptying ${LABEL}: .*\\(AccessDenied\\)`)
    );
  });

  it("fails when the bucket isn't empty afterwards", async () => {
    const world = withBucket();
    const runAws = world.ports.runAws;
    const writing = {
      ...world.ports,
      runAws: async (args: string[]) => {
        const result = await runAws(args);
        if (args[1] === "delete-objects") world.aws.s3.putObject(BUCKET, KEY);
        return result;
      }
    };
    expect(await emptyRecipeBucket(writing, SCOPE, BUCKET)).toEqual([
      `${LABEL} still has 1 object versions or delete markers and 0 unfinished uploads after the test emptied it.`
    ]);
  });
});
