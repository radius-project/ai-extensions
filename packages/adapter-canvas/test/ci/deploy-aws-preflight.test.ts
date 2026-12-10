import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// run-rad-commands-aws.yml checks the AWS target with the shared preflight
// actions before Radius starts or restores state, so a bad target, input, or
// permission fails before the deploy changes anything. The scripts behind each
// check have their own *_test.sh suites; these tests hold the deploy workflow
// to running them first, with no fallback to the runner's cluster.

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

async function deployJob(): Promise<{
  env: Record<string, string>;
  steps: Step[];
}> {
  const workflow = parse(
    await readFile(path.join(extension, "run-rad-commands-aws.yml"), "utf8")
  ) as { jobs: { deploy: { env: Record<string, string>; steps: Step[] } } };
  return workflow.jobs.deploy;
}

const action = (name: string) =>
  `radius-project/ai-extensions/.github/extension/actions/${name}@{{RADIUS_REF}}`;

// The checks, in order, each read-only and bounded.
const PREFLIGHT: readonly [string, string | null][] = [
  ["Check AWS deployment inputs", action("validate-aws-inputs")],
  ["Configure AWS Credentials (OIDC)", null],
  ["Check the deploy role's AWS account", action("aws-account-check")],
  ["Verify AWS subnets", action("aws-subnet-check")],
  ["Verify EKS Access", action("eks-preflight")],
  ["Verify GHCR package push permission", action("verify-ghcr-push")]
];

describe("run-rad-commands-aws.yml preflight", () => {
  it("runs every check, bounded, before the control plane starts", async () => {
    const { steps } = await deployJob();
    const names = steps.map((step) => step.name);
    const setup = names.indexOf("Set up control plane");
    expect(setup).toBeGreaterThan(0);
    let previous = names.indexOf("Validate declared application identity");
    for (const [name, uses] of PREFLIGHT) {
      const at = names.indexOf(name);
      expect(at, name).toBeGreaterThan(previous);
      expect(at, name).toBeLessThan(setup);
      previous = at;
      const step = steps[at];
      expect(step.if, name).toBeUndefined();
      expect(step["timeout-minutes"], name).toBeGreaterThan(0);
      if (uses) expect(step.uses, name).toBe(uses);
    }
    // A cluster the subnet check can't read fails the deploy rather than
    // letting an unchecked subnet set through.
    expect(
      steps[names.indexOf("Verify AWS subnets")].with?.["require-cluster"]
    ).toBe("true");
    // Restore Radius state is the first step that reads or writes saved state.
    expect(names.indexOf("Restore Radius state")).toBeGreaterThan(setup);
  });

  // refresh-target-credentials-aws_test.sh runs the refresh step without a
  // kubeconfig and checks that it fails.
  it("always targets the environment's EKS cluster", async () => {
    const { env, steps } = await deployJob();
    expect(env.RADIUS_TARGET_KUBECONFIG).toBe(
      "${{ github.workspace }}/.radius-target-kubeconfig"
    );
    for (const step of steps)
      expect(step.if ?? "", step.name).not.toMatch(
        /AWS_ROLE_ARN|AWS_EKS_CLUSTER_NAME/
      );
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

  // Runs the real step under GitHub's `bash -e` with fake curl and kubectl.
  // FAIL names the one operation that fails.
  async function projectTokens(fail: string) {
    const { steps } = await deployJob();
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

  it.skipIf(process.platform === "win32")(
    "mounts the OIDC token in every AWS consumer and waits for the rollouts",
    async () => {
      const run = await projectTokens("");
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
    const run = await projectTokens(fail);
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

  it("publishes and tears down only after the control plane started", async () => {
    const { steps } = await deployJob();
    const byName = new Map(steps.map((step) => [step.name, step]));
    expect(byName.get("Set up control plane")?.id).toBe("setup-control-plane");
    expect(byName.get("Publish deployed graph and status")?.if).toBe(
      "${{ !cancelled() && steps.setup-control-plane.outcome == 'success' }}"
    );
    // A setup that failed part way may have left the k3d cluster behind.
    expect(byName.get("Teardown")?.if).toBe(
      "${{ always() && steps.identity.outcome == 'success' && (steps.setup-control-plane.outcome == 'success' || steps.setup-control-plane.outcome == 'failure') }}"
    );
  });
});
