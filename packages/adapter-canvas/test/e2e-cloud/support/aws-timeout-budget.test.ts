import { describe, expect, it } from "vitest";
import {
  AWS_APP_DELETE_TIMEOUT_MS,
  AWS_BLOCKED_APP_DELETE_TIMEOUT_MS,
  AWS_CONNECTION_CHECK_SERVICES,
  AWS_HOOK_TIMEOUT_MS,
  AWS_NODE_GROUP_START_TIMEOUT_MS,
  AWS_PROBE_CONNECT_TIMEOUT_SECONDS,
  AWS_PROBE_RUN_TIMEOUT_MS,
  AWS_PROBE_START_TIMEOUT_MS,
  AWS_RECIPE_STAGE_TIMEOUTS_MS,
  AWS_RETRIED_APP_DELETE_TIMEOUT_MS,
  AWS_SETTLE_MS,
  AWS_STAGE_TIMEOUTS_MS,
  AWS_TEARDOWN_RUN_WAIT_MS,
  awsSerialTestTimeoutBudgetMs,
  awsStageTimeouts,
  awsSuiteTimeoutMs
} from "./aws-timeout-budget.js";
import { CLOUD_INSTALLATION_TOKEN_LIFETIME_MS } from "./cloud-timeout-budget.js";

const MINUTE_MS = 60_000;

describe("AWS Cloud E2E time budget", () => {
  it("selects each profile's stage limits", () => {
    expect(awsStageTimeouts(false)).toBe(AWS_STAGE_TIMEOUTS_MS);
    expect(awsStageTimeouts(true)).toBe(AWS_RECIPE_STAGE_TIMEOUTS_MS);
  });

  it("has a limit for the nine stages and the token check, plus the blocked delete with the recipe stage", () => {
    expect(Object.keys(AWS_STAGE_TIMEOUTS_MS)).toHaveLength(10);
    expect(Object.keys(AWS_RECIPE_STAGE_TIMEOUTS_MS)).toEqual([
      "preflight",
      "createMainEnvironment",
      "createSecondEnvironment",
      "deploy",
      "connectionCheck",
      "deleteBlockedByBucket",
      "deleteApplication",
      "deleteSecondEnvironment",
      "deleteMainEnvironment",
      "leftovers",
      "tokenRefresh"
    ]);
  });

  it.each([false, true])(
    "sums the stages and the teardown into the suite with the recipe stage %s, within the design's AWS share",
    (recipeStage) => {
      const stages = Object.values(awsStageTimeouts(recipeStage));
      expect(awsSerialTestTimeoutBudgetMs(recipeStage)).toBe(
        stages.reduce((sum, item) => sum + item, 0)
      );
      expect(awsSuiteTimeoutMs(recipeStage)).toBe(
        awsSerialTestTimeoutBudgetMs(recipeStage) + AWS_HOOK_TIMEOUT_MS
      );
      // The design's AWS share of the 360-minute job on the harness.
      expect(awsSuiteTimeoutMs(recipeStage)).toBeLessThanOrEqual(
        200 * MINUTE_MS
      );
    }
  );

  it("lets teardown wait out a whole app delete and still release inside its hook", () => {
    // An app delete took 12.2 minutes at most.
    expect(AWS_TEARDOWN_RUN_WAIT_MS).toBeGreaterThan(12.2 * 60_000);
    expect(AWS_TEARDOWN_RUN_WAIT_MS + 5 * 60_000).toBeLessThanOrEqual(
      AWS_HOOK_TIMEOUT_MS
    );
  });

  it.each([false, true])(
    "keeps each stage inside one GitHub App token's lifetime with the recipe stage %s",
    (recipeStage) => {
      for (const limit of Object.values(awsStageTimeouts(recipeStage)))
        expect(limit).toBeLessThanOrEqual(CLOUD_INSTALLATION_TOKEN_LIFETIME_MS);
    }
  );

  it("fits the app delete workflow and the snapshot checks in the app delete stage", () => {
    expect(AWS_APP_DELETE_TIMEOUT_MS).toBeLessThan(
      AWS_STAGE_TIMEOUTS_MS.deleteApplication
    );
    expect(AWS_RETRIED_APP_DELETE_TIMEOUT_MS).toBeLessThan(
      AWS_RECIPE_STAGE_TIMEOUTS_MS.deleteApplication
    );
  });

  it("lets the blocked delete outlast Radius's retries and still check and empty the bucket", () => {
    // 21 attempts took 41 minutes, and the workflow needs about 4 to start
    // and save its state.
    expect(AWS_BLOCKED_APP_DELETE_TIMEOUT_MS).toBeGreaterThanOrEqual(
      45 * MINUTE_MS
    );
    expect(AWS_BLOCKED_APP_DELETE_TIMEOUT_MS).toBeLessThan(
      AWS_RECIPE_STAGE_TIMEOUTS_MS.deleteBlockedByBucket
    );
  });

  it.each([false, true])(
    "fits the node group start and the preflight's settle wait in the preflight stage with the recipe stage %s",
    (recipeStage) => {
      expect(AWS_NODE_GROUP_START_TIMEOUT_MS + AWS_SETTLE_MS).toBeLessThan(
        awsStageTimeouts(recipeStage).preflight
      );
    }
  );

  it("fits a default and an isolated probe for each service in the connection check", () => {
    expect(AWS_PROBE_CONNECT_TIMEOUT_SECONDS * 1000).toBeLessThan(
      AWS_PROBE_RUN_TIMEOUT_MS
    );
    expect(
      AWS_CONNECTION_CHECK_SERVICES *
        2 *
        (AWS_PROBE_START_TIMEOUT_MS + AWS_PROBE_RUN_TIMEOUT_MS)
    ).toBeLessThanOrEqual(AWS_STAGE_TIMEOUTS_MS.connectionCheck);
  });
});
