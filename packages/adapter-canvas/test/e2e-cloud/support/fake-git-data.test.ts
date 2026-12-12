import { describe, expect, it } from "vitest";
import { FakeGitData } from "./fake-git-data.js";

const REPO = "octo-cat/fixture";
const API = `repos/${REPO}/git`;

function world() {
  const git = new FakeGitData(REPO);
  const readme = {
    path: "README.md",
    mode: "100644",
    type: "blob" as const,
    sha: git.newSha()
  };
  const model = git.addTree([]);
  const root = git.addTree([
    readme,
    { path: ".radius", mode: "040000", type: "tree", sha: model }
  ]);
  const head = git.addCommit(root, []);
  git.branches.set("main", head);
  return { git, readme, root, head, model };
}

const body = (result: { stdout: string }) =>
  JSON.parse(result.stdout) as { sha: string };

describe("FakeGitData", () => {
  it("overwrites the base tree's entry at a path and keeps the others", async () => {
    const { git, readme, root } = world();
    const other = git.addTree([]);
    const result = await git.runGh([
      "api",
      "--method",
      "POST",
      `${API}/trees`,
      "-f",
      `base_tree=${root}`,
      "-f",
      "tree[][path]=.radius",
      "-f",
      "tree[][mode]=040000",
      "-f",
      "tree[][type]=tree",
      "-f",
      `tree[][sha]=${other}`
    ]);
    expect(result.code).toBe(0);
    expect(git.trees.get(body(result).sha)).toEqual([
      readme,
      { path: ".radius", mode: "040000", type: "tree", sha: other }
    ]);
  });

  it.each([
    ["an unknown base tree", ["-f", `base_tree=${"9".repeat(40)}`]],
    [
      "a tree entry without mode 040000",
      [
        "-f",
        "tree[][path]=.radius",
        "-f",
        "tree[][mode]=100644",
        "-f",
        "tree[][type]=tree",
        "-f",
        `tree[][sha]=${"1".padStart(40, "0")}`
      ]
    ]
  ])("refuses %s with 422", async (_label, fields) => {
    const { git } = world();
    const result = await git.runGh([
      "api",
      "--method",
      "POST",
      `${API}/trees`,
      ...fields
    ]);
    expect(result).toMatchObject({ code: 1 });
    expect(result.stderr).toContain("(HTTP 422)");
  });

  it("refuses a commit whose parent doesn't exist", async () => {
    const { git, root } = world();
    const result = await git.runGh([
      "api",
      "--method",
      "POST",
      `${API}/commits`,
      "-f",
      `tree=${root}`,
      "-f",
      `parents[]=${"9".repeat(40)}`
    ]);
    expect(result.stderr).toContain("(HTTP 422)");
  });

  it("moves a branch only forward unless forced", async () => {
    const { git, root, head } = world();
    const unrelated = git.addCommit(root, []);
    const patch = (sha: string, force: string) =>
      git.runGh([
        "api",
        "--method",
        "PATCH",
        `${API}/refs/heads/main`,
        "-f",
        `sha=${sha}`,
        "-F",
        `force=${force}`
      ]);

    expect((await patch(unrelated, "false")).stderr).toBe(
      "gh: Update is not a fast forward (HTTP 422)"
    );
    expect(git.branches.get("main")).toBe(head);
    const child = git.addCommit(root, [head]);
    expect((await patch(child, "false")).code).toBe(0);
    expect((await patch(unrelated, "true")).code).toBe(0);
    expect(git.branches.get("main")).toBe(unrelated);
  });

  // GitHub checks body types, so the flag gh sends a value with matters.
  it.each([
    ["a force sent as a string", "-f", "force=false", "PATCH"],
    ["a tree mode sent as a number", "-F", "tree[][mode]=040000", "POST"]
  ])("refuses %s with 422", async (_label, flag, field, method) => {
    const { git, root, head } = world();
    const child = git.addCommit(root, [head]);
    const model = git.trees.get(root)?.[1]?.sha ?? "";
    const args =
      method === "PATCH" ?
        [`${API}/refs/heads/main`, "-f", `sha=${child}`, flag, field]
      : [
          `${API}/trees`,
          "-f",
          "tree[][path]=.radius",
          flag,
          field,
          "-f",
          "tree[][type]=tree",
          "-f",
          `tree[][sha]=${model}`
        ];
    const result = await git.runGh(["api", "--method", method, ...args]);
    expect(result.stderr).toContain("(HTTP 422)");
    expect(git.branches.get("main")).toBe(head);
  });

  it("answers 404 for what it doesn't have", async () => {
    const { git } = world();
    for (const path of ["ref/heads/other", `commits/${"9".repeat(40)}`])
      expect((await git.runGh(["api", `${API}/${path}`])).stderr).toBe(
        "gh: Not Found (HTTP 404)"
      );
  });

  it("applies a write whose answer it loses, and not one it fails", async () => {
    const { git, root, head } = world();
    const create = () =>
      git.runGh([
        "api",
        "--method",
        "POST",
        `${API}/commits`,
        "-f",
        `tree=${root}`,
        "-f",
        `parents[]=${head}`
      ]);
    const before = git.commits.size;
    git.stops.set("git/commits", "fail");
    expect((await create()).code).toBe(1);
    expect(git.commits.size).toBe(before);
    git.stops.set("git/commits", "lose-answer");
    expect((await create()).code).toBe(1);
    expect(git.commits.size).toBe(before + 1);
  });
});
