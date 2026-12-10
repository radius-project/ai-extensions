import { describe, expect, it } from "vitest";
import {
  AWS_APP_DELETE_TIMEOUT_MS,
  AWS_CONNECTION_CHECK_SERVICES,
  AWS_HOOK_TIMEOUT_MS,
  AWS_NODE_GROUP_START_TIMEOUT_MS,
  AWS_PROBE_CONNECT_TIMEOUT_SECONDS,
  AWS_PROBE_RUN_TIMEOUT_MS,
  AWS_PROBE_START_TIMEOUT_MS,
  AWS_SERIAL_TEST_TIMEOUT_BUDGET_MS,
  AWS_SETTLE_MS,
  AWS_STAGE_TIMEOUTS_MS,
  AWS_SUITE_TIMEOUT_MS,
  AWS_TEARDOWN_RUN_WAIT_MS
} from "./aws-timeout-budget.js";
import { CLOUD_INSTALLATION_TOKEN_LIFETIME_MS } from "./cloud-timeout-budget.js";

describe("AWS Cloud E2E time budget", () => {
  it("has a limit for the nine stages and the token check, and they fit the AWS suite with its teardown", () => {
    expect(Object.keys(AWS_STAGE_TIMEOUTS_MS)).toHaveLength(10);
    expect(AWS_SERIAL_TEST_TIMEOUT_BUDGET_MS).toBe(
      Object.values(AWS_STAGE_TIMEOUTS_MS).reduce((sum, item) => sum + item, 0)
    );
    expect(AWS_SUITE_TIMEOUT_MS).toBe(
      AWS_SERIAL_TEST_TIMEOUT_BUDGET_MS + AWS_HOOK_TIMEOUT_MS
    );
    // The design's AWS share of the 360-minute job on the harness.
    expect(AWS_SUITE_TIMEOUT_MS).toBeLessThanOrEqual(180 * 60_000);
  });

  it("lets teardown wait out a whole app delete and still release inside its hook", () => {
    // An app delete took 12.2 minutes at most.
    expect(AWS_TEARDOWN_RUN_WAIT_MS).toBeGreaterThan(12.2 * 60_000);
    expect(AWS_TEARDOWN_RUN_WAIT_MS + 5 * 60_000).toBeLessThanOrEqual(
      AWS_HOOK_TIMEOUT_MS
    );
  });

  it("keeps each stage inside one GitHub App token's lifetime", () => {
    for (const limit of Object.values(AWS_STAGE_TIMEOUTS_MS))
      expect(limit).toBeLessThanOrEqual(CLOUD_INSTALLATION_TOKEN_LIFETIME_MS);
  });

  it("fits the app delete workflow and the snapshot checks in the app delete stage", () => {
    expect(AWS_APP_DELETE_TIMEOUT_MS).toBeLessThan(
      AWS_STAGE_TIMEOUTS_MS.deleteApplication
    );
  });

  it("fits the node group start and the preflight's settle wait in the preflight stage", () => {
    expect(AWS_NODE_GROUP_START_TIMEOUT_MS + AWS_SETTLE_MS).toBeLessThan(
      AWS_STAGE_TIMEOUTS_MS.preflight
    );
  });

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
