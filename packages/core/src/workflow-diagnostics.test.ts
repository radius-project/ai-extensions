import { redactCredentials } from "./credential-redaction.js";
import { describe, expect, it } from "vitest";
import { DEPLOY_RAD_COMMANDS_STEP } from "./index.js";
import type { WorkflowRunDetail } from "./workflow-observation.js";
import {
  collectWorkflowFailure,
  extractRadDeployError,
  extractRadDeployResourceErrors
} from "./workflow-diagnostics.js";
import { WorkflowReadInterruptedError } from "./workflow-read-policy.js";
import {
  explainOidcEnterpriseClaim,
  classifyDeployCloudAuthDrift,
  extractErrorLines,
  extractGitHubActionsStepLog
} from "./workflow-diagnostics.js";

// The exact rejection surfaced by GitHub Actions' "Azure Login (OIDC)" step when
// a personal-account repo hits a tenant that enforces the enterprise claim.
const MS_ERROR =
  "AADSTS7002381: Federated identity credentials issued by " +
  "'https://token.actions.githubusercontent.com/' for applications or managed " +
  "identities registered in this tenant must contain the enterprise claim with " +
  "value 'microsoft', 'github' or 'microsoftopensource' but actual value is ''.";

describe("workflow diagnostic redaction", () => {
  const credential = "opaque-diagnostic-fixture";
  const target = { repo: "org/app", runId: 41 };
  const run: WorkflowRunDetail = {
    status: "completed",
    conclusion: "failure",
    steps: [{ name: "Run rad commands", conclusion: "failure" }],
    jobs: [
      {
        name: credential,
        steps: [{ name: "Run rad commands", conclusion: "failure" }]
      }
    ]
  };
  const redactDiagnostic = (value: string) =>
    redactCredentials(value, [credential]);

  it.each(["available", "unavailable"])(
    "retains host-known masking in fixed publication text when control-plane evidence is %s",
    async (availability) => {
      const failure = await collectWorkflowFailure(
        target,
        run,
        { resourcesTouched: true },
        {
          redactDiagnostic: (value) =>
            redactCredentials(value, ["control-plane log", "failure details"]),
          readLog: async () => "Error: { ordinary failure }",
          sleep: async () => {},
          readControlPlaneLog: async () => {
            if (availability === "unavailable")
              throw new Error("Diagnostic read unavailable");
            return "ordinary tail";
          }
        }
      );
      expect(failure.message).toContain("[REDACTED]");
      expect(failure.narration.join("\n")).toContain("[REDACTED]");
      expect(JSON.stringify(failure)).not.toContain("control-plane log");
      expect(JSON.stringify(failure)).not.toContain("failure details");
      expect(failure.message).toContain(
        "View the full run: https://github.com/org/app/actions/runs/41"
      );
    }
  );

  it.each(["primary", "fallback", "teardown"])(
    "sanitizes escaped named values in %s and control-plane publication through a permissive host",
    async (phase) => {
      const secret = "unregistered-core-workflow-fixture";
      const controlSecret = "unregistered-core-control-fixture";
      const nested = JSON.stringify(JSON.stringify({ client_secret: secret }));
      const safeNested = JSON.stringify(
        JSON.stringify({ client_secret: "[REDACTED]" })
      );
      const safeControl = JSON.stringify(
        JSON.stringify({ password: "[REDACTED]" })
      );
      const steps = [
        {
          name: "Run rad commands",
          status: "completed",
          conclusion: phase === "teardown" ? "success" : "failure"
        },
        ...(phase === "teardown" ?
          [{ name: "Teardown", status: "completed", conclusion: "failure" }]
        : [])
      ];
      const failure = await collectWorkflowFailure(
        target,
        {
          status: "completed",
          conclusion: "failure",
          steps,
          jobs: phase === "fallback" ? [] : [{ name: "deploy", steps }]
        },
        { resourcesTouched: true },
        {
          redactDiagnostic: (value) => value,
          readLog: async () =>
            `deploy\t${phase === "teardown" ? "Teardown" : "Run rad commands"}\t2026-01-01 Error: { ${nested} }`,
          sleep: async () => {},
          readControlPlaneLog: async () =>
            JSON.stringify(JSON.stringify({ password: controlSecret }))
        }
      );
      expect(failure.radiusError).toBe(`Error: { ${safeNested} }`);
      expect(failure.message).toContain(safeNested);
      expect(failure.message).toContain(safeControl);
      expect(failure.narration.join("\n")).toContain(safeNested);
      expect(failure.narration.join("\n")).toContain(safeControl);
      expect(JSON.stringify(failure)).not.toContain(secret);
      expect(JSON.stringify(failure)).not.toContain(controlSecret);
    }
  );

  it.each([3945, 3965, 3970])(
    "keeps sanitized quoted-value truncation at padding %i from consuming the run link or control-plane tail",
    async (padding) => {
      const prefix = "Error: { " + "x".repeat(padding) + ' client_secret="';
      const safe = (prefix + '[REDACTED]" }').slice(0, 4000);
      const failure = await collectWorkflowFailure(
        target,
        run,
        { resourcesTouched: true },
        {
          redactDiagnostic: (value) => value,
          readLog: async () =>
            `${credential}\tRun rad commands\t2026-01-01 ${prefix}unregistered-${"z".repeat(100)}" }`,
          sleep: async () => {},
          readControlPlaneLog: async () => "ordinary control-plane tail"
        }
      );
      expect(failure.radiusError).toBe(safe);
      expect(failure.message).toContain("ordinary control-plane tail");
      expect(failure.message).toContain(
        "View the full run: https://github.com/org/app/actions/runs/41"
      );
      expect(failure.narration.join("\n")).toContain(safe);
      expect(JSON.stringify(failure)).not.toContain("unregistered");
    }
  );

  describe.each([
    { host: "core sanitizer", redactDiagnostic: redactCredentials },
    { host: "identity", redactDiagnostic: (value: string) => value }
  ])("through the $host host callback", ({ redactDiagnostic }) => {
    describe.each([
      { rounds: 1, phase: "primary" },
      { rounds: 2, phase: "primary" },
      { rounds: 3, phase: "primary" },
      { rounds: 1, phase: "fallback" },
      { rounds: 2, phase: "fallback" },
      { rounds: 3, phase: "fallback" }
    ])(
      "with $rounds serialization rounds in $phase and control-plane publication",
      ({ rounds, phase }) => {
        it.each([
          {
            shape: "newline before a quoted value",
            raw: '{"client_secret":\n"fixture-value","message":"ordinary"}',
            safe: '{"client_secret":\n"[REDACTED]","message":"ordinary"}',
            secret: "fixture-value"
          },
          {
            shape: "tab before a quoted value",
            raw: '{"client_secret":\t"fixture-value","message":"ordinary"}',
            safe: '{"client_secret":\t"[REDACTED]","message":"ordinary"}',
            secret: "fixture-value"
          },
          {
            shape: "single-quoted value with an escaped apostrophe",
            raw: String.raw`password='fixture\'suffix' message=ordinary`,
            safe: "password='[REDACTED]' message=ordinary",
            secret: "suffix"
          }
        ])("masks $shape in every diagnostic publication", async (fixture) => {
          const serialize = (value: string) => {
            for (let round = 0; round < rounds; round++)
              value = JSON.stringify(value);
            return value;
          };
          const raw = serialize(fixture.raw);
          const safe = serialize(fixture.safe);
          const failure = await collectWorkflowFailure(
            target,
            {
              status: "completed",
              conclusion: "failure",
              steps: [{ name: "Run rad commands", conclusion: "failure" }],
              jobs:
                phase === "fallback" ?
                  []
                : [
                    {
                      name: "deploy",
                      steps: [
                        { name: "Run rad commands", conclusion: "failure" }
                      ]
                    }
                  ]
            },
            { resourcesTouched: true },
            {
              redactDiagnostic,
              readLog: async () =>
                `deploy\tRun rad commands\t2026-01-01 Error: { ${raw} }`,
              sleep: async () => {},
              readControlPlaneLog: async () => `control-plane evidence ${raw}`
            }
          );
          expect.soft(failure.radiusError).toBe(`Error: { ${safe} }`);
          expect.soft(failure.message).toContain(`Error: { ${safe} }`);
          expect
            .soft(failure.message)
            .toContain(`control-plane evidence ${safe}`);
          expect
            .soft(failure.message)
            .toContain(
              "View the full run: https://github.com/org/app/actions/runs/41"
            );
          expect.soft(failure.narration).toContain(`  Error: { ${safe} }`);
          expect
            .soft(failure.narration)
            .toContain(`  control-plane evidence ${safe}`);
          for (const publication of [
            failure.message,
            failure.radiusError,
            failure.narration.join("\n")
          ]) {
            expect.soft(publication).toContain("[REDACTED]");
            expect.soft(publication).toContain("ordinary");
            expect.soft(publication).not.toContain(fixture.secret);
            expect.soft(publication).not.toContain("fixture");
          }
        });
      }
    );
  });

  it("masks an unterminated credential in a failed-step name without discarding later safe publications", async () => {
    const failure = await collectWorkflowFailure(
      target,
      {
        ...run,
        steps: [
          {
            name: 'Cleanup client_secret="unregistered-step',
            conclusion: "failure"
          }
        ]
      },
      { resourcesTouched: true },
      {
        redactDiagnostic: (value) => value,
        readLog: async () => null,
        sleep: async () => {},
        readControlPlaneLog: async () => "ordinary control-plane tail"
      }
    );
    expect(failure.message).toContain('Cleanup client_secret="[REDACTED]');
    expect(failure.message).toContain("ordinary control-plane tail");
    expect(failure.message).toContain(
      "View the full run: https://github.com/org/app/actions/runs/41"
    );
    expect(JSON.stringify(failure)).not.toContain("unregistered-step");
  });

  it("redacts both log sources and step names without losing primary attribution", async () => {
    const result = await collectWorkflowFailure(
      target,
      {
        ...run,
        steps: [
          ...run.steps,
          { name: `Cleanup ${credential}`, conclusion: "failure" }
        ]
      },
      { resourcesTouched: true },
      {
        redactDiagnostic,
        readLog: async () =>
          `${credential}\tRun rad commands\t2026-01-01 Error: { quota ${credential} }\nother\tCleanup\t2026-01-01 Error: { secondary failure }`,
        sleep: async () => {},
        readControlPlaneLog: async () =>
          `provisioning failed: access_token="${credential}"`
      }
    );
    expect(result.radiusError).toBe("Error: { quota [REDACTED] }");
    expect(result.message).toContain(
      "Failed step: Run rad commands, Cleanup [REDACTED]."
    );
    expect(result.message).toContain('access_token="[REDACTED]"');
    expect(JSON.stringify(result)).not.toContain(credential);
    expect(result.message).not.toContain("secondary failure");
    expect(result.message).toContain(
      "https://github.com/org/app/actions/runs/41"
    );
  });

  it("redacts before the Radius excerpt's character limit can split an opaque credential", async () => {
    const prefix = "Error: { " + "x".repeat(3985);
    const result = await collectWorkflowFailure(
      target,
      run,
      { resourcesTouched: true },
      {
        redactDiagnostic,
        readLog: async () =>
          `${credential}\tRun rad commands\t2026-01-01 ${prefix}${credential} trailing }`,
        sleep: async () => {},
        readControlPlaneLog: async () => null
      }
    );
    expect(result.radiusError).toHaveLength(4000);
    expect(result.radiusError).toBe(
      (prefix + "[REDACTED] trailing }").slice(0, 4000)
    );
    expect(result.radiusError).not.toContain("opaque");
  });

  it("applies recognizable and named credential rules even with a permissive host port", async () => {
    const recognizable = ["ghp", "synthetic_fixture"].join("_");
    const result = await collectWorkflowFailure(
      target,
      run,
      { resourcesTouched: true },
      {
        redactDiagnostic: (value) => value,
        readLog: async () =>
          `Error: { password=synthetic-value ${recognizable} }`,
        sleep: async () => {},
        readControlPlaneLog: async () => "ordinary provisioning detail"
      }
    );
    expect(result.radiusError).toBe(
      "Error: { password=[REDACTED] [REDACTED] }"
    );
    expect(JSON.stringify(result)).not.toContain(recognizable);
    expect(result.message).toContain("ordinary provisioning detail");
  });

  it("redacts a multiline credential before retaining the control-plane tail", async () => {
    const controlPlaneLog = [
      'client_secret="fixture-secret-opening',
      ...Array.from({ length: 40 }, (_, index) => `fixture-secret-${index}`),
      'fixture-secret-closing"',
      "tail failure"
    ].join("\n");
    const result = await collectWorkflowFailure(
      target,
      run,
      { resourcesTouched: true },
      {
        redactDiagnostic,
        readLog: async () => null,
        sleep: async () => {},
        readControlPlaneLog: async () => controlPlaneLog
      }
    );
    expect(result.message).toContain(
      'client_secret="[REDACTED]"\ntail failure'
    );
    expect(JSON.stringify(result)).not.toContain("fixture-secret");
    expect(result.narration).toContain("  tail failure");
  });

  it("sanitizes attributable teardown diagnostics while preserving the conservative warning", async () => {
    const steps = [
      { name: "Run rad commands", status: "completed", conclusion: "success" },
      { name: "Teardown", status: "completed", conclusion: "failure" }
    ];
    const result = await collectWorkflowFailure(
      target,
      { ...run, steps, jobs: [{ name: credential, steps }] },
      { resourcesTouched: true },
      {
        redactDiagnostic,
        readLog: async () =>
          `${credential}\tTeardown\t2026-01-01 Error: { persistence detail ${credential} }`,
        sleep: async () => {},
        readControlPlaneLog: async () => null
      }
    );
    expect(result.radiusError).toBe("Error: { persistence detail [REDACTED] }");
    expect(result.message).toContain("Radius state may not have been saved.");
    expect(JSON.stringify(result)).not.toContain(credential);
  });

  it("fails explicitly without a trusted redaction port before any read", async () => {
    const reads = {
      redactDiagnostic,
      readLog: async () => {
        throw new Error("Unexpected log read");
      },
      sleep: async () => {},
      readControlPlaneLog: async () => {
        throw new Error("Unexpected artifact read");
      }
    };
    Reflect.deleteProperty(reads, "redactDiagnostic");
    await expect(
      collectWorkflowFailure(target, run, { resourcesTouched: true }, reads)
    ).rejects.toThrow("Workflow diagnostics require a credential redactor.");
  });

  it("propagates redaction failure instead of publishing unsanitized detail", async () => {
    await expect(
      collectWorkflowFailure(
        target,
        run,
        { resourcesTouched: true },
        {
          redactDiagnostic: () => {
            throw new Error("Redactor unavailable");
          },
          readLog: async () => `Error: ${credential}`,
          sleep: async () => {},
          readControlPlaneLog: async () => null
        }
      )
    ).rejects.toThrow("Redactor unavailable");
  });
});

describe("post-deployment teardown evidence", () => {
  function run(): WorkflowRunDetail {
    const steps = [
      { name: "Run rad commands", status: "completed", conclusion: "success" },
      { name: "Teardown", status: "completed", conclusion: "failure" }
    ];
    return {
      status: "completed",
      conclusion: "failure",
      steps,
      jobs: [{ name: "deploy", steps: steps.map((step) => ({ ...step })) }]
    };
  }
  async function diagnose(
    observed: WorkflowRunDetail,
    log: string | null = null
  ) {
    return collectWorkflowFailure(
      { repo: "org/app", runId: 41 },
      observed,
      { resourcesTouched: true },
      {
        readLog: async () => log,
        redactDiagnostic: redactCredentials,
        sleep: async () => {},
        readControlPlaneLog: async () => null
      }
    );
  }

  it.each([null, "deploy\tTeardown\t2026-01-01 Error: { teardown failed }"])(
    "explains command success followed by failed teardown without claiming persistence failure (%s)",
    async (log) => {
      const result = await diagnose(run(), log);
      expect(result.message).toMatch(
        /^Deployment commands completed successfully, but post-deployment teardown, which saves Radius state, failed\. Resources may have changed\./
      );
      expect(result.message).toContain("Failed step: Teardown.");
      expect(result.message).toContain(
        "Radius state may not have been saved. The next deployment could restore older state that no longer matches the cloud resources. Review the Teardown logs and verify saved state before retrying."
      );
      expect(result.message).not.toContain("saving Radius state failed");
      expect(result.radiusError).toBe(log ? "Error: { teardown failed }" : "");
    }
  );

  it.each([
    {
      name: "no jobs",
      change: (value: WorkflowRunDetail) => {
        value.jobs = [];
      }
    },
    {
      name: "another failed post-deployment step",
      change: (value: WorkflowRunDetail) => {
        const step = {
          name: "Publish deployed graph and status",
          status: "completed",
          conclusion: "failure"
        };
        value.steps.push(step);
        value.jobs[0].steps?.push(step);
      }
    },
    {
      name: "job-only additional failure",
      change: (value: WorkflowRunDetail) => {
        value.jobs[0].steps?.push({
          name: "Publish deployed graph and status",
          status: "completed",
          conclusion: "failure"
        });
      }
    },
    {
      name: "incomplete flattened step",
      change: (value: WorkflowRunDetail) => {
        value.steps[0].status = "in_progress";
      }
    },
    {
      name: "unknown deployment conclusion",
      change: (value: WorkflowRunDetail) => {
        value.steps[0].conclusion = null;
      }
    },
    {
      name: "skipped deployment",
      change: (value: WorkflowRunDetail) => {
        value.steps[0].conclusion = "skipped";
      }
    },
    {
      name: "primary failure",
      change: (value: WorkflowRunDetail) => {
        value.steps[0].conclusion = "failure";
        value.jobs[0].steps = value.steps;
      }
    },
    {
      name: "duplicate flattened step",
      change: (value: WorkflowRunDetail) => {
        value.steps.push(value.steps[0]);
      }
    },
    {
      name: "duplicate job steps",
      change: (value: WorkflowRunDetail) => {
        value.jobs[0].steps?.push(value.steps[0]);
      }
    },
    {
      name: "missing job steps",
      change: (value: WorkflowRunDetail) => {
        delete value.jobs[0].steps;
      }
    },
    {
      name: "missing job name",
      change: (value: WorkflowRunDetail) => {
        delete value.jobs[0].name;
      }
    },
    {
      name: "duplicate job name",
      change: (value: WorkflowRunDetail) => {
        value.jobs.push({ name: "deploy" });
      }
    },
    {
      name: "duplicate deployment jobs",
      change: (value: WorkflowRunDetail) => {
        value.jobs.push({ name: "other", steps: [value.steps[0]] });
      }
    },
    {
      name: "cross-job match",
      change: (value: WorkflowRunDetail) => {
        value.jobs = [
          { name: "first", steps: [value.steps[0]] },
          { name: "second", steps: [value.steps[1]] }
        ];
      }
    },
    {
      name: "conflicting job conclusion",
      change: (value: WorkflowRunDetail) => {
        value.jobs[0].steps = [
          { ...value.steps[0], conclusion: "failure" },
          value.steps[1]
        ];
      }
    },
    {
      name: "successful teardown",
      change: (value: WorkflowRunDetail) => {
        value.steps[1].conclusion = "success";
      }
    },
    {
      name: "cancellation",
      change: (value: WorkflowRunDetail) => {
        value.conclusion = "cancelled";
      }
    }
  ])("does not claim command success with $name", async ({ change }) => {
    const observed = run();
    change(observed);
    const result = await diagnose(observed);
    expect(result.message).toMatch(/^Deployment failed/);
  });

  it("requires job evidence even when omitted by a legacy caller", async () => {
    const { jobs: _jobs, ...observed } = run();
    const result = await collectWorkflowFailure(
      { repo: "org/app", runId: 41 },
      observed,
      { resourcesTouched: true },
      {
        readLog: async () => null,
        redactDiagnostic: redactCredentials,
        sleep: async () => {},
        readControlPlaneLog: async () => null
      }
    );
    expect(result.message).toMatch(/^Deployment failed/);
  });

  it("permits successful and skipped unrelated steps", async () => {
    const observed = run();
    const steps = [
      {
        name: "Publish deployed graph and status",
        status: "completed",
        conclusion: "success"
      },
      { name: "Unneeded step", status: "completed", conclusion: "skipped" }
    ];
    observed.steps.push(...steps);
    observed.jobs[0].steps?.push(...steps);
    expect((await diagnose(observed)).message).toMatch(
      /^Deployment commands completed successfully/
    );
  });

  it.each([
    {
      name: "attributed teardown followed by another job's error",
      log: "deploy\tTeardown\t2026-01-01 Error: { teardown }\nother\tOther\t2026-01-01 Error: { unrelated }",
      expected: "Error: { teardown }"
    },
    {
      name: "unmatched teardown job",
      log: "other\tTeardown\t2026-01-01 Error: { other job }",
      expected: ""
    },
    {
      name: "ambiguous teardown jobs",
      log: "deploy\tTeardown\t2026-01-01 Error: { first }\nother\tTeardown\t2026-01-01 Error: { second }",
      expected: ""
    },
    {
      name: "no teardown log and an unrelated error",
      log: "other\tOther\t2026-01-01 Error: { unrelated }",
      expected: ""
    },
    {
      name: "attributed teardown without an error followed by an unrelated error",
      log: "deploy\tTeardown\t2026-01-01 Finishing teardown\nother\tOther\t2026-01-01 Error: { unrelated }",
      expected: ""
    },
    {
      name: "unstructured error without job attribution",
      log: "Error: { unattributed }",
      expected: ""
    }
  ])(
    "keeps only supported excerpt attribution for $name",
    async ({ log, expected }) => {
      const result = await diagnose(run(), log);
      expect(result.radiusError).toBe(expected);
      expect(result.message).toMatch(
        /^Deployment commands completed successfully/
      );
      expect(result.message).not.toContain("unrelated");
      expect(result.narration.join("\n")).not.toContain("unrelated");
      if (expected) {
        expect(result.message).toContain(expected);
        expect(result.narration.join("\n")).toContain(expected);
      } else {
        expect(result.message).not.toContain("Error: {");
        expect(result.narration).toEqual([]);
      }
    }
  );

  it("preserves whole-log fallback when teardown failure cannot be established", async () => {
    const observed = run();
    observed.jobs = [];
    const result = await diagnose(
      observed,
      "other\tOther\t2026-01-01 Error: { generic failure }"
    );
    expect(result.message).toMatch(/^Deployment failed/);
    expect(result.radiusError).toBe("Error: { generic failure }");
    expect(result.narration.join("\n")).toContain("Error: { generic failure }");
  });
});

it("exports the deployment step name used by workflow evidence consumers", () => {
  expect(DEPLOY_RAD_COMMANDS_STEP).toBe("Run rad commands");
});

it("shows why a step stopped a deploy before any rad command ran", async () => {
  const steps = [
    { name: "Configure AWS Credentials (OIDC)", conclusion: "success" },
    { name: "Check the deploy role's AWS account", conclusion: "failure" },
    { name: "Run rad commands", conclusion: "skipped" },
    { name: "Publish deployed graph and status", conclusion: "success" },
    { name: "Teardown", conclusion: "failure" }
  ];
  const cause =
    "AWS_ROLE_ARN is in AWS account 444455556666, but AWS_ACCOUNT_ID is 111122223333. Fix AWS_ROLE_ARN or AWS_ACCOUNT_ID in this GitHub environment's variables so both name the same account.";
  // `gh run view --log` labels these rows UNKNOWN STEP, as in real AWS runs.
  const log = [
    `##[error]${cause}`,
    "##[error]Process completed with exit code 1.",
    ...Array.from(
      { length: 12 },
      (_, i) => `# step ${i} failed: rad: command not found`
    ),
    ...Array.from({ length: 12 }, () => "k3d: command not found"),
    "##[error]Process completed with exit code 127."
  ]
    .map((line) => `deploy\tUNKNOWN STEP\t2026-11-05T00:00:00Z ${line}`)
    .join("\n");
  const result = await collectWorkflowFailure(
    { repo: "org/app", runId: 41 },
    { status: "completed", conclusion: "failure", steps, jobs: [] },
    { provider: "aws", resourcesTouched: false },
    {
      readLog: async () => log,
      redactDiagnostic: redactCredentials,
      sleep: async () => {},
      readControlPlaneLog: async () => null
    }
  );
  expect(result.message).toContain(
    "Failed step: Check the deploy role's AWS account, Teardown.\n\n##[error]" +
      cause +
      "\n"
  );
  expect(result.narration).toContain("  ##[error]" + cause);
});

it("shows the coded cause when an AWS preflight check stops a deploy", async () => {
  const steps = [
    { name: "Check AWS deployment inputs", conclusion: "success" },
    { name: "Configure AWS Credentials (OIDC)", conclusion: "success" },
    { name: "Check the deploy role's AWS account", conclusion: "success" },
    { name: "Verify AWS subnets", conclusion: "failure" },
    { name: "Set up control plane", conclusion: "skipped" },
    { name: "Run rad commands", conclusion: "skipped" },
    { name: "Publish deployed graph and status", conclusion: "skipped" },
    { name: "Teardown", conclusion: "skipped" }
  ];
  const cause =
    "[AWS_SUBNET_SHARED_ZONE] RADIUS_SUBNET_IDS has more than one subnet in the same zone (us-west-2a: subnet-0a1 and subnet-0a2). Rerun environment setup and choose one private subnet in each of at least two Availability Zones in the cluster's VPC.";
  const log = [
    `##[error]${cause}`,
    "##[error]Process completed with exit code 1."
  ]
    .map((line) => `deploy\tUNKNOWN STEP\t2026-11-05T00:00:00Z ${line}`)
    .join("\n");
  const result = await collectWorkflowFailure(
    { repo: "org/app", runId: 42 },
    { status: "completed", conclusion: "failure", steps, jobs: [] },
    { provider: "aws", resourcesTouched: false },
    {
      readLog: async () => log,
      redactDiagnostic: redactCredentials,
      sleep: async () => {},
      readControlPlaneLog: async () => null
    }
  );
  expect(result.message).toContain(
    "Failed step: Verify AWS subnets.\n\n##[error]" + cause + "\n"
  );
  expect(result.authDriftMessage).toBe("");
});

it("shows the Gateway's rejection when Run rad commands fails after rad succeeded", async () => {
  const steps = [
    { name: "Run rad commands", conclusion: "failure" },
    { name: "Publish deployed graph and status", conclusion: "success" },
    { name: "Teardown", conclusion: "success" }
  ];
  const cause =
    "Gateway radius-system/radius did not accept HTTPRoute default-shop/routes-abc (routes resource 'front', application 'shop', environment 'prod'): RuleMatchConflict. It likely conflicts with default-blog/routes-def (application 'blog', environment 'dev'), which the Gateway accepted first.";
  const log = [
    "Deployment Complete",
    "Resources:",
    "    front           Radius.Compute/routes",
    "##[group]Verify routes",
    "Compiling .radius/app.bicep",
    `##[error]${cause}`,
    "##[endgroup]",
    "##[error]Process completed with exit code 1."
  ]
    .map(
      (line) =>
        `Deploy with Radius\tRun rad commands\t2026-12-22T00:00:00Z ${line}`
    )
    .join("\n");
  const result = await collectWorkflowFailure(
    { repo: "org/app", runId: 43 },
    {
      status: "completed",
      conclusion: "failure",
      steps,
      jobs: [{ name: "Deploy with Radius", steps }]
    },
    { provider: "aws", resourcesTouched: true },
    {
      readLog: async () => log,
      redactDiagnostic: redactCredentials,
      sleep: async () => {},
      readControlPlaneLog: async () => null
    }
  );
  expect(result.message).toContain(
    "Failed step: Run rad commands.\n\n##[error]" + cause
  );
  expect(result.radiusError.split("\n")[0]).toBe("##[error]" + cause);
  expect(result.resourceErrors).toEqual([]);
  expect(result.authDriftMessage).toBe("");
});

describe("explainOidcEnterpriseClaim", () => {
  it("explains the Microsoft-tenant rejection, parsing accepted + empty actual value", () => {
    const out = explainOidcEnterpriseClaim(MS_ERROR);
    expect(out).not.toBe("");
    // All three accepted values are surfaced dynamically (parsed, not hardcoded).
    expect(out).toContain("microsoft");
    expect(out).toContain("github");
    expect(out).toContain("microsoftopensource");
    // Frames it as the missing "enterprise" claim.
    expect(out.toLowerCase()).toContain("enterprise");
    expect(out).toContain("missing");
    // Explains the personal-account root cause and the empty actual value.
    expect(out.toLowerCase()).toContain("personal");
    expect(out).toContain("empty");
  });

  describe("extractGitHubActionsStepLog", () => {
    it("isolates the actual Azure Login step from advisory text that mentions AADSTS7002381", () => {
      const log = [
        "verify\tAzure Login (OIDC)\t2026-08-07T04:04:47Z ##[error]No subscriptions found.",
        'verify\tReport possible GitHub enterprise-claim mismatch\t2026-08-07T04:04:48Z echo "Check for AADSTS7002381"',
        'verify\tReport possible GitHub enterprise-claim mismatch\t2026-08-07T04:04:48Z echo "must contain the enterprise claim"'
      ].join("\n");
      const azureLogin = extractGitHubActionsStepLog(log, "Azure Login (OIDC)");
      expect(azureLogin).toContain("No subscriptions found");
      expect(azureLogin).not.toContain("AADSTS7002381");
      expect(explainOidcEnterpriseClaim(azureLogin)).toBe("");
    });

    it("returns an empty string when structured step prefixes are unavailable", () => {
      expect(
        extractGitHubActionsStepLog(
          "AADSTS7002381 was mentioned outside a structured step log",
          "Azure Login (OIDC)"
        )
      ).toBe("");
    });

    it("isolates Azure Login when gh labels every log row UNKNOWN STEP", () => {
      const log = [
        "verify\tUNKNOWN STEP\t2026-08-07T04:04:46Z ##[group]Run azure/login@abc123",
        "verify\tUNKNOWN STEP\t2026-08-07T04:04:47Z Running Azure CLI Login.",
        `verify\tUNKNOWN STEP\t2026-08-07T04:04:48Z ##[error]${MS_ERROR}`,
        "verify\tUNKNOWN STEP\t2026-08-07T04:04:49Z ##[endgroup]",
        "verify\tUNKNOWN STEP\t2026-08-07T04:04:50Z Logout succeeded.",
        'verify\tUNKNOWN STEP\t2026-08-07T04:04:51Z ##[group]Run echo "Check for AADSTS7002381"',
        "verify\tUNKNOWN STEP\t2026-08-07T04:04:52Z must contain the enterprise claim"
      ].join("\n");

      const azureLogin = extractGitHubActionsStepLog(log, "Azure Login (OIDC)");
      expect(azureLogin).toContain("AADSTS7002381");
      expect(azureLogin).toContain("Logout succeeded");
      expect(azureLogin).not.toContain('Run echo "Check for AADSTS7002381"');
      expect(explainOidcEnterpriseClaim(azureLogin)).toContain(
        "GitHub Enterprise"
      );
    });
  });

  it("is tenant-agnostic: surfaces a non-Microsoft tenant's accepted + actual values", () => {
    const log =
      "AADSTS7002381: ... must contain the enterprise claim with value " +
      "'contoso' or 'fabrikam' but actual value is 'personal-acct'.";
    const out = explainOidcEnterpriseClaim(log);
    expect(out).not.toBe("");
    expect(out).toContain("contoso");
    expect(out).toContain("fabrikam");
    expect(out).toContain("personal-acct");
    // Proves nothing is hardcoded to Microsoft's values.
    expect(out).not.toContain("microsoft");
  });

  it("distinguishes a present-but-untrusted claim value (not 'missing')", () => {
    const log =
      "AADSTS7002381: ... must contain the enterprise claim with value " +
      "'microsoft' or 'github' but actual value is 'fabrikam'.";
    const out = explainOidcEnterpriseClaim(log);
    expect(out).not.toBe("");
    // The claim IS present, just not trusted — must not say it's "missing".
    expect(out).toContain("not trusted");
    expect(out).toContain("fabrikam");
    expect(out).not.toContain("missing");
  });

  it("returns '' for an unrelated error", () => {
    expect(explainOidcEnterpriseClaim("some unrelated error: forbidden")).toBe(
      ""
    );
  });

  it("falls back to a generic accepted label and 'not reported' when only the AADSTS code is present", () => {
    const log =
      "Login failed: AADSTS7002381 was returned by the token endpoint.";
    const out = explainOidcEnterpriseClaim(log);
    expect(out).not.toBe("");
    expect(out).toContain("a value required by the target Azure tenant");
    // Actual value was not parseable — don't assert a definite empty/personal value.
    expect(out).toContain("not reported");
    expect(out).not.toContain("missing");
    expect(out).not.toContain("empty (this repository");
  });

  it("returns '' for empty / undefined input", () => {
    expect(explainOidcEnterpriseClaim("")).toBe("");
    expect(explainOidcEnterpriseClaim(undefined)).toBe("");
    expect(explainOidcEnterpriseClaim(null)).toBe("");
  });
});

describe("classifyDeployCloudAuthDrift", () => {
  // Exception 5.2: a redeploy whose cloud login/credentials step fails before
  // `rad deploy` touches a resource is credential drift, not a resource failure.
  it("classifies an Azure login-step failure before any resource was touched", () => {
    const out = classifyDeployCloudAuthDrift({
      provider: "azure",
      resourcesTouched: false,
      failedStepNames: ["Azure Login (OIDC)"]
    });
    expect(out).toContain("Cloud authentication or authorization failed");
    expect(out).toContain("Azure");
    expect(out).toContain("federated credential or role assignment");
    expect(out).toContain("Re-verify the environment's credentials");
    // Prior verification is unknown here, so the message must not assert it.
    expect(out).toContain("If this environment authenticated before");
    expect(out).not.toContain("verified earlier");
  });

  it("classifies an AWS configure-credentials / assume-role failure", () => {
    expect(
      classifyDeployCloudAuthDrift({
        provider: "aws",
        resourcesTouched: false,
        failedStepNames: ["Configure AWS Credentials"]
      })
    ).toContain("AWS");
    const assume = classifyDeployCloudAuthDrift({
      provider: "aws",
      resourcesTouched: false,
      failedStepNames: ["Assume role"]
    });
    expect(assume).toContain("IAM role's trust policy or permissions");
  });

  it("uses a provider-agnostic label for an unknown provider", () => {
    // An unknown provider cannot be tied to a provider-specific login step, so
    // its failure is no longer force-classified as drift.
    const out = classifyDeployCloudAuthDrift({
      provider: "gcp",
      resourcesTouched: false,
      failedStepNames: ["OIDC login"]
    });
    expect(out).toBe("");
  });

  it("returns '' once a resource was touched (that is a 5.1 resource failure)", () => {
    expect(
      classifyDeployCloudAuthDrift({
        provider: "azure",
        resourcesTouched: true,
        failedStepNames: ["Azure Login (OIDC)"]
      })
    ).toBe("");
  });

  it("returns '' when no failed step looks like a cloud auth step", () => {
    expect(
      classifyDeployCloudAuthDrift({
        provider: "aws",
        resourcesTouched: false,
        failedStepNames: ["Run rad commands", undefined]
      })
    ).toBe("");
  });

  it("returns '' when there are no failed steps at all", () => {
    expect(
      classifyDeployCloudAuthDrift({
        provider: "azure",
        resourcesTouched: false,
        failedStepNames: []
      })
    ).toBe("");
  });

  it("returns '' when a mutation step failed even though login is also listed", () => {
    // A failed mutation step (e.g. registering credentials with Radius) means
    // state was already being changed, so this is not clean pre-mutation drift.
    expect(
      classifyDeployCloudAuthDrift({
        provider: "azure",
        resourcesTouched: false,
        failedStepNames: [
          "Azure Login (OIDC)",
          "Register cloud credentials with Radius"
        ]
      })
    ).toBe("");
  });

  it("does not misread a mutation step that mentions credentials as a login failure", () => {
    expect(
      classifyDeployCloudAuthDrift({
        provider: "azure",
        resourcesTouched: false,
        failedStepNames: ["Refresh external deployment target credentials"]
      })
    ).toBe("");
  });

  it("returns '' when the environment never verified (bypassed), even at the login step", () => {
    expect(
      classifyDeployCloudAuthDrift({
        provider: "azure",
        resourcesTouched: false,
        failedStepNames: ["Azure Login (OIDC)"],
        environmentPreviouslyVerified: false
      })
    ).toBe("");
  });

  it("classifies drift when the environment previously verified and login failed", () => {
    const out = classifyDeployCloudAuthDrift({
      provider: "aws",
      resourcesTouched: false,
      failedStepNames: ["Configure AWS Credentials (OIDC)"],
      environmentPreviouslyVerified: true
    });
    expect(out).toContain("Cloud authentication or authorization failed");
    // Prior success is proven, so the message may assert it.
    expect(out).toContain("This environment verified earlier");
  });
});

describe("extractErrorLines", () => {
  it("returns trailing error-ish lines only", () => {
    const log = [
      "starting up",
      "everything is fine",
      "Error: something exploded",
      "cleanup done",
      "fatal: giving up"
    ].join("\n");
    const out = extractErrorLines(log, 8);
    expect(out).toContain("Error: something exploded");
    expect(out).toContain("fatal: giving up");
    expect(out).not.toContain("everything is fine");
  });

  describe("Radius excerpts", () => {
    it("does not borrow another step's log or a nested ungrouped boundary", () => {
      expect(
        extractGitHubActionsStepLog("job\tOther\tdate error", "Deploy")
      ).toBe("");
      const text = [
        "job\tUNKNOWN STEP\tdate before login",
        "job\tUNKNOWN STEP\tdate ##[group]Run azure/login@v2",
        "job\tUNKNOWN STEP\tdate ##[group]nested",
        "job\tUNKNOWN STEP\tdate error",
        "job\tUNKNOWN STEP\tdate ##[endgroup]"
      ].join("\n");
      expect(extractGitHubActionsStepLog(text, "Azure Login (OIDC)")).toBe(
        text.split("\n").slice(1).join("\n")
      );
    });
    it("explains an enterprise policy whose accepted value is not quoted", () => {
      expect(
        explainOidcEnterpriseClaim(
          "must contain the enterprise claim with value enterprise but actual value is 'other'"
        )
      ).toContain("a value required by the target Azure tenant");
    });
    it.each([undefined, null, ""])("accepts an unavailable log: %s", (log) => {
      expect(extractRadDeployError(log)).toBe("");
    });
    it("takes the last structured block and stops at the trace or Actions wrapper", () => {
      const prefix = "job\tRun rad commands\t2026-01-01 ";
      expect(
        extractRadDeployError(
          [
            "Error: { old }",
            "Error: {",
            "recipe failed",
            "TraceId: 123",
            "ignored error"
          ]
            .map((line) => prefix + line)
            .join("\n")
        )
      ).toBe("Error: {\nrecipe failed\nTraceId: 123");
      expect(
        extractRadDeployError(
          "Error: {\nrecipe failed\nError: Process completed"
        )
      ).toBe("Error: {\nrecipe failed");
      expect(extractRadDeployError("Error: { detail }", 8)).toBe("Error: {");
    });
    it("bounds fallback lines and the final excerpt", () => {
      const lines = Array.from({ length: 21 }, (_, i) => `error ${i}`);
      expect(extractRadDeployError(lines.join("\n"))).toBe(
        lines.slice(1).join("\n")
      );
      expect(extractRadDeployError("normal\nerror detail\n", 5)).toBe("error");
      expect(extractRadDeployError("normal")).toBe("");
    });
    it("puts error annotations before the trailing error lines of later steps", () => {
      const prefix = "deploy\tUNKNOWN STEP\t2026-01-01T00:00:00Z ";
      const cause =
        "##[error]AWS_ROLE_ARN is in AWS account 444455556666, but AWS_ACCOUNT_ID is 111122223333.";
      const later = Array.from(
        { length: 25 },
        (_, i) => `line ${i}: rad: command not found`
      );
      const log = [
        "##[group]Run aws sts get-caller-identity",
        cause,
        "##[error]Process completed with exit code 1.",
        ...later
      ]
        .map((line) => prefix + line)
        .join("\n");
      expect(extractRadDeployError(log).split("\n")).toEqual([
        cause,
        ...later.slice(-19)
      ]);
    });
    it.each([
      { annotations: 19, trailing: 1 },
      { annotations: 20, trailing: 0 },
      { annotations: 21, trailing: 0 }
    ])(
      "keeps 20 lines with $annotations annotations, in log order",
      ({ annotations, trailing }) => {
        const causes = Array.from(
          { length: annotations },
          (_, i) => `##[error]cause ${i}`
        );
        const later = ["error a", "error b"];
        expect(
          extractRadDeployError([...causes, ...later].join("\n")).split("\n")
        ).toEqual([
          ...causes.slice(0, 20),
          ...(trailing ? later.slice(-trailing) : [])
        ]);
      }
    );
    it("keeps the generic exit annotation among trailing lines only", () => {
      expect(
        extractRadDeployError(
          "##[error]Process completed with exit code 1.\nerror later"
        )
      ).toBe("##[error]Process completed with exit code 1.\nerror later");
    });
  });

  describe("terminal collection of an already-observed run", () => {
    const target = Object.freeze({ repo: "org/app", runId: 41 });
    it.each([
      "in_progress",
      "waiting",
      "queued",
      "future_status",
      "",
      undefined
    ])(
      "does not collect failure evidence when the observed status is %j",
      async (status) => {
        const observed: WorkflowRunDetail = {
          status,
          conclusion: "failure",
          jobs: [],
          steps: [{ name: "Azure Login (OIDC)", conclusion: "failure" }]
        };
        const reads: string[] = [];
        const result = await collectWorkflowFailure(
          target,
          observed,
          { provider: "azure", resourcesTouched: false },
          {
            readLog: async () => {
              reads.push("workflow");
              return "Error: incomplete run";
            },
            redactDiagnostic: redactCredentials,
            sleep: async () => {},
            readControlPlaneLog: async () => {
              reads.push("control-plane");
              return "incomplete control-plane evidence";
            }
          }
        );
        expect(reads).toEqual([]);
        expect(result).toEqual({
          message:
            "Workflow outcome is unconfirmed. View the full run: https://github.com/org/app/actions/runs/41",
          radiusError: "",
          resourceErrors: [],
          authDriftMessage: "",
          narration: []
        });
      }
    );
    const run = Object.freeze({
      status: "completed",
      conclusion: "failure",
      steps: Object.freeze([
        Object.freeze({ name: "Azure Login (OIDC)", conclusion: "failure" }),
        Object.freeze({ name: "Run rad commands", conclusion: "skipped" }),
        Object.freeze({ name: "Checkout", conclusion: "success" }),
        Object.freeze({ name: "Waiting", conclusion: null })
      ])
    });
    it("prefixes Azure OIDC claim help before raw failure and reads diagnostics in order", async () => {
      const calls: string[] = [];
      const result = await collectWorkflowFailure(
        target,
        { ...run, steps: [...run.steps] },
        { provider: "azure", resourcesTouched: false },
        {
          readLog: async (repo, runId) => {
            expect([repo, runId]).toEqual(["org/app", 41]);
            expect(calls).toEqual([]);
            calls.push("workflow");
            return `deploy\tAzure Login (OIDC)\t2026-01-01 ${MS_ERROR}`;
          },
          redactDiagnostic: redactCredentials,
          sleep: async () => {},
          readControlPlaneLog: async () => {
            expect(calls).toEqual(["workflow"]);
            calls.push("control-plane");
            return "control-plane evidence";
          }
        }
      );
      expect(calls).toEqual(["workflow", "control-plane"]);
      expect(result.message).toMatch(
        /^Azure Login \(OIDC\) was rejected because this repository/
      );
      expect(result.message).toContain(
        'GitHub OIDC token is missing the required "enterprise" claim.'
      );
      expect(result.message).toContain(
        "microsoft, github, microsoftopensource (actual: empty"
      );
      expect(result.message).toContain(
        "\u2014 raw error \u2014\nDeployment failed (failure). Failed step: Azure Login (OIDC).\n\n" +
          "\u2014 control-plane log \u2014\ncontrol-plane evidence\n\n" +
          "View the full run: https://github.com/org/app/actions/runs/41"
      );
      expect(result.radiusError).toBe("");
      expect(result.narration).toEqual([
        "",
        "──────── control-plane log ────────",
        "  control-plane evidence",
        "───────────────────────────────────"
      ]);
    });
    it.each([null, "", "  \n "])(
      "retains ordinary failure for missing log %j and still reads control-plane evidence",
      async (log) => {
        const calls: string[] = [];
        const result = await collectWorkflowFailure(
          target,
          { ...run, steps: [...run.steps] },
          {
            provider: "azure",
            resourcesTouched: false
          },
          {
            readLog: async (repo, runId) => {
              calls.push(`${repo}:${runId}`);
              return log;
            },
            redactDiagnostic: redactCredentials,
            sleep: async (milliseconds) => {
              calls.push(`sleep:${milliseconds}`);
            },
            readControlPlaneLog: async () => {
              calls.push("control-plane");
              return log;
            }
          }
        );
        expect(calls).toEqual([
          "org/app:41",
          "sleep:1000",
          "org/app:41",
          "sleep:2000",
          "org/app:41",
          "control-plane"
        ]);
        expect(result.message).toBe(
          "Deployment failed (failure). Failed step: Azure Login (OIDC).\n\nView the full run: https://github.com/org/app/actions/runs/41"
        );
        expect(result.radiusError).toBe("");
        expect(result.narration).toEqual([]);
        expect(result.authDriftMessage).toContain(
          "If this environment authenticated before"
        );
      }
    );
    it("retains observed failure and explicitly reports both secondary read failures without leaking exceptions", async () => {
      const calls: string[] = [];
      const result = await collectWorkflowFailure(
        target,
        { ...run, steps: [...run.steps] },
        {
          provider: "azure",
          resourcesTouched: false
        },
        {
          readLog: () => {
            calls.push("log");
            throw new Error("fixture-private-log-detail");
          },
          redactDiagnostic: redactCredentials,
          sleep: async () => {},
          readControlPlaneLog: () => {
            calls.push("control-plane");
            throw new Error("fixture-private-artifact-detail");
          }
        }
      );
      expect(result.message).toBe(
        "Deployment failed (failure). Failed step: Azure Login (OIDC).\n\nThe workflow log could not be read.\n\nThe control-plane log could not be read.\n\nView the full run: https://github.com/org/app/actions/runs/41"
      );
      expect(calls).toEqual(["log", "log", "log", "control-plane"]);
      expect(JSON.stringify(result)).not.toContain("fixture-private");
      expect(result.authDriftMessage).toContain("Cloud authentication");
      expect(result.radiusError).toBe("");
      expect(result.narration).toEqual([
        "The workflow log could not be read.",
        "The control-plane log could not be read."
      ]);
    });
    it("keeps the normal failure when the best-effort control-plane read throws", async () => {
      const result = await collectWorkflowFailure(
        target,
        { status: "completed", conclusion: "failure", steps: [] },
        {
          resourcesTouched: false
        },
        {
          readLog: async () => "Error: recipe failed",
          redactDiagnostic: redactCredentials,
          sleep: async () => {},
          readControlPlaneLog: () => {
            throw new Error("artifact expired");
          }
        }
      );
      expect(result.message).toBe(
        "Deployment failed (failure).\n\nError: recipe failed\n\nThe control-plane log could not be read.\n\nView the full run: https://github.com/org/app/actions/runs/41"
      );
      expect(result.radiusError).toBe("Error: recipe failed");
      expect(result.narration).toEqual([
        "",
        "──────── failure details ────────",
        "  Error: recipe failed",
        "─────────────────────────────────",
        "The control-plane log could not be read."
      ]);
    });
    it("does not retain prior details or narration when a later collection loses both reads", async () => {
      const observed = {
        status: "completed",
        conclusion: "failure",
        steps: [{ name: "Run rad commands", conclusion: "failure" }]
      };
      const first = await collectWorkflowFailure(
        target,
        observed,
        { resourcesTouched: true },
        {
          readLog: async () => "Error: earlier recipe failed",
          redactDiagnostic: redactCredentials,
          sleep: async () => {},
          readControlPlaneLog: async () => "earlier control-plane evidence"
        }
      );
      const originalNarration = [...first.narration];
      expect(first.radiusError).toBe("Error: earlier recipe failed");
      expect(first.narration).toContain("  earlier control-plane evidence");

      const second = await collectWorkflowFailure(
        { ...target, runId: 42 },
        observed,
        { resourcesTouched: true },
        {
          readLog: async () => {
            throw new Error("fixture-private-log-detail");
          },
          redactDiagnostic: redactCredentials,
          sleep: async () => {},
          readControlPlaneLog: async () => {
            throw new Error("fixture-private-artifact-detail");
          }
        }
      );
      expect(second).toEqual({
        message:
          "Deployment failed (failure). Failed step: Run rad commands.\n\nThe workflow log could not be read.\n\nThe control-plane log could not be read.\n\nView the full run: https://github.com/org/app/actions/runs/42",
        radiusError: "",
        resourceErrors: [],
        authDriftMessage: "",
        narration: [
          "The workflow log could not be read.",
          "The control-plane log could not be read."
        ]
      });
      expect(second.narration).not.toBe(first.narration);
      expect(first.narration).toEqual(originalNarration);
    });
    it.each([null, undefined, "", "future_conclusion"])(
      "does not let diagnostics manufacture a failure from %j",
      async (conclusion) => {
        const result = await collectWorkflowFailure(
          target,
          {
            status: "completed",
            conclusion,
            steps: [{ name: "Azure Login (OIDC)", conclusion: "failure" }]
          },
          { provider: "azure", resourcesTouched: false },
          {
            readLog: () => {
              throw new Error("must not read diagnostics without outcome");
            },
            redactDiagnostic: redactCredentials,
            sleep: async () => {},
            readControlPlaneLog: () => {
              throw new Error("must not read artifacts without outcome");
            }
          }
        );
        expect(result).toEqual({
          message:
            "Workflow outcome is unconfirmed. View the full run: https://github.com/org/app/actions/runs/41",
          radiusError: "",
          resourceErrors: [],
          authDriftMessage: "",
          narration: []
        });
      }
    );
    it("still collects control-plane evidence after the run log throws", async () => {
      const result = await collectWorkflowFailure(
        target,
        {
          status: "completed",
          conclusion: "failure",
          steps: [{ name: "Run rad commands", conclusion: "failure" }]
        },
        { resourcesTouched: true },
        {
          readLog: () => Promise.reject(new Error("fixture-private")),
          redactDiagnostic: redactCredentials,
          sleep: async () => {},
          readControlPlaneLog: async () => "recipe provisioning failed"
        }
      );
      expect(result.message).toContain("Failed step: Run rad commands.");
      expect(result.message).toContain("recipe provisioning failed");
      expect(result.message).toContain("The workflow log could not be read.");
      expect(result.radiusError).toBe("");
    });
    it.each([
      {
        names: ["Run rad commands", "Persist Radius state (rad shutdown)"],
        logs: [
          "deploy\tRun rad commands\t2026-01-01 Error: { primary quota }",
          "deploy\tPersist Radius state (rad shutdown)\t2026-01-01 Error: { secondary shutdown }"
        ],
        expected: "Error: { primary quota }"
      },
      {
        names: ["Run rad commands", "Cleanup control plane cluster"],
        logs: [
          "deploy\tRun rad commands\t2026-01-01 deployment output",
          "deploy\tCleanup control plane cluster\t2026-01-01 Error: { cleanup only }"
        ],
        expected: "Error: { cleanup only }"
      },
      {
        names: ["Run rad commands"],
        logs: ["deploy\tUNKNOWN STEP\t2026-01-01 Error: { unattributed }"],
        expected: "Error: { unattributed }"
      },
      {
        names: ["Run rad commands", "Persist Radius state (rad shutdown)"],
        logs: [
          "deploy\tUNKNOWN STEP\t2026-01-01T00:00:01Z Error: { deployment quota }",
          "deploy\tUNKNOWN STEP\t2026-01-01T00:00:02Z Error: { teardown failed }",
          "deploy\tUNKNOWN STEP\t2026-01-01T00:00:03Z TraceId: fixture-trace"
        ],
        expected: "Error: { teardown failed }\nTraceId: fixture-trace"
      },
      {
        names: ["Run rad commands"],
        logs: ["Error: { unprefixed }"],
        expected: "Error: { unprefixed }"
      },
      {
        names: ["Persist Radius state (rad shutdown)"],
        logs: [
          "deploy\tPersist Radius state (rad shutdown)\t2026-01-01 Error: { persistence failed }"
        ],
        expected: "Error: { persistence failed }"
      },
      {
        names: ["Run rad commands", "Run rad commands"],
        logs: [
          "first\tRun rad commands\t2026-01-01 Error: { first job }",
          "second\tRun rad commands\t2026-01-01 Error: { second job }"
        ],
        expected: "Error: { second job }"
      },
      {
        names: ["Run rad commands"],
        logs: [
          "first\tRun rad commands\t2026-01-01 Error: { first job }",
          "second\tRun rad commands\t2026-01-01 Error: { second job }"
        ],
        expected: "Error: { second job }"
      }
    ])(
      "uses only unambiguous primary attribution for $names / $logs",
      async ({ names, logs, expected }) => {
        const result = await collectWorkflowFailure(
          target,
          {
            status: "completed",
            conclusion: "failure",
            steps: names.map((name) => ({
              name,
              status: "completed",
              conclusion: "failure"
            })),
            jobs: [
              {
                name: "deploy",
                steps: names.map((name) => ({
                  name,
                  status: "completed",
                  conclusion: "failure"
                }))
              }
            ]
          },
          { resourcesTouched: true },
          {
            readLog: async () => logs.join("\n"),
            redactDiagnostic: redactCredentials,
            sleep: async () => {},
            readControlPlaneLog: async () => null
          }
        );
        expect(result.radiusError).toBe(expected);
        expect(result.message).toBe(
          `Deployment failed (failure). Failed step: ${names.join(", ")}.\n\n${expected}\n\nView the full run: https://github.com/org/app/actions/runs/41`
        );
        expect(result.narration).toEqual([
          "",
          "──────── failure details ────────",
          ...expected.split("\n").map((line) => "  " + line),
          "─────────────────────────────────"
        ]);
      }
    );
    it("keeps the 40-line tail and narration order", async () => {
      const lines = Array.from({ length: 41 }, (_, index) => `line-${index}`);
      const result = await collectWorkflowFailure(
        target,
        { status: "completed", conclusion: "timed_out", steps: [] },
        {
          resourcesTouched: false
        },
        {
          readLog: async () => "Error: failure",
          redactDiagnostic: redactCredentials,
          sleep: async () => {},
          readControlPlaneLog: async () => lines.join("\n") + "\n\n"
        }
      );
      expect(result.authDriftMessage).toBe("");
      expect(result.message).not.toContain("line-0");
      expect(result.message).toContain(lines.slice(1).join("\n"));
      expect(result.narration).toEqual([
        "",
        "──────── failure details ────────",
        "  Error: failure",
        "─────────────────────────────────",
        "",
        "──────── control-plane log ────────",
        ...lines.slice(1).map((line) => "  " + line),
        "───────────────────────────────────"
      ]);
    });

    it.each([
      undefined,
      [],
      [{}],
      [
        {
          name: "renamed display name",
          steps: [{ name: "Run rad commands", conclusion: "failure" }]
        }
      ],
      [{ name: "deploy" }],
      [
        {
          name: "deploy",
          steps: [{ name: "Run rad commands", conclusion: "success" }]
        }
      ],
      [
        {
          name: "deploy",
          steps: [{ name: "Different command", conclusion: "failure" }]
        }
      ],
      [
        {
          name: "deploy",
          steps: [{ name: "Run rad commands", conclusion: "failure" }]
        },
        {
          name: "deploy",
          steps: [{ name: "Run rad commands", conclusion: "failure" }]
        }
      ]
    ])(
      "retains unscoped evidence when job attribution is absent or conflicting: %j",
      async (jobs) => {
        const result = await collectWorkflowFailure(
          target,
          {
            status: "completed",
            conclusion: "failure",
            steps: [{ name: "Run rad commands", conclusion: "failure" }],
            jobs
          },
          { resourcesTouched: true },
          {
            readLog: async () =>
              [
                "deploy\tRun rad commands\t2026-01-01 Error: { unattributed deploy }",
                "deploy\tCleanup\t2026-01-01 Error: { available teardown evidence }"
              ].join("\n"),
            redactDiagnostic: redactCredentials,
            sleep: async () => {},
            readControlPlaneLog: async () => null
          }
        );
        expect(result.radiusError).toBe(
          "Error: { available teardown evidence }"
        );
        expect(result.message).toContain("Failed step: Run rad commands.");
      }
    );
  });

  it("returns [] for empty input", () => {
    expect(extractErrorLines("")).toEqual([]);
    expect(extractErrorLines(undefined)).toEqual([]);
  });
});

// Shape of a real `rad deploy` failure on AWS: a Radius.Data/mySqlDatabases
// recipe whose RDS instance rejected its DBName. The cause sits four levels
// below the resource's own target, past any short copy of the run-level error.
const DB_TARGET =
  "/planes/radius/local/resourceGroups/default/providers/Radius.Data/mySqlDatabases/brokendb";
const RDS_TARGET =
  "/planes/aws/aws/accounts/123456789012/regions/us-west-2/providers/AWS.RDS/DBInstance/mysql-fixture";
const RDS_ERROR =
  "InvalidRequest: DBName must begin with a letter and contain only alphanumeric characters. (Service: Rds, Status Code: 400, Request ID: 00000000-0000-0000-0000-000000000000) (SDK Attempt Count: 1)";
const WRAPPER =
  "At least one resource deployment operation failed. Please list deployment operations for details. Please see https://aka.ms/arm-deployment-operations for usage details.";
function okDetail(target: string) {
  return { code: "OK", message: "", target };
}
function awsRadError(extraOk = 0): string {
  const error = {
    code: "DeploymentFailed",
    message: WRAPPER,
    target:
      "/planes/radius/local/resourceGroups/default/providers/Microsoft.Resources/deployments/rad-deploy-fixture",
    details: [
      {
        code: "ResourceDeploymentFailure",
        message: "Failed",
        target: DB_TARGET,
        details: [
          {
            code: "RecipeDeploymentFailed",
            message:
              "failed to deploy recipe default of type Radius.Data/mySqlDatabases",
            details: [
              {
                code: "DeploymentFailed",
                message: WRAPPER,
                target:
                  "/planes/radius/local/resourceGroups/default/providers/Microsoft.Resources/deployments/recipe-fixture",
                details: [
                  okDetail(
                    "/planes/aws/aws/accounts/123456789012/regions/us-west-2/providers/AWS.RDS/DBSubnetGroup/mysql-fixture"
                  ),
                  {
                    code: "ResourceDeploymentFailure",
                    message: "Failed",
                    target: RDS_TARGET,
                    details: [
                      {
                        code: "InvalidRequest",
                        message: RDS_ERROR.slice("InvalidRequest: ".length)
                      }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      },
      ...Array.from({ length: extraOk }, (_, index) =>
        okDetail(
          `/planes/radius/local/resourceGroups/default/providers/Radius.Compute/containers/app-${index}`
        )
      ),
      okDetail(
        "/planes/radius/local/resourceGroups/default/providers/Radius.Core/applications/todo-list-app"
      )
    ]
  };
  return (
    "Error: " +
    JSON.stringify(error, null, 2) +
    "\n\nTraceId:  00000000000000000000000000000000"
  );
}

describe("extractRadDeployResourceErrors", () => {
  it("returns the innermost failure under each failed target", () => {
    expect(extractRadDeployResourceErrors(awsRadError())).toEqual([
      { target: DB_TARGET, message: RDS_ERROR },
      {
        target:
          "/planes/radius/local/resourceGroups/default/providers/Microsoft.Resources/deployments/recipe-fixture",
        message: RDS_ERROR
      },
      { target: RDS_TARGET, message: RDS_ERROR }
    ]);
  });

  it.each([
    ["no text", undefined],
    ["empty text", ""],
    ["no JSON", "Error: recipe failed"],
    ["a closing brace before the opening one", "} Error: {"],
    ["malformed JSON", "Error: { not json }"],
    ["JSON cut off mid-way", awsRadError().slice(0, 600)],
    [
      "a top-level array of entries",
      'Error: [{ "target": "x", "code": "Failed" }]'
    ],
    ["no details", 'Error: { "code": "DeploymentFailed", "message": "x" }'],
    [
      "only succeeded targets",
      'Error: { "code": "DeploymentFailed", "details": [{ "code": "OK", "target": "/a" }] }'
    ]
  ])("returns nothing for %s", (_name, text) => {
    expect(extractRadDeployResourceErrors(text)).toEqual([]);
  });

  it("formats code-only and message-only causes and drops duplicates", () => {
    const text =
      "Error: " +
      JSON.stringify({
        code: "DeploymentFailed",
        details: [
          {
            code: "ResourceDeploymentFailure",
            target: "/a",
            details: [
              { code: "QuotaExceeded" },
              { message: "disk full" },
              { code: "QuotaExceeded" },
              { code: "OK", message: "ignored" },
              { code: "", message: "" },
              "not an entry",
              null
            ]
          },
          { code: "Conflict", message: "already exists", target: "/b" },
          { code: "Failed", message: "first wins", target: "/A" },
          { code: "Failed", message: "untargeted" },
          { code: "Failed", target: 7, message: "non-string target" }
        ]
      });
    expect(extractRadDeployResourceErrors(text)).toEqual([
      { target: "/a", message: "QuotaExceeded\ndisk full" },
      { target: "/b", message: "Conflict: already exists" }
    ]);
  });
});

describe("run-log read retries", () => {
  const target = { repo: "org/app", runId: 41 };
  const run: WorkflowRunDetail = {
    status: "completed",
    conclusion: "failure",
    steps: [{ name: "Run rad commands", conclusion: "failure" }],
    jobs: []
  };

  it("keeps the Radius error when the second attempt succeeds", async () => {
    const calls: string[] = [];
    const result = await collectWorkflowFailure(
      target,
      run,
      { resourcesTouched: true },
      {
        readLog: async () => {
          calls.push("log");
          if (calls.length === 1) throw new Error("network down");
          return awsRadError();
        },
        redactDiagnostic: redactCredentials,
        sleep: async (milliseconds) => {
          calls.push(`sleep:${milliseconds}`);
        },
        readControlPlaneLog: async () => null
      }
    );
    expect(calls).toEqual(["log", "sleep:1000", "log"]);
    expect(result.message).not.toContain("The workflow log could not be read.");
    expect(result.radiusError).toContain('"code": "DeploymentFailed"');
    expect(result.resourceErrors[0]).toEqual({
      target: DB_TARGET,
      message: RDS_ERROR
    });
  });

  it("reports only the last attempt's outcome", async () => {
    let attempts = 0;
    const result = await collectWorkflowFailure(
      target,
      run,
      { resourcesTouched: true },
      {
        readLog: async () => {
          attempts++;
          if (attempts === 1) throw new Error("network down");
          return null;
        },
        redactDiagnostic: redactCredentials,
        sleep: async () => {},
        readControlPlaneLog: async () => null
      }
    );
    expect(attempts).toBe(3);
    expect(result.message).not.toContain("The workflow log could not be read.");
    expect(result.radiusError).toBe("");
  });

  it("does not retry an interrupted observation", async () => {
    let attempts = 0;
    const result = await collectWorkflowFailure(
      target,
      run,
      { resourcesTouched: true },
      {
        readLog: async () => {
          attempts++;
          throw new WorkflowReadInterruptedError("cancelled");
        },
        redactDiagnostic: redactCredentials,
        sleep: () => {
          throw new Error("unexpected retry wait");
        },
        readControlPlaneLog: async () => null
      }
    );
    expect(attempts).toBe(1);
    expect(result.message).toContain("The workflow log could not be read.");
  });

  it("stops retrying when the wait is interrupted", async () => {
    let attempts = 0;
    const result = await collectWorkflowFailure(
      target,
      run,
      { resourcesTouched: true },
      {
        readLog: async () => {
          attempts++;
          throw new Error("network down");
        },
        redactDiagnostic: redactCredentials,
        sleep: () =>
          Promise.reject(new WorkflowReadInterruptedError("elapsed")),
        readControlPlaneLog: async () => null
      }
    );
    expect(attempts).toBe(1);
    expect(result.message).toContain("The workflow log could not be read.");
  });

  it("fails explicitly without a sleep before any read", async () => {
    const reads = {
      readLog: async () => {
        throw new Error("Unexpected log read");
      },
      redactDiagnostic: redactCredentials,
      sleep: async () => {},
      readControlPlaneLog: async () => {
        throw new Error("Unexpected artifact read");
      }
    };
    Reflect.deleteProperty(reads, "sleep");
    await expect(
      collectWorkflowFailure(target, run, { resourcesTouched: true }, reads)
    ).rejects.toThrow("Workflow diagnostics require a sleep for log retries.");
  });
});

describe("collected per-resource errors", () => {
  const target = { repo: "org/app", runId: 41 };
  const reads = (log: string) => ({
    readLog: async () => log,
    redactDiagnostic: redactCredentials,
    sleep: async () => {},
    readControlPlaneLog: async () => null
  });

  it("parses the full error even when the published copy is shortened", async () => {
    const log = awsRadError(40);
    expect(log.length).toBeGreaterThan(4000);
    const result = await collectWorkflowFailure(
      target,
      {
        status: "completed",
        conclusion: "failure",
        steps: [{ name: "Run rad commands", conclusion: "failure" }]
      },
      { resourcesTouched: true },
      reads(log)
    );
    expect(result.radiusError).toBe(log.slice(0, 4000));
    expect(result.resourceErrors.map((error) => error.target)).toEqual([
      DB_TARGET,
      "/planes/radius/local/resourceGroups/default/providers/Microsoft.Resources/deployments/recipe-fixture",
      RDS_TARGET
    ]);
  });

  it("sanitizes credentials that only appear once JSON escapes are decoded", async () => {
    const credential = "opaque-escaped-fixture";
    const escaped = [...credential]
      .map((char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"))
      .join("");
    const log =
      'Error: { "code": "DeploymentFailed", "details": [{ "code": "Failed", "target": "/a", "message": "token ' +
      escaped +
      '" }] }';
    expect(log).not.toContain(credential);
    const result = await collectWorkflowFailure(
      target,
      {
        status: "completed",
        conclusion: "failure",
        steps: [{ name: "Run rad commands", conclusion: "failure" }],
        jobs: []
      },
      { resourcesTouched: true },
      {
        ...reads(log),
        redactDiagnostic: (value) => redactCredentials(value, [credential])
      }
    );
    expect(result.resourceErrors).toEqual([
      { target: "/a", message: "Failed: token [REDACTED]" }
    ]);
  });

  it("does not report resource errors for a failed teardown", async () => {
    const result = await collectWorkflowFailure(
      target,
      {
        status: "completed",
        conclusion: "failure",
        steps: [
          {
            name: "Run rad commands",
            status: "completed",
            conclusion: "success"
          },
          { name: "Teardown", status: "completed", conclusion: "failure" }
        ],
        jobs: [
          {
            name: "deploy",
            steps: [
              {
                name: "Run rad commands",
                status: "completed",
                conclusion: "success"
              },
              { name: "Teardown", status: "completed", conclusion: "failure" }
            ]
          }
        ]
      },
      { resourcesTouched: true },
      reads(
        awsRadError()
          .split("\n")
          .map((line) => "deploy\tTeardown\t2026-01-01T00:00:00Z " + line)
          .join("\n")
      )
    );
    expect(result.radiusError).toContain("DeploymentFailed");
    expect(result.resourceErrors).toEqual([]);
  });
});
