// The Playwright steps every cloud journey drives the canvas through: reading
// the canvas's own API from the page, submitting the environment form,
// waiting for an operation, deploying, and deleting a deployment or an
// environment. Each cloud's spec keeps its own assertions. The rules a step
// applies stay in the journey modules, behind unit tests.
//
// Every workflow a click dispatches is recorded in a WorkflowRunLedger, so
// teardown can wait for it, or leave the fixture alone when it couldn't find
// the run.
import { expect } from "@playwright/test";
import { expectSuccess, type CloudCommandPort } from "./cloud-command-port.js";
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
  quiesceOwnedWorkflowRuns,
  waitForDeploymentDeletion,
  withReadTimeout,
  readDeploymentRows,
  readDeployStatusSnapshot,
  readOptionalDispatchedWorkflowRunId,
  readWorkflowRunStatus,
  repositoryListingPath,
  requireDeploymentDeleted,
  requireWorkflowRunId,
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

/** The run of `workflow` that wasn't in `before`, once GitHub lists it. */
export async function discoverNewWorkflowRunId(
  commands: Pick<CloudCommandPort, "runGh">,
  repository: string,
  workflow: string,
  before: ReadonlySet<string>,
  readRunIds = () => listWorkflowRunIds(commands, repository, workflow)
): Promise<string> {
  let runId: string | undefined;
  await expect
    .poll(
      async () => {
        runId = findNewWorkflowRunId(before, await readRunIds());
        return runId;
      },
      {
        timeout: WORKFLOW_DISCOVERY_TIMEOUT_MS,
        intervals: [2_000]
      }
    )
    .not.toBeUndefined();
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
  await dispatch.track(() =>
    requireWorkflowRunId(finished.runUrl, input.repository)
  );
  return finished;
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
 * confirmation, and waits until the listing settles on its deletion. The
 * canvas must already be on the Deployments page.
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
  }
): Promise<void> {
  const { application, environment, repository, runs } = input;
  const deleteButton = page.locator(
    `.js-del-dep[data-app="${application}"][data-env="${environment}"]`
  );
  await expect(deleteButton).toBeVisible({ timeout: input.buttonTimeoutMs });
  await deleteButton.click();
  await page
    .getByRole("button", { name: "I want to delete this deployment" })
    .click();
  await page.getByRole("button", { name: /have read and understand/i }).click();
  await page
    .locator("#del-confirm-input")
    .fill(`${application}/${environment}`);
  const runsBefore = await listWorkflowRunIds(
    input.commands,
    repository,
    DELETE_DEPLOYMENT_WORKFLOW
  );

  const deleteResponse = pageOf(page).waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/delete-deployment" &&
      response.request().method() === "POST"
  );
  const dispatch = beginTrackedDispatch(runs);
  await page.locator("#del-confirm-btn").click();
  const response = await deleteResponse;
  const payload = (await response.json()) as unknown;
  expect(response.ok()).toBe(true);
  await dispatch.track(
    async () =>
      readOptionalDispatchedWorkflowRunId(payload, repository) ??
      (await discoverNewWorkflowRunId(
        input.commands,
        repository,
        DELETE_DEPLOYMENT_WORKFLOW,
        runsBefore
      ))
  );

  // A `delete-failed` row never disappears, so the wait settles on it
  // instead of running out the clock, and the failure names the run.
  const deletion = await waitForDeploymentDeletion(
    {
      // The browser cancels its request at the limit; the Node side bounds
      // the evaluate itself, in case the page stops answering.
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
    },
    { application, environment, timeoutMs: input.timeoutMs }
  );
  requireDeploymentDeleted(deletion, application, environment);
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
  const finished = readOperationSnapshot(
    await waitForTerminalOperation(page, operationId, input.operationTimeoutMs)
  );
  observer.record("operation", finished);
  await dispatch.track(() =>
    discoverNewWorkflowRunId(
      input.commands,
      input.repository,
      DELETE_ENVIRONMENT_WORKFLOW,
      runsBefore,
      () => observer.listRunIds(DELETE_ENVIRONMENT_WORKFLOW)
    )
  );
  expect(
    finished.state,
    `The delete-environment operation ended ${finished.state}: ${finished.error || "no error was reported."}`
  ).toBe("succeeded");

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
