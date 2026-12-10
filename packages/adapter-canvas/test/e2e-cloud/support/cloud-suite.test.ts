import { describe, expect, it } from "vitest";
import {
  AWS_HOOK_TIMEOUT_MS,
  awsStageTimeouts,
  awsSuiteTimeoutMs
} from "./aws-timeout-budget.js";
import {
  CLOUD_E2E_CLOUD_ENV,
  resolveCloudE2ECloud,
  selectCloudSuite
} from "./cloud-suite.js";
import {
  CLOUD_SUITE_TIMEOUT_MS,
  COPILOT_APP_SUITE_TIMEOUT_MS
} from "./cloud-timeout-budget.js";

describe("resolveCloudE2ECloud", () => {
  it.each([
    [undefined, "azure"],
    ["", "azure"],
    ["  ", "azure"],
    ["azure", "azure"],
    [" AWS ", "aws"]
  ])("reads %j as %s", (value, cloud) => {
    expect(resolveCloudE2ECloud(value)).toBe(cloud);
  });

  it("refuses an unknown cloud rather than run the wrong journey", () => {
    expect(() => resolveCloudE2ECloud("gcp")).toThrow(
      `${CLOUD_E2E_CLOUD_ENV} must be one of azure, aws; got "gcp".`
    );
  });
});

describe("selectCloudSuite", () => {
  it("gives each cloud its own spec and output folders", () => {
    const azure = selectCloudSuite("azure", "harness", false);
    const aws = selectCloudSuite("aws", "harness", false);
    expect([azure.testMatch, aws.testMatch]).toEqual([
      "**/create-environment.cloud.spec.ts",
      "**/aws-environment.cloud.spec.ts"
    ]);
    expect(azure.outputDir).not.toBe(aws.outputDir);
    expect(azure.reportFolder).not.toBe(aws.reportFolder);
  });

  it("uses the host's budget for Azure, whether or not AWS has its recipe stage", () => {
    for (const recipeStage of [false, true]) {
      expect(
        selectCloudSuite("azure", "harness", recipeStage).globalTimeout
      ).toBe(CLOUD_SUITE_TIMEOUT_MS);
      expect(
        selectCloudSuite("azure", "copilot-app", recipeStage).globalTimeout
      ).toBe(COPILOT_APP_SUITE_TIMEOUT_MS);
    }
  });

  it.each([false, true])(
    "uses the AWS profile's budget with the recipe stage %s",
    (recipeStage) => {
      const aws = selectCloudSuite("aws", "harness", recipeStage);
      expect(aws.globalTimeout).toBe(awsSuiteTimeoutMs(recipeStage));
      expect(aws.timeout).toBe(
        Math.max(
          ...Object.values(awsStageTimeouts(recipeStage)),
          AWS_HOOK_TIMEOUT_MS
        )
      );
    }
  );

  it("gives the recipe stage more time than the nightly without it", () => {
    expect(
      selectCloudSuite("aws", "harness", true).globalTimeout
    ).toBeGreaterThan(selectCloudSuite("aws", "harness", false).globalTimeout);
  });
});
