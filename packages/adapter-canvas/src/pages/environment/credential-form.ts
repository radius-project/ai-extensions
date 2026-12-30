// Canvas adapter — markup for the credential profile form.
//
// The form always creates a new profile; existing profiles cannot be edited.
// It is rendered exactly once per page and relocated by the client script
// between its two hosts: step 1 of the New Environment wizard (creating a
// profile in service of an environment) and the Credentials sub-tab (creating
// a standalone profile). Rendering it once keeps every element ID in this
// fragment unique in the document, so the credential client script can keep
// addressing them by ID from either context.

import type { PluginCloud, PluginCloudField } from "@radius-project/core";
import { NO_PLUGIN_CLOUDS, type PluginClouds } from "../../plugin-clouds.js";
import { escapeHtml } from "../../shared.js";

function pluginFieldMarkup(id: string, field: PluginCloudField): string {
  const label = `<label for="${id}">${escapeHtml(field.label)}</label>`;
  const attributes = `id="${id}" data-plugin-cloud-field autocomplete="off"`;
  const control =
    field.jsonDocument ?
      `<textarea ${attributes} class="rad-select" style="cursor:text;${field.secret ? " -webkit-text-security:disc;" : ""}" rows="5"></textarea>`
    : `<input ${attributes} type="${field.secret ? "password" : "text"}" />`;
  return `<div class="rad-field">${label}${control}</div>`;
}

// A cloud the Canvas has no code for: its plugin says what to ask.
function pluginPanelMarkup(cloud: PluginCloud): string {
  const id = `plugin-${cloud.name}`;
  const name = escapeHtml(cloud.displayName);
  const scope = cloud.scope
    .map((field) => pluginFieldMarkup(`${id}-${field.name}`, field))
    .join("");
  const choice =
    cloud.signIns.length > 1 ?
      `
      <div class="rad-field" style="margin-top:14px;">
        <label for="${id}-sign-in">Sign in with</label>
        <select id="${id}-sign-in" data-plugin-cloud-sign-in-choice>${cloud.signIns
          .map(
            ({ kind, label }) =>
              `<option value="${kind}">${escapeHtml(label)}</option>`
          )
          .join("")}</select>
      </div>`
    : "";
  const signIns = cloud.signIns
    .map(
      (signIn, index) => `
      <div data-plugin-cloud-sign-in="${signIn.kind}" style="margin-top:14px;${index === 0 ? "" : " display:none;"}">
        ${signIn.fields
          .map((field) =>
            pluginFieldMarkup(`${id}-${signIn.kind}-${field.name}`, field)
          )
          .join("")}
        <div class="rad-field__help">${escapeHtml(signIn.description)}</div>
      </div>`
    )
    .join("");
  return `<!-- ${cloud.name}, from its plugin -->
    <div id="cred-panel-${id}" class="rad-section" data-plugin-cloud="${cloud.name}" style="display:none;">
      <div class="rad-section__title">Account</div>
      <div class="rad-section__desc">${name} comes from the plugin ${escapeHtml(cloud.image.split("@")[0])}.</div>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-top:14px;">${scope}</div>${choice}${signIns}
      <div class="status info">Preview: the Canvas can't create ${name} environments yet. It doesn't save or send what you enter here.</div>
    </div>

    `;
}

// AWS stays "coming soon" until the developer-only AWS switch is on. GCP is a
// prototype, offered only while the GCP switch is on.
export function credentialFormMarkup(
  awsEnabled: boolean,
  gcpEnabled = false,
  pluginClouds: PluginClouds = NO_PLUGIN_CLOUDS
): string {
  return `<div class="rad-card" id="cred-form-card">
    <div class="rad-card__title" id="cred-form-title" style="margin:0 0 8px;">Create Credential Profile</div>
    <div class="rad-section">
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px;">
        <div class="rad-field">
          <label for="cred-name-input">Profile Name</label>
          <input id="cred-name-input" type="text" placeholder="e.g. azure-production" />
        </div>
        <div class="rad-field">
          <label for="cred-provider-select">Provider</label>
          <div class="rad-select-wrap" style="display:block;">
            <select id="cred-provider-select" style="width:100%; min-width:0;">
              <option value="azure">Azure</option>
              ${
                awsEnabled ?
                  '<option value="aws">AWS</option>'
                : '<option value="aws" disabled>AWS (coming soon)</option>'
              }${gcpEnabled ? '<option value="gcp">Google Cloud</option>' : ""}${pluginClouds.clouds
                .map(
                  (cloud) =>
                    `<option value="${cloud.name}">${escapeHtml(cloud.displayName)}</option>`
                )
                .join("")}
            </select>
          </div>
        </div>
      </div>${pluginClouds.problems
        .map(
          (problem) =>
            `
      <div class="status error" role="alert">${escapeHtml(problem)}</div>`
        )
        .join("")}
    </div>

    <div class="rad-section" id="cred-ghcr-section">
      <div class="rad-section__title">GitHub Packages access</div>
      <div class="rad-section__desc">Radius stores deployment state in a private GHCR package. Verify that the active GitHub account can publish packages before saving this profile.</div>
      <div id="cred-ghcr-status" style="margin-top:12px; font-size:13px; color:var(--rad-text-tertiary);">Checking GitHub Packages access…</div>
      <div id="cred-ghcr-command-row" style="display:none; margin-top:10px;"></div>
      <button type="button" id="cred-ghcr-retry" class="rad-btn rad-btn--neutral" style="display:none; margin:10px 0 0;">I’ve updated permissions — retry</button>
    </div>

    <!-- Azure account -->
    <div id="cred-panel-azure" class="rad-section">
      <div class="rad-section__title">Account</div>
      <div class="rad-section__desc">Enter your Azure tenant and subscription, then verify your CLI login to ensure you have the necessary credentials.</div>
      <div class="rad-field" style="margin-top:14px;">
        <label for="az-tenant-id">Tenant ID</label>
        <input id="az-tenant-id" type="text" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" />
      </div>
      <div class="rad-field" style="margin-top:14px;">
        <label for="az-sub-id">Subscription ID</label>
        <input id="az-sub-id" type="text" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" />
      </div>
      <button id="btn-verify-azure" class="rad-btn rad-btn--primary" style="margin-top:16px;">Verify Credentials</button>
    </div>

    <!-- AWS account -->
    <div id="cred-panel-aws" class="rad-section" style="display:none;">
      <div class="rad-section__title">Account</div>
      <div class="rad-section__desc">Enter your AWS account and region, then verify your CLI login to ensure you have the necessary credentials. The profile carries no deploy identity; that is set up when you create an environment.</div>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-top:14px;">
        <div class="rad-field"><label for="aws-account-id">Account ID</label><input id="aws-account-id" type="text" placeholder="123456789012" /></div>
        <div class="rad-field"><label for="aws-region">Region</label><input id="aws-region" type="text" placeholder="us-east-1" /></div>
      </div>
      <button id="btn-verify-aws" class="rad-btn rad-btn--primary" style="margin-top:16px;">Verify Credentials</button>
    </div>

    ${
      gcpEnabled ?
        `<!-- GCP project -->
    <div id="cred-panel-gcp" class="rad-section" style="display:none;">
      <div class="rad-section__title">Project</div>
      <div class="rad-section__desc">Enter your Google Cloud project and region, then verify your gcloud login. The profile carries no deploy identity; that is set up when you create an environment.</div>
      <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:12px; margin-top:14px;">
        <div class="rad-field"><label for="gcp-project-id">Project ID</label><input id="gcp-project-id" type="text" placeholder="contoso-dev" /></div>
        <div class="rad-field"><label for="gcp-project-number">Project Number</label><input id="gcp-project-number" type="text" inputmode="numeric" placeholder="123456789012" /></div>
        <div class="rad-field"><label for="gcp-region">Region</label><input id="gcp-region" type="text" placeholder="us-central1" /></div>
      </div>
      <button id="btn-verify-gcp" class="rad-btn rad-btn--primary" style="margin-top:16px;">Verify Credentials</button>
    </div>

    `
      : ""
    }${pluginClouds.clouds.map(pluginPanelMarkup).join("")}<div id="cred-verify-status" class="rad-verified-line" style="margin-top:14px; display:none;"></div>
    <div id="cred-verify-action" style="margin-top:10px;"></div>

    <div class="rad-section">
      <div id="cred-verify-hint" style="font-size:13px; color:var(--rad-text-tertiary); padding:12px 14px; background:var(--rad-bg-subtle); border-radius:8px; margin-bottom:16px;">Verify your credentials above to continue profile setup.</div>
      <div style="display:flex; align-items:center; gap:16px;">
        <button id="save-cred-btn" class="rad-btn rad-btn--primary" style="margin:0; padding:11px 22px; font-size:14px;" disabled>Save Credential Profile</button>
        <button id="cancel-cred-btn" type="button" class="rad-link" style="background:none; border:none; padding:0; font-size:12px; font-weight:500; cursor:pointer;">← Back to credentials</button>
      </div>
    </div>
  </div>`;
}
