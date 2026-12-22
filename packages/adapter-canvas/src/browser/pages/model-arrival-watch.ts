import { readString } from "../json.js";
import type { EntryScope, ScopeTimer } from "../lifecycle.js";
import type { AbortHandle, BrowserContext } from "../ports.js";

// How often a view that says no model exists checks again. Matches the
// longest wait between polls while Copilot is generating a model.
export const MODEL_MISSING_RECHECK_MS = 10_000;

export interface ModelArrivalWatch {
  cancel(): void;
}

// While a view says no model exists, ask the server from time to time whether
// that is still true. The check is read-only, so it never builds the graph or
// starts modeling. A model saved from chat, or a run the user started in chat,
// changes the answer, and the page then loads normally.
export function watchForModelArrival(
  context: BrowserContext,
  scope: Pick<EntryScope, "active" | "after" | "cancel">,
  input: {
    readonly repo: string;
    readonly branch: string;
    readonly followWorkspaceBranch: boolean;
    readonly onChange: () => void;
  }
): ModelArrivalWatch {
  let stopped = false;
  let timer: ScopeTimer | null = null;
  let abort: AbortHandle | null = null;
  const live = (): boolean => !stopped && scope.active;

  const schedule = (): void => {
    timer = scope.after(MODEL_MISSING_RECHECK_MS, check);
  };
  const check = (): void => {
    timer = null;
    const request = context.net.createAbort();
    abort = request;
    void context.net
      .fetch("/api/load-graph", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repo: input.repo,
          branch: input.branch,
          followWorkspaceBranch: input.followWorkspaceBranch,
          probeModel: true
        }),
        signal: request?.signal
      })
      .then((response) => response.json())
      .then((payload) => {
        if (!live()) return;
        abort = null;
        if (readString(payload, "modelMissing")) {
          schedule();
          return;
        }
        stopped = true;
        input.onChange();
      })
      .catch((error: unknown) => {
        if (!live()) return;
        abort = null;
        context.logger.error(
          "Radius could not check for a new application model.",
          error
        );
        schedule();
      });
  };

  schedule();
  return {
    cancel() {
      stopped = true;
      if (timer !== null) scope.cancel(timer);
      timer = null;
      abort?.abort();
      abort = null;
    }
  };
}
