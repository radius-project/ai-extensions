// assemble.mjs: the copy step that makes each skill folder run on its own, and
// the checks that refuse a folder that would not.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  assemble,
  assembleSkills,
  checkSkillFolder,
  sharedFile,
  SOURCE
} from "../assemble.mjs";
import { SKILLS } from "../layout.mjs";

let root;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function write(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

// A source with one skill, alpha, whose script imports the shared helper.
function source({ layout = { alpha: ["helper.mjs"] }, script } = {}) {
  root = mkdtempSync(path.join(tmpdir(), "radius-skills-assemble-"));
  const skillsDir = path.join(root, "skills");
  const sharedDir = path.join(root, "shared");
  write(path.join(skillsDir, "alpha", "SKILL.md"), "# Alpha\n");
  write(
    path.join(skillsDir, "alpha", "scripts", "alpha.mjs"),
    script ??
      'import fs from "node:fs";\nimport { help } from "./helper.mjs";\nhelp(fs);\n'
  );
  write(path.join(sharedDir, "helper.mjs"), "export const help = () => {};\n");
  return { skillsDir, sharedDir, layout };
}

const out = () => path.join(root, "out");

describe("assemble", () => {
  it("copies each skill and its shared files into a folder that runs alone", () => {
    const src = source();

    expect(assemble(src, out())).toEqual(["alpha"]);
    expect(readdirSync(path.join(out(), "alpha", "scripts")).sort()).toEqual([
      "alpha.mjs",
      "helper.mjs"
    ]);
    expect(
      readFileSync(path.join(out(), "alpha", "scripts", "helper.mjs"), "utf8")
    ).toBe(readFileSync(path.join(src.sharedDir, "helper.mjs"), "utf8"));
    expect(checkSkillFolder(path.join(out(), "alpha"))).toEqual([]);
  });

  it("copies a shared file that lives outside shared/ from its mapped path", () => {
    const src = source({
      layout: { alpha: ["helper.mjs", "rules.mjs"] },
      script: 'import "./helper.mjs";\nimport "./rules.mjs";\n'
    });
    const rules = path.join(root, "elsewhere", "rules.mjs");
    write(rules, "export const rule = 1;\n");
    src.files = { "rules.mjs": rules };

    assemble(src, out());

    expect(
      readFileSync(path.join(out(), "alpha", "scripts", "rules.mjs"), "utf8")
    ).toBe("export const rule = 1;\n");
    expect(checkSkillFolder(path.join(out(), "alpha"))).toEqual([]);
  });

  it("replaces a skill folder that an earlier build left", () => {
    const src = source();
    write(path.join(out(), "alpha", "stale.md"), "old\n");

    assemble(src, out());

    expect(existsSync(path.join(out(), "alpha", "stale.md"))).toBe(false);
  });

  it("refuses a skill file with the name of a shared file", () => {
    const src = source();
    write(path.join(src.skillsDir, "alpha", "scripts", "helper.mjs"), "\n");

    expect(() => assemble(src, out())).toThrow(
      "alpha/scripts/helper.mjs has the name of a shared file"
    );
    expect(existsSync(out())).toBe(false);
  });

  it("refuses a shared file that is not in shared/", () => {
    const src = source({ layout: { alpha: ["helper.mjs", "absent.mjs"] } });

    expect(() => assemble(src, out())).toThrow(
      "layout.mjs gives alpha the shared file absent.mjs"
    );
  });

  it("refuses a skill folder that layout.mjs does not list", () => {
    const src = source();
    write(path.join(src.skillsDir, "gamma", "SKILL.md"), "\n");

    expect(() => assemble(src, out())).toThrow(
      "Not in layout.mjs: gamma. Missing: none."
    );
  });

  it("refuses a listed skill without a folder", () => {
    const src = source({ layout: { alpha: ["helper.mjs"], beta: [] } });

    expect(() => assemble(src, out())).toThrow(
      "Not in layout.mjs: none. Missing: beta."
    );
  });

  it("refuses a symbolic link in a skill", () => {
    const src = source();
    symlinkSync(
      src.sharedDir,
      path.join(src.skillsDir, "alpha", "linked"),
      "junction"
    );

    expect(() => assemble(src, out())).toThrow("alpha contains symbolic links");
  });

  it.each([
    [
      "an npm package",
      'import yaml from "yaml";\n',
      'scripts/alpha.mjs imports "yaml", which is not a node: built-in or a relative file'
    ],
    [
      "a relative file that is missing",
      'import { x } from "./missing.mjs";\n',
      'scripts/alpha.mjs imports "./missing.mjs", which is not a file in the skill folder'
    ],
    [
      "a file outside the skill folder",
      'export { help } from "../../../shared/helper.mjs";\n',
      'scripts/alpha.mjs imports "../../../shared/helper.mjs", which is not a file in the skill folder'
    ],
    [
      "a missing file through a dynamic import",
      'await import("./later.mjs");\n',
      'scripts/alpha.mjs imports "./later.mjs", which is not a file in the skill folder'
    ]
  ])("refuses a script that imports %s", (_name, script, problem) => {
    const src = source({ script });

    expect(() => assemble(src, out())).toThrow(problem);
  });
});

describe("checkSkillFolder", () => {
  it("reports a symbolic link, which installers do not copy", () => {
    const src = source({ script: "export {};\n" });
    symlinkSync(
      src.sharedDir,
      path.join(src.skillsDir, "alpha", "linked"),
      "junction"
    );

    expect(checkSkillFolder(path.join(src.skillsDir, "alpha"))).toEqual([
      "linked is a symbolic link"
    ]);
  });
});

describe("assembleSkills", () => {
  it("assembles this plugin's skills into self-contained folders", () => {
    root = mkdtempSync(path.join(tmpdir(), "radius-skills-assemble-"));

    const skills = assembleSkills(out());

    expect(skills).toEqual(Object.keys(SKILLS));
    for (const [skill, shared] of Object.entries(SKILLS)) {
      expect(checkSkillFolder(path.join(out(), skill))).toEqual([]);
      for (const file of shared)
        expect(
          readFileSync(path.join(out(), skill, "scripts", file), "utf8")
        ).toBe(readFileSync(sharedFile(SOURCE, file), "utf8"));
    }
  });
});
