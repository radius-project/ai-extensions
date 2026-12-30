import { describe, expect, it } from "vitest";
import {
  createFakeBrowser,
  createFakeElement,
  createFakeInput
} from "../../../test/support/browser/fakes.js";
import { createPluginCloudPanels } from "./plugin-cloud.js";

const PROFILE = {
  name: "fabrikam-dev",
  provider: "fabrikam",
  scope: { projects: "demo" },
  credential: "apiKey"
};

// The panel pluginEnvironmentPanelMarkup renders for a cloud with two sign-ins.
function page() {
  const browser = createFakeBrowser();
  const trust = createFakeElement("env-trust-desc");
  trust.textContent = "No secrets are stored.";
  browser.document.add(trust);
  const panel = createFakeElement("panel-plugin-fabrikam");
  panel.setAttribute("data-plugin-cloud-environment", "fabrikam");
  const keys = ["apiKey", "accessToken"].map((kind) => {
    const group = createFakeElement(`key-${kind}`);
    group.setAttribute("data-plugin-cloud-key", kind);
    const field = createFakeInput(`${kind}-key`);
    field.setAttribute("data-plugin-cloud-field", "key");
    group.matches.set("[data-plugin-cloud-field]", [field]);
    return { group, field };
  });
  const kubeconfig = createFakeInput("kubeconfig");
  const namespace = createFakeInput("namespace", "default");
  browser.document.addSelectorAll("[data-plugin-cloud-environment]", [panel]);
  panel.matches.set(
    "[data-plugin-cloud-key]",
    keys.map(({ group }) => group)
  );
  panel.matches.set(
    "[data-plugin-cloud-field], [data-plugin-cloud-kubeconfig]",
    [...keys.map(({ field }) => field), kubeconfig]
  );
  panel.matches.set("[data-plugin-cloud-kubeconfig]", [kubeconfig]);
  panel.matches.set("[data-plugin-cloud-namespace]", [namespace]);
  return {
    trust,
    panel,
    keys,
    kubeconfig,
    namespace,
    panels: createPluginCloudPanels(browser.context)
  };
}

describe("plugin cloud environment panels", () => {
  it("shows the profile's panel with the key it signs in with", () => {
    const { panel, keys, panels } = page();
    expect(panels.clouds).toEqual(["fabrikam"]);
    panels.show(PROFILE);
    expect(panel.style.display).toBe("");
    expect(keys.map(({ group }) => group.style.display)).toEqual(["", "none"]);
    panels.show({ name: "azure-dev", provider: "azure" });
    expect(panel.style.display).toBe("none");
  });

  it("says a key is stored only for a cloud that signs in with one", () => {
    const { trust, panels } = page();
    panels.show(PROFILE);
    expect(trust.textContent).toContain("keeps as a secret");
    panels.show({ name: "azure-dev", provider: "azure" });
    expect(trust.textContent).toBe("No secrets are stored.");
  });

  it("forgets the key when another profile is chosen", () => {
    const { keys, kubeconfig, panels } = page();
    keys[0].field.value = "a-key";
    kubeconfig.value = "a-kubeconfig";
    panels.show(null);
    expect([keys[0].field.value, kubeconfig.value]).toEqual(["", ""]);
  });

  it("reads the chosen key, the kubeconfig, and the namespace", () => {
    const { keys, kubeconfig, namespace, panels } = page();
    keys[0].field.value = " a-key ";
    keys[1].field.value = "another";
    kubeconfig.value = "a: b\n";
    namespace.value = " ";
    expect(panels.read(PROFILE)).toEqual({
      ok: true,
      namespace: "default",
      kubeconfig: "a: b\n",
      secrets: { key: "a-key" }
    });
  });

  it.each([
    [
      "a sign-in the cloud no longer has",
      { ...PROFILE, credential: "password" },
      {},
      "doesn't match how its cloud signs in now"
    ],
    [
      "a cloud the page has no panel for",
      { ...PROFILE, provider: "adatum" },
      {},
      "doesn't match how its cloud signs in now"
    ],
    ["no key", PROFILE, { key: "" }, "Enter every part of the key."],
    ["no kubeconfig", PROFILE, { kubeconfig: " " }, "Enter the kubeconfig"],
    ["a bad namespace", PROFILE, { namespace: "Not_Valid" }, "namespace"]
  ])("refuses %s", (_case, profile, change, error) => {
    const { keys, kubeconfig, namespace, panels } = page();
    const values = {
      key: "a-key",
      kubeconfig: "a: b",
      namespace: "shop",
      ...change
    };
    keys[0].field.value = values.key;
    kubeconfig.value = values.kubeconfig;
    namespace.value = values.namespace;
    const entry = panels.read(profile);
    expect(!entry.ok && entry.error).toContain(error);
  });
});
