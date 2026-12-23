// The Playwright steps every cloud journey drives the canvas through: reading
// the canvas's own API from the page, submitting the environment form,
// waiting for an operation, deploying, and deleting a deployment or an
// environment. Each cloud's spec keeps its own assertions. The rules a step
// applies stay in the journey modules, behind unit tests.
//
// Every workflow a click dispatches is recorded in a WorkflowRunLedger, so
// teardown can wait for it, or leave the fixture alone when it couldn't find
// the run.
import { expect, type Request, type Response } from "@playwright/test";
import { FORCED_DELETE_RESULT_PATH } from "../../../src/browser/force-delete.js";
import { expectSuccess, type CloudCommandPort } from "./cloud-command-port.js";
import { canvasPageUrl } from "./copilot-app-cdp.js";
import { pageOf, type CanvasTarget } from "./copilot-app-ui.js";
import {
  awaitRequestOrRefusal,
  parseJsonPayload,
  readOperationHttpResponse,
  readOperationId,
  readOperationSnapshot,
  type OperationHttpResponse,
  type OperationSnapshot
} from "./create-environment-journey.js";
import {
  DELETE_ENVIRONMENT_PATH,
  describeProblems,
  findDeleteEnvironmentSuccessProblems
} from "./delete-environment-journey.js";
import {
  acceptWorkflowCancellation,
  classifyDeploymentPresence,
  createTolerantProbe,
  DELETE_DEPLOYMENT_WORKFLOW,
  DELETE_ENVIRONMENT_WORKFLOW,
  findForcedDeleteProblems,
  isSettledDeleteClaimRefusal,
  quiesceOwnedWorkflowRuns,
  waitForDeploymentDeletion,
  withReadTimeout,
  readDeploymentRows,
  readDeployStatusSnapshot,
  readOptionalDispatchedWorkflowRunId,
  readWorkflowRunStatus,
  refuseForcedDelete,
  repositoryListingPath,
  requireDeploymentDeletion,
  requireWorkflowRunId,
  type DeletionWaitPort,
  type DeploymentDeletion,
  type DeployStatusSnapshot
} from "./deploy-journey.js";
import {
  findNewWorkflowRunId,
  readWorkflowRunIds
} from "./workflow-run-discovery.js";
import type { createWorkflowRunObserver } from "./workflow-run-observer.js";

export type WorkflowRunObserver = ReturnType<typeof createWorkflowRunObserver>;

const WORKFLOW_QUIESCENCE_TIMEOUT_MS = 10 * 60 * 1000;
const WORKFLOW_DISCOVERY_TIMEOUT_MS = 2 * 60 * 1000;
const WORKFLOW_DISCOVERY_INTERVAL_MS = 2_000;

/** The workflow runs this suite dispatched. */
export interface WorkflowRunLedger {
  readonly owned: Set<string>;
  // A dispatch whose run hasn't been found. Teardown then keeps the fixture's
  // state and lease, because a run it can't see may still be changing them.
  untracked: boolean;
}

export function createWorkflowRunLedger(): WorkflowRunLedger {
  return { owned: new Set(), untracked: false };
}

/** One dispatch whose workflow run the ledger doesn't own yet. */
export interface TrackedDispatch {
  /** Records the run `find` names. A failure leaves the dispatch untracked. */
  track(find: () => string | Promise<string>): Promise<string>;
}

/**
 * Marks the ledger untracked before a dispatch, so a failure anywhere after
 * the click, before the run is found, keeps the fixture's state and lease.
 * Naming the run restores the mark as it was, so a dispatch an earlier stage
 * never found stays untracked.
 */
export function beginTrackedDispatch(
  runs: WorkflowRunLedger,
  stageRunIds?: Set<string>
): TrackedDispatch {
  const earlier = runs.untracked;
  runs.untracked = true;
  return {
    async track(find) {
      const runId = await find();
      runs.owned.add(runId);
      stageRunIds?.add(runId);
      runs.untracked = earlier;
      return runId;
    }
  };
}

/** Runs `gh` and parses its JSON output. */
export async function runGhJson(
  commands: Pick<CloudCommandPort, "runGh">,
  args: readonly string[],
  context: string
): Promise<unknown> {
  return parseJsonPayload(
    expectSuccess(await commands.runGh(args), context).stdout,
    context
  );
}

/** One GET of the canvas's own API, from the page. */
export async function readCanvasJson(
  target: CanvasTarget,
  requestPath: string,
  timeoutMs?: number
): Promise<unknown> {
  return target.evaluate(
    async ({ path, timeout }) => {
      const response = await fetch(
        path,
        timeout === undefined ? {} : { signal: AbortSignal.timeout(timeout) }
      );
      return (await response.json()) as unknown;
    },
    { path: requestPath, timeout: timeoutMs }
  );
}

/** Polls `/api/operations/:id` until it is terminal and returns that payload. */
export async function waitForTerminalOperation(
  page: CanvasTarget,
  operationId: string,
  timeoutMs: number
): Promise<unknown> {
  const read = async (): Promise<unknown> =>
    readOperationHttpResponse(
      await page.evaluate(async (id) => {
        const response = await fetch(`/api/operations/${id}`);
        return {
          ok: response.ok,
          status: response.status,
          statusText: response.statusText,
          body: await response.text()
        };
      }, operationId)
    );
  await expect
    .poll(async () => readOperationSnapshot(await read()).terminal, {
      timeout: timeoutMs,
      intervals: [5_000]
    })
    .toBe(true);
  return read();
}

/**
 * Clicks Create Environment on a completed form and answers with the raw HTTP
 * response, or fails at once when the form refuses the click.
 */
export async function submitEnvironmentForm(
  page: CanvasTarget,
  refusalTimeoutMs: number
): Promise<OperationHttpResponse> {
  const createEnvironment = page.locator("#deploy-btn:not([disabled])");
  await expect(createEnvironment).toHaveText("Create Environment");
  const operationResponse = pageOf(page).waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/operations" &&
      response.request().method() === "POST"
  );
  // A form refusal (for example, a leaked environment that already owns the
  // namespace) sends no request. Fail on it at once rather than wait for the
  // whole test timeout.
  const formError = page.locator("#deploy-status.error");
  const refusal = formError
    .waitFor({ state: "visible", timeout: refusalTimeoutMs })
    .then(() => formError.innerText());
  await createEnvironment.click();
  const response = await awaitRequestOrRefusal(
    operationResponse,
    refusal,
    "Create Environment"
  );
  return {
    ok: response.ok(),
    status: response.status(),
    statusText: response.statusText(),
    body: await response.text()
  };
}

export async function listWorkflowRunIds(
  commands: Pick<CloudCommandPort, "runGh">,
  repository: string,
  workflow: string
): Promise<ReadonlySet<string>> {
  return readWorkflowRunIds(
    await runGhJson(
      commands,
      [
        "run",
        "list",
        "--repo",
        repository,
        "--workflow",
        workflow,
        "--event",
        "workflow_dispatch",
        "--limit",
        "100",
        "--json",
        "databaseId"
      ],
      `gh run list ${workflow}`
    )
  );
}

/**
 * GitHub's listings had no new run for the whole discovery window. Any other
 * discovery failure, such as a listing that failed, several new runs, or a
 * window cut short, says nothing about whether the dispatch made a run.
 */
export class WorkflowRunNotFoundError extends Error {}

/** The run of `workflow` that wasn't in `before`, once GitHub lists it. */
export async function discoverNewWorkflowRunId(
  commands: Pick<CloudCommandPort, "runGh">,
  repository: string,
  workflow: string,
  before: ReadonlySet<string>,
  options: {
    readonly readRunIds?: () => Promise<ReadonlySet<string>>;
    readonly timeoutMs?: number;
    readonly intervalMs?: number;
    readonly now?: () => number;
  } = {}
): Promise<string> {
  const readRunIds =
    options.readRunIds ??
    (() => listWorkflowRunIds(commands, repository, workflow));
  const timeoutMs = options.timeoutMs ?? WORKFLOW_DISCOVERY_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? WORKFLOW_DISCOVERY_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const started = now();
  let runId: string | undefined;
  let lastReadFoundNone = false;
  try {
    await expect
      .poll(
        async () => {
          lastReadFoundNone = false;
          runId = findNewWorkflowRunId(before, await readRunIds());
          lastReadFoundNone = runId === undefined;
          return runId;
        },
        { timeout: timeoutMs, intervals: [intervalMs] }
      )
      .not.toBeUndefined();
  } catch (error) {
    // The poll stops at its last read before the timeout, so the window ran
    // once it's within one interval of it. The test's own deadline can end
    // the poll sooner.
    if (!lastReadFoundNone || now() - started < timeoutMs - intervalMs)
      throw error;
    throw new WorkflowRunNotFoundError(
      `The ${workflow} dispatch did not produce a discoverable workflow run.`,
      { cause: error }
    );
  }
  if (!runId)
    throw new Error(
      `The ${workflow} dispatch did not produce a discoverable workflow run.`
    );
  return runId;
}

/**
 * Cancels every owned run still in flight and waits for each to finish. With
 * `letRunsFinish`, no run is cancelled: each gets until the deadline to
 * finish, and teardown fails naming the first one still running then.
 */
export async function waitForOwnedWorkflowRuns(
  commands: Pick<CloudCommandPort, "runGh">,
  repository: string,
  runIds: ReadonlySet<string>,
  options: { readonly letRunsFinish?: { readonly timeoutMs: number } } = {}
): Promise<void> {
  const deadline =
    Date.now() +
    (options.letRunsFinish?.timeoutMs ?? WORKFLOW_QUIESCENCE_TIMEOUT_MS);
  const status = async (runId: string) =>
    readWorkflowRunStatus(
      await runGhJson(
        commands,
        ["run", "view", runId, "--repo", repository, "--json", "status"],
        `gh run view ${runId}`
      )
    );
  await quiesceOwnedWorkflowRuns(runIds, {
    readStatus: status,
    neverCancel: options.letRunsFinish !== undefined,
    cancel: async (runId) => {
      acceptWorkflowCancellation(
        await commands.runGh([
          "api",
          "--method",
          "POST",
          `repos/${repository}/actions/runs/${runId}/cancel`
        ]),
        `gh api cancel workflow run ${runId}`
      );
    },
    waitUntilCompleted: async (runId) => {
      await expect
        .poll(() => status(runId), {
          timeout: Math.max(1, deadline - Date.now()),
          intervals: [5_000]
        })
        .toBe("completed");
    }
  });
}

export interface DeployInput {
  readonly repository: string;
  readonly application: string;
  readonly environment: string;
  readonly branch: string;
  // The app host's session runs on its own worktree branch, so it picks the
  // branch to deploy. The harness opens the canvas on that branch already.
  readonly selectBranch: boolean;
  readonly runs: WorkflowRunLedger;
  readonly stageRunIds: Set<string>;
  readonly observer: WorkflowRunObserver;
  readonly timeoutMs: number;
}

/**
 * Deploys from the Deployments page and waits until the deploy is terminal.
 * Answers with the terminal status, success or not; the caller decides which
 * it expected. The canvas must already be on the Deployments page.
 */
export async function deployThroughCanvas(
  page: CanvasTarget,
  input: DeployInput
): Promise<DeployStatusSnapshot> {
  const { runs, stageRunIds, observer } = input;
  await page.locator("#deploy-app-select").selectOption(input.application);
  await page.locator("#deploy-env-select").selectOption(input.environment);
  if (input.selectBranch)
    await page.locator("#deploy-branch-select").selectOption(input.branch);
  await expect(page.locator("#deploy-branch-select")).toHaveValue(input.branch);

  const deployResponse = pageOf(page).waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/deploy" &&
      response.request().method() === "POST"
  );
  const deployButton = page.locator("#deploy-now-btn:not([disabled])");
  await expect(deployButton).toHaveText("Deploy");
  const dispatch = beginTrackedDispatch(runs, stageRunIds);
  observer.record("dispatch", { workflow: "deploy", action: "click" });
  await deployButton.click();
  const response = await deployResponse;
  observer.record("dispatch", {
    workflow: "deploy",
    status: response.status()
  });
  expect(response.ok()).toBe(true);

  const trackedSnapshot = async (): Promise<DeployStatusSnapshot> => {
    const current = readDeployStatusSnapshot(
      await readCanvasJson(page, "/api/deploy-status")
    );
    if (current.runUrl)
      await dispatch.track(() =>
        requireWorkflowRunId(current.runUrl, input.repository)
      );
    return current;
  };

  await expect
    .poll(async () => (await trackedSnapshot()).terminal, {
      timeout: input.timeoutMs,
      intervals: [5_000]
    })
    .toBe(true);
  const finished = await trackedSnapshot();
  observer.record("operation", finished);
  await trackFinishedDeploy(dispatch, finished, input.repository);
  return finished;
}

/**
 * Owns a finished deploy's run. A failed deploy that reported no run stays
 * untracked, so the caller fails on the deploy's own error.
 */
export async function trackFinishedDeploy(
  dispatch: TrackedDispatch,
  finished: DeployStatusSnapshot,
  repository: string
): Promise<void> {
  if (!finished.succeeded && finished.runUrl === "") return;
  await dispatch.track(() => requireWorkflowRunId(finished.runUrl, repository));
}

/** Waits until the Deployments listing shows the application's deployment. */
export async function waitForDeploymentListed(
  page: CanvasTarget,
  input: {
    readonly repository: string;
    readonly application: string;
    readonly environment: string;
    readonly timeoutMs: number;
  }
): Promise<void> {
  const listing = repositoryListingPath(
    "/api/list-deployments",
    input.repository,
    true
  );
  // A listing answered while GitHub has not yet attached a status to the
  // deploy's own deployment record is a transient the canvas client absorbs,
  // not a failed deploy.
  const presence = createTolerantProbe(
    async () =>
      classifyDeploymentPresence(
        readDeploymentRows(await readCanvasJson(page, listing)),
        input.application,
        input.environment
      ).present
  );
  try {
    await expect
      .poll(presence.read, {
        timeout: input.timeoutMs,
        intervals: [5_000]
      })
      .toBe(true);
  } catch (error) {
    throw presence.explain(error);
  }
}

/**
 * Deletes one deployment from the Deployments page, through every
 * confirmation, and waits until the listing settles: on the deletion, or with
 * `expect: "failed"`, on a `delete-failed` row. The canvas must already be on
 * the Deployments page. A delete the canvas offers to force, or forces, fails
 * the step; only `forceDeleteDeploymentThroughCanvas` forces one. Answers the
 * delete's workflow run.
 */
export async function deleteDeploymentThroughCanvas(
  page: CanvasTarget,
  input: {
    readonly commands: Pick<CloudCommandPort, "runGh">;
    readonly repository: string;
    readonly application: string;
    readonly environment: string;
    readonly runs: WorkflowRunLedger;
    readonly buttonTimeoutMs: number;
    readonly timeoutMs: number;
    readonly expect?: "deleted" | "failed";
  }
): Promise<{ readonly runId: string; readonly deletion: DeploymentDeletion }> {
  const { application, environment, repository, runs } = input;
  const browser = pageOf(page);
  let forcedResultReads = 0;
  const countForcedResultReads = (request: Request) => {
    if (new URL(request.url()).pathname === FORCED_DELETE_RESULT_PATH)
      forcedResultReads += 1;
  };
  browser.on("request", countForcedResultReads);
  try {
    const deleteButton = page.locator(
      `.js-del-dep[data-app="${application}"][data-env="${environment}"]`
    );
    await expect(deleteButton).toBeVisible({ timeout: input.buttonTimeoutMs });
    await deleteButton.click();
    // On a `delete-failed` row the canvas asks the server first, and offers
    // to force only when it can prove a stuck resource.
    const confirm = page.getByRole("button", {
      name: "I want to delete this deployment"
    });
    const force = page.getByRole("button", {
      name: "Force delete",
      exact: true
    });
    await expect(confirm.or(force)).toBeVisible({
      timeout: input.buttonTimeoutMs
    });
    refuseForcedDelete(
      {
        forcePromptShown: await force.isVisible(),
        requestBodies: [],
        forcedResultReads
      },
      application,
      environment
    );
    await confirm.click();
    await page
      .getByRole("button", { name: /have read and understand/i })
      .click();
    await page
      .locator("#del-confirm-input")
      .fill(`${application}/${environment}`);
    const runsBefore = await listWorkflowRunIds(
      input.commands,
      repository,
      DELETE_DEPLOYMENT_WORKFLOW
    );

    const deleteResponse = browser.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/delete-deployment" &&
        response.request().method() === "POST"
    );
    const dispatch = beginTrackedDispatch(runs);
    await page.locator("#del-confirm-btn").click();
    const response = await deleteResponse;
    const payload = (await response.json()) as unknown;
    expect(response.ok()).toBe(true);
    const runId = await dispatch.track(
      async () =>
        readOptionalDispatchedWorkflowRunId(payload, repository) ??
        (await discoverNewWorkflowRunId(
          input.commands,
          repository,
          DELETE_DEPLOYMENT_WORKFLOW,
          runsBefore
        ))
    );
    refuseForcedDelete(
      {
        forcePromptShown: false,
        requestBodies: [response.request().postDataJSON() as unknown],
        forcedResultReads
      },
      application,
      environment
    );

    // A `delete-failed` row never disappears, so the wait settles on it
    // instead of running out the clock, and the failure names the run.
    const deletion = await waitForDeploymentDeletion(
      deletionWaitPort(page, repository),
      // A retry starts on the earlier delete's failed row.
      { application, environment, timeoutMs: input.timeoutMs, runId }
    );
    requireDeploymentDeletion(
      deletion,
      input.expect ?? "deleted",
      application,
      environment
    );
    refuseForcedDelete(
      { forcePromptShown: false, requestBodies: [], forcedResultReads },
      application,
      environment
    );
    return { runId, deletion };
  } finally {
    browser.off("request", countForcedResultReads);
  }
}

/** Reads the deployment listing from the page, as a delete waits on it. */
function deletionWaitPort(
  page: CanvasTarget,
  repository: string
): DeletionWaitPort {
  return {
    // The browser cancels its request at the limit; the Node side bounds the
    // evaluate itself, in case the page stops answering.
    readListing: (fresh, timeoutMs) =>
      withReadTimeout(
        () =>
          readCanvasJson(
            page,
            repositoryListingPath("/api/list-deployments", repository, fresh),
            timeoutMs
          ),
        timeoutMs,
        "the deployment listing"
      ),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  };
}

// The Deployments page shows this while it reads which recipe deployments a
// forced delete skipped, then replaces it with the list.
const CHECKING_SKIPPED = "Checking which recipe deployments Radius skipped";

/**
 * Forces the delete of a deployment whose last delete Radius refused because
 * it can't confirm what a failed recipe deployment created (#1301). The
 * canvas must already be on the deployed application's page, offering Retry
 * Delete. Clicks it, reads the force dialog, forces the delete (confirming
 * again past the one refusal a user meets after a refused delete), follows the
 * Deployments page until the deployment is gone and the page lists what
 * Radius skipped, then fails on anything that differs from a forced delete
 * of `deploymentId`. Only the force-delete case calls this. Answers the
 * forced delete's workflow run.
 */
export async function forceDeleteDeploymentThroughCanvas(
  page: CanvasTarget,
  input: {
    readonly commands: Pick<CloudCommandPort, "runGh">;
    readonly repository: string;
    readonly application: string;
    readonly environment: string;
    readonly deploymentId: string;
    readonly runs: WorkflowRunLedger;
    readonly buttonTimeoutMs: number;
    readonly timeoutMs: number;
  }
): Promise<string> {
  const { application, environment, repository, runs } = input;
  const browser = pageOf(page);
  const forcedResultRunUrls: string[] = [];
  const recordForcedResultRead = (request: Request) => {
    const url = new URL(request.url());
    if (url.pathname === FORCED_DELETE_RESULT_PATH)
      forcedResultRunUrls.push(url.searchParams.get("runUrl") ?? "");
  };
  browser.on("request", recordForcedResultRead);
  try {
    // Before the first click, so a failure from here on keeps the fixture's
    // state until the run is found.
    const dispatch = beginTrackedDispatch(runs);
    let dialogDeployments: string[] = [];
    let runsBefore: ReadonlySet<string> = new Set();
    let response: Response | undefined;
    // A forced delete right after a refused one, in the same canvas session,
    // is refused once with SETTLED_DELETE_CLAIM_REFUSAL, and the user confirms
    // again. Any other refusal, or a second one, fails the step.
    for (let attempt = 1; ; attempt += 1) {
      const dialog = page.locator("#env-confirm-modal");
      // The dialog only hides on close and keeps its text, so a second
      // attempt waits for it to close and open again before reading it.
      await expect(dialog).toBeHidden({ timeout: input.buttonTimeoutMs });
      await page.locator("#deployed-delete-btn").click();
      await expect(dialog).toBeVisible({ timeout: input.buttonTimeoutMs });
      await expect(dialog).toContainText("Force delete this deployment?");
      dialogDeployments = (
        await page.locator("#env-confirm-usage-list li").allTextContents()
      ).map((item) => item.trim());
      runsBefore = await listWorkflowRunIds(
        input.commands,
        repository,
        DELETE_DEPLOYMENT_WORKFLOW
      );
      const deleteResponse = browser.waitForResponse(
        (candidate) =>
          new URL(candidate.url()).pathname === "/api/delete-deployment" &&
          candidate.request().method() === "POST"
      );
      await page
        .getByRole("button", { name: "Force delete", exact: true })
        .click();
      response = await deleteResponse;
      if (response.ok()) break;
      // The page stays put on a refusal, so its body is still readable.
      const refusal = (await response.json().catch(() => undefined)) as unknown;
      if (
        attempt === 1 &&
        isSettledDeleteClaimRefusal(response.status(), refusal)
      )
        continue;
      throw new Error(
        `The forced delete's dispatch answered HTTP ${response.status()}${attempt > 1 ? " after the user confirmed again" : ""}: ${JSON.stringify(refusal)}`
      );
    }
    // The deployed page sends the browser to the Deployments page as soon as
    // the dispatch answers, which discards the response's body, so the run
    // URL is read from where that page gets it: its `run` query parameter.
    await page.waitForURL(/[?&]page=deploying&/, {
      timeout: input.buttonTimeoutMs
    });
    const runUrl = new URL(page.url()).searchParams.get("run") ?? "";
    const runId = await dispatch.track(async () =>
      runUrl === "" ?
        discoverNewWorkflowRunId(
          input.commands,
          repository,
          DELETE_DEPLOYMENT_WORKFLOW,
          runsBefore
        )
      : requireWorkflowRunId(runUrl, repository)
    );

    const deletion = await waitForDeploymentDeletion(
      deletionWaitPort(page, repository),
      { application, environment, timeoutMs: input.timeoutMs, runId }
    );
    requireDeploymentDeletion(deletion, "deleted", application, environment);
    const status = page.locator("#deploy-inline-status");
    const settled = async () => (await status.textContent()) ?? "";
    // The page lists what Radius skipped once it reads the run's result; a
    // page that never gets there is reported below with what it showed.
    await expect
      .poll(
        async () => {
          const text = await settled();
          return (
            text.includes("has been successfully deleted.") &&
            !text.includes(CHECKING_SKIPPED)
          );
        },
        { timeout: 2 * 60_000, intervals: [2_000] }
      )
      .toBe(true)
      .catch(() => undefined);
    const problems = findForcedDeleteProblems(
      {
        dialogDeployments,
        requestBody: response.request().postDataJSON() as unknown,
        runUrl,
        forcedResultRunUrls,
        status: (await settled()).replace(/\s+/g, " ").trim()
      },
      input.deploymentId,
      application,
      environment
    );
    if (problems.length > 0)
      throw new Error(
        describeProblems(
          problems,
          "The canvas didn't force the delete as expected:"
        )
      );
    return runId;
  } finally {
    browser.off("request", recordForcedResultRead);
  }
}

/**
 * Opens the deployed application's page and waits until it offers Retry
 * Delete, which it does only for a deployment whose last delete failed.
 */
export async function expectRetryDeleteOffered(
  page: CanvasTarget,
  input: {
    readonly application: string;
    readonly environment: string;
    readonly timeoutMs: number;
  }
): Promise<void> {
  await page.goto(
    canvasPageUrl(page.url(), "deployed", {
      environment: input.environment,
      application: input.application
    }),
    { waitUntil: "domcontentloaded" }
  );
  const button = page.locator("#deployed-delete-btn");
  await expect(button).toHaveText("Retry Delete", {
    timeout: input.timeoutMs
  });
  await expect(button).toBeEnabled();
}

/**
 * Whether a failed delete-environment operation failed because GitHub
 * answered the workflow dispatch with a server error. The product reports
 * `gh workflow run`'s own error, which reads "could not create workflow
 * dispatch event: HTTP 502: ...".
 */
export function isDispatchServerError(operationError: string): boolean {
  return /could not create workflow dispatch event: HTTP 5\d\d\b/.test(
    operationError
  );
}

/** One delete-environment operation, from the confirm click on. */
export interface EnvironmentDeletionAttempt {
  /** Waits until the operation is terminal. */
  waitForOperation(): Promise<OperationSnapshot>;
  /** Finds the run the dispatch made, against the snapshot before the click. */
  findRun(): Promise<string>;
  /** Clicks Retry Deletion and waits until the product accepts it. */
  retry(): Promise<void>;
}

/**
 * Settles a delete-environment operation and answers with its successful
 * snapshot. A failed operation fails with the product's own error. When the
 * dispatch got a GitHub server error and no run appeared, the deletion is
 * retried once, as the product tells users to. The ledger owns any run found,
 * and stays untracked otherwise. A retry that fails leaves it untracked too:
 * one run found can't account for both dispatches.
 */
export async function settleEnvironmentDeletion(
  dispatch: TrackedDispatch,
  attempt: EnvironmentDeletionAttempt
): Promise<OperationSnapshot> {
  const failure = (finished: OperationSnapshot, retried: boolean) =>
    `The delete-environment operation ended ${finished.state}${retried ? " after one retry" : ""}: ${finished.error || "no error was reported."}`;
  const first = await attempt.waitForOperation();
  if (first.state === "succeeded") {
    await dispatch.track(() => attempt.findRun());
    return first;
  }
  let discoveryError: unknown;
  try {
    await dispatch.track(() => attempt.findRun());
  } catch (error) {
    discoveryError = error;
  }
  if (
    !(discoveryError instanceof WorkflowRunNotFoundError) ||
    !isDispatchServerError(first.error)
  )
    throw new Error(
      failure(first, false),
      discoveryError === undefined ? undefined : { cause: discoveryError }
    );

  await attempt.retry();
  const second = await attempt.waitForOperation();
  if (second.state !== "succeeded") throw new Error(failure(second, true));
  await dispatch.track(() => attempt.findRun());
  return second;
}

/**
 * Deletes one environment from the Environments page, waits for the
 * operation, and checks the page reports the deletion and drops the row. The
 * canvas must already be on the Environments page.
 */
export async function deleteEnvironmentThroughCanvas(
  page: CanvasTarget,
  input: {
    readonly commands: Pick<CloudCommandPort, "runGh">;
    readonly repository: string;
    readonly environment: string;
    readonly runs: WorkflowRunLedger;
    readonly stageRunIds: Set<string>;
    readonly observer: WorkflowRunObserver;
    readonly operationTimeoutMs: number;
    readonly postconditionTimeoutMs: number;
  }
): Promise<OperationSnapshot> {
  const { environment, observer, runs } = input;
  // The row has to come from the product's own `/api/list-environments`.
  // Posting the delete directly would prove the route works while leaving an
  // environment the page cannot even see undeleted.
  const deleteButton = page.locator(
    `.js-delete-env[data-env="${environment}"]`
  );
  await expect(deleteButton).toBeVisible({
    timeout: input.postconditionTimeoutMs
  });
  await deleteButton.click();

  await expect(page.locator("#env-confirm-title")).toHaveText(
    "Delete environment?"
  );
  await expect(page.locator("#env-confirm-message")).toContainText(environment);

  const deleteResponse = pageOf(page).waitForResponse(
    (response) =>
      new URL(response.url()).pathname === DELETE_ENVIRONMENT_PATH &&
      response.request().method() === "POST"
  );
  const runsBefore = await observer.listRunIds(DELETE_ENVIRONMENT_WORKFLOW);
  const dispatch = beginTrackedDispatch(runs, input.stageRunIds);
  observer.record("dispatch", {
    workflow: DELETE_ENVIRONMENT_WORKFLOW,
    action: "confirm",
    runIdsBefore: [...runsBefore]
  });
  await page.locator("#env-confirm-ok").click();
  const response = await deleteResponse;
  const payload = (await response.json()) as unknown;
  const problems = findDeleteEnvironmentSuccessProblems({
    status: response.status(),
    payload,
    environmentName: environment
  });
  expect(
    problems,
    describeProblems(
      problems,
      "The product refused to delete a free environment:"
    )
  ).toEqual([]);

  const operationId = readOperationId(payload);
  observer.record("dispatch", { operationId, status: response.status() });
  const finished = await settleEnvironmentDeletion(dispatch, {
    waitForOperation: async () => {
      const snapshot = readOperationSnapshot(
        await waitForTerminalOperation(
          page,
          operationId,
          input.operationTimeoutMs
        )
      );
      observer.record("operation", snapshot);
      return snapshot;
    },
    findRun: () =>
      discoverNewWorkflowRunId(
        input.commands,
        input.repository,
        DELETE_ENVIRONMENT_WORKFLOW,
        runsBefore,
        { readRunIds: () => observer.listRunIds(DELETE_ENVIRONMENT_WORKFLOW) }
      ),
    retry: async () => {
      const retryPath = `/api/operations/${encodeURIComponent(operationId)}/retry/deletion`;
      const retryResponse = pageOf(page).waitForResponse(
        (candidate) =>
          new URL(candidate.url()).pathname === retryPath &&
          candidate.request().method() === "POST"
      );
      observer.record("dispatch", {
        workflow: DELETE_ENVIRONMENT_WORKFLOW,
        action: "retry",
        operationId
      });
      await page.locator("#env-progress-command-retry-deletion").click();
      const accepted = await retryResponse;
      observer.record("dispatch", {
        operationId,
        retryStatus: accepted.status()
      });
      if (!accepted.ok())
        throw new Error(
          `The product refused to retry the deletion with HTTP ${accepted.status()}: ${(await accepted.text()).trim() || "<empty body>"}`
        );
    }
  });

  // The browser must also observe the terminal operation and complete the
  // user-visible lifecycle rather than merely accepting the request.
  await expect(page.locator("#env-confirm-title")).toHaveText(
    "Environment deleted",
    { timeout: input.postconditionTimeoutMs }
  );
  await expect(page.locator("#env-confirm-message")).toContainText(
    `The environment "${environment}" was deleted.`
  );
  const environmentTable = page.locator("#env-table-body");
  await expect(environmentTable).not.toContainText("Loading environments…", {
    timeout: input.postconditionTimeoutMs
  });
  await expect(environmentTable).not.toContainText(
    "Could not load environments."
  );
  await expect(deleteButton).toHaveCount(0, {
    timeout: input.postconditionTimeoutMs
  });
  return finished;
}
