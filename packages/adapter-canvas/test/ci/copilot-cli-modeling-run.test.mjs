import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  PROVIDERS,
  RUN_TIME_LIMIT_MS,
  STAGE_SKILLS,
  cliVersionOf,
  collectEvidence,
  copilotArgs,
  datasetPrompt,
  ifMissing,
  isInside,
  modelingEnvironment,
  outcomeFailure,
  parseRunOptions,
  runCommand,
  runModeling,
  summaryMarkdown,
  writeSummary
} from "../../../../scripts/copilot-cli-modeling/run-modeling.mjs";
import { parseCaseYaml } from "../../../../scripts/copilot-cli-modeling/sample.mjs";
import { hashAppBicep } from "../../src/app-bicep-hash.js";

const REPOSITORY_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../.."
);

const HARNESS_DIR = path.join(
  REPOSITORY_ROOT,
  "scripts",
  "copilot-cli-modeling"
);

const CASES_DIR = path.join(HARNESS_DIR, "cases");

/** A value that the tests seed as a secret. It is not shaped like a token. */
const SECRET = "seeded-secret-value";

/** The `app.origin.json` that Complete writes when it publishes `model`. */
const origin = (model, stage = "complete", provider = "azure") =>
  JSON.stringify({ appBicepHash: hashAppBicep(model), stage, provider });

/** The three stage skills, as the session records the plugin's skills. */
const PLUGIN_SKILLS = STAGE_SKILLS.map((skill) => `radius:${skill}`);

const PROMPT = datasetPrompt("azure");

const temporaryDirectories = [];

async function temporaryDirectory() {
  // A real path, because the run reads evidence only through real paths.
  const directory = await realpath(
    await mkdtemp(path.join(tmpdir(), "copilot-cli-modeling-"))
  );
  temporaryDirectories.push(directory);

  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

describe("run options", () => {
  const argv = [
    "--case",
    "/t/case.yaml",
    "--work-dir",
    "/t/work",
    "--output-dir",
    "/t/out",
    "--provider",
    "azure"
  ];

  const env = { COPILOT_GITHUB_TOKEN: "ghs_x" };

  it("uses the CLI's default model and effort", () => {
    expect(parseRunOptions(argv, env)).toMatchObject({
      model: undefined,
      reasoningEffort: undefined,
      provider: "azure",
      token: "ghs_x"
    });
    expect(
      parseRunOptions([...argv, "--model", " ", "--reasoning-effort", " "], env)
    ).toMatchObject({ model: undefined, reasoningEffort: undefined });
  });

  it("reads the requested model and reasoning effort", () => {
    expect(
      parseRunOptions(
        [...argv, "--model", " gpt-6.1-sol ", "--reasoning-effort", " medium "],
        env
      )
    ).toMatchObject({ model: "gpt-6.1-sol", reasoningEffort: "medium" });
  });

  it.each([
    ["no token", argv, {}, /COPILOT_GITHUB_TOKEN/],
    [
      "nested directories",
      ["--case", "c", "--work-dir", "/t", "--output-dir", "/t/out"],
      env,
      /separate/
    ],
    ["a missing case", argv.slice(2), env, /--case/],
    ["a missing provider", argv.slice(0, -2), env, /--provider/],
    [
      "an unknown provider",
      [...argv.slice(0, -1), "gcp"],
      env,
      /--provider must be one of azure, aws/
    ],
    ["an unknown option", [...argv, "--prompt", "x"], env, /--prompt/]
  ])("rejects %s", (_name, args, runEnv, message) => {
    expect(() => parseRunOptions(args, runEnv)).toThrow(message);
  });

  it("keeps secrets and the runner's configuration away from the CLI", () => {
    const cliEnv = modelingEnvironment(
      {
        PATH: "/usr/bin",
        CI: "true",
        HOME: "/home/runner",
        XDG_CONFIG_HOME: "/home/runner/.config",
        COPILOT_GITHUB_TOKEN: "ghs_x",
        GITHUB_TOKEN: "ghs_x",
        GH_TOKEN: "x",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://x",
        AZURE_CLIENT_SECRET: "x",
        npm_config_password: "x"
      },
      "/t/work/home"
    );

    expect(cliEnv).toMatchObject({
      PATH: "/usr/bin",
      CI: "true",
      HOME: "/t/work/home",
      XDG_CONFIG_HOME: path.join("/t/work/home", ".config"),
      COPILOT_AUTO_UPDATE: "false"
    });

    for (const name of [
      "COPILOT_GITHUB_TOKEN",
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "ACTIONS_ID_TOKEN_REQUEST_URL",
      "AZURE_CLIENT_SECRET",
      "npm_config_password"
    ])
      expect(cliEnv).not.toHaveProperty(name);
  });

  it("runs the CLI with the app's session settings", () => {
    expect(
      copilotArgs({
        prompt: PROMPT,
        model: "model-a",
        reasoningEffort: "medium",
        logDir: "/t/logs"
      })
    ).toEqual([
      "--prompt",
      PROMPT,
      "--model",
      "model-a",
      "--reasoning-effort",
      "medium",
      "--autopilot",
      "--allow-all",
      "--experimental",
      "--no-auto-update",
      "--secret-env-vars=COPILOT_GITHUB_TOKEN",
      "--log-dir",
      "/t/logs"
    ]);
    const defaults = copilotArgs({
      prompt: PROMPT,
      model: undefined,
      reasoningEffort: undefined,
      logDir: "/t/logs"
    });
    expect(defaults).not.toContain("--model");
    expect(defaults).not.toContain("--reasoning-effort");
  });

  it("checks containment by path segment", () => {
    expect(isInside("/t/work", "/t/work/home")).toBe(true);
    expect(isInside("/t/work", "/t/work")).toBe(false);
    expect(isInside("/t/work", "/t/workspace")).toBe(false);
    expect(isInside("/t/work", "/t")).toBe(false);
  });

  it("reads the version from the CLI's --version output", () => {
    expect(
      cliVersionOf(
        "GitHub Copilot CLI 1.0.99-2.\nRun 'copilot update' to check for updates."
      )
    ).toBe("1.0.99-2");
    expect(cliVersionOf("GitHub Copilot CLI 1.0.103.")).toBe("1.0.103");
    expect(cliVersionOf("no version")).toBeUndefined();
  });

  const summary = {
    result: "succeeded",
    repo: "https://github.com/sosedoff/pgweb",
    commit: "c".repeat(40),
    samplePath: undefined,
    prompt: PROMPT,
    cliVersion: "1.0.99-2",
    requestedModel: "model-a",
    requestedReasoningEffort: "medium",
    sessionId: "s1",
    models: ["model-a"],
    skills: ["radius-app-model"],
    tools: { view: 2, bash: 1 },
    usage: {
      calls: 3,
      inputTokens: 49501,
      outputTokens: 47,
      cacheReadTokens: 32884,
      cacheWriteTokens: 16608,
      reasoningTokens: 0,
      apiDurationMs: 4556
    },
    finalReply: "Done.",
    appBicepWritten: true,
    sessionDurationSeconds: 59,
    durationSeconds: 3725
  };

  it("renders the step summary with the CLI version, model, and app.bicep", () => {
    const markdown = summaryMarkdown(summary, "extension radius\n");
    expect(markdown).toContain("| Result | succeeded |");
    expect(markdown).toContain(`| Prompt | ${PROMPT} |`);
    expect(markdown).toContain("| Copilot CLI | 1.0.99-2 |");
    expect(markdown).toContain("| Requested model | model-a |");
    expect(markdown).toContain("| Requested reasoning effort | medium |");
    expect(markdown).toContain("| Tools | bash (1), view (2) |");
    expect(markdown).toContain("| app.bicep | written |");
    expect(markdown).toContain("| Model calls | 3 |");
    expect(markdown).toContain(
      "| Tokens | 49,501 input (32,884 cache read, 16,608 cache write), 47 output (0 reasoning) |"
    );
    expect(markdown).toContain("| Model API time | 5 s |");
    expect(markdown).toContain("| Session duration | 59 s |");
    expect(markdown).toContain("| Total duration | 1 h 2 min 5 s |");
    expect(markdown).toContain("```bicep\nextension radius\n```");
    expect(markdown).not.toContain("last reply");
  });

  it("shows the failure and the agent's last reply when app.bicep is missing", () => {
    const markdown = summaryMarkdown(
      {
        ...summary,
        result: "failed",
        failure: "a | b\r\nc\nd",
        cliVersion: undefined,
        requestedModel: undefined,
        requestedReasoningEffort: undefined,
        usage: undefined,
        finalReply: "I could not\nfinish.",
        appBicepWritten: false,
        sessionDurationSeconds: undefined,
        durationSeconds: 120
      },
      undefined
    );

    expect(markdown).toContain("| Result | failed: a \\| b<br>c<br>d |");
    expect(markdown).toContain("| Copilot CLI | unknown |");
    expect(markdown).toContain("| Requested model | CLI default |");
    expect(markdown).toContain("| Requested reasoning effort | CLI default |");
    expect(markdown).toContain("| app.bicep | missing |");
    expect(markdown).toContain("| Model calls | unknown |");
    expect(markdown).toContain("| Tokens | unknown |");
    expect(markdown).toContain("| Model API time | unknown |");
    expect(markdown).toContain("| Session duration | unknown |");
    expect(markdown).toContain("| Total duration | 2 min 0 s |");
    expect(markdown).toContain("> I could not\n> finish.");
  });
});

describe("the pass rule", () => {
  const planPublish = { stage: "plan", provider: "azure" };
  const session = (
    skills,
    state = { kind: "completed" },
    publishes = [planPublish]
  ) => ({
    state,
    models: [],
    skills,
    tools: {},
    publishes,
    finalReply: undefined
  });

  // The origin hash covers the normalized model, so line endings and trailing
  // spaces do not change it.
  const appBicep = "extension radius  \r\nparam environment string\r\n";
  const published = {
    appBicep,
    appOrigin: origin(appBicep),
    provider: "azure"
  };

  it("passes when the plugin's stage skills load and Complete publishes for Azure", () => {
    expect(
      outcomeFailure({
        session: session(["git-commit", ...PLUGIN_SKILLS]),
        ...published
      })
    ).toBeUndefined();
    expect(
      outcomeFailure({
        session: session([...PLUGIN_SKILLS].reverse()),
        ...published
      })
    ).toBeUndefined();
  });

  it.each([
    ["no skill", [], "radius-app-model"],
    ["only other skills", ["git-commit"], "radius-app-model"],
    [
      "a project skill with the same name",
      ["radius-app-model", ...PLUGIN_SKILLS.slice(1)],
      "radius-app-model"
    ],
    [
      "the same skill name from another plugin",
      [PLUGIN_SKILLS[0], "other:radius-app-plan", PLUGIN_SKILLS[2]],
      "radius-app-plan"
    ],
    ["no Complete skill", PLUGIN_SKILLS.slice(0, 2), "radius-app-complete"]
  ])("fails when the agent loads %s", (_name, skills, missing) => {
    expect(outcomeFailure({ session: session(skills), ...published })).toBe(
      `The agent did not load the ${missing} skill from the radius plugin.`
    );
  });

  it.each([
    ["no command", []],
    ["a Plan for another provider", [{ stage: "plan", provider: "aws" }]],
    [
      "only Model and Complete",
      [
        { stage: "model", provider: undefined },
        { stage: "complete", provider: "azure" }
      ]
    ]
  ])("fails when Plan did not publish, with %s", (_name, publishes) => {
    expect(
      outcomeFailure({
        session: session(PLUGIN_SKILLS, undefined, publishes),
        ...published
      })
    ).toBe(
      "radius-app-plan did not publish for azure: no session command ran write-app-origin.mjs --stage plan --provider azure and exited with code 0."
    );
  });

  it("checks the Plan publish for the run's provider", () => {
    const aws = {
      appBicep,
      appOrigin: origin(appBicep, "complete", "aws"),
      provider: "aws"
    };

    expect(
      outcomeFailure({
        session: session(PLUGIN_SKILLS, undefined, [
          { stage: "plan", provider: "aws" }
        ]),
        ...aws
      })
    ).toBeUndefined();
    expect(outcomeFailure({ session: session(PLUGIN_SKILLS), ...aws })).toBe(
      "radius-app-plan did not publish for aws: no session command ran write-app-origin.mjs --stage plan --provider aws and exited with code 0."
    );
  });

  it.each([
    ["an earlier stage", origin(appBicep, "plan"), "stage plan for azure"],
    [
      "another provider",
      origin(appBicep, "complete", "aws"),
      "stage complete for aws"
    ],
    [
      "no stage",
      JSON.stringify({ appBicepHash: hashAppBicep(appBicep) }),
      "stage none for no provider"
    ]
  ])("fails when app.origin.json records %s", (_name, appOrigin, records) => {
    expect(
      outcomeFailure({
        session: session(PLUGIN_SKILLS),
        appBicep,
        appOrigin,
        provider: "azure"
      })
    ).toBe(
      `.radius/app.origin.json records ${records}, not complete for azure.`
    );
  });

  it("fails when app.bicep is empty", () => {
    expect(
      outcomeFailure({
        session: session(PLUGIN_SKILLS),
        appBicep: " \n",
        appOrigin: origin(" \n"),
        provider: "azure"
      })
    ).toBe("The agent wrote an empty .radius/app.bicep.");
  });

  it.each([
    ["is missing", undefined],
    ["is not JSON", "{"],
    ["has no hash", "{}"],
    ["describes another model", origin("extension other")]
  ])("fails when app.origin.json %s", (_name, appOrigin) => {
    expect(
      outcomeFailure({
        session: session(PLUGIN_SKILLS),
        appBicep,
        appOrigin,
        provider: "azure"
      })
    ).toBe(
      "The agent wrote .radius/app.bicep without a matching .radius/app.origin.json, so no modeling stage skill published it."
    );
  });

  it("fails when the run finds no session events to check", () => {
    expect(outcomeFailure({ session: undefined, ...published })).toBe(
      "The run found no session events, so it cannot tell whether the agent loaded the modeling stage skills."
    );
  });

  it.each([
    ["a session", session([])],
    ["no session events", undefined]
  ])(
    "reports a missing app.bicep before a missing skill, with %s",
    (_name, summary) => {
      expect(
        outcomeFailure({
          session: summary,
          appBicep: undefined,
          appOrigin: undefined,
          provider: "azure"
        })
      ).toBe("The agent finished without writing .radius/app.bicep.");
    }
  );

  it("reports a session error first", () => {
    expect(
      outcomeFailure({
        session: session(PLUGIN_SKILLS, {
          kind: "failed",
          error: "Quota exceeded"
        }),
        ...published
      })
    ).toBe("The session failed: Quota exceeded");
  });
});

describe("ifMissing", () => {
  const failure = (code) =>
    Promise.reject(Object.assign(new Error(code), { code }));

  it("returns the fallback only when the path does not exist", async () => {
    expect(await ifMissing(failure("ENOENT"), [])).toEqual([]);
    expect(await ifMissing(failure("ENOTDIR"), undefined)).toBeUndefined();
    expect(await ifMissing(Promise.resolve("value"), "")).toBe("value");
    await expect(ifMissing(failure("EACCES"), [])).rejects.toThrow("EACCES");
  });
});

describe("the run output", () => {
  it("copies the evidence with secrets removed and skips symbolic links", async () => {
    const root = await temporaryDirectory();
    const home = path.join(root, "home");
    const sessionDir = path.join(home, ".copilot", "session-state", "s1");
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      path.join(sessionDir, "events.jsonl"),
      `${JSON.stringify({
        type: "skill.invoked",
        data: { name: STAGE_SKILLS[0], pluginName: "radius", note: SECRET }
      })}\n`
    );
    const logDir = path.join(root, "logs");
    await mkdir(logDir);
    await writeFile(path.join(logDir, "copilot-output.log"), `log ${SECRET}\n`);
    const sample = path.join(root, "sample");
    const radiusDir = path.join(sample, ".radius");
    await mkdir(path.join(radiusDir, "types"), { recursive: true });
    const model = `extension radius // ${SECRET}\n`;
    await writeFile(path.join(radiusDir, "app.bicep"), model);
    await writeFile(path.join(radiusDir, "app.origin.json"), origin(model));
    await writeFile(path.join(radiusDir, "types", "t.yaml"), SECRET);
    await writeFile(path.join(root, "outside.txt"), SECRET);
    await symlink(
      path.join(root, "outside.txt"),
      path.join(radiusDir, "link.txt")
    );
    const outputDir = path.join(root, "out");

    const evidence = await collectEvidence({
      home,
      outputDir,
      logDir,
      root: sample,
      secrets: [SECRET]
    });

    expect(evidence).toMatchObject({
      sessionId: "s1",
      session: { skills: [PLUGIN_SKILLS[0]] },
      appBicep: model,
      appOrigin: origin(model),
      refused: [],
      skipped: [`.radius/link.txt: not a regular file`]
    });
    expect((await readdir(outputDir, { recursive: true })).sort()).toEqual(
      [
        "logs",
        "logs/copilot-output.log",
        "radius",
        "radius/app.bicep",
        "radius/app.origin.json",
        "radius/types",
        "radius/types/t.yaml",
        "session-events.jsonl"
      ].map((name) => name.split("/").join(path.sep))
    );

    for (const file of [
      "session-events.jsonl",
      "logs/copilot-output.log",
      "radius/app.bicep",
      "radius/types/t.yaml"
    ])
      expect(await readFile(path.join(outputDir, file), "utf8")).toContain(
        "[REDACTED]"
      );
  });

  it("finds no evidence in an empty home", async () => {
    const root = await temporaryDirectory();

    expect(
      await collectEvidence({
        home: path.join(root, "home"),
        outputDir: path.join(root, "out"),
        logDir: path.join(root, "logs"),
        root: undefined,
        secrets: []
      })
    ).toEqual({
      sessionId: undefined,
      session: undefined,
      appBicep: undefined,
      appOrigin: undefined,
      refused: [],
      skipped: []
    });
  });

  it("writes the summary files and the step summary with secrets removed", async () => {
    const outputDir = await temporaryDirectory();
    const stepSummaryFile = path.join(outputDir, "step-summary.md");
    await writeFile(stepSummaryFile, "earlier\n");

    await writeSummary({
      outputDir,
      summary: {
        result: "failed",
        failure: `stopped at ${SECRET}`,
        repo: "https://github.com/sosedoff/pgweb",
        commit: "c".repeat(40),
        prompt: PROMPT,
        models: [],
        skills: [],
        tools: {},
        finalReply: `I saw ${SECRET}.`,
        appBicepWritten: true,
        durationSeconds: 1
      },
      appBicep: `// ${SECRET}\n`,
      secrets: [SECRET],
      stepSummaryFile
    });

    const files = ["summary.json", "summary.md", "step-summary.md"];

    for (const file of files) {
      const text = await readFile(path.join(outputDir, file), "utf8");
      expect(text, file).not.toContain(SECRET);
      expect(text, file).toContain("[REDACTED]");
    }

    expect(
      JSON.parse(await readFile(path.join(outputDir, "summary.json"), "utf8"))
    ).toMatchObject({ finalReply: "I saw [REDACTED]." });
    expect(await readFile(stepSummaryFile, "utf8")).toMatch(
      /^earlier\n## Copilot CLI modeling run/
    );
  });
});

// A stand-in for Copilot CLI. Only the session may get the token. The session
// records a skill event, prints the token, and then acts as FAKE_COPILOT_MODE
// says. In setup-hang mode, --version waits on a process that keeps its output
// open.
const FAKE_COPILOT = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const [command] = process.argv.slice(2);
const token = process.env.COPILOT_GITHUB_TOKEN;
if (command === "--version" || command === "plugin") {
  if (token) {
    console.error("The token reached copilot " + command + ".");
    process.exit(9);
  }
  if (command === "--version" && process.env.FAKE_COPILOT_MODE === "setup-hang")
    spawnSync(
      process.execPath,
      ["-e", 'require("node:fs").writeFileSync(process.env.FAKE_COPILOT_PID_FILE, String(process.pid)); setInterval(() => {}, 1000)'],
      { stdio: "inherit" }
    );
  if (command === "--version") console.log("GitHub Copilot CLI 1.0.99-2.");
  process.exit(0);
}
if (!token) process.exit(8);
const sessionDir = path.join(process.env.HOME, ".copilot", "session-state", "s1");
fs.mkdirSync(sessionDir, { recursive: true });
fs.writeFileSync(
  path.join(sessionDir, "events.jsonl"),
  [
    ...["radius-app-model", "radius-app-plan", "radius-app-complete"].map(
      (name) => ({ type: "skill.invoked", data: { name, pluginName: "radius" } })
    ),
    { type: "tool.execution_start", data: { toolName: "bash", toolCallId: "plan", arguments: { command: "node write-app-origin.mjs app.bicep --stage plan --provider azure" } } },
    { type: "tool.execution_complete", data: { toolCallId: "plan", shellExecution: { exitCode: 0 } } }
  ]
    .map((event) => JSON.stringify(event) + "\\n")
    .join("")
);
console.log("token " + token);
const mode = process.env.FAKE_COPILOT_MODE;
if (mode === "exit") process.exit(3);
if (mode === "hang") {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  fs.writeFileSync(process.env.FAKE_COPILOT_PID_FILE, String(child.pid));
  setInterval(() => {}, 1000);
} else {
  fs.mkdirSync(".radius");
  fs.writeFileSync(".radius/app.origin.json", process.env.FAKE_APP_ORIGIN);
  if (mode === "link") fs.symlinkSync(process.env.FAKE_LINK_TARGET, ".radius/app.bicep");
  else fs.writeFileSync(".radius/app.bicep", process.env.FAKE_APP_BICEP);
}
`;

describe.skipIf(process.platform === "win32")("a modeling run", () => {
  const TOKEN = "seeded-token-value";
  const MODEL = "extension radius\n";

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** A case whose GitHub URL git reads from a local repository. */
  async function setUp(mode) {
    const root = await realpath(await temporaryDirectory());
    const source = path.join(root, "source");
    const git = (...args) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@t", "-C", source, ...args],
        { encoding: "utf8" }
      ).trim();
    await mkdir(source);
    git("init", "-q");
    await writeFile(path.join(source, "main.go"), "package main\n");
    git("add", ".");
    git("commit", "-q", "-m", "app");
    const caseFile = path.join(root, "case.yaml");
    await writeFile(
      caseFile,
      `source:\n  repo: https://github.com/fake/app\n  commit: ${git("rev-parse", "HEAD")}\n`
    );
    const pluginDir = path.join(root, "plugin");
    await mkdir(pluginDir);
    await writeFile(path.join(pluginDir, "plugin.json"), '{"name":"radius"}');
    const bin = path.join(root, "bin");
    await mkdir(bin);
    await writeFile(path.join(bin, "copilot"), FAKE_COPILOT);
    await chmod(path.join(bin, "copilot"), 0o755);
    const outside = path.join(root, "outside.bicep");
    await writeFile(outside, "outside the sample\n");
    const pidFile = path.join(root, "grandchild.pid");

    for (const [name, value] of Object.entries({
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      // CI sets it, and the run must not write to the real job summary.
      GITHUB_STEP_SUMMARY: "",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.file://${source}.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/fake/app",
      FAKE_COPILOT_MODE: mode,
      FAKE_COPILOT_PID_FILE: pidFile,
      FAKE_APP_BICEP: MODEL,
      FAKE_APP_ORIGIN: origin(MODEL),
      FAKE_LINK_TARGET: outside
    }))
      vi.stubEnv(name, value);

    return {
      pidFile,
      outputDir: path.join(root, "out"),
      options: {
        caseFile,
        pluginDir,
        workDir: path.join(root, "work"),
        provider: "azure",
        outputDir: path.join(root, "out"),
        model: "model-a",
        reasoningEffort: "medium",
        token: TOKEN
      }
    };
  }

  const isRunning = (pid) => {
    try {
      process.kill(pid, 0);

      return true;
    } catch {
      return false;
    }
  };

  it("passes when Complete publishes app.bicep, and keeps the token out of the output", async () => {
    const { options, outputDir } = await setUp("publish");

    expect(await runModeling(options)).toMatchObject({
      result: "succeeded",
      cliVersion: "1.0.99-2",
      sessionId: "s1",
      skills: PLUGIN_SKILLS,
      appBicepWritten: true
    });
    expect(
      await readFile(path.join(outputDir, "radius", "app.bicep"), "utf8")
    ).toBe(MODEL);
    const output = await readFile(
      path.join(outputDir, "logs", "copilot-output.log"),
      "utf8"
    );
    expect(output).toBe("token [REDACTED]\n");
  });

  it("fails with the CLI's exit code", async () => {
    const { options } = await setUp("exit");

    expect(await runModeling(options)).toMatchObject({
      result: "failed",
      failure: expect.stringContaining("Copilot CLI exited with code 3.")
    });
  });

  it("stops the session and the processes it started at the run's time limit", async () => {
    const { options, outputDir, pidFile } = await setUp("hang");

    const summary = await runModeling({ ...options, runTimeLimitMs: 4000 });

    expect(summary).toMatchObject({
      result: "failed",
      failure: expect.stringMatching(/^The session did not finish in \d s\.$/)
    });
    const grandchild = Number(await readFile(pidFile, "utf8"));
    await expect.poll(() => isRunning(grandchild)).toBe(false);
    expect(
      await readFile(path.join(outputDir, "summary.md"), "utf8")
    ).toContain("did not finish");
  }, 20_000);

  it("stops a setup command and the processes it started at the run's time limit", async () => {
    const { options, outputDir, pidFile } = await setUp("setup-hang");

    const summary = await runModeling({ ...options, runTimeLimitMs: 4000 });

    expect(summary).toMatchObject({
      result: "failed",
      failure: expect.stringMatching(
        /^copilot --version did not finish in \d s/
      )
    });
    const grandchild = Number(await readFile(pidFile, "utf8"));
    await expect.poll(() => isRunning(grandchild)).toBe(false);
    expect(
      await readFile(path.join(outputDir, "summary.md"), "utf8")
    ).toContain("did not finish");
  }, 20_000);

  it("kills a command that ignores SIGTERM, and the processes it started", async () => {
    // The command prints the PID of a child that keeps its output open.
    const script =
      'process.on("SIGTERM", () => {});' +
      'const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });' +
      "console.log(child.pid);" +
      "setInterval(() => {}, 1000);";

    const result = await runCommand(process.execPath, ["-e", script], {
      env: process.env,
      timeoutMs: 2000,
      stopGraceMs: 500
    });

    expect(result).toMatchObject({
      code: null,
      signal: "SIGKILL",
      timedOut: true
    });
    await expect.poll(() => isRunning(Number(result.stdout))).toBe(false);
  }, 10_000);

  it("refuses an app.bicep that is a symbolic link", async () => {
    const { options, outputDir } = await setUp("link");

    const summary = await runModeling(options);

    expect(summary).toMatchObject({
      result: "failed",
      failure: expect.stringContaining("refused to read .radius/app.bicep")
    });
    expect(
      await readFile(path.join(outputDir, "summary.md"), "utf8")
    ).not.toContain("outside the sample");
  });
});

describe("the Copilot CLI Modeling workflow", () => {
  const workflowFile = path.join(
    REPOSITORY_ROOT,
    ".github",
    "workflows",
    "copilot-cli-modeling.yml"
  );

  const load = async () => parse(await readFile(workflowFile, "utf8"));

  const allSteps = (workflow) =>
    Object.values(workflow.jobs).flatMap((job) => job.steps);

  const step = (job, name) =>
    job.steps.find((candidate) => candidate.name === name);

  it("runs daily and by hand, with no default token permissions", async () => {
    const workflow = await load();
    expect(Object.keys(workflow.on)).toEqual(["schedule", "workflow_dispatch"]);
    expect(workflow.permissions).toEqual({});
    expect(workflow.jobs.model.permissions).toEqual({
      contents: "read",
      "copilot-requests": "write"
    });
    expect(workflow.jobs["notify-scheduled-result"].permissions).toEqual({
      issues: "write"
    });
  });

  it("gives each case a model, and a manual run can choose one for every case", async () => {
    const workflow = await load();
    expect(workflow.on.workflow_dispatch.inputs.model).toMatchObject({
      type: "string",
      default: ""
    });
    expect(workflow.jobs.model.env.MODEL).toBe(
      "${{ inputs.model || matrix.model }}"
    );

    for (const entry of workflow.jobs.model.strategy.matrix.include) {
      expect(entry.model).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
      expect(Object.keys(PROVIDERS)).toContain(entry.provider);
    }
  });

  it("passes the reasoning effort explicitly, and a manual run can choose any CLI level", async () => {
    const workflow = await load();
    const input = workflow.on.workflow_dispatch.inputs["reasoning-effort"];
    expect(input).toMatchObject({ type: "choice", default: "medium" });
    expect(input.options).toEqual([
      "none",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max"
    ]);
    expect(workflow.env.REASONING_EFFORT).toBe(
      `\${{ inputs.reasoning-effort || '${input.default}' }}`
    );
    expect(
      step(workflow.jobs.model, "Model the sample with Copilot CLI").run
    ).toContain('--reasoning-effort "$REASONING_EFFORT"');
  });

  it("runs every case for each provider in its own job, and one failure does not cancel another", async () => {
    const workflow = await load();
    const { strategy } = workflow.jobs.model;
    expect(strategy["fail-fast"]).toBe(false);
    const cases = (await readdir(CASES_DIR)).sort();
    for (const provider of Object.keys(PROVIDERS))
      expect(
        strategy.matrix.include
          .filter((entry) => entry.provider === provider)
          .map((entry) => entry.case)
          .sort()
      ).toEqual(cases);
    expect(strategy.matrix.include).toHaveLength(
      cases.length * Object.keys(PROVIDERS).length
    );
    const modeling = step(
      workflow.jobs.model,
      "Model the sample with Copilot CLI"
    );
    expect(modeling.env.PROVIDER).toBe("${{ matrix.provider }}");
    expect(modeling.run).toContain('--provider "$PROVIDER"');
  });

  it("restores no dependency cache, because the agent runs sample code with every permission", async () => {
    const steps = (await load()).jobs.model.steps;

    for (const candidate of steps)
      expect(candidate.with?.cache, candidate.name).toBeUndefined();

    const setupNode = steps.find((candidate) =>
      candidate.uses?.startsWith("actions/setup-node@")
    );

    expect(setupNode?.with?.["package-manager-cache"]).toBe(false);
  });

  it("pins every action to a commit and does not keep checkout credentials", async () => {
    const steps = allSteps(await load());

    for (const candidate of steps)
      if (candidate.uses)
        expect(candidate.uses).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);

    const checkout = steps.find((candidate) =>
      candidate.uses?.startsWith("actions/checkout@")
    );

    expect(checkout?.with?.["persist-credentials"]).toBe(false);
  });

  it("passes inputs and tokens to scripts only through the environment", async () => {
    for (const candidate of allSteps(await load()))
      if (candidate.run) expect(candidate.run).not.toMatch(/\$\{\{/);
  });

  it("uses no secrets and gives the workflow token only to the modeling step", async () => {
    expect(await readFile(workflowFile, "utf8")).not.toContain("secrets.");

    const holders = (await load()).jobs.model.steps.filter((candidate) =>
      Object.values(candidate.env ?? {}).some((value) =>
        value.includes("github.token")
      )
    );

    expect(holders).toMatchObject([
      {
        name: "Model the sample with Copilot CLI",
        env: { COPILOT_GITHUB_TOKEN: "${{ github.token }}" },
        run: expect.stringContaining(
          "scripts/copilot-cli-modeling/run-modeling.mjs"
        )
      }
    ]);
  });

  it("installs the Copilot CLI version that the README documents", async () => {
    const install = step((await load()).jobs.model, "Install Copilot CLI");
    const version = /^@github\/copilot@(\d+\.\d+\.\d+(?:-\d+)?)$/.exec(
      install.env.CLI_PACKAGE
    )?.[1];

    expect(version).toBeDefined();
    expect(install.run).toContain(
      'npm install --global --no-audit --no-fund "$CLI_PACKAGE"'
    );

    const readme = await readFile(path.join(HARNESS_DIR, "README.md"), "utf8");
    expect(readme).toContain(`npm install --global @github/copilot@${version}`);
    expect(/^\| CLI version +\| `([^`]+)`/m.exec(readme)?.[1]).toBe(version);
  });

  it("uploads each case's output even when a step fails or times out", async () => {
    const job = (await load()).jobs.model;

    const upload = job.steps.find((candidate) =>
      candidate.uses?.startsWith("actions/upload-artifact@")
    );

    expect(upload?.if).toBe("always()");
    expect(upload?.with?.name).toContain("${{ matrix.case }}");
    expect(upload?.with?.name).toContain("${{ matrix.provider }}");
    const install = step(job, "Install Copilot CLI")["timeout-minutes"];
    const modeling = step(job, "Model the sample with Copilot CLI")[
      "timeout-minutes"
    ];
    // The harness must stop the session and write the summary before the
    // step times out. The job outlasts both steps, so the upload runs.
    expect(modeling * 60_000).toBeGreaterThanOrEqual(
      RUN_TIME_LIMIT_MS + 5 * 60_000
    );
    expect(job["timeout-minutes"]).toBeGreaterThan(install + modeling);
  });
});

describe("the modeling cases", () => {
  it("has only case files that parse, so no expected model is public", async () => {
    const names = await readdir(CASES_DIR);
    expect(names.length).toBeGreaterThan(0);

    for (const name of names) {
      // The workflow uses the name in the case path and the artifact name.
      expect(name).toMatch(/^[a-z0-9][a-z0-9-]{0,99}$/);
      expect(await readdir(path.join(CASES_DIR, name))).toEqual(["case.yaml"]);

      const text = await readFile(
        path.join(CASES_DIR, name, "case.yaml"),
        "utf8"
      );

      expect(() => parseCaseYaml(text), name).not.toThrow();
    }
  });
});
