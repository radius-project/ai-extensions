import { beginEntry, NOOP_TEARDOWN } from "./lifecycle.js";
import { readBoolean, readString } from "./json.js";
import { GRAPH_PAGE_STATE_ID } from "../pages/browser-state-ids.js";
import { RESTORING_REPOSITORY_NOTICE_ID } from "../pages/restoring-repository-id.js";
import type { BrowserTeardown } from "./lifecycle.js";
import type { AbortHandle, BrowserContext } from "./ports.js";

export const HEARTBEAT_ENTRY_KEY = "heartbeat";
export const HEARTBEAT_PING_PATH = "/api/ping";
export const HEARTBEAT_OVERLAY_ID = "radius-reconnect-overlay";
export const HEARTBEAT_OVERLAY_MESSAGE_ID = "radius-reconnect-message";
export const HEARTBEAT_DISCONNECTED_AFTER_MS = 15000;
export const HEARTBEAT_DISCONNECTED_MESSAGE =
  "Radius isn't running for this session. Send a message in this session to start it again, and this panel reconnects on its own.";
export const HEARTBEAT_INTERVAL_MS = 5000;
export const HEARTBEAT_REQUEST_TIMEOUT_MS = 4000;
export const HEARTBEAT_MISS_THRESHOLD = 2;
export const HEARTBEAT_RELOAD_RETRY_MS = 15000;
export const WORKSPACE_MODEL_CHANGED_EVENT = "radius-workspace-model-changed";

export interface HeartbeatOptions {
  intervalMs?: number;
  requestTimeoutMs?: number;
  missThreshold?: number;
  reloadRetryMs?: number;
  disconnectedAfterMs?: number;
}

export function initializeHeartbeat(
  context: BrowserContext,
  options: HeartbeatOptions = {}
): BrowserTeardown {
  const claimedScope = beginEntry(context, HEARTBEAT_ENTRY_KEY);
  if (claimedScope === null) return NOOP_TEARDOWN;
  const scope = claimedScope;

  const intervalMs = options.intervalMs ?? HEARTBEAT_INTERVAL_MS;
  const requestTimeoutMs =
    options.requestTimeoutMs ?? HEARTBEAT_REQUEST_TIMEOUT_MS;
  const missThreshold = options.missThreshold ?? HEARTBEAT_MISS_THRESHOLD;
  const reloadRetryMs = options.reloadRetryMs ?? HEARTBEAT_RELOAD_RETRY_MS;
  const disconnectedAfterMs =
    options.disconnectedAfterMs ?? HEARTBEAT_DISCONNECTED_AFTER_MS;
  const overlay = context.dom.byId(HEARTBEAT_OVERLAY_ID);
  const overlayMessage = context.dom.byId(HEARTBEAT_OVERLAY_MESSAGE_ID);

  let down = false;
  let downSince = 0;
  let misses = 0;
  let inFlight = false;
  // Set when the user returned to the panel while a ping was already in
  // flight, so that ping's failure is reported as urgently as its own would be.
  let inFlightUserTriggered = false;
  let reloadRequestedAt: number | null = null;
  let activeAbort: AbortHandle | null = null;
  let workspaceModelRevision: string | null = null;

  // A ping the user caused by returning to the panel reports an outage at
  // once: the extension may have been stopped while the panel sat unseen, and
  // waiting for more misses would leave the user clicking controls that cannot
  // reach the server.
  function recordMiss(userTriggered: boolean): void {
    misses += 1;
    if ((userTriggered || misses >= missThreshold) && !down) {
      down = true;
      downSince = context.clock.now();
      if (overlay !== null) overlay.style.display = "flex";
    }
    if (
      down &&
      overlayMessage !== null &&
      context.clock.now() - downSince >= disconnectedAfterMs
    ) {
      overlayMessage.textContent = HEARTBEAT_DISCONNECTED_MESSAGE;
    }
  }

  // A reload the host accepts without navigating leaves this page alive, so the
  // request is throttled rather than latched: an unnoticed non-navigation is
  // retried once the retry window elapses instead of wedging the overlay open
  // for the life of the page.
  function reloadDue(): boolean {
    return (
      reloadRequestedAt === null ||
      context.clock.now() - reloadRequestedAt >= reloadRetryMs
    );
  }

  function reload(): void {
    reloadRequestedAt = context.clock.now();
    try {
      context.nav.reload();
    } catch (error) {
      reloadRequestedAt = null;
      throw error;
    }
  }

  function ping(userTriggered = false): Promise<void> {
    if (inFlight && userTriggered) inFlightUserTriggered = true;
    if (!scope.active || inFlight) return Promise.resolve();
    inFlight = true;
    inFlightUserTriggered = userTriggered;
    const abort = context.net.createAbort();
    activeAbort = abort;
    const deadline =
      abort === null ? null : (
        scope.after(requestTimeoutMs, () => {
          abort.abort();
        })
      );

    return Promise.resolve()
      .then(() =>
        context.net.fetch(HEARTBEAT_PING_PATH, {
          cache: "no-store",
          ...(context.dom.byId(GRAPH_PAGE_STATE_ID) !== null ?
            { headers: { "X-Radius-Workspace-Model": "1" } }
          : {}),
          signal: abort === null ? undefined : abort.signal
        })
      )
      .then(
        (response) => {
          if (!scope.active) return;
          if (!response.ok) {
            recordMiss(inFlightUserTriggered);
            return;
          }
          if (down && reloadDue()) {
            reload();
            return;
          }
          misses = 0;
          return response.json().then((payload) => {
            if (!scope.active) return;
            if (
              context.dom.byId(RESTORING_REPOSITORY_NOTICE_ID) !== null &&
              !readBoolean(payload, "contextRestoring") &&
              reloadDue()
            ) {
              reload();
              return;
            }
            const revision = readString(payload, "workspaceModelRevision");
            if (!revision) return;
            if (
              revision !== workspaceModelRevision &&
              (workspaceModelRevision !== null ||
                readBoolean(payload, "workspaceModelChanged"))
            ) {
              context.dom.dispatch(
                context.dom.document,
                WORKSPACE_MODEL_CHANGED_EVENT
              );
            }
            workspaceModelRevision = revision;
          });
        },
        () => {
          if (scope.active) recordMiss(inFlightUserTriggered);
        }
      )
      .catch((error: unknown) => {
        if (scope.active) {
          context.logger.error("Radius heartbeat recovery failed.", error);
        }
      })
      .finally(() => {
        if (deadline !== null) scope.cancel(deadline);
        if (activeAbort === abort) activeAbort = null;
        inFlight = false;
      });
  }

  scope.every(intervalMs, () => {
    void ping();
  });
  scope.on(context.dom.document, "visibilitychange", () => {
    if (context.dom.document.visibilityState === "visible") void ping(true);
  });
  scope.on(context.page, "focus", () => {
    void ping(true);
  });
  scope.onTeardown(() => {
    activeAbort?.abort();
    activeAbort = null;
  });

  return () => {
    scope.teardown();
  };
}
