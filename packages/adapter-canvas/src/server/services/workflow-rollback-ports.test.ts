import { describe, expect, it } from "vitest";
import {
  createSelectedWorkflowRollbackCommand,
  createWorkflowRollbackPorts,
  decodeContentDigest,
  type WorkflowRollbackCommandResult
} from "./workflow-rollback-ports.js";
import type { SelectedGhExecutor } from "../../gh.js";
import {
  createSignedCommitGitHub,
  gitBlobSha
} from "../../../../core/test/support/signed-commit-github.js";

// The wire half of a post-commit rollback: what Radius asks `gh` for, and how
// it reads the answers. `gh` is a scripted fake keyed on the exact argv, so an
// unexpected request fails the test instead of silently resolving.

interface Script {
  [key: string]: Partial<WorkflowRollbackCommandResult>;
}

function harness(script: Script) {
  const calls: Array<{ args: string[]; stdin?: string }> = [];
  const ports = createWorkflowRollbackPorts((input) => {
    calls.push(input);
    const key = input.args.join(" ");
    const scripted = script[key];
    if (!scripted) throw new Error(`unscripted gh call: ${key}`);
    return Promise.resolve({
      ok: scripted.ok ?? true,
      status: scripted.status ?? (scripted.ok === false ? null : 200),
      stdout: scripted.stdout ?? "",
      stderr: scripted.stderr ?? ""
    });
  });
  return { ports, calls };
}

const REPO = "contoso/store";
const REPO_PATH = `api /repos/${REPO}`;
const WORKFLOW_PATH = ".github/workflows/verify.yml";
const CONTENTS_PATH = `api /repos/${REPO}/contents/${WORKFLOW_PATH}?ref=main`;

// Every read in this suite asks about the same workflow file on the same
// branch, so only the scripted answer differs from scenario to scenario.
function readVerify(ports: ReturnType<typeof harness>["ports"]) {
  return ports.readFile({ repo: REPO, path: WORKFLOW_PATH, ref: "main" });
}

describe("decodeContentDigest", () => {
  it("digests the bytes a base64 payload carries, ignoring line wrapping", () => {
    const wrapped = "b246IHB1\nc2g=";
    expect(decodeContentDigest(wrapped)).toBe(
      "fff71b97a5a9494941aa5f1ec40300f7e40c4d68b3890ca7a3f27b8f6270763a"
    );
  });

  it.each([
    ["a missing value", undefined],
    ["a non-string value", 7],
    ["an empty string", "   "]
  ])("reports no digest for %s", (_label, value) => {
    expect(decodeContentDigest(value)).toBeNull();
  });
});

describe("selected-account rollback command", () => {
  it("keeps a timeout so a lost revert is never read as refused", async () => {
    const executor: SelectedGhExecutor = {
      login: "octocat",
      credentialSource: "keyring",
      requiresKeyringSwitch: false,
      scopes: ["repo", "workflow"],
      run: async () => ({ code: 1, stdout: "", stderr: "", timedOut: true }),
      runOrThrow: () => {
        throw new Error("unused");
      },
      verifyIdentity: () => Promise.resolve(),
      packageCredentials: () => ({
        token: "fixture-token",
        username: "octocat",
        source: "keyring"
      }),
      redact: (value) => value,
      errorMessage: (error) => String(error)
    };

    await expect(
      createSelectedWorkflowRollbackCommand(executor)({
        args: ["api", "graphql"]
      })
    ).resolves.toMatchObject({ ok: false, timedOut: true });
  });

  it("runs through the pinned executor and preserves GitHub HTTP status", async () => {
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    const executor: SelectedGhExecutor = {
      login: "octocat",
      credentialSource: "keyring",
      requiresKeyringSwitch: false,
      scopes: ["repo", "workflow"],
      run: async (args, options) => {
        calls.push({ args, stdin: options?.stdin });
        return {
          code: 1,
          stdout: "",
          stderr: "gh: Not Found (HTTP 404)"
        };
      },
      runOrThrow: () => {
        throw new Error("unused");
      },
      verifyIdentity: () => Promise.resolve(),
      packageCredentials: () => ({
        token: "fixture-token",
        username: "octocat",
        source: "keyring"
      }),
      redact: (value) => value,
      errorMessage: (error) => String(error)
    };

    const command = createSelectedWorkflowRollbackCommand(executor);

    await expect(
      command({ args: ["api", "/repos/contoso/store"], stdin: "{}" })
    ).resolves.toEqual({
      ok: false,
      status: 404,
      stdout: "",
      stderr: "gh: Not Found (HTTP 404)"
    });
    expect(calls).toEqual([
      { args: ["api", "/repos/contoso/store"], stdin: "{}" }
    ]);
  });

  it("turns selected-account verification failure into an unreadable command result", async () => {
    const executor: SelectedGhExecutor = {
      login: "octocat",
      credentialSource: "keyring",
      requiresKeyringSwitch: false,
      scopes: [],
      run: () => Promise.reject(new Error("credential unavailable")),
      runOrThrow: () => {
        throw new Error("unused");
      },
      verifyIdentity: () => Promise.resolve(),
      packageCredentials: () => ({
        token: "fixture-token",
        username: "octocat",
        source: "keyring"
      }),
      redact: (value) => value,
      errorMessage: () => "selected credential unavailable"
    };

    await expect(
      createSelectedWorkflowRollbackCommand(executor)({
        args: ["api", "/repos/contoso/store"]
      })
    ).resolves.toEqual({
      ok: false,
      status: null,
      stdout: "",
      stderr: "selected credential unavailable"
    });
  });
});

describe("reading repository access", () => {
  it("distinguishes a readable repository from an inaccessible one", async () => {
    const readable = harness({ [`api /repos/${REPO}`]: {} });
    const hidden = harness({
      [`api /repos/${REPO}`]: {
        ok: false,
        status: 404,
        stderr: "Not Found"
      }
    });

    await expect(
      readable.ports.readRepository({ repo: REPO })
    ).resolves.toEqual({
      status: "readable"
    });
    await expect(hidden.ports.readRepository({ repo: REPO })).resolves.toEqual({
      status: "unreadable",
      detail: "Not Found"
    });
  });
});

describe("reading a workflow file", () => {
  it("reports the blob id and content digest GitHub returned", async () => {
    const { ports } = harness({
      [CONTENTS_PATH]: {
        stdout: JSON.stringify({ sha: "blob-1", content: "b246IHB1c2g=" })
      }
    });

    await expect(readVerify(ports)).resolves.toEqual({
      status: "present",
      blobSha: "blob-1",
      contentSha256:
        "fff71b97a5a9494941aa5f1ec40300f7e40c4d68b3890ca7a3f27b8f6270763a"
    });
  });

  it("reports a 404 as absent", async () => {
    const { ports } = harness({
      [CONTENTS_PATH]: { ok: false, status: 404, stderr: "Not Found" },
      [REPO_PATH]: {}
    });

    await expect(readVerify(ports)).resolves.toEqual({ status: "absent" });
  });

  it("treats a file 404 as unreadable when repository access disappeared", async () => {
    const { ports } = harness({
      [CONTENTS_PATH]: { ok: false, status: 404, stderr: "Not Found" },
      [REPO_PATH]: { ok: false, status: 404, stderr: "Not Found" }
    });

    await expect(readVerify(ports)).resolves.toEqual({
      status: "unreadable",
      detail: expect.stringContaining(
        "could not confirm repository access after the 404"
      )
    });
  });

  it.each([
    [
      "a failure with no status",
      { ok: false, status: null, stderr: "network down" },
      "network down"
    ],
    [
      "a permission failure",
      { ok: false, status: 403, stderr: "" },
      "GitHub answered HTTP 403."
    ]
  ])("reports %s as unreadable", async (_label, result, detail) => {
    const { ports } = harness({ [CONTENTS_PATH]: result });

    await expect(readVerify(ports)).resolves.toEqual({
      status: "unreadable",
      detail
    });
  });

  it.each([
    ["unparseable output", "not json"],
    ["an empty response", ""],
    ["a JSON null", "null"],
    ["a JSON array", "[]"]
  ])(
    "reports %s as unreadable rather than as a match",
    async (_label, stdout) => {
      const { ports } = harness({ [CONTENTS_PATH]: { stdout } });

      await expect(readVerify(ports)).resolves.toMatchObject({
        status: "unreadable"
      });
    }
  );

  it("falls back to stdout when a failure carried no stderr", async () => {
    const { ports } = harness({
      [CONTENTS_PATH]: {
        ok: false,
        status: 500,
        stderr: "",
        stdout: "upstream unavailable"
      }
    });

    await expect(readVerify(ports)).resolves.toEqual({
      status: "unreadable",
      detail: "upstream unavailable"
    });
  });

  it("says the request failed when GitHub named neither a status nor a reason", async () => {
    const { ports } = harness({
      [CONTENTS_PATH]: { ok: false, status: null, stderr: "", stdout: "" }
    });

    await expect(readVerify(ports)).resolves.toEqual({
      status: "unreadable",
      detail: "The GitHub API request failed."
    });
  });
});

describe("reading a branch head", () => {
  const HEAD_PATH = "api /repos/contoso/store/git/ref/heads/radius%2Fsetup";

  it("reports the head commit", async () => {
    const { ports } = harness({
      [HEAD_PATH]: { stdout: JSON.stringify({ object: { sha: "head-1" } }) }
    });

    await expect(
      ports.readBranchHead({ repo: "contoso/store", branch: "radius/setup" })
    ).resolves.toEqual({ status: "present", sha: "head-1" });
  });

  it("reports a 404 as absent", async () => {
    const { ports } = harness({
      [HEAD_PATH]: { ok: false, status: 404, stderr: "Not Found" },
      [REPO_PATH]: {}
    });

    await expect(
      ports.readBranchHead({ repo: "contoso/store", branch: "radius/setup" })
    ).resolves.toEqual({ status: "absent" });
  });

  it.each([
    ["an error", { ok: false, status: 500, stderr: "boom" }],
    ["a response with no head", { stdout: JSON.stringify({ object: {} }) }],
    ["a response that is not an object", { stdout: "[]" }]
  ])("reports %s as unreadable", async (_label, result) => {
    const { ports } = harness({ [HEAD_PATH]: result });

    await expect(
      ports.readBranchHead({ repo: "contoso/store", branch: "radius/setup" })
    ).resolves.toMatchObject({ status: "unreadable" });
  });
});

describe("reading the setup pull request", () => {
  const PULL_PATH = "api /repos/contoso/store/pulls/7";
  const url = "https://github.com/contoso/store/pull/7";

  it.each([
    ["merged by flag", { merged: true, number: 7 }, "merged"],
    ["merged by timestamp", { merged_at: "2026-01-01", number: 7 }, "merged"],
    ["open", { merged: false, state: "open", number: 7 }, "open"],
    ["closed unmerged", { merged: false, state: "closed", number: 7 }, "closed"]
  ])("reports a pull request that is %s", async (_label, body, status) => {
    const { ports } = harness({
      [PULL_PATH]: { stdout: JSON.stringify(body) }
    });

    await expect(
      ports.readPullRequest({ repo: "contoso/store", pullRequestUrl: url })
    ).resolves.toEqual({ status, number: 7 });
  });

  it.each([
    ["a URL from another repository", "https://github.com/other/repo/pull/7"],
    ["a URL that is not a pull request", "https://example.com/pull/7"],
    ["an empty URL", ""]
  ])("refuses to identify %s", async (_label, pullRequestUrl) => {
    // No `gh` call is scripted: a URL Radius cannot trust must never be
    // followed.
    const { ports, calls } = harness({});

    await expect(
      ports.readPullRequest({ repo: "contoso/store", pullRequestUrl })
    ).resolves.toMatchObject({ status: "unknown" });
    expect(calls).toEqual([]);
  });

  it.each([
    ["GitHub refused the read", { ok: false, status: 404, stderr: "gone" }],
    [
      "the response has no number",
      { stdout: JSON.stringify({ state: "open" }) }
    ],
    ["the response has no state", { stdout: JSON.stringify({ number: 7 }) }],
    [
      "the response has an unrecognized state",
      { stdout: JSON.stringify({ number: 7, state: "draft" }) }
    ]
  ])("reports %s as unknown", async (_label, result) => {
    const { ports } = harness({ [PULL_PATH]: result });

    await expect(
      ports.readPullRequest({ repo: "contoso/store", pullRequestUrl: url })
    ).resolves.toMatchObject({ status: "unknown" });
  });
});

describe("reading a saved blob", () => {
  const BLOB_PATH = "api /repos/contoso/store/git/blobs/old-blob";

  it("returns the base64 content with its wrapping removed", async () => {
    const { ports } = harness({
      [BLOB_PATH]: {
        stdout: JSON.stringify({
          content: "b246\nIHB1c2g=",
          encoding: "base64"
        })
      }
    });

    await expect(
      ports.readBlob({ repo: "contoso/store", sha: "old-blob" })
    ).resolves.toEqual({ ok: true, contentBase64: "b246IHB1c2g=" });
  });

  it.each([
    ["GitHub refused", { ok: false, status: 404, stderr: "gone" }],
    [
      "the encoding is not base64",
      { stdout: JSON.stringify({ content: "x", encoding: "utf-8" }) }
    ],
    [
      "the content is missing",
      { stdout: JSON.stringify({ encoding: "base64" }) }
    ]
  ])("fails closed when %s", async (_label, result) => {
    const { ports } = harness({ [BLOB_PATH]: result });

    await expect(
      ports.readBlob({ repo: "contoso/store", sha: "old-blob" })
    ).resolves.toMatchObject({ ok: false });
  });
});

describe("writing the revert", () => {
  const DELETE_BRANCH = `api --method DELETE /repos/${REPO}/git/refs/heads/radius%2Fsetup`;

  function deleteSetupBranch(ports: ReturnType<typeof harness>["ports"]) {
    return ports.deleteBranch({ repo: REPO, branch: "radius/setup" });
  }

  function signedRepository(content: string | null = OLD) {
    const github = createSignedCommitGitHub({
      repo: REPO,
      branches: { main: content ? { [WORKFLOW_PATH]: content } : {} }
    });
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    const ports = createWorkflowRollbackPorts(async (input) => {
      calls.push(input);
      const result =
        input.args[1] === "graphql" ?
          await github.ports.write(input.stdin ?? "")
        : await github.ports.read(input.args);
      const ok = result.code === 0;
      return {
        ok,
        status: ok ? 200 : null,
        stdout: result.stdout,
        stderr: result.stderr,
        ...(result.timedOut ? { timedOut: true } : {})
      };
    });
    return { github, ports, calls };
  }
  const OLD = Buffer.from("name: radius\n").toString("base64");
  const PREVIOUS = Buffer.from("name: theirs\n").toString("base64");

  it("deletes the exact verified file with a GitHub-signed commit", async () => {
    const { github, ports, calls } = signedRepository();

    await expect(
      ports.deleteFile({
        repo: REPO,
        path: WORKFLOW_PATH,
        branch: "main",
        blobSha: gitBlobSha(OLD),
        message: "Roll back"
      })
    ).resolves.toEqual({ ok: true });
    expect(github.file("main", WORKFLOW_PATH)).toBeUndefined();
    expect(calls.at(-1)?.args).toEqual(["api", "graphql", "--input", "-"]);
    expect(github.writes[0]).toMatchObject({
      variables: {
        input: {
          message: { headline: "Roll back" },
          fileChanges: { deletions: [{ path: WORKFLOW_PATH }] }
        }
      }
    });
  });

  it("restores the previous content over the exact verified file", async () => {
    const { github, ports } = signedRepository();

    await expect(
      ports.restoreFile({
        repo: REPO,
        path: WORKFLOW_PATH,
        branch: "main",
        blobSha: gitBlobSha(OLD),
        contentBase64: PREVIOUS,
        message: "Restore"
      })
    ).resolves.toEqual({ ok: true });
    expect(github.file("main", WORKFLOW_PATH)).toBe(PREVIOUS);
  });

  it.each([
    ["was replaced", "name: other\n"],
    ["is gone", null]
  ])(
    "leaves a file in place when it %s since verification",
    async (_case, content) => {
      const { github, ports } = signedRepository(
        content === null ? null : Buffer.from(content).toString("base64")
      );

      const result = await ports.restoreFile({
        repo: REPO,
        path: WORKFLOW_PATH,
        branch: "main",
        blobSha: gitBlobSha(OLD),
        contentBase64: PREVIOUS,
        message: "Restore"
      });

      expect(result).toEqual({
        ok: false,
        detail: `"${WORKFLOW_PATH}" on "main" changed after Radius checked it, so Radius left it in place.`
      });
      expect(github.writes).toHaveLength(0);
    }
  );

  it("builds a second revert on the commit GitHub returned for the first", async () => {
    const github = createSignedCommitGitHub({
      repo: REPO,
      branches: { main: { [WORKFLOW_PATH]: OLD, "deploy.yml": OLD } }
    });
    const reads: string[] = [];
    const ports = createWorkflowRollbackPorts(async (input) => {
      const result =
        input.args[1] === "graphql" ?
          await github.ports.write(input.stdin ?? "")
        : await github.ports.read(input.args);
      reads.push(input.args[1]);
      return {
        ok: result.code === 0,
        status: result.code === 0 ? 200 : null,
        stdout: result.stdout,
        stderr: result.stderr
      };
    });
    const revert = (path: string) =>
      ports.deleteFile({
        repo: REPO,
        path,
        branch: "main",
        blobSha: gitBlobSha(OLD),
        message: "Roll back"
      });

    await expect(revert(WORKFLOW_PATH)).resolves.toEqual({ ok: true });
    const first = github.head("main");
    await expect(revert("deploy.yml")).resolves.toEqual({ ok: true });

    expect(reads.filter((path) => path.includes("/git/ref/"))).toHaveLength(1);
    expect(reads).toContain(`/repos/${REPO}/contents/deploy.yml?ref=${first}`);
    expect(
      (
        github.writes[1] as {
          variables: { input: { expectedHeadOid: string } };
        }
      ).variables.input.expectedHeadOid
    ).toBe(first);
  });

  describe("after someone else commits between two reverts", () => {
    const FILES = [WORKFLOW_PATH, "a.yml", "b.yml", "c.yml"];

    function fourFiles() {
      return createSignedCommitGitHub({
        repo: REPO,
        branches: {
          main: Object.fromEntries(FILES.map((path) => [path, OLD])),
          "radius/setup": { [WORKFLOW_PATH]: OLD, "a.yml": OLD }
        }
      });
    }

    function portsOn(github: ReturnType<typeof createSignedCommitGitHub>) {
      return createWorkflowRollbackPorts(async (input) => {
        const result =
          input.args[1] === "graphql" ?
            await github.ports.write(input.stdin ?? "")
          : await github.ports.read(input.args);
        return {
          ok: result.code === 0,
          status: result.code === 0 ? 200 : null,
          stdout: result.stdout,
          stderr: result.stderr
        };
      });
    }

    const expectedHeads = (
      github: ReturnType<typeof createSignedCommitGitHub>
    ) =>
      (
        github.writes as Array<{
          variables: { input: { expectedHeadOid: string } };
        }>
      ).map((write) => write.variables.input.expectedHeadOid);

    it("reads the branch again and still removes every remaining file", async () => {
      const github = fourFiles();
      const ports = portsOn(github);
      const remove = (path: string) =>
        ports.deleteFile({
          repo: REPO,
          path,
          branch: "main",
          blobSha: gitBlobSha(OLD),
          message: "Roll back"
        });

      await expect(remove(FILES[0])).resolves.toEqual({ ok: true });
      const radiusHead = github.head("main");
      const theirs = github.push("main", { "other.txt": PREVIOUS });
      for (const path of FILES.slice(1))
        await expect(remove(path)).resolves.toEqual({ ok: true });

      for (const path of FILES)
        expect(github.file("main", path)).toBeUndefined();
      expect(github.file("main", "other.txt")).toBe(PREVIOUS);
      // Only the first revert after the other commit is refused, once, and
      // its resend builds on the branch as it is now.
      expect(github.writes).toHaveLength(5);
      expect(expectedHeads(github).slice(1, 3)).toEqual([radiusHead, theirs]);
    });

    it("restores a file on another branch the same way", async () => {
      const github = fourFiles();
      const ports = portsOn(github);
      await expect(
        ports.deleteFile({
          repo: REPO,
          path: "a.yml",
          branch: "radius/setup",
          blobSha: gitBlobSha(OLD),
          message: "Roll back"
        })
      ).resolves.toEqual({ ok: true });
      github.push("radius/setup", { "other.txt": PREVIOUS });

      await expect(
        ports.restoreFile({
          repo: REPO,
          path: WORKFLOW_PATH,
          branch: "radius/setup",
          blobSha: gitBlobSha(OLD),
          contentBase64: PREVIOUS,
          message: "Restore"
        })
      ).resolves.toEqual({ ok: true });
      expect(github.file("radius/setup", WORKFLOW_PATH)).toBe(PREVIOUS);
      expect(github.file("radius/setup", "other.txt")).toBe(PREVIOUS);
    });

    it("leaves a file the other commit changed in place", async () => {
      const github = fourFiles();
      const ports = portsOn(github);
      const remove = (path: string) =>
        ports.deleteFile({
          repo: REPO,
          path,
          branch: "main",
          blobSha: gitBlobSha(OLD),
          message: "Roll back"
        });
      await expect(remove(FILES[0])).resolves.toEqual({ ok: true });
      github.push("main", { "a.yml": PREVIOUS });

      expect(await remove("a.yml")).toEqual({
        ok: false,
        detail: `"a.yml" on "main" changed after Radius checked it, so Radius left it in place.`
      });
      expect(github.file("main", "a.yml")).toBe(PREVIOUS);
      expect(github.writes).toHaveLength(2);
    });

    it("gives up after one fresh read when the branch keeps moving", async () => {
      const github = fourFiles();
      const ports = portsOn(github);
      const remove = (path: string) =>
        ports.deleteFile({
          repo: REPO,
          path,
          branch: "main",
          blobSha: gitBlobSha(OLD),
          message: "Roll back"
        });
      await expect(remove(FILES[0])).resolves.toEqual({ ok: true });
      github.beforeWrite = () => {
        github.push("main", { "other.txt": PREVIOUS });
      };

      expect(await remove("a.yml")).toMatchObject({
        ok: false,
        detail: expect.stringContaining("Expected branch to point to")
      });
      expect(github.writes).toHaveLength(3);
      expect(github.file("main", "a.yml")).toBe(OLD);
    });
  });

  it("does not resend on a branch that moved after the read", async () => {
    const { github, ports } = signedRepository();
    github.beforeWrite = () => {
      github.push("main", { "other.txt": PREVIOUS });
    };

    const result = await ports.deleteFile({
      repo: REPO,
      path: WORKFLOW_PATH,
      branch: "main",
      blobSha: gitBlobSha(OLD),
      message: "Roll back"
    });

    expect(result).toMatchObject({ ok: false });
    expect(github.writes).toHaveLength(1);
    expect(github.file("main", WORKFLOW_PATH)).toBe(OLD);
  });

  it("checks the stop guard right before sending, after its reads", async () => {
    const { github, ports, calls } = signedRepository();
    const stop = new Error("stopped");

    await expect(
      ports.deleteFile({
        repo: REPO,
        path: WORKFLOW_PATH,
        branch: "main",
        blobSha: gitBlobSha(OLD),
        message: "Roll back",
        beforeWrite: () => {
          throw stop;
        }
      })
    ).rejects.toBe(stop);
    expect(calls).toHaveLength(2);
    expect(github.writes).toHaveLength(0);
  });

  it("surfaces an unreadable file instead of writing", async () => {
    const { github, ports } = signedRepository();
    github.failRead(/contents/, {
      code: 1,
      stdout: "",
      stderr: "gh: Forbidden (HTTP 403)"
    });

    await expect(
      ports.deleteFile({
        repo: REPO,
        path: WORKFLOW_PATH,
        branch: "main",
        blobSha: gitBlobSha(OLD),
        message: "Roll back"
      })
    ).resolves.toMatchObject({
      ok: false,
      detail: expect.stringContaining("HTTP 403")
    });
    expect(github.writes).toHaveLength(0);
  });

  it.each([
    [
      "a refused change",
      {
        code: 1,
        stdout: JSON.stringify({
          data: { createCommitOnBranch: null },
          errors: [
            {
              type: "BRANCH_PROTECTION_RULE_VIOLATION",
              path: ["createCommitOnBranch"],
              message: "protected branch 'main' check failed"
            }
          ]
        }),
        stderr: "gh: protected branch 'main' check failed"
      },
      "protected branch 'main' check failed"
    ],
    [
      "a lost answer",
      { code: 1, stdout: "", stderr: "", timedOut: true },
      "GitHub did not confirm the change, so Radius will check it again before retrying"
    ]
  ])("reports %s instead of success", async (_case, answer, detail) => {
    const { github, ports } = signedRepository();
    github.beforeWrite = () => answer;

    const result = await ports.deleteFile({
      repo: REPO,
      path: WORKFLOW_PATH,
      branch: "main",
      blobSha: gitBlobSha(OLD),
      message: "Roll back"
    });

    expect(result).toMatchObject({ ok: false });
    expect(result.ok === false && result.detail).toContain(detail);
  });

  it("closes a pull request by state alone", async () => {
    const { ports, calls } = harness({
      [`api --method PATCH /repos/${REPO}/pulls/7 --input -`]: {}
    });

    await expect(
      ports.closePullRequest({ repo: REPO, number: 7 })
    ).resolves.toEqual({ ok: true });
    expect(JSON.parse(calls[0]?.stdin ?? "{}")).toEqual({ state: "closed" });
  });

  it("deletes a branch ref, treating an already absent branch as done", async () => {
    const { ports } = harness({
      [DELETE_BRANCH]: { ok: false, status: 404, stderr: "Not Found" },
      [REPO_PATH]: {}
    });

    await expect(deleteSetupBranch(ports)).resolves.toEqual({ ok: true });
  });

  it("does not call an inaccessible branch absent after a delete 404", async () => {
    const { ports } = harness({
      [DELETE_BRANCH]: { ok: false, status: 404, stderr: "Not Found" },
      [REPO_PATH]: { ok: false, status: 404, stderr: "Not Found" }
    });

    await expect(deleteSetupBranch(ports)).resolves.toEqual({
      ok: false,
      detail: expect.stringContaining(
        "could not confirm repository access after the 404"
      )
    });
  });

  it("surfaces a refused branch deletion", async () => {
    const { ports } = harness({
      [DELETE_BRANCH]: { ok: false, status: 422, stderr: "protected" }
    });

    await expect(deleteSetupBranch(ports)).resolves.toEqual({
      ok: false,
      detail: "protected"
    });
  });

  it("deletes a branch when GitHub accepts it", async () => {
    const { ports, calls } = harness({ [DELETE_BRANCH]: {} });

    await expect(deleteSetupBranch(ports)).resolves.toEqual({ ok: true });
    expect(calls[0]?.stdin).toBeUndefined();
  });
});
