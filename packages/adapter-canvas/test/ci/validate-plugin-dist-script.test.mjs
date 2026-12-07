import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const SCRIPTS = [
  "plugins.mjs",
  "module-entry.mjs",
  "validate-plugin-dist.mjs"
].map((name) => [
  name,
  fileURLToPath(new URL(`../../../../scripts/${name}`, import.meta.url))
]);
// validate-plugin-dist.mjs imports the skill folder check from radius-skills.
const SKILL_CHECK_MODULES = ["assemble.mjs", "layout.mjs"].map((name) => [
  name,
  fileURLToPath(
    new URL(`../../../../plugins/radius-skills/${name}`, import.meta.url)
  )
]);
const temporaryRepositories = [];
const SOURCE = "a".repeat(40);
const OTHER_SOURCE = "b".repeat(40);
const MANIFEST_SCHEMA =
  "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
const CANVAS_ENTRY_POINT = "com.github.copilot/extensions/radius/extension.mjs";
const schemaFetchResponses = new Map();
let manifestSchemaResponse;
const SCHEMA_FETCH_PRELOAD = [
  "globalThis.fetch = async (url) => {",
  "  if (url !== process.env.RADIUS_TEST_SCHEMA_URL) {",
  '    throw new Error("unexpected schema URL: " + url);',
  "  }",
  "  if (process.env.RADIUS_TEST_SCHEMA_ERROR !== undefined) {",
  "    throw new Error(process.env.RADIUS_TEST_SCHEMA_ERROR);",
  "  }",
  "  return new Response(process.env.RADIUS_TEST_SCHEMA_BODY, {",
  "    status: Number(process.env.RADIUS_TEST_SCHEMA_STATUS)",
  "  });",
  "};",
  ""
].join("\n");

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function configureSchemaFetch(
  root,
  { body = manifestSchemaResponse, status = 200, error } = {}
) {
  if (body === undefined) throw new Error("schema response is not initialized");
  schemaFetchResponses.set(root, { body, status, error });
}

function repository({
  pluginName = "radius",
  packageJson = {},
  manifest = {},
  readme = "Radius\n"
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "radius-dist-"));
  temporaryRepositories.push(root);
  const plugin = join(root, "plugins", pluginName);
  const extension = join(root, "extensions", pluginName);
  const dist = join(root, ".artifacts", pluginName);
  mkdirSync(join(root, "scripts"));
  mkdirSync(plugin, { recursive: true });
  mkdirSync(extension, { recursive: true });
  mkdirSync(join(dist, "skills"), { recursive: true });
  for (const [name, source] of SCRIPTS) {
    copyFileSync(source, join(root, "scripts", name));
  }
  mkdirSync(join(root, "plugins", "radius-skills"), { recursive: true });
  for (const [name, source] of SKILL_CHECK_MODULES) {
    copyFileSync(source, join(root, "plugins", "radius-skills", name));
  }
  writeFileSync(join(root, "schema-fetch.mjs"), SCHEMA_FETCH_PRELOAD);
  configureSchemaFetch(root);

  writeJson(join(extension, "package.json"), {
    name: pluginName,
    version: "1.2.0",
    scripts: { "test:artifact": "echo tested" }
  });
  // The source manifest decides whether the plugin is a Canvas plugin, so it
  // carries the same keywords as the built one.
  writeJson(join(plugin, "plugin.json"), {
    name: pluginName,
    version: "1.2.0",
    ...(manifest.keywords === undefined ? {} : { keywords: manifest.keywords })
  });
  writeFileSync(join(plugin, "README.md"), "Radius source\n");
  writeJson(join(dist, "package.json"), {
    name: pluginName,
    version: "1.2.0",
    main: "extension.mjs",
    radiusSourceRef: SOURCE,
    ...packageJson
  });
  writeJson(join(dist, "plugin.json"), {
    $schema: MANIFEST_SCHEMA,
    name: pluginName,
    version: "1.2.0",
    ...manifest
  });
  // Claude Code reads a plugin's manifest from .claude-plugin/plugin.json,
  // which the build writes from plugin.json without $schema.
  mkdirSync(join(dist, ".claude-plugin"));
  writeJson(join(dist, ".claude-plugin", "plugin.json"), {
    name: pluginName,
    version: "1.2.0",
    ...manifest
  });
  writeFileSync(join(dist, "README.md"), readme);
  writeFileSync(join(dist, "LICENSE"), "Apache License\n");
  writeFileSync(join(dist, "extension.mjs"), "export {};\n");
  return { root, dist };
}

function canvasDist(dist) {
  rmSync(join(dist, ".claude-plugin"), { recursive: true });
  mkdirSync(join(dist, "workflows"));
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(join(dist, "assets", "preview.png"), "png\n");
  mkdirSync(join(dist, "com.github.copilot", "extensions", "radius"), {
    recursive: true
  });
  writeFileSync(join(dist, ...CANVAS_ENTRY_POINT.split("/")), "export {};\n");
  rmSync(join(dist, "extension.mjs"));
}

function canvasRepository(manifest = {}, packageJson = {}) {
  const created = repository({
    packageJson: { main: CANVAS_ENTRY_POINT, ...packageJson },
    manifest: {
      keywords: ["radius", "canvas"],
      extensions: {
        "com.github.copilot": { logo: "assets/preview.png" }
      },
      ...manifest
    }
  });
  canvasDist(created.dist);
  return created;
}

function run(root, ...args) {
  const pluginArgs = args.includes("--plugin") ? [] : ["--plugin", "radius"];
  const schemaResponse = schemaFetchResponses.get(root);
  if (schemaResponse === undefined) {
    throw new Error(`schema response is not configured for ${root}`);
  }
  const env = {
    ...process.env,
    RADIUS_TEST_SCHEMA_URL: MANIFEST_SCHEMA,
    RADIUS_TEST_SCHEMA_BODY: schemaResponse.body,
    RADIUS_TEST_SCHEMA_STATUS: String(schemaResponse.status)
  };
  if (schemaResponse.error !== undefined) {
    env.RADIUS_TEST_SCHEMA_ERROR = schemaResponse.error;
  }
  const result = spawnSync(
    process.execPath,
    [
      `--import=${pathToFileURL(join(root, "schema-fetch.mjs")).href}`,
      join(root, "scripts", "validate-plugin-dist.mjs"),
      ...pluginArgs,
      ...args
    ],
    { cwd: root, encoding: "utf8", env }
  );
  return {
    status: result.status,
    stdout: result.stdout.trim(),
    stderr: result.stderr
  };
}

beforeAll(async () => {
  const response = await fetch(MANIFEST_SCHEMA, {
    headers: { accept: "application/schema+json, application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000)
  });
  if (!response.ok) {
    throw new Error(`schema request failed with HTTP ${response.status}`);
  }
  manifestSchemaResponse = await response.text();
}, 15_000);

afterEach(() => {
  while (temporaryRepositories.length > 0) {
    const root = temporaryRepositories.pop();
    schemaFetchResponses.delete(root);
    rmSync(root, { recursive: true, force: true });
  }
});

describe("scripts/validate-plugin-dist.mjs", () => {
  it("accepts a complete manifest-driven plugin dist", () => {
    const { root } = repository({
      manifest: {
        description: "Model and deploy applications",
        author: {
          name: "Microsoft",
          email: "radius@example.com",
          url: "https://example.com/radius"
        },
        homepage: "https://radapp.io",
        repository: "https://github.com/radius-project/ai-extensions",
        license: "Apache-2.0",
        keywords: ["radius", "deploy"]
      }
    });

    expect(run(root, "--version", "1.2.0", "--source", SOURCE)).toMatchObject({
      status: 0,
      stdout: "radius@1.2.0"
    });
  });

  it.each([
    ["a network failure", { error: "offline" }, "could not be fetched"],
    ["an HTTP failure", { status: 503 }, "failed with HTTP 503"],
    ["malformed JSON", { body: "{broken" }, "not readable JSON"],
    ["non-object JSON", { body: "null" }, "must be a JSON object"]
  ])(
    "fails closed when the schema response has %s",
    (_label, response, message) => {
      const { root } = repository();
      configureSchemaFetch(root, response);

      const result = run(root);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
    }
  );

  it("rejects a schema response with an unexpected identity", () => {
    const { root } = repository();
    const schema = JSON.parse(manifestSchemaResponse);
    schema.$id = "https://example.com/plugin.schema.json";
    configureSchemaFetch(root, { body: JSON.stringify(schema) });

    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("unexpected $id");
  });

  it.each([
    ["package name", { packageJson: { name: "other" } }, "both be named"],
    ["manifest version", { manifest: { version: "1.1.0" } }, "same semver"],
    ["invalid version", { packageJson: { version: "next" } }, "same semver"],
    ["empty README", { readme: "" }, "must not be empty"]
  ])("rejects an invalid %s", (_label, options, message) => {
    const result = run(repository(options).root);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });

  it("requires a Claude Code manifest in a plugin without the canvas keyword", () => {
    const { root, dist } = repository();
    rmSync(join(dist, ".claude-plugin"), { recursive: true });

    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      ".claude-plugin/plugin.json does not exist"
    );
  });

  it("accepts a Claude Code manifest with other formatting and key order", () => {
    const { root, dist } = repository({ manifest: { license: "Apache-2.0" } });
    writeFileSync(
      join(dist, ".claude-plugin", "plugin.json"),
      '{"license":"Apache-2.0","version":"1.2.0","name":"radius"}'
    );

    expect(run(root)).toMatchObject({ status: 0, stdout: "radius@1.2.0" });
  });

  it.each([
    [
      "keeps $schema",
      { $schema: MANIFEST_SCHEMA, name: "radius", version: "1.2.0" }
    ],
    ["has another version", { name: "radius", version: "1.1.0" }],
    [
      "adds a field",
      { name: "radius", version: "1.2.0", description: "Radius" }
    ]
  ])("rejects a Claude Code manifest that %s", (_label, claudeManifest) => {
    const { root, dist } = repository();
    writeJson(join(dist, ".claude-plugin", "plugin.json"), claudeManifest);

    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      ".claude-plugin/plugin.json must equal plugin.json without $schema"
    );
  });

  it("rejects another file beside the Claude Code manifest", () => {
    const { root, dist } = repository();
    writeFileSync(join(dist, ".claude-plugin", "marketplace.json"), "{}\n");

    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      ".claude-plugin must contain only plugin.json, not marketplace.json"
    );
  });

  it("requires the first-party license", () => {
    const { root, dist } = repository();
    rmSync(join(dist, "LICENSE"));

    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("LICENSE does not exist");
  });

  it("rejects a version other than the one the workflow selected", () => {
    const result = run(repository().root, "--version", "1.3.0");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("expected 1.3.0");
  });

  it.each([
    ["a missing source ref", undefined, "must carry a full"],
    ["a mutable source ref", "main", "must carry a full"],
    ["an uppercase source ref", SOURCE.toUpperCase(), "must carry a full"]
  ])("rejects %s", (_label, radiusSourceRef, message) => {
    const result = run(repository({ packageJson: { radiusSourceRef } }).root);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });

  it("rejects a source ref other than the commit the workflow selected", () => {
    const result = run(repository().root, "--source", OTHER_SOURCE);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`expected ${OTHER_SOURCE}`);
  });

  it("rejects a mutable expected source ref", () => {
    const result = run(repository().root, "--source", "main");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--source must be a full lowercase");
  });

  it.each([
    ["workflows", "workflows"],
    ["com.github.copilot", "com.github.copilot/extensions/radius"]
  ])("rejects %s in a plugin without the canvas keyword", (component, path) => {
    const { root, dist } = repository();
    mkdirSync(join(dist, ...path.split("/")), { recursive: true });

    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `${component} belongs only in a plugin keyworded "canvas"`
    );
  });

  it.each([
    [
      "a package import",
      'import { parse } from "yaml";\n',
      'skills/demo: scripts/run.mjs imports "yaml", which is not a node: built-in or a relative file'
    ],
    [
      "a relative import outside the skill folder",
      'import "../../../shared/common.mjs";\n',
      'skills/demo: scripts/run.mjs imports "../../../shared/common.mjs", which is not a file in the skill folder'
    ]
  ])("rejects a skill folder with %s", (_label, source, message) => {
    const { root, dist } = repository();
    mkdirSync(join(dist, "skills", "demo", "scripts"), { recursive: true });
    writeFileSync(join(dist, "skills", "demo", "SKILL.md"), "# Demo\n");
    writeFileSync(join(dist, "skills", "demo", "scripts", "run.mjs"), source);

    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a skill folder cannot run on its own");
    expect(result.stderr).toContain(message);
  });

  it("accepts a skill folder whose scripts import only built-ins and its own files", () => {
    const { root, dist } = repository();
    const scripts = join(dist, "skills", "demo", "scripts");
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(dist, "skills", "demo", "SKILL.md"), "# Demo\n");
    writeFileSync(
      join(scripts, "run.mjs"),
      'import { readFileSync } from "node:fs";\nimport "./common.mjs";\n'
    );
    writeFileSync(join(scripts, "common.mjs"), "export {};\n");

    expect(run(root)).toMatchObject({ status: 0, stdout: "radius@1.2.0" });
  });

  it.each([
    ["the dist manifest", { keywords: ["radius"] }, ["radius", "canvas"]],
    ["the source manifest", { keywords: ["radius", "canvas"] }, ["radius"]]
  ])(
    "rejects a canvas keyword missing from %s",
    (_label, manifest, sourceKeywords) => {
      const { root } = repository({ manifest });
      writeJson(join(root, "plugins", "radius", "plugin.json"), {
        name: "radius",
        version: "1.2.0",
        keywords: sourceKeywords
      });

      const result = run(root);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        'the "canvas" keyword, but plugins/radius/plugin.json'
      );
    }
  );

  it.each([
    [
      "missing main",
      { packageJson: { main: "missing.mjs" } },
      "does not exist"
    ],
    ["escaping main", { packageJson: { main: "../outside.mjs" } }, "escapes"]
  ])("rejects %s", (_label, options, message) => {
    const result = run(repository(options).root);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });

  // Agent Plugins 1.0.0 discovers skills from the fixed skills/ directory, so a
  // dist that ships none is unusable no matter what the manifest says.
  it("requires the fixed skills directory", () => {
    const { root, dist } = repository();
    rmSync(join(dist, "skills"), { recursive: true });

    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("skills does not exist");
  });

  // Awesome Copilot's listing gate rejects a SKILL.md over 500 lines, counting
  // "\n"-separated segments, so a file ending in a newline counts one extra.
  it("accepts a SKILL.md at the Agent Skills line limit", () => {
    const { root, dist } = repository();
    mkdirSync(join(dist, "skills", "model"));
    writeFileSync(join(dist, "skills", "model", "SKILL.md"), "x\n".repeat(499));
    writeFileSync(join(dist, "skills", "README.md"), "Not a skill\n");

    expect(run(root)).toMatchObject({ status: 0, stdout: "radius@1.2.0" });
  });

  it("rejects a SKILL.md over the Agent Skills line limit", () => {
    const { root, dist } = repository();
    mkdirSync(join(dist, "skills", "model"));
    writeFileSync(join(dist, "skills", "model", "SKILL.md"), "x\n".repeat(500));

    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "skills/model/SKILL.md has 501 lines; Agent Skills allows at most 500"
    );
  });

  it("requires instructions in every skill directory", () => {
    const { root, dist } = repository();
    mkdirSync(join(dist, "skills", "model"));

    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "skill instructions does not exist: skills/model/SKILL.md"
    );
  });

  it("rejects symlinks in the published tree", () => {
    const { root, dist } = repository();
    try {
      symlinkSync(join(dist, "README.md"), join(dist, "linked-readme.md"));
    } catch (error) {
      if (process.platform === "win32" && error.code === "EPERM") return;
      throw error;
    }

    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("contains a symlink");
  });

  // Every path check reads through the dist root, so a symlinked root would let
  // validation pass for files outside the plugin tree entirely.
  it("rejects a dist root that is itself a symlink", () => {
    const { root, dist } = repository();
    const elsewhere = join(root, "elsewhere");
    renameSync(dist, elsewhere);
    try {
      symlinkSync(elsewhere, dist, "junction");
    } catch (error) {
      if (process.platform === "win32" && error.code === "EPERM") return;
      throw error;
    }

    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("not a symlink");
  });

  it.each([
    ["a number", 7],
    ["an array", ["."]],
    ["null", null],
    ["a path string", "."]
  ])("rejects an extensions value that is %s", (_label, extensions) => {
    const result = run(repository({ manifest: { extensions } }).root);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("plugin.json#extensions");
  });

  it.each([
    ["keywords", "radius"],
    ["author", "Microsoft"]
  ])("rejects a schema-invalid %s value", (field, value) => {
    const result = run(repository({ manifest: { [field]: value } }).root);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`plugin.json#${field}`);
  });

  it.each(["description", "homepage", "repository", "license"])(
    "rejects a non-string %s value",
    (field) => {
      const result = run(repository({ manifest: { [field]: 7 } }).root);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`plugin.json#${field} must be a string`);
    }
  );

  it("rejects a non-string keyword", () => {
    const result = run(
      repository({ manifest: { keywords: ["radius", 7] } }).root
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("plugin.json#keywords[1] must be a string");
  });

  it.each([
    ["an unknown field", { team: "Radius" }, "unknown fields: team"],
    ["a non-string field", { name: 7 }, "author.name must be a string"]
  ])("rejects an author object with %s", (_label, author, message) => {
    const result = run(repository({ manifest: { author } }).root);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });

  it("accepts client data under a reverse-domain extension namespace", () => {
    const { root } = repository({
      manifest: { extensions: { "com.github.copilot": { logo: "logo.png" } } }
    });

    expect(run(root)).toMatchObject({ status: 0, stdout: "radius@1.2.0" });
  });

  describe("canvas contract", () => {
    it("accepts the external canvas artifact contract", () => {
      const { root } = canvasRepository();

      expect(run(root)).toMatchObject({ status: 0, stdout: "radius@1.2.0" });
    });

    it.each([
      [
        "a top-level logo",
        { logo: "assets/preview.png" },
        "declares unknown fields: logo"
      ],
      [
        "an extensions directory name",
        { extensions: "extensions" },
        "plugin.json#extensions must be an object"
      ]
    ])(
      "holds a canvas plugin to the closed schema for %s",
      (_label, manifest, message) => {
        const { root } = canvasRepository(manifest);

        const result = run(root);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain(message);
      }
    );

    it.each([
      [
        "a logo the gallery will not accept",
        {
          extensions: {
            "com.github.copilot": { logo: "assets/logo.png" }
          }
        },
        'plugin.json#extensions.com.github.copilot.logo must be "assets/preview.png"'
      ],
      [
        "a missing Copilot namespace",
        { extensions: {} },
        'plugin.json#extensions.com.github.copilot.logo must be "assets/preview.png"'
      ],
      [
        "a missing Copilot preview logo",
        { extensions: { "com.github.copilot": {} } },
        'plugin.json#extensions.com.github.copilot.logo must be "assets/preview.png"'
      ]
    ])("rejects %s", (_label, manifest, message) => {
      const { root } = canvasRepository(manifest);

      const result = run(root);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
    });

    it.each([
      [
        "assets/preview.png",
        "plugin.json#extensions.com.github.copilot.logo does not exist"
      ],
      [CANVAS_ENTRY_POINT, "canvas entry point does not exist"]
    ])("rejects a canvas plugin missing %s", (missing, message) => {
      const { root, dist } = canvasRepository();
      rmSync(join(dist, missing), { recursive: true, force: true });

      const result = run(root);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
    });

    it("rejects a Claude Code manifest directory", () => {
      const { root, dist } = canvasRepository();
      mkdirSync(join(dist, ".claude-plugin"));
      writeJson(join(dist, ".claude-plugin", "plugin.json"), {
        name: "radius",
        version: "1.2.0"
      });

      const result = run(root);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        '.claude-plugin belongs only in a plugin without the "canvas" keyword'
      );
    });

    it("requires the extension workflow assets", () => {
      const { root, dist } = canvasRepository();
      rmSync(join(dist, "workflows"), { recursive: true });

      const result = run(root);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("workflows does not exist");
    });

    it("requires package.json to load the canonical canvas entry point", () => {
      const { root } = canvasRepository({}, { main: "extension.mjs" });

      const result = run(root);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `package.json#main must be "${CANVAS_ENTRY_POINT}"`
      );
    });
  });

  it("rejects non-object extension namespace data", () => {
    const result = run(
      repository({
        manifest: { extensions: { "com.github.copilot": "logo.png" } }
      }).root
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "plugin.json#extensions.com.github.copilot must be an object"
    );
  });

  it.each([
    ["a single label", "copilot"],
    ["an empty label", "com..copilot"],
    ["an invalid DNS label", "com.github_copilot"],
    ["an overlong DNS label", `com.${"a".repeat(64)}`]
  ])("rejects an extension namespace with %s", (_label, namespace) => {
    const result = run(
      repository({ manifest: { extensions: { [namespace]: {} } } }).root
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("reverse-domain namespace");
  });

  it("accepts a plugin name at the schema length limit", () => {
    const pluginName = "a".repeat(64);
    const { root } = repository({ pluginName });

    expect(run(root, "--plugin", pluginName)).toMatchObject({
      status: 0,
      stdout: `${pluginName}@1.2.0`
    });
  });

  it("rejects a plugin name above the schema length limit", () => {
    const pluginName = "a".repeat(65);
    const { root } = repository({ pluginName });

    const result = run(root, "--plugin", pluginName);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("plugin.json#name");
  });

  it.each([
    ["a missing schema", undefined, "plugin.json#$schema is required"],
    [
      "a superseded schema",
      "https://agent-plugins.org/schemas/0.9.0/x.json",
      "plugin.json#$schema must be"
    ]
  ])("rejects %s identifier", (_label, schema, message) => {
    const result = run(repository({ manifest: { $schema: schema } }).root);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });

  it("fails closed when the remote schema uses an unsupported keyword", () => {
    const { root } = repository();
    const schema = JSON.parse(manifestSchemaResponse);
    schema.properties.description.format = "uri";
    configureSchemaFetch(root, { body: JSON.stringify(schema) });

    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("unsupported keyword");
    expect(result.stderr).toContain("schema.properties.description.format");
  });

  // The manifest schema is closed, so a field the spec dropped would be
  // reported and ignored by a conformant client rather than honored.
  it("rejects fields outside the closed manifest schema", () => {
    const result = run(repository({ manifest: { skills: "./skills/" } }).root);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "plugin.json declares unknown fields: skills"
    );
  });

  it("reports malformed JSON without a stack trace", () => {
    const { root, dist } = repository();
    writeFileSync(join(dist, "plugin.json"), "{broken");

    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("plugin.json is not readable JSON");
  });
});
