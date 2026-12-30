import { describe, expect, it, vi } from "vitest";
import type { EnvironmentConfirmOptions } from "./confirm-dialog.js";
import {
  CREDENTIAL_DELETE_PATH,
  CREDENTIAL_PROFILES_PATH,
  CREDENTIAL_SAVE_PATH,
  CREDENTIALS_ENTRY_KEY,
  GITHUB_IDENTITY_PATH,
  payloadRemediation,
  VERIFY_AWS_PATH,
  VERIFY_AZURE_PATH,
  VERIFY_GCP_PATH,
  awsProfileFieldError,
  credentialRowsMarkup,
  initializeCredentialsPane,
  isCredentialsPaneController,
  parseCredentialProfiles,
  parseGitHubPackagesIdentity,
  renderGitHubAccessView
} from "./credentials.js";
import type { CredentialProfile } from "./credentials.js";

const USAGE_LOOKUP_URL = "/api/list-environments?repo=octo%2Fapp";
import {
  createDeferred,
  fakeText,
  createFakeBrowser,
  createFakeElement,
  createFakeInput,
  createFakeSelect,
  flushPromises,
  jsonResponse,
  textResponse
} from "../../../test/support/browser/fakes.js";
import type { FakeBrowser } from "../../../test/support/browser/fakes.js";
import type { HttpResponse } from "../ports.js";

function confirm(options: EnvironmentConfirmOptions) {
  if (!options.onConfirm) {
    throw new Error("Expected confirmation callback.");
  }
  return options.onConfirm();
}

function buildElements() {
  const elements = {
    credLanding: createFakeElement("cred-landing"),
    credForm: createFakeElement("cred-form"),
    credFormCard: createFakeElement("cred-form-card"),
    credFormTitle: createFakeElement("cred-form-title"),
    wizardFormHost: createFakeElement("env-cred-form-host"),
    wizardStepCard: createFakeElement("env-step-credentials-card"),
    credProviderSelect: createFakeSelect("cred-provider-select"),
    credPanelAzure: createFakeElement("cred-panel-azure"),
    credPanelAws: createFakeElement("cred-panel-aws"),
    credTableBody: createFakeElement("cred-table-body"),
    newCredBtn: createFakeElement("new-cred-btn"),
    cancelCredBtn: createFakeElement("cancel-cred-btn"),
    credSuccessBanner: createFakeElement("cred-success-banner"),
    credSuccessBannerText: createFakeElement("cred-success-banner-text"),
    credSuccessBannerClose: createFakeElement("cred-success-banner-close"),
    credNameInput: createFakeInput("cred-name-input"),
    azTenantId: createFakeInput("az-tenant-id"),
    azSubId: createFakeInput("az-sub-id"),
    awsAccountId: createFakeInput("aws-account-id"),
    awsRegion: createFakeInput("aws-region"),
    credVerifyStatus: createFakeElement("cred-verify-status"),
    credVerifyHint: createFakeElement("cred-verify-hint"),
    saveCredBtn: createFakeInput("save-cred-btn"),
    btnVerifyAzure: createFakeInput("btn-verify-azure"),
    btnVerifyAws: createFakeInput("btn-verify-aws"),
    credGhcrStatus: createFakeElement("cred-ghcr-status"),
    credGhcrCommandRow: createFakeElement("cred-ghcr-command-row"),
    credGhcrRetry: createFakeInput("cred-ghcr-retry"),
    credVerifyAction: createFakeElement("cred-verify-action"),
    envVerifyModal: createFakeElement("env-verify-modal"),
    envVerifyTitle: createFakeElement("env-verify-title")
  };
  elements.credForm.style.display = "none";
  elements.credPanelAws.style.display = "none";
  elements.credSuccessBanner.style.display = "none";
  elements.credVerifyStatus.style.display = "none";
  elements.credGhcrCommandRow.style.display = "none";
  elements.credGhcrRetry.style.display = "none";
  return elements;
}

function buildGcpElements() {
  const elements = {
    credPanelGcp: createFakeElement("cred-panel-gcp"),
    gcpProjectId: createFakeInput("gcp-project-id"),
    gcpProjectNumber: createFakeInput("gcp-project-number"),
    gcpRegion: createFakeInput("gcp-region"),
    btnVerifyGcp: createFakeInput("btn-verify-gcp")
  };
  elements.credPanelGcp.style.display = "none";
  return elements;
}

function renderPage(
  repo = "octo/app",
  awsEnabled = false,
  gcpEnabled = false,
  arrange: (browser: FakeBrowser) => void = () => {}
) {
  const browser = createFakeBrowser();
  arrange(browser);
  const elements = buildElements();
  for (const element of Object.values(elements)) browser.document.add(element);
  const gcp = buildGcpElements();
  if (gcpEnabled)
    for (const element of Object.values(gcp)) browser.document.add(element);

  const dependencies = {
    selectEnvironmentsSubtab: vi.fn(),
    openEnvironmentForm: vi.fn(),
    credentialCreated: vi.fn()
  };
  const decisions = {
    confirm: vi.fn(() => true),
    notify: vi.fn()
  };
  const confirmDialog = {
    show: vi.fn(confirm),
    close: vi.fn(),
    teardown: vi.fn()
  };
  const initialized = initializeCredentialsPane(
    browser.context,
    {
      repo,
      mutationNonce: "test-nonce",
      awsEnabled,
      gcpEnabled,
      decisions,
      confirmDialog
    },
    dependencies
  );
  if (!isCredentialsPaneController(initialized)) {
    throw new Error("Expected credentials pane controller.");
  }
  return {
    browser,
    elements,
    gcp,
    dependencies,
    decisions,
    confirmDialog,
    controller: initialized
  };
}

function addRowButtons(browser: FakeBrowser, name = "acme-azure") {
  const createEnv = createFakeElement("row-createenv");
  createEnv.setAttribute("data-name", name);
  const remove = createFakeInput("row-delete");
  remove.setAttribute("data-name", name);
  browser.document.addSelectorAll(".js-cred-createenv", [createEnv]);
  browser.document.addSelectorAll(".js-cred-delete", [remove]);
  return { createEnv, remove };
}

async function readyTable(profile: Partial<CredentialProfile> = {}) {
  const page = renderPage();
  const rows = addRowButtons(page.browser, profile.name ?? "acme-azure");
  page.browser.net.handle(`${CREDENTIAL_PROFILES_PATH}?repo=octo%2Fapp`, () =>
    jsonResponse({
      profiles: [
        {
          name: "acme-azure",
          provider: "azure",
          status: "verified",
          tenantId: "tenant-1",
          subscriptionId: "sub-1",
          ...profile
        }
      ]
    })
  );
  page.controller.loadCredentialTable();
  await flushPromises();
  return { page, rows };
}

describe("awsProfileFieldError", () => {
  it.each([
    ["123456789012", "us-west-2"],
    ["000000000000", "eu-central-1"],
    ["123456789012", "us-gov-west-1"],
    ["123456789012", "ap-southeast-2"]
  ])("accepts account %s in region %s", (accountId, region) => {
    expect(awsProfileFieldError(accountId, region)).toBe("");
  });

  it.each([
    "",
    "12345678901",
    "1234567890123",
    "12345678901a",
    " 123456789012"
  ])("rejects the account id %j", (accountId) => {
    expect(awsProfileFieldError(accountId, "us-west-2")).toBe(
      `Account ID "${accountId}" is not valid. Enter the 12-digit AWS account ID.`
    );
  });

  it.each(["", "us-west", "US-WEST-2", "us-west-22", "useast1", "us-west-2a"])(
    "rejects the region %j",
    (region) => {
      expect(awsProfileFieldError("123456789012", region)).toBe(
        `Region "${region}" is not valid. Enter an AWS region such as us-west-2.`
      );
    }
  );

  it("reports the account before the region", () => {
    expect(awsProfileFieldError("1", "x")).toContain("Account ID");
  });
});

describe("credential profile parsing and markup", () => {
  it("parses valid profiles and drops malformed or unnamed entries", () => {
    expect(
      parseCredentialProfiles({
        profiles: [
          {
            name: "acme-azure",
            provider: "azure",
            status: "pending",
            tenantId: "t",
            subscriptionId: "s",
            accountId: "a",
            region: "r",
            roleArn: "arn",
            ignored: true
          },
          { name: 7 },
          null,
          "bad",
          { provider: "aws" }
        ]
      })
    ).toEqual([
      {
        name: "acme-azure",
        provider: "azure",
        status: "pending",
        tenantId: "t",
        subscriptionId: "s",
        accountId: "a",
        region: "r",
        roleArn: "arn"
      }
    ]);
  });

  it("defaults an empty status to verified and handles a missing payload", () => {
    expect(parseCredentialProfiles({ profiles: [{ name: "acme" }] })).toEqual([
      {
        name: "acme",
        provider: "",
        status: "verified",
        tenantId: "",
        subscriptionId: "",
        accountId: "",
        region: "",
        roleArn: ""
      }
    ]);
    expect(parseCredentialProfiles(null)).toEqual([]);
    expect(parseCredentialProfiles({})).toEqual([]);
  });

  it("renders the empty state without a repository request", () => {
    expect(credentialRowsMarkup([], false)).toContain(
      "No credential profiles created yet"
    );
  });

  it("disables environment creation for AWS profiles while the AWS switch is off", () => {
    const markup = credentialRowsMarkup(
      [
        {
          name: "acme-aws",
          provider: "aws",
          status: "verified",
          tenantId: "",
          subscriptionId: "",
          accountId: "",
          region: "",
          roleArn: ""
        }
      ],
      false
    );
    expect(markup).not.toContain("js-cred-createenv");
    expect(markup).toContain(
      'disabled title="AWS environments are not yet supported">Create Env'
    );
  });

  it("renders escaped AWS rows with an environment creation action with the AWS switch on", () => {
    const hostile = '<img src=x onerror="alert(1)">';
    const markup = credentialRowsMarkup(
      [
        {
          name: hostile,
          provider: "aws",
          status: "verified",
          tenantId: "",
          subscriptionId: "",
          accountId: "",
          region: "",
          roleArn: ""
        }
      ],
      true
    );
    expect(markup).not.toContain("<img");
    expect(markup).toContain("&lt;img");
    // Profiles are create-and-delete only: an environment snapshots a
    // profile's values at creation, so editing one could never update the
    // environments already created from it.
    expect(markup).not.toContain("js-cred-edit");
    expect(markup).toContain(
      'class="rad-btn rad-btn--neutral js-cred-createenv" data-name="&lt;img'
    );
    expect(markup).not.toContain("disabled title=");
    expect(markup).toContain("js-cred-delete");
    expect(markup).toContain("AWS");
    expect(markup).toContain("<td>Verified</td>");
    expect(markup).not.toContain("rad-dot");
  });

  it("keeps environment creation enabled for Azure profiles", () => {
    const markup = credentialRowsMarkup(
      [
        {
          name: "acme-azure",
          provider: "azure",
          status: "verified",
          tenantId: "",
          subscriptionId: "",
          accountId: "",
          region: "",
          roleArn: ""
        }
      ],
      false
    );
    expect(markup).toContain("js-cred-createenv");
    expect(markup).not.toContain("disabled title=");
  });

  it("disables environment creation for unknown credential providers", () => {
    const markup = credentialRowsMarkup(
      [
        {
          name: "future-profile",
          provider: "future-cloud",
          status: "verified",
          tenantId: "",
          subscriptionId: "",
          accountId: "",
          region: "",
          roleArn: ""
        }
      ],
      false
    );
    expect(markup).not.toContain("js-cred-createenv");
    expect(markup).toContain(
      'disabled title="This credential provider is not supported"'
    );
    expect(markup).toContain("future-cloud");
  });
});

const LEGACY_IDENTITY = {
  accounts: [],
  packagesLogin: "",
  packagesHasWrite: undefined,
  packagesCredentialSource: ""
} as const;

// The identity shape grew required fields; these cases only care about a few,
// so default the rest rather than repeating them in every row.
function pkgIdentity(
  overrides: Partial<Parameters<typeof renderGitHubAccessView>[0]> = {}
): Parameters<typeof renderGitHubAccessView>[0] {
  return {
    error: "",
    actingLogin: "octocat",
    actingHasPackages: false,
    accounts: [],
    packagesLogin: "octocat",
    packagesHasWrite: false,
    packagesCredentialSource: "keyring",
    ...overrides
  };
}

describe("GitHub Packages identity parsing and rendering", () => {
  it("parses identity fields and defaults malformed booleans", () => {
    expect(
      parseGitHubPackagesIdentity({
        actingLogin: "octocat",
        actingHasPackages: true,
        packagesLogin: "publisher",
        packagesHasWrite: true,
        packagesCredentialSource: "keyring",
        accounts: [
          { login: "publisher", hasPackages: true, switchable: true },
          { login: "", hasPackages: true, switchable: true },
          "not-an-object"
        ]
      })
    ).toEqual({
      error: "",
      actingLogin: "octocat",
      actingHasPackages: true,
      accounts: [{ login: "publisher", hasPackages: true, switchable: true }],
      packagesLogin: "publisher",
      packagesHasWrite: true,
      packagesCredentialSource: "keyring"
    });
    expect(
      parseGitHubPackagesIdentity({
        actingLogin: "octocat",
        actingHasPackages: "true",
        packagesHasWrite: "true"
      })
    ).toEqual({
      error: "",
      actingLogin: "octocat",
      actingHasPackages: false,
      ...LEGACY_IDENTITY
    });
    expect(parseGitHubPackagesIdentity(null)).toEqual({
      error: "",
      actingLogin: "",
      actingHasPackages: false,
      ...LEGACY_IDENTITY
    });
  });

  it("names the publishing credential rather than the acting account", () => {
    const view = renderGitHubAccessView({
      error: "",
      actingLogin: "octocat",
      actingHasPackages: false,
      accounts: [],
      packagesLogin: "publisher",
      packagesHasWrite: true,
      packagesCredentialSource: "keyring"
    });
    expect(view.packagesVerified).toBe(true);
    expect(view.statusHtml).toContain("@publisher");
    expect(view.statusHtml).toContain("using the stored GitHub CLI credential");
  });

  it("points at a stored account that can publish instead", () => {
    const view = renderGitHubAccessView({
      error: "",
      actingLogin: "octocat",
      actingHasPackages: true,
      accounts: [
        { login: "octocat", hasPackages: false, switchable: true },
        { login: "no-switch", hasPackages: true, switchable: false },
        { login: "publisher", hasPackages: true, switchable: true }
      ],
      packagesLogin: "octocat",
      packagesHasWrite: false,
      packagesCredentialSource: "injected-token"
    });
    expect(view.statusHtml).toContain(
      "Select the stored account <strong>@publisher</strong>"
    );
    expect(view.commandVisible).toBe(false);
    expect(view.remediation).toBeNull();
  });

  it("says the session token is verified when it is the credential that publishes", () => {
    const view = renderGitHubAccessView({
      error: "",
      actingLogin: "octocat",
      actingHasPackages: false,
      accounts: [],
      packagesLogin: "octocat",
      packagesHasWrite: true,
      packagesCredentialSource: "injected-token"
    });
    expect(view.packagesVerified).toBe(true);
    expect(view.statusHtml).toContain("using the Copilot session token");
  });

  it("offers no gh command for a session token that gh cannot repair", () => {
    const view = renderGitHubAccessView({
      error: "",
      actingLogin: "octocat",
      actingHasPackages: true,
      accounts: [],
      packagesLogin: "octocat",
      packagesHasWrite: false,
      packagesCredentialSource: "injected-token"
    });
    expect(view.packagesVerified).toBe(false);
    expect(view.statusHtml).toContain("The Copilot session token for");
    expect(view.statusHtml).toContain(
      "No stored GitHub CLI account can publish packages either"
    );
    // A switch/refresh command here would be a dead end; a fresh sign-in is
    // the only thing that helps.
    expect(view.commandVisible).toBe(true);
    expect(view.remediation?.command).toBe(
      "gh auth login -h github.com -s read:packages -s write:packages"
    );
    expect(view.retryVisible).toBe(true);
  });

  it("does not let the acting account's scope stand in for a known publisher", () => {
    const view = renderGitHubAccessView({
      error: "",
      actingLogin: "octocat",
      actingHasPackages: true,
      accounts: [],
      packagesLogin: "publisher",
      packagesHasWrite: false,
      packagesCredentialSource: "keyring"
    });
    expect(view.packagesVerified).toBe(false);
    expect(view.statusHtml).toContain("The stored GitHub CLI credential for");
    // Line-separated, not `&&`: Windows PowerShell 5.1 cannot parse `&&`.
    expect(view.remediation?.command).toBe(
      "gh auth switch -h github.com -u publisher\ngh auth refresh -h github.com -s read:packages -s write:packages"
    );
  });

  it("renders the unauthenticated fallback when login is missing or errored", () => {
    const view = renderGitHubAccessView({
      error: "",
      actingLogin: "",
      actingHasPackages: false,
      ...LEGACY_IDENTITY
    });
    expect(view.packagesVerified).toBe(false);
    expect(view.statusHtml).toBeNull();
    expect(view.statusText).toContain("Could not detect a GitHub CLI account");
    expect(view.commandVisible).toBe(false);
    expect(view.retryVisible).toBe(false);

    const errored = renderGitHubAccessView({
      error: "boom",
      actingLogin: "octocat",
      actingHasPackages: true,
      ...LEGACY_IDENTITY
    });
    expect(errored.packagesVerified).toBe(false);
    expect(errored.statusHtml).toBeNull();
  });

  it("surfaces installation guidance when GitHub CLI is unavailable", () => {
    const view = renderGitHubAccessView(pkgIdentity({ actingLogin: "" }), {
      kind: "unavailable",
      shell: "posix",
      installationNote: "Install GitHub CLI system-wide."
    });

    expect(view.statusText).toBe("Install GitHub CLI system-wide.");
    expect(view.commandVisible).toBe(false);
  });

  it("renders the verified view with an escaped login", () => {
    const view = renderGitHubAccessView({
      error: "",
      actingLogin: "<b>octocat</b>",
      actingHasPackages: true,
      ...LEGACY_IDENTITY
    });
    expect(view.packagesVerified).toBe(true);
    expect(view.statusHtml).toContain("&lt;b&gt;octocat&lt;/b&gt;");
    expect(view.commandVisible).toBe(false);
    expect(view.retryVisible).toBe(false);
  });

  it("renders the retry-needed view with the switch command", () => {
    const view = renderGitHubAccessView({
      error: "",
      actingLogin: "octocat",
      actingHasPackages: false,
      ...LEGACY_IDENTITY
    });

    expect(view.packagesVerified).toBe(false);
    expect(view.commandVisible).toBe(true);
    expect(view.retryVisible).toBe(true);
    expect(view.remediation?.command).toBe(
      "gh auth switch -h github.com -u octocat\ngh auth refresh -h github.com -s read:packages -s write:packages"
    );
  });

  it("renders a bundled GitHub CLI path and installation alternative", () => {
    const view = renderGitHubAccessView(
      pkgIdentity({
        actingLogin: "octocat",
        packagesLogin: "octocat",
        packagesHasWrite: false,
        packagesCredentialSource: "keyring"
      }),
      {
        kind: "absolute",
        shell: "powershell",
        executablePath: "C:\\Copilot Tools\\gh.exe",
        installationNote: "Install GitHub CLI system-wide."
      }
    );

    expect(view.remediation?.command).toContain(
      "& 'C:\\Copilot Tools\\gh.exe' auth switch"
    );
    expect(view.remediation?.warning).toContain(
      "Install GitHub CLI system-wide."
    );
  });

  // The row's visibility and the command it hosts used to be decided
  // separately, so a login the registry rejects left an empty row on screen
  // under status text telling the user to run the command below.
  it("falls back to the no-account view when the login is not usable", () => {
    const view = renderGitHubAccessView({
      error: "",
      actingLogin: "not a valid login!",
      actingHasPackages: false,
      accounts: [],
      packagesLogin: "not a valid login!",
      packagesHasWrite: false,
      packagesCredentialSource: "keyring"
    });

    expect(view.commandVisible).toBe(false);
    expect(view.remediation).toBeNull();
    expect(view.retryVisible).toBe(false);
    expect(view.statusText).toContain("Could not detect a GitHub CLI account");
  });

  it.each([
    ["missing login", pkgIdentity({ actingLogin: "" })],
    ["identity error", pkgIdentity({ error: "boom" })],
    [
      "verified",
      pkgIdentity({ actingHasPackages: true, packagesHasWrite: true })
    ],
    ["needs scope", pkgIdentity({})],
    [
      "unusable login",
      pkgIdentity({ actingLogin: "bad login!", packagesLogin: "bad login!" })
    ]
  ])(
    "never shows the command row without a command for %s",
    (_name, identity) => {
      const view = renderGitHubAccessView(identity);

      // The row is visible exactly when there is a runnable command to host.
      // Asserting non-null is not enough: a refused build still yields a view.
      expect(view.commandVisible).toBe(view.remediation?.runnable === true);
    }
  );
});

describe("credentials pane initialization", () => {
  it("does nothing on a page missing required markup", () => {
    const browser = createFakeBrowser();
    // Only add a subset of the required elements.
    browser.document.add(createFakeElement("cred-landing"));
    browser.document.add(createFakeElement("cred-form"));
    const initialized = initializeCredentialsPane(
      browser.context,
      {
        repo: "octo/app",
        mutationNonce: "test-nonce",
        decisions: { confirm: () => true, notify: () => {} }
      },
      {
        selectEnvironmentsSubtab: () => {},
        openEnvironmentForm: () => {},
        credentialCreated: () => {}
      }
    );
    expect(isCredentialsPaneController(initialized)).toBe(false);
    expect(() => {
      if (!isCredentialsPaneController(initialized)) initialized();
    }).not.toThrow();
  });

  it("binds once and returns a no-op initializer on a second call", () => {
    const page = renderPage();
    expect(page.browser.bindings.has(CREDENTIALS_ENTRY_KEY)).toBe(true);

    const second = initializeCredentialsPane(
      page.browser.context,
      {
        repo: "octo/app",
        mutationNonce: "test-nonce",
        decisions: page.decisions
      },
      page.dependencies
    );
    expect(isCredentialsPaneController(second)).toBe(false);
    expect(() => {
      if (!isCredentialsPaneController(second)) second();
    }).not.toThrow();
  });
});

describe("credential table loading", () => {
  it("renders the local empty state without a repository request", () => {
    const page = renderPage("");
    page.controller.loadCredentialTable();
    expect(page.elements.credTableBody.innerHTML).toContain(
      "No credential profiles created yet"
    );
    expect(page.browser.net.calls).toHaveLength(0);
  });

  it.each([
    [false, 'disabled title="AWS environments are not yet supported"'],
    [true, 'js-cred-createenv" data-name="acme-aws"']
  ])(
    "renders the AWS profile's Create Env action for the AWS switch (%s)",
    async (awsEnabled, action) => {
      const page = renderPage("octo/app", awsEnabled);
      page.browser.net.handle(
        `${CREDENTIAL_PROFILES_PATH}?repo=octo%2Fapp`,
        () =>
          jsonResponse({
            profiles: [
              { name: "acme-aws", provider: "aws", status: "verified" }
            ]
          })
      );
      page.controller.loadCredentialTable();
      await flushPromises();
      expect(page.elements.credTableBody.innerHTML).toContain(action);
    }
  );

  it("loads, renders, and wires profile rows", async () => {
    const page = renderPage();
    page.browser.net.handle(`${CREDENTIAL_PROFILES_PATH}?repo=octo%2Fapp`, () =>
      jsonResponse({
        profiles: [
          { name: "acme-azure", provider: "azure", status: "verified" }
        ]
      })
    );
    page.controller.loadCredentialTable();
    expect(page.elements.credTableBody.innerHTML).toContain(
      "Loading credential profiles"
    );
    await flushPromises();
    expect(page.elements.credTableBody.innerHTML).toContain("acme-azure");
  });

  it("shows a load failure for a malformed payload response", async () => {
    const page = renderPage();
    page.browser.net.handle(`${CREDENTIAL_PROFILES_PATH}?repo=octo%2Fapp`, () =>
      textResponse("not json")
    );
    page.controller.loadCredentialTable();
    await expect(async () => flushPromises()).not.toThrow();
    await flushPromises();
    expect(page.elements.credTableBody.innerHTML).toContain(
      "Could not load credential profiles"
    );
  });

  it("shows a load failure for a non-ok response", async () => {
    const page = renderPage();
    page.browser.net.handle(`${CREDENTIAL_PROFILES_PATH}?repo=octo%2Fapp`, () =>
      jsonResponse({ error: "server exploded" }, false, 500)
    );
    page.controller.loadCredentialTable();
    await flushPromises();
    expect(page.elements.credTableBody.innerHTML).toContain("server exploded");
  });

  it("escapes a server-provided profile error before displaying it", async () => {
    const page = renderPage();
    page.browser.net.handle(`${CREDENTIAL_PROFILES_PATH}?repo=octo%2Fapp`, () =>
      jsonResponse({ error: "<script>alert(1)</script>" }, false, 500)
    );

    page.controller.loadCredentialTable();
    await flushPromises();

    expect(page.elements.credTableBody.innerHTML).toContain(
      "&lt;script&gt;alert(1)&lt;/script&gt;"
    );
    expect(page.elements.credTableBody.innerHTML).not.toContain("<script>");
  });

  it("shows a load failure on a network error", async () => {
    const page = renderPage();
    page.browser.net.handle(`${CREDENTIAL_PROFILES_PATH}?repo=octo%2Fapp`, () =>
      Promise.reject(new Error("offline"))
    );
    page.controller.loadCredentialTable();
    await flushPromises();
    expect(page.elements.credTableBody.innerHTML).toContain(
      "Could not load credential profiles"
    );
  });

  it("ignores a stale table response", async () => {
    const page = renderPage();
    page.browser.net.supportsAbort = false;
    const first = createDeferred<HttpResponse>();
    const second = createDeferred<HttpResponse>();
    const queue = [first, second];
    page.browser.net.handle(
      `${CREDENTIAL_PROFILES_PATH}?repo=octo%2Fapp`,
      () => queue.shift()?.promise ?? Promise.reject(new Error("extra request"))
    );

    page.controller.loadCredentialTable();
    page.controller.loadCredentialTable();
    second.resolve(jsonResponse({ profiles: [{ name: "current" }] }));
    await flushPromises();
    first.resolve(jsonResponse({ profiles: [{ name: "stale" }] }));
    await flushPromises();

    expect(page.elements.credTableBody.innerHTML).toContain("current");
    expect(page.elements.credTableBody.innerHTML).not.toContain("stale");
  });

  it("aborts the previous in-flight request when reloading", async () => {
    const page = renderPage();
    page.browser.net.handle(
      `${CREDENTIAL_PROFILES_PATH}?repo=octo%2Fapp`,
      () => new Promise<HttpResponse>(() => {})
    );
    page.controller.loadCredentialTable();
    const abortedAfterFirstLoad = page.browser.net.aborted;
    page.controller.loadCredentialTable();
    expect(page.browser.net.aborted).toBe(abortedAfterFirstLoad + 1);
  });
});

describe("row actions", () => {
  it("asks the environments pane to open a create-environment form", async () => {
    const { page, rows } = await readyTable();
    rows.createEnv.dispatch("click");
    expect(page.dependencies.selectEnvironmentsSubtab).toHaveBeenCalledOnce();
    expect(page.dependencies.openEnvironmentForm).toHaveBeenCalledWith({
      name: "",
      profile: "acme-azure"
    });
  });

  it("opens a blank form when a create-environment row is missing its profile name", async () => {
    const { page, rows } = await readyTable();
    rows.createEnv.removeAttribute("data-name");
    rows.createEnv.dispatch("click");
    expect(page.dependencies.selectEnvironmentsSubtab).toHaveBeenCalledOnce();
    expect(page.dependencies.openEnvironmentForm).toHaveBeenCalledWith({
      name: "",
      profile: ""
    });
  });

  it("opens an empty form when creating a new profile", async () => {
    const page = renderPage();
    page.browser.net.handle(`${GITHUB_IDENTITY_PATH}?fresh=1`, () =>
      jsonResponse({ actingLogin: "octocat", actingHasPackages: true })
    );
    page.elements.newCredBtn.dispatch("click");
    expect(page.elements.credNameInput.value).toBe("");
    expect(page.elements.credProviderSelect.value).toBe("azure");
    expect(page.elements.credPanelAzure.style.display).toBe("");
    await flushPromises();
  });

  it("does nothing when the row carries no profile name", async () => {
    const { page, rows } = await readyTable();
    rows.remove.removeAttribute("data-name");
    rows.remove.dispatch("click");
    await flushPromises();
    expect(page.confirmDialog.show).not.toHaveBeenCalled();
    expect(page.browser.net.calls).toHaveLength(1);
  });

  it("lists the environments created from the profile before confirming", async () => {
    const { page, rows } = await readyTable();
    page.confirmDialog.show.mockImplementation(() => {});
    page.browser.net.handle(USAGE_LOOKUP_URL, () =>
      jsonResponse({
        environments: [
          { name: "dev", credentialProfile: "acme-azure" },
          { name: "prod", credentialProfile: "other" },
          { name: "", credentialProfile: "acme-azure" },
          "malformed"
        ]
      })
    );
    rows.remove.dispatch("click");
    // Usage is looked up first so the dialog can name what stays behind.
    expect(rows.remove.disabled).toBe(true);
    expect(rows.remove.textContent).toBe("Checking usage…");
    await flushPromises();
    expect(page.confirmDialog.show).toHaveBeenCalledOnce();
    const shown = page.confirmDialog.show.mock.calls[0][0];
    expect(shown.title).toBe("Delete credential profile?");
    expect(shown.confirmLabel).toBe("Delete profile");
    expect(shown.usage).toEqual(["dev"]);
    expect(shown.usageLabel).toContain("stored its own copy");
    expect(shown.message).not.toContain("Could not check");
    // Dismissing the dialog leaves the profile and the row untouched.
    expect(rows.remove.disabled).toBe(false);
    expect(rows.remove.textContent).toBe("Delete Profile");
    expect(
      page.browser.net.calls.some((call) =>
        call.url.startsWith(CREDENTIAL_DELETE_PATH)
      )
    ).toBe(false);
  });

  it("does not confirm a deletion that resolves after teardown", async () => {
    const { page, rows } = await readyTable();
    const deferred = createDeferred<HttpResponse>();
    page.browser.net.handle(USAGE_LOOKUP_URL, () => deferred.promise);

    rows.remove.dispatch("click");
    page.controller.teardown();
    deferred.resolve(jsonResponse({ environments: [] }));
    await flushPromises();

    expect(page.confirmDialog.show).not.toHaveBeenCalled();
    expect(rows.remove.textContent).toBe("Checking usage…");
  });

  it("warns in the dialog when the usage lookup fails", async () => {
    const { page, rows } = await readyTable();
    page.confirmDialog.show.mockImplementation(() => {});
    page.browser.net.handle(USAGE_LOOKUP_URL, () =>
      Promise.reject(new Error("offline"))
    );
    rows.remove.dispatch("click");
    await flushPromises();
    const shown = page.confirmDialog.show.mock.calls[0][0];
    expect(shown.usage).toEqual([]);
    expect(shown.message).toContain(
      "Could not check which environments use this profile."
    );
  });

  it("warns in the dialog when the usage lookup reports an error payload", async () => {
    const { page, rows } = await readyTable();
    page.confirmDialog.show.mockImplementation(() => {});
    // The handler reports its own failures as HTTP 200 with an `error` field,
    // so an empty environment list here means "unknown", not "unused".
    page.browser.net.handle(USAGE_LOOKUP_URL, () =>
      jsonResponse({ error: "repo lookup failed", environments: [] })
    );
    rows.remove.dispatch("click");
    await flushPromises();
    const shown = page.confirmDialog.show.mock.calls[0][0];
    expect(shown.usage).toEqual([]);
    expect(shown.message).toContain(
      "Could not check which environments use this profile."
    );
    expect(shown.message).toContain("repo lookup failed");
  });

  it("warns in the dialog when the usage lookup returns a non-OK status", async () => {
    const { page, rows } = await readyTable();
    page.confirmDialog.show.mockImplementation(() => {});
    page.browser.net.handle(USAGE_LOOKUP_URL, () =>
      jsonResponse({ environments: [] }, false, 500)
    );
    rows.remove.dispatch("click");
    await flushPromises();
    const shown = page.confirmDialog.show.mock.calls[0][0];
    expect(shown.usage).toEqual([]);
    expect(shown.message).toContain(
      "Could not check which environments use this profile."
    );
  });

  it("deletes a profile and refreshes the table on success", async () => {
    const { page, rows } = await readyTable();
    page.browser.net.handle(CREDENTIAL_DELETE_PATH, () =>
      jsonResponse({ success: true })
    );
    rows.remove.dispatch("click");
    expect(rows.remove.disabled).toBe(true);
    await flushPromises();
    expect(page.browser.net.calls).toHaveLength(4);
    expect(
      page.browser.net.calls.some(
        (call) => call.url === `${CREDENTIAL_PROFILES_PATH}?repo=octo%2Fapp`
      )
    ).toBe(true);
  });

  it("fails closed and restores the row on an error payload", async () => {
    const { page, rows } = await readyTable();
    page.browser.net.handle(CREDENTIAL_DELETE_PATH, () =>
      jsonResponse({ error: "profile in use" })
    );
    rows.remove.dispatch("click");
    await flushPromises();
    expect(rows.remove.disabled).toBe(false);
    expect(rows.remove.textContent).toBe("Delete Profile");
    expect(page.decisions.notify).toHaveBeenCalledWith("profile in use");
    expect(page.browser.net.calls).toHaveLength(3);
  });

  it("fails closed and restores the row on a non-ok response with no error field", async () => {
    const { page, rows } = await readyTable();
    page.browser.net.handle(CREDENTIAL_DELETE_PATH, () =>
      jsonResponse({}, false, 500)
    );
    rows.remove.dispatch("click");
    await flushPromises();
    expect(rows.remove.disabled).toBe(false);
    expect(page.decisions.notify).toHaveBeenCalledWith(
      "Could not delete the credential profile."
    );
    expect(page.browser.net.calls).toHaveLength(3);
  });

  it("fails closed and restores the row on a network error", async () => {
    const { page, rows } = await readyTable();
    page.browser.net.handle(CREDENTIAL_DELETE_PATH, () =>
      Promise.reject(new Error("offline"))
    );
    rows.remove.dispatch("click");
    await flushPromises();
    expect(rows.remove.disabled).toBe(false);
    expect(page.decisions.notify).toHaveBeenCalledWith(
      "Could not delete the credential profile. Please try again."
    );
    expect(page.browser.net.calls).toHaveLength(3);
  });

  it("ignores a late delete response after teardown", async () => {
    const { page, rows } = await readyTable();
    const pending = createDeferred<HttpResponse>();
    page.browser.net.handle(CREDENTIAL_DELETE_PATH, () => pending.promise);
    rows.remove.dispatch("click");
    await flushPromises();
    page.controller.teardown();
    pending.resolve(jsonResponse({ success: true }));
    await flushPromises();
    expect(page.decisions.notify).not.toHaveBeenCalled();
    expect(page.browser.net.calls).toHaveLength(3);
  });

  it("ignores a late delete network failure after teardown", async () => {
    const { page, rows } = await readyTable();
    const pending = createDeferred<HttpResponse>();
    page.browser.net.handle(CREDENTIAL_DELETE_PATH, () => pending.promise);
    rows.remove.dispatch("click");
    await flushPromises();
    page.controller.teardown();
    pending.reject(new Error("late network failure"));
    await expect(flushPromises()).resolves.not.toThrow();
    expect(page.decisions.notify).not.toHaveBeenCalled();
  });
});

describe("provider switching", () => {
  it("toggles panels and resets verification state", async () => {
    const page = renderPage();
    page.browser.net.handle(`${GITHUB_IDENTITY_PATH}?fresh=1`, () =>
      jsonResponse({ actingLogin: "octocat", actingHasPackages: true })
    );
    page.elements.newCredBtn.dispatch("click");
    await flushPromises();
    page.browser.net.handle(VERIFY_AZURE_PATH, () =>
      jsonResponse({ user: "me", tenantId: "t", subscriptionId: "s" })
    );
    page.elements.credNameInput.value = "acme";
    page.elements.azTenantId.value = "t";
    page.elements.azSubId.value = "s";
    page.elements.btnVerifyAzure.dispatch("click");
    await flushPromises();
    expect(page.elements.saveCredBtn.disabled).toBe(false);

    page.elements.credProviderSelect.value = "aws";
    page.elements.credProviderSelect.dispatch("change");
    expect(page.elements.credPanelAws.style.display).toBe("");
    expect(page.elements.credPanelAzure.style.display).toBe("none");
    expect(page.elements.credVerifyStatus.style.display).toBe("none");
    expect(page.elements.credVerifyHint.style.display).toBe("");
    expect(page.elements.saveCredBtn.disabled).toBe(true);
  });
});

describe("GitHub Packages identity check", () => {
  it("shows the checking state, then a verified result", async () => {
    const page = renderPage();
    const deferred = createDeferred<HttpResponse>();
    page.browser.net.handle(
      `${GITHUB_IDENTITY_PATH}?fresh=1`,
      () => deferred.promise
    );
    page.elements.newCredBtn.dispatch("click");
    expect(page.elements.credGhcrStatus.textContent).toBe(
      "Checking GitHub Packages access…"
    );
    expect(page.elements.credGhcrRetry.disabled).toBe(true);
    expect(page.elements.credGhcrRetry.textContent).toBe("Checking…");

    deferred.resolve(
      jsonResponse({ actingLogin: "octocat", actingHasPackages: true })
    );
    await flushPromises();
    expect(page.elements.credGhcrStatus.innerHTML).toContain("octocat");
    expect(page.elements.credGhcrRetry.disabled).toBe(false);
    expect(page.elements.credGhcrRetry.textContent).toBe(
      "I\u2019ve updated permissions — retry"
    );
  });

  it("shows the retry command when packages access is missing", async () => {
    const page = renderPage();
    page.browser.net.handle(`${GITHUB_IDENTITY_PATH}?fresh=1`, () =>
      jsonResponse({ actingLogin: "octocat", actingHasPackages: false })
    );
    page.elements.newCredBtn.dispatch("click");
    await flushPromises();
    expect(page.elements.credGhcrCommandRow.style.display).toBe("block");
    expect(page.elements.credGhcrRetry.style.display).toBe("");
    expect(fakeText(page.elements.credGhcrCommandRow)).toContain(
      "gh auth switch -h github.com -u octocat"
    );
    expect(fakeText(page.elements.credGhcrCommandRow)).toContain(
      "Run with Copilot"
    );
  });

  it("shows the generic failure state without leaking the raw error on a network failure", async () => {
    const page = renderPage();
    page.browser.net.handle(`${GITHUB_IDENTITY_PATH}?fresh=1`, () =>
      Promise.reject(new Error("secret internal detail"))
    );
    page.elements.newCredBtn.dispatch("click");
    await flushPromises();
    expect(page.elements.credGhcrStatus.textContent).toContain(
      "Could not detect a GitHub CLI account"
    );
    expect(page.elements.credGhcrStatus.textContent).not.toContain(
      "secret internal detail"
    );
  });

  it("ignores a concurrent retry while a check is already in flight", async () => {
    const page = renderPage();
    const deferred = createDeferred<HttpResponse>();
    page.browser.net.handle(
      `${GITHUB_IDENTITY_PATH}?fresh=1`,
      () => deferred.promise
    );
    page.elements.newCredBtn.dispatch("click");
    page.elements.credGhcrRetry.dispatch("click");
    expect(
      page.browser.net.calls.filter((call) =>
        call.url.startsWith(GITHUB_IDENTITY_PATH)
      )
    ).toHaveLength(1);
    deferred.resolve(
      jsonResponse({ actingLogin: "octocat", actingHasPackages: true })
    );
    await flushPromises();
  });

  it("retries with a fresh check", async () => {
    const page = renderPage();
    page.browser.net.handle(`${GITHUB_IDENTITY_PATH}?fresh=1`, () =>
      jsonResponse({ actingLogin: "octocat", actingHasPackages: false })
    );
    page.elements.newCredBtn.dispatch("click");
    await flushPromises();
    page.elements.credGhcrRetry.dispatch("click");
    await flushPromises();
    const calls = page.browser.net.calls.filter((call) =>
      call.url.startsWith(GITHUB_IDENTITY_PATH)
    );
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe(`${GITHUB_IDENTITY_PATH}?fresh=1`);
  });

  it("ignores a late identity check response that resolves after teardown", async () => {
    const page = renderPage();
    const deferred = createDeferred<HttpResponse>();
    page.browser.net.handle(
      `${GITHUB_IDENTITY_PATH}?fresh=1`,
      () => deferred.promise
    );
    page.elements.newCredBtn.dispatch("click");
    page.controller.teardown();
    deferred.resolve(
      jsonResponse({ actingLogin: "octocat", actingHasPackages: true })
    );
    await expect(flushPromises()).resolves.not.toThrow();
    expect(page.elements.credGhcrStatus.innerHTML).toBe("");
  });
});

describe("payloadRemediation", () => {
  it("rebuilds a view from an id and its parameters", () => {
    const view = payloadRemediation({
      remediation: { id: "aws-cli-login", params: {} }
    });

    expect(view?.id).toBe("aws-cli-login");
    expect(view?.command).toContain("aws sso login");
  });

  it("ignores a payload that is not a record", () => {
    expect(payloadRemediation("nope")).toBeNull();
  });

  it("ignores a payload without a remediation record", () => {
    expect(payloadRemediation({ remediation: "aws-cli-login" })).toBeNull();
  });

  it("ignores a remediation that cannot be resolved", () => {
    expect(
      payloadRemediation({ remediation: { id: "made-up", params: {} } })
    ).toBeNull();
  });
});

describe("verify remediation callouts", () => {
  it("offers to run the command a failed Azure verification suggests", async () => {
    const page = renderPage();
    page.browser.net.handle(`${GITHUB_IDENTITY_PATH}?fresh=1`, () =>
      jsonResponse({ actingLogin: "octocat", actingHasPackages: true })
    );
    page.elements.newCredBtn.dispatch("click");
    await flushPromises();
    page.elements.credNameInput.value = "acme";
    page.elements.azTenantId.value = "tenant-in-form";
    page.elements.azSubId.value = "sub-in-form";
    page.browser.net.handle(VERIFY_AZURE_PATH, () =>
      jsonResponse({
        error: "Azure subscription is not selected.",
        code: "az-subscription",
        remediation: {
          id: "azure-subscription-set",
          params: { subscriptionId: "11111111-2222-3333-4444-555555555555" }
        }
      })
    );

    page.elements.btnVerifyAzure.dispatch("click");
    await flushPromises();

    expect(fakeText(page.elements.credVerifyAction)).toContain(
      "az account set --subscription 11111111-2222-3333-4444-555555555555"
    );
  });

  it("offers to run the command a failed AWS verification suggests", async () => {
    const page = renderPage();
    page.browser.net.handle(`${GITHUB_IDENTITY_PATH}?fresh=1`, () =>
      jsonResponse({ actingLogin: "octocat", actingHasPackages: true })
    );
    page.elements.newCredBtn.dispatch("click");
    await flushPromises();
    page.elements.credProviderSelect.value = "aws";
    page.elements.credProviderSelect.dispatch("change");
    page.elements.credNameInput.value = "acme";
    page.elements.awsAccountId.value = "123456789012";
    page.elements.awsRegion.value = "us-west-2";
    page.browser.net.handle(VERIFY_AWS_PATH, () =>
      jsonResponse({
        error: "No active AWS session.",
        remediation: { id: "aws-cli-login", params: {} }
      })
    );

    page.elements.btnVerifyAws.dispatch("click");
    await flushPromises();

    expect(fakeText(page.elements.credVerifyAction)).toContain("aws sso login");
  });

  it("clears mounted callouts on teardown", async () => {
    const page = renderPage();
    page.browser.net.handle(`${GITHUB_IDENTITY_PATH}?fresh=1`, () =>
      jsonResponse({ actingLogin: "octocat", actingHasPackages: false })
    );
    page.elements.newCredBtn.dispatch("click");
    await flushPromises();
    expect(page.elements.credGhcrCommandRow.children).toHaveLength(1);

    page.controller.teardown();

    expect(page.elements.credGhcrCommandRow.children).toHaveLength(0);
  });

  it("clears a previous callout when verification is reset", async () => {
    const page = renderPage();
    page.browser.net.handle(`${GITHUB_IDENTITY_PATH}?fresh=1`, () =>
      jsonResponse({ actingLogin: "octocat", actingHasPackages: true })
    );
    page.elements.newCredBtn.dispatch("click");
    await flushPromises();
    page.elements.credProviderSelect.value = "aws";
    page.elements.credProviderSelect.dispatch("change");
    page.elements.credNameInput.value = "acme";
    page.elements.awsAccountId.value = "123456789012";
    page.elements.awsRegion.value = "us-west-2";
    page.browser.net.handle(VERIFY_AWS_PATH, () =>
      jsonResponse({
        error: "No active AWS session.",
        remediation: { id: "aws-cli-login", params: {} }
      })
    );
    page.elements.btnVerifyAws.dispatch("click");
    await flushPromises();

    page.elements.credProviderSelect.value = "azure";
    page.elements.credProviderSelect.dispatch("change");

    expect(page.elements.credVerifyAction.children).toHaveLength(0);
  });
});

describe("Azure verification", () => {
  async function openForm(page: ReturnType<typeof renderPage>) {
    page.browser.net.handle(`${GITHUB_IDENTITY_PATH}?fresh=1`, () =>
      jsonResponse({ actingLogin: "octocat", actingHasPackages: true })
    );
    page.elements.newCredBtn.dispatch("click");
    await flushPromises();
  }

  it("requires a profile name before verifying", async () => {
    const page = renderPage();
    await openForm(page);
    page.elements.btnVerifyAzure.dispatch("click");
    expect(page.elements.credVerifyStatus.innerHTML).toContain(
      "Please enter a Profile Name"
    );
    expect(
      page.browser.net.calls.some((call) => call.url === VERIFY_AZURE_PATH)
    ).toBe(false);
  });

  it("requires tenant and subscription ids before verifying", async () => {
    const page = renderPage();
    await openForm(page);
    page.elements.credNameInput.value = "acme";
    page.elements.btnVerifyAzure.dispatch("click");
    expect(page.elements.credVerifyStatus.innerHTML).toContain(
      "Tenant ID and a Subscription ID"
    );
  });

  it.each([
    [
      "az-login-required",
      { id: "azure-cli-login", params: {} },
      "Sign in to Azure CLI",
      "az login --use-device-code"
    ],
    [
      "az-cli-missing",
      { id: "azure-cli-install", params: {} },
      "Install Azure CLI and sign in",
      "az login --use-device-code"
    ]
  ])(
    "renders %s through the shared remediation callout",
    async (code, remediation, title, command) => {
      const page = renderPage();
      await openForm(page);
      page.elements.credNameInput.value = "acme";
      page.elements.azTenantId.value = "t";
      page.elements.azSubId.value = "s";
      page.browser.net.handle(VERIFY_AZURE_PATH, () =>
        jsonResponse({
          error: "Azure authentication needs attention.",
          code,
          remediation
        })
      );

      page.elements.btnVerifyAzure.dispatch("click");
      await flushPromises();

      const action = fakeText(page.elements.credVerifyAction);
      expect(action).toContain(title);
      expect(action).toContain(command);
      expect(action).toContain("Run with Copilot");
    }
  );

  it("verifies successfully, fills in server-confirmed ids, and enables save", async () => {
    const page = renderPage();
    await openForm(page);
    page.elements.credNameInput.value = "acme";
    page.elements.azTenantId.value = "tenant-in-form";
    page.elements.azSubId.value = "sub-in-form";
    page.browser.net.handle(VERIFY_AZURE_PATH, (init) => {
      expect(JSON.parse(String(init?.body))).toEqual({
        tenantId: "tenant-in-form",
        subscriptionId: "sub-in-form"
      });
      return jsonResponse({
        user: "me@example.com",
        tenantId: "server-tenant",
        subscriptionId: "server-sub",
        subscriptionName: "My Subscription"
      });
    });
    page.elements.btnVerifyAzure.dispatch("click");
    expect(page.elements.btnVerifyAzure.disabled).toBe(true);
    expect(page.elements.envVerifyModal.style.display).toBe("flex");
    await flushPromises();
    expect(page.elements.envVerifyModal.style.display).toBe("none");
    expect(page.elements.btnVerifyAzure.disabled).toBe(false);
    expect(page.elements.azTenantId.value).toBe("server-tenant");
    expect(page.elements.azSubId.value).toBe("server-sub");
    expect(page.elements.credVerifyStatus.innerHTML).toContain(
      "me@example.com"
    );
    expect(page.elements.saveCredBtn.disabled).toBe(false);
  });

  it("shows a generic error for an unrecognized error code", async () => {
    const page = renderPage();
    await openForm(page);
    page.elements.credNameInput.value = "acme";
    page.elements.azTenantId.value = "t";
    page.elements.azSubId.value = "s";
    page.browser.net.handle(VERIFY_AZURE_PATH, () =>
      jsonResponse({ error: "subscription not found" })
    );
    page.elements.btnVerifyAzure.dispatch("click");
    await flushPromises();
    expect(page.elements.credVerifyStatus.innerHTML).toContain(
      "subscription not found"
    );
    expect(page.elements.credVerifyAction.children).toHaveLength(0);
  });

  it("shows a generic error without the raw exception on a network failure", async () => {
    const page = renderPage();
    await openForm(page);
    page.elements.credNameInput.value = "acme";
    page.elements.azTenantId.value = "t";
    page.elements.azSubId.value = "s";
    page.browser.net.handle(VERIFY_AZURE_PATH, () =>
      Promise.reject(new Error("raw secret"))
    );
    page.elements.btnVerifyAzure.dispatch("click");
    await flushPromises();
    expect(page.elements.envVerifyModal.style.display).toBe("none");
    expect(page.elements.btnVerifyAzure.disabled).toBe(false);
    expect(page.elements.credVerifyStatus.innerHTML).toContain(
      "Could not verify credentials"
    );
    expect(page.elements.credVerifyStatus.innerHTML).not.toContain(
      "raw secret"
    );
  });

  it("ignores a stale verify response after switching provider", async () => {
    const page = renderPage();
    await openForm(page);
    page.elements.credNameInput.value = "acme";
    page.elements.azTenantId.value = "t";
    page.elements.azSubId.value = "s";
    const deferred = createDeferred<HttpResponse>();
    page.browser.net.handle(VERIFY_AZURE_PATH, () => deferred.promise);
    page.elements.btnVerifyAzure.dispatch("click");

    page.elements.credProviderSelect.value = "aws";
    page.elements.credProviderSelect.dispatch("change");
    const statusBefore = page.elements.credVerifyStatus.innerHTML;
    const modalBefore = page.elements.envVerifyModal.style.display;

    deferred.resolve(
      jsonResponse({
        user: "stale@example.com",
        tenantId: "t",
        subscriptionId: "s"
      })
    );
    await flushPromises();
    expect(page.elements.credVerifyStatus.innerHTML).toBe(statusBefore);
    expect(page.elements.envVerifyModal.style.display).toBe(modalBefore);
    expect(page.elements.saveCredBtn.disabled).toBe(true);
  });

  it("keeps the form's ids and shows a login-less verified state when the server omits them", async () => {
    const page = renderPage();
    await openForm(page);
    page.elements.credNameInput.value = "acme";
    page.elements.azTenantId.value = "t";
    page.elements.azSubId.value = "s";
    page.browser.net.handle(VERIFY_AZURE_PATH, () => jsonResponse({}));
    page.elements.btnVerifyAzure.dispatch("click");
    await flushPromises();
    expect(page.elements.azTenantId.value).toBe("t");
    expect(page.elements.azSubId.value).toBe("s");
    expect(page.elements.credVerifyStatus.innerHTML).toContain(
      "Credentials verified"
    );
    expect(page.elements.credVerifyStatus.innerHTML).not.toContain(
      "Logged in as"
    );
  });

  it("ignores a verify network failure that resolves after teardown", async () => {
    const page = renderPage();
    await openForm(page);
    page.elements.credNameInput.value = "acme";
    page.elements.azTenantId.value = "t";
    page.elements.azSubId.value = "s";
    const deferred = createDeferred<HttpResponse>();
    page.browser.net.handle(VERIFY_AZURE_PATH, () => deferred.promise);
    page.elements.btnVerifyAzure.dispatch("click");
    const statusBefore = page.elements.credVerifyStatus.innerHTML;

    page.controller.teardown();
    deferred.reject(new Error("late network failure"));
    await expect(flushPromises()).resolves.not.toThrow();
    expect(page.elements.credVerifyStatus.innerHTML).toBe(statusBefore);
  });
});

describe("AWS verification", () => {
  function fillValidAwsFields(page: ReturnType<typeof renderPage>) {
    page.elements.awsAccountId.value = "111122223333";
    page.elements.awsRegion.value = "us-west-2";
  }

  async function openAwsForm(page: ReturnType<typeof renderPage>) {
    page.browser.net.handle(`${GITHUB_IDENTITY_PATH}?fresh=1`, () =>
      jsonResponse({ actingLogin: "octocat", actingHasPackages: true })
    );
    page.elements.newCredBtn.dispatch("click");
    await flushPromises();
    page.elements.credProviderSelect.value = "aws";
    page.elements.credProviderSelect.dispatch("change");
  }

  it("requires a profile name before verifying", async () => {
    const page = renderPage();
    await openAwsForm(page);
    page.elements.btnVerifyAws.dispatch("click");
    expect(page.elements.credVerifyStatus.innerHTML).toContain(
      "Please enter a Profile Name"
    );
  });

  it("verifies successfully using the account id or arn as the user", async () => {
    const page = renderPage();
    await openAwsForm(page);
    page.elements.credNameInput.value = "acme-aws";
    page.elements.awsAccountId.value = "111122223333";
    page.elements.awsRegion.value = "us-west-2";
    page.browser.net.handle(VERIFY_AWS_PATH, (init) => {
      expect(JSON.parse(String(init?.body))).toEqual({
        accountId: "111122223333",
        region: "us-west-2"
      });
      return jsonResponse({
        success: true,
        arn: "arn:aws:iam::111122223333:user/me",
        accountId: "111122223333"
      });
    });
    page.elements.btnVerifyAws.dispatch("click");
    await flushPromises();
    expect(page.elements.credVerifyStatus.innerHTML).toContain(
      "arn:aws:iam::111122223333:user/me"
    );
    expect(page.elements.saveCredBtn.disabled).toBe(false);
  });

  it.each([
    [
      "an 11-digit account id",
      "11112222333",
      "us-west-2",
      'Account ID "11112222333" is not valid. Enter the 12-digit AWS account ID.'
    ],
    [
      "a blank region",
      "111122223333",
      "",
      'Region "" is not valid. Enter an AWS region such as us-west-2.'
    ]
  ])(
    "rejects %s at the field without calling the server",
    async (_label, accountId, region, message) => {
      const page = renderPage();
      await openAwsForm(page);
      page.elements.credNameInput.value = "acme-aws";
      page.elements.awsAccountId.value = accountId;
      page.elements.awsRegion.value = region;

      page.elements.btnVerifyAws.dispatch("click");
      await flushPromises();

      expect(page.elements.credVerifyStatus.innerHTML).toContain(
        message.replace(/"/g, "&quot;")
      );
      expect(
        page.browser.net.calls.some((call) => call.url === VERIFY_AWS_PATH)
      ).toBe(false);
      expect(page.elements.envVerifyModal.style.display).not.toBe("flex");
      expect(page.elements.saveCredBtn.disabled).toBe(true);
    }
  );

  it("shows the server error message on failure", async () => {
    const page = renderPage();
    await openAwsForm(page);
    page.elements.credNameInput.value = "acme-aws";
    fillValidAwsFields(page);
    page.browser.net.handle(VERIFY_AWS_PATH, () =>
      jsonResponse({ error: "not authorized" })
    );
    page.elements.btnVerifyAws.dispatch("click");
    await flushPromises();
    expect(page.elements.credVerifyStatus.innerHTML).toContain(
      "not authorized"
    );
  });

  it("shows a generic error without the raw exception on a network failure", async () => {
    const page = renderPage();
    await openAwsForm(page);
    page.elements.credNameInput.value = "acme-aws";
    fillValidAwsFields(page);
    page.browser.net.handle(VERIFY_AWS_PATH, () =>
      Promise.reject(new Error("raw secret"))
    );
    page.elements.btnVerifyAws.dispatch("click");
    await flushPromises();
    expect(page.elements.envVerifyModal.style.display).toBe("none");
    expect(page.elements.credVerifyStatus.innerHTML).toContain(
      "Could not verify credentials"
    );
    expect(page.elements.credVerifyStatus.innerHTML).not.toContain(
      "raw secret"
    );
  });

  it("rejects a response that does not confirm the requested account", async () => {
    const page = renderPage();
    await openAwsForm(page);
    page.elements.credNameInput.value = "acme-aws";
    fillValidAwsFields(page);
    page.browser.net.handle(VERIFY_AWS_PATH, () =>
      jsonResponse({ user: "iam-user" })
    );
    page.elements.btnVerifyAws.dispatch("click");
    await flushPromises();
    expect(page.elements.awsAccountId.value).toBe("111122223333");
    expect(page.elements.credVerifyStatus.innerHTML).toContain(
      "did not confirm this account"
    );
    expect(page.elements.saveCredBtn.disabled).toBe(true);
    page.elements.saveCredBtn.dispatch("click");
    await flushPromises();
    expect(
      page.browser.net.calls.some((call) => call.url === CREDENTIAL_SAVE_PATH)
    ).toBe(false);
  });

  it("saves only verified AWS profile metadata", async () => {
    const page = renderPage();
    await openAwsForm(page);
    page.elements.credNameInput.value = "acme-aws";
    fillValidAwsFields(page);
    page.browser.net.handle(VERIFY_AWS_PATH, () =>
      jsonResponse({
        success: true,
        accountId: "111122223333",
        user: "iam-user"
      })
    );
    page.elements.btnVerifyAws.dispatch("click");
    await flushPromises();
    page.browser.net.handle(`${CREDENTIAL_PROFILES_PATH}?repo=octo%2Fapp`, () =>
      jsonResponse({ profiles: [] })
    );
    page.browser.net.handle(CREDENTIAL_SAVE_PATH, (init) => {
      expect(JSON.parse(String(init?.body))).toEqual({
        repo: "octo/app",
        name: "acme-aws",
        provider: "aws",
        user: "iam-user",
        accountId: "111122223333",
        region: "us-west-2"
      });
      return jsonResponse({});
    });
    page.elements.saveCredBtn.dispatch("click");
    await flushPromises();
    expect(page.elements.credSuccessBanner.style.display).toBe("flex");
  });

  it.each(["success", "server-error", "network-error"])(
    "locks AWS fields during a deferred save and reports %s",
    async (outcome) => {
      const page = renderPage();
      await openAwsForm(page);
      page.elements.credNameInput.value = "acme-aws";
      fillValidAwsFields(page);
      page.browser.net.handle(VERIFY_AWS_PATH, () =>
        jsonResponse({ success: true, accountId: "111122223333" })
      );
      page.elements.btnVerifyAws.dispatch("click");
      await flushPromises();
      const pending = createDeferred<HttpResponse>();
      page.browser.net.handle(CREDENTIAL_SAVE_PATH, () => pending.promise);
      page.browser.net.handle(
        `${CREDENTIAL_PROFILES_PATH}?repo=octo%2Fapp`,
        () => jsonResponse({ profiles: [] })
      );

      page.elements.saveCredBtn.dispatch("click");
      for (const field of [
        "awsAccountId",
        "awsRegion",
        "credProviderSelect",
        "credNameInput"
      ] as const) {
        expect(page.elements[field].disabled).toBe(true);
      }
      page.elements.credGhcrRetry.dispatch("click");
      await flushPromises();
      expect(page.elements.saveCredBtn.disabled).toBe(true);

      if (outcome === "network-error")
        pending.reject(new Error("connection lost"));
      else
        pending.resolve(
          jsonResponse(
            outcome === "server-error" ? { error: "account changed" } : {}
          )
        );
      await flushPromises();

      expect(page.elements.saveCredBtn.textContent).toBe(
        "Save Credential Profile"
      );
      expect(page.elements.awsAccountId.disabled).toBe(false);
      expect(page.elements.awsRegion.disabled).toBe(false);
      if (outcome === "success") {
        expect(page.elements.credSuccessBanner.style.display).toBe("flex");
      } else {
        expect(page.decisions.notify).toHaveBeenCalledWith(
          outcome === "server-error" ?
            "Could not save profile: account changed"
          : "Could not save the credential profile. Please try again."
        );
        expect(page.elements.saveCredBtn.disabled).toBe(false);
      }
    }
  );

  it.each(["awsAccountId", "awsRegion"] as const)(
    "invalidates verified credentials when %s changes",
    async (field) => {
      const page = renderPage();
      await openAwsForm(page);
      page.elements.credNameInput.value = "acme-aws";
      fillValidAwsFields(page);
      page.browser.net.handle(VERIFY_AWS_PATH, () =>
        jsonResponse({ success: true, accountId: "111122223333" })
      );
      page.elements.btnVerifyAws.dispatch("click");
      await flushPromises();
      expect(page.elements.saveCredBtn.disabled).toBe(false);
      page.elements[field].dispatch("input");
      expect(page.elements.saveCredBtn.disabled).toBe(true);
      expect(page.elements.credVerifyStatus.innerHTML).toBe("");
    }
  );

  it("ignores an in-flight response after an account edit and permits retry", async () => {
    const page = renderPage();
    await openAwsForm(page);
    page.elements.credNameInput.value = "acme-aws";
    fillValidAwsFields(page);
    const pending = createDeferred<HttpResponse>();
    page.browser.net.handle(VERIFY_AWS_PATH, () => pending.promise);
    page.elements.btnVerifyAws.dispatch("click");
    page.elements.awsAccountId.value = "999988887777";
    page.elements.awsAccountId.dispatch("input");
    pending.resolve(jsonResponse({ success: true, accountId: "111122223333" }));
    await flushPromises();
    expect(page.elements.awsAccountId.value).toBe("999988887777");
    expect(page.elements.saveCredBtn.disabled).toBe(true);
    expect(page.elements.btnVerifyAws.disabled).toBe(false);
    expect(page.elements.envVerifyModal.style.display).toBe("none");
  });

  it("offers the installer remediation when the AWS CLI is unsupported", async () => {
    const page = renderPage();
    await openAwsForm(page);
    page.elements.credNameInput.value = "acme-aws";
    fillValidAwsFields(page);
    page.browser.net.handle(VERIFY_AWS_PATH, () =>
      jsonResponse({
        error: "AWS CLI 2.15.3 or newer is required.",
        code: "aws-cli-unsupported",
        remediation: { id: "aws-cli-install", params: {} }
      })
    );
    page.elements.btnVerifyAws.dispatch("click");
    await flushPromises();
    expect(page.elements.saveCredBtn.disabled).toBe(true);
    expect(fakeText(page.elements.credVerifyAction)).toContain(
      "Install or upgrade AWS CLI"
    );
    expect(page.elements.credVerifyStatus.innerHTML).not.toContain("<a");
  });

  it("rejects a non-OK response even when its JSON claims success", async () => {
    const page = renderPage();
    await openAwsForm(page);
    page.elements.credNameInput.value = "acme-aws";
    fillValidAwsFields(page);
    page.browser.net.handle(VERIFY_AWS_PATH, () => ({
      ...jsonResponse({ success: true, accountId: "111122223333" }),
      ok: false,
      status: 500
    }));
    page.elements.btnVerifyAws.dispatch("click");
    await flushPromises();
    expect(page.elements.saveCredBtn.disabled).toBe(true);
    expect(page.elements.btnVerifyAws.disabled).toBe(false);
    expect(page.elements.envVerifyModal.style.display).toBe("none");
    expect(page.elements.credVerifyStatus.innerHTML).toContain(
      "Could not verify credentials"
    );
  });

  it("clears an interrupted Azure verification when the provider changes", async () => {
    const page = renderPage();
    page.elements.newCredBtn.dispatch("click");
    await flushPromises();
    page.elements.credNameInput.value = "azure";
    page.elements.azTenantId.value = "tenant";
    page.elements.azSubId.value = "subscription";
    const pending = createDeferred<HttpResponse>();
    page.browser.net.handle(VERIFY_AZURE_PATH, () => pending.promise);
    page.elements.btnVerifyAzure.dispatch("click");
    expect(page.elements.btnVerifyAzure.disabled).toBe(true);
    expect(page.elements.envVerifyModal.style.display).toBe("flex");
    page.elements.credProviderSelect.value = "aws";
    page.elements.credProviderSelect.dispatch("change");
    expect(page.elements.btnVerifyAzure.disabled).toBe(false);
    expect(page.elements.envVerifyModal.style.display).toBe("none");
    pending.resolve(
      jsonResponse({ tenantId: "tenant", subscriptionId: "subscription" })
    );
    await flushPromises();
    expect(page.elements.saveCredBtn.disabled).toBe(true);
    expect(page.elements.credVerifyStatus.innerHTML).toBe("");
  });
  it("ignores a stale verify success response after switching provider away", async () => {
    const page = renderPage();
    await openAwsForm(page);
    page.elements.credNameInput.value = "acme-aws";
    fillValidAwsFields(page);
    const deferred = createDeferred<HttpResponse>();
    page.browser.net.handle(VERIFY_AWS_PATH, () => deferred.promise);
    page.elements.btnVerifyAws.dispatch("click");

    page.elements.credProviderSelect.value = "azure";
    page.elements.credProviderSelect.dispatch("change");
    const statusBefore = page.elements.credVerifyStatus.innerHTML;

    deferred.resolve(jsonResponse({ arn: "stale-arn" }));
    await flushPromises();
    expect(page.elements.credVerifyStatus.innerHTML).toBe(statusBefore);
    expect(page.elements.saveCredBtn.disabled).toBe(true);
  });

  it("ignores a verify network failure that resolves after teardown", async () => {
    const page = renderPage();
    await openAwsForm(page);
    page.elements.credNameInput.value = "acme-aws";
    fillValidAwsFields(page);
    const deferred = createDeferred<HttpResponse>();
    page.browser.net.handle(VERIFY_AWS_PATH, () => deferred.promise);
    page.elements.btnVerifyAws.dispatch("click");
    expect(page.elements.envVerifyModal.style.display).toBe("flex");
    const statusBefore = page.elements.credVerifyStatus.innerHTML;

    page.controller.teardown();
    deferred.reject(new Error("late network failure"));
    await expect(flushPromises()).resolves.not.toThrow();
    expect(page.elements.credVerifyStatus.innerHTML).toBe(statusBefore);
  });
});

describe("a cloud from a plugin", () => {
  // The panel credentialFormMarkup renders for a cloud with two sign-ins.
  function pluginPage() {
    const panel = createFakeElement("cred-panel-plugin-fabrikam");
    panel.setAttribute("data-plugin-cloud", "fabrikam");
    panel.style.display = "none";
    const key = createFakeInput("plugin-fabrikam-apiKey-key");
    const choice = createFakeSelect("plugin-fabrikam-sign-in");
    const signIns = ["apiKey", "accessToken"].map((kind) => {
      const group = createFakeElement(`sign-in-${kind}`);
      group.setAttribute("data-plugin-cloud-sign-in", kind);
      return group;
    });
    const page = renderPage("octo/app", false, false, (browser) => {
      browser.document.addSelectorAll("[data-plugin-cloud]", [panel]);
      browser.document.addSelectorAll("[data-plugin-cloud-field]", [key]);
      browser.net.handle(`${GITHUB_IDENTITY_PATH}?fresh=1`, () =>
        jsonResponse({ actingLogin: "octocat", actingHasPackages: true })
      );
      browser.net.handle(`${CREDENTIAL_PROFILES_PATH}?repo=octo%2Fapp`, () =>
        jsonResponse({ profiles: [] })
      );
      panel.matches.set("[data-plugin-cloud-sign-in-choice]", [choice]);
      panel.matches.set("[data-plugin-cloud-sign-in]", signIns);
    });
    const choose = (provider: string): void => {
      page.elements.credProviderSelect.value = provider;
      page.elements.credProviderSelect.dispatch("change");
    };
    return { ...page, panel, key, choice, signIns, choose };
  }

  it("shows only its own panel, and can't be saved", async () => {
    const page = pluginPage();
    page.elements.newCredBtn.dispatch("click");
    await flushPromises();
    page.choose("fabrikam");
    expect(page.panel.style.display).toBe("");
    expect(page.elements.credPanelAzure.style.display).toBe("none");
    expect(page.elements.credPanelAws.style.display).toBe("none");
    expect(page.elements.credVerifyHint.style.display).toBe("none");
    expect(page.elements.saveCredBtn.disabled).toBe(true);

    page.choose("azure");
    expect(page.panel.style.display).toBe("none");
    expect(page.elements.credPanelAzure.style.display).toBe("");
    expect(page.elements.credVerifyHint.style.display).toBe("");
  });

  it("shows the fields of the chosen sign-in", () => {
    const page = pluginPage();
    page.choice.value = "accessToken";
    page.choice.dispatch("change");
    expect(page.signIns.map((group) => group.style.display)).toEqual([
      "none",
      ""
    ]);
  });

  it.each([
    ["another provider is chosen", "azure"],
    ["the form is left", "cancel"]
  ])("forgets the key when %s", async (_case, action) => {
    const page = pluginPage();
    page.elements.newCredBtn.dispatch("click");
    page.choose("fabrikam");
    page.key.value = "a-key";
    if (action === "cancel") page.elements.cancelCredBtn.dispatch("click");
    else page.choose(action);
    await flushPromises();
    expect(page.key.value).toBe("");
  });

  it("forgets the key when the wizard's form is cancelled", () => {
    const page = pluginPage();
    page.controller.startWizardCreation();
    page.choose("fabrikam");
    page.key.value = "a-key";
    page.elements.cancelCredBtn.dispatch("click");
    expect(page.key.value).toBe("");
  });
});

describe("GCP profiles", () => {
  const PROJECT = {
    projectId: "contoso-dev",
    projectNumber: "123456789012",
    region: "us-central1"
  };

  async function openGcpForm(page: ReturnType<typeof renderPage>) {
    page.browser.net.handle(`${GITHUB_IDENTITY_PATH}?fresh=1`, () =>
      jsonResponse({ actingLogin: "octocat", actingHasPackages: true })
    );
    page.elements.newCredBtn.dispatch("click");
    await flushPromises();
    page.elements.credProviderSelect.value = "gcp";
    page.elements.credProviderSelect.dispatch("change");
    page.elements.credNameInput.value = "acme-gcp";
    page.gcp.gcpProjectId.value = PROJECT.projectId;
    page.gcp.gcpProjectNumber.value = PROJECT.projectNumber;
    page.gcp.gcpRegion.value = PROJECT.region;
  }

  it("shows only the GCP panel when Google Cloud is chosen", async () => {
    const page = renderPage("octo/app", false, true);
    await openGcpForm(page);
    expect(page.gcp.credPanelGcp.style.display).toBe("");
    expect(page.elements.credPanelAzure.style.display).toBe("none");
    expect(page.elements.credPanelAws.style.display).toBe("none");
  });

  it("falls back to the Azure panel for GCP without the GCP switch", async () => {
    const page = renderPage();
    await openGcpForm(page);
    expect(page.elements.credPanelAzure.style.display).toBe("");
    expect(page.elements.credPanelAws.style.display).toBe("none");
  });

  it("verifies the project with gcloud and saves its project ID, number, and region", async () => {
    const page = renderPage("octo/app", false, true);
    await openGcpForm(page);
    page.browser.net.handle(VERIFY_GCP_PATH, (init) => {
      expect(JSON.parse(String(init?.body))).toEqual(PROJECT);
      expect(page.elements.envVerifyTitle.textContent).toBe(
        "Verifying authentication to Google Cloud…"
      );
      expect(page.gcp.btnVerifyGcp.disabled).toBe(true);
      return jsonResponse({
        success: true,
        user: "me@contoso.dev",
        ...PROJECT
      });
    });
    page.gcp.btnVerifyGcp.dispatch("click");
    await flushPromises();
    expect(page.elements.credVerifyStatus.innerHTML).toContain(
      "me@contoso.dev"
    );
    expect(page.gcp.btnVerifyGcp.disabled).toBe(false);
    expect(page.elements.envVerifyModal.style.display).toBe("none");

    let saved: unknown;
    page.browser.net.handle(CREDENTIAL_SAVE_PATH, (init) => {
      saved = JSON.parse(String(init?.body));
      expect(page.gcp.gcpProjectId.disabled).toBe(true);
      expect(page.gcp.btnVerifyGcp.disabled).toBe(true);
      return jsonResponse({});
    });
    page.browser.net.handle(`${CREDENTIAL_PROFILES_PATH}?repo=octo%2Fapp`, () =>
      jsonResponse({ profiles: [] })
    );
    page.elements.saveCredBtn.dispatch("click");
    await flushPromises();
    expect(saved).toEqual({
      repo: "octo/app",
      name: "acme-gcp",
      provider: "gcp",
      user: "me@contoso.dev",
      ...PROJECT
    });
    expect(page.gcp.gcpProjectId.disabled).toBe(false);
  });

  it.each([
    ["no profile name", { name: "" }, "Please enter a Profile Name"],
    ["an invalid project ID", { projectId: "Contoso" }, "project ID"],
    ["a blank region", { region: "" }, "region such as us-central1"]
  ])(
    "rejects %s without calling the server",
    async (_label, change, message) => {
      const page = renderPage("octo/app", false, true);
      await openGcpForm(page);
      if ("name" in change) page.elements.credNameInput.value = change.name;
      if ("projectId" in change) page.gcp.gcpProjectId.value = change.projectId;
      if ("region" in change) page.gcp.gcpRegion.value = change.region;
      page.gcp.btnVerifyGcp.dispatch("click");
      await flushPromises();
      expect(page.elements.credVerifyStatus.innerHTML).toContain(message);
      expect(
        page.browser.net.calls.some((call) => call.url === VERIFY_GCP_PATH)
      ).toBe(false);
      expect(page.elements.saveCredBtn.disabled).toBe(true);
    }
  );

  it.each([
    [
      "a gcloud error",
      () =>
        jsonResponse({ code: "gcloud-no-account", error: "Sign in first." }),
      "Sign in first."
    ],
    [
      "a different project number",
      () =>
        jsonResponse({ success: true, ...PROJECT, projectNumber: "999999" }),
      "gcloud did not confirm this project"
    ],
    [
      "a failed request",
      () => textResponse("boom", false),
      "Could not verify credentials"
    ]
  ])("reports %s and keeps Save disabled", async (_label, respond, message) => {
    const page = renderPage("octo/app", false, true);
    await openGcpForm(page);
    page.browser.net.handle(VERIFY_GCP_PATH, respond);
    page.gcp.btnVerifyGcp.dispatch("click");
    await flushPromises();
    expect(page.elements.credVerifyStatus.innerHTML).toContain(message);
    expect(page.elements.saveCredBtn.disabled).toBe(true);
    expect(page.gcp.btnVerifyGcp.disabled).toBe(false);
  });

  it("ignores a verification that finishes after the fields change", async () => {
    const page = renderPage("octo/app", false, true);
    await openGcpForm(page);
    const pending = createDeferred<HttpResponse>();
    page.browser.net.handle(VERIFY_GCP_PATH, () => pending.promise);
    page.gcp.btnVerifyGcp.dispatch("click");
    page.gcp.gcpRegion.value = "europe-west1";
    page.gcp.gcpRegion.dispatch("input");
    pending.resolve(jsonResponse({ success: true, user: "me", ...PROJECT }));
    await flushPromises();
    expect(page.elements.credVerifyStatus.innerHTML).not.toContain(
      "Credentials verified"
    );
    expect(page.elements.saveCredBtn.disabled).toBe(true);
  });

  it("ignores a failed verification that finishes after the fields change", async () => {
    const page = renderPage("octo/app", false, true);
    await openGcpForm(page);
    const pending = createDeferred<HttpResponse>();
    page.browser.net.handle(VERIFY_GCP_PATH, () => pending.promise);
    page.gcp.btnVerifyGcp.dispatch("click");
    page.gcp.gcpProjectId.value = "contoso-prod";
    page.gcp.gcpProjectId.dispatch("input");
    pending.reject(new Error("network down"));
    await flushPromises();
    expect(page.elements.credVerifyStatus.innerHTML).not.toContain(
      "Could not verify credentials"
    );
  });

  it.each([
    [false, 'disabled title="This credential provider is not supported"'],
    [true, 'js-cred-createenv" data-name="acme-gcp"']
  ])(
    "renders the GCP profile's Create Env action for the GCP switch (%s)",
    (gcpEnabled, action) => {
      const markup = credentialRowsMarkup(
        [
          {
            name: "acme-gcp",
            provider: "gcp",
            status: "verified",
            tenantId: "",
            subscriptionId: "",
            accountId: "",
            region: "us-central1",
            roleArn: ""
          }
        ],
        false,
        gcpEnabled
      );
      expect(markup).toContain(action);
      expect(markup).toContain("Google Cloud");
    }
  );
});

describe("saving a credential profile", () => {
  async function verifiedAzureForm(
    page: ReturnType<typeof renderPage>,
    options: { open?: boolean } = {}
  ) {
    page.browser.net.handle(`${GITHUB_IDENTITY_PATH}?fresh=1`, () =>
      jsonResponse({ actingLogin: "octocat", actingHasPackages: true })
    );
    if (options.open !== false) {
      page.elements.newCredBtn.dispatch("click");
      await flushPromises();
    }
    page.elements.credNameInput.value = "acme";
    page.elements.azTenantId.value = "t";
    page.elements.azSubId.value = "s";
    page.browser.net.handle(VERIFY_AZURE_PATH, () =>
      jsonResponse({
        user: "me@example.com",
        tenantId: "t",
        subscriptionId: "s",
        subscriptionName: "My Sub"
      })
    );
    page.elements.btnVerifyAzure.dispatch("click");
    await flushPromises();
  }

  it("hosts the credential form inside the wizard and returns it on cancel", async () => {
    const page = renderPage();
    page.browser.net.handle(`${GITHUB_IDENTITY_PATH}?fresh=1`, () =>
      jsonResponse({ actingLogin: "octocat", actingHasPackages: true })
    );

    page.elements.newCredBtn.dispatch("click");
    await flushPromises();
    expect(page.elements.credLanding.style.display).toBe("none");

    page.controller.startWizardCreation();
    await flushPromises();

    // In the wizard the form is relocated into the environment step so the
    // user never leaves the environment they are creating.
    expect(page.elements.credFormCard.parentNode).toBe(
      page.elements.wizardFormHost
    );
    expect(page.elements.wizardFormHost.style.display).toBe("");
    expect(page.elements.wizardStepCard.style.display).toBe("none");
    expect(page.elements.saveCredBtn.textContent).toBe("Save & Continue");
    expect(page.elements.cancelCredBtn.textContent).toBe("Cancel");

    page.elements.cancelCredBtn.dispatch("click");

    expect(page.elements.credFormCard.parentNode).toBe(page.elements.credForm);
    expect(page.elements.wizardFormHost.style.display).toBe("none");
    expect(page.elements.wizardStepCard.style.display).toBe("");
    // Cancelling the wizard form returns the card to its standalone home but
    // leaves it hidden, so the credentials pane is not revealed underneath.
    expect(page.elements.credForm.style.display).toBe("none");
    expect(page.elements.credLanding.style.display).toBe("");
  });

  it("hands a profile saved in the wizard back to the environment step", async () => {
    const page = renderPage();
    page.elements.newCredBtn.dispatch("click");
    await flushPromises();
    expect(page.elements.credLanding.style.display).toBe("none");
    page.controller.startWizardCreation();
    await flushPromises();
    await verifiedAzureForm(page, { open: false });
    page.browser.net.handle(CREDENTIAL_SAVE_PATH, () => jsonResponse({}));

    page.elements.saveCredBtn.dispatch("click");
    await flushPromises();

    expect(page.dependencies.credentialCreated).toHaveBeenCalledWith("acme");
    // The wizard continues on the environment step, so the standalone landing
    // success banner must not take over the pane.
    expect(page.elements.credSuccessBanner.style.display).not.toBe("flex");
    expect(page.elements.wizardFormHost.style.display).toBe("none");
    expect(page.elements.wizardStepCard.style.display).toBe("");
    expect(page.elements.credFormCard.parentNode).toBe(page.elements.credForm);
    expect(page.elements.credLanding.style.display).toBe("");
  });

  it("does not hand back a profile whose save resolves after the wizard form is cancelled", async () => {
    const page = renderPage();
    page.controller.startWizardCreation();
    await flushPromises();
    await verifiedAzureForm(page, { open: false });
    const deferred = createDeferred<HttpResponse>();
    page.browser.net.handle(CREDENTIAL_SAVE_PATH, () => deferred.promise);

    page.elements.saveCredBtn.dispatch("click");
    page.elements.cancelCredBtn.dispatch("click");
    deferred.resolve(jsonResponse({}));
    await flushPromises();

    // Cancelling abandons the form, so a save that lands afterwards must not
    // advance the wizard with a profile the user walked away from.
    expect(page.dependencies.credentialCreated).not.toHaveBeenCalled();
  });

  it("requires a profile name", () => {
    const page = renderPage();
    page.elements.saveCredBtn.dispatch("click");
    expect(page.decisions.notify).toHaveBeenCalledWith(
      "Please enter a profile name."
    );
  });

  it("requires verified credentials", () => {
    const page = renderPage();
    page.elements.credNameInput.value = "acme";
    page.elements.saveCredBtn.dispatch("click");
    expect(page.decisions.notify).toHaveBeenCalledWith(
      "Please verify your credentials first."
    );
  });

  it("saves an azure profile and shows the landing success banner", async () => {
    const page = renderPage();
    await verifiedAzureForm(page);
    page.browser.net.handle(`${CREDENTIAL_PROFILES_PATH}?repo=octo%2Fapp`, () =>
      jsonResponse({ profiles: [] })
    );
    page.browser.net.handle(CREDENTIAL_SAVE_PATH, (init) => {
      expect(JSON.parse(String(init?.body))).toEqual({
        repo: "octo/app",
        name: "acme",
        provider: "azure",
        user: "me@example.com",
        tenantId: "t",
        subscriptionId: "s",
        subscriptionName: "My Sub"
      });
      return jsonResponse({});
    });
    page.elements.saveCredBtn.dispatch("click");
    expect(page.elements.saveCredBtn.disabled).toBe(true);
    expect(page.elements.saveCredBtn.textContent).toBe("Saving…");
    await flushPromises();
    expect(page.elements.credForm.style.display).toBe("none");
    expect(page.elements.credLanding.style.display).toBe("");
    expect(page.elements.credSuccessBanner.style.display).toBe("flex");
    expect(page.elements.credSuccessBannerText.innerHTML).toContain(
      "Successfully created credential profile acme"
    );
  });

  it("saves an azure profile with blank fallbacks when the server omits the user and subscription name", async () => {
    const page = renderPage();
    page.browser.net.handle(`${GITHUB_IDENTITY_PATH}?fresh=1`, () =>
      jsonResponse({ actingLogin: "octocat", actingHasPackages: true })
    );
    page.elements.newCredBtn.dispatch("click");
    await flushPromises();
    page.elements.credNameInput.value = "acme";
    page.elements.azTenantId.value = "t";
    page.elements.azSubId.value = "s";
    page.browser.net.handle(VERIFY_AZURE_PATH, () => jsonResponse({}));
    page.elements.btnVerifyAzure.dispatch("click");
    await flushPromises();

    page.browser.net.handle(`${CREDENTIAL_PROFILES_PATH}?repo=octo%2Fapp`, () =>
      jsonResponse({ profiles: [] })
    );
    page.browser.net.handle(CREDENTIAL_SAVE_PATH, (init) => {
      expect(JSON.parse(String(init?.body))).toEqual({
        repo: "octo/app",
        name: "acme",
        provider: "azure",
        user: "",
        tenantId: "t",
        subscriptionId: "s",
        subscriptionName: ""
      });
      return jsonResponse({});
    });
    page.elements.saveCredBtn.dispatch("click");
    await flushPromises();
    expect(page.elements.credSuccessBanner.style.display).toBe("flex");
  });

  it("saves an aws profile with its account and region but no role arn", async () => {
    const page = renderPage();
    page.browser.net.handle(`${GITHUB_IDENTITY_PATH}?fresh=1`, () =>
      jsonResponse({ actingLogin: "octocat", actingHasPackages: true })
    );
    page.elements.newCredBtn.dispatch("click");
    await flushPromises();
    page.elements.credProviderSelect.value = "aws";
    page.elements.credProviderSelect.dispatch("change");
    page.elements.credNameInput.value = "acme-aws";
    page.elements.awsAccountId.value = "111122223333";
    page.elements.awsRegion.value = "us-west-2";
    page.browser.net.handle(VERIFY_AWS_PATH, () =>
      jsonResponse({
        success: true,
        arn: "arn:aws:iam::111122223333:user/me",
        accountId: "111122223333"
      })
    );
    page.elements.btnVerifyAws.dispatch("click");
    await flushPromises();

    page.browser.net.handle(`${CREDENTIAL_PROFILES_PATH}?repo=octo%2Fapp`, () =>
      jsonResponse({ profiles: [] })
    );
    page.browser.net.handle(CREDENTIAL_SAVE_PATH, (init) => {
      expect(JSON.parse(String(init?.body))).toEqual({
        repo: "octo/app",
        name: "acme-aws",
        provider: "aws",
        user: "arn:aws:iam::111122223333:user/me",
        accountId: "111122223333",
        region: "us-west-2"
      });
      return jsonResponse({});
    });
    page.elements.saveCredBtn.dispatch("click");
    await flushPromises();
    expect(page.elements.credSuccessBanner.style.display).toBe("flex");
  });

  it("shows the server error and restores the button on a failed save", async () => {
    const page = renderPage();
    await verifiedAzureForm(page);
    page.browser.net.handle(CREDENTIAL_SAVE_PATH, () =>
      jsonResponse({ error: "name already exists" })
    );
    page.elements.saveCredBtn.dispatch("click");
    await flushPromises();
    expect(page.decisions.notify).toHaveBeenCalledWith(
      "Could not save profile: name already exists"
    );
    expect(page.elements.saveCredBtn.disabled).toBe(false);
    expect(page.elements.saveCredBtn.textContent).toBe(
      "Save Credential Profile"
    );
    expect(page.elements.credForm.style.display).toBe("");
  });

  it("shows a generic error without the raw exception on a network failure", async () => {
    const page = renderPage();
    await verifiedAzureForm(page);
    page.browser.net.handle(CREDENTIAL_SAVE_PATH, () =>
      Promise.reject(new Error("raw secret"))
    );
    page.elements.saveCredBtn.dispatch("click");
    await flushPromises();
    expect(page.decisions.notify).toHaveBeenCalledWith(
      "Could not save the credential profile. Please try again."
    );
    expect(page.elements.saveCredBtn.disabled).toBe(false);
  });

  it("ignores a stale save response after the form is reopened", async () => {
    const page = renderPage();
    await verifiedAzureForm(page);
    const deferred = createDeferred<HttpResponse>();
    page.browser.net.handle(CREDENTIAL_SAVE_PATH, () => deferred.promise);
    page.elements.saveCredBtn.dispatch("click");

    page.browser.net.handle(`${CREDENTIAL_PROFILES_PATH}?repo=octo%2Fapp`, () =>
      jsonResponse({ profiles: [] })
    );
    page.elements.cancelCredBtn.dispatch("click");
    await flushPromises();
    page.browser.net.handle(`${GITHUB_IDENTITY_PATH}?fresh=1`, () =>
      jsonResponse({ actingLogin: "octocat", actingHasPackages: true })
    );
    page.elements.newCredBtn.dispatch("click");
    await flushPromises();

    deferred.resolve(jsonResponse({}));
    await flushPromises();
    expect(page.elements.credSuccessBanner.style.display).toBe("none");
    expect(page.elements.credNameInput.value).toBe("");
  });

  it("ignores a save network failure that resolves after teardown", async () => {
    const page = renderPage();
    await verifiedAzureForm(page);
    const deferred = createDeferred<HttpResponse>();
    page.browser.net.handle(CREDENTIAL_SAVE_PATH, () => deferred.promise);
    page.elements.saveCredBtn.dispatch("click");

    page.controller.teardown();
    deferred.reject(new Error("late network failure"));
    await expect(flushPromises()).resolves.not.toThrow();
    expect(page.decisions.notify).not.toHaveBeenCalledWith(
      "Could not save the credential profile. Please try again."
    );
  });
});

describe("banner dismissal", () => {
  it("hides the success banner", () => {
    const page = renderPage();
    page.elements.credSuccessBanner.style.display = "flex";
    page.elements.credSuccessBannerClose.dispatch("click");
    expect(page.elements.credSuccessBanner.style.display).toBe("none");
  });
});

describe("teardown", () => {
  it("cleans listeners, timers, and requests, and ignores late work", async () => {
    const { page, rows } = await readyTable();
    const list = createDeferred<HttpResponse>();
    page.browser.net.handle(
      `${CREDENTIAL_PROFILES_PATH}?repo=octo%2Fapp`,
      () => list.promise
    );
    page.controller.loadCredentialTable();

    page.controller.teardown();
    page.controller.teardown();
    expect(page.browser.bindings.has(CREDENTIALS_ENTRY_KEY)).toBe(false);
    expect(page.elements.newCredBtn.listenerCount()).toBe(0);
    expect(page.elements.credProviderSelect.listenerCount()).toBe(0);

    list.resolve(jsonResponse({ profiles: [{ name: "late" }] }));
    await flushPromises();
    expect(page.elements.credTableBody.innerHTML).not.toContain("late");
    rows.remove.dispatch("click");
    expect(page.browser.net.calls).toHaveLength(2);
  });

  it("allows re-initializing after teardown", () => {
    const page = renderPage();
    page.controller.teardown();
    const reinitialized = initializeCredentialsPane(
      page.browser.context,
      {
        repo: "octo/app",
        mutationNonce: "test-nonce",
        decisions: page.decisions
      },
      page.dependencies
    );
    expect(isCredentialsPaneController(reinitialized)).toBe(true);
  });
});
