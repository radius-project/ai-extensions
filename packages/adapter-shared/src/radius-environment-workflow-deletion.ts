import {
  DELETE_ENV_DISPATCHER_FILE,
  WORKFLOW_READ_LIMITS,
  classifyCompletedDeleteEnvRun,
  shouldRetryWithKeyringCredential,
  verifyWorkflowFilesMatchSource,
  type GhCommandResult,
  type RadiusEnvDeletionOutcome,
  type WorkflowRunDetail
} from "@radius-project/core";
import { azureOnlyDeleteWorkflows } from "./delete-workflow-templates.js";
import { createWorkflowReadSession } from "./workflow-read-budget.js";
import type { WorkflowReadRequest } from "./workflow-reads.js";

export interface RadiusEnvironmentWorkflowDeletionDependencies {
  // The delete dispatcher and every provider workflow it `uses:`.
  readonly workflowFiles: readonly string[];
  ensureWorkflowsCurrent(
    repo: string,
    environment: string,
    provider: string,
    only: string[]
  ): Promise<{ created: string[] }>;
  generateDeleteWorkflow(environment: string): Promise<Record<string, string>>;
  getDefaultBranch(repo: string): Promise<string | null>;
  fetchFileFromRepo(
    repo: string,
    path: string,
    branch: string
  ): Promise<string | null>;
  // `gh` with a 30s timeout. Resolves, never rejects, on a non-zero exit.
  runGh(
    args: string[],
    options?: { env?: NodeJS.ProcessEnv }
  ): Promise<GhCommandResult>;
  // The live process environment, read when a dispatch fails.
  readonly processEnv: NodeJS.ProcessEnv;
  findWorkflowRun(
    repo: string,
    workflowFile: string,
    sinceMs: number,
    knownId: null,
    executor: undefined,
    afterRunId: undefined,
    correlationId: string
  ): Promise<number | string | null>;
  getRunDetail(
    repo: string,
    runId: number | string,
    executor: undefined,
    request: WorkflowReadRequest
  ): Promise<
    | (Pick<WorkflowRunDetail, "status" | "conclusion"> &
        Partial<Pick<WorkflowRunDetail, "steps">>)
    | null
  >;
  sleep(milliseconds: number): Promise<void>;
  now(): number;
  random(): number;
  errorMessage(error: unknown): string;
}

// Dispatch the just-committed delete-environment workflow and wait for its run
// to finish. Tearing down the Radius environment needs cluster access, so it
// runs on the ephemeral control plane the workflow spins up (authenticating with
// the environment's still-present federated credential — hence this must run
// before the credential is removed). Best-effort: a dispatch or run failure is
// reported as a `failed` outcome the runner records as a warning, never a throw.
export function createRadiusEnvironmentWorkflowDeletion(
  dependencies: RadiusEnvironmentWorkflowDeletionDependencies
): (
  input: { repo: string; environment: string; provider?: string },
  onHeartbeat?: () => void | Promise<void>
) => Promise<RadiusEnvDeletionOutcome> {
  return async (
    { repo, environment, provider },
    onHeartbeat
  ): Promise<RadiusEnvDeletionOutcome> => {
    const workflowFiles = [...dependencies.workflowFiles];
    const sync = await dependencies.ensureWorkflowsCurrent(
      repo,
      environment,
      "",
      workflowFiles
    );
    // Committing the workflows is best-effort and can silently no-op (a protected
    // branch, or an exception `ensureWorkflowsCurrent` swallows), and the delete
    // dispatcher `uses:` the reusable provider file that carries the "no deployed
    // applications" safety guard. `gh workflow run` resolves BOTH files from the
    // default branch, so before dispatching we read BOTH back from that branch and
    // confirm they match the packaged source. Any file that is missing, stale, or
    // unreadable stops the deletion here — a stale provider means a stale guard,
    // and dispatching against it could tear down an environment that still has
    // deployed applications. (The narrow `sync.failed` list only names files whose
    // commit definitely failed; the read-back is the authoritative gate because it
    // also catches a swallowed sync exception that reports no failure at all.)
    let expectedDeleteWorkflows: Record<string, string>;
    try {
      expectedDeleteWorkflows =
        await dependencies.generateDeleteWorkflow(environment);
    } catch (error) {
      return {
        outcome: "failed",
        detail: `Could not build the delete-environment workflow templates to verify them: ${dependencies.errorMessage(
          error
        )}`
      };
    }
    const verify = (
      files: readonly string[],
      expected: Readonly<Record<string, string>>
    ) =>
      verifyWorkflowFilesMatchSource(
        files.map((file) => ({
          file,
          path: `.github/workflows/${file}`,
          expected: expected[file] || ""
        })),
        {
          defaultBranch: async () =>
            (await dependencies.getDefaultBranch(repo)) || "",
          readFile: (path, branch) =>
            dependencies.fetchFileFromRepo(repo, path, branch),
          errorMessage: dependencies.errorMessage
        }
      );
    let workflowVerification = await verify(
      workflowFiles,
      expectedDeleteWorkflows
    );
    // An Azure environment can still be deleted by the workflows a release
    // before AWS committed, so a protected branch needs no update for it.
    if (!workflowVerification.ok && provider === "azure") {
      const azureOnly = azureOnlyDeleteWorkflows(expectedDeleteWorkflows);
      const azureOnlyVerification = await verify(
        workflowFiles.filter((file) => Object.hasOwn(azureOnly, file)),
        azureOnly
      );
      if (azureOnlyVerification.ok)
        workflowVerification = azureOnlyVerification;
    }
    if (!workflowVerification.ok) {
      return {
        outcome: "failed",
        detail: `${workflowVerification.detail} Radius did not start the deletion of "${environment}" in ${repo}.`
      };
    }
    const ghWorkflow = async (args: string[]): Promise<GhCommandResult> => {
      const first = await dependencies.runGh(args);
      if (first.code === 0) return first;
      const env = dependencies.processEnv;
      // Dispatching a workflow requires the `workflow` scope, which an injected
      // GH_TOKEN often lacks. Retry with it stripped ONLY when that fallback is
      // safe: the failure positively names the missing scope, and the dispatch did
      // not time out. A timed-out (or otherwise killed) dispatch may already have
      // been accepted by GitHub, so re-running it would start the destructive
      // delete workflow a SECOND time; and the retry runs as whichever account the
      // keyring holds, so it must never be entered on an unknown failure.
      const retryAllowed = shouldRetryWithKeyringCredential({
        stderr: first.stderr,
        timedOut: first.timedOut === true,
        hasInjectedToken: Boolean(
          env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim()
        )
      });
      if (!retryAllowed) return first;
      const fallbackEnv = { ...env };
      delete fallbackEnv.GH_TOKEN;
      delete fallbackEnv.GITHUB_TOKEN;
      const retry = await dependencies.runGh(args, { env: fallbackEnv });
      return retry.code === 0 ? retry : first;
    };
    const justCreated = sync.created.some(
      (p) => p.split("/").pop() === DELETE_ENV_DISPATCHER_FILE
    );
    const dispatchedAt = dependencies.now();
    // A unique id echoed into the run's display name (via the dispatcher's
    // `run-name:`) so the specific run this call started can be matched exactly —
    // never a concurrent or manual deletion of a different environment.
    const correlationId = `del-${dispatchedAt.toString(36)}-${dependencies
      .random()
      .toString(36)
      .slice(2, 10)}`;
    const dispatchArgs = [
      "workflow",
      "run",
      DELETE_ENV_DISPATCHER_FILE,
      "-f",
      "environment=" + environment,
      "-f",
      "correlation_id=" + correlationId,
      // Binds an Azure delete to Azure: if the GitHub environment no longer
      // names Azure when the run starts, the dispatcher fails instead of
      // skipping the Azure job and reporting success.
      ...(provider === "azure" ? ["-f", "expected_provider=azure"] : []),
      "--repo",
      repo
    ];
    let dispatch: GhCommandResult = { code: 1, stdout: "", stderr: "" };
    const dispatchDelays = justCreated ? [0, 2000, 5000] : [0];
    if (justCreated) await dependencies.sleep(3000);
    for (const delay of dispatchDelays) {
      if (delay > 0) await dependencies.sleep(delay);
      dispatch = await ghWorkflow(dispatchArgs);
      if (dispatch.code === 0) break;
      if (!/not found|HTTP 404/i.test(dispatch.stderr || "")) break;
    }
    if (dispatch.code !== 0) {
      return {
        outcome: "failed",
        detail:
          (dispatch.stderr || "").trim() ||
          `Failed to start ${DELETE_ENV_DISPATCHER_FILE} on ${repo}.`
      };
    }
    // Discovery and completion share one budget. GitHub may accept a dispatch
    // before its run appears in listings; never dispatch another deletion.
    const deadline = dependencies.now() + 30 * 60 * 1000;
    let runId: number | string | null = null;
    const reads = createWorkflowReadSession();
    let delayMs = 5000;
    while (dependencies.now() < deadline) {
      if (!runId) {
        runId = await dependencies.findWorkflowRun(
          repo,
          DELETE_ENV_DISPATCHER_FILE,
          dispatchedAt,
          null,
          undefined,
          undefined,
          correlationId
        );
      }
      if (dependencies.now() >= deadline) break;
      if (runId) {
        const detail = await dependencies.getRunDetail(repo, runId, undefined, {
          identity: "ambient",
          context: reads.observe(WORKFLOW_READ_LIMITS.runMs)
        });
        if (detail && detail.status === "completed") {
          return classifyCompletedDeleteEnvRun(
            detail.conclusion,
            detail.steps || []
          );
        }
      }
      if (onHeartbeat) {
        try {
          await onHeartbeat();
        } catch {
          // A heartbeat failure must never abort an in-flight deletion.
        }
      }
      await dependencies.sleep(
        Math.min(delayMs, Math.max(0, deadline - dependencies.now()))
      );
      delayMs = Math.min(Math.ceil(delayMs * 1.5), 15000);
    }
    return {
      outcome: "failed",
      detail:
        runId ?
          "The delete-environment workflow did not complete within 30 minutes."
        : "The delete-environment workflow was dispatched but its run could not be found to confirm completion."
    };
  };
}
