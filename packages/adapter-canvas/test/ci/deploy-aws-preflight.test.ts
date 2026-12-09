import { readFile } from "node:fs/promises";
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

  it("stops when the OIDC token projection or a rollout fails", async () => {
    const { steps } = await deployJob();
    const project = steps.find(
      (step) => step.name === "Project cloud OIDC tokens into Radius pods"
    );
    expect(project?.run).toBeDefined();
    expect(project?.run).not.toMatch(/\|\|\s*true|2>\/dev\/null/);
    expect(project?.run).toContain("curl -fsS");
    expect(project?.run).toContain("jq -er");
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
