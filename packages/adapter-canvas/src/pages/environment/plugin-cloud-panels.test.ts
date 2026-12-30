import { parsePluginCloud, type PluginCloud } from "@radius-project/core";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { unlabelledTextInputIds } from "../../../test/support/pages/labelled-controls.js";
import { fabrikamDescription } from "../../../test/support/pages/plugin-cloud.js";
import { pluginEnvironmentPanelMarkup } from "./plugin-cloud-panels.js";

const parsed = parsePluginCloud(parseYaml(fabrikamDescription()));
if (!parsed.ok) throw new Error(parsed.error);
const cloud: PluginCloud = parsed.cloud;

describe("pluginEnvironmentPanelMarkup", () => {
  it("masks the key and the kubeconfig, and says where they go", () => {
    const html = pluginEnvironmentPanelMarkup(cloud);
    expect(html).toMatch(
      /<input id="env-plugin-fabrikam-apiKey-key" data-plugin-cloud-field="key"[^>]*type="password"/
    );
    expect(html).toMatch(
      /<textarea id="env-plugin-fabrikam-kubeconfig"[^>]*-webkit-text-security:disc;/
    );
    expect(html).toContain(
      "saves the key and the kubeconfig as secrets on this environment in GitHub"
    );
    expect(unlabelledTextInputIds(html)).toEqual([]);
  });

  it("shows a field that isn't secret, and hides a whole JSON key", () => {
    const html = pluginEnvironmentPanelMarkup({
      ...cloud,
      signIns: [
        {
          kind: "serviceAccount",
          label: "Service account",
          description: "",
          fields: [
            { name: "user", label: "User", jsonDocument: false, secret: false },
            { name: "key", label: "Key", jsonDocument: true, secret: true }
          ]
        }
      ]
    });
    expect(html).toMatch(/data-plugin-cloud-field="user"[^>]*type="text"/);
    expect(html).toMatch(
      /<textarea [^>]*data-plugin-cloud-field="key"[^>]*-webkit-text-security:disc;/
    );
  });

  it("escapes what the cloud's file says", () => {
    const hostile = "<img src=x onerror=alert(1)>";
    const html = pluginEnvironmentPanelMarkup({
      ...cloud,
      displayName: hostile,
      signIns: [
        {
          kind: "apiKey",
          label: hostile,
          description: hostile,
          fields: [
            { name: "key", label: hostile, jsonDocument: false, secret: true }
          ]
        }
      ]
    });
    expect(html).not.toContain("<img");
  });
});
