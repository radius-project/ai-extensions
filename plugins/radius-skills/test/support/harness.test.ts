// Direct tests for the stage-skill harness: the fake rad, Bicep, and fetch
// that fake-tools.mjs puts in every process, and the workspace helpers.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  bicepSource,
  capturedDiagnostics,
  createStageWorkspace,
  problemsOf,
  RAD_COMMIT,
  stagingDir,
  TYPES_INDEX_URL,
  type StageWorkspace
} from "./harness.js";

let workspace: StageWorkspace | undefined;
afterEach(() => {
  workspace?.cleanup();
  workspace = undefined;
});

function setup(): StageWorkspace {
  workspace = createStageWorkspace({
    fetchResponses: {
      "https://example.invalid/ok": "body",
      "https://example.invalid/missing": 404,
      "https://example.invalid/flaky": [503, "second"],
      "https://example.invalid/moved": {
        redirect: "https://example.invalid/ok"
      }
    }
  });
  return workspace;
}

function tool(w: StageWorkspace, binary: string | undefined, args: string[]) {
  if (!binary) throw new Error("The harness did not link the tool.");
  const result = spawnSync(binary, args, {
    cwd: w.app,
    env: w.env,
    encoding: "utf8"
  });
  if (result.error) throw result.error;
  return result;
}

const template = { resources: { app: { type: "Radius.Core/applications" } } };

describe("fake Bicep", () => {
  it("compiles to the marked template and prints warnings after the file path", () => {
    const w = setup();
    const file = path.join(w.app, "app.bicep");
    writeFileSync(
      file,
      bicepSource(template, ["(3,1) : Warning BCP035: missing password"])
    );

    const result = tool(w, w.env.BICEP, ["build", file, "--stdout"]);

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(template);
    expect(result.stderr).toBe(
      `${file}(3,1) : Warning BCP035: missing password\n`
    );
  });

  it("fails without a template when a diagnostic is an error", () => {
    const w = setup();
    const file = path.join(w.app, "app.bicep");
    writeFileSync(
      file,
      bicepSource(template, ["(5,3) : Error BCP037: not allowed"])
    );

    const result = tool(w, w.env.BICEP, ["build", file]);

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`${file}(5,3) : Error BCP037`);
  });

  it("prints each diagnostic as a SARIF result in the shape that Bicep writes", () => {
    const w = setup();
    const file = path.join(w.app, "app.bicep");
    writeFileSync(
      file,
      bicepSource(template, [
        '(3,1) : Info no-unused-vars: Variable "v" is declared but never used.',
        "(5,3) : Warning BCP035: missing password"
      ])
    );

    const result = tool(w, w.env.BICEP, [
      "build",
      file,
      "--diagnostics-format",
      "sarif",
      "--stdout"
    ]);
    const shape = (sarif: string) =>
      (
        JSON.parse(sarif) as {
          runs: {
            results: {
              ruleId: string;
              level?: string;
              locations: {
                physicalLocation: { region: Record<string, number> };
              }[];
            }[];
          }[];
        }
      ).runs[0].results.map((result) => ({
        ruleId: result.ruleId,
        level: result.level,
        region: Object.keys(result.locations[0].physicalLocation.region)
      }));

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(template);
    // The captured output has the same Info and Warning results.
    expect(shape(result.stderr)).toEqual(
      shape(capturedDiagnostics("sarif-diagnostics")).slice(0, 2)
    );
    expect(result.stderr).toContain(pathToFileURL(file).href);
  });

  it("compiles a blank file to a template that records the Bicep version", () => {
    const w = setup();
    const file = path.join(w.app, "blank.bicep");
    writeFileSync(file, " \n");
    const build = () =>
      JSON.parse(tool(w, w.env.BICEP, ["build", file]).stdout);

    expect(build()).toMatchObject({
      metadata: { _generator: { version: "0.46.1.0" } },
      resources: {}
    });
    w.env.FAKE_BICEP_VERSION = "0.42.1";
    expect(build().metadata._generator.version).toBe("0.42.1.0");
  });

  it("refuses a file without a marker, so a test cannot pass by accident", () => {
    const w = setup();
    const file = path.join(w.app, "plain.bicep");
    writeFileSync(file, "extension radius\n");

    const result = tool(w, w.env.BICEP, ["build", file]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("has no // fake-bicep line");
  });

  it("exits with the marked exit code and prints no template when it fails", () => {
    const w = setup();
    const file = path.join(w.app, "app.bicep");
    writeFileSync(
      file,
      `// fake-bicep ${JSON.stringify({ template, exitCode: 3 })}\n`
    );

    const result = tool(w, w.env.BICEP, ["build", file]);

    expect(result.status).toBe(3);
    expect(result.stdout).toBe("");
  });

  it("accepts restore and rejects any other command", () => {
    const w = setup();

    expect(tool(w, w.env.BICEP, ["restore", "x.bicep"]).status).toBe(0);
    const other = tool(w, w.env.BICEP, ["lint", "x.bicep"]);
    expect(other.status).toBe(2);
    expect(other.stderr).toContain("fake bicep: unsupported command lint");
  });
});

describe("fake rad", () => {
  it("reports the pinned release and commit", () => {
    const w = setup();

    const result = tool(w, w.env.RADIUS_RAD_BINARY, ["version"]);

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      release: "0.60.0",
      commit: RAD_COMMIT
    });
  });

  it("writes the custom types extension, or fails with the schema's error", () => {
    const w = setup();
    const schema = path.join(w.app, "types.yaml");
    const target = path.join(w.app, "types.tgz");
    const publish = () =>
      tool(w, w.env.RADIUS_RAD_BINARY, [
        "bicep",
        "publish-extension",
        "--from-file",
        schema,
        "--target",
        target
      ]);

    writeFileSync(schema, "namespace: Radius.Resources\n");
    expect(publish().status).toBe(0);
    expect(readFileSync(target, "utf8")).toBe("fake custom types extension\n");

    writeFileSync(schema, "# fake-rad-error: schema is invalid\n");
    const failed = publish();
    expect(failed.status).toBe(1);
    expect(failed.stdout).toBe("schema is invalid\n");
  });

  it("rejects a command it does not fake", () => {
    const w = setup();

    const result = tool(w, w.env.RADIUS_RAD_BINARY, ["deploy", "app.bicep"]);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("fake rad: unsupported command deploy");
  });
});

describe("fake fetch", () => {
  it("answers only the configured URLs, with a status for a number", () => {
    const w = setup();
    const fetchOf = (url: string) =>
      tool(w, process.execPath, [
        "-e",
        `fetch(${JSON.stringify(url)}).then(async (r) => console.log(r.status, await r.text()), (e) => { console.log(e.message); process.exitCode = 3; })`
      ]);

    expect(fetchOf("https://example.invalid/ok").stdout).toBe("200 body\n");
    expect(fetchOf("https://example.invalid/missing").stdout).toBe("404 \n");
    const unknown = fetchOf("https://example.invalid/other");
    expect(unknown.status).toBe(3);
    expect(unknown.stdout).toBe(
      "fake fetch has no response for https://example.invalid/other\n"
    );
  });

  it("gives a list of answers in order within one process, then the last again", () => {
    const w = setup();
    const url = JSON.stringify("https://example.invalid/flaky");

    const result = tool(w, process.execPath, [
      "-e",
      `(async () => { for (let i = 0; i < 3; i++) { const r = await fetch(${url}); console.log(r.status, await r.text()); } })()`
    ]);

    expect(result.stdout).toBe("503 \n200 second\n200 second\n");
  });

  it("follows a redirect, or fails it when the caller sets redirect: error", () => {
    const w = setup();
    const fetchWith = (redirect: string) =>
      tool(w, process.execPath, [
        "-e",
        `fetch("https://example.invalid/moved", { redirect: ${JSON.stringify(redirect)} }).then(async (r) => console.log(r.status, await r.text()), (e) => console.log(e.message, e.cause?.message))`
      ]);

    expect(fetchWith("follow").stdout).toBe("200 body\n");
    expect(fetchWith("error").stdout).toBe(
      "fetch failed unexpected redirect\n"
    );
  });

  it("serves the generated Radius type definitions at the fake rad commit", () => {
    const w = setup();

    const result = tool(w, process.execPath, [
      "-e",
      `fetch(${JSON.stringify(TYPES_INDEX_URL)}).then(async (r) => console.log(Object.keys(JSON.parse(await r.text()).resources).join(",")))`
    ]);

    expect(result.stdout).toBe(
      "Radius.Compute/containers@2025-08-01-preview,Radius.Data/postgreSqlDatabases@2025-08-01-preview,Radius.Security/secrets@2025-08-01-preview\n"
    );
  });
});

describe("stage workspace", () => {
  it("isolates HOME, commits the app, and removes everything on cleanup", () => {
    const w = setup();

    expect(w.env.HOME).toBe(w.home);
    expect(w.env.USERPROFILE).toBe(w.home);
    expect(w.git("status", "--porcelain")).toBe("");
    expect(w.head()).toMatch(/^[0-9a-f]{40}$/u);
    expect(w.radius("app.bicep")).toBe(
      path.join(w.app, ".radius", "app.bicep")
    );

    w.cleanup();
    workspace = undefined;
    expect(existsSync(w.root)).toBe(false);
  });

  it("reads the staging directory and the numbered problems from script output", () => {
    const output =
      "Staging directory: /tmp/app/.radius/.staging-1\nProblems:\n  1. first\n  2. second\nNext: fix them\n";

    expect(stagingDir(output)).toBe("/tmp/app/.radius/.staging-1");
    expect(problemsOf(output)).toEqual(["first", "second"]);
    expect(problemsOf("Problems: none\n")).toEqual([]);
    expect(() => stagingDir("Problems: none\n")).toThrow(
      /No staging directory/u
    );
  });
});
