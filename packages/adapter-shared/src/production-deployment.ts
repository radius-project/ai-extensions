import { createHash } from "node:crypto";
import {
  DEPLOY_DISPATCHER_FILE,
  DELETE_APP_DISPATCHER_FILE,
  DEPLOY_RAD_COMMANDS_STEP,
  appParams,
  partitionParams,
  extractAppName,
  buildDeployRadCommand,
  buildAppGraphRadCommand,
  classifyDeployDispatchFailure,
  deploymentStatusBlocksMutation,
  projectDeploymentGraph,
  settleDeployStatuses,
  buildDeployStatusMap,
  buildDeployMessageMap,
  applyDeployMessages,
  applyDeployStatusToResources,
  type GhCommandPresentation
} from "@radius-project/core";
import {
  generatePortalUrl,
  GITHUB_API_VERSION
} from "@radius-project/core/platforms";
import {
  APP_ORIGIN_REPO_PATH,
  appModelDeployRefusal,
  hashAppBicepWith,
  parseAppOrigin
} from "@radius-project/core/modeling";
import {
  createDeploymentRuntime,
  type DeploymentRuntimePorts
} from "./runtime-deployment.js";
import { createDeploymentRepository } from "./deployment-repository.js";
import type { DeploymentCommandExecutor } from "./deployment-command-bindings.js";
import type { DeployCommandResult } from "./deployment-dispatch.js";
import { createDeploymentWorkflows } from "./deployment-workflows.js";
import { createDeploymentLookup } from "./deployment-lookup.js";
import { createDeploymentIdentityReader } from "./deployment-identity.js";
import {
  createDeploymentObservationBindings,
  type DeploymentObservationExecutor
} from "./deployment-observation-bindings.js";
import {
  createDeploymentFileReader,
  createDeploymentStatusReader
} from "./deployment-bindings.js";
import {
  readWorkspaceFile,
  normalizeDeploymentAppFile,
  uncommittedGeneratedPaths
} from "./deployment-workspace.js";
import { resolveDeployParams } from "./deployment-parameters.js";
import { createWorkflowObservationScope } from "./workflow-observation-scope.js";
import { createDeployDispatchService } from "./deployment-dispatch.js";
import { createDeployMonitorService } from "./deployment-monitor.js";
import { createDeployOutcomeService } from "./deployment-outcome.js";
import { assertDeployDependencies } from "./deployment-service-dependencies.js";

export interface ProductionDeploymentPorts {
  reserveMutation: DeploymentRuntimePorts["reserveMutation"];
  awsEnabled: boolean;
  execute: DeploymentObservationExecutor & DeploymentCommandExecutor;
  ghCommandPresentation?: GhCommandPresentation;
  readProcessEnv(): NodeJS.ProcessEnv;
  ghCredentialSource(): "injected" | "keyring";
  redactDiagnostic(value: string): string;
  reportDiagnostic(value: string): void;
  now(): number;
  id(): string;
  sleep(milliseconds: number): Promise<void>;
  delivery?: Pick<
    DeploymentRuntimePorts["delivery"],
    "sendRepair" | "sendNotice"
  >;
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// The model the stage skills write. Only a deploy of it is checked.
const STAGE_MODEL_PATH = ".radius/app.bicep";

/** Production composition shared by Canvas and frontends with no Canvas server. */
export function createProductionDeploymentRuntime(
  ports: ProductionDeploymentPorts
) {
  assertDeployDependencies("createProductionDeploymentRuntime", ports, [
    "reserveMutation",
    "execute",
    "readProcessEnv",
    "ghCredentialSource",
    "redactDiagnostic",
    "reportDiagnostic",
    "now",
    "id",
    "sleep"
  ]);
  const repository = createDeploymentRepository(ports);
  const workflows = createDeploymentWorkflows(ports.awsEnabled, {
    ...repository,
    readRepositoryFile: repository.readFileResult,
    now: ports.now,
    reportDiagnostic: ports.reportDiagnostic
  });
  const reads = createDeploymentObservationBindings(ports);
  const lookup = createDeploymentLookup({
    readApplicationIdentity: createDeploymentIdentityReader({
      ...reads,
      redactDiagnostic: ports.redactDiagnostic
    }),
    ghOrThrow: repository.ghOrThrow,
    repository,
    deployWorkflowFile: DEPLOY_DISPATCHER_FILE,
    deleteWorkflowFile: DELETE_APP_DISPATCHER_FILE
  });
  const reportError = (error: unknown): void =>
    ports.reportDiagnostic(ports.redactDiagnostic(errorMessage(error)));
  const dispatchListeners = new Set<(repo: string) => unknown>();
  function notifyDispatch(repo: string): void {
    for (const listener of dispatchListeners) {
      if (runtime.owner.isShuttingDown()) return;
      try {
        void Promise.resolve(listener(repo)).then(undefined, reportError);
      } catch (error) {
        reportError(error);
      }
    }
  }
  const commandResult = async (
    pending: Promise<DeployCommandResult>
  ): Promise<DeployCommandResult> => {
    const result = await pending;
    return result.code === 0 ?
        result
      : {
          ...result,
          stdout: ports.redactDiagnostic(result.stdout),
          stderr: ports.redactDiagnostic(result.stderr)
        };
  };
  const outcome = createDeployOutcomeService({
    projectSafeGraphResources: projectDeploymentGraph,
    settleDeployStatuses,
    fetchRunLog: (repo, runId, request) =>
      reads.fetchRunLog(repo, runId, undefined, request),
    redactDiagnostic: ports.redactDiagnostic,
    cloudAuthDriftKind: "cloud-auth-drift",
    sleep: ports.sleep,
    now: ports.now
  });
  const runtime = createDeploymentRuntime({
    reserveMutation: ports.reserveMutation,
    awsEnabled: ports.awsEnabled,
    now: ports.now,
    id: ports.id,
    reportError,
    normalizeAppFile: normalizeDeploymentAppFile,
    resolveDefaultBranch: async (repo) => {
      const branch = await repository.ghOrThrow([
        "repo",
        "view",
        repo,
        "--json",
        "defaultBranchRef",
        "--jq",
        ".defaultBranchRef.name"
      ]);
      if (!branch)
        throw new Error(
          "GitHub returned no deployment branch. Specify branch explicitly."
        );
      return branch;
    },
    resolveDeployment: lookup.resolveEnvDeployment,
    statusBlocksMutation: deploymentStatusBlocksMutation,
    // The deploy workflow runs the branch as it is on GitHub, so the check
    // reads the origin record and the model from there, never the workspace.
    checkTarget: async ({ repo, branch, environment, provider, appFile }) => {
      if (appFile !== STAGE_MODEL_PATH) return undefined;
      // The file on the branch, null when the branch has none, or a refusal
      // when GitHub cannot be read.
      const read = async (path: string) => {
        const file = await repository.readFileResult(repo, path, branch);
        if (file.status === 404) return null;
        if (file.error !== null)
          return {
            status: 503 as const,
            error: `Could not read \`${path}\` from branch \`${branch}\` on GitHub to check that the application model is ready to deploy (${file.error}). Try again. Nothing was deployed.`
          };
        return file.content;
      };
      const record = await read(APP_ORIGIN_REPO_PATH);
      if (typeof record === "object" && record !== null) return record;
      const origin = parseAppOrigin(record);
      if (!origin?.stage) return undefined;
      const model = await read(STAGE_MODEL_PATH);
      // A branch without the model fails the deploy's own model check.
      if (typeof model !== "string") return model ?? undefined;
      const error = appModelDeployRefusal({
        origin,
        appBicepHash: hashAppBicepWith(createHash, model),
        branch,
        environment,
        provider
      });
      return error ? { status: 409, error } : undefined;
    },
    delivery: {
      ...ports.delivery,
      redactDiagnostic: ports.redactDiagnostic,
      reportDiagnostic: ports.reportDiagnostic
    },
    createExecution: (invocation, workspace, plannedGraph) => {
      const workspacePath = workspace?.workspacePath;
      const matchingWorkspace =
        workspace?.repo.toLowerCase() ===
          invocation.target.repo.toLowerCase() &&
        workspace.branch === invocation.target.branch;
      const readFile = createDeploymentFileReader(workspace, {
        readWorkspaceFile,
        readRepositoryFile: repository.readFile
      });
      const dispatch = createDeployDispatchService({
        id: ports.id,
        ghCommandPresentation: ports.ghCommandPresentation,
        deployWorkflowFile: DEPLOY_DISPATCHER_FILE,
        deployWorkflowFiles: workflows.files,
        branchNotPushedKind: "branch-not-pushed",
        oidcSubjectMissingKind: "oidc-subject-missing",
        oidcSubjectCaseMismatchKind: "oidc-subject-case-mismatch",
        getBranchHeadSha: repository.branchHead,
        getDefaultBranch: repository.defaultBranch,
        runGh: (args, options) =>
          commandResult(repository.runGh(args, options)),
        runGhWithStdin: (args, stdin, options) =>
          commandResult(repository.runGhWithStdin(args, stdin, options)),
        runAz: (args) =>
          commandResult(repository.runCliCommand("az", args, 15000)),
        runGitHubJson: async (apiPath) => {
          const result = await repository.readJson(apiPath, {
            headers: { "X-GitHub-Api-Version": GITHUB_API_VERSION }
          });
          return {
            ...result,
            json:
              (
                result.json !== null &&
                typeof result.json === "object" &&
                !Array.isArray(result.json)
              ) ?
                Object.fromEntries(Object.entries(result.json))
              : null
          };
        },
        readProcessEnv: ports.readProcessEnv,
        ghCredentialSource: ports.ghCredentialSource,
        appParams,
        resolveDeployParams,
        partitionParams,
        extractAppName,
        buildDeployRadCommand,
        buildAppGraphRadCommand,
        fetchFileForSelection: (_entry, repo, branch, path) =>
          readFile(repo, branch, path),
        uncommittedGeneratedPaths: () =>
          uncommittedGeneratedPaths(workspacePath),
        canRemediateBranch: (_entry, branch) =>
          matchingWorkspace && branch === invocation.target.branch,
        ensureDeployWorkflowsOnBranch: workflows.ensureOnBranch,
        ensureWorkflowsCurrent: workflows.ensureCurrent,
        verifyAppFileInput: workflows.verifyAppFileInput,
        latestWorkflowRunId: reads.latestWorkflowRunId,
        classifyDeployDispatchFailure,
        invalidateDeployListCache: notifyDispatch,
        errorMessage: (error) => ports.redactDiagnostic(errorMessage(error)),
        sleep: ports.sleep,
        now: ports.now
      });
      const observation = createWorkflowObservationScope(
        reads.createDeployStatusReader
      );
      const monitor = createDeployMonitorService({
        plannedGraph,
        dispatch,
        outcome,
        deployRadCommandsStep: DEPLOY_RAD_COMMANDS_STEP,
        unconfirmedRunKind: "run-unconfirmed",
        findWorkflowRun: (repo, workflow, since, known, after, correlation) =>
          reads.findWorkflowRun(
            repo,
            workflow,
            since,
            known,
            undefined,
            after,
            correlation
          ),
        getRunDetail: (repo, runId, request) =>
          reads.getRunDetail(repo, runId, undefined, request, {
            includeProtection: true
          }),
        createStatusReader: createDeploymentStatusReader(observation),
        buildDeployStatusMap,
        buildDeployMessageMap,
        applyDeployMessages,
        applyDeployStatusToResources,
        settleDeployStatuses,
        generatePortalUrl,
        optionalString: (value) => (typeof value === "string" ? value : ""),
        errorMessage,
        sleep: ports.sleep,
        now: ports.now
      });
      return { observation, monitor };
    }
  });
  return {
    ...runtime,
    /**
     * Repository dispatch facts survive attempt invalidation, but not shutdown.
     * Returned promises are observed without delaying deployment or shutdown.
     */
    subscribeDispatch(listener: (repo: string) => unknown): () => void {
      if (runtime.owner.isShuttingDown())
        throw new Error("Deployment runtime is shutting down.");
      dispatchListeners.add(listener);
      return () => {
        dispatchListeners.delete(listener);
      };
    }
  };
}
