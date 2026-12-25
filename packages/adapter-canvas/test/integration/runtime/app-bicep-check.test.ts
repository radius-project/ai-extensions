import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, it, test } from "vitest";
import { beginManagedRun } from "../../../../../extensions/radius/skills/radius-app-bicep/scripts/app-model-staging.mjs";
import {
  REPAIR_ATTEMPT_BUDGET,
  REPAIR_COMPILE_LIMIT,
  REPEATED_FAILURE_MESSAGE,
  STAGING_DIR_PREFIX,
  STAGING_RUN_RECORD,
  evaluateRepairAttempt,
  fingerprintCompilerOutput,
  isRepeatedFailure,
  parseRepairState
} from "@radius-project/core/modeling";
import {
  githubSourceReferenceUrl,
  srcPathFromRef
} from "@radius-project/react-graph/presentation";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../.."
);
const checker = path.join(
  root,
  "extensions",
  "radius",
  "skills",
  "radius-app-bicep",
  "scripts",
  "validate-bicep.mjs"
);
const executable = process.platform === "win32" ? "bicep.exe" : "bicep";
const temporaryDirectories = new Set<string>();

// A wrong relative depth here would spawn Node against a missing script, which
// exits 1 rather than the checker's exit 2 for a missing managed Bicep binary.
// Check the path explicitly so that failure names the broken test setup.
assert.ok(fs.existsSync(checker), `checker script not found: ${checker}`);

// Windows can keep files in a temp folder locked briefly after the child
// process that used them exits, so retry the removal like the other
// Windows-sensitive tests do.
const WINDOWS_LOCKED_REMOVAL = {
  recursive: true,
  force: true,
  maxRetries: 10,
  retryDelay: 100
};

afterEach(() => {
  for (const directory of temporaryDirectories) {
    fs.rmSync(directory, WINDOWS_LOCKED_REMOVAL);
  }
  temporaryDirectories.clear();
}, 30_000);

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "app-bicep-check-"));
  temporaryDirectories.add(directory);
  return directory;
}

interface ExecutableHomeFs {
  mkdtemp(prefix: string): string;
  mkdir(directory: string): void;
  copyFile(source: string, destination: string): void;
  chmod(file: string, mode: number): void;
  remove(directory: string): void;
}

interface ExecutableHome {
  path(): string;
  cleanup(): void;
}

const nodeExecutableHomeFs: ExecutableHomeFs = {
  mkdtemp: (prefix) => fs.mkdtempSync(prefix),
  mkdir: (directory) => {
    fs.mkdirSync(directory, { recursive: true });
  },
  copyFile: (source, destination) => {
    fs.copyFileSync(source, destination);
  },
  chmod: (file, mode) => {
    // Windows has no mode bits, so the port models "make this executable" and
    // this adapter is where that becomes a no-op.
    if (process.platform === "win32") {
      return;
    }
    fs.chmodSync(file, mode);
  },
  remove: (directory) => {
    fs.rmSync(directory, WINDOWS_LOCKED_REMOVAL);
  }
};

// The checker resolves the managed Bicep binary from the home directory but
// resolves the driver script from the application's own directory, so one home
// shared by every case still gives each case its own driver. Installing the
// ~78 MB stand-in per case instead made each test copy the Node binary, because
// Windows refuses to hardlink it out of C:\Program Files, and made each cleanup
// delete a file that size.
function executableHome(
  source: string,
  io: ExecutableHomeFs = nodeExecutableHomeFs
): ExecutableHome {
  // The directory is tracked separately from the installed binary so a failed
  // installation is still cleaned up, while only a home that actually holds the
  // binary is ever handed to a case. Both a failure and a cleanup latch: the
  // first because retrying the ~78 MB copy for each of the remaining cases would
  // spend the rest of the run on the I/O this shared home exists to avoid, and
  // would report the same low-level error 60-odd times instead of once; the
  // second because a home minted after `afterAll` would have nothing left to
  // remove it.
  let created: string | undefined;
  let installed: string | undefined;
  let failure: Error | undefined;
  let closed = false;

  function install(): string {
    const home = io.mkdtemp(path.join(os.tmpdir(), "app-bicep-check-home-"));
    created = home;
    const bicep = path.join(
      home,
      ".radius",
      "ai-extensions",
      "bin",
      executable
    );
    io.mkdir(path.dirname(bicep));
    io.copyFile(source, bicep);
    // `copyFile` gives the destination the source's mode, but that mode is still
    // filtered through the umask, so ask for the execute bit explicitly.
    io.chmod(bicep, 0o755);
    return home;
  }

  return {
    path() {
      if (closed) {
        throw new Error("the shared stand-in home has already been removed");
      }
      if (failure !== undefined) {
        throw failure;
      }
      if (installed === undefined) {
        try {
          installed = install();
        } catch (error) {
          failure = error instanceof Error ? error : new Error(String(error));
          throw failure;
        }
      }
      return installed;
    },
    cleanup() {
      closed = true;
      const directory = created;
      created = undefined;
      installed = undefined;
      if (directory !== undefined) {
        io.remove(directory);
      }
    }
  };
}

const sharedHome = executableHome(fs.realpathSync(process.execPath));

afterAll(() => {
  sharedHome.cleanup();
});

// The cases below drive `executableHome` through a fake filesystem, so unlike
// the rest of the file they spawn nothing. They live here rather than in `src/`
// because the thing they cover is this suite's own fixture, which exists only to
// serve the child-process cases it sits next to.
function recordedHomeFs(failures: { mkdir?: number; copyFile?: number } = {}) {
  const created: string[] = [];
  const attempted: string[] = [];
  const installed: string[] = [];
  const executables: string[] = [];
  const removed: string[] = [];
  let directories = 0;
  let mkdirs = 0;
  let copies = 0;
  const io: ExecutableHomeFs = {
    mkdtemp(prefix) {
      directories += 1;
      const directory = `${prefix}${directories}`;
      created.push(directory);
      return directory;
    },
    mkdir() {
      mkdirs += 1;
      if (mkdirs <= (failures.mkdir ?? 0)) {
        throw new Error("mkdir failed");
      }
    },
    copyFile(_source, destination) {
      copies += 1;
      attempted.push(destination);
      if (copies <= (failures.copyFile ?? 0)) {
        throw new Error("copy failed");
      }
      installed.push(destination);
    },
    chmod(file) {
      executables.push(file);
    },
    remove(directory) {
      removed.push(directory);
    }
  };
  return { io, created, attempted, installed, executables, removed };
}

function captureError(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof Error);
    return error;
  }
  assert.fail("expected the call to throw");
}

test("installs the shared stand-in binary once for repeated use", () => {
  const { io, created, installed, executables } = recordedHomeFs();
  const home = executableHome("node", io);

  const first = home.path();

  assert.equal(home.path(), first);
  assert.deepEqual(created, [first]);
  assert.deepEqual(installed, [
    path.join(first, ".radius", "ai-extensions", "bin", executable)
  ]);
  assert.deepEqual(executables, installed);
});

test("removes a stand-in home left behind by a failed copy", () => {
  const { io, created, removed } = recordedHomeFs({ copyFile: 1 });
  const home = executableHome("node", io);

  assert.throws(() => home.path(), /copy failed/u);
  home.cleanup();

  assert.equal(created.length, 1);
  assert.deepEqual(removed, created);
});

test("removes a stand-in home left behind by a failed directory creation", () => {
  const { io, created, attempted, removed } = recordedHomeFs({ mkdir: 1 });
  const home = executableHome("node", io);

  assert.throws(() => home.path(), /mkdir failed/u);
  home.cleanup();

  assert.equal(created.length, 1);
  assert.deepEqual(attempted, []);
  assert.deepEqual(removed, created);
});

test("reuses the first installation failure instead of copying again", () => {
  const { io, created, attempted, installed } = recordedHomeFs({ copyFile: 1 });
  const home = executableHome("node", io);
  const first = captureError(() => home.path());

  const second = captureError(() => home.path());

  assert.equal(second, first);
  assert.match(first.message, /copy failed/u);
  assert.equal(created.length, 1);
  assert.equal(attempted.length, 1);
  assert.deepEqual(installed, []);
});

test("removes the shared stand-in home only once", () => {
  const { io, created, removed } = recordedHomeFs();
  const home = executableHome("node", io);
  home.path();

  home.cleanup();
  home.cleanup();

  assert.deepEqual(removed, created);
});

test("refuses to hand out a stand-in home after cleanup", () => {
  const { io, created, removed } = recordedHomeFs();
  const home = executableHome("node", io);
  home.path();
  home.cleanup();

  assert.throws(() => home.path(), /already been removed/u);
  assert.equal(created.length, 1);
  assert.deepEqual(removed, created);
});

test("removes nothing when no stand-in home was created", () => {
  const { io, removed } = recordedHomeFs();

  executableHome("node", io).cleanup();

  assert.deepEqual(removed, []);
});

const fakeJsonRpcServer = path.join(
  root,
  "packages",
  "adapter-canvas",
  "test",
  "support",
  "fake-bicep-jsonrpc.mjs"
);

// The checker asks Bicep which files the compile reads before compiling, by
// running `bicep jsonrpc --stdio`; the stand-in resolves `jsonrpc` from the
// model's directory the same way it resolves the `build` driver.
function installFakeJsonRpc(directory: string): void {
  fs.writeFileSync(
    path.join(directory, "jsonrpc"),
    `import(${JSON.stringify(pathToFileURL(fakeJsonRpcServer).href)});\n`
  );
}

function fakeBicep(
  directory: string,
  compilerOutput: string,
  status: number,
  compiledOutput = "{}"
): NodeJS.ProcessEnv {
  const home = sharedHome.path();
  installFakeJsonRpc(directory);
  const driver = path.join(directory, "build");
  fs.writeFileSync(
    driver,
    [
      "if (!process.argv.includes('--diagnostics-format') || !process.argv.includes('sarif')) process.exit(2);",
      `process.stdout.write(${JSON.stringify(compiledOutput)});`,
      `process.stderr.write(${JSON.stringify(compilerOutput)});`,
      `process.exit(${status});`,
      ""
    ].join("\n")
  );
  return { HOME: home, USERPROFILE: home };
}

function runChecker(directory: string, env: NodeJS.ProcessEnv, appSource = "") {
  const app = path.join(directory, "app.bicep");
  fs.writeFileSync(app, appSource);
  return spawnSync(process.execPath, [checker, app], {
    encoding: "utf8",
    env: { ...process.env, ...env }
  });
}

test.skipIf(process.platform === "win32")(
  "reconciles an existing 0.42.1 compiler before both GHCR checker processes",
  () => {
    const directory = temporaryDirectory();
    fakeBicep(directory, sarif([]), 0);
    const bin = path.join(directory, ".radius", "ai-extensions", "bin");
    fs.mkdirSync(bin, { recursive: true });
    const bicep = path.join(bin, "bicep");
    fs.writeFileSync(
      bicep,
      "#!/bin/sh\n[ \"$1\" = --version ] || exit 1\necho 'Bicep CLI version 0.42.1 (old)'\n",
      { mode: 0o755 }
    );
    const replacement = `#!/bin/sh
if [ "$1" = --version ]; then echo 'Bicep CLI version 0.46.1 (new)'; exit 0; fi
exec "${process.execPath}" "$@"
`;
    fs.writeFileSync(path.join(bin, "replacement"), replacement);
    fs.writeFileSync(
      path.join(bin, "rad"),
      '#!/bin/sh\nset -eu\n[ "$1 $2" = "bicep download" ]\ncp "$(dirname "$0")/replacement" "$BICEP"\n',
      { mode: 0o755 }
    );
    writeBicepConfig(directory, {
      extensions: {
        radius: "br:ghcr.io/radius-project/bicep-types-radius:edge"
      }
    });
    const result = runChecker(directory, {
      HOME: directory,
      USERPROFILE: directory,
      RADIUS_RAD_BINARY: ""
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(bicep, "utf8"), replacement);
  }
);

// Runs the checker against files that are already in place, for the cases that
// make the directory unwritable: runChecker rewrites app.bicep on every call,
// which the lock would block before the checker ever started.
function rerunChecker(directory: string, env: NodeJS.ProcessEnv) {
  return spawnSync(
    process.execPath,
    [checker, path.join(directory, "app.bicep")],
    {
      encoding: "utf8",
      env: { ...process.env, ...env }
    }
  );
}

function sarif(results: unknown[]): string {
  return JSON.stringify({ runs: [{ results }] });
}

function bicepFixture(name: string, file = "compiled.json"): string {
  return fs.readFileSync(
    path.join(
      root,
      "packages",
      "adapter-canvas",
      "test",
      "fixtures",
      "app-bicep-check",
      name,
      file
    ),
    "utf8"
  );
}

test.each([
  "aggregate-secret-alias",
  "aggregate-secret-module",
  "aks-store-demo-after",
  "aks-store-demo-before",
  "interpolated-ref",
  "local-module-ref",
  "username-copy"
])("keeps captured %s output on the documented Bicep version", (fixture) => {
  const compiled = JSON.parse(bicepFixture(fixture)) as {
    metadata?: { _generator?: { version?: string } };
  };

  assert.equal(compiled.metadata?._generator?.version, "0.42.1.51946");
});

const containerImageType = "Radius.Compute/containerImages@2025-08-01-preview";
const fullSha = "a".repeat(40);
const interpolatedGitRef =
  "[format('git::https://github.com/example/app.git?ref={0}', parameters('gitRef'))]";

function radiusResource<T extends object>(type: string, properties: T) {
  return {
    type,
    properties: {
      properties: { codeReference: "src/resource.ts#L1", ...properties }
    }
  };
}

function imageResource(source: unknown) {
  return radiusResource(containerImageType, {
    build: { source }
  });
}

function localModule(
  source: string,
  parameters: object = {},
  parameterValues: object = {}
) {
  return localModuleResources(
    { image: imageResource(source) },
    parameters,
    parameterValues
  );
}

function localModuleResources(
  resources: object,
  parameters: object = {},
  parameterValues: object = {},
  variables?: object
) {
  return {
    type: "Microsoft.Resources/deployments",
    properties: {
      parameters: parameterValues,
      template: {
        resources,
        parameters,
        ...(variables === undefined ? {} : { variables })
      }
    }
  };
}

function template(
  resources: object,
  parameters: object = {},
  variables?: object
): string {
  return JSON.stringify({
    resources,
    parameters,
    ...(variables === undefined ? {} : { variables })
  });
}

test("passes a warning-free Bicep compilation", () => {
  const directory = temporaryDirectory();
  const result = runChecker(directory, fakeBicep(directory, sarif([]), 0));
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});

test("fails when a non-application Radius resource has no durable source reference", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    web: {
      type: "Radius.Compute/containers@2025-08-01-preview",
      properties: { properties: {} }
    },
    app: {
      type: "Radius.Core/applications@2025-08-01-preview",
      properties: { properties: {} }
    }
  });

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /source-code-reference/u);
  assert.match(result.stderr, /web\.properties\.codeReference/u);
  assert.doesNotMatch(result.stderr, /app\.properties\.codeReference/u);
});

test("explains how to update a custom type missing source-reference support", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    queue: {
      type: "Radius.Resources/queues@2025-08-01-preview",
      properties: { properties: {} }
    }
  });

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /add the optional codeReference string property/u
  );
  assert.match(result.stderr, /republish custom-types\.tgz/u);
});

test.each([
  "/src/app.ts",
  "src\\app.ts",
  "../src/app.ts",
  "src/app.ts#L0",
  "src/app.ts#not-a-line",
  "http://github.com/acme/app/blob/main/src/app.ts",
  "https://example.com/acme/app/blob/main/src/app.ts",
  "https://github.com/acme/app/tree/main/src",
  "https://github.com/acme/app/blob/main/src/app.ts?plain=1",
  "https://github.com/acme/app/blob/main/src/app.ts#L0",
  "https://github.com/acme/app/blob/main/src/\napp.ts",
  " src/app.ts",
  "src/app.ts\nforged diagnostic",
  "[concat('src/', 'app.ts')]"
])("fails for an unsafe source reference: %s", (codeReference) => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    web: radiusResource("Radius.Compute/containers@2025-08-01-preview", {
      codeReference
    })
  });

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /repo-relative worktree path/u);
  if (codeReference === "src\\app.ts" || codeReference === "/src/app.ts") {
    // Authoring rejects platform-specific separators, while rendering keeps
    // legacy separators and a legacy leading slash readable in persisted graphs.
    assert.equal(srcPathFromRef(codeReference), "src/app.ts");
  } else {
    assert.equal(githubSourceReferenceUrl(codeReference), "");
    assert.equal(srcPathFromRef(codeReference), "");
  }
});

test.each([
  "src/app.ts",
  "src/app.ts#L12",
  "https://github.com/acme/app/blob/main/src/app.ts",
  "https://github.com/acme/app/blob/feature/source-links/src/app.ts#L12"
])("accepts a valid source reference: %s", (codeReference) => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    web: radiusResource("Radius.Compute/containers@2025-08-01-preview", {
      codeReference
    })
  });

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.ok(
    githubSourceReferenceUrl(codeReference) || srcPathFromRef(codeReference)
  );
});

const containersType = "Radius.Compute/containers@2025-08-01-preview";

function containerEnv(env: object, containerKey = "web") {
  return radiusResource(containersType, {
    containers: { [containerKey]: { env } }
  });
}

function containerConnections(connections: unknown) {
  return radiusResource(containersType, {
    containers: { web: { image: "example/web:latest" } },
    connections
  });
}

describe("connections kept from the published model", () => {
  const databaseType = "Radius.Data/postgreSqlDatabases@2025-08-01-preview";
  const secretType = "Radius.Security/secrets@2025-08-01-preview";

  function runAgainstBaseline(model: object, baseline: object, status = 0) {
    const directory = temporaryDirectory();
    const baselineDirectory = temporaryDirectory();
    fakeBicep(baselineDirectory, sarif([]), status, template(baseline));
    fs.writeFileSync(path.join(baselineDirectory, "app.bicep"), "");
    const app = path.join(directory, "app.bicep");
    fs.writeFileSync(app, "");
    return spawnSync(
      process.execPath,
      [checker, app, "--baseline", path.join(baselineDirectory, "app.bicep")],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          ...fakeBicep(directory, sarif([]), 0, template(model))
        }
      }
    );
  }

  const db = radiusResource(databaseType, {});
  const published = { db, web: { ...containerEnv({}), dependsOn: ["db"] } };

  it("fails when a workload reaches its database only through a secret", () => {
    const result = runAgainstBaseline(
      {
        db,
        credentials: { ...radiusResource(secretType, {}), dependsOn: ["db"] },
        web: { ...containerEnv({}), dependsOn: ["credentials"] }
      },
      published
    );

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /error connection-lost: web: the published model connects web to db/u
    );
    assert.match(
      result.stderr,
      /connections: \{ db: \{ source: db\.id, disableDefaultEnvVars: true \} \}/u
    );
  });

  it("accepts a workload that keeps its own connection", () => {
    const result = runAgainstBaseline(
      {
        db,
        credentials: { ...radiusResource(secretType, {}), dependsOn: ["db"] },
        web: { ...containerEnv({}), dependsOn: ["db", "credentials"] }
      },
      published
    );

    assert.equal(result.status, 0, result.stderr);
  });

  it("stops when the published model does not compile", () => {
    const result = runAgainstBaseline(published, published, 1);

    assert.equal(result.status, 2);
    assert.match(
      result.stderr,
      /could not be compiled to compare its connections/u
    );
  });

  it("compares a connection to one instance of a resource loop", () => {
    const caches = {
      ...radiusResource("Radius.Data/redisCaches@2025-08-01-preview", {}),
      copy: { name: "caches", count: 2 }
    };
    const looped = (index: number) => ({
      caches,
      web: {
        ...containerEnv({}),
        dependsOn: [`[format('caches[{0}]', ${index})]`]
      }
    });

    assert.equal(runAgainstBaseline(looped(0), looped(0)).status, 0);
    const result = runAgainstBaseline(looped(1), looped(0));
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /connection-lost: web: the published model connects web to caches\[0\]/u
    );
    assert.match(
      result.stderr,
      /connections: \{ caches: \{ source: caches\[0\]\.id/u
    );
  });
});

describe("provider value rules", () => {
  const mySqlType = "Radius.Data/mySqlDatabases@2025-08-01-preview";

  function runWithProvider(
    args: string[],
    compiled = template({
      db: radiusResource(mySqlType, {
        database: "mysql",
        username: "myadmin"
      })
    })
  ) {
    const directory = temporaryDirectory();
    const app = path.join(directory, "app.bicep");
    fs.writeFileSync(app, "");
    return spawnSync(process.execPath, [checker, app, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        ...fakeBicep(directory, sarif([]), 0, compiled)
      }
    });
  }

  it("fails on a value that the selected provider rejects", () => {
    const azure = runWithProvider(["--provider", "azure"]);
    assert.equal(azure.status, 1);
    assert.match(
      azure.stderr,
      /error provider-value: db\.properties\.database: "mysql" is a schema that Azure creates on every MySQL flexible server\. If the app reads this value from a setting/u
    );

    const aws = runWithProvider(["--provider", "aws"]);
    assert.equal(aws.status, 1);
    assert.match(
      aws.stderr,
      /db\.properties\.database: "mysql" is a reserved word in Amazon RDS for MySQL\./u
    );

    const none = runWithProvider([]);
    assert.equal(none.status, 0, none.stderr);
  });

  it("checks a local module with the value that its caller passes", () => {
    const result = runWithProvider(
      ["--provider", "aws"],
      template(
        {
          data: localModuleResources(
            {
              db: radiusResource(mySqlType, {
                database: "[parameters('databaseName')]",
                username: "myadmin"
              })
            },
            { databaseName: { type: "string" } },
            { databaseName: { value: "[parameters('name')]" } }
          )
        },
        { name: { type: "string", defaultValue: "mysql" } }
      )
    );
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /error provider-value: data\.db\.properties\.database: "mysql" is a reserved word in Amazon RDS for MySQL\./u
    );
  });

  it("fails closed on Azure for a module tls that its caller passes from a variable", () => {
    const compiled = JSON.parse(
      template({
        data: localModuleResources(
          {
            db: radiusResource(mySqlType, {
              database: "app",
              username: "myadmin",
              tls: "[parameters('tls')]"
            })
          },
          { tls: { type: "string" } },
          { tls: { value: "[variables('policy')]" } }
        )
      })
    ) as Record<string, unknown>;
    compiled.variables = { policy: "optional" };

    const result = runWithProvider(
      ["--provider", "azure"],
      JSON.stringify(compiled)
    );

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /error provider-value: data\.db\.properties\.tls: the check can't resolve this value, so it may be "optional", which lets a client connect without TLS.*Replace it only with the literal string that it always gives.*If that is "optional", or you can't tell: Do not change it\. Abort the run/u
    );
  });

  it("refuses an unknown provider before compiling", () => {
    const result = runWithProvider(["--provider", "gcp"]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--provider must be azure or aws\./u);
  });

  describe("an AWS output that the Azure types lack", () => {
    // Bicep's text for each AWS output that an AWS-completed model can read.
    const missing = (type: string, property: string) => ({
      ruleId: "BCP053",
      level: "error",
      message: {
        text: `The type "${type}Properties" does not contain property "${property}". Available properties include "application", "environment".`
      }
    });

    function runWithFindings(args: string[], findings: unknown[]) {
      const directory = temporaryDirectory();
      const app = path.join(directory, "app.bicep");
      fs.writeFileSync(app, "");
      return spawnSync(process.execPath, [checker, app, ...args], {
        encoding: "utf8",
        env: { ...process.env, ...fakeBicep(directory, sarif(findings), 1) }
      });
    }

    it.each([
      ["objectStorage", "region"],
      ["objectStorage", "awsIamPolicy"],
      ["models", "region"],
      ["models", "awsIamPolicy"],
      ["search", "awsIamPolicy"],
      ["search", "region"],
      ["objectStorage", "protocol"]
    ])(
      "tells an Azure plan to remove the %s %s setting and complete for Azure",
      (type, property) => {
        const result = runWithFindings(
          ["--provider", "azure"],
          [missing(type, property)]
        );
        assert.equal(result.status, 1, result.stderr);
        assert.match(
          result.stderr,
          new RegExp(
            `error BCP053: The type "${type}Properties" does not contain property "${property}"\\..* The Azure types do not have ${property}, which the AWS types do, so this model's settings were completed for AWS\\. Remove each setting that reads ${property}, then run radius-app-complete for Azure`,
            "u"
          )
        );
      }
    );

    it.each([
      [
        "an AWS plan",
        ["--provider", "aws"],
        missing("objectStorage", "region")
      ],
      ["a run without a provider", [], missing("models", "region")],
      [
        "another property",
        ["--provider", "azure"],
        missing("objectStorage", "accountKey")
      ],
      [
        "a property that only object storage has",
        ["--provider", "azure"],
        missing("models", "protocol")
      ],
      [
        "another type",
        ["--provider", "azure"],
        missing("containers", "region")
      ],
      [
        "another rule",
        ["--provider", "azure"],
        { ...missing("objectStorage", "region"), ruleId: "BCP083" }
      ]
    ])("gives no AWS hint for %s", (_label, args, finding) => {
      const result = runWithFindings(args, [finding]);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /does not contain property/u);
      assert.doesNotMatch(result.stderr, /which the AWS types do/u);
    });
  });

  it.each([
    [
      "aws",
      "Radius.Data/postgreSqlDatabases",
      { database: "[parameters('name')]", username: "myadmin" },
      ['database: "data" is a reserved word in Amazon RDS for PostgreSQL']
    ],
    [
      "aws",
      "Radius.Data/postgreSqlDatabases",
      { database: "[variables('chosen')]", username: "[variables('loop')]" },
      ['database: "data" is a reserved word in Amazon RDS for PostgreSQL']
    ],
    [
      "aws",
      "Radius.Data/mySqlDatabases",
      { database: "a".repeat(64), username: "app_user".padEnd(32, "x") },
      []
    ],
    [
      "aws",
      "Radius.Data/mySqlDatabases",
      { database: "a".repeat(65), username: "a".repeat(33) },
      [
        `database: "${"a".repeat(65)}" must be 1 to 64 characters`,
        `username: "${"a".repeat(33)}" must be 1 to 32 characters`
      ]
    ],
    [
      "aws",
      "Radius.Data/mySqlDatabases",
      { database: "", username: "1admin" },
      [
        'database: "" must be 1 to 64 characters',
        'username: "1admin" must be 1 to 32 characters'
      ]
    ],
    [
      "aws",
      "Radius.Data/sqlServerDatabases",
      { database: "a".repeat(123), username: "a_".repeat(64) },
      []
    ],
    [
      "aws",
      "Radius.Data/sqlServerDatabases",
      { database: "_app", username: "app-user" },
      [
        'database: "_app" must be 1 to 123 characters',
        'username: "app-user" must be 1 to 128 characters'
      ]
    ],
    [
      "aws",
      "Radius.Data/sqlServerDatabases",
      { database: "a".repeat(124), username: "a".repeat(129) },
      [
        `database: "${"a".repeat(124)}" must be 1 to 123 characters`,
        `username: "${"a".repeat(129)}" must be 1 to 128 characters`
      ]
    ],
    [
      "azure",
      "Radius.AI/models",
      { model: "gpt-4o", modelVersion: "2024-11-20" },
      []
    ],
    [
      "azure",
      "Radius.AI/models",
      { model: "gpt-4o", modelVersion: "[parameters('version')]" },
      []
    ],
    [
      "azure",
      "Radius.AI/models",
      { model: "gpt-4o" },
      ['model: "gpt-4o" is not gpt-5, gpt-5-mini, or gpt-5-nano']
    ],
    [
      "azure",
      "Radius.AI/models",
      { model: "gpt-4o", modelVersion: "2025-08-07" },
      ['model: "gpt-4o" is not gpt-5, gpt-5-mini, or gpt-5-nano']
    ],
    [
      "aws",
      "Radius.Data/postgreSqlDatabases",
      { database: "postgres", username: "pg_app" },
      [
        'username: "pg_app" starts with pg_, which PostgreSQL reserves for its roles. Do not rename a username'
      ]
    ],
    [
      "azure",
      "Radius.Data/postgreSqlDatabases",
      { database: "postgres", username: "[format('{0}', 'x')]" },
      ['database: "postgres" already exists on every Azure Database']
    ],
    [
      "azure",
      "Radius.Data/mySqlDatabases",
      { database: "app", username: "admin" },
      ['username: "admin" is reserved by Azure Database for MySQL']
    ],
    [
      "azure",
      "Radius.Data/mySqlDatabases",
      { database: "app", username: "Admin" },
      []
    ],
    [
      "aws",
      "Radius.Data/sqlServerDatabases",
      { database: "Model", username: "user" },
      [
        'database: "Model" is a system database name in Amazon RDS for SQL Server',
        'username: "user" is a reserved word in Amazon RDS for SQL Server'
      ]
    ],
    [
      "aws",
      "Radius.Data/postgreSqlDatabases",
      { initSql: "CREATE TABLE secret_table (id int);" },
      ["initSql: the value is not supported by the AWS Recipe"]
    ],
    [
      "aws",
      "Radius.Messaging/rabbitMQ",
      { queue: "amq.jobs", username: "Guest" },
      [
        'username: "Guest" is reserved by Amazon MQ',
        'queue: "amq.jobs" must be 1 to 255 bytes'
      ]
    ],
    [
      "azure",
      "Radius.Storage/objectStorage",
      { containerName: "app--files" },
      ['containerName: "app--files" must be 3 to 63 lowercase']
    ],
    [
      "azure",
      "Radius.Data/postgreSqlDatabases",
      { tls: "optional" },
      [
        'tls: "optional" lets a client connect without TLS, and the Azure Recipe makes the server reachable from the internet, so the password and data would cross it unencrypted. Do not change it. Abort the run'
      ]
    ],
    [
      "azure",
      "Radius.Data/mySqlDatabases",
      { tls: "[variables('tlsPolicy')]" },
      ['tls: "optional" lets a client connect without TLS']
    ],
    ["azure", "Radius.Data/mySqlDatabases", { tls: "required" }, []],
    [
      "azure",
      "Radius.Data/mySqlDatabases",
      { tls: "[if(true(), 'optional', 'required')]" },
      ['tls: the check can\'t resolve this value, so it may be "optional"']
    ],
    [
      "azure",
      "Radius.Data/postgreSqlDatabases",
      { tls: "[format('opt{0}', 'ional')]" },
      ["tls: the check can't resolve this value"]
    ],
    ["azure", "Radius.Data/postgreSqlDatabases", { database: "app" }, []],
    [
      "aws",
      "Radius.Data/postgreSqlDatabases",
      { tls: "[if(true(), 'optional', 'required')]" },
      []
    ],
    ["aws", "Radius.Data/postgreSqlDatabases", { tls: "optional" }, []],
    ["aws", "Radius.Data/mySqlDatabases", { tls: "optional" }, []]
  ])("on %s, checks %s %o", async (provider, type, properties, expected) => {
    const { providerValueProblems } = await import(
      pathToFileURL(
        path.join(
          root,
          "extensions/radius/skills/radius-app-bicep/scripts/provider-value-rules.mjs"
        )
      ).href
    );
    const problems: string[] = providerValueProblems(
      {
        resources: {
          db: radiusResource(`${type}@2025-08-01-preview`, properties)
        },
        parameters: { name: { type: "string", defaultValue: "data" } },
        variables: {
          chosen: "[parameters('name')]",
          loop: "[variables('loopBack')]",
          loopBack: "[variables('loop')]",
          tlsPolicy: "optional"
        }
      },
      provider
    );

    assert.equal(problems.length, expected.length, problems.join("\n"));
    for (const [index, text] of expected.entries())
      assert.ok(
        problems[index].startsWith(`db.properties.${text}`),
        problems[index]
      );
    assert.ok(problems.every((problem) => !problem.includes("secret_table")));
  });
});

describe("AWS IAM connections", () => {
  const bucketType = "Radius.Storage/objectStorage@2025-08-01-preview";
  const queueType = "Radius.Resources/queues@2025-08-01-preview";
  const topicType = "Radius.Messaging/topics@2025-08-01-preview";
  const awsComplete = ["--provider", "aws", "--stage", "complete"];
  const customTypes = [
    "namespace: Radius.Resources",
    "types:",
    "  queues:",
    "    apiVersions:",
    "      '2025-08-01-preview':",
    "        schema:",
    "          properties:",
    "            awsIamPolicy: { type: string, readOnly: true }",
    ""
  ].join("\n");

  function runWith(
    model: object,
    args: string[],
    files: Record<string, string> = {},
    prepare: (directory: string) => void = () => {}
  ) {
    const directory = temporaryDirectory();
    const env = fakeBicep(directory, sarif([]), 0, template(model));
    for (const [name, text] of Object.entries(files))
      fs.writeFileSync(path.join(directory, name), text);
    prepare(directory);
    const app = path.join(directory, "app.bicep");
    fs.writeFileSync(app, "");
    return spawnSync(process.execPath, [checker, app, ...args], {
      encoding: "utf8",
      env: { ...process.env, ...env }
    });
  }

  function web(dependsOn: string[], connections?: object) {
    return {
      ...(connections === undefined ?
        containerEnv({})
      : containerConnections(connections)),
      dependsOn
    };
  }

  const bucket = radiusResource(bucketType, {});
  const queue = radiusResource(queueType, {});

  it("fails a model completed for AWS whose container only depends on its object storage", () => {
    const result = runWith({ bucket, web: web(["bucket"]) }, awsComplete);

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /error aws-iam-connection: web: uses bucket, which gets its AWS IAM access through the container's role/u
    );
    assert.match(
      result.stderr,
      /connections: \{ bucket: \{ source: bucket\.id, disableDefaultEnvVars: true \} \}/u
    );
  });

  it("fails for a custom type that declares awsIamPolicy, and passes once each use is connected", () => {
    const files = { "custom-types.yaml": customTypes };
    const missing = runWith(
      {
        bucket,
        queue,
        web: web(["bucket", "queue"], {
          bucket: { source: "[reference('bucket').id]" }
        })
      },
      awsComplete,
      files
    );
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /web: uses queue/u);
    assert.doesNotMatch(missing.stderr, /web: uses bucket/u);

    const connected = runWith(
      {
        bucket,
        queue,
        web: web(["bucket", "queue"], {
          bucket: { source: "[reference('bucket').id]" },
          queue: {
            source: "[reference('queue').id]",
            disableDefaultEnvVars: true
          }
        })
      },
      awsComplete,
      files
    );
    assert.equal(connected.status, 0, connected.stderr);
  });

  it("asks for a connection to each instance when a container uses a whole loop", () => {
    const result = runWith(
      {
        buckets: {
          ...radiusResource(bucketType, {}),
          copy: { name: "buckets", count: "[length(range(0, 2))]" }
        },
        web: web(["buckets"], {
          buckets0: {
            source: "[reference(format('buckets[{0}]', 0)).id]"
          }
        })
      },
      awsComplete
    );

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /web: uses every instance of buckets, .* no connection to buckets\[1\]/u
    );
    assert.match(
      result.stderr,
      /connections: \{ buckets1: \{ source: buckets\[1\]\.id, disableDefaultEnvVars: true \} \}/u
    );
  });

  // Complete always compares with the published model, so a whole-loop
  // dependency must stay. These run both checks together.
  function runAgainstPublished(model: object, published: object) {
    const baselineDirectory = temporaryDirectory();
    fakeBicep(baselineDirectory, sarif([]), 0, template(published));
    fs.writeFileSync(path.join(baselineDirectory, "app.bicep"), "");
    return runWith(model, [
      "--baseline",
      path.join(baselineDirectory, "app.bicep"),
      ...awsComplete
    ]);
  }

  function loop(count: string) {
    return {
      ...radiusResource(bucketType, {}),
      copy: { name: "buckets", count }
    };
  }

  const eachInstance = {
    buckets0: { source: "[reference(format('buckets[{0}]', 0)).id]" },
    buckets1: { source: "[reference(format('buckets[{0}]', 1)).id]" }
  };

  it("passes a published whole-loop dependency kept with a connection to each instance", () => {
    const buckets = loop("[length(range(0, 2))]");
    const result = runAgainstPublished(
      { buckets, web: web(["buckets"], eachInstance) },
      { buckets, web: web(["buckets"]) }
    );

    assert.equal(result.status, 0, result.stderr);
  });

  it("sends a loop sized at deployment back to Stage 1 instead of asking for a change that loses a connection", () => {
    const buckets = loop("[length(parameters('names'))]");
    const published = { buckets, web: web(["buckets"]) };

    const kept = runAgainstPublished(
      { buckets, web: web(["buckets"], eachInstance) },
      published
    );
    assert.equal(kept.status, 1);
    assert.match(
      kept.stderr,
      /web: depends on every instance of buckets, .* known only at deployment\. Bicep can't connect a container to every instance of such a loop, .* Abort the run, and report that Stage 1 must size buckets from a literal array, a range of fixed numbers, or a variable built only from those, not from a parameter\./u
    );
    assert.doesNotMatch(kept.stderr, /connection-lost/u);

    const replaced = runAgainstPublished(
      {
        buckets,
        web: web(
          ["[format('buckets[{0}]', 0)]", "[format('buckets[{0}]', 1)]"],
          eachInstance
        )
      },
      published
    );
    assert.equal(replaced.status, 1);
    assert.match(replaced.stderr, /error connection-lost: web/u);
  });

  it("fails for a resolved type whose staged schema declares awsIamPolicy", () => {
    const result = runWith(
      { topic: radiusResource(topicType, {}), web: web(["topic"]) },
      awsComplete,
      {},
      (directory) => {
        stagedRun(directory);
        stagedResolvedTypes(
          directory,
          resolvedTypes({
            [topicType]: { topic: false, awsIamPolicy: false }
          })
        );
      }
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /error aws-iam-connection: web: uses topic/u);
  });

  it.each([
    { name: "no provider or stage", args: [] },
    { name: "Azure", args: ["--provider", "azure", "--stage", "complete"] },
    { name: "an AWS plan", args: ["--provider", "aws", "--stage", "plan"] },
    { name: "AWS without a stage", args: ["--provider", "aws"] }
  ])("does not require the connection for $name", ({ args }) => {
    const result = runWith(
      { bucket, queue, web: web(["bucket", "queue"]) },
      args,
      { "custom-types.yaml": customTypes }
    );

    assert.equal(result.status, 0, result.stderr);
  });

  it.each([
    {
      flag: "--provider",
      value: "gcp",
      message: /--provider must be azure or aws\./u
    },
    {
      flag: "--provider",
      value: undefined,
      message: /--provider must be azure or aws\./u
    },
    {
      flag: "--stage",
      value: "deploy",
      message: /--stage must be model, plan, complete\./u
    }
  ])("refuses $flag $value before compiling", ({ flag, value, message }) => {
    const result = runWith(
      { bucket, web: web(["bucket"]) },
      value === undefined ? [flag] : [flag, value]
    );

    assert.equal(result.status, 2);
    assert.match(result.stderr, message);
  });

  it("stops as unavailable when custom-types.yaml cannot be read", () => {
    const result = runWith({ bucket, web: web(["bucket"]) }, awsComplete, {
      "custom-types.yaml": "types: ["
    });

    assert.equal(result.status, 2);
    assert.match(
      result.stderr,
      /error checker-unavailable: .*custom-types\.yaml could not be read to find the custom types that grant AWS IAM access: custom-types\.yaml is not valid YAML/u
    );
  });
});

describe("MongoDB credentials secret", () => {
  const mongoType = "Radius.Data/mongoDatabases@2025-08-01-preview";
  const secretType = "Radius.Security/secrets@2025-08-01-preview";
  const securePassword = { type: "securestring" };

  function mongo(name: unknown, dependsOn?: unknown) {
    const resource = radiusResource(mongoType, {});
    return {
      ...resource,
      properties: { name, ...resource.properties },
      ...(dependsOn === undefined ? {} : { dependsOn })
    };
  }

  function credentials(
    name: string,
    value: unknown = "[parameters('mongoDbPassword')]"
  ) {
    const resource = radiusResource(secretType, {
      data: { password: { value } }
    });
    return { ...resource, properties: { name, ...resource.properties } };
  }

  const complete = {
    resources: {
      mongoDb: mongo("mongo", ["shopApp", "mongoCredentials"]),
      mongoCredentials: credentials("mongo-mongodb-credentials")
    },
    parameters: { mongoDbPassword: securePassword }
  };

  async function problems(model: object): Promise<string[]> {
    const { mongoCredentialsProblems } = await import(
      pathToFileURL(
        path.join(
          root,
          "extensions/radius/skills/radius-app-bicep/scripts/mongodb-credentials.mjs"
        )
      ).href
    );
    return mongoCredentialsProblems(model);
  }

  it("accepts a database that depends on its secret from a secure parameter", async () => {
    assert.deepEqual(await problems(complete), []);
  });

  it("accepts a name of exactly 43 lowercase characters", async () => {
    const name = "a".repeat(43);
    assert.deepEqual(
      await problems({
        ...complete,
        resources: {
          mongoDb: mongo(name, ["mongoCredentials"]),
          mongoCredentials: credentials(`${name}-mongodb-credentials`)
        }
      }),
      []
    );
  });

  it("ignores a model without MongoDB", async () => {
    assert.deepEqual(await problems({}), []);
    assert.deepEqual(
      await problems({ resources: { other: { type: 42 }, none: null } }),
      []
    );
  });

  it("names the secret that a database without one needs", async () => {
    const found = await problems({
      resources: { mongoDb: mongo("orders-db", ["shopApp"]) }
    });

    assert.equal(found.length, 1);
    assert.match(
      found[0],
      /^mongoDb: the MongoDB Recipes read the administrator password from the password key of a Radius\.Security\/secrets resource named "orders-db-mongodb-credentials", and the file that declares mongoDb has none\./u
    );
    assert.match(
      found[0],
      /data: \{ password: \{ value: mongoDbPassword \} \}, where mongoDbPassword is a @secure\(\) parameter with no default\. Then add it to mongoDb's dependsOn\.$/u
    );
  });

  it("requires the dependsOn entry for the secret", async () => {
    for (const dependsOn of [undefined, ["shopApp"]]) {
      const found = await problems({
        ...complete,
        resources: {
          ...complete.resources,
          mongoDb: mongo("mongo", dependsOn)
        }
      });

      assert.deepEqual(found, [
        "mongoDb: add mongoCredentials to dependsOn. Without it, Radius can deploy the database before its credentials secret, and the Recipe fails when it does not find the secret."
      ]);
    }
  });

  it.each([
    ["a literal", "secret-value", { mongoDbPassword: securePassword }],
    [
      "a secure parameter with a default",
      "[parameters('mongoDbPassword')]",
      { mongoDbPassword: { ...securePassword, defaultValue: "secret-value" } }
    ],
    [
      "a plain string parameter",
      "[parameters('mongoDbPassword')]",
      { mongoDbPassword: { type: "string" } }
    ],
    ["an undeclared parameter", "[parameters('mongoDbPassword')]", undefined],
    ["no value", null, { mongoDbPassword: securePassword }]
  ])("rejects a password from %s", async (_label, value, parameters) => {
    const found = await problems({
      resources: {
        mongoDb: mongo("mongo", ["mongoCredentials"]),
        mongoCredentials: credentials("mongo-mongodb-credentials", value)
      },
      ...(parameters === undefined ? {} : { parameters })
    });

    assert.deepEqual(found, [
      "mongoCredentials.properties.data.password.value: set the MongoDB password from a @secure() parameter with no default, so that each deployment supplies it."
    ]);
  });

  it.each([
    ["an expression", "[parameters('mongoName')]"],
    ["a missing name", undefined],
    ["44 characters", "a".repeat(44)],
    ["an uppercase letter", "Mongo"]
  ])("rejects a database name with %s", async (_label, name) => {
    const found = await problems({
      resources: { mongoDb: mongo(name, ["mongoCredentials"]) }
    });

    assert.deepEqual(found, [
      "mongoDb.name: the MongoDB Recipes find the database's credentials secret by its name only when the name is a literal of at most 43 characters with no uppercase letter. Give mongoDb such a name."
    ]);
  });

  it("matches each database to the secret with its own name", async () => {
    const found = await problems({
      resources: {
        ordersDb: mongo("orders", ["ordersCredentials"]),
        ordersCredentials: credentials("orders-mongodb-credentials"),
        usersDb: mongo("users", ["ordersCredentials"]),
        usersCredentials: credentials(
          "[format('{0}-mongodb-credentials', 'users')]"
        )
      },
      parameters: { mongoDbPassword: securePassword }
    });

    assert.equal(found.length, 1);
    assert.match(found[0], /^usersDb: .* named "users-mongodb-credentials"/u);
  });

  function mongoModule(resources: object, parameters: object, values: object) {
    return {
      type: "Microsoft.Resources/deployments",
      properties: {
        parameters: values,
        template: { resources, parameters }
      }
    };
  }

  it("checks a database in a local module against the module's own resources", async () => {
    const found = await problems({
      resources: {
        data: {
          type: "Microsoft.Resources/deployments",
          properties: {
            template: { resources: { mongoDb: mongo("mongo", ["shopApp"]) } }
          }
        },
        mongoCredentials: credentials("mongo-mongodb-credentials")
      },
      parameters: { mongoDbPassword: securePassword }
    });

    assert.equal(found.length, 1);
    assert.match(
      found[0],
      /^data\.mongoDb: .* named "mongo-mongodb-credentials", and the file that declares mongoDb has none\. Add it there/u
    );
  });

  it("resolves a module's names from the values that its caller passes", async () => {
    const module = (name: unknown) =>
      mongoModule(
        {
          mongoDb: mongo("[parameters('name')]", ["mongoCredentials"]),
          mongoCredentials: credentials(
            "[format('{0}-mongodb-credentials', parameters('name'))]"
          )
        },
        { name: { type: "string" }, mongoDbPassword: securePassword },
        name === undefined ? {} : { name: { value: name } }
      );

    assert.deepEqual(
      await problems({ resources: { data: module("mongo") } }),
      []
    );
    const unknownSecretName = mongoModule(
      {
        mongoDb: mongo("mongo", ["mongoCredentials"]),
        mongoCredentials: credentials(
          "[format('{0}-mongodb-credentials', parameters('prefix'))]"
        )
      },
      { prefix: { type: "string" }, mongoDbPassword: securePassword },
      {}
    );
    const found = await problems({ resources: { data: unknownSecretName } });
    assert.equal(found.length, 1);
    assert.match(
      found[0],
      /^data\.mongoDb: .*named "mongo-mongodb-credentials"/u
    );

    const literal = mongoModule(
      {
        mongoDb: mongo("[parameters('name')]", ["mongoCredentials"]),
        mongoCredentials: credentials("orders-mongodb-credentials")
      },
      {
        name: { type: "string", defaultValue: "unused" },
        mongoDbPassword: securePassword
      },
      { name: { value: "[parameters('dbName')]" } }
    );
    assert.deepEqual(
      await problems({
        resources: { data: literal },
        parameters: { dbName: { type: "string", defaultValue: "orders" } }
      }),
      []
    );

    for (const name of [undefined, "[reference('shopApp').name]"]) {
      const unresolved = await problems({ resources: { data: module(name) } });
      assert.equal(unresolved.length, 1);
      assert.match(unresolved[0], /^data\.mongoDb\.name: /u);
    }
  });

  it("ignores a module without a template", async () => {
    assert.deepEqual(
      await problems({
        resources: {
          remote: {
            type: "Microsoft.Resources/deployments",
            properties: { templateLink: {}, template: null }
          }
        }
      }),
      []
    );
  });

  it("fails the check without the secret, and passes with it", () => {
    const run = (model: typeof complete) => {
      const directory = temporaryDirectory();
      return runChecker(
        directory,
        fakeBicep(
          directory,
          sarif([]),
          0,
          template(model.resources, model.parameters)
        )
      );
    };

    const missing = run({
      ...complete,
      resources: { mongoDb: mongo("mongo", ["shopApp"]) }
    } as typeof complete);
    assert.equal(missing.status, 1);
    assert.match(
      missing.stderr,
      /app\.bicep: error mongodb-credentials: mongoDb: the MongoDB Recipes read the administrator password/u
    );

    const passed = run(complete);
    assert.equal(passed.status, 0, passed.stderr);
  });
});

describe("route conflicts", () => {
  const routesType = "Radius.Compute/routes@2025-08-01-preview";

  interface RouteRule {
    path?: unknown;
    matches?: unknown;
  }

  function route(
    name: unknown,
    rules: RouteRule[],
    extra: { kind?: unknown; hostnames?: unknown } = {}
  ) {
    const resource = radiusResource(routesType, {
      ...extra,
      rules: rules.map((rule) => ({
        matches:
          "matches" in rule ? rule.matches
          : rule.path === undefined ? [{}]
          : [{ httpPath: rule.path }],
        destinationContainer: {
          resourceId: "[reference('web').id]",
          containerName: "web",
          containerPort: 8080
        }
      }))
    });
    return { ...resource, properties: { name, ...resource.properties } };
  }

  function module(resources: object, extra: object = {}) {
    return {
      type: "Microsoft.Resources/deployments",
      ...extra,
      properties: { template: { resources } }
    };
  }

  async function problems(resources: object): Promise<string[]> {
    const { routeConflictProblems } = await import(
      pathToFileURL(
        path.join(
          root,
          "extensions/radius/skills/radius-app-bicep/scripts/route-conflicts.mjs"
        )
      ).href
    );
    return routeConflictProblems({ resources });
  }

  it("rejects two routes on the same path with no host name, naming both", async () => {
    const found = await problems({
      front: route("front-route", [{ path: "/" }]),
      admin: route("admin-route", [{ path: "/" }])
    });

    assert.equal(found.length, 1);
    assert.match(
      found[0],
      /^route-conflict: front \('front-route'\) and admin \('admin-route'\) both route path '\/' with no host name\. All routes share one Gateway/u
    );
    assert.match(found[0], /do not invent one/u);
    assert.match(found[0], /abort and report this for Stage 1/u);
  });

  it("accepts routes with distinct paths or distinct host names", async () => {
    assert.deepEqual(
      await problems({
        front: route("front", [{ path: "/" }]),
        api: route("api", [{ path: "/api" }]),
        admin: route("admin", [{ path: "/" }], {
          hostnames: ["admin.example.test"]
        }),
        shop: route("shop", [{ path: "/" }], {
          hostnames: ["shop.example.test"]
        })
      }),
      []
    );
  });

  it("rejects routes that share a host name on the same path", async () => {
    const found = await problems({
      front: route("front", [{ path: "/" }], {
        hostnames: ["a.example.test", "B.example.test"]
      }),
      admin: route("admin", [{ path: "/" }], {
        hostnames: ["b.example.test", "c.example.test"]
      })
    });

    assert.equal(found.length, 1);
    assert.match(found[0], /for host name 'b\.example\.test'\./u);
  });

  it("compares wildcard host names as written", async () => {
    assert.deepEqual(
      await problems({
        any: route("any", [{ path: "/" }], {
          hostnames: ["*.example.test"]
        }),
        one: route("one", [{ path: "/" }], {
          hostnames: ["shop.example.test"]
        })
      }),
      []
    );
    assert.equal(
      (
        await problems({
          a: route("a", [{ path: "/" }], { hostnames: ["*.example.test"] }),
          b: route("b", [{ path: "/" }], { hostnames: ["*.example.test"] })
        })
      ).length,
      1
    );
  });

  it("treats a trailing slash and a missing path as the Gateway does", async () => {
    const found = await problems({
      docs: route("docs", [{ path: "/docs/" }]),
      docsAgain: route("docs-again", [{ path: "/docs" }]),
      root: route("root", [{}]),
      rootAgain: route("root-again", [{ path: "/" }])
    });

    assert.equal(found.length, 2);
    assert.match(found[0], /docs \('docs'\) and docsAgain .* path '\/docs'/u);
    assert.match(found[1], /root \('root'\) and rootAgain .* path '\/'/u);
  });

  it("compares only the first match of a rule, and only a plain path", async () => {
    // A method, header, or query match can keep rules apart under a supplied
    // Recipe, so the deploy decides those.
    assert.deepEqual(
      await problems({
        get: route("get", [
          { matches: [{ httpPath: "/", httpMethod: "GET" }] }
        ]),
        post: route("post", [
          { matches: [{ httpPath: "/", httpMethod: "POST" }] }
        ]),
        header: route("header", [
          {
            matches: [
              { httpPath: "/", httpHeaders: [{ name: "x-v", value: "2" }] }
            ]
          }
        ]),
        query: route("query", [
          {
            matches: [
              { httpPath: "/", httpQueryParams: [{ name: "v", value: "2" }] }
            ]
          }
        ]),
        computedHeader: route("computed-header", [
          { matches: [{ httpPath: "/", httpHeaders: "[parameters('h')]" }] }
        ]),
        computedQuery: route("computed-query", [
          {
            matches: [{ httpPath: "/", httpQueryParams: "[parameters('q')]" }]
          }
        ]),
        a: route("a", [{ matches: [{ httpPath: "/a" }, { httpPath: "/" }] }]),
        b: route("b", [{ matches: [{ httpPath: "/b" }, { httpPath: "/" }] }])
      }),
      []
    );
    assert.equal(
      (
        await problems({
          plain: route("plain", [
            { matches: [{ httpPath: "/", httpHeaders: [] }] }
          ]),
          other: route("other", [
            { matches: [{ httpPath: "/" }, { httpPath: "/x" }] }
          ])
        })
      ).length,
      1
    );
  });

  it("rejects two rules with the same path in one route", async () => {
    const found = await problems({
      front: route("front", [{ path: "/" }, { path: "/api" }, { path: "/" }])
    });

    assert.deepEqual(found.length, 1);
    assert.match(
      found[0],
      /^route-conflict: rules 1 and 3 of front \('front'\) both route path '\/'/u
    );
  });

  it("finds conflicts between the root template and a module", async () => {
    const found = await problems({
      front: route("front", [{ path: "/" }]),
      admin: module({ adminRoute: route("admin", [{ path: "/" }]) })
    });

    assert.equal(found.length, 1);
    assert.match(
      found[0],
      /front \('front'\) and admin\.adminRoute \('admin'\)/u
    );
  });

  it("skips what the template does not always deploy", async () => {
    assert.deepEqual(
      await problems({
        front: route("front", [{ path: "/" }]),
        existing: { ...route("existing", [{ path: "/" }]), existing: true },
        optional: {
          ...route("optional", [{ path: "/" }]),
          condition: "[parameters('admin')]"
        },
        looped: { ...route("looped", [{ path: "/" }]), copy: { count: 2 } },
        optionalModule: module(
          { inner: route("inner", [{ path: "/" }]) },
          { condition: "[parameters('admin')]" }
        )
      }),
      []
    );
    assert.equal(
      (
        await problems({
          front: route("front", [{ path: "/" }]),
          always: {
            ...route("always", [{ path: "/" }]),
            condition: true
          }
        })
      ).length,
      1
    );
  });

  it("skips values that are expressions and routes that are not HTTP", async () => {
    assert.deepEqual(
      await problems({
        front: route("front", [{ path: "/" }]),
        param: route("param", [{ path: "[parameters('path')]" }]),
        hosted: route("hosted", [{ path: "/" }], {
          hostnames: ["[parameters('host')]"]
        }),
        kind: route("kind", [{ path: "/" }], {
          kind: "[parameters('kind')]"
        }),
        tcp: route("tcp", [{ path: "/" }], { kind: "TCP" }),
        tls: route("tls", [{ path: "/" }], { kind: "TLS" }),
        noMatch: route("no-match", [{ matches: [] }])
      }),
      []
    );
  });

  it("skips a route or match whose property is a Bicep for expression", async () => {
    // Bicep compiles `hostnames: [for h in hosts: h]` to a `copy` entry beside
    // the other properties, so the property itself is absent.
    function looped(name: string, path = "/") {
      const resource = route(name, [{ path }]);
      const body = resource.properties.properties as Record<string, unknown>;
      body.copy = [
        {
          name: "hostnames",
          count: "[length(parameters('hosts'))]",
          input: "[parameters('hosts')[copyIndex('hostnames')]]"
        }
      ];
      return resource;
    }
    assert.deepEqual(
      await problems({
        shop: looped("shop"),
        admin: looped("admin"),
        front: route("front", [{ path: "/" }]),
        headers: route("headers", [
          {
            matches: [
              {
                httpPath: "/",
                copy: [{ name: "httpHeaders", count: 1, input: {} }]
              }
            ]
          }
        ])
      }),
      []
    );
    assert.equal(
      (
        await problems({
          a: looped("a"),
          b: route("b", [{ path: "/" }]),
          c: route("c", [{ path: "/" }])
        })
      ).length,
      1
    );
  });

  it("compares an escaped literal path and names a route by its symbol when its name is an expression", async () => {
    const found = await problems({
      a: route("[parameters('name')]", [{ path: "[[legacy" }]),
      b: route("b", [{ path: "[[legacy" }]),
      c: route("c", [{ path: "/" }], { kind: "HTTP" })
    });

    assert.equal(found.length, 1);
    assert.match(
      found[0],
      /^route-conflict: a and b \('b'\) both route path '\[\[legacy'/u
    );
  });

  it("reports each pair of routes once, however many of their rules collide", async () => {
    const found = await problems({
      front: route("front", [{ path: "/" }, { path: "/" }]),
      admin: route("admin", [{ path: "/" }])
    });

    assert.deepEqual(
      found.map((problem) => problem.split(" both route")[0]),
      [
        "route-conflict: rules 1 and 2 of front ('front')",
        "route-conflict: front ('front') and admin ('admin')"
      ]
    );
  });

  it("skips a routes resource or rule it cannot read", async () => {
    assert.deepEqual(
      await problems({
        front: route("front", [{ path: "/" }]),
        bare: { type: routesType, properties: { name: "bare" } },
        computed: route("computed", [{ matches: "[parameters('matches')]" }])
      }),
      []
    );
  });

  it("ignores a template without resources", async () => {
    const { routeConflictProblems } = await import(
      pathToFileURL(
        path.join(
          root,
          "extensions/radius/skills/radius-app-bicep/scripts/route-conflicts.mjs"
        )
      ).href
    );
    assert.deepEqual(routeConflictProblems(null), []);
    assert.deepEqual(routeConflictProblems({}), []);
    assert.deepEqual(
      routeConflictProblems({
        resources: [route("a", [{ path: "/" }]), route("b", [{ path: "/" }])]
      }).length,
      1
    );
    assert.deepEqual(
      routeConflictProblems({
        resources: { a: null, b: { type: 1 }, c: route("c", []) }
      }),
      []
    );
  });

  it("fails the check for the captured aks-store-demo model", () => {
    // Two LoadBalancer Services became two routes at / with no host name. The
    // Gateway accepts only one of them, so the deploy now fails.
    const directory = temporaryDirectory();
    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, bicepFixture("aks-store-demo-after"))
    );

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /error route-conflict: storeAdminRoute \('store-admin-route'\) and storeFrontRoute \('store-front-route'\) both route path '\/' with no host name\./u
    );
  });
});

describe("generated parameter values", () => {
  // As Bicep 0.46.1 compiles the source: @description joins @metadata.
  const source = `@secure()
@minLength(64)
@maxLength(64)
@description('Encryption key')
@metadata({
  format: 'hex'
})
param credsKey string

@secure()
@sys.minLength(44)
@metadata({ format: 'base64', bytes: 32 })
param signingKey string

@secure()
@minLength(32)
param sessionSecret string

@maxLength(0)
param label string = 'kept'

@minLength(2)
param ports array

@secure()
@maxLength(0)
param registryPassword string
`;
  const parameters = {
    credsKey: {
      type: "securestring",
      metadata: { format: "hex", description: "Encryption key" },
      minLength: 64,
      maxLength: 64
    },
    signingKey: {
      type: "securestring",
      metadata: { format: "base64", bytes: 32 },
      minLength: 44
    },
    sessionSecret: { type: "securestring", minLength: 32 },
    label: { type: "string", maxLength: 0, defaultValue: "kept" },
    ports: { type: "array", minLength: 2 },
    registryPassword: { type: "securestring", maxLength: 0 }
  };
  const run = (model: string, compiled: object) => {
    const directory = temporaryDirectory();
    return runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, template({}, compiled)),
      model
    );
  };

  it("passes rules deploy can meet and reads the same way", () => {
    const result = run(source, parameters);
    assert.equal(result.status, 0, result.stderr);
  });

  it.each([
    [
      "an odd hex length",
      { minLength: 33, maxLength: 33, metadata: { format: "hex" } },
      "@minLength(33)\n@maxLength(33)\n@metadata({ format: 'hex' })",
      "hex needs a length that is a multiple of 2, and its @minLength(33) and @maxLength(33) allows none"
    ],
    [
      "a format deploy can't generate",
      { metadata: { format: "uuid" } },
      "@metadata({ format: 'uuid' })",
      `its format "uuid" is not one deploy can generate: use 'hex' or 'base64'`
    ],
    [
      "base64 without bytes",
      { minLength: 44, maxLength: 44, metadata: { format: "base64" } },
      "@minLength(44)\n@maxLength(44)\n@metadata({ format: 'base64' })",
      "base64 needs bytes metadata, the number of bytes the app decodes, such as @metadata({ format: 'base64', bytes: 32 })"
    ],
    [
      "bytes that aren't a number",
      { metadata: { format: "hex", bytes: "32" } },
      "@metadata({ format: 'hex', bytes: '32' })",
      "its bytes metadata must be a whole number of 1 or more"
    ]
  ])("fails %s", (_, rules, decorators, problem) => {
    const result = run(`@secure()\n${decorators}\nparam key string\n`, {
      key: { type: "securestring", ...rules }
    });
    assert.equal(result.status, 1);
    assert.ok(
      result.stderr.includes(
        `error generated-parameter-value: parameter "key": deploy can't generate a value for it, because ${problem}.`
      ),
      result.stderr
    );
  });

  it("fails rules that deploy reads differently from Bicep", () => {
    const result = run(
      `@secure()\n@minLength(32)\nresource x 'y' = {}\nparam key string\n`,
      { key: { type: "securestring", minLength: 32 } }
    );
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /error generated-parameter-value: parameter "key": deploy reads no rules from the model's source, but Bicep compiles @secure\(\), minLength 32\./u
    );
  });

  it("fails rules and @secure() on a user-defined type, which deploy doesn't read", () => {
    const directory = temporaryDirectory();
    const result = runChecker(
      directory,
      fakeBicep(
        directory,
        sarif([]),
        0,
        JSON.stringify({
          definitions: { Secret: { type: "securestring", minLength: 32 } },
          parameters: { key: { $ref: "#/definitions/Secret" } },
          resources: {}
        })
      ),
      "@secure()\n@minLength(32)\ntype Secret = string\nparam key Secret\n"
    );
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /parameter "key": deploy reads no rules from the model's source, but Bicep compiles @secure\(\), minLength 32\. Declare it with type string/u
    );
  });

  it("fails a compiled rule on a parameter deploy can't find", () => {
    const result = run("", { key: { type: "string", maxLength: 8 } });
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /parameter "key": deploy reads no declaration from the model's source, but Bicep compiles maxLength 8\./u
    );
  });
});

describe("managed Secret connection sources", () => {
  const managedSecretName = "[reference('cache').properties.secrets.name]";

  it.each([
    managedSecretName,
    "[reference(format('caches[{0}]', 0)).properties.secrets.name]",
    "[reference(format('caches[{0}]', parameters('idx'))).properties.secrets.name]"
  ])("rejects an exact managed Secret name connection source", (source) => {
    const directory = temporaryDirectory();
    const compiledOutput = template({
      web: containerConnections({
        cache: { source }
      })
    });

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /connection-source/u);
    assert.match(result.stderr, /web\.properties\.connections\.cache\.source/u);
    assert.match(result.stderr, /managed Kubernetes Secret name/u);
    assert.match(result.stderr, /producer resource ID \(<producer>\.id\)/u);
    assert.match(
      result.stderr,
      /valueFrom\.secretKeyRef\.secretName.*explicit Kubernetes environment binding/u
    );
    assert.doesNotMatch(result.stderr, /\[reference\(/u);
  });

  it("resolves a synthesized template's top-level parameter default", () => {
    const directory = temporaryDirectory();
    const compiledOutput = template(
      {
        web: containerConnections({
          cache: { source: "[parameters('cacheSource')]" }
        })
      },
      {
        cacheSource: { type: "string", defaultValue: managedSecretName }
      }
    );

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /connection-source/u);
  });

  it.each([
    {
      fixture: "direct-connection-source",
      paths: ["web.properties.connections.cache.source"]
    },
    {
      fixture: "looped-connection-source",
      paths: [
        "literalIndex.properties.connections.cache.source",
        "parameterIndex.properties.connections.cache.source"
      ]
    }
  ])("rejects compiler-generated $fixture fixture", ({ fixture, paths }) => {
    const directory = temporaryDirectory();
    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, bicepFixture(fixture))
    );

    assert.equal(result.status, 1);
    for (const resourcePath of paths) {
      assert.match(
        result.stderr,
        new RegExp(`connection-source: ${escapeRegExp(resourcePath)}`, "u")
      );
    }
  });

  it("resolves a local module parameter", () => {
    const directory = temporaryDirectory();
    const compiledOutput = template({
      service: localModuleResources(
        {
          web: containerConnections({
            cache: { source: "[parameters('cacheSource')]" }
          })
        },
        { cacheSource: { type: "string" } },
        { cacheSource: { value: managedSecretName } }
      )
    });

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /service\.web\.properties\.connections\.cache\.source/u
    );
  });

  it("resolves parameter pass-through across nested local modules", () => {
    const directory = temporaryDirectory();
    const innerModule = localModuleResources(
      {
        web: containerConnections({
          cache: { source: "[parameters('innerSource')]" }
        })
      },
      { innerSource: { type: "string" } },
      { innerSource: { value: "[parameters('outerSource')]" } }
    );
    const outerModule = localModuleResources(
      { inner: innerModule },
      { outerSource: { type: "string" } },
      { outerSource: { value: "[parameters('rootSource')]" } }
    );
    const compiledOutput = template(
      { outer: outerModule },
      { rootSource: { type: "string", defaultValue: managedSecretName } }
    );

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /outer\.inner\.web\.properties\.connections\.cache\.source/u
    );
  });

  it.each([
    {
      name: "a producer resource ID",
      source: "[reference('cache').id]"
    },
    {
      name: "an authored Secret resource ID",
      source: "[reference('credentials').id]"
    },
    { name: "a literal", source: "cache" },
    { name: "a URL", source: "https://example.test/cache" },
    {
      name: "an unresolved parameter",
      source: "[parameters('unknownSource')]"
    },
    {
      name: "a concat expression",
      source: "[concat(reference('cache').properties.secrets.name, '-suffix')]"
    },
    {
      name: "a condition expression",
      source:
        "[if(parameters('enabled'), reference('cache').properties.secrets.name, resourceId('Radius.Data/redisCaches', 'cache'))]"
    },
    {
      name: "a trim expression",
      source: "[trim(reference('cache').properties.secrets.name)]"
    },
    {
      name: "an outer format expression",
      source: "[format('{0}', reference('cache').properties.secrets.name)]"
    },
    {
      name: "a different reference property",
      source: "[reference('cache').properties.secrets.id]"
    },
    { name: "a non-string source", source: 42 }
  ])("accepts $name", ({ source }) => {
    const directory = temporaryDirectory();
    const compiledOutput = template({
      web: containerConnections({ cache: { source } })
    });

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });

  it.each([
    { name: "a non-object connections value", connections: "cache" },
    { name: "a non-object connection entry", connections: { cache: null } }
  ])("ignores $name", ({ connections }) => {
    const directory = temporaryDirectory();
    const compiledOutput = template({
      web: containerConnections(connections)
    });

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });

  it("ignores source fields outside Radius container connections", () => {
    const directory = temporaryDirectory();
    const compiledOutput = template({
      queue: radiusResource("Radius.Messaging/rabbitMQ@2025-08-01-preview", {
        source: managedSecretName
      }),
      deployment: {
        type: "Microsoft.Resources/deployments",
        properties: { source: managedSecretName, template: "not a template" }
      }
    });

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });

  it("accepts managed and authored Secret names in secretKeyRef", () => {
    const directory = temporaryDirectory();
    const compiledOutput = template({
      web: containerEnv({
        MANAGED_PASSWORD: {
          valueFrom: {
            secretKeyRef: {
              secretName: managedSecretName,
              key: "password"
            }
          }
        },
        AUTHORED_PASSWORD: {
          valueFrom: {
            secretKeyRef: {
              secretName: "[reference('credentials').name]",
              key: "password"
            }
          }
        }
      })
    });

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });
});

test("fails when a plain value reads a plain helper that does not sort before it", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    web: containerEnv({
      APP_DATABASE_OPTIONS: {
        value: "host=db;password=$(DB_PASSWORD)"
      },
      DB_PASSWORD: { value: "secret" }
    })
  });

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /runtime-variable/u);
  assert.match(result.stderr, /web\.properties\.containers\.web\.env\./u);
  assert.match(result.stderr, /\$\(DB_PASSWORD\)/u);
  assert.match(result.stderr, /valueFrom\.secretKeyRef/u);
  assert.match(result.stderr, /authored or reused Secret/u);
  assert.match(result.stderr, /compatible Kubernetes Secret connection/u);
  assert.match(
    result.stderr,
    /explicit schema-supported or legacy @secure\(\) env\.value fallback/u
  );
  assert.doesNotMatch(result.stderr, /has to stay a plain value/u);
});

test("accepts a plain helper whose key sorts before its consumer", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    web: containerEnv({
      APP_DATABASE_CREDENTIAL: { value: "secret" },
      APP_DATABASE_OPTIONS: {
        value: "host=db;password=$(APP_DATABASE_CREDENTIAL)"
      }
    })
  });

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});

test("accepts a secretKeyRef helper regardless of its key", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    web: containerEnv({
      APP_DATABASE_OPTIONS: {
        value: "host=db;password=$(ZZ_PASSWORD)"
      },
      ZZ_PASSWORD: {
        valueFrom: {
          secretKeyRef: { secretName: "db-secret", key: "password" }
        }
      }
    })
  });

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});

describe("aggregate Recipe secret aliases", () => {
  function managedSecret(key: string) {
    return {
      valueFrom: {
        secretKeyRef: {
          secretName: "[reference('cache').properties.secrets.name]",
          key
        }
      }
    };
  }

  test.each(["REDIS_ADDR", "REDIS_ADDRESS", "RedisHost", "redis-port"])(
    "rejects aggregate Recipe output assigned to address-shaped %s",
    (name) => {
      const directory = temporaryDirectory();
      const compiledOutput = template({
        cache: radiusResource("Radius.Data/redisCaches@2025-08-01-preview", {}),
        web: containerEnv({ [name]: managedSecret("url") })
      });

      const result = runChecker(
        directory,
        fakeBicep(directory, sarif([]), 0, compiledOutput)
      );

      assert.equal(result.status, 1);
      assert.match(result.stderr, /aggregate-secret-alias/u);
      assert.match(result.stderr, new RegExp(`env\\.${name}`, "u"));
      assert.match(result.stderr, /Recipe-managed secret key "url"/u);
      assert.match(result.stderr, /names an address part/u);
      assert.match(result.stderr, /stop without publishing/u);
    }
  );

  test.each(["url", "URI", "connectionString", "connection-string", "dsn"])(
    "recognizes aggregate secret key %s",
    (key) => {
      const directory = temporaryDirectory();
      const compiledOutput = template({
        cache: radiusResource("Radius.Data/redisCaches@2025-08-01-preview", {}),
        web: containerEnv({ REDIS_ADDR: managedSecret(key) })
      });

      const result = runChecker(
        directory,
        fakeBicep(directory, sarif([]), 0, compiledOutput)
      );

      assert.equal(result.status, 1);
      assert.match(result.stderr, /aggregate-secret-alias/u);
    }
  );

  test.each([
    {
      name: "a matching aggregate-shaped target",
      env: { REDIS_URL: managedSecret("url") }
    },
    {
      name: "a discrete managed secret",
      env: { REDIS_ADDR: managedSecret("accessKey") }
    },
    {
      name: "an authored Secret",
      env: {
        REDIS_ADDR: {
          valueFrom: {
            secretKeyRef: { secretName: "app-config", key: "url" }
          }
        }
      }
    },
    {
      name: "a plain environment value",
      env: { REDIS_ADDR: { value: "redis:6379" } }
    },
    {
      name: "an alias to an authored Secret",
      env: {
        APP_URL_HELPER: {
          valueFrom: {
            secretKeyRef: { secretName: "app-config", key: "url" }
          }
        },
        REDIS_ADDR: { value: "$(APP_URL_HELPER)" }
      }
    },
    {
      name: "an aggregate-shaped alias target",
      env: {
        CACHE_URL_HELPER: managedSecret("url"),
        REDIS_URL: { value: "$(CACHE_URL_HELPER)" }
      }
    },
    {
      name: "an unresolved plain parameter",
      env: { REDIS_ADDR: { value: "[parameters('missing')]" } }
    },
    {
      name: "a malformed environment entry",
      env: { REDIS_ADDR: null }
    }
  ])("does not report $name", ({ env }) => {
    const directory = temporaryDirectory();
    const compiledOutput = template({
      web: containerEnv(env)
    });

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 0);
    assert.doesNotMatch(result.stderr, /aggregate-secret-alias/u);
  });

  test("rejects an aggregate Recipe secret passed through a helper", () => {
    const directory = temporaryDirectory();
    const compiledOutput = template({
      web: containerEnv({
        CACHE_URL_HELPER: managedSecret("url"),
        REDIS_ADDR: { value: "$(CACHE_URL_HELPER)" }
      })
    });

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /aggregate-secret-alias/u);
    assert.match(result.stderr, /through helper chain "CACHE_URL_HELPER"/u);
    assert.match(result.stderr, /pass-through helper does not convert/u);
  });

  test("rejects an aggregate Recipe secret passed through multiple helpers", () => {
    const directory = temporaryDirectory();
    const compiledOutput = template({
      web: containerEnv({
        CACHE_URL_HELPER: managedSecret("url"),
        INTERMEDIATE_URL: { value: "$(CACHE_URL_HELPER)" },
        REDIS_ADDR: { value: "$(INTERMEDIATE_URL)" }
      })
    });

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /through helper chain "INTERMEDIATE_URL" -> "CACHE_URL_HELPER"/u
    );
    assert.match(result.stderr, /pass-through helper does not convert/u);
  });

  test("describes an aggregate embedded in a larger value conservatively", () => {
    const directory = temporaryDirectory();
    const compiledOutput = template({
      web: containerEnv({
        CACHE_URL_HELPER: managedSecret("url"),
        REDIS_ADDR: { value: "$(CACHE_URL_HELPER),abortConnect=false" }
      })
    });

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /Embedding the aggregate in a larger value does not prove/u
    );
    assert.doesNotMatch(result.stderr, /pass-through helper/u);
  });

  test("checks aggregate secret names and keys passed into a local module", () => {
    const directory = temporaryDirectory();
    const compiledOutput = template({
      service: localModuleResources(
        {
          web: containerEnv({
            REDIS_ADDR: {
              valueFrom: {
                secretKeyRef: {
                  secretName: "[parameters('cacheSecretName')]",
                  key: "[parameters('outputName')]"
                }
              }
            }
          })
        },
        {
          cacheSecretName: { type: "string" },
          outputName: { type: "string" }
        },
        {
          cacheSecretName: {
            value: "[reference('cache').properties.secrets.name]"
          },
          outputName: { value: "url" }
        }
      )
    });

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /service\.web\.properties/u);
  });

  test("rejects direct and helper aliases in captured Bicep output", () => {
    const directory = temporaryDirectory();
    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, bicepFixture("aggregate-secret-alias"))
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /env\.REDIS_HOST: Recipe-managed/u);
    assert.match(
      result.stderr,
      /env\.REDIS_ADDR: Recipe-managed.*through helper chain "CACHE_URL_HELPER"/u
    );
  });

  test("rejects a module-provided secret name and key in captured Bicep output", () => {
    const directory = temporaryDirectory();
    const result = runChecker(
      directory,
      fakeBicep(
        directory,
        sarif([]),
        0,
        bicepFixture("aggregate-secret-module")
      )
    );

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /child\.web\.properties.*Recipe-managed secret key "url"/u
    );
  });
});

test.each([
  ["a dotted name", "DB.PASSWORD"],
  ["a hyphenated name", "DB-PASSWORD"]
])("reports %s that the kubelet would still look up", (_label, helper) => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    web: containerEnv({
      APP_DATABASE_OPTIONS: { value: `password=$(${helper})` },
      [helper]: { value: "secret" }
    })
  });

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /runtime-variable/u);
});

test("reports a repeated reference once", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    web: containerEnv({
      APP_DATABASE_OPTIONS: {
        value: "primary=$(DB_PASSWORD);replica=$(DB_PASSWORD)"
      },
      DB_PASSWORD: { value: "secret" }
    })
  });

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.equal(result.stderr.match(/runtime-variable/gu)?.length, 1);
});

test("ignores a name this container's env does not define", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    web: containerEnv({
      APP_ENDPOINT: { value: "http://$(CONNECTION_DB_HOST):5432" }
    })
  });

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});

test("reports a variable that reads itself", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    web: containerEnv({ APP_PATH: { value: "$(APP_PATH):/extra" } })
  });

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot read itself/u);
});

test("treats an escaped $$(NAME) as literal text", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    web: containerEnv({
      APP_TEMPLATE: { value: "literal $$(DB_PASSWORD)" },
      DB_PASSWORD: { value: "secret" }
    })
  });

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});

test("reports an unresolved expansion inside a nested module", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    stack: localModuleResources({
      web: containerEnv({
        APP_DATABASE_OPTIONS: { value: "password=$(DB_PASSWORD)" },
        DB_PASSWORD: { value: "secret" }
      })
    })
  });

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /stack\.web\.properties\.containers\.web\.env\./u
  );
});

test("reports an unresolved expansion in a value supplied by a parameter default", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template(
    {
      web: containerEnv({
        APP_DATABASE_OPTIONS: { value: "[parameters('options')]" },
        DB_PASSWORD: { value: "secret" }
      })
    },
    { options: { type: "string", defaultValue: "password=$(DB_PASSWORD)" } }
  );

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /runtime-variable/u);
});

test("stays silent when letter case decides the ordering", () => {
  const directory = temporaryDirectory();
  // Ordinally APP_credential sorts after APP_OPTIONS ('c' > 'O'), but folded it
  // sorts before ('C' < 'O'). The two answers disagree, so the check says
  // nothing rather than risk failing a model the deployed sort would resolve.
  const compiledOutput = template({
    web: containerEnv({
      APP_OPTIONS: { value: "password=$(APP_credential)" },
      APP_credential: { value: "secret" }
    })
  });

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});

test("reports a lowercase helper that sorts after under every comparison", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    web: containerEnv({
      APP_DATABASE_OPTIONS: { value: "password=$(app_password)" },
      app_password: { value: "secret" }
    })
  });

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /runtime-variable/u);
});

test("resolves a top-level source-reference parameter default", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template(
    {
      web: radiusResource("Radius.Compute/containers@2025-08-01-preview", {
        codeReference: "[parameters('sourceReference')]"
      })
    },
    {
      sourceReference: {
        type: "string",
        defaultValue: "src/app.ts#L12"
      }
    }
  );

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});

test("rejects an unresolved top-level source-reference expression", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template(
    {
      web: radiusResource("Radius.Compute/containers@2025-08-01-preview", {
        codeReference: "[parameters('sourceReference')]"
      })
    },
    { sourceReference: { type: "string" } }
  );

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /must resolve to a repo-relative worktree path/u);
});

test("resolves source-reference parameters through local module invocations", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    module: localModuleResources(
      {
        queue: radiusResource("Radius.Messaging/rabbitMQ@2025-08-01-preview", {
          codeReference: "[parameters('sourceReference')]"
        })
      },
      { sourceReference: { type: "string" } },
      { sourceReference: { value: "src/queue.ts#L4" } }
    )
  });

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});

test("checks source references inside local modules", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    module: localModuleResources({
      queue: {
        type: "Radius.Messaging/rabbitMQ@2025-08-01-preview",
        properties: { properties: {} }
      }
    })
  });

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /module\.queue\.properties\.codeReference/u);
});

test.each([
  "Dockerfile",
  "services/api/Dockerfile",
  "Dockerfile.prod",
  "api.Dockerfile",
  "docker-compose.yml",
  "docker-compose.override.yaml",
  "compose.yaml",
  "deploy/chart.yaml",
  "deploy/values.yaml",
  "services/api/dockerfile#L3",
  "https://github.com/acme/app/blob/main/services/api/Dockerfile",
  "https://github.com/acme/app/blob/main/Docker%66ile",
  "https://github.com/acme/app/blob/main/services/api/docker-compose%2Eyml",
  "https://github.com/acme/app/blob/main/bad%ZZdir/Dockerfile"
])(
  "rejects a packaging file as a container source reference: %s",
  (codeReference) => {
    const directory = temporaryDirectory();
    const compiledOutput = template({
      web: radiusResource("Radius.Compute/containers@2025-08-01-preview", {
        codeReference
      })
    });

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /is a packaging file/u);
    assert.match(result.stderr, /web\.properties\.codeReference/u);
  }
);

test("accepts the Dockerfile a containerImages resource builds from", () => {
  // The image resource exists to build that file, so it is the definition site.
  // Only the workload that runs the image must point past it at the entrypoint.
  const directory = temporaryDirectory();
  const compiledOutput = template({
    image: radiusResource(containerImageType, {
      build: {
        source: `git::https://github.com/example/app.git?ref=${fullSha}`
      },
      codeReference: "services/api/Dockerfile"
    })
  });

  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});

test.each([
  "src/server.ts",
  "cmd/api/main.go#L12",
  "src/dockerfile-generator.ts",
  "src/compose-loader.ts"
])(
  "accepts a container entrypoint that is not a packaging file: %s",
  (codeReference) => {
    const directory = temporaryDirectory();
    const compiledOutput = template({
      web: radiusResource("Radius.Compute/containers@2025-08-01-preview", {
        codeReference
      })
    });

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  }
);

test("fails and surfaces a Bicep warning even when Bicep exits successfully", () => {
  const directory = temporaryDirectory();
  const result = runChecker(
    directory,
    fakeBicep(
      directory,
      sarif([
        {
          ruleId: "use-secure-value-for-secure-inputs",
          message: { text: "Property 'password' expects a secure value." },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: "file:///tmp/app.bicep" },
                region: { startLine: 12 }
              }
            }
          ]
        }
      ]),
      0
    )
  );

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /app\.bicep:12: warning use-secure-value-for-secure-inputs: Property 'password' expects a secure value\./u
  );
});

test("adds custom-type repair guidance to a codeReference BCP037 diagnostic", () => {
  const directory = temporaryDirectory();
  const result = runChecker(
    directory,
    fakeBicep(
      directory,
      sarif([
        {
          ruleId: "BCP037",
          message: {
            text: 'The property "codeReference" is not allowed on objects of type "properties".'
          },
          level: "error"
        }
      ]),
      1
    )
  );

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /add the optional codeReference string property/u
  );
  assert.match(result.stderr, /republish custom-types\.tgz/u);
});

// Bicep reports these without a SARIF `level`, so they print as "warning" while
// still failing the build. Each case asserts the failing status alongside the
// remedy, because a model that only saw the word "warning" is exactly the reader
// the hint exists for.
test("tells a sensitive property's diagnostic to use a @secure() parameter", () => {
  const directory = temporaryDirectory();
  const result = runChecker(
    directory,
    fakeBicep(
      directory,
      sarif([
        {
          ruleId: "use-secure-value-for-secure-inputs",
          message: {
            text: "Property 'password' expects a secure value, but the value provided may not be secure."
          }
        }
      ]),
      0
    )
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /compiled type marks this property secure/u);
  assert.match(
    result.stderr,
    /takes the value of a @secure\(\) parameter referenced by name/u
  );
  assert.match(result.stderr, /any string interpolation/u);
});

test("tells a credential-named parameter to carry the @secure() decorator", () => {
  const directory = temporaryDirectory();
  const result = runChecker(
    directory,
    fakeBicep(
      directory,
      sarif([
        {
          ruleId: "secure-secrets-in-params",
          message: {
            text: "Parameter 'dbPassword' may represent a secret (according to its name) and must be declared with the @secure() decorator."
          }
        }
      ]),
      0
    )
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /reads the parameter's name, not its value/u);
  assert.match(result.stderr, /add the @secure\(\) decorator/u);
  assert.match(result.stderr, /rename it instead/u);
});

test("tells a secure parameter with a default to drop the default", () => {
  const directory = temporaryDirectory();
  const result = runChecker(
    directory,
    fakeBicep(
      directory,
      sarif([
        {
          ruleId: "secure-parameter-default",
          message: {
            text: "Secure parameters should not have hardcoded defaults (except for empty or newGuid())."
          }
        }
      ]),
      0
    )
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Remove the default value/u);
  assert.match(
    result.stderr,
    /would commit the credential to the application definition/u
  );
});

// The remedies are keyed on the rule that has exactly one correct answer. A
// diagnostic about something else must report only what Bicep said, or the
// checker starts inventing fixes for problems it has not diagnosed.
test("adds no secure-value remedy to an unrelated diagnostic", () => {
  const directory = temporaryDirectory();
  const result = runChecker(
    directory,
    fakeBicep(
      directory,
      sarif([
        {
          ruleId: "BCP035",
          message: {
            text: 'The specified "object" declaration is missing the following required properties: "environment".'
          },
          level: "error"
        }
      ]),
      1
    )
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /BCP035/u);
  assert.doesNotMatch(result.stderr, /x-radius-sensitive/u);
  assert.doesNotMatch(result.stderr, /@secure\(\)/u);
});

// The codeReference remedy is the one hint that also inspects the message, so a
// BCP037 about any other property must not collect it.
test("adds no custom-type remedy to a BCP037 about another property", () => {
  const directory = temporaryDirectory();
  const result = runChecker(
    directory,
    fakeBicep(
      directory,
      sarif([
        {
          ruleId: "BCP037",
          message: {
            text: 'The property "unexpected" is not allowed on objects of type "properties".'
          },
          level: "error"
        }
      ]),
      1
    )
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /BCP037/u);
  assert.doesNotMatch(result.stderr, /custom-types\.tgz/u);
});

test.each(["note", "none"])(
  "surfaces %s diagnostics without failing",
  (level) => {
    const directory = temporaryDirectory();
    const result = runChecker(
      directory,
      fakeBicep(
        directory,
        sarif([
          {
            level,
            ruleId: "no-unused-vars",
            message: { text: "Variable 'unused' is declared but never used." }
          }
        ]),
        0
      )
    );

    assert.equal(result.status, 0);
    assert.match(result.stderr, new RegExp(`${level} no-unused-vars`, "u"));
  }
);

test.each(["note", "none"])(
  "accepts an ID-backed %s diagnostic without inline text",
  (level) => {
    const directory = temporaryDirectory();
    const result = runChecker(
      directory,
      fakeBicep(
        directory,
        sarif([
          {
            level,
            ruleId: "compiler-message",
            message: { id: "compiler-message-id", arguments: ["unused"] }
          }
        ]),
        0
      )
    );

    assert.equal(result.status, 0);
    assert.match(
      result.stderr,
      new RegExp(
        `${level} compiler-message: Bicep reported a diagnostic\\.`,
        "u"
      )
    );
  }
);

test("accepts a Markdown-backed informational diagnostic without inline text", () => {
  const directory = temporaryDirectory();
  const result = runChecker(
    directory,
    fakeBicep(
      directory,
      sarif([
        {
          level: "note",
          ruleId: "compiler-note",
          message: { markdown: "Compiler note." }
        }
      ]),
      0
    )
  );

  assert.equal(result.status, 0);
  assert.match(
    result.stderr,
    /note compiler-note: Bicep reported a diagnostic\./u
  );
});

test.each([
  { name: "diagnostic with omitted level", level: undefined },
  { name: "warning", level: "warning" },
  { name: "error", level: "error" }
])(
  "treats an ID-backed $name as unavailable without repair guidance",
  ({ level }) => {
    const directory = temporaryDirectory();
    stagedRun(directory, {
      attempts: REPAIR_COMPILE_LIMIT - 1,
      fingerprint: "previous model error"
    });
    const output = sarif([
      {
        ...(level === undefined ? {} : { level }),
        ruleId: "compiler-message",
        message: { id: "compiler-message-id" }
      }
    ]);

    const result = runChecker(directory, fakeBicep(directory, output, 1));

    assert.equal(result.status, 2);
    assert.equal(result.stderr, `${output}\n`);
    assert.deepEqual(readRepair(directory), {
      attempts: REPAIR_COMPILE_LIMIT,
      fingerprint: "previous model error"
    });
    assert.doesNotMatch(result.stderr, /same compiler failure/u);
    assert.doesNotMatch(result.stderr, /materially different fix/u);
    assert.doesNotMatch(result.stderr, /repair budget is now spent/u);
  }
);

test("preserves a Bicep compiler failure", () => {
  const directory = temporaryDirectory();
  const result = runChecker(
    directory,
    fakeBicep(
      directory,
      sarif([
        {
          level: "error",
          ruleId: "BCP007",
          message: { text: "This declaration type is not recognized." }
        }
      ]),
      1
    )
  );

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /error BCP007: This declaration type is not recognized\./u
  );
});

test("normalizes a Bicep error with child exit 2 to a model failure", () => {
  const directory = temporaryDirectory();
  const result = runChecker(
    directory,
    fakeBicep(
      directory,
      sarif([
        {
          level: "error",
          ruleId: "BCP007",
          message: { text: "This declaration type is not recognized." }
        }
      ]),
      2
    )
  );

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /error BCP007: This declaration type is not recognized\./u
  );
  assert.doesNotMatch(result.stderr, /exited with status/u);
});

test("reports a nonzero child exit without actionable diagnostics as unavailable", () => {
  const directory = temporaryDirectory();
  const result = runChecker(
    directory,
    fakeBicep(
      directory,
      sarif([
        {
          level: "note",
          ruleId: "compiler-note",
          message: { text: "Compilation stopped before producing a verdict." }
        }
      ]),
      7
    )
  );

  assert.equal(result.status, 2);
  assert.match(result.stderr, /note compiler-note/u);
  assert.match(
    result.stderr,
    /Bicep exited with status 7 without returning an actionable warning or error diagnostic\./u
  );
});

test.runIf(process.platform !== "win32")(
  "reports a signaled child without actionable diagnostics as unavailable",
  () => {
    const directory = temporaryDirectory();
    const env = fakeBicep(directory, sarif([]), 0);
    fs.writeFileSync(
      path.join(directory, "build"),
      [
        `process.stderr.write(${JSON.stringify(sarif([]))});`,
        'process.kill(process.pid, "SIGTERM");',
        ""
      ].join("\n")
    );

    const result = runChecker(directory, env);

    assert.equal(result.status, 2);
    assert.match(
      result.stderr,
      /Bicep exited with status null after receiving signal SIGTERM without returning an actionable warning or error diagnostic\./u
    );
  }
);

test("fails closed when Bicep diagnostics are not valid SARIF", () => {
  const directory = temporaryDirectory();
  const result = runChecker(
    directory,
    fakeBicep(directory, "warning: boom", 0)
  );

  assert.equal(result.status, 2);
  assert.equal(result.stderr, "warning: boom\n");
});

test("reads SARIF after the native OCI feature notice without discarding other text", () => {
  const directory = temporaryDirectory();
  const notice =
    "WARNING: The following experimental Bicep features have been enabled: OCI registry support. Experimental features should be enabled for testing purposes only, as there are no guarantees about the quality or stability of these features. Do not enable these settings for any production usage, or your production environment may be subject to breaking.";
  const findings = sarif([
    { level: "error", ruleId: "BCP192", message: { text: "restore failed" } }
  ]);
  const result = runChecker(
    directory,
    fakeBicep(directory, `${notice}\r\n${findings}`, 1)
  );
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(notice));
  assert.match(result.stderr, /error BCP192: restore failed/u);
  const unexpected = runChecker(
    directory,
    fakeBicep(directory, `${notice}\nother output\n${sarif([])}`, 0)
  );
  assert.equal(unexpected.status, 2);
  assert.match(unexpected.stderr, /other output/u);
});

test("accepts a SARIF run with omitted results", () => {
  const directory = temporaryDirectory();
  const result = runChecker(
    directory,
    fakeBicep(directory, JSON.stringify({ runs: [{}] }), 0)
  );

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});

it.each([
  { name: "missing runs", output: JSON.stringify({}) },
  { name: "an empty runs array", output: JSON.stringify({ runs: [] }) },
  { name: "a null run", output: JSON.stringify({ runs: [null] }) },
  {
    name: "non-array results",
    output: JSON.stringify({ runs: [{ results: {} }] })
  },
  {
    name: "null results",
    output: JSON.stringify({ runs: [{ results: null }] })
  },
  {
    name: "a null result",
    output: JSON.stringify({ runs: [{ results: [null] }] })
  }
])("fails closed for SARIF with $name", ({ output }) => {
  const directory = temporaryDirectory();
  const result = runChecker(directory, fakeBicep(directory, output, 0));

  assert.equal(result.status, 2);
  assert.notEqual(result.stderr, "");
});

it.each([
  { name: "a missing message", result: { level: "note" } },
  { name: "a null message", result: { level: "note", message: null } },
  {
    name: "a string message",
    result: { level: "note", message: "compiler note" }
  },
  {
    name: "non-string message text",
    result: { level: "note", message: { text: null } }
  },
  {
    name: "empty message text",
    result: { level: "note", message: { text: "" } }
  },
  {
    name: "blank message text",
    result: { level: "note", message: { text: " \n\t" } }
  },
  {
    name: "an unsupported level",
    result: { level: "info", message: { text: "Compiler note." } }
  },
  {
    name: "a non-string rule ID",
    result: { level: "note", ruleId: 7, message: { text: "Compiler note." } }
  }
])("fails closed for a SARIF result with $name", ({ result }) => {
  const directory = temporaryDirectory();
  const output = sarif([result]);
  const checked = runChecker(directory, fakeBicep(directory, output, 0));

  assert.equal(checked.status, 2);
  assert.equal(checked.stderr, `${output}\n`);
  assert.doesNotMatch(checked.stderr, /Bicep reported a diagnostic/u);
});

it.each([
  { name: "a numeric message ID", metadata: { id: 7 } },
  { name: "null Markdown", metadata: { markdown: null } },
  { name: "non-string arguments", metadata: { arguments: [1] } }
])("preserves useful text despite $name", ({ metadata }) => {
  const directory = temporaryDirectory();
  const result = runChecker(
    directory,
    fakeBicep(
      directory,
      sarif([
        {
          level: "warning",
          ruleId: "compiler-warning",
          message: { text: "Useful compiler warning.", ...metadata }
        }
      ]),
      0
    )
  );

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /warning compiler-warning: Useful compiler warning\./u
  );
});

test("reports the fallback when Bicep returns no diagnostics output", () => {
  const directory = temporaryDirectory();
  const result = runChecker(directory, fakeBicep(directory, "", 0));

  assert.equal(result.status, 2);
  assert.equal(
    result.stderr,
    "Bicep did not return valid SARIF diagnostics.\n"
  );
});

test("combines diagnostics from every SARIF run", () => {
  const directory = temporaryDirectory();
  const result = runChecker(
    directory,
    fakeBicep(
      directory,
      JSON.stringify({
        runs: [
          {
            results: [
              {
                level: "note",
                ruleId: "first-run",
                message: { text: "First run note." }
              }
            ]
          },
          {
            results: [
              {
                level: "error",
                ruleId: "second-run",
                message: { text: "Second run error." }
              }
            ]
          }
        ]
      }),
      0
    )
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /note first-run: First run note\./u);
  assert.match(result.stderr, /error second-run: Second run error\./u);
});

test("ignores Bicep overrides and PATH", () => {
  const directory = temporaryDirectory();
  const result = runChecker(directory, {
    ...fakeBicep(directory, sarif([]), 0),
    BICEP_BINARY: path.join(directory, "other-bicep"),
    PATH: ""
  });

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});

test("fails closed when compiled output is not valid JSON", () => {
  const directory = temporaryDirectory();
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, "not json")
  );

  assert.equal(result.status, 2);
  assert.match(result.stderr, /Bicep did not return valid compiled JSON/u);
});

test("reports a compiler warning but returns unavailable when compiled JSON is invalid", () => {
  const directory = temporaryDirectory();
  stagedRun(directory, { attempts: 1, fingerprint: "previous model error" });
  const result = runChecker(
    directory,
    fakeBicep(
      directory,
      sarif([
        {
          level: "warning",
          ruleId: "compiler-warning",
          message: { text: "Compiler warning." }
        }
      ]),
      0,
      "not json"
    )
  );

  assert.equal(result.status, 2);
  assert.match(result.stderr, /warning compiler-warning/u);
  assert.match(result.stderr, /Bicep did not return valid compiled JSON/u);
  assert.deepEqual(readRepair(directory), {
    attempts: 2,
    fingerprint: "previous model error"
  });
  assert.doesNotMatch(result.stderr, /same compiler failure/u);
  assert.doesNotMatch(result.stderr, /repair budget is now spent/u);
});

it.each([
  { name: "null", output: "null" },
  { name: "an array", output: "[]" },
  { name: "a number", output: "42" },
  { name: "a string", output: JSON.stringify("template") }
])("fails closed when compiled output is $name", ({ output }) => {
  const directory = temporaryDirectory();
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, output)
  );

  assert.equal(result.status, 2);
  assert.match(result.stderr, /Bicep did not return valid compiled JSON/u);
});

test("fails closed when the managed Bicep executable is missing", () => {
  const directory = temporaryDirectory();
  const missingHome = path.join(directory, "missing-home");
  const result = runChecker(directory, {
    HOME: missingHome,
    USERPROFILE: missingHome
  });

  assert.equal(result.status, 2);
  assert.notEqual(result.stderr, "");
});

it.each([
  {
    name: "an abbreviated SHA",
    source: "git::https://github.com/example/app.git?ref=eb33f12",
    ref: "eb33f12"
  },
  {
    name: "a numeric seven-character SHA",
    source: "git::https://github.com/example/app.git?ref=5568077",
    ref: "5568077"
  },
  {
    name: "an uppercase abbreviated SHA",
    source: "git::https://github.com/example/app.git?ref=EB33F12",
    ref: "EB33F12"
  },
  {
    name: "an eight-character hexadecimal SHA",
    source: "git::https://github.com/example/app.git?ref=deadbeef",
    ref: "deadbeef"
  },
  {
    name: "an ambiguous seven-character hexadecimal ref",
    source: "git::https://github.com/example/app.git?ref=deadbee",
    ref: "deadbee"
  },
  {
    name: "an abbreviated SHA after another query parameter",
    source: "git::https://github.com/example/app.git?context=src&ref=eb33f12",
    ref: "eb33f12"
  },
  {
    name: "an abbreviated SHA before a URL fragment",
    source: "git::https://github.com/example/app.git?ref=eb33f12#readme",
    ref: "eb33f12"
  },
  {
    name: "a percent-encoded abbreviated SHA",
    source: "git::https://github.com/example/app.git?ref=%65b33f12",
    ref: "eb33f12"
  },
  {
    name: "the first of two refs when it is an abbreviated SHA",
    source: `git::https://github.com/example/app.git?ref=eb33f12&ref=${fullSha}`,
    ref: "eb33f12"
  },
  {
    name: "a 39-character SHA",
    source: `git::https://github.com/example/app.git?ref=${"a".repeat(39)}`,
    ref: "a".repeat(39)
  }
])("rejects a container image build source with $name", ({ source, ref }) => {
  const directory = temporaryDirectory();
  const compiledOutput = template({ image: imageResource(source) });
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /container-image-build-source/u);
  assert.ok(result.stderr.includes(ref));
});

it.each([
  {
    name: "a source without a ref",
    source: "git::https://github.com/example/app.git"
  },
  {
    name: "a source with other query parameters but no ref",
    source: "git::https://github.com/example/app.git?context=src"
  },
  {
    name: "an empty ref",
    source: "git::https://github.com/example/app.git?ref="
  },
  {
    name: "a branch",
    source: "git::https://github.com/example/app.git?ref=main"
  },
  {
    name: "a bare release tag",
    source: "git::https://github.com/example/app.git?ref=v1.2.3"
  },
  {
    name: "an explicit release tag with a hexadecimal name",
    source: "git::https://github.com/example/app.git?ref=refs/tags/deadbee"
  },
  {
    name: "an explicit branch with a hexadecimal name",
    source: "git::https://github.com/example/app.git?ref=refs/heads/deadbee"
  },
  {
    name: "a percent-encoded explicit tag",
    source: "git::https://github.com/example/app.git?ref=refs%2Ftags%2Fdeadbee"
  },
  {
    name: "an eight-digit date tag",
    source: "git::https://github.com/example/app.git?ref=20240817"
  },
  {
    name: "a nine-digit numeric tag",
    source: "git::https://github.com/example/app.git?ref=123456789"
  },
  {
    name: "a six-character hexadecimal ref",
    source: "git::https://github.com/example/app.git?ref=abc123"
  },
  {
    name: "the hexadecimal ref cafe",
    source: "git::https://github.com/example/app.git?ref=cafe"
  },
  {
    name: "the hexadecimal ref beef",
    source: "git::https://github.com/example/app.git?ref=beef"
  },
  {
    name: "the hexadecimal ref added",
    source: "git::https://github.com/example/app.git?ref=added"
  },
  {
    name: "the hexadecimal ref facade",
    source: "git::https://github.com/example/app.git?ref=facade"
  },
  {
    name: "a full 40-character SHA",
    source: `git::https://github.com/example/app.git?ref=${fullSha}`
  }
])("accepts $name", ({ source }) => {
  const directory = temporaryDirectory();
  const compiledOutput = template({ image: imageResource(source) });
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});

test("checks every container image build source", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    goodImage: imageResource(
      "git::https://github.com/example/good.git?ref=refs/tags/v1.2.3"
    ),
    badImage: imageResource(
      "git::https://github.com/example/bad.git?ref=eb33f12"
    )
  });
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /badImage\.properties\.build\.source/u);
  assert.doesNotMatch(result.stderr, /goodImage\.properties\.build\.source/u);
  assert.match(result.stderr, /refs\/tags\/v1\.2\.3/u);
});

test("reports every invalid container image build source", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    firstImage: imageResource(
      "git::https://github.com/example/first.git?ref=eb33f12"
    ),
    secondImage: imageResource(
      "git::https://github.com/example/second.git?ref=abc1234"
    )
  });
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /firstImage\.properties\.build\.source/u);
  assert.match(result.stderr, /secondImage\.properties\.build\.source/u);
  assert.match(result.stderr, /eb33f12/u);
  assert.match(result.stderr, /abc1234/u);
});

test("allows an abbreviated image tag with a full build ref", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    image: radiusResource(containerImageType, {
      tag: "eb33f12",
      build: {
        source: `git::https://github.com/example/app.git?ref=${fullSha}`
      }
    })
  });
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});

it.each([
  { name: "missing", source: undefined },
  { name: "null", source: null },
  { name: "numeric", source: 7 },
  { name: "object", source: { ref: "eb33f12" } }
])("ignores a $name build source", ({ source }) => {
  const directory = temporaryDirectory();
  const compiledOutput = template({ image: imageResource(source) });
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});

test("checks container image build sources in local modules", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    module: localModule("git::https://github.com/example/app.git?ref=eb33f12")
  });
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /module\.image\.properties\.build\.source/u);
});

test("uses each local module's parameter defaults", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template(
    {
      module: localModule("[parameters('buildSource')]", {
        buildSource: {
          type: "string",
          defaultValue: "git::https://github.com/example/app.git?ref=eb33f12"
        }
      })
    },
    {
      buildSource: {
        type: "string",
        defaultValue: `git::https://github.com/example/app.git?ref=${fullSha}`
      }
    }
  );
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /eb33f12/u);
});

test("resolves local module parameters in the parent scope", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template(
    {
      module: localModule(
        interpolatedGitRef,
        { gitRef: { type: "string" } },
        { gitRef: { value: "[parameters('gitRef')]" } }
      )
    },
    {
      gitRef: {
        type: "string",
        defaultValue: "eb33f12"
      }
    }
  );
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /eb33f12/u);
});

test("rejects a literal ref supplied by a local module invocation", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    module: localModule(
      interpolatedGitRef,
      { gitRef: { type: "string" } },
      { gitRef: { value: "eb33f12" } }
    )
  });
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /module\.image\.properties\.build\.source/u);
  assert.match(result.stderr, /eb33f12/u);
});

test("resolves parameters through nested local module invocations", () => {
  const directory = temporaryDirectory();
  const innerModule = localModule(
    interpolatedGitRef,
    { gitRef: { type: "string" } },
    { gitRef: { value: "[parameters('gitRef')]" } }
  );
  const outerModule = localModuleResources(
    { inner: innerModule },
    { gitRef: { type: "string" } },
    { gitRef: { value: "eb33f12" } }
  );
  const compiledOutput = template({ outer: outerModule });
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /outer\.inner\.image\.properties\.build\.source/u
  );
  assert.match(result.stderr, /eb33f12/u);
});

test("module invocation parameters override nested defaults", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    module: localModule(
      interpolatedGitRef,
      {
        gitRef: {
          type: "string",
          defaultValue: "eb33f12"
        }
      },
      { gitRef: { value: fullSha } }
    )
  });
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});

test("does not use a nested default when its invocation value is unresolved", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    module: localModule(
      interpolatedGitRef,
      {
        gitRef: {
          type: "string",
          defaultValue: "eb33f12"
        }
      },
      { gitRef: { value: "[variables('gitRef')]" } }
    )
  });
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});

test("unwraps and rejects a short buildSource parameter default", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template(
    { image: imageResource("[parameters('buildSource')]") },
    {
      buildSource: {
        type: "string",
        defaultValue: "git::https://github.com/example/app.git?ref=abc1234"
      }
    }
  );
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /abc1234/u);
});

test("resolves an interpolated ref parameter default", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template(
    {
      image: imageResource(interpolatedGitRef)
    },
    {
      gitRef: {
        type: "string",
        defaultValue: "eb33f12"
      }
    }
  );
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /eb33f12/u);
});

test("accepts literal and parameter-default full or tagged build refs", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template(
    {
      literal: imageResource(
        `git::https://github.com/example/app.git?ref=${fullSha}`
      ),
      parameter: imageResource("[parameters('buildSource')]"),
      tagParameter: imageResource("[parameters('tagSource')]")
    },
    {
      buildSource: {
        type: "string",
        defaultValue: `git::https://github.com/example/app.git?ref=${fullSha}`
      },
      tagSource: {
        type: "string",
        defaultValue:
          "git::https://github.com/example/app.git?ref=refs/tags/v1.91.0"
      }
    }
  );
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});

test("ignores build sources that do not resolve to literal refs", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    variable: imageResource("[variables('source')]"),
    formatted: imageResource(
      "[format('git::https://github.com/example/app.git?ref={0}', variables('sha'))]"
    ),
    formattedParameter: imageResource(interpolatedGitRef),
    parameter: imageResource("[parameters('buildSource')]"),
    build: radiusResource(containerImageType, {
      build: "[parameters('build')]"
    })
  });
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});

test("ignores Git refs outside container image resources", () => {
  const directory = temporaryDirectory();
  const compiledOutput = template({
    other: radiusResource("Example/other@2025-01-01", {
      source: "git::https://github.com/example/app.git?ref=eb33f12"
    })
  });
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, compiledOutput)
  );

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});

test("rejects an interpolated ref from captured Bicep output", () => {
  const directory = temporaryDirectory();
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, bicepFixture("interpolated-ref"))
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /containerImage\.properties\.build\.source/u);
  assert.match(result.stderr, /eb33f12/u);
});

test("rejects a local module argument from captured Bicep output", () => {
  const directory = temporaryDirectory();
  const result = runChecker(
    directory,
    fakeBicep(directory, sarif([]), 0, bicepFixture("local-module-ref"))
  );

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /child\.containerImage\.properties\.build\.source/u
  );
  assert.match(result.stderr, /eb33f12/u);
});

// One SARIF diagnostic, at a given line, so a case can vary the rule, text,
// and optional column fields independently.
function diagnostic(
  ruleId: string,
  text: string,
  startLine: number,
  columns: {
    startColumn?: number;
    charOffset?: number;
  } = {}
) {
  return {
    level: "error",
    ruleId,
    message: { text },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: "file:///fixture/app.bicep" },
          region: {
            startLine,
            ...columns
          }
        }
      }
    ]
  };
}

describe("diagnostic locations", () => {
  const uri = "file:///fixture/app.bicep";
  const text = "Invalid syntax.";
  const message = `error BCP236: ${text}`;

  it("preserves charOffset columns from captured Bicep SARIF output", () => {
    const directory = temporaryDirectory();
    const result = runChecker(
      directory,
      fakeBicep(
        directory,
        bicepFixture("diagnostic-columns", "diagnostics.sarif.json"),
        1
      )
    );

    assert.equal(result.status, 1);
    assert.deepEqual(result.stderr.trimEnd().split("\n"), [
      `${uri}:2:5: warning no-unused-vars: Variable "healthy" is declared but never used. [https://aka.ms/bicep/linter-diagnostics#no-unused-vars]`,
      `${uri}:5:10: error BCP018: Expected the ":" character at this location. [https://aka.ms/bicep/core-diagnostics#BCP018]`,
      `${uri}:5:16: error BCP009: Expected a literal value, an array, an object, a parenthesized expression, or a function call at this location. [https://aka.ms/bicep/core-diagnostics#BCP009]`,
      `${uri}:7:24: error BCP062: The referenced declaration with name "objectValue" is not valid. [https://aka.ms/bicep/core-diagnostics#BCP062]`
    ]);
  });

  it("prefers the standard startColumn when both column fields are present", () => {
    const directory = temporaryDirectory();
    const result = runChecker(
      directory,
      fakeBicep(
        directory,
        sarif([
          diagnostic("BCP236", text, 7, {
            startColumn: 17,
            charOffset: 41
          })
        ]),
        1
      )
    );

    assert.equal(result.status, 1);
    assert.equal(result.stderr, `${uri}:7:17: ${message}\n`);
  });

  it.each([
    {
      name: "missing column",
      locations: diagnostic("BCP236", text, 7).locations,
      prefix: `${uri}:7: `
    },
    {
      name: "zero column",
      locations: diagnostic("BCP236", text, 7, { charOffset: 0 }).locations,
      prefix: `${uri}:7: `
    },
    {
      name: "unsafe column",
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri },
            region: {
              startLine: 7,
              charOffset: Number.MAX_SAFE_INTEGER + 1
            }
          }
        }
      ],
      prefix: `${uri}:7: `
    },
    {
      name: "the absence of a column when an invalid standard column is not replaced by the Bicep field",
      locations: diagnostic("BCP236", text, 7, {
        startColumn: 0,
        charOffset: 17
      }).locations,
      prefix: `${uri}:7: `
    },
    {
      name: "position without URI",
      locations: [
        { physicalLocation: { region: { startLine: 7, charOffset: 17 } } }
      ],
      prefix: "line 7: "
    },
    {
      name: "column without line",
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri },
            region: { charOffset: 17 }
          }
        }
      ],
      prefix: `${uri}: `
    },
    {
      name: "column on line zero",
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri },
            region: { startLine: 0, charOffset: 17 }
          }
        }
      ],
      prefix: `${uri}: `
    },
    {
      name: "secondary column",
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri },
            region: { startLine: 7 }
          }
        },
        {
          physicalLocation: {
            artifactLocation: { uri },
            region: { startLine: 8, charOffset: 41 }
          }
        }
      ],
      prefix: `${uri}:7: `
    },
    {
      name: "secondary location",
      locations: [
        {},
        {
          physicalLocation: {
            artifactLocation: { uri },
            region: { startLine: 8, charOffset: 41 }
          }
        }
      ],
      prefix: ""
    }
  ])(
    "preserves $name without inventing a location",
    ({ locations, prefix }) => {
      const directory = temporaryDirectory();
      const result = runChecker(
        directory,
        fakeBicep(
          directory,
          sarif([
            {
              level: "error",
              ruleId: "BCP236",
              message: { text },
              locations
            }
          ]),
          1
        )
      );

      assert.equal(result.status, 1);
      assert.equal(result.stderr, `${prefix}${message}\n`);
    }
  );
});

// --- Repair budget ---------------------------------------------------------
//
// The checker bounds the authoring repair loop when the model it is compiling
// sits in a staged modeling run. It re-implements the rules that
// packages/core/src/modeling/app-staging.ts owns, because it ships inside the
// installed plugin where the workspace packages do not exist, so these tests
// also assert the two copies agree.

// Compiler output holding a single Bicep diagnostic.
function bcp(code: number, text: string, startLine: number): string {
  return sarif([
    diagnostic(`BCP${code.toString().padStart(3, "0")}`, text, startLine)
  ]);
}

const failure = sarif([
  {
    level: "error",
    ruleId: "BCP057",
    message: {
      text: "The name 'missing' does not exist in the current context."
    },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: "file:///tmp/app.bicep" },
          region: { startLine: 12 }
        }
      }
    ]
  }
]);

const otherFailure = sarif([
  {
    level: "error",
    ruleId: "BCP062",
    message: { text: "The referenced declaration is not valid." }
  }
]);

// The same diagnostic reported at a line that moved because the model was
// edited above it.
const shiftedFailure = sarif([
  {
    level: "error",
    ruleId: "BCP057",
    message: {
      text: "The name 'missing' does not exist in the current context."
    },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: "file:///tmp/app.bicep" },
          region: { startLine: 48 }
        }
      }
    ]
  }
]);

function writeRunRecord(directory: string, record: unknown): void {
  fs.writeFileSync(
    path.join(directory, STAGING_RUN_RECORD),
    typeof record === "string" ? record : JSON.stringify(record, null, 2)
  );
}

function readRepair(directory: string): unknown {
  return (
    JSON.parse(
      fs.readFileSync(path.join(directory, STAGING_RUN_RECORD), "utf8")
    ) as { repair?: unknown }
  ).repair;
}

function stagedRun(directory: string, repair?: unknown): void {
  writeRunRecord(directory, {
    version: 1,
    runId: "test-run",
    baseline: { "app.bicep": null },
    ...(repair === undefined ? {} : { repair })
  });
}

describe("repair budget", () => {
  it("refuses to create a validation snapshot from a malformed authoring record", async () => {
    const stage = beginManagedRun(temporaryDirectory());
    try {
      fs.writeFileSync(path.join(stage.stagingDir, "app.bicep"), "");
      fs.writeFileSync(path.join(stage.stagingDir, "app.origin.json"), "{}");
      fs.writeFileSync(path.join(stage.stagingDir, "bicepconfig.json"), "{}");
      fs.writeFileSync(path.join(stage.stagingDir, "run.json"), "{");
      await assert.rejects(
        stage.validate(async () => {
          assert.fail("Malformed authoring records must not reach validation");
        }),
        /run record is invalid/u
      );
    } finally {
      stage.cancel();
    }
  });

  it("charges final validation to the snapshot without changing the exhausted authoring record", async () => {
    const workspace = temporaryDirectory();
    const stage = beginManagedRun(workspace);
    try {
      fs.writeFileSync(path.join(stage.stagingDir, "app.bicep"), "");
      fs.writeFileSync(path.join(stage.stagingDir, "app.origin.json"), "{}");
      fs.writeFileSync(path.join(stage.stagingDir, "bicepconfig.json"), "{}");
      const contract = resolvedTypes({});
      stagedResolvedTypes(stage.stagingDir, contract);
      const repair = { attempts: REPAIR_COMPILE_LIMIT, fingerprint: null };
      stagedRun(stage.stagingDir, repair);
      const originalRun = path.join(stage.stagingDir, "run.json");
      const originalRecord = fs.readFileSync(originalRun, "utf8");
      await stage.validate(async (app) => {
        assert.notEqual(path.dirname(app), stage.stagingDir);
        assert.deepEqual(
          JSON.parse(
            fs.readFileSync(
              path.join(path.dirname(app), RESOLVED_TYPES),
              "utf8"
            )
          ),
          contract
        );
        const env = fakeBicep(path.dirname(app), sarif([]), 0);
        const result = spawnSync(
          process.execPath,
          [checker, app, "--require-staged"],
          { encoding: "utf8", env: { ...process.env, ...env } }
        );
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(readRepair(path.dirname(app)), {
          attempts: 1,
          fingerprint: null
        });
      });
      assert.equal(fs.readFileSync(originalRun, "utf8"), originalRecord);
    } finally {
      stage.cancel();
    }
  });

  it.each([
    [".radius", ".staging-managed-fixture"],
    [".radius", ".staging-managed-validation-fixture"],
    ["other", ".staging-managed-validation-fixture"]
  ])(
    "rejects the obsolete budget bypass regardless of staging path (%s/%s)",
    (parent, name) => {
      const directory = path.join(temporaryDirectory(), parent, name);
      fs.mkdirSync(directory, { recursive: true });
      const repair = { attempts: REPAIR_COMPILE_LIMIT, fingerprint: null };
      stagedRun(directory, repair);
      const app = path.join(directory, "app.bicep");
      fs.writeFileSync(app, "");
      const runFile = path.join(directory, "run.json");
      const before = fs.readFileSync(runFile, "utf8");
      const env = fakeBicep(directory, sarif([]), 0);
      const spawned = path.join(directory, "compiler-started");
      fs.writeFileSync(
        path.join(directory, "build"),
        `require("node:fs").writeFileSync(${JSON.stringify(spawned)}, "");`
      );
      for (const [args, diagnostic] of [
        [["--managed-final"], /does not accept --managed-final/u],
        [[], /No new validation was run/u],
        [["--require-staged"], /No new validation was run/u]
      ] as const) {
        const complete = spawnSync(process.execPath, [checker, app, ...args], {
          encoding: "utf8",
          env: { ...process.env, ...env }
        });
        assert.equal(complete.status, 2);
        assert.match(complete.stderr, diagnostic);
      }
      assert.equal(fs.existsSync(spawned), false);
      assert.equal(fs.readFileSync(runFile, "utf8"), before);
    }
  );

  it("fails closed when final validation has no staged run record", () => {
    const directory = temporaryDirectory();
    const app = path.join(directory, "app.bicep");
    fs.writeFileSync(app, "");
    const result = spawnSync(
      process.execPath,
      [checker, app, "--require-staged"],
      {
        encoding: "utf8",
        env: { ...process.env, ...fakeBicep(directory, sarif([]), 0) }
      }
    );
    assert.equal(result.status, 2);
    assert.match(result.stderr, /requires a staged run record/u);
  });

  it("compiles and counts the first attempt of a staged run", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);

    const result = runChecker(directory, fakeBicep(directory, failure, 1));

    assert.equal(result.status, 1);
    assert.match(result.stderr, /BCP057/u);
    assert.equal((readRepair(directory) as { attempts: number }).attempts, 1);
  });

  it("clears the fingerprint when the compile passes", () => {
    const directory = temporaryDirectory();
    stagedRun(directory, { attempts: 1, fingerprint: "stale" });

    const result = runChecker(directory, fakeBicep(directory, sarif([]), 0));

    assert.equal(result.status, 0);
    assert.deepEqual(readRepair(directory), {
      attempts: 2,
      fingerprint: null
    });
  });

  it("warns on the boundary attempt that the budget is now spent", () => {
    const directory = temporaryDirectory();
    stagedRun(directory, {
      attempts: REPAIR_COMPILE_LIMIT - 1,
      fingerprint: null
    });

    const result = runChecker(directory, fakeBicep(directory, failure, 1));

    assert.equal(result.status, 1);
    assert.match(result.stderr, /BCP057/u);
    assert.match(result.stderr, /repair budget is now spent/u);

    const refused = runChecker(directory, fakeBicep(directory, failure, 1));
    assert.equal(refused.status, 2);
    assert.match(
      refused.stderr,
      new RegExp(`limit of ${REPAIR_COMPILE_LIMIT} has been reached`, "u")
    );
  });

  it("refuses a compile past the budget without running Bicep at all", () => {
    const directory = temporaryDirectory();
    stagedRun(directory, {
      attempts: REPAIR_COMPILE_LIMIT,
      fingerprint: "abc"
    });
    // A compiler that would pass, so exit 2 can only come from the
    // refusal rather than from the compile.
    const env = fakeBicep(directory, sarif([]), 0);
    const before = fs.readFileSync(path.join(directory, "build"), "utf8");
    fs.writeFileSync(
      path.join(directory, "build"),
      `require('node:fs').writeFileSync(${JSON.stringify(path.join(directory, "spawned"))}, 'yes');\n${before}`
    );

    const result = runChecker(directory, env);

    assert.equal(result.status, 2);
    assert.match(
      result.stderr,
      new RegExp(`reserved ${REPAIR_COMPILE_LIMIT} validation attempts`, "u")
    );
    assert.match(
      result.stderr,
      new RegExp(`limit of ${REPAIR_COMPILE_LIMIT} has been reached`, "u")
    );
    assert.match(result.stderr, /No new validation was run/u);
    assert.match(result.stderr, /Abort the staged run/u);
    assert.match(result.stderr, /do not write the origin record/u);
    assert.match(result.stderr, /do not publish the run/u);
    assert.match(result.stderr, /Report this exact refusal/u);
    assert.match(result.stderr, /no application definition was written/u);
    assert.doesNotMatch(
      result.stderr,
      /still does not build|compiler rejected|last compiler output/u
    );
    assert.equal(fs.existsSync(path.join(directory, "spawned")), false);
    assert.deepEqual(readRepair(directory), {
      attempts: REPAIR_COMPILE_LIMIT,
      fingerprint: "abc"
    });
  });

  it("reports a repeated failure as the same one", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);

    const first = runChecker(directory, fakeBicep(directory, failure, 1));
    assert.doesNotMatch(first.stderr, /same compiler failure/u);

    // Same diagnostic, reported at a line that moved.
    const second = runChecker(
      directory,
      fakeBicep(directory, shiftedFailure, 1)
    );

    assert.equal(second.status, 1);
    assert.match(second.stderr, /same compiler failure/u);
    assert.match(second.stderr, /materially different fix/u);
  });

  it("recognizes a model failure again after an unavailable check", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);

    const first = runChecker(directory, fakeBicep(directory, failure, 1));
    const unavailable = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 7)
    );
    const repeated = runChecker(
      directory,
      fakeBicep(directory, shiftedFailure, 1)
    );

    assert.equal(first.status, 1);
    assert.equal(unavailable.status, 2);
    assert.doesNotMatch(unavailable.stderr, /same compiler failure/u);
    assert.doesNotMatch(unavailable.stderr, /materially different fix/u);
    assert.doesNotMatch(unavailable.stderr, /repair budget is now spent/u);
    assert.equal(repeated.status, 1);
    assert.match(repeated.stderr, /same compiler failure/u);
    assert.match(repeated.stderr, /materially different fix/u);
    assert.deepEqual(readRepair(directory), {
      attempts: 3,
      fingerprint: fingerprintCompilerOutput(first.stderr)
    });
  });

  it("preserves repeated-failure detection when a column disappears", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    const first = runChecker(
      directory,
      fakeBicep(
        directory,
        sarif([
          diagnostic("BCP236", "Invalid syntax.", 7, {
            charOffset: 17
          })
        ]),
        1
      )
    );
    const second = runChecker(
      directory,
      fakeBicep(
        directory,
        sarif([diagnostic("BCP236", "Invalid syntax.", 7)]),
        1
      )
    );

    assert.equal(first.status, 1);
    assert.equal(second.status, 1);
    assert.ok(second.stderr.includes(REPEATED_FAILURE_MESSAGE));
    assert.deepEqual(readRepair(directory), {
      attempts: 2,
      fingerprint: fingerprintCompilerOutput(first.stderr)
    });
  });

  it("does not report a changed failure as repeated", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);

    runChecker(directory, fakeBicep(directory, failure, 1));
    const second = runChecker(directory, fakeBicep(directory, otherFailure, 1));

    assert.equal(second.status, 1);
    assert.doesNotMatch(second.stderr, /same compiler failure/u);
    assert.equal((readRepair(directory) as { attempts: number }).attempts, 2);
  });

  it("counts repeated unavailable checks without treating them as model failures", () => {
    const directory = temporaryDirectory();
    stagedRun(directory, { attempts: 1, fingerprint: "previous model error" });

    const first = runChecker(directory, fakeBicep(directory, sarif([]), 7));
    const second = runChecker(directory, fakeBicep(directory, sarif([]), 7));

    assert.equal(first.status, 2);
    assert.equal(second.status, 2);
    assert.deepEqual(readRepair(directory), {
      attempts: 3,
      fingerprint: "previous model error"
    });
    for (const result of [first, second]) {
      assert.match(result.stderr, /Bicep exited with status 7/u);
      assert.doesNotMatch(result.stderr, /same compiler failure/u);
      assert.doesNotMatch(result.stderr, /materially different fix/u);
      assert.doesNotMatch(result.stderr, /repair budget is now spent/u);
    }
  });

  it("records malformed SARIF without model-failure guidance", () => {
    const directory = temporaryDirectory();
    stagedRun(directory, { attempts: 1, fingerprint: "previous model error" });
    const malformed = sarif([{ level: "note" }]);

    const result = runChecker(directory, fakeBicep(directory, malformed, 0));

    assert.equal(result.status, 2);
    assert.deepEqual(readRepair(directory), {
      attempts: 2,
      fingerprint: "previous model error"
    });
    assert.equal(result.stderr, `${malformed}\n`);
    assert.doesNotMatch(result.stderr, /same compiler failure/u);
    assert.doesNotMatch(result.stderr, /materially different fix/u);
    assert.doesNotMatch(result.stderr, /repair budget is now spent/u);
  });

  it("refuses a seventh check after unavailable attempts without inventing a model failure", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    const env = fakeBicep(directory, sarif([]), 7);
    const driver = path.join(directory, "build");
    const spawned = path.join(directory, "spawn-count");
    fs.writeFileSync(
      driver,
      [
        'const fs = require("node:fs");',
        `const spawned = ${JSON.stringify(spawned)};`,
        'const count = fs.existsSync(spawned) ? Number(fs.readFileSync(spawned, "utf8")) : 0;',
        "fs.writeFileSync(spawned, String(count + 1));",
        fs.readFileSync(driver, "utf8")
      ].join("\n")
    );

    const unavailable = Array.from({ length: REPAIR_COMPILE_LIMIT }, () =>
      runChecker(directory, env)
    );
    const refused = runChecker(directory, env);

    assert.deepEqual(
      unavailable.map((result) => result.status),
      Array(REPAIR_COMPILE_LIMIT).fill(2)
    );
    for (const result of unavailable) {
      assert.match(result.stderr, /Bicep exited with status 7/u);
      assert.doesNotMatch(result.stderr, /same compiler failure/u);
      assert.doesNotMatch(result.stderr, /materially different fix/u);
      assert.doesNotMatch(result.stderr, /repair budget is now spent/u);
    }
    assert.equal(refused.status, 2);
    assert.match(
      refused.stderr,
      new RegExp(`reserved ${REPAIR_COMPILE_LIMIT} validation attempts`, "u")
    );
    assert.match(refused.stderr, /No new validation was run/u);
    assert.match(refused.stderr, /Report this exact refusal/u);
    assert.doesNotMatch(
      refused.stderr,
      /still does not build|compiler rejected|last compiler output|same compiler failure|materially different fix/u
    );
    assert.equal(
      fs.readFileSync(spawned, "utf8"),
      String(REPAIR_COMPILE_LIMIT)
    );
    assert.deepEqual(readRepair(directory), {
      attempts: REPAIR_COMPILE_LIMIT,
      fingerprint: null
    });
  });

  it("uses the last attempt for an unavailable check without model-failure guidance", () => {
    const directory = temporaryDirectory();
    stagedRun(directory, {
      attempts: REPAIR_COMPILE_LIMIT - 1,
      fingerprint: "previous model error"
    });

    const result = runChecker(directory, fakeBicep(directory, sarif([]), 7));

    assert.equal(result.status, 2);
    assert.deepEqual(readRepair(directory), {
      attempts: REPAIR_COMPILE_LIMIT,
      fingerprint: "previous model error"
    });
    assert.doesNotMatch(result.stderr, /same compiler failure/u);
    assert.doesNotMatch(result.stderr, /materially different fix/u);
    assert.doesNotMatch(result.stderr, /repair budget is now spent/u);
  });

  it("recognizes a repeated source-reference validation failure", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    const compiledOutput = template({
      web: {
        type: "Radius.Compute/containers@2025-08-01-preview",
        properties: { properties: {} }
      }
    });

    const first = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );
    const second = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.doesNotMatch(first.stderr, /same compiler failure/u);
    assert.match(second.stderr, /same compiler failure/u);
  });

  it("does not conflate changed source-reference validation failures", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    const missing = template({
      web: {
        type: "Radius.Compute/containers@2025-08-01-preview",
        properties: { properties: {} }
      }
    });
    const unsafe = template({
      web: radiusResource("Radius.Compute/containers@2025-08-01-preview", {
        codeReference: "../src/app.ts"
      })
    });

    runChecker(directory, fakeBicep(directory, sarif([]), 0, missing));
    const second = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, unsafe)
    );

    assert.doesNotMatch(second.stderr, /same compiler failure/u);
  });

  it("stops a stuck run once the budget is spent", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);

    const statuses = Array.from(
      { length: REPAIR_COMPILE_LIMIT },
      () => runChecker(directory, fakeBicep(directory, failure, 1)).status
    );
    assert.deepEqual(statuses, Array(REPAIR_COMPILE_LIMIT).fill(1));

    const refused = runChecker(directory, fakeBicep(directory, failure, 1));
    assert.equal(refused.status, 2);
    assert.match(
      refused.stderr,
      new RegExp(`limit of ${REPAIR_COMPILE_LIMIT} has been reached`, "u")
    );
    assert.equal(
      (readRepair(directory) as { attempts: number }).attempts,
      REPAIR_COMPILE_LIMIT
    );
  });

  it("counts nothing and enforces no budget without a run record", () => {
    const directory = temporaryDirectory();

    const result = runChecker(directory, fakeBicep(directory, failure, 1));

    assert.equal(result.status, 1);
    assert.match(result.stderr, /BCP057/u);
    assert.doesNotMatch(result.stderr, /repair budget/u);
    assert.equal(
      fs.existsSync(path.join(directory, STAGING_RUN_RECORD)),
      false
    );
  });

  it.each([
    ["malformed JSON", "{ not json"],
    ["a JSON array", "[]"],
    ["a JSON scalar", '"run"']
  ])("refuses to compile a staged run whose record is %s", (_name, text) => {
    const directory = temporaryDirectory();
    writeRunRecord(directory, text);

    const result = runChecker(directory, fakeBicep(directory, failure, 1));

    // Fail closed: an unreadable counter is indistinguishable from a spent
    // one, so compiling would hand the run an unlimited budget.
    assert.equal(result.status, 2);
    assert.match(result.stderr, /could not be recorded/u);
    assert.match(result.stderr, /Abort the staged run/u);
    assert.match(result.stderr, /do not retry validation/u);
    assert.match(result.stderr, /do not modify the current model/u);
    assert.match(result.stderr, /do not start another modeling run/u);
    assert.match(result.stderr, /do not write the origin record/u);
    assert.match(result.stderr, /do not publish the run/u);
    assert.match(result.stderr, /Report this exact failure/u);
    assert.match(result.stderr, /Validation did not run/u);
    assert.doesNotMatch(result.stderr, /application model was not compiled/u);
    assert.doesNotMatch(result.stderr, /promote-app-model\.mjs --begin/u);
    assert.doesNotMatch(result.stderr, /BCP057/u);
    // The unusable record is left alone rather than overwritten, because it
    // may still hold the baseline the publish check needs.
    assert.equal(
      fs.readFileSync(path.join(directory, STAGING_RUN_RECORD), "utf8"),
      text
    );
  });

  it("starts the count fresh when only the repair field is unusable", () => {
    const directory = temporaryDirectory();
    stagedRun(directory, { attempts: "many", fingerprint: 7 });

    const result = runChecker(directory, fakeBicep(directory, failure, 1));

    assert.equal(result.status, 1);
    assert.equal((readRepair(directory) as { attempts: number }).attempts, 1);
  });

  it("preserves the rest of the run record", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);

    runChecker(directory, fakeBicep(directory, sarif([]), 0));

    const record = JSON.parse(
      fs.readFileSync(path.join(directory, STAGING_RUN_RECORD), "utf8")
    ) as { runId: string; baseline: Record<string, string | null> };
    assert.equal(record.runId, "test-run");
    assert.deepEqual(record.baseline, { "app.bicep": null });
  });

  // A read-only file is still writable by root and the mode is not enforced on
  // Windows, so this runs only where the permission genuinely holds.
  const unwritable =
    process.platform !== "win32" &&
    typeof process.getuid === "function" &&
    process.getuid() !== 0;

  it.runIf(unwritable)(
    "refuses to compile when the attempt cannot be recorded",
    () => {
      const directory = temporaryDirectory();
      stagedRun(directory);
      // The directory is what must be unwritable: the attempt is staged through
      // a temporary file next to the record, so a read-only record alone would
      // still be replaceable by the rename. Everything the run needs is written
      // before the lock goes on.
      const env = fakeBicep(directory, sarif([]), 0);
      fs.writeFileSync(path.join(directory, "app.bicep"), "");
      fs.chmodSync(directory, 0o555);

      try {
        const result = rerunChecker(directory, env);

        // A compile that cannot be counted is refused rather than run: letting
        // it through leaves the budget stuck and the loop unbounded.
        assert.equal(result.status, 2);
        assert.match(result.stderr, /could not be recorded/u);
      } finally {
        fs.chmodSync(directory, 0o755);
      }
    }
  );

  it("returns unavailable when an unexpected checker exception escapes main", () => {
    const directory = temporaryDirectory();
    stagedRun(directory, { attempts: 1, fingerprint: "previous model error" });
    const prefix =
      '{"resources":{"nested":{"type":"Microsoft.Resources/deployments","properties":{"template":';
    const compiledOutput =
      prefix.repeat(8_500) + '{"resources":{}}' + "}}}}".repeat(8_500);
    const env = fakeBicep(directory, sarif([]), 0);
    const compiled = path.join(directory, "compiled.json");
    fs.writeFileSync(compiled, compiledOutput);
    fs.writeFileSync(
      path.join(directory, "build"),
      [
        'const fs = require("node:fs");',
        `fs.writeFileSync(1, fs.readFileSync(${JSON.stringify(compiled)}));`,
        `fs.writeFileSync(2, ${JSON.stringify(sarif([]))});`,
        ""
      ].join("\n")
    );

    const result = runChecker(directory, env);

    assert.equal(result.status, 2);
    assert.match(
      result.stderr,
      /RangeError: Maximum call stack size exceeded/u
    );
    assert.doesNotMatch(result.stderr, /same compiler failure/u);
    assert.doesNotMatch(result.stderr, /materially different fix/u);
    assert.doesNotMatch(result.stderr, /repair budget is now spent/u);
    assert.deepEqual(readRepair(directory), {
      attempts: 2,
      fingerprint: "previous model error"
    });
  });

  it.runIf(unwritable)(
    "keeps refusing rather than allowing an uncounted loop",
    () => {
      const directory = temporaryDirectory();
      stagedRun(directory);
      const env = fakeBicep(directory, failure, 1);
      fs.writeFileSync(path.join(directory, "app.bicep"), "");
      fs.chmodSync(directory, 0o555);

      try {
        // Before this was fail-closed, a record that could not be updated left
        // the count frozen, so every later compile was allowed forever. Run
        // more times than the budget allows, so a frozen counter would show up
        // as a compile that should have been refused.
        const attempts = REPAIR_COMPILE_LIMIT + 2;
        const statuses = Array.from(
          { length: attempts },
          () => rerunChecker(directory, env).status
        );

        assert.deepEqual(statuses, Array(attempts).fill(2));
      } finally {
        fs.chmodSync(directory, 0o755);
      }
    }
  );

  it.runIf(unwritable)(
    "keeps a successful exit when its fingerprint cannot be recorded",
    () => {
      const directory = temporaryDirectory();
      stagedRun(directory);
      const env = fakeBicep(directory, sarif([]), 0);
      const driver = path.join(directory, "build");
      fs.writeFileSync(
        driver,
        `require("node:fs").chmodSync(process.cwd(), 0o555);\n${fs.readFileSync(driver, "utf8")}`
      );

      try {
        const result = runChecker(directory, env);

        assert.equal(result.status, 0);
        assert.match(
          result.stderr,
          /Could not record what this compile reported/u
        );
        assert.equal(
          (readRepair(directory) as { attempts: number }).attempts,
          1
        );
      } finally {
        fs.chmodSync(directory, 0o755);
      }
    }
  );

  it("counts a run that never leaves a staging directory separately", () => {
    const first = temporaryDirectory();
    stagedRun(first, { attempts: REPAIR_COMPILE_LIMIT, fingerprint: "abc" });
    assert.equal(runChecker(first, fakeBicep(first, failure, 1)).status, 2);

    // A different run, with its own record: the previous run's spent budget
    // must not refuse it.
    const second = temporaryDirectory();
    stagedRun(second);
    const result = runChecker(second, fakeBicep(second, sarif([]), 0));

    assert.equal(result.status, 0);
    assert.doesNotMatch(result.stderr, /repair budget/u);
  });
});

// The checker re-implements core's repair rules. These cases assert both reach
// the same verdict, which is the contract that keeps them from drifting.
describe("agreement with the core repair rules", () => {
  // The authoring budget and the deploy-failure repair budget answer the same
  // question — how many times we retry a repair on app.bicep — so they are
  // pinned to each other here rather than each carrying its own literal.
  // DEPLOY_HANDOFF_MAX_ATTEMPTS is deliberately not this number: it counts
  // deliveries of the handoff message, not repairs.
  it("uses the same budget as the deploy-failure repair loop", async () => {
    const { DEPLOY_REPAIR_ATTEMPT_CAP } = await import("@radius-project/core");

    assert.equal(REPAIR_ATTEMPT_BUDGET, DEPLOY_REPAIR_ATTEMPT_CAP);
  });

  const attemptCases = [
    0,
    1,
    2,
    3,
    4,
    REPAIR_COMPILE_LIMIT - 1,
    REPAIR_COMPILE_LIMIT,
    REPAIR_COMPILE_LIMIT + 1
  ];

  it.each(attemptCases)(
    "agrees on whether a compile is allowed after %i attempts",
    (attempts) => {
      const directory = temporaryDirectory();
      stagedRun(directory, { attempts, fingerprint: null });
      const core = evaluateRepairAttempt(
        parseRepairState({ attempts, fingerprint: null })
      );

      // A compiler that passes, so the only way the checker can fail is by
      // refusing before it runs.
      const result = runChecker(directory, fakeBicep(directory, sarif([]), 0));

      assert.equal(result.status === 0, core.allowed);
      if (!core.allowed) {
        assert.equal(result.stderr.trim(), core.reason);
      }
    }
  );

  // Each case is driven through the checker, so the script's own copy of the
  // fingerprinting is what produces the recorded value and core only supplies
  // the verdict to compare against. Calling core for both sides would leave the
  // duplicated logic in validate-bicep.mjs untested by the very test that
  // exists to pin it.
  it.each([
    {
      name: "an identical failure",
      first: bcp(57, "missing", 12),
      second: bcp(57, "missing", 12),
      repeated: true
    },
    {
      name: "the same failure at a shifted line",
      first: bcp(57, "missing", 12),
      second: bcp(57, "missing", 48),
      repeated: true
    },
    {
      name: "the same failure at a shifted column",
      first: sarif([diagnostic("BCP057", "missing", 12, { charOffset: 17 })]),
      second: sarif([diagnostic("BCP057", "missing", 12, { charOffset: 41 })]),
      repeated: true
    },
    {
      name: "the same failures in a different order",
      first: sarif([
        diagnostic("BCP057", "first problem", 1),
        diagnostic("BCP062", "second problem", 2)
      ]),
      second: sarif([
        diagnostic("BCP062", "second problem", 9),
        diagnostic("BCP057", "first problem", 3)
      ]),
      repeated: true
    },
    {
      name: "a different failure",
      first: bcp(57, "missing", 12),
      second: bcp(62, "invalid", 12),
      repeated: false
    }
  ])("agrees on whether $name is a repeat", ({ first, second, repeated }) => {
    const directory = temporaryDirectory();
    stagedRun(directory);

    runChecker(directory, fakeBicep(directory, first, 1));
    const afterFirst = parseRepairState(readRepair(directory));
    const result = runChecker(directory, fakeBicep(directory, second, 1));
    const afterSecond = parseRepairState(readRepair(directory));

    // The script recorded both fingerprints; core decides whether they mean
    // the same failure. Agreement is that verdict matching what the script
    // told the agent.
    assert.equal(result.stderr.includes(REPEATED_FAILURE_MESSAGE), repeated);
    assert.equal(
      isRepeatedFailure(afterFirst, afterSecond.fingerprint),
      repeated
    );
  });

  // The script's fingerprint of a given compiler output must be the value core
  // would compute from the same text, or the two could agree on every pair
  // above while disagreeing about what a fingerprint is.
  it("records the fingerprint core would compute", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);

    const result = runChecker(
      directory,
      fakeBicep(directory, bcp(57, "missing", 12), 1)
    );
    const recorded = parseRepairState(readRepair(directory));

    assert.equal(
      recorded.fingerprint,
      fingerprintCompilerOutput(result.stderr)
    );
  });

  it("wires the checker's own copy of the rules to core's", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);

    // The compiler is installed once and only its output varies, because
    // reinstalling a currently executing binary raises ETXTBSY.
    const env = fakeBicep(directory, failure, 1);
    runChecker(directory, env);
    const recorded = parseRepairState(readRepair(directory));

    // The same diagnostic at a line that moved: the checker must recognize it
    // through its own fingerprint, exactly as core would.
    const second = runChecker(
      directory,
      fakeBicep(directory, shiftedFailure, 1)
    );
    const after = parseRepairState(readRepair(directory));

    assert.equal(isRepeatedFailure(recorded, after.fingerprint), true);
    assert.match(
      second.stderr,
      new RegExp(escapeRegExp(REPEATED_FAILURE_MESSAGE), "u")
    );
  });

  it("does not call a changed failure a repeat end to end", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);

    const env = fakeBicep(directory, failure, 1);
    runChecker(directory, env);
    const recorded = parseRepairState(readRepair(directory));

    const second = runChecker(directory, fakeBicep(directory, otherFailure, 1));
    const after = parseRepairState(readRepair(directory));

    assert.equal(isRepeatedFailure(recorded, after.fingerprint), false);
    assert.doesNotMatch(second.stderr, /same compiler failure/u);
  });
});

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
// The staged contract show-radius-type.mjs writes for the checker. The name is
// this suite's copy of the literal both scripts declare, and the resolver suite
// proves the writer stages it under exactly this name.
const RESOLVED_TYPES = "resolved-types.json";
const rabbitMqType = "Radius.Messaging/rabbitMQ@2025-08-01-preview";
const mySqlType = "Radius.Data/mySqlDatabases@2025-08-01-preview";
const securePassword = { type: "securestring" };

function stagedResolvedTypes(directory: string, contract: unknown): void {
  fs.writeFileSync(
    path.join(directory, RESOLVED_TYPES),
    typeof contract === "string" ? contract : JSON.stringify(contract, null, 2)
  );
}

function resolvedTypes(types: object): object {
  return { contractVersion: 1, types };
}

// The failing shape the check exists to catch: the raw credential assigned to a
// property that holds a Radius.Security/secrets resource ID.
function rabbitMqWithRawPassword(): string {
  return template(
    {
      rabbitmq: radiusResource(rabbitMqType, {
        queue: "orders",
        password: "[parameters('rabbitmqPassword')]"
      })
    },
    { rabbitmqPassword: securePassword }
  );
}

describe("provisioned username copies", () => {
  function rabbitMq(username: unknown) {
    return radiusResource(rabbitMqType, { queue: "orders", username });
  }

  function mySql(username: unknown) {
    return radiusResource(mySqlType, { database: "orders", username });
  }

  function check(compiledOutput: string) {
    const directory = temporaryDirectory();
    return runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );
  }

  function usernameCopies(stderr: string): string[] {
    return stderr.split("\n").filter((line) => line.includes("username-copy"));
  }

  it("rejects a consumer that repeats the broker's literal username", () => {
    const result = check(
      template({
        rabbitmq: rabbitMq("myadmin"),
        web: containerEnv({ ORDER_QUEUE_USERNAME: { value: "myadmin" } })
      })
    );

    assert.equal(result.status, 1);
    assert.equal(usernameCopies(result.stderr).length, 1);
    assert.match(
      result.stderr,
      /error username-copy: web\.properties\.containers\.web\.env\.ORDER_QUEUE_USERNAME: this value repeats the username set at rabbitmq\.properties\.username, so nothing keeps the two equal\./u
    );
    assert.match(result.stderr, /<resource>\.properties\.username/u);
    assert.match(
      result.stderr,
      /references\/wiring\.md of the radius-app-complete skill/u
    );
    assert.doesNotMatch(result.stderr, /\u2014/u);
  });

  it.each([
    "RabbitMQ__UserName",
    "SPRING_RABBITMQ_USERNAME",
    "PGUSER",
    "MYSQL_USER",
    "DB_LOGIN"
  ])("checks the username-shaped variable %s", (name) => {
    const result = check(
      template({
        rabbitmq: rabbitMq("myadmin"),
        web: containerEnv({ [name]: { value: "myadmin" } })
      })
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(`env\\.${name}: this value`, "u"));
  });

  it("rejects a consumer that repeats the value of the var the resource uses", () => {
    const result = check(
      template(
        {
          rabbitmq: rabbitMq("[variables('rabbitmqUsername')]"),
          web: containerEnv({ ORDER_QUEUE_USERNAME: { value: "myadmin" } })
        },
        {},
        { rabbitmqUsername: "myadmin" }
      )
    );

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /env\.ORDER_QUEUE_USERNAME: this value repeats the username set at rabbitmq\.properties\.username/u
    );
  });

  it("rejects a consumer that uses a different var with the same value", () => {
    const result = check(
      template(
        {
          rabbitmq: rabbitMq("myadmin"),
          web: containerEnv({
            ORDER_QUEUE_USERNAME: { value: "[variables('queueUser')]" }
          })
        },
        {},
        { queueUser: "myadmin" }
      )
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /env\.ORDER_QUEUE_USERNAME: this value/u);
  });

  it("names every resource whose username the consumer repeats", () => {
    const result = check(
      template({
        mysql: mySql("myadmin"),
        rabbitmq: rabbitMq("myadmin"),
        web: containerEnv({ MYSQL_USER: { value: "myadmin" } })
      })
    );

    assert.equal(result.status, 1);
    assert.equal(usernameCopies(result.stderr).length, 1);
    assert.match(
      result.stderr,
      /set at mysql\.properties\.username, rabbitmq\.properties\.username,/u
    );
  });

  it("reports each offending variable in each container", () => {
    const result = check(
      template({
        rabbitmq: rabbitMq("myadmin"),
        web: radiusResource(containersType, {
          containers: {
            api: { env: { ORDER_QUEUE_USERNAME: { value: "myadmin" } } },
            worker: { env: { RabbitMQ__UserName: { value: "myadmin" } } }
          }
        })
      })
    );

    assert.equal(result.status, 1);
    assert.equal(usernameCopies(result.stderr).length, 2);
    assert.match(result.stderr, /containers\.api\.env\.ORDER_QUEUE_USERNAME/u);
    assert.match(result.stderr, /containers\.worker\.env\.RabbitMQ__UserName/u);
  });

  it.each([
    {
      name: "a binding to the broker's readable username",
      resources: {
        rabbitmq: rabbitMq("myadmin"),
        web: containerEnv({
          ORDER_QUEUE_USERNAME: {
            value: "[reference('rabbitmq').properties.username]"
          }
        })
      },
      variables: undefined
    },
    {
      name: "one shared var on both sides",
      resources: {
        mysql: mySql("[variables('mysqlUsername')]"),
        web: containerEnv({
          MYSQL_USER: { value: "[variables('mysqlUsername')]" }
        })
      },
      variables: { mysqlUsername: "myadmin" }
    },
    {
      name: "the right var when another resource has the same username",
      resources: {
        mysql: mySql("[variables('mysqlUsername')]"),
        rabbitmq: rabbitMq("[variables('rabbitmqUsername')]"),
        web: containerEnv({
          MYSQL_USER: { value: "[variables('mysqlUsername')]" },
          ORDER_QUEUE_USERNAME: { value: "[variables('rabbitmqUsername')]" }
        })
      },
      variables: { mysqlUsername: "myadmin", rabbitmqUsername: "myadmin" }
    },
    {
      name: "the resource's var when another resource repeats it as a literal",
      resources: {
        mysql: mySql("myadmin"),
        rabbitmq: rabbitMq("[variables('rabbitmqUsername')]"),
        web: containerEnv({
          ORDER_QUEUE_USERNAME: { value: "[variables('rabbitmqUsername')]" }
        })
      },
      variables: { rabbitmqUsername: "myadmin" }
    },
    {
      name: "a variable whose name is not username-shaped",
      resources: {
        rabbitmq: rabbitMq("myadmin"),
        web: containerEnv({ QUEUE_NAME: { value: "myadmin" } })
      },
      variables: undefined
    },
    {
      name: "a different username",
      resources: {
        rabbitmq: rabbitMq("myadmin"),
        web: containerEnv({ ORDER_QUEUE_USERNAME: { value: "orders" } })
      },
      variables: undefined
    },
    {
      name: "a consumer that reads the generated connection username",
      resources: {
        rabbitmq: rabbitMq("myadmin"),
        web: radiusResource(containersType, {
          connections: { rabbitmq: { source: "[reference('rabbitmq').id]" } },
          containers: { web: { image: "example/web:latest" } }
        })
      },
      variables: undefined
    },
    {
      name: "a consumer that has no provisioned username to repeat",
      resources: {
        rabbitmq: radiusResource(rabbitMqType, { queue: "orders" }),
        web: containerEnv({ ORDER_QUEUE_USERNAME: { value: "radius" } })
      },
      variables: undefined
    },
    {
      name: "a container's own username field",
      resources: {
        web: radiusResource(containersType, {
          username: "myadmin",
          containers: {
            web: { env: { ORDER_QUEUE_USERNAME: { value: "myadmin" } } }
          }
        })
      },
      variables: undefined
    },
    {
      name: "an expression that is neither a var nor a literal",
      resources: {
        rabbitmq: rabbitMq("[variables('rabbitmqUsername')]"),
        web: containerEnv({
          ORDER_QUEUE_USERNAME: {
            value: "[format('{0}', variables('rabbitmqUsername'))]"
          }
        })
      },
      variables: { rabbitmqUsername: "myadmin" }
    },
    {
      name: "a var whose value is itself an expression",
      resources: {
        rabbitmq: rabbitMq("[variables('rabbitmqUsername')]"),
        web: containerEnv({
          ORDER_QUEUE_USERNAME: { value: "[variables('queueUser')]" }
        })
      },
      variables: {
        rabbitmqUsername: "[parameters('user')]",
        queueUser: "[parameters('user')]"
      }
    },
    {
      name: "a var the template does not declare",
      resources: {
        rabbitmq: rabbitMq("myadmin"),
        web: containerEnv({
          ORDER_QUEUE_USERNAME: { value: "[variables('missing')]" }
        })
      },
      variables: undefined
    },
    {
      name: "a non-string var",
      resources: {
        rabbitmq: rabbitMq("myadmin"),
        web: containerEnv({
          ORDER_QUEUE_USERNAME: { value: "[variables('settings')]" }
        })
      },
      variables: { settings: { user: "myadmin" } }
    },
    {
      name: "malformed resources and environment entries",
      resources: {
        rabbitmq: rabbitMq("myadmin"),
        unknown: { properties: { properties: { username: "myadmin" } } },
        nothing: null,
        brokenModule: {
          type: "Microsoft.Resources/deployments",
          properties: { template: "not-an-object" }
        },
        noContainers: radiusResource(containersType, {}),
        badContainers: radiusResource(containersType, {
          containers: {
            nullContainer: null,
            noEnv: { image: "example/web:latest" },
            numericValue: { env: { ORDER_QUEUE_USERNAME: { value: 7 } } },
            secretValue: {
              env: {
                ORDER_QUEUE_USERNAME: {
                  valueFrom: {
                    secretKeyRef: { secretName: "app-config", key: "username" }
                  }
                }
              }
            }
          }
        })
      },
      variables: undefined
    }
  ])("accepts $name", ({ resources, variables }) => {
    const result = check(template(resources, {}, variables));

    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });

  it("ignores parameter-valued usernames, even with a matching default", () => {
    const result = check(
      template(
        {
          mysql: mySql("[parameters('mysqlUsername')]"),
          rabbitmq: rabbitMq("myadmin"),
          web: containerEnv({
            MYSQL_USER: { value: "myadmin" },
            ORDER_QUEUE_USERNAME: { value: "[parameters('queueUser')]" }
          })
        },
        {
          mysqlUsername: { type: "string", defaultValue: "myadmin" },
          queueUser: { type: "string", defaultValue: "myadmin" }
        }
      )
    );

    assert.equal(result.status, 1);
    assert.equal(usernameCopies(result.stderr).length, 1);
    assert.match(
      result.stderr,
      /env\.MYSQL_USER: this value repeats the username set at rabbitmq\.properties\.username,/u
    );
  });

  it("compares escaped literals by the value they deploy", () => {
    const result = check(
      template(
        {
          rabbitmq: rabbitMq("[[admin]"),
          web: containerEnv({
            ORDER_QUEUE_USERNAME: { value: "[[admin]" },
            RabbitMQ__UserName: { value: "[variables('queueUser')]" },
            SPRING_RABBITMQ_USERNAME: { value: "[admin]" }
          })
        },
        {},
        { queueUser: "[[admin]" }
      )
    );

    assert.equal(result.status, 1);
    assert.equal(usernameCopies(result.stderr).length, 2);
    assert.match(result.stderr, /env\.ORDER_QUEUE_USERNAME: this value/u);
    assert.match(result.stderr, /env\.RabbitMQ__UserName: this value/u);
  });

  it("checks a local module against its own resources and vars", () => {
    const result = check(
      template(
        {
          mysql: mySql("myadmin"),
          service: localModuleResources(
            {
              rabbitmq: rabbitMq("[variables('rabbitmqUsername')]"),
              web: containerEnv({
                MYSQL_USER: { value: "myadmin" },
                ORDER_QUEUE_USERNAME: { value: "[variables('queueUser')]" },
                RabbitMQ__UserName: { value: "[variables('rabbitmqUsername')]" }
              })
            },
            {},
            {},
            { queueUser: "orders", rabbitmqUsername: "orders" }
          )
        },
        {},
        { queueUser: "myadmin" }
      )
    );

    assert.equal(result.status, 1);
    assert.deepEqual(
      usernameCopies(result.stderr).map((line) =>
        line.replace(/^.*error username-copy: /u, "").replace(/: this.*$/u, "")
      ),
      ["service.web.properties.containers.web.env.ORDER_QUEUE_USERNAME"]
    );
    assert.match(
      result.stderr,
      /set at service\.rabbitmq\.properties\.username,/u
    );
  });

  function usernameCopyPaths(stderr: string): string[] {
    return usernameCopies(stderr).map((line) =>
      line.replace(/^.*error username-copy: /u, "").replace(/: this.*$/u, "")
    );
  }

  it("reports a copy of a var's value but not the var in captured Bicep output", () => {
    const result = check(bicepFixture("username-copy"));

    assert.equal(result.status, 1);
    assert.deepEqual(
      result.stderr.trim().split("\n"),
      usernameCopies(result.stderr)
    );
    assert.deepEqual(usernameCopyPaths(result.stderr), [
      "web.properties.containers.web.env.ORDER_QUEUE_USERNAME"
    ]);
    assert.match(result.stderr, /set at rabbitmq\.properties\.username,/u);
  });

  // Real models generated for aks-store-demo before and after the shared
  // username guidance. They pass every other check today, but these cases
  // assert only username-copy findings, not the exit status, so a later
  // unrelated check does not break them.
  it("reports both copied consumer usernames in the captured aks-store-demo model", () => {
    const result = check(bicepFixture("aks-store-demo-before"));

    assert.deepEqual(usernameCopyPaths(result.stderr), [
      "makelineServiceContainer.properties.containers.service.env.ORDER_QUEUE_USERNAME",
      "orderServiceContainer.properties.containers.service.env.ORDER_QUEUE_USERNAME"
    ]);
    for (const line of usernameCopies(result.stderr)) {
      assert.match(line, /set at rabbitmqBroker\.properties\.username,/u);
    }
  });

  it("accepts consumers bound to the broker in the captured aks-store-demo model", () => {
    const result = check(bicepFixture("aks-store-demo-after"));

    assert.deepEqual(usernameCopies(result.stderr), []);
  });
});

describe("route overlaps", () => {
  const routesType = "Radius.Compute/routes@2025-08-01-preview";

  function route(rules: unknown[], properties: object = {}) {
    return radiusResource(routesType, { kind: "HTTP", rules, ...properties });
  }

  function rule(match: object = { httpPath: "/" }) {
    return {
      matches: [match],
      destinationContainer: {
        resourceId: "[reference('web').id]",
        containerName: "web",
        containerPort: 3000
      }
    };
  }

  function check(compiledOutput: string, args: string[] = []) {
    const directory = temporaryDirectory();
    const env = fakeBicep(directory, sarif([]), 0, compiledOutput);
    const app = path.join(directory, "app.bicep");
    fs.writeFileSync(app, "");
    return spawnSync(process.execPath, [checker, app, ...args], {
      encoding: "utf8",
      env: { ...process.env, ...env }
    });
  }

  // The compiled form of `hostnames: [for d in domains: '<prefix>.${d}']`.
  function hostLoop(prefix: string) {
    return {
      copy: [
        {
          name: "hostnames",
          count: "[length(parameters('domains'))]",
          input: `[format('${prefix}.{0}', parameters('domains')[copyIndex('hostnames')])]`
        }
      ]
    };
  }

  // The compiled form of a resource in a loop over `(cond ? [0] : [])`, which
  // deploys at most one instance.
  function optional(resource: object, symbol: string, deployed: boolean) {
    const instances =
      deployed ?
        "createArray(0), createArray()"
      : "createArray(), createArray(0)";
    return {
      ...resource,
      copy: {
        name: symbol,
        count: `[length(if(parameters('showAdmin'), ${instances}))]`
      }
    };
  }

  // A module route whose path is `'/${pathSegment}'`, as Bicep compiles it.
  function siteRoute() {
    return route([
      rule({ httpPath: "[format('/{0}', parameters('pathSegment'))]" })
    ]);
  }

  // What each finding claims: the routes, the requests, and the host name.
  function overlaps(stderr: string): string[] {
    return stderr
      .split("\n")
      .filter((line) => line.includes("error route-overlap"))
      .map((line) =>
        line
          .replace(/^.*error route-overlap: /u, "")
          .replace(/\. All routes .*$/u, "")
      );
  }

  type CapturedRoute = {
    hostnames?: string[];
    rules: { matches: { httpPath?: string }[] }[];
  };

  type CapturedModel = {
    resources: Record<string, { properties: { properties: CapturedRoute } }>;
  };

  // The storefront and the admin site of a real generated model both claim
  // the root with no host name. The model also fails a later MongoDB check, so
  // these cases assert only route findings.
  it("names both routes that claim the root in the captured aks-store-demo model", () => {
    const result = check(bicepFixture("aks-store-demo-after"));

    assert.deepEqual(overlaps(result.stderr), [
      "storeAdminRoute.properties.rules[0] and storeFrontRoute.properties.rules[0] claim path / with no host name"
    ]);
    assert.match(
      result.stderr,
      /All routes share one Gateway, which sends these requests to only one of them, and the deployment does not fail\. Give each route the path or host name that the app's deployment files, such as an Ingress, give its workload\. If they give none, ask the user how clients tell these workloads apart\. If you cannot ask, abort the run and report these routes\. Do not invent a path or a host name, and keep a route for each workload that the deployment exposes\.$/mu
    );
  });

  it.each([
    [
      "its own path",
      (admin: CapturedRoute) => {
        admin.rules[0].matches[0].httpPath = "/admin";
      }
    ],
    [
      "its own host name",
      (admin: CapturedRoute) => {
        admin.hostnames = ["admin.example.com"];
      }
    ]
  ])(
    "accepts the captured aks-store-demo model once the admin site has %s",
    (_name, separate) => {
      const compiled = JSON.parse(
        bicepFixture("aks-store-demo-after")
      ) as CapturedModel;
      separate(compiled.resources.storeAdminRoute.properties.properties);

      const result = check(JSON.stringify(compiled));

      // Exit 2 would mean the check stopped without a verdict.
      assert.notEqual(result.status, 2, result.stderr);
      assert.deepEqual(overlaps(result.stderr), []);
    }
  );

  it.each([
    [
      "the same path with and without a trailing slash",
      route([rule({ httpPath: "/admin" })]),
      route([rule({ httpPath: "/admin/" })]),
      "path /admin with no host name"
    ],
    [
      "no path, which the routes Recipe matches as the root",
      route([rule({})]),
      route([rule()]),
      "path / with no host name"
    ],
    [
      "an empty host name list and none",
      route([rule()], { hostnames: [] }),
      route([rule()]),
      "path / with no host name"
    ],
    [
      "one shared host name in a different case",
      route([rule()], { hostnames: ["Shop.Example.com"] }),
      route([rule()], { hostnames: ["admin.example.com", "shop.example.com"] }),
      "path / on host name shop.example.com"
    ],
    [
      "the same host name list parameter",
      route([rule()], { hostnames: "[parameters('hosts')]" }),
      route([rule()], { hostnames: "[parameters('hosts')]" }),
      "path / on host name [parameters('hosts')]"
    ],
    [
      "the same unresolved path",
      route([rule({ httpPath: "[parameters('basePath')]" })]),
      route([rule({ httpPath: "[parameters('basePath')]" })]),
      "path [parameters('basePath')] with no host name"
    ],
    [
      "the same path and different headers, which the routes Recipe drops",
      route([
        rule({
          httpPath: "/",
          httpHeaders: [{ name: "x-site", value: "admin" }]
        })
      ]),
      route([rule()]),
      "path / with no host name"
    ],
    [
      "a condition that is always true",
      { ...route([rule()]), condition: true },
      route([rule()]),
      "path / with no host name"
    ],
    [
      "no kind, which the routes type defaults to HTTP",
      route([rule()], { kind: undefined }),
      route([rule()]),
      "path / with no host name"
    ],
    [
      "the same host name loop",
      route([rule()], hostLoop("shop")),
      route([rule()], hostLoop("shop")),
      "path / on host name [format('shop.{0}', parameters('domains')[copyIndex('hostnames')])]"
    ]
  ])("fails two routes with %s", (_name, admin, web, claim) => {
    const result = check(template({ adminRoute: admin, webRoute: web }));

    assert.equal(result.status, 1);
    assert.deepEqual(overlaps(result.stderr), [
      `adminRoute.properties.rules[0] and webRoute.properties.rules[0] claim ${claim}`
    ]);
  });

  it("fails two TLS routes without host names, and asks only for host names", () => {
    const result = check(
      template({
        adminRoute: route([rule()], { kind: "TLS" }),
        webRoute: route([rule()], { kind: "TLS" })
      })
    );

    assert.equal(result.status, 1);
    assert.deepEqual(overlaps(result.stderr), [
      "adminRoute.properties.rules[0] and webRoute.properties.rules[0] claim TLS connections with no host name"
    ]);
    assert.match(
      result.stderr,
      /All routes share one Gateway, which sends these connections to only one of them, and the deployment does not fail\. A TLS route matches only on host names, so give each workload its own route with the host name that the app's deployment files, such as an Ingress, give it\. If they give none, ask the user how clients tell these workloads apart\. If you cannot ask, abort the run and report these routes\. Do not invent a host name, and keep a route for each workload that the deployment exposes\.$/mu
    );
  });

  // Contour gives the connections for a host to one TLS rule, so the other
  // rule's workload receives none.
  it("names two TLS rules of one route on the same host name", () => {
    const result = check(
      template({
        tlsRoute: route([rule(), rule()], {
          kind: "TLS",
          hostnames: ["tls.example.com"]
        })
      })
    );

    assert.equal(result.status, 1);
    assert.deepEqual(overlaps(result.stderr), [
      "tlsRoute.properties.rules[0] and tlsRoute.properties.rules[1] claim TLS connections on host name tls.example.com"
    ]);
  });

  it.each([
    ["Stage 2", ["--provider", "azure"]],
    ["Stage 3", ["--provider", "azure", "--stage", "complete"]]
  ])("tells %s to report the routes for Stage 1", (_stage, args) => {
    const result = check(
      template({ adminRoute: route([rule()]), webRoute: route([rule()]) }),
      args
    );

    assert.equal(result.status, 1);
    assert.deepEqual(overlaps(result.stderr), [
      "adminRoute.properties.rules[0] and webRoute.properties.rules[0] claim path / with no host name"
    ]);
    assert.match(
      result.stderr,
      /the deployment does not fail\. Routes belong to Stage 1, so this stage must not change them\. Abort the run as for a check that exits 2, and report these routes for Stage 1 to fix\.$/mu
    );
  });

  it("asks Stage 1 to change the routes when it names its stage", () => {
    const result = check(
      template({ adminRoute: route([rule()]), webRoute: route([rule()]) }),
      ["--stage", "model", "--provider", "azure"]
    );

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /the deployment does not fail\. Give each route the path or host name/u
    );
  });

  it.each([
    [
      "a path and a longer path under it",
      route([rule()]),
      route([rule({ httpPath: "/admin" })])
    ],
    [
      "different host names",
      route([rule()], { hostnames: ["admin.example.com"] }),
      route([rule()], { hostnames: ["shop.example.com"] })
    ],
    [
      "a host name and no host name",
      route([rule()], { hostnames: ["admin.example.com"] }),
      route([rule()])
    ],
    [
      "a wildcard host name and a host name that it covers",
      route([rule()], { hostnames: ["*.example.com"] }),
      route([rule()], { hostnames: ["shop.example.com"] })
    ],
    [
      "an HTTP route and a TLS route, which use separate listeners",
      route([rule()]),
      route([rule()], { kind: "TLS" })
    ],
    [
      "TCP routes, which the managed Gateway does not serve",
      route([rule()], { kind: "TCP" }),
      route([rule()], { kind: "TCP" })
    ],
    [
      "different unresolved paths",
      route([rule({ httpPath: "[parameters('adminPath')]" })]),
      route([rule({ httpPath: "[parameters('shopPath')]" })])
    ],
    [
      "a route that deploys only under a condition",
      { ...route([rule()]), condition: "[parameters('showAdmin')]" },
      route([rule()])
    ],
    [
      "a module without an inline template",
      { type: "Microsoft.Resources/deployments", properties: {} },
      route([rule()])
    ],
    [
      "a later match in a rule, which the routes Recipe drops",
      route([
        { ...rule(), matches: [{ httpPath: "/admin" }, { httpPath: "/" }] }
      ]),
      route([rule()])
    ],
    [
      "different host name loops",
      route([rule()], hostLoop("admin")),
      route([rule()], hostLoop("shop"))
    ],
    [
      "a host name loop, which can be empty, and no host name",
      route([rule()], hostLoop("admin")),
      route([rule()])
    ],
    [
      "TLS routes with different host name loops",
      route([rule()], { kind: "TLS", ...hostLoop("admin") }),
      route([rule()], { kind: "TLS", ...hostLoop("shop") })
    ],
    [
      "TLS routes without rules, which the Gateway gives no connections",
      route([], { kind: "TLS" }),
      route([], { kind: "TLS" })
    ],
    [
      "routes in loops of which only one deploys",
      optional(route([rule()]), "adminRoute", false),
      optional(route([rule()]), "webRoute", true)
    ],
    [
      "a route in a module loop",
      optional(
        localModuleResources({ siteRoute: route([rule()]) }),
        "adminSite",
        false
      ),
      route([rule()])
    ]
  ])("passes %s", (_name, admin, web) => {
    const result = check(template({ adminRoute: admin, webRoute: web }));

    assert.equal(result.status, 0, result.stderr);
  });

  // An existing route has no properties in the compiled template, and the
  // source-reference check reports it, so this asserts only route findings.
  it("skips an existing route and a rule without matches", () => {
    const result = check(
      template({
        adminRoute: route([{ destinationContainer: {} }]),
        sharedRoute: {
          type: routesType,
          existing: true,
          properties: { name: "shared-route" }
        },
        shopRoute: route([rule()]),
        webRoute: route([rule()])
      })
    );

    assert.deepEqual(overlaps(result.stderr), [
      "shopRoute.properties.rules[0] and webRoute.properties.rules[0] claim path / with no host name"
    ]);
  });

  it("names two rules of one route that claim the same path", () => {
    const result = check(
      template({ webRoute: route([rule(), rule({ httpPath: "/" })]) })
    );

    assert.equal(result.status, 1);
    assert.deepEqual(overlaps(result.stderr), [
      "webRoute.properties.rules[0] and webRoute.properties.rules[1] claim path / with no host name"
    ]);
  });

  it("names every route that claims the same requests", () => {
    const result = check(
      template({
        adminRoute: route([rule()]),
        shopRoute: route([rule()]),
        webRoute: route([rule()])
      })
    );

    assert.equal(result.status, 1);
    assert.deepEqual(overlaps(result.stderr), [
      "adminRoute.properties.rules[0], shopRoute.properties.rules[0], and webRoute.properties.rules[0] claim path / with no host name"
    ]);
  });

  it("compares a route in a local module that takes no parameters", () => {
    const result = check(
      template({
        shopRoute: route([rule()]),
        frontend: {
          type: "Microsoft.Resources/deployments",
          properties: { template: { resources: { webRoute: route([rule()]) } } }
        }
      })
    );

    assert.equal(result.status, 1);
    assert.deepEqual(overlaps(result.stderr), [
      "shopRoute.properties.rules[0] and frontend.webRoute.properties.rules[0] claim path / with no host name"
    ]);
  });

  // Array arguments are not resolved, so this passes whatever host names the
  // two calls pass. It guards against comparing the module's own parameter
  // expression across calls.
  it("passes two calls of one route module whose host names are an unresolved array", () => {
    const site = (hostnames: string[]) =>
      localModuleResources(
        {
          siteRoute: route([rule()], {
            hostnames: "[parameters('hostnames')]"
          })
        },
        { hostnames: { type: "array" } },
        { hostnames: { value: hostnames } }
      );

    const result = check(
      template({
        storefront: site(["shop.example.com"]),
        admin: site(["admin.example.com"])
      })
    );

    assert.equal(result.status, 0, result.stderr);
  });

  it.each([
    [
      "a parameter whose default is an expression",
      (serviceName: string) =>
        localModuleResources(
          { siteRoute: siteRoute() },
          {
            serviceName: { type: "string" },
            pathSegment: {
              type: "string",
              defaultValue: "[toLower(parameters('serviceName'))]"
            }
          },
          { serviceName: { value: serviceName } }
        )
    ],
    [
      "a variable of the module that calls it",
      (serviceName: string) =>
        localModuleResources(
          {
            siteRoute: localModuleResources(
              { siteRoute: siteRoute() },
              { pathSegment: { type: "string" } },
              { pathSegment: { value: "[variables('segment')]" } }
            )
          },
          { serviceName: { type: "string" } },
          { serviceName: { value: serviceName } },
          { segment: "[toLower(parameters('serviceName'))]" }
        )
    ]
  ])(
    "passes two calls of one route module whose path comes from %s",
    (_name, site) => {
      const result = check(
        template({ adminSite: site("Admin"), shopSite: site("Shop") })
      );

      assert.equal(result.status, 0, result.stderr);
    }
  );

  it("compares two calls of one route module whose path is a literal argument", () => {
    const site = () =>
      localModuleResources(
        { siteRoute: siteRoute() },
        { pathSegment: { type: "string" } },
        { pathSegment: { value: "admin" } }
      );

    const result = check(template({ adminSite: site(), shopSite: site() }));

    assert.equal(result.status, 1);
    assert.deepEqual(overlaps(result.stderr), [
      "adminSite.siteRoute.properties.rules[0] and shopSite.siteRoute.properties.rules[0] claim path /admin with no host name"
    ]);
  });

  it("compares a local module's route with the host name its caller passes", () => {
    const result = check(
      template(
        {
          shopRoute: route([rule()], { hostnames: ["[parameters('host')]"] }),
          frontend: localModuleResources(
            {
              webRoute: route([rule()], {
                hostnames: ["[parameters('siteHost')]"]
              })
            },
            { siteHost: { type: "string" } },
            { siteHost: { value: "[parameters('host')]" } }
          )
        },
        { host: { type: "string", defaultValue: "shop.example.com" } }
      )
    );

    assert.equal(result.status, 1);
    assert.deepEqual(overlaps(result.stderr), [
      "shopRoute.properties.rules[0] and frontend.webRoute.properties.rules[0] claim path / on host name shop.example.com"
    ]);
  });
});

describe("secure parameter targets", () => {
  it("reports compiler warnings and every compiled-output policy failure from one attempt", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    stagedResolvedTypes(
      directory,
      resolvedTypes({ [rabbitMqType]: { password: false } })
    );
    const compiledOutput = template(
      {
        image: imageResource(
          "git::https://github.com/example/app.git?ref=deadbeef"
        ),
        rabbitmq: {
          type: rabbitMqType,
          properties: {
            properties: {
              password: "[parameters('credential')]",
              username: "myadmin"
            }
          }
        },
        web: containerEnv({
          A: { value: "$(Z)" },
          ORDER_QUEUE_USERNAME: { value: "myadmin" },
          Z: { value: "later" }
        })
      },
      { credential: securePassword }
    );

    const result = runChecker(
      directory,
      fakeBicep(
        directory,
        sarif([
          {
            level: "warning",
            ruleId: "compiler-warning",
            message: { text: "Compiler warning." }
          }
        ]),
        0,
        compiledOutput
      )
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /warning compiler-warning/u);
    assert.match(result.stderr, /container-image-build-source/u);
    assert.match(result.stderr, /source-code-reference/u);
    assert.match(result.stderr, /runtime-variable/u);
    assert.match(result.stderr, /username-copy/u);
    assert.match(result.stderr, /secure-parameter-target/u);
    assert.deepEqual(readRepair(directory), {
      attempts: 1,
      fingerprint: fingerprintCompilerOutput(result.stderr)
    });
  });

  it("flags a secure parameter assigned to a property the schema leaves plain", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    stagedResolvedTypes(
      directory,
      resolvedTypes({ [rabbitMqType]: { password: false, queue: false } })
    );

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, rabbitMqWithRawPassword())
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /secure-parameter-target/u);
    assert.match(result.stderr, /rabbitmq\.properties\.password/u);
    assert.match(result.stderr, /does not mark password sensitive/u);
    assert.match(result.stderr, /<secret>\.id/u);
  });

  it("accepts a secure parameter assigned to a property the schema marks sensitive", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    stagedResolvedTypes(
      directory,
      resolvedTypes({ [mySqlType]: { password: true, database: false } })
    );
    const compiledOutput = template(
      {
        mysql: radiusResource(mySqlType, {
          database: "orders",
          password: "[parameters('mysqlPassword')]"
        })
      },
      { mysqlPassword: securePassword }
    );

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });

  it("separates the two types that name the property the same way", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    stagedResolvedTypes(
      directory,
      resolvedTypes({
        [mySqlType]: { password: true },
        [rabbitMqType]: { password: false }
      })
    );
    const compiledOutput = template(
      {
        mysql: radiusResource(mySqlType, {
          password: "[parameters('credential')]"
        }),
        rabbitmq: radiusResource(rabbitMqType, {
          password: "[parameters('credential')]"
        })
      },
      { credential: securePassword }
    );

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /rabbitmq\.properties\.password/u);
    assert.doesNotMatch(result.stderr, /mysql\.properties\.password/u);
  });

  it("reports a secure parameter the run staged no resolved types for", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, rabbitMqWithRawPassword())
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /staged no resolved type schemas/u);
    assert.match(result.stderr, /show-radius-type\.mjs/u);
  });

  it("passes a staged run with no resolved types and no secure parameter", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    const compiledOutput = template({
      rabbitmq: radiusResource(rabbitMqType, { queue: "orders" })
    });

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });

  it("does not apply to a compile outside a staged modeling run", () => {
    const directory = temporaryDirectory();

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, rabbitMqWithRawPassword())
    );

    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });

  it("fails closed when the staged resolved types are not valid JSON", () => {
    const directory = temporaryDirectory();
    stagedRun(directory, {
      attempts: 1,
      fingerprint: "previous model error"
    });
    stagedResolvedTypes(directory, "{not json");
    // No secure parameter anywhere: the refusal comes from the unreadable
    // contract rather than from anything in the model.
    const compiledOutput = template({
      rabbitmq: radiusResource(rabbitMqType, { queue: "orders" })
    });

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 2);
    assert.match(result.stderr, /error checker-unavailable/u);
    assert.match(result.stderr, /could not be read: it is not valid JSON/u);
    assert.match(result.stderr, new RegExp(escapeRegExp(RESOLVED_TYPES), "u"));
    assert.match(result.stderr, /Abort the staged run/u);
    assert.match(result.stderr, /do not retry validation/u);
    assert.match(result.stderr, /do not modify the current model/u);
    assert.match(result.stderr, /do not start another modeling run/u);
    assert.match(result.stderr, /do not write the origin record/u);
    assert.match(result.stderr, /do not publish the run/u);
    assert.match(result.stderr, /Report this exact failure/u);
    assert.doesNotMatch(result.stderr, /secure-parameter-target/u);
    assert.doesNotMatch(result.stderr, /Rerun show-radius-type\.mjs/u);
    assert.doesNotMatch(result.stderr, /promote-app-model\.mjs --begin/u);
    assert.deepEqual(readRepair(directory), {
      attempts: 2,
      fingerprint: "previous model error"
    });
    assert.doesNotMatch(result.stderr, /same compiler failure/u);
    assert.doesNotMatch(result.stderr, /materially different fix/u);
    assert.doesNotMatch(result.stderr, /repair budget is now spent/u);
  });

  it("reports a compiler warning but returns unavailable when policy evidence is unusable", () => {
    const directory = temporaryDirectory();
    stagedRun(directory, {
      attempts: 1,
      fingerprint: "previous model error"
    });
    stagedResolvedTypes(directory, "{not json");
    const compiledOutput = template({
      rabbitmq: radiusResource(rabbitMqType, { queue: "orders" })
    });

    const result = runChecker(
      directory,
      fakeBicep(
        directory,
        sarif([
          {
            level: "warning",
            ruleId: "compiler-warning",
            message: { text: "Compiler warning." }
          }
        ]),
        0,
        compiledOutput
      )
    );

    assert.equal(result.status, 2);
    assert.match(result.stderr, /warning compiler-warning/u);
    assert.match(result.stderr, /error checker-unavailable/u);
    assert.deepEqual(readRepair(directory), {
      attempts: 2,
      fingerprint: "previous model error"
    });
    assert.doesNotMatch(result.stderr, /same compiler failure/u);
    assert.doesNotMatch(result.stderr, /repair budget is now spent/u);
  });

  it.each(["warning", "error"])(
    "preserves a compiler %s before reading malformed policy evidence",
    (level) => {
      const directory = temporaryDirectory();
      stagedRun(directory);
      stagedResolvedTypes(directory, "{not json");
      const message = `Actionable compiler ${level}.`;

      const result = runChecker(
        directory,
        fakeBicep(
          directory,
          sarif([
            {
              level,
              ruleId: "BCP415",
              message: { text: message }
            }
          ]),
          1
        )
      );

      assert.equal(result.status, 1);
      assert.match(
        result.stderr,
        new RegExp(`${level} BCP415: ${escapeRegExp(message)}`, "u")
      );
      assert.doesNotMatch(result.stderr, /checker-unavailable/u);
      assert.doesNotMatch(result.stderr, /resolved type schemas/u);
    }
  );

  it.each([
    {
      name: "a different contract version",
      contract: { contractVersion: 2, types: {} },
      expected: /is not a version 1 resolved-type contract/u
    },
    {
      name: "no type map",
      contract: { contractVersion: 1 },
      expected: /is not a version 1 resolved-type contract/u
    },
    {
      name: "a JSON array",
      contract: [],
      expected: /is not a version 1 resolved-type contract/u
    },
    {
      name: "a type that is not an object",
      contract: { contractVersion: 1, types: { [rabbitMqType]: "password" } },
      expected: /does not map each property to a boolean/u
    },
    {
      name: "a property sensitivity that is not a boolean",
      contract: {
        contractVersion: 1,
        types: { [rabbitMqType]: { password: "false" } }
      },
      expected: /does not map each property to a boolean/u
    }
  ])(
    "fails closed on staged resolved types with $name",
    ({ contract, expected }) => {
      const directory = temporaryDirectory();
      stagedRun(directory);
      stagedResolvedTypes(directory, contract);

      const result = runChecker(
        directory,
        fakeBicep(directory, sarif([]), 0, rabbitMqWithRawPassword())
      );

      assert.equal(result.status, 2);
      assert.match(result.stderr, expected);
    }
  );

  it("fails closed when the staged resolved types cannot be read at all", () => {
    const directory = temporaryDirectory();
    stagedRun(directory, {
      attempts: REPAIR_COMPILE_LIMIT - 1,
      fingerprint: "previous model error"
    });
    fs.mkdirSync(path.join(directory, RESOLVED_TYPES));
    const compiledOutput = template({
      rabbitmq: radiusResource(rabbitMqType, { queue: "orders" })
    });

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 2);
    assert.match(result.stderr, /could not be read/u);
    assert.deepEqual(readRepair(directory), {
      attempts: REPAIR_COMPILE_LIMIT,
      fingerprint: "previous model error"
    });
    assert.doesNotMatch(result.stderr, /same compiler failure/u);
    assert.doesNotMatch(result.stderr, /materially different fix/u);
    assert.doesNotMatch(result.stderr, /repair budget is now spent/u);
  });

  it("reports a secure parameter on a type this run never resolved", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    stagedResolvedTypes(
      directory,
      resolvedTypes({ [mySqlType]: { password: true } })
    );

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, rabbitMqWithRawPassword())
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /was not resolved in this modeling run/u);
    assert.match(result.stderr, new RegExp(escapeRegExp(rabbitMqType), "u"));
  });

  it("reports a secure parameter on a property the resolved schema omits", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    stagedResolvedTypes(
      directory,
      resolvedTypes({ [rabbitMqType]: { queue: false } })
    );

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, rabbitMqWithRawPassword())
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /does not describe password/u);
  });

  it("ignores a generated custom type the resolver cannot resolve", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    stagedResolvedTypes(directory, resolvedTypes({}));
    const compiledOutput = template(
      {
        broker: radiusResource("Radius.Resources/brokers@2025-08-01-preview", {
          password: "[parameters('brokerPassword')]"
        })
      },
      { brokerPassword: securePassword }
    );

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });

  it("checks secure parameter targets inside a local module", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    stagedResolvedTypes(
      directory,
      resolvedTypes({ [rabbitMqType]: { password: false } })
    );
    const compiledOutput = template(
      {
        messaging: localModuleResources(
          {
            rabbitmq: radiusResource(rabbitMqType, {
              password: "[parameters('modulePassword')]"
            })
          },
          { modulePassword: securePassword },
          { modulePassword: { value: "[parameters('rootPassword')]" } }
        )
      },
      { rootPassword: securePassword }
    );

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /messaging\.rabbitmq\.properties\.password/u);
  });

  it("ignores a module resource without a nested template", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    stagedResolvedTypes(
      directory,
      resolvedTypes({ [rabbitMqType]: { password: false } })
    );
    const compiledOutput = template({
      messaging: {
        type: "Microsoft.Resources/deployments",
        properties: { parameters: {}, template: "not a template" }
      }
    });

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });

  it.each([
    {
      name: "an interpolated secure parameter",
      value: "[format('{0}', parameters('rabbitmqPassword'))]"
    },
    {
      name: "a secret resource ID",
      value: "[reference('rabbitmqCredentials').id]"
    },
    { name: "a literal", value: "rabbitmq-credentials" },
    { name: "a value that is not a string", value: 42 }
  ])("does not report $name", ({ value }) => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    stagedResolvedTypes(
      directory,
      resolvedTypes({ [rabbitMqType]: { password: false } })
    );
    const compiledOutput = template(
      {
        rabbitmq: radiusResource(rabbitMqType, { password: value })
      },
      { rabbitmqPassword: securePassword }
    );

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });

  it.each([
    { name: "is not secure", declaration: { type: "string" } },
    // A `@secure()` object legitimately carries a whole Secret data map, whose
    // enclosing property the schema does not mark sensitive.
    { name: "is a secure object", declaration: { type: "secureObject" } }
  ])("does not report a parameter that $name", ({ declaration }) => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    stagedResolvedTypes(
      directory,
      resolvedTypes({ [rabbitMqType]: { password: false } })
    );
    const compiledOutput = template(
      {
        rabbitmq: radiusResource(rabbitMqType, {
          password: "[parameters('secretId')]"
        })
      },
      { secretId: declaration }
    );

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });

  it("does not report a secure parameter nested inside an object property", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    stagedResolvedTypes(
      directory,
      resolvedTypes({
        "Radius.Security/secrets@2025-08-01-preview": { data: false }
      })
    );
    const compiledOutput = template(
      {
        credentials: radiusResource(
          "Radius.Security/secrets@2025-08-01-preview",
          {
            data: {
              password: { value: "[parameters('rabbitmqPassword')]" }
            }
          }
        )
      },
      { rabbitmqPassword: securePassword }
    );

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });

  it("ignores a Radius resource with no properties envelope", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    stagedResolvedTypes(
      directory,
      resolvedTypes({ [rabbitMqType]: { password: false } })
    );
    const compiledOutput = template({
      rabbitmq: {
        type: rabbitMqType,
        properties: { properties: "[parameters('rabbitmqPassword')]" }
      }
    });

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0, compiledOutput)
    );

    // The missing envelope is a source-reference failure, not a credential one.
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stderr, /secure-parameter-target/u);
  });
});

// The writer that produces `resolved-types.json` and the checker that consumes
// it each state the per-entry acceptance rule in their own script, because the
// installed plugin has no shared module for them to import. The failure that
// duplication invites is the two ends disagreeing: a writer looser than the
// reader merges a malformed entry forward and emits a file its own checker then
// rejects, reporting against a file the user never authored. These cases pin
// both ends to the same answer for the same input so they cannot drift apart.
describe("resolved-type contract agreement", () => {
  const resolver = path.join(
    root,
    "extensions",
    "radius",
    "skills",
    "radius-app-bicep",
    "scripts",
    "show-radius-type.mjs"
  );
  const agreementType = "Radius.Messaging/rabbitMQ@2025-08-01-preview";

  // The writer validates its staging directory, which must carry the staging
  // name prefix and a run record with a baseline.
  function writerStagingDirectory(): string {
    const directory = path.join(
      temporaryDirectory(),
      `${STAGING_DIR_PREFIX}agreement`
    );
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, STAGING_RUN_RECORD),
      JSON.stringify({ version: 1, runId: "agreement", baseline: {} })
    );
    return directory;
  }

  async function writerAccepts(staged: string): Promise<boolean> {
    const directory = writerStagingDirectory();
    fs.writeFileSync(path.join(directory, RESOLVED_TYPES), staged);
    const { writeStagedResolvedTypes } = (await import(
      pathToFileURL(resolver).href
    )) as {
      writeStagedResolvedTypes: (
        staging: string,
        resources: Array<{
          type: string;
          apiVersion: string;
          schema: object;
        }>
      ) => Promise<void>;
    };
    return await writeStagedResolvedTypes(directory, [
      {
        type: "Radius.Test/agreement",
        apiVersion: "2025-08-01-preview",
        schema: { type: "object" }
      }
    ]).then(
      () => true,
      () => false
    );
  }

  // The checker is a separate script in a child process, so it is asked the
  // same question the only way it can be: compile a model beside the staged
  // file and see whether it calls the contract unreadable.
  function checkerAccepts(staged: string): boolean {
    const directory = temporaryDirectory();
    stagedRun(directory);
    fs.writeFileSync(path.join(directory, RESOLVED_TYPES), staged);
    const result = runChecker(
      directory,
      fakeBicep(
        directory,
        sarif([]),
        0,
        template({
          rabbitmq: radiusResource(agreementType, { queue: "orders" })
        })
      )
    );
    return !/could not be read/u.test(result.stderr);
  }

  it.each([
    { name: "an entry with no properties", entry: {}, accepted: true },
    {
      name: "boolean property sensitivities",
      entry: { password: false, queue: true },
      accepted: true
    },
    { name: "a string entry", entry: "password", accepted: false },
    { name: "a null entry", entry: null, accepted: false },
    { name: "an array entry", entry: [], accepted: false },
    {
      name: "a stringly-typed boolean",
      entry: { password: "false" },
      accepted: false
    },
    { name: "a numeric sensitivity", entry: { password: 0 }, accepted: false },
    { name: "a null sensitivity", entry: { password: null }, accepted: false }
  ])("both ends treat $name the same way", async ({ entry, accepted }) => {
    const staged = JSON.stringify({
      contractVersion: 1,
      types: { [agreementType]: entry }
    });

    assert.equal(await writerAccepts(staged), accepted);
    assert.equal(checkerAccepts(staged), accepted);
  });
});

// --- Security rules --------------------------------------------------------
//
// A Bicep security rule that has been turned off reports nothing, so the
// checker refuses to read a quiet compile as a clean one until it knows the
// rules ran. bicep-security-rules.test.ts covers how configurations,
// directives, and Bicep's file list are read; these cases cover what the
// checker does with the result.

const secureValueRule = "use-secure-value-for-secure-inputs";

function writeBicepConfig(directory: string, config: unknown): string {
  const file = path.join(directory, "bicepconfig.json");
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
  return file;
}

function controlFakeJsonRpc(directory: string, control: object): void {
  fs.writeFileSync(
    path.join(directory, "jsonrpc.json"),
    JSON.stringify(control)
  );
}

function disabledSecureValueRule(): object {
  return {
    experimentalFeaturesEnabled: { extensibility: true, ociEnabled: true },
    extensions: { radius: "br:biceptypes.azurecr.io/radius:0.50" },
    analyzers: {
      core: { rules: { [secureValueRule]: { level: "off" } } }
    }
  };
}

describe("security rules", () => {
  it("fails a staged run whose configuration turns the secure-value rule off", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    const config = writeBicepConfig(directory, disabledSecureValueRule());

    const result = runChecker(directory, fakeBicep(directory, sarif([]), 0));

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      new RegExp(
        `^${escapeRegExp(config)}: error security-rule-disabled: analyzers\\.core\\.rules\\.${secureValueRule}\\.level is "off", which turns the rule off\\.`,
        "mu"
      )
    );
    assert.match(result.stderr, /fix what it reports in the model itself/u);
    assert.doesNotMatch(result.stderr, /staging directory/u);
    const repair = readRepair(directory) as {
      attempts: number;
      fingerprint: string | null;
    };
    assert.equal(repair.attempts, 1);
    assert.match(repair.fingerprint ?? "", /security-rule-disabled/u);
  });

  it("refuses the same configuration outside a modeling run", () => {
    const directory = temporaryDirectory();
    writeBicepConfig(directory, disabledSecureValueRule());

    const result = runChecker(directory, fakeBicep(directory, sarif([]), 0));

    assert.equal(result.status, 1);
    assert.match(result.stderr, /security-rule-disabled/u);
  });

  it("reports a disabled rule together with the compiler's findings from one attempt", () => {
    const directory = temporaryDirectory();
    writeBicepConfig(directory, {
      analyzers: { core: { enabled: false } }
    });

    const result = runChecker(directory, fakeBicep(directory, failure, 1));

    assert.equal(result.status, 1);
    assert.match(result.stderr, /analyzers\.core\.enabled is false/u);
    assert.match(result.stderr, /BCP057/u);
  });

  // An interpolated multiline string holding another multiline string with an
  // apostrophe used to leave the scanner inside a string, so the real directive
  // after it went unreported and the model passed. Bicep 0.42.1 compiles both
  // documents below cleanly.
  const startupScript = [
    "param includeNotice bool = true",
    "output startupScript string = $'''",
    "#!/bin/sh",
    "${includeNotice ? '''echo \"don't log credentials\"''' : ''}",
    "'''"
  ].join("\n");

  it("fails a directive that follows an interpolated multiline string", () => {
    const directory = temporaryDirectory();
    const app = path.join(directory, "app.bicep");

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0),
      [
        startupScript,
        "#disable-diagnostics secure-parameter-default outputs-should-not-contain-secrets",
        "@secure()",
        "param credential string = 'dummy-review-only'",
        "output exposed string = credential",
        ""
      ].join("\n")
    );

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      new RegExp(
        `^${escapeRegExp(app)}:6: error security-rule-suppressed: #disable-diagnostics suppresses secure-parameter-default, outputs-should-not-contain-secrets\\.`,
        "mu"
      )
    );
  });

  it("passes the interpolated multiline string on its own", () => {
    const directory = temporaryDirectory();

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0),
      `${startupScript}\n`
    );

    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });

  it("fails a model that suppresses a security rule with a directive", () => {
    const directory = temporaryDirectory();
    const app = path.join(directory, "app.bicep");

    const result = runChecker(
      directory,
      fakeBicep(directory, sarif([]), 0),
      `extension radius\n\n#disable-next-line ${secureValueRule}\n`
    );

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      new RegExp(
        `^${escapeRegExp(app)}:3: error security-rule-suppressed: #disable-next-line suppresses ${secureValueRule}\\.`,
        "mu"
      )
    );
  });

  // Bicep names a module's own configuration and source among the files the
  // compile reads, whatever the module file is called.
  it("inspects every file Bicep reports for the compile", () => {
    const directory = temporaryDirectory();
    const modules = path.join(directory, "modules");
    fs.mkdirSync(modules);
    const module = path.join(modules, "db.txt");
    const moduleConfig = writeBicepConfig(modules, {
      analyzers: {
        core: { rules: { "secure-parameter-default": { level: "info" } } }
      }
    });
    fs.writeFileSync(
      module,
      "#disable-diagnostics outputs-should-not-contain-secrets\n"
    );
    const env = fakeBicep(directory, sarif([]), 0);
    controlFakeJsonRpc(directory, {
      filePaths: [path.join(directory, "app.bicep"), module, moduleConfig]
    });

    const result = runChecker(directory, env);

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      new RegExp(
        `^${escapeRegExp(module)}:1: error security-rule-suppressed:`,
        "mu"
      )
    );
    assert.match(
      result.stderr,
      new RegExp(
        `^${escapeRegExp(moduleConfig)}: error security-rule-disabled: analyzers\\.core\\.rules\\.secure-parameter-default\\.level is "info"`,
        "mu"
      )
    );
  });

  it("keeps a configuration that sets unrelated rules and enforces security ones", () => {
    const directory = temporaryDirectory();
    writeBicepConfig(directory, {
      analyzers: {
        core: {
          enabled: true,
          rules: {
            "no-unused-params": { level: "off" },
            [secureValueRule]: { level: "error" }
          }
        }
      }
    });

    const result = runChecker(directory, fakeBicep(directory, sarif([]), 0));

    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });

  it("fails a configuration that cannot be parsed", () => {
    const directory = temporaryDirectory();
    fs.writeFileSync(path.join(directory, "bicepconfig.json"), "{,}");

    const result = runChecker(directory, fakeBicep(directory, sarif([]), 0));

    assert.equal(result.status, 1);
    assert.match(result.stderr, /bicep-config-invalid/u);
  });

  // The stand-in server answers only once the compile has started, so a
  // checker that waited for the answer before compiling would never finish.
  it("lists the compile's files while the model compiles", () => {
    const directory = temporaryDirectory();
    const env = fakeBicep(directory, sarif([]), 0);
    const driver = path.join(directory, "build");
    fs.writeFileSync(
      driver,
      `require("node:fs").writeFileSync("compile-started", "");\n${fs.readFileSync(driver, "utf8")}`
    );
    controlFakeJsonRpc(directory, { awaitFile: "compile-started" });
    const app = path.join(directory, "app.bicep");
    fs.writeFileSync(app, "");

    // Bounded here because a serial checker would otherwise wait out its own
    // two-minute timeout before failing.
    const result = spawnSync(process.execPath, [checker, app], {
      encoding: "utf8",
      env: { ...process.env, ...env },
      timeout: 10_000
    });

    assert.equal(result.signal, null);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });

  it("is unavailable when the compile writes more output than the limit", () => {
    const directory = temporaryDirectory();
    const env = fakeBicep(directory, sarif([]), 0);
    fs.writeFileSync(
      path.join(directory, "build"),
      'process.stdout.write("x".repeat(16 * 1024 * 1024 + 1));\n'
    );

    const result = runChecker(directory, env);

    assert.equal(result.status, 2);
    assert.match(
      result.stderr,
      /^Bicep wrote more than 16777216 bytes to stdout\.$/mu
    );
  });

  // An installation that lost the sibling module must still follow the exit-2
  // contract, so the agent aborts the run instead of trying to repair a model
  // that was never checked.
  it("is unavailable, without starting a compile, when its security-rule module is missing", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    const isolated = path.join(directory, "validate-bicep.mjs");
    fs.copyFileSync(checker, isolated);
    const app = path.join(directory, "app.bicep");
    fs.writeFileSync(app, "");
    const env = fakeBicep(directory, sarif([]), 0);
    const driver = path.join(directory, "build");
    fs.writeFileSync(
      driver,
      `require("node:fs").writeFileSync("compile-started", "");\n${fs.readFileSync(driver, "utf8")}`
    );

    const result = spawnSync(process.execPath, [isolated, app], {
      encoding: "utf8",
      env: { ...process.env, ...env }
    });

    assert.equal(result.status, 2);
    assert.match(result.stderr, /bicep-security-rules\.mjs/u);
    assert.match(result.stderr, /ERR_MODULE_NOT_FOUND/u);
    assert.equal(fs.existsSync(path.join(directory, "compile-started")), false);
  });

  it("is unavailable when Bicep lists no files for the compile", () => {
    const directory = temporaryDirectory();
    const env = fakeBicep(directory, sarif([]), 0);
    controlFakeJsonRpc(directory, { filePaths: [] });

    const result = runChecker(directory, env);

    assert.equal(result.status, 2);
    assert.match(
      result.stderr,
      /error checker-unavailable: whether the Bicep security rules run could not be established: Bicep did not list the model among the files the compile reads\./u
    );
  });

  it("fails a model that reads a file which does not exist", () => {
    const directory = temporaryDirectory();
    const missing = path.join(directory, "snippet.txt");
    const env = fakeBicep(directory, sarif([]), 0);
    controlFakeJsonRpc(directory, {
      filePaths: [path.join(directory, "app.bicep"), missing]
    });

    const result = runChecker(directory, env);

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      new RegExp(`^${escapeRegExp(missing)}: error compile-file-missing:`, "mu")
    );
  });

  it("leaves a missing model for the compile to report", () => {
    const directory = temporaryDirectory();
    const env = fakeBicep(directory, failure, 1);
    controlFakeJsonRpc(directory, { exitCode: 3, stderr: "must not be asked" });

    const result = rerunChecker(directory, env);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /BCP057/u);
    assert.doesNotMatch(result.stderr, /must not be asked/u);
  });

  it("is unavailable, and reports nothing from the compile, when Bicep cannot list the compile's files", () => {
    const directory = temporaryDirectory();
    stagedRun(directory);
    const env = fakeBicep(directory, failure, 1);
    controlFakeJsonRpc(directory, {
      exitCode: 3,
      stderr: "restore failed"
    });

    const result = runChecker(directory, env);

    assert.equal(result.status, 2);
    assert.match(
      result.stderr,
      /error checker-unavailable: whether the Bicep security rules run could not be established: restore failed\. No model-policy verdict was produced\. Abort the staged run/u
    );
    assert.doesNotMatch(result.stderr, /BCP057/u);
    assert.deepEqual(readRepair(directory), {
      attempts: 1,
      fingerprint: null
    });
  });

  // A symlink that points at itself exists but cannot be read, on every
  // platform that allows an unprivileged symlink and whatever the user's
  // permissions are.
  it.runIf(process.platform !== "win32")(
    "is unavailable, and reports nothing from the compile, when the configuration cannot be read",
    () => {
      const directory = temporaryDirectory();
      stagedRun(directory);
      const config = path.join(directory, "bicepconfig.json");
      fs.symlinkSync(config, config);

      const result = runChecker(directory, fakeBicep(directory, failure, 1));

      assert.equal(result.status, 2);
      assert.match(
        result.stderr,
        new RegExp(
          `error checker-unavailable: could not prepare the managed Bicep compiler: ELOOP: .*${escapeRegExp(config)}`,
          "u"
        )
      );
      assert.doesNotMatch(result.stderr, /BCP057/u);
      assert.deepEqual(readRepair(directory), {
        attempts: 1,
        fingerprint: null
      });
    }
  );
});

describe("TLS CA rules of a completed model", () => {
  const rules = pathToFileURL(
    path.join(
      root,
      "extensions/radius/skills/radius-app-bicep/scripts/tls-ca-rules.mjs"
    )
  ).href;
  const secretType = "Radius.Security/secrets@2025-08-01-preview";
  const databaseTypes = [
    ["Radius.Data/mySqlDatabases", "mysql"],
    ["Radius.Data/postgreSqlDatabases", "postgresql"],
    ["Radius.Data/sqlServerDatabases", "sqlserver"],
    ["Radius.Data/mongoDatabases", "mongodb"]
  ];
  const canonical = (symbol: string, engine = "postgresql") =>
    `[format('{0}-${engine}-rds-ca', if(and(lessOrEquals(length(reference('${symbol}').name), 43), equals(reference('${symbol}').name, toLower(reference('${symbol}').name))), reference('${symbol}').name, format('{0}-{1}', toLower(take(reference('${symbol}').name, 29)), uniqueString(reference('${symbol}').name))))]`;

  function runComplete(compiled: string, args: string[]) {
    const directory = temporaryDirectory();
    const app = path.join(directory, "app.bicep");
    fs.writeFileSync(app, "");
    return spawnSync(process.execPath, [checker, app, ...args], {
      encoding: "utf8",
      env: { ...process.env, ...fakeBicep(directory, sarif([]), 0, compiled) }
    });
  }
  // The rules in process, the way the checker reports them.
  async function checkRules(compiled: string, args: string[]) {
    const { tlsCaProblems } = (await import(rules)) as {
      tlsCaProblems: (template: unknown, provider: string) => string[];
    };
    const problems = tlsCaProblems(JSON.parse(compiled), args[1]);
    return {
      status: problems.length > 0 ? 1 : 0,
      stderr: problems.map((problem) => `error ${problem}`).join("\n")
    };
  }
  const aws = ["--provider", "aws", "--stage", "complete"];
  const azure = ["--provider", "azure", "--stage", "complete"];

  function database(type: string, name: string) {
    return {
      type: `${type}@2025-08-01-preview`,
      properties: { name, properties: { codeReference: "src/db.ts#L1" } }
    };
  }

  function web(volumes: object | undefined, mounts: string[], extra = {}) {
    return {
      type: containersType,
      properties: {
        name: "web",
        properties: {
          codeReference: "src/web.ts#L1",
          containers: {
            web: {
              image: "example/web:latest",
              volumeMounts: mounts.map((volumeName) => ({
                volumeName,
                mountPath: `/etc/ssl/rds/${volumeName}`
              })),
              ...extra
            }
          },
          ...(volumes === undefined ? {} : { volumes })
        }
      },
      dependsOn: ["db"]
    };
  }

  describe("a real compiled model", () => {
    it("passes on AWS with each database's CA Secret mounted", () => {
      const result = runComplete(bicepFixture("rds-ca-mount"), aws);
      assert.equal(result.status, 0, result.stderr);
    });

    it("fails the same model on Azure, where no Recipe creates the Secret", () => {
      const result = runComplete(bicepFixture("rds-ca-mount"), azure);
      assert.equal(result.status, 1);
      assert.match(
        result.stderr,
        /error rds-ca-mount: web\.properties\.volumes\.postgresDbCa: the Azure Recipes create no Amazon RDS CA Secret/u
      );
      assert.match(result.stderr, /web\.properties\.volumes\.mongoDbCa/u);
    });

    it("fails an invented CA parameter and the missing mount on AWS", () => {
      const result = runComplete(bicepFixture("ca-parameter"), aws);
      assert.equal(result.status, 1);
      assert.match(
        result.stderr,
        /error rds-ca-mount: admin: admin connects to the AWS MongoDB database mongoDb, .* in the Kubernetes Secret mongo-mongodb-rds-ca\. Add `volumes: \{ mongoDbCa: \{ secretName: '\$\{length\(mongoDb\.name\) <= 43/u
      );
      assert.match(
        result.stderr,
        /error ca-parameter: parameters\.documentDbCaBundle: the @secure\(\) parameter "documentDbCaBundle" feeds the CA of a managed database client \(admin\.containers\.admin\.env\.MONGODB_TLS_CA_FILE\)\. Deploy fills a @secure\(\) parameter that has no default with random characters/u
      );
    });

    it("fails only the CA parameter on Azure", () => {
      const result = runComplete(bicepFixture("ca-parameter"), azure);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /error ca-parameter: /u);
      assert.doesNotMatch(result.stderr, /rds-ca-mount/u);
    });

    it("checks neither rule before the complete stage", () => {
      for (const args of [
        ["--provider", "aws"],
        ["--provider", "aws", "--stage", "plan"]
      ]) {
        const result = runComplete(bicepFixture("ca-parameter"), args);
        assert.equal(result.status, 0, result.stderr);
      }
    });
  });

  it.each(databaseTypes)(
    "fails a connection to %s without the mount",
    async (type, engine) => {
      const result = await checkRules(
        template({ db: database(type, "orders"), web: web(undefined, []) }),
        aws
      );
      assert.equal(result.status, 1);
      assert.match(
        result.stderr,
        new RegExp(
          `error rds-ca-mount: web: web connects to the AWS .* database db, .* Kubernetes Secret orders-${engine}-rds-ca\\. .*-${engine}-rds-ca' \\} \\}\``,
          "u"
        )
      );
    }
  );

  it.each(["Radius.Data/mySqlDatabases", "Radius.Data/postgreSqlDatabases"])(
    "still needs the mount for %s with tls optional, where a client may verify TLS",
    async (type) => {
      const db = database(type, "orders");
      const result = await checkRules(
        template({
          db: {
            ...db,
            properties: {
              ...db.properties,
              properties: { ...db.properties.properties, tls: "optional" }
            }
          },
          web: web(undefined, [])
        }),
        aws
      );
      assert.equal(result.status, 1);
      assert.match(result.stderr, /rds-ca-mount: web: web connects/u);
    }
  );

  it("needs one Secret for each type when two databases share a name", async () => {
    const model = (volumes: object) =>
      template({
        db: database("Radius.Data/mySqlDatabases", "orders"),
        pg: database("Radius.Data/postgreSqlDatabases", "orders"),
        web: {
          ...web(volumes, Object.keys(volumes)),
          dependsOn: ["db", "pg"]
        }
      });
    assert.equal(
      (
        await checkRules(
          model({
            dbCa: { secretName: canonical("db", "mysql") },
            pgCa: { secretName: canonical("pg") }
          }),
          aws
        )
      ).status,
      0
    );
    const result = await checkRules(
      model({ dbCa: { secretName: "orders-mysql-rds-ca" } }),
      aws
    );
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /web connects to the AWS PostgreSQL database pg, .* Kubernetes Secret orders-postgresql-rds-ca\./u
    );
    assert.doesNotMatch(result.stderr, /database db,/u);
    // Two volumes of one type's Secret don't cover the other type.
    const twice = await checkRules(
      model({
        dbCa: { secretName: canonical("db", "mysql") },
        pgCa: { secretName: canonical("pg", "mysql") }
      }),
      aws
    );
    assert.equal(twice.status, 1);
    assert.match(twice.stderr, /database pg,/u);
    assert.doesNotMatch(twice.stderr, /database db,/u);
  });

  it.each([
    ["the rule's expression", "Orders", canonical("db")],
    ["a literal of the rule's result", "orders", "orders-postgresql-rds-ca"],
    [
      "a literal of the rule's hashed result",
      "Orders",
      "orders-dfj3e4nbaslju-postgresql-rds-ca"
    ],
    [
      "a shorter expression that gives the same name",
      "orders",
      "[format('{0}-postgresql-rds-ca', reference('db').name)]"
    ],
    [
      "the expression for a name from a parameter default",
      "[format('{0}-db', parameters('prefix'))]",
      canonical("db")
    ]
  ])("accepts %s", async (_, name, secretName) => {
    const result = await checkRules(
      template(
        {
          db: database("Radius.Data/postgreSqlDatabases", name),
          web: web({ dbCa: { secretName } }, ["DBCA"])
        },
        { prefix: { type: "string", defaultValue: "Orders" } }
      ),
      aws
    );
    assert.equal(result.status, 0, result.stderr);
  });

  it.each([
    [
      "a shorter expression for a name the rule hashes",
      "Orders",
      "[format('{0}-postgresql-rds-ca', reference('db').name)]"
    ],
    ["a literal for another name", "orders", "users-postgresql-rds-ca"],
    [
      "an expression that reads a parameter without a default",
      "orders",
      "[parameters('caSecret')]"
    ],
    [
      "a shorter expression when a parameter in the name has no default",
      "[format('{0}-db', parameters('caSecret'))]",
      "[format('{0}-postgresql-rds-ca', reference('db').name)]"
    ],
    [
      "a name built from another parameter without a default",
      "[format('{0}-db', parameters('caSecret'))]",
      "[format('{0}-db-postgresql-rds-ca', parameters('caSecret'))]"
    ],
    [
      "a shorter expression when the name is unknown",
      "[parameters('caSecret')]",
      "[format('{0}-postgresql-rds-ca', reference('db').name)]"
    ]
  ])("fails %s", async (_, name, secretName) => {
    const result = await checkRules(
      template(
        {
          db: database("Radius.Data/postgreSqlDatabases", name),
          web: web({ dbCa: { secretName } }, ["dbCa"])
        },
        { caSecret: { type: "string" } }
      ),
      aws
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /error rds-ca-mount: web: web connects to/u);
  });

  it.each([
    "[format(1)]",
    "[if('yes', 'orders-postgresql-rds-ca', 'x')]",
    "[if(and('yes'), 'orders-postgresql-rds-ca', 'x')]",
    "[if(equals(parameters('caSecret'), 'x'), 'orders-postgresql-rds-ca', 'x')]",
    "[if(lessOrEquals('a', 1), 'orders-postgresql-rds-ca', 'x')]",
    "[format('{0}-postgresql-rds-ca', toLower(length(1)))]",
    "[format('{0}-postgresql-rds-ca', take(1, 2))]",
    "[format('{0}-postgresql-rds-ca', take('orders', 'x'))]",
    "[uniqueString()]",
    "[concat('orders', '-postgresql-rds-ca')]",
    "[format('orders-postgresql-rds-ca]",
    "[format('orders' + '-postgresql-rds-ca')]",
    "[-]",
    "[]",
    "[,]",
    "[orders]",
    "[format('orders-postgresql-rds-ca'",
    "[format('orders-postgresql-rds-ca').name]",
    "[format('{0}-postgresql-rds-ca', reference('db').()]",
    "[format('{0}-postgresql-rds-ca', reference('db').id)]",
    "[format('orders-postgresql-rds-ca') 'x']",
    "[format('{0}-postgresql-rds-ca', reference(1).name)]",
    "[format('{0}-postgresql-rds-ca', reference('missing').name)]",
    "[variables('missing')]",
    "[parameters('loop')]",
    "[[orders-postgresql-rds-ca]",
    42
  ])("fails a CA volume name it can't match: %s", async (secretName) => {
    const result = await checkRules(
      template(
        {
          db: database("Radius.Data/postgreSqlDatabases", "orders"),
          web: web({ dbCa: { secretName } }, ["dbCa"])
        },
        {
          caSecret: { type: "string" },
          loop: { type: "string", defaultValue: "[parameters('loopBack')]" },
          loopBack: { type: "string", defaultValue: "[parameters('loop')]" }
        }
      ),
      aws
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /error rds-ca-mount: web: web connects to/u);
  });

  it("matches a name from a variable and an escaped literal", async () => {
    const result = await checkRules(
      template(
        {
          db: database(
            "Radius.Data/postgreSqlDatabases",
            "[variables('dbName')]"
          ),
          web: web({ dbCa: { secretName: "[variables('caName')]" } }, ["dbCa"])
        },
        {},
        {
          dbName: "[[orders",
          caName:
            "[format('{0}-postgresql-rds-ca', toLower(take(reference('db').name, 99)))]"
        }
      ),
      aws
    );
    assert.equal(result.status, 0, result.stderr);
  });

  it("checks a database in a resource loop against every name", async () => {
    const looped = (secretName: string) =>
      template({
        db: {
          ...database(
            "Radius.Data/mySqlDatabases",
            "[format('db-{0}', copyIndex())]"
          ),
          copy: { name: "db", count: 2 }
        },
        web: {
          ...web({ dbCa: { secretName } }, ["dbCa"]),
          dependsOn: ["[format('db[{0}]', 0)]"]
        }
      });
    assert.equal(
      (await checkRules(looped(canonical("db[0]", "mysql")), aws)).status,
      0
    );
    const result = await checkRules(looped("db-0-postgresql-rds-ca"), aws);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /in the Kubernetes Secret\. Add/u);
  });

  it("reports the same problems in process as the checker", async () => {
    for (const fixture of ["rds-ca-mount", "ca-parameter"]) {
      for (const args of [aws, azure]) {
        const spawned = runComplete(bicepFixture(fixture), args);
        const direct = await checkRules(bicepFixture(fixture), args);
        assert.equal(direct.status, spawned.status, `${fixture} ${args[1]}`);
        for (const line of direct.stderr.split("\n").filter(Boolean))
          assert.ok(spawned.stderr.includes(line), line);
      }
    }
  });

  it("reads a quote inside a string literal", async () => {
    const model = (secretName: string) =>
      template({
        db: database("Radius.Data/postgreSqlDatabases", "orders"),
        web: web({ dbCa: { secretName } }, ["dbCa"])
      });
    assert.equal(
      (
        await checkRules(
          model("[format('{0}''-postgresql-rds-ca', 'orders')]"),
          aws
        )
      ).status,
      1
    );
    assert.equal(
      (
        await checkRules(
          model("[format('{0}-postgresql-rds-ca', 'orders')]"),
          aws
        )
      ).status,
      0
    );
  });

  it("skips shapes that are not a Radius model without failing", async () => {
    const result = await checkRules(
      template({
        untyped: { properties: {} },
        primitive: 5,
        db: database("Radius.Data/postgreSqlDatabases", "orders"),
        bare: { type: containersType, dependsOn: ["db"] },
        odd: {
          type: containersType,
          properties: {
            name: "odd",
            properties: {
              containers: {
                a: { volumeMounts: "dbCa", env: "x" },
                b: { volumeMounts: [{ mountPath: 1 }, null] }
              },
              volumes: {
                dbCa: null,
                primitiveCa: {
                  secretName:
                    "[format('{0}-postgresql-rds-ca', reference('primitive').name)]"
                }
              }
            }
          },
          dependsOn: ["db"]
        },
        secrets: { type: secretType, properties: { properties: {} } }
      }),
      aws
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /rds-ca-mount: bare: bare connects/u);
    assert.match(result.stderr, /rds-ca-mount: odd: odd connects/u);
    assert.deepEqual(await checkRules(JSON.stringify({}), aws), {
      status: 0,
      stderr: ""
    });
  });

  it("checks Azure volumes and CA parameters in a local module", async () => {
    const module = localModuleResources(
      {
        db: database("Radius.Data/postgreSqlDatabases", "orders"),
        web: web(
          {
            data: { emptyDir: {} },
            dbCa: {
              secretName: "[format('{0}-postgresql-rds-ca', parameters('db'))]"
            }
          },
          ["dbCa"],
          { env: { PGSSLROOTCERT: { value: "[parameters('rootCaPem')]" } } }
        )
      },
      { db: { type: "string" }, rootCaPem: { type: "securestring" } }
    );
    const result = await checkRules(template({ data: module }), azure);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /error rds-ca-mount: data\.web\.properties\.volumes\.dbCa: the Azure Recipes/u
    );
    assert.doesNotMatch(result.stderr, /volumes\.data:/u);
    assert.match(
      result.stderr,
      /error ca-parameter: data\.parameters\.rootCaPem: /u
    );
  });

  it("ignores a CA path outside every mount", async () => {
    const result = await checkRules(
      template(
        {
          appSecrets: {
            type: secretType,
            properties: {
              name: "app-secrets",
              properties: {
                data: { blob: { value: "[parameters('blob')]" } }
              }
            }
          },
          web: {
            type: containersType,
            properties: {
              name: "web",
              properties: {
                containers: {
                  web: {
                    env: { SSL_CERT_FILE: { value: "/etc/other/blob" } },
                    volumeMounts: [
                      { volumeName: "secrets", mountPath: "/run/secrets" }
                    ]
                  }
                },
                volumes: { secrets: { secretName: "app-secrets" } }
              }
            }
          }
        },
        { blob: { type: "securestring" } }
      ),
      aws
    );
    assert.equal(result.status, 0, result.stderr);
  });

  it("fails a CA volume that no container mounts", async () => {
    const result = await checkRules(
      template({
        db: database("Radius.Data/mySqlDatabases", "orders"),
        web: web({ dbCa: { secretName: "orders-mysql-rds-ca" } }, [])
      }),
      aws
    );
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /error rds-ca-mount: web: the volume dbCa holds the Amazon RDS CA of db, and no container mounts it\./u
    );
  });

  it("needs no mount for a service whose certificates default trust stores have", async () => {
    const result = await checkRules(
      template({
        db: database("Radius.Data/redisCaches", "cache"),
        web: web(undefined, [])
      }),
      aws
    );
    assert.equal(result.status, 0, result.stderr);
  });

  it("checks a local module with its own path", async () => {
    const result = await checkRules(
      template({
        data: localModuleResources({
          db: database("Radius.Data/mongoDatabases", "orders"),
          web: web(undefined, [])
        })
      }),
      aws
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /error rds-ca-mount: data\.web: web connects/u);
  });

  describe("Recipes that the target Environment supplies", () => {
    it("enforces every rule by default and skips them with --recipes supplied", async () => {
      const { tlsCaProblems } = (await import(rules)) as {
        tlsCaProblems: (
          template: unknown,
          provider: string,
          parentPath?: string,
          recipes?: string
        ) => string[];
      };
      const noMount = JSON.parse(
        template({
          db: database("Radius.Data/postgreSqlDatabases", "orders"),
          web: web(undefined, [])
        })
      );
      const invented = JSON.parse(bicepFixture("ca-parameter"));
      const leftover = JSON.parse(bicepFixture("rds-ca-mount"));
      assert.match(tlsCaProblems(noMount, "aws").join("\n"), /rds-ca-mount/u);
      assert.match(tlsCaProblems(invented, "aws").join("\n"), /ca-parameter/u);
      assert.match(
        tlsCaProblems(leftover, "azure").join("\n"),
        /rds-ca-mount/u
      );
      for (const [model, provider] of [
        [noMount, "aws"],
        [invented, "aws"],
        [leftover, "azure"]
      ] as const) {
        assert.deepEqual(tlsCaProblems(model, provider, "", "supplied"), []);
        assert.notDeepEqual(tlsCaProblems(model, provider, "", "managed"), []);
      }
    });

    it("prints the mode, and still fails a managed-pack model with no mount", () => {
      const model = template({
        db: database("Radius.Data/postgreSqlDatabases", "orders"),
        web: web(undefined, [])
      });
      const managed = runComplete(model, aws);
      assert.equal(managed.status, 1);
      assert.match(
        managed.stderr,
        /TLS CA checks: the provider's managed Recipes\./u
      );
      assert.match(managed.stderr, /error rds-ca-mount: web: web connects/u);
      const explicit = runComplete(model, [...aws, "--recipes", "managed"]);
      assert.equal(explicit.status, 1);
      const supplied = runComplete(model, [...aws, "--recipes", "supplied"]);
      assert.equal(supplied.status, 0, supplied.stderr);
      assert.match(
        supplied.stderr,
        /TLS CA checks skipped: --recipes supplied, so the target Environment's own Recipes give each database's CA\./u
      );
      const unknown = runComplete(model, [...aws, "--recipes", "custom"]);
      assert.equal(unknown.status, 2);
      assert.match(unknown.stderr, /--recipes must be managed, supplied\./u);
    });
  });

  it.each([
    ["AWS", aws],
    ["Azure", azure]
  ])(
    "accepts a supplied company CA for an outside service on %s",
    async (_, args) => {
      const result = await checkRules(
        template(
          {
            companyCa: {
              type: secretType,
              properties: {
                name: "company-ca",
                properties: {
                  codeReference: "src/http.ts#L1",
                  data: { "ca.pem": { value: "[parameters('companyCa')]" } }
                }
              }
            },
            web: {
              type: containersType,
              properties: {
                name: "web",
                properties: {
                  codeReference: "src/web.ts#L1",
                  containers: {
                    web: {
                      image: "example/web:latest",
                      env: {
                        NODE_EXTRA_CA_CERTS: { value: "/etc/company-ca/ca.pem" }
                      },
                      volumeMounts: [
                        {
                          volumeName: "companyCa",
                          mountPath: "/etc/company-ca"
                        }
                      ]
                    }
                  },
                  volumes: {
                    companyCa: { secretName: "[reference('companyCa').name]" }
                  }
                }
              }
            }
          },
          { companyCa: { type: "securestring" } }
        ),
        args
      );
      assert.deepEqual(result, { status: 0, stderr: "" });
    }
  );

  describe("a @secure() parameter that feeds a CA certificate", () => {
    const secure = { type: "securestring" };
    function secret(data: object) {
      return {
        type: secretType,
        properties: {
          name: "app-secrets",
          properties: { codeReference: "src/secrets.ts#L1", data }
        }
      };
    }
    function app(
      env: object,
      data: object,
      mounts: object[] = [],
      withDatabase = true
    ) {
      return template(
        {
          appSecrets: secret(data),
          ...(withDatabase ?
            { db: database("Radius.Data/postgreSqlDatabases", "orders") }
          : {}),
          web: {
            ...(withDatabase ? { dependsOn: ["db"] } : {}),
            type: containersType,
            properties: {
              name: "web",
              properties: {
                codeReference: "src/web.ts#L1",
                containers: {
                  web: {
                    image: "example/web:latest",
                    env,
                    volumeMounts: mounts
                  }
                },
                volumes: {
                  secrets: { secretName: "[reference('appSecrets').name]" }
                }
              }
            }
          }
        },
        {
          blob: secure,
          sessionSecret: secure,
          tlsCertificate: secure,
          trustStorePassword: secure
        }
      );
    }

    it.each([
      [
        "a mounted secret key that names a CA",
        {},
        { caBundle: { value: "[parameters('blob')]" } },
        "web.containers.web.volumeMounts /run/secrets/app/, key caBundle"
      ],
      [
        "a CA setting directly",
        { NODE_EXTRA_CA_CERTS: { value: "[parameters('blob')]" } },
        {},
        "web.containers.web.env.NODE_EXTRA_CA_CERTS"
      ],
      [
        "a CA setting through secretKeyRef",
        {
          SSL_CERT_FILE: {
            valueFrom: {
              secretKeyRef: {
                secretName: "[reference('appSecrets').name]",
                key: "blob"
              }
            }
          }
        },
        { blob: { value: "[parameters('blob')]" } },
        "web.containers.web.env.SSL_CERT_FILE"
      ],
      [
        "a CA secret key that another setting reads",
        {
          PGOPTIONS_FILE: {
            valueFrom: {
              secretKeyRef: {
                secretName: "[reference('appSecrets').name]",
                key: "rdsCaPem"
              }
            }
          }
        },
        { rdsCaPem: { value: "[parameters('blob')]" } },
        "web.containers.web.env.PGOPTIONS_FILE"
      ],
      [
        "a CA setting through a mounted file",
        { tlsCAFile: { value: "/run/secrets/app/blob" } },
        { blob: { value: "[parameters('blob')]" } },
        "web.containers.web.env.tlsCAFile"
      ]
    ])("fails %s", async (_, env, data, target) => {
      for (const args of [aws, azure]) {
        const result = await checkRules(
          app(env, data, [
            { volumeName: "secrets", mountPath: "/run/secrets/app/" }
          ]),
          args
        );
        assert.equal(result.status, 1);
        assert.match(
          result.stderr,
          new RegExp(
            `error ca-parameter: parameters\\.blob: the @secure\\(\\) parameter "blob" feeds the CA of a managed database client \\([^)]*${escapeRegExp(target)}`,
            "u"
          )
        );
        // The same wiring for a client of no managed database is the app's
        // own CA input, such as one the user supplies for an outside service.
        assert.deepEqual(
          await checkRules(
            app(
              env,
              data,
              [{ volumeName: "secrets", mountPath: "/run/secrets/app/" }],
              false
            ),
            args
          ),
          { status: 0, stderr: "" }
        );
      }
    });

    it("accepts the app's own secrets, its own certificate, and a trust store password", async () => {
      const result = await checkRules(
        app(
          {
            SESSION_SECRET: { value: "[parameters('sessionSecret')]" },
            JAVAX_NET_SSL_TRUSTSTORE_PASSWORD: {
              value: "[parameters('trustStorePassword')]"
            },
            KAFKA_SSL_TRUSTSTORE_PASSWORD: {
              valueFrom: {
                secretKeyRef: {
                  secretName: "[reference('appSecrets').name]",
                  key: "trustStorePassword"
                }
              }
            },
            TLS_CERT_FILE: { value: "/run/secrets/app/tlsCertificate" }
          },
          {
            sessionSecret: { value: "[parameters('sessionSecret')]" },
            tlsCertificate: { value: "[parameters('tlsCertificate')]" },
            trustStorePassword: { value: "[parameters('trustStorePassword')]" }
          },
          [{ volumeName: "secrets", mountPath: "/run/secrets/app" }]
        ),
        azure
      );
      // A database client's own secrets and trust store password are not
      // its CA.
      assert.equal(result.status, 0, result.stderr);
    });
  });

  it.each([
    ["documentDbCaBundle", true],
    ["ME_CONFIG_MONGODB_TLS_CA_FILE", true],
    ["tlsCAFile", true],
    ["PGSSLROOTCERT", true],
    ["sslrootcert", true],
    ["NODE_EXTRA_CA_CERTS", true],
    ["SSL_CERT_FILE", true],
    ["javaxNetSslTrustStore", true],
    ["REQUESTS_CA_BUNDLE", true],
    ["CACHE_TTL", false],
    ["recordsCachePassword", false],
    ["cardsCatalogApiKey", false],
    ["REWARDS_CACHE_TOKEN", false],
    ["replicaPath", false],
    ["rdsCaBundle", true],
    ["truststorePassword", false],
    ["trustStorePassword", false],
    ["KAFKA_SSL_TRUSTSTORE_PASSWORD", false],
    ["javaxNetSslTrustStorePassword", false],
    ["caKeyPassphrase", false],
    ["TLS_CA_KEY", true],
    ["CA_PWD", false],
    ["trustStorePass", false],
    ["caToken", true],
    ["caSecret", true],
    ["caPasswd", false],
    ["truststorePasswordFile", false],
    ["keystorePassword", false],
    ["caPemPassphrase", false],
    ["trustStore", true],
    ["rdsCaSecret", true],
    ["caCertSecret", true],
    ["documentDbCaSecret", true],
    ["tlsCaKey", true],
    ["caBundleSecret", true],
    ["CA_FILE", true],
    ["TLS_CERT_FILE", false],
    ["DB_CERTIFICATE_KEY", false],
    ["LOCALE", false]
  ])("treats %s as a CA setting: %s", async (name, expected) => {
    const { namesCaCertificate } = await import(rules);
    assert.equal(namesCaCertificate(name), expected);
  });

  describe("the Recipes' Secret name rule", () => {
    const evaluated = JSON.parse(
      bicepFixture("rds-ca-secret-names", "evaluated.json")
    ) as {
      contribFunction: string;
      wiringExpression: string;
      names: {
        name: string;
        engine: string;
        contrib: string;
        wiring: string;
      }[];
    };

    it("gives the name that Bicep gives for the Recipes' function and wiring.md", async () => {
      const { rdsCaSecretName } = await import(rules);
      for (const { name, engine, contrib, wiring } of evaluated.names) {
        assert.equal(rdsCaSecretName(name, engine), contrib, name);
        assert.equal(wiring, contrib, name);
      }
      assert.deepEqual(
        new Set(evaluated.names.map(({ engine }) => engine)),
        new Set(databaseTypes.map(([, engine]) => engine))
      );
    });

    it("is the same expression in the Recipes, wiring.md, and the check", async () => {
      const { rdsCaSecretExpression } = await import(rules);
      assert.equal(
        rdsCaSecretExpression("db", "<engine>"),
        evaluated.wiringExpression
      );
      assert.equal(
        evaluated.contribFunction.replace(
          /^func rdsCaSecretName\(resourceName string, engine \('mysql' \| 'postgresql' \| 'sqlserver' \| 'mongodb'\)\) string => /u,
          ""
        ),
        evaluated.wiringExpression
          .replaceAll("db.name", "resourceName")
          .replace("<engine>", "${engine}")
      );
      const wiringDoc = fs.readFileSync(
        path.join(
          root,
          "extensions/radius/skills/radius-app-complete/references/wiring.md"
        ),
        "utf8"
      );
      assert.ok(
        wiringDoc.includes(rdsCaSecretExpression("postgresDb", "postgresql")),
        "wiring.md shows the rule's expression"
      );
      // mysql2 checks the host name only with verifyIdentity.
      assert.ok(
        wiringDoc.includes(
          "`ssl: { ca: <file contents>, verifyIdentity: true }`"
        ),
        "wiring.md has mysql2 verify the host name"
      );
    });
  });
});
