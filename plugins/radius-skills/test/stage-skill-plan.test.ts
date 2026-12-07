// Stage 2 skill, radius-app-plan: begin, check, and abort through its command
// line, and the problems its begin and check report. Recipe packs come from a
// fake fetch, so no test reaches the network.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ArmTemplate,
  CREDENTIAL_WARNING,
  createStageWorkspace,
  DEFAULT_PACK,
  DEFAULTS_URL,
  DEFAULTS_YAML,
  PACK_REF,
  PACK_URL,
  problemsOf,
  publishModel,
  publishWithModelSkill,
  RADIUS_PIN,
  readOrigin,
  recipePack,
  resource,
  stage1Template,
  stagingDir,
  type StageWorkspace,
  type StageWorkspaceOptions,
  writeModel
} from "./support/harness.js";

let workspace: StageWorkspace | undefined;
afterEach(() => {
  workspace?.cleanup();
  workspace = undefined;
});

function setup(
  template: ArmTemplate = stage1Template(),
  options: StageWorkspaceOptions = {}
): StageWorkspace {
  workspace = createStageWorkspace(options);
  publishModel(workspace, template, [CREDENTIAL_WARNING]);
  return workspace;
}

const plan = (w: StageWorkspace, ...args: string[]) =>
  w.run("radius-app-plan", ...args);

// A begin that finds a problem keeps its run open for the agent to fix.
function beginWithProblems(w: StageWorkspace): string {
  const result = plan(w, "begin");
  expect(result.status, result.stdout).toBe(1);
  return stagingDir(result.stdout);
}

const database = (value: unknown) =>
  stage1Template({ db: { database: value } });

describe("radius-app-plan run lifecycle", () => {
  it("publishes a model that already meets the provider's rules from begin", () => {
    const w = setup();

    const result = plan(w, "begin");

    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).toContain("Plan for azure (azure-aks Recipe pack):");
    expect(result.stdout).toContain(
      "Radius.Data/postgreSqlDatabases db: Recipe found; database 'widgets' meets the rule"
    );
    expect(result.stdout).toContain(
      "Next: no change is needed, and the plan is published."
    );
    expect(readOrigin(w)).toMatchObject({
      sourceCommit: w.head(),
      stage: "plan",
      provider: "azure"
    });
    expect(w.git("diff", "--cached", "--name-only")).toContain(
      ".radius/app.origin.json"
    );
  });

  it("publishes a fixed limited value after check, and changes nothing else", () => {
    const w = setup(database("postgres"));
    const dir = beginWithProblems(w);
    writeModel(path.join(dir, "app.bicep"), database("widgets"), [
      CREDENTIAL_WARNING
    ]);

    const result = plan(w, "check", dir);

    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).toContain("Next: the plan passes and is published.");
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(w.radius("app.bicep"), "utf8")).toContain(
      '"database":"widgets"'
    );
    expect(readOrigin(w)).toMatchObject({ stage: "plan", provider: "azure" });
  });

  it("turns on OCI in a published config that lacks it, and treats that as no config change", () => {
    const w = setup();

    const result = plan(w, "begin");

    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).toContain(
      "Turned on the Bicep features ociEnabled in"
    );
    expect(
      JSON.parse(readFileSync(w.radius("bicepconfig.json"), "utf8"))
    ).toMatchObject({
      experimentalFeaturesEnabled: { extensibility: true, ociEnabled: true }
    });
  });

  it("keeps the source commit that Stage 1 recorded", () => {
    workspace = createStageWorkspace();
    const recorded = publishWithModelSkill(workspace);

    const result = plan(workspace, "begin");

    expect(result.status, result.stdout).toBe(0);
    expect(workspace.head()).not.toBe(recorded);
    expect(readOrigin(workspace)).toMatchObject({
      sourceCommit: recorded,
      stage: "plan"
    });
  });

  it("aborts a run without writing anything", () => {
    const w = setup(database("postgres"));
    const published = readFileSync(w.radius("app.bicep"), "utf8");
    const dir = beginWithProblems(w);

    const result = plan(w, "abort", dir);

    expect(result.status).toBe(0);
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(w.radius("app.bicep"), "utf8")).toBe(published);
    expect(existsSync(w.radius("app.origin.json"))).toBe(false);
  });

  it("refuses to begin before Stage 1 publishes a model", () => {
    workspace = createStageWorkspace();

    const result = plan(workspace, "begin");

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      "Next: model the app first with the Stage 1 skill, radius-app-model."
    );
    expect(existsSync(workspace.radius())).toBe(false);
  });

  it.each([
    ["no command", []],
    ["an unknown provider", ["begin", "--provider", "aws"]]
  ])("prints its usage for %s", (_name, args) => {
    const w = setup();

    const result = plan(w, ...args);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Usage: node plan.mjs begin");
  });
});

describe("radius-app-plan begin problems", () => {
  const SHORT_REF = PACK_REF.slice(0, 7);
  type Case = [
    name: string,
    template: ArmTemplate,
    options: StageWorkspaceOptions,
    expected: string
  ];
  const cases: Case[] = [
    [
      "a value that the provider rejects",
      database("postgres"),
      {},
      "db: database 'postgres' breaks the azure rule:"
    ],
    [
      "a limited value the check cannot read",
      database("[parameters('databaseName')]"),
      {},
      "db: database is an expression that the check cannot read, so the azure rule was not checked."
    ],
    [
      "a type that the provider's Recipe pack has no Recipe for",
      stage1Template(),
      {
        fetchResponses: {
          [DEFAULTS_URL]: DEFAULTS_YAML,
          [PACK_URL]: recipePack(["Radius.Compute/containers"])
        }
      },
      "db: the azure-aks pack has no Recipe for Radius.Data/postgreSqlDatabases."
    ],
    [
      "a custom type without a Recipe",
      stage1Template({
        extra: {
          queue: resource("Radius.Resources/queues", "queue", {})
        }
      }),
      {},
      "queue: the custom type Radius.Resources/queues has no Recipe."
    ],
    [
      "a Recipe pack that cannot be downloaded",
      stage1Template(),
      { fetchResponses: { [DEFAULTS_URL]: 404 } },
      `Recipes were not checked. Could not download ${DEFAULTS_URL}: HTTP 404.`
    ],
    [
      "a Recipe pack pinned to an abbreviated commit",
      stage1Template(),
      {
        fetchResponses: {
          [DEFAULTS_URL]: DEFAULTS_YAML.replace(PACK_REF, SHORT_REF),
          [PACK_URL.replace(PACK_REF, SHORT_REF)]: DEFAULT_PACK
        }
      },
      "Radius 0.60.0 pins the azure-aks Recipe pack without a GitHub repository and a full commit."
    ],
    [
      "a local module",
      stage1Template({
        extra: {
          shared: { type: "Microsoft.Resources/deployments", properties: {} }
        }
      }),
      {},
      "shared is a Bicep module. Local Bicep modules are not supported."
    ]
  ];

  it.each(cases)("reports %s", (_name, template, options, expected) => {
    const w = setup(template, options);
    const published = readFileSync(w.radius("app.bicep"), "utf8");

    const result = plan(w, "begin");

    expect(result.status, result.stdout).toBe(1);
    expect(problemsOf(result.stdout).join("\n")).toContain(expected);
    expect(readFileSync(w.radius("app.bicep"), "utf8")).toBe(published);
    expect(existsSync(w.radius("app.origin.json"))).toBe(false);
  });

  it("reports a custom Recipe that names no fixed version", () => {
    const template = stage1Template({
      extra: { queue: resource("Radius.Resources/queues", "queue", {}) }
    });
    const w = setup(template);
    const dir = beginWithProblems(w);
    writeModel(path.join(dir, "custom-recipe-pack.bicep"), {
      resources: {
        customRecipes: {
          type: "Radius.Core/recipePacks@2025-08-01-preview",
          properties: {
            name: "custom-recipes",
            properties: {
              recipes: {
                "Radius.Resources/queues": {
                  source: "ghcr.io/acme/widgets/recipes/queues:latest"
                }
              }
            }
          }
        }
      }
    });

    const result = plan(w, "check", dir);

    expect(result.status, result.stdout).toBe(1);
    expect(problemsOf(result.stdout)).toContain(
      "queue: the custom Recipe source 'ghcr.io/acme/widgets/recipes/queues:latest' names no fixed version. Fix: pin a version tag or digest, never latest."
    );
  });
});

describe("radius-app-plan check problems", () => {
  type Case = [
    name: string,
    write: (w: StageWorkspace, dir: string) => void,
    expected: string
  ];
  const model =
    (template: ArmTemplate, diagnostics: string[] = [CREDENTIAL_WARNING]) =>
    (_w: StageWorkspace, dir: string) =>
      writeModel(path.join(dir, "app.bicep"), template, diagnostics);

  const cases: Case[] = [
    [
      "an added resource",
      model(
        stage1Template({
          db: { database: "widgets" },
          extra: { cache: resource("Radius.Data/redisCaches", "cache", {}) }
        })
      ),
      "cache was added. Fix: remove it. Stage 2 adds no resources."
    ],
    [
      "a removed resource",
      (w, dir) => {
        const template = stage1Template({ db: { database: "widgets" } });
        delete template.resources.web;
        model(template)(w, dir);
      },
      "web was removed. Fix: restore it. Stage 2 removes no resources."
    ],
    [
      "a change outside the limited value",
      model(
        stage1Template({
          db: { database: "widgets" },
          web: {
            containers: {
              web: { image: "ghcr.io/acme/web:2.0", ports: {} }
            }
          }
        })
      ),
      "web changed in more than the value that azure limits."
    ],
    [
      "a changed variable that the limited value does not read",
      (w, dir) =>
        model({
          ...stage1Template({ db: { database: "widgets" } }),
          variables: { region: "westus" }
        })(w, dir),
      'The variable region changed from "eastus" to "westus".'
    ],
    [
      "a bicepconfig.json change beyond the radius pin",
      (w, dir) => {
        model(stage1Template({ db: { database: "widgets" } }))(w, dir);
        writeFileSync(
          path.join(dir, "bicepconfig.json"),
          JSON.stringify({
            experimentalFeaturesEnabled: {
              extensibility: true,
              resourceTypedParamsAndOutputs: true
            },
            extensions: { radius: RADIUS_PIN }
          })
        );
      },
      "bicepconfig.json changed in more than the radius extension pin."
    ],
    [
      "a new custom type schema",
      (w, dir) => {
        model(stage1Template({ db: { database: "widgets" } }))(w, dir);
        writeFileSync(
          path.join(dir, "custom-types.yaml"),
          "namespace: Radius.Resources\n"
        );
      },
      "custom-types.yaml differs from the one that the run started with."
    ],
    [
      "an edited start model",
      (w, dir) => {
        model(stage1Template({ db: { database: "widgets" } }))(w, dir);
        writeModel(path.join(dir, "start.bicep"), stage1Template());
      },
      "start.bicep is not the model that this run started from"
    ],
    [
      "a compile error",
      model(stage1Template({ db: { database: "widgets" } }), [
        '(5,3) : Error BCP037: The property "bogus" is not allowed.'
      ]),
      'line 5, column 3: Error BCP037: The property "bogus" is not allowed.'
    ],
    [
      "a suppressed security rule",
      (_w, dir) =>
        writeModel(
          path.join(dir, "app.bicep"),
          stage1Template({ db: { database: "widgets" } }),
          [CREDENTIAL_WARNING],
          "#disable-diagnostics secure-secrets-in-params\n"
        ),
      "app.bicep line 3: #disable-diagnostics suppresses the Bicep security rule secure-secrets-in-params"
    ],
    [
      "a suppressed security rule in an authored Recipe",
      (w, dir) => {
        model(stage1Template({ db: { database: "widgets" } }))(w, dir);
        writeModel(
          path.join(dir, "queues-recipe.bicep"),
          { resources: {} },
          [],
          "#disable-next-line outputs-should-not-contain-secrets\noutput token string = 'x'\n"
        );
      },
      "queues-recipe.bicep line 3: #disable-next-line suppresses the Bicep security rule outputs-should-not-contain-secrets"
    ]
  ];

  it.each(cases)("reports %s", (_name, write, expected) => {
    const start = {
      ...database("postgres"),
      variables: { region: "eastus" }
    };
    const w = setup(start);
    const published = readFileSync(w.radius("app.bicep"), "utf8");
    const dir = beginWithProblems(w);
    write(w, dir);

    const result = plan(w, "check", dir);

    expect(result.status, result.stdout).toBe(1);
    expect(problemsOf(result.stdout).join("\n")).toContain(expected);
    expect(readFileSync(w.radius("app.bicep"), "utf8")).toBe(published);
  });
});
