// Every decision stages two and three make that is not a click.
//
// Stage two deploys the fixture repository's Radius application; stage three
// deletes that deployment. Both dispatch a workflow and then wait, so the risk
// they carry is not a wrong click — it is believing the wrong evidence.
//
// Two rules here exist for that reason alone:
//
// - `findDeployedApplicationProblems` refuses to accept a green workflow run as
//   proof of a deploy. `deployment-resolver.ts` derives the deployment row's
//   status entirely from the newest GitHub deployment record's run conclusion,
//   so a green run and a green row are one fact told twice. Only workloads
//   Radius rendered onto the target cluster prove the application landed.
// - `findSurvivingArtifactProblems` states stage three's contract as the
//   inverse of stage four's. `deployments.ts` is explicit that deleting a
//   deployment tears down the Radius application *while leaving the GitHub
//   Environment and its credentials intact*. Asserting that cloud state is gone
//   would be stage four written by mistake, and it would pass.
import { DELETE_FAILED_STATUS } from "@radius-project/core";
import {
  DELETE_APP_DISPATCHER_FILE,
  DELETE_AWS_FILE,
  DELETE_AZURE_FILE,
  DELETE_ENV_AWS_FILE,
  DELETE_ENV_AZURE_FILE,
  DELETE_ENV_DISPATCHER_FILE,
  DEPLOY_AWS_FILE,
  DEPLOY_AZURE_FILE,
  DEPLOY_DISPATCHER_FILE
} from "../../../src/infra.js";
import { RADIUS_WORKLOAD_KINDS } from "./radius-workload-kinds.js";
import { REQUIRED_DEFAULT_BRANCH_WORKFLOWS } from "./create-environment-journey.js";
import {
  CloudCommandError,
  expectSuccess,
  type CloudCommandResult
} from "./cloud-command-port.js";

/**
 * Workflow files `/api/deploy` must publish before it can dispatch.
 *
 * Imported from the product rather than restated, so renaming a dispatcher
 * breaks this list at compile time instead of at 2 a.m. against real cloud.
 */
export const REQUIRED_DEPLOY_WORKFLOWS: readonly string[] = [
  DEPLOY_DISPATCHER_FILE,
  DEPLOY_AZURE_FILE
];

/** Workflow files `/api/delete-deployment` must publish before it dispatches. */
export const REQUIRED_DELETE_WORKFLOWS: readonly string[] = [
  DELETE_APP_DISPATCHER_FILE,
  DELETE_AZURE_FILE
];

/** The workflow whose exact run must settle before fixture reclamation. */
export const DELETE_DEPLOYMENT_WORKFLOW = DELETE_APP_DISPATCHER_FILE;

/** The environment workflow whose run must settle before fixture reclamation. */
export const DELETE_ENVIRONMENT_WORKFLOW = DELETE_ENV_DISPATCHER_FILE;

/** Every workflow the complete lifecycle requires before its first dispatch. */
export const REQUIRED_LIFECYCLE_WORKFLOWS: readonly string[] = [
  ...REQUIRED_DEFAULT_BRANCH_WORKFLOWS,
  ...[
    ...REQUIRED_DEPLOY_WORKFLOWS,
    ...REQUIRED_DELETE_WORKFLOWS,
    DELETE_ENV_DISPATCHER_FILE,
    DELETE_ENV_AZURE_FILE
  ].map((file) => `.github/workflows/${file}`)
];

/**
 * The workflows the Azure journey requires on the default branch. With AWS on,
 * the canvas also publishes the AWS deploy and delete workflows, so requiring
 * them proves the run had AWS on.
 */
export function azureLifecycleWorkflows(awsOn: boolean): readonly string[] {
  if (!awsOn) return REQUIRED_LIFECYCLE_WORKFLOWS;
  return [
    ...REQUIRED_LIFECYCLE_WORKFLOWS,
    ...[DEPLOY_AWS_FILE, DELETE_AWS_FILE, DELETE_ENV_AWS_FILE].map(
      (file) => `.github/workflows/${file}`
    )
  ];
}

/**
 * Environment variables the Azure deploy and delete workflows read.
 *
 * The `RADIUS_STATE_*` three are not decoration. Both workflows restore and
 * persist the Radius control plane's state from an OCI archive, and without
 * them `rad startup` fails with "OCI archive repository is not configured"
 * before either workflow reaches `rad deploy` or `rad app delete`. A stage
 * three that checked only the seven Azure variables would report a healthy
 * Environment that cannot deploy again.
 */
export const REQUIRED_STATE_VARIABLES: readonly string[] = [
  "RADIUS_STATE_BACKEND",
  "RADIUS_STATE_REGISTRY",
  "RADIUS_STATE_ARCHIVE"
];

/** Every variable that must still be present after a deployment is deleted. */
export const REQUIRED_ENVIRONMENT_VARIABLES: readonly string[] = [
  "AZURE_CLIENT_ID",
  "AZURE_TENANT_ID",
  "AZURE_SUBSCRIPTION_ID",
  "AZURE_RESOURCE_GROUP",
  "AZURE_AKS_CLUSTER_NAME",
  "KUBERNETES_NAMESPACE",
  ...REQUIRED_STATE_VARIABLES
];

/**
 * The label Radius stamps on every workload it renders for an application.
 *
 * `radius-project/radius` `pkg/kubernetes/labels.go`. Matching on it is what
 * separates "Radius deployed this application" from "something exists in that
 * namespace" — the composite action pre-creates the namespace before `rad`
 * runs, so namespace occupancy alone proves nothing.
 */
export const RADIUS_APPLICATION_LABEL = "radapp.io/application";

/**
 * States `/api/deploy-status` reports once it will not change again.
 *
 * `"complete"`, not `"success"`: the overall deploy state and the per-resource
 * states use different vocabularies, and polling for `"success"` would wait out
 * the full timeout on a deploy that had already finished.
 */
export const TERMINAL_DEPLOY_STATES: readonly string[] = ["complete", "failed"];

/** The one terminal state that means the application was deployed. */
export const SUCCESSFUL_DEPLOY_STATE = "complete";

/** Builds a repository-scoped Canvas listing route without losing query flags. */
export function repositoryListingPath(
  route: "/api/list-applications" | "/api/list-deployments",
  repository: string,
  fresh = false
): string {
  return `${route}?repo=${encodeURIComponent(repository)}${fresh ? "&fresh=1" : ""}`;
}

export interface DeployStatusSnapshot {
  readonly status: string;
  readonly terminal: boolean;
  readonly succeeded: boolean;
  readonly active: boolean;
  readonly logs: readonly string[];
  readonly error: string;
  readonly errorKind: string;
  readonly runUrl: string;
}

/**
 * Narrows one `/api/deploy-status` poll.
 *
 * An unreadable payload fails immediately rather than counting as a
 * non-terminal state, so a route or schema regression reports itself instead of
 * becoming an unexplained timeout three quarters of an hour later.
 */
export function readDeployStatusSnapshot(
  payload: unknown
): DeployStatusSnapshot {
  const record = asRecord(payload);
  if (!record)
    throw new Error("The deploy status response was not a JSON object.");
  const status = record.status;
  if (typeof status !== "string" || status.trim() === "")
    throw new Error('The deploy status response carried no usable "status".');
  const trimmed = status.trim();
  return {
    status: trimmed,
    terminal: TERMINAL_DEPLOY_STATES.includes(trimmed),
    succeeded: trimmed === SUCCESSFUL_DEPLOY_STATE,
    active: record.active === true,
    logs: optionalStringArray(record.logs, "logs"),
    error: optionalText(record.error, "error"),
    errorKind: optionalText(record.errorKind, "errorKind"),
    runUrl: optionalText(record.deployRunUrl, "deployRunUrl")
  };
}

/**
 * Narrows `/api/list-applications`.
 *
 * The application's name comes from the product's own read of `app.bicep`,
 * which is the same file `rad deploy` reads — so this establishes *what to look
 * for* on the cluster, never *whether it is there*. The cluster answers that.
 */
export function readApplicationNames(payload: unknown): string[] {
  const record = asRecord(payload);
  rejectEndpointError(record, "application listing");
  const list = record?.applications;
  if (!Array.isArray(list))
    throw new Error(
      'The application listing carried no "applications" array, so the deploy target cannot be named.'
    );
  const names: string[] = [];
  for (const [index, entry] of list.entries()) {
    const item = asRecord(entry);
    const name = item?.name;
    if (typeof name !== "string" || name.trim() === "")
      throw new Error(
        `The application listing carried a malformed entry at index ${index}; every entry must have a usable "name".`
      );
    names.push(name.trim());
  }
  return names;
}

/**
 * The single application stage two deploys.
 *
 * The fixture repository holds exactly one `app.bicep`. Anything else means the
 * pin moved to a repository this journey was not written for, and deploying an
 * arbitrary one of several would make the run's meaning depend on listing order.
 */
export function requireSingleApplication(names: readonly string[]): string {
  if (names.length === 1) return names[0] as string;
  throw new Error(
    names.length === 0 ?
      "The fixture repository exposes no application to deploy. Stage two needs an app.bicep at the pinned commit."
    : `The fixture repository exposes ${names.length} applications (${names.join(", ")}); ` +
        "stage two is written for the single-application fixture and would otherwise depend on listing order."
  );
}

export interface DeploymentRow {
  readonly app: string;
  readonly environment: string;
  readonly status: string;
  readonly runUrl: string;
}

/** Narrows `/api/list-deployments`. */
export function readDeploymentRows(payload: unknown): DeploymentRow[] {
  const record = asRecord(payload);
  rejectEndpointError(record, "deployment listing");
  const diagnostics = record?.environmentDiagnostics;
  if (
    diagnostics !== undefined &&
    (!Array.isArray(diagnostics) || diagnostics.length > 0)
  )
    throw new Error(
      `The deployment listing carried environment diagnostics: ${JSON.stringify(diagnostics)}`
    );
  const list = record?.deployments;
  if (!Array.isArray(list))
    throw new Error(
      'The deployment listing carried no "deployments" array. An unreadable listing must not be ' +
        "mistaken for an empty one, because an empty one is how stage three proves the deployment is gone."
    );
  const rows: DeploymentRow[] = [];
  for (const [index, entry] of list.entries()) {
    const item = asRecord(entry);
    if (!item)
      throw new Error(
        `The deployment listing carried a malformed entry at index ${index}; every entry must be an object.`
      );
    if (typeof item.app !== "string" || typeof item.environment !== "string")
      throw new Error(
        `The deployment listing carried a malformed entry at index ${index}; "app" and "environment" must be strings.`
      );
    if (
      item.app === "" ||
      item.app.trim() !== item.app ||
      item.environment === "" ||
      item.environment.trim() !== item.environment
    )
      throw new Error(
        `The deployment listing carried a malformed entry at index ${index}; "app" and "environment" must be canonical non-empty strings.`
      );
    if (
      item.status !== undefined &&
      item.status !== null &&
      typeof item.status !== "string"
    )
      throw new Error(
        `The deployment listing carried a malformed "status" at index ${index}.`
      );
    if (
      item.runUrl !== undefined &&
      item.runUrl !== null &&
      typeof item.runUrl !== "string"
    )
      throw new Error(
        `The deployment listing carried a malformed "runUrl" at index ${index}.`
      );
    rows.push({
      app: item.app,
      environment: item.environment,
      status: typeof item.status === "string" ? item.status : "",
      runUrl: typeof item.runUrl === "string" ? item.runUrl : ""
    });
  }
  return rows;
}

export type DeploymentPresence =
  | { readonly present: false }
  | {
      readonly present: true;
      readonly status: string;
      readonly runUrl: string;
    };

/** Extracts an owned Actions run id without accepting another repository. */
export function requireWorkflowRunId(
  runUrl: string,
  repository: string
): string {
  const expectedPrefix = `https://github.com/${repository}/actions/runs/`;
  if (!runUrl.startsWith(expectedPrefix))
    throw new Error(
      `The lifecycle operation did not report a workflow run in ${repository}.`
    );
  const runId = runUrl.slice(expectedPrefix.length);
  if (!/^[1-9][0-9]*$/.test(runId))
    throw new Error(
      `The lifecycle operation reported an invalid workflow run URL: ${runUrl}`
    );
  return runId;
}

/** Reads the route's best-effort run URL without weakening malformed-value checks. */
export function readOptionalDispatchedWorkflowRunId(
  payload: unknown,
  repository: string
): string | undefined {
  const record = asRecord(payload);
  if (!record)
    throw new Error("The lifecycle dispatch response was not a JSON object.");
  if (record.runUrl === undefined || record.runUrl === "") return undefined;
  if (typeof record.runUrl !== "string")
    throw new Error(
      "The lifecycle dispatch response carried a malformed workflow run URL."
    );
  return requireWorkflowRunId(record.runUrl, repository);
}

/** Narrows `gh run view --json status` before teardown trusts it. */
export type WorkflowRunStatus =
  "completed" | "in_progress" | "pending" | "queued" | "requested" | "waiting";

const WORKFLOW_RUN_STATUSES: readonly WorkflowRunStatus[] = [
  "completed",
  "in_progress",
  "pending",
  "queued",
  "requested",
  "waiting"
];

export function readWorkflowRunStatus(payload: unknown): WorkflowRunStatus {
  const record = asRecord(payload);
  const status = record?.status;
  if (typeof status !== "string" || status.trim() === "")
    throw new Error(
      "The workflow run status response carried no usable status."
    );
  const trimmed = status.trim();
  if (!WORKFLOW_RUN_STATUSES.includes(trimmed as WorkflowRunStatus))
    throw new Error(
      `The workflow run status response carried an unknown status: ${trimmed}`
    );
  return trimmed as WorkflowRunStatus;
}

export interface WorkflowRunControlPort {
  readonly readStatus: (runId: string) => Promise<WorkflowRunStatus>;
  readonly cancel: (runId: string) => Promise<void>;
  readonly waitUntilCompleted: (runId: string) => Promise<void>;
  /**
   * Leave every run to finish rather than cancel it. A Radius deploy or delete
   * cancelled part way leaves its resource "Updating" in the saved state, and
   * every later change to it is refused with a 409.
   */
  readonly neverCancel?: boolean;
}

export function acceptWorkflowCancellation(
  result: CloudCommandResult,
  context: string
): void {
  if (result.timedOut) throw new CloudCommandError(context, result);
  if (
    result.code !== 0 &&
    result.stderr.includes("(HTTP 409)") &&
    result.stderr.includes(
      "Cannot cancel a workflow run that has not been queued yet."
    )
  ) {
    // The caller must still wait for terminal completion before cleanup.
    return;
  }
  expectSuccess(result, context);
}

/**
 * Stops every workflow this journey owns before destructive fixture cleanup.
 * With `neverCancel`, each run is waited on instead of cancelled.
 *
 * A cancellation can race with natural completion. Only that confirmed terminal
 * state permits cleanup to continue after the cancellation request fails.
 */
export async function quiesceOwnedWorkflowRuns(
  runIds: ReadonlySet<string>,
  port: WorkflowRunControlPort
): Promise<void> {
  for (const runId of runIds) {
    if ((await port.readStatus(runId)) === "completed") continue;
    if (port.neverCancel) {
      try {
        await port.waitUntilCompleted(runId);
      } catch (error) {
        throw new Error(
          `Workflow run ${runId} was still running, so it was left to finish rather than cancelled. ` +
            "The fixture keeps its state and lease for the cleanup workflow.",
          { cause: error }
        );
      }
      continue;
    }
    try {
      await port.cancel(runId);
    } catch (error) {
      if ((await port.readStatus(runId)) !== "completed") throw error;
      continue;
    }
    await port.waitUntilCompleted(runId);
  }
}

/**
 * Whether the listing still carries a row for one application and environment.
 *
 * Absence is the product's own completion signal for a delete: the resolver
 * drops the row once the newest deployment record is a successful delete run.
 * That makes it the right thing to *wait* on and the wrong thing to *believe*,
 * which is why stage three waits on this and then asserts the cluster.
 */
export function classifyDeploymentPresence(
  rows: readonly DeploymentRow[],
  application: string,
  environment: string
): DeploymentPresence {
  const match = rows.find(
    (row) =>
      row.app === application &&
      row.environment.toLowerCase() === environment.toLowerCase()
  );
  if (!match) return { present: false };
  return { present: true, status: match.status, runUrl: match.runUrl };
}

/**
 * Where one listing read puts a deployment delete that is in flight.
 *
 * Absence alone cannot drive the wait: the resolver keeps a row for a delete
 * whose run concluded without success and reports it as `delete-failed`. That
 * row will never disappear, so a wait on absence turns a failed delete into a
 * full-length timeout. `failed` settles the wait as soon as the product says so.
 */
export type DeploymentDeletion =
  | { readonly state: "deleting"; readonly status: string }
  | { readonly state: "deleted" }
  | {
      readonly state: "failed";
      readonly status: string;
      readonly runUrl: string;
    };

export function classifyDeploymentDeletion(
  presence: DeploymentPresence
): DeploymentDeletion {
  if (!presence.present) return { state: "deleted" };
  if (presence.status === DELETE_FAILED_STATUS)
    return {
      state: "failed",
      status: presence.status,
      runUrl: presence.runUrl
    };
  return { state: "deleting", status: presence.status };
}

/**
 * A `delete-failed` row stays from an earlier delete until GitHub records
 * the run of this one, so with `runId`, only a failure of that run settles
 * the wait. Any other is still deleting.
 */
export function classifyDeleteRunDeletion(
  deletion: DeploymentDeletion,
  runId: string | undefined
): DeploymentDeletion {
  if (deletion.state !== "failed" || runId === undefined) return deletion;
  return /\/actions\/runs\/(\d+)(?:\/|$)/.exec(deletion.runUrl)?.[1] === runId ?
      deletion
    : {
        state: "deleting",
        status: `${deletion.status} (from an earlier run, not ${runId})`
      };
}

export function isDeploymentDeletionSettled(
  deletion: DeploymentDeletion
): boolean {
  return deletion.state !== "deleting";
}

/**
 * Fails a settled wait that didn't end the way the caller expects, with the
 * status and run that explain it: the row gone, or a `delete-failed` row.
 */
export function requireDeploymentDeletion(
  deletion: DeploymentDeletion | undefined,
  expected: "deleted" | "failed",
  application: string,
  environment: string
): void {
  const subject = `The delete of deployment "${application}" in environment "${environment}"`;
  if (!deletion)
    throw new Error(`${subject} was never observed in the deployment listing.`);
  if (deletion.state === expected) return;
  if (deletion.state === "failed")
    throw new Error(
      `${subject} failed: the deployment listing reports status "${deletion.status}". ` +
        `Workflow run: ${deletion.runUrl || "<the listing reported no run URL>"}`
    );
  if (deletion.state === "deleted")
    throw new Error(
      `${subject} succeeded, but it was expected to fail and leave a "${DELETE_FAILED_STATUS}" row.`
    );
  throw new Error(
    `${subject} had not settled: the deployment listing still reports status "${deletion.status || "<empty>"}".`
  );
}

/** What the page did around one delete that would mean it was forced. */
export interface DeleteForceEvidence {
  // The canvas asked whether to force the delete instead of confirming it.
  readonly forcePromptShown: boolean;
  // The bodies of the POSTs to /api/delete-deployment.
  readonly requestBodies: readonly unknown[];
  // How often the page read a forced delete's result.
  readonly forcedResultReads: number;
}

/**
 * Throws when a delete was forced or about to be. Only the AWS force-delete
 * case's stage forces a delete, through its own helper: a forced delete drops
 * Radius's records of resources that may still exist, and the cleanup
 * workflow removes what an ordinary delete left.
 */
export function refuseForcedDelete(
  evidence: DeleteForceEvidence,
  application: string,
  environment: string
): void {
  const subject = `the delete of deployment "${application}" in environment "${environment}"`;
  const problems = [
    ...(evidence.forcePromptShown ?
      [
        `The canvas offered to force ${subject} instead of confirming an ordinary delete.`
      ]
    : []),
    ...(evidence.requestBodies.some((body) => asRecord(body)?.force === true) ?
      [`The canvas sent ${subject} as a forced delete.`]
    : []),
    ...(evidence.forcedResultReads > 0 ?
      [`The canvas read a forced delete's result for ${subject}.`]
    : [])
  ];
  if (problems.length > 0)
    throw new Error(
      `${problems.join(" ")} Only the force-delete case forces a delete; the Cloud E2E cleanup workflow removes what is left.`
    );
}

/**
 * What the canvas answers, with HTTP 409, to the first delete it gets after
 * one it started in the same session finished: it clears that delete's claim
 * and asks the user to confirm again (`application-delete-binding.ts`). A
 * user who forces a delete after a refused one sees it once.
 */
export const SETTLED_DELETE_CLAIM_REFUSAL =
  "The original delete workflow finished. Refresh the deployment and confirm again before sending a new request.";

/**
 * Whether a forced delete's dispatch answer is the one refusal a user meets
 * after a refused delete, and confirms again past.
 */
export function isSettledDeleteClaimRefusal(
  status: number,
  payload: unknown
): boolean {
  return (
    status === 409 && asRecord(payload)?.error === SETTLED_DELETE_CLAIM_REFUSAL
  );
}

/**
 * The start of the Deployments page's notice, after a forced delete, of the
 * failed recipe deployments Radius skipped (src/browser/force-delete.ts).
 */
export const FORCED_DELETE_SKIPPED_NOTICE =
  "Radius skipped, or may have skipped, cleanup for these failed recipe deployments";

/** What the canvas showed and sent while it forced one delete. */
export interface ForcedDeleteEvidence {
  // The recipe deployments the force dialog listed.
  readonly dialogDeployments: readonly string[];
  // The body of the POST to /api/delete-deployment.
  readonly requestBody: unknown;
  // The run URL the dispatch gave the Deployments page, or "" when none.
  readonly runUrl: string;
  // The `runUrl` of each forced-delete result the page read.
  readonly forcedResultRunUrls: readonly string[];
  // The Deployments page's inline status once the delete settled.
  readonly status: string;
}

/**
 * How a forced delete differs from one the canvas offered for the failed
 * deploy's recipe deployment, sent as forced, and then reported with that
 * deployment skipped (#1301).
 */
export function findForcedDeleteProblems(
  evidence: ForcedDeleteEvidence,
  deploymentId: string,
  application: string,
  environment: string
): string[] {
  const subject = `the forced delete of deployment "${application}" in environment "${environment}"`;
  return [
    ...(evidence.dialogDeployments.includes(deploymentId) ?
      []
    : [
        `The force dialog for ${subject} didn't list recipe deployment ${deploymentId}; it listed ${evidence.dialogDeployments.length > 0 ? evidence.dialogDeployments.join(", ") : "none"}.`
      ]),
    ...(asRecord(evidence.requestBody)?.force === true ?
      []
    : [`The canvas didn't send ${subject} with force.`]),
    ...(evidence.runUrl === "" ?
      [
        `The dispatch of ${subject} answered with no workflow run URL, so the canvas can't read which recipe deployments Radius skipped.`
      ]
    : evidence.forcedResultRunUrls.includes(evidence.runUrl) ? []
    : [
        `The canvas never read the result of ${subject} from run ${evidence.runUrl}.`
      ]),
    ...(evidence.status.includes("has been successfully deleted.") ?
      []
    : [
        `The Deployments page didn't report ${subject} as done: "${evidence.status}".`
      ]),
    ...((
      evidence.status.includes(FORCED_DELETE_SKIPPED_NOTICE) &&
      evidence.status.includes(deploymentId)
    ) ?
      []
    : [
        `The Deployments page didn't list recipe deployment ${deploymentId} as skipped by ${subject}: "${evidence.status}".`
      ])
  ];
}

// The canvas caches the listing for 15 seconds and drops the cache when a
// delete starts, so a slower poll would only add latency, and a faster one
// would only re-read the cache or repeat the fan-out the page already makes.
export const DELETION_POLL_INTERVAL_MS = 15_000;

export interface DeletionWaitPort {
  /**
   * Reads `/api/list-deployments`; `fresh` bypasses the canvas's cache. Must
   * reject once `timeoutMs` passes, so a stalled read can't outlast the wait.
   */
  readonly readListing: (fresh: boolean, timeoutMs: number) => Promise<unknown>;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

/**
 * Runs `read`, rejecting once `timeoutMs` passes. The signal aborts then, so
 * a read that can cancel stops, and the timer is cleared either way.
 */
export async function withReadTimeout<T>(
  read: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  what: string
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(
            new Error(
              `Reading ${what} took longer than ${Math.ceil(timeoutMs / 1000)} seconds.`
            )
          );
        }, timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Polls the cached listing until the delete settles, then confirms it with
 * one uncached read. Only that confirmation decides, so the poll costs no
 * more than the page's own: the cache read is free while the page keeps the
 * cache warm, and at most one fan-out per interval otherwise.
 */
export async function waitForDeploymentDeletion(
  port: DeletionWaitPort,
  input: {
    readonly application: string;
    readonly environment: string;
    readonly timeoutMs: number;
    readonly intervalMs?: number;
    // The delete's workflow run, when the row may show an earlier failure.
    readonly runId?: string;
  }
): Promise<DeploymentDeletion> {
  const intervalMs = input.intervalMs ?? DELETION_POLL_INTERVAL_MS;
  const deadline = port.now() + input.timeoutMs;
  const read = async (fresh: boolean) =>
    classifyDeleteRunDeletion(
      classifyDeploymentDeletion(
        classifyDeploymentPresence(
          readDeploymentRows(
            await port.readListing(fresh, Math.max(1, deadline - port.now()))
          ),
          input.application,
          input.environment
        )
      ),
      input.runId
    );
  let last: DeploymentDeletion | undefined;
  for (;;) {
    let failure = "";
    try {
      last = await read(false);
      if (isDeploymentDeletionSettled(last)) {
        last = await read(true);
        if (isDeploymentDeletionSettled(last)) return last;
      }
    } catch (error) {
      failure = describeProbeFailure(error);
    }
    if (port.now() + intervalMs > deadline) {
      const seen =
        last?.state === "deleting" ?
          ` The listing last reported status "${last.status || "<empty>"}".`
        : "";
      throw new Error(
        `The delete of deployment "${input.application}" in environment "${input.environment}" did not settle within ${Math.round(input.timeoutMs / 60_000)} minutes.${seen}` +
          (failure ? `\n  The last attempt failed with: ${failure}` : "")
      );
    }
    await port.sleep(intervalMs);
  }
}

/**
 * A probe that survives the transient failures the canvas itself survives.
 *
 * `/api/list-deployments` fans out over `gh`, and a deployment record exists
 * for a few seconds before GitHub attaches its first status — long enough for
 * the endpoint to answer with an `error` the resolver cannot attribute to a
 * workflow. The canvas client treats that answer as "stale, retry" and keeps
 * the rows it already has, so a journey that fails on the first one is
 * stricter than the product it is testing.
 *
 * `read` reports an unreadable answer as `undefined`, which no assertion
 * matches, so polling continues. `explain` then puts the last failure back into
 * a timeout, so a *persistent* error still fails with its own diagnostic rather
 * than as an unexplained timeout.
 */
export interface TolerantProbe<T> {
  readonly read: () => Promise<T | undefined>;
  readonly lastFailure: () => string;
  readonly explain: (error: unknown) => unknown;
}

export function createTolerantProbe<T>(
  probe: () => Promise<T>
): TolerantProbe<T> {
  let failure = "";
  return {
    read: async () => {
      try {
        const value = await probe();
        failure = "";
        return value;
      } catch (error) {
        failure = describeProbeFailure(error);
        return undefined;
      }
    },
    lastFailure: () => failure,
    explain: (error) =>
      failure ?
        new Error(
          `${describeProbeFailure(error)}\n  The last attempt failed with: ${failure}`,
          { cause: error }
        )
      : error
  };
}

function describeProbeFailure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The Kubernetes namespace Radius renders an application's workloads into.
 *
 * The fixture declares only `Radius.*` resource types, which are rendered by
 * recipes rather than by the legacy `Applications.Core` renderer. A recipe
 * writes its Kubernetes objects into `context.runtime.kubernetes.namespace`,
 * which is the environment namespace the user chose, so that namespace is what
 * the journey polls. Radius still reserves `<environment>-<application>` for
 * the application, but nothing is rendered into it, so asserting there would
 * both fail a healthy deploy and pass a delete that removed nothing.
 *
 * Every assertion is additionally scoped by `radapp.io/application`, so sharing
 * the namespace with unrelated workloads cannot make one application's
 * assertion pass on another's resources.
 */
export function deploymentNamespace(environmentNamespace: string): string {
  const namespace = requireName(
    environmentNamespace,
    "environment namespace"
  ).toLowerCase();
  // Kubernetes rejects a namespace longer than 63 characters outright, so an
  // over-long namespace is a deploy that never happens rather than one this
  // journey should sit and poll for.
  if (namespace.length > 63)
    throw new Error(
      `The deployment namespace "${namespace}" is ${namespace.length} characters; Kubernetes rejects ` +
        "anything longer than 63, so Radius could never have created it."
    );
  return namespace;
}

/** The label selector matching every workload Radius rendered for an app. */
export function radiusApplicationSelector(application: string): string {
  return `${RADIUS_APPLICATION_LABEL}=${requireName(
    application,
    "application name"
  ).toLowerCase()}`;
}

export { RADIUS_WORKLOAD_KINDS };

/** The `kubectl get` argument covering every rendered kind. */
export const RADIUS_WORKLOAD_RESOURCES = RADIUS_WORKLOAD_KINDS.join(",");

/**
 * The same set plus pods, for asserting a delete removed everything.
 *
 * A pod outliving its owner is a delete that half-finished, which is exactly
 * what the absence assertion exists to catch.
 */
export const RADIUS_RENDERED_RESOURCES = [
  ...RADIUS_WORKLOAD_KINDS,
  "pods"
].join(",");

// A Service or autoscaler has no replicas to become available, so readiness
// for those kinds is existence. Treating them as replica-bearing would fail a
// healthy deploy; an unrecognized kind stays replica-bearing so a new rendered
// kind is asserted rather than waved through.
// The `kind` of each resource type in RADIUS_WORKLOAD_KINDS.
const RENDERED_KINDS: Readonly<
  Record<(typeof RADIUS_WORKLOAD_KINDS)[number], string>
> = {
  deployments: "Deployment",
  statefulsets: "StatefulSet",
  daemonsets: "DaemonSet",
  services: "Service",
  horizontalpodautoscalers: "HorizontalPodAutoscaler"
};

/**
 * The workloads Radius rendered, dropping what a wider listing also returns:
 * the ReplicaSets and Pods controllers make, and ServiceAccounts. Only the
 * rendered kinds say whether an app is running; a Pod or ServiceAccount
 * carries no replica counts and would read as a workload desiring none.
 */
export function selectRenderedWorkloads(
  workloads: readonly KubernetesWorkload[]
): KubernetesWorkload[] {
  const rendered = new Set(Object.values(RENDERED_KINDS));
  return workloads.filter((workload) => rendered.has(workload.kind));
}

const NON_REPLICA_KINDS = new Set([
  "Service",
  "HorizontalPodAutoscaler",
  "Secret",
  "ConfigMap"
]);

export interface KubernetesWorkload {
  readonly kind: string;
  readonly name: string;
  readonly application: string;
  readonly desiredReplicas: number;
  readonly availableReplicas: number;
}

export function isKubernetesWorkloadReady(
  workload: KubernetesWorkload
): boolean {
  if (NON_REPLICA_KINDS.has(workload.kind)) return true;
  return (
    workload.desiredReplicas > 0 &&
    workload.availableReplicas >= workload.desiredReplicas
  );
}

/**
 * Narrows `kubectl get <kinds> -o json`.
 *
 * A malformed body throws. Reading it as "no workloads" would make stage two
 * report a failed deploy and stage three report a successful delete, from the
 * very same unreadable answer.
 *
 * A DaemonSet carries its counts on `status` rather than `spec.replicas`, so
 * its own fields are read; otherwise it would look like a workload desiring
 * zero replicas and never be asserted at all.
 */
export function readKubernetesWorkloads(
  payload: unknown
): KubernetesWorkload[] {
  const record = asRecord(payload);
  if (!record) throw new Error("The kubectl listing was not a JSON object.");
  const items = record.items;
  if (!Array.isArray(items))
    throw new Error('The kubectl listing carried no "items" array.');
  return items.map((entry, index) => {
    const item = asRecord(entry);
    if (!item)
      throw new Error(
        `The kubectl listing carried a non-object entry at index ${index}.`
      );
    const metadata = asRecord(item.metadata);
    const name = metadata?.name;
    if (typeof name !== "string" || name.trim() === "")
      throw new Error(
        `The kubectl listing carried an entry at index ${index} with no usable "metadata.name".`
      );
    const labels = asRecord(metadata?.labels);
    const application = labels?.[RADIUS_APPLICATION_LABEL];
    const spec = asRecord(item.spec);
    const status = asRecord(item.status);
    const kind = typeof item.kind === "string" ? item.kind.trim() : "";
    const daemonSet = kind === "DaemonSet";
    return {
      kind,
      name: name.trim(),
      application: typeof application === "string" ? application : "",
      desiredReplicas: countOf(
        daemonSet ? status?.desiredNumberScheduled : spec?.replicas
      ),
      availableReplicas: countOf(
        daemonSet ? status?.numberAvailable : status?.availableReplicas
      )
    };
  });
}

/** Narrows a generic `kubectl get ... -o json` listing to resource names. */
export function readKubernetesResourceNames(payload: unknown): string[] {
  const record = asRecord(payload);
  if (!record) throw new Error("The kubectl listing was not a JSON object.");
  const items = record.items;
  if (!Array.isArray(items))
    throw new Error('The kubectl listing carried no "items" array.');
  return items.map((entry, index) => {
    const item = asRecord(entry);
    if (!item)
      throw new Error(
        `The kubectl listing carried a non-object entry at index ${index}.`
      );
    const metadata = asRecord(item.metadata);
    const name = metadata?.name;
    if (typeof name !== "string" || name.trim() === "")
      throw new Error(
        `The kubectl listing carried an entry at index ${index} with no usable "metadata.name".`
      );
    const kind = item.kind;
    return typeof kind === "string" && kind.trim() !== "" ?
        `${kind.trim()}/${name.trim()}`
      : name.trim();
  });
}

export interface DeleteEnvironmentResponse {
  readonly status: number;
  readonly payload: unknown;
}

export interface RefusalInput extends DeleteEnvironmentResponse {
  readonly application: string;
  readonly environmentName: string;
  /** Whether the GitHub Environment still exists after the refused request. */
  readonly environmentExists: boolean;
}

/**
 * The refusal code `/api/delete-environment` returns while an app is deployed.
 */
export const APP_DEPLOYED_REFUSAL_CODE = "app-deployed";

/**
 * Everything wrong with how the product refused to delete a live environment.
 *
 * `environments.test.ts` already proves this guard with a faked
 * `resolveEnvDeployment`. What no hermetic test can prove is that a *real*
 * GitHub deployment record, written by a real deploy workflow, resolves to a
 * non-null active deployment — and that is the guard's actual input. A guard
 * that silently stopped recognising real deployments would keep passing every
 * unit test while deleting environments out from under running applications,
 * orphaning their cloud resources.
 */
export function findDeleteEnvironmentRefusalProblems(
  input: RefusalInput
): string[] {
  const problems: string[] = [];
  if (input.status !== 409)
    problems.push(
      `Deleting an environment with application "${input.application}" still deployed answered ${input.status}, ` +
        "not 409. The guard exists so a live deployment's cloud resources are never orphaned by an " +
        "environment delete; a non-409 means it did not recognise the deployment the previous stage created."
    );

  const record = asRecord(input.payload);
  if (!record) {
    problems.push("The refusal carried no JSON object to inspect.");
    return problems;
  }

  const code = record.code;
  if (code !== APP_DEPLOYED_REFUSAL_CODE)
    problems.push(
      `The refusal reported code ${JSON.stringify(code)} rather than "${APP_DEPLOYED_REFUSAL_CODE}", so the ` +
        "browser cannot tell this apart from an unrelated conflict and would not redirect to the deployment."
    );

  const message = typeof record.error === "string" ? record.error : "";
  if (message.trim() === "")
    problems.push("The refusal carried no error message to show the user.");
  else if (!message.includes(input.application))
    problems.push(
      `The refusal message does not name application "${input.application}", so it cannot tell the user what ` +
        `to delete first. It said: ${message}`
    );

  if (record.app !== input.application)
    problems.push(
      `The refusal named application ${JSON.stringify(record.app)} rather than "${input.application}", which is ` +
        "the name the redirect and the delete-deployment flow are both built from."
    );

  if (!input.environmentExists)
    problems.push(
      `GitHub Environment "${input.environmentName}" no longer exists after a refused delete. A guard that ` +
        "refuses and deletes anyway is worse than no guard."
    );

  return problems;
}

export interface DeployedApplicationInput {
  readonly application: string;
  readonly namespace: string;
  /** Whether the namespace itself exists on the target cluster. */
  readonly namespaceExists: boolean;
  readonly workloads: readonly KubernetesWorkload[];
}

/**
 * Everything wrong with what stage two left on the target cluster.
 *
 * Returned as a list rather than thrown one finding at a time, so a failure
 * report distinguishes "the workflow never reached the user's cluster" from
 * "it reached it and deployed nothing" from "it deployed something that cannot
 * run" — three different bugs that a single assertion would flatten into one.
 */
export function findDeployedApplicationProblems(
  input: DeployedApplicationInput
): string[] {
  const problems: string[] = [];
  if (!input.namespaceExists) {
    problems.push(
      `Namespace "${input.namespace}" does not exist on the target cluster, so the deploy never reached it. ` +
        "The workflow builds an ephemeral control plane inside the runner, so a green run that never connected " +
        "to the AKS cluster looks identical to a successful one from GitHub."
    );
    return problems;
  }

  const owned = input.workloads.filter(
    (workload) =>
      workload.application.toLowerCase() === input.application.toLowerCase()
  );
  if (owned.length === 0) {
    problems.push(
      `Namespace "${input.namespace}" carries no workload labelled ${RADIUS_APPLICATION_LABEL}=${input.application}. ` +
        (input.workloads.length === 0 ?
          "The namespace is empty, which is the state the composite action leaves it in when it pre-creates " +
          "the namespace and `rad deploy` then deploys nothing."
        : `It carries ${input.workloads.length} unrelated workload(s): ${input.workloads
            .map((workload) => `"${workload.name}"`)
            .join(", ")}.`)
    );
    return problems;
  }

  const unavailable = owned.filter(
    (workload) => !isKubernetesWorkloadReady(workload)
  );
  for (const workload of unavailable)
    problems.push(
      `Workload "${workload.name}" applied but has ${workload.availableReplicas} available replica(s) of ` +
        `${workload.desiredReplicas} desired, so the application was rendered but never ran.`
    );
  return problems;
}

export interface SurvivingArtifactsInput {
  /** The GitHub Environment stage one created. */
  readonly environmentName: string;
  readonly environmentExists: boolean;
  /** The exact variables stage one observed after environment creation. */
  readonly expectedVariables: ReadonlyMap<string, string>;
  /** Its variables, as GitHub reports them after the delete. */
  readonly variables: ReadonlyMap<string, string>;
  /** The `appId` observed before the delete, and the one observed after. */
  readonly appIdBefore: string;
  readonly appIdAfter: string;
  /** Federated credential subjects still present on the application. */
  readonly federatedSubjects: readonly string[];
  readonly expectedFederatedSubjects: readonly string[];
  /** Workloads still labelled for the application on the target cluster. */
  readonly remainingWorkloads: readonly KubernetesWorkload[];
}

/**
 * Everything stage three broke that it was required to leave alone.
 *
 * This is the inverse of stage four, deliberately. `deployments.ts` states that
 * deleting a deployment leaves the GitHub Environment and its credentials
 * intact; if the product ever started tearing them down here, every subsequent
 * deploy into that environment would fail for a reason nobody would trace back
 * to a delete. The one thing that must be gone is the Radius application's
 * workloads.
 */
export function findSurvivingArtifactProblems(
  input: SurvivingArtifactsInput
): string[] {
  const problems: string[] = [];

  if (!input.environmentExists)
    problems.push(
      `GitHub Environment "${input.environmentName}" no longer exists. Deleting a deployment must tear down ` +
        "the Radius application only; removing the environment is the delete-environment journey's job."
    );
  else
    for (const name of REQUIRED_ENVIRONMENT_VARIABLES) {
      const expected = input.expectedVariables.get(name);
      if (expected === undefined)
        problems.push(
          `Stage one did not record environment variable ${name}, so its survival cannot be proved.`
        );
    }
  if (input.environmentExists)
    for (const [name, expected] of input.expectedVariables) {
      const value = input.variables.get(name);
      if (value === undefined)
        problems.push(
          `Environment variable ${name} was removed by the delete; the environment can no longer deploy.`
        );
      else if (value !== expected)
        problems.push(
          `Environment variable ${name} changed across the delete; the surviving environment no longer matches ` +
            "the configuration stage one proved."
        );
    }

  if (input.appIdAfter.trim() === "")
    problems.push(
      `The Entra application (appId ${input.appIdBefore}) no longer exists. Deleting a deployment must not ` +
        "touch the identity the environment authenticates with."
    );
  else if (
    input.appIdAfter.trim().toLowerCase() !==
    input.appIdBefore.trim().toLowerCase()
  )
    problems.push(
      `The Entra application changed from ${input.appIdBefore} to ${input.appIdAfter} across the delete, ` +
        "so the environment's AZURE_CLIENT_ID now names an application that did not exist when it was written."
    );

  const present = new Set(input.federatedSubjects);
  for (const subject of input.expectedFederatedSubjects)
    if (!present.has(subject))
      problems.push(
        `Federated credential subject "${subject}" was removed by the delete; workflows in this environment ` +
          "can no longer exchange a GitHub token for an Azure one."
      );

  for (const workload of input.remainingWorkloads)
    problems.push(
      `Workload "${workload.name}" is still labelled for the application after the delete, so the Radius ` +
        "application was not torn down."
    );

  return problems;
}

/** A reviewable explanation of a deploy that did not reach `complete`. */
export function describeDeployFailure(
  snapshot: DeployStatusSnapshot,
  logs: readonly string[]
): string {
  const tail = logs.slice(-20);
  return (
    `The deploy finished in state "${snapshot.status}"` +
    (snapshot.errorKind ? ` (${snapshot.errorKind})` : "") +
    (snapshot.error ? `: ${snapshot.error}` : ".") +
    (snapshot.runUrl ? `\nWorkflow run: ${snapshot.runUrl}` : "") +
    (tail.length === 0 ?
      "\nThe deploy produced no log lines at all."
    : `\nLast ${tail.length} log line(s):\n${tail
        .map((line) => `  ${line}`)
        .join("\n")}`)
  );
}

/** Renders a problem list as one failure message, or empty when there is none. */
export function describeProblems(
  headline: string,
  problems: readonly string[]
): string {
  if (problems.length === 0) return "";
  return (
    `${headline}\n` + problems.map((problem) => `  - ${problem}`).join("\n")
  );
}

function optionalText(value: unknown, field: string): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string")
    throw new Error(
      `The deploy status response carried a non-string "${field}".`
    );
  return value;
}

function rejectEndpointError(
  record: Record<string, unknown> | undefined,
  endpoint: string
): void {
  const error = record?.error;
  if (error === undefined || error === null || error === "") return;
  if (typeof error !== "string")
    throw new Error(`The ${endpoint} carried a non-string "error".`);
  throw new Error(`The ${endpoint} failed: ${error}`);
}

function optionalStringArray(value: unknown, field: string): readonly string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value))
    throw new Error(
      `The deploy status response carried a non-array "${field}".`
    );
  const strings: string[] = [];
  for (const [index, entry] of value.entries())
    if (typeof entry !== "string")
      throw new Error(
        `The deploy status response carried a non-string "${field}" entry at index ${index}.`
      );
    else strings.push(entry);
  return strings;
}

function countOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function requireName(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed === "")
    throw new Error(`The ${label} is empty, so no cluster probe can be built.`);
  return trimmed;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  return value as Record<string, unknown>;
}
