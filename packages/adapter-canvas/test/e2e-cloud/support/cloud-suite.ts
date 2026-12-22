// Selects which cloud's journey a Cloud E2E run drives, and the Playwright
// settings that go with it. One job runs both, one after the other, so each
// cloud has its own spec, its own time limits, and its own output folders,
// and the second run never erases the first one's traces.
//
// - "azure" (the default) runs create-environment.cloud.spec.ts.
// - "aws" runs aws-environment.cloud.spec.ts.
// - "gcp" runs gcp-environment.cloud.spec.ts, the GCP prototype's journey
//   against a self-hosted runner. No workflow selects it; run it by hand.
import {
  AWS_HOOK_TIMEOUT_MS,
  awsStageTimeouts,
  awsSuiteTimeoutMs
} from "./aws-timeout-budget.js";
import type { AwsJourneyProfile } from "./aws-journey-profile.js";
import {
  CLOUD_HOOK_TEARDOWN_HEADROOM_MS,
  CLOUD_SUITE_TIMEOUT_MS,
  COPILOT_APP_SUITE_TIMEOUT_MS,
  SERIAL_STAGE_TIMEOUTS_MS
} from "./cloud-timeout-budget.js";
import type { CloudCanvasHost } from "./cloud-canvas-host.js";

export const CLOUD_E2E_CLOUD_ENV = "RADIUS_CLOUD_E2E_CLOUD";

export const CLOUD_E2E_CLOUDS = ["azure", "aws", "gcp"] as const;

// The GCP journey's limits: one stage creates an environment or deploys on
// the self-hosted runner, which starts a control plane each run.
export const GCP_STAGE_TIMEOUT_MS = 30 * 60 * 1000;
export const GCP_SUITE_TIMEOUT_MS = 120 * 60 * 1000;

export type CloudE2ECloud = (typeof CLOUD_E2E_CLOUDS)[number];

export interface CloudSuite {
  readonly cloud: CloudE2ECloud;
  readonly testMatch: string;
  // Playwright's per-test default, which also bounds each hook. Every stage
  // sets its own limit.
  readonly timeout: number;
  readonly globalTimeout: number;
  readonly outputDir: string;
  readonly reportFolder: string;
}

function isCloud(value: string): value is CloudE2ECloud {
  return (CLOUD_E2E_CLOUDS as readonly string[]).includes(value);
}

/**
 * Reads the cloud from its environment value. An unset or blank value
 * selects Azure. An unknown value fails, so a typo can't run the wrong cloud.
 */
export function resolveCloudE2ECloud(value: string | undefined): CloudE2ECloud {
  const normalized = value?.trim().toLowerCase() ?? "";
  if (normalized === "") return "azure";
  if (isCloud(normalized)) return normalized;
  throw new Error(
    `${CLOUD_E2E_CLOUD_ENV} must be one of ${CLOUD_E2E_CLOUDS.join(", ")}; got "${value ?? ""}".`
  );
}

/**
 * The spec, time limits, and output folders for one cloud on one host. The
 * AWS limits depend on the run's journey profile
 * (support/aws-journey-profile.ts); Azure ignores it.
 */
export function selectCloudSuite(
  cloud: CloudE2ECloud,
  host: CloudCanvasHost,
  awsProfile: AwsJourneyProfile
): CloudSuite {
  if (cloud === "gcp") {
    return {
      cloud,
      testMatch: "**/gcp-environment.cloud.spec.ts",
      timeout: GCP_STAGE_TIMEOUT_MS,
      globalTimeout: GCP_SUITE_TIMEOUT_MS,
      outputDir: "test-results/cloud-gcp",
      reportFolder: "playwright-report-cloud-gcp"
    };
  }
  if (cloud === "aws") {
    return {
      cloud,
      testMatch: "**/aws-environment.cloud.spec.ts",
      timeout: Math.max(
        ...Object.values(awsStageTimeouts(awsProfile)),
        AWS_HOOK_TIMEOUT_MS
      ),
      globalTimeout: awsSuiteTimeoutMs(awsProfile),
      outputDir: "test-results/cloud-aws",
      reportFolder: "playwright-report-cloud-aws"
    };
  }
  return {
    cloud,
    testMatch: "**/create-environment.cloud.spec.ts",
    timeout: Math.max(
      ...Object.values(SERIAL_STAGE_TIMEOUTS_MS),
      CLOUD_HOOK_TEARDOWN_HEADROOM_MS
    ),
    globalTimeout:
      host === "copilot-app" ?
        COPILOT_APP_SUITE_TIMEOUT_MS
      : CLOUD_SUITE_TIMEOUT_MS,
    outputDir: "test-results/cloud",
    reportFolder: "playwright-report-cloud"
  };
}
