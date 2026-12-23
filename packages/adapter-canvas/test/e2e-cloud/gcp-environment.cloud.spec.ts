// The GCP prototype's Canvas journey, in headless Chromium over this
// checkout's server: a GCP credential profile, Create Environment, a deploy,
// the graph, and the environment's deletion. Deploys run on a self-hosted
// runner that reaches a local kind cluster (the demo repository's runner
// kit), so no workflow runs this spec. Run it by hand:
//
//   RADIUS_CLOUD_E2E_CLOUD=gcp \
//   RADIUS_GCP_JOURNEY_REPOSITORY=owner/repo \
//   RADIUS_GCP_JOURNEY_WORKSPACE=/abs/path/to/a/clone \
//   RADIUS_GCP_JOURNEY_PROJECT_ID=... RADIUS_GCP_JOURNEY_PROJECT_NUMBER=... \
//   RADIUS_GCP_JOURNEY_REGION=us-central1 RADIUS_GCP_JOURNEY_FAKE=1 \
//   RADIUS_GCP_JOURNEY_CLUSTER=gke \
//   GH_TOKEN=... pnpm test:cloud
//
// The prototype doesn't let Canvas delete a GCP application yet, so the app
// is deleted through the delete-application workflow.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { TestInfo } from "@playwright/test";
import { expect, test } from "./support/cloud-canvas-test.js";
import type {
  CloudCanvas,
  CloudCanvasSession
} from "./support/cloud-canvas-test.js";
import {
  createNodeCloudFixturePorts,
  expectSuccess
} from "./support/cloud-command-port.js";
import {
  createWorkflowRunLedger,
  deleteEnvironmentThroughCanvas,
  deployThroughCanvas,
  readCanvasJson,
  runGhJson,
  submitEnvironmentForm,
  waitForDeploymentListed,
  waitForTerminalOperation
} from "./support/cloud-canvas-steps.js";
import {
  parseJsonPayload,
  readOperationId,
  readOperationSnapshot
} from "./support/create-environment-journey.js";
import {
  readApplicationNames,
  repositoryListingPath
} from "./support/deploy-journey.js";
import { pageOf } from "./support/copilot-app-ui.js";
import { createWorkflowRunObserver } from "./support/workflow-run-observer.js";

function required(name: string): string {
  const value = process.env[name]?.trim() ?? "";
  if (value === "") throw new Error(`Set ${name} to run the GCP journey.`);
  return value;
}

const input = {
  repository: required("RADIUS_GCP_JOURNEY_REPOSITORY"),
  workspacePath: required("RADIUS_GCP_JOURNEY_WORKSPACE"),
  projectId: required("RADIUS_GCP_JOURNEY_PROJECT_ID"),
  projectNumber: required("RADIUS_GCP_JOURNEY_PROJECT_NUMBER"),
  region: required("RADIUS_GCP_JOURNEY_REGION"),
  fake: process.env.RADIUS_GCP_JOURNEY_FAKE === "1",
  environment: process.env.RADIUS_GCP_JOURNEY_ENVIRONMENT?.trim() || "gcp-dev",
  namespace: process.env.RADIUS_GCP_JOURNEY_NAMESPACE?.trim() || "gcp-canvas",
  branch: process.env.RADIUS_GCP_JOURNEY_BRANCH?.trim() || "main",
  // "kind", or "gke" for a GKE cluster the form discovers. In fake mode that
  // is the simulated cluster the runner kit's kind cluster stands in for.
  cluster: process.env.RADIUS_GCP_JOURNEY_CLUSTER?.trim() || "kind",
  gkeCluster:
    process.env.RADIUS_GCP_JOURNEY_GKE_CLUSTER?.trim() || "radius-demo",
  screenshots: process.env.RADIUS_GCP_JOURNEY_SCREENSHOTS?.trim() ?? ""
};

const PROFILE_NAME = "gcp-demo";
const STAGE_TIMEOUT_MS = 30 * 60 * 1000;
const ports = createNodeCloudFixturePorts();
const runs = createWorkflowRunLedger();
// Set by the deploy stage; a run of the later stages alone names it here.
let application = process.env.RADIUS_GCP_JOURNEY_APPLICATION?.trim() ?? "";

function observer() {
  return createWorkflowRunObserver(input.repository, {
    commands: ports.commands,
    now: ports.now,
    wait: ports.wait,
    credentials: [process.env.GH_TOKEN]
  });
}

async function open(
  cloudCanvas: CloudCanvas,
  title: string,
  initialPage: "credentials" | "environment" | "deploying" | "graph"
): Promise<CloudCanvasSession> {
  return cloudCanvas.open({
    title,
    initialPage,
    repository: input.repository,
    branch: input.branch,
    workspacePath: input.workspacePath,
    gcp: { enabled: true, fake: input.fake }
  });
}

// Each screenshot goes to the test's output, and to
// RADIUS_GCP_JOURNEY_SCREENSHOTS when it is set.
async function capture(
  canvas: CloudCanvasSession,
  testInfo: TestInfo,
  name: string
): Promise<void> {
  const page = pageOf(canvas.target);
  const body = await page.screenshot({ fullPage: true });
  await testInfo.attach(`${name}.png`, { body, contentType: "image/png" });
  if (input.screenshots === "") return;
  await mkdir(input.screenshots, { recursive: true });
  await writeFile(path.join(input.screenshots, `${name}.png`), body);
}

test.describe.serial("GCP environment journey", () => {
  test("creates a GCP credential profile and an environment on the chosen cluster", async ({
    cloudCanvas
  }, testInfo) => {
    testInfo.setTimeout(STAGE_TIMEOUT_MS);
    const canvas = await open(
      cloudCanvas,
      "gcp-create-environment",
      "credentials"
    );
    const page = canvas.target;
    try {
      await canvas.goto("credentials");
      await page
        .getByRole("button", { name: "New Credential Profile" })
        .click();
      await page.getByLabel("Profile Name").fill(PROFILE_NAME);
      await page.locator("#cred-provider-select").selectOption("gcp");
      await page.locator("#gcp-project-id").fill(input.projectId);
      await page.locator("#gcp-project-number").fill(input.projectNumber);
      await page.locator("#gcp-region").fill(input.region);
      await page.locator("#btn-verify-gcp").click();
      await expect(page.locator("#cred-verify-status")).toContainText(
        "Credentials verified",
        { timeout: 120_000 }
      );
      const save = page.locator("#save-cred-btn:not([disabled])");
      await expect(save).toBeVisible({ timeout: 120_000 });
      await capture(canvas, testInfo, "01-gcp-credential-profile");
      await save.click();
      await expect(page.locator("#cred-landing")).toBeVisible();
      await expect(page.locator("#cred-table-body")).toContainText(
        "Google Cloud"
      );

      await canvas.goto("environment");
      await page.locator("#new-env-btn").click();
      await page.locator("#env-profile-button").click();
      await page
        .locator("#env-profile-menu")
        .getByRole("option", { name: new RegExp(PROFILE_NAME) })
        .click();
      await page.locator("#env-step1-next").click();
      await expect(page.locator("#panel-gcp")).toBeVisible();
      await page.getByLabel("Environment name").fill(input.environment);
      if (input.cluster === "gke") {
        const value = `gke:${input.region}/${input.gkeCluster}`;
        await expect(
          page.locator(`#gcp-cluster-select option[value="${value}"]`)
        ).toHaveCount(1, { timeout: 60_000 });
        await page.locator("#gcp-cluster-select").selectOption(value);
        if (input.fake)
          await expect(page.locator("#gcp-cluster-status")).toContainText(
            "simulated"
          );
      } else {
        await page.locator("#gcp-cluster-select").selectOption("kind");
      }
      await page.locator("#gcp-namespace-input").fill(input.namespace);
      await capture(canvas, testInfo, "02-gcp-create-environment");

      const response = await submitEnvironmentForm(page, 15_000);
      expect(response.ok, response.body).toBe(true);
      const operationId = readOperationId(
        parseJsonPayload(response.body, "the create operation response")
      );
      const finished = readOperationSnapshot(
        await waitForTerminalOperation(page, operationId, STAGE_TIMEOUT_MS)
      );
      await capture(canvas, testInfo, "03-gcp-environment-created");
      expect(finished.state, finished.error).toBe("succeeded");
    } finally {
      await canvas.cleanup();
    }
  });

  test("deploys the app through Canvas to the chosen cluster", async ({
    cloudCanvas
  }, testInfo) => {
    testInfo.setTimeout(STAGE_TIMEOUT_MS);
    const canvas = await open(cloudCanvas, "gcp-deploy", "deploying");
    const page = canvas.target;
    try {
      await canvas.goto("deploying");
      const applications = readApplicationNames(
        await readCanvasJson(
          page,
          repositoryListingPath("/api/list-applications", input.repository)
        )
      );
      expect(applications).toHaveLength(1);
      application = applications[0] ?? "";
      const finished = await deployThroughCanvas(page, {
        repository: input.repository,
        application,
        environment: input.environment,
        branch: input.branch,
        selectBranch: false,
        runs,
        stageRunIds: new Set(),
        observer: observer(),
        timeoutMs: STAGE_TIMEOUT_MS
      });
      await capture(canvas, testInfo, "04-gcp-deployed");
      expect(finished.succeeded, JSON.stringify(finished)).toBe(true);
      await waitForDeploymentListed(page, {
        repository: input.repository,
        application,
        environment: input.environment,
        timeoutMs: 5 * 60 * 1000
      });
      await canvas.reload();
      await capture(canvas, testInfo, "05-gcp-deployments");
    } finally {
      await canvas.cleanup();
    }
  });

  test("shows the application graph", async ({ cloudCanvas }, testInfo) => {
    const canvas = await open(cloudCanvas, "gcp-graph", "graph");
    try {
      await canvas.goto("graph");
      await expect(
        canvas.target.locator(".react-flow__node").first()
      ).toBeVisible({ timeout: 120_000 });
      await capture(canvas, testInfo, "06-gcp-graph");
    } finally {
      await canvas.cleanup();
    }
  });

  // eslint-disable-next-line no-empty-pattern -- Playwright reads fixtures from the pattern
  test("deletes the app through the delete-application workflow", async ({}, testInfo) => {
    testInfo.setTimeout(STAGE_TIMEOUT_MS);
    expect(application).not.toBe("");
    const deployments = (await runGhJson(
      ports.commands,
      [
        "api",
        `repos/${input.repository}/deployments?environment=${encodeURIComponent(input.environment)}&per_page=1`
      ],
      "gh api list deployments"
    )) as Array<{ id: number }>;
    const deploymentId = String(deployments[0]?.id ?? "");
    expect(deploymentId).not.toBe("");
    // The guard deletes only what the approved deploy run produced: the run
    // that reported the deployment's latest status, at its exact attempt.
    const statuses = (await runGhJson(
      ports.commands,
      [
        "api",
        `repos/${input.repository}/deployments/${deploymentId}/statuses?per_page=1`
      ],
      "gh api list deployment statuses"
    )) as Array<{ log_url?: string }>;
    const runId = /\/actions\/runs\/(\d+)/.exec(
      statuses[0]?.log_url ?? ""
    )?.[1];
    expect(runId, "the deployment's status names no workflow run").toBeTruthy();
    const run = (await runGhJson(
      ports.commands,
      ["api", `repos/${input.repository}/actions/runs/${runId}`],
      "gh api read the deploy run"
    )) as { run_attempt: number };
    expectSuccess(
      await ports.commands.runGh([
        "workflow",
        "run",
        "delete-application.yml",
        "--repo",
        input.repository,
        "--ref",
        input.branch,
        "-f",
        `environment=${input.environment}`,
        "-f",
        `application=${application}`,
        "-f",
        `approved_deployment_id=${deploymentId}`,
        "-f",
        `approved_run_id=${runId}`,
        "-f",
        `approved_run_attempt=${run.run_attempt}`,
        "-f",
        "approved_provider=gcp"
      ]),
      "gh workflow run delete-application.yml"
    );
    await expect
      .poll(
        async () => {
          const listed = (await runGhJson(
            ports.commands,
            [
              "run",
              "list",
              "--repo",
              input.repository,
              "--workflow",
              "delete-application.yml",
              "--limit",
              "1",
              "--json",
              "status,conclusion"
            ],
            "gh run list"
          )) as Array<{ status: string; conclusion: string }>;
          const latest = listed[0];
          return latest?.status === "completed" ? latest.conclusion : "";
        },
        { timeout: STAGE_TIMEOUT_MS, intervals: [15_000] }
      )
      .toBe("success");
  });

  test("deletes the environment through Canvas", async ({
    cloudCanvas
  }, testInfo) => {
    testInfo.setTimeout(STAGE_TIMEOUT_MS);
    const canvas = await open(
      cloudCanvas,
      "gcp-delete-environment",
      "environment"
    );
    try {
      await canvas.goto("environment");
      await capture(canvas, testInfo, "07-gcp-before-environment-delete");
      const finished = await deleteEnvironmentThroughCanvas(canvas.target, {
        commands: ports.commands,
        repository: input.repository,
        environment: input.environment,
        runs,
        stageRunIds: new Set(),
        observer: observer(),
        operationTimeoutMs: STAGE_TIMEOUT_MS,
        postconditionTimeoutMs: 120_000
      });
      await capture(canvas, testInfo, "08-gcp-environment-deleted");
      expect(finished.state, finished.error).toBe("succeeded");
    } finally {
      await canvas.cleanup();
    }
  });
});
