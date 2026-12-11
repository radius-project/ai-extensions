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
  conflict?: {
    resourceState: string;
    cleanupInventoryUnavailable: boolean;
    unrecoverableDeployments: string[];
    previouslyForced: boolean;
    warning: string;
  };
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
    { target, github, assertCurrent }: Awaited<ReturnType<typeof bind>>,
    runId?: number,
    settle = false
  ) {
    const repository = await readDeploymentMutationRepository(
      target.repo,
      github.read
    );
    assertCurrent();
    return deps.recovery.observeForAccount(
      { ...target, host: "github.com", repositoryId: repository.id },
      target.application,
      github,
      runId,
      deps.now,
      settle,
      assertCurrent
    );
  }

  function bindObservation(
    { executor, assertCurrent }: Awaited<ReturnType<typeof bind>>,
    signal: AbortSignal
  ) {
    return createApplicationDeleteObservation(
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
  }

  function requireRunId(runId: number) {
    if (!Number.isSafeInteger(runId) || runId < 1)
      throw new Error("Specify the exact GitHub delete run ID.");
  }

  function isOriginalSuccess(
    observed: NonNullable<Awaited<ReturnType<typeof observe>>>
  ) {
    return (
      observed.run?.terminal === true &&
      observed.run.conclusion === "success" &&
      observed.run.latestAttempt === 1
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
      const binding = await bind({ repo, application, environment }, context);
      const { target, login, executor, github, assertCurrent } = binding;
      const observation = bindObservation(binding, signal);
      let verifiedConflict:
        | Extract<
            Awaited<ReturnType<typeof observation.probeConflict>>,
            { state: "conflict" }
          >
        | undefined;
      const approve =
        (kind: Approval["kind"]) =>
        async (approval: Parameters<Execution["verifyApproval"]>[0]) => {
          assertCurrent();
          const approvalId = JSON.stringify([
            requestId,
            approval.correlationId,
            kind
          ]);
          let conflict: Approval["conflict"];
          if (kind === "force") {
            const evidence = verifiedConflict;
            const proof = approval.identity.forceProof;
            if (
              !evidence?.forceProof ||
              !proof ||
              evidence.forceProof.artifactId !== proof.artifactId ||
              evidence.forceProof.digest !== proof.digest
            )
              throw new Error(
                "The force approval has no matching conflict details."
              );
            conflict = {
              resourceState: evidence.resourceState,
              cleanupInventoryUnavailable: evidence.cleanupInventoryUnavailable,
              unrecoverableDeployments: [...evidence.unrecoverableDeployments],
              previouslyForced: evidence.forced,
              warning:
                "Force deletion can skip recipe cleanup and leave orphaned resources that may still incur charges."
            };
          }
          const decision = await confirm(
            {
              ...approval,
              requestId,
              kind,
              approvalId,
              ...(conflict ? { conflict } : {})
            },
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
          resolveDeployment: observation.resolveDeployment,
          send: async (args, options) => {
            await github.verifyIdentity();
            return executor.run(args, options);
          },
          redact: executor.redact
        },
        verifyApproval: approve("delete"),
        forceAuthorization: {
          async probeConflict(...args) {
            const evidence = await observation.probeConflict(...args);
            verifiedConflict =
              evidence.state === "conflict" ? evidence : undefined;
            return evidence;
          },
          verifyApproval: approve("force")
        },
        now: deps.now,
        id: deps.id,
        assertCurrent,
        recovery: deps.recovery,
        reportError: (error) => deps.reportError(executor.errorMessage(error))
      });
    },
    // Read before reconciliation removes the original dispatch evidence.
    async forcedResult(request: Target, runId: number, context: Context) {
      requireRunId(runId);
      const binding = await bind(request, context);
      const before = await observe(binding, runId);
      const unknown = {
        state: "unknown" as const,
        detail:
          "Radius could not verify the original successful delete attempt. Inspect the exact GitHub run and check for resources that may still exist."
      };
      if (!before || !isOriginalSuccess(before)) return unknown;
      const { repo, application } = binding.target;
      const result = await bindObservation(
        binding,
        context.signal
      ).readForcedResult({
        repo,
        application,
        runUrl: `https://github.com/${repo}/actions/runs/${runId}`
      });
      const after = await observe(binding, runId);
      if (
        !after ||
        !isOriginalSuccess(after) ||
        before.correlationId !== after.correlationId
      )
        return unknown;
      return result.state === "unknown" ?
          {
            ...result,
            detail: `${result.detail} Inspect the exact GitHub run and check for resources that may still exist.`
          }
        : result;
    },
    async status(request: Target, context: Context) {
      return observe(await bind(request, context));
    },
    async reconcile(request: Target, runId: number, context: Context) {
      requireRunId(runId);
      return observe(await bind(request, context), runId, true);
    }
  };
}
