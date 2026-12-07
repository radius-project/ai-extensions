// Checks the built plugin in .artifacts/radius-skills, which a release
// publishes at plugins/radius-skills. Run `pnpm --filter radius-skills run
// build` first.

import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import { SOURCE, sharedFile } from "../../assemble.mjs";
import { SKILLS } from "../../layout.mjs";

const pluginDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const repoRoot = path.resolve(pluginDir, "../..");
const dist = path.join(repoRoot, ".artifacts", "radius-skills");

function filesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(file) : [file];
  });
}

const relativeFiles = (dir) =>
  filesUnder(dir)
    .map((file) => path.relative(dir, file).split(path.sep).join("/"))
    .sort();

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

const sameBytes = (left, right) =>
  readFileSync(left).equals(readFileSync(right));

beforeAll(() => {
  if (!existsSync(path.join(dist, "plugin.json")))
    throw new Error(
      `${dist} has no built plugin. Run \`pnpm --filter radius-skills run build\` first.`
    );
});

describe("the built radius-skills plugin", () => {
  it("ships the manifests, readme, license, and skills, and nothing for the Canvas", () => {
    const expected = [
      ".claude-plugin",
      "LICENSE",
      "README.md",
      "package.json",
      "plugin.json"
    ];
    if (existsSync(path.join(pluginDir, "CHANGELOG.md")))
      expected.push("CHANGELOG.md");

    expect(readdirSync(dist).sort()).toEqual([...expected, "skills"].sort());
    expect(
      sameBytes(path.join(dist, "README.md"), path.join(pluginDir, "README.md"))
    ).toBe(true);
    expect(
      sameBytes(path.join(dist, "LICENSE"), path.join(repoRoot, "LICENSE"))
    ).toBe(true);
  });

  it("names one version in both manifests and records its source commit", () => {
    const pkg = readJson(path.join(dist, "package.json"));
    const manifest = readJson(path.join(dist, "plugin.json"));
    const source = readJson(path.join(pluginDir, "plugin.json"));

    expect(Object.keys(pkg).sort()).toEqual([
      "name",
      "radiusSourceRef",
      "version"
    ]);
    expect(pkg.name).toBe("radius-skills");
    expect(pkg.radiusSourceRef).toMatch(/^[0-9a-f]{40}$/u);
    expect(manifest).toEqual({ ...source, version: pkg.version });
  });

  // Claude Code reads .claude-plugin/plugin.json; Copilot CLI and Codex read
  // the root plugin.json. Both must describe the same release.
  it("ships a Claude Code manifest equal to the root manifest without $schema", () => {
    const { $schema, ...root } = readJson(path.join(dist, "plugin.json"));

    expect($schema).toEqual(expect.any(String));
    expect(readdirSync(path.join(dist, ".claude-plugin"))).toEqual([
      "plugin.json"
    ]);
    expect(readJson(path.join(dist, ".claude-plugin", "plugin.json"))).toEqual(
      root
    );
  });

  it("has exactly the skills in layout.mjs, with no symbolic links", () => {
    expect(readdirSync(path.join(dist, "skills")).sort()).toEqual(
      Object.keys(SKILLS).sort()
    );
    for (const file of filesUnder(dist))
      expect(lstatSync(file).isSymbolicLink(), file).toBe(false);
  });

  it.each(Object.entries(SKILLS))(
    "ships %s as its source plus a byte-identical copy of each shared file",
    (skill, shared) => {
      const built = path.join(dist, "skills", skill);
      const source = path.join(SOURCE.skillsDir, skill);

      expect(relativeFiles(built)).toEqual(
        [
          ...relativeFiles(source),
          ...shared.map((file) => `scripts/${file}`)
        ].sort()
      );
      for (const file of relativeFiles(source))
        expect(
          sameBytes(path.join(built, file), path.join(source, file)),
          file
        ).toBe(true);
      for (const file of shared)
        expect(
          sameBytes(
            path.join(built, "scripts", file),
            sharedFile(SOURCE, file)
          ),
          file
        ).toBe(true);
    }
  );

  // gh skill and npx skills copy one skill folder at a time and install no
  // npm packages, so each script must load from that copy alone. Without
  // arguments, tools, or a network, a script may refuse to run.
  it.each(Object.keys(SKILLS))(
    "loads every %s script from a lone copy of the skill",
    (skill) => {
      const root = mkdtempSync(path.join(tmpdir(), "radius-skill-alone-"));
      try {
        const alone = path.join(root, skill);
        cpSync(path.join(dist, "skills", skill), alone, { recursive: true });
        const home = path.join(root, "home");
        const bin = path.join(root, "bin");
        mkdirSync(home);
        mkdirSync(bin);
        const env = Object.fromEntries(
          Object.entries(process.env).filter(
            ([name]) =>
              !["PATH", "RADIUS_RAD_BINARY", "BICEP"].includes(
                name.toUpperCase()
              )
          )
        );
        const scripts = filesUnder(path.join(alone, "scripts")).filter((file) =>
          file.endsWith(".mjs")
        );

        expect(scripts.length).toBeGreaterThan(0);
        for (const script of scripts) {
          const result = spawnSync(process.execPath, [script], {
            cwd: root,
            encoding: "utf8",
            timeout: 20_000,
            env: { ...env, PATH: bin, HOME: home, USERPROFILE: home }
          });
          expect(result.error, script).toBeUndefined();
          expect(result.stderr, script).not.toMatch(
            /ERR_MODULE_NOT_FOUND|Cannot find module|does not provide an export named/u
          );
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );
});
