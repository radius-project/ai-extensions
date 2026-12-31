import type { DeploymentErrorKind as DeployErrorKind } from "@radius-project/core";

export interface CanvasGraphConnection {
  [key: string]: unknown;
  id?: string;
  name?: string;
  direction?: string;
  diffStatus?: string;
}

export interface CanvasGraphResource {
  [key: string]: unknown;
  id?: string;
  name?: string;
  type?: string;
  connections?: CanvasGraphConnection[];
  diffStatus?: string;
  codeReference?: string;
  outputResources?: CanvasGraphResource[];
  deployStatus?: "pending" | "in_progress" | "success" | "failed";
  deployMessage?: string;
  portalUrl?: string;
}

export type GraphView = "graph" | "planned" | "diff";

export interface SourceRefContext {
  [key: string]: unknown;
  repo?: string;
  branch?: string;
  baseBranch?: string;
  headBranch?: string;
  view: GraphView;
  token: string;
}

export interface PendingSourceRef {
  contextToken: string;
  id: string;
  codeReference: string;
}

export interface CanvasDeployParams {
  targetRepo?: string;
  environment?: string;
  provider?: string;
  branch?: string;
  appFile?: string;
}

export interface CanvasDeployAttempt extends CanvasDeployParams {
  id: string;
}

export interface CanvasDeployResult {
  error?: string;
  message?: string;
  workflowUrl?: string;
  workflow?: string;
}

export type GraphBuildStage =
  | "checking_model"
  | "creating_model"
  | "building_graph"
  | "building_base_graph"
  | "building_head_graph"
  | "resolving_recipes"
  | "loading_deployment"
  | "comparing_graphs"
  | "rendering_graph";

export type GraphBuildEventState = "running" | "succeeded" | "failed";

export interface GraphBuildEvent {
  sequence: number;
  stage: GraphBuildStage;
  state: GraphBuildEventState;
  detail: string;
}

// Which graph view a build belongs to. The record is view-scoped so a returning
// page only adopts progress that describes the graph it is showing, and so the
// nav chip can link back to the page doing the work.
export type GraphProgressView = "graph" | "planned" | "diff";

export interface GraphProgressRecord {
  graphBuildEvents: GraphBuildEvent[];
  graphProgressGeneration: number;
  graphProgressStartedAtMs: number;
  graphProgressActive: boolean;
  graphProgressView: GraphProgressView;
  graphProgressKey: string;
  graphProgressSelectionEpoch?: string;
  graphProgressRepo?: string;
  graphProgressBranches?: string[];
  graphProgressOwner: number;
  graphProgressAwaitingModel: boolean;
  // Accounting for the app.bicep wait, owned by the graph workflow that answers
  // the request. `graphProgressLastActivityAtMs` stays absent until a modeling
  // run is actually observed, because "never seen" and "seen a while ago" fail
  // the wait with different explanations.
  graphProgressWaitStartedAtMs?: number;
  graphProgressLastActivityAtMs?: number;
  // A terminal wait verdict retained for this exact graphProgressKey. The
  // browser may already have one retry in flight when progress polling expires
  // the wait; retaining the verdict prevents that request from restarting it.
  graphProgressWaitExpiredMessage?: string;
  graphProgressHandoffFailure?: string;
  // Set once the user asks to generate a missing model, so the page's later
  // polls in the same wait keep waiting instead of offering to start again.
  graphProgressModelingRequested?: boolean;
  // How many modeling prompts the target had been sent when that request
  // arrived. A prompt sent since then answered it, also when a second request
  // replaced this record before the first one sent.
  graphProgressModelingPromptsSent?: number;
}

// Append one event to the instance's build record.
//
// A build that waits for Copilot to author .radius/app.bicep re-issues its
// request every few seconds, and each attempt replays the stages it already
// reported. Two rules keep that replay out of the record.
//
// A stage never walks backwards: a `running` event for a stage that already
// settled would flip it from done back to running, which reads as a stuck build
// rather than a wait.
//
// A stage never repeats itself verbatim: an event identical to that stage's
// most recent one says nothing the record does not already show, and appending
// it would grow a duplicate tail on the checklist with every poll. A repeat
// that carries new detail is real narration and is kept.
export function recordGraphBuildEvent(
  state: { graphBuildEvents?: GraphBuildEvent[] },
  event: Omit<GraphBuildEvent, "sequence">
): void {
  if (!state.graphBuildEvents) state.graphBuildEvents = [];
  const events = state.graphBuildEvents;
  const forStage = events.filter((recorded) => recorded.stage === event.stage);
  const settled = forStage.some((recorded) => recorded.state !== "running");
  if (settled && event.state === "running") return;
  const latest = forStage[forStage.length - 1];
  if (
    latest &&
    latest.state === event.state &&
    latest.detail === event.detail
  ) {
    return;
  }
  events.push({ sequence: events.length + 1, ...event });
}

export function expireGraphProgressWait(
  record: GraphProgressRecord,
  message: string
): void {
  if (record.graphProgressWaitExpiredMessage !== message) {
    recordGraphBuildEvent(record, {
      stage: "creating_model",
      state: "failed",
      detail: message
    });
  }
  record.graphProgressActive = false;
  record.graphProgressAwaitingModel = false;
  record.graphProgressWaitExpiredMessage = message;
  delete record.graphProgressWaitStartedAtMs;
  delete record.graphProgressLastActivityAtMs;
}

export interface CanvasState {
  [key: string]: unknown;
  graphResources?: CanvasGraphResource[] | null;
  graphTargetRepo?: string;
  graphBranch?: string;
  graphFollowsWorkspaceBranch?: boolean;
  graphFromWorkspace?: boolean;
  graphLoaded?: boolean;
  // Each graph page owns an independent record. Navigating to Planned or Diff
  // must not erase a modeled-graph build that is waiting for app.bicep.
  graphProgressRecords?: Partial<
    Record<GraphProgressView, GraphProgressRecord>
  >;
  plannedRepo?: string;
  plannedProvider?: string;
  plannedResources?: CanvasGraphResource[] | null;
  plannedBranch?: string;
  plannedFollowsWorkspaceBranch?: boolean;
  plannedEnvironment?: string;
  plannedDefinitionHash?: string;
  plannedRequestGeneration?: number;
  plannedFromWorkspace?: boolean;
  deployProvider?: string;
  diffResources?: CanvasGraphResource[] | null;
  diffBase?: string;
  diffHead?: string;
  diffTargetRepo?: string;
  diffError?: string;
  diffModelingFailed?: boolean;
  branches?: string[];
  branchShas?: Record<string, string>;
  contextRepo?: string;
  contextBranch?: string;
  contextBranchSource?: "workspace" | "explicit";
  // Set while a panel the host restored before the session attached is still
  // waiting to resolve its repository and branch.
  contextRestoring?: boolean;
  workspacePath?: string;
  workspaceRepo?: string;
  workspaceBranch?: string;
  targetRepo?: string;
  envName?: string;
  appFile?: string;
  existingEnvs?: string[];
  activeSubtab?: string;
  ghCommandPresentation?: import("./gh-command-display.js").GhCommandPresentation;
  // The developer-only AWS switch, stamped on each page render so the
  // environment page can offer AWS only while it is on.
  awsEnabled?: boolean;
  deployResult?: CanvasDeployResult;
  deployingRepo?: string;
  deployingBranch?: string;
  deployingProvider?: string;
  deployingResources?: CanvasGraphResource[] | null;
  deployParams?: CanvasDeployParams;
  deployAttempt?: CanvasDeployAttempt;
  deploymentMutation?: {
    repo: string;
    environment: string;
    kind: "deploy" | "delete" | "abandon";
    expiresAt: number;
    attemptId?: string;
  };
  deployStartedAt?: number;
  // Monotonic per-invocation counter, advanced by `beginDeployAttempt`. Gives
  // every deploy a distinct identity even when the attempt id is reused by a
  // repair loop and no run was ever created.
  deployGeneration?: number;
  deployFinishedAt?: number;
  deployLogs?: string[];
  deployLogBase?: number;
  deployStatus?: string;
  deployError?: string | null;
  activeGraphView?: GraphView;
  sourceRefContexts?: Partial<Record<GraphView, SourceRefContext>>;
  sourceRefSelectionEpochs?: Partial<Record<GraphView, string>>;
  pendingSourceRefs?: PendingSourceRef[];
  page?: string;
  graphDefinitionHash?: string;
  graphSaveWarning?: import("./graph-save-warning.js").GraphSaveWarningIdentity;
  graphModelRevision?: string;
  graphBuildGeneration?: number;
  progressMessages?: string[];
  canvasInstanceId?: string;
  // Delivered model handoffs by repo+branch target. A same-instance reopen can
  // change targets while the old iframe still polls, so one latest key cannot
  // deduplicate both targets.
  appBicepHandoffKeys?: Record<string, string>;
  appBicepHandoffKey?: string;
  // Modeling prompts sent for each repo+branch target, so a request for a
  // missing model knows whether a prompt has answered it since it arrived.
  appModelPromptsSent?: Record<string, number>;
  appModelAttemptClaims?: Record<
    string,
    import("./runtime/missing-model-handoff-claims.js").MissingModelHandoffClaim
  >;
  appModelAttemptTokens?: Record<string, string>;
  appModelAttemptEnvironments?: Record<string, string>;
  // Source evidence read when each attempt started, keyed like the tokens.
  appModelAttemptSourceRevisions?: Record<string, string>;
  appModelFailures?: Record<
    string,
    {
      attemptToken: string;
      error: string;
      sourceRevision?: string;
      environmentKey?: string;
    }
  >;
  graphRepairAttempts?: Partial<
    Record<
      GraphProgressView,
      {
        contextKey: string;
        attempts: number;
      }
    >
  >;
  deployEnvName?: string;
  deployAppName?: string;
  deployDispatchedAt?: number;
  deployRunId?: string | number | null;
  deployRunUrl?: string | null;
  deployErrorKind?: DeployErrorKind | null;
  deployErrorBranch?: string | null;
  // Generator-owned paths that were uncommitted when a branch-not-pushed failure
  // was reported, as a comma-joined allowlist token list. Drives the push
  // action's commit steps, so a push can never be offered that would publish the
  // branch without the model it needs.
  deployErrorPaths?: string | null;
  deployRepairing?: boolean;
  deployHandoffState?: string;
  deployHandoffAttempts?: number;
  // Delivery state for the informational failure notice (separate from the
  // repair handoff above). A "run-unconfirmed" failure is never auto-repaired,
  // so it does not open a repair loop; instead this tracks a one-shot report to
  // chat so the agent can tell the user what happened. Kept on its own fields so
  // the notice can never be confused with, or suppress, a repair handoff.
  deployNoticeState?: string;
  deployNoticeAttempts?: number;
  // Redeploys the agent has made inside the current repair loop. Bounds the
  // automatic repair cycle server-side; reset whenever a deploy opens a new
  // attempt rather than continuing one.
  deployRepairAttempts?: number;
  verifyRunId?: string | number | null;
  verifyRunUrl?: string;
  deployedGraph?: CanvasGraphResource[] | null;
  deployedGraphRepo?: string;
  resolvedRecipes?: unknown[];
  diffBaseGenerated?: boolean;
  diffHeadGenerated?: boolean;
}

// Why a deploy failed, in the one dimension the repair guard cares about:
// the kinds below all mean an automatic repair must not redeploy, so these
// strings are matched across server, tests and client. A union rather than
// string makes a typo in any of them a compile error instead of a guard that
// silently never fires.
export type { DeploymentErrorKind as DeployErrorKind } from "@radius-project/core";

export function escapeHtml(str: unknown): string {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export {
  cloudCredential,
  deleteCredentialProfile,
  listCredentialProfiles,
  resolveCredentialsFilePath,
  saveCredentialProfile,
  saveCredentials,
  sharedCredentials,
  type CloudCredential,
  type CredentialProfile,
  type CredentialProfileInput,
  type SharedCredentials
} from "./credentials.js";
