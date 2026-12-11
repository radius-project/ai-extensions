import { optionalString } from "./runtime/util.js";
import type { ProductionEnvironmentBinding } from "./runtime/production-environment-binding.js";
import {
  type CommandResult,
  runCliCommand,
  runAwsCli,
  runGitHubJsonRequest,
  VERIFY_WORKFLOW_FILE,
  type EnvironmentOperationRunner,
  sleepMs,
  preflightRepoAdmin,
  ghOrThrow
} from "./runtime/environment-setup-effects.js";

import { graphSourceOptions } from "./graph-source-options.js";
import {
  createDeploymentLookup,
  createDeploymentRepository,
  createDeploymentIdentityReader,
  createDeploymentObservationBindings,
  createGraphSourceBindings,
  createRadiusEnvironmentWorkflowDeletion,
  readWorkspaceFile,
  type DeploymentRuntime
} from "@radius-project/adapter-shared";
import { createDeploymentViews } from "./server/services/deployment-views.js";
import { createCanvasGraphSources } from "./server/graph-sources.js";
import { createDeploymentAbandonmentViewService } from "./server/services/deployment-abandonment-view.js";
import {
  classifyDeployDispatchFailure,
  resolveDeployRepairLoop,
  deploymentHandoffEligible,
  deploymentNoticeEligible,
  DEPLOY_HANDOFF_MAX_ATTEMPTS,
  DEPLOY_HANDOFF_RETRY_DELAY_MS
} from "@radius-project/core";
export {
  classifyDeployDispatchFailure,
  resolveDeployRepairLoop,
  DEPLOY_HANDOFF_MAX_ATTEMPTS,
  DEPLOY_HANDOFF_RETRY_DELAY_MS
};

// Canvas adapter — HTTP server host for the webview.
//
// Owns the local loopback server that backs each canvas instance: the declared
// route handler (parse request -> call an @radius-project/core use-case or adapter
// helper -> serialize), the page router, and the idempotent server lifecycle
// (stable per-instance port, reuse on re-open). The only product logic here is
// glue; everything substantive is delegated to @radius-project/core or the sibling
// adapter modules (pages/deploy/infra/gh). No SDK surface — that stays in
// extension.ts.

import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";

import {
  buildRemediation,
  computeGraphDiff,
  deployStatusKeys,
  fetchRecipePack,
  mergeDeployedGraphDisplayMetadata,
  mergeDeployedGraphMetadata,
  projectDeployedGraph,
  resolveRecipeOutputs,
  remediationSessionMessage,
  remediationView,
  stateRegistryForEnvironment
} from "@radius-project/core";
import type { Remediation, RemediationView } from "@radius-project/core";
import { buildGraphViaRad } from "@radius-project/adapter-shared";
import { presentRemediation } from "./gh-command-display.js";
import { resolveGhCommandPresentation } from "./gh-command-resolution.js";

import {
  listCredentialProfiles,
  saveCredentialProfile,
  deleteCredentialProfile,
  recordGraphBuildEvent
} from "./shared.js";
import type {
  CanvasState,
  DeployErrorKind,
  GraphBuildEvent,
  GraphProgressView,
  GraphView
} from "./shared.js";

const GH_COMMAND_PRESENTATION = resolveGhCommandPresentation();
import {
  fetchFileFromRepo,
  github,
  cliExec,
  runCommand,
  getDefaultBranch,
  getBranchHeadSha,
  getGitHubIdentity,
  getGhPackageCredentials,
  resetGhIdentityCache,
  redactGhCredentials
} from "./gh.js";

import {
  parseServedReposFromSubjects,
  isUuid,
  isValidRepoSlug
} from "./azure-oidc.js";
import { type AwsEnvironmentAccess } from "./server/services/aws-environment-access.js";
import { removeAwsDeployIdentityLock } from "./server/services/aws-deploy-identity-lock.js";

import { deleteGHCRStatePackage } from "./ghcr.js";
import { resolveGeneratorVersion } from "./generator-version.js";
import {
  createEnvironmentProviderReader,
  createEnvironmentTargetReader
} from "./server/services/environment-target.js";
import { createAwsTrustRepairService } from "./server/services/aws-trust-repair.js";
import { requireCurrentAwsWorkflows } from "./server/services/aws-workflow-compatibility.js";
import { appParams } from "./bicep.js";
import {
  commitWorkspaceBranchResolution,
  createWorkspaceGitHub,
  currentWorkspaceBranch,
  defaultBranchForState,
  resolveWorkspaceBicep,
  isWorkspaceSelection,
  resolveGraphBranchForRequest,
  modelingRunLastActivityAtMs,
  resolveSessionId,
  toSafeRepoRelPath,
  workspaceGraphJsonPath,
  workspaceSourceRevision
} from "./workspace.js";
import { readSelectedSourceRevision } from "./app-model-authoring-failure.js";
import { DEFAULT_CANVAS_PAGE } from "./runtime/hooks.js";
import { observeWorkspaceModelingRun } from "./runtime/modeling-activity.js";

import {
  operations,
  isTerminalState,
  toClientView,
  createOperation,
  buildDeleteStages,
  finish,
  setStageState,
  OPERATION_KIND_DELETE,
  isUnverifiedLegacyAzureDeleteForTarget,
  matchDeleteOperationEnvironment,
  providerMutationRecord,
  settleProviderMutation
} from "./operations.js";
import {
  createGuardedAzureDeleteCanvas,
  guardedAzureDeleteLocator,
  type GuardedAzureDeleteCanvasRuntime
} from "./runtime/guarded-azure-delete-canvas.js";
import { runWithLegacyAzureEnvironmentClaim } from "./server/services/legacy-azure-environment-claim.js";

import {
  prepareSourceRefResources,
  setSourceRefResources
} from "./source-refs.js";
import type { SourceRefContextInput, SourceRefEntry } from "./source-refs.js";
import type { HostCallbackDependencies } from "./runtime/dependencies.js";
import {
  syncRepoWorkflows,
  deleteEnvironmentWorkflowFiles,
  workflowTemplates
} from "./infra.js";
import type { WorkflowCommitFailure } from "./infra.js";
import { findWorkflowRun, getRunDetail } from "./deploy.js";
import {
  applyDeployMessages,
  buildDeployMessageMap,
  buildDeployStatusMap,
  createDeployStatusReader,
  downloadWorkflowArtifact,
  listWorkflowArtifacts,
  settleDeployStatuses
} from "./deploy-artifacts.js";
import { graphPage } from "./pages/graph-page.js";
import { plannedGraphPage } from "./pages/planned-graph-page.js";
import { graphDiffPage } from "./pages/graph-diff-page.js";
import { deployedGraphPage } from "./pages/deployed-graph-page.js";
import { environmentPage } from "./pages/environment-page.js";
import { deployingPage } from "./pages/deploying-page.js";
import { createCanvasServer } from "./server/create-canvas-server.js";
import { createWorkflowObservationScope } from "./server/services/workflow-observation-scope.js";
import { createRequestHandler as createScaffoldRequestHandler } from "./server/create-request-handler.js";
import {
  syncRequestedPage,
  type CanvasRequestContext
} from "./server/request-context.js";
import { createProductionCanvasServerDependencies } from "./server/dependencies.js";
import { createServerRouteTable } from "./server/route-table.js";
import { createLivenessSourceRoutes } from "./server/routes/liveness-source.js";
import { createDeploymentsRoutes } from "./server/routes/deployments.js";
import { createApplicationDeleteBinding } from "./server/services/application-delete-binding.js";
import { createOperationsStatusRoutes } from "./server/routes/operations-status.js";
import { type OperationResumeService } from "./server/services/operation-resume.js";

import { type OperationControlService } from "./server/services/operation-control.js";
import { createOperationsControlRoutes } from "./server/routes/operations-control.js";

import { createEnvironmentListingCache } from "./server/services/environment-listing-cache.js";

import { createRepositoriesRoutes } from "./server/routes/repositories.js";
import { createAzureDiscoveryRoutes } from "./server/routes/azure-discovery.js";
import { createAwsDiscoveryRoutes } from "./server/routes/aws-discovery.js";
import { createTemporaryKubeconfig } from "./server/temporary-kubeconfig.js";

import { createIdentityProfilesRoutes } from "./server/routes/identity-profiles.js";
import { createIdentityAuthRoutes } from "./server/routes/identity-auth.js";
import {
  createRemediationRoutes,
  productionRemediationDependencies
} from "./server/routes/remediations.js";
import {
  createGraphsPlanningRoutes,
  createGraphsPlanningStreamRoutes
} from "./server/routes/graphs-planning.js";
import { createGraphsPlanningWritesRoutes } from "./server/routes/graphs-planning-writes.js";
import { createGraphPlanningWorkflows } from "./server/routes/graph-workflows.js";
import { createGraphPipeline } from "./server/routes/graph-pipeline.js";
import {
  beginGraphRepairAttempt,
  clearGraphRepairAttempt,
  graphRepairHandoffMessage,
  type GraphRepairRequest
} from "./graph-model-repair.js";

import { validateBrowserMutationRequest } from "./server/browser-mutation.js";
import type { EnvironmentAccountContext } from "./runtime/environment-account-context.js";
import {
  createGitHubAccountReadinessService,
  createGitHubSelectionHandleStore
} from "./server/services/github-account-readiness.js";
import { createEnvironmentsRoutes } from "./server/routes/environments.js";
import type { EnvironmentsDependencies } from "./server/routes/environments-types.js";
import { createDeployRequestService } from "./server/services/deploy-request.js";
import { createDeployModelSource } from "./server/services/deploy-model-source.js";
import { createPlannedGraphRecoveryService } from "./server/services/deploy-planned-graph.js";
import { toGhCommandResult } from "./server/services/gh-command-result.js";
import {
  deleteGitHubEnvironmentIdempotent as deleteGitHubEnvironmentPrimitive,
  selectedEnvironmentReader
} from "./server/services/github-environment.js";

export { selectedEnvironmentReader };

import {
  ENVIRONMENT_PAGE_SIZE,
  environmentNameFromApiPath,
  environmentsApiPath
} from "./server/services/environment-absence.js";

import {
  runEnvironmentDeletion,
  statePackageDeletionFailureMessage,
  type EnvironmentDeletionPorts
} from "./server/services/environment-deletion.js";
import { createStatePackageDeletion } from "./server/services/state-package-deletion.js";
import {
  listCredentialProvenanceForClient,
  removeCredentialProvenance,
  clearEnvironmentCredentialProvenance,
  withCredentialProvenanceLock
} from "./credential-provenance.js";
import type { GitHubEnvDeletionOutcome } from "./server/services/environment-deletion.js";
import { createDeploymentAbandonmentService } from "./server/services/deployment-abandonment.js";
import type { DeploymentRow } from "./server/services/deployment-resolver.js";

import type { EnvironmentOperationRecord } from "./server/services/environment-operation.js";

import type { CanvasServerEntry } from "./server/types.js";
import type { CanvasServerDependencyOverrides } from "./server/dependencies.js";
import type { EnvironmentExecutionOwner } from "./runtime/environment-execution-owner.js";

export { reopenProviderReconciliation } from "./runtime/setup-execution.js";

export type { CanvasServerEntry } from "./server/types.js";
export { resolveDeployStatus } from "./server/services/deployment-resolver.js";

export {
  persistBestEffort,
  persistMutationCheckpoint
} from "./server/services/setup-checkpoint.js";

interface ManagedEnvironment {
  name: string;
  provider?: string;
}

interface AppBicepHandoffInput {
  repo: string;
  branches: string[];
  page: string;
  progressView?: GraphProgressView;
  // The instance's state, so the runtime can resolve each branch's model
  // against the same workspace context the route just rendered from, and so it
  // can deduplicate against the handoff it last performed for this panel.
  state?: CanvasState;
  // Whether the render that raised this handoff is still on screen, re-checked
  // by the runtime just before it mints attempt tokens and speaks.
  isCurrent?: () => boolean;
  environmentKey?: string;
  userRequested?: boolean;
}

export interface DeployRepairHandoffInput {
  appFile?: string;
  repo: string;
  branch: string;
  error: string;
  deployRunUrl: string;
  attemptId: string;
  instanceId: string;
}

// Payload for the informational failure notice. Carries no attemptId: a notice
// never opens a repair loop, so there is no attempt for the agent to address.
export interface DeployFailureNoticeInput {
  repo: string;
  branch: string;
  error: string;
  deployRunUrl: string;
  instanceId: string;
}

interface OpenSourceInput {
  path: string;
  line: number;
  instanceId: string;
  state?: CanvasState;
}

type AppBicepHandoff = (input: AppBicepHandoffInput) => Promise<unknown>;
type DeployRepairHandoff = (input: DeployRepairHandoffInput) => unknown;
type DeployFailureNotice = (input: DeployFailureNoticeInput) => unknown;
type OpenSourceHandler = (input: OpenSourceInput) => Promise<unknown>;
type SessionPromptHandler = (
  prompt: string | SessionPromptMessage
) => Promise<unknown>;

interface IdValidationInput {
  tenantId?: string;
  subscriptionId?: string;
}

interface AzureLoginInput {
  tenantId?: string;
  activeTenantId?: string;
}

interface AzureCliAssistInput {
  action?: string;
  tenantId?: string;
}

// A prompt paired with the shorter text the chat timeline shows in its place.
// Mirrors the runtime's HandoffMessage: server-originated prompts are also
// machine-authored, so they must not render as if the user typed them (#209).
export interface SessionPromptMessage {
  prompt: string;
  displayPrompt: string;
}

interface DeployHandoffSummary {
  state: string;
  attempts: number;
  maxAttempts: number;
  pending: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(Object.entries(value));
}

// Composition root for the `azure-discovery` routes. Four seams:
// `az` runner (which carries the agent-session-stripped `cliExec` environment
// the Azure setup routes run under), the general trimmed-stdout CLI runner the
// discovery enumeration branches on, and the two pure `azure-oidc` helpers,
// injected rather than imported by the handler module.
const azureDiscoveryRoutes = createAzureDiscoveryRoutes({
  runAz: (command, args) => runCliCommand(command, args),
  runCli: (command, args, options) => runCommand(command, args, options),
  isUuid,
  createTemporaryKubeconfig,
  parseServedReposFromSubjects: (subjects) =>
    parseServedReposFromSubjects(subjects as Iterable<unknown>)
});

// Composition root for the `aws-discovery` routes: the same trimmed-stdout CLI
// runner the discovery enumeration uses.
const awsDiscoveryRoutes = createAwsDiscoveryRoutes({ runCli: runCommand });

// Composition root for the auth/verify half of the `identity-credentials`
// family. Eight narrow function seams: the CLI runner from `gh.ts`, and the
// GUID, Azure-message, prompt-builder and error helpers that stay defined here.
// The session-prompt hook is bound here too so the route module never reads the
// mutable module-level handler.
const identityAuthRoutes = createIdentityAuthRoutes({
  azureCredentialIdValidationError,
  azureLoginRequiredResponse,
  isCliCommandMissing,
  isUuid,
  buildAzureCliAssistMessage: azureCliAssistMessage,
  runSessionPrompt: (prompt) =>
    invokeSessionPrompt(sessionPromptHandler, prompt),
  runCommand: (command, args, options) => runCommand(command, args, options),
  runAws: (args) => runCliCommand("aws", args, 15000),
  errorMessage
});

// Suggested terminal commands are handed to the Copilot session, never run by
// this server. The route rebuilds each command from the core registry, so the
// only seams it needs are that same session hook and the error formatter.
const remediationRoutes = createRemediationRoutes(
  productionRemediationDependencies({
    presentRemediation: (remediation) =>
      presentRemediation(remediation, GH_COMMAND_PRESENTATION),
    runSessionPrompt: (prompt) =>
      invokeSessionPrompt(sessionPromptHandler, prompt),
    errorMessage
  })
);

// Composition root for the write half of the `graphs-planning` family. The
// complete dependency object is assembled here and nowhere else; the workflow
// service receives narrow function seams and the shared modeling pipeline
// receives its own eight, so neither module holds a GitHub client, spawns
// `rad`, or touches disk directly.
//
// `github` is bound into `resolveRadArtifactsDir`, `fetchRecipePack` and
// `resolveRecipeOutputs` here rather than injected, which is what keeps the
// route modules free of it. The pure helpers (`computeGraphDiff`, `record`, …)
// are injected rather than imported by the workflows, matching how the sibling
// families inject `repoMatchesWorkspace`.
function triggerGraphRepairHandoff(
  entry: CanvasServerEntry,
  request: GraphRepairRequest
) {
  if (request.view === "diff") entry.state.diffModelingFailed = true;
  const attempt = beginGraphRepairAttempt(entry.state, request);
  if (attempt.repairing) {
    void invokeSessionPrompt(
      sessionPromptHandler,
      graphRepairHandoffMessage(request, attempt)
    ).then((result) => {
      if (result.status >= 400) {
        console.error(
          `[radius graph] failed to hand repair attempt ${attempt.attempt} to the agent: ${result.error}`
        );
      }
    });
  }
  return attempt;
}

const ENV_LIST_TTL_MS = 15000;

export function graphDefinitionHash(
  content: string,
  artifactsFingerprint = ""
): string {
  return createHash("sha256")
    .update(content)
    .update("\0")
    .update(artifactsFingerprint)
    .digest("hex");
}

export function canReuseModeledGraph(
  state: CanvasState,
  repo: string,
  branch: string,
  definitionHash: string
): boolean {
  return (
    state?.graphLoaded === true &&
    state.graphTargetRepo === repo &&
    state.graphBranch === branch &&
    state.graphDefinitionHash === definitionHash &&
    Array.isArray(state.graphResources)
  );
}

export function isCurrentSourceRefToken(
  state: {
    sourceRefContexts?: Partial<Record<GraphView, { token?: string }>>;
  },
  view: GraphView,
  token: unknown
): boolean {
  return !!token && state?.sourceRefContexts?.[view]?.token === token;
}

export function addGraphProgress(
  state: CanvasState,
  generation: number,
  view: GraphProgressView,
  event: Omit<GraphBuildEvent, "sequence">
): boolean {
  if (!state || state.graphBuildGeneration !== generation) return false;
  const record = state.graphProgressRecords?.[view];
  if (!record) return false;
  recordGraphBuildEvent(record, event);
  return true;
}

// Short-lived cache for the /api/list-environments listing to keep the planned
// and deploy pages snappy. Invalidated on environment creation, on an explicit
// environment delete, and by the rollback and exit passes that remove the
// environment a setup created. Eviction goes through `invalidate`, which also
// makes any listing already in flight for that repository unable to cache what
// it read — see `server/services/environment-listing-cache.ts`.
const envListCache = createEnvironmentListingCache();

// Short-lived cache for the /api/list-deployments listing. The listing fans out
// into many per-record `gh api` calls, so caching keeps the deploy page snappy
// across re-opens and the workflow poll. Invalidated when a deploy or delete is
// dispatched: the deployments route family is handed this same cache and
// invalidates it there, while the deploy dispatch service invalidates through
// the `invalidateDeployListCache` seam bound below. Like the environment
// listing, a listing already in flight when that happens cannot cache what it
// read.
const DEPLOY_LIST_TTL_MS = 15000;
const deployListCache = createEnvironmentListingCache();

// Both listing caches are module-scoped, so they outlive any single canvas
// server instance. Callers that must not observe a listing captured under
// different external state clear them wholesale through this seam. A clear also
// stops a listing that is still in flight from caching what it read.
export function resetListingCaches(
  environments: { clear(): void } = envListCache,
  deployments: { clear(): void } = deployListCache
): void {
  environments.clear();
  deployments.clear();
}

// A deploy request resolves branch and GitHub state asynchronously before
// beginDeployAttempt marks the canvas state in progress. Reserve that window so
// two near-simultaneous requests cannot both pass the conflict check and start.
// Deploy reservations live through the background monitor; delete reservations
// live through the short GitHub record-publication window. Failures release
// immediately.
export interface DeploymentDispatchReservation {
  repo: string;
  environment: string;
  kind: "deploy" | "delete" | "abandon";
  expiresAt: number;
  attemptId?: string;
}

export const DEPLOYMENT_MUTATION_LEASE_MS = 30 * 60 * 1000;

type DeploymentDispatchReservationInput = Omit<
  DeploymentDispatchReservation,
  "expiresAt"
>;

export function activeDeploymentMutation(
  state: CanvasState,
  now = Date.now()
): DeploymentDispatchReservation | undefined {
  const current = state.deploymentMutation;
  if (current && current.expiresAt <= now) {
    delete state.deploymentMutation;
    return undefined;
  }
  return current;
}

export function reserveDeploymentMutation(
  state: CanvasState,
  reservation: DeploymentDispatchReservationInput,
  now = Date.now()
): DeploymentDispatchReservation | null {
  if (activeDeploymentMutation(state, now)) return null;
  const owner = {
    ...reservation,
    expiresAt: now + DEPLOYMENT_MUTATION_LEASE_MS
  };
  state.deploymentMutation = owner;
  return owner;
}

export function releaseDeploymentMutation(
  state: CanvasState,
  reservation: DeploymentDispatchReservation
): void {
  if (state.deploymentMutation === reservation) delete state.deploymentMutation;
}

export function localDeploymentBlocksMutation(
  state: CanvasState,
  now = Date.now()
): boolean {
  if (state.deployStatus !== "in_progress") return false;
  return (
    typeof state.deployStartedAt !== "number" ||
    state.deployStartedAt + DEPLOYMENT_MUTATION_LEASE_MS > now
  );
}

export function resolveDeploymentEnvironment(
  state: CanvasState,
  requestedEnvironment: unknown
): string {
  return (
    (typeof requestedEnvironment === "string" && requestedEnvironment) ||
    (typeof state.envName === "string" && state.envName) ||
    ""
  );
}

export function beginPlannedGraphRequest(state: CanvasState): number {
  const generation =
    typeof state.plannedRequestGeneration === "number" ?
      state.plannedRequestGeneration + 1
    : 1;
  state.plannedRequestGeneration = generation;
  state.plannedResources = null;
  return generation;
}

export function isCurrentPlannedGraphRequest(
  state: CanvasState,
  generation: number
): boolean {
  return state.plannedRequestGeneration === generation;
}

export function resetDeploymentViewState(
  state: CanvasState,
  attemptId: unknown,
  now = Date.now()
): void {
  const requestedAttemptId =
    typeof attemptId === "string" ? attemptId : undefined;
  if (
    state.deployAttempt?.id &&
    requestedAttemptId !== state.deployAttempt.id
  ) {
    return;
  }
  delete state.deployResult;
  const mutation = activeDeploymentMutation(state, now);
  if (
    mutation?.attemptId &&
    mutation.attemptId === requestedAttemptId &&
    state.deployAttempt?.id === requestedAttemptId
  ) {
    releaseDeploymentMutation(state, mutation);
  }
}

// Throttle for the background workflow drift-sync kicked off from the
// environments listing: repo -> last-attempt epoch ms. Keeps the sync from
// re-running on every page load / poll while still self-healing stale workflows.
const WORKFLOW_SYNC_TTL_MS = 5 * 60 * 1000;
const workflowSyncState = new Map<string, number>();

// Fire-and-forget: re-sync the repo's committed Radius workflow files with the
// upstream templates when they've drifted. Runs in the background so it never
// delays the environments listing, and is throttled per repo. Managed
// environments (name + provider) are required to regenerate the expected
// content, so this is only called on the fresh-compute path. `workingBranch` is
// the session worktree branch (when it matches the repo) so the sync updates
// both the default branch and the branch a worktree-consistent deploy runs.
function kickoffWorkflowSync(
  includeAws: boolean,
  repo: string,
  managedEnvironments: ManagedEnvironment[],
  workingBranch: string
): void {
  if (!repo || !managedEnvironments || managedEnvironments.length === 0) return;
  // Throttle per repo+branch so switching the working branch triggers a fresh
  // sync instead of waiting out a repo-wide cooldown.
  const key = `${repo}\u0000${workingBranch || ""}`;
  const last = workflowSyncState.get(key) || 0;
  if (Date.now() - last < WORKFLOW_SYNC_TTL_MS) return;
  workflowSyncState.set(key, Date.now());
  syncRepoWorkflows(repo, managedEnvironments, {
    workingBranch: workingBranch || "",
    includeAws,
    log: (m) => console.error(`[radius workflow-sync] ${repo}: ${m}`)
  })
    .then((r) => {
      if (r && r.updated && r.updated.length) {
        console.error(
          `[radius workflow-sync] ${repo}: updated ${
            r.updated.length
          } workflow file(s) across ${(r.branches || []).join(
            ", "
          )}: ${r.updated.join(", ")}`
        );
      }
    })
    .catch((e: unknown) =>
      console.error(`[radius workflow-sync] ${repo}: ${errorMessage(e)}`)
    );
}

// Awaited, best-effort pre-dispatch workflow sync. Before the extension runs a
// committed workflow (deploy / delete / verify), ensure that workflow's files
// are present on the branch it runs from AND in sync with the upstream Radius
// templates, so the dispatch never 404s on a missing file or executes a drifted
// copy. Unlike the throttled background pass (kickoffWorkflowSync), this is
// scoped to just the workflow about to run (`only`), authors a missing file
// (`create`), and is awaited so any create/update lands before the dispatch —
// but Azure keeps its best-effort behavior. AWS provider workflows must pass
// read-back verification before dispatch because older copies administer EKS
// access that the deployment role no longer grants. `provider`
// may be "" when unknown; deploy and delete workflow content is
// provider-agnostic, so it only matters for verify. `workingBranch` (when it
// matches the repo) is synced alongside the default branch so a
// worktree-consistent run uses current files on both.
async function ensureWorkflowsCurrent(
  includeAws: boolean,
  repo: string,
  environment: string,
  provider: string,
  only: string[],
  workingBranch = ""
): Promise<{
  created: string[];
  updated: string[];
  failed: WorkflowCommitFailure[];
}> {
  if (!repo || !environment || !only || only.length === 0)
    return { created: [], updated: [], failed: [] };
  let result: Awaited<ReturnType<typeof ensureWorkflowsCurrent>> = {
    created: [],
    updated: [],
    failed: []
  };
  try {
    const r = await syncRepoWorkflows(
      repo,
      [{ name: environment, provider: provider || "" }],
      {
        workingBranch: workingBranch || "",
        only,
        // Author the workflow if it's missing on the branch it will run from,
        // not just update drift. `gh workflow run` resolves the workflow from
        // the default branch, so a never-committed (or wrongly-refed) file 404s;
        // creating it here makes the dispatch self-healing.
        create: true,
        includeAws,
        log: (m) => console.error(`[radius workflow-presync] ${repo}: ${m}`)
      }
    );
    if (
      r &&
      ((r.updated && r.updated.length) || (r.created && r.created.length))
    ) {
      const changed = [...(r.updated || []), ...(r.created || [])];
      console.error(
        `[radius workflow-presync] ${repo}: ${changed.join(", ")} before dispatch`
      );
    }
    result = {
      // Downstream dispatchers use this list only to decide whether GitHub may
      // still be registering a workflow, including one created concurrently.
      created: [
        ...new Set([...(r.created || []), ...(r.registrationPending || [])])
      ],
      updated: r.updated || [],
      failed: r.failed || []
    };
  } catch (e) {
    console.error(`[radius workflow-presync] ${repo}: ${errorMessage(e)}`);
  }
  if (includeAws) {
    await requireCurrentAwsWorkflows(
      { provider, files: only, workingBranch },
      {
        environmentProvider: () =>
          createEnvironmentProviderReader(runCommand)(repo, environment),
        defaultBranch: () => getDefaultBranch(repo),
        templates: async () => ({
          ...(await workflowTemplates(true).deploy(
            environment,
            ".radius/app.bicep"
          )),
          ...(await workflowTemplates(true).delete(environment))
        }),
        readFile: (path, branch) => fetchFileFromRepo(repo, path, branch),
        errorMessage
      }
    );
  }
  return result;
}

// no access to the SDK `session`, so when a graph/generate route finds no
// app.bicep it delegates through this hook, which injects a user turn asking the
// agent to run the radius-app-bicep skill. This is what makes branch/repo
// selection (not just canvas open) trigger generation automatically.
let appBicepHandoff: AppBicepHandoff | null = null;
export function setAppBicepHandoff(fn: AppBicepHandoff | null): void {
  appBicepHandoff = fn;
}

// Registered by the SDK entry (extension.ts) to hand a failed canvas deploy
// back to the agent for repair. The canvas Deploy button dispatches the workflow
// itself, so without this a failure dead-ends in the UI.
let deployRepairHandoff: DeployRepairHandoff | null = null;
export function setDeployRepairHandoff(fn: DeployRepairHandoff | null): void {
  deployRepairHandoff = fn;
}

// Registered by the SDK entry (extension.ts) to relay a canvas deploy failure
// that must NOT be auto-repaired (its workflow run could not be confirmed) back
// to the agent as an informational report. Separate from the repair handoff so
// the two can never be confused: this one never opens a repair loop.
let deployFailureNotice: DeployFailureNotice | null = null;
export function setDeployFailureNotice(fn: DeployFailureNotice | null): void {
  deployFailureNotice = fn;
}

// Handler registered by the SDK entry (extension.ts) that opens a repo file in
// the Copilot app's built-in "editor" canvas (side pane). The server has no SDK
// access, so the webview's "View source code" click (for local-workspace graphs)
// reaches the SDK through this hook. Mirrors setAppBicepHandoff.
let openSourceHandler: OpenSourceHandler | null = null;
export function setOpenSourceHandler(fn: OpenSourceHandler): void {
  openSourceHandler = fn;
}

// The server also cannot inject an arbitrary user turn by itself, so routes that
// need the Copilot session to take an out-of-band action (for example, kicking
// off Azure CLI login or install guidance) delegate through this hook.
let sessionPromptHandler: SessionPromptHandler | null = null;
export function setSessionPromptHandler(fn: SessionPromptHandler | null): void {
  sessionPromptHandler = fn;
}

export function isCliCommandMissing(detail: unknown): boolean {
  const text = String(detail || "").trim();
  if (!text) return false;
  return (
    /\bspawn(?:Sync)?\s+az(?:\.exe)?\s+ENOENT\b/i.test(text) ||
    /\baz(?:\.exe)?:\s*command not found\b/i.test(text) ||
    /['"]?az(?:\.exe)?['"]?\s+is not recognized as an internal or external command\b/i.test(
      text
    )
  );
}

export function azureCredentialIdValidationError({
  tenantId = "",
  subscriptionId = ""
}: IdValidationInput = {}): string {
  if (tenantId && !isUuid(tenantId)) {
    return `Invalid tenantId "${tenantId}" (expected a GUID).`;
  }
  if (subscriptionId && !isUuid(subscriptionId)) {
    return `Invalid subscriptionId "${subscriptionId}" (expected a GUID).`;
  }
  return "";
}

export function azureLoginRequiredResponse({
  tenantId = "",
  activeTenantId = ""
}: AzureLoginInput = {}): {
  error: string;
  code: string;
  tenantId: string;
  remediation: RemediationView;
} {
  const error =
    activeTenantId ?
      `Active Azure session is tenant ${activeTenantId}, not ${tenantId}. Run "az login --use-device-code --tenant ${tenantId}" in your terminal, then click Verify Credentials again.`
    : 'No active Azure session. Run "az login --use-device-code" in your terminal, then click Verify Credentials again.';
  return {
    error,
    code: "az-login-required",
    tenantId,
    remediation: remediationView("azure-cli-login", { tenantId })
  };
}

export async function invokeSessionPrompt(
  handler: SessionPromptHandler | null,
  prompt: string | SessionPromptMessage
): Promise<{ status: number; error?: string }> {
  if (typeof handler !== "function") {
    return {
      status: 503,
      error: "Could not reach the Copilot session to run this command."
    };
  }
  try {
    await handler(prompt);
    return { status: 200 };
  } catch {
    return {
      status: 502,
      error: "The Copilot session could not run this command."
    };
  }
}

// The Azure CLI assist prompts now come from the shared remediation registry in
// core, so this route and /api/run-remediation cannot drift apart in wording,
// command shape, or tenant handling. The registry reproduces the original text
// exactly; `server.test.ts` pins that against the frozen legacy strings.
function azureCliAssistRemediation({
  action = "login",
  tenantId = ""
}: AzureCliAssistInput = {}): Remediation {
  const id = action === "install" ? "azure-cli-install" : "azure-cli-login";
  const requested = typeof tenantId === "string" ? tenantId.trim() : "";
  const result = buildRemediation(
    id,
    isUuid(requested) ? { tenantId: requested } : {}
  );
  // Unreachable: both Azure ids build unconditionally, and the tenant is only
  // passed once `isUuid` accepted it. Reaching here would mean the registry
  // stopped offering an id this route names, which no test can stage without
  // replacing the registry itself.
  /* v8 ignore next 3 */
  if (!result.ok) {
    throw new Error(`Azure CLI assist is unavailable: ${result.reason}`);
  }
  return result.remediation;
}

export function buildAzureCliAssistPrompt(
  input: AzureCliAssistInput = {}
): string {
  return remediationSessionMessage(azureCliAssistRemediation(input)).prompt;
}

// Timeline stand-in for buildAzureCliAssistPrompt. The canvas clicks Verify
// Credentials on the user's behalf, so the turn it injects should read as a
// status line, not as multi-paragraph instructions the user appears to have
// typed. The agent still receives the full prompt.
export function azureCliAssistDisplayPrompt(
  input: AzureCliAssistInput = {}
): string {
  return remediationSessionMessage(azureCliAssistRemediation(input))
    .displayPrompt;
}

// Pairs the agent-facing Azure CLI prompt with its timeline stand-in so the two
// cannot drift apart or be swapped at the call site.
export function azureCliAssistMessage(
  input: AzureCliAssistInput = {}
): SessionPromptMessage {
  return remediationSessionMessage(azureCliAssistRemediation(input));
}

// Report a graph view's application model to the runtime, which decides whether
// it needs authoring, a refresh, the user's agreement, or only a note.
//
// Deliberately unconditional: a route calls this on every render, whether or not
// the model exists, because a model that is present can still be stale. The
// runtime owns the dedupe — its key covers what is wrong with the model, not
// merely which branches were looked at, so re-reporting an unchanged situation
// stays silent while a model that changes from stale to hand-edited is still
// reported. Fire-and-forget so it never blocks the HTTP response.
function triggerAppBicepHandoff(
  entry: { state: CanvasState } | undefined,
  repo: string,
  branches: string | string[],
  page: string,
  progressView: GraphProgressView = page === "graph-diff" ? "diff" : "graph",
  isCurrent?: () => boolean,
  environmentKey?: string,
  onFailure?: (message: string) => void,
  userRequested?: boolean
): void {
  const handoff = appBicepHandoff;
  if (!handoff || !repo) return;
  const list = (Array.isArray(branches) ? branches : [branches]).filter(
    (branch): branch is string => Boolean(branch)
  );
  void Promise.resolve()
    .then(() =>
      handoff({
        repo,
        branches: list,
        page,
        progressView,
        state: entry?.state,
        isCurrent,
        environmentKey,
        ...(userRequested === undefined ? {} : { userRequested })
      })
    )
    .catch((error: unknown) => {
      const message = redactGhCredentials(errorMessage(error));
      console.error(
        `[radius graph] Application model handoff failed: ${message}`
      );
      if (isCurrent?.() !== false) onFailure?.(message);
    });
}

// Hand a failed deploy to the agent to repair and redeploy. Fires at most once
// per repair loop: once the agent owns the loop it redeploys and re-reads status
// itself, so re-handing off every failed attempt would double-drive it.
// `branch-not-pushed` is excluded: the user fixes that with a push, not by
// editing the model. Azure OIDC preflight failures are excluded for the same
// reason: their remedies live in cloud identity configuration, not app.bicep.
//
// Delivery is tracked explicitly (pending -> delivered | failed) because the
// browser stops polling once a deploy is terminal: a rejected send has no later
// poll to piggyback on, so the status route keeps the poll alive while delivery
// is pending or retryable and gives up after DEPLOY_HANDOFF_MAX_ATTEMPTS.
export interface DeployAttemptInput {
  repo: string;
  branch: string;
  provider: string;
  environment: string;
  appFile: string;
  // True only for a redeploy the agent makes from inside a repair loop it
  // already owns. Resolved from the attempt id by resolveDeployRepairLoop, not
  // taken from the client: an agent-initiated deploy is not by itself a repair.
  repairLoop: boolean;
  // The attempt this redeploy continues, so a loop keeps one identity across
  // its retries. Empty for any deploy that opens a new attempt.
  attemptId?: string;
}

// Marks a deploy that failed before anything could have started running: the
// branch it names is not on the remote, so GitHub refused the dispatch. The
// fix is a git push, not a model repair.
export const DEPLOY_BRANCH_NOT_PUSHED_KIND: DeployErrorKind =
  "branch-not-pushed";

// Marks a deploy that failed without proving that no workflow is running: the
// dispatch outcome was never confirmed, or monitoring stopped before the run
// reported one. Distinct from a confirmed failure — a workflow GitHub refused
// to start, or one that ran and reported its own failure — which is the only
// kind a repair redeploy may act on, because it is the only kind that cannot
// leave a run in flight for a redeploy to race.
export const DEPLOY_RUN_UNCONFIRMED_KIND: DeployErrorKind = "run-unconfirmed";

// Marks a deploy refused by the Azure OIDC preflight: the app registration the
// target environment names holds no federated credential GitHub's token could
// match, so the workflow could only fail its login. Nothing was dispatched, and
// the fix is in Azure and GitHub configuration rather than in the model, so this
// never opens a repair loop.
export const DEPLOY_OIDC_SUBJECT_MISSING_KIND: DeployErrorKind =
  "oidc-subject-missing";

// A federated credential exists, but Entra's case-sensitive subject comparison
// rejects it. This stays distinct from "missing" so the browser does not send
// the user through environment creation, which would preserve the bad casing.
export const DEPLOY_OIDC_SUBJECT_CASE_MISMATCH_KIND: DeployErrorKind =
  "oidc-subject-case-mismatch";

// Marks a redeploy whose cloud login/authorization failed before any resource
// was touched (exception 5.2): an environment that verified earlier no longer
// authenticates, so its trust or permissions drifted. The fix is to re-verify
// the credentials, not to change the model, so like the OIDC-subject kinds this
// never opens an automatic repair loop.
export const DEPLOY_CLOUD_AUTH_DRIFT_KIND: DeployErrorKind = "cloud-auth-drift";

// Split a failed `gh workflow run` by whether it proves no run was created.
// GitHub naming the branch as unresolvable is proof: it rejected the request.
// Anything else is not — the request can be accepted and the answer lost (the
// CLI timing out, for one), and the token-scope retry can dispatch twice — so
// it has to be treated as a run that may exist.

// Decide, server-side, whether an incoming deploy continues an existing repair
// loop, and whether that loop still has budget. The tool validates the attempt
// before it POSTs, but another deploy can start in between, so re-check here
// against the attempt this panel currently holds: a stale repair must not
// overwrite the newer deploy or mark it as already owned (which would suppress
// its own failure handoff). An unbound request is an ordinary deploy and always
// proceeds.

// Open a new deploy attempt on a reused canvas state. Deliberately
// synchronous: the reset and the new attempt id must land together, because
// a previous attempt's handoff settling between them would still see itself
// as the current attempt and could mark the incoming deploy as repairing,
// suppressing its own repair handoff for good. Anything that needs awaiting
// (branch resolution) has to happen before this is called.
export function beginDeployAttempt(
  state: CanvasState,
  input: DeployAttemptInput
): void {
  state.deployStatus = "in_progress";
  // Advances on every deploy invocation, including each redeploy inside a
  // repair loop. Nothing else does: the loop reuses its attempt id, the run id
  // is cleared here and stays empty when a deploy fails before dispatch, and
  // `deployFinishedAt` is only written when a run concludes. Without this, two
  // consecutive pre-dispatch failures in one loop are indistinguishable, and a
  // notification dismissed for the first would hide the second.
  state.deployGeneration = (state.deployGeneration || 0) + 1;
  state.deployError = null;
  state.deployErrorKind = null;
  state.deployErrorBranch = null;
  state.deployErrorPaths = null;
  state.deployRunUrl = null;
  state.deployRunId = null;
  // Concrete outputs belong to one deployment attempt. Keeping the previous
  // graph would relabel a later failed run with stale resource and portal data.
  state.deployedGraph = null;
  state.deployedGraphRepo = undefined;
  // Only a redeploy inside an existing repair loop is already owned by the
  // agent. Every other deploy — including the agent's first one, which opens no
  // loop — must stay eligible to hand its failure off; marking that one as
  // repairing made triggerDeployRepairHandoff bail out and silently dropped the
  // repair.
  state.deployRepairing = input.repairLoop;
  state.deployHandoffState = input.repairLoop ? "delivered" : "idle";
  // The delivery budget belongs to the loop, not to a single deploy: resetting
  // it on every redeploy would let an undeliverable handoff retry forever.
  state.deployHandoffAttempts =
    input.repairLoop ? state.deployHandoffAttempts || 0 : 0;
  // The informational failure notice has no repair loop to inherit a budget
  // from, so every new deploy attempt resets it unconditionally. Without this
  // reset a canvas panel — whose CanvasState is reused across deploys — would
  // keep a "delivered" (or exhausted "failed") notice for its whole life, and
  // every later run-unconfirmed failure would bail at the trigger's guard and
  // never reach chat.
  state.deployNoticeState = "idle";
  state.deployNoticeAttempts = 0;
  // Same lifetime as the delivery budget, and counted the way
  // resolveDeployRepairLoop projected it, so the number the agent is told
  // matches the one the next call is checked against. A deploy that opens a
  // new attempt starts a fresh loop with a full budget.
  state.deployRepairAttempts =
    input.repairLoop ? (state.deployRepairAttempts || 0) + 1 : 0;
  state.deployingBranch = input.branch;
  // Immutable identity for this attempt. A canvas panel is reused across
  // deploys, so the repair loop binds to this snapshot instead of the panel:
  // a stale repair cannot redeploy whatever the user started next. A redeploy
  // inside a loop keeps the id it was handed, so the agent can keep addressing
  // the same loop across retries instead of being told its attempt is inactive.
  state.deployAttempt = {
    id:
      (input.repairLoop && input.attemptId) ||
      `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    targetRepo: input.repo,
    environment: input.environment,
    branch: input.branch,
    provider: input.provider,
    appFile: input.appFile
  };
}

export function triggerDeployRepairHandoff(
  entry: { state: CanvasState } | undefined,
  instanceId = ""
): boolean {
  try {
    if (typeof deployRepairHandoff !== "function") return false;
    const state = entry?.state;
    if (!state || !deploymentHandoffEligible(state)) return false;
    const repo =
      state.deployingRepo || state.plannedRepo || state.contextRepo || "";
    const branch = state.deployingBranch || "";
    const error = state.deployError || "";
    const deployRunUrl = state.deployRunUrl || "";
    const attemptId = state.deployAttempt?.id || "";
    state.deployHandoffState = "pending";
    state.deployHandoffAttempts = (state.deployHandoffAttempts || 0) + 1;
    // A canvas panel is reused across deploys and these callbacks settle
    // asynchronously, so a user deploy started in the meantime would otherwise
    // be mutated by the previous attempt's handoff. Binding to the attempt that
    // opened this handoff keeps a stale settle from marking the new attempt as
    // delivered/owned, which would suppress its own handoff for good. Compare
    // both sides normalized so an attempt-less handoff still settles against an
    // attempt-less state - refusing to settle there would strand it as pending
    // and block every later trigger - while a new deploy's id still revokes it.
    const ownsAttempt = () => (state.deployAttempt?.id || "") === attemptId;
    const delivered = () => {
      if (!ownsAttempt()) return;
      state.deployHandoffState = "delivered";
      state.deployRepairing = true;
    };
    // A handoff that never reached the agent must not leave the loop marked as
    // owned; it becomes retryable until the attempt budget runs out.
    const failed = () => {
      if (!ownsAttempt()) return;
      state.deployRepairing = false;
      const exhausted =
        (state.deployHandoffAttempts || 0) >= DEPLOY_HANDOFF_MAX_ATTEMPTS;
      state.deployHandoffState = exhausted ? "failed" : "retryable";
      // Retry from the server too. /api/deploy-status also retries, but only
      // while the webview polls it, so a transient delivery failure would
      // otherwise strand the handoff as retryable with budget left over -
      // exactly the unmounted-panel case this trigger exists to cover.
      if (exhausted) return;
      const timer = setTimeout(() => {
        // The backoff is another window for a new deploy to start, and that
        // deploy drives its own handoff.
        if (!ownsAttempt()) return;
        triggerDeployRepairHandoff(entry, instanceId);
      }, DEPLOY_HANDOFF_RETRY_DELAY_MS);
      // Never hold the process open for a retry.
      timer.unref?.();
    };
    try {
      Promise.resolve(
        deployRepairHandoff({
          repo,
          branch,
          error,
          deployRunUrl,
          attemptId,
          instanceId
        })
      ).then(delivered, failed);
    } catch {
      failed();
      return false;
    }
    return true;
  } catch {
    /* never let a handoff failure break the response */
  }
  return false;
}

// What the webview needs to decide whether to keep polling after a failed deploy.
export function deployHandoffStatus(state: CanvasState): DeployHandoffSummary {
  const handoffState = state?.deployHandoffState || "idle";
  return {
    state: handoffState,
    attempts: state?.deployHandoffAttempts || 0,
    maxAttempts: DEPLOY_HANDOFF_MAX_ATTEMPTS,
    pending: handoffState === "pending" || handoffState === "retryable"
  };
}

// Relay a failed canvas deploy whose workflow run could not be confirmed
// (DEPLOY_RUN_UNCONFIRMED_KIND) to the agent as an informational report.
//
// Deliberately parallel to triggerDeployRepairHandoff but kept separate:
//   * it fires ONLY for the run-unconfirmed kind — the one the repair path
//     refuses, so a failure is handled by exactly one of the two triggers;
//   * it never sets deployRepairing and never opens a repair loop, because a run
//     may still be in flight and an automatic redeploy could race it;
//   * it tracks delivery on its own deployNotice* fields so it can never be
//     confused with, or suppress, a repair handoff.
// Branch-not-pushed is intentionally NOT relayed here: the canvas already shows a
// dedicated, actionable "push the branch" panel for it, so a chat report would be
// redundant noise.
export function triggerDeployFailureNotice(
  entry: { state: CanvasState } | undefined,
  instanceId = ""
): boolean {
  try {
    if (typeof deployFailureNotice !== "function") return false;
    const state = entry?.state;
    if (!state || !deploymentNoticeEligible(state)) return false;
    const repo =
      state.deployingRepo || state.plannedRepo || state.contextRepo || "";
    const branch = state.deployingBranch || "";
    const error = state.deployError || "";
    const deployRunUrl = state.deployRunUrl || "";
    // Bind delivery to the attempt that opened this notice: a canvas panel is
    // reused across deploys and these callbacks settle asynchronously, so a new
    // deploy started in the meantime must revoke a stale settle rather than have
    // it mark the wrong attempt reported. Compare both sides normalized so an
    // attempt-less notice still settles against attempt-less state.
    const attemptId = state.deployAttempt?.id || "";
    state.deployNoticeState = "pending";
    state.deployNoticeAttempts = (state.deployNoticeAttempts || 0) + 1;
    const ownsAttempt = () => (state.deployAttempt?.id || "") === attemptId;
    const delivered = () => {
      if (!ownsAttempt()) return;
      state.deployNoticeState = "delivered";
    };
    const failed = () => {
      if (!ownsAttempt()) return;
      const exhausted =
        (state.deployNoticeAttempts || 0) >= DEPLOY_HANDOFF_MAX_ATTEMPTS;
      state.deployNoticeState = exhausted ? "failed" : "retryable";
      if (exhausted) return;
      const timer = setTimeout(() => {
        if (!ownsAttempt()) return;
        triggerDeployFailureNotice(entry, instanceId);
      }, DEPLOY_HANDOFF_RETRY_DELAY_MS);
      timer.unref?.();
    };
    try {
      Promise.resolve(
        deployFailureNotice({
          repo,
          branch,
          error,
          deployRunUrl,
          instanceId
        })
      ).then(delivered, failed);
    } catch {
      failed();
      return false;
    }
    return true;
  } catch {
    /* never let a notice failure break the response */
  }
  return false;
}

// The workflow that actually runs `rad` deploy commands. The deployments list
// only surfaces deployment records produced by this workflow — records created
// by other environment-bound workflows (verify-credentials, delete-application)
// are not real application deployments and are filtered out.
const DEPLOY_WORKFLOW_FILE = "run-rad-commands.yml";
const DELETE_WORKFLOW_FILE = "delete-application.yml";

export { DEPLOY_RAD_COMMANDS_STEP } from "@radius-project/core";

// ── POST /api/deploy composition root ────────────────────────────────────────
// One complete dependency object per deploy service, each narrowed to the seams
// that service actually uses. Every factory validates its own list at
// construction, so a missing seam fails while this module initialises rather
// than mid-deploy. Placed here because the workflow file names, the listing
// cache and the instance container above are all `const` and would otherwise be
// in the temporal dead zone at the family's composition site.

// The deploy's own gh runner: 30s timeout, resolves (never rejects) on a
// non-zero exit so the dispatch path can read stderr and choose its message.
function runGhForDeploy(
  args: string[],
  options: { env?: NodeJS.ProcessEnv } = {}
): Promise<CommandResult> {
  return new Promise((resolve) => {
    cliExec(
      "gh",
      args,
      { timeout: 30000, ...(options.env ? { env: options.env } : {}) },
      (err, stdout, stderr) => {
        resolve(toGhCommandResult(err, stdout, stderr));
      }
    );
  });
}

// Delete the GitHub Environment. Idempotent: a 404 (already gone) is reported as
// `not_found`, not a failure, so a re-run after a partial deletion converges.
// The classification and cache-invalidation logic is the shared cleanup
// primitive in `server/services/github-environment.ts`; this wrapper only binds
// the server's `gh` runner and environment-list cache to it. Create-Environment
// rollback binds the same primitive to its own ports.
async function deleteGitHubEnvironmentIdempotent(
  repo: string,
  environment: string
): Promise<GitHubEnvDeletionOutcome> {
  return deleteGitHubEnvironmentPrimitive(repo, environment, {
    runGh: (args) => runGhForDeploy(args),
    invalidateEnvListCache: (target) => {
      envListCache.invalidate(target);
    }
  });
}

export {
  ENVIRONMENT_PAGE_SIZE,
  environmentsApiPath,
  environmentNameFromApiPath
};

// How many of an environment's newest deployment records to resolve
// concurrently before falling back to a serial walk. The relevant deploy/delete
// record is almost always in the newest handful.
const DEPLOY_MAX_PARALLEL_RECORDS = 10;

// Resolve the CURRENT application deployment for a single environment, or null
// when no application is deployed (no deploy/delete record, or the latest delete
// succeeded). Scoped to the environment's OWN deployment history (the GitHub
// `environment=` filter) so a busy environment can never crowd another's latest
// record out of a shared, repo-wide page. Rejects on any GitHub error so callers
// fail closed rather than mistaking an outage for "nothing deployed".
//
// The legacy appName argument is not identity evidence. Each row resolves its
// application from artifacts belonging to the deployment's own workflow run.
async function resolveEnvDeployment(
  repo: string,
  environment: string,
  appName: string,
  execute: typeof cliExec = cliExec
): Promise<DeploymentRow | null> {
  return deploymentLookupFor(execute).resolveEnvDeployment(
    repo,
    environment,
    appName
  );
}

function deploymentLookupFor(
  execute: Parameters<typeof createDeploymentRepository>[0]["execute"],
  redactDiagnostic = redactGhCredentials
) {
  const repository = createDeploymentRepository({ execute, redactDiagnostic });
  return createDeploymentLookup({
    repository,
    readApplicationIdentity: createDeploymentIdentityReader({
      ...createDeploymentObservationBindings({
        execute,
        redactDiagnostic
      }),
      redactDiagnostic
    }),
    ghOrThrow: (args) => repository.ghOrThrow(args, 12000),
    deployWorkflowFile: DEPLOY_WORKFLOW_FILE,
    deleteWorkflowFile: DELETE_WORKFLOW_FILE,
    maxParallelRecords: DEPLOY_MAX_PARALLEL_RECORDS
  });
}

/**
 * Best-effort delete of the legacy `.github/workflows/radius-deploy.yml` from a
 * target repo. No-op when the file is absent. Self-contained (uses cliExec) so
 * it can be called from any request handler regardless of its local gh runner.
 */

function accessForSelection(
  entry: { state: CanvasState },
  repo: string,
  branch: string
) {
  const state = entry?.state || {};
  const selectedBranch = branch || defaultBranchForState(state);
  const useWorkspace = isWorkspaceSelection(state, repo, selectedBranch);
  return {
    branch: selectedBranch,
    github:
      useWorkspace ?
        createWorkspaceGitHub(state, repo, selectedBranch)
      : github,
    useWorkspace
  };
}

// Unlike repoMatches() in workspace.ts, this helper always receives a
// non-empty repo string and performs strict equality only (no falsy-arg
// shortcut), so the workspace.ts version is not reused here.
function repoMatchesWorkspace(state: CanvasState, repo: string): boolean {
  const workspaceRepo = state?.workspaceRepo || "";
  return !!workspaceRepo && repo === workspaceRepo;
}

// Resolves the app.bicep for a selection and reports where it came from.
// `fromWorkspace` is true only when the local session workspace actually
// supplied the content (not when we fell back to the remote repo), and
// `bicepPath` is the repo-relative path of the local file so callers can save
// sibling artifacts next to the exact app.bicep that was graphed.
// Takes only the state-bearing shape of an instance entry, not the whole
// `CanvasServerEntry`, so the migrated `graphs-planning` write routes can inject
// it against their own narrow entry type without a cast.
// Every path on a branch, resolved through the same workspace-or-remote access
// rule as the Bicep selection so the answer describes the tree the graph would
// actually be built from. Resolves empty when the tree cannot be read, which
// callers must treat as "unknown" rather than "empty repository".
async function listBranchPaths(
  entry: CanvasServerEntry,
  repo: string,
  branch: string
): Promise<string[]> {
  const access = accessForSelection(entry, repo, branch);
  return await access.github.treePaths(repo, access.branch);
}

// Reject browser-labeled cross-site mutations while allowing non-browser clients.
export function isCrossSiteMutation(
  method: string | undefined,
  secFetchSite: string | string[] | undefined | null
): boolean {
  const m = String(method || "").toUpperCase();
  if (m === "GET" || m === "HEAD") return false;
  const site = String(
    Array.isArray(secFetchSite) ? secFetchSite[0] : secFetchSite || ""
  )
    .trim()
    .toLowerCase();
  if (!site) return false; // non-browser client (no header) — allow.
  return site !== "same-origin" && site !== "none";
}

export type EnvironmentDeletionCoordinatorPorts = Omit<
  EnvironmentDeletionPorts,
  "reportStatePackageDeletionFailure"
>;

function productionEnvironmentDeletionPorts(
  includeAws: boolean,
  awsEnvironmentAccess: AwsEnvironmentAccess<EnvironmentOperationRecord>
): EnvironmentDeletionCoordinatorPorts {
  return {
    deleteRadiusEnvironment: createRadiusEnvironmentWorkflowDeletion({
      workflowFiles: deleteEnvironmentWorkflowFiles(includeAws),
      ensureWorkflowsCurrent: ensureWorkflowsCurrent.bind(
        undefined,
        includeAws
      ),
      generateDeleteWorkflow: workflowTemplates(includeAws).delete,
      getDefaultBranch,
      fetchFileFromRepo,
      runGh: runGhForDeploy,
      processEnv: process.env,
      findWorkflowRun,
      getRunDetail,
      listWorkflowArtifacts,
      downloadWorkflowArtifact,
      sleep: sleepMs,
      now: Date.now,
      random: Math.random,
      errorMessage
    }),
    runAz: (args) => runCliCommand("az", args),
    readAzureIdentity: async (clientId) => {
      const tenant = await runCliCommand("az", [
        "account",
        "show",
        "--query",
        "tenantId",
        "-o",
        "tsv"
      ]);
      if (tenant.code !== 0 || !tenant.stdout.trim()) {
        throw new Error(
          tenant.stderr || "Could not resolve the active Entra tenant."
        );
      }
      const application = await runCliCommand("az", [
        "ad",
        "app",
        "show",
        "--id",
        clientId,
        "--query",
        "id",
        "-o",
        "tsv"
      ]);
      if (application.code !== 0 || !application.stdout.trim()) {
        throw new Error(
          application.stderr ||
            "Could not resolve the App Registration object id."
        );
      }
      return {
        tenantId: tenant.stdout.trim(),
        applicationObjectId: application.stdout.trim()
      };
    },
    readRepositoryId: async (repo) => {
      const response = await runGitHubJsonRequest(`/repos/${repo}`);
      const id = response.json?.id;
      if (!response.ok || typeof id !== "number") {
        throw new Error(
          response.stderr || `HTTP ${response.status ?? "unknown"}`
        );
      }
      return id;
    },
    removeAwsEnvironmentAccess: awsEnvironmentAccess.remove,
    removeAwsDeployIdentityLock: (lock) =>
      removeAwsDeployIdentityLock(lock, runAwsCli),
    deleteGitHubEnvironment: (input) =>
      deleteGitHubEnvironmentIdempotent(input.repo, input.environment),
    deleteStatePackage: createStatePackageDeletion({
      stateRegistryForEnvironment,
      getCredentials: getGhPackageCredentials,
      deletePackage: deleteGHCRStatePackage,
      ghCommandPresentation: GH_COMMAND_PRESENTATION
    }),
    withCredentialProvenanceLock,
    readCredentialProvenance: (clientId) =>
      listCredentialProvenanceForClient(clientId),
    removeCredentialProvenance: (clientId, credentialId) =>
      removeCredentialProvenance(clientId, credentialId),
    clearEnvironmentCredentialProvenance: (repoId, environment) =>
      clearEnvironmentCredentialProvenance(repoId, environment),
    persist: () => operations.persist(),
    errorMessage,
    log: (message) => console.error(message)
  };
}

export function createInstanceRequestCoordinator(
  instanceId: string,
  resolveBaseUrl: () => string,
  environmentDeletionPorts: EnvironmentDeletionCoordinatorPorts,
  dependencies: {
    awsEnabled: boolean;
    executionOwner: EnvironmentExecutionOwner;
    createExecution: ProductionEnvironmentBinding["createExecution"];
    operationControl: OperationControlService;
    servers: ReadonlyMap<string, CanvasServerEntry>;
    guardedAzureDelete?: ReturnType<typeof createGuardedAzureDeleteCanvas>;
    reserveLegacyAzureDelete?: Parameters<
      typeof runWithLegacyAzureEnvironmentClaim
    >[2];
  }
) {
  const { awsEnabled } = dependencies;
  if (typeof awsEnabled !== "boolean")
    throw new Error("Missing request coordinator dependency: awsEnabled");
  if (typeof dependencies.operationControl !== "function") {
    throw new Error("Missing request coordinator dependency: operationControl");
  }
  const attachment = dependencies.executionOwner.attach(instanceId);
  const deletionAttachment =
    dependencies.executionOwner.attachDeletion(instanceId);
  const freshLegacyDeletes = new Set<string>();
  const scope: typeof attachment = {
    ...attachment,
    schedule(operationId, task) {
      const owner =
        operations.get(operationId)?.kind === "delete" ?
          deletionAttachment
        : attachment;
      owner.schedule(operationId, task);
    }
  };
  const execution = dependencies.createExecution({
    scope,
    presentation: { instanceId },
    control: dependencies.operationControl,
    projectVerification: ({ dispatchedAt, verifyRunId, verifyRunUrl }) => {
      const entry = dependencies.servers.get(instanceId);
      if (entry) {
        entry.state.deployDispatchedAt = dispatchedAt;
        entry.state.verifyRunId = verifyRunId;
        entry.state.verifyRunUrl = verifyRunUrl;
      }
    },
    runDeletion: async (operation) => {
      const ports: EnvironmentDeletionPorts = {
        ...environmentDeletionPorts,
        reportStatePackageDeletionFailure: async (input) => {
          const result = await invokeSessionPrompt(
            sessionPromptHandler,
            statePackageDeletionFailureMessage(input)
          );
          if (result.status >= 400) {
            throw new Error(
              result.error ||
                "Could not report the GHCR package deletion failure to Copilot chat."
            );
          }
        }
      };
      if (
        operation.provider !== "azure" ||
        !dependencies.reserveLegacyAzureDelete
      ) {
        await runEnvironmentDeletion(operation, ports);
        return;
      }
      if (!freshLegacyDeletes.delete(operation.operationId)) {
        throw new Error(
          "Ownership of the earlier legacy Azure deletion cannot be proven. Inspect the original action and resources; Radius will not replay it."
        );
      }
      await runWithLegacyAzureEnvironmentClaim(
        operation,
        ports,
        dependencies.reserveLegacyAzureDelete,
        (owned) => runEnvironmentDeletion(operation, owned)
      );
    }
  });
  const serverOwnedToken = randomUUID();
  const browserMutationNonce = randomUUID();

  function scheduleGuardedDelete(
    operationId: string,
    action: "start" | "retry" | "recover"
  ): boolean {
    const guarded = dependencies.guardedAzureDelete;
    if (
      !guarded ||
      !attachment.isCurrent() ||
      deletionAttachment.isShuttingDown() ||
      deletionAttachment.hasTask(operationId)
    )
      return false;
    deletionAttachment.schedule(operationId, {
      async run() {
        if (deletionAttachment.isShuttingDown()) return;
        const operation = operations.get(operationId);
        const result = await guarded.execute(action, operation);
        if (
          result.kind === "completed" &&
          operation &&
          operation.state !== "succeeded"
        ) {
          for (const stage of operation.stages)
            setStageState(operation, stage.id, "succeeded");
          operation.state = "running";
          operation.failure = null;
          finish(operation, "succeeded", { announce: action !== "recover" });
          await operations.persist();
        }
      },
      async failed(error) {
        console.error(
          "[radius] guarded Azure deletion could not be reconciled:",
          redactGhCredentials(errorMessage(error))
        );
      },
      settling: () => undefined,
      settled: () => undefined
    });
    return true;
  }

  function startRecoveredTasks(): void {
    for (const op of operations.all()) startRecoveredTask(op.operationId);
  }

  function startRecoveredTask(operationId: string): void {
    const op = operations.get(operationId);
    if (!op) return;
    const locator = guardedAzureDeleteLocator(op);
    if (locator.kind !== "legacy") {
      if (locator.kind === "guarded")
        scheduleGuardedDelete(operationId, "recover");
      return;
    }
    if (op.kind === "delete") {
      if (!attachment.isCurrent() || deletionAttachment.isShuttingDown())
        return;
      if (
        dependencies.executionOwner.deferAdmissionRecovery(
          operationId,
          startRecoveredTask
        )
      )
        return;
      if (!op.endedAt && !deletionAttachment.hasTask(op.operationId)) {
        execution.scheduleEnvironmentOperation(op);
      }
    } else {
      execution.recoverOperation(op);
    }
  }

  const handleUnmatchedRequest = async (
    req: IncomingMessage,
    res: ServerResponse<IncomingMessage>
  ): Promise<void> => {
    const url = new URL(req.url || "/", `http://localhost`);
    // Cross-site rejection and requested-page synchronisation now run in the
    // shared pre-routing step so typed routes cannot bypass them; the page
    // handler below still needs the raw value. Webview-activity marking also
    // moved to that seam, where it is gated on isServerOwned so server-owned
    // internal calls still do not count as user activity.
    const requestedPage = url.searchParams.get("page");

    // Default: serve the page HTML based on state
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    const entry = dependencies.servers.get(instanceId);
    let page = requestedPage || entry?.page || DEFAULT_CANVAS_PAGE;
    const state = entry?.state || {};
    // While a deployment is actively in progress, an IMPLICIT landing on the
    // environment / credentials page (a bare "/" load with no ?page=, e.g. a
    // panel re-open or a heartbeat reload that lost the query) is redirected
    // to the live deploying page so the user lands on the in-flight run. An
    // EXPLICIT navigation — a top-nav "Environments" click or any URL that
    // carries ?page= — is always honored, so the user can freely leave the
    // deploying view while a deploy is still being monitored.
    if (
      !requestedPage &&
      (page === "environment" || page === "credentials") &&
      state.deployStatus === "in_progress"
    ) {
      page = "deploying";
    }
    const renderer = isCanvasPage(page) ? PAGE_RENDERERS[page] : undefined;
    // Tell the Environments renderer which subtab to activate (Environments vs
    // Credentials) so a direct ?page=credentials load lands on that subtab.
    if (page === "credentials" || page === "environment") {
      state.activeSubtab =
        page === "credentials" ? "credentials" : "environments";
    }
    state.awsEnabled = awsEnabled;
    if (renderer) {
      res.writeHead(200);
      res.end(renderer(state));
    } else {
      res.writeHead(200);
      res.end(environmentPage(state));
    }
  };
  // Exposed so the composition root can gate webview-activity marking: the
  // scaffold marks activity for every request, but server-owned internal calls
  // must not count as user activity or the idle-respawn timer never fires.
  const isServerOwned = (req: IncomingMessage): boolean =>
    req.headers["x-radius-server-owned"] === serverOwnedToken;
  const validateBrowserMutation = (req: IncomingMessage): boolean => {
    return validateBrowserMutationRequest({
      request: req,
      baseUrl: resolveBaseUrl(),
      nonce: browserMutationNonce
    });
  };
  return {
    browserMutationNonce,
    handleUnmatchedRequest,
    startRecoveredTasks,
    isServerOwned,
    validateBrowserMutation,
    detach: attachment.detach,
    scheduleGuardedDelete,
    scheduleEnvironmentOperation(operation: { operationId: string }) {
      const saved = operations.get(operation.operationId);
      if (guardedAzureDeleteLocator(saved).kind !== "legacy")
        return scheduleGuardedDelete(operation.operationId, "start");
      const scheduled = execution.scheduleEnvironmentOperation(operation);
      if (scheduled && saved?.provider === "azure")
        freshLegacyDeletes.add(operation.operationId);
      return scheduled;
    },
    scheduleCommandTask: execution.scheduleCommandTask
  };
}

const PAGE_RENDERERS = {
  credentials: environmentPage,
  graph: graphPage,
  planned: plannedGraphPage,
  "graph-diff": graphDiffPage,
  deployed: deployedGraphPage,
  environment: environmentPage,
  deploying: deployingPage
};

function isCanvasPage(page: string): page is keyof typeof PAGE_RENDERERS {
  return Object.hasOwn(PAGE_RENDERERS, page);
}

async function preferredPortForInstance(instanceId: string): Promise<number> {
  // Namespace the deterministic port by the Copilot session. Every session is
  // told to open the canvas with the same instanceId ("radius-panel"), so
  // hashing instanceId alone makes all concurrent sessions resolve to one
  // global port. Only the first session to bind it wins; the rest fall back to
  // an ephemeral port (listen(0)) while their webviews keep pinging the shared
  // port — which is now owned by a different, independently-churning process.
  // From those webviews' perspective the server appears to flap down/up as the
  // owning process is reaped/respawned, and the client heartbeat reloads the
  // page on every recovery — the "page keeps reloading" symptom. Mixing the
  // session id into the hash gives each session its own stable port. It stays
  // stable across respawns within the same session, so the heartbeat's
  // reconnect-and-reload still restores a live page after a genuine restart.
  const sessionId = await resolveSessionId();
  const hash = createHash("sha256")
    .update(sessionId + "\u0000" + String(instanceId))
    .digest();
  // Map into a high, mostly-unprivileged range (20000–60000) to reduce the
  // chance of clashing with other listeners.
  return 20000 + (hash.readUInt32BE(0) % 40000);
}

export interface ProductionCanvasServerRuntimeOptions {
  executionOwner: EnvironmentExecutionOwner;
  environment: ProductionEnvironmentBinding;
  deploymentRuntime: DeploymentRuntime;
  accountContext: EnvironmentAccountContext;
  environmentDeletionPorts?: EnvironmentDeletionCoordinatorPorts;
  guardedAzureDelete?: GuardedAzureDeleteCanvasRuntime;
  reserveLegacyAzureDelete?: Parameters<
    typeof runWithLegacyAzureEnvironmentClaim
  >[2];
  applicationDeleteRecovery: Parameters<
    typeof createApplicationDeleteBinding
  >[0]["recovery"];
  reserveDeploymentMutation: Parameters<
    typeof createDeploymentAbandonmentService
  >[0]["reserveMutation"];
  cliExec?: typeof cliExec;
  buildGraphViaRad?: typeof buildGraphViaRad;
  // The developer-only AWS switch, read once by the composition root. Off, AWS
  // stays hidden: no AWS provider, no AWS environment create or delete, and no
  // AWS workflows committed to the repository.
  awsEnabled: boolean;
  serverDependencies?: Pick<
    CanvasServerDependencyOverrides,
    | "createHttpServer"
    | "createState"
    | "now"
    | "preferredPort"
    | "prepareIdentity"
  >;
}

export function createProductionCanvasServerRuntime(
  options: ProductionCanvasServerRuntimeOptions
) {
  const guardedAzureDelete =
    options.guardedAzureDelete &&
    createGuardedAzureDeleteCanvas(options.guardedAzureDelete);
  let authoringLifecycle:
    | Parameters<HostCallbackDependencies["setAuthoringLifecycle"]>[0]
    | undefined;
  function prepareGraphSelection(
    entry: SourceRefEntry,
    view: unknown,
    input: SourceRefContextInput
  ) {
    const previous = { ...entry.state.sourceRefSelectionEpochs };
    const context = prepareSourceRefResources(entry, view, input);
    if (
      previous[context.view] !==
      entry.state.sourceRefSelectionEpochs?.[context.view]
    )
      authoringLifecycle?.selectionChanged(entry.state);
    return context;
  }
  function observeServerWorkspaceModelingRun(
    state: CanvasState,
    repo: string,
    branches: string[]
  ) {
    return observeWorkspaceModelingRun(
      repo,
      branches,
      {
        repo: state.workspaceRepo ?? "",
        branch: state.workspaceBranch ?? "",
        path: state.workspacePath
      },
      modelingRunLastActivityAtMs,
      () => authoringLifecycle?.liveStage(state, repo, branches)
    );
  }
  const {
    executionOwner,
    environment,
    deploymentRuntime,
    accountContext,
    environmentDeletionPorts,
    serverDependencies,
    awsEnabled,
    cliExec: cliExecPort = cliExec,
    buildGraphViaRad: buildGraphPort = buildGraphViaRad
  } = options;
  if (!executionOwner)
    throw new Error("Missing canvas server dependency: executionOwner");
  if (typeof awsEnabled !== "boolean")
    throw new Error("Missing canvas server dependency: awsEnabled");
  if (!accountContext)
    throw new Error("Missing canvas server dependency: accountContext");
  if (!environment)
    throw new Error("Missing canvas server dependency: environment");
  if (!deploymentRuntime)
    throw new Error("Missing canvas server dependency: deploymentRuntime");
  if (!options.applicationDeleteRecovery)
    throw new Error(
      "Missing canvas server dependency: applicationDeleteRecovery"
    );
  if (typeof options.reserveDeploymentMutation !== "function")
    throw new Error(
      "Missing canvas server dependency: reserveDeploymentMutation"
    );
  const deploymentViews = createDeploymentViews(deploymentRuntime);
  const githubAccountCoordinator = accountContext.coordinator;
  const githubAccountReadiness = createGitHubAccountReadinessService(
    githubAccountCoordinator,
    {
      ownerKey: accountContext.ownerKey,
      ghCommandPresentation: GH_COMMAND_PRESENTATION
    }
  );
  const githubSelectionHandles = createGitHubSelectionHandleStore();
  const identityProfilesRoutes = createIdentityProfilesRoutes({
    runAws: (args) => runCliCommand("aws", args, 15000),
    listCredentialProfiles,
    saveCredentialProfile,
    deleteCredentialProfile,
    getGitHubIdentity,
    resetGhIdentityCache,
    prepareGitHubAccount: async ({ instanceId, repo, environment, login }) => {
      const generation = githubSelectionHandles.begin(instanceId);
      const readiness = await githubAccountReadiness.check({
        instanceId,
        repo,
        environment,
        login
      });
      if (!readiness.ready || !readiness.credentialSource) return { readiness };
      const selection = githubSelectionHandles.mint({
        instanceId,
        repo,
        environment,
        login: readiness.login,
        credentialSource: readiness.credentialSource,
        generation
      });
      if (!selection) return { readiness };
      return {
        readiness,
        selectionHandle: selection.handle,
        expiresAt: selection.expiresAt
      };
    },
    preflightRepoAdmin: (repo) =>
      preflightRepoAdmin(repo, undefined, GH_COMMAND_PRESENTATION),
    isValidRepoSlug,
    errorMessage
  });
  // Composition root for the migrated `liveness-source` family. The handlers
  // receive only the three seams they use; the open handler is read through a
  // getter so the SDK entry can still register it after construction.
  const livenessSourceRoutes = createLivenessSourceRoutes({
    getOpenSourceHandler: () => openSourceHandler,
    readInstanceState: (instanceId) =>
      canvasServer.instances.get(instanceId)?.state,
    getWorkspaceModelRevision: async (instanceId) => {
      const state = canvasServer.instances.get(instanceId)?.state;
      if (
        !state?.graphFromWorkspace ||
        !state.graphTargetRepo ||
        !state.graphBranch
      ) {
        return null;
      }
      const model = await resolveWorkspaceBicep(
        state,
        state.graphTargetRepo,
        state.graphBranch
      );
      // Model content only: the revision must not move when a staged-artifact
      // fingerprint changes, or every stage would look like a model edit.
      return model ? graphDefinitionHash(model.content, "") : null;
    },
    toSafeRepoRelPath
  });

  const {
    setupExecution,
    verificationStatus,
    verificationStatusDependencies,
    operationActionDependencies,
    setupStartDependencies,
    awsEnvironmentAccess
  } = environment;
  function resolvePanelRunner(instanceId: string, operationId: string) {
    const coordinator = instanceRequestCoordinators.get(instanceId);
    if (!coordinator) {
      console.error(
        `[radius operations] Missing request coordinator for instance ${instanceId}; cannot schedule operation ${operationId}.`
      );
      return null;
    }
    return coordinator;
  }
  environment.bindPanelScheduling(resolvePanelRunner);

  function scheduleEnvironmentOperationForInstance(
    instanceId: string | undefined,
    operation: { operationId: string }
  ): boolean {
    const coordinator =
      instanceId === undefined ? setupExecution : (
        resolvePanelRunner(instanceId, operation.operationId)
      );
    if (!coordinator) return false;
    return coordinator.scheduleEnvironmentOperation(operation);
  }

  // Composition root for the migrated `operations-status` family. Reads, creates,
  // and resumable actions each receive only the registry, mutation, persistence,
  // projection, and per-instance scheduling seams they invoke.
  const operationResume: OperationResumeService = async (
    input,
    readInput,
    publish
  ) => {
    if (
      guardedAzureDeleteLocator(operations.get(input.operationId)).kind !==
      "legacy"
    ) {
      const result = {
        status: 409,
        body: {
          error: "Guarded Azure deletion cannot use setup recovery controls."
        }
      };
      publish?.(result);
      return result;
    }
    if (input.instanceId === undefined && input.isCurrent && input.schedule) {
      return environment.resume(input, readInput, publish);
    }
    const original =
      input.instanceId === undefined ?
        undefined
      : instanceRequestCoordinators.get(input.instanceId);
    return environment.resume(
      {
        ...input,
        isCurrent: () =>
          original !== undefined &&
          input.instanceId !== undefined &&
          instanceRequestCoordinators.get(input.instanceId) === original &&
          (input.isCurrent?.() ?? true),
        schedule: (operation) => {
          if (!original) return false;
          original.scheduleEnvironmentOperation(operation);
          return true;
        }
      },
      readInput,
      publish
    );
  };

  const operationsStatusRoutes = createOperationsStatusRoutes(
    {
      latest: (repo) => operations.latest(repo),
      latestAny: () => operations.latestAny(),
      get: (operationId) => operations.get(operationId),
      toClientView: (record: any) => toClientView(record, { awsEnabled }),
      readGuardedDeleteStatus: guardedAzureDelete?.status,
      productVersion: resolveGeneratorVersion,
      now: () => Date.now()
    },
    {
      ...setupStartDependencies,
      claimSelectionHandle: (input) => githubSelectionHandles.claim(input)
    },
    operationActionDependencies,
    operationResume,
    environment.start
  );

  const operationControl: OperationControlService = async (input, publish) => {
    const operation = operations.get(input.operationId);
    const locator = guardedAzureDeleteLocator(operation);
    if (locator.kind !== "legacy") {
      const coordinator =
        input.instanceId && instanceRequestCoordinators.get(input.instanceId);
      const controlIsCurrent = () =>
        Boolean(
          coordinator &&
          input.instanceId &&
          instanceRequestCoordinators.get(input.instanceId) === coordinator &&
          (input.isCurrent?.() ?? true)
        );
      const status =
        (
          locator.kind === "guarded" &&
          guardedAzureDelete?.admission === "enabled" &&
          input.command === "retry" &&
          input.retryKind === "deletion" &&
          !input.abandon &&
          controlIsCurrent()
        ) ?
          await guardedAzureDelete.status(operation)
        : null;
      const scheduled =
        status &&
        "retry" in status &&
        status.retry &&
        controlIsCurrent() &&
        coordinator &&
        coordinator.scheduleGuardedDelete(input.operationId, "retry");
      const result =
        scheduled ?
          {
            status: 202,
            body: { operation: toClientView(operation, { awsEnabled }) }
          }
        : {
            status: 409,
            body: {
              code: "guarded-azure-deletion",
              error:
                "Inspect the exact guarded Azure deletion. Legacy operation controls cannot be used."
            }
          };
      publish?.(result);
      return result;
    }
    if (operation?.kind !== "delete")
      return environment.control(input, publish);
    if (operation.provider === "azure" && options.reserveLegacyAzureDelete) {
      const result = {
        status: 409,
        body: {
          code: "legacy-azure-deletion-unverified",
          error:
            "Inspect the exact legacy Azure deletion. Its effects cannot be proven safe to replay."
        }
      };
      publish?.(result);
      return result;
    }
    const original =
      input.instanceId === undefined ?
        undefined
      : instanceRequestCoordinators.get(input.instanceId);
    return environment.control(
      {
        ...input,
        isCurrent: () =>
          (input.instanceId === undefined ||
            (original !== undefined &&
              instanceRequestCoordinators.get(input.instanceId) ===
                original)) &&
          (input.isCurrent?.() ?? true)
      },
      publish
    );
  };
  const operationsControlRoutes =
    createOperationsControlRoutes(operationControl);

  // Composition root for the migrated `repositories` family. Three seams: the
  // subprocess runner, a reader for the live instance state the branch cache is
  // written to, and the workspace-repo predicate, which stays defined here and is
  // injected rather than copied.
  const repositoriesRoutes = createRepositoriesRoutes({
    cliExec: (command, args, options, callback) => {
      cliExecPort(command, args, options, callback);
    },
    readInstanceState: (instanceId) =>
      canvasServer.instances.get(instanceId)?.state,
    repoMatchesWorkspace
  });

  // Composition root for the migrated `deployments` family: the read routes, the
  // destructive POST /api/delete-deployment, GitHub-only
  // POST /api/abandon-deployment, and POST /api/deploy, whose multi-stage runtime
  // behavior lives in the deploy services composed below.
  //
  // The listing cache, its TTL and the deploy service are read through getters
  // because all three are declared later and would otherwise be in the
  // temporal dead zone when this runtime's route dependencies are built.
  const { inspectRepoApplication, resolveRepoAppName } =
    deploymentLookupFor(cliExecPort);
  const readDeleteLogin = async () =>
    (await getGitHubIdentity({ fresh: true })).displayLogin;
  const deploymentsRoutes = createDeploymentsRoutes({
    readDeleteLogin,
    bindDelete: createApplicationDeleteBinding({
      readDeleteLogin,
      createExecutor: (login) =>
        githubAccountCoordinator.createReadOnlyExecutor(login),
      isShuttingDown: () =>
        executionOwner.isShuttingDown() ||
        deploymentRuntime.owner.isShuttingDown(),
      onExecutionShutdown: (listener) => executionOwner.onShutdown(listener),
      resolveDeploymentWith: (execute, redact) =>
        deploymentLookupFor(execute, redact).resolveEnvDeployment,
      awsEnabled,
      now: Date.now,
      id: randomUUID,
      sleep: sleepMs,
      recovery: options.applicationDeleteRecovery
    }),
    isValidRepoSlug,
    readInstanceEntry: (instanceId) => {
      const entry = canvasServer.instances.get(instanceId);
      if (entry) deploymentViews.refresh(instanceId, entry.state);
      return entry;
    },
    triggerDeployRepairHandoff: () => false,
    triggerDeployFailureNotice: () => false,
    deployHandoffStatus,
    inspectRepoApplication,
    resolveEnvDeployment: (repo, environment, application) =>
      resolveEnvDeployment(repo, environment, application, cliExecPort),
    listEnvDeployment: (repo, environment, application) =>
      deploymentLookupFor(cliExecPort).listEnvDeployment(
        repo,
        environment,
        application
      ),
    ghOrThrow: (args) => ghOrThrow(args, 12000, cliExecPort),
    resetDeploymentViewState: (state, attemptId) => {
      deploymentViews.reset(state, attemptId);
    },
    get deployListCache() {
      return deployListCache;
    },
    get deployListTtlMs() {
      return DEPLOY_LIST_TTL_MS;
    },
    scheduleDeleteLeaseRelease: (release, delay) => {
      setTimeout(release, delay).unref();
    },
    activeDeploymentMutation: () => undefined,
    reserveDeploymentMutation: (state, reservation) =>
      deploymentViews.reserve(state, reservation),
    releaseDeploymentMutation: deploymentViews.release,
    captureDeletedDeployment: deploymentViews.captureDeletion,
    logError: console.error,
    localDeploymentBlocksMutation: () => false,
    readProcessEnv: () => process.env,
    awsTrustRepair: createAwsTrustRepairService({
      awsEnabled,
      reserveMutation: options.reserveDeploymentMutation,
      readInstanceState: (instanceId) =>
        canvasServer.instances.get(instanceId)?.state,
      cloudAuthDriftKind: DEPLOY_CLOUD_AUTH_DRIFT_KIND,
      readEnvironmentTarget: createEnvironmentTargetReader(runCommand),
      repair: (input) => awsEnvironmentAccess.repair(input),
      errorMessage
    }),
    // Declared as a getter for the same temporal-dead-zone reason as the cache
    // above: the deploy services are composed further down, after the workflow
    // file names and the instance container they narrow over exist.
    get deployRequest() {
      return deployRequestService;
    },
    get abandonment() {
      return deploymentAbandonmentService;
    }
  });

  const graphSources = createCanvasGraphSources(
    createGraphSourceBindings(graphSourceOptions(cliExecPort)),
    isWorkspaceSelection,
    currentWorkspaceBranch
  );
  const fetchBicepSelection = graphSources.select;
  const graphsPlanningStreamRoutes = createGraphsPlanningStreamRoutes({
    readInstanceEntry: (instanceId) => canvasServer.instances.get(instanceId),
    resolveBranchForRequest: (entry, repo, requestedBranch) =>
      resolveGraphBranchForRequest(
        entry.state,
        repo,
        requestedBranch,
        undefined,
        currentWorkspaceBranch
      ),
    commitBranchResolution: (entry, repo, resolution) =>
      commitWorkspaceBranchResolution(entry.state, repo, resolution),
    prepareSourceRef: (entry, context) =>
      prepareGraphSelection(entry, "graph", context),
    commitSourceRef: (entry, resources, context, expectedToken) =>
      setSourceRefResources(entry, "graph", resources, context, expectedToken),
    isCurrentSourceRef: (entry, expectedToken) =>
      isCurrentSourceRefToken(entry.state, "graph", expectedToken),
    triggerAppBicepHandoff: (entry, repo, branch, isCurrent) =>
      triggerAppBicepHandoff(entry, repo, branch, "graph", "graph", isCurrent),
    triggerGraphRepairHandoff: (entry, request) =>
      triggerGraphRepairHandoff(entry, request),
    clearGraphRepairAttempt: (entry) =>
      clearGraphRepairAttempt(entry.state, "graph"),
    fetchBicepSelection: (entry, repo, branch) =>
      fetchBicepSelection(entry, repo, branch),
    listBranchPaths: (entry, repo, branch) =>
      listBranchPaths(entry, repo, branch),
    workspaceGraphJsonPath: (state, bicepRepoPath) =>
      workspaceGraphJsonPath(state, bicepRepoPath),
    graphDefinitionHash,
    radArtifactsDirForSelection: graphSources.stage,
    buildGraphViaRad: buildGraphPort,
    canvasGraphResources,
    removeDirectory: (dir) => rmSync(dir, { recursive: true, force: true }),
    errorMessage,
    logError: (message) => console.error(message)
  });

  const graphPlanningWorkflows =
    createGraphPlanningWorkflows<CanvasServerEntry>({
      readInstanceEntry: (instanceId) => canvasServer.instances.get(instanceId),
      resolveBranchForRequest: (
        entry,
        repo,
        requestedBranch,
        followWorkspaceBranch
      ) =>
        resolveGraphBranchForRequest(
          entry.state,
          repo,
          requestedBranch,
          followWorkspaceBranch,
          currentWorkspaceBranch
        ),
      commitBranchResolution: (entry, repo, resolution) =>
        commitWorkspaceBranchResolution(entry.state, repo, resolution),
      pipeline: createGraphPipeline<CanvasServerEntry>({
        fetchBicepSelection: (entry, repo, branch) =>
          fetchBicepSelection(entry, repo, branch),
        resolveRadArtifactsDir: graphSources.stage,
        buildGraphViaRad: buildGraphPort,
        canvasGraphResources,
        workspaceGraphJsonPath,
        graphDefinitionHash,
        removeDirectory: (dir) => {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
      triggerAppBicepHandoff,
      triggerGraphRepairHandoff: (entry, request) =>
        triggerGraphRepairHandoff(entry, request),
      clearGraphRepairAttempt: (entry, view) => {
        clearGraphRepairAttempt(entry.state, view);
        if (view === "diff") delete entry.state.diffModelingFailed;
      },
      listBranchPaths: (entry, repo, branch) =>
        listBranchPaths(entry, repo, branch),
      prepareSourceRefResources: (entry, view, sourceRefInput) =>
        prepareGraphSelection(entry, view, sourceRefInput),
      setSourceRefResources: (entry, view, resources, sourceRefInput, token) =>
        setSourceRefResources(entry, view, resources, sourceRefInput, token),
      isCurrentSourceRefToken,
      canReuseModeledGraph,
      addGraphProgress,
      beginPlannedGraphRequest,
      isCurrentPlannedGraphRequest,
      fetchRecipePack: (provider) => fetchRecipePack(github, provider),
      resolveRecipeOutputs: (resources, recipes, provider) =>
        resolveRecipeOutputs(github, resources, recipes, provider),
      computeGraphDiff: (baseResources, headResources) =>
        computeGraphDiff(baseResources, headResources),
      observeModelingRun: observeServerWorkspaceModelingRun,
      isAuthoringCancelled: (input) =>
        authoringLifecycle?.isCancelled(input) ?? Promise.resolve(false),
      readBranchSourceRevision: (entry, repo, branch) =>
        readSelectedSourceRevision(entry.state, repo, branch, {
          isWorkspaceSelection,
          workspaceSourceRevision,
          branchHeadCommit: getBranchHeadSha
        }),
      record,
      optionalString,
      errorMessage,
      logError: (message) => console.error(message),
      now: () => Date.now()
    });

  // Composition root for the read-only half of the `graphs-planning` family. The
  // Deployed route reads status through the cached artifact reader, but obtains its
  // fixed topology through the same modeled-graph workflow and cache as the Graph
  // route. It never parses Bicep or invokes rad through a second path.
  const graphsPlanningRoutes = createGraphsPlanningRoutes({
    readInstanceEntry: (instanceId) => canvasServer.instances.get(instanceId),
    createDeployStatusReader: (options, instanceId) => {
      const scope = canvasServer.instances.get(instanceId)?.observation;
      if (!scope)
        throw new Error("Workflow observation instance is unavailable.");
      return scope.reader(options);
    },
    loadModeledGraph: async (instanceId, repo, branch) => {
      const outcome = await graphPlanningWorkflows.loadGraph({
        instanceId,
        body: JSON.stringify({ repo, branch, refresh: true })
      });
      const workflowError = optionalString(outcome.payload.error);
      return {
        status: outcome.status,
        retry: outcome.payload.needsAppBicep === true,
        error:
          workflowError ||
          (outcome.status >= 400 ?
            `Modeled graph load failed with status ${outcome.status}.`
          : undefined)
      };
    },
    buildDeployStatusMap,
    buildDeployMessageMap,
    deployStatusKeys,
    mergeDeployedGraphDisplayMetadata,
    mergeDeployedGraphMetadata,
    projectDeployedGraph: (modeled, statusByKey) =>
      projectDeployedGraph(modeled as any[], statusByKey),
    canvasGraphResources,
    applyDeployMessages,
    settleDeployStatuses,
    errorMessage,
    repoMatchesWorkspace,
    observeModelingRun: observeServerWorkspaceModelingRun,
    now: () => Date.now()
  });

  // The route layer sees exactly one seam: the workflow service above. Parsing
  // and serialization are all it owns.
  const graphsPlanningWritesRoutes = createGraphsPlanningWritesRoutes({
    workflows: graphPlanningWorkflows
  });

  // Every seam is a narrow named function: the two subprocess
  // runners (`cliExec`, `runCommand`), the repo-file fetch and bicep param parse
  // for `app-params`, the app-name and active-deployment resolvers plus the
  // error logger for `delete-environment`, three narrow accessors over the
  // module-level `envListCache` (so this module owns no cache), the workflow-sync
  // kickoff and clock for `list-environments`, and the operation-registry,
  // run-inspection, and finisher helpers for `verify-status`. `repoMatchesWorkspace`,
  // `errorMessage`, `VERIFY_WORKFLOW_FILE`, and `STAGE_VERIFY` stay defined here
  // and are injected rather than moved, so the route module spawns nothing and
  // reads no module-level mutable state.
  const environmentsDependencies: EnvironmentsDependencies = {
    awsEnabled,
    ...verificationStatusDependencies,
    repoMatchesWorkspace,
    readInstanceEntry: (instanceId) => canvasServer.instances.get(instanceId),
    runCommand: (command, args, options) => runCommand(command, args, options),
    fetchFileFromRepo: (repo, path, branch) =>
      fetchFileFromRepo(repo, path, branch),
    appParams,
    resolveRepoAppName: (repo, branch) => resolveRepoAppName(repo, branch),
    resolveEnvDeployment: (repo, environment, appName) =>
      resolveEnvDeployment(repo, environment, appName, cliExecPort),
    logError: (message) => console.error(message),
    discoverEnvironmentTarget: createEnvironmentTargetReader(
      (command, args, options) =>
        runCommand(command, args, options, cliExecPort)
    ),
    guardedAzureDeleteAdmission: guardedAzureDelete?.admission,
    unverifiedLegacyAzureDelete:
      options.reserveLegacyAzureDelete ?
        (repo, environment, repoId) =>
          operations
            .all()
            .find((op: unknown) =>
              isUnverifiedLegacyAzureDeleteForTarget(
                op,
                repo,
                environment,
                repoId
              )
            )
      : undefined,
    activeDeleteOperation: (repo, environment) => {
      return matchDeleteOperationEnvironment(
        operations.running(repo),
        environment
      );
    },
    createOperation,
    buildDeleteStages: (options) => buildDeleteStages(options),
    startOperation: (op) => operations.start(op),
    toClientView: (record: any) => toClientView(record, { awsEnabled }),
    scheduleEnvironmentOperation: scheduleEnvironmentOperationForInstance,
    cliExec: (command, args, options, callback) => {
      cliExecPort(command, args, options, callback);
    },
    activeDeleteEnvironment: (repo) => {
      const op = operations.latest(repo);
      if (
        op &&
        op.kind === OPERATION_KIND_DELETE &&
        !isTerminalState(op.state) &&
        typeof op.environment === "string"
      ) {
        return op.environment;
      }
      return "";
    },
    envListCacheGet: (repo) => envListCache.get(repo),
    envListCacheSet: (repo, entry) => {
      envListCache.set(repo, entry);
    },
    envListCacheDelete: (repo) => {
      envListCache.invalidate(repo);
    },
    envListCacheGeneration: (repo) => envListCache.generation(repo),
    envListTtlMs: ENV_LIST_TTL_MS,
    kickoffWorkflowSync: kickoffWorkflowSync.bind(undefined, awsEnabled),
    now: () => Date.now(),
    findWorkflowRun: (
      repo,
      workflowFile,
      sinceMs,
      knownId,
      executor,
      afterRunId
    ) =>
      findWorkflowRun(
        repo,
        workflowFile,
        sinceMs,
        knownId,
        executor,
        afterRunId
      ),
    settleVerificationDispatchRecovery: (operation, runId) => {
      const op = operation as any;
      const verification = op?.verification;
      if (!verification) return;
      const target = `${op.repo}:${verification.workflow}:${verification.ref}:${verification.environment}`;
      const mutation = providerMutationRecord(
        op,
        "github_workflow.dispatch",
        target
      );
      if (mutation) {
        settleProviderMutation(
          op,
          mutation.mutationId,
          "confirmed",
          `Adopted verification run ${runId} after the saved pre-dispatch baseline.`
        );
      }
    },
    verifyWorkflowFile: VERIFY_WORKFLOW_FILE
  };
  const environmentsRoutes = createEnvironmentsRoutes(environmentsDependencies);

  // Built once per runtime so validation fails before opening any server.
  const serverRoutes = createServerRouteTable({
    ...livenessSourceRoutes,
    ...operationsStatusRoutes,
    ...operationsControlRoutes,
    ...repositoriesRoutes,
    ...deploymentsRoutes,
    ...azureDiscoveryRoutes,
    ...awsDiscoveryRoutes,
    ...identityProfilesRoutes,
    ...identityAuthRoutes,
    ...remediationRoutes,
    ...graphsPlanningRoutes,
    ...graphsPlanningStreamRoutes,
    ...graphsPlanningWritesRoutes,
    ...environmentsRoutes
  });

  // Panels project shared setup; deletion retains its server-ready runner.
  const instanceRequestCoordinators = new Map<
    string,
    ReturnType<typeof createInstanceRequestCoordinator> & {
      start(baseUrl: string): void;
    }
  >();

  const canvasServer = createCanvasServer(
    createProductionCanvasServerDependencies(
      {
        createRequestHandler: ({ instanceId, instances, markActivity }) => {
          let baseUrl = "";
          const coordinator: ReturnType<
            typeof createInstanceRequestCoordinator
          > = createInstanceRequestCoordinator(
            instanceId,
            () => baseUrl,
            environmentDeletionPorts ??
              productionEnvironmentDeletionPorts(
                awsEnabled,
                awsEnvironmentAccess
              ),
            {
              awsEnabled,
              executionOwner,
              createExecution: environment.createExecution,
              operationControl: (input, publish) =>
                operationControl({ ...input, instanceId: undefined }, publish),
              guardedAzureDelete,
              reserveLegacyAzureDelete: options.reserveLegacyAzureDelete,
              servers: instances
            }
          );
          instanceRequestCoordinators.set(instanceId, {
            ...coordinator,
            start: (url) => {
              baseUrl = url;
              coordinator.startRecoveredTasks();
            }
          });
          return createScaffoldRequestHandler({
            instanceId,
            instances,
            routes: serverRoutes,
            handleUnmatchedRequest: coordinator.handleUnmatchedRequest,
            // Server-owned internal calls must not refresh the webview activity
            // clock, or the idle-respawn timer never fires.
            markActivity: (request) => {
              if (!coordinator.isServerOwned(request)) markActivity();
            },
            validateBrowserMutation: (context) =>
              coordinator.validateBrowserMutation(context.request),
            preRoute: preRouteCanvasRequest
          });
        },
        onStarted: (instanceId, entry) => {
          entry.observation = createWorkflowObservationScope(
            createDeployStatusReader
          );
          executionOwner.markEnvironmentInstanceStarted(instanceId);
          entry.state.ghCommandPresentation = GH_COMMAND_PRESENTATION;
          const coordinator = instanceRequestCoordinators.get(instanceId);
          if (coordinator) {
            entry.state.browserMutationNonce = coordinator.browserMutationNonce;
            coordinator.start(entry.baseUrl);
          }
        },
        onStopped: (instanceId, entry) => {
          deploymentViews.detach(instanceId, entry.state);
          instanceRequestCoordinators.get(instanceId)?.detach();
          instanceRequestCoordinators.delete(instanceId);
        },
        defaultPage: DEFAULT_CANVAS_PAGE,
        preferredPort: preferredPortForInstance
      },
      serverDependencies
    )
  );

  const readDeployModelForSelection = createDeployModelSource({
    readWorkspace: async (state, repo, branch, path) =>
      accessForSelection({ state }, repo, branch).useWorkspace ?
        readWorkspaceFile(state.workspacePath, path)
      : null,
    readRepository: createDeploymentRepository({
      execute: cliExecPort,
      redactDiagnostic: redactGhCredentials
    }).readFileResult,
    redactDiagnostic: redactGhCredentials
  });
  const deployRequestService = createDeployRequestService({
    runtime: deploymentRuntime,
    plannedGraph: createPlannedGraphRecoveryService({
      prepareSourceRefResources: prepareGraphSelection,
      setSourceRefResources,
      readModelForSelection: graphSources.readForRecovery,
      radArtifactsDirForSelection: graphSources.stage,
      buildGraphViaRad: buildGraphPort,
      fetchRecipePack: (provider) => fetchRecipePack(github, provider),
      resolveRecipeOutputs: (parsed, recipes, provider) =>
        resolveRecipeOutputs(github, parsed, recipes, provider),
      canvasGraphResources,
      removeDirectory: (dir) => rmSync(dir, { recursive: true, force: true }),
      errorMessage
    }),
    readModelForSelection: readDeployModelForSelection,
    readInstanceEntry: (instanceId) => {
      const entry = canvasServer.instances.get(instanceId);
      if (entry) deploymentViews.refresh(instanceId, entry.state);
      return entry;
    },
    attach: deploymentViews.attach,
    readDeploymentDefaults: deploymentViews.defaults,
    reportError: (error) =>
      console.error(redactGhCredentials(errorMessage(error))),
    errorMessage
  });

  const abandonment = createDeploymentAbandonmentService({
    reserveMutation: options.reserveDeploymentMutation,
    ghCommandPresentation: GH_COMMAND_PRESENTATION,
    isValidRepoSlug,
    readInstanceState: (instanceId) =>
      canvasServer.instances.get(instanceId)?.state,
    activeDeploymentMutation: () => undefined,
    localDeploymentBlocksMutation: () => false,
    reserveDeploymentMutation: (state, reservation) =>
      deploymentViews.reserve(state, reservation),
    releaseDeploymentMutation: deploymentViews.release,
    deploymentStatusBlocksMutation,
    resolveEnvDeployment: (repo, environment, application) =>
      resolveEnvDeployment(repo, environment, application, cliExecPort),
    ghOrThrow: (args) => ghOrThrow(args, 12000, cliExecPort),
    invalidateDeployListCache: (repo) => {
      deployListCache.invalidate(repo);
    }
  });
  const deploymentAbandonmentService = createDeploymentAbandonmentViewService({
    service: abandonment,
    owner: deploymentRuntime.owner,
    retire: deploymentViews.retire
  });

  function getLastWebviewActivityAt(): number {
    return canvasServer.getLastActivityAt();
  }

  // Global pre-routing shared by typed routes and unmatched page requests. Reject
  // cross-site mutations before any routing or body parse, then synchronise the
  // requested page onto the instance entry.
  function preRouteCanvasRequest(context: CanvasRequestContext): boolean {
    const { request } = context;
    if (
      isCrossSiteMutation(request.method, request.headers["sec-fetch-site"])
    ) {
      context.json(403, {
        error: "Cross-site request rejected.",
        code: "cross-site-forbidden"
      });
      return true;
    }
    syncRequestedPage(
      canvasServer.instances.get(context.instanceId),
      context.url.searchParams.get("page")
    );
    return false;
  }

  async function getOrCreateServer(
    instanceId: string,
    page?: string
  ): Promise<CanvasServerEntry> {
    return await canvasServer.getOrCreate(instanceId, page);
  }

  async function stopServer(instanceId: string, force = false): Promise<void> {
    await canvasServer.stop(instanceId, force);
  }

  return {
    servers: canvasServer.instances,
    prepareGraphSelection,
    setAuthoringLifecycle: (
      lifecycle: NonNullable<typeof authoringLifecycle>
    ) => {
      authoringLifecycle = lifecycle;
    },
    deploymentRuntime,
    detachDeploymentView: deploymentViews.detach,
    setupExecution,
    verificationStatus,
    operationControl,
    operationResume,
    getOrCreateServer,
    stopServer,
    getLastWebviewActivityAt,
    hasActiveEnvironmentTasks: executionOwner.hasActiveEnvironmentTasks,
    markEnvironmentInstanceShuttingDown:
      executionOwner.markEnvironmentInstanceShuttingDown,
    onEnvironmentTasksSettled: executionOwner.onEnvironmentTasksSettled
  };
}

import {
  deploymentStatusBlocksMutation,
  deploymentGraphResources as canvasGraphResources
} from "@radius-project/core";
export { deploymentStatusBlocksMutation } from "@radius-project/core";
export { createProductionDeploymentRuntime } from "./runtime/production-deployment.js";

export function invalidateEnvironmentListCache(repo: string): void {
  envListCache.invalidate(repo);
}

export function invalidateDeployListCache(repo: string): void {
  deployListCache.invalidate(repo);
}

export type { EnvironmentOperationRunner };
