// @radius-project/core — UI-agnostic core for the Radius Canvas product.
//
// This package contains pure logic shared by every UI adapter (canvas, browser,
// chat): repository modeling, application-graph build/diff, the compute-platform
// abstraction, and workflow generation. It must not depend on the Copilot SDK,
// HTTP, or the DOM. Repository reads are reached only through the GitHub port —
// see src/ports.
//
// This barrel is the package's public surface: only names an adapter actually
// imports belong here. Helpers that exist for a sibling core module stay
// exported from their own module and out of this file.

export { redactCredentials } from "./credential-redaction.js";
export {
  isPluginCloudName,
  parsePluginCloud,
  pluginCloudFieldSecret,
  pluginCloudOf,
  pluginCloudSettings,
  PLUGIN_CLOUD_CLUSTER_VARIABLE,
  PLUGIN_CLOUD_KUBECONFIG_SECRET,
  PLUGIN_CLOUD_VARIABLE,
  PLUGIN_CLOUDS_DIR,
  type PluginCloudSettings,
  type PluginRecipePackSource,
  type PluginCloud,
  type PluginCloudField,
  type PluginCloudResult,
  type PluginCloudSignIn
} from "./platforms/plugin-cloud.js";
export {
  classifyProvider,
  parseGitHubEnvironmentVariables,
  type ClassifiedProvider
} from "./provider-classification.js";
export {
  requireCurrentAwsWorkflows,
  type WorkflowEnvironmentProvider
} from "./aws-workflow-compatibility.js";
export {
  verifyWorkflowFilesMatchSource,
  type ExpectedWorkflowFile,
  type WorkflowReadbackPorts,
  type WorkflowReadbackResult
} from "./workflow-readback.js";
export * from "./deployment-command-result.js";
export * from "./deployment-lookup-policy.js";
export {
  preflightAttemptsToInspect,
  runStoppedBeforeChanges
} from "./workflow-preflight.js";
export {
  admitApplicationDelete,
  sameAdmittedApplicationDelete,
  type AdmittedApplicationDelete,
  type ConfirmedApplicationDelete
} from "./application-delete-admission.js";
export {
  DELETE_RESULT_ARTIFACT,
  DELETE_RESULT_FILE,
  findDeleteResultArtifact,
  evaluateDeleteConflictEvidence,
  evaluateEnvironmentDeleteFailure,
  evaluateForcedDeleteResult
} from "./delete-conflict-evidence.js";
export * from "./workflow-application-identity.js";
export {
  selectLatestWorkflowRunId,
  selectDeploymentWorkflowRunId
} from "./deployment-observation-policy.js";
export {
  assertTrustedGeneratedWorkflow,
  deployWorkflowFiles,
  stripAwsDispatcherJob,
  stripGcpDispatcherJob,
  stripPluginDispatcherJob,
  stripWorkflowRunTrigger,
  type GeneratedWorkflowArtifact
} from "./workflows/generated-policy.js";
export {
  resolveDeploymentTarget,
  type DeploymentTarget,
  type DeploymentWorkspace,
  type DeploymentStartInput
} from "./deploy-admission.js";
export {
  synchronizeWorkflowCandidates,
  type WorkflowCandidate,
  type WorkflowCommitFailure,
  type WorkflowSynchronizationResult,
  type WorkflowSynchronizationRequest,
  type WorkflowSynchronizationPorts
} from "./workflow-synchronization.js";

export {
  DEPLOY_CANCELLED_MESSAGE,
  DEPLOY_TIMED_OUT_MESSAGE,
  DEPLOY_MONITOR_TIMED_OUT_MESSAGE,
  DEPLOY_FAILED_MESSAGE,
  MAX_DEPLOY_MESSAGE_LENGTH,
  unfinishedDeployMessage,
  settleDeployStatuses,
  type SettleableResource
} from "./deployment-resource-status.js";

export type {
  DeploymentErrorKind,
  DeploymentResource,
  DeploymentParameters,
  DeploymentAttempt,
  DeploymentExecutionReference,
  DeploymentState,
  DeploymentBicepParameter
} from "./deployment.js";
export {
  DEPLOY_COMPLETED_UNCONFIRMED_MESSAGE,
  DEPLOY_HANDOFF_MAX_ATTEMPTS,
  DEPLOY_HANDOFF_RETRY_DELAY_MS,
  DEPLOY_REPAIR_ATTEMPT_CAP,
  DEPLOYMENT_MONITOR_LIMITS,
  nextDeployRunPollDelay,
  shouldRetryWithKeyringCredential,
  classifyDeployDispatchFailure,
  deploymentHandoffEligible,
  deploymentNoticeEligible,
  resolveDeployRepairLoop,
  type DeploymentRepairDecision
} from "./deployment-policy.js";
export {
  BARE_GH_COMMAND_PRESENTATION,
  displayGhCommand,
  type GhCommandPresentation
} from "./deployment-command-display.js";
export {
  selectGitHubAccount,
  type GitHubAccountSelection,
  type GitHubAccountSelectionPorts,
  type GitHubAccountSelectionTarget
} from "./github-account-selection.js";
export { runSetupCoordinator } from "./setup-coordinator.js";
export { monitorSetupVerification } from "./setup-verification-monitor.js";
export {
  readSetupVerificationStatus,
  isAzureRbacVerificationFailure,
  type SetupVerificationStatusInput,
  type SetupVerificationRunDetail,
  type SetupVerificationReadRequest,
  type SetupVerificationStatusOperation,
  type SetupVerificationStatus,
  type SetupVerificationStatusPorts
} from "./setup-verification-status.js";
export {
  classifyVerifyFailure,
  extractMissingPermissions,
  type VerifyFailureCategory,
  type VerifyUnreachableComponent,
  type VerifyFailureStep,
  type VerifyFailureInput,
  type VerifyFailureClassification
} from "./verify-failure-classification.js";
export type {
  SetupVerificationObservation,
  SetupVerificationMonitorOperation,
  SetupVerificationMonitorPorts
} from "./setup-verification-monitor.js";
export type {
  SetupCoordinatorTarget,
  SetupCoordinatorOperation,
  SetupCoordinatorStageResult,
  SetupCoordinatorFailure,
  SetupCoordinatorEvent,
  SetupCoordinatorPorts
} from "./setup-coordinator.js";
export {
  ensureGitHubEnvironment,
  GitHubEnvironmentEnsureError,
  GitHubEnvironmentEnsureCancelled,
  parseEnvironmentProviderId,
  readEnsuredGitHubEnvironment
} from "./setup-github-environment.js";
export type {
  EnsureGitHubEnvironmentInput,
  GitHubEnvironmentCommandResult,
  GitHubEnvironmentReadResult,
  EnsuredGitHubEnvironment,
  GitHubEnvironmentCreatedCandidate,
  GitHubEnvironmentResolutionRecord,
  GitHubEnvironmentRecoveryPort
} from "./setup-github-environment.js";
export {
  proveGitHubEnvironmentCreated,
  type GitHubEnvironmentCreationEvidence,
  type GitHubEnvironmentCreationProof,
  type GitHubEnvironmentPreflight
} from "./setup-github-environment-provenance.js";

export {
  AWS_APP_BOUNDARY_ARN_VARIABLE,
  AWS_TRUST_SUBJECTS_VARIABLE,
  RADIUS_ENVIRONMENT_DELETED_VARIABLE,
  applySetupProviderConfiguration,
  azureRoleScope,
  cloudCredentialsComplete,
  setupProviderCredentialStatus
} from "./setup-provider-configuration.js";
export type {
  SetupProviderConfigurationEvent,
  SetupProviderCredentialPorts,
  SetupProviderCredentialStatus
} from "./setup-provider-configuration.js";

export { admitSetupOperation } from "./setup-admission.js";
export type {
  SetupAdmissionInput,
  SetupAdmissionIssue,
  SetupAdmissionPorts,
  SetupAdmissionResult,
  SetupNamespaceIssue,
  SetupOperationSnapshot,
  SetupStartResult,
  SetupTarget
} from "./setup-admission.js";
export {
  honorSetupStop,
  saveSetupCheckpoint,
  saveSetupOperation
} from "./setup-boundary.js";
export type {
  SetupCheckpointOperation,
  SetupCheckpointResult,
  SetupPersistenceResult,
  SetupStopPorts
} from "./setup-boundary.js";

export {
  createWorkflowReadContext,
  createWorkflowReadCooldowns,
  isSecondaryWorkflowRateLimitMessage,
  WorkflowReadInterruptedError,
  WORKFLOW_READ_LIMITS
} from "./workflow-read-policy.js";
export type {
  WorkflowReadClock,
  WorkflowReadContext,
  WorkflowReadCooldowns,
  WorkflowReadDecision,
  WorkflowReadReason
} from "./workflow-read-policy.js";
//
// Modules are extracted incrementally from the canvas adapter; see
// docs/design/radius-extension-modularization.md for the target layout.

export {
  ARTIFACT_PAGE_SIZE,
  MAX_ARTIFACT_PAGES,
  DEPLOY_STATUS_FILES,
  DEPLOY_STATUS_ARTIFACT_PREFIX,
  DEPLOY_PROGRESS_SCHEMA_VERSION,
  MAX_ARTIFACT_CANDIDATES,
  isLiveSlotArtifactName,
  sanitizeArtifactSegment,
  deployStatusArtifactPrefix,
  selectDeployStatusArtifacts,
  parseDeployProgressArtifact,
  parseDeployGraphArtifact,
  confirmArtifactIdentity,
  createDeployStatusReader
} from "./deploy-artifact-evidence.js";
export type {
  ArtifactFiles,
  DeployProgress,
  DeployProgressResource,
  DeployStatusReaderOptions,
  DownloadArtifact,
  ListArtifacts,
  ReaderStatus,
  WorkflowArtifact
} from "./deploy-artifact-evidence.js";
export {
  applicationGraphToResources,
  computeGraphDiff,
  deployStatusKeys,
  filterGraphVisualizationResources,
  lookupDeployStatus,
  mergeDeployedGraphDisplayMetadata,
  mergeDeployedGraphMetadata,
  projectGraphOutputMetadata,
  projectSafeApplicationGraph,
  projectDeployedGraph
} from "./graph/index.js";
export type { DeployStatus, SafeApplicationGraph } from "./graph/index.js";
export {
  APP_ORIGIN_REPO_PATH,
  APP_ORIGIN_ROOT_PATH,
  evaluateAppModelFreshness,
  freshnessIdentity,
  normalizeAppBicep,
  parseAppOrigin,
  serializeAppOrigin,
  RECIPE_PACK_REF,
  IGNORED_SOURCE_DIRS,
  UNSUPPORTED_NO_DOCKERFILE_MESSAGE,
  UNIDENTIFIED_APPLICATION_MESSAGE,
  WORKSPACE_MANIFEST_FILES,
  ambiguousAppSourceBrief,
  dockerfileDirectories,
  evaluateAppSource,
  findWorkspaceManifests,
  unsupportedAppSourceReport,
  STAGING_DIR_PREFIX,
  isStagingDirName,
  fetchBicepFromRepo,
  fetchBicepSelectionFromRepo,
  fetchRecipePack,
  fetchPluginRecipePack,
  type RecipeTemplateReader,
  resolveRecipeOutputs
} from "./modeling/index.js";
export type { ConcreteResource, RecipePackEntry } from "./modeling/index.js";
export type { AppSourceEvaluation, AppSourceStatus } from "./modeling/index.js";
export {
  appAuthoringRequired,
  findAppModelRefresh,
  hasModelableSource,
  inspectAppModelFailure,
  observeAppModel,
  prepareAppAuthoring,
  readAppModelEvidence
} from "./modeling/app-authoring.js";
export type { AppModelObservation } from "./modeling/app-authoring.js";
export { createAppPublication } from "./modeling/app-publication.js";
export type {
  AppModelFreshness,
  AppModelFreshnessInput,
  AppModelFreshnessStatus,
  AppOrigin
} from "./modeling/index.js";
export {
  GENERATED_MODEL_PATHS,
  REMEDIATION_IDS,
  buildRemediation,
  isRemediationId,
  remediationSessionMessage,
  remediationView
} from "./remediations.js";
export type {
  GeneratedModelPath,
  Remediation,
  RemediationCwd,
  RemediationId,
  RemediationImpact,
  RemediationResult,
  RemediationSessionMessage,
  RemediationView
} from "./remediations.js";
export {
  getPlatform,
  PLATFORMS,
  GCP_WORKLOAD_IDENTITY_PROVIDER_VARIABLE,
  generatePortalUrl,
  buildOidcSubject,
  buildEnvironmentSuffix,
  buildFederatedCredentialName,
  KUBERNETES_NAMESPACE_ERROR,
  KUBERNETES_NAMESPACE_PATTERN,
  isKubernetesNamespace
} from "./platforms/index.js";
export * from "./platforms/aws-cli-error.js";
export * from "./platforms/aws-identity.js";
export * from "./platforms/aws-network.js";
export * from "./platforms/gcp-identity.js";
export * from "./platforms/gcp-gke.js";
export type {
  CloudProvider,
  ComputePlatform,
  PortalContext,
  OidcSubjectConfig,
  BuildOidcSubjectInput
} from "./platforms/index.js";
export {
  generateVerifyWorkflow,
  verifyTemplateFile,
  generateDeployWorkflow,
  RADIUS_REF,
  RADIUS_WORKFLOW_REPO,
  RADIUS_WORKFLOW_DIR,
  DEPLOY_DISPATCHER_FILE,
  DEPLOY_AZURE_FILE,
  DEPLOY_AWS_FILE,
  DEPLOY_GCP_FILE,
  DEPLOY_PLUGIN_FILE,
  VERIFY_GCP_FILE,
  VERIFY_PLUGIN_FILE,
  DEFAULT_STATE_ARCHIVE,
  OCI_STATE_BACKEND,
  stateRegistryForEnvironment,
  generateDeleteWorkflow,
  approvedDeleteProvider,
  deleteApplicationProviderFile,
  DELETE_RADIUS_REF,
  DELETE_APP_DISPATCHER_FILE,
  DELETE_ENV_DISPATCHER_FILE,
  DELETE_ENV_AZURE_FILE,
  DELETE_ENV_AWS_FILE,
  DELETE_ENV_GUARD_STEP_NAME,
  DELETE_AZURE_FILE,
  DELETE_AWS_FILE,
  DELETE_GCP_FILE,
  DELETE_ENV_GCP_FILE,
  DELETE_PLUGIN_FILE,
  DELETE_ENV_PLUGIN_FILE,
  AWS_BICEP_TYPES,
  AWS_RADIUS_TYPES,
  LEGACY_DEPLOY_WORKFLOW_FILE,
  RADIUS_AUTHORED_WORKFLOW_PATHS
} from "./workflows/index.js";
export type {
  DeployWorkflowFiles,
  DeployWorkflowOptions,
  DeployWorkflowTemplateVars,
  DeleteWorkflowFiles
} from "./workflows/index.js";
export type { GitHub } from "./ports/index.js";
export type {
  WorkflowReadTiming,
  WorkflowResponseMetadata,
  WorkflowReadEvidence
} from "./workflow-read-metadata.js";
export {
  observeWorkflowRun,
  confirmedWorkflowConclusion
} from "./workflow-observation.js";
export type {
  WorkflowJob,
  WorkflowRunDetail,
  WorkflowRunRead,
  WorkflowStep,
  WorkflowTarget,
  WorkflowObservationReads
} from "./workflow-observation.js";
export {
  DEPLOY_RAD_COMMANDS_STEP,
  extractErrorLines,
  extractGitHubActionsStepLog,
  explainOidcEnterpriseClaim,
  classifyDeployCloudAuthDrift,
  extractRadDeployError,
  extractRadDeployResourceErrors,
  collectWorkflowFailure
} from "./workflow-diagnostics.js";
export type {
  DeployCloudAuthDriftInput,
  RadDeployResourceError,
  WorkflowFailure,
  WorkflowFailureReads
} from "./workflow-diagnostics.js";
export {
  parseWorkflowProtection,
  describeWorkflowProtection
} from "./workflow-protection.js";
export type {
  WorkflowProtectionEvidence,
  WorkflowPendingEnvironment
} from "./workflow-protection.js";

export * from "./setup-azure-continuation.js";

export * from "./setup-azure-contracts.js";
export * from "./setup-azure-events.js";
export * from "./setup-azure-recovery.js";
export {
  azureRetryDelayMs,
  buildRoleAssignmentArgs,
  federatedCredentialIdFrom,
  findFederatedCredentialNameCollision,
  isReplicationLagError,
  isRetryableAzureReadFailure,
  pickAksResourceGroup,
  readFederatedCredentialId
} from "./setup-azure-reads.js";
export type { RoleAssignmentInput } from "./setup-azure-reads.js";
export * from "./setup-azure-service-principal.js";
export * from "./setup-azure-application.js";
export * from "./setup-azure-credentials.js";
export * from "./setup-azure-account.js";
export * from "./setup-azure.js";
export * from "./setup-github-preflight.js";

export * from "./setup-workflow-committer.js";
export * from "./setup-workflow-contracts.js";
export * from "./setup-workflow-recovery.js";
export * from "./setup-workflow-scope.js";
export * from "./setup-recovery-error.js";

export {
  publishSetupWorkflowFiles,
  type SetupWorkflowPublicationEvent,
  type SetupWorkflowCommitRecord
} from "./setup-workflow-publication.js";

export * from "./setup-environment-variable.js";
export * from "./setup-environment.js";
export * from "./setup-environment-contracts.js";

export * from "./setup-verification-policy.js";
export * from "./setup-verification-plan.js";
export * from "./setup-command-admission.js";
export * from "./setup-input-resume.js";
export * from "./deployment-parameters.js";
export {
  normalizeProvisioningState,
  resolveResourceStatus,
  buildDeployStatusMap,
  buildDeployMessageMap,
  applyDeployMessages,
  applyDeployStatusToResources
} from "./deployment-progress.js";
export {
  deploymentGraphResources,
  projectDeploymentGraph
} from "./deployment-graph.js";
export { deploymentStatusBlocksMutation } from "./deploy-admission.js";
export * from "./environment-delete-admission.js";
export {
  classifyCompletedDeleteEnvRun,
  type RadiusEnvDeletionOutcome
} from "./delete-env-run-classifier.js";
export * from "./graph-source.js";
export * from "./graph-orchestration.js";
