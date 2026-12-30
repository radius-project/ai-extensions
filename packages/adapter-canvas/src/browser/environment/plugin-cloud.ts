import type { BrowserContext, DomElement } from "../ports.js";
import {
  isKubernetesNamespace,
  KUBERNETES_NAMESPACE_ERROR
} from "@radius-project/core/platforms";
import type { CredentialProfile } from "./profiles.js";

// The environment form's panels for clouds the Canvas has no code for. See
// pages/environment/plugin-cloud-panels.ts.

export type PluginCloudEntry =
  | {
      readonly ok: true;
      readonly namespace: string;
      readonly kubeconfig: string;
      readonly secrets: Readonly<Record<string, string>>;
    }
  | { readonly ok: false; readonly error: string };

export interface PluginCloudPanels {
  /** The clouds the page has a panel for. */
  readonly clouds: readonly string[];
  /** Shows a profile's panel, or none, and empties every field. */
  show(profile: CredentialProfile | null): void;
  read(profile: CredentialProfile): PluginCloudEntry;
  clear(): void;
}

function valueOf(element: DomElement | undefined): string {
  const value: unknown = element ? Reflect.get(element, "value") : "";
  return typeof value === "string" ? value : "";
}

/** What a credential profile keeps, from its form panel. */
export function pluginProfileInput(
  context: BrowserContext,
  panel: DomElement
): { scope: Record<string, string>; credential: string } {
  return {
    scope: Object.fromEntries(
      context.dom
        .all(panel, "[data-plugin-cloud-scope]")
        .map((field) => [
          field.getAttribute("data-plugin-cloud-scope") ?? "",
          valueOf(field).trim()
        ])
    ),
    credential: valueOf(
      context.dom.all(panel, "[data-plugin-cloud-sign-in]")[0]
    )
  };
}

const KEY_SIGN_IN =
  "GitHub Actions deploys into this environment. This cloud signs in with a key, which GitHub keeps as a secret on the environment. It is never saved in the repository.";

export function createPluginCloudPanels(
  context: BrowserContext
): PluginCloudPanels {
  // The page's own text says that no secret is stored, which is true only of
  // clouds that trust GitHub.
  const trust = context.dom.byId("env-trust-desc");
  const keyless = trust?.textContent ?? "";
  const panels = new Map(
    context.dom
      .all(context.dom.document, "[data-plugin-cloud-environment]")
      .map((panel) => [
        panel.getAttribute("data-plugin-cloud-environment") ?? "",
        panel
      ])
  );
  const secretsIn = (root: DomElement) =>
    context.dom.all(
      root,
      "[data-plugin-cloud-field], [data-plugin-cloud-kubeconfig]"
    );
  const keyFields = (panel: DomElement, credential: string | undefined) => {
    const key = context.dom
      .all(panel, "[data-plugin-cloud-key]")
      .find(
        (entry) => entry.getAttribute("data-plugin-cloud-key") === credential
      );
    return key ? context.dom.all(key, "[data-plugin-cloud-field]") : [];
  };
  // Nothing keeps these values, so a key never outlives its panel.
  const clear = (): void => {
    for (const panel of panels.values())
      for (const field of secretsIn(panel)) Reflect.set(field, "value", "");
  };
  return {
    clouds: [...panels.keys()],
    show(profile) {
      clear();
      if (trust)
        trust.textContent =
          profile && panels.has(profile.provider) ? KEY_SIGN_IN : keyless;
      for (const [cloud, panel] of panels) {
        panel.style.display = cloud === profile?.provider ? "" : "none";
        for (const key of context.dom.all(panel, "[data-plugin-cloud-key]"))
          key.style.display =
            key.getAttribute("data-plugin-cloud-key") === profile?.credential ?
              ""
            : "none";
      }
    },
    read(profile) {
      const panel = panels.get(profile.provider);
      const fields = panel ? keyFields(panel, profile.credential) : [];
      if (!panel || fields.length === 0)
        return {
          ok: false,
          error:
            "This profile doesn't match how its cloud signs in now. Delete the profile and create it again."
        };
      const secrets: Record<string, string> = {};
      for (const field of fields) {
        const name = field.getAttribute("data-plugin-cloud-field") ?? "";
        secrets[name] = valueOf(field).trim();
        if (secrets[name] === "") {
          field.focus();
          return { ok: false, error: "Enter every part of the key." };
        }
      }
      const kubeconfig = valueOf(
        context.dom.all(panel, "[data-plugin-cloud-kubeconfig]")[0]
      );
      if (kubeconfig.trim() === "")
        return {
          ok: false,
          error: "Enter the kubeconfig of the cluster to run on."
        };
      const namespace =
        valueOf(
          context.dom.all(panel, "[data-plugin-cloud-namespace]")[0]
        ).trim() || "default";
      if (!isKubernetesNamespace(namespace))
        return { ok: false, error: KUBERNETES_NAMESPACE_ERROR };
      return { ok: true, namespace, kubeconfig, secrets };
    },
    clear
  };
}
