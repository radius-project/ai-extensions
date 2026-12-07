// Stage 1 skill, radius-app-model: begin, check, and abort through its
// command line, the problems its check reports, and the run lifecycle that
// the three stage skills share.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CREDENTIAL_WARNING,
  type ArmTemplate,
  capturedDiagnostics,
  capturedTemplate,
  createStageWorkspace,
  problemsOf,
  publishModel,
  readOrigin,
  resource,
  stage1Template,
  stagingDir,
  type StageWorkspace,
  writeModel
} from "./support/harness.js";

let workspace: StageWorkspace | undefined;
afterEach(() => {
  workspace?.cleanup();
  workspace = undefined;
});

function setup(): StageWorkspace {
  workspace = createStageWorkspace();
  return workspace;
}

function begin(w: StageWorkspace): string {
  const result = w.run("radius-app-model", "begin");
  expect(result.status, result.stdout).toBe(0);
  return stagingDir(result.stdout);
}

function check(w: StageWorkspace, dir: string) {
  return w.run("radius-app-model", "check", dir);
}

function stagingDirs(w: StageWorkspace): string[] {
  return existsSync(w.radius()) ?
      readdirSync(w.radius()).filter((name) => name.startsWith(".staging-"))
    : [];
}

describe("radius-app-model run lifecycle", () => {
  it("begins a git-hidden run in .radius without touching the published files", () => {
    const w = setup();

    const dir = begin(w);

    expect(path.dirname(dir)).toBe(w.radius());
    expect(path.basename(dir)).toMatch(/^\.staging-[0-9a-f-]{36}$/u);
    expect(readFileSync(path.join(dir, ".gitignore"), "utf8")).toBe("*\n");
    expect(
      JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8"))
    ).toMatchObject({ version: 1, baseline: {} });
    expect(existsSync(path.join(dir, "app.bicep"))).toBe(false);
    expect(w.git("status", "--porcelain")).toBe("");
  });

  it("starts a run from a copy of the published model", () => {
    const w = setup();
    publishModel(w, stage1Template(), [CREDENTIAL_WARNING]);

    const dir = begin(w);

    for (const name of ["app.bicep", "bicepconfig.json"])
      expect(readFileSync(path.join(dir, name), "utf8")).toBe(
        readFileSync(w.radius(name), "utf8")
      );
    expect(readFileSync(path.join(dir, "start.bicep"), "utf8")).toBe(
      readFileSync(w.radius("app.bicep"), "utf8")
    );
  });

  it("publishes a passing model, records the model stage, and stages it in git", () => {
    const w = setup();
    const dir = begin(w);
    writeModel(path.join(dir, "app.bicep"), stage1Template(), [
      CREDENTIAL_WARNING
    ]);

    const result = check(w, dir);

    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).toContain("Problems: none");
    expect(result.stdout).toContain("  web -> db");
    expect(result.stdout).toContain(
      "1 BCP035 warning(s) for missing credentials are expected."
    );
    expect(existsSync(dir)).toBe(false);
    expect(readOrigin(w)).toMatchObject({
      sourceCommit: w.head(),
      radiusVersion: "0.60",
      stage: "model"
    });
    expect(readOrigin(w)).not.toHaveProperty("skillVersion");
    expect(readFileSync(w.radius(".gitignore"), "utf8")).toContain(
      ".staging-*/"
    );
    expect(w.git("diff", "--cached", "--name-only").split("\n").sort()).toEqual(
      [
        ".radius/.gitignore",
        ".radius/app.bicep",
        ".radius/app.origin.json",
        ".radius/bicepconfig.json"
      ]
    );
  });

  it("aborts a run without writing anything", () => {
    const w = setup();
    publishModel(w, stage1Template(), [CREDENTIAL_WARNING]);
    const published = readFileSync(w.radius("app.bicep"), "utf8");
    const dir = begin(w);
    writeModel(path.join(dir, "app.bicep"), stage1Template({ web: {} }));

    const result = w.run("radius-app-model", "abort", dir);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      "Nothing was written: .radius/ is as it was before the run."
    );
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(w.radius("app.bicep"), "utf8")).toBe(published);
    expect(w.git("status", "--porcelain")).toBe("");
  });

  it.each([
    ["no command", []],
    ["an unknown command", ["publish"]],
    ["check without a staging directory", ["check"]],
    ["check of a directory that is not a run", ["check", "src"]]
  ])("prints its usage for %s", (_name, args) => {
    const w = setup();

    const result = w.run("radius-app-model", ...args);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Usage: node model.mjs begin");
  });

  it("refuses a staging directory outside .radius", () => {
    const w = setup();
    const outside = path.join(w.app, ".staging-elsewhere");
    begin(w);
    mkdirSync(outside);

    const result = w.run("radius-app-model", "check", outside);

    expect(result.status).toBe(1);
    expect(problemsOf(result.stdout)[0]).toContain(
      "is not a staging directory in"
    );
  });

  it("reports a run whose model was never written", () => {
    const w = setup();
    const dir = begin(w);

    const result = check(w, dir);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      `${path.join(dir, "app.bicep")} does not exist.`
    );
    expect(stagingDirs(w)).toEqual([path.basename(dir)]);
  });

  it("refuses to publish a blank model", () => {
    const w = setup();
    const dir = begin(w);
    writeFileSync(path.join(dir, "app.bicep"), "\n");

    const result = check(w, dir);

    expect(result.status).toBe(1);
    expect(problemsOf(result.stdout)).toEqual([
      "The staged app.bicep is empty. Fix: write the model there, then run check again."
    ]);
    expect(existsSync(w.radius("app.bicep"))).toBe(false);
  });

  it("deletes a run whose published model changed while it was working", () => {
    const w = setup();
    publishModel(w, stage1Template(), [CREDENTIAL_WARNING]);
    const dir = begin(w);
    writeModel(path.join(dir, "app.bicep"), stage1Template(), [
      CREDENTIAL_WARNING
    ]);
    writeFileSync(w.radius("app.bicep"), "// edited by hand\n");

    const result = check(w, dir);

    expect(result.status).toBe(1);
    expect(problemsOf(result.stdout)[0]).toContain(
      ".radius/app.bicep changed while this run was working"
    );
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(w.radius("app.bicep"), "utf8")).toBe(
      "// edited by hand\n"
    );
  });

  it("publishes nothing while git ignores the model files", () => {
    const w = setup();
    writeFileSync(path.join(w.app, ".gitignore"), ".radius/\n");
    const dir = begin(w);
    writeModel(path.join(dir, "app.bicep"), stage1Template(), [
      CREDENTIAL_WARNING
    ]);

    const result = check(w, dir);

    expect(result.status).toBe(1);
    expect(problemsOf(result.stdout)[0]).toMatch(
      /^git ignores \.radius\/\.gitignore \(the rule '\.radius\/' in \.gitignore, line 1\)/u
    );
    expect(existsSync(w.radius("app.bicep"))).toBe(false);
    expect(existsSync(dir)).toBe(true);
  });

  it("refuses a run whose record is damaged", () => {
    const w = setup();
    const dir = begin(w);
    writeModel(path.join(dir, "app.bicep"), stage1Template(), [
      CREDENTIAL_WARNING
    ]);
    writeFileSync(path.join(dir, "run.json"), "{");

    const result = check(w, dir);

    expect(result.status).toBe(1);
    expect(problemsOf(result.stdout)[0]).toContain(
      "is missing or damaged, so this run cannot be checked or published"
    );
  });

  // Windows needs a privilege to create a symbolic link.
  it.skipIf(process.platform === "win32")(
    "refuses to begin from a published model that is a symbolic link",
    () => {
      const w = setup();
      publishModel(w, stage1Template(), [CREDENTIAL_WARNING]);
      const outside = path.join(w.root, "outside.bicep");
      renameSync(w.radius("app.bicep"), outside);
      symlinkSync(outside, w.radius("app.bicep"));

      const result = w.run("radius-app-model", "begin");

      expect(result.status).toBe(1);
      expect(result.stdout).toContain(
        `${w.radius("app.bicep")} is not a regular file`
      );
      expect(stagingDirs(w)).toEqual([]);
    }
  );

  it("notes a repeated result and refuses a seventh check", () => {
    const w = setup();
    const dir = begin(w);
    writeModel(path.join(dir, "app.bicep"), stage1Template(), [
      '(3,1) : Error BCP057: The name "x" does not exist in the current context.'
    ]);

    const outputs = Array.from({ length: 7 }, () => check(w, dir).stdout);

    expect(outputs[0]).not.toContain("the last fix did not change the result");
    expect(outputs[1]).toContain("the last fix did not change the result");
    expect(outputs[5]).toContain("Note: this run used all 6 of its checks.");
    expect(problemsOf(outputs[6])).toEqual([
      "This run already used its 6 checks: the first check and 5 repairs, so this check did not run. Fix: stop repairing this run."
    ]);
    expect(outputs[6]).toContain("Next: run abort");
  });
});

describe("radius extension registry", () => {
  const ACR = "br:biceptypes.azurecr.io/radius";
  const GHCR = "br:ghcr.io/radius-project/bicep-types-radius";
  const FEATURES = { extensibility: true, ociEnabled: true };

  function withRad(release: string): StageWorkspace {
    const w = setup();
    w.env.FAKE_RAD_RELEASE = release;
    if (release === "edge") w.env.RADIUS_MODELING_ALLOW_EDGE = "1";
    return w;
  }

  // Replaces the published bicepconfig.json and commits it.
  function publishConfig(w: StageWorkspace, config: unknown) {
    writeFileSync(w.radius("bicepconfig.json"), JSON.stringify(config));
    w.git("commit", "-qam", "config");
  }

  const readConfig = (file: string) =>
    JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;

  it.each([
    ["0.60.0", `${ACR}:0.60`, "0.60"],
    ["0.62.0", `${ACR}:0.62`, "0.62"],
    ["0.62.0-rc.1", `${ACR}:0.62.0-rc.1`, "0.62.0-rc.1"],
    ["0.62.1", `${GHCR}:0.62`, "0.62"],
    ["0.63.0", `${GHCR}:0.63`, "0.63"],
    ["0.63.0-rc.1", `${GHCR}:0.63.0-rc.1`, "0.63.0-rc.1"],
    ["edge", `${GHCR}:edge`, "edge"]
  ])(
    "publishes a new model for rad %s with %s and OCI turned on",
    (release, ref, version) => {
      const w = withRad(release);
      const dir = begin(w);
      writeModel(path.join(dir, "app.bicep"), stage1Template(), [
        CREDENTIAL_WARNING
      ]);

      const result = check(w, dir);

      expect(result.status, result.stdout).toBe(0);
      expect(readConfig(w.radius("bicepconfig.json"))).toEqual({
        experimentalFeaturesEnabled: FEATURES,
        extensions: { radius: ref }
      });
      expect(readOrigin(w)).toMatchObject({ radiusVersion: version });
      if (release === "edge")
        expect(result.stdout).toContain(
          "The installed rad is an edge build, so the model uses the radius edge types"
        );
    }
  );

  it.each([
    [
      "moves an ACR pin to GHCR when rad is newer",
      `${ACR}:0.62`,
      "0.63.0",
      `${GHCR}:0.63`,
      "Moved the radius extension in"
    ],
    [
      "keeps a GHCR pin for the same release",
      `${GHCR}:0.62`,
      "0.62.0",
      `${GHCR}:0.62`,
      "Turned on the Bicep features ociEnabled in"
    ],
    [
      "keeps an ACR pin for the same release",
      `${ACR}:0.63`,
      "0.63.0",
      `${ACR}:0.63`,
      "Turned on the Bicep features ociEnabled in"
    ]
  ])("%s", (_name, pinned, release, expected, note) => {
    const w = withRad(release);
    publishModel(w, stage1Template(), [CREDENTIAL_WARNING]);
    publishConfig(w, {
      experimentalFeaturesEnabled: { extensibility: true },
      extensions: { radius: pinned }
    });
    const dir = begin(w);

    const result = check(w, dir);

    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).toContain(note);
    expect(readConfig(w.radius("bicepconfig.json"))).toEqual({
      experimentalFeaturesEnabled: FEATURES,
      extensions: { radius: expected }
    });
  });

  it("refuses a GHCR pin newer than rad and publishes nothing", () => {
    const w = withRad("0.63.0");
    publishModel(w, stage1Template(), [CREDENTIAL_WARNING]);
    publishConfig(w, { extensions: { radius: `${GHCR}:0.64` } });
    const published = readFileSync(w.radius("bicepconfig.json"), "utf8");
    const dir = begin(w);

    const result = check(w, dir);

    expect(result.status).toBe(1);
    expect(problemsOf(result.stdout).join("\n")).toContain(
      "The model pins Radius 0.64, but the installed rad is 0.63."
    );
    expect(readFileSync(w.radius("bicepconfig.json"), "utf8")).toBe(published);
  });

  it("refuses to compile a GHCR model with Bicep older than 0.46.1", () => {
    const w = withRad("0.63.0");
    w.env.FAKE_BICEP_VERSION = "0.42.1";
    const dir = begin(w);
    writeModel(path.join(dir, "app.bicep"), stage1Template(), [
      CREDENTIAL_WARNING
    ]);

    const result = check(w, dir);

    expect(result.status).toBe(1);
    expect(problemsOf(result.stdout)).toEqual([
      "No Bicep CLI 0.46.1 or later was found. bicepconfig.json loads an extension from GHCR, and an older Bicep cannot restore it. Fix: update the Radius CLI so that `rad bicep download` installs a newer Bicep, or set $BICEP to Bicep 0.46.1 or later, then run this again."
    ]);
    expect(existsSync(w.radius("app.bicep"))).toBe(false);
  });

  it("compiles an ACR model with Bicep older than 0.46.1", () => {
    const w = withRad("0.62.0");
    w.env.FAKE_BICEP_VERSION = "0.42.1";
    const dir = begin(w);
    writeModel(path.join(dir, "app.bicep"), stage1Template(), [
      CREDENTIAL_WARNING
    ]);

    expect(check(w, dir).status).toBe(0);
  });
});

describe("radius-app-model check problems", () => {
  const reference = (codeReference: unknown) =>
    stage1Template({ db: { codeReference } });
  const image = (build: Record<string, unknown>) =>
    stage1Template({
      extra: {
        webImage: resource("Radius.Compute/containerImages", "web-image", {
          application: "[reference('app').id]",
          build,
          codeReference: "Dockerfile#L1"
        })
      }
    });

  type Case = [
    name: string,
    write: (w: StageWorkspace, dir: string) => void,
    expected: string
  ];
  const model =
    (template: ArmTemplate, diagnostics: string[] = [], body = "") =>
    (_w: StageWorkspace, dir: string) =>
      writeModel(path.join(dir, "app.bicep"), template, diagnostics, body);
  const withAnalyzers =
    (analyzers: unknown) => (w: StageWorkspace, dir: string) => {
      model(stage1Template(), [CREDENTIAL_WARNING])(w, dir);
      writeFileSync(
        path.join(dir, "bicepconfig.json"),
        JSON.stringify({
          extensions: { radius: "br:biceptypes.azurecr.io/radius:0.60" },
          analyzers
        })
      );
    };
  // A $''' string interpolates, and its interpolation holds a ''' string
  // with a quote, so the string closes on the line before the directive.
  const interpolatedString = `output script string = $'''\n#!/bin/sh\n\${true ? '''echo "don't log"''' : ''}\n'''\n`;

  const cases: Case[] = [
    [
      "a compile error",
      model(stage1Template(), [
        '(3,1) : Error BCP057: The name "x" does not exist in the current context.'
      ]),
      'line 3, column 1: Error BCP057: The name "x" does not exist in the current context.'
    ],
    [
      "a warning other than missing credentials",
      model(stage1Template(), [
        '(4,2) : Warning no-unused-vars: Variable "v" is declared but never used. [https://aka.ms/bicep/linter-diagnostics#no-unused-vars]'
      ]),
      'line 4, column 2: Warning no-unused-vars: Variable "v" is declared but never used.'
    ],
    [
      "a security rule turned off in bicepconfig.json",
      withAnalyzers({
        core: { rules: { "secure-parameter-default": { level: "off" } } }
      }),
      'bicepconfig.json: analyzers.core.rules.secure-parameter-default.level is "off", which turns the rule off'
    ],
    [
      "a security rule set to info in bicepconfig.json",
      withAnalyzers({
        core: { rules: { "secure-parameter-default": { level: "info" } } }
      }),
      'bicepconfig.json: analyzers.core.rules.secure-parameter-default.level is "info", which reports the rule\'s findings as notes that do not fail validation'
    ],
    [
      "the Bicep linter turned off in bicepconfig.json",
      withAnalyzers({ core: { enabled: false } }),
      "bicepconfig.json: analyzers.core.enabled is false, which turns off the Bicep linter and every security rule with it"
    ],
    [
      "a suppressed security rule",
      model(
        stage1Template(),
        [CREDENTIAL_WARNING],
        "#disable-next-line outputs-should-not-contain-secrets\noutput token string = 'x'\n"
      ),
      "app.bicep line 3: #disable-next-line suppresses the Bicep security rule outputs-should-not-contain-secrets"
    ],
    [
      "a suppressed security rule after an interpolated multiline string",
      model(
        stage1Template(),
        [CREDENTIAL_WARNING],
        `${interpolatedString}#disable-next-line outputs-should-not-contain-secrets\noutput token string = 'x'\n`
      ),
      "app.bicep line 7: #disable-next-line suppresses the Bicep security rule outputs-should-not-contain-secrets"
    ],
    [
      "a local module",
      model(
        stage1Template({
          extra: {
            shared: {
              type: "Microsoft.Resources/deployments",
              properties: {}
            }
          }
        })
      ),
      "shared is a Bicep module. Local Bicep modules are not supported."
    ],
    [
      "an image without a tag",
      model(
        stage1Template({
          web: {
            containers: {
              web: { image: "ghcr.io/acme/web", ports: {} }
            }
          }
        })
      ),
      "web (Radius.Compute/containers): image 'ghcr.io/acme/web' on web has no tag or digest."
    ],
    [
      "a resource without a codeReference",
      model(reference(undefined)),
      "db (Radius.Data/postgreSqlDatabases): no codeReference."
    ],
    [
      "a codeReference to a file that is not in the repository",
      model(reference("src/missing.js#L1")),
      "codeReference path src/missing.js does not exist in the repository."
    ],
    [
      "a codeReference line past the end of the file",
      model(reference("src/db.js#L9")),
      "codeReference line 9 is past the end of src/db.js (1 lines)."
    ],
    [
      "a codeReference that leaves the repository",
      model(reference("../outside.js")),
      "is not a path inside the repository"
    ],
    [
      "a codeReference URL at another commit",
      model(
        reference(
          `https://github.com/acme/widgets/blob/${"3".repeat(40)}/src/db.js#L1`
        )
      ),
      `codeReference uses ${"3".repeat(40)}, not the checked-out commit`
    ],
    [
      "an image build from a branch instead of a commit",
      model(
        image({ source: "git::https://github.com/acme/widgets.git?ref=main" })
      ),
      "build.source is not a git source pinned to a full commit SHA."
    ],
    [
      "an image build from another commit",
      model(
        image({
          source: `git::https://github.com/acme/widgets.git?ref=${"3".repeat(40)}`
        })
      ),
      "build.source is not this repository at the checked-out commit."
    ],
    [
      "an image build with a missing Dockerfile",
      (w, dir) =>
        model(
          image({
            source: `git::https://github.com/acme/widgets.git?ref=${w.head()}`,
            dockerfile: "build/Dockerfile"
          })
        )(w, dir),
      "build/Dockerfile does not exist in the repository."
    ],
    [
      "a custom type schema that does not compile",
      (w, dir) => {
        model(
          stage1Template({
            extra: {
              queue: resource("Radius.Resources/queues", "queue", {
                codeReference: "src/server.js#L1"
              })
            }
          })
        )(w, dir);
        writeFileSync(
          path.join(dir, "custom-types.yaml"),
          "# fake-rad-error: types.queues.apiVersions is required\nnamespace: Radius.Resources\n"
        );
      },
      "custom-types.yaml does not compile into a Bicep extension: types.queues.apiVersions is required"
    ]
  ];

  it.each(cases)("reports %s", (_name, write, expected) => {
    const w = setup();
    const dir = begin(w);
    write(w, dir);

    const result = check(w, dir);

    expect(result.status, result.stdout).toBe(1);
    expect(problemsOf(result.stdout).join("\n")).toContain(expected);
    expect(result.stdout).toContain(`Staging directory: ${dir}`);
    expect(existsSync(w.radius("app.bicep"))).toBe(false);
  });

  it("stops without publishing when Bicep fails without an error diagnostic", () => {
    const w = setup();
    const dir = begin(w);
    writeFileSync(
      path.join(dir, "app.bicep"),
      `extension radius\n// fake-bicep ${JSON.stringify({ template: stage1Template(), exitCode: 1 })}\n`
    );

    const result = check(w, dir);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      "The command could not run: Bicep failed to compile app.bicep without an error diagnostic"
    );
    expect(existsSync(w.radius("app.bicep"))).toBe(false);
  });

  // The notice that Bicep 0.46.1 prints on stderr before the SARIF.
  const EXPERIMENTAL_NOTICE =
    "WARNING: The following experimental Bicep features have been enabled: OCI registry support. Experimental features should be enabled for testing purposes only, as there are no guarantees about the quality or stability of these features. Do not enable these settings for any production usage, or your production environment may be subject to breaking.\n";

  it.each([
    ["as Bicep prints it", ""],
    ["after the experimental-features notice", EXPERIMENTAL_NOTICE]
  ])("reads the captured SARIF diagnostics %s", (_label, notice) => {
    const w = setup();
    const dir = begin(w);
    writeFileSync(
      path.join(dir, "app.bicep"),
      `extension radius\n// fake-bicep ${JSON.stringify({
        template: stage1Template(),
        exitCode: 1,
        stderr: `${notice}${capturedDiagnostics("sarif-diagnostics")}`
      })}\n`
    );

    const result = check(w, dir);
    const problems = problemsOf(result.stdout).join("\n");

    expect(result.status, result.stdout).toBe(1);
    // The Info finding is not a problem, and Stage 1 allows the warning for
    // missing credentials.
    expect(problems).toContain(
      'line 13, column 22: Error BCP057: The name "missing" does not exist in the current context.'
    );
    expect(problems).not.toContain("no-unused-vars");
    expect(problems).not.toContain("BCP035");
    expect(existsSync(w.radius("app.bicep"))).toBe(false);
  });

  it("reports the column from SARIF's startColumn when Bicep writes it", () => {
    const w = setup();
    const dir = begin(w);
    const sarif = {
      runs: [
        {
          results: [
            {
              ruleId: "BCP057",
              level: "error",
              message: {
                text: 'The name "x" does not exist in the current context.'
              },
              locations: [
                {
                  physicalLocation: {
                    region: { startLine: 2, startColumn: 7, charOffset: 99 }
                  }
                }
              ]
            }
          ]
        }
      ]
    };
    writeFileSync(
      path.join(dir, "app.bicep"),
      `extension radius\n// fake-bicep ${JSON.stringify({ template: stage1Template(), exitCode: 1, stderr: JSON.stringify(sarif) })}\n`
    );

    const result = check(w, dir);

    expect(problemsOf(result.stdout)).toContain(
      'line 2, column 7: Error BCP057: The name "x" does not exist in the current context.'
    );
  });

  it.each([
    [
      "Bicep's text diagnostics",
      '/app.bicep(3,1) : Error BCP057: The name "x" does not exist in the current context.\n'
    ],
    [
      "a SARIF result with an unknown level",
      JSON.stringify({
        runs: [
          {
            results: [
              { ruleId: "BCP057", level: "fatal", message: { text: "x" } }
            ]
          }
        ]
      })
    ],
    ["nothing", ""]
  ])(
    "stops without publishing when Bicep prints %s on stderr",
    (_label, stderr) => {
      const w = setup();
      const dir = begin(w);
      writeFileSync(
        path.join(dir, "app.bicep"),
        `extension radius\n// fake-bicep ${JSON.stringify({ template: stage1Template(), exitCode: 1, stderr })}\n`
      );

      const result = check(w, dir);

      expect(result.status).toBe(1);
      expect(result.stdout).toContain(
        "The command could not run: Bicep did not print SARIF diagnostics for app.bicep"
      );
      expect(existsSync(w.radius("app.bicep"))).toBe(false);
    }
  );

  it("lists a connection to one item of a copy loop by that item", () => {
    const w = setup();
    const dir = begin(w);
    writeModel(
      path.join(dir, "app.bicep"),
      capturedTemplate("looped-connection-source")
    );

    const result = check(w, dir);

    expect(result.stdout).toContain(
      "Connections:\n  literal-index -> caches[0]\n  parameter-index -> caches[parameters('idx')]\n"
    );
  });

  it("publishes a model that builds its image from the checked-out commit", () => {
    const w = setup();
    const dir = begin(w);
    writeModel(
      path.join(dir, "app.bicep"),
      image({
        source: `git::https://github.com/acme/widgets.git?ref=${w.head()}`
      }),
      [CREDENTIAL_WARNING]
    );

    const result = check(w, dir);

    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).toContain("Radius.Compute/containerImages web-image");
  });

  it("compiles custom types into a local extension for the model", () => {
    const w = setup();
    const dir = begin(w);
    writeModel(
      path.join(dir, "app.bicep"),
      stage1Template({
        extra: {
          queue: resource("Radius.Resources/queues", "queue", {
            codeReference: "src/server.js#L1"
          })
        }
      }),
      [CREDENTIAL_WARNING]
    );
    writeFileSync(
      path.join(dir, "custom-types.yaml"),
      "namespace: Radius.Resources\n"
    );

    const result = check(w, dir);

    expect(result.status, result.stdout).toBe(0);
    expect(
      JSON.parse(readFileSync(w.radius("bicepconfig.json"), "utf8"))
    ).toMatchObject({ extensions: { customTypes: "./custom-types.tgz" } });
    expect(existsSync(w.radius("custom-types.tgz"))).toBe(true);
  });
});
