// Canvas adapter — the page every repository-scoped renderer serves when the
// panel has no repository. Without one, environment, credential, deployment,
// and graph requests have nothing to target, so the page explains how to
// recover instead of rendering empty lists and controls that do nothing.

import type { CanvasState } from "../shared.js";
import { radiusMark } from "../ui.js";
import { RESTORING_REPOSITORY_NOTICE_ID } from "./restoring-repository-id.js";
import { pageShell } from "./shell.js";

export const MISSING_REPOSITORY_NOTICE_ID = "radius-missing-repository";

// A restored panel's state is still settling until its open finishes, so a
// page waits for that instead of starting requests of its own.
export function repositoryUnavailable(
  state: CanvasState,
  repo: string
): boolean {
  return !repo || state.contextRestoring === true;
}

export function missingRepositoryPage(
  title: string,
  state: CanvasState,
  activeNav?: string
): string {
  // A restored panel resolves its repository moments after the session
  // attaches; the heartbeat reloads this notice once it has.
  const body =
    state.contextRestoring === true ?
      `<div class="rad-heading">
  <h1>${radiusMark(26)}<span>Restoring panel</span></h1>
</div>
<div id="${RESTORING_REPOSITORY_NOTICE_ID}" class="status info" role="status">Restoring this panel's repository…</div>`
    : `<div class="rad-heading">
  <h1>${radiusMark(26)}<span>No repository</span></h1>
</div>
<div id="${MISSING_REPOSITORY_NOTICE_ID}" class="status error" role="alert">This Radius panel has no repository, so it can't show or change environments, credentials, deployments, or application graphs. Ask Copilot in this session to reopen the Radius panel for your repository.</div>`;
  return pageShell(title, body, activeNav);
}
