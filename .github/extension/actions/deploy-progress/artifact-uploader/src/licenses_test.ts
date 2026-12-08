import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";

import {
  appendInlinedLicenses,
  bundledDependencyFiles,
  collectInlinedPackages,
  findInlinedPackage,
  inlinedPackageNames,
  packageDirectory,
  renderNotices
} from "./licenses.ts";

interface FixturePackage {
  name: string;
  version: string;
  license?: string;
  licenseFile?: string;
  dependencies?: string[];
}

async function tempRoot(t: TestContext): Promise<string> {
  const root = realpathSync(
    await mkdtemp(join(tmpdir(), "radius-uploader-licenses-"))
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function storeDirectory(root: string, pkg: FixturePackage): string {
  const store = `${pkg.name.replace("/", "+")}@${pkg.version}`;
  return join(root, "node_modules", ".pnpm", store, "node_modules", pkg.name);
}

// Lays packages out like pnpm: each one in its own store directory, with its
// dependencies linked beside it. Junctions need no extra rights on Windows;
// other platforms ignore the type.
function installPackages(
  root: string,
  packages: FixturePackage[]
): Map<string, string> {
  const directories = new Map<string, string>();
  for (const pkg of packages) {
    const directory = storeDirectory(root, pkg);
    mkdirSync(directory, { recursive: true });
    const dependencies =
      pkg.dependencies ?
        Object.fromEntries(pkg.dependencies.map((name) => [name, "*"]))
      : undefined;
    writeFileSync(
      join(directory, "package.json"),
      JSON.stringify({
        name: pkg.name,
        version: pkg.version,
        license: pkg.license,
        dependencies
      })
    );
    if (pkg.licenseFile !== undefined) {
      writeFileSync(
        join(directory, pkg.licenseFile),
        `${pkg.name} license text\n\n`
      );
    }
    directories.set(pkg.name, directory);
  }
  for (const pkg of packages) {
    const owner = directories.get(pkg.name) as string;
    for (const dependency of pkg.dependencies ?? []) {
      const link = join(owner, "..", dependency);
      mkdirSync(join(link, ".."), { recursive: true });
      symlinkSync(directories.get(dependency) as string, link, "junction");
    }
  }
  return directories;
}

function writeBundle(
  directory: string,
  sources: unknown[],
  mapUrl?: string
): string {
  const file = join(directory, "dist", "index.min.js");
  mkdirSync(join(directory, "dist"), { recursive: true });
  const comment =
    mapUrl === undefined ? "" : `\n//# sourceMappingURL=${mapUrl}`;
  writeFileSync(file, `"use strict";${comment}\n`);
  writeFileSync(`${file}.map`, JSON.stringify({ version: 3, sources }));
  return file;
}

const globSources = [
  "../../src/index.ts",
  "../../node_modules/balanced-match/src/index.ts",
  "../../node_modules/brace-expansion/src/index.ts",
  "../../node_modules/@isaacs/scoped/src/index.ts",
  "../../node_modules/glob/src/self.ts",
  null
];

function globFixture(root: string): Map<string, string> {
  return installPackages(root, [
    {
      name: "glob",
      version: "14.0.8",
      license: "BlueOak-1.0.0",
      licenseFile: "LICENSE.md",
      dependencies: ["minimatch"]
    },
    {
      name: "minimatch",
      version: "11.0.10",
      license: "BlueOak-1.0.0",
      licenseFile: "LICENSE.md",
      dependencies: ["brace-expansion", "@isaacs/scoped"]
    },
    {
      name: "brace-expansion",
      version: "5.1.2",
      license: "MIT",
      licenseFile: "LICENSE",
      dependencies: ["balanced-match"]
    },
    {
      name: "balanced-match",
      version: "4.0.4",
      license: "MIT",
      licenseFile: "LICENSE.md"
    },
    { name: "@isaacs/scoped", version: "1.1.0", licenseFile: "COPYING" }
  ]);
}

test("lists bundled dependency files from nested ncc stats modules", () => {
  const repo = resolve("repo");
  const a = join(repo, "node_modules", "a", "index.js");
  const b = join(repo, "node_modules", "b", "index.js");
  const stats = {
    modules: [
      { nameForCondition: join(repo, "src", "upload.ts") },
      {
        nameForCondition: a,
        modules: [
          { nameForCondition: b },
          { nameForCondition: a },
          { nameForCondition: "./node_modules/c/index.js" },
          {}
        ]
      }
    ]
  };

  assert.deepEqual(bundledDependencyFiles(stats, repo), [
    a,
    b,
    join(repo, "node_modules", "c", "index.js")
  ]);
});

test("rejects ncc stats without a modules list", () => {
  const repo = resolve("repo");
  assert.throws(() => bundledDependencyFiles({}, repo), /modules list/);
  assert.throws(() => bundledDependencyFiles(null, repo), /modules list/);
});

test("finds the package directory with the input's own separators", () => {
  assert.equal(
    packageDirectory(
      "C:\\repo\\node_modules\\.pnpm\\glob@14.0.8\\node_modules\\glob\\dist\\index.min.js"
    ),
    "C:\\repo\\node_modules\\.pnpm\\glob@14.0.8\\node_modules\\glob"
  );
  assert.equal(
    packageDirectory("/repo/node_modules/@isaacs/scoped/dist/index.js"),
    "/repo/node_modules/@isaacs/scoped"
  );
});

test("reads inlined package names from a sibling source map, excluding the owner", async (t) => {
  const root = await tempRoot(t);
  const glob = globFixture(root).get("glob") as string;
  const file = writeBundle(glob, globSources);

  assert.deepEqual(inlinedPackageNames(file), [
    "@isaacs/scoped",
    "balanced-match",
    "brace-expansion"
  ]);
});

test("follows a linked sourceMappingURL and ignores inline data maps", async (t) => {
  const root = await tempRoot(t);
  const glob = globFixture(root).get("glob") as string;
  const linked = writeBundle(glob, globSources, "index.min.js.map");
  assert.equal(inlinedPackageNames(linked).length, 3);

  const inline = writeBundle(
    glob,
    ["../../node_modules/minipass/src/index.ts"],
    "data:application/json;base64,e30="
  );
  assert.deepEqual(inlinedPackageNames(inline), ["minipass"]);
});

test("returns no inlined packages when a bundled file has no source map", async (t) => {
  const root = await tempRoot(t);
  const file = join(root, "plain.js");
  writeFileSync(file, `"use strict";\n//# sourceMappingURL=missing.js.map\n`);

  assert.deepEqual(inlinedPackageNames(file), []);
});

test("rejects a source map without a sources list", async (t) => {
  const root = await tempRoot(t);
  const file = join(root, "index.js");
  writeFileSync(file, "");
  writeFileSync(`${file}.map`, JSON.stringify({ version: 3 }));

  assert.throws(() => inlinedPackageNames(file), /no sources list/);
});

test("finds an inlined package through the owner's transitive dependencies", async (t) => {
  const root = await tempRoot(t);
  const directories = globFixture(root);

  assert.equal(
    findInlinedPackage(directories.get("glob") as string, "balanced-match"),
    directories.get("balanced-match")
  );
});

test("fails when an inlined package is not installed under the owner", async (t) => {
  const root = await tempRoot(t);
  const glob = globFixture(root).get("glob") as string;

  assert.throws(
    () => findInlinedPackage(glob, "lru-cache"),
    /lru-cache is inlined in .* not in its installed dependencies/
  );
});

test("skips declared dependencies that are not installed and visits shared ones once", async (t) => {
  const root = await tempRoot(t);
  const directories = installPackages(root, [
    { name: "owner", version: "1.0.0", dependencies: ["left", "right"] },
    { name: "left", version: "1.0.0", dependencies: ["shared"] },
    { name: "right", version: "1.0.0", dependencies: ["shared"] },
    { name: "shared", version: "1.0.0", dependencies: ["target"] },
    { name: "target", version: "1.0.0" }
  ]);
  const optional = join(directories.get("owner") as string, "package.json");
  const manifest = JSON.parse(readFileSync(optional, "utf8"));
  manifest.dependencies["not-installed"] = "*";
  writeFileSync(optional, JSON.stringify(manifest));

  assert.equal(
    findInlinedPackage(directories.get("owner") as string, "target"),
    directories.get("target")
  );
});

test("rejects a dependency manifest that is not an object", async (t) => {
  const root = await tempRoot(t);
  const directories = installPackages(root, [
    { name: "owner", version: "1.0.0" }
  ]);
  const owner = directories.get("owner") as string;
  writeFileSync(join(owner, "package.json"), "[]");

  assert.throws(
    () => findInlinedPackage(owner, "x"),
    /package\.json is not an object/
  );
});

test("collects one sorted notice per inlined package and owner", async (t) => {
  const root = await tempRoot(t);
  const glob = globFixture(root).get("glob") as string;
  const file = writeBundle(glob, globSources);

  const packages = collectInlinedPackages([file, file]);

  assert.deepEqual(
    packages.map(({ label, license }) => [label, license]),
    [
      [
        "@isaacs/scoped (inlined in glob@14.0.8; notice from installed @isaacs/scoped@1.1.0)",
        "UNKNOWN"
      ],
      [
        "balanced-match (inlined in glob@14.0.8; notice from installed balanced-match@4.0.4)",
        "MIT"
      ],
      [
        "brace-expansion (inlined in glob@14.0.8; notice from installed brace-expansion@5.1.2)",
        "MIT"
      ]
    ]
  );
  assert.equal(packages[1]?.text, "balanced-match license text");
});

test("names the installed copy as the notice source when the embedded release differs", async (t) => {
  const root = await tempRoot(t);
  const directories = installPackages(root, [
    {
      name: "glob",
      version: "14.0.8",
      license: "BlueOak-1.0.0",
      licenseFile: "LICENSE.md",
      dependencies: ["lru-cache"]
    },
    {
      name: "lru-cache",
      version: "11.5.4",
      license: "BlueOak-1.0.0",
      licenseFile: "LICENSE.md"
    }
  ]);
  const file = join(directories.get("glob") as string, "dist", "index.min.js");
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, `"use strict";\n`);
  writeFileSync(
    `${file}.map`,
    JSON.stringify({
      version: 3,
      sources: ["../../node_modules/lru-cache/src/index.ts"],
      sourcesContent: ["// lru-cache 11.5.3"]
    })
  );

  const [notice] = collectInlinedPackages([file]);

  assert.equal(
    notice?.label,
    "lru-cache (inlined in glob@14.0.8; notice from installed lru-cache@11.5.4)"
  );
  assert.doesNotMatch(notice?.label ?? "", /lru-cache@11\.5\.3/);
});

test("skips bundled files that inline nothing", async (t) => {
  const root = await tempRoot(t);
  const glob = globFixture(root).get("glob") as string;
  const file = writeBundle(glob, ["../../src/index.ts"]);

  assert.deepEqual(collectInlinedPackages([file]), []);
});

test("fails when an inlined package has no license file", async (t) => {
  const root = await tempRoot(t);
  const directories = installPackages(root, [
    { name: "owner", version: "1.0.0", dependencies: ["bare"] },
    { name: "bare", version: "2.0.0", license: "MIT" }
  ]);
  const file = writeBundle(directories.get("owner") as string, [
    "../node_modules/bare/index.ts"
  ]);

  assert.throws(
    () => collectInlinedPackages([file]),
    /bare has no license file/
  );
});

test("fails when a bundled file with a source map is outside node_modules", async (t) => {
  const root = await tempRoot(t);
  const file = writeBundle(root, ["../node_modules/x/index.ts"]);

  assert.throws(
    () => collectInlinedPackages([file]),
    /is not inside node_modules/
  );
});

test("renders notices in ncc's name, license, text layout", () => {
  assert.equal(
    renderNotices([
      {
        label: "a@1.0.0 (inlined in b@2.0.0)",
        license: "MIT",
        text: "Copyright A"
      },
      {
        label: "c@3.0.0 (inlined in b@2.0.0)",
        license: "ISC",
        text: "Copyright C"
      }
    ]),
    "\na@1.0.0 (inlined in b@2.0.0)\nMIT\nCopyright A\n\nc@3.0.0 (inlined in b@2.0.0)\nISC\nCopyright C\n"
  );
  assert.equal(renderNotices([]), "");
});

test("appends inlined notices to the ncc notices file", async (t) => {
  const root = await tempRoot(t);
  const glob = globFixture(root).get("glob") as string;
  const file = writeBundle(glob, globSources);
  const statsPath = join(root, "stats.json");
  const licensesPath = join(root, "third-party-licenses.txt");
  writeFileSync(
    statsPath,
    JSON.stringify({ modules: [{ nameForCondition: file }] })
  );
  writeFileSync(licensesPath, "glob\nBlueOak-1.0.0\nglob license text\n");

  assert.equal(appendInlinedLicenses(statsPath, licensesPath, root), 3);

  const notices = readFileSync(licensesPath, "utf8");
  assert.ok(
    notices.startsWith(
      "glob\nBlueOak-1.0.0\nglob license text\n\n@isaacs/scoped (inlined"
    )
  );
  assert.ok(
    notices.includes(
      "\nbalanced-match (inlined in glob@14.0.8; notice from installed balanced-match@4.0.4)\nMIT\nbalanced-match license text\n"
    )
  );
});

const cli = fileURLToPath(new URL("./licenses.ts", import.meta.url));

function runCli(
  args: string[],
  cwd: string
): { status: number | null; stderr: string } {
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", cli, ...args],
    {
      cwd,
      encoding: "utf8"
    }
  );
  return { status: result.status, stderr: result.stderr };
}

test("runs as a build step and fails without both paths", async (t) => {
  const root = await tempRoot(t);
  const glob = globFixture(root).get("glob") as string;
  const file = writeBundle(glob, globSources);
  writeFileSync(
    join(root, "stats.json"),
    JSON.stringify({ modules: [{ nameForCondition: file }] })
  );
  writeFileSync(join(root, "notices.txt"), "");

  assert.equal(runCli(["stats.json", "notices.txt"], root).status, 0);
  assert.match(
    readFileSync(join(root, "notices.txt"), "utf8"),
    /brace-expansion \(inlined in glob@14\.0\.8; notice from installed brace-expansion@5\.1\.2\)/
  );

  const missing = runCli(["stats.json"], root);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /usage: licenses\.ts/);
});
