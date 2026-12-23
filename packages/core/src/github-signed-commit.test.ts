import { describe, expect, it } from "vitest";
import {
  commitSignedFileChange,
  interpretSignedCommitResponse,
  readSignedCommitSnapshot,
  type SignedCommitSnapshot
} from "./github-signed-commit.js";
import {
  createSignedCommitGitHub,
  gitBlobSha
} from "../test/support/signed-commit-github.js";

const REPO = "octo/app";
const PATH = ".github/workflows/run.yml";
const OLD = Buffer.from("name: old\n").toString("base64");
const NEW = Buffer.from("name: new\n").toString("base64");
const OTHER = Buffer.from("name: theirs\n").toString("base64");

function repository(files: Record<string, string> = {}) {
  return createSignedCommitGitHub({
    repo: REPO,
    branches: { main: { "README.md": "aGk=", ...files } }
  });
}

async function snapshot(
  github: ReturnType<typeof repository>,
  branch = "main",
  path = PATH
): Promise<SignedCommitSnapshot> {
  const read = await readSignedCommitSnapshot(github.ports, {
    repo: REPO,
    branch,
    path
  });
  if (read.state === "unreadable") throw new Error(read.detail);
  return read;
}

const add = (contentBase64: string) => ({
  kind: "add" as const,
  contentBase64,
  blobSha: gitBlobSha(contentBase64)
});

describe("readSignedCommitSnapshot", () => {
  it("reads the file's blob at the branch head commit", async () => {
    const github = repository({ [PATH]: OLD });

    expect(await snapshot(github)).toEqual({
      state: "present",
      headSha: github.head("main"),
      blobSha: gitBlobSha(OLD)
    });
    expect(github.reads[1]).toEqual([
      "api",
      `/repos/${REPO}/contents/.github/workflows/run.yml?ref=${github.head("main")}`,
      "--jq",
      ".sha"
    ]);
  });

  it("reports a 404 at the head commit as an absent file", async () => {
    const github = repository();

    expect(await snapshot(github)).toEqual({
      state: "absent",
      headSha: github.head("main")
    });
  });

  it("encodes branch names and path segments", async () => {
    const github = createSignedCommitGitHub({
      repo: REPO,
      branches: { "feature/a b": { "dir/a b.yml": OLD } }
    });

    expect(await snapshot(github, "feature/a b", "dir/a b.yml")).toMatchObject({
      state: "present",
      blobSha: gitBlobSha(OLD)
    });
    expect(github.reads[0][1]).toBe(
      `/repos/${REPO}/git/ref/heads/feature%2Fa%20b`
    );
    expect(github.reads[1][1]).toContain("/contents/dir/a%20b.yml?ref=");
  });

  it("treats a missing branch as unreadable rather than absent", async () => {
    const read = await readSignedCommitSnapshot(repository().ports, {
      repo: REPO,
      branch: "gone",
      path: PATH
    });

    expect(read).toEqual({
      state: "unreadable",
      detail: `Radius could not read branch "gone" in ${REPO}: gh: Not Found (HTTP 404)`
    });
  });

  it.each([
    [
      "an empty repository",
      /git\/ref/,
      {
        code: 1,
        stdout: "",
        stderr: "gh: Git Repository is empty. (HTTP 409)"
      },
      /Git Repository is empty/
    ],
    [
      "a malformed head",
      /git\/ref/,
      { code: 0, stdout: "not-a-sha", stderr: "" },
      /did not report the head commit/
    ],
    [
      "a server error on the file",
      /contents/,
      { code: 1, stdout: "", stderr: "gh: Server Error (HTTP 500)" },
      /HTTP 500/
    ],
    [
      "a forbidden file read",
      /contents/,
      { code: 1, stdout: "", stderr: "gh: Forbidden (HTTP 403)" },
      /HTTP 403/
    ],
    [
      "a directory at the path",
      /contents/,
      { code: 5, stdout: "", stderr: "jq: Cannot index array" },
      /Cannot index array/
    ],
    [
      "a malformed blob",
      /contents/,
      { code: 0, stdout: "", stderr: "" },
      /did not report a file blob/
    ],
    [
      "a silent failure",
      /contents/,
      { code: 1, stdout: "", stderr: "" },
      /GitHub did not answer/
    ]
  ])(
    "never reads %s as an absent file",
    async (_case, match, result, detail) => {
      const github = repository({ [PATH]: OLD });
      github.failRead(match, result);

      const read = await readSignedCommitSnapshot(github.ports, {
        repo: REPO,
        branch: "main",
        path: PATH
      });

      expect(read.state).toBe("unreadable");
      expect(read.state === "unreadable" && read.detail).toMatch(detail);
    }
  );
});

describe("readSignedCommitSnapshot with a known head", () => {
  it("reads the file at the known head without reading the branch", async () => {
    const github = repository({ [PATH]: OLD });
    const known = github.head("main") ?? "";
    github.push("main", { [PATH]: NEW });

    expect(
      await readSignedCommitSnapshot(
        github.ports,
        { repo: REPO, branch: "main", path: PATH },
        known
      )
    ).toEqual({ state: "present", headSha: known, blobSha: gitBlobSha(OLD) });
    expect(github.reads).toEqual([
      [
        "api",
        `/repos/${REPO}/contents/.github/workflows/run.yml?ref=${known}`,
        "--jq",
        ".sha"
      ]
    ]);
  });

  it.each([
    [
      "a malformed known head",
      "abc",
      undefined,
      /did not report the head commit/
    ],
    [
      "a commit GitHub cannot find yet",
      "f".repeat(40),
      {
        code: 1,
        stdout: `{"message":"No commit found for the ref ${"f".repeat(40)}","status":"404"}`,
        stderr: `gh: No commit found for the ref ${"f".repeat(40)} (HTTP 404)`
      },
      /No commit found/
    ]
  ])(
    "never reads %s as an absent file",
    async (_case, known, answer, detail) => {
      const github = repository();
      if (answer) github.failRead(/contents/, answer);

      const read = await readSignedCommitSnapshot(
        github.ports,
        { repo: REPO, branch: "main", path: PATH },
        known
      );

      expect(read.state).toBe("unreadable");
      expect(read.state === "unreadable" && read.detail).toMatch(detail);
    }
  );
});

describe("commitSignedFileChange", () => {
  it("commits an addition on the snapshot head with the message split into headline and body", async () => {
    const github = repository();
    const base = await snapshot(github);

    const outcome = await commitSignedFileChange(github.ports, {
      repo: REPO,
      branch: "main",
      path: PATH,
      message: "Add run.yml\n\nRadius-Operation: marker",
      change: add(NEW),
      snapshot: base,
      retryStale: false
    });

    expect(outcome).toEqual({
      state: "committed",
      commitSha: github.head("main"),
      blobSha: gitBlobSha(NEW)
    });
    expect(github.file("main", PATH)).toBe(NEW);
    expect(github.writes).toEqual([
      {
        query: expect.stringContaining("createCommitOnBranch"),
        variables: {
          input: {
            branch: { repositoryNameWithOwner: REPO, branchName: "main" },
            message: {
              headline: "Add run.yml",
              body: "Radius-Operation: marker"
            },
            expectedHeadOid: base.headSha,
            fileChanges: { additions: [{ path: PATH, contents: NEW }] }
          }
        }
      }
    ]);
  });

  it("sends a one-line message as a headline only", async () => {
    const github = repository({ [PATH]: OLD });

    await commitSignedFileChange(github.ports, {
      repo: REPO,
      branch: "main",
      path: PATH,
      message: "Update run.yml",
      change: add(NEW),
      snapshot: await snapshot(github),
      retryStale: false
    });

    expect(github.writes[0]).toMatchObject({
      variables: { input: { message: { headline: "Update run.yml" } } }
    });
    expect(
      (github.writes[0] as { variables: { input: { message: object } } })
        .variables.input.message
    ).not.toHaveProperty("body");
  });

  it("deletes a file and reports no blob", async () => {
    const github = repository({ [PATH]: OLD });

    const outcome = await commitSignedFileChange(github.ports, {
      repo: REPO,
      branch: "main",
      path: PATH,
      message: "Remove run.yml",
      change: { kind: "delete" },
      snapshot: await snapshot(github),
      retryStale: false
    });

    expect(outcome).toEqual({
      state: "committed",
      commitSha: github.head("main"),
      blobSha: null
    });
    expect(github.file("main", PATH)).toBeUndefined();
  });

  it("refuses to delete a file the snapshot saw as absent without sending anything", async () => {
    const github = repository();

    const outcome = await commitSignedFileChange(github.ports, {
      repo: REPO,
      branch: "main",
      path: PATH,
      message: "Remove run.yml",
      change: { kind: "delete" },
      snapshot: await snapshot(github),
      retryStale: true
    });

    expect(outcome).toMatchObject({ state: "rejected", reason: "conflict" });
    expect(github.writes).toHaveLength(0);
  });

  it("resends on a moved branch when the file still matches the snapshot", async () => {
    const github = repository({ [PATH]: OLD });
    const base = await snapshot(github);
    github.push("main", { "other.txt": OTHER });

    const outcome = await commitSignedFileChange(github.ports, {
      repo: REPO,
      branch: "main",
      path: PATH,
      message: "Update run.yml",
      change: add(NEW),
      snapshot: base,
      retryStale: true
    });

    expect(outcome).toMatchObject({ state: "committed" });
    expect(github.writes).toHaveLength(2);
    expect(github.file("main", "other.txt")).toBe(OTHER);
    expect(github.file("main", PATH)).toBe(NEW);
  });

  it.each([
    ["edited the file", { [PATH]: OTHER }],
    ["deleted the file", { [PATH]: null }]
  ])(
    "does not overwrite when another actor %s after the snapshot",
    async (_case, change) => {
      const github = repository({ [PATH]: OLD });
      const base = await snapshot(github);
      github.push("main", change);

      const outcome = await commitSignedFileChange(github.ports, {
        repo: REPO,
        branch: "main",
        path: PATH,
        message: "Update run.yml",
        change: add(NEW),
        snapshot: base,
        retryStale: true
      });

      expect(outcome).toMatchObject({ state: "rejected", reason: "conflict" });
      expect(github.writes).toHaveLength(1);
      expect(github.file("main", PATH)).toBe(change[PATH] ?? undefined);
    }
  );

  it("does not replace a file another actor created after an absent snapshot", async () => {
    const github = repository();
    const base = await snapshot(github);
    github.push("main", { [PATH]: OTHER });

    const outcome = await commitSignedFileChange(github.ports, {
      repo: REPO,
      branch: "main",
      path: PATH,
      message: "Add run.yml",
      change: add(NEW),
      snapshot: base,
      retryStale: true
    });

    expect(outcome).toMatchObject({ state: "rejected", reason: "conflict" });
    expect(github.file("main", PATH)).toBe(OTHER);
  });

  it("keeps the original snapshot as the expectation across several retries", async () => {
    const github = repository({ [PATH]: OLD });
    const base = await snapshot(github);
    github.beforeWrite = (attempt) => {
      if (attempt === 1) github.push("main", { "a.txt": OTHER });
      if (attempt === 2) github.push("main", { [PATH]: OTHER });
    };
    github.push("main", { "b.txt": OTHER });

    const outcome = await commitSignedFileChange(github.ports, {
      repo: REPO,
      branch: "main",
      path: PATH,
      message: "Update run.yml",
      change: add(NEW),
      snapshot: base,
      retryStale: true
    });

    expect(outcome).toMatchObject({ state: "rejected", reason: "conflict" });
    expect(github.file("main", PATH)).toBe(OTHER);
  });

  it("does not resend on a moved branch when retries are off", async () => {
    const github = repository({ [PATH]: OLD });
    const base = await snapshot(github);
    github.push("main", { "other.txt": OTHER });

    const outcome = await commitSignedFileChange(github.ports, {
      repo: REPO,
      branch: "main",
      path: PATH,
      message: "Update run.yml",
      change: add(NEW),
      snapshot: base,
      retryStale: false
    });

    expect(outcome).toMatchObject({
      state: "rejected",
      reason: "refused",
      errorType: "STALE_DATA"
    });
    expect(github.writes).toHaveLength(1);
    expect(github.file("main", PATH)).toBe(OLD);
  });

  it("stops after three attempts on a branch that keeps moving", async () => {
    const github = repository({ [PATH]: OLD });
    const base = await snapshot(github);
    github.beforeWrite = () => {
      github.push("main", { "busy.txt": OTHER });
    };

    const outcome = await commitSignedFileChange(github.ports, {
      repo: REPO,
      branch: "main",
      path: PATH,
      message: "Update run.yml",
      change: add(NEW),
      snapshot: base,
      retryStale: true
    });

    expect(outcome).toMatchObject({
      state: "rejected",
      errorType: "STALE_DATA"
    });
    expect(github.writes).toHaveLength(3);
    expect(github.file("main", PATH)).toBe(OLD);
  });

  it("does not resend when the re-read after a moved branch fails", async () => {
    const github = repository({ [PATH]: OLD });
    const base = await snapshot(github);
    github.push("main", { "other.txt": OTHER });
    github.failRead(/contents/, {
      code: 1,
      stdout: "",
      stderr: "gh: Server Error (HTTP 502)"
    });

    const outcome = await commitSignedFileChange(github.ports, {
      repo: REPO,
      branch: "main",
      path: PATH,
      message: "Update run.yml",
      change: add(NEW),
      snapshot: base,
      retryStale: true
    });

    expect(outcome).toMatchObject({ state: "rejected", reason: "unreadable" });
    expect(github.writes).toHaveLength(1);
  });

  it.each([
    ["timed out", { code: 1, stdout: "", stderr: "", timedOut: true }, true],
    ["killed by a signal", { code: "SIGTERM", stdout: "", stderr: "" }, false],
    [
      "exited with a signal status",
      { code: 137, stdout: "", stderr: "killed" },
      false
    ]
  ])("never resends a request that %s", async (_case, result, timedOut) => {
    const github = repository({ [PATH]: OLD });
    github.beforeWrite = () => result;

    const outcome = await commitSignedFileChange(github.ports, {
      repo: REPO,
      branch: "main",
      path: PATH,
      message: "Update run.yml",
      change: add(NEW),
      snapshot: await snapshot(github),
      retryStale: true
    });

    expect(outcome).toMatchObject({ state: "unknown", timedOut });
    expect(github.writes).toHaveLength(1);
  });

  it("asks the caller right before resending, after the re-read", async () => {
    const github = repository({ [PATH]: OLD });
    const base = await snapshot(github);
    github.push("main", { "other.txt": OTHER });
    const retries: number[] = [];

    const outcome = await commitSignedFileChange(github.ports, {
      repo: REPO,
      branch: "main",
      path: PATH,
      message: "Update run.yml",
      change: add(NEW),
      snapshot: base,
      retryStale: true,
      beforeRetry: async () => {
        retries.push(github.reads.length);
        return false;
      }
    });

    expect(outcome).toMatchObject({
      state: "rejected",
      errorType: "STALE_DATA"
    });
    expect(retries).toEqual([4]);
    expect(github.writes).toHaveLength(1);
  });

  // GitHub's answer, recorded live, when another commit lands while it is
  // handling this one.
  const movedAnswer = (at: string, expected: string) => ({
    code: 1,
    stdout: JSON.stringify({
      data: { createCommitOnBranch: null },
      errors: [
        {
          type: "FORBIDDEN",
          path: ["createCommitOnBranch"],
          locations: [{ line: 1, column: 41 }],
          message: `is at ${at} but expected ${expected}`
        }
      ]
    }),
    stderr: `gh: is at ${at} but expected ${expected}`
  });

  it("resends after another commit lands while GitHub handles this one", async () => {
    const github = repository({ [PATH]: OLD });
    const base = await snapshot(github);
    github.beforeWrite = (attempt) => {
      if (attempt !== 1) return;
      const moved = github.push("main", { "other.txt": OTHER });
      return movedAnswer(moved, base.headSha);
    };

    const outcome = await commitSignedFileChange(github.ports, {
      repo: REPO,
      branch: "main",
      path: PATH,
      message: "Update run.yml",
      change: add(NEW),
      snapshot: base,
      retryStale: true
    });

    expect(outcome).toMatchObject({ state: "committed" });
    expect(github.writes).toHaveLength(2);
    expect(github.file("main", PATH)).toBe(NEW);
    expect(github.file("main", "other.txt")).toBe(OTHER);
  });

  it.each([
    ["an addition", add(NEW), NEW],
    ["a deletion", { kind: "delete" as const }, null]
  ])(
    "does not resend %s that landed despite a moved answer",
    async (_case, change, content) => {
      const github = repository({ [PATH]: OLD });
      const base = await snapshot(github);
      github.beforeWrite = () => {
        const landed = github.push("main", { [PATH]: content });
        return movedAnswer(landed, base.headSha);
      };

      const outcome = await commitSignedFileChange(github.ports, {
        repo: REPO,
        branch: "main",
        path: PATH,
        message: "Change run.yml",
        change,
        snapshot: base,
        retryStale: true
      });

      expect(outcome).toMatchObject({
        state: "unknown",
        branchMoved: true,
        changePresent: true
      });
      expect(github.writes).toHaveLength(1);
    }
  );

  it.each([
    ["retries are off", false, false, { "other.txt": OTHER }],
    ["the re-read fails", true, true, { "other.txt": OTHER }],
    ["someone else changed the file", true, false, { [PATH]: OTHER }]
  ])(
    "reports a moved answer as unknown, never refused, when %s",
    async (_case, retryStale, failReread, race) => {
      const github = repository({ [PATH]: OLD });
      const base = await snapshot(github);
      github.beforeWrite = (attempt) => {
        if (attempt !== 1) return;
        const moved = github.push("main", race);
        if (failReread)
          github.failRead(/contents/, {
            code: 1,
            stdout: "",
            stderr: "gh: Server Error (HTTP 502)"
          });
        return movedAnswer(moved, base.headSha);
      };

      const outcome = await commitSignedFileChange(github.ports, {
        repo: REPO,
        branch: "main",
        path: PATH,
        message: "Update run.yml",
        change: add(NEW),
        snapshot: base,
        retryStale
      });

      expect(outcome).toMatchObject({ state: "unknown", branchMoved: true });
      expect(outcome).not.toHaveProperty("changePresent");
      expect(github.writes).toHaveLength(1);
    }
  );

  it.each([
    ["the next read shows the change", false],
    ["every read lags", true]
  ])(
    "never reports a commit that may have landed as refused after a resend (%s)",
    async (_case, alwaysLags) => {
      const github = repository({ [PATH]: OLD });
      const base = await snapshot(github);
      // The first send lands but GitHub answers "moved"; a lagging branch
      // read still shows the old head, so Radius resends and gets STALE_DATA.
      github.beforeWrite = (attempt) => {
        if (attempt !== 1) return;
        const landed = github.push("main", { [PATH]: NEW });
        return movedAnswer(landed, base.headSha);
      };
      const lag = () =>
        github.failRead(/git\/ref/, {
          code: 0,
          stdout: `${base.headSha}\n`,
          stderr: ""
        });
      lag();
      if (alwaysLags) lag();
      const outcome = await commitSignedFileChange(github.ports, {
        repo: REPO,
        branch: "main",
        path: PATH,
        message: "Update run.yml",
        change: add(NEW),
        snapshot: base,
        retryStale: true
      });

      expect(outcome.state).toBe("unknown");
      expect(outcome).toMatchObject({ branchMoved: true });
      expect(github.file("main", PATH)).toBe(NEW);
      expect(github.writes.length).toBeGreaterThan(1);
    }
  );

  it("does not resend after a moved answer when the caller declines", async () => {
    const github = repository({ [PATH]: OLD });
    const base = await snapshot(github);
    github.beforeWrite = () => {
      const moved = github.push("main", { "other.txt": OTHER });
      return movedAnswer(moved, base.headSha);
    };

    const outcome = await commitSignedFileChange(github.ports, {
      repo: REPO,
      branch: "main",
      path: PATH,
      message: "Update run.yml",
      change: add(NEW),
      snapshot: base,
      retryStale: true,
      beforeRetry: () => false
    });

    expect(outcome).toMatchObject({ state: "unknown", branchMoved: true });
    expect(github.writes).toHaveLength(1);
  });

  it("reports a refusal on a missing branch without writing", async () => {
    const github = repository({ [PATH]: OLD });
    const base = await snapshot(github);

    const outcome = await commitSignedFileChange(github.ports, {
      repo: REPO,
      branch: "gone",
      path: PATH,
      message: "Update run.yml",
      change: add(NEW),
      snapshot: base,
      retryStale: true
    });

    expect(outcome).toEqual({
      state: "rejected",
      reason: "refused",
      errorType: "NOT_FOUND",
      detail: "Branch not found"
    });
  });
});

describe("interpretSignedCommitResponse", () => {
  const refusal = (
    errors: unknown[],
    data: unknown = { createCommitOnBranch: null }
  ) => ({
    code: 1,
    stdout: JSON.stringify({ data, errors }),
    stderr: "gh: refused"
  });

  it.each([
    [
      "a classic branch protection rule",
      "BRANCH_PROTECTION_RULE_VIOLATION",
      "protected branch 'main' check failed:\n  Changes must be made through a pull request."
    ],
    [
      "a ruleset",
      "FORBIDDEN",
      "Repository rule violations found\n\nChanges must be made through a pull request.\n\n"
    ],
    [
      "missing write access",
      "FORBIDDEN",
      "kachawla does not have the correct permissions to execute `CreateCommitOnBranch`"
    ],
    [
      "a token without workflow permission",
      "FORBIDDEN",
      "Resource not accessible by integration"
    ]
  ])("reads %s as a refusal", (_case, type, message) => {
    expect(
      interpretSignedCommitResponse(
        refusal([{ type, path: ["createCommitOnBranch"], message }]),
        null
      )
    ).toEqual({
      state: "rejected",
      reason: "refused",
      errorType: type,
      detail: message.trim()
    });
  });

  it("joins several mutation-level refusals and falls back to the type", () => {
    expect(
      interpretSignedCommitResponse(
        refusal([
          { type: "FORBIDDEN", message: "first" },
          { type: "FORBIDDEN", message: " " }
        ]),
        null
      )
    ).toMatchObject({ detail: "first" });
    expect(
      interpretSignedCommitResponse(
        refusal([{ type: "NOT_FOUND" }], null),
        null
      )
    ).toMatchObject({ state: "rejected", detail: "NOT_FOUND" });
  });

  it.each([
    [
      "the moved answer",
      "is at " + "a".repeat(40) + " but expected " + "b".repeat(40),
      true
    ],
    [
      "a moved answer with extra text",
      "is at " +
        "a".repeat(40) +
        " but expected " +
        "b".repeat(40) +
        " (retry)",
      false
    ],
    [
      "another FORBIDDEN message",
      "Resource not accessible by integration",
      false
    ]
  ])("treats only %s as a moved branch", (_case, message, moved) => {
    const outcome = interpretSignedCommitResponse(
      refusal([{ type: "FORBIDDEN", path: ["createCommitOnBranch"], message }]),
      null
    );
    expect(outcome.state).toBe(moved ? "unknown" : "rejected");
    expect(outcome.state === "unknown" && outcome.branchMoved).toBe(
      moved ? true : false
    );
  });

  it.each([
    [
      "an unrecognized error type",
      refusal([{ type: "INTERNAL", message: "boom" }])
    ],
    [
      "a nested field error",
      refusal([
        {
          type: "FORBIDDEN",
          path: ["createCommitOnBranch", "commit"],
          message: "x"
        }
      ])
    ],
    [
      "an error alongside a commit",
      refusal([{ type: "FORBIDDEN", message: "x" }], {
        createCommitOnBranch: { commit: { oid: "a".repeat(40) } }
      })
    ],
    ["an error entry that is not an object", refusal(["boom"])],
    ["an empty error list", refusal([])],
    [
      "a non-JSON failure",
      { code: 1, stdout: "", stderr: "gh: Bad credentials (HTTP 401)" }
    ],
    ["a silent failure", { code: 1, stdout: "", stderr: "" }]
  ])("reads %s as an unknown outcome", (_case, result) => {
    expect(interpretSignedCommitResponse(result, null)).toMatchObject({
      state: "unknown",
      timedOut: false
    });
  });

  it.each([
    ["no commit", { data: { createCommitOnBranch: null } }],
    [
      "a malformed oid",
      { data: { createCommitOnBranch: { commit: { oid: "abc" } } } }
    ],
    [
      "errors",
      {
        data: { createCommitOnBranch: { commit: { oid: "a".repeat(40) } } },
        errors: []
      }
    ],
    ["an array body", []]
  ])("reads a success exit with %s as an unknown outcome", (_case, body) => {
    expect(
      interpretSignedCommitResponse(
        { code: "0", stdout: JSON.stringify(body), stderr: "" },
        null
      )
    ).toMatchObject({ state: "unknown" });
  });

  it("reads a success exit with a commit as committed", () => {
    expect(
      interpretSignedCommitResponse(
        {
          code: 0,
          stdout: JSON.stringify({
            data: { createCommitOnBranch: { commit: { oid: "b".repeat(40) } } }
          }),
          stderr: ""
        },
        "c".repeat(40)
      )
    ).toEqual({
      state: "committed",
      commitSha: "b".repeat(40),
      blobSha: "c".repeat(40)
    });
  });
});

describe("signed-commit GitHub fake", () => {
  it.each([
    [
      "a duplicate path",
      {
        additions: [{ path: "a.yml", contents: NEW }],
        deletions: [{ path: "a.yml" }]
      }
    ],
    ["a leading slash", { additions: [{ path: "/a.yml", contents: NEW }] }]
  ])(
    "rejects %s the way GitHub does and leaves the head unchanged",
    async (_case, fileChanges) => {
      const github = repository({ "a.yml": OLD });
      const head = github.head("main");

      const answer = await github.ports.write(
        JSON.stringify({
          query: "mutation { createCommitOnBranch }",
          variables: {
            input: {
              branch: { repositoryNameWithOwner: REPO, branchName: "main" },
              message: { headline: "x" },
              expectedHeadOid: head,
              fileChanges
            }
          }
        })
      );

      expect(answer.code).toBe(1);
      expect(github.head("main")).toBe(head);
    }
  );
});
