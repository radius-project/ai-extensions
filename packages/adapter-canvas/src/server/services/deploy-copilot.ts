import type { DeploymentRuntime } from "@radius-project/adapter-shared";
import type { DeploymentTarget } from "@radius-project/core";
import type { CanvasState } from "../../shared.js";
import type { DeploymentPreparation } from "../../deploy-tools.js";
import { assertDeployDependencies } from "./deploy-service-dependencies.js";

// The deploy that Copilot runs after the Deploy button hands it the model:
// Copilot starts it with the radius_deploy tool, so it belongs to the shared
// runtime and not to this canvas. The page reads it by repository and
// environment, and waits for one newer than the generation it was handed.

export interface DeployCopilotDependencies {
  runtime: Pick<DeploymentRuntime, "owner">;
  readInstanceEntry(instanceId: string): { state: CanvasState } | undefined;
  isValidRepoSlug(value: unknown): boolean;
  // Queues one prompt in the Copilot session that publishes and deploys.
  queuePreparation(
    preparation: DeploymentPreparation
  ): Promise<{ status: number; error?: string }>;
}

export interface DeployCopilotResult {
  status: number;
  body: Record<string, unknown>;
}

export interface DeployCopilotService {
  // `branch` limits the answer to a deploy of that branch; "" accepts any.
  status(input: {
    repo: string;
    environment: string;
    branch: string;
  }): DeployCopilotResult;
  publish(input: {
    instanceId: string;
    generation: number;
  }): Promise<DeployCopilotResult>;
}

// The newest deploy the runtime knows for the target, or 0 for none. A deploy
// Copilot starts later always has a higher generation.
export function currentDeployGeneration(
  runtime: Pick<DeploymentRuntime, "owner">,
  target: Pick<DeploymentTarget, "repo" | "environment">
): number {
  const found = runtime.owner.lookupTarget(target);
  return found.kind === "found" ? found.invocation.generation : 0;
}

export function createDeployCopilotService(
  dependencies: DeployCopilotDependencies
): DeployCopilotService {
  assertDeployDependencies("createDeployCopilotService", dependencies, [
    "readInstanceEntry",
    "isValidRepoSlug",
    "queuePreparation"
  ]);
  if (typeof dependencies.runtime?.owner?.lookupTarget !== "function")
    throw new Error(
      "createDeployCopilotService requires runtime.owner.lookupTarget."
    );
  return {
    status({ repo, environment, branch }) {
      if (!dependencies.isValidRepoSlug(repo) || !environment.trim())
        return {
          status: 400,
          body: {
            error: "A valid repo (owner/repo) and environment are required."
          }
        };
      const found = dependencies.runtime.owner.lookupTarget({
        repo,
        environment
      });
      // Another branch's deploy to the same environment is not the one the
      // page waits for, so it reads as no deploy yet.
      if (
        found.kind !== "found" ||
        (branch !== "" && found.invocation.target.branch !== branch)
      )
        return { status: 200, body: { generation: 0 } };
      const { invocation } = found;
      const state = invocation.state;
      return {
        status: 200,
        body: {
          generation: invocation.generation,
          status: state.deployStatus || "pending",
          error: state.deployError || "",
          errorKind: state.deployErrorKind || "",
          runUrl: state.deployRunUrl || ""
        }
      };
    },

    // The "Branch not pushed yet" panel hands its deploy to Copilot. The
    // failed deploy names the target; the body only names which deploy the
    // panel showed, so a stale panel cannot publish a newer target.
    async publish({ instanceId, generation }) {
      const state = dependencies.readInstanceEntry(instanceId)?.state;
      const attempt = state?.deployAttempt;
      if (
        !state ||
        state.deployStatus !== "failed" ||
        state.deployErrorKind !== "branch-not-pushed" ||
        !attempt?.targetRepo ||
        !attempt.branch ||
        !attempt.environment ||
        !attempt.provider
      )
        return {
          status: 409,
          body: {
            error:
              "This canvas has no deploy that is waiting for a push, so Radius asked Copilot nothing. Deploy again to see the current result."
          }
        };
      if (generation !== (state.deployGeneration || 0))
        return {
          status: 409,
          body: {
            error:
              "This deploy is no longer the canvas's latest one, so Radius asked Copilot nothing. Deploy again to see the current result."
          }
        };
      if (
        state.workspaceRepo?.toLowerCase() !==
          attempt.targetRepo.toLowerCase() ||
        state.workspaceBranch !== attempt.branch
      )
        return {
          status: 409,
          body: {
            error: `This Copilot session's workspace is not branch ${attempt.branch} of ${attempt.targetRepo}, so Copilot cannot push it from here. Push the branch from its own workspace, then deploy again.`
          }
        };
      const target = {
        repo: attempt.targetRepo,
        branch: attempt.branch,
        environment: attempt.environment,
        provider: attempt.provider,
        appFile: attempt.appFile || ""
      };
      const since = currentDeployGeneration(dependencies.runtime, target);
      const queued = await dependencies.queuePreparation({
        target,
        stages: [],
        paths: (state.deployErrorPaths || "")
          .split(",")
          .filter((path) => path !== "")
      });
      if (queued.status >= 400)
        return {
          status: 502,
          body: {
            error: `Radius could not ask Copilot to push and deploy. ${queued.error ?? "The session did not accept the prompt."}`
          }
        };
      return { status: 200, body: { ok: true, since } };
    }
  };
}
