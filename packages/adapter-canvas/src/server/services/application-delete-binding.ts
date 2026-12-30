import {
  applicationDeleteRunTitle,
  createDeploymentObservationBindings,
  resolveDeleteTemplateCommit,
  readDeploymentMutationRepository,
  type ApplicationDeleteRecovery,
  type createDeploymentLookup,
  type createDeploymentRepository
} from "@radius-project/adapter-shared";
import {
  deleteApplicationProviderFile,
  admitApplicationDelete,
  sameAdmittedApplicationDelete,
  WORKFLOW_READ_LIMITS
} from "@radius-project/core";
import type { SelectedGhExecutor } from "../../gh.js";
import {
  deleteApplicationWorkflowFiles,
  generateDeleteWorkflow
} from "../../infra.js";
import type { DeploymentsDependencies } from "../routes/deployments.js";
import {
  probeDeleteConflict,
  readForcedDeleteResult,
  type DeleteConflictDependencies
} from "./delete-conflict.js";
import {
  assertDeleteApplicationRun,
  assertOriginalFailedDeleteRun,
  createSelectedDeleteGitHub,
  createSelectedDeleteRecoveryGitHub,
  executeGuardedApplicationDelete
} from "./guarded-application-delete.js";
import { createWorkflowObservationScope } from "./workflow-observation-scope.js";

type Execute = Parameters<typeof createDeploymentRepository>[0]["execute"];
type ResolveDeployment = ReturnType<
  typeof createDeploymentLookup
>["resolveEnvDeployment"];
type GuardedDelete = Parameters<typeof executeGuardedApplicationDelete>[0];
type BindDelete = DeploymentsDependencies["bindDelete"];

interface ApplicationDeleteBindingDependencies {
  readDeleteLogin: DeploymentsDependencies["readDeleteLogin"];
  createExecutor(login: string): Promise<SelectedGhExecutor>;
  isShuttingDown(): boolean;
  onExecutionShutdown(listener: () => void): () => void;
  resolveDeploymentWith(
    execute: Execute,
    redact: SelectedGhExecutor["redact"]
  ): ResolveDeployment;
  awsEnabled: boolean;
  // The repository's delete dispatcher keeps the jobs these switches add.
  gcpEnabled?: boolean;
  pluginCloudsEnabled?: boolean;
  now: GuardedDelete["now"];
  id: GuardedDelete["id"];
  sleep: GuardedDelete["sleep"];
  recovery: ApplicationDeleteRecovery;
}

const workflowFile = "delete-application.yml";
const accountChanged =
  "The GitHub account changed. Refresh the deployment listing and confirm again.";

export function createApplicationDeleteBinding(
  deps: ApplicationDeleteBindingDependencies
): BindDelete {
  if (typeof deps.recovery?.execute !== "function")
    throw new Error("Missing application delete recovery dependency.");
  return async (login) => {
    const assertCurrent = () => {
      if (deps.isShuttingDown())
        throw new Error("The Radius deletion runtime has shut down.");
    };
    assertCurrent();
    if (!login || login !== (await deps.readDeleteLogin()))
      throw new Error(accountChanged);
    const executor = await deps.createExecutor(login);
    if (executor.login !== login)
      throw new Error("GitHub deletion account could not be verified.");
    await executor.verifyIdentity();
    const observation = createApplicationDeleteObservation(
      deps,
      executor,
      assertCurrent
    );
    const github = createSelectedDeleteRecoveryGitHub(executor);
    const operatorGitHub = {
      ...github,
      async verifyIdentity() {
        assertCurrent();
        if (login !== (await deps.readDeleteLogin()))
          throw new Error(accountChanged);
        await github.verifyIdentity();
        assertCurrent();
      }
    };
    const identify = async (target: GuardedDelete["target"]) => {
      const { id } = await readDeploymentMutationRepository(
        target.repo,
        github.read
      );
      return { ...target, host: "github.com", repositoryId: id };
    };
    const { recovery } = deps;
    const selected: Awaited<ReturnType<BindDelete>> = {
      ...observation,
      operatorRecovery: {
        async inspect(target) {
          return recovery.inspectUnconfirmed(
            await identify(target),
            target.application,
            operatorGitHub
          );
        },
        async abandon(target, correlationId) {
          return recovery.abandonUnconfirmed(
            await identify(target),
            {
              application: target.application,
              correlationId,
              acceptLateDeleteRisk: true
            },
            operatorGitHub,
            deps.now
          );
        }
      },
      async reconcile(target, recoveryRunId) {
        const observed = await recovery.reconcile(
          await identify(target),
          github,
          recoveryRunId === undefined ? undefined : (
            {
              application: target.application,
              runId: recoveryRunId,
              now: deps.now
            }
          )
        );
        if (!observed) return null;
        if (observed.settled)
          return {
            settled: true,
            message:
              "The original delete workflow finished. Refresh the deployment and confirm again before sending a new request."
          };
        const correlation = observed.pending.intent.correlationId;
        if (observed.run?.terminal)
          return {
            settled: false,
            message:
              "The deployment mutation claim changed during reconciliation. Refresh and check it again. Radius did not resend it."
          };
        return {
          settled: false,
          message:
            recoveryRunId === undefined ?
              `The original delete may still be in progress (${correlation}). The target remains blocked. Radius did not resend it.`
            : `GitHub did not verify run ${recoveryRunId} as the finished original delete (${correlation}). The target remains blocked. Radius did not resend it.`
        };
      },
      async execute(target, identity, force, confirmed) {
        const github = createSelectedDeleteGitHub(executor);
        const sourceRevision = await resolveDeleteTemplateCommit(github.read);
        const includeGcp = deps.gcpEnabled === true;
        const includePlugins = deps.pluginCloudsEnabled === true;
        const generated = await generateDeleteWorkflow(
          target.environment,
          {
            includeAws: deps.awsEnabled,
            includeGcp,
            includePlugins,
            fetchTemplate: async (name, ref) => {
              const file = await github.file(
                "radius-project/ai-extensions",
                `.github/extension/${name}`,
                ref
              );
              if (!file)
                throw new Error(
                  `The trusted ${name} workflow template is unavailable.`
                );
              return file.content;
            }
          },
          sourceRevision
        );
        const workflows = Object.fromEntries(
          deleteApplicationWorkflowFiles(
            deps.awsEnabled,
            includeGcp,
            includePlugins
          ).map((name) => [name, generated[name]])
        );
        if (
          !generated[workflowFile].includes("approved_force_proof:") ||
          !workflows[
            deleteApplicationProviderFile(identity.provider)
          ]?.includes("approved-force-proof:")
        )
          throw new Error(
            "The configured Radius workflow source does not support guarded application deletion."
          );
        return executeGuardedApplicationDelete({
          target,
          identity,
          force,
          executor,
          workflows,
          now: deps.now,
          id: deps.id,
          sleep: deps.sleep,
          recovery: deps.recovery,
          assertCurrent,
          verifyApproval: async () => {
            if (login !== (await deps.readDeleteLogin()))
              throw new Error(accountChanged);
            // Recheck the row the user confirmed, then that it still
            // dispatches the same record.
            const refreshed = await admitApplicationDelete(
              target,
              confirmed,
              force,
              selected
            );
            if (
              refreshed.kind !== "admitted" ||
              !sameAdmittedApplicationDelete(identity, refreshed.identity)
            )
              throw new Error(
                "The deployment or force evidence changed. Refresh the deployment listing and confirm again."
              );
          }
        });
      },
      discover(target, correlation, since) {
        return createSelectedDeleteGitHub(executor).discover(
          target.repo,
          applicationDeleteRunTitle(target, correlation),
          since
        );
      }
    };
    return selected;
  };
}

export function createApplicationDeleteObservation(
  deps: Pick<
    ApplicationDeleteBindingDependencies,
    "resolveDeploymentWith" | "onExecutionShutdown"
  >,
  executor: SelectedGhExecutor,
  assertCurrent: () => void
): Pick<
  Awaited<ReturnType<BindDelete>>,
  "resolveDeployment" | "probeConflict" | "readForcedResult"
> {
  const execute: Execute = (command, args, options, callback) => {
    if (command !== "gh")
      throw new Error("Deletion observation only uses GitHub.");
    void executor.run(args, { ...options, beforeExecute: assertCurrent }).then(
      (result) =>
        callback(
          result.code === 0 ?
            null
          : { code: result.code, message: result.stderr },
          result.stdout,
          result.stderr
        ),
      (error: unknown) =>
        callback({ code: 1, message: executor.errorMessage(error) }, "", "")
    );
    return {};
  };
  const resolveEnvDeployment = deps.resolveDeploymentWith(
    execute,
    executor.redact
  );
  const reads = createDeploymentObservationBindings({
    execute,
    redactDiagnostic: executor.redact
  });
  async function readRunArtifacts<T>(
    assertRun: typeof assertDeleteApplicationRun,
    use: (
      artifacts: Pick<
        DeleteConflictDependencies,
        "listArtifacts" | "downloadArtifact"
      >
    ) => Promise<T>
  ): Promise<T> {
    const scope = createWorkflowObservationScope(
      reads.createDeployStatusReader
    );
    const stopListening = deps.onExecutionShutdown(() => scope.stop());
    try {
      const read = scope.observe(
        executor,
        WORKFLOW_READ_LIMITS.deleteConflictMs
      );
      return await use({
        async listArtifacts(repo, runId) {
          await assertRun(
            repo,
            runId,
            createSelectedDeleteGitHub(executor).read
          );
          return reads.listWorkflowArtifacts(
            repo,
            runId,
            undefined,
            read.context
          );
        },
        downloadArtifact: (repo, artifact) =>
          reads.downloadWorkflowArtifact(repo, artifact, read.context)
      });
    } finally {
      stopListening();
      scope.stop();
    }
  }
  return {
    resolveDeployment: (target) =>
      resolveEnvDeployment(target.repo, target.environment, target.application),
    probeConflict: (target, admitted) =>
      readRunArtifacts(assertOriginalFailedDeleteRun, (artifacts) =>
        probeDeleteConflict(
          target,
          { resolveEnvDeployment, ...artifacts },
          admitted
        )
      ),
    readForcedResult: (target) =>
      readRunArtifacts(assertDeleteApplicationRun, (artifacts) =>
        readForcedDeleteResult(target, artifacts)
      )
  };
}
