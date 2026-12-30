import { describe, it, expect } from "vitest";
import {
  unlabelledSelectIds,
  unlabelledTextInputIds
} from "../../../test/support/pages/labelled-controls.js";
import { parsePluginCloud, type PluginCloud } from "@radius-project/core";
import { parse as parseYaml } from "yaml";
import { fabrikamDescription } from "../../../test/support/pages/plugin-cloud.js";
import { credentialFormMarkup } from "./credential-form.js";

describe("credentialFormMarkup", () => {
  // Extracting this form out of the credentials pane dropped every
  // <label for=...>, which left the whole credential form unnamed to assistive
  // technology. Assert the empty set so the next relocation cannot repeat it.
  it("gives every control in the credential form a programmatic name", () => {
    const html = credentialFormMarkup(false);
    expect(unlabelledTextInputIds(html)).toEqual([]);
    expect(unlabelledSelectIds(html)).toEqual([]);
  });

  it("renders a single relocatable card", () => {
    const html = credentialFormMarkup(false).trim();
    expect(html.startsWith('<div class="rad-card" id="cred-form-card">')).toBe(
      true
    );
    expect(html.endsWith("</div>")).toBe(true);
  });

  it("names the fields the credential client script addresses by id", () => {
    const html = credentialFormMarkup(false);
    for (const id of [
      "cred-form-title",
      "cred-name-input",
      "cred-provider-select",
      "az-tenant-id",
      "az-sub-id",
      "aws-account-id",
      "aws-region"
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
  });

  it("leaves the deploy role out of the AWS profile", () => {
    const html = credentialFormMarkup(false);
    expect(html).not.toContain('id="aws-role-arn"');
    expect(html).not.toContain("Role ARN");
    expect(html).toContain(
      "The profile carries no deploy identity; that is set up when you create an environment."
    );
  });

  it("keeps AWS coming soon while the AWS switch is off", () => {
    const html = credentialFormMarkup(false);
    expect(html).toContain(
      '<option value="aws" disabled>AWS (coming soon)</option>'
    );
    expect(html).not.toContain('<option value="aws">AWS</option>');
  });

  it("offers AWS as an enabled provider alongside Azure with the AWS switch on", () => {
    const html = credentialFormMarkup(true);
    expect(html).toContain('<option value="aws">AWS</option>');
    expect(html).not.toContain("coming soon");
    expect(html).toContain('<div id="cred-panel-azure" class="rad-section">');
    expect(html).toContain(
      '<div id="cred-panel-aws" class="rad-section" style="display:none;">'
    );
    expect(html).toContain('id="btn-verify-azure"');
    expect(html).toContain('id="btn-verify-aws"');
  });

  it("holds the GitHub Packages gate and the verification result", () => {
    const html = credentialFormMarkup(false);
    expect(html).toContain('id="cred-ghcr-section"');
    expect(html).toContain('id="cred-ghcr-command-row"');
    expect(html).toContain('id="cred-verify-action"');
    expect(html).toContain('id="cred-ghcr-retry"');
    expect(html).toContain('id="cred-verify-status"');
    expect(html).toContain('id="cred-verify-hint"');
  });

  it("keeps saving disabled until the client enables it", () => {
    expect(credentialFormMarkup(false)).toMatch(
      /id="save-cred-btn"[^>]*disabled/
    );
  });

  it("declares every element id exactly once so the node can be relocated", () => {
    const ids = [...credentialFormMarkup(false).matchAll(/id="([^"]+)"/g)].map(
      (match) => match[1]
    );
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("is markup only, with no interpolation", () => {
    expect(credentialFormMarkup(false)).not.toContain("${");
  });

  it("offers Google Cloud and its labelled project panel only with the GCP switch on", () => {
    const off = credentialFormMarkup(true);
    expect(off).not.toContain('value="gcp"');
    expect(off).not.toContain('id="cred-panel-gcp"');

    const on = credentialFormMarkup(false, true);
    expect(on).toContain('<option value="gcp">Google Cloud</option>');
    for (const id of [
      "cred-panel-gcp",
      "gcp-project-id",
      "gcp-project-number",
      "gcp-region",
      "btn-verify-gcp"
    ]) {
      expect(on).toContain(`id="${id}"`);
    }
    expect(unlabelledTextInputIds(on)).toEqual([]);
  });

  describe("with a cloud from a plugin", () => {
    function fabrikam(changes: Partial<PluginCloud> = {}): PluginCloud {
      const parsed = parsePluginCloud(parseYaml(fabrikamDescription()));
      if (!parsed.ok) throw new Error(parsed.error);
      return { ...parsed.cloud, ...changes };
    }
    const markup = (cloud: PluginCloud, problems: string[] = []) =>
      credentialFormMarkup(false, false, { clouds: [cloud], problems });

    it("offers the cloud and asks for what its plugin lists", () => {
      const html = markup(fabrikam());
      expect(html).toContain('<option value="fabrikam">Fabrikam</option>');
      expect(html).toContain('id="cred-panel-plugin-fabrikam"');
      expect(html).toContain(
        "Fabrikam comes from the plugin ghcr.io/fabrikam/plugin-fabrikam."
      );
      expect(html).toContain(
        '<label for="plugin-fabrikam-projects">Project</label>'
      );
      expect(html).toContain(
        '<label for="plugin-fabrikam-regions">Region</label>'
      );
      expect(html).toMatch(
        /<input id="plugin-fabrikam-apiKey-key"[^>]*type="password"/
      );
      expect(html).toContain("sends in the X-Fabrikam-Key header.");
      expect(html).not.toContain("data-plugin-cloud-sign-in-choice");
      expect(unlabelledTextInputIds(html)).toEqual([]);
    });

    it("asks which way to sign in when there are several", () => {
      const html = markup(
        fabrikam({
          signIns: [
            {
              kind: "serviceAccountKey",
              label: "Service account key",
              description: "A JSON file.",
              fields: [
                {
                  name: "key",
                  label: "Key",
                  jsonDocument: true,
                  secret: true
                }
              ]
            },
            {
              kind: "accessToken",
              label: "Access token",
              description: "",
              fields: [
                {
                  name: "account",
                  label: "Account",
                  jsonDocument: false,
                  secret: false
                }
              ]
            }
          ]
        })
      );
      expect(html).toContain(
        '<option value="accessToken">Access token</option>'
      );
      expect(html).toMatch(
        /<textarea id="plugin-fabrikam-serviceAccountKey-key"[^>]*-webkit-text-security:disc;/
      );
      expect(html).toMatch(
        /<input id="plugin-fabrikam-accessToken-account"[^>]*type="text"/
      );
      expect(html).toMatch(
        /data-plugin-cloud-sign-in="accessToken" style="[^"]*display:none;"/
      );
      expect(unlabelledSelectIds(html)).toEqual([]);
    });

    it("escapes everything the plugin and its file say", () => {
      const hostile = '<img src=x onerror="alert(1)">';
      const html = markup(
        fabrikam({
          displayName: hostile,
          image: `${hostile}@sha256:0`,
          scope: [
            {
              name: "projects",
              label: hostile,
              jsonDocument: false,
              secret: false
            }
          ],
          signIns: [
            {
              kind: "apiKey",
              label: hostile,
              description: hostile,
              fields: [
                {
                  name: "key",
                  label: hostile,
                  jsonDocument: false,
                  secret: true
                }
              ]
            }
          ]
        }),
        [hostile]
      );
      expect(html).not.toContain("<img");
      expect(html).toContain('role="alert">&lt;img');
    });
  });
});
