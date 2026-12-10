import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
import {
  CLOUD_CANVAS_HOST_ENV,
  resolveCloudCanvasHost
} from "./test/e2e-cloud/support/cloud-canvas-host.js";
import {
  AWS_RECIPE_STAGE_ENV,
  resolveAwsRecipeStage
} from "./test/e2e-cloud/support/aws-recipe-stage.js";
import {
  CLOUD_E2E_CLOUD_ENV,
  resolveCloudE2ECloud,
  selectCloudSuite
} from "./test/e2e-cloud/support/cloud-suite.js";

const packageRoot = path.dirname(fileURLToPath(import.meta.url));
const host = resolveCloudCanvasHost(process.env[CLOUD_CANVAS_HOST_ENV]);
const copilotAppHost = host === "copilot-app";
const suite = selectCloudSuite(
  resolveCloudE2ECloud(process.env[CLOUD_E2E_CLOUD_ENV]),
  host,
  resolveAwsRecipeStage(process.env[AWS_RECIPE_STAGE_ENV])
);

// The cloud tier, kept as its own config rather than a project inside
// `playwright.config.ts`, because the two runs disagree about everything that
// matters: this one talks to real Azure and GitHub, takes tens of minutes, and
// must never retry.
//
// `retries: 0` is a correctness rule, not a preference. Later stages of this
// journey are destructive, and a retry would re-run a half-completed
// create-or-delete against infrastructure the first attempt already changed —
// so a flake would be laundered into a pass over inconsistent state.
//
// `testMatch` also matters. The suite's support modules are unit-tested with
// Vitest, whose `include` covers `test/e2e-cloud/**/*.test.ts`; a Playwright
// spec named `*.test.ts` here would be collected by Vitest and fail on an
// unknown `test.describe.configure`. The `.cloud.spec.ts` suffix is what keeps
// the two runners' file sets disjoint.
//
// `RADIUS_CLOUD_E2E_CLOUD` picks the cloud: Azure by default, or AWS. Each
// has its own spec, time limits, and output folders, because one job runs
// both and the second must not erase the first one's traces. The AWS limits
// also depend on `RADIUS_CLOUD_E2E_AWS_RECIPE_STAGE`, which turns the AWS
// journey's recipe stage on or off for the run.
//
// `RADIUS_CLOUD_E2E_CANVAS_HOST=copilot-app` opts in to the GitHub Copilot app
// host. The product then runs inside the app, not in this process, so that
// host skips the in-process server setup and gets the longer suite budget for
// its app start and modeling stages. The default host keeps this config as is.
export default defineConfig({
  testDir: "./test/e2e-cloud",
  testMatch: suite.testMatch,
  // Shared with the Chromium tier on purpose: both need the credential-store
  // isolation installed before the first production import, and cloud mode
  // still relies on the same server warm-up and Windows shim.
  ...(copilotAppHost ?
    {}
  : {
      globalSetup: "./test/e2e/global-setup.ts",
      globalTeardown: "./test/e2e/global-teardown.ts"
    }),
  // No single stage may consume the freshly renewed installation token's full
  // lifetime. Every stage sets its own limit; this default bounds the hooks.
  // The serial suite receives the sum of every declared stage budget.
  timeout: suite.timeout,
  globalTimeout: suite.globalTimeout,
  expect: { timeout: 60_000 },
  // Serializes tests inside one process. Cross-process/cloud-run serialization
  // is enforced by the repository-scoped lease acquired by the cloud fixture.
  workers: 1,
  retries: 0,
  fullyParallel: false,
  // Kept apart from `test-results/chromium` so a cloud run cannot erase the
  // Chromium tier's traces, or be erased by them.
  outputDir: suite.outputDir,
  reporter: [
    ["list"],
    [
      "html",
      {
        open: "never",
        outputFolder: path.join(packageRoot, suite.reportFolder)
      }
    ]
  ],
  use: {
    browserName: "chromium",
    serviceWorkers: "block",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
    headless: true
  }
});
