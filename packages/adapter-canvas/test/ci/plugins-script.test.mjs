import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPTS = ["plugins.mjs", "module-entry.mjs"].map((name) => [
  name,
  fileURLToPath(new URL(`../../../../scripts/${name}`, import.meta.url))
]);

const temporaryRepositories = [];

function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * @param plugins directory name -> the `name` its package.json declares, or
 *   `null` to leave the directory without a manifest.
 * @param options.colocated directory names whose package.json sits in
 *   plugins/<name>/ instead of extensions/<name>/.
 * @param options.keywords directory name -> plugin.json keywords.
 */
function writeRepository(plugins, { colocated = [], keywords = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "radius-plugins-"));
  temporaryRepositories.push(root);

  mkdirSync(join(root, "scripts"));
  // The script resolves the repository from its own location, so exercising it
  // against a fixture means copying it, along with the siblings it imports,
  // rather than running it in place.
  for (const [name, source] of SCRIPTS) {
    copyFileSync(source, join(root, "scripts", name));
  }

  for (const [dir, packaged] of Object.entries(plugins)) {
    mkdirSync(join(root, "plugins", dir), { recursive: true });
    if (packaged === null) continue;
    const packageDir = join(
      root,
      colocated.includes(dir) ? "plugins" : "extensions",
      dir
    );
    mkdirSync(packageDir, { recursive: true });
    writeJson(join(packageDir, "package.json"), {
      name: packaged,
      version: "1.0.0",
      scripts: { "test:artifact": "echo tested" }
    });
    writeJson(join(root, "plugins", dir, "plugin.json"), {
      name: packaged,
      ...(keywords[dir] === undefined ? {} : { keywords: keywords[dir] })
    });
    writeFileSync(join(root, "plugins", dir, "README.md"), `${packaged}\n`);
  }

  return root;
}

function run(root, ...args) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [join(root, "scripts", "plugins.mjs"), ...args],
    { cwd: root, encoding: "utf8" }
  );
  return { status, stdout: stdout.trim(), stderr };
}

function env(root, ...args) {
  const result = run(root, ...args);
  expect(result.status, result.stderr).toBe(0);
  return Object.fromEntries(
    result.stdout.split("\n").map((line) => {
      const at = line.indexOf("=");
      return [line.slice(0, at), line.slice(at + 1)];
    })
  );
}

afterEach(() => {
  while (temporaryRepositories.length > 0) {
    rmSync(temporaryRepositories.pop(), { recursive: true, force: true });
  }
});

describe("scripts/plugins.mjs", () => {
  it("discovers every plugin directory in name order", () => {
    const root = writeRepository({
      radius: "radius",
      "radius-aws": "radius-aws"
    });

    expect(run(root).stdout).toBe("radius\nradius-aws");
    expect(run(root, "--json").stdout).toBe('["radius","radius-aws"]');
  });

  it("validates and deduplicates a requested workflow matrix", () => {
    const root = writeRepository({
      radius: "radius",
      "radius-aws": "radius-aws"
    });

    expect(
      run(root, "--select", '["radius-aws","radius","radius-aws"]').stdout
    ).toBe('["radius-aws","radius"]');
    expect(run(root, "--select", "").stdout).toBe('["radius","radius-aws"]');
  });

  it.each([
    ["malformed JSON", "not-json"],
    ["an empty matrix", "[]"],
    ["an unknown plugin", '["radius-gcp"]']
  ])("rejects %s as a workflow matrix", (_label, selected) => {
    const result = run(
      writeRepository({ radius: "radius" }),
      "--select",
      selected
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--select");
  });

  it("ignores a directory that is not a shippable plugin", () => {
    const root = writeRepository({ radius: "radius", scratch: null });

    expect(run(root, "--json").stdout).toBe('["radius"]');
  });

  it("builds every published ref from the plugin name", () => {
    const root = writeRepository({ "radius-aws": "radius-aws" });

    expect(
      env(
        root,
        "--env",
        "radius-aws",
        "--version",
        "2.1.0",
        "--channel",
        "edge"
      )
    ).toEqual({
      PLUGIN_NAME: "radius-aws",
      PLUGIN_DIR: "plugins/radius-aws",
      PLUGIN_EXTENSION_DIR: "extensions/radius-aws",
      PLUGIN_DIST: ".artifacts/radius-aws",
      PLUGIN_ARTIFACT: "plugin-dist-radius-aws",
      PLUGIN_SBOM_ARTIFACT: "plugin-sbom-radius-aws",
      PLUGIN_TARBALL: "radius-aws-plugin.tar.gz",
      PLUGIN_SBOM: "radius-aws-plugin.spdx.json",
      PLUGIN_CANVAS: "false",
      PLUGIN_CHANNEL_BRANCH: "releases/radius-aws/edge",
      PLUGIN_CHANNEL_TAG: "radius-aws@edge",
      PLUGIN_SOURCE_TAG: "radius-aws@2.1.0",
      PLUGIN_PINNED_BRANCH: "releases/radius-aws/v2.1.0"
    });
  });

  it("keeps release asset names static across versions", () => {
    const root = writeRepository({ radius: "radius" });
    const assets = (version) => {
      const result = env(root, "--env", "radius", "--version", version);
      return [result.PLUGIN_TARBALL, result.PLUGIN_SBOM];
    };

    expect(assets("1.2.0")).toEqual([
      "radius-plugin.tar.gz",
      "radius-plugin.spdx.json"
    ]);
    expect(assets("9.0.0")).toEqual(assets("1.2.0"));
  });

  it("emits only the names the caller asked for", () => {
    const root = writeRepository({ radius: "radius" });

    expect(Object.keys(env(root, "--env", "radius"))).toEqual([
      "PLUGIN_NAME",
      "PLUGIN_DIR",
      "PLUGIN_EXTENSION_DIR",
      "PLUGIN_DIST",
      "PLUGIN_ARTIFACT",
      "PLUGIN_SBOM_ARTIFACT",
      "PLUGIN_TARBALL",
      "PLUGIN_SBOM",
      "PLUGIN_CANVAS"
    ]);
    expect(env(root, "--env", "radius", "--channel", "edge")).toMatchObject({
      PLUGIN_CHANNEL_BRANCH: "releases/radius/edge",
      PLUGIN_CHANNEL_TAG: "radius@edge"
    });
  });

  it("finds a colocated plugin beside one in the split layout", () => {
    const root = writeRepository(
      { radius: "radius", "radius-skills": "radius-skills" },
      { colocated: ["radius-skills"] }
    );

    expect(run(root, "--json").stdout).toBe('["radius","radius-skills"]');
    expect(env(root, "--env", "radius").PLUGIN_EXTENSION_DIR).toBe(
      "extensions/radius"
    );
    expect(env(root, "--env", "radius-skills").PLUGIN_EXTENSION_DIR).toBe(
      "plugins/radius-skills"
    );
  });

  it("rejects a plugin with a package.json in both layouts", () => {
    const root = writeRepository(
      { "radius-skills": "radius-skills" },
      { colocated: ["radius-skills"] }
    );
    mkdirSync(join(root, "extensions", "radius-skills"), { recursive: true });
    writeJson(join(root, "extensions", "radius-skills", "package.json"), {
      name: "radius-skills",
      version: "1.0.0",
      scripts: { "test:artifact": "echo tested" }
    });

    const result = run(root);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "plugins/radius-skills/package.json and extensions/radius-skills/package.json both exist"
    );
  });

  it.each([
    ["a canvas keyword", ["radius", "canvas"], "true"],
    ["a padded, capitalized canvas keyword", [" Canvas "], "true"],
    ["other keywords", ["radius", "canvas-free"], "false"],
    ["no keywords", undefined, "false"]
  ])("reports PLUGIN_CANVAS for a manifest with %s", (_label, words, flag) => {
    const root = writeRepository(
      { radius: "radius" },
      words === undefined ? {} : { keywords: { radius: words } }
    );

    expect(env(root, "--env", "radius").PLUGIN_CANVAS).toBe(flag);
  });

  it("treats an unset selector as the only plugin", () => {
    const root = writeRepository({ radius: "radius" });

    expect(env(root, "--env", "").PLUGIN_NAME).toBe("radius");
  });

  it("refuses to guess once the repository ships several plugins", () => {
    const root = writeRepository({
      radius: "radius",
      "radius-aws": "radius-aws"
    });

    const result = run(root, "--env", "");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--plugin is required");
  });

  it("rejects an unknown plugin", () => {
    const result = run(writeRepository({ radius: "radius" }), "--env", "nope");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('no plugin named "nope"');
  });

  // A stable release is identified by its version, so edge is the only rolling
  // channel there is a name for.
  it.each(["nightly", "latest"])("rejects the %s channel", (channel) => {
    const result = run(
      writeRepository({ radius: "radius" }),
      "--env",
      "radius",
      "--channel",
      channel
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--channel must be one of edge");
  });

  // Every ref name is built from the directory, so a package that disagrees
  // would publish under an identity nothing else resolves.
  it("rejects a package whose name does not match its directory", () => {
    const result = run(writeRepository({ radius: "radius-canvas" }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'must be named "radius" in package.json and plugin.json'
    );
  });

  it.each([
    ["missing", undefined],
    ["empty", "  "],
    ["non-string", 7]
  ])(
    "rejects a plugin with a %s built-artifact smoke test",
    (_label, script) => {
      const root = writeRepository({ radius: "radius" });
      writeJson(join(root, "extensions", "radius", "package.json"), {
        name: "radius",
        version: "1.0.0",
        ...(script === undefined ?
          {}
        : { scripts: { "test:artifact": script } })
      });

      const result = run(root);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("must define scripts.test:artifact");
    }
  );

  it("rejects a partial plugin instead of silently skipping it", () => {
    const root = writeRepository({ radius: null });
    mkdirSync(join(root, "extensions", "radius"), { recursive: true });
    writeJson(join(root, "extensions", "radius", "package.json"), {
      name: "radius",
      version: "1.0.0"
    });

    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "needs both plugins/radius/plugin.json and extensions/radius/package.json"
    );
  });

  it("rejects a manifest with no package.json in either layout", () => {
    const root = writeRepository({ radius: null });
    writeJson(join(root, "plugins", "radius", "plugin.json"), {
      name: "radius"
    });

    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "plugins/radius/plugin.json needs a package.json in plugins/radius/ or extensions/radius/"
    );
  });

  it.each(["radius aws", "radius..aws", "radius--aws"])(
    "rejects plugin name %s, which cannot safely form every external ref",
    (name) => {
      const result = run(writeRepository({ [name]: name }));

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("not a safe plugin/ref name");
    }
  );

  it("rejects a non-SemVer version before writing it to refs or the environment", () => {
    const result = run(
      writeRepository({ radius: "radius" }),
      "--env",
      "radius",
      "--version",
      "../latest"
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--version requires SemVer");
  });

  it("fails when there is nothing to release", () => {
    const result = run(writeRepository({}));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no plugins found");
  });
});
