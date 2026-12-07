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

const REPO_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const SCRIPT = join(REPO_ROOT, "scripts", "skills-changesets.mjs");
const roots = [];

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop(), { recursive: true, force: true });
  }
});

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

function commit(root, files, message) {
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  }
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", message);
  return git(root, "rev-parse", "HEAD");
}

const changeset = (...releases) =>
  `---\n${releases.join("\n")}\n---\n\nChange the skills.\n`;

/**
 * A repository whose main branch holds the skill sources, with `head` checked
 * out on a branch from it. Returns the base and head commits.
 */
function pullRequest(files, { mainFiles } = {}) {
  const artifacts = join(REPO_ROOT, ".artifacts");
  mkdirSync(artifacts, { recursive: true });
  const root = mkdtempSync(join(artifacts, "radius-skills-changesets-"));
  roots.push(root);
  git(root, "init", "--quiet", "--initial-branch", "main");
  git(root, "config", "user.name", "Changeset Test");
  git(root, "config", "user.email", "changeset@example.invalid");
  git(root, "config", "commit.gpgsign", "false");
  commit(
    root,
    {
      ".changeset/README.md": "# Changesets\n",
      ".changeset/earlier.md": changeset('"radius": patch'),
      "plugins/radius-skills/skills/radius-app-model/SKILL.md": "# Model\n",
      "plugins/radius-skills/shared/common.mjs": "export {};\n",
      "plugins/radius-skills/layout.mjs": "export const SKILLS = {};\n",
      "plugins/radius-skills/assemble.mjs": "export {};\n",
      "packages/core/src/modeling/radius-rules.mjs": "export {};\n",
      "plugins/radius-skills/README.md": "# radius-skills\n"
    },
    "base"
  );
  git(root, "switch", "--quiet", "-c", "feature");
  const head = commit(root, files, "change");
  git(root, "switch", "--quiet", "main");
  const base =
    mainFiles === undefined ?
      git(root, "rev-parse", "HEAD")
    : commit(root, mainFiles, "main moves on");
  return { root, base, head };
}

function run({ root, base, head }) {
  const result = spawnSync(
    process.execPath,
    [SCRIPT, "--base", base, "--head", head],
    { cwd: root, encoding: "utf8" }
  );
  return {
    status: result.status,
    stdout: result.stdout.trim(),
    stderr: result.stderr
  };
}

describe("scripts/skills-changesets.mjs", () => {
  it("passes a pull request that does not change the skill sources", () => {
    const result = run(
      pullRequest({ "plugins/radius-skills/README.md": "# Changed\n" })
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(
      "this pull request does not change the modeling skills"
    );
  });

  it.each([
    [
      "two changesets",
      {
        ".changeset/skills.md": changeset('"radius-skills": minor'),
        ".changeset/canvas.md": changeset('"radius": patch')
      }
    ],
    [
      "one changeset with unquoted names",
      {
        ".changeset/both.md": changeset("radius-skills: patch", "radius: patch")
      }
    ]
  ])("passes a skill change with %s for both plugins", (_label, changesets) => {
    const result = run(
      pullRequest({
        "plugins/radius-skills/skills/radius-app-model/SKILL.md": "# New\n",
        ...changesets
      })
    );

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it.each([
    [
      "a skill",
      "plugins/radius-skills/skills/radius-app-plan/SKILL.md",
      '"radius-skills": patch',
      "radius"
    ],
    [
      "a shared file",
      "plugins/radius-skills/shared/common.mjs",
      '"radius": patch',
      "radius-skills"
    ],
    [
      "the skill layout",
      "plugins/radius-skills/layout.mjs",
      '"radius-skills": patch',
      "radius"
    ],
    [
      "the skill assembler",
      "plugins/radius-skills/assemble.mjs",
      '"radius": patch',
      "radius-skills"
    ],
    [
      "the shared Radius rules",
      "packages/core/src/modeling/radius-rules.mjs",
      '"radius-skills": patch',
      "radius"
    ]
  ])(
    "fails when a change to %s lacks a changeset for one plugin",
    (_label, path, release, missing) => {
      const result = run(
        pullRequest({
          [path]: "changed\n",
          ".changeset/one.md": changeset(release)
        })
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `adds no changeset for ${missing}. Run \`pnpm changeset\``
      );
      expect(result.stderr).toContain(`- ${path}`);
    }
  );

  // A changeset already on main belongs to an earlier pull request.
  it("does not count a changeset that the pull request only edits", () => {
    const result = run(
      pullRequest({
        "plugins/radius-skills/shared/common.mjs": "changed\n",
        ".changeset/earlier.md": changeset('"radius": minor'),
        ".changeset/skills.md": changeset('"radius-skills": patch')
      })
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("adds no changeset for radius.");
  });

  it("compares with the merge base, not with a main branch that moved on", () => {
    const result = run(
      pullRequest(
        { "plugins/radius-skills/README.md": "# Changed\n" },
        {
          mainFiles: {
            "plugins/radius-skills/skills/radius-app-model/SKILL.md": "# Main\n"
          }
        }
      )
    );

    expect(result.status).toBe(0);
  });

  it("fails on a revision that is not a commit", () => {
    const pull = pullRequest({ "plugins/radius-skills/README.md": "# New\n" });

    const result = run({ ...pull, head: "missing-branch" });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("git rev-parse");
  });
});

describe("the changesets workflow's modeling skill rule", () => {
  const workflow = parseYaml(
    readFileSync(
      join(REPO_ROOT, ".github", "workflows", "changesets.yml"),
      "utf8"
    )
  );
  const job = workflow.jobs["modeling-skills"];

  it("runs the base branch's script on the pull request's commits without running them", () => {
    const checkout = job.steps.find((step) => step.name === "Check out repo");
    const rule = job.steps.at(-1);

    expect(job.permissions).toEqual({ contents: "read" });
    expect(job.if).not.toContain("pr:no-changeset");
    expect(checkout.with).toEqual({
      "fetch-depth": 0,
      "persist-credentials": false
    });
    expect(rule.env).toEqual({
      BASE_SHA: "${{ github.event.pull_request.base.sha }}",
      HEAD_SHA: "${{ github.event.pull_request.head.sha }}"
    });
    expect(rule.run).toBe(
      'node scripts/skills-changesets.mjs --base "$BASE_SHA" --head "$HEAD_SHA"'
    );
  });
});
