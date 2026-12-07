// Checks that a built Canvas bundle ships the same modeling skills as the
// radius-skills plugin. Both builds assemble these skills from
// plugins/radius-skills, so a difference means that the two releases do not
// come from the same skill source.
//
// The modeling skills are the keys of plugins/radius-skills/layout.mjs. The
// check compares the files in each skill folder byte for byte. It ignores file
// modes, because a downloaded build artifact does not keep them.
//
// Usage:
//   node scripts/skills-parity.mjs --bundle <skills-dir> --reference <skills-dir>
//         Compares with the skills/ folder of another build, such as the
//         radius-skills build artifact of the same release run.
//   node scripts/skills-parity.mjs --bundle <skills-dir> --ref <git-revision>
//         Compares with plugins/radius-skills/skills/ in the tree of a
//         radius-skills release commit, such as the radius-skills@<version>
//         tag. Git runs in the current directory.
//
// Only Node built-ins and git are used, so a release job runs this without
// installing dependencies.

import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { SKILLS } from "../plugins/radius-skills/layout.mjs";

// A release publishes the radius-skills build at plugins/radius-skills/.
const PUBLISHED_SKILLS = "plugins/radius-skills/skills";
const REGULAR_MODES = new Set(["100644", "100755"]);

class Failure extends Error {}

function fail(message) {
  throw new Failure(message);
}

function option(args, name) {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value === "" || value.startsWith("--")) {
    fail(`${name} requires a value`);
  }
  return value;
}

/** Every regular file under `dir`, keyed by its path relative to `root`. */
function readFolder(root, dir, files) {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    const stats = lstatSync(join(root, path));
    if (stats.isDirectory()) {
      readFolder(root, path, files);
    } else if (stats.isFile()) {
      files.set(path, readFileSync(join(root, path)));
    } else {
      fail(`${join(root, path)} is not a regular file`);
    }
  }
}

/** The files of each modeling skill in a built skills/ directory. */
function readDirectory(root, skills) {
  const files = new Map();
  const missing = [];
  for (const skill of skills) {
    const stats = lstatSync(join(root, skill), { throwIfNoEntry: false });
    if (!stats?.isDirectory()) {
      missing.push(skill);
      continue;
    }
    readFolder(root, skill, files);
  }
  return { files, missing };
}

function git(args, label) {
  const result = spawnSync("git", args, { maxBuffer: 64 * 1024 * 1024 });
  if (result.error) fail(`git could not run: ${result.error.message}`);
  if (result.status !== 0) {
    fail(`${label}: ${result.stderr.toString("utf8").trim()}`);
  }
  return result.stdout;
}

/** The files of each modeling skill in the tree of a radius-skills release. */
function readRevision(revision, skills) {
  const commit = git(
    ["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`],
    `${revision} is not a commit`
  )
    .toString("utf8")
    .trim();
  const files = new Map();
  const missing = [];
  for (const skill of skills) {
    const prefix = `${PUBLISHED_SKILLS}/${skill}/`;
    const listing = git(
      ["ls-tree", "-r", "-z", "--full-tree", commit, "--", prefix],
      `cannot list ${prefix} in ${revision}`
    )
      .toString("utf8")
      .split("\0")
      .filter(Boolean);
    if (listing.length === 0) missing.push(skill);
    for (const line of listing) {
      const tab = line.indexOf("\t");
      const [mode, type, sha] = line.slice(0, tab).split(" ");
      const path = line.slice(tab + 1);
      if (type !== "blob" || !REGULAR_MODES.has(mode)) {
        fail(`${path} in ${revision} is not a regular file`);
      }
      files.set(
        path.slice(PUBLISHED_SKILLS.length + 1),
        git(["cat-file", "blob", sha], `cannot read ${path} in ${revision}`)
      );
    }
  }
  return { files, missing };
}

/** Every difference between two sets of skill files, sorted by path. */
function compareSkills(bundle, reference) {
  const differences = [
    ...bundle.missing.map((skill) => `${skill} is missing from the bundle`),
    ...reference.missing.map(
      (skill) => `${skill} is missing from the reference`
    )
  ];
  const paths = [
    ...new Set([...bundle.files.keys(), ...reference.files.keys()])
  ].sort();
  for (const path of paths) {
    const ours = bundle.files.get(path);
    const theirs = reference.files.get(path);
    if (theirs === undefined) {
      differences.push(`${path} is only in the bundle`);
    } else if (ours === undefined) {
      differences.push(`${path} is only in the reference`);
    } else if (!ours.equals(theirs)) {
      differences.push(`${path} differs`);
    }
  }
  return differences;
}

function main(args) {
  const bundleDir = option(args, "--bundle");
  const referenceDir = option(args, "--reference");
  const revision = option(args, "--ref");
  if (bundleDir === undefined) fail("--bundle is required");
  if ((referenceDir === undefined) === (revision === undefined)) {
    fail("pass exactly one of --reference and --ref");
  }

  const skills = Object.keys(SKILLS);
  const reference =
    referenceDir === undefined ?
      readRevision(revision, skills)
    : readDirectory(referenceDir, skills);
  const differences = compareSkills(
    readDirectory(bundleDir, skills),
    reference
  );
  if (differences.length > 0) {
    fail(
      `the bundled modeling skills do not match ${referenceDir ?? revision}:\n- ${differences.join("\n- ")}`
    );
  }
  console.log(
    `${skills.join(", ")} match ${referenceDir ?? revision} byte for byte`
  );
}

try {
  main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof Failure)) throw error;
  console.error(`error: ${error.message}`);
  process.exitCode = 1;
}
