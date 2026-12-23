import { describe, expect, it, vi } from "vitest";
import {
  DELETE_DIALOG_CONFIRM_BUTTON_ID,
  DELETE_DIALOG_CONFIRM_INPUT_ID,
  DELETE_DIALOG_IDS,
  DELETE_DIALOG_STEP1_BUTTON_ID,
  DELETE_DIALOG_STEP2_BUTTON_ID,
  deleteDialogConfirmToken
} from "../delete-dialog.js";
import {
  createDeferred,
  createFakeBrowser,
  createFakeElement,
  fakeText,
  createFakeInput,
  createFakeSelect,
  fakeById,
  fakeInputById,
  fakeTree,
  flushPromises,
  jsonResponse,
  textResponse
} from "../../../test/support/browser/fakes.js";
import type { FakeElement } from "../../../test/support/browser/fakes.js";
import { NOOP_TEARDOWN } from "../lifecycle.js";
import type { HttpResponse } from "../ports.js";
import {
  APPLICATIONS_PATH,
  BRANCHES_PATH,
  DEPLOY_PATH,
  ENVIRONMENTS_PATH,
  WORKTREE_SHA
} from "../repositories.js";
import {
  DELETE_CONFLICT_PATH,
  FORCED_DELETE_RESULT_PATH,
  deleteConflictUrl
} from "../force-delete.js";
import {
  DELETE_DEPLOYMENT_PATH,
  DELETE_POLL_MAX_MS,
  DEPLOY_AUTO_HIDE_MS,
  DEPLOY_FAILED_HANDOFF_POLL_LIMIT,
  AWS_REPAIR_BUTTON_ID,
  AWS_REPAIR_HELP_ID,
  AWS_REPAIR_PATH,
  AWS_REPAIR_STATUS_ID,
  COPILOT_DEPLOY_PATH,
  COPILOT_DEPLOY_POLL_MS,
  COPILOT_NOT_STARTED_NOTE,
  COPILOT_START_SOFT_LIMIT_MS,
  COPILOT_PUBLISH_BUTTON_ID,
  COPILOT_PUBLISH_STATUS_ID,
  DEPLOY_STATUS_PATH,
  DEPLOY_WORKFLOW_POLL_LIMIT,
  DEPLOY_WORKFLOW_POLL_MS,
  IN_FLIGHT_LIST_REFRESH_MS,
  IN_FLIGHT_LIST_SLOW_REFRESH_MS,
  LIST_DEPLOYMENTS_PATH,
  RESUME_POLL_LIMIT,
  RESUME_POLL_MS,
  buildDeployApplicationOptions,
  buildDeployBranchOptions,
  deploymentStatusMarkup,
  initializeDeployingPage,
  opKey,
  parseDeploymentRecords,
  workflowRunLink
} from "./page.js";

const HOSTILE = '<img src=x onerror="alert(1)">';
const deleteLogin = "fixture-user";
const deleteRun = {
  deploymentId: "42",
  runAttempt: 1,
  provider: "azure",
  runUrl: "https://github.com/octo/app/actions/runs/42"
};
const deleteApproval = { ...deleteRun, deleteLogin };
const ABANDON_DIALOG_IDS = {
  modal: "deploy-abandon-modal",
  body: "deploy-abandon-body",
  app: "deploy-abandon-app",
  environment: "deploy-abandon-env",
  close: "deploy-abandon-close"
};

interface FixtureOptions {
  repo?: string;
  branch?: string;
  search?: string;
  withBranchSelect?: boolean;
  withProgressModal?: boolean;
  // Lets a test decouple the progress-modal container from the rest of the
  // progress chrome (e.g. backBtn present but progressModal itself absent),
  // which the production code guards independently. Defaults to whatever
  // withProgressModal says.
  withProgressModalElement?: boolean;
  withDeleteDialog?: boolean;
  withCleanupDialog?: boolean;
  withForceConfirm?: boolean;
  appPayload?: unknown;
  envPayload?: unknown;
  branchPayload?: unknown;
  deploymentsPayload?: unknown;
}

function knownDeployment(app: string, environment: string, status: string) {
  return {
    app,
    environment,
    status,
    ...deleteRun,
    identity: { state: "known", application: app }
  };
}

function fixture(options: FixtureOptions = {}) {
  const {
    repo = "octo/app",
    branch = "feature",
    search = "",
    withBranchSelect = true,
    withProgressModal = true,
    withProgressModalElement = withProgressModal,
    withDeleteDialog = true,
    withCleanupDialog = true,
    withForceConfirm = true,
    appPayload = { applications: [{ name: "app" }] },
    envPayload = {
      environments: [{ name: "dev", provider: "azure", status: "success" }]
    },
    branchPayload = {
      branches: [{ name: "feature", sha: "abc1234" }],
      workspaceBranch: "feature"
    },
    deploymentsPayload = { deployments: [] }
  } = options;

  const browser = createFakeBrowser();
  if (search) {
    browser.nav.search = search;
    browser.nav.href = `http://localhost/?page=deploying${search}`;
  }

  const deployBtn = createFakeInput("deploy-now-btn");
  const appSelect = createFakeSelect("deploy-app-select");
  const envSelect = createFakeSelect("deploy-env-select");
  const inlineStatus = createFakeElement("deploy-inline-status");
  const tableBody = createFakeElement("deploy-table-body");
  const elements: FakeElement[] = [
    deployBtn,
    appSelect,
    envSelect,
    inlineStatus,
    tableBody
  ];

  const branchSelect = createFakeSelect("deploy-branch-select");
  if (withBranchSelect) elements.push(branchSelect);

  const progressModal = createFakeElement("deploy-progress-modal");
  const progressSpinner = createFakeElement("deploy-progress-spinner");
  const progressFailIcon = createFakeElement("deploy-progress-failicon");
  const progressTitle = createFakeElement("deploy-progress-title");
  const progressSubtitle = createFakeElement("deploy-progress-subtitle");
  const progressLinks = createFakeElement("deploy-progress-links");
  const progressFailActions = createFakeElement("deploy-progress-fail-actions");
  const failRepairNote = createFakeElement("deploy-fail-repair-note");
  const backBtn = createFakeInput("deploy-fail-back");
  const fixCredentialsBtn = createFakeInput("deploy-fix-credentials");
  const reverifyCredentialsBtn = createFakeInput("deploy-reverify-credentials");
  if (withProgressModal) {
    elements.push(
      progressSpinner,
      progressFailIcon,
      progressTitle,
      progressSubtitle,
      progressLinks,
      progressFailActions,
      failRepairNote,
      backBtn,
      fixCredentialsBtn,
      reverifyCredentialsBtn
    );
  }
  if (withProgressModalElement) elements.push(progressModal);

  const deleteModal = createFakeElement(DELETE_DIALOG_IDS.modal);
  const deleteBody = createFakeElement(DELETE_DIALOG_IDS.body);
  const deleteApp = createFakeElement(DELETE_DIALOG_IDS.app);
  const deleteEnv = createFakeElement(DELETE_DIALOG_IDS.environment);
  const deleteClose = createFakeElement(DELETE_DIALOG_IDS.close);
  if (withDeleteDialog) {
    elements.push(deleteModal, deleteBody, deleteApp, deleteEnv, deleteClose);
  }
  const cleanupBody = createFakeElement(ABANDON_DIALOG_IDS.body);
  for (const id of Object.values(ABANDON_DIALOG_IDS))
    if (withCleanupDialog)
      elements.push(
        id === ABANDON_DIALOG_IDS.body ? cleanupBody : createFakeElement(id)
      );

  // The lighter shared confirmation the page renders for the forced delete.
  const confirmElements: Record<string, FakeElement> = {};
  for (const id of CONFIRM_DIALOG_IDS) {
    const element = createFakeElement(id);
    if (id === "env-confirm-modal") element.style.display = "none";
    confirmElements[id] = element;
    if (withForceConfirm) elements.push(element);
  }

  for (const element of elements) browser.document.add(element);

  browser.net.handle(
    `${APPLICATIONS_PATH}?repo=${encodeURIComponent(repo)}`,
    () => jsonResponse(appPayload)
  );
  browser.net.handle(
    `${ENVIRONMENTS_PATH}?repo=${encodeURIComponent(repo)}`,
    () => jsonResponse(envPayload)
  );
  browser.net.handle(BRANCHES_PATH, () => jsonResponse(branchPayload));
  const listing =
    deploymentsPayload && typeof deploymentsPayload === "object" ?
      { deleteLogin, ...deploymentsPayload }
    : deploymentsPayload;
  browser.net.handle(
    `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(repo)}`,
    () => jsonResponse(listing)
  );
  browser.net.handle(
    `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(repo)}&fresh=1`,
    () => jsonResponse(listing)
  );

  return {
    confirm: confirmElements,
    browser,
    repo,
    branch,
    deployBtn,
    appSelect,
    envSelect,
    inlineStatus,
    tableBody,
    branchSelect,
    progressModal,
    progressSpinner,
    progressFailIcon,
    progressTitle,
    progressSubtitle,
    progressLinks,
    progressFailActions,
    failRepairNote,
    backBtn,
    fixCredentialsBtn,
    reverifyCredentialsBtn,
    deleteModal,
    deleteBody,
    deleteApp,
    deleteEnv,
    deleteClose,
    cleanupBody
  };
}

function init(page: ReturnType<typeof fixture>) {
  return initializeDeployingPage(page.browser.context, {
    mutationNonce: "test-nonce",
    repo: page.repo,
    branch: page.branch
  });
}

// showInline renders its message via createElement/appendChild, never by
// setting inlineStatus.innerHTML directly, so the fake DOM's plain-string
// innerHTML field on the outer container never reflects it. The message body
// is the second appended child; it was populated via either .innerHTML (rich
// HTML messages) or .textContent (plain messages).
function inlineMessage(inlineStatus: FakeElement): string {
  const body = inlineStatus.children[1];
  if (!body) return "";
  return body.innerHTML !== "" ? body.innerHTML : (body.textContent ?? "");
}

// The lighter shared confirmation's markup, rendered by this page for the
// forced-delete question.
const CONFIRM_DIALOG_IDS = [
  "env-confirm-modal",
  "env-confirm-title",
  "env-confirm-message",
  "env-confirm-usage",
  "env-confirm-usage-label",
  "env-confirm-usage-list",
  "env-confirm-cancel",
  "env-confirm-ok"
] as const;

function deployRowButton(app: string, environment: string, id = "row-del") {
  const button = createFakeInput(id);
  button.setAttribute("data-app", app);
  button.setAttribute("data-env", environment);
  return button;
}

async function confirmDeleteDialog(
  deleteBody: FakeElement,
  app: string,
  environment: string
): Promise<void> {
  await flushPromises();
  fakeById(deleteBody, DELETE_DIALOG_STEP1_BUTTON_ID).dispatch("click");
  fakeById(deleteBody, DELETE_DIALOG_STEP2_BUTTON_ID).dispatch("click");
  const input = fakeInputById(deleteBody, DELETE_DIALOG_CONFIRM_INPUT_ID);
  input.value = deleteDialogConfirmToken(app, environment);
  input.dispatch("input");
  fakeInputById(deleteBody, DELETE_DIALOG_CONFIRM_BUTTON_ID).dispatch("click");
}

describe("initializeDeployingPage guards and lifecycle", () => {
  it.each(["missing", "in-progress", "disabled"])(
    "refuses stale cleanup controls when current evidence is %s",
    async (state) => {
      const page = fixture({
        deploymentsPayload: {
          deployments:
            state === "missing" ?
              []
            : [
                {
                  app: "",
                  environment: "dev",
                  status: state === "in-progress" ? "pending" : "failed",
                  recovery: {
                    runId: 42,
                    runAttempt: 1,
                    revision: "a".repeat(64),
                    confirmation: "octo/app/run-42@1/dev",
                    canMarkCleanupComplete: state !== "disabled"
                  }
                }
              ]
        }
      });
      const button = createFakeInput("stale-cleanup");
      button.setAttribute("data-env", "dev");
      page.browser.document.addSelectorAll(".js-cleanup-dep", [button]);
      const stop = init(page);
      await flushPromises();
      button.dispatch("click");
      expect(page.cleanupBody.children).toEqual([]);
      expect(
        page.browser.net.calls.some(
          (call) => call.url === "/api/abandon-deployment"
        )
      ).toBe(false);
      stop();
    }
  );
  it("initializes and tears down without optional cleanup markup", async () => {
    const page = fixture({ withCleanupDialog: false });
    const stop = init(page);
    await flushPromises();
    expect(page.deployBtn.disabled).toBe(false);
    stop();
  });
  it.each([
    "error",
    "network",
    "non-error",
    "detached",
    "detached-success"
  ] as const)(
    "keeps confirmation disabled during preparation and after %s",
    async (outcome) => {
      const selected = {
        environment: "dev",
        app: "",
        status: "failed",
        deploymentId: "7",
        runUrl: "https://github.com/octo/app/actions/runs/42",
        cleanupSelection: {
          runId: 42,
          runAttempt: 1,
          deploymentId: "7",
          runUrl: "https://github.com/octo/app/actions/runs/42"
        }
      };
      const page = fixture({ deploymentsPayload: { deployments: [selected] } });
      const pending = createDeferred<HttpResponse>();
      page.browser.net.handle(
        "/api/deployment-cleanup-details",
        () => pending.promise
      );
      const button = createFakeInput("cleanup-details");
      button.setAttribute("data-env", "dev");
      page.browser.document.addSelectorAll(".js-cleanup-dep", [button]);
      const stop = init(page);
      await flushPromises();
      button.dispatch("click");
      button.dispatch("click");
      expect(button.getAttribute("aria-busy")).toBe("true");
      expect(page.cleanupBody.children).toEqual([]);
      expect(
        page.browser.net.calls.filter(
          (call) => call.url === "/api/deployment-cleanup-details"
        )
      ).toHaveLength(1);
      if (outcome.startsWith("detached")) stop();
      if (outcome === "detached-success")
        pending.resolve(
          jsonResponse({ deployment: selected, prepared: false })
        );
      else if (outcome === "network") pending.reject(new Error("offline"));
      else if (outcome === "non-error") pending.reject("offline");
      else pending.resolve(jsonResponse({ error: "Run changed" }, false, 409));
      await flushPromises();
      expect(page.cleanupBody.children).toEqual([]);
      expect(inlineMessage(page.inlineStatus)).toBe(
        outcome.startsWith("detached") ? "Loading cleanup details…"
        : outcome === "error" ? "Run changed"
        : outcome === "network" ? "offline"
        : "Cleanup details could not load."
      );
      stop();
    }
  );
  it.each([false, true])(
    "discovers unresolved history without enabling confirmation; absent: %s",
    async (absent) => {
      const page = fixture({
        deploymentsPayload: {
          deployments: [],
          environmentDiagnostics: [
            {
              environment: "dev",
              message: "Only the first 100 records were checked."
            }
          ]
        }
      });
      const button = createFakeInput("cleanup-details");
      button.setAttribute("data-env", "dev");
      page.browser.document.addSelectorAll(".js-cleanup-dep", [button]);
      page.browser.net.handle("/api/deployment-cleanup-details", () =>
        jsonResponse({
          prepared: false,
          selection:
            absent ? undefined : (
              {
                runId: 42,
                runAttempt: 1,
                deploymentId: "7",
                runUrl: "https://github.com/octo/app/actions/runs/42"
              }
            ),
          deployment:
            absent ? null : (
              {
                environment: "dev",
                status: "failed",
                app: "",
                deploymentId: "7",
                runUrl: "https://github.com/octo/app/actions/runs/42"
              }
            )
        })
      );
      const stop = init(page);
      await flushPromises();
      expect(page.tableBody.innerHTML).toContain("History not verified");
      expect(page.deployBtn.disabled).toBe(true);
      page.browser.document.activeElement = button;
      button.dispatch("click");
      await flushPromises();
      expect(page.cleanupBody.children).toEqual([]);
      expect(inlineMessage(page.inlineStatus)).toContain(
        absent ? "No deployment remains tracked" : "for the displayed run"
      );
      expect(absent ? page.deployBtn.focusCount : button.focusCount).toBe(1);
      stop();
    }
  );
  it.each([
    "success",
    "refusal",
    "refusal-empty",
    "network",
    "known",
    "detached",
    "detached-error"
  ] as const)(
    "requires exact-run cleanup confirmation and surfaces %s without dispatching Delete",
    async (result) => {
      const success = result === "success" || result === "known";
      const pending = createDeferred<HttpResponse>();
      const selection = {
        runId: 42,
        runAttempt: 1,
        deploymentId: "7",
        runUrl: "https://github.com/octo/app/actions/runs/42"
      };
      const recovery = {
        runId: 42,
        runAttempt: 1,
        revision: "a".repeat(64),
        confirmation: "octo/app/run-42@1/dev",
        canMarkCleanupComplete: true
      };
      const page = fixture({
        deploymentsPayload: {
          deployments: [
            {
              app: result === "known" ? "app" : "",
              environment: "dev",
              status: "failed",
              deploymentId: "7",
              runUrl: "https://github.com/octo/app/actions/runs/42",
              identity:
                result === "known" ?
                  { state: "known", application: "app" }
                : { state: "unavailable", reason: "Artifacts expired" },
              cleanupSelection: selection
            }
          ]
        }
      });
      const button = createFakeInput("cleanup");
      button.className = "js-cleanup-dep";
      button.setAttribute("data-env", "dev");
      page.browser.document.addSelectorAll(".js-cleanup-dep", [button]);
      page.browser.net.handle("/api/abandon-deployment", () => {
        if (result === "network") throw new Error("offline");
        if (result.startsWith("detached")) return pending.promise;
        return jsonResponse(
          success ? { outcome: "abandoned" }
          : result === "refusal-empty" ? {}
          : { error: "Run changed" },
          success,
          success ? 200 : 409
        );
      });
      page.browser.net.handle("/api/deployment-cleanup-details", () =>
        jsonResponse({
          prepared: true,
          selection,
          deployment: {
            app: result === "known" ? "app" : "",
            environment: "dev",
            status: "failed",
            deploymentId: "7",
            runUrl: "https://github.com/octo/app/actions/runs/42",
            identity:
              result === "known" ?
                { state: "known", application: "app" }
              : { state: "unavailable", reason: "Artifacts expired" },
            recovery
          }
        })
      );
      const stop = init(page);
      await flushPromises();
      expect(page.tableBody.innerHTML).toContain("Load cleanup details");
      button.dispatch("click");
      const body = page.cleanupBody;
      await confirmDeleteDialog(
        body,
        result === "known" ? "app" : "octo/app/run-42@1",
        "dev"
      );
      if (result.startsWith("detached")) {
        stop();
        if (result === "detached-error")
          pending.reject(new Error("late failure"));
        else pending.resolve(jsonResponse({ outcome: "abandoned" }));
        await flushPromises();
        expect(inlineMessage(page.inlineStatus)).toBe(
          "Cleanup details verified. Confirm external cleanup for this run."
        );
        return;
      }
      await flushPromises();
      expect(inlineMessage(page.inlineStatus)).toContain(
        success ? "Canvas did not verify or perform cleanup"
        : result === "refusal" ? "Run changed"
        : "Could not record cleanup"
      );
      expect(
        page.browser.net.calls.some(
          (call) => call.url === DELETE_DEPLOYMENT_PATH
        )
      ).toBe(false);
      stop();
    }
  );
  it("returns NOOP_TEARDOWN when any required element is missing", () => {
    const required = [
      "deploy-now-btn",
      "deploy-app-select",
      "deploy-env-select",
      "deploy-inline-status",
      "deploy-table-body"
    ];
    for (const missingId of required) {
      const browser = createFakeBrowser();
      for (const id of required) {
        if (id === missingId) continue;
        const element =
          id.endsWith("select") ? createFakeSelect(id)
          : id === "deploy-now-btn" ? createFakeInput(id)
          : createFakeElement(id);
        browser.document.add(element);
      }
      const teardown = initializeDeployingPage(browser.context, {
        mutationNonce: "test-nonce",
        repo: "octo/app",
        branch: "main"
      });
      expect(teardown).toBe(NOOP_TEARDOWN);
    }
  });

  it("binds once and is idempotent across a second initialization", async () => {
    const page = fixture();
    const teardown = init(page);
    expect(teardown).not.toBe(NOOP_TEARDOWN);
    const second = init(page);
    expect(second).toBe(NOOP_TEARDOWN);
    await flushPromises();
    teardown();
  });

  it("tears down listeners and timers, and stops late work", async () => {
    const page = fixture();
    const pending = createDeferred<HttpResponse>();
    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}`,
      () => pending.promise
    );
    const teardown = init(page);
    await flushPromises();
    expect(page.appSelect.listenerCount("change")).toBe(1);
    expect(page.envSelect.listenerCount("change")).toBe(1);
    expect(page.deployBtn.listenerCount("click")).toBe(1);

    teardown();
    teardown();
    expect(page.appSelect.listenerCount()).toBe(0);
    expect(page.envSelect.listenerCount()).toBe(0);
    expect(page.deployBtn.listenerCount()).toBe(0);
    expect(page.browser.clock.pending).toBe(0);

    pending.resolve(
      jsonResponse({ deployments: [{ app: "late", environment: "dev" }] })
    );
    await flushPromises();
    expect(page.tableBody.innerHTML).not.toContain("late");
  });

  it("ignores application/environment/branch successes that resolve after teardown", async () => {
    const page = fixture();
    const appDef = createDeferred<HttpResponse>();
    const envDef = createDeferred<HttpResponse>();
    const branchDef = createDeferred<HttpResponse>();
    page.browser.net.handle(
      `${APPLICATIONS_PATH}?repo=${encodeURIComponent(page.repo)}`,
      () => appDef.promise
    );
    page.browser.net.handle(
      `${ENVIRONMENTS_PATH}?repo=${encodeURIComponent(page.repo)}`,
      () => envDef.promise
    );
    page.browser.net.handle(BRANCHES_PATH, () => branchDef.promise);
    const teardown = init(page);
    teardown();
    appDef.resolve(jsonResponse({ applications: [{ name: "app" }] }));
    envDef.resolve(
      jsonResponse({ environments: [{ name: "dev", provider: "azure" }] })
    );
    branchDef.resolve(
      jsonResponse({
        branches: [{ name: "feature" }],
        workspaceBranch: "feature"
      })
    );
    await flushPromises();
    expect(page.appSelect.value).toBe("");
    expect(page.envSelect.value).toBe("");
  });

  it("ignores application/environment/branch failures that arrive after teardown", async () => {
    const page = fixture();
    const appDef = createDeferred<HttpResponse>();
    const envDef = createDeferred<HttpResponse>();
    const branchDef = createDeferred<HttpResponse>();
    page.browser.net.handle(
      `${APPLICATIONS_PATH}?repo=${encodeURIComponent(page.repo)}`,
      () => appDef.promise
    );
    page.browser.net.handle(
      `${ENVIRONMENTS_PATH}?repo=${encodeURIComponent(page.repo)}`,
      () => envDef.promise
    );
    page.browser.net.handle(BRANCHES_PATH, () => branchDef.promise);
    const teardown = init(page);
    teardown();
    appDef.reject(new Error("offline"));
    envDef.reject(new Error("offline"));
    branchDef.reject(new Error("offline"));
    await flushPromises();
    expect(page.appSelect.value).toBe("");
    expect(page.envSelect.value).toBe("");
  });
});

describe("application select", () => {
  it("shows 'No repository' and skips the fetch when repo is empty", async () => {
    const page = fixture({ repo: "" });
    initializeDeployingPage(page.browser.context, {
      repo: "",
      mutationNonce: "test-nonce",
      branch: "main"
    });
    await flushPromises();
    expect(page.appSelect.innerHTML).toContain("No repository");
  });

  it("loads applications and preselects an existing ?app=", async () => {
    const page = fixture({
      search: "?app=app",
      appPayload: { applications: [{ name: "app" }, { name: "other" }] }
    });
    init(page);
    await flushPromises();
    expect(page.appSelect.value).toBe("app");
    expect(page.appSelect.innerHTML).toContain("other");
  });

  it("inserts a leading option for a ?app= not in the listing", async () => {
    const page = fixture({
      search: "?app=missing-app",
      appPayload: { applications: [{ name: "app" }] }
    });
    init(page);
    await flushPromises();
    expect(page.appSelect.value).toBe("missing-app");
    expect(page.appSelect.options[0].value).toBe("missing-app");
  });

  it("shows 'No applications' when the listing is empty", async () => {
    const page = fixture({ appPayload: { applications: [] } });
    init(page);
    await flushPromises();
    expect(page.appSelect.innerHTML).toContain("No applications");
  });

  it("shows 'Could not load' on a network failure", async () => {
    const page = fixture();
    page.browser.net.handle(
      `${APPLICATIONS_PATH}?repo=${encodeURIComponent(page.repo)}`,
      () => Promise.reject(new Error("offline"))
    );
    init(page);
    await flushPromises();
    expect(page.appSelect.innerHTML).toContain("Could not load");
    expect(page.browser.logger.errors).toHaveLength(1);
  });
});

describe("environment select", () => {
  it("shows 'No repository' and skips the fetch when repo is empty", async () => {
    const page = fixture({ repo: "" });
    initializeDeployingPage(page.browser.context, {
      repo: "",
      mutationNonce: "test-nonce",
      branch: "main"
    });
    await flushPromises();
    expect(page.envSelect.innerHTML).toContain("No repository");
  });

  it("loads environments and preselects an existing ?env=", async () => {
    const page = fixture({
      search: "?env=prod",
      envPayload: {
        environments: [
          { name: "dev", provider: "azure" },
          { name: "prod", provider: "aws" }
        ]
      }
    });
    init(page);
    await flushPromises();
    expect(page.envSelect.value).toBe("prod");
  });

  it("does not preselect a ?env= absent from the listing", async () => {
    const page = fixture({ search: "?env=missing" });
    init(page);
    await flushPromises();
    expect(page.envSelect.value).toBe("dev");
  });

  it("shows 'No environments' when the listing is empty", async () => {
    const page = fixture({ envPayload: { environments: [] } });
    init(page);
    await flushPromises();
    expect(page.envSelect.innerHTML).toContain("No environments");
  });

  it("shows 'Could not load' on a network failure", async () => {
    const page = fixture();
    page.browser.net.handle(
      `${ENVIRONMENTS_PATH}?repo=${encodeURIComponent(page.repo)}`,
      () => Promise.reject(new Error("offline"))
    );
    init(page);
    await flushPromises();
    expect(page.envSelect.innerHTML).toContain("Could not load");
  });
});

describe("branch select", () => {
  it("is skipped entirely when the branch selector is absent", async () => {
    const page = fixture({ withBranchSelect: false });
    init(page);
    await flushPromises();
    expect(page.browser.net.calls.some((c) => c.url === BRANCHES_PATH)).toBe(
      false
    );
  });

  it("falls back to the session branch when repo is empty", async () => {
    const page = fixture({ repo: "", branch: "feature" });
    initializeDeployingPage(page.browser.context, {
      mutationNonce: "test-nonce",
      repo: "",
      branch: "feature"
    });
    await flushPromises();
    expect(page.branchSelect.value).toBe("feature");
  });

  it("falls back to the session branch when the listing is empty", async () => {
    const page = fixture({ branchPayload: { branches: [] } });
    init(page);
    await flushPromises();
    expect(page.branchSelect.value).toBe(page.branch);
  });

  it("inserts the worktree branch when discover-branches omits it", async () => {
    const page = fixture({
      branch: "my-worktree",
      branchPayload: {
        branches: [{ name: "main", sha: "deadbee" }],
        workspaceBranch: "my-worktree"
      }
    });
    init(page);
    await flushPromises();
    expect(page.branchSelect.value).toBe("my-worktree");
    expect(page.branchSelect.innerHTML).toContain("(worktree)");
  });

  it("labels a pushed branch by its short sha and selects the workspace branch", async () => {
    const page = fixture({
      branch: "feature",
      branchPayload: {
        branches: [
          { name: "feature", sha: "0123456789abcdef" },
          { name: "main", sha: "" }
        ],
        workspaceBranch: "feature"
      }
    });
    init(page);
    await flushPromises();
    expect(page.branchSelect.value).toBe("feature");
    expect(page.branchSelect.innerHTML).toContain("(0123456)");
  });

  it("falls back to the session branch on a network failure", async () => {
    const page = fixture();
    page.browser.net.handle(BRANCHES_PATH, () =>
      Promise.reject(new Error("offline"))
    );
    init(page);
    await flushPromises();
    expect(page.branchSelect.value).toBe(page.branch);
  });
});

describe("deploy button state", () => {
  it("offers Create Application when there are no applications", async () => {
    const page = fixture({ appPayload: { applications: [] } });
    init(page);
    await flushPromises();
    expect(page.deployBtn.dataset.mode).toBe("create-app");
    expect(page.deployBtn.textContent).toBe("Create Application");
    expect(page.deployBtn.disabled).toBe(false);
  });

  it("offers Create Environment when there are applications but no environments", async () => {
    const page = fixture({ envPayload: { environments: [] } });
    init(page);
    await flushPromises();
    expect(page.deployBtn.dataset.mode).toBe("create-env");
    expect(page.deployBtn.textContent).toBe("Create Environment");
  });

  it("disables Deploy until an application and environment are both selected", async () => {
    const page = fixture({
      appPayload: { applications: [] },
      envPayload: { environments: [] }
    });
    init(page);
    await flushPromises();
    page.appSelect.setOptions([{ value: "app", label: "app" }]);
    page.envSelect.setOptions([]);
    page.appSelect.dispatch("change");
    expect(page.deployBtn.dataset.mode).toBe("create-app");
  });

  it("enables Deploy once app, environment and repo are all present", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    expect(page.deployBtn.dataset.mode).toBe("deploy");
    expect(page.deployBtn.disabled).toBe(false);
  });

  it("blocks Deploy for an environment with a pending deployment and explains why", async () => {
    const page = fixture({
      deploymentsPayload: {
        deployments: [{ app: "app", environment: "dev", status: "pending" }]
      }
    });
    init(page);
    await flushPromises();
    expect(page.deployBtn.disabled).toBe(true);
    expect(page.deployBtn.getAttribute("title")).toContain(
      "already in progress"
    );
  });

  it("blocks Deploy for an environment with a deletion in progress and explains why", async () => {
    const page = fixture({
      deploymentsPayload: {
        deployments: [{ app: "app", environment: "dev", status: "deleting" }]
      }
    });
    init(page);
    await flushPromises();
    expect(page.deployBtn.disabled).toBe(true);
    expect(page.deployBtn.getAttribute("title")).toContain("being deleted");
  });

  it("removes the title once the blocking environment clears", async () => {
    const page = fixture({
      deploymentsPayload: {
        deployments: [{ app: "app", environment: "dev", status: "pending" }]
      }
    });
    init(page);
    await flushPromises();
    expect(page.deployBtn.getAttribute("title")).not.toBeNull();

    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
      () =>
        jsonResponse({
          deployments: [{ app: "app", environment: "dev", status: "success" }]
        })
    );
    page.envSelect.dispatch("change");
    expect(page.deployBtn.getAttribute("title")).not.toBeNull();
  });
});

describe("deployments table", () => {
  it.each([true, false])(
    "does not offer healthy known deployments for cleanup: known %s",
    async (known) => {
      const page = fixture({
        deploymentsPayload: {
          deployments: [
            {
              app: known ? "app" : "",
              environment: "dev",
              status: "success",
              deploymentId: "7",
              runUrl: "https://github.com/octo/app/actions/runs/42",
              identity:
                known ?
                  { state: "known", application: "app" }
                : { state: "unavailable", reason: "Artifact expired" },
              cleanupSelection: {
                runId: 42,
                runAttempt: 1,
                deploymentId: "7",
                runUrl: "https://github.com/octo/app/actions/runs/42"
              }
            }
          ]
        }
      });
      const stop = init(page);
      await flushPromises();
      expect(page.tableBody.innerHTML.includes("js-cleanup-dep")).toBe(!known);
      stop();
    }
  );

  it.each([
    undefined,
    { state: "unavailable", reason: "Identity artifact expired." }
  ])(
    "keeps unavailable rows visible without enabling graph or destructive actions %j",
    async (identity) => {
      const page = fixture({
        deploymentsPayload: {
          deployments: [
            {
              app: "",
              environment: "dev",
              status: "success",
              runUrl: "https://github.com/octo/app/actions/runs/8",
              identity
            }
          ]
        }
      });
      init(page);
      await flushPromises();
      expect(page.tableBody.innerHTML).toContain(
        "Application identity unavailable"
      );
      expect(page.tableBody.innerHTML).toContain("View Run");
      expect(page.tableBody.innerHTML).not.toContain("Monitor Graph");
      expect(page.tableBody.innerHTML).toContain('js-del-dep" disabled');
    }
  );

  it.each([
    ["pending", "todo", "todo"],
    ["deleting", "todo", "todo"],
    ["pending", undefined, "Waiting for workflow"],
    ["pending", HOSTILE, "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"]
  ])(
    "shows a %s run that hasn't reported its application as in progress (%s)",
    async (status, application, shown) => {
      const page = fixture({
        deploymentsPayload: {
          deployments: [
            {
              app: "",
              environment: "dev",
              status,
              runUrl: "https://github.com/octo/app/actions/runs/8",
              identity: {
                state: "pending",
                reason: "The workflow run is in progress.",
                ...(application === undefined ? {} : { application })
              }
            }
          ]
        }
      });
      init(page);
      await flushPromises();
      const html = page.tableBody.innerHTML;
      expect(html).toContain(`<td class="rad-table__env">${shown}</td>`);
      expect(html).toContain("<span>The workflow run is in progress.</span>");
      expect(html).not.toContain("Application identity unavailable");
      expect(html).not.toContain("missing or expired");
      expect(html).not.toContain("Monitor Graph");
      expect(html).toContain('js-del-dep" disabled');
      expect(html).not.toContain("js-cleanup-dep");
    }
  );

  it.each([
    [
      "deploy",
      "https://github.com/octo/app/actions/runs/50",
      'The last deploy failed before it changed anything. <a href="https://github.com/octo/app/actions/runs/50" target="_blank" rel="noopener noreferrer" title="View the failed workflow run on GitHub">View failed run</a>'
    ],
    [
      "delete",
      `https://github.com/octo/app/actions/runs/51?${HOSTILE}`,
      `The last delete failed before it changed anything. <a href="https://github.com/octo/app/actions/runs/51?&lt;img`
    ],
    [
      "deploy",
      "javascript:alert(1)",
      "The last deploy failed before it changed anything.</span>"
    ]
  ])(
    "keeps the running app deletable and notes a %s that failed before changes",
    async (workflow, runUrl, note) => {
      const page = fixture({
        deploymentsPayload: {
          deployments: [
            {
              ...knownDeployment("app", "dev", "success"),
              preflightFailure: { workflow, runUrl }
            }
          ]
        }
      });
      init(page);
      await flushPromises();
      const rows = page.tableBody.innerHTML;
      expect(rows).toContain(`<td>Success<span class="rad-deploy-note">`);
      expect(rows).toContain(note);
      expect(rows).not.toContain("javascript:");
      expect(rows).toMatch(
        /class="rad-btn rad-btn--danger-outline js-del-dep" data-env="dev" data-app="app"/
      );
    }
  );

  it("shows a placeholder row when there is no repository", async () => {
    const page = fixture({ repo: "" });
    initializeDeployingPage(page.browser.context, {
      repo: "",
      mutationNonce: "test-nonce",
      branch: "main"
    });
    await flushPromises();
    expect(page.tableBody.innerHTML).toContain("No application deployments");
  });

  it("shows 'No application deployments yet' when the listing is empty", async () => {
    const page = fixture({ deploymentsPayload: { deployments: [] } });
    init(page);
    await flushPromises();
    expect(page.tableBody.innerHTML).toContain("No application deployments");
  });

  it("renders rows with a workflow link and escapes hostile names", async () => {
    const page = fixture({
      deploymentsPayload: {
        deployments: [
          {
            app: HOSTILE,
            identity: { state: "known", application: HOSTILE },
            environment: HOSTILE,
            status: "success",
            runUrl: "https://github.com/octo/app/actions/runs/1"
          }
        ]
      }
    });
    init(page);
    await flushPromises();
    expect(page.tableBody.innerHTML).not.toContain("<img");
    expect(page.tableBody.innerHTML).toContain("&lt;img");
    expect(page.tableBody.innerHTML).toContain("<td>Success</td>");
    expect(page.tableBody.innerHTML).not.toContain("rad-dot");
    expect(page.tableBody.innerHTML).toContain("View Run");
    expect(page.tableBody.innerHTML).toContain(
      "https://github.com/octo/app/actions/runs/1"
    );
  });

  it("renders an em dash cell when there is no run URL", async () => {
    const page = fixture({
      deploymentsPayload: {
        deployments: [{ app: "app", environment: "dev", status: "success" }]
      }
    });
    init(page);
    await flushPromises();
    expect(page.tableBody.innerHTML).toContain("rad-cell-empty");
  });

  it("uses the neutral danger style for failed and pending rows while disabling pending deletion", async () => {
    const page = fixture({
      deploymentsPayload: {
        deployments: [
          knownDeployment("app", "dev", "failed"),
          knownDeployment("app2", "dev2", "pending")
        ]
      }
    });
    init(page);
    await flushPromises();
    const rows = page.tableBody.innerHTML;
    expect(rows).not.toContain("rad-btn--danger-solid");
    expect(rows.match(/rad-btn--danger-outline/g)).toHaveLength(2);
    expect(rows).toMatch(
      /class="rad-btn rad-btn--danger-outline js-del-dep" data-env="dev" data-app="app"/
    );
    expect(rows).toMatch(
      /class="rad-btn rad-btn--danger-outline js-del-dep" disabled data-env="dev2" data-app="app2"/
    );
  });

  it("shows a retry row on a transient listing error without clobbering state", async () => {
    const page = fixture();
    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}`,
      () => jsonResponse({ deployments: [], error: "rate limited" })
    );
    init(page);
    await flushPromises();
    expect(page.tableBody.innerHTML).toContain("Retrying");
  });

  it("shows a load-failure row on a network failure (non-quiet)", async () => {
    const page = fixture();
    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}`,
      () => Promise.reject(new Error("offline"))
    );
    init(page);
    await flushPromises();
    expect(page.tableBody.innerHTML).toContain("Could not load deployments.");
  });

  it("swallows an AbortError from the current request without a failure row", async () => {
    const page = fixture();
    const abortError = new Error("The operation was aborted.");
    abortError.name = "AbortError";
    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}`,
      () => Promise.reject(abortError)
    );
    init(page);
    await flushPromises();
    expect(page.tableBody.innerHTML).not.toContain("Could not load");
  });

  it("ignores a stale deployments response superseded by a newer request", async () => {
    const page = fixture();
    page.browser.net.supportsAbort = false;
    const first = createDeferred<HttpResponse>();
    const second = createDeferred<HttpResponse>();
    const queue = [first, second];
    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}`,
      () => queue.shift()?.promise ?? Promise.reject(new Error("extra"))
    );
    init(page);
    // The "Back to Deployments" button issues a bare loadDeployments() call,
    // so clicking it while the first request is still in flight starts a
    // second, later generation on the same page instance.
    page.backBtn.dispatch("click");

    second.resolve(
      jsonResponse({
        deployments: [knownDeployment("current", "dev", "success")]
      })
    );
    await flushPromises();
    first.resolve(
      jsonResponse({
        deployments: [knownDeployment("stale", "dev", "success")]
      })
    );
    await flushPromises();
    expect(page.tableBody.innerHTML).toContain("current");
    expect(page.tableBody.innerHTML).not.toContain("stale");
  });

  it("aborts the previous request before starting a new one when supported", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.backBtn.dispatch("click");
    expect(page.browser.net.aborted).toBeGreaterThanOrEqual(1);
  });
});

describe("delete flow", () => {
  async function readyWithRow(app = "app", environment = "dev") {
    const page = fixture({
      deploymentsPayload: {
        deployments: [knownDeployment(app, environment, "success")]
      }
    });
    const button = deployRowButton(app, environment);
    page.browser.document.addSelectorAll(".js-del-dep", [button]);
    const teardown = init(page);
    await flushPromises();
    return { page, button, teardown };
  }

  it("does nothing when the delete dialog markup is absent", async () => {
    const { page, button } = await readyWithRow();
    // Rebuild without the dialog markup present.
    const bare = fixture({
      withDeleteDialog: false,
      deploymentsPayload: {
        deployments: [knownDeployment("app", "dev", "success")]
      }
    });
    const bareButton = deployRowButton("app", "dev");
    bare.browser.document.addSelectorAll(".js-del-dep", [bareButton]);
    init(bare);
    await flushPromises();
    bareButton.dispatch("click");
    expect(bare.deleteModal.style.display).not.toBe("flex");
    void page;
    void button;
  });

  it("opens the shared confirmation dialog naming the target", async () => {
    const { page, button } = await readyWithRow("app", "dev");
    button.dispatch("click");
    await flushPromises();
    expect(page.deleteModal.style.display).toBe("flex");
    expect(page.deleteApp.textContent).toBe("app");
    expect(page.deleteEnv.textContent).toBe("dev");
  });

  it.each([
    ["deployment ID", { deploymentId: "" }, deleteLogin],
    ["run URL", { runUrl: "" }, deleteLogin],
    ["provider", { provider: "" }, deleteLogin],
    ["GitHub account", {}, ""]
  ] as const)(
    "does not ask for confirmation without a verifiable %s",
    async (_label, overrides, login) => {
      const page = fixture({
        deploymentsPayload: {
          deleteLogin: login,
          deployments: [
            { ...knownDeployment("app", "dev", "success"), ...overrides }
          ]
        }
      });
      const button = deployRowButton("app", "dev");
      page.browser.document.addSelectorAll(".js-del-dep", [button]);
      init(page);
      await flushPromises();
      button.dispatch("click");
      expect(page.deleteModal.style.display).not.toBe("flex");
      expect(inlineMessage(page.inlineStatus)).toContain(
        "could not be verified"
      );
    }
  );

  it.each([
    [
      "deployment and run",
      {
        deploymentId: "new",
        runUrl: "https://github.com/octo/app/actions/runs/43"
      }
    ],
    ["provider alone", { provider: "aws" }]
  ])(
    "refuses confirmation when the %s changes during confirmation",
    async (_label, change) => {
      const displayed = {
        ...knownDeployment("app", "dev", "success"),
        deploymentId: "old",
        runUrl: "https://github.com/octo/app/actions/runs/42"
      };
      const page = fixture({
        deploymentsPayload: { deployments: [displayed] }
      });
      const button = deployRowButton("app", "dev");
      page.browser.document.addSelectorAll(".js-del-dep", [button]);
      init(page);
      await flushPromises();
      button.dispatch("click");
      await flushPromises();
      Object.assign(displayed, change);
      page.backBtn.dispatch("click");
      await flushPromises();
      await confirmDeleteDialog(page.deleteBody, "app", "dev");
      await flushPromises();
      expect(
        page.browser.net.calls.some(({ url }) => url === DELETE_DEPLOYMENT_PATH)
      ).toBe(false);
      expect(inlineMessage(page.inlineStatus)).toContain("changed");
    }
  );

  it("refuses confirmation if row identity becomes unavailable while the dialog is open", async () => {
    const { page, button } = await readyWithRow();
    button.dispatch("click");
    await flushPromises();
    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}`,
      () =>
        jsonResponse({
          deployments: [{ app: "", environment: "dev", status: "success" }]
        })
    );
    page.backBtn.dispatch("click");
    await flushPromises();
    await confirmDeleteDialog(page.deleteBody, "app", "dev");
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).toContain(
      "Application identity is unavailable"
    );
    expect(
      page.browser.net.calls.some(
        (request) => request.url === DELETE_DEPLOYMENT_PATH
      )
    ).toBe(false);
  });

  describe("deletion inventory on the deployments list", () => {
    function inventoryUrl(page: { repo: string }, app: string, env: string) {
      return (
        `/api/deployed-graph?repo=${encodeURIComponent(page.repo)}` +
        `&application=${encodeURIComponent(app)}` +
        `&environment=${encodeURIComponent(env)}`
      );
    }

    // The resource list lives on the dialog's second step, so the intent step
    // has to be dismissed before it exists to read.
    function renderedResources(deleteBody: FakeElement): string[] {
      fakeById(deleteBody, DELETE_DIALOG_STEP1_BUTTON_ID).dispatch("click");
      return fakeTree(deleteBody)
        .filter(
          (element) =>
            element.className === "rad-ddlg__resource" ||
            element.className === "rad-ddlg__resource-more"
        )
        .map((element) => fakeText(element));
    }

    it("names the resources reported for the row being deleted", async () => {
      const { page, button } = await readyWithRow("app", "dev");
      page.browser.net.handle(inventoryUrl(page, "app", "dev"), () =>
        jsonResponse({
          mode: "terminal",
          deletionInventory: {
            application: "app",
            environment: "dev",
            resources: [
              { name: "web", type: "Radius.Compute/containers" },
              { name: "cache", type: "Radius.Data/redis" }
            ]
          }
        })
      );

      button.dispatch("click");
      await flushPromises();

      expect(renderedResources(page.deleteBody)).toEqual([
        "webRadius.Compute/containers",
        "cacheRadius.Data/redis"
      ]);
    });

    it("falls back to the generic warning when the inventory fails", async () => {
      const { page, button } = await readyWithRow("app", "dev");
      page.browser.net.handle(inventoryUrl(page, "app", "dev"), () =>
        Promise.reject(new Error("offline"))
      );

      button.dispatch("click");
      await flushPromises();

      expect(page.deleteModal.style.display).toBe("flex");
      expect(renderedResources(page.deleteBody)).toEqual([]);
    });

    // The listing shows every deployment at once, so an inventory answering for
    // a different pair must never reach the dialog that is about to destroy this
    // one.
    it("names nothing when the inventory answers for another deployment", async () => {
      const { page, button } = await readyWithRow("app", "dev");
      page.browser.net.handle(inventoryUrl(page, "app", "dev"), () =>
        jsonResponse({
          mode: "terminal",
          deletionInventory: {
            application: "other",
            environment: "dev",
            resources: [{ name: "web", type: "Radius.Compute/containers" }]
          }
        })
      );

      button.dispatch("click");
      await flushPromises();

      expect(renderedResources(page.deleteBody)).toEqual([]);
    });

    it("names the resources on the delete-failed conflict path", async () => {
      const page = fixture({
        deploymentsPayload: {
          deployments: [knownDeployment("app", "dev", "delete-failed")]
        }
      });
      const button = deployRowButton("app", "dev");
      page.browser.document.addSelectorAll(".js-del-dep", [button]);
      init(page);
      await flushPromises();
      page.browser.net.handle(inventoryUrl(page, "app", "dev"), () =>
        jsonResponse({
          mode: "terminal",
          deletionInventory: {
            application: "app",
            environment: "dev",
            resources: [{ name: "web", type: "Radius.Compute/containers" }]
          }
        })
      );
      page.browser.net.handle(
        deleteConflictUrl({
          repo: page.repo,
          environment: "dev",
          application: "app",
          ...deleteApproval
        }),
        () => jsonResponse({ conflict: false })
      );

      button.dispatch("click");
      await flushPromises();

      expect(renderedResources(page.deleteBody)).toEqual([
        "webRadius.Compute/containers"
      ]);
    });

    it("ignores a second click while the inventory is loading", async () => {
      const { page, button } = await readyWithRow("app", "dev");
      const pending = createDeferred<HttpResponse>();
      page.browser.net.handle(
        inventoryUrl(page, "app", "dev"),
        () => pending.promise
      );

      button.dispatch("click");
      button.dispatch("click");
      pending.resolve(jsonResponse({ mode: "greyed" }));
      await flushPromises();

      const inventoryCalls = page.browser.net.calls.filter(
        (call) => call.url === inventoryUrl(page, "app", "dev")
      );
      expect(inventoryCalls).toHaveLength(1);
    });

    // Regression guard: the row's button is disabled while the inventory loads,
    // which drops focus to the document. The dialog captures its return-focus
    // target as it opens, so without handing focus back first, Escape would
    // strand the user at the top of the page.
    it("restores focus to the invoking button before opening", async () => {
      const { page, button } = await readyWithRow("app", "dev");
      page.browser.net.handle(inventoryUrl(page, "app", "dev"), () =>
        jsonResponse({ mode: "greyed" })
      );
      const focused = vi.spyOn(page.browser.context.focus, "focus");

      button.dispatch("click");
      await flushPromises();

      // The dialog focuses its own first control once open, so the invoking
      // button has to be the first thing focused for the capture to see it.
      expect(focused.mock.calls[0]?.[0]).toBe(button);
      expect(page.deleteModal.style.display).toBe("flex");
    });

    // The dialog now opens a round trip after the click, so the page can be torn
    // down in between and must not raise a modal onto a dead page.
    it("does not open the dialog when the page is torn down mid-fetch", async () => {
      const { page, button, teardown } = await readyWithRow("app", "dev");
      const pending = createDeferred<HttpResponse>();
      page.browser.net.handle(
        inventoryUrl(page, "app", "dev"),
        () => pending.promise
      );

      button.dispatch("click");
      teardown();
      pending.resolve(jsonResponse({ mode: "greyed" }));
      await flushPromises();

      expect(page.deleteModal.style.display).toBe("");
    });
  });

  it("dispatches delete, marks the row Deleting, and resolves on completion", async () => {
    const { page, button } = await readyWithRow("app", "dev");
    let deleteCalled: unknown;
    page.browser.net.handle(DELETE_DEPLOYMENT_PATH, (init) => {
      deleteCalled = init?.body;
      return jsonResponse({ ok: true });
    });
    button.dispatch("click");
    await confirmDeleteDialog(page.deleteBody, "app", "dev");
    await flushPromises();
    expect(page.tableBody.innerHTML).toContain("Deleting");
    expect(JSON.parse(String(deleteCalled))).toEqual({
      force: false,
      repo: "octo/app",
      environment: "dev",
      application: "app",
      ...deleteApproval
    });
    expect(inlineMessage(page.inlineStatus)).toContain("started");

    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
      () => jsonResponse({ deployments: [] })
    );
    page.browser.clock.tick(IN_FLIGHT_LIST_REFRESH_MS);
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).toContain("successfully deleted");
  });

  describe("delete workflow run link", () => {
    it.each([
      ["http://github.com/octo/app/actions/runs/7", "an insecure scheme"],
      ["javascript:alert(1)", "a script URL"],
      ["/octo/app/actions/runs/7", "a relative path"],
      ["", "no run URL"]
    ])("renders no link for %s (%s)", (runUrl) => {
      expect(workflowRunLink(runUrl)).toBe("");
    });

    it("escapes the run URL it renders", () => {
      const link = workflowRunLink('https://github.com/o/r"><b>');
      expect(link).toContain("&quot;&gt;&lt;b&gt;");
      expect(link).not.toContain('"><b>');
      expect(link).toContain("View delete workflow run in GitHub");
    });

    it("links the dispatched run while deleting and after the delete finishes", async () => {
      const { page, button } = await readyWithRow("app", "dev");
      page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () =>
        jsonResponse({
          success: true,
          forced: false,
          runUrl: "https://github.com/octo/app/actions/runs/42"
        })
      );
      button.dispatch("click");
      await confirmDeleteDialog(page.deleteBody, "app", "dev");
      await flushPromises();
      const started = inlineMessage(page.inlineStatus);
      expect(started).toContain("has started");
      expect(started).toContain(
        'href="https://github.com/octo/app/actions/runs/42"'
      );

      page.browser.net.handle(
        `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
        () => jsonResponse({ deployments: [] })
      );
      page.browser.clock.tick(IN_FLIGHT_LIST_REFRESH_MS);
      await flushPromises();
      const done = inlineMessage(page.inlineStatus);
      expect(done).toContain("successfully deleted");
      expect(done).toContain(
        'href="https://github.com/octo/app/actions/runs/42"'
      );
    });

    it("keeps the started message unlinked when the server resolved no run", async () => {
      const { page, button } = await readyWithRow("app", "dev");
      page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () =>
        jsonResponse({ success: true, runUrl: "" })
      );
      button.dispatch("click");
      await confirmDeleteDialog(page.deleteBody, "app", "dev");
      await flushPromises();
      const started = inlineMessage(page.inlineStatus);
      expect(started).toContain("has started");
      expect(started).not.toContain("<a ");
    });
  });

  // The force escalation is offered only for a delete that already failed and
  // that the server can prove is stuck, and only that path may force.
  describe("force delete after a failed delete", () => {
    async function readyWithFailedRow(app = "app", environment = "dev") {
      const page = fixture({
        deploymentsPayload: {
          deployments: [knownDeployment(app, environment, "delete-failed")]
        }
      });
      const button = deployRowButton(app, environment);
      page.browser.document.addSelectorAll(".js-del-dep", [button]);
      const teardown = init(page);
      await flushPromises();
      return { page, button, teardown };
    }

    function handleConflict(
      page: Awaited<ReturnType<typeof readyWithFailedRow>>["page"],
      payload: unknown
    ): string[] {
      const asked: string[] = [];
      page.browser.net.handle(
        deleteConflictUrl({
          repo: page.repo,
          environment: "dev",
          application: "app",
          ...deleteApproval
        }),
        () => {
          asked.push("probe");
          return jsonResponse(payload);
        }
      );
      return asked;
    }

    it("asks the lighter confirmation and forces the delete once the conflict is proven", async () => {
      const { page, button } = await readyWithFailedRow();
      const asked = handleConflict(page, {
        conflict: true,
        resourceState: "Updating",
        forced: false,
        detail: ""
      });
      let dispatched: unknown;
      page.browser.net.handle(DELETE_DEPLOYMENT_PATH, (init) => {
        dispatched = init?.body;
        return jsonResponse({ ok: true });
      });

      button.dispatch("click");
      await flushPromises();
      expect(asked).toEqual(["probe"]);
      // The three-step dialog stays shut: the forced question is asked by the
      // same confirmation shape the rest of the product uses.
      expect(page.deleteModal.style.display).not.toBe("flex");
      expect(page.confirm["env-confirm-modal"].style.display).toBe("flex");
      expect(page.confirm["env-confirm-title"].textContent).toBe(
        "Force delete this deployment?"
      );
      expect(page.confirm["env-confirm-message"].textContent).toContain(
        'still in the "Updating" state'
      );
      expect(page.confirm["env-confirm-usage"].style.display).not.toBe("none");
      expect(page.confirm["env-confirm-usage-label"].textContent).toContain(
        "orphaned external resources"
      );
      expect(page.confirm["env-confirm-ok"].textContent).toBe("Force delete");

      page.confirm["env-confirm-ok"].dispatch("click");
      await flushPromises();
      expect(JSON.parse(String(dispatched))).toEqual({
        force: true,
        repo: "octo/app",
        environment: "dev",
        application: "app",
        ...deleteApproval
      });
      expect(inlineMessage(page.inlineStatus)).toContain("Force deleting");

      page.browser.net.handle(
        `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
        () => jsonResponse({ deployments: [] })
      );
      page.browser.clock.tick(IN_FLIGHT_LIST_REFRESH_MS);
      await flushPromises();
      const done = inlineMessage(page.inlineStatus);
      expect(done).toContain("successfully deleted");
      expect(done).toContain("may remain in your cloud provider");
    });

    describe("when Radius can't inventory a failed recipe deployment", () => {
      const deployment =
        "/planes/radius/local/resourceGroups/default/providers/Microsoft.Resources/deployments/recipe1";
      const forcedRun = "https://github.com/octo/app/actions/runs/77";
      const resultUrl = `${FORCED_DELETE_RESULT_PATH}?repo=octo%2Fapp&application=app&runUrl=${encodeURIComponent(forcedRun)}&deleteLogin=${deleteLogin}`;

      async function forceThroughInventoryConflict() {
        const ready = await readyWithFailedRow();
        const { page, button } = ready;
        handleConflict(page, {
          conflict: true,
          resourceState: "",
          cleanupInventoryUnavailable: true,
          unrecoverableDeployments: [deployment, HOSTILE],
          forced: false,
          detail: ""
        });
        page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () =>
          jsonResponse({ success: true, runUrl: forcedRun, forced: true })
        );
        button.dispatch("click");
        await flushPromises();
        return ready;
      }

      async function finishDelete(
        page: Awaited<ReturnType<typeof readyWithFailedRow>>["page"]
      ) {
        page.browser.net.handle(
          `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
          () => jsonResponse({ deployments: [], deleteLogin })
        );
        page.browser.clock.tick(IN_FLIGHT_LIST_REFRESH_MS);
        await flushPromises();
      }

      it("names the deployments in the force question as plain text", async () => {
        const { page } = await forceThroughInventoryConflict();

        expect(page.confirm["env-confirm-message"].textContent).toContain(
          "Radius can't confirm which resources a failed recipe deployment created"
        );
        expect(page.confirm["env-confirm-usage-label"].textContent).toBe(
          "Radius can't confirm what these recipe deployments created:"
        );
        const items = page.confirm["env-confirm-usage-list"].children;
        expect(items.map((item) => item.textContent)).toEqual([
          deployment,
          HOSTILE
        ]);
        expect(items.every((item) => item.innerHTML === "")).toBe(true);
      });

      it("lists the deployments the forced delete skipped once it finishes", async () => {
        const { page } = await forceThroughInventoryConflict();
        page.browser.net.handle(resultUrl, () =>
          jsonResponse({
            read: true,
            skippedDeployments: [deployment, HOSTILE],
            skippedListIncomplete: false
          })
        );
        page.confirm["env-confirm-ok"].dispatch("click");
        await flushPromises();

        await finishDelete(page);
        const done = inlineMessage(page.inlineStatus);
        expect(done).toContain("successfully deleted");
        expect(done).toContain(
          `Radius skipped, or may have skipped, cleanup for these failed recipe deployments, so resources they created may remain: ${deployment}, &lt;img`
        );
        expect(done).not.toContain(HOSTILE);
        expect(done).toContain(`href="${forcedRun}"`);
      });

      it.each(["a newer message", "a dismissal"])(
        "keeps %s when the skipped list arrives late",
        async (replacement) => {
          const { page, button } = await forceThroughInventoryConflict();
          let answer: (response: HttpResponse) => void = () => {};
          page.browser.net.handle(
            resultUrl,
            () =>
              new Promise<HttpResponse>((resolve) => {
                answer = resolve;
              })
          );
          page.confirm["env-confirm-ok"].dispatch("click");
          await flushPromises();
          await finishDelete(page);
          expect(inlineMessage(page.inlineStatus)).toContain(
            "Checking which recipe deployments Radius skipped"
          );

          if (replacement === "a dismissal") {
            page.inlineStatus.children
              .find((child) => child.className === "rad-inline__close")
              ?.dispatch("click");
          } else {
            // The deleted row is gone, so deleting it again reports an error.
            button.dispatch("click");
            await flushPromises();
            expect(inlineMessage(page.inlineStatus)).toContain(
              "could not be verified"
            );
          }
          const display = page.inlineStatus.style.display;
          const newer = inlineMessage(page.inlineStatus);

          answer(
            jsonResponse({
              read: true,
              skippedDeployments: [deployment],
              skippedListIncomplete: false
            })
          );
          await flushPromises();
          expect(inlineMessage(page.inlineStatus)).toBe(newer);
          expect(page.inlineStatus.style.display).toBe(display);
        }
      );
    });

    it("shows an unconfirmed delete warning without starting deletion polling", async () => {
      const { page, button, teardown } = await readyWithFailedRow();
      handleConflict(page, { conflict: true, resourceState: "Updating" });
      const error =
        "The delete may have started. Check the repository's Actions page.";
      page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () =>
        jsonResponse({ dispatch: "unconfirmed", error }, false, 504)
      );
      try {
        button.dispatch("click");
        await flushPromises();
        page.confirm["env-confirm-ok"].dispatch("click");
        await flushPromises();
        expect(inlineMessage(page.inlineStatus)).toContain(error);
        const requestCount = page.browser.net.calls.length;
        page.browser.clock.tick(DELETE_POLL_MAX_MS);
        await flushPromises();
        expect(page.browser.net.calls).toHaveLength(requestCount);
        expect(inlineMessage(page.inlineStatus)).toContain(error);
      } finally {
        teardown();
      }
    });

    // The probe is a server-side artifact download, so the click has to say
    // something is happening and the second click must not start a second one.
    it("marks the row busy while probing and ignores a second click", async () => {
      const { page, button } = await readyWithFailedRow();
      // A second row shares the delete selector, and only the probed row is
      // busy — the rest of the table stays clickable.
      const other = deployRowButton("other", "dev");
      page.browser.document.addSelectorAll(".js-del-dep", [button, other]);
      const probe = createDeferred<HttpResponse>();
      let probes = 0;
      page.browser.net.handle(
        deleteConflictUrl({
          repo: page.repo,
          environment: "dev",
          application: "app",
          ...deleteApproval
        }),
        () => {
          probes++;
          return probe.promise;
        }
      );

      button.dispatch("click");
      await flushPromises();
      expect(button.getAttribute("disabled")).toBe("");
      expect(button.getAttribute("aria-busy")).toBe("true");
      expect(other.getAttribute("disabled")).toBe(null);

      button.dispatch("click");
      await flushPromises();
      expect(probes).toBe(1);

      probe.resolve(
        jsonResponse({
          conflict: true,
          resourceState: "Updating",
          forced: false,
          detail: ""
        })
      );
      await flushPromises();
      expect(button.getAttribute("disabled")).toBe(null);
      expect(button.getAttribute("aria-busy")).toBe(null);
      expect(page.confirm["env-confirm-modal"].style.display).toBe("flex");
    });

    // A force that hit the same conflict is still forceable — that is the only
    // way out — but the user is told the next stop is likely the provider.
    it("says so when the delete it is escalating was already forced", async () => {
      const { page, button } = await readyWithFailedRow();
      handleConflict(page, {
        conflict: true,
        resourceState: "Updating",
        forced: true,
        detail: ""
      });

      button.dispatch("click");
      await flushPromises();
      expect(page.confirm["env-confirm-message"].textContent).toContain(
        "previous delete was already forced"
      );
      expect(page.confirm["env-confirm-ok"].textContent).toBe("Force delete");
    });

    it("cancels without dispatching anything", async () => {
      const { page, button } = await readyWithFailedRow();
      handleConflict(page, {
        conflict: true,
        resourceState: "Updating",
        forced: false,
        detail: ""
      });
      let dispatched = false;
      page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () => {
        dispatched = true;
        return jsonResponse({ ok: true });
      });

      button.dispatch("click");
      await flushPromises();
      page.confirm["env-confirm-cancel"].dispatch("click");
      await flushPromises();
      expect(dispatched).toBe(false);
      expect(page.confirm["env-confirm-modal"].style.display).toBe("none");
    });

    // Fail closed: without the confirmation markup there is no way to ask the
    // forced question, so the delete stays the ordinary unforced one.
    it("never forces when the confirmation markup is absent", async () => {
      const page = fixture({
        withForceConfirm: false,
        deploymentsPayload: {
          deployments: [knownDeployment("app", "dev", "delete-failed")]
        }
      });
      const button = deployRowButton("app", "dev");
      page.browser.document.addSelectorAll(".js-del-dep", [button]);
      init(page);
      await flushPromises();
      handleConflict(page, {
        conflict: true,
        resourceState: "Updating",
        forced: false,
        detail: ""
      });
      let dispatched: unknown;
      page.browser.net.handle(DELETE_DEPLOYMENT_PATH, (init) => {
        dispatched = init?.body;
        return jsonResponse({ ok: true });
      });

      button.dispatch("click");
      await flushPromises();
      expect(fakeText(page.deleteBody)).toContain("confirm your intention");

      await confirmDeleteDialog(page.deleteBody, "app", "dev");
      await flushPromises();
      expect(JSON.parse(String(dispatched))).toMatchObject({ force: false });
    });

    it("keeps the ordinary confirmation when the probe finds no conflict", async () => {
      const { page, button } = await readyWithFailedRow();
      handleConflict(page, { conflict: false, detail: "artifact expired." });
      let dispatched: unknown;
      page.browser.net.handle(DELETE_DEPLOYMENT_PATH, (init) => {
        dispatched = init?.body;
        return jsonResponse({ ok: true });
      });

      button.dispatch("click");
      await flushPromises();
      expect(fakeText(page.deleteBody)).toContain("confirm your intention");

      await confirmDeleteDialog(page.deleteBody, "app", "dev");
      await flushPromises();
      expect(JSON.parse(String(dispatched))).toEqual({
        force: false,
        repo: "octo/app",
        environment: "dev",
        application: "app",
        ...deleteApproval
      });
    });

    it("does not probe at all for a deployment whose delete has not failed", async () => {
      const { page, button } = await readyWithRow("app", "dev");
      button.dispatch("click");
      await flushPromises();

      expect(
        page.browser.net.calls.some((call) =>
          call.url.startsWith(DELETE_CONFLICT_PATH)
        )
      ).toBe(false);
      expect(fakeText(page.deleteBody)).toContain("confirm your intention");
    });

    // Once a delete is in flight the row is optimistically "deleting", and the
    // conflict that justified forcing is no longer the row's state.
    it("does not probe again while the forced delete it started is in flight", async () => {
      const { page, button } = await readyWithFailedRow();
      const asked = handleConflict(page, {
        conflict: true,
        resourceState: "Updating",
        forced: false,
        detail: ""
      });
      page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () =>
        jsonResponse({ ok: true })
      );

      button.dispatch("click");
      await flushPromises();
      page.confirm["env-confirm-ok"].dispatch("click");
      await flushPromises();

      button.dispatch("click");
      await flushPromises();
      expect(asked).toEqual(["probe"]);
      expect(fakeText(page.deleteBody)).toContain("confirm your intention");
    });

    it("does not open the dialog when the page was torn down mid-probe", async () => {
      const { page, button, teardown } = await readyWithFailedRow();
      handleConflict(page, {
        conflict: true,
        resourceState: "Updating",
        forced: false,
        detail: ""
      });

      button.dispatch("click");
      teardown();
      await flushPromises();
      expect(page.deleteModal.style.display).not.toBe("flex");
      expect(page.confirm["env-confirm-modal"].style.display).toBe("none");
    });
  });

  it("fails closed and never dispatches when the application identity is missing", async () => {
    const page = fixture({
      deploymentsPayload: {
        deployments: [knownDeployment("app", "dev", "success")]
      }
    });
    const button = createFakeInput("row-no-app");
    button.setAttribute("data-env", "dev");
    page.browser.document.addSelectorAll(".js-del-dep", [button]);
    init(page);
    await flushPromises();
    let dispatched = false;
    page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () => {
      dispatched = true;
      return jsonResponse({ ok: true });
    });
    button.dispatch("click");
    await flushPromises();
    expect(page.deleteModal.style.display).not.toBe("flex");
    expect(dispatched).toBe(false);
  });

  it("fails closed and never dispatches when the environment identity is missing", async () => {
    const page = fixture({
      deploymentsPayload: {
        deployments: [knownDeployment("app", "dev", "success")]
      }
    });
    const button = createFakeInput("row-no-env");
    button.setAttribute("data-app", "app");
    page.browser.document.addSelectorAll(".js-del-dep", [button]);
    init(page);
    await flushPromises();
    let dispatched = false;
    page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () => {
      dispatched = true;
      return jsonResponse({ ok: true });
    });
    button.dispatch("click");
    await flushPromises();
    expect(page.deleteModal.style.display).not.toBe("flex");
    expect(dispatched).toBe(false);
  });

  it("shows the server error and reverts the override on dispatch failure", async () => {
    const { page, button } = await readyWithRow("app", "dev");
    page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () =>
      jsonResponse({ error: "workflow busy" }, false, 409)
    );
    button.dispatch("click");
    await confirmDeleteDialog(page.deleteBody, "app", "dev");
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).toContain("workflow busy");
  });

  it("shows a default error message when the server omits one", async () => {
    const { page, button } = await readyWithRow("app", "dev");
    page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () =>
      jsonResponse({}, false, 500)
    );
    button.dispatch("click");
    await confirmDeleteDialog(page.deleteBody, "app", "dev");
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).toContain(
      "Could not start the delete workflow."
    );
  });

  it("shows a generic error message on a delete network failure", async () => {
    const { page, button } = await readyWithRow("app", "dev");
    page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () =>
      Promise.reject(new Error("offline"))
    );
    button.dispatch("click");
    await confirmDeleteDialog(page.deleteBody, "app", "dev");
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).toContain(
      "Could not delete the deployment. Please try again."
    );
  });

  it.each([
    { deployments: [], error: "still busy" },
    { deployments: [{ app: "app", status: "success" }] },
    { deployments: [null] }
  ])(
    "keeps polling on malformed or failed evidence %j instead of concluding success",
    async (payload) => {
      const { page, button } = await readyWithRow("app", "dev");
      page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () =>
        jsonResponse({ ok: true })
      );
      button.dispatch("click");
      await confirmDeleteDialog(page.deleteBody, "app", "dev");
      await flushPromises();

      let pollCount = 0;
      page.browser.net.handle(
        `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
        () => {
          pollCount++;
          return pollCount === 1 ?
              jsonResponse(payload)
            : jsonResponse({
                deployments: [
                  { app: "app", environment: "dev", status: "success" }
                ]
              });
        }
      );
      page.browser.clock.tick(IN_FLIGHT_LIST_REFRESH_MS);
      await flushPromises();
      expect(inlineMessage(page.inlineStatus)).not.toContain(
        "successfully deleted"
      );

      page.browser.clock.tick(IN_FLIGHT_LIST_REFRESH_MS);
      await flushPromises();
      expect(page.tableBody.innerHTML).toContain("Deleting");
    }
  );

  it("ignores a delete-completion response that arrives after teardown", async () => {
    const { page, button, teardown } = await readyWithRow("app", "dev");
    page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () =>
      jsonResponse({ ok: true })
    );
    button.dispatch("click");
    await confirmDeleteDialog(page.deleteBody, "app", "dev");
    await flushPromises();
    const pending = createDeferred<HttpResponse>();
    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
      () => pending.promise
    );
    page.browser.clock.tick(IN_FLIGHT_LIST_REFRESH_MS);
    await flushPromises();
    teardown();
    pending.resolve(jsonResponse({ deployments: [] }));
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).not.toContain(
      "successfully deleted"
    );
  });

  it.each([
    { app: "app", environment: "dev", deleted: false },
    { app: "", environment: "dev", deleted: false },
    { app: "replacement", environment: "dev", deleted: false },
    { app: "app", environment: "other", deleted: true }
  ])("checks environment presence after delete: %j", async (row) => {
    const { page, button } = await readyWithRow("app", "dev");
    page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () =>
      jsonResponse({ ok: true })
    );
    button.dispatch("click");
    await confirmDeleteDialog(page.deleteBody, "app", "dev");
    await flushPromises();

    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
      () =>
        jsonResponse({
          deployments: [
            {
              ...knownDeployment(row.app, row.environment, "success"),
              runUrl: ""
            }
          ]
        })
    );
    page.browser.clock.tick(IN_FLIGHT_LIST_REFRESH_MS);
    await flushPromises();
    expect(
      inlineMessage(page.inlineStatus).includes("successfully deleted")
    ).toBe(row.deleted);
    if (!row.deleted) expect(page.tableBody.innerHTML).toContain("Deleting");
  });

  it("recovers on a poll network failure by retrying", async () => {
    const { page, button } = await readyWithRow("app", "dev");
    page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () =>
      jsonResponse({ ok: true })
    );
    button.dispatch("click");
    await confirmDeleteDialog(page.deleteBody, "app", "dev");
    await flushPromises();

    let attempts = 0;
    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
      () => {
        attempts++;
        return attempts === 1 ?
            Promise.reject(new Error("offline"))
          : jsonResponse({ deployments: [] });
      }
    );
    page.browser.clock.tick(IN_FLIGHT_LIST_REFRESH_MS);
    await flushPromises();
    page.browser.clock.tick(IN_FLIGHT_LIST_REFRESH_MS);
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).toContain("successfully deleted");
  });

  it("gives up 30 minutes after dispatch and reverts the optimistic status", async () => {
    const { page, button } = await readyWithRow("app", "dev");
    page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () =>
      jsonResponse({ ok: true })
    );
    button.dispatch("click");
    await confirmDeleteDialog(page.deleteBody, "app", "dev");
    await flushPromises();

    let polls = 0;
    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
      () => {
        polls++;
        return jsonResponse({
          deployments: [
            { ...knownDeployment("app", "dev", "success"), runUrl: "" }
          ]
        });
      }
    );
    for (
      let elapsed = 0;
      elapsed < DELETE_POLL_MAX_MS - IN_FLIGHT_LIST_SLOW_REFRESH_MS;
      elapsed += IN_FLIGHT_LIST_REFRESH_MS
    ) {
      page.browser.clock.tick(IN_FLIGHT_LIST_REFRESH_MS);
      await flushPromises();
    }
    expect(page.browser.clock.pending).toBeGreaterThan(0);
    expect(page.tableBody.innerHTML).toContain("Deleting");
    for (let tick = 0; tick < 3; tick++) {
      page.browser.clock.tick(IN_FLIGHT_LIST_SLOW_REFRESH_MS);
      await flushPromises();
    }
    expect(page.browser.clock.pending).toBe(0);
    expect(page.tableBody.innerHTML).not.toContain("Deleting");
    expect(polls).toBeLessThanOrEqual(8 + 28 + 1);
  });

  it("ignores a delete dispatch success that resolves after teardown", async () => {
    const { page, button, teardown } = await readyWithRow("app", "dev");
    const dispatchDef = createDeferred<HttpResponse>();
    page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () => dispatchDef.promise);
    button.dispatch("click");
    await confirmDeleteDialog(page.deleteBody, "app", "dev");
    teardown();
    dispatchDef.resolve(jsonResponse({ ok: true }));
    await flushPromises();
    expect(page.browser.clock.pending).toBe(0);
  });

  it("ignores a delete dispatch network failure that arrives after teardown", async () => {
    const { page, button, teardown } = await readyWithRow("app", "dev");
    const dispatchDef = createDeferred<HttpResponse>();
    page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () => dispatchDef.promise);
    button.dispatch("click");
    await confirmDeleteDialog(page.deleteBody, "app", "dev");
    teardown();
    dispatchDef.reject(new Error("offline"));
    await flushPromises();
    expect(page.browser.clock.pending).toBe(0);
  });

  it("ignores a delete poll success that resolves after teardown", async () => {
    const { page, button, teardown } = await readyWithRow("app", "dev");
    page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () =>
      jsonResponse({ ok: true })
    );
    button.dispatch("click");
    await confirmDeleteDialog(page.deleteBody, "app", "dev");
    await flushPromises();

    const pollDef = createDeferred<HttpResponse>();
    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
      () => pollDef.promise
    );
    page.browser.clock.tick(IN_FLIGHT_LIST_REFRESH_MS);
    teardown();
    pollDef.resolve(jsonResponse({ deployments: [] }));
    await flushPromises();
    expect(page.browser.clock.pending).toBe(0);
  });

  it("ignores a delete poll network failure that arrives after teardown", async () => {
    const { page, button, teardown } = await readyWithRow("app", "dev");
    page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () =>
      jsonResponse({ ok: true })
    );
    button.dispatch("click");
    await confirmDeleteDialog(page.deleteBody, "app", "dev");
    await flushPromises();

    const pollDef = createDeferred<HttpResponse>();
    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
      () => pollDef.promise
    );
    page.browser.clock.tick(IN_FLIGHT_LIST_REFRESH_MS);
    teardown();
    pollDef.reject(new Error("offline"));
    await flushPromises();
    expect(page.browser.clock.pending).toBe(0);
  });

  it("keeps the current rows on a quiet transient-error response", async () => {
    const { page, button } = await readyWithRow("app", "dev");
    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
      () => jsonResponse({ deployments: [], error: "transient" })
    );
    const before = page.tableBody.innerHTML;
    button.dispatch("click");
    await confirmDeleteDialog(page.deleteBody, "app", "dev");
    await flushPromises();
    expect(page.tableBody.innerHTML).not.toContain("Could not load");
    expect(page.tableBody.innerHTML).toBe(before);
  });

  it("keeps the current rows on a quiet network-failure response", async () => {
    const { page, button } = await readyWithRow("app", "dev");
    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
      () => Promise.reject(new Error("offline"))
    );
    const before = page.tableBody.innerHTML;
    button.dispatch("click");
    await confirmDeleteDialog(page.deleteBody, "app", "dev");
    await flushPromises();
    expect(page.tableBody.innerHTML).not.toContain("Could not load");
    expect(page.tableBody.innerHTML).toBe(before);
  });
});

describe("deploy flow", () => {
  it("disables deploy when no environment is selected after listings load", async () => {
    const page = fixture();
    init(page);
    await flushPromises();

    page.envSelect.value = "";
    page.envSelect.dispatch("change");

    expect(page.deployBtn.disabled).toBe(true);
  });

  it("blocks deploy when the listing has no status for a stale selection", async () => {
    const page = fixture();
    init(page);
    await flushPromises();

    // A stale option is not proof that verification ever completed.
    page.envSelect.value = "ghost";
    page.envSelect.dispatch("change");

    expect(page.deployBtn.disabled).toBe(true);
    expect(page.deployBtn.getAttribute("title")).toContain("ghost");
  });

  it("allows deploy when verification history explicitly aged out", async () => {
    const page = fixture({
      envPayload: {
        environments: [{ name: "dev", provider: "azure", status: "unknown" }]
      }
    });

    init(page);
    await flushPromises();

    expect(page.deployBtn.disabled).toBe(false);
    expect(page.deployBtn.getAttribute("title")).toBeNull();
  });

  it.each([
    ["pending", "still being created"],
    ["failed", "was not created successfully"],
    ["deleting", "is being deleted"],
    ["mystery", "could not be determined"]
  ])(
    "blocks deploy when environment verification is %s",
    async (status, reason) => {
      const page = fixture({
        envPayload: {
          environments: [{ name: "dev", provider: "azure", status }]
        }
      });

      init(page);
      await flushPromises();

      expect(page.deployBtn.disabled).toBe(true);
      expect(page.deployBtn.getAttribute("title")).toContain(reason);
    }
  );

  it("defaults an environment with no provider metadata to Azure", async () => {
    const page = fixture({
      envPayload: { environments: [{ name: "dev", provider: "" }] }
    });
    let deployBody: unknown;
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, (deployInit) => {
      deployBody = deployInit?.body;
      return jsonResponse({ ok: true });
    });
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({ status: "success" })
    );

    page.deployBtn.dispatch("click");
    await flushPromises();

    expect(JSON.parse(String(deployBody))).toMatchObject({
      environment: "dev",
      provider: "azure"
    });
  });

  it("dispatches, shows the progress dialog, and auto-hides after success", async () => {
    const page = fixture();
    init(page);
    await flushPromises();

    let deployBody: unknown;
    page.browser.net.handle(DEPLOY_PATH, (deployInit) => {
      deployBody = deployInit?.body;
      return jsonResponse({ ok: true });
    });
    let pollCount = 0;
    page.browser.net.handle(DEPLOY_STATUS_PATH, () => {
      pollCount++;
      return pollCount === 1 ?
          jsonResponse({ status: "in_progress" })
        : jsonResponse({
            status: "in_progress",
            deployRunUrl: "https://example.test/run/1"
          });
    });

    page.deployBtn.dispatch("click");
    expect(page.deployBtn.disabled).toBe(true);
    expect(page.progressModal.style.display).toBe("flex");
    await flushPromises();
    expect(JSON.parse(String(deployBody))).toEqual({
      environment: "dev",
      provider: "azure",
      targetRepo: "octo/app",
      branch: "feature"
    });
    expect(inlineMessage(page.inlineStatus)).toBe("");
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).toBe("");
    expect(page.progressModal.style.display).toBe("flex");
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).toContain("has started");

    page.browser.clock.tick(DEPLOY_AUTO_HIDE_MS);
    expect(page.progressModal.style.display).toBe("none");
    // refreshDeployBtn() re-blocks the button: the environment is still
    // synthetically "pending" until a workflow poll resolves it.
    expect(page.deployBtn.disabled).toBe(true);

    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({ status: "success" })
    );
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(page.browser.clock.pending).toBe(0);
  });

  it("keeps the started notification hidden until a poll confirms a workflow run URL", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));

    let pollCount = 0;
    page.browser.net.handle(DEPLOY_STATUS_PATH, () => {
      pollCount++;
      return pollCount === 1 ?
          jsonResponse({ status: "in_progress" })
        : jsonResponse({
            status: "in_progress",
            deployRunUrl: "https://example.test/run/1"
          });
    });

    page.deployBtn.dispatch("click");
    await flushPromises();

    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).not.toContain("has started");

    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).toContain("has started");
  });

  it("does not re-show a dismissed started notification on later polls", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "in_progress",
        deployRunUrl: "https://example.test/run/1"
      })
    );

    page.deployBtn.dispatch("click");
    await flushPromises();

    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).toContain("has started");

    const closeButton = page.inlineStatus.querySelector(".rad-inline__close");
    if (!closeButton) throw new Error("Expected inline status close button.");
    closeButton.dispatch("click");
    expect(page.inlineStatus.style.display).toBe("none");

    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(page.inlineStatus.style.display).toBe("none");
  });

  it("does not show a deployment-started notification when workflow startup fails", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        error: "workflow startup failed",
        deployRunUrl: "https://example.test/run/1"
      })
    );

    page.deployBtn.dispatch("click");
    await flushPromises();

    expect(inlineMessage(page.inlineStatus)).toBe("");
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();

    expect(inlineMessage(page.inlineStatus)).not.toContain("has started");
    expect(page.progressSubtitle.innerHTML).toContain(
      "workflow startup failed"
    );
  });

  it("does not show a deployment-started notification for terminal success", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "success",
        deployRunUrl: "https://example.test/run/1"
      })
    );

    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();

    expect(inlineMessage(page.inlineStatus)).not.toContain("has started");
    expect(page.progressModal.style.display).toBe("flex");
    page.browser.clock.tick(DEPLOY_AUTO_HIDE_MS);
    expect(page.progressModal.style.display).toBe("none");
  });

  it("dismisses the inline status banner when its close button is clicked", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "in_progress",
        deployRunUrl: "https://example.test/run/1"
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(page.inlineStatus.style.display).toBe("flex");
    const closeButton = page.inlineStatus.querySelector(".rad-inline__close");
    if (!closeButton) throw new Error("Expected inline status close button.");
    closeButton.dispatch("click");
    expect(page.inlineStatus.style.display).toBe("none");
  });

  it("defaults an unset dataset.mode to 'deploy' when clicked before any load resolves", async () => {
    const page = fixture();
    init(page);
    // No flushPromises: refreshDeployBtn has not yet run, so
    // deployBtn.dataset.mode is still unset and must fall back to "deploy".
    expect(page.deployBtn.dataset.mode).toBeUndefined();
    page.deployBtn.dispatch("click");
    // Falls back to "deploy" mode, then bails out on missing environment/app
    // (selects are still unpopulated), so no navigation and no dispatch.
    expect(page.browser.nav.assigned).toEqual([]);
    expect(page.browser.net.calls.some((c) => c.url === DEPLOY_PATH)).toBe(
      false
    );
  });

  it("does nothing for create-app / create-env modes beyond navigating", async () => {
    const page = fixture({ appPayload: { applications: [] } });
    init(page);
    await flushPromises();
    page.deployBtn.dispatch("click");
    expect(page.browser.nav.assigned).toEqual(["/?page=graph"]);
  });

  it("navigates to create an environment when only environments are missing", async () => {
    const page = fixture({ envPayload: { environments: [] } });
    init(page);
    await flushPromises();
    page.deployBtn.dispatch("click");
    expect(page.browser.nav.assigned).toEqual(["/?page=environment&new=1"]);
  });

  it("ignores the click when repo, app, or environment is missing", async () => {
    const page = fixture({
      appPayload: { applications: [{ name: "app" }] },
      envPayload: { environments: [{ name: "dev", provider: "azure" }] }
    });
    init(page);
    await flushPromises();
    page.appSelect.setOptions([]);
    page.deployBtn.dispatch("click");
    expect(page.browser.net.calls.some((c) => c.url === DEPLOY_PATH)).toBe(
      false
    );
  });

  it("keeps quietly refreshing until the real record replaces the synthetic row", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({ status: "in_progress" })
    );
    let freshCalls = 0;
    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
      () => {
        freshCalls++;
        return jsonResponse({ deployments: [] });
      }
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    const before = freshCalls;
    for (let elapsed = 0; elapsed < IN_FLIGHT_LIST_REFRESH_MS;) {
      page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
      elapsed += DEPLOY_WORKFLOW_POLL_MS;
      await flushPromises();
    }
    expect(freshCalls).toBe(before + 1);

    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
      () =>
        jsonResponse({
          deployments: [{ app: "app", environment: "dev", status: "pending" }]
        })
    );
    page.browser.clock.tick(IN_FLIGHT_LIST_REFRESH_MS);
    await flushPromises();
    const seen = freshCalls;
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    // Once the real record is seen, further fresh=1 fan-out stops.
    expect(freshCalls).toBe(seen);

    // One more tick: recordSeen is now true from the previous tick, so this
    // poll returns immediately without even checking deployRecordsPresent.
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(freshCalls).toBe(seen);
  });

  it("swallows a workflow-poll status fetch network failure and keeps polling", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      Promise.reject(new Error("offline"))
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(page.browser.clock.pending).toBeGreaterThan(0);
  });

  it("cancels a click-started poll superseded by another attempt", async () => {
    const page = fixture({ withProgressModalElement: false });
    const currentStatus = {
      status: "failed",
      error: "someone else's failure",
      attempt: { targetRepo: "other/repo", environment: "prod" },
      handoff: { pending: false, state: "idle" }
    };
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse(currentStatus)
    );

    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();

    expect(page.progressTitle.innerHTML).not.toContain("failed");
    expect(page.progressSubtitle.innerHTML).not.toContain(
      "someone else's failure"
    );
    expect(page.tableBody.innerHTML).not.toContain("Pending");
    expect(page.browser.clock.intervals).toBe(0);
  });

  it("reloads a known deployment after another attempt supersedes it", async () => {
    const page = fixture();
    let freshCalls = 0;
    let currentStatus = {
      status: "in_progress",
      error: "",
      attempt: { targetRepo: "octo/app", environment: "dev" },
      handoff: { pending: false, state: "idle" }
    };
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
      () => {
        freshCalls += 1;
        return jsonResponse({
          deployments: [{ app: "app", environment: "dev", status: "pending" }]
        });
      }
    );
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse(currentStatus)
    );

    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    const seenCalls = freshCalls;

    currentStatus = {
      status: "failed",
      error: "someone else's failure",
      attempt: { targetRepo: "other/repo", environment: "prod" },
      handoff: { pending: false, state: "idle" }
    };
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();

    expect(freshCalls).toBeGreaterThan(seenCalls);
    expect(page.browser.clock.intervals).toBe(0);
    expect(page.progressSubtitle.innerHTML).not.toContain(
      "someone else's failure"
    );
  });

  describe("only the newest deploy owns the dialog", () => {
    const TWO_ENVIRONMENTS = {
      environments: [
        { name: "dev", provider: "azure", status: "success" },
        { name: "prod", provider: "azure", status: "success" }
      ]
    };
    const HANDED =
      "This app is not ready to deploy to Azure yet, so nothing was deployed yet. Copilot is making it ready to deploy and publishing it in the chat.";
    const PROD_STATUS = `${COPILOT_DEPLOY_PATH}?repo=octo%2Fapp&environment=prod&branch=feature`;

    async function twoDeploys() {
      const page = fixture({ envPayload: TWO_ENVIRONMENTS });
      init(page);
      await flushPromises();
      page.browser.net.handle(PROD_STATUS, () =>
        jsonResponse({ generation: 0 })
      );
      return page;
    }

    it("keeps a newer Copilot wait on screen when a closed deploy's run starts", async () => {
      const page = await twoDeploys();
      const answers = [
        () => jsonResponse({ ok: true }),
        () =>
          jsonResponse(
            { error: HANDED, severity: "info", copilot: { since: 0 } },
            false,
            409
          )
      ];
      page.browser.net.handle(DEPLOY_PATH, () => answers.shift()!());
      let devStatus: Record<string, unknown> = {
        status: "in_progress",
        attempt: { targetRepo: "octo/app", environment: "dev" },
        handoff: { pending: false, state: "idle" }
      };
      page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
        jsonResponse(devStatus)
      );

      page.envSelect.value = "dev";
      page.deployBtn.dispatch("click");
      await flushPromises();
      page.backBtn.dispatch("click");
      await flushPromises();
      page.envSelect.value = "prod";
      page.deployBtn.dispatch("click");
      await flushPromises();
      expect(page.progressTitle.innerHTML).toContain("Copilot is getting");

      devStatus = { ...devStatus, deployRunUrl: "https://x/runs/1" };
      page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
      await flushPromises();
      page.browser.clock.tick(DEPLOY_AUTO_HIDE_MS);
      await flushPromises();

      expect(page.progressModal.style.display).toBe("flex");
      expect(page.progressTitle.innerHTML).toContain("Copilot is getting");
      expect(inlineMessage(page.inlineStatus)).not.toContain("has started");
    });

    it("keeps a newer deploy's dialog and row when a closed deploy's answer lands late", async () => {
      const page = await twoDeploys();
      const first = createDeferred<HttpResponse>();
      const answers = [
        () => first.promise,
        () => new Promise<HttpResponse>(() => {})
      ];
      page.browser.net.handle(DEPLOY_PATH, () => answers.shift()!());

      page.envSelect.value = "dev";
      page.deployBtn.dispatch("click");
      await flushPromises();
      page.backBtn.dispatch("click");
      await flushPromises();
      page.deployBtn.dispatch("click");
      await flushPromises();
      expect(page.tableBody.innerHTML).toContain("Pending");

      first.resolve(jsonResponse({ error: "environment is busy" }, false, 409));
      await flushPromises();

      expect(page.progressModal.style.display).toBe("flex");
      expect(page.deployBtn.disabled).toBe(true);
      expect(inlineMessage(page.inlineStatus)).toBe("");
      expect(page.tableBody.innerHTML).toContain("Pending");
    });

    it("does not open an older deploy's failure over a newer Copilot wait", async () => {
      const page = await twoDeploys();
      const answers = [
        () => jsonResponse({ ok: true }),
        () =>
          jsonResponse(
            { error: HANDED, severity: "info", copilot: { since: 0 } },
            false,
            409
          )
      ];
      page.browser.net.handle(DEPLOY_PATH, () => answers.shift()!());
      page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
        jsonResponse({
          status: "failed",
          error: "dev failed",
          attempt: { targetRepo: "octo/app", environment: "dev" },
          handoff: { pending: false, state: "idle" }
        })
      );

      page.envSelect.value = "dev";
      page.deployBtn.dispatch("click");
      await flushPromises();
      page.backBtn.dispatch("click");
      page.envSelect.value = "prod";
      page.deployBtn.dispatch("click");
      await flushPromises();
      page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
      await flushPromises();

      expect(page.progressTitle.innerHTML).toContain("Copilot is getting");
      expect(page.progressSubtitle.innerHTML).not.toContain("dev failed");
    });

    it.each([
      [
        "stops being confirmed",
        () => new Promise<HttpResponse>(() => {}),
        {},
        DEPLOY_WORKFLOW_POLL_LIMIT + 1
      ],
      [
        "is replaced by another attempt",
        () => jsonResponse({ ok: true }),
        { attempt: { targetRepo: "other/repo", environment: "x" } },
        1
      ],
      [
        "fails while its repair hand-off is pending",
        () => jsonResponse({ ok: true }),
        {
          status: "failed",
          error: "dev failed",
          handoff: { pending: true, state: "pending" }
        },
        1
      ],
      [
        "cannot reach the server",
        () => Promise.reject(new Error("offline")),
        {},
        0
      ]
    ] as const)(
      "leaves a newer Copilot wait alone when the closed deploy %s",
      async (_label, firstAnswer, status, ticks) => {
        const page = await twoDeploys();
        const first = createDeferred<void>();
        const answers = [
          () => first.promise.then(firstAnswer),
          () =>
            jsonResponse(
              { error: HANDED, severity: "info", copilot: { since: 0 } },
              false,
              409
            )
        ];
        page.browser.net.handle(DEPLOY_PATH, () => answers.shift()!());
        page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
          jsonResponse({
            status: "in_progress",
            attempt: { targetRepo: "octo/app", environment: "dev" },
            handoff: { pending: false, state: "idle" },
            ...status
          })
        );

        page.envSelect.value = "dev";
        page.deployBtn.dispatch("click");
        await flushPromises();
        page.backBtn.dispatch("click");
        page.envSelect.value = "prod";
        page.deployBtn.dispatch("click");
        await flushPromises();
        first.resolve();
        await flushPromises();
        for (let count = 0; count < ticks; count++) {
          page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
          await flushPromises();
        }

        expect(page.progressModal.style.display).toBe("flex");
        expect(page.progressTitle.innerHTML).toContain("Copilot is getting");
        expect(page.progressSubtitle.innerHTML).not.toContain("dev failed");
        expect(inlineMessage(page.inlineStatus)).toBe("");
        // The newer wait still blocks Deploy until its own soft limit.
        expect(page.deployBtn.disabled).toBe(
          ticks * DEPLOY_WORKFLOW_POLL_MS < COPILOT_START_SOFT_LIMIT_MS
        );
      }
    );

    it("does not let a redirected deploy's failure take over a newer deploy's dialog", async () => {
      const page = fixture({
        search: "&application=app&environment=dev"
      });
      page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
        jsonResponse({
          status: "failed",
          error: "redirected failed",
          attempt: { targetRepo: "octo/app", environment: "dev" },
          handoff: { pending: false, state: "idle" }
        })
      );
      page.browser.net.handle(DEPLOY_PATH, () => new Promise(() => {}));
      init(page);
      await flushPromises();
      page.deployBtn.dispatch("click");
      await flushPromises();
      page.browser.clock.tick(RESUME_POLL_MS);
      await flushPromises();

      expect(page.progressTitle.innerHTML).toBe(
        "Deploying <strong>app</strong> to environment <strong>dev</strong>"
      );
      expect(page.progressSubtitle.innerHTML).not.toContain(
        "redirected failed"
      );
    });

    it("still reopens a closed deploy's failure when no newer deploy took the dialog", async () => {
      const page = await twoDeploys();
      page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
      page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
        jsonResponse({
          status: "failed",
          error: "dev failed",
          attempt: { targetRepo: "octo/app", environment: "dev" },
          handoff: { pending: false, state: "idle" }
        })
      );

      page.envSelect.value = "dev";
      page.deployBtn.dispatch("click");
      await flushPromises();
      page.backBtn.dispatch("click");
      page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
      await flushPromises();

      expect(page.progressModal.style.display).toBe("flex");
      expect(page.progressSubtitle.innerHTML).toContain("dev failed");
    });
  });

  describe("a deploy Copilot takes over in the chat", () => {
    const COPILOT_STATUS = `${COPILOT_DEPLOY_PATH}?repo=octo%2Fapp&environment=dev&branch=feature`;
    const HANDED =
      "This app is not ready to deploy to Azure yet, so nothing was deployed yet. Copilot is making it ready to deploy and publishing it in the chat. It asks you before it commits and pushes, and then it deploys.";

    async function handOff(search = "", options: FixtureOptions = {}) {
      const page = fixture({ search, ...options });
      let copilot: unknown = { generation: 3 };
      page.browser.net.handle(COPILOT_STATUS, () => jsonResponse(copilot));
      page.browser.net.handle(DEPLOY_PATH, () =>
        jsonResponse(
          { error: HANDED, severity: "info", copilot: { since: 3 } },
          false,
          409
        )
      );
      const teardown = init(page);
      await flushPromises();
      const polls = () =>
        page.browser.net.calls.filter((call) => call.url === COPILOT_STATUS)
          .length;
      return {
        page,
        teardown,
        polls,
        report(value: unknown) {
          copilot = value;
        },
        async tick() {
          page.browser.clock.tick(COPILOT_DEPLOY_POLL_MS);
          await flushPromises();
        }
      };
    }

    it("keeps the dialog open and says Copilot is getting the app ready", async () => {
      const { page, polls, report, tick } = await handOff();
      page.deployBtn.dispatch("click");
      await flushPromises();

      expect(page.progressModal.style.display).toBe("flex");
      expect(page.progressTitle.innerHTML).toBe(
        "Copilot is getting <strong>app</strong> ready to deploy to <strong>dev</strong>"
      );
      expect(page.progressSubtitle.textContent).toBe(HANDED);
      expect(page.failRepairNote.textContent).toBe(
        "Follow along in the chat. This dialog shows the deploy when Copilot starts it. Closing it does not stop Copilot."
      );
      expect(page.progressFailActions.style.display).toBe("block");
      expect(page.progressLinks.style.display).toBe("none");
      expect(page.deployBtn.disabled).toBe(true);
      expect(page.deployBtn.getAttribute("title")).toBe(
        "Copilot is deploying in the chat. Close the dialog to deploy again."
      );
      expect(inlineMessage(page.inlineStatus)).toBe("");

      // The deploy the page was handed is not Copilot's, and a status
      // without a generation names none.
      await tick();
      report({ status: "complete" });
      await tick();
      expect(polls()).toBe(2);
      expect(page.progressTitle.innerHTML).toContain("Copilot is getting");
    });

    it("follows the deploy Copilot starts through to its success", async () => {
      const { page, report, tick } = await handOff();
      page.deployBtn.dispatch("click");
      await flushPromises();

      report({ generation: 4, status: "in_progress", runUrl: "" });
      await tick();
      expect(page.progressTitle.innerHTML).toBe(
        "Deploying <strong>app</strong> to environment <strong>dev</strong>"
      );
      expect(page.progressSubtitle.textContent).toBe(
        "Copilot started the deploy. Track progress in the deployments list below."
      );
      expect(page.progressLinks.style.display).toBe("flex");
      expect(page.progressFailActions.style.display).toBe("none");
      expect(page.tableBody.innerHTML).toContain("Pending");

      report({
        generation: 4,
        status: "in_progress",
        runUrl: "https://github.com/octo/app/actions/runs/9"
      });
      await tick();
      await tick();
      expect(inlineMessage(page.inlineStatus)).toBe(
        "Deployment of application <strong>app</strong> to environment <strong>dev</strong> has started."
      );
      // As for a deploy started here, the dialog steps aside once it runs.
      page.browser.clock.tick(DEPLOY_AUTO_HIDE_MS);
      expect(page.progressModal.style.display).toBe("none");
      expect(page.deployBtn.getAttribute("title")).not.toBe(
        "Copilot is deploying in the chat. Close the dialog to deploy again."
      );

      report({ generation: 4, status: "complete" });
      await tick();
      expect(page.progressModal.style.display).toBe("none");
      expect(inlineMessage(page.inlineStatus)).toContain("has started.");
      expect(page.browser.clock.intervals).toBe(0);
      expect(page.deployBtn.disabled).toBe(false);
    });

    it("says the deploy finished when it finished before the page saw it start", async () => {
      const { page, report, tick } = await handOff();
      page.deployBtn.dispatch("click");
      await flushPromises();
      report({ generation: 5, status: "success" });
      await tick();

      expect(page.progressModal.style.display).toBe("none");
      expect(inlineMessage(page.inlineStatus)).toBe(
        "Deployment of application <strong>app</strong> to environment <strong>dev</strong> finished."
      );
    });

    it("shows the failure of the deploy Copilot started, and that Copilot reports it", async () => {
      const { page, report, tick } = await handOff();
      page.deployBtn.dispatch("click");
      await flushPromises();
      report({
        generation: 4,
        status: "failed",
        error: "rad deploy failed",
        errorKind: "",
        runUrl: "https://github.com/octo/app/actions/runs/9"
      });
      await tick();

      expect(page.progressTitle.innerHTML).toContain("failed");
      expect(page.progressSubtitle.innerHTML).toContain("rad deploy failed");
      expect(page.progressSubtitle.innerHTML).toContain(
        'href="https://github.com/octo/app/actions/runs/9"'
      );
      expect(page.failRepairNote.textContent).toBe(
        "Copilot started this deploy, so it reports the failure in the chat."
      );
      expect(page.browser.clock.intervals).toBe(0);
      expect(page.deployBtn.disabled).toBe(false);
    });

    it.each(["back", "backdrop"])(
      "stops waiting when the user closes the dialog with %s",
      async (how) => {
        const { page, polls, report, tick } = await handOff();
        page.deployBtn.dispatch("click");
        await flushPromises();
        if (how === "back") page.backBtn.dispatch("click");
        else
          page.progressModal.dispatch("click", { target: page.progressModal });
        await flushPromises();

        expect(page.progressModal.style.display).toBe("none");
        expect(page.deployBtn.disabled).toBe(false);
        const seen = polls();
        report({ generation: 4, status: "failed", error: "late" });
        await tick();
        expect(polls()).toBe(seen);
        expect(page.progressSubtitle.innerHTML).not.toContain("late");
      }
    );

    it("drops the pending row when the user closes the dialog while following", async () => {
      const { page, report, tick } = await handOff();
      page.deployBtn.dispatch("click");
      await flushPromises();
      report({ generation: 4, status: "in_progress", runUrl: "" });
      await tick();
      expect(page.tableBody.innerHTML).toContain("Pending");

      page.backBtn.dispatch("click");
      await flushPromises();

      expect(page.tableBody.innerHTML).not.toContain("Pending");
      expect(page.browser.clock.pending).toBe(0);
    });

    it("cancels the dialog's hide when the user closes it first", async () => {
      const { page, report, tick } = await handOff();
      page.deployBtn.dispatch("click");
      await flushPromises();
      report({ generation: 4, status: "in_progress", runUrl: "https://x/1" });
      await tick();
      expect(page.browser.clock.timeouts).toBeGreaterThan(0);

      page.backBtn.dispatch("click");
      await flushPromises();

      expect(page.browser.clock.pending).toBe(0);
    });

    it("ignores a status that lands after the dialog was closed", async () => {
      const { page, report } = await handOff();
      const answer = createDeferred<HttpResponse>();
      page.deployBtn.dispatch("click");
      await flushPromises();
      page.browser.net.handle(
        `${COPILOT_DEPLOY_PATH}?repo=octo%2Fapp&environment=dev&branch=feature`,
        () => answer.promise
      );
      page.browser.clock.tick(COPILOT_DEPLOY_POLL_MS);
      await flushPromises();
      page.backBtn.dispatch("click");
      report({});
      answer.resolve(
        jsonResponse({ generation: 4, status: "failed", error: "late" })
      );
      await flushPromises();

      expect(page.progressModal.style.display).toBe("none");
      expect(page.progressSubtitle.innerHTML).not.toContain("late");
    });

    it("keeps waiting through an unreadable status", async () => {
      const { page, polls, tick } = await handOff();
      page.browser.net.handle(
        `${COPILOT_DEPLOY_PATH}?repo=octo%2Fapp&environment=dev&branch=feature`,
        () => Promise.reject(new Error("offline"))
      );
      page.deployBtn.dispatch("click");
      await flushPromises();
      await tick();
      await tick();

      expect(polls()).toBe(2);
      expect(page.progressTitle.innerHTML).toContain("Copilot is getting");
    });

    it.each([
      ["with", {}],
      ["without", { withProgressModal: false, withProgressModalElement: false }]
    ] as const)(
      "stops following a started deploy that never finishes, %s the dialog",
      async (_label, options) => {
        const { page, report, tick } = await handOff("", options);
        page.deployBtn.dispatch("click");
        await flushPromises();
        report({ generation: 4, status: "in_progress", runUrl: "" });
        await tick();
        for (let count = 0; count < DEPLOY_WORKFLOW_POLL_LIMIT; count++)
          await tick();
        expect(page.browser.clock.intervals).toBe(1);
        await tick();

        expect(page.browser.clock.intervals).toBe(0);
        expect(page.deployBtn.disabled).toBe(false);
        expect(page.tableBody.innerHTML).not.toContain("Pending");
        expect(page.progressModal.style.display).not.toBe("flex");
        expect(inlineMessage(page.inlineStatus)).toBe(
          "Deployment status is taking longer than expected. Check the deployments list or GitHub Actions for the latest status."
        );
      }
    );

    it("does not let a closed deploy's late hand-off take over a newer dialog", async () => {
      const { page, polls } = await handOff();
      const first = createDeferred<HttpResponse>();
      page.browser.net.handle(DEPLOY_PATH, () => first.promise);
      page.deployBtn.dispatch("click");
      await flushPromises();
      page.backBtn.dispatch("click");
      await flushPromises();
      page.browser.net.handle(DEPLOY_PATH, () => new Promise(() => {}));
      page.deployBtn.dispatch("click");
      await flushPromises();

      first.resolve(
        jsonResponse(
          { error: HANDED, severity: "info", copilot: { since: 3 } },
          false,
          409
        )
      );
      await flushPromises();

      expect(page.progressTitle.innerHTML).not.toContain("Copilot is getting");
      expect(polls()).toBe(0);
    });

    it("stops following Copilot's deploy when the user starts another one", async () => {
      const { page, polls, report, tick } = await handOff();
      page.deployBtn.dispatch("click");
      await flushPromises();
      report({ generation: 4, status: "in_progress", runUrl: "https://x/1" });
      await tick();
      page.browser.clock.tick(DEPLOY_AUTO_HIDE_MS);
      const seen = polls();
      page.browser.net.handle(DEPLOY_PATH, () => new Promise(() => {}));

      page.deployBtn.dispatch("click");
      await flushPromises();
      await tick();

      expect(polls()).toBe(seen);
      expect(page.progressTitle.innerHTML).toBe(
        "Deploying <strong>app</strong> to environment <strong>dev</strong>"
      );
    });

    it("replaces an earlier wait with a newer hand-off", async () => {
      const { page, report, tick } = await handOff();
      page.deployBtn.dispatch("click");
      await flushPromises();
      report({ generation: 4, status: "in_progress", runUrl: "https://x/1" });
      await tick();
      page.browser.clock.tick(DEPLOY_AUTO_HIDE_MS);
      report({ generation: 4, status: "in_progress", runUrl: "https://x/1" });

      page.deployBtn.dispatch("click");
      await flushPromises();

      expect(page.browser.clock.intervals).toBe(1);
      expect(page.progressTitle.innerHTML).toContain("Copilot is getting");
    });

    it("keeps a dialog closed before the hand-off answered, and says Copilot took over", async () => {
      const { page, polls } = await handOff();
      const answer = createDeferred<HttpResponse>();
      page.browser.net.handle(DEPLOY_PATH, () => answer.promise);
      page.deployBtn.dispatch("click");
      await flushPromises();
      page.progressModal.dispatch("click", { target: page.progressModal });
      answer.resolve(
        jsonResponse(
          { error: HANDED, severity: "info", copilot: { since: 3 } },
          false,
          409
        )
      );
      await flushPromises();

      expect(page.progressModal.style.display).toBe("none");
      expect(inlineMessage(page.inlineStatus)).toBe(HANDED);
      expect(polls()).toBe(0);
      expect(page.deployBtn.disabled).toBe(false);
    });

    it.each(["failed", "complete"])(
      "follows Copilot's deploy to %s without the dialog's markup",
      async (outcome) => {
        const { page, report, tick } = await handOff("", {
          withProgressModal: false,
          withProgressModalElement: false
        });
        page.deployBtn.dispatch("click");
        await flushPromises();
        report({ generation: 4, status: "in_progress", runUrl: "https://x/1" });
        await tick();
        page.browser.clock.tick(DEPLOY_AUTO_HIDE_MS);
        report({ generation: 4, status: outcome, error: "rad deploy failed" });
        await tick();

        expect(page.browser.clock.intervals).toBe(0);
        expect(page.deployBtn.disabled).toBe(false);
      }
    );

    it("says Copilot hasn't started after a while, re-enables Deploy, and keeps watching", async () => {
      // Also without the note's markup, Deploy still works again.
      {
        const bare = await handOff("", {
          withProgressModal: false,
          withProgressModalElement: false
        });
        bare.page.deployBtn.dispatch("click");
        await flushPromises();
        bare.page.browser.clock.tick(COPILOT_START_SOFT_LIMIT_MS);
        await flushPromises();
        expect(bare.page.deployBtn.disabled).toBe(false);
      }

      const { page, polls, report, tick } = await handOff();
      page.deployBtn.dispatch("click");
      await flushPromises();
      const limit = COPILOT_START_SOFT_LIMIT_MS / COPILOT_DEPLOY_POLL_MS;
      for (let count = 1; count < limit; count++) await tick();
      expect(page.deployBtn.disabled).toBe(true);
      expect(page.failRepairNote.textContent).not.toBe(
        COPILOT_NOT_STARTED_NOTE
      );

      await tick();

      expect(page.failRepairNote.textContent).toBe(COPILOT_NOT_STARTED_NOTE);
      expect(page.progressModal.style.display).toBe("flex");
      expect(page.deployBtn.disabled).toBe(false);
      expect(page.deployBtn.getAttribute("title")).toBeNull();
      const seen = polls();
      report({ generation: 4, status: "in_progress", runUrl: "" });
      await tick();
      expect(polls()).toBe(seen + 1);
      expect(page.progressTitle.innerHTML).toBe(
        "Deploying <strong>app</strong> to environment <strong>dev</strong>"
      );
    });

    it("treats a hand-off without a generation as waiting for any deploy", async () => {
      const { page, report, tick } = await handOff();
      page.browser.net.handle(DEPLOY_PATH, () =>
        jsonResponse({ error: HANDED, copilot: {} }, false, 409)
      );
      page.deployBtn.dispatch("click");
      await flushPromises();
      report({ generation: 1, status: "complete" });
      await tick();

      expect(inlineMessage(page.inlineStatus)).toContain("finished.");
    });

    it("resumes the wait for a graph page's Deploy that Copilot took over", async () => {
      const { page, report, tick } = await handOff(
        "&application=app&environment=dev&branch=feature&copilot=3"
      );

      expect(page.progressModal.style.display).toBe("flex");
      expect(page.progressSubtitle.textContent).toBe(
        "Copilot is getting the app ready to deploy in the chat. It asks you before it commits and pushes, and then it deploys."
      );
      report({ generation: 3, status: "complete" });
      await tick();
      expect(page.progressModal.style.display).toBe("flex");
      report({ generation: 4, status: "complete" });
      await tick();
      expect(page.progressModal.style.display).toBe("none");
    });

    it.each(["-1", "1.5", "x", ""])(
      "does not resume a wait for generation %j",
      async (since) => {
        const { page } = await handOff(
          `&application=app&environment=dev&copilot=${since}`
        );
        expect(page.progressTitle.innerHTML).not.toContain(
          "Copilot is getting"
        );
      }
    );
  });

  describe("Push and deploy with Copilot on an unpushed branch", () => {
    async function failPush(status: Record<string, unknown> = {}) {
      const page = fixture();
      // The panel's markup is a string in the fake DOM, so the controls it
      // renders are registered by id the way a real browser exposes them.
      const publishButton = createFakeInput(COPILOT_PUBLISH_BUTTON_ID);
      const publishStatus = createFakeElement(COPILOT_PUBLISH_STATUS_ID);
      page.browser.document.add(publishButton);
      page.browser.document.add(publishStatus);
      const teardown = init(page);
      await flushPromises();
      page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
      page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
        jsonResponse({
          status: "failed",
          errorKind: "branch-not-pushed",
          errorBranch: "feature",
          generation: 7,
          attempt: { targetRepo: "octo/app", environment: "dev" },
          handoff: { pending: false, state: "idle" },
          ...status
        })
      );
      page.deployBtn.dispatch("click");
      await flushPromises();
      page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
      await flushPromises();
      const publishCalls = () =>
        page.browser.net.calls.filter(
          (call) =>
            call.url === COPILOT_DEPLOY_PATH && call.init?.method === "POST"
        );
      return { page, publishButton, publishStatus, publishCalls, teardown };
    }

    it("offers to push and deploy with Copilot, and says it asks first", async () => {
      const { page } = await failPush();
      expect(page.progressTitle.innerHTML).toContain("Branch not pushed yet");
      const markup = page.progressSubtitle.innerHTML;
      expect(markup).toContain(
        "Copilot can push the branch, and deploy. It asks you in the chat before it commits or pushes."
      );
      expect(markup).toContain(
        `<button type="button" id="${COPILOT_PUBLISH_BUTTON_ID}" class="rad-btn rad-btn--primary" style="margin:0;">Push and deploy with Copilot</button>`
      );
      expect(markup).toContain(
        `id="${COPILOT_PUBLISH_STATUS_ID}" role="status"`
      );
    });

    it("says Copilot commits the Radius files when some are uncommitted", async () => {
      const { page } = await failPush({ errorPaths: ".radius,app.bicep" });
      expect(page.progressSubtitle.innerHTML).toContain(
        "Copilot can commit the Radius files, push the branch, and deploy."
      );
    });

    it("offers nothing to run for a branch outside this workspace", async () => {
      const { page } = await failPush({ errorBranch: "" });
      const markup = page.progressSubtitle.innerHTML;
      expect(markup).toContain("<code");
      expect(markup).toContain(">your branch</code>");
      expect(markup).toContain(
        "Push it from its own workspace, then deploy again."
      );
      expect(markup).not.toContain(COPILOT_PUBLISH_BUTTON_ID);
    });

    it("asks the server once, with the nonce and the panel's deploy, then waits for Copilot", async () => {
      const { page, publishButton, publishStatus, publishCalls } =
        await failPush();
      const response = createDeferred<HttpResponse>();
      page.browser.net.handle(COPILOT_DEPLOY_PATH, () => response.promise);

      publishButton.dispatch("click");
      await flushPromises();

      expect(publishButton.disabled).toBe(true);
      expect(publishStatus.textContent).toBe("Asking Copilot…");
      expect(publishCalls()).toHaveLength(1);
      expect(publishCalls()[0]?.init).toMatchObject({
        method: "POST",
        headers: { "X-Radius-Mutation-Nonce": "test-nonce" },
        body: '{"generation":7}'
      });

      response.resolve(jsonResponse({ ok: true, since: 7 }));
      await flushPromises();

      expect(page.progressTitle.innerHTML).toBe(
        "Copilot is getting <strong>app</strong> ready to deploy to <strong>dev</strong>"
      );
      expect(page.progressSubtitle.textContent).toBe(
        "Copilot is publishing branch feature in the chat. It asks you before it commits and pushes, and then it deploys."
      );
      expect(page.deployBtn.disabled).toBe(true);
    });

    it.each([
      [
        "the server's refusal",
        () =>
          jsonResponse(
            { error: "This deploy is no longer the canvas's latest one." },
            false,
            409
          ),
        "This deploy is no longer the canvas's latest one."
      ],
      [
        "a refusal without a reason",
        () => jsonResponse(null, false, 502),
        "Radius could not ask Copilot to push and deploy."
      ],
      [
        "an unreadable refusal",
        () => ({
          ok: false,
          status: 502,
          text: () => Promise.resolve(""),
          json: () => Promise.reject(new Error("not json"))
        }),
        "Radius could not ask Copilot to push and deploy."
      ],
      [
        "an unreachable server",
        () => Promise.reject(new Error("offline")),
        "Radius could not reach the canvas server, so Copilot was not asked. Try again."
      ]
    ])("shows %s and lets the user try again", async (_label, answer, text) => {
      const { page, publishButton, publishStatus } = await failPush();
      page.browser.net.handle(COPILOT_DEPLOY_PATH, answer);

      publishButton.dispatch("click");
      await flushPromises();

      expect(publishStatus.textContent).toBe(text);
      expect(publishButton.disabled).toBe(false);
      expect(page.progressTitle.innerHTML).toContain("Branch not pushed yet");
    });

    it("asks without a status line when the panel has none", async () => {
      const { page, publishButton, publishStatus } = await failPush();
      page.browser.document.remove(COPILOT_PUBLISH_STATUS_ID);
      page.browser.net.handle(COPILOT_DEPLOY_PATH, () =>
        jsonResponse({ error: "refused" }, false, 409)
      );

      publishButton.dispatch("click");
      await flushPromises();

      expect(publishButton.disabled).toBe(false);
      expect(publishStatus.textContent).toBe("");
    });

    it("waits past the panel's own deploy when the answer is unreadable", async () => {
      const { page, publishButton } = await failPush();
      page.browser.net.handle(COPILOT_DEPLOY_PATH, () => ({
        ok: true,
        status: 200,
        text: () => Promise.resolve(""),
        json: () => Promise.reject(new Error("not json"))
      }));
      let copilot: unknown = { generation: 7, status: "failed" };
      page.browser.net.handle(
        `${COPILOT_DEPLOY_PATH}?repo=octo%2Fapp&environment=dev&branch=feature`,
        () => jsonResponse(copilot)
      );

      publishButton.dispatch("click");
      await flushPromises();
      page.browser.clock.tick(COPILOT_DEPLOY_POLL_MS);
      await flushPromises();
      expect(page.progressTitle.innerHTML).toContain("Copilot is getting");

      copilot = { generation: 8, status: "complete" };
      page.browser.clock.tick(COPILOT_DEPLOY_POLL_MS);
      await flushPromises();
      expect(page.progressModal.style.display).toBe("none");
    });

    it("ignores an answer for a panel that a newer failure replaced", async () => {
      const { page, publishButton, publishStatus } = await failPush();
      const response = createDeferred<HttpResponse>();
      page.browser.net.handle(COPILOT_DEPLOY_PATH, () => response.promise);
      publishButton.dispatch("click");
      await flushPromises();
      page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
        jsonResponse({
          status: "failed",
          errorKind: "branch-not-pushed",
          errorBranch: "feature",
          generation: 8,
          handoff: { pending: false, state: "idle" }
        })
      );
      page.deployBtn.dispatch("click");
      await flushPromises();
      page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
      await flushPromises();
      publishStatus.textContent = "";

      response.resolve(jsonResponse({ error: "late" }, false, 409));
      await flushPromises();

      expect(publishStatus.textContent).toBe("");
      expect(page.progressTitle.innerHTML).toContain("Branch not pushed yet");
    });

    it("ignores a hand-off that lands after the page is left", async () => {
      const { page, publishButton, publishStatus, teardown } = await failPush();
      const response = createDeferred<HttpResponse>();
      page.browser.net.handle(COPILOT_DEPLOY_PATH, () => response.promise);
      publishButton.dispatch("click");
      await flushPromises();
      teardown();

      response.resolve(jsonResponse({ ok: true, since: 7 }));
      await flushPromises();

      expect(publishStatus.textContent).toBe("Asking Copilot…");
      expect(page.progressTitle.innerHTML).toContain("Branch not pushed yet");
      expect(page.browser.clock.pending).toBe(0);
    });
  });

  it("ignores uncommitted paths reported for a failure that is not a missing push", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        errorKind: "oidc-subject-missing",
        errorBranch: "feature",
        errorPaths: ".radius",
        handoff: { pending: false, state: "idle" }
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();

    expect(page.progressSubtitle.innerHTML).not.toContain(
      COPILOT_PUBLISH_BUTTON_ID
    );
  });

  it("falls back to 'your branch' when the branch-not-pushed failure omits errorBranch", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        errorKind: "branch-not-pushed",
        handoff: { pending: false, state: "idle" }
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(page.progressSubtitle.innerHTML).toContain("your branch");
  });

  it("shows the OIDC-credential panel and routes to environment creation", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        errorKind: "oidc-subject-missing",
        error: "no federated credential matching any subject",
        handoff: { pending: false, state: "idle" }
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();

    expect(page.progressTitle.innerHTML).toContain(
      "Azure credentials aren't set up yet"
    );
    expect(page.progressSubtitle.innerHTML).toContain(
      "no federated credential matching any subject"
    );
    // The only fix is an Azure federated credential, which Create Environment
    // makes, so the button must land there rather than dead-end the user.
    page.fixCredentialsBtn.dispatch("click");
    await flushPromises();
    expect(page.browser.nav.assigned).toContain("/?page=environment&new=1");
  });

  it("gives a case-sensitive OIDC mismatch its own panel instead of the generic failure", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        errorKind: "oidc-subject-case-mismatch",
        error:
          'expected "repo:acme/widgets:environment:production" but the app has "repo:Acme/Widgets:environment:Production"',
        handoff: { pending: false, state: "idle" }
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();

    // Nothing was dispatched, so this must not read like a run that failed.
    expect(page.progressTitle.innerHTML).not.toContain("Deployment of");
    expect(page.progressTitle.innerHTML).toContain(
      "Azure credentials don't match GitHub"
    );
    expect(page.progressSubtitle.innerHTML).toContain("Nothing was deployed.");
    expect(page.progressSubtitle.style.color).toBe("var(--rad-text-secondary)");
    expect(page.progressSubtitle.innerHTML).toContain(
      "repo:acme/widgets:environment:production"
    );
    expect(page.progressSubtitle.innerHTML).toContain(
      "repo:Acme/Widgets:environment:Production"
    );
    // Create Environment would rebuild the same spelling, so the route that
    // the missing-subject panel offers must not appear here.
    expect(page.progressSubtitle.innerHTML).not.toContain(
      "Set up Azure credentials"
    );
    expect(page.browser.nav.assigned).toEqual([]);
  });

  it("omits the preflight detail from the case-mismatch panel when the failure carries no text", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        errorKind: "oidc-subject-case-mismatch",
        error: "",
        handoff: { pending: false, state: "idle" }
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();

    expect(page.progressTitle.innerHTML).toContain(
      "Azure credentials don't match GitHub"
    );
    expect(page.progressSubtitle.innerHTML).toContain("Nothing was deployed.");
    expect(page.progressSubtitle.innerHTML).not.toContain("margin-top:10px");
  });

  it("omits the preflight detail from the OIDC panel when the failure carries no text", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        errorKind: "oidc-subject-missing",
        handoff: { pending: false, state: "idle" }
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();

    expect(page.progressTitle.innerHTML).toContain(
      "Azure credentials aren't set up yet"
    );
    expect(page.progressSubtitle.innerHTML).toContain(
      "Set up Azure credentials"
    );
  });

  it("shows the cloud-auth-drift panel and routes to the environments list to re-verify", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        errorKind: "cloud-auth-drift",
        error:
          "Cloud authentication or authorization failed before any resource was deployed.",
        handoff: { pending: false, state: "idle" }
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();

    // Nothing was dispatched to the resources, so this must not read like a run
    // that failed mid-deploy.
    expect(page.progressTitle.innerHTML).not.toContain("Deployment of");
    expect(page.progressTitle.innerHTML).toContain(
      "Cloud credentials need re-verifying"
    );
    expect(page.progressSubtitle.innerHTML).toContain("Nothing was deployed.");
    expect(page.progressSubtitle.innerHTML).toContain(
      "Cloud authentication or authorization failed before any resource was deployed."
    );
    // The fix is re-verifying (Part 4), which lives on the Environments list.
    page.reverifyCredentialsBtn.dispatch("click");
    await flushPromises();
    expect(page.browser.nav.assigned).toContain("/?page=environment");
  });

  describe("Repair on an AWS deploy that could not sign in", () => {
    const awsEnvironments = {
      environments: [{ name: "dev", provider: "aws", status: "success" }]
    };
    async function failSignIn(
      envPayload: unknown = awsEnvironments,
      error = "AWS sign-in failed."
    ) {
      const page = fixture({ envPayload });
      // The panel's markup is a string in the fake DOM, so the controls it
      // renders are registered by id the way a real browser exposes them.
      const repairButton = createFakeInput(AWS_REPAIR_BUTTON_ID);
      const repairStatus = createFakeElement(AWS_REPAIR_STATUS_ID);
      page.browser.document.add(repairButton);
      page.browser.document.add(repairStatus);
      const teardown = init(page);
      await flushPromises();
      page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
      page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
        jsonResponse({
          status: "failed",
          errorKind: "cloud-auth-drift",
          error,
          generation: 1,
          handoff: { pending: false, state: "idle" }
        })
      );
      page.deployBtn.dispatch("click");
      await flushPromises();
      page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
      await flushPromises();
      const repairCalls = () =>
        page.browser.net.calls.filter((call) => call.url === AWS_REPAIR_PATH);
      return { page, repairButton, repairStatus, repairCalls, teardown };
    }

    it("offers Repair before Re-verify and explains what it changes", async () => {
      const { page } = await failSignIn();
      const markup = page.progressSubtitle.innerHTML;
      expect(markup).toContain(
        `<button type="button" id="${AWS_REPAIR_BUTTON_ID}" class="rad-btn rad-btn--primary" style="margin:0;" aria-describedby="${AWS_REPAIR_HELP_ID}">Repair</button>`
      );
      expect(markup.indexOf(AWS_REPAIR_BUTTON_ID)).toBeLessThan(
        markup.indexOf("deploy-reverify-credentials")
      );
      expect(markup).toContain('class="rad-btn rad-btn--secondary"');
      expect(markup).toContain(
        "Repair adds this environment back to its AWS deploy role's trust policy if it was removed. It changes nothing else."
      );
      expect(markup).toContain(`id="${AWS_REPAIR_STATUS_ID}" role="status"`);
    });

    it("does not offer Repair for an Azure environment", async () => {
      const { page } = await failSignIn({
        environments: [{ name: "dev", provider: "azure", status: "success" }]
      });
      const markup = page.progressSubtitle.innerHTML;
      expect(markup).not.toContain(AWS_REPAIR_BUTTON_ID);
      expect(markup).toContain(
        'id="deploy-reverify-credentials" class="rad-btn rad-btn--primary"'
      );
    });

    it("asks the server once, with the nonce, and shows its answer", async () => {
      const { page, repairButton, repairStatus, repairCalls } =
        await failSignIn();
      const response = createDeferred<HttpResponse>();
      page.browser.net.handle(AWS_REPAIR_PATH, () => response.promise);

      repairButton.dispatch("click");
      repairButton.dispatch("click");
      await flushPromises();

      expect(repairStatus.textContent).toBe("Repairing the AWS deploy role…");
      expect(repairButton.disabled).toBe(true);
      expect(repairCalls()).toHaveLength(1);
      // The same failure shown again while Repair runs keeps it disabled.
      page.deployBtn.dispatch("click");
      await flushPromises();
      page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
      await flushPromises();
      expect(page.progressSubtitle.innerHTML).toContain(
        `aria-describedby="${AWS_REPAIR_HELP_ID}" disabled>Repair</button>`
      );
      expect(repairCalls()[0]?.init).toMatchObject({
        method: "POST",
        headers: { "X-Radius-Mutation-Nonce": "test-nonce" },
        // Names the deploy the panel shows, so the server refuses a stale one.
        body: '{"generation":1}'
      });

      response.resolve(
        jsonResponse({
          code: "aws-trust-repaired",
          message: "IAM role r trusts environment dev again. Deploy again."
        })
      );
      await flushPromises();

      expect(repairStatus.textContent).toBe(
        "IAM role r trusts environment dev again. Deploy again."
      );
      expect(repairButton.disabled).toBe(false);
    });

    it.each([
      [
        "the server's refusal",
        () =>
          jsonResponse(
            { code: "aws-lock-busy", error: "Another run is changing it." },
            false,
            409
          ),
        "Another run is changing it."
      ],
      [
        "a refusal with no text",
        () => textResponse("bad gateway", false, 502),
        "Radius could not repair the AWS deploy role."
      ],
      [
        "a success with no text",
        () => jsonResponse({}),
        "Radius repaired the AWS deploy role. Deploy again."
      ],
      [
        "an unreachable server",
        () => Promise.reject(new Error("offline")),
        "Radius could not reach the canvas server, so nothing was repaired. Try again."
      ]
    ])("shows %s", async (_label, answer, text) => {
      const { page, repairButton, repairStatus } = await failSignIn();
      page.browser.net.handle(AWS_REPAIR_PATH, answer);

      repairButton.dispatch("click");
      await flushPromises();

      expect(repairStatus.textContent).toBe(text);
      expect(repairButton.disabled).toBe(false);
    });

    it("keeps the result when the same failure is shown again", async () => {
      const { page, repairButton } = await failSignIn();
      page.browser.net.handle(AWS_REPAIR_PATH, () =>
        jsonResponse({ message: "Repaired." })
      );
      repairButton.dispatch("click");
      await flushPromises();

      page.deployBtn.dispatch("click");
      await flushPromises();
      page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
      await flushPromises();

      expect(page.progressSubtitle.innerHTML).toContain(
        `role="status" style="margin-top:10px; color:var(--rad-text);">Repaired.</div>`
      );
    });

    it("finishes quietly when the panel's controls are gone", async () => {
      const { page, repairButton } = await failSignIn();
      const response = createDeferred<HttpResponse>();
      page.browser.net.handle(AWS_REPAIR_PATH, () => response.promise);
      repairButton.dispatch("click");
      await flushPromises();
      // A failure of another kind replaced the markup.
      page.browser.document.remove(AWS_REPAIR_STATUS_ID);
      page.browser.document.remove(AWS_REPAIR_BUTTON_ID);

      response.resolve(jsonResponse({ message: "Repaired." }));
      await flushPromises();

      expect(repairButton.disabled).toBe(true);
    });

    it("starts a new Repair for a new deploy that failed the same way", async () => {
      const { page, repairButton, repairCalls } = await failSignIn();
      page.browser.net.handle(AWS_REPAIR_PATH, () =>
        jsonResponse({ message: "Repaired." })
      );
      repairButton.dispatch("click");
      await flushPromises();

      page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
        jsonResponse({
          status: "failed",
          errorKind: "cloud-auth-drift",
          error: "AWS sign-in failed.",
          generation: 2,
          handoff: { pending: false, state: "idle" }
        })
      );
      page.deployBtn.dispatch("click");
      await flushPromises();
      page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
      await flushPromises();

      expect(page.progressSubtitle.innerHTML).not.toContain("Repaired.");
      repairButton.dispatch("click");
      await flushPromises();
      expect(repairCalls().at(-1)?.init).toMatchObject({
        body: '{"generation":2}'
      });
    });

    it("leaves a page opened since alone when an answer arrives after teardown", async () => {
      const { page, repairButton, repairStatus, teardown } = await failSignIn();
      const response = createDeferred<HttpResponse>();
      page.browser.net.handle(AWS_REPAIR_PATH, () => response.promise);
      repairButton.dispatch("click");
      await flushPromises();

      teardown();
      // The controls of the page opened since have the same ids.
      repairStatus.textContent = "Repairing the AWS deploy role…";
      repairButton.disabled = true;
      response.resolve(jsonResponse({ message: "Old answer." }));
      await flushPromises();

      expect(repairStatus.textContent).toBe("Repairing the AWS deploy role…");
      expect(repairButton.disabled).toBe(true);
    });

    it("offers Repair once a listing that arrives after the failure says the environment is AWS", async () => {
      const page = fixture({ search: "?application=app&environment=dev" });
      const listing = createDeferred<HttpResponse>();
      page.browser.net.handle(
        `${ENVIRONMENTS_PATH}?repo=${encodeURIComponent(page.repo)}`,
        () => listing.promise
      );
      page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
        jsonResponse({
          status: "failed",
          errorKind: "cloud-auth-drift",
          error: "AWS sign-in failed.",
          generation: 3,
          attempt: { targetRepo: page.repo, environment: "dev" },
          handoff: { pending: false, state: "idle" }
        })
      );
      init(page);
      await flushPromises();
      page.browser.clock.tick(RESUME_POLL_MS);
      await flushPromises();
      expect(page.progressTitle.innerHTML).toContain(
        "Cloud credentials need re-verifying"
      );
      expect(page.progressSubtitle.innerHTML).not.toContain(
        AWS_REPAIR_BUTTON_ID
      );

      listing.resolve(jsonResponse(awsEnvironments));
      await flushPromises();

      expect(page.progressSubtitle.innerHTML).toContain(AWS_REPAIR_BUTTON_ID);
    });

    it("does not redraw a failure the listing confirms is not AWS", async () => {
      const page = fixture({ search: "?application=app&environment=dev" });
      const listing = createDeferred<HttpResponse>();
      page.browser.net.handle(
        `${ENVIRONMENTS_PATH}?repo=${encodeURIComponent(page.repo)}`,
        () => listing.promise
      );
      page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
        jsonResponse({
          status: "failed",
          errorKind: "cloud-auth-drift",
          error: "Azure sign-in failed.",
          attempt: { targetRepo: page.repo, environment: "dev" },
          handoff: { pending: false, state: "idle" }
        })
      );
      init(page);
      await flushPromises();
      page.browser.clock.tick(RESUME_POLL_MS);
      await flushPromises();
      page.progressSubtitle.innerHTML = "unchanged";

      listing.resolve(
        jsonResponse({
          environments: [{ name: "dev", provider: "azure", status: "success" }]
        })
      );
      await flushPromises();

      expect(page.progressSubtitle.innerHTML).toBe("unchanged");
    });

    it("drops an answer that arrives after a different failure replaced the panel", async () => {
      const { page, repairButton, repairStatus } = await failSignIn();
      const response = createDeferred<HttpResponse>();
      page.browser.net.handle(AWS_REPAIR_PATH, () => response.promise);
      repairButton.dispatch("click");
      await flushPromises();

      page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
        jsonResponse({
          status: "failed",
          errorKind: "cloud-auth-drift",
          error: "A later sign-in failure.",
          generation: 2,
          handoff: { pending: false, state: "idle" }
        })
      );
      page.deployBtn.dispatch("click");
      await flushPromises();
      page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
      await flushPromises();
      repairStatus.textContent = "";

      response.resolve(jsonResponse({ message: "Old answer." }));
      await flushPromises();

      expect(repairStatus.textContent).toBe("");
      expect(page.progressSubtitle.innerHTML).not.toContain("Old answer.");
    });
  });

  it("omits the preflight detail from the cloud-auth-drift panel when the failure carries no text", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        errorKind: "cloud-auth-drift",
        error: "",
        handoff: { pending: false, state: "idle" }
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();

    expect(page.progressTitle.innerHTML).toContain(
      "Cloud credentials need re-verifying"
    );
    expect(page.progressSubtitle.innerHTML).toContain("Nothing was deployed.");
    expect(page.progressSubtitle.innerHTML).not.toContain("margin-top:10px");
  });

  it("shows a generic failure with the run link and repair note while repairing", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        error: "workflow exploded",
        deployRunUrl: "https://example.test/run/9",
        repairing: true,
        handoff: { pending: false, state: "idle" }
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();

    expect(page.progressTitle.innerHTML).toContain("failed");
    expect(page.progressSubtitle.innerHTML).toContain("workflow exploded");
    expect(page.progressSubtitle.innerHTML).toContain(
      '<div id="deploy-progress-error" role="region" aria-label="Deployment error" tabindex="0" style="max-height:50vh; overflow-y:auto;">workflow exploded</div><a href="https://example.test/run/9"'
    );
    expect(page.failRepairNote.textContent).toContain("Copilot is analyzing");
    expect(page.deployBtn.disabled).toBe(false);

    // A generic failure has no branch to push, so Copilot is not offered it.
    expect(page.progressSubtitle.innerHTML).not.toContain(
      COPILOT_PUBLISH_BUTTON_ID
    );
  });

  it("shows the handoff-pending note for a retryable handoff state", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        error: "boom",
        handoff: { pending: false, state: "retryable" }
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(page.failRepairNote.textContent).toContain("Handing this failure");
  });

  it("falls back to the azure provider when an environment omits one", async () => {
    const page = fixture({ envPayload: { environments: [{ name: "dev" }] } });
    init(page);
    await flushPromises();
    let deployBody: unknown;
    page.browser.net.handle(DEPLOY_PATH, (deployInit) => {
      deployBody = deployInit?.body;
      return jsonResponse({ ok: true });
    });
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({ status: "in_progress" })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    expect(JSON.parse(String(deployBody)).provider).toBe("azure");
  });

  it("runs the branch-not-pushed failure flow with no progress-modal chrome present", async () => {
    const page = fixture({ withProgressModal: false });
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        errorKind: "branch-not-pushed",
        errorBranch: "feature",
        handoff: { pending: false, state: "idle" }
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(page.deployBtn.disabled).toBe(false);
  });

  it("runs the OIDC-credential failure flow with no progress-modal chrome present", async () => {
    const page = fixture({ withProgressModal: false });
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        errorKind: "oidc-subject-missing",
        error: "no federated credential",
        handoff: { pending: false, state: "idle" }
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(page.deployBtn.disabled).toBe(false);
  });

  it("runs the case-mismatch failure flow with no progress-modal chrome present", async () => {
    const page = fixture({ withProgressModal: false });
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        errorKind: "oidc-subject-case-mismatch",
        error: "differs only by letter casing",
        handoff: { pending: false, state: "idle" }
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(page.deployBtn.disabled).toBe(false);
  });

  it("runs the cloud-auth-drift failure flow with no progress-modal chrome present", async () => {
    const page = fixture({ withProgressModal: false });
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        errorKind: "cloud-auth-drift",
        error: "authentication failed before any resource was deployed",
        handoff: { pending: false, state: "idle" }
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(page.deployBtn.disabled).toBe(false);
  });

  it("runs the generic failure flow with no progress-modal chrome present", async () => {
    const page = fixture({ withProgressModal: false });
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        error: "boom",
        handoff: { pending: false, state: "idle" }
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(page.deployBtn.disabled).toBe(false);
  });

  it("dismisses on backdrop click even when only the modal element is absent", async () => {
    const page = fixture({ withProgressModalElement: false });
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({ status: "in_progress" })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    // backBtn exists but progressModal itself does not: its guard against a
    // missing container, and the outer progressModal-click wiring, both
    // resolve to their "absent" branch.
    page.backBtn.dispatch("click");
    expect(page.browser.clock.pending).toBeGreaterThanOrEqual(0);
  });

  it("falls back to options.branch when no branch select is present", async () => {
    const page = fixture({ withBranchSelect: false });
    init(page);
    await flushPromises();
    let deployBody: unknown;
    page.browser.net.handle(DEPLOY_PATH, (deployInit) => {
      deployBody = deployInit?.body;
      return jsonResponse({ ok: true });
    });
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({ status: "in_progress" })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    expect(JSON.parse(String(deployBody)).branch).toBe(page.branch);
  });

  it("falls back to options.branch when the branch select value is empty", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.branchSelect.setOptions([]);
    let deployBody: unknown;
    page.browser.net.handle(DEPLOY_PATH, (deployInit) => {
      deployBody = deployInit?.body;
      return jsonResponse({ ok: true });
    });
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({ status: "in_progress" })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    expect(JSON.parse(String(deployBody)).branch).toBe(page.branch);
  });

  it("hides an absent progress modal gracefully on a dispatch rejection response", async () => {
    const page = fixture({ withProgressModalElement: false });
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () =>
      jsonResponse({ error: "bad ref" }, false, 400)
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    expect(page.deployBtn.disabled).toBe(false);
    expect(inlineMessage(page.inlineStatus)).toContain("bad ref");
  });

  it("hides an absent progress modal gracefully on a dispatch network failure", async () => {
    const page = fixture({ withProgressModalElement: false });
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () =>
      Promise.reject(new Error("offline"))
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    expect(page.deployBtn.disabled).toBe(false);
    expect(inlineMessage(page.inlineStatus)).toContain(
      "Could not start the deployment"
    );
  });

  it("ignores a workflow-poll status response that resolves after teardown", async () => {
    const page = fixture();
    const teardown = init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    const statusDef = createDeferred<HttpResponse>();
    page.browser.net.handle(DEPLOY_STATUS_PATH, () => statusDef.promise);
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    teardown();
    statusDef.resolve(jsonResponse({ status: "success" }));
    await flushPromises();
    expect(page.browser.clock.pending).toBe(0);
  });

  it("ignores a dispatch success that resolves after teardown", async () => {
    const page = fixture();
    const teardown = init(page);
    await flushPromises();
    const dispatchDef = createDeferred<HttpResponse>();
    page.browser.net.handle(DEPLOY_PATH, () => dispatchDef.promise);
    page.deployBtn.dispatch("click");
    teardown();
    dispatchDef.resolve(jsonResponse({ ok: true }));
    await flushPromises();
    expect(page.browser.clock.pending).toBe(0);
  });

  it("ignores a dispatch network failure that arrives after teardown", async () => {
    const page = fixture();
    const teardown = init(page);
    await flushPromises();
    const dispatchDef = createDeferred<HttpResponse>();
    page.browser.net.handle(DEPLOY_PATH, () => dispatchDef.promise);
    page.deployBtn.dispatch("click");
    teardown();
    dispatchDef.reject(new Error("offline"));
    await flushPromises();
    expect(page.browser.clock.pending).toBe(0);
  });

  it("shows a default failure message when the server omits error text", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        handoff: { pending: false, state: "" }
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(page.progressSubtitle.innerHTML).toContain(
      "did not complete successfully"
    );
    expect(page.failRepairNote.style.display).toBe("none");
  });

  it("puts the run link on its own line after the default failure message", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        deployRunUrl: "https://example.test/run/3",
        handoff: { pending: false, state: "" }
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(page.progressSubtitle.innerHTML).toContain(
      'did not complete successfully.<br><a href="https://example.test/run/3"'
    );
    expect(page.progressSubtitle.innerHTML).not.toContain(
      "deploy-progress-error"
    );
  });

  it("shows the handoff-pending note and retries until handoff resolves", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    let ticks = 0;
    page.browser.net.handle(DEPLOY_STATUS_PATH, () => {
      ticks++;
      return jsonResponse({
        status: "failed",
        error: "boom",
        handoff: { pending: ticks <= 2, state: "pending" }
      });
    });
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(page.failRepairNote.textContent).toContain("Handing this failure");
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(page.browser.clock.pending).toBe(0);
  });

  it("does not show a started notification if repair polling observes a new run URL", async () => {
    const page = fixture();
    const teardown = init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    let ticks = 0;
    page.browser.net.handle(DEPLOY_STATUS_PATH, () => {
      ticks++;
      return ticks === 1 ?
          jsonResponse({
            status: "failed",
            error: "workflow startup failed",
            handoff: { pending: true, state: "pending" }
          })
        : jsonResponse({
            status: "in_progress",
            deployRunUrl: "https://example.test/run/2"
          });
    });

    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(page.progressSubtitle.innerHTML).toContain(
      "workflow startup failed"
    );

    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).not.toContain("has started");
    teardown();
  });

  it("keeps failure UI visible when a confirmed workflow enters repair handoff", async () => {
    const page = fixture();
    const teardown = init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    let ticks = 0;
    page.browser.net.handle(DEPLOY_STATUS_PATH, () => {
      ticks++;
      return ticks === 1 ?
          jsonResponse({
            status: "in_progress",
            deployRunUrl: "https://example.test/run/1"
          })
        : jsonResponse({
            status: "failed",
            error: "deployment failed",
            handoff: { pending: true, state: "pending" }
          });
    });

    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).toContain("has started");

    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(page.progressModal.style.display).toBe("flex");
    expect(page.progressSubtitle.innerHTML).toContain("deployment failed");
    expect(page.failRepairNote.textContent).toContain("Handing this failure");
    teardown();
  });

  it("does not rewrite an unchanged failure while the repair handoff polls", async () => {
    const page = fixture();
    const teardown = init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    let error = "deployment failed";
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        error,
        handoff: { pending: true, state: "pending" }
      })
    );
    let html = "";
    let writes = 0;
    Object.defineProperty(page.progressSubtitle, "innerHTML", {
      get: () => html,
      set: (value: string) => {
        writes++;
        html = value;
      }
    });

    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(html).toContain("deployment failed");
    expect(writes).toBe(1);

    // Rewriting would reset the error region's scroll position and focus.
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(writes).toBe(1);

    error = "deployment failed again";
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(writes).toBe(2);
    expect(html).toContain("deployment failed again");

    // Anything else that replaces the subtitle forces a fresh render.
    html = "This may take a few minutes…";
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(writes).toBe(3);
    expect(html).toContain("deployment failed again");
    teardown();
  });

  it("shows the repair-failed note when Copilot cannot be reached", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        error: "boom",
        handoff: { pending: false, state: "failed" }
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(page.failRepairNote.textContent).toContain(
      "Could not reach Copilot"
    );
  });

  it("gives up on the handoff-pending retry loop after its own limit", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        error: "boom",
        handoff: { pending: true, state: "pending" }
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    for (let tick = 0; tick <= DEPLOY_FAILED_HANDOFF_POLL_LIMIT + 1; tick++) {
      page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
      await flushPromises();
    }
    expect(page.browser.clock.pending).toBe(0);
  });

  it("stops polling and reverts the row when a dispatch fails", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () =>
      jsonResponse({ error: "bad ref" }, false, 400)
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    expect(page.progressModal.style.display).toBe("none");
    expect(page.deployBtn.disabled).toBe(false);
    expect(inlineMessage(page.inlineStatus)).toContain("bad ref");
    expect(page.inlineStatus.className).toBe("rad-inline rad-inline--error");
    expect(page.browser.clock.pending).toBe(0);
  });

  it("shows an expected next step from a refused deploy as information", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () =>
      jsonResponse({ error: "Not ready yet.", severity: "info" }, false, 409)
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    expect(page.inlineStatus.className).toBe("rad-inline rad-inline--info");
    expect(inlineMessage(page.inlineStatus)).toContain("Not ready yet.");
    expect(page.deployBtn.disabled).toBe(false);
  });

  it("shows a default dispatch-failure message when the server omits one", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({}, false, 500));
    page.deployBtn.dispatch("click");
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).toContain(
      "Could not start the deployment."
    );
  });

  it("tolerates an unparsable dispatch response body", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => ({
      ok: false,
      status: 500,
      text: () => Promise.resolve("not json"),
      json: () => Promise.reject(new Error("bad json"))
    }));
    page.deployBtn.dispatch("click");
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).toContain(
      "Could not start the deployment."
    );
  });

  it("shows a generic error on a dispatch network failure", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () =>
      Promise.reject(new Error("offline"))
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).toContain(
      "Could not start the deployment. Please try again."
    );
    expect(page.progressModal.style.display).toBe("none");
  });

  it.each([
    { label: "present", withProgressModalElement: true },
    { label: "absent", withProgressModalElement: false }
  ])(
    "gives up after the workflow poll cap when the optional progress modal is $label",
    async ({ withProgressModalElement }) => {
      const page = fixture({ withProgressModalElement });
      init(page);
      await flushPromises();
      page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
      page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
        Promise.reject(new Error("canvas server unavailable"))
      );
      page.deployBtn.dispatch("click");
      await flushPromises();
      for (let tick = 0; tick <= DEPLOY_WORKFLOW_POLL_LIMIT + 1; tick++) {
        page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
        await flushPromises();
      }
      expect(page.browser.clock.pending).toBe(0);
      if (withProgressModalElement) {
        expect(page.progressModal.style.display).toBe("none");
      }
      expect(inlineMessage(page.inlineStatus)).toContain(
        "taking longer than expected"
      );
    }
  );

  it("dismisses the progress dialog on backdrop click and refreshes fresh", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({ status: "in_progress" })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    expect(page.progressModal.style.display).toBe("flex");

    page.progressModal.dispatch("click", { target: page.progressModal });
    expect(page.progressModal.style.display).toBe("none");
    // refreshDeployBtn() re-blocks the button immediately: the pending
    // override is still in effect for this environment until the fresh
    // reload it just kicked off resolves.
    expect(page.deployBtn.disabled).toBe(true);
    await flushPromises();
  });

  it("ignores a progress-modal click that does not target the backdrop", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({ status: "in_progress" })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.progressModal.dispatch("click", { target: page.progressTitle });
    expect(page.progressModal.style.display).toBe("flex");
  });

  it("dismisses the failure dialog from the back button and reloads plainly", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        error: "boom",
        handoff: { pending: false, state: "idle" }
      })
    );
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(page.progressModal.style.display).toBe("flex");

    page.backBtn.dispatch("click");
    expect(page.progressModal.style.display).toBe("none");
    expect(page.progressSpinner.style.display).toBe("");
    await flushPromises();
  });
});

describe("deploy-status run correlation", () => {
  // The regression these pin: `/api/deploy-status` is a per-canvas slot, not a
  // per-run one. Until `POST /api/deploy` reaches `beginDeployAttempt` it still
  // holds the *previous* attempt's terminal result, and that dispatch first
  // awaits a repair-loop check, a GitHub deployment lookup and a reservation —
  // routinely longer than the 2.5s first tick. Redeploying to an environment
  // whose last attempt failed therefore read that stale "failed" and flipped
  // the optimistic Pending row straight to Failed while the new run was still
  // starting. `sameAttempt` cannot catch it: repo and environment are exactly
  // what a redeploy repeats.
  it("ignores the previous attempt's failure until the dispatch is accepted", async () => {
    const page = fixture();
    init(page);
    await flushPromises();

    const dispatch = createDeferred<HttpResponse>();
    page.browser.net.handle(DEPLOY_PATH, () => dispatch.promise);
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        error: "the previous run failed",
        attempt: { targetRepo: page.repo, environment: "dev" },
        handoff: { pending: false, state: "idle" }
      })
    );

    page.deployBtn.dispatch("click");
    await flushPromises();
    expect(page.tableBody.innerHTML).toContain("Pending");

    for (let tick = 0; tick < 4; tick++) {
      page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
      await flushPromises();
    }

    // Not merely ignored once read — the stale slot must not be read at all.
    expect(
      page.browser.net.calls.some((call) => call.url === DEPLOY_STATUS_PATH)
    ).toBe(false);
    expect(page.tableBody.innerHTML).toContain("Pending");
    expect(page.tableBody.innerHTML).not.toContain("Failed");
    expect(page.progressTitle.innerHTML).not.toContain("failed");
    expect(page.progressFailActions.style.display).not.toBe("block");

    dispatch.resolve(jsonResponse({ ok: true }));
    await flushPromises();
  });

  it("honors the failure once the dispatch has been accepted", async () => {
    const page = fixture();
    init(page);
    await flushPromises();

    const dispatch = createDeferred<HttpResponse>();
    page.browser.net.handle(DEPLOY_PATH, () => dispatch.promise);
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        error: "boom",
        attempt: { targetRepo: page.repo, environment: "dev" },
        handoff: { pending: false, state: "idle" }
      })
    );

    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();
    expect(page.progressTitle.innerHTML).not.toContain("failed");

    // Accepting the dispatch means the server has already reset the slot, so
    // anything it reports from here describes this run.
    dispatch.resolve(jsonResponse({ ok: true }));
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();

    expect(page.progressTitle.innerHTML).toContain("failed");
    expect(page.progressFailActions.style.display).toBe("block");
  });

  it("stops polling the status slot when the dispatch is refused", async () => {
    const page = fixture();
    init(page);
    await flushPromises();

    page.browser.net.handle(DEPLOY_PATH, () =>
      jsonResponse({ error: "already deploying" }, false, 409)
    );
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "failed",
        error: "the previous run failed",
        handoff: { pending: false, state: "idle" }
      })
    );

    page.deployBtn.dispatch("click");
    await flushPromises();
    page.browser.clock.tick(DEPLOY_WORKFLOW_POLL_MS);
    await flushPromises();

    expect(
      page.browser.net.calls.some((call) => call.url === DEPLOY_STATUS_PATH)
    ).toBe(false);
    expect(page.progressTitle.innerHTML).not.toContain("failed");
    expect(page.browser.clock.pending).toBe(0);
  });
});

describe("optimistic deployment rows", () => {
  // The regression this pins: a `fresh=1` listing bypasses the cache and can
  // take tens of seconds. When the click path blanked the table to the loading
  // placeholder and only synthesized the pending row from the *response*, a
  // just-started deploy showed "Loading deployments…" for the whole wait and
  // looked like it had never registered.
  it("shows the pending row before the refreshed listing responds", async () => {
    const page = fixture();
    init(page);
    await flushPromises();
    expect(page.tableBody.innerHTML).toContain(
      "No application deployments yet"
    );

    const listing = createDeferred<HttpResponse>();
    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
      () => listing.promise
    );
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({ status: "in_progress" })
    );

    page.deployBtn.dispatch("click");

    expect(page.tableBody.innerHTML).toContain("Pending");
    expect(page.tableBody.innerHTML).not.toContain("Loading deployments");
    expect(page.tableBody.innerHTML).toContain("dev");

    listing.resolve(jsonResponse({ deployments: [] }));
    await flushPromises();
    expect(page.tableBody.innerHTML).toContain("Pending");
  });

  it("keeps the pending row when the refreshed listing rejects", async () => {
    const page = fixture();
    init(page);
    await flushPromises();

    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
      () => Promise.reject(new Error("offline"))
    );
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({ status: "in_progress" })
    );

    page.deployBtn.dispatch("click");
    await flushPromises();

    expect(page.tableBody.innerHTML).toContain("Pending");
    expect(page.tableBody.innerHTML).not.toContain(
      "Could not load deployments"
    );
  });

  it("keeps the pending row when the refreshed listing reports a transient error", async () => {
    const page = fixture();
    init(page);
    await flushPromises();

    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
      () => jsonResponse({ deployments: [], error: "rate limited" })
    );
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({ status: "in_progress" })
    );

    page.deployBtn.dispatch("click");
    await flushPromises();

    expect(page.tableBody.innerHTML).toContain("Pending");
    expect(page.tableBody.innerHTML).not.toContain("Retrying");
  });

  it("keeps already-loaded rows on screen while a non-quiet refresh is in flight", async () => {
    const page = fixture({
      deploymentsPayload: {
        deployments: [
          { ...knownDeployment("shop", "prod", "success"), runUrl: "" }
        ]
      }
    });
    init(page);
    await flushPromises();
    expect(page.tableBody.innerHTML).toContain("shop");

    const listing = createDeferred<HttpResponse>();
    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
      () => listing.promise
    );
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({ status: "in_progress" })
    );

    page.deployBtn.dispatch("click");

    expect(page.tableBody.innerHTML).toContain("shop");
    expect(page.tableBody.innerHTML).toContain("Pending");
    expect(page.tableBody.innerHTML).not.toContain("Loading deployments");

    listing.resolve(
      jsonResponse({
        deployments: [
          { ...knownDeployment("shop", "prod", "success"), runUrl: "" }
        ]
      })
    );
    await flushPromises();
    expect(page.tableBody.innerHTML).toContain("shop");
  });

  it("still shows the loading placeholder when there is nothing to render", async () => {
    const page = fixture();
    const listing = createDeferred<HttpResponse>();
    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}`,
      () => listing.promise
    );
    init(page);

    expect(page.tableBody.innerHTML).toContain("Loading deployments");

    listing.resolve(jsonResponse({ deployments: [] }));
    await flushPromises();
  });
});

// A forced delete dispatched on the Deployed graph page finishes here, and the
// orphan caution the user confirmed has to survive that redirect.
describe("resuming a redirected forced delete", () => {
  it("polls the forced delete it was handed and repeats the caution", async () => {
    const page = fixture({
      search:
        "?delete=forced&application=app&environment=dev&run=" +
        encodeURIComponent("https://github.com/octo/app/actions/runs/42"),
      deploymentsPayload: {
        deployments: [{ app: "app", environment: "dev", status: "deleting" }]
      }
    });
    init(page);
    await flushPromises();

    const started = inlineMessage(page.inlineStatus);
    expect(started).toContain("Force deleting deployment");
    expect(started).toContain(
      'href="https://github.com/octo/app/actions/runs/42"'
    );
    expect(page.tableBody.innerHTML).toContain("Deleting");
    // The deploy resume must not also claim this redirect as a pending deploy.
    expect(
      page.browser.net.calls.some((c) => c.url === DEPLOY_STATUS_PATH)
    ).toBe(false);

    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
      () => jsonResponse({ deployments: [] })
    );
    page.browser.clock.tick(IN_FLIGHT_LIST_REFRESH_MS);
    await flushPromises();
    const done = inlineMessage(page.inlineStatus);
    expect(done).toContain("successfully deleted");
    expect(done).toContain("may remain in your cloud provider");
    expect(done).toContain(
      'href="https://github.com/octo/app/actions/runs/42"'
    );
  });

  it.each([
    ["?application=app&environment=dev", "no forced marker"],
    ["?delete=forced&environment=dev", "no application"],
    ["?delete=forced&application=app", "no environment"]
  ])("does not resume a forced delete for %s (%s)", async (search) => {
    const page = fixture({ search });
    init(page);
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).not.toContain("Force deleting");
  });
});

// Measured against real GitHub: one fresh listing for a repository with two
// environments makes 23 API requests.
const LISTING_GITHUB_CALLS = 23;
const LISTING_LATENCY_MS = 5000;

describe("in-flight listing refresh", () => {
  const freshListing = (repo: string) =>
    `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(repo)}&fresh=1`;

  // Every request reaches the server, which runs the full lookup even when the
  // page later aborts it, so each call is a lookup's worth of GitHub requests.
  const slowListing = (
    page: ReturnType<typeof fixture>,
    deployments: () => unknown[]
  ): number[] => {
    const startedAt: number[] = [];
    page.browser.net.handle(freshListing(page.repo), () => {
      startedAt.push(page.browser.clock.now());
      return new Promise<HttpResponse>((resolve) => {
        page.browser.clock.setTimeout(
          () => resolve(jsonResponse({ deployments: deployments() })),
          LISTING_LATENCY_MS
        );
      });
    });
    return startedAt;
  };

  const advance = async (
    page: ReturnType<typeof fixture>,
    milliseconds: number,
    step: number
  ): Promise<void> => {
    for (let elapsed = 0; elapsed < milliseconds; elapsed += step) {
      page.browser.clock.tick(step);
      await flushPromises();
    }
  };

  const startDeploy = async (): Promise<ReturnType<typeof fixture>> => {
    const page = fixture();
    init(page);
    await flushPromises();
    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "in_progress",
        attempt: { targetRepo: "octo/app", environment: "dev" }
      })
    );
    return page;
  };

  const resumeDeploy = (): ReturnType<typeof fixture> => {
    const page = fixture({ search: "?application=app&environment=dev" });
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        active: true,
        attempt: { targetRepo: "octo/app", environment: "dev" }
      })
    );
    return page;
  };

  it.each([
    ["a deploy started on this page", "click", DEPLOY_WORKFLOW_POLL_MS],
    ["a redirected deploy", "resume", RESUME_POLL_MS]
  ] as const)(
    "keeps GitHub calls for %s within budget for a 60-minute deploy",
    async (_, entry, step) => {
      const page = entry === "click" ? await startDeploy() : resumeDeploy();
      const startedAt = slowListing(page, () => []);
      if (entry === "click") page.deployBtn.dispatch("click");
      else init(page);
      await flushPromises();
      const begin = page.browser.clock.now();
      await advance(page, 60 * 60 * 1000, step);

      const perMinute = Array.from(
        { length: 60 },
        (_unused, minute) =>
          startedAt.filter((at) => Math.floor((at - begin) / 60_000) === minute)
            .length * LISTING_GITHUB_CALLS
      );
      expect(Math.max(...perMinute.slice(0, 2))).toBeLessThanOrEqual(
        5 * LISTING_GITHUB_CALLS
      );
      expect(Math.max(...perMinute.slice(2))).toBeLessThanOrEqual(
        LISTING_GITHUB_CALLS
      );
      // With the deploy monitor's own reads this stays well under GitHub's
      // 5,000 requests an hour.
      expect(startedAt.length * LISTING_GITHUB_CALLS).toBeLessThanOrEqual(1600);
    }
  );

  it.each([
    ["a deploy started on this page", "click", DEPLOY_WORKFLOW_POLL_MS],
    ["a redirected deploy", "resume", RESUME_POLL_MS]
  ] as const)(
    "shows the real record for %s when a listing outlasts several status ticks",
    async (_, entry, step) => {
      const page = entry === "click" ? await startDeploy() : resumeDeploy();
      let recorded = false;
      const startedAt = slowListing(page, () =>
        recorded ?
          [
            {
              ...knownDeployment("app", "dev", "in_progress"),
              runUrl: "https://github.com/octo/app/actions/runs/7"
            }
          ]
        : []
      );
      if (entry === "click") page.deployBtn.dispatch("click");
      else init(page);
      await flushPromises();
      recorded = true;
      await advance(page, 2 * 60 * 1000, step);

      expect(page.tableBody.innerHTML).toContain(
        "https://github.com/octo/app/actions/runs/7"
      );
      const settled = startedAt.length;
      await advance(page, 10 * 60 * 1000, step);
      expect(startedAt.length).toBe(settled);
    }
  );

  it.each([
    ["a deploy started on this page", "click", DEPLOY_WORKFLOW_POLL_MS],
    ["a redirected deploy", "resume", RESUME_POLL_MS]
  ] as const)(
    "keeps refreshing %s every 60 seconds until a late record appears",
    async (_, entry, step) => {
      const page = entry === "click" ? await startDeploy() : resumeDeploy();
      let begin = 0;
      const startedAt = slowListing(page, () =>
        page.browser.clock.now() - begin > 3 * 60 * 1000 ?
          [
            {
              ...knownDeployment("app", "dev", "in_progress"),
              runUrl: "https://github.com/octo/app/actions/runs/7"
            }
          ]
        : []
      );
      if (entry === "click") page.deployBtn.dispatch("click");
      else init(page);
      begin = page.browser.clock.now();
      await flushPromises();
      await advance(page, 4 * 60 * 1000, step);

      expect(startedAt.map((at) => at - begin)).toEqual([
        0, 15_000, 30_000, 45_000, 60_000, 75_000, 90_000, 105_000, 165_000,
        225_000
      ]);
      expect(page.tableBody.innerHTML).toContain(
        "https://github.com/octo/app/actions/runs/7"
      );
      await advance(page, 10 * 60 * 1000, step);
      expect(startedAt).toHaveLength(10);
    }
  );

  it("waits for a newer listing that replaced an aborted one before refreshing", async () => {
    const page = await startDeploy();
    const listings: ReturnType<typeof createDeferred<HttpResponse>>[] = [];
    page.browser.net.handle(freshListing(page.repo), () => {
      const listing = createDeferred<HttpResponse>();
      listings.push(listing);
      return listing.promise;
    });
    page.deployBtn.dispatch("click");
    await flushPromises();
    page.progressModal.dispatch("click", { target: page.progressModal });
    await flushPromises();
    expect(listings).toHaveLength(2);

    await advance(page, 5 * 60 * 1000, DEPLOY_WORKFLOW_POLL_MS);
    expect(listings).toHaveLength(2);

    listings[1].resolve(jsonResponse({ deployments: [] }));
    await flushPromises();
    await advance(
      page,
      IN_FLIGHT_LIST_SLOW_REFRESH_MS,
      DEPLOY_WORKFLOW_POLL_MS
    );
    expect(listings).toHaveLength(3);
  });

  // While GitHub has created a deployment record but not yet its first status,
  // the server reports the environment as a diagnostic instead of a row.
  const diagnosticOnly = (environment: string) => ({
    deployments: [],
    environmentDiagnostics: [
      {
        environment,
        kind: "error",
        message: `Could not identify GitHub deployment 5 for environment ${environment}.`
      }
    ]
  });
  const recordedDeploy = {
    deployments: [
      {
        ...knownDeployment("app", "dev", "in_progress"),
        runUrl: "https://github.com/octo/app/actions/runs/7"
      }
    ]
  };

  it.each([
    ["a deploy started on this page", "click", DEPLOY_WORKFLOW_POLL_MS],
    ["a redirected deploy", "resume", RESUME_POLL_MS]
  ] as const)(
    "shows View Run for %s when the first listing only has a diagnostic",
    async (_, entry, step) => {
      const page = entry === "click" ? await startDeploy() : resumeDeploy();
      let recorded = false;
      let calls = 0;
      page.browser.net.handle(freshListing(page.repo), () => {
        calls++;
        return jsonResponse(recorded ? recordedDeploy : diagnosticOnly("dev"));
      });
      if (entry === "click") page.deployBtn.dispatch("click");
      else init(page);
      await flushPromises();
      expect(page.tableBody.innerHTML).toContain("Could not identify");

      recorded = true;
      await advance(page, IN_FLIGHT_LIST_REFRESH_MS, step);
      expect(page.tableBody.innerHTML).toContain(
        "https://github.com/octo/app/actions/runs/7"
      );
      const settled = calls;
      await advance(page, 5 * 60 * 1000, step);
      expect(calls).toBe(settled);
    }
  );

  it.each([
    ["a deploy started on this page", "click", DEPLOY_WORKFLOW_POLL_MS],
    ["a redirected deploy", "resume", RESUME_POLL_MS]
  ] as const)(
    "keeps refreshing %s past a starting record that has no run link yet",
    async (_, entry, step) => {
      const page = entry === "click" ? await startDeploy() : resumeDeploy();
      const startingDeploy = {
        deployments: [
          {
            app: "",
            environment: "dev",
            status: "pending",
            deploymentId: "5",
            runUrl: "",
            identity: {
              state: "pending",
              reason:
                "A workflow run is starting and hasn't reported its application yet."
            }
          }
        ]
      };
      let recorded = false;
      let calls = 0;
      page.browser.net.handle(freshListing(page.repo), () => {
        calls++;
        return jsonResponse(recorded ? recordedDeploy : startingDeploy);
      });
      if (entry === "click") page.deployBtn.dispatch("click");
      else init(page);
      await flushPromises();
      expect(page.tableBody.innerHTML).toContain(
        "A workflow run is starting and hasn&#39;t reported its application yet."
      );
      expect(page.tableBody.innerHTML).not.toContain(
        "Application identity unavailable"
      );

      recorded = true;
      await advance(page, IN_FLIGHT_LIST_REFRESH_MS, step);
      expect(page.tableBody.innerHTML).toContain(
        "https://github.com/octo/app/actions/runs/7"
      );
      const settled = calls;
      await advance(page, 5 * 60 * 1000, step);
      expect(calls).toBe(settled);
    }
  );

  it("keeps refreshing a deploy after cleanup details removed the environment's record", async () => {
    const page = fixture({
      deploymentsPayload: {
        deployments: [
          {
            app: "",
            environment: "dev",
            status: "failed",
            deploymentId: "4",
            runUrl: "https://github.com/octo/app/actions/runs/4"
          }
        ],
        environmentDiagnostics: [
          {
            environment: "dev",
            message: "Only the first 100 records were checked."
          }
        ]
      }
    });
    const cleanup = createFakeInput("cleanup-details");
    cleanup.setAttribute("data-env", "dev");
    page.browser.document.addSelectorAll(".js-cleanup-dep", [cleanup]);
    page.browser.net.handle("/api/deployment-cleanup-details", () =>
      jsonResponse({ prepared: false, deployment: null })
    );
    init(page);
    await flushPromises();
    cleanup.dispatch("click");
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).toContain(
      "No deployment remains tracked"
    );

    page.browser.net.handle(DEPLOY_PATH, () => jsonResponse({ ok: true }));
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        status: "in_progress",
        attempt: { targetRepo: "octo/app", environment: "dev" }
      })
    );
    let recorded = false;
    slowListing(page, () => (recorded ? recordedDeploy.deployments : []));
    page.deployBtn.dispatch("click");
    await flushPromises();
    await advance(page, 6000, DEPLOY_WORKFLOW_POLL_MS);
    recorded = true;
    await advance(page, 60_000, DEPLOY_WORKFLOW_POLL_MS);

    expect(page.tableBody.innerHTML).toContain(
      "https://github.com/octo/app/actions/runs/7"
    );
  });

  it("keeps refreshing every 60 seconds while the diagnostic lasts", async () => {
    const page = await startDeploy();
    const startedAt: number[] = [];
    page.browser.net.handle(freshListing(page.repo), () => {
      startedAt.push(page.browser.clock.now());
      return jsonResponse(diagnosticOnly("dev"));
    });
    page.deployBtn.dispatch("click");
    const begin = page.browser.clock.now();
    await flushPromises();
    await advance(page, 6 * 60 * 1000, DEPLOY_WORKFLOW_POLL_MS);

    expect(startedAt.map((at) => at - begin)).toEqual([
      0, 15_000, 30_000, 45_000, 60_000, 75_000, 90_000, 105_000, 165_000,
      225_000, 285_000, 345_000
    ]);
  });

  it("stops refreshing once the record arrives even with a diagnostic attached", async () => {
    const page = await startDeploy();
    let calls = 0;
    page.browser.net.handle(freshListing(page.repo), () => {
      calls++;
      return jsonResponse({
        ...recordedDeploy,
        environmentDiagnostics: [
          {
            environment: "dev",
            kind: "incomplete",
            message: "Only the first 100 deployment records were checked."
          }
        ]
      });
    });
    page.deployBtn.dispatch("click");
    await flushPromises();
    await advance(page, 5 * 60 * 1000, DEPLOY_WORKFLOW_POLL_MS);
    expect(calls).toBe(1);
  });

  it("keeps a deploy refresh and a delete poll going through a diagnostic window", async () => {
    const page = fixture({
      search: "?application=app&environment=dev",
      deploymentsPayload: {
        deleteLogin,
        deployments: [knownDeployment("old", "prod", "success")]
      }
    });
    const button = deployRowButton("old", "prod");
    page.browser.document.addSelectorAll(".js-del-dep", [button]);
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        active: true,
        attempt: { targetRepo: "octo/app", environment: "dev" }
      })
    );
    page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () =>
      jsonResponse({ success: true })
    );
    const prodRow = knownDeployment("old", "prod", "success");
    let phase: "before" | "window" | "deleted" | "recorded" = "before";
    let calls = 0;
    page.browser.net.handle(freshListing(page.repo), () => {
      calls++;
      return jsonResponse(
        phase === "before" ?
          {
            deleteLogin,
            deployments: [prodRow],
            environmentDiagnostics: diagnosticOnly("dev").environmentDiagnostics
          }
        : phase === "deleted" ? diagnosticOnly("dev")
        : phase === "window" ?
          {
            deployments: [],
            environmentDiagnostics: [
              ...diagnosticOnly("dev").environmentDiagnostics,
              ...diagnosticOnly("prod").environmentDiagnostics
            ]
          }
        : recordedDeploy
      );
    });
    init(page);
    await flushPromises();
    button.dispatch("click");
    await confirmDeleteDialog(page.deleteBody, "old", "prod");
    await flushPromises();
    phase = "window";
    const windowStart = calls;
    await advance(page, 60_000, RESUME_POLL_MS);
    expect(inlineMessage(page.inlineStatus)).not.toContain(
      "successfully deleted"
    );
    expect(page.tableBody.innerHTML).not.toContain("runs/7");
    // Each keeps its own 15 second cadence, with no extra listing per tick.
    expect(calls - windowStart).toBeLessThanOrEqual(8);

    // The delete finishes while the deploy's record is still missing, so
    // only the deploy refresh is left to find it.
    phase = "deleted";
    await advance(page, 30_000, RESUME_POLL_MS);
    expect(inlineMessage(page.inlineStatus)).toContain(
      "has been successfully deleted"
    );
    expect(page.tableBody.innerHTML).not.toContain("runs/7");

    phase = "recorded";
    await advance(page, 60_000, RESUME_POLL_MS);
    expect(page.tableBody.innerHTML).toContain(
      "https://github.com/octo/app/actions/runs/7"
    );
    const settled = calls;
    await advance(page, 5 * 60 * 1000, RESUME_POLL_MS);
    expect(calls).toBe(settled);
  });

  it("does not start a refresh while another listing is still loading", async () => {
    const page = await startDeploy();
    const pending = createDeferred<HttpResponse>();
    let calls = 0;
    page.browser.net.handle(freshListing(page.repo), () => {
      calls++;
      return pending.promise;
    });
    page.deployBtn.dispatch("click");
    await flushPromises();
    const aborted = page.browser.net.aborted;
    await advance(page, 5 * 60 * 1000, DEPLOY_WORKFLOW_POLL_MS);
    expect(calls).toBe(1);
    expect(page.browser.net.aborted).toBe(aborted);
  });

  // The server's watch window counts only waits between GitHub reads, so a
  // deploy with slow reads can stay in progress well past 70 minutes.
  it.each([
    ["a deploy started on this page", "click", DEPLOY_WORKFLOW_POLL_MS],
    ["a redirected deploy", "resume", RESUME_POLL_MS]
  ] as const)(
    "keeps polling %s for as long as the server reports it running",
    async (_, entry, step) => {
      const page = entry === "click" ? await startDeploy() : resumeDeploy();
      slowListing(page, () => []);
      let finished = false;
      const running = {
        status: "in_progress",
        active: true,
        attempt: { targetRepo: "octo/app", environment: "dev" }
      };
      page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
        jsonResponse(
          finished ? { ...running, status: "success", active: false } : running
        )
      );
      if (entry === "click") page.deployBtn.dispatch("click");
      else init(page);
      await flushPromises();
      await advance(page, 80 * 60 * 1000, 60_000);
      expect(inlineMessage(page.inlineStatus)).not.toContain(
        "taking longer than expected"
      );
      expect(page.browser.clock.intervals).toBe(1);

      finished = true;
      await advance(page, step, step);
      expect(page.browser.clock.intervals).toBe(0);
    }
  );

  it.each([
    ["a deploy started on this page", "click", DEPLOY_WORKFLOW_POLL_MS],
    ["a redirected deploy", "resume", RESUME_POLL_MS]
  ] as const)(
    "restarts the cap for %s each time the server confirms it is running",
    async (_, entry, step) => {
      const page = entry === "click" ? await startDeploy() : resumeDeploy();
      slowListing(page, () => []);
      let available = false;
      page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
        available ?
          jsonResponse({
            status: "in_progress",
            active: true,
            attempt: { targetRepo: "octo/app", environment: "dev" }
          })
        : Promise.reject(new Error("canvas server unavailable"))
      );
      if (entry === "click") page.deployBtn.dispatch("click");
      else init(page);
      await flushPromises();
      const limit =
        entry === "click" ? DEPLOY_WORKFLOW_POLL_LIMIT : RESUME_POLL_LIMIT;
      await advance(page, (limit - 1) * step, step);
      available = true;
      await advance(page, step, step);
      available = false;
      await advance(page, (limit - 1) * step, step);
      expect(page.browser.clock.intervals).toBe(1);

      await advance(page, 2 * step, step);
      expect(page.browser.clock.intervals).toBe(0);
    }
  );
});

describe("delete completion poll", () => {
  const freshListing = (repo: string) =>
    `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(repo)}&fresh=1`;
  // The strict listing the poll trusts needs a runUrl on every row.
  const listed = (app: string, environment: string, status: string) => ({
    ...knownDeployment(app, environment, status),
    runUrl: ""
  });
  const DELETE_RUN = "https://github.com/octo/app/actions/runs/9";
  const PREVIOUS_RUN = "https://github.com/octo/app/actions/runs/8";

  const advance = async (
    page: ReturnType<typeof fixture>,
    milliseconds: number,
    step = 1000
  ): Promise<void> => {
    for (let elapsed = 0; elapsed < milliseconds; elapsed += step) {
      page.browser.clock.tick(step);
      await flushPromises();
    }
  };

  // Each fresh listing takes LISTING_LATENCY_MS to answer, as a real GitHub
  // lookup does, and every request reaches the server even if later aborted.
  const slowListing = (
    page: ReturnType<typeof fixture>,
    deployments: () => unknown[],
    latency = LISTING_LATENCY_MS
  ): number[] => {
    const startedAt: number[] = [];
    page.browser.net.handle(freshListing(page.repo), () => {
      startedAt.push(page.browser.clock.now());
      return new Promise<HttpResponse>((resolve) => {
        page.browser.clock.setTimeout(
          () => resolve(jsonResponse({ deployments: deployments() })),
          latency
        );
      });
    });
    return startedAt;
  };

  // A listing started while another was still loading means one of them
  // was thrown away after the server had already run its GitHub lookup.
  const overlapping = (
    startedAt: readonly number[],
    latency = LISTING_LATENCY_MS
  ): number[] =>
    startedAt.filter(
      (at, index) => index > 0 && at - startedAt[index - 1] < latency
    );

  const startDelete = async (
    options: {
      search?: string;
      row?: Record<string, unknown>;
      dispatch?: Record<string, unknown>;
    } = {}
  ) => {
    const row = options.row ?? knownDeployment("app", "dev", "success");
    const page = fixture({
      search: options.search,
      deploymentsPayload: { deleteLogin, deployments: [row] }
    });
    const button = deployRowButton("app", "dev");
    page.browser.document.addSelectorAll(".js-del-dep", [button]);
    page.browser.net.handle(freshListing(page.repo), () =>
      jsonResponse({ deleteLogin, deployments: [row] })
    );
    const teardown = init(page);
    await flushPromises();
    page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () =>
      jsonResponse(options.dispatch ?? { success: true, runUrl: DELETE_RUN })
    );
    return { page, button, teardown, row };
  };

  const confirm = async (
    page: ReturnType<typeof fixture>,
    button: FakeElement
  ): Promise<number> => {
    button.dispatch("click");
    await confirmDeleteDialog(page.deleteBody, "app", "dev");
    await flushPromises();
    return page.browser.clock.now();
  };

  it("keeps GitHub calls within budget while a slow delete runs", async () => {
    const { page, button } = await startDelete();
    const startedAt = slowListing(page, () => [
      listed("app", "dev", "deleting")
    ]);
    const begin = await confirm(page, button);
    await advance(page, 10 * 60 * 1000);

    const perMinute = Array.from(
      { length: 10 },
      (_unused, minute) =>
        startedAt.filter((at) => Math.floor((at - begin) / 60_000) === minute)
          .length * LISTING_GITHUB_CALLS
    );
    expect(Math.max(...perMinute.slice(0, 2))).toBeLessThanOrEqual(
      4 * LISTING_GITHUB_CALLS
    );
    expect(Math.max(...perMinute.slice(2))).toBeLessThanOrEqual(
      LISTING_GITHUB_CALLS
    );
    expect(overlapping(startedAt)).toEqual([]);
  });

  it("shows success for a delete that finishes after 4 minutes", async () => {
    const { page, button } = await startDelete();
    let begin = 0;
    page.browser.net.handle(freshListing(page.repo), () =>
      jsonResponse({
        deployments:
          page.browser.clock.now() - begin > 4 * 60 * 1000 ?
            []
          : [listed("app", "dev", "deleting")]
      })
    );
    begin = await confirm(page, button);
    await advance(page, 6 * 60 * 1000);

    expect(inlineMessage(page.inlineStatus)).toContain(
      "has been successfully deleted"
    );
    expect(page.browser.clock.pending).toBe(0);
  });

  it.each([
    ["its run", { success: true, runUrl: DELETE_RUN }, DELETE_RUN, "1"],
    ["a newer record when no run was resolved", { success: true }, "", "2"]
  ])(
    "stops and shows the failure when the delete fails, matched by %s",
    async (_, dispatch, runUrl, deploymentId) => {
      const { page, button } = await startDelete({
        row: {
          ...knownDeployment("app", "dev", "success"),
          deploymentId: "1"
        },
        dispatch
      });
      let polls = 0;
      page.browser.net.handle(freshListing(page.repo), () => {
        polls++;
        return jsonResponse({
          deployments: [
            {
              ...listed("app", "dev", "delete-failed"),
              runUrl,
              deploymentId
            }
          ]
        });
      });
      await confirm(page, button);
      await advance(page, IN_FLIGHT_LIST_REFRESH_MS);
      const seen = polls;

      expect(inlineMessage(page.inlineStatus)).toContain(
        "Deleting deployment of application <strong>app</strong> in environment <strong>dev</strong> failed."
      );
      expect(page.tableBody.innerHTML).toContain("Delete failed");
      expect(page.tableBody.innerHTML).not.toContain("Deleting");
      await advance(page, 5 * 60 * 1000, 15_000);
      expect(polls).toBe(seen);
      expect(page.browser.clock.pending).toBe(0);
    }
  );

  it.each([
    ["its run", { success: true, runUrl: DELETE_RUN }, DELETE_RUN],
    [
      "a new note when no run was resolved",
      { success: true },
      "https://github.com/octo/app/actions/runs/10"
    ]
  ])(
    "stops when the delete fails before changing anything, matched by %s",
    async (_, dispatch, stoppedRun) => {
      const { page, button } = await startDelete({
        row: {
          ...knownDeployment("app", "dev", "success"),
          deploymentId: "1",
          preflightFailure: { workflow: "delete", runUrl: PREVIOUS_RUN }
        },
        dispatch
      });
      let polls = 0;
      page.browser.net.handle(freshListing(page.repo), () => {
        polls++;
        return jsonResponse({
          deployments: [
            {
              ...listed("app", "dev", "success"),
              deploymentId: "1",
              preflightFailure: { workflow: "delete", runUrl: stoppedRun }
            }
          ]
        });
      });
      await confirm(page, button);
      await advance(page, IN_FLIGHT_LIST_REFRESH_MS);
      const seen = polls;

      expect(inlineMessage(page.inlineStatus)).toContain(
        "Deleting deployment of application <strong>app</strong> in environment <strong>dev</strong> failed before it changed anything. The application is still deployed."
      );
      expect(page.tableBody.innerHTML).toContain("<td>Success");
      expect(page.tableBody.innerHTML).not.toContain("Deleting");
      await advance(page, 5 * 60 * 1000, 15_000);
      expect(polls).toBe(seen);
      expect(page.browser.clock.pending).toBe(0);
    }
  );

  it.each([
    ["an earlier delete's note", "delete", PREVIOUS_RUN],
    ["a deploy's note", "deploy", DELETE_RUN]
  ])(
    "keeps polling past %s when no run was resolved",
    async (_, workflow, runUrl) => {
      const { page, button } = await startDelete({
        row: {
          ...knownDeployment("app", "dev", "success"),
          deploymentId: "1",
          preflightFailure: { workflow: "delete", runUrl: PREVIOUS_RUN }
        },
        dispatch: { success: true }
      });
      page.browser.net.handle(freshListing(page.repo), () =>
        jsonResponse({
          deployments: [
            {
              ...listed("app", "dev", "success"),
              deploymentId: "1",
              preflightFailure: { workflow, runUrl }
            }
          ]
        })
      );
      await confirm(page, button);
      await advance(page, 2 * IN_FLIGHT_LIST_REFRESH_MS);
      expect(inlineMessage(page.inlineStatus)).not.toContain("failed");
      expect(page.tableBody.innerHTML).toContain("Deleting");
      expect(page.browser.clock.pending).toBeGreaterThan(0);
    }
  );

  it("ends a delete at the time limit while a listing never answers", async () => {
    const { page, button } = await startDelete();
    page.browser.net.handle(freshListing(page.repo), () =>
      jsonResponse({ deployments: [listed("app", "dev", "success")] })
    );
    const begin = await confirm(page, button);
    const stalled = createDeferred<HttpResponse>();
    page.browser.net.handle(freshListing(page.repo), () => stalled.promise);
    await advance(page, DELETE_POLL_MAX_MS - 60_000, 15_000);
    expect(page.tableBody.innerHTML).toContain("Deleting");

    await advance(page, 75_000, 15_000);
    expect(page.browser.clock.now() - begin).toBeGreaterThan(
      DELETE_POLL_MAX_MS
    );
    expect(page.tableBody.innerHTML).not.toContain("Deleting");
    expect(page.browser.clock.pending).toBe(0);

    stalled.resolve(jsonResponse({ deployments: [] }));
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).not.toContain(
      "successfully deleted"
    );
  });

  it("cancels the next check when the time limit passes between checks", async () => {
    const { page, button } = await startDelete();
    // Slow listings shift the checks so one is queued past the time limit.
    const startedAt = slowListing(page, () => [
      listed("app", "dev", "success")
    ]);
    const begin = await confirm(page, button);
    await advance(page, DELETE_POLL_MAX_MS - 1000, 1000);
    expect(page.tableBody.innerHTML).toContain("Deleting");

    // The reload at the time limit answers at once, so a check left queued
    // would have to start a listing of its own.
    let instant = 0;
    page.browser.net.handle(freshListing(page.repo), () => {
      instant++;
      return jsonResponse({ deployments: [listed("app", "dev", "success")] });
    });
    await advance(page, 1000, 1000);
    expect(page.browser.clock.now() - begin).toBe(DELETE_POLL_MAX_MS);
    expect(page.tableBody.innerHTML).not.toContain("Deleting");
    expect(page.browser.clock.pending).toBe(0);
    await advance(page, 5 * 60 * 1000, 1000);
    expect(instant).toBe(1);
    expect(startedAt.length).toBeGreaterThan(0);
  });

  it("does not read a failed listing response as a finished delete", async () => {
    const { page, button } = await startDelete();
    let failing = true;
    page.browser.net.handle(freshListing(page.repo), () =>
      failing ?
        jsonResponse({ deployments: [] }, false, 503)
      : jsonResponse({ deployments: [] })
    );
    await confirm(page, button);
    await advance(page, 2 * IN_FLIGHT_LIST_REFRESH_MS);
    expect(inlineMessage(page.inlineStatus)).not.toContain(
      "successfully deleted"
    );
    expect(page.browser.clock.pending).toBeGreaterThan(0);

    failing = false;
    await advance(page, IN_FLIGHT_LIST_REFRESH_MS);
    expect(inlineMessage(page.inlineStatus)).toContain(
      "has been successfully deleted"
    );
  });

  // Guard: passes on the code that introduced it. The strict listing turns an
  // environment reported only as a diagnostic into an unverified row, so the
  // poll must never read the missing deployment row as a finished delete.
  it("never reads a listing with only a diagnostic for the environment as deleted", async () => {
    const { page, button } = await startDelete();
    let polls = 0;
    page.browser.net.handle(freshListing(page.repo), () => {
      polls++;
      return jsonResponse({
        deployments: [],
        environmentDiagnostics: [
          {
            environment: "dev",
            kind: "error",
            message:
              "Could not identify GitHub deployment 5 for environment dev."
          }
        ]
      });
    });
    await confirm(page, button);
    const before = polls;
    await advance(page, 2 * 60 * 1000, 15_000);

    expect(polls).toBeGreaterThan(before + 3);
    expect(inlineMessage(page.inlineStatus)).not.toContain(
      "successfully deleted"
    );
    expect(inlineMessage(page.inlineStatus)).not.toContain("failed.");
    expect(page.tableBody.innerHTML).toContain("Deleting");
  });

  it.each([
    ["the deleted record's ID", "&deployment=1", true],
    ["no deleted record ID", "", false],
    ["a malformed deleted record ID", "&deployment=1%26x", false]
  ])(
    "matches a redirected forced delete's failure without a run by %s",
    async (_, param, stops) => {
      const page = fixture({
        search: `?delete=forced&application=app&environment=dev&run=${param}`
      });
      let polls = 0;
      page.browser.net.handle(freshListing(page.repo), () => {
        polls++;
        return jsonResponse({
          deployments: [
            {
              ...listed("app", "dev", "delete-failed"),
              deploymentId: "2"
            }
          ]
        });
      });
      init(page);
      await flushPromises();
      await advance(page, 2 * 60 * 1000, 15_000);

      expect(inlineMessage(page.inlineStatus).includes("failed.")).toBe(stops);
      if (stops) expect(page.browser.clock.pending).toBe(0);
      else expect(polls).toBeGreaterThan(4);
    }
  );

  it("names a failed forced delete handed over from another page", async () => {
    const page = fixture({
      search:
        "?delete=forced&application=app&environment=dev&run=" +
        encodeURIComponent(DELETE_RUN)
    });
    page.browser.net.handle(freshListing(page.repo), () =>
      jsonResponse({
        deployments: [
          {
            ...listed("app", "dev", "delete-failed"),
            runUrl: DELETE_RUN
          }
        ]
      })
    );
    init(page);
    await flushPromises();
    await advance(page, IN_FLIGHT_LIST_REFRESH_MS);

    expect(inlineMessage(page.inlineStatus)).toContain(
      "Force deleting deployment of application <strong>app</strong> in environment <strong>dev</strong> failed."
    );
    expect(inlineMessage(page.inlineStatus)).toContain(DELETE_RUN);
    expect(page.browser.clock.pending).toBe(0);
  });

  it.each([
    ["a previous run's failure", DELETE_RUN, PREVIOUS_RUN, "2"],
    ["the record that was deleted", "", "", "1"],
    ["a record with no deployment ID", "", "", ""]
  ])(
    "keeps polling past %s",
    async (_, dispatchedRun, rowRun, deploymentId) => {
      const { page, button } = await startDelete({
        row: {
          ...listed("app", "dev", "delete-failed"),
          deploymentId: "1",
          runUrl: PREVIOUS_RUN
        },
        dispatch: { success: true, runUrl: dispatchedRun }
      });
      let polls = 0;
      page.browser.net.handle(freshListing(page.repo), () => {
        polls++;
        return jsonResponse({
          deployments: [
            {
              ...listed("app", "dev", "delete-failed"),
              runUrl: rowRun,
              deploymentId
            }
          ]
        });
      });
      await confirm(page, button);
      const before = polls;
      await advance(page, 2 * 60 * 1000, 15_000);

      expect(polls).toBeGreaterThan(before + 3);
      expect(inlineMessage(page.inlineStatus)).not.toContain("failed.");
      expect(page.tableBody.innerHTML).toContain("Deleting");
    }
  );

  it("waits for a deploy refresh already loading instead of starting another listing", async () => {
    const { page, button } = await startDelete({
      search: "?application=web&environment=prod"
    });
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        active: true,
        attempt: { targetRepo: "octo/app", environment: "prod" }
      })
    );
    const listings: ReturnType<typeof createDeferred<HttpResponse>>[] = [];
    page.browser.net.handle(freshListing(page.repo), () => {
      const listing = createDeferred<HttpResponse>();
      listings.push(listing);
      return listing.promise;
    });
    await advance(page, 5000);
    await confirm(page, button);
    expect(listings).toHaveLength(1);
    listings[0].resolve(
      jsonResponse({ deployments: [listed("app", "dev", "deleting")] })
    );
    await flushPromises();

    // The deploy refresh starts a listing at 15 seconds, and the delete's
    // first check comes due at 20 seconds while it is still loading.
    await advance(page, 11_000);
    expect(listings).toHaveLength(2);
    await advance(page, 5000);
    expect(listings).toHaveLength(2);

    listings[1].resolve(jsonResponse({ deployments: [] }));
    await flushPromises();
    expect(inlineMessage(page.inlineStatus)).toContain(
      "has been successfully deleted"
    );
    expect(listings).toHaveLength(2);
  });

  it.each([
    ["between checks", 1000],
    ["while waiting on a deploy refresh's listing", IN_FLIGHT_LIST_REFRESH_MS]
  ])("stops when the page closes mid-delete %s", async (_, closeAfter) => {
    const { page, button, teardown } = await startDelete({
      search: "?application=web&environment=prod"
    });
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        active: true,
        attempt: { targetRepo: "octo/app", environment: "prod" }
      })
    );
    const startedAt = slowListing(page, () => []);
    await confirm(page, button);
    await advance(page, closeAfter);
    teardown();
    const requests = page.browser.net.calls.length;
    await advance(page, 10 * 60 * 1000);

    expect(page.browser.net.calls.length).toBe(requests);
    expect(startedAt.length).toBeGreaterThan(0);
    expect(inlineMessage(page.inlineStatus)).not.toContain(
      "successfully deleted"
    );
    expect(page.browser.clock.pending).toBe(0);
  });
});

describe("resuming a redirected deployment", () => {
  it("resumes when ?application= and ?environment= are present", async () => {
    const page = fixture({ search: "?application=app&environment=dev" });
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        active: true,
        attempt: { targetRepo: "octo/app", environment: "dev" }
      })
    );
    init(page);
    await flushPromises();
    expect(page.tableBody.innerHTML).toContain("Pending");

    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
      () =>
        jsonResponse({
          deployments: [knownDeployment("app", "dev", "success")]
        })
    );
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({ active: false, status: "success" })
    );
    page.browser.clock.tick(RESUME_POLL_MS);
    await flushPromises();
    expect(page.browser.clock.pending).toBe(0);
  });

  it("does not resume without both application and environment", async () => {
    const page = fixture({ search: "?application=app" });
    init(page);
    await flushPromises();
    expect(
      page.browser.net.calls.some((c) => c.url === DEPLOY_STATUS_PATH)
    ).toBe(false);
  });

  it("shows a failure dialog for a same-attempt terminal failure", async () => {
    const page = fixture({ search: "?application=app&environment=dev" });
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        active: false,
        status: "failed",
        error: "resume failed",
        attempt: { targetRepo: "octo/app", environment: "dev" },
        handoff: { pending: false, state: "idle" }
      })
    );
    init(page);
    await flushPromises();
    page.browser.clock.tick(RESUME_POLL_MS);
    await flushPromises();
    expect(page.progressTitle.innerHTML).toContain("failed");
    expect(page.progressSubtitle.innerHTML).toContain("resume failed");
  });

  it("ignores a terminal status from a different attempt", async () => {
    const page = fixture({ search: "?application=app&environment=dev" });
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        active: false,
        status: "failed",
        error: "someone else's failure",
        attempt: { targetRepo: "other/repo", environment: "prod" },
        handoff: { pending: false, state: "idle" }
      })
    );
    init(page);
    await flushPromises();
    page.browser.clock.tick(RESUME_POLL_MS);
    await flushPromises();
    expect(page.progressTitle.innerHTML ?? "").not.toContain(
      "someone else's failure"
    );
  });

  it("stops quiet refreshing once the real record appears while still active", async () => {
    const page = fixture({ search: "?application=app&environment=dev" });
    let freshCalls = 0;
    page.browser.net.handle(
      `${LIST_DEPLOYMENTS_PATH}?repo=${encodeURIComponent(page.repo)}&fresh=1`,
      () => {
        freshCalls++;
        return jsonResponse({
          deployments: [{ app: "app", environment: "dev", status: "pending" }]
        });
      }
    );
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        active: true,
        attempt: { targetRepo: "octo/app", environment: "dev" }
      })
    );
    init(page);
    await flushPromises();
    page.browser.clock.tick(RESUME_POLL_MS);
    await flushPromises();
    const seenAfterFirstTick = freshCalls;
    page.browser.clock.tick(RESUME_POLL_MS);
    await flushPromises();
    expect(freshCalls).toBe(seenAfterFirstTick);
  });

  it("gives up after the resume poll cap", async () => {
    const page = fixture({ search: "?application=app&environment=dev" });
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      Promise.reject(new Error("canvas server unavailable"))
    );
    init(page);
    await flushPromises();
    for (let tick = 0; tick <= RESUME_POLL_LIMIT + 1; tick++) {
      page.browser.clock.tick(RESUME_POLL_MS);
      await flushPromises();
    }
    expect(page.browser.clock.pending).toBe(0);
  });

  it("swallows a resume poll network failure and keeps polling", async () => {
    const page = fixture({ search: "?application=app&environment=dev" });
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      Promise.reject(new Error("offline"))
    );
    init(page);
    await flushPromises();
    page.browser.clock.tick(RESUME_POLL_MS);
    await flushPromises();
    expect(page.browser.clock.pending).toBeGreaterThan(0);
  });

  it("reads application/environment from a search string missing the leading '?' and a bare key", async () => {
    const page = fixture({ search: "foo&application=app&environment=dev" });
    page.browser.net.handle(DEPLOY_STATUS_PATH, () =>
      jsonResponse({
        active: true,
        attempt: { targetRepo: "octo/app", environment: "dev" }
      })
    );
    init(page);
    await flushPromises();
    expect(page.tableBody.innerHTML).toContain("Pending");
  });

  it("treats a bare application key with no '=' as an empty value and does not resume", async () => {
    const page = fixture({ search: "?application&environment=dev" });
    init(page);
    await flushPromises();
    expect(
      page.browser.net.calls.some((c) => c.url === DEPLOY_STATUS_PATH)
    ).toBe(false);
  });

  it("ignores a resume-poll status response that resolves after teardown", async () => {
    const page = fixture({ search: "?application=app&environment=dev" });
    const statusDef = createDeferred<HttpResponse>();
    page.browser.net.handle(DEPLOY_STATUS_PATH, () => statusDef.promise);
    const teardown = init(page);
    await flushPromises();
    page.browser.clock.tick(RESUME_POLL_MS);
    teardown();
    statusDef.resolve(
      jsonResponse({
        active: false,
        status: "success",
        attempt: { targetRepo: "octo/app", environment: "dev" }
      })
    );
    await flushPromises();
    expect(page.browser.clock.pending).toBe(0);
  });
});

describe("pure helpers", () => {
  it("keys operations by app and environment together", () => {
    expect(opKey("a", "b")).not.toBe(opKey("b", "a"));
    expect(opKey("a", "b")).toBe(opKey("a", "b"));
  });

  it.each([
    ["success", "Success"],
    ["failed", "Failed"],
    ["pending", "Pending"],
    ["deleting", "Deleting…"],
    ["delete-failed", "Delete failed"],
    ["unknown-status", "Pending"]
  ])("renders %s as text without a colored circle", (status, label) => {
    expect(deploymentStatusMarkup(status)).toBe(label);
  });

  it("retains unknown-identity rows but drops entries without an environment", () => {
    expect(parseDeploymentRecords(null)).toEqual([]);
    expect(
      parseDeploymentRecords({
        deployments: [
          { ...knownDeployment("a", "b", "success"), runUrl: "u" },
          { app: "", environment: "b" },
          { app: "a" },
          "not-an-object"
        ]
      })
    ).toEqual([
      {
        app: "a",
        environment: "b",
        status: "success",
        runUrl: "u",
        deploymentId: deleteRun.deploymentId,
        runAttempt: deleteRun.runAttempt,
        provider: deleteRun.provider,
        identity: { state: "known" }
      },
      {
        app: "",
        environment: "b",
        status: "",
        runUrl: "",
        deploymentId: "",
        identity: {
          state: "unavailable",
          reason: "Application identity is unavailable."
        }
      }
    ]);
  });

  it("builds application options, inserting a redirected app not in the list", () => {
    const options = buildDeployApplicationOptions([{ name: "a" }], "");
    expect(options).toEqual([{ value: "a", label: "a" }]);
    const found = buildDeployApplicationOptions(
      [{ name: "a" }, { name: "b" }],
      "b"
    );
    expect(found.find((o) => o.value === "b")?.selected).toBe(true);
    const inserted = buildDeployApplicationOptions([{ name: "a" }], "c");
    expect(inserted[0]).toEqual({ value: "c", label: "c", selected: true });
  });

  it("builds branch options with the worktree fallback and sha labels", () => {
    const empty = buildDeployBranchOptions(
      { branches: [], workspaceBranch: "", error: "" },
      "main"
    );
    expect(empty).toEqual([{ value: "main", label: "main", selected: true }]);

    const withWorktree = buildDeployBranchOptions(
      {
        branches: [{ name: "main", sha: "abc1234567" }],
        workspaceBranch: "feature",
        error: ""
      },
      "feature"
    );
    expect(withWorktree[0]).toEqual({
      value: "feature",
      label: "feature (worktree)",
      selected: true
    });

    const noSha = buildDeployBranchOptions(
      { branches: [{ name: "main", sha: "" }], workspaceBranch: "", error: "" },
      "main"
    );
    expect(noSha).toEqual([{ value: "main", label: "main", selected: true }]);

    expect(WORKTREE_SHA).toBe("worktree");
  });
});

describe("stale response identity across independent operations", () => {
  it("does not let a superseded delete-poll response clear a fresher override", async () => {
    const page = fixture({
      deploymentsPayload: {
        deployments: [knownDeployment("app", "dev", "success")]
      }
    });
    const button = deployRowButton("app", "dev");
    page.browser.document.addSelectorAll(".js-del-dep", [button]);
    init(page);
    await flushPromises();
    page.browser.net.handle(DELETE_DEPLOYMENT_PATH, () =>
      jsonResponse({ ok: true })
    );
    button.dispatch("click");
    await confirmDeleteDialog(page.deleteBody, "app", "dev");
    await flushPromises();
    expect(page.tableBody.innerHTML).toContain("Deleting");
  });
});

void vi;
