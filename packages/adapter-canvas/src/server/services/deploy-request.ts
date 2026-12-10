import type {
  DeploymentInvocation,
  DeploymentRuntime
} from "@radius-project/adapter-shared";
import type {
  DeploymentState,
  DeploymentStartInput
} from "@radius-project/core";
import {
  APP_ORIGIN_REPO_PATH,
  STAGE_MODEL_PATH,
  deployStages,
  parseAppOrigin
} from "@radius-project/core/modeling";
import type { CanvasState } from "../../shared.js";
import { assertDeployDependencies } from "./deploy-service-dependencies.js";
import type { PlannedGraphRecoveryService } from "./deploy-planned-graph.js";
import type { DeployModelSource } from "./deploy-model-source.js";
import { hashAppBicep } from "../../app-bicep-hash.js";
import {
  preparationSkills,
  type DeploymentPreparation
} from "../../deploy-tools.js";

export interface DeployRequestInstanceEntry {
  state: CanvasState;
}

export interface DeployRequestDependencies {
  runtime: DeploymentRuntime;
  plannedGraph: PlannedGraphRecoveryService;
  readModelForSelection(
    entry: DeployRequestInstanceEntry,
    repo: string,
    branch: string,
    appFile: string
  ): Promise<DeployModelSource>;
  // The same read from GitHub only, which is what the workflow deploys.
  readModelOnGitHub(
    entry: DeployRequestInstanceEntry,
    repo: string,
    branch: string,
    appFile: string
  ): Promise<DeployModelSource>;
  readInstanceEntry(instanceId: string): DeployRequestInstanceEntry | undefined;
  readDeploymentDefaults(
    state: CanvasState
  ): Pick<CanvasState, "envName" | "deployProvider">;
  attach(
    instanceId: string,
    state: CanvasState,
    invocation: DeploymentInvocation<DeploymentState>
  ): void;
  errorMessage(error: unknown): string;
  reportError(error: unknown): void;
  // Queues one prompt in the Copilot session that runs the missing stages.
  queuePreparation(
    preparation: DeploymentPreparation
  ): Promise<{ status: number; error?: string }>;
}

export interface DeployRequestResult {
  status: number;
  body: unknown;
}

export interface DeployRequestService {
  deploy(input: {
    instanceId: string;
    body: string;
  }): Promise<DeployRequestResult>;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

// The stages that a stage model still needs before it deploys to `provider`,
// and whether its record names a stage and still describes the model.
async function modelStages(
  model: string,
  provider: string,
  read: (path: string) => Promise<DeployModelSource>
) {
  const record = await read(APP_ORIGIN_REPO_PATH);
  if (record.status === "unavailable") throw new Error(record.error);
  const origin = record.status === "available" ? record.content : null;
  const parsed = parseAppOrigin(origin);
  return {
    staged:
      parsed?.stage !== undefined &&
      parsed.appBicepHash === hashAppBicep(model),
    stages: deployStages({ model, origin }, provider, hashAppBicep)
  };
}

/** HTTP parsing and view subscription only; the shared runtime admits work. */
export function createDeployRequestService(
  dependencies: DeployRequestDependencies
): DeployRequestService {
  assertDeployDependencies("createDeployRequestService", dependencies, [
    "readInstanceEntry",
    "readDeploymentDefaults",
    "attach",
    "errorMessage",
    "reportError",
    "readModelForSelection",
    "readModelOnGitHub",
    "queuePreparation"
  ]);
  if (typeof dependencies.runtime?.start !== "function")
    throw new Error("createDeployRequestService requires runtime.");
  if (typeof dependencies.plannedGraph?.recover !== "function")
    throw new Error(
      "createDeployRequestService requires plannedGraph.recover."
    );
  // Queues the stages in the session when they can run there, and says what
  // the user does next.
  const prepare = async (
    preparation: DeploymentPreparation,
    fromWorkspace: boolean,
    current: () => boolean
  ): Promise<string> => {
    const { repo, branch, provider } = preparation.target;
    const needs = `The application model needs ${preparationSkills(preparation)} for ${provider} before it can deploy. Nothing was deployed.`;
    const next = "commit and push .radius/, then click Deploy again.";
    if (!fromWorkspace)
      return `${needs} Open a Copilot session on branch \`${branch}\` of ${repo}, run them, ${next}`;
    if (!current()) return "The model selection changed. Nothing was deployed.";
    const queued = await dependencies.queuePreparation(preparation);
    return queued.status < 400 ?
        `${needs} Copilot is running them in the chat. When they finish, ${next}`
      : `${needs} Radius could not ask Copilot to run them. ${queued.error ?? "The session did not accept the prompt."} Ask Copilot to run them, ${next}`;
  };
  return {
    async deploy({ instanceId, body }) {
      try {
        const parsed: unknown = JSON.parse(body);
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          Array.isArray(parsed)
        )
          throw new Error("Deployment input must be a JSON object.");
        const data = Object.fromEntries(Object.entries(parsed));
        const entry = dependencies.readInstanceEntry(instanceId);
        if (!entry) throw new Error("Canvas server state is unavailable.");
        const state = entry.state;
        for (const key of [
          "targetRepo",
          "environment",
          "branch",
          "provider",
          "appFile",
          "attemptId"
        ])
          if (data[key] !== undefined && typeof data[key] !== "string")
            throw new Error(`${key} must be a string.`);
        if (Object.hasOwn(data, "appFile") && !data.appFile)
          throw new Error(
            "appFile must be a non-empty repository-relative model path."
          );
        const repair = Boolean(data.attemptId);
        const defaults = dependencies.readDeploymentDefaults(state);
        const contextRepo = state.contextRepo || state.plannedRepo;
        const inheritsContext =
          !data.targetRepo ||
          optionalString(data.targetRepo)?.toLowerCase() ===
            contextRepo?.toLowerCase();
        const input: DeploymentStartInput = {
          repo:
            optionalString(data.targetRepo) ||
            (repair ? undefined : contextRepo),
          environment:
            optionalString(data.environment) ||
            (repair || !inheritsContext ? undefined : defaults.envName),
          branch: optionalString(data.branch),
          provider:
            optionalString(data.provider) ||
            (repair || !inheritsContext ? undefined : defaults.deployProvider),
          appFile: optionalString(data.appFile),
          attemptId: optionalString(data.attemptId)
        };
        const selectionState = { ...state };
        const selectionKeys = [
          "contextRepo",
          "contextBranch",
          "plannedRepo",
          "plannedBranch",
          "workspaceRepo",
          "workspaceBranch",
          "workspacePath",
          "envName"
        ] as const;
        const selectionCurrent = () =>
          dependencies.readInstanceEntry(instanceId) === entry &&
          selectionKeys.every((key) => state[key] === selectionState[key]);
        // Set when the model selection refuses a stage model. The runtime turns
        // the refusal into a 503, which this service replaces with a 409.
        let refusal: (() => Promise<string>) | undefined;
        const result = await dependencies.runtime.start(input, {
          instanceId,
          plannedGraph: {
            recover: ({ entry: owned, repo, branch, provider, appFile, log }) =>
              dependencies.plannedGraph.recover({
                entry: {
                  state: {
                    workspaceRepo: selectionState.workspaceRepo,
                    workspaceBranch: selectionState.workspaceBranch,
                    workspacePath: selectionState.workspacePath,
                    deployParams: owned.state.deployParams,
                    deployRepairing: owned.state.deployRepairing
                  }
                },
                repo,
                branch,
                provider,
                appFile,
                log
              })
          },
          ...(!repair && !input.appFile ?
            {
              modelSelection: {
                resolve: async (target) => {
                  const reader =
                    (read: DeployRequestDependencies["readModelOnGitHub"]) =>
                    (path: string) =>
                      read(
                        { state: selectionState },
                        target.repo,
                        target.branch,
                        path
                      );
                  const fromSelection = reader(
                    dependencies.readModelForSelection
                  );
                  const selected = await fromSelection(STAGE_MODEL_PATH);
                  if (selected.status === "unavailable")
                    throw new Error(selected.error);
                  if (selected.status !== "available" || !selected.content)
                    return "app.bicep";
                  const { staged, stages } = await modelStages(
                    selected.content,
                    target.provider,
                    fromSelection
                  );
                  if (stages.length > 0) {
                    const preparation = { target, stages };
                    refusal = () =>
                      prepare(
                        preparation,
                        selected.fromWorkspace,
                        selectionCurrent
                      );
                    throw new Error("The model needs more modeling stages.");
                  }
                  // The workflow deploys GitHub, so a ready worktree model is
                  // not enough until GitHub has the same model.
                  if (selected.fromWorkspace && staged) {
                    const published = await reader(
                      dependencies.readModelOnGitHub
                    )(STAGE_MODEL_PATH);
                    if (published.status === "unavailable")
                      throw new Error(published.error);
                    if (
                      published.status !== "available" ||
                      hashAppBicep(published.content) !==
                        hashAppBicep(selected.content)
                    ) {
                      refusal = async () =>
                        `The model in this workspace is ready, but branch \`${target.branch}\` on GitHub does not have it yet. Commit and push .radius/, then click Deploy again. Nothing was deployed.`;
                      throw new Error("The ready model is not on GitHub.");
                    }
                  }
                  return STAGE_MODEL_PATH;
                },
                isCurrent: selectionCurrent
              }
            }
          : {}),
          workspace:
            state.workspaceRepo && state.workspaceBranch ?
              {
                repo: state.workspaceRepo,
                branch: state.workspaceBranch,
                workspacePath: state.workspacePath
              }
            : undefined,
          resources:
            (
              !repair &&
              !input.appFile &&
              (!state.plannedRepo ||
                state.plannedRepo.toLowerCase() === input.repo?.toLowerCase())
            ) ?
              state.plannedResources || []
            : []
        });
        if (!result.ok && refusal)
          return { status: 409, body: { error: await refusal() } };
        if (!result.ok)
          return { status: result.status, body: { error: result.error } };
        // Closing/resetting the panel during admission cannot cancel admitted work.
        try {
          if (dependencies.readInstanceEntry(instanceId) === entry)
            dependencies.attach(instanceId, state, result.invocation);
        } catch (error) {
          dependencies.reportError(error);
        }
        return {
          status: 200,
          body: {
            ok: true,
            ...(result.repairAttempt !== undefined ?
              {
                repairAttempt: result.repairAttempt,
                repairAttemptCap: result.repairAttemptCap
              }
            : {})
          }
        };
      } catch (error) {
        return {
          status: 400,
          body: { error: dependencies.errorMessage(error) }
        };
      }
    }
  };
}
