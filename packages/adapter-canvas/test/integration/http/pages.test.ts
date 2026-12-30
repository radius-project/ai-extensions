// HTTP integration for the page renderers: every canvas page served through the
// real production request handler on a loopback server, covering page selection
// (RF-09), the unknown-page fallback, active graph view synchronisation, and the
// in-progress deployment redirect.
//
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createEnvironmentExecutionOwner } from "../../../src/runtime/environment-execution-owner.js";
import { createTestCanvasServerRuntime } from "../../support/server/production-runtime.js";
import { deployedGraphPage } from "../../../src/pages/deployed-graph-page.js";
import { deployingPage } from "../../../src/pages/deploying-page.js";
import { environmentPage } from "../../../src/pages/environment-page.js";
import { graphDiffPage } from "../../../src/pages/graph-diff-page.js";
import { graphPage } from "../../../src/pages/graph-page.js";
import { plannedGraphPage } from "../../../src/pages/planned-graph-page.js";
import type { CanvasServerEntry } from "../../../src/server/types.js";
import type { CanvasState } from "../../../src/shared.js";
import { browserEntryMarker } from "../../../src/browser/scripts.js";
import { createPluginCloudSource } from "../../../src/plugin-clouds.js";
import { pageStateCases } from "../../support/pages/page-state-cases.js";
import { fabrikamDescription } from "../../support/pages/plugin-cloud.js";
import { ENVIRONMENT_PAGE_STATE_ID } from "../../../src/pages/browser-state-ids.js";
import { readBrowserPageState } from "../../support/pages/browser-state.js";
import {
  HOSTILE_STATE,
  expectSafeInlineScripts
} from "../../support/pages/hostile-state.js";

const INSTANCE_ID = "pages-http-test";
const { getOrCreateServer, stopServer } = createTestCanvasServerRuntime({
  executionOwner: createEnvironmentExecutionOwner()
});

let entry: CanvasServerEntry;

async function get(path: string): Promise<{
  status: number;
  contentType: string | null;
  body: string;
}> {
  const response = await fetch(entry.baseUrl + path);
  return {
    status: response.status,
    contentType: response.headers.get("content-type"),
    body: await response.text()
  };
}

function resetState(next: CanvasState = {}): void {
  for (const key of Object.keys(entry.state)) delete entry.state[key];
  Object.assign(entry.state, next);
}

beforeAll(async () => {
  entry = await getOrCreateServer(INSTANCE_ID, "graph");
});

afterAll(async () => {
  await stopServer(INSTANCE_ID, true);
});

describe("canvas pages over real loopback HTTP", () => {
  it("binds the loopback interface and answers the default page as HTML", async () => {
    resetState({ contextRepo: "octo/app", contextBranch: "feature/x" });
    const url = new URL(entry.baseUrl);
    expect(url.hostname).toBe("127.0.0.1");
    expect(Number(url.port)).toBeGreaterThan(0);

    const response = await get("/");

    expect(response.status).toBe(200);
    expect(response.contentType).toBe("text/html; charset=utf-8");
    // The instance was opened on the default canvas page, so a bare load keeps
    // rendering it rather than falling back to the environment page.
    expect(response.body).toBe(graphPage(entry.state));
    expect(response.body).toContain(
      '<a href="?page=graph" data-page="graph" data-radius-graph-page="graph" class="rad-subtab rad-subtab--active"'
    );
    expect(response.body).toContain(
      'href="https://edge.docs.radapp.io/integrations/github-copilot-app/canvas-extension/"'
    );
  });

  it.each([
    "graph",
    "planned",
    "graph-diff",
    "deployed",
    "credentials",
    "environment",
    "deploying"
  ])(
    "serves ?page=%s as a recovery notice while the panel has no repository",
    async (page) => {
      resetState({ contextBranch: "feature/x" });

      const response = await get(`/?page=${page}`);

      expect(response.status).toBe(200);
      expect(response.body).toContain('id="radius-missing-repository"');
      expect(response.body).toContain(
        "Ask Copilot in this session to reopen the Radius panel for your repository."
      );
      expect(response.body).not.toContain('<div hidden id="');
    }
  );

  it("reports a restoring panel through the page and its ping until its repository resolves", async () => {
    resetState({ contextRestoring: true });

    const restoring = await get("/?page=environment");
    expect(restoring.body).toContain('id="radius-restoring-repository"');
    const restoringPing = await fetch(`${entry.baseUrl}/api/ping`);
    expect(await restoringPing.json()).toMatchObject({
      ok: true,
      contextRestoring: true
    });

    resetState({ contextRepo: "octo/app" });
    const restored = await get("/?page=environment");
    expect(restored.body).toBe(environmentPage(entry.state));
    const restoredPing = await fetch(`${entry.baseUrl}/api/ping`);
    expect(await restoredPing.json()).not.toHaveProperty("contextRestoring");
  });

  it.each([
    ["planned", () => plannedGraphPage(entry.state), 'id="planned-subtitle"'],
    [
      "graph-diff",
      () => graphDiffPage(entry.state),
      'id="graph-diff-subtitle"'
    ],
    [
      "deployed",
      () => deployedGraphPage(entry.state),
      'id="deployed-subtitle"'
    ],
    [
      "credentials",
      () => environmentPage(entry.state),
      '<section id="pane-credentials" style="">'
    ],
    [
      "environment",
      () => environmentPage(entry.state),
      '<section id="pane-environments" style="">'
    ],
    [
      "deploying",
      () => deployingPage(entry.state),
      'id="delete-recovery-confirmation" hidden'
    ]
  ])(
    "serves ?page=%s with the renderer that owns it",
    async (page, render, marker) => {
      resetState({ contextRepo: "octo/app", contextBranch: "feature/x" });

      const response = await get(`/?page=${page}`);

      expect(response.status).toBe(200);
      expect(response.body).toContain(marker);
      expect(response.body).toBe(render());
    }
  );

  it("serves the hidden native retry control and its visibility style on graph-diff", async () => {
    resetState({ contextRepo: "octo/app", contextBranch: "feature/x" });
    const response = await get("/?page=graph-diff");
    expect(response.body).toContain(
      '<button id="modeling-refresh" type="button" class="rad-btn rad-btn--primary" style="margin-top:0;" hidden>Refresh</button>'
    );
    expect(response.body).toContain(
      "#modeling-refresh[hidden] { display: none; }"
    );
    expect(response.body).toContain(browserEntryMarker("graph-diff-page"));
  });

  it("serves graph with a hidden Refresh beside Create Environment", async () => {
    resetState({ contextRepo: "octo/app", contextBranch: "feature/x" });
    const response = await get("/?page=graph");
    expect(response.body).toContain(
      '<button id="modeling-refresh" type="button" class="rad-btn rad-btn--neutral" style="margin-top:0;" hidden>Refresh</button>'
    );
    expect(response.body).toContain(
      "#modeling-refresh[hidden] { display: none; }"
    );
    expect(response.body).toContain('id="deploy-app-btn"');
    expect(response.body).toContain(browserEntryMarker("graph-page"));
  });

  it("serves planned with its primary button as the only retry control", async () => {
    resetState({ contextRepo: "octo/app", contextBranch: "feature/x" });
    const response = await get("/?page=planned");
    expect(response.body).not.toContain('id="modeling-refresh"');
    expect(response.body).toContain('id="plan-btn"');
    expect(response.body).toContain(browserEntryMarker("planned-graph-page"));
  });

  it.each(pageStateCases())(
    "delivers the existing hidden-state contract for $name",
    async ({ page, id, state, expected, marker }) => {
      resetState(state);

      const response = await get(`/?page=${page}`);

      expect(response.status).toBe(200);
      expect(response.contentType).toBe("text/html; charset=utf-8");
      expect(response.body).toContain(`id="${marker}"`);
      expect(response.body.split(`<div hidden id="${id}">`)).toHaveLength(2);
      expect(readBrowserPageState(response.body, id)).toEqual(expected);
    }
  );

  it.each([
    ["graph", "graph-page"],
    ["planned", "planned-graph-page"],
    ["graph-diff", "graph-diff-page"],
    ["deployed", "deployed-graph-page"],
    ["credentials", "environment-page"],
    ["environment", "environment-page"],
    ["deploying", "deploying-page"]
  ] as const)(
    "serves ?page=%s with one page entry and one copy of each shared entry",
    async (page, pageEntry) => {
      resetState({ contextRepo: "octo/app", contextBranch: "feature/x" });
      const response = await get(`/?page=${page}`);

      for (const entry of [
        "graph",
        "delete-dialog",
        "heartbeat",
        "operation-chip",
        "graph-chip",
        pageEntry
      ] as const) {
        expect(
          response.body.split(`\n${browserEntryMarker(entry)}\n`)
        ).toHaveLength(2);
      }
    }
  );

  it("serves a deployment result with one result entry and shared entries", async () => {
    resetState({
      contextRepo: "octo/app",
      contextBranch: "feature/x",
      deployResult: { message: "Deployment started" },
      deployAttempt: { id: "attempt-1" }
    });

    const response = await get("/?page=environment");

    for (const entry of [
      "graph",
      "delete-dialog",
      "heartbeat",
      "operation-chip",
      "graph-chip",
      "deploy-result-page"
    ] as const) {
      expect(
        response.body.split(`\n${browserEntryMarker(entry)}\n`)
      ).toHaveLength(2);
    }
  });

  it("offers the clouds in the extension's clouds folder while plugin clouds are on", async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "plugin-cloud-page-")
    );
    const runtime = createTestCanvasServerRuntime({
      executionOwner: createEnvironmentExecutionOwner(),
      pluginClouds: createPluginCloudSource(directory)
    });
    const plugins = await runtime.getOrCreateServer(
      "pages-http-clouds",
      "graph"
    );
    try {
      await fs.writeFile(
        path.join(directory, "fabrikam.yaml"),
        fabrikamDescription()
      );
      await fs.writeFile(
        path.join(directory, "broken.yaml"),
        "- not a cloud\n"
      );
      Object.assign(plugins.state, { contextRepo: "octo/app" });
      for (const page of ["environment", "credentials"]) {
        const body = await (
          await fetch(`${plugins.baseUrl}/?page=${page}`)
        ).text();
        expect(body).toContain('<option value="fabrikam">Fabrikam</option>');
        expect(body).toContain('id="env-plugin-fabrikam-apiKey-key"');
        expect(body).toContain("clouds/broken.yaml can&#39;t be used");
        expectSafeInlineScripts(body);
      }
      resetState({ contextRepo: "octo/app" });
      expect((await get("/?page=environment")).body).not.toContain("fabrikam");
    } finally {
      await runtime.stopServer("pages-http-clouds", true);
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it("serves the Azure discovery remediation host", async () => {
    resetState({ contextRepo: "octo/app" });

    const response = await get("/?page=environment");

    expect(response.status).toBe(200);
    expect(response.body).toContain(
      '<div id="azure-discover-remediation" hidden></div>'
    );
  });

  it("serves only discovered Azure infrastructure selectors with namespace creation guidance", async () => {
    resetState({ contextRepo: "octo/app" });

    const response = await get("/?page=environment");

    expect(response.body).toContain(
      "Select an existing Azure resource group and AKS cluster, then choose the Kubernetes namespace for this environment. To use a new namespace, enter its name. It is created on the first deploy."
    );
    expect(response.body).not.toContain('id="azure-rg-custom"');
    expect(response.body).not.toContain('id="azure-cluster-custom"');
    expect(response.body).toContain('id="azure-namespace-custom"');
  });

  it("serves accurate required and best-effort Azure role descriptions", async () => {
    resetState({ contextRepo: "octo/app" });

    const response = await get("/?page=environment");

    expect(response.body).toContain(
      "granted <strong>Contributor</strong> on the selected resource group"
    );
    expect(response.body).toContain(
      "attempts to grant <strong>Locks Contributor</strong>"
    );
    expect(response.body).toContain(
      "if either optional assignment fails, setup continues with a warning and remediation command"
    );
    expect(response.body).not.toContain("User Access Administrator");
  });

  // The diff page carries the worktree branch to the browser so each node can be
  // routed to a local file or a github.com URL; through the real server this is
  // the only place that value is produced.
  it.each([
    ["the workspace repository matches", "octo/app", "feature/x"],
    ["it belongs to another repository", "other/app", ""]
  ])(
    "serves the graph diff workspace branch when %s",
    async (_label, workspaceRepo, expected) => {
      resetState({
        contextRepo: "octo/app",
        diffTargetRepo: "octo/app",
        diffBase: "main",
        diffHead: "feature/x",
        workspacePath: "C:\\work\\app",
        workspaceRepo,
        workspaceBranch: "feature/x"
      });

      const response = await get("/?page=graph-diff");

      expect(response.status).toBe(200);
      expect(
        readBrowserPageState(response.body, "radius-graph-diff-state")
      ).toMatchObject({ workspaceBranch: expected });
    }
  );

  it("serves stable graph context markers for terminal browser failures", async () => {
    resetState({
      contextRepo: "octo/app",
      graphTargetRepo: "octo/app",
      graphBranch: "feature/x",
      graphLoaded: true,
      graphResources: [{ id: "app/web" }],
      diffTargetRepo: "octo/app",
      diffBase: "main",
      diffHead: "feature/x",
      diffResources: [{ id: "app/web", diffStatus: "unchanged" }]
    });

    const graph = await get("/?page=graph");
    const diff = await get("/?page=graph-diff");

    expect(graph.status).toBe(200);
    expect(graph.body).toContain('id="graph-guidance"');
    expect(diff.status).toBe(200);
    expect(diff.body).toContain('id="graph-diff-summary"');
  });

  it("falls back to the environment page for a page value it does not know", async () => {
    resetState({ contextRepo: "octo/app" });

    const response = await get("/?page=not-a-page");

    expect(response.status).toBe(200);
    expect(response.body).toBe(environmentPage(entry.state));
    expect(response.body).toContain(
      '<section id="pane-environments" style="">'
    );
  });

  it.each([
    ["graph", "graph"],
    ["planned", "planned"],
    ["graph-diff", "diff"]
  ])(
    "records %s as the active graph view for the next unqualified load",
    async (page, activeGraphView) => {
      resetState({ contextRepo: "octo/app" });

      await get(`/?page=${page}`);

      expect(entry.state.activeGraphView).toBe(activeGraphView);
      expect(entry.page).toBe(page);
    }
  );

  it("keeps a non-graph page from claiming an active graph view", async () => {
    resetState({ contextRepo: "octo/app" });

    await get("/?page=deploying");

    expect(entry.state.activeGraphView).toBeUndefined();
    expect(entry.page).toBe("deploying");
  });

  it("activates the sub-tab that matches the requested environment page", async () => {
    resetState({ contextRepo: "octo/app" });
    await get("/?page=credentials");
    expect(entry.state.activeSubtab).toBe("credentials");

    await get("/?page=environment");
    expect(entry.state.activeSubtab).toBe("environments");
  });

  it("serves the AWS credential provider as visible but disabled while the AWS switch is off", async () => {
    resetState({ contextRepo: "octo/app" });

    const response = await get("/?page=credentials");

    expect(response.body).toContain(
      '<option value="aws" disabled>AWS (coming soon)</option>'
    );
    expect(
      readBrowserPageState(response.body, ENVIRONMENT_PAGE_STATE_ID)
    ).toMatchObject({ awsEnabled: false });
  });

  it("serves the AWS credential provider as an enabled option with the AWS switch on", async () => {
    const aws = createTestCanvasServerRuntime({
      executionOwner: createEnvironmentExecutionOwner(),
      awsEnabled: true
    });
    const awsEntry = await aws.getOrCreateServer("pages-http-aws", "graph");
    try {
      Object.assign(awsEntry.state, { contextRepo: "octo/app" });
      const response = await fetch(awsEntry.baseUrl + "/?page=credentials");
      const body = await response.text();

      expect(body).toContain('<option value="aws">AWS</option>');
      expect(body).not.toContain("coming soon");
      expect(
        readBrowserPageState(body, ENVIRONMENT_PAGE_STATE_ID)
      ).toMatchObject({ awsEnabled: true });
    } finally {
      await aws.stopServer("pages-http-aws", true);
    }
  });

  it("keeps the deploy role out of the AWS credential profile form", async () => {
    resetState({ contextRepo: "octo/app" });

    const response = await get("/?page=credentials");

    expect(response.body).not.toContain('id="aws-role-arn"');
    expect(response.body).toContain(
      '<div id="cred-panel-aws" class="rad-section" style="display:none;">'
    );
  });

  it("redirects an implicit environment landing to the live deployment", async () => {
    resetState({ contextRepo: "octo/app", deployStatus: "in_progress" });
    await get("/?page=environment");

    const implicit = await get("/");

    expect(implicit.body).toBe(deployingPage(entry.state));
    expect(implicit.body).toContain("<title>Deployments — Radius</title>");
  });

  it("honors an explicit environment navigation while a deployment is in progress", async () => {
    resetState({ contextRepo: "octo/app", deployStatus: "in_progress" });

    const explicit = await get("/?page=environment");

    expect(explicit.body).toBe(environmentPage(entry.state));
    expect(explicit.body).toContain(
      '<section id="pane-environments" style="">'
    );
  });

  it("serves the page without requesting a browser asset from the network", async () => {
    resetState({ contextRepo: "octo/app" });

    const response = await get("/?page=graph");

    expect(response.body).not.toMatch(/<script[^>]+src=/);
    // Matched as an element, not a substring: the inlined React bundle carries
    // a `link[rel="stylesheet"]` query selector of its own.
    expect(response.body).not.toMatch(/<link[^>]+rel="stylesheet"/);
    expect(response.body).not.toContain("unpkg.com");
  });

  it.each([
    "graph",
    "planned",
    "graph-diff",
    "deployed",
    "credentials",
    "environment",
    "deploying"
  ])(
    "keeps ?page=%s safe when the instance state carries an injection payload",
    async (page) => {
      resetState({
        contextRepo: HOSTILE_STATE,
        contextBranch: HOSTILE_STATE,
        envName: HOSTILE_STATE,
        diffBase: HOSTILE_STATE,
        diffHead: HOSTILE_STATE,
        branches: [HOSTILE_STATE],
        branchShas: { [HOSTILE_STATE]: HOSTILE_STATE },
        graphResources: [
          { id: HOSTILE_STATE, name: HOSTILE_STATE, connections: [] }
        ],
        plannedResources: [
          { id: HOSTILE_STATE, name: HOSTILE_STATE, connections: [] }
        ],
        diffResources: [
          { id: HOSTILE_STATE, name: HOSTILE_STATE, connections: [] }
        ]
      });

      const response = await get(`/?page=${page}`);

      expect(response.status).toBe(200);
      expectSafeInlineScripts(response.body);
      expect(response.body).not.toContain("<script>alert(1)</script>");
    }
  );
});
