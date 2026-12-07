// Assembles the Radius modeling skills into skill folders that each run on
// their own. A skill folder gets a real copy of every shared file that
// layout.mjs lists for it, because installers copy one skill folder at a time
// and never install npm dependencies. The plugin build and the Canvas build
// both call assembleSkills, so both ship the same bytes.

import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SHARED_ELSEWHERE, SKILLS } from "./layout.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));

// The source that assembleSkills reads. `files` maps a shared file that does
// not live in shared/ to its path.
export const SOURCE = {
  skillsDir: path.join(root, "skills"),
  sharedDir: path.join(root, "shared"),
  layout: SKILLS,
  files: Object.fromEntries(
    Object.entries(SHARED_ELSEWHERE).map(([name, file]) => [
      name,
      path.join(root, file)
    ])
  )
};

/** The path of the shared file `name` in `source`. */
export function sharedFile(source, name) {
  return source.files?.[name] ?? path.join(source.sharedDir, name);
}

// Static and dynamic imports with a string literal, and `export ... from`.
const IMPORT =
  /\b(?:import|export)\s+(?:[\w*{}\s,$]+\s+from\s+)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;

/** Every path under `dir`, files and folders, without following links. */
function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? [file, ...walk(file)] : [file];
  });
}

/**
 * The problems that stop the skill folder `dir` from running on its own: a
 * symbolic link, a script that imports anything other than a `node:` built-in
 * or a relative file, or a relative import that does not resolve to a file in
 * the same folder. An empty list means the folder is self-contained.
 */
export function checkSkillFolder(dir) {
  const problems = [];

  for (const file of walk(dir)) {
    const relative = path.relative(dir, file).split(path.sep).join("/");

    if (lstatSync(file).isSymbolicLink()) {
      problems.push(`${relative} is a symbolic link`);
      continue;
    }

    if (!file.endsWith(".mjs")) continue;

    for (const match of readFileSync(file, "utf8").matchAll(IMPORT)) {
      const specifier = match[1] ?? match[2];

      if (specifier.startsWith("node:")) continue;

      if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
        problems.push(
          `${relative} imports "${specifier}", which is not a node: built-in or a relative file`
        );
        continue;
      }
      const target = path.resolve(path.dirname(file), specifier);
      const inside = path.relative(dir, target);

      if (
        inside.startsWith("..") ||
        path.isAbsolute(inside) ||
        !existsSync(target) ||
        !lstatSync(target).isFile()
      )
        problems.push(
          `${relative} imports "${specifier}", which is not a file in the skill folder`
        );
    }
  }

  return problems;
}

/**
 * Assembles the skills of `source` into `outDir`, one folder each, and returns
 * their names. Replaces a folder that is already there. Checks the whole
 * source before it writes anything, and throws when the source does not match
 * its layout or an assembled folder is not self-contained.
 */
export function assemble(source, outDir) {
  const { skillsDir, layout } = source;
  const listed = Object.keys(layout);
  const found = readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  const unlisted = found.filter((name) => !listed.includes(name));
  const missing = listed.filter((name) => !found.includes(name));

  if (unlisted.length > 0 || missing.length > 0)
    throw new Error(
      `The skills in ${skillsDir} do not match layout.mjs. Not in layout.mjs: ${unlisted.join(", ") || "none"}. Missing: ${missing.join(", ") || "none"}.`
    );
  for (const [skill, sharedFiles] of Object.entries(layout)) {
    const from = path.join(skillsDir, skill);
    const links = walk(from).filter((file) => lstatSync(file).isSymbolicLink());

    if (links.length > 0)
      throw new Error(
        `${skill} contains symbolic links, which installers do not copy: ${links.join(", ")}`
      );

    for (const file of sharedFiles) {
      if (existsSync(path.join(from, "scripts", file)))
        throw new Error(
          `${skill}/scripts/${file} has the name of a shared file, so the shared copy would replace it. Rename the skill's file.`
        );

      if (!existsSync(sharedFile(source, file)))
        throw new Error(
          `layout.mjs gives ${skill} the shared file ${file}, which is not at ${sharedFile(source, file)}.`
        );
    }
  }
  mkdirSync(outDir, { recursive: true });

  for (const [skill, sharedFiles] of Object.entries(layout)) {
    const to = path.join(outDir, skill);

    rmSync(to, { recursive: true, force: true });
    cpSync(path.join(skillsDir, skill), to, { recursive: true });
    mkdirSync(path.join(to, "scripts"), { recursive: true });

    for (const file of sharedFiles)
      copyFileSync(sharedFile(source, file), path.join(to, "scripts", file));
    const problems = checkSkillFolder(to);

    if (problems.length > 0)
      throw new Error(
        `The assembled ${skill} skill cannot run on its own:\n- ${problems.join("\n- ")}`
      );
  }

  return listed;
}

/** Assembles this plugin's skills into `outDir`, one folder each. */
export function assembleSkills(outDir) {
  return assemble(SOURCE, outDir);
}
