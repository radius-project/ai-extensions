// The deploy workflows read the RADIUS_PARAM_* secrets that deploy creates for
// an app's @secure() parameters. GitHub can't look a secret up by a computed
// name, so one step reads the whole secrets context with toJSON(secrets). That
// context also holds the cloud and GitHub credentials, so the step must stay
// small: no action, no rad or bicep, and nothing else in the extension
// workflows may read the whole context. The step and the action that consumes
// its file are also run here for real.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { commandActionBeforeParameterSecrets } from "../../../adapter-shared/test/fixtures/workflows-before-parameter-secrets.js";

const EXTENSION = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../.github/extension"
);
const ACTION_DIRECTORY = path.join(EXTENSION, "actions", "run-rad-commands");
const PROVIDER_WORKFLOWS = [
  "run-rad-commands-aws.yml",
  "run-rad-commands-azure.yml",
  "run-rad-commands-gcp.yml",
  "run-rad-commands-plugin.yml"
];
const COLLECT_STEP = "Collect application parameter secrets";
// A plugin cloud's key has a secret for each field its plugin names, so its
// workflows can't name them either.
const PLUGIN_WORKFLOWS = [
  "delete-environment-plugin.yml",
  "delete-plugin.yml",
  "run-rad-commands-plugin.yml",
  "verify-plugin.yml"
];
const COLLECT_KEY_STEP = "Collect the cloud's key and kubeconfig";
const WHOLE_SECRETS_CONTEXT =
  /toJSON\s*\(\s*secrets\s*\)|\$\{\{\s*secrets\s*\}\}/gi;

interface Step {
  readonly name?: string;
  readonly id?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly env?: Record<string, string>;
  readonly with?: Record<string, string>;
  readonly "continue-on-error"?: boolean;
}

function yamlFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory())
      return entry.name === "node_modules" ? [] : yamlFiles(full);
    return /\.ya?ml$/.test(entry.name) ? [full] : [];
  });
}

function jobSteps(file: string): Step[] {
  const parsed = parse(readFileSync(path.join(EXTENSION, file), "utf8")) as {
    jobs: Record<string, { steps?: Step[] }>;
  };
  return Object.values(parsed.jobs).flatMap((job) => job.steps ?? []);
}

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "radius-param-secrets-"));
  directories.push(directory);
  return directory;
}

function runBash(
  script: string,
  env: Record<string, string>,
  cwd: string
): { status: number | null; stdout: string; stderr: string } {
  const file = path.join(cwd, "step.sh");
  writeFileSync(file, script);
  const result = spawnSync(
    "bash",
    ["--noprofile", "--norc", "-eo", "pipefail", file],
    { cwd, env: { PATH: process.env.PATH ?? "", HOME: cwd, ...env } }
  );
  return {
    status: result.status,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString()
  };
}

describe("reading the whole secrets context", () => {
  it("happens only in each provider workflow's collect steps", () => {
    const readers = yamlFiles(EXTENSION).flatMap((file) => {
      const source = readFileSync(file, "utf8");
      return (source.match(WHOLE_SECRETS_CONTEXT) ?? []).map(() =>
        path.relative(EXTENSION, file)
      );
    });
    expect(readers.sort()).toEqual(
      [...PROVIDER_WORKFLOWS, ...PLUGIN_WORKFLOWS].sort()
    );

    for (const workflow of PROVIDER_WORKFLOWS) {
      const steps = jobSteps(workflow);
      const holders = steps.filter(
        (step) =>
          step.name !== COLLECT_KEY_STEP &&
          JSON.stringify(step).match(WHOLE_SECRETS_CONTEXT)
      );
      expect(holders.map((step) => step.name)).toEqual([COLLECT_STEP]);
      const collect = holders[0];
      expect(collect.uses).toBeUndefined();
      // A secrets context too large to start the step must not block deploys
      // that don't use parameter secrets.
      expect(collect["continue-on-error"]).toBe(true);
      expect(collect.env).toEqual({
        RADIUS_SECRETS: "${{ toJSON(secrets) }}",
        UNREADABLE: "Could not read the RADIUS_PARAM_* secrets."
      });
      expect(collect.run).not.toMatch(/\b(rad|bicep|node|npx|curl|gh)\b/);
      // GitHub prints the script in the log, where Canvas quotes error-like
      // lines, so the message lives in env.
      expect(collect.run).not.toContain("Could not read");
      // The file it writes is consumed, and deleted, by the very next step.
      const next = steps[steps.indexOf(collect) + 1];
      expect(next.name).toBe("Run rad commands");
      expect(next.with?.["param-secrets-file"]).toBe(
        "${{ steps.param-secrets.outputs.file }}"
      );
    }
  });

  it.each(PLUGIN_WORKFLOWS)(
    "hands only a plugin cloud's key and kubeconfig to the next step of %s",
    (workflow) => {
      const steps = jobSteps(workflow);
      const collect = steps.find((step) => step.name === COLLECT_KEY_STEP);
      if (!collect?.run) throw new Error(`${workflow} doesn't collect the key`);
      expect(collect.uses).toBeUndefined();
      expect(collect.env).toEqual({
        RADIUS_SECRETS: "${{ toJSON(secrets) }}"
      });
      const next = steps[steps.indexOf(collect) + 1];
      expect(next.uses).toContain("/actions/plugin-cloud@");
      expect(next.with).toMatchObject({
        mode: "check",
        "secrets-file": "${{ steps.cloud-secrets.outputs.file }}"
      });
      // A self-hosted runner outlives the job.
      expect(steps.at(-1)).toMatchObject({
        if: "${{ always() }}",
        with: { mode: "forget" }
      });

      const directory = temporaryDirectory();
      const output = path.join(directory, "output");
      const result = runBash(
        collect.run,
        {
          RUNNER_TEMP: directory,
          GITHUB_OUTPUT: output,
          RADIUS_SECRETS: JSON.stringify({
            github_token: "ghs_token",
            RADIUS_PARAM_PASSWORD: "app-password",
            RADIUS_CLOUD_FIELD_KEY: "line 1\nline 2",
            radius_cloud_kubeconfig: "a kubeconfig",
            RADIUS_CLOUD_OTHER: "not one of them"
          })
        },
        directory
      );
      expect(result.status).toBe(0);
      expect(result.stdout + result.stderr).toBe("");
      const file = readFileSync(output, "utf8").trim().replace("file=", "");
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
        RADIUS_CLOUD_FIELD_KEY: "line 1\nline 2",
        RADIUS_CLOUD_KUBECONFIG: "a kubeconfig"
      });
    }
  );

  it("detects any other reader", () => {
    expect("env:\n  X: ${{ toJson( secrets ) }}").toMatch(
      WHOLE_SECRETS_CONTEXT
    );
    expect("env:\n  X: ${{ secrets }}").toMatch(WHOLE_SECRETS_CONTEXT);
    expect("X: ${{ secrets.RADIUS_DEPLOY_PARAMS }}").not.toMatch(
      WHOLE_SECRETS_CONTEXT
    );
  });
});

describe("the collect step", () => {
  it.each(PROVIDER_WORKFLOWS)(
    "keeps only RADIUS_PARAM_* secrets in %s",
    (workflow) => {
      const collect = jobSteps(workflow).find(
        (step) => step.name === COLLECT_STEP
      );
      const runnerTemp = temporaryDirectory();
      const output = path.join(runnerTemp, "output");
      writeFileSync(output, "");
      const result = runBash(
        collect?.run ?? "",
        {
          RADIUS_SECRETS: JSON.stringify({
            github_token: "ghs_token",
            AWS_ROLE_ARN: "arn:aws:iam::1:role/x",
            RADIUS_DEPLOY_PARAMS: '{"a":"b"}',
            RADIUS_PARAM_MONGODBPASSWORD: 'p@ss "word"',
            radius_param_apikey: "key",
            RADIUS_PARAMS: "not-a-parameter"
          }),
          RUNNER_TEMP: runnerTemp,
          GITHUB_OUTPUT: output
        },
        runnerTemp
      );

      expect(result.status).toBe(0);
      const file = path.join(runnerTemp, "radius-param-secrets.json");
      expect(readFileSync(output, "utf8")).toBe(`file=${file}\n`);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
        RADIUS_PARAM_MONGODBPASSWORD: 'p@ss "word"',
        RADIUS_PARAM_APIKEY: "key"
      });
      if (process.platform !== "win32")
        expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  );
});

// Runs an action's "Run rad commands" step with stub rad and bicep tools.
// Returns the arguments rad received.
function runCommandStep(
  actionDirectory: string,
  inputs: Readonly<Record<string, string>>,
  parameters: Record<string, unknown>
) {
  const action = parse(
    readFileSync(path.join(actionDirectory, "action.yml"), "utf8")
  ) as { runs: { steps: Step[] } };
  const step = action.runs.steps.find((s) => s.name === "Run rad commands");
  const root = temporaryDirectory();
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  mkdirSync(path.join(root, "models"));
  writeFileSync(path.join(root, "models", "app.bicep"), "// model");
  writeFileSync(
    path.join(bin, "rad"),
    '#!/bin/bash\nprintf "%s\\n" "$@" >>"$RAD_ARGS"\necho "rad $*"\n'
  );
  writeFileSync(
    path.join(bin, "bicep"),
    '#!/bin/bash\nprintf \'%s\' "$TEMPLATE" >"$4"\n'
  );
  chmodSync(path.join(bin, "rad"), 0o755);
  chmodSync(path.join(bin, "bicep"), 0o755);
  const all: Record<string, string> = {
    environment: "dev",
    "app-file": "models/app.bicep",
    "registry-username": "octocat",
    "registry-password": "ghs_token",
    ...inputs
  };
  const env = Object.fromEntries(
    Object.entries(step?.env ?? {}).map(([name, value]) => {
      const input = /inputs\.([\w-]+)/.exec(value)?.[1];
      // A value without an expression is a literal GitHub passes as is.
      return [
        name,
        input ? (all[input] ?? "")
        : value.includes("${{") ? ""
        : value
      ];
    })
  );
  const output = path.join(root, "radius-output");
  const result = runBash(
    (step?.run ?? "").replaceAll("/tmp/radius-output", output),
    {
      ...env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      GITHUB_ACTION_PATH: actionDirectory,
      BICEP_BIN: path.join(bin, "bicep"),
      RAD_ARGS: path.join(root, "rad-args"),
      TEMPLATE: JSON.stringify({ parameters })
    },
    root
  );
  return {
    result,
    args:
      existsSync(path.join(root, "rad-args")) ?
        readFileSync(path.join(root, "rad-args"), "utf8").split("\n")
      : [],
    artifact: readFileSync(
      path.join(output, "rad-commands-result.json"),
      "utf8"
    )
  };
}

describe("run-rad-commands with parameter secrets", () => {
  function deploy(
    radCommands: string,
    collected = true,
    parameters: Record<string, unknown> = {
      mongoDbPassword: { type: "securestring" },
      postgresPassword: { type: "securestring" }
    }
  ) {
    const secretsFile = path.join(
      temporaryDirectory(),
      "radius-param-secrets.json"
    );
    writeFileSync(
      secretsFile,
      JSON.stringify({
        RADIUS_PARAM_MONGODBPASSWORD: "s3cret-mongo",
        RADIUS_PARAM_POSTGRESPASSWORD: "unused-new",
        RADIUS_PARAM_OTHERAPP: "other-app"
      })
    );
    return {
      secretsFile,
      ...runCommandStep(
        ACTION_DIRECTORY,
        {
          "rad-commands": radCommands,
          "deploy-params": '{"postgresPassword":"legacy-pw"}',
          "param-secrets-file": collected ? secretsFile : ""
        },
        parameters
      )
    };
  }

  it.each([
    ["the default deploy", ""],
    ["a requested deploy command", '["deploy models/app.bicep -e dev"]']
  ])(
    "passes each declared parameter once, keeps stored values, and deletes the file in %s",
    (_label, radCommands) => {
      const { result, secretsFile, args, artifact } = deploy(radCommands);

      expect(result.status, result.stderr).toBe(0);
      expect(args).toContain("mongoDbPassword=s3cret-mongo");
      expect(args).toContain("postgresPassword=legacy-pw");
      expect(args.join("\n")).not.toContain("unused-new");
      expect(args.join("\n")).not.toContain("other-app");
      expect(existsSync(secretsFile)).toBe(false);
      expect(artifact).not.toContain("s3cret-mongo");
      expect(artifact).not.toContain("legacy-pw");
      expect(result.stdout).toContain("::add-mask::s3cret-mongo");
    }
  );

  it("uses the parameter secrets beside the {} RADIUS_DEPLOY_PARAMS marker", () => {
    const secretsFile = path.join(temporaryDirectory(), "secrets.json");
    writeFileSync(secretsFile, '{"RADIUS_PARAM_PASSWORD":"stored-pw"}');
    const { result, args } = runCommandStep(
      ACTION_DIRECTORY,
      { "deploy-params": "{}", "param-secrets-file": secretsFile },
      { password: { type: "securestring" } }
    );

    expect(result.status, result.stderr).toBe(0);
    expect(args).toContain("password=stored-pw");
  });

  it("still deploys when the secrets weren't collected but none is needed", () => {
    const { result, args } = deploy("", false, {
      postgresPassword: { type: "securestring" }
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      "::warning::The RADIUS_PARAM_* secrets were not collected."
    );
    expect(args).toContain("postgresPassword=legacy-pw");
  });

  it("stops before rad when the secrets weren't collected and one is needed", () => {
    const { result, args } = deploy("", false);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "the secure parameters mongoDbPassword would deploy without their stored values"
    );
    expect(args).toEqual([]);
  });
});

// The run-rad-commands action as it shipped before parameter secrets, which
// branches that declined the workflow update still run. Deploy writes
// RADIUS_DEPLOY_PARAMS for those branches; RADIUS_PARAM_* alone would leave the
// parameter without a value.
describe("run-rad-commands from before parameter secrets", () => {
  function historicalAction(): string {
    const actions = path.join(temporaryDirectory(), "actions");
    cpSync(
      fileURLToPath(commandActionBeforeParameterSecrets),
      path.join(actions, "run-rad-commands"),
      { recursive: true }
    );
    cpSync(
      path.join(EXTENSION, "actions", "deploy-progress"),
      path.join(actions, "deploy-progress"),
      { recursive: true }
    );
    return path.join(actions, "run-rad-commands");
  }

  it("gets the password from RADIUS_DEPLOY_PARAMS", () => {
    const { result, args } = runCommandStep(
      historicalAction(),
      { "deploy-params": '{"password":"legacy-pw"}' },
      { password: { type: "securestring" } }
    );

    expect(result.status, result.stderr).toBe(0);
    expect(args).toContain("password=legacy-pw");
  });

  it.each(["", "{}"])(
    "passes no password when RADIUS_DEPLOY_PARAMS is %j and the value is in RADIUS_PARAM_*",
    (deployParams) => {
      const secretsFile = path.join(temporaryDirectory(), "secrets.json");
      writeFileSync(secretsFile, '{"RADIUS_PARAM_PASSWORD":"new-pw"}');
      const { result, args } = runCommandStep(
        historicalAction(),
        { "deploy-params": deployParams, "param-secrets-file": secretsFile },
        { password: { type: "securestring" } }
      );

      expect(result.status, result.stderr).toBe(0);
      expect(args.some((arg) => arg.startsWith("password="))).toBe(false);
    }
  );
});
