import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  azureDiscoveryCommands,
  baseCanvasState,
  defaultFakeCliScenario,
  expect,
  PROFILE_NAME,
  PROFILE_SUBSCRIPTION_ID,
  REPOSITORY,
  test,
  WORKTREE_BRANCH,
  type CanvasHarness
} from "../e2e/support/canvas-harness.js";
import type { Page } from "@playwright/test";
import { COMMAND_RUN_LABEL } from "../../src/browser/command-action.js";
import {
  ARTIFACT_PAGE_SIZE,
  DEPLOY_MONITOR_TIMED_OUT_MESSAGE,
  settleDeployStatuses
} from "../../src/deploy-artifacts.js";
import { DELETE_DIALOG_RESOURCE_LIMIT } from "../../src/browser/delete-dialog.js";
import type { CanvasGraphResource, CanvasState } from "../../src/shared.js";

type Theme = "dark" | "light";

type GraphRequestBody = { branch: string; repo: string; refresh?: boolean };

type GraphRequests = {
  loadGraph: GraphRequestBody[];
  planGraph: GraphRequestBody[];
};

const DEPLOY_OUTCOMES: {
  name: string;
  conclusion: "cancelled" | "timed_out" | "monitor_timed_out" | "failure";
  expectedMessage: string;
  radiusError?: string;
  producerMessage?: string;
}[] = [
  {
    name: "cancelled",
    conclusion: "cancelled",
    expectedMessage: "Deployment cancelled"
  },
  {
    name: "timed-out",
    conclusion: "timed_out",
    expectedMessage: "Deployment timed out"
  },
  {
    name: "monitoring-timed-out",
    conclusion: "monitor_timed_out",
    expectedMessage: DEPLOY_MONITOR_TIMED_OUT_MESSAGE
  },
  {
    name: "radius-error",
    conclusion: "failure",
    radiusError:
      "Radius deployment failed: recipe could not provision container web (quota exceeded).",
    expectedMessage:
      "Radius deployment failed: recipe could not provision container web (quota exceeded)."
  },
  {
    name: "bounded-radius-error",
    conclusion: "failure",
    radiusError: "Quota exceeded for the deployment.\n".repeat(120),
    expectedMessage:
      "Quota exceeded for the deployment.\n".repeat(120).slice(0, 497) + "..."
  },
  {
    name: "producer-error",
    conclusion: "cancelled",
    producerMessage:
      "Container image fixture.invalid/web:demo could not be pulled: manifest not found.",
    expectedMessage:
      "Container image fixture.invalid/web:demo could not be pulled: manifest not found."
  }
];

function isGraphRequestBody(value: unknown): value is GraphRequestBody {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.branch === "string" && typeof candidate.repo === "string"
  );
}

const require = createRequire(import.meta.url);
const VISUAL_FONT_PATH =
  require.resolve("@fontsource-variable/inter/files/inter-latin-wght-normal.woff2");
const VISUAL_FONT = fs.readFile(VISUAL_FONT_PATH, "base64");
// Pinned copies of the built-in Radius icons from resource-types-contrib
// commit 18142182e52e19a46b0ed172037357e8e142dcd2 keep this suite hermetic.
const [CONTAINERS_ICON, POSTGRESQL_DATABASES_ICON, REDIS_CACHES_ICON] =
  await Promise.all([
    fs.readFile(
      new URL(
        "../fixtures/resource-type-icons/containers.svg",
        import.meta.url
      ),
      "utf8"
    ),
    fs.readFile(
      new URL(
        "../fixtures/resource-type-icons/postgreSqlDatabases.svg",
        import.meta.url
      ),
      "utf8"
    ),
    fs.readFile(
      new URL(
        "../fixtures/resource-type-icons/redisCaches.svg",
        import.meta.url
      ),
      "utf8"
    )
  ]);
const AZURE_CLUSTER = {
  id: "fixture-aks",
  name: "fixture-aks",
  resourceGroup: "fixture-resource-group"
};

const GRAPH_RESOURCES: CanvasGraphResource[] = [
  {
    id: "app/web",
    name: "web",
    type: "Radius.Compute/containers",
    icon: CONTAINERS_ICON,
    codeReference: "src/web/app.ts#L12",
    connections: [{ id: "app/cache", direction: "outbound" }],
    outputResources: [
      {
        id: "azure/cluster",
        name: "demo-cluster",
        type: "Microsoft.ContainerService/managedClusters",
        portalUrl: "https://portal.azure.com/fixture"
      }
    ]
  },
  {
    id: "app/cache",
    name: "cache",
    type: "Radius.Data/redisCaches",
    icon: REDIS_CACHES_ICON,
    connections: []
  },
  {
    id: "azure/database",
    name: "orders-db",
    type: "Radius.Data/postgreSqlDatabases",
    icon: POSTGRESQL_DATABASES_ICON,
    connections: []
  }
];

const DIFF_RESOURCES: CanvasGraphResource[] = [
  {
    ...GRAPH_RESOURCES[0],
    connections: [{ id: "app/new-cache", direction: "Outbound" }],
    diffStatus: "modified"
  },
  { ...GRAPH_RESOURCES[1], id: "app/new-cache", diffStatus: "added" },
  { ...GRAPH_RESOURCES[2], diffStatus: "unchanged" },
  {
    id: "app/old-worker",
    name: "old-worker",
    type: "Radius.Compute/containers",
    icon: CONTAINERS_ICON,
    connections: [
      { id: "app/web", direction: "Outbound", diffStatus: "removed" }
    ],
    diffStatus: "removed"
  }
];

const THEMES: Record<Theme, Record<string, string>> = {
  light: {
    "--background-color-default": "#ffffff",
    "--border-color-default": "#d0d7de",
    "--border-color-muted": "#afb8c1",
    "--color-scheme": "light",
    "--font-sans": '"Phase 7 Inter", sans-serif',
    "--text-color-accent": "#0969da",
    "--text-color-accent-emphasis": "#0550ae",
    "--text-color-danger": "#cf222e",
    "--text-color-default": "#1f2328",
    "--text-color-muted": "#656d76",
    "--text-color-success": "#1a7f37",
    "--text-color-warning": "#9a6700"
  },
  dark: {
    "--background-color-default": "#0d1117",
    "--border-color-default": "#30363d",
    "--border-color-muted": "#484f58",
    "--color-scheme": "dark",
    "--font-sans": '"Phase 7 Inter", sans-serif',
    "--text-color-accent": "#58a6ff",
    "--text-color-accent-emphasis": "#79c0ff",
    "--text-color-danger": "#ff7b72",
    "--text-color-default": "#e6edf3",
    "--text-color-muted": "#8b949e",
    "--text-color-success": "#3fb950",
    "--text-color-warning": "#d29922"
  }
};

async function seed(
  canvas: CanvasHarness,
  state: CanvasState = {}
): Promise<void> {
  await Promise.all([
    fs.mkdir(path.join(canvas.workspacePath, ".radius"), { recursive: true }),
    fs.mkdir(path.join(canvas.workspacePath, "src", "web"), {
      recursive: true
    })
  ]);
  await fs.writeFile(
    path.join(canvas.workspacePath, ".radius", "app.bicep"),
    "extension radius\n",
    "utf8"
  );
  await fs.writeFile(
    path.join(canvas.workspacePath, "src", "web", "app.ts"),
    "export const fixture = true;\n",
    "utf8"
  );
  const fakeCli = defaultFakeCliScenario();
  fakeCli.commands.push(
    ...azureDiscoveryCommands({
      subscriptionId: PROFILE_SUBSCRIPTION_ID,
      clusters: [AZURE_CLUSTER],
      selected: AZURE_CLUSTER,
      namespaces: ["default", "radius-system"]
    })
  );
  await canvas.setScenario(fakeCli);
  await canvas.seedState({
    ...baseCanvasState(canvas.workspacePath),
    ...state
  });
}

async function gotoVisual(
  page: Page,
  canvas: CanvasHarness,
  canvasPage: string,
  theme: Theme
): Promise<void> {
  const visualFont = await VISUAL_FONT;
  await page.goto(`${canvas.baseUrl}/?page=${canvasPage}`);
  await page.waitForLoadState("domcontentloaded");
  const themeVariables = Object.entries(THEMES[theme])
    .map(([name, value]) => `${name}: ${value};`)
    .join("\n");
  await page.addStyleTag({
    content: `
      @font-face {
        font-family: "Phase 7 Inter";
        font-style: normal;
        font-weight: 100 900;
        src: url("data:font/woff2;base64,${visualFont}") format("woff2");
      }
      :root {
        ${themeVariables}
      }
      *, *::before, *::after {
        animation-delay: 0s !important;
        animation-duration: 0s !important;
        caret-color: transparent !important;
        transition: none !important;
      }
      html { scroll-behavior: auto !important; }
      body { font-family: "Phase 7 Inter", sans-serif !important; }
    `
  });
  await page.waitForFunction("document.readyState === 'complete'");
  await page.evaluate(`(async () => {
    await Promise.all(
      ["300", "400", "500", "600", "700"].map((weight) =>
        document.fonts.load(weight + ' 16px "Phase 7 Inter"')
      )
    );
    await document.fonts.ready;
  })()`);
  const fontApplied = await page.evaluate(
    `document.fonts.check('400 16px "Phase 7 Inter"')`
  );
  expect(
    fontApplied,
    "the bundled visual font must be loaded before capturing a baseline"
  ).toBe(true);
}

async function screenshot(page: Page, name: string): Promise<void> {
  await expect(page).toHaveScreenshot(name, {
    fullPage: true
  });
}

async function expectBuiltInResourceTypeIcons(
  page: Page,
  count: number
): Promise<void> {
  await expect(page.locator(".rad-node__icon--themed")).toHaveCount(count);
}

async function openEnvironmentCreateForm(page: Page): Promise<void> {
  await page.getByRole("button", { name: "New Environment" }).click();
  await page.locator("#env-profile-button").click();
  await page
    .locator("#env-profile-menu")
    .getByRole("option", { name: new RegExp(PROFILE_NAME) })
    .click();
  await page.locator("#env-step1-next").click();
  await expect(page.locator("#env-step-details")).toBeVisible();
  const recheck = page.locator("#env-gh-recheck");
  await expect(page.locator("#env-gh-account-button")).toHaveAccessibleName(
    "@repo-user"
  );
  await expect(page.locator("#env-gh-identity-note")).toHaveText(
    "Ready to configure deployments"
  );
  await expect(page.locator("#env-gh-technical-details")).toContainText(
    "credential source: keyring"
  );
  await expect(recheck).toHaveText("Re-check");
  await expect(recheck).toBeEnabled();
  await expect(page.locator("#deploy-btn")).toBeEnabled();
}

async function routeDeployments(
  page: Page,
  canvas: CanvasHarness,
  status?: "failed" | "success",
  deleteLogin?: string
): Promise<void> {
  await page.route(
    `${canvas.baseUrl}/api/list-deployments?*`,
    async (route) => {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          ...(deleteLogin ? { deleteLogin } : {}),
          deployments:
            status ?
              [
                {
                  app: "radius-app",
                  identity: {
                    state: "known",
                    application: "radius-app"
                  },
                  environment: "fixture-environment",
                  status,
                  ...(deleteLogin ?
                    { deploymentId: "7", provider: "azure", runAttempt: 1 }
                  : {}),
                  runUrl: `https://github.com/${REPOSITORY}/actions/runs/1`
                }
              ]
            : []
        })
      });
    }
  );
}

// The deployed page's delete dialog names what was last reported as deployed,
// which is a different collection from the modeled graph. One resource over the
// display limit is enough to pin both the bounded list and its remainder line.
const INVENTORY_RESOURCES = Array.from({ length: 10 }, (_, index) => ({
  name: `reported-resource-${index + 1}`,
  type:
    index % 2 === 0 ? "Radius.Compute/containers" : "Radius.Data/redisCaches"
}));

async function routeDeletionInventory(
  page: Page,
  canvas: CanvasHarness
): Promise<void> {
  await page.route(
    `${canvas.baseUrl}/api/list-applications?*`,
    async (route) => {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ applications: [{ name: "radius-app" }] })
      });
    }
  );
  await page.route(
    `${canvas.baseUrl}/api/list-environments?*`,
    async (route) => {
      await route.fulfill({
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
    }
  );
  await routeDeployments(page, canvas, "success", "fixture");
  await page.route(`${canvas.baseUrl}/api/deployed-graph?*`, async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        resources: [{ id: "app/modeled", name: "never-deployed" }],
        mode: "terminal",
        deletionInventory: {
          application: "radius-app",
          environment: "fixture-environment",
          resources: INVENTORY_RESOURCES
        }
      })
    });
  });
}

async function routeGraphControls(
  page: Page,
  canvas: CanvasHarness
): Promise<GraphRequests> {
  const loadGraph: GraphRequestBody[] = [];
  const planGraph: GraphRequestBody[] = [];
  await page.route(`${canvas.baseUrl}/api/load-graph`, async (route) => {
    const body: unknown = route.request().postDataJSON();
    if (isGraphRequestBody(body)) loadGraph.push(body);
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ resources: GRAPH_RESOURCES })
    });
  });
  await page.route(`${canvas.baseUrl}/api/plan-graph`, async (route) => {
    const body: unknown = route.request().postDataJSON();
    if (isGraphRequestBody(body)) planGraph.push(body);
    // The planned page reconciles freshness on mount by re-posting with
    // `refresh`. The server answers that with `refreshed` when the cached graph
    // is still current, so the fixture has to as well: replying with an error
    // would drive the page down the failure path on every load.
    const refresh = isGraphRequestBody(body) && body.refresh === true;
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(
        refresh ? { refreshed: true } : { error: "Fixture request completed." }
      )
    });
  });
  await page.route(`${canvas.baseUrl}/api/diff-branches`, async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ refreshed: true })
    });
  });
  await page.route(
    `${canvas.baseUrl}/api/progress?view=diff`,
    async (route) => {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ events: [] })
      });
    }
  );
  await page.route(
    `${canvas.baseUrl}/api/list-applications?*`,
    async (route) => {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ applications: [{ name: "radius-app" }] })
      });
    }
  );
  await page.route(`${canvas.baseUrl}/api/discover-branches`, async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        branches: [
          { name: "main", sha: "1111111" },
          { name: WORKTREE_BRANCH, sha: "2222222" }
        ],
        workspaceBranch: WORKTREE_BRANCH
      })
    });
  });
  await page.route(
    `${canvas.baseUrl}/api/list-environments?*`,
    async (route) => {
      await route.fulfill({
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
    }
  );
  // The Planned pane reads deployment states before it opens its deploy
  // action, so leaving this route to the real server would make the captured
  // button state depend on the host the run happens to use.
  await routeDeployments(page, canvas);
  return { loadGraph, planGraph };
}

async function expectWorktreeBranchRequests(
  requests: GraphRequestBody[]
): Promise<void> {
  await expect
    .poll(
      () =>
        requests.length > 0 &&
        requests.every(
          (request) =>
            request.branch === WORKTREE_BRANCH && request.repo === REPOSITORY
        )
    )
    .toBe(true);
}

test.describe("Radius Canvas visual baselines", () => {
  test("VI-01 modeled graph details closed in light", async ({
    page,
    canvas
  }) => {
    await seed(canvas, {
      graphResources: GRAPH_RESOURCES,
      graphLoaded: true,
      graphFromWorkspace: true
    });
    const requests = await routeGraphControls(page, canvas);
    await gotoVisual(page, canvas, "graph", "light");
    await expect(page.locator(".rad-node")).toHaveCount(4);
    await expect(page.locator("#graph-app")).toHaveValue("radius-app");
    await expect(page.locator("#graph-branch")).toHaveValue(WORKTREE_BRANCH);
    await expectWorktreeBranchRequests(requests.loadGraph);
    await expect(page.locator("[data-radius-details]")).toBeHidden();
    await expectBuiltInResourceTypeIcons(page, 3);
    await screenshot(page, "vi-01-modeled-graph-light.png");
  });

  test("VI-01 modeled graph details closed in dark", async ({
    page,
    canvas
  }) => {
    await seed(canvas, {
      graphResources: GRAPH_RESOURCES,
      graphLoaded: true,
      graphFromWorkspace: true
    });
    const requests = await routeGraphControls(page, canvas);
    await gotoVisual(page, canvas, "graph", "dark");
    await expect(page.locator(".rad-node")).toHaveCount(4);
    await expect(page.locator("#graph-app")).toHaveValue("radius-app");
    await expect(page.locator("#graph-branch")).toHaveValue(WORKTREE_BRANCH);
    await expectWorktreeBranchRequests(requests.loadGraph);
    await expect(page.locator("[data-radius-details]")).toBeHidden();
    await expectBuiltInResourceTypeIcons(page, 3);
    await screenshot(page, "vi-01-modeled-graph-dark.png");
  });

  for (const theme of ["light", "dark"] as const) {
    test(`VI-02 modeled graph details in ${theme}`, async ({
      page,
      canvas
    }) => {
      await seed(canvas, {
        graphResources: GRAPH_RESOURCES,
        graphLoaded: true,
        graphFromWorkspace: true
      });
      const requests = await routeGraphControls(page, canvas);
      await gotoVisual(page, canvas, "graph", theme);
      await expect(page.locator("#graph-app")).toHaveValue("radius-app");
      await expect(page.locator("#graph-branch")).toHaveValue(WORKTREE_BRANCH);
      await expectWorktreeBranchRequests(requests.loadGraph);
      await expectBuiltInResourceTypeIcons(page, 3);
      await page
        .locator(".rad-node")
        .filter({ hasText: "web" })
        .getByRole("button", { name: "Show details" })
        .click();
      await expect(page.locator("[data-radius-details]")).toBeVisible();
      await screenshot(page, `vi-02-modeled-graph-details-${theme}.png`);
    });
  }

  for (const theme of ["light", "dark"] as const) {
    test(`VI-03 planned graph unresolved recipe pack in ${theme}`, async ({
      page,
      canvas
    }) => {
      await seed(canvas, {
        plannedResources: [
          {
            ...GRAPH_RESOURCES[0],
            deployStatus: "success"
          },
          {
            ...GRAPH_RESOURCES[1],
            deployStatus: "failed",
            deployMessage:
              "No recipe pack registered in this environment resolves Radius.Data/redisCaches."
          }
        ],
        plannedProvider: "azure",
        plannedEnvironment: "fixture-environment",
        plannedFromWorkspace: true
      });
      const requests = await routeGraphControls(page, canvas);
      await gotoVisual(page, canvas, "planned", theme);
      await expect(page.locator(".rad-node")).toHaveCount(2);
      await expect(page.locator("#planned-app")).toHaveValue("radius-app");
      await expect(page.locator("#planned-branch")).toHaveValue(
        WORKTREE_BRANCH
      );
      await expect(page.locator("#plan-btn")).toBeEnabled();
      await page.locator("#planned-branch").dispatchEvent("change");
      await expect(page.locator("#plan-btn")).toBeDisabled();
      await expectWorktreeBranchRequests(requests.planGraph);
      await gotoVisual(page, canvas, "planned", theme);
      await expect(page.locator(".rad-node")).toHaveCount(2);
      await expectBuiltInResourceTypeIcons(page, 2);
      await page
        .locator(".rad-node")
        .filter({ hasText: "cache" })
        .getByRole("button", { name: "Show details" })
        .click();
      await expect(page.locator("[data-radius-details]")).toContainText(
        "No recipe pack registered in this environment resolves Radius.Data/redisCaches."
      );
      await screenshot(page, `vi-03-planned-unresolved-${theme}.png`);
    });

    test(`VI-04 graph diff with all statuses in ${theme}`, async ({
      page,
      canvas
    }) => {
      await seed(canvas, {
        diffResources: DIFF_RESOURCES,
        diffBase: "main",
        diffHead: WORKTREE_BRANCH,
        diffTargetRepo: REPOSITORY,
        branches: ["main", WORKTREE_BRANCH],
        branchShas: { main: "1111111", [WORKTREE_BRANCH]: "2222222" }
      });
      await routeGraphControls(page, canvas);
      await gotoVisual(page, canvas, "graph-diff", theme);
      await expect(page.locator(".rad-node")).toHaveCount(5);
      await expect(page.locator(".react-flow__edge")).toHaveCount(3);
      await expect(page.locator("#base-branch")).toHaveValue("main");
      await expect(page.locator("#head-branch")).toHaveValue(WORKTREE_BRANCH);
      await expect(page.locator("#diff-status")).toHaveText(
        "The graph comparison is current."
      );
      await expect(page.locator(".rad-node")).toHaveCount(5);
      await expect(page.getByText("+1 added")).toBeVisible();
      await expectBuiltInResourceTypeIcons(page, 4);
      await screenshot(page, `vi-04-graph-diff-all-statuses-${theme}.png`);
    });
  }

  for (const theme of ["light", "dark"] as const) {
    test(`VI-05 credential profile list in ${theme}`, async ({
      page,
      canvas
    }) => {
      await seed(canvas, { activeSubtab: "credentials" });
      await gotoVisual(page, canvas, "credentials", theme);
      await expect(page.getByText(PROFILE_NAME)).toBeVisible();
      await screenshot(page, `vi-05-credential-profile-list-${theme}.png`);
    });

    test(`VI-05 credential profile form in ${theme}`, async ({
      page,
      canvas
    }) => {
      await seed(canvas, { activeSubtab: "credentials" });
      await gotoVisual(page, canvas, "credentials", theme);
      await page
        .getByRole("button", { name: "New Credential Profile" })
        .click();
      await expect(page.locator("#cred-form")).toBeVisible();
      await expect(page.locator("#cred-ghcr-status")).toContainText(
        "using the stored GitHub CLI credential"
      );
      await screenshot(page, `vi-05-credential-profile-form-${theme}.png`);
    });
  }

  for (const theme of ["light", "dark"] as const) {
    test(`VI-06 environment list in ${theme}`, async ({ page, canvas }) => {
      await seed(canvas, { activeSubtab: "environments" });
      await gotoVisual(page, canvas, "environment", theme);
      await expect(page.getByText("fixture-environment")).toBeVisible();
      await screenshot(page, `vi-06-environment-list-${theme}.png`);
    });

    test(`VI-06 environment create form in ${theme}`, async ({
      page,
      canvas
    }) => {
      test.setTimeout(45_000);
      await seed(canvas, { activeSubtab: "environments" });
      await gotoVisual(page, canvas, "environment", theme);
      await openEnvironmentCreateForm(page);
      await expect(page.locator("#azure-discover-status")).toHaveText(
        "Found 1 cluster(s), 1 resource group(s)",
        { timeout: 15_000 }
      );
      await page
        .locator("#azure-rg-select")
        .selectOption(AZURE_CLUSTER.resourceGroup);
      await page
        .locator("#azure-cluster-select")
        .selectOption(AZURE_CLUSTER.id);
      await expect(page.locator("#azure-rg-select")).toHaveValue(
        AZURE_CLUSTER.resourceGroup
      );
      await expect(page.locator("#azure-cluster-select")).toHaveValue(
        AZURE_CLUSTER.id
      );
      await expect(page.locator("#azure-namespace-select")).toHaveValue(
        "default"
      );
      await screenshot(page, `vi-06-environment-create-${theme}.png`);
      const deploy = page.locator("#deploy-btn");
      await deploy.scrollIntoViewIfNeeded();
      await expect(page.locator("#env-identity-section")).toBeVisible();
      await expect(page.locator("#env-infra-section")).toBeVisible();
      await expect(deploy).toBeInViewport();
      await screenshot(page, `vi-06-environment-create-lower-${theme}.png`);
    });
  }

  for (const theme of ["light", "dark"] as const) {
    for (const status of ["success", "failed"] as const) {
      test(`VI-07 deploy ${status} in ${theme}`, async ({ page, canvas }) => {
        await seed(canvas);
        await routeDeployments(page, canvas, status);
        await gotoVisual(page, canvas, "deploying", theme);
        await expect(
          page
            .locator("#deploy-table-body")
            .getByText(status === "success" ? "Success" : "Failed", {
              exact: true
            })
        ).toBeVisible();
        await expect(page.locator("#deploy-env-select")).toHaveValue(
          "fixture-environment"
        );
        await expect(page.locator("#deploy-now-btn")).toHaveText("Deploy");
        await expect(page.locator("#deploy-now-btn")).toBeEnabled();
        await screenshot(page, `vi-07-deploy-${status}-${theme}.png`);
      });
    }
    for (const outcome of DEPLOY_OUTCOMES) {
      test(`VI-07 deployed graph ${outcome.name} in ${theme}`, async ({
        page,
        canvas
      }) => {
        const topology: CanvasGraphResource[] = [
          {
            id: "app/web",
            name: "web",
            type: "Radius.Compute/containers",
            icon: CONTAINERS_ICON,
            codeReference: "src/web/app.ts#L12"
          },
          {
            id: "app/db",
            name: "db",
            type: "Radius.Data/postgreSqlDatabases",
            icon: POSTGRESQL_DATABASES_ICON,
            codeReference: "src/web/app.ts#L12"
          }
        ];
        const resources: CanvasGraphResource[] = [
          {
            ...topology[0],
            deployStatus: outcome.producerMessage ? "failed" : "in_progress",
            deployMessage: outcome.producerMessage ?? "creating"
          },
          { ...topology[1], deployStatus: "success", deployMessage: "creating" }
        ];
        settleDeployStatuses(
          resources,
          outcome.conclusion,
          outcome.radiusError
        );
        await seed(canvas, {
          graphResources: topology,
          deployingResources: resources,
          deployStatus: "failed",
          deployErrorKind:
            outcome.conclusion === "monitor_timed_out" ?
              "run-unconfirmed"
            : undefined,
          deployRunId: 7,
          deployEnvName: "fixture-environment",
          deployAppName: "radius-app"
        });
        const scenario = defaultFakeCliScenario();
        scenario.commands.push({
          tool: "gh",
          args: [
            "api",
            `/repos/${REPOSITORY}/actions/artifacts?per_page=${ARTIFACT_PAGE_SIZE}&page=1`
          ],
          stdout: JSON.stringify({ artifacts: [] })
        });
        await canvas.setScenario(scenario);
        // Stub selector listings, but let the real graph route project the
        // retained terminal messages that these baselines protect.
        await routeGraphControls(page, canvas);
        await routeDeployments(page, canvas, "failed");
        await gotoVisual(page, canvas, "deployed", theme);
        await expect(page.locator(".rad-node")).toHaveCount(2);
        await expectBuiltInResourceTypeIcons(page, 2);
        await expect(page.getByAltText("Failed", { exact: true })).toHaveCount(
          1
        );
        const successfulNode = page
          .locator(".rad-node")
          .filter({ hasText: "db" });
        await expect(
          successfulNode.getByAltText("Deployed", { exact: true })
        ).toBeVisible();
        await expect(
          page.getByAltText("In progress", { exact: true })
        ).toHaveCount(0);
        await page
          .locator(".rad-node")
          .filter({ hasText: "web" })
          .getByRole("button", { name: "Show details" })
          .click();
        await expect(
          page
            .locator("[data-radius-details]")
            .getByText(outcome.expectedMessage, { exact: true })
        ).toBeVisible();
        await expect(page.locator("[data-radius-details]")).not.toContainText(
          "creating"
        );
        await expect(
          successfulNode.getByAltText("Deployed", { exact: true })
        ).toBeInViewport();
        await screenshot(
          page,
          `vi-07-deployed-graph-${outcome.name}-${theme}.png`
        );
      });
    }
  }

  for (const theme of ["light", "dark"] as const) {
    test(`VI-08 run-command callout in ${theme}`, async ({ page, canvas }) => {
      test.setTimeout(45_000);
      await seed(canvas, { activeSubtab: "credentials" });
      // Drop write:packages from the keyring account. That is what turns the
      // GitHub Packages row from a verified note into a run-command callout,
      // which is the only state that renders the callout's styling.
      await canvas.setGitHubKeyringScopes(["repo"]);
      await gotoVisual(page, canvas, "credentials", theme);
      await page
        .getByRole("button", { name: "New Credential Profile" })
        .click();
      await expect(page.locator("#cred-form")).toBeVisible();

      const row = page.locator("#cred-ghcr-command-row");
      await expect(row).toBeVisible({ timeout: 15_000 });
      await row.scrollIntoViewIfNeeded();

      // Pin the callout itself: the command text, Copy, and Run with Copilot.
      await expect(row).toContainText("gh auth refresh");
      await expect(
        row.getByRole("button", { name: COMMAND_RUN_LABEL })
      ).toBeVisible();
      await expect(row.getByRole("button", { name: "Copy" })).toBeVisible();
      await expect(page.locator("#cred-ghcr-retry")).toBeVisible();

      await screenshot(page, `vi-08-run-command-callout-${theme}.png`);
    });

    test(`VI-09 wizard github access callout in ${theme}`, async ({
      page,
      canvas
    }) => {
      test.setTimeout(45_000);
      await seed(canvas, { activeSubtab: "environments" });
      // The wizard reports its own readiness, so dropping the scopes here is
      // what turns its GitHub access warning from prose into a callout. No
      // other baseline covers this surface, which is how it shipped as plain
      // text after the rest of the run-command work landed.
      await canvas.setGitHubKeyringScopes(["repo"]);
      await gotoVisual(page, canvas, "environment", theme);
      await page.getByRole("button", { name: "New Environment" }).click();
      await page.locator("#env-profile-button").click();
      await page
        .locator("#env-profile-menu")
        .getByRole("option", { name: new RegExp(PROFILE_NAME) })
        .click();
      await page.locator("#env-step1-next").click();
      await expect(page.locator("#env-step-details")).toBeVisible();

      const repair = page.locator("#env-gh-repair");
      await expect(repair).toBeVisible({ timeout: 15_000 });
      await repair.scrollIntoViewIfNeeded();

      // The command must be an actionable callout rather than a paragraph
      // with the command buried in it.
      await expect(repair).toContainText("gh auth switch");
      await expect(repair).not.toContainText("In the terminal, run");
      await expect(
        repair.getByRole("button", { name: COMMAND_RUN_LABEL })
      ).toBeVisible();
      await expect(repair.getByRole("button", { name: "Copy" })).toBeVisible();

      await screenshot(page, `vi-09-wizard-github-callout-${theme}.png`);
    });

    test(`exact-run cleanup recovery and confirmation in ${theme}`, async ({
      page,
      canvas
    }) => {
      await seed(canvas);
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
                confirmation: `${REPOSITORY}/run-42@1/fixture-environment`,
                canMarkCleanupComplete: true
              }
            }
          })
        })
      );
      await page.route("**/api/list-deployments**", (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            deployments: [
              {
                app: "",
                environment: "fixture-environment",
                status: "failed",
                deploymentId: "7",
                runUrl: `https://github.com/${REPOSITORY}/actions/runs/42`,
                identity: {
                  state: "unavailable",
                  reason: "Application identity artifact expired."
                },
                cleanupSelection: selection
              }
            ]
          })
        })
      );
      await gotoVisual(page, canvas, "deploying", theme);
      const action = page.getByRole("button", {
        name: "Load cleanup details",
        exact: true
      });
      await expect(action).toBeVisible();
      const deleteBounds = await page
        .getByRole("button", { name: "Delete Deployment", exact: true })
        .boundingBox();
      const cleanupBounds = await action.boundingBox();
      if (!deleteBounds || !cleanupBounds) {
        throw new Error("Both deployment action buttons must be visible.");
      }
      expect(cleanupBounds.y + cleanupBounds.height / 2).toBeCloseTo(
        deleteBounds.y + deleteBounds.height / 2,
        1
      );
      await screenshot(page, `exact-run-cleanup-deployments-${theme}.png`);
      await action.click();
      const dialog = page.locator("#deploy-abandon-modal");
      await dialog
        .getByRole("button", { name: "I completed cleanup outside Canvas" })
        .click();
      await dialog
        .getByRole("button", {
          name: "I understand Canvas did not verify or perform cleanup"
        })
        .click();
      await dialog.locator("input").fill("incorrect-confirmation");
      await expect(
        dialog.getByRole("button", {
          name: "Mark cleanup complete",
          exact: true
        })
      ).toBeDisabled();
      await screenshot(page, `exact-run-cleanup-confirmation-${theme}.png`);
    });

    test(`VI-10 delete dialog resource list in ${theme}`, async ({
      page,
      canvas
    }) => {
      test.setTimeout(45_000);
      await seed(canvas);
      await routeDeletionInventory(page, canvas);
      await gotoVisual(page, canvas, "deployed", theme);

      await page.getByRole("button", { name: "Delete Deployment" }).click();
      await page
        .getByRole("button", { name: "I want to delete this deployment" })
        .click();

      const dialog = page.locator("#deploy-delete-modal");
      const list = dialog.getByRole("list", {
        name: "Resources to be deleted"
      });
      await expect(list).toBeVisible({ timeout: 15_000 });

      // The list is bounded and the remainder is counted, so the baseline pins
      // the truncated shape rather than however many resources the fixture has.
      await expect(list.locator(".rad-ddlg__resource")).toHaveCount(
        DELETE_DIALOG_RESOURCE_LIMIT
      );
      await expect(list).toContainText(
        `+${INVENTORY_RESOURCES.length - DELETE_DIALOG_RESOURCE_LIMIT} more`
      );
      // The modeled-only resource must never appear: the dialog names what was
      // reported as deployed, not what the application merely declares.
      await expect(list).not.toContainText("never-deployed");
      await expect(
        dialog.getByRole("button", { name: /have read and understand/i })
      ).toBeVisible();

      // Nothing may be hidden on a destructive confirmation: overlay scrollbars
      // are invisible until interaction, so a clipped list would silently
      // withhold part of what the user is agreeing to destroy. The entry count
      // is already bounded, so the list is sized to show all of it.
      const overflows = await list.evaluate((element) => {
        const box = element as unknown as {
          scrollHeight: number;
          clientHeight: number;
        };
        return box.scrollHeight > box.clientHeight;
      });
      expect(overflows).toBe(false);

      const remainder = list.locator(".rad-ddlg__resource-more");
      await expect(remainder).toBeInViewport();

      await screenshot(page, `vi-10-delete-resources-${theme}.png`);
    });
  }
});
