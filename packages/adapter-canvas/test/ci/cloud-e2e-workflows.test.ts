// The safety contract of the two Cloud E2E workflow files.
//
// These workflows cannot run yet - the identity, secrets, and variables they
// need are still outstanding - so there is no green run to point at. What can
// be proved without executing them is that the
// files say what they are supposed to say, and every property asserted here is
// one whose absence would be either dangerous or silently inert:
//
//   Dangerous: a `pull_request_target` trigger would hand fork-authored code an
//   Azure identity; a missing repository guard would let a fork spend our
//   subscription quota; a floating action tag would let an upstream compromise
//   reach a job holding cloud credentials; an untagged resource-group sweep
//   would delete something the suite did not create.
//
//   Silently inert: a workflow that never invokes `test:cloud`, or never sets
//   the environment variable that switches the suite on, still reports success.
//
// The timeout ordering deserves its own note. Both sides of that inequality are
// derived - the Playwright timeout from the config module, the job timeout from
// the parsed YAML - so the invariant holds if either number changes, which is
// the point of asserting it at all.
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import cloudConfig from "../../playwright.cloud.config.js";
import { redactCredentials } from "../../src/credential-redaction.js";
import {
  CLOUD_CANVAS_HOSTS,
  type CloudCanvasHost
} from "../e2e-cloud/support/cloud-canvas-host.js";
import {
  selectCloudSuite,
  type CloudE2ECloud
} from "../e2e-cloud/support/cloud-suite.js";
import { COPILOT_APP_DEFAULT_CDP_PORT } from "../e2e-cloud/support/copilot-app-cdp.js";
import { resolveAwsCleanupConfig } from "../e2e-cloud/support/aws-cloud-cleanup.js";
import { AWS_CLEANUP_APP_TOKEN_PERMISSIONS } from "../e2e-cloud/support/aws-cloud-cleanup-ports.js";
import { AWS_JOURNEY_VARIABLES } from "../e2e-cloud/support/aws-environment-journey.js";
import {
  AWS_FORCE_DELETE_CASE_ENV,
  AWS_JOURNEY_PROFILES,
  AWS_RECIPE_STAGE_ENV,
  AWS_S3_CASE_ENV,
  resolveAwsJourneyProfile
} from "../e2e-cloud/support/aws-journey-profile.js";
import {
  AWS_ENVIRONMENT_NAME_PREFIX,
  ENVIRONMENT_NAME_PREFIX,
  RESOURCE_GROUP_PREFIX
} from "../e2e-cloud/support/fixture-repository.js";
import { RADIUS_CLEANUP_KINDS } from "../e2e-cloud/support/radius-workload-kinds.js";
import { FakeKubernetes } from "../support/aws/fake-kubernetes.js";
import {
  CLUSTER,
  FIXTURE_APP,
  FIXTURE_NAMESPACE,
  addDefaultServiceAccount,
  addStaleWorkloads,
  runScript,
  shellPrelude,
  startRadiusBackgroundDelete
} from "../support/azure-cleanup-cluster.js";
import { requireStepBash } from "../support/bash.js";
import { FakeKubectl, startFakeKubectl } from "../support/fake-kubectl.js";
import {
  evaluateWorkflowValue,
  type ExpressionContext
} from "../support/github-expression.js";

const REPOSITORY_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../.."
);
const RUN_WORKFLOW = "cloud-e2e.yml";
const CLEANUP_WORKFLOW = "cloud-e2e-cleanup.yml";
const GUARD = "github.repository == 'radius-project/ai-extensions'";

interface WorkflowStep {
  readonly name?: string;
  readonly id?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly if?: string;
  readonly shell?: string;
  readonly "continue-on-error"?: boolean;
  readonly "timeout-minutes"?: number;
  readonly "working-directory"?: string;
  readonly env?: Record<string, string>;
  readonly with?: Record<string, unknown>;
}

interface WorkflowJob {
  readonly if?: string;
  readonly needs?: string | readonly string[];
  readonly outputs?: Record<string, string>;
  readonly "runs-on"?: string;
  readonly "timeout-minutes"?: number;
  readonly permissions?: Record<string, string>;
  readonly env?: Record<string, string>;
  readonly steps?: readonly WorkflowStep[];
}

interface Workflow {
  readonly "run-name"?: string;
  readonly on?: Record<string, unknown>;
  readonly permissions?: Record<string, string>;
  readonly env?: Record<string, string>;
  readonly concurrency?: {
    group?: string;
    "cancel-in-progress"?: boolean;
    queue?: string;
  };
  readonly jobs?: Record<string, WorkflowJob>;
}

async function readWorkflow(file: string): Promise<string> {
  return readFile(
    path.join(REPOSITORY_ROOT, ".github/workflows", file),
    "utf8"
  );
}

async function parseWorkflow(file: string): Promise<Workflow> {
  return parse(await readWorkflow(file)) as Workflow;
}

function steps(job: WorkflowJob | undefined): readonly WorkflowStep[] {
  return job?.steps ?? [];
}

// cloud-e2e.yml's schedules: the nightly, then each weekly AWS case.
const NIGHTLY = "23 4 * * *";
const WEEKLY_FORCE_DELETE = "32 3 * * 1";
const WEEKLY_S3 = "42 3 * * 1";

/** The expression contexts of a run one schedule started. */
function scheduledRun(
  cron: string,
  vars: Record<string, string> = {}
): ExpressionContext {
  return {
    github: { event_name: "schedule", event: { schedule: cron } },
    inputs: {},
    vars
  };
}

/** The expression contexts of a run dispatched with these inputs. */
function dispatchedRun(
  inputs: Record<string, string | boolean>,
  vars: Record<string, string> = {}
): ExpressionContext {
  return {
    github: { event_name: "workflow_dispatch", event: {} },
    inputs: {
      "canvas-host": "harness",
      "aws-recipe-stage": "default",
      "aws-s3-case": false,
      "aws-force-delete-case": false,
      ...inputs
    },
    vars
  };
}

// The conditions an expression requires on its own, split at its top-level
// `&&`. The workflow's expressions quote no parentheses or `&&`.
function topLevelConjuncts(expression: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < expression.length; index += 1) {
    const character = expression[index];
    if (character === "(") depth += 1;
    else if (character === ")") depth -= 1;
    else if (depth === 0 && expression.startsWith("&&", index)) {
      parts.push(expression.slice(start, index).trim());
      start = index + 2;
    }
  }
  parts.push(expression.slice(start).trim());
  return parts;
}

const WORKFLOWS = [RUN_WORKFLOW, CLEANUP_WORKFLOW] as const;

describe.each(WORKFLOWS)("%s - properties both workflows share", (file) => {
  it("never uses pull_request_target, in the parsed triggers or the raw text", async () => {
    // Both, because a parsed-only check misses a commented-out trigger someone
    // is one keystroke from restoring, and a text-only check misses nothing but
    // is the cheaper of the two to reason about. Neither alone is convincing.
    const [raw, workflow] = await Promise.all([
      readWorkflow(file),
      parseWorkflow(file)
    ]);
    expect(Object.keys(workflow.on ?? {})).not.toContain("pull_request_target");
    expect(raw).not.toMatch(/pull_request_target\s*:/);
  });

  it("grants nothing at the top level", async () => {
    const workflow = await parseWorkflow(file);
    expect(workflow.permissions).toEqual({});
  });

  it("serializes on a shared group and never cancels a run in flight", async () => {
    // Cancelling strands a resource group, a cluster, an Entra application, and
    // an environment. The group is shared with the other workflow so a purge
    // cannot run while a journey is asserting on the state it would delete.
    const workflow = await parseWorkflow(file);
    expect(workflow.concurrency?.["cancel-in-progress"]).toBe(false);
    expect(workflow.concurrency?.group).toBe("cloud-e2e-shared-cloud-estate");
    expect(workflow.concurrency?.queue).toBe("max");
  });

  it("is triggered only on a schedule or by hand", async () => {
    const workflow = await parseWorkflow(file);
    expect(Object.keys(workflow.on ?? {}).sort()).toEqual([
      "schedule",
      "workflow_dispatch"
    ]);
  });

  it("guards every job against running in a fork", async () => {
    // Scheduled workflows keep running in forks that enable Actions, and both
    // of these spend or destroy shared resources.
    const workflow = await parseWorkflow(file);
    for (const job of Object.values(workflow.jobs ?? {}))
      expect(job.if).toContain(GUARD);
  });

  it("pins every action to a full commit SHA with a version comment", async () => {
    // A tag is mutable, and these jobs hold an Azure token and an App
    // installation token. The trailing comment is what makes the pin
    // reviewable and updatable by Dependabot.
    const raw = await readWorkflow(file);
    const uses = [...raw.matchAll(/^\s*uses:\s*(\S+)\s*(#.*)?$/gm)];
    expect(uses.length).toBeGreaterThan(0);
    for (const [, reference, comment] of uses) {
      expect(reference).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
      expect(comment ?? "").toMatch(/^#\s*v\d+\.\d+\.\d+/);
    }
  });

  it("requests an OIDC token only on the jobs that exchange it", async () => {
    // Kept off the top level so no future job inherits the ability to mint a
    // token for a cloud identity. Each job that asks for one signs in to
    // exactly one cloud.
    const workflow = await parseWorkflow(file);
    expect(workflow.permissions?.["id-token"]).toBeUndefined();

    const withOidc = Object.entries(workflow.jobs ?? {})
      .filter(([, job]) => job.permissions?.["id-token"] === "write")
      .map(([name, job]) => [
        name,
        steps(job)
          .map((step) => step.uses?.split("@")[0])
          .filter(
            (uses) =>
              uses === "azure/login" ||
              uses === "aws-actions/configure-aws-credentials"
          )
      ]);
    expect(withOidc).toEqual(
      file === CLEANUP_WORKFLOW ?
        [
          ["purge-azure", ["azure/login"]],
          ["purge-aws", ["aws-actions/configure-aws-credentials"]]
        ]
      : [
          [
            "cloud-e2e",
            // Azure signs in again for its diagnostics, after its journey.
            [
              "azure/login",
              "azure/login",
              "aws-actions/configure-aws-credentials"
            ]
          ]
        ]
    );
  });

  it("points a reader at the runbook rather than at the YAML", async () => {
    const raw = await readWorkflow(file);
    expect(raw).toContain("docs/eng/CLOUD_E2E_RUNBOOK.md");
  });

  it("raises an issue when a scheduled run fails", async () => {
    // An overnight failure nobody sees is the same as no test at all.
    const workflow = await parseWorkflow(file);
    const notify = workflow.jobs?.["notify-scheduled-result"];
    expect(notify?.permissions).toEqual({ issues: "write" });
    expect(notify?.if).toContain("always()");
    expect(notify?.if).toContain("github.event_name == 'schedule'");
    expect(
      steps(notify)
        .map((step) => step.run)
        .join("\n")
    ).toContain("gh issue create");
  });
});

describe("cloud-e2e.yml", () => {
  it("selects an optional published Radius version before either host starts", async () => {
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    const dispatch = workflow.on?.workflow_dispatch as {
      inputs?: Record<string, unknown>;
    };
    expect(dispatch.inputs?.["radius-version"]).toMatchObject({
      type: "string",
      required: false,
      default: ""
    });
    const jobSteps = steps(workflow.jobs?.["cloud-e2e"]);
    expect(workflow.jobs?.["cloud-e2e"]?.env?.RADIUS_SOURCE_REF).toBe(
      "${{ github.sha }}"
    );
    const selection = jobSteps.find(
      (step) => step.name === "Select the Radius release"
    );
    expect(selection?.if).toBe(
      "steps.fixture.outputs.configured == 'true' && inputs.radius-version != ''"
    );
    expect(selection?.env?.REQUESTED_RADIUS_VERSION).toBe(
      "${{ inputs.radius-version }}"
    );
    expect(selection?.run).toContain(
      'build/scripts/update-radius-installer.sh --version "$REQUESTED_RADIUS_VERSION"'
    );
    expect(selection?.run).toContain("RADIUS_CLOUD_E2E_RELEASE=$release");
    expect(selection?.run).not.toContain("${{");
    const selectedIndex = jobSteps.findIndex((step) => step === selection);
    for (const name of [
      "Install the GitHub Copilot app",
      "Run Azure Cloud E2E",
      "Run AWS Cloud E2E"
    ]) {
      expect(selectedIndex).toBeLessThan(
        jobSteps.findIndex((step) => step.name === name)
      );
    }
  });

  it("omits merge_group, so the merge queue never waits on Azure", async () => {
    // Deferred rather than rejected, matching the design note: a `merge_group`
    // run makes the merge queue - and therefore every merge - depend on Azure
    // and Entra being available. Asserted so that adding it stays a deliberate
    // decision with a track record behind it, rather than something that
    // arrives unnoticed in a trigger list.
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    expect(Object.keys(workflow.on ?? {})).not.toContain("merge_group");
  });

  it("guards the job that spends Azure quota", async () => {
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    expect(workflow.jobs?.["cloud-e2e"]?.if).toBe(GUARD);
  });

  it("fits both clouds' suites and the job's own steps inside the job timeout", async () => {
    // The ordering is the requirement, not the numbers: Playwright has to be
    // the thing that gives up first, because it writes the trace on the way
    // out. All values are derived, so changing any of them keeps the invariant
    // honest instead of silently invalidating a hardcoded pair.
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    const jobMinutes = workflow.jobs?.["cloud-e2e"]?.["timeout-minutes"] ?? 0;
    // The AWS suite's longest profile, so the job fits whichever one a run
    // asks for.
    const minutes = (cloud: CloudE2ECloud, host: CloudCanvasHost) =>
      Math.max(
        ...AWS_JOURNEY_PROFILES.map((profile) => {
          const suite = selectCloudSuite(cloud, host, profile);
          expect(suite.timeout).toBeGreaterThan(0);
          expect(suite.globalTimeout).toBeGreaterThan(suite.timeout);
          return suite.globalTimeout / 60_000;
        })
      );
    // GitHub's limit for a job.
    expect(jobMinutes).toBe(360);
    // The design's shares: Azure 112 and AWS 208 on the harness.
    expect(minutes("azure", "harness")).toBeLessThanOrEqual(112);
    expect(minutes("aws", "harness")).toBeLessThanOrEqual(208);

    // The worst case: every step at its own limit, each suite at Playwright's
    // global timeout plus a margin to start and write its report, and the
    // runner's own set-up and post steps. A step without a limit could use
    // the whole job, so every step but the two suites has one.
    const SUITE_EXIT_MARGIN_MINUTES = 2;
    const RUNNER_MINUTES = 5;
    const suites: Record<string, CloudE2ECloud> = {
      "Run Azure Cloud E2E": "azure",
      "Run AWS Cloud E2E": "aws"
    };
    const jobSteps = steps(workflow.jobs?.["cloud-e2e"]);
    for (const step of jobSteps)
      if (!((step.name ?? "") in suites))
        expect(step["timeout-minutes"], step.name).toBeGreaterThan(0);
    const worstCase = (host: CloudCanvasHost) =>
      RUNNER_MINUTES +
      jobSteps
        .filter((step) => {
          const condition = String(step.if ?? "");
          // The other host's steps, and AWS, which runs only on the harness.
          if (host === "harness")
            return (
              !condition.includes("'copilot-app'") &&
              !condition.includes("copilot-cdp")
            );
          return (
            !condition.includes("'harness'") &&
            !condition.includes("aws-login") &&
            !condition.includes("aws-app-token")
          );
        })
        .reduce((total, step) => {
          const cloud = suites[step.name ?? ""];
          if (!cloud) return total + (step["timeout-minutes"] ?? 0);
          if (cloud === "aws" && host !== "harness") return total;
          return total + minutes(cloud, host) + SUITE_EXIT_MARGIN_MINUTES;
        }, 0);
    expect(worstCase("harness")).toBeLessThanOrEqual(jobMinutes);
    expect(worstCase("copilot-app")).toBeLessThanOrEqual(jobMinutes);
    expect(cloudConfig.globalTimeout).toBe(
      selectCloudSuite("azure", "harness", "baseline").globalTimeout
    );
  });

  it("uses the harness host unless a run opts in to the Copilot app", async () => {
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    const host = `(inputs.canvas-host || github.event_name == 'schedule' && github.event.schedule != '${NIGHTLY}' && 'harness' || vars.AIEXT_CLOUD_E2E_CANVAS_HOST || 'harness')`;
    const dispatch = workflow.on?.workflow_dispatch as {
      inputs?: Record<
        string,
        { type?: string; options?: string[]; default?: string }
      >;
    };
    expect(dispatch.inputs?.["canvas-host"]).toMatchObject({
      type: "choice",
      options: [...CLOUD_CANVAS_HOSTS],
      default: "harness"
    });
    expect(dispatch.inputs).not.toHaveProperty("manual-app-sign-in");

    const job = workflow.jobs?.["cloud-e2e"];
    expect(
      steps(job).find((step) => step.run === "pnpm run test:cloud")?.env
    ).not.toHaveProperty("RADIUS_CLOUD_E2E_MANUAL_APP_SIGN_IN");
    expect(job?.env?.RADIUS_CLOUD_E2E_CANVAS_HOST).toBe("${{ " + host + " }}");
    expect(job?.["runs-on"]).toBe(
      "${{ " + host + " == 'copilot-app' && 'windows-2025' || 'ubuntu-24.04' }}"
    );
  });

  it.each([
    ["the nightly, by default", scheduledRun(NIGHTLY), "harness"],
    [
      "the nightly, when the variable picks the app",
      scheduledRun(NIGHTLY, { AIEXT_CLOUD_E2E_CANVAS_HOST: "copilot-app" }),
      "copilot-app"
    ],
    // The weekly runs exist for AWS cases, which only the harness runs.
    [
      "the weekly force-delete run, whatever the variable",
      scheduledRun(WEEKLY_FORCE_DELETE, {
        AIEXT_CLOUD_E2E_CANVAS_HOST: "copilot-app"
      }),
      "harness"
    ],
    [
      "the weekly S3 run, whatever the variable",
      scheduledRun(WEEKLY_S3, { AIEXT_CLOUD_E2E_CANVAS_HOST: "copilot-app" }),
      "harness"
    ],
    [
      "a dispatched run, by its input over the variable",
      dispatchedRun(
        { "canvas-host": "copilot-app" },
        { AIEXT_CLOUD_E2E_CANVAS_HOST: "harness" }
      ),
      "copilot-app"
    ]
  ] as const)("runs %s on the %s host", async (_label, run, host) => {
    const job = (await parseWorkflow(RUN_WORKFLOW)).jobs?.["cloud-e2e"];
    expect(
      evaluateWorkflowValue(job?.env?.RADIUS_CLOUD_E2E_CANVAS_HOST ?? "", run)
    ).toBe(host);
    expect(evaluateWorkflowValue(job?.["runs-on"] ?? "", run)).toBe(
      host === "copilot-app" ? "windows-2025" : "ubuntu-24.04"
    );
  });

  it("lets a dispatched run pick the AWS journey's profile, and only for the AWS step", async () => {
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    const dispatch = workflow.on?.workflow_dispatch as {
      inputs?: Record<
        string,
        { type?: string; options?: string[]; default?: unknown }
      >;
    };
    expect(dispatch.inputs?.["aws-recipe-stage"]).toMatchObject({
      type: "choice",
      options: ["default", "on", "off"],
      default: "default"
    });
    expect(dispatch.inputs?.["aws-s3-case"]).toMatchObject({
      type: "boolean",
      default: false
    });
    expect(dispatch.inputs?.["aws-force-delete-case"]).toMatchObject({
      type: "boolean",
      default: false
    });

    const all = steps(workflow.jobs?.["cloud-e2e"]);
    const aws = all.find((step) => step.name === "Run AWS Cloud E2E");
    const switches = [
      AWS_RECIPE_STAGE_ENV,
      AWS_S3_CASE_ENV,
      AWS_FORCE_DELETE_CASE_ENV
    ];
    for (const name of switches) expect(aws?.env).toHaveProperty(name);
    for (const step of all.filter((item) => item !== aws))
      for (const name of switches)
        expect(step.env ?? {}, step.name).not.toHaveProperty(name);
    for (const name of switches)
      expect(workflow.jobs?.["cloud-e2e"]?.env).not.toHaveProperty(name);
  });

  it("runs the nightly at 04:23 UTC and each weekly AWS case early Monday, Pacific time, 10 minutes apart", async () => {
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    expect(workflow.on?.schedule).toEqual([
      { cron: NIGHTLY },
      { cron: WEEKLY_FORCE_DELETE, timezone: "America/Los_Angeles" },
      { cron: WEEKLY_S3, timezone: "America/Los_Angeles" }
    ]);
  });

  it.each([
    // A scheduled run has no inputs, so the nightly takes the source defaults.
    ["the nightly", scheduledRun(NIGHTLY), "recipes"],
    [
      "the weekly force-delete run",
      scheduledRun(WEEKLY_FORCE_DELETE),
      "force-delete-case"
    ],
    ["the weekly S3 run", scheduledRun(WEEKLY_S3), "s3-case"],
    ["a default dispatch", dispatchedRun({}), "recipes"],
    [
      "a dispatch without the recipe stage",
      dispatchedRun({ "aws-recipe-stage": "off" }),
      "baseline"
    ],
    [
      "a dispatch of the S3 case",
      dispatchedRun({ "aws-s3-case": true }),
      "s3-case"
    ],
    [
      "a dispatch of the force-delete case",
      dispatchedRun({ "aws-force-delete-case": true }),
      "force-delete-case"
    ]
  ] as const)("gives %s the %s profile", async (_label, run, profile) => {
    const aws = steps(
      (await parseWorkflow(RUN_WORKFLOW)).jobs?.["cloud-e2e"]
    ).find((step) => step.name === "Run AWS Cloud E2E");
    const env = Object.fromEntries(
      [AWS_RECIPE_STAGE_ENV, AWS_S3_CASE_ENV, AWS_FORCE_DELETE_CASE_ENV].map(
        (name) => [
          name,
          String(evaluateWorkflowValue(aws?.env?.[name] ?? "", run) ?? "")
        ]
      )
    );
    expect(resolveAwsJourneyProfile(env)).toBe(profile);
  });

  it("refuses a dispatch of both AWS cases, which don't fit in one job", async () => {
    const aws = steps(
      (await parseWorkflow(RUN_WORKFLOW)).jobs?.["cloud-e2e"]
    ).find((step) => step.name === "Run AWS Cloud E2E");
    const run = dispatchedRun({
      "aws-s3-case": true,
      "aws-force-delete-case": true
    });
    const env = Object.fromEntries(
      [AWS_S3_CASE_ENV, AWS_FORCE_DELETE_CASE_ENV].map((name) => [
        name,
        String(evaluateWorkflowValue(aws?.env?.[name] ?? "", run) ?? "")
      ])
    );
    expect(() => resolveAwsJourneyProfile(env)).toThrow("don't fit in one job");
  });

  it.each([
    ["the nightly", scheduledRun(NIGHTLY), "Cloud E2E"],
    [
      "the weekly force-delete run",
      scheduledRun(WEEKLY_FORCE_DELETE),
      "Cloud E2E (weekly force-delete case)"
    ],
    [
      "the weekly S3 run",
      scheduledRun(WEEKLY_S3),
      "Cloud E2E (weekly S3 case)"
    ],
    ["a default dispatch", dispatchedRun({}), "Cloud E2E"],
    [
      "a dispatch of the force-delete case",
      dispatchedRun({ "aws-force-delete-case": true }),
      "Cloud E2E (force-delete case)"
    ],
    [
      "a dispatch of the S3 case",
      dispatchedRun({ "aws-s3-case": true }),
      "Cloud E2E (S3 case)"
    ],
    [
      "a dispatch on the pinned Radius version",
      dispatchedRun({ "aws-force-delete-case": true, "radius-version": "" }),
      "Cloud E2E (force-delete case)"
    ],
    [
      "a dispatch on another Radius version",
      dispatchedRun({
        "aws-force-delete-case": true,
        "radius-version": "v0.63.0-rc.1"
      }),
      "Cloud E2E (force-delete case) on Radius v0.63.0-rc.1"
    ],
    [
      "a default dispatch on another Radius version",
      dispatchedRun({ "radius-version": "v0.62.0" }),
      "Cloud E2E on Radius v0.62.0"
    ]
  ] as const)(
    "names %s %j, so a release check can find the case it ran",
    async (_label, run, name) => {
      const workflow = await parseWorkflow(RUN_WORKFLOW);
      expect(evaluateWorkflowValue(workflow["run-name"] ?? "", run)).toBe(name);
    }
  );

  it("installs only what the selected canvas host drives", async () => {
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    const all = steps(workflow.jobs?.["cloud-e2e"]);
    const chromium = all.find((step) =>
      step.run?.includes("playwright install")
    );
    const app = all.find((step) => step.run?.includes("GitHub.CopilotApp"));
    expect(chromium?.if).toContain(
      "env.RADIUS_CLOUD_E2E_CANVAS_HOST == 'harness'"
    );
    expect(app?.if).toContain(
      "env.RADIUS_CLOUD_E2E_CANVAS_HOST == 'copilot-app'"
    );
    expect(app?.shell).toBe("pwsh");
    expect(app?.run).toContain("--scope user");
    expect(app?.run).toContain("github.exe");
  });

  it("switches the suite on and runs it", async () => {
    // Without RADIUS_CLOUD_E2E the journey skips, and a skipped suite reports
    // success - the exact shape of a test tier that silently does nothing.
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    const job = workflow.jobs?.["cloud-e2e"];
    expect(job?.env?.RADIUS_CLOUD_E2E).toBe("1");

    const run = steps(job).find((step) => step.run?.includes("test:cloud"));
    expect(run?.["working-directory"]).toBe("packages/adapter-canvas");
    expect(run?.env).toMatchObject({
      GH_TOKEN: "${{ steps.app-token.outputs.token }}",
      CLOUD_E2E_BOT_CLIENT_ID: "${{ secrets.CLOUD_E2E_BOT_CLIENT_ID }}",
      CLOUD_E2E_BOT_PRIVATE_KEY: "${{ secrets.CLOUD_E2E_BOT_PRIVATE_KEY }}"
    });
  });

  it("scopes elevated WebView2 debugging to the app and removes only its owned policy", async () => {
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    const all = steps(workflow.jobs?.["cloud-e2e"]);
    const enableIndex = all.findIndex((step) => step.id === "copilot-cdp");
    const runIndex = all.findIndex((step) => step.run?.includes("test:cloud"));
    const removeIndex = all.findIndex(
      (step) => step.name === "Remove Copilot app browser debugging policy"
    );
    const enable = all[enableIndex];
    const remove = all[removeIndex];
    const policy =
      "HKLM:\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments";

    expect(enableIndex).toBeGreaterThan(0);
    expect(enableIndex).toBeLessThan(runIndex);
    expect(removeIndex).toBeGreaterThan(runIndex);
    expect(enable?.if).toBe(
      "steps.fixture.outputs.configured == 'true' && env.RADIUS_CLOUD_E2E_CANVAS_HOST == 'copilot-app'"
    );
    expect(enable?.shell).toBe("pwsh");
    expect(enable?.run).toContain(`$policy = '${policy}'`);
    expect(enable?.run).toContain(
      `New-ItemProperty -LiteralPath $policy -Name 'github.exe' -Value '--remote-debugging-port=${COPILOT_APP_DEFAULT_CDP_PORT}' -PropertyType String`
    );
    expect(enable?.run).toContain(
      "(Get-Item -LiteralPath $policy).GetValueNames().Contains('github.exe')"
    );
    expect(enable?.run).toContain(
      "$env:RUNNER_ENVIRONMENT -ne 'github-hosted'"
    );
    expect(enable?.run).toContain("'configured=true' >> $env:GITHUB_OUTPUT");
    expect(remove?.if).toBe(
      "always() && steps.fixture.outputs.configured == 'true' && steps.copilot-cdp.outputs.configured == 'true'"
    );
    expect(remove?.shell).toBe("pwsh");
    expect(remove?.run).toBe(
      "$ErrorActionPreference = 'Stop'\n" +
        `$policy = '${policy}'\n` +
        "Remove-ItemProperty -LiteralPath $policy -Name 'github.exe'\n"
    );
    expect(enable?.["continue-on-error"]).toBeUndefined();
    expect(remove?.["continue-on-error"]).toBeUndefined();
  });

  it.skipIf(process.platform !== "win32").each([
    {
      state: "missing",
      runner: "github-hosted",
      githubActions: "true",
      fails: false,
      success: true
    },
    {
      state: "other-app",
      runner: "github-hosted",
      githubActions: "true",
      fails: false,
      success: true
    },
    {
      state: "existing",
      runner: "github-hosted",
      githubActions: "true",
      fails: false,
      success: false
    },
    {
      state: "missing",
      runner: "self-hosted",
      githubActions: "true",
      fails: false,
      success: false
    },
    {
      state: "missing",
      runner: "github-hosted",
      githubActions: "false",
      fails: false,
      success: false
    },
    {
      state: "missing",
      runner: "github-hosted",
      githubActions: "",
      fails: false,
      success: false
    },
    {
      state: "missing",
      runner: "github-hosted",
      githubActions: "true",
      fails: true,
      success: false
    }
  ])(
    "executes the policy setup without replacing existing state: $state, $runner, Actions=$githubActions, write failure=$fails",
    async ({ state, runner, githubActions, fails, success }) => {
      const workflow = await parseWorkflow(RUN_WORKFLOW);
      const all = steps(workflow.jobs?.["cloud-e2e"]);
      const enable = all.find((step) => step.id === "copilot-cdp")?.run;
      const remove = all.find(
        (step) => step.name === "Remove Copilot app browser debugging policy"
      )?.run;
      expect(enable).toBeDefined();
      expect(remove).toBeDefined();
      const root = await mkdtemp(path.join(tmpdir(), "radius-cdp-policy-"));
      try {
        const script = `
$ErrorActionPreference = 'Stop'
$calls = [System.Collections.Generic.List[string]]::new()
function Test-Path { param($LiteralPath) return $env:TEST_STATE -ne 'missing' }
function Get-Item {
  param($LiteralPath)
  $key = [pscustomobject]@{}
  $key | Add-Member -MemberType ScriptMethod -Name GetValueNames -Value {
    if ($env:TEST_STATE -eq 'existing') { return @('github.exe', 'other.exe') }
    return @('other.exe')
  }
  return $key
}
function New-Item { param($Path, [switch]$Force) $calls.Add('create-key') }
function New-ItemProperty {
  param($LiteralPath, $Name, $Value, $PropertyType)
  $calls.Add("set:$LiteralPath|$Name|$Value|$PropertyType")
  if ($env:TEST_WRITE_FAIL -eq 'true') { throw 'Policy write denied' }
}
function Remove-ItemProperty {
  param($LiteralPath, $Name)
  $calls.Add("remove:$LiteralPath|$Name")
}
try {
  & {
${enable}
  }
  & {
${remove}
  }
} finally {
  Write-Output ($calls -join ';')
}
`;
        const result = spawnSync(
          "pwsh",
          [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            Buffer.from(script, "utf16le").toString("base64")
          ],
          {
            encoding: "utf8",
            timeout: 8_000,
            env: {
              PATH: process.env.PATH,
              SystemRoot: process.env.SystemRoot,
              TEMP: root,
              TMP: root,
              GITHUB_ACTIONS: githubActions,
              RUNNER_ENVIRONMENT: runner,
              GITHUB_OUTPUT: path.join(root, "output"),
              TEST_STATE: state,
              TEST_WRITE_FAIL: String(fails)
            }
          }
        );
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(success ? 0 : 1);
        const policy =
          "HKLM:\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments";
        const write = `set:${policy}|github.exe|--remote-debugging-port=${COPILOT_APP_DEFAULT_CDP_PORT}|String`;
        const unsupportedRunner =
          runner !== "github-hosted" || githubActions !== "true";
        const calls =
          unsupportedRunner || state === "existing" ?
            []
          : [
              ...(state === "missing" ? ["create-key"] : []),
              write,
              ...(success ? [`remove:${policy}|github.exe`] : [])
            ];
        expect(result.stdout.trim()).toBe(calls.join(";"));
        if (success) {
          expect(await readFile(path.join(root, "output"), "utf8")).toMatch(
            /^configured=true\r?\n$/
          );
        } else {
          expect(await readdir(root)).not.toContain("output");
          expect(result.stderr).toContain(
            unsupportedRunner ? "only allowed on disposable"
            : state === "existing" ? "Refusing to replace it"
            : "Policy write denied"
          );
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  );

  it("isolates package credentials while using OIDC and an installation token", async () => {
    // Azure and repository access credentials are minted per run and expire
    // with it. The App signing key and package PAT remain masked secrets.
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    const used = steps(workflow.jobs?.["cloud-e2e"]).map((step) => step.uses);
    expect(used.some((use) => use?.startsWith("azure/login@"))).toBe(true);
    expect(
      used.some((use) => use?.startsWith("actions/create-github-app-token@"))
    ).toBe(true);
    const run = steps(workflow.jobs?.["cloud-e2e"]).find((step) =>
      step.run?.includes("test:cloud")
    );
    expect(run?.env).toMatchObject({
      AIEXT_CLOUD_E2E_AKS_CLUSTER_NAME:
        "${{ vars.AIEXT_CLOUD_E2E_AKS_CLUSTER_NAME }}",
      AIEXT_CLOUD_E2E_AZURE_LOCATION:
        "${{ vars.AIEXT_CLOUD_E2E_AZURE_LOCATION }}",
      AIEXT_CLOUD_E2E_FIXTURE_REPOSITORY:
        "${{ steps.fixture.outputs.full-name }}",
      AIEXT_CLOUD_E2E_FOREIGN_APP_NAME:
        "${{ vars.AIEXT_CLOUD_E2E_FOREIGN_APP_NAME }}",
      AIEXT_CLOUD_E2E_ORPHAN_APP_NAME:
        "${{ vars.AIEXT_CLOUD_E2E_ORPHAN_APP_NAME }}",
      AIEXT_CLOUD_E2E_RESOURCE_GROUP:
        "${{ vars.AIEXT_CLOUD_E2E_RESOURCE_GROUP }}",
      CLOUD_E2E_BOT_CLIENT_ID: "${{ secrets.CLOUD_E2E_BOT_CLIENT_ID }}",
      CLOUD_E2E_BOT_INSTALLATION_ID:
        "${{ steps.app-token.outputs.installation-id }}",
      CLOUD_E2E_BOT_PRIVATE_KEY: "${{ secrets.CLOUD_E2E_BOT_PRIVATE_KEY }}",
      GH_PACKAGES_TOKEN: "${{ secrets.GH_RAD_CI_BOT_PAT }}",
      GH_PACKAGES_USER: "${{ secrets.CLOUD_E2E_PACKAGES_USER }}"
    });
    expect(run?.env?.GH_TOKEN).toBe("${{ steps.app-token.outputs.token }}");
    expect(workflow.jobs?.["cloud-e2e"]?.permissions?.packages).toBeUndefined();
  });

  it("inherits the fixture-scoped App grants so actions variables remain available", async () => {
    // The pinned token action cannot express the App's actions_variables
    // permission. Passing any permission inputs would narrow the token and
    // silently remove that grant, so the token must inherit the installation's
    // already-reviewed permission union.
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    const token = steps(workflow.jobs?.["cloud-e2e"]).find((step) =>
      step.uses?.startsWith("actions/create-github-app-token@")
    );
    expect(token?.with).toMatchObject({
      "client-id": "${{ secrets.CLOUD_E2E_BOT_CLIENT_ID }}",
      owner: "${{ steps.fixture.outputs.owner }}",
      repositories: "${{ steps.fixture.outputs.name }}"
    });
    expect(
      Object.keys(token?.with ?? {}).filter((key) =>
        key.startsWith("permission-")
      )
    ).toEqual([]);
  });

  it("stages and uploads one predictable diagnostics tree whether or not the run failed", async () => {
    // `always()`, because a run that fails during teardown still produced the
    // trace that explains it, and a passing run's artifact is the baseline a
    // later failure is read against.
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    const jobSteps = steps(workflow.jobs?.["cloud-e2e"]);
    const collect = jobSteps.find(
      (step) => step.name === "Collect Azure diagnostics"
    );
    const stage = jobSteps.find(
      (step) => step.name === "Stage Playwright traces and report"
    );
    const upload = jobSteps.find((step) =>
      step.uses?.startsWith("actions/upload-artifact@")
    );
    expect(collect?.run).toContain('out="$RUNNER_TEMP/cloud-e2e-artifact"');
    expect(collect?.run).toContain("redactCredentials");
    expect(collect?.run).toContain('2>&1 | redact_azure >"$out/$file"');
    expect(collect?.["continue-on-error"]).toBe(true);
    expect(stage?.if).toContain("always()");
    // Both clouds' folders, so the AWS run never erases Azure's traces.
    expect(stage?.run).toContain("for name in cloud cloud-aws; do");
    expect(stage?.run).toContain(
      '"packages/adapter-canvas/test-results/$name"'
    );
    expect(stage?.run).toContain(
      '"packages/adapter-canvas/playwright-report-$name"'
    );
    expect(
      ["azure", "aws"].map(
        (cloud) =>
          selectCloudSuite(cloud as CloudE2ECloud, "harness", "baseline")
            .outputDir
      )
    ).toEqual(["test-results/cloud", "test-results/cloud-aws"]);
    expect(upload?.if).toBe("always()");
    expect(upload?.with?.path).toBe("${{ runner.temp }}/cloud-e2e-artifact");
  });

  it("redacts credential-shaped Azure output before it can enter Playwright artifacts", () => {
    const jwt =
      "eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOiJmaXh0dXJlIn0.fixture_signature";
    expect(redactCredentials(`az failed: ${jwt}`)).toBe(
      "az failed: [REDACTED]"
    );
  });

  it("loads the exact Azure diagnostics sanitizer in a native Node process", async () => {
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    const collect = steps(workflow.jobs?.["cloud-e2e"]).find(
      (step) => step.name === "Collect Azure diagnostics"
    );
    const program = collect?.run?.match(
      /node --input-type=module -e '([\s\S]*?)'\s*\n\s*\}/
    )?.[1];
    expect(program).toBeDefined();
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", program ?? ""],
      {
        cwd: REPOSITORY_ROOT,
        encoding: "utf8",
        input:
          '{"client_secret":\n"fixture-secret","tenantId":"synthetic-tenant"}',
        env: {}
      }
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(
      '{"client_secret":\n"[REDACTED]","tenantId":"synthetic-tenant"}'
    );
  });

  it.each(["success", "az failure", "sanitizer failure"] as const)(
    "runs the diagnostic capture shell with explicit %s reporting",
    async (scenario) => {
      const workflow = await parseWorkflow(RUN_WORKFLOW);
      const collect = steps(workflow.jobs?.["cloud-e2e"]).find(
        (step) => step.name === "Collect Azure diagnostics"
      );
      expect(collect?.run).toBeDefined();
      const directory = await mkdtemp(
        path.join(tmpdir(), "azure-diagnostics-")
      );
      try {
        const shell =
          process.platform === "win32" ?
            path.join(
              process.env.ProgramFiles ?? "C:\\Program Files",
              "Git",
              "bin",
              "bash.exe"
            )
          : "bash";
        const node = process.execPath
          .replaceAll("\\", "/")
          .replaceAll("'", "'\\''");
        const result = spawnSync(shell, ["--noprofile", "--norc", "-s"], {
          cwd: REPOSITORY_ROOT,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            RUNNER_TEMP: directory.replaceAll("\\", "/"),
            RESOURCE_GROUP_PREFIX: "synthetic-prefix"
          },
          input: `
            node() { ${scenario === "sanitizer failure" ? "return 23" : `'${node}' "$@"`}; }
            az() {
              printf '%s\\n' '{"client_secret":"fixture-secret","tenantId":"synthetic-tenant"}'
              printf '%s\\n' 'message=ordinary' >&2
              return ${scenario === "az failure" ? "17" : "0"}
            }
            gh() { printf '%s\\n' '{}'; }
            ${collect?.run}
          `
        });
        expect(result.error).toBeUndefined();
        expect(result.stderr).toBe("");
        expect(result.status).toBe(scenario === "success" ? 0 : 1);
        expect(result.stdout.match(/::error::/g) ?? []).toHaveLength(
          scenario === "success" ? 0 : 4
        );
        for (const file of [
          "az-version.json",
          "az-account.json",
          "az-leftover-resource-groups.json",
          "az-leftover-applications.json"
        ]) {
          const text = await readFile(
            path.join(directory, "cloud-e2e-artifact", file),
            "utf8"
          );
          expect(text).not.toContain("fixture-secret");
          if (scenario !== "sanitizer failure") {
            expect(text).toContain('"client_secret":"[REDACTED]"');
            expect(text).toContain("synthetic-tenant");
            expect(text).toContain("message=ordinary");
          }
          if (scenario !== "success")
            expect(text).toContain("Azure diagnostic capture failed");
        }
        // Diagnostic failures stay visible without replacing the journey result.
        expect(collect?.["continue-on-error"]).toBe(true);
        const journey = steps(workflow.jobs?.["cloud-e2e"]).find(
          (step) => step.name === "Run Azure Cloud E2E"
        );
        expect(journey?.run).toBe("pnpm run test:cloud");
        expect(journey?.["continue-on-error"]).toBeUndefined();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it("collects the fixture repository's own failing workflow logs", async () => {
    // Anything the product commits and dispatches runs in the fixture
    // repository, so its failure is invisible in this job's log.
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    const diagnostics = steps(workflow.jobs?.["cloud-e2e"]).find(
      (step) => step.name === "Collect gh diagnostics"
    );
    expect(diagnostics?.if).toContain("always()");
    expect(diagnostics?.["continue-on-error"]).toBe(true);
    expect(diagnostics?.run).toContain("--log-failed");
    expect(diagnostics?.run).not.toContain("az ");
  });

  it("signs in to Azure again and collects Azure diagnostics right after the Azure journey", async () => {
    // An OIDC sign-in's Azure token lasts about an hour and isn't renewed, a
    // failing Azure journey can outlast it, and the AWS journey alone can take
    // up to three.
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    const jobSteps = steps(workflow.jobs?.["cloud-e2e"]);
    const names = jobSteps.map((step) => step.name);
    const journey = names.indexOf("Run Azure Cloud E2E");
    const signIn = jobSteps[journey + 1];
    const collect = jobSteps[journey + 2];
    const firstSignIn = jobSteps.find(
      (step) => step.name === "Sign in to Azure"
    );
    expect(signIn?.name).toBe("Sign in to Azure for diagnostics");
    expect(signIn?.uses).toBe(firstSignIn?.uses);
    expect(signIn?.with).toEqual(firstSignIn?.with);
    expect(signIn?.if).toBe(
      "always() && steps.fixture.outputs.configured == 'true'"
    );
    expect(signIn?.["continue-on-error"]).toBe(true);
    expect(collect?.name).toBe("Collect Azure diagnostics");
    expect(journey + 2).toBeLessThan(names.indexOf("Sign in to AWS"));
    expect(collect?.if).toBe(
      "always() && steps.fixture.outputs.configured == 'true'"
    );
    expect(collect?.run).toContain("az group list");
    expect(collect?.run).not.toContain("gh ");
  });

  it("collects gh diagnostics after both journeys", async () => {
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    const names = steps(workflow.jobs?.["cloud-e2e"]).map((step) => step.name);
    expect(names.indexOf("Collect gh diagnostics")).toBeGreaterThan(
      names.indexOf("Run AWS Cloud E2E")
    );
  });

  it.each([
    ["a fixture repository with a failed run", "owner/fixture"],
    ["no fixture repository", ""]
  ])("runs the gh diagnostics shell with %s", async (_label, repository) => {
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    const collect = steps(workflow.jobs?.["cloud-e2e"]).find(
      (step) => step.name === "Collect gh diagnostics"
    );
    expect(collect?.run).toBeDefined();
    const directory = await mkdtemp(path.join(tmpdir(), "gh-diagnostics-"));
    try {
      const result = spawnSync("bash", ["--noprofile", "--norc", "-s"], {
        cwd: REPOSITORY_ROOT,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          RUNNER_TEMP: directory,
          FIXTURE_REPOSITORY: repository
        },
        input: `
          gh() {
            case "$*" in
              "run list "*) printf '%s\\n' '[{"databaseId":7,"conclusion":"failure"},{"databaseId":8,"conclusion":"success"}]' ;;
              "run view 7 "*) printf '%s\\n' 'failed step log' ;;
              *) printf '%s\\n' '{}' ;;
            esac
          }
          ${collect?.run}
        `
      });
      expect(result.error).toBeUndefined();
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      const out = path.join(directory, "cloud-e2e-artifact");
      if (repository) {
        expect(
          await readFile(path.join(out, "gh-fixture-run-7.log"), "utf8")
        ).toBe("failed step log\n");
        await expect(
          readFile(path.join(out, "gh-fixture-run-8.log"), "utf8")
        ).rejects.toThrow();
      } else {
        expect(
          await readFile(path.join(out, "gh-fixture-repository.txt"), "utf8")
        ).toContain("no fixture repository to inspect");
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("mints a fresh least-privilege installation token immediately before diagnostics", async () => {
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    const jobSteps = steps(workflow.jobs?.["cloud-e2e"]);
    const tokenIndex = jobSteps.findIndex(
      (step) =>
        step.name ===
        "Create a fresh read-only GitHub App token for diagnostics"
    );
    const diagnosticsIndex = jobSteps.findIndex(
      (step) => step.name === "Collect gh diagnostics"
    );
    const token = jobSteps[tokenIndex];
    const diagnostics = jobSteps[diagnosticsIndex];

    expect(tokenIndex).toBeGreaterThan(0);
    expect(diagnosticsIndex).toBe(tokenIndex + 1);
    expect(token?.uses).toMatch(/^actions\/create-github-app-token@/);
    expect(token?.if).toContain("always()");
    expect(token?.["continue-on-error"]).toBe(true);
    expect(token?.with).toMatchObject({
      "permission-actions": "read",
      "permission-administration": "read",
      "permission-contents": "read",
      "permission-pull-requests": "read"
    });
    expect(
      Object.keys(token?.with ?? {}).filter((key) =>
        key.startsWith("permission-")
      )
    ).not.toContain("permission-workflows");
    expect(diagnostics?.env?.GH_TOKEN).toBe(
      "${{ steps.diagnostics-token.outputs.token }}"
    );
  });

  it("skips rather than fails while the fixture repository is unpublished", async () => {
    // This is scheduled, and the variable it needs is published by Terraform
    // that has not been applied. A job that fails every night for a reason
    // nobody in this repository can fix trains people to ignore the alert -
    // which is the one thing this tier cannot afford. Every step that would
    // touch the cloud is gated on the same resolved flag.
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    const [resolve, ...rest] = steps(workflow.jobs?.["cloud-e2e"]).slice(1);

    expect(resolve?.name).toBe("Resolve the fixture repository");
    expect(resolve?.run).toContain("configured=false");
    for (const step of rest) {
      // The artifact upload is the one deliberate exemption: it is `always()`
      // and nothing more, so a run that dies before the gate is even evaluated
      // still surfaces whatever it managed to write.
      if (step.uses?.startsWith("actions/upload-artifact@")) {
        expect(step.if).toBe("always()");
        continue;
      }
      expect(step.if).toContain("steps.fixture.outputs.configured == 'true'");
    }
  });

  it("resolves the fixture repository before spending time on a toolchain", async () => {
    // Ordering, not just gating: a skipped run should cost a checkout, not a
    // dependency install and a browser download.
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    const names = steps(workflow.jobs?.["cloud-e2e"]).map((step) => step.name);
    expect(names.indexOf("Resolve the fixture repository")).toBeLessThan(
      names.indexOf("Install dependencies")
    );
  });

  it("refuses to run when the published fixture and source pin disagree", async () => {
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    const verify = steps(workflow.jobs?.["cloud-e2e"]).find(
      (step) =>
        step.name === "Verify the published fixture repository matches the pin"
    );

    expect(verify?.if).toContain("steps.fixture.outputs.configured == 'true'");
    expect(verify?.run).toContain(
      "test/e2e-cloud/support/fixture-repository.ts"
    );
    expect(verify?.run).toContain("Refusing to run against an ambiguous scope");
  });
});

describe("cloud-e2e.yml Chromium install", () => {
  const STEP = "Install the Chromium browser";
  const INSTALL = "pnpm exec playwright install --with-deps chromium";
  const install = async () =>
    steps((await parseWorkflow(RUN_WORKFLOW)).jobs?.["cloud-e2e"]).find(
      (step) => step.name === STEP
    );

  it("fits both capped attempts and recovery inside the step limit", async () => {
    // A slow apt mirror once held the first attempt past the step limit, so a
    // capped attempt has to leave room for a second one.
    const step = await install();
    expect(step?.shell).toBe("bash");
    expect(step?.run).toContain(`timeout -k "$grace" "$cap" ${INSTALL}`);
    expect(step?.run).toContain(
      'sudo timeout -k "$grace" "$repair" dpkg --configure -a'
    );
    const value = (name: string) =>
      Number(new RegExp(`\\b${name}=(\\d+)\\b`).exec(step?.run ?? "")?.[1]);
    const [attempts, cap, grace, settle, repair] = [
      "attempts",
      "cap",
      "grace",
      "settle",
      "repair"
    ].map(value);
    // A slow package list fetch exceeded 40s and still held the lock 5s later.
    const HEADROOM_SECONDS = 10;
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(cap).toBeGreaterThan(40);
    expect(settle).toBeGreaterThan(5);
    expect(
      attempts * (cap + grace) +
        (attempts - 1) * (settle + repair + grace) +
        HEADROOM_SECONDS
    ).toBeLessThanOrEqual((step?.["timeout-minutes"] ?? 0) * 60);
  });

  it("requires successful browser setup without coupling AWS to Azure", async () => {
    const all = steps((await parseWorkflow(RUN_WORKFLOW)).jobs?.["cloud-e2e"]);
    const browser = await install();
    expect(browser?.id).toBe("chromium");
    expect(browser?.["continue-on-error"]).toBeUndefined();
    const azure = all.findIndex((step) => step.id === "azure");
    // The implicit success() skips Azure on failure but accepts a skipped
    // Chromium install on the Copilot app host.
    expect(azure).toBeGreaterThan(
      all.findIndex((step) => step.id === "chromium")
    );
    expect(all[azure]?.if).toBe("steps.fixture.outputs.configured == 'true'");
    for (const id of ["aws-app-token", "aws"]) {
      const condition = all.find((step) => step.id === id)?.if;
      expect(condition).toContain("&& steps.chromium.outcome == 'success' &&");
      expect(condition).not.toContain("steps.azure");
    }
    expect(all.find((step) => step.id === "aws-login")?.if).not.toContain(
      "steps.chromium"
    );
  });

  const attempt = ["timeout -k 5 60", INSTALL];
  const probe = "pgrep -x apt-get|dpkg";
  const wait = (seconds: number) => [
    ...Array.from({ length: seconds }, () => [probe, "sleep 1"]).flat(),
    probe
  ];
  const configure = "sudo timeout -k 5 10 dpkg --configure -a";
  it.each([
    {
      label: "the first attempt succeeds",
      outcomes: "0",
      busy: 0,
      repair: 0,
      status: 0,
      calls: attempt
    },
    {
      label: "a killed install leaves apt busy until the last check",
      outcomes: "137 0",
      busy: 20,
      repair: 0,
      status: 0,
      calls: [...attempt, ...wait(20), configure, ...attempt]
    },
    {
      label: "apt remains busy past the deadline",
      outcomes: "137",
      busy: 21,
      repair: 0,
      status: 1,
      error: "apt-get or dpkg still running",
      calls: [...attempt, ...wait(20)]
    },
    {
      label: "the process check fails",
      outcomes: "124",
      busy: 0,
      probeError: 2,
      repair: 0,
      status: 1,
      error: "Cannot check apt-get or dpkg activity",
      calls: [...attempt, probe]
    },
    {
      label: "dpkg repair fails",
      outcomes: "124",
      busy: 0,
      repair: 2,
      status: 1,
      error: "dpkg --configure -a failed",
      calls: [...attempt, probe, configure]
    },
    {
      label: "every attempt fails",
      outcomes: "124 1",
      busy: 0,
      repair: 0,
      status: 1,
      error: "Chromium install failed after 2 attempts (exit 1).",
      calls: [...attempt, probe, configure, ...attempt]
    }
  ])(
    "runs the install shell when $label",
    async ({ outcomes, busy, probeError, repair, status, calls, error }) => {
      const step = await install();
      expect(step?.run).toBeDefined();
      const directory = await mkdtemp(path.join(tmpdir(), "chromium-install-"));
      const log = path.join(directory, "calls");
      try {
        // Each install returns the next outcome; pgrep reports apt busy for
        // the first `busy` checks.
        const result = spawnSync("bash", ["--noprofile", "--norc", "-s"], {
          cwd: REPOSITORY_ROOT,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            CALLS: log,
            OUTCOMES: outcomes,
            BUSY: String(busy),
            PROBE_ERROR: String(probeError ?? 0),
            REPAIR: String(repair)
          },
          input: `
            read -ra outcomes <<<"$OUTCOMES"
            busy=$BUSY
            timeout() { echo "timeout $1 $2 $3" >>"$CALLS"; shift 3; "$@"; }
            pnpm() {
              echo "pnpm $*" >>"$CALLS"
              local next=\${outcomes[0]}
              outcomes=("\${outcomes[@]:1}")
              return "$next"
            }
            pgrep() {
              echo "pgrep $*" >>"$CALLS"
              if (( PROBE_ERROR )); then return "$PROBE_ERROR"; fi
              busy=$((busy - 1))
              [[ $busy -ge 0 ]]
            }
            sleep() { echo "sleep $*" >>"$CALLS"; }
            sudo() { echo "sudo $*" >>"$CALLS"; return "$REPAIR"; }
            ${step?.run}
          `
        });
        expect(result.error).toBeUndefined();
        expect(result.stderr).toBe("");
        expect(result.status).toBe(status);
        expect((await readFile(log, "utf8")).trimEnd().split("\n")).toEqual(
          calls
        );
        if (outcomes !== "0")
          expect(result.stdout).toContain(
            `::warning::Chromium install attempt 1 failed (exit ${outcomes.split(" ")[0]}`
          );
        if (error) expect(result.stdout).toContain(`::error::${error}`);
        else expect(result.stdout).not.toContain("::error::");
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );
});

describe("cloud-e2e.yml AWS steps", () => {
  const job = async () =>
    (await parseWorkflow(RUN_WORKFLOW)).jobs?.["cloud-e2e"];
  const step = async (id: string) =>
    steps(await job()).find((item) => item.id === id);
  const AWS_STEPS = ["aws-config", "aws-login", "aws-app-token", "aws"];

  it("runs after Azure's journey, even when it failed, with no GitHub environment", async () => {
    const all = steps(await job());
    const index = (id: string) => all.findIndex((item) => item.id === id);
    expect(index("azure")).toBeGreaterThan(-1);
    expect(all[index("azure")]?.name).toBe("Run Azure Cloud E2E");
    expect(all[index("aws")]?.name).toBe("Run AWS Cloud E2E");
    for (const [before, after] of AWS_STEPS.map((id, i) => [
      i === 0 ? "azure" : AWS_STEPS[i - 1],
      id
    ]))
      expect(index(before)).toBeLessThan(index(after));
    // `!cancelled()` runs a step after a failed one; a plain condition doesn't.
    for (const id of AWS_STEPS)
      expect((await step(id))?.if).toMatch(/^\$\{\{ !cancelled\(\) && /);
    // A GitHub environment would change the OIDC subject, which the test
    // role's trust policy pins to this repository's main branch.
    expect(
      (await job()) as WorkflowJob & { environment?: unknown }
    ).not.toHaveProperty("environment");
  });

  it("skips the AWS journey until its variables are set, and on the Copilot app host", async () => {
    const check = await step("aws-config");
    expect(check?.env?.AWS_TEST_ROLE_ARN).toBe(
      "${{ vars.AIEXT_CLOUD_E2E_AWS_ROLE_ARN }}"
    );
    const directory = await mkdtemp(path.join(tmpdir(), "aws-config-"));
    try {
      for (const [host, role, configured, notice] of [
        ["harness", "", "false", "AIEXT_CLOUD_E2E_AWS_ROLE_ARN is not set"],
        [
          "copilot-app",
          "arn:aws:iam::123456789012:role/ai-extensions-cloud-e2e",
          "false",
          "runs only on the harness host"
        ],
        [
          "harness",
          "arn:aws:iam::123456789012:role/ai-extensions-cloud-e2e",
          "true",
          ""
        ]
      ]) {
        const output = path.join(directory, `output-${host}-${configured}`);
        const summary = path.join(directory, `summary-${host}-${configured}`);
        const result = spawnSync("bash", ["--noprofile", "--norc", "-s"], {
          input: check?.run,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH ?? "",
            RADIUS_CLOUD_E2E_CANVAS_HOST: host,
            AWS_TEST_ROLE_ARN: role,
            GITHUB_OUTPUT: output,
            GITHUB_STEP_SUMMARY: summary
          }
        });
        expect(result.status).toBe(0);
        expect(await readFile(output, "utf8")).toBe(
          `configured=${configured}\n`
        );
        if (notice) expect(result.stdout).toContain(`::notice::`);
        if (notice) expect(result.stdout).toContain(notice);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("signs in to the test role for the role's full six hours", async () => {
    const login = await step("aws-login");
    expect(login?.uses).toMatch(
      /^aws-actions\/configure-aws-credentials@[0-9a-f]{40}$/
    );
    expect(login?.with).toEqual({
      "role-to-assume": "${{ vars.AIEXT_CLOUD_E2E_AWS_ROLE_ARN }}",
      "aws-region": "${{ vars.AIEXT_CLOUD_E2E_AWS_REGION }}",
      "role-session-name": "cloud-e2e-${{ github.run_id }}",
      // The role's MaxSessionDuration. It must outlast the AWS suite and its
      // teardown, which start after Azure's share of the job.
      "role-duration-seconds": 21600
    });
    expect(21600 / 60).toBeGreaterThan(
      selectCloudSuite("aws", "harness", "s3-case").globalTimeout / 60_000 + 25
    );
  });

  it("gives the AWS run a fresh token and every AWS value its configuration reads", async () => {
    const token = await step("aws-app-token");
    expect(token?.uses).toMatch(/^actions\/create-github-app-token@/);
    expect(
      Object.keys(token?.with ?? {}).filter((key) =>
        key.startsWith("permission-")
      )
    ).toEqual([]);
    const run = await step("aws");
    expect(run?.run).toBe("pnpm run test:cloud");
    expect(run?.["working-directory"]).toBe("packages/adapter-canvas");
    expect(run?.env).toMatchObject({
      RADIUS_CLOUD_E2E_CLOUD: "aws",
      AIEXT_CLOUD_E2E_FIXTURE_REPOSITORY:
        "${{ steps.fixture.outputs.full-name }}",
      GH_TOKEN: "${{ steps.aws-app-token.outputs.token }}",
      CLOUD_E2E_BOT_INSTALLATION_ID:
        "${{ steps.aws-app-token.outputs.installation-id }}",
      CLOUD_E2E_BOT_CLIENT_ID: "${{ secrets.CLOUD_E2E_BOT_CLIENT_ID }}",
      CLOUD_E2E_BOT_PRIVATE_KEY: "${{ secrets.CLOUD_E2E_BOT_PRIVATE_KEY }}",
      GH_PACKAGES_TOKEN: "${{ secrets.GH_RAD_CI_BOT_PAT }}",
      GH_PACKAGES_USER: "${{ secrets.CLOUD_E2E_PACKAGES_USER }}"
    });
    for (const name of AWS_JOURNEY_VARIABLES)
      expect(run?.env?.[name]).toBe(`\${{ vars.${name} }}`);
    expect(run?.["continue-on-error"]).toBeUndefined();
  });

  it("scales the node groups to zero after any AWS run, and fails when it can't", async () => {
    const scale = steps(await job()).find(
      (item) => item.name === "Scale the AWS node groups to zero"
    );
    expect(scale?.if).toBe(
      "${{ always() && steps.fixture.outputs.configured == 'true' && steps.aws-login.outcome == 'success' }}"
    );
    const directory = await mkdtemp(path.join(tmpdir(), "aws-scale-"));
    try {
      const log = path.join(directory, "calls");
      const fake = path.join(directory, "aws");
      // Answers describe-nodegroup from SIZES_<group>, or fails for "error".
      await writeFile(
        fake,
        [
          "#!/usr/bin/env bash",
          `echo "$*" >>"${log}"`,
          'if [[ "$2" == describe-nodegroup ]]; then',
          '  for arg; do [[ -n "${next:-}" ]] && group="$arg" && break; [[ "$arg" == --nodegroup-name ]] && next=1; done',
          '  var="SIZES_$group"; value="${!var}"',
          '  [[ "$value" == error ]] && { echo "AccessDenied" >&2; exit 254; }',
          '  printf "%s\\n" "$value"',
          "fi"
        ].join("\n"),
        { mode: 0o755 }
      );
      const run = async (sizes: Record<string, string>) => {
        await rm(log, { force: true });
        const result = spawnSync("bash", ["--noprofile", "--norc", "-s"], {
          input: scale?.run,
          encoding: "utf8",
          env: {
            PATH: `${directory}:${process.env.PATH ?? ""}`,
            AWS_MAIN_REGION: "us-east-2",
            AWS_MAIN_CLUSTER: "ai-extensions-e2e-use2",
            SIZES_default: sizes.default,
            SIZES_isolated: sizes.isolated
          }
        });
        const calls = (await readFile(log, "utf8").catch(() => ""))
          .split("\n")
          .filter((line) => line.includes("update-nodegroup-config"));
        return { status: result.status, stdout: result.stdout, calls };
      };
      expect(await run({ default: "0\t0", isolated: "0\t0" })).toMatchObject({
        status: 0,
        calls: []
      });
      expect(await run({ default: "0\t2", isolated: "0\t0" })).toMatchObject({
        status: 0,
        calls: [
          "eks update-nodegroup-config --region us-east-2 --cluster-name ai-extensions-e2e-use2 --nodegroup-name default --scaling-config minSize=0,desiredSize=0"
        ]
      });
      const failed = await run({ default: "error", isolated: "0\t1" });
      expect(failed.status).toBe(1);
      expect(failed.stdout).toContain(
        "::error::Could not read node group default."
      );
      expect(failed.calls).toHaveLength(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("collects AWS diagnostics without replacing the journey's result", async () => {
    const collect = steps(await job()).find(
      (item) => item.name === "Collect AWS diagnostics"
    );
    expect(collect?.if).toBe(
      "${{ always() && steps.fixture.outputs.configured == 'true' && steps.aws-login.outcome == 'success' }}"
    );
    expect(collect?.["continue-on-error"]).toBe(true);
    expect(collect?.run).toContain('out="$RUNNER_TEMP/cloud-e2e-artifact"');
  });

  it("names each cloud's result in the scheduled failure issue", async () => {
    const workflow = await parseWorkflow(RUN_WORKFLOW);
    expect(workflow.jobs?.["cloud-e2e"]?.outputs).toEqual({
      azure: "${{ steps.azure.outcome || 'skipped' }}",
      aws: "${{ steps.aws.outcome || 'skipped' }}"
    });
    const result = steps(workflow.jobs?.["notify-scheduled-result"])[0]?.env
      ?.RESULT;
    expect(result).toContain("Azure ${{ needs.cloud-e2e.outputs.azure");
    expect(result).toContain("AWS ${{ needs.cloud-e2e.outputs.aws");
  });

  it("opens the issue named by its schedule, so a run that passes clears only its own", async () => {
    const notify = steps(
      (await parseWorkflow(RUN_WORKFLOW)).jobs?.["notify-scheduled-result"]
    )[0];
    const title = (cron: string) =>
      evaluateWorkflowValue(notify?.env?.ISSUE_TITLE ?? "", scheduledRun(cron));
    expect([NIGHTLY, WEEKLY_FORCE_DELETE, WEEKLY_S3].map(title)).toEqual([
      "Cloud E2E scheduled failure",
      "Cloud E2E weekly force-delete case failure",
      "Cloud E2E weekly S3 case failure"
    ]);
    expect(notify?.run).toContain('title="$ISSUE_TITLE"');
    expect(notify?.run).not.toContain('title="Cloud E2E scheduled failure"');
  });

  it.each([
    [
      "a weekly run whose AWS case skipped",
      WEEKLY_FORCE_DELETE,
      "success",
      "skipped",
      1,
      "create"
    ],
    ["a weekly run that passed", WEEKLY_S3, "success", "success", 0, "none"],
    [
      "a weekly run that passed after a failure",
      WEEKLY_S3,
      "success",
      "success",
      0,
      "close"
    ],
    ["a nightly run that failed", NIGHTLY, "failure", "failure", 1, "comment"]
  ] as const)(
    "fails the run for %s, after reporting it",
    async (_label, cron, result, aws, status, action) => {
      requireStepBash();
      const notify = steps(
        (await parseWorkflow(RUN_WORKFLOW)).jobs?.["notify-scheduled-result"]
      )[0];
      const run = {
        ...scheduledRun(cron),
        needs: { "cloud-e2e": { result, outputs: { aws } } }
      };
      // The step's env as GitHub sets it: each expression evaluated for this
      // run, and a boolean written as "true" or "false".
      const env = Object.fromEntries(
        Object.entries(notify?.env ?? {}).map(([name, value]) => [
          name,
          String(evaluateWorkflowValue(value, run) ?? "")
        ])
      );
      const open = action === "comment" || action === "close";
      const outcome = spawnSync("bash", ["--noprofile", "--norc", "-s"], {
        cwd: REPOSITORY_ROOT,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          ...env,
          GH_TOKEN: "",
          GITHUB_REPOSITORY: "radius-project/ai-extensions",
          GITHUB_SERVER_URL: "https://github.com",
          GITHUB_RUN_ID: "9"
        },
        input: `
          gh() {
            case "$1 $2" in
              "issue list") ${open ? "echo 41" : "true"} ;;
              "issue create"|"issue comment"|"issue close") echo "$1 $2" >&3 ;;
              *) echo "unexpected gh $*" >&2; return 1 ;;
            esac
          }
          exec 3>&1
          ${notify?.run}
        `
      });
      expect(outcome.status).toBe(status);
      const reported = outcome.stdout
        .split("\n")
        .filter((line) => line.startsWith("issue "));
      expect(reported).toEqual(action === "none" ? [] : [`issue ${action}`]);
      if (status === 1)
        expect(outcome.stdout).toContain(
          "::error::The scheduled Cloud E2E workflow failed:"
        );
    }
  );

  it.each([
    [NIGHTLY, "success", "success", false],
    [NIGHTLY, "success", "skipped", false],
    [NIGHTLY, "failure", "failure", true],
    [WEEKLY_FORCE_DELETE, "success", "success", false],
    // A weekly run that didn't run its AWS case, or didn't pass it, failed.
    [WEEKLY_FORCE_DELETE, "success", "skipped", true],
    [WEEKLY_S3, "success", "skipped", true],
    [WEEKLY_S3, "failure", "failure", true]
  ] as const)(
    "reports the %s run with job %s and AWS %s as failed: %s",
    async (cron, result, aws, failed) => {
      const notify = steps(
        (await parseWorkflow(RUN_WORKFLOW)).jobs?.["notify-scheduled-result"]
      )[0];
      const run = {
        ...scheduledRun(cron),
        needs: { "cloud-e2e": { result, outputs: { aws } } }
      };
      expect(
        evaluateWorkflowValue(notify?.env?.SCHEDULE_FAILED ?? "", run)
      ).toBe(failed);
    }
  );
});

describe("cloud-e2e-cleanup.yml", () => {
  const RESET_STEP = "Reset the fixture default branch under the shared lease";
  const scopeSteps = (workflow: Workflow) => steps(workflow.jobs?.scope);
  const resetSteps = (workflow: Workflow) =>
    steps(workflow.jobs?.["reset-fixture"]);

  it("requests Actions write access for Radius cleanup dispatch without package write", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const token = steps(workflow.jobs?.["purge-azure"]).find((step) =>
      step.uses?.startsWith("actions/create-github-app-token@")
    );

    expect(token?.with?.["permission-actions"]).toBe("write");
    expect(token?.with?.["permission-environments"]).toBe("write");
    // Deleting a deployment record is a write, and the records outlive the
    // environment that names them, so environment write alone is not enough.
    expect(token?.with?.["permission-deployments"]).toBe("write");
    // Deleting a repository environment needs Administration write.
    expect(token?.with?.["permission-administration"]).toBe("write");
    // cloud-e2e.yml mints its journey token with no permission inputs, so any
    // grant added to this installation widens that token too.
    expect(token?.with?.["permission-packages"]).toBeUndefined();
    // Branch and pull request writes belong to reset-fixture alone.
    expect(token?.with?.["permission-contents"]).toBe("read");
    expect(token?.with?.["permission-pull-requests"]).toBeUndefined();

    const resetToken = resetSteps(workflow).find((step) =>
      step.uses?.startsWith("actions/create-github-app-token@")
    );
    expect(resetToken?.with).toMatchObject({
      "permission-actions": "read",
      "permission-contents": "write",
      "permission-pull-requests": "write"
    });
    expect(resetToken?.with?.["permission-administration"]).toBeUndefined();
    expect(resetToken?.with?.["permission-packages"]).toBeUndefined();
  });

  // GitHub expressions treat the number 0 as false, so a numeric input of 0
  // would fall back to the default and never delete everything.
  it("accepts max_age_hours as a string input that defaults to 6", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const text = await readWorkflow(CLEANUP_WORKFLOW);
    const validate = scopeSteps(workflow).find(
      (step) => step.name === "Validate max_age_hours"
    );

    expect(text).toMatch(
      /max_age_hours:\n\s+description: >-[\s\S]*?\n\s+type: string\n\s+required: false\n\s+default: "6"\n/
    );
    expect((workflow as { env?: Record<string, string> }).env).toEqual({
      MAX_AGE_HOURS: "${{ inputs.max_age_hours || '6' }}"
    });
    expect(validate?.run).toContain("^[0-9]+$");
  });

  it.each([
    ["6", 0],
    ["0", 0],
    ["720", 0],
    ["721", 1],
    ["-1", 1],
    ["six", 1],
    ["", 1]
  ] as const)("validates max_age_hours=%j", async (value, status) => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const validate = scopeSteps(workflow).find(
      (step) => step.name === "Validate max_age_hours"
    );
    const directory = await mkdtemp(path.join(tmpdir(), "max-age-"));
    try {
      const result = spawnSync("bash", ["--noprofile", "--norc", "-s"], {
        cwd: REPOSITORY_ROOT,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          MAX_AGE_HOURS: value,
          GITHUB_STEP_SUMMARY: path.join(directory, "summary.md")
        },
        input: `set -euo pipefail\n${validate?.run}`
      });
      expect(result.status).toBe(status);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("gates the reset on final checks that ignore age", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const azure = steps(workflow.jobs?.["purge-azure"]);
    const reset = resetSteps(workflow);
    const azureGate = azure.at(-1);
    const gateIndex = reset.findIndex(
      (step) => step.id === "pre-reset-verification"
    );
    const resetIndex = reset.findIndex((step) => step.name === RESET_STEP);

    // Azure's cloud-side check is the Azure job's last step, so the job
    // succeeds only when it passes.
    expect(azureGate?.id).toBe("azure-verification");
    for (const check of [
      "selectNamedApplications",
      "selectLeakedClusterWorkloads",
      "cleanup_namespace_probe",
      "max_age_hours=0"
    ])
      expect(azureGate?.run).toContain(check);

    // Every cloud's GitHub state is checked once, just before the reset.
    expect(gateIndex).toBeGreaterThanOrEqual(0);
    expect(resetIndex).toBe(gateIndex + 1);
    for (const check of [
      "selectPrefixedEnvironments",
      "selectStatePackages",
      "max_age_hours=0"
    ])
      expect(reset[gateIndex]?.run).toContain(check);
    expect(reset[gateIndex]?.env).toMatchObject({
      AZURE_ENVIRONMENT_PREFIX: "${{ needs.scope.outputs.environment-prefix }}",
      AWS_ENVIRONMENT_PREFIX:
        "${{ needs.scope.outputs.aws-environment-prefix }}"
    });
  });

  // The gate deletes nothing, so it must report state that the delete steps
  // safely skip: an application that setup did not tag, a Pod whose
  // Deployment is already gone, and a legacy resource group that the purge
  // skipped or is still deleting.
  it.each([
    {
      case: "untagged application",
      application: true,
      terminatingPod: false,
      legacyGroup: false,
      findings: ["Entra application untagged-object (appId untagged-app)"]
    },
    {
      case: "terminating Pod of a deleted Deployment",
      application: false,
      terminatingPod: true,
      legacyGroup: false,
      findings: [
        "cluster ReplicaSet default/web-7d9",
        "cluster Pod default/web-7d9-a"
      ]
    },
    {
      case: "legacy resource group",
      application: false,
      terminatingPod: false,
      legacyGroup: true,
      findings: [
        `Azure resource group ${RESOURCE_GROUP_PREFIX}legacy (workflow run 42)`
      ]
    },
    {
      case: "clean fixture",
      application: false,
      terminatingPod: false,
      legacyGroup: false,
      findings: []
    }
  ])(
    "runs the Azure gate: $case",
    async ({ application, terminatingPod, legacyGroup, findings }) => {
      const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
      const job = workflow.jobs?.["purge-azure"];
      const gate = steps(job).find((step) => step.id === "azure-verification");
      const kube = new FakeKubernetes();
      kube.addCluster(CLUSTER);
      addDefaultServiceAccount(kube, "default");
      if (terminatingPod) {
        addStaleWorkloads(kube, { deployment: true });
        startRadiusBackgroundDelete(kube);
      }
      const command = await startFakeKubectl(new FakeKubectl(kube, CLUSTER));
      const directory = await mkdtemp(path.join(tmpdir(), "azure-gate-"));
      const applications = JSON.stringify(
        application ?
          [
            {
              id: "untagged-object",
              appId: "untagged-app",
              displayName: "radius-deploy-owner-fixture-repo",
              tags: []
            }
          ]
        : []
      );
      // Only the tagged group is the suite's. The shared cluster's group and
      // an untagged group with the same prefix are never reported.
      const groups = JSON.stringify([
        ...(legacyGroup ?
          [
            {
              name: `${RESOURCE_GROUP_PREFIX}legacy`,
              tags: { "radius-canvas-e2e": "true", "github-run-id": "42" }
            }
          ]
        : []),
        {
          name: `${RESOURCE_GROUP_PREFIX}shared`,
          tags: { "radius-canvas-e2e": "true", "github-run-id": "7" }
        },
        { name: `${RESOURCE_GROUP_PREFIX}other`, tags: {} }
      ]);
      const stubs = [
        shellPrelude(6),
        command.shellFunction,
        'timeout() { shift; "$@"; }',
        `az() { case "$1 $2" in "ad app") echo '${applications}' ;; "group list") echo '${groups}' ;; *) echo "az stub: unexpected az $*" >&2; return 99 ;; esac; }`
      ].join("\n");
      try {
        const result = await runScript(`${stubs}\n${gate?.run}`, {
          PATH: process.env.PATH,
          RUNNER_TEMP: directory,
          GITHUB_STEP_SUMMARY: path.join(directory, "summary.md"),
          APPLICATION_NAME: "radius-deploy-owner-fixture-repo",
          ENVIRONMENT_PREFIX: "radtest-",
          FIXTURE_APPLICATION: FIXTURE_APP,
          RADIUS_ENVIRONMENT_NAMESPACE: FIXTURE_NAMESPACE,
          RADIUS_CLEANUP_KINDS: job?.env?.RADIUS_CLEANUP_KINDS,
          RESOURCE_GROUP_PREFIX,
          SHARED_RESOURCE_GROUP: `${RESOURCE_GROUP_PREFIX}shared`,
          SUBSCRIPTION_ID: "00000000-0000-0000-0000-000000000000"
        });
        expect(result.stderr).not.toMatch(/error|unbound|unexpected/i);
        expect(result.status).toBe(findings.length > 0 ? 1 : 0);
        for (const finding of findings)
          expect(result.stdout).toContain(`  - ${finding}`);
        if (findings.length === 0)
          expect(result.stdout).not.toContain("Leaked Azure state remains");
        expect(result.stdout).not.toContain("ServiceAccount");
        expect(result.stdout).not.toContain(`${RESOURCE_GROUP_PREFIX}shared`);
        expect(result.stdout).not.toContain(`${RESOURCE_GROUP_PREFIX}other`);
      } finally {
        await command.close();
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  // Each cloud's job leaves the other cloud's environments alone, so this is
  // the one check that sees both. A package with no readable timestamp is
  // state the delete steps skip, so it must still block the reset.
  it.each([
    {
      case: "an Azure environment and an undated Azure package",
      environments: ["radtest-abc"],
      packages: ["fixture-repo-radius-state-radtest-abc-0123456789ab"],
      status: 1
    },
    {
      case: "an AWS environment and its package",
      environments: ["radtest-aws-abc"],
      packages: ["fixture-repo-radius-state-radtest-aws-abc-0123456789ab"],
      status: 1
    },
    {
      case: "a clean fixture",
      environments: ["production"],
      packages: ["radius-project-canvas"],
      status: 0
    },
    // Every environment the suite creates starts with `radtest-`, so the gate
    // checks only the clouds' prefixes, not the bare state prefix.
    {
      case: "state for an environment the suite did not create",
      environments: ["production"],
      packages: ["fixture-repo-radius-state-production-0123456789ab"],
      status: 0
    }
  ])(
    "runs the final reset gate: $case",
    async ({ environments, packages, status }) => {
      requireStepBash();
      const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
      const gate = resetSteps(workflow).find(
        (step) => step.id === "pre-reset-verification"
      );
      const directory = await mkdtemp(path.join(tmpdir(), "reset-gate-"));
      const environmentPage = JSON.stringify([
        { environments: environments.map((name) => ({ name })) }
      ]);
      const packagePage = JSON.stringify([packages.map((name) => ({ name }))]);
      const stubs = [
        'timeout() { shift; "$@"; }',
        `gh() { case "$*" in *environments*) echo '${environmentPage}' ;; *packages*) echo '${packagePage}' ;; *) return 99 ;; esac; }`
      ].join("\n");
      try {
        const result = spawnSync("bash", ["--noprofile", "--norc", "-s"], {
          cwd: REPOSITORY_ROOT,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            RUNNER_TEMP: directory,
            GITHUB_STEP_SUMMARY: path.join(directory, "summary.md"),
            GH_PACKAGES_TOKEN: "packages-token",
            FIXTURE_OWNER: "owner",
            FIXTURE_REPOSITORY: "owner/fixture-repo",
            AZURE_ENVIRONMENT_PREFIX: ENVIRONMENT_NAME_PREFIX,
            AWS_ENVIRONMENT_PREFIX: AWS_ENVIRONMENT_NAME_PREFIX
          },
          input: `${stubs}\n${gate?.run}`
        });
        expect(result.stderr).not.toMatch(/error|unbound/i);
        expect(result.status).toBe(status);
        if (status === 0)
          expect(result.stdout).not.toContain("Leaked state remains");
        else {
          for (const name of environments)
            expect(result.stdout).toContain(
              `Radius environment (GitHub Environment) ${name}`
            );
          for (const name of packages)
            expect(result.stdout).toContain(`GHCR state package ${name}`);
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it("deletes legacy resource groups only after the Radius applications on them", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const purge = steps(workflow.jobs?.["purge-azure"]);
    const radiusIndex = purge.findIndex(
      (step) =>
        step.name === "Delete stale Radius applications before recovery state"
    );
    const legacyIndex = purge.findIndex((step) =>
      step.run?.includes("selectTestResourceGroups")
    );

    expect(radiusIndex).toBeGreaterThanOrEqual(0);
    expect(legacyIndex).toBeGreaterThan(radiusIndex);
    expect(purge[legacyIndex]?.if).toContain(
      "steps.radius-app-cleanup.outcome == 'success'"
    );
  });

  it("deletes stale Radius applications before recovery inputs", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const purge = steps(workflow.jobs?.["purge-azure"]);
    const radiusCleanup = purge.find(
      (step) =>
        step.name === "Delete stale Radius applications before recovery state"
    );
    const fallbackProtectedSteps = purge.filter((step) =>
      [
        "Purge leaked Entra service principals and applications",
        "Purge stale GitHub deployment records",
        "List and delete Radius environments"
      ].includes(step.name ?? "")
    );

    expect(radiusCleanup?.run).toContain(
      "gh workflow run delete-application.yml"
    );
    expect(radiusCleanup?.run).toContain('gh run watch "$run_id"');
    // The purge job installs no packages, so each module the step imports
    // must load with node alone and export the function the step reads.
    const imports = [
      ...(radiusCleanup?.run ?? "").matchAll(
        /const \{ (\w+) \} = await import\(\s*"([^"]+)"\s*\)/g
      )
    ].map(([, name, module]) => [name, module]);
    expect(imports).toEqual([
      [
        "selectExpiredEnvironments",
        "./packages/adapter-canvas/test/e2e-cloud/support/cloud-cleanup.ts"
      ],
      [
        "findRunByTitle",
        "./packages/adapter-canvas/test/e2e-cloud/support/workflow-run-discovery.ts"
      ],
      [
        "selectUnfinishedDeleteRuns",
        "./packages/adapter-canvas/test/e2e-cloud/support/cloud-cleanup.ts"
      ]
    ]);
    for (const [name, module] of imports) {
      const importResult = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `const loaded = await import(${JSON.stringify(module)}); if (typeof loaded[${JSON.stringify(name)}] !== "function") process.exit(2);`
        ],
        {
          cwd: REPOSITORY_ROOT,
          encoding: "utf8"
        }
      );
      expect(importResult).toMatchObject({
        status: 0,
        stderr: ""
      });
    }
    expect(fallbackProtectedSteps).toHaveLength(3);
    for (const step of fallbackProtectedSteps) {
      expect(step.if).toContain(
        "steps.radius-app-cleanup.outcome == 'success'"
      );
      expect(step.if).toContain(
        "steps.cluster-workload-cleanup.outcome == 'success'"
      );
      expect(step.if).toContain(
        "steps.shared-resource-cleanup.outcome == 'success'"
      );
    }
  });

  // Fallback branches and the default branch hold the delete workflows a retry
  // needs, and neither belongs to one cloud. So both wait until every cloud's
  // resources are gone, and any failed step there keeps them.
  // The alert treats a skipped job as fine. reset-fixture skips only when a
  // cloud job left resources, and that job's failure raises the alert.
  it("alerts on a failure in any cleanup job", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const notify = workflow.jobs?.["notify-scheduled-result"];
    const others = Object.keys(workflow.jobs ?? {}).filter(
      (name) => name !== "notify-scheduled-result"
    );

    expect([notify?.needs].flat().sort()).toEqual([...others].sort());
    expect(steps(notify)[0]?.env?.SCHEDULE_FAILED).toBe(
      "${{ contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled') }}"
    );
  });

  it("touches recovery workflows only after every cloud's resources are gone", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const resetJob = workflow.jobs?.["reset-fixture"];
    const reset = resetSteps(workflow);
    const resetStep = reset.find((step) => step.name === RESET_STEP);
    const recoverySteps = reset.filter(
      (step) =>
        step.run?.includes("-X DELETE") || step.run?.includes("-X PATCH")
    );

    // Every cloud's job, now and later, must be a prerequisite.
    const cloudJobs = Object.keys(workflow.jobs ?? {}).filter((name) =>
      name.startsWith("purge-")
    );
    expect(cloudJobs).toContain("purge-azure");
    expect(resetJob?.needs).toEqual(["scope", ...cloudJobs]);
    // A failed Radius delete fails its cloud's job, so the gate reads each
    // job's resources-deleted output rather than its result. A cancelled run
    // never resets, and scope must have passed.
    expect(resetJob?.if).toMatch(/^\$\{\{ !cancelled\(\) && /);
    expect(resetJob?.if).not.toMatch(/always\(\)|failure\(\)/);
    expect(resetJob?.if).toContain("needs.scope.result == 'success'");
    for (const job of cloudJobs) {
      expect(resetJob?.if).toContain(
        `needs.${job}.outputs.resources-deleted == 'true'`
      );
      expect(resetJob?.if).not.toContain(`needs.${job}.result`);
    }
    expect(recoverySteps.map((step) => step.name)).toEqual([
      "Purge stale workflow fallback pull requests and branches",
      RESET_STEP
    ]);
    for (const prerequisite of [
      "fallback-ref-cleanup",
      "pre-reset-verification"
    ])
      expect(resetStep?.if).toContain(
        `steps.${prerequisite}.outcome == 'success'`
      );
    // The cloud jobs never write to branches or pull requests.
    for (const job of ["scope", ...cloudJobs])
      for (const step of steps(workflow.jobs?.[job]))
        expect(step.run ?? "").not.toMatch(/git\/refs|pulls\//);
  });

  // Only the Radius application delete may fail when Azure reports that
  // every resource is gone, and only when every delete run it started has
  // finished. Every other delete step and the leak check must pass; the two
  // that skip after a failed Radius delete must not fail.
  it("reports Azure resources deleted only when every direct delete and the leak check passed", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const job = workflow.jobs?.["purge-azure"] as WorkflowJob & {
      outputs?: Record<string, string>;
    };
    const output = job.outputs?.["resources-deleted"] ?? "";
    const ids = steps(job)
      .map((step) => step.id)
      .filter((id): id is string => Boolean(id));
    const required = [
      "cluster-workload-cleanup",
      "shared-resource-cleanup",
      "ghcr-state-cleanup",
      "entra-identity-cleanup",
      "deployment-records-cleanup",
      "environment-cleanup",
      "azure-verification"
    ];
    const notFailed = [
      "legacy-resource-group-cleanup",
      "stale-ghcr-state-cleanup"
    ];
    // Every step that deletes or checks has an id, so none is left out.
    expect(
      steps(job)
        .filter((step) => !step.id && step.run)
        .map((step) => step.name)
    ).toEqual(["Pick the cleanup cutoff"]);
    expect(ids.sort()).toEqual(
      [
        "azure-login",
        "app-token",
        "radius-app-cleanup",
        ...required,
        ...notFailed
      ].sort()
    );
    expect(output.startsWith("${{ ") && output.endsWith(" }}")).toBe(true);
    expect(output.slice(4, -3).split(" && ").sort()).toEqual(
      [
        "steps.radius-app-cleanup.outputs.delete-runs-settled == 'true'",
        ...required.map((id) => `steps.${id}.outcome == 'success'`),
        ...notFailed.map((id) => `steps.${id}.outcome != 'failure'`)
      ].sort()
    );
    expect(output).not.toContain("steps.radius-app-cleanup.outcome");

    const evaluate = (
      changes: Record<string, { outcome?: string; outputs?: object }>
    ) =>
      evaluateWorkflowValue(output, {
        steps: {
          "radius-app-cleanup": {
            outcome: "success",
            outputs: { "delete-runs-settled": "true" }
          },
          ...Object.fromEntries(
            [...required, ...notFailed].map((id) => [
              id,
              { outcome: "success" }
            ])
          ),
          ...changes
        }
      });
    const radiusFailed = {
      "radius-app-cleanup": {
        outcome: "failure",
        outputs: { "delete-runs-settled": "true" }
      },
      "legacy-resource-group-cleanup": { outcome: "skipped" },
      "stale-ghcr-state-cleanup": { outcome: "skipped" }
    };
    expect(evaluate({})).toBe(true);
    // The delete runs failed and finished, and the sweeps removed the rest.
    expect(evaluate(radiusFailed)).toBe(true);
    // A delete run that may still be running holds back the reset.
    expect(
      evaluate({
        ...radiusFailed,
        "radius-app-cleanup": {
          outcome: "failure",
          outputs: { "delete-runs-settled": "false" }
        }
      })
    ).toBe(false);
    // A Radius step that did not run reports nothing, which is not proof.
    expect(
      evaluate({ "radius-app-cleanup": { outcome: "skipped", outputs: {} } })
    ).toBe(false);
    expect(
      evaluate({ "legacy-resource-group-cleanup": { outcome: "failure" } })
    ).toBe(false);
    // The leak check finds the legacy groups a skipped purge leaves.
    expect(
      evaluate({
        ...radiusFailed,
        "azure-verification": { outcome: "failure" }
      })
    ).toBe(false);
  });

  // The step reports settled only when no Azure delete run can still be
  // running: every run it started finished or was never started, and GitHub
  // lists no other unfinished Azure delete run. Any doubt reports false.
  it.each([
    { case: "every delete run succeeded", status: 0, settled: "true" },
    {
      case: "a delete run failed and finished",
      watch: "fail",
      status: 1,
      settled: "true"
    },
    {
      case: "the watch stopped while the run was in progress",
      watch: "fail",
      view: "in_progress",
      status: 1,
      settled: "false"
    },
    {
      case: "the run status could not be read",
      watch: "fail",
      view: "error",
      status: 1,
      settled: "false"
    },
    {
      case: "the dispatched run could not be found",
      discovery: "none",
      status: 1,
      settled: "false"
    },
    {
      case: "listing runs failed while finding the dispatched run",
      discovery: "list-fails",
      status: 1,
      settled: "false"
    },
    {
      case: "two runs had the dispatched run's title",
      discovery: "duplicate",
      status: 1,
      settled: "false"
    },
    {
      case: "a newer AWS delete run started at the same time",
      discovery: "with-aws",
      status: 0,
      settled: "true"
    },
    {
      case: "the dispatch had no clear answer",
      dispatch: "server-error",
      status: 1,
      settled: "false"
    },
    {
      case: "GitHub rejected the dispatch",
      dispatch: "rejected",
      status: 1,
      settled: "true"
    },
    {
      case: "an older Azure delete run for a deleted environment is unfinished",
      unfinished: "older-azure",
      status: 1,
      settled: "false"
    },
    {
      case: "only an AWS delete run is unfinished",
      unfinished: "aws",
      status: 0,
      settled: "true"
    },
    {
      case: "unfinished delete runs could not be listed",
      unfinished: "list-fails",
      status: 1,
      settled: "false"
    },
    {
      case: "the run listing returned fewer runs than its total",
      unfinished: "incomplete",
      status: 1,
      settled: "false"
    },
    {
      case: "the environments could not be listed",
      environments: "fails",
      status: 1,
      settled: "false"
    }
  ])(
    "reports whether Azure delete runs settled: $case",
    async ({
      dispatch = "ok",
      discovery = "found",
      watch = "ok",
      view = "completed",
      unfinished = "none",
      environments = "ok",
      status,
      settled
    }) => {
      const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
      const step = steps(workflow.jobs?.["purge-azure"]).find(
        (candidate) => candidate.id === "radius-app-cleanup"
      );
      const directory = await mkdtemp(path.join(tmpdir(), "azure-delete-"));
      const output = path.join(directory, "output");
      const environment = `${ENVIRONMENT_NAME_PREFIX}abc`;
      const title = `Radius - Delete ${environment} [radius:v1 app=${FIXTURE_APP}] azure-cleanup-77-2`;
      const awsTitle = `Radius - Delete ${ENVIRONMENT_NAME_PREFIX}aws-xyz [radius:v1 app=${FIXTURE_APP}] aws-cleanup-1`;
      const olderTitle = `Radius - Delete ${ENVIRONMENT_NAME_PREFIX}old [radius:v1 app=${FIXTURE_APP}] azure-cleanup-70-1`;
      const fixtures = {
        environments: [
          {
            environments: [
              { name: environment, created_at: "2020-01-01T00:00:00Z" }
            ]
          }
        ],
        discovered:
          {
            found: [{ databaseId: 101, displayTitle: title }],
            none: [],
            duplicate: [
              { databaseId: 101, displayTitle: title },
              { databaseId: 103, displayTitle: title }
            ],
            "with-aws": [
              { databaseId: 102, displayTitle: awsTitle },
              { databaseId: 101, displayTitle: title }
            ]
          }[discovery] ?? [],
        // The last run is on the second page, past the newest runs.
        runs: [
          {
            total_count: unfinished === "incomplete" ? 3 : 2,
            workflow_runs: [
              { id: 101, display_title: title, status: "completed" }
            ]
          },
          {
            total_count: 2,
            workflow_runs: [
              {
                "older-azure": {
                  id: 90,
                  display_title: olderTitle,
                  status: "queued"
                },
                aws: { id: 91, display_title: awsTitle, status: "waiting" }
              }[unfinished] ?? {
                id: 92,
                display_title: olderTitle,
                status: "completed"
              }
            ]
          }
        ]
      };
      for (const [name, value] of Object.entries(fixtures))
        await writeFile(
          path.join(directory, `${name}.fixture`),
          JSON.stringify(value)
        );
      const fixture = (name: string) =>
        `cat '${path.join(directory, `${name}.fixture`)}'`;
      const dispatched = path.join(directory, "dispatched");
      const stubs = [
        shellPrelude(6),
        "sleep() { :; }",
        "gh() {",
        '  case "$*" in',
        '    "api --paginate --slurp repos/"*/environments)',
        `      if [[ '${environments}' == fails ]]; then echo 'HTTP 502: Bad Gateway' >&2; return 1; fi; ${fixture("environments")} ;;`,
        '    "run list "*"--event workflow_dispatch "*"--json databaseId,displayTitle")',
        `      [[ -f '${dispatched}' ]] || return 98`,
        `      if [[ '${discovery}' == list-fails ]]; then return 1; fi; ${fixture("discovered")} ;;`,
        '    "api --paginate --slurp repos/owner/fixture-repo/actions/workflows/delete-application.yml/runs?per_page=100&created=%3E%3D"20*Z)',
        `      if [[ '${unfinished}' == list-fails ]]; then echo 'HTTP 502: Bad Gateway' >&2; return 1; fi; ${fixture("runs")} ;;`,
        '    "workflow run "*)',
        '      [[ "$*" == *"-f correlation_id=azure-cleanup-77-2"* ]] || return 97',
        `      case '${dispatch}' in`,
        `        ok) : >'${dispatched}' ;;`,
        "        rejected) echo 'HTTP 422: Unprocessable Entity' >&2; return 1 ;;",
        "        *) echo 'HTTP 502: Bad Gateway' >&2; return 1 ;;",
        "      esac ;;",
        `    "run watch 101 "*) [[ '${watch}' == ok ]] ;;`,
        '    "run view 101 "*)',
        `      if [[ '${view}' == error ]]; then return 1; fi; echo '${view}' ;;`,
        '    *) echo "gh stub: unexpected gh $*" >&2; return 99 ;;',
        "  esac",
        "}"
      ].join("\n");
      try {
        const result = await runScript(`${stubs}\n${step?.run}`, {
          PATH: process.env.PATH,
          RUNNER_TEMP: directory,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: path.join(directory, "summary.md"),
          GITHUB_RUN_ID: "77",
          GITHUB_RUN_ATTEMPT: "2",
          CLEANUP_CUTOFF: "2024-01-01T00:00:00Z",
          ENVIRONMENT_PREFIX: ENVIRONMENT_NAME_PREFIX,
          FIXTURE_APPLICATION: FIXTURE_APP,
          FIXTURE_REPOSITORY: "owner/fixture-repo",
          DEFAULT_BRANCH: "main"
        });
        expect(result.stderr).not.toMatch(/unexpected|unbound/i);
        expect(result.status).toBe(status);
        expect(await readFile(output, "utf8")).toBe(
          `delete-runs-settled=${settled}\n`
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  // A Radius step killed during a watch (for example by its timeout) must
  // not report settled, because the run it watched can still be going.
  it("reports Azure delete runs unsettled when the step stops during a watch", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const step = steps(workflow.jobs?.["purge-azure"]).find(
      (candidate) => candidate.id === "radius-app-cleanup"
    );
    const directory = await mkdtemp(path.join(tmpdir(), "azure-delete-"));
    const output = path.join(directory, "output");
    const environment = `${ENVIRONMENT_NAME_PREFIX}abc`;
    const title = `Radius - Delete ${environment} [radius:v1 app=${FIXTURE_APP}] azure-cleanup-77-2`;
    const stubs = [
      shellPrelude(6),
      "sleep() { :; }",
      "gh() {",
      '  case "$*" in',
      `    "api --paginate --slurp repos/"*/environments) echo '${JSON.stringify([{ environments: [{ name: environment, created_at: "2020-01-01T00:00:00Z" }] }])}' ;;`,
      `    "run list "*) echo '${JSON.stringify([{ databaseId: 101, displayTitle: title }])}' ;;`,
      '    "workflow run "*) : ;;',
      '    "run watch "*) kill -TERM $$ ;;',
      '    *) echo "gh stub: unexpected gh $*" >&2; return 99 ;;',
      "  esac",
      "}"
    ].join("\n");
    try {
      const result = await runScript(`${stubs}\n${step?.run}`, {
        PATH: process.env.PATH,
        RUNNER_TEMP: directory,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: path.join(directory, "summary.md"),
        GITHUB_RUN_ID: "77",
        GITHUB_RUN_ATTEMPT: "2",
        CLEANUP_CUTOFF: "2024-01-01T00:00:00Z",
        ENVIRONMENT_PREFIX: ENVIRONMENT_NAME_PREFIX,
        FIXTURE_APPLICATION: FIXTURE_APP,
        FIXTURE_REPOSITORY: "owner/fixture-repo",
        DEFAULT_BRANCH: "main"
      });
      expect(result.status).not.toBe(0);
      expect(await readFile(output, "utf8")).toBe(
        "delete-runs-settled=false\n"
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("reports AWS resources deleted from the sweep's output and the leak check", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const job = workflow.jobs?.["purge-aws"] as WorkflowJob & {
      outputs?: Record<string, string>;
    };
    expect(job.outputs).toEqual({
      "resources-deleted":
        "${{ steps.aws-config.outputs.configured == 'false' || (steps.aws-sweep.outputs.resources-deleted == 'true' && steps.aws-verification.outcome == 'success') }}"
    });
    const ids = steps(job).map((step) => step.id);
    expect(ids).toContain("aws-sweep");
    expect(ids).toContain("aws-verification");
  });

  // A deployment record is linked to its environment by name, so deleting the
  // environment strands the records rather than removing them. Purging them
  // first means a failure here cannot leave a record no later sweep will
  // recognize, and GitHub rejects deleting a record that is still active.
  it("purges deployment records before the environments that name them", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const purge = steps(workflow.jobs?.["purge-azure"]);
    const deploymentsIndex = purge.findIndex(
      (step) => step.name === "Purge stale GitHub deployment records"
    );
    const environmentsIndex = purge.findIndex(
      (step) => step.name === "List and delete Radius environments"
    );
    const script = purge[deploymentsIndex]?.run ?? "";

    expect(deploymentsIndex).toBeGreaterThanOrEqual(0);
    expect(environmentsIndex).toBeGreaterThan(deploymentsIndex);
    expect(script).toContain("selectExpiredDeployments");
    expect(script.indexOf("-f state=inactive")).toBeLessThan(
      script.indexOf("--method DELETE")
    );
  });

  // Ordering alone is not enough: if the record purge fails, deleting the
  // environment anyway strands exactly the records this step exists to remove.
  it("holds back the environment purge when the record purge fails", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const purge = steps(workflow.jobs?.["purge-azure"]);
    const deployments = purge.find(
      (step) => step.name === "Purge stale GitHub deployment records"
    );
    const environments = purge.find(
      (step) => step.name === "List and delete Radius environments"
    );

    expect(deployments?.id).toBe("deployment-records-cleanup");
    expect(environments?.if).toContain(
      "steps.deployment-records-cleanup.outcome == 'success'"
    );
  });

  it("deletes only fixture-linked private GHCR state after Radius cleanup", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const stateCleanup = steps(workflow.jobs?.["purge-azure"]).find(
      (step) => step.name === "Purge stale GHCR deployment state"
    );
    const script = stateCleanup?.run ?? "";

    expect(stateCleanup?.id).toBe("stale-ghcr-state-cleanup");
    // A failed delete run saves its state again as it ends, so the purge
    // also runs when the runs settled and the sweeps removed the resources.
    // The test evaluator has no functions, so always() is checked here.
    expect(stateCleanup?.if).toMatch(/^always\(\) && /);
    const condition = (stateCleanup?.if ?? "").replace(/^always\(\) && /, "");
    const gate = (
      radius: { outcome: string; outputs: object },
      changes: Record<string, { outcome: string }> = {}
    ) =>
      evaluateWorkflowValue(`\${{ ${condition} }}`, {
        steps: {
          "app-token": { outcome: "success" },
          "cluster-workload-cleanup": { outcome: "success" },
          "shared-resource-cleanup": { outcome: "success" },
          "radius-app-cleanup": radius,
          ...changes
        }
      });
    const settledFailure = {
      outcome: "failure",
      outputs: { "delete-runs-settled": "true" }
    };
    expect(
      gate({ outcome: "success", outputs: { "delete-runs-settled": "true" } })
    ).toBe(true);
    expect(gate(settledFailure)).toBe(true);
    expect(
      gate({ outcome: "failure", outputs: { "delete-runs-settled": "false" } })
    ).toBe(false);
    expect(
      gate(settledFailure, {
        "shared-resource-cleanup": { outcome: "failure" }
      })
    ).toBe(false);
    expect(
      gate(settledFailure, {
        "cluster-workload-cleanup": { outcome: "failure" }
      })
    ).toBe(false);
    expect(gate(settledFailure, { "app-token": { outcome: "failure" } })).toBe(
      false
    );
    expect(stateCleanup?.env?.GH_PACKAGES_TOKEN).toBe(
      "${{ secrets.GH_RAD_CI_BOT_PAT }}"
    );
    expect(script).toContain("stateRegistryForEnvironment");
    expect(script).toContain(
      '[[ "$visibility" != "private" && "$visibility" != "internal" ]]'
    );
    expect(script).toContain(
      '[[ -n "$linked_repository" && "${linked_repository,,}" != "${FIXTURE_REPOSITORY,,}" ]]'
    );
    expect(script).toContain(
      'GH_TOKEN="$GH_PACKAGES_TOKEN" gh api --method DELETE "$package_path"'
    );
    expect(script).toContain(
      "GHCR package $package_name for $environment is still readable after deletion"
    );
  });

  it("sweeps every GHCR state package the fixture's Azure environments wrote", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const purge = steps(workflow.jobs?.["purge-azure"]);
    const orphanCleanup = purge.find(
      (step) => step.name === "Purge orphaned GHCR deployment state"
    );
    const script = orphanCleanup?.run ?? "";

    expect(orphanCleanup).toBeDefined();
    // A failed application delete is one of the ways state is orphaned, so
    // gating recovery on it would skip exactly the runs that need it.
    expect(orphanCleanup?.if).not.toContain("steps.radius-app-cleanup");
    // Enumerating environments is what made orphaned state unreachable.
    expect(script).not.toContain("environments");
    expect(orphanCleanup?.env?.GH_PACKAGES_TOKEN).toBe(
      "${{ secrets.GH_RAD_CI_BOT_PAT }}"
    );
    expect(script).toContain("selectStaleStatePackages");
    expect(script).toContain(
      'package_prefix="${repository_name,,}-radius-state-${ENVIRONMENT_PREFIX}"'
    );
    expect(script).toContain(
      '[[ "$visibility" != "private" && "$visibility" != "internal" ]]'
    );
    expect(script).toContain(
      '[[ -n "$linked_repository" && "${linked_repository,,}" != "${FIXTURE_REPOSITORY,,}" ]]'
    );
    expect(script).toContain('cutoff="$CLEANUP_CUTOFF"');
    expect(script).toContain(
      "orphaned GHCR package $package_name is still readable after deletion"
    );
  });

  // Every environment the suite creates starts with `radtest-`, so a state
  // package for any other environment name is not the suite's to delete.
  it("runs the orphaned state sweep on Azure packages only", async () => {
    requireStepBash();
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const sweep = steps(workflow.jobs?.["purge-azure"]).find(
      (step) => step.id === "ghcr-state-cleanup"
    );
    expect(sweep?.run).toBeDefined();
    const directory = await mkdtemp(path.join(tmpdir(), "orphan-sweep-"));
    const deletes = path.join(directory, "deletes.txt");
    const summary = path.join(directory, "summary.md");
    const statePrefix = "fixture-repo-radius-state-";
    const azure = `${statePrefix}radtest-abc-0123456789ab`;
    const page = JSON.stringify([
      [
        azure,
        `${statePrefix}radtest-aws-abc-0123456789ab`,
        `${statePrefix}production-0123456789ab`
      ].map((name) => ({ name, updated_at: "2026-09-01T00:00:00Z" }))
    ]);
    const stubs = `
      ${process.platform === "win32" ? 'jq() { command jq --binary "$@"; }' : ""}
      date() { echo 2026-09-17T12:00:00Z; }
      sleep() { :; }
      gh() {
        case "$*" in
          *packages?package_type=container*) printf '%s\\n' '${page}' ;;
          *"--method DELETE"*) printf '%s\\n' "\${@: -1}" >>'${deletes}' ;;
          *)
            if grep -qxF "\${@: -1}" '${deletes}' 2>/dev/null; then
              echo "HTTP 404" >&2
              return 1
            fi
            echo '{"visibility":"private","repository":{"full_name":"owner/fixture-repo"}}' ;;
        esac
      }`;
    try {
      const result = spawnSync("bash", ["--noprofile", "--norc", "-s"], {
        cwd: REPOSITORY_ROOT,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          RUNNER_TEMP: directory,
          GITHUB_STEP_SUMMARY: summary,
          GH_PACKAGES_TOKEN: "packages-token",
          FIXTURE_OWNER: "owner",
          FIXTURE_REPOSITORY: "owner/fixture-repo",
          CLEANUP_CUTOFF: "2026-09-17T06:00:00Z",
          ENVIRONMENT_PREFIX: ENVIRONMENT_NAME_PREFIX
        },
        input: `${stubs}\n${sweep?.run}`
      });
      expect(result.stderr).not.toMatch(/error|unbound/i);
      expect(result.status).toBe(0);
      expect(await readFile(deletes, "utf8")).toBe(
        `orgs/owner/packages/container/${azure}\n`
      );
      expect(await readFile(summary, "utf8")).toContain(
        "Orphaned GHCR state packages deleted: 1"
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("retries and verifies Entra application deletion through the exact Graph object", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const identityCleanup = steps(workflow.jobs?.["purge-azure"]).find(
      (step) =>
        step.name === "Purge leaked Entra service principals and applications"
    );
    const script = identityCleanup?.run ?? "";

    expect(script).toContain(
      'application_url="https://graph.microsoft.com/v1.0/applications/$id"'
    );
    expect(script).toMatch(/az rest \\\n\s+--method DELETE/);
    expect(script).toMatch(/az rest \\\n\s+--method GET/);
    expect(script).toContain("Request_ResourceNotFound");
    // A repeat DELETE of the soft-deleted object answers 403 under
    // Application.ReadWrite.OwnedBy (#974), so only poll once one succeeds.
    expect(script).toContain("if (( delete_accepted == 0 )); then");
    expect(script).toMatch(/2>"\$delete_error"; then\n\s+delete_accepted=1\n/);
    expect(script).toContain(
      "application $id (appId $app_id) remained directly queryable through Microsoft Graph after deletion retries"
    );
  });

  it("reclaims leaked cluster workloads with credentials for the shared cluster", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const clusterCleanup = steps(workflow.jobs?.["purge-azure"]).find(
      (step) =>
        step.name === "Reclaim leaked Radius workloads from the shared cluster"
    );
    const script = clusterCleanup?.run ?? "";

    expect(clusterCleanup?.if).toContain(
      "steps.azure-login.outcome == 'success'"
    );
    // A workload is stranded here precisely when that delete fails.
    expect(clusterCleanup?.if).not.toContain("steps.radius-app-cleanup");
    expect(script).toContain('cutoff="$CLEANUP_CUTOFF"');
    expect(clusterCleanup?.env?.FIXTURE_APPLICATION).toBe(
      "${{ needs.scope.outputs.fixture-application }}"
    );
    expect(clusterCleanup?.env?.RADIUS_ENVIRONMENT_NAMESPACE).toBe(
      "${{ needs.scope.outputs.radius-environment-namespace }}"
    );
    expect(clusterCleanup?.env?.AKS_CLUSTER_NAME).toBe(
      "${{ vars.AIEXT_CLOUD_E2E_AKS_CLUSTER_NAME }}"
    );
    expect(clusterCleanup?.env?.RESOURCE_GROUP).toBe(
      "${{ vars.AIEXT_CLOUD_E2E_RESOURCE_GROUP }}"
    );
    expect(script).toContain("az aks get-credentials");
    expect(script).toContain("--selector radapp.io/environment");
    expect(script).toContain("selectLeakedClusterWorkloads");
    expect(script).toContain('kubectl delete "${kind,,}/$name"');
    expect(script).toMatch(
      /kubectl delete namespace "\$RADIUS_ENVIRONMENT_NAMESPACE" \\\s+--ignore-not-found=true \\\s+--wait=true \\\s+--timeout=5m/
    );
  });

  it("lists and deletes every kind the label rule reclaims, owners first", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    expect(workflow.jobs?.["purge-azure"]?.env?.RADIUS_CLEANUP_KINDS).toBe(
      RADIUS_CLEANUP_KINDS.join(",")
    );
  });

  // Each needs the sweep to pass on its own, not only as the fallback for a
  // failed Radius delete: that delete runs in the background, so a successful
  // one can still leave Pods running.
  it("keeps identity and GitHub recovery state until the cluster sweep passes", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const purge = steps(workflow.jobs?.["purge-azure"]);
    const sweep = purge.findIndex(
      (step) => step.id === "cluster-workload-cleanup"
    );
    for (const id of [
      "stale-ghcr-state-cleanup",
      // It selects a package whose environment still exists, too.
      "ghcr-state-cleanup",
      "entra-identity-cleanup",
      "deployment-records-cleanup",
      "environment-cleanup"
    ]) {
      const index = purge.findIndex((step) => step.id === id);
      expect(index, id).toBeGreaterThan(sweep);
      expect(topLevelConjuncts(purge[index]?.if ?? ""), id).toContain(
        "steps.cluster-workload-cleanup.outcome == 'success'"
      );
    }
  });

  it("empties the shared resource group of everything but the cluster", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const groupCleanup = steps(workflow.jobs?.["purge-azure"]).find(
      (step) =>
        step.name ===
        "Reclaim Azure resources left in the shared resource group"
    );
    const script = groupCleanup?.run ?? "";

    expect(groupCleanup?.if).toContain(
      "steps.azure-login.outcome == 'success'"
    );
    // A recipe-created resource is stranded here precisely when that fails.
    expect(groupCleanup?.if).not.toContain("steps.radius-app-cleanup");
    expect(groupCleanup?.env?.AKS_CLUSTER_NAME).toBe(
      "${{ vars.AIEXT_CLOUD_E2E_AKS_CLUSTER_NAME }}"
    );
    expect(groupCleanup?.env?.RESOURCE_GROUP).toBe(
      "${{ vars.AIEXT_CLOUD_E2E_RESOURCE_GROUP }}"
    );
    expect(script).toContain("az resource list \\");
    expect(script).toContain("selectReclaimableGroupResources");
    expect(script).toContain('az resource delete --ids "$id"');
    // Without --verbose the CLI hides why a delete failed.
    expect(script).toContain("az version --output json");
    expect(script).toMatch(
      /az resource delete --ids "\$id" --verbose 2>"\$delete_log"/
    );
    expect(script).toContain('${delete_error//"$SUBSCRIPTION_ID"/***}');
    expect(script).toMatch(
      /if \(\( \$\{#failures\[@\]\} > 0 \)\); then[\s\S]*exit 1/
    );
    // Nothing here is tagged, so age cannot be what qualifies a resource.
    expect(script).not.toContain("MAX_AGE_HOURS");
  });

  it.each(
    ["all deletes succeed", "one delete fails"].flatMap((scenario) =>
      ["LF", "CRLF"].map((lineEnding) => ({ scenario, lineEnding }))
    )
  )(
    "runs the shared resource group cleanup shell when $scenario with $lineEnding rows",
    async ({ scenario, lineEnding }) => {
      const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
      const groupCleanup = steps(workflow.jobs?.["purge-azure"]).find(
        (step) => step.id === "shared-resource-cleanup"
      );
      expect(groupCleanup?.run).toBeDefined();
      const directory = await mkdtemp(path.join(tmpdir(), "group-cleanup-"));
      const subscription = "00000000-1111-2222-3333-444444444444";
      const group = `/subscriptions/${subscription}/resourceGroups/synthetic-group/providers`;
      const failing = `${group}/Microsoft.DBforPostgreSQL/flexibleServers/pgsql-first`;
      const passing = `${group}/Microsoft.DBforPostgreSQL/flexibleServers/pgsql-second`;
      const cluster = {
        id: `${group}/Microsoft.ContainerService/managedClusters/synthetic-cluster`,
        name: "synthetic-cluster",
        type: "Microsoft.ContainerService/managedClusters"
      };
      const remaining = JSON.stringify([cluster]);
      const resources = JSON.stringify([
        cluster,
        {
          id: failing,
          name: "pgsql-first",
          type: "Microsoft.DBforPostgreSQL/flexibleServers"
        },
        {
          id: passing,
          name: "pgsql-second",
          type: "Microsoft.DBforPostgreSQL/flexibleServers"
        }
      ]);
      const summary = path.join(directory, "summary.md");
      const deletes = path.join(directory, "deletes.txt");
      try {
        const node = process.execPath.replaceAll("'", "'\\''");
        const result = spawnSync("bash", ["--noprofile", "--norc", "-s"], {
          cwd: REPOSITORY_ROOT,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            RUNNER_TEMP: directory,
            GITHUB_STEP_SUMMARY: summary,
            AKS_CLUSTER_NAME: "synthetic-cluster",
            RESOURCE_GROUP: "synthetic-group",
            SUBSCRIPTION_ID: subscription
          },
          // Match Linux jq output instead of adding CR to the last TSV field.
          input: `
            ${process.platform === "win32" ? 'jq() { command jq --binary "$@"; }' : ""}
            node() { '${node}' "$@"; }
            jq() {
              command jq "$@" | while IFS= read -r row; do
                printf '%s${lineEnding === "CRLF" ? "\\r\\n" : "\\n"}' "\${row%$'\\r'}"
              done
            }
            sleep() { :; }
            az() {
              case "$1 \${2:-}" in
                "version --output") printf '%s\\n' '{"azure-cli":"2.91.0"}' ;;
                "resource list")
                  # The verify pass sees the group after the deletes.
                  if [[ -s '${deletes}' ]]; then
                    printf '%s\\n' '${remaining}'
                  else
                    printf '%s\\n' '${resources}'
                  fi ;;
                "resource delete")
                  printf '%s\\n' "$4" >>'${deletes}'
                  if [[ "$4" == '${failing}' && '${scenario}' == "one delete fails" ]]; then
                    printf 'ERROR: synthetic failure for %s\\n' "$4" >&2
                    return 1
                  fi
                  printf 'INFO: deleted %s\\n' "$4" >&2 ;;
                *) return 99 ;;
              esac
            }
            ${groupCleanup?.run}
          `
        });
        expect(result.error).toBeUndefined();
        expect(result.stdout).toContain('"azure-cli":"2.91.0"');
        // A failed delete does not stop the rest of the group being reclaimed.
        expect((await readFile(deletes, "utf8")).trim().split("\n")).toEqual([
          failing,
          passing
        ]);
        const summaryText = await readFile(summary, "utf8");
        expect(result.stderr).not.toContain("\r");
        expect(summaryText).not.toContain("\r");
        if (scenario === "all deletes succeed") {
          expect(result.status).toBe(0);
          expect(summaryText).toContain("reclaimed from synthetic-group: 2");
          expect(summaryText).not.toContain("<details>");
          return;
        }
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          `ERROR: synthetic failure for ${failing}`
        );
        expect(result.stderr).toContain(`INFO: deleted ${passing}`);
        expect(result.stderr).toContain(
          "delete Microsoft.DBforPostgreSQL/flexibleServers pgsql-first"
        );
        expect(summaryText).toContain("reclaimed from synthetic-group: 1");
        expect(summaryText).toContain(
          "az resource delete failed for Microsoft.DBforPostgreSQL/flexibleServers pgsql-first (exit 1)"
        );
        expect(summaryText).toContain(
          "ERROR: synthetic failure for /subscriptions/***/resourceGroups/synthetic-group"
        );
        expect(summaryText).not.toContain(subscription);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it("removes only allowlisted assignments before deleting leaked service principals", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const purge = steps(workflow.jobs?.["purge-azure"]).find((step) =>
      step.run?.includes("selectExpectedRoleAssignments")
    );
    const script = purge?.run ?? "";

    expect(purge?.env?.RESOURCE_GROUP).toBe(
      "${{ vars.AIEXT_CLOUD_E2E_RESOURCE_GROUP }}"
    );
    expect(purge?.env?.AKS_CLUSTER_NAME).toBe(
      "${{ vars.AIEXT_CLOUD_E2E_AKS_CLUSTER_NAME }}"
    );
    expect(script).toContain("selectExpectedRoleAssignments");
    expect(script).toContain(
      'roleDefinitionName: "Azure Kubernetes Service RBAC Cluster Admin"'
    );
    expect(script).toContain(
      'az role assignment delete --ids "$assignment_id"'
    );
    expect(script.indexOf("az role assignment delete")).toBeLessThan(
      script.indexOf("az ad sp delete")
    );
    expect(script).toContain("assignment_failure");
    expect(script).toContain("blocked-application-ids.txt");
    expect(script).toContain(
      "preserve application $id because service principal cleanup"
    );
    // Deleting an application cascade-deletes its principal, so a principal the
    // age filter never selected must block its parent rather than ride along.
    expect(script).toContain("selectAppIdsWithUnprocessedServicePrincipals");
    expect(script).toContain(
      "preserve appId $unprocessed_app_id because a matching service principal was not a deletion candidate"
    );
  });

  it("deletes tagged resource groups the suite creates without waiting for age", async () => {
    // The shared Radius purge job remains a safety net, but this workflow owns
    // test leaks first. The fixture tag is what stops a prefix match from
    // becoming a broad subscription sweep.
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const purge = steps(workflow.jobs?.["purge-azure"]).find((step) =>
      step.run?.includes("selectTestResourceGroups")
    );
    const script = purge?.run ?? "";

    expect(purge?.if).toContain("always()");
    expect(purge?.if).toContain("steps.azure-login.outcome == 'success'");
    expect(purge?.env?.RESOURCE_GROUP_PREFIX).toBe(
      "${{ needs.scope.outputs.resource-group-prefix }}"
    );
    expect(purge?.env?.SHARED_RESOURCE_GROUP).toBe(
      "${{ vars.AIEXT_CLOUD_E2E_RESOURCE_GROUP }}"
    );
    expect(purge?.env?.GH_TOKEN).toBe("${{ github.token }}");
    expect(purge?.env?.SUBSCRIPTION_ID).toBe(
      "${{ secrets.AZURE_SUBSCRIPTION_ID }}"
    );
    expect(script).toContain("starts_with(name, '$RESOURCE_GROUP_PREFIX')");
    expect(script).toContain(
      "selectTestResourceGroups(groups, prefix, sharedResourceGroup)"
    );
    expect(script).toContain('--subscription "$SUBSCRIPTION_ID"');
    expect(script).not.toContain("MAX_AGE_HOURS hours ago");
    expect(script).toContain("gh run view");
    expect(script).toContain('status" != "completed"');
    expect(script).toContain("failures+=");
    expect(script).toContain("az group delete");
    expect(RESOURCE_GROUP_PREFIX.startsWith("radtest-")).toBe(true);
  });

  it("reads the reset target from the suite's pin rather than restating it", async () => {
    // A second copy of a force-push target is precisely the drift that turns a
    // cleanup job into a destructive operation against the wrong ref.
    const raw = await readWorkflow(CLEANUP_WORKFLOW);
    expect(raw).toContain("test/e2e-cloud/support/fixture-repository.ts");
    expect(raw).toContain("FIXTURE_BASELINE_SHA");
  });

  it("exports cleanup scope constants from the fixture pin", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const pin = scopeSteps(workflow).find(
      (step) => step.name === "Resolve the pinned fixture repository"
    );
    const script = pin?.run ?? "";

    expect(script).toContain(
      "`resource-group-prefix=${pin.RESOURCE_GROUP_PREFIX}`"
    );
    expect(script).toContain(
      "`environment-prefix=${pin.ENVIRONMENT_NAME_PREFIX}`"
    );
    expect(script).toContain(
      "`aws-environment-prefix=${pin.AWS_ENVIRONMENT_NAME_PREFIX}`"
    );
    // Every value a later job reads goes through the scope job's outputs.
    const outputs = workflow.jobs?.scope?.outputs ?? {};
    for (const [name, value] of Object.entries(outputs))
      if (name !== "configured")
        expect(value).toBe(`\${{ steps.pin.outputs.${name} }}`);
    expect(script).toContain(
      "`workflow-fallback-branch-prefix=${pin.WORKFLOW_FALLBACK_BRANCH_PREFIX}`"
    );
    expect(script).toContain("`lease-ref=${pin.CLOUD_E2E_LEASE_REF}`");
  });

  it("resets the fixture only while holding the shared lease", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const reset = resetSteps(workflow).find((step) => step.name === RESET_STEP);
    const script = reset?.run ?? "";

    expect(reset?.env?.LEASE_REF).toBe("${{ needs.scope.outputs.lease-ref }}");
    expect(reset?.env?.SOURCE_GH_TOKEN).toBe("${{ github.token }}");
    expect(script).toContain("parseCloudE2ELeaseOwnerRunId");
    expect(script).toContain("node --input-type=module -e");
    expect(script).not.toContain("<<'NODE'");
    expect(script).toContain('owner_status" != "completed"');
    expect(script).toContain("no verifiable GitHub Actions owner");
    expect(script).toContain("Could not verify workflow run");
    expect(script).toContain("was acquired concurrently");
    expect(script).toContain(
      "changed while cleanup was establishing ownership"
    );
    expect(script).toContain("changed before release");
    expect(script).toContain('gh api -X DELETE "$lease_write_path"');
    // lastIndexOf, not indexOf: the failure-path trap defined at the top of the
    // script also releases the lease, so the final occurrence is the normal
    // release that must follow the branch reset.
    expect(script.indexOf("gh api -X PATCH")).toBeLessThan(
      script.lastIndexOf('gh api -X DELETE "$lease_write_path"')
    );
  });

  it("survives a read-after-write lag instead of dying while holding the lease", async () => {
    // A ref read issued immediately after creating that ref can 404 on a stale
    // replica. Under `set -e` an unretried read aborts the step between
    // acquiring and releasing the mutex, so the lease outlives the run and
    // every Cloud E2E run fails until the next scheduled cleanup reclaims it.
    //
    // These are structural assertions only: they pin the wiring in place but
    // cannot tell a working retry from a broken one. The behavior itself is
    // executed against stubbed `gh`/`node`/`sleep` in
    // build/scripts/cloud-e2e-lease_test.sh, which is what actually fails when
    // one of these paths regresses.
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const reset = resetSteps(workflow).find((step) => step.name === RESET_STEP);
    const script = reset?.run ?? "";

    expect(script).toContain("read_lease_sha()");
    // Both post-write verifications must go through the retry, never a bare read.
    expect(script).not.toContain(
      'verify_lease_sha="$(gh api "$lease_read_path" --jq .object.sha)"'
    );
    expect(
      script.match(/verify_lease_sha="\$\(read_lease_sha\)"/g)?.length
    ).toBe(2);

    // Failing anywhere while holding the lease must still release it. Anchored
    // so a commented-out trap cannot satisfy the assertion.
    expect(script).toMatch(/^\s*trap release_orphaned_lease EXIT\s*$/m);
    expect(script).toContain(
      "Released $LEASE_REF after cleanup failed while holding it."
    );
    // Both acquisition paths - reclaiming an abandoned lease and creating a new
    // one - must mark ownership, or the trap silently skips the release.
    expect(script.match(/^\s*lease_held_by_us=1\s*$/gm)?.length).toBe(2);
    // The release must stay guarded so a concurrent owner is never deleted.
    expect(script).toContain('"$current" != "$held_lease_sha"');
    // A create that reports failure may still have landed. Ownership is settled
    // by comparing the ref against this run's own lease commit, never by the
    // mere existence of a ref.
    expect(script).toContain('"$created_lease_sha" != "$held_lease_sha"');
  });

  it("runs the lease behavior suite in CI", async () => {
    // The structural assertions above are only a tripwire; the executable
    // coverage lives in a shell suite. If it stops being wired into a workflow
    // it stops running, and nothing else would notice.
    const selftests = await readWorkflow("extension-selftests.yml");

    expect(selftests).toContain("build/scripts/cloud-e2e-lease_test.sh");
    expect(selftests).toContain("build/scripts/cloud-e2e-lease*.sh");
  });

  it("matches environments by the prefix the suite actually applies", async () => {
    // Taken from the module, so a rename there cannot leave this sweeping a
    // prefix nothing uses - or, worse, one something else does.
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const azure = workflow.jobs?.["purge-azure"];
    expect(azure?.env?.ENVIRONMENT_PREFIX).toBe(
      "${{ needs.scope.outputs.environment-prefix }}"
    );
    // A step-level value would quietly override the job's.
    for (const step of steps(azure))
      expect(step.env?.ENVIRONMENT_PREFIX).toBeUndefined();
    expect(ENVIRONMENT_NAME_PREFIX).toBe("radtest-");
    expect(AWS_ENVIRONMENT_NAME_PREFIX).toBe("radtest-aws-");
  });

  it("purges nothing until the pin and published repository agree", async () => {
    // The checked-in pin proves the target is intentional, while the published
    // variable proves infrastructure provisioning has selected the same
    // repository. Both gates must open before any job that deletes can start.
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const verify = scopeSteps(workflow).find(
      (step) => step.name === "Verify the published variable matches the pin"
    );
    expect(verify?.run).toContain('echo "configured=false"');
    expect(verify?.run).toContain('echo "configured=true"');
    expect(workflow.jobs?.scope?.outputs?.configured).toBe(
      "${{ steps.pin.outputs.provisioned == 'true' && steps.verify-scope.outputs.configured == 'true' }}"
    );

    const destructiveJobs = Object.entries(workflow.jobs ?? {}).filter(
      ([, job]) =>
        steps(job).some(
          (step) =>
            step.run?.includes("az group delete") ||
            step.run?.includes(
              'application_url="https://graph.microsoft.com/v1.0/applications/$id"'
            ) ||
            step.run?.includes("-X DELETE") ||
            step.run?.includes("-X PATCH") ||
            step.run?.includes('aws-cloud-cleanup.mjs" sweep')
        )
    );
    expect(destructiveJobs.map(([name]) => name).sort()).toEqual([
      "purge-aws",
      "purge-azure",
      "reset-fixture"
    ]);
    for (const [, job] of destructiveJobs) {
      expect([job.needs].flat()).toContain("scope");
      expect(job.if).toContain("needs.scope.outputs.configured == 'true'");
    }
    // The scope job itself only reads.
    for (const step of scopeSteps(workflow))
      expect(step.run ?? "").not.toMatch(/-X (DELETE|PATCH)|--method/);
  });

  it("keeps the age threshold for Entra and GitHub state", async () => {
    // Without a provable age a purge cannot tell leaked state from a run in
    // progress, and the shared concurrency group is only half that guarantee.
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const cleanupSteps = [
      ...steps(workflow.jobs?.["purge-azure"]),
      ...resetSteps(workflow)
    ];

    const ageGatedDestructiveSteps = cleanupSteps.filter(
      (candidate) =>
        (candidate.run?.includes(
          'application_url="https://graph.microsoft.com/v1.0/applications/$id"'
        ) ||
          candidate.run?.includes("-X DELETE")) &&
        candidate.name !== RESET_STEP
    );
    expect(ageGatedDestructiveSteps).toHaveLength(3);
    for (const step of ageGatedDestructiveSteps)
      expect(step.run).toMatch(
        /MAX_AGE_HOURS hours ago|cutoff="\$CLEANUP_CUTOFF"/
      );
  });

  // The cluster sweep keeps the workloads of environments younger than its
  // cutoff. A later step with its own, later cutoff would count one of those
  // environments as expired and remove its state while its Pods still run.
  it("gives every purge-azure step the one cutoff the job picks first", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const purge = steps(workflow.jobs?.["purge-azure"]);
    const [pick, ...rest] = purge;
    const directory = await mkdtemp(path.join(tmpdir(), "cleanup-cutoff-"));
    const environment = path.join(directory, "github-env");
    try {
      const result = spawnSync("bash", ["--noprofile", "--norc", "-s"], {
        cwd: REPOSITORY_ROOT,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITHUB_ENV: environment,
          MAX_AGE_HOURS: "6"
        },
        input: [
          'date() { [[ "$*" == "-u -d 6 hours ago +%Y-%m-%dT%H:%M:%SZ" ]] || return 99; echo 2026-09-17T06:00:00Z; }',
          pick?.run
        ].join("\n")
      });
      expect(result.status).toBe(0);
      expect(await readFile(environment, "utf8")).toBe(
        "CLEANUP_CUTOFF=2026-09-17T06:00:00Z\n"
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }

    const cutoffSteps = rest.filter((step) => step.run?.includes("cutoff="));
    expect(cutoffSteps.map((step) => step.id)).toEqual([
      "radius-app-cleanup",
      "cluster-workload-cleanup",
      "stale-ghcr-state-cleanup",
      "ghcr-state-cleanup",
      "entra-identity-cleanup",
      "deployment-records-cleanup",
      "environment-cleanup"
    ]);
    for (const step of cutoffSteps)
      expect(step.run, step.id).toContain('cutoff="$CLEANUP_CUTOFF"');
    for (const step of rest)
      expect(step.run ?? "", step.name).not.toContain("MAX_AGE_HOURS");
  });

  it("deletes age-eligible service principals before applications", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const purge = steps(workflow.jobs?.["purge-azure"]).find((step) =>
      step.run?.includes("az ad sp delete")
    );
    const script = purge?.run ?? "";

    expect(purge?.if).toContain("always()");
    expect(purge?.if).toContain("steps.azure-login.outcome == 'success'");
    expect(script).toContain("selectExpiredApplications");
    expect(script).toContain("selectExpiredServicePrincipals");
    expect(script).toContain("$ENVIRONMENT_PREFIX");
    expect(script).toContain("$FIXTURE_REPOSITORY");
    expect(script).toContain("appId");
    expect(script).toContain("failures+=");
    expect(script.indexOf("az ad sp delete")).toBeLessThan(
      script.indexOf("--method DELETE")
    );
  });

  it("closes old fallback pull requests before deleting their exact head refs", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const purge = resetSteps(workflow).find((step) =>
      step.run?.includes("selectExpiredFallbackPullRequests")
    );
    const script = purge?.run ?? "";

    expect(purge?.if).toContain("always()");
    expect(purge?.if).toContain("steps.app-token.outcome == 'success'");
    expect(script).toContain("MAX_AGE_HOURS hours ago");
    expect(script).toContain("selectOpenPullRequestHeadRefs");
    expect(script).toContain("$FIXTURE_REPOSITORY");
    expect(script).toContain("$DEFAULT_BRANCH");
    expect(script).toContain("failures+=");
    expect(script).toContain("git/matching-refs/heads/$FALLBACK_BRANCH_PREFIX");
    expect(purge?.env?.FALLBACK_BRANCH_PREFIX).toBe(
      "${{ needs.scope.outputs.workflow-fallback-branch-prefix }}"
    );
    expect(script.indexOf("-f state=closed")).toBeLessThan(
      script.indexOf("-X DELETE")
    );
  });

  it("selects stale environments through the fail-closed timestamp helper", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const purge = steps(workflow.jobs?.["purge-azure"]).find((step) =>
      step.run?.includes("selectExpiredEnvironments")
    );

    expect(purge?.run).toContain("expired-environments.json");
    expect(purge?.run).not.toContain(".created_at < $cutoff");
  });

  it("gives AIEXT_CLOUD_E2E_FIXTURE_REPOSITORY a real consumer", async () => {
    // The published variable is otherwise never read: the suite pins the
    // repository in source instead. Cross-checking it here means a variable
    // that disagrees with the pin fails loudly rather than going unnoticed.
    const raw = await readWorkflow(CLEANUP_WORKFLOW);
    expect(raw).toContain("AIEXT_CLOUD_E2E_FIXTURE_REPOSITORY");
    expect(raw).toContain("Refusing to purge against an ambiguous scope");
  });
});

describe.each(WORKFLOWS)("%s - shell scripts parse", (file) => {
  it("terminates every heredoc at column zero", async () => {
    // `<<'TAG'` requires the terminator to start at column 0 of the script.
    // YAML block scalars strip only the block's base indentation, so a
    // terminator indented to match the surrounding bash nesting survives review
    // and passes YAML and actionlint, then makes bash swallow the rest of the
    // script as heredoc body: "unexpected EOF". The step cannot run at all, and
    // nothing before this test caught it - a purge step shipped broken and
    // silently stopped reclaiming leaked cloud state.
    const workflow = await parseWorkflow(file);
    const offenders: string[] = [];

    for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
      for (const step of steps(job)) {
        if (typeof step.run !== "string") continue;
        const lines = step.run.split("\n");

        lines.forEach((line, index) => {
          // `<<-` is excluded deliberately: it strips leading tabs, so an
          // indented terminator is legal there.
          const opened = /<<'([A-Za-z_][A-Za-z0-9_]*)'/.exec(line);
          if (!opened || line.includes("<<-")) return;
          const tag = opened[1];
          const nextOpen = lines.findIndex(
            (candidate, candidateIndex) =>
              candidateIndex > index &&
              /<<'([A-Za-z_][A-Za-z0-9_]*)'/.test(candidate) &&
              !candidate.includes("<<-")
          );
          const terminated = lines
            .slice(index + 1, nextOpen === -1 ? undefined : nextOpen)
            .some((candidate) => candidate === tag);
          if (!terminated) {
            offenders.push(
              `${file} ${jobName} > ${step.name ?? "(unnamed)"}: <<'${tag}' opened on script line ${index + 1}`
            );
          }
        });
      }
    }

    expect(offenders).toEqual([]);
  });
});

describe("cloud-e2e-cleanup.yml purge-aws", () => {
  const awsSteps = async () =>
    steps((await parseWorkflow(CLEANUP_WORKFLOW)).jobs?.["purge-aws"]);
  const CONFIGURED = "steps.aws-config.outputs.configured == 'true'";

  // reset-fixture needs purge-aws's resources-deleted output, so a skipped
  // purge-aws would hold back the Azure reset too. The job always runs; its
  // steps skip instead.
  it("runs whatever the AWS variables say, and skips its steps until they are set", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const job = workflow.jobs?.["purge-aws"];
    expect(job?.if).toBe(
      "github.repository == 'radius-project/ai-extensions' && needs.scope.outputs.configured == 'true'"
    );
    expect(job?.needs).toBe("scope");
    const [check, ...rest] = steps(job);
    expect(check?.id).toBe("aws-config");
    expect(check?.if).toBeUndefined();
    for (const step of rest) expect(step.if).toContain(CONFIGURED);

    const directory = await mkdtemp(path.join(tmpdir(), "aws-config-"));
    try {
      for (const [role, configured] of [
        ["", "false"],
        ["arn:aws:iam::123456789012:role/ai-extensions-cloud-e2e", "true"]
      ]) {
        const output = path.join(directory, `output-${configured}`);
        const summary = path.join(directory, `summary-${configured}`);
        const result = spawnSync("bash", ["--noprofile", "--norc", "-s"], {
          input: check?.run,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH ?? "",
            AWS_TEST_ROLE_ARN: role,
            GITHUB_OUTPUT: output,
            GITHUB_STEP_SUMMARY: summary
          }
        });
        expect(result.status).toBe(0);
        expect(await readFile(output, "utf8")).toBe(
          `configured=${configured}\n`
        );
        if (configured === "false") {
          expect(result.stdout).toContain(
            "::notice::AIEXT_CLOUD_E2E_AWS_ROLE_ARN is not set"
          );
          expect(await readFile(summary, "utf8")).toContain(
            "docs/eng/CLOUD_E2E_RUNBOOK.md"
          );
        }
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("signs in to the test role from repository variables, with no GitHub environment", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const job = workflow.jobs?.["purge-aws"] as WorkflowJob & {
      environment?: unknown;
    };
    // A GitHub environment would change the OIDC subject, which the test
    // role's trust policy pins to this repository's main branch.
    expect(job.environment).toBeUndefined();
    expect(job.permissions).toEqual({
      contents: "read",
      "id-token": "write"
    });
    const login = steps(job).find((step) => step.id === "aws-login");
    expect(login?.uses).toMatch(
      /^aws-actions\/configure-aws-credentials@[0-9a-f]{40}$/
    );
    expect(login?.with).toMatchObject({
      "role-to-assume": "${{ vars.AIEXT_CLOUD_E2E_AWS_ROLE_ARN }}",
      "aws-region": "${{ vars.AIEXT_CLOUD_E2E_AWS_REGION }}"
    });
    expect(job.env).toMatchObject({
      AWS_TEST_ROLE_ARN: "${{ vars.AIEXT_CLOUD_E2E_AWS_ROLE_ARN }}",
      AWS_MAIN_REGION: "${{ vars.AIEXT_CLOUD_E2E_AWS_REGION }}",
      AWS_MAIN_CLUSTER: "${{ vars.AIEXT_CLOUD_E2E_AWS_EKS_CLUSTER_NAME }}",
      AWS_SECOND_REGION: "${{ vars.AIEXT_CLOUD_E2E_AWS_SECOND_REGION }}",
      AWS_SECOND_CLUSTER:
        "${{ vars.AIEXT_CLOUD_E2E_AWS_SECOND_EKS_CLUSTER_NAME }}",
      AWS_ENVIRONMENT_PREFIX:
        "${{ needs.scope.outputs.aws-environment-prefix }}"
    });
  });

  it("gives the sweep every value its configuration reads", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const job = workflow.jobs?.["purge-aws"];
    const sample: Record<string, string> = {
      AWS_TEST_ROLE_ARN: "arn:aws:iam::123456789012:role/test",
      AWS_MAIN_REGION: "us-east-2",
      AWS_MAIN_CLUSTER: "main",
      AWS_SECOND_REGION: "us-west-1",
      AWS_SECOND_CLUSTER: "second",
      AWS_ENVIRONMENT_PREFIX: AWS_ENVIRONMENT_NAME_PREFIX,
      FIXTURE_REPOSITORY: "octo/fixture",
      FIXTURE_APPLICATION: "cloud-e2e",
      RADIUS_ENVIRONMENT_NAMESPACE: "default-cloud-e2e",
      DEFAULT_BRANCH: "main",
      MAX_AGE_HOURS: "6"
    };
    const provided = [
      ...Object.keys(workflow.env ?? {}),
      ...Object.keys(job?.env ?? {})
    ];
    expect(provided.sort()).toEqual(Object.keys(sample).sort());
    expect(
      resolveAwsCleanupConfig(
        Object.fromEntries(provided.map((name) => [name, sample[name]])),
        0
      )
    ).not.toBeNull();
  });

  it("sweeps with the bundled entry point and checks for leftovers last", async () => {
    const list = await awsSteps();
    const bundle = list.find((step) => step.id === "bundle");
    const sweep = list.find((step) => step.id === "aws-sweep");
    const verify = list.at(-1);
    expect(bundle?.run).toContain(
      "node packages/adapter-canvas/test/e2e-cloud/support/aws-cloud-cleanup-bundle.ts"
    );
    await readFile(
      path.join(
        REPOSITORY_ROOT,
        "packages/adapter-canvas/test/e2e-cloud/support/aws-cloud-cleanup-bundle.ts"
      )
    );
    expect(
      list.findIndex((step) => step.name === "Install dependencies")
    ).toBeLessThan(list.indexOf(bundle!));
    expect(sweep?.run).toBe('node "$RUNNER_TEMP/aws-cloud-cleanup.mjs" sweep');
    for (const prerequisite of ["bundle", "aws-login", "app-token"])
      expect(sweep?.if).toContain(`steps.${prerequisite}.outcome == 'success'`);
    // The sweep can outlast the hour an installation token lives, so it
    // renews the token with the App's own credentials.
    expect(sweep?.env).toEqual({
      GH_TOKEN: "${{ steps.app-token.outputs.token }}",
      GH_PACKAGES_TOKEN: "${{ secrets.GH_RAD_CI_BOT_PAT }}",
      CLOUD_E2E_BOT_CLIENT_ID: "${{ secrets.CLOUD_E2E_BOT_CLIENT_ID }}",
      CLOUD_E2E_BOT_PRIVATE_KEY: "${{ secrets.CLOUD_E2E_BOT_PRIVATE_KEY }}",
      CLOUD_E2E_BOT_INSTALLATION_ID:
        "${{ steps.app-token.outputs.installation-id }}"
    });
    expect(verify?.id).toBe("aws-verification");
    expect(verify?.run).toBe(
      'node "$RUNNER_TEMP/aws-cloud-cleanup.mjs" verify'
    );
    expect(verify?.if).toContain("always()");
    expect(verify?.if).toContain("steps.aws-login.outcome == 'success'");
    // The check reads the fixture repository's ID to find its app roles and
    // boundaries. It runs after a sweep that can outlast the hour the job's
    // token lives, so it mints its own token with the App's credentials
    // rather than take one that may have expired.
    expect(verify?.env).toEqual({
      CLOUD_E2E_BOT_CLIENT_ID: "${{ secrets.CLOUD_E2E_BOT_CLIENT_ID }}",
      CLOUD_E2E_BOT_PRIVATE_KEY: "${{ secrets.CLOUD_E2E_BOT_PRIVATE_KEY }}",
      CLOUD_E2E_BOT_INSTALLATION_ID:
        "${{ steps.app-token.outputs.installation-id }}"
    });
  });

  it("mints a fixture token that can dispatch, delete environments and records, and read variables", async () => {
    const token = (await awsSteps()).find((step) => step.id === "app-token");
    expect(token?.with).toMatchObject({
      owner: "${{ needs.scope.outputs.owner }}",
      repositories: "${{ needs.scope.outputs.name }}",
      "permission-actions": "write",
      "permission-administration": "write",
      "permission-contents": "read",
      "permission-deployments": "write",
      "permission-environments": "read"
    });
    expect(Object.keys(token?.with ?? {})).not.toContain("permission-packages");
    // The sweep renews this token with the same permissions.
    expect(
      Object.fromEntries(
        Object.entries(token?.with ?? {})
          .filter(([name]) => name.startsWith("permission-"))
          .map(([name, value]) => [
            name.slice("permission-".length).replace(/-/g, "_"),
            value
          ])
      )
    ).toEqual(AWS_CLEANUP_APP_TOKEN_PERMISSIONS);
  });

  it("names every cleanup job in the scheduled failure issue", async () => {
    const workflow = await parseWorkflow(CLEANUP_WORKFLOW);
    const result = steps(workflow.jobs?.["notify-scheduled-result"])[0]?.env
      ?.RESULT;
    for (const job of Object.keys(workflow.jobs ?? {}).filter(
      (name) => name !== "notify-scheduled-result"
    ))
      expect(result).toContain(`${job}=\${{ needs.${job}.result }}`);
  });
});
