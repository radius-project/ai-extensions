import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  assertTrustedGeneratedWorkflow,
  classifyVerifyFailure,
  generateVerifyWorkflow,
  getPlatform,
  RADIUS_REF
} from "@radius-project/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  configureVerifyGhcrProbe,
  configureVerifyOperationMarker
} from "../../src/infra.js";

// verify-aws.yml runs the shared AWS preflight actions. Canvas classifies a
// failed verify run from the failed step's name and the words in the job log,
// and only some categories let the user create the environment anyway. These
// tests run the real action scripts against fake aws, curl, and kubectl
// commands, build the log GitHub would record, and check the category each
// failure gets.

const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const extension = path.join(repository, ".github/extension");

interface WorkflowStep {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string>;
  "timeout-minutes"?: number;
}

async function verifySteps(): Promise<{
  timeout: unknown;
  steps: WorkflowStep[];
}> {
  const workflow = parse(
    await readFile(path.join(extension, "verify-aws.yml"), "utf8")
  ) as {
    jobs: { verify: { "timeout-minutes"?: unknown; steps: WorkflowStep[] } };
  };
  return {
    timeout: workflow.jobs.verify["timeout-minutes"],
    steps: workflow.jobs.verify.steps
  };
}

const ACTIONS = ["validate-aws-inputs", "aws-subnet-check", "eks-preflight"];

// One fake for aws, curl, and kubectl, steered by environment variables.
const shim = `#!${process.execPath}
const path = require("node:path");
const tool = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const env = process.env;
const awsError = (text, code = 254) => {
  process.stderr.write("aws: [ERROR]: An error occurred " + text + "\\n");
  process.exit(code);
};
const ca = Buffer.from("-----BEGIN CERTIFICATE-----\\nMIIB\\n").toString("base64");
if (tool === "aws") {
  const command = args.slice(args.indexOf("json") + 1);
  const call = command.slice(0, 2).join(" ");
  if (call === "eks describe-cluster") {
    // DESCRIBE_FAILS lists the describe-cluster calls, counted from 1, that
    // fail as AccessDenied, to model a brief failure.
    if (env.DESCRIBE_FAILS) {
      const fs = require("node:fs");
      const counter = path.join(env.STATE_DIR, "describe-calls");
      const count = (fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0) + 1;
      fs.writeFileSync(counter, String(count));
      if (env.DESCRIBE_FAILS.split(",").includes(String(count)))
        awsError("(AccessDeniedException) when calling the DescribeCluster operation: User: arn:aws:sts::111122223333:assumed-role/deploy/run is not authorized to perform: eks:DescribeCluster on resource: arn:aws:eks:us-east-2:111122223333:cluster/radius-cluster");
    }
    if (env.DESCRIBE === "not-found")
      awsError("(ResourceNotFoundException) when calling the DescribeCluster operation: No cluster found for name: radius-cluster.");
    if (env.DESCRIBE === "denied")
      awsError("(AccessDeniedException) when calling the DescribeCluster operation: User: arn:aws:sts::111122223333:assumed-role/deploy/run is not authorized to perform: eks:DescribeCluster on resource: arn:aws:eks:us-east-2:111122223333:cluster/radius-cluster");
    if (command.includes("--query")) {
      console.log(JSON.stringify("vpc-1"));
    } else {
      console.log(JSON.stringify({ cluster: {
        name: "radius-cluster",
        status: env.DESCRIBE === "creating" ? "CREATING" : "ACTIVE",
        endpoint: "https://ABC.gr7.us-east-2.eks.amazonaws.com",
        certificateAuthority: { data: ca },
        accessConfig: { authenticationMode: env.DESCRIBE === "config-map" ? "CONFIG_MAP" : "API" },
        resourcesVpcConfig: { vpcId: "vpc-1", endpointPublicAccess: true,
          endpointPrivateAccess: false, publicAccessCidrs: ["198.51.100.0/24"] }
      } }));
    }
  } else if (call === "ec2 describe-subnets") {
    if (env.SUBNETS === "denied")
      awsError("(UnauthorizedOperation) when calling the DescribeSubnets operation: You are not authorized to perform this operation.");
    const zones = env.SUBNETS === "shared" ? ["us-east-2a", "us-east-2a", "us-east-2b"] : ["us-east-2a", "us-east-2b"];
    const ids = command.slice(3);
    console.log(JSON.stringify({ Subnets: ids.map((SubnetId, index) => ({
      SubnetId, VpcId: "vpc-1", AvailabilityZone: zones[index] })) }));
  } else if (call === "ec2 describe-availability-zones") {
    const names = command.slice(command.indexOf("--zone-names") + 1);
    console.log(JSON.stringify({ AvailabilityZones: names.map((ZoneName) => ({
      ZoneName, ZoneType: "availability-zone" })) }));
  } else if (call === "eks get-token") {
    console.log(JSON.stringify({ status: { token: "k8s-aws-v1.test-token" } }));
  } else {
    process.stderr.write("unexpected aws " + args.join(" ") + "\\n");
    process.exit(97);
  }
} else if (tool === "curl") {
  const url = args[args.length - 1];
  if (url === "https://checkip.amazonaws.com") {
    console.log("192.0.2.44");
  } else if (env.ENDPOINT === "blocked") {
    process.stderr.write("curl: (28) Connection timed out after 5002 milliseconds\\n");
    process.stdout.write("000");
    process.exit(28);
  } else {
    process.stdout.write("401");
  }
} else if (tool === "kubectl") {
  const command = args.slice(3);
  if (command[0] === "version") {
    if (env.KUBECTL === "unauthorized") {
      process.stderr.write("error: You must be logged in to the server (the server has asked for the client to provide credentials)\\n");
      process.exit(1);
    }
    if (env.KUBECTL === "unreachable") {
      process.stderr.write("Unable to connect to the server: dial tcp 192.0.2.10:443: i/o timeout\\n");
      process.exit(1);
    }
    if (env.KUBECTL === "version-forbidden") {
      process.stderr.write('Error from server (Forbidden): forbidden: User "arn:aws:sts::111122223333:assumed-role/deploy/run" cannot get path "/version"\\n');
      process.exit(1);
    }
    console.log("{}");
  } else if (command[0] === "auth") {
    // kubectl runs API discovery before the review, so its error line follows
    // discovery noise, as kubectl 1.32 prints it.
    if (env.KUBECTL === "can-i-unauthorized") {
      process.stderr.write('E1210 09:11:33.358607 94733 memcache.go:265] "Unhandled Error" err="couldn\\'t get current server API group list: the server has asked for the client to provide credentials"\\n');
      process.stderr.write("error: You must be logged in to the server (Unauthorized)\\n");
      process.exit(1);
    }
    if (env.KUBECTL === "can-i-forbidden") {
      process.stderr.write('E1210 09:11:08.330569 94553 memcache.go:265] "Unhandled Error" err="couldn\\'t get current server API group list: unknown"\\n');
      process.stderr.write('Error from server (Forbidden): forbidden: User "arn:aws:sts::111122223333:assumed-role/deploy/run" cannot create resource "selfsubjectaccessreviews" in API group "authorization.k8s.io" at the cluster scope\\n');
      process.exit(1);
    }
    const denied = env.KUBECTL === "rbac" && command[3] === "namespaces";
    console.log(denied ? "no" : "yes");
    process.exit(denied ? 1 : 0);
  } else {
    process.exit(97);
  }
} else {
  process.exit(97);
}
`;

// GitHub records an annotation command in the log as "##[level]message".
function asJobLog(output: string): string {
  return output
    .split("\n")
    .map((line) => {
      const match = /^::(error|warning|notice)(?: [^:]*)?::(.*)$/.exec(line);
      if (!match) return line;
      const message = match[2]
        .replaceAll("%0A", "\n")
        .replaceAll("%0D", "\r")
        .replaceAll("%25", "%");
      return `##[${match[1]}]${message}`;
    })
    .join("\n");
}

let bin = "";

beforeAll(async () => {
  bin = await mkdtemp(path.join(tmpdir(), "radius-verify-aws-"));
  await Promise.all(
    ["aws", "curl", "kubectl"].map((tool) =>
      writeFile(path.join(bin, tool), shim, { mode: 0o700 })
    )
  );
});

afterAll(async () => {
  if (bin) await rm(bin, { recursive: true, force: true });
});

interface Run {
  failedStep?: string;
  log: string;
  ran: string[];
}

const ACTION_STEP = new RegExp(`/actions/(${ACTIONS.join("|")})@`);
const OUTPUT_CONDITION =
  /^\$\{\{ steps\.([a-z-]+)\.outputs\.([a-z-]+) == '([^']*)' \}\}$/;

// Runs the preflight steps in verify-aws.yml order, skipping a step whose
// `if:` compares an earlier step's output, and stopping at the first failure
// the way a job does.
async function runPreflight(scenario: Record<string, string>): Promise<Run> {
  const { steps } = await verifySteps();
  const state = await mkdtemp(path.join(tmpdir(), "radius-verify-state-"));
  const base = {
    PATH: `${bin}${path.delimiter}${process.env.PATH || ""}`,
    STATE_DIR: state,
    AWS_ROLE_ARN: "arn:aws:iam::111122223333:role/radius-deploy",
    AWS_ACCOUNT_ID: "111122223333",
    AWS_REGION: "us-east-2",
    AWS_EKS_CLUSTER_NAME: "radius-cluster",
    RADIUS_SUBNET_IDS: "subnet-0a1,subnet-0b1",
    REQUIRE_SUBNET_IDS: "true",
    AWS_APP_BOUNDARY_ARN:
      "arn:aws:iam::111122223333:policy/radius/apps/42/dev/radius-app-boundary-42-dev",
    REQUIRE_APP_BOUNDARY_ARN: "true",
    GITHUB_REPOSITORY_ID: "42",
    ...scenario
  };
  const outputs = new Map<string, Map<string, string>>();
  const ran: string[] = [];
  let log = "";
  try {
    for (const [index, step] of steps.entries()) {
      const action = ACTION_STEP.exec(step.uses ?? "")?.[1];
      if (!action || !step.name) continue;
      if (step.if !== undefined) {
        const condition = OUTPUT_CONDITION.exec(step.if);
        if (!condition) throw new Error(`Unsupported if: ${step.if}`);
        const [, id, output, expected] = condition;
        if (outputs.get(id)?.get(output) !== expected) continue;
      }
      const outputFile = path.join(state, `output-${index}`);
      await writeFile(outputFile, "");
      const result = spawnSync(
        "bash",
        [path.join(extension, "actions", action, `${action}.sh`)],
        {
          cwd: repository,
          env: {
            ...base,
            REQUIRE_CLUSTER: step.with?.["require-cluster"] ?? "false",
            GITHUB_OUTPUT: outputFile
          },
          encoding: "utf8",
          timeout: 10_000
        }
      );
      expect(result.error).toBeUndefined();
      ran.push(step.name);
      log += asJobLog(`${result.stdout}${result.stderr}`);
      if (step.id) {
        const values = new Map<string, string>();
        for (const line of (await readFile(outputFile, "utf8")).split("\n")) {
          const separator = line.indexOf("=");
          if (separator > 0)
            values.set(line.slice(0, separator), line.slice(separator + 1));
        }
        outputs.set(step.id, values);
      }
      if (result.status !== 0) return { failedStep: step.name, log, ran };
    }
    return { log, ran };
  } finally {
    await rm(state, { recursive: true, force: true });
  }
}

function classify(run: Pick<Run, "failedStep" | "log">) {
  return classifyVerifyFailure({
    failedSteps: run.failedStep ? [{ name: run.failedStep }] : [],
    log: run.log,
    oidcHelp: "",
    noSubscriptionsHelp: ""
  });
}

describe.skipIf(process.platform === "win32")(
  "verify-aws.yml preflight",
  () => {
    it("runs the preflight in order with time limits and keeps the classified step names", async () => {
      const { timeout, steps } = await verifySteps();
      expect(timeout).toBe(10);
      expect(steps.map((step) => step.name)).toEqual([
        "Check AWS environment variables",
        "Configure AWS Credentials",
        "Verify AWS Credentials",
        "Check the deploy role's AWS account",
        "Verify AWS subnets",
        "Verify EKS Access",
        "Recheck AWS subnets",
        "Verify GHCR package push permission",
        "Summary"
      ]);
      for (const action of ACTIONS) {
        const step = steps.find((candidate) =>
          candidate.uses?.includes(`/actions/${action}@`)
        );
        expect(step?.uses).toBe(
          `radius-project/ai-extensions/.github/extension/actions/${action}@{{RADIUS_REF}}`
        );
        expect(step?.["timeout-minutes"]).toBeGreaterThan(0);
        for (const value of Object.values(step?.with ?? {}))
          expect(value).toMatch(/^(?:\$\{\{ vars\.[A-Z_]+ \}\}|true)$/);
      }
    });

    it("still renders into a trusted workflow with the GHCR probe swapped in", async () => {
      const platform = getPlatform("aws");
      if (!platform) throw new Error("Missing the aws platform");
      const template = await readFile(
        path.join(extension, "verify-aws.yml"),
        "utf8"
      );
      const workflow = configureVerifyGhcrProbe(
        configureVerifyOperationMarker(
          generateVerifyWorkflow("dev", platform, template),
          "dev",
          "operation-1"
        )
      );
      expect(() =>
        assertTrustedGeneratedWorkflow(
          parse,
          workflow,
          "verify",
          "verify-aws.yml"
        )
      ).not.toThrow();
      const steps = (
        parse(workflow) as { jobs: { verify: { steps: WorkflowStep[] } } }
      ).jobs.verify.steps;
      expect(steps.slice(-2).map((step) => step.name)).toEqual([
        "Verify GHCR package push permission",
        "Summary"
      ]);
      expect(steps.at(-2)?.run).toContain("/blobs/uploads/");
      for (const action of ACTIONS)
        expect(steps.map((step) => step.uses)).toContain(
          `radius-project/ai-extensions/.github/extension/actions/${action}@${RADIUS_REF}`
        );
    });

    it("rechecks the subnets after Verify EKS Access when a brief cluster read failure skipped them", async () => {
      const run = await runPreflight({ DESCRIBE_FAILS: "1" });
      expect(run.failedStep).toBeUndefined();
      expect(run.ran).toEqual([
        "Check AWS environment variables",
        "Verify AWS subnets",
        "Verify EKS Access",
        "Recheck AWS subnets"
      ]);
      expect(run.log).toContain("##[notice]Subnets were not checked");
      expect(run.log).toMatch(/Subnets subnet-0a1 subnet-0b1 are in vpc-1/);
    });

    it.each([
      [
        "two subnets in one zone",
        { DESCRIBE_FAILS: "1", SUBNETS: "shared" },
        "[AWS_SUBNET_SHARED_ZONE]"
      ],
      [
        "a cluster it still can't read",
        { DESCRIBE_FAILS: "1,3" },
        "[AWS_API_ERROR] eks:DescribeCluster for 'radius-cluster' failed"
      ]
    ])(
      "fails the recheck closed, never as a skippable cause, for %s",
      async (_label, scenario, code) => {
        const run = await runPreflight(scenario);
        expect(run.failedStep).toBe("Recheck AWS subnets");
        expect(run.log).toContain(code);
        expect(classify(run)).toEqual({ category: "generic" });
      }
    );

    it("passes without printing words Canvas reads as a failure cause", async () => {
      const run = await runPreflight({});
      expect(run.failedStep).toBeUndefined();
      expect(run.ran).not.toContain("Recheck AWS subnets");
      expect(
        classify({ failedStep: "Verify EKS Access", log: run.log })
      ).toEqual({ category: "generic" });
      expect(
        classify({ failedStep: "Verify AWS Credentials", log: run.log })
      ).toEqual({ category: "generic" });
    });

    it.each([
      [
        "an invalid variable",
        { AWS_EKS_CLUSTER_NAME: "-radius" },
        "Check AWS environment variables",
        "generic"
      ],
      [
        "two subnets in one zone",
        { SUBNETS: "shared" },
        "Verify AWS subnets",
        "generic"
      ],
      [
        "subnets the role can't read",
        { SUBNETS: "denied" },
        "Verify AWS subnets",
        "generic"
      ],
      [
        "a missing cluster",
        { DESCRIBE: "not-found" },
        "Verify EKS Access",
        "generic"
      ],
      [
        "a cluster that isn't active",
        { DESCRIBE: "creating" },
        "Verify EKS Access",
        "generic"
      ],
      [
        "a CONFIG_MAP cluster",
        { DESCRIBE: "config-map" },
        "Verify EKS Access",
        "generic"
      ],
      [
        "a cluster the role can't describe",
        { DESCRIBE: "denied" },
        "Verify EKS Access",
        "permissions"
      ],
      [
        "a blocked endpoint",
        { ENDPOINT: "blocked" },
        "Verify EKS Access",
        "cluster-unreachable"
      ],
      [
        "a rejected token",
        { KUBECTL: "unauthorized" },
        "Verify EKS Access",
        "permissions"
      ],
      [
        "a lost connection",
        { KUBECTL: "unreachable" },
        "Verify EKS Access",
        "cluster-unreachable"
      ],
      [
        "missing Kubernetes permissions",
        { KUBECTL: "rbac" },
        "Verify EKS Access",
        "permissions"
      ],
      [
        "a refused version request",
        { KUBECTL: "version-forbidden" },
        "Verify EKS Access",
        "permissions"
      ],
      [
        "a rejected token on a permission check",
        { KUBECTL: "can-i-unauthorized" },
        "Verify EKS Access",
        "permissions"
      ],
      [
        "a refused permission check",
        { KUBECTL: "can-i-forbidden" },
        "Verify EKS Access",
        "permissions"
      ]
    ])("classifies %s", async (_name, scenario, failedStep, category) => {
      const run = await runPreflight(scenario);
      expect(run.failedStep).toBe(failedStep);
      expect(classify(run).category).toBe(category);
    });

    it("names the action a role can't call", async () => {
      const run = await runPreflight({ DESCRIBE: "denied" });
      expect(classify(run).missingPermissions).toEqual(["eks:DescribeCluster"]);
    });
  }
);
