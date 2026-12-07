// Stage 3 skill, radius-app-deploy: begin, check, and abort through its
// command line, the problems its check reports, and its types.mjs and
// recipe.mjs lookups.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ArmTemplate,
  capturedTemplate,
  CREDENTIAL_WARNING,
  createStageWorkspace,
  DEFAULT_PACK,
  DEFAULTS_URL,
  PACK_REF,
  PACK_URL,
  problemsOf,
  publishModel,
  publishWithModelSkill,
  readOrigin,
  resource,
  stage1Template,
  stage3Template,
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
  start: ArmTemplate = stage1Template(),
  options: StageWorkspaceOptions = {}
): StageWorkspace {
  workspace = createStageWorkspace(options);
  publishModel(workspace, start, [CREDENTIAL_WARNING]);
  return workspace;
}

const deploy = (w: StageWorkspace, ...args: string[]) =>
  w.run("radius-app-deploy", ...args);

function begin(w: StageWorkspace): string {
  const result = deploy(w, "begin");
  // The Stage 1 model still lacks credentials, so begin lists them.
  expect(result.status, result.stdout).toBe(1);
  expect(problemsOf(result.stdout).join("\n")).toContain("Warning BCP035");
  return stagingDir(result.stdout);
}

const image = (build: Record<string, unknown>, dependsOn = ["app"]) =>
  resource(
    "Radius.Compute/containerImages",
    "web-image",
    { application: "[reference('app').id]", build },
    dependsOn
  );
const registrySecret = resource(
  "Radius.Security/secrets",
  "radius-ghcr-registry-creds",
  { data: { username: {}, password: {} } }
);

describe("radius-app-deploy run lifecycle", () => {
  it("publishes a deployable model, records the deploy stage, and keeps the source commit", () => {
    const w = (workspace = createStageWorkspace());
    const recorded = publishWithModelSkill(w);
    const dir = begin(w);
    writeModel(path.join(dir, "app.bicep"), stage3Template());

    const result = deploy(w, "check", dir);

    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).toContain(
      "Next: the model passes the Stage 3 checks and is published in .radius/."
    );
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(w.radius("app.bicep"), "utf8")).toContain("dbPassword");
    expect(w.head()).not.toBe(recorded);
    expect(readOrigin(w)).toMatchObject({
      sourceCommit: recorded,
      stage: "deploy"
    });
  });

  it("does not publish from begin, even when the model needs no change", () => {
    const w = (workspace = createStageWorkspace());
    publishModel(w, stage3Template());

    const result = deploy(w, "begin");

    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).toContain("Problems: none");
    expect(existsSync(w.radius("app.origin.json"))).toBe(false);
    expect(existsSync(stagingDir(result.stdout))).toBe(true);
  });

  it("aborts a run without writing anything", () => {
    const w = setup();
    const published = readFileSync(w.radius("app.bicep"), "utf8");
    const dir = begin(w);
    writeModel(path.join(dir, "app.bicep"), stage3Template());

    const result = deploy(w, "abort", dir);

    expect(result.status).toBe(0);
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(w.radius("app.bicep"), "utf8")).toBe(published);
  });

  it("refuses to begin without a published model", () => {
    workspace = createStageWorkspace();

    const result = deploy(workspace, "begin");

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      "Next: model and plan the app first, with radius-app-model and radius-app-plan."
    );
  });

  it.each([
    ["no command", []],
    ["check without a staging directory", ["check"]]
  ])("prints its usage for %s", (_name, args) => {
    const w = setup();

    const result = deploy(w, ...args);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Usage: node deploy.mjs begin");
  });
});

describe("radius-app-deploy check problems", () => {
  type Case = [
    name: string,
    start: ArmTemplate,
    after: ArmTemplate,
    expected: string,
    options?: StageWorkspaceOptions
  ];
  const webEnv = (env: Record<string, unknown>) =>
    stage3Template({ webContainer: { env } });
  const withoutDb = () => {
    const template = stage3Template();
    delete template.resources.db;
    return template;
  };
  const changedCondition = () => {
    const template = stage3Template();
    template.resources.db = { ...template.resources.db, condition: false };
    return template;
  };
  const withoutConnection = () => {
    const template = stage3Template();
    template.resources.web = { ...template.resources.web, dependsOn: ["app"] };
    return template;
  };
  const secretName = "[reference('db').properties.secrets.name]";
  const cache = resource("Radius.Data/redisCaches", "cache", {});
  const withConnection = (connections: Record<string, unknown>) => {
    const template = stage3Template();
    const web = template.resources.web.properties as {
      properties: Record<string, unknown>;
    };
    web.properties.connections = connections;
    return template;
  };

  const cases: Case[] = [
    [
      "a warning",
      stage1Template(),
      stage3Template(),
      "line 9, column 1: Warning BCP035",
      undefined
    ],
    [
      "a removed resource",
      stage1Template(),
      withoutDb(),
      "db was removed. Fix: restore it. Stage 3 removes no resources"
    ],
    [
      "an added resource that is not a secret",
      stage1Template(),
      stage3Template({
        extra: { cache: resource("Radius.Data/redisCaches", "cache", {}) }
      }),
      "cache (Radius.Data/redisCaches) was added. Fix: remove it. Stage 3 adds only secrets"
    ],
    [
      "a value that Stage 1 owns",
      stage1Template(),
      stage3Template({ db: { database: "orders" } }),
      'db: properties.database changed from "widgets" to "orders".'
    ],
    [
      "a property that Stage 1 did not write",
      stage1Template(),
      stage3Template({ db: { size: "large" } }),
      'db: properties.size was added as "large".'
    ],
    [
      "a changed deployment condition",
      stage1Template(),
      changedCondition(),
      "db: condition changed from nothing to false."
    ],
    [
      "a removed connection",
      stage1Template(),
      withoutConnection(),
      "Connection web -> db is gone."
    ],
    [
      "a new connection",
      stage1Template({
        extra: { cache: resource("Radius.Data/redisCaches", "cache", {}) }
      }),
      (() => {
        const template = stage3Template({
          extra: { cache: resource("Radius.Data/redisCaches", "cache", {}) }
        });
        template.resources.web = {
          ...template.resources.web,
          dependsOn: ["app", "db", "cache"]
        };
        return template;
      })(),
      "New connection web -> cache."
    ],
    [
      "a renamed admin login",
      stage1Template({ db: { username: "pgadmin" } }),
      stage3Template(),
      "db: the username was 'pgadmin' and is now 'myadmin'."
    ],
    [
      "a username that the provider rejects",
      stage1Template(),
      stage3Template({ db: { username: "admin" } }),
      "db: username 'admin' breaks the Azure rule:"
    ],
    [
      "a setting that reads a later variable",
      stage1Template(),
      webEnv({
        A_URL: { value: "http://$(B_HOST):3000" },
        B_HOST: { value: "db" }
      }),
      "web: env A_URL on web reads $(B_HOST), which the containers Recipe sets after it"
    ],
    [
      "a connection whose source is a secret name",
      stage1Template(),
      withConnection({ db: { source: secretName } }),
      "web: connection db has a Recipe secret name as its source"
    ],
    [
      "an address setting bound to a whole connection string",
      stage1Template(),
      webEnv({
        DB_HOST: {
          valueFrom: { secretKeyRef: { secretName, key: "connectionString" } }
        }
      }),
      "web: env DB_HOST on web names an address part, but it reads the whole value of the Recipe secret key 'connectionString'"
    ],
    [
      "an address setting that reads a whole connection string through another variable",
      stage1Template(),
      webEnv({
        DB_URL: { valueFrom: { secretKeyRef: { secretName, key: "url" } } },
        DB_HOST: { value: "$(DB_URL)" }
      }),
      "web: env DB_HOST on web names an address part, but it reads the whole value of the Recipe secret key 'url' through $(DB_URL)"
    ],
    [
      "a copy of the database username",
      stage1Template(),
      webEnv({ DB_USER: { value: "myadmin" } }),
      "web: env DB_USER on web repeats the username that db sets"
    ],
    [
      "an image build without platforms or a registry secret",
      stage1Template({
        extra: { webImage: image({ source: "git::https://x" }) }
      }),
      stage3Template({
        extra: { webImage: image({ source: "git::https://x" }) }
      }),
      "webImage: build.platforms is missing."
    ],
    [
      "an image build without the registry secret",
      stage1Template({
        extra: { webImage: image({ source: "git::https://x" }) }
      }),
      stage3Template({
        extra: {
          webImage: image({
            source: "git::https://x",
            platforms: ["linux/amd64"]
          })
        }
      }),
      "The model builds images but has no Radius.Security/secrets resource named 'radius-ghcr-registry-creds'."
    ],
    [
      "an image build that does not depend on the registry secret",
      stage1Template({
        extra: { webImage: image({ source: "git::https://x" }) }
      }),
      stage3Template({
        extra: {
          webImage: image({
            source: "git::https://x",
            platforms: ["linux/amd64"]
          }),
          registry: registrySecret
        }
      }),
      "webImage: does not depend on the radius-ghcr-registry-creds secret. Fix: add dependsOn: [registry]."
    ],
    [
      "a @secure() value on a property that is not sensitive",
      stage1Template(),
      stage3Template(),
      "db: password takes the @secure() parameter dbPassword, but Radius.Data/postgreSqlDatabases does not mark password sensitive",
      { sensitivePassword: false }
    ],
    [
      "a @secure() value on a type that the definitions do not have",
      stage1Template({ extra: { cache } }),
      stage3Template({
        extra: {
          cache: resource("Radius.Data/redisCaches", "cache", {
            password: "[parameters('cachePassword')]"
          })
        },
        parameters: { cachePassword: { type: "securestring" } }
      }),
      "cache: password takes the @secure() parameter cachePassword, but Radius.Data/redisCaches does not mark password sensitive"
    ],
    [
      "a local module",
      stage1Template(),
      stage3Template({
        extra: {
          shared: { type: "Microsoft.Resources/deployments", properties: {} }
        }
      }),
      "shared is a Bicep module. Local Bicep modules are not supported."
    ]
  ];

  it.each(cases)("reports %s", (_name, start, after, expected, options) => {
    const w = setup(start, options);
    const published = readFileSync(w.radius("app.bicep"), "utf8");
    const dir = begin(w);
    writeModel(
      path.join(dir, "app.bicep"),
      after,
      expected.includes("BCP035") ? [CREDENTIAL_WARNING] : []
    );

    const result = deploy(w, "check", dir);

    expect(result.status, result.stdout).toBe(1);
    expect(problemsOf(result.stdout).join("\n")).toContain(expected);
    expect(readFileSync(w.radius("app.bicep"), "utf8")).toBe(published);
    expect(existsSync(w.radius("app.origin.json"))).toBe(false);
  });

  it("reports a suppressed security rule", () => {
    const w = setup();
    const dir = begin(w);
    writeModel(
      path.join(dir, "app.bicep"),
      stage3Template(),
      [],
      "#disable-next-line outputs-should-not-contain-secrets\noutput token string = 'x'\n"
    );

    const result = deploy(w, "check", dir);

    expect(result.status).toBe(1);
    expect(problemsOf(result.stdout)).toContain(
      "app.bicep line 3: #disable-next-line suppresses the Bicep security rule outputs-should-not-contain-secrets. Fix: remove the directive, then fix what the rule reports; a Radius model cannot turn off or suppress a Bicep security rule."
    );
    expect(existsSync(w.radius("app.origin.json"))).toBe(false);
  });

  it("accepts a @secure() value in the data of a secret", () => {
    const w = setup();
    const dir = begin(w);
    writeModel(
      path.join(dir, "app.bicep"),
      stage3Template({
        extra: {
          dbSecret: resource("Radius.Security/secrets", "db-secret", {
            data: { password: { value: "[parameters('secretPassword')]" } }
          })
        },
        parameters: { secretPassword: { type: "securestring" } }
      })
    );

    const result = deploy(w, "check", dir);

    expect(result.status, result.stdout).toBe(0);
  });

  it("reports an edited start model", () => {
    const w = setup();
    const dir = begin(w);
    writeModel(path.join(dir, "app.bicep"), stage3Template());
    writeModel(path.join(dir, "start.bicep"), stage3Template());

    const result = deploy(w, "check", dir);

    expect(result.status).toBe(1);
    expect(problemsOf(result.stdout)).toContain(
      "start.bicep is not the model that this run started from, so the check cannot compare the model with it. Fix: do not edit start.bicep; abort this run, then begin a new one."
    );
  });
});

describe("radius-app-deploy on captured Bicep output", () => {
  function beginProblems(w: StageWorkspace): string[] {
    const result = deploy(w, "begin");
    expect(result.status, result.stdout).toBe(1);
    return problemsOf(result.stdout);
  }

  it("reports a Recipe secret name as the source of a connection to a copy-loop item", () => {
    const w = setup(capturedTemplate("looped-connection-source"));

    const problems = beginProblems(w);

    for (const symbol of ["literalIndex", "parameterIndex"])
      expect(problems).toContainEqual(
        expect.stringContaining(
          `${symbol}: connection cache has a Recipe secret name as its source`
        )
      );
  });

  it("reports the setting that repeats a variable's username, not the one that reads the variable", () => {
    const w = setup(capturedTemplate("username-copy"));

    const problems = beginProblems(w);

    expect(
      problems.filter((problem) => problem.includes("repeats the username"))
    ).toEqual([
      expect.stringContaining(
        "web: env ORDER_QUEUE_USERNAME on web repeats the username that rabbitmq sets"
      )
    ]);
  });

  it("reports a removed connection to a copy-loop item", () => {
    const start = capturedTemplate("looped-connection-source");
    const w = setup(start);
    const dir = begin(w);
    const after = structuredClone(start);
    delete after.resources.literalIndex.dependsOn;
    writeModel(path.join(dir, "app.bicep"), after);

    const result = deploy(w, "check", dir);

    expect(problemsOf(result.stdout)).toContain(
      "Connection literal-index -> caches[0] is gone. Fix: keep a reference, a connection, or dependsOn for it."
    );
  });
});

describe("radius-app-deploy lookups", () => {
  const LEGACY_PACK_URL = PACK_URL.replace(
    "azure-aks/azure-aks.bicep",
    "azure/aks-recipepack.bicep"
  );
  // A defaults.yaml that pins each of `packs`, in order, at PACK_REF.
  const defaults = (packs: readonly string[]) =>
    `recipePacks:\n${packs.map((name) => `  - name: ${name}\n    repo: github.com/radius-project/resource-types-contrib\n    ref: ${PACK_REF}\n`).join("")}`;

  it.each(["radius-app-model", "radius-app-deploy"])(
    "lists and describes the pinned Radius types through %s/scripts/types.mjs",
    (skill) => {
      const w = setup();
      const types = path.join(w.skillsRoot, skill, "scripts", "types.mjs");

      const list = w.runScript(types);
      const card = w.runScript(types, "Radius.Data/postgreSqlDatabases");

      expect(list.status, list.stdout).toBe(0);
      expect(list.stdout).toContain(
        "Radius resource types in br:biceptypes.azurecr.io/radius:0.60:"
      );
      expect(list.stdout).toContain("  Radius.Data/postgreSqlDatabases@");
      expect(card.status, card.stdout).toBe(0);
      expect(card.stdout).toContain(
        "password: string (sensitive) - The password."
      );
    }
  );

  it.each([
    ["the azure-aks pack", ["azure-aks"], PACK_URL],
    [
      "the azure pack that Radius 0.60 and 0.61 pin",
      ["azure"],
      LEGACY_PACK_URL
    ],
    [
      "the azure-aks pack when both are pinned",
      ["azure", "azure-aks"],
      PACK_URL
    ]
  ])("prints the Recipe from %s through recipe.mjs", (_name, packs, url) => {
    const w = setup(stage1Template(), {
      fetchResponses: { [DEFAULTS_URL]: defaults(packs), [url]: DEFAULT_PACK }
    });

    const result = w.runScript(
      path.join(w.skillsRoot, "radius-app-deploy", "scripts", "recipe.mjs"),
      "--provider",
      "azure",
      "Radius.Data/postgreSqlDatabases"
    );

    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).toContain("'Radius.Data/postgreSqlDatabases': {");
  });
});
