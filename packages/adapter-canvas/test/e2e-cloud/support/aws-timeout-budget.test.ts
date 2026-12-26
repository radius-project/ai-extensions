import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PROBE_POOL_CAPS } from "./aws-connection-probe.js";
import {
  AWS_JOURNEY_PROFILES,
  awsRunsFailedDeploy,
  awsRunsFixedRedeploy,
  awsRunsForceDelete
} from "./aws-journey-profile.js";
import {
  AWS_BLOCKED_DELETE_STAGE_MEASURED_MS,
  AWS_CONNECTION_CHECK_SERVICES,
  AWS_FAILED_DEPLOY_TIMEOUTS_MS,
  AWS_FIXED_REDEPLOY_TIMEOUTS_MS,
  AWS_FORCE_DELETE_CASE_TIMEOUTS_MS,
  AWS_FORCE_DELETE_TIMEOUTS_MS,
  AWS_HOOK_TIMEOUT_MS,
  AWS_IAM_PROBE_RUN_TIMEOUT_MS,
  AWS_NODE_GROUP_START_TIMEOUT_MS,
  AWS_PROBE_CONNECT_TIMEOUT_SECONDS,
  AWS_PROBE_RUN_TIMEOUT_MS,
  AWS_PROBE_START_TIMEOUT_MS,
  AWS_RECIPE_STAGE_TIMEOUTS_MS,
  AWS_S3_CASE_TIMEOUTS_MS,
  AWS_SETTLE_MS,
  AWS_STAGE_TIMEOUTS_MS,
  AWS_TEARDOWN_RUN_WAIT_MS,
  AWS_WAITS,
  awsAppDeleteTimeoutMs,
  awsDeployWaitMs,
  awsSerialTestTimeoutBudgetMs,
  awsStageTimeouts,
  awsSuiteTimeoutMs,
  awsWaitingStages,
  type AwsMeasuredLimit
} from "./aws-timeout-budget.js";
import { CLOUD_MINIMUM_REFRESHED_TOKEN_LIFETIME_MS } from "./cloud-timeout-budget.js";

const MINUTE_MS = 60_000;

describe("AWS Cloud E2E time budget", () => {
  it("selects each profile's stage limits", () => {
    expect(awsStageTimeouts("baseline")).toBe(AWS_STAGE_TIMEOUTS_MS);
    expect(awsStageTimeouts("recipes")).toBe(AWS_RECIPE_STAGE_TIMEOUTS_MS);
    expect(awsStageTimeouts("s3-case")).toBe(AWS_S3_CASE_TIMEOUTS_MS);
    expect(awsStageTimeouts("force-delete-case")).toBe(
      AWS_FORCE_DELETE_CASE_TIMEOUTS_MS
    );
  });

  const FAILED_DEPLOY = Object.keys(AWS_FAILED_DEPLOY_TIMEOUTS_MS);
  const FIXED_REDEPLOY = Object.keys(AWS_FIXED_REDEPLOY_TIMEOUTS_MS);
  const FORCE_DELETE = Object.keys(AWS_FORCE_DELETE_TIMEOUTS_MS);

  it("has the same stages with and without the recipe stage, and in the S3 case drops the failed deploy and its recovery and adds the blocked delete", () => {
    const stages = Object.keys(AWS_STAGE_TIMEOUTS_MS);
    expect(stages).toHaveLength(12);
    expect(Object.keys(AWS_RECIPE_STAGE_TIMEOUTS_MS)).toEqual(stages);
    const withoutFailedDeploy = stages.filter(
      (stage) => ![...FAILED_DEPLOY, ...FIXED_REDEPLOY].includes(stage)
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

  it("has the recipe stage's stages in the force-delete case, with the refused and forced deletes in place of the fixed redeploy", () => {
    expect(Object.keys(AWS_FORCE_DELETE_CASE_TIMEOUTS_MS)).toEqual(
      Object.keys(AWS_RECIPE_STAGE_TIMEOUTS_MS).flatMap((stage) =>
        FIXED_REDEPLOY.includes(stage) ? FORCE_DELETE : [stage]
      )
    );
  });

  it.each(AWS_JOURNEY_PROFILES)(
    "counts the failed deploy and its one recovery in the %s limits only when it runs them, right after the second environment",
    (profile) => {
      const limits = awsStageTimeouts(profile);
      const stages = Object.keys(limits);
      const optional = [...FAILED_DEPLOY, ...FIXED_REDEPLOY, ...FORCE_DELETE];
      const expected = [
        ...(awsRunsFailedDeploy(profile) ? FAILED_DEPLOY : []),
        ...(awsRunsFixedRedeploy(profile) ? FIXED_REDEPLOY : []),
        ...(awsRunsForceDelete(profile) ? FORCE_DELETE : [])
      ];
      expect(stages.filter((stage) => optional.includes(stage))).toEqual(
        expected
      );
      const after = stages.indexOf("createSecondEnvironment") + 1;
      expect(stages.slice(after, after + expected.length)).toEqual(expected);
      if (awsRunsFailedDeploy(profile))
        expect(limits).toMatchObject(AWS_FAILED_DEPLOY_TIMEOUTS_MS);
      if (awsRunsFixedRedeploy(profile))
        expect(limits).toMatchObject(AWS_FIXED_REDEPLOY_TIMEOUTS_MS);
      if (awsRunsForceDelete(profile))
        expect(limits).toMatchObject(AWS_FORCE_DELETE_TIMEOUTS_MS);
    }
  );

  it("costs the force-delete case no more than the recipe stage, so the job's worst case doesn't grow", () => {
    expect(
      awsSerialTestTimeoutBudgetMs("force-delete-case")
    ).toBeLessThanOrEqual(awsSerialTestTimeoutBudgetMs("recipes"));
  });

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
      expect(awsSuiteTimeoutMs(profile)).toBeLessThanOrEqual(208 * MINUTE_MS);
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
    "keeps each %s stage inside one refreshed GitHub App token's lifetime",
    (profile) => {
      for (const limit of Object.values(awsStageTimeouts(profile)))
        expect(limit).toBeLessThanOrEqual(
          CLOUD_MINIMUM_REFRESHED_TOKEN_LIFETIME_MS
        );
    }
  );

  // Each stage that waits on an operation, in every profile.
  const WAITING_STAGES = AWS_JOURNEY_PROFILES.flatMap((profile) =>
    Object.entries(awsWaitingStages(profile)).map(
      ([stage, plan]) => [profile, stage, plan] as const
    )
  );
  // A limit must cover its longest measured time this many times over.
  const MARGIN = 1.4;
  const expectMargin = (name: string, timed: AwsMeasuredLimit) => {
    expect(timed.ms % MINUTE_MS, `${name} is whole minutes`).toBe(0);
    expect(timed.ms, `${name} is at least a minute`).toBeGreaterThanOrEqual(
      MINUTE_MS
    );
    expect(
      timed.ms,
      `${name} is at least ${MARGIN} times its measured ${timed.measuredMs / MINUTE_MS} minutes`
    ).toBeGreaterThanOrEqual(MARGIN * timed.measuredMs);
  };

  it.each(WAITING_STAGES)(
    "gives the %s %s stage exactly its waits plus its reserve",
    (profile, stage, plan) => {
      const limits: Readonly<Record<string, number>> =
        awsStageTimeouts(profile);
      const waits = Object.values(plan.waits).reduce(
        (total, wait) => total + wait.ms,
        0
      );
      expect(limits[stage]).toBe(waits + plan.reserve.ms);
    }
  );

  it.each(WAITING_STAGES)(
    "gives each wait in the %s %s stage, and the rest of the stage, 1.4 times its longest measured time",
    (profile, stage, plan) => {
      expectMargin(`${profile} ${stage}'s reserve`, plan.reserve);
      for (const [name, wait] of Object.entries(plan.waits))
        // The blocked delete is checked on its own below.
        if (wait !== AWS_WAITS.blockedAppDelete)
          expectMargin(`${profile} ${stage}'s ${name} wait`, wait);
    }
  );

  it("passes each stage's named wait, never its limit less a fixed reserve", () => {
    const spec = readFileSync(
      new URL("../aws-environment.cloud.spec.ts", import.meta.url),
      "utf8"
    );
    expect(spec).not.toMatch(/(timeouts|_TIMEOUTS_MS)\.\w+\s*-/);
  });

  it.each(AWS_JOURNEY_PROFILES)(
    "has the %s deploy and app delete stages wait for their own operations",
    (profile) => {
      const stages = awsWaitingStages(profile);
      expect(awsDeployWaitMs(profile)).toBe(stages.deploy?.waits.deploy?.ms);
      expect(awsAppDeleteTimeoutMs(profile)).toBe(
        stages.deleteApplication?.waits.delete?.ms
      );
    }
  );

  it("gives the S3 case's blocked delete 8 minutes over its measured time instead, since 1.4 times can't fit a refreshed token", () => {
    const stage = AWS_S3_CASE_TIMEOUTS_MS.deleteBlockedByBucket;
    const wait = AWS_WAITS.blockedAppDelete;
    expect(MARGIN * AWS_BLOCKED_DELETE_STAGE_MEASURED_MS).toBeGreaterThan(
      CLOUD_MINIMUM_REFRESHED_TOKEN_LIFETIME_MS
    );
    expect(stage).toBeGreaterThanOrEqual(
      AWS_BLOCKED_DELETE_STAGE_MEASURED_MS + 8 * MINUTE_MS
    );
    expect(stage).toBeLessThan(CLOUD_MINIMUM_REFRESHED_TOKEN_LIFETIME_MS);
    // The wait still outlasts the workflow, Radius's retries and all.
    expect(wait.ms).toBeGreaterThan(wait.measuredMs + 5 * MINUTE_MS);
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
    ["s3-case", 8, 2],
    ["force-delete-case", 8, 2]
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
