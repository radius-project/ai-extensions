import { GCP_OFF, type GcpSwitch } from "../gcp-switch.js";
import {
  createGcpEnvironmentAccess,
  type GcloudRunner,
  type GkeKubectl
} from "../server/services/gcp-environment-access.js";
import {
  assertSetupExecutionActive,
  isSetupExecutionInterrupted
} from "@radius-project/core";
import { resolveGhCommandPresentation } from "../gh-command-resolution.js";
import { getGitHubIdentity, getGhPackageCredentials } from "../gh.js";
import type { SelectedGhExecutor } from "../gh.js";
import { type AwsEnvironmentAccess } from "../server/services/aws-environment-access.js";
import { removeAwsDeployIdentityLock } from "../server/services/aws-deploy-identity-lock.js";
import { releaseRecordedAwsLock } from "../server/services/aws-recorded-lock.js";
import {
  isAwsCleanupArtifactType,
  rollbackAwsSetupArtifacts
} from "../server/services/aws-setup-rollback.js";
import { buildVerifyWorkflowDispatchArgs } from "../verification-plan.js";
import {
  operations,
  isTerminalState,
  enterStage,
  addLegacyStep,
  setContext,
  setCanonicalEnvironment,
  getSetupArtifactLedger,
  recordGitHubEnvironment,
  promoteCreatedGitHubEnvironment,
  recordCleanupState,
  finish,
  announceOperationTerminal,
  shouldStop,
  stopAtBoundary,
  setCommandState,
  providerMutationId,
  provenOwnedCleanupTargets,
  unresolvedProviderMutations,
  STAGE_AUTHORIZE_IDENTITY,
  STAGE_VERIFY
} from "../operations.js";
import type { SetupCleanupResult } from "../operations.js";
import {
  isGitHubRateLimitError,
  isSelectedGhAuthorizationError,
  selectedCommandAuthorizationError
} from "../deploy.js";
import { createDeployStatusReader } from "../deploy-artifacts.js";
import { createWorkflowObservationScope } from "../server/services/workflow-observation-scope.js";
import { type OperationControlService } from "../server/services/operation-control.js";
import { honorStopBoundary } from "../server/services/operation-stop-boundary.js";
import {
  persistBestEffort,
  persistMutationCheckpoint
} from "../server/services/setup-checkpoint.js";
import {
  CLEANUP_COMMANDS,
  cleanupRemovedGitHubEnvironment
} from "../server/services/cleanup-commands.js";
import type { CleanupCommandKind } from "../server/services/cleanup-commands.js";
import { createWorkflowRollbackPorts } from "../server/services/workflow-rollback-ports.js";
import type { SetupServices } from "../server/services/setup-outcome.js";
import type { EnvironmentAccountContext } from "./environment-account-context.js";
import {
  ProviderMutationRecoveryError,
  recordProviderReconciliationFailure
} from "../server/services/provider-mutation-recovery.js";
import {
  pendingBranchDelete,
  reconcileRecoveredBranchDelete
} from "../server/services/recovered-branch-delete.js";
import {
  branchRefListingArgs,
  branchRefReadArgs
} from "../server/services/branch-absence.js";
import { selectedEnvironmentReader } from "../server/services/github-environment.js";
import {
  cleanupDeletionKind,
  isCleanupDeletionKind
} from "../server/services/cleanup-deletion-journal.js";
import {
  readRecoveredVerificationIdentity,
  recoverVerificationRun,
  verificationActionsUrl
} from "../server/services/recovered-verification-run.js";
import { planRecoveredCleanup } from "../server/services/recovered-cleanup-command.js";
import type { DeletionOperation } from "../server/services/environment-deletion.js";
import { runEnvironmentOperationWorkflow } from "../server/services/environment-operation.js";
import type { EnvironmentOperationRecord } from "../server/services/environment-operation.js";
import {
  monitorVerificationWithSelectedAccount,
  verificationAcquisitionExpiredCopy,
  verificationTrackingDeadline
} from "../server/services/verification-retry.js";
import { runVerificationRetry as runSelectedVerificationRetry } from "../server/services/verification-retry-runner.js";
import { monitorSetupVerification } from "@radius-project/core";
import {
  type VerificationStatusInput,
  type VerificationStatusResult
} from "../server/services/verification-status.js";
import type { EnvironmentExecutionOwner } from "./environment-execution-owner.js";
import { createSetupExecution } from "./setup-execution.js";
import { errorMessage, optionalString } from "./util.js";
import {
  type CommandResult,
  type EnvironmentOperationRunner,
  VERIFY_WORKFLOW_FILE,
  cleanupProviderRecoveryDisposition,
  resolveCleanupGitHubContext,
  quarantineUnsettledCleanupDeletions,
  cleanupAzureSetupArtifacts,
  rollbackGitHubEnvironmentVariableArtifacts,
  rollbackCommittedWorkflowFiles,
  cleanupGitHubEnvironmentArtifact,
  finalizeSetupFailure,
  preflightRepoAdmin,
  preflightGhcrPackageWriteAccess,
  runCliCommand,
  runAwsCli,
  runGitHubJsonRequest
} from "./environment-setup-effects.js";
const GH_COMMAND_PRESENTATION = resolveGhCommandPresentation();
export interface EnvironmentOperationExecutionDependencies {
  // The AWS developer switch. Cleanup runs no AWS command while it is off.
  awsEnabled: boolean;
  // The GCP switch, off unless the composition root turns GCP on, and the
  // gcloud GCP setup runs with the developer's account.
  gcp?: GcpSwitch;
  runGcloud?: GcloudRunner;
  withGkeKubectl?: GkeKubectl;
  invalidateEnvironmentListing: (repo: string) => void;
  awsEnvironmentAccess: Pick<
    AwsEnvironmentAccess<EnvironmentOperationRecord>,
    "setup" | "release" | "rollback"
  >;
  executionOwner: EnvironmentExecutionOwner;
  scope: ReturnType<EnvironmentExecutionOwner["attachRuntime"]>;
  accountContext: EnvironmentAccountContext;
  setupServices: SetupServices;
  verificationStatus(
    input: VerificationStatusInput
  ): Promise<VerificationStatusResult>;
  admitRecoveryRollback(
    operationId: string,
    isCurrent: () => boolean
  ): Promise<void>;
  presentation?: { instanceId: string };
  environmentOperationRunner?: EnvironmentOperationRunner;
  runDeletion?(operation: DeletionOperation): Promise<void>;
}

export async function admitRecoveryRollback(
  control: OperationControlService,
  operationId: string,
  isCurrent: () => boolean,
  instanceId?: string
): Promise<void> {
  const result = await control({
    instanceId,
    operationId,
    isCurrent,
    command: "rollback"
  });
  if (result.status >= 400) {
    throw new Error(
      typeof result.body.error === "string" ?
        result.body.error
      : `Operation control failed with status ${result.status}.`
    );
  }
}

export function createEnvironmentOperationExecution(
  dependencies: EnvironmentOperationExecutionDependencies
) {
  const {
    awsEnvironmentAccess,
    executionOwner,
    accountContext,
    invalidateEnvironmentListing,
    setupServices,
    scope: attachment
  } = dependencies;
  const instanceId = dependencies.presentation?.instanceId;
  if (!accountContext)
    throw new Error("Missing request coordinator dependency: accountContext");
  if (typeof dependencies.awsEnabled !== "boolean")
    throw new Error("Missing request coordinator dependency: awsEnabled");
  if (typeof invalidateEnvironmentListing !== "function")
    throw new Error(
      "Missing request coordinator dependency: invalidateEnvironmentListing"
    );
  if (
    typeof awsEnvironmentAccess?.setup !== "function" ||
    typeof awsEnvironmentAccess.release !== "function" ||
    typeof awsEnvironmentAccess.rollback !== "function"
  )
    throw new Error(
      "Missing request coordinator dependency: awsEnvironmentAccess"
    );
  for (const name of ["authorizeAzure", "configureEnvironment"] as const) {
    if (typeof setupServices?.[name] !== "function") {
      throw new Error(
        `Missing request coordinator dependency: setupServices.${name}`
      );
    }
  }
  if (typeof dependencies.verificationStatus !== "function") {
    throw new Error(
      "Missing request coordinator dependency: verificationStatus"
    );
  }
  const githubAccountCoordinator = accountContext.coordinator;

  // Every server-owned runner saves through the same registry and reports
  // through the same diagnostic channel, so the wiring is bound once rather
  // than rebuilt at each write.
  const saveOperation = (operation: any): Promise<boolean> =>
    persistBestEffort({
      operation,
      persist: () => operations.persist(),
      report: (diagnostic) => operations.report?.(diagnostic)
    });

  const execution = createSetupExecution({
    scope: attachment,
    deferAdmissionRecovery: executionOwner.deferAdmissionRecovery,
    getOperation: (operationId) => operations.get(operationId),
    persist: () => operations.persist(),
    report: (diagnostic) => operations.report?.(diagnostic),
    isShuttingDown: (operationId) =>
      attachment.isShuttingDown() ||
      (operations.get(operationId)?.kind === "delete" &&
        executionOwner.isShuttingDown(instanceId)),
    deferRecovery: queueMicrotask,
    admitRecoveryRollback: dependencies.admitRecoveryRollback,
    claimVerificationMonitor: executionOwner.claimVerificationMonitor,
    runOperation: runEnvironmentOperation,
    runVerificationRetry,
    runVerificationContinuation: runRecoveredVerificationContinuation,
    observeRecoveredVerification: (operation) =>
      monitorVerificationAsSelectedAccount(operation, (executor) =>
        resolveRecoveredVerificationRun(operation, executor)
      ),
    runCleanup: runCleanupCommand,
    recoverBranchDelete: runRecoveredBranchDelete,
    recoverCleanup: runRecoveredCleanup
  });

  async function monitorVerification(operationId: string): Promise<void> {
    const initialOperation = operations.get(operationId);
    const deadline = verificationTrackingDeadline(
      initialOperation || { operationId },
      Date.now
    );
    const observation = createWorkflowObservationScope(
      createDeployStatusReader
    );
    const stopListening = executionOwner.onShutdown(() => observation.stop());
    try {
      await monitorSetupVerification(deadline, {
        current: () => {
          if (attachment.isShuttingDown()) return undefined;
          const op = operations.get(operationId);
          return op ?
              {
                active: !op.endedAt && op.currentStage === STAGE_VERIFY,
                stopRequested: shouldStop(op)
              }
            : undefined;
        },
        observe: async () => {
          const op = operations.get(operationId);
          const outcome = await dependencies.verificationStatus({
            repo: op?.repo || "",
            environment: op?.environment,
            operationId,
            observation
          });
          if (outcome.status < 200 || outcome.status >= 300) {
            throw new Error(
              outcome.body.error ||
                `Verification status failed with HTTP ${outcome.status}.`
            );
          }
          return outcome.body;
        },
        stop: async () => {
          const op = operations.get(operationId);
          if (!op) return;
          stopAtBoundary(op, "verification-observation", { announce: false });
          const saved = await saveOperation(op);
          if (saved) announceOperationTerminal(op);
        },
        expire: async (message) => {
          const op = operations.get(operationId);
          if (!op || op.endedAt) return;
          finish(op, "failed_partial", {
            failure: {
              code: "verification-tracking-expired",
              stage: op.currentStage,
              stepSeq: null,
              message,
              classification: "user-fixable",
              evidence: null
            }
          });
          await saveOperation(op);
        },
        now: Date.now,
        sleep: (milliseconds) => observation.delay(milliseconds),
        jitter: () => Math.floor(Math.random() * 1000)
      });
    } finally {
      stopListening();
      observation.stop();
    }
  }

  async function monitorVerificationAsSelectedAccount(
    op: any,
    beforeMonitor?: (executor: SelectedGhExecutor) => Promise<boolean>
  ): Promise<void> {
    const observation = createWorkflowObservationScope(
      createDeployStatusReader
    );
    const stopListening = executionOwner.onShutdown(() => observation.stop());
    try {
      await monitorVerificationWithSelectedAccount(op, {
        isStopped: attachment.isShuttingDown,
        createExecutor: (login) =>
          githubAccountCoordinator.createReadOnlyExecutor(login),
        registerExecutor: (operationId, executor) =>
          accountContext.registerExecutor(operationId, executor),
        beforeMonitor,
        monitor: monitorVerification,
        accountUnavailable: async (operation, login, detail) => {
          operation.verification = {
            ...(operation.verification || {}),
            accountUnavailablePhase:
              operation.verification?.runId ? "monitor" : "dispatch"
          };
          const account = login ? `@${login}` : "the saved GitHub account";
          addLegacyStep(
            operation,
            `❌ Could not use ${account} to resume credential verification.`
          );
          finish(operation, "failed_partial", {
            failure: {
              code:
                login ?
                  "verification-retry-github-account-unavailable"
                : "verification-retry-github-account-missing",
              stage: STAGE_VERIFY,
              stepSeq: null,
              message:
                login ?
                  `Radius could not use @${login} to resume credential verification. Re-check that account and retry verification.`
                : "Radius cannot resume credential verification because this operation has no saved GitHub account. Start a new environment setup.",
              classification: "user-fixable",
              evidence: detail
            }
          });
          await saveOperation(operation);
        },
        trackingExpired: async (operation, expiration) => {
          const copy = verificationAcquisitionExpiredCopy("resume", expiration);
          finish(operation, "failed_partial", {
            failure: {
              code: "verification-tracking-expired",
              stage: STAGE_VERIFY,
              stepSeq: null,
              message: copy.message,
              classification: "user-fixable",
              evidence: expiration.detail
            }
          });
          await saveOperation(operation);
        },
        isRateLimitError: (error) => isGitHubRateLimitError(error),
        now: Date.now,
        sleep: (milliseconds) => observation.delay(milliseconds),
        errorMessage
      });
    } finally {
      stopListening();
      observation.stop();
    }
  }

  async function runEnvironmentOperation(operationId: string): Promise<void> {
    if (dependencies.environmentOperationRunner) {
      await dependencies.environmentOperationRunner(operationId);
      return;
    }
    const op = operations.get(operationId);
    if (!op) return;
    if (op.kind === "delete") {
      if (!dependencies.runDeletion) {
        throw new Error(
          "Environment deletion requires the server-ready deletion runner."
        );
      }
      await dependencies.runDeletion(op);
      return;
    }
    const request = op.request || op.resumeRequest || {};
    const selectedLogin =
      typeof op.context?.githubLogin === "string" ? op.context.githubLogin
      : typeof request.github?.login === "string" ? request.github.login
      : "";
    if (!selectedLogin) {
      throw new Error(
        "The environment operation does not have a pinned GitHub account."
      );
    }
    let releaseExecutor: (() => void) | undefined;
    try {
      const setup = await githubAccountCoordinator.withSelectedAccount(
        selectedLogin,
        { ownerKey: accountContext.ownerKey, operationId },
        async (executor, lease) => {
          releaseExecutor = accountContext.registerExecutor(
            operationId,
            executor
          );
          if (attachment.isShuttingDown()) return { shouldMonitor: false };
          return runEnvironmentOperationWorkflow(op, executor, {
            preflightRepoAdmin: (repo, selectedExecutor, assertActive) =>
              preflightRepoAdmin(
                repo,
                selectedExecutor,
                GH_COMMAND_PRESENTATION,
                assertActive
              ),
            guardStopBoundary: (operation, boundary) =>
              attachment.isShuttingDown() ?
                Promise.resolve(false)
              : honorStopBoundary({
                  operation,
                  boundary,
                  persist: () => operations.persist(),
                  report: (diagnostic) => operations.report?.(diagnostic)
                }),
            preflightGhcrPackageWriteAccess: (selectedExecutor) =>
              preflightGhcrPackageWriteAccess(
                getGhPackageCredentials,
                getGitHubIdentity,
                selectedExecutor,
                GH_COMMAND_PRESENTATION
              ),
            readGitHubJson: (apiPath, selectedExecutor) =>
              runGitHubJsonRequest(apiPath, selectedExecutor),
            setCanonicalEnvironment: (operation, environment) => {
              setCanonicalEnvironment(operation, environment);
            },
            recordGitHubEnvironment: (operation, patch) => {
              recordGitHubEnvironment(operation, patch);
            },
            promoteCreatedGitHubEnvironment: (operation, identity) =>
              promoteCreatedGitHubEnvironment(operation, identity),
            addLegacyStep: (operation, text) => {
              addLegacyStep(operation, text);
            },
            persistEnvironmentResolution: (operation) =>
              persistMutationCheckpoint({
                operation,
                persist: () => operations.persist(),
                report: (diagnostic) => operations.report?.(diagnostic),
                fail: async (status, error, code) => {
                  await finalizeSetupFailure(operation, {
                    isStopped: setupIsStopped(operation),
                    invalidateEnvironmentListing,
                    status,
                    error,
                    code,
                    stage: operation.currentStage,
                    classification: "unknown",
                    runDeleteEnvironment: async (args) => {
                      const result = await executor.run(args);
                      if (result.code !== 0 && result.code !== "0") {
                        throw new Error(
                          (result.stderr || result.stdout || "").trim() ||
                            "GitHub API request failed."
                        );
                      }
                    },
                    readEnvironment: selectedEnvironmentReader(executor)
                  });
                }
              }),
            persistProviderMutation: () => operations.persist(),
            isStopped: attachment.isShuttingDown,
            finalizeEnvironmentResolutionFailure: async (
              operation,
              input,
              selectedExecutor
            ) => {
              await finalizeSetupFailure(operation, {
                isStopped: setupIsStopped(operation),
                ...input,
                invalidateEnvironmentListing,
                stage: operation.currentStage,
                classification:
                  input.code === "repo-admin-required" ?
                    "needs-someone-else"
                  : "unknown",
                runDeleteEnvironment: async (args) => {
                  const result = await selectedExecutor.run(args);
                  if (result.code !== 0 && result.code !== "0") {
                    throw new Error(
                      (result.stderr || result.stdout || "").trim() ||
                        "GitHub API request failed."
                    );
                  }
                },
                readEnvironment: selectedEnvironmentReader(selectedExecutor)
              });
            },
            getOperation: (id) => operations.get(id),
            instanceId,
            setupServices: {
              authorizeAzure: (request) => {
                assertSetupExecutionActive(attachment.isShuttingDown);
                return setupServices.authorizeAzure(request);
              },
              configureEnvironment: (request, projectionInstanceId) => {
                assertSetupExecutionActive(attachment.isShuttingDown);
                return setupServices.configureEnvironment(
                  request,
                  projectionInstanceId,
                  attachment.isCurrent
                );
              }
            },
            // The deploy identity lock wait has no deadline, so AWS setup
            // gives up the GitHub account lease while it runs. It takes the
            // lease back for Configure environment, which runs gh as the
            // selected account. No lease holder waits for the deploy identity
            // lock this setup holds. A failed or paused AWS setup never needs
            // the lease again.
            setupAwsDeployIdentity: async (
              operation,
              input,
              selectedExecutor
            ) => {
              // Returned as an AWS setup failure, so setup cleans up.
              const switchFailure = (error: unknown) => ({
                ok: false as const,
                status: 409,
                error: errorMessage(error),
                code: "github-account-switch-failed"
              });

              // Entered before the release, so a failed release fails this
              // stage.
              enterStage(operation, STAGE_AUTHORIZE_IDENTITY);

              try {
                await lease.release();
              } catch (error) {
                return switchFailure(error);
              }

              // Shutdown can start while the release restores the account.
              assertSetupExecutionActive(attachment.isShuttingDown);
              const result = await awsEnvironmentAccess.setup(
                operation,
                input,
                selectedExecutor
              );

              if (!result.ok) return result;

              try {
                await lease.retake(() => {
                  addLegacyStep(
                    operation,
                    "⏳ Waiting for another Radius run to finish with the GitHub CLI account."
                  );
                });
              } catch (error) {
                return switchFailure(error);
              }

              return result;
            },
            // Runs during shutdown too: a lock left behind blocks every other
            // run on this deploy identity until someone removes it.
            releaseAwsDeployIdentity: (operation) =>
              awsEnvironmentAccess.release(operation),
            setupGcpDeployIdentity: async (
              operation,
              input,
              selectedExecutor
            ) => {
              const gcp = dependencies.gcp ?? GCP_OFF;
              if (!gcp.enabled || !dependencies.runGcloud)
                return {
                  ok: false,
                  status: 400,
                  code: "provider-unsupported",
                  error: "Creating GCP environments isn't turned on."
                };
              enterStage(operation, STAGE_AUTHORIZE_IDENTITY);
              assertSetupExecutionActive(attachment.isShuttingDown);
              return createGcpEnvironmentAccess({
                fake: gcp.fake,
                runGcloud: dependencies.runGcloud,
                ...(dependencies.withGkeKubectl ?
                  { withGkeKubectl: dependencies.withGkeKubectl }
                : {}),
                report: (message) => addLegacyStep(operation, message)
              }).setup(
                {
                  repo: operation.repo,
                  environment: String(input.environment || ""),
                  projectId: input.projectId,
                  projectNumber: input.projectNumber,
                  region: input.region,
                  gcpCluster: input.gcpCluster,
                  gkeCluster: input.gkeCluster,
                  gkeLocation: input.gkeLocation,
                  namespace: input.namespace
                },
                async (repo) => {
                  const result = await selectedExecutor.run([
                    "api",
                    `repos/${repo}`,
                    "--jq",
                    "[.id, .owner.id] | @tsv"
                  ]);
                  if (result.code !== 0 && result.code !== "0")
                    throw new Error(
                      (result.stderr || result.stdout || "").trim() ||
                        "GitHub API request failed."
                    );
                  const [repoId, ownerId] = result.stdout
                    .trim()
                    .split("\t")
                    .map(Number);
                  return { repoId, ownerId };
                }
              );
            },
            now: () => Date.now()
          });
        },
        30000
      );
      setContext(op, {
        githubLogin: setup.selectedLogin,
        githubCredentialSource: setup.credentialSource,
        githubAccountSwitched: setup.switched,
        githubAccountRestoration: setup.restoration
      });
      if (
        setup.restoration.state === "failed" ||
        setup.restoration.state === "changed_externally"
      ) {
        addLegacyStep(
          op,
          `⚠️ GitHub CLI account restoration needs attention. ${
            setup.restoration.guidance || ""
          }`.trim()
        );
      }
      await saveOperation(op);
      if (!setup.value.shouldMonitor) return;
      await monitorVerification(operationId);
    } catch (error) {
      if (!(error instanceof ProviderMutationRecoveryError)) {
        if (isSetupExecutionInterrupted(error)) throw error;
        assertSetupExecutionActive(attachment.isShuttingDown);
        const unresolved = unresolvedProviderMutations(op)[0];
        if (unresolved) {
          await recordProviderReconciliationFailure(
            op,
            unresolved,
            () => operations.persist(),
            error
          );
        }
      }
      throw error;
    } finally {
      releaseExecutor?.();
    }
  }

  /**
   * Repeat verification against the exact workflow identity Radius saved.
   *
   * Two different failures land here: the workflow is not installed until the
   * setup pull request merges, and an Azure role assignment can take minutes to
   * propagate. Both are fixed by running the same workflow again on the same
   * branch for the same environment — never by recreating the environment, and
   * never by adopting some other run that happens to be in the repository.
   */
  async function runVerificationRetry(
    operationId: string,
    commandId: string
  ): Promise<void> {
    if (dependencies.environmentOperationRunner) {
      await dependencies.environmentOperationRunner(operationId, commandId);
      return;
    }

    const operation = operations.get(operationId);
    if (!operation) return;
    const observation = createWorkflowObservationScope(
      createDeployStatusReader
    );
    const stopListening = executionOwner.onShutdown(() => observation.stop());
    try {
      await runSelectedVerificationRetry(operation, commandId, {
        isStopped: attachment.isShuttingDown,
        createExecutor: (login) =>
          githubAccountCoordinator.createReadOnlyExecutor(login),
        registerExecutor: (id, executor) =>
          accountContext.registerExecutor(id, executor),
        stopBoundary: ({ operation: target, boundary, beforePersist }) =>
          attachment.isShuttingDown() ?
            Promise.resolve(false)
          : honorStopBoundary({
              operation: target,
              boundary,
              persist: () => operations.persist(),
              report: (diagnostic) => operations.report?.(diagnostic),
              beforePersist
            }),
        buildDispatchArgs: buildVerifyWorkflowDispatchArgs,
        selectedCommandAuthorizationError,
        isAuthorizationError: isSelectedGhAuthorizationError,
        isRateLimitError: isGitHubRateLimitError,
        now: Date.now,
        sleep: (milliseconds) => observation.delay(milliseconds),
        verifyWorkflowFile: VERIFY_WORKFLOW_FILE,
        stageVerify: STAGE_VERIFY,
        addStep: (target, text, stage) => addLegacyStep(target, text, stage),
        setCommandState,
        finish,
        persist: saveOperation,
        persistJournal: () => operations.persist(),
        monitor: monitorVerification,
        currentState: (id) => operations.get(id)?.state || null,
        errorMessage
      });
    } finally {
      stopListening();
      observation.stop();
    }
    return;
  }

  async function runRecoveredVerificationContinuation(
    operationId: string,
    commandId: string
  ): Promise<void> {
    if (dependencies.environmentOperationRunner) {
      await dependencies.environmentOperationRunner(operationId, commandId);
      return;
    }
    const operation = operations.get(operationId);
    if (!operation) return;
    await monitorVerificationAsSelectedAccount(operation, (executor) =>
      resolveRecoveredVerificationRun(operation, executor)
    );
    if (attachment.isShuttingDown()) return;
    setCommandState(
      operation,
      commandId,
      "finished",
      isTerminalState(operation.state) ? operation.state : "monitoring"
    );
    await saveOperation(operation);
  }

  /**
   * Delete the selected resources this attempt created, before the commit point.
   *
   * Deletion runs in reverse dependency order: the GitHub environment first,
   * then the Azure role assignments, federated credentials, Service Principal,
   * and finally the App Registration everything else hangs off. Each result is
   * written to the ledger and persisted before the next deletion starts, so an
   * interrupted pass still reports exactly what it removed.
   */
  async function runCleanupCommand(
    kind: CleanupCommandKind,
    operationId: string,
    commandId: string
  ): Promise<void> {
    if (dependencies.environmentOperationRunner) {
      await dependencies.environmentOperationRunner(operationId, commandId);
      return;
    }
    const op = operations.get(operationId);
    if (!op || op.endedAt) return;
    const isStopped = setupIsStopped(op);
    if (isStopped()) return;
    const targets = CLEANUP_COMMANDS[kind].selectTargets(op);
    const selectedLogin = optionalString(op.context?.githubLogin);
    const needsGitHub = targets.some((entry: { artifactType: string }) =>
      [
        "workflow_file",
        "github_environment_variable",
        "github_environment"
      ].includes(entry.artifactType)
    );
    try {
      if (needsGitHub && selectedLogin) {
        const lease = await githubAccountCoordinator.withSelectedAccount(
          selectedLogin,
          { ownerKey: accountContext.ownerKey, operationId },
          async (executor) => {
            if (isStopped()) return;
            const release = accountContext.registerExecutor(
              operationId,
              executor
            );
            try {
              await runCleanupPass(
                kind,
                operationId,
                commandId,
                isStopped,
                executor
              );
            } finally {
              release();
            }
          }
        );
        if (
          lease.restoration.state === "failed" ||
          lease.restoration.state === "changed_externally"
        ) {
          operations.report({
            scope: "setup-cleanup-account-restoration",
            operationId,
            message:
              lease.restoration.guidance ||
              "GitHub CLI account restoration needs attention."
          });
        }
      } else {
        await runCleanupPass(kind, operationId, commandId, isStopped);
      }
    } catch (error) {
      if (!isSetupExecutionInterrupted(error)) throw error;
    }
  }

  function setupIsStopped(op: {
    operationId: string;
    repo?: unknown;
    environment?: unknown;
    endedAt?: unknown;
  }): () => boolean {
    const { operationId, repo, environment } = op;
    return () =>
      attachment.isShuttingDown() ||
      operations.get(operationId) !== op ||
      op.operationId !== operationId ||
      op.repo !== repo ||
      op.environment !== environment ||
      Boolean(op.endedAt);
  }

  async function runCleanupPass(
    kind: CleanupCommandKind,
    operationId: string,
    commandId: string,
    isStopped: () => boolean,
    executor?: SelectedGhExecutor
  ): Promise<void> {
    assertSetupExecutionActive(isStopped);
    const op = operations.get(operationId);
    const recoveryBeforeCleanup = cleanupProviderRecoveryDisposition(op);
    if (!recoveryBeforeCleanup.mayStartDestructiveCleanup) {
      throw new Error(
        "Provider mutations must be reconciled before cleanup can continue."
      );
    }
    const command = CLEANUP_COMMANDS[kind];
    const selected = command.selectTargets(op);
    const ledger = getSetupArtifactLedger(op);
    const priorResults: SetupCleanupResult[] =
      Array.isArray(ledger?.cleanup?.results) ?
        [...ledger.cleanup.results]
      : [];
    const attempt = Number(ledger?.cleanup?.attempts || 0) + 1;
    const steps: string[] = [];
    const persist = async (): Promise<void> => {
      await operations.persist();
    };
    const warnings: string[] = [];
    let results: SetupCleanupResult[] = [];
    const carriedResults = () => [
      ...priorResults.filter((entry) => entry.attempt < attempt),
      ...results
    ];
    const cleanupGitHub = await resolveCleanupGitHubContext({
      targets: selected,
      isStopped,
      selectedLogin: optionalString(op.context?.githubLogin),
      createExecutor: async () => {
        assertSetupExecutionActive(isStopped);
        if (!executor)
          throw new Error("Cleanup has no selected GitHub executor.");
        return executor;
      }
    });
    if (isStopped()) return;

    // The workflow files come first and gate everything after them. Removing
    // the GitHub environment or the cloud identity while an installed workflow
    // still references them would leave the repository with a job that fails at
    // Azure Login rather than one that is simply gone, so a workflow pass that
    // cannot finish stops the whole rollback here.
    const workflowPass = await rollbackCommittedWorkflowFiles(op, {
      attempt,
      isStopped,
      persist: () => operations.persist(),
      ports: createWorkflowRollbackPorts(cleanupGitHub.rollbackCommand),
      only: new Set<string>(
        selected
          .filter(
            (entry: { artifactType: string }) =>
              entry.artifactType === "workflow_file"
          )
          .map((entry: { key: string }) => entry.key)
      ),
      steps
    });
    if (workflowPass.attempted) {
      if (workflowPass.interrupted && workflowPass.results.length === 0) return;
      warnings.push(...workflowPass.warnings);
      results = [...results, ...workflowPass.results];
      recordCleanupState(op, { state: "running", results: carriedResults() });
      await persist();
      if (workflowPass.interrupted || isStopped()) return;
      if (workflowPass.blocked) {
        for (const step of steps) addLegacyStep(op, step);
        recordCleanupState(op, {
          attempts: attempt,
          state: "succeeded_with_warnings",
          results: carriedResults()
        });
        setCommandState(op, commandId, "finished", "blocked");
        finish(op, "failed_partial", {
          failure: {
            code: "setup-rollback-blocked",
            stage: op.currentStage,
            stepSeq: null,
            message:
              "Radius could not prove every committed workflow file is still the file it wrote, so it removed nothing and kept the environment and credentials in place.",
            classification: "user-fixable",
            evidence: null
          }
        });
        await persist();
        return;
      }
    }

    if (isStopped()) return;
    const variablePass = await rollbackGitHubEnvironmentVariableArtifacts(op, {
      attempt,
      isStopped,
      run: async (args) => {
        const result = await cleanupGitHub.rollbackCommand({ args });
        return {
          code: result.ok ? 0 : 1,
          stdout: result.stdout,
          stderr: result.stderr
        };
      },
      persist,
      only: new Set<string>(
        selected
          .filter(
            (entry: { artifactType: string }) =>
              entry.artifactType === "github_environment_variable"
          )
          .map((entry: { key: string }) => entry.key)
      ),
      steps
    });
    if (variablePass.attempted) {
      if (variablePass.interrupted && variablePass.results.length === 0) return;
      warnings.push(...variablePass.warnings);
      results = [...results, ...variablePass.results];
      recordCleanupState(op, { state: "running", results: carriedResults() });
      await persist();
      if (variablePass.interrupted || isStopped()) return;
      if (variablePass.blocked) {
        for (const step of steps) addLegacyStep(op, step);
        recordCleanupState(op, {
          attempts: attempt,
          state: "succeeded_with_warnings",
          results: carriedResults()
        });
        setCommandState(op, commandId, "finished", "blocked");
        finish(op, "failed_partial", {
          failure: {
            code: "setup-variable-rollback-blocked",
            stage: op.currentStage,
            stepSeq: null,
            message:
              "Radius could not safely restore every GitHub environment variable, so it left the environment and credentials in place.",
            classification: "user-fixable",
            evidence: null
          }
        });
        await persist();
        return;
      }
    }

    if (isStopped()) return;
    // The AWS changes go before the GitHub environment, the reverse of setup.
    const awsPass = await rollbackAwsSetupArtifacts(op, {
      attempt,
      awsEnabled: dependencies.awsEnabled,
      selected,
      access: awsEnvironmentAccess,
      steps,
      persist,
      isStopped
    });
    if (awsPass.attempted) {
      if (awsPass.interrupted && awsPass.results.length === 0) return;
      warnings.push(...awsPass.warnings);
      results = [...results, ...awsPass.results];
      recordCleanupState(op, { state: "running", results: carriedResults() });
      await persist();
      if (awsPass.interrupted) return;
    }

    if (isStopped()) return;
    // A GitHub environment can be one of the selected targets, and skipping it
    // here would report a clean removal while the environment survived.
    if (
      selected.some(
        (entry: { artifactType: string }) =>
          entry.artifactType === "github_environment"
      )
    ) {
      const environmentCleanup = await cleanupGitHubEnvironmentArtifact(op, {
        attempt,
        isStopped,
        runDeleteEnvironment: cleanupGitHub.deleteEnvironment,
        readEnvironment: cleanupGitHub.readEnvironment,
        persistJournal: () => operations.persist(),
        invalidateEnvironmentListing,
        steps
      });
      warnings.push(...environmentCleanup.warnings);
      results = [...results, ...environmentCleanup.results];
      if (environmentCleanup.results.length > 0) {
        // The attempt counter stays where it is until the Azure pass claims it,
        // so both passes record against the same cleanup attempt.
        recordCleanupState(op, { state: "running", results: carriedResults() });
        await persist();
      }
      if (environmentCleanup.interrupted || isStopped()) return;
    }

    if (isStopped()) return;
    const runAz = (args: string[]): Promise<CommandResult> =>
      runCliCommand("az", args);
    const azureCleanup = await cleanupAzureSetupArtifacts(op, {
      runAz,
      isStopped,
      steps,
      only: new Set<string>(
        selected
          .filter(
            (entry: { artifactType: string }) =>
              entry.artifactType !== "github_environment" &&
              entry.artifactType !== "github_environment_variable" &&
              !isAwsCleanupArtifactType(entry.artifactType)
          )
          .map((entry: { key: string }) => entry.key)
      ),
      onResultRecorded: persist,
      persistJournal: () => operations.persist()
    });
    warnings.push(...azureCleanup.warnings);
    results = [...results, ...azureCleanup.results];
    if (azureCleanup.state === "interrupted" || isStopped()) return;

    for (const step of steps) addLegacyStep(op, step);
    // Last, after everything this pass removes: the lock is what tells another
    // run that this setup may still be changing the role.
    await releaseRecordedAwsLock(op, {
      awsEnabled: dependencies.awsEnabled,
      remove: (lock) => removeAwsDeployIdentityLock(lock, runAwsCli),
      errorMessage
    });
    // A deletion this pass issued and could not settle has nobody left to
    // settle it: the record is about to end, and every scheduler that would
    // reread it is gated on a live operation. Leaving it merely unresolved
    // would hold the repository behind an entry no command can clear, so it is
    // handed to the customer by name instead. The delete is still never
    // repeated — `manual_required` refuses that as firmly as `outcome_unknown`.
    quarantineUnsettledCleanupDeletions(op);
    const recoveryAfterCleanup = cleanupProviderRecoveryDisposition(op);
    if (!recoveryAfterCleanup.mayCompleteCleanup) {
      recordCleanupState(op, {
        attempts: azureCleanup.attempt,
        state: "pending",
        results: carriedResults()
      });
      setCommandState(
        op,
        commandId,
        "finished",
        "provider-reconciliation-pending"
      );
      finish(op, "failed_partial", {
        failure: {
          code: "provider-reconciliation-pending",
          stage: op.currentStage,
          stepSeq: null,
          message:
            "Cleanup could not finish because one or more provider mutation outcomes are still unresolved.",
          classification: "user-fixable",
          evidence: recoveryAfterCleanup.blockers
            .map((mutation) => `${mutation.kind} for ${mutation.target}`)
            .join("; ")
        }
      });
      await persist();
      return;
    }
    // The browser reloads the environment table the moment this record turns
    // terminal, and that reload is answered from the repo-scoped listing cache.
    // Invalidating here — before `finish`, not only where the deletion happened
    // — means the reload cannot be answered from a listing assembled before the
    // removal, so a completed rollback never hands the customer back the
    // environment it just removed.
    const cleanupRepo = String(op.repo || "");
    if (cleanupRepo !== "" && cleanupRemovedGitHubEnvironment(results)) {
      invalidateEnvironmentListing(cleanupRepo);
    }
    recordCleanupState(op, {
      attempts: azureCleanup.attempt,
      state: warnings.length ? "succeeded_with_warnings" : "succeeded",
      results: carriedResults()
    });
    if (
      kind === "rollback" &&
      op.providerRecovery?.state === "rollback_pending"
    ) {
      op.providerRecovery.state = "complete";
      op.recoveryState = null;
    }
    setCommandState(
      op,
      commandId,
      "finished",
      warnings.length ? "warnings" : command.cleanedOutcome
    );
    if (warnings.length > 0) {
      finish(op, "failed_partial", {
        failure: {
          code: "setup-cleanup-incomplete",
          stage: op.currentStage,
          stepSeq: null,
          message: command.incompleteMessage,
          classification: "user-fixable",
          evidence: null
        }
      });
    } else {
      finish(op, "cancelled", {
        terminal: {
          reason: command.terminalReason,
          userMessage: command.cleanedMessage
        }
      });
    }
    await persist();
  }

  /**
   * Settle an unresolved setup-branch deletion before anything else runs.
   *
   * This is the one recovery that cannot be folded into the others. Running the
   * setup forward would rebuild against a branch whose fate is unknown, and
   * running the rollback would report a cleanup that skipped the branch it was
   * supposed to remove first. Both are resolved here, or the record ends saying
   * plainly that the branch is the customer's to remove.
   */
  async function runRecoveredBranchDelete(operationId: string): Promise<void> {
    const op = operations.get(operationId);
    if (!op) return;
    const isStopped = setupIsStopped(op);
    if (isStopped()) return;
    const mutation = pendingBranchDelete(op);
    if (!mutation) return;
    // The branch belongs to the account that created it. An ambient `gh` here
    // would read the repository as whoever the CLI happens to be logged in as,
    // and a 404 from the wrong identity is exactly the answer this recovery
    // must never mistake for "the branch is gone".
    const selectedLogin =
      typeof op.context?.githubLogin === "string" ?
        op.context.githubLogin.trim()
      : "";
    let executor: SelectedGhExecutor;
    try {
      if (!selectedLogin) {
        throw new Error(
          "The operation record does not name the GitHub account that created the setup branch."
        );
      }
      executor =
        await githubAccountCoordinator.createReadOnlyExecutor(selectedLogin);
      if (isStopped()) return;
      await executor.verifyIdentity();
      if (isStopped()) return;
    } catch (error) {
      if (isStopped()) return;
      await failRecoveredBranchDelete(
        op,
        "setup-branch-delete-unresolved",
        "Radius could not use the GitHub account that created the recovered setup branch, so it still cannot say whether its deletion took effect: " +
          `${errorMessage(error)}. It changed nothing further.`
      );
      return;
    }
    const outcome = await reconcileRecoveredBranchDelete({
      operation: op,
      mutation,
      isStopped,
      readBranchRef: (repo, branch) =>
        executor.run(branchRefReadArgs(repo, branch)),
      // The same permission the 404 came from. Matching-refs answers with every
      // ref sharing the prefix, so the account either can see this repository's
      // refs — in which case the branch's absence from the listing is real — or
      // cannot, in which case nothing is concluded.
      listBranchRefs: (repo, branch, page) =>
        executor.run(branchRefListingArgs(repo, branch, page))
    });
    if (outcome.state === "interrupted" || isStopped()) return;
    if (outcome.state === "removed") {
      addLegacyStep(op, `✅ ${outcome.evidence}`);
      // `operations.persist` rather than the best-effort save: a command a
      // runner executes but no reload can find is the one shape that lets the
      // same deletion be scheduled again after the next restart.
      const plan = await planRecoveredCleanup({
        operation: op,
        persist: () => operations.persist()
      });
      if (isStopped()) return;
      if (plan.state === "resume" || plan.state === "start") {
        if (plan.state === "start") {
          addLegacyStep(
            op,
            "⏳ Deleting the resources this interrupted setup created."
          );
        }
        await saveOperation(op);
        if (isStopped()) return;
        await runCleanupCommand(plan.kind, operationId, plan.commandId);
        return;
      }
      // Nothing is left to remove, or a provider answer is still outstanding.
      // The record has to become terminal either way so the panel stops showing
      // work nothing will do, and so the refusal the gates already compute is
      // the one the customer reads.
      finish(op, "failed_partial", {
        failure: {
          code: "setup-branch-removed-pending-rollback",
          stage: op.currentStage,
          stepSeq: null,
          message:
            plan.state === "blocked" ?
              `Radius removed the setup branch an interrupted attempt had created, but it cannot remove anything else yet. ${plan.detail}`
            : "Radius removed the setup branch an interrupted attempt had created. Nothing else from this attempt is left to remove.",
          classification: "user-fixable",
          evidence: null
        }
      });
      await saveOperation(op);
      return;
    }
    addLegacyStep(op, `⚠️ ${outcome.guidance}`);
    await failRecoveredBranchDelete(
      op,
      outcome.state === "unreadable" ?
        "setup-branch-delete-unresolved"
      : "setup-branch-delete-manual-required",
      outcome.guidance,
      { announced: true }
    );
  }

  /**
   * End a recovered branch delete that could not be settled.
   *
   * The blocker is written to the provider recovery record as well as the
   * failure, because the recovery state is what the destructive gates read: a
   * failure message alone would still leave Rollback and Exit on offer for a
   * record whose setup branch may still be in the repository.
   */
  async function failRecoveredBranchDelete(
    op: any,
    code: string,
    guidance: string,
    { announced = false }: { announced?: boolean } = {}
  ): Promise<void> {
    if (!announced) addLegacyStep(op, `⚠️ ${guidance}`);
    if (op.providerRecovery) {
      op.providerRecovery.state = "manual_required";
      op.providerRecovery.guidance = guidance;
    }
    finish(op, "failed_partial", {
      failure: {
        code,
        stage: op.currentStage,
        stepSeq: null,
        message: guidance,
        classification: "user-fixable",
        evidence: null
      }
    });
    await saveOperation(op);
  }

  /**
   * Run the deletion a reconciled operation decided on, opening one if needed.
   *
   * Reconciliation reaching `rollback_pending` is a decision, not a command:
   * without a durable command behind it the record would sit running with no
   * pass to execute and no entry the panel could name. Resolving it here keeps
   * that decision and the command that carries it out in one place, whether the
   * pass was already in flight when the process went away or has to be opened.
   */

  /**
   * Read back the exact identity of every deletion this operation left open.
   *
   * Restricted to artifacts whose journal entry is still unresolved, because a
   * cleanup executor asked about an artifact with no entry would delete it.
   * For the ones it is asked about, `executeRecoverableMutation` takes the
   * reconcile branch — the delete is never issued a second time — so this
   * settles them from provider state alone.
   */
  async function reconcileUnsettledCleanupDeletions(
    op: any,
    isStopped: () => boolean
  ): Promise<void> {
    if (isStopped()) return;
    const unsettled = new Set(
      unresolvedProviderMutations(op)
        .filter((mutation) => isCleanupDeletionKind(mutation.kind))
        .map((mutation) => mutation.mutationId)
    );
    if (unsettled.size === 0) return;
    const targets = provenOwnedCleanupTargets(op).filter((target: any) =>
      unsettled.has(
        providerMutationId(
          op.operationId,
          cleanupDeletionKind(String(target.artifactType)),
          String(target.identity ?? "")
        )
      )
    );
    if (targets.length === 0) return;
    const steps: string[] = [];
    const selectedLogin = optionalString(op.context?.githubLogin);
    if (
      targets.some(
        (target: any) => target.artifactType === "github_environment"
      )
    ) {
      const cleanupGitHub = await resolveCleanupGitHubContext({
        targets,
        selectedLogin,
        createExecutor: (login) =>
          githubAccountCoordinator.createReadOnlyExecutor(login),
        isStopped
      });
      if (isStopped()) return;
      await cleanupGitHubEnvironmentArtifact(op, {
        attempt: Number(getSetupArtifactLedger(op)?.cleanup?.attempts || 1),
        runDeleteEnvironment: cleanupGitHub.deleteEnvironment,
        readEnvironment: cleanupGitHub.readEnvironment,
        persistJournal: () => operations.persist(),
        invalidateEnvironmentListing,
        steps,
        isStopped
      });
      if (isStopped()) return;
    }
    const azureKeys = new Set<string>(
      targets
        .filter((target: any) => target.artifactType !== "github_environment")
        .map((target: any) => String(target.key))
    );
    if (azureKeys.size > 0 && op.provider === "azure") {
      await cleanupAzureSetupArtifacts(op, {
        runAz: (args: string[]) => runCliCommand("az", args),
        steps,
        only: azureKeys,
        persistJournal: () => operations.persist(),
        isStopped
      });
      if (isStopped()) return;
    }
    for (const step of steps) addLegacyStep(op, step);
    await saveOperation(op);
  }

  async function runRecoveredCleanup(operationId: string): Promise<void> {
    const op = operations.get(operationId);
    if (!op || op.endedAt) return;
    const isStopped = setupIsStopped(op);
    if (isStopped()) return;
    // Settle the deletions this operation already issued before deciding
    // anything else. The executors reconcile a journaled entry by reading its
    // exact identity and never reissue it, so this is the reconciliation the
    // resume gate is waiting on rather than another pass over the ledger.
    await reconcileUnsettledCleanupDeletions(op, isStopped);
    if (isStopped()) return;
    const plan = await planRecoveredCleanup({
      operation: op,
      persist: () => operations.persist()
    });
    if (isStopped()) return;
    if (plan.state === "resume" || plan.state === "start") {
      await runCleanupCommand(plan.kind, operationId, plan.commandId);
      return;
    }
    // Nothing executable is left. Terminalizing is what stops the record from
    // holding the repository open for a pass that will never be scheduled; the
    // destructive gates then decide what, if anything, the customer is offered.
    // A deletion still awaiting an answer is named before that happens, because
    // once the record is terminal nothing will reread it.
    quarantineUnsettledCleanupDeletions(op);
    // A record that was already terminal when recovery reopened it keeps the
    // verdict the customer was shown. Reconciliation names what it could not
    // settle, but a cancellation does not become a failure because a delete it
    // issued lost its answer.
    const priorOutcome = op.reconciliationPriorOutcome;
    finish(op, priorOutcome?.state || "failed_partial", {
      failure: {
        code:
          plan.state === "blocked" ?
            "provider-reconciliation-manual-required"
          : "setup-rollback-nothing-owned",
        stage: op.currentStage,
        stepSeq: null,
        message:
          plan.state === "blocked" ?
            plan.detail
          : "Radius reconciled the interrupted setup and found nothing it can prove it created, so it removed nothing.",
        classification: "user-fixable",
        evidence: null
      }
    });
    delete op.reconciliationPriorOutcome;
    await saveOperation(op);
  }

  /**
   * Give a restarted verification the run identity its dispatch never recorded.
   *
   * The dispatch is journaled before the request goes out and confirmed after
   * GitHub accepts it, so a restart in between leaves a record that knows a run
   * exists and cannot say which one. Monitoring that record polls a null run id
   * until the tracking window closes, which reads as a hung setup. So the run is
   * discovered here first, by the operation-specific marker and nothing weaker,
   * and a record whose workflow never carried a marker is handed to the customer
   * immediately rather than waiting for an identity it can never obtain.
   *
   * Returns whether monitoring should continue.
   */
  async function resolveRecoveredVerificationRun(
    op: any,
    executor: SelectedGhExecutor
  ): Promise<boolean> {
    const isStopped = setupIsStopped(op);
    if (isStopped()) return false;
    const identity = readRecoveredVerificationIdentity(
      op,
      VERIFY_WORKFLOW_FILE
    );
    const actionsUrl = verificationActionsUrl(identity.repo, identity.workflow);
    const handOff = async (guidance: string): Promise<boolean> => {
      op.verification = {
        ...(op.verification || {}),
        runId: null,
        runUrl: actionsUrl
      };
      finish(op, "action_required", {
        terminal: { reason: "verification-run-manual", userMessage: guidance }
      });
      await saveOperation(op);
      return false;
    };
    const listArgs = [
      "run",
      "list",
      "--workflow=" + identity.workflow,
      "--limit",
      "10",
      "--json",
      "databaseId,createdAt,displayTitle,event,headBranch",
      "--repo",
      identity.repo
    ];
    let outcome;
    try {
      outcome = await recoverVerificationRun({
        runId: op.verification?.runId,
        identity,
        listRuns: async () => {
          const listed = await executor.run(listArgs, { timeout: 30000 });
          if (isStopped()) return listed;
          const authorizationError = await selectedCommandAuthorizationError(
            executor,
            identity.repo,
            listed
          );
          if (isStopped()) return listed;
          if (authorizationError) throw authorizationError;
          return listed;
        },
        isAuthorizationError: isSelectedGhAuthorizationError
      });
    } catch (error) {
      if (isStopped()) return false;
      if (!isSelectedGhAuthorizationError(error)) throw error;
      addLegacyStep(
        op,
        `❌ Could not use @${executor.login} to recover credential verification.`
      );
      finish(op, "failed_partial", {
        failure: {
          code: "verification-retry-github-account-unavailable",
          stage: STAGE_VERIFY,
          stepSeq: null,
          message: `Radius could not use @${executor.login} to resume credential verification. Re-check that account and retry verification.`,
          classification: "user-fixable",
          evidence: error.message
        }
      });
      op.verification = {
        ...(op.verification || {}),
        accountUnavailablePhase: "dispatch"
      };
      await saveOperation(op);
      return false;
    }
    if (isStopped()) return false;
    if (outcome.state === "monitor") return true;
    if (outcome.state === "hand_off") return handOff(outcome.guidance);
    op.verification = {
      ...(op.verification || {}),
      runId: outcome.runId,
      runUrl: outcome.runUrl
    };
    addLegacyStep(
      op,
      `✅ Recovered the credential verification run this setup dispatched: ${outcome.runUrl}`,
      STAGE_VERIFY
    );
    await saveOperation(op);
    return !isStopped();
  }

  return execution;
}
