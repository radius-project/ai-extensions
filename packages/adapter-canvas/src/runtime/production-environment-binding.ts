import { GCP_OFF, type GcpSwitch } from "../gcp-switch.js";
import { PLUGIN_CLOUDS_OFF, type PluginCloudSource } from "../plugin-clouds.js";
import { createPluginCloudSecrets } from "../server/services/plugin-cloud-secrets.js";
import { workflowTempFile } from "@radius-project/adapter-shared";
import { randomBytes } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isKubernetesNamespace,
  DEFAULT_STATE_ARCHIVE,
  OCI_STATE_BACKEND,
  stateRegistryForEnvironment
} from "@radius-project/core";
import { resolveGhCommandPresentation } from "../gh-command-resolution.js";
import { sharedCredentials, cloudCredential } from "../credentials.js";
import {
  fetchFileFromRepo,
  fetchFileFromRepoResult,
  cliExec,
  getDefaultBranch,
  getBranchHeadSha,
  createBranchRef,
  createPullRequestApi,
  getGitHubIdentity,
  getGhPackageCredentials,
  selectedGhApiJson,
  selectedGetDefaultBranch,
  selectedGetBranchHeadSha,
  selectedCreateBranchRef,
  selectedCreatePullRequest,
  selectedFetchFileFromRepo,
  selectedFetchFileFromRepoResult,
  redactGhCredentials
} from "../gh.js";
import type { SelectedGhExecutor } from "../gh.js";
import {
  isUuid,
  isValidRepoSlug,
  isAksClusterName,
  isResourceGroupName
} from "../azure-oidc.js";
import { createAwsEnvironmentAccess } from "../server/services/aws-environment-access.js";
import { removeAwsDeployIdentityLock } from "../server/services/aws-deploy-identity-lock.js";
import { createAwsSetupJournal } from "../server/services/aws-setup-journal.js";
import { bootstrapGHCRStatePackage } from "../ghcr.js";
import {
  buildVerifyWorkflowDispatchArgs,
  planCredentialVerification
} from "../verification-plan.js";
import {
  operations,
  isTerminalState,
  isStale,
  hasCompleteVerificationIdentity,
  toClientView,
  createOperation,
  buildStages,
  enterStage,
  setStageState,
  hasWarnings,
  addLegacyStep,
  setContext,
  touchOperation,
  setCanonicalEnvironment,
  setCloudContext,
  recordAzureApp,
  recordServicePrincipal,
  recordCreatedFederatedCredential,
  recordCreatedRoleAssignment,
  recordGitHubEnvironment,
  recordGitHubEnvironmentVariable,
  promoteCreatedGitHubEnvironment,
  recordCommitState,
  recordCommittedWorkflowFile,
  recordCleanupState,
  finish,
  finishSucceeded,
  canDismissOperation,
  dismissOperation,
  canResumeInput,
  requireInput,
  resumeAfterInput,
  getAzureAppCreateContinuation,
  setAzureAppCreateContinuation,
  shouldStop,
  INPUT_REQUIRED_STATE,
  STAGE_AUTHORIZE_IDENTITY,
  STAGE_CONFIGURE_ENVIRONMENT,
  STAGE_VERIFY
} from "../operations.js";
import { generateVerifyWorkflow, workflowTemplates } from "../infra.js";
import {
  getRunDetail,
  fetchRunLog,
  extractErrorLines,
  extractGitHubActionsStepLog,
  explainOidcEnterpriseClaim,
  explainNoSubscriptions,
  isSelectedGhAuthorizationError
} from "../deploy.js";
import { createDeployStatusReader } from "../deploy-artifacts.js";
import { createWorkflowObservationScope } from "../server/services/workflow-observation-scope.js";
import { createOperationResumeService } from "../server/services/operation-resume.js";
import { createSetupStartService } from "../server/services/setup-start.js";
import { verificationBypass } from "../server/services/verification-bypass.js";
import {
  createOperationsControlService,
  type OperationControlService,
  type OperationsControlDependencies
} from "../server/services/operation-control.js";
import { checkSetupPullRequestMergeForOperation } from "../server/services/setup-pull-request.js";
import {
  cancelVerificationWorkflow,
  readVerificationWorkflowState
} from "../server/services/verification-workflow-cancellation.js";
import { honorStopBoundary } from "../server/services/operation-stop-boundary.js";
import {
  persistBestEffort,
  persistMutationCheckpoint
} from "../server/services/setup-checkpoint.js";
import { createAzureSetupService } from "../server/services/azure-setup.js";
import {
  createConfigureEnvironmentService,
  type ConfigureEnvironmentDependencies,
  type VerificationProjection
} from "../server/services/configure-environment.js";
import type { SetupServices } from "../server/services/setup-outcome.js";
import { composeAzureAutoSetupDependencies } from "../server/services/azure-auto-setup-dependencies.js";
import { createGhNamespaceClaimsPorts } from "../server/services/create-environment-namespace-claims.js";
import type { EnvironmentAccountContext } from "./environment-account-context.js";
import {
  recordCredentialProvenance,
  withCredentialProvenanceLock
} from "../credential-provenance.js";
import type { EnvironmentOperationRecord } from "../server/services/environment-operation.js";
import {
  createVerificationStatusService,
  type VerificationStatusDependencies
} from "../server/services/verification-status.js";
import type { EnvironmentExecutionOwner } from "./environment-execution-owner.js";
import { errorMessage, optionalString } from "./util.js";
import {
  admitRecoveryRollback,
  createEnvironmentOperationExecution,
  type EnvironmentOperationExecutionDependencies
} from "./environment-operation-execution.js";
import type {
  OperationRecord,
  OperationActionDependencies
} from "../server/services/setup-operation-contracts.js";
import {
  namespaceClaimsFor,
  ensureServicePrincipal,
  finalizeSetupFailure,
  preflightRepoAdmin,
  preflightGhcrPackageWriteAccess,
  runCliCommand,
  runAwsCli,
  runGcloudCli,
  withGkeKubectl,
  runGitHubJsonRequest,
  guardStopBoundary,
  sleepMs,
  deleteLegacyDeployWorkflow,
  VERIFY_WORKFLOW_FILE,
  type EnvironmentOperationRunner,
  type GhcrPackageCredentials
} from "./environment-setup-effects.js";
const GH_COMMAND_PRESENTATION = resolveGhCommandPresentation();
export interface ProductionEnvironmentBindingOptions {
  executionOwner: EnvironmentExecutionOwner;
  accountContext: EnvironmentAccountContext;
  awsEnabled: boolean;
  // Off unless the composition root turns GCP on.
  gcp?: GcpSwitch;
  pluginClouds?: PluginCloudSource;
  cliExec?: typeof cliExec;
  environmentOperationRunner?: EnvironmentOperationRunner;
  invalidateEnvironmentListing(repo: string): void;
}

export function createProductionEnvironmentBinding(
  options: ProductionEnvironmentBindingOptions
) {
  const {
    executionOwner,
    accountContext,
    awsEnabled,
    gcp = GCP_OFF,
    pluginClouds = PLUGIN_CLOUDS_OFF,
    invalidateEnvironmentListing,
    cliExec: cliExecPort = cliExec
  } = options;
  if (!executionOwner)
    throw new Error("Missing environment binding dependency: executionOwner");
  if (!accountContext)
    throw new Error("Missing environment binding dependency: accountContext");
  if (typeof awsEnabled !== "boolean")
    throw new Error("Missing environment binding dependency: awsEnabled");
  if (typeof invalidateEnvironmentListing !== "function")
    throw new Error(
      "Missing environment binding dependency: invalidateEnvironmentListing"
    );
  let resolvePanelRunner:
    | ((
        instanceId: string,
        operationId: string
      ) => Pick<
        ReturnType<typeof createEnvironmentOperationExecution>,
        "scheduleEnvironmentOperation" | "scheduleCommandTask"
      > | null)
    | undefined;
  const githubAccountCoordinator = accountContext.coordinator;
  const templates = workflowTemplates(
    awsEnabled,
    gcp.enabled,
    pluginClouds.enabled
  );
  const pluginCloudSecrets = createPluginCloudSecrets();
  const awsEnvironmentAccess =
    createAwsEnvironmentAccess<EnvironmentOperationRecord>({
      runAws: runAwsCli,
      runGitHubJson: runGitHubJsonRequest,
      environments: createGhNamespaceClaimsPorts(cliExecPort),
      sleep: sleepMs,
      now: () => Date.now(),
      isStopRequested: shouldStop,
      isStoppedOperation: (operationId) => {
        const holder = operations.get(operationId);
        return Boolean(holder) && isTerminalState(holder.state);
      },
      operationId: (operation) => operation.operationId,
      operations: {
        getContext: (operation) => operation.context ?? {},
        enterStage,
        setStageState,
        addLegacyStep,
        setContext,
        touch: (operation) => {
          touchOperation(operation);
        }
      },
      // Read through the live binding: the extension configures the
      // file-backed registry after this runtime is created.
      store: { persist: () => operations.persist() },
      journal: createAwsSetupJournal<EnvironmentOperationRecord>({
        runAws: runAwsCli,
        persist: () => operations.persist(),
        now: () => Date.now()
      }),
      stageAuthorizeIdentity: STAGE_AUTHORIZE_IDENTITY,
      errorMessage
    });
  const azureSetupDependencies = composeAzureAutoSetupDependencies({
    isStopped: () => executionOwner.isShuttingDown(),
    lifecycle: {
      get: (operationId) => operations.get(operationId),
      isStale: (operation) => isStale(operation),
      create: createOperation,
      buildStages,
      start: (operation) => operations.start(operation),
      persist: () => operations.persist(),
      report: (diagnostic) => operations.report?.(diagnostic),
      finish,
      getAzureAppCreateContinuation,
      setAzureAppCreateContinuation
    },
    progress: {
      enterStage,
      setStageState,
      hasWarnings,
      addLegacyStep,
      setContext,
      setCloudContext,
      requireInput,
      resumeAfterInput
    },
    artifacts: {
      withCredentialProvenanceLock,
      recordAzureApp,
      recordServicePrincipal,
      recordCreatedFederatedCredential,
      recordFederatedCredentialProvenance: async (operation, entry) => {
        const recorded = await recordCredentialProvenance({
          ...entry,
          operationId: String(operation.operationId || "")
        });
        if (!recorded) {
          throw new Error(
            `Invalid provenance for federated credential ${entry.name}.`
          );
        }
      },
      recordCreatedRoleAssignment
    },
    external: {
      getSelectedGitHubExecutor: (operationId) =>
        accountContext.getExecutor(operationId),
      getGitHubIdentity,
      preflightRepoAdmin: (repo, executor, assertActive) =>
        preflightRepoAdmin(
          repo,
          executor,
          GH_COMMAND_PRESENTATION,
          assertActive
        ),
      preflightGhcrPackageWriteAccess: (executor) =>
        preflightGhcrPackageWriteAccess(
          getGhPackageCredentials,
          getGitHubIdentity,
          executor,
          GH_COMMAND_PRESENTATION
        ),
      runGitHubJson: (apiPath, executor, assertActive) =>
        runGitHubJsonRequest(apiPath, executor, assertActive),
      runAz: (args) => runCliCommand("az", args)
    },
    tempFile: {
      createPath: () =>
        join(
          tmpdir(),
          `radius-fed-cred-${randomBytes(12).toString("hex")}.json`
        ),
      write: (path, contents) => {
        writeFileSync(path, contents, { mode: 0o600 });
      },
      remove: (path) => {
        try {
          unlinkSync(path);
        } catch {}
      }
    },
    ensureServicePrincipal,
    finalizeSetupFailure: (operation, input) =>
      finalizeSetupFailure(operation, {
        ...input,
        invalidateEnvironmentListing,
        isStopped: () => executionOwner.isShuttingDown()
      }),
    persistMutationCheckpoint,
    honorStopBoundary: (input) =>
      executionOwner.isShuttingDown() ?
        Promise.resolve(false)
      : honorStopBoundary(input),
    sleep: (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)),
    stageAuthorizeIdentity: STAGE_AUTHORIZE_IDENTITY
  });
  const authorizeAzure = createAzureSetupService(azureSetupDependencies);

  const verificationStatusDependencies: VerificationStatusDependencies = {
    getOperation: (operationId) => operations.get(operationId),
    getSelectedGitHubExecutor: (operationId) =>
      accountContext.getExecutor(operationId),
    isSelectedGitHubAuthorizationError: isSelectedGhAuthorizationError,
    hasCompleteVerificationIdentity,
    getRunDetail,
    fetchRunLog,
    extractErrorLines,
    extractGitHubActionsStepLog,
    explainOidcEnterpriseClaim,
    explainNoSubscriptions,
    addLegacyStep,
    isTerminalState,
    finish,
    finishSucceeded,
    persistBestEffort,
    persistOperations: () => operations.persist(),
    reportOperationDiagnostic: (diagnostic) => operations.report?.(diagnostic),
    errorMessage,
    redactDiagnostic: redactGhCredentials,
    stageVerify: STAGE_VERIFY
  };
  const verificationStatus = createVerificationStatusService(
    verificationStatusDependencies,
    () => createWorkflowObservationScope(createDeployStatusReader)
  );
  // Direct environment setup retains the concrete adapters without an HTTP wrapper.
  const configureEnvironmentDependencies: ConfigureEnvironmentDependencies = {
    ghCommandPresentation: GH_COMMAND_PRESENTATION,
    getSelectedGitHubExecutor: (operationId) =>
      accountContext.getExecutor(operationId),
    cliExec: (command, args, options, callback) =>
      cliExecPort(command, args, options, callback),
    readProcessEnv: () => process.env,
    isValidRepoSlug,
    getOperation: (operationId) => operations.get(operationId),
    isStale: (operation) => isStale(operation),
    isTerminalState: (state) => isTerminalState(state),
    createOperation,
    buildStages,
    startOperation: (operation) => operations.start(operation),
    persistOperations: () => operations.persist(),
    reportOperationDiagnostic: (diagnostic) => operations.report?.(diagnostic),
    finishFailed: (operation, failure) => {
      finish(operation, "failed", { failure });
    },
    enterStage,
    errorMessage,
    stageAuthorizeIdentity: STAGE_AUTHORIZE_IDENTITY,
    stageConfigureEnvironment: STAGE_CONFIGURE_ENVIRONMENT,
    namespaceClaimsFor: (operationId) =>
      namespaceClaimsFor(accountContext, operationId),
    addLegacyStep,
    finalizeSetupFailure: (operation, input) =>
      finalizeSetupFailure(operation, {
        ...input,
        invalidateEnvironmentListing,
        isStopped: () => executionOwner.isShuttingDown()
      }),
    persistMutationCheckpoint,
    persistBestEffort,
    isShuttingDown: () => executionOwner.isShuttingDown(),
    guardStopBoundary: async (input) => {
      if (executionOwner.isShuttingDown()) {
        input.respond(503, {
          code: "setup-shutting-down",
          error:
            "The session is shutting down; no further setup work was started.",
          operationId: input.operation?.operationId
        });
        return false;
      }
      return guardStopBoundary(input);
    },
    runAzCommand: (args) => runCliCommand("az", args),
    preflightRepoAdmin: (repo, executor, assertActive) =>
      preflightRepoAdmin(repo, executor, GH_COMMAND_PRESENTATION, assertActive),
    preflightGhcrPackageWriteAccess: (executor) =>
      preflightGhcrPackageWriteAccess(
        getGhPackageCredentials,
        getGitHubIdentity,
        executor,
        GH_COMMAND_PRESENTATION
      ),
    readGitHubJson: (apiPath, executor) =>
      runGitHubJsonRequest(apiPath, executor),
    bootstrapGHCRStatePackage: (input) =>
      bootstrapGHCRStatePackage({
        targetRepository: input.targetRepository,
        registry: input.registry,
        credentials: input.credentials as GhcrPackageCredentials,
        assertActive: input.assertActive,
        ghCommandPresentation: GH_COMMAND_PRESENTATION
      }),
    stateRegistryForEnvironment,
    getDefaultBranch: (repo, executor) =>
      executor ?
        selectedGetDefaultBranch(executor, repo)
      : getDefaultBranch(repo),
    getBranchHeadSha: (repo, branch, executor) =>
      executor ?
        selectedGetBranchHeadSha(executor, repo, branch)
      : getBranchHeadSha(repo, branch),
    createBranchRef: (repo, branch, sha, executor) =>
      executor ?
        selectedCreateBranchRef(executor, repo, branch, sha)
      : createBranchRef(repo, branch, sha),
    tempFile: workflowTempFile,
    setCanonicalEnvironment,
    recordGitHubEnvironment,
    recordGitHubEnvironmentVariable,
    promoteCreatedGitHubEnvironment,
    envListCacheDelete: invalidateEnvironmentListing,
    ociStateBackend: OCI_STATE_BACKEND,
    defaultStateArchive: DEFAULT_STATE_ARCHIVE,
    azureCredential: () => cloudCredential(sharedCredentials.azure),
    awsCredential: () => cloudCredential(sharedCredentials.aws),
    optionalString,
    pluginCloudSecrets,
    generateVerifyWorkflow: (environment, provider, setupPushOperationMarker) =>
      generateVerifyWorkflow(environment, provider, undefined, {
        setupPushOperationMarker
      }),
    generateDeployWorkflow: templates.deploy,
    generateDeleteWorkflow: templates.delete,
    recordCommittedWorkflowFile,
    deleteLegacyDeployWorkflow,
    createPullRequestApi: (repo, head, base, title, body, executor) =>
      executor ?
        selectedCreatePullRequest(executor, repo, head, base, title, body)
      : createPullRequestApi(repo, head, base, title, body),
    planCredentialVerification,
    fetchFileFromRepo: (repo, path, branch, executor) =>
      executor ?
        selectedFetchFileFromRepo(executor, repo, path, branch)
      : fetchFileFromRepo(repo, path, branch),
    fetchFileFromRepoResult: (repo, path, branch, executor) =>
      executor ?
        selectedFetchFileFromRepoResult(executor, repo, path, branch)
      : fetchFileFromRepoResult(repo, path, branch),
    buildVerifyWorkflowDispatchArgs,
    verifyWorkflowFile: VERIFY_WORKFLOW_FILE,
    stageVerify: STAGE_VERIFY,
    recordCleanupState,
    recordCommitState,
    setStageState,
    finish,
    sleep: (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)),
    now: () => Date.now()
  };

  const operationActionDependencies: OperationActionDependencies = {
    claimAdmission: executionOwner.claimAdmission,
    getOperation: (operationId) => operations.get(operationId),
    canResumeInput,
    resumeAfterInput,
    requireInput,
    finish,
    isTerminalState,
    canDismissOperation,
    dismissOperation,
    persistOperations: () => operations.persist(),
    toClientView: (record: any) => toClientView(record, { awsEnabled }),
    scheduleEnvironmentOperation: scheduleEnvironmentOperationForInstance,
    errorMessage,
    inputRequiredState: INPUT_REQUIRED_STATE
  };
  const sharedOperationResume = createOperationResumeService({
    ...operationActionDependencies,
    isShuttingDown: () => executionOwner.isShuttingDown()
  });
  const setupStartDependencies: Parameters<typeof createSetupStartService>[0] =
    {
      awsEnabled,
      gcp,
      pluginClouds,
      pluginCloudSecrets,
      isValidRepoSlug,
      isResourceGroupName,
      isAksClusterName,
      isKubernetesNamespace,
      isUuid,
      buildStages,
      createOperation,
      startConflict: (repo) => operations.startConflict(repo),
      startOperation: (op) => operations.start(op),
      persistOperations: () => operations.persist(),
      finish,
      scheduleEnvironmentOperation: scheduleEnvironmentOperationForInstance,
      errorMessage
    };
  const setupStart = createSetupStartService(setupStartDependencies);
  const operationsControlDependencies: OperationsControlDependencies = {
    claimAdmission: executionOwner.claimAdmission,
    stopPendingResume: sharedOperationResume.stopPendingResume,
    isShuttingDown: () => executionOwner.isShuttingDown(),
    get: (operationId) => operations.get(operationId),
    awsEnabled,
    removeAwsDeployIdentityLock: (lock) =>
      removeAwsDeployIdentityLock(lock, runAwsCli),
    acquireForRetry: (op) => operations.acquireForRetry(op),
    persistOperations: () => operations.persist(),
    reportOperationDiagnostic: (diagnostic) => operations.report?.(diagnostic),
    checkPullRequestMerge: (op, pullRequestUrl) =>
      checkSetupPullRequestMergeForOperation(op, pullRequestUrl, {
        createExecutor: (login) =>
          githubAccountCoordinator.createReadOnlyExecutor(login),
        fetchJson: async (executor, apiPath) => {
          const result = await selectedGhApiJson(executor, apiPath);
          return { ok: result.ok, json: result.json, error: result.stderr };
        },
        errorMessage
      }),
    inspectVerificationWorkflow: async (target, assertCurrent) => {
      assertCurrent();
      const result = await githubAccountCoordinator.withSelectedAccount(
        target.login,
        { ownerKey: accountContext.ownerKey, operationId: target.operationId },
        async (executor) => {
          assertCurrent();
          if (executor.login !== target.login)
            throw new Error(
              "The selected GitHub executor does not match the authorized account."
            );
          const state = await readVerificationWorkflowState(executor, target, {
            run: (selected, args) => selected.run(args, { timeout: 30000 })
          });
          assertCurrent();
          return state;
        },
        30000
      );
      assertCurrent();
      if (result.value !== "active" && result.value !== "inactive") {
        throw new Error("GitHub returned an unsupported workflow state.");
      }
      return result.value;
    },
    cancelVerificationWorkflow: async (target, authority) => {
      authority.assertCurrent();
      const result = await githubAccountCoordinator.withSelectedAccount(
        target.login,
        { ownerKey: accountContext.ownerKey, operationId: target.operationId },
        (executor) => {
          authority.assertCurrent();
          if (executor.login !== target.login)
            throw new Error(
              "The selected GitHub executor does not match the authorized account."
            );
          return cancelVerificationWorkflow(executor, target, {
            run: (selected, args, beforeExecute) =>
              selected.run(args, { timeout: 30000, beforeExecute }),
            authority
          });
        },
        30000
      );
      return result.value;
    },
    schedule: ({ kind, instanceId, operation, commandId }) => {
      const runner =
        instanceId === undefined ?
          operation.kind === "delete" ?
            null
          : setupExecution
        : resolvePanelRunner?.(instanceId, operation.operationId);
      if (!runner) return false;
      return kind === "setup_continuation" || kind === "deletion_retry" ?
          runner.scheduleEnvironmentOperation(operation)
        : runner.scheduleCommandTask(kind, operation, commandId);
    },
    // The environments picker reads a repo-scoped cached listing, so an exit that
    // closes a setup has to drop it here: the browser reloads the table straight
    // after, and a cached payload would answer with the environment the abandoned
    // attempt left behind.
    invalidateEnvironmentListing
  };
  const sharedOperationControl = createOperationsControlService(
    operationsControlDependencies
  );

  function createExecution(
    input: Pick<
      EnvironmentOperationExecutionDependencies,
      "scope" | "presentation" | "runDeletion"
    > & {
      control: OperationControlService;
      projectVerification?(projection: VerificationProjection): void;
    }
  ) {
    const configureEnvironment = createConfigureEnvironmentService({
      ...configureEnvironmentDependencies,
      projectVerification:
        input.projectVerification &&
        ((_instanceId, projection) => input.projectVerification?.(projection))
    });
    const setupServices: SetupServices = {
      authorizeAzure: (data) => authorizeAzure({ data }),
      configureEnvironment: (data, instanceId, isCurrentPresentation) =>
        configureEnvironment({ data }, instanceId, isCurrentPresentation)
    };
    return createEnvironmentOperationExecution({
      ...input,
      awsEnabled,
      gcp,
      runGcloud: runGcloudCli,
      withGkeKubectl,
      awsEnvironmentAccess,
      executionOwner,
      accountContext,
      setupServices,
      verificationStatus,
      invalidateEnvironmentListing,
      admitRecoveryRollback: (operationId, isCurrent) =>
        admitRecoveryRollback(
          input.control,
          operationId,
          isCurrent,
          input.presentation?.instanceId
        ),
      get environmentOperationRunner() {
        return options.environmentOperationRunner;
      }
    });
  }
  const setupExecution = createExecution({
    scope: executionOwner.attachRuntime(),
    control: sharedOperationControl
  });
  function scheduleEnvironmentOperationForInstance(
    instanceId: string | undefined,
    op: OperationRecord
  ) {
    const runner =
      instanceId === undefined ? setupExecution : (
        resolvePanelRunner?.(instanceId, op.operationId)
      );
    return runner?.scheduleEnvironmentOperation(op) ?? false;
  }
  return {
    bindPanelScheduling(resolve: NonNullable<typeof resolvePanelRunner>) {
      if (resolvePanelRunner)
        throw new Error("Environment panel scheduling is already bound.");
      resolvePanelRunner = resolve;
    },
    awsEnvironmentAccess,
    createExecution,
    setupExecution,
    operationActionDependencies,
    setupStartDependencies,
    start: setupStart,
    control: sharedOperationControl,
    resume: sharedOperationResume,
    verificationStatus,
    verificationStatusDependencies,
    scheduleResume: (operation: OperationRecord) =>
      setupExecution.scheduleEnvironmentOperation(operation),
    getOperation: (id: string) => operations.get(id),
    readExecutor: (login: string) =>
      githubAccountCoordinator.createReadOnlyExecutor(login),
    verification: async (
      target: { repo: string; environment: string; operationId: string },
      executor: SelectedGhExecutor
    ) => {
      const scope = createWorkflowObservationScope(createDeployStatusReader);
      const release = executionOwner.onShutdown(() => scope.stop());
      try {
        return await createVerificationStatusService(
          {
            ...verificationStatusDependencies,
            getSelectedGitHubExecutor: () => executor
          },
          () => scope
        )({ ...target, observation: scope });
      } finally {
        release();
        scope.stop();
      }
    },
    bypass: async (
      target: {
        repo: string;
        environment: string;
        operationId: string;
        runId: string;
      },
      executor: SelectedGhExecutor,
      isCurrent: () => boolean
    ) => {
      const scope = createWorkflowObservationScope(createDeployStatusReader);
      const release = executionOwner.onShutdown(() => scope.stop());
      try {
        return await verificationBypass(
          {
            data: { ...target },
            scope,
            isCurrent,
            permissionsOnly: true
          },
          {
            ...verificationStatusDependencies,
            getSelectedGitHubExecutor: () => executor,
            envListCacheDelete: invalidateEnvironmentListing
          }
        );
      } finally {
        release();
        scope.stop();
      }
    }
  };
}

export type ProductionEnvironmentBinding = ReturnType<
  typeof createProductionEnvironmentBinding
>;
