import { describe, it, expect } from "vitest";
import { credentialsPaneMarkup } from "./credentials-pane.js";

describe("credentialsPaneMarkup", () => {
  it("renders one visible section when the credentials sub-tab is active", () => {
    const html = credentialsPaneMarkup("credentials", false);
    expect(html).toContain('<section id="pane-credentials" style="">');
    expect(html.trimEnd().endsWith("</section>")).toBe(true);
  });

  it("hides the section for every other sub-tab", () => {
    for (const subtab of ["environments", "", "nonsense"]) {
      expect(credentialsPaneMarkup(subtab, false)).toContain(
        '<section id="pane-credentials" style="display:none;">'
      );
    }
  });

  it("shows the profile listing and its creation entry point", () => {
    const html = credentialsPaneMarkup("credentials", false);
    expect(html).toContain('id="cred-landing"');
    expect(html).toContain('id="cred-table-body"');
    expect(html).toContain('id="new-cred-btn"');
    expect(html).toContain('id="cred-success-banner"');
  });

  it("holds a hidden alert for profile errors on the listing, above the table", () => {
    const html = credentialsPaneMarkup("credentials", false);
    const landing = html.indexOf('<div id="cred-landing">');
    const alert = html.indexOf(
      '<div id="cred-delete-error" class="status error" role="alert" hidden'
    );
    expect(landing).toBeGreaterThan(-1);
    expect(alert).toBeGreaterThan(landing);
    expect(alert).toBeLessThan(html.indexOf('id="cred-table-body"'));
  });

  it("hosts the shared credential form for editing an existing profile", () => {
    const html = credentialsPaneMarkup("credentials", false);
    expect(html).toContain('<div id="cred-form" style="display:none;">');
    expect(html).toContain('id="cred-form-card"');
    expect(html).toContain('id="cred-form-title"');
  });

  it("offers both provider forms with the save action disabled until verified", () => {
    const html = credentialsPaneMarkup("credentials", false);
    expect(html).toContain('id="cred-panel-azure"');
    expect(html).toContain('id="cred-panel-aws"');
    expect(html).toContain('id="btn-verify-azure"');
    expect(html).toContain('id="btn-verify-aws"');
    expect(html).toContain('id="save-cred-btn"');
    expect(html).toMatch(/id="save-cred-btn"[^>]*disabled/);
  });

  it("holds a slot for the GitHub Packages gate and the verification result", () => {
    const html = credentialsPaneMarkup("credentials", false);
    expect(html).toContain('id="cred-ghcr-section"');
    expect(html).toContain('id="cred-ghcr-command-row"');
    expect(html).toContain('id="cred-verify-action"');
    expect(html).toContain('id="cred-verify-status"');
    expect(html).toContain('id="cred-verify-hint"');
  });

  it("associates credential labels with their controls", () => {
    const html = credentialsPaneMarkup("credentials", false);
    expect(html).toContain('<label for="cred-name-input">Profile Name</label>');
    expect(html).toContain(
      '<label for="cred-provider-select">Provider</label>'
    );
    expect(html).toContain('<label for="az-tenant-id">Tenant ID</label>');
    expect(html).toContain('<label for="aws-account-id">Account ID</label>');
  });

  it("is markup only, with no interpolation beyond the sub-tab state", () => {
    expect(credentialsPaneMarkup("credentials", false)).not.toContain("${");
  });

  it.each([
    [false, '<option value="aws" disabled>AWS (coming soon)</option>'],
    [true, '<option value="aws">AWS</option>']
  ])(
    "passes the AWS switch (%s) to the credential form",
    (awsEnabled, option) => {
      expect(credentialsPaneMarkup("credentials", awsEnabled)).toContain(
        option
      );
    }
  );
});
