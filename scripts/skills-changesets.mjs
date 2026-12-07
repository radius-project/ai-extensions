// Fails a pull request that changes the modeling skill sources without a
// changeset for each plugin that ships them. The radius-skills plugin and the
// Canvas plugin, radius, both ship the skills in plugins/radius-skills/skills/
// with the files in plugins/radius-skills/shared/ and the Radius rules in
// packages/core/src/modeling/radius-rules.mjs, which layout.mjs assigns and
// assemble.mjs copies into each skill folder. A change to any of them
// changes the shipped skills, so it must release both plugins. Otherwise one
// plugin ships the change and the other does not, and the next radius release
// fails its skill parity check.
//
// Usage:
//   node scripts/skills-changesets.mjs --base <revision> --head <revision>
//
// Compares <head> with its merge base with <base>, the way a pull request
// diff does. Counts only the changesets that the pull request adds. Git runs in
// the current directory, and reads the head commit as data: nothing from it is
// checked out or run, so a pull_request_target job can run this safely.

import { spawnSync } from "node:child_process";
import { posix } from "node:path";

import { SHARED_ELSEWHERE } from "../plugins/radius-skills/layout.mjs";

const PLUGIN_DIR = "plugins/radius-skills";
const SKILL_DIRECTORIES = [`${PLUGIN_DIR}/skills/`, `${PLUGIN_DIR}/shared/`];
const SKILL_FILES = [
  `${PLUGIN_DIR}/layout.mjs`,
  `${PLUGIN_DIR}/assemble.mjs`,
  ...Object.values(SHARED_ELSEWHERE).map((file) => posix.join(PLUGIN_DIR, file))
];
const REQUIRED_PACKAGES = ["radius-skills", "radius"];
const CHANGESET_DIR = ".changeset/";
// One `"name": bump` line of changeset frontmatter. Quotes are optional YAML.
const RELEASE_LINE = /^\s*(["']?)([^"'\s:]+)\1\s*:\s*(major|minor|patch)\s*$/;

class Failure extends Error {}

function fail(message) {
  throw new Failure(message);
}

function option(args, name) {
  const index = args.indexOf(name);
  const value = index === -1 ? undefined : args[index + 1];
  if (value === undefined || value === "" || value.startsWith("--")) {
    fail(`${name} requires a revision`);
  }
  return value;
}

function git(args) {
  const result = spawnSync("git", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024
  });
  if (result.error) fail(`git could not run: ${result.error.message}`);
  if (result.status !== 0) {
    fail(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

function commit(revision) {
  return git([
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${revision}^{commit}`
  ]).trim();
}

/** The paths that `head` changes since its merge base with `base`. */
function changedFiles(base, head, { diffFilter, paths = [] } = {}) {
  return git([
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    ...(diffFilter === undefined ? [] : [`--diff-filter=${diffFilter}`]),
    `${base}...${head}`,
    "--",
    ...paths
  ])
    .split("\0")
    .filter(Boolean);
}

/** The package names that a changeset releases, read from its frontmatter. */
function releasedPackages(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return [];
  const end = lines.findIndex(
    (line, index) => index > 0 && line.trim() === "---"
  );
  if (end === -1) return [];
  return lines
    .slice(1, end)
    .map((line) => RELEASE_LINE.exec(line)?.[2])
    .filter((name) => name !== undefined);
}

function main(args) {
  const base = commit(option(args, "--base"));
  const head = commit(option(args, "--head"));

  const skillChanges = changedFiles(base, head).filter(
    (path) =>
      SKILL_FILES.includes(path) ||
      SKILL_DIRECTORIES.some((directory) => path.startsWith(directory))
  );
  if (skillChanges.length === 0) {
    console.log("this pull request does not change the modeling skills");
    return;
  }

  const released = new Set(
    changedFiles(base, head, { diffFilter: "A", paths: [CHANGESET_DIR] })
      .filter((path) => path.endsWith(".md") && !path.endsWith("/README.md"))
      .flatMap((path) =>
        releasedPackages(git(["cat-file", "blob", `${head}:${path}`]))
      )
  );
  const missing = REQUIRED_PACKAGES.filter((name) => !released.has(name));
  if (missing.length > 0) {
    fail(
      `this pull request changes the modeling skills, which ship in both ${REQUIRED_PACKAGES.join(" and ")}, ` +
        `but adds no changeset for ${missing.join(" or ")}. ` +
        "Run `pnpm changeset` and select both plugins.\n" +
        `changed:\n- ${skillChanges.join("\n- ")}`
    );
  }
  console.log(
    `this pull request changes the modeling skills and adds changesets for ${REQUIRED_PACKAGES.join(" and ")}`
  );
}

try {
  main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof Failure)) throw error;
  console.error(`error: ${error.message}`);
  process.exitCode = 1;
}
