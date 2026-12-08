// The AWS Cloud E2E suite's time limits, in one place so the local run's
// measurements change only this file. The comments give the local run's
// measured time; each limit leaves room for AWS being slower, within the
// suite's 180 minutes.

const MINUTE_MS = 60_000;

/** The AWS journey's stages, in the order they run. */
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

export const AWS_SERIAL_TEST_TIMEOUT_BUDGET_MS = Object.values(
  AWS_STAGE_TIMEOUTS_MS
).reduce((total, limit) => total + limit, 0);

// The app delete workflow took 11.2 and 11.3 minutes with one database.
export const AWS_APP_DELETE_TIMEOUT_MS = 20 * MINUTE_MS;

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
// the hook for the release. A deploy takes 28 minutes, so one still running
// is left to the cleanup workflow.
export const AWS_TEARDOWN_RUN_WAIT_MS = 15 * MINUTE_MS;

/** The AWS suite's share of the Cloud E2E job on the default harness. */
export const AWS_SUITE_TIMEOUT_MS =
  AWS_SERIAL_TEST_TIMEOUT_BUDGET_MS + AWS_HOOK_TIMEOUT_MS;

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
