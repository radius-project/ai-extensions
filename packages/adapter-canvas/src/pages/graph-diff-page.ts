// Canvas adapter — the application graph diff page: the model compared between
// an explicit committed base branch and head branch.

import { escapeHtml, type CanvasState } from "../shared.js";
import { workspaceBranchForRepo } from "../workspace.js";
import { pageShell } from "./shell.js";
import {
  missingRepositoryPage,
  repositoryUnavailable
} from "./missing-repository.js";
import { graphHeader, graphHeaderClose } from "./graph-header.js";
import { GRAPH_DIFF_SUBTITLE } from "./fragments.js";
import { GRAPH_DIFF_STATE_ID } from "./browser-state-ids.js";
import { renderPageState } from "./page-state.js";
import { browserScriptTag } from "../browser/scripts.js";

// The Modeled and Planned pages turn their primary button into Refresh when a
// retry is recommended. Diff has no primary button, so its Refresh takes the
// same place at the end of the selector row.
const MODELING_REFRESH_BUTTON =
  '<button id="modeling-refresh" type="button" class="rad-btn rad-btn--primary" style="margin-top:0;" hidden>Refresh</button>';

export function graphDiffPage(state: CanvasState = {}): string {
  const targetRepo = state?.diffTargetRepo || state?.contextRepo || "";
  if (repositoryUnavailable(state, targetRepo))
    return missingRepositoryPage("Graph Diff", state);
  const resources = state?.diffResources || [];
  const baseBranch = state?.diffBase || "main";
  const headBranch = state?.diffHead || "";
  const branches = state?.branches || [];
  const branchShas = state?.branchShas || {};

  const branchOptionsBase = branches
    .map((b) => {
      const sha =
        branchShas[b] ? ` (${escapeHtml(branchShas[b].slice(0, 7))})` : "";
      return `<option value="${escapeHtml(b)}"${
        b === baseBranch ? " selected" : ""
      }>${escapeHtml(b)}${sha}</option>`;
    })
    .join("");
  const branchOptionsHead = branches
    .map((b) => {
      const sha =
        branchShas[b] ? ` (${escapeHtml(branchShas[b].slice(0, 7))})` : "";
      return `<option value="${escapeHtml(b)}"${
        b === headBranch ? " selected" : ""
      }>${escapeHtml(b)}${sha}</option>`;
    })
    .join("");

  if (resources.length === 0) {
    return pageShell(
      "Graph Diff",
      `
${graphHeader("graph-diff")}
${GRAPH_DIFF_SUBTITLE}
<input type="hidden" id="diff-repo-select" value="${escapeHtml(targetRepo)}">
<div style="display:flex; gap:16px; align-items:flex-end; margin-bottom:16px; flex-wrap:wrap;">
  <div style="display:flex; flex-direction:column; gap:4px;">
    <label style="font-size:12px; font-weight:600; color:var(--rad-text-tertiary);" for="diff-app">Application</label>
    <select id="diff-app" style="padding:6px 10px; border:1px solid var(--rad-stroke); border-radius:6px; font-size:13px; background:var(--rad-surface); color:var(--rad-text); min-width:200px; width:auto; max-width:400px;">
      <option value="">Loading applications...</option>
    </select>
  </div>
  <div style="display:flex; flex-direction:column; gap:4px;">
    <label style="font-size:12px; font-weight:600; color:var(--rad-text-tertiary);" for="base-branch">Base</label>
    <select id="base-branch" style="padding:6px 10px; border:1px solid var(--rad-stroke); border-radius:6px; font-size:13px; background:var(--rad-surface); color:var(--rad-text); min-width:180px; width:auto; max-width:400px;">
      <option value="">Loading branches...</option>
    </select>
  </div>
  <span aria-label="from base branch to head branch" style="font-size:18px; color:var(--rad-text-tertiary);">→</span>
  <div style="display:flex; flex-direction:column; gap:4px;">
    <label style="font-size:12px; font-weight:600; color:var(--rad-text-tertiary);" for="head-branch">Head</label>
    <select id="head-branch" style="padding:6px 10px; border:1px solid var(--rad-stroke); border-radius:6px; font-size:13px; background:var(--rad-surface); color:var(--rad-text); min-width:180px; width:auto; max-width:400px;">
      <option value="">Loading branches...</option>
    </select>
  </div>
  ${MODELING_REFRESH_BUTTON}
</div>
<div id="diff-status" class="status ${
        state?.diffError ? "error" : "info"
      }" style="${state?.diffModelingFailed ? "display:none;" : ""}">${
        state?.diffError && !state.diffModelingFailed ?
          escapeHtml(state.diffError)
        : state?.diffModelingFailed ? ""
        : "Loading branches…"
      }</div>
<div id="diff-progress-steps" style="font-size:13px; color:var(--rad-text-tertiary); line-height:2;"></div>
<div id="graph-container"></div>
${renderPageState(GRAPH_DIFF_STATE_ID, {
  repo: targetRepo,
  base: baseBranch,
  head: headBranch,
  workspaceBranch: workspaceBranchForRepo(state, targetRepo),
  resources: [],
  modelingError:
    state?.diffModelingFailed && state.diffError ? state.diffError : ""
})}
${browserScriptTag("graph-diff-page")}
${graphHeaderClose()}`
    );
  }
  const added = resources.filter((r) => r.diffStatus === "added").length;
  const removed = resources.filter((r) => r.diffStatus === "removed").length;
  const modified = resources.filter((r) => r.diffStatus === "modified").length;
  const unchanged = resources.filter(
    (r) => r.diffStatus === "unchanged"
  ).length;
  return pageShell(
    "Graph Diff",
    `
${graphHeader("graph-diff")}
${GRAPH_DIFF_SUBTITLE}
<input type="hidden" id="diff-repo-select" value="${escapeHtml(targetRepo)}">
<div style="display:flex; gap:16px; align-items:flex-end; margin-bottom:16px; flex-wrap:wrap;">
  <div style="display:flex; flex-direction:column; gap:4px;">
    <label style="font-size:12px; font-weight:600; color:var(--rad-text-tertiary);" for="diff-app">Application</label>
    <select id="diff-app" style="padding:6px 10px; border:1px solid var(--rad-stroke); border-radius:6px; font-size:13px; background:var(--rad-surface); color:var(--rad-text); min-width:200px; width:auto; max-width:400px;">
      <option value="">Loading applications...</option>
    </select>
  </div>
  <div style="display:flex; flex-direction:column; gap:4px;">
    <label style="font-size:12px; font-weight:600; color:var(--rad-text-tertiary);" for="base-branch">Base</label>
    <select id="base-branch" style="padding:6px 10px; border:1px solid var(--rad-stroke); border-radius:6px; font-size:13px; background:var(--rad-surface); color:var(--rad-text); min-width:180px; width:auto; max-width:400px;">
      ${branchOptionsBase}
    </select>
  </div>
  <span aria-label="from base branch to head branch" style="font-size:18px; color:var(--rad-text-tertiary);">→</span>
  <div style="display:flex; flex-direction:column; gap:4px;">
    <label style="font-size:12px; font-weight:600; color:var(--rad-text-tertiary);" for="head-branch">Head</label>
    <select id="head-branch" style="padding:6px 10px; border:1px solid var(--rad-stroke); border-radius:6px; font-size:13px; background:var(--rad-surface); color:var(--rad-text); min-width:180px; width:auto; max-width:400px;">
      ${branchOptionsHead}
    </select>
  </div>
  ${MODELING_REFRESH_BUTTON}
</div>
<div id="diff-status" class="status ${
      state?.diffError ? "error" : "info"
    }" style="${
      state?.diffError && !state.diffModelingFailed ? "" : "display:none;"
    }">${
      state?.diffError && !state.diffModelingFailed ?
        escapeHtml(state.diffError)
      : ""
    }</div>
<div id="diff-progress-steps" style="font-size:13px; color:var(--rad-text-tertiary); line-height:2;"></div>
<div id="graph-container"></div>
<div id="graph-diff-summary">
<div style="margin-top:12px; font-size:13px;">
  <strong>Changes:</strong>
  <span style="color:var(--rad-success)">+${added} added</span>,
  <span style="color:var(--rad-danger)">-${removed} removed</span>,
  <span style="color:var(--rad-warning)">~${modified} modified</span>,
  ${unchanged} unchanged
</div>
${
  added === 0 && removed === 0 && modified === 0 ?
    `<div style="margin-top:12px; padding:10px 14px; background:var(--rad-bg-subtle); border:1px solid var(--rad-stroke); border-radius:6px; font-size:13px; color:var(--rad-text-tertiary);">✅ No application graph changes detected in this PR. The application model is identical between <strong>${escapeHtml(
      baseBranch
    )}</strong> and <strong>${escapeHtml(headBranch)}</strong>.</div>`
  : ""
}
</div>

${renderPageState(GRAPH_DIFF_STATE_ID, {
  repo: targetRepo,
  base: baseBranch,
  head: headBranch,
  workspaceBranch: workspaceBranchForRepo(state, targetRepo),
  resources,
  modelingError:
    state?.diffModelingFailed && state.diffError ? state.diffError : ""
})}
${browserScriptTag("graph-diff-page")}
${graphHeaderClose()}`
  );
}
