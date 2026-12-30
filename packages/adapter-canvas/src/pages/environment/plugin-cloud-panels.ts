// Canvas adapter: the form panels of a cloud the Canvas has no code for. Its
// file says what to ask. The credential profile holds where resources go and how
// to sign in. The key and the kubeconfig are asked for when the environment is
// created, because they go to GitHub and a profile is saved on this computer.

import { KUBERNETES_NAMESPACE_PATTERN } from "@radius-project/core/platforms";
import type { PluginCloud, PluginCloudField } from "@radius-project/core";
import { escapeHtml } from "../../shared.js";

// Every value that signs in is hidden while it's typed, even one the plugin
// doesn't call secret, such as an access key's ID.
function fieldMarkup(
  id: string,
  field: PluginCloudField,
  attribute: "data-plugin-cloud-scope" | "data-plugin-cloud-field"
): string {
  const label = `<label for="${id}">${escapeHtml(field.label)}</label>`;
  const attributes = `id="${id}" ${attribute}="${field.name}" autocomplete="off"`;
  const control =
    field.jsonDocument ?
      secretTextarea(attributes)
    : `<input ${attributes} type="${attribute === "data-plugin-cloud-field" ? "password" : "text"}" />`;
  return `<div class="rad-field">${label}${control}</div>`;
}

function secretTextarea(attributes: string): string {
  return `<textarea ${attributes} class="rad-select" style="cursor:text; -webkit-text-security:disc;" rows="4" spellcheck="false"></textarea>`;
}

/** Where resources go and how to sign in: what a credential profile keeps. */
export function pluginProfilePanelMarkup(cloud: PluginCloud): string {
  const id = `plugin-${cloud.name}`;
  const name = escapeHtml(cloud.displayName);
  const scope = cloud.scope
    .map((field) =>
      fieldMarkup(`${id}-${field.name}`, field, "data-plugin-cloud-scope")
    )
    .join("");
  const signIn = `
      <div class="rad-field" style="margin-top:14px;">
        <label for="${id}-sign-in">Sign in with</label>
        <select id="${id}-sign-in" data-plugin-cloud-sign-in>${cloud.signIns
          .map(
            ({ kind, label }) =>
              `<option value="${kind}">${escapeHtml(label)}</option>`
          )
          .join("")}</select>
        <div class="rad-field__help">You enter the key when you create an environment. It goes to GitHub, and this profile doesn't keep it.</div>
      </div>`;
  return `<!-- ${cloud.name}, from its plugin -->
    <div id="cred-panel-${id}" class="rad-section" data-plugin-cloud="${cloud.name}" style="display:none;">
      <div class="rad-section__title">Account</div>
      <div class="rad-section__desc">${name} comes from the plugin ${escapeHtml(cloud.image.split("@")[0])}.</div>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-top:14px;">${scope}</div>${signIn}
    </div>

    `;
}

/** The key, the cluster, and the namespace: what creating an environment asks. */
export function pluginEnvironmentPanelMarkup(cloud: PluginCloud): string {
  const id = `env-plugin-${cloud.name}`;
  const name = escapeHtml(cloud.displayName);
  const signIns = cloud.signIns
    .map(
      (signIn) => `
        <div data-plugin-cloud-key="${signIn.kind}" style="display:none;">
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">${signIn.fields
            .map((field) =>
              fieldMarkup(
                `${id}-${signIn.kind}-${field.name}`,
                field,
                "data-plugin-cloud-field"
              )
            )
            .join("")}</div>
          <div class="rad-field__help">${escapeHtml(signIn.description)}</div>
        </div>`
    )
    .join("");
  return `
      <!-- ${cloud.name}, from its plugin -->
      <div id="panel-plugin-${cloud.name}" data-plugin-cloud-environment="${cloud.name}" style="display:none;">
        <div class="status info" id="${id}-note">Radius Canvas saves the key and the kubeconfig as secrets on this environment in GitHub. It doesn't keep a copy, and it can't show them again.</div>
        <div class="rad-section__title" style="margin-top:14px;">${name} key</div>${signIns}
        <div class="rad-section__title" style="margin-top:14px;">Cluster</div>
        <div class="rad-field__help">The application's containers run on this Kubernetes cluster. Its address must be one that the workflow's runner can reach.</div>
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-top:8px;">
          <div class="rad-field">
            <label for="${id}-kubeconfig">Kubeconfig</label>
            ${secretTextarea(`id="${id}-kubeconfig" data-plugin-cloud-kubeconfig autocomplete="off" aria-describedby="${id}-note ${id}-kubeconfig-help"`)}
            <div class="rad-field__help" id="${id}-kubeconfig-help">Use one that can change only this environment's namespace.</div>
          </div>
          <div class="rad-field">
            <label for="${id}-namespace">Namespace</label>
            <input id="${id}-namespace" data-plugin-cloud-namespace type="text" maxlength="63" pattern="${KUBERNETES_NAMESPACE_PATTERN}" value="default" aria-describedby="${id}-namespace-help" />
            <div class="rad-field__help" id="${id}-namespace-help">A namespace backs one environment.</div>
          </div>
        </div>
      </div>
`;
}
