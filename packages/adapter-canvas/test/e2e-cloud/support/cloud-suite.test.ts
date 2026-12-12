import { describe, expect, it } from "vitest";
import { AWS_JOURNEY_PROFILES } from "./aws-journey-profile.js";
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
    const azure = selectCloudSuite("azure", "harness", "baseline");
    const aws = selectCloudSuite("aws", "harness", "baseline");
    expect([azure.testMatch, aws.testMatch]).toEqual([
      "**/create-environment.cloud.spec.ts",
      "**/aws-environment.cloud.spec.ts"
    ]);
    expect(azure.outputDir).not.toBe(aws.outputDir);
    expect(azure.reportFolder).not.toBe(aws.reportFolder);
  });

  it.each(AWS_JOURNEY_PROFILES)(
    "uses the host's budget for Azure, whatever the AWS profile (%s)",
    (profile) => {
      expect(selectCloudSuite("azure", "harness", profile).globalTimeout).toBe(
        CLOUD_SUITE_TIMEOUT_MS
      );
      expect(
        selectCloudSuite("azure", "copilot-app", profile).globalTimeout
      ).toBe(COPILOT_APP_SUITE_TIMEOUT_MS);
    }
  );

  it.each(AWS_JOURNEY_PROFILES)(
    "uses the AWS budget of the %s profile",
    (profile) => {
      const aws = selectCloudSuite("aws", "harness", profile);
      expect(aws.globalTimeout).toBe(awsSuiteTimeoutMs(profile));
      expect(aws.timeout).toBe(
        Math.max(
          ...Object.values(awsStageTimeouts(profile)),
          AWS_HOOK_TIMEOUT_MS
        )
      );
    }
  );
});
