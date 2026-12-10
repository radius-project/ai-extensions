import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
const SOURCE_SKILL = join(
  REPO_ROOT,
  "extensions",
  "radius",
  "skills",
  "radius-app-bicep"
);
const DIST_SKILL = join(DIST, "skills", "radius-app-bicep");
const SOURCE_CODE_REFERENCE = join(
  SOURCE_SKILL,
  "references",
  "source-code-references.md"
);
const DIST_CODE_REFERENCE = join(
  DIST_SKILL,
  "references",
  "source-code-references.md"
);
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
    const scripts = join(DIST, "skills", "radius-app-bicep", "scripts");
    const shipped = relativeFilesUnder(scripts);
    expect(shipped).toContain("validate-bicep.mjs");
    expect(shipped).toContain("write-app-origin.mjs");
    for (const skill of [
      "radius-app-model",
      "radius-app-plan",
      "radius-app-complete"
    ]) {
      const copy = join(DIST, "skills", skill, "scripts");
      expect(relativeFilesUnder(copy), skill).toEqual(shipped);
      for (const file of shipped)
        expectMatchingFile(join(scripts, file), join(copy, file));
    }
  });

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
      "skills/radius-app-bicep/SKILL.md",
      "skills/radius-app-bicep/references/custom-resource-types.md",
      "skills/radius-app-bicep/references/source-code-references.md",
      "skills/radius-app-bicep/scripts/show-radius-type.mjs",
      "skills/radius-app-bicep/scripts/promote-app-model.mjs",
      "skills/radius-app-bicep/scripts/app-model-staging.mjs",
      "skills/radius-app-bicep/scripts/validate-bicep.mjs",
      "skills/radius-app-bicep/scripts/bicep-security-rules.mjs",
      "skills/radius-app-bicep/scripts/prepare-ghcr-bicep.mjs",
      "skills/radius-report-issue/SKILL.md",
      "skills/radius-report-issue/references/bug-report.md"
    ];
    if (existsSync(SOURCE_CHANGELOG)) packagedPaths.push("CHANGELOG.md");
    for (const packagedPath of packagedPaths) {
      expect(existsSync(join(DIST, ...packagedPath.split("/")))).toBe(true);
    }
    expectMatchingFile(SOURCE_PREVIEW, join(DIST, "assets", "preview.png"));
    const radiusTypeResolver = readFileSync(
      join(
        DIST,
        "skills",
        "radius-app-bicep",
        "scripts",
        "show-radius-type.mjs"
      ),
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
    for (const sourceSkill of filesUnder(
      join(REPO_ROOT, "extensions", "radius", "skills")
    )) {
      const relative = sourceSkill.slice(
        join(REPO_ROOT, "extensions", "radius").length + 1
      );
      if (
        [
          "skills/radius-app-bicep/scripts/show-radius-type.mjs",
          "skills/radius-app-bicep/scripts/prepare-ghcr-bicep.mjs"
        ].includes(relative.replaceAll("\\", "/"))
      ) {
        continue;
      }
      expect(readFileSync(join(DIST, relative), "utf8")).toBe(
        readFileSync(sourceSkill, "utf8")
      );
    }
    expect(relativeFilesUnder(DIST_SKILL)).toEqual(
      relativeFilesUnder(SOURCE_SKILL)
    );
    expectMatchingFile(SOURCE_CODE_REFERENCE, DIST_CODE_REFERENCE);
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
    const readGuidance = (relativePath: string): string =>
      readFileSync(join(DIST_SKILL, relativePath), "utf8");
    const skillGuidance = readGuidance("SKILL.md");
    const runtimeGuidance = readGuidance("references/runtime-contract.md");

    // Regression guard for #962: #637 made target-Environment registration a
    // pre-authoring stop, which blocked every graph opened before deployment.
    for (const guidance of filesUnder(DIST_SKILL)
      .filter((path) => path.endsWith(".md"))
      .map((path) => readFileSync(path, "utf8"))) {
      expect(guidance).not.toContain(
        "target-Environment registration required by the model is unavailable"
      );
      expect(guidance).not.toContain(
        "Also prove that the target Environment registers every emitted type"
      );
    }
    expect(skillGuidance).toContain(
      "### Authoring evidence and deployment readiness"
    );
    expect(skillGuidance).toContain(
      "When no Environment is named and no contract is supplied, a missing, unselected, or unprovisioned deployment Environment is not a permanent modeling failure."
    );
    expect(skillGuidance).toContain(
      "Only when no deployment Environment is named and no Environment contract is supplied, missing Environment-registration evidence is not a failure of either kind."
    );
    expect(runtimeGuidance).toContain(
      "Only when no Environment is named and no contract is supplied, a missing or unselected deployment Environment is not a reason to reject the model."
    );
    expect(skillGuidance).toContain(
      "Missing evidence for that named target remains an authoring blocker"
    );
    expect(skillGuidance).toContain(
      "it does not establish AWS Recipe behavior"
    );
    expect(skillGuidance).toContain("do not substitute Azure evidence");
    expect(skillGuidance).toContain(
      "For generated custom types, inspect the authored Recipe and its pack"
    );
    expect(runtimeGuidance).toContain(
      "registration of a required Recipe in a named target Environment cannot be proved"
    );
    expect(runtimeGuidance).toContain(
      "an explicit target profile still requires its own exact Recipe behavior"
    );
  });

  it("packages the managed-secret modeling contract in executable examples and platform rules", () => {
    assertCurrentArtifact();
    const readGuidance = (relativePath: string): string =>
      readFileSync(join(DIST_SKILL, relativePath), "utf8");
    const bicepBlocks = filesUnder(DIST_SKILL)
      .filter((path) => path.endsWith(".md"))
      .flatMap((path) => [
        ...readFileSync(path, "utf8").matchAll(
          /```bicep\r?\n([\s\S]*?)\r?\n```/gu
        )
      ])
      .map((match) => match[1]);

    const todoExample = readGuidance("references/todo-list-app-example.md");
    const mysqlExample = bicepBlocks.find(
      (block) =>
        block.includes("resource mysqlCredentials 'Radius.Security/secrets") &&
        block.includes("source: mysql.id") &&
        block.includes("source: mysqlCredentials.id")
    );
    expect(mysqlExample).toBeDefined();
    expect(mysqlExample).toMatch(/password:\s*\{\s*value:\s*password\s*\}/u);
    expect(mysqlExample).toMatch(
      /mysql:\s*\{\s*source:\s*mysql\.id\s*\}\s*mysqlSecret:\s*\{\s*source:\s*mysqlCredentials\.id/u
    );
    expect(todoExample).toMatch(
      /MYSQL_PASSWORD:\s*\{\s*valueFrom:\s*\{\s*secretKeyRef:\s*\{\s*secretName:\s*mysqlClientCredentials\.name\s*key:\s*'password'/u
    );
    expect(todoExample).toContain(
      "The same `mysqlPassword` parameter supplies the MySQL resource's schema-defined sensitive input"
    );
    expect(todoExample).toContain(
      "no authored-Secret connection migration is implied"
    );

    const connectionGuidance = readGuidance(
      "references/connection-conventions.md"
    );
    const structureGuidance = readGuidance(
      "references/bicep-structure-rules.md"
    );
    const secretsGuidance = readGuidance("references/secrets-handling.md");
    const runtimeGuidance = readGuidance("references/runtime-contract.md");
    const skillGuidance = readGuidance("SKILL.md");
    const redisExample = bicepBlocks.find(
      (block) =>
        block.includes("redis:") && block.includes("source: redisCache.id")
    );
    expect(redisExample).toBeDefined();
    expect(redisExample).not.toMatch(
      /Radius\.Security\/secrets|properties\.secrets\.name/u
    );
    expect(connectionGuidance).toContain(
      "If the Redis Recipe declares `url` in `result.secrets`, the connection injects secret-backed `CONNECTION_REDIS_URL`"
    );
    expect(connectionGuidance).toContain(
      "If the supplied compatibility context does not explicitly establish support, preserve or use the existing schema-supported wiring"
    );
    expect(connectionGuidance).toContain(
      "Do not automatically rewrite an existing working `app.bicep`"
    );
    expect(connectionGuidance).toContain(
      "Azure Container Instances (ACI) behavior is unchanged and must not use this Kubernetes projection"
    );
    expect(connectionGuidance).toContain(
      "An explicit `env` entry wins over a generated variable with the same name"
    );
    expect(connectionGuidance).toContain(
      "Set `disableDefaultEnvVars: true` on a connection only when all generated variables from that connection must be suppressed"
    );
    expect(skillGuidance).toContain(
      "`postgresSecret` becomes `POSTGRESSECRET`"
    );
    // This artifact-boundary test verifies the packaged semantic guidance only.
    // The repo has no deterministic seam that executes the prompt-driven skill
    // or evaluates its generated Bicep; https://github.com/radius-project/ai-extensions/issues/685 tracks that evaluation harness.
    for (const guidance of [
      skillGuidance,
      connectionGuidance,
      runtimeGuidance
    ]) {
      expect(guidance).toContain(
        "Do not execute `rad`, fetch versions or Recipe metadata, or visit external links to discover compatibility"
      );
      expect(guidance).not.toContain("rad version --output json");
      expect(guidance).not.toContain("rad recipe show");
    }
    expect(skillGuidance).toContain(
      'the required managed `show-radius-type.mjs` result for `Radius.Compute/containers` has `recipe.status: "available"` and its returned `recipe.definition` identifies the Kubernetes Container Recipe'
    );
    expect(connectionGuidance).toContain(
      "Support is established when `recipe.status` is `available` and the returned `recipe.definition` identifies the Kubernetes Container Recipe"
    );
    expect(runtimeGuidance).toContain(
      "For the managed-default profile, Recipe inspection means reading the complete `recipe.definition` already returned by the required `show-radius-type.mjs` batch"
    );
    expect(skillGuidance).toContain(
      "The skill handoff itself and a resolved resource schema alone do not establish runtime projection support"
    );
    expect(connectionGuidance).toContain(
      "The skill handoff itself and a resolved resource schema alone are insufficient"
    );
    expect(skillGuidance).toContain(
      "If the Recipe is absent, unavailable, unresolved, or not the Kubernetes Container Recipe, preserve schema-supported `env`, `secretKeyRef`, `envFrom`, native variables, or equivalent explicit wiring"
    );
    expect(skillGuidance).toContain(
      "`<CONNECTION>` is the uppercased connection map key without separator insertion"
    );
    expect(connectionGuidance).toContain(
      "`<CONNECTION>` is the uppercased connection map key without separator insertion"
    );
    expect(skillGuidance).toContain(
      "`<SECRETKEY>` is the uppercased authored Secret data key or Recipe `result.secrets` key"
    );
    expect(connectionGuidance).toContain(
      "a secret suffix is the uppercased authored data key or Recipe `result.secrets` key"
    );
    expect(skillGuidance).toContain(
      "The Kubernetes Container Recipe applies generated ordinary and secret-backed `CONNECTION_*` variables to both regular containers and init containers under the same precedence, disabling, and collision rules"
    );
    expect(connectionGuidance).toContain(
      "Generated ordinary and secret-backed `CONNECTION_*` variables apply to both regular containers and init containers under the same precedence, disabling, and collision rules"
    );
    expect(skillGuidance).toContain(
      "Do not migrate a working `app.bicep` without explicit user intent"
    );
    expect(connectionGuidance).toContain(
      "Do not automatically rewrite an existing working `app.bicep`"
    );
    expect(skillGuidance).toContain(
      "An authored `Radius.Security/secrets` connection uses `<secret>.id` and projects its declared data keys"
    );
    expect(connectionGuidance).toContain(
      "A connection to an authored `Radius.Security/secrets` resource uses `<secret>.id` and projects its declared data keys"
    );
    expect(skillGuidance).toContain(
      "A producer connection uses `<producer>.id` and may project ordinary properties plus keys declared by the Recipe in `result.secrets`"
    );
    expect(connectionGuidance).toContain(
      "A connection to a producer uses `<producer>.id` and may project ordinary resource properties plus secret-backed keys declared by the Recipe in `result.secrets`"
    );
    for (const guidance of [skillGuidance, connectionGuidance]) {
      expect(guidance).toContain(
        "Automatic secret-backed `CONNECTION_*` projection is Kubernetes Container Recipe behavior only"
      );
      expect(guidance).toContain("<secret>.id");
      expect(guidance).toContain("<producer>.id");
      expect(guidance).toContain("`result.secrets`");
      expect(guidance).toContain("`<producer>.properties.secrets.name`");
      expect(guidance).toContain("`properties.secrets.id` does not exist");
      expect(guidance).toContain(
        "An explicit `env` entry wins over a generated variable"
      );
      expect(guidance).toContain(
        "`disableDefaultEnvVars: true` suppresses all generated variables for that connection"
      );
      expect(guidance).toContain(
        "When an ordinary projected property and a managed secret-derived value normalize to the same generated name, the managed secret value wins"
      );
      expect(guidance).toContain(
        "When two secret-derived values normalize to the same generated name, fail rather than choose silently"
      );
      expect(guidance).not.toMatch(
        /Normalized generated-name collisions fail|Generated names that collide after normalization fail/u
      );
      expect(guidance).toMatch(
        /generated by a Recipe[\s\S]*`result\.secrets`/u
      );
      expect(guidance).toContain(
        "Azure Container Instances (ACI) behavior is unchanged and must not use this Kubernetes projection"
      );
      expect(guidance).not.toMatch(
        /github\.com\/radius-project\/(?:radius|resource-types-contrib)\/(?:pull|issues)\//u
      );
    }
    expect(connectionGuidance).toContain("Developer-owned credentials");
    expect(secretsGuidance).toContain("`CONNECTION_MYSQLSECRET_PASSWORD`");
    for (const guidance of [
      connectionGuidance,
      structureGuidance,
      runtimeGuidance,
      secretsGuidance
    ]) {
      expect(guidance).toContain("`@secure()`");
      expect(guidance).toContain("`env.value`");
      expect(guidance).toMatch(/explicit|legacy/u);
      expect(guidance).toContain("fallback");
      expect(guidance).toContain("generated Pod specification");
    }
    for (const guidance of [
      connectionGuidance,
      structureGuidance,
      runtimeGuidance
    ]) {
      expect(guidance).toMatch(
        /secretKeyRef[^\n]*<secret>\.name[^\n]*(?:native variable|compatibility fallback)/u
      );
    }

    expect(bicepBlocks.length).toBeGreaterThan(0);
    for (const block of bicepBlocks) {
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
      expect(guidance).toMatch(
        /do not start missing-model generation independently/iu
      );
      expect(guidance).toMatch(/canvas[^\n]*authoring handoff/iu);
    }
    expect(graphGuidance).toContain(
      "run the `radius-app-bicep` skill as a repair of the existing model"
    );
  });

  it("packages fail-closed guidance for developer rad resolution failures", () => {
    assertCurrentArtifact();
    const skillGuidance = readFileSync(join(DIST_SKILL, "SKILL.md"), "utf8");
    const graphGuidance = readFileSync(
      join(DIST, "skills", "radius-app-graph", "SKILL.md"),
      "utf8"
    );

    expect(skillGuidance).toMatch(
      /show-radius-type\.mjs` fails while locating, querying, or validating[^\n]*stop the modeling run, report the exact error, and follow \[When a step fails\]/u
    );
    expect(skillGuidance).toMatch(
      /This includes a missing binary, invalid or incomplete version JSON, a missing or unsupported stamped release identity, a noncanonical commit, and a pull-request release, for which no Radius Bicep types are published\./u
    );
    for (const guidance of [skillGuidance, graphGuidance]) {
      expect(guidance).toMatch(
        /never (?:download|install).*(?:rename|back up).*(?:delete|replace) a `rad` binary/isu
      );
      expect(guidance).toMatch(
        /never change or unset `RADIUS_RAD_BINARY` or `RADIUS_RAD_SKIP_VERSION_CHECK`/iu
      );
      expect(guidance).toMatch(/never search.*PATH.*\.rad\/bin.*fallback/isu);
    }
  });

  it("packages the no-install Node runtime boundary", () => {
    assertCurrentArtifact();
    const skillGuidance = readFileSync(join(DIST_SKILL, "SKILL.md"), "utf8");

    expect(skillGuidance).toContain(
      '"<loaded-node>" "<loaded-skill-base>/scripts/<script>.mjs"'
    );
    expect(skillGuidance).toMatch(
      /never as a bare `node`, `npx`, or `npm` command/u
    );
    expect(skillGuidance).toMatch(
      /Never download, install, unpack, build, or vendor a Node\.js runtime/u
    );
    expect(skillGuidance).toMatch(
      /ask the user to install Node\.js 18 or newer/u
    );
    // Every script invocation goes through the resolved interpreter; a bare
    // `node` is what sent an agent looking for a runtime to download.
    expect(skillGuidance).not.toMatch(
      /(?:^|[^-])\bnode "<loaded-skill-base>\/scripts\//u
    );
  });

  it("packages the Bicep checker exit-code contract", () => {
    assertCurrentArtifact();
    const skillGuidance = readFileSync(join(DIST_SKILL, "SKILL.md"), "utf8");
    const exitTwoRow = skillGuidance
      .split(/\r?\n/u)
      .find((line) => line.startsWith("| `2`"));

    expect(skillGuidance).toContain(
      "Only exit `1` permits a model edit in response to checker output."
    );
    expect(exitTwoRow).toContain(
      "Stop the run and follow [When a step fails](#when-a-step-fails)."
    );
    expect(exitTwoRow).not.toContain("--abort");
    const failureGuidance = skillGuidance.split("### When a step fails")[1];
    expect(failureGuidance).toMatch(
      /On checker exit `2` or any transient failure[^\n]*`radius_complete_app_authoring`[^\n]*`requestToken`[^\n]*`outcome: "cancel"`/u
    );
    expect(skillGuidance).not.toContain("--managed-final");
    expect(failureGuidance).toMatch(
      /For a standalone run only, discard the run with:\n\n```text\n[^\n]*promote-app-model\.mjs" --abort --staging "<staging-dir>"/u
    );
    expect(failureGuidance).toMatch(
      /radius_report_modeling_failure[^\n]*while the token is live, before any cancellation/u
    );
    expect(exitTwoRow).toContain(
      "Report the exact checker failure and state that no application model was written."
    );
    expect(exitTwoRow).toContain(
      "Do not edit the model based on this result, write `app.origin.json`, publish, or claim that the model compiled."
    );
    expect(skillGuidance).toContain(
      "These codes apply only to `validate-bicep.mjs`."
    );
    expect(skillGuidance).toContain(
      "counting reserved validation attempts in that run's `run.json`"
    );
    expect(skillGuidance).toContain(
      "An unavailable check still consumes its reserved attempt."
    );
    expect(skillGuidance).toContain(
      '"<loaded-node>" "<loaded-skill-base>/scripts/validate-bicep.mjs" <staging-dir>/app.bicep'
    );
    expect(skillGuidance).not.toContain(
      '"<loaded-node>" "<loaded-skill-base>/scripts/validate-bicep.mjs" .radius/app.bicep'
    );
  });

  it("packages the schema-sensitivity credential contract, not a property-name rule", () => {
    assertCurrentArtifact();
    const readGuidance = (relativePath: string): string =>
      readFileSync(join(DIST_SKILL, relativePath), "utf8");
    const secretsGuidance = readGuidance("references/secrets-handling.md");
    const structureGuidance = readGuidance(
      "references/bicep-structure-rules.md"
    );
    const skillGuidance = readGuidance("SKILL.md");
    const namingGuidance = readGuidance("references/naming-conventions.md");

    for (const guidance of [
      secretsGuidance,
      structureGuidance,
      skillGuidance
    ]) {
      expect(guidance).toContain("`x-radius-sensitive: true`");
      expect(guidance).toContain("`Radius.Data/mySqlDatabases.password`");
      expect(guidance).toContain("`Radius.Messaging/rabbitMQ.password`");
      // The regressed guidance keyed the decision on the property's name, so a
      // reference property named `password` was assigned the raw secure param.
      expect(guidance).not.toMatch(/`secretName`[,:]? (?:create|author)/u);
    }
    expect(secretsGuidance).toContain(
      "Decide each credential input from the schema, never from the property's name"
    );
    expect(structureGuidance).toContain(
      "classified by sensitivity rather than by property name"
    );
    expect(skillGuidance).toContain(
      "classified by sensitivity and never by property name"
    );
    expect(skillGuidance).toContain(
      "classified from the schema rather than from the property's name"
    );
    expect(secretsGuidance).toContain(
      "A property named `password` may be either kind, and a reference property may be named `password`, `passwordSecret`, or `secretName`"
    );
    expect(secretsGuidance).toContain(
      "Never assign a `@secure()` parameter to a reference property"
    );
    expect(structureGuidance).toContain(
      "never a `@secure() param` (`Radius.Messaging/rabbitMQ.password`"
    );
    expect(skillGuidance).toContain(
      "no `@secure() param` is assigned to a reference property"
    );

    const bicepBlocks = filesUnder(DIST_SKILL)
      .filter((path) => path.endsWith(".md"))
      .flatMap((path) => [
        ...readFileSync(path, "utf8").matchAll(
          /```bicep\r?\n([\s\S]*?)\r?\n```/gu
        )
      ])
      .map((match) => match[1]);
    const rabbitmqExample = bicepBlocks.find((block) =>
      block.includes("'Radius.Messaging/rabbitMQ@")
    );
    expect(rabbitmqExample).toBeDefined();
    expect(rabbitmqExample).toMatch(/password:\s*rabbitmqCredentials\.id\b/u);
    expect(rabbitmqExample).toContain(
      "resource rabbitmqCredentials 'Radius.Security/secrets"
    );
    expect(rabbitmqExample).not.toMatch(
      /^\s*password:\s*rabbitmqPassword\s*$/mu
    );
    // `username` is the default the broker is provisioned with, not a value
    // copied from the application's existing deployment.
    expect(rabbitmqExample).toMatch(
      /username:\s*'myadmin'\s*\/\/ default username/u
    );
    expect(rabbitmqExample).not.toMatch(/username:[^\n]*derived from source/u);
    // Every consumer must authenticate as the broker's username, so the
    // example binds consumers to the resource rather than to a second copy.
    expect(rabbitmqExample).toMatch(
      /ORDER_QUEUE_USERNAME:\s*\{\s*value:\s*rabbitmq\.properties\.username\b/u
    );
    expect(rabbitmqExample?.match(/'myadmin'/gu)).toHaveLength(1);
    // A username set by Compose and read from an environment variable is the
    // case that looked like a requirement; the rule table pins it to myadmin.
    expect(secretsGuidance).toMatch(
      /\|\s*`process\.env\.ORDER_QUEUE_USERNAME`, which Compose sets to `username`\s*\|\s*2\s*\|\s*`myadmin`; set `ORDER_QUEUE_USERNAME`\s*\|/u
    );
    // A cloud database admin login can't be renamed, so any run that writes
    // over an existing model, refresh or regenerate, must keep its username.
    expect(secretsGuidance).toContain(
      "This applies to every run that writes over an existing `.radius/app.bicep`, whether the canvas asked for a refresh or the user asked to regenerate."
    );
    expect(namingGuidance).toContain(
      "When an existing `.radius/app.bicep` already sets it on the same resource, keep that value, whether the run is a refresh or a regenerate."
    );
    expect(secretsGuidance).toContain(
      "If the user asks to change it, keep the existing value, tell them the change may require replacing the service, and change it only after they confirm."
    );
    expect(secretsGuidance).not.toContain("unless the user asks to change it");
    // A refresh skips choosing a new username but still traces consumers, so a
    // fixed literal that differs from the kept value stops the run.
    expect(secretsGuidance).toContain(
      "Still trace every consumer: re-bind each one to the kept value"
    );
    expect(secretsGuidance).not.toContain("skip the rules below");
    // Every one-source form the rule allows must pass the checklists, or a
    // valid model would be rejected.
    for (const guidance of [secretsGuidance, skillGuidance]) {
      expect(guidance).toContain(
        "`<resource>.properties.username`, the generated `CONNECTION_<CONNECTION>_USERNAME`, one shared `var`, or the schema's authored Secret through `secretKeyRef`"
      );
    }
    // The SKILL.md refresh rule and checklist must allow the same confirmed
    // change as the detailed rule.
    expect(skillGuidance).toContain(
      "Keep every provisioned service username the existing model sets, unless the user confirms a change after being told it may require replacing the service."
    );
    expect(skillGuidance).toContain(
      "A model generated over an existing one keeps the username the existing model set, unless the user confirmed a change."
    );
    // Neither the generic Secret example nor runtime composition may read as
    // permission for a second username copy.
    expect(structureGuidance).toContain(
      "This example puts a username in a Secret, which applies only when the consuming schema reads the username from that Secret."
    );
    expect(secretsGuidance).toContain(
      "Bind a username the way [One username, one source](#one-username-one-source) requires, never as a separate literal."
    );
    expect(secretsGuidance).not.toContain(
      "Bind nonsecret host, port, database, and username values from verified outputs or literals."
    );
    expect(secretsGuidance).toContain(
      "if the profile sets none either, stop and report that the username source could not be found"
    );
    expect(secretsGuidance).toMatch(
      /\|\s*`amqp\.connect\('amqp:\/\/guest:guest@' \+ host\)`\s*\|\s*3\s*\|\s*stop and report/u
    );
    // A fixed literal on one consumer decides the resource's username, and a
    // conflicting request or second literal stops the run.
    expect(secretsGuidance).toContain(
      "Stop and report the conflict when two consumers fix different literals, or when the user asks for a username that differs from a fixed literal."
    );
    expect(secretsGuidance).toContain(
      "If a consumer cannot read that Secret, for example because its username is a fixed literal, stop and report it."
    );
    // A shared username var must land in the same place with the same name
    // on every regeneration.
    expect(secretsGuidance).toContain(
      "declare the value once as `var <resourceSymbolicName>Username`"
    );
    expect(skillGuidance).toContain(
      "then `param` declarations, then `var` declarations, then the `Radius.Core/applications` resource"
    );
    const azureGuidance = readGuidance(
      "references/azure-provider-value-rules.md"
    );
    expect(namingGuidance).toContain(
      "(secrets-handling.md#provisioned-service-usernames)"
    );
    expect(azureGuidance).toContain(
      "(secrets-handling.md#provisioned-service-usernames)"
    );
    expect(structureGuidance).toContain(
      "(secrets-handling.md#one-username-one-source)"
    );
    expect(secretsGuidance).toContain(
      "Writing `password: rabbitmqPassword` here deploys a broken application"
    );
    expect(secretsGuidance).toContain(
      "a password is not a lowercase RFC 1123 subdomain"
    );

    // The MySQL example must keep the opposite, inline form so both
    // conventions ship side by side.
    const mysqlExample = bicepBlocks.find((block) =>
      block.includes("resource mysql 'Radius.Data/mySqlDatabases@")
    );
    expect(mysqlExample).toBeDefined();
    expect(mysqlExample).toMatch(/^\s*password:\s*password\s*$/mu);
  });

  it("packages the app-native configuration format contract", () => {
    assertCurrentArtifact();
    const readGuidance = (relativePath: string): string =>
      readFileSync(join(DIST_SKILL, relativePath), "utf8");
    const connectionGuidance = readGuidance(
      "references/connection-conventions.md"
    );
    const secretsGuidance = readGuidance("references/secrets-handling.md");
    const skillGuidance = readGuidance("SKILL.md");
    const guidanceDocs = [connectionGuidance, secretsGuidance, skillGuidance];

    for (const guidance of guidanceDocs) {
      expect(guidance).toMatch(
        /read the application code|trace every app-native|traced through checked-in source/iu
      );
      expect(guidance).toMatch(
        /exact (?:format that parser expects|syntax that parser accepts)/iu
      );
      expect(guidance).toMatch(
        /\bsafe(?:,\s+proven)?\s+runtime\s+(?:path|composition)\b/iu
      );
    }
    expect(connectionGuidance).toContain(
      "do not remap the Recipe `url` to a native setting merely because both are strings or use the same protocol"
    );
    expect(connectionGuidance).toContain(
      "otherwise report the gap and stop before publishing the model"
    );
    expect(secretsGuidance).toContain(
      "including separators, option names, encoding, TLS flags, and whether it expects one aggregate value or discrete fields"
    );
    expect(secretsGuidance).toContain(
      "Bind a Recipe output directly only when it matches that exact format"
    );
    expect(skillGuidance).toContain(
      "A package name alone, a string type, a credential-like variable name, a shared protocol, or a direct `secretKeyRef` is not proof"
    );
    expect(skillGuidance).toContain("`aggregate-secret-alias`");
    expect(secretsGuidance).toContain(
      "As a conservative executable backstop, `validate-bicep.mjs` rejects a Recipe-managed aggregate secret key"
    );
    for (const guidance of guidanceDocs) {
      expect(guidance).not.toContain("StackExchange.Redis");
    }
    const checker = readFileSync(
      join(DIST_SKILL, "scripts", "validate-bicep.mjs"),
      "utf8"
    );
    expect(checker).toContain("aggregate-secret-alias");
  });

  it("packages the exact-data-key contract for authored reference Secrets", () => {
    assertCurrentArtifact();
    const readGuidance = (relativePath: string): string =>
      readFileSync(join(DIST_SKILL, relativePath), "utf8");
    const secretsGuidance = readGuidance("references/secrets-handling.md");
    const skillGuidance = readGuidance("SKILL.md");

    expect(secretsGuidance).toContain(
      "the authored Secret must expose the value under the exact data key the consuming schema names, matching case"
    );
    expect(secretsGuidance).toContain(
      "Data keys are case-sensitive. Do not uppercase them by convention"
    );
    expect(secretsGuidance).toContain(
      "do not assume the key matches the property name, the resource name, or the application's environment-variable name"
    );
    expect(secretsGuidance).toContain(
      "Every `secretKeyRef.key` that reads the same authored Secret must use that same exact key"
    );
    expect(secretsGuidance).toContain(
      "Read the required key from the consuming type's schema description"
    );
    expect(secretsGuidance).toContain(
      "Authoring that data key as `PASSWORD` fails even though the Bicep compiles and the resource ID is correct"
    );
    expect(secretsGuidance).toContain("`CreateContainerConfigError`");
    expect(skillGuidance).toContain(
      "the exact case-sensitive data key the consuming schema names (`password`, not `PASSWORD`)"
    );

    const bicepBlocks = filesUnder(DIST_SKILL)
      .filter((path) => path.endsWith(".md"))
      .flatMap((path) => [
        ...readFileSync(path, "utf8").matchAll(
          /```bicep\r?\n([\s\S]*?)\r?\n```/gu
        )
      ])
      .map((match) => match[1]);

    // The authored Secret and every reader of it must agree on the exact
    // lowercase key the rabbitMQ Recipe hardcodes.
    const rabbitmqExample = bicepBlocks.find((block) =>
      block.includes("'Radius.Messaging/rabbitMQ@")
    );
    expect(rabbitmqExample).toBeDefined();
    expect(rabbitmqExample).toMatch(
      /data:\s*\{\s*password:\s*\{\s*value:\s*rabbitmqPassword\s*\}/u
    );
    expect(rabbitmqExample).not.toMatch(/^\s*PASSWORD:/mu);

    const rabbitmqConsumers = bicepBlocks.filter(
      (block) =>
        block.includes("secretName: rabbitmqCredentials.name") &&
        block.includes("secretKeyRef")
    );
    // The broker example and the standalone consumer snippet both read this
    // Secret, so every reader is checked rather than the first one found.
    expect(rabbitmqConsumers.length).toBeGreaterThanOrEqual(2);
    for (const consumer of rabbitmqConsumers) {
      expect(consumer).toMatch(/key:\s*'password'/u);
      expect(consumer).not.toMatch(/key:\s*'PASSWORD'/u);
    }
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
    const skillGuidance = readFileSync(join(DIST_SKILL, "SKILL.md"), "utf8");

    // The two scripts never import each other, so the staged file name is the
    // whole of their contract. A build that packaged one side's name and not
    // the other's would ship a checker that silently never finds the evidence.
    for (const script of [resolverScript, checkerScript]) {
      expect(script).toContain('"resolved-types.json"');
      expect(script).toContain("contractVersion");
    }
    expect(checkerScript).toContain("secure-parameter-target");
    expect(skillGuidance).toContain("resolved-types.json");

    // The checker verifies where a credential is assigned, not the authored
    // Secret's data key. Layer 1's data-key rule has no mechanical guard, so
    // the guidance must not let "the checker enforces this" read as covering
    // it — that false confidence is the failure mode this stack exists to fix.
    // The guidance now names two checks, so the caveat has to exclude both.
    const secretsGuidance = readFileSync(
      join(DIST_SKILL, "references", "secrets-handling.md"),
      "utf8"
    );
    expect(secretsGuidance).toContain(
      "the data-key contract below is not verified anywhere"
    );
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
        SOURCE_CODE_REFERENCE,
        join(
          installDir,
          "skills",
          "radius-app-bicep",
          "references",
          "source-code-references.md"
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
      asset: "radius-app-bicep skill",
      missingAsset: ["radius-app-bicep"],
      expectedError: "Could not resolve",
      expectedPath: "app-model-staging.mjs"
    },
    {
      asset: "source-reference guide",
      missingAsset: [
        "radius-app-bicep",
        "references",
        "source-code-references.md"
      ],
      expectedError:
        "[canvas] install copy failed: Missing required local-install asset:",
      expectedPath: "source-code-references.md"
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
