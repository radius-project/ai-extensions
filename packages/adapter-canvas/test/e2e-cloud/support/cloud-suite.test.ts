import { describe, expect, it } from "vitest";
import {
  AWS_HOOK_TIMEOUT_MS,
  AWS_STAGE_TIMEOUTS_MS,
  AWS_SUITE_TIMEOUT_MS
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
    const azure = selectCloudSuite("azure", "harness");
    const aws = selectCloudSuite("aws", "harness");
    expect([azure.testMatch, aws.testMatch]).toEqual([
      "**/create-environment.cloud.spec.ts",
      "**/aws-environment.cloud.spec.ts"
    ]);
    expect(azure.outputDir).not.toBe(aws.outputDir);
    expect(azure.reportFolder).not.toBe(aws.reportFolder);
  });

  it("uses the AWS budget for AWS, whatever the host, and the host's for Azure", () => {
    expect(selectCloudSuite("aws", "harness").globalTimeout).toBe(
      AWS_SUITE_TIMEOUT_MS
    );
    expect(selectCloudSuite("azure", "harness").globalTimeout).toBe(
      CLOUD_SUITE_TIMEOUT_MS
    );
    expect(selectCloudSuite("azure", "copilot-app").globalTimeout).toBe(
      COPILOT_APP_SUITE_TIMEOUT_MS
    );
    expect(selectCloudSuite("aws", "harness").timeout).toBe(
      Math.max(...Object.values(AWS_STAGE_TIMEOUTS_MS), AWS_HOOK_TIMEOUT_MS)
    );
  });
});
