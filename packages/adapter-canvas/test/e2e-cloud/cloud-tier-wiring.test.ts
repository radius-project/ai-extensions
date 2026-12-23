// The cloud tier's wiring, which nothing else can prove.
//
// A suite that is not reachable from a config runs zero tests and reports
// success, and a config that is not in the lint script's explicit file list is
// silently unlinted. Both failures look exactly like a passing repository, so
// they are asserted here rather than trusted.
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import cloudConfig from "../../playwright.cloud.config.js";
import chromiumConfig from "../../playwright.config.js";
import reliabilityConfig from "../../vitest.reliability.config.js";
import vitestConfig from "../../vitest.config.js";
import {
  AWS_FORCE_DELETE_CASE_ENV,
  AWS_RECIPE_STAGE_ENV,
  AWS_S3_CASE_ENV,
  resolveAwsJourneyProfile
} from "./support/aws-journey-profile.js";
import {
  AWS_HOOK_TIMEOUT_MS,
  awsSerialTestTimeoutBudgetMs,
  awsStageTimeouts,
  awsSuiteTimeoutMs
} from "./support/aws-timeout-budget.js";
import {
  CLOUD_HOOK_TEARDOWN_HEADROOM_MS,
  CLOUD_INSTALLATION_TOKEN_LIFETIME_MS,
  CLOUD_MINIMUM_REFRESHED_TOKEN_LIFETIME_MS,
  CLOUD_SUITE_TIMEOUT_MS,
  COPILOT_APP_SERIAL_TEST_TIMEOUT_BUDGET_MS,
  COPILOT_APP_SETUP_TIMEOUT_MS,
  COPILOT_APP_SUITE_TIMEOUT_MS,
  CREATE_OPERATION_TIMEOUT_MS,
  CREATE_TEST_TIMEOUT_MS,
  DELETE_REFUSAL_TEST_TIMEOUT_MS,
  DELETE_OPERATION_TIMEOUT_MS,
  DELETE_POSTCONDITION_TIMEOUT_MS,
  DELETE_TEST_TIMEOUT_MS,
  DEPLOYMENT_DELETE_OPERATION_TIMEOUT_MS,
  DEPLOYMENT_DELETE_TEST_TIMEOUT_MS,
  DEPLOYMENT_OPERATION_TIMEOUT_MS,
  DEPLOYMENT_TEST_TIMEOUT_MS,
  MODEL_GENERATION_TIMEOUT_MS,
  MODELING_TEST_TIMEOUT_MS,
  PRE_MUTATION_REFUSAL_OPERATION_TIMEOUT_MS,
  PRE_MUTATION_REFUSAL_TEST_COUNT,
  PRE_MUTATION_REFUSAL_TEST_TIMEOUT_MS,
  REUSE_TEST_TIMEOUT_MS,
  SERIAL_TEST_TIMEOUT_BUDGET_MS
} from "./support/cloud-timeout-budget.js";
import { CLOUD_CANVAS_HOST_ENV } from "./support/cloud-canvas-host.js";
import { CLOUD_E2E_CLOUD_ENV } from "./support/cloud-suite.js";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
async function packageManifest(): Promise<{ scripts: Record<string, string> }> {
  return JSON.parse(
    await readFile(path.join(packageRoot, "package.json"), "utf8")
  ) as { scripts: Record<string, string> };
}

describe("the cloud Playwright config", () => {
  it("collects the Azure journey by default", () => {
    expect(cloudConfig.testDir).toBe("./test/e2e-cloud");
    expect(cloudConfig.testMatch).toBe("**/create-environment.cloud.spec.ts");
  });

  it("never retries, because later stages of the journey are destructive", () => {
    expect(cloudConfig.retries).toBe(0);
    expect(cloudConfig.projects).toBeUndefined();
  });

  it("serializes runs, which contend for one repository-scoped Entra application", () => {
    expect(cloudConfig.workers).toBe(1);
    expect(cloudConfig.fullyParallel).toBe(false);
  });

  it("allows far longer than the Chromium tier for a real cloud round trip", () => {
    const chromiumTimeout = chromiumConfig.timeout ?? 0;
    expect(cloudConfig.timeout).toBeGreaterThan(chromiumTimeout);
    // The per-test default also bounds the hooks, so it covers teardown.
    expect(cloudConfig.timeout).toBeGreaterThanOrEqual(
      CLOUD_HOOK_TEARDOWN_HEADROOM_MS
    );
    expect(cloudConfig.expect?.timeout).toBeGreaterThan(0);
  });

  it("keeps serial stages below the suite and credential ceilings", () => {
    const globalTimeout = cloudConfig.globalTimeout ?? 0;

    expect(CREATE_TEST_TIMEOUT_MS).toBeGreaterThan(CREATE_OPERATION_TIMEOUT_MS);
    expect(DELETE_TEST_TIMEOUT_MS).toBeGreaterThanOrEqual(
      DELETE_OPERATION_TIMEOUT_MS + 2 * DELETE_POSTCONDITION_TIMEOUT_MS
    );
    expect(DEPLOYMENT_TEST_TIMEOUT_MS).toBeGreaterThan(
      DEPLOYMENT_OPERATION_TIMEOUT_MS
    );
    expect(DEPLOYMENT_DELETE_TEST_TIMEOUT_MS).toBeGreaterThan(
      DEPLOYMENT_DELETE_OPERATION_TIMEOUT_MS
    );
    expect(globalTimeout).toBe(CLOUD_SUITE_TIMEOUT_MS);
    expect(globalTimeout - SERIAL_TEST_TIMEOUT_BUDGET_MS).toBe(
      CLOUD_HOOK_TEARDOWN_HEADROOM_MS
    );
    expect(
      Math.max(
        CREATE_TEST_TIMEOUT_MS,
        DEPLOYMENT_TEST_TIMEOUT_MS,
        DEPLOYMENT_DELETE_TEST_TIMEOUT_MS,
        DELETE_REFUSAL_TEST_TIMEOUT_MS,
        DELETE_TEST_TIMEOUT_MS,
        PRE_MUTATION_REFUSAL_TEST_TIMEOUT_MS,
        REUSE_TEST_TIMEOUT_MS,
        CLOUD_HOOK_TEARDOWN_HEADROOM_MS
      )
    ).toBeLessThan(CLOUD_MINIMUM_REFRESHED_TOKEN_LIFETIME_MS);
    expect(PRE_MUTATION_REFUSAL_TEST_TIMEOUT_MS).toBeGreaterThan(
      PRE_MUTATION_REFUSAL_OPERATION_TIMEOUT_MS
    );
    expect(SERIAL_TEST_TIMEOUT_BUDGET_MS).toBe(
      CREATE_TEST_TIMEOUT_MS +
        DEPLOYMENT_TEST_TIMEOUT_MS +
        DEPLOYMENT_DELETE_TEST_TIMEOUT_MS +
        DELETE_REFUSAL_TEST_TIMEOUT_MS +
        DELETE_TEST_TIMEOUT_MS +
        PRE_MUTATION_REFUSAL_TEST_COUNT * PRE_MUTATION_REFUSAL_TEST_TIMEOUT_MS +
        REUSE_TEST_TIMEOUT_MS
    );
    expect(CLOUD_MINIMUM_REFRESHED_TOKEN_LIFETIME_MS).toBeLessThan(
      CLOUD_INSTALLATION_TOKEN_LIFETIME_MS
    );
  });

  it("keeps its output apart so neither tier erases the other's traces", () => {
    expect(cloudConfig.outputDir).toBe("test-results/cloud");
    expect(cloudConfig.outputDir).not.toBe(chromiumConfig.outputDir);
    const htmlReporter = (cloudConfig.reporter as [string, unknown][]).find(
      (entry) => entry[0] === "html"
    );
    expect(htmlReporter?.[1]).toMatchObject({
      outputFolder: path.join(packageRoot, "playwright-report-cloud")
    });
  });

  it("installs the same credential-store isolation the Chromium tier needs", () => {
    expect(cloudConfig.globalSetup).toBe(chromiumConfig.globalSetup);
    expect(cloudConfig.globalTeardown).toBe(chromiumConfig.globalTeardown);
  });

  it("retains a trace and a screenshot for a run nobody can reproduce locally", () => {
    expect(cloudConfig.use?.trace).toBe("retain-on-failure");
    expect(cloudConfig.use?.screenshot).toBe("only-on-failure");
    expect(cloudConfig.use?.headless).toBe(true);
  });
});

describe("the cloud Playwright config with the Copilot app host", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function loadConfig(host: string): Promise<typeof cloudConfig> {
    vi.stubEnv(CLOUD_CANVAS_HOST_ENV, host);
    vi.resetModules();
    return (await import("../../playwright.cloud.config.js")).default;
  }

  it("skips the in-process server setup, because the product runs in the app", async () => {
    const config = await loadConfig("copilot-app");
    expect(config.globalSetup).toBeUndefined();
    expect(config.globalTeardown).toBeUndefined();
  });

  it("keeps the same safety rules and adds the app stages to the suite budget", async () => {
    const config = await loadConfig("copilot-app");
    expect(config.retries).toBe(0);
    expect(config.workers).toBe(1);
    expect(config.timeout).toBe(cloudConfig.timeout);
    expect(config.outputDir).toBe(cloudConfig.outputDir);
    expect(config.globalTimeout).toBe(COPILOT_APP_SUITE_TIMEOUT_MS);
    expect(COPILOT_APP_SUITE_TIMEOUT_MS - CLOUD_SUITE_TIMEOUT_MS).toBe(
      COPILOT_APP_SETUP_TIMEOUT_MS + MODELING_TEST_TIMEOUT_MS
    );
    expect(
      COPILOT_APP_SUITE_TIMEOUT_MS - COPILOT_APP_SERIAL_TEST_TIMEOUT_BUDGET_MS
    ).toBe(CLOUD_HOOK_TEARDOWN_HEADROOM_MS);
    expect(MODELING_TEST_TIMEOUT_MS).toBeGreaterThan(
      MODEL_GENERATION_TIMEOUT_MS
    );
    expect(
      Math.max(COPILOT_APP_SETUP_TIMEOUT_MS, MODELING_TEST_TIMEOUT_MS)
    ).toBeLessThan(CLOUD_MINIMUM_REFRESHED_TOKEN_LIFETIME_MS);
  });

  it("keeps the harness setup when the host is named explicitly", async () => {
    const config = await loadConfig("harness");
    expect(config.globalSetup).toBe(chromiumConfig.globalSetup);
    expect(config.globalTimeout).toBe(CLOUD_SUITE_TIMEOUT_MS);
  });

  it("fails to load for an unknown host instead of running the wrong journey", async () => {
    await expect(loadConfig("chromium")).rejects.toThrow(CLOUD_CANVAS_HOST_ENV);
  });
});

describe("the cloud Playwright config for AWS", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function loadConfig(
    cloud: string,
    recipeStage = "",
    s3Case = "",
    forceDeleteCase = ""
  ): Promise<typeof cloudConfig> {
    vi.stubEnv(CLOUD_E2E_CLOUD_ENV, cloud);
    vi.stubEnv(AWS_RECIPE_STAGE_ENV, recipeStage);
    vi.stubEnv(AWS_S3_CASE_ENV, s3Case);
    vi.stubEnv(AWS_FORCE_DELETE_CASE_ENV, forceDeleteCase);
    vi.resetModules();
    return (await import("../../playwright.cloud.config.js")).default;
  }

  it("collects only the AWS journey, with its own budget and output", async () => {
    const config = await loadConfig("aws");
    expect(config.testMatch).toBe("**/aws-environment.cloud.spec.ts");
    expect(config.globalTimeout).toBe(
      awsSuiteTimeoutMs(resolveAwsJourneyProfile({}))
    );
    expect(config.outputDir).toBe("test-results/cloud-aws");
    expect(
      (config.reporter as [string, unknown][]).find(
        (entry) => entry[0] === "html"
      )?.[1]
    ).toMatchObject({
      outputFolder: path.join(packageRoot, "playwright-report-cloud-aws")
    });
    expect(config.retries).toBe(0);
    expect(config.workers).toBe(1);
    expect(config.globalSetup).toBe(chromiumConfig.globalSetup);
  });

  it.each([
    ["off", "off", "off", "baseline"],
    ["on", "off", "off", "recipes"],
    ["on", "on", "off", "s3-case"],
    ["on", "off", "on", "force-delete-case"]
  ] as const)(
    "takes the budget of the profile the run asks for (recipe stage %s, S3 case %s, force-delete case %s)",
    async (recipeStage, s3Case, forceDeleteCase, profile) => {
      const config = await loadConfig(
        "aws",
        recipeStage,
        s3Case,
        forceDeleteCase
      );
      expect(config.globalTimeout).toBe(awsSuiteTimeoutMs(profile));
      expect(config.timeout).toBe(
        Math.max(
          ...Object.values(awsStageTimeouts(profile)),
          AWS_HOOK_TIMEOUT_MS
        )
      );
      expect(config.timeout).toBeLessThan(
        CLOUD_MINIMUM_REFRESHED_TOKEN_LIFETIME_MS
      );
      expect(
        awsSuiteTimeoutMs(profile) - awsSerialTestTimeoutBudgetMs(profile)
      ).toBe(AWS_HOOK_TIMEOUT_MS);
    }
  );

  it("keeps the Azure budget whatever the AWS profile", async () => {
    const config = await loadConfig("azure", "on", "on");
    expect(config.globalTimeout).toBe(CLOUD_SUITE_TIMEOUT_MS);
  });

  it.each([
    ["true", "", "", AWS_RECIPE_STAGE_ENV],
    ["on", "yes", "", AWS_S3_CASE_ENV],
    ["off", "on", "", AWS_S3_CASE_ENV],
    ["on", "", "yes", AWS_FORCE_DELETE_CASE_ENV],
    ["off", "", "on", AWS_FORCE_DELETE_CASE_ENV],
    ["on", "on", "on", AWS_FORCE_DELETE_CASE_ENV]
  ])(
    "fails to load for recipe stage %j, S3 case %j, and force-delete case %j instead of running another profile",
    async (recipeStage, s3Case, forceDeleteCase, named) => {
      await expect(
        loadConfig("aws", recipeStage, s3Case, forceDeleteCase)
      ).rejects.toThrow(named);
    }
  );

  it("fails to load for an unknown cloud instead of running the wrong journey", async () => {
    await expect(loadConfig("gcp")).rejects.toThrow(CLOUD_E2E_CLOUD_ENV);
  });
});

describe("the cloud tier's file sets", () => {
  it("names every journey so this config, and only this config, collects it", async () => {
    const files = await readdir(path.join(packageRoot, "test", "e2e-cloud"));
    const specs = files.filter((file) => file.endsWith(".spec.ts"));
    expect(specs.sort()).toEqual([
      "aws-environment.cloud.spec.ts",
      "create-environment.cloud.spec.ts"
    ]);
    expect(specs.every((file) => file.endsWith(".cloud.spec.ts"))).toBe(true);
  });

  it("keeps the journey out of the Vitest run that has no credentials", () => {
    const include = vitestConfig.test?.include ?? [];
    expect(include).toContain("test/e2e-cloud/**/*.test.ts");
    expect(include.some((pattern) => pattern.includes(".spec.ts"))).toBe(false);
  });

  it("runs the cloud command and fixture boundary tests in the reliability tier", () => {
    expect(reliabilityConfig.test?.include).toContain(
      "test/e2e-cloud/support/{cloud-command-port,cloud-fixture}.test.ts"
    );
  });

  it("leaves the Chromium tier collecting only its own spec", () => {
    expect(chromiumConfig.testMatch).toBe("canvas-chromium.test.ts");
  });
});

describe("the cloud tier's package scripts", () => {
  it("resolves test:cloud to this config", async () => {
    const manifest = await packageManifest();
    expect(manifest.scripts["test:cloud"]).toBe(
      "playwright test --config playwright.cloud.config.ts"
    );
  });

  it("lints the new config, which the enumerated file list would otherwise skip", async () => {
    const manifest = await packageManifest();
    expect(manifest.scripts.lint).toContain("playwright.cloud.config.ts");
  });
});
