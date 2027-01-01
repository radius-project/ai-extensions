import {
  DELETE_RADIUS_REF,
  RADIUS_REF,
  enableAccessEntriesCommand,
  redactCredentials,
  type DeploymentRow
} from "@radius-project/core";
import { remediationView } from "@radius-project/core/remediations";
import { createHash } from "node:crypto";
import type { EventEmitter } from "node:events";
import { promises as fs, type Dirent } from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import {
  azureDiscoveryCommands,
  armCleanupHistory,
  baseCanvasState,
  cleanupHistoryScenario,
  CREDENTIAL_SENTINEL,
  defaultFakeCliScenario,
  expect,
  PLACEHOLDER_SECRET,
  PROFILE_NAME,
  PROFILE_SUBSCRIPTION_ID,
  prepareCredentialStoreIsolation,
  REPOSITORY,
  REPOSITORY_ROOT,
  test,
  VERIFICATION_WORKFLOW_BLOB_SHA,
  VERIFICATION_WORKFLOW_CONTENT,
  WORKTREE_BRANCH,
  type CanvasHarness,
  type FakeCliCall,
  type FakeCliCommand,
  type FakeCliScenario,
  workflowJobsCommand
} from "./support/canvas-harness.js";
import type { Locator, Page, TestInfo } from "@playwright/test";
import {
  collectWorkflowFailure,
  describeWorkflowProtection,
  parseWorkflowProtection
} from "@radius-project/core";
import { pendingEnvironment } from "@radius-project/adapter-shared/test-support/workflow-observation";
import { COMMAND_RUN_LABEL } from "../../src/browser/command-action.js";
import {
  HEARTBEAT_DISCONNECTED_MESSAGE,
  HEARTBEAT_INTERVAL_MS
} from "../../src/browser/heartbeat.js";
import { AWS_SUBNET_NOTE } from "../../src/browser/environment/aws-infrastructure.js";
import {
  awsAppBoundary,
  defaultAwsDeployRoleName
} from "../../src/aws-deploy-role-name.js";
import {
  generateDeleteWorkflow,
  generateDeployWorkflow,
  generateVerifyWorkflow
} from "../../src/infra.js";
import type { DeployRepairHandoffInput } from "../../src/server.js";
import { GITHUB_ENVIRONMENT_RECHECK_DELAY_MS } from "../../src/browser/environment/profiles.js";
import { createSelectedNamespaceClaimsPorts } from "../../src/server/services/create-environment-namespace-claims.js";
// Bound to the production constants so the retry cadence is exercised at the
// value the compiled browser bundle actually schedules, not a copy of it.
import { DIFF_RETRY_MS } from "../../src/browser/pages/graph-diff-page.js";
import { GRAPH_RETRY_MAX_MS } from "../../src/browser/pages/graph-page.js";
import { PLAN_RETRY_MS } from "../../src/browser/pages/planned-graph-page.js";
import {
  DEPLOYED_GRAPH_POLL_MS,
  DEPLOYED_STATE_POLL_FAST_WINDOW_MS,
  DEPLOYED_STATE_POLL_MS,
  DEPLOYED_STATE_POLL_SLOW_MS
} from "../../src/browser/pages/deployed-graph-page.js";
import {
  ARTIFACT_PAGE_SIZE,
  DEPLOY_COMPLETED_UNCONFIRMED_MESSAGE,
  DEPLOY_MONITOR_TIMED_OUT_MESSAGE,
  settleDeployStatuses
} from "../../src/deploy-artifacts.js";
import type { CanvasGraphResource, CanvasState } from "../../src/shared.js";
import { createUnconfirmedMonitor } from "../support/server/unconfirmed-monitor.js";
import { createDeferred } from "../support/browser/fakes.js";
import { DELETE_DIALOG_RESOURCE_LIMIT } from "../../src/browser/delete-dialog.js";
import { workspaceSourceRevision } from "../../src/workspace.js";
import {
  createWorkflowRunLedger,
  forceDeleteDeploymentThroughCanvas,
  type WorkflowRunLedger
} from "../e2e-cloud/support/cloud-canvas-steps.js";
import type { CloudCommandPort } from "../e2e-cloud/support/cloud-command-port.js";
import {
  DEPLOYED_GRAPH_STATE_ID,
  DEPLOYING_PAGE_STATE_ID,
  DEPLOY_RESULT_STATE_ID,
  ENVIRONMENT_PAGE_STATE_ID,
  GRAPH_DIFF_STATE_ID,
  GRAPH_PAGE_STATE_ID,
  PLANNED_GRAPH_STATE_ID,
  type PageStateById,
  type PageStateId
} from "../../src/pages/browser-state-ids.js";
import {
  HOSTILE_GIT_BRANCH,
  HOSTILE_PAGE_TEXT,
  pageStateCases,
  STATE_ATTEMPT_ID,
  STATE_RESOURCE
} from "../support/pages/page-state-cases.js";
import {
  ensureFixtureProject,
  sendSessionPrompt,
  waitForIdleSession,
  waitForSignedInShell
} from "../e2e-cloud/support/copilot-app-ui.js";
import { observeCloudDiscovery } from "../e2e-cloud/support/cloud-discovery-diagnostics.js";

for (const host of ["page", "frame"] as const) {
  test(`Cloud discovery captures the first failure and stops a blocked selector in a ${host} @safety`, async ({
    canvas,
    page
  }, testInfo) => {
    await page.goto(canvas.baseUrl);
    if (host === "frame") {
      await page.setContent(`<iframe src="${canvas.baseUrl}"></iframe>`);
      await page.locator("iframe").contentFrame().locator("body").waitFor();
    }
    const target =
      host === "frame" ?
        page.frames().find((frame) => frame !== page.mainFrame())
      : page;
    if (!target) throw new Error("Missing test frame");
    await target.setContent(`
      <select id="azure-rg-select"><option selected>selected-group</option></select>
      <select id="azure-cluster-select"><option selected>selected-cluster</option></select>
      <select id="azure-namespace-select" disabled><option selected>Loading</option></select>
      <input id="azure-namespace-custom" value="" style="display:none">
    `);
    await page.route("**/api/discover", async (route) => {
      expect(route.request().headers()["x-radius-discovery-diagnostics"]).toBe(
        "1"
      );
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          diagnostics: {
            events: [
              {
                step: "kubectl get namespaces",
                exitCode: 1,
                signal: null,
                timedOut: false,
                error: "fixture-opaque-credential denied"
              }
            ]
          },
          errors: { namespaces: "kubectl denied fixture-opaque-credential" },
          namespaces: []
        })
      });
    });
    const diagnostics = await observeCloudDiscovery(target, testInfo, [
      "fixture-opaque-credential"
    ]);
    try {
      await expect(
        diagnostics.guard(async () => {
          await target.evaluate(() =>
            fetch("/api/discover", {
              method: "POST",
              body: "{}"
            }).then((response) => {
              // Discovery rendering can clear the selected target before the
              // network observer receives the decoded response.
              document
                .getElementById("azure-cluster-select")
                ?.replaceChildren();
              return response.json();
            })
          );
          await target
            .locator("#azure-namespace-select")
            .selectOption("team", { timeout: 5000 });
        })
      ).rejects.toThrow("Cloud discovery failed");
      await target.locator("#azure-cluster-select").evaluate((element) => {
        element.replaceChildren(
          new Option("changed-by-cleanup", "changed-by-cleanup")
        );
      });
    } finally {
      await diagnostics.dispose();
      await page.unroute("**/api/discover");
    }
    const attachment = testInfo.attachments.find(
      (entry) => entry.name === "cloud-discovery-diagnostics"
    );
    if (!attachment?.path) throw new Error("Missing diagnostic attachment");
    const text = await fs.readFile(attachment.path, "utf8");
    expect(text).toContain("selected-cluster");
    expect(text).toContain("Loading");
    expect(text).not.toContain("changed-by-cleanup");
    expect(text).not.toContain("fixture-opaque-credential");
    expect(JSON.parse(text).events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "failure-snapshot" })
      ])
    );
    const first = JSON.parse(text).events.find(
      (event: { kind: string }) => event.kind === "first-failure"
    );
    expect(first.details.beforeRequest.selectors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "azure-cluster-select",
          value: "selected-cluster"
        })
      ])
    );
  });
}

for (const { name, markup } of [
  {
    name: "welcome",
    markup:
      '<button aria-label="Sign in to GitHub, Control + Enter">Sign in</button>'
  },
  {
    name: "device authorization",
    markup:
      "<h1>Authorize the app using this code.</h1><button>Copy code</button>"
  },
  {
    name: "repository onboarding",
    markup: "<h1>Connect your repositories</h1><button>Continue</button>"
  }
]) {
  test(`Copilot sign-in refuses ${name} without user interaction @safety`, async ({
    page
  }) => {
    await page.setContent(`
      ${markup}
      <output id="clicks">0</output>
      <script>
        document.querySelector('button').onclick = () => {
          document.querySelector('#clicks').textContent = '1';
        };
      </script>
    `);
    await expect(waitForSignedInShell(page)).rejects.toThrow(
      "Cloud E2E requires an upstream unattended authentication interface; human approval is not supported."
    );
    await expect(page.locator("#clicks")).toHaveText("0");
  });
}

test("Copilot sign-in preserves an existing signed-in shell @safety", async ({
  page
}) => {
  await page.setContent(`
    <nav aria-label="Quick links"><button>New</button></nav>
    <section aria-label="Projects"><button>New project or session</button></section>
  `);
  await waitForSignedInShell(page);
  await expect(
    page.getByRole("button", { name: "New", exact: true })
  ).toBeVisible();
});

test("Copilot project selection waits for an asynchronous result @safety", async ({
  page
}) => {
  let release: (() => void) | undefined;
  let arrived: (() => void) | undefined;
  const searchArrived = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  await page.route("http://127.0.0.1:43123/repositories", async (route) => {
    await new Promise<void>((resolve) => {
      release = resolve;
      arrived?.();
    });
    await route.fulfill({ json: ["example/fixture"] });
  });
  await page.route("http://127.0.0.1:43123/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `
      <section aria-label="Projects">
        <button>New project or session</button>
        <button role="menuitem">Add project</button>
        <div id="ready"></div>
      </section>
      <div role="dialog">
        <input role="combobox">
        <div id="options"></div>
        <button id="clone" disabled>Clone</button>
      </div>
      <script>
        document.querySelector('input').oninput = async () => {
          const repositories = await (await fetch('/repositories')).json();
          const option = document.createElement('button');
          option.setAttribute('role', 'option');
          option.textContent = repositories[0];
          option.onclick = () => document.querySelector('#clone').disabled = false;
          document.querySelector('#options').append(option);
        };
        document.querySelector('#clone').onclick = () => {
          document.querySelector('[role=dialog]').remove();
          document.querySelector('#ready').innerHTML = '<button>New session in fixture</button>';
        };
      </script>`
    })
  );
  try {
    await page.goto("http://127.0.0.1:43123/");
    await Promise.all([
      ensureFixtureProject(page, "example/fixture", "fixture"),
      (async () => {
        await searchArrived;
        await expect(
          page.getByRole("button", { name: "Clone", exact: true })
        ).toBeDisabled();
        release?.();
      })()
    ]);
    await expect(
      page.getByRole("button", { name: "New session in fixture" })
    ).toBeVisible();
  } finally {
    release?.();
  }
});

test("Copilot session waits for explicit idle before another prompt @safety", async ({
  page
}) => {
  await page.setContent(`
    <button aria-label="Prepare · branch, session information">Info</button>
    <section aria-label="Projects">
      <div role="tree" aria-label="Projects">
        <div id="status" aria-label="Prepare. Status: Working. now"></div>
      </div>
    </section>
    <main><textarea aria-label="Message"></textarea><button id="send">Send message</button></main>
    <script>
      document.querySelector('#send').onclick = () => document.querySelector('#status')
        .setAttribute('aria-label', 'Prepare. Status: Idle. now');
    </script>`);
  await Promise.all([
    waitForIdleSession(page),
    sendSessionPrompt(page, "Model the clean fixture.")
  ]);
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue(
    "Model the clean fixture."
  );
});

const VALID_TENANT_ID = "11111111-1111-1111-1111-111111111111";
const SOURCE_FILE = "src/web/app.ts";
const SOURCE_LINE = 12;
const REMOVED_SOURCE_FILE = "src/web/worker.ts";
const DIFF_BASE_BRANCH = "main";

async function captureDeployEvidence(
  page: Page,
  testInfo: TestInfo,
  name: string
): Promise<void> {
  const screenshotPath = testInfo.outputPath(name + ".png");
  await page.screenshot({
    path: screenshotPath,
    fullPage: true,
    animations: "disabled"
  });
  await testInfo.attach(name, {
    path: screenshotPath,
    contentType: "image/png"
  });
}

async function stubPageStateGraphRequests(page: Page): Promise<void> {
  await page.route("**/api/discover-branches", async (route) => {
    await route.fulfill({
      json: {
        branches: [
          { name: "main", sha: "a".repeat(40) },
          { name: HOSTILE_GIT_BRANCH, sha: "b".repeat(40) }
        ],
        workspaceBranch: HOSTILE_GIT_BRANCH
      }
    });
  });
  for (const path of ["load-graph", "plan-graph", "diff-branches"]) {
    await page.route(`**/api/${path}`, async (route) => {
      await route.fulfill({
        json: { resources: [STATE_RESOURCE], provider: "azure" }
      });
    });
  }
}

async function expectParsedPageState(
  page: Page,
  id: PageStateId,
  expected: PageStateById[PageStateId]
): Promise<void> {
  const element = page.locator(`#${id}`);
  await expect(element).toHaveCount(1);
  expect(JSON.parse((await element.textContent()) ?? "")).toEqual(expected);
  await expect(element).toHaveJSProperty("tagName", "DIV");
  await expect(element).toHaveAttribute("hidden", "");
  await expect(element.locator(":scope > *")).toHaveCount(0);
  await expect(page.locator("[data-state-injected], svg[onload]")).toHaveCount(
    0
  );

  const handlers = await page.locator("*").evaluateAll((nodes) =>
    nodes.flatMap((node) => {
      const getAttributeNames: unknown = Reflect.get(node, "getAttributeNames");
      if (typeof getAttributeNames !== "function") {
        throw new Error("Expected a browser element with attribute names.");
      }
      const names: unknown = Reflect.apply(getAttributeNames, node, []);
      if (!Array.isArray(names)) throw new Error("Expected attribute names.");
      return names.filter((name: unknown) => {
        if (typeof name !== "string")
          throw new Error("Expected an attribute name.");
        return name.toLowerCase().startsWith("on");
      });
    })
  );
  expect(handlers).toEqual([]);
  const scripts = await page.locator("script").allTextContents();
  expect(
    scripts.some((source) => source.includes("__radiusStateExecuted"))
  ).toBe(false);
  expect(
    await page.evaluate(() => Reflect.get(globalThis, "__radiusStateExecuted"))
  ).toBeUndefined();
}

async function filesContainingText(
  directory: string,
  text: string
): Promise<string[]> {
  const matches: string[] = [];
  let entries: Dirent<string>[];
  try {
    entries = await fs.readdir(directory, {
      recursive: true,
      withFileTypes: true,
      encoding: "utf8"
    });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return matches;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const filePath = path.join(entry.parentPath, entry.name);
    const content = await fs.readFile(filePath);
    if (content.includes(Buffer.from(text))) matches.push(filePath);
  }
  return matches;
}

async function waitForStableComputedTransform(
  page: Page,
  viewport: Locator
): Promise<string> {
  let previous = "";
  let current = "";
  let stableChecks = 0;
  await expect
    .poll(async () => {
      await page.clock.fastForward(50);
      current = await viewport.evaluate((element) => {
        const getComputedStyleFromGlobal = Reflect.get(
          globalThis,
          "getComputedStyle"
        );
        if (typeof getComputedStyleFromGlobal !== "function") return "none";
        const computedStyle = Reflect.apply(
          getComputedStyleFromGlobal,
          globalThis,
          [element]
        );
        if (computedStyle === null || typeof computedStyle !== "object") {
          return "none";
        }
        return String(Reflect.get(computedStyle, "transform"));
      });
      if (current === previous && current !== "none") stableChecks++;
      else stableChecks = 0;
      previous = current;
      return stableChecks;
    })
    .toBeGreaterThanOrEqual(2);
  return current;
}

// The environment-deletion route refuses (409 app-deployed) while an
// application is still deployed to the environment, and only deletes
// Azure-backed environments (it reads AZURE_CLIENT_ID / AZURE_TENANT_ID to plan
// the credential and app-registration cleanup). The default fixture has an
// active deployment (dep-1) and no Azure identity variables, so the deletion
// journeys start from a scenario where the environment has no active app and is
// classified Azure: the two deployment-list lookups the active-app guard runs
// return empty, the environment's variable listing carries the Azure identity,
// and the repository-id lookup the target discovery makes resolves.
async function setScenarioWithoutActiveDeployment(
  canvas: CanvasHarness,
  identity: readonly string[] = [
    "AZURE_CLIENT_ID\tfixture-client-id",
    "AZURE_TENANT_ID\tfixture-tenant-id"
  ]
): Promise<void> {
  const argsOf = (command: FakeCliCommand): string[] => command.args ?? [];
  await canvas.setScenarioOverrides(
    defaultFakeCliScenario(),
    [
      (command) => {
        const listsEnvironmentDeployments =
          command.tool === "gh" &&
          argsOf(command).some(
            (arg) =>
              arg.includes("/deployments?") &&
              arg.includes("environment=fixture-environment")
          );
        if (listsEnvironmentDeployments) return { ...command, stdout: "" };
        return command;
      },
      (command) => {
        const listsEnvironmentVariablesWithValues =
          command.tool === "gh" &&
          argsOf(command).some((arg) =>
            arg.includes("/environments/fixture-environment/variables")
          ) &&
          argsOf(command).some((arg) => arg.includes(".value"));
        if (!listsEnvironmentVariablesWithValues) return command;
        return {
          ...command,
          stdout: [command.stdout ?? "", ...identity]
            .filter((line) => line.length > 0)
            .join("\n")
        };
      }
    ],
    [
      {
        tool: "gh",
        args: ["api", `/repos/${REPOSITORY}`, "--jq", ".id"],
        stdout: "101\n"
      }
    ]
  );
}

async function waitForOperationState(
  page: Page,
  operationId: string,
  state: string
): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(async (id) => {
        const response = await fetch(`/api/operations/${id}`);
        const payload = (await response.json()) as {
          operation?: { state?: string };
        };
        return payload.operation?.state;
      }, operationId)
    )
    .toBe(state);
}

async function seed(canvas: CanvasHarness): Promise<void> {
  await fs.mkdir(path.join(canvas.workspacePath, "src", "web"), {
    recursive: true
  });
  await fs.writeFile(
    path.join(canvas.workspacePath, SOURCE_FILE),
    `${"// fixture source\n".repeat(SOURCE_LINE + 2)}`,
    "utf8"
  );
  await fs.writeFile(
    path.join(canvas.workspacePath, ".radius", "app.bicep"),
    [
      "extension radius",
      "",
      "resource app 'Radius.Core/applications@2023-10-01-preview' = {",
      "  name: 'radius-app'",
      "}"
    ].join("\n"),
    "utf8"
  );
  await canvas.setScenario(defaultFakeCliScenario());
  await canvas.seedState(baseCanvasState(canvas.workspacePath));
}

// A delete check fires on the page's fake clock, but its listing is answered
// and processed in real time before the next check is scheduled. Step the
// clock until exactly one more listing arrives and the page has had time to
// act on it, so neither a slow answer nor an extra listing goes unnoticed.
// The Deployments page asks for a fresh listing; the Deployed graph page reads
// the cached one.
async function nextDeleteCheck(
  page: Page,
  listings: readonly { fresh: boolean }[],
  fresh = true
): Promise<void> {
  const before = listings.length;
  await expect
    .poll(
      async () => {
        if (listings.length === before) await page.clock.fastForward(1000);
        return listings.length;
      },
      { intervals: [50], timeout: 20_000 }
    )
    .toBe(before + 1);
  await page.waitForTimeout(LISTING_LATENCY_MS + 300);
  expect(listings).toHaveLength(before + 1);
  expect(listings.at(-1)?.fresh).toBe(fresh);
}

async function expectNoMoreDeleteChecks(
  page: Page,
  listings: readonly { fresh: boolean }[]
): Promise<void> {
  const stopped = listings.length;
  for (let minute = 0; minute < 5; minute++) {
    await page.clock.fastForward(60_000);
    await page.waitForTimeout(50);
  }
  await page.waitForTimeout(LISTING_LATENCY_MS + 300);
  expect(listings).toHaveLength(stopped);
}

// Real listings take a while; answering at once would hide a test that
// advances the clock before the page has processed the previous answer.
const LISTING_LATENCY_MS = 300;

async function gotoCanvas(
  page: Page,
  canvas: CanvasHarness,
  canvasPage: string
): Promise<void> {
  await page.goto(`${canvas.baseUrl}/?page=${canvasPage}`);
  await page.waitForLoadState("domcontentloaded");
}

// Simulates a WebView older than Safari 17.4, which drops every @scope block.
function withoutScopedRules(html: string): string {
  let unscoped = "";
  let index = 0;
  for (const match of html.matchAll(/@scope\b[^{]*\{/g)) {
    if (match.index < index) continue;
    let end = match.index + match[0].length;
    for (let depth = 1; depth > 0; end++) {
      if (end >= html.length) throw new Error("Unterminated @scope block");
      if (html[end] === "{") depth++;
      else if (html[end] === "}") depth--;
    }
    unscoped += html.slice(index, match.index);
    index = end;
  }
  return unscoped + html.slice(index);
}

function readGraphStyles() {
  const properties = [
    "display",
    "position",
    "z-index",
    "box-sizing",
    "width",
    "color",
    "background-color",
    "border-top-style",
    "border-top-width",
    "border-top-color",
    "border-top-left-radius",
    "padding-top",
    "font-size",
    "font-weight",
    "white-space",
    "stroke",
    "stroke-width",
    "cursor"
  ];
  const selectors = [
    ".radius-graph",
    ".react-flow",
    ".react-flow__renderer",
    ".react-flow__pane",
    ".react-flow__node",
    ".rad-node",
    ".rad-node__title",
    ".rad-node__type",
    ".react-flow__edge-path",
    ".react-flow__controls-button"
  ];
  const sample: Record<string, Record<string, string>> = {};
  for (const selector of selectors) {
    const element = document.querySelector(selector);
    if (!element) return false;
    const style = getComputedStyle(element);
    sample[selector] = Object.fromEntries(
      properties.map((name) => [name, style.getPropertyValue(name)])
    );
  }
  return sample;
}

// Buttons such as #plan-btn animate background-color (and opacity) over a
// 0.15s CSS transition when they go from disabled to enabled, while their
// text color switches instantly. Running axe mid-transition can sample any
// background between the disabled gray and the final enabled color, so its
// reported contrast ratio is not representative of the steady-state UI.
// Callers must first wait for the page state they want to scan: pending
// requests can start new transitions after this snapshot. Then wait for
// running transitions without waiting for infinite loading animations.
async function waitForTransitionsToSettle(page: Page): Promise<void> {
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((animation) => animation instanceof CSSTransition)
        .map((animation) => animation.finished.catch(() => undefined))
    )
  );
}

async function expectNoWcagViolations(page: Page): Promise<void> {
  await waitForTransitionsToSettle(page);
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(
    results.violations.map((violation) => ({
      id: violation.id,
      targets: violation.nodes.map((node) => node.target.join(" "))
    }))
  ).toEqual([]);
}

async function expectVerticallyAligned(
  first: Locator,
  second: Locator
): Promise<void> {
  const firstBox = await first.boundingBox();
  const secondBox = await second.boundingBox();
  if (firstBox === null || secondBox === null) {
    throw new Error("Expected both elements to have layout boxes.");
  }
  expect(
    Math.abs(
      firstBox.y + firstBox.height / 2 - (secondBox.y + secondBox.height / 2)
    )
  ).toBeLessThanOrEqual(1);
}

function bodyFor(canvas: CanvasHarness, pathName: string): unknown {
  return canvas.requests.find(
    (request) => request.method === "POST" && request.path === pathName
  )?.body;
}

async function routeDeployedPage(
  page: Page,
  deploymentStatus: () => string | null,
  abandon?: (body: unknown, nonce: string) => void,
  resources: unknown[] = [],
  deleteLogin = "fixture-user"
): Promise<void> {
  await page.route("**/api/list-applications**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ applications: [{ name: "radius-app" }] })
    });
  });
  await page.route("**/api/list-environments**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        environments: [
          {
            name: "fixture-environment",
            provider: "azure",
            status: "success"
          }
        ]
      })
    });
  });
  await page.route("**/api/list-deployments**", async (route) => {
    const status = deploymentStatus();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        deleteLogin,
        deployments:
          status === null ?
            []
          : [
              {
                app: "radius-app",
                environment: "fixture-environment",
                status,
                deploymentId: "7",
                provider: "azure",
                runAttempt: 1,
                runUrl: `https://github.com/${REPOSITORY}/actions/runs/42`,
                identity: { state: "known", application: "radius-app" }
              }
            ]
      })
    });
  });
  await page.route("**/api/deployed-graph**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        resources,
        mode: resources.length > 0 ? "terminal" : "greyed"
      })
    });
  });
  await page.route("**/api/deploy-status**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ status: "pending", logTotal: 0 })
    });
  });
  await page.route("**/api/abandon-deployment", async (route) => {
    abandon?.(
      route.request().postDataJSON(),
      route.request().headers()["x-radius-mutation-nonce"] ?? ""
    );
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ outcome: "abandoned" })
    });
  });
}

// Environment creation is a two-step wizard: step 1 picks the cloud credential
// profile, step 2 holds the environment name and the GitHub identity block.
// Step 2 is hidden until a profile is chosen, so any journey that asserts on
// step 2 has to pass through step 1 first. Driven entirely by keyboard, so this
// also exercises the credential-selection listbox rather than skipping it.
async function openEnvironmentWizard(page: Page): Promise<void> {
  const newEnvironment = page.locator("#new-env-btn");
  await newEnvironment.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#env-form")).toBeVisible();

  // The wizard hands focus to the profile control, since that is the only
  // decision available on step 1.
  const profile = page.locator("#env-profile-button");
  await expect(profile).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(profile).toHaveAttribute("aria-expanded", "true");

  const option = page
    .locator("#env-profile-menu")
    .getByRole("option", { name: new RegExp(PROFILE_NAME) });
  await option.focus();
  await page.keyboard.press("Enter");
  await expect(profile).toBeFocused();

  const next = page.locator("#env-step1-next");
  await expect(next).toBeEnabled();
  await next.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#env-step-details")).toBeVisible();
}

// The Retry setup journeys run the production setup runner against the fake
// CLI. These helpers model the GitHub state it reads: the Radius workflows are
// already on the default branch from an earlier setup, so their content does
// not depend on the new operation's id.
const RETRY_ENVIRONMENT = "fixture-environment";
const RETRY_FAILED_RUN_ID = 39;
const RETRY_NEW_RUN_ID = 41;
const RETRY_REPOSITORY_ID = 42;
const GH_NOT_FOUND = { exitCode: 1, stderr: "gh: Not Found (HTTP 404)" };

function isApplicationDeleteDispatch({ args }: { args: string[] }): boolean {
  return (
    args.includes("POST") &&
    args.some((arg) =>
      /\/actions\/workflows\/(?:delete-application\.yml|\d+)\/dispatches$/u.test(
        arg
      )
    )
  );
}

function ghCommand(
  args: string[],
  stdout: string,
  fields: Partial<FakeCliCommand> = {}
): FakeCliCommand {
  return { tool: "gh", args, stdout, ...fields };
}

async function workflowTemplateCommands(): Promise<FakeCliCommand[]> {
  const directory = path.join(REPOSITORY_ROOT, ".github", "extension");
  const files = (await fs.readdir(directory)).filter((file) =>
    file.endsWith(".yml")
  );
  const commands: FakeCliCommand[] = [];
  for (const file of files) {
    const content = await fs.readFile(path.join(directory, file));
    for (const ref of new Set([RADIUS_REF, DELETE_RADIUS_REF])) {
      commands.push(
        ghCommand(
          [
            "api",
            `/repos/radius-project/ai-extensions/contents/.github/extension/${file}?ref=${ref}`
          ],
          JSON.stringify({
            content: content.toString("base64"),
            encoding: "base64",
            size: content.length
          })
        )
      );
    }
  }
  return commands;
}

// Requires the workflow templates in the active scenario, because the
// production generators fetch them through the fake `gh`.
async function existingWorkflowCommands(
  provider: "azure" | "aws",
  includeAws: boolean
): Promise<FakeCliCommand[]> {
  const workflows = {
    ...(await generateDeployWorkflow(RETRY_ENVIRONMENT, ".radius/app.bicep", {
      includeAws
    })),
    ...(await generateDeleteWorkflow(RETRY_ENVIRONMENT, { includeAws })),
    "radius-verify-credentials.yml": await generateVerifyWorkflow(
      RETRY_ENVIRONMENT,
      provider
    )
  };
  const contents = (file: string) =>
    `/repos/${REPOSITORY}/contents/.github/workflows/${file}`;
  // Signed workflow commits read the default branch head, then each file's
  // blob at exactly that commit.
  const head = "1".repeat(40);
  const commands: FakeCliCommand[] = [
    ghCommand(
      ["api", `/repos/${REPOSITORY}/git/ref/heads/main`, "--jq", ".object.sha"],
      `${head}\n`
    )
  ];
  for (const [file, content] of Object.entries(workflows)) {
    const bytes = Buffer.from(content);
    const base64 = bytes.toString("base64");
    const sha = createHash("sha1")
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest("hex");
    commands.push(
      ghCommand(
        ["api", `${contents(file)}?ref=main`],
        JSON.stringify({
          sha,
          content: base64,
          encoding: "base64",
          size: bytes.length
        })
      ),
      ghCommand(
        ["api", `${contents(file)}?ref=main`, "--jq", ".content"],
        base64
      ),
      ghCommand(["api", `${contents(file)}?ref=${head}`, "--jq", ".sha"], sha)
    );
  }
  for (const file of [...Object.keys(workflows), "radius-deploy.yml"]) {
    commands.push(
      ghCommand(
        ["api", `${contents(file)}?ref=${WORKTREE_BRANCH}`],
        "",
        GH_NOT_FOUND
      )
    );
  }
  commands.push(
    ghCommand(
      ["api", `${contents("radius-deploy.yml")}?ref=main`, "--jq", ".content"],
      "",
      GH_NOT_FOUND
    ),
    ghCommand(
      ["api", `${contents("radius-deploy.yml")}?ref=${head}`, "--jq", ".sha"],
      "",
      GH_NOT_FOUND
    )
  );
  return commands;
}

function retrySetupGitHubCommands(
  variables: readonly string[]
): FakeCliCommand[] {
  const environmentPath = `/repos/${REPOSITORY}/environments/${RETRY_ENVIRONMENT}`;
  return [
    ghCommand(
      ["api", `/repos/${REPOSITORY}`, "--jq", ".default_branch"],
      "main\n"
    ),
    ghCommand(
      ["api", `/repos/${REPOSITORY}`],
      JSON.stringify({
        full_name: REPOSITORY,
        id: RETRY_REPOSITORY_ID,
        owner: { id: 7, login: "fixture" },
        default_branch: "main",
        permissions: { admin: true, push: true }
      })
    ),
    ghCommand(
      ["api", `repos/${REPOSITORY}/commits?per_page=1`],
      JSON.stringify([{ sha: "1".repeat(40) }])
    ),
    ghCommand(
      ["api", `/repos/${REPOSITORY}/actions/oidc/customization/sub`],
      JSON.stringify({ use_default: true })
    ),
    ghCommand(["api", environmentPath], "", { ...GH_NOT_FOUND, times: 1 }),
    ghCommand(
      ["api", environmentPath],
      JSON.stringify({ id: 123, name: RETRY_ENVIRONMENT })
    ),
    {
      tool: "gh",
      argsPrefix: ["api", "--method", "PUT", environmentPath],
      // GitHub reports when it created the environment, which proves this
      // setup created it.
      stdout: JSON.stringify({
        id: 123,
        name: RETRY_ENVIRONMENT,
        created_at: new Date().toISOString()
      })
    },
    {
      tool: "gh",
      argsPrefix: [
        "api",
        "--paginate",
        `${environmentPath}/variables?per_page=100`
      ],
      stdout: ""
    },
    ...variables.map((name) =>
      ghCommand(
        ["api", `${environmentPath}/variables/${name}`],
        "",
        GH_NOT_FOUND
      )
    ),
    { tool: "gh", argsPrefix: ["variable", "set"], stdout: "" },
    ghCommand(
      [
        "run",
        "list",
        "--workflow=radius-verify-credentials.yml",
        "--limit",
        "1",
        "--json",
        "databaseId",
        "--repo",
        REPOSITORY
      ],
      '[{"databaseId":38}]'
    ),
    {
      tool: "gh",
      argsPrefix: ["workflow", "run", "radius-verify-credentials.yml"],
      stdout: `https://github.com/${REPOSITORY}/actions/runs/${RETRY_FAILED_RUN_ID}\n`,
      times: 1
    },
    {
      tool: "gh",
      argsPrefix: ["workflow", "run", "radius-verify-credentials.yml"],
      stdout: `https://github.com/${REPOSITORY}/actions/runs/${RETRY_NEW_RUN_ID}\n`
    }
  ];
}

function verifyRunCommands(
  runId: number,
  run: { status: string; conclusion: string | null },
  failed?: { step: string; log: string }
): FakeCliCommand[] {
  return [
    ghCommand(
      ["run", "view", String(runId), "--log", "--repo", REPOSITORY],
      failed ? `verify\t${failed.step}\t${failed.log}\n` : ""
    ),
    ghCommand(
      [
        "api",
        `repos/${REPOSITORY}/actions/runs/${runId}`,
        "--include",
        "--method",
        "GET"
      ],
      `HTTP/2 200\n\n${JSON.stringify(run)}`
    ),
    ghCommand(
      [
        "api",
        `repos/${REPOSITORY}/actions/runs/${runId}/jobs?per_page=100&page=1`,
        "--include",
        "--method",
        "GET"
      ],
      `HTTP/2 200\n\n${JSON.stringify({
        total_count: 1,
        jobs: [
          {
            name: "verify",
            ...run,
            steps:
              failed ?
                [
                  {
                    name: failed.step,
                    number: 4,
                    status: "completed",
                    conclusion: "failure"
                  }
                ]
              : []
          }
        ]
      })}`
    )
  ];
}

// Retry setup reads back what the first attempt wrote. Each write the fake CLI
// answered becomes the state a later read returns.
function stateWrittenBy(calls: readonly FakeCliCall[]): FakeCliCommand[] {
  const option = (args: readonly string[], name: string) =>
    args[args.indexOf(name) + 1] ?? "";
  const tags = (args: readonly string[]) => {
    const start = args.indexOf("--tags") + 1;
    const end = args.indexOf("--output", start);
    return args.slice(start, end < 0 ? undefined : end).map((tag) => {
      const [key = "", value = ""] = tag.split(",");
      return {
        Key: key.replace(/^Key=/, ""),
        Value: value.replace(/^Value=/, "")
      };
    });
  };
  // The account of the IAM objects the first attempt created.
  let account = "";
  const commands: FakeCliCommand[] = [];
  for (const { tool, args, matched } of calls) {
    if (!matched) continue;
    if (tool === "gh" && args[0] === "variable" && args[1] === "set") {
      const name = args[2] ?? "";
      commands.push(
        ghCommand(
          [
            "api",
            `/repos/${option(args, "--repo")}/environments/${option(args, "--env")}/variables/${name}`
          ],
          JSON.stringify({ name, value: option(args, "--body") })
        )
      );
    }
    if (tool === "aws" && args[0] === "iam" && args[1] === "create-role") {
      const roleName = option(args, "--role-name");
      const trust = option(args, "--assume-role-policy-document");
      // The trust policy names the account through its identity provider ARN.
      account =
        /arn:aws:iam::(\d{12}):oidc-provider\//.exec(trust)?.[1] ?? account;
      commands.push({
        tool: "aws",
        argsPrefix: ["iam", "get-role", "--role-name", roleName],
        stdout: JSON.stringify({
          Role: {
            RoleName: roleName,
            RoleId: "AROA1",
            Arn: `arn:aws:iam::${account}:role/${roleName}`,
            Path: "/",
            Description: option(args, "--description"),
            AssumeRolePolicyDocument: JSON.parse(trust) as unknown,
            Tags: tags(args)
          }
        })
      });
    }
    if (
      tool === "aws" &&
      args[0] === "iam" &&
      args[1] === "create-policy" &&
      args[2] === "--path"
    ) {
      const arn = `arn:aws:iam::${account}:policy${option(args, "--path")}${option(args, "--policy-name")}`;
      commands.push(
        {
          tool: "aws",
          argsPrefix: ["iam", "get-policy", "--policy-arn", arn],
          stdout: JSON.stringify({
            Policy: {
              PolicyName: option(args, "--policy-name"),
              Arn: arn,
              DefaultVersionId: "v1",
              Tags: tags(args)
            }
          })
        },
        {
          tool: "aws",
          argsPrefix: [
            "iam",
            "get-policy-version",
            "--policy-arn",
            arn,
            "--version-id",
            "v1"
          ],
          stdout: JSON.stringify({
            PolicyVersion: {
              VersionId: "v1",
              IsDefaultVersion: true,
              Document: JSON.parse(option(args, "--policy-document")) as unknown
            }
          })
        }
      );
    }
    if (tool === "aws" && args[0] === "iam" && args[1] === "put-role-policy") {
      const roleName = option(args, "--role-name");
      const policyName = option(args, "--policy-name");
      commands.push({
        tool: "aws",
        argsPrefix: [
          "iam",
          "get-role-policy",
          "--role-name",
          roleName,
          "--policy-name",
          policyName
        ],
        stdout: JSON.stringify({
          RoleName: roleName,
          PolicyName: policyName,
          PolicyDocument: JSON.parse(
            option(args, "--policy-document")
          ) as unknown
        })
      });
    }
    if (
      tool === "az" &&
      args.slice(0, 3).join(" ") === "role assignment create"
    ) {
      const name = option(args, "--name");
      const scope = option(args, "--scope");
      commands.push({
        tool: "az",
        args: [
          "role",
          "assignment",
          "list",
          "--scope",
          scope,
          "--query",
          `[?name=='${name}'].{id:id,principalId:principalId,roleDefinitionName:roleDefinitionName,scope:scope}`,
          "-o",
          "json"
        ],
        stdout: JSON.stringify([
          {
            id: `${scope}/providers/Microsoft.Authorization/roleAssignments/${name}`,
            principalId: option(args, "--assignee-object-id"),
            roleDefinitionName: option(args, "--role"),
            scope
          }
        ])
      });
    }
  }
  return commands;
}

// GitHub Packages and the registry are reached with `fetch`, not `gh`. The
// harness answers the registry token and upload-session calls; this answers the
// rest of the state-package bootstrap and fails any other GitHub request.
function installOfflineStatePackageRegistry(): () => void {
  const delegate = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url =
      typeof input === "string" ? input
      : input instanceof URL ? input.href
      : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    if (url === "https://api.github.com/users/fixture") {
      return Response.json({ type: "User" });
    }
    if (
      url.startsWith("https://api.github.com/users/fixture/packages/container/")
    ) {
      return Response.json({
        visibility: "private",
        repository: { full_name: REPOSITORY }
      });
    }
    if (url === "https://ghcr.io/v2/" && method === "GET") {
      return new Response(null, {
        status: 401,
        headers: {
          "WWW-Authenticate":
            'Bearer realm="https://ghcr.io/token",service="ghcr.io"'
        }
      });
    }
    if (url.startsWith("https://ghcr.io/v2/") && method === "HEAD") {
      return new Response(null, { status: 404 });
    }
    if (url.startsWith("https://ghcr.io/v2/") && method === "PUT") {
      const body = init?.body;
      const digest =
        new URL(url).searchParams.get("digest") ??
        `sha256:${createHash("sha256")
          .update(
            typeof body === "string" || body instanceof Uint8Array ? body : ""
          )
          .digest("hex")}`;
      return new Response(null, {
        status: 201,
        headers: { "Docker-Content-Digest": digest }
      });
    }
    if (
      url.startsWith("https://ghcr.io/token?") ||
      (url.startsWith("https://ghcr.io/v2/") &&
        (method === "POST" || method === "DELETE"))
    ) {
      return delegate(input, init);
    }
    if (
      url.startsWith("https://ghcr.io/") ||
      url.startsWith("https://api.github.com/")
    ) {
      throw new Error(`Unmodeled GitHub request: ${method} ${url}`);
    }
    return delegate(input, init);
  };
  return () => {
    globalThis.fetch = delegate;
  };
}

// The extension entry point configures this store; the harness imports the
// server directly, so a journey that writes Azure credentials configures it.
async function useCredentialProvenanceStore(directory: string): Promise<void> {
  const { configureCredentialProvenanceStore } =
    await import("../../src/credential-provenance.js");
  const { createFileCredentialProvenanceStore } =
    await import("../../src/credential-provenance-store.js");
  await configureCredentialProvenanceStore(
    createFileCredentialProvenanceStore({ directory, report: () => {} })
  );
}

function workflowDispatches(calls: readonly FakeCliCall[]): string[][] {
  return calls
    .filter(
      (call) =>
        call.matched &&
        call.tool === "gh" &&
        call.args[0] === "workflow" &&
        call.args[1] === "run"
    )
    .map((call) => call.args);
}

// Drives the journey both providers share once the first verification run
// failed: Retry setup dispatches exactly one new run, and Pause then Continue
// follow that run to a ready environment without dispatching another.
async function retryAfterFailedVerification(
  page: Page,
  canvas: CanvasHarness,
  {
    scenario,
    newRunStatus,
    operationId,
    failure
  }: {
    scenario: FakeCliScenario;
    newRunStatus: FakeCliCommand[];
    operationId: string;
    failure: { code: string; message: string };
  }
): Promise<void> {
  const record = () => canvas.operationRecord(operationId);
  // The first run fails, so setup offers Retry setup.
  const retrySetup = page.locator("#env-progress-command-retry-setup");
  await expect(retrySetup).toBeVisible({ timeout: 30_000 });
  expect((await record()).failure).toMatchObject(failure);
  expect(workflowDispatches(await canvas.cliCalls())).toEqual([
    expect.arrayContaining([`radius_operation=${operationId}`])
  ]);

  // The first attempt used its one-time answers: the environment now
  // exists and the next dispatch starts the new run.
  scenario.commands = [
    ...stateWrittenBy(await canvas.cliCalls()),
    ...scenario.commands.filter((command) => command.times === undefined)
  ];
  await canvas.setScenario(scenario);

  // Retry setup runs the deploy identity again and dispatches one new run
  // with its own marker.
  await retrySetup.click();
  await expect
    .poll(async () => workflowDispatches(await canvas.cliCalls()), {
      timeout: 30_000
    })
    .toHaveLength(2);
  expect(workflowDispatches(await canvas.cliCalls())[1]).toContain(
    `radius_operation=${operationId}:attempt-2`
  );
  await expect
    .poll(async () => (await record()).verification, { timeout: 15_000 })
    .toMatchObject({
      runId: String(RETRY_NEW_RUN_ID),
      operationMarker: `${operationId}:attempt-2`
    });

  // Pause while the new run is still in progress.
  await page.getByRole("button", { name: "Pause setup" }).click();
  const continueSetup = page.locator("#env-progress-command-continue-setup");
  await expect(continueSetup).toBeVisible({ timeout: 30_000 });
  expect((await record()).setupRetryAttempt).toBe(2);

  // The run passes while setup is paused. Continue follows that run and
  // does not dispatch another one.
  const passed = verifyRunCommands(RETRY_NEW_RUN_ID, {
    status: "completed",
    conclusion: "success"
  });
  newRunStatus.forEach((command, index) => {
    command.stdout = passed[index]?.stdout;
  });
  await canvas.setScenario(scenario);
  await continueSetup.click();
  await expect
    .poll(async () => (await record()).state, { timeout: 30_000 })
    .toBe("succeeded");
  await expect(page.locator("#env-progress-title")).toContainText(
    `Environment "${RETRY_ENVIRONMENT}" is ready.`
  );
  const finished = await record();
  expect(finished.setupRetryAttempt).toBe(2);
  expect(finished.verification).toMatchObject({
    runId: String(RETRY_NEW_RUN_ID),
    operationMarker: `${operationId}:attempt-2`
  });
  expect(workflowDispatches(await canvas.cliCalls())).toHaveLength(2);
  await expectNoWcagViolations(page);
}

test.describe("Radius Canvas in Chromium", () => {
  test.beforeEach(async ({ canvas }) => {
    await seed(canvas);
  });

  test("cliCalls keeps complete calls while another call is still being appended", async ({
    canvas
  }) => {
    const complete: FakeCliCall = {
      tool: "gh",
      args: ["api", "/repos/fixture/radius-app/actions/runs/41"],
      stdin: "",
      matched: true,
      commandIndex: 0,
      exitCode: 0
    };
    await fs.appendFile(
      canvas.cliLogPath,
      `${JSON.stringify(complete)}\n{"tool":"gh","args":["api",`
    );
    expect(await canvas.cliCalls()).toContainEqual(complete);
  });

  test("unknown deployment identity stays visible with disabled destructive controls @safety", async ({
    page,
    canvas
  }) => {
    const scenario = defaultFakeCliScenario();
    const artifacts = scenario.commands.find((command) =>
      command.args?.includes(
        `/repos/${REPOSITORY}/actions/runs/1/artifacts?per_page=100`
      )
    );
    if (!artifacts) throw new Error("Missing identity artifact fixture");
    artifacts.stdout = "HTTP/2 200\n\n" + JSON.stringify({ artifacts: [] });
    for (const file of [
      "verify-azure.yml",
      "verify-aws.yml",
      "run-rad-commands.yml",
      "delete-application.yml"
    ]) {
      scenario.commands.push({
        tool: "gh",
        args: [
          "api",
          `/repos/radius-project/ai-extensions/contents/.github/extension/${file}?ref=main`,
          "--jq",
          ".content"
        ],
        exitCode: 1,
        stderr: "gh: Not Found (HTTP 404)"
      });
    }
    await canvas.setScenario(scenario);
    await gotoCanvas(page, canvas, "deploying");
    await expect(page.locator("#deploy-table-body")).toContainText(
      "Application identity unavailable"
    );
    const deletion = page.getByRole("button", { name: "Delete Deployment" });
    await expect(deletion).toBeDisabled();
    await expect(page.getByRole("link", { name: "Monitor Graph" })).toHaveCount(
      0
    );
    const run = page.getByRole("link", { name: "View Run" });
    await expect(run).toHaveAttribute(
      "href",
      `https://github.com/${REPOSITORY}/actions/runs/1`
    );
    await run.focus();
    await page.keyboard.press("Tab");
    await expect(deletion).not.toBeFocused();
    const accessibility = await new AxeBuilder({ page })
      .include("#deploy-table-body")
      .analyze();
    expect(accessibility.violations).toEqual([]);
    expect((await canvas.cliCalls()).some(isApplicationDeleteDispatch)).toBe(
      false
    );
  });

  test("shows a running deploy that hasn't reported its application as in progress @safety", async ({
    page,
    canvas
  }) => {
    const scenario = defaultFakeCliScenario();
    const run = scenario.commands.find(
      (command) =>
        command.args?.[1] === `/repos/${REPOSITORY}/actions/runs/1` &&
        command.args.includes("--jq")
    );
    const artifacts = scenario.commands.find((command) =>
      command.args?.includes(
        `/repos/${REPOSITORY}/actions/runs/1/artifacts?per_page=100`
      )
    );
    if (!run || !artifacts) throw new Error("Missing run fixtures");
    run.stdout = `.github/workflows/run-rad-commands.yml\tin_progress\t\t1\t${"a".repeat(40)}\tRadius - Deploy fixture-environment [radius:v1 app=radius-app] dep-fixture\t1\t${REPOSITORY}\tworkflow_dispatch`;
    artifacts.stdout = "HTTP/2 200\n\n" + JSON.stringify({ artifacts: [] });
    await canvas.setScenario(scenario);
    await gotoCanvas(page, canvas, "deploying");
    const table = page.locator("#deploy-table-body");
    await expect(table).toContainText(
      "The workflow run is in progress and hasn't reported its application yet."
    );
    await expect(table.locator("td.rad-table__env")).toHaveText("radius-app");
    await expect(table).not.toContainText("Application identity unavailable");
    await expect(table).not.toContainText("missing or expired");
    await expect(
      page.getByRole("button", { name: "Delete Deployment" })
    ).toBeDisabled();
    await expect(page.getByRole("link", { name: "Monitor Graph" })).toHaveCount(
      0
    );
    await expectNoWcagViolations(page);
  });

  test("keeps an active deployment and a healthy environment visible despite an older missing run @safety", async ({
    page,
    canvas
  }) => {
    const scenario = defaultFakeCliScenario();
    const environment = "fixture-environment";
    const healthy = "healthy-environment";
    const findCommand = (endpoint: string, jq?: string) => {
      const command = scenario.commands.find(
        (candidate) =>
          candidate.args?.includes(endpoint) &&
          (jq === undefined || candidate.args.at(-1) === jq)
      );
      if (!command?.args) throw new Error(`Missing CLI fixture: ${endpoint}`);
      return command;
    };
    const environments = findCommand(
      `/repos/${REPOSITORY}/environments?per_page=100`,
      ".environments[].name"
    );
    environments.stdout = `${environment}\n${healthy}\n`;
    const deployments = findCommand(
      `/repos/${REPOSITORY}/deployments?per_page=100&environment=${environment}`
    );
    deployments.stdout = "dep-1\ndep-old\n";
    const run = findCommand(
      `/repos/${REPOSITORY}/actions/runs/1`,
      '(.path // "") + "\\t" + (.status // "") + "\\t" + (.conclusion // "") + "\\t" + ((.run_attempt // 0) | tostring) + "\\t" + (.head_sha // "") + "\\t" + (.display_title // "") + "\\t" + ((.id // 0) | tostring) + "\\t" + (.repository.full_name // "") + "\\t" + (.event // "")'
    );
    run.stdout = `.github/workflows/run-rad-commands.yml\twaiting\t\t1\t${"a".repeat(40)}\t\t1\t${REPOSITORY}\tworkflow_dispatch`;
    const status = findCommand(
      `/repos/${REPOSITORY}/deployments/dep-1/statuses?per_page=1`,
      '(.[0].state // "") + "\\t" + (.[0].log_url // .[0].target_url // "") + "\\t" + (.[0].description // "")'
    );
    status.stdout = `in_progress\thttps://github.com/${REPOSITORY}/actions/runs/1\t`;
    const variables = findCommand(
      `/repos/${REPOSITORY}/environments/${environment}/variables?per_page=100`,
      ".variables[].name"
    );
    for (const [command, from, to, stdout] of [
      [variables, environment, healthy, "AZURE_SUBSCRIPTION_ID"],
      [deployments, environment, healthy, "dep-healthy"],
      [
        status,
        "dep-1",
        "dep-healthy",
        `success\thttps://github.com/${REPOSITORY}/actions/runs/2\t`
      ],
      [
        status,
        "dep-1",
        "dep-old",
        `failure\thttps://github.com/${REPOSITORY}/actions/runs/3\t`
      ],
      [
        run,
        "/runs/1",
        "/runs/2",
        `.github/workflows/run-rad-commands.yml\tcompleted\tsuccess\t1\t${"a".repeat(40)}\t\t2\t${REPOSITORY}\tworkflow_dispatch`
      ]
    ] as const) {
      if (!command.args) throw new Error("Missing CLI fixture arguments");
      scenario.commands.push({
        ...command,
        args: command.args.map((arg) => arg.replace(from, to)),
        stdout
      });
    }
    if (!run.args) throw new Error("Missing workflow fixture arguments");
    scenario.commands.push(
      {
        tool: "gh",
        args: run.args.map((arg) => arg.replace("/runs/1", "/runs/3")),
        exitCode: 1,
        stderr: "gh: Not Found (HTTP 404)"
      },
      {
        tool: "gh",
        args: [
          "api",
          `/repos/${REPOSITORY}/actions/runs/2/artifacts?per_page=100`,
          "--include",
          "--method",
          "GET"
        ],
        stdout:
          "HTTP/2 200\n\n" +
          JSON.stringify({
            artifacts: [
              {
                id: 2,
                name: "radius-deploy-status-healthy",
                workflow_run: { id: 2 }
              }
            ]
          })
      },
      {
        tool: "gh",
        argsPrefix: [
          "run",
          "download",
          "2",
          "--name",
          "radius-deploy-status-healthy",
          "--dir"
        ],
        argsSuffix: ["--repo", REPOSITORY],
        writeFilesDirectoryArg: "--dir",
        writeFiles: [
          {
            path: "deploy-progress.json",
            content: JSON.stringify({
              schemaVersion: 1,
              application: "healthy-app",
              environment: healthy,
              runId: 2,
              sequence: 1,
              resources: []
            })
          }
        ]
      }
    );
    await canvas.setScenario(scenario);
    const listing = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/list-deployments"
    );
    await gotoCanvas(page, canvas, "deploying");
    expect(await (await listing).json()).toMatchObject({
      deployments: [
        { environment, app: "radius-app", status: "pending" },
        { environment: healthy, app: "healthy-app", status: "success" }
      ]
    });
    const table = page.locator("#deploy-table-body");
    const active = table.locator("tr").filter({ hasText: environment });
    const successful = table.locator("tr").filter({ hasText: healthy });
    await expect(active).toContainText("radius-app");
    await expect(successful).toContainText("healthy-app");
    await expect(
      active.getByRole("button", { name: "Delete Deployment" })
    ).toBeDisabled();
    await expect(
      active.getByRole("button", { name: "Mark cleanup complete", exact: true })
    ).toHaveCount(0);
    const runLink = active.getByRole("link", { name: "View Run" });
    await runLink.focus();
    await expect(runLink).toBeFocused();
    expect(
      (await new AxeBuilder({ page }).include("#deploy-table-body").analyze())
        .violations
    ).toEqual([]);
    expect(
      (await canvas.cliCalls()).some(
        (call) =>
          call.args.includes("POST") &&
          call.args.some((arg) => arg.includes("/statuses"))
      )
    ).toBe(false);
  });

  test("keeps the running app deletable after a deploy that failed before changing anything @safety", async ({
    page,
    canvas
  }) => {
    const scenario = defaultFakeCliScenario();
    const findCommand = (endpoint: string, jq?: string) => {
      const command = scenario.commands.find(
        (candidate) =>
          candidate.args?.includes(endpoint) &&
          (jq === undefined || candidate.args.at(-1) === jq)
      );
      if (!command?.args) throw new Error(`Missing CLI fixture: ${endpoint}`);
      return command;
    };
    findCommand(
      `/repos/${REPOSITORY}/deployments?per_page=100&environment=fixture-environment`
    ).stdout = "dep-stopped\ndep-1\n";
    const status = findCommand(
      `/repos/${REPOSITORY}/deployments/dep-1/statuses?per_page=1`,
      '(.[0].state // "") + "\\t" + (.[0].log_url // .[0].target_url // "") + "\\t" + (.[0].description // "")'
    );
    const run = findCommand(
      `/repos/${REPOSITORY}/actions/runs/1`,
      '(.path // "") + "\\t" + (.status // "") + "\\t" + (.conclusion // "") + "\\t" + ((.run_attempt // 0) | tostring) + "\\t" + (.head_sha // "") + "\\t" + (.display_title // "") + "\\t" + ((.id // 0) | tostring) + "\\t" + (.repository.full_name // "") + "\\t" + (.event // "")'
    );
    const failedRun = `https://github.com/${REPOSITORY}/actions/runs/5`;
    scenario.commands.push(
      {
        ...status,
        args: status.args?.map((arg) => arg.replace("dep-1", "dep-stopped")),
        stdout: `failure\t${failedRun}\t`
      },
      {
        ...run,
        args: run.args?.map((arg) => arg.replace("/runs/1", "/runs/5")),
        stdout: `.github/workflows/run-rad-commands.yml\tcompleted\tfailure\t1\t${"a".repeat(40)}\t\t5\t${REPOSITORY}\tworkflow_dispatch`
      },
      workflowJobsCommand(5, "skipped")
    );
    await canvas.setScenario(scenario);
    await gotoCanvas(page, canvas, "deploying");
    const row = page
      .locator("#deploy-table-body tr")
      .filter({ hasText: "fixture-environment" });
    await expect(row).toContainText("radius-app");
    await expect(row).toContainText(
      "SuccessThe last deploy failed before it changed anything."
    );
    const note = row.getByRole("link", { name: "View failed run" });
    await expect(note).toHaveAttribute("href", failedRun);
    await expect(row.getByRole("link", { name: "View Run" })).toHaveAttribute(
      "href",
      `https://github.com/${REPOSITORY}/actions/runs/1`
    );
    const deletion = row.getByRole("button", { name: "Delete Deployment" });
    await expect(deletion).toBeEnabled();
    await note.focus();
    await expect(note).toBeFocused();
    expect(
      (await new AxeBuilder({ page }).include("#deploy-table-body").analyze())
        .violations
    ).toEqual([]);
    expect((await canvas.cliCalls()).some(isApplicationDeleteDispatch)).toBe(
      false
    );
  });

  for (const surface of ["deploying", "deployed"] as const) {
    test(`cleanup details announce loading and preserve the ${surface} target on failure @safety`, async ({
      page,
      canvas
    }) => {
      const selection = {
        runId: 42,
        runAttempt: 1,
        deploymentId: "7",
        runUrl: `https://github.com/${REPOSITORY}/actions/runs/42`
      };
      await page.route("**/api/list-deployments**", (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            deployments: [
              {
                app: "radius-app",
                environment: "fixture-environment",
                status: "failed",
                identity: { state: "known", application: "radius-app" },
                deploymentId: "7",
                runUrl: selection.runUrl,
                cleanupSelection: selection
              }
            ]
          })
        })
      );
      const held = createDeferred<void>();
      let requests = 0;
      await page.route("**/api/deployment-cleanup-details", async (route) => {
        requests++;
        await held.promise;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            error: "GitHub history is unavailable. Tracking was not changed."
          })
        });
      });
      await gotoCanvas(
        page,
        canvas,
        `${surface}&application=radius-app&environment=fixture-environment`
      );
      const cleanup = page.getByRole("button", {
        name: "Load cleanup details",
        exact: true
      });
      const status = page.locator(
        surface === "deploying" ?
          "#deploy-inline-status"
        : "#deployed-inline-status"
      );
      await cleanup.focus();
      await page.keyboard.press("Enter");
      const accessibility = () =>
        new AxeBuilder({ page })
          .include(
            surface === "deploying" ?
              "#deploy-inline-status"
            : "#deployed-inline-status"
          )
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
          .analyze();
      try {
        await expect(cleanup).toBeDisabled();
        await expect(cleanup).toHaveAttribute("aria-busy", "true");
        await expect(status).toHaveAttribute("role", "status");
        await expect(status).toContainText("Loading cleanup details");
        expect((await accessibility()).violations).toEqual([]);
      } finally {
        held.resolve();
      }
      await expect(status).toContainText("GitHub history is unavailable");
      await expect(cleanup).toBeEnabled();
      await expect(page.locator("#deploy-abandon-modal")).toBeHidden();
      await cleanup.focus();
      await expect(cleanup).toBeFocused();
      expect((await accessibility()).violations).toEqual([]);
      expect(requests).toBe(1);
    });
  }

  test("attests exact-run external cleanup by keyboard and exposes older history @safety", async ({
    page,
    canvas
  }) => {
    let marked = false;
    let request: unknown;
    const confirmation = `${REPOSITORY}/run-42@1/fixture-environment`;
    const selection = {
      runId: 42,
      runAttempt: 1,
      deploymentId: "7",
      runUrl: `https://github.com/${REPOSITORY}/actions/runs/42`
    };
    await page.route("**/api/deployment-cleanup-details", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          prepared: true,
          selection,
          deployment: {
            app: "",
            environment: "fixture-environment",
            status: "failed",
            deploymentId: "7",
            runUrl: `https://github.com/${REPOSITORY}/actions/runs/42`,
            recovery: {
              runId: 42,
              runAttempt: 1,
              revision: "a".repeat(64),
              confirmation,
              canMarkCleanupComplete: true
            }
          }
        })
      })
    );
    await page.route("**/api/list-deployments**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          deployments: [
            marked ?
              {
                app: "older-app",
                environment: "fixture-environment",
                status: "success",
                identity: { state: "known", application: "older-app" }
              }
            : {
                app: "",
                environment: "fixture-environment",
                status: "failed",
                deploymentId: "7",
                runUrl: `https://github.com/${REPOSITORY}/actions/runs/42`,
                identity: { state: "unavailable", reason: "Artifact expired" },
                cleanupSelection: selection
              }
          ]
        })
      });
    });
    await page.route("**/api/abandon-deployment", async (route) => {
      request = route.request().postDataJSON();
      expect(route.request().headers()["x-radius-mutation-nonce"]).toBeTruthy();
      marked = true;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ outcome: "abandoned" })
      });
    });
    await gotoCanvas(page, canvas, "deploying");
    const cleanup = page.getByRole("button", {
      name: "Load cleanup details",
      exact: true
    });
    await cleanup.focus();
    await page.keyboard.press("Enter");
    const modal = page.locator("#deploy-abandon-modal");
    await expect(modal).toBeVisible();
    await expect(modal).toContainText("Canvas will not contact the cloud");
    await modal
      .getByRole("button", { name: "I completed cleanup outside Canvas" })
      .focus();
    await page.keyboard.press("Enter");
    await modal
      .getByRole("button", {
        name: "I understand Canvas did not verify or perform cleanup"
      })
      .focus();
    await page.keyboard.press("Enter");
    const token = modal.locator("input");
    await token.fill("wrong");
    await expect(
      modal.getByRole("button", {
        name: "Mark cleanup complete",
        exact: true
      })
    ).toBeDisabled();
    expect(
      (
        await new AxeBuilder({ page })
          .include("#deploy-abandon-modal")
          .analyze()
      ).violations
    ).toEqual([]);
    await token.fill(confirmation);
    await modal
      .getByRole("button", { name: "Mark cleanup complete", exact: true })
      .focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#deploy-table-body")).toContainText("older-app");
    expect(request).toMatchObject({
      runId: 42,
      runAttempt: 1,
      revision: "a".repeat(64),
      confirmation
    });
    expect((await canvas.cliCalls()).some(isApplicationDeleteDispatch)).toBe(
      false
    );
  });

  for (const { surface, known, partial, longHistory } of [
    { surface: "deploying", known: false, partial: false, longHistory: false },
    { surface: "deploying", known: false, partial: true, longHistory: false },
    { surface: "deployed", known: true, partial: false, longHistory: false },
    { surface: "deploying", known: false, partial: false, longHistory: true }
  ]) {
    test(`real grouped cleanup preserves history on ${surface}; partial: ${partial}; long history: ${longHistory} @safety`, async ({
      page,
      canvas
    }) => {
      const scenario = cleanupHistoryScenario(known);
      if (longHistory) {
        const history = scenario.commands.find((command) =>
          command.args?.includes(
            `/repos/${REPOSITORY}/deployments?per_page=100&environment=fixture-environment`
          )
        );
        if (!history) throw new Error("Missing history fixture");
        const tail = Array.from({ length: 97 }, (_, i) => `older-${i}`);
        history.stdout = ["8", "7", "6", ...tail].join("\n");
        for (const id of tail)
          scenario.commands.push({
            tool: "gh",
            args: [
              "api",
              `/repos/${REPOSITORY}/deployments/${id}/statuses?per_page=1`,
              "--jq",
              '(.[0].state // "") + "\\t" + (.[0].log_url // .[0].target_url // "") + "\\t" + (.[0].description // "")'
            ],
            stdout:
              "inactive\t\tTracking abandoned in Radius Canvas; cloud resources were not deleted."
          });
      }
      await canvas.setScenario(scenario);
      const listing = page.waitForResponse((response) =>
        response.url().includes("/api/list-deployments?")
      );
      await gotoCanvas(
        page,
        canvas,
        known ?
          `${surface}&application=radius-app&environment=fixture-environment`
        : surface
      );
      const listed = (await (await listing).json()).deployments[0];
      expect(listed.recovery).toBeUndefined();
      expect(listed.cleanupSelection).toMatchObject({
        runId: 42,
        runAttempt: 1
      });
      const cleanup =
        known ?
          page.locator("#deployed-stop-tracking-btn")
        : page.getByRole("button", {
            name: "Load cleanup details",
            exact: true
          });
      await expect(cleanup).toBeEnabled();
      const preparation = page.waitForResponse((response) =>
        response.url().endsWith("/api/deployment-cleanup-details")
      );
      await cleanup.focus();
      await page.keyboard.press("Enter");
      const current: DeploymentRow = (await (await preparation).json())
        .deployment;
      expect(current.recovery).toMatchObject({
        runId: 42,
        runAttempt: 1,
        canMarkCleanupComplete: true,
        confirmation:
          known ?
            "radius-app/fixture-environment"
          : `${REPOSITORY}/run-42@1/fixture-environment`
      });
      if (!current.recovery) throw new Error("Missing real recovery evidence");
      const marker = `Radius cleanup v1 run:42 attempt:1 rev:${current.recovery.revision}`;
      await canvas.setScenario(armCleanupHistory(scenario, marker, partial));
      const modal = page.locator("#deploy-abandon-modal");
      await expect(modal).toBeVisible();
      if (known) {
        await page.keyboard.press("Escape");
        await expect(modal).toBeHidden();
        await expect(cleanup).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(modal).toBeVisible();
      }
      await modal
        .getByRole("button", { name: "I completed cleanup outside Canvas" })
        .focus();
      await page.keyboard.press("Enter");
      await modal
        .getByRole("button", {
          name: "I understand Canvas did not verify or perform cleanup"
        })
        .focus();
      await page.keyboard.press("Enter");
      await modal.locator("input").fill(current.recovery.confirmation);
      const confirm = modal.getByRole("button", {
        name: "Mark cleanup complete",
        exact: true
      });
      await expect(confirm).toBeEnabled();
      const response = page.waitForResponse(
        (result) =>
          result.url().endsWith("/api/abandon-deployment") &&
          result.request().method() === "POST"
      );
      const refreshed = page.waitForResponse((result) =>
        result.url().includes("/api/list-deployments?")
      );
      const graph =
        known ?
          page.waitForResponse((result) =>
            result.url().includes("/api/deployed-graph?")
          )
        : null;
      await confirm.focus();
      await page.keyboard.press("Enter");
      if (partial) await expect(cleanup).toBeFocused();
      expect((await response).status()).toBe(partial ? 502 : 200);
      const rows: DeploymentRow[] = (await (await refreshed).json())
        .deployments;
      expect(rows).toMatchObject([
        {
          deploymentId: partial ? "8" : "6",
          runUrl: `https://github.com/${REPOSITORY}/actions/runs/${partial ? 42 : 41}`
        }
      ]);
      if (known && graph) {
        const result = await graph;
        expect(result.ok()).toBe(true);
        expect(new URL(result.url()).searchParams.get("application")).toBe(
          "radius-app"
        );
        expect(new URL(result.url()).searchParams.get("environment")).toBe(
          "fixture-environment"
        );
        const payload = await result.json();
        expect(payload).not.toHaveProperty("error");
        expect(payload.mode).toBe("terminal");
        await expect(page.locator("#deployed-delete-btn")).toHaveText(
          "Delete Deployment"
        );
        await expect(page.locator("#deployed-delete-btn")).toBeEnabled();
        await expect(page.locator("#deployed-app-select")).toHaveValue(
          "radius-app"
        );
        await expect(cleanup).toBeHidden();
      } else {
        await expect(page.locator("#deploy-table-body")).toContainText(
          partial ? "Application identity unavailable" : "radius-app"
        );
        if (partial) {
          await expect(
            page.getByText(/Could not verify all cleanup markers on GitHub/)
          ).toBeVisible();
          await expect(cleanup).toBeEnabled();
          await page.reload();
          await expect(page.locator("#deploy-table-body")).toContainText(
            "Application identity unavailable"
          );
          const reread = await page.request.get(
            `${canvas.baseUrl}/api/list-deployments?repo=${encodeURIComponent(REPOSITORY)}`
          );
          const retained = (await reread.json()).deployments[0];
          expect(retained.cleanupSelection.runId).toBe(42);
          expect(retained).not.toHaveProperty("recovery");
        }
      }
      await expectNoWcagViolations(page);
      const calls = await canvas.cliCalls();
      const writes = calls.filter(
        (call) =>
          call.args.includes("POST") &&
          call.args.some((arg) => /\/deployments\/\d+\/statuses$/.test(arg))
      );
      expect(writes).toHaveLength(2);
      for (const [index, call] of writes.entries()) {
        expect(call.args).toContain(
          `/repos/${REPOSITORY}/deployments/${index === 0 ? 8 : 7}/statuses`
        );
        expect(call.args).toContain(`description=${marker}`);
        expect(call.args).toContain("state=inactive");
        expect(call.args).toContain("auto_inactive=false");
        expect(call.exitCode).toBe(partial && index === 1 ? 1 : 0);
      }
      expect(calls.filter((call) => !call.matched)).toEqual([]);
      expect(calls.some(isApplicationDeleteDispatch)).toBe(false);
    });
  }

  for (const launch of [
    "explicit",
    "tool",
    "tool-root",
    "tool-managed",
    "deploying",
    "planned",
    "managed"
  ] as const) {
    // Background workflow sync can outlive the panel. Separate workers keep it
    // from inheriting the next case's process-wide fake CLI and command log.
    const isolatedDeploy = test.extend<
      Record<never, never>,
      { deploymentFixture: typeof launch }
    >({
      deploymentFixture: [launch, { scope: "worker", option: true }]
    });
    const title = `production ${launch} deploy masks credentials and accepted deletion cannot resurrect it @safety`;
    isolatedDeploy(title, async ({ page, canvas }, testInfo) => {
      const environment = "fixture-environment";
      const isTool =
        launch === "tool" ||
        launch === "tool-root" ||
        launch === "tool-managed";
      const isManaged = launch === "managed" || launch === "tool-managed";
      const appFile =
        launch === "explicit" || launch === "tool" ? "models/custom.bicep"
        : isManaged ? ".radius/app.bicep"
        : "app.bicep";
      await fs.mkdir(path.join(canvas.workspacePath, "models"), {
        recursive: true
      });
      await fs.writeFile(
        path.join(canvas.workspacePath, appFile),
        "resource app 'Radius.Core/applications@2025-08-01-preview' = {\n  name: 'radius-app'\n}\n"
      );
      await fs.writeFile(
        path.join(
          canvas.workspacePath,
          ...(isManaged ? ["app.bicep"] : [".radius", "app.bicep"])
        ),
        "resource app 'Radius.Core/applications@2025-08-01-preview' = {\n  name: 'different-default'\n}\n"
      );
      if (launch !== "explicit" && launch !== "tool" && !isManaged)
        await fs.rm(path.join(canvas.workspacePath, ".radius", "app.bicep"));
      const opaque = "OpaqueBindingWitness92741";
      const named = "UnregisteredNamedWitness63281";
      const runId = 102;
      const runUrl = `https://github.com/${REPOSITORY}/actions/runs/${runId}`;
      const rawLog = `Deploy\tRun rad commands\t2026-01-01T00:00:00Z Error: binding-regression-witness opaque-witness=${opaque} client_secret=${named}\n`;
      const command = (args: string[], stdout: string): FakeCliCommand => ({
        tool: "gh",
        args,
        stdout
      });
      // The pushed head the signed-commit sync writer commits on top of.
      const pushedHead = "2".repeat(40);
      const json = (endpoint: string, value: unknown): FakeCliCommand =>
        command(
          ["api", endpoint, "-H", "X-GitHub-Api-Version: 2022-11-28"],
          JSON.stringify(value)
        );
      const read = (endpoint: string, value: unknown): FakeCliCommand =>
        command(["api", endpoint], JSON.stringify(value));
      const included = (endpoint: string, value: unknown): FakeCliCommand =>
        command(
          ["api", endpoint, "--include", "--method", "GET"],
          `HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(value)}`
        );
      const dispatchPrefix = ["workflow", "run", "run-rad-commands.yml"];
      const isDeployDispatch = (args?: readonly string[]) =>
        args?.slice(0, dispatchPrefix.length).join(" ") ===
        dispatchPrefix.join(" ");
      const repositoryArtifactArgs = [
        "api",
        `/repos/${REPOSITORY}/actions/artifacts?per_page=${ARTIFACT_PAGE_SIZE}&page=1`,
        "--include",
        "--method",
        "GET"
      ];
      const additions: FakeCliCommand[] = [
        read(
          `/repos/${REPOSITORY}/deployments?environment=${environment}&per_page=1`,
          []
        ),
        ...[".radius/app.bicep", "app.bicep"].map((file): FakeCliCommand => ({
          tool: "gh",
          args: [
            "api",
            `/repos/${REPOSITORY}/contents/${file}?ref=${WORKTREE_BRANCH}`,
            "--jq",
            ".content"
          ],
          exitCode: 1,
          stderr: "gh: Not Found (HTTP 404)"
        })),
        command(
          [
            "api",
            "/repos/radius-project/resource-types-contrib/contents/recipe-packs/azure-aks/azure-aks.bicep?ref=main"
          ],
          JSON.stringify({
            content: Buffer.from("param environment string\n").toString(
              "base64"
            ),
            encoding: "base64",
            size: Buffer.byteLength("param environment string\n")
          })
        ),
        command(
          [
            "api",
            `/repos/${REPOSITORY}/environments/${environment}/variables?per_page=100`,
            "--jq",
            ".variables[].name"
          ],
          "AZURE_CLIENT_ID\n"
        ),
        command(
          [
            "api",
            `/repos/${REPOSITORY}/deployments?per_page=100&environment=${environment}`,
            "--jq",
            ".[].id"
          ],
          ""
        ),
        {
          tool: "gh",
          args: repositoryArtifactArgs,
          exitCode: 1,
          stdout:
            'HTTP/2.0 403 Forbidden\r\nContent-Type: application/json\r\n\r\n{"message":"Resource not accessible by integration"}'
        },
        {
          tool: "gh",
          args: [
            "api",
            `/repos/${REPOSITORY}/contents/app.bicep?ref=${WORKTREE_BRANCH}`
          ],
          exitCode: launch === "explicit" || launch === "tool" ? 1 : 0,
          stderr:
            launch === "explicit" || launch === "tool" ?
              "gh: Not Found (HTTP 404)"
            : "",
          stdout:
            launch === "explicit" || launch === "tool" ?
              ""
            : JSON.stringify({
                content: (
                  await fs.readFile(path.join(canvas.workspacePath, appFile))
                ).toString("base64"),
                encoding: "base64",
                size: (await fs.stat(path.join(canvas.workspacePath, appFile)))
                  .size
              })
        },
        command(["api", "user", "--jq", ".login"], "acting-user\n"),
        command(
          [
            "api",
            `/repos/${REPOSITORY}/git/ref/heads/${encodeURIComponent(WORKTREE_BRANCH)}`,
            "--jq",
            ".object.sha"
          ],
          `${pushedHead}\n`
        ),
        json(
          `/repos/${REPOSITORY}/environments/${environment}/variables/AZURE_CLIENT_ID`,
          { value: "fixture-client" }
        ),
        json(`/repos/${REPOSITORY}/environments/${environment}`, {
          name: environment
        }),
        json(`/repos/${REPOSITORY}`, {
          full_name: REPOSITORY,
          id: 123,
          owner: { id: 456 }
        }),
        json(`/repos/${REPOSITORY}/actions/oidc/customization/sub`, {
          use_default: true,
          use_immutable_subject: false
        }),
        {
          tool: "az",
          args: [
            "ad",
            "app",
            "federated-credential",
            "list",
            "--id",
            "fixture-client",
            "--query",
            "[].subject",
            "-o",
            "json"
          ],
          stdout: JSON.stringify([
            `repo:${REPOSITORY}:environment:${environment}`,
            `repo:fixture@456/radius-app@123:environment:${environment}`
          ])
        },
        command(
          ["api", `/repos/${REPOSITORY}`, "--jq", ".default_branch"],
          "main\n"
        ),
        command(
          [
            "run",
            "list",
            "--workflow=run-rad-commands.yml",
            "--limit",
            "20",
            "--json",
            "databaseId,createdAt",
            "--repo",
            REPOSITORY
          ],
          JSON.stringify([
            { databaseId: 101, createdAt: "2020-01-01T00:00:00Z" }
          ])
        ),
        command(
          [
            "run",
            "list",
            "--workflow=run-rad-commands.yml",
            "--limit",
            "100",
            "--json",
            "databaseId,status,createdAt,displayTitle",
            "--repo",
            REPOSITORY
          ],
          JSON.stringify([
            {
              databaseId: 101,
              status: "completed",
              createdAt: new Date().toISOString()
            },
            {
              databaseId: runId,
              status: "completed",
              createdAt: new Date().toISOString()
            }
          ])
        ),
        {
          tool: "gh",
          argsPrefix: dispatchPrefix,
          env: { GH_TOKEN: "absent", GITHUB_TOKEN: "absent" },
          stdout: ""
        },
        included(`repos/${REPOSITORY}/actions/runs/${runId}`, {
          status: "completed",
          conclusion: "failure"
        }),
        included(
          `repos/${REPOSITORY}/actions/runs/${runId}/jobs?per_page=100&page=1`,
          {
            total_count: 1,
            jobs: [
              {
                name: "Deploy",
                steps: [
                  {
                    name: "Login to Azure",
                    status: "completed",
                    conclusion: "success"
                  },
                  {
                    name: "Run rad commands",
                    status: "completed",
                    conclusion: "failure"
                  }
                ]
              }
            ]
          }
        ),
        {
          tool: "gh",
          args: [
            "api",
            `/repos/${REPOSITORY}/actions/runs/${runId}/artifacts?per_page=${ARTIFACT_PAGE_SIZE}`,
            "--include",
            "--method",
            "GET"
          ],
          exitCode: 1,
          stdout:
            'HTTP/2.0 403 Forbidden\r\nContent-Type: application/json\r\n\r\n{"message":"Resource not accessible by integration"}'
        },
        command(
          ["run", "view", String(runId), "--log", "--repo", REPOSITORY],
          rawLog
        )
      ];
      for (const [file, ref] of [
        ["verify-azure.yml", RADIUS_REF],
        ["verify-aws.yml", RADIUS_REF],
        ["run-rad-commands.yml", RADIUS_REF],
        ["run-rad-commands-azure.yml", RADIUS_REF],
        ["delete-application.yml", DELETE_RADIUS_REF],
        ["delete-azure.yml", DELETE_RADIUS_REF],
        ["delete-environment.yml", DELETE_RADIUS_REF],
        ["delete-environment-azure.yml", DELETE_RADIUS_REF]
      ]) {
        const content = await fs.readFile(
          path.join(REPOSITORY_ROOT, ".github", "extension", file)
        );
        additions.push(
          command(
            [
              "api",
              `/repos/radius-project/ai-extensions/contents/.github/extension/${file}?ref=${ref}`
            ],
            JSON.stringify({
              content: content.toString("base64"),
              encoding: "base64",
              size: content.length
            })
          )
        );
      }
      const scenario = defaultFakeCliScenario();
      scenario.commands = scenario.commands.filter(
        (entry) =>
          entry.tool !== "gh" ||
          !isDeployDispatch(entry.args || entry.argsPrefix)
      );
      scenario.commands.unshift(...additions);
      canvas.setGitHubToken(opaque);
      await canvas.setScenario(scenario);
      const workflows = {
        ...(await generateDeployWorkflow(environment, ".radius/app.bicep")),
        ...(await generateDeleteWorkflow(environment)),
        "radius-verify-credentials.yml": await generateVerifyWorkflow(
          environment,
          "azure"
        )
      };
      for (const [file, content] of Object.entries(workflows)) {
        const bytes = Buffer.from(content);
        const sha = createHash("sha1")
          .update(`blob ${bytes.length}\0`)
          .update(bytes)
          .digest("hex");
        const endpoint = `/repos/${REPOSITORY}/contents/.github/workflows/${file}`;
        // The signed-commit sync writer reads the blob at the pushed head.
        scenario.commands.unshift(
          command(["api", `${endpoint}?ref=${pushedHead}`, "--jq", ".sha"], sha)
        );
        for (const branch of ["main", WORKTREE_BRANCH]) {
          scenario.commands.unshift(
            command(
              ["api", `${endpoint}?ref=${branch}`],
              JSON.stringify({
                sha,
                content: bytes.toString("base64"),
                encoding: "base64",
                size: bytes.length
              })
            )
          );
          // The publication guard reads the file by its branch ref.
          for (const ref of new Set([branch, encodeURIComponent(branch)])) {
            scenario.commands.unshift(
              command(["api", `${endpoint}?ref=${ref}`, "--jq", ".sha"], sha)
            );
          }
        }
      }
      await canvas.setScenario(scenario);
      const deliveries: DeployRepairHandoffInput[] = [];
      canvas.setDeployRepairHandoff(async (input) => {
        deliveries.push(input);
      });
      // Only Planned has a cached graph. Other Canvas launches recover the
      // admitted model; tools deliberately supply no graph recovery callback.
      await canvas.seedState({
        ...baseCanvasState(canvas.workspacePath),
        appFile,
        plannedResources:
          launch === "planned" ?
            [{ id: "web", name: "web", type: "Radius.Compute/containers" }]
          : []
      });
      expect(
        scenario.commands.find(
          (value) =>
            value.args?.join(" ") ===
            `run view ${runId} --log --repo ${REPOSITORY}`
        )?.stdout
      ).toBe(rawLog);
      const nonce = canvas.entry.state.browserMutationNonce;
      if (typeof nonce !== "string" || !nonce)
        throw new Error("Missing mutation nonce.");
      let toolObservationId: string | undefined;
      const admitted = await (async () => {
        if (isTool) {
          const started = await canvas.deploymentTools.start({
            environment,
            ...(launch === "tool" ? { appFile } : {})
          });
          const status = JSON.parse(await canvas.deploymentTools.status());
          expect(status.status).toBe("in_progress");
          expect(status.observationId).toEqual(expect.any(String));
          toolObservationId = status.observationId;
          expect(started).toContain(`observationId "${toolObservationId}"`);
          expect(
            canvas.requests.filter(({ path }) => path === "/api/deploy")
          ).toEqual([]);
          return null;
        }
        if (launch === "explicit")
          return page.request.post(`${canvas.baseUrl}/api/deploy`, {
            headers: { "x-radius-mutation-nonce": nonce },
            data: {
              repo: REPOSITORY,
              branch: WORKTREE_BRANCH,
              provider: "azure",
              environment,
              appFile
            }
          });
        await gotoCanvas(
          page,
          canvas,
          launch === "managed" ? "deploying" : launch
        );
        const button =
          launch === "deploying" || launch === "managed" ?
            page.locator("#deploy-now-btn:not([disabled])")
          : page.getByRole("button", {
              name: "Deploy Application",
              exact: true
            });
        await expect(button).toBeEnabled();
        if (launch === "deploying" || launch === "managed")
          await expect(button).toHaveText("Deploy");
        const response = page.waitForResponse(
          (response) =>
            response.url().endsWith("/api/deploy") &&
            response.request().method() === "POST"
        );
        await button.click();
        const admitted = await response;
        expect(admitted.request().postDataJSON()).not.toHaveProperty("appFile");
        return admitted;
      })();
      if (admitted) expect(admitted.status()).toBe(200);
      if (!isTool) {
        expect(canvas.entry.state.deployAttempt?.appFile).toBe(appFile);
        if (launch !== "explicit")
          expect(await bodyFor(canvas, "/api/deploy")).not.toHaveProperty(
            "appFile"
          );
      }
      await expect
        .poll(
          async () => {
            const calls = await canvas.cliCalls();
            if (calls.some((call) => isDeployDispatch(call.args)))
              return "dispatched";
            return JSON.stringify({
              error: canvas.entry.state.deployError,
              unmatched: calls
                .filter(({ matched }) => !matched)
                .map(({ args }) => args),
              lastCommands: calls.slice(-4).map(({ args }) => args)
            });
          },
          { timeout: 12_000 }
        )
        .toBe("dispatched");
      const dispatched = (await canvas.cliCalls()).find((call) =>
        isDeployDispatch(call.args)
      );
      if (launch !== "planned") {
        const progress = await page.request.get(
          `${canvas.baseUrl}/api/deploy-status`
        );
        expect(await progress.json()).toMatchObject({
          status: "in_progress",
          resources:
            isTool ?
              []
            : [
                { name: "web", deployStatus: "pending" },
                { name: "db", deployStatus: "pending" }
              ]
        });
        expect(canvas.entry.state.plannedResources).toEqual([]);
        expect(canvas.entry.state.deployAttempt?.appFile).toBe(appFile);
        const graphCall = (await canvas.cliCalls()).find(
          (call) =>
            call.tool === "rad" &&
            call.args.slice(0, 2).join(" ") === "app graph"
        );
        if (isTool) {
          expect(graphCall).toBeUndefined();
          expect(canvas.entry.state.deployLogs?.join("\n")).not.toContain(
            "Planned 2 resource(s)."
          );
        } else {
          expect(graphCall).toBeDefined();
          expect(canvas.entry.state.deployLogs?.join("\n")).toContain(
            "Planned 2 resource(s)."
          );
          await gotoCanvas(page, canvas, "deployed");
          await expect(page.locator(".react-flow__node")).toHaveCount(2);
        }
      }
      const correlation = dispatched?.args
        .find((arg) => arg.startsWith("correlation_id="))
        ?.slice("correlation_id=".length);
      expect(correlation).toMatch(/^dep-/);
      const discovery = scenario.commands.find((command) =>
        command.args?.includes("databaseId,status,createdAt,displayTitle")
      );
      if (!discovery) throw new Error("Missing correlated discovery fixture");
      discovery.stdout = JSON.stringify([
        {
          databaseId: runId + 1,
          status: "completed",
          createdAt: new Date().toISOString(),
          displayTitle: `Radius - Deploy ${environment} dep-unrelated`
        },
        {
          databaseId: 101,
          status: "completed",
          createdAt: new Date().toISOString(),
          displayTitle: `Radius - Deploy ${environment} ${correlation}`
        },
        {
          databaseId: runId,
          status: "completed",
          createdAt: new Date().toISOString(),
          displayTitle: `Radius - Deploy ${environment} ${correlation}`
        }
      ]);
      await canvas.setScenario(scenario);
      const attemptId = canvas.entry.state.deployAttempt?.id;
      expect(attemptId).toBeTruthy();
      try {
        await expect
          .poll(() => canvas.entry.state.deployStatus, { timeout: 15_000 })
          .toBe("failed");
      } finally {
        await testInfo.attach("production-deploy-observation", {
          body: JSON.stringify(
            {
              status: canvas.entry.state.deployStatus,
              error: canvas.entry.state.deployError,
              logs: canvas.entry.state.deployLogs,
              calls: await canvas.cliCalls()
            },
            null,
            2
          ),
          contentType: "application/json"
        });
      }
      const statusResponse = await page.request.get(
        `${canvas.baseUrl}/api/deploy-status`
      );
      expect(statusResponse.status()).toBe(200);
      const status = await statusResponse.json();
      expect(status.attempt.id).toBe(attemptId);
      expect(status.deployRunUrl).toBe(runUrl);
      if (toolObservationId) {
        expect(
          JSON.parse(
            await canvas.deploymentTools.status({
              observationId: toolObservationId
            })
          )
        ).toMatchObject({
          status: "failed",
          deployRunUrl: runUrl,
          diagnostic: expect.stringContaining("binding-regression-witness")
        });
      }
      expect(canvas.entry.state.deployRunId).toBe(runId);
      expect(status.error).toContain("binding-regression-witness");
      expect(status.error).toContain("client_secret=[REDACTED]");
      expect(status.error).toContain("opaque-witness=[REDACTED]");
      expect(status.logs.join("\n")).toContain(
        "The deploy status artifact could not be read: access denied."
      );
      expect(status.logs.join("\n")).not.toContain(
        "Could not verify Azure federated credential coverage"
      );
      if (isTool) expect(status.resources).toEqual([]);
      else
        expect(status.resources[0].deployMessage).toContain(
          "opaque-witness=[REDACTED]"
        );
      expect(status.logs.join("\n")).toContain("opaque-witness=[REDACTED]");
      await expect
        .poll(() => canvas.entry.state.deployHandoffState)
        .toBe("delivered");
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]).toMatchObject({
        appFile,
        attemptId,
        instanceId: isTool ? "" : canvas.instanceId,
        repo: REPOSITORY,
        branch: WORKTREE_BRANCH,
        deployRunUrl: runUrl
      });
      expect(deliveries[0].error).toContain("opaque-witness=[REDACTED]");
      const [deployedGraphResponse] = await Promise.all([
        page.waitForResponse((response) =>
          response.url().startsWith(`${canvas.baseUrl}/api/deployed-graph?`)
        ),
        gotoCanvas(page, canvas, "deployed")
      ]);
      expect(deployedGraphResponse.status()).toBe(200);
      await expect(page.locator("body")).toContainText(
        "opaque-witness=[REDACTED]"
      );
      const publication = JSON.stringify({
        status,
        deliveries,
        body: await page.locator("body").innerText()
      });
      expect(publication).not.toContain(opaque);
      expect(publication).not.toContain(named);
      await page.request.get(`${canvas.baseUrl}/api/deploy-status`);
      expect(deliveries).toHaveLength(1);
      const calls = await canvas.cliCalls();
      const deploymentCall = calls.find((call) => isDeployDispatch(call.args));
      expect(deploymentCall?.args).toContain(`app_file=${appFile}`);
      expect(
        deploymentCall?.args.find((arg) => arg.startsWith("rad_commands="))
      ).toContain(`deploy ${appFile}`);
      expect(canvas.entry.state.deployAppName).toBe("radius-app");
      expect(calls.filter((call) => !call.matched)).toEqual([]);
      expect(
        calls.filter(
          (call) => call.args.join(" ") === repositoryArtifactArgs.join(" ")
        )
      ).toMatchObject([{ matched: true, exitCode: 1 }]);
      expect(
        calls.filter((call) =>
          call.args.includes(
            `/repos/${REPOSITORY}/actions/runs/${runId}/artifacts?per_page=${ARTIFACT_PAGE_SIZE}`
          )
        )
      ).toMatchObject([{ matched: true, exitCode: 1 }]);
      expect(
        calls
          .filter((call) => isDeployDispatch(call.args))
          .map((call) => call.exitCode)
      ).toEqual([0]);
      expect(
        calls.some(
          (call) =>
            call.args.join(" ") ===
            `run view ${runId} --log --repo ${REPOSITORY}`
        )
      ).toBe(true);

      scenario.commands.unshift(
        included(
          `/repos/${REPOSITORY}/actions/runs/104/artifacts?per_page=100`,
          {
            artifacts: [
              { id: 104, name: "rad-delete-result", workflow_run: { id: 104 } }
            ]
          }
        ),
        {
          tool: "gh",
          argsPrefix: [
            "run",
            "download",
            "104",
            "--name",
            "rad-delete-result",
            "--dir"
          ],
          argsSuffix: ["--repo", REPOSITORY],
          writeFilesDirectoryArg: "--dir",
          writeFiles: [
            {
              path: "rad-delete-result.json",
              content: JSON.stringify({
                resourceType: "application",
                name: "another-app",
                outcome: "failed"
              })
            }
          ]
        },
        command(
          [
            "api",
            `/repos/${REPOSITORY}/deployments?per_page=100&environment=${environment}`,
            "--jq",
            ".[].id"
          ],
          "failed-other-delete\n"
        ),
        {
          tool: "gh",
          argsPrefix: [
            "api",
            `/repos/${REPOSITORY}/deployments/failed-other-delete/statuses?per_page=1`
          ],
          stdout: `failure\thttps://github.com/${REPOSITORY}/actions/runs/104\t`
        },
        {
          tool: "gh",
          argsPrefix: ["api", `/repos/${REPOSITORY}/actions/runs/104`],
          stdout: ".github/workflows/delete-application.yml\tcompleted\tfailure"
        },
        {
          tool: "gh",
          argsPrefix: [
            "api",
            "--method",
            "POST",
            `/repos/${REPOSITORY}/deployments/failed-other-delete/statuses`
          ],
          stdout: ""
        }
      );
      await canvas.setScenario(scenario);
      const abandoned = await page.request.post(
        `${canvas.baseUrl}/api/abandon-deployment`,
        {
          headers: {
            "x-radius-mutation-nonce": nonce,
            origin: canvas.baseUrl,
            "sec-fetch-site": "same-origin"
          },
          data: { repo: REPOSITORY, environment, application: "another-app" }
        }
      );
      expect(abandoned.status(), await abandoned.text()).toBe(200);
      const afterAbandonment = await (
        await page.request.get(`${canvas.baseUrl}/api/deploy-status`)
      ).json();
      expect(afterAbandonment.attempt.id).toBe(attemptId);
      expect(afterAbandonment.deployRunUrl).toBe(runUrl);
      await expect(page.locator("body")).toContainText(
        "binding-regression-witness"
      );

      const repositoryEndpoint = `/repos/${REPOSITORY}`;
      const sourceEndpoint = "/repos/radius-project/ai-extensions";
      const sourceCommit =
        /^[a-f0-9]{40}$/u.test(DELETE_RADIUS_REF) ? DELETE_RADIUS_REF : (
          "d".repeat(40)
        );
      const branchCommit = "e".repeat(40);
      const deploymentId = "71";
      const dispatchEndpoint = `${repositoryEndpoint}/actions/workflows/73/dispatches`;
      const fileEntry = (file: string, content: string) => ({
        path: file,
        type: "file",
        sha: "a".repeat(40),
        encoding: "base64",
        size: Buffer.byteLength(content),
        content: Buffer.from(content).toString("base64")
      });
      const guardedWorkflows = await generateDeleteWorkflow(
        environment,
        {
          fetchTemplate: async (name, ref) => {
            const file = `.github/extension/${name}`;
            const text = await fs.readFile(
              path.join(REPOSITORY_ROOT, file),
              "utf8"
            );
            scenario.commands.unshift(
              read(
                `${sourceEndpoint}/contents/${file}?ref=${encodeURIComponent(ref)}`,
                fileEntry(file, text)
              )
            );
            return text;
          }
        },
        sourceCommit
      );
      for (const name of ["delete-application.yml", "delete-azure.yml"]) {
        const file = `.github/workflows/${name}`;
        for (const ref of ["main", branchCommit])
          scenario.commands.unshift(
            read(
              `${repositoryEndpoint}/contents/${file}?ref=${ref}`,
              fileEntry(file, guardedWorkflows[name])
            )
          );
      }
      const statusFixtures = scenario.commands.filter(
        ({ args }) =>
          args?.[1] ===
          `${repositoryEndpoint}/deployments/dep-1/statuses?per_page=1`
      );
      scenario.commands.unshift(
        ...statusFixtures.map((entry) => ({
          ...entry,
          args: entry.args?.map((arg) => arg.replace("dep-1", deploymentId))
        })),
        read("/user", { id: 17, login: "acting-user" }),
        {
          ...read(`${repositoryEndpoint}/actions/runs/103`, {
            message: "Not Found"
          }),
          exitCode: 1,
          stderr: "gh: Not Found (HTTP 404)"
        },
        read(
          `${sourceEndpoint}/commits/${encodeURIComponent(DELETE_RADIUS_REF)}`,
          { sha: sourceCommit }
        ),
        read(`${repositoryEndpoint}/releases?per_page=100&page=1`, []),
        read(`${repositoryEndpoint}/git/ref/heads/main`, {
          object: { type: "commit", sha: branchCommit }
        }),
        read(`${repositoryEndpoint}/actions/workflows/delete-application.yml`, {
          id: 73,
          state: "active",
          path: ".github/workflows/delete-application.yml"
        }),
        read(
          `${repositoryEndpoint}/deployments?environment=${environment}&per_page=1`,
          [{ id: Number(deploymentId), environment }]
        ),
        command(
          [
            "api",
            `/repos/${REPOSITORY}/deployments?per_page=100&environment=${environment}`,
            "--jq",
            ".[].id"
          ],
          `${deploymentId}\n`
        ),
        command(
          [
            "api",
            "--include",
            "--method",
            "POST",
            dispatchEndpoint,
            "-H",
            "X-GitHub-Api-Version: 2026-03-10",
            "--input",
            "-"
          ],
          'HTTP/2 200 OK\r\nContent-Type: application/json\r\n\r\n{"workflow_run_id":103}'
        )
      );
      await canvas.setScenario(scenario);
      await page.request.get(
        `${canvas.baseUrl}/api/list-deployments?repo=${REPOSITORY}&fresh=1`
      );
      await gotoCanvas(page, canvas, "deploying");
      await page.getByRole("button", { name: "Delete Deployment" }).click();
      await page
        .getByRole("button", { name: "I want to delete this deployment" })
        .click();
      await page
        .getByRole("button", { name: /have read and understand/i })
        .click();
      await page
        .locator("#del-confirm-input")
        .fill(`radius-app/${environment}`);
      const accepted = page.waitForResponse(
        (response) =>
          response.url().endsWith("/api/delete-deployment") &&
          response.request().method() === "POST"
      );
      await page.locator("#del-confirm-btn").click();
      const deleted = await accepted;
      expect(deleted.status(), await deleted.text()).toBe(200);
      expect(await deleted.json()).toMatchObject({
        success: true,
        runUrl: `https://github.com/${REPOSITORY}/actions/runs/103`
      });
      const dispatch = (await canvas.cliCalls()).find(({ args }) =>
        args.includes(dispatchEndpoint)
      );
      expect(JSON.parse(dispatch?.stdin ?? "null")).toMatchObject({
        ref: "refs/heads/main",
        return_run_details: true,
        inputs: {
          application: "radius-app",
          environment,
          correlation_id: expect.stringMatching(/^dep-/),
          approved_provider: "azure",
          approved_deployment_id: deploymentId,
          approved_run_id: "1",
          approved_run_attempt: "1"
        }
      });
      if (toolObservationId) {
        expect(
          await canvas.deploymentTools.status({
            observationId: toolObservationId
          })
        ).toContain("No matching deployment");
      }
      for (let poll = 0; poll < 3; poll++) {
        const current = await (
          await page.request.get(`${canvas.baseUrl}/api/deploy-status`)
        ).json();
        expect(current.status).toBe("pending");
        expect(current.attempt).toBeNull();
        expect(current.deployedGraph).toBeNull();
        expect(current.deployRunUrl).toBeNull();
      }
      await gotoCanvas(page, canvas, "deploying");
      await gotoCanvas(page, canvas, "deployed");
      await expect(page.locator("body")).not.toContainText(
        "binding-regression-witness"
      );
      expect(canvas.entry.state.deployRunId).toBeUndefined();
      expect((await canvas.cliCalls()).filter((call) => !call.matched)).toEqual(
        []
      );
    });
  }

  for (const workspace of [
    "matching",
    "other-repository",
    "missing"
  ] as const) {
    test(`branch-push controls require verified matching workspace identity: ${workspace} @safety`, async ({
      page,
      canvas
    }) => {
      await routeDeployedPage(page, () => "failed");
      await page.unroute("**/api/deploy-status**");
      await page.route("**/api/deploy", (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true })
        })
      );
      const target = {
        repo: REPOSITORY,
        branch: WORKTREE_BRANCH,
        environment: "fixture-environment",
        provider: "azure",
        appFile: ".radius/app.bicep"
      };
      const lease = canvas.deploymentOwner.reserve(target, "deploy");
      if (!lease) throw new Error("Fixture target is reserved");
      const invocation = canvas.deploymentOwner.begin(
        target,
        {
          deployStatus: "failed",
          deployErrorKind: "branch-not-pushed",
          deployErrorBranch: WORKTREE_BRANCH,
          deployErrorPaths: ".radius"
        },
        lease
      );
      invocation.state.deployAttempt = {
        ...target,
        targetRepo: target.repo,
        id: invocation.attemptId
      };
      canvas.deploymentOwner.release(lease);
      canvas.entry.state.workspaceRepo =
        workspace === "matching" ? REPOSITORY
        : workspace === "other-repository" ? "acme/another-workspace"
        : undefined;
      canvas.entry.state.workspaceBranch =
        workspace === "missing" ? undefined : WORKTREE_BRANCH;

      await gotoCanvas(page, canvas, "deploying");
      const deploy = page.getByRole("button", { name: "Deploy", exact: true });
      await expect(deploy).toBeEnabled();
      await deploy.focus();
      await page.keyboard.press("Enter");
      await expect(page.locator("#deploy-progress-title")).toContainText(
        "Branch not pushed yet"
      );
      const panel = page.locator("#deploy-progress-subtitle");
      const handOff = panel.getByRole("button", {
        name: "Push and deploy with Copilot"
      });
      if (workspace === "matching") {
        await expect(handOff).toBeVisible();
        await expect(panel).toContainText(
          "Copilot can commit the Radius files, push the branch, and deploy. It asks you in the chat before it commits or pushes."
        );
        await handOff.focus();
        await expect(handOff).toBeFocused();
      } else {
        await expect(handOff).toHaveCount(0);
        await expect(panel).toContainText(
          "Push it from its own workspace, then deploy again."
        );
      }
      const status = await page.request.get(
        `${canvas.baseUrl}/api/deploy-status`
      );
      expect(await status.json()).toMatchObject({
        errorBranch: workspace === "matching" ? WORKTREE_BRANCH : null,
        attempt: { targetRepo: REPOSITORY, branch: WORKTREE_BRANCH }
      });
      await expectNoWcagViolations(page);
    });
  }

  test("Deploy waits in its dialog while Copilot prepares, publishes, and deploys", async ({
    page,
    canvas
  }) => {
    await routeDeployedPage(page, () => null);
    let copilot: Record<string, unknown> = { generation: 2 };
    await page.route("**/api/deploy", (route) =>
      route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error:
            "This app is not ready to deploy to Azure yet, so nothing was deployed yet. Copilot is planning it for Azure, making it ready to deploy, and publishing it in the chat. It asks you before it commits and pushes, and then it deploys.",
          severity: "info",
          copilot: { since: 2 }
        })
      })
    );
    await page.route("**/api/deploy/copilot?**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(copilot)
      })
    );

    await gotoCanvas(page, canvas, "deploying");
    const deploy = page.getByRole("button", { name: "Deploy", exact: true });
    await expect(deploy).toBeEnabled();
    await deploy.click();

    const title = page.locator("#deploy-progress-title");
    await expect(title).toHaveText(
      "Copilot is getting radius-app ready to deploy to fixture-environment"
    );
    await expect(page.locator("#deploy-progress-subtitle")).toContainText(
      "It asks you before it commits and pushes, and then it deploys."
    );
    await expect(page.locator("#deploy-fail-repair-note")).toHaveText(
      "Follow along in the chat. This dialog shows the deploy when Copilot starts it. Closing it does not stop Copilot."
    );
    await expect(deploy).toBeDisabled();
    await expectNoWcagViolations(page);

    copilot = {
      generation: 3,
      status: "in_progress",
      runUrl: "https://github.com/acme/widgets/actions/runs/9"
    };
    await expect(title).toHaveText(
      "Deploying radius-app to environment fixture-environment",
      { timeout: 15_000 }
    );
    await expect(page.locator("#deploy-inline-status")).toContainText(
      "has started."
    );

    copilot = { generation: 3, status: "complete" };
    await expect(page.locator("#deploy-progress-modal")).toBeHidden({
      timeout: 15_000
    });
  });

  test("closing the Copilot dialog stops waiting and re-enables Deploy", async ({
    page,
    canvas
  }) => {
    await routeDeployedPage(page, () => null);
    await page.route("**/api/deploy", (route) =>
      route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error: "Copilot is publishing it in the chat.",
          severity: "info",
          copilot: { since: 0 }
        })
      })
    );
    await page.route("**/api/deploy/copilot?**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ generation: 0 })
      })
    );
    await gotoCanvas(page, canvas, "deploying");
    const deploy = page.getByRole("button", { name: "Deploy", exact: true });
    await deploy.click();
    const back = page.getByRole("button", { name: "Back to Deployments" });
    await expect(back).toBeVisible();
    await back.focus();
    await page.keyboard.press("Enter");

    await expect(page.locator("#deploy-progress-modal")).toBeHidden();
    await expect(deploy).toBeEnabled();
  });

  test("reset polling stays empty but closing and reopening the same panel resumes owned progress @safety", async ({
    page,
    canvas
  }) => {
    await routeDeployedPage(page, () => "pending");
    await page.unroute("**/api/deploy-status**");
    const target = {
      repo: REPOSITORY,
      branch: WORKTREE_BRANCH,
      environment: "fixture-environment",
      provider: "azure",
      appFile: ".radius/app.bicep"
    };
    const lease = canvas.deploymentOwner.reserve(target, "deploy");
    if (!lease) throw new Error("Fixture target is reserved");
    const invocation = canvas.deploymentOwner.begin(
      target,
      { deployStatus: "in_progress", deployLogs: ["before reset"] },
      lease
    );
    invocation.state.deployAttempt = {
      id: invocation.attemptId,
      targetRepo: target.repo,
      environment: target.environment
    };
    canvas.deploymentOwner.release(lease);
    const finished = createDeferred<void>();
    const work = canvas.deploymentOwner.run(invocation, () => finished.promise);
    try {
      await gotoCanvas(page, canvas, "deployed");
      await expect(page.locator("#deployed-log-output")).toContainText(
        "before reset"
      );
      const reset = await page.request.post(
        `${canvas.baseUrl}/api/deploy-reset`,
        {
          headers: {
            "x-radius-mutation-nonce": String(
              canvas.entry.state.browserMutationNonce
            )
          },
          data: { attemptId: invocation.attemptId }
        }
      );
      expect(reset.status()).toBe(200);
      const status = await page.request.get(
        `${canvas.baseUrl}/api/deploy-status`
      );
      expect(await status.json()).toMatchObject({ attempt: null });
      const oldState = canvas.entry.state;
      await canvas.reopenServer();
      await canvas.seedState(baseCanvasState(canvas.workspacePath));
      invocation.state.deployLogs = ["after reopen"];
      canvas.deploymentOwner.publish(invocation);
      await gotoCanvas(page, canvas, "deployed");
      await expect(page.locator("#deployed-log-output")).toContainText(
        "after reopen"
      );
      expect(canvas.entry.state.deployAttempt?.id).toBe(invocation.attemptId);
      expect(oldState.deployAttempt).toBeUndefined();
      expect(invocation.signal.aborted).toBe(false);
      await page.locator("#deployed-app-select").focus();
      await page.keyboard.press("Tab");
      await expect(page.locator("#deployed-env-select")).toBeFocused();
      await expectNoWcagViolations(page);
    } finally {
      finished.resolve();
      await work;
    }
  });

  test("switching repositories follows the new environment without reusing projected deployment defaults @safety", async ({
    page,
    canvas
  }) => {
    await routeDeployedPage(page, () => "pending");
    await page.unroute("**/api/deploy-status**");
    const begin = (repo: string, environment: string, log: string) => {
      const target = {
        repo,
        environment,
        branch: WORKTREE_BRANCH,
        provider: "azure",
        appFile: "models/selected.bicep"
      };
      const lease = canvas.deploymentOwner.reserve(target, "deploy");
      if (!lease) throw new Error("Fixture target is reserved");
      const invocation = canvas.deploymentOwner.begin(
        target,
        { deployStatus: "in_progress", deployLogs: [log] },
        lease
      );
      invocation.state.deployAttempt = {
        id: invocation.attemptId,
        targetRepo: repo,
        environment
      };
      canvas.deploymentOwner.release(lease);
      return invocation;
    };
    const first = begin(REPOSITORY, "production", "repository A progress");
    const second = begin("fixture/other", "staging", "repository B progress");
    await gotoCanvas(page, canvas, "deployed");
    await expect(page.locator("#deployed-log-output")).toContainText(
      "repository A progress"
    );
    canvas.entry.state.contextRepo = "fixture/other";
    await gotoCanvas(page, canvas, "deployed");
    await expect(page.locator("#deployed-log-output")).toContainText(
      "repository B progress"
    );
    await expect(page.locator("#deployed-log-output")).not.toContainText(
      "repository A progress"
    );
    expect(canvas.entry.state.deployAttempt?.id).toBe(second.attemptId);
    expect(canvas.entry.state.envName).toBe("staging");
    first.state.deployLogs = ["late repository A progress"];
    canvas.deploymentOwner.publish(first);
    expect(canvas.entry.state.deployLogs).toEqual(["repository B progress"]);
    canvas.entry.state.contextRepo = "fixture/empty";
    const response = await page.request.post(`${canvas.baseUrl}/api/deploy`, {
      headers: {
        "x-radius-mutation-nonce": String(
          canvas.entry.state.browserMutationNonce
        )
      },
      data: { branch: WORKTREE_BRANCH }
    });
    expect(response.status()).toBe(400);
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining("environment")
    });
    expect(canvas.deploymentOwner.lookupRepository("fixture/empty")).toEqual({
      kind: "missing"
    });
    expect(canvas.entry.state.envName).toBeUndefined();
    expect(canvas.entry.state.deployProvider).toBeUndefined();
    expect(canvas.entry.state.appFile).toBeUndefined();
  });

  for (const fixture of pageStateCases()) {
    test(`round-trips hidden page state through the real parser: ${fixture.name} @safety`, async ({
      page,
      canvas
    }) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await stubPageStateGraphRequests(page);
      await canvas.seedState({
        ...fixture.state,
        workspacePath: canvas.workspacePath
      });
      const nonce = canvas.entry.state.browserMutationNonce;
      if (typeof nonce !== "string" || nonce === "") {
        throw new Error("The server must provide its mutation nonce.");
      }
      const expected =
        "mutationNonce" in fixture.expected ?
          {
            ...fixture.expected,
            mutationNonce: nonce
          }
        : fixture.expected;

      await gotoCanvas(page, canvas, fixture.page);

      if (fixture.id === GRAPH_PAGE_STATE_ID) {
        await expect(page.locator("#graph-branch")).toHaveValue(
          HOSTILE_GIT_BRANCH
        );
      } else if (fixture.id === PLANNED_GRAPH_STATE_ID) {
        await expect(page.locator("#planned-branch")).toHaveValue(
          HOSTILE_GIT_BRANCH
        );
      } else if (fixture.id === GRAPH_DIFF_STATE_ID) {
        await expect(page.locator("#head-branch")).toHaveValue(
          HOSTILE_GIT_BRANCH
        );
      } else if (fixture.id === DEPLOYED_GRAPH_STATE_ID) {
        await expect(page.locator("#deployed-app-select")).toHaveValue(
          "radius-app"
        );
      } else if (fixture.id === DEPLOYING_PAGE_STATE_ID) {
        await expect(page.locator("#deploy-branch-select")).toHaveValue(
          HOSTILE_GIT_BRANCH
        );
      } else if (fixture.id === ENVIRONMENT_PAGE_STATE_ID) {
        await page.locator("#new-env-btn").click();
        await expect(page.locator("#env-form")).toBeVisible();
      } else {
        await page.route("**/api/deploy-reset", async (route) => {
          expect(route.request().postDataJSON()).toEqual({
            attemptId: STATE_ATTEMPT_ID
          });
          await route.fulfill({
            status: 409,
            json: { error: "The fixture attempt is still active." }
          });
        });
        await page.locator("#back-btn").click();
        await expect(page.locator("#deploy-reset-status")).toHaveText(
          "The fixture attempt is still active."
        );
      }

      await expectParsedPageState(page, fixture.id, expected);
      expect(errors).toEqual([]);
      expect(canvas.externalRequests).toEqual([]);
    });
  }

  test("retains page state, mutation nonce and attempt identity across graph and pane fragments @safety", async ({
    page,
    canvas
  }) => {
    const nonce = canvas.entry.state.browserMutationNonce;
    if (typeof nonce !== "string" || nonce === "") {
      throw new Error("The server must provide its mutation nonce.");
    }
    const cases = pageStateCases(nonce);
    const graph = cases.find((fixture) => fixture.id === GRAPH_PAGE_STATE_ID);
    const deployed = cases.find(
      (fixture) => fixture.id === DEPLOYED_GRAPH_STATE_ID
    );
    const deploying = cases.find(
      (fixture) => fixture.id === DEPLOYING_PAGE_STATE_ID
    );
    if (!graph || !deployed || !deploying)
      throw new Error("Missing page fixtures.");
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await stubPageStateGraphRequests(page);
    await canvas.seedState(graph.state);
    await gotoCanvas(page, canvas, "graph");
    await expect(page.locator("#graph-branch")).toHaveValue(HOSTILE_GIT_BRANCH);
    await expectParsedPageState(page, graph.id, graph.expected);
    await page.evaluate(() =>
      Reflect.set(globalThis, "__radiusStateDocument", "retained")
    );

    await page
      .locator('#graph-nav [data-radius-graph-page="deployed"]')
      .click();
    await expect(page.locator("#deployed-app-select")).toHaveValue(
      "radius-app"
    );
    await expectParsedPageState(page, deployed.id, deployed.expected);
    await expect(page.locator(`#${graph.id}`)).toHaveCount(0);

    await page
      .locator("#radius-topnav")
      .getByRole("link", { name: "Deployments", exact: true })
      .click();
    await expect(page.locator("#deploy-branch-select")).toHaveValue(
      HOSTILE_GIT_BRANCH
    );
    await expectParsedPageState(page, deploying.id, deploying.expected);
    await expect(page.locator(`#${deployed.id}`)).toHaveCount(0);

    await canvas.seedState({
      ...graph.state,
      deployResult: { message: HOSTILE_PAGE_TEXT },
      deployAttempt: { id: STATE_ATTEMPT_ID }
    });
    await page
      .locator("#radius-topnav")
      .getByRole("link", { name: "Environments", exact: true })
      .click();
    await expectParsedPageState(page, DEPLOY_RESULT_STATE_ID, {
      attemptId: STATE_ATTEMPT_ID
    });
    await expect(page.locator(`#${deploying.id}`)).toHaveCount(0);

    let resetBody: unknown;
    await page.route("**/api/deploy-reset", async (route) => {
      resetBody = route.request().postDataJSON();
      await route.fulfill({
        status: 409,
        json: { error: "The fixture attempt is still active." }
      });
    });
    await page.locator("#back-btn").click();
    await expect(page.locator("#deploy-reset-status")).toHaveText(
      "The fixture attempt is still active."
    );
    expect(resetBody).toEqual({ attemptId: STATE_ATTEMPT_ID });
    await expect(page.locator("#back-btn")).toBeEnabled();
    await expectParsedPageState(page, DEPLOY_RESULT_STATE_ID, {
      attemptId: STATE_ATTEMPT_ID
    });
    expect(
      await page.evaluate(() =>
        Reflect.get(globalThis, "__radiusStateDocument")
      )
    ).toBe("retained");
    expect(canvas.entry.state.browserMutationNonce).toBe(nonce);
    expect(canvas.entry.state.deployAttempt?.id).toBe(STATE_ATTEMPT_ID);
    expect(errors).toEqual([]);
    expect(canvas.externalRequests).toEqual([]);
  });

  test("deletes an Azure environment through the tracked operation and keeps a dismissed panel gone across a reload @safety", async ({
    page,
    canvas
  }) => {
    await setScenarioWithoutActiveDeployment(canvas);
    // Drive the real delete OperationRecord to a clean terminal exactly as the
    // production runner does (environment-deletion.ts): walk every delete stage
    // to succeeded and finish the operation. The server owns the record for the
    // life of the process, so its settled state — and the dismissal recorded
    // against it — is what a reload re-fetches, rather than the browser
    // re-deriving it.
    const deletion = canvas.driveEnvironmentDeletion({ state: "succeeded" });

    await gotoCanvas(page, canvas, "environment");
    const deleteEnvironment = page.locator(".js-delete-env").first();
    await expect(deleteEnvironment).toBeVisible();
    await deleteEnvironment.click();

    // The destructive confirm dialog is the pre-existing environment confirm
    // modal driven with the deletion copy.
    const confirmTitle = page.locator("#env-confirm-title");
    await expect(confirmTitle).toHaveText("Delete environment?");
    const deleteAccepted = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/delete-environment" &&
        response.request().method() === "POST"
    );
    await page.getByRole("button", { name: "Delete environment" }).click();
    const { operationId } = (await (await deleteAccepted).json()) as {
      operationId: string;
    };
    expect(operationId).toMatch(/^op_/);

    const panel = page.locator("#env-progress-panel");
    await expect(panel).toBeVisible();
    await expect(page.locator("#env-progress-activity")).toHaveAttribute(
      "aria-live",
      "polite"
    );

    await waitForOperationState(page, operationId, "running");
    await deletion.release();

    // A clean Azure deletion acknowledges through the shared confirm dialog.
    // The settled operation remains until the progress panel is dismissed.
    await expect(confirmTitle).toHaveText("Environment deleted");
    await expectNoWcagViolations(page);
    const done = page.getByRole("button", { name: "Done" });
    await expect(done).toBeFocused();
    await done.click();
    const dismissRequest = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname.endsWith("/dismiss") &&
        response.request().method() === "POST"
    );
    const dismiss = page.locator("#env-progress-dismiss");
    await expect(dismiss).toHaveAccessibleName("OK");
    await dismiss.click();
    // The dismissal must target the very operation the delete route created, not
    // merely some `/dismiss` POST, or a stray dismissal would pass this assertion.
    const dismissal = await dismissRequest;
    expect(new URL(dismissal.url()).pathname).toBe(
      `/api/operations/${operationId}/dismiss`
    );
    await expect(panel).toBeHidden();

    // The key server round trip: the dismissal was recorded against the record,
    // so the panel does NOT reappear when the environments page is revisited.
    // jsdom cannot prove this because it never reloads against the real server.
    await gotoCanvas(page, canvas, "environment");
    await expect(page.locator(".js-delete-env").first()).toBeVisible();
    await expect(page.locator("#env-progress-panel")).toBeHidden();
  });

  test("names the dismiss button Exit after a deletion that finished with warnings", async ({
    page,
    canvas
  }) => {
    await setScenarioWithoutActiveDeployment(canvas);
    const deletion = canvas.driveEnvironmentDeletion({
      state: "succeeded_with_warnings",
      warning: "Kept the IAM role"
    });

    await gotoCanvas(page, canvas, "environment");
    await page.locator(".js-delete-env").first().click();
    const deleteAccepted = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/delete-environment" &&
        response.request().method() === "POST"
    );
    await page.getByRole("button", { name: "Delete environment" }).click();
    const { operationId } = (await (await deleteAccepted).json()) as {
      operationId: string;
    };
    await waitForOperationState(page, operationId, "running");
    await deletion.release();
    await waitForOperationState(page, operationId, "succeeded_with_warnings");

    const dismiss = page.locator("#env-progress-dismiss");
    await expect(dismiss).toBeVisible();
    await expect(dismiss).toHaveText("Exit");
    await expect(dismiss).toHaveAccessibleName("Exit");
  });

  test("surfaces a partial deletion failure with the Retry deletion action @safety", async ({
    page,
    canvas
  }) => {
    await setScenarioWithoutActiveDeployment(canvas);
    // Drive the delete operation to failed_partial with the first stage failed,
    // mirroring environment-deletion.ts: a terminal partial failure keeps the
    // completed stages recorded and offers a resume rather than restarting.
    const deletion = canvas.driveEnvironmentDeletion({
      state: "failed_partial",
      failure: {
        code: "radius-env-delete-failed",
        stepSeq: null,
        message:
          "Radius could not confirm the environment was deleted from the cluster.",
        classification: "user-fixable",
        evidence: null
      }
    });

    await gotoCanvas(page, canvas, "environment");
    await page.locator(".js-delete-env").first().click();
    const deleteAccepted = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/delete-environment" &&
        response.request().method() === "POST"
    );
    await page.getByRole("button", { name: "Delete environment" }).click();
    const { operationId } = (await (await deleteAccepted).json()) as {
      operationId: string;
    };

    const panel = page.locator("#env-progress-panel");
    await expect(panel).toBeVisible();
    await waitForOperationState(page, operationId, "running");
    await deletion.release();
    await expect(panel).toContainText(
      "Deletion stopped before all stages completed. Completed stages remain recorded and will not be repeated."
    );
    const retry = panel.getByRole("button", { name: "Retry deletion" });
    await expect(retry).toBeVisible();

    const resumedDeletion = canvas.driveEnvironmentDeletion({
      state: "succeeded"
    });
    const retryAccepted = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname ===
          `/api/operations/${operationId}/retry/deletion` &&
        response.request().method() === "POST"
    );
    await retry.click();
    expect((await retryAccepted).status()).toBe(202);
    await waitForOperationState(page, operationId, "running");
    await resumedDeletion.release();
    await waitForOperationState(page, operationId, "succeeded");
    await expect(retry).toBeHidden();
    await expect(page.locator("#env-progress-dismiss")).toBeVisible();
  });

  test("refuses to delete an environment that still has a deployed application @safety", async ({
    page,
    canvas
  }) => {
    // The default fixture keeps an active deployment, so the delete route's
    // active-app guard (routes/environments.ts) answers 409 app-deployed and
    // nothing is scheduled. The browser converts that refusal into a redirect
    // prompt instead of opening the progress panel.
    await canvas.setScenario(defaultFakeCliScenario());
    const refusal = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/delete-environment" &&
        response.request().method() === "POST"
    );

    await gotoCanvas(page, canvas, "environment");
    await page.locator(".js-delete-env").first().click();
    const confirmTitle = page.locator("#env-confirm-title");
    await expect(confirmTitle).toHaveText("Delete environment?");
    await page.getByRole("button", { name: "Delete environment" }).click();

    expect((await refusal).status()).toBe(409);
    await expect(confirmTitle).toHaveText("Delete the application first");
    await expect(
      page.getByRole("button", { name: "Go to Deployments" })
    ).toBeVisible();
    // No tracked deletion was started: the guard ran before any operation.
    await expect(page.locator("#env-progress-panel")).toBeHidden();
  });

  test("lists failed profile deletes above the profile table, one per line @safety", async ({
    page,
    canvas
  }) => {
    await page.route("**/api/credential-profiles**", (route) =>
      route.fulfill({
        json: {
          profiles: [
            { name: "fixture-older", provider: "azure" },
            { name: "fixture-newer", provider: "azure" }
          ]
        }
      })
    );
    let failOlder = (): void => {};
    const olderHeld = new Promise<void>((resolve) => {
      failOlder = resolve;
    });
    await page.route("**/api/delete-credential-profile", async (route) => {
      if (route.request().postData()?.includes("fixture-older")) {
        await olderHeld;
      }
      await route.abort("failed");
    });
    await gotoCanvas(page, canvas, "credentials");
    const failures = page
      .locator("#pane-credentials")
      .getByRole("alert")
      .locator("div");
    const deleteProfile = async (name: string): Promise<void> => {
      await page.locator(`.js-cred-delete[data-name="${name}"]`).click();
      await page
        .getByRole("dialog", { name: "Delete credential profile?" })
        .getByRole("button", { name: "Delete profile", exact: true })
        .click();
    };
    await deleteProfile("fixture-older");
    await deleteProfile("fixture-newer");
    await expect(failures).toHaveCount(1);
    failOlder();

    await expect(failures).toHaveText([
      'Could not delete the credential profile "fixture-newer". Please try again.',
      'Could not delete the credential profile "fixture-older". Please try again.'
    ]);
    const newerBox = await failures.nth(0).boundingBox();
    const olderBox = await failures.nth(1).boundingBox();
    if (!newerBox || !olderBox) throw new Error("A failure has no box");
    expect(olderBox.y).toBeGreaterThanOrEqual(newerBox.y + newerBox.height);
    await expectNoWcagViolations(page);
  });

  test("does not expose a pre-existing credential cache in browser state, requests, logs, or artifacts @safety", async ({
    page,
    canvas
  }, testInfo) => {
    await gotoCanvas(page, canvas, "credentials");

    await expect(page.locator("body")).not.toContainText(CREDENTIAL_SENTINEL);
    await expect(
      page.locator("#cred-table-body").getByText(PROFILE_NAME)
    ).toBeVisible();
    await expect(page.locator("#cred-table-body")).not.toContainText(
      CREDENTIAL_SENTINEL
    );
    expect(JSON.stringify(canvas.requests)).not.toContain(CREDENTIAL_SENTINEL);
    expect(JSON.stringify(await canvas.cliCalls())).not.toContain(
      CREDENTIAL_SENTINEL
    );
    expect(
      await filesContainingText(canvas.rootDir, CREDENTIAL_SENTINEL)
    ).toEqual([]);
    expect(
      await filesContainingText(testInfo.outputDir, CREDENTIAL_SENTINEL)
    ).toEqual([]);
  });

  test("loads graph data through the real route table and keeps the worktree branch in the request body @safety", async ({
    page,
    canvas
  }) => {
    await gotoCanvas(page, canvas, "graph");

    await expect(page.getByLabel("Branch")).toHaveValue(WORKTREE_BRANCH);
    await expect
      .poll(() =>
        canvas.requests.some(
          (request) =>
            request.method === "POST" && request.path === "/api/load-graph"
        )
      )
      .toBe(true);
    expect(bodyFor(canvas, "/api/load-graph")).toEqual({
      repo: REPOSITORY,
      branch: WORKTREE_BRANCH,
      followWorkspaceBranch: true,
      restartWait: true
    });
    await expect
      .poll(async () =>
        (await canvas.cliCalls()).some(
          (call) => call.tool === "rad" && call.args[0] === "app"
        )
      )
      .toBe(true);
    await expect(page.locator(".rad-node")).toHaveCount(3);
    await expect(page.locator(".rad-node__title")).toHaveText([
      "web",
      "demo-cluster",
      "db"
    ]);
  });

  test("shows friendly planned service names and keeps the concrete type in keyboard-accessible details", async ({
    page,
    canvas
  }) => {
    await canvas.seedState({
      ...baseCanvasState(canvas.workspacePath),
      plannedRepo: REPOSITORY,
      plannedProvider: "azure",
      plannedBranch: WORKTREE_BRANCH,
      plannedEnvironment: "fixture-environment",
      plannedFromWorkspace: true,
      plannedResources: [
        {
          id: "app/web",
          name: "web",
          type: "Radius.Compute/containers",
          outputResources: [
            {
              type: "Microsoft.ContainerService/managedClusters@2024-01-01",
              displayType: "Azure Kubernetes Service"
            }
          ]
        }
      ]
    });
    await page.route("**/api/plan-graph", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ refreshed: true })
      });
    });
    let releaseDeployments = (): void => {
      throw new Error("Deployment response gate is not initialized.");
    };
    const deploymentsGate = new Promise<void>((resolve) => {
      releaseDeployments = resolve;
    });
    // Keep the cached graph usable while the deployment listing is pending.
    // Releasing it must not race the enabled-state accessibility scan.
    await page.route("**/api/list-deployments?**", async (route) => {
      await deploymentsGate;
      await route.continue();
    });

    try {
      await gotoCanvas(page, canvas, "planned");

      const web = page.locator(".rad-node").filter({ hasText: "web" });
      const type = web.locator(".rad-node__type");
      await expect(type).toHaveText("Azure Kubernetes Service");
      await expect(type).toHaveAttribute(
        "title",
        "Microsoft.ContainerService/managedClusters@2024-01-01"
      );
      const details = web.getByRole("button", { name: "Show details" });
      await details.focus();
      await page.keyboard.press("Enter");

      const panel = page.locator("[data-radius-details]");
      await expect(panel).toContainText("Concrete type");
      await expect(panel).toContainText(
        "Microsoft.ContainerService/managedClusters@2024-01-01"
      );
      const deploy = page.locator("#plan-btn");
      await expect(deploy).toBeDisabled();
      await expect(deploy).toHaveAttribute(
        "title",
        "Deployment states are still loading. Deployment is available once they arrive."
      );
      await expectNoWcagViolations(page);

      releaseDeployments();
      await expect(page.locator("#plan-status")).toHaveText(
        "The planned deployment is current."
      );
      await expect(deploy).toBeEnabled();
      await expectNoWcagViolations(page);
    } finally {
      releaseDeployments();
      await page.unrouteAll({ behavior: "wait" });
    }
  });

  test("hands every deployed details-panel link to the host's link bridge", async ({
    page,
    canvas
  }) => {
    const azureDatabase =
      "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.DBforPostgreSQL/flexibleServers/db";
    await routeDeployedPage(page, () => "success", undefined, [
      {
        id: "app/web",
        name: "web",
        type: "Radius.Compute/containers",
        deployStatus: "success",
        codeReference: `${SOURCE_FILE}#L${SOURCE_LINE}`,
        definitionFile: ".radius/app.bicep",
        definitionLine: 69,
        outputResources: [
          {
            id: azureDatabase,
            name: "db",
            type: "Microsoft.DBforPostgreSQL/flexibleServers"
          }
        ]
      },
      {
        id: "app/queue",
        name: "queue",
        type: "Radius.Messaging/queues",
        deployStatus: "success",
        outputResources: [
          {
            id: "/planes/aws/aws/accounts/123456789012/regions/us-west-2/providers/AWS.SQS/Queue/jobs",
            type: "AWS.SQS/Queue"
          }
        ]
      }
    ]);
    // The Copilot app takes a canvas link only through window.open or from a
    // trusted, unprevented click on a cross-origin target="_blank" anchor. This
    // models that bridge, so a script-dispatched anchor click opens nothing.
    await page.addInitScript(() => {
      const opened: string[] = [];
      Object.assign(window, { __hostOpened: opened });
      window.open = (url?: string | URL) => {
        opened.push(String(url));
        return null;
      };
      document.addEventListener("click", (event) => {
        if (!event.isTrusted || event.defaultPrevented) return;
        const anchor =
          event.target instanceof Element ?
            event.target.closest<HTMLAnchorElement>("a[href]")
          : null;
        if (!anchor || anchor.target !== "_blank") return;
        if (new URL(anchor.href).origin === location.origin) return;
        event.preventDefault();
        opened.push(anchor.href);
      });
    });
    // A link the bridge never took would still open a popup here; keep it
    // offline rather than let it leave the harness.
    await page
      .context()
      .route(
        /^https:\/\/[^/]*(github\.com|azure\.com|aws\.amazon\.com)\//,
        (route) => route.fulfill({ status: 204 })
      );
    const hostOpened = (): Promise<string[]> =>
      page.evaluate(
        () => (window as unknown as { __hostOpened: string[] }).__hostOpened
      );

    await gotoCanvas(page, canvas, "deployed");
    const web = page.locator(".rad-node").filter({ hasText: "web" }).first();
    await web.getByRole("button", { name: "Show details" }).click();
    const panel = page.locator("[data-radius-details]");
    const repository = `https://github.com/${REPOSITORY}/blob/${WORKTREE_BRANCH}`;
    const expected = [
      ["View source code", `${repository}/${SOURCE_FILE}#L${SOURCE_LINE}`],
      ["View app definition", `${repository}/.radius/app.bicep#L69`],
      [
        "db in Azure portal",
        `https://portal.azure.com/#@/resource${azureDatabase}/overview`
      ]
    ] as const;
    for (const [name, url] of expected) {
      const before = (await hostOpened()).length;
      await panel.getByRole("link", { name }).click();
      await expect.poll(hostOpened).toHaveLength(before + 1);
      expect((await hostOpened()).at(-1)).toBe(url);
    }

    await page.keyboard.press("Escape");
    const queue = page
      .locator(".rad-node")
      .filter({ hasText: "queue" })
      .first();
    await queue.getByRole("button", { name: "Show details" }).click();
    await panel.getByRole("link", { name: "Queue in AWS console" }).click();
    await expect
      .poll(async () => (await hostOpened()).at(-1))
      .toBe(
        "https://us-west-2.console.aws.amazon.com/sqs/v3/home?region=us-west-2#/queues"
      );
    expect(await hostOpened()).toHaveLength(expected.length + 1);
    await expect(page).toHaveURL(/page=deployed/);
  });

  test("shows friendly deployed service names with the concrete type in details", async ({
    page,
    canvas
  }) => {
    await routeDeployedPage(page, () => "success", undefined, [
      {
        id: "app/postgres",
        name: "postgres",
        type: "Radius.Data/postgreSqlDatabases",
        deployStatus: "success",
        outputResources: [
          {
            type: "Microsoft.DBforPostgreSQL/flexibleServers",
            displayType: "Azure Database for PostgreSQL"
          }
        ]
      }
    ]);

    await gotoCanvas(page, canvas, "deployed");

    const postgres = page.locator(".rad-node").filter({ hasText: "postgres" });
    const type = postgres.locator(".rad-node__type");
    await expect(type).toHaveText("Azure Database for PostgreSQL");
    await expect(type).toHaveAttribute(
      "title",
      "Microsoft.DBforPostgreSQL/flexibleServers"
    );
    await postgres.getByRole("button", { name: "Show details" }).click();
    await expect(page.locator("[data-radius-details]")).toContainText(
      "Microsoft.DBforPostgreSQL/flexibleServers"
    );
  });

  test("styles the graph identically in a WebView without @scope support", async ({
    page,
    canvas
  }) => {
    const sampleGraphStyles = async () => {
      await expect(page.locator(".rad-node")).toHaveCount(3);
      // Edges can render after the nodes are measured. Capture all styles
      // in the same browser evaluation that finds every sampled element.
      const sample = await page.waitForFunction(readGraphStyles, undefined, {
        timeout: 5_000
      });
      try {
        return await sample.jsonValue();
      } finally {
        await sample.dispose();
      }
    };
    await gotoCanvas(page, canvas, "graph");
    const scoped = await sampleGraphStyles();

    let served = "";
    await page.route(/\/\?page=graph$/, async (route) => {
      const response = await route.fetch();
      served = withoutScopedRules(await response.text());
      await route.fulfill({ response, body: served });
    });
    await page.reload();
    await page.waitForLoadState("domcontentloaded");
    const unscoped = await sampleGraphStyles();

    expect(served).not.toContain("@scope");
    expect(served).toContain(":where(.radius-graph) .react-flow");
    expect(unscoped).toEqual(scoped);
    // Scoped React Flow and theme rules still apply without @scope.
    expect(unscoped).toMatchObject({
      ".react-flow__renderer": { "z-index": "4" },
      ".rad-node": { "border-top-style": "solid", cursor: "pointer" },
      ".rad-node__title": { "font-weight": "600", "white-space": "nowrap" }
    });
  });

  test("keeps the document canvas dark while navigating between top-level panes", async ({
    page,
    canvas
  }) => {
    await gotoCanvas(page, canvas, "graph");
    await page.evaluate(`
      document.documentElement.style.setProperty("--color-scheme", "dark");
      document.documentElement.style.setProperty(
        "--background-color-default",
        "#0d1117"
      );
      document.documentElement.style.setProperty(
        "--text-color-default",
        "#e6edf3"
      );
    `);
    let documentNavigations = 0;
    page.on("request", (request) => {
      if (request.isNavigationRequest()) documentNavigations += 1;
    });
    let environmentRequests = 0;
    let releaseEnvironment = (): void => undefined;
    const environmentGate = new Promise<void>((resolve) => {
      releaseEnvironment = resolve;
    });
    const environmentRoute = /\/\?page=environment$/;
    await page.route(environmentRoute, async (route) => {
      environmentRequests += 1;
      await environmentGate;
      if (route.request().failure() === null) await route.continue();
    });

    try {
      await page.evaluate(`
        document.querySelector('a[href="/?page=environment"]').click();
      `);
      await expect.poll(() => environmentRequests).toBe(1);
      // The outgoing pane stays mounted while the request is in flight, so the
      // webview never unloads and exposes the host surface.
      await expect(page.locator("#radius-main-content")).toHaveAttribute(
        "aria-busy",
        "true"
      );
      await expect(page.locator("#graph-page-content")).toBeVisible();
      await expect(page.locator("#env-subtabs")).toHaveCount(0);
      await page.evaluate(`
        document.querySelector('a[href="/?page=deploying"]').click();
      `);
      await expect(page).toHaveURL(/page=deploying/);
      await expect(page.locator("#deploy-table-body")).toBeVisible();
    } finally {
      releaseEnvironment();
    }
    await page.unroute(environmentRoute);

    const panes = [
      ["environment", "Environments"],
      ["deploying", "Deployments"],
      ["graph", "Applications"]
    ] as const;

    for (const [canvasPage, linkName] of panes) {
      await page.getByRole("link", { name: linkName }).click();
      await expect(page).toHaveURL(new RegExp(`page=${canvasPage}`));
      await expect(page.locator("html")).toHaveCSS(
        "background-color",
        "rgb(13, 17, 23)"
      );
      await expect(page.locator("body")).toHaveCSS(
        "background-color",
        "rgb(13, 17, 23)"
      );
    }
    const backPanes = [
      ["deploying", "#deploy-table-body"],
      ["environment", "#env-subtabs"],
      ["deploying", "#deploy-table-body"],
      ["graph", "#graph-page-content"]
    ] as const;
    for (const [canvasPage, selector] of backPanes) {
      await page.goBack();
      await expect(page).toHaveURL(new RegExp(`page=${canvasPage}`));
      await expect(page.locator(selector)).toBeVisible();
      await expect(page.locator("html")).toHaveCSS(
        "background-color",
        "rgb(13, 17, 23)"
      );
    }
    expect(documentNavigations).toBe(0);
  });

  test("swaps sub-tabs in place and preserves keyboard-only graph focus", async ({
    page,
    canvas
  }) => {
    await gotoCanvas(page, canvas, "graph");
    let documentNavigations = 0;
    page.on("request", (request) => {
      if (request.isNavigationRequest()) documentNavigations += 1;
    });

    await page.getByRole("link", { name: "Environments" }).first().click();
    await expect(page.locator("#env-subtabs")).toBeVisible();
    await expect(page).toHaveTitle(/Environments/);

    const subtabs = page.locator("#env-subtabs");
    await subtabs.getByRole("link", { name: "Credentials" }).click();
    await expect(page).toHaveURL(/page=credentials/);
    await expect(page.locator("#cred-table-body")).toBeVisible();
    await expect(subtabs.locator("a.rad-subtab--active")).toHaveText(
      "Credentials"
    );
    await expect(page.locator("#graph-page-content")).toHaveCount(0);

    await page.getByRole("link", { name: "Applications" }).click();
    await expect(page.locator("#graph-nav")).toBeVisible();

    // Graph sub-tabs carry data-radius-graph-page and stay owned by the graph
    // navigator, so pane navigation must not also handle the click.
    const planned = page.locator(
      '#graph-nav a[data-radius-graph-page="planned"]'
    );
    await planned.click();
    await expect(page).toHaveURL(/page=planned/);
    await expect(page.locator("#graph-page-content")).toBeVisible();
    await expect(page.locator("#graph-nav a.rad-subtab--active")).toHaveText(
      "Planned"
    );
    await expect(planned).not.toBeFocused();

    const modeled = page.locator(
      '#graph-nav a[data-radius-graph-page="graph"]'
    );
    await modeled.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/page=graph/);
    await expect(modeled).toBeFocused();

    expect(documentNavigations).toBe(0);
  });

  test("ignores a click on the pane already on screen", async ({
    page,
    canvas
  }) => {
    await gotoCanvas(page, canvas, "graph");
    let documentNavigations = 0;
    page.on("request", (request) => {
      if (request.isNavigationRequest()) documentNavigations += 1;
    });

    await page.getByRole("link", { name: "Environments" }).first().click();
    await expect(page.locator("#env-subtabs")).toBeVisible();
    const paneRequests = () =>
      canvas.requests.filter((request) => request.path.includes("environment"))
        .length;
    const before = paneRequests();

    await page.getByRole("link", { name: "Environments" }).first().click();
    await expect(page).toHaveURL(/page=environment/);
    await expect(page.locator("#radius-main-content")).not.toHaveAttribute(
      "aria-busy",
      "true"
    );
    expect(paneRequests()).toBe(before);

    // The skipped click pushed no history entry, so Back lands on the graph.
    await page.goBack();
    await expect(page).toHaveURL(/page=graph/);
    await expect(page.locator("#graph-page-content")).toBeVisible();
    expect(documentNavigations).toBe(0);
  });

  test("opens node details from the card by keyboard and returns focus when the panel closes", async ({
    page,
    canvas
  }) => {
    await gotoCanvas(page, canvas, "graph");
    await page.selectOption("#graph-branch", WORKTREE_BRANCH);
    await expect(page.locator(".rad-node")).toHaveCount(3);

    const panel = page.locator("[data-radius-details]");
    await expect(panel).toBeHidden();

    const webCard = page
      .locator(".rad-node")
      .filter({ hasText: "web" })
      .first();
    const details = webCard.getByRole("button", { name: "Show details" });
    await details.focus();
    await expect(details).toBeFocused();
    await page.keyboard.press("Enter");

    await expect(panel).toBeVisible();
    await expect(
      panel.getByRole("link", { name: "View source code" })
    ).toHaveCount(1);
    await expect(
      panel.getByRole("link", { name: "demo-cluster in Azure portal" })
    ).toHaveAttribute("href", /portal\.azure\.com/);
    await expect(details).toBeFocused();

    // Clicking the empty pane closes the panel and hands focus back to the
    // control the keyboard user opened it from.
    await page.locator("#graph-container").click({ position: { x: 4, y: 4 } });
    await expect(panel).toBeHidden();
    await expect(details).toBeFocused();
    await expectNoWcagViolations(page);
  });

  test("dismisses the node menu when the same node is clicked again", async ({
    page,
    canvas
  }) => {
    await gotoCanvas(page, canvas, "graph");
    await page.selectOption("#graph-branch", WORKTREE_BRANCH);
    await expect(page.locator(".rad-node")).toHaveCount(3);

    const panel = page.locator("[data-radius-details]");
    await expect(panel).toBeHidden();

    const title = page
      .locator(".rad-node")
      .filter({ hasText: "web" })
      .first()
      .locator(".rad-node__title");

    await title.click();
    await expect(panel).toBeVisible();

    // The node that opened the menu dismisses it, like any other click outside.
    await title.click();
    await expect(panel).toBeHidden();

    // A further click re-opens it, so the node keeps normal toggle behavior.
    await title.click();
    await expect(panel).toBeVisible();
  });

  test("opens a node source reference through the real open-source route instead of leaving the workspace @safety", async ({
    page,
    canvas
  }) => {
    await gotoCanvas(page, canvas, "graph");
    await page.selectOption("#graph-branch", WORKTREE_BRANCH);
    await expect(page.locator(".rad-node")).toHaveCount(3);

    const webCard = page
      .locator(".rad-node")
      .filter({ hasText: "web" })
      .first();
    const sourceLink = webCard.getByRole("link", { name: "View source code" });
    await expect(sourceLink).toHaveAttribute(
      "href",
      `https://github.com/${REPOSITORY}/blob/${WORKTREE_BRANCH}/${SOURCE_FILE}#L${SOURCE_LINE}`
    );

    await sourceLink.focus();
    await expect(sourceLink).toBeFocused();
    await page.keyboard.press("Enter");

    await expect
      .poll(() => bodyFor(canvas, "/api/open-source"))
      .toEqual({ path: SOURCE_FILE, line: SOURCE_LINE });
    // The click is handled in-canvas, so the page must not navigate away.
    await expect(page.locator(".rad-node")).toHaveCount(3);
  });

  test("routes each graph diff source link by the branch that node lives on @safety", async ({
    page,
    canvas
  }) => {
    // The worktree is checked out on the head branch, so a head-side node must
    // reach the real open-source route while a removed node -- whose file lives
    // on the base branch and may not exist locally at all -- stays external.
    await canvas.seedState({
      ...baseCanvasState(canvas.workspacePath),
      diffTargetRepo: REPOSITORY,
      diffBase: DIFF_BASE_BRANCH,
      diffHead: WORKTREE_BRANCH,
      branches: [DIFF_BASE_BRANCH, WORKTREE_BRANCH],
      diffResources: [
        {
          id: "app/web",
          name: "web",
          type: "Radius.Compute/containers",
          codeReference: `${SOURCE_FILE}#L${SOURCE_LINE}`,
          diffStatus: "added"
        },
        {
          id: "app/old-worker",
          name: "old-worker",
          type: "Radius.Compute/containers",
          codeReference: `${REMOVED_SOURCE_FILE}#L${SOURCE_LINE}`,
          diffStatus: "removed"
        }
      ]
    });
    await gotoCanvas(page, canvas, "graph-diff");
    await expect(page.locator(".rad-node")).toHaveCount(2);

    const removedLink = page
      .locator(".rad-node")
      .filter({ hasText: "old-worker" })
      .first()
      .getByRole("link", { name: "View source code" });
    await expect(removedLink).toHaveAttribute(
      "href",
      `https://github.com/${REPOSITORY}/blob/${DIFF_BASE_BRANCH}/${REMOVED_SOURCE_FILE}#L${SOURCE_LINE}`
    );
    // A remote link is a real target="_blank" anchor the host opens.
    await expect(removedLink).toHaveAttribute("target", "_blank");

    const headLink = page
      .locator(".rad-node")
      .filter({ hasText: "web" })
      .first()
      .getByRole("link", { name: "View source code" });
    await expect(headLink).not.toHaveAttribute("target", "_blank");

    // Activating the remote link is deliberately not exercised here: it is a real
    // target="_blank" anchor, so the host would open github.com and the harness
    // must stay offline. The component suite clicks it against the real DOM and
    // asserts it reaches openExternal rather than the workspace opener.
    expect(bodyFor(canvas, "/api/open-source")).toBeUndefined();

    await headLink.focus();
    await expect(headLink).toBeFocused();
    await page.keyboard.press("Enter");

    await expect
      .poll(() => bodyFor(canvas, "/api/open-source"))
      .toEqual({ path: SOURCE_FILE, line: SOURCE_LINE });
    await expect(page.locator(".rad-node")).toHaveCount(2);
  });

  test("does not let a late real graph response mutate a page that was already torn down @safety", async ({
    page,
    canvas
  }) => {
    const releaseResponse: { current: (() => void) | null } = { current: null };
    let requestStarted = false;
    await page.route("**/api/load-graph", async (route) => {
      requestStarted = true;
      await new Promise<void>((resolve) => {
        releaseResponse.current = resolve;
      });

      await route.continue();
    });

    await gotoCanvas(page, canvas, "graph");
    await page.getByLabel("Branch").selectOption(WORKTREE_BRANCH);
    await expect.poll(() => requestStarted).toBe(true);

    await gotoCanvas(page, canvas, "credentials");
    const releaseLateGraphResponse = releaseResponse.current;
    if (releaseLateGraphResponse) releaseLateGraphResponse();

    await expect(page).toHaveURL(/page=credentials/);
    await expect(page.locator("#cred-landing")).toBeVisible();
    await expect(page.locator("body")).not.toContainText(
      "Application graph ready"
    );
  });

  test("cancels an in-flight graph when the branch selection changes @safety", async ({
    page,
    canvas
  }) => {
    let releaseFirst: (() => void) | undefined;
    const branches: string[] = [];
    await page.route("**/api/load-graph", async (route) => {
      const body = route.request().postDataJSON() as { branch?: string };
      branches.push(body.branch || "");
      if (branches.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        await route.abort().catch(() => undefined);
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ resources: [] })
      });
    });

    await gotoCanvas(page, canvas, "graph");
    await expect.poll(() => branches).toEqual([WORKTREE_BRANCH]);
    await page.getByLabel("Branch").selectOption("release");

    await expect.poll(() => branches).toEqual([WORKTREE_BRANCH, "release"]);
    await expect(
      page.locator("#graph-status, #graph-refresh-status")
    ).toContainText("Application graph ready");
    releaseFirst?.();
  });

  test("loads the graph from a renamed real worktree branch", async ({
    page,
    canvas
  }) => {
    const renamedBranch = "renamed-worktree";
    canvas.renameWorkspaceBranch(renamedBranch);
    expect(canvas.currentWorkspaceBranch()).toBe(renamedBranch);

    const response = await fetch(`${canvas.baseUrl}/api/load-graph`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        repo: REPOSITORY,
        branch: WORKTREE_BRANCH,
        followWorkspaceBranch: true,
        restartWait: true
      })
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      resolvedBranch: renamedBranch,
      fromWorkspace: true
    });

    await gotoCanvas(page, canvas, "graph");

    await expect(page.getByLabel("Branch")).toHaveValue(renamedBranch);
    await expect(
      page.locator("#graph-status, #graph-refresh-status")
    ).toContainText("Application graph ready");
  });

  test("refreshes an open graph after the workspace model is regenerated", async ({
    page,
    canvas
  }) => {
    let graphRequests = 0;
    await page.route("**/api/load-graph", async (route) => {
      graphRequests++;
      if (graphRequests === 1) {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          resources: [
            {
              id: "app/regenerated",
              name: "regenerated",
              type: "Radius.Compute/containers",
              connections: [],
              outputResources: []
            }
          ],
          fromWorkspace: true
        })
      });
    });

    await gotoCanvas(page, canvas, "graph");
    await expect(
      page.locator("#graph-status, #graph-refresh-status")
    ).toContainText("Application graph ready", { timeout: 15_000 });

    await fs.appendFile(
      path.join(canvas.workspacePath, ".radius", "app.bicep"),
      "\n// regenerated model\n",
      "utf8"
    );
    await expect
      .poll(async () => {
        await page.evaluate("window.dispatchEvent(new Event('focus'))");
        return graphRequests;
      })
      .toBe(2);
    await expect(page.locator(".rad-node")).toHaveCount(1);
    await expect(page.locator(".rad-node")).toContainText("regenerated");
  });

  test("reloads the graph when the server canonicalizes its branch", async ({
    page,
    canvas
  }) => {
    let requests = 0;
    await page.route("**/api/load-graph", async (route) => {
      requests++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          resources: [],
          ...(requests === 1 ? { resolvedBranch: "renamed-worktree" } : {})
        })
      });
    });

    await gotoCanvas(page, canvas, "graph");

    await expect.poll(() => requests).toBeGreaterThanOrEqual(2);
    await expect(
      page.locator("#graph-status, #graph-refresh-status")
    ).toContainText("Application graph ready");
  });

  test("shows the usable graph and its save warning after reload @safety", async ({
    page,
    canvas
  }) => {
    const destination = path.join(
      canvas.workspacePath,
      ".radius",
      "app-graph.json"
    );
    await fs.rm(destination, { force: true });
    await fs.mkdir(destination);
    try {
      await gotoCanvas(page, canvas, "graph");
      const warning = page.locator("#graph-save-warning");
      const plan = page.getByRole("button", { name: "Plan Deployment" });
      await expect(warning).toHaveRole("status");
      await expect(warning).toContainText("saved app-graph.json may be stale");
      await expect(plan).toBeEnabled();
      await page.reload();
      await expect(warning).toContainText("saved app-graph.json may be stale");
      // The persisted warning is visible before the browser refresh completes.
      await expect(page.locator("#graph-refresh-status")).toHaveText(
        "Application graph ready."
      );
      await expect(plan).toBeEnabled();
      await expectNoWcagViolations(page);
    } finally {
      await fs.rmdir(destination);
    }
  });

  test("offers Generate model instead of starting modeling for a branch with no model @safety", async ({
    page,
    canvas
  }) => {
    await fs.unlink(path.join(canvas.workspacePath, ".radius", "app.bicep"));
    await fs.writeFile(
      path.join(canvas.workspacePath, "Dockerfile"),
      "FROM scratch\n"
    );
    const requests: { userRequested?: boolean }[] = [];
    canvas.setAppBicepHandoff(async ({ userRequested, freshnessOnly }) => {
      if (!freshnessOnly) requests.push({ userRequested });
    });
    try {
      await gotoCanvas(page, canvas, "graph");
      await expect(page.locator("#graph-status")).toHaveText(
        `No application model exists for ${REPOSITORY} on branch ${WORKTREE_BRANCH}. Select Generate model to create one with Copilot.`
      );
      const generate = page.getByRole("button", {
        name: "Generate model",
        exact: true
      });
      await expect(generate).toBeEnabled();
      await page.reload();
      await expect(generate).toBeVisible();
      expect(requests).toEqual([]);
      await expectNoWcagViolations(page);

      // Keyboard only: reach Generate model with Tab and activate it.
      for (let tab = 0; tab < 24; tab++) {
        await page.keyboard.press("Tab");
        if (
          await generate.evaluate(
            (element) => element === document.activeElement
          )
        )
          break;
      }
      await expect(generate).toBeFocused();
      await page.keyboard.press("Enter");
      await expect.poll(() => requests).toEqual([{ userRequested: true }]);
      await expect(page.locator("#graph-status")).toContainText(
        "Copilot is generating"
      );
    } finally {
      canvas.setAppBicepHandoff(null);
    }
  });

  test("offers Generate model on the Planned view and starts modeling from the keyboard @safety", async ({
    page,
    canvas
  }) => {
    await fs.unlink(path.join(canvas.workspacePath, ".radius", "app.bicep"));
    await fs.writeFile(
      path.join(canvas.workspacePath, "Dockerfile"),
      "FROM scratch\n"
    );
    await page.route("**/api/list-environments?**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          environments: [
            { name: "first", provider: "azure", status: "success" }
          ]
        })
      });
    });
    canvas.entry.state.plannedEnvironment = "first";
    const requests: { userRequested?: boolean }[] = [];
    canvas.setAppBicepHandoff(async ({ userRequested, freshnessOnly }) => {
      if (!freshnessOnly) requests.push({ userRequested });
    });
    try {
      await gotoCanvas(page, canvas, "planned");
      await expect(page.locator("#plan-status")).toHaveText(
        `No application model exists for ${REPOSITORY} on branch ${WORKTREE_BRANCH}. Select Generate model to create one with Copilot.`
      );
      const generate = page.getByRole("button", {
        name: "Generate model",
        exact: true
      });
      await expect(generate).toBeEnabled();
      expect(requests).toEqual([]);
      await expectNoWcagViolations(page);

      for (let tab = 0; tab < 24; tab++) {
        await page.keyboard.press("Tab");
        if (
          await generate.evaluate(
            (element) => element === document.activeElement
          )
        )
          break;
      }
      await expect(generate).toBeFocused();
      await page.keyboard.press("Enter");
      await expect.poll(() => requests).toEqual([{ userRequested: true }]);
      await expect(page.locator("#plan-status")).toContainText(
        "Copilot is generating"
      );
    } finally {
      canvas.setAppBicepHandoff(null);
    }
  });

  test("renders a model saved from chat while Generate model is offered @safety", async ({
    page,
    canvas
  }) => {
    const model = path.join(canvas.workspacePath, ".radius", "app.bicep");
    const saved = await fs.readFile(model, "utf8");
    await fs.unlink(model);
    await fs.writeFile(
      path.join(canvas.workspacePath, "Dockerfile"),
      "FROM scratch\n"
    );
    // A rendered model still gets its drift check; only authoring counts.
    let handoffs = 0;
    canvas.setAppBicepHandoff(async ({ freshnessOnly }) => {
      if (!freshnessOnly) handoffs++;
    });
    try {
      await page.clock.install();
      await gotoCanvas(page, canvas, "graph");
      await expect(
        page.getByRole("button", { name: "Generate model", exact: true })
      ).toBeVisible();

      await fs.writeFile(model, saved);
      await page.clock.fastForward(10_000);

      await expect(
        page.locator("#graph-refresh-status, #graph-status")
      ).toHaveText("Application graph ready.");
      await expect(
        page.getByRole("button", { name: "Generate model", exact: true })
      ).toHaveCount(0);
      expect(handoffs).toBe(0);
    } finally {
      canvas.setAppBicepHandoff(null);
    }
  });

  test("announces a rejected modeling handoff without waiting for authoring timeout @safety", async ({
    page,
    canvas
  }) => {
    await fs.unlink(path.join(canvas.workspacePath, ".radius", "app.bicep"));
    await fs.writeFile(
      path.join(canvas.workspacePath, "Dockerfile"),
      "FROM scratch\n"
    );
    canvas.setAppBicepHandoff(async () => {
      throw new Error("The workspace application model origin is unreadable.");
    });
    try {
      await gotoCanvas(page, canvas, "graph");
      await page
        .getByRole("button", { name: "Generate model", exact: true })
        .click();
      await expect(page.getByRole("alert")).toContainText(
        "The workspace application model origin is unreadable."
      );
      await expectNoWcagViolations(page);
    } finally {
      canvas.setAppBicepHandoff(null);
    }
  });

  test("names the empty model and only retries after the file is removed @safety", async ({
    page,
    canvas
  }) => {
    const model = path.join(canvas.workspacePath, ".radius", "app.bicep");
    const target = `${REPOSITORY}::${WORKTREE_BRANCH}`;
    await fs.writeFile(model, " \n");
    await fs.writeFile(
      path.join(canvas.workspacePath, "Dockerfile"),
      "FROM scratch\n"
    );
    Object.assign(canvas.entry.state, {
      appModelAttemptTokens: { [target]: "blank-attempt" },
      appModelFailures: {
        [target]: {
          attemptToken: "blank-attempt",
          error: "The service configuration did not specify a listening port."
        }
      }
    });
    const refresh = page.getByRole("button", { name: "Refresh", exact: true });
    const status = page.getByRole("alert");
    const message =
      "Model generation failed and left .radius/app.bicep empty. Fix or remove the file, then select Refresh. Diagnostic: The service configuration did not specify a listening port.";
    let handoffs = 0;
    canvas.setAppBicepHandoff(async () => {
      handoffs++;
    });
    try {
      await gotoCanvas(page, canvas, "graph");
      await expect(status).toHaveText(message);
      await refresh.click();
      await expect(status).toHaveText(message);
      expect(handoffs).toBe(0);
      await fs.unlink(model);
      await refresh.click();
      await expect.poll(() => handoffs).toBe(1);
    } finally {
      canvas.setAppBicepHandoff(null);
    }
  });

  test("keeps a modeling failure on reload and retries once after a saved source edit @safety", async ({
    page,
    canvas
  }, testInfo) => {
    await fs.unlink(path.join(canvas.workspacePath, ".radius", "app.bicep"));
    await fs.writeFile(
      path.join(canvas.workspacePath, "Dockerfile"),
      "FROM scratch\n"
    );
    const target = `${REPOSITORY}::${WORKTREE_BRANCH}`;
    const revision = await workspaceSourceRevision(canvas.workspacePath);
    Object.assign(canvas.entry.state, {
      appModelAttemptTokens: { [target]: "failed-attempt" },
      appModelFailures: {
        [target]: {
          attemptToken: "failed-attempt",
          error: "The configured Recipe rejects the required credential shape.",
          sourceRevision: revision
        }
      }
    });
    let handoffs = 0;
    canvas.setAppBicepHandoff(async ({ state }) => {
      if (state !== canvas.entry.state)
        throw new Error("Unexpected handoff instance");
      handoffs++;
      const attemptToken = `retry-${handoffs}`;
      state.appModelAttemptTokens ??= {};
      state.appModelFailures ??= {};
      state.appModelAttemptTokens[target] = attemptToken;
      state.appModelFailures[target] = {
        attemptToken,
        error: "The configured Recipe still rejects the credential shape.",
        sourceRevision: await workspaceSourceRevision(canvas.workspacePath)
      };
    });
    const status = page.getByRole("alert");
    try {
      await gotoCanvas(page, canvas, "graph");
      await expect(status).toContainText("Application model generation failed");
      await expect(status).toContainText("A change to saved source files");
      await page.screenshot({ path: testInfo.outputPath("after.png") });
      await testInfo.attach("modeling-failure-warning", {
        path: testInfo.outputPath("after.png"),
        contentType: "image/png"
      });
      for (let reload = 0; reload < 2; reload++) {
        await page.reload();
        await expect(status).toContainText(
          "Application model generation failed"
        );
      }
      expect(handoffs).toBe(0);

      await fs.appendFile(
        path.join(canvas.workspacePath, SOURCE_FILE),
        "// saved edit\n"
      );
      await page.reload();
      // The saved edit lifts the failure, but modeling waits for the user.
      const generate = page.getByRole("button", {
        name: "Generate model",
        exact: true
      });
      await expect(page.locator("#graph-status")).toContainText(
        "No application model exists"
      );
      expect(handoffs).toBe(0);
      await generate.click();
      await expect.poll(() => handoffs).toBe(1);
      await expect
        .poll(
          () => canvas.entry.state.appModelFailures?.[target]?.sourceRevision
        )
        .toBe(await workspaceSourceRevision(canvas.workspacePath));
      await page.reload();
      await expect(status).toContainText("still rejects");
      expect(handoffs).toBe(1);
      await page.reload();
      await expect(status).toContainText("still rejects");
      expect(handoffs).toBe(1);
      const refresh = page.getByRole("button", {
        name: "Refresh",
        exact: true
      });
      await expectNoWcagViolations(page);
      for (let tab = 0; tab < 24; tab++) {
        await page.keyboard.press("Tab");
        if (
          await refresh.evaluate(
            (element) => element === document.activeElement
          )
        )
          break;
      }
      await expect(refresh).toBeFocused();
      await page.keyboard.press("Enter");
      await expect.poll(() => handoffs).toBe(2);
      await page.reload();
      await expect(status).toContainText("still rejects");
      expect(handoffs).toBe(2);
      await expectNoWcagViolations(page);
    } finally {
      canvas.setAppBicepHandoff(null);
    }
  });

  test("retries planned modeling only after the selected environment changes @safety", async ({
    page,
    canvas
  }) => {
    await fs.unlink(path.join(canvas.workspacePath, ".radius", "app.bicep"));
    await fs.writeFile(
      path.join(canvas.workspacePath, "Dockerfile"),
      "FROM scratch\n"
    );
    await page.route("**/api/list-environments?**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          environments: [
            { name: "first", provider: "azure", status: "success" },
            { name: "second", provider: "azure", status: "success" }
          ]
        })
      });
    });
    const target = `${REPOSITORY}::${WORKTREE_BRANCH}`;
    Object.assign(canvas.entry.state, {
      plannedEnvironment: "first",
      appModelAttemptTokens: { [target]: "failed-attempt" },
      appModelFailures: {
        [target]: {
          attemptToken: "failed-attempt",
          error: "Recipe unavailable for first.",
          sourceRevision: await workspaceSourceRevision(canvas.workspacePath),
          environmentKey: '["azure","first"]'
        }
      }
    });
    const handoffs: string[] = [];
    canvas.setAppBicepHandoff(async ({ state, environmentKey }) => {
      if (!state || !environmentKey)
        throw new Error("Missing attempted environment");
      handoffs.push(environmentKey);
      const attemptToken = `retry-${handoffs.length}`;
      state.appModelAttemptTokens = { [target]: attemptToken };
      state.appModelFailures = {
        [target]: {
          attemptToken,
          error: "Recipe unavailable for second.",
          sourceRevision: await workspaceSourceRevision(canvas.workspacePath),
          environmentKey
        }
      };
    });
    try {
      await gotoCanvas(page, canvas, "planned");
      const alert = page.getByRole("alert");
      await expect(alert).toContainText("Recipe unavailable for first.");
      await page.reload();
      await expect(alert).toContainText("Recipe unavailable for first.");
      expect(handoffs).toEqual([]);
      await page.locator("#planned-env").selectOption("second");
      await expect(page.locator("#plan-status")).toContainText(
        "No application model exists"
      );
      expect(handoffs).toEqual([]);
      await page
        .getByRole("button", { name: "Generate model", exact: true })
        .click();
      await expect.poll(() => handoffs).toEqual(['["azure","second"]']);
      await page.reload();
      await expect(alert).toContainText("Recipe unavailable for second.");
      expect(handoffs).toEqual(['["azure","second"]']);
    } finally {
      canvas.setAppBicepHandoff(null);
    }
  });

  for (const [view, route] of [
    ["graph", "/api/load-graph"],
    ["planned", "/api/plan-graph"],
    ["graph-diff", "/api/diff-branches"]
  ] as const) {
    test(`retries ${view} only from explicit Refresh and restores keyboard focus after errors @safety`, async ({
      page,
      canvas
    }) => {
      const requests: Record<string, unknown>[] = [];
      let release: (() => void) | undefined;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      let explicitRequests = 0;
      await page.route(`**${route}`, async (request) => {
        const body: Record<string, unknown> = request.request().postDataJSON();
        requests.push(body);
        if (body.retryModeling === true) {
          explicitRequests++;
          if (explicitRequests === 1) await pending;
          if (explicitRequests === 2) {
            await request.abort("failed");
            return;
          }
        }
        await request.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            modelingFailed: true,
            appModelAuthoringFailed: true,
            error: "Recipe unavailable. Click Refresh to retry."
          })
        });
      });
      try {
        await gotoCanvas(page, canvas, view);
        const refresh = page.getByRole("button", {
          name: "Refresh",
          exact: true
        });
        await expect(refresh).toBeVisible();
        await expect(refresh).toHaveId(
          view === "graph" ? "deploy-app-btn"
          : view === "planned" ? "plan-btn"
          : "modeling-refresh"
        );
        expect(
          requests.every((request) => request.retryModeling !== true)
        ).toBe(true);
        await expectNoWcagViolations(page);
        for (let tab = 0; tab < 24; tab++) {
          await page.keyboard.press("Tab");
          if (
            await refresh.evaluate(
              (element) => element === document.activeElement
            )
          )
            break;
        }
        await expect(refresh).toBeFocused();
        await page.keyboard.press("Enter");
        // The diff hides its separate Refresh until a request fails; the graph
        // pages keep their primary button in place and disable it instead.
        if (view === "graph-diff") {
          await expect(page.locator("#modeling-refresh")).toBeHidden();
        } else {
          await expect(refresh).toBeDisabled();
        }
        await expectNoWcagViolations(page);
        release?.();
        await expect(refresh).toBeEnabled();
        await expect(refresh).toBeFocused();
        expect(explicitRequests).toBe(1);
        await page.keyboard.press("Enter");
        await expect.poll(() => explicitRequests).toBe(2);
        await expect(refresh).toBeEnabled();
        await expect(refresh).toBeFocused();
        await expectNoWcagViolations(page);
        await page.reload();
        await expect(refresh).toBeVisible();
        expect(explicitRequests).toBe(2);
        expect(requests.at(-1)).not.toHaveProperty("retryModeling");
      } finally {
        release?.();
      }
    });
  }

  for (const [view, route, statusSelector] of [
    ["graph", "load-graph", "#graph-status, #graph-refresh-status"],
    ["planned", "plan-graph", "#plan-status"]
  ] as const) {
    test(`retains the ${view} graph and offers Refresh after authoring stops @safety`, async ({
      page,
      canvas
    }) => {
      const resources = [
        { id: "app/web", name: "web", type: "Radius.Compute/containers" }
      ];
      await canvas.seedState({
        ...baseCanvasState(canvas.workspacePath),
        ...(view === "graph" ?
          { graphLoaded: true, graphResources: resources }
        : {
            plannedRepo: REPOSITORY,
            plannedProvider: "azure",
            plannedBranch: WORKTREE_BRANCH,
            plannedEnvironment: "fixture-environment",
            plannedFromWorkspace: true,
            plannedResources: resources
          })
      });
      const stopped =
        "Application modeling stopped. Select Refresh to try again.";
      await page.route(`**/api/${route}`, (request) =>
        request.fulfill({
          json: {
            ...(view === "graph" ? { resources } : { refreshed: true }),
            authoringStopped: stopped
          }
        })
      );
      await gotoCanvas(page, canvas, view);
      await expect(page.getByText(stopped, { exact: true })).toBeVisible();
      await expect(page.locator(".rad-node__title")).toHaveText("web");
      await expect(
        page.getByRole("button", { name: "Refresh", exact: true })
      ).toBeEnabled();
    });

    test(`stops ${view} modeling polls and offers Refresh after cancellation @safety`, async ({
      page,
      canvas
    }) => {
      await page.clock.install();
      const requests: Record<string, unknown>[] = [];
      const stopped =
        "Application modeling stopped. Select Refresh to try again.";
      await page.route(`**/api/${route}`, async (request) => {
        requests.push(request.request().postDataJSON());
        await request.fulfill({
          json:
            requests.length === 2 ?
              {
                modelingFailed: true,
                error: stopped,
                authoringStopped: stopped
              }
            : { needsAppBicep: true }
        });
      });
      await gotoCanvas(page, canvas, view);
      const status = page.locator(statusSelector);
      await expect(status).toContainText("Copilot is generating");
      await page.clock.fastForward(10_000);
      const refresh = page.getByRole("button", {
        name: "Refresh",
        exact: true
      });
      await expect(page.getByText(stopped, { exact: true })).toBeVisible();
      await expect(refresh).toBeEnabled();
      await page.clock.fastForward(60_000);
      expect(requests).toHaveLength(2);
      await refresh.click();
      await expect.poll(() => requests.length).toBe(3);
      expect(requests[2]).toMatchObject({ retryModeling: true });
    });
  }

  test("keeps a cached Planned graph through a cancelled missing-model rebuild @safety", async ({
    page,
    canvas
  }) => {
    await page.clock.install();
    await canvas.seedState({
      ...baseCanvasState(canvas.workspacePath),
      plannedRepo: REPOSITORY,
      plannedProvider: "azure",
      plannedBranch: WORKTREE_BRANCH,
      plannedEnvironment: "fixture-environment",
      plannedFromWorkspace: true,
      plannedResources: [
        { id: "app/web", name: "web", type: "Radius.Compute/containers" }
      ]
    });
    const requests: Record<string, unknown>[] = [];
    const stopped =
      "Application modeling stopped. Select Refresh to try again.";
    await page.route("**/api/plan-graph", async (route) => {
      requests.push(route.request().postDataJSON());
      await route.fulfill({
        json:
          requests.length === 2 ?
            { modelingFailed: true, error: stopped, authoringStopped: stopped }
          : { needsAppBicep: true }
      });
    });
    await gotoCanvas(page, canvas, "planned");
    const node = page.locator(".rad-node__title");
    await expect(node).toHaveText("web");
    await expect(page.locator("#plan-status")).toContainText(
      "Copilot is generating"
    );
    await page.clock.fastForward(PLAN_RETRY_MS);
    await expect(page.getByText(stopped, { exact: true })).toBeVisible();
    await expect(node).toHaveText("web");
    await page.clock.fastForward(PLAN_RETRY_MS * 2);
    expect(requests).toHaveLength(2);
    const refresh = page.getByRole("button", { name: "Refresh", exact: true });
    await refresh.focus();
    await page.keyboard.press("Enter");
    await expect
      .poll(() => requests[2])
      .toMatchObject({ refresh: true, retryModeling: true });
    await expect(node).toHaveText("web");
  });

  test("keeps the modeling status stable while the graph automatically polls", async ({
    page,
    canvas
  }) => {
    await page.clock.install();
    let requests = 0;
    let releaseRetry: (() => void) | undefined;
    await page.route("**/api/load-graph", async (route) => {
      requests++;
      if (requests > 1) {
        await new Promise<void>((resolve) => {
          releaseRetry = resolve;
        });
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ needsAppBicep: true })
      });
    });

    await gotoCanvas(page, canvas, "graph");
    const status = page.locator("#graph-status, #graph-refresh-status");
    await expect(status).toContainText(
      "Copilot is generating .radius/app.bicep"
    );
    const stableMessage = await status.textContent();

    await page.clock.fastForward(10_000);
    await expect.poll(() => requests).toBe(2);
    await expect(status).toHaveText(stableMessage ?? "");

    releaseRetry?.();
  });

  // The Modeled poll above proves `/api/load-graph` retries. Planned and Diff
  // each schedule their own retry from their own compiled entry bundle, so
  // neither is covered by that test: a broken timer or a mis-read payload in
  // either bundle would ship green. These two journeys close that gap by
  // driving the real browser code through wait, retry, and recovery.
  test("retries the planned graph in the real browser until the model appears", async ({
    page,
    canvas
  }) => {
    await page.clock.install();
    let requests = 0;
    await page.route("**/api/plan-graph", async (route) => {
      requests++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        // The retry must observe a changed answer, so the second reply reports
        // a current model rather than repeating the wait.
        body: JSON.stringify(
          requests === 1 ? { needsAppBicep: true } : { refreshed: true }
        )
      });
    });

    await gotoCanvas(page, canvas, "planned");
    const status = page.locator("#plan-status");
    await expect(status).toContainText(
      "Copilot is generating .radius/app.bicep"
    );

    // Nothing announces the model's arrival, so only the scheduled retry can
    // move the page off the wait.
    await page.clock.fastForward(PLAN_RETRY_MS);
    await expect.poll(() => requests).toBe(2);
    await expect(status).toContainText("The planned deployment is current.");
  });

  test("retries the graph diff in the real browser until the model appears", async ({
    page,
    canvas
  }) => {
    await page.clock.install();
    let requests = 0;
    await page.route("**/api/diff-branches", async (route) => {
      requests++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(
          requests === 1 ? { needsAppBicep: true } : { refreshed: true }
        )
      });
    });

    await gotoCanvas(page, canvas, "graph-diff");
    const status = page.locator("#diff-status");
    await expect(status).toContainText(
      "Copilot is generating .radius/app.bicep"
    );

    await page.clock.fastForward(DIFF_RETRY_MS);
    await expect.poll(() => requests).toBe(2);
    await expect(status).toContainText("The graph comparison is current.");
  });

  test("stops the modeled graph after a terminal modeling refusal @safety", async ({
    page,
    canvas
  }) => {
    await canvas.seedState({
      ...baseCanvasState(canvas.workspacePath),
      graphLoaded: true,
      graphResources: [{ id: "app/web" }]
    });
    await page.clock.install();
    let requests = 0;
    const refusal = `${REPOSITORY} has no Dockerfile on ${WORKTREE_BRANCH}.`;
    await page.route("**/api/load-graph", async (route) => {
      requests++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          appBicepUnsupported: true,
          error: refusal
        })
      });
    });

    await gotoCanvas(page, canvas, "graph");

    await expect(page.locator("#graph-container .status.error")).toHaveText(
      `Unable to refresh the application graph: ${refusal}`
    );
    await expect(
      page.locator("#graph-container .status.error")
    ).toHaveAttribute("role", "alert");
    await expect(page.locator("#graph-refresh-status")).toBeHidden();
    await expect(page.locator("#graph-guidance")).toBeHidden();
    await expect(page.locator("#deploy-app-btn")).toHaveText("Refresh");
    await expect(page.locator("#deploy-app-btn")).toBeEnabled();
    await expect(page.locator("#modeling-refresh")).toBeHidden();
    await expect(page.locator("#progress-steps")).toHaveCount(0);
    await page.clock.fastForward(GRAPH_RETRY_MAX_MS * 2);
    expect(requests).toBe(1);
  });

  test("clears active modeled progress when a terminal refusal arrives @safety", async ({
    page,
    canvas
  }) => {
    await page.clock.install();
    let releaseRefusal!: () => void;
    const refusalGate = new Promise<void>((resolve) => {
      releaseRefusal = resolve;
    });
    let reportRequestReached!: () => void;
    const requestReached = new Promise<void>((resolve) => {
      reportRequestReached = resolve;
    });
    await page.route("**/api/load-graph", async (route) => {
      reportRequestReached();
      await refusalGate;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          appBicepUnsupported: true,
          error: `${REPOSITORY} has no Dockerfile on ${WORKTREE_BRANCH}.`
        })
      });
    });

    await gotoCanvas(page, canvas, "graph");
    await requestReached;
    await expect(page.locator("#graph-status")).toBeVisible();
    await expect(page.locator("#progress-steps")).toBeVisible();
    await expect(page.locator("#progress-steps")).toContainText(
      "Check for an application model"
    );

    releaseRefusal();
    await expect(page.locator("#graph-container .status.error")).toBeVisible();
    await expect(page.locator("#graph-status")).toBeHidden();
    await expect(page.locator("#progress-steps")).toHaveCount(0);
  });

  // The shipped panel titles are what the user reads while they wait, and a
  // bundling or wiring regression could leave the compiled Graph entry on the
  // old label with the unit tests still green. This drives the real modeled
  // Graph page across the boundary that selects the title — a progress stream
  // that begins by checking for an existing model and then reports
  // creating_model — and pins the visible text and the progress region's
  // accessible name in both states.
  test("retitles the modeled progress panel when the build starts creating a model", async ({
    page,
    canvas
  }) => {
    await page.route("**/api/load-graph", async () => {
      // Never fulfilled: the panel must stay up for the whole transition.
    });
    let creatingModel = false;
    await page.route("**/api/progress**", async (route) => {
      const events =
        creatingModel ?
          [
            {
              sequence: 1,
              stage: "checking_model",
              state: "succeeded",
              detail: "No application model exists yet."
            },
            {
              sequence: 2,
              stage: "creating_model",
              state: "running",
              detail: "Copilot is creating .radius/app.bicep."
            }
          ]
        : [
            {
              sequence: 1,
              stage: "checking_model",
              state: "running",
              detail: "Checking the selected branch for .radius/app.bicep."
            }
          ];
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          active: true,
          view: "graph",
          generation: 1,
          events
        })
      });
    });

    await gotoCanvas(page, canvas, "graph");

    const panel = page.locator(".rad-graph-progress");
    await expect(panel.locator(".rad-graph-progress__title")).toHaveText(
      "Loading the application graph"
    );
    // Resolved through the accessibility tree rather than the attribute, so
    // the region really is reachable under the name a screen reader announces.
    await expect(
      page.getByRole("region", { name: "Loading the application graph" })
    ).toBeVisible();
    await expect(page.locator("#progress-steps")).toContainText(
      "Check for an application model"
    );

    creatingModel = true;

    await expect(panel.locator(".rad-graph-progress__title")).toHaveText(
      "Generating the application graph"
    );
    await expect(
      page.getByRole("region", { name: "Generating the application graph" })
    ).toBeVisible();
    await expect(
      page.getByRole("region", { name: "Loading the application graph" })
    ).toHaveCount(0);
    await expect(page.locator("#progress-steps")).toContainText(
      "Create .radius/app.bicep"
    );
  });

  test("stops the planned graph after a terminal modeling refusal @safety", async ({
    page,
    canvas
  }) => {
    await page.clock.install();
    let requests = 0;
    const refusal = `${REPOSITORY} has no Dockerfile on ${WORKTREE_BRANCH}.`;
    await page.route("**/api/plan-graph", async (route) => {
      requests++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          appBicepUnsupported: true,
          error: refusal
        })
      });
    });

    await gotoCanvas(page, canvas, "planned");

    await expect(page.locator("#graph-container .status.error")).toHaveText(
      refusal
    );
    await expect(page.locator("#plan-status")).toBeHidden();
    await expect(page.locator("#plan-btn")).toHaveText("Refresh");
    await expect(page.locator("#plan-btn")).toBeEnabled();
    await expect(page.locator("#modeling-refresh")).toHaveCount(0);
    await expect(page.locator("#progress-steps")).toHaveCount(0);
    await page.clock.fastForward(PLAN_RETRY_MS * 2);
    expect(requests).toBe(1);
  });

  test("stops the graph diff and hides stale summaries after a terminal modeling refusal @safety", async ({
    page,
    canvas
  }) => {
    await canvas.seedState({
      ...baseCanvasState(canvas.workspacePath),
      diffTargetRepo: REPOSITORY,
      diffBase: DIFF_BASE_BRANCH,
      diffHead: WORKTREE_BRANCH,
      diffResources: [{ id: "app/web", diffStatus: "unchanged" }],
      branches: [DIFF_BASE_BRANCH, WORKTREE_BRANCH]
    });
    await page.clock.install();
    let requests = 0;
    const refusal = `${REPOSITORY} has no Dockerfile on ${WORKTREE_BRANCH}.`;
    await page.route("**/api/diff-branches", async (route) => {
      requests++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          appBicepUnsupported: true,
          error: refusal
        })
      });
    });

    await gotoCanvas(page, canvas, "graph-diff");

    await expect(page.locator("#graph-container .status.error")).toHaveText(
      refusal
    );
    await expect(page.locator("#diff-status")).toBeHidden();
    await expect(page.locator("#graph-diff-summary")).toBeHidden();
    await expect(page.locator("#diff-progress-steps")).toBeEmpty();
    await page.clock.fastForward(DIFF_RETRY_MS * 2);
    expect(requests).toBe(1);
  });

  // A retry that re-armed the expired wait would loop forever, so the request
  // that follows the wait must not ask the server to restart it.
  test("does not restart an expired model wait from a diff retry @safety", async ({
    page,
    canvas
  }) => {
    await page.clock.install();
    const restartFlags: unknown[] = [];
    await page.route("**/api/diff-branches", async (route) => {
      const body = route.request().postDataJSON() as { restartWait?: unknown };
      restartFlags.push(body.restartWait);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ needsAppBicep: true })
      });
    });

    await gotoCanvas(page, canvas, "graph-diff");
    await expect.poll(() => restartFlags.length).toBe(1);

    await page.clock.fastForward(DIFF_RETRY_MS);
    await expect.poll(() => restartFlags.length).toBe(2);
    expect(restartFlags).toEqual([true, false]);
  });

  test("reports GitHub account mismatch accessibly without leaking raw CLI output @safety", async ({
    page,
    canvas
  }) => {
    await canvas.seedState({
      ...baseCanvasState(canvas.workspacePath),
      ghCommandPresentation: {
        kind: "absolute",
        shell: "posix",
        executablePath: "/opt/User's $HOME; `tools`/gh",
        installationNote: "Install GitHub CLI system-wide."
      }
    });
    // No account can supply the workflow scope, so the injected token stays in
    // effect and the acting account is the one the warning must name.
    await canvas.setGitHubKeyringScopes(["repo"]);
    await gotoCanvas(page, canvas, "environment");
    await openEnvironmentWizard(page);

    const note = page.locator("#env-gh-identity-note");
    await expect(note).toBeVisible();
    await expect(note).toContainText("Additional GitHub access is required");
    await expect(page.locator("#env-gh-technical-details")).toContainText(
      "workflow: missing"
    );
    await expect(page.locator("#env-gh-technical-details")).toContainText(
      "packages: missing"
    );
    await expect(page.locator("body")).not.toContainText(PLACEHOLDER_SECRET);
    await expect(page.locator("#env-gh-account-button")).toHaveAccessibleName(
      "@acting-user"
    );
    await expectNoWcagViolations(page);

    // The fix is offered directly, not tucked inside the technical-details
    // disclosure, and it is reachable by keyboard.
    const repair = page.locator("#env-gh-repair");
    await expect(repair).toBeVisible();
    const literalCommand = "'/opt/User'\\''s $HOME; `tools`/gh' auth switch";
    await expect(repair).toContainText(literalCommand);
    await expect(note).toContainText("Install GitHub CLI system-wide.");
    const runButton = repair.getByRole("button", { name: COMMAND_RUN_LABEL });
    await expect(repair.getByRole("button", { name: "Copy" })).toBeVisible();
    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"]);
    await repair.getByRole("button", { name: "Copy" }).click();
    await expect(repair.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
      literalCommand
    );
    await runButton.focus();
    await expect(runButton).toBeFocused();
    await canvas.expectCliInvoked("gh");
  });

  test("surfaces escaped server errors when environment loading fails @safety", async ({
    page,
    canvas
  }) => {
    await page.route("**/api/list-environments**", async (route) => {
      await route.fulfill({
        status: 403,
        contentType: "application/json",
        body: JSON.stringify({
          error: "Repository <strong>administrator access</strong> is required."
        })
      });
    });

    await gotoCanvas(page, canvas, "environment");

    const table = page.locator("#env-table-body");
    await expect(table).toContainText(
      "Repository <strong>administrator access</strong> is required."
    );
    await expect(table.locator("strong")).toHaveCount(0);
    await expectNoWcagViolations(page);
  });

  test("shows escaped action-required server guidance before the pull request fallback in Chromium @safety", async ({
    page,
    canvas
  }) => {
    const environment = "action-required-env";
    const selected = {
      id: "aks-action-required",
      name: "AKS Action Required",
      resourceGroup: "rg-action-required"
    };
    const scenario = defaultFakeCliScenario();
    scenario.commands.push(
      ...azureDiscoveryCommands({
        subscriptionId: PROFILE_SUBSCRIPTION_ID,
        clusters: [selected],
        selected,
        namespaces: ["default"]
      })
    );
    await canvas.setScenario(scenario);

    let setupStarted = false;
    let polls = 0;
    const operation = (terminalState: "action_required" | null) => ({
      operation: {
        operationId: "op_action_required_message",
        environment,
        provider: "azure",
        state: terminalState === null ? "running" : "finished",
        terminalState,
        summary: `Creating ${environment}...`,
        currentStage: "verify",
        stages: [{ state: "running", label: "Verify credentials" }],
        steps: [{ state: "running", label: "Waiting for verification" }],
        failure: null,
        cleanup: null,
        verification: null,
        inputRequired: null,
        startedAt: new Date(0).toISOString(),
        endedAt: terminalState === null ? null : new Date(1000).toISOString(),
        terminal:
          terminalState === null ? null : (
            {
              reason: "pr-merge-required",
              pullRequestUrl: "https://github.com/fixture/radius-app/pull/7",
              userMessage:
                "Merge <strong>this setup pull request</strong> before retrying verification."
            }
          )
      }
    });
    await page.route("**/api/operations**", async (route) => {
      const request = route.request();
      if (request.method() === "POST") {
        setupStarted = true;
        await route.fulfill({
          status: 202,
          contentType: "application/json",
          body: JSON.stringify({ operationId: "op_action_required_message" })
        });
        return;
      }
      if (request.method() !== "GET") {
        await route.continue();
        return;
      }
      if (!setupStarted) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ operation: null })
        });
        return;
      }
      polls += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(operation(polls === 1 ? null : "action_required"))
      });
    });

    await gotoCanvas(page, canvas, "environment");
    await openEnvironmentWizard(page);
    await page.getByLabel("Environment name").fill(environment);
    const resourceGroup = page.getByLabel("Resource Group", { exact: true });
    await expect(
      resourceGroup.locator('option[value="__custom__"]')
    ).toHaveCount(0);
    await resourceGroup.selectOption(selected.resourceGroup);
    const createEnvironment = page.locator("#deploy-btn:not([disabled])");
    await expect(createEnvironment).toHaveText("Create Environment");
    await createEnvironment.click();

    const banner = page.locator("#env-action-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText(
      "Merge <strong>this setup pull request</strong> before retrying verification."
    );
    await expect(banner.locator("strong")).toHaveCount(2);
    await expect(
      banner.getByRole("link", { name: "Review the pull request →" })
    ).toHaveAttribute("href", "https://github.com/fixture/radius-app/pull/7");
    await expect(banner).not.toContainText(
      "Radius could not push the deploy workflows to the default branch"
    );
    await expectNoWcagViolations(page);

    // A refused delete of another environment does not finish this setup, so
    // the pull request link stays next to the refusal.
    await setScenarioWithoutActiveDeployment(canvas, []);
    await page.locator(".js-delete-env").first().click();
    await page.getByRole("button", { name: "Delete environment" }).click();
    await expect(page.locator("#env-error-banner")).toContainText(
      '"fixture-environment" was not deleted.'
    );
    await expect(
      banner.getByRole("link", { name: "Review the pull request →" })
    ).toBeVisible();
    await expectNoWcagViolations(page);
  });

  test("shows GitHub App workflow permission recovery from the fake CLI in Chromium @safety", async ({
    page,
    canvas
  }, testInfo) => {
    const workflowPath = ".github/workflows/radius-verify-credentials.yml";
    const diagnostic = `refusing to allow a GitHub App to create or update workflow \`${workflowPath}\` without \`workflows\` permission`;
    const head = "1".repeat(40);
    const selected = {
      id: "fixture-cluster",
      name: "Fixture Cluster",
      resourceGroup: "fixture-resource-group"
    };
    const scenario = defaultFakeCliScenario();
    scenario.commands.push(
      ...azureDiscoveryCommands({
        subscriptionId: PROFILE_SUBSCRIPTION_ID,
        clusters: [selected],
        selected,
        namespaces: ["default"]
      }),
      {
        tool: "gh",
        args: [
          "api",
          `/repos/${REPOSITORY}/git/ref/heads/${encodeURIComponent(WORKTREE_BRANCH)}`,
          "--jq",
          ".object.sha"
        ],
        stdout: `${head}\n`
      },
      {
        tool: "gh",
        args: [
          "api",
          `/repos/${REPOSITORY}/contents/${workflowPath}?ref=${head}`,
          "--jq",
          ".sha"
        ],
        exitCode: 1,
        stderr: "HTTP 404: Not Found"
      },
      {
        tool: "gh",
        argsPrefix: ["api", "graphql", "--input"],
        exitCode: 1,
        stdout: JSON.stringify({
          data: { createCommitOnBranch: null },
          errors: [
            {
              type: "FORBIDDEN",
              path: ["createCommitOnBranch"],
              message: diagnostic
            }
          ]
        }),
        stderr: `gh: ${diagnostic}`
      }
    );
    await canvas.setScenario(scenario);
    let release: () => void = () => {};
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    canvas.setEnvironmentOperationRunner(async (operationId) => {
      const ops = await import("../../src/operations.js");
      const { cliExec } = await import("../../src/gh.js");
      const { writeFileSync, rmSync } = await import("node:fs");
      const { createWorkflowFileCommitter } =
        await import("../../src/server/services/create-environment-workflow-committer.js");
      const { describeWorkflowCommitFailure } =
        await import("../../src/server/services/create-environment-workflow-publisher.js");
      const operation = ops.operations.get(operationId);
      if (!operation) throw new Error("Setup operation was not saved.");
      ops.enterStage(operation, ops.STAGE_CONFIGURE_ENVIRONMENT);
      await ready;
      const runGh = (args: string[]) =>
        new Promise<{ code: number; stdout: string; stderr: string }>(
          (resolve) => {
            cliExec("gh", args, { timeout: 12000 }, (error, stdout, stderr) => {
              resolve({ code: error ? 1 : 0, stdout, stderr });
            });
          }
        );
      const bodyPath = path.join(canvas.rootDir, "workflow-body.json");
      const unexpectedBranchFallback = async (): Promise<never> => {
        throw new Error(
          "Workflow permission refusal must not create a branch."
        );
      };
      const committer = createWorkflowFileCommitter(
        {
          runGh,
          runGhWorkflow: runGh,
          getDefaultBranch: async () => WORKTREE_BRANCH,
          getBranchHeadSha: unexpectedBranchFallback,
          createBranchRef: unexpectedBranchFallback,
          tempFile: {
            write: (body) => {
              writeFileSync(bodyPath, body);
              return bodyPath;
            },
            remove: (file) => rmSync(file, { force: true })
          },
          errorMessage: (error) =>
            error instanceof Error ? error.message : String(error),
          pushStep: (message) => ops.addLegacyStep(operation, message),
          now: () => 0
        },
        {
          targetRepo: REPOSITORY,
          envName: "fixture-environment",
          defaultBranch: WORKTREE_BRANCH
        }
      );
      const result = await committer.commitWorkflowFileSmart(
        workflowPath,
        Buffer.from("name: Fixture verification\n").toString("base64"),
        "Add verification workflow"
      );
      expect(result.ok).toBe(false);
      expect(result.stderr?.trim()).toBe(diagnostic);
      const failure = describeWorkflowCommitFailure(
        "verify",
        workflowPath,
        REPOSITORY,
        result.stderr
      );
      ops.finish(operation, "failed", {
        failure: {
          code: failure.code,
          stage: ops.STAGE_CONFIGURE_ENVIRONMENT,
          message: failure.error,
          classification: "user-fixable"
        }
      });
      await ops.operations.persist();
    });
    try {
      await gotoCanvas(page, canvas, "environment");
      await openEnvironmentWizard(page);
      await page.getByLabel("Environment name").fill("fixture-environment");
      await page
        .getByLabel("Resource Group", { exact: true })
        .selectOption(selected.resourceGroup);
      await page.locator("#deploy-btn:not([disabled])").click();
      await expect(page.locator("#env-progress-panel")).toBeVisible();
      release();
      const failure = page.locator("#env-progress-failure-message");
      await expect(failure).toContainText(
        "Grant the GitHub App Workflows: write permission"
      );
      await expect(failure).toContainText(
        "approve the updated installation permissions"
      );
      await expect(failure).toContainText(
        "retry with a new installation token"
      );
      await expect(failure).not.toContainText("auth refresh -h");
      await failure.scrollIntoViewIfNeeded();
      await captureDeployEvidence(
        page,
        testInfo,
        "github-app-workflow-permission-failure"
      );
      const calls = await canvas.cliCalls();
      expect(
        calls.filter(
          (call) => call.args.slice(0, 3).join(" ") === "api graphql --input"
        )
      ).toHaveLength(1);
      expect(
        calls.some(
          (call) => call.args[0] === "workflow" && call.args[1] === "run"
        )
      ).toBe(false);
    } finally {
      release();
    }
  });

  test("plans a deployment for an existing environment from its row", async ({
    page,
    canvas
  }) => {
    await page.route("**/api/list-environments**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          environments: [
            {
              name: "fixture-environment",
              provider: "azure",
              status: "success"
            }
          ]
        })
      });
    });
    await gotoCanvas(page, canvas, "environment");

    const row = page
      .getByRole("row")
      .filter({ hasText: "fixture-environment" });
    const plan = row.getByRole("button", { name: "Plan Deployment" });
    await expect(plan).toBeVisible();
    await expect(row.getByRole("button", { name: "Deploy Apps" })).toHaveCount(
      0
    );
    await expectNoWcagViolations(page);

    await plan.focus();
    await page.keyboard.press("Enter");

    await expect(page).toHaveURL(/page=planned&env=fixture-environment(?:&|$)/);
    await expect(page.locator("#planned-env")).toHaveValue(
      "fixture-environment"
    );
  });

  test("presents a GHCR outage as unavailable and rechecks the same account without scope repair", async ({
    page,
    canvas
  }) => {
    const harnessFetch = globalThis.fetch;
    let unavailable = true;
    let registryRequests = 0;
    globalThis.fetch = async (input, init) => {
      if (String(input).startsWith("https://ghcr.io/") && unavailable) {
        registryRequests++;
        return new Response("client_secret=fixture-value", { status: 503 });
      }
      return harnessFetch(input, init);
    };
    try {
      await gotoCanvas(page, canvas, "environment");
      await openEnvironmentWizard(page);
      const note = page.locator("#env-gh-identity-note");
      await expect(note).toContainText("GitHub access could not be verified");
      await expect(page.locator("#env-gh-repair")).toContainText(
        "retry with the same account"
      );
      await expect(page.locator("#env-gh-repair")).not.toContainText(
        "auth refresh"
      );
      await expect(page.locator("#deploy-btn")).toBeDisabled();
      await expect(page.locator("body")).not.toContainText("fixture-value");
      await expectNoWcagViolations(page);
      expect(registryRequests).toBeGreaterThan(0);

      unavailable = false;
      const recheck = page.getByRole("button", { name: "Re-check" });
      await recheck.focus();
      await expect(recheck).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(note).toContainText("Ready to configure deployments");
      await expectNoWcagViolations(page);
    } finally {
      globalThis.fetch = harnessFetch;
    }
  });

  test("recovers from the scope warning when Re-check is activated by keyboard", async ({
    page,
    canvas
  }) => {
    await canvas.setGitHubKeyringScopes(["repo"]);
    await gotoCanvas(page, canvas, "environment");
    await openEnvironmentWizard(page);

    const note = page.locator("#env-gh-identity-note");
    const recheck = page.getByRole("button", { name: "Re-check" });
    await expect(note).toContainText("Additional GitHub access is required");
    await expect(recheck).toBeVisible();

    // The keyring account now carries the scopes setup needs.
    await canvas.setGitHubKeyringScopes(["repo", "workflow", "write:packages"]);
    await recheck.focus();
    await expect(recheck).toBeFocused();
    await page.keyboard.press("Enter");

    await expect(note).toContainText("Ready to configure deployments");
    await expect(recheck).toBeVisible();
    await expect(page.locator("body")).not.toContainText(PLACEHOLDER_SECRET);
    await expectNoWcagViolations(page);
  });

  test("re-checks GitHub access after the final environment name settles", async ({
    page,
    canvas
  }) => {
    await page.clock.install();
    await gotoCanvas(page, canvas, "environment");
    await openEnvironmentWizard(page);
    const readiness = page.locator("#env-gh-identity-note");
    await expect(readiness).toContainText("Ready to configure deployments");
    const accountRequests = () =>
      canvas.requests.filter(
        (request) =>
          request.method === "POST" && request.path === "/api/github-account"
      );
    const checksBeforeEdit = accountRequests().length;
    const environment = page.getByLabel("Environment name");
    const currentTime = await page.evaluate<number>("Date.now()");
    await page.clock.pauseAt(currentTime + 1_000);

    try {
      await environment.fill("staging");
      await environment.fill("production");
      await expect(
        page.getByRole("button", { name: "Create Environment" })
      ).toBeDisabled();

      await page.clock.fastForward(GITHUB_ENVIRONMENT_RECHECK_DELAY_MS - 1);
      expect(accountRequests()).toHaveLength(checksBeforeEdit);

      await page.clock.fastForward(1);
      await expect
        .poll(() => accountRequests().length)
        .toBe(checksBeforeEdit + 1);

      expect(accountRequests().at(-1)?.body).toMatchObject({
        environment: "production"
      });
      await expect(readiness).toContainText("Ready to configure deployments");
      await expect(
        page.getByRole("button", { name: "Re-check" })
      ).toBeEnabled();
    } finally {
      await page.clock.resume();
    }
    await expectNoWcagViolations(page);
  });

  test("checks GitHub accounts through the real listbox and returns focus to the combo", async ({
    page,
    canvas
  }) => {
    await gotoCanvas(page, canvas, "environment");
    await openEnvironmentWizard(page);

    const combo = page.locator("#env-gh-account-button");
    // Without an injected token the keyring's active account is the acting one.
    await expect(combo).toHaveAccessibleName("@repo-user");
    await expect(combo).toHaveAttribute("aria-expanded", "false");

    await combo.focus();
    await page.keyboard.press("Enter");
    await expect(combo).toHaveAttribute("aria-expanded", "true");
    const menu = page.locator("#env-gh-account-menu");
    await expect(menu).toHaveRole("listbox");

    const other = menu.getByRole("option", { name: /acting-user/ });
    await expect(other).toBeVisible();
    await other.focus();
    await page.keyboard.press("Enter");

    await expect(combo).toHaveAttribute("aria-expanded", "false");
    await expect(combo).toBeFocused();
    await expect
      .poll(
        () =>
          canvas.requests
            .filter(
              (request) =>
                request.method === "POST" &&
                request.path === "/api/github-account"
            )
            .at(-1)?.body
      )
      .toMatchObject({
        login: "acting-user",
        repo: REPOSITORY
      });
    expect(
      (await canvas.cliCalls()).some(
        (call) =>
          call.tool === "gh" &&
          call.args.includes("switch") &&
          call.args.includes("acting-user")
      )
    ).toBe(false);
    await expectNoWcagViolations(page);
  });

  test("keeps operation reads pinned after restoring the original GitHub account @safety", async ({
    page,
    canvas
  }) => {
    canvas.setGitHubToken(null);
    const operationId = await canvas.seedRestartedVerificationFailure();
    const statusArgs = ["auth", "status", "--hostname", "github.com"];
    const reverseActiveAccount = (command: FakeCliCommand): FakeCliCommand =>
      (
        command.tool === "gh" &&
        JSON.stringify(command.args) === JSON.stringify(statusArgs) &&
        command.env?.GH_TOKEN === "absent"
      ) ?
        {
          ...command,
          stdout: command.stdout?.replaceAll(
            /Active account: (true|false)/g,
            (_match, active: string) =>
              `Active account: ${active === "true" ? "false" : "true"}`
          )
        }
      : command;
    const namespaceArgs = [
      "api",
      "--paginate",
      `/repos/${REPOSITORY}/environments?per_page=100`,
      "--jq",
      ".environments[].name"
    ];
    const runArgs = [
      "api",
      `repos/${REPOSITORY}/actions/runs/39`,
      "--include",
      "--method",
      "GET"
    ];
    const restored = {
      commands: [
        {
          tool: "gh",
          args: namespaceArgs,
          env: { GH_TOKEN: "fixture-repo-token" },
          stdout: "fixture-environment"
        },
        {
          tool: "gh",
          args: runArgs,
          env: { GH_TOKEN: "fixture-repo-token" },
          stdout: 'HTTP/2 200\n\n{"status":"in_progress","conclusion":null}'
        },
        ...defaultFakeCliScenario().commands.map(reverseActiveAccount)
      ]
    };
    const switched = {
      commands: [
        {
          tool: "gh",
          args: [
            "auth",
            "switch",
            "--hostname",
            "github.com",
            "--user",
            "acting-user"
          ],
          writeFiles: [
            { path: canvas.scenarioPath, content: JSON.stringify(restored) }
          ]
        },
        ...restored.commands.map(reverseActiveAccount)
      ]
    };
    await canvas.setScenario({
      commands: [
        {
          tool: "gh",
          args: [
            "auth",
            "switch",
            "--hostname",
            "github.com",
            "--user",
            "repo-user"
          ],
          writeFiles: [
            { path: canvas.scenarioPath, content: JSON.stringify(switched) }
          ]
        },
        ...restored.commands
      ]
    });

    const accounts = canvas.accountContext;
    let releaseExecutor: (() => void) | undefined;
    try {
      const lease = await accounts.coordinator.withSelectedAccount(
        "repo-user",
        { ownerKey: accounts.ownerKey, operationId },
        async (executor) => {
          releaseExecutor = accounts.registerExecutor(operationId, executor);
        }
      );
      expect(lease.restoration).toMatchObject({
        state: "restored",
        originalLogin: "acting-user",
        currentLogin: "acting-user"
      });
      const executor = accounts.getExecutor(operationId);
      if (!executor)
        throw new Error("The operation lost its selected executor");
      expect(
        await createSelectedNamespaceClaimsPorts(executor).listEnvironmentNames(
          REPOSITORY
        )
      ).toEqual({
        ok: true,
        names: ["fixture-environment"]
      });
      const status = await page.request.get(
        `${canvas.entry.baseUrl}/api/verify-status?` +
          new URLSearchParams({
            repo: REPOSITORY,
            environment: "fixture-environment",
            operationId
          })
      );
      expect(status.status()).toBe(200);
      expect(await status.json()).toMatchObject({
        state: "in_progress",
        runId: "39"
      });
      const calls = await canvas.cliCalls();
      for (const args of [namespaceArgs, runArgs]) {
        expect(
          calls.filter(
            (call) =>
              call.tool === "gh" &&
              JSON.stringify(call.args) === JSON.stringify(args)
          )
        ).toEqual([expect.objectContaining({ matched: true, exitCode: 0 })]);
      }
    } finally {
      releaseExecutor?.();
    }
  });

  test("queries namespaces from the selected AKS cluster and surfaces refresh failure", async ({
    page,
    canvas
  }) => {
    const scenario = defaultFakeCliScenario();
    const selected = {
      id: "aks-selected",
      name: "AKS Selected",
      resourceGroup: "rg-selected"
    };
    const resourceCommands: FakeCliCommand[] = azureDiscoveryCommands({
      subscriptionId: PROFILE_SUBSCRIPTION_ID,
      clusters: [
        { id: "aks-first", name: "AKS First", resourceGroup: "rg-first" },
        selected
      ],
      selected,
      namespaces: ["default", "selected-team"]
    });
    scenario.commands.push(...resourceCommands);
    await canvas.setScenario(scenario);
    await gotoCanvas(page, canvas, "environment");
    await openEnvironmentWizard(page);

    const resourceGroup = page.getByLabel("Resource Group", { exact: true });
    const cluster = page.getByLabel("Cluster", { exact: true });
    const namespace = page.locator("#azure-namespace-select");
    await expect(resourceGroup).toContainText(selected.resourceGroup);
    await expect(
      resourceGroup.locator('option[value="__custom__"]')
    ).toHaveCount(0);
    await resourceGroup.selectOption(selected.resourceGroup);
    await expect(cluster.locator("option")).toHaveText([
      "Select AKS cluster…",
      selected.name
    ]);
    await expect(cluster.locator('option[value="__custom__"]')).toHaveCount(0);
    await expect(cluster).toHaveValue(selected.id);
    await expect(namespace).toBeDisabled();
    await expect(namespace).toContainText("selected-team");
    await expect(namespace).toBeEnabled();
    await expect(namespace).toHaveValue("default");
    await expect(namespace.locator('option[value="__custom__"]')).toHaveCount(
      1
    );
    await namespace.selectOption("selected-team");

    await expect
      .poll(async () =>
        (await canvas.cliCalls()).some(
          (call) =>
            call.tool === "az" &&
            call.args.includes("get-credentials") &&
            call.args.includes("aks-selected") &&
            call.args.includes("rg-selected") &&
            call.args.includes("--file") &&
            call.args.includes("--overwrite-existing") &&
            call.args.includes(PROFILE_SUBSCRIPTION_ID)
        )
      )
      .toBe(true);
    expect(
      (await canvas.cliCalls()).some(
        (call) =>
          call.tool === "az" &&
          call.args.includes("get-credentials") &&
          call.args.includes("aks-first")
      )
    ).toBe(false);

    // Second to last by construction: the factory appends the credential and
    // namespace commands in the order discovery issues them. Throwing rather
    // than skipping keeps a shape change here from silently turning the refresh
    // failure below into an assertion about a scenario that never changed.
    const credentials = resourceCommands.at(-2);
    if (!credentials?.argsPrefix?.includes("get-credentials")) {
      throw new Error("discovery stubs no longer end with the namespace step");
    }
    credentials.exitCode = 1;
    credentials.stderr = "selected cluster unavailable";
    await canvas.setScenario(scenario);
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(namespace).toBeDisabled();
    await expect(namespace).toHaveValue("");
    await expect(namespace.locator("option")).toHaveText(
      "Discovering namespaces…"
    );

    await expect(page.locator("#azure-discover-status")).toContainText(
      "Discovery failed: az aks get-credentials failed: selected cluster unavailable"
    );
    await expect(namespace).toBeEnabled();
    await expect(namespace.locator("option")).toHaveCount(2);
    await expect(namespace).not.toContainText("default");
    await expect(namespace).not.toContainText("selected-team");
    await namespace.selectOption("__custom__");
    const customNamespace = page.locator("#azure-namespace-custom");
    await expect(customNamespace).toBeVisible();

    let operationPosts = 0;
    await page.route("**/api/operations", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      operationPosts += 1;
      await route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({ operationId: "unexpected" })
      });
    });
    await page.locator("#env-name-input").fill("production");
    await customNamespace.fill("Todo-app-3");

    const namespaceError = page.locator("#azure-namespace-error");
    await expect(namespaceError).toHaveText(
      "Kubernetes namespace must be 1-63 lowercase letters, numbers, or hyphens and must start and end with a letter or number."
    );
    await expect(namespaceError).toBeVisible();
    await expect(customNamespace).toHaveAttribute("aria-invalid", "true");
    await expect(customNamespace).toBeFocused();
    expect(operationPosts).toBe(0);
    await expectNoWcagViolations(page);

    await customNamespace.fill("todo-app-3");
    await expect(namespaceError).toBeHidden();
    await expect(customNamespace).not.toHaveAttribute("aria-invalid", "true");
  });

  test("turns Azure MFA discovery failure into a tenant-scoped login callout", async ({
    page,
    canvas
  }) => {
    const remediationRequests: unknown[] = [];
    await page.route("**/api/run-remediation", async (route) => {
      remediationRequests.push(route.request().postDataJSON());
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ success: true })
      });
    });
    const scenario = defaultFakeCliScenario();
    const resourceCommands = azureDiscoveryCommands({
      subscriptionId: PROFILE_SUBSCRIPTION_ID,
      clusters: [],
      resourceGroups: []
    });
    const clusterList = resourceCommands.find(
      (command) =>
        command.tool === "az" &&
        command.args?.[0] === "aks" &&
        command.args[1] === "list"
    );
    if (!clusterList) {
      throw new Error("discovery stubs no longer include the AKS list step");
    }
    clusterList.exitCode = 1;
    clusterList.stdout = "";
    clusterList.stderr =
      "invalid_grant AADSTS50076 trace-id=not-useful Status_InteractionRequired";
    scenario.commands.push(...resourceCommands);
    await canvas.setScenario(scenario);
    await gotoCanvas(page, canvas, "environment");

    await openEnvironmentWizard(page);

    await expect(page.locator("#azure-discover-status")).toHaveText(
      "Discovery failed: Azure CLI sign-in is required to discover resources. (AADSTS50076)"
    );
    const remediation = page.locator("#azure-discover-remediation");
    await expect(remediation).toContainText("Sign in to Azure CLI");
    await expect(remediation).toContainText(
      `az login --use-device-code --tenant ${VALID_TENANT_ID}`
    );
    const runButton = remediation.getByRole("button", {
      name: COMMAND_RUN_LABEL
    });
    await expect(runButton).toBeVisible();
    await expect(page.locator("body")).not.toContainText("trace-id=not-useful");
    await expectNoWcagViolations(page);

    await runButton.focus();
    await expect(runButton).toBeFocused();
    await runButton.press("Enter");
    await expect
      .poll(() => remediationRequests)
      .toEqual([
        {
          id: "azure-cli-login",
          params: {
            tenantId: VALID_TENANT_ID,
            nextStep: "refresh-discovery"
          },
          confirmed: false
        }
      ]);
    await expect(remediation.getByRole("status")).toContainText(
      "Copilot was asked to run this command"
    );

    clusterList.exitCode = 0;
    clusterList.stderr = "";
    clusterList.stdout = "[]";
    await canvas.setScenario(scenario);
    await page.getByRole("button", { name: "Refresh" }).click();

    await expect(page.locator("#azure-discover-status")).toHaveText(
      "Found 0 cluster(s), 0 resource group(s)"
    );
    await expect(remediation).toBeEmpty();
  });

  test("verifies Azure credentials through the fake az boundary and keeps secret-shaped stderr out of the page @safety", async ({
    page,
    canvas
  }) => {
    const scenario = defaultFakeCliScenario();
    const azAccount = scenario.commands.find(
      (command) =>
        command.tool === "az" &&
        JSON.stringify(command.args) ===
          JSON.stringify(["account", "show", "-o", "json"])
    );
    if (azAccount) {
      azAccount.exitCode = 1;
      azAccount.stdout = "";
      azAccount.stderr = `AADSTS: ${PLACEHOLDER_SECRET}`;
    }
    await canvas.setScenario(scenario);

    await gotoCanvas(page, canvas, "credentials");
    await page.getByRole("button", { name: "New Credential Profile" }).click();
    await page.getByLabel("Profile Name").fill("failing-azure");
    await page.getByLabel("Tenant ID").fill(VALID_TENANT_ID);
    await page.getByLabel("Subscription ID").fill(PROFILE_SUBSCRIPTION_ID);
    const verifyResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/verify-azure-login" &&
        response.request().method() === "POST"
    );
    await page.getByRole("button", { name: "Verify Credentials" }).click();
    const verifyPayload = await (await verifyResponse).text();

    const remediation = page.locator("#cred-verify-action");
    await expect(remediation).toContainText("Sign in to Azure CLI");
    await expect(remediation).toContainText(
      `az login --use-device-code --tenant ${VALID_TENANT_ID}`
    );
    await expect(
      remediation.getByRole("button", { name: "Run with Copilot" })
    ).toBeVisible();

    // The guidance remains server-authored while the action is rebuilt from the
    // structured remediation reference rather than duplicated in a modal.
    await expect(page.locator("#cred-verify-status")).toContainText(
      'Run "az login --use-device-code" in your terminal, then click Verify Credentials again.'
    );
    await expect(
      page.getByRole("button", { name: "Verify Credentials" })
    ).toBeEnabled();
    expect(bodyFor(canvas, "/api/verify-azure-login")).toEqual({
      tenantId: VALID_TENANT_ID,
      subscriptionId: PROFILE_SUBSCRIPTION_ID
    });
    expect(verifyPayload).not.toContain(PLACEHOLDER_SECRET);
    await expect(page.locator("body")).not.toContainText(PLACEHOLDER_SECRET);
    // Any `az` call would satisfy expectCliInvoked, including the unmodeled
    // `az account set` the route makes first and swallows. Pin the command that
    // actually produces the secret-shaped stderr under test.
    await expect
      .poll(async () =>
        (await canvas.cliCalls()).some(
          (call) =>
            call.tool === "az" &&
            JSON.stringify(call.args) ===
              JSON.stringify(["account", "show", "-o", "json"])
        )
      )
      .toBe(true);
    await page.mouse.move(0, 0);
    const verifyButton = page.getByRole("button", {
      name: "Verify Credentials"
    });
    await expect(verifyButton).toHaveCSS("opacity", "1");
    await expect(verifyButton).toHaveCSS(
      "background-color",
      "rgb(35, 135, 65)"
    );
    await expectNoWcagViolations(page);
  });

  test("validates credential form requirements before any external command runs @safety", async ({
    page,
    canvas
  }) => {
    await gotoCanvas(page, canvas, "credentials");
    await page.getByRole("button", { name: "New Credential Profile" }).click();
    const awsOption = page
      .getByLabel("Provider")
      .locator('option[value="aws"]');
    await expect(awsOption).toBeDisabled();
    await expect(awsOption).toHaveText("AWS (coming soon)");
    await page.getByRole("button", { name: "Verify Credentials" }).click();

    await expect(page.locator("#cred-verify-status")).toContainText(
      "Please enter a Profile Name"
    );
    await expectNoWcagViolations(page);
    expect(
      canvas.requests.some(
        (request) =>
          request.method === "POST" &&
          request.path === "/api/verify-azure-login"
      )
    ).toBe(false);
  });

  test.describe("with the AWS developer switch on", () => {
    test.use({ awsEnabled: true });

    const AWS_ACCOUNT = "123456789012";
    const PICKED_ROLE_ARN = `arn:aws:iam::${AWS_ACCOUNT}:role/platform-deploy`;
    const AWS_PROFILE = "fixture-aws";

    type AwsDiscoveryReply = Record<string, unknown> | "network-failure";

    function awsSubnet(
      id: string,
      name: string,
      availabilityZone: string,
      fields: Record<string, unknown> = {}
    ): Record<string, unknown> {
      return {
        id,
        name,
        vpcId: "vpc-1",
        availabilityZone,
        routing: "private",
        zoneKind: "standard",
        ...fields
      };
    }

    function awsCluster(
      id: string,
      fields: Record<string, unknown> = {}
    ): Record<string, unknown> {
      return {
        id,
        name: id,
        vpcId: "vpc-1",
        authenticationMode: "API",
        status: "ACTIVE",
        usable: true,
        ...fields
      };
    }

    function awsDiscoveryBody(
      fields: Record<string, unknown> = {}
    ): Record<string, unknown> {
      return {
        clusters: [awsCluster("eks-1")],
        resourceGroups: [],
        namespaces: ["default", "shop"],
        vpcs: [{ id: "vpc-1", name: "main (vpc-1)" }],
        subnets: [
          awsSubnet("subnet-a", "private-a", "us-west-2a"),
          awsSubnet("subnet-b", "private-b", "us-west-2b"),
          awsSubnet("subnet-c", "public-a", "us-west-2a", { routing: "public" })
        ],
        ...fields
      };
    }

    async function openAwsCredentialForm(
      page: Page,
      canvas: CanvasHarness
    ): Promise<void> {
      await gotoCanvas(page, canvas, "credentials");
      await page.locator("#new-cred-btn").click();
      await page.locator("#cred-provider-select").selectOption("aws");
      await page.locator("#cred-name-input").fill("aws-verification");
      await page.locator("#aws-account-id").fill(AWS_ACCOUNT);
      await page.locator("#aws-region").fill("us-east-2");
    }

    test("invalidates AWS verification after account and region edits in Chromium @safety", async ({
      page,
      canvas
    }) => {
      await openAwsCredentialForm(page, canvas);
      await page.locator("#btn-verify-aws").click();
      await expect(page.locator("#cred-verify-status")).toContainText(
        "Credentials verified"
      );
      await page.locator("#aws-account-id").fill("999988887777");
      await expect(page.locator("#save-cred-btn")).toBeDisabled();
      await expect(page.locator("#cred-verify-status")).toBeHidden();
      await page.locator("#aws-account-id").fill(AWS_ACCOUNT);
      await page.locator("#btn-verify-aws").click();
      await expect(page.locator("#cred-verify-status")).toContainText(
        "Credentials verified"
      );
      await page.locator("#aws-region").fill("us-west-2");
      await expect(page.locator("#save-cred-btn")).toBeDisabled();
      await expect(page.locator("#cred-verify-status")).toBeHidden();
      expect(
        (await canvas.cliCalls())
          .filter((call) => call.tool === "aws")
          .map((call) => call.args)
      ).toContainEqual([
        "sts",
        "get-caller-identity",
        "--output",
        "json",
        "--region",
        "us-east-2"
      ]);
    });

    test("offers the AWS installer remediation before STS in Chromium @safety", async ({
      page,
      canvas
    }) => {
      const scenario = defaultFakeCliScenario();
      const version = scenario.commands.find(
        (command) => command.tool === "aws" && command.args?.[0] === "--version"
      );
      if (!version) throw new Error("AWS version command is not modeled");
      version.stdout = "aws-cli/2.15.2";
      await canvas.setScenario(scenario);
      await openAwsCredentialForm(page, canvas);
      await page.locator("#btn-verify-aws").click();
      await expect(page.locator("#cred-verify-status")).toContainText("2.15.3");
      await expect(page.locator("#cred-verify-action")).toContainText(
        "Install or upgrade AWS CLI"
      );
      await expect(page.locator("#save-cred-btn")).toBeDisabled();
      expect(
        (await canvas.cliCalls()).some(
          (call) => call.tool === "aws" && call.args[0] === "sts"
        )
      ).toBe(false);
    });

    test("keeps credential fields locked until an AWS save completes @safety", async ({
      page,
      canvas
    }) => {
      await openAwsCredentialForm(page, canvas);
      await page.locator("#btn-verify-aws").click();
      await expect(page.locator("#save-cred-btn")).toBeEnabled();
      let releaseSave = () => {};
      const saving = new Promise<void>((resolve) => {
        releaseSave = resolve;
      });
      await page.route("**/api/save-credential-profile", async (route) => {
        await saving;
        await route.fulfill({ response: await route.fetch() });
      });
      try {
        await page.locator("#save-cred-btn").click();
        await expect(page.locator("#save-cred-btn")).toHaveText("Saving…");
        await expect(page.locator("#aws-account-id")).not.toBeEditable();
        await expect(page.locator("#aws-region")).not.toBeEditable();
        await expect(page.locator("#cred-provider-select")).toBeDisabled();
        await expect(page.locator("#cred-name-input")).not.toBeEditable();
        releaseSave();
        await expect(page.locator("#cred-success-banner")).toContainText(
          "Successfully created credential profile aws-verification"
        );
        await page.locator("#new-cred-btn").click();
        await page.locator("#cred-provider-select").selectOption("aws");
        await expect(page.locator("#aws-account-id")).toBeEditable();
        await expect(page.locator("#aws-region")).toBeEditable();
      } finally {
        releaseSave();
        await page.unrouteAll({ behavior: "wait" });
        await prepareCredentialStoreIsolation();
      }
    });

    test("shows a missing name and a refused save above Save in step 1 of New Environment @safety", async ({
      page,
      canvas
    }) => {
      await gotoCanvas(page, canvas, "environment");
      await page.locator("#new-env-btn").click();
      await page.locator("#env-profile-button").click();
      await page.locator("#env-create-profile-link").click();
      const wizard = page.locator("#env-cred-form-host");
      await wizard.locator("#cred-provider-select").selectOption("aws");
      await wizard.locator("#cred-name-input").fill("aws-wizard");
      await wizard.locator("#aws-account-id").fill(AWS_ACCOUNT);
      await wizard.locator("#aws-region").fill("us-east-2");
      await wizard.locator("#btn-verify-aws").click();
      const save = wizard.getByRole("button", { name: "Save & Continue" });
      await expect(save).toBeEnabled();
      const alert = wizard.getByRole("alert");

      // A short panel cannot fit both the name field and Save. The message has
      // to stay on screen while the field takes focus.
      const viewport = page.viewportSize();
      if (!viewport) throw new Error("The page has no viewport");
      await page.setViewportSize({ width: viewport.width, height: 400 });
      const profileName = wizard.locator("#cred-name-input");
      await profileName.fill("");
      await save.click();
      await expect(alert).toHaveText("Please enter a profile name.");
      await expect(alert).toBeInViewport({ ratio: 0.9 });
      await expect(profileName).toBeFocused();
      await page.keyboard.type("aws-wizard");
      await expect(alert).toBeHidden();
      await page.setViewportSize(viewport);

      // The save route checks the AWS session again, so a session that expires
      // after verification makes the server refuse the save.
      const expired = defaultFakeCliScenario();
      const sts = expired.commands.find(
        (command) => command.tool === "aws" && command.argsPrefix?.[0] === "sts"
      );
      if (!sts) throw new Error("AWS STS command is not modeled");
      Object.assign(sts, {
        exitCode: 254,
        stdout: "",
        stderr:
          "An error occurred (ExpiredToken) when calling the GetCallerIdentity operation: The security token included in the request is expired"
      });
      await canvas.setScenario(expired);
      await save.click();

      await expect(alert).toContainText(
        "Could not save profile: The AWS credentials have expired."
      );
      const alertBox = await alert.boundingBox();
      const saveBox = await save.boundingBox();
      if (!alertBox || !saveBox) throw new Error("Alert or Save has no box");
      expect(alertBox.y + alertBox.height).toBeLessThanOrEqual(saveBox.y);
      await expectNoWcagViolations(page);
    });

    // Answers each discovery with the next reply. The last reply repeats.
    async function routeAwsProfileAndDiscovery(
      page: Page,
      replies: readonly AwsDiscoveryReply[] = [awsDiscoveryBody()]
    ): Promise<() => number> {
      await page.route("**/api/credential-profiles**", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            profiles: [
              {
                name: AWS_PROFILE,
                provider: "aws",
                status: "verified",
                accountId: AWS_ACCOUNT,
                region: "us-west-2"
              }
            ]
          })
        });
      });
      let discoveries = 0;
      await page.route("**/api/discover", async (route) => {
        const reply = replies[Math.min(discoveries, replies.length - 1)];
        discoveries += 1;
        if (reply === "network-failure") {
          await route.abort("failed");
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(reply)
        });
      });
      return () => discoveries;
    }

    async function openAwsEnvironmentWizard(page: Page): Promise<void> {
      const newEnvironment = page.locator("#new-env-btn");
      await newEnvironment.focus();
      await page.keyboard.press("Enter");
      const profile = page.locator("#env-profile-button");
      await expect(profile).toBeFocused();
      await page.keyboard.press("Enter");
      const option = page
        .locator("#env-profile-menu")
        .getByRole("option", { name: new RegExp(AWS_PROFILE) });
      await option.focus();
      await page.keyboard.press("Enter");
      await expect(page.locator("#env-profile-summary")).toHaveText(
        `${AWS_PROFILE} (AWS)`
      );
      const next = page.locator("#env-step1-next");
      await expect(next).toBeEnabled();
      await next.focus();
      await page.keyboard.press("Enter");
      await expect(page.locator("#env-step-details")).toBeVisible();
    }

    test("offers AWS, checks subnet zones, and pins a picked role by keyboard", async ({
      page,
      canvas
    }) => {
      await routeAwsProfileAndDiscovery(page);
      let roleLookups = 0;
      const hiddenReason =
        "Radius left out 1 role it created, because GitHub didn't return the ID of octo/shop (HTTP 404: Not Found).";
      await page.route("**/api/list-aws-roles**", async (route) => {
        roleLookups += 1;
        await route.fulfill({
          status: roleLookups === 1 ? 400 : 200,
          contentType: "application/json",
          body: JSON.stringify(
            roleLookups === 1 ?
              {
                error: "Failed to list IAM roles: AccessDenied",
                code: "aws-role-list-failed",
                roles: []
              }
            : roleLookups === 2 ? { roles: [], hiddenReason }
            : {
                roles: [
                  {
                    arn: PICKED_ROLE_ARN,
                    name: "platform-deploy",
                    trustedSubjects: ["repo:octo/api:environment:dev"]
                  }
                ],
                hiddenReason
              }
          )
        });
      });
      let operationPosts = 0;
      await page.route("**/api/operations", async (route) => {
        if (route.request().method() === "POST") operationPosts += 1;
        await route.continue();
      });

      await gotoCanvas(page, canvas, "credentials");
      const provider = page
        .getByLabel("Provider")
        .locator('option[value="aws"]');
      await expect(provider).toBeEnabled();
      await expect(provider).toHaveText("AWS");
      const row = page.getByRole("row").filter({ hasText: AWS_PROFILE });
      await expect(
        row.getByRole("button", { name: "Create Env" })
      ).toBeEnabled();

      await gotoCanvas(page, canvas, "environment");
      await openAwsEnvironmentWizard(page);
      await page.getByLabel("Environment name").fill("dev");

      const roleName = page.getByLabel("IAM role");
      await expect(roleName).toBeVisible();
      await expect(roleName).toHaveValue(defaultAwsDeployRoleName(REPOSITORY));
      await expect(page.getByLabel("EKS Cluster")).toHaveValue("eks-1");
      await expect(page.locator("#aws-cluster-note")).toBeHidden();
      await expect(page.getByLabel("VPC", { exact: true })).toHaveText(
        "main (vpc-1)"
      );

      const subnets = page.getByRole("group", { name: "Subnets" });
      const subnetA = subnets.getByRole("checkbox", { name: /subnet-a/ });
      const subnetB = subnets.getByRole("checkbox", { name: /subnet-b/ });
      await expect(subnetA).toBeChecked();
      await expect(subnetB).toBeChecked();
      await expect(
        subnets.getByRole("checkbox", { name: /subnet-c/ })
      ).not.toBeChecked();
      await expect(page.locator("#aws-subnets-note")).toHaveText(
        AWS_SUBNET_NOTE
      );
      await expect(page.locator("#aws-restore-note")).toBeHidden();

      // One zone is not enough for RDS: the form says so, marks the group,
      // and keeps Create Environment off until a second zone is back.
      const subnetError = page.locator("#aws-subnets-error");
      const create = page.locator("#deploy-btn");
      await subnetB.focus();
      await page.keyboard.press("Space");
      await expect(subnetB).not.toBeChecked();
      await expect(subnetError).toBeVisible();
      await expect(subnetError).toHaveText(
        "Select subnets in at least two availability zones."
      );
      await expect(subnets).toHaveAttribute("aria-invalid", "true");
      await expect(create).toBeDisabled();
      await expectNoWcagViolations(page);
      await page.keyboard.press("Space");
      await expect(subnetB).toBeChecked();
      await expect(subnetError).toBeHidden();
      await expect(subnets).toHaveAttribute("aria-invalid", "false");

      // A second subnet in a zone that already has one is refused, because an
      // ElastiCache endpoint takes one subnet per zone.
      const subnetC = subnets.getByRole("checkbox", { name: /subnet-c/ });
      await subnetC.focus();
      await page.keyboard.press("Space");
      await expect(subnetC).toBeChecked();
      await expect(subnetError).toHaveText(
        "Select only one subnet in each availability zone. More than one is selected in us-west-2a."
      );
      await expect(subnets).toHaveAttribute("aria-invalid", "true");
      await expect(create).toBeDisabled();
      await page.keyboard.press("Space");
      await expect(subnetC).not.toBeChecked();
      await expect(subnetError).toBeHidden();
      await expect(subnets).toHaveAttribute("aria-invalid", "false");

      // A role lookup that fails is reported beside the field, and the same
      // link retries it.
      const useExisting = page.getByRole("link", {
        name: "use an existing role…"
      });
      const roleNote = page.locator("#aws-selected-role-note");
      await useExisting.focus();
      await page.keyboard.press("Enter");
      await expect(roleNote).toHaveText(
        "Failed to list IAM roles: AccessDenied"
      );
      await expect(page.locator("#env-appselect-modal")).toBeHidden();

      // Roles Radius created but couldn't check are left out, and the note
      // says why instead of reporting an ordinary empty list.
      await useExisting.focus();
      await page.keyboard.press("Enter");
      await expect(roleNote).toHaveText(
        `No IAM role in this account can be used for this repository. ${hiddenReason}`
      );
      await expect(page.locator("#env-appselect-modal")).toBeHidden();

      await useExisting.focus();
      await page.keyboard.press("Enter");
      const picker = page.locator("#env-appselect-modal");
      await expect(picker).toBeVisible();
      await expect(page.locator("#env-appselect-intro")).toContainText(
        `account ${AWS_ACCOUNT}`
      );
      await expect(page.locator("#env-appselect-intro")).toContainText(
        hiddenReason
      );
      const pickedRole = picker.getByRole("radio", { name: /platform-deploy/ });
      await pickedRole.focus();
      await page.keyboard.press("Space");
      await expect(pickedRole).toBeChecked();
      await expectNoWcagViolations(page);
      await page.locator("#env-appselect-confirm").focus();
      await page.keyboard.press("Enter");
      await expect(picker).toBeHidden();

      await expect(roleName).toHaveValue("platform-deploy");
      await expect(roleName).toBeDisabled();
      await expect(roleNote).toHaveText(
        `Will use: platform-deploy (${PICKED_ROLE_ARN}).`
      );
      const backToDefault = page.getByRole("link", {
        name: "Use a per-repo role instead"
      });
      await backToDefault.focus();
      await page.keyboard.press("Enter");
      await expect(roleName).toBeEnabled();
      await expect(roleName).toHaveValue(defaultAwsDeployRoleName(REPOSITORY));
      expect(roleLookups).toBe(3);
      expect(operationPosts).toBe(0);
    });

    test("removes an abandoned deploy identity lock only after confirmation, by keyboard @safety", async ({
      page,
      canvas
    }) => {
      const lockArn = `arn:aws:iam::${AWS_ACCOUNT}:policy/radius-lock-radius-deploy-fixture-app`;
      const operationId = await canvas.seedAwsLockWait({
        policyArn: lockArn,
        policyId: "LOCK0"
      });
      const scenario = defaultFakeCliScenario();
      scenario.commands.push(
        {
          tool: "aws",
          args: [
            "iam",
            "get-policy",
            "--policy-arn",
            lockArn,
            "--output",
            "json"
          ],
          stdout: JSON.stringify({ Policy: { PolicyId: "LOCK0" } })
        },
        {
          tool: "aws",
          args: ["iam", "delete-policy", "--policy-arn", lockArn],
          stdout: ""
        }
      );
      await canvas.setScenario(scenario);
      const deletedLock = async () =>
        (await canvas.cliCalls()).some(
          (call) =>
            call.tool === "aws" &&
            JSON.stringify(call.args) ===
              JSON.stringify(["iam", "delete-policy", "--policy-arn", lockArn])
        );
      await page.goto(
        `${canvas.baseUrl}/?page=environment&operationId=${operationId}`
      );

      const removeLock = page.getByRole("button", { name: "Remove lock" });
      await expect(removeLock).toBeVisible();
      await expect(removeLock).toHaveAccessibleDescription(
        "The setup of environment prod in fixture/app (operation op_chromium_aws_lock_holder) has held the lock since 2026-10-30 11:00 UTC. Remove it only after you confirm that run has stopped. If it is still running, it and this run can overwrite each other's changes to the IAM role's trust policy."
      );
      await expect(
        page.getByRole("button", { name: "Pause setup" })
      ).toBeVisible();
      await removeLock.focus();
      await page.keyboard.press("Enter");

      const dialog = page.locator("#env-rollback-modal");
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveAccessibleName(
        "Remove the lock on the deploy identity?"
      );
      await expectNoWcagViolations(page);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(removeLock).toBeFocused();
      expect(await deletedLock()).toBe(false);

      await page.keyboard.press("Enter");
      await expect(dialog).toBeVisible();
      await expect(dialog.locator("#env-rollback-title")).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(
        dialog.getByRole("button", { name: "Keep waiting" })
      ).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(
        dialog.getByRole("button", { name: "Remove lock" })
      ).toBeFocused();
      await page.keyboard.press("Enter");

      await expect.poll(deletedLock).toBe(true);
      await expect(
        page.getByRole("button", { name: "Remove lock" })
      ).toHaveCount(0);
      await expect
        .poll(async () => {
          const record = await canvas.operationRecord(operationId);
          const context = record.context;
          return (
              typeof context === "object" &&
                context !== null &&
                "awsLockWait" in context
            ) ?
              context.awsLockWait
            : null;
        })
        .toMatchObject({ policyId: "LOCK0", removable: false });
      await expectNoWcagViolations(page);
    });

    test.describe("AWS cluster and subnet usability", () => {
      const clusterSelect = (page: Page): Locator =>
        page.getByLabel("EKS Cluster");
      const namespaceSelect = (page: Page): Locator =>
        page.locator("#aws-namespace-select");
      const subnetBox = (page: Page, id: string): Locator =>
        page
          .getByRole("group", { name: "Subnets" })
          .getByRole("checkbox", { name: new RegExp(id) });

      async function routeAwsEnvironment(
        page: Page,
        config: Record<string, string>
      ): Promise<void> {
        await page.route("**/api/list-environments**", async (route) => {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              environments: [
                {
                  name: "dev",
                  provider: "aws",
                  status: "success",
                  credentialProfile: AWS_PROFILE,
                  config: {
                    accountId: AWS_ACCOUNT,
                    region: "us-west-2",
                    cluster: "eks-1",
                    namespace: "shop",
                    vpcId: "vpc-1",
                    ...config
                  }
                }
              ]
            })
          });
        });
      }

      async function openAwsEnvironmentEdit(page: Page): Promise<void> {
        const edit = page
          .getByRole("row")
          .filter({ hasText: AWS_PROFILE })
          .getByRole("button", { name: "edit" });
        await edit.focus();
        await page.keyboard.press("Enter");
        await expect(page.locator("#env-step-details")).toBeVisible();
      }

      // Records each setup request and refuses it, so no setup runs.
      async function captureSetupRequests(
        page: Page
      ): Promise<Array<Record<string, unknown>>> {
        const bodies: Array<Record<string, unknown>> = [];
        await page.route("**/api/operations", async (route) => {
          if (route.request().method() !== "POST") {
            await route.continue();
            return;
          }
          bodies.push(route.request().postDataJSON());
          await route.fulfill({
            status: 400,
            contentType: "application/json",
            body: JSON.stringify({
              error: "Setup is stubbed in this test.",
              code: "stubbed"
            })
          });
        });
        return bodies;
      }

      test("disables a CONFIG_MAP cluster and shows the command that enables access entries", async ({
        page,
        canvas
      }) => {
        await routeAwsProfileAndDiscovery(page, [
          awsDiscoveryBody({
            clusters: [
              awsCluster("eks-1"),
              awsCluster("legacy", {
                authenticationMode: "CONFIG_MAP",
                usable: false,
                unusableReason: "config-map"
              })
            ]
          })
        ]);
        await gotoCanvas(page, canvas, "environment");
        await openAwsEnvironmentWizard(page);

        await expect(page.locator("#aws-discover-status")).toHaveText(
          "Found 2 EKS clusters in us-west-2. 1 can be used."
        );
        await expect(clusterSelect(page)).toHaveValue("eks-1");
        const legacy = clusterSelect(page).locator('option[value="legacy"]');
        await expect(legacy).toHaveText("legacy (CONFIG_MAP authentication)");
        await expect(legacy).toBeDisabled();
        const note = page.locator("#aws-cluster-note");
        await expect(note).toBeVisible();
        await expect(note).toContainText(
          "legacy uses CONFIG_MAP authentication, which doesn't support access entries."
        );
        await expect(note.locator("code")).toHaveText(
          enableAccessEntriesCommand("legacy", "us-west-2")
        );
        await expect(clusterSelect(page)).toHaveAttribute(
          "aria-describedby",
          "aws-cluster-note"
        );
        await expectNoWcagViolations(page);
      });

      test("shows the selected cluster's VPC as text and follows a cluster change", async ({
        page,
        canvas
      }) => {
        const discovery = awsDiscoveryBody({
          clusters: [
            awsCluster("eks-1"),
            awsCluster("eks-2", { vpcId: "vpc-2" })
          ],
          vpcs: [
            { id: "vpc-1", name: "main (vpc-1)" },
            { id: "vpc-2", name: "vpc-2" }
          ],
          subnets: [
            awsSubnet("subnet-a", "private-a", "us-west-2a"),
            awsSubnet("subnet-b", "private-b", "us-west-2b"),
            awsSubnet("subnet-d", "", "us-west-2c", { vpcId: "vpc-2" }),
            awsSubnet("subnet-e", "", "us-west-2d", { vpcId: "vpc-2" })
          ]
        });
        await routeAwsProfileAndDiscovery(page, [discovery]);
        // A request that names a cluster gets that cluster's namespaces.
        const namespaceRequests: unknown[] = [];
        await page.route("**/api/discover", async (route) => {
          const body: unknown = route.request().postDataJSON();
          const cluster =
            typeof body === "object" && body !== null ?
              Reflect.get(body, "cluster")
            : undefined;
          if (typeof cluster !== "string") {
            await route.fallback();
            return;
          }
          namespaceRequests.push(cluster);
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              ...discovery,
              namespaces: ["default", `team-${cluster}`]
            })
          });
        });
        await gotoCanvas(page, canvas, "environment");
        await openAwsEnvironmentWizard(page);

        const vpc = page.getByLabel("VPC", { exact: true });
        const namespaceOption = (name: string): Locator =>
          namespaceSelect(page).locator(`option[value="${name}"]`);
        await expect(clusterSelect(page)).toHaveValue("");
        await expect(vpc).toHaveText("Select a cluster to see its VPC.");
        await expect(page.locator("select#aws-vpc-select")).toHaveCount(0);

        await clusterSelect(page).selectOption("eks-2");
        await expect(vpc).toHaveText("vpc-2");
        await expect(subnetBox(page, "subnet-d")).toBeChecked();
        await expect(subnetBox(page, "subnet-e")).toBeChecked();
        await expect(subnetBox(page, "subnet-a")).toHaveCount(0);
        await expect(namespaceOption("team-eks-2")).toHaveCount(1);
        await expect(namespaceSelect(page)).toHaveValue("default");
        await expect(namespaceSelect(page)).toBeEnabled();

        await clusterSelect(page).selectOption("eks-1");
        await expect(vpc).toHaveText("main (vpc-1)");
        await expect(subnetBox(page, "subnet-a")).toBeChecked();
        await expect(subnetBox(page, "subnet-d")).toHaveCount(0);
        await expect(namespaceOption("team-eks-1")).toHaveCount(1);
        await expect(namespaceOption("team-eks-2")).toHaveCount(0);
        await expect(page.locator("#aws-namespace-note")).toBeHidden();
        expect(namespaceRequests).toEqual(["eks-2", "eks-1"]);
      });

      test("disables a Local Zone subnet's checkbox", async ({
        page,
        canvas
      }) => {
        await routeAwsProfileAndDiscovery(page, [
          awsDiscoveryBody({
            subnets: [
              awsSubnet("subnet-a", "private-a", "us-west-2a"),
              awsSubnet("subnet-b", "private-b", "us-west-2b"),
              awsSubnet("subnet-lz", "edge", "us-west-2-lax-1a", {
                zoneKind: "local-zone"
              })
            ]
          })
        ]);
        await gotoCanvas(page, canvas, "environment");
        await openAwsEnvironmentWizard(page);

        const localZone = subnetBox(page, "subnet-lz");
        await expect(localZone).toBeDisabled();
        await expect(localZone).not.toBeChecked();
        await expect(
          page
            .getByRole("group", { name: "Subnets" })
            .locator("label")
            .filter({ hasText: "subnet-lz" })
        ).toContainText("us-west-2-lax-1a (Local Zone)");
        await expect(subnetBox(page, "subnet-a")).toBeChecked();
        await expect(subnetBox(page, "subnet-b")).toBeChecked();
        await expectNoWcagViolations(page);
      });

      test("says which permission is missing when the cluster list is denied", async ({
        page,
        canvas
      }) => {
        await routeAwsProfileAndDiscovery(page, [
          awsDiscoveryBody({
            clusters: [],
            errors: {
              clusters:
                "An error occurred (AccessDeniedException) when calling the ListClusters operation"
            },
            errorKinds: { clusters: "denied" }
          })
        ]);
        await gotoCanvas(page, canvas, "environment");
        await openAwsEnvironmentWizard(page);

        await expect(page.locator("#aws-discover-status")).toHaveText(
          "The signed-in identity can't list EKS clusters (eks:ListClusters)."
        );
        await expect(clusterSelect(page).locator("option")).toHaveText([
          "Clusters unavailable"
        ]);
        await expect(page.locator("#aws-discover-remediation")).toBeEmpty();
        await expect(page.locator("#deploy-btn")).toBeDisabled();
      });

      test("offers AWS sign-in when the CLI has no session, then clears it after Refresh", async ({
        page,
        canvas
      }) => {
        const remediationRequests: unknown[] = [];
        await page.route("**/api/run-remediation", async (route) => {
          remediationRequests.push(route.request().postDataJSON());
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ success: true })
          });
        });
        await routeAwsProfileAndDiscovery(page, [
          awsDiscoveryBody({
            clusters: [],
            subnets: [],
            errors: {
              clusters: "Unable to locate credentials",
              subnets: "Unable to locate credentials"
            },
            errorKinds: { clusters: "credentials", subnets: "credentials" },
            remediation: remediationView("aws-cli-login", {
              nextStep: "refresh-discovery"
            })
          }),
          awsDiscoveryBody()
        ]);
        await gotoCanvas(page, canvas, "environment");
        await openAwsEnvironmentWizard(page);

        await expect(page.locator("#aws-discover-status")).toHaveText(
          "The AWS CLI has no valid session. Sign in, then select Refresh."
        );
        const remediation = page.locator("#aws-discover-remediation");
        await expect(remediation).toContainText("Sign in to AWS CLI");
        await expect(remediation).toContainText("aws sso login");
        const run = remediation.getByRole("button", {
          name: COMMAND_RUN_LABEL
        });
        await expect(run).toBeVisible();
        await expectNoWcagViolations(page);

        await run.focus();
        await page.keyboard.press("Enter");
        await expect
          .poll(() => remediationRequests)
          .toEqual([
            {
              id: "aws-cli-login",
              params: { nextStep: "refresh-discovery" },
              confirmed: false
            }
          ]);

        await page.locator("#aws-refresh-btn").click();
        await expect(page.locator("#aws-discover-status")).toHaveText(
          "Found 1 EKS cluster in us-west-2."
        );
        await expect(remediation).toBeEmpty();
        await expect(clusterSelect(page)).toHaveValue("eks-1");
      });

      test("keeps Create Environment disabled while no usable cluster is selected", async ({
        page,
        canvas
      }) => {
        await routeAwsProfileAndDiscovery(page, [
          awsDiscoveryBody({
            clusters: [
              awsCluster("legacy", {
                authenticationMode: "CONFIG_MAP",
                usable: false,
                unusableReason: "config-map"
              }),
              awsCluster("new", {
                status: "CREATING",
                usable: false,
                unusableReason: "status"
              })
            ]
          })
        ]);
        const setupRequests = await captureSetupRequests(page);
        await gotoCanvas(page, canvas, "environment");
        await openAwsEnvironmentWizard(page);
        await page.getByLabel("Environment name").fill("dev");

        await expect(page.locator("#aws-discover-status")).toHaveText(
          "Found 2 EKS clusters in us-west-2. None can be used."
        );
        await expect(clusterSelect(page)).toHaveValue("");
        await expect(
          clusterSelect(page).locator('option[value="new"]')
        ).toHaveText("new (CREATING)");
        await expect(page.locator("#aws-cluster-note")).toContainText(
          "new is CREATING. Radius can use a cluster that is ACTIVE or UPDATING."
        );
        await expect(page.locator("#deploy-btn")).toBeDisabled();
        expect(setupRequests).toEqual([]);
      });

      test("keeps a changed subnet selection and namespace after Refresh", async ({
        page,
        canvas
      }) => {
        const discoveries = await routeAwsProfileAndDiscovery(page);
        await gotoCanvas(page, canvas, "environment");
        await openAwsEnvironmentWizard(page);

        await expect(subnetBox(page, "subnet-a")).toBeChecked();
        await subnetBox(page, "subnet-b").uncheck();
        await subnetBox(page, "subnet-c").check();
        await namespaceSelect(page).selectOption("shop");
        await expect(page.locator("#aws-infra-warning")).toContainText(
          "A public subnet is selected."
        );

        await page.locator("#aws-refresh-btn").click();
        await expect.poll(discoveries).toBe(2);
        await expect(page.locator("#aws-discover-status")).toHaveText(
          "Found 1 EKS cluster in us-west-2."
        );
        await expect(clusterSelect(page)).toHaveValue("eks-1");
        await expect(namespaceSelect(page)).toHaveValue("shop");
        await expect(subnetBox(page, "subnet-a")).toBeChecked();
        await expect(subnetBox(page, "subnet-b")).not.toBeChecked();
        await expect(subnetBox(page, "subnet-c")).toBeChecked();
        await expect(page.locator("#aws-restore-note")).toBeHidden();
      });

      test("names a removed saved subnet on edit and leaves it out of the request", async ({
        page,
        canvas
      }) => {
        await routeAwsProfileAndDiscovery(page);
        const setupRequests = await captureSetupRequests(page);
        await routeAwsEnvironment(page, {
          subnetIds: "subnet-a,subnet-b,subnet-gone"
        });
        await gotoCanvas(page, canvas, "environment");
        await openAwsEnvironmentEdit(page);

        const restoreNote = page.locator("#aws-restore-note");
        await expect(restoreNote).toBeVisible();
        await expect(restoreNote).toHaveText(
          "These saved subnets were removed from the selection: subnet-gone (not found in the cluster's VPC)."
        );
        await expect(subnetBox(page, "subnet-a")).toBeChecked();
        await expect(subnetBox(page, "subnet-b")).toBeChecked();
        await expect(namespaceSelect(page)).toHaveValue("shop");
        await expectNoWcagViolations(page);

        const save = page.locator("#deploy-btn");
        await expect(save).toBeEnabled();
        await save.click();
        await expect.poll(() => setupRequests.length).toBe(1);
        expect(setupRequests[0]).toMatchObject({
          provider: "aws",
          cluster: "eks-1",
          namespace: "shop",
          vpcId: "vpc-1",
          subnetIds: "subnet-a,subnet-b"
        });
      });

      test("restores the saved selection on edit after a failed discovery and Refresh", async ({
        page,
        canvas
      }) => {
        await routeAwsProfileAndDiscovery(page, [
          "network-failure",
          awsDiscoveryBody()
        ]);
        await routeAwsEnvironment(page, { subnetIds: "subnet-a,subnet-c" });
        await gotoCanvas(page, canvas, "environment");
        await openAwsEnvironmentEdit(page);

        await expect(page.locator("#aws-discover-status")).toHaveText(
          "Discovery error: Failed to fetch"
        );
        await expect(clusterSelect(page).locator("option")).toHaveText([
          "Clusters unavailable"
        ]);
        await expect(page.locator("#deploy-btn")).toBeDisabled();

        await page.locator("#aws-refresh-btn").click();
        await expect(clusterSelect(page)).toHaveValue("eks-1");
        await expect(namespaceSelect(page)).toHaveValue("shop");
        await expect(subnetBox(page, "subnet-a")).toBeChecked();
        await expect(subnetBox(page, "subnet-b")).not.toBeChecked();
        await expect(subnetBox(page, "subnet-c")).toBeChecked();
        await expect(page.locator("#aws-restore-note")).toBeHidden();
      });
    });

    test("deletes an AWS environment, naming the access entry before and the report after @safety", async ({
      page,
      canvas
    }) => {
      await setScenarioWithoutActiveDeployment(canvas, [
        `AWS_ROLE_ARN\tarn:aws:iam::${AWS_ACCOUNT}:role/radius-deploy-fixture`,
        `AWS_ACCOUNT_ID\t${AWS_ACCOUNT}`,
        "AWS_REGION\tus-west-2",
        "AWS_EKS_CLUSTER_NAME\tfixture-eks"
      ]);
      const deletion = canvas.driveEnvironmentDeletion({ state: "succeeded" });

      await gotoCanvas(page, canvas, "environment");
      await page.locator(".js-delete-env").first().click();
      const confirmTitle = page.locator("#env-confirm-title");
      await expect(confirmTitle).toHaveText("Delete environment?");
      await expect(page.locator("#env-confirm-message")).toContainText(
        "and the role's access entry on fixture-eks when nothing else can use it"
      );
      const deleteAccepted = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/api/delete-environment" &&
          response.request().method() === "POST"
      );
      await page.getByRole("button", { name: "Delete environment" }).click();
      const accepted = await deleteAccepted;
      expect(accepted.status()).toBe(202);
      const { operationId } = (await accepted.json()) as {
        operationId: string;
      };
      expect((await canvas.operationRecord(operationId)).stages).toContainEqual(
        expect.objectContaining({ id: "delete_aws_role_access" })
      );

      await waitForOperationState(page, operationId, "running");
      await deletion.release();

      await expect(confirmTitle).toHaveText("Environment deleted");
      const message = page.locator("#env-confirm-message");
      await expect(message).toContainText(
        "The progress panel lists what was removed from the deploy IAM role and the cluster's access, and what was kept."
      );
      await expect(
        message.getByRole("link", { name: "AWS IAM console" })
      ).toHaveAttribute(
        "href",
        "https://console.aws.amazon.com/iam/home#/roles"
      );
      await expectNoWcagViolations(page);
      const done = page.getByRole("button", { name: "Done" });
      await expect(done).toBeFocused();
      await done.click();
      await expect(page.locator("#env-progress-panel")).toBeVisible();
    });

    test("offers Repair on an AWS deploy that could not sign in and reports an intact trust @safety", async ({
      page,
      canvas
    }) => {
      const environment = "fixture-environment";
      const roleName = "radius-deploy-fixture";
      const roleArn = `arn:aws:iam::${AWS_ACCOUNT}:role/${roleName}`;
      const lockArn = `arn:aws:iam::${AWS_ACCOUNT}:policy/radius-lock-${roleName}`;
      const subject = `repo:${REPOSITORY}:environment:${environment}`;
      const [owner, name] = REPOSITORY.split("/");
      const idSubject = `repo:${owner}@7/${name}@42:environment:${environment}`;
      await canvas.seedState({
        ...baseCanvasState(canvas.workspacePath),
        deployStatus: "failed",
        deployErrorKind: "cloud-auth-drift",
        deployEnvName: environment,
        deployAttempt: { id: "attempt-1", targetRepo: REPOSITORY, environment }
      });
      const scenario = defaultFakeCliScenario();
      // Ahead of the default scenario's answer for the same read, which
      // describes an Azure environment.
      scenario.commands.unshift({
        tool: "gh",
        args: [
          "api",
          `/repos/${REPOSITORY}/environments/${environment}/variables?per_page=100`,
          "--jq",
          '.variables[] | .name + "\\t" + (.value // "")'
        ],
        stdout: [
          `AWS_ROLE_ARN\t${roleArn}`,
          "AWS_REGION\tus-west-2",
          `AWS_TRUST_SUBJECTS\t${JSON.stringify([subject])}`
        ].join("\n")
      });
      // Repair works the subjects out from GitHub, not from the variable,
      // using GitHub's stored spelling of the environment.
      scenario.commands.unshift(
        {
          tool: "gh",
          args: ["api", `/repos/${REPOSITORY}`, "--jq", ".id"],
          stdout: "42"
        },
        {
          tool: "gh",
          args: [
            "api",
            `/repos/${REPOSITORY}/environments/${environment}`,
            "-H",
            "X-GitHub-Api-Version: 2022-11-28"
          ],
          stdout: JSON.stringify({ name: environment })
        },
        {
          tool: "gh",
          args: [
            "api",
            `/repos/${REPOSITORY}`,
            "-H",
            "X-GitHub-Api-Version: 2022-11-28"
          ],
          stdout: JSON.stringify({
            full_name: REPOSITORY,
            id: 42,
            owner: { id: 7 }
          })
        },
        {
          tool: "gh",
          args: [
            "api",
            `/repos/${REPOSITORY}/actions/oidc/customization/sub`,
            "-H",
            "X-GitHub-Api-Version: 2022-11-28"
          ],
          stdout: JSON.stringify({
            use_default: true,
            use_immutable_subject: false
          })
        }
      );
      scenario.commands.push(
        {
          tool: "aws",
          argsPrefix: ["iam", "get-open-id-connect-provider"],
          stdout: JSON.stringify({ ClientIDList: ["sts.amazonaws.com"] })
        },
        {
          tool: "aws",
          argsPrefix: ["iam", "create-policy"],
          stdout: JSON.stringify({ Policy: { PolicyId: "LOCK1" } })
        },
        {
          tool: "aws",
          argsPrefix: ["iam", "get-policy"],
          stdout: JSON.stringify({ Policy: { PolicyId: "LOCK1" } })
        },
        {
          tool: "aws",
          args: [
            "iam",
            "get-role",
            "--role-name",
            roleName,
            "--output",
            "json"
          ],
          stdout: JSON.stringify({
            Role: {
              Arn: roleArn,
              AssumeRolePolicyDocument: {
                Version: "2012-10-17",
                Statement: [
                  {
                    Effect: "Allow",
                    Principal: {
                      Federated: `arn:aws:iam::${AWS_ACCOUNT}:oidc-provider/token.actions.githubusercontent.com`
                    },
                    Action: "sts:AssumeRoleWithWebIdentity",
                    Condition: {
                      StringEquals: {
                        "token.actions.githubusercontent.com:aud":
                          "sts.amazonaws.com",
                        "token.actions.githubusercontent.com:sub": [
                          subject,
                          idSubject
                        ]
                      }
                    }
                  }
                ]
              }
            }
          })
        },
        {
          tool: "aws",
          args: ["iam", "delete-policy", "--policy-arn", lockArn],
          stdout: ""
        }
      );
      await canvas.setScenario(scenario);
      await page.route("**/api/list-environments**", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            environments: [
              { name: environment, provider: "aws", status: "success" }
            ]
          })
        });
      });
      await page.route("**/api/deploy-status**", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            status: "failed",
            active: false,
            error:
              "Cloud authentication or authorization failed before any resource was deployed.",
            deployRunUrl: "",
            errorKind: "cloud-auth-drift",
            errorBranch: "",
            errorPaths: "",
            repairing: false,
            handoff: { pending: false, state: "idle" },
            attempt: { targetRepo: "", environment: "" }
          })
        });
      });

      await page.goto(
        `${canvas.baseUrl}/?page=deploying&application=todolist&environment=${environment}`
      );

      const repair = page.getByRole("button", { name: "Repair" });
      await expect(repair).toBeVisible();
      await expect(repair).toHaveAccessibleDescription(
        "Repair adds this environment back to its AWS deploy role's trust policy if it was removed. It changes nothing else."
      );
      await expect(
        page.getByRole("button", { name: "Re-verify credentials" })
      ).toBeVisible();
      await expectNoWcagViolations(page);
      await repair.focus();
      await page.keyboard.press("Enter");

      const status = page.getByRole("status").filter({
        hasText: `IAM role ${roleName} already trusts environment ${environment}`
      });
      await expect(status).toBeVisible();
      const awsCalls = (await canvas.cliCalls())
        .filter((call) => call.tool === "aws")
        .map((call) => call.args.slice(0, 2).join(" "));
      expect(awsCalls).toEqual([
        "sts get-caller-identity",
        "iam get-open-id-connect-provider",
        "iam create-policy",
        "iam get-policy",
        "iam get-role",
        "iam get-policy",
        "iam delete-policy"
      ]);
      await expectNoWcagViolations(page);
    });

    test("offers Remove lock at once for a lock left by a stopped setup @safety", async ({
      page,
      canvas
    }) => {
      const lockArn = `arn:aws:iam::${AWS_ACCOUNT}:policy/radius-lock-radius-deploy-fixture-app`;
      const operationId = await canvas.seedAwsLockWait(
        { policyArn: lockArn, policyId: "LOCK0" },
        { since: new Date().toISOString(), stopped: true }
      );
      await page.goto(
        `${canvas.baseUrl}/?page=environment&operationId=${operationId}`
      );

      const removeLock = page.getByRole("button", { name: "Remove lock" });
      await expect(removeLock).toBeVisible();
      await expect(removeLock).toHaveAccessibleDescription(
        /^This lock is from an earlier attempt that stopped: The setup of environment prod in fixture\/app \(operation op_chromium_aws_lock_holder\), which took it at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\. Remove it so this run can continue\.$/
      );
      await expectNoWcagViolations(page);
    });

    test("deletes the IAM role and policy a stopped AWS setup created, under its own lock, by keyboard @safety", async ({
      page,
      canvas
    }) => {
      const roleName = "radius-deploy-fixture-radius-app";
      const policyName = "radius-deploy-fixture-environment-1";
      const lockArn = `arn:aws:iam::${AWS_ACCOUNT}:policy/radius-lock-${roleName}`;
      const operationId = await canvas.seedInterruptedAwsSetup(
        { policyArn: lockArn, policyId: "LOCK0" },
        { createdRole: true }
      );
      const environmentPath = `/repos/${REPOSITORY}/environments/fixture-environment`;
      const aws = (args: string[], stdout: unknown = "") => ({
        tool: "aws" as const,
        args,
        stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout)
      });
      const scenario = defaultFakeCliScenario();
      scenario.commands.push(
        {
          tool: "gh",
          args: ["api", environmentPath],
          env: { GH_TOKEN: "fixture-repo-token" },
          stdout: JSON.stringify({ id: 123, name: "fixture-environment" })
        },
        {
          tool: "gh",
          args: ["api", "--method", "DELETE", environmentPath],
          env: { GH_TOKEN: "fixture-repo-token" },
          stdout: ""
        },
        // The setup's own lock is there, so the rollback replaces it.
        {
          tool: "aws",
          argsPrefix: ["iam", "create-policy"],
          exitCode: 254,
          stderr:
            "An error occurred (EntityAlreadyExists) when calling the CreatePolicy operation",
          times: 1
        },
        {
          tool: "aws",
          argsPrefix: ["iam", "create-policy"],
          stdout: JSON.stringify({ Policy: { PolicyId: "LOCK1" } })
        },
        {
          ...aws(
            ["iam", "get-policy", "--policy-arn", lockArn, "--output", "json"],
            {
              Policy: {
                PolicyId: "LOCK0",
                Description: JSON.stringify({
                  repo: REPOSITORY,
                  environment: "fixture-environment",
                  action: "setup",
                  operationId
                })
              }
            }
          ),
          times: 1
        },
        aws(
          ["iam", "get-policy", "--policy-arn", lockArn, "--output", "json"],
          { Policy: { PolicyId: "LOCK1" } }
        ),
        aws(["iam", "get-role", "--role-name", roleName, "--output", "json"], {
          Role: {
            Arn: `arn:aws:iam::${AWS_ACCOUNT}:role/${roleName}`,
            RoleId: "AROA1",
            AssumeRolePolicyDocument: {
              Version: "2012-10-17",
              Statement: []
            }
          }
        }),
        aws([
          "iam",
          "delete-role-policy",
          "--role-name",
          roleName,
          "--policy-name",
          policyName
        ]),
        aws(
          [
            "iam",
            "list-role-policies",
            "--role-name",
            roleName,
            "--output",
            "json"
          ],
          { PolicyNames: [] }
        ),
        aws(
          [
            "iam",
            "list-attached-role-policies",
            "--role-name",
            roleName,
            "--output",
            "json"
          ],
          { AttachedPolicies: [] }
        ),
        aws(["iam", "delete-role", "--role-name", roleName]),
        aws(["iam", "delete-policy", "--policy-arn", lockArn])
      );
      await canvas.setScenario(scenario);
      const awsWrites = async () =>
        (await canvas.cliCalls())
          .filter(
            (call) =>
              call.tool === "aws" &&
              /^(delete|create)-/.test(call.args[1] ?? "")
          )
          .map((call) => call.args.slice(0, 2).join(" "));
      await page.goto(
        `${canvas.baseUrl}/?page=environment&operationId=${operationId}`
      );

      await page.locator("#env-progress-details > summary").click();
      const inventory = page.locator("#env-progress-state");
      await expect(inventory).toContainText(`IAM role ${roleName}`);
      await expect(inventory).toContainText(
        `${policyName} on IAM role ${roleName}`
      );

      const pause = page.getByRole("button", { name: "Pause setup" });
      await pause.focus();
      await page.keyboard.press("Enter");
      const deleteSetup = page.getByRole("button", { name: "Delete setup" });
      await expect(deleteSetup).toBeVisible();
      await deleteSetup.focus();
      await page.keyboard.press("Enter");

      const dialog = page.locator("#env-rollback-modal");
      await expect(dialog).toBeVisible();
      const removes = dialog.locator("#env-rollback-remove li");
      await expect(removes).toHaveText([
        `${policyName} on IAM role ${roleName}`,
        `IAM role ${roleName}, if nothing else uses it`,
        `GitHub environment: ${REPOSITORY}:fixture-environment`,
        `Lock on IAM role ${roleName} (policy ID LOCK0)`
      ]);
      await expectNoWcagViolations(page);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      expect(await awsWrites()).toEqual([]);

      await deleteSetup.focus();
      await page.keyboard.press("Enter");
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Delete setup" }).focus();
      await page.keyboard.press("Enter");

      await expect(page.locator("#env-progress-title")).toHaveText(
        "Setup deleted",
        { timeout: 15_000 }
      );
      expect(await awsWrites()).toEqual([
        "iam create-policy",
        "iam delete-policy",
        "iam create-policy",
        "iam delete-role-policy",
        "iam delete-role",
        "iam delete-policy"
      ]);
      const record = await canvas.operationRecord(operationId);
      expect(record).toMatchObject({
        state: "cancelled",
        terminal: { reason: "rollback-complete" },
        context: { awsDeployIdentityLock: null },
        setupArtifacts: {
          awsRole: { state: "deleted" },
          awsRolePolicies: [{ state: "deleted" }],
          githubEnvironment: { state: "deleted" }
        }
      });
      await expectNoWcagViolations(page);
    });

    test("lists a restarted AWS setup's deploy identity lock and releases it when the setup is deleted, by keyboard @safety", async ({
      page,
      canvas
    }) => {
      const roleName = "radius-deploy-fixture-radius-app";
      const lockArn = `arn:aws:iam::${AWS_ACCOUNT}:policy/radius-lock-${roleName}`;
      const lockEntry = `Lock on IAM role ${roleName} (policy ID LOCK0)`;
      const operationId = await canvas.seedInterruptedAwsSetup({
        policyArn: lockArn,
        policyId: "LOCK0"
      });
      const environmentPath = `/repos/${REPOSITORY}/environments/fixture-environment`;
      const scenario = defaultFakeCliScenario();
      scenario.commands.push(
        {
          tool: "gh",
          args: ["api", environmentPath],
          env: { GH_TOKEN: "fixture-repo-token" },
          stdout: JSON.stringify({ id: 123, name: "fixture-environment" })
        },
        {
          tool: "gh",
          args: ["api", "--method", "DELETE", environmentPath],
          env: { GH_TOKEN: "fixture-repo-token" },
          stdout: ""
        },
        {
          tool: "aws",
          args: [
            "iam",
            "get-policy",
            "--policy-arn",
            lockArn,
            "--output",
            "json"
          ],
          stdout: JSON.stringify({ Policy: { PolicyId: "LOCK0" } })
        },
        {
          tool: "aws",
          args: ["iam", "delete-policy", "--policy-arn", lockArn],
          stdout: ""
        }
      );
      await canvas.setScenario(scenario);
      const deletedLock = async () =>
        (await canvas.cliCalls()).some(
          (call) =>
            call.tool === "aws" &&
            JSON.stringify(call.args) ===
              JSON.stringify(["iam", "delete-policy", "--policy-arn", lockArn])
        );
      await page.goto(
        `${canvas.baseUrl}/?page=environment&operationId=${operationId}`
      );

      await expect(page.locator("#env-progress-title")).toContainText(
        "Environment setup was interrupted"
      );
      await expect(
        page.getByRole("button", { name: "Continue setup" })
      ).toBeVisible();
      await page.locator("#env-progress-details > summary").click();
      const inventory = page.locator("#env-progress-state");
      await expect(inventory).toContainText("What exists right now");
      await expect(inventory).toContainText(lockEntry);

      const pause = page.getByRole("button", { name: "Pause setup" });
      await pause.focus();
      await page.keyboard.press("Enter");
      const deleteSetup = page.getByRole("button", { name: "Delete setup" });
      await expect(deleteSetup).toBeVisible();
      await deleteSetup.focus();
      await page.keyboard.press("Enter");

      const dialog = page.locator("#env-rollback-modal");
      await expect(dialog).toBeVisible();
      await expect(dialog.locator("#env-rollback-remove")).toContainText(
        lockEntry
      );
      await expect(
        dialog.locator("#env-rollback-keep-block")
      ).not.toContainText(lockEntry);
      await expectNoWcagViolations(page);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      expect(await deletedLock()).toBe(false);

      await deleteSetup.focus();
      await page.keyboard.press("Enter");
      await expect(dialog).toBeVisible();
      const confirmDelete = dialog.getByRole("button", {
        name: "Delete setup"
      });
      await confirmDelete.focus();
      await page.keyboard.press("Enter");

      await expect.poll(deletedLock).toBe(true);
      await expect(page.locator("#env-progress-title")).toHaveText(
        "Setup deleted",
        { timeout: 15_000 }
      );
      await expect
        .poll(async () => {
          const record = await canvas.operationRecord(operationId);
          const context = record.context as Record<string, unknown>;
          const terminal = record.terminal as Record<string, unknown> | null;
          return {
            state: record.state,
            reason: terminal?.reason ?? null,
            lock: context.awsDeployIdentityLock
          };
        })
        .toEqual({
          state: "cancelled",
          reason: "rollback-complete",
          lock: null
        });
      await expectNoWcagViolations(page);
    });

    // The cloud side of an AWS setup that creates its deploy identity: the
    // identity provider and the EKS Pod Identity Agent add-on exist, the role
    // and the app roles' permissions boundary do not yet, and the deploy
    // identity lock is free.
    function awsDeployIdentityCommands(): FakeCliCommand[] {
      const roleName = defaultAwsDeployRoleName(REPOSITORY);
      const lockPolicy = {
        Policy: {
          PolicyName: `radius-lock-${roleName}`,
          PolicyId: "LOCK1",
          Arn: `arn:aws:iam::${AWS_ACCOUNT}:policy/radius-lock-${roleName}`,
          CreateDate: new Date().toISOString()
        }
      };
      const boundary = awsAppBoundary(
        AWS_ACCOUNT,
        RETRY_REPOSITORY_ID,
        RETRY_ENVIRONMENT
      );
      const notFound = (operation: string) => ({
        exitCode: 254,
        stderr: `An error occurred (NoSuchEntity) when calling the ${operation} operation: The entity cannot be found.`
      });
      const aws = (
        argsPrefix: string[],
        stdout: unknown,
        fields: Partial<FakeCliCommand> = {}
      ): FakeCliCommand => ({
        tool: "aws",
        argsPrefix,
        stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout),
        ...fields
      });
      return [
        aws(["eks", "describe-cluster"], {
          cluster: {
            name: "eks-1",
            arn: `arn:aws:eks:us-west-2:${AWS_ACCOUNT}:cluster/eks-1`,
            status: "ACTIVE",
            accessConfig: { authenticationMode: "API" },
            resourcesVpcConfig: {
              vpcId: "vpc-1",
              subnetIds: ["subnet-a", "subnet-b"]
            }
          }
        }),
        aws(["eks", "describe-addon"], {
          addon: { addonName: "eks-pod-identity-agent", status: "ACTIVE" }
        }),
        aws(
          [
            "iam",
            "create-policy",
            "--policy-name",
            lockPolicy.Policy.PolicyName
          ],
          lockPolicy
        ),
        aws(
          ["iam", "get-policy", "--policy-arn", lockPolicy.Policy.Arn],
          lockPolicy
        ),
        // The permissions boundary for the environment's app roles.
        aws(
          ["iam", "get-policy", "--policy-arn", boundary.arn],
          "",
          notFound("GetPolicy")
        ),
        aws(["iam", "create-policy", "--path", boundary.path], {
          Policy: {
            PolicyName: boundary.name,
            Arn: boundary.arn,
            DefaultVersionId: "v1"
          }
        }),
        aws(["iam", "delete-policy"], ""),
        aws(["iam", "list-open-id-connect-providers"], {
          OpenIDConnectProviderList: [
            {
              Arn: `arn:aws:iam::${AWS_ACCOUNT}:oidc-provider/token.actions.githubusercontent.com`
            }
          ]
        }),
        aws(["iam", "get-open-id-connect-provider"], {
          Url: "token.actions.githubusercontent.com",
          ClientIDList: ["sts.amazonaws.com"],
          ThumbprintList: []
        }),
        aws(["iam", "get-role"], "", notFound("GetRole")),
        aws(["iam", "create-role"], {
          Role: {
            RoleName: roleName,
            RoleId: "AROA1",
            Arn: `arn:aws:iam::${AWS_ACCOUNT}:role/${roleName}`,
            Path: "/"
          }
        }),
        aws(["iam", "get-role-policy"], "", notFound("GetRolePolicy")),
        aws(["iam", "put-role-policy"], ""),
        aws(["eks", "create-access-entry"], {
          accessEntry: {
            principalArn: `arn:aws:iam::${AWS_ACCOUNT}:role/${roleName}`
          }
        }),
        aws(["eks", "associate-access-policy"], {})
      ];
    }

    test("retries an AWS setup after failed verification with one new run that Pause and Continue keep @safety", async ({
      page,
      canvas
    }) => {
      test.setTimeout(120_000);
      const restoreFetch = installOfflineStatePackageRegistry();
      try {
        await routeAwsProfileAndDiscovery(page);
        const scenario = defaultFakeCliScenario();
        scenario.commands.push(...(await workflowTemplateCommands()));
        await canvas.setScenario(scenario);
        const newRunStatus = verifyRunCommands(RETRY_NEW_RUN_ID, {
          status: "in_progress",
          conclusion: null
        });
        scenario.commands.unshift(
          ...retrySetupGitHubCommands([
            "RADIUS_MANAGED",
            "RADIUS_STATE_BACKEND",
            "RADIUS_STATE_REGISTRY",
            "RADIUS_STATE_ARCHIVE",
            "RADIUS_CREDENTIAL_PROFILE"
          ])
        );
        scenario.commands.push(
          ...(await existingWorkflowCommands("aws", true)),
          ghCommand(
            [
              "api",
              `/repos/${REPOSITORY}/environments/${RETRY_ENVIRONMENT}/variables?per_page=100`
            ],
            JSON.stringify({ total_count: 0, variables: [] })
          ),
          ...awsDeployIdentityCommands(),
          ghCommand(
            ["api", `/repos/${REPOSITORY}/environments?per_page=100&page=1`],
            JSON.stringify({
              total_count: 1,
              environments: [{ id: 123, name: RETRY_ENVIRONMENT }]
            })
          ),
          ...verifyRunCommands(
            RETRY_FAILED_RUN_ID,
            { status: "completed", conclusion: "failure" },
            {
              step: "Verify EKS Access",
              log: "Unable to connect to the server: dial tcp 192.0.2.10:443: i/o timeout"
            }
          ),
          ...newRunStatus
        );
        await canvas.setScenario(scenario);

        await gotoCanvas(page, canvas, "environment");
        await openAwsEnvironmentWizard(page);
        await page.getByLabel("Environment name").fill(RETRY_ENVIRONMENT);
        const started = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === "/api/operations" &&
            response.request().method() === "POST"
        );
        await page.locator("#deploy-btn:not([disabled])").click();
        const { operationId } = await (await started).json();
        await retryAfterFailedVerification(page, canvas, {
          scenario,
          newRunStatus,
          operationId,
          failure: {
            code: "verify-run-failed",
            message:
              "Credential verification failed. Failed step: Verify EKS Access."
          }
        });
      } finally {
        restoreFetch();
      }
    });

    test("pauses an AWS setup during the deploy identity lock wait and continues from Authorize deploy identity by keyboard @safety", async ({
      page,
      canvas
    }) => {
      const ops = await import("../../src/operations.js");
      const { createAwsEnvironmentAccess } =
        await import("../../src/server/services/aws-environment-access.js");
      const { runEnvironmentOperationWorkflow } =
        await import("../../src/server/services/environment-operation.js");
      const { honorStopBoundary } =
        await import("../../src/server/services/operation-stop-boundary.js");
      const { successfulSelectedGhExecutor } =
        await import("../support/server/selected-gh.js");
      const persist = () => ops.operations.persist();
      const unexpected = (what: string) => () => {
        throw new Error(`unexpected ${what}`);
      };
      const awsCommands: string[] = [];
      // Another run holds the deploy identity lock for the whole test, so every
      // run waits at the lock until the customer pauses it.
      const access = createAwsEnvironmentAccess<
        NonNullable<ReturnType<typeof ops.operations.get>>
      >({
        async runAws(args) {
          const command = args.slice(0, 2).join(" ");
          awsCommands.push(command);
          const ok = (stdout: unknown) => ({
            code: 0,
            stdout:
              typeof stdout === "string" ? stdout : JSON.stringify(stdout),
            stderr: ""
          });
          switch (command) {
            case "--version":
              return ok("aws-cli/2.17.0 Python/3.11 Linux/6");
            case "sts get-caller-identity":
              return ok({ Account: AWS_ACCOUNT });
            case "eks describe-cluster":
              return ok({
                cluster: {
                  status: "ACTIVE",
                  accessConfig: { authenticationMode: "API" }
                }
              });
            case "eks describe-addon":
              return ok({ addon: { status: "ACTIVE" } });
            case "iam create-policy":
              return {
                code: 254,
                stdout: "",
                stderr:
                  "An error occurred (EntityAlreadyExists) when calling the CreatePolicy operation"
              };
            case "iam get-policy":
              return ok({
                Policy: {
                  PolicyId: "LOCK0",
                  CreateDate: new Date().toISOString()
                }
              });
            default:
              throw new Error(`unexpected aws ${args.join(" ")}`);
          }
        },
        async runGitHubJson(apiPath) {
          if (apiPath === `/repos/${REPOSITORY}`) {
            return {
              ok: true,
              status: 200,
              json: { full_name: REPOSITORY, id: 42, owner: { id: 7 } }
            };
          }
          return { ok: false, status: 404, json: null };
        },
        environments: {
          listEnvironmentNames: unexpected("environment listing"),
          readEnvironmentVariables: unexpected("variable read")
        },
        sleep: (milliseconds) =>
          new Promise((resolve) =>
            setTimeout(resolve, Math.min(milliseconds, 50))
          ),
        now: () => Date.now(),
        isStopRequested: ops.shouldStop,
        isStoppedOperation: (operationId: string) => {
          const holder = ops.operations.get(operationId);
          return Boolean(holder) && ops.isTerminalState(holder.state);
        },
        operationId: (operation) => operation.operationId,
        operations: {
          getContext: (operation) => operation.context ?? {},
          enterStage: ops.enterStage,
          setStageState: ops.setStageState,
          addLegacyStep: ops.addLegacyStep,
          setContext: ops.setContext,
          touch: (operation) => {
            ops.touchOperation(operation);
          }
        },
        store: { persist },
        stageAuthorizeIdentity: ops.STAGE_AUTHORIZE_IDENTITY,
        errorMessage: (error) =>
          error instanceof Error ? error.message : String(error)
      });
      const executor = successfulSelectedGhExecutor({
        login: "repo-user",
        run: unexpected("gh command")
      });
      // The real setup coordinator and stop boundary; only GitHub and AWS
      // are scripted.
      canvas.setEnvironmentOperationRunner(async (operationId) => {
        const operation = ops.operations.get(operationId);
        if (!operation) throw new Error("Setup operation was not saved.");
        await runEnvironmentOperationWorkflow(operation, executor, {
          isStopped: () => false,
          preflightRepoAdmin: async () => "",
          preflightGhcrPackageWriteAccess: async () => ({ ok: true }),
          guardStopBoundary: (target, boundary) =>
            honorStopBoundary({ operation: target, boundary, persist }),
          readGitHubJson: async (apiPath) => ({
            ok: true,
            status: 200,
            json:
              apiPath.includes("/variables") ?
                { variables: [] }
              : { name: "dev", id: 77 },
            stderr: ""
          }),
          setCanonicalEnvironment: ops.setCanonicalEnvironment,
          recordGitHubEnvironment: ops.recordGitHubEnvironment,
          promoteCreatedGitHubEnvironment: ops.promoteCreatedGitHubEnvironment,
          addLegacyStep: (target, text) => {
            ops.addLegacyStep(target, text);
          },
          persistEnvironmentResolution: async () => {
            await persist();
            return true;
          },
          persistProviderMutation: persist,
          finalizeEnvironmentResolutionFailure: unexpected("setup failure"),
          getOperation: (id) => ops.operations.get(id),
          setupServices: {
            authorizeAzure: unexpected("Azure authorization"),
            configureEnvironment: unexpected("Configure environment")
          },
          setupAwsDeployIdentity: (target, request, selected) =>
            access.setup(target, request, selected),
          releaseAwsDeployIdentity: (target) => access.release(target),
          now: () => Date.now()
        });
      });
      await routeAwsProfileAndDiscovery(page);
      await gotoCanvas(page, canvas, "environment");
      await openAwsEnvironmentWizard(page);
      await page.getByLabel("Environment name").fill("dev");
      const started = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/api/operations" &&
          response.request().method() === "POST"
      );
      const create = page.locator("#deploy-btn:not([disabled])");
      await create.focus();
      await page.keyboard.press("Enter");
      const response = await started;
      expect(response.status()).toBe(202);
      const { operationId } = await response.json();
      const recordState = async () =>
        (await canvas.operationRecord(operationId)).state;

      const stages = page.locator("#env-progress-panel .env-progress__stage");
      const pausedStages = [
        /^‖Authorize deploy identity — paused$/,
        /Configure environment — skipped$/,
        /Verify credentials — skipped$/
      ];
      const waitingForLock = [
        /Authorize deploy identity — running$/,
        /Configure environment — pending$/,
        /Verify credentials — pending$/
      ];
      await expect(stages).toHaveText(waitingForLock);
      await expect(page.locator("#env-progress-panel")).toContainText(
        "Waiting for the lock on IAM role"
      );
      const pause = page.getByRole("button", { name: "Pause setup" });
      await pause.focus();
      await page.keyboard.press("Enter");

      // Nothing changed in AWS, so authorization has not started, and
      // Continue starts there rather than past it.
      await expect.poll(recordState).toBe("cancelled");
      await expect(stages).toHaveText(pausedStages, { timeout: 15_000 });
      await expect(page.locator("#env-progress-panel")).toContainText(
        "Paused before any AWS change. Nothing was created in AWS."
      );
      const continueSetup = page.getByRole("button", {
        name: "Continue setup"
      });
      await expect(continueSetup).toHaveAccessibleDescription(
        "Radius continues from Authorize the deploy identity and reuses the resources it already recorded."
      );
      await expectNoWcagViolations(page);
      const createdPolicies = awsCommands.filter(
        (command) => command === "iam create-policy"
      ).length;
      await continueSetup.focus();
      await page.keyboard.press("Enter");

      // Continue waits for the lock again, and only authorization is running.
      await expect
        .poll(
          () =>
            awsCommands.filter((command) => command === "iam create-policy")
              .length
        )
        .toBeGreaterThan(createdPolicies);
      await expect(stages).toHaveText(waitingForLock, { timeout: 15_000 });
      await expect(
        page.locator("#env-progress-panel .env-progress__stage--running")
      ).toHaveCount(1);

      await page.getByRole("button", { name: "Pause setup" }).focus();
      await page.keyboard.press("Enter");
      await expect.poll(recordState).toBe("cancelled");
      await expect(stages).toHaveText(pausedStages, { timeout: 15_000 });
      expect(awsCommands).not.toContain("iam get-role");
      await expectNoWcagViolations(page);
    });
  });

  test("keeps unsupported credential profiles out of environment creation @safety", async ({
    page,
    canvas
  }) => {
    await page.route("**/api/credential-profiles**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          profiles: [
            {
              name: "fixture-aws",
              provider: "aws",
              status: "verified"
            },
            {
              name: "fixture-future",
              provider: "future-cloud",
              status: "verified"
            }
          ]
        })
      });
    });

    await gotoCanvas(page, canvas, "credentials");
    for (const name of ["fixture-aws", "fixture-future"]) {
      const row = page.getByRole("row").filter({ hasText: name });
      await expect(row).toBeVisible();
      await expect(
        row.getByRole("button", { name: "Create Env" })
      ).toBeDisabled();
      await expect(row.locator(".js-cred-createenv")).toHaveCount(0);
    }

    await gotoCanvas(page, canvas, "environment");
    await page.getByRole("button", { name: "New Environment" }).click();
    const profileButton = page.locator("#env-profile-button");
    await profileButton.click();
    await expect(profileButton).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator("#env-profile-options")).toBeEmpty();
    await expect(page.locator("#env-profile-empty")).toHaveText(
      "No supported credential profiles yet."
    );
    await expect(page.locator("#env-step1-next")).toBeDisabled();
  });

  test("exposes setup service failure details and diagnostic download through the real task owner by keyboard @safety", async ({
    page,
    canvas
  }) => {
    const ops = await import("../../src/operations.js");
    const { createAzureSetupService } =
      await import("../../src/server/services/azure-setup.js");
    const { setupStageResult } =
      await import("../../src/server/services/setup-outcome.js");
    const { createAzureAutoSetupTestDependencies } =
      await import("../support/server/azure-auto-setup.js");
    let finalizations = 0;
    const diagnostics: Array<{ code: string; message: string }> = [];
    const service = createAzureSetupService(
      createAzureAutoSetupTestDependencies({
        operations: {
          get: (id) => ops.operations.get(id),
          isStale: ops.isStale,
          enterStage: ops.enterStage,
          persist: () => ops.operations.persist(),
          report: (diagnostic) => diagnostics.push(diagnostic)
        },
        external: { getSelectedGitHubExecutor: () => undefined },
        finalizeSetupFailure: async (operation) => {
          expect(operation?.operationId).toMatch(/^op_/);
          finalizations += 1;
          throw new Error("private finalizer exception");
        }
      })
    );
    canvas.setEnvironmentOperationRunner(async (operationId) => {
      const operation = ops.operations.get(operationId);
      if (!operation) throw new Error("Setup operation was not saved.");
      ops.enterStage(operation, ops.STAGE_AUTHORIZE_IDENTITY);
      const outcome = await service({
        data: {
          repo: REPOSITORY,
          environment: "fixture-environment",
          operationId,
          resourceGroup: "fixture-resource-group",
          cluster: "fixture-cluster",
          subscriptionId: PROFILE_SUBSCRIPTION_ID
        }
      });
      expect(outcome).toMatchObject({
        kind: "failed",
        status: 500,
        body: { code: "setup-handler-failed" }
      });
      // Use the production outcome conversion; the real task owner, not the
      // fixture, must terminalize the operation after the service rejects it.
      setupStageResult(outcome);
    });
    const selected = {
      id: "fixture-cluster",
      name: "Fixture Cluster",
      resourceGroup: "fixture-resource-group"
    };
    const scenario = defaultFakeCliScenario();
    scenario.commands.push(
      ...azureDiscoveryCommands({
        subscriptionId: PROFILE_SUBSCRIPTION_ID,
        clusters: [selected],
        selected,
        namespaces: ["default"]
      })
    );
    await canvas.setScenario(scenario);
    await gotoCanvas(page, canvas, "environment");
    await openEnvironmentWizard(page);
    await expect(page.locator("#env-gh-identity-note")).toContainText(
      "Ready to configure deployments"
    );
    await page.getByLabel("Environment name").fill("fixture-environment");
    await page.getByRole("button", { name: "Re-check" }).click();
    await expect(page.locator("#env-gh-identity-note")).toContainText(
      "Ready to configure deployments"
    );
    await page
      .getByLabel("Resource Group", { exact: true })
      .selectOption(selected.resourceGroup);
    await expect(page.getByLabel("Cluster", { exact: true })).toHaveValue(
      selected.id
    );
    const started = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/operations" &&
        response.request().method() === "POST"
    );
    await page.locator("#deploy-btn:not([disabled])").click();
    const payload = await (await started).json();
    expect(payload.operationId).toMatch(/^op_/);
    await expect
      .poll(
        async () => (await canvas.operationRecord(payload.operationId)).state
      )
      .toBe("failed");
    const record = await canvas.operationRecord(payload.operationId);
    expect(record.failure).toMatchObject({
      code: "server-owned-task-failed",
      message: expect.stringContaining(
        "Setup could not finish reporting its outcome."
      )
    });
    expect(finalizations).toBe(1);
    expect(diagnostics).toEqual([
      { code: "setup-handler-failed", message: "private finalizer exception" }
    ]);
    await page.goto(
      `${canvas.baseUrl}/?page=environment&operationId=${payload.operationId}`
    );
    await expect(page.locator("#env-progress-panel")).toContainText(
      "Setup could not finish reporting its outcome. In the Environments panel, open Show details and select Download diagnostic snapshot to review the recorded status before deciding whether to retry."
    );
    await expect(page.locator("body")).not.toContainText(
      "private finalizer exception"
    );
    const details = page.locator("#env-progress-details > summary");
    await expect(details).toHaveText("Show details");
    await details.focus();
    await page.keyboard.press("Enter");
    const downloadButton = page.getByRole("button", {
      name: "Download diagnostic snapshot"
    });
    await expect(downloadButton).toBeVisible();
    await downloadButton.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", {
      name: "Download diagnostic snapshot"
    });
    await expect(dialog).toBeVisible();
    await expectNoWcagViolations(page);
    const downloadLink = dialog.getByRole("link", {
      name: "Download snapshot"
    });
    await downloadLink.focus();
    const downloading = page.waitForEvent("download");
    await page.keyboard.press("Enter");
    const download = await downloading;
    const filename = await download.path();
    if (!filename) throw new Error("Diagnostic download has no local path.");
    const snapshot = await fs.readFile(filename, "utf8");
    expect(JSON.parse(snapshot)).toMatchObject({
      identifierProfile: "support_safe",
      operation: {
        operationId: payload.operationId,
        lifecycle: { state: "failed", currentStage: "authorize_identity" },
        failure: { classification: "unknown", stage: "authorize_identity" }
      }
    });
    expect(snapshot).not.toContain("private finalizer exception");
    await expect(dialog).toBeHidden();
    await expect(downloadButton).toBeFocused();
    await expectNoWcagViolations(page);
  });

  test("keeps composed service-principal retry and cleanup results durable across navigation and downloads redacted diagnostics by keyboard @safety", async ({
    page,
    canvas
  }) => {
    const finishOperation: { current: (() => void) | null } = { current: null };
    let principalCreates = 0;
    let environmentDeletes = 0;
    canvas.setEnvironmentOperationRunner(async (operationId) => {
      await new Promise<void>((resolve) => {
        finishOperation.current = resolve;
      });
      const ops = await import("../../src/operations.js");
      const { ensureServicePrincipal, finalizeSetupFailure } =
        await import("../../src/runtime/environment-setup-effects.js");
      const operation = ops.operations.get(operationId);
      if (!operation) throw new Error("Setup operation was not saved.");
      ops.enterStage(operation, "authorize_identity");
      ops.recordGitHubEnvironment(operation, {
        state: "created",
        repo: REPOSITORY,
        name: "fixture-environment",
        providerId: "123"
      });
      const principal = await ensureServicePrincipal(
        "fixture-app-id",
        async (args) => {
          if (args[2] === "create") principalCreates += 1;
          else if (args[2] !== "show")
            throw new Error("Unexpected directory command.");
          return {
            code: 1,
            stdout: "",
            stderr: "Request_ResourceNotFound: directory not ready"
          };
        },
        {
          isStopped: () => false,
          operation,
          persist: () => ops.operations.persist()
        },
        async () => true,
        async () => {}
      );
      if (principal.ok || principal.stopped)
        throw new Error("Expected the bounded create attempts to fail.");
      await finalizeSetupFailure(operation, {
        status: 400,
        code: "sp-failed",
        error: principal.stderr,
        stage: "authorize_identity",
        readEnvironment: async () => ({
          code: 0,
          stdout: JSON.stringify({ id: 123 }),
          stderr: ""
        }),
        runDeleteEnvironment: async (args) => {
          expect(args).toContain("DELETE");
          environmentDeletes += 1;
        }
      });
    });
    const selected = {
      id: "fixture-cluster",
      name: "Fixture Cluster",
      resourceGroup: "fixture-resource-group"
    };
    const scenario = defaultFakeCliScenario();
    scenario.commands.push(
      ...azureDiscoveryCommands({
        subscriptionId: PROFILE_SUBSCRIPTION_ID,
        clusters: [selected],
        selected,
        namespaces: ["default"]
      })
    );
    await canvas.setScenario(scenario);

    await gotoCanvas(page, canvas, "environment");
    await openEnvironmentWizard(page);
    const githubReadiness = page.locator("#env-gh-identity-note");
    await expect(githubReadiness).toContainText(
      "Ready to configure deployments"
    );
    await page.getByLabel("Environment name").fill("fixture-environment");
    await page.getByRole("button", { name: "Re-check" }).click();
    await expect(githubReadiness).toContainText(
      "Ready to configure deployments"
    );
    const resourceGroup = page.getByLabel("Resource Group", { exact: true });
    const cluster = page.getByLabel("Cluster", { exact: true });
    await expect(
      resourceGroup.locator('option[value="__custom__"]')
    ).toHaveCount(0);
    await resourceGroup.selectOption(selected.resourceGroup);
    await expect(cluster).toHaveValue(selected.id);
    await expect(cluster.locator('option[value="__custom__"]')).toHaveCount(0);

    const operationResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/operations" &&
        response.request().method() === "POST"
    );
    const createEnvironment = page.locator("#deploy-btn:not([disabled])");
    await expect(createEnvironment).toHaveText("Create Environment");
    await createEnvironment.click();
    const result = (await (await operationResponse).json()) as {
      operationId: string;
    };
    expect(result.operationId).toMatch(/^op_/);
    await expect(page.locator("body")).not.toContainText(PLACEHOLDER_SECRET);

    await page.goto(
      `${canvas.baseUrl}/?page=environment&operationId=${result.operationId}`
    );
    await expect(page.locator("#env-progress-panel")).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Download diagnostic snapshot" })
    ).toBeHidden();
    const activity = page.locator("#env-progress-activity");
    await expect(activity).toHaveAttribute("aria-live", "polite");
    await gotoCanvas(page, canvas, "credentials");
    await expect(page.locator("#cred-landing")).toBeVisible();
    const finishServerOperation = finishOperation.current;
    if (finishServerOperation) finishServerOperation();
    await expect
      .poll(
        async () =>
          await page.evaluate(async (operationId) => {
            const response = await fetch(`/api/operations/${operationId}`);
            const payload = (await response.json()) as {
              operation?: { state?: string };
            };
            return payload.operation?.state;
          }, result.operationId)
      )
      .toBe("failed");
    expect(principalCreates).toBe(6);
    expect(environmentDeletes).toBe(1);
    await page.goto(
      `${canvas.baseUrl}/?page=environment&operationId=${result.operationId}`
    );
    // Resuming shows the durable server outcome, never a browser-cancellation
    // story, even though the page that started it was torn down twice. The
    // resumed panel is what narrates it: the top-nav chip defers to the inline
    // panel whenever the panel is on screen, so asserting the chip here would
    // be asserting that the panel failed to come back.
    const resumedPanel = page.locator("#env-progress-panel");
    await expect(resumedPanel).toBeVisible();
    await expect(resumedPanel).toContainText(
      'Creating environment "fixture-environment" failed.'
    );
    await expect(page.locator("body")).not.toContainText("cancelled");
    await expect(page.locator("body")).not.toContainText("Cancelled");
    await resumedPanel.locator("#env-progress-details > summary").click();
    const diagnosticButton = page.getByRole("button", {
      name: "Download diagnostic snapshot"
    });
    await expect(diagnosticButton).toBeVisible();
    await expectVerticallyAligned(
      diagnosticButton,
      page.locator("#env-progress-diagnostics-note")
    );
    await diagnosticButton.focus();
    await page.keyboard.press("Enter");
    const diagnosticDialog = page.getByRole("dialog", {
      name: "Download diagnostic snapshot"
    });
    await expect(diagnosticDialog).toBeVisible();
    await expect(
      diagnosticDialog.getByLabel("Include contextual identifiers")
    ).not.toBeChecked();
    const includeCheckbox = diagnosticDialog.getByLabel(
      "Include contextual identifiers"
    );
    const includeLabel = diagnosticDialog.locator(
      'label[for="env-diagnostics-include-identifiers"]'
    );
    await expectVerticallyAligned(includeCheckbox, includeLabel);
    await expectNoWcagViolations(page);
    const diagnosticLink = diagnosticDialog.getByRole("link", {
      name: "Download snapshot"
    });
    await diagnosticLink.focus();
    await expect(diagnosticLink).toBeFocused();
    const downloadStarted = page.waitForEvent("download");
    await page.keyboard.press("Enter");
    const download = await downloadStarted;
    expect(download.suggestedFilename()).toBe(
      "radius-environment-operation-diagnostics.json"
    );
    const diagnosticPath = await download.path();
    if (diagnosticPath === null) {
      throw new Error("Playwright did not retain the diagnostic download.");
    }
    const diagnosticText = await fs.readFile(diagnosticPath, "utf8");
    expect(diagnosticText).not.toContain(REPOSITORY);
    expect(diagnosticText).not.toContain("fixture-environment");
    expect(diagnosticText).not.toContain(PLACEHOLDER_SECRET);
    expect(JSON.parse(diagnosticText)).toMatchObject({
      diagnosticSchemaVersion: 2,
      identifierProfile: "support_safe",
      contextualIdentifiers: null,
      operation: {
        operationId: result.operationId,
        lifecycle: { state: "failed" }
      }
    });
    await expect(diagnosticDialog).toBeHidden();
    await expect(diagnosticButton).toBeFocused();
    await expect(page.locator("#env-progress-diagnostics-status")).toHaveText(
      "Diagnostic snapshot download started."
    );

    await diagnosticButton.click();
    await expect(diagnosticDialog).toBeVisible();
    await diagnosticDialog.getByLabel("Include contextual identifiers").check();
    await expect(diagnosticDialog.getByText(REPOSITORY)).toBeVisible();
    await expect(
      diagnosticDialog.getByText("fixture-environment", { exact: true })
    ).toBeVisible();
    await expect(diagnosticDialog.getByText("repo-user")).toBeVisible();
    const reviewedCheckbox = diagnosticDialog.getByLabel(
      "I reviewed these identifiers"
    );
    const reviewedLabel = diagnosticDialog.locator(
      'label[for="env-diagnostics-reviewed-identifiers"]'
    );
    await expectVerticallyAligned(reviewedCheckbox, reviewedLabel);
    await expectNoWcagViolations(page);
    await diagnosticDialog.getByLabel("I reviewed these identifiers").check();
    const contextualDownloadStarted = page.waitForEvent("download");
    await diagnosticLink.click();
    const contextualDownload = await contextualDownloadStarted;
    const contextualPath = await contextualDownload.path();
    if (contextualPath === null) {
      throw new Error(
        "Playwright did not retain the contextual diagnostic download."
      );
    }
    const contextualText = await fs.readFile(contextualPath, "utf8");
    expect(contextualText).not.toContain(PLACEHOLDER_SECRET);
    expect(JSON.parse(contextualText)).toMatchObject({
      diagnosticSchemaVersion: 2,
      identifierProfile: "support_safe_with_identifiers",
      contextualIdentifiers: {
        repository: REPOSITORY,
        branch: WORKTREE_BRANCH,
        environment: "fixture-environment",
        githubLogin: "repo-user",
        omittedFieldCount: 0
      }
    });
    await expect(diagnosticDialog).toBeHidden();
    await expect(diagnosticButton).toBeFocused();
    await expect(page.locator("#env-progress-diagnostics-status")).toHaveText(
      "Diagnostic snapshot download started."
    );

    await page.route(
      `**/api/operations/${result.operationId}/diagnostics`,
      async (route) => {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: '{"code":"diagnostic-export-unavailable"}'
        });
      }
    );
    await diagnosticButton.click();
    await diagnosticLink.click();
    await expect(diagnosticDialog).toBeVisible();
    await expect(diagnosticDialog.getByRole("alert")).toContainText(
      "could not download the support-safe diagnostic snapshot"
    );
    await page.unroute(`**/api/operations/${result.operationId}/diagnostics`);
    await diagnosticDialog.getByRole("button", { name: "Cancel" }).click();

    expect(bodyFor(canvas, "/api/operations")).toMatchObject({
      repo: REPOSITORY,
      environment: "fixture-environment",
      branch: WORKTREE_BRANCH,
      resourceGroup: "fixture-resource-group",
      cluster: "fixture-cluster"
    });
    await expect(page.locator("body")).not.toContainText(PLACEHOLDER_SECRET);
  });

  test("follows the latest setup detail until the user scrolls up", async ({
    page,
    canvas
  }) => {
    await page.clock.install();
    let stepCount = 12;
    const operationPayload = (stepCount: number) => ({
      operation: {
        operationId: "op_scroll_follow",
        environment: "fixture-environment",
        provider: "azure",
        state: "running",
        terminalState: null,
        summary: "Creating fixture-environment…",
        currentStage: "provision",
        stages: [{ state: "running", label: "Provision" }],
        steps: Array.from({ length: stepCount }, (_, index) => ({
          state: index === stepCount - 1 ? "running" : "succeeded",
          label: `Setup detail ${index + 1}`
        })),
        failure: null,
        cleanup: null,
        verification: null,
        inputRequired: null,
        startedAt: new Date(0).toISOString(),
        endedAt: null,
        terminal: null
      }
    });
    await page.route("**/api/operations**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(operationPayload(stepCount))
      });
    });

    await gotoCanvas(page, canvas, "environment");
    const details = page.locator("#env-progress-details");
    const steps = page.locator("#env-progress-steps");
    await expect(details).toBeVisible();
    await steps.evaluate((element) => {
      Reflect.set(Reflect.get(element, "style"), "maxHeight", "48px");
    });
    await details.locator("summary").click();
    await expect
      .poll(() =>
        steps.evaluate(
          (element) =>
            Number(Reflect.get(element, "scrollHeight")) -
            Number(Reflect.get(element, "scrollTop")) -
            Number(Reflect.get(element, "clientHeight"))
        )
      )
      .toBeLessThanOrEqual(4);

    await steps.hover();
    await page.mouse.wheel(0, -1000);
    await expect
      .poll(() =>
        steps.evaluate((element) => Number(Reflect.get(element, "scrollTop")))
      )
      .toBe(0);
    stepCount = 13;
    await page.clock.fastForward(1500);
    await expect(steps).toContainText("Setup detail 13");
    await expect
      .poll(() =>
        steps.evaluate((element) => Number(Reflect.get(element, "scrollTop")))
      )
      .toBe(0);

    await steps.hover();
    await page.mouse.wheel(0, 1000);
    await expect
      .poll(() =>
        steps.evaluate(
          (element) =>
            Number(Reflect.get(element, "scrollHeight")) -
            Number(Reflect.get(element, "scrollTop")) -
            Number(Reflect.get(element, "clientHeight"))
        )
      )
      .toBeLessThanOrEqual(4);
    stepCount = 14;
    await page.clock.fastForward(1500);
    await expect(steps).toContainText("Setup detail 14");
    await expect
      .poll(() =>
        steps.evaluate(
          (element) =>
            Number(Reflect.get(element, "scrollHeight")) -
            Number(Reflect.get(element, "scrollTop")) -
            Number(Reflect.get(element, "clientHeight"))
        )
      )
      .toBeLessThanOrEqual(4);
  });

  for (const jobsRead of ["available", "rate-limited", "recovers"] as const) {
    test(`retries verification through the selected account and returned run URL (jobs: ${jobsRead}) @safety`, async ({
      page,
      canvas
    }) => {
      const operationId = await canvas.seedRestartedVerificationFailure();
      const exactCreatedAt = new Date().toISOString();
      const decoyCreatedAt = new Date(Date.now() + 1000).toISOString();
      const scenario = defaultFakeCliScenario();
      scenario.commands.push(
        {
          tool: "gh",
          args: [
            "run",
            "list",
            "--workflow=radius-verify-credentials.yml",
            "--limit",
            "1",
            "--json",
            "databaseId",
            "--repo",
            REPOSITORY
          ],
          env: { GH_TOKEN: "fixture-repo-token" },
          stdout: '[{"databaseId":40}]'
        },
        {
          tool: "gh",
          args: [
            "workflow",
            "run",
            "radius-verify-credentials.yml",
            "-f",
            "environment=fixture-environment",
            "-f",
            `radius_operation=${operationId}`,
            "--repo",
            REPOSITORY,
            "--ref",
            WORKTREE_BRANCH
          ],
          env: { GH_TOKEN: "fixture-repo-token" },
          stdout: `https://github.com/${REPOSITORY}/actions/runs/41`
        },
        {
          tool: "gh",
          args: [
            "run",
            "list",
            "--workflow=radius-verify-credentials.yml",
            "--limit",
            "10",
            "--json",
            "databaseId,createdAt,displayTitle,event,headBranch",
            "--repo",
            REPOSITORY
          ],
          env: { GH_TOKEN: "fixture-repo-token" },
          stdout: JSON.stringify([
            {
              databaseId: 42,
              createdAt: decoyCreatedAt,
              displayTitle:
                "Radius verify fixture-environment [another-operation]",
              event: "workflow_dispatch",
              headBranch: WORKTREE_BRANCH
            },
            {
              databaseId: 41,
              createdAt: exactCreatedAt,
              displayTitle: `Radius verify fixture-environment [${operationId}]`,
              event: "workflow_dispatch",
              headBranch: WORKTREE_BRANCH
            }
          ])
        },
        {
          tool: "gh",
          args: [
            "api",
            `repos/${REPOSITORY}/actions/runs/41`,
            "--include",
            "--method",
            "GET"
          ],
          env: { GH_TOKEN: "fixture-repo-token" },
          stdout:
            "HTTP/2 200\n\n" +
            JSON.stringify({
              status: "completed",
              conclusion: "success"
            })
        },
        {
          tool: "gh",
          args: [
            "api",
            `repos/${REPOSITORY}/actions/runs/41/jobs?per_page=100&page=1`,
            "--include",
            "--method",
            "GET"
          ],
          env: { GH_TOKEN: "fixture-repo-token" },
          stdout:
            jobsRead === "rate-limited" ?
              'HTTP/2.0 429 Too Many Requests\nRetry-After: 120\r\n\r\n{"message":"secondary rate limit"}'
            : jobsRead === "recovers" ? "HTTP/2 503\n\n{}"
            : 'HTTP/2 200\n\n{"jobs":[],"total_count":0}',
          exitCode: jobsRead === "available" ? 0 : 1
        }
      );
      if (jobsRead === "recovers") {
        const jobsCommand = scenario.commands.at(-1);
        if (!jobsCommand) throw new Error("Missing jobs fixture");
        const recovered = {
          commands: scenario.commands.map((command) =>
            command === jobsCommand ?
              {
                ...command,
                stdout: 'HTTP/2 200\n\n{"jobs":[],"total_count":0}',
                exitCode: 0
              }
            : command
          )
        };
        jobsCommand.writeFiles = [
          {
            path: canvas.scenarioPath,
            content: JSON.stringify(recovered)
          }
        ];
      }
      await canvas.setScenario(scenario);
      await gotoCanvas(page, canvas, "environment");

      const retry = page.locator("#env-progress-command-retry-verification");
      await expect(retry).toBeVisible();
      await expect(retry).toHaveText("Retry verification");
      await retry.click();

      await expect
        .poll(async () =>
          (await canvas.cliCalls()).some(
            (call) =>
              call.tool === "gh" &&
              call.args[0] === "workflow" &&
              call.args.includes(`radius_operation=${operationId}`)
          )
        )
        .toBe(true);
      await expect
        .poll(
          async () => (await canvas.operationRecord(operationId))["state"],
          {
            timeout: 15_000
          }
        )
        .toBe("succeeded");

      const record = await canvas.operationRecord(operationId);
      expect(record["verification"]).toMatchObject({
        baselineRunId: 40,
        runId: "41",
        runUrl: `https://github.com/${REPOSITORY}/actions/runs/41`,
        operationMarker: operationId
      });
      expect(record["providerRecovery"]).toMatchObject({
        mutations: [
          expect.objectContaining({
            kind: "github_workflow.dispatch_retry",
            status: "confirmed",
            providerIdempotencyKey: operationId
          })
        ]
      });
      expect(
        (await canvas.cliCalls()).filter(
          (call) =>
            call.tool === "gh" &&
            call.args[0] === "run" &&
            call.args.includes(
              "databaseId,createdAt,displayTitle,event,headBranch"
            )
        )
      ).toEqual([]);
      await expect(page.locator("body")).toContainText("Environment created");
      const calls = await canvas.cliCalls();
      expect(
        calls.filter(
          (call) =>
            call.tool === "gh" &&
            call.args[0] === "api" &&
            call.args[1] === `repos/${REPOSITORY}/actions/runs/41`
        )
      ).toHaveLength(1);
      expect(
        calls.filter(
          (call) =>
            call.tool === "gh" &&
            call.args[0] === "api" &&
            call.args[1] ===
              `repos/${REPOSITORY}/actions/runs/41/jobs?per_page=100&page=1`
        )
      ).toHaveLength(jobsRead === "recovers" ? 2 : 1);
      await page.locator("#env-progress-details > summary").click();
      await expect(
        page.getByRole("button", { name: "Download diagnostic snapshot" })
      ).toBeHidden();
      await expectNoWcagViolations(page);
    });
  }

  test("retries an Azure setup after failed verification with one new run that Pause and Continue keep @safety", async ({
    page,
    canvas
  }) => {
    test.setTimeout(120_000);
    const clientId = "33333333-3333-3333-3333-333333333333";
    const callerId = "44444444-4444-4444-4444-444444444444";
    const subscriptionId = PROFILE_SUBSCRIPTION_ID;
    const restoreFetch = installOfflineStatePackageRegistry();
    const { resetCredentialProvenanceForTest } =
      await import("../../src/credential-provenance.js");
    try {
      await useCredentialProvenanceStore(
        path.join(canvas.rootDir, "credential-provenance")
      );
      const selected = {
        id: "fixture-cluster",
        name: "Fixture Cluster",
        resourceGroup: "fixture-resource-group"
      };
      const scenario = defaultFakeCliScenario();
      scenario.commands.push(
        ...azureDiscoveryCommands({
          subscriptionId,
          clusters: [selected],
          selected,
          namespaces: ["default"]
        }),
        ...(await workflowTemplateCommands())
      );
      await canvas.setScenario(scenario);
      const az = (
        args: string[],
        stdout: string,
        prefix = false
      ): FakeCliCommand =>
        prefix ?
          { tool: "az", argsPrefix: args, stdout }
        : { tool: "az", args, stdout };
      // The deploy identity, its service principal, and its federated
      // credentials exist from an earlier setup. This setup reuses them and
      // assigns the identity's roles.
      const fedCredential = (name: string, subject: string) => ({
        id: name,
        name,
        subject,
        issuer: "https://token.actions.githubusercontent.com",
        audiences: ["api://AzureADTokenExchange"],
        claimsMatchingExpression: null
      });
      const newRunStatus = verifyRunCommands(RETRY_NEW_RUN_ID, {
        status: "in_progress",
        conclusion: null
      });
      scenario.commands.unshift(
        ...retrySetupGitHubCommands([
          "RADIUS_MANAGED",
          "RADIUS_STATE_BACKEND",
          "RADIUS_STATE_REGISTRY",
          "RADIUS_STATE_ARCHIVE",
          "RADIUS_CREDENTIAL_PROFILE",
          "AZURE_TENANT_ID",
          "AZURE_SUBSCRIPTION_ID",
          "AZURE_RESOURCE_GROUP",
          "AZURE_AKS_CLUSTER_NAME",
          "AZURE_AKS_RESOURCE_GROUP",
          "KUBERNETES_NAMESPACE"
        ])
      );
      scenario.commands.push(
        ...(await existingWorkflowCommands("azure", false)),
        ghCommand(
          [
            "api",
            `/repos/${REPOSITORY}/environments/${RETRY_ENVIRONMENT}/variables/AZURE_CLIENT_ID`
          ],
          JSON.stringify({ name: "AZURE_CLIENT_ID", value: clientId })
        ),
        az(
          ["account", "show", "--output", "json"],
          JSON.stringify({
            id: subscriptionId,
            tenantId: VALID_TENANT_ID,
            user: { type: "user", name: "fixture@example.test" }
          })
        ),
        az(["account", "set"], "", true),
        az(["ad", "signed-in-user", "show"], `${callerId}\n`, true),
        az(
          ["ad", "app", "show", "--id", clientId, "--query", "id", "-o", "tsv"],
          "app-object\n"
        ),
        az(["ad", "app", "owner", "list"], `${callerId}\n`, true),
        az(
          [
            "ad",
            "app",
            "show",
            "--id",
            clientId,
            "--query",
            "tags",
            "-o",
            "json"
          ],
          JSON.stringify([
            "radius-managed",
            `radius-repo:${REPOSITORY}`,
            `radius-environment:${RETRY_ENVIRONMENT}`
          ])
        ),
        az(
          ["ad", "sp", "show", "--id", clientId, "--query", "id", "-o", "tsv"],
          "principal-object\n"
        ),
        az(
          ["ad", "app", "federated-credential", "list"],
          JSON.stringify([
            fedCredential(
              "github-fixture-radius-app-fixture-environment-immutable",
              `repo:fixture@7/radius-app@42:environment:${RETRY_ENVIRONMENT}`
            ),
            fedCredential(
              "github-fixture-radius-app-fixture-environment-mutable",
              `repo:${REPOSITORY}:environment:${RETRY_ENVIRONMENT}`
            )
          ]),
          true
        ),
        az(["role", "assignment", "create"], "{}", true),
        ...verifyRunCommands(
          RETRY_FAILED_RUN_ID,
          { status: "completed", conclusion: "failure" },
          {
            step: "Verify AKS Access",
            log: "ERROR: (AuthorizationFailed) The client does not have authorization to perform action 'Microsoft.ContainerService/managedClusters/listClusterUserCredential/action'."
          }
        ),
        ...newRunStatus
      );
      await canvas.setScenario(scenario);

      await gotoCanvas(page, canvas, "environment");
      await openEnvironmentWizard(page);
      await expect(page.locator("#env-gh-identity-note")).toContainText(
        "Ready to configure deployments"
      );
      await page.getByLabel("Environment name").fill(RETRY_ENVIRONMENT);
      await page
        .getByLabel("Resource Group", { exact: true })
        .selectOption(selected.resourceGroup);
      const started = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/api/operations" &&
          response.request().method() === "POST"
      );
      await page.locator("#deploy-btn:not([disabled])").click();
      const { operationId } = await (await started).json();
      await retryAfterFailedVerification(page, canvas, {
        scenario,
        newRunStatus,
        operationId,
        failure: {
          code: "verify-run-rbac-failed",
          message:
            "Credential verification failed. Failed step: Verify AKS Access."
        }
      });
    } finally {
      restoreFetch();
      resetCredentialProvenanceForTest();
    }
  });

  // After Pause or a reload the panel starts a new poller. A pause can land
  // before that poller's first read, so the first record it sees may already
  // be the same operation, paused. The clock is paused so each poll runs only
  // when the test allows it, which fixes that order.
  test.describe("a pause that lands before the rejoined panel's first poll", () => {
    const OPERATION_ID = "op_chromium_rejoined_pause";

    async function setupRecords(): Promise<{
      live: unknown;
      stopping: unknown;
      paused: unknown;
      previousPaused: unknown;
    }> {
      const ops = await import("../../src/operations.js");
      const create = (operationId: string) => {
        const operation = ops.createOperation({
          operationId,
          provider: "azure",
          repo: REPOSITORY,
          environment: "fixture-environment",
          stages: ops.buildStages({ includeIdentity: true }),
          journey: { origin: "environments" }
        });
        operation.context = { githubLogin: "repo-user" };
        ops.enterStage(operation, ops.STAGE_AUTHORIZE_IDENTITY);
        return operation;
      };
      const pause = (operation: ReturnType<typeof create>) => {
        ops.requestStop(operation);
        ops.stopAtBoundary(operation, "after-app-registration", {
          announce: false
        });
        return operation;
      };
      const live = create(OPERATION_ID);
      const stopping = create(OPERATION_ID);
      ops.requestStop(stopping);
      return {
        live: { operation: ops.toClientView(live) },
        stopping: { operation: ops.toClientView(stopping) },
        paused: { operation: ops.toClientView(pause(create(OPERATION_ID))) },
        previousPaused: {
          operation: ops.toClientView(pause(create("op_chromium_previous")))
        }
      };
    }

    // Serves the repository read in order: each entry answers one poll, and
    // the last entry repeats. Pause answers with the stopping record, and every
    // read after it answers with `afterPause`.
    async function serveOperations(
      page: Page,
      reads: unknown[],
      stopping: unknown,
      afterPause: unknown = null
    ): Promise<{ polls: () => number; queue: (record: unknown) => void }> {
      const queued = [...reads];
      let polls = 0;
      await page.route("**/api/operations**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (
          request.method() === "POST" &&
          url.pathname === `/api/operations/${OPERATION_ID}/stop`
        ) {
          if (afterPause) queued.splice(0, queued.length, afterPause);
          await route.fulfill({
            status: 202,
            contentType: "application/json",
            body: JSON.stringify({
              operationId: OPERATION_ID,
              ...(stopping as object)
            })
          });
          return;
        }
        // The status chip reads without a repository; the real server has
        // no operation to report.
        if (
          request.method() === "GET" &&
          url.pathname === "/api/operations" &&
          !url.searchParams.has("repo")
        ) {
          await route.continue();
          return;
        }
        if (
          request.method() !== "GET" ||
          url.pathname !== "/api/operations" ||
          url.searchParams.get("repo") !== REPOSITORY
        ) {
          throw new Error(
            `unexpected ${request.method()} ${url.pathname}${url.search}`
          );
        }
        polls += 1;
        const record = queued.length > 1 ? queued.shift() : queued[0];
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(record)
        });
      });
      return {
        polls: () => polls,
        queue: (record) => {
          queued.splice(0, queued.length, record);
        }
      };
    }

    async function expectSettledPause(page: Page, polls: () => number) {
      const panel = page.locator("#env-progress-panel");
      await expect(page.locator("#env-progress-title")).toHaveText(
        "Environment setup paused"
      );
      await expect(panel).not.toHaveClass(/env-progress--active/);
      const elapsed = await page.locator("#env-progress-elapsed").textContent();
      const settledPolls = polls();
      await page.clock.fastForward(10_000);
      await expect(page.locator("#env-progress-elapsed")).toHaveText(
        elapsed ?? ""
      );
      expect(polls()).toBe(settledPolls);
    }

    test("shows the pause when it lands before the first poll after Pause, by keyboard", async ({
      page,
      canvas
    }) => {
      const records = await setupRecords();
      await page.clock.install();
      const operations = await serveOperations(
        page,
        [records.live],
        records.stopping,
        records.paused
      );
      await gotoCanvas(page, canvas, "environment");
      const pause = page.getByRole("button", { name: "Pause setup" });
      await expect(pause).toBeVisible();
      await page.clock.pauseAt(
        (await page.evaluate<number>("Date.now()")) + 1_000
      );
      const pollsBeforePause = operations.polls();

      await pause.focus();
      await page.keyboard.press("Enter");

      await expect.poll(operations.polls).toBe(pollsBeforePause + 1);
      await expectSettledPause(page, operations.polls);
      // Axe schedules its own timers, so it runs on a moving clock.
      await page.clock.resume();
      await expectNoWcagViolations(page);
    });

    test("shows the pause when it lands before the first poll after a reload", async ({
      page,
      canvas
    }) => {
      const records = await setupRecords();
      await page.clock.install();
      await page.clock.pauseAt(Date.now() + 1_000);
      const operations = await serveOperations(
        page,
        [records.live, records.paused],
        records.stopping
      );

      await gotoCanvas(page, canvas, "environment");

      await expect.poll(operations.polls).toBe(2);
      await expectSettledPause(page, operations.polls);
    });

    test("keeps polling past another operation's paused record after Pause", async ({
      page,
      canvas
    }) => {
      const records = await setupRecords();
      await page.clock.install();
      const operations = await serveOperations(
        page,
        [records.live],
        records.stopping,
        records.previousPaused
      );
      await gotoCanvas(page, canvas, "environment");
      const pause = page.getByRole("button", { name: "Pause setup" });
      await expect(pause).toBeVisible();
      await page.clock.pauseAt(
        (await page.evaluate<number>("Date.now()")) + 1_000
      );
      const pollsBeforePause = operations.polls();

      await pause.focus();
      await page.keyboard.press("Enter");

      // A previous setup's record is not this run's end.
      await expect.poll(operations.polls).toBe(pollsBeforePause + 1);
      await expect(page.locator("#env-progress-title")).toHaveText(
        "Pausing fixture-environment setup after the current step…"
      );

      operations.queue(records.paused);
      await page.clock.fastForward(1_500);
      await expect.poll(operations.polls).toBe(pollsBeforePause + 2);
      await expectSettledPause(page, operations.polls);
    });
  });

  test("pauses an interrupted setup before offering exact-run cancellation and deletion by keyboard @safety", async ({
    page,
    canvas
  }) => {
    const operationId = await canvas.seedInterruptedVerification();
    const scenario = defaultFakeCliScenario();
    scenario.commands.push(
      {
        tool: "gh",
        args: ["run", "view", "39", "--json", "status", "--repo", REPOSITORY],
        env: { GH_TOKEN: "fixture-repo-token" },
        stdout: '{"status":"in_progress"}'
      },
      {
        tool: "gh",
        args: [
          "api",
          "--method",
          "POST",
          `repos/${REPOSITORY}/actions/runs/39/cancel`
        ],
        env: { GH_TOKEN: "fixture-repo-token" },
        stdout: ""
      },
      {
        tool: "gh",
        args: ["api", `/repos/${REPOSITORY}`],
        env: { GH_TOKEN: "fixture-repo-token" },
        stdout: '{"permissions":{"admin":true,"push":true,"pull":true}}'
      },
      {
        tool: "gh",
        args: [
          "api",
          `/repos/${REPOSITORY}/contents/.github/workflows/radius-verify-credentials.yml?ref=${encodeURIComponent(WORKTREE_BRANCH)}`
        ],
        env: { GH_TOKEN: "fixture-repo-token" },
        stdout: JSON.stringify({
          sha: VERIFICATION_WORKFLOW_BLOB_SHA,
          content: Buffer.from(VERIFICATION_WORKFLOW_CONTENT).toString("base64")
        })
      },
      // The revert is a signed GraphQL commit on top of the branch head it
      // read, removing exactly the blob Radius verified.
      {
        tool: "gh",
        args: [
          "api",
          `/repos/${REPOSITORY}/git/ref/heads/${encodeURIComponent(WORKTREE_BRANCH)}`,
          "--jq",
          ".object.sha"
        ],
        env: { GH_TOKEN: "fixture-repo-token" },
        stdout: `${"1".repeat(40)}\n`
      },
      {
        tool: "gh",
        args: [
          "api",
          `/repos/${REPOSITORY}/contents/.github/workflows/radius-verify-credentials.yml?ref=${"1".repeat(40)}`,
          "--jq",
          ".sha"
        ],
        env: { GH_TOKEN: "fixture-repo-token" },
        stdout: `${VERIFICATION_WORKFLOW_BLOB_SHA}\n`
      },
      {
        tool: "gh",
        args: ["api", "graphql", "--input", "-"],
        env: { GH_TOKEN: "fixture-repo-token" },
        stdout: JSON.stringify({
          data: {
            createCommitOnBranch: { commit: { oid: "2".repeat(40) } }
          }
        })
      },
      {
        tool: "az",
        args: ["ad", "app", "show", "--id", "fixture-app-id", "-o", "none"],
        exitCode: 1,
        stderr: "Application not found."
      }
    );
    await canvas.setScenario(scenario);
    await page.goto(
      `${canvas.baseUrl}/?page=environment&operationId=${operationId}`
    );

    await expect(page.locator("#env-progress-title")).toContainText(
      "Environment setup was interrupted"
    );
    await expect(
      page.getByRole("button", { name: "Continue setup" })
    ).toBeVisible();
    const stop = page.getByRole("button", { name: "Pause setup" });
    await expect(stop).toBeVisible();
    await expect(stop).toHaveAttribute(
      "title",
      "Radius pauses this setup. If its exact GitHub Actions run is still active, you can cancel it next."
    );
    await expect(stop).toHaveAccessibleDescription(
      "Radius pauses this setup. If its exact GitHub Actions run is still active, you can cancel it next."
    );
    await expect(
      page.getByRole("button", { name: "Cancel workflow" })
    ).toHaveCount(0);
    await stop.focus();
    await page.keyboard.press("Enter");

    await page.locator("#env-progress-details > summary").click();
    await expect(
      page.getByRole("button", { name: "Download diagnostic snapshot" })
    ).toBeVisible();
    const cancelWorkflow = page.getByRole("button", {
      name: "Cancel workflow"
    });
    await expect(cancelWorkflow).toBeVisible();
    await expect(cancelWorkflow).toHaveAccessibleDescription(
      "Radius cancels only the exact GitHub Actions run recorded for this setup."
    );
    await expect(
      page.getByRole("button", { name: "Delete setup" })
    ).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Exit setup" })).toHaveCount(
      0
    );
    await expect(
      page.getByRole("button", { name: "Abandon setup" })
    ).toHaveAccessibleDescription(
      "Radius closes this setup without deleting resources that may still be used by external work. You can start Create Environment again, but you may need to remove or reuse the remaining resources manually."
    );
    await cancelWorkflow.focus();
    await page.keyboard.press("Enter");

    const dialog = page.locator("#env-rollback-modal");
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAccessibleName(
      "Cancel the verification workflow?"
    );
    await expectNoWcagViolations(page);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(cancelWorkflow).toBeFocused();
    expect(
      (await canvas.cliCalls()).some((call) =>
        call.args.some((arg) => arg.endsWith("/actions/runs/39/cancel"))
      )
    ).toBe(false);
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    const confirm = dialog.getByRole("button", { name: "Cancel workflow" });
    await confirm.focus();
    await page.keyboard.press("Enter");

    await expect
      .poll(async () =>
        (await canvas.cliCalls()).some(
          (call) =>
            call.tool === "gh" &&
            JSON.stringify(call.args) ===
              JSON.stringify([
                "api",
                "--method",
                "POST",
                `repos/${REPOSITORY}/actions/runs/39/cancel`
              ])
        )
      )
      .toBe(true);
    const workflowStatus = scenario.commands.find(
      (command) =>
        command.tool === "gh" &&
        JSON.stringify(command.args) ===
          JSON.stringify([
            "run",
            "view",
            "39",
            "--json",
            "status",
            "--repo",
            REPOSITORY
          ])
    );
    if (!workflowStatus) throw new Error("Expected workflow status command.");
    workflowStatus.stdout = '{"status":"completed"}';
    await canvas.setScenario(scenario);

    const checkWorkflow = page.getByRole("button", {
      name: "Check workflow status"
    });
    await expect(checkWorkflow).toBeVisible({ timeout: 15_000 });
    await checkWorkflow.focus();
    await page.keyboard.press("Enter");

    const deleteSetup = page.getByRole("button", { name: "Delete setup" });
    await expect(deleteSetup).toBeVisible();
    await expect(deleteSetup).toHaveAccessibleDescription(
      "Radius reverts the workflow files it committed with a new commit, then removes the GitHub environment and cloud identity it created. It checks first that every file is still exactly what it wrote and stops without removing anything if it is not. This cannot be undone."
    );
    await deleteSetup.focus();
    await page.keyboard.press("Enter");

    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAccessibleName(
      "Delete this setup and its created resources?"
    );
    await expect(
      dialog.getByRole("button", { name: "Keep setup" })
    ).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Delete setup" })
    ).toBeVisible();
    await expectNoWcagViolations(page);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(deleteSetup).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    const confirmDelete = dialog.getByRole("button", { name: "Delete setup" });
    await expect(dialog.locator("#env-rollback-title")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(
      dialog.getByRole("button", { name: "Keep setup" })
    ).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(confirmDelete).toBeFocused();
    await page.keyboard.press("Enter");

    await expect
      .poll(async () =>
        (await canvas.cliCalls()).some(
          (call) =>
            call.tool === "gh" &&
            JSON.stringify(call.args) ===
              JSON.stringify(["api", "graphql", "--input", "-"]) &&
            JSON.parse(call.stdin || "{}").variables?.input?.fileChanges
              ?.deletions?.[0]?.path ===
              ".github/workflows/radius-verify-credentials.yml"
        )
      )
      .toBe(true);
    await expect(page.locator("#env-progress-title")).toHaveText(
      "Setup deleted",
      { timeout: 15_000 }
    );
    await expect(
      page.getByRole("button", { name: "Delete setup" })
    ).toHaveCount(0);
    await expect
      .poll(async () => {
        const record = await canvas.operationRecord(operationId);
        return {
          state: record.state,
          reason:
            (
              typeof record.terminal === "object" &&
              record.terminal !== null &&
              "reason" in record.terminal
            ) ?
              record.terminal.reason
            : null
        };
      })
      .toEqual({ state: "cancelled", reason: "rollback-complete" });
    await expectNoWcagViolations(page);
  });

  test("abandons an interrupted setup without waiting for the active workflow @safety", async ({
    page,
    canvas
  }) => {
    const operationId = await canvas.seedInterruptedVerification();
    const scenario = defaultFakeCliScenario();
    scenario.commands.push({
      tool: "gh",
      args: ["run", "view", "39", "--json", "status", "--repo", REPOSITORY],
      env: { GH_TOKEN: "fixture-repo-token" },
      stdout: '{"status":"in_progress"}'
    });
    await canvas.setScenario(scenario);
    await page.goto(
      `${canvas.baseUrl}/?page=environment&operationId=${operationId}`
    );

    await page.getByRole("button", { name: "Pause setup" }).click();
    const abandon = page.getByRole("button", { name: "Abandon setup" });
    await expect(abandon).toBeVisible();
    await abandon.click();

    const dialog = page.locator("#env-rollback-modal");
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAccessibleName(
      "Abandon setup and leave remaining resources?"
    );
    await expect(dialog).toContainText("Radius will keep");
    await expect(dialog).toContainText(
      "the command you are confirming leaves it in place"
    );
    await expectNoWcagViolations(page);
    await dialog.getByRole("button", { name: "Abandon setup" }).click();

    await expect(page.locator("#env-progress-panel")).toBeHidden();
    await expect(page.locator("#new-env-btn")).toBeVisible();
    expect(
      (await canvas.cliCalls()).some(
        (call) =>
          call.tool === "gh" &&
          call.args.some((arg) => arg.endsWith("/actions/runs/39/cancel"))
      )
    ).toBe(false);
  });

  test("sends the worktree branch the page selected when Deploy is activated @safety", async ({
    page,
    canvas
  }) => {
    const scenario = defaultFakeCliScenario();
    await canvas.setScenario(scenario);
    await gotoCanvas(page, canvas, "deploying");
    await expect(page.locator("#deploy-table-body")).toContainText(
      "radius-app"
    );

    // Let listing establish the target before the independent admission read
    // fails; an unavailable listing now correctly disables Deploy.
    const deploymentCommand = scenario.commands.find(
      (command) =>
        command.tool === "gh" &&
        command.args?.[1] ===
          `/repos/${REPOSITORY}/deployments?per_page=100&environment=fixture-environment`
    );
    if (deploymentCommand) {
      deploymentCommand.exitCode = 1;
      deploymentCommand.stderr = "gh: unavailable (HTTP 503)";
      deploymentCommand.stdout = "";
    }
    await canvas.setScenario(scenario);

    // The branch the page offers must be the session worktree branch. A
    // regression to an implicit "main" would deploy the wrong ref, so this is
    // read from the real select rather than supplied by the test.
    const branchSelect = page.locator("#deploy-branch-select");
    await expect(branchSelect).toHaveValue(WORKTREE_BRANCH);

    // This control doubles as "Create Application" / "Create Environment"
    // navigation until the real listings load, and it is enabled in those
    // modes too, so waiting only for "enabled" can click a navigation control
    // instead of Deploy. Match the enabled control and its Deploy label in one
    // retried assertion so there is no window between the two conditions.
    const deployNow = page.locator("#deploy-now-btn:not([disabled])");
    await expect(deployNow).toHaveText("Deploy");
    await deployNow.click();

    // The dispatch is refused because the fake deployments lookup fails, and
    // the page has to surface that rather than leaving the control spinning.
    await expect
      .poll(() => bodyFor(canvas, "/api/deploy"), { timeout: 15_000 })
      .toEqual({
        environment: "fixture-environment",
        provider: "azure",
        targetRepo: REPOSITORY,
        branch: WORKTREE_BRANCH
      });
    await expect(page.locator("body")).toContainText(/could not verify/i);
  });

  test("disables Planned deployment for the selected app and environment while it is pending @safety", async ({
    page,
    canvas
  }) => {
    const scenario = defaultFakeCliScenario();
    const deploymentStatus = scenario.commands.find(
      (command) =>
        command.tool === "gh" &&
        command.args?.[1] ===
          `/repos/${REPOSITORY}/deployments/dep-1/statuses?per_page=1`
    );
    if (deploymentStatus) {
      deploymentStatus.stdout = `pending\thttps://github.com/${REPOSITORY}/actions/runs/1`;
    }
    const deploymentWorkflow = scenario.commands.find(
      (command) =>
        command.tool === "gh" &&
        command.args?.[1] === `/repos/${REPOSITORY}/actions/runs/1` &&
        command.args.includes("--jq")
    );
    if (deploymentWorkflow) {
      deploymentWorkflow.stdout =
        ".github/workflows/run-rad-commands.yml\tin_progress\t";
    }
    await canvas.setScenario(scenario);

    await gotoCanvas(page, canvas, "planned");

    await expect(page.locator("#planned-app")).toHaveValue("radius-app");
    await expect(page.locator("#planned-env")).toHaveValue(
      "fixture-environment"
    );
    const deploy = page.getByRole("button", { name: "Deploy Application" });
    await expect(deploy).toBeDisabled();
    await expect(deploy).toHaveAttribute(
      "title",
      'A deployment of application "radius-app" to environment "fixture-environment" is already in progress. Wait for it to finish before deploying again.'
    );
  });

  test("shows deployment-started notification only after workflow confirmation in Chromium", async ({
    page,
    canvas
  }) => {
    let workflowConfirmed = false;
    let statusPolls = 0;
    await page.route("**/api/deploy", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true })
      });
    });
    await page.route("**/api/deploy-status", async (route) => {
      statusPolls++;
      const payload =
        workflowConfirmed ?
          {
            status: "in_progress",
            deployRunUrl: "https://example.test/run/1"
          }
        : { status: "in_progress" };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(payload)
      });
    });

    await gotoCanvas(page, canvas, "deploying");
    const deployNow = page.locator("#deploy-now-btn:not([disabled])");
    await expect(deployNow).toHaveText("Deploy");
    await deployNow.click();

    await expect.poll(() => statusPolls).toBeGreaterThan(0);
    const inlineStatus = page.locator("#deploy-inline-status");
    // Waiting for a status request makes this absence cover the old eager
    // notification path rather than merely asserting the initial page state.
    await expect(inlineStatus).not.toContainText("has started");
    await expect(page.locator("#deploy-progress-modal")).toBeVisible();

    workflowConfirmed = true;
    await expect.poll(() => statusPolls).toBeGreaterThan(1);
    await expect(inlineStatus).toContainText("has started");
    await expect(page.locator("#deploy-progress-modal")).toBeHidden();
  });

  for (const entry of ["click", "redirect"] as const) {
    test(`shows the real deployment row for a ${entry === "click" ? "deploy started on the page" : "redirected deploy"} when a fresh listing outlasts several status ticks in Chromium`, async ({
      page,
      canvas
    }) => {
      let freshListings = 0;
      const runUrl = `https://github.com/${REPOSITORY}/actions/runs/7`;
      await page.route("**/api/deploy", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true })
        });
      });
      let statusPolls = 0;
      await page.route("**/api/deploy-status", (route) => {
        statusPolls++;
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            status: "in_progress",
            active: true,
            deployRunUrl: runUrl,
            attempt: {
              targetRepo: REPOSITORY,
              environment: "fixture-environment"
            }
          })
        });
      });
      await page.route("**/api/list-deployments**", async (route) => {
        const query = new URL(route.request().url()).searchParams;
        // The listing is scoped to one repository; only a fresh listing skips
        // the server's cache and sees the new deployment record.
        if (query.get("repo") !== REPOSITORY) {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ deployments: [], error: "Wrong repository" })
          });
          return;
        }
        if (query.get("fresh") !== "1") {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ deployments: [] })
          });
          return;
        }
        freshListings++;
        // A real fresh listing runs a full GitHub lookup that outlasts the
        // page's 2.5 second status tick.
        await new Promise((resolve) => setTimeout(resolve, 4000));
        await route
          .fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              deployments: [
                {
                  app: "radius-app",
                  environment: "fixture-environment",
                  status: "in_progress",
                  runUrl,
                  identity: { state: "known", application: "radius-app" }
                }
              ]
            })
          })
          .catch(() => {});
      });

      if (entry === "click") {
        await gotoCanvas(page, canvas, "deploying");
        const deployNow = page.locator("#deploy-now-btn:not([disabled])");
        await expect(deployNow).toHaveText("Deploy");
        await deployNow.click();
      } else {
        // The URL the Planned and Deployed graph pages redirect to after a deploy.
        await page.goto(
          `${canvas.baseUrl}/?page=deploying&application=radius-app&environment=fixture-environment`
        );
      }

      await expect(
        page.locator(`#deploy-table-body a[href="${runUrl}"]`)
      ).toBeVisible({ timeout: 12_000 });
      expect(freshListings).toBe(1);
      // Once the real row is shown, later status ticks start no more listings.
      const polls = statusPolls;
      await expect.poll(() => statusPolls).toBeGreaterThan(polls + 1);
      expect(freshListings).toBe(1);
    });
  }

  test("does not show deployment-started notification when workflow startup fails in Chromium", async ({
    page,
    canvas
  }) => {
    let statusPolls = 0;
    await page.route("**/api/deploy", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true })
      });
    });
    await page.route("**/api/deploy-status", async (route) => {
      statusPolls++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "failed",
          error: "workflow startup failed",
          deployRunUrl: "https://example.test/run/1"
        })
      });
    });

    await gotoCanvas(page, canvas, "deploying");
    const deployNow = page.locator("#deploy-now-btn:not([disabled])");
    await expect(deployNow).toHaveText("Deploy");
    await deployNow.click();

    await expect.poll(() => statusPolls).toBeGreaterThan(0);
    await expect(page.locator("#deploy-inline-status")).not.toContainText(
      "has started"
    );
    await expect(page.locator("#deploy-progress-subtitle")).toContainText(
      "workflow startup failed"
    );
  });

  test("surfaces an incompatible installed workflow without claiming deployment started @safety", async ({
    page,
    canvas
  }) => {
    const error =
      'Could not verify deployment workflows on "feat": The dispatcher must accept correlation_id and expose it in its run-name. Update the Radius workflows. No workflow was dispatched.';
    let statusPolls = 0;
    await page.route("**/api/deploy", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true })
      });
    });
    await page.route("**/api/deploy-status", async (route) => {
      statusPolls++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "failed",
          errorKind: "workflow-preflight-failed",
          error
        })
      });
    });
    await gotoCanvas(page, canvas, "deploying");
    const deployNow = page.locator("#deploy-now-btn:not([disabled])");
    await expect(deployNow).toHaveText("Deploy");
    await deployNow.click();
    await expect.poll(() => statusPolls).toBeGreaterThan(0);
    await expect(page.locator("#deploy-progress-subtitle")).toContainText(
      error
    );
    await expect(page.locator("#deploy-inline-status")).not.toContainText(
      "has started"
    );
  });

  test("opens destructive deployment confirmation with keyboard focus and returns focus on Escape @safety", async ({
    page,
    canvas
  }) => {
    await gotoCanvas(page, canvas, "deploying");
    const deleteButton = page.getByRole("button", {
      name: "Delete Deployment"
    });
    await expect(deleteButton).toBeVisible();
    await deleteButton.focus();
    await page.keyboard.press("Enter");

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAccessibleName(/Delete deployment/i);
    const step1 = page.getByRole("button", {
      name: "I want to delete this deployment"
    });
    await expect(step1).toBeFocused();
    await expectNoWcagViolations(page);

    // The trap must keep Tab inside the modal instead of dropping the user onto
    // the page behind it.
    await page.keyboard.press("Tab");
    await expect(page.locator("#deploy-delete-close")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(step1).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(page.locator("#deploy-delete-close")).toBeFocused();

    await step1.focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("button", { name: /have read and understand/i })
    ).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(deleteButton).toBeFocused();
  });

  test("requires every confirmation step and the exact typed token before the real delete request @safety", async ({
    page,
    canvas
  }) => {
    await routeDeployedPage(page, () => "success");
    await gotoCanvas(page, canvas, "deploying");
    await page.getByRole("button", { name: "Delete Deployment" }).click();

    await page
      .getByRole("button", { name: "I want to delete this deployment" })
      .click();
    await page
      .getByRole("button", { name: /have read and understand/i })
      .click();

    const input = page.locator("#del-confirm-input");
    const confirm = page.locator("#del-confirm-btn");
    await expect(input).toBeFocused();
    await expect(confirm).toBeDisabled();
    await expectNoWcagViolations(page);

    const token = await input.getAttribute("placeholder");
    expect(token).toBe("radius-app/fixture-environment");
    const near = (token ?? "").slice(0, -1);

    // A near-miss must not arm the destructive action.
    await page.keyboard.type(near);
    await expect(confirm).toBeDisabled();
    await page.keyboard.press("Enter");
    expect(bodyFor(canvas, "/api/delete-deployment")).toBeUndefined();

    await page.keyboard.type((token ?? "").slice(-1));
    await expect(confirm).toBeEnabled();
    await page.keyboard.press("Enter");

    await expect
      .poll(() => bodyFor(canvas, "/api/delete-deployment"))
      .toMatchObject({
        environment: "fixture-environment",
        deploymentId: "7",
        runUrl: `https://github.com/${REPOSITORY}/actions/runs/42`,
        provider: "azure",
        runAttempt: 1,
        deleteLogin: "fixture-user"
      });
  });

  test("reads the full deletion inventory without hidden entries before confirming in Chromium @safety @cross-platform", async ({
    page,
    canvas
  }) => {
    await page.setViewportSize({ width: 480, height: 900 });
    await routeDeployedPage(page, () => "success");
    const hostileName = '<img src=x onerror="alert(1)">';
    const resources = Array.from(
      { length: DELETE_DIALOG_RESOURCE_LIMIT + 3 },
      (_, index) => ({
        name: index === 0 ? hostileName : `reported-resource-${index}`,
        type: "Radius.Compute/containers"
      })
    );
    await page.route("**/api/deployed-graph**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          resources: [{ id: "modeled", name: "never-deployed" }],
          mode: "terminal",
          deletionInventory: {
            application: "radius-app",
            environment: "fixture-environment",
            resources
          }
        })
      });
    });
    const deletes: unknown[] = [];
    await page.route("**/api/delete-deployment", async (route) => {
      deletes.push(route.request().postDataJSON());
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true })
      });
    });
    await gotoCanvas(page, canvas, "deployed");
    const deleteButton = page.getByRole("button", {
      name: "Delete Deployment"
    });
    await deleteButton.focus();
    await page.keyboard.press("Enter");
    const intent = page.getByRole("button", {
      name: "I want to delete this deployment"
    });
    await expect(intent).toBeFocused();
    await page.keyboard.press("Enter");

    const dialog = page.locator("#deploy-delete-modal");
    const list = dialog.getByRole("list", { name: "Resources to be deleted" });
    await expect(list.locator(".rad-ddlg__resource")).toHaveCount(
      DELETE_DIALOG_RESOURCE_LIMIT
    );
    await expect(list.locator("strong").first()).toHaveText(hostileName);
    await expect(list.locator("img")).toHaveCount(0);
    await expect(list).not.toContainText("never-deployed");
    await expect(list).toContainText("+3 more");
    await expect(list).toContainText("Radius.Compute/containers");
    const next = dialog.getByRole("button", {
      name: /have read and understand/i
    });
    await expect(next).toBeFocused();
    await expect(next).toBeInViewport();
    await expectNoWcagViolations(page);

    await page.keyboard.press("Shift+Tab");
    await expect(list).toBeFocused();
    // The list stays focusable because a short window can still force it to
    // scroll, but at this viewport nothing may be hidden: overlay scrollbars
    // are invisible until interaction, so clipped entries would silently
    // withhold part of what the user is agreeing to destroy.
    const hidden = await list.evaluate(
      (element) =>
        Number(Reflect.get(element, "scrollHeight")) >
        Number(Reflect.get(element, "clientHeight"))
    );
    expect(hidden).toBe(false);
    await expect(list.locator(".rad-ddlg__resource-more")).toBeInViewport();
    await page.keyboard.press("Tab");
    await expect(next).toBeFocused();
    await page.keyboard.press("Enter");
    const input = dialog.locator("#del-confirm-input");
    const confirm = dialog.locator("#del-confirm-btn");
    await expect(input).toBeFocused();
    await expect(confirm).toBeDisabled();
    await expectNoWcagViolations(page);
    await page.keyboard.type("radius-app/fixture-environmen");
    await page.keyboard.press("Enter");
    expect(deletes).toEqual([]);
    await expect(confirm).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(deleteButton).toBeFocused();

    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await expect(next).toBeFocused();
    await page.keyboard.press("Enter");
    await input.fill("radius-app/fixture-environment");
    await page.keyboard.press("Enter");
    await expect
      .poll(() => deletes)
      .toEqual([
        {
          repo: REPOSITORY,
          application: "radius-app",
          environment: "fixture-environment",
          force: false,
          deploymentId: "7",
          provider: "azure",
          runUrl: `https://github.com/${REPOSITORY}/actions/runs/42`,
          runAttempt: 1,
          deleteLogin: "fixture-user"
        }
      ]);
  });

  for (const scenario of ["mismatched", "unavailable"]) {
    test(`keeps the deletion inventory fallback for ${scenario} data in Chromium @safety`, async ({
      page,
      canvas
    }) => {
      await routeDeployedPage(page, () => "success");
      await page.route("**/api/deployed-graph**", async (route) => {
        if (scenario === "unavailable") {
          await route.abort("failed");
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            resources: [{ id: "model", name: "never-deployed" }],
            mode: "terminal",
            deletionInventory: {
              application: "another-app",
              environment: "fixture-environment",
              resources: [{ name: "another-app-resource" }]
            }
          })
        });
      });
      await gotoCanvas(page, canvas, "deployed");
      await page.getByRole("button", { name: "Delete Deployment" }).click();
      await page
        .getByRole("button", {
          name: "I want to delete this deployment"
        })
        .click();
      const dialog = page.locator("#deploy-delete-modal");
      await expect(dialog.getByRole("list")).toHaveCount(0);
      await expect(dialog).toContainText(
        "This will permanently delete the deployment of radius-app from environment fixture-environment, including all associated resources."
      );
      await expectNoWcagViolations(page);
      await page.keyboard.press("Enter");
      await expect(dialog.locator("#del-confirm-input")).toBeFocused();
      await expect(dialog.locator("#del-confirm-btn")).toBeDisabled();
    });
  }

  test("offers stop tracking only after teardown fails in Chromium @safety", async ({
    page,
    canvas
  }) => {
    let status = "success";
    await routeDeployedPage(page, () => status);
    await gotoCanvas(page, canvas, "deployed");

    await expect(
      page.getByRole("button", { name: "Delete Deployment" })
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Stop tracking deployment" })
    ).toHaveCount(0);

    status = "failed";
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Delete Deployment" })
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Stop tracking deployment" })
    ).toHaveCount(0);

    status = "delete-failed";
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Retry Delete" })
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Stop tracking deployment" })
    ).toBeVisible();
  });

  test("renders protection observations as historical text while a deploy waits and completes @safety", async ({
    page,
    canvas
  }) => {
    await routeDeployedPage(page, () => "in_progress");
    const logs = [
      describeWorkflowProtection(parseWorkflowProtection([pendingEnvironment]))
    ];
    let status = "in_progress";
    await page.route("**/api/deploy-status**", async (route) => {
      const since = Number(
        new URL(route.request().url()).searchParams.get("since") ?? 0
      );
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status,
          active: status === "in_progress",
          repairing: false,
          logsNew: logs.slice(since),
          logTotal: logs.length,
          attempt: { id: "protection-fixture" }
        })
      });
    });
    await gotoCanvas(page, canvas, "deployed");
    const output = page.locator("#deployed-log-output");
    await expect(output).toContainText(logs[0]);
    await expect(output.locator("review")).toHaveCount(0);
    await expectNoWcagViolations(page);
    logs.push(
      "Observation: run left the protection wait; continuing to monitor."
    );
    await expect(output).toContainText(logs[1]);
    await expect(output).not.toContainText("approval status is unknown");
    logs.push(
      "Observation: workflow completed; earlier protection observations are historical."
    );
    status = "complete";
    await expect(output).toContainText(logs[2]);
    await expect(output).toContainText("Required reviewers are configured.");
    await expect(output).not.toContainText("approved");
    await page.getByRole("link", { name: "Deployments", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/page=deploying/);
  });

  for (const completed of [false, true]) {
    for (const evidence of ["missing", "malformed", "auth"] as const) {
      test(`shows retained ${completed ? "unconfirmed completion" : "timeout"} details despite ${evidence} artifacts through the real graph route in Chromium @safety`, async ({
        page,
        canvas
      }, testInfo) => {
        await page.clock.install();
        const resources: CanvasGraphResource[] = [
          {
            id: "app/web",
            name: "web",
            type: "Radius.Compute/containers",
            codeReference: `${SOURCE_FILE}#L${SOURCE_LINE}`,
            deployStatus: "in_progress"
          },
          {
            id: "app/db",
            name: "db",
            type: "Radius.Data/sqlDatabases",
            codeReference: `${SOURCE_FILE}#L${SOURCE_LINE}`,
            deployStatus: "success"
          }
        ];
        const topology = resources.map(({ id, name, type, codeReference }) => ({
          id,
          name,
          type,
          codeReference
        }));
        const monitorState: CanvasState = {};
        if (completed) {
          await createUnconfirmedMonitor("future_conclusion").monitor.run({
            appFile: ".radius/app.bicep",
            entry: { state: monitorState },
            repo: REPOSITORY,
            branch: WORKTREE_BRANCH,
            provider: "azure",
            requestedEnvironment: "fixture-environment",
            resources,
            log: () => {}
          });
        } else {
          settleDeployStatuses(resources, "monitor_timed_out");
        }
        await canvas.seedState({
          ...baseCanvasState(canvas.workspacePath),
          ...monitorState,
          graphResources: topology,
          deployingResources: resources,
          deployStatus: "failed",
          deployErrorKind: "run-unconfirmed",
          deployRunId: completed ? monitorState.deployRunId : 7,
          deployEnvName: "fixture-environment",
          deployAppName: "radius-app"
        });
        const scenario = defaultFakeCliScenario();
        await canvas.setScenario({
          ...scenario,
          commands: [
            ...scenario.commands,
            {
              tool: "gh",
              args: [
                "api",
                `/repos/${REPOSITORY}/actions/artifacts?per_page=${ARTIFACT_PAGE_SIZE}&page=1`,
                "--include",
                "--method",
                "GET"
              ],
              stdout:
                `HTTP/2 ${evidence === "auth" ? 403 : 200}\n\n` +
                (evidence === "malformed" ?
                  '{"message":"not a listing"}'
                : JSON.stringify({ artifacts: [] })),
              exitCode: evidence === "auth" ? 1 : 0,
              stderr: evidence === "auth" ? "HTTP 403 Forbidden" : ""
            }
          ]
        });
        await routeDeployedPage(page, () => "failed");
        await page.unroute("**/api/deployed-graph**");
        let graphRequests = 0;
        page.on("request", (request) => {
          if (new URL(request.url()).pathname === "/api/deployed-graph") {
            graphRequests++;
          }
        });

        await gotoCanvas(page, canvas, "deployed");

        await expect(page.getByAltText("Failed", { exact: true })).toHaveCount(
          1
        );
        await expect(
          page.getByAltText("Deployed", { exact: true })
        ).toHaveCount(1);
        await expect(
          page.getByAltText("In progress", { exact: true })
        ).toHaveCount(0);
        const details = page
          .locator(".rad-node")
          .filter({ hasText: "web" })
          .getByRole("button", { name: "Show details" });
        await details.focus();
        await page.keyboard.press("Enter");
        await expect(page.locator("[data-radius-details]")).toContainText(
          completed ?
            DEPLOY_COMPLETED_UNCONFIRMED_MESSAGE
          : DEPLOY_MONITOR_TIMED_OUT_MESSAGE
        );
        if (completed) {
          await expect(page.locator("[data-radius-details]")).not.toContainText(
            "may still be running"
          );
          await expect(page.locator("[data-radius-details]")).not.toContainText(
            "Deployment failed"
          );
        }
        const detailsAccessibility = await new AxeBuilder({ page })
          .include("[data-radius-details]")
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
          .analyze();
        expect(detailsAccessibility.violations).toEqual([]);
        if (completed) {
          await expect(page.locator("[data-radius-details]")).toBeVisible();
          await captureDeployEvidence(
            page,
            testInfo,
            "unconfirmed-completion-resource-details"
          );
        }
        const requestsAfterSettlement = graphRequests;
        await page.clock.fastForward(DEPLOYED_GRAPH_POLL_MS * 2);
        expect(graphRequests).toBe(requestsAfterSettlement);
        await expect(
          page.getByAltText("In progress", { exact: true })
        ).toHaveCount(0);
      });
    }
  }

  test("preserves graph zoom while a deployment refreshes in Chromium", async ({
    page,
    canvas
  }) => {
    await page.clock.install();
    let graphRequests = 0;
    await routeDeployedPage(page, () => "pending");
    await page.unroute("**/api/deployed-graph**");
    await page.route("**/api/deployed-graph**", async (route) => {
      graphRequests++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          resources: [
            {
              id: "app/web",
              name: "web",
              type: "Radius.Compute/containers",
              deployStatus: graphRequests === 1 ? "pending" : "success"
            },
            {
              id: "app/db",
              name: "db",
              type: "Radius.Data/sqlDatabases",
              deployStatus: graphRequests === 1 ? "pending" : "success"
            }
          ],
          mode: "live",
          branch: WORKTREE_BRANCH,
          application: "radius-app",
          updatedAt: "2026-09-03T19:00:00Z"
        })
      });
    });
    await gotoCanvas(page, canvas, "deployed");
    await expect(page.getByAltText("In progress")).toHaveCount(2);

    const viewport = page.locator(".react-flow__viewport");
    const zoomOut = page.locator(".react-flow__controls-zoomout");
    const fittedTransform = await waitForStableComputedTransform(
      page,
      viewport
    );
    await zoomOut.click();
    const zoomedTransform = await waitForStableComputedTransform(
      page,
      viewport
    );
    // The refresh assertion below is only meaningful if the zoom control
    // actually moved the viewport first.
    expect(zoomedTransform).not.toBe(fittedTransform);

    await page.clock.fastForward(DEPLOYED_GRAPH_POLL_MS);
    await expect.poll(() => graphRequests).toBe(2);
    await expect(page.getByAltText("Deployed")).toHaveCount(2);
    expect(await waitForStableComputedTransform(page, viewport)).toBe(
      zoomedTransform
    );
  });

  test("confirms external cleanup by keyboard and sends the failed teardown identity @safety", async ({
    page,
    canvas
  }) => {
    const requests: Array<{ body: unknown; nonce: string }> = [];
    await routeDeployedPage(
      page,
      () => (requests.length === 0 ? "delete-failed" : null),
      (body, nonce) => {
        requests.push({ body, nonce });
      }
    );
    await gotoCanvas(page, canvas, "deployed");

    const action = page.getByRole("button", {
      name: "Stop tracking deployment"
    });
    await action.focus();
    await page.keyboard.press("Enter");

    const dialog = page.getByRole("dialog", {
      name: "Mark cleanup complete"
    });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("does not delete cloud resources");
    const intent = page.getByRole("button", {
      name: "I completed cleanup outside Canvas"
    });
    await expect(intent).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toContainText(
      "Resources created before the deployment failed may remain"
    );
    await page.keyboard.press("Enter");

    const input = page.locator("#del-confirm-input");
    await expect(input).toBeFocused();
    await expectNoWcagViolations(page);
    await page.keyboard.type("radius-app/fixture-environment");
    await page.keyboard.press("Enter");

    await expect.poll(() => requests).toHaveLength(1);
    expect(requests[0].body).toEqual({
      repo: REPOSITORY,
      environment: "fixture-environment",
      application: "radius-app"
    });
    expect(requests[0].nonce).not.toBe("");
    await expect(page.locator("#deployed-inline-status")).toContainText(
      "Cloud resources were not deleted"
    );
    await expect(page.locator("#deployed-delete-btn")).toHaveText(
      "Deploy Application"
    );
  });

  test("forces a delete only after the conflict probe proves the deployment is stuck @safety", async ({
    page,
    canvas
  }) => {
    const deletes: unknown[] = [];
    let conflict = false;
    await routeDeployedPage(page, () => "delete-failed");
    await page.route("**/api/delete-conflict**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(
          conflict ?
            { conflict: true, resourceState: "Updating", forced: false }
          : { conflict: false }
        )
      });
    });
    await page.route("**/api/delete-deployment", async (route) => {
      deletes.push(route.request().postDataJSON());
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ success: true, forced: conflict })
      });
    });
    await gotoCanvas(page, canvas, "deployed");

    // Without a proven conflict the ordinary confirmation stays in place, so a
    // routine delete-failed row can never be escalated by accident.
    await page.getByRole("button", { name: "Retry Delete" }).click();
    await expect(
      page.getByRole("button", { name: "I want to delete this deployment" })
    ).toBeVisible();
    await page.keyboard.press("Escape");

    conflict = true;
    await page.getByRole("button", { name: "Retry Delete" }).click();
    // The forced question uses the product's lighter confirmation: one
    // decision, asked once the ordinary delete has already been answered.
    const confirmModal = page.locator("#env-confirm-modal");
    await expect(confirmModal).toContainText("Force delete this deployment?");
    await expect(confirmModal).toContainText("may still be updating");
    await expect(confirmModal).toContainText(
      "may leave orphaned external resources that require manual cleanup"
    );
    await expect(page.getByRole("button", { name: "Cancel" })).toBeFocused();
    await expectNoWcagViolations(page);

    // Cancelling is the safe default and must never delete anything.
    await page.keyboard.press("Escape");
    await expect(confirmModal).toBeHidden();
    expect(deletes).toHaveLength(0);

    await page.getByRole("button", { name: "Retry Delete" }).click();
    await page.getByRole("button", { name: "Force delete" }).click();

    await expect.poll(() => deletes).toHaveLength(1);
    expect(deletes[0]).toMatchObject({
      environment: "fixture-environment",
      application: "radius-app",
      force: true,
      deploymentId: "7",
      provider: "azure",
      runAttempt: 1,
      runUrl: `https://github.com/${REPOSITORY}/actions/runs/42`,
      deleteLogin: "fixture-user"
    });
  });

  // The Cloud E2E force-delete case's helper, against the real deployed and
  // Deployments pages. The dispatch's answers are the canvas's recorded ones.
  async function routeCloudForceDelete(
    page: Page,
    answers: readonly { status: number; body: unknown }[],
    forcedResult: { read: boolean; skippedDeployments: string[] },
    offersForce = true
  ): Promise<{ dispatches: () => number }> {
    let deleted = false;
    let dispatches = 0;
    await routeDeployedPage(page, () => "delete-failed");
    await page.route("**/api/list-deployments**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          deleteLogin: "fixture-user",
          deployments:
            deleted ?
              []
            : [
                {
                  app: "radius-app",
                  environment: "fixture-environment",
                  status: "delete-failed",
                  deploymentId: "7",
                  provider: "aws",
                  runAttempt: 1,
                  runUrl: `https://github.com/${REPOSITORY}/actions/runs/42`,
                  identity: { state: "known", application: "radius-app" }
                }
              ]
        })
      });
    });
    await page.route("**/api/delete-conflict**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          conflict: offersForce,
          resourceState: "",
          cleanupInventoryUnavailable: offersForce,
          unrecoverableDeployments: offersForce ? [CLOUD_FORCE_DEPLOYMENT] : [],
          forced: false,
          detail: ""
        })
      });
    });
    await page.route("**/api/delete-deployment", async (route) => {
      const answer = answers[Math.min(dispatches, answers.length - 1)];
      dispatches += 1;
      if (answer?.status === 200) deleted = true;
      await route.fulfill({
        status: answer?.status ?? 500,
        contentType: "application/json",
        body: JSON.stringify(answer?.body ?? {})
      });
    });
    await page.route("**/api/forced-delete-result**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...forcedResult,
          skippedListIncomplete: false,
          detail: ""
        })
      });
    });
    return { dispatches: () => dispatches };
  }

  const CLOUD_FORCE_DEPLOYMENT =
    "/planes/radius/local/resourceGroups/default/providers/Microsoft.Resources/deployments/recipe1797916298178860950";
  const CLOUD_FORCED_RUN = `https://github.com/${REPOSITORY}/actions/runs/77`;
  // What the canvas answered a forced delete right after a refused one, before
  // it released the finished delete's claim itself.
  const settledRefusal = {
    status: 409,
    body: {
      error:
        "The original delete workflow finished. Refresh the deployment and confirm again before sending a new request."
    }
  };
  const accepted = {
    status: 200,
    body: { success: true, runUrl: CLOUD_FORCED_RUN, forced: true }
  };
  const noRuns: Pick<CloudCommandPort, "runGh"> = {
    runGh: async () => ({ code: 0, stdout: "[]", stderr: "" })
  };
  // Playwright's Page is an event emitter, though its type doesn't say so.
  const requestListeners = (page: Page) =>
    (page as Page & Pick<EventEmitter, "listenerCount">).listenerCount(
      "request"
    );
  const forceThroughHelper = (page: Page, runs: WorkflowRunLedger) =>
    forceDeleteDeploymentThroughCanvas(page, {
      commands: noRuns,
      repository: REPOSITORY,
      application: "radius-app",
      environment: "fixture-environment",
      deploymentId: CLOUD_FORCE_DEPLOYMENT,
      runs,
      buttonTimeoutMs: 10_000,
      timeoutMs: 25_000
    });

  test("the cloud force-delete helper forces the delete with one confirmation, and tracks the forced run", async ({
    page,
    canvas
  }) => {
    const routed = await routeCloudForceDelete(page, [accepted], {
      read: true,
      skippedDeployments: [CLOUD_FORCE_DEPLOYMENT]
    });
    await gotoCanvas(page, canvas, "deployed");
    const listeners = requestListeners(page);
    const runs = createWorkflowRunLedger();

    expect(await forceThroughHelper(page, runs)).toBe("77");
    expect(routed.dispatches()).toBe(1);
    expect([...runs.owned]).toEqual(["77"]);
    expect(runs.untracked).toBe(false);
    expect(requestListeners(page)).toBe(listeners);
  });

  test("the cloud force-delete helper names what differed when the page can't list the skipped deployment", async ({
    page,
    canvas
  }) => {
    await routeCloudForceDelete(page, [accepted], {
      read: false,
      skippedDeployments: []
    });
    await gotoCanvas(page, canvas, "deployed");
    const listeners = requestListeners(page);
    const runs = createWorkflowRunLedger();

    await expect(forceThroughHelper(page, runs)).rejects.toThrow(
      `The canvas didn't force the delete as expected:\n  - The Deployments page didn't list recipe deployment ${CLOUD_FORCE_DEPLOYMENT} as skipped`
    );
    // The run was found, so teardown owns it.
    expect([...runs.owned]).toEqual(["77"]);
    expect(runs.untracked).toBe(false);
    expect(requestListeners(page)).toBe(listeners);
  });

  for (const [label, answers, message] of [
    [
      "another refusal",
      [
        {
          status: 409,
          body: { error: "Another deployment operation is already starting." }
        }
      ],
      'answered HTTP 409: {"error":"Another deployment operation is already starting."}'
    ],
    [
      "a refusal that once asked the user to confirm again",
      [settledRefusal, accepted],
      `answered HTTP 409: ${JSON.stringify(settledRefusal.body)}`
    ],
    [
      "a server error",
      [{ status: 500, body: { error: "boom" } }],
      "answered HTTP 500"
    ]
  ] as const) {
    test(`the cloud force-delete helper fails on ${label}, and keeps the dispatch untracked`, async ({
      page,
      canvas
    }) => {
      await routeCloudForceDelete(page, answers, {
        read: true,
        skippedDeployments: [CLOUD_FORCE_DEPLOYMENT]
      });
      await gotoCanvas(page, canvas, "deployed");
      const listeners = requestListeners(page);
      const runs = createWorkflowRunLedger();

      await expect(forceThroughHelper(page, runs)).rejects.toThrow(message);
      // The canvas may have dispatched a run nobody found, so teardown keeps
      // the fixture's state.
      expect(runs.untracked).toBe(true);
      expect(runs.owned.size).toBe(0);
      expect(requestListeners(page)).toBe(listeners);
    });
  }

  test("the cloud force-delete helper tracks nothing when the canvas doesn't offer force", async ({
    page,
    canvas
  }) => {
    const routed = await routeCloudForceDelete(
      page,
      [accepted],
      { read: true, skippedDeployments: [CLOUD_FORCE_DEPLOYMENT] },
      false
    );
    await gotoCanvas(page, canvas, "deployed");
    const listeners = requestListeners(page);
    const runs = createWorkflowRunLedger();

    await expect(
      forceDeleteDeploymentThroughCanvas(page, {
        commands: noRuns,
        repository: REPOSITORY,
        application: "radius-app",
        environment: "fixture-environment",
        deploymentId: CLOUD_FORCE_DEPLOYMENT,
        runs,
        buttonTimeoutMs: 2_000,
        timeoutMs: 25_000
      })
    ).rejects.toThrow("#env-confirm-modal");
    // Nothing was sent, so teardown has no run to wait for.
    expect(routed.dispatches()).toBe(0);
    expect(runs.untracked).toBe(false);
    expect(runs.owned.size).toBe(0);
    expect(requestListeners(page)).toBe(listeners);
  });

  // Radius refuses the delete because it can't confirm what a failed recipe
  // deployment created (#1302). The force question names the deployment, and
  // once the forced delete finishes the Deployments page lists what it skipped.
  test("forces past an unrecoverable recipe cleanup inventory and lists what Radius skipped @safety", async ({
    page,
    canvas
  }) => {
    const deployment = `/planes/radius/local/resourceGroups/default/providers/Microsoft.Resources/deployments/recipe${"1795135835408970296".repeat(4)}`;
    const hostile = '<img src=x onerror="window.__forcedXss=1">';
    const forcedRun = `https://github.com/${REPOSITORY}/actions/runs/77`;
    const deletes: unknown[] = [];
    const results: string[] = [];
    const listings: { fresh: boolean }[] = [];
    let deleted = false;
    await page.clock.install();
    await routeDeployedPage(page, () => "delete-failed");
    await page.route("**/api/list-deployments**", async (route) => {
      listings.push({
        fresh: new URL(route.request().url()).searchParams.get("fresh") === "1"
      });
      await new Promise((resolve) => setTimeout(resolve, LISTING_LATENCY_MS));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          deleteLogin: "fixture-user",
          deployments:
            deleted ?
              []
            : [
                {
                  app: "radius-app",
                  environment: "fixture-environment",
                  status: "delete-failed",
                  deploymentId: "7",
                  provider: "azure",
                  runAttempt: 1,
                  runUrl: `https://github.com/${REPOSITORY}/actions/runs/42`,
                  identity: { state: "known", application: "radius-app" }
                }
              ]
        })
      });
    });
    await page.route("**/api/delete-conflict**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          conflict: true,
          resourceState: "",
          cleanupInventoryUnavailable: true,
          unrecoverableDeployments: [deployment, hostile],
          forced: false,
          detail: ""
        })
      });
    });
    await page.route("**/api/delete-deployment", async (route) => {
      deletes.push(route.request().postDataJSON());
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ success: true, runUrl: forcedRun, forced: true })
      });
    });
    await page.route("**/api/forced-delete-result**", async (route) => {
      results.push(route.request().url());
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          read: true,
          skippedDeployments: [deployment, hostile],
          skippedListIncomplete: false,
          detail: ""
        })
      });
    });

    await gotoCanvas(page, canvas, "deployed");
    await page.getByRole("button", { name: "Retry Delete" }).click();
    const confirmModal = page.locator("#env-confirm-modal");
    await expect(confirmModal).toContainText("Force delete this deployment?");
    await expect(confirmModal).toContainText(
      "Radius can't confirm which resources a failed recipe deployment created"
    );
    await expect(page.locator("#env-confirm-usage-label")).toHaveText(
      "Radius can't confirm what these recipe deployments created:"
    );
    await expect(page.locator("#env-confirm-usage-list li")).toHaveText([
      deployment,
      hostile
    ]);
    await expect(page.locator("#env-confirm-usage-list img")).toHaveCount(0);
    // A long deployment ID wraps inside the dialog instead of widening it.
    const usage = page.locator("#env-confirm-usage-list");
    expect(
      await usage.evaluate((list) => list.scrollWidth <= list.clientWidth)
    ).toBe(true);
    await expect(page.getByRole("button", { name: "Cancel" })).toBeFocused();
    await expectNoWcagViolations(page);

    await page.getByRole("button", { name: "Force delete" }).click();
    await page.waitForURL(/[?&]page=deploying&/);
    expect(deletes).toEqual([
      expect.objectContaining({
        force: true,
        application: "radius-app",
        deploymentId: "7",
        provider: "azure"
      })
    ]);

    const status = page.locator("#deploy-inline-status");
    await expect(status).toContainText("Force deleting deployment");
    await expect.poll(() => listings.length).toBeGreaterThan(0);
    await page.waitForTimeout(LISTING_LATENCY_MS + 300);
    deleted = true;
    await nextDeleteCheck(page, listings);

    await expect(status).toContainText("has been successfully deleted.");
    await expect(status).toContainText(
      `Radius skipped, or may have skipped, cleanup for these failed recipe deployments, so resources they created may remain: ${deployment}, ${hostile}.`
    );
    await expect(status.locator("img")).toHaveCount(0);
    expect(await page.evaluate(() => "__forcedXss" in window)).toBe(false);
    await expect(
      status.getByRole("link", { name: /View delete workflow run/ })
    ).toHaveAttribute("href", forcedRun);
    expect(
      await status.evaluate(
        (element) => element.scrollWidth <= element.clientWidth
      )
    ).toBe(true);
    expect(results).toHaveLength(1);
    const query = new URL(results[0]).searchParams;
    expect(query.get("application")).toBe("radius-app");
    expect(query.get("runUrl")).toBe(forcedRun);
  });

  test("follows a delete on the Deployed graph page past three minutes until its row is gone", async ({
    page,
    canvas
  }) => {
    const row = (app: string) => ({
      app,
      environment: "fixture-environment",
      status: "deleting",
      deploymentId: "12",
      provider: "azure",
      runAttempt: 1,
      runUrl: `https://github.com/${REPOSITORY}/actions/runs/9`,
      identity:
        app ?
          { state: "known", application: app }
        : {
            state: "unavailable",
            reason:
              "Application identity is unavailable; the run's identity artifact is missing or expired."
          }
    });
    // The run's deployment record has no status for a moment, so its lookup
    // fails. Then the run reports its application only when `rad app delete`
    // ends.
    let listing: Record<string, unknown> = {
      deployments: [],
      environmentDiagnostics: [
        {
          environment: "fixture-environment",
          kind: "error",
          message:
            "Could not identify GitHub deployment 12 for environment fixture-environment."
        }
      ]
    };
    const listings: { fresh: boolean }[] = [];
    let graphLoads = 0;
    await page.clock.install();
    await routeDeployedPage(page, () => null);
    await page.route("**/api/list-deployments**", async (route) => {
      listings.push({
        fresh: new URL(route.request().url()).searchParams.get("fresh") === "1"
      });
      await new Promise((resolve) => setTimeout(resolve, LISTING_LATENCY_MS));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...listing, deleteLogin: "fixture-user" })
      });
    });
    await page.route("**/api/deployed-graph**", async (route) => {
      graphLoads++;
      await route.fallback();
    });
    const pageNow = (): Promise<number> => page.evaluate(() => Date.now());

    await gotoCanvas(page, canvas, "deployed");
    const action = page.locator("#deployed-delete-btn");
    const inline = page.locator("#deployed-inline-status");
    await expect(inline).toContainText(
      "Could not identify GitHub deployment 12"
    );
    await expect(action).toBeDisabled();
    await expect.poll(() => listings.length).toBe(1);
    listing = { deployments: [row("")] };
    await nextDeleteCheck(page, listings, false);
    await expect(inline).toBeHidden();
    await expect(action).toHaveText("Delete Deployment");
    await expect(action).toBeDisabled();

    // One jump past the fast window fires the pending check, after which the
    // page checks once a minute rather than every few seconds.
    const beforeJump = listings.length;
    await page.clock.fastForward(DEPLOYED_STATE_POLL_FAST_WINDOW_MS);
    await expect.poll(() => listings.length).toBe(beforeJump + 1);
    const windowEnd = await pageNow();
    await nextDeleteCheck(page, listings, false);
    expect((await pageNow()) - windowEnd).toBeGreaterThanOrEqual(
      DEPLOYED_STATE_POLL_SLOW_MS - DEPLOYED_STATE_POLL_MS
    );

    listing = { deployments: [row("radius-app")] };
    await nextDeleteCheck(page, listings, false);
    await expect(action).toHaveText("Deleting…");

    const graphLoadsBefore = graphLoads;
    listing = { deployments: [] };
    await nextDeleteCheck(page, listings, false);
    await expect(action).toHaveText("Deploy Application");
    await expect(inline).toBeHidden();
    // The deleted deployment's graph is replaced without a reload.
    await expect.poll(() => graphLoads).toBe(graphLoadsBefore + 1);
    await expectNoMoreDeleteChecks(page, listings);
  });

  // The forced delete starts on the Deployed graph page and is followed on the
  // Deployments page. Without a run URL, only the deleted record's ID tells
  // this delete's failure apart from the one that made the user force it.
  test("follows a forced delete without a run URL from the graph to its own failure @safety", async ({
    page,
    canvas
  }) => {
    const deployment = (id: string, run: string) => ({
      app: "radius-app",
      environment: "fixture-environment",
      status: "delete-failed",
      deploymentId: id,
      runUrl: `https://github.com/${REPOSITORY}/actions/runs/${run}`,
      runAttempt: 1,
      provider: "azure",
      identity: { state: "known", application: "radius-app" }
    });
    let current = deployment("11", "8");
    const listings: { fresh: boolean }[] = [];
    const deletes: unknown[] = [];
    await page.clock.install();
    await routeDeployedPage(page, () => "delete-failed");
    await page.route("**/api/list-deployments**", async (route) => {
      const query = new URL(route.request().url()).searchParams;
      if (query.get("repo") !== REPOSITORY)
        throw new Error(`Unexpected listing: ${route.request().url()}`);
      listings.push({ fresh: query.get("fresh") === "1" });
      await new Promise((resolve) => setTimeout(resolve, LISTING_LATENCY_MS));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          deployments: [current],
          deleteLogin: "fixture-user"
        })
      });
    });
    await page.route("**/api/delete-conflict**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          conflict: true,
          resourceState: "Updating",
          forced: false
        })
      });
    });
    await page.route("**/api/delete-deployment", async (route) => {
      deletes.push(route.request().postDataJSON());
      // The workflow was dispatched, but its run was not found.
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ success: true, runUrl: "", forced: true })
      });
    });

    await gotoCanvas(page, canvas, "deployed");
    await page.getByRole("button", { name: "Retry Delete" }).click();
    await page.getByRole("button", { name: "Force delete" }).click();
    await page.waitForURL(/[?&]page=deploying&/);
    const redirect = new URL(page.url()).searchParams;
    expect(redirect.get("delete")).toBe("forced");
    expect(redirect.get("run")).toBe("");
    expect(redirect.get("deployment")).toBe("11");
    expect(deletes).toEqual([
      expect.objectContaining({
        force: true,
        application: "radius-app",
        deploymentId: "11",
        runUrl: `https://github.com/${REPOSITORY}/actions/runs/8`,
        runAttempt: 1,
        provider: "azure",
        deleteLogin: "fixture-user"
      })
    ]);

    const status = page.locator("#deploy-inline-status");
    const row = page.locator("#deploy-table-body tr", {
      hasText: "fixture-environment"
    });
    await expect(status).toContainText("Force deleting deployment");
    await expect(row).toContainText("Deleting");
    // The redirected page's first load.
    await expect.poll(() => listings.at(-1)?.fresh).toBe(true);
    await page.waitForTimeout(LISTING_LATENCY_MS + 300);

    // The earlier failure is still the newest record, so the poll keeps going.
    for (let check = 0; check < 3; check++) {
      await nextDeleteCheck(page, listings);
      await expect(row).toContainText("Deleting");
      await expect(status).not.toContainText("failed.");
    }

    current = deployment("12", "9");
    await nextDeleteCheck(page, listings);
    await expect(status).toContainText(
      "Force deleting deployment of application radius-app in environment fixture-environment failed."
    );
    await expect(row).toContainText("Delete failed");

    await expectNoMoreDeleteChecks(page, listings);
  });

  test("recovers a blocked application delete without dispatching from Deployments @safety", async ({
    page,
    canvas
  }) => {
    const requests: unknown[] = [];
    const deletes: string[] = [];
    await page.route("**/api/delete-deployment", async (route) => {
      deletes.push(route.request().url());
      await route.abort();
    });
    await page.route("**/api/recover-application-delete", async (route) => {
      const body = route.request().postDataJSON();
      requests.push(body);
      expect(route.request().headers()["x-radius-mutation-nonce"]).toBeTruthy();
      if (body.recoveryRunId) {
        await route.fulfill({
          status: 409,
          json: { error: "The original run is not terminal." }
        });
      } else {
        await route.fulfill({
          json:
            body.action === "inspect" ?
              { correlationId: "dep-original", eligibleAt: 0 }
            : { abandoned: true }
        });
      }
    });
    await gotoCanvas(page, canvas, "deploying");
    const panel = page.locator("#delete-recovery");
    await panel.locator("summary").focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await expect(panel.getByLabel("Application name")).toBeFocused();
    await page.keyboard.type("radius-app");
    await page.keyboard.press("Tab");
    await page.keyboard.type("fixture-environment");
    await page.keyboard.press("Tab");
    await page.keyboard.type("fixture-user");
    await page.keyboard.press("Tab");
    await page.keyboard.type("42");
    await page.keyboard.press("Tab");
    await expect(
      panel.getByRole("button", { name: "Verify original run" })
    ).toBeFocused();
    await page.keyboard.press("Enter");
    const status = panel.getByRole("status");
    await expect(status).toHaveText("The original run is not terminal.");
    await expect(status).toBeFocused();
    const heading = await panel.locator("summary").boundingBox();
    const instructions = await panel
      .getByText("Use this only when", {
        exact: false
      })
      .boundingBox();
    const verifyButton = await panel
      .getByRole("button", { name: "Verify original run" })
      .boundingBox();
    const inspectButton = await panel
      .getByRole("button", { name: "Inspect unconfirmed delete" })
      .boundingBox();
    const message = await status.boundingBox();
    if (
      !heading ||
      !instructions ||
      !verifyButton ||
      !inspectButton ||
      !message
    ) {
      throw new Error("Missing recovery panel layout");
    }
    const instructionGap = instructions.y - heading.y - heading.height;
    const controlsBottom = Math.max(
      verifyButton.y + verifyButton.height,
      inspectButton.y + inspectButton.height
    );
    expect(instructionGap).toBeCloseTo(8);
    expect(message.y - controlsBottom).toBeCloseTo(instructionGap);
    await panel
      .getByRole("button", { name: "Inspect unconfirmed delete" })
      .press("Enter");
    await expect(status).toContainText("dep-original");
    await expect(status).toBeFocused();
    const abandon = panel.getByRole("button", {
      name: "Abandon unconfirmed delete"
    });
    await expect(abandon).toBeDisabled();
    const correlation = panel.getByLabel("Retype the displayed correlation");
    await expect(correlation).toHaveValue("");
    await correlation.focus();
    await page.keyboard.type("dep-original");
    await page.keyboard.press("Tab");
    await expect(panel.getByRole("checkbox")).toBeFocused();
    await expect(abandon).toBeDisabled();
    await page.keyboard.press("Space");
    await page.keyboard.press("Tab");
    await expect(abandon).toBeFocused();
    expect(
      (
        await new AxeBuilder({ page })
          .include("#delete-recovery")
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
          .analyze()
      ).violations
    ).toEqual([]);
    expect(requests).toHaveLength(2);
    await page.keyboard.press("Enter");
    await expect(status).toContainText("No workflow was sent");
    await expect(status).toBeFocused();
    expect(requests).toEqual([
      expect.objectContaining({ recoveryRunId: 42 }),
      expect.objectContaining({ action: "inspect" }),
      expect.objectContaining({
        action: "abandon-unconfirmed",
        correlationId: "dep-original",
        acceptLateDeleteRisk: true
      })
    ]);
    expect(deletes).toEqual([]);
  });

  for (const outcome of ["deleted", "failed"] as const) {
    test(`follows a delete started on the Deployments page until it is ${outcome} @safety`, async ({
      page,
      canvas
    }) => {
      const deleteRun = `https://github.com/${REPOSITORY}/actions/runs/9`;
      const record = (status: string, id: string, runUrl: string) => ({
        app: "radius-app",
        environment: "fixture-environment",
        status,
        deploymentId: id,
        runUrl,
        runAttempt: 1,
        provider: "azure",
        identity: { state: "known", application: "radius-app" }
      });
      let current: unknown[] = [
        record(
          "success",
          "11",
          `https://github.com/${REPOSITORY}/actions/runs/8`
        )
      ];
      const listings: { fresh: boolean }[] = [];
      await page.clock.install();
      await routeDeployedPage(page, () => "success");
      await page.route("**/api/list-deployments**", async (route) => {
        const query = new URL(route.request().url()).searchParams;
        if (query.get("repo") !== REPOSITORY)
          throw new Error(`Unexpected listing: ${route.request().url()}`);
        listings.push({ fresh: query.get("fresh") === "1" });
        await new Promise((resolve) => setTimeout(resolve, LISTING_LATENCY_MS));
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            deployments: current,
            deleteLogin: "fixture-user"
          })
        });
      });
      await page.route("**/api/delete-deployment", async (route) => {
        expect(route.request().postDataJSON()).toMatchObject({
          deploymentId: "11",
          runUrl: `https://github.com/${REPOSITORY}/actions/runs/8`,
          runAttempt: 1,
          provider: "azure",
          deleteLogin: "fixture-user"
        });
        current = [record("deleting", "12", deleteRun)];
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ success: true, runUrl: deleteRun })
        });
      });

      await gotoCanvas(page, canvas, "deploying");
      await page.getByRole("button", { name: "Delete Deployment" }).click();
      await page
        .getByRole("button", { name: "I want to delete this deployment" })
        .click();
      await page
        .getByRole("button", { name: /have read and understand/i })
        .click();
      await page
        .locator("#del-confirm-input")
        .fill("radius-app/fixture-environment");
      await page.locator("#del-confirm-btn").click();

      const status = page.locator("#deploy-inline-status");
      const row = page.locator("#deploy-table-body tr", {
        hasText: "fixture-environment"
      });
      await expect(status.getByRole("link")).toHaveAttribute("href", deleteRun);
      await expect(row).toContainText("Deleting");
      // The listing that repaints the row as the delete starts.
      await page.waitForTimeout(LISTING_LATENCY_MS + 300);
      // One listing per check: it both repaints the row and decides the
      // outcome.
      for (let check = 0; check < 2; check++) {
        await nextDeleteCheck(page, listings);
        await expect(row).toContainText("Deleting");
      }

      current =
        outcome === "deleted" ? [] : [record("delete-failed", "12", deleteRun)];
      await nextDeleteCheck(page, listings);
      await expect(status).toContainText(
        outcome === "deleted" ?
          "Deployment of application radius-app in environment fixture-environment has been successfully deleted."
        : "Deleting deployment of application radius-app in environment fixture-environment failed."
      );
      await expect(status.getByRole("link")).toHaveAttribute("href", deleteRun);
      if (outcome === "deleted") await expect(row).toHaveCount(0);
      else {
        await expect(row).toContainText("Delete failed");
        await expect(row).not.toContainText("Deleting");
      }

      await expectNoMoreDeleteChecks(page, listings);
    });
  }

  test("refuses force through real routes when the artifact changes after preview @safety", async ({
    page,
    canvas
  }) => {
    const scenario = defaultFakeCliScenario();
    const repositoryApi = `/repos/${REPOSITORY}`;
    const runApi = `${repositoryApi}/actions/runs/42`;
    const workflow = ".github/workflows/delete-application.yml";
    const download: FakeCliCommand = {
      tool: "gh",
      argsPrefix: [
        "run",
        "download",
        "42",
        "--name",
        "rad-delete-result",
        "--dir"
      ],
      argsSuffix: ["--repo", REPOSITORY],
      writeFilesDirectoryArg: "--dir"
    };
    const setEvidence = async (output: string) => {
      download.writeFiles = [
        {
          path: "rad-delete-result.json",
          content: JSON.stringify({
            resourceType: "application",
            name: "radius-app",
            outcome: "failed",
            forced: false,
            output
          })
        }
      ];
      await canvas.setScenario(scenario);
    };
    scenario.commands.unshift(
      download,
      workflowJobsCommand(42, "success"),
      {
        tool: "gh",
        args: [
          "api",
          `${runApi}/artifacts?per_page=100`,
          "--include",
          "--method",
          "GET"
        ],
        stdout:
          "HTTP/2 200\n\n" +
          JSON.stringify({
            artifacts: [
              { id: 104, name: "rad-delete-result", workflow_run: { id: 42 } }
            ]
          })
      },
      {
        tool: "gh",
        args: [
          "api",
          `${repositoryApi}/deployments?per_page=100&environment=fixture-environment`,
          "--jq",
          ".[].id"
        ],
        stdout: "7\n"
      },
      {
        tool: "gh",
        argsPrefix: [
          "api",
          `${repositoryApi}/deployments/7/statuses?per_page=1`
        ],
        stdout: `failure\thttps://github.com/${REPOSITORY}/actions/runs/42\t`
      },
      {
        tool: "gh",
        argsPrefix: ["api", runApi, "--jq"],
        stdout: `${workflow}\tcompleted\tfailure\t1\t\tRadius - Delete fixture-environment [radius:v1 app=radius-app] dep-preview\t42\t${REPOSITORY}\tworkflow_dispatch`
      },
      {
        tool: "gh",
        args: ["api", runApi],
        stdout: JSON.stringify({
          id: 42,
          run_attempt: 1,
          path: workflow,
          repository: { full_name: REPOSITORY },
          event: "workflow_dispatch",
          status: "completed",
          conclusion: "failure"
        })
      }
    );
    const conflict =
      'code Conflict: err the target resource is in progress state: "Updating"';
    const refusal =
      "The previous delete did not fail because a resource was stuck in a non-terminal state, so forcing would not help. Run the delete normally and address the reported failure.";
    await setEvidence(conflict);
    await routeDeployedPage(
      page,
      () => "delete-failed",
      undefined,
      [],
      "acting-user"
    );
    await gotoCanvas(page, canvas, "deployed");
    for (const attempt of [1, 2]) {
      await setEvidence(conflict);
      await page.getByRole("button", { name: "Retry Delete" }).click();
      const confirm = page.getByRole("button", {
        name: "Force delete",
        exact: true
      });
      await expect(confirm).toBeVisible();
      await setEvidence(`Readable non-conflict failure ${attempt}`);
      const deletion = page.waitForResponse(
        (response) =>
          response.url() === `${canvas.baseUrl}/api/delete-deployment`
      );
      await confirm.click();
      const response = await deletion;
      expect(response.status()).toBe(409);
      expect(await response.json()).toEqual({ error: refusal });
      await expect(page.getByText(refusal, { exact: true })).toBeVisible();
    }
    expect(workflowDispatches(await canvas.cliCalls())).toEqual([]);
  });

  test("announces a finished deploy away from the deployments page and keeps it dismissed", async ({
    page,
    canvas
  }) => {
    // The gap this closes: the deploy's only surface used to be the modal on
    // the Deployments page, which auto-hides on success. A user who walked over
    // to the graph while it ran was never told it finished.
    let notification: Record<string, unknown> = {
      attemptId: "attempt-9",
      runId: "101",
      status: "in_progress",
      application: "todolist",
      environment: "dev",
      error: "",
      // A run URL is published as soon as the run is tracked, so a healthy
      // deploy carries one too. It must not pull the chip out of the canvas.
      runUrl: "https://github.com/octo/todolist/actions/runs/101",
      repairing: false,
      finishedAt: 0
    };
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await page.route("**/api/deploy-notification**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(notification)
      });
    });

    await gotoCanvas(page, canvas, "graph");
    const chip = page.locator("#rad-deploychip");
    await expect(chip).toBeVisible();
    await expect(chip).toHaveText("Deploying todolist…");

    notification = { ...notification, status: "success", finishedAt: 1700 };
    await page.clock.fastForward(6000);
    await expect(chip).toHaveText("todolist deployed to dev");
    await expect(chip).toHaveAccessibleName("todolist deployed to dev");
    await expect(chip).toHaveAttribute("title", "todolist deployed to dev");
    // Success stays in the canvas despite its run URL, so following the chip
    // performs the in-canvas navigation the dismissal has to survive.
    await expect(chip).toHaveAttribute("href", "/?page=deploying");

    // Following the chip is what dismisses it, and the dismissal has to survive
    // the navigation it just performed — otherwise the same finished deploy is
    // re-announced on every page the user visits next.
    await chip.click();
    await page.waitForLoadState("domcontentloaded");
    await page.clock.fastForward(6000);
    await expect(page.locator("#rad-deploychip")).toBeHidden();
  });

  test("keeps the canvas in Radius when a failed chip is followed from another page", async ({
    page,
    canvas
  }) => {
    // The document-level pane navigator treats every `.rad-opchip` as a pane
    // trigger. Without stopPropagation this click reached it, was handled as
    // in-canvas navigation to an external URL, failed the pane fetch and fell
    // back to assigning the location — leaving the webview on a Chromium error
    // page with the canvas gone. The Applications page hid the bug, because
    // there the navigator's "already on this pane" guard happens to match an
    // external URL's default pane id, so this deliberately starts elsewhere.
    const runUrl = "https://github.com/octo/todolist/actions/runs/101";
    await page.route("**/api/deploy-notification**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          attemptId: "attempt-9",
          generation: 2,
          runId: "101",
          status: "failed",
          application: "todolist",
          environment: "dev",
          error: "Bicep template failed to compile",
          runUrl,
          repairing: false,
          finishedAt: 1800
        })
      });
    });

    // The host opens an external URL for real; here there is no host, so the
    // anchor's target="_blank" becomes a live popup navigation. It is routed at
    // context level — registered after the harness's offline guard, so it takes
    // precedence — because a popup's initial request never reaches page-level
    // routing. The request is observed instead of escaping the harness.
    let externalRequests = 0;
    await page.context().route("https://github.com/**", async (route) => {
      externalRequests += 1;
      await route.fulfill({
        status: 200,
        contentType: "text/html",
        body: "<html><body>GitHub run</body></html>"
      });
    });

    await gotoCanvas(page, canvas, "deploying");
    const chip = page.locator("#rad-deploychip");
    await expect(chip).toBeVisible();
    await expect(chip).toHaveAttribute("href", runUrl);
    // The chip is named by its short visible text, and the failure's own message
    // is the description the browser exposes.
    await expect(chip).toHaveAccessibleName("todolist deploy failed");
    await expect(chip).toHaveAccessibleDescription(
      "Bicep template failed to compile"
    );

    const before = page.url();
    await chip.click();
    // Long enough for a pane fetch and its location fallback to have run.
    await page.waitForTimeout(1500);

    // The canvas itself must not have moved. With the click reaching the pane
    // navigator this became the GitHub URL (or a Chromium error page once the
    // fetch failed), taking the panel down with it.
    expect(page.url()).toBe(before);
    expect(externalRequests).toBeGreaterThan(0);
    await expect(page.locator("#radius-topnav")).toBeVisible();
    await expect(chip).toBeVisible();
    await expect(page.locator("#deploy-progress-modal")).toBeAttached();
  });

  for (const evidence of [
    "primary failure with unavailable diagnostics",
    "unconfirmed completion",
    "primary failure with unavailable workflow log",
    "post-deployment teardown failure",
    "redacted workflow diagnostics"
  ]) {
    test(`preserves ${evidence} and keyboard dismissal @safety`, async ({
      page,
      canvas
    }, testInfo) => {
      const unconfirmed = evidence === "unconfirmed completion";
      const workflowLogUnavailable =
        evidence === "primary failure with unavailable workflow log";
      const diagnosticsRedacted = evidence === "redacted workflow diagnostics";
      const diagnosticCredential = "fixture-known-diagnostic-credential";
      const monitorState: CanvasState = {};
      if (unconfirmed) {
        await createUnconfirmedMonitor("future_conclusion").monitor.run({
          appFile: ".radius/app.bicep",
          entry: { state: monitorState },
          repo: REPOSITORY,
          branch: WORKTREE_BRANCH,
          provider: "azure",
          requestedEnvironment: "fixture-environment",
          resources: [],
          log: () => {}
        });
      }
      let error =
        unconfirmed ?
          monitorState.deployError
        : "Deployment failed (failure). Failed step: Run rad commands.\n\n" +
          "Error: recipe quota <img src=x>\n\nThe control-plane log could not be read.";
      if (workflowLogUnavailable) {
        const failure = await collectWorkflowFailure(
          { repo: REPOSITORY, runId: 77 },
          {
            status: "completed",
            conclusion: "failure",
            steps: [{ name: "Run rad commands", conclusion: "failure" }]
          },
          { provider: "azure", resourcesTouched: true },
          {
            readLog: async () => {
              throw new Error("fixture-private-log-read-error");
            },
            redactDiagnostic: redactCredentials,
            sleep: async () => {},
            readControlPlaneLog: async () => null
          }
        );
        error = failure.message;
      }
      if (evidence === "post-deployment teardown failure") {
        const steps = [
          {
            name: "Run rad commands",
            status: "completed",
            conclusion: "success"
          },
          { name: "Teardown", status: "completed", conclusion: "failure" }
        ];
        error = (
          await collectWorkflowFailure(
            { repo: REPOSITORY, runId: 77 },
            {
              status: "completed",
              conclusion: "failure",
              steps,
              jobs: [{ name: "deploy", steps }]
            },
            { provider: "azure", resourcesTouched: true },
            {
              readLog: async () =>
                "deploy\tTeardown\t2026-01-01 Error: <teardown>",
              redactDiagnostic: redactCredentials,
              sleep: async () => {},
              readControlPlaneLog: async () => null
            }
          )
        ).message;
      }
      if (diagnosticsRedacted) {
        const steps = [{ name: "Run rad commands", conclusion: "failure" }];
        error = (
          await collectWorkflowFailure(
            { repo: REPOSITORY, runId: 77 },
            {
              status: "completed",
              conclusion: "failure",
              steps,
              jobs: [{ name: "deploy", steps }]
            },
            { provider: "azure", resourcesTouched: true },
            {
              readLog: async () =>
                "deploy\tRun rad commands\t2026-01-01 Error: recipe <img src=x> client_secret=fixture-workflow-secret " +
                diagnosticCredential,
              redactDiagnostic: (value) =>
                redactCredentials(value, [diagnosticCredential]),
              sleep: async () => {},
              readControlPlaneLog: async () =>
                "error password=fixture-control-secret " + diagnosticCredential
            }
          )
        ).message;
      }
      if (typeof error !== "string")
        throw new Error("Missing monitor diagnostic");
      await page.route("**/api/deploy-status**", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            status: "failed",
            active: false,
            error,
            errorKind: unconfirmed ? monitorState.deployErrorKind : null,
            deployRunUrl:
              unconfirmed ?
                monitorState.deployRunUrl
              : `https://github.com/${REPOSITORY}/actions/runs/77`,
            repairing: false,
            handoff: { pending: false, state: "idle" },
            attempt: { targetRepo: "", environment: "" }
          })
        });
      });
      await page.goto(
        `${canvas.baseUrl}/?page=deploying&application=todolist&environment=fixture-environment`
      );
      await expect(page.locator("#deploy-progress-title")).toContainText(
        "failed"
      );
      await expect(page.locator("#deploy-progress-subtitle")).toContainText(
        error
      );
      await expect(page.locator("#deploy-progress-subtitle img")).toHaveCount(
        0
      );
      await expect(page.locator("#deploy-fail-repair-note")).toBeHidden();
      await expect(page.locator("#deploy-progress-modal")).toBeVisible();
      if (evidence === "post-deployment teardown failure") {
        await expect(page.locator("#deploy-progress-subtitle")).toContainText(
          "Radius state may not have been saved. The next deployment could restore older state that no longer matches the cloud resources."
        );
        await expect(page.locator("#deploy-progress-subtitle")).toContainText(
          "Review the Teardown logs and verify saved state before retrying."
        );
      }
      if (unconfirmed) {
        await expect(page.locator("#deploy-progress-subtitle")).toContainText(
          DEPLOY_COMPLETED_UNCONFIRMED_MESSAGE
        );
        await expect(
          page.locator("#deploy-progress-subtitle")
        ).not.toContainText("may still be running");
      }
      if (workflowLogUnavailable) {
        await expect(page.locator("#deploy-progress-subtitle")).toContainText(
          "Deployment failed (failure). Failed step: Run rad commands."
        );
        await expect(page.locator("#deploy-progress-subtitle")).toContainText(
          "The workflow log could not be read."
        );
        await expect(
          page.locator("#deploy-progress-subtitle")
        ).not.toContainText("fixture-private-log-read-error");
        await expect(
          page.locator("#deploy-progress-subtitle")
        ).not.toContainText("The control-plane log could not be read.");
      }
      if (diagnosticsRedacted) {
        await expect(page.locator("#deploy-progress-subtitle")).toContainText(
          "Deployment failed (failure). Failed step: Run rad commands."
        );
        await expect(page.locator("#deploy-progress-subtitle")).toContainText(
          "client_secret=[REDACTED]"
        );
        await expect(page.locator("#deploy-progress-subtitle")).toContainText(
          "password=[REDACTED]"
        );
        for (const credential of [
          diagnosticCredential,
          "fixture-workflow-secret",
          "fixture-control-secret"
        ]) {
          await expect(page.locator("body")).not.toContainText(credential);
          expect(await page.content()).not.toContain(credential);
        }
      }
      await expectNoWcagViolations(page);
      if (unconfirmed || workflowLogUnavailable) {
        await captureDeployEvidence(
          page,
          testInfo,
          unconfirmed ?
            "unconfirmed-completion-dialog"
          : "workflow-log-unavailable-dialog"
        );
      }
      const back = page.locator("#deploy-fail-back");
      await back.focus();
      await expect(back).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.locator("#deploy-progress-modal")).toBeHidden();
    });
  }

  // A recipe failure's error carries the whole nested Radius error and the
  // control-plane log.
  const longRecipeError =
    "Deployment failed (failure). Failed step: Run rad commands.\n\n" +
    Array.from(
      { length: 200 },
      () =>
        '{ "code": "OK", "message": "", "target": "/planes/radius/local/resourceGroups/default/providers/Radius.Security/secrets/fixture" }'
    ).join("\n");

  test("keeps Back to Deployments reachable when the failure error is very long @safety", async ({
    page,
    canvas
  }) => {
    // Without a height limit the dialog outgrew the panel, pushing Back to
    // Deployments off-screen with no way to scroll to it.
    await page.setViewportSize({ width: 900, height: 600 });
    await page.route("**/api/deploy-status**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "failed",
          active: false,
          error: longRecipeError,
          errorKind: null,
          deployRunUrl: `https://github.com/${REPOSITORY}/actions/runs/77`,
          repairing: false,
          handoff: { pending: false, state: "idle" },
          attempt: { targetRepo: "", environment: "" }
        })
      });
    });
    await page.goto(
      `${canvas.baseUrl}/?page=deploying&application=todolist&environment=fixture-environment`
    );
    const errorBlock = page.locator("#deploy-progress-error");
    await expect(errorBlock).toContainText("Failed step: Run rad commands.");
    const back = page.locator("#deploy-fail-back");
    await expect(back).toBeInViewport();
    await expect(
      page.getByRole("link", { name: "View workflow run in GitHub ↗" })
    ).toBeInViewport();
    expect(
      await errorBlock.evaluate(
        (element) => element.scrollHeight > element.clientHeight
      )
    ).toBe(true);
    await expectNoWcagViolations(page);
    await errorBlock.focus();
    await page.keyboard.press("End");
    await expect
      .poll(() => errorBlock.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(0);
    await back.click();
    await expect(page.locator("#deploy-progress-modal")).toBeHidden();
  });

  test("keeps the failure error's scroll and focus while the repair handoff polls @safety", async ({
    page,
    canvas
  }) => {
    let statusPolls = 0;
    await page.setViewportSize({ width: 900, height: 600 });
    await page.route("**/api/deploy", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true })
      });
    });
    await page.route("**/api/deploy-status", async (route) => {
      statusPolls++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "failed",
          error: longRecipeError,
          deployRunUrl: `https://github.com/${REPOSITORY}/actions/runs/77`,
          handoff: { pending: true, state: "pending" }
        })
      });
    });

    await gotoCanvas(page, canvas, "deploying");
    const deployNow = page.locator("#deploy-now-btn:not([disabled])");
    await expect(deployNow).toHaveText("Deploy");
    await deployNow.click();

    const errorBlock = page.locator("#deploy-progress-error");
    await expect(errorBlock).toContainText("Failed step: Run rad commands.");
    await errorBlock.focus();
    await errorBlock.evaluate((element) => {
      element.scrollTop = 200;
    });
    await expect
      .poll(() => errorBlock.evaluate((element) => element.scrollTop))
      .toBe(200);

    // Two more polls guarantee the first of them has re-rendered the failure.
    const pollsBefore = statusPolls;
    await expect
      .poll(() => statusPolls, { timeout: 15_000 })
      .toBeGreaterThanOrEqual(pollsBefore + 2);
    await expect(errorBlock).toBeFocused();
    expect(await errorBlock.evaluate((element) => element.scrollTop)).toBe(200);
  });

  test("shows the cloud-auth-drift panel and routes Re-verify to Environments @safety", async ({
    page,
    canvas
  }) => {
    // Exception 5.2: an environment that verified earlier can later fail to sign
    // in to the cloud before any resource is touched. The compiled deploying
    // page must render the dedicated "Cloud credentials need re-verifying" panel
    // (not the generic failure) and send the Re-verify button to Environments.
    // Unit tests cover the render in jsdom; this guards the built browser script
    // and the resume-from-redirect wiring end to end in Chromium.
    await page.route("**/api/deploy-status**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "failed",
          active: false,
          error:
            "ERROR: AADSTS700213: No matching federated identity record found.",
          deployRunUrl: `https://github.com/${REPOSITORY}/actions/runs/77`,
          errorKind: "cloud-auth-drift",
          errorBranch: "",
          errorPaths: "",
          repairing: false,
          handoff: { pending: false, state: "idle" },
          attempt: { targetRepo: "", environment: "" }
        })
      });
    });

    await page.goto(
      `${canvas.baseUrl}/?page=deploying&application=todolist&environment=fixture-environment`
    );
    await page.waitForLoadState("domcontentloaded");

    await expect(page.locator("#deploy-progress-title")).toHaveText(
      "Cloud credentials need re-verifying"
    );
    await expect(page.locator("#deploy-progress-subtitle")).toContainText(
      "could not authenticate to the cloud"
    );
    const reverify = page.locator("#deploy-reverify-credentials");
    await expect(reverify).toBeVisible();
    await expect(reverify).toHaveText("Re-verify credentials");
    // The generic "Deployment ... failed" heading must not be what the user sees
    // for a credential-drift failure, and no model-repair button is offered.
    await expect(page.locator("#deploy-progress-title")).not.toContainText(
      "failed"
    );

    await reverify.click();
    await page.waitForURL(/\/\?page=environment$/);
  });

  test("renders bounded redacted verification evidence from the real status service @safety", async ({
    page,
    canvas
  }) => {
    canvas.setGitHubToken(null);
    const operationId = await canvas.seedRestartedVerificationFailure();
    const commands: FakeCliCommand[] = [
      {
        tool: "gh",
        args: [
          "api",
          `repos/${REPOSITORY}/actions/runs/39`,
          "--include",
          "--method",
          "GET"
        ],
        stdout: 'HTTP/2 200\n\n{"status":"completed","conclusion":"failure"}'
      },
      {
        tool: "gh",
        args: [
          "api",
          `repos/${REPOSITORY}/actions/runs/39/jobs?per_page=100&page=1`,
          "--include",
          "--method",
          "GET"
        ],
        stdout:
          "HTTP/2 200\n\n" +
          JSON.stringify({
            jobs: [
              {
                steps: [
                  {
                    name: 'Azure Login (OIDC) password="fixture private step"',
                    conclusion: "failure"
                  }
                ]
              }
            ]
          })
      },
      {
        tool: "gh",
        args: ["run", "view", "39", "--log", "--repo", REPOSITORY],
        stdout:
          'Error: password="' +
          "fixture private log ".repeat(1000) +
          '"\nError: <b>fixture markup</b>\nError: ' +
          "z".repeat(6000)
      }
    ];
    await canvas.setScenario({
      commands: [...commands, ...defaultFakeCliScenario().commands]
    });
    const accounts = canvas.accountContext;
    const executor =
      await accounts.coordinator.createReadOnlyExecutor("repo-user");
    const releaseExecutor = accounts.registerExecutor(operationId, executor);
    let operationReads = 0;
    await page.route(/\/api\/operations\?repo=/, async (route) => {
      operationReads++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          operation:
            operationReads <= 2 ?
              {
                operationId,
                kind: "create",
                environment: "fixture-environment",
                provider: "azure",
                state: "verifying",
                currentStage: "verify",
                startedAt: new Date().toISOString(),
                verification: { dispatchedAt: Date.now(), runId: "39" }
              }
            : null
        })
      });
    });
    try {
      await page.clock.install();
      const observation = page.waitForResponse((response) =>
        response.url().includes("/api/verify-status?")
      );
      await gotoCanvas(page, canvas, "environment");
      const response = await observation;
      expect(response.status()).toBe(200);
      const body = await response.json();
      expect(body.state).toBe("failed");
      expect(body.error).toHaveLength(4000);
      expect(body.error).toContain("[REDACTED]");
      expect(JSON.stringify(body)).not.toContain("fixture private");
      const activity = page.locator("#env-progress-activity");
      await expect(activity).toContainText(
        "Credential verification failed (failure)."
      );
      await expect(activity).toContainText("[REDACTED]");
      await expect(activity).toContainText("<b>fixture markup</b>");
      await expect(activity.locator("b")).toHaveCount(0);
      await expect(page.locator("body")).not.toContainText("fixture private");
      await expect(page.locator("#env-progress-panel")).toHaveClass(
        /env-progress--failed/
      );
      await expect(
        page.locator("#env-progress-verify-bypass-button")
      ).toBeHidden();
      await expectNoWcagViolations(page);
    } finally {
      releaseExecutor();
    }
  });

  for (const category of ["permissions", "generic"] as const) {
    test(`handles ${category} verification failure without granting unsupported bypass @safety`, async ({
      page,
      canvas
    }) => {
      // Only definitive permission evidence may offer bypass. This drives the
      // real restart-recovery path — the tracker
      // observes a live operation, the server then loses that record, and the
      // verify-status endpoint reports a failure. For a bypassable failure the
      // compiled button renders in #env-progress-verify-bypass and POSTs with the
      // browser mutation nonce the real page was served. Unit tests cover the
      // render in jsdom; only Chromium proves the built script's real fetch
      // actually carries the nonce header.
      const operation = {
        operationId: "op-bypass-e2e",
        kind: "create",
        environment: "fixture-environment",
        provider: "azure",
        state: "verifying",
        currentStage: "verify",
        startedAt: new Date().toISOString(),
        verification: { dispatchedAt: Date.now(), runId: "555" }
      };
      let opCalls = 0;
      // The tracker must observe the operation at least once (so it commits to
      // this environment) before the record disappears; only then does it fall
      // back to the verify-status endpoint that surfaces the bypass. Serving the
      // operation for the first two reads (resume + first poll) and nothing after
      // reproduces that sequence deterministically.
      await page.route(/\/api\/operations\?repo=/, async (route) => {
        opCalls += 1;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(
            opCalls <= 2 ? { operation } : { operation: null }
          )
        });
      });
      const unavailableLog =
        "Credential verification failed (failure). Failed step: Azure Login (OIDC).\nThe verification log could not be read: the read timed out.";
      await page.route("**/api/verify-status**", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            state: "failed",
            terminal: false,
            category,
            ...(category === "permissions" ?
              { missingPermissions: ["Contributor"] }
            : { error: unavailableLog }),
            runId: "555",
            runUrl: `https://github.com/${REPOSITORY}/actions/runs/555`
          })
        });
      });
      let bypassNonce: string | null = null;
      let bypassBody: unknown = null;
      await page.route("**/api/bypass-verification**", async (route) => {
        const request = route.request();
        bypassNonce = request.headers()["x-radius-mutation-nonce"] ?? null;
        bypassBody = request.postDataJSON();
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ success: true, category: "permissions" })
        });
      });

      await page.clock.install();
      await gotoCanvas(page, canvas, "environment");

      const bypassButton = page.locator("#env-progress-verify-bypass-button");
      if (category === "generic") {
        await expect(page.locator("#env-progress-panel")).toHaveClass(
          /env-progress--failed/
        );
        await expect(page.locator("#env-progress-activity")).toContainText(
          unavailableLog
        );
        await expect(page.locator("#env-progress-activity")).toContainText(
          `https://github.com/${REPOSITORY}/actions/runs/555`
        );
        await expect(bypassButton).toBeHidden();
        await expect(page.locator("#env-progress-panel")).not.toHaveClass(
          /env-progress--active/
        );
        const elapsed = page.locator("#env-progress-elapsed");
        const settledElapsed = (await elapsed.textContent()) ?? "";
        await page.clock.fastForward(60000);
        await expect(elapsed).toHaveText(settledElapsed);
        await expectNoWcagViolations(page);
        return;
      }
      await expect(bypassButton).toBeVisible();
      await expect(bypassButton).toHaveText("Create environment anyway");

      await bypassButton.click();

      await expect(page.locator("#env-success-banner")).toBeVisible();
      await expect(page.locator("#env-success-banner-text")).toContainText(
        "fixture-environment"
      );
      // The security contract: the built button's POST carries the nonce the real
      // server injected into the page, not an empty string.
      expect(bypassNonce).toBeTruthy();
      expect(bypassBody).toMatchObject({
        repo: REPOSITORY,
        environment: "fixture-environment",
        operationId: "op-bypass-e2e",
        runId: "555"
      });
    });
  }

  test("does not re-announce an unchanged deploy while it keeps polling", async ({
    page,
    canvas
  }) => {
    // The chip sits in an aria-live region. Rewriting identical text on every
    // poll replaces the label's text node, which reads to assistive technology
    // as a fresh announcement — the same sentence, every few seconds, for the
    // minutes a deploy runs.
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await page.route("**/api/deploy-notification**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          attemptId: "attempt-9",
          runId: "101",
          status: "in_progress",
          application: "todolist",
          environment: "dev",
          error: "",
          runUrl: "https://github.com/octo/todolist/actions/runs/101",
          repairing: false,
          finishedAt: 0
        })
      });
    });

    await gotoCanvas(page, canvas, "graph");
    const chip = page.locator("#rad-deploychip");
    await expect(chip).toBeVisible();
    await expect(chip).toHaveText("Deploying todolist…");

    const mutations = await page
      .locator("#rad-deploychip-label")
      .evaluate((element) => {
        const scope = globalThis as unknown as Record<string, unknown>;
        scope.__radiusChipMutations = 0;
        const Observer = Reflect.get(globalThis, "MutationObserver") as new (
          callback: () => void
        ) => { observe: (target: unknown, options: unknown) => void };
        new Observer(() => {
          scope.__radiusChipMutations =
            (scope.__radiusChipMutations as number) + 1;
        }).observe(element, {
          childList: true,
          characterData: true,
          subtree: true
        });
        return 0;
      });
    expect(mutations).toBe(0);

    await page.clock.fastForward(6000);
    await page.clock.fastForward(6000);
    await page.clock.fastForward(6000);

    const observed = await page.evaluate(() =>
      Number(Reflect.get(globalThis, "__radiusChipMutations"))
    );
    expect(observed).toBe(0);
    await expect(chip).toHaveText("Deploying todolist…");
  });

  test("fits three ambient chips in a narrow panel without clipping the nav", async ({
    page,
    canvas
  }) => {
    // The chips are independent, so an environment setup, a graph build and a
    // deploy can all be in flight at once. Each label is long enough here to
    // force the row past its width if the chips cannot shrink.
    await page.route("**/api/operations**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          operation: {
            operationId: "op-1",
            state: "running",
            environment: "production-eastus",
            summary: "Creating the production-eastus environment"
          }
        })
      });
    });
    await page.route("**/api/progress**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          active: true,
          view: "graph",
          elapsedMs: 42000,
          events: [{ stage: "building_graph", detail: "Building the graph" }]
        })
      });
    });
    await page.route("**/api/deploy-notification**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          attemptId: "attempt-1",
          runId: "101",
          status: "in_progress",
          application: "contoso-storefront-api",
          environment: "production-eastus",
          error: "",
          runUrl: "",
          repairing: false,
          finishedAt: 0
        })
      });
    });

    await page.setViewportSize({ width: 420, height: 900 });
    await gotoCanvas(page, canvas, "deploying");

    const nav = page.locator("#radius-topnav");
    await expect(page.locator("#rad-opchip")).toBeVisible();
    await expect(page.locator("#rad-graphchip")).toBeVisible();
    await expect(page.locator("#rad-deploychip")).toBeVisible();

    // The row must absorb the pressure by collapsing the nav to icons and
    // ellipsizing chip labels, not by running past the nav and putting whole
    // chips out of reach.
    const overflow = await nav.evaluate(
      (element) =>
        Number(Reflect.get(element, "scrollWidth")) -
        Number(Reflect.get(element, "clientWidth"))
    );
    expect(overflow).toBeLessThanOrEqual(1);
    const documentOverflow = await page
      .locator("html")
      .evaluate(
        (element) =>
          Number(Reflect.get(element, "scrollWidth")) -
          Number(Reflect.get(element, "clientWidth"))
      );
    expect(documentOverflow).toBeLessThanOrEqual(1);

    // Collapsing to icons must not cost the tabs their accessible names. A
    // page-wide axe pass is not used here: the Deployments page carries
    // pre-existing violations (#deploy-now-btn contrast, .rad-table-wrap
    // focusability) that this nav change neither causes nor fixes.
    await expect(page.locator(".rad-topnav__label").first()).toBeHidden();
    for (const name of ["Applications", "Environments", "Deployments"]) {
      await expect(page.getByRole("link", { name })).toBeVisible();
    }
  });

  test("reveals the environment form by keyboard and returns focus to the reveal control", async ({
    page,
    canvas
  }) => {
    await gotoCanvas(page, canvas, "environment");
    const newEnvironment = page.locator("#new-env-btn");
    // Walks both wizard steps by keyboard, asserting focus placement at each
    // hand-off: reveal control → profile combo → listbox option → combo →
    // Continue → environment name.
    await openEnvironmentWizard(page);
    await expect(page.getByLabel("Environment name")).toBeFocused();
    await expectNoWcagViolations(page);

    const back = page.locator("#cancel-env-btn");
    await back.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#env-form")).toBeHidden();
    await expect(newEnvironment).toBeFocused();
  });

  test("drives heartbeat to recovery threshold and reloads only after recovery", async ({
    page,
    canvas
  }) => {
    let pingStatus = 200;
    let navigations = 0;
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) navigations += 1;
    });
    const heartbeatUrl = `${canvas.baseUrl}/api/ping`;
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    // Counting pings at the Playwright route handler is what made this test
    // flaky (#541): route.fulfill() resolves once Chromium has been handed the
    // response, not once the page has finished handling it, so the next focus
    // could still hit the in-flight guard (heartbeat.ts:61) and be dropped.
    // These browser-side counters bracket the real promise chain instead.
    await page.addInitScript((url: string) => {
      const originalFetch = globalThis.fetch;
      let startedPings = 0;
      let observedPings = 0;
      let completedPings = 0;
      const publish = (name: string, read: () => number): void => {
        Object.defineProperty(globalThis, name, { get: read });
      };
      publish("__radiusStartedHeartbeatPings", () => startedPings);
      publish("__radiusObservedHeartbeatPings", () => observedPings);
      publish("__radiusCompletedHeartbeatPings", () => completedPings);
      globalThis.fetch = async (...args): Promise<Response> => {
        const input = args[0];
        // A Request input stringifies to "[object Request]", which resolves
        // against the base instead of throwing, so the wrapper would silently
        // stop matching and every counter would flatline. Read the URL off
        // each input shape explicitly.
        const rawUrl =
          typeof input === "string" ? input
          : input instanceof URL ? input.href
          : input.url;
        if (new URL(rawUrl, url).href !== url) return originalFetch(...args);

        startedPings += 1;
        const response = await originalFetch(...args);
        const ok = response.ok;
        let observed = false;
        Object.defineProperty(response, "ok", {
          configurable: true,
          get() {
            if (!observed) {
              observed = true;
              observedPings += 1;
              // `ok` is read first by isHttpResponse (context.ts:142) and again
              // by heartbeat.ts:82. Everything left in the chain after those
              // reads -- the .then, the .catch, and the .finally that clears
              // the in-flight guard (heartbeat.ts:107-111) -- is a microtask,
              // so a macrotask queued here cannot run before the guard is
              // clear. If either reader stops touching `ok`, this counter stays
              // at 0 and the polls below time out instead of passing by luck.
              setTimeout(() => {
                completedPings += 1;
              }, 0);
            }
            return ok;
          }
        });
        return response;
      };
    }, heartbeatUrl);
    await page.route(heartbeatUrl, async (route) => {
      await route.fulfill({
        status: pingStatus,
        contentType: "application/json",
        body: "{}"
      });
    });
    await gotoCanvas(page, canvas, "planned");
    // The initial plan reloads this document. Wait for the rendered graph
    // before scanning it or asking Chromium to navigate again.
    await expect(page.locator(".rad-node__title")).toHaveText(["web", "db"]);
    await expectNoWcagViolations(page);
    // Load-bearing, not a duplicated line: the first load and the axe scan run
    // on a live clock and consume an unpredictable share of the 5s heartbeat
    // interval, so a ping can still be outstanding here. Reloading restarts the
    // interval from a known point before the clock is frozen.
    await gotoCanvas(page, canvas, "planned");
    const currentTime = await page.evaluate<number>("Date.now()");
    // pauseAt rejects a non-future time ("Cannot fast-forward to the past")
    // because real time advances between the read above and this call, so the
    // offset cannot be dropped. pauseAt also runs the timers it crosses, which
    // can start an interval ping; settleHeartbeat below drains it before any
    // baseline is read.
    await page.clock.pauseAt(currentTime + 1_000);

    const readCounter = async (name: string): Promise<number> =>
      page.evaluate<number>(`window.${name}`);
    // Quiescent means every started ping has also completed, i.e. heartbeat.ts
    // has cleared `inFlight`. Pumping the paused clock lets the completion
    // markers, which are macrotasks, run.
    const settleHeartbeat = async (): Promise<void> => {
      await expect
        .poll(async () => {
          await page.clock.runFor(0);
          const started = await readCounter("__radiusStartedHeartbeatPings");
          const completed = await readCounter(
            "__radiusCompletedHeartbeatPings"
          );
          return started - completed;
        })
        .toBe(0);
    };
    await settleHeartbeat();

    const overlay = page.locator("#radius-reconnect-overlay");
    const initialNavigations = navigations;
    const baselinePings = await readCounter("__radiusStartedHeartbeatPings");
    const focusForPing = async (): Promise<void> => {
      const beforeObserved = await readCounter(
        "__radiusObservedHeartbeatPings"
      );
      const beforeCompleted = await readCounter(
        "__radiusCompletedHeartbeatPings"
      );
      await page.evaluate("window.dispatchEvent(new Event('focus'))");
      await expect
        .poll(() => readCounter("__radiusObservedHeartbeatPings"))
        .toBe(beforeObserved + 1);
      await settleHeartbeat();
      expect(await readCounter("__radiusCompletedHeartbeatPings")).toBe(
        beforeCompleted + 1
      );
    };

    pingStatus = 503;
    await expect(overlay).toBeHidden();
    // Returning to the panel is when a stopped extension matters, so the first
    // failed focus ping already reports the outage.
    await focusForPing();
    await expect(overlay).toBeVisible();
    await expect(page.locator("#radius-reconnect-message")).toHaveText(
      "Reconnecting to Radius…"
    );
    expect(navigations - initialNavigations).toBe(0);
    // Absolute, not a delta: with the clock paused this focus ping is the only
    // one that may exist. A delta check absorbs a ping the test never asked
    // for, which is the class of failure #541 started as.
    expect(await readCounter("__radiusStartedHeartbeatPings")).toBe(
      baselinePings + 1
    );
    // An outage that outlasts the reconnect window tells the user how to
    // restart Radius instead of spinning without an explanation.
    const reconnectMessage = page.locator("#radius-reconnect-message");
    // Each step lets one interval ping start and fail before the next, so the
    // in-flight guard cannot swallow the ping that crosses the window.
    await expect
      .poll(async () => {
        const text = await reconnectMessage.textContent();
        if (text !== HEARTBEAT_DISCONNECTED_MESSAGE) {
          await page.clock.runFor(HEARTBEAT_INTERVAL_MS);
        }
        return text;
      })
      .toBe(HEARTBEAT_DISCONNECTED_MESSAGE);
    expect(navigations - initialNavigations).toBe(0);

    pingStatus = 200;
    // Dispatching from a timer keeps page.evaluate from racing the execution
    // context teardown that the recovery reload causes. The clock is paused, so
    // the runFor(0) on the next line is what actually fires that timer; the two
    // lines have to stay together.
    await page.evaluate(
      "setTimeout(() => window.dispatchEvent(new Event('focus')), 0)"
    );
    await page.clock.runFor(0);
    await page.waitForURL(`${canvas.baseUrl}/?page=planned`);
    await expect.poll(() => navigations - initialNavigations).toBe(1);
  });

  test("explains a panel without a repository and shows the page once a restored panel resolves it", async ({
    page,
    canvas
  }) => {
    const repositoryFields = {
      contextRepo: "",
      targetRepo: "",
      graphTargetRepo: "",
      plannedRepo: "",
      deployingRepo: ""
    };
    const restoredFields = {
      contextRepo: canvas.entry.state.contextRepo,
      targetRepo: canvas.entry.state.targetRepo,
      graphTargetRepo: canvas.entry.state.graphTargetRepo,
      plannedRepo: canvas.entry.state.plannedRepo,
      deployingRepo: canvas.entry.state.deployingRepo
    };
    Object.assign(canvas.entry.state, repositoryFields);
    const notice = page.locator("#radius-restoring-repository");

    await gotoCanvas(page, canvas, "environment");
    await expect(page.getByRole("alert")).toHaveText(
      "This Radius panel has no repository, so it can't show or change environments, credentials, deployments, or application graphs. Ask Copilot in this session to reopen the Radius panel for your repository."
    );
    await expect(page.locator("#env-subtabs")).toHaveCount(0);
    await expectNoWcagViolations(page);

    canvas.entry.state.contextRestoring = true;
    await gotoCanvas(page, canvas, "environment");
    await expect(notice).toHaveText("Restoring this panel's repository…");
    await expectNoWcagViolations(page);

    // The heartbeat reloads the notice on its next healthy ping once the
    // restore has finished. Focus starts that ping now instead of waiting for
    // the interval, and dispatching it from a timer keeps page.evaluate from
    // racing the reload.
    delete canvas.entry.state.contextRestoring;
    Object.assign(canvas.entry.state, restoredFields);
    await page.evaluate(
      "setTimeout(() => window.dispatchEvent(new Event('focus')), 0)"
    );
    await expect(page.locator("#env-subtabs")).toBeVisible();
    await expect(notice).toHaveCount(0);
  });
});
