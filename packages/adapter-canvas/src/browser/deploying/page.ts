// Canvas adapter — the Deployments page: application/environment/branch
// selection, the deployment table, deploy dispatch with progress and failure
// reporting, delete confirmation, and resuming a redirected in-flight
// deployment. Translated from the legacy inline script at
// src/pages/deploying/client-deployments.ts into one importable, testable
// module per the Radius Canvas re-architecture.

import { createDeleteDeploymentDialog } from "../delete-dialog.js";
import { loadCleanupDetails } from "../deployment-cleanup.js";
import { deletionInventoryResources } from "../deletion-inventory.js";
import { createEnvironmentConfirmDialog } from "../environment/confirm-dialog.js";
import {
  DELETE_FAILED_STATUS,
  FORCE_DELETE_ORPHAN_NOTICE,
  forceDeletePrompt,
  forcedDeleteSkipNotice,
  probeDeleteConflict,
  readForcedDeleteResult
} from "../force-delete.js";
import { escapeBrowserHtml } from "@radius-project/react-graph/presentation";
import { readBoolean, readNumber, readRecord, readString } from "../json.js";
import { beginEntry, NOOP_TEARDOWN } from "../lifecycle.js";
import { queryValue } from "../query.js";
import { DEPLOYING_PAGE_STATE_ID } from "../../pages/browser-state-ids.js";
import { initializeDeleteRecovery } from "./delete-recovery.js";
import {
  APPLICATIONS_PATH,
  BRANCHES_PATH,
  DEPLOYMENTS_PATH,
  DEPLOY_PATH,
  ENVIRONMENTS_PATH,
  WORKTREE_SHA,
  buildEnvironmentOptions,
  environmentAllowsDeploy,
  environmentNotReadyReason,
  deploymentKey,
  deploymentStatusBlocksMutation,
  parseApplicationListing,
  parseBranchListing,
  parseDeploymentListing,
  parseDeploymentListingWithDiagnostics,
  parseRequiredDeploymentListing,
  parseEnvironmentListing
} from "../repositories.js";
import type { BrowserTeardown, ScopeTimer } from "../lifecycle.js";
import type {
  AbortHandle,
  BrowserContext,
  DomElement,
  DomInputElement,
  DomEventListener,
  DomEventTarget,
  OptionSpec
} from "../ports.js";

import type {
  ApplicationInfo,
  BranchListing,
  DeploymentInfo
} from "../repositories.js";

const ENTRY_KEY = "deploying-page";

export { DEPLOYING_PAGE_STATE_ID };
export const LIST_DEPLOYMENTS_PATH = DEPLOYMENTS_PATH;
export const DELETE_DEPLOYMENT_PATH = "/api/delete-deployment";
export const DEPLOY_STATUS_PATH = "/api/deploy-status";
export const AWS_REPAIR_PATH = "/api/deploy/repair-aws-trust";
export const AWS_REPAIR_BUTTON_ID = "deploy-repair-aws-trust";
export const AWS_REPAIR_HELP_ID = "deploy-repair-aws-trust-help";
export const AWS_REPAIR_STATUS_ID = "deploy-repair-aws-trust-status";
export const COPILOT_DEPLOY_PATH = "/api/deploy/copilot";
export const COPILOT_PUBLISH_BUTTON_ID = "deploy-copilot-publish";
export const COPILOT_PUBLISH_STATUS_ID = "deploy-copilot-publish-status";
// How often the page checks for the deploy Copilot starts. Copilot may spend
// minutes on the modeling stages first, so the page waits until it starts or
// the user closes the dialog.
export const COPILOT_DEPLOY_POLL_MS = 5000;
// After this long without a deploy from Copilot, the dialog says so and
// Deploy works again, but the page keeps watching: the user may still be
// answering Copilot's question, or a stage may still be running.
export const COPILOT_START_SOFT_LIMIT_MS = 5 * 60 * 1000;
export const COPILOT_NOT_STARTED_NOTE =
  "Copilot hasn't started a deploy yet. Check the chat.";

// Safety caps: a deploy-status poll that goes this many ticks without the
// server confirming the same deploy is still running falls back to whatever
// the deployments listing already shows, rather than polling forever. While
// the server confirms it, the page keeps polling: the server's own watch
// window ends every deploy with an outcome.
export const DEPLOY_WORKFLOW_POLL_MS = 2500;
export const DEPLOY_WORKFLOW_POLL_LIMIT = 720; // ~30 min at 2.5s/tick
export const DEPLOY_FAILED_HANDOFF_POLL_LIMIT = 20;
export const DEPLOY_AUTO_HIDE_MS = 2500;
export const RESUME_POLL_MS = 2500;
export const RESUME_POLL_LIMIT = 720; // ~30 min at 2.5s/tick
// A fresh listing runs a full GitHub lookup per environment, so an in-flight
// deploy refreshes it on a slower cadence than its status poll.
export const IN_FLIGHT_LIST_REFRESH_MS = 15_000;
export const IN_FLIGHT_LIST_SLOW_REFRESH_MS = 60_000;
export const IN_FLIGHT_LIST_FAST_WINDOW_MS = 120_000;
// How long the page follows an app delete. The app delete workflows set no job
// limit; an AWS delete that removes an RDS database can take far longer than
// the old 3 minutes (see docs/eng/CLOUD_E2E_RUNBOOK.md). After this, the row
// shows its real status from GitHub without a completion message.
export const DELETE_POLL_MAX_MS = 30 * 60 * 1000;

const ARROW_SVG =
  '<svg class="rad-applink-arrow" width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M7 17L17 7M17 7H8M17 7V16" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const NO_DEPLOYMENTS_ROW =
  '<tr><td class="rad-table__env" colspan="6">No application deployments yet.</td></tr>';
const LOADING_ROW =
  '<tr><td colspan="6" style="color:var(--rad-text-tertiary);">Loading deployments…</td></tr>';
const RETRY_ROW =
  '<tr><td colspan="6" style="color:var(--rad-text-tertiary);">Could not load deployments. Retrying…</td></tr>';
const LOAD_FAILURE_ROW =
  '<tr><td colspan="6" style="color:var(--rad-text-tertiary);">Could not load deployments.</td></tr>';

// A deleting row carries no run URL of its own, so the inline status is the
// only place the dispatched delete run is reachable from. Only an absolute
// https URL is rendered: anything else could turn a server-supplied string
// into a javascript: or relative navigation.
export function workflowRunLink(runUrl: string): string {
  if (runUrl.indexOf("https://") !== 0) return "";
  return `<br><a href="${escapeBrowserHtml(runUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--rad-link);">View delete workflow run in GitHub ↗</a>`;
}

export interface DeployingPageOptions {
  repo: string;
  /** Nonce for mutating requests; run-command hand-off is rejected without it. */
  mutationNonce: string;
  // The current worktree/session branch. Never defaulted to "main" here: the
  // caller (the page renderer) supplies it, matching the branch the session
  // is actually on.
  branch: string;
}

export type DeploymentRecord = DeploymentInfo;

interface DeploymentRow extends DeploymentRecord {
  synthetic: boolean;
}

type DeploymentListingResult = { ok: boolean; payload: unknown } | null;

interface DeleteTarget {
  app: string;
  environment: string;
  forced: boolean;
  runUrl: string;
  previousDeploymentId?: string;
  previousPreflightRunUrl?: string;
}

// A row can still show the previous delete's failure until GitHub records this
// run, and a forced delete is only offered on such a row. Only a failure tied
// to this delete stops the poll: its run, or failing that, a record newer than
// the one the user deleted. Without either, keep polling. A delete that failed
// before it changed anything leaves the row in place with a note naming its run.
function deleteFailure(
  row: DeploymentRecord,
  target: DeleteTarget
): "failed" | "stopped" | null {
  const failedRun = row.status === DELETE_FAILED_STATUS ? row.runUrl : "";
  const stoppedRun =
    row.preflightFailure?.workflow === "delete" ?
      row.preflightFailure.runUrl
    : "";
  if (target.runUrl.startsWith("https://")) {
    const runUrl = target.runUrl.toLowerCase();
    return (
      failedRun.toLowerCase() === runUrl ? "failed"
      : stoppedRun.toLowerCase() === runUrl ? "stopped"
      : null
    );
  }
  if (
    row.status === DELETE_FAILED_STATUS &&
    !!target.previousDeploymentId &&
    !!row.deploymentId &&
    row.deploymentId !== target.previousDeploymentId
  )
    return "failed";
  return (
      stoppedRun &&
        target.previousPreflightRunUrl !== undefined &&
        stoppedRun !== target.previousPreflightRunUrl
    ) ?
      "stopped"
    : null;
}

interface DeploymentOverride {
  app: string;
  environment: string;
  status: "pending" | "deleting";
}

interface DeployHandoff {
  pending: boolean;
  state: string;
}

interface DeployStatusPayload {
  status: string;
  error: string;
  deployRunUrl: string;
  errorKind: string;
  errorBranch: string;
  errorPaths: string;
  repairing: boolean;
  handoff: DeployHandoff;
  active: boolean;
  attempt: { targetRepo: string; environment: string };
  generation: number;
}

interface DeployFailureDetails {
  app: string;
  environment: string;
  // Which deploy failed, so an action on this panel names it.
  generation: number;
  errorText: string;
  runUrl: string;
  errorKind: string;
  errorBranch: string;
  errorPaths: string;
  repairing: boolean;
  handoff: DeployHandoff;
}

interface Registration {
  target: DomEventTarget;
  type: string;
  listener: DomEventListener;
}

function bind(
  registrations: Registration[],
  target: DomEventTarget,
  type: string,
  listener: DomEventListener
): void {
  target.addEventListener(type, listener);
  registrations.push({ target, type, listener });
}

function release(registrations: Registration[]): void {
  for (const registration of registrations.splice(0)) {
    registration.target.removeEventListener(
      registration.type,
      registration.listener
    );
  }
}

// Optimistic per-row overrides are keyed by app AND environment together so
// an in-flight operation on one pair can never be mistaken for, or clobber,
// the state of a different app/environment pair.
export function opKey(app: string, environment: string): string {
  return deploymentKey(app, environment);
}

export function deploymentStatusMarkup(status: string): string {
  const labels: Record<string, string> = {
    success: "Success",
    failed: "Failed",
    pending: "Pending",
    unverified: "History not verified",
    deleting: "Deleting…",
    "delete-failed": "Delete failed"
  };
  return labels[status] ?? labels.pending;
}

export function parseDeploymentRecords(payload: unknown): DeploymentRecord[] {
  return parseDeploymentListingWithDiagnostics(payload);
}

function parseHandoff(payload: unknown): DeployHandoff {
  const handoff = readRecord(payload, "handoff");
  return {
    pending: readBoolean(handoff, "pending"),
    state: readString(handoff, "state") || "idle"
  };
}

function parseDeployStatus(payload: unknown): DeployStatusPayload {
  const attempt = readRecord(payload, "attempt");
  return {
    status: readString(payload, "status"),
    error: readString(payload, "error"),
    deployRunUrl: readString(payload, "deployRunUrl"),
    errorKind: readString(payload, "errorKind"),
    errorBranch: readString(payload, "errorBranch"),
    errorPaths: readString(payload, "errorPaths"),
    repairing: readBoolean(payload, "repairing"),
    handoff: parseHandoff(payload),
    active: readBoolean(payload, "active"),
    attempt: {
      targetRepo: readString(attempt, "targetRepo"),
      environment: readString(attempt, "environment")
    },
    generation: readNumber(payload, "generation") ?? 0
  };
}

function providerFor(
  providers: Readonly<Record<string, string>>,
  environment: string
): string {
  // The environment selector and this map are populated from the same parsed
  // listing, whose parser normalizes missing providers to Azure.
  return providers[environment];
}

// A redirect (e.g. from the Planned or Deployed graph) may carry ?app= for an
// application not yet in the listing; offer it rather than silently ignoring
// the redirect's intent.
export function buildDeployApplicationOptions(
  applications: readonly ApplicationInfo[],
  preselect: string
): OptionSpec[] {
  const options: OptionSpec[] = applications.map((application) => ({
    value: application.name,
    label: application.name
  }));
  if (preselect === "") return options;
  const index = options.findIndex((option) => option.value === preselect);
  if (index >= 0) {
    options[index] = { ...options[index], selected: true };
    return options;
  }
  return [{ value: preselect, label: preselect, selected: true }, ...options];
}

// Bespoke rather than repositories.ts's buildBranchOptions: the desired-branch
// precedence and the empty/failed-listing fallback to a single CTX_BRANCH
// option are both specific to this page's legacy behavior.
export function buildDeployBranchOptions(
  listing: BranchListing,
  ctxBranch: string
): OptionSpec[] {
  if (listing.branches.length === 0) {
    return [{ value: ctxBranch, label: ctxBranch, selected: true }];
  }
  const desired = listing.workspaceBranch || ctxBranch;
  const branches = listing.branches.slice();
  if (desired !== "" && !branches.some((branch) => branch.name === desired)) {
    branches.unshift({ name: desired, sha: WORKTREE_SHA });
  }
  return branches.map((branch) => ({
    value: branch.name,
    label:
      branch.name +
      (branch.sha === WORKTREE_SHA ? " (worktree)"
      : branch.sha ? ` (${branch.sha.slice(0, 7)})`
      : ""),
    selected: branch.name === desired
  }));
}

function buildDeploymentRows(
  deployments: readonly DeploymentRecord[],
  overrides: ReadonlyMap<string, DeploymentOverride>
): DeploymentRow[] {
  const present = new Set<string>();
  for (const deployment of deployments) {
    present.add(opKey(deployment.app, deployment.environment));
    for (const override of overrides.values())
      if (override.environment === deployment.environment)
        present.add(opKey(override.app, override.environment));
  }
  // Surface just-started operations GitHub hasn't recorded yet as synthetic
  // rows. "deleting" is excluded: a delete always acts on an existing row, so
  // its record is recolored in place rather than shown as a phantom.
  const synthetic: DeploymentRow[] = [];
  for (const override of overrides.values()) {
    const key = opKey(override.app, override.environment);
    if (present.has(key) || override.status === "deleting") continue;
    synthetic.push({
      app: override.app,
      environment: override.environment,
      status: override.status,
      runUrl: "",
      synthetic: true
    });
  }
  const rows: DeploymentRow[] = [
    ...synthetic,
    ...deployments.map((deployment) => ({ ...deployment, synthetic: false }))
  ];
  return rows;
}

function computeBlockedEnvironments(
  rows: readonly DeploymentRow[],
  overrides: ReadonlyMap<string, DeploymentOverride>
): Map<string, string> {
  const blocked = new Map<string, string>();
  for (const row of rows) {
    const forced = [...overrides.values()].find(
      (override) => override.environment === row.environment
    )?.status;
    const status = forced ?? row.status;
    if (deploymentStatusBlocksMutation(status)) {
      blocked.set(row.environment, status);
    }
  }
  return blocked;
}

function renderDeploymentRow(
  row: DeploymentRow,
  overrides: ReadonlyMap<string, DeploymentOverride>
): string {
  const forced = [...overrides.values()].find(
    (override) => override.environment === row.environment
  )?.status;
  const status = forced ?? row.status;
  const statusHtml = deploymentStatusMarkup(status);
  const deployedHref = `/?page=deployed&environment=${encodeURIComponent(row.environment)}&application=${encodeURIComponent(row.app)}`;
  const known = row.identity?.state === "known";
  const pending = row.identity?.state === "pending" ? row.identity : null;
  const monitorCell =
    row.diagnostic ? `<span>${escapeBrowserHtml(row.diagnostic)}</span>`
    : known ?
      `<a class="rad-monitor-link" href="${escapeBrowserHtml(deployedHref)}" title="Monitor the deployed application graph">Monitor Graph</a>`
    : row.synthetic ? "<span>Waiting for workflow evidence.</span>"
    : `<span>${escapeBrowserHtml(row.identity && row.identity.state !== "known" ? row.identity.reason : "Application identity is unavailable.")}</span>`;
  const preflight = row.preflightFailure;
  const preflightNote =
    preflight ?
      `<span class="rad-deploy-note">The last ${preflight.workflow} failed before it changed anything.${
        /^https:\/\/github\.com\//.test(preflight.runUrl) ?
          ` <a href="${escapeBrowserHtml(preflight.runUrl)}" target="_blank" rel="noopener noreferrer" title="View the failed workflow run on GitHub">View failed run</a>`
        : ""
      }</span>`
    : "";
  const workflowCell =
    /^https:\/\/github\.com\//.test(row.runUrl) ?
      `<a class="rad-deploy-applink" href="${escapeBrowserHtml(row.runUrl)}" target="_blank" rel="noopener noreferrer" title="View workflow run on GitHub">${ARROW_SVG}View Run</a>`
    : '<span class="rad-cell-empty">—</span>';
  const deleteDisabled =
    !known || deploymentStatusBlocksMutation(status) || row.synthetic ?
      " disabled"
    : "";
  const appName = escapeBrowserHtml(row.app);
  const envName = escapeBrowserHtml(row.environment);
  return (
    "<tr>" +
    `<td class="rad-table__env">${
      known ?
        `<a class="rad-deploy-applink" href="${escapeBrowserHtml(deployedHref)}" title="View deployed application graph">${ARROW_SVG}${appName}</a>`
      : row.synthetic ? appName
      : pending ?
        escapeBrowserHtml(pending.application ?? "Waiting for workflow")
      : "Application identity unavailable"
    }</td>` +
    `<td>${envName}</td>` +
    `<td>${statusHtml}${preflightNote}</td>` +
    `<td>${monitorCell}</td>` +
    `<td>${workflowCell}</td>` +
    `<td class="rad-table__actions"><button class="rad-btn rad-btn--danger-outline js-del-dep"${deleteDisabled} data-env="${envName}" data-app="${appName}" style="margin:0;">Delete Deployment</button>${
      (
        (row.cleanupSelection ||
          row.recovery?.canMarkCleanupComplete ||
          row.diagnostic) &&
        !row.synthetic &&
        (!known || status !== "success") &&
        (!deploymentStatusBlocksMutation(status) || status === "unverified")
      ) ?
        `<button type="button" class="rad-btn rad-btn--secondary js-cleanup-dep" data-env="${envName}" style="margin:0;">Load cleanup details</button>`
      : ""
    }</td>` +
    "</tr>"
  );
}

export function initializeDeployingPage(
  context: BrowserContext,
  options: DeployingPageOptions
): BrowserTeardown {
  const deployBtn = context.dom.inputById("deploy-now-btn");
  const appSelect = context.dom.selectById("deploy-app-select");
  const envSelect = context.dom.selectById("deploy-env-select");
  const inlineStatus = context.dom.byId("deploy-inline-status");
  const tableBody = context.dom.byId("deploy-table-body");
  if (!deployBtn || !appSelect || !envSelect || !inlineStatus || !tableBody) {
    return NOOP_TEARDOWN;
  }

  const branchSelect = context.dom.selectById("deploy-branch-select");
  const progressModal = context.dom.byId("deploy-progress-modal");
  const progressSpinner = context.dom.byId("deploy-progress-spinner");
  const progressFailIcon = context.dom.byId("deploy-progress-failicon");
  const progressTitle = context.dom.byId("deploy-progress-title");
  const progressSubtitle = context.dom.byId("deploy-progress-subtitle");
  const progressLinks = context.dom.byId("deploy-progress-links");
  const progressFailActions = context.dom.byId("deploy-progress-fail-actions");
  const failRepairNote = context.dom.byId("deploy-fail-repair-note");
  const backBtn = context.dom.byId("deploy-fail-back");

  const entry = beginEntry(context, ENTRY_KEY);
  if (!entry) return NOOP_TEARDOWN;
  entry.onTeardown(
    initializeDeleteRecovery(context, options.repo, options.mutationNonce)
  );

  let providers: Record<string, string> = {};
  let environmentStatuses: Record<string, string> = {};
  let hasApplications = false;
  let hasEnvironments = false;
  const overrides = new Map<string, DeploymentOverride>();
  // Advanced whenever the user closes the deploy dialog or starts another
  // deploy, so a late answer can tell whether its dialog is still the one on
  // screen.
  let dialogTurn = 0;
  // Which deploy owns the dialog, the Deploy button and the banner. Each
  // Deploy click, Copilot hand-off and redirected deploy takes it. A deploy
  // that lost it keeps following its own run and row but leaves those shared
  // controls alone, so it cannot hide or replace a newer deploy's dialog.
  let dialogOwner = 0;
  // Shows a pending row and returns a release that removes only that row's
  // own override, so an older deploy cannot clear a newer one's row.
  const holdPending = (app: string, environment: string): (() => void) => {
    const key = opKey(app, environment);
    const held: DeploymentOverride = { app, environment, status: "pending" };
    overrides.set(key, held);
    return () => {
      if (overrides.get(key) === held) overrides.delete(key);
    };
  };
  // The dialog's wait for a deploy that Copilot starts in the chat. Deploy is
  // blocked until that deploy starts; after that its pending row blocks it.
  let copilotWait: {
    poll: ScopeTimer;
    release: (() => void) | null;
    preparing: boolean;
    hide: ScopeTimer | null;
  } | null = null;
  // Environments whose own deployment record is in lastRecords, kept in step
  // with every change to it. A row added only for an environment's diagnostic
  // is not that record: it carries no run link, so an in-flight deploy keeps
  // refreshing past it.
  let listedEnvironments = new Set<string>();
  let deployedEnvs = new Map<string, string>();
  let lastRecords: readonly DeploymentRecord[] = [];

  const inlineBindings: Registration[] = [];
  const rowBindings: Registration[] = [];
  const copyBindings: Registration[] = [];

  let deploymentsAbort: AbortHandle | null = null;
  let deploymentsRequest = 0;
  let deploymentsLoading = false;
  // The fresh listing still loading, so the delete poll can wait for its
  // answer instead of aborting it and starting another GitHub lookup.
  let freshListing: Promise<DeploymentListingResult> | null = null;

  // Renders the dismissible status banner.
  // The message uses textContent by default so server-provided strings can
  // never inject markup; isHtml is only for intentionally-built, escaped
  // markup produced below.
  // Counts messages shown or dismissed, so a late follow-up can tell whether
  // the message it means to extend is still the one on screen.
  let inlineShown = 0;
  const showInline = (
    kind: "success" | "error" | "info",
    message: string,
    isHtml = false
  ): void => {
    inlineShown++;
    inlineStatus.style.display = "flex";
    inlineStatus.className = `rad-inline rad-inline--${kind}`;
    release(inlineBindings);
    inlineStatus.replaceChildren();
    const icon = context.dom.createElement("span");
    icon.className = "rad-inline__icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent =
      kind === "error" ? "⚠"
      : kind === "success" ? "✓"
      : "i";
    const body = context.dom.createElement("span");
    body.className = "rad-inline__msg";
    if (isHtml) body.innerHTML = message;
    else body.textContent = message;
    const close = context.dom.createElement("button");
    close.setAttribute("type", "button");
    close.className = "rad-inline__close";
    close.setAttribute("aria-label", "Dismiss");
    close.textContent = "✕";
    bind(inlineBindings, close, "click", () => {
      inlineShown++;
      inlineStatus.style.display = "none";
    });
    inlineStatus.appendChild(icon);
    inlineStatus.appendChild(body);
    inlineStatus.appendChild(close);
  };

  // The primary button adapts to what's missing: no applications → "Create
  // Application"; an application but no environments → "Create Environment";
  // otherwise "Deploy", enabled once app+env are chosen and the selected
  // environment has no in-progress operation blocking a new deploy.
  const refreshDeployBtn = (): void => {
    if (!hasApplications) {
      deployBtn.dataset.mode = "create-app";
      deployBtn.textContent = "Create Application";
      deployBtn.disabled = false;
      return;
    }
    if (!hasEnvironments) {
      deployBtn.dataset.mode = "create-env";
      deployBtn.textContent = "Create Environment";
      deployBtn.disabled = false;
      return;
    }
    deployBtn.dataset.mode = "deploy";
    deployBtn.textContent = "Deploy";
    const selectedEnvironment = envSelect.value;
    const blockedStatus =
      selectedEnvironment ? deployedEnvs.get(selectedEnvironment) : undefined;
    const selectedEnvironmentStatus =
      environmentStatuses[selectedEnvironment] ?? "";
    const environmentReady =
      selectedEnvironment !== "" &&
      environmentAllowsDeploy(selectedEnvironmentStatus);
    deployBtn.disabled =
      !(options.repo && appSelect.value && selectedEnvironment) ||
      Boolean(blockedStatus) ||
      !environmentReady ||
      Boolean(copilotWait?.preparing);
    if (copilotWait?.preparing) {
      deployBtn.setAttribute(
        "title",
        "Copilot is deploying in the chat. Close the dialog to deploy again."
      );
    } else if (blockedStatus) {
      deployBtn.setAttribute(
        "title",
        blockedStatus === "deleting" ?
          `Application is being deleted from environment "${selectedEnvironment}". Wait for the delete to finish before deploying again.`
        : `A deployment is already in progress in environment "${selectedEnvironment}". Wait for it to finish before deploying again.`
      );
    } else if (!environmentReady && selectedEnvironment !== "") {
      deployBtn.setAttribute(
        "title",
        environmentNotReadyReason(
          selectedEnvironment,
          selectedEnvironmentStatus
        )
      );
    } else {
      deployBtn.removeAttribute("title");
    }
  };

  const loadApplications = (): Promise<void> => {
    if (!options.repo) {
      context.dom.setOptions(appSelect, [
        { value: "", label: "No repository" }
      ]);
      return Promise.resolve();
    }
    return context.net
      .fetch(`${APPLICATIONS_PATH}?repo=${encodeURIComponent(options.repo)}`)
      .then((response) => response.json())
      .then((payload) => {
        if (!entry.active) return;
        const applications = parseApplicationListing(payload);
        hasApplications = applications.length > 0;
        if (applications.length === 0) {
          context.dom.setOptions(appSelect, [
            { value: "", label: "No applications" }
          ]);
          refreshDeployBtn();
          return;
        }
        context.dom.setOptions(
          appSelect,
          buildDeployApplicationOptions(
            applications,
            queryValue(context.nav.search, "app")
          )
        );
        refreshDeployBtn();
      })
      .catch((error: unknown) => {
        if (!entry.active) return;
        context.logger.error("Radius applications could not load.", error);
        context.dom.setOptions(appSelect, [
          { value: "", label: "Could not load" }
        ]);
      });
  };

  const loadEnvironmentsDropdown = (): Promise<void> => {
    if (!options.repo) {
      context.dom.setOptions(envSelect, [
        { value: "", label: "No repository" }
      ]);
      return Promise.resolve();
    }
    return context.net
      .fetch(`${ENVIRONMENTS_PATH}?repo=${encodeURIComponent(options.repo)}`)
      .then((response) => response.json())
      .then((payload) => {
        if (!entry.active) return;
        const listing = parseEnvironmentListing(payload);
        hasEnvironments = listing.environments.length > 0;
        if (listing.environments.length === 0) {
          context.dom.setOptions(envSelect, [
            { value: "", label: "No environments" }
          ]);
          refreshDeployBtn();
          return;
        }
        const nextProviders: Record<string, string> = {};
        const nextStatuses: Record<string, string> = {};
        for (const environment of listing.environments) {
          nextProviders[environment.name] = environment.provider;
          nextStatuses[environment.name] = environment.status;
        }
        const repairable = (failure: DeployFailureDetails | null) =>
          failure?.errorKind === "cloud-auth-drift" &&
          providerFor(providers, failure.environment) !== "aws" &&
          nextProviders[failure.environment] === "aws";
        const redraw = repairable(shownFailure) ? shownFailure : null;
        providers = nextProviders;
        environmentStatuses = nextStatuses;
        // A failure drawn before the listing could not offer Repair.
        if (redraw) showDeployFailed(redraw);
        context.dom.setOptions(
          envSelect,
          buildEnvironmentOptions(
            listing.environments,
            queryValue(context.nav.search, "env")
          )
        );
        refreshDeployBtn();
      })
      .catch((error: unknown) => {
        if (!entry.active) return;
        context.logger.error("Radius environments could not load.", error);
        context.dom.setOptions(envSelect, [
          { value: "", label: "Could not load" }
        ]);
      });
  };

  // Populates the Branch dropdown the deploy dispatch reads its --ref from,
  // defaulting to the session/worktree branch.
  const loadBranches = (): Promise<void> => {
    if (!branchSelect) return Promise.resolve();
    if (!options.repo) {
      context.dom.setOptions(branchSelect, [
        { value: options.branch, label: options.branch, selected: true }
      ]);
      return Promise.resolve();
    }
    return context.net
      .fetch(BRANCHES_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repo: options.repo })
      })
      .then((response) => response.json())
      .then((payload) => {
        if (!entry.active) return;
        const listing = parseBranchListing(payload);
        context.dom.setOptions(
          branchSelect,
          buildDeployBranchOptions(listing, options.branch)
        );
      })
      .catch((error: unknown) => {
        if (!entry.active) return;
        context.logger.error("Radius branches could not load.", error);
        context.dom.setOptions(branchSelect, [
          { value: options.branch, label: options.branch, selected: true }
        ]);
      });
  };

  const wireDeleteButtons = (): void => {
    release(rowBindings);
    for (const button of context.dom.all(context.dom.document, ".js-del-dep")) {
      bind(rowBindings, button, "click", () => {
        openDeleteModal(
          button.getAttribute("data-app") ?? "",
          button.getAttribute("data-env") ?? "",
          button
        );
      });
    }
    for (const button of context.dom.all(
      context.dom.document,
      ".js-cleanup-dep"
    )) {
      bind(rowBindings, button, "click", () => {
        const selected = lastRecords.find(
          (row) => row.environment === button.getAttribute("data-env")
        );
        if (
          !selected ||
          preparingCleanup.has(selected.environment) ||
          (!selected.cleanupSelection &&
            !selected.diagnostic &&
            !selected.recovery?.canMarkCleanupComplete) ||
          (deploymentStatusBlocksMutation(
            rowStatus(selected.app, selected.environment)
          ) &&
            selected.status !== "unverified")
        )
          return;
        preparingCleanup.add(selected.environment);
        button.setAttribute("disabled", "");
        button.setAttribute("aria-busy", "true");
        showInline("info", "Loading cleanup details…");
        void loadCleanupDetails(
          context,
          options.repo,
          selected.environment,
          options.mutationNonce,
          selected.diagnostic ? undefined : selected
        )
          .then(({ deployment, prepared }) => {
            if (!entry.active || !lastRecords.includes(selected)) return;
            lastRecords = [
              ...lastRecords.filter(
                (row) => row.environment !== selected.environment
              ),
              ...(deployment ? [deployment] : [])
            ];
            if (deployment) listedEnvironments.add(selected.environment);
            else listedEnvironments.delete(selected.environment);
            if (!prepared || !deployment?.recovery) {
              renderDeployments();
              showInline(
                "info",
                deployment ?
                  "History verified. Select Load cleanup details for the displayed run to confirm external cleanup."
                : "History verified. No deployment remains tracked."
              );
              return;
            }
            cleanupTarget = deployment;
            const label =
              deployment.app ||
              `${options.repo}/run-${deployment.recovery.runId}@${deployment.recovery.runAttempt}`;
            showInline(
              "info",
              "Cleanup details verified. Confirm external cleanup for this run."
            );
            button.removeAttribute("disabled");
            context.focus.focus(button);
            cleanupDialog?.open(label, deployment.environment);
          })
          .catch((error: unknown) => {
            if (!entry.active || !lastRecords.includes(selected)) return;
            showInline(
              "error",
              error instanceof Error ?
                error.message
              : "Cleanup details could not load."
            );
          })
          .finally(() => {
            preparingCleanup.delete(selected.environment);
            if (entry.active) {
              button.removeAttribute("disabled");
              button.removeAttribute("aria-busy");
            }
          });
      });
    }
  };
  const preparingCleanup = new Set<string>();

  // Repaints the table from the newest records already held plus the local
  // overrides, so an optimistic row never waits on a round trip. A `fresh=1`
  // listing bypasses the cache and can take tens of seconds, and a just-started
  // deploy that shows no row for that long reads as a deploy that never
  // registered.
  const renderDeployments = (): void => {
    const focused = context.focus.active();
    const focusedCleanupEnvironment =
      (
        focused &&
        context.dom
          .all(context.dom.document, ".js-cleanup-dep")
          .includes(focused)
      ) ?
        focused.getAttribute("data-env")
      : null;
    const rows = buildDeploymentRows(lastRecords, overrides);
    if (rows.length === 0) {
      deployedEnvs = new Map();
      refreshDeployBtn();
      tableBody.innerHTML = NO_DEPLOYMENTS_ROW;
      if (focusedCleanupEnvironment) context.focus.focus(deployBtn);
      return;
    }
    deployedEnvs = computeBlockedEnvironments(rows, overrides);
    refreshDeployBtn();
    tableBody.innerHTML = rows
      .map((row) => renderDeploymentRow(row, overrides))
      .join("");
    wireDeleteButtons();
    if (focusedCleanupEnvironment)
      context.focus.focus(
        context.dom
          .all(context.dom.document, ".js-cleanup-dep")
          .find(
            (button) =>
              button.getAttribute("data-env") === focusedCleanupEnvironment
          ) ?? deployBtn
      );
  };

  // True once there is something real to show. A placeholder — loading, retry
  // or failure — must never replace it: blanking the table would discard a
  // pending row for an operation that is still running.
  const hasRenderableRows = (): boolean =>
    overrides.size > 0 || lastRecords.length > 0;

  let deleteLogin: string | undefined;
  // A background refresh (quiet) keeps the current rows on screen until the
  // new data arrives, so periodic in-flight polling doesn't flash the table
  // back to a loading placeholder on every tick. Requests are aborted and
  // superseded by identity so a slow, out-of-order response can never
  // overwrite a table already repainted by a newer request.
  const loadDeployments = (
    fresh = false,
    quiet = false
  ): Promise<DeploymentListingResult> => {
    if (!options.repo) {
      tableBody.innerHTML = NO_DEPLOYMENTS_ROW;
      return Promise.resolve(null);
    }
    if (!quiet) {
      if (hasRenderableRows()) renderDeployments();
      else tableBody.innerHTML = LOADING_ROW;
    }
    deploymentsAbort?.abort();
    deploymentsAbort = context.net.createAbort();
    const request = ++deploymentsRequest;
    deploymentsLoading = true;
    const url = `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(options.repo)}${fresh ? "&fresh=1" : ""}`;
    const loading: Promise<DeploymentListingResult> = context.net
      .fetch(
        url,
        deploymentsAbort ? { signal: deploymentsAbort.signal } : undefined
      )
      .then((response) =>
        response.json().then((payload: unknown) => ({
          ok: response.ok,
          payload
        }))
      )
      .then((result) => {
        if (!entry.active || request !== deploymentsRequest) return null;
        // A transient failure returns { deployments: [], error }. Don't
        // render that as "no deployments" (which would hide real rows).
        if (readString(result.payload, "error")) {
          if (!quiet && !hasRenderableRows()) tableBody.innerHTML = RETRY_ROW;
          return result;
        }
        deleteLogin = readString(result.payload, "deleteLogin") || undefined;
        lastRecords = parseDeploymentListingWithDiagnostics(
          result.payload,
          lastRecords
        );
        // A run that is still starting has no run link yet, so it is not the
        // record an in-flight deploy waits for.
        listedEnvironments = new Set(
          parseDeploymentListing(result.payload)
            .filter((record) => record.runUrl)
            .map((record) => record.environment)
        );
        renderDeployments();
        return result;
      })
      .catch((error: unknown) => {
        if (!entry.active || request !== deploymentsRequest) return null;
        if (error instanceof Error && error.name === "AbortError") return null;
        context.logger.error("Radius deployments could not load.", error);
        if (!quiet && !hasRenderableRows()) {
          tableBody.innerHTML = LOAD_FAILURE_ROW;
        }
        return null;
      })
      .finally(() => {
        if (request === deploymentsRequest) {
          deploymentsLoading = false;
          freshListing = null;
        }
      });
    freshListing = fresh ? loading : null;
    return loading;
  };

  // While a deploy is in flight, quietly refresh the listing until the real
  // record replaces the optimistic row. Each fresh listing outlasts several
  // status ticks, so a refresh never starts while another listing is loading:
  // aborting it would discard its answer while the server keeps working. The
  // caller's initial load counts as the first refresh.
  const createInFlightListRefresh = (): ((elapsedMs: number) => void) => {
    let lastRefreshAt = 0;
    return (elapsedMs) => {
      const interval =
        elapsedMs < IN_FLIGHT_LIST_FAST_WINDOW_MS ?
          IN_FLIGHT_LIST_REFRESH_MS
        : IN_FLIGHT_LIST_SLOW_REFRESH_MS;
      if (deploymentsLoading || elapsedMs - lastRefreshAt < interval) return;
      lastRefreshAt = elapsedMs;
      void loadDeployments(true, true);
    };
  };

  // The status the table is showing for this row, including an optimistic
  // override, so the conflict probe only runs for a delete that has failed.
  const rowStatus = (app: string, environment: string): string => {
    const override = overrides.get(opKey(app, environment));
    if (override) return override.status;
    const record = lastRecords.find(
      (row) => row.app === app && row.environment === environment
    );
    return record ? record.status : "";
  };

  // The probe makes the server list and download a workflow artifact, so the
  // button can sit for seconds before the dialog opens. The row is marked busy
  // for that whole wait: without it the click looks ignored, and a second click
  // would start a second probe and open a second dialog behind the first.
  const probing = new Set<string>();
  const deletionTargets = new Map<
    string,
    {
      deploymentId: string;
      runUrl: string;
      runAttempt: number;
      provider: string;
      deleteLogin: string;
    }
  >();

  const setDeleteBusy = (
    app: string,
    environment: string,
    busy: boolean
  ): void => {
    for (const button of context.dom.all(context.dom.document, ".js-del-dep")) {
      if (
        button.getAttribute("data-app") !== app ||
        button.getAttribute("data-env") !== environment
      ) {
        continue;
      }
      if (busy) {
        button.setAttribute("disabled", "");
        button.setAttribute("aria-busy", "true");
      } else {
        button.removeAttribute("disabled");
        button.removeAttribute("aria-busy");
      }
    }
  };

  // The Deployments page never loads a deployed graph, so the inventory that
  // names what a teardown destroys has to be fetched for the row being
  // deleted. Fails closed: any error, or an inventory that does not verify
  // against this exact pair, opens the dialog with its generic warning rather
  // than risk naming another deployment's resources.
  const loadDeletionInventory = (
    app: string,
    environment: string
  ): Promise<readonly unknown[]> => {
    if (!options.repo || !app || !environment) return Promise.resolve([]);
    const url =
      `/api/deployed-graph?repo=${encodeURIComponent(options.repo)}` +
      `&application=${encodeURIComponent(app)}` +
      `&environment=${encodeURIComponent(environment)}`;
    return context.net
      .fetch(url)
      .then((response) => response.json())
      .then((payload) => deletionInventoryResources(payload, app, environment))
      .catch((error: unknown) => {
        context.logger.error(
          "Radius deletion inventory could not be loaded.",
          error
        );
        return [];
      });
  };

  const openDeleteModal = (
    app: string,
    environment: string,
    invoker: DomElement
  ): void => {
    if (!dialog) return;
    const key = opKey(app, environment);
    const selected = lastRecords.find(
      (row) => row.app === app && row.environment === environment
    );
    if (
      selected?.identity?.state !== "known" ||
      !selected.deploymentId ||
      !selected.runUrl ||
      !selected.runAttempt ||
      !selected.provider ||
      !deleteLogin
    ) {
      showInline(
        "error",
        "The deployment or GitHub account could not be verified. Refresh the deployment listing."
      );
      return;
    }
    if (probing.has(key)) return;
    const expected = {
      deploymentId: selected.deploymentId,
      runUrl: selected.runUrl,
      runAttempt: selected.runAttempt,
      provider: selected.provider,
      deleteLogin
    };
    probing.add(key);
    setDeleteBusy(app, environment, true);
    // Disabling the row's button while the inventory loads drops focus to the
    // document, and the dialog captures what to restore on close as it opens.
    // Hand focus back to the invoking button first so Escape returns there.
    const openDialog = (resources: readonly unknown[]): void => {
      deletionTargets.set(key, expected);
      context.focus.focus(invoker);
      dialog.open(app, environment, resources);
    };
    void loadDeletionInventory(app, environment).then((resources) => {
      if (rowStatus(app, environment) !== DELETE_FAILED_STATUS) {
        probing.delete(key);
        setDeleteBusy(app, environment, false);
        if (!entry.active) return;
        openDialog(resources);
        return;
      }
      void probeDeleteConflict(context, {
        repo: options.repo,
        environment,
        application: app,
        ...expected
      }).then((result) => {
        probing.delete(key);
        setDeleteBusy(app, environment, false);
        if (!entry.active) return;
        // A delete that failed for any other reason is an ordinary delete again,
        // and forcing is never offered without the server's proof.
        if (!result.conflict || !forceConfirm) {
          openDialog(resources);
          return;
        }
        forceConfirm.show({
          ...forceDeletePrompt(app, environment, result),
          onConfirm: () => {
            deletionTargets.set(key, expected);
            runDelete(app, environment, true);
          }
        });
      });
    });
  };

  // Dispatch the delete, then let the row reflect "Deleting…" while the
  // workflow runs. Fails closed: a missing repository, application, or
  // environment identity never reaches the delete endpoint.
  const runDelete = (app: string, environment: string, force = false): void => {
    if (!options.repo || app === "" || environment === "") return;
    const key = opKey(app, environment);
    const selected = lastRecords.find(
      (row) => row.app === app && row.environment === environment
    );
    if (selected?.identity?.state !== "known") {
      showInline(
        "error",
        "Application identity is unavailable. Refresh the deployment listing."
      );
      return;
    }
    const expected = deletionTargets.get(key);
    deletionTargets.delete(key);
    if (
      !expected ||
      expected.deploymentId !== selected.deploymentId ||
      expected.runUrl !== selected.runUrl ||
      expected.runAttempt !== selected.runAttempt ||
      expected.provider !== selected.provider ||
      expected.deleteLogin !== deleteLogin
    ) {
      showInline(
        "error",
        "The deployment or GitHub account changed. Select it and confirm again."
      );
      return;
    }
    overrides.set(key, { app, environment, status: "deleting" });
    void loadDeployments(true, true);
    const started = `${force ? "Force deleting" : "Deleting"} deployment of application <strong>${escapeBrowserHtml(app)}</strong> in environment <strong>${escapeBrowserHtml(environment)}</strong> has started.`;
    showInline("success", started, true);
    void context.net
      .fetch(DELETE_DEPLOYMENT_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repo: options.repo,
          environment,
          application: app,
          force,
          ...expected
        })
      })
      .then((response) =>
        response.json().then((payload) => ({ ok: response.ok, payload }))
      )
      .then((result) => {
        if (!entry.active) return;
        if (!result.ok) {
          overrides.delete(key);
          void loadDeployments(true, true);
          showInline(
            "error",
            readString(result.payload, "error") ||
              "Could not start the delete workflow."
          );
          return;
        }
        // The dispatched run is the only place the user can watch a delete,
        // and the deleting row carries no run URL of its own, so surface the
        // one the server just resolved.
        const runUrl = readString(result.payload, "runUrl");
        const runLink = workflowRunLink(runUrl);
        if (runLink) showInline("success", `${started}${runLink}`, true);
        pollDeleteCompletion({
          app,
          environment,
          forced: force,
          runUrl,
          previousDeploymentId: expected?.deploymentId,
          previousPreflightRunUrl: selected.preflightFailure?.runUrl ?? ""
        });
      })
      .catch(() => {
        if (!entry.active) return;
        overrides.delete(key);
        void loadDeployments(true, true);
        showInline(
          "error",
          "Could not delete the deployment. Please try again."
        );
      });
  };

  // Poll the deployments listing until the target app/env is gone (a
  // successful delete removes it) or this delete's own run is recorded as
  // failed. Each check uses one fresh listing, which also repaints the table,
  // and waits for a listing already loading rather than starting another. A
  // stuck delete stops polling after the workflows' time limit, even while a
  // listing is still loading; the override is then cleared and the row reverts
  // to its real status.
  const pollDeleteCompletion = (target: DeleteTarget): void => {
    const { app, environment } = target;
    const startedAt = context.clock.now();
    let finished = false;
    let nextCheck: ScopeTimer | null = null;
    const finish = (): void => {
      finished = true;
      entry.cancel(deadline);
      if (nextCheck) entry.cancel(nextCheck);
      overrides.delete(opKey(app, environment));
    };
    const deadline = entry.after(DELETE_POLL_MAX_MS, () => {
      finish();
      renderDeployments();
      void loadDeployments(true, true);
    });
    const scheduleCheck = (): void => {
      const delay =
        context.clock.now() - startedAt < IN_FLIGHT_LIST_FAST_WINDOW_MS ?
          IN_FLIGHT_LIST_REFRESH_MS
        : IN_FLIGHT_LIST_SLOW_REFRESH_MS;
      nextCheck = entry.after(delay, check);
    };
    const check = (): void => {
      nextCheck = null;
      void (freshListing ?? loadDeployments(true, true)).then((result) => {
        if (!entry.active || finished) return;
        // Only trust a complete, successful listing. A transient failure
        // or a malformed deployments field must not be read as "row gone".
        const listing =
          result ? parseRequiredDeploymentListing(result.payload) : null;
        if (!result?.ok || !listing || listing.error !== "") {
          scheduleCheck();
          return;
        }
        const row = listing.deployments.find(
          (deployment) => deployment.environment === environment
        );
        const runLink = workflowRunLink(target.runUrl);
        const names = `application <strong>${escapeBrowserHtml(app)}</strong> in environment <strong>${escapeBrowserHtml(environment)}</strong>`;
        if (!row) {
          finish();
          renderDeployments();
          const deleted = `Deployment of ${names} has been successfully deleted.`;
          if (!target.forced) {
            showInline("success", deleted + runLink, true);
            return;
          }
          const forcedDeleted = (followUp: string): string =>
            `${deleted} ${escapeBrowserHtml([FORCE_DELETE_ORPHAN_NOTICE, followUp].filter(Boolean).join(" "))}${runLink}`;
          showInline(
            "success",
            forcedDeleted("Checking which recipe deployments Radius skipped…"),
            true
          );
          const shown = inlineShown;
          // A forced delete may have skipped recipe deployments whose
          // resources remain, and only its own run can say which.
          void readForcedDeleteResult(context, {
            repo: options.repo,
            application: app,
            runUrl: target.runUrl,
            deleteLogin
          }).then((result) => {
            if (!entry.active || inlineShown !== shown) return;
            showInline(
              "success",
              forcedDeleted(forcedDeleteSkipNotice(result)),
              true
            );
          });
          return;
        }
        const failure = deleteFailure(row, target);
        if (failure) {
          finish();
          renderDeployments();
          showInline(
            "error",
            `${target.forced ? "Force deleting" : "Deleting"} deployment of ${names} failed${failure === "stopped" ? " before it changed anything. The application is still deployed" : ""}. Check the delete workflow run for details.${runLink}`,
            true
          );
          return;
        }
        scheduleCheck();
      });
    };
    scheduleCheck();
  };

  const dialog = createDeleteDeploymentDialog(context, {
    onConfirm: (app, environment) => runDelete(app, environment)
  });
  if (dialog) entry.onTeardown(() => dialog.teardown());
  let cleanupTarget: DeploymentRecord | undefined;
  const cleanupDialog = createDeleteDeploymentDialog(context, {
    modalId: "deploy-abandon-modal",
    bodyId: "deploy-abandon-body",
    appId: "deploy-abandon-app",
    envId: "deploy-abandon-env",
    closeId: "deploy-abandon-close",
    variant: "abandon",
    onConfirm: (label, environment) => {
      const selected = cleanupTarget;
      if (!selected?.recovery) return;
      void context.net
        .fetch("/api/abandon-deployment", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Radius-Mutation-Nonce": options.mutationNonce
          },
          body: JSON.stringify({
            repo: options.repo,
            environment,
            application: selected.app,
            deploymentId: selected.deploymentId,
            runUrl: selected.runUrl,
            ...selected.recovery,
            confirmation: `${label}/${environment}`
          })
        })
        .then(async (response) => {
          const payload: unknown = await response.json();
          if (!entry.active) return;
          showInline(
            response.ok ? "success" : "error",
            response.ok ?
              "Recorded external cleanup for this run only. Canvas did not verify or perform cleanup. Older deployments may still be tracked; environment deletion still checks for live applications."
            : readString(payload, "error") ||
                "Could not record cleanup. Refresh and retry."
          );
          void loadDeployments(true, true);
        })
        .catch((error: unknown) => {
          if (!entry.active) return;
          context.logger.error("Radius cleanup attestation failed.", error);
          showInline("error", "Could not record cleanup. Refresh and retry.");
        });
    }
  });
  if (cleanupDialog) entry.onTeardown(() => cleanupDialog.teardown());

  // The lighter shared confirmation carries the forced-delete question, so it
  // reads like every other confirm in the product rather than repeating the
  // three-step flow the user already completed for the delete that failed.
  const forceConfirm = createEnvironmentConfirmDialog(context);
  if (forceConfirm) entry.onTeardown(() => forceConfirm.teardown());

  // Restores the deploy modal to its default "in progress" (spinner) layout;
  // the modal is mutated in place on failure, so this runs before each attempt.
  const resetDeployModal = (): void => {
    shownFailure = null;
    if (progressSpinner) progressSpinner.style.display = "";
    if (progressFailIcon) progressFailIcon.style.display = "none";
    if (progressSubtitle) {
      progressSubtitle.textContent = "This may take a few minutes…";
      progressSubtitle.style.color = "var(--rad-text-secondary)";
    }
    if (progressLinks) progressLinks.style.display = "flex";
    if (progressFailActions) progressFailActions.style.display = "none";
  };

  // Repair for an AWS deploy that could not sign in. Kept outside the markup
  // so a re-render of the same failure keeps the result on screen.
  let awsRepair: {
    key: string;
    generation: number;
    running: boolean;
    text: string;
  } = { key: "", generation: 0, running: false, text: "" };

  const showAwsRepair = (): void => {
    const status = context.dom.byId(AWS_REPAIR_STATUS_ID);
    if (status) status.textContent = awsRepair.text;
    const button = context.dom.inputById(AWS_REPAIR_BUTTON_ID);
    if (button) button.disabled = awsRepair.running;
  };

  const repairAwsTrust = (): void => {
    if (awsRepair.running) return;
    const repair = awsRepair;
    repair.running = true;
    repair.text = "Repairing the AWS deploy role…";
    showAwsRepair();
    const finish = (text: string): void => {
      repair.running = false;
      repair.text = text;
      // The page was left, or a newer failure replaced this one, while the
      // request was out. A page opened since has its own controls.
      if (entry.active && awsRepair === repair) showAwsRepair();
    };
    void context.net
      .fetch(AWS_REPAIR_PATH, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Radius-Mutation-Nonce": options.mutationNonce
        },
        body: JSON.stringify({ generation: repair.generation })
      })
      .then((response) =>
        response
          .json()
          .catch(() => ({}))
          .then((payload) => {
            finish(
              response.ok ?
                readString(payload, "message") ||
                  "Radius repaired the AWS deploy role. Deploy again."
              : readString(payload, "error") ||
                  "Radius could not repair the AWS deploy role."
            );
          })
      )
      .catch(() => {
        finish(
          "Radius could not reach the canvas server, so nothing was repaired. Try again."
        );
      });
  };

  // Switches the deploy modal into a "failed" state. errorKind lets a
  // well-known failure (an unpushed branch, a missing OIDC credential) render a
  // tailored panel instead of raw workflow error text.
  let failureMarkup = "";
  let failureHtml = "";
  // The failure on screen, so it can be drawn again when the environment
  // listing arrives after it and names its provider.
  let shownFailure: DeployFailureDetails | null = null;
  const showDeployFailed = (details: DeployFailureDetails): void => {
    shownFailure = details;
    if (progressSpinner) progressSpinner.style.display = "none";
    if (progressFailIcon) progressFailIcon.style.display = "";
    if (details.errorKind === "branch-not-pushed") {
      const branchName = details.errorBranch || "your branch";
      if (progressTitle) progressTitle.innerHTML = "Branch not pushed yet";
      if (progressSubtitle) {
        progressSubtitle.style.color = "var(--rad-text-secondary)";
        // The panel can ask Copilot only for a branch the server matched to
        // this session's workspace; another branch is pushed from its own.
        progressSubtitle.innerHTML =
          `<div style="color:var(--rad-text);">The branch <code style="background:var(--rad-code-bg); padding:1px 5px; border-radius:4px;">${escapeBrowserHtml(branchName)}</code> hasn't been pushed to GitHub yet, so there's nothing to deploy for <strong>${escapeBrowserHtml(details.app)}</strong>.</div>` +
          (details.errorBranch ?
            `<div style="margin-top:10px; color:var(--rad-text-secondary);">Copilot can ${details.errorPaths ? "commit the Radius files, " : ""}push the branch, and deploy. It asks you in the chat before it commits or pushes.</div>` +
            `<div style="margin-top:12px;"><button type="button" id="${COPILOT_PUBLISH_BUTTON_ID}" class="rad-btn rad-btn--primary" style="margin:0;">Push and deploy with Copilot</button></div>` +
            `<div id="${COPILOT_PUBLISH_STATUS_ID}" role="status" style="margin-top:10px; color:var(--rad-text);"></div>`
          : `<div style="margin-top:10px; color:var(--rad-text-secondary);">Push it from its own workspace, then deploy again.</div>`);
      }
    } else if (details.errorKind === "oidc-subject-missing") {
      // Unlike an unpushed branch there is no command the user can run here:
      // the fix is an Azure federated credential, which Create Environment
      // makes for them. Send them straight there rather than leaving raw
      // preflight text with nothing to act on.
      if (progressTitle) {
        progressTitle.innerHTML = "Azure credentials aren't set up yet";
      }
      if (progressSubtitle) {
        progressSubtitle.style.color = "var(--rad-text-secondary)";
        progressSubtitle.innerHTML =
          `<div style="color:var(--rad-text);">Environment <strong>${escapeBrowserHtml(details.environment)}</strong> can't sign in to Azure, so deploying <strong>${escapeBrowserHtml(details.app)}</strong> would fail. Nothing was deployed.</div>` +
          (details.errorText ?
            `<div style="margin-top:10px; color:var(--rad-text-secondary);">${escapeBrowserHtml(details.errorText)}</div>`
          : "") +
          `<div style="margin-top:12px;"><button type="button" id="deploy-fix-credentials" class="rad-btn rad-btn--primary" style="margin:0;">Set up Azure credentials</button></div>`;
      }
    } else if (details.errorKind === "oidc-subject-case-mismatch") {
      // Refused at the same point as the missing-subject panel, so this must
      // read as "nothing ran" rather than as a workflow that failed. It gets
      // its own panel instead of that one because Create Environment cannot
      // fix a credential that differs only by casing — it would rebuild the
      // same spelling — so the preflight's `az` remediation is the only route.
      if (progressTitle) {
        progressTitle.innerHTML = "Azure credentials don't match GitHub";
      }
      if (progressSubtitle) {
        progressSubtitle.style.color = "var(--rad-text-secondary)";
        progressSubtitle.innerHTML =
          `<div style="color:var(--rad-text);">Environment <strong>${escapeBrowserHtml(details.environment)}</strong> has an Azure federated credential whose subject differs from GitHub's only by letter casing, so signing in to deploy <strong>${escapeBrowserHtml(details.app)}</strong> would be rejected. Nothing was deployed.</div>` +
          (details.errorText ?
            `<div style="margin-top:10px; color:var(--rad-text-secondary);">${escapeBrowserHtml(details.errorText)}</div>`
          : "");
      }
    } else if (details.errorKind === "cloud-auth-drift") {
      // Exception 5.2: the environment verified earlier but its cloud sign-in
      // now fails before any resource is touched, so the fix is to re-verify
      // the credentials (Part 4) and redeploy — not a model repair. Send the
      // user to the Environments list where each environment can be re-verified.
      // On AWS the usual cause is a trust subject removed from the shared
      // deploy role, which Repair puts back.
      const aws = providerFor(providers, details.environment) === "aws";
      // One Repair state per failed deploy, so a new failure that reads the
      // same never shows the last one's result.
      const repairKey = `${details.generation}\u0000${details.app}\u0000${details.environment}`;
      if (awsRepair.key !== repairKey) {
        awsRepair = {
          key: repairKey,
          generation: details.generation,
          running: false,
          text: ""
        };
      }
      if (progressTitle) {
        progressTitle.innerHTML = "Cloud credentials need re-verifying";
      }
      if (progressSubtitle) {
        progressSubtitle.style.color = "var(--rad-text-secondary)";
        progressSubtitle.innerHTML =
          `<div style="color:var(--rad-text);">Environment <strong>${escapeBrowserHtml(details.environment)}</strong> could not authenticate to the cloud, so deploying <strong>${escapeBrowserHtml(details.app)}</strong> stopped before any resource was touched. Nothing was deployed.</div>` +
          (details.errorText ?
            `<div style="margin-top:10px; color:var(--rad-text-secondary);">${escapeBrowserHtml(details.errorText)}</div>`
          : "") +
          (aws ?
            `<div id="${AWS_REPAIR_HELP_ID}" style="margin-top:10px; color:var(--rad-text-secondary);">Repair adds this environment back to its AWS deploy role's trust policy if it was removed. It changes nothing else.</div>`
          : "") +
          `<div style="margin-top:12px; display:flex; gap:8px; flex-wrap:wrap;">` +
          (aws ?
            `<button type="button" id="${AWS_REPAIR_BUTTON_ID}" class="rad-btn rad-btn--primary" style="margin:0;" aria-describedby="${AWS_REPAIR_HELP_ID}"${awsRepair.running ? " disabled" : ""}>Repair</button>`
          : "") +
          `<button type="button" id="deploy-reverify-credentials" class="rad-btn ${aws ? "rad-btn--secondary" : "rad-btn--primary"}" style="margin:0;">Re-verify credentials</button></div>` +
          (aws ?
            `<div id="${AWS_REPAIR_STATUS_ID}" role="status" style="margin-top:10px; color:var(--rad-text);">${escapeBrowserHtml(awsRepair.text)}</div>`
          : "");
      }
    } else {
      if (progressTitle) {
        progressTitle.innerHTML = `Deployment of <strong>${escapeBrowserHtml(details.app)}</strong> to <strong>${escapeBrowserHtml(details.environment)}</strong> failed`;
      }
      if (progressSubtitle) {
        // A long error scrolls in its own focusable block so the run link
        // after it stays visible and keyboard users can scroll the text.
        let message =
          details.errorText ?
            `<div id="deploy-progress-error" role="region" aria-label="Deployment error" tabindex="0" style="max-height:50vh; overflow-y:auto;">${escapeBrowserHtml(details.errorText)}</div>`
          : "The deploy workflow run did not complete successfully.";
        if (details.runUrl) {
          message += `${details.errorText ? "" : "<br>"}<a href="${escapeBrowserHtml(details.runUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--rad-link);">View workflow run in GitHub ↗</a>`;
        }
        // The handoff poll re-renders this every few seconds. Rewriting the
        // same markup would reset the error region's scroll and focus.
        if (
          message !== failureMarkup ||
          progressSubtitle.innerHTML !== failureHtml
        ) {
          progressSubtitle.innerHTML = message;
          failureMarkup = message;
          failureHtml = progressSubtitle.innerHTML;
        }
        progressSubtitle.style.color = "var(--rad-danger)";
      }
    }
    if (progressLinks) progressLinks.style.display = "none";
    if (progressFailActions) progressFailActions.style.display = "block";
    if (progressModal) progressModal.style.display = "flex";
    if (failRepairNote) {
      const state = details.handoff.state;
      let note = "";
      if (details.repairing) {
        note =
          "Copilot is analyzing the failure and will repair and redeploy if the app model caused it — follow along in the chat.";
      } else if (state === "pending" || state === "retryable") {
        note = "Handing this failure to Copilot…";
      } else if (state === "failed") {
        note =
          "Could not reach Copilot to repair this deploy. Ask Copilot in the chat to fix .radius/app.bicep and redeploy.";
      }
      failRepairNote.style.display = note ? "block" : "none";
      failRepairNote.textContent = note;
    }
    // Rebind rather than accumulate: showDeployFailed can run repeatedly
    // while Copilot's repair handoff keeps retrying.
    release(copyBindings);
    const publishButton = context.dom.inputById(COPILOT_PUBLISH_BUTTON_ID);
    if (publishButton) {
      bind(copyBindings, publishButton, "click", () => {
        publishWithCopilot(details, publishButton);
      });
    }
    const fixCredentialsButton = context.dom.byId("deploy-fix-credentials");
    if (fixCredentialsButton) {
      bind(copyBindings, fixCredentialsButton, "click", () => {
        context.nav.assign("/?page=environment&new=1");
      });
    }
    const reverifyButton = context.dom.byId("deploy-reverify-credentials");
    if (reverifyButton) {
      bind(copyBindings, reverifyButton, "click", () => {
        context.nav.assign("/?page=environment");
      });
    }
    const repairButton = context.dom.byId(AWS_REPAIR_BUTTON_ID);
    if (repairButton) {
      bind(copyBindings, repairButton, "click", () => {
        repairAwsTrust();
      });
    }
    deployBtn.disabled = false;
    refreshDeployBtn();
  };

  // Copilot took the deploy over in the chat: it runs the modeling stages the
  // model still needs, asks before it commits and pushes, and deploys with the
  // radius_deploy tool. That deploy belongs to the shared runtime rather than
  // this canvas, so the dialog waits for a deploy of the target newer than
  // `since`, then follows it. Closing the dialog only stops the waiting;
  // Copilot keeps going in the chat.
  const stopCopilotWait = (): void => {
    if (copilotWait) {
      entry.cancel(copilotWait.poll);
      if (copilotWait.hide) entry.cancel(copilotWait.hide);
      copilotWait.release?.();
    }
    copilotWait = null;
    refreshDeployBtn();
  };

  const waitForCopilotDeploy = (wait: {
    app: string;
    environment: string;
    branch: string;
    since: number;
    message: string;
  }): void => {
    // One wait at a time: a newer hand-off replaces the one still followed.
    stopCopilotWait();
    dialogOwner++;
    resetDeployModal();
    if (progressTitle) {
      progressTitle.innerHTML = `Copilot is getting <strong>${escapeBrowserHtml(wait.app)}</strong> ready to deploy to <strong>${escapeBrowserHtml(wait.environment)}</strong>`;
    }
    if (progressSubtitle) progressSubtitle.textContent = wait.message;
    if (progressLinks) progressLinks.style.display = "none";
    if (progressFailActions) progressFailActions.style.display = "block";
    if (failRepairNote) {
      failRepairNote.style.display = "block";
      failRepairNote.textContent =
        "Follow along in the chat. This dialog shows the deploy when Copilot starts it. Closing it does not stop Copilot.";
    }
    if (progressModal) progressModal.style.display = "flex";
    const path = `${COPILOT_DEPLOY_PATH}?repo=${encodeURIComponent(options.repo)}&environment=${encodeURIComponent(wait.environment)}&branch=${encodeURIComponent(wait.branch)}`;
    let started = false;
    let startNotified = false;
    let ticks = 0;
    const refreshList = createInFlightListRefresh();
    let waitedTicks = 0;
    const poll = entry.every(COPILOT_DEPLOY_POLL_MS, () => {
      const current = copilotWait;
      if (
        current?.preparing &&
        ++waitedTicks * COPILOT_DEPLOY_POLL_MS >= COPILOT_START_SOFT_LIMIT_MS
      ) {
        current.preparing = false;
        if (failRepairNote)
          failRepairNote.textContent = COPILOT_NOT_STARTED_NOTE;
        refreshDeployBtn();
      }
      if (started && ++ticks > DEPLOY_WORKFLOW_POLL_LIMIT) {
        stopCopilotWait();
        if (progressModal) progressModal.style.display = "none";
        showInline(
          "error",
          "Deployment status is taking longer than expected. Check the deployments list or GitHub Actions for the latest status."
        );
        void loadDeployments(true);
        return;
      }
      void context.net
        .fetch(path)
        .then((response) => response.json())
        .then((payload) => {
          const current = copilotWait;
          if (!entry.active || current?.poll !== poll) return;
          const generation = readNumber(payload, "generation") ?? 0;
          if (generation <= wait.since) return;
          const status = readString(payload, "status");
          const runUrl = readString(payload, "runUrl");
          if (!started) {
            started = true;
            current.preparing = false;
            current.release = holdPending(wait.app, wait.environment);
            void loadDeployments(true);
            if (progressTitle) {
              progressTitle.innerHTML = `Deploying <strong>${escapeBrowserHtml(wait.app)}</strong> to environment <strong>${escapeBrowserHtml(wait.environment)}</strong>`;
            }
            if (progressSubtitle) {
              progressSubtitle.textContent =
                "Copilot started the deploy. Track progress in the deployments list below.";
            }
            if (progressLinks) progressLinks.style.display = "flex";
            if (progressFailActions) progressFailActions.style.display = "none";
            refreshDeployBtn();
          }
          if (status === "failed") {
            stopCopilotWait();
            showDeployFailed({
              app: wait.app,
              environment: wait.environment,
              generation,
              errorText: readString(payload, "error"),
              runUrl,
              errorKind: readString(payload, "errorKind"),
              errorBranch: "",
              errorPaths: "",
              repairing: false,
              handoff: { pending: false, state: "idle" }
            });
            if (failRepairNote) {
              failRepairNote.style.display = "block";
              failRepairNote.textContent =
                "Copilot started this deploy, so it reports the failure in the chat.";
            }
            void loadDeployments(true);
            return;
          }
          if (status === "complete" || status === "success") {
            stopCopilotWait();
            if (progressModal) progressModal.style.display = "none";
            if (!startNotified) {
              showInline(
                "success",
                `Deployment of application <strong>${escapeBrowserHtml(wait.app)}</strong> to environment <strong>${escapeBrowserHtml(wait.environment)}</strong> finished.`,
                true
              );
            }
            void loadDeployments(true);
            return;
          }
          if (runUrl && !startNotified) {
            startNotified = true;
            showInline(
              "success",
              `Deployment of application <strong>${escapeBrowserHtml(wait.app)}</strong> to environment <strong>${escapeBrowserHtml(wait.environment)}</strong> has started.`,
              true
            );
            // As for a deploy started here: the list follows it from now on,
            // and a failure opens the dialog again.
            current.hide = entry.after(DEPLOY_AUTO_HIDE_MS, () => {
              current.hide = null;
              if (progressModal) progressModal.style.display = "none";
            });
          }
          refreshList(ticks * COPILOT_DEPLOY_POLL_MS);
        })
        .catch(() => {});
    });
    copilotWait = { poll, release: null, preparing: true, hide: null };
    refreshDeployBtn();
  };

  // The "Branch not pushed yet" panel's action: the server hands the failed
  // deploy's own target to Copilot, so the panel sends only which deploy it
  // shows.
  const publishWithCopilot = (
    details: DeployFailureDetails,
    button: DomInputElement
  ): void => {
    const status = context.dom.byId(COPILOT_PUBLISH_STATUS_ID);
    button.disabled = true;
    if (status) status.textContent = "Asking Copilot…";
    const fail = (message: string): void => {
      if (!entry.active || shownFailure !== details) return;
      button.disabled = false;
      if (status) status.textContent = message;
    };
    void context.net
      .fetch(COPILOT_DEPLOY_PATH, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Radius-Mutation-Nonce": options.mutationNonce
        },
        body: JSON.stringify({ generation: details.generation })
      })
      .then((response) =>
        response
          .json()
          .catch(() => ({}))
          .then((payload) => {
            if (!response.ok) {
              fail(
                readString(payload, "error") ||
                  "Radius could not ask Copilot to push and deploy."
              );
              return;
            }
            if (!entry.active || shownFailure !== details) return;
            waitForCopilotDeploy({
              app: details.app,
              environment: details.environment,
              branch: details.errorBranch,
              since: readNumber(payload, "since") ?? details.generation,
              message: `Copilot is publishing branch ${details.errorBranch} in the chat. It asks you before it commits and pushes, and then it deploys.`
            });
          })
      )
      .catch(() => {
        fail(
          "Radius could not reach the canvas server, so Copilot was not asked. Try again."
        );
      });
  };

  // A forced delete started on the Deployed graph page redirects here, and the
  // warning that made the user confirm has to survive that navigation: without
  // the flag this page polls an ordinary delete and its completion message
  // never repeats the orphan caution the forced delete earned. The dispatched
  // run is carried too, since the deleting row has no run URL of its own.
  const resumeRedirectedDelete = (): boolean => {
    if (queryValue(context.nav.search, "delete") !== "forced") return false;
    const app = queryValue(context.nav.search, "application");
    const environment = queryValue(context.nav.search, "environment");
    if (app === "" || environment === "" || !options.repo) return false;

    overrides.set(opKey(app, environment), {
      app,
      environment,
      status: "deleting"
    });
    const runUrl = queryValue(context.nav.search, "run");
    const deployment = queryValue(context.nav.search, "deployment");
    const runLink = workflowRunLink(runUrl);
    showInline(
      "success",
      `Force deleting deployment of application <strong>${escapeBrowserHtml(app)}</strong> in environment <strong>${escapeBrowserHtml(environment)}</strong> has started.${runLink}`,
      true
    );
    void loadDeployments(true, true);
    pollDeleteCompletion({
      app,
      environment,
      forced: true,
      runUrl,
      previousDeploymentId: /^\d+$/.test(deployment) ? deployment : undefined
    });
    return true;
  };

  // A graph page's Deploy that Copilot took over redirects here with the
  // generation to wait past, so the wait continues on this page.
  const resumeCopilotDeploy = (): boolean => {
    const since = queryValue(context.nav.search, "copilot");
    const app = queryValue(context.nav.search, "application");
    const environment = queryValue(context.nav.search, "environment");
    if (since === "" || app === "" || environment === "" || !options.repo)
      return false;
    const generation = Number(since);
    if (!Number.isSafeInteger(generation) || generation < 0) return false;
    waitForCopilotDeploy({
      app,
      environment,
      branch: queryValue(context.nav.search, "branch"),
      since: generation,
      message:
        "Copilot is getting the app ready to deploy in the chat. It asks you before it commits and pushes, and then it deploys."
    });
    void loadDeployments();
    return true;
  };

  // Deploys started from the Planned or Deployed graph redirect here,
  // carrying the app/environment in the URL so this page can restore the
  // same optimistic row and polling used for a locally started deploy.
  const resumeRedirectedDeployment = (): boolean => {
    const app = queryValue(context.nav.search, "application");
    const environment = queryValue(context.nav.search, "environment");
    if (app === "" || environment === "" || !options.repo) return false;

    const owner = ++dialogOwner;
    const releasePending = holdPending(app, environment);
    deployedEnvs.set(environment, "pending");
    refreshDeployBtn();
    void loadDeployments(true);

    let ticks = 0;
    let unconfirmedTicks = 0;
    let recordSeen = false;
    const refreshList = createInFlightListRefresh();
    const poll = entry.every(RESUME_POLL_MS, () => {
      ticks++;
      unconfirmedTicks++;
      if (unconfirmedTicks > RESUME_POLL_LIMIT) {
        entry.cancel(poll);
        releasePending();
        void loadDeployments(true);
        return;
      }
      void context.net
        .fetch(DEPLOY_STATUS_PATH)
        .then((response) => response.json())
        .then((payload) => {
          if (!entry.active) return;
          const status = parseDeployStatus(payload);
          const sameAttempt =
            (status.attempt.targetRepo === "" ||
              status.attempt.targetRepo === options.repo) &&
            (status.attempt.environment === "" ||
              status.attempt.environment === environment);
          if (status.active && sameAttempt) {
            unconfirmedTicks = 0;
            // Once the real record replaces the synthetic row, keep polling
            // for the terminal transition but stop fanning out fresh=1 list
            // fetches every tick.
            if (!recordSeen && listedEnvironments.has(environment)) {
              recordSeen = true;
            }
            if (!recordSeen) refreshList(ticks * RESUME_POLL_MS);
            return;
          }
          entry.cancel(poll);
          releasePending();
          if (
            status.status === "failed" &&
            sameAttempt &&
            owner === dialogOwner
          ) {
            showDeployFailed({
              app,
              environment,
              generation: status.generation,
              errorText: status.error,
              runUrl: status.deployRunUrl,
              errorKind: status.errorKind,
              errorBranch: status.errorBranch,
              errorPaths: status.errorPaths,
              repairing: status.repairing,
              handoff: status.handoff
            });
          }
          void loadDeployments(true);
        })
        .catch(() => {});
    });
    return true;
  };

  entry.on(appSelect, "change", refreshDeployBtn);
  entry.on(envSelect, "change", refreshDeployBtn);

  if (backBtn) {
    entry.on(backBtn, "click", () => {
      dialogTurn++;
      stopCopilotWait();
      if (progressModal) progressModal.style.display = "none";
      resetDeployModal();
      void loadDeployments();
    });
  }

  if (progressModal) {
    entry.on(progressModal, "click", (event) => {
      if (event.target === progressModal) {
        dialogTurn++;
        stopCopilotWait();
        progressModal.style.display = "none";
        resetDeployModal();
        deployBtn.disabled = false;
        refreshDeployBtn();
        void loadDeployments(true);
      }
    });
  }

  entry.on(deployBtn, "click", () => {
    const mode = deployBtn.dataset.mode || "deploy";
    if (mode === "create-app") {
      context.nav.assign("/?page=graph");
      return;
    }
    if (mode === "create-env") {
      context.nav.assign("/?page=environment&new=1");
      return;
    }
    const environment = envSelect.value;
    const app = appSelect.value;
    if (!options.repo || !environment || !app) return;
    const provider = providerFor(providers, environment);
    const turn = ++dialogTurn;
    const owner = ++dialogOwner;
    const owns = (): boolean => owner === dialogOwner;
    // The dialog follows one deploy: a new one stops following Copilot's.
    stopCopilotWait();
    resetDeployModal();
    // Optimistically show this row as "Pending" for the duration of the run;
    // a real GitHub deployment record doesn't exist until the job starts.
    const releasePending = holdPending(app, environment);
    void loadDeployments(true);
    deployBtn.disabled = true;
    deployBtn.textContent = "Deploying…";

    if (progressTitle) {
      progressTitle.innerHTML = `Deploying <strong>${escapeBrowserHtml(app)}</strong> to environment <strong>${escapeBrowserHtml(environment)}</strong>`;
    }
    if (progressSubtitle) {
      progressSubtitle.textContent =
        "Track progress in the deployments list below.";
    }
    if (progressModal) progressModal.style.display = "flex";
    let autoHide: ScopeTimer | null = null;
    const scheduleAutoHide = (): void => {
      if (autoHide) return;
      autoHide = entry.after(DEPLOY_AUTO_HIDE_MS, () => {
        if (!owns()) return;
        if (progressModal) progressModal.style.display = "none";
        deployBtn.disabled = false;
        refreshDeployBtn();
      });
    };
    const cancelAutoHide = (): void => {
      if (autoHide) entry.cancel(autoHide);
    };

    let failedPolls = 0;
    let wfTicks = 0;
    let unconfirmedTicks = 0;
    let recordSeen = false;
    const refreshList = createInFlightListRefresh();
    // The deploy-status slot is per-canvas, not per-run: it keeps the previous
    // attempt's terminal result until `POST /api/deploy` reaches
    // `beginDeployAttempt`, which resets the status and mints a fresh attempt
    // id. That reset is synchronous and lands strictly before the 200 is
    // written, so any status read after the dispatch is accepted describes
    // this attempt or a later one — never an earlier one.
    //
    // Before that point it describes the previous one, and the dispatch is not
    // instant: it awaits a repair-loop check, a GitHub deployment lookup and a
    // reservation, which routinely outlasts the 2.5s first tick. Redeploying
    // to an environment whose last attempt failed therefore read that stale
    // `failed` and flipped the optimistic Pending row straight to Failed for a
    // run that was still starting — and `sameAttempt` cannot catch it, because
    // repo and environment are exactly what a redeploy repeats.
    let dispatchAccepted = false;
    let startNotified = false;
    const wfPoll = entry.every(DEPLOY_WORKFLOW_POLL_MS, () => {
      wfTicks++;
      unconfirmedTicks++;
      if (unconfirmedTicks > DEPLOY_WORKFLOW_POLL_LIMIT) {
        entry.cancel(wfPoll);
        cancelAutoHide();
        releasePending();
        if (owns()) {
          if (progressModal) progressModal.style.display = "none";
          deployBtn.disabled = false;
          refreshDeployBtn();
          showInline(
            "error",
            "Deployment status is taking longer than expected. Check the deployments list or GitHub Actions for the latest status."
          );
        }
        void loadDeployments(true);
        return;
      }
      if (!dispatchAccepted) return;
      void context.net
        .fetch(DEPLOY_STATUS_PATH)
        .then((response) => response.json())
        .then((payload) => {
          if (!entry.active) return;
          const status = parseDeployStatus(payload);
          const sameAttempt =
            (status.attempt.targetRepo === "" ||
              status.attempt.targetRepo === options.repo) &&
            (status.attempt.environment === "" ||
              status.attempt.environment === environment);
          if (!sameAttempt) {
            entry.cancel(wfPoll);
            cancelAutoHide();
            releasePending();
            if (owns()) {
              if (progressModal) progressModal.style.display = "none";
              deployBtn.disabled = false;
              refreshDeployBtn();
            }
            void loadDeployments(true);
            return;
          }
          if (status.status === "in_progress") unconfirmedTicks = 0;
          // The server only supplies a run URL after workflow discovery has
          // resolved a real GitHub Actions run for this attempt.
          if (
            status.status === "in_progress" &&
            status.deployRunUrl &&
            !startNotified
          ) {
            startNotified = true;
            if (owns())
              showInline(
                "success",
                `Deployment of application <strong>${escapeBrowserHtml(app)}</strong> to environment <strong>${escapeBrowserHtml(environment)}</strong> has started.`,
                true
              );
            scheduleAutoHide();
          }
          if (status.status === "failed") {
            startNotified = true;
            cancelAutoHide();
            // Delivery of the repair handoff is asynchronous; keep polling
            // until it lands or the server stops retrying.
            if (
              status.handoff.pending &&
              failedPolls < DEPLOY_FAILED_HANDOFF_POLL_LIMIT
            ) {
              failedPolls++;
              if (owns())
                showDeployFailed({
                  app,
                  environment,
                  generation: status.generation,
                  errorText: status.error,
                  runUrl: status.deployRunUrl,
                  errorKind: status.errorKind,
                  errorBranch: status.errorBranch,
                  errorPaths: status.errorPaths,
                  repairing: false,
                  handoff: status.handoff
                });
              return;
            }
            entry.cancel(wfPoll);
            releasePending();
            if (owns())
              showDeployFailed({
                app,
                environment,
                generation: status.generation,
                errorText: status.error,
                runUrl: status.deployRunUrl,
                errorKind: status.errorKind,
                errorBranch: status.errorBranch,
                errorPaths: status.errorPaths,
                repairing: status.repairing,
                handoff: status.handoff
              });
            void loadDeployments(true);
            return;
          }
          if (status.status === "success" || status.status === "complete") {
            entry.cancel(wfPoll);
            releasePending();
            scheduleAutoHide();
            void loadDeployments(true);
            return;
          }
          // Still in flight. Quietly refresh only until the real record
          // (with its "View Run" link) replaces the optimistic synthetic
          // row; after that, further fresh=1 fetches are wasted.
          if (recordSeen) return;
          if (listedEnvironments.has(environment)) {
            recordSeen = true;
            return;
          }
          refreshList(wfTicks * DEPLOY_WORKFLOW_POLL_MS);
        })
        .catch(() => {});
    });

    // The deploy runs against the branch the user selected, defaulting to
    // the session/worktree branch. This value becomes the workflow --ref.
    const deployBranch =
      (branchSelect ? branchSelect.value : "") || options.branch;
    void context.net
      .fetch(DEPLOY_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          environment,
          provider,
          targetRepo: options.repo,
          branch: deployBranch
        })
      })
      .then((response) =>
        response
          .json()
          .catch(() => ({}))
          .then((payload) => ({ ok: response.ok, payload }))
      )
      .then((result) => {
        if (!entry.active) return;
        if (result.ok) {
          dispatchAccepted = true;
          return;
        }
        entry.cancel(wfPoll);
        cancelAutoHide();
        releasePending();
        const copilot = readRecord(result.payload, "copilot");
        // A dialog the user closed while the request was out stays closed.
        if (copilot && turn === dialogTurn) {
          waitForCopilotDeploy({
            app,
            environment,
            branch: deployBranch,
            since: readNumber(copilot, "since") ?? 0,
            message: readString(result.payload, "error")
          });
          void loadDeployments(true);
          return;
        }
        if (owns()) {
          if (progressModal) progressModal.style.display = "none";
          deployBtn.disabled = false;
          refreshDeployBtn();
          showInline(
            readString(result.payload, "severity") === "info" ? "info" : (
              "error"
            ),
            readString(result.payload, "error") ||
              "Could not start the deployment."
          );
        }
        void loadDeployments(true);
      })
      .catch(() => {
        if (!entry.active) return;
        entry.cancel(wfPoll);
        cancelAutoHide();
        releasePending();
        if (owns()) {
          if (progressModal) progressModal.style.display = "none";
          deployBtn.disabled = false;
          refreshDeployBtn();
          showInline(
            "error",
            "Could not start the deployment. Please try again."
          );
        }
        void loadDeployments(true);
      });
  });

  entry.onTeardown(() => {
    release(rowBindings);
    release(inlineBindings);
    release(copyBindings);
    deploymentsAbort?.abort();
  });

  void loadApplications();
  void loadEnvironmentsDropdown();
  void loadBranches();
  if (
    !resumeRedirectedDelete() &&
    !resumeCopilotDeploy() &&
    !resumeRedirectedDeployment()
  ) {
    void loadDeployments();
  }

  return () => entry.teardown();
}
