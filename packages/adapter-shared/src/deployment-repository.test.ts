import { describe, expect, it, vi } from "vitest";
import type { GhCommandExecError } from "@radius-project/core";
import { createDeploymentRepository } from "./deployment-repository.js";
import type { DeploymentCommandExecutor } from "./deployment-command-bindings.js";
import { workflowBlobSha } from "./setup-workflow-content.js";

function fixture(
  ...responses: {
    error?: GhCommandExecError;
    stdout?: string;
    stderr?: string;
  }[]
) {
  const end = vi.fn();
  const execute = vi.fn<DeploymentCommandExecutor>(
    (_command, _args, _options, callback) => {
      const response = responses.shift();
      if (!response) throw new Error("Unexpected repository command.");
      callback(
        response.error ?? null,
        response.stdout ?? "",
        response.stderr ?? ""
      );
      return { stdin: { end } };
    }
  );
  return {
    execute,
    end,
    repository: createDeploymentRepository({
      execute,
      redactDiagnostic: (message) =>
        message.replaceAll("private-detail", "[redacted]")
    })
  };
}

describe("deployment repository bindings", () => {
  it("reads JSON with explicit API headers, timeout, and closed stdin", async () => {
    const { repository, execute, end } = fixture({
      stdout: '{"value":"present"}'
    });
    expect(
      await repository.readJson("/fixture", {
        headers: { "X-GitHub-Api-Version": "2022-11-28" },
        timeout: 40
      })
    ).toEqual({
      ok: true,
      status: 200,
      json: { value: "present" },
      stderr: ""
    });
    expect(execute.mock.calls[0].slice(0, 3)).toEqual([
      "gh",
      ["api", "/fixture", "-H", "X-GitHub-Api-Version: 2022-11-28"],
      { timeout: 40 }
    ]);
    expect(end).toHaveBeenCalledWith();
  });

  it("preserves an empty JSON response and reports malformed JSON", async () => {
    const { repository, end } = fixture({}, { stdout: "not-json" });
    end.mockImplementation(() => {
      throw new Error("already closed");
    });
    expect(await repository.readJson("/empty")).toEqual({
      ok: true,
      status: 200,
      json: null,
      stderr: ""
    });
    expect(await repository.readJson("/malformed")).toMatchObject({
      ok: false,
      status: 200,
      json: null,
      stderr: expect.stringContaining("failed to parse response:")
    });
  });

  it("redacts malformed JSON diagnostics without changing successful JSON or file content", async () => {
    const text = "private-detail";
    const { repository } = fixture(
      { stdout: `{"private-detail": invalid}` },
      { stdout: JSON.stringify({ value: text }) },
      {
        stdout: JSON.stringify({
          content: Buffer.from(text).toString("base64"),
          encoding: "base64",
          size: Buffer.byteLength(text)
        })
      },
      { stdout: `{"private-detail": invalid}` }
    );
    const malformed = await repository.readJson("/malformed");
    expect(malformed).toMatchObject({ ok: false, status: 200, json: null });
    expect(malformed.stderr).toContain("failed to parse response:");
    expect(malformed.stderr).not.toContain(text);
    expect((await repository.readJson("/valid")).json).toEqual({ value: text });
    expect((await repository.readContentResult("/valid-file")).content).toBe(
      text
    );
    const file = await repository.readContentResult("/malformed-file");
    expect(file).toMatchObject({ content: null, status: 200 });
    expect(file.error).toContain("failed to parse response:");
    expect(file.error).not.toContain(text);
  });

  it.each([
    { error: { code: 1 }, stderr: "private-detail (HTTP 403)", status: 403 },
    { error: { code: 1 }, stderr: "private-detail HTTP 404", status: 404 },
    { error: { code: 1, message: "private-detail" }, status: null },
    { error: { code: 1 }, status: null }
  ])(
    "reports JSON command failures without exposing diagnostics %#",
    async ({ error, stderr, status }) => {
      const { repository } = fixture({ error, stderr });
      const result = await repository.readJson("/failure");
      expect(result).toMatchObject({ ok: false, json: null, status });
      expect(result.stderr).not.toContain("private-detail");
    }
  );

  it("reads UTF-8 content and explicit repository branches", async () => {
    const encoded = Buffer.from("caf\u00e9", "utf8").toString("base64");
    const { execute, repository } = fixture(
      {
        stdout: JSON.stringify({
          content: encoded,
          encoding: "base64",
          size: 5
        })
      },
      {
        stdout: JSON.stringify({
          content: encoded,
          encoding: "base64",
          size: 5
        })
      }
    );
    expect(
      await repository.readFile("owner/app", ".radius/app.bicep", "topic")
    ).toBe("caf\u00e9");
    expect(
      await repository.readFileResult("owner/app", ".radius/app.bicep", "topic")
    ).toEqual({
      content: "caf\u00e9",
      error: null,
      status: 200,
      encoding: "base64",
      size: 5
    });
    expect(execute).toHaveBeenCalledWith(
      "gh",
      ["api", "/repos/owner/app/contents/.radius/app.bicep?ref=topic"],
      { timeout: 15000 },
      expect.any(Function)
    );
  });

  it("supports content API callers and preserves their timeout", async () => {
    const { execute, repository } = fixture({
      stdout: '{"content":"dGV4dA==","encoding":"base64","size":4}'
    });
    expect(await repository.readContent("/fixture", 31)).toBe("text");
    expect(execute.mock.calls[0][2]).toEqual({ timeout: 31 });
  });

  it.each([
    {
      error: { code: 1 },
      stderr: "HTTP 403 private-detail",
      expected: "[redacted]",
      status: 403
    },
    {
      error: { code: 1, message: "private-detail" },
      expected: "[redacted]",
      status: null
    },
    { error: { code: 1 }, expected: "could not be read", status: null }
  ])(
    "reports and redacts repository failures %#",
    async ({ error, stderr, expected, status }) => {
      const { repository } = fixture({ error, stderr }, { error, stderr });
      const result = await repository.readContentResult("/fixture");
      expect(result.content).toBeNull();
      expect(result.error).toContain(expected);
      expect(result.error).not.toContain("private-detail");
      expect(result.status).toBe(status);
      expect(await repository.readContent("/fixture")).toBeNull();
    }
  );

  it.each(["", " \n"])(
    "distinguishes an empty API response from a decoded file: %s",
    async (stdout) => {
      const { repository } = fixture({ stdout });
      expect(await repository.readContentResult("/fixture")).toEqual({
        content: null,
        error: expect.stringMatching(/metadata|parse response/),
        status: 200
      });
    }
  );

  it.each([
    ["zero-byte file", { encoding: "base64", size: 0, content: "" }, ""],
    [
      "nonempty file",
      { encoding: "base64", size: 4, content: "dGV4\ndA==\n" },
      "text"
    ],
    [
      "unavailable nonempty",
      { encoding: "none", size: 1_048_577, content: "" },
      null
    ],
    ["unavailable zero size", { encoding: "none", size: 0, content: "" }, null],
    [
      "unsupported encoding",
      { encoding: "utf-8", size: 4, content: "text" },
      null
    ],
    ["missing content", { encoding: "base64", size: 4 }, null],
    ["wrong content type", { encoding: "base64", size: 4, content: 3 }, null],
    [
      "missing nonempty data",
      { encoding: "base64", size: 4, content: "" },
      null
    ],
    [
      "invalid base64",
      { encoding: "base64", size: 4, content: "!dGV4dA==" },
      null
    ],
    [
      "truncated base64",
      { encoding: "base64", size: 4, content: "dGV4dA=" },
      null
    ],
    [
      "size mismatch",
      { encoding: "base64", size: 3, content: "dGV4dA==" },
      null
    ],
    ["missing size", { encoding: "base64", content: "" }, null],
    ["wrong size type", { encoding: "base64", size: "0", content: "" }, null],
    ["negative size", { encoding: "base64", size: -1, content: "" }, null],
    ["fractional size", { encoding: "base64", size: 0.1, content: "" }, null],
    [
      "unsafe size",
      { encoding: "base64", size: Number.MAX_SAFE_INTEGER + 1, content: "" },
      null
    ],
    ["missing encoding", { size: 0, content: "" }, null],
    ["wrong encoding type", { encoding: 3, size: 0, content: "" }, null],
    ["array", [], null],
    ["null", null, null],
    ["primitive", "text", null]
  ])(
    "distinguishes %s using validated Contents metadata",
    async (_name, metadata, content) => {
      const { repository } = fixture({ stdout: JSON.stringify(metadata) });
      const result = await repository.readContentResult("/file");
      expect(result.content).toBe(content);
      expect(result.status).toBe(200);
      if (content === null) expect(result.error).toBeTruthy();
      else expect(result.error).toBeNull();
      if (
        metadata &&
        !Array.isArray(metadata) &&
        typeof metadata === "object"
      ) {
        if ("encoding" in metadata && typeof metadata.encoding === "string")
          expect(result.encoding).toBe(metadata.encoding);
        if (
          "size" in metadata &&
          typeof metadata.size === "number" &&
          Number.isSafeInteger(metadata.size) &&
          metadata.size >= 0
        )
          expect(result.size).toBe(metadata.size);
      }
    }
  );

  it("reads a complete model above GitHub's inline-content boundary without an arbitrary cap", async () => {
    const content = "x".repeat(1_048_577);
    const { repository } = fixture({
      stdout: JSON.stringify({
        encoding: "base64",
        size: content.length,
        content: Buffer.from(content).toString("base64")
      })
    });
    expect((await repository.readContentResult("/large")).content).toBe(
      content
    );
  });
  it("uses the default-branch and encoded branch-ref endpoints", async () => {
    const { execute, repository } = fixture(
      { stdout: " trunk \n" },
      { stdout: " head \n" }
    );
    expect(await repository.defaultBranch("owner/app", 41)).toBe("trunk");
    expect(await repository.branchHead("owner/app", "feature/model", 42)).toBe(
      "head"
    );
    expect(execute.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      [["api", "/repos/owner/app", "--jq", ".default_branch"], { timeout: 41 }],
      [
        [
          "api",
          "/repos/owner/app/git/ref/heads/feature%2Fmodel",
          "--jq",
          ".object.sha"
        ],
        { timeout: 42 }
      ]
    ]);
  });

  it("preserves unavailable branch evidence as empty rather than guessing main", async () => {
    const { repository } = fixture(
      { error: { code: 1 } },
      {},
      { error: { code: 1 } }
    );
    expect(await repository.defaultBranch("owner/app")).toBe("");
    expect(await repository.branchHead("owner/app", "topic")).toBe("");
    expect(await repository.branchHead("owner/app", "topic")).toBe("");
  });

  const HEAD = "a".repeat(40);
  const OLD_BLOB = "b".repeat(40);
  const NOT_FOUND = { error: { code: 1 }, stderr: "gh: Not Found (HTTP 404)" };
  const committed = (oid: string) => ({
    stdout: JSON.stringify({
      data: { createCommitOnBranch: { commit: { oid } } }
    })
  });

  it("avoids committing an identical Git blob", async () => {
    const content = "name: workflow";
    const sha = workflowBlobSha(Buffer.from(content).toString("base64"));
    const { repository, execute } = fixture(
      { stdout: `${HEAD}\n` },
      { stdout: `${sha}\n` }
    );
    expect(
      await repository.commitFile(
        "owner/app",
        "workflow.yml",
        content,
        "topic",
        "message"
      )
    ).toBe(false);
    expect(execute.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      [
        ["api", "/repos/owner/app/git/ref/heads/topic", "--jq", ".object.sha"],
        { timeout: 10000 }
      ],
      [
        [
          "api",
          `/repos/owner/app/contents/workflow.yml?ref=${HEAD}`,
          "--jq",
          ".sha"
        ],
        { timeout: 10000 }
      ]
    ]);
  });

  it.each([
    ["creates", NOT_FOUND],
    ["updates", { stdout: OLD_BLOB }]
  ])(
    "%s the file with a GitHub-signed commit on the head it read",
    async (_case, file) => {
      const { repository, execute, end } = fixture(
        { stdout: HEAD },
        file,
        committed("c".repeat(40))
      );
      expect(
        await repository.commitFile(
          "owner/app",
          ".github/workflows/run.yml",
          "body",
          "topic",
          "Add run.yml",
          71
        )
      ).toBe(true);
      expect(execute.mock.calls[2][1]).toEqual([
        "api",
        "graphql",
        "--input",
        "-"
      ]);
      expect(execute.mock.calls[2][2]).toEqual({ timeout: 71 });
      const body = JSON.parse(end.mock.calls.at(-1)?.[0]);
      expect(body.variables.input).toEqual({
        branch: { repositoryNameWithOwner: "owner/app", branchName: "topic" },
        message: { headline: "Add run.yml" },
        expectedHeadOid: HEAD,
        fileChanges: {
          additions: [
            {
              path: ".github/workflows/run.yml",
              contents: Buffer.from("body").toString("base64")
            }
          ]
        }
      });
    }
  );

  it("does not write when the file cannot be read", async () => {
    const { repository, execute } = fixture(
      { stdout: HEAD },
      { error: { code: 1 }, stderr: "private-detail (HTTP 502)" }
    );
    await expect(
      repository.commitFile("owner/app", "workflow.yml", "body", "topic", "m")
    ).rejects.toThrow(/\[redacted\] \(HTTP 502\)/);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("does not write when the branch is not on GitHub", async () => {
    const { repository, execute } = fixture(NOT_FOUND);
    await expect(
      repository.commitFile("owner/app", "workflow.yml", "body", "topic", "m")
    ).rejects.toThrow('Radius could not read branch "topic"');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("treats a moved answer for a commit that landed as written", async () => {
    const content = "body";
    const landed = workflowBlobSha(Buffer.from(content).toString("base64"));
    const moved = `is at ${"c".repeat(40)} but expected ${HEAD}`;
    const { repository, execute } = fixture(
      { stdout: HEAD },
      NOT_FOUND,
      {
        error: { code: 1 },
        stdout: JSON.stringify({
          data: { createCommitOnBranch: null },
          errors: [
            {
              type: "FORBIDDEN",
              path: ["createCommitOnBranch"],
              message: moved
            }
          ]
        })
      },
      { stdout: "c".repeat(40) },
      { stdout: landed }
    );
    expect(
      await repository.commitFile(
        "owner/app",
        "workflow.yml",
        content,
        "topic",
        "m"
      )
    ).toBe(true);
    expect(execute).toHaveBeenCalledTimes(5);
  });

  it("rejects a moved answer it cannot settle without resending", async () => {
    const moved = `is at ${"c".repeat(40)} but expected ${HEAD}`;
    const { repository, execute } = fixture(
      { stdout: HEAD },
      NOT_FOUND,
      {
        error: { code: 1 },
        stdout: JSON.stringify({
          data: { createCommitOnBranch: null },
          errors: [
            {
              type: "FORBIDDEN",
              path: ["createCommitOnBranch"],
              message: moved
            }
          ]
        })
      },
      { stdout: "c".repeat(40) },
      { stdout: OLD_BLOB }
    );
    await expect(
      repository.commitFile("owner/app", "workflow.yml", "body", "topic", "m")
    ).rejects.toThrow(moved);
    expect(execute).toHaveBeenCalledTimes(5);
  });

  it("rejects with GitHub's redacted refusal", async () => {
    const { repository } = fixture({ stdout: HEAD }, NOT_FOUND, {
      error: { code: 1 },
      stdout: JSON.stringify({
        data: { createCommitOnBranch: null },
        errors: [
          {
            type: "BRANCH_PROTECTION_RULE_VIOLATION",
            path: ["createCommitOnBranch"],
            message: "protected branch 'topic' check failed: private-detail"
          }
        ]
      })
    });
    await expect(
      repository.commitFile("owner/app", "workflow.yml", "body", "topic", "m")
    ).rejects.toThrow("protected branch 'topic' check failed: [redacted]");
  });

  it.each([
    [{ error: { code: 1, message: "private-detail" } }, "[redacted]"],
    [{ error: { code: 1 } }, "[object Object]"]
  ])(
    "rejects a write without an answer and does not resend it %#",
    async (write, message) => {
      const { repository, execute } = fixture(
        { stdout: HEAD },
        NOT_FOUND,
        write
      );
      await expect(
        repository.commitFile("owner/app", "workflow.yml", "body", "topic", "m")
      ).rejects.toThrow(message);
      expect(execute).toHaveBeenCalledTimes(3);
    }
  );

  it("keeps the callback result when stdin closes early", async () => {
    const { repository, end } = fixture(
      { stdout: HEAD },
      NOT_FOUND,
      committed("c".repeat(40))
    );
    end.mockImplementation(() => {
      throw new Error("already closed");
    });
    expect(
      await repository.commitFile(
        "owner/app",
        "workflow.yml",
        "b",
        "topic",
        "m"
      )
    ).toBe(true);
  });

  it.each([
    ["AZURE_CLIENT_ID\tclient", "azure"],
    ["AZURE_CLIENT_ID\t\nAWS_ROLE_ARN\tfixture-role", "aws"],
    ["UNRELATED\tvalue", ""]
  ])(
    "classifies the stored non-empty provider markers",
    async (stdout, provider) => {
      const { repository, execute } = fixture({ stdout });
      expect(
        await repository.environmentProvider("owner/app", "dev team")
      ).toBe(provider);
      expect(execute.mock.calls[0][1][1]).toBe(
        "/repos/owner/app/environments/dev%20team/variables?per_page=100"
      );
    }
  );

  it("fails provider verification on an unreadable environment", async () => {
    const { repository } = fixture({ error: { code: 1 } });
    await expect(
      repository.environmentProvider("owner/app", "dev")
    ).rejects.toEqual({ code: 1 });
  });
});
