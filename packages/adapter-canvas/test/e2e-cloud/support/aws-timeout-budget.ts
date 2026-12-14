// The AWS Cloud E2E suite's time limits, in one place so the local run's
// measurements change only this file. The comments give the local run's
// measured time; each limit leaves room for AWS being slower, within the
// suite's 200 minutes.
//
// Each journey profile (support/aws-journey-profile.ts) has its own stage
// limits: the baseline's two MySQL databases, the recipe stage's every
// aws-eks recipe service, and the recipe stage plus the S3 case.

import type { AwsJourneyProfile } from "./aws-journey-profile.js";

const MINUTE_MS = 60_000;

/**
 * The failed-deploy stages, on the second environment after it is created.
 * A deploy or delete workflow takes about 5 minutes to start its control
 * plane and save its state; the secret itself takes seconds.
 */
export const AWS_FAILED_DEPLOY_TIMEOUTS_MS = {
  // One deploy that fails, two model swaps, and reads of AWS and the cluster.
  failedDeploy: 10 * MINUTE_MS,
  // The fixed redeploy, two model swaps, an ordinary delete, and the reads
  // that show it removed the Secret and left nothing in AWS.
  fixedRedeployAndDelete: 18 * MINUTE_MS
} as const;

/** The baseline's stages, in the order they run. */
export const AWS_STAGE_TIMEOUTS_MS = {
  // 1.7 to 2.0 minutes with no version update. Holds the whole node group
  // start (AWS_NODE_GROUP_START_TIMEOUT_MS) and the preflight's settle wait;
  // scaling back to zero after a start that fails is the teardown's.
  preflight: 25 * MINUTE_MS,
  // 1.9 to 2.0 minutes each.
  createMainEnvironment: 6 * MINUTE_MS,
  createSecondEnvironment: 6 * MINUTE_MS,
  ...AWS_FAILED_DEPLOY_TIMEOUTS_MS,
  // 12.6 minutes with one database, most of it the RDS create. The second
  // database is a second RDS create after the client.
  deploy: 45 * MINUTE_MS,
  // 0.9 to 1.0 minutes for two databases, four probes. Each probe may take
  // 2 minutes to start and run; they run at the same time.
  connectionCheck: 6 * MINUTE_MS,
  // 12.2 minutes with one database: the app delete, the RDS deletes it waits
  // on, then the snapshot deletes.
  deleteApplication: 28 * MINUTE_MS,
  // The second environment's delete workflow took 4.2 minutes.
  deleteSecondEnvironment: 10 * MINUTE_MS,
  // 4.7 to 5.7 minutes; also removes what the deploy left on the cluster.
  deleteMainEnvironment: 8 * MINUTE_MS,
  // 0.8 to 1.1 minutes: scales the node groups to zero, then reads everything
  // the run made, with up to 2 minutes for a read that lags a delete
  // (LEFTOVER_SETTLE_MS).
  leftovers: 4 * MINUTE_MS,
  // Reads what the deploy stage measured, so it never strands the app.
  tokenRefresh: 1 * MINUTE_MS
} as const;

/**
 * The recipe stage's stages, in the order they run. The measured times come
 * from the dispatched runs 48875317528 (recipe stage) and 48949511319 (S3
 * case).
 */
export const AWS_RECIPE_STAGE_TIMEOUTS_MS = {
  preflight: AWS_STAGE_TIMEOUTS_MS.preflight,
  createMainEnvironment: AWS_STAGE_TIMEOUTS_MS.createMainEnvironment,
  createSecondEnvironment: AWS_STAGE_TIMEOUTS_MS.createSecondEnvironment,
  ...AWS_FAILED_DEPLOY_TIMEOUTS_MS,
  // 29.9 and 30.1 minutes. The two databases stay the longest chain:
  // database, client, second database. The new services deploy beside it.
  deploy: 42 * MINUTE_MS,
  // 1.2 and 1.3 minutes. The probes run at the same time; the limit holds
  // the worst case of two waves on each pool.
  connectionCheck: 6 * MINUTE_MS,
  // 22.3 minutes. Radius deletes the app's resources in parallel, so the
  // longest delete sets the time, then each database's final snapshot check.
  deleteApplication: 34 * MINUTE_MS,
  // 6.4 and 6.5 minutes.
  deleteSecondEnvironment: AWS_STAGE_TIMEOUTS_MS.deleteSecondEnvironment,
  // 5.0 and 5.2 minutes.
  deleteMainEnvironment: AWS_STAGE_TIMEOUTS_MS.deleteMainEnvironment,
  leftovers: AWS_STAGE_TIMEOUTS_MS.leftovers,
  tokenRefresh: AWS_STAGE_TIMEOUTS_MS.tokenRefresh
} as const;

/**
 * The S3 case's stages, in the order they run. It skips the failed-deploy
 * stages: it runs only when dispatched by hand, and its blocked delete leaves
 * no room for them in the job.
 */
export const AWS_S3_CASE_TIMEOUTS_MS = {
  preflight: AWS_RECIPE_STAGE_TIMEOUTS_MS.preflight,
  createMainEnvironment: AWS_RECIPE_STAGE_TIMEOUTS_MS.createMainEnvironment,
  createSecondEnvironment: AWS_RECIPE_STAGE_TIMEOUTS_MS.createSecondEnvironment,
  deploy: AWS_RECIPE_STAGE_TIMEOUTS_MS.deploy,
  connectionCheck: AWS_RECIPE_STAGE_TIMEOUTS_MS.connectionCheck,
  // 48.3 minutes. Radius tries to delete a bucket with objects 21 times, 60
  // seconds apart, and fails after about 41 minutes
  // (radius-project/radius#14106). It deletes the app's other resources in
  // parallel in that time.
  deleteBlockedByBucket: 57 * MINUTE_MS,
  // 7.7 minutes. The retried delete removes only the emptied bucket, then the
  // stage checks each database's final snapshot.
  deleteApplication: 12 * MINUTE_MS,
  deleteSecondEnvironment: AWS_RECIPE_STAGE_TIMEOUTS_MS.deleteSecondEnvironment,
  deleteMainEnvironment: AWS_RECIPE_STAGE_TIMEOUTS_MS.deleteMainEnvironment,
  leftovers: AWS_RECIPE_STAGE_TIMEOUTS_MS.leftovers,
  tokenRefresh: AWS_RECIPE_STAGE_TIMEOUTS_MS.tokenRefresh
} as const;

/** One profile's stage limits. */
export function awsStageTimeouts(
  profile: AwsJourneyProfile
):
  | typeof AWS_STAGE_TIMEOUTS_MS
  | typeof AWS_RECIPE_STAGE_TIMEOUTS_MS
  | typeof AWS_S3_CASE_TIMEOUTS_MS {
  if (profile === "s3-case") return AWS_S3_CASE_TIMEOUTS_MS;
  return profile === "recipes" ?
      AWS_RECIPE_STAGE_TIMEOUTS_MS
    : AWS_STAGE_TIMEOUTS_MS;
}

/** The sum of one profile's stage limits. */
export function awsSerialTestTimeoutBudgetMs(
  profile: AwsJourneyProfile
): number {
  return Object.values(awsStageTimeouts(profile)).reduce(
    (total, limit) => total + limit,
    0
  );
}

// The app delete workflow took 11.2 and 11.3 minutes with one database.
export const AWS_APP_DELETE_TIMEOUT_MS = 20 * MINUTE_MS;
// With the recipe stage: OpenSearch's 16-minute delete, plus the workflow's
// 4 minutes to start and save its state. Its workflow took 20.9 minutes.
export const AWS_RECIPE_APP_DELETE_TIMEOUT_MS = 26 * MINUTE_MS;
// In the S3 case, the delete that fails: its workflow took 47.0 minutes,
// Radius's 41 minutes of retries and the workflow's start and state save.
// The stage keeps 3 minutes after it for the Retry Delete check and the
// bucket's reads.
export const AWS_BLOCKED_APP_DELETE_TIMEOUT_MS = 54 * MINUTE_MS;
// In the S3 case, the retry: a minute for the emptied bucket, plus the
// workflow's 4 minutes.
export const AWS_RETRIED_APP_DELETE_TIMEOUT_MS = 8 * MINUTE_MS;

// The SQL Server and RabbitMQ recipes each run a Pod that Radius doesn't wait
// for. Both start well before the deploy ends, so they get a short wait.
export const AWS_RECIPE_POD_WAIT_MS = 2 * MINUTE_MS;
export const AWS_RECIPE_POD_POLL_MS = 10_000;

/**
 * How long the app delete stage waits for the delete itself: the baseline's,
 * the recipe stage's, or in the S3 case, the retry after the bucket is
 * emptied.
 */
export function awsAppDeleteTimeoutMs(profile: AwsJourneyProfile): number {
  if (profile === "s3-case") return AWS_RETRIED_APP_DELETE_TIMEOUT_MS;
  return profile === "recipes" ?
      AWS_RECIPE_APP_DELETE_TIMEOUT_MS
    : AWS_APP_DELETE_TIMEOUT_MS;
}

// The fixture's managed services the connection check probes: its two
// databases.
export const AWS_CONNECTION_CHECK_SERVICES = 2;

// Teardown scales the node groups to zero while it waits for the run's
// workflows and reclaims its GitHub state: stopping a start still running,
// up to 15 minutes for an update still in progress, then the scale-down.
export const AWS_HOOK_TIMEOUT_MS = 20 * MINUTE_MS;

// Teardown never cancels a workflow run it started: a Radius deploy or delete
// cancelled part way leaves its resource "Updating" in the saved state, and
// every later change to it gets a 409. A whole app delete took 11 to 12.2
// minutes, so this lets one that just started finish, and leaves the rest of
// the hook for the release. A deploy takes 28 minutes, and the S3 case's
// blocked delete 47, so one still running is left to the cleanup workflow.
export const AWS_TEARDOWN_RUN_WAIT_MS = 15 * MINUTE_MS;

/** The AWS suite's share of the Cloud E2E job on the default harness. */
export function awsSuiteTimeoutMs(profile: AwsJourneyProfile): number {
  return awsSerialTestTimeoutBudgetMs(profile) + AWS_HOOK_TIMEOUT_MS;
}

// Node groups: an update at zero nodes, then the scale-up until the pool's
// nodes are Ready.
export const AWS_NODE_GROUP_ACTIVE_TIMEOUT_MS = 15 * MINUTE_MS;
// The whole start, every update and wait included, so it ends inside the
// preflight stage with time left for the checks before it.
export const AWS_NODE_GROUP_START_TIMEOUT_MS = 20 * MINUTE_MS;
export const AWS_NODE_READY_TIMEOUT_MS = 10 * MINUTE_MS;
export const AWS_NODE_POLL_MS = 15_000;

// IAM and EKS are eventually consistent, so a check that reads just after a
// write gets this long to see it, as the cleanup's leftover check does.
// https://docs.aws.amazon.com/IAM/latest/UserGuide/troubleshoot_general.html#troubleshoot_general_eventual-consistency
// https://docs.aws.amazon.com/eks/latest/userguide/pod-identities.html
export const AWS_SETTLE_MS = 2 * MINUTE_MS;
export const AWS_SETTLE_POLL_MS = 15_000;

// RDS: the final snapshot Cloud Control takes is ready in a few minutes.
export const AWS_SNAPSHOT_READY_TIMEOUT_MS = 20 * MINUTE_MS;
// How long the snapshot and the tags copied to it may take to show after the
// app delete.
export const AWS_SNAPSHOT_TAGS_SETTLE_MS = 5 * MINUTE_MS;
export const AWS_SNAPSHOT_GONE_TIMEOUT_MS = 10 * MINUTE_MS;
export const AWS_RDS_POLL_MS = 30_000;

// Connection probes run at the same time, a few per node pool: each may take
// this long to start, then this long to finish. The TCP connect gives up
// after its own timeout, which is what the isolated probe expects.
export const AWS_PROBE_START_TIMEOUT_MS = 90_000;
export const AWS_PROBE_RUN_TIMEOUT_MS = 30_000;
// The app role probe makes seven AWS CLI calls and two signed curl calls,
// each a second or two. Each AWS CLI call gets 5 seconds to connect and 15
// to answer.
export const AWS_IAM_PROBE_RUN_TIMEOUT_MS = 60_000;
export const AWS_PROBE_CONNECT_TIMEOUT_SECONDS = 10;
export const AWS_PROBE_POLL_MS = 5_000;
