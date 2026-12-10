import {
  DEPLOY_REPAIR_ATTEMPT_CAP,
  resolveDeployRepairLoop,
  resolveDeploymentTarget,
  type DeploymentStartInput,
  type DeploymentTarget,
  type DeploymentWorkspace,
  type DeploymentResource,
  type DeploymentState
} from "@radius-project/core";
import {
  createDeploymentOwner,
  type DeploymentInvocation,
  type DeploymentOwnerPorts
} from "./deployment-owner.js";
import type {
  DeployMonitorService,
  DeploymentGraphRecovery
} from "./deployment-monitor.js";
import type { WorkflowObservationScope } from "./workflow-observation-scope.js";
import { assertDeployDependencies } from "./deployment-service-dependencies.js";
import {
  createDeploymentRepairCoordinator,
  type DeploymentRepairDependencies
} from "./deployment-repair.js";
import type { DeploymentModelCheck } from "./deployment-model-check.js";
import type { DeployPreparationStage } from "@radius-project/core/modeling";

export type {
  DeploymentWorkspace,
  DeploymentStartInput
} from "@radius-project/core";

export interface DeploymentStartContext {
  workspace?: DeploymentWorkspace;
  resources?: DeploymentResource[];
  instanceId?: string;
  plannedGraph?: DeploymentGraphRecovery;
  modelSelection?: {
    resolve(target: Readonly<DeploymentTarget>): Promise<string | null>;
    isCurrent(): boolean;
  };
}

export interface DeploymentRuntimePorts extends DeploymentOwnerPorts {
  reserveMutation(
    target: Pick<DeploymentTarget, "repo" | "environment">
  ): Promise<(() => void) | null>;
  awsEnabled: boolean;
  resolveDefaultBranch(repo: string): Promise<string>;
  normalizeAppFile(path: string): string;
  resolveDeployment(
    repo: string,
    environment: string,
    compatibilityApplicationName: string
  ): Promise<{ status: string } | null>;
  statusBlocksMutation(status: string): boolean;
  createExecution(
    invocation: DeploymentInvocation<DeploymentState>,
    workspace: DeploymentWorkspace | undefined,
    plannedGraph?: DeploymentGraphRecovery
  ): { monitor: DeployMonitorService; observation: WorkflowObservationScope };
  delivery: Pick<
    DeploymentRepairDependencies,
    "sendRepair" | "sendNotice" | "redactDiagnostic" | "reportDiagnostic"
  >;
  /** The last check before admission, on the resolved target and model. */
  checkModel(target: Readonly<DeploymentTarget>): Promise<DeploymentModelCheck>;
}

/** Work a refused deploy needs before the same target can deploy. */
export interface DeploymentPreparation {
  target: Readonly<DeploymentTarget>;
  // The modeling stages to run, in order.
  stages: readonly DeployPreparationStage[];
  attemptId?: string;
}

export type DeploymentStartResult =
  | {
      ok: true;
      invocation: DeploymentInvocation<DeploymentState>;
      repairAttempt?: number;
      repairAttemptCap?: number;
    }
  | {
      ok: false;
      status: 400 | 409 | 503;
      error: string;
      preparation?: DeploymentPreparation;
    };

function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener("abort", finish, { once: true });
  });
}

function clonePending(resources: DeploymentResource[]): DeploymentResource[] {
  return resources.map((resource) => ({
    ...resource,
    deployStatus: "pending",
    ...(resource.outputResources ?
      { outputResources: clonePending(resource.outputResources) }
    : {})
  }));
}

/** One runtime/session authority, shared by panel and direct-tool consumers. */
export function createDeploymentRuntime(ports: DeploymentRuntimePorts) {
  assertDeployDependencies("createDeploymentRuntime", ports, [
    "reserveMutation",
    "now",
    "id",
    "reportError",
    "resolveDefaultBranch",
    "normalizeAppFile",
    "resolveDeployment",
    "statusBlocksMutation",
    "createExecution",
    "checkModel"
  ]);
  if (typeof ports.awsEnabled !== "boolean")
    throw new Error("createDeploymentRuntime requires awsEnabled.");
  const owner = createDeploymentOwner<DeploymentState>(ports);
  async function publishDelivery(
    invocation: DeploymentInvocation<DeploymentState>,
    deliver: () => Promise<unknown>
  ): Promise<void> {
    try {
      const pending = deliver();
      owner.publish(invocation);
      await pending;
    } finally {
      owner.publish(invocation);
    }
  }

  const repair = createDeploymentRepairCoordinator({
    ...ports.delivery,
    scheduleRetry(identity, callback, milliseconds) {
      const current = owner.lookup({ attemptId: identity.attemptId });
      if (
        current.kind !== "found" ||
        current.invocation.generation !== identity.generation
      )
        return;
      const invocation = current.invocation;
      void owner
        .observeDelivery(invocation, async () => {
          await wait(milliseconds, invocation.signal);
          if (!invocation.signal.aborted && owner.isCurrent(invocation))
            await publishDelivery(invocation, callback);
        })
        .catch(ports.reportError);
    }
  });

  async function admit(
    input: DeploymentStartInput,
    context: DeploymentStartContext
  ): Promise<DeploymentStartResult> {
    const previous =
      input.attemptId ? owner.lookup({ attemptId: input.attemptId })
      : input.repo && input.environment ?
        owner.lookupTarget({
          repo: input.repo,
          environment: input.environment
        })
      : owner.lookup();
    if (input.attemptId && previous.kind !== "found")
      return {
        ok: false,
        status: 409,
        error: "The repair attempt is no longer current. Nothing was deployed."
      };
    if (previous.kind === "ambiguous" && (!input.repo || !input.environment))
      return {
        ok: false,
        status: 400,
        error:
          "More than one deployment is known. Specify repo and environment."
      };
    const prior = previous.kind === "found" ? previous.invocation : undefined;
    const loop = resolveDeployRepairLoop(prior?.state ?? {}, input.attemptId);
    if (loop.error) return { ok: false, status: 409, error: loop.error };
    let resolved: ReturnType<typeof resolveDeploymentTarget>;
    try {
      const options = {
        previous: prior?.target,
        previousAppFile: prior?.state.deployParams?.appFile,
        workspace: context.workspace,
        awsEnabled: ports.awsEnabled,
        normalizeAppFile: ports.normalizeAppFile
      };
      resolved = resolveDeploymentTarget(input, options);
    } catch (error) {
      return {
        ok: false,
        status: 400,
        error: ports.delivery.redactDiagnostic(
          `Invalid deployment model: ${error instanceof Error ? error.message : String(error)}`
        )
      };
    }
    if ("error" in resolved) return { ok: false, ...resolved };
    const { target } = resolved;
    const { repo } = target;
    const eligiblePrior =
      prior &&
      prior.target.repo.toLowerCase() === repo.toLowerCase() &&
      prior.target.environment.toLowerCase() ===
        target.environment.toLowerCase();
    const inheritedModel =
      (
        input.appFile === undefined &&
        eligiblePrior &&
        prior.target.branch === target.branch &&
        prior.state.deployParams?.appFile !== undefined
      ) ?
        prior.state.deployParams.appFile
      : undefined;
    const inheritedPrior = Boolean(
      prior &&
      (input.attemptId ||
        !input.repo ||
        (eligiblePrior &&
          (!input.environment ||
            !input.branch ||
            !input.provider ||
            inheritedModel !== undefined)))
    );
    const admissionCurrent = () =>
      !owner.isShuttingDown() &&
      (!inheritedPrior || (prior !== undefined && owner.isCurrent(prior)));
    const reservation = owner.reserve(target, "deploy");
    if (!reservation)
      return {
        ok: false,
        status: 409,
        error:
          "Another deployment operation for this repository and environment is in progress."
      };
    let releaseMutation: (() => void) | undefined;
    try {
      // Preserve the legacy remote lookup; the model application name can differ.
      const compatibilityApplicationName = repo.slice(repo.indexOf("/") + 1);
      let remote: { status: string } | null;
      try {
        const release = await ports.reserveMutation(target);
        if (!release)
          return {
            ok: false,
            status: 409,
            error:
              "Another deployment mutation owns this environment. No deployment was dispatched."
          };
        releaseMutation = release;
        remote = await ports.resolveDeployment(
          repo,
          target.environment,
          compatibilityApplicationName
        );
      } catch (error) {
        return {
          ok: false,
          status: 503,
          error: ports.delivery.redactDiagnostic(
            `Could not verify the deployment target: ${error instanceof Error ? error.message : String(error)}`
          )
        };
      }
      if (!admissionCurrent())
        return {
          ok: false,
          status: 409,
          error:
            "The deployment context changed while checking its target. Nothing was deployed."
        };
      if (remote && ports.statusBlocksMutation(remote.status))
        return {
          ok: false,
          status: 409,
          error: "A remote deployment operation is already in progress."
        };
      if (!target.branch) {
        try {
          target.branch = (await ports.resolveDefaultBranch(repo)).trim();
          if (!target.branch)
            throw new Error(
              "GitHub returned no deployment branch. Specify branch explicitly."
            );
        } catch (error) {
          return {
            ok: false,
            status: 503,
            error: ports.delivery.redactDiagnostic(
              `Could not resolve the deployment branch: ${error instanceof Error ? error.message : String(error)}`
            )
          };
        }
      }
      if (!admissionCurrent())
        return {
          ok: false,
          status: 409,
          error:
            "The deployment context changed while checking its branch. Nothing was deployed."
        };
      let selectionCurrent = () => true;
      if (
        context.modelSelection &&
        input.appFile === undefined &&
        inheritedModel === undefined &&
        !input.attemptId
      ) {
        const selection = context.modelSelection;
        selectionCurrent = () => selection.isCurrent();
        const current = () => admissionCurrent() && selection.isCurrent();
        if (!current())
          return {
            ok: false,
            status: 409,
            error: "The model selection changed. Nothing was deployed."
          };
        let selected: string | null;
        try {
          selected = await selection.resolve(Object.freeze({ ...target }));
        } catch (error) {
          return {
            ok: false,
            status: 503,
            error: ports.delivery.redactDiagnostic(
              `Could not resolve the application model: ${error instanceof Error ? error.message : String(error)}`
            )
          };
        }
        if (!current())
          return {
            ok: false,
            status: 409,
            error: "The model selection changed. Nothing was deployed."
          };
        if (!selected)
          return {
            ok: false,
            status: 400,
            error:
              "No Radius application model was found on the selected branch."
          };
        try {
          target.appFile = ports.normalizeAppFile(selected);
        } catch (error) {
          return {
            ok: false,
            status: 400,
            error: ports.delivery.redactDiagnostic(
              error instanceof Error ? error.message : String(error)
            )
          };
        }
      }
      let check: DeploymentModelCheck;
      try {
        check = await ports.checkModel(Object.freeze({ ...target }));
      } catch (error) {
        return {
          ok: false,
          status: 503,
          error: ports.delivery.redactDiagnostic(
            `Could not check the application model: ${error instanceof Error ? error.message : String(error)}. Nothing was deployed.`
          )
        };
      }
      if (!admissionCurrent() || !selectionCurrent())
        return {
          ok: false,
          status: 409,
          error:
            "The deployment context changed while checking its model. Nothing was deployed."
        };
      if (check.kind === "refuse")
        return { ok: false, status: check.status, error: check.error };
      if (check.kind === "prepare")
        return {
          ok: false,
          status: 409,
          error: check.error,
          preparation: {
            target: Object.freeze({ ...target }),
            stages: Object.freeze([...check.stages]),
            ...(input.attemptId ? { attemptId: input.attemptId } : {})
          }
        };
      const { appFile: _selectedAppFile, ...repeatTarget } = target;
      const repeatAppFile =
        loop.repairLoop ?
          prior?.state.deployParams?.appFile
        : (input.appFile ?? inheritedModel);
      const state: DeploymentState = {
        envName: target.environment,
        workspaceBranch:
          (
            context.workspace?.repo.toLowerCase() === repo.toLowerCase() &&
            context.workspace.branch === target.branch
          ) ?
            context.workspace.branch
          : undefined,
        deployParams: {
          ...repeatTarget,
          targetRepo: repo,
          ...(repeatAppFile !== undefined ? { appFile: target.appFile } : {})
        },
        deployingRepo: repo,
        deployingBranch: target.branch,
        deployingProvider: target.provider,
        deployingResources: clonePending(context.resources ?? []),
        deployStatus: "in_progress",
        deployError: null,
        deployErrorKind: null,
        deployErrorBranch: null,
        deployErrorPaths: null,
        deployRunUrl: null,
        deployRunId: null,
        deployedGraph: null,
        deployLogs: [],
        deployLogBase: 0,
        deployRepairing: loop.repairLoop,
        deployHandoffState: loop.repairLoop ? "delivered" : "idle",
        deployHandoffAttempts:
          loop.repairLoop ? (prior?.state.deployHandoffAttempts ?? 0) : 0,
        deployRepairAttempts: loop.repairAttempt,
        deployNoticeState: "idle",
        deployNoticeAttempts: 0
      };
      const invocation = owner.begin(
        target,
        state,
        reservation,
        input.attemptId
      );
      state.deployAttempt = {
        ...target,
        targetRepo: repo,
        id: invocation.attemptId
      };
      state.deployGeneration = invocation.generation;
      const isCurrent = () =>
        owner.isCurrent(invocation) && !invocation.signal.aborted;
      const log = (message: string) => {
        if (!isCurrent()) return;
        const logs = state.deployLogs ?? [];
        state.deployLogs = logs;
        logs.push(ports.delivery.redactDiagnostic(message));
        if (logs.length > 4000) {
          const dropped = logs.length - 4000;
          logs.splice(0, dropped);
          state.deployLogBase = (state.deployLogBase ?? 0) + dropped;
        }
        owner.publish(invocation);
      };
      const workspace =
        context.workspace ? Object.freeze({ ...context.workspace }) : undefined;
      const monitoring = owner.run(invocation, async () => {
        let execution:
          ReturnType<DeploymentRuntimePorts["createExecution"]> | undefined;
        try {
          execution = ports.createExecution(
            invocation,
            workspace,
            context.plannedGraph
          );
          invocation.signal.addEventListener(
            "abort",
            execution.observation.stop,
            { once: true }
          );
          await execution.monitor.run({
            entry: { state, observation: execution.observation },
            repo,
            branch: target.branch,
            provider: target.provider,
            requestedEnvironment: target.environment,
            appFile: target.appFile,
            resources: state.deployingResources ?? [],
            log,
            onProgress: () => owner.publish(invocation),
            isCurrent
          });
          if (!isCurrent()) return;
          if (state.deployStatus === "in_progress")
            throw new Error(
              "Monitoring ended without confirming the workflow outcome."
            );
        } catch (error) {
          if (!isCurrent()) return;
          state.deployStatus = "failed";
          state.deployErrorKind ??= "run-unconfirmed";
          const reason = error instanceof Error ? error.message : String(error);
          state.deployError ??= ports.delivery.redactDiagnostic(
            `Deploy monitoring stopped unexpectedly: ${reason}`
          );
          log(`\u274c Deploy monitor stopped unexpectedly: ${reason}`);
          ports.reportError(error);
        } finally {
          if (execution) {
            invocation.signal.removeEventListener(
              "abort",
              execution.observation.stop
            );
            execution.observation.stop();
          }
          owner.publish(invocation);
        }
      });
      const releaseAfterMonitoring = releaseMutation;
      releaseMutation = undefined;
      void monitoring
        .then(
          () => {
            releaseAfterMonitoring?.();
            if (isCurrent())
              return owner.observeDelivery(invocation, () =>
                publishDelivery(invocation, () =>
                  repair.coordinate({
                    appFile: invocation.target.appFile,
                    state,
                    attemptId: invocation.attemptId,
                    generation: invocation.generation,
                    repo,
                    branch: target.branch,
                    instanceId: context.instanceId,
                    isCurrent
                  })
                )
              );
          },
          (error: unknown) => {
            releaseAfterMonitoring?.();
            throw error;
          }
        )
        .catch(ports.reportError);
      return {
        ok: true,
        invocation,
        ...(loop.repairLoop ?
          {
            repairAttempt: loop.repairAttempt,
            repairAttemptCap: DEPLOY_REPAIR_ATTEMPT_CAP
          }
        : {})
      };
    } finally {
      // Once admitted, the tracked task (not a wall-clock lease) holds the target.
      owner.release(reservation);
      releaseMutation?.();
    }
  }

  return {
    owner,
    start(input: DeploymentStartInput, context: DeploymentStartContext = {}) {
      const capturedContext: DeploymentStartContext = {
        ...context,
        workspace: context.workspace ? { ...context.workspace } : undefined,
        resources:
          context.resources ? clonePending(context.resources) : undefined
      };
      const capturedInput = { ...input };
      if (capturedInput.attemptId === "") delete capturedInput.attemptId;
      return owner.trackAdmission(() => admit(capturedInput, capturedContext));
    }
  };
}

export type DeploymentRuntime = ReturnType<typeof createDeploymentRuntime>;
