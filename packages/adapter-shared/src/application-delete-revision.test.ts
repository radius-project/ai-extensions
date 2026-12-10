import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import {
  matchesApplicationDeleteWorkflow,
  resolveApplicationDeleteRevision,
  resolveDeleteTemplateCommit
} from "./application-delete-revision.js";

const repo = "octo/todo";
const root = `/repos/${repo}`;
const tag = "radius-delete-workflows-v1";
const ref = `refs/tags/${tag}`;
const commit = "a".repeat(40);
const annotation = "b".repeat(40);
const action = "c".repeat(40);
const dispatcher = ".github/workflows/delete-application.yml";
const provider = ".github/workflows/delete-azure.yml";

describe("resolveDeleteTemplateCommit", () => {
  it("uses a pinned template commit without a network lookup", async () => {
    const read = vi.fn(async () => {
      throw new Error("Unexpected lookup");
    });
    await expect(resolveDeleteTemplateCommit(read, commit)).resolves.toBe(
      commit
    );
    expect(read).not.toHaveBeenCalled();
  });

  it.each([null, [], {}, { sha: 42 }, { sha: "main" }])(
    "does not accept an invalid resolved SHA: %j",
    async (response) => {
      await expect(
        resolveDeleteTemplateCommit(async () => response, "release/current")
      ).rejects.toThrow(
        /invalid application deletion evidence|could not resolve/i
      );
    }
  );

  it("resolves an encoded template ref to an exact commit", async () => {
    const read = vi.fn(async () => ({ sha: commit }));
    await expect(
      resolveDeleteTemplateCommit(read, "release/current")
    ).resolves.toBe(commit);
    expect(read).toHaveBeenCalledExactlyOnceWith(
      "/repos/radius-project/ai-extensions/commits/release%2Fcurrent"
    );
  });
});
const workflows = {
  "delete-application.yml":
    "jobs:\n  azure:\n    uses: ./.github/workflows/delete-azure.yml",
  "delete-azure.yml": `jobs:\n  delete:\n    steps:\n      - uses: octo/composite/path@${action}`
};

function fixture() {
  const responses = new Map<string, unknown>([
    [
      `${root}/releases?per_page=100&page=1`,
      [{ tag_name: tag, draft: false, immutable: true }]
    ],
    [
      `${root}/git/ref/tags/${tag}`,
      { ref, object: { type: "tag", sha: annotation } }
    ],
    [
      `${root}/git/tags/${annotation}`,
      { sha: annotation, object: { type: "commit", sha: commit } }
    ],
    [
      `${root}/actions/workflows/delete-application.yml`,
      { state: "active", id: 8, path: dispatcher }
    ],
    [`${root}/contents/${dispatcher}`, { type: "file", path: dispatcher }]
  ]);
  const files = new Map([
    [`${repo}/${dispatcher}@${commit}`, workflows["delete-application.yml"]],
    [`${repo}/${provider}@${commit}`, workflows["delete-azure.yml"]],
    [`octo/composite/path/action.yml@${action}`, "runs:\n  using: composite"]
  ]);
  return {
    responses,
    files,
    read: vi.fn(async (path: string) => {
      if (!responses.has(path)) throw new Error(`Unexpected read: ${path}`);
      return responses.get(path);
    }),
    file: vi.fn(
      async (owner: string, path: string, revision: string) =>
        files.get(`${owner}/${path}@${revision}`) ?? null
    )
  };
}

describe("verified delete workflow revision", () => {
  it("matches the shipped dispatcher across rendered environment names", async () => {
    const template = await readFile(
      new URL(
        "../../../.github/extension/delete-application.yml",
        import.meta.url
      ),
      "utf8"
    );
    expect(
      matchesApplicationDeleteWorkflow(
        "delete-application.yml",
        template.replaceAll("{{ENV}}", "production"),
        template.replaceAll("{{ENV}}", "preview")
      )
    ).toBe(true);
  });

  it("requires the expected dispatcher in the supplied workflow inventory", async () => {
    await expect(
      resolveApplicationDeleteRevision(
        repo,
        [{ "delete-azure.yml": workflows["delete-azure.yml"] }],
        fixture()
      )
    ).rejects.toThrow("expected delete dispatcher");
  });

  // The release holds workflows committed before AWS: no AWS job, no AWS file.
  const withAws = {
    "delete-application.yml": `${workflows["delete-application.yml"]}\n  aws:\n    uses: ./.github/workflows/delete-aws.yml`,
    "delete-azure.yml": workflows["delete-azure.yml"],
    "delete-aws.yml": workflows["delete-azure.yml"]
  };

  it("verifies a release committed before AWS against the Azure-only set", async () => {
    await expect(
      resolveApplicationDeleteRevision(repo, [withAws, workflows], fixture())
    ).resolves.toMatchObject({ kind: "verified", ref, commit });
  });

  it("refuses a release committed before AWS when only the AWS set is allowed", async () => {
    await expect(
      resolveApplicationDeleteRevision(repo, [withAws], fixture())
    ).rejects.toThrow(
      "The immutable release does not contain the expected delete-application.yml."
    );
  });

  it("checks the first set when the release has no dispatcher", async () => {
    const ports = fixture();
    ports.files.delete(`${repo}/${dispatcher}@${commit}`);
    await expect(
      resolveApplicationDeleteRevision(repo, [withAws, workflows], ports)
    ).rejects.toThrow(
      "The immutable release does not contain the expected delete-application.yml."
    );
  });

  it("skips a set without a dispatcher when choosing", async () => {
    await expect(
      resolveApplicationDeleteRevision(
        repo,
        [{ "delete-azure.yml": workflows["delete-azure.yml"] }, workflows],
        fixture()
      )
    ).resolves.toMatchObject({ kind: "verified", ref, commit });
  });

  it("verifies a release with the AWS job against the full set", async () => {
    const ports = fixture();
    ports.files.set(
      `${repo}/${dispatcher}@${commit}`,
      withAws["delete-application.yml"]
    );
    ports.files.set(
      `${repo}/.github/workflows/delete-aws.yml@${commit}`,
      withAws["delete-aws.yml"]
    );
    await expect(
      resolveApplicationDeleteRevision(repo, [withAws, workflows], ports)
    ).resolves.toMatchObject({ kind: "verified", ref, commit });
    expect(ports.file).toHaveBeenCalledWith(
      repo,
      ".github/workflows/delete-aws.yml",
      commit
    );
  });

  it("checks a pinned action only once even when several steps use it", async () => {
    const ports = fixture();
    const duplicateUses = {
      ...workflows,
      "delete-azure.yml": `${workflows["delete-azure.yml"]}\n      - uses: octo/composite/path@${action}`
    };
    ports.files.set(
      `${repo}/${provider}@${commit}`,
      duplicateUses["delete-azure.yml"]
    );
    await expect(
      resolveApplicationDeleteRevision(repo, [duplicateUses], ports)
    ).resolves.toMatchObject({ kind: "verified", ref });
    expect(
      ports.file.mock.calls.filter(([owner]) => owner === "octo/composite")
    ).toHaveLength(1);
  });

  it("uses an exact qualified tag and walks its pinned action manifests", async () => {
    const ports = fixture();
    await expect(
      resolveApplicationDeleteRevision(repo, [workflows], ports)
    ).resolves.toEqual({
      kind: "verified",
      ref,
      commit,
      workflowId: 8
    });
    expect(ports.file).toHaveBeenCalledWith(repo, provider, commit);
    expect(ports.file).toHaveBeenCalledWith(
      "octo/composite",
      "path/action.yml",
      action
    );
  });

  it("allows rollout only when the complete inventory has no eligible immutable release", async () => {
    const ports = fixture();
    ports.responses.set(`${root}/releases?per_page=100&page=1`, [
      { tag_name: tag, draft: false, immutable: false }
    ]);
    await expect(
      resolveApplicationDeleteRevision(repo, [workflows], ports)
    ).resolves.toEqual({ kind: "rollout" });
    expect(ports.file).not.toHaveBeenCalled();
    ports.responses.set(`${root}/releases?per_page=100&page=1`, [
      { tag_name: tag, draft: false }
    ]);
    await expect(
      resolveApplicationDeleteRevision(repo, [workflows], ports)
    ).rejects.toThrow("immutable");
  });

  it("finds a later immutable release after a full page of older releases", async () => {
    const ports = fixture();
    ports.responses.set(
      `${root}/releases?per_page=100&page=1`,
      Array.from({ length: 100 }, (_, index) => ({
        tag_name: `unrelated-${index}`,
        draft: false
      }))
    );
    ports.responses.set(`${root}/releases?per_page=100&page=2`, [
      { tag_name: tag, draft: false, immutable: true }
    ]);
    await expect(
      resolveApplicationDeleteRevision(repo, [workflows], ports)
    ).resolves.toMatchObject({ kind: "verified", ref });
  });

  it("fails closed when the release inventory exceeds the verification limit", async () => {
    const ports = fixture();
    for (let page = 1; page <= 10; page++) {
      ports.responses.set(
        `${root}/releases?per_page=100&page=${page}`,
        Array.from({ length: 100 }, (_, index) => ({
          tag_name: `unrelated-${page}-${index}`,
          draft: false
        }))
      );
    }
    await expect(
      resolveApplicationDeleteRevision(repo, [workflows], ports)
    ).rejects.toThrow("inventory is incomplete");
    expect(ports.file).not.toHaveBeenCalled();
  });

  it("accepts only the dispatcher's environment default as a rollout difference", async () => {
    const ports = fixture();
    const configured = (environment: string) =>
      [
        "on:",
        "  workflow_dispatch:",
        "    inputs:",
        "      environment:",
        `        default: '${environment}'`,
        "jobs:",
        "  azure:",
        "    uses: ./.github/workflows/delete-azure.yml",
        "    with:",
        `      environment: \${{ inputs.environment || '${environment}' }}`
      ].join("\n");
    ports.files.set(`${repo}/${dispatcher}@${commit}`, configured("prod"));
    await expect(
      resolveApplicationDeleteRevision(
        repo,
        [{ ...workflows, "delete-application.yml": configured("dev") }],
        ports
      )
    ).resolves.toMatchObject({ kind: "verified", ref });
  });

  it("verifies an action.yaml manifest and its pinned nested action", async () => {
    const ports = fixture();
    const manifest = `octo/composite/path/action.yml@${action}`;
    ports.files.delete(manifest);
    ports.files.set(
      manifest.replace("action.yml", "action.yaml"),
      `runs:\n  using: composite\n  steps:\n    - uses: octo/nested@${commit}`
    );
    ports.files.set(
      `octo/nested/action.yml@${commit}`,
      "runs:\n  using: node24"
    );
    await expect(
      resolveApplicationDeleteRevision(repo, [workflows], ports)
    ).resolves.toMatchObject({ kind: "verified", ref });
    expect(ports.file).toHaveBeenCalledWith(
      "octo/nested",
      "action.yml",
      commit
    );
  });

  it.each([
    "wrong ref",
    "malformed release inventory",
    "malformed release evidence",
    "invalid release metadata",
    "invalid tag object",
    "mismatched annotation",
    "non-commit tag",
    "inactive dispatcher",
    "missing default dispatcher",
    "different provider",
    "missing action manifest",
    "floating transitive action",
    "non-string transitive action",
    "traversing transitive action",
    "over-limit action chain"
  ] as const)(
    "refuses %s instead of dispatching from the default branch",
    async (kind) => {
      const ports = fixture();
      if (kind === "wrong ref")
        ports.responses.set(`${root}/git/ref/tags/${tag}`, {
          ref: `refs/heads/${tag}`
        });
      if (kind === "malformed release inventory")
        ports.responses.set(`${root}/releases?per_page=100&page=1`, {});
      if (kind === "malformed release evidence")
        ports.responses.set(`${root}/releases?per_page=100&page=1`, [null]);
      if (kind === "invalid release metadata")
        ports.responses.set(`${root}/releases?per_page=100&page=1`, [
          { tag_name: tag, draft: "false" }
        ]);
      if (kind === "invalid tag object")
        ports.responses.set(`${root}/git/ref/tags/${tag}`, {
          ref,
          object: { type: "tag", sha: "short" }
        });
      if (kind === "mismatched annotation")
        ports.responses.set(`${root}/git/tags/${annotation}`, { sha: commit });
      if (kind === "non-commit tag")
        ports.responses.set(`${root}/git/tags/${annotation}`, {
          sha: annotation,
          object: { type: "tree", sha: commit }
        });
      if (kind === "inactive dispatcher")
        ports.responses.set(
          `${root}/actions/workflows/delete-application.yml`,
          {
            state: "disabled_manually",
            id: 8,
            path: dispatcher
          }
        );
      if (kind === "missing default dispatcher")
        ports.responses.set(`${root}/contents/${dispatcher}`, { type: "dir" });
      if (kind === "different provider")
        ports.files.set(`${repo}/${provider}@${commit}`, "jobs: {}");
      if (kind === "missing action manifest")
        ports.files.delete(`octo/composite/path/action.yml@${action}`);
      if (kind === "floating transitive action")
        ports.files.set(
          `octo/composite/path/action.yml@${action}`,
          "runs:\n  steps:\n    - uses: octo/other@main"
        );
      if (kind === "non-string transitive action")
        ports.files.set(
          `octo/composite/path/action.yml@${action}`,
          "runs:\n  steps:\n    - uses: true"
        );
      if (kind === "traversing transitive action")
        ports.files.set(
          `octo/composite/path/action.yml@${action}`,
          `runs:\n  steps:\n    - uses: octo/other/path/../action@${commit}`
        );
      if (kind === "over-limit action chain") {
        const uses = Array.from({ length: 64 }, (_, index) => {
          const nested = `octo/action-${index}`;
          ports.files.set(
            `${nested}/action.yml@${commit}`,
            "runs:\n  using: node24"
          );
          return `    - uses: ${nested}@${commit}`;
        });
        ports.files.set(
          `octo/composite/path/action.yml@${action}`,
          ["runs:", "  steps:", ...uses].join("\n")
        );
      }
      await expect(
        resolveApplicationDeleteRevision(repo, [workflows], ports)
      ).rejects.toThrow();
    }
  );
});
