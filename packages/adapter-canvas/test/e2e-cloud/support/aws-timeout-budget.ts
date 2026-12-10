// The AWS Cloud E2E suite's time limits, in one place so the local run's
// measurements change only this file. The comments give the local run's
// measured time; each limit leaves room for AWS being slower, within the
// suite's 200 minutes.
//
// The journey has two profiles. Without the recipe stage
// (support/aws-recipe-stage.ts) it deploys the two MySQL databases. With it,
// it also deploys every other aws-eks recipe service and runs the app delete
// that a bucket with objects fails.

const MINUTE_MS = 60_000;

/** The AWS journey's stages without the recipe stage, in the order they run. */
export const AWS_STAGE_TIMEOUTS_MS = {
  // 1.7 to 2.0 minutes with no version update. Holds the whole node group
  // start (AWS_NODE_GROUP_START_TIMEOUT_MS) and the preflight's settle wait;
  // scaling back to zero after a start that fails is the teardown's.
  preflight: 25 * MINUTE_MS,
  // 1.9 to 2.0 minutes each.
  createMainEnvironment: 6 * MINUTE_MS,
  createSecondEnvironment: 6 * MINUTE_MS,
  // 12.6 minutes with one database, most of it the RDS create. The second
  // database is a second RDS create after the client.
  deploy: 45 * MINUTE_MS,
  // 0.9 minutes for two databases, four probes. Each probe may take 2
  // minutes to start and run, one at a time.
  connectionCheck: 8 * MINUTE_MS,
  // 12.2 minutes with one database: the app delete, the RDS deletes it waits
  // on, then the snapshot deletes.
  deleteApplication: 28 * MINUTE_MS,
  // The second environment's delete workflow took 4.2 minutes.
  deleteSecondEnvironment: 10 * MINUTE_MS,
  // Not yet measured; also removes what the deploy left on the cluster.
  deleteMainEnvironment: 12 * MINUTE_MS,
  // Scales the node groups to zero, then reads everything the run made.
  leftovers: 6 * MINUTE_MS,
  // Reads what the deploy stage measured, so it never strands the app.
  tokenRefresh: 1 * MINUTE_MS
} as const;

/**
 * The stages with the recipe stage, in the order they run. Until a run with
 * the recipe stage measures them, the new limits come from each recipe's
 * own measured create and delete.
 */
export const AWS_RECIPE_STAGE_TIMEOUTS_MS = {
  preflight: AWS_STAGE_TIMEOUTS_MS.preflight,
  createMainEnvironment: AWS_STAGE_TIMEOUTS_MS.createMainEnvironment,
  createSecondEnvironment: AWS_STAGE_TIMEOUTS_MS.createSecondEnvironment,
  // 28.5 to 28.9 minutes with the two databases, which stay the longest
  // chain: database, client, second database. The new services deploy beside
  // it, the slowest being SQL Server and OpenSearch at 21 minutes, then the
  // container connected to all of them.
  deploy: 42 * MINUTE_MS,
  // The probes run at the same time rather than one after another.
  connectionCheck: 6 * MINUTE_MS,
  // Radius tries to delete a bucket with objects 21 times, 60 seconds apart,
  // and fails after about 41 minutes (radius-project/radius#14106). It
  // deletes the app's other resources in parallel in that time.
  deleteBlockedByBucket: 52 * MINUTE_MS,
  // The retried delete removes only the emptied bucket, then the stage
  // checks each database's final snapshot.
  deleteApplication: 12 * MINUTE_MS,
  deleteSecondEnvironment: AWS_STAGE_TIMEOUTS_MS.deleteSecondEnvironment,
  // 4.7 and 5.7 minutes.
  deleteMainEnvironment: 10 * MINUTE_MS,
  leftovers: AWS_STAGE_TIMEOUTS_MS.leftovers,
  tokenRefresh: AWS_STAGE_TIMEOUTS_MS.tokenRefresh
} as const;

/** The stage limits of one profile. */
export function awsStageTimeouts(
  recipeStage: boolean
): typeof AWS_STAGE_TIMEOUTS_MS | typeof AWS_RECIPE_STAGE_TIMEOUTS_MS {
  return recipeStage ? AWS_RECIPE_STAGE_TIMEOUTS_MS : AWS_STAGE_TIMEOUTS_MS;
}

/** The sum of one profile's stage limits. */
export function awsSerialTestTimeoutBudgetMs(recipeStage: boolean): number {
  return Object.values(awsStageTimeouts(recipeStage)).reduce(
    (total, limit) => total + limit,
    0
  );
}

// The app delete workflow took 11.2 and 11.3 minutes with one database.
export const AWS_APP_DELETE_TIMEOUT_MS = 20 * MINUTE_MS;
// With the recipe stage, the delete that fails: Radius's 41 minutes of
// retries and the workflow's 4 minutes to start and save its state.
export const AWS_BLOCKED_APP_DELETE_TIMEOUT_MS = 48 * MINUTE_MS;
// With the recipe stage, the retry: a minute for the bucket, plus the
// workflow's 4 minutes.
export const AWS_RETRIED_APP_DELETE_TIMEOUT_MS = 8 * MINUTE_MS;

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
// the hook for the release. A deploy takes 28 minutes, and a delete that a
// bucket blocks 46, so one still running is left to the cleanup workflow.
export const AWS_TEARDOWN_RUN_WAIT_MS = 15 * MINUTE_MS;

/** The AWS suite's share of the Cloud E2E job on the default harness. */
export function awsSuiteTimeoutMs(recipeStage: boolean): number {
  return awsSerialTestTimeoutBudgetMs(recipeStage) + AWS_HOOK_TIMEOUT_MS;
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

// Connection probes run one at a time: each may take this long to start,
// then this long to finish. The TCP connect gives up after its own timeout,
// which is what the isolated probe expects.
export const AWS_PROBE_START_TIMEOUT_MS = 90_000;
export const AWS_PROBE_RUN_TIMEOUT_MS = 30_000;
export const AWS_PROBE_CONNECT_TIMEOUT_SECONDS = 10;
export const AWS_PROBE_POLL_MS = 5_000;
