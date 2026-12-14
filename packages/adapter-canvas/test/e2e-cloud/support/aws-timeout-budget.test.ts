import { describe, expect, it } from "vitest";
import { PROBE_POOL_CAPS } from "./aws-connection-probe.js";
import {
  AWS_JOURNEY_PROFILES,
  awsRunsFailedDeploy
} from "./aws-journey-profile.js";
import {
  AWS_APP_DELETE_TIMEOUT_MS,
  AWS_BLOCKED_APP_DELETE_TIMEOUT_MS,
  AWS_CONNECTION_CHECK_SERVICES,
  AWS_FAILED_DEPLOY_TIMEOUTS_MS,
  AWS_HOOK_TIMEOUT_MS,
  AWS_IAM_PROBE_RUN_TIMEOUT_MS,
  AWS_NODE_GROUP_START_TIMEOUT_MS,
  AWS_PROBE_CONNECT_TIMEOUT_SECONDS,
  AWS_PROBE_RUN_TIMEOUT_MS,
  AWS_PROBE_START_TIMEOUT_MS,
  AWS_RECIPE_APP_DELETE_TIMEOUT_MS,
  AWS_RECIPE_STAGE_TIMEOUTS_MS,
  AWS_RETRIED_APP_DELETE_TIMEOUT_MS,
  AWS_S3_CASE_TIMEOUTS_MS,
  AWS_SETTLE_MS,
  AWS_STAGE_TIMEOUTS_MS,
  AWS_TEARDOWN_RUN_WAIT_MS,
  awsAppDeleteTimeoutMs,
  awsSerialTestTimeoutBudgetMs,
  awsStageTimeouts,
  awsSuiteTimeoutMs
} from "./aws-timeout-budget.js";
import { CLOUD_INSTALLATION_TOKEN_LIFETIME_MS } from "./cloud-timeout-budget.js";

const MINUTE_MS = 60_000;

describe("AWS Cloud E2E time budget", () => {
  it("selects each profile's stage limits", () => {
    expect(awsStageTimeouts("baseline")).toBe(AWS_STAGE_TIMEOUTS_MS);
    expect(awsStageTimeouts("recipes")).toBe(AWS_RECIPE_STAGE_TIMEOUTS_MS);
    expect(awsStageTimeouts("s3-case")).toBe(AWS_S3_CASE_TIMEOUTS_MS);
  });

  it("has the same stages with and without the recipe stage, and in the S3 case drops the failed deploy and adds the blocked delete", () => {
    const stages = Object.keys(AWS_STAGE_TIMEOUTS_MS);
    expect(stages).toHaveLength(12);
    expect(Object.keys(AWS_RECIPE_STAGE_TIMEOUTS_MS)).toEqual(stages);
    const failedDeploy = Object.keys(AWS_FAILED_DEPLOY_TIMEOUTS_MS);
    const withoutFailedDeploy = stages.filter(
      (stage) => !failedDeploy.includes(stage)
    );
    expect(Object.keys(AWS_S3_CASE_TIMEOUTS_MS)).toEqual([
      ...withoutFailedDeploy.slice(
        0,
        withoutFailedDeploy.indexOf("deleteApplication")
      ),
      "deleteBlockedByBucket",
      ...withoutFailedDeploy.slice(
        withoutFailedDeploy.indexOf("deleteApplication")
      )
    ]);
  });

  it.each(AWS_JOURNEY_PROFILES)(
    "counts the failed-deploy stages in the %s limits only when it runs them, right after the second environment",
    (profile) => {
      const limits = awsStageTimeouts(profile);
      const stages = Object.keys(limits);
      const failedDeploy = Object.keys(AWS_FAILED_DEPLOY_TIMEOUTS_MS);
      if (!awsRunsFailedDeploy(profile)) {
        expect(stages.filter((stage) => failedDeploy.includes(stage))).toEqual(
          []
        );
        return;
      }
      const after = stages.indexOf("createSecondEnvironment") + 1;
      expect(stages.slice(after, after + failedDeploy.length)).toEqual(
        failedDeploy
      );
      expect(limits).toMatchObject(AWS_FAILED_DEPLOY_TIMEOUTS_MS);
    }
  );

  it.each(AWS_JOURNEY_PROFILES)(
    "sums the %s stages and the teardown into the suite, within the design's AWS share",
    (profile) => {
      const stages = Object.values(awsStageTimeouts(profile));
      expect(awsSerialTestTimeoutBudgetMs(profile)).toBe(
        stages.reduce((sum, item) => sum + item, 0)
      );
      expect(awsSuiteTimeoutMs(profile)).toBe(
        awsSerialTestTimeoutBudgetMs(profile) + AWS_HOOK_TIMEOUT_MS
      );
      // The design's AWS share of the 360-minute job on the harness.
      expect(awsSuiteTimeoutMs(profile)).toBeLessThanOrEqual(200 * MINUTE_MS);
    }
  );

  it("lets teardown wait out a whole app delete and still release inside its hook", () => {
    // An app delete took 12.2 minutes at most.
    expect(AWS_TEARDOWN_RUN_WAIT_MS).toBeGreaterThan(12.2 * 60_000);
    expect(AWS_TEARDOWN_RUN_WAIT_MS + 5 * 60_000).toBeLessThanOrEqual(
      AWS_HOOK_TIMEOUT_MS
    );
  });

  it.each(AWS_JOURNEY_PROFILES)(
    "keeps each %s stage inside one GitHub App token's lifetime",
    (profile) => {
      for (const limit of Object.values(awsStageTimeouts(profile)))
        expect(limit).toBeLessThanOrEqual(CLOUD_INSTALLATION_TOKEN_LIFETIME_MS);
    }
  );

  it.each([
    ["baseline", AWS_APP_DELETE_TIMEOUT_MS, AWS_STAGE_TIMEOUTS_MS],
    ["recipes", AWS_RECIPE_APP_DELETE_TIMEOUT_MS, AWS_RECIPE_STAGE_TIMEOUTS_MS],
    ["s3-case", AWS_RETRIED_APP_DELETE_TIMEOUT_MS, AWS_S3_CASE_TIMEOUTS_MS]
  ] as const)(
    "fits the %s app delete workflow and the snapshot checks in the app delete stage",
    (profile, workflow, stages) => {
      expect(awsAppDeleteTimeoutMs(profile)).toBe(workflow);
      expect(workflow).toBeLessThan(stages.deleteApplication);
    }
  );

  it("waits out OpenSearch's 16-minute delete and the workflow's start in the recipe stage's app delete", () => {
    expect(AWS_RECIPE_APP_DELETE_TIMEOUT_MS).toBeGreaterThanOrEqual(
      20 * MINUTE_MS
    );
  });

  it("lets the S3 case's blocked delete outlast Radius's retries and still check and empty the bucket", () => {
    // The blocked delete's workflow took 47.0 minutes in run 48949511319.
    // The wait gives it 5 minutes more, and the stage keeps 3 after it for
    // the Retry Delete check (up to 2) and the bucket's reads.
    expect(AWS_BLOCKED_APP_DELETE_TIMEOUT_MS).toBeGreaterThanOrEqual(
      52 * MINUTE_MS
    );
    expect(
      AWS_S3_CASE_TIMEOUTS_MS.deleteBlockedByBucket -
        AWS_BLOCKED_APP_DELETE_TIMEOUT_MS
    ).toBeGreaterThanOrEqual(3 * MINUTE_MS);
  });

  it.each(AWS_JOURNEY_PROFILES)(
    "fits the node group start and the preflight's settle wait in the %s preflight stage",
    (profile) => {
      expect(AWS_NODE_GROUP_START_TIMEOUT_MS + AWS_SETTLE_MS).toBeLessThan(
        awsStageTimeouts(profile).preflight
      );
    }
  );

  // The longest a pool's probes can take. A Job starts as soon as one of the
  // pool's slots is free, so the i-th Job starts within floor(i / cap) of the
  // longest Job's time, and the last one ends within ceil(n / cap) of it.
  function poolMs(jobsMs: readonly number[], cap: number): number {
    return jobsMs.length === 0 ?
        0
      : Math.ceil(jobsMs.length / cap) * Math.max(...jobsMs);
  }
  const TCP_PROBE_MS = AWS_PROBE_START_TIMEOUT_MS + AWS_PROBE_RUN_TIMEOUT_MS;
  const AWS_PROBE_MS =
    AWS_PROBE_START_TIMEOUT_MS + AWS_IAM_PROBE_RUN_TIMEOUT_MS;

  it("gives each probe's connect less than its run time", () => {
    expect(AWS_PROBE_CONNECT_TIMEOUT_SECONDS * 1000).toBeLessThan(
      AWS_PROBE_RUN_TIMEOUT_MS
    );
  });

  it.each([
    // The baseline's two MySQL databases, without the app role probes.
    ["baseline", AWS_CONNECTION_CHECK_SERVICES, 0],
    // MySQL x2, PostgreSQL, SQL Server, Redis, MongoDB, RabbitMQ, and Search,
    // plus the app role and deny-all Jobs on the default pool.
    ["recipes", 8, 2],
    ["s3-case", 8, 2]
  ] as const)(
    "fits the %s connection check's waves of probes, at most the cap on each pool",
    (profile, services, awsJobs) => {
      const tcp = Array.from({ length: services }, () => TCP_PROBE_MS);
      const longest = Math.max(
        poolMs(
          [...tcp, ...Array.from({ length: awsJobs }, () => AWS_PROBE_MS)],
          PROBE_POOL_CAPS.default
        ),
        poolMs(tcp, PROBE_POOL_CAPS.isolated)
      );
      // A minute is left for the deletes and the reads around the probes.
      expect(longest + MINUTE_MS).toBeLessThanOrEqual(
        awsStageTimeouts(profile).connectionCheck
      );
    }
  );
});
