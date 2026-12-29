import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { AWS_WAITS } from "../e2e-cloud/support/aws-timeout-budget.js";

// The AWS deploy and delete workflows check the AWS target with the shared
// preflight actions before Radius starts or restores state, so a bad target,
// input, or permission fails before anything changes. The scripts behind each
// check have their own *_test.sh suites; these tests hold the workflows to
// running them first, with no fallback to the runner's cluster.

const extension = fileURLToPath(
  new URL("../../../../.github/extension/", import.meta.url)
);

interface Step {
  name: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
  "timeout-minutes"?: number;
}

// Resolves a composite action's step env the way GitHub does for one caller:
// each `${{ inputs.NAME }}` takes the caller's `with:` value or the input's
// default, and each `${{ vars.NAME }}` takes the given variable.
async function actionEnv(
  action: string,
  caller: Step,
  vars: Record<string, string>
): Promise<Record<string, string>> {
  const definition = parse(
    await readFile(
      path.join(extension, "actions", action, "action.yml"),
      "utf8"
    )
  ) as {
    inputs: Record<string, { default?: string }>;
    runs: { steps: { env?: Record<string, string> }[] };
  };
  const fill = (value: string) =>
    value.replace(
      /\$\{\{ vars\.([A-Z_]+) \}\}/g,
      (_, name: string) => vars[name] ?? ""
    );
  return Object.fromEntries(
    Object.entries(definition.runs.steps[0].env ?? {}).map(([name, value]) => {
      const input = /^\$\{\{ inputs\.([a-z-]+) \}\}$/.exec(value)?.[1];
      return [
        name,
        fill(
          input ?
            (caller.with?.[input] ?? definition.inputs[input]?.default ?? "")
          : value
        )
      ];
    })
  );
}

interface Job {
  env: Record<string, string>;
  steps: Step[];
  "timeout-minutes"?: number;
}

const DEPLOY = "run-rad-commands-aws.yml";
const APP_DELETE = "delete-aws.yml";
const ENV_DELETE = "delete-environment-aws.yml";

// Each AWS workflow has one job.
async function workflowJob(file: string): Promise<Job> {
  const workflow = parse(
    await readFile(path.join(extension, file), "utf8")
  ) as { jobs: Record<string, Job> };
  const jobs = Object.values(workflow.jobs);
  if (jobs.length !== 1) throw new Error(`${file} must have one job`);
  return jobs[0];
}

const deployJob = () => workflowJob(DEPLOY);

const action = (name: string) =>
  `radius-project/ai-extensions/.github/extension/actions/${name}@{{RADIUS_REF}}`;

// The checks, in order, each read-only and bounded.
const DEPLOY_PREFLIGHT: readonly [string, string | null][] = [
  ["Check AWS deployment inputs", action("validate-aws-inputs")],
  ["Configure AWS Credentials (OIDC)", null],
  ["Check the deploy role's AWS account", action("aws-account-check")],
  ["Verify AWS subnets", action("aws-subnet-check")],
  ["Verify EKS Access", action("eks-preflight")],
  ["Verify GHCR package push permission", action("verify-ghcr-push")]
];

// A delete passes no subnets to recipes, so it has no subnet check.
const DELETE_PREFLIGHT: readonly [string, string | null][] = [
  ["Check AWS delete inputs", action("validate-aws-inputs")],
  ["Configure AWS Credentials (OIDC)", null],
  ["Check the deploy role's AWS account", action("aws-account-check")],
  ["Verify EKS Access", action("eks-preflight")],
  ["Verify GHCR package push permission", action("verify-ghcr-push")]
];

// Holds the checks to running in order after `after`, unconditionally and
// bounded, before the control plane starts and state is restored.
function expectPreflight(
  steps: Step[],
  after: string,
  checks: readonly [string, string | null][]
): void {
  const names = steps.map((step) => step.name);
  const setup = names.indexOf("Set up control plane");
  expect(setup).toBeGreaterThan(0);
  let previous = names.indexOf(after);
  expect(previous, after).toBeGreaterThanOrEqual(0);
  for (const [name, uses] of checks) {
    const at = names.indexOf(name);
    expect(at, name).toBeGreaterThan(previous);
    expect(at, name).toBeLessThan(setup);
    previous = at;
    const step = steps[at];
    expect(step.if, name).toBeUndefined();
    expect(step["timeout-minutes"], name).toBeGreaterThan(0);
    if (uses) expect(step.uses, name).toBe(uses);
  }
  // Restore Radius state is the first step that reads or writes saved state.
  expect(names.indexOf("Restore Radius state")).toBeGreaterThan(setup);
}

const step = (steps: Step[], name: string): Step => {
  const found = steps.filter((candidate) => candidate.name === name);
  if (found.length !== 1) throw new Error(`expected one ${name} step`);
  return found[0];
};

// Runs the real step under GitHub's `bash -e` with fake curl and kubectl.
// FAIL names the one operation that fails.
async function projectTokens(file: string, fail: string) {
  const { steps } = await workflowJob(file);
  const script = steps.find(
    (step) => step.name === "Project cloud OIDC tokens into Radius pods"
  )?.run;
  if (!script) throw new Error("Missing the OIDC projection step");
  const root = await mkdtemp(path.join(tmpdir(), "radius-oidc-projection-"));
  try {
    const calls = path.join(root, "calls.jsonl");
    const shim = `#!${process.execPath}
const fs = require("node:fs");
const tool = require("node:path").basename(process.argv[1]);
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TEST_CALLS, JSON.stringify([tool, ...args]) + "\\n");
const fail = process.env.FAIL;
if (tool === "curl") {
if (fail === "curl") process.exit(22);
console.log(fail === "no-token" ? "{}" : JSON.stringify({ value: "oidc-token-1" }));
} else if (args[0] === "create") {
console.log("kind: Secret");
} else if (args[0] === "apply") {
if (!fs.readFileSync(0, "utf8").trim()) process.exit(1);
} else if (args[0] === "patch" || (args[0] === "rollout" && args[1] === "status")) {
if (fail === args[0]) process.exit(1);
} else process.exit(97);
`;
    await Promise.all(
      ["curl", "kubectl"].map((tool) =>
        writeFile(path.join(root, tool), shim, { mode: 0o700 })
      )
    );
    const result = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-e", "-c", script],
      {
        env: {
          PATH: `${root}${path.delimiter}${process.env.PATH ?? ""}`,
          TEST_CALLS: calls,
          FAIL: fail,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
          ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example/?x=1"
        },
        encoding: "utf8",
        timeout: 10_000
      }
    );
    const log = await readFile(calls, "utf8").catch(() => "");
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      calls: log
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[])
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("run-rad-commands-aws.yml preflight", () => {
  it("runs every check, bounded, before the control plane starts", async () => {
    const { steps } = await deployJob();
    expectPreflight(
      steps,
      "Validate declared application identity",
      DEPLOY_PREFLIGHT
    );
    // A cluster the subnet check can't read fails the deploy rather than
    // letting an unchecked subnet set through.
    expect(step(steps, "Verify AWS subnets").with?.["require-cluster"]).toBe(
      "true"
    );
    expect(
      (await actionEnv("eks-preflight", step(steps, "Verify EKS Access"), {}))
        .EKS_PREFLIGHT_OPERATION
    ).toBe("deploy");
  });

  // The workflow input reaches the script only through the action's env
  // mapping, so this runs the real script with the env each caller produces.
  it.skipIf(process.platform === "win32")(
    "fails a deploy, but not verify, when the subnet check can't read the cluster",
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), "radius-subnet-binding-"));
      try {
        await writeFile(
          path.join(root, "aws"),
          `#!/bin/bash
if [[ " $* " == *" eks describe-cluster "* ]]; then
  echo "aws: [ERROR]: An error occurred (AccessDeniedException) when calling the DescribeCluster operation" >&2
  exit 254
fi
exit 97
`,
          { mode: 0o700 }
        );
        const vars = {
          AWS_REGION: "us-west-2",
          AWS_EKS_CLUSTER_NAME: "radius-cluster",
          RADIUS_SUBNET_IDS: "subnet-0a1,subnet-0a2"
        };
        const verify = parse(
          await readFile(path.join(extension, "verify-aws.yml"), "utf8")
        ) as { jobs: { verify: { steps: Step[] } } };
        const callers = {
          deploy: (await deployJob()).steps,
          verify: verify.jobs.verify.steps
        };
        const status: Record<string, number | null> = {};
        for (const [name, steps] of Object.entries(callers)) {
          const caller = steps.find(
            (step) => step.name === "Verify AWS subnets"
          );
          if (!caller) throw new Error(`${name} has no subnet check`);
          status[name] = spawnSync(
            "bash",
            [
              path.join(
                extension,
                "actions/aws-subnet-check/aws-subnet-check.sh"
              )
            ],
            {
              env: {
                PATH: `${root}${path.delimiter}${process.env.PATH ?? ""}`,
                ...(await actionEnv("aws-subnet-check", caller, vars))
              },
              encoding: "utf8",
              timeout: 10_000
            }
          ).status;
        }
        expect(status).toEqual({ deploy: 1, verify: 0 });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  );

  it("publishes and tears down only after the control plane started", async () => {
    const { steps } = await deployJob();
    expect(step(steps, "Set up control plane").id).toBe("setup-control-plane");
    expect(step(steps, "Publish deployed graph and status").if).toBe(
      "${{ !cancelled() && steps.setup-control-plane.outcome == 'success' }}"
    );
    // A setup that failed part way may have left the k3d cluster behind.
    expect(step(steps, "Teardown").if).toBe(
      "${{ always() && steps.identity.outcome == 'success' && (steps.setup-control-plane.outcome == 'success' || steps.setup-control-plane.outcome == 'failure') }}"
    );
  });
});

describe.each([DEPLOY, APP_DELETE, ENV_DELETE])(
  "%s target and token projection",
  (file) => {
    // refresh-target-credentials-aws_test.sh runs the refresh step without a
    // kubeconfig and checks that it fails.
    it("always targets the environment's EKS cluster", async () => {
      const { env, steps } = await workflowJob(file);
      expect(env.RADIUS_TARGET_KUBECONFIG).toBe(
        "${{ github.workspace }}/.radius-target-kubeconfig"
      );
      // The guarded-provider check refuses, rather than skips, when the role
      // is gone.
      for (const candidate of steps)
        if (candidate.name !== "Refuse changed guarded provider")
          expect(candidate.if ?? "", candidate.name).not.toMatch(
            /AWS_ROLE_ARN|AWS_EKS_CLUSTER_NAME/
          );
      expect(steps.map((candidate) => candidate.name)).not.toContain(
        "Get target cluster kubeconfig"
      );
    });

    it.skipIf(process.platform === "win32")(
      "mounts the OIDC token in every AWS consumer and waits for the rollouts",
      async () => {
        const run = await projectTokens(file, "");
        expect(run.status, run.output).toBe(0);
        const patches = run.calls.filter(([, verb]) => verb === "patch");
        expect(patches.map((call) => call[3])).toEqual([
          "applications-rp",
          "dynamic-rp",
          "ucp"
        ]);
        for (const patch of patches) {
          const body = patch.find((arg) => arg.startsWith("-p="));
          expect(JSON.parse(body?.slice(3) ?? "null")).toEqual([
            {
              op: "add",
              path: "/spec/template/spec/volumes/-",
              value: {
                name: "aws-oidc-token",
                secret: { secretName: "aws-oidc-token" }
              }
            },
            {
              op: "add",
              path: "/spec/template/spec/containers/0/volumeMounts/-",
              value: {
                name: "aws-oidc-token",
                mountPath: "/var/run/secrets/eks.amazonaws.com/serviceaccount",
                readOnly: true
              }
            }
          ]);
        }
        expect(
          run.calls
            .filter(([, verb, sub]) => verb === "rollout" && sub === "status")
            .map((call) => call[3])
        ).toEqual([
          "deployment/applications-rp",
          "deployment/dynamic-rp",
          "deployment/bicep-de",
          "deployment/ucp"
        ]);
        expect(run.output).not.toContain("oidc-token-1");
      }
    );

    it.skipIf(process.platform === "win32").each([
      ["the token request fails", "curl"],
      ["GitHub returns no token", "no-token"],
      ["a patch fails", "patch"],
      ["a rollout fails", "rollout"]
    ])("stops when %s", async (_, fail) => {
      const run = await projectTokens(file, fail);
      expect(run.status, run.output).not.toBe(0);
      if (fail === "curl" || fail === "no-token")
        expect(run.calls.some(([tool]) => tool === "kubectl")).toBe(false);
      if (fail === "no-token")
        expect(run.output).toContain(
          "::error::GitHub returned no OIDC token for the sts.amazonaws.com audience."
        );
      if (fail === "patch")
        expect(run.calls.some(([, verb]) => verb === "rollout")).toBe(false);
    });
  }
);

describe.each([APP_DELETE, ENV_DELETE])("%s preflight", (file) => {
  it("runs every check, bounded, before the control plane starts", async () => {
    const { steps } = await workflowJob(file);
    expectPreflight(
      steps,
      file === APP_DELETE ?
        "Validate declared application identity"
      : "Checkout",
      DELETE_PREFLIGHT
    );
    // Delete removes what a deploy created, so the role must be allowed to.
    const eks = step(steps, "Verify EKS Access");
    expect(eks.with).toEqual({
      region: "${{ vars.AWS_REGION }}",
      "cluster-name": "${{ vars.AWS_EKS_CLUSTER_NAME }}",
      operation: "delete"
    });
    expect(
      (await actionEnv("eks-preflight", eks, {})).EKS_PREFLIGHT_OPERATION
    ).toBe("delete");
  });

  // Runs the real validation script with the env the delete's `with:`
  // produces, so a missing setting fails before AWS is called.
  it.skipIf(process.platform === "win32").each([
    ["a complete environment", {}, 0],
    [
      "no subnets or boundary",
      { RADIUS_SUBNET_IDS: "", AWS_APP_BOUNDARY_ARN: "" },
      0
    ],
    ["no cluster", { AWS_EKS_CLUSTER_NAME: "" }, 1],
    ["no deploy role", { AWS_ROLE_ARN: "" }, 1],
    ["no Region", { AWS_REGION: "" }, 1],
    ["no account", { AWS_ACCOUNT_ID: "" }, 1]
  ] as const)("checks inputs with %s", async (_, override, expected) => {
    const { steps } = await workflowJob(file);
    const vars: Record<string, string> = {
      AWS_ROLE_ARN: "arn:aws:iam::111122223333:role/radius-deploy",
      AWS_ACCOUNT_ID: "111122223333",
      AWS_REGION: "us-west-2",
      AWS_EKS_CLUSTER_NAME: "radius-cluster",
      RADIUS_SUBNET_IDS: "subnet-0a1",
      AWS_APP_BOUNDARY_ARN: "arn:aws:iam::111122223333:policy/other",
      ...override
    };
    const result = spawnSync(
      "bash",
      [
        path.join(
          extension,
          "actions/validate-aws-inputs/validate-aws-inputs.sh"
        )
      ],
      {
        env: {
          PATH: process.env.PATH ?? "",
          ...(await actionEnv(
            "validate-aws-inputs",
            step(steps, "Check AWS delete inputs"),
            vars
          ))
        },
        encoding: "utf8",
        timeout: 10_000
      }
    );
    expect(result.status, result.stdout + result.stderr).toBe(expected);
    if (expected) expect(result.stdout).toContain("[AWS_INPUT_MISSING]");
  });

  it("refreshes the AWS tokens while the delete runs", async () => {
    const { steps } = await workflowJob(file);
    expect(step(steps, "Delete Radius resource").with).toMatchObject({
      "aws-role-arn": "${{ vars.AWS_ROLE_ARN }}",
      "aws-eks-cluster-name": "${{ vars.AWS_EKS_CLUSTER_NAME }}",
      "aws-region": "${{ vars.AWS_REGION }}"
    });
  });

  it("tears down only after the control plane started", async () => {
    const { steps } = await workflowJob(file);
    expect(step(steps, "Set up control plane").id).toBe("setup-control-plane");
    const started =
      "(steps.setup-control-plane.outcome == 'success' || steps.setup-control-plane.outcome == 'failure')";
    expect(step(steps, "Teardown").if).toBe(
      file === APP_DELETE ?
        `\${{ always() && (inputs.resource_type != 'application' || steps.identity.outcome == 'success') && ${started} }}`
      : `\${{ always() && ${started} }}`
    );
  });
});

describe("delete-aws.yml", () => {
  it("refuses a changed provider and checks the identity before AWS", async () => {
    const { steps } = await workflowJob(APP_DELETE);
    expect(steps.map((candidate) => candidate.name).slice(0, 4)).toEqual([
      "Checkout",
      "Refuse changed guarded provider",
      "Validate declared application identity",
      "Check AWS delete inputs"
    ]);
    expect(step(steps, "Validate declared application identity").id).toBe(
      "identity"
    );
  });

  it("gives the blocked S3 delete more time without cutting the teardown budget", async () => {
    const job = await workflowJob(APP_DELETE);
    const jobTimeout = job["timeout-minutes"] ?? 0;
    const deleteTimeout =
      step(job.steps, "Delete Radius resource")["timeout-minutes"] ?? 0;
    const gatewayTimeout =
      step(job.steps, "Clean up unused routes Gateway infrastructure")[
        "timeout-minutes"
      ] ?? Infinity;
    // The failed delete ran for 45m12s after about four minutes of setup.
    // Keep at least a minute for the result after that observed setup time.
    expect(deleteTimeout).toBeGreaterThan(46);
    expect((deleteTimeout + 5) * 60_000).toBeLessThanOrEqual(
      AWS_WAITS.blockedAppDelete.ms
    );
    expect(AWS_WAITS.blockedAppDelete.ms).toBeLessThanOrEqual(54 * 60_000);
    expect(gatewayTimeout).toBeLessThanOrEqual(10);
    expect(jobTimeout).toBeLessThan(80);
    expect(jobTimeout - deleteTimeout - gatewayTimeout).toBeGreaterThanOrEqual(
      20
    );
  });
});

// A repository-level AZURE_CLIENT_ID shows through to an AWS environment's
// jobs. The AWS checks stop the run and tell the user how to fix it.
const MOVE_AZURE_CLIENT_ID =
  "::error::AZURE_CLIENT_ID is set for this AWS environment, usually as a repository variable. Move AZURE_CLIENT_ID off the repository and onto each Azure GitHub environment, where Radius Canvas sets it, then retry.";
const MISSING_AWS_ROLE_ARN =
  "::error::AWS_ROLE_ARN is not set on this GitHub environment, so it does not match the approved AWS provider.";

describe.skipIf(process.platform === "win32").each([
  ["run-rad-commands.yml", "detect"],
  ["delete-environment.yml", "detect"],
  [ENV_DELETE, "delete"]
])("%s AWS provider check", (file, job) => {
  async function check(vars: {
    AZURE_CLIENT_ID: string;
    AWS_ROLE_ARN: string;
  }) {
    const workflow = parse(
      await readFile(path.join(extension, file), "utf8")
    ) as { jobs: Record<string, Job> };
    const step = workflow.jobs[job].steps[0];
    const script = step.run;
    if (!script) throw new Error(`${file} has no provider check`);
    // The messages are literal env values, so GitHub fills them as is.
    const messages = Object.fromEntries(
      Object.entries(step.env ?? {}).filter(
        ([, value]) => !value.includes("${{")
      )
    );
    const root = await mkdtemp(path.join(tmpdir(), "radius-provider-check-"));
    try {
      await writeFile(path.join(root, "output"), "");
      return spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", script], {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          EXPECTED_PROVIDER: "aws",
          GITHUB_OUTPUT: "output",
          ...messages,
          ...vars
        },
        encoding: "utf8",
        timeout: 10_000
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it("tells the user to move a repository AZURE_CLIENT_ID onto the Azure environments", async () => {
    const result = await check({
      AZURE_CLIENT_ID: "repo-level-client-id",
      AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/radius-deploy"
    });
    expect(result.status).toBe(1);
    expect(result.stdout.trim()).toBe(MOVE_AZURE_CLIENT_ID);
  });

  it("names the missing AWS_ROLE_ARN", async () => {
    const result = await check({ AZURE_CLIENT_ID: "", AWS_ROLE_ARN: "" });
    expect(result.status).toBe(1);
    expect(result.stdout.trim()).toBe(MISSING_AWS_ROLE_ARN);
  });

  it("keeps the messages out of the script GitHub prints in the log", async () => {
    // Canvas quotes error-like log lines, so a message printed with the
    // script would read as a second error.
    const workflow = parse(
      await readFile(path.join(extension, file), "utf8")
    ) as { jobs: Record<string, Job> };
    const script = workflow.jobs[job].steps[0].run ?? "";
    for (const message of [MOVE_AZURE_CLIENT_ID, MISSING_AWS_ROLE_ARN])
      expect(script).not.toContain(message.replace(/^::error::/, ""));
  });
});
