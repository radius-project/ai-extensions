import { requireBrowserFunction } from "../globals.js";
import { asGraphController } from "../graph/surface.js";
import { clearGraphProgress, createGraphProgress } from "../graph/progress.js";
import {
  githubRepositoryUrl,
  parseGraphResources
} from "@radius-project/react-graph/presentation";
import { beginEntry, NOOP_TEARDOWN } from "../lifecycle.js";
import {
  isRecord,
  readArray,
  readBoolean,
  readNumber,
  readString
} from "../json.js";
import type { GraphProgressView } from "../graph/progress.js";
import {
  loadModeledEnvState,
  MODELED_ENV_UNAVAILABLE_TITLE,
  modeledHintText,
  modeledPrimaryAction,
  populateApplications,
  populateBranches
} from "../repositories.js";
import type { BrowserTeardown, ScopeTimer } from "../lifecycle.js";
import type {
  GraphOptions,
  GraphResource
} from "@radius-project/react-graph/presentation";
import type { GraphController } from "../graph/surface.js";
import type { AbortHandle, BrowserContext } from "../ports.js";
import { readPageState } from "./state.js";
import {
  showGraphModelingFailure,
  unsupportedGraphModelMessage
} from "./graph-modeling-failure.js";
import { WORKSPACE_MODEL_CHANGED_EVENT } from "../heartbeat.js";
import { watchForModelArrival } from "./model-arrival-watch.js";
import type { ModelArrivalWatch } from "./model-arrival-watch.js";
import { GRAPH_SAVE_WARNING_ID } from "../../graph-save-warning.js";
import { GRAPH_PAGE_STATE_ID } from "../../pages/browser-state-ids.js";

const ENTRY_KEY = "graph-page";
export { GRAPH_PAGE_STATE_ID };
// The wait between `needsAppBicep` polls, by attempt. Copilot usually finishes
// authoring `.radius/app.bicep` within the first few seconds, so the first polls
// are cheap and fast and only a long-running model generation settles onto the
// unchanged 10s steady-state interval. A single fixed delay made the common
// case pay the worst case: the model was already on disk while the page sat
// idle.
export const GRAPH_RETRY_SCHEDULE_MS: readonly number[] = Object.freeze([
  300, 1_000, 2_000, 5_000, 10_000
]);
// The last entry of the schedule, which every attempt past its end reuses.
export const GRAPH_RETRY_MAX_MS =
  GRAPH_RETRY_SCHEDULE_MS[GRAPH_RETRY_SCHEDULE_MS.length - 1];
export const GRAPH_PROGRESS_MS = 800;

// The delay before the `attempt`-th (0-based) `needsAppBicep` retry. Attempts
// past the end of the schedule hold at its last entry, so polling never stops
// and never grows without bound.
export function graphRetryDelayMs(attempt: number): number {
  return GRAPH_RETRY_SCHEDULE_MS[
    Math.min(attempt, GRAPH_RETRY_SCHEDULE_MS.length - 1)
  ];
}
// After a failure the primary button becomes the retry control. The graph
// surface carries the diagnostic; this only explains the changed control.
export const GRAPH_RETRY_LABEL = "Refresh";
export const GRAPH_RETRY_TITLE =
  "Plan Deployment is unavailable until the application model compiles. Click Refresh to try again.";
export const GRAPH_RETRY_HINT =
  ' Deployment planning is unavailable until the application model compiles. To try again, click "Refresh".';
// When the branch has no model, the same control starts modeling instead. The
// canvas never starts it on its own.
export const GRAPH_GENERATE_LABEL = "Generate model";
export const GRAPH_GENERATE_TITLE =
  "Plan Deployment is unavailable until the branch has an application model. Click Generate model to create one with Copilot.";
export const GRAPH_GENERATE_HINT =
  ' Deployment planning is unavailable until the branch has an application model. To create one with Copilot, click "Generate model".';

interface GraphPageState {
  repo: string;
  branch: string;
  resources: GraphResource[];
  loaded: boolean;
  localSource: boolean;
  followWorkspaceBranch: boolean;
}

function parseState(context: BrowserContext): GraphPageState {
  const state = readPageState(context, GRAPH_PAGE_STATE_ID);
  return {
    repo: readString(state, "repo"),
    branch: readString(state, "branch") || "main",
    resources: parseGraphResources(readArray(state, "resources")),
    loaded: readBoolean(state, "loaded"),
    localSource: readBoolean(state, "localSource"),
    followWorkspaceBranch: readBoolean(state, "followWorkspaceBranch")
  };
}

function statusElement(context: BrowserContext) {
  return (
    context.dom.byId("graph-status") ?? context.dom.byId("graph-refresh-status")
  );
}

function showStatus(
  context: BrowserContext,
  message: string,
  tone: "info" | "error"
): void {
  const status = statusElement(context);
  if (!status) return;
  status.style.display = "";
  status.className = `status ${tone}`;
  status.textContent = message;
}

export function initializeGraphPage(
  context: BrowserContext,
  globalScope: unknown
): BrowserTeardown {
  if (!context.dom.byId(GRAPH_PAGE_STATE_ID)) return NOOP_TEARDOWN;
  const page = parseState(context);
  const branchSelect = context.dom.selectById("graph-branch");
  const button = context.dom.inputById("deploy-app-btn");
  // Offers Refresh after a failure while the primary button stays Create
  // Environment, a prerequisite the model cannot invalidate.
  const modelingRefresh = context.dom.inputById("modeling-refresh");
  const hint = context.dom.byId("modeled-subtitle-hint");
  const renderGraph = requireBrowserFunction(globalScope, "radiusRenderGraph");
  const setLoading = requireBrowserFunction(
    globalScope,
    "radiusSetGraphLoading"
  );
  const setError = requireBrowserFunction(globalScope, "radiusSetGraphError");
  // What the primary button currently offers in place of its own action:
  // Refresh after a failure, or Generate model when the branch has no model.
  // Cleared by a ready model or a new branch selection.
  let retryControl: "refresh" | "generate" | null = null;
  let showingRetry = false;
  let requestActive = false;
  // Whether the selected branch's model has compiled. It starts pending even
  // for a server-rendered graph, because that page immediately re-requests the
  // graph and the refresh decides the real state.
  let modelState: "pending" | "ready" | "failed" = "pending";

  // Keep the primary button in step with the compile state. The server renders
  // the button without a mode and loadModeledEnvState assigns "plan" later, so
  // the two inputs settle in either order; re-applying both here is what stops
  // a late environment listing from leaving a compiled model unplannable. The
  // create-env and unavailable modes own their own enablement, except while
  // the button offers Refresh after a failure.
  const syncPrimaryButton = (): void => {
    if (!button) return;
    const mode = button.dataset.mode;
    const generate = retryControl === "generate";
    const label = generate ? GRAPH_GENERATE_LABEL : GRAPH_RETRY_LABEL;
    if (modelingRefresh) {
      modelingRefresh.hidden = retryControl === null || mode !== "create-env";
      modelingRefresh.disabled = requestActive;
      modelingRefresh.textContent = label;
    }
    if (retryControl !== null && mode !== "create-env") {
      showingRetry = true;
      button.textContent = label;
      button.disabled = requestActive;
      button.setAttribute(
        "title",
        generate ? GRAPH_GENERATE_TITLE : GRAPH_RETRY_TITLE
      );
      if (hint)
        hint.textContent = generate ? GRAPH_GENERATE_HINT : GRAPH_RETRY_HINT;
      return;
    }
    if (showingRetry) {
      showingRetry = false;
      button.removeAttribute("title");
      if (hint) hint.textContent = modeledHintText(mode);
      if (mode !== "create-env") button.textContent = "Plan Deployment";
      if (mode === "unavailable") {
        button.disabled = true;
        button.setAttribute("title", MODELED_ENV_UNAVAILABLE_TITLE);
      }
    }
    if (mode === "create-env" || mode === "unavailable") return;
    const branch = branchSelect ? branchSelect.value : page.branch;
    button.disabled = modelState !== "ready" || !branch;
    button.removeAttribute("title");
  };
  // Report a failure once, on the graph surface. The surface owns the content
  // area, so writing there also clears whatever loading state was showing.
  const showFailure = (message: string): void => {
    retryControl = "refresh";
    syncPrimaryButton();
    showGraphModelingFailure(context, setError, message, {
      containerId: "graph-container",
      statusIds: ["graph-status", "graph-refresh-status"],
      staleContentIds: ["graph-guidance"]
    });
  };
  const entry = beginEntry(context, ENTRY_KEY);
  if (!entry) return NOOP_TEARDOWN;
  let hasLoadedGraph = page.loaded;
  let generation = 0;
  let branchSelectionGeneration = 0;
  let retry: ScopeTimer | null = null;
  // How many `needsAppBicep` retries the current wait has already scheduled.
  // Each wait owns its own counter and resets when a fresh (non-continuing)
  // request starts it, so a later wait never inherits a previous one's backoff.
  let loadRetryAttempt = 0;
  let progress: ScopeTimer | null = null;
  let requestAbort: AbortHandle | null = null;
  let controller: GraphController | null = null;
  let progressView: GraphProgressView | null = null;
  let renderedOptions: GraphOptions | null = null;
  let followWorkspaceBranch = page.followWorkspaceBranch;
  let graphFromWorkspace = page.localSource;
  let refreshLoadedGraph: (() => void) | null = null;
  let modelWatch: ModelArrivalWatch | null = null;

  // Nothing failed: the branch has no model and nobody asked for one. Clear the
  // surface and offer to generate it. Keep checking quietly, so a model saved
  // from chat still loads.
  const showModelMissing = (message: string): void => {
    // No graph is on screen until a load succeeds, so the quiet check alone
    // follows the model's arrival and one save never starts two builds.
    hasLoadedGraph = false;
    modelWatch?.cancel();
    modelWatch = watchForModelArrival(context, entry, {
      repo: page.repo,
      branch: currentBranch(),
      followWorkspaceBranch,
      onChange: () => {
        modelWatch = null;
        stopRequest();
        load();
      }
    });
    modelState = "failed";
    retryControl = "generate";
    syncPrimaryButton();
    controller?.destroy();
    controller = null;
    const wrapper = context.dom.byId("graph-container-wrapper");
    if (wrapper) wrapper.innerHTML = '<div id="graph-container"></div>';
    showStatus(context, message, "info");
  };

  const stopProgress = (): void => {
    if (progress !== null) entry.cancel(progress);
    progress = null;
    progressView?.stop();
    progressView = null;
    // The page states a terminal outcome on the graph surface, so a frozen
    // panel left underneath would repeat it as a second box.
    clearGraphProgress(context);
  };

  // Start reporting progress for one build. The loading surface must already be
  // mounted so the panel has its host element.
  //
  // A missing app.bicep is answered by re-issuing the request until Copilot has
  // written the file, so those retries continue the same panel: the elapsed
  // clock measures the whole wait and the stages already reported stay on
  // screen, instead of the panel being rebuilt and flashing the same first line
  // every retry.
  const startProgress = (
    requestGeneration: number,
    detail: string,
    options: { readonly continuing?: boolean } = {}
  ): void => {
    if (progress !== null) entry.cancel(progress);
    progress = null;
    const continued = options.continuing ? progressView : null;
    let view: GraphProgressView;
    if (continued) {
      // The loading surface was remounted, so the retained panel has to draw
      // itself into the new host.
      continued.remount();
      view = continued;
    } else {
      progressView?.stop();
      view = createGraphProgress(context, entry, {
        initial: {
          sequence: 0,
          stage: "checking_model",
          state: "running",
          detail
        }
      });
      progressView = view;
    }
    progress = entry.every(GRAPH_PROGRESS_MS, () =>
      pollProgress(requestGeneration, view)
    );
    // Poll once immediately rather than waiting a full interval. A build that is
    // already in flight — one this page did not start, or one it started before
    // the user navigated away — is adopted straight away instead of showing an
    // empty panel reading 0:00 until the first tick.
    pollProgress(requestGeneration, view);
  };

  const stopRequest = (): void => {
    modelWatch?.cancel();
    modelWatch = null;
    generation++;
    requestAbort?.abort();
    requestAbort = null;
    requestActive = false;
    if (retry !== null) entry.cancel(retry);
    retry = null;
    stopProgress();
  };

  // A live controller keeps the options it was rendered with, so changed
  // provenance or branch only takes effect through a fresh render.
  const carriesOptions = (options: GraphOptions): boolean =>
    renderedOptions !== null &&
    renderedOptions.repoUrl === options.repoUrl &&
    renderedOptions.branch === options.branch &&
    renderedOptions.localSource === options.localSource;

  const renderOrUpdate = (
    resources: GraphResource[],
    options: GraphOptions
  ): void => {
    if (controller) {
      if (carriesOptions(options)) {
        const updated = controller.update(resources);
        if (updated) {
          controller = updated;
          return;
        }
      }
      controller.destroy();
    }
    controller = asGraphController(
      renderGraph("graph-container", resources, options)
    );
    renderedOptions = options;
  };

  // The server recomputes provenance per request, so a response that reports it
  // wins over the value serialized into the initial page render.
  const recordSourceProvenance = (payload: unknown): boolean => {
    if (isRecord(payload) && typeof payload.fromWorkspace === "boolean") {
      graphFromWorkspace = payload.fromWorkspace;
    }
    return graphFromWorkspace;
  };
  const showSaveWarning = (message: string): void => {
    const warning = context.dom.byId(GRAPH_SAVE_WARNING_ID);
    if (warning && warning.textContent !== message)
      warning.textContent = message;
  };

  const showGuidance = (): void => {
    const guidance = context.dom.byId("graph-guidance");
    if (guidance) guidance.style.display = "";
  };

  const showLoadedGraph = (notice: string): void => {
    const wrapper = context.dom.byId("graph-container-wrapper");
    if (wrapper) {
      const container = context.dom.createElement("div");
      container.id = "graph-container";
      const hint = context.dom.createElement("div");
      hint.id = "graph-guidance";
      hint.setAttribute(
        "style",
        "margin-top:8px; font-size:12px; color:var(--rad-text-tertiary);"
      );
      hint.textContent = "Click a node to view source code links.";
      wrapper.replaceChildren(container, hint);
    }
    showGuidance();
    showStatus(context, notice || "Application graph ready.", "info");
    const status = statusElement(context);
    if (status && !notice) status.style.display = "none";
  };

  const pollProgress = (
    requestGeneration: number,
    view: GraphProgressView
  ): void => {
    void context.net
      .fetch("/api/progress?view=graph")
      .then((response) => response.json())
      .then((payload) => {
        if (!entry.active || requestGeneration !== generation) return;
        const events = readArray(payload, "events");
        if (events.length > 0) {
          view.sync(
            events,
            readNumber(payload, "generation") ?? 0,
            readNumber(payload, "elapsedMs")
          );
          return;
        }
        // Workflows that report no typed stages still append diagnostic prose,
        // so that path stays readable instead of showing an empty panel.
        const messages = readArray(payload, "messages").filter(
          (message): message is string => typeof message === "string"
        );
        const latest = messages.at(-1);
        if (latest) showStatus(context, latest, "info");
      })
      .catch((error: unknown) => {
        if (!entry.active || requestGeneration !== generation) return;
        context.logger.error("Radius graph progress request failed.", error);
      });
  };

  // The selector is the live source of the branch on screen; the serialized
  // page branch is only the starting point.
  const currentBranch = (): string => branchSelect?.value.trim() || page.branch;

  const load = (
    options: {
      readonly continuing?: boolean;
      readonly userRetry?: boolean;
      // The retry is Generate model rather than Refresh.
      readonly generate?: boolean;
    } = {}
  ): void => {
    if (requestActive || !entry.active) return;
    const branch = currentBranch();
    if (!page.repo || !branch) {
      showStatus(
        context,
        "Select a branch to generate the application graph.",
        "info"
      );
      return;
    }
    requestActive = true;
    syncPrimaryButton();
    if (!options.continuing) loadRetryAttempt = 0;
    const requestGeneration = ++generation;
    requestAbort = context.net.createAbort();
    controller?.destroy();
    controller = null;
    const wrapper = context.dom.byId("graph-container-wrapper");
    if (wrapper) {
      wrapper.innerHTML = '<div id="graph-container"></div>';
    }
    setLoading("graph-container");
    // Automatic retries continue the same wait. Keep its status text stable
    // instead of flashing "Checking…" before every response restores the
    // generating message.
    if (!options.continuing) {
      showStatus(
        context,
        "Checking the selected branch for .radius/app.bicep…",
        "info"
      );
    }
    startProgress(
      requestGeneration,
      "Checking the selected branch for .radius/app.bicep…",
      { continuing: options.continuing }
    );
    void context.net
      .fetch("/api/load-graph", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repo: page.repo,
          branch,
          followWorkspaceBranch,
          restartWait: options.continuing !== true,
          ...(options.generate ? { generateModel: true }
          : options.userRetry ? { retryModeling: true }
          : {})
        }),
        signal: requestAbort?.signal
      })
      .then((response) => response.json())
      .then((payload) => {
        if (requestGeneration !== generation) return;
        if (readBoolean(payload, "stale")) {
          stopProgress();
          if (wrapper) wrapper.innerHTML = "";
          showStatus(context, "The graph request was superseded.", "info");
          return;
        }
        const resolvedBranch = readString(payload, "resolvedBranch");
        if (resolvedBranch && resolvedBranch !== branch) {
          context.nav.reload();
          return;
        }
        if (isRecord(payload) && Array.isArray(payload.resources)) {
          showSaveWarning(readString(payload, "saveWarning"));
          modelState = "ready";
          const stopped = readString(payload, "authoringStopped");
          retryControl = stopped ? "refresh" : null;
          syncPrimaryButton();
          stopProgress();
          showLoadedGraph(stopped);
          renderOrUpdate(parseGraphResources(payload.resources), {
            repoUrl: githubRepositoryUrl(page.repo),
            branch,
            localSource: recordSourceProvenance(payload)
          });
          hasLoadedGraph = true;
          return;
        }
        // The work continues off-page while Copilot authors the model, so the
        // panel keeps running rather than being torn down and rebuilt. The
        // server owns how long that wait may last and drops `needsAppBicep`
        // when it expires, which lands the answer on the error path below.
        if (readBoolean(payload, "needsAppBicep")) {
          // The requested run is under way, so stop offering to start it.
          if (retryControl === "generate") retryControl = null;
          showStatus(
            context,
            "Copilot is generating .radius/app.bicep with the Radius app-model skill…",
            "info"
          );
          retry = entry.after(graphRetryDelayMs(loadRetryAttempt++), () => {
            retry = null;
            load({ continuing: true });
          });
          return;
        }
        const missing = readString(payload, "modelMissing");
        if (missing) {
          stopProgress();
          showModelMissing(missing);
          return;
        }
        const error = readString(payload, "error");
        const unsupported = unsupportedGraphModelMessage(payload);
        stopProgress();
        if (error || unsupported) {
          if (readBoolean(payload, "modelingFailed") || unsupported !== null) {
            modelState = "failed";
            syncPrimaryButton();
          }
          showFailure(unsupported || error);
        } else {
          showFailure(
            "The application graph response did not include any resources."
          );
        }
      })
      .catch((error: unknown) => {
        if (!entry.active || requestGeneration !== generation) return;
        const message = "Failed to generate the application graph.";
        stopProgress();
        context.logger.error("Radius graph request failed.", error);
        showFailure(message);
      })
      .then(() => {
        if (requestGeneration === generation) {
          requestActive = false;
          requestAbort = null;
          syncPrimaryButton();
          if (options.userRetry) {
            const control =
              modelingRefresh && !modelingRefresh.hidden ?
                modelingRefresh
              : button;
            if (control && !control.disabled) control.focus();
          }
        }
      });
  };

  if (branchSelect) {
    entry.on(branchSelect, "change", () => {
      branchSelectionGeneration++;
      followWorkspaceBranch = false;
      showSaveWarning("");
      stopRequest();
      modelState = "pending";
      retryControl = null;
      syncPrimaryButton();
      if (branchSelect.value) {
        load();
      }
    });
  }
  if (button) {
    entry.on(button, "click", () => {
      if (!showingRetry) {
        modeledPrimaryAction(context, button);
        return;
      }
      if (button.disabled) return;
      const generate = retryControl === "generate";
      stopRequest();
      load({ userRetry: true, generate });
    });
  }
  if (modelingRefresh) {
    entry.on(modelingRefresh, "click", () => {
      if (modelingRefresh.disabled || modelingRefresh.hidden) return;
      const generate = retryControl === "generate";
      stopRequest();
      load({ userRetry: true, generate });
    });
  }

  if (page.loaded) {
    modelState = "pending";
    syncPrimaryButton();
    const graphOptions: GraphOptions = {
      repoUrl: githubRepositoryUrl(page.repo),
      branch: page.branch,
      localSource: page.localSource
    };
    renderOrUpdate(page.resources, graphOptions);
    // Refreshing a preloaded graph keeps the rendered nodes on screen, so the
    // retrying paths below re-enter this request rather than `load`, which
    // blanks the container before it fetches. Only the first request restarts
    // the server-side wait; the polls that continue it must not, or the wait
    // would never age out.
    let refreshRetryAttempt = 0;
    const refresh = (options: { readonly continuing?: boolean } = {}): void => {
      if (!options.continuing) refreshRetryAttempt = 0;
      const refreshGeneration = ++generation;
      requestAbort = context.net.createAbort();
      void context.net
        .fetch("/api/load-graph", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            repo: page.repo,
            branch: page.branch,
            followWorkspaceBranch,
            refresh: true,
            restartWait: options.continuing !== true
          }),
          signal: requestAbort?.signal
        })
        .then((response) => response.json())
        .then((payload) => {
          if (refreshGeneration !== generation) return;
          if (readBoolean(payload, "stale")) {
            stopProgress();
            return;
          }
          const resolvedBranch = readString(payload, "resolvedBranch");
          if (resolvedBranch && resolvedBranch !== page.branch) {
            context.nav.reload();
            return;
          }
          if (isRecord(payload) && Array.isArray(payload.resources)) {
            showSaveWarning(readString(payload, "saveWarning"));
            modelState = "ready";
            const stopped = readString(payload, "authoringStopped");
            retryControl = stopped ? "refresh" : null;
            syncPrimaryButton();
            stopProgress();
            showStatus(context, stopped || "Application graph ready.", "info");
            renderOrUpdate(parseGraphResources(payload.resources), {
              ...graphOptions,
              localSource: recordSourceProvenance(payload)
            });
            showGuidance();
            return;
          }
          const missing = readString(payload, "modelMissing");
          const unsupported = unsupportedGraphModelMessage(payload);
          if (missing) {
            stopProgress();
            showModelMissing(missing);
          } else if (unsupported) {
            modelState = "failed";
            syncPrimaryButton();
            stopProgress();
            showFailure(
              `Unable to refresh the application graph: ${unsupported}`
            );
          } else if (readBoolean(payload, "needsAppBicep")) {
            // A preloaded graph refresh can discover that the model disappeared
            // just like the initial load can. The server owns how long that wait
            // may last and drops `needsAppBicep` when it expires, which lands the
            // answer on the error path below.
            showStatus(
              context,
              "Copilot is rebuilding the application graph from .radius/app.bicep with the Radius app-model skill.",
              "info"
            );
            retry = entry.after(
              graphRetryDelayMs(refreshRetryAttempt++),
              () => {
                retry = null;
                refresh({ continuing: true });
              }
            );
          } else {
            const error = readString(payload, "error");
            if (error) {
              if (readBoolean(payload, "modelingFailed")) {
                modelState = "failed";
                retryControl = "refresh";
                syncPrimaryButton();
              }
              showStatus(
                context,
                `Unable to refresh the application graph: ${error}`,
                "error"
              );
            } else {
              showStatus(
                context,
                "Unable to refresh the application graph: the response did not include any resources.",
                "error"
              );
            }
          }
        })
        .catch((error: unknown) => {
          if (!entry.active || refreshGeneration !== generation) return;
          context.logger.error("Radius graph refresh failed.", error);
          showStatus(
            context,
            "Unable to refresh the application graph.",
            "error"
          );
        })
        .then(() => {
          if (refreshGeneration === generation) requestAbort = null;
        });
    };
    refreshLoadedGraph = refresh;
    refresh();
  }
  entry.on(context.dom.document, WORKSPACE_MODEL_CHANGED_EVENT, () => {
    if (!graphFromWorkspace || !hasLoadedGraph) return;
    stopRequest();
    // The preloaded refresh closure is pinned to the branch the page was
    // rendered with. Once the selection has moved on, only `load` targets the
    // branch that is actually on screen.
    const selectedBranch = currentBranch();
    if (refreshLoadedGraph && selectedBranch === page.branch) {
      refreshLoadedGraph();
    } else {
      load();
    }
  });
  void populateApplications(context, page.repo, "graph-app");
  const branchListingGeneration = branchSelectionGeneration;
  void populateBranches(
    context,
    ["graph-branch"],
    page.repo,
    [page.branch],
    () => entry.active && branchSelectionGeneration === branchListingGeneration
  )
    .then(() => {
      // A preloaded page already started its own refresh.
      if (
        !entry.active ||
        page.loaded ||
        hasLoadedGraph ||
        !branchSelect?.value
      )
        return;
      syncPrimaryButton();
      load();
    })
    .catch((error: unknown) => {
      if (
        !entry.active ||
        branchSelectionGeneration !== branchListingGeneration
      ) {
        return;
      }
      context.logger.error("Radius could not load graph branches.", error);
      showStatus(context, "Unable to load branches.", "error");
    });
  void loadModeledEnvState(context, page.repo, () => entry.active).then(() => {
    if (entry.active) syncPrimaryButton();
  });

  entry.onTeardown(() => {
    stopRequest();
    controller?.destroy();
    controller = null;
  });
  return () => entry.teardown();
}
