// The AWS Cloud E2E suite's time limits, in one place so the local run's
// measurements change only this file. The comments give the local run's
// measured time; each limit leaves room for AWS being slower, within the
// suite's 208 minutes.
//
// Each journey profile (support/aws-journey-profile.ts) has its own stage
// limits: the baseline's two MySQL databases, the recipe stage's every
// aws-eks recipe service, the recipe stage plus the S3 case, and the recipe
// stage with the force-delete case in place of the fixed redeploy.

import type { AwsJourneyProfile } from "./aws-journey-profile.js";

const MINUTE_MS = 60_000;

/** A limit, and the longest time it had to cover in the measured runs. */
export interface AwsMeasuredLimit {
  readonly ms: number;
  readonly measuredMs: number;
}

function limit(minutes: number, measuredMinutes: number): AwsMeasuredLimit {
  return { ms: minutes * MINUTE_MS, measuredMs: measuredMinutes * MINUTE_MS };
}

/**
 * A stage that waits on operations: the waits it passes to them, then a
 * reserve for the rest of the stage. Its limit is their sum, so cutting the
 * stage can't silently shorten a wait. Each wait is at least 1.4 times its
 * longest measured time, and the reserve at least 1.4 times the rest of the
 * stage's, in whole minutes.
 */
export interface AwsWaitingStage {
  readonly waits: Readonly<Record<string, AwsMeasuredLimit>>;
  readonly reserve: AwsMeasuredLimit;
}

function stageMs(stage: AwsWaitingStage): number {
  return Object.values(stage.waits).reduce(
    (total, wait) => total + wait.ms,
    stage.reserve.ms
  );
}

/**
 * The waits, each with its longest time in the measured runs: 48875317528
 * (recipe stage), 48949511319 (S3 case), and 49363037112 (baseline). A poll's
 * time is its step in the run's Playwright report. An app delete's is its
 * fixture workflow plus half a minute to dispatch it and see it listed.
 */
export const AWS_WAITS = {
  // 1.4 to 2.0 minutes; 1.97 at most (48875317528, main environment).
  environmentCreate: limit(3, 1.97),
  // The deploy that Kubernetes rejects: 6.60 (49363037112).
  failedDeploy: limit(10, 6.6),
  // The fixed redeploy: 6.27 (49363037112).
  fixedRedeploy: limit(9, 6.27),
  // Its ordinary delete: a 4.87-minute workflow (49363037112).
  fixedAppDelete: limit(8, 5.37),
  // The force-delete case's two deletes, each a delete workflow like the
  // fixed redeploy's ordinary delete: Radius refuses the first quickly, after
  // the control plane starts, and the forced one deletes a single resource.
  // Not yet measured, so each carries that delete's 5.37 (49363037112) until
  // the first force-delete run measures them.
  refusedAppDelete: limit(8, 5.37),
  forcedAppDelete: limit(8, 5.37),
  // The baseline's two MySQL databases: 27.94 (49363037112).
  deploy: limit(40, 27.94),
  // Every recipe service: 28.99 and 29.27 (48949511319, 48875317528).
  recipeDeploy: limit(41, 29.27),
  // The baseline's app delete: its workflow took 11 to 12.2 minutes in the
  // nightly runs, and 11.6 in 49363037112.
  appDelete: limit(20, 12.7),
  // With the recipe stage: a 20.9-minute workflow (48875317528), most of it
  // OpenSearch's 16-minute delete.
  recipeAppDelete: limit(30, 21.38),
  // The S3 case's delete that fails: a 47.0-minute workflow (48949511319),
  // Radius's 41 minutes of retries (radius-project/radius#14106) and the
  // workflow's start and state save. It can't get 1.4 times that inside the
  // 59 minutes a refreshed token lasts, so its stage gets 8 minutes over the
  // measured 48.3 instead (AWS_BLOCKED_DELETE_STAGE_MEASURED_MS).
  blockedAppDelete: limit(54, 47.53),
  // The S3 case's retry, which removes only the emptied bucket: a 6.3-minute
  // workflow (48949511319).
  retriedAppDelete: limit(10, 6.82),
  // Either environment's delete: 4.69 to 5.94 (49363037112, second
  // environment).
  environmentDelete: limit(9, 5.94)
} as const satisfies Record<string, AwsMeasuredLimit>;

/** The S3 case's blocked-delete stage took 48.3 minutes (48949511319). */
export const AWS_BLOCKED_DELETE_STAGE_MEASURED_MS = 48.34 * MINUTE_MS;

// The rest of each stage, measured the same way: its time less its waits.
// That is the canvas steps before an operation and the AWS, cluster, and
// GitHub reads after it.
const createEnvironment: AwsWaitingStage = {
  waits: { create: AWS_WAITS.environmentCreate },
  // 0.39 (49363037112), including the region scope read.
  reserve: limit(3, 0.39)
};
const deleteSecondEnvironment: AwsWaitingStage = {
  waits: { delete: AWS_WAITS.environmentDelete },
  // 1.02 (48875317528), including the main environment's verify run.
  reserve: limit(2, 1.02)
};
const deleteMainEnvironment: AwsWaitingStage = {
  waits: { delete: AWS_WAITS.environmentDelete },
  // 0.29 (all three runs).
  reserve: limit(1, 0.29)
};
const recipeDeploy: AwsWaitingStage = {
  waits: { deploy: AWS_WAITS.recipeDeploy },
  // 0.89 (48949511319): the RDS, Pod Identity, and recipe Pod reads.
  reserve: limit(2, 0.89)
};
const recipeDeleteApplication: AwsWaitingStage = {
  waits: { delete: AWS_WAITS.recipeAppDelete },
  // 0.88 (48875317528): each database's final snapshot check.
  reserve: limit(4, 0.88)
};

/**
 * The failed deploy, on the second environment right after it is created.
 * Every profile that runs it then removes its app with exactly one of the two
 * recoveries below.
 */
export const AWS_FAILED_DEPLOY_WAITING_STAGES = {
  failedDeploy: {
    waits: { deploy: AWS_WAITS.failedDeploy },
    // 0.81 (49363037112): two model swaps and reads of AWS and the cluster.
    reserve: limit(2, 0.81)
  }
} as const satisfies Record<string, AwsWaitingStage>;

/** The nightly's recovery: the fixed redeploy, then an ordinary delete. */
export const AWS_FIXED_REDEPLOY_WAITING_STAGES = {
  fixedRedeployAndDelete: {
    waits: {
      redeploy: AWS_WAITS.fixedRedeploy,
      delete: AWS_WAITS.fixedAppDelete
    },
    // 1.01 (49363037112): two model swaps, the Secret reads, and the reads
    // that show the delete left nothing in AWS.
    reserve: limit(2, 1.01)
  }
} as const satisfies Record<string, AwsWaitingStage>;

/** The force-delete case's recovery: a refused delete, then force. */
export const AWS_FORCE_DELETE_WAITING_STAGES = {
  forceDelete: {
    waits: {
      refusedDelete: AWS_WAITS.refusedAppDelete,
      forcedDelete: AWS_WAITS.forcedAppDelete
    },
    // Not yet measured: the fixed redeploy stage's 1.01 (49363037112) for the
    // reads that show the delete left nothing, plus the two delete runs' log
    // reads and the force dialog, about a minute more.
    reserve: limit(3, 2)
  }
} as const satisfies Record<string, AwsWaitingStage>;

/** Each profile's stages that wait on operations. */
const AWS_WAITING_STAGES = {
  baseline: {
    createMainEnvironment: createEnvironment,
    createSecondEnvironment: createEnvironment,
    ...AWS_FAILED_DEPLOY_WAITING_STAGES,
    ...AWS_FIXED_REDEPLOY_WAITING_STAGES,
    // 0.47 (49363037112): the RDS and Pod Identity reads.
    deploy: { waits: { deploy: AWS_WAITS.deploy }, reserve: limit(5, 0.47) },
    // 0.9 (49363037112): each database's final snapshot check.
    deleteApplication: {
      waits: { delete: AWS_WAITS.appDelete },
      reserve: limit(8, 0.9)
    },
    deleteSecondEnvironment,
    deleteMainEnvironment
  },
  recipes: {
    createMainEnvironment: createEnvironment,
    createSecondEnvironment: createEnvironment,
    ...AWS_FAILED_DEPLOY_WAITING_STAGES,
    ...AWS_FIXED_REDEPLOY_WAITING_STAGES,
    deploy: recipeDeploy,
    deleteApplication: recipeDeleteApplication,
    deleteSecondEnvironment,
    deleteMainEnvironment
  },
  "s3-case": {
    createMainEnvironment: createEnvironment,
    createSecondEnvironment: createEnvironment,
    deploy: recipeDeploy,
    // 0.81 (48949511319): the Retry Delete check and the bucket's reads.
    deleteBlockedByBucket: {
      waits: { delete: AWS_WAITS.blockedAppDelete },
      reserve: limit(3, 0.81)
    },
    // 0.90 (48949511319): each database's final snapshot check.
    deleteApplication: {
      waits: { delete: AWS_WAITS.retriedAppDelete },
      reserve: limit(2, 0.9)
    },
    deleteSecondEnvironment,
    deleteMainEnvironment
  },
  "force-delete-case": {
    createMainEnvironment: createEnvironment,
    createSecondEnvironment: createEnvironment,
    ...AWS_FAILED_DEPLOY_WAITING_STAGES,
    ...AWS_FORCE_DELETE_WAITING_STAGES,
    deploy: recipeDeploy,
    deleteApplication: recipeDeleteApplication,
    deleteSecondEnvironment,
    deleteMainEnvironment
  }
} as const satisfies Record<
  AwsJourneyProfile,
  Readonly<Record<string, AwsWaitingStage>>
>;

/** One profile's stages that wait on operations, keyed by stage. */
export function awsWaitingStages(
  profile: AwsJourneyProfile
): Readonly<Record<string, AwsWaitingStage>> {
  return AWS_WAITING_STAGES[profile];
}

/**
 * The failed deploy. A deploy or delete workflow takes about 5 minutes to
 * start its control plane and save its state; the secret itself takes
 * seconds.
 */
export const AWS_FAILED_DEPLOY_TIMEOUTS_MS = {
  failedDeploy: stageMs(AWS_FAILED_DEPLOY_WAITING_STAGES.failedDeploy)
} as const;

/** The fixed redeploy and its ordinary delete, right after the failed deploy. */
export const AWS_FIXED_REDEPLOY_TIMEOUTS_MS = {
  fixedRedeployAndDelete: stageMs(
    AWS_FIXED_REDEPLOY_WAITING_STAGES.fixedRedeployAndDelete
  )
} as const;

/** The refused delete and the forced one, right after the failed deploy. */
export const AWS_FORCE_DELETE_TIMEOUTS_MS = {
  forceDelete: stageMs(AWS_FORCE_DELETE_WAITING_STAGES.forceDelete)
} as const;

const baseline = AWS_WAITING_STAGES.baseline;
const recipes = AWS_WAITING_STAGES.recipes;
const s3Case = AWS_WAITING_STAGES["s3-case"];
const forceDeleteCase = AWS_WAITING_STAGES["force-delete-case"];

/** The baseline's stages, in the order they run. */
export const AWS_STAGE_TIMEOUTS_MS = {
  // 1.7 to 2.0 minutes with no version update. Holds the whole node group
  // start (AWS_NODE_GROUP_START_TIMEOUT_MS) and the preflight's settle wait;
  // scaling back to zero after a start that fails is the teardown's.
  preflight: 25 * MINUTE_MS,
  createMainEnvironment: stageMs(baseline.createMainEnvironment),
  createSecondEnvironment: stageMs(baseline.createSecondEnvironment),
  ...AWS_FAILED_DEPLOY_TIMEOUTS_MS,
  ...AWS_FIXED_REDEPLOY_TIMEOUTS_MS,
  deploy: stageMs(baseline.deploy),
  // 0.9 to 1.0 minutes for two databases, four probes. Each probe may take
  // 2 minutes to start and run; they run at the same time.
  connectionCheck: 6 * MINUTE_MS,
  deleteApplication: stageMs(baseline.deleteApplication),
  deleteSecondEnvironment: stageMs(baseline.deleteSecondEnvironment),
  deleteMainEnvironment: stageMs(baseline.deleteMainEnvironment),
  // 0.8 to 1.1 minutes: scales the node groups to zero, then reads everything
  // the run made, with up to 2 minutes for a read that lags a delete
  // (LEFTOVER_SETTLE_MS).
  leftovers: 4 * MINUTE_MS,
  // Reads what the deploy stage measured, so it never strands the app.
  tokenRefresh: 1 * MINUTE_MS
} as const;

/** The recipe stage's stages, in the order they run. */
export const AWS_RECIPE_STAGE_TIMEOUTS_MS = {
  preflight: AWS_STAGE_TIMEOUTS_MS.preflight,
  createMainEnvironment: stageMs(recipes.createMainEnvironment),
  createSecondEnvironment: stageMs(recipes.createSecondEnvironment),
  ...AWS_FAILED_DEPLOY_TIMEOUTS_MS,
  ...AWS_FIXED_REDEPLOY_TIMEOUTS_MS,
  // The two databases stay the longest chain: database, client, second
  // database. The new services deploy beside it.
  deploy: stageMs(recipes.deploy),
  // 1.2 and 1.3 minutes. The probes run at the same time; the limit holds
  // the worst case of two waves on each pool.
  connectionCheck: 6 * MINUTE_MS,
  // Radius deletes the app's resources in parallel, so the longest delete
  // sets the time, then each database's final snapshot check.
  deleteApplication: stageMs(recipes.deleteApplication),
  deleteSecondEnvironment: stageMs(recipes.deleteSecondEnvironment),
  deleteMainEnvironment: stageMs(recipes.deleteMainEnvironment),
  leftovers: AWS_STAGE_TIMEOUTS_MS.leftovers,
  tokenRefresh: AWS_STAGE_TIMEOUTS_MS.tokenRefresh
} as const;

/**
 * The S3 case's stages, in the order they run. It skips the failed deploy
 * and both recoveries: its blocked delete leaves no room for them in the job.
 */
export const AWS_S3_CASE_TIMEOUTS_MS = {
  preflight: AWS_RECIPE_STAGE_TIMEOUTS_MS.preflight,
  createMainEnvironment: stageMs(s3Case.createMainEnvironment),
  createSecondEnvironment: stageMs(s3Case.createSecondEnvironment),
  deploy: stageMs(s3Case.deploy),
  connectionCheck: AWS_RECIPE_STAGE_TIMEOUTS_MS.connectionCheck,
  // Radius tries to delete a bucket with objects 21 times, 60 seconds apart,
  // and fails after about 41 minutes (radius-project/radius#14106). It
  // deletes the app's other resources in parallel in that time.
  deleteBlockedByBucket: stageMs(s3Case.deleteBlockedByBucket),
  // The retried delete removes only the emptied bucket, then the stage
  // checks each database's final snapshot.
  deleteApplication: stageMs(s3Case.deleteApplication),
  deleteSecondEnvironment: stageMs(s3Case.deleteSecondEnvironment),
  deleteMainEnvironment: stageMs(s3Case.deleteMainEnvironment),
  leftovers: AWS_RECIPE_STAGE_TIMEOUTS_MS.leftovers,
  tokenRefresh: AWS_RECIPE_STAGE_TIMEOUTS_MS.tokenRefresh
} as const;

/**
 * The force-delete case's stages, in the order they run: the recipe stage's,
 * with the refused and forced deletes in place of the fixed redeploy.
 */
export const AWS_FORCE_DELETE_CASE_TIMEOUTS_MS = {
  preflight: AWS_RECIPE_STAGE_TIMEOUTS_MS.preflight,
  createMainEnvironment: stageMs(forceDeleteCase.createMainEnvironment),
  createSecondEnvironment: stageMs(forceDeleteCase.createSecondEnvironment),
  ...AWS_FAILED_DEPLOY_TIMEOUTS_MS,
  ...AWS_FORCE_DELETE_TIMEOUTS_MS,
  deploy: stageMs(forceDeleteCase.deploy),
  connectionCheck: AWS_RECIPE_STAGE_TIMEOUTS_MS.connectionCheck,
  deleteApplication: stageMs(forceDeleteCase.deleteApplication),
  deleteSecondEnvironment: stageMs(forceDeleteCase.deleteSecondEnvironment),
  deleteMainEnvironment: stageMs(forceDeleteCase.deleteMainEnvironment),
  leftovers: AWS_RECIPE_STAGE_TIMEOUTS_MS.leftovers,
  tokenRefresh: AWS_RECIPE_STAGE_TIMEOUTS_MS.tokenRefresh
} as const;

/** One profile's stage limits. */
export function awsStageTimeouts(
  profile: AwsJourneyProfile
):
  | typeof AWS_STAGE_TIMEOUTS_MS
  | typeof AWS_RECIPE_STAGE_TIMEOUTS_MS
  | typeof AWS_S3_CASE_TIMEOUTS_MS
  | typeof AWS_FORCE_DELETE_CASE_TIMEOUTS_MS {
  if (profile === "s3-case") return AWS_S3_CASE_TIMEOUTS_MS;
  if (profile === "force-delete-case") return AWS_FORCE_DELETE_CASE_TIMEOUTS_MS;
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

/** How long the deploy stage waits for the deploy itself. */
export function awsDeployWaitMs(profile: AwsJourneyProfile): number {
  return AWS_WAITING_STAGES[profile].deploy.waits.deploy.ms;
}

/**
 * How long the app delete stage waits for the delete itself: the baseline's,
 * the recipe stage's, or in the S3 case, the retry after the bucket is
 * emptied.
 */
export function awsAppDeleteTimeoutMs(profile: AwsJourneyProfile): number {
  return AWS_WAITING_STAGES[profile].deleteApplication.waits.delete.ms;
}

// The SQL Server and RabbitMQ recipes each run a Pod that Radius doesn't wait
// for. Both start well before the deploy ends, so they get a short wait.
export const AWS_RECIPE_POD_WAIT_MS = 2 * MINUTE_MS;
export const AWS_RECIPE_POD_POLL_MS = 10_000;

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
