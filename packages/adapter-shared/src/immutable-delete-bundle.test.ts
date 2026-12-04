import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  immutableDeleteBundleTag,
  renderImmutableDeleteBundle,
  resolveApplicationDeleteRevision,
  resolveImmutableDeleteBundle,
  verifyDeleteBundleCommit,
  verifyDeleteBundleDraft
} from "./application-delete-revision.js";
import { renderDeleteWorkflowBundle } from "./delete-workflow-templates.js";

const repo = "octo/todo";
const root = `/repos/${repo}`;
const source = "a".repeat(40);
const target = "b".repeat(40);
const input = { repo, sourceRevision: source, variant: "azure" } as const;
const tag = immutableDeleteBundleTag(source, "azure");
const releasePath = `${root}/releases/tags/${tag}`;
const template = (name: string) =>
  readFile(
    new URL(`../../../.github/extension/${name}`, import.meta.url),
    "utf8"
  );

async function fixture(includeAws = false) {
  const variant = includeAws ? "azure-aws" : "azure";
  const exactTag = immutableDeleteBundleTag(source, variant);
  const workflows = await renderDeleteWorkflowBundle(
    "Checkout preview",
    includeAws,
    source,
    template
  );
  const replies = new Map<string, unknown>([
    [
      `${root}/releases/tags/${exactTag}`,
      { tag_name: exactTag, draft: false, immutable: true }
    ],
    [
      `${root}/git/ref/tags/${exactTag}`,
      { ref: `refs/tags/${exactTag}`, object: { type: "commit", sha: target } }
    ]
  ]);
  for (const [name, id] of [
    ["delete-application.yml", 1],
    ["delete-environment.yml", 2]
  ] as const) {
    const path = `.github/workflows/${name}`;
    replies.set(`${root}/actions/workflows/${name}`, {
      id,
      path,
      state: "active"
    });
    replies.set(`${root}/contents/${path}`, { path, type: "file" });
  }
  const read = vi.fn(async (path: string) => {
    if (!replies.has(path)) throw new Error(`Not found or unreadable: ${path}`);
    return replies.get(path);
  });
  const file = vi.fn(async (owner: string, path: string, revision: string) => {
    if (owner === repo && revision === target)
      return (
        workflows[path.replace(".github/workflows/", "")]?.replaceAll(
          "\n",
          "\r\n"
        ) ?? null
      );
    if (revision === source && owner === "radius-project/ai-extensions") {
      return template(path.replace(".github/extension/", ""));
    }
    if (path.endsWith("action.yml") && /^[0-9a-f]{40}$/u.test(revision))
      return "runs:\n  using: node24\n  main: index.js";
    throw new Error(`Unexpected file: ${owner}/${path}@${revision}`);
  });
  const readRelease = vi.fn(async (path: string) => replies.get(path) ?? null);
  return { replies, workflows, read, readRelease, file };
}

describe("immutable delete bundle draft", () => {
  const releaseId = "42";
  const ref = `refs/tags/${tag}`;
  const draft = {
    id: 42,
    draft: true,
    tag_name: tag,
    target_commitish: target
  };
  const tagRef = (type: string, sha: string) => ({
    ref,
    object: { type, sha }
  });
  const check = (metadata: unknown, tagged: unknown, annotation?: unknown) =>
    verifyDeleteBundleDraft(
      { ...input, commit: target, releaseId },
      {
        read: async (path) => {
          if (path === `${root}/releases/${releaseId}`) return metadata;
          if (path === `${root}/git/tags/${source}`) return annotation;
          throw new Error(`Unexpected read: ${path}`);
        },
        readTagRef: async (path) => {
          expect(path).toBe(`${root}/git/ref/tags/${tag}`);
          return tagged;
        }
      }
    );

  it("uses the recorded full commit when the exact tag is absent", async () => {
    await expect(check(draft, null)).resolves.toBeUndefined();
    await expect(
      check({ ...draft, target_commitish: "main" }, null)
    ).rejects.toThrow("does not target the verified workflow commit");
  });

  it("uses the existing tag instead of the recorded target", async () => {
    await expect(check(draft, tagRef("commit", source))).rejects.toThrow(
      "does not target the verified workflow commit"
    );
    await expect(
      check({ ...draft, target_commitish: "main" }, tagRef("tag", source), {
        sha: source,
        object: { type: "commit", sha: target }
      })
    ).resolves.toBeUndefined();
  });

  it("rejects a response for a different tag", async () => {
    await expect(
      check(draft, { ...tagRef("commit", target), ref: `${ref}-other` })
    ).rejects.toThrow("did not resolve the exact delete workflow tag");
  });

  it.each([
    [{ commit: "main" }, "full deployment repository commit"],
    [{ repo: "octo/.." }, "owner/repo"],
    [{ repo: "octo/todo/extra" }, "owner/repo"],
    ...["0", "042", "abc", "9007199254740992"].map(
      (id) => [{ releaseId: id }, "numeric draft release ID"] as const
    )
  ] as const)(
    "rejects invalid draft inputs before reads (%j)",
    async (fields, message) => {
      const read = vi.fn(async () => {
        throw new Error("Unexpected read");
      });
      const readTagRef = vi.fn(async () => {
        throw new Error("Unexpected tag read");
      });
      await expect(
        verifyDeleteBundleDraft(
          { ...input, commit: target, releaseId, ...fields },
          { read, readTagRef }
        )
      ).rejects.toThrow(message);
      expect(read).not.toHaveBeenCalled();
      expect(readTagRef).not.toHaveBeenCalled();
    }
  );

  it.each([{ id: 43 }, { draft: false }, { tag_name: "other-tag" }])(
    "rejects a response that does not identify the expected draft (%j)",
    async (fields) => {
      await expect(check({ ...draft, ...fields }, null)).rejects.toThrow(
        "expected draft delete bundle release"
      );
    }
  );
});

describe("immutable delete bundle", () => {
  it("rejects individually valid dispatchers with different defaults", async () => {
    const ports = await fixture();
    const name = "delete-environment.yml";
    ports.workflows[name] = ports.workflows[name].replaceAll(
      "Checkout preview",
      "staging"
    );
    await expect(resolveImmutableDeleteBundle(input, ports)).rejects.toThrow(
      `does not contain the expected ${name}`
    );
  });

  it("rechecks the Azure execution job after provider detection", async () => {
    const { workflows } = await fixture();
    const dispatcher = parse(workflows["delete-environment.yml"]);
    const provider = parse(workflows["delete-environment-azure.yml"]);
    const guard = provider.jobs.delete.steps[0];
    expect(dispatcher.jobs.azure.with.expected_provider).toBe(
      "${{ inputs.expected_provider }}"
    );
    expect(provider.on.workflow_call.inputs.expected_provider).toMatchObject({
      type: "string",
      required: false,
      default: ""
    });
    expect(guard.env).toEqual({
      AZURE_CLIENT_ID: "${{ vars.AZURE_CLIENT_ID }}",
      AWS_ROLE_ARN: "${{ vars.AWS_ROLE_ARN }}",
      EXPECTED_PROVIDER: "${{ inputs.expected_provider }}"
    });
    if (process.platform !== "win32") {
      for (const [expected, azure, aws, status] of [
        ["azure", "configured", "", 0],
        ["azure", "configured", "drifted", 1],
        ["azure", "", "", 1],
        ["aws", "configured", "", 1],
        ["", "", "configured", 0]
      ] as const) {
        const run = spawnSync("bash", ["-e", "-c", guard.run], {
          encoding: "utf8",
          env: {
            EXPECTED_PROVIDER: expected,
            AZURE_CLIENT_ID: azure,
            AWS_ROLE_ARN: aws
          }
        });
        expect(run.status, run.stderr).toBe(status);
      }
    }
  });

  it("refuses a default that cannot safely be emitted into a workflow expression", async () => {
    const ports = await fixture();
    await expect(
      renderImmutableDeleteBundle("team's preview", source, "azure", ports.file)
    ).rejects.toThrow("generated default environment");
    expect(ports.file).not.toHaveBeenCalled();
  });

  it.each(["azure", "azure-aws"] as const)(
    "verifies both registered dispatchers and the real %s workflow closure at the tag commit",
    async (variant) => {
      const ports = await fixture(variant === "azure-aws");
      const exactTag = immutableDeleteBundleTag(source, variant);
      await expect(
        resolveImmutableDeleteBundle({ ...input, variant }, ports)
      ).resolves.toEqual({
        repo,
        ref: `refs/tags/${exactTag}`,
        commit: target,
        sourceRevision: source,
        variant,
        workflowIds: { application: 1, environment: 2 }
      });
      expect(ports.readRelease).toHaveBeenCalledWith(
        `${root}/releases/tags/${exactTag}`
      );
      expect(
        ports.file.mock.calls.some(
          ([, path]) => path === ".github/workflows/delete-environment-aws.yml"
        )
      ).toBe(variant === "azure-aws");
    }
  );

  it("only requests the exact release and propagates ambiguous access or absence", async () => {
    const ports = await fixture();
    ports.replies.delete(releasePath);
    await expect(
      resolveImmutableDeleteBundle(input, ports)
    ).rejects.toMatchObject({
      kind: "release-missing-or-inaccessible",
      message: expect.stringContaining("missing or inaccessible")
    });

    expect(ports.readRelease.mock.calls).toEqual([[releasePath]]);
    expect(ports.read).not.toHaveBeenCalled();
    expect(ports.file).not.toHaveBeenCalled();
  });

  it("preserves an API failure without treating it as missing setup", async () => {
    const ports = await fixture();
    const cause = new Error("GitHub release read timed out");
    ports.readRelease.mockRejectedValueOnce(cause);
    await expect(
      resolveImmutableDeleteBundle(input, ports)
    ).rejects.toMatchObject({
      kind: "invalid-or-unreadable-evidence",
      message: cause.message,
      cause
    });
    expect(ports.read).not.toHaveBeenCalled();
  });

  it("verifies the candidate commit before publication without granting a dispatch ref", async () => {
    const ports = await fixture();
    ports.replies.delete(releasePath);
    await expect(
      verifyDeleteBundleCommit({ ...input, commit: target }, ports)
    ).resolves.toEqual({
      ...input,
      commit: target,
      workflowIds: { application: 1, environment: 2 }
    });
    expect(ports.readRelease).not.toHaveBeenCalled();
    await expect(
      verifyDeleteBundleCommit({ ...input, commit: "main" }, ports)
    ).rejects.toThrow("full deployment repository commit");
  });

  it.each([
    { tag_name: "other", draft: false, immutable: true },
    { tag_name: tag, draft: true, immutable: true },
    { tag_name: tag, draft: false, immutable: false },
    { tag_name: tag, draft: false }
  ])("refuses invalid release metadata: %j", async (release) => {
    const ports = await fixture();
    ports.replies.set(releasePath, release);
    await expect(
      resolveImmutableDeleteBundle(input, ports)
    ).rejects.toMatchObject({
      kind: "invalid-or-unreadable-evidence",
      message: expect.stringContaining("not published and immutable")
    });
    expect(ports.readRelease.mock.calls).toEqual([[releasePath]]);
  });

  it("rejects moving source refs before using GitHub", async () => {
    const ports = await fixture();
    await expect(
      resolveImmutableDeleteBundle({ ...input, sourceRevision: "main" }, ports)
    ).rejects.toThrow("full Radius source commit");
    expect(ports.read).not.toHaveBeenCalled();
  });

  it("refuses a bundle variant supplied by an untyped caller", () => {
    expect(() =>
      Reflect.apply(immutableDeleteBundleTag, undefined, [source, "aws"])
    ).toThrow("Specify an Azure or Azure/AWS delete workflow bundle");
  });

  it("fails closed even when a read port rejects with no Error instance", async () => {
    const ports = await fixture();
    ports.readRelease.mockRejectedValueOnce("Unhandled API response");
    await expect(
      resolveImmutableDeleteBundle(input, ports)
    ).rejects.toMatchObject({
      kind: "invalid-or-unreadable-evidence",
      message: "The delete workflow evidence could not be verified.",
      cause: "Unhandled API response"
    });
  });

  it.each(["octo/../releases", "octo/.."])(
    "rejects a repository path that does not identify a repository: %s",
    async (repo) => {
      const ports = await fixture();
      await expect(
        resolveImmutableDeleteBundle({ ...input, repo }, ports)
      ).rejects.toThrow("GitHub repository as owner/repo");
      expect(ports.read).not.toHaveBeenCalled();
    }
  );

  it("refuses a source revision without the new environment provider fence", async () => {
    const ports = await fixture();
    const readFile = ports.file;
    await expect(
      resolveImmutableDeleteBundle(input, {
        ...ports,
        file: async (owner, path, revision) => {
          const text = await readFile(owner, path, revision);
          return (
              revision === source && path.endsWith("/delete-environment.yml")
            ) ?
              (text?.replace("${{ inputs.expected_provider }}", "''") ?? null)
            : text;
        }
      })
    ).rejects.toThrow("lack the required provider guards");
  });

  it("does not substitute deployment-repository content for unavailable trusted templates", async () => {
    const ports = await fixture();
    await expect(
      resolveImmutableDeleteBundle(input, {
        ...ports,
        file: async (owner, path, revision) =>
          revision === source && path.endsWith("/delete-environment.yml") ?
            null
          : ports.file(owner, path, revision)
      })
    ).rejects.toThrow(
      "trusted delete workflow template delete-environment.yml is unavailable"
    );
  });

  it("does not mistake the same-name branch for the release's tag", async () => {
    const ports = await fixture();
    ports.replies.set(`${root}/git/ref/tags/${tag}`, {
      ref: `refs/heads/${tag}`,
      object: { type: "commit", sha: target }
    });
    await expect(resolveImmutableDeleteBundle(input, ports)).rejects.toThrow(
      "exact delete workflow tag"
    );
  });

  it("refuses when either dispatcher is not active on the default branch", async () => {
    const ports = await fixture();
    ports.replies.set(`${root}/actions/workflows/delete-environment.yml`, {
      state: "disabled_manually"
    });
    await expect(resolveImmutableDeleteBundle(input, ports)).rejects.toThrow(
      "not registered and active"
    );
  });

  it.each([
    [
      "delete-environment.yml",
      "inputs.environment_name || inputs.environment",
      "inputs.environment_name"
    ],
    ["delete-environment.yml", "Checkout preview' }}", "Unexpected target' }}"],
    [
      "delete-application.yml",
      "default: 'Checkout preview'",
      "default: '{{unexpected}}'"
    ],
    ["delete-environment-azure.yml", "id-token: write", "id-token: none"]
  ])("rejects unexpected changes to %s (%s)", async (name, before, after) => {
    const ports = await fixture();
    expect(ports.workflows[name]).toContain(before);
    ports.workflows[name] = ports.workflows[name].replace(before, after);
    await expect(resolveImmutableDeleteBundle(input, ports)).rejects.toThrow(
      `expected ${name}`
    );
  });

  it("keeps all chat revisions invisible to the Canvas legacy scan", async () => {
    const ports = await fixture();
    const inventory = `${root}/releases?per_page=100&page=1`;
    const fetches = [
      tag,
      immutableDeleteBundleTag("c".repeat(40), "azure-aws")
    ];
    for (const names of [fetches, [...fetches].reverse()]) {
      ports.replies.set(
        inventory,
        names.map((tag_name) => ({ tag_name, draft: false, immutable: true }))
      );
      await expect(
        resolveApplicationDeleteRevision(repo, {}, ports)
      ).resolves.toEqual({ kind: "rollout" });
    }
  });
});

describe.skipIf(process.platform === "win32")(
  "environment dispatcher provider fence on the Linux runner",
  () => {
    it.each([
      ["azure", "configured", "", "azure"],
      ["azure", "", "configured", null],
      ["azure", "configured", "configured", null],
      ["azure", "", "", null],
      ["aws", "", "configured", null],
      ["", "", "configured", "aws"],
      ["", "configured", "configured", "azure"],
      ["", "", "", null]
    ])(
      "enforces expected=%s, Azure=%s, AWS=%s before provider routing",
      async (expected, azure, aws, provider) => {
        const { jobs } = parse(await template("delete-environment.yml"));
        const script: string = jobs.detect.steps[0].run;
        const directory = await mkdtemp(join(tmpdir(), "radius-provider-"));
        try {
          const output = join(directory, "output");
          await writeFile(output, "");
          const result = spawnSync("bash", ["-c", script], {
            cwd: directory,
            encoding: "utf8",
            env: {
              ...process.env,
              EXPECTED_PROVIDER: expected,
              AZURE_CLIENT_ID: azure,
              AWS_ROLE_ARN: aws,
              GITHUB_OUTPUT: "output"
            }
          });
          expect(result.error).toBeUndefined();
          expect(result.status, result.stderr).toBe(provider === null ? 1 : 0);
          const selected = await readFile(output, "utf8");
          if (provider) expect(selected).toBe(`provider=${provider}\n`);
          else expect(selected).not.toMatch(/provider=(azure|aws)/u);
        } finally {
          await rm(join(directory, "output"), { force: true });
          await rm(directory, { recursive: true });
        }
      }
    );
  }
);
