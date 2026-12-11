import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { joinSession } from "@github/copilot-sdk/extension";
import {
  createApplicationDeleteRecovery,
  createDeploymentMutationClaims,
} from "@radius-project/adapter-shared";
import { getGitHubIdentity, redactGhCredentials } from "../../../src/gh.js";
import {
  createApplicationDeleteConfirmation,
  refuseOnNativeApprovalFailure,
} from "../../../src/runtime/application-delete-confirmation.js";
import { createApplicationDeleteTools } from "../../../src/runtime/application-delete-tools.js";
import { createEnvironmentExecutionOwner } from "../../../src/runtime/environment-execution-owner.js";
import { createProductionGitHubAccountContext } from "../../../src/runtime/production-github-account-context.js";
import { deploymentLookupFor } from "../../../src/server/services/deployment-lookup-wiring.js";

const git = promisify(execFile);
const workspace = await realpath(
  fileURLToPath(new URL("../../../", import.meta.url)),
);
if (workspace !== (await realpath(process.cwd()))) {
  throw new Error(
    "Run the qualification extension only in its disposable workspace.",
  );
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

const config: unknown = JSON.parse(
  await readFile(new URL("target.json", import.meta.url), "utf8"),
);
if (
  !isRecord(config) ||
  typeof config.repo !== "string" ||
  !/^[\w.-]+\/[\w.-]+$/u.test(config.repo) ||
  typeof config.environment !== "string" ||
  !config.environment.trim() ||
  typeof config.application !== "string" ||
  !config.application.trim() ||
  typeof config.login !== "string" ||
  !/^[a-z0-9][a-z0-9-]*$/iu.test(config.login)
) {
  throw new Error(
    "A local qualification target and GitHub login are required.",
  );
}
const target = {
  repo: config.repo,
  environment: config.environment,
  application: config.application,
};
const configuredLogin = config.login;

async function assertWorkspace() {
  const { stdout } = await git("git", ["remote", "get-url", "origin"], {
    cwd: workspace,
  });
  const origin = stdout
    .trim()
    .match(
      /^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+)$/iu,
    );
  if (
    origin?.[1]?.replace(/\.git$/iu, "").toLowerCase() !==
    target.repo.toLowerCase()
  ) {
    throw new Error(
      "The disposable workspace origin does not match the qualification repository.",
    );
  }
}
await assertWorkspace();

const owner = createEnvironmentExecutionOwner();
const account = createProductionGitHubAccountContext();
const recovery = createApplicationDeleteRecovery(
  createDeploymentMutationClaims(
    join(
      process.env.USERPROFILE || homedir(),
      ".copilot",
      "radius",
      "deployment-claims",
    ),
  ),
);
let session: Awaited<ReturnType<typeof joinSession>> | undefined;
const tools = createApplicationDeleteTools({
  async resolveTarget() {
    await assertWorkspace();
    return target;
  },
  async readDeleteLogin() {
    await assertWorkspace();
    const { displayLogin } = await getGitHubIdentity({ fresh: true });
    if (displayLogin?.toLowerCase() !== configuredLogin.toLowerCase()) {
      throw new Error(
        "The selected GitHub login does not match the qualification target.",
      );
    }
    return displayLogin;
  },
  createExecutor: (login) => account.coordinator.createReadOnlyExecutor(login),
  isShuttingDown: owner.isShuttingDown,
  onExecutionShutdown: owner.onShutdown,
  resolveDeploymentWith: (execute, redact) =>
    deploymentLookupFor(execute, redact).resolveEnvDeployment,
  confirm: createApplicationDeleteConfirmation({
    supportsElicitation: () => session?.capabilities.ui?.elicitation === true,
    elicit: (params) => {
      if (!session)
        throw new Error("The qualification session has not joined.");
      return session.ui.elicitation(params);
    },
  }),
  awsEnabled: false,
  now: Date.now,
  id: randomUUID,
  recovery,
  reportError: (error) => console.error(redactGhCredentials(String(error))),
});

function context(invocation: { toolCallId: string; signal?: AbortSignal }) {
  const { signal } = invocation;
  if (!signal)
    throw new Error(
      "The host did not supply an invocation cancellation signal.",
    );
  return {
    requestId: invocation.toolCallId,
    signal,
    assertCurrent() {
      if (!session)
        throw new Error("The qualification session has not joined.");
      signal.throwIfAborted();
    },
  };
}

session = await joinSession({
  tools: [
    {
      name: "radius_qualify_azure_application_delete",
      description:
        "Dispatch a real guarded Azure application delete against the locally configured disposable target. Requires native approval.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          deploymentId: { type: "string" },
          runUrl: { type: "string" },
          runAttempt: { type: "integer", minimum: 1 },
          force: { type: "boolean" },
        },
        required: ["deploymentId", "runUrl", "runAttempt", "force"],
      },
      handler(args, invocation) {
        if (
          !isRecord(args) ||
          typeof args.deploymentId !== "string" ||
          !/^[1-9]\d*$/u.test(args.deploymentId) ||
          typeof args.runUrl !== "string" ||
          typeof args.runAttempt !== "number" ||
          !Number.isSafeInteger(args.runAttempt) ||
          args.runAttempt < 1 ||
          typeof args.force !== "boolean"
        ) {
          throw new Error(
            "An exact deployment and run selection and an explicit force flag are required.",
          );
        }
        return refuseOnNativeApprovalFailure(
          tools.delete(
            {
              ...target,
              selection: {
                deploymentId: args.deploymentId,
                runUrl: args.runUrl,
                runAttempt: args.runAttempt,
                provider: "azure",
              },
              force: args.force,
            },
            context(invocation),
          ),
        );
      },
    },
    {
      name: "radius_qualify_azure_application_delete_status",
      description:
        "Read the disposable target's application delete claim without settling or resending it.",
      handler: (_args, invocation) => tools.status(target, context(invocation)),
    },
    {
      name: "radius_qualify_azure_application_force_result",
      description:
        "Read the exact successful forced delete result before reconciling its claim.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: { runId: { type: "integer", minimum: 1 } },
        required: ["runId"],
      },
      handler(args, invocation) {
        if (!isRecord(args) || typeof args.runId !== "number") {
          throw new Error("The exact GitHub run ID is required.");
        }
        return tools.forcedResult(target, args.runId, context(invocation));
      },
    },
    {
      name: "radius_qualify_azure_application_delete_reconcile",
      description:
        "Reconcile the exact GitHub run without resending the delete.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: { runId: { type: "integer", minimum: 1 } },
        required: ["runId"],
      },
      handler(args, invocation) {
        if (!isRecord(args) || typeof args.runId !== "number") {
          throw new Error("The exact GitHub run ID is required.");
        }
        return tools.reconcile(target, args.runId, context(invocation));
      },
    },
  ],
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void owner.shutdown().then(
      (outcome) => {
        if (!outcome.complete)
          console.error(
            "Qualification shutdown was incomplete; inspect the original delete claim.",
          );
        process.exit(outcome.complete ? 0 : 1);
      },
      (error: unknown) => {
        console.error(redactGhCredentials(String(error)));
        process.exit(1);
      },
    );
  });
}
