import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createApplicationDeleteRecovery,
  createDeploymentMutationClaims
} from "@radius-project/adapter-shared";
import { redactGhCredentials } from "../gh.js";
import { deploymentLookupFor } from "../server/services/deployment-lookup-wiring.js";
import {
  createApplicationDeleteConfirmation,
  refuseOnNativeApprovalFailure
} from "./application-delete-confirmation.js";
import { createApplicationDeleteTools } from "./application-delete-tools.js";
import type { createEnvironmentExecutionOwner } from "./environment-execution-owner.js";
import type { createProductionGitHubAccountContext } from "./production-github-account-context.js";

type HandlerPorts = Parameters<typeof createApplicationDeleteTools>[0];

export function createProductionApplicationDeleteRecovery() {
  return createApplicationDeleteRecovery(
    createDeploymentMutationClaims(
      join(
        process.env.USERPROFILE || homedir(),
        ".copilot",
        "radius",
        "deployment-claims"
      )
    )
  );
}

export function createProductionApplicationDelete(
  ports: Pick<
    HandlerPorts,
    "resolveTarget" | "readDeleteLogin" | "recovery"
  > & {
    owner: ReturnType<typeof createEnvironmentExecutionOwner>;
    account: ReturnType<typeof createProductionGitHubAccountContext>;
    approval: Parameters<typeof createApplicationDeleteConfirmation>[0];
  }
) {
  const tools = createApplicationDeleteTools({
    resolveTarget: ports.resolveTarget,
    readDeleteLogin: ports.readDeleteLogin,
    createExecutor: (login) =>
      ports.account.coordinator.createReadOnlyExecutor(login),
    isShuttingDown: ports.owner.isShuttingDown,
    onExecutionShutdown: ports.owner.onShutdown,
    resolveDeploymentWith: (execute, redact) =>
      deploymentLookupFor(execute, redact).resolveEnvDeployment,
    confirm: createApplicationDeleteConfirmation(ports.approval),
    awsEnabled: false,
    now: Date.now,
    id: randomUUID,
    recovery: ports.recovery,
    reportError: (error) => console.error(redactGhCredentials(String(error)))
  });
  return {
    ...tools,
    delete: (...args: Parameters<typeof tools.delete>) =>
      refuseOnNativeApprovalFailure(tools.delete(...args))
  };
}
