import { optionalBrowserFunction, requireBrowserFunction } from "../globals.js";
import { loadCleanupDetails } from "../deployment-cleanup.js";
import { asGraphController } from "../graph/surface.js";
import { createGraphProgress } from "../graph/progress.js";
import {
  githubRepositoryUrl,
  parseGraphResources
} from "@radius-project/react-graph/presentation";
import { createEnvironmentConfirmDialog } from "../environment/confirm-dialog.js";
import { deletionInventoryResources } from "../deletion-inventory.js";
import {
  DELETE_FAILED_STATUS,
  FORCE_DELETE_ORPHAN_NOTICE,
  forceDeletePrompt,
  probeDeleteConflict
} from "../force-delete.js";
import { beginEntry, NOOP_TEARDOWN } from "../lifecycle.js";
import { queryValue } from "../query.js";
import {
  isCallable,
  isRecord,
  readArray,
  readNumber,
  readString,
  readStringArray
} from "../json.js";
import {
  applyDeployedEnvState,
  buildEnvironmentOptions,
  createDeployedState,
  deployDeployedApp,
  parseApplicationListing,
  parseDeploymentListing,
  parseDeploymentDiagnostics,
  parseEnvironmentListing
} from "../repositories.js";
import type { BrowserTeardown, ScopeTimer } from "../lifecycle.js";
import type { GraphController } from "../graph/surface.js";
import type { GraphProgressView } from "../graph/progress.js";
import type { AbortHandle, BrowserContext, DomInputElement } from "../ports.js";
import type { DeploymentInfo, EnvironmentProviders } from "../repositories.js";
import { readPageState } from "./state.js";
import { DEPLOYED_GRAPH_STATE_ID } from "../../pages/browser-state-ids.js";

const ENTRY_KEY = "deployed-graph-page";
export const DEPLOYED_GRAPH_POLL_MS = 15_000;
export const DEPLOYED_PROGRESS_STEPS_ID = "deployed-progress-steps";
export const DEPLOYED_STATE_POLL_MS = 4_000;
export const DEPLOYED_LOG_POLL_MS = 1_500;
// A deploy or delete that creates or removes managed cloud resources can run
// for many minutes, so the page follows a pending or deleting deployment for as
// long as the Deployments page does. Each check can rebuild the deployment
// listing from GitHub, so after the first minutes the checks slow down to one
// a minute.
export const DEPLOYED_STATE_POLL_FAST_WINDOW_MS = 2 * 60 * 1000;
export const DEPLOYED_STATE_POLL_SLOW_MS = 60_000;
export const DEPLOYED_STATE_POLL_MAX_MS = 30 * 60 * 1000;

interface DeployedPageState {
  repo: string;
  branch: string;
  graphBranch: string;
  provider: string;
  mutationNonce: string;
}

interface DeploymentState {
  app: string;
  environment: string;
  status: string;
}

interface DeleteDialog {
  open(
    application: string,
    environment: string,
    resources?: readonly unknown[]
  ): void;
  teardown?: () => void;
}

function asDeleteDialog(value: unknown): DeleteDialog | null {
  if (!isRecord(value) || !isCallable(value.open)) return null;
  const open = value.open;
  const teardown = value.teardown;
  return {
    open: (application, environment, resources) => {
      open(application, environment, resources);
    },
    teardown:
      isCallable(teardown) ?
        () => {
          teardown();
        }
      : undefined
  };
}

function parseState(context: BrowserContext): DeployedPageState {
  const state = readPageState(context, DEPLOYED_GRAPH_STATE_ID);
  return {
    repo: readString(state, "repo"),
    branch: readString(state, "branch") || "main",
    graphBranch: readString(state, "graphBranch") || "main",
    provider: readString(state, "provider") || "azure",
    mutationNonce: readString(state, "mutationNonce")
  };
}

function deploymentKey(application: string, environment: string): string {
  return `${encodeURIComponent(application)}|${encodeURIComponent(environment)}`;
}

function isTerminalDeployStatus(value: string): boolean {
  return value === "complete" || value === "success" || value === "failed";
}

function isTransientDeploymentStatus(value: string | undefined): boolean {
  return value === "pending" || value === "deleting";
}

function parseDeployments(payload: unknown): DeploymentState[] {
  return readArray(payload, "deployments")
    .map((deployment) => ({
      app: readString(deployment, "app"),
      environment: readString(deployment, "environment"),
      status: readString(deployment, "status") || "unknown"
    }))
    .filter((deployment) => deployment.environment !== "");
}

function setInline(
  context: BrowserContext,
  kind: "info" | "error",
  message: string
): void {
  const element = context.dom.byId("deployed-inline-status");
  if (!element) return;
  element.style.display = "block";
  element.className = `status ${kind}`;
  element.textContent = message;
}

// Hides the inline status only while it still shows `message`, so a message
// that replaced it since is left for the user to read.
function clearInline(context: BrowserContext, message: string): void {
  const element = context.dom.byId("deployed-inline-status");
  if (!element || element.textContent !== message) return;
  element.style.display = "none";
  element.textContent = "";
}

export function initializeDeployedGraphPage(
  context: BrowserContext,
  globalScope: unknown
): BrowserTeardown {
  if (!context.dom.byId(DEPLOYED_GRAPH_STATE_ID)) return NOOP_TEARDOWN;
  const page = parseState(context);
  const appSelect = context.dom.selectById("deployed-app-select");
  const envSelect = context.dom.selectById("deployed-env-select");
  const action = context.dom.inputById("deployed-delete-btn");
  const stopTrackingAction = context.dom.inputById(
    "deployed-stop-tracking-btn"
  );
  const status = context.dom.byId("deployed-status");
  const label = context.dom.byId("deployed-graph-label");
  const note = context.dom.byId("deployed-mode-note");
  const logSection = context.dom.byId("deployed-log-section");
  const logOutput = context.dom.byId("deployed-log-output");
  const renderGraph = requireBrowserFunction(globalScope, "radiusRenderGraph");
  const entry = beginEntry(context, ENTRY_KEY);
  if (!entry) return NOOP_TEARDOWN;
  const providers: EnvironmentProviders = {};
  const environmentStatuses: Record<string, string> = {};
  const adaptive = createDeployedState();
  const deployments = new Map<string, string>();
  const recoveryTargets = new Map<string, DeploymentInfo>();
  let hasEnvironments = false;
  let environmentsUnavailable = false;
  let deploymentStatesStale = false;
  const deploymentDiagnostics = new Map<
    string,
    { message: string; failed: boolean }
  >();
  // The lookup error the last listing showed in the inline status, if any.
  let shownDiagnostic = "";
  let preparingCleanup = false;
  // Counts cleanup requests, so a background check that overlapped one is
  // recognised when it lands.
  let cleanupRequests = 0;
  let cleanupGeneration = 0;
  let statePollStartedAt: number | null = null;
  // The application and environment the current check window belongs to.
  let statePollTarget = "";
  let stateTimer: ScopeTimer | null = null;
  let graphTimer: ScopeTimer | null = null;
  let logTimer: ScopeTimer | null = null;
  let logStreamStarted = false;
  let logRequestInFlight = false;
  let logGeneration = 0;
  let logAttemptId: string | null | undefined;
  let graphAbort: AbortHandle | null = null;
  let graphGeneration = 0;
  let logTotal = 0;
  let lastMode = "";
  let modeledGraphPending = false;
  let controller: GraphController | null = null;
  let renderedBranch = "";
  let renderedLegend: boolean | null = null;
  let resumeGraphOnVisible = false;
  let graphRequestInFlight = false;
  let progressView: GraphProgressView | null = null;
  // Keep the target-scoped resource-list snapshot separate from modeled graph
  // nodes, which can include never-deployed resources and omit removed ones.
  let deletionInventory: { key: string; resources: readonly unknown[] } = {
    key: "",
    resources: []
  };
  const forgetDeployedResources = (): void => {
    deletionInventory = { key: "", resources: [] };
  };

  const stopProgress = (): void => {
    progressView?.stop();
    progressView = null;
    const host = context.dom.byId(DEPLOYED_PROGRESS_STEPS_ID);
    if (host) host.replaceChildren();
  };

  // Leave the panel on screen showing which stage failed, rather than clearing
  // it and leaving only the status banner to explain the outcome.
  const failProgress = (detail: string): void => {
    progressView?.fail(detail);
    progressView = null;
  };

  const selectedApplication = (): string => appSelect?.value ?? "";
  const selectedEnvironment = (): string => envSelect?.value ?? "";
  const selectedStatus = (): string =>
    (
      deploymentDiagnostics.has(selectedEnvironment()) ||
      deployments.has(deploymentKey("", selectedEnvironment()))
    ) ?
      "unverified"
    : (deployments.get(
        deploymentKey(selectedApplication(), selectedEnvironment())
      ) ?? "");
  const forgetEnvironmentDeployments = (environment: string): void => {
    const suffix = `|${encodeURIComponent(environment)}`;
    for (const map of [deployments, recoveryTargets])
      for (const key of map.keys()) if (key.endsWith(suffix)) map.delete(key);
  };

  // Only the target's own resources may be named. A refresh that is still in
  // flight leaves the previous selection's list in place, so the tag is checked
  // against the pair the dialog is opening for rather than trusting whatever
  // loaded last.
  const deployedResourcesFor = (
    application: string,
    environment: string
  ): readonly unknown[] =>
    deletionInventory.key === deploymentKey(application, environment) ?
      deletionInventory.resources
    : [];

  const stopStatePolling = (): void => {
    if (stateTimer !== null) entry.cancel(stateTimer);
    stateTimer = null;
    statePollStartedAt = null;
  };

  const scheduleStatePolling = (): void => {
    const environment = selectedEnvironment();
    const target = deploymentKey(selectedApplication(), environment);
    // A run that has not reported its application yet is listed without one,
    // which shows the selection as unverified. The row's status is still the
    // run's own, so the page follows it until the run reports or ends. A
    // failed lookup for the environment is retried like a failed listing: a
    // deployment record that a run has just created fails it for a moment.
    const active =
      isTransientDeploymentStatus(selectedStatus()) ||
      isTransientDeploymentStatus(
        deployments.get(deploymentKey("", environment))
      ) ||
      deploymentDiagnostics.get(environment)?.failed === true ||
      deploymentStatesStale;
    // Each selected deployment gets its own window, starting fast.
    if (!active || target !== statePollTarget) stopStatePolling();
    if (!active) return;
    statePollTarget = target;
    // A check that lands while cleanup details load would replace their
    // result, so checks wait for the cleanup request to finish.
    if (preparingCleanup) {
      if (stateTimer !== null) entry.cancel(stateTimer);
      stateTimer = null;
      return;
    }
    if (stateTimer !== null) return;
    const now = context.clock.now();
    if (statePollStartedAt === null) statePollStartedAt = now;
    const elapsed = now - statePollStartedAt;
    if (elapsed >= DEPLOYED_STATE_POLL_MAX_MS) return;
    const delay =
      elapsed < DEPLOYED_STATE_POLL_FAST_WINDOW_MS ?
        DEPLOYED_STATE_POLL_MS
      : DEPLOYED_STATE_POLL_SLOW_MS;
    stateTimer = entry.after(delay, () => {
      stateTimer = null;
      void loadDeploymentStates(true).then(() => {
        if (!entry.active) return;
        refreshControls();
        // The followed deployment finished, so the graph shows what the
        // environment runs now, such as nothing after a delete.
        if (
          statePollStartedAt === null &&
          target === deploymentKey(selectedApplication(), selectedEnvironment())
        )
          loadGraph();
      });
    });
  };

  const refreshControls = (): void => {
    const application = selectedApplication();
    const environment = selectedEnvironment();
    const deploymentStatus = selectedStatus();
    const exists = deploymentStatus !== "";
    applyDeployedEnvState(
      context,
      adaptive,
      hasEnvironments,
      exists,
      deploymentStatus,
      deploymentStatesStale || deploymentStatus === "unverified",
      environmentsUnavailable,
      environmentStatuses[environment] ?? ""
    );
    if (stopTrackingAction) {
      const target =
        recoveryTargets.get(deploymentKey(application, environment)) ??
        recoveryTargets.get(deploymentKey("", environment));
      const available =
        (!!target?.cleanupSelection &&
          !isTransientDeploymentStatus(deploymentStatus) &&
          (deploymentStatus !== "success" ||
            target.identity?.state !== "known")) ||
        deploymentStatus === "delete-failed" ||
        deploymentDiagnostics.has(environment);
      stopTrackingAction.style.display = available ? "" : "none";
      stopTrackingAction.textContent =
        target?.cleanupSelection || deploymentDiagnostics.has(environment) ?
          "Load cleanup details"
        : "Stop tracking deployment";
      stopTrackingAction.disabled =
        !available || preparingCleanup || deploymentStatesStale;
      if (preparingCleanup)
        stopTrackingAction.setAttribute("aria-busy", "true");
      else stopTrackingAction.removeAttribute("aria-busy");
    }
    if (label) {
      label.textContent =
        application && environment ?
          `Application: ${application}\nEnvironment: ${environment}`
        : "";
    }
    scheduleStatePolling();
  };

  let deleteLogin: string | undefined;
  const loadDeploymentStates = (background = false): Promise<void> => {
    const cleanupsBefore = cleanupRequests;
    // A background check sent before a cleanup request started can describe
    // the history from before it, so the cleanup result is kept instead.
    const overlappedCleanup = (): boolean =>
      background && cleanupsBefore !== cleanupRequests;
    return context.net
      .fetch(`/api/list-deployments?repo=${encodeURIComponent(page.repo)}`)
      .then((response) => response.json())
      .then((payload) => {
        if (overlappedCleanup()) return;
        cleanupGeneration++;
        const error = readString(payload, "error");
        if (error) {
          deploymentStatesStale = true;
          return;
        }
        deploymentStatesStale = false;
        deleteLogin = readString(payload, "deleteLogin") || undefined;
        deploymentDiagnostics.clear();
        for (const diagnostic of parseDeploymentDiagnostics(payload))
          deploymentDiagnostics.set(diagnostic.environment, {
            message: diagnostic.message,
            failed: diagnostic.failed
          });
        for (const previous of recoveryTargets.values())
          if (!deploymentDiagnostics.has(previous.environment))
            forgetEnvironmentDeployments(previous.environment);
        for (const deployment of parseDeploymentListing(payload))
          recoveryTargets.set(
            deploymentKey(deployment.app, deployment.environment),
            deployment
          );
        for (const deployment of parseDeployments(payload)) {
          deployments.set(
            deploymentKey(deployment.app, deployment.environment),
            deployment.status
          );
        }
        const message =
          deploymentDiagnostics.get(selectedEnvironment())?.message ?? "";
        if (message) setInline(context, "error", message);
        else if (shownDiagnostic) clearInline(context, shownDiagnostic);
        shownDiagnostic = message;
      })
      .catch((error: unknown) => {
        if (!overlappedCleanup()) deploymentStatesStale = true;
        context.logger.error("Radius deployment states could not load.", error);
      });
  };

  const stopGraphPolling = (): void => {
    if (graphTimer !== null) entry.cancel(graphTimer);
    graphTimer = null;
  };

  const showNothing = (message: string): void => {
    if (status) status.style.display = "none";
    controller?.destroy();
    controller = null;
    renderedBranch = "";
    renderedLegend = null;
    const container = context.dom.byId("graph-container");
    if (container) {
      container.innerHTML = "";
      container.className = "";
      const empty = context.dom.createElement("div");
      empty.className = "status info";
      empty.textContent = message;
      container.appendChild(empty);
    }
  };

  const setModeNote = (message: string): void => {
    if (!note) return;
    note.textContent = message;
    note.style.display = message ? "block" : "none";
  };

  const describeMode = (
    mode: string,
    updatedAt: string,
    shownApplication: string
  ): string => {
    if (mode === "greyed") {
      return "Not deployed yet — showing the modeled application.";
    }
    const timestamp = Date.parse(updatedAt);
    const age =
      Number.isFinite(timestamp) ?
        Math.max(0, Math.round((context.clock.now() - timestamp) / 1000))
      : 0;
    const suffix =
      timestamp ?
        ` · updated ${
          age < 60 ? `${age}s`
          : age < 3600 ? `${Math.round(age / 60)}m`
          : `${Math.round(age / 3600)}h`
        } ago`
      : "";
    const selected = selectedApplication();
    const appNote =
      (
        shownApplication &&
        selected &&
        shownApplication.toLowerCase() !== selected.toLowerCase()
      ) ?
        ` · showing ${shownApplication}`
      : "";
    return mode === "live" ?
        `Deploying${suffix}${appNote} · refreshes every ${DEPLOYED_GRAPH_POLL_MS / 1000}s`
      : `Last deployment${suffix}${appNote}.`;
  };

  const scheduleGraphPoll = (): void => {
    stopGraphPolling();
    if (
      (lastMode !== "live" && !modeledGraphPending) ||
      context.dom.document.visibilityState === "hidden"
    ) {
      return;
    }
    graphTimer = entry.after(DEPLOYED_GRAPH_POLL_MS, loadGraph);
  };

  const loadGraph = (): void => {
    stopGraphPolling();
    if (!page.repo) {
      forgetDeployedResources();
      showNothing("Nothing deployed yet");
      return;
    }
    if (status && !controller) {
      status.style.display = "";
      status.textContent = "Loading deployed application graph…";
    }
    // Only the first load makes the user wait. Background refreshes of an
    // already-rendered graph must not flash a progress panel over it.
    if (!controller) {
      stopProgress();
      progressView = createGraphProgress(context, entry, {
        hostId: DEPLOYED_PROGRESS_STEPS_ID,
        title: "Loading the deployed graph",
        initial: {
          sequence: 0,
          stage: "loading_deployment",
          state: "running",
          detail: "Reading the resources deployed to this environment."
        }
      });
    }
    graphAbort?.abort();
    graphAbort = context.net.createAbort();
    const requestGeneration = ++graphGeneration;
    graphRequestInFlight = true;
    let url = `/api/deployed-graph?repo=${encodeURIComponent(page.repo)}`;
    // The selection this request describes, captured now: it may change again
    // before the response lands, and the result belongs to the one it asked for.
    const application = selectedApplication();
    const environment = selectedEnvironment();
    const requestedKey = deploymentKey(application, environment);
    if (application) {
      url += `&application=${encodeURIComponent(application)}`;
    }
    if (environment) {
      url += `&environment=${encodeURIComponent(environment)}`;
    }
    void context.net
      .fetch(url, graphAbort ? { signal: graphAbort.signal } : undefined)
      .then((response) => response.json())
      .then((payload) => {
        if (requestGeneration !== graphGeneration) return;
        stopProgress();
        const loadError = readString(payload, "error");
        if (loadError) {
          forgetDeployedResources();
          modeledGraphPending = isRecord(payload) && payload.retry === true;
          if (!controller && status) {
            status.style.display = "";
            status.className = "status error";
            status.textContent = loadError;
          } else {
            setModeNote(loadError);
          }
          scheduleGraphPoll();
          return;
        }
        modeledGraphPending = false;
        const resources = parseGraphResources(readArray(payload, "resources"));
        lastMode = readString(payload, "mode") || "greyed";
        const verified = deletionInventoryResources(
          payload,
          application,
          environment
        );
        deletionInventory =
          verified.length > 0 ?
            { key: requestedKey, resources: verified }
          : { key: "", resources: [] };
        if (resources.length === 0) {
          showNothing("Nothing deployed yet");
          setModeNote("");
        } else {
          if (status) status.style.display = "none";
          const branch = readString(payload, "branch") || page.graphBranch;
          const showLegend = lastMode !== "greyed";
          if (
            controller &&
            renderedBranch === branch &&
            renderedLegend === showLegend
          ) {
            controller = controller.update(resources) ?? controller;
          } else {
            controller?.destroy();
            controller = asGraphController(
              renderGraph("graph-container", resources, {
                repoUrl: githubRepositoryUrl(page.repo),
                branch,
                showLegend,
                deployMode: true
              })
            );
            renderedBranch = branch;
            renderedLegend = showLegend;
          }
          setModeNote(
            describeMode(
              lastMode,
              readString(payload, "updatedAt"),
              readString(payload, "application")
            )
          );
        }
        if (lastMode === "live") startLogStream();
        scheduleGraphPoll();
      })
      .catch((error: unknown) => {
        if (!entry.active || requestGeneration !== graphGeneration) return;
        // The selection may have changed since the last successful load, so a
        // failed refresh must not leave another application's resources behind
        // for the delete confirmation to name.
        forgetDeployedResources();
        context.logger.error("Radius deployed graph request failed.", error);
        const message = "The deployed application graph could not be loaded.";
        // Report the failure once: in the status banner when there is one, and
        // otherwise on the panel, which is the only surface a rendered graph
        // leaves available.
        if (!controller && status) {
          stopProgress();
          status.style.display = "";
          status.className = "status error";
          status.textContent = message;
        } else {
          failProgress(message);
        }
        scheduleGraphPoll();
      })
      .then(() => {
        if (requestGeneration === graphGeneration) {
          graphAbort = null;
          graphRequestInFlight = false;
        }
      });
  };

  const stopLogStream = (): void => {
    if (logTimer !== null) entry.cancel(logTimer);
    logTimer = null;
    logStreamStarted = false;
    logRequestInFlight = false;
    logGeneration++;
  };

  const appendLogLines = (lines: readonly string[]): void => {
    if (!logOutput || lines.length === 0) return;
    logOutput.textContent = `${logOutput.textContent ?? ""}${lines.join("\n")}\n`;
    context.dom.scrollToEnd(logOutput);
  };

  const readDeployAttemptId = (payload: unknown): string | null =>
    readString(isRecord(payload) ? payload.attempt : null, "id") || null;

  const trackLogAttempt = (attemptId: string | null): boolean => {
    if (logAttemptId === undefined) {
      logAttemptId = attemptId;
      logTotal = 0;
      return false;
    }
    if (logAttemptId === attemptId) return false;
    logAttemptId = attemptId;
    logTotal = 0;
    return true;
  };

  const fetchLogs = (since: number, generation: number): Promise<void> =>
    context.net
      .fetch(`/api/deploy-status?since=${since}`)
      .then((response) => response.json())
      .then((payload) => {
        if (!entry.active || generation !== logGeneration) return;
        if (trackLogAttempt(readDeployAttemptId(payload)) && since !== 0) {
          return fetchLogs(0, generation);
        }
        const lines = readStringArray(payload, "logsNew");
        appendLogLines(lines);
        logTotal = Math.max(
          logTotal,
          readNumber(payload, "logTotal") ?? since + lines.length
        );
        if (isTerminalDeployStatus(readString(payload, "status"))) {
          stopLogStream();
        }
      })
      .catch((error: unknown) => {
        if (!entry.active || generation !== logGeneration) return;
        context.logger.error("Radius deployment log request failed.", error);
      });

  const pollLogs = (): void => {
    if (!logStreamStarted || logRequestInFlight) return;
    const generation = logGeneration;
    logRequestInFlight = true;
    void fetchLogs(logTotal, generation).finally(() => {
      if (generation === logGeneration) logRequestInFlight = false;
    });
  };

  // Pull the retained buffer once, then stream incrementally. The interval is
  // armed only after that first response resolves, because two requests sharing
  // the same cursor would each append the whole buffer. The attempt identity
  // decides when that cursor resets; reopening the same feed resumes it.
  const startLogStream = (attemptId?: string | null): void => {
    const identifiesActiveStream =
      attemptId !== undefined && logAttemptId === undefined && logStreamStarted;
    const attemptChanged =
      attemptId === undefined ? false : trackLogAttempt(attemptId);
    if (logStreamStarted && (identifiesActiveStream || attemptChanged)) {
      stopLogStream();
    }
    if (logStreamStarted) return;
    logStreamStarted = true;
    const generation = ++logGeneration;
    logRequestInFlight = true;
    if (logSection) logSection.style.display = "block";
    void fetchLogs(logTotal, generation).finally(() => {
      if (!entry.active || !logStreamStarted || generation !== logGeneration) {
        return;
      }
      logRequestInFlight = false;
      logTimer = entry.every(DEPLOYED_LOG_POLL_MS, pollLogs);
    });
  };

  // Show the deploy feed whenever this session produced one, including after the
  // run finished — a failed deployment explains itself in that log, and its
  // graph is never "live".
  const maybeStartLogStream = (): Promise<void> =>
    context.net
      .fetch("/api/deploy-status")
      .then((response) => response.json())
      .then((payload) => {
        if (!entry.active) return;
        const deployStatus = readString(payload, "status");
        if (
          deployStatus === "in_progress" ||
          isTerminalDeployStatus(deployStatus) ||
          (readNumber(payload, "logTotal") ?? 0) > 0
        ) {
          startLogStream(readDeployAttemptId(payload));
        }
      })
      .catch((error: unknown) => {
        context.logger.error("Radius deployment status could not load.", error);
      });

  const loadApplications = (): Promise<void> =>
    context.net
      .fetch(`/api/list-applications?repo=${encodeURIComponent(page.repo)}`)
      .then((response) => response.json())
      .then((payload) => {
        if (!appSelect) return;
        const applications = parseApplicationListing(payload);
        context.dom.setOptions(
          appSelect,
          applications.length > 0 ?
            applications.map((application) => ({
              value: application.name,
              label: application.name,
              selected:
                application.name ===
                queryValue(context.nav.search, "application")
            }))
          : [{ value: "", label: "No applications" }]
        );
      })
      .catch((error: unknown) => {
        context.logger.error("Radius applications could not load.", error);
        if (appSelect) {
          context.dom.setOptions(appSelect, [
            { value: "", label: "Could not load" }
          ]);
        }
      });

  const markEnvironmentsUnavailable = (error: unknown): void => {
    hasEnvironments = false;
    environmentsUnavailable = true;
    context.logger.error("Radius environments could not load.", error);
    if (envSelect) {
      context.dom.setOptions(envSelect, [
        { value: "", label: "Could not load" }
      ]);
    }
  };

  const loadEnvironments = (): Promise<void> =>
    context.net
      .fetch(`/api/list-environments?repo=${encodeURIComponent(page.repo)}`)
      .then((response) => response.json())
      .then((payload) => {
        const listing = parseEnvironmentListing(payload);
        if (listing.error !== "") {
          markEnvironmentsUnavailable(listing.error);
          return;
        }
        environmentsUnavailable = false;
        hasEnvironments = listing.environments.length > 0;
        for (const environment of listing.environments) {
          providers[environment.name] = environment.provider;
          environmentStatuses[environment.name] = environment.status;
        }
        if (!envSelect) return;
        context.dom.setOptions(
          envSelect,
          hasEnvironments ?
            buildEnvironmentOptions(
              listing.environments,
              queryValue(context.nav.search, "environment")
            )
          : [{ value: "", label: "No environments" }]
        );
      })
      .catch((error: unknown) => {
        markEnvironmentsUnavailable(error);
      });

  type DeleteSelection = {
    application: string;
    environment: string;
    deploymentId: string;
    runUrl: string;
    runAttempt: number;
    provider: string;
    deleteLogin: string;
  };
  let confirmedDelete: DeleteSelection | undefined;
  const runDelete = (
    application: string,
    environment: string,
    force = false,
    expected: DeleteSelection | undefined
  ): void => {
    const current = recoveryTargets.get(
      deploymentKey(application, environment)
    );
    if (
      deploymentStatesStale ||
      !expected ||
      application !== selectedApplication() ||
      environment !== selectedEnvironment() ||
      expected.application !== application ||
      expected.environment !== environment ||
      expected.deploymentId !== current?.deploymentId ||
      expected.runUrl !== current?.runUrl ||
      expected.runAttempt !== current?.runAttempt ||
      expected.provider !== current?.provider ||
      expected.deleteLogin !== deleteLogin
    ) {
      setInline(
        context,
        "error",
        "The deployment or GitHub account changed. Select it and confirm again."
      );
      return;
    }
    const modal = context.dom.byId("deployed-deleting-modal");
    const text = context.dom.byId("deployed-deleting-text");
    if (text) {
      text.textContent =
        force ?
          `Force deleting application ${application} from ${environment} with rad app delete --force. ${FORCE_DELETE_ORPHAN_NOTICE}`
        : `Deleting application ${application} from ${environment} with rad app delete. This may take a few minutes.`;
    }
    if (modal) modal.style.display = "flex";
    void context.net
      .fetch("/api/delete-deployment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repo: page.repo,
          force,
          ...expected
        })
      })
      .then((response) =>
        response.json().then((payload) => ({ response, payload }))
      )
      .then(({ response, payload }) => {
        if (!entry.active) return;
        if (modal) modal.style.display = "none";
        if (!response.ok) {
          setInline(
            context,
            "error",
            readString(payload, "error") ||
              "Could not start the delete workflow."
          );
          return;
        }
        // The Deployments page owns the delete from here, and a forced delete
        // has to stay forced across the navigation: its completion message
        // repeats the orphan caution the user confirmed. The dispatched run
        // and the approved deployment ID travel with it so the page can
        // distinguish this delete's failure from an earlier one.
        context.nav.assign(
          force ?
            `/?page=deploying&delete=forced&application=${encodeURIComponent(application)}&environment=${encodeURIComponent(environment)}&run=${encodeURIComponent(readString(payload, "runUrl"))}&deployment=${encodeURIComponent(expected.deploymentId)}`
          : "/?page=deploying"
        );
      })
      .catch((error: unknown) => {
        if (!entry.active) return;
        if (modal) modal.style.display = "none";
        context.logger.error("Radius deployment delete failed.", error);
        setInline(
          context,
          "error",
          "Could not delete the deployment. Please try again."
        );
      });
  };

  const runAbandon = (application: string, environment: string): void => {
    const selected = recoveryTargets.get(
      deploymentKey(application, environment)
    );
    // This callback is reachable only from the stop-tracking control registered
    // below, so the control exists whenever the callback can run.
    /* v8 ignore next */
    if (stopTrackingAction) {
      stopTrackingAction.disabled = true;
      stopTrackingAction.textContent = "Stopping tracking…";
    }
    void context.net
      .fetch("/api/abandon-deployment", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Radius-Mutation-Nonce": page.mutationNonce
        },
        body: JSON.stringify({
          repo: page.repo,
          environment,
          application,
          ...(selected?.recovery ?
            {
              ...selected.recovery,
              deploymentId: selected.deploymentId,
              runUrl: selected.runUrl,
              confirmation: `${application}/${environment}`
            }
          : {})
        })
      })
      .then((response) =>
        response.json().then((payload) => ({ response, payload }))
      )
      .then(async ({ response, payload }) => {
        if (!entry.active) return;
        if (!response.ok || readString(payload, "outcome") !== "abandoned") {
          setInline(
            context,
            "error",
            response.status === 403 ?
              "This Radius Canvas page is out of date. Reload it and try again."
            : readString(payload, "error") ||
                "Could not stop tracking the deployment."
          );
          refreshControls();
          return;
        }
        await loadDeploymentStates();
        if (!entry.active) return;
        setInline(
          context,
          "info",
          "Stopped tracking this deployment. Cloud resources were not deleted and may still exist."
        );
        refreshControls();
        loadGraph();
      })
      .catch((error: unknown) => {
        if (!entry.active) return;
        context.logger.error(
          "Radius deployment tracking could not be stopped.",
          error
        );
        setInline(
          context,
          "error",
          "Could not stop tracking the deployment. Please try again."
        );
        refreshControls();
      });
  };

  // A delete that already failed may be stuck behind a resource the control
  // plane still holds. Only a server-proven conflict escalates the button to
  // the forced confirmation; anything else keeps the ordinary one.
  // The probe makes the server list and download a workflow artifact, so the
  // button can sit for seconds before the dialog opens. It is disabled for that
  // whole wait: without it the click looks ignored, and a second click would
  // start a second probe and open a second dialog behind the first.
  let deleteProbeInFlight = false;

  // The button is passed in rather than read from the outer binding: the only
  // caller is its own click handler, so there is always one to mark busy.
  const openDeleteDialog = (
    target: DeleteDialog,
    button: DomInputElement
  ): void => {
    const application = selectedApplication();
    const environment = selectedEnvironment();
    const selected = recoveryTargets.get(
      deploymentKey(application, environment)
    );
    if (
      deploymentStatesStale ||
      !selected?.deploymentId ||
      !selected.runUrl ||
      !selected.runAttempt ||
      !selected.provider ||
      !deleteLogin
    ) {
      setInline(
        context,
        "error",
        "The deployment or GitHub account could not be verified. Refresh the deployment listing."
      );
      return;
    }
    const expected: DeleteSelection = {
      application,
      environment,
      deploymentId: selected.deploymentId,
      runUrl: selected.runUrl,
      runAttempt: selected.runAttempt,
      provider: selected.provider,
      deleteLogin
    };
    if (selectedStatus() !== DELETE_FAILED_STATUS) {
      confirmedDelete = expected;
      target.open(
        application,
        environment,
        deployedResourcesFor(application, environment)
      );
      return;
    }
    if (deleteProbeInFlight) return;
    deleteProbeInFlight = true;
    button.disabled = true;
    void probeDeleteConflict(context, {
      repo: page.repo,
      ...expected
    }).then((result) => {
      deleteProbeInFlight = false;
      if (!entry.active) return;
      // `refreshControls` owns the button's enabled state, so the wait is
      // undone by recomputing it rather than by force-enabling a button the
      // page may since have had reason to keep disabled.
      refreshControls();
      if (!result.conflict || !forceConfirm) {
        confirmedDelete = expected;
        target.open(
          application,
          environment,
          deployedResourcesFor(application, environment)
        );
        return;
      }
      forceConfirm.show({
        ...forceDeletePrompt(application, environment, result),
        onConfirm: () => runDelete(application, environment, true, expected)
      });
    });
  };

  // The lighter shared confirmation carries the forced-delete question, so it
  // reads like every other confirm in the product rather than repeating the
  // three-step flow the user already completed for the delete that failed.
  const forceConfirm = createEnvironmentConfirmDialog(context);
  if (forceConfirm) entry.onTeardown(() => forceConfirm.teardown());

  const createDialog = optionalBrowserFunction(
    globalScope,
    "radiusCreateDeleteDeploymentDialog"
  );
  const dialog =
    createDialog ?
      asDeleteDialog(
        createDialog({
          onConfirm: (application: string, environment: string) => {
            const expected = confirmedDelete;
            confirmedDelete = undefined;
            runDelete(application, environment, false, expected);
          }
        })
      )
    : null;
  const abandonDialog =
    createDialog ?
      asDeleteDialog(
        createDialog({
          modalId: "deploy-abandon-modal",
          bodyId: "deploy-abandon-body",
          appId: "deploy-abandon-app",
          envId: "deploy-abandon-env",
          closeId: "deploy-abandon-close",
          variant: "abandon",
          onConfirm: runAbandon
        })
      )
    : null;
  if (dialog?.teardown) entry.onTeardown(dialog.teardown);
  if (abandonDialog?.teardown) entry.onTeardown(abandonDialog.teardown);

  if (appSelect) {
    entry.on(appSelect, "change", () => {
      cleanupGeneration++;
      refreshControls();
      loadGraph();
    });
  }
  if (envSelect) {
    entry.on(envSelect, "change", () => {
      cleanupGeneration++;
      refreshControls();
      loadGraph();
    });
  }
  if (action) {
    entry.on(action, "click", () => {
      const mode = action.dataset.mode;
      if (mode === "create-env") {
        context.nav.assign("/?page=environment&new=1");
      } else if (mode === "deploy") {
        void deployDeployedApp(
          context,
          action,
          page.repo,
          page.branch,
          providers,
          page.provider,
          (message, tone) => setInline(context, tone, message),
          () => entry.active
        );
      } else if (dialog && selectedApplication() && selectedEnvironment()) {
        openDeleteDialog(dialog, action);
      }
    });
  }
  if (stopTrackingAction) {
    entry.on(stopTrackingAction, "click", () => {
      const application = selectedApplication();
      const environment = selectedEnvironment();
      if (!abandonDialog || preparingCleanup || !environment) {
        return;
      }
      const selected =
        deploymentDiagnostics.has(environment) ? undefined : (
          (recoveryTargets.get(deploymentKey(application, environment)) ??
          recoveryTargets.get(deploymentKey("", environment)))
        );
      if (
        !selected?.cleanupSelection &&
        !deploymentDiagnostics.has(environment) &&
        selectedStatus() === "delete-failed" &&
        application
      ) {
        abandonDialog.open(application, environment);
        return;
      }
      preparingCleanup = true;
      cleanupRequests++;
      const generation = cleanupGeneration;
      refreshControls();
      setInline(context, "info", "Loading cleanup details…");
      void loadCleanupDetails(
        context,
        page.repo,
        environment,
        page.mutationNonce,
        selected
      )
        .then(({ deployment, prepared }) => {
          if (
            !entry.active ||
            generation !== cleanupGeneration ||
            application !== selectedApplication() ||
            environment !== selectedEnvironment()
          )
            return;
          if (!prepared || !deployment) {
            deploymentDiagnostics.delete(environment);
            forgetEnvironmentDeployments(environment);
            if (deployment) {
              recoveryTargets.set(
                deploymentKey(deployment.app, environment),
                deployment
              );
              deployments.set(
                deploymentKey(deployment.app, environment),
                deployment.status
              );
            }
            setInline(
              context,
              "info",
              deployment ?
                "History verified. Load cleanup details for the current run to confirm external cleanup."
              : "History verified. No deployment remains tracked."
            );
            return;
          }
          if (deployment.app !== application)
            throw new Error(
              "Select the current run on the Deployments page to confirm cleanup."
            );
          recoveryTargets.set(
            deploymentKey(application, environment),
            deployment
          );
          preparingCleanup = false;
          refreshControls();
          setInline(
            context,
            "info",
            "Cleanup details verified. Confirm external cleanup for this run."
          );
          context.focus.focus(stopTrackingAction);
          abandonDialog.open(application, environment);
        })
        .catch((error: unknown) => {
          if (
            !entry.active ||
            generation !== cleanupGeneration ||
            application !== selectedApplication() ||
            environment !== selectedEnvironment()
          )
            return;
          setInline(
            context,
            "error",
            error instanceof Error ?
              error.message
            : "Cleanup details could not load."
          );
        })
        .finally(() => {
          preparingCleanup = false;
          if (entry.active) refreshControls();
        });
    });
  }
  entry.on(context.dom.document, "visibilitychange", () => {
    if (context.dom.document.visibilityState === "hidden") {
      stopGraphPolling();
      resumeGraphOnVisible =
        graphRequestInFlight || lastMode === "live" || modeledGraphPending;
      graphGeneration++;
      graphAbort?.abort();
      graphAbort = null;
      graphRequestInFlight = false;
    } else if (resumeGraphOnVisible && graphTimer === null) {
      resumeGraphOnVisible = false;
      loadGraph();
    }
  });

  void Promise.all([
    loadApplications(),
    loadEnvironments(),
    loadDeploymentStates()
  ]).then(() => {
    if (!entry.active) return;
    refreshControls();
    void maybeStartLogStream();
    loadGraph();
  });

  entry.onTeardown(() => {
    graphGeneration++;
    graphAbort?.abort();
    graphAbort = null;
    graphRequestInFlight = false;
    stopStatePolling();
    stopGraphPolling();
    stopLogStream();
    controller?.destroy();
    controller = null;
  });
  return () => entry.teardown();
}
