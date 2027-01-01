import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { parse } from "yaml";
import {
  immutableDeleteBundleTag,
  renderImmutableDeleteBundle,
  resolveApplicationDeleteRevision,
  resolveImmutableDeleteBundle,
  verifyDeleteBundleCommit,
  verifyDeleteBundleDraft
} from "./application-delete-revision.js";
import {
  azureOnlyDeleteWorkflows,
  renderDeleteWorkflowBundle
} from "./delete-workflow-templates.js";
import { executeImmutableApplicationDelete } from "./immutable-application-delete.js";
import type { DeploymentRow } from "@radius-project/core";
import { createDeploymentMutationClaims } from "./deployment-mutation-claims.js";
import { createApplicationDeleteRecovery } from "./application-delete-recovery.js";
import { createDeploymentDeferred } from "../test/support/deployment.js";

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

describe("unregistered immutable application deletion", () => {
  const runPath = `${root}/actions/runs/99`;
  const title = "Radius - Delete staging [radius:v1 app=todo] dep-one";
  const run = {
    id: 99,
    display_title: title,
    workflow_id: 1,
    head_sha: target,
    event: "workflow_dispatch",
    repository: { id: 64, full_name: repo },
    path: ".github/workflows/delete-application.yml",
    run_attempt: 1,
    actor: { id: 17 },
    status: "in_progress"
  };
  const deployment = {
    app: "todo",
    environment: "staging",
    provider: "azure",
    status: "deployed",
    deploymentId: "7",
    runUrl: `https://github.com/${repo}/actions/runs/12`,
    runAttempt: 1,
    identity: { state: "known", application: "todo" } as const
  };

  async function execution(aws = false) {
    const ports = await fixture(aws);
    const dir = await mkdtemp(join(tmpdir(), "radius-delete-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    ports.replies.set(root, {
      id: 64,
      full_name: repo,
      default_branch: "main"
    });
    ports.replies.set("/user", { id: 17, login: "operator" });
    ports.replies.set(`${root}/deployments?environment=staging&per_page=1`, [
      { id: 7, environment: "staging" }
    ]);
    ports.replies.set(runPath, run);
    const send = vi.fn<
      Parameters<typeof executeImmutableApplicationDelete>[0]["github"]["send"]
    >(async (_args, options) => {
      options.beforeExecute();
      return {
        code: 0,
        stdout: 'HTTP/2 200\n\n{"workflow_run_id":99}',
        stderr: ""
      };
    });
    const verifyIdentity = vi.fn(async () => {});
    const assertCurrent = vi.fn();
    const verifyApproval = vi.fn(async () => true);
    const request = {
      target: { repo, application: "todo", environment: "staging" },
      selection: { ...deployment },
      approvedLogin: "operator",
      force: false,
      github: {
        login: "operator",
        ...ports,
        read(path: string) {
          if (path.startsWith("/repos/radius-project/ai-extensions/commits/"))
            return Promise.resolve({ sha: source });
          return ports.read(path);
        },
        verifyIdentity,
        resolveDeployment: vi.fn(
          async (): Promise<DeploymentRow | null> => deployment
        ),
        send,
        redact: (value: string) => value
      },
      verifyApproval,
      recovery: createApplicationDeleteRecovery(
        createDeploymentMutationClaims(dir)
      ),
      reportError: vi.fn(),
      assertCurrent,
      now: () => 1_000_000,
      id: () => "one"
    };
    return { request, ports, send, dir };
  }

  it("shares active preparation with a separately bound delete caller in both race orders", async () => {
    const { request, send, dir } = await execution();
    const peer = createApplicationDeleteRecovery(
      createDeploymentMutationClaims(dir)
    );
    const peerTarget = {
      ...request.target,
      host: "github.com",
      repositoryId: 64
    };
    const peerGitHub = { ...request.github, reportError: request.reportError };
    const peerEntered = createDeploymentDeferred<void>();
    const releasePeer = createDeploymentDeferred<void>();
    const peerDispatch = vi.fn(async () => {
      peerEntered.resolve();
      await releasePeer.promise;
      return { kind: "refused", error: "Peer did not confirm" } as const;
    });
    const pendingPeer = peer.execute(peerTarget, peerGitHub, peerDispatch);
    try {
      await Promise.race([peerEntered.promise, pendingPeer]);
      await expect(
        executeImmutableApplicationDelete(request)
      ).resolves.toMatchObject({
        kind: "refused",
        error: expect.stringContaining("already owns")
      });
      expect(request.verifyApproval).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    } finally {
      releasePeer.resolve();
      await pendingPeer;
    }

    const approving = createDeploymentDeferred<void>();
    const approval = createDeploymentDeferred<boolean>();
    request.verifyApproval.mockImplementationOnce(async () => {
      approving.resolve();
      return approval.promise;
    });
    const pendingImmutable = executeImmutableApplicationDelete(request);
    try {
      await Promise.race([approving.promise, pendingImmutable]);
      await expect(
        peer.execute(peerTarget, peerGitHub, peerDispatch)
      ).resolves.toMatchObject({
        kind: "refused",
        error: expect.stringContaining("already owns")
      });
      expect(peerDispatch).toHaveBeenCalledOnce();
    } finally {
      approval.resolve(true);
      await pendingImmutable;
    }
    expect(await pendingImmutable).toMatchObject({
      kind: "accepted",
      runId: 99
    });
    expect(send).toHaveBeenCalledOnce();
  });

  it("refuses when the newest record behind a restored row moves before dispatch", async () => {
    const { request, send } = await execution();
    const restored: DeploymentRow = {
      ...deployment,
      deploymentId: "6",
      runUrl: `https://github.com/${repo}/actions/runs/11`,
      deleteAnchor: {
        deploymentId: "7",
        runUrl: deployment.runUrl,
        runAttempt: 1
      }
    };
    request.selection = {
      ...deployment,
      deploymentId: restored.deploymentId,
      runUrl: restored.runUrl
    };
    request.github.resolveDeployment
      .mockResolvedValueOnce(restored)
      .mockResolvedValue({
        ...restored,
        deleteAnchor: {
          deploymentId: "8",
          runUrl: deployment.runUrl,
          runAttempt: 1
        }
      });
    await expect(executeImmutableApplicationDelete(request)).rejects.toThrow(
      "could not be revalidated"
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("reconciles an earlier delete after the deployment and bundle are gone", async () => {
    const { request, ports, send } = await execution();
    await expect(
      executeImmutableApplicationDelete(request)
    ).resolves.toMatchObject({
      kind: "accepted",
      runId: 99
    });
    ports.replies.set(runPath, {
      ...run,
      status: "completed",
      conclusion: "success"
    });
    ports.file.mockRejectedValue(new Error("Bundle no longer available"));
    request.github.resolveDeployment.mockResolvedValue(null);
    await expect(
      executeImmutableApplicationDelete(request)
    ).resolves.toMatchObject({
      kind: "refused",
      error: expect.stringContaining("confirm again")
    });
    expect(send).toHaveBeenCalledOnce();
    expect(request.verifyApproval).toHaveBeenCalledOnce();
  });

  it("uses the verified workflow and tag and returns the run receipt without reading the run", async () => {
    const { request, ports, send } = await execution();
    await expect(executeImmutableApplicationDelete(request)).resolves.toEqual({
      kind: "accepted",
      runId: 99,
      dispatchedAt: 1_000_000,
      correlationId: "dep-one"
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toContain(
      `${root}/actions/workflows/1/dispatches`
    );
    expect(JSON.parse(send.mock.calls[0][1].stdin)).toMatchObject({
      ref: `refs/tags/${tag}`,
      inputs: {
        force: false,
        approved_deployment_id: "7",
        approved_run_id: "12"
      }
    });
    expect(request.verifyApproval).toHaveBeenCalledWith({
      accountId: 17,
      repositoryId: 64,
      correlationId: "dep-one",
      target: request.target,
      identity: expect.objectContaining({
        deploymentId: "7",
        runId: 12,
        runAttempt: 1
      }),
      login: request.approvedLogin,
      workflow: { ref: `refs/tags/${tag}`, commit: target, id: 1 }
    });
    expect(request.github.verifyIdentity).toHaveBeenCalledTimes(2);
    expect(ports.read).not.toHaveBeenCalledWith(runPath);
  });

  it.each([
    { approvedLogin: "other" },
    { selection: { ...deployment, deploymentId: "" } },
    { selection: { ...deployment, provider: "unknown" } },
    { selection: { ...deployment, runAttempt: 2 } }
  ])("refuses an unsafe request before dispatch (%j)", async (change) => {
    const { request, send } = await execution();
    await expect(
      executeImmutableApplicationDelete({ ...request, ...change })
    ).resolves.toMatchObject({
      kind: "refused"
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects force without reading evidence or sending", async () => {
    const { request, send } = await execution();
    await expect(
      executeImmutableApplicationDelete({ ...request, force: true })
    ).rejects.toThrow("Force deletion is not supported");
    expect(request.github.verifyIdentity).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    [1, undefined],
    [1, { artifactId: 0, digest: "a".repeat(64) }],
    [1, { artifactId: 7, digest: "not-a-digest" }],
    [2, { artifactId: 7, digest: "a".repeat(64) }]
  ] as const)(
    "refuses force for unsafe attempt or proof (%j, %j)",
    async (runAttempt, forceProof) => {
      const { request, send } = await execution();
      const failed = { ...deployment, status: "delete-failed", runAttempt };
      request.github.resolveDeployment.mockResolvedValue(failed);
      const verifyApproval = vi.fn(async () => true);
      await expect(
        executeImmutableApplicationDelete({
          ...request,
          selection: failed,
          force: true,
          forceAuthorization: {
            probeConflict: async () => ({ state: "conflict", forceProof }),
            verifyApproval
          }
        })
      ).resolves.toMatchObject({
        kind: "refused",
        error: expect.stringContaining("verifiable conflict artifact")
      });
      expect(request.verifyApproval).not.toHaveBeenCalled();
      expect(verifyApproval).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["artifact ID", { artifactId: 8 }],
    ["digest", { digest: "b".repeat(64) }]
  ] as const)(
    "refuses force when only the conflict %s changes after approval",
    async (_field, change) => {
      const { request, send } = await execution();
      const failed = { ...deployment, status: "delete-failed" };
      request.github.resolveDeployment.mockResolvedValue(failed);
      const originalProof = { artifactId: 7, digest: "a".repeat(64) };
      const probeConflict = vi
        .fn(async () => ({
          state: "conflict" as const,
          forceProof: { ...originalProof, ...change }
        }))
        .mockResolvedValueOnce({
          state: "conflict",
          forceProof: originalProof
        });
      const verifyApproval = vi.fn(async () => true);

      await expect(
        executeImmutableApplicationDelete({
          ...request,
          selection: failed,
          force: true,
          forceAuthorization: { probeConflict, verifyApproval }
        })
      ).rejects.toThrow("or its force evidence changed");
      const approved = expect.objectContaining({
        identity: expect.objectContaining({ forceProof: originalProof })
      });
      expect(request.verifyApproval).toHaveBeenCalledExactlyOnceWith(approved);
      expect(verifyApproval).toHaveBeenCalledExactlyOnceWith(approved);
      expect(probeConflict).toHaveBeenCalledTimes(2);
      expect(probeConflict.mock.invocationCallOrder[1]).toBeGreaterThan(
        verifyApproval.mock.invocationCallOrder[0]
      );
      expect(send).not.toHaveBeenCalled();
    }
  );

  it.each(["approved_force_proof", "approved-force-proof"])(
    "does not ask for force approval when the verified bundle lacks %s",
    async (missingInput) => {
      const { request, send } = await execution();
      const file = request.github.file;
      const verifyApproval = vi.fn(async () => true);
      await expect(
        executeImmutableApplicationDelete({
          ...request,
          force: true,
          github: {
            ...request.github,
            async file(...args) {
              const content = await file(...args);
              return content?.replaceAll(missingInput, "legacy-proof") ?? null;
            }
          },
          forceAuthorization: {
            probeConflict: async () => {
              throw new Error("Must not probe an incompatible bundle.");
            },
            verifyApproval
          }
        })
      ).rejects.toThrow("does not support guarded force deletion");
      expect(request.verifyApproval).not.toHaveBeenCalled();
      expect(verifyApproval).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    }
  );

  it("uses the combined bundle for an admitted AWS deployment", async () => {
    const { request, send } = await execution(true);
    const aws = { ...deployment, provider: "aws" };
    request.github.resolveDeployment.mockResolvedValue(aws);
    await expect(
      executeImmutableApplicationDelete({ ...request, selection: aws })
    ).resolves.toMatchObject({ kind: "accepted", runId: 99 });
    expect(JSON.parse(send.mock.calls[0][1].stdin)).toMatchObject({
      ref: `refs/tags/${immutableDeleteBundleTag(source, "azure-aws")}`,
      inputs: { approved_provider: "aws" }
    });
  });

  it("refuses an unavailable selection without attempting dispatch", async () => {
    const { request, send } = await execution();
    request.github.resolveDeployment.mockRejectedValue(new Error("offline"));
    await expect(
      executeImmutableApplicationDelete(request)
    ).resolves.toMatchObject({
      kind: "refused",
      error: expect.stringContaining("state-unreadable")
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses evidence from another environment", async () => {
    const { request, send } = await execution();
    request.github.resolveDeployment.mockResolvedValue({
      ...deployment,
      environment: "other"
    });
    await expect(
      executeImmutableApplicationDelete(request)
    ).resolves.toMatchObject({
      kind: "refused",
      error: expect.stringContaining("deployment changed")
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("does not accept an account change during the authorization recheck", async () => {
    const { request, send } = await execution();
    request.verifyApproval.mockImplementationOnce(async () => {
      request.github.login = "other";
      return true;
    });

    await expect(executeImmutableApplicationDelete(request)).rejects.toThrow(
      "account does not match"
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("requires a fresh affirmative reply to the dispatch-bound approval", async () => {
    const { request, send } = await execution();
    request.verifyApproval.mockResolvedValueOnce(false);
    await expect(executeImmutableApplicationDelete(request)).rejects.toThrow(
      "not explicitly approved"
    );
    expect(send).not.toHaveBeenCalled();
    await expect(
      executeImmutableApplicationDelete(request)
    ).resolves.toMatchObject({
      kind: "accepted"
    });
    expect(request.verifyApproval).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledOnce();
  });

  it("binds immutable approval and dispatch to the installation bot returned by the account reader", async () => {
    const { request, send } = await execution();
    const login = "radius-delete[bot]";
    const readAccount = vi.fn(async () => ({ id: 73, login }));
    await expect(
      executeImmutableApplicationDelete({
        ...request,
        approvedLogin: login,
        github: {
          ...request.github,
          login,
          readAccount,
          read(path) {
            if (path === "/user")
              throw new Error("Installation cannot read /user");
            return request.github.read(path);
          }
        }
      })
    ).resolves.toMatchObject({ kind: "accepted", runId: 99 });
    expect(request.verifyApproval).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 73 })
    );
    expect(readAccount).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledOnce();
  });

  it("refuses a different GitHub user ID even if the login string is unchanged", async () => {
    const { request, ports, send } = await execution();
    request.verifyApproval.mockImplementationOnce(async () => {
      ports.replies.set("/user", { id: 21, login: "operator" });
      return true;
    });
    await expect(executeImmutableApplicationDelete(request)).rejects.toThrow(
      "account changed before the approved dispatch"
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("returns a definitive dispatch refusal without checking for a run", async () => {
    const { request, ports, send } = await execution();
    send.mockImplementationOnce(async (_args, options) => {
      options.beforeExecute();
      return { code: 1, stdout: "HTTP/2 403\n\n", stderr: "forbidden" };
    });
    await expect(
      executeImmutableApplicationDelete(request)
    ).resolves.toMatchObject({
      kind: "refused",
      error: expect.stringContaining("HTTP 403")
    });
    expect(ports.read).not.toHaveBeenCalledWith(runPath);
  });

  it.each([
    [undefined, "missing or inaccessible"],
    [
      { tag_name: tag, draft: false, immutable: false },
      "published and immutable"
    ]
  ])(
    "does not fall back when bundle evidence is missing or invalid (%j)",
    async (release, message) => {
      const { request, ports, send } = await execution();
      ports.replies.set(releasePath, release);
      await expect(executeImmutableApplicationDelete(request)).rejects.toThrow(
        message
      );
      expect(send).not.toHaveBeenCalled();
    }
  );

  it("preserves pre-send cancellation even when authorization already passed", async () => {
    const { request, send } = await execution();
    const sent = vi.fn();
    request.assertCurrent
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {})
      .mockImplementation(() => {
        throw new Error("cancelled");
      });
    send.mockImplementationOnce(async (_args, options) => {
      options.beforeExecute();
      sent();
      throw new Error("unexpected send");
    });
    await expect(executeImmutableApplicationDelete(request)).rejects.toThrow(
      "cancelled"
    );
    expect(sent).not.toHaveBeenCalled();
  });

  it("rechecks the source attempt after the authorization callback", async () => {
    const { request, send } = await execution();
    request.verifyApproval.mockImplementationOnce(async () => {
      request.selection.runAttempt = 2;
      request.github.resolveDeployment.mockResolvedValue({
        ...deployment,
        runAttempt: 2
      });
      return true;
    });
    await expect(executeImmutableApplicationDelete(request)).rejects.toThrow(
      "approved deployment changed"
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("uses the original AWS target across identity verification", async () => {
    const { request, send } = await execution(true);
    request.selection.provider = "aws";
    request.github.resolveDeployment.mockResolvedValue({
      ...deployment,
      provider: "aws"
    });
    request.github.verifyIdentity.mockImplementationOnce(async () => {
      request.target.repo = "fixture/other";
      request.target.environment = "another";
    });
    await expect(
      executeImmutableApplicationDelete(request)
    ).resolves.toMatchObject({
      kind: "accepted",
      runId: 99
    });
    expect(send.mock.calls[0][0]).toContain(
      `${root}/actions/workflows/1/dispatches`
    );
    expect(JSON.parse(send.mock.calls[0][1].stdin)).toMatchObject({
      ref: `refs/tags/${immutableDeleteBundleTag(source, "azure-aws")}`,
      inputs: { environment: "staging", approved_provider: "aws" }
    });
  });

  it("returns the saved link without reading run evidence that is not readable yet", async () => {
    const { request, ports, send, dir } = await execution();
    ports.replies.delete(runPath);
    await expect(
      executeImmutableApplicationDelete(request)
    ).resolves.toMatchObject({
      kind: "accepted",
      correlationId: "dep-one",
      runId: 99
    });
    expect(ports.read).not.toHaveBeenCalledWith(runPath);
    expect(request.reportError).not.toHaveBeenCalled();
    expect(
      createDeploymentMutationClaims(dir).acquireTransient({
        ...request.target,
        host: "github.com",
        repositoryId: 64
      })
    ).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    { id: 100 },
    { event: "push" },
    { head_sha: source },
    { workflow_id: 2 },
    { display_title: "another request" },
    { repository: undefined },
    { repository: { full_name: "fixture/other" } }
  ])(
    "does not settle a saved receipt when reconciliation finds unrelated run evidence (%j)",
    async (change) => {
      const { request, ports, send, dir } = await execution();
      ports.replies.set(runPath, {
        ...run,
        status: "completed",
        conclusion: "success",
        ...change
      });
      await expect(
        executeImmutableApplicationDelete(request)
      ).resolves.toMatchObject({
        kind: "accepted",
        correlationId: "dep-one",
        runId: 99
      });
      await expect(
        executeImmutableApplicationDelete(request)
      ).resolves.toMatchObject({
        kind: "refused",
        error: expect.stringContaining("(dep-one)")
      });
      expect(ports.read).toHaveBeenCalledWith(runPath);
      expect(
        createDeploymentMutationClaims(dir).acquireTransient({
          ...request.target,
          host: "github.com",
          repositoryId: 64
        })
      ).toBeNull();
      expect(send).toHaveBeenCalledTimes(1);
    }
  );

  describe.each(["lost response", "HTTP 204"] as const)(
    "%s",
    (acknowledgement) => {
      it.each([
        ["unique", 1, [run], "accepted"],
        ["unique with mismatched details", 1, [run], "uncertain"],
        ["duplicate", 2, [run, { ...run, id: 100 }], "uncertain"],
        ["incomplete page", 2, [run], "uncertain"],
        ["run not listed yet", 0, [], "uncertain"],
        ["missing identifier", 1, [{ ...run, id: null }], "uncertain"],
        ["mixed valid and malformed", 2, [run, { id: 100 }], "uncertain"],
        ["mixed valid and null", 2, [run, null], "uncertain"],
        [
          "invalid nonmatching identifier",
          2,
          [run, { id: "100", display_title: "other" }],
          "uncertain"
        ],
        ["malformed history", 0, null, "uncertain"],
        ["not a history object", 0, null, "uncertain"]
      ] as const)(
        "reconciles an indeterminate send only with unique exact evidence (%s)",
        async (name, count, runs, kind) => {
          const { request, ports, send } = await execution();
          if (name === "unique with mismatched details")
            ports.replies.set(runPath, { ...run, head_sha: source });
          send.mockImplementationOnce(async (_args, options) => {
            options.beforeExecute();
            if (acknowledgement === "lost response")
              throw new Error("lost response");
            return { code: 0, stdout: "HTTP/2 204\n\n", stderr: "" };
          });
          const search = new URLSearchParams({
            event: "workflow_dispatch",
            created: `${new Date(400_000).toISOString()}..${new Date(1_600_000).toISOString()}`,
            per_page: "100",
            page: "1"
          });
          const history = `${root}/actions/workflows/1/runs?${search}`;
          ports.replies.set(
            history,
            name === "not a history object" ?
              []
            : {
                total_count: count,
                workflow_runs: runs
              }
          );
          await expect(
            executeImmutableApplicationDelete(request)
          ).resolves.toMatchObject(
            kind === "accepted" ?
              { kind: "accepted", runId: 99 }
            : {
                kind: "uncertain",
                correlationId: "dep-one",
                error: expect.stringContaining("The target remains blocked")
              }
          );
          expect(
            ports.read.mock.calls.filter(([path]) => path === history)
          ).toHaveLength(1);
          expect(send).toHaveBeenCalledTimes(1);
        }
      );
    }
  );
});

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
    expect(guard.env).toMatchObject({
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

  it("rechecks the AWS execution job after provider detection", async () => {
    const { workflows } = await fixture(true);
    const dispatcher = parse(workflows["delete-environment.yml"]);
    const provider = parse(workflows["delete-environment-aws.yml"]);
    const guard = provider.jobs.delete.steps[0];
    expect(dispatcher.jobs.aws.with.expected_provider).toBe(
      "${{ inputs.expected_provider }}"
    );
    expect(provider.on.workflow_call.inputs.expected_provider).toMatchObject({
      type: "string",
      required: false,
      default: ""
    });
    expect(guard.env).toMatchObject({
      AZURE_CLIENT_ID: "${{ vars.AZURE_CLIENT_ID }}",
      AWS_ROLE_ARN: "${{ vars.AWS_ROLE_ARN }}",
      EXPECTED_PROVIDER: "${{ inputs.expected_provider }}"
    });
    if (process.platform !== "win32") {
      for (const [expected, azure, aws, status] of [
        ["aws", "", "configured", 0],
        ["aws", "repo-level", "configured", 1],
        ["aws", "", "", 1],
        ["azure", "", "configured", 1],
        ["", "configured", "configured", 0]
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

  it("derives the Azure-only bundle from the AWS-aware one", async () => {
    const full = await renderDeleteWorkflowBundle(
      "Preview",
      true,
      source,
      template
    );
    expect(azureOnlyDeleteWorkflows(full)).toEqual(
      await renderDeleteWorkflowBundle("Preview", false, source, template)
    );
  });

  it.each([
    ["leaves an AWS job", "  AWS:"],
    ["hides an AWS reference under another job name", "  cloud:"]
  ])("refuses Azure bundle dispatcher drift that %s", async (_label, job) => {
    await expect(
      renderDeleteWorkflowBundle("Preview", false, source, async (name) => {
        const body = await template(name);
        return name === "delete-application.yml" ?
            body.replace("  aws:", job)
          : body;
      })
    ).rejects.toThrow(/must not contain an AWS job or workflow reference/u);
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
        resolveApplicationDeleteRevision(repo, [{}], ports)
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
      ["aws", "", "configured", "aws"],
      ["aws", "configured", "configured", null],
      ["aws", "configured", "", null],
      ["aws", "", "", null],
      ["gcp", "configured", "", null],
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
