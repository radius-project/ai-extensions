import {
  executeImmutableApplicationDelete,
  readDeploymentMutationRepository
} from "@radius-project/adapter-shared";
import {
  type createApplicationDeleteBinding,
  createApplicationDeleteObservation
} from "../server/services/application-delete-binding.js";
import { createSelectedDeleteRecoveryGitHub } from "../server/services/guarded-application-delete.js";

type Execution = Parameters<typeof executeImmutableApplicationDelete>[0];
type Target = Execution["target"];
type Binding = Parameters<typeof createApplicationDeleteBinding>[0];
type Context = {
  requestId: string;
  signal: AbortSignal;
  assertCurrent(): void;
};
type Approval = Parameters<Execution["verifyApproval"]>[0] & {
  kind: "delete" | "force";
  requestId: string;
  approvalId: string;
};

interface ApplicationDeleteToolsDependencies extends Omit<Binding, "sleep"> {
  resolveTarget(request: Readonly<Target>, context: Context): Promise<Target>;
  confirm?: (
    approval: Approval,
    signal: AbortSignal
  ) => Promise<{ approvalId: string; approved: boolean }>;
  reportError(error: unknown): void;
}

// This factory is intentionally not called by the shipped runtime.
export function createApplicationDeleteTools(
  deps: ApplicationDeleteToolsDependencies
) {
  async function bind(request: Target, context: Context) {
    const assertCurrent = () => {
      context.signal.throwIfAborted();
      context.assertCurrent();
      if (deps.isShuttingDown())
        throw new Error("The Radius deletion runtime has shut down.");
    };
    assertCurrent();
    const target = { ...(await deps.resolveTarget({ ...request }, context)) };
    if (
      !/^[\w.-]+\/[\w.-]+$/u.test(target.repo) ||
      target.repo.split("/").some((part) => part === "." || part === "..") ||
      !target.environment ||
      !target.application
    )
      throw new Error(
        "The workspace did not resolve an exact GitHub application target."
      );
    const login = await deps.readDeleteLogin();
    if (!login) throw new Error("Select a GitHub account before continuing.");
    const executor = await deps.createExecutor(login);
    async function verifyIdentity() {
      assertCurrent();
      if (executor.login !== login || (await deps.readDeleteLogin()) !== login)
        throw new Error("The selected GitHub account changed.");
      await executor.verifyIdentity();
      assertCurrent();
    }
    await verifyIdentity();
    const github = {
      ...createSelectedDeleteRecoveryGitHub(executor),
      verifyIdentity
    };
    return { target, login, executor, github, assertCurrent };
  }

  async function observe(
    request: Target,
    context: Context,
    recovery?: { runId: number }
  ) {
    const { target, github, assertCurrent } = await bind(request, context);
    const repository = await readDeploymentMutationRepository(
      target.repo,
      github.read
    );
    return deps.recovery.observeForAccount(
      { ...target, host: "github.com", repositoryId: repository.id },
      target.application,
      github,
      recovery?.runId,
      deps.now,
      recovery !== undefined,
      assertCurrent
    );
  }

  return {
    async delete(
      request: Target & { selection: Execution["selection"]; force: unknown },
      context: Context
    ): ReturnType<typeof executeImmutableApplicationDelete> {
      const confirm = deps.confirm;
      const { requestId, signal } = context;
      if (!confirm || !requestId)
        return {
          kind: "refused",
          error:
            "Trusted host approval is unavailable. No delete was dispatched."
        };
      const { repo, application, environment, force } = request;
      if (typeof force !== "boolean")
        return {
          kind: "refused",
          error:
            "Force must be explicitly true or false. No delete was dispatched."
        };
      const selection = { ...request.selection };
      const { target, login, executor, github, assertCurrent } = await bind(
        { repo, application, environment },
        context
      );
      const observation = createApplicationDeleteObservation(
        {
          resolveDeploymentWith: deps.resolveDeploymentWith,
          onExecutionShutdown(listener) {
            const stop = deps.onExecutionShutdown(listener);
            signal.addEventListener("abort", listener, { once: true });
            if (signal.aborted) listener();
            return () => {
              signal.removeEventListener("abort", listener);
              stop();
            };
          }
        },
        executor,
        assertCurrent
      );
      const approve =
        (kind: Approval["kind"]) =>
        async (approval: Parameters<Execution["verifyApproval"]>[0]) => {
          assertCurrent();
          const approvalId = JSON.stringify([
            requestId,
            approval.correlationId,
            kind
          ]);
          const decision = await confirm(
            { ...approval, requestId, kind, approvalId },
            signal
          );
          return (
            decision?.approvalId === approvalId && decision.approved === true
          );
        };
      return executeImmutableApplicationDelete({
        target,
        selection,
        approvedLogin: login,
        force,
        awsEnabled: deps.awsEnabled,
        github: {
          ...github,
          readRelease: github.read,
          resolveDeployment: observation.resolveDeployment,
          send: async (args, options) => {
            await github.verifyIdentity();
            return executor.run(args, options);
          },
          redact: executor.redact
        },
        verifyApproval: approve("delete"),
        forceAuthorization: {
          probeConflict: observation.probeConflict,
          verifyApproval: approve("force")
        },
        now: deps.now,
        id: deps.id,
        assertCurrent,
        recovery: deps.recovery,
        reportError: (error) => deps.reportError(executor.errorMessage(error))
      });
    },
    status(request: Target, context: Context) {
      return observe(request, context);
    },
    async reconcile(request: Target, runId: number, context: Context) {
      if (!Number.isSafeInteger(runId) || runId < 1)
        throw new Error("Specify the exact GitHub delete run ID to reconcile.");
      return observe(request, context, { runId });
    }
  };
}
