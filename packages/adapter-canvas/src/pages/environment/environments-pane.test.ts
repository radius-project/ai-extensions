import { describe, it, expect } from "vitest";
import {
  unlabelledSelectIds,
  unlabelledTextInputIds
} from "../../../test/support/pages/labelled-controls.js";
import { environmentsPaneMarkup } from "./environments-pane.js";

const baseOptions = {
  activeSubtab: "environments",
  envName: "dev",
  ctxRepo: "octo/app",
  deployDefaultBranch: "feature/x"
};

describe("environmentsPaneMarkup", () => {
  it("gives every selector in the create form a programmatic name", () => {
    expect(unlabelledSelectIds(environmentsPaneMarkup(baseOptions))).toEqual(
      []
    );
  });

  // The discovery selects and their "__custom__" free-text inputs sit in the
  // same field, so a <label for="...-select"> names the select and leaves the
  // input unnamed once it is revealed. Assert the whole set, not one control.
  it("gives every text input in the create form a programmatic name", () => {
    expect(unlabelledTextInputIds(environmentsPaneMarkup(baseOptions))).toEqual(
      []
    );
  });

  it("names each custom infrastructure input independently of its select", () => {
    const html = environmentsPaneMarkup(baseOptions);
    for (const [id, name] of [
      ["azure-namespace-custom", "Namespace (custom)"],
      ["aws-namespace-custom", "Namespace (custom)"]
    ]) {
      const tag = new RegExp(`<input id="${id}"[^>]*>`).exec(html)?.[0] ?? "";
      expect(tag, `${id} should be rendered`).not.toBe("");
      expect(tag).toContain(`aria-label="${name}"`);
    }
  });

  it("requires discovered AWS infrastructure with a labelled subnet checklist", () => {
    const html = environmentsPaneMarkup(baseOptions);
    for (const id of [
      "aws-cluster-custom",
      "aws-vpc-custom",
      "aws-vpc-select",
      "aws-subnets-select",
      "aws-subnets-custom"
    ]) {
      expect(html).not.toContain(`id="${id}"`);
    }
    expect(html).toContain(
      '<span id="aws-subnets-label" style="display:block; font-weight:600; font-size:12px; color:var(--rad-text-tertiary); margin:0 0 4px;">Subnets</span>'
    );
    expect(html).toMatch(
      /<div id="aws-subnets-list" role="group" aria-labelledby="aws-subnets-label" aria-describedby="aws-restore-note aws-subnets-note aws-subnets-error"/
    );
    expect(html).toMatch(
      /<div id="aws-restore-note" class="status info" role="status" hidden[^>]*><\/div>\s*<div id="aws-subnets-list"/
    );
    expect(html).toContain(
      '<div class="rad-field__help" id="aws-subnets-note">Select one subnet in each of at least two availability zones. Local Zone, Wavelength Zone, and Outpost subnets can\'t be selected.</div>'
    );
    expect(html).toContain(
      '<div id="aws-subnets-error" class="status error" role="alert" hidden></div>'
    );
    expect(html).toMatch(
      /<div id="aws-infra-warning" class="status info" role="status" hidden/
    );
    expect(html).toContain(
      "one private subnet in each availability zone is selected. Managed data services need subnets in at least two zones, one per zone."
    );
  });

  it("shows the cluster VPC as text and describes the cluster select with its note", () => {
    const html = environmentsPaneMarkup(baseOptions);
    expect(html).toContain(
      '<select id="aws-cluster-select" aria-describedby="aws-cluster-note">'
    );
    expect(html).toContain(
      '<div id="aws-cluster-note" class="rad-field__help" hidden></div>'
    );
    expect(html).toMatch(/<span id="aws-vpc-label"[^>]*>VPC<\/span>/);
    expect(html).toMatch(
      /<output id="aws-vpc-value" aria-labelledby="aws-vpc-label" aria-describedby="aws-vpc-note"[^>]*>Select a cluster to see its VPC\.<\/output>/
    );
    expect(html).toContain(
      '<div id="aws-vpc-note" class="status info" role="status" hidden></div>'
    );
  });

  it("renders a hidden note for the AWS namespace list", () => {
    expect(environmentsPaneMarkup(baseOptions)).toContain(
      '<div id="aws-namespace-note" class="status info" role="status" hidden></div>'
    );
  });

  it("proposes a per-repository IAM role as the AWS deploy identity", () => {
    const html = environmentsPaneMarkup(baseOptions);
    expect(html).toContain(
      '<div class="rad-section__desc" id="env-identity-desc">The Microsoft Entra app GitHub Actions signs in as'
    );
    expect(html).toContain('<label for="aws-role-name-input">IAM role</label>');
    expect(html).toMatch(
      /<input id="aws-role-name-input"[^>]*maxlength="64"[^>]*value="radius-deploy-octo-app" data-default-name="radius-deploy-octo-app" \/>/
    );
    expect(html).toContain(
      '<input type="hidden" id="aws-selected-role-arn" value="" />'
    );
    expect(html).toContain('<span id="aws-role-help">');
    expect(html).toContain("<code>repo:octo/app</code>");
    expect(html).toContain('id="aws-use-existing-role-link"');
    expect(html).toContain('id="aws-selected-role-note"');
    expect(html).toContain('id="aws-clear-role-link"');
    expect(html).not.toContain(
      "GitHub Actions assumes the IAM role from your credential profile"
    );
  });

  it("escapes the repository in the AWS deploy identity markup", () => {
    const html = environmentsPaneMarkup({
      ...baseOptions,
      ctxRepo: '<img src=x onerror="1">/app'
    });
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("<code>repo:&lt;img");
  });

  it("requires discovered Azure infrastructure while explaining namespace creation", () => {
    const html = environmentsPaneMarkup(baseOptions);
    expect(html).toContain(
      "Select an existing Azure resource group and AKS cluster, then choose the Kubernetes namespace for this environment. To use a new namespace, enter its name. It is created on the first deploy."
    );
    expect(html).not.toContain('id="azure-rg-custom"');
    expect(html).not.toContain('id="azure-cluster-custom"');
    expect(html).toContain('id="azure-namespace-custom"');
  });

  it("renders one visible section when the environments sub-tab is active", () => {
    const html = environmentsPaneMarkup(baseOptions);
    expect(html).toContain('<section id="pane-environments" style="">');
    // The GitHub repair block must sit outside the technical-details
    // disclosure, otherwise the fix is only visible to a user who thinks to
    // expand it.
    const repairAt = html.indexOf('id="env-gh-repair"');
    const detailsAt = html.indexOf('id="env-gh-details-panel"');
    expect(repairAt).toBeGreaterThan(-1);
    expect(repairAt).toBeLessThan(detailsAt);
    expect(html).not.toContain("env-gh-fix-access");
    expect(html.trimEnd().endsWith("</section>")).toBe(true);
  });

  it("hides the section when another sub-tab is active", () => {
    expect(
      environmentsPaneMarkup({ ...baseOptions, activeSubtab: "credentials" })
    ).toContain('<section id="pane-environments" style="display:none;">');
  });

  it("carries the environment name, repository and branch into the create form", () => {
    const html = environmentsPaneMarkup(baseOptions);
    expect(html).toContain('id="env-name-input"');
    expect(html).toContain('value="dev"');
    expect(html).toContain(
      '<input type="hidden" id="target-repo" value="octo/app" />'
    );
    expect(html).toContain(
      '<input type="hidden" id="deploy-branch-select" value="feature/x" />'
    );
  });

  it("defaults the hidden branch to main when the session branch is unknown", () => {
    const html = environmentsPaneMarkup({
      ...baseOptions,
      deployDefaultBranch: ""
    });
    expect(html).toContain(
      '<input type="hidden" id="deploy-branch-select" value="main" />'
    );
  });

  it("derives the deploy identity name from the repository", () => {
    const html = environmentsPaneMarkup(baseOptions);
    expect(html).toContain('value="radius-deploy-octo-app"');
    expect(html).toContain('data-default-name="radius-deploy-octo-app"');
    expect(html).toContain("<code>repo:octo/app</code>");
  });

  it("renders the hashed IAM role name for a long repository", () => {
    // The browser restores the field from `data-default-name`, so the server
    // must render the hashed name there as well as in `value`.
    const ctxRepo = `contoso/${"a".repeat(60)}`;
    const roleName = `radius-deploy-contoso-${"a".repeat(35)}-baeeb7`;
    const html = environmentsPaneMarkup({ ...baseOptions, ctxRepo });
    expect(html).toMatch(
      new RegExp(
        `<input id="aws-role-name-input"[^>]*value="${roleName}" data-default-name="${roleName}" />`
      )
    );
  });

  it("distinguishes required and best-effort Azure role assignments", () => {
    const html = environmentsPaneMarkup(baseOptions);
    expect(html).toContain(
      "granted <strong>Contributor</strong> on the selected resource group"
    );
    expect(html).toContain(
      "attempts to grant <strong>Locks Contributor</strong>"
    );
    expect(html).toContain(
      "<strong>Azure Kubernetes Service RBAC Cluster Admin</strong> on the target cluster"
    );
    expect(html).toContain(
      "if either optional assignment fails, setup continues with a warning and remediation command"
    );
    expect(html).not.toContain("User Access Administrator");
  });

  it("keeps the identity name usable when no repository is known", () => {
    const html = environmentsPaneMarkup({ ...baseOptions, ctxRepo: "" });
    expect(html).toContain('value="radius-deploy-"');
    expect(html).toContain('data-default-name="radius-deploy-"');
  });

  it("escapes every state value it renders into an attribute", () => {
    const hostile = "a/<img src=x>'\"&";
    const html = environmentsPaneMarkup({
      activeSubtab: "environments",
      envName: hostile,
      ctxRepo: hostile,
      deployDefaultBranch: hostile
    });
    expect(html).not.toContain("<img src=x>");
    expect(html).toContain('value="a/&lt;img src=x&gt;&#39;&quot;&amp;"');
    expect(html).toContain(
      'value="radius-deploy-a-&lt;img src=x&gt;&#39;&quot;&amp;"'
    );
  });

  it("renders the progress panel above the table without an overlay", () => {
    const html = environmentsPaneMarkup(baseOptions);
    expect(html).toContain('id="env-progress-panel"');
    expect(html.indexOf('id="env-progress-panel"')).toBeLessThan(
      html.indexOf('id="new-env-btn"')
    );
    expect(html).toContain(
      'role="region" aria-label="Environment setup progress" tabindex="-1"'
    );
    expect(html).toContain(
      'id="env-progress-elapsed" class="env-progress__elapsed" role="timer" aria-label="Elapsed time"'
    );
  });

  it("associates the environment label with its input", () => {
    const html = environmentsPaneMarkup(baseOptions);
    expect(html).toContain(
      '<label for="env-name-input">Environment name</label>'
    );
  });

  it("renders an accessible operation command region with stable ids", () => {
    const html = environmentsPaneMarkup(baseOptions);
    expect(html).toContain('id="env-progress-commands"');
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Environment setup controls"');
    expect(html).toContain(
      'id="env-progress-elapsed" class="env-progress__elapsed" role="timer" aria-label="Elapsed time"'
    );
    expect(html).toContain('id="env-progress-command-buttons"');
    expect(html).toContain('id="env-progress-command-descriptions"');
    expect(html).toContain(
      '<div id="env-progress-command-status" class="env-progress__command-status" role="status" aria-live="polite"></div>'
    );
    expect(html).toContain(
      '<div id="env-progress-command-error" class="env-progress__command-error" role="alert"></div>'
    );
  });

  it("renders an accessible diagnostic review inside operation details", () => {
    const html = environmentsPaneMarkup(baseOptions);
    expect(html.indexOf('id="env-progress-diagnostics"')).toBeGreaterThan(
      html.indexOf('id="env-progress-details"')
    );
    expect(html).toContain(
      'id="env-progress-diagnostics-open" class="rad-btn rad-btn--secondary" aria-describedby="env-progress-diagnostics-note"'
    );
    expect(html).toContain(">Download diagnostic snapshot</button>");
    expect(html).toContain(
      "Captures this paused or unsuccessful state in a local, redacted JSON file. Radius does not upload it."
    );
    expect(html).toContain(
      'id="env-progress-diagnostics-status" class="env-progress__diagnostics-status" role="status" aria-live="polite"'
    );
    expect(html).toContain(
      'id="env-diagnostics-modal" role="dialog" aria-modal="true" aria-labelledby="env-diagnostics-title" aria-describedby="env-diagnostics-intro"'
    );
    expect(html).toContain(
      '<label for="env-diagnostics-include-identifiers">Include contextual identifiers</label>'
    );
    expect(html).toContain(
      '<label for="env-diagnostics-reviewed-identifiers">I reviewed these identifiers</label>'
    );
    expect(html).toContain(
      'id="env-diagnostics-download" class="rad-btn rad-btn--primary" download="radius-environment-operation-diagnostics.json" aria-disabled="true"'
    );
    expect(html).not.toContain('id="env-diagnostics-download" href=""');
  });

  it("renders the five partial-state groups as separate named blocks", () => {
    const html = environmentsPaneMarkup(baseOptions);
    for (const id of [
      "env-progress-state-created",
      "env-progress-state-retained",
      "env-progress-state-reused",
      "env-progress-state-cleaned",
      "env-progress-state-manual"
    ]) {
      expect(html).toContain(`id="${id}"`);
      expect(html).toContain(`id="${id}-block"`);
    }
    expect(html).toContain("Reused — not created by this attempt");
    expect(html).toContain("Needs an action from you");
  });

  it("closes the progress panel from a bottom row below the details", () => {
    const html = environmentsPaneMarkup(baseOptions);
    // The bottom row is the last thing in the panel, under "Show details". It
    // holds the server-projected way out — rendered into the empty container —
    // and the acknowledgement an already-settled outcome closes on.
    expect(html.indexOf('id="env-progress-details"')).toBeLessThan(
      html.indexOf('id="env-progress-actions"')
    );
    expect(html.indexOf('id="env-progress-actions"')).toBeLessThan(
      html.indexOf('id="env-progress-bottom-buttons"')
    );
    expect(html.indexOf('id="env-progress-bottom-buttons"')).toBeLessThan(
      html.indexOf('id="env-progress-dismiss"')
    );
    const actions = html.slice(
      html.indexOf('id="env-progress-actions"'),
      html.indexOf('id="env-diagnostics-modal"')
    );
    expect(actions).toContain(
      '<div id="env-progress-bottom-buttons" class="env-progress__bottom-buttons"></div>'
    );
    // The accessible name is the visible text, so speech input can name it.
    expect(actions).toContain(
      'title="Dismiss completed environment setup progress">Dismiss</button>'
    );
    expect(actions).not.toContain("aria-label");
    // Only the acknowledgement is static: every other control in this row is
    // whatever the operation record projected.
    expect(actions.match(/<button/g) ?? []).toHaveLength(1);
    expect(actions).not.toContain("<a ");
  });

  it("never offers planned-graph navigation from the progress panel", () => {
    const html = environmentsPaneMarkup(baseOptions);
    expect(html).not.toContain('id="env-progress-resume"');
    expect(html).not.toContain("View planned graph");
  });

  it("splits creation into a credentials step followed by an environment step", () => {
    const html = environmentsPaneMarkup(baseOptions);
    expect(html).toContain('id="env-wizard-steps"');
    expect(html.indexOf('id="env-step-credentials"')).toBeLessThan(
      html.indexOf('id="env-step-details"')
    );
    // Step 1 is the entry point, so only step 2 starts hidden.
    expect(html).toContain('<div id="env-step-credentials">');
    expect(html).toContain('<div id="env-step-details" style="display:none;">');
  });

  it("marks step 1 as the current step and step 2 as pending", () => {
    const html = environmentsPaneMarkup(baseOptions);
    expect(html).toMatch(
      /id="env-wizard-step-1"[^>]*data-step="1" aria-current="step"/
    );
    expect(html).toContain(
      'class="rad-wizard__step rad-wizard__step--active" id="env-wizard-step-1"'
    );
    expect(html).toContain(
      '<li class="rad-wizard__step" id="env-wizard-step-2" data-step="2">'
    );
  });

  it("numbers the wizard only in the stepper, not again in the card titles", () => {
    const html = environmentsPaneMarkup(baseOptions);
    expect(html).toContain(
      '<div class="rad-card__title" style="margin:0;">Choose cloud credentials</div>'
    );
    expect(html).toContain(
      '<div class="rad-card__title" id="env-step2-title" style="margin:0;">Create Environment</div>'
    );
    // The stepper above the cards already carries the ordinals, so repeating
    // "Step N" in a title would number the same thing twice.
    const titles = [
      ...html.matchAll(/class="rad-card__title"[^>]*>([^<]*)</g)
    ].map((match) => match[1]);
    expect(titles).toContain("Choose cloud credentials");
    expect(titles).toContain("Create Environment");
    for (const title of titles) expect(title).not.toMatch(/step/i);
  });

  it("chooses the credential profile in step 1, including creating a new one", () => {
    const html = environmentsPaneMarkup(baseOptions);
    const stepOne = html.slice(
      html.indexOf('id="env-step-credentials"'),
      html.indexOf('id="env-step-details"')
    );
    expect(stepOne).toContain('id="env-profile-combo"');
    expect(stepOne).toContain('id="env-profile-select"');
    expect(stepOne).toContain('id="env-create-profile-link"');
    expect(stepOne).toContain('id="env-cred-form-host"');
  });

  it("gates the step 1 continue action until a profile is selected", () => {
    const html = environmentsPaneMarkup(baseOptions);
    expect(html).toMatch(/id="env-step1-next"[^>]*disabled/);
    expect(html).toContain('id="env-step1-hint"');
  });

  it("echoes the chosen profile in step 2 with a way back to change it", () => {
    const html = environmentsPaneMarkup(baseOptions);
    const stepTwo = html.slice(html.indexOf('id="env-step-details"'));
    expect(stepTwo).toContain('id="env-profile-summary"');
    expect(stepTwo).toContain('id="env-change-profile-link"');
    expect(stepTwo).toContain('id="env-profile-detail"');
    expect(stepTwo).toContain('id="env-step2-back"');
    // The combo itself belongs to step 1; step 2 only reflects the choice.
    expect(stepTwo).not.toContain('id="env-profile-combo"');
  });

  it("keeps leaving the wizard available from either step", () => {
    const html = environmentsPaneMarkup(baseOptions);
    expect(html.indexOf('id="cancel-env-btn"')).toBeLessThan(
      html.indexOf('id="env-step-credentials"')
    );
  });

  it("keeps the environment details and their step numbering in step 2", () => {
    const html = environmentsPaneMarkup(baseOptions);
    const stepTwo = html.slice(html.indexOf('id="env-step-details"'));
    for (const title of [
      "1 · Name this environment",
      "2 · Connect GitHub to a cloud",
      "3 · Deploy identity",
      "4 · Infrastructure"
    ]) {
      expect(stepTwo).toContain(title);
    }
    expect(stepTwo).toContain('id="deploy-btn"');
  });

  it("presents the two connection sides as one trust, not a choice", () => {
    const html = environmentsPaneMarkup(baseOptions);
    const conn = html.slice(html.indexOf('class="rad-conn"'));
    const github = conn.indexOf("GitHub");
    const cloud = conn.indexOf("Cloud credentials");
    expect(github).toBeGreaterThan(-1);
    expect(cloud).toBeGreaterThan(github);
    // The cloud side only echoes the profile chosen in step 1, so it carries no
    // ordinal of its own.
    expect(conn).not.toContain("rad-conn__ord");
    expect(html).toContain(
      "These are the two ends of that trust, not a choice between them: the cloud credentials are the profile you selected, shown here to confirm."
    );
  });
});

describe("environmentsPaneMarkup — stop, continue and rollback", () => {
  const html = environmentsPaneMarkup(baseOptions);

  it("gives the stopped and rollback states their own heading line", () => {
    expect(html).toContain(
      '<div id="env-progress-headline-note" class="env-progress__headline-note" style="display:none;"></div>'
    );
    expect(html).toContain('id="env-progress-failure-title"');
  });

  describe("environmentsPaneMarkup — discovery remediation", () => {
    const html = environmentsPaneMarkup(baseOptions);

    it("provides a stable host beside Azure discovery status and refresh", () => {
      expect(html).toContain('id="azure-discover-status"');
      expect(html).toContain('id="azure-refresh-btn"');
      expect(html).toContain(
        '<div id="azure-discover-remediation" hidden></div>'
      );
    });

    it("provides a separate host beside AWS discovery status and refresh", () => {
      expect(html).toMatch(
        /id="aws-refresh-btn"[^>]*>↻ Refresh<\/button>\s*<div id="aws-discover-remediation" hidden><\/div>/
      );
    });
  });

  it("renders a guidance list for a path Radius cannot offer", () => {
    expect(html).toContain(
      '<ul id="env-progress-command-guidance" class="env-progress__command-guidance" style="display:none;"></ul>'
    );
  });

  it("declares the rollback confirmation as an accessible modal dialog", () => {
    expect(html).toContain(
      '<div id="env-rollback-modal" role="dialog" aria-modal="true" aria-labelledby="env-rollback-title" aria-describedby="env-rollback-intro"'
    );
    expect(html).toContain(
      '<div id="env-rollback-title" class="env-rollback__title" tabindex="-1">Delete this setup and its created resources?</div>'
    );
    // Hidden until the customer asks for it, so nothing destructive is one
    // stray click away.
    const dialog = html.slice(html.indexOf('id="env-rollback-modal"'));
    expect(dialog.slice(0, 260)).toContain("display:none;");
  });

  it("names the destructive confirmation and the safe way out", () => {
    expect(html).toContain(
      '<button type="button" id="env-rollback-cancel" class="rad-btn rad-btn--neutral" style="margin:0;">Keep setup</button>'
    );
    expect(html).toContain(
      '<button type="button" id="env-rollback-confirm" class="rad-btn rad-btn--danger" style="margin:0;">Delete setup</button>'
    );
    // Cancel comes first in the DOM, so the destructive control is never the
    // first thing a keyboard user lands on after the title.
    expect(html.indexOf('id="env-rollback-cancel"')).toBeLessThan(
      html.indexOf('id="env-rollback-confirm"')
    );
  });

  it("carries a named block for each preview group the server projects", () => {
    for (const id of [
      "env-rollback-remove",
      "env-rollback-keep",
      "env-rollback-manual"
    ]) {
      expect(html).toContain(`id="${id}"`);
      expect(html).toContain(`id="${id}-block"`);
    }
    expect(html).toContain("Radius will remove");
    expect(html).toContain("Radius will keep");
  });

  it("keeps the inventory inside the collapsed details disclosure", () => {
    expect(html.indexOf('id="env-progress-state"')).toBeGreaterThan(
      html.indexOf('id="env-progress-details"')
    );
    expect(html.indexOf('id="env-progress-state"')).toBeLessThan(
      html.indexOf("</details>")
    );
  });

  it("describes deletion-eligible resources in customer terms", () => {
    expect(html).toContain("Created by Radius and available to delete");
    expect(html).not.toContain("Retained for a retry");
  });
});

describe("namespace constraint guidance", () => {
  // The one-environment-per-namespace rule is invisible until a deployment
  // fails, so the form states it beside both namespace pickers.
  it.each(["azure-namespace-help", "aws-namespace-help"])(
    "explains the namespace constraint in %s",
    (id) => {
      const html = environmentsPaneMarkup(baseOptions);
      const help =
        new RegExp(
          `<div class="rad-field__help" id="${id}">([^<]*)</div>`
        ).exec(html)?.[1] ?? "";
      expect(help).toBe(
        "A namespace backs one environment. Pick one that no other environment on this cluster uses."
      );
    }
  );

  // The constraint has to reach a screen reader on the control it constrains,
  // not just sit next to it visually. The AWS fields also name the note that
  // says when the list shows common names.
  it.each([
    ["azure-namespace-select", "azure-namespace-help azure-namespace-error"],
    ["azure-namespace-custom", "azure-namespace-help azure-namespace-error"],
    [
      "aws-namespace-select",
      "aws-namespace-help aws-namespace-note aws-namespace-error"
    ],
    [
      "aws-namespace-custom",
      "aws-namespace-help aws-namespace-note aws-namespace-error"
    ]
  ])("describes %s by the constraint text", (control, describedBy) => {
    const html = environmentsPaneMarkup(baseOptions);
    const tag =
      new RegExp(`<(?:select|input) id="${control}"[^>]*>`).exec(html)?.[0] ??
      "";
    expect(tag, `${control} should be rendered`).not.toBe("");
    expect(tag).toContain(`aria-describedby="${describedBy}"`);
  });

  it.each(["azure", "aws"])(
    "renders an accessible constrained custom namespace field for %s",
    (provider) => {
      const html = environmentsPaneMarkup(baseOptions);
      const input =
        new RegExp(`<input id="${provider}-namespace-custom"[^>]*>`).exec(
          html
        )?.[0] ?? "";
      expect(input).toContain('maxlength="63"');
      expect(input).toContain('pattern="[a-z0-9](?:[-a-z0-9]*[a-z0-9])?"');
      expect(html).toContain(
        `<div id="${provider}-namespace-error" class="status error" role="alert" hidden></div>`
      );
    }
  );

  it("renders the labelled GCP cluster and namespace panel only with the GCP switch on", () => {
    expect(environmentsPaneMarkup(baseOptions)).not.toContain('id="panel-gcp"');

    const html = environmentsPaneMarkup({ ...baseOptions, gcpEnabled: true });
    expect(html).toContain('<div id="panel-gcp" style="display:none;">');
    expect(html).toContain('<option value="kind" selected>');
    expect(html).toContain('<option value="runner">');
    expect(html).toContain('id="gcp-namespace-input"');
    expect(html).toContain('id="gcp-namespace-error"');
    expect(html).toContain(
      '<div class="rad-field__help" id="gcp-cluster-status" role="status" hidden></div>'
    );
    expect(unlabelledSelectIds(html)).toEqual([]);
    expect(unlabelledTextInputIds(html)).toEqual([]);
  });
});
