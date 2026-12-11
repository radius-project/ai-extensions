import type {
  DeploymentInvocation,
  DeploymentRuntime
} from "@radius-project/adapter-shared";
import type {
  DeploymentState,
  DeploymentStartInput
} from "@radius-project/core";
import type { CanvasState } from "../../shared.js";
import { assertDeployDependencies } from "./deploy-service-dependencies.js";
import type { PlannedGraphRecoveryService } from "./deploy-planned-graph.js";
import {
  checkDeployModel,
  type DeployModelSource
} from "./deploy-model-source.js";
import type { DeploymentPreparation } from "../../deploy-tools.js";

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
    appFile: string,
    options?: { workspaceOnly?: boolean }
  ): Promise<DeployModelSource>;
  // The same read from GitHub only, which is what the workflow deploys.
  readModelOnGitHub(
    entry: DeployRequestInstanceEntry,
    repo: string,
    branch: string,
    appFile: string,
    options?: { workspaceOnly?: boolean }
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

// Why Deploy deployed nothing, and whether that is an expected next step.
interface Refusal {
  message: string;
  info: boolean;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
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
  // the user does next, in the words a user would ask Copilot with. `info`
  // marks an expected next step rather than a failure.
  const prepare = async (
    preparation: DeploymentPreparation,
    fromWorkspace: boolean,
    current: () => boolean
  ): Promise<Refusal> => {
    const { repo, branch, provider } = preparation.target;
    const cloud = provider === "aws" ? "AWS" : "Azure";
    const planned = preparation.stages.includes("plan");
    const needs = `This app is not ready to deploy to ${cloud} yet, so nothing was deployed.`;
    const ask =
      planned ?
        `plan my app for ${cloud} and make it ready to deploy`
      : "make my app ready to deploy";
    const next =
      "commit and push the changes in .radius/, and select Deploy again.";
    if (!fromWorkspace)
      return {
        message: `${needs} Open a Copilot session on branch ${branch} of ${repo}, ask Copilot to "${ask}", then ${next}`,
        info: true
      };
    if (!current())
      return {
        message: "The model selection changed. Nothing was deployed.",
        info: false
      };
    const queued = await dependencies.queuePreparation(preparation);
    return queued.status < 400 ?
        {
          message: `${needs} Copilot is ${planned ? `planning it for ${cloud} and making it ready to deploy` : "making it ready to deploy"} in the chat. When Copilot finishes, ${next}`,
          info: true
        }
      : {
          message: `${needs} Radius could not ask Copilot to do this. ${queued.error ?? "The session did not accept the prompt."} In the chat, ask Copilot to "${ask}", then ${next}`,
          info: false
        };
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
        let refusal: (() => Promise<Refusal>) | undefined;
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
                    (
                      path: string,
                      ...options: [{ workspaceOnly?: boolean }?]
                    ) =>
                      read(
                        { state: selectionState },
                        target.repo,
                        target.branch,
                        path,
                        ...options
                      );
                  const check = await checkDeployModel(
                    target.provider,
                    reader(dependencies.readModelForSelection),
                    reader(dependencies.readModelOnGitHub)
                  );
                  if (check.kind === "stages") {
                    const preparation = { target, stages: check.stages };
                    refusal = () =>
                      prepare(
                        preparation,
                        check.fromWorkspace,
                        selectionCurrent
                      );
                    throw new Error("The model needs more modeling stages.");
                  }
                  if (check.kind === "not-on-github") {
                    refusal = async () => ({
                      message: `Your app is ready to deploy, but deployments run from GitHub, and branch ${target.branch} on GitHub does not have these changes yet. Commit and push the changes in .radius/, then select Deploy again. Nothing was deployed.`,
                      info: true
                    });
                    throw new Error("The ready model is not on GitHub.");
                  }
                  return check.path;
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
        if (!result.ok && refusal) {
          const { message, info } = await refusal();
          return {
            status: 409,
            body: { error: message, ...(info ? { severity: "info" } : {}) }
          };
        }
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
