import { spawnSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDeploymentTemplates } from "@radius-project/adapter-shared";
import { DEPLOY_AWS_FILE, DEPLOY_AZURE_FILE } from "@radius-project/core";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { bashStepPath } from "../support/bash.js";

// One model carries a custom recipe pack per cloud, and each deploy attaches
// only its own cloud's pack. These tests generate the deploy workflows the way
// Canvas does, then run the real apply-custom-recipe-packs body with the inputs
// each workflow gives it, so a workflow that passes the wrong provider, or AWS
// values that differ from the aws-eks provider pack's, fails here.

const extension = fileURLToPath(
  new URL("../../../../.github/extension/", import.meta.url)
);
const actionDir = path.join(extension, "actions", "apply-custom-recipe-packs");

interface Step {
  name: string;
  id?: string;
  uses?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
}

interface Action {
  inputs: Record<string, { default?: string }>;
  runs: { steps: { env: Record<string, string>; run: string }[] };
}

const VARS: Record<string, string> = {
  AWS_EKS_CLUSTER_NAME: "dev-cluster",
  RADIUS_SUBNET_IDS: "subnet-0a1,subnet-0b2"
};

async function generatedWorkflows(): Promise<Record<string, string>> {
  const generate = createDeploymentTemplates({
    async readRepositoryFile(_repo, file) {
      return {
        content: await readFile(
          path.join(extension, path.basename(file)),
          "utf8"
        )
      };
    },
    now: () => 0
  });
  return generate("dev", ".radius/app.bicep", { includeAws: true });
}

function steps(workflow: string): Step[] {
  const jobs = Object.values(
    (parse(workflow) as { jobs: Record<string, { steps: Step[] }> }).jobs
  );
  expect(jobs).toHaveLength(1);
  return jobs[0].steps;
}

function step(all: Step[], name: string): Step {
  const found = all.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no step named "${name}"`);
  return found;
}

// Resolves a GitHub expression the way the runner would for these inputs, and
// refuses any other expression so a new one is not silently read as empty.
function resolve(value: string): string {
  return value.replace(/\$\{\{ ([^}]+) \}\}/g, (_, expression: string) => {
    const name = expression.trim();
    if (name === "inputs.environment") return "dev";
    if (name === "env.APP_FILE") return ".radius/app.bicep";
    const variable = /^vars\.([A-Z_]+)$/.exec(name)?.[1];
    if (variable && variable in VARS) return VARS[variable];
    throw new Error(`unexpected expression ${value}`);
  });
}

// The action step's env as GitHub builds it for this caller.
function actionEnv(action: Action, caller: Step): Record<string, string> {
  return Object.fromEntries(
    Object.entries(action.runs.steps[0].env).map(([name, value]) => {
      const input = /^\$\{\{ inputs\.([a-z-]+) \}\}$/.exec(value)?.[1];
      if (!input) throw new Error(`unexpected action env ${name}`);
      return [
        name,
        resolve(caller.with?.[input] ?? action.inputs[input]?.default ?? "")
      ];
    })
  );
}

// An AWS pack declares the networked Recipes' parameters, as the aws-eks pack
// does. An Azure pack declares none.
const AWS_PACK_PARAMETERS = {
  eksClusterName: { type: "string" },
  subnetIds: { type: "string" }
};

const compiledPack = (parameters: object) =>
  JSON.stringify({
    parameters,
    resources: {
      custom: {
        import: "radius",
        type: "Radius.Core/recipePacks@2025-08-01-preview",
        properties: { name: "custom-recipes", properties: { recipes: {} } }
      }
    }
  });

const PACK_ID =
  "/planes/radius/local/resourcegroups/default/providers/Radius.Core/recipePacks";

let workDir = "";

afterEach(async () => {
  if (workDir) await rm(workDir, { recursive: true, force: true });
  workDir = "";
});

// Runs the action for one generated workflow, in a repository whose model has
// custom types and both clouds' packs, and returns the rad calls.
async function applyCustomPacks(
  file: string,
  packs: readonly string[],
  parameters: object
) {
  const workflows = await generatedWorkflows();
  const caller = step(steps(workflows[file]), "Apply custom recipe packs");
  expect(caller.uses).toMatch(
    /^radius-project\/ai-extensions\/\.github\/extension\/actions\/apply-custom-recipe-packs@/u
  );
  const action = parse(
    await readFile(path.join(actionDir, "action.yml"), "utf8")
  ) as Action;

  workDir = await mkdtemp(path.join(tmpdir(), "custom-recipe-pack-"));
  const bin = path.join(workDir, "bin");
  const calls = path.join(workDir, "rad-calls.log");
  await mkdir(path.join(workDir, ".radius"), { recursive: true });
  await mkdir(bin);
  for (const name of ["app.bicep", "custom-types.yaml", ...packs]) {
    await writeFile(path.join(workDir, ".radius", name), "");
  }
  await writeFile(
    path.join(workDir, "compiled.json"),
    compiledPack(parameters)
  );
  await writeFile(
    path.join(bin, "bicep"),
    `#!/bin/bash\nset -eu\ncp "${path.join(workDir, "compiled.json")}" "$4"\n`
  );
  await writeFile(
    path.join(bin, "rad"),
    `#!/bin/bash
set -eu
printf '%s\\n' "$*" >>"${calls}"
case "$1 $2" in
  "recipe-pack show") printf '{"id":"${PACK_ID}/%s"}\\n' "$3" ;;
  "env show") printf '{"properties":{"recipePacks":["${PACK_ID}/default"]}}\\n' ;;
esac
`
  );
  await chmod(path.join(bin, "bicep"), 0o755);
  await chmod(path.join(bin, "rad"), 0o755);

  const result = spawnSync("bash", ["-e", "-c", action.runs.steps[0].run], {
    cwd: workDir,
    encoding: "utf8",
    env: {
      ...process.env,
      ...actionEnv(action, caller),
      PATH: bashStepPath(
        `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
        workDir
      ),
      BICEP_BIN: path.join(bin, "bicep"),
      GITHUB_ACTION_PATH: actionDir
    }
  });
  let log = "";
  try {
    log = await readFile(calls, "utf8");
  } catch {
    // No rad call was made.
  }
  return {
    workflows,
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    calls: log.trim().split("\n").filter(Boolean)
  };
}

const BOTH_PACKS = ["custom-recipe-pack.bicep", "custom-recipe-pack-aws.bicep"];

describe.skipIf(process.platform === "win32")(
  "custom recipe packs in the generated deploy workflows",
  () => {
    it("deploys only the AWS pack on AWS, with the aws-eks pack's cluster and subnets", async () => {
      const run = await applyCustomPacks(
        DEPLOY_AWS_FILE,
        BOTH_PACKS,
        AWS_PACK_PARAMETERS
      );

      expect(run.status, run.output).toBe(0);
      expect(run.calls.filter((call) => call.startsWith("deploy "))).toEqual([
        "deploy .radius/custom-recipe-pack-aws.bicep --environment dev --parameters eksClusterName=dev-cluster --parameters subnetIds=subnet-0a1,subnet-0b2"
      ]);
      expect(run.calls).toContain(
        `env update dev --recipe-packs ${PACK_ID}/default,${PACK_ID}/custom-recipes`
      );

      // The custom pack reads the same variables as the provider pack.
      const all = steps(run.workflows[DEPLOY_AWS_FILE]);
      const provider = step(
        all,
        "Create Radius environment and deploy provider recipe pack"
      ).env;
      const custom = step(all, "Apply custom recipe packs").with;
      expect(custom?.["eks-cluster-name"]).toBe(provider?.AWS_EKS_CLUSTER_NAME);
      expect(custom?.["subnet-ids"]).toBe(provider?.RADIUS_SUBNET_IDS);
    });

    it("deploys only the Azure pack on Azure, with no parameters", async () => {
      const run = await applyCustomPacks(DEPLOY_AZURE_FILE, BOTH_PACKS, {});

      expect(run.status, run.output).toBe(0);
      expect(run.calls.filter((call) => call.startsWith("deploy "))).toEqual([
        "deploy .radius/custom-recipe-pack.bicep --environment dev"
      ]);
    });

    it("refuses an AWS deploy of a model that has only an Azure pack, before any change", async () => {
      const run = await applyCustomPacks(
        DEPLOY_AWS_FILE,
        ["custom-recipe-pack.bicep"],
        {}
      );

      expect(run.status).not.toBe(0);
      expect(run.output).toContain(
        ".radius/custom-recipe-pack.bicep has Recipes for Azure only, and this AWS environment needs .radius/custom-recipe-pack-aws.bicep."
      );
      expect(run.calls).toEqual([]);
    });
  }
);
