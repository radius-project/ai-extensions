// Canvas adapter — markup for the Environments sub-tab of the environment
// page: the environment table, the creation form, and the operation progress
// and failure panels the client script drives.

import type { PluginClouds } from "../../plugin-clouds.js";
import { escapeHtml } from "../../shared.js";
import { pluginEnvironmentPanelMarkup } from "./plugin-cloud-panels.js";
import { KUBERNETES_NAMESPACE_PATTERN } from "@radius-project/core/platforms";
import { defaultAwsDeployRoleName } from "../../aws-deploy-role-name.js";

export interface EnvironmentsPaneOptions {
  activeSubtab: string;
  envName: string;
  ctxRepo: string;
  deployDefaultBranch: string;
  // The GCP switch. Off, the GCP infrastructure panel isn't rendered.
  gcpEnabled?: boolean;
  // The clouds that Radius plugins add. None while their switch is off.
  pluginClouds?: PluginClouds;
}

// GCP workloads run on a Kubernetes cluster the deploy runner reaches, not on
// a discovered cloud cluster, so the panel asks where instead of discovering.
const GCP_INFRA_PANEL = `
      <!-- GCP infra -->
      <div id="panel-gcp" style="display:none;">
        <div class="rad-field__help">Choose where the application's containers run, and the Kubernetes namespace for this environment. Its GCP resources go to the profile's project and region.</div>
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-top:8px;">
          <div class="rad-field">
            <label for="gcp-cluster-select">Cluster</label>
            <select id="gcp-cluster-select" aria-describedby="gcp-cluster-help gcp-cluster-status">
              <option value="kind" selected>Local kind cluster (self-hosted runner)</option>
              <option value="runner">The deploy runner's own cluster</option>
            </select>
            <div class="rad-field__help" id="gcp-cluster-status" role="status" hidden></div>
            <div class="rad-field__help" id="gcp-cluster-help">GKE clusters in the profile's region are listed first; setup gives the environment's deploys access to the one you pick. A kind cluster needs the Radius runner kit on the machine that runs it. On the deploy runner's own cluster, containers are removed when each run ends.</div>
          </div>
          <div class="rad-field">
            <label for="gcp-namespace-input">Namespace</label>
            <input id="gcp-namespace-input" type="text" maxlength="63" pattern="${KUBERNETES_NAMESPACE_PATTERN}" value="default" aria-describedby="gcp-namespace-help gcp-namespace-error" />
            <div class="rad-field__help" id="gcp-namespace-help">A namespace backs one environment. It is created on the first deploy.</div>
            <div id="gcp-namespace-error" class="status error" role="alert" hidden></div>
          </div>
        </div>
      </div>
`;

export function environmentsPaneMarkup(
  options: EnvironmentsPaneOptions
): string {
  const { activeSubtab, envName, ctxRepo, deployDefaultBranch } = options;
  return `<!-- ══════════════ ENVIRONMENTS SUBTAB ══════════════ -->
<section id="pane-environments" style="${
    activeSubtab === "environments" ? "" : "display:none;"
  }">
<p class="rad-lede" style="margin-bottom:20px;">An Environment defines where applications are deployed, i.e. a landing zone for applications. Deploy your application into an environment to run it with a specific infrastructure configuration.</p>

<!-- Landing: New Environment button + environments table -->
<div id="env-landing">
  <div id="env-success-banner" role="status" style="display:none;">
    <span class="env-success-banner__check" aria-hidden="true">✓</span>
    <span id="env-success-banner-text" class="env-success-banner__text"></span>
    <button type="button" id="env-success-banner-close" class="env-success-banner__close" aria-label="Dismiss">×</button>
  </div>
  <div id="env-error-banner" role="alert" style="display:none;">
    <span class="env-error-banner__icon" aria-hidden="true">⚠</span>
    <span id="env-error-banner-text" class="env-error-banner__text"></span>
    <button type="button" id="env-error-banner-close" class="env-error-banner__close" aria-label="Dismiss">×</button>
  </div>
  <div id="env-warning-banner" role="status" style="display:none;">
    <span class="env-warning-banner__icon" aria-hidden="true">⚠</span>
    <span id="env-warning-banner-text" class="env-warning-banner__text"></span>
    <button type="button" id="env-warning-banner-close" class="env-warning-banner__close" aria-label="Dismiss">×</button>
  </div>
  <!-- "Ready, action required": the pull-request path, which is neither success
       nor failure. Setup completed, but the workflows landed on a branch, so
       credential verification cannot run until the PR merges. -->
  <div id="env-action-banner" role="status" style="display:none;">
    <span class="env-action-banner__icon" aria-hidden="true">→</span>
    <span id="env-action-banner-text" class="env-action-banner__text"></span>
    <button type="button" id="env-action-banner-close" class="env-action-banner__close" aria-label="Dismiss">×</button>
  </div>
  <!-- Progress panel. This replaced a full-screen blocking overlay that showed a
       spinner and the words "This may take a few moments" for up to eight
       minutes. It is inline and non-blocking on purpose: the operation runs for
       minutes, and trapping the user behind a modal for that long is the one
       thing every comparable product avoids. It lives on the environments
       landing, above the table the operation will eventually add a row to.

       No percentage. The step count varies with branching — credentials are
       skipped when they already exist, verification never runs on the pull
       request path — so any percentage would be derived from an assumed shape.
       Stage, current step and elapsed time are honest and sufficient. -->
  <div id="env-progress-panel" style="display:none;" role="region" aria-label="Environment setup progress" tabindex="-1">
    <div class="env-progress__head">
      <div class="env-progress__spinner" aria-hidden="true"></div>
      <div class="env-progress__headtext">
        <div id="env-progress-title" class="env-progress__title"></div>
        <div id="env-progress-headline-note" class="env-progress__headline-note" style="display:none;"></div>
        <div id="env-progress-activity" class="env-progress__activity" role="status" aria-live="polite"></div>
      </div>
      <div id="env-progress-elapsed" class="env-progress__elapsed" role="timer" aria-label="Elapsed time"></div>
    </div>
    <ol id="env-progress-stages" class="env-progress__stages"></ol>
    <div id="env-progress-failure" class="env-progress__failure" style="display:none;" role="alert">
      <div id="env-progress-failure-title" class="env-progress__failure-title">Setup didn’t finish</div>
      <div id="env-progress-failure-message" class="env-progress__failure-copy"></div>
      <div id="env-progress-failure-command" class="env-progress__failure-block"></div>
      <div id="env-progress-cleanup-status" class="env-progress__failure-copy"></div>
      <div id="env-progress-retry" class="env-progress__failure-copy"></div>
      <div id="env-progress-cleanup-warnings-block" class="env-progress__failure-block" style="display:none;">
        <div class="env-progress__failure-label">Cleanup warnings / manual guidance</div>
        <ul id="env-progress-cleanup-warnings" class="env-progress__failure-list"></ul>
      </div>
    </div>
    <!-- Recovery for a failed credential verification the customer chooses to
         keep anyway (exception scenarios 4.4 permissions and 4.5 unreachable).
         The button is built by the verify poller only when the failure is one
         that can be resolved after the environment record exists. -->
    <div id="env-progress-verify-bypass" class="env-progress__actions" style="display:none;"></div>
    <!-- Server-projected commands. The page renders whatever the operation
         record says is allowed; it never re-derives eligibility itself. The
         forward action comes first and the destructive one second, and neither
         is a default: the customer chooses whether to finish the environment or
         abandon it. -->
    <div id="env-progress-commands" class="env-progress__commands" role="group" aria-label="Environment setup controls" style="display:none;">
      <div id="env-progress-command-buttons" class="env-progress__command-buttons"></div>
      <div id="env-progress-command-descriptions" class="env-progress__command-descriptions"></div>
      <div id="env-progress-command-note" class="env-progress__command-note"></div>
      <!-- Why a path the customer might expect is missing. Silence reads as a
           bug, so every refusal that a customer can reach gets a sentence. -->
      <ul id="env-progress-command-guidance" class="env-progress__command-guidance" style="display:none;"></ul>
      <div id="env-progress-command-status" class="env-progress__command-status" role="status" aria-live="polite"></div>
      <div id="env-progress-command-error" class="env-progress__command-error" role="alert"></div>
    </div>
    <details id="env-progress-details" class="env-progress__details">
      <summary>Show details</summary>
      <ol id="env-progress-steps" class="env-progress__steps"></ol>
      <div id="env-progress-diagnostics" class="env-progress__diagnostics" style="display:none;">
        <button type="button" id="env-progress-diagnostics-open" class="rad-btn rad-btn--secondary" aria-describedby="env-progress-diagnostics-note">Download diagnostic snapshot</button>
        <span id="env-progress-diagnostics-note" class="env-progress__diagnostics-note">Captures this paused or unsuccessful state in a local, redacted JSON file. Radius does not upload it.</span>
        <span id="env-progress-diagnostics-status" class="env-progress__diagnostics-status" role="status" aria-live="polite"></span>
      </div>
      <!-- Resource inventory stays inside Details while work is active. The
           renderer exposes it only for a terminal decision state — a stopped or
           partially failed attempt the customer must continue or roll back. A
           running rollback, a finished rollback, and a successful setup have no
           such decision left, so it stays hidden for all three. -->
      <div id="env-progress-state" class="env-progress__state" style="display:none;">
        <div class="env-progress__failure-title">What exists right now</div>
        <div id="env-progress-state-created-block" class="env-progress__failure-block" style="display:none;">
          <div class="env-progress__failure-label">Created by Radius and still present</div>
          <ul id="env-progress-state-created" class="env-progress__failure-list"></ul>
        </div>
        <div id="env-progress-state-retained-block" class="env-progress__failure-block" style="display:none;">
          <div class="env-progress__failure-label">Created by Radius and available to delete</div>
          <ul id="env-progress-state-retained" class="env-progress__failure-list"></ul>
        </div>
        <div id="env-progress-state-reused-block" class="env-progress__failure-block" style="display:none;">
          <div class="env-progress__failure-label">Reused — not created by this attempt</div>
          <ul id="env-progress-state-reused" class="env-progress__failure-list"></ul>
        </div>
        <div id="env-progress-state-cleaned-block" class="env-progress__failure-block" style="display:none;">
          <div class="env-progress__failure-label">Removed or already absent</div>
          <ul id="env-progress-state-cleaned" class="env-progress__failure-list"></ul>
        </div>
        <div id="env-progress-state-manual-block" class="env-progress__failure-block" style="display:none;">
          <div class="env-progress__failure-label">Needs an action from you</div>
          <ul id="env-progress-state-manual" class="env-progress__failure-list"></ul>
        </div>
      </div>
    </details>
    <!-- Bottom action row, below the details disclosure. The way out of the
         panel lives here rather than beside the setup decisions: Exit setup is
         a server command that closes the record and removes what this attempt
         created, and the acknowledgement an already-settled outcome closes on
         sits next to it. -->
    <div id="env-progress-actions" class="env-progress__actions" style="display:none;">
      <div id="env-progress-bottom-buttons" class="env-progress__bottom-buttons"></div>
      <button type="button" id="env-progress-dismiss" class="rad-btn rad-btn--secondary" title="Dismiss completed environment setup progress">Dismiss</button>
    </div>
  </div>
  <div id="env-diagnostics-modal" role="dialog" aria-modal="true" aria-labelledby="env-diagnostics-title" aria-describedby="env-diagnostics-intro" style="display:none; position:fixed; inset:0; z-index:1004; background:rgba(0,0,0,0.45); align-items:center; justify-content:center;">
    <div class="env-diagnostics__panel">
      <div id="env-diagnostics-title" class="env-diagnostics__title" tabindex="-1">Download diagnostic snapshot</div>
      <div id="env-diagnostics-intro" class="env-diagnostics__intro">Review what the local file will contain. Radius does not upload it.</div>
      <section aria-labelledby="env-diagnostics-always-title">
        <div id="env-diagnostics-always-title" class="env-diagnostics__section-title">Always included</div>
        <ul class="env-diagnostics__list">
          <li>Product and operation schema versions</li>
          <li>Operation states, stages, timing, attempts, and safe classifications</li>
          <li>Recovery, mutation, verification, and cleanup summaries</li>
          <li>No tokens, secrets, command output, logs, credential profile names, or local paths</li>
        </ul>
      </section>
      <div class="env-diagnostics__option">
        <input type="checkbox" id="env-diagnostics-include-identifiers">
        <label for="env-diagnostics-include-identifiers">Include contextual identifiers</label>
      </div>
      <div id="env-diagnostics-context-note" class="env-diagnostics__intro">Repository, branch, environment, and GitHub login can help support diagnose account and branch mismatches.</div>
      <div id="env-diagnostics-preview" class="env-diagnostics__preview" style="display:none;">
        <div class="env-diagnostics__section-title">Review identifiers that will be included</div>
        <dl class="env-diagnostics__identifiers">
          <dt>Repository</dt><dd id="env-diagnostics-repository"></dd>
          <dt>Branch</dt><dd id="env-diagnostics-branch"></dd>
          <dt>Environment</dt><dd id="env-diagnostics-environment"></dd>
          <dt>GitHub account</dt><dd id="env-diagnostics-github-login"></dd>
        </dl>
        <div class="env-diagnostics__warning">These values may identify people, customers, or private projects. Treat them as untrusted data.</div>
        <div id="env-diagnostics-review-block" class="env-diagnostics__option">
          <input type="checkbox" id="env-diagnostics-reviewed-identifiers">
          <label for="env-diagnostics-reviewed-identifiers">I reviewed these identifiers</label>
        </div>
      </div>
      <div id="env-diagnostics-status" class="env-diagnostics__status" role="status" aria-live="polite"></div>
      <div id="env-diagnostics-error" class="env-diagnostics__error" role="alert"></div>
      <div class="env-diagnostics__buttons">
        <button type="button" id="env-diagnostics-cancel" class="rad-btn rad-btn--neutral">Cancel</button>
        <a id="env-diagnostics-download" class="rad-btn rad-btn--primary" download="radius-environment-operation-diagnostics.json" aria-disabled="true">Download snapshot</a>
      </div>
    </div>
  </div>
  <!-- Rollback confirmation. Removing cloud resources cannot be undone, so the
       destructive command is confirmed against a server-projected preview that
       names exactly what goes and exactly what stays. The lists are filled from
       the operation record; nothing here is reconstructed in the browser. -->
  <div id="env-rollback-modal" role="dialog" aria-modal="true" aria-labelledby="env-rollback-title" aria-describedby="env-rollback-intro" style="display:none; position:fixed; inset:0; z-index:1004; background:rgba(0,0,0,0.45); align-items:center; justify-content:center;">
    <div class="env-rollback__panel">
      <div id="env-rollback-title" class="env-rollback__title" tabindex="-1">Delete this setup and its created resources?</div>
      <div id="env-rollback-intro" class="env-rollback__intro">Radius removes only the resources it proved it created before the workflows were committed. This cannot be undone.</div>
      <div id="env-rollback-remove-block" class="env-progress__failure-block" style="display:none;">
        <div class="env-progress__failure-label">Radius will remove</div>
        <ul id="env-rollback-remove" class="env-progress__failure-list"></ul>
      </div>
      <div id="env-rollback-keep-block" class="env-progress__failure-block" style="display:none;">
        <div class="env-progress__failure-label">Radius will keep</div>
        <ul id="env-rollback-keep" class="env-progress__failure-list"></ul>
      </div>
      <div id="env-rollback-manual-block" class="env-progress__failure-block" style="display:none;">
        <div class="env-progress__failure-label">Needs an action from you</div>
        <ul id="env-rollback-manual" class="env-progress__failure-list"></ul>
      </div>
      <div class="env-rollback__buttons">
        <button type="button" id="env-rollback-cancel" class="rad-btn rad-btn--neutral" style="margin:0;">Keep setup</button>
        <button type="button" id="env-rollback-confirm" class="rad-btn rad-btn--danger" style="margin:0;">Delete setup</button>
      </div>
    </div>
  </div>
  <button id="new-env-btn" class="rad-btn rad-btn--primary" style="margin:0 0 16px;">New Environment</button>
  <div class="rad-table-wrap">
    <table class="rad-table">
      <thead><tr><th>Environment</th><th>Status</th><th>Provider</th><th>Credentials</th><th>Actions</th></tr></thead>
      <tbody id="env-table-body">
        <tr><td colspan="5" style="color:var(--rad-text-tertiary);">Loading environments…</td></tr>
      </tbody>
    </table>
  </div>
</div>

<!-- Create Environment wizard (revealed by New Environment / edit).
     Two steps, because a credential profile only ever exists in service of an
     environment: pick or create the cloud credential first, then describe the
     environment that uses it. -->
<div id="env-form" style="display:none;">
  <div class="rad-wizard-head">
    <ol class="rad-wizard" id="env-wizard-steps">
      <li class="rad-wizard__step rad-wizard__step--active" id="env-wizard-step-1" data-step="1" aria-current="step">
        <span class="rad-wizard__num">1</span><span class="rad-wizard__label">Cloud credentials</span>
      </li>
      <li class="rad-wizard__sep" aria-hidden="true"></li>
      <li class="rad-wizard__step" id="env-wizard-step-2" data-step="2">
        <span class="rad-wizard__num">2</span><span class="rad-wizard__label">Environment</span>
      </li>
    </ol>
    <button id="cancel-env-btn" type="button" class="rad-link" style="background:none; border:none; padding:0; margin:0; font-size:12px; font-weight:500; cursor:pointer;">← Back to environments</button>
  </div>

  <!-- ── Step 1 · Cloud credentials ── -->
  <div id="env-step-credentials">
    <div class="rad-card" id="env-step-credentials-card">
      <div class="rad-card__title" style="margin:0;">Choose cloud credentials</div>
      <div class="rad-section">
        <div class="rad-section__desc">Select the verified cloud account this environment deploys into, or create a new credential profile for it.</div>
        <div class="rad-field" style="max-width:520px; margin-top:14px;">
          <label>Credential profile</label>
          <div class="rad-combo" id="env-profile-combo">
            <button type="button" class="rad-combo__button" id="env-profile-button" aria-haspopup="listbox" aria-expanded="false">
              <span class="rad-combo__value" id="env-profile-value">Select a credential profile…</span>
              <span class="rad-combo__chevron" aria-hidden="true"></span>
            </button>
            <div class="rad-combo__menu" id="env-profile-menu" role="listbox" style="display:none;">
              <div class="rad-combo__options" id="env-profile-options"></div>
              <div class="rad-combo__empty" id="env-profile-empty" style="display:none;">No credential profiles yet.</div>
              <button type="button" class="rad-combo__action" id="env-create-profile-link">+ Create new profile</button>
            </div>
          </div>
          <!-- Holds the selected profile name; read by the create flow. -->
          <input type="hidden" id="env-profile-select" value="" />
          <div id="env-profile-status" style="margin-top:6px; font-size:13px; line-height:1.6; display:none;"></div>
        </div>
      </div>
      <div class="rad-section" id="env-step1-actions">
        <div style="display:flex; align-items:center; gap:16px;">
          <button id="env-step1-next" class="rad-btn rad-btn--primary" style="margin:0; padding:11px 22px; font-size:14px;" disabled>Continue</button>
          <span id="env-step1-hint" style="font-size:12px; color:var(--rad-text-tertiary);">Select or create a credential profile to continue.</span>
        </div>
      </div>
    </div>
    <!-- The shared credential form docks here while the wizard is creating or
         editing a profile; #env-step-credentials-card hides in that mode. -->
    <div id="env-cred-form-host" style="display:none;"></div>
  </div>

  <!-- ── Step 2 · Environment ── -->
  <div id="env-step-details" style="display:none;">
  <div class="rad-card">
    <div style="display:flex; align-items:center; justify-content:space-between; gap:12px;">
      <div class="rad-card__title" id="env-step2-title" style="margin:0;">Create Environment</div>
      <button id="env-step2-back" type="button" class="rad-link" style="background:none; border:none; padding:0; margin:0; font-size:12px; font-weight:500; cursor:pointer;">← Back to credentials</button>
    </div>
    <!-- 1 · Name this environment -->
    <div class="rad-section">
      <div class="rad-section__title">1 · Name this environment</div>
      <div class="rad-field" style="max-width:420px;">
        <label for="env-name-input">Environment name</label>
        <input id="env-name-input" type="text" placeholder="e.g. prod, test, eastus-prod" value="${escapeHtml(
          envName
        )}" />
        <div class="rad-field__help" id="env-name-help">The deployment target you'll deploy apps into by name.</div>
      </div>
      <!-- Repository and branch are assumed from the current workspace. -->
      <input type="hidden" id="target-repo" value="${escapeHtml(ctxRepo)}" />
      <input type="hidden" id="deploy-branch-select" value="${escapeHtml(
        deployDefaultBranch || "main"
      )}" />
      <input type="hidden" id="az-client-id" value="" />
      <input type="hidden" id="env-selected-provider" value="" />
    </div>

    <!-- 2 · Connect GitHub to a cloud -->
    <div class="rad-section">
      <div class="rad-section__title">2 · Connect GitHub to a cloud</div>
      <div class="rad-section__desc" id="env-trust-desc">Radius wires a passwordless OIDC trust so GitHub Actions can deploy into this environment — no secrets stored in the repo. These are the two ends of that trust, not a choice between them: the cloud credentials are the profile you selected, shown here to confirm.</div>

      <div class="rad-conn">
        <!-- GitHub side of the trust. The account combo is populated by
             loadGitHubIdentity() when the env form opens; it warns when the
             acting account differs from the one the app shows, or lacks the
             workflow scope needed to write the deploy workflow file. -->
        <div class="rad-conn__side">
          <div class="rad-conn__badge">
            <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>
            GitHub
          </div>
          <div class="rad-field" id="env-gh-identity-field" style="display:none;">
            <label>GitHub account</label>
            <div class="rad-combo" id="env-gh-account-combo">
              <button type="button" class="rad-combo__button" id="env-gh-account-button" aria-haspopup="listbox" aria-expanded="false">
                <span class="rad-combo__value" id="env-gh-account-value">Detecting…</span>
                <span class="rad-combo__chevron" aria-hidden="true"></span>
              </button>
              <div class="rad-combo__menu" id="env-gh-account-menu" role="listbox" style="display:none;">
                <div class="rad-combo__options" id="env-gh-account-options"></div>
                <div class="rad-combo__empty" id="env-gh-account-empty" style="display:none;">No GitHub accounts detected.</div>
              </div>
            </div>
            <div class="rad-field__help" id="env-gh-account-note" style="margin-top:6px;">Used to create GitHub Environment.</div>
            <div id="env-gh-identity-note" role="status" style="margin-top:8px; font-size:13px; display:none;"></div>
            <div id="env-gh-repair" style="display:none; margin-top:8px; overflow-wrap:anywhere;"></div>
            <div style="display:flex; gap:8px; margin-top:6px;">
              <button type="button" id="env-gh-recheck" class="rad-btn rad-btn--ghost" style="display:none; font-size:12px; padding:2px 10px;">Re-check</button>
            </div>
            <details id="env-gh-details-panel" style="margin-top:8px; font-size:12px;">
              <summary>View technical details</summary>
              <div id="env-gh-technical-details" style="margin-top:6px; line-height:1.5;"></div>
            </details>
          </div>
        </div>

        <div class="rad-conn__arrow" aria-hidden="true">→</div>

        <!-- Cloud side of the trust. The profile itself is chosen in step 1;
             this is the read-only confirmation of that choice, with a way back
             to step 1 to change it. -->
        <div class="rad-conn__side">
          <div class="rad-conn__badge">
            <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4.5 13a3.5 3.5 0 01-.36-6.98A4 4 0 0111.9 6.1 3 3 0 0111.5 13h-7z"/></svg>
            Cloud credentials
          </div>
          <div class="rad-field">
            <label>Credential profile</label>
            <div class="rad-chosen">
              <span class="rad-chosen__value" id="env-profile-summary">No credential profile selected</span>
              <button type="button" class="rad-link" id="env-change-profile-link" style="background:none; border:none; padding:0; margin:0; font-size:12px; font-weight:500; cursor:pointer;">Change</button>
            </div>
            <div id="env-profile-detail" style="margin-top:6px; font-size:13px; line-height:1.6; display:none;"></div>
          </div>
        </div>
      </div>
    </div>

    <!-- 3 · Deploy identity -->
    <div class="rad-section" id="env-identity-section">
      <div class="rad-section__title">3 · Deploy identity</div>
      <div class="rad-section__desc" id="env-identity-desc">The Microsoft Entra app GitHub Actions signs in as — over OIDC, no stored secrets.</div>
      <div class="rad-field" id="env-identity-azure" style="max-width:560px;">
        <label for="az-app-name-input">Azure app registration</label>
        <input id="az-app-name-input" type="text" autocomplete="off" spellcheck="false" placeholder="radius-deploy-owner-repo" value="radius-deploy-${escapeHtml(
          (ctxRepo || "").replace("/", "-")
        )}" data-default-name="radius-deploy-${escapeHtml(
          (ctxRepo || "").replace("/", "-")
        )}" />
        <input type="hidden" id="az-selected-app-id" value="" />
        <div class="rad-field__help">
          Created in your tenant, federated to <code>repo:${escapeHtml(
            ctxRepo
          )}</code>, and granted <strong>Contributor</strong> on the selected resource group below. Setup also attempts to grant <strong>Locks Contributor</strong> on that resource group and <strong>Azure Kubernetes Service RBAC Cluster Admin</strong> on the target cluster (required for clusters using Azure RBAC for Kubernetes, the default for AKS Automatic); if either optional assignment fails, setup continues with a warning and remediation command. If one already exists, you may
         <a href="#" id="az-use-existing-link">use an existing application…</a>
        </div>
        <div id="az-selected-app-note" style="display:none; font-size:11px; color:var(--rad-info,#0969da); margin-top:4px;"></div>
        <a href="#" id="az-clear-pin-link" style="display:none; font-size:11px; margin-top:2px;">Use a per-repo identity instead</a>
      </div>
      <div class="rad-field" id="env-identity-aws" style="display:none; max-width:560px;">
        <label for="aws-role-name-input">IAM role</label>
        <input id="aws-role-name-input" type="text" autocomplete="off" spellcheck="false" maxlength="64" placeholder="radius-deploy-owner-repo" value="${escapeHtml(
          defaultAwsDeployRoleName(ctxRepo || "")
        )}" data-default-name="${escapeHtml(
          defaultAwsDeployRoleName(ctxRepo || "")
        )}" />
        <input type="hidden" id="aws-selected-role-arn" value="" />
        <div class="rad-field__help"><span id="aws-role-help">Created in your AWS account, trusted over OIDC by <code>repo:${escapeHtml(
          ctxRepo
        )}</code> for this environment, and granted PowerUserAccess limited to resources in the profile's region. Setup also grants the role cluster-admin access on the target EKS cluster.</span> If one already exists, you may
         <a href="#" id="aws-use-existing-role-link">use an existing role…</a>
        </div>
        <div id="aws-selected-role-note" style="display:none; font-size:11px; color:var(--rad-info,#0969da); margin-top:4px;"></div>
        <a href="#" id="aws-clear-role-link" style="display:none; font-size:11px; margin-top:2px;">Use a per-repo role instead</a>
      </div>
    </div>

    <!-- 4 · Infrastructure -->
    <div class="rad-section" id="env-infra-section">
      <div class="rad-section__title">4 · Infrastructure</div>
      <div class="rad-section__desc">Configure the compute infrastructure for your environment.</div>

      <!-- Azure infra -->
      <div id="panel-azure">
        <div class="rad-field__help">Select an existing Azure resource group and AKS cluster, then choose the Kubernetes namespace for this environment. To use a new namespace, enter its name. It is created on the first deploy.</div>
        <div style="display:flex; flex-direction:column; align-items:flex-start; gap:6px; margin:8px 0;">
          <div id="azure-discover-status" style="font-size:12px; color:var(--rad-text-tertiary);">Select a credential profile to discover resources.</div>
          <button type="button" id="azure-refresh-btn" class="rad-btn rad-btn--ghost" style="font-size:12px; padding:2px 10px;" disabled>↻ Refresh</button>
          <div id="azure-discover-remediation" hidden></div>
        </div>
        <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:12px;">
          <div class="rad-field">
            <label for="azure-rg-select">Resource Group</label>
            <select id="azure-rg-select"><option value="" disabled selected>Loading…</option></select>
          </div>
          <div class="rad-field">
            <label for="azure-cluster-select">Cluster</label>
            <select id="azure-cluster-select"><option value="" disabled selected>Loading…</option></select>
          </div>
          <div class="rad-field">
            <label for="azure-namespace-select">Namespace</label>
            <select id="azure-namespace-select" aria-describedby="azure-namespace-help azure-namespace-error"><option value="" disabled selected>Loading…</option></select>
            <input id="azure-namespace-custom" type="text" maxlength="63" pattern="${KUBERNETES_NAMESPACE_PATTERN}" aria-label="Namespace (custom)" aria-describedby="azure-namespace-help azure-namespace-error" placeholder="Enter namespace" style="display:none; margin-top:4px;" />
            <div class="rad-field__help" id="azure-namespace-help">A namespace backs one environment. Pick one that no other environment on this cluster uses.</div>
            <div id="azure-namespace-error" class="status error" role="alert" hidden></div>
          </div>
        </div>
      </div>

      <!-- AWS infra -->
      <div id="panel-aws" style="display:none;">
        <div class="rad-field__help">Select the EKS cluster your application runs on and the namespace for this environment. The VPC follows the cluster, and one private subnet in each availability zone is selected. Managed data services need subnets in at least two zones, one per zone.</div>
        <div style="display:flex; flex-direction:column; align-items:flex-start; gap:6px; margin:8px 0;">
          <div id="aws-discover-status" style="font-size:12px; color:var(--rad-text-tertiary);">Select a credential profile to discover resources.</div>
          <button type="button" id="aws-refresh-btn" class="rad-btn rad-btn--ghost" style="font-size:12px; padding:2px 10px;" disabled>↻ Refresh</button>
          <div id="aws-discover-remediation" hidden></div>
        </div>
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
          <div class="rad-field">
            <label for="aws-cluster-select">EKS Cluster</label>
            <select id="aws-cluster-select" aria-describedby="aws-cluster-note"><option value="" disabled selected>Loading…</option></select>
            <div id="aws-cluster-note" class="rad-field__help" hidden></div>
          </div>
          <div class="rad-field">
            <label for="aws-namespace-select">Namespace</label>
            <select id="aws-namespace-select" aria-describedby="aws-namespace-help aws-namespace-note aws-namespace-error"><option value="" disabled selected>Loading…</option></select>
            <input id="aws-namespace-custom" type="text" maxlength="63" pattern="${KUBERNETES_NAMESPACE_PATTERN}" aria-label="Namespace (custom)" aria-describedby="aws-namespace-help aws-namespace-note aws-namespace-error" placeholder="Enter namespace" style="display:none; margin-top:4px;" />
            <div class="rad-field__help" id="aws-namespace-help">A namespace backs one environment. Pick one that no other environment on this cluster uses.</div>
            <div id="aws-namespace-note" class="status info" role="status" hidden></div>
            <div id="aws-namespace-error" class="status error" role="alert" hidden></div>
          </div>
          <div class="rad-field">
            <span id="aws-vpc-label" style="display:block; font-weight:600; font-size:12px; color:var(--rad-text-tertiary); margin:0 0 4px;">VPC</span>
            <output id="aws-vpc-value" aria-labelledby="aws-vpc-label" aria-describedby="aws-vpc-note" style="display:block; font-size:13px; padding:4px 0;">Select a cluster to see its VPC.</output>
            <div id="aws-vpc-note" class="status info" role="status" hidden></div>
          </div>
          <div class="rad-field">
            <span id="aws-subnets-label" style="display:block; font-weight:600; font-size:12px; color:var(--rad-text-tertiary); margin:0 0 4px;">Subnets</span>
            <div id="aws-restore-note" class="status info" role="status" hidden style="margin:0 0 4px;"></div>
            <div id="aws-subnets-list" role="group" aria-labelledby="aws-subnets-label" aria-describedby="aws-restore-note aws-subnets-note aws-subnets-error" style="border:1px solid var(--rad-stroke); border-radius:6px; padding:4px 0; max-height:220px; overflow:auto;"></div>
            <div class="rad-field__help" id="aws-subnets-note">Select one subnet in each of at least two availability zones. Local Zone, Wavelength Zone, and Outpost subnets can't be selected.</div>
            <div id="aws-subnets-error" class="status error" role="alert" hidden></div>
          </div>
        </div>
        <div id="aws-infra-warning" class="status info" role="status" hidden style="margin-top:8px;"></div>
      </div>
${options.gcpEnabled ? GCP_INFRA_PANEL : ""}${(options.pluginClouds?.clouds ?? []).map(pluginEnvironmentPanelMarkup).join("")}    </div>

    <div id="deploy-status" style="margin-top:12px; display:none;"></div>

    <div class="rad-section">
      <button id="deploy-btn" class="rad-btn rad-btn--primary" style="margin:0; padding:11px 22px; font-size:14px;" disabled>Create Environment</button>
    </div>
  </div>
  </div>
</div>
</section>`;
}
