import { randomUUID } from "node:crypto";
import { hashAppBicep } from "../../app-bicep-hash.js";
import {
  createGraphOrchestrator,
  enrichPlannedGraph,
  evaluateAppSource,
  UNSUPPORTED_NO_DOCKERFILE_MESSAGE
} from "@radius-project/core";
import {
  graphArtifactHandle,
  graphSourceForSelection,
  GraphRequestSuperseded,
  BlankModelAuthoringFailed,
  type AppBicepSelection
} from "./graph-pipeline.js";
import {
  expireGraphProgressWait,
  recordGraphBuildEvent
} from "../../shared.js";
import {
  appModelMissingMessage,
  evaluateAppBicepWait
} from "../../graph-progress-contract.js";
import {
  ownsWorkspaceGraphOutput,
  recordModeledGraphSave,
  stageWorkspaceGraphOutput
} from "./workspace-graph-output.js";
import {
  clearGraphSaveWarningForSelection,
  modeledGraphSaveWarning
} from "../../graph-save-warning.js";
import {
  asGraphModelingFailure,
  GraphModelingFailure
} from "../../graph-modeling-failure.js";
import type {
  GraphRepairAttempt,
  GraphRepairRequest
} from "../../graph-model-repair.js";
import type {
  CanvasGraphResource,
  CanvasState,
  GraphBuildEvent,
  GraphBuildStage,
  GraphProgressRecord,
  GraphProgressView,
  GraphView,
  SourceRefContext
} from "../../shared.js";
import type {
  GraphInstanceEntry,
  GraphPipeline,
  StagedRadArtifacts
} from "./graph-pipeline.js";
import type {
  ResolvedWorkspaceBranch,
  WorkspaceBranchResolution
} from "../../workspace.js";
import {
  isWorkspaceSelection,
  READ_ONLY_MODEL_SELECTION
} from "../../workspace.js";
import {
  appModelAuthoringFailure,
  appModelTargetKey,
  clearAppModelAuthoringFailure,
  reconcileAppModelAuthoringFailure,
  type AppModelAuthoringFailure
} from "../../app-model-authoring-failure.js";
import { captureSourceRefSelection } from "../../source-refs.js";

// The use-case layer behind the three `graphs-planning` write routes.
//
// `/api/load-graph`, `/api/plan-graph` and `/api/diff-branches` are three views
// of one modeling workflow (see `graph-pipeline.ts` for the shared stages). The
// workflow — generation guards, artifact staging, the reuse cache, recipe
// resolution, graph comparison, progress events and every state mutation —
// lives here rather than in the route module, so the HTTP layer only parses
// input, invokes a workflow and serializes its result.
//
// Each workflow returns a `GraphWorkflowOutcome` instead of touching a response.
// That keeps the workflow independently testable without an HTTP context, and
// makes the one contract the migration must not break — which responses carry a
// `Content-Type` and which do not — explicit data rather than a side effect.

// The stale-race payload every generation guard in this family answers with.
const STALE_PAYLOAD = { stale: true } as const;
const MISSING_ENTRY_PAYLOAD = {
  error: "Canvas server state is unavailable."
} as const;
const GENERATING_APP_BICEP_MESSAGE =
  "Copilot is generating .radius/app.bicep with the Radius app-model skill.";
const AUTHORING_STOPPED =
  "Application modeling stopped. Select Refresh to try again.";
const CREATING_APP_BICEP_DETAIL =
  "Copilot is creating .radius/app.bicep with the Radius app-model skill.";

// Only Refresh tries again. A source or environment change clears the failure
// the next time the view loads, which then offers Generate model.
function appModelAuthoringFailureDetail(
  failure: AppModelAuthoringFailure,
  sourceUnavailable = false
): string {
  // Only planned attempts record an environment, so only they clear on an
  // environment change.
  const changes =
    failure.environmentKey ?
      "saved source files, the branch, or the target environment"
    : "saved source files or the branch";
  const recovery =
    failure.sourceRevision && !sourceUnavailable ?
      `Click Refresh to retry. A change to ${changes} also clears this error the next time the view loads.`
    : "The source revision could not be read. Click Refresh to retry.";
  return `Application model generation failed: ${failure.error} ${recovery}`;
}

// `bare` responses are written without a `Content-Type` header, exactly as the
// legacy branches wrote them: the missing-entry 503 on all three routes, and
// load-graph's pre-compile 409. Every other response sets the header first.
// The asymmetry is pre-existing and observable, so it is modeled rather than
// normalized away.
export type GraphWorkflowOutcome =
  | { kind: "json"; status: number; payload: Record<string, unknown> }
  | { kind: "bare"; status: number; payload: Record<string, unknown> };

export interface GraphWorkflowRequest {
  instanceId: string;
  // The raw request body. Parsing happens inside each workflow's `try` because
  // only a *parse* failure answers 400; a failure while reading the body is a
  // transport error the route layer must not convert into a response.
  body: string;
}

export interface GraphPlanningWorkflows {
  loadGraph(request: GraphWorkflowRequest): Promise<GraphWorkflowOutcome>;
  planGraph(request: GraphWorkflowRequest): Promise<GraphWorkflowOutcome>;
  diffBranches(request: GraphWorkflowRequest): Promise<GraphWorkflowOutcome>;
}

export interface AppBicepHandoffOptions {
  page: string;
  progressView: GraphProgressView;
  // Re-checked inside the handoff, immediately before it mints attempt tokens
  // and speaks, because it probes and waits long after this route responded.
  // It follows the selection, not the request, so the page's own automatic
  // polls for the same repo and branches do not end the handoff.
  isCurrent?: () => boolean;
  environmentKey?: string;
  onFailure?: (message: string) => void;
  userRequested?: boolean;
  // Only a request the user made to generate a missing model sets this.
  // Without it the handoff checks an existing model for drift and never
  // authors one, even if the model disappears before the runtime reads it.
  authorMissingModel?: boolean;
  // Called once the runtime has sent the agent turn this request asked for.
  // One request starts at most one turn, so the route stops treating later
  // polls as that request.
  onAuthoringSent?: () => void;
}

export interface GraphWorkflowDependencies<
  TEntry extends GraphInstanceEntry = GraphInstanceEntry
> {
  // Returns undefined when the instance has no entry, which is what the legacy
  // `servers.get(instanceId)` miss meant. A request context's `state` snapshot
  // cannot be used: it substitutes `{}` for a missing entry and so cannot
  // express the 503 these three workflows answer.
  readInstanceEntry(instanceId: string): TEntry | undefined;
  resolveBranchForRequest(
    entry: TEntry,
    repo: string,
    requestedBranch: string,
    followWorkspaceBranch: boolean | undefined
  ): Promise<WorkspaceBranchResolution>;
  commitBranchResolution(
    entry: TEntry,
    repo: string,
    resolution: ResolvedWorkspaceBranch
  ): boolean;
  pipeline: GraphPipeline<TEntry>;
  triggerAppBicepHandoff(
    entry: TEntry | undefined,
    repo: string,
    branches: string | string[],
    options: AppBicepHandoffOptions
  ): void;
  triggerGraphRepairHandoff(
    entry: TEntry,
    request: GraphRepairRequest
  ): GraphRepairAttempt;
  clearGraphRepairAttempt(entry: TEntry, view: GraphProgressView): void;
  // Every path on a branch, used to answer the one prerequisite the app-bicep
  // modeling skill enforces before it will model anything. Resolves empty when
  // the tree cannot be read.
  listBranchPaths(
    entry: TEntry,
    repo: string,
    branch: string
  ): Promise<string[]>;
  prepareSourceRefResources(
    entry: TEntry,
    view: GraphView,
    context: Record<string, unknown>
  ): SourceRefContext;
  setSourceRefResources(
    entry: TEntry,
    view: GraphView,
    resources: CanvasGraphResource[],
    context: Record<string, unknown>,
    expectedToken?: string
  ): boolean;
  isCurrentSourceRefToken(
    state: CanvasState,
    view: GraphView,
    token: unknown
  ): boolean;
  canReuseModeledGraph(
    state: CanvasState,
    repo: string,
    branch: string,
    definitionHash: string
  ): boolean;
  addGraphProgress(
    state: CanvasState,
    generation: number,
    view: GraphProgressView,
    event: Omit<GraphBuildEvent, "sequence">
  ): boolean;
  beginPlannedGraphRequest(state: CanvasState): number;
  isCurrentPlannedGraphRequest(state: CanvasState, generation: number): boolean;
  // Both recipe seams arrive with the GitHub client already bound, so this
  // module never holds one.
  fetchRecipePack(provider: string): Promise<unknown[]>;
  resolveRecipeOutputs(
    resources: CanvasGraphResource[],
    recipes: unknown[],
    provider: string
  ): Promise<unknown[]>;
  computeGraphDiff(
    baseResources: CanvasGraphResource[],
    headResources: CanvasGraphResource[]
  ): CanvasGraphResource[];
  // Newest filesystem activity from a modeling run in this instance's
  // workspace, scoped to the given repository and branches so unrelated
  // local modeling activity does not extend waits for a different target.
  // Read only while a request is answering `needsAppBicep`.
  observeModelingRun(
    state: CanvasState,
    repo: string,
    branches: string[]
  ): Promise<number | null>;
  // Whether a modeling run for these branches was already requested or is
  // under way, so a view that finds no model waits for it rather than offering
  // to start another.
  modelingInFlight(
    state: CanvasState,
    repo: string,
    branches: string[]
  ): Promise<boolean>;
  // Saved workspace source fingerprint or remote branch commit. An unavailable
  // read throws or returns an empty string; neither proves a source change.
  isAuthoringCancelled(
    input: import("../../runtime/app-model-handoff.js").CancelledAuthoringQuery
  ): Promise<boolean>;
  readBranchSourceRevision(
    entry: TEntry,
    repo: string,
    branch: string
  ): Promise<string>;
  record(value: unknown): Record<string, unknown>;
  optionalString(value: unknown): string;
  errorMessage(error: unknown): string;
  // Server-side diagnostics sink. Modeling failures are reported to the canvas
  // as one sentence, so this is the only place their detail survives.
  logError(message: string): void;
  // Wall clock for the build record's elapsed time.
  now(): number;
}

function json(
  status: number,
  payload: Record<string, unknown>
): GraphWorkflowOutcome {
  return { kind: "json", status, payload };
}

function bare(
  status: number,
  payload: Record<string, unknown>
): GraphWorkflowOutcome {
  return { kind: "bare", status, payload };
}

function withResolvedBranch(
  outcome: GraphWorkflowOutcome,
  resolvedBranch: string | undefined
): GraphWorkflowOutcome {
  return resolvedBranch ?
      {
        ...outcome,
        payload: { ...outcome.payload, resolvedBranch }
      }
    : outcome;
}

const MISSING_ENTRY_OUTCOME = bare(503, MISSING_ENTRY_PAYLOAD);

interface GraphProgressHandle {
  view: GraphProgressView;
  key: string;
  generation: number;
  owner: number;
  record: GraphProgressRecord;
  selectionEpoch: string;
}

function graphProgressRecord(
  state: CanvasState,
  view: GraphProgressView
): GraphProgressRecord | undefined {
  return state.graphProgressRecords?.[view];
}

// Modeling prompts sent so far for the target. A request reads it when it
// arrives, so a prompt sent while it was still being handled answers it.
function modelPromptsSent(
  state: CanvasState,
  repo: string,
  branch: string
): number {
  return state.appModelPromptsSent?.[appModelTargetKey(repo, branch)] ?? 0;
}

// Whether this view's last build for the same selection was a modeling
// attempt the user asked for, or one that failed or timed out. Read before the
// request replaces the record, so a Refresh can retry it.
function priorModelingAttempt(
  state: CanvasState,
  view: GraphProgressView,
  key: string
): boolean {
  const record = graphProgressRecord(state, view);
  return (
    record?.graphProgressKey === key &&
    (record.graphProgressModelingRequested === true ||
      typeof record.graphProgressHandoffFailure === "string" ||
      typeof record.graphProgressWaitExpiredMessage === "string")
  );
}

function beginGraphProgress(
  state: CanvasState,
  view: GraphProgressView,
  key: string,
  target: { repo: string; branches: string[] },
  nowMs: number,
  restartExpired: boolean,
  retryModeling: boolean
): GraphProgressHandle {
  const existing = graphProgressRecord(state, view);
  // A build that is already in flight for this view is continued rather than
  // restarted. The app.bicep wait re-issues its request every few seconds, and
  // a fresh record each time would reset the elapsed clock and discard the
  // stages already reported — exactly the reset a user sees when they leave the
  // page and come back.
  const sameKey = existing?.graphProgressKey === key;
  const selectionEpoch =
    (sameKey && existing.graphProgressSelectionEpoch) || randomUUID();
  const handoffFailed =
    typeof existing?.graphProgressHandoffFailure === "string";
  const continuing =
    sameKey &&
    !retryModeling &&
    !(handoffFailed && restartExpired) &&
    !(
      restartExpired &&
      typeof existing.graphProgressWaitExpiredMessage === "string"
    ) &&
    ((existing.graphProgressActive === true &&
      existing.graphProgressAwaitingModel === true) ||
      typeof existing.graphProgressWaitExpiredMessage === "string" ||
      handoffFailed);
  const record: GraphProgressRecord =
    continuing && existing ? existing : (
      {
        graphBuildEvents: [],
        graphProgressGeneration: (existing?.graphProgressGeneration || 0) + 1,
        graphProgressStartedAtMs: nowMs,
        graphProgressActive: true,
        graphProgressView: view,
        graphProgressKey: key,
        graphProgressRepo: target.repo,
        graphProgressBranches: target.branches,
        graphProgressOwner: 0,
        graphProgressAwaitingModel: false
      }
    );
  record.graphProgressActive = true;
  record.graphProgressSelectionEpoch = selectionEpoch;
  record.graphProgressRepo = target.repo;
  record.graphProgressBranches = target.branches;
  record.graphProgressOwner += 1;
  state.graphProgressRecords ??= {};
  state.graphProgressRecords[view] = record;
  return {
    view,
    key,
    generation: record.graphProgressGeneration,
    owner: record.graphProgressOwner,
    record,
    selectionEpoch
  };
}

function isCurrentGraphProgress(
  state: CanvasState,
  handle: GraphProgressHandle
): boolean {
  const record = graphProgressRecord(state, handle.view);
  return (
    record?.graphProgressGeneration === handle.generation &&
    record.graphProgressOwner === handle.owner
  );
}

function ownsGraphSelection(state: CanvasState, handle: GraphProgressHandle) {
  const record = graphProgressRecord(state, handle.view);
  return (
    record?.graphProgressKey === handle.key &&
    record.graphProgressSelectionEpoch === handle.selectionEpoch
  );
}

// Close the record so nothing still claims to be in flight. The stages stay
// readable: a page that returns after the build finished sees what happened
// rather than an empty panel.
function endGraphProgress(
  state: CanvasState | undefined,
  handle: GraphProgressHandle | undefined
): void {
  if (!state || !handle) return;
  if (!isCurrentGraphProgress(state, handle)) return;
  const record = graphProgressRecord(state, handle.view);
  if (!record) return;
  record.graphProgressActive = false;
  record.graphProgressAwaitingModel = false;
  delete record.graphProgressWaitStartedAtMs;
  delete record.graphProgressLastActivityAtMs;
  delete record.graphProgressWaitExpiredMessage;
  delete record.graphProgressHandoffFailure;
}

// Close the record for every outcome except the app.bicep handoff. That build
// genuinely continues off-page while Copilot authors the model, so it stays in
// flight and keeps narrating the wait to whichever page is looking.
//
// The wait is also decided here, because this is the one place every graph
// route's `needsAppBicep` answer passes through. An expired wait is converted
// into an ordinary error outcome: `needsAppBicep` is dropped, so a page that
// only knows to retry while it is set stops retrying without needing its own
// clock, and the pages that never retried still report the failure.
function settleGraphProgress(
  state: CanvasState,
  handle: GraphProgressHandle | undefined,
  outcome: GraphWorkflowOutcome,
  nowMs: number,
  modelingActivityAtMs: number | null
): GraphWorkflowOutcome {
  if (!handle || !isCurrentGraphProgress(state, handle)) return outcome;
  const record = graphProgressRecord(state, handle.view);
  if (!record) return outcome;
  if (
    outcome.payload.needsAppBicep === true &&
    record.graphProgressHandoffFailure
  ) {
    record.graphProgressActive = false;
    record.graphProgressAwaitingModel = false;
    const payload = {
      ...outcome.payload,
      error: record.graphProgressHandoffFailure
    };
    Reflect.deleteProperty(payload, "needsAppBicep");
    return { ...outcome, payload };
  }
  if (outcome.payload.needsAppBicep !== true) {
    if (
      outcome.payload.error === record.graphProgressHandoffFailure &&
      record.graphProgressHandoffFailure
    ) {
      record.graphProgressActive = false;
      return outcome;
    }
    endGraphProgress(state, handle);
    return outcome;
  }
  const expiredMessage = record.graphProgressWaitExpiredMessage;
  if (expiredMessage) {
    expireGraphProgressWait(record, expiredMessage);
    return appBicepWaitExpiredOutcome(outcome, expiredMessage);
  }
  record.graphProgressAwaitingModel = true;
  record.graphProgressWaitStartedAtMs ??= nowMs;
  if (modelingActivityAtMs !== null) {
    const lastActivityAtMs = record.graphProgressLastActivityAtMs;
    record.graphProgressLastActivityAtMs =
      lastActivityAtMs === undefined ? modelingActivityAtMs : (
        Math.max(lastActivityAtMs, modelingActivityAtMs)
      );
  }
  const wait = evaluateAppBicepWait({
    nowMs,
    waitStartedAtMs: record.graphProgressWaitStartedAtMs,
    lastActivityAtMs: record.graphProgressLastActivityAtMs ?? null
  });
  if (wait.status === "waiting") return outcome;
  expireGraphProgressWait(record, wait.message);
  return appBicepWaitExpiredOutcome(outcome, wait.message);
}

function appBicepWaitExpiredOutcome(
  outcome: GraphWorkflowOutcome,
  message: string
): GraphWorkflowOutcome {
  const payload: Record<string, unknown> = {
    ...outcome.payload,
    error: message,
    appBicepWaitExpired: true
  };
  delete payload.needsAppBicep;
  return { kind: outcome.kind, status: outcome.status, payload };
}

function appendGraphEvent(
  state: { graphBuildEvents?: GraphBuildEvent[] },
  stage: GraphBuildStage,
  eventState: GraphBuildEvent["state"],
  detail: string
): void {
  recordGraphBuildEvent(state, { stage, state: eventState, detail });
}

function modelCreationIsRunning(state: {
  graphBuildEvents?: GraphBuildEvent[];
}): boolean {
  const creationEvents = (state.graphBuildEvents || []).filter(
    (event) => event.stage === "creating_model"
  );
  return (
    creationEvents.some((event) => event.state === "running") &&
    !creationEvents.some((event) => event.state !== "running")
  );
}

function failRunningGraphEvent(
  state: CanvasState | undefined,
  handle: GraphProgressHandle | undefined,
  detail: string
): void {
  if (!state || !handle || !isCurrentGraphProgress(state, handle)) {
    return;
  }
  const record = graphProgressRecord(state, handle.view);
  const events = record?.graphBuildEvents;
  const latest = events?.[events.length - 1];
  if (!latest || latest.state !== "running") return;
  if (record) appendGraphEvent(record, latest.stage, "failed", detail);
}

export function createGraphPlanningWorkflows<TEntry extends GraphInstanceEntry>(
  dependencies: GraphWorkflowDependencies<TEntry>
): GraphPlanningWorkflows {
  const { pipeline } = dependencies;

  // Run one workflow and close its build record exactly once, whichever way it
  // ends. Settling at a single point rather than at each `return` is what makes
  // "a record is in flight only while work is actually happening" true by
  // construction — a future early return cannot forget to close it and leave
  // the nav chip claiming a build that ended minutes ago.
  async function settleWorkflow(
    run: () => Promise<GraphWorkflowOutcome>,
    hooks: {
      stagedArtifacts: StagedRadArtifacts[];
      state: () => CanvasState | undefined;
      progressHandle: () => GraphProgressHandle | undefined;
      errorOwner?: () =>
        | {
            isCurrent: () => boolean;
            verifyBranches: Array<(() => Promise<boolean>) | undefined>;
          }
        | undefined;
      onError: (error: string) => void;
      repair: () =>
        | { entry: TEntry; request: Omit<GraphRepairRequest, "diagnostic"> }
        | undefined;
      shouldRepair: () => boolean;
      // The repo and branches the workflow is modeling, so the liveness probe
      // only reports activity relevant to this target.
      modelingTarget: () => { repo: string; branches: string[] };
    }
  ): Promise<GraphWorkflowOutcome> {
    let result:
      | { ok: true; outcome: GraphWorkflowOutcome }
      | { ok: false; error: unknown };
    try {
      result = { ok: true, outcome: await run() };
    } catch (error) {
      result = { ok: false, error };
    } finally {
      for (const staged of hooks.stagedArtifacts) {
        if (!staged.remote || !staged.dir) continue;
        try {
          await pipeline.discardStagedArtifacts(staged);
        } catch (error) {
          dependencies.logError(
            `[radius graph] could not remove staged artifacts: ${dependencies.errorMessage(error)}`
          );
        }
      }
    }

    let outcome: GraphWorkflowOutcome;
    if (result.ok) {
      outcome = result.outcome;
    } else {
      const { error: failure } = result;
      const owner = hooks.errorOwner?.();
      const blankFailure = failure instanceof BlankModelAuthoringFailed;
      if (
        failure instanceof GraphRequestSuperseded ||
        (owner &&
          (!(await ownsWorkspaceGraphOutput(
            owner.isCurrent,
            ...owner.verifyBranches,
            blankFailure ? failure.verifyWorkspaceBranch : undefined
          )) ||
            !owner.isCurrent()))
      ) {
        if (!blankFailure)
          endGraphProgress(hooks.state(), hooks.progressHandle());
        return json(409, STALE_PAYLOAD);
      }
      const error = dependencies.errorMessage(failure);
      hooks.onError(error);
      const repair = hooks.repair();
      if (blankFailure) {
        outcome = json(200, {
          error,
          modelingFailed: true,
          appModelAuthoringFailed: true
        });
      } else if (
        failure instanceof GraphModelingFailure &&
        repair &&
        hooks.shouldRepair()
      ) {
        const attempt = dependencies.triggerGraphRepairHandoff(repair.entry, {
          ...repair.request,
          diagnostic: failure.diagnostic
        });
        outcome = json(400, { error, modelingFailed: true, ...attempt });
      } else {
        outcome = json(400, { error });
      }
    }
    const state = hooks.state();
    if (!state) return outcome;
    // Only an answer that asks the page to keep waiting needs the liveness
    // probe, so the ordinary success and failure paths pay nothing for it.
    const target = hooks.modelingTarget();
    const modelingActivityAtMs =
      (
        outcome.payload.needsAppBicep === true &&
        !hooks.progressHandle()?.record.graphProgressHandoffFailure
      ) ?
        await dependencies.observeModelingRun(
          state,
          target.repo,
          target.branches
        )
      : null;
    return settleGraphProgress(
      state,
      hooks.progressHandle(),
      outcome,
      dependencies.now(),
      modelingActivityAtMs
    );
  }

  async function compileResources(
    input: Parameters<GraphPipeline<TEntry>["compileResources"]>[0],
    context: { repo: string; branch: string }
  ): ReturnType<GraphPipeline<TEntry>["compileResources"]> {
    try {
      return await pipeline.compileResources(input);
    } catch (error) {
      const failure = asGraphModelingFailure(error);
      if (!(failure instanceof GraphModelingFailure)) throw error;
      dependencies.logError(
        `[radius graph] modeling failed for ${context.repo}@${context.branch}: ${failure.diagnostic}`
      );
      throw failure;
    }
  }

  // The app-bicep modeling skill refuses outright — before writing anything —
  // any repository without a Dockerfile, because it builds the application's
  // own image from one. That refusal is delivered to the user in the Copilot
  // conversation and never reaches this server, so handing off regardless would
  // leave the page waiting for a file that is never going to be written.
  // Answering here turns an unbounded wait into an actionable error.
  async function branchRefusalReason(
    entry: TEntry,
    repo: string,
    branch: string
  ): Promise<string | null> {
    const paths = await dependencies.listBranchPaths(entry, repo, branch);
    return evaluateAppSource(paths).status === "none" ?
        UNSUPPORTED_NO_DOCKERFILE_MESSAGE
      : null;
  }

  // The diff spans two branches, so it is only unsupported when neither side
  // could host the skill's output. A single readable Dockerfile-less branch is
  // not enough to refuse.
  async function diffAppBicepRefusalReason(
    entry: TEntry,
    repo: string,
    base: string,
    head: string
  ): Promise<string | null> {
    const [baseReason, headReason] = await Promise.all([
      branchRefusalReason(entry, repo, base),
      branchRefusalReason(entry, repo, head)
    ]);
    if (!baseReason || !headReason) return null;
    return headReason;
  }

  function recordHandoffFailure(
    handle: GraphProgressHandle,
    isCurrent: () => boolean
  ) {
    return (message: string): void => {
      const record = handle.record;
      if (
        !isCurrent() ||
        !record.graphProgressActive ||
        !modelCreationIsRunning(record)
      )
        return;
      record.graphProgressHandoffFailure = message;
      record.graphProgressActive = false;
      record.graphProgressAwaitingModel = false;
      delete record.graphProgressWaitStartedAtMs;
      delete record.graphProgressLastActivityAtMs;
      appendGraphEvent(record, "creating_model", "failed", message);
    };
  }

  async function appBicepHandoffOutcome(
    entry: TEntry,
    repo: string,
    branch: string,
    // Whether the read came from the worktree. The cached workspace branch
    // can be out of date after a checkout or rename; the read is not.
    fromWorkspace: boolean,
    progressView: Extract<GraphProgressView, "graph" | "planned">,
    reportModelEvent: (
      eventState: GraphBuildEvent["state"],
      detail: string
    ) => void,
    isCurrent: () => boolean,
    // Forwarded to the handoff, which probes and waits long after this request
    // is replaced by the page's next automatic poll for the same selection.
    selectionIsCurrent: () => boolean,
    retry: {
      // An explicit Refresh or Generate model. It lifts a recorded failure or
      // a stopped run, but only consents to modeling as described below.
      userRequested?: boolean;
      // The user selected Generate model.
      generateModel?: boolean;
      // This view's previous build for the selection was a modeling attempt.
      retriesModeling?: boolean;
      // The target's modeling prompts sent when the request arrived, read
      // together with `retriesModeling`.
      promptsSent?: number;
      environmentKey?: string;
    },
    handle: GraphProgressHandle
  ): Promise<GraphWorkflowOutcome> {
    if (!isCurrent()) return json(409, STALE_PAYLOAD);
    // Read before the explicit retry lifts it.
    const failureRetried =
      appModelAuthoringFailure(entry.state, repo, branch) !== null;
    if (handle.record.graphProgressHandoffFailure)
      return json(200, {
        error: handle.record.graphProgressHandoffFailure,
        repo,
        branch
      });
    const sourceCheck = await reconcileAppModelAuthoringFailure(
      entry.state,
      repo,
      branch,
      () => dependencies.readBranchSourceRevision(entry, repo, branch),
      isCurrent,
      retry
    );
    if (!isCurrent()) return json(409, STALE_PAYLOAD);
    const authoringFailure = appModelAuthoringFailure(
      entry.state,
      repo,
      branch
    );
    if (authoringFailure) {
      const detail = appModelAuthoringFailureDetail(
        authoringFailure,
        sourceCheck === "unavailable"
      );
      reportModelEvent("failed", detail);
      return json(200, {
        error: detail,
        modelingFailed: true,
        appModelAuthoringFailed: true,
        repo,
        branch
      });
    }
    const authoringCancelled = await dependencies.isAuthoringCancelled({
      state: entry.state,
      repo,
      branch,
      isCurrent
    });
    if (!isCurrent()) return json(409, STALE_PAYLOAD);
    if (authoringCancelled && !retry.userRequested) {
      reportModelEvent("failed", AUTHORING_STOPPED);
      return json(200, {
        error: AUTHORING_STOPPED,
        authoringStopped: AUTHORING_STOPPED,
        modelingFailed: true,
        repo,
        branch
      });
    }
    const refusal = await branchRefusalReason(entry, repo, branch);
    if (!isCurrent()) return json(409, STALE_PAYLOAD);
    if (handle.record.graphProgressHandoffFailure)
      return json(200, {
        error: handle.record.graphProgressHandoffFailure,
        repo,
        branch
      });
    if (refusal) {
      reportModelEvent("failed", refusal);
      return json(200, {
        error: refusal,
        appBicepUnsupported: true,
        repo,
        branch
      });
    }
    // Modeling writes only the checked-out branch, so another selection gets
    // no action that would fail, including an explicit retry.
    if (!fromWorkspace || !isWorkspaceSelection(entry.state, repo, branch)) {
      reportModelEvent("failed", READ_ONLY_MODEL_SELECTION);
      return json(200, { error: READ_ONLY_MODEL_SELECTION, repo, branch });
    }
    // A wait that has run out ends the request, so a late poll must not renew
    // it, even before the expiry is recorded.
    const record = handle.record;
    const waitEnded =
      typeof record.graphProgressWaitExpiredMessage === "string" ||
      (record.graphProgressWaitStartedAtMs !== undefined &&
        evaluateAppBicepWait({
          nowMs: dependencies.now(),
          waitStartedAtMs: record.graphProgressWaitStartedAtMs,
          lastActivityAtMs: record.graphProgressLastActivityAtMs ?? null
        }).status !== "waiting");
    // Modeling writes files and spends an agent turn, so it starts only when
    // the user asks for it: Generate model, or a Refresh of a modeling attempt
    // that failed, stopped, or timed out. A Refresh after any other failure,
    // such as a network error, does not. A run already under way, such as one
    // the user asked for in chat, is waited for instead. A prompt sent for the
    // target since a request arrived answered it, so it starts nothing more.
    const promptsSent = modelPromptsSent(entry.state, repo, branch);
    const answered =
      retry.promptsSent !== undefined && retry.promptsSent !== promptsSent;
    const modelingRequested =
      !answered &&
      (retry.generateModel === true ||
        (retry.userRequested === true &&
          (failureRetried ||
            authoringCancelled ||
            retry.retriesModeling === true)) ||
        (record.graphProgressModelingRequested === true &&
          record.graphProgressModelingPromptsSent === promptsSent &&
          !waitEnded));
    if (!modelingRequested && !waitEnded) {
      if (!(await dependencies.modelingInFlight(entry.state, repo, [branch]))) {
        if (!isCurrent()) return json(409, STALE_PAYLOAD);
        return json(200, {
          modelMissing: appModelMissingMessage(repo, branch),
          repo,
          branch
        });
      }
    }
    if (!isCurrent()) return json(409, STALE_PAYLOAD);
    reportModelEvent("running", CREATING_APP_BICEP_DETAIL);
    if (!modelingRequested)
      return json(200, {
        error: GENERATING_APP_BICEP_MESSAGE,
        needsAppBicep: true,
        repo,
        branch
      });
    record.graphProgressModelingRequested = true;
    record.graphProgressModelingPromptsSent = promptsSent;
    // Both single-branch routes hand off as the "graph" page. The runtime's
    // dedupe key no longer derives from the page, but the page still names the
    // view in the prompt, and the graph view is the one the user is told to
    // reopen from either route.
    // A handoff still on its way when another prompt answers its request stops
    // there. The run it sends itself stays current.
    let sentHere = false;
    dependencies.triggerAppBicepHandoff(entry, repo, branch, {
      page: "graph",
      progressView,
      isCurrent: () =>
        selectionIsCurrent() &&
        (sentHere ||
          modelPromptsSent(entry.state, repo, branch) === promptsSent),
      environmentKey: retry.environmentKey,
      onFailure: recordHandoffFailure(handle, selectionIsCurrent),
      userRequested: retry.userRequested || undefined,
      authorMissingModel: true,
      onAuthoringSent: () => {
        sentHere = true;
        delete record.graphProgressModelingRequested;
        // A prompt for a selection the user has since left answers no request
        // made after it.
        if (!selectionIsCurrent()) return;
        const target = appModelTargetKey(repo, branch);
        entry.state.appModelPromptsSent ??= {};
        entry.state.appModelPromptsSent[target] =
          (entry.state.appModelPromptsSent[target] ?? 0) + 1;
      }
    });
    return json(200, {
      error: GENERATING_APP_BICEP_MESSAGE,
      needsAppBicep: true,
      repo,
      branch
    });
  }

  // A read-only check a page makes while it says no model exists. It never
  // builds, compiles, records progress, or hands off, so the page's normal load
  // stays the only request that does. Anything other than a confirmed missing
  // model on the checked-out branch, including a read error or a run already
  // under way, tells the page to load normally.
  async function probeModel(
    entry: TEntry,
    repo: string,
    branch: string
  ): Promise<GraphWorkflowOutcome> {
    const changed = json(200, { modelChanged: true });
    if (!repo || !branch || !isWorkspaceSelection(entry.state, repo, branch))
      return changed;
    try {
      const selection = await pipeline.selectAppBicep(entry, repo, branch);
      // A read that left the worktree means the checkout moved on. The full
      // load then follows the new branch or says this one is read-only.
      if (
        selection.content ||
        !selection.fromWorkspace ||
        (await dependencies.modelingInFlight(entry.state, repo, [branch]))
      )
        return changed;
    } catch {
      return changed;
    }
    return json(200, {
      modelMissing: appModelMissingMessage(repo, branch),
      repo,
      branch
    });
  }

  // The modeled application graph for one branch. Carries a generation guard so
  // a rapid branch switch cannot let a slow earlier compile overwrite the newer
  // one, and a definition-hash cache so an explicit refresh of an unchanged
  // model skips the `rad` compile entirely.
  async function loadGraph({
    instanceId,
    body
  }: GraphWorkflowRequest): Promise<GraphWorkflowOutcome> {
    const stagedArtifacts: StagedRadArtifacts[] = [];
    let activeState: CanvasState | undefined;
    let activeRepair:
      { entry: TEntry; repo: string; branch: string } | undefined;
    let activeGeneration: number | undefined;
    let activeProgressHandle: GraphProgressHandle | undefined;
    let activeSourceToken: string | undefined;
    let ownsGraphRequest: (() => boolean) | undefined;
    let output: ReturnType<typeof stageWorkspaceGraphOutput>;
    const run = async (): Promise<GraphWorkflowOutcome> => {
      const data = dependencies.record(JSON.parse(body));
      const repo = dependencies.optionalString(data.repo);
      const requestedBranch = dependencies.optionalString(data.branch);
      const entry = dependencies.readInstanceEntry(instanceId);
      if (!entry) return MISSING_ENTRY_OUTCOME;
      if (data.probeModel === true)
        return await probeModel(entry, repo, requestedBranch);
      const state = entry.state;
      activeState = state;
      // Claim the request before resolving the live branch so arrival order,
      // rather than subprocess completion order, owns supersession.
      const requestGeneration = (state.graphBuildGeneration =
        (state.graphBuildGeneration || 0) + 1);
      activeGeneration = requestGeneration;
      const branchResolution = await dependencies.resolveBranchForRequest(
        entry,
        repo,
        requestedBranch,
        typeof data.followWorkspaceBranch === "boolean" ?
          data.followWorkspaceBranch
        : undefined
      );
      if (state.graphBuildGeneration !== requestGeneration) {
        return json(409, STALE_PAYLOAD);
      }
      if (branchResolution.status === "unavailable") {
        return json(409, {
          error: branchResolution.error,
          workspaceBranchUnavailable: true,
          repo
        });
      }
      if (!dependencies.commitBranchResolution(entry, repo, branchResolution)) {
        return json(409, STALE_PAYLOAD);
      }
      const branch = branchResolution.branch;
      const resolvedBranch =
        requestedBranch && requestedBranch !== branch ? branch : undefined;
      activeRepair = { entry, repo, branch };
      if (!repo) return json(200, { error: "Please select a repository." });
      const sourceRefContext = dependencies.prepareSourceRefResources(
        entry,
        "graph",
        { repo, branch }
      );
      clearGraphSaveWarningForSelection(state, repo, branch);
      activeSourceToken = sourceRefContext.token;
      const progressKey = JSON.stringify({ repo, branch });
      const explicitRetry =
        data.retryModeling === true || data.generateModel === true;
      const retriesModeling = priorModelingAttempt(state, "graph", progressKey);
      const promptsSent = modelPromptsSent(state, repo, branch);
      const progressHandle = beginGraphProgress(
        state,
        "graph",
        progressKey,
        { repo, branches: [branch] },
        dependencies.now(),
        data.restartWait === true,
        explicitRetry
      );
      activeProgressHandle = progressHandle;
      const isCurrentSourceRef = (): boolean =>
        dependencies.isCurrentSourceRefToken(
          state,
          "graph",
          sourceRefContext.token
        );
      const sourceSelectionCurrent = captureSourceRefSelection(state, "graph");
      const isCurrentSelection = (): boolean =>
        dependencies.readInstanceEntry(instanceId) === entry &&
        ownsGraphSelection(state, progressHandle) &&
        sourceSelectionCurrent() &&
        isCurrentSourceRef();
      const workspacePath = state.workspacePath;
      const isCurrentOutput = () =>
        dependencies.readInstanceEntry(instanceId) === entry &&
        state.graphBuildGeneration === requestGeneration &&
        isCurrentSourceRef() &&
        state.workspacePath === workspacePath;
      ownsGraphRequest = () =>
        isCurrentOutput() && isCurrentGraphProgress(state, progressHandle);

      // Every event is gated on the generation, so a superseded request stops
      // writing to the event stream the page is polling.
      const addEvent = (
        stage: GraphBuildStage,
        eventState: GraphBuildEvent["state"],
        detail: string
      ): void => {
        if (!isCurrentGraphProgress(state, progressHandle)) return;
        dependencies.addGraphProgress(state, requestGeneration, "graph", {
          stage,
          state: eventState,
          detail
        });
      };
      const addBuildDetail = (detail: string): void => {
        addEvent("building_graph", "running", detail);
      };

      addEvent(
        "checking_model",
        "running",
        `Checking ${repo} for .radius/app.bicep.`
      );
      const selection = await pipeline.selectAppBicep(entry, repo, branch);
      if (
        state.graphBuildGeneration !== requestGeneration ||
        !isCurrentSourceRef()
      ) {
        return json(409, STALE_PAYLOAD);
      }
      const content = selection.content;
      const authoringStopped =
        Boolean(content) &&
        !explicitRetry &&
        (await dependencies.isAuthoringCancelled({
          state,
          repo,
          branch,
          modelHash:
            selection.fromWorkspace && content ?
              hashAppBicep(content)
            : undefined,
          isCurrent: ownsGraphRequest
        }));
      if (content) {
        if (!ownsGraphRequest()) return json(409, STALE_PAYLOAD);
        delete progressHandle.record.graphProgressHandoffFailure;
        // The request it consented to has a model now; a later Refresh needs
        // its own consent.
        delete progressHandle.record.graphProgressModelingRequested;
        clearAppModelAuthoringFailure(state, repo, branch);
        if (modelCreationIsRunning(progressHandle.record)) {
          addEvent(
            "creating_model",
            authoringStopped ? "failed" : "succeeded",
            authoringStopped ? AUTHORING_STOPPED : (
              "Copilot created .radius/app.bicep."
            )
          );
        }
        addEvent("checking_model", "succeeded", "Found the application model.");
        // A model that exists can still no longer describe its source. The
        // runtime classifies it and decides whether that is worth a refresh, the
        // user's agreement, or only a note; the graph itself still renders.
        if (!authoringStopped)
          dependencies.triggerAppBicepHandoff(entry, repo, branch, {
            page: "graph",
            progressView: "graph",
            isCurrent: isCurrentSelection,
            userRequested: explicitRetry || undefined
          });
      } else {
        addEvent(
          "checking_model",
          "succeeded",
          "No application model exists yet."
        );
        const outcome = await appBicepHandoffOutcome(
          entry,
          repo,
          branch,
          selection.fromWorkspace,
          "graph",
          (eventState, detail) =>
            addEvent("creating_model", eventState, detail),
          () =>
            state.graphBuildGeneration === requestGeneration &&
            isCurrentGraphProgress(state, progressHandle) &&
            isCurrentSourceRef(),
          isCurrentSelection,
          // The user asked for the branch they were shown. A renamed
          // worktree branch is offered again under its new name.
          {
            userRequested: explicitRetry && !resolvedBranch,
            generateModel: data.generateModel === true && !resolvedBranch,
            retriesModeling,
            promptsSent
          },
          progressHandle
        );
        return withResolvedBranch(outcome, resolvedBranch);
      }

      const graphJsonPath = pipeline.graphJsonPathFor(entry, selection);
      const staged = await pipeline.stageArtifacts({
        entry,
        selection,
        repo,
        branch,
        log: addBuildDetail
      });
      stagedArtifacts.push(staged);
      const definitionHash = pipeline.definitionHashFor(selection, staged);
      const modelRevision = pipeline.modelRevisionFor(selection);
      if (
        state.graphBuildGeneration !== requestGeneration ||
        !isCurrentSourceRef()
      ) {
        return bare(409, STALE_PAYLOAD);
      }
      if (
        data.refresh &&
        dependencies.canReuseModeledGraph(state, repo, branch, definitionHash)
      ) {
        if (
          !(await ownsWorkspaceGraphOutput(
            isCurrentOutput,
            selection.verifyWorkspaceBranch
          )) ||
          !isCurrentOutput()
        )
          return json(409, STALE_PAYLOAD);
        // Keep persisted provenance in step with what this response reports, so
        // a later page render cannot disagree with the page it just answered.
        state.graphFollowsWorkspaceBranch =
          branchResolution.followsWorkspaceBranch;
        state.graphFromWorkspace = selection.fromWorkspace;
        state.graphModelRevision = modelRevision;
        return withResolvedBranch(
          json(200, {
            reload: false,
            resources: state.graphResources,
            fromWorkspace: selection.fromWorkspace,
            cached: true,
            ...(authoringStopped ?
              { authoringStopped: AUTHORING_STOPPED }
            : {}),
            ...modeledGraphSaveWarning(state, repo, branch)
          }),
          resolvedBranch
        );
      }

      addEvent(
        "building_graph",
        "running",
        "Compiling the application model and building the resource graph."
      );
      if (!isCurrentOutput()) return json(409, STALE_PAYLOAD);
      output = stageWorkspaceGraphOutput(graphJsonPath, dependencies.logError);
      let resources: CanvasGraphResource[];
      try {
        resources = await compileResources(
          {
            selection,
            staged,
            log: addBuildDetail,
            saveGraphJsonTo: output?.compilerPath
          },
          { repo, branch }
        );
      } catch (error) {
        if (
          !(await ownsWorkspaceGraphOutput(
            isCurrentOutput,
            selection.verifyWorkspaceBranch
          ))
        )
          throw new GraphRequestSuperseded();
        output?.invalidate();
        throw error;
      }
      addEvent(
        "building_graph",
        "succeeded",
        `Built a graph with ${resources.length} resource(s).`
      );
      addEvent(
        "rendering_graph",
        "running",
        "Laying out and rendering the application graph."
      );

      if (sourceRefContext) {
        // Always true: `prepareSourceRefResources` returns a non-nullable
        // context. Retained verbatim from legacy because it is an equivalent
        // mutant, so this branch is structurally unreachable in coverage.
        // Re-checked after the compile, which is the slow stage: the generation
        // can have moved on while `rad` was running.
        if (
          !(await ownsWorkspaceGraphOutput(
            isCurrentOutput,
            selection.verifyWorkspaceBranch
          ))
        ) {
          return json(409, STALE_PAYLOAD);
        }
        if (
          !dependencies.setSourceRefResources(
            entry,
            "graph",
            resources,
            { repo, branch },
            sourceRefContext.token
          )
        ) {
          return json(409, STALE_PAYLOAD);
        }
        recordModeledGraphSave(
          state,
          repo,
          branch,
          definitionHash,
          output?.publish()
        );
        state.graphTargetRepo = repo;
        state.graphBranch = branch;
        state.graphFollowsWorkspaceBranch =
          branchResolution.followsWorkspaceBranch === true;
        // Authoritative provenance: true only when the local workspace actually
        // supplied the app.bicep content (file is on disk).
        state.graphFromWorkspace = selection.fromWorkspace;
        state.activeGraphView = "graph";
        state.graphLoaded = true;
        state.graphDefinitionHash = definitionHash;
        state.graphModelRevision = modelRevision;
      }
      addEvent(
        "rendering_graph",
        "succeeded",
        "Rendered the application graph."
      );
      dependencies.clearGraphRepairAttempt(entry, "graph");
      return withResolvedBranch(
        json(200, {
          reload: !data.refresh,
          resources,
          fromWorkspace: selection.fromWorkspace,
          ...(authoringStopped ? { authoringStopped: AUTHORING_STOPPED } : {}),
          ...modeledGraphSaveWarning(state, repo, branch)
        }),
        resolvedBranch
      );
    };
    try {
      return await settleWorkflow(run, {
        stagedArtifacts,
        state: () => activeState,
        progressHandle: () => activeProgressHandle,
        errorOwner: () =>
          ownsGraphRequest ?
            { isCurrent: ownsGraphRequest, verifyBranches: [] }
          : undefined,
        onError: (error) => {
          if (activeState?.graphBuildGeneration === activeGeneration) {
            failRunningGraphEvent(activeState, activeProgressHandle, error);
          }
        },
        repair: () =>
          activeRepair ?
            {
              entry: activeRepair.entry,
              request: {
                view: "graph",
                repo: activeRepair.repo,
                branches: [activeRepair.branch]
              }
            }
          : undefined,
        shouldRepair: () =>
          activeState !== undefined &&
          activeState.graphBuildGeneration === activeGeneration &&
          activeSourceToken !== undefined &&
          dependencies.isCurrentSourceRefToken(
            activeState,
            "graph",
            activeSourceToken
          ),
        modelingTarget: () => ({
          repo: activeRepair?.repo || "",
          branches: activeRepair ? [activeRepair.branch] : []
        })
      });
    } finally {
      output?.dispose();
    }
  }

  // The planned graph: the modeled application projected through a provider's
  // recipe pack, so each abstract Radius resource shows the concrete cloud
  // resources its recipe would create.
  async function planGraph({
    instanceId,
    body
  }: GraphWorkflowRequest): Promise<GraphWorkflowOutcome> {
    const stagedArtifacts: StagedRadArtifacts[] = [];
    let activeState: CanvasState | undefined;
    let activeRepair:
      { entry: TEntry; repo: string; branch: string } | undefined;
    let activeGeneration: number | undefined;
    let activeProgressHandle: GraphProgressHandle | undefined;
    let activeSourceToken: string | undefined;
    let ownsPlanRequest: (() => boolean) | undefined;
    let verifyPlanBranch: AppBicepSelection["verifyWorkspaceBranch"];
    const run = async (): Promise<GraphWorkflowOutcome> => {
      const data = dependencies.record(JSON.parse(body));
      const repo = dependencies.optionalString(data.repo);
      const requestedBranch = dependencies.optionalString(data.branch);
      const entry = dependencies.readInstanceEntry(instanceId);
      if (!entry) return MISSING_ENTRY_OUTCOME;
      const state = entry.state;
      activeState = state;
      const previousPlannedResources = state.plannedResources;
      const previousPlanSelection = {
        repo: state.plannedRepo,
        branch: state.plannedBranch,
        provider: state.plannedProvider,
        environment: state.plannedEnvironment
      };
      const planGeneration = dependencies.beginPlannedGraphRequest(state);
      activeGeneration = planGeneration;
      const branchResolution = await dependencies.resolveBranchForRequest(
        entry,
        repo,
        requestedBranch,
        typeof data.followWorkspaceBranch === "boolean" ?
          data.followWorkspaceBranch
        : undefined
      );
      if (!dependencies.isCurrentPlannedGraphRequest(state, planGeneration)) {
        return json(409, STALE_PAYLOAD);
      }
      if (branchResolution.status === "unavailable") {
        return json(409, {
          error: branchResolution.error,
          workspaceBranchUnavailable: true,
          repo
        });
      }
      if (!dependencies.commitBranchResolution(entry, repo, branchResolution)) {
        return json(409, STALE_PAYLOAD);
      }
      const branch = branchResolution.branch;
      const resolvedBranch =
        requestedBranch && requestedBranch !== branch ? branch : undefined;
      activeRepair = { entry, repo, branch };
      const provider = dependencies.optionalString(data.provider) || "azure";
      // Persist the selected environment so re-opening (or reloading) the
      // Planned tab re-selects it by default, matching the graph just shown.
      if (typeof data.environment === "string" && data.environment) {
        state.plannedEnvironment = data.environment;
      } else if (data.refresh !== true) {
        state.plannedEnvironment = "";
      }
      const environmentKey = JSON.stringify([
        provider,
        state.plannedEnvironment || ""
      ]);
      const sourceRefContext = dependencies.prepareSourceRefResources(
        entry,
        "planned",
        { repo, branch }
      );
      activeSourceToken = sourceRefContext.token;
      const progressKey = JSON.stringify({
        repo,
        branch,
        provider,
        environment: state.plannedEnvironment
      });
      const explicitRetry =
        data.retryModeling === true || data.generateModel === true;
      const retriesModeling = priorModelingAttempt(
        state,
        "planned",
        progressKey
      );
      const promptsSent = modelPromptsSent(state, repo, branch);
      const progressHandle = beginGraphProgress(
        state,
        "planned",
        progressKey,
        { repo, branches: [branch] },
        dependencies.now(),
        data.restartWait === true,
        explicitRetry
      );
      activeProgressHandle = progressHandle;
      const isCurrentPlan = (): boolean =>
        dependencies.isCurrentPlannedGraphRequest(state, planGeneration);
      const isCurrentSourceRef = (): boolean =>
        dependencies.isCurrentSourceRefToken(
          state,
          "planned",
          sourceRefContext.token
        );
      const sourceSelectionCurrent = captureSourceRefSelection(
        state,
        "planned"
      );
      const isCurrentSelection = (): boolean =>
        dependencies.readInstanceEntry(instanceId) === entry &&
        ownsGraphSelection(state, progressHandle) &&
        sourceSelectionCurrent() &&
        isCurrentSourceRef();
      const workspacePath = state.workspacePath;
      const ownsPlan = () =>
        isCurrentSelection() &&
        isCurrentPlan() &&
        isCurrentGraphProgress(state, progressHandle) &&
        state.workspacePath === workspacePath;
      ownsPlanRequest = ownsPlan;

      const addEvent = (
        stage: GraphBuildStage,
        eventState: GraphBuildEvent["state"],
        detail: string
      ): void => {
        if (
          !isCurrentGraphProgress(state, progressHandle) ||
          !isCurrentPlan()
        ) {
          return;
        }
        appendGraphEvent(progressHandle.record, stage, eventState, detail);
      };
      const addBuildDetail = (detail: string): void => {
        addEvent("building_graph", "running", detail);
      };

      addEvent(
        "checking_model",
        "running",
        `Checking ${repo} for .radius/app.bicep.`
      );
      const selection = await pipeline.selectAppBicep(entry, repo, branch);
      verifyPlanBranch = selection.verifyWorkspaceBranch;
      if (!isCurrentPlan() || !isCurrentSourceRef())
        return json(409, STALE_PAYLOAD);
      const content = selection.content;
      const samePlanSelection =
        previousPlanSelection.repo === repo &&
        previousPlanSelection.branch === branch &&
        previousPlanSelection.provider === provider &&
        previousPlanSelection.environment === state.plannedEnvironment;
      if (!content) {
        addEvent(
          "checking_model",
          "succeeded",
          "No application model exists yet."
        );
        const outcome = await appBicepHandoffOutcome(
          entry,
          repo,
          branch,
          selection.fromWorkspace,
          "planned",
          (eventState, detail) =>
            addEvent("creating_model", eventState, detail),
          ownsPlan,
          isCurrentSelection,
          {
            userRequested: explicitRetry && !resolvedBranch,
            generateModel: data.generateModel === true && !resolvedBranch,
            retriesModeling,
            promptsSent,
            environmentKey
          },
          progressHandle
        );
        if (
          ownsPlan() &&
          data.refresh === true &&
          samePlanSelection &&
          Array.isArray(previousPlannedResources) &&
          (outcome.payload.needsAppBicep === true ||
            typeof outcome.payload.modelMissing === "string" ||
            outcome.payload.authoringStopped === AUTHORING_STOPPED)
        )
          state.plannedResources = previousPlannedResources;
        return withResolvedBranch(outcome, resolvedBranch);
      }
      const authoringStopped =
        !explicitRetry &&
        (await dependencies.isAuthoringCancelled({
          state,
          repo,
          branch,
          modelHash:
            selection.fromWorkspace ? hashAppBicep(content) : undefined,
          isCurrent: ownsPlan
        }));
      if (!ownsPlan()) return json(409, STALE_PAYLOAD);
      delete progressHandle.record.graphProgressHandoffFailure;
      // The request it consented to has a model now; a later Refresh needs
      // its own consent.
      delete progressHandle.record.graphProgressModelingRequested;
      clearAppModelAuthoringFailure(state, repo, branch);
      if (modelCreationIsRunning(progressHandle.record)) {
        addEvent(
          "creating_model",
          authoringStopped ? "failed" : "succeeded",
          authoringStopped ? AUTHORING_STOPPED : (
            "Copilot created .radius/app.bicep."
          )
        );
      }
      addEvent("checking_model", "succeeded", "Found the application model.");
      // Same freshness reconcile as load-graph: the planned view renders from
      // the same model, so a drift it can see must not go unreported merely
      // because the user reached it from a different tab.
      if (!authoringStopped)
        dependencies.triggerAppBicepHandoff(entry, repo, branch, {
          page: "graph",
          progressView: "planned",
          isCurrent: isCurrentSelection,
          environmentKey,
          userRequested: explicitRetry || undefined
        });

      const staged = await pipeline.stageArtifacts({
        entry,
        selection,
        repo,
        branch,
        log: addBuildDetail
      });
      stagedArtifacts.push(staged);
      const definitionHash = pipeline.definitionHashFor(selection, staged);
      if (!isCurrentPlan() || !isCurrentSourceRef()) {
        return json(409, STALE_PAYLOAD);
      }
      const canReusePlannedGraph =
        data.refresh === true &&
        Array.isArray(previousPlannedResources) &&
        samePlanSelection &&
        state.plannedDefinitionHash === definitionHash;
      if (canReusePlannedGraph) {
        if (
          !(await ownsWorkspaceGraphOutput(
            ownsPlan,
            selection.verifyWorkspaceBranch
          )) ||
          !ownsPlan()
        )
          return json(409, STALE_PAYLOAD);
        state.plannedResources = previousPlannedResources;
        state.plannedFollowsWorkspaceBranch =
          branchResolution.followsWorkspaceBranch;
        return withResolvedBranch(
          json(200, {
            reload: false,
            refreshed: true,
            ...(authoringStopped ? { authoringStopped: AUTHORING_STOPPED } : {})
          }),
          resolvedBranch
        );
      }
      addEvent(
        "building_graph",
        "running",
        "Compiling the application model and building the resource graph."
      );
      const resources = await compileResources(
        {
          selection,
          staged,
          log: addBuildDetail
        },
        { repo, branch }
      );
      addEvent(
        "building_graph",
        "succeeded",
        `Built a graph with ${resources.length} resource(s).`
      );

      // Resolve recipes from the default recipe pack
      // (radius-project/resource-types-contrib).
      addEvent(
        "resolving_recipes",
        "running",
        `Resolving ${provider} recipes for the planned resources.`
      );
      const enriched = await enrichPlannedGraph(
        resources,
        provider,
        {
          fetchRecipePack: async (selectedProvider) => {
            const recipes =
              await dependencies.fetchRecipePack(selectedProvider);
            // Surface pack recipes we couldn't map to a concrete resource so the gap
            // is visible (rather than silently rendering the abstract type). Empty
            // today for the Azure pack; fires if the pack adds a recipe source the
            // curated map doesn't yet cover.
            const unmappedRecipes = recipes.filter((recipe) => {
              const concrete = dependencies.record(recipe).concreteResources;
              return !Array.isArray(concrete) || concrete.length === 0;
            });
            if (unmappedRecipes.length) {
              addEvent(
                "resolving_recipes",
                "running",
                `Note: ${
                  unmappedRecipes.length
                } pack recipe(s) have no concrete-resource mapping yet (${unmappedRecipes
                  .map((recipe) =>
                    dependencies.optionalString(
                      dependencies.record(recipe).resourceType
                    )
                  )
                  .join(", ")}); those nodes show their abstract Radius type.`
              );
            }
            return recipes;
          },
          resolveRecipeOutputs: async (
            authoredResources,
            recipes,
            selectedProvider
          ) =>
            pipeline.toCanvasResources(
              await dependencies.resolveRecipeOutputs(
                authoredResources,
                recipes,
                selectedProvider
              )
            )
        },
        {
          checkCancelled: () => {
            if (!isCurrentPlan() || !isCurrentSourceRef())
              throw new GraphRequestSuperseded();
          }
        }
      );
      const { recipes, resources: plannedResources } = enriched;
      if (
        !(await ownsWorkspaceGraphOutput(
          ownsPlan,
          selection.verifyWorkspaceBranch
        )) ||
        !ownsPlan()
      )
        return json(409, STALE_PAYLOAD);
      addEvent(
        "resolving_recipes",
        "succeeded",
        `Resolved ${plannedResources.length} planned resource(s).`
      );
      addEvent(
        "rendering_graph",
        "running",
        "Laying out and rendering the planned graph."
      );

      if (sourceRefContext) {
        // Equivalent mutant, as in load-graph: retained verbatim, unreachable.
        if (
          !dependencies.setSourceRefResources(
            entry,
            "planned",
            plannedResources,
            { repo, branch },
            sourceRefContext.token
          )
        ) {
          return json(409, STALE_PAYLOAD);
        }
        state.plannedRepo = repo;
        state.plannedBranch = branch;
        state.plannedFollowsWorkspaceBranch =
          branchResolution.followsWorkspaceBranch === true;
        // Authoritative provenance: true only when the local workspace actually
        // supplied the app.bicep content (file is on disk).
        state.plannedFromWorkspace = selection.fromWorkspace;
        state.plannedProvider = provider;
        state.plannedDefinitionHash = definitionHash;
        state.resolvedRecipes = recipes;
        state.activeGraphView = "planned";
      }
      addEvent("rendering_graph", "succeeded", "Rendered the planned graph.");
      dependencies.clearGraphRepairAttempt(entry, "planned");
      const resourcesChanged =
        JSON.stringify(previousPlannedResources) !==
        JSON.stringify(plannedResources);
      const refreshed =
        data.refresh === true && !resourcesChanged && samePlanSelection;
      return withResolvedBranch(
        json(200, {
          reload: !refreshed,
          ...(refreshed ? { refreshed: true } : {}),
          ...(authoringStopped ? { authoringStopped: AUTHORING_STOPPED } : {})
        }),
        resolvedBranch
      );
    };
    return await settleWorkflow(run, {
      stagedArtifacts,
      state: () => activeState,
      progressHandle: () => activeProgressHandle,
      errorOwner: () =>
        ownsPlanRequest ?
          { isCurrent: ownsPlanRequest, verifyBranches: [verifyPlanBranch] }
        : undefined,
      onError: (error) => {
        if (
          activeState &&
          activeGeneration !== undefined &&
          dependencies.isCurrentPlannedGraphRequest(
            activeState,
            activeGeneration
          )
        ) {
          failRunningGraphEvent(activeState, activeProgressHandle, error);
        }
      },
      repair: () =>
        activeRepair ?
          {
            entry: activeRepair.entry,
            request: {
              view: "planned",
              repo: activeRepair.repo,
              branches: [activeRepair.branch]
            }
          }
        : undefined,
      shouldRepair: () =>
        activeState !== undefined &&
        activeGeneration !== undefined &&
        dependencies.isCurrentPlannedGraphRequest(
          activeState,
          activeGeneration
        ) &&
        activeSourceToken !== undefined &&
        dependencies.isCurrentSourceRefToken(
          activeState,
          "planned",
          activeSourceToken
        ),
      modelingTarget: () => ({
        repo: activeRepair?.repo || "",
        branches: activeRepair ? [activeRepair.branch] : []
      })
    });
  }

  // The branch comparison. Both sides run the full pipeline independently and
  // the shared diff algorithm subtracts them, so a branch with no committed
  // app.bicep simply contributes nothing (everything on the other side reads as
  // added or removed) rather than failing the comparison.
  async function diffBranches({
    instanceId,
    body
  }: GraphWorkflowRequest): Promise<GraphWorkflowOutcome> {
    const stagedArtifacts: StagedRadArtifacts[] = [];
    // Declared outside the `try` so the catch can tell whether the failure
    // belongs to the selection still on screen before it writes `diffError`.
    let sourceRefContext: SourceRefContext | null = null;
    let activeState: CanvasState | undefined;
    let activeRepair:
      { entry: TEntry; repo: string; base: string; head: string } | undefined;
    let activeProgressHandle: GraphProgressHandle | undefined;
    let ownsDiffRequest: (() => boolean) | undefined;
    const verifyDiffBranches: Array<
      AppBicepSelection["verifyWorkspaceBranch"]
    > = [];
    const run = async (): Promise<GraphWorkflowOutcome> => {
      const data = JSON.parse(body);
      const repo = data.repo || "";
      const entry = dependencies.readInstanceEntry(instanceId);
      if (!entry) return MISSING_ENTRY_OUTCOME;
      const state = entry.state;
      activeState = state;
      const previousDiffResources = state.diffResources;
      const previousDiffSelection = {
        repo: state.diffTargetRepo,
        base: state.diffBase,
        head: state.diffHead
      };
      activeRepair = {
        entry,
        repo,
        base: data.base,
        head: data.head
      };
      const progressKey = JSON.stringify({
        repo,
        base: data.base,
        head: data.head
      });
      const progressHandle = beginGraphProgress(
        state,
        "diff",
        progressKey,
        { repo, branches: [data.base, data.head] },
        dependencies.now(),
        data.restartWait === true,
        data.retryModeling === true
      );
      activeProgressHandle = progressHandle;
      // True while this request is still the comparison on screen. A selector
      // change starts a newer request that owns the progress record and the
      // source-reference token; anything this one writes afterwards — progress
      // events, authoring-failure state, a handoff — would belong to a
      // comparison the user already left.
      const workspacePath = state.workspacePath;
      const isCurrentRequest = (): boolean =>
        dependencies.readInstanceEntry(instanceId) === entry &&
        state.workspacePath === workspacePath &&
        isCurrentGraphProgress(state, progressHandle) &&
        dependencies.isCurrentSourceRefToken(
          state,
          "diff",
          sourceRefContext?.token || ""
        );
      const addEvent = (
        stage: GraphBuildStage,
        eventState: GraphBuildEvent["state"],
        detail: string
      ): void => {
        if (!isCurrentRequest()) return;
        appendGraphEvent(progressHandle.record, stage, eventState, detail);
      };
      sourceRefContext = dependencies.prepareSourceRefResources(entry, "diff", {
        repo,
        baseBranch: data.base,
        headBranch: data.head
      });
      const { token: handoffSourceToken } = sourceRefContext;
      const sourceSelectionCurrent = captureSourceRefSelection(state, "diff");
      const isCurrentSelection = (): boolean =>
        dependencies.readInstanceEntry(instanceId) === entry &&
        ownsGraphSelection(state, progressHandle) &&
        sourceSelectionCurrent() &&
        dependencies.isCurrentSourceRefToken(state, "diff", handoffSourceToken);
      ownsDiffRequest = isCurrentRequest;
      state.diffBase = data.base;
      state.diffHead = data.head;
      state.diffTargetRepo = repo;
      delete state.diffError;
      delete state.diffModelingFailed;

      // Fetch the committed/persisted app.bicep on each branch. app.bicep
      // generation is owned by the Radius app-model skill, so branches without
      // one simply contribute nothing to the diff (added/removed).
      addEvent(
        "checking_model",
        "running",
        `Checking ${data.base} and ${data.head} for application models.`
      );
      const [baseResult, headResult] = await Promise.allSettled([
        pipeline.selectAppBicep(entry, repo, data.base).then((selection) => {
          verifyDiffBranches[0] = selection.verifyWorkspaceBranch;
          return selection;
        }),
        pipeline.selectAppBicep(entry, repo, data.head).then((selection) => {
          verifyDiffBranches[1] = selection.verifyWorkspaceBranch;
          return selection;
        })
      ]);
      if (baseResult.status === "rejected") throw baseResult.reason;
      if (headResult.status === "rejected") throw headResult.reason;
      const baseSelection = baseResult.value;
      const headSelection = headResult.value;

      // The selections were awaited, so a newer comparison may now own the
      // fencing state for these branches. Writing to it from here would clear
      // or overwrite that comparison's attempt and could either reject its
      // legitimate failure report as stale or promote an abandoned handoff.
      if (!isCurrentRequest()) return json(409, STALE_PAYLOAD);

      // Source changes or an explicit retry can release a concluded failure.
      // This runs before the both-missing check so a half-modeled comparison
      // still frees the missing side when that branch has moved.
      const sourceChecks = await Promise.all([
        reconcileAppModelAuthoringFailure(
          state,
          repo,
          data.base,
          () => dependencies.readBranchSourceRevision(entry, repo, data.base),
          isCurrentRequest,
          { userRequested: data.retryModeling === true }
        ),
        reconcileAppModelAuthoringFailure(
          state,
          repo,
          data.head,
          () => dependencies.readBranchSourceRevision(entry, repo, data.head),
          isCurrentRequest,
          { userRequested: data.retryModeling === true }
        )
      ]);
      if (!isCurrentRequest()) return json(409, STALE_PAYLOAD);

      if (!baseSelection.content && !headSelection.content) {
        if (progressHandle.record.graphProgressHandoffFailure)
          return json(200, {
            error: progressHandle.record.graphProgressHandoffFailure,
            repo
          });
        addEvent(
          "checking_model",
          "succeeded",
          "Neither branch contains an application model."
        );
        addEvent(
          "creating_model",
          "running",
          "Copilot is creating .radius/app.bicep with the Radius app-model skill."
        );
        // A permanent failure on EITHER side ends the diff's wait. Both sides
        // are missing to have reached here, and both models are produced by the
        // one handoff that just failed permanently, so a failure recorded
        // against either branch says the comparison's request failed. Waiting
        // for both to be reported would also be self-defeating: the next render
        // would hand off again, mint fresh tokens for both branches, and
        // invalidate the failure already on record — the loop this closes.
        const authoringFailure =
          appModelAuthoringFailure(state, repo, data.base) ??
          appModelAuthoringFailure(state, repo, data.head);
        if (authoringFailure) {
          const detail = appModelAuthoringFailureDetail(
            authoringFailure,
            sourceChecks.some((check) => check === "unavailable")
          );
          addEvent("creating_model", "failed", detail);
          return json(200, {
            error: detail,
            modelingFailed: true,
            appModelAuthoringFailed: true,
            repo
          });
        }
        const diffRefusal = await diffAppBicepRefusalReason(
          entry,
          repo,
          data.base,
          data.head
        );
        if (diffRefusal) {
          addEvent("creating_model", "failed", diffRefusal);
          return json(200, {
            error: diffRefusal,
            appBicepUnsupported: true,
            repo
          });
        }
        // Re-checked after the refusal probe: the handoff mints the attempt
        // tokens that fence both branches, so a superseded request must not
        // start one and overwrite the current comparison's attempt. The handoff
        // keeps probing and waiting after this response is written, through the
        // page's next automatic polls, so it ends only on a selection change.
        if (!isCurrentRequest()) return json(409, STALE_PAYLOAD);
        if (progressHandle.record.graphProgressHandoffFailure)
          return json(200, {
            error: progressHandle.record.graphProgressHandoffFailure,
            repo
          });
        // The diff never authors a model. It sets the flag only because the
        // runtime is what classifies a missing-model request: for a diff it
        // always refuses it as a read-only selection, and onFailure turns that
        // refusal into the diff's error. Without the flag the runtime returns
        // silently and the diff would wait until its timeout instead.
        dependencies.triggerAppBicepHandoff(
          entry,
          repo,
          [data.base, data.head],
          {
            page: "graph-diff",
            progressView: "diff",
            isCurrent: isCurrentSelection,
            onFailure: recordHandoffFailure(progressHandle, isCurrentSelection),
            authorMissingModel: true
          }
        );
        // No `branch` key here, unlike the other two routes: the diff spans two.
        return json(200, {
          error: GENERATING_APP_BICEP_MESSAGE,
          needsAppBicep: true,
          repo
        });
      }
      // A model that arrived retires the failure recorded for its own branch,
      // exactly as the single-branch routes do for theirs.
      delete progressHandle.record.graphProgressHandoffFailure;
      if (baseSelection.content) {
        clearAppModelAuthoringFailure(state, repo, data.base);
      }
      if (headSelection.content) {
        clearAppModelAuthoringFailure(state, repo, data.head);
      }
      if (modelCreationIsRunning(progressHandle.record)) {
        addEvent(
          "creating_model",
          "succeeded",
          "Copilot created .radius/app.bicep."
        );
      }
      addEvent(
        "checking_model",
        "succeeded",
        "Found application model content to compare."
      );
      // Reported for both branches even when only one carries a model: the
      // runtime classifies each side and stays silent about the missing one,
      // which the diff renders as an added or removed application.
      dependencies.triggerAppBicepHandoff(entry, repo, [data.base, data.head], {
        page: "graph-diff",
        progressView: "diff",
        isCurrent: isCurrentSelection
      });

      const baseSource = graphSourceForSelection(
        baseSelection,
        repo,
        data.base
      );
      const headSource = graphSourceForSelection(
        headSelection,
        repo,
        data.head
      );
      let compilingSide: "base" | "head" = "base";
      const graph = createGraphOrchestrator<
        CanvasGraphResource,
        CanvasGraphResource[]
      >({
        stage: async (selected) => {
          const side = selected.source === baseSource.source ? "base" : "head";
          const selection = side === "base" ? baseSelection : headSelection;
          const staged = await pipeline.stageArtifacts({
            entry,
            selection,
            repo,
            branch: side === "base" ? data.base : data.head
          });
          return graphArtifactHandle(staged, () =>
            pipeline.discardStagedArtifacts(staged)
          );
        },
        compile: async (_content, _definitionPath, options) => {
          const branch = compilingSide === "base" ? data.base : data.head;
          const resources = await compileResources(
            {
              selection:
                compilingSide === "base" ? baseSelection : headSelection,
              staged: { dir: options.radArtifactsDir, remote: false }
            },
            { repo, branch }
          );
          addEvent(
            compilingSide === "base" ?
              "building_base_graph"
            : "building_head_graph",
            "succeeded",
            `Built ${resources.length} resource(s) from ${branch}.`
          );
          return resources;
        },
        diff: (base, head) => {
          const resources = dependencies.computeGraphDiff(base, head);
          addEvent(
            "comparing_graphs",
            "succeeded",
            `Compared ${resources.length} resource(s).`
          );
          return resources;
        },
        diagnostic: (message) =>
          dependencies.logError(`[radius graph] ${message}`)
      });
      const compared = await graph.compare(baseSource, headSource, {
        checkCancelled: () => {
          if (!isCurrentRequest()) throw new GraphRequestSuperseded();
        },
        onPhase: (phase, side) => {
          if (phase === "compiling" && side) {
            compilingSide = side;
            addEvent(
              side === "base" ? "building_base_graph" : "building_head_graph",
              "running",
              `Building the graph for ${side === "base" ? data.base : data.head}.`
            );
          }
          if (phase === "comparing")
            addEvent(
              "comparing_graphs",
              "running",
              `Comparing ${data.base} with ${data.head}.`
            );
        }
      });
      if (
        !(await ownsWorkspaceGraphOutput(
          isCurrentRequest,
          baseSelection.verifyWorkspaceBranch,
          headSelection.verifyWorkspaceBranch
        )) ||
        !isCurrentRequest()
      )
        throw new GraphRequestSuperseded();
      if (compared.status === "definitions-absent")
        return json(200, {
          error: GENERATING_APP_BICEP_MESSAGE,
          needsAppBicep: true,
          repo
        });
      const diffResources = compared.diff;
      addEvent(
        "rendering_graph",
        "running",
        "Laying out and rendering the graph diff."
      );

      if (sourceRefContext) {
        // Equivalent mutant, as in load-graph: retained verbatim, unreachable.
        if (
          !dependencies.setSourceRefResources(
            entry,
            "diff",
            diffResources,
            {
              repo,
              baseBranch: data.base,
              headBranch: data.head
            },
            sourceRefContext.token
          )
        ) {
          return json(409, STALE_PAYLOAD);
        }
        state.diffBaseGenerated = false;
        state.diffHeadGenerated = false;
        state.page = "graphDiff";
        state.activeGraphView = "diff";
        delete state.diffError;
      }
      addEvent("rendering_graph", "succeeded", "Rendered the graph diff.");
      dependencies.clearGraphRepairAttempt(entry, "diff");

      const resourcesChanged =
        JSON.stringify(previousDiffResources) !== JSON.stringify(diffResources);
      const selectionChanged =
        previousDiffSelection.repo !== repo ||
        previousDiffSelection.base !== data.base ||
        previousDiffSelection.head !== data.head;
      const refreshed =
        data.refresh === true && !resourcesChanged && !selectionChanged;
      return json(200, {
        message: `Comparing ${data.base} → ${data.head}`,
        reload: !refreshed,
        ...(refreshed ? { refreshed: true } : {})
      });
    };
    return await settleWorkflow(run, {
      stagedArtifacts,
      state: () => activeState,
      progressHandle: () => activeProgressHandle,
      errorOwner: () =>
        ownsDiffRequest ?
          { isCurrent: ownsDiffRequest, verifyBranches: verifyDiffBranches }
        : undefined,
      onError: (error) => {
        // The entry is re-read rather than reused: the failure may have
        // happened before one was ever resolved.
        const entry = dependencies.readInstanceEntry(instanceId);
        if (
          entry &&
          activeProgressHandle !== undefined &&
          isCurrentGraphProgress(entry.state, activeProgressHandle) &&
          dependencies.isCurrentSourceRefToken(
            entry.state,
            "diff",
            sourceRefContext?.token || ""
          )
        ) {
          entry.state.diffError = error;
          failRunningGraphEvent(entry.state, activeProgressHandle, error);
        }
      },
      repair: () =>
        activeRepair ?
          {
            entry: activeRepair.entry,
            request: {
              view: "diff",
              repo: activeRepair.repo,
              branches: [activeRepair.base, activeRepair.head]
            }
          }
        : undefined,
      shouldRepair: () => {
        const entry = dependencies.readInstanceEntry(instanceId);
        return (
          entry !== undefined &&
          activeProgressHandle !== undefined &&
          isCurrentGraphProgress(entry.state, activeProgressHandle) &&
          dependencies.isCurrentSourceRefToken(
            entry.state,
            "diff",
            sourceRefContext?.token || ""
          )
        );
      },
      modelingTarget: () => ({
        repo: activeRepair?.repo || "",
        branches: activeRepair ? [activeRepair.base, activeRepair.head] : []
      })
    });
  }

  return { loadGraph, planGraph, diffBranches };
}
