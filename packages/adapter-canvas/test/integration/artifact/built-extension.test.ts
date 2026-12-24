import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  type Dirent
} from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  runArtifactSmoke,
  type ArtifactSmokeResult,
  type ArtifactRegistrationSnapshot
} from "../../support/artifact/harness.js";
import {
  BROWSER_ENTRY_NAMES,
  compileBrowserEntry,
  compileBrowserStyle
} from "../../../src/browser/build.js";
import { browserEntryMarker } from "../../../src/browser/scripts.js";
import { RADIUS_SESSION_START_CONTEXT } from "../../../src/runtime/declarations.js";
import { createPluginUpdatePreferences } from "../../../src/runtime/plugin-update-preferences.js";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "../../../../..");
const DIST = join(REPO_ROOT, ".artifacts", "radius");
const ARTIFACT_RELATIVE_PATH =
  "com.github.copilot/extensions/radius/extension.mjs";
const ARTIFACT = join(DIST, ...ARTIFACT_RELATIVE_PATH.split("/"));
const SOURCE_MAP = `${ARTIFACT}.map`;
const SOURCE_CHANGELOG = join(
  REPO_ROOT,
  "extensions",
  "radius",
  "CHANGELOG.md"
);
const SOURCE_PREVIEW = join(
  REPO_ROOT,
  "plugins",
  "radius",
  "assets",
  "preview.png"
);
const SOURCE_SKILLS = join(REPO_ROOT, "extensions", "radius", "skills");
// The modeling stage skills share these scripts. The folder is not a skill, so
// the build copies its scripts into each stage skill and does not package it.
const SOURCE_SCRIPTS = join(SOURCE_SKILLS, "radius-app-bicep", "scripts");
const BUNDLED_SCRIPTS = [
  "show-radius-type.mjs",
  "prepare-ghcr-bicep.mjs",
  "aws-iam-connections.mjs",
  "generated-parameter-values.mjs"
];
const MODELING_STAGE_SKILLS = [
  "radius-app-model",
  "radius-app-plan",
  "radius-app-complete"
] as const;
const DIST_SKILL = join(DIST, "skills", "radius-app-model");
const SOURCE_REF = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: REPO_ROOT,
  encoding: "utf8"
}).trim();
const LITERAL_CREDENTIAL_ASSIGNMENT =
  /^\s*(?:[A-Za-z][A-Za-z0-9]*_)*(?:access_?key|api_?key|client_?secret|connection_?string|password|passwd|secret_?key|token)\s*:\s*(?:['"]|\{\s*value:\s*['"])/imu;
// Independent reviewed oracle: unlike importing the live declaration builders,
// this fixture changes only when a contract update is deliberately accepted.
const EXPECTED_REGISTRATION = JSON.parse(
  readFileSync(
    new URL("../../fixtures/artifact-registration.json", import.meta.url),
    "utf8"
  )
) as ArtifactRegistrationSnapshot;

function filesUnder(path: string): string[] {
  if (!existsSync(path)) return [];
  return readdirSync(path, { withFileTypes: true }).flatMap((entry: Dirent) => {
    // A locally installed nested action package is never part of the artifact.
    if (entry.name === "node_modules") return [];
    const child = join(path, entry.name);
    return entry.isDirectory() ? filesUnder(child) : [child];
  });
}

function relativeFilesUnder(root: string): string[] {
  return filesUnder(root)
    .map((filePath) => relative(root, filePath).replaceAll("\\", "/"))
    .sort();
}

function expectMatchingFile(source: string, destination: string): void {
  const expected = readFileSync(source);
  const actual = readFileSync(destination);
  expect(actual.equals(expected), destination).toBe(true);
}

function readPackagedGuidance(skill: string, relativePath: string): string {
  return readFileSync(
    join(DIST, "skills", skill, ...relativePath.split("/")),
    "utf8"
  );
}

// Resolves a dependency the way the bundler does from `fromRoot` and returns
// the installed package root, so notice expectations follow the lockfile.
function installedPackageRoot(fromRoot: string, name: string): string {
  let directory = dirname(
    createRequire(join(fromRoot, "package.json")).resolve(name)
  );
  for (;;) {
    const manifestPath = join(directory, "package.json");
    if (
      existsSync(manifestPath) &&
      (JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: unknown })
        .name === name
    ) {
      return directory;
    }
    const parent = dirname(directory);
    if (parent === directory) {
      throw new Error(`Unable to locate the installed ${name} package.`);
    }
    directory = parent;
  }
}

function bundledNoticeMarker(root: string): string {
  const { name, version } = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8")
  ) as { name: string; version: string };
  return `===== ${name}@${version} =====`;
}

function prepareBuildWorkspace(
  workspaceRoot: string,
  missingAsset: readonly string[] = []
): string {
  for (const entry of [".node-version", "pnpm-workspace.yaml"]) {
    copyFileSync(join(REPO_ROOT, entry), join(workspaceRoot, entry));
  }

  const sourceAdapter = join(REPO_ROOT, "packages", "adapter-canvas");
  const workspaceAdapter = join(workspaceRoot, "packages", "adapter-canvas");
  mkdirSync(workspaceAdapter, { recursive: true });
  for (const entry of ["build.mjs", "package.json"]) {
    copyFileSync(join(sourceAdapter, entry), join(workspaceAdapter, entry));
  }
  cpSync(join(sourceAdapter, "src"), join(workspaceAdapter, "src"), {
    recursive: true
  });
  symlinkSync(
    join(REPO_ROOT, "node_modules"),
    join(workspaceRoot, "node_modules"),
    "junction"
  );
  symlinkSync(
    join(sourceAdapter, "node_modules"),
    join(workspaceAdapter, "node_modules"),
    "junction"
  );
  for (const packageName of ["adapter-shared", "core", "react-graph"]) {
    symlinkSync(
      join(REPO_ROOT, "packages", packageName),
      join(workspaceRoot, "packages", packageName),
      "junction"
    );
  }
  copyFileSync(join(REPO_ROOT, "LICENSE"), join(workspaceRoot, "LICENSE"));

  const sourcePlugin = join(REPO_ROOT, "plugins", "radius");
  const workspacePlugin = join(workspaceRoot, "plugins", "radius");
  const sourceExtensionDir = join(REPO_ROOT, "extensions", "radius");
  const workspaceExtensionDir = join(workspaceRoot, "extensions", "radius");
  mkdirSync(workspacePlugin, { recursive: true });
  mkdirSync(workspaceExtensionDir, { recursive: true });
  for (const entry of ["plugin.json", "README.md"]) {
    copyFileSync(join(sourcePlugin, entry), join(workspacePlugin, entry));
  }
  copyFileSync(
    join(sourceExtensionDir, "package.json"),
    join(workspaceExtensionDir, "package.json")
  );
  cpSync(
    join(sourceExtensionDir, "skills"),
    join(workspaceExtensionDir, "skills"),
    { recursive: true }
  );
  cpSync(join(sourcePlugin, "assets"), join(workspacePlugin, "assets"), {
    recursive: true
  });
  if (missingAsset.length > 0) {
    rmSync(join(workspaceExtensionDir, "skills", ...missingAsset), {
      recursive: true
    });
  }

  // The complete workflow contract is a required plugin artifact input.
  const sourceExtension = join(REPO_ROOT, ".github", "extension");
  const workspaceExtension = join(workspaceRoot, ".github", "extension");
  cpSync(sourceExtension, workspaceExtension, { recursive: true });

  return workspaceAdapter;
}

function assertCurrentArtifact(): void {
  if (!existsSync(ARTIFACT) || !existsSync(SOURCE_MAP)) {
    throw new Error(
      "Built Radius artifact is missing. Run `pnpm run build` before `pnpm run test:integration:artifact`."
    );
  }
  const productionInputs = [
    join(REPO_ROOT, ".node-version"),
    join(REPO_ROOT, "package.json"),
    join(REPO_ROOT, "pnpm-lock.yaml"),
    join(REPO_ROOT, "pnpm-workspace.yaml"),
    join(REPO_ROOT, "packages", "adapter-canvas", "build.mjs"),
    join(REPO_ROOT, "packages", "adapter-canvas", "package.json"),
    join(REPO_ROOT, "packages", "adapter-shared", "package.json"),
    join(REPO_ROOT, "packages", "core", "package.json"),
    ...filesUnder(join(REPO_ROOT, "packages", "adapter-canvas", "src")).filter(
      (path) => !path.endsWith(".test.ts")
    ),
    ...filesUnder(join(REPO_ROOT, "packages", "adapter-shared", "src")).filter(
      (path) => !path.endsWith(".test.ts")
    ),
    ...filesUnder(join(REPO_ROOT, "packages", "core", "src")).filter(
      (path) => !path.endsWith(".test.ts")
    ),
    join(REPO_ROOT, "extensions", "radius", "package.json"),
    join(REPO_ROOT, "plugins", "radius", "plugin.json"),
    join(REPO_ROOT, "plugins", "radius", "README.md"),
    ...(existsSync(SOURCE_CHANGELOG) ? [SOURCE_CHANGELOG] : []),
    ...filesUnder(join(REPO_ROOT, "extensions", "radius", "skills")),
    ...filesUnder(join(REPO_ROOT, "plugins", "radius", "assets")),
    ...filesUnder(join(REPO_ROOT, ".github", "extension"))
  ];
  const newestInput = Math.max(
    ...productionInputs.map((path) => statSync(path).mtimeMs)
  );
  if (
    statSync(ARTIFACT).mtimeMs < newestInput ||
    statSync(SOURCE_MAP).mtimeMs < newestInput
  ) {
    throw new Error(
      "Built Radius artifact is stale. Run `pnpm run build` immediately before the artifact smoke suite."
    );
  }
}

describe("packaged Bicep literal credential detector", () => {
  it.each([
    "PASSWORD",
    "PASSWD",
    "TOKEN",
    "API_KEY",
    "APP_API_KEY",
    "CLIENT_SECRET",
    "CONNECTION_STRING",
    "SECRET_KEY",
    "ACCESS_KEY",
    "MYSQL_PASSWORD",
    "accessKey",
    "apiKey",
    "clientSecret",
    "connectionString",
    "password",
    "secretKey",
    "token"
  ])("rejects literal assignments to %s with optional prefixes", (key) => {
    for (const prefix of ["", "APP_", "APP_V2_"]) {
      for (const value of [
        "'unsafe-example'",
        '"unsafe-example"',
        "{ value: 'unsafe-example' }",
        '{\n  value: "unsafe-example"\n}'
      ]) {
        expect(`  ${prefix}${key}: ${value}`).toMatch(
          LITERAL_CREDENTIAL_ASSIGNMENT
        );
      }
      expect(`${prefix}${key}: { value: credentialParameter }`).not.toMatch(
        LITERAL_CREDENTIAL_ASSIGNMENT
      );
      expect(
        `${prefix}${key}: { valueFrom: { secretKeyRef: { secretName: credentials.name, key: 'credential' } } }`
      ).not.toMatch(LITERAL_CREDENTIAL_ASSIGNMENT);
    }
  });

  it.each([
    "APP_PASSWORD_POLICY",
    "APP_API_KEY_NAME",
    "CLIENT_SECRET_FILE",
    "CONNECTION_STRING_FORMAT",
    "SECRET_KEY_ROTATION",
    "ACCESS_KEY_ID",
    "TOKEN_EXPIRY",
    "PASSWD_LENGTH",
    "NOTPASSWORD"
  ])("allows noncredential configuration key %s", (key) => {
    expect(`${key}: 'strict'`).not.toMatch(LITERAL_CREDENTIAL_ASSIGNMENT);
    expect(`${key}: { value: 'strict' }`).not.toMatch(
      LITERAL_CREDENTIAL_ASSIGNMENT
    );
  });
});

describe("JSONC module compatibility", () => {
  it.each(["playwright.config.ts", "playwright.visual.config.ts"])(
    "loads production sources during native %s discovery",
    (config) => {
      const result = spawnSync(
        process.execPath,
        [
          createRequire(import.meta.url).resolve("@playwright/test/cli"),
          "test",
          "--config",
          join(REPO_ROOT, "packages", "adapter-canvas", config),
          "--list",
          "--reporter=line"
        ],
        { cwd: REPO_ROOT, encoding: "utf8", timeout: 15_000 }
      );
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/Total: [1-9]\d* tests in [1-9]\d* files?/);
    }
  );

  it("stages and compiles JSONC configuration through the production Node bundle", () => {
    const workspaceRoot = mkdtempSync(
      join(tmpdir(), "radius-canvas-jsonc-bundle-")
    );
    try {
      const buildDirectory = prepareBuildWorkspace(workspaceRoot);
      writeFileSync(
        join(buildDirectory, "src", "extension.ts"),
        'export { stageGraphArtifacts } from "@radius-project/adapter-shared";\n' +
          'export { writeBicepCompileConfig } from "../../adapter-shared/src/rad.js";\n'
      );
      const built = spawnSync(process.execPath, ["build.mjs"], {
        cwd: buildDirectory,
        encoding: "utf8",
        timeout: 20_000,
        env: { ...process.env, RADIUS_SOURCE_REF: SOURCE_REF }
      });
      expect(built.error).toBeUndefined();
      expect(built.status, built.stderr).toBe(0);

      const artifact = pathToFileURL(
        join(workspaceRoot, ".artifacts", "radius", ARTIFACT_RELATIVE_PATH)
      ).href;
      const config = `{
        // Keep repository configuration and trailing commas.
        "extensions": { "radius": "br:registry.example/radius:v1", },
        "analyzers": { "core": { "enabled": false, }, },
      }`;
      const executed = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
            import assert from "node:assert/strict";
            import fs from "node:fs";
            import path from "node:path";
            import { stageGraphArtifacts, writeBicepCompileConfig } from ${JSON.stringify(artifact)};
            const config = ${JSON.stringify(config)};
            const staged = await stageGraphArtifacts({
              status: "present",
              content: "model",
              source: {
                kind: "github",
                repo: "owner/repository",
                ref: "feature",
                revision: "a".repeat(40),
                definitionPath: ".radius/app.bicep"
              }
            }, {
              readBytes: async () => ({ status: "present", bytes: Buffer.from(config) }),
              stagingRoot: ".",
              redactDiagnostic: (message) => message
            });
            try {
              assert.equal(fs.readFileSync(path.join(staged.dir, "bicepconfig.json"), "utf8"), config);
              const compiled = writeBicepCompileConfig(".", staged.dir);
              assert.equal(compiled.extensions.radius, "br:registry.example/radius:v1");
              assert.deepEqual(compiled.analyzers, { core: { enabled: false } });
              assert.equal(compiled.experimentalFeaturesEnabled.extensibility, true);
            } finally {
              await staged.dispose();
            }
          `
        ],
        {
          cwd: workspaceRoot,
          encoding: "utf8",
          timeout: 5_000,
          env: {
            ...process.env,
            HOME: workspaceRoot,
            USERPROFILE: workspaceRoot
          }
        }
      );
      expect(executed.error).toBeUndefined();
      expect(executed.status, executed.stderr).toBe(0);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
});

describe("P0-C built Radius extension artifact", () => {
  let smoke: ArtifactSmokeResult;

  beforeAll(async () => {
    assertCurrentArtifact();
    smoke = await runArtifactSmoke(ARTIFACT, 20_000, DIST);
  }, 30_000);

  it.runIf(process.platform === "win32")(
    "publishes the packaged extension from an 8.3 temporary directory alias",
    async (context) => {
      const longParent = mkdtempSync(
        join(tmpdir(), "radius artifact long temporary parent-")
      );
      const previous = { TEMP: process.env.TEMP, TMP: process.env.TMP };
      try {
        const alias = spawnSync(
          process.env.ComSpec ?? "cmd.exe",
          ["/d", "/s", "/c", `"for %I in ("${longParent}") do @echo %~sI"`],
          {
            encoding: "utf8",
            windowsHide: true,
            windowsVerbatimArguments: true
          }
        );
        expect(alias.status).toBe(0);
        const shortParent = alias.stdout.trim();
        if (shortParent.toLowerCase() === longParent.toLowerCase()) {
          context.skip("8.3 name generation is disabled on this volume.");
        }
        process.env.TEMP = shortParent;
        process.env.TMP = shortParent;
        expect(tmpdir()).toBe(shortParent);
        const result = await runArtifactSmoke(ARTIFACT, 20_000, DIST);
        expect(result.exitCode).toBe(0);
        expect(result.closeCount).toBe(1);
      } finally {
        for (const [name, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
        rmSync(longParent, { recursive: true, force: true });
      }
    },
    30_000
  );

  it("wires readiness admission and settlement through the shipped registered setup tool", async () => {
    const result = await runArtifactSmoke(ARTIFACT, 20_000, DIST, "readiness");
    expect(result.readiness).toEqual({
      code: "github-account-stopped",
      calls: ["GET"]
    });
    expect(result.exitCode).toBe(0);
    expect(result.closeCount).toBe(1);
    expect(result.stderr).not.toMatch(
      /unhandledRejection|uncaughtException|shutdown incomplete/
    );
  });

  it.each([
    "readiness-restoration-failed",
    "readiness-external-change"
  ] as const)(
    "runs the composition-root restoration diagnostic exactly once for %s",
    async (behavior) => {
      const result = await runArtifactSmoke(ARTIFACT, 20_000, DIST, behavior);
      expect(result.readiness).toEqual({
        code: "github-account-stopped",
        calls: ["GET"]
      });
      expect(result.closeCount).toBe(1);
      expect(result.exitCode).toBe(
        behavior === "readiness-restoration-failed" ? 1 : 0
      );
      const diagnostics = result.stderr
        .split(/\r?\n/)
        .filter((line) => line.startsWith("[radius readiness]"));
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toContain("original-account");
      expect(result.stderr).not.toContain("fixture-value");
      expect(
        result.stderr.includes(
          "Radius setup drain failed: GitHub account restoration failed"
        )
      ).toBe(behavior === "readiness-restoration-failed");
      expect(result.stderr).not.toMatch(/unhandledRejection|uncaughtException/);
    }
  );
  it.each(["hung-session", "failed-session"] as const)(
    "exits nonzero on incomplete %s teardown despite repeated signals",
    async (behavior) => {
      const failed = await runArtifactSmoke(ARTIFACT, 20_000, DIST, behavior);
      expect(failed.exitCode).toBe(1);
      expect(failed.closeCount).toBe(1);
      expect(failed.stderr).toContain(
        behavior === "hung-session" ?
          "Radius session teardown incomplete after 2000ms"
        : "session teardown error: Controlled session teardown failure"
      );
      expect(failed.stderr).not.toMatch(/unhandledRejection|uncaughtException/);
    }
  );

  it("registers the retained SDK surface exactly once and shuts down cleanly", () => {
    expect(smoke.registration).toEqual(EXPECTED_REGISTRATION);
    expect(smoke.closeCount).toBe(1);
    expect(smoke.pluginUpdateEvents).toEqual([
      {
        stage: "approval",
        detail:
          "Update radius@radius-plugins to the latest version available from this marketplace? Installed changes will load in a new session; this session keeps its current code. After any answer, including cancellation, Radius waits 7 days before asking again for this marketplace."
      },
      { stage: "update", detail: "radius@radius-plugins" }
    ]);
    expect(smoke.exitCode).toBe(0);
    // `extension.ts` deliberately swallows uncaughtException/unhandledRejection
    // and reports them only on stderr. The harness already requires exit code 0;
    // here we require graceful shutdown and reject crash-shaped diagnostics
    // without coupling ART to unrelated benign startup warnings.
    const stderrLines = smoke.stderr
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "");
    expect(stderrLines).toContain(
      "[radius] received SIGTERM; shutting down 0 canvas server(s)..."
    );
    expect(stderrLines).not.toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /uncaughtException|unhandledRejection|ECONNREFUSED|(?:^|\s)Error:/i
        )
      ])
    );
  });

  it.each(["decline", "unavailable"] as const)(
    "leaves the shipped plugin unchanged when approval is %s",
    async (approval) => {
      const result = await runArtifactSmoke(
        ARTIFACT,
        20_000,
        DIST,
        "clean",
        approval
      );
      expect(result.pluginUpdateEvents.map((event) => event.stage)).toEqual(
        approval === "decline" ? ["approval"] : []
      );
      expect(result.registration).toEqual(EXPECTED_REGISTRATION);
      expect(result.closeCount).toBe(1);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).not.toMatch(
        /unhandledRejection|uncaughtException|shutdown incomplete/
      );
      if (approval === "unavailable") {
        expect(result.stderr).toContain(
          "Radius skipped its plugin update request"
        );
        expect(result.stderr).not.toContain(
          "could not complete its plugin update"
        );
      }
    }
  );

  it.each(["decline", "approve"] as const)(
    "retains the cooldown after %s across processes and workspaces, then expires it",
    async (answer) => {
      const profile = mkdtempSync(join(tmpdir(), "radius-artifact-profile-"));
      try {
        const first = await runArtifactSmoke(
          ARTIFACT,
          20_000,
          DIST,
          "clean",
          answer,
          profile
        );
        expect(first.pluginUpdateEvents.map((event) => event.stage)).toEqual([
          ...(answer === "approve" ? ["approval", "update"] : ["approval"])
        ]);
        expect(first.exitCode).toBe(0);
        const preferences = createPluginUpdatePreferences(
          join(profile, ".copilot", "radius", "plugin-update-responses")
        );
        expect(
          await preferences.lastAnsweredAt("radius-plugins")
        ).toBeGreaterThan(0);
        const next = await runArtifactSmoke(
          ARTIFACT,
          20_000,
          DIST,
          "clean",
          "approve",
          profile
        );
        expect(next.pluginUpdateEvents).toEqual([]);
        expect(next.registration).toEqual(EXPECTED_REGISTRATION);
        expect(next.exitCode).toBe(0);
        expect(next.closeCount).toBe(1);
        await preferences.rememberAnswer(
          "radius-plugins",
          Date.now() - 7 * 24 * 60 * 60 * 1000
        );
        const expired = await runArtifactSmoke(
          ARTIFACT,
          20_000,
          DIST,
          "clean",
          "decline",
          profile
        );
        expect(expired.pluginUpdateEvents.map((event) => event.stage)).toEqual([
          "approval"
        ]);
        expect(expired.exitCode).toBe(0);
        expect(expired.closeCount).toBe(1);
      } finally {
        rmSync(profile, { recursive: true, force: true });
      }
    }
  );
  it("registers flat object tool parameters without provider-rejected root unions", () => {
    for (const tool of smoke.registration.tools) {
      expect(tool.parameters).toMatchObject({
        type: "object",
        properties: expect.any(Object)
      });
      expect(tool.parameters.properties).not.toEqual({});
      for (const keyword of ["oneOf", "anyOf", "allOf", "enum", "not"])
        expect(tool.parameters).not.toHaveProperty(keyword);
    }
  });

  it("ships the radius-app-bicep scripts in each modeling stage skill", () => {
    const scripts = join(DIST, "skills", "radius-app-model", "scripts");
    const shipped = relativeFilesUnder(scripts);
    expect(shipped).toContain("validate-bicep.mjs");
    expect(shipped).toContain("write-app-origin.mjs");
    for (const skill of ["radius-app-plan", "radius-app-complete"]) {
      const copy = join(DIST, "skills", skill, "scripts");
      expect(relativeFilesUnder(copy), skill).toEqual(shipped);
      for (const file of shipped)
        expectMatchingFile(join(scripts, file), join(copy, file));
    }
    expect(existsSync(join(DIST, "skills", "radius-app-bicep"))).toBe(false);
  });

  // Vitest defines `require`, so an import inside the test hides esbuild's
  // `__require` shim, which throws in plain Node ESM. Each bundled script is
  // loaded in a child `node` process instead, the way the checker loads it.
  it("loads every bundled skill script in plain Node", () => {
    assertCurrentArtifact();
    const scripts = join(DIST_SKILL, "scripts");
    for (const script of relativeFilesUnder(scripts))
      expect(
        readFileSync(join(scripts, script), "utf8"),
        `${script} keeps a CommonJS require that Node ESM can't run`
      ).not.toMatch(/\b__require\(/u);
    const workspace = mkdtempSync(join(tmpdir(), "radius-bundled-scripts-"));
    try {
      const loader = join(workspace, "load.mjs");
      writeFileSync(
        loader,
        `import { pathToFileURL } from "node:url";
for (const file of process.argv.slice(2)) {
  const loaded = await import(pathToFileURL(file).href);
  console.log(file.split(/[\\\\/]/u).pop(), Object.keys(loaded).length);
}
`
      );
      const result = spawnSync(
        process.execPath,
        [loader, ...BUNDLED_SCRIPTS.map((script) => join(scripts, script))],
        { cwd: workspace, encoding: "utf8", timeout: 10_000 }
      );

      expect(result.status, result.stderr).toBe(0);
      for (const script of BUNDLED_SCRIPTS)
        expect(result.stdout).toMatch(new RegExp(`^${script} [1-9]`, "mu"));
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  // The packaged checker with its bundled AWS IAM rule, run as the Complete
  // stage runs it. A stand-in Bicep, the Node binary under the managed name,
  // runs the `build` and `jsonrpc` scripts beside the model, as in
  // app-bicep-check.test.ts.
  it.each([
    { provider: "aws", status: 1 },
    { provider: "azure", status: 0 }
  ])(
    "runs the packaged checker with --provider $provider --stage complete",
    ({ provider, status }) => {
      assertCurrentArtifact();
      const workspace = mkdtempSync(join(tmpdir(), "radius-packaged-check-"));
      try {
        const bicep = join(
          workspace,
          ".radius",
          "ai-extensions",
          "bin",
          process.platform === "win32" ? "bicep.exe" : "bicep"
        );
        mkdirSync(dirname(bicep), { recursive: true });
        copyFileSync(realpathSync(process.execPath), bicep);
        chmodSync(bicep, 0o755);
        const app = join(workspace, "model");
        mkdirSync(app);
        writeFileSync(join(app, "app.bicep"), "");
        const environment = "[parameters('environment')]";
        const compiled = {
          resources: {
            bucket: {
              type: "Radius.Storage/objectStorage@2025-08-01-preview",
              properties: {
                name: "bucket",
                properties: { environment, codeReference: "src/files.ts#L1" }
              }
            },
            web: {
              type: "Radius.Compute/containers@2025-08-01-preview",
              properties: {
                name: "web",
                properties: {
                  environment,
                  codeReference: "src/server.ts#L1",
                  containers: { web: { image: "example/web:1.0.0" } }
                }
              },
              dependsOn: ["bucket"]
            }
          }
        };
        writeFileSync(
          join(app, "build"),
          `process.stdout.write(${JSON.stringify(JSON.stringify(compiled))});
process.stderr.write(${JSON.stringify(JSON.stringify({ runs: [{ results: [] }] }))});
`
        );
        writeFileSync(
          join(app, "jsonrpc"),
          `import(${JSON.stringify(
            pathToFileURL(
              join(
                REPO_ROOT,
                "packages",
                "adapter-canvas",
                "test",
                "support",
                "fake-bicep-jsonrpc.mjs"
              )
            ).href
          )});\n`
        );

        const result = spawnSync(
          process.execPath,
          [
            join(DIST_SKILL, "scripts", "validate-bicep.mjs"),
            join(app, "app.bicep"),
            "--provider",
            provider,
            "--stage",
            "complete"
          ],
          {
            encoding: "utf8",
            timeout: 20_000,
            env: { ...process.env, HOME: workspace, USERPROFILE: workspace }
          }
        );

        expect(result.status, result.stderr).toBe(status);
        if (status === 1)
          expect(result.stderr).toContain(
            "error aws-iam-connection: web: uses bucket"
          );
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    },
    30_000
  );

  it("keeps the SDK external and packages production modules and skill assets only", () => {
    assertCurrentArtifact();
    const bundle = readFileSync(ARTIFACT, "utf8");
    const sourceMap = JSON.parse(readFileSync(SOURCE_MAP, "utf8")) as {
      sources: string[];
    };
    const normalizedSources = sourceMap.sources.map((source) =>
      source.replaceAll("\\", "/")
    );

    expect(bundle).toMatch(/from\s*["']@github\/copilot-sdk\/extension["']/);
    expect(normalizedSources).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /packages\/adapter-canvas\/src\/runtime\/bootstrap\.ts$/
        ),
        expect.stringMatching(/packages\/adapter-canvas\/src\/server\.ts$/),
        // The page renderers are owned by focused modules under src/pages/.
        expect.stringMatching(
          /packages\/adapter-canvas\/src\/pages\/shell\.ts$/
        ),
        expect.stringMatching(
          /packages\/adapter-canvas\/src\/pages\/environment-page\.ts$/
        ),
        expect.stringMatching(
          /packages\/adapter-canvas\/src\/browser\/scripts\.ts$/
        ),
        expect.stringMatching(/packages\/adapter-canvas\/src\/skill\.ts$/)
      ])
    );
    expect(
      normalizedSources.some(
        (source) => source.includes("/skills/") && source.endsWith(".md")
      )
    ).toBe(false);
    expect(
      normalizedSources.some(
        (source) =>
          source.includes("/test/") ||
          source.endsWith(".test.ts") ||
          source.includes("node_modules/vitest")
      )
    ).toBe(false);
    expect(bundle).not.toContain("packages/adapter-canvas/test/support");
    expect(bundle).not.toContain("RADIUS_CANVAS_TEST_SKIP_VENDOR_PREFETCH");
    expect(bundle).not.toContain("unpkg.com");
    expect(bundle).not.toContain("fetchVendorScript");
    expect(bundle).not.toContain("vendorCache");
    expect(bundle).not.toContain("readVendorAssets");
    expect(bundle).not.toContain("react/umd/react.production.min.js");
    expect(bundle).toContain(SOURCE_REF);
    expect(bundle).not.toContain("RADIUS_SOURCE_REF");
    expect(normalizedSources).not.toEqual(
      expect.arrayContaining([
        expect.stringMatching(/packages\/adapter-canvas\/src\/client\.ts$/)
      ])
    );

    expect(
      readdirSync(DIST)
        .filter((name) => name.endsWith(".mjs"))
        .sort()
    ).toEqual([]);
    const packagedPaths = [
      "package.json",
      "plugin.json",
      "README.md",
      "LICENSE",
      "THIRD-PARTY-NOTICES.txt",
      "assets/preview.png",
      ARTIFACT_RELATIVE_PATH,
      `${ARTIFACT_RELATIVE_PATH}.map`,
      "skills/radius-app-model/SKILL.md",
      "skills/radius-app-model/references/custom-types.md",
      "skills/radius-app-model/references/example.bicep",
      "skills/radius-app-model/scripts/show-radius-type.mjs",
      "skills/radius-app-model/scripts/promote-app-model.mjs",
      "skills/radius-app-model/scripts/app-model-staging.mjs",
      "skills/radius-app-model/scripts/validate-bicep.mjs",
      "skills/radius-app-model/scripts/bicep-security-rules.mjs",
      "skills/radius-app-model/scripts/mongodb-credentials.mjs",
      "skills/radius-app-model/scripts/route-conflicts.mjs",
      "skills/radius-app-model/scripts/prepare-ghcr-bicep.mjs",
      "skills/radius-app-plan/scripts/provider-value-rules.mjs",
      "skills/radius-app-complete/scripts/tls-ca-rules.mjs",
      "skills/radius-app-plan/SKILL.md",
      "skills/radius-app-complete/SKILL.md",
      "skills/radius-report-issue/SKILL.md",
      "skills/radius-report-issue/references/bug-report.md"
    ];
    if (existsSync(SOURCE_CHANGELOG)) packagedPaths.push("CHANGELOG.md");
    for (const packagedPath of packagedPaths) {
      expect(existsSync(join(DIST, ...packagedPath.split("/")))).toBe(true);
    }
    expectMatchingFile(SOURCE_PREVIEW, join(DIST, "assets", "preview.png"));
    const radiusTypeResolver = readFileSync(
      join(DIST_SKILL, "scripts", "show-radius-type.mjs"),
      "utf8"
    );
    expect(radiusTypeResolver).not.toContain("@radius-project/adapter-shared");
    expect(radiusTypeResolver).not.toContain("packages/adapter-shared");
    expect(radiusTypeResolver).toContain("Managed Radius version query");
    expect(radiusTypeResolver).toContain(
      "Recipe template does not match its OCI size and digest."
    );
    // The installed plugin has no workspace packages beside it, so every
    // surviving import must be a Node builtin or the script fails at runtime.
    const specifiers = [
      ...radiusTypeResolver.matchAll(/\bfrom\s*"([^"]+)"/gu)
    ].map((match) => match[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      expect(specifier).toMatch(/^node:/u);
    }
    if (existsSync(SOURCE_CHANGELOG)) {
      expect(readFileSync(join(DIST, "CHANGELOG.md"), "utf8")).toBe(
        readFileSync(SOURCE_CHANGELOG, "utf8")
      );
    } else {
      expect(existsSync(join(DIST, "CHANGELOG.md"))).toBe(false);
    }

    const sourceExtension = join(REPO_ROOT, ".github", "extension");
    const bundledExtension = join(DIST, "workflows");
    expect(relativeFilesUnder(bundledExtension)).toEqual(
      relativeFilesUnder(sourceExtension)
    );
    for (const asset of relativeFilesUnder(sourceExtension)) {
      expectMatchingFile(
        join(sourceExtension, asset),
        join(bundledExtension, asset)
      );
    }

    const sourcePackage = JSON.parse(
      readFileSync(
        join(REPO_ROOT, "extensions", "radius", "package.json"),
        "utf8"
      )
    ) as Record<string, unknown>;
    const builtPackage = JSON.parse(
      readFileSync(join(DIST, "package.json"), "utf8")
    ) as Record<string, unknown>;
    const workspace = readFileSync(
      join(REPO_ROOT, "pnpm-workspace.yaml"),
      "utf8"
    );
    const catalogBlock =
      workspace.match(/^catalog:\n((?:[ \t]+.*\n|\n)*)/m)?.[1] ?? "";
    const catalog = Object.fromEntries(
      catalogBlock.split("\n").flatMap((line) => {
        if (line.trim().startsWith("#")) return [];
        const entry = line.match(/^\s+"?([^":#\s]+)"?:\s*(\S+)\s*$/);
        return entry ? [[entry[1], entry[2]]] : [];
      })
    );
    const expectedPackage = structuredClone(sourcePackage);
    expectedPackage.version = builtPackage.version;
    expectedPackage.radiusSourceRef = SOURCE_REF;
    // Repository-only scripts do not ship: the installed plugin cannot run them.
    delete expectedPackage.scripts;
    delete expectedPackage.devDependencies;
    for (const section of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies"
    ]) {
      const dependencies = expectedPackage[section];
      if (!dependencies || typeof dependencies !== "object") continue;
      for (const [name, specifier] of Object.entries(
        dependencies as Record<string, unknown>
      )) {
        if (specifier !== "catalog:") continue;
        expect(catalog[name], `${section}.${name}`).toBeTypeOf("string");
        (dependencies as Record<string, unknown>)[name] = catalog[name];
      }
    }
    expect(builtPackage.version).toEqual(expect.any(String));
    expect(builtPackage).toEqual(expectedPackage);

    const sourcePlugin = JSON.parse(
      readFileSync(join(REPO_ROOT, "plugins", "radius", "plugin.json"), "utf8")
    ) as Record<string, unknown>;
    const builtPlugin = JSON.parse(
      readFileSync(join(DIST, "plugin.json"), "utf8")
    ) as Record<string, unknown>;
    const expectedPlugin = structuredClone(sourcePlugin);
    expectedPlugin.version = builtPlugin.version;
    expect(builtPlugin).toEqual(expectedPlugin);
    // plugin.json is the manifest the host reads, so a published build must not
    // advertise a different version from the package it ships.
    expect(builtPlugin.version).toBe(builtPackage.version);
    expect(readFileSync(join(DIST, "README.md"), "utf8")).toBe(
      readFileSync(join(REPO_ROOT, "plugins", "radius", "README.md"), "utf8")
    );
    expect(readFileSync(join(DIST, "LICENSE"), "utf8")).toBe(
      readFileSync(join(REPO_ROOT, "LICENSE"), "utf8")
    );
    for (const sourceSkill of filesUnder(SOURCE_SKILLS)) {
      const relative = sourceSkill
        .slice(join(REPO_ROOT, "extensions", "radius").length + 1)
        .replaceAll("\\", "/");
      // The shared scripts are compared below, inside each stage skill.
      if (relative.startsWith("skills/radius-app-bicep/")) continue;
      expect(readFileSync(join(DIST, relative), "utf8")).toBe(
        readFileSync(sourceSkill, "utf8")
      );
    }
    const sourceScripts = relativeFilesUnder(SOURCE_SCRIPTS);
    for (const script of sourceScripts) {
      if (BUNDLED_SCRIPTS.includes(script)) continue;
      expectMatchingFile(
        join(SOURCE_SCRIPTS, script),
        join(DIST_SKILL, "scripts", script)
      );
    }
    for (const skill of MODELING_STAGE_SKILLS) {
      const distSkill = join(DIST, "skills", skill);
      expect(relativeFilesUnder(distSkill)).toEqual(
        [
          ...relativeFilesUnder(join(SOURCE_SKILLS, skill)),
          ...sourceScripts.map((script) => `scripts/${script}`)
        ].sort()
      );
      if (distSkill === DIST_SKILL) continue;
      for (const script of sourceScripts) {
        expectMatchingFile(
          join(DIST_SKILL, "scripts", script),
          join(distSkill, "scripts", script)
        );
      }
    }
    expect(existsSync(join(DIST, "skills", "radius-app-bicep"))).toBe(false);
    const notices = readFileSync(join(DIST, "THIRD-PARTY-NOTICES.txt"), "utf8");
    const canvasRoot = join(REPO_ROOT, "packages", "adapter-canvas");
    const graphRoot = join(REPO_ROOT, "packages", "react-graph");
    const flow = installedPackageRoot(graphRoot, "@xyflow/react");
    const dagre = installedPackageRoot(graphRoot, "dagre");
    const graphlib = installedPackageRoot(dagre, "graphlib");
    for (const root of [
      installedPackageRoot(canvasRoot, "react"),
      installedPackageRoot(canvasRoot, "react-dom"),
      flow,
      installedPackageRoot(flow, "@xyflow/system"),
      dagre,
      graphlib,
      installedPackageRoot(graphlib, "lodash"),
      installedPackageRoot(canvasRoot, "yaml")
    ]) {
      expect(notices).toContain(bundledNoticeMarker(root));
    }
    expect(notices).not.toContain("===== reactflow@");
    expect(notices).not.toContain("===== @reactflow/");
  });

  it("starts and aborts staged modeling using only the packaged skill assets", () => {
    const workspace = mkdtempSync(join(tmpdir(), "radius-packaged-staging-"));
    try {
      const script = join(DIST_SKILL, "scripts", "promote-app-model.mjs");
      const radius = join(workspace, ".radius");
      const run = (args: string[]) =>
        spawnSync(process.execPath, [script, "--radius-dir", radius, ...args], {
          cwd: workspace,
          encoding: "utf8",
          timeout: 5_000
        });
      const started = run(["--begin", "--run-id", "artifact"]);
      expect(started.stderr).toBe("");
      expect(started.status).toBe(0);
      const staging = started.stdout.trim();
      expect(existsSync(join(staging, "run.json"))).toBe(true);
      expect(run(["--abort", "--staging", staging]).status).toBe(0);
      expect(existsSync(staging)).toBe(false);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("packages environment-independent authoring so a missing deploy Environment cannot block modeling", () => {
    assertCurrentArtifact();

    // Regression guard for #962: #637 made target-Environment registration a
    // pre-authoring stop, which blocked every graph opened before deployment.
    for (const skill of MODELING_STAGE_SKILLS) {
      for (const guidance of filesUnder(join(DIST, "skills", skill))
        .filter((path) => path.endsWith(".md"))
        .map((path) => readFileSync(path, "utf8"))) {
        expect(guidance).not.toContain(
          "target-Environment registration required by the model is unavailable"
        );
        expect(guidance).not.toContain(
          "Also prove that the target Environment registers every emitted type"
        );
      }
    }
    expect(readPackagedGuidance("radius-app-model", "SKILL.md")).toContain(
      "**Do not stop because deployment looks hard.** Settings, credentials, file permissions, and missing Recipes belong to Stages 2 and 3. Model the graph, and name the concern in your reply. Stop only when the repository has no app to model."
    );
    expect(readPackagedGuidance("radius-app-complete", "SKILL.md")).toContain(
      "Each needs the model that `radius-app-plan` planned for it"
    );
  });

  it("packages the managed-secret modeling contract in executable examples and platform rules", () => {
    assertCurrentArtifact();
    const bicepBlocks = MODELING_STAGE_SKILLS.flatMap((skill) =>
      filesUnder(join(DIST, "skills", skill))
    ).flatMap((path) => {
      const text = readFileSync(path, "utf8");
      if (path.endsWith(".bicep")) return [text];
      if (!path.endsWith(".md")) return [];
      return [...text.matchAll(/```bicep\r?\n([\s\S]*?)\r?\n```/gu)].map(
        (match) => match[1]
      );
    });
    const skillGuidance = readPackagedGuidance(
      "radius-app-complete",
      "SKILL.md"
    );
    const wiringGuidance = readPackagedGuidance(
      "radius-app-complete",
      "references/wiring.md"
    );

    expect(readPackagedGuidance("radius-app-model", "SKILL.md")).toContain(
      "Set `username` to `myadmin` unless the app's code fixes another name; a name in a connection string or a deployment file is a setting, not a fixed name. Set `password` to a `@secure()` parameter with no default, named `<symbolic name>Password`."
    );
    expect(skillGuidance).toContain(
      "**Secrets never appear as literals.** A password or key comes from a `@secure()` parameter with no default, or from the secret that a Recipe makes. A container reads it with `secretKeyRef` or a connection's environment variable, or, when the app reads it only from a file, from a secret volume."
    );
    expect(wiringGuidance).toContain(
      "The containers Recipe sets `CONNECTION_<CONNECTION NAME>_<KEY>` for each property and secret of a connected resource, unless the connection sets `disableDefaultEnvVars: true`."
    );
    expect(wiringGuidance).toContain(
      "Do not invent a password for these services."
    );
    const postgresExample = bicepBlocks.find(
      (block) =>
        block.includes("param postgresPassword string") &&
        block.includes("secretKeyRef")
    );
    expect(postgresExample).toBeDefined();
    expect(postgresExample).toMatch(
      /DB_PASSWORD:\s*\{\s*valueFrom:\s*\{\s*secretKeyRef:\s*\{\s*secretName:\s*appSecrets\.name\s*key:\s*'postgresPassword'/u
    );

    expect(bicepBlocks.length).toBeGreaterThan(0);
    for (const block of bicepBlocks) {
      // A Recipe pack maps each secret key to a module output name, such as
      // `connectionString: 'primaryConnectionString'`, not to a credential.
      if (block.includes("'Radius.Core/recipePacks@")) continue;
      expect(block).not.toMatch(LITERAL_CREDENTIAL_ASSIGNMENT);
    }
  });

  it("keeps continuation and missing-model ownership consistent across shipped graph instructions", () => {
    assertCurrentArtifact();
    const bundle = readFileSync(ARTIFACT, "utf8");
    const graphGuidance = readFileSync(
      join(DIST, "skills", "radius-app-graph", "SKILL.md"),
      "utf8"
    );
    const continuation =
      "Continue with any other part of the user's request, or end the turn.";
    const stopReferenceCheck =
      "stop the reference check without waiting or retrying";

    expect(bundle).toContain(continuation);
    expect(bundle).toContain(stopReferenceCheck);
    for (const guidance of [RADIUS_SESSION_START_CONTEXT, graphGuidance]) {
      expect(guidance).toContain(continuation);
      expect(guidance).toContain(stopReferenceCheck);
      expect(guidance).not.toMatch(
        /(?<!or )\bend (?:the current|the) turn\b/iu
      );
      expect(guidance).toMatch(/do not start missing-model generation/iu);
      expect(guidance).toMatch(/canvas[^\n]*Generate model/iu);
      expect(guidance).not.toMatch(/automatic[^\n]*authoring handoff/iu);
    }
    expect(graphGuidance).toContain(
      "run the `radius-app-model` skill as a repair of the existing model"
    );
  });

  it("packages fail-closed guidance for developer rad resolution failures", () => {
    assertCurrentArtifact();
    const graphGuidance = readFileSync(
      join(DIST, "skills", "radius-app-graph", "SKILL.md"),
      "utf8"
    );

    expect(graphGuidance).toMatch(
      /never (?:download|install).*(?:rename|back up).*(?:delete|replace) a `rad` binary/isu
    );
    expect(graphGuidance).toMatch(
      /never change or unset `RADIUS_RAD_BINARY` or `RADIUS_RAD_SKIP_VERSION_CHECK`/iu
    );
    expect(graphGuidance).toMatch(
      /never search.*PATH.*\.rad\/bin.*fallback/isu
    );
    for (const skill of MODELING_STAGE_SKILLS) {
      expect(readPackagedGuidance(skill, "SKILL.md"), skill).toContain(
        "Never run, install, or replace `rad` or Bicep, or change `RADIUS_RAD_BINARY`: the Radius extension manages them. If `show-radius-type.mjs` fails, except for several API versions, stop as for a check that exits 2, and report its error."
      );
    }
  });

  it("packages the Bicep checker exit-code contract", () => {
    assertCurrentArtifact();
    const contracts: Record<(typeof MODELING_STAGE_SKILLS)[number], string[]> =
      {
        "radius-app-model": [
          "Check exit 1: fix each problem in `<run>` and run the command again, up to 5 times.",
          "Check exit 2: it could not check, or the run used its repairs. Run `node <skill-dir>/scripts/promote-app-model.mjs --abort --staging <run>`, which leaves `.radius/` as it was, and report the problems.",
          "`node <skill-dir>/scripts/validate-bicep.mjs <run>/app.bicep && node <skill-dir>/scripts/write-app-origin.mjs <run>/app.bicep --stage model && node <skill-dir>/scripts/promote-app-model.mjs --staging <run>`",
          'To skip or abandon the run, or after any other failure that stops the run, such as a check that exits 2, call it with `outcome: "cancel"`.',
          "For a permanent failure, such as an app that cannot be modeled, call `radius_report_modeling_failure` once with the arguments that the request supplies, while the token is still valid, and do not cancel afterwards."
        ],
        "radius-app-plan": [
          "Check exit 1: fix each problem and run the command again, up to 5 times.",
          "Check exit 2: it could not check, or the run used its repairs. Run `node <skill-dir>/scripts/promote-app-model.mjs --abort --staging <run>`, which leaves `.radius/` as it was, and report the problems that remain.",
          "`node <skill-dir>/scripts/validate-bicep.mjs <run>/app.bicep --provider <provider> && node <skill-dir>/scripts/write-app-origin.mjs <run>/app.bicep --stage plan --provider <provider> --keep-source .radius/app.origin.json && node <skill-dir>/scripts/promote-app-model.mjs --staging <run>`",
          "If the check reports a value that you may not change, such as a username or a value that the source fixes, abort as for exit 2 instead."
        ],
        "radius-app-complete": [
          "Check exit 1: fix each problem and run the command again, up to 5 times.",
          "Check exit 2: it could not check, or the run used its repairs. Run `node <skill-dir>/scripts/promote-app-model.mjs --abort --staging <run>`, which leaves `.radius/` as it was, and report the problems that remain.",
          "`node <skill-dir>/scripts/validate-bicep.mjs <run>/app.bicep --baseline .radius/app.bicep --provider <provider> --stage complete && node <skill-dir>/scripts/write-app-origin.mjs <run>/app.bicep --stage complete --provider <provider> --keep-source .radius/app.origin.json && node <skill-dir>/scripts/promote-app-model.mjs --staging <run>`"
        ]
      };

    for (const skill of MODELING_STAGE_SKILLS) {
      const skillGuidance = readPackagedGuidance(skill, "SKILL.md");
      // The checker runs on the staged copy, never on the published model.
      expect(skillGuidance, skill).toContain(
        "`node <skill-dir>/scripts/validate-bicep.mjs <run>/app.bicep "
      );
      for (const sentence of contracts[skill]) {
        expect(skillGuidance, skill).toContain(sentence);
      }
    }
  });

  it("packages the schema-sensitivity credential contract, not a property-name rule", () => {
    assertCurrentArtifact();
    const wiringGuidance = readPackagedGuidance(
      "radius-app-complete",
      "references/wiring.md"
    );

    expect(wiringGuidance).toContain(
      "Some types take a `Radius.Security/secrets` resource ID for a credential, such as `password: brokerSecret.id`. The type card's description says so, and names the data key that the Recipe reads, such as `password` for `Radius.Messaging/rabbitMQ`."
    );
    expect(wiringGuidance).toContain(
      "Never assign the `@secure()` parameter to the property itself: the Recipe reads the property as a resource ID."
    );
    expect(
      readPackagedGuidance("radius-app-model", "references/custom-types.md")
    ).toContain(
      "A secret that the app supplies, such as an API key, is an input with `x-radius-sensitive: true`. Stage 3 sets it from a `@secure()` parameter."
    );
    // A cloud database admin login can't be renamed, so a run over an existing
    // model keeps its username, and every consumer reads that one value.
    expect(readPackagedGuidance("radius-app-model", "SKILL.md")).toContain(
      "Edit that copy: keep its names, its usernames, and any later-stage content, and change only what the source shows is wrong or missing."
    );
    expect(readPackagedGuidance("radius-app-complete", "SKILL.md")).toContain(
      "**Keep a username that the model already sets.** An existing server cannot rename its admin login, so do not change it. Otherwise, use the username that the app's code fixes, or `myadmin` when the code does not fix one."
    );
    expect(wiringGuidance).toContain(
      "Put the username in a variable that the resource and each consumer read."
    );
  });

  it("packages the app-native configuration format contract", () => {
    assertCurrentArtifact();
    const skillGuidance = readPackagedGuidance(
      "radius-app-complete",
      "SKILL.md"
    );

    expect(skillGuidance).toContain(
      "**The app's parser decides each setting.** Find the code that reads each setting. It decides the name, the format (one URL, or separate host and port; the TLS options), and whether the setting is required. A setting that a compose file or `.env` example sets is a hint, not the format."
    );
    expect(skillGuidance).toContain(
      "**Leave no required setting out.** An unchanged model is not a result. If the app cannot work with what a Recipe provides, wire everything else, and name the gap in your reply."
    );
    const checker = readFileSync(
      join(DIST_SKILL, "scripts", "validate-bicep.mjs"),
      "utf8"
    );
    expect(checker).toContain("aggregate-secret-alias");
  });

  it("packages the exact-data-key contract for authored reference Secrets", () => {
    assertCurrentArtifact();

    expect(
      readPackagedGuidance("radius-app-complete", "references/wiring.md")
    ).toContain(
      "Give that property its own secret resource whose data key is exactly that key, with the value from a `@secure()` parameter, and read it in the container from the same secret and key."
    );
  });

  it("packages the staged type-sensitivity contract both credential scripts share", () => {
    assertCurrentArtifact();
    const resolverScript = readFileSync(
      join(DIST_SKILL, "scripts", "show-radius-type.mjs"),
      "utf8"
    );
    const checkerScript = readFileSync(
      join(DIST_SKILL, "scripts", "validate-bicep.mjs"),
      "utf8"
    );

    // The two scripts never import each other, so the staged file name is the
    // whole of their contract. A build that packaged one side's name and not
    // the other's would ship a checker that silently never finds the evidence.
    for (const script of [resolverScript, checkerScript]) {
      expect(script).toContain('"resolved-types.json"');
      expect(script).toContain("contractVersion");
    }
    expect(checkerScript).toContain("secure-parameter-target");
  });

  it.each([
    [
      "br:biceptypes.azurecr.io/radius:0.61",
      "br:biceptypes.azurecr.io/radius:0.62"
    ],
    [
      "br:ghcr.io/radius-project/bicep-types-radius:0.63",
      "br:ghcr.io/radius-project/bicep-types-radius:0.64"
    ]
  ])(
    "updates %s with the packaged resolver without changing published files",
    (pinned, target) => {
      assertCurrentArtifact();
      const workspace = mkdtempSync(join(tmpdir(), "radius-legacy-pin-"));
      try {
        const radiusDir = join(workspace, ".radius");
        const staging = join(radiusDir, ".staging-legacy");
        mkdirSync(staging, { recursive: true });
        writeFileSync(
          join(staging, "run.json"),
          JSON.stringify({ baseline: {} })
        );
        const current = join(radiusDir, "bicepconfig.json");
        const origin = join(radiusDir, "app.origin.json");
        const config = JSON.stringify({
          extensions: {
            radius: pinned,
            customTypes: "./custom-types.tgz"
          }
        });
        const originText = JSON.stringify({ skillVersion: "0.1.1" });
        writeFileSync(current, config);
        writeFileSync(origin, originText);

        const result = spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "--eval",
            `import { pathToFileURL } from "node:url";
const resolver = await import(pathToFileURL(process.argv[2]).href);
await resolver.writeStagedBicepConfig(
  process.argv[3], ${JSON.stringify(target)}
);`,
            "packaged-resolver-test",
            join(DIST_SKILL, "scripts", "show-radius-type.mjs"),
            staging
          ],
          { cwd: workspace, encoding: "utf8", timeout: 10_000 }
        );

        expect(result.status, result.stderr).toBe(0);
        expect(
          JSON.parse(readFileSync(join(staging, "bicepconfig.json"), "utf8"))
        ).toEqual({
          experimentalFeaturesEnabled: {
            extensibility: true,
            ociEnabled: true
          },
          extensions: {
            radius: target,
            customTypes: "./custom-types.tgz"
          }
        });
        expect(readFileSync(current, "utf8")).toBe(config);
        expect(readFileSync(origin, "utf8")).toBe(originText);
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    }
  );

  it("packages the checker's secure-value remedies", () => {
    assertCurrentArtifact();
    const checkerScript = readFileSync(
      join(DIST_SKILL, "scripts", "validate-bicep.mjs"),
      "utf8"
    );

    // Bicep names the rejected property but never the remedy, and Radius emits
    // these findings with no severity, so they print as a warning while failing
    // the build. The remedy has to ship with the checker or the model spends a
    // repair attempt rediscovering it. The rule IDs are the contract here: what
    // each remedy says is asserted behaviorally in app-bicep-check.test.ts,
    // where rewording cannot silently pass.
    for (const rule of [
      "use-secure-value-for-secure-inputs",
      "secure-secrets-in-params",
      "secure-parameter-default"
    ]) {
      expect(checkerScript).toContain(rule);
    }
  });

  // The checker loads its security-rule inspection from a sibling script, so
  // the packaged copy only works if that module ships beside it. With the
  // module present, the checker asks the managed Bicep for the compile's files,
  // finds none installed in the empty home, and reports that it could not
  // establish whether the security rules run; a missing module would report
  // the failed import instead.
  it("packages a checker that loads its security-rule inspection", () => {
    assertCurrentArtifact();
    const workspace = mkdtempSync(join(tmpdir(), "radius-security-rules-"));
    try {
      writeFileSync(join(workspace, "app.bicep"), "");

      const result = spawnSync(
        process.execPath,
        [
          join(DIST_SKILL, "scripts", "validate-bicep.mjs"),
          join(workspace, "app.bicep")
        ],
        {
          encoding: "utf8",
          env: { ...process.env, HOME: workspace, USERPROFILE: workspace }
        }
      );

      expect(result.stderr).toContain(
        "error checker-unavailable: whether the Bicep security rules run could not be established"
      );
      expect(result.status).toBe(2);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("packages the connection-source validator", () => {
    assertCurrentArtifact();
    const checkerScript = readFileSync(
      join(DIST_SKILL, "scripts", "validate-bicep.mjs"),
      "utf8"
    );

    expect(checkerScript).toContain("connection-source");
  });

  it("packages each page module exactly once", () => {
    assertCurrentArtifact();
    const bundle = readFileSync(ARTIFACT, "utf8");
    const sourceMap = JSON.parse(readFileSync(SOURCE_MAP, "utf8")) as {
      sources: string[];
    };
    const normalizedSources = sourceMap.sources.map((source) =>
      source.replaceAll("\\", "/")
    );
    const pageModules = [
      "pages/browser-state-ids.ts",
      "pages/page-state.ts",
      "pages/encoding.ts",
      "pages/shell-styles.ts",
      "pages/shell.ts",
      "pages/graph-header.ts",
      "pages/graph-page.ts",
      "pages/planned-graph-page.ts",
      "pages/fragments.ts",
      "pages/graph-diff-page.ts",
      "pages/deployed-graph-page.ts",
      "pages/environment-page.ts",
      "pages/environment/environments-pane.ts",
      "pages/environment/credentials-pane.ts",
      "pages/deploying-page.ts"
    ];
    for (const pageModule of pageModules) {
      expect(
        normalizedSources.filter((source) =>
          source.endsWith(`packages/adapter-canvas/src/${pageModule}`)
        ),
        pageModule
      ).toHaveLength(1);
    }

    // Splitting the renderers must not duplicate page text in the artifact: the
    // shell stylesheet and the fragments shared by several pages stay
    // single-sourced through their owning module.
    for (const marker of [
      'id="graph-diff-subtitle"',
      'id="deploy-delete-modal"',
      "--rad-brand: #da4c2a;"
    ]) {
      expect(bundle.split(marker).length - 1, marker).toBe(1);
    }

    // Page modules are bundled into the single artifact, never imported or
    // fetched at runtime.
    expect(bundle).not.toMatch(/import\(\s*["'][^"']*pages\//);
    expect(bundle).not.toMatch(/from\s*["']\.[^"']*pages[^"']*["']/);
  });

  it("embeds compiled browser entries and ships no compiler or runtime asset", () => {
    assertCurrentArtifact();
    const bundle = readFileSync(ARTIFACT, "utf8");
    const sourceMap = JSON.parse(readFileSync(SOURCE_MAP, "utf8")) as {
      sources: string[];
    };
    const normalizedSources = sourceMap.sources.map((source) =>
      source.replaceAll("\\", "/")
    );
    const browserSources = normalizedSources.filter((source) =>
      source.includes("packages/adapter-canvas/src/browser/")
    );

    expect(BROWSER_ENTRY_NAMES).toEqual([
      "graph",
      "delete-dialog",
      "pane-navigation",
      "heartbeat",
      "operation-chip",
      "graph-chip",
      "deploy-chip",
      "deploy-result-page",
      "environment-page",
      "deploying-page",
      "graph-page",
      "planned-graph-page",
      "graph-diff-page",
      "deployed-graph-page"
    ]);
    expect(
      normalizedSources.some((source) =>
        /\/pages\/(?:environment|deploying)\/client-/.test(source)
      )
    ).toBe(false);
    expect(browserSources).toHaveLength(2);
    expect(browserSources).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /packages\/adapter-canvas\/src\/browser\/generated\.ts$/
        ),
        expect.stringMatching(
          /packages\/adapter-canvas\/src\/browser\/scripts\.ts$/
        )
      ])
    );
    for (const source of [
      "browser/build.ts",
      "browser/context.ts",
      "browser/heartbeat.ts",
      "browser/registry.ts",
      "browser/entries/heartbeat.ts"
    ]) {
      expect(
        normalizedSources.filter((entry) =>
          entry.endsWith(`packages/adapter-canvas/src/${source}`)
        ),
        source
      ).toHaveLength(0);
    }

    expect(bundle).not.toMatch(/from\s*["']esbuild["']/);
    expect(bundle).not.toMatch(/require\(\s*["']esbuild["']\s*\)/);
    expect(bundle.split("Radius heartbeat recovery failed.").length - 1).toBe(
      1
    );
    expect(bundle.split("// radius:browser-entry").length - 1).toBe(1);
    expect(bundle).not.toMatch(/["'][^"']*\/browser\/entries\/[^"']*\.js["']/);

    const marker = browserEntryMarker("heartbeat");
    const expectedTag = `<script>\n${marker}\n${compileBrowserEntry(
      "heartbeat"
    )}\n</script>`;
    expect(smoke.renderedPage.split(marker)).toHaveLength(2);
    expect(smoke.renderedPage).toContain(expectedTag);
    for (const name of ["graph", "graph-chip"] as const) {
      const entryMarker = browserEntryMarker(name);
      expect(smoke.renderedPage.split(`\n${entryMarker}\n`)).toHaveLength(2);
      expect(smoke.renderedPage).toContain(
        `<script>\n${entryMarker}\n${compileBrowserEntry(name)}\n</script>`
      );
    }
    expect(smoke.renderedPage).not.toMatch(/<script[^>]+src=/);
  });

  it("renders the native esbuild graph bundle and stylesheet exactly once under blocked network", () => {
    assertCurrentArtifact();
    const script = compileBrowserEntry("graph");
    const style = compileBrowserStyle("graph");
    expect(style).toContain(".react-flow");
    expect(smoke.renderedPage.split(script)).toHaveLength(2);
    expect(smoke.renderedPage.split(style)).toHaveLength(2);
    expect(smoke.renderedPage.indexOf(style)).toBeLessThan(
      smoke.renderedPage.indexOf("--rad-brand: #da4c2a;")
    );
  });

  it("installs every managed file without deleting unrelated root files", () => {
    const installDir = mkdtempSync(join(tmpdir(), "radius-canvas-install-"));
    const installPath = join(installDir, "extension.mjs");
    const unrelatedRootFile = join(installDir, "unrelated-root.txt");
    const staleWorkflow = join(installDir, "workflows", "removed.yml");
    const staleSkill = join(
      installDir,
      "skills",
      "radius-app-graph",
      "REMOVED.md"
    );
    try {
      writeFileSync(unrelatedRootFile, "keep root\n");
      mkdirSync(dirname(staleWorkflow), { recursive: true });
      writeFileSync(staleWorkflow, "stale\n");
      mkdirSync(dirname(staleSkill), { recursive: true });
      writeFileSync(staleSkill, "stale\n");

      execFileSync(process.execPath, ["build.mjs", "--install"], {
        cwd: join(REPO_ROOT, "packages", "adapter-canvas"),
        env: {
          ...process.env,
          RADIUS_CANVAS_INSTALL_PATH: installPath
        },
        stdio: "pipe"
      });

      const managedFiles: Array<readonly [string, string]> = [
        [ARTIFACT_RELATIVE_PATH, "extension.mjs"],
        [`${ARTIFACT_RELATIVE_PATH}.map`, "extension.mjs.map"],
        ["THIRD-PARTY-NOTICES.txt", "THIRD-PARTY-NOTICES.txt"],
        ...relativeFilesUnder(join(DIST, "workflows")).map(
          (filePath) =>
            [`workflows/${filePath}`, `workflows/${filePath}`] as const
        ),
        ...relativeFilesUnder(join(DIST, "skills")).map(
          (filePath) => [`skills/${filePath}`, `skills/${filePath}`] as const
        )
      ];
      for (const [source, installed] of managedFiles) {
        expectMatchingFile(
          join(DIST, ...source.split("/")),
          join(installDir, ...installed.split("/"))
        );
      }
      const builtPackage = JSON.parse(
        readFileSync(join(DIST, "package.json"), "utf8")
      ) as Record<string, unknown>;
      expect(
        JSON.parse(readFileSync(join(installDir, "package.json"), "utf8"))
      ).toEqual({ ...builtPackage, main: "extension.mjs" });
      expect(readFileSync(unrelatedRootFile, "utf8")).toBe("keep root\n");
      expect(existsSync(staleWorkflow)).toBe(false);
      expect(existsSync(staleSkill)).toBe(false);
    } finally {
      rmSync(installDir, { recursive: true, force: true });
    }
  });

  it("builds and installs from an isolated workspace with all required assets", () => {
    const workspaceRoot = mkdtempSync(
      join(tmpdir(), "radius-canvas-complete-install-assets-")
    );
    const installDir = join(workspaceRoot, "installed");
    const installPath = join(installDir, "extension.mjs");
    try {
      const buildDirectory = prepareBuildWorkspace(workspaceRoot);
      const result = spawnSync(process.execPath, ["build.mjs", "--install"], {
        cwd: buildDirectory,
        encoding: "utf8",
        env: {
          ...process.env,
          RADIUS_SOURCE_REF: SOURCE_REF,
          RADIUS_CANVAS_INSTALL_PATH: installPath
        }
      });

      expect(result.error).toBeUndefined();
      expect(result.signal).toBeNull();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("[canvas] installed");
      expect(existsSync(installPath)).toBe(true);
      expectMatchingFile(
        join(SOURCE_SKILLS, "radius-app-model", "SKILL.md"),
        join(installDir, "skills", "radius-app-model", "SKILL.md")
      );
      expectMatchingFile(
        join(SOURCE_SCRIPTS, "validate-bicep.mjs"),
        join(
          installDir,
          "skills",
          "radius-app-model",
          "scripts",
          "validate-bicep.mjs"
        )
      );
      expect(existsSync(join(workspaceRoot, ".artifacts", "radius"))).toBe(
        true
      );
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it.each([
    {
      asset: "radius-app-bicep scripts folder",
      missingAsset: ["radius-app-bicep"],
      expectedError: "Could not resolve",
      expectedPath: "app-model-staging.mjs"
    },
    {
      asset: "radius-app-model checker script",
      missingAsset: ["radius-app-bicep", "scripts", "validate-bicep.mjs"],
      expectedError:
        "[canvas] install copy failed: Missing required local-install asset:",
      expectedPath: join("radius-app-model", "scripts", "validate-bicep.mjs")
    }
  ])(
    "fails before installing when the $asset is absent",
    ({ missingAsset, expectedError, expectedPath }) => {
      const workspaceRoot = mkdtempSync(
        join(tmpdir(), "radius-canvas-missing-install-asset-")
      );
      const installDir = join(workspaceRoot, "installed");
      const installPath = join(installDir, "extension.mjs");
      try {
        const buildDirectory = prepareBuildWorkspace(
          workspaceRoot,
          missingAsset
        );
        const result = spawnSync(process.execPath, ["build.mjs", "--install"], {
          cwd: buildDirectory,
          encoding: "utf8",
          env: {
            ...process.env,
            RADIUS_SOURCE_REF: SOURCE_REF,
            RADIUS_CANVAS_INSTALL_PATH: installPath
          }
        });

        expect(result.error).toBeUndefined();
        expect(result.signal).toBeNull();
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(expectedError);
        expect(result.stderr).toContain(expectedPath);
        expect(result.stdout).not.toContain("[canvas] installed");
        expect(existsSync(installDir)).toBe(false);
      } finally {
        rmSync(workspaceRoot, { recursive: true, force: true });
      }
    }
  );

  it.each([
    ["Git is unavailable", true],
    ["checkout metadata is invalid", false]
  ])("preserves build output when %s", (_condition, hideGit) => {
    const workspaceRoot = mkdtempSync(
      join(tmpdir(), "radius-canvas-unverified-checkout-")
    );
    const sentinel = join(workspaceRoot, ".artifacts", "radius", "keep.txt");
    try {
      const buildDirectory = prepareBuildWorkspace(workspaceRoot);
      mkdirSync(join(workspaceRoot, ".git"));
      mkdirSync(dirname(sentinel), { recursive: true });
      writeFileSync(sentinel, "keep\n");
      const environment =
        hideGit ?
          Object.fromEntries(
            Object.entries(process.env).filter(
              ([name]) => name.toUpperCase() !== "PATH"
            )
          )
        : { ...process.env };
      if (hideGit) environment.PATH = join(workspaceRoot, "missing-bin");

      const result = spawnSync(process.execPath, ["build.mjs"], {
        cwd: buildDirectory,
        encoding: "utf8",
        env: { ...environment, RADIUS_SOURCE_REF: SOURCE_REF }
      });

      expect(result.error).toBeUndefined();
      expect(result.signal).toBeNull();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("unable to verify tracked files");
      expect(readFileSync(sentinel, "utf8")).toBe("keep\n");
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("rejects a mutable source ref before building", () => {
    const workspaceRoot = mkdtempSync(
      join(tmpdir(), "radius-canvas-mutable-source-")
    );
    try {
      const buildDirectory = prepareBuildWorkspace(workspaceRoot);
      const result = spawnSync(process.execPath, ["build.mjs"], {
        cwd: buildDirectory,
        encoding: "utf8",
        env: { ...process.env, RADIUS_SOURCE_REF: "main" }
      });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(
        "RADIUS_SOURCE_REF must be the full source commit SHA"
      );
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
});
