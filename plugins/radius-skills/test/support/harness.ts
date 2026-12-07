// Runs the shipped Radius modeling stage scripts as subprocesses against a
// throwaway git checkout, with fake `rad` and `bicep` binaries and a fake
// fetch (see fake-tools.mjs). Tests talk to the skills only through their
// command lines and the files in .radius/, as the Canvas does.

import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assembleSkills } from "../../assemble.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_TOOLS = path.join(HERE, "fake-tools.mjs");

export const STAGE_SCRIPTS = {
  "radius-app-model": "model.mjs",
  "radius-app-plan": "plan.mjs",
  "radius-app-deploy": "deploy.mjs"
} as const;
export type StageSkill = keyof typeof STAGE_SCRIPTS;

export const RAD_COMMIT = "1".repeat(40);
export const PACK_REF = "2".repeat(40);
export const RADIUS_PIN = "br:biceptypes.azurecr.io/radius:0.60";
export const API = "@2025-08-01-preview";
export const DEFAULTS_URL = `https://raw.githubusercontent.com/radius-project/radius/${RAD_COMMIT}/deploy/manifest/defaults.yaml`;
export const PACK_URL = `https://raw.githubusercontent.com/radius-project/resource-types-contrib/${PACK_REF}/recipe-packs/azure-aks/azure-aks.bicep`;
// The type definitions that Radius generates at the commit of the fake rad.
export const TYPES_ROOT_URL = `https://raw.githubusercontent.com/radius-project/radius/${RAD_COMMIT}/hack/bicep-types-radius/generated`;
export const TYPES_FILE = "radius/radius.fake/2025-08-01-preview/types.json";
export const TYPES_INDEX_URL = `${TYPES_ROOT_URL}/index.json`;
export const TYPES_FILE_URL = `${TYPES_ROOT_URL}/${TYPES_FILE}`;

export const DEFAULTS_YAML = `recipePacks:
  - name: azure-aks
    repo: github.com/radius-project/resource-types-contrib
    ref: ${PACK_REF}
`;

/** A Recipe pack source with a Recipe for each of `types`. */
export function recipePack(types: readonly string[]): string {
  return [
    "resource pack 'Radius.Core/recipePacks@2025-08-01-preview' = {",
    "  name: 'azure-aks'",
    "  properties: {",
    "    recipes: {",
    ...types.flatMap((type) => [`      '${type}': {`, "      }"]),
    "    }",
    "  }",
    "}"
  ].join("\n");
}

export const DEFAULT_PACK = recipePack([
  "Radius.Compute/containers",
  "Radius.Compute/containerImages",
  "Radius.Data/postgreSqlDatabases",
  "Radius.Security/secrets"
]);

export interface StageRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface StageWorkspace {
  root: string;
  app: string;
  // The folder that holds the three skill folders.
  skillsRoot: string;
  home: string;
  env: NodeJS.ProcessEnv;
  run(skill: StageSkill, ...args: string[]): StageRun;
  runScript(script: string, ...args: string[]): StageRun;
  git(...args: string[]): string;
  head(): string;
  radius(...segments: string[]): string;
  // A path in the cache of generated Radius type definitions.
  typesCache(...segments: string[]): string;
  cleanup(): void;
}

export interface StageWorkspaceOptions {
  // Where the skills are: a built extension, or by default a copy in the
  // workspace that assembleSkills makes, as both plugin builds do.
  skillsRoot?: string;
  // Fake fetch answers, by URL. They replace the defaults for the Recipe pack
  // and add to or replace the type definitions.
  fetchResponses?: FetchResponses;
  // Whether the type definitions mark the database password sensitive.
  sensitivePassword?: boolean;
}

// A response that sets headers or a body size, a request that fails, or a
// redirect to another URL.
export type FetchAnswer =
  | {
      status?: number;
      headers?: Record<string, string>;
      size?: number;
      error?: undefined;
      redirect?: undefined;
    }
  | { error: "timeout" | "network" }
  | { redirect: string };

// A body, an HTTP status, a response, or a list of them that one process gets
// in order.
export type FetchResponses = Record<
  string,
  string | number | FetchAnswer | ReadonlyArray<string | number | FetchAnswer>
>;

/** Fake fetch answers that serve the generated type definitions at RAD_COMMIT. */
export function radiusTypeDefinitions(
  sensitivePassword = true
): FetchResponses {
  const string = { $type: "StringType" };
  return {
    [TYPES_INDEX_URL]: JSON.stringify({
      resources: {
        [`Radius.Compute/containers${API}`]: { $ref: `${TYPES_FILE}#/1` },
        [`Radius.Data/postgreSqlDatabases${API}`]: { $ref: `${TYPES_FILE}#/5` },
        [`Radius.Security/secrets${API}`]: { $ref: `${TYPES_FILE}#/8` }
      }
    }),
    [TYPES_FILE_URL]: JSON.stringify([
      string,
      {
        $type: "ResourceType",
        name: `Radius.Compute/containers${API}`,
        body: { $ref: "#/2" }
      },
      {
        $type: "ObjectType",
        properties: {
          name: { type: { $ref: "#/0" }, flags: 1 },
          properties: { type: { $ref: "#/3" }, flags: 1 }
        }
      },
      {
        $type: "ObjectType",
        properties: {
          application: {
            type: { $ref: "#/0" },
            flags: 0,
            description: "(Optional) The application ID."
          }
        }
      },
      { $type: "StringType", sensitive: true },
      {
        $type: "ResourceType",
        name: `Radius.Data/postgreSqlDatabases${API}`,
        body: { $ref: "#/6" }
      },
      {
        $type: "ObjectType",
        properties: {
          name: { type: { $ref: "#/0" }, flags: 1 },
          properties: { type: { $ref: "#/7" }, flags: 1 }
        }
      },
      {
        $type: "ObjectType",
        properties: {
          database: { type: { $ref: "#/0" }, flags: 1 },
          username: { type: { $ref: "#/0" } },
          password: {
            type: { $ref: sensitivePassword ? "#/4" : "#/0" },
            description: "(Optional) The password."
          },
          host: {
            type: { $ref: "#/0" },
            flags: 2,
            description: "(Read Only) The host name."
          },
          initialSchema: {
            type: { $ref: "#/0" },
            flags: 4,
            description: "SQL that runs once, when the database is created."
          }
        }
      },
      // Radius.Security/secrets as Radius generates it: `data` is a map of
      // objects whose `value` is a sensitive string.
      {
        $type: "ResourceType",
        name: `Radius.Security/secrets${API}`,
        body: { $ref: "#/9" }
      },
      {
        $type: "ObjectType",
        properties: {
          name: { type: { $ref: "#/0" }, flags: 17 },
          properties: { type: { $ref: "#/10" }, flags: 1 }
        }
      },
      {
        $type: "ObjectType",
        name: "secretsProperties",
        properties: {
          data: {
            type: { $ref: "#/11" },
            flags: 1,
            description: "(Required) Map of secret data."
          }
        }
      },
      {
        $type: "ObjectType",
        name: "data",
        additionalProperties: { $ref: "#/12" },
        properties: {}
      },
      {
        $type: "ObjectType",
        name: "dataAdditionalProperties",
        properties: {
          encoding: { type: { $ref: "#/13" }, flags: 0 },
          value: {
            type: { $ref: "#/4" },
            flags: 1,
            description:
              "(Required) The string value of the secret unless encoding is set to 'base64'."
          }
        }
      },
      {
        $type: "UnionType",
        elements: [{ $ref: "#/14" }, { $ref: "#/15" }]
      },
      { $type: "StringLiteralType", value: "string" },
      { $type: "StringLiteralType", value: "base64" }
    ])
  };
}

// Links Node under a tool's name, so fake-tools.mjs answers as that tool.
function linkTool(bin: string, name: string): string {
  const windows = process.platform === "win32";
  const target = path.join(bin, windows ? `${name}.exe` : name);
  if (!windows) {
    symlinkSync(process.execPath, target);
    return target;
  }
  try {
    linkSync(process.execPath, target);
  } catch {
    copyFileSync(process.execPath, target);
  }
  return target;
}

export function createStageWorkspace(
  options: StageWorkspaceOptions = {}
): StageWorkspace {
  // The scripts print real paths, so the workspace uses one too.
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "radius-stage-skills-"))
  );
  const app = path.join(root, "app");
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  for (const dir of [app, home, bin]) mkdirSync(dir);
  let skillsRoot = options.skillsRoot;
  if (!skillsRoot) {
    skillsRoot = path.join(root, "skills");
    assembleSkills(skillsRoot);
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    RADIUS_RAD_BINARY: linkTool(bin, "rad"),
    BICEP: linkTool(bin, "bicep"),
    NODE_OPTIONS: `--import=${pathToFileURL(FAKE_TOOLS).href}`,
    FAKE_RAD_COMMIT: RAD_COMMIT,
    FAKE_FETCH_RESPONSES: JSON.stringify({
      ...radiusTypeDefinitions(options.sensitivePassword),
      ...(options.fetchResponses ?? {
        [DEFAULTS_URL]: DEFAULTS_YAML,
        [PACK_URL]: DEFAULT_PACK
      })
    }),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0"
  };
  delete env.RADIUS_MODELING_ALLOW_EDGE;

  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        app,
        "-c",
        "user.name=Radius Test",
        "-c",
        "user.email=radius@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args
      ],
      { encoding: "utf8", env }
    ).trim();
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/acme/widgets.git");
  writeFileSync(path.join(app, "Dockerfile"), "FROM scratch\n");
  mkdirSync(path.join(app, "src"));
  writeFileSync(
    path.join(app, "src", "server.js"),
    "const port = 3000;\nlisten(port);\nconnect(process.env.DB_HOST);\n"
  );
  writeFileSync(path.join(app, "src", "db.js"), "export const db = 'pg';\n");
  git("add", "-A");
  git("commit", "-q", "-m", "app");

  const runScript = (script: string, ...args: string[]): StageRun => {
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd: app,
      env,
      encoding: "utf8",
      timeout: 60_000
    });
    if (result.error) throw result.error;
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr
    };
  };

  return {
    root,
    app,
    skillsRoot,
    home,
    env,
    run: (skill, ...args) =>
      runScript(
        path.join(skillsRoot, skill, "scripts", STAGE_SCRIPTS[skill]),
        ...args
      ),
    runScript,
    git,
    head: () => git("rev-parse", "HEAD"),
    radius: (...segments) => path.join(app, ".radius", ...segments),
    typesCache: (...segments) =>
      path.join(
        home,
        ".radius",
        "ai-extensions",
        "cache",
        "radius-resource-types",
        "v1",
        ...segments
      ),
    cleanup: () =>
      rmSync(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100
      })
  };
}

/** The staging directory that a `begin` printed. */
export function stagingDir(output: string): string {
  const match = /^Staging directory: (.+)$/mu.exec(output);
  if (!match) throw new Error(`No staging directory in:\n${output}`);
  return match[1].trim();
}

/** The numbered problems that a check printed. */
export function problemsOf(output: string): string[] {
  const block = /^Problems:\n((?: {2}\d+\. .*\n?)+)/mu.exec(output)?.[1];
  return (block ?? "")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.replace(/^ {2}\d+\. /u, ""));
}

export type ArmTemplate = {
  languageVersion?: string;
  parameters?: Record<string, unknown>;
  variables?: Record<string, unknown>;
  resources: Record<string, Record<string, unknown>>;
};

/** Bicep text that the fake Bicep compiles to `template` with `diagnostics`. */
export function bicepSource(
  template: ArmTemplate,
  diagnostics: readonly string[] = [],
  body = ""
): string {
  return `extension radius\n// fake-bicep ${JSON.stringify({ template, diagnostics })}\n${body}`;
}

export function writeModel(
  file: string,
  template: ArmTemplate,
  diagnostics: readonly string[] = [],
  body = ""
): void {
  writeFileSync(file, bicepSource(template, diagnostics, body));
}

// The BCP035 warning that Bicep 0.42.1 and 0.44.1 print for a model without
// credentials, after the file path.
export const CREDENTIAL_WARNING =
  '(9,1) : Warning BCP035: The specified "object" declaration is missing the following required properties: "password", "username". If this is a resource type definition inaccuracy, report it using https://aka.ms/bicep-type-issues. [https://aka.ms/bicep/core-diagnostics#BCP035]';

export function resource(
  type: string,
  name: string,
  properties: Record<string, unknown>,
  dependsOn: string[] = ["app"]
): Record<string, unknown> {
  return {
    type: `${type}${API}`,
    properties: { name, properties },
    dependsOn
  };
}

/** A Stage 1 model: a container that uses a PostgreSQL database. */
export function stage1Template(
  overrides: {
    web?: Record<string, unknown>;
    db?: Record<string, unknown>;
    extra?: Record<string, Record<string, unknown>>;
  } = {}
): ArmTemplate {
  return {
    languageVersion: "2.0",
    resources: {
      app: {
        type: `Radius.Core/applications${API}`,
        properties: { name: "widgets", properties: {} }
      },
      db: resource("Radius.Data/postgreSqlDatabases", "db", {
        application: "[reference('app').id]",
        database: "widgets",
        codeReference: "src/db.js#L1",
        ...overrides.db
      }),
      web: resource(
        "Radius.Compute/containers",
        "web",
        {
          application: "[reference('app').id]",
          containers: {
            web: {
              image: "ghcr.io/acme/web:1.0",
              ports: { http: { containerPort: 3000 } }
            }
          },
          codeReference: "src/server.js#L2",
          ...overrides.web
        },
        ["app", "db"]
      ),
      ...overrides.extra
    }
  };
}

/** The Stage 3 version of stage1Template: credentials and wiring added. */
export function stage3Template(
  overrides: {
    webContainer?: Record<string, unknown>;
    db?: Record<string, unknown>;
    extra?: Record<string, Record<string, unknown>>;
    parameters?: Record<string, unknown>;
  } = {}
): ArmTemplate {
  const base = stage1Template({
    db: {
      username: "myadmin",
      password: "[parameters('dbPassword')]",
      ...overrides.db
    },
    extra: overrides.extra
  });
  const web = base.resources.web.properties as {
    properties: { containers: { web: Record<string, unknown> } };
  };
  web.properties.containers.web = {
    ...web.properties.containers.web,
    env: { DB_HOST: { value: "[reference('db').properties.host]" } },
    ...overrides.webContainer
  };
  return {
    ...base,
    parameters: {
      dbPassword: { type: "securestring" },
      ...overrides.parameters
    }
  };
}

/** Publishes `template` as the model in .radius/, with a pinned bicepconfig.json, and commits it. */
export function publishModel(
  workspace: StageWorkspace,
  template: ArmTemplate,
  diagnostics: readonly string[] = []
): void {
  mkdirSync(workspace.radius(), { recursive: true });
  writeModel(workspace.radius("app.bicep"), template, diagnostics);
  writeFileSync(
    workspace.radius("bicepconfig.json"),
    `${JSON.stringify(
      {
        experimentalFeaturesEnabled: { extensibility: true },
        extensions: { radius: RADIUS_PIN }
      },
      null,
      2
    )}\n`
  );
  workspace.git("add", "-A");
  workspace.git("commit", "-q", "-m", "model");
}

export function readOrigin(workspace: StageWorkspace): Record<string, unknown> {
  return JSON.parse(
    readFileSync(workspace.radius("app.origin.json"), "utf8")
  ) as Record<string, unknown>;
}

/** The compiled template of the captured Bicep output in test/fixtures/`name`. */
export function capturedTemplate(name: string): ArmTemplate {
  const file = path.join(HERE, "..", "fixtures", name, "compiled.json");
  const template: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (
    typeof template !== "object" ||
    template === null ||
    !("resources" in template)
  )
    throw new Error(`${file} is not a compiled ARM template.`);
  // The resources object is checked above; the tests read only that.
  return template as ArmTemplate;
}

/** The SARIF that Bicep printed on stderr for test/fixtures/`name`/app.bicep. */
export function capturedDiagnostics(name: string): string {
  return readFileSync(
    path.join(HERE, "..", "fixtures", name, "diagnostics.sarif.json"),
    "utf8"
  );
}

/**
 * Publishes stage1Template with radius-app-model, as a real Stage 1 run does,
 * and commits it, so HEAD moves past the commit that the origin record names.
 * Returns the recorded commit.
 */
export function publishWithModelSkill(workspace: StageWorkspace): string {
  const recorded = workspace.head();
  const dir = stagingDir(workspace.run("radius-app-model", "begin").stdout);
  writeModel(path.join(dir, "app.bicep"), stage1Template(), [
    CREDENTIAL_WARNING
  ]);
  const check = workspace.run("radius-app-model", "check", dir);
  if (check.status !== 0)
    throw new Error(`radius-app-model did not publish:\n${check.stdout}`);
  workspace.git("commit", "-qm", "model");
  return recorded;
}
