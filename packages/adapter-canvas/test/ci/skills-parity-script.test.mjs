import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { SKILLS } from "../../../../plugins/radius-skills/layout.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const SCRIPT = join(REPO_ROOT, "scripts", "skills-parity.mjs");
const MODELING_SKILLS = Object.keys(SKILLS);
const roots = [];

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop(), { recursive: true, force: true });
  }
});

function scratch() {
  const artifacts = join(REPO_ROOT, ".artifacts");
  mkdirSync(artifacts, { recursive: true });
  const root = mkdtempSync(join(artifacts, "radius-skills-parity-"));
  roots.push(root);
  return root;
}

function writeFiles(root, files) {
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  }
}

/** One SKILL.md and one script for each modeling skill. */
function skillFiles(prefix = "") {
  return Object.fromEntries(
    MODELING_SKILLS.flatMap((skill) => [
      [`${prefix}${skill}/SKILL.md`, `# ${skill}\n`],
      [`${prefix}${skill}/scripts/common.mjs`, "export {};\n"]
    ])
  );
}

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

/** A repository whose one commit publishes the files at plugins/radius-skills/skills/. */
function release(files) {
  const root = scratch();
  git(root, "init", "--quiet");
  git(root, "config", "user.name", "Release Test");
  git(root, "config", "user.email", "release@example.invalid");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "config", "tag.gpgsign", "false");
  writeFiles(root, skillFiles("plugins/radius-skills/skills/"));
  writeFiles(root, files);
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", "release");
  git(root, "tag", "radius-skills@1.0.0");
  return root;
}

function run(cwd, ...args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    encoding: "utf8"
  });
  return {
    status: result.status,
    stdout: result.stdout.trim(),
    stderr: result.stderr
  };
}

describe("scripts/skills-parity.mjs", () => {
  describe("against a built skills directory", () => {
    function directories(bundleExtra = {}, referenceExtra = {}) {
      const root = scratch();
      writeFiles(root, skillFiles("bundle/"));
      writeFiles(root, skillFiles("reference/"));
      writeFiles(root, bundleExtra);
      writeFiles(root, referenceExtra);
      return root;
    }

    it("accepts the same modeling skills and ignores Canvas-only skills", () => {
      const root = directories({
        "bundle/radius-deploy/SKILL.md": "# Deploy\n"
      });

      const result = run(
        root,
        "--bundle",
        "bundle",
        "--reference",
        "reference"
      );

      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(MODELING_SKILLS.join(", "));
    });

    it("reports every file that differs or is on one side only", () => {
      const [first, second] = MODELING_SKILLS;
      const root = directories(
        {
          [`bundle/${first}/SKILL.md`]: "# changed\n",
          [`bundle/${first}/scripts/extra.mjs`]: "export {};\n"
        },
        { [`reference/${second}/references/notes.md`]: "notes\n" }
      );

      const result = run(
        root,
        "--bundle",
        "bundle",
        "--reference",
        "reference"
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "the bundled modeling skills do not match reference"
      );
      expect(result.stderr).toContain(`${first}/SKILL.md differs`);
      expect(result.stderr).toContain(
        `${first}/scripts/extra.mjs is only in the bundle`
      );
      expect(result.stderr).toContain(
        `${second}/references/notes.md is only in the reference`
      );
    });

    it("fails when the reference is missing", () => {
      const root = directories();

      const result = run(root, "--bundle", "bundle", "--reference", "absent");

      expect(result.status).toBe(1);
      for (const skill of MODELING_SKILLS) {
        expect(result.stderr).toContain(
          `${skill} is missing from the reference`
        );
      }
    });

    it("fails when the bundle lacks a modeling skill", () => {
      const root = directories();
      rmSync(join(root, "bundle", MODELING_SKILLS[0]), { recursive: true });

      const result = run(
        root,
        "--bundle",
        "bundle",
        "--reference",
        "reference"
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `${MODELING_SKILLS[0]} is missing from the bundle`
      );
    });
  });

  describe("against a radius-skills release commit", () => {
    function bundle(root, extra = {}) {
      writeFiles(root, skillFiles("bundle/"));
      writeFiles(root, extra);
      return join(root, "bundle");
    }

    it("accepts a bundle that matches the tree at the release tag", () => {
      const root = release({});

      const result = run(
        root,
        "--bundle",
        bundle(root),
        "--ref",
        "radius-skills@1.0.0"
      );

      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
    });

    it("reports a file that differs from the released tree", () => {
      const [skill] = MODELING_SKILLS;
      const root = release({
        [`plugins/radius-skills/skills/${skill}/SKILL.md`]: "# released\n"
      });

      const result = run(
        root,
        "--bundle",
        bundle(root),
        "--ref",
        git(root, "rev-parse", "HEAD")
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${skill}/SKILL.md differs`);
    });

    it("fails when the release tag does not exist", () => {
      const root = release({});

      const result = run(
        root,
        "--bundle",
        bundle(root),
        "--ref",
        "radius-skills@9.9.9"
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("radius-skills@9.9.9 is not a commit");
    });
  });

  it.each([
    [["--reference", "a", "--ref", "b"], "--bundle is required"],
    [
      ["--bundle", "a", "--reference", "a", "--ref", "b"],
      "pass exactly one of --reference and --ref"
    ],
    [["--bundle", "a"], "pass exactly one of --reference and --ref"],
    [["--bundle", "--ref", "b"], "--bundle requires a value"]
  ])("rejects the arguments %j", (args, message) => {
    const result = run(scratch(), ...args);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });
});

describe("the release workflow's skill parity check", () => {
  const steps = parseYaml(
    readFileSync(join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8")
  ).jobs.publish.steps;
  const index = (name) => steps.findIndex((step) => step.name === name);

  it("runs for a Canvas plugin before any ref is created", () => {
    const download =
      steps[
        index("Download the radius-skills build for the skill parity check")
      ];
    const check =
      steps[index("Check the bundled modeling skills match radius-skills")];

    expect(download.with.name).toBe("plugin-dist-radius-skills");
    expect(download.if).toContain("env.PLUGIN_CANVAS == 'true'");
    expect(download.if).toContain(
      "contains(fromJSON(needs.release-state.outputs.plugins), 'radius-skills')"
    );
    expect(check.if).toBe("env.PLUGIN_CANVAS == 'true'");
    expect(check.run).toContain(
      'node scripts/skills-parity.mjs --bundle "$PLUGIN_DIST/skills"'
    );
    expect(check.run).toContain(
      '--reference "$RUNNER_TEMP/radius-skills-dist/skills"'
    );
    expect(check.run).toContain("verified-git.mjs verify-tag");
    expect(check.run).toContain('--name "radius-skills@${skills_version}"');
    expect(
      index("Check the bundled modeling skills match radius-skills")
    ).toBeLessThan(index("Publish the install branch and the GitHub release"));
  });
});
