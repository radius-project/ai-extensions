import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeploymentAdmissionStore } from "@radius-project/adapter-shared";
import { describe, expect, it, vi } from "vitest";
import type { SelectedGhExecutor } from "../../gh.js";
import {
  assertOriginalFailedDeleteRun,
  createSelectedDeleteGitHub,
  executeGuardedApplicationDelete,
  readDeleteRepository,
  reconcilePendingDeployment,
  resolveDeleteTemplateCommit
} from "./guarded-application-delete.js";

const repo = "octo/todo";
const sha = "a".repeat(40);
const tag = "radius-delete-workflows-v1";
const dispatcher = "delete-application.yml";
const workflowPath = `.github/workflows/${dispatcher}`;
const providerPath = ".github/workflows/delete-azure.yml";
const workflows = {
  [dispatcher]:
    "jobs:\n  azure:\n    uses: ./.github/workflows/delete-azure.yml\n",
  "delete-azure.yml": "jobs:\n  delete:\n    steps: []\n"
};
const encode = (path: string, content: string) => ({
  path,
  type: "file",
  sha,
  encoding: "base64",
  size: Buffer.byteLength(content),
  content: Buffer.from(content).toString("base64")
});

function selectedExecutor(run: SelectedGhExecutor["run"]): SelectedGhExecutor {
  return {
    login: "octocat",
    credentialSource: "injected",
    scopes: ["workflow"],
    requiresKeyringSwitch: false,
    run,
    runOrThrow: (args, _message, options) => run(args, options),
    verifyIdentity: async () => {},
    packageCredentials: () => {
      throw new Error("Unexpected package access");
    },
    redact: (value) => value.replace("opaque-witness", "[redacted]"),
    errorMessage: String
  };
}

describe("guarded application delete dispatch", () => {
  it("uses a pinned template commit without a network lookup", async () => {
    const read = vi.fn(async () => {
      throw new Error("Unexpected lookup");
    });
    await expect(resolveDeleteTemplateCommit(read, sha)).resolves.toBe(sha);
    expect(read).not.toHaveBeenCalled();
  });

  it.each([null, [], { sha: 42 }, { sha: "main" }])(
    "does not accept an invalid resolved SHA: %j",
    async (response) => {
      await expect(
        resolveDeleteTemplateCommit(async () => response, "release/current")
      ).rejects.toThrow(
        /invalid application deletion evidence|could not resolve/i
      );
    }
  );

  it("resolves a template ref to an exact commit", async () => {
    const read = vi.fn(async () => ({ sha }));
    await expect(
      resolveDeleteTemplateCommit(read, "release/current")
    ).resolves.toBe(sha);
    expect(read).toHaveBeenCalledExactlyOnceWith(
      "/repos/radius-project/ai-extensions/commits/release%2Fcurrent"
    );
  });

  it.each([
    ["missing pages", [], "run history"],
    ["missing runs", [{}], "history page"],
    ["incomplete run", [{ workflow_runs: [{ id: 8 }] }], "run identity"]
  ] as const)(
    "fails closed during discovery with %s",
    async (_label, payload, detail) => {
      const github = createSelectedDeleteGitHub(
        selectedExecutor(async () => ({
          code: 0,
          stdout: JSON.stringify(payload),
          stderr: ""
        }))
      );
      await expect(
        github.discover(repo, "title", 1800000000000)
      ).rejects.toThrow(detail);
    }
  );

  it("does not accept metadata for a different repository", async () => {
    await expect(
      readDeleteRepository(repo, async () => ({
        id: 5,
        full_name: "octo/other",
        default_branch: "main"
      }))
    ).rejects.toThrow("could not verify");
  });

  it("redacts account-scoped GitHub errors and does not turn them into missing evidence", async () => {
    const github = createSelectedDeleteGitHub(
      selectedExecutor(async () => ({
        code: 1,
        stdout: "",
        stderr: "opaque-witness (HTTP 403)"
      }))
    );
    await expect(github.read(`/repos/${repo}`)).rejects.toThrow(
      "[redacted] (HTTP 403)"
    );
    await expect(github.file(repo, workflowPath, sha)).rejects.toThrow(
      "Could not read the committed"
    );
  });

  it.each([
    [
      "a directory",
      { ...encode(workflowPath, "jobs: {}"), type: "dir" },
      "incomplete"
    ],
    ["a wrong path", encode(providerPath, "jobs: {}"), "incomplete"],
    [
      "a truncated file",
      { ...encode(workflowPath, "jobs: {}"), size: 20 },
      "invalid"
    ]
  ] as const)(
    "refuses %s as committed workflow evidence",
    async (_label, payload, diagnostic) => {
      const github = createSelectedDeleteGitHub(
        selectedExecutor(async () => ({
          code: 0,
          stdout: JSON.stringify(payload),
          stderr: ""
        }))
      );
      await expect(github.file(repo, workflowPath, sha)).rejects.toThrow(
        diagnostic
      );
    }
  );

  it("does not pick an arbitrary match when run discovery sees duplicate evidence", async () => {
    const runs = [8, 9].map((id) => ({ id, display_title: "same-title" }));
    const github = createSelectedDeleteGitHub(
      selectedExecutor(async () => ({
        code: 0,
        stdout: JSON.stringify([{ workflow_runs: runs }]),
        stderr: ""
      }))
    );
    await expect(
      github.discover(repo, "same-title", 1800000000000)
    ).rejects.toThrow("cannot be identified uniquely");
  });

  it.each([
    ["missing count", [{ workflow_runs: [] }], "complete"],
    [
      "count changes",
      [
        { total_count: 1, workflow_runs: [] },
        { total_count: 2, workflow_runs: [] }
      ],
      "complete"
    ],
    [
      "duplicate IDs",
      [
        {
          total_count: 2,
          workflow_runs: [
            { id: 8, display_title: "one" },
            { id: 8, display_title: "two" }
          ]
        }
      ],
      "duplicate"
    ]
  ] as const)(
    "refuses complete discovery proof with %s",
    async (_name, history, error) => {
      const github = createSelectedDeleteGitHub(
        selectedExecutor(async () => ({
          code: 0,
          stdout: JSON.stringify(history),
          stderr: ""
        }))
      );
      await expect(
        github.discover(repo, "target", 1800000000000, undefined, true)
      ).rejects.toThrow(error);
    }
  );

  it("accepts force evidence tied to the original terminal failure", async () => {
    await expect(
      assertOriginalFailedDeleteRun(repo, 8, async () => ({
        id: 8,
        run_attempt: 1,
        repository: { full_name: repo, id: 5 },
        event: "workflow_dispatch",
        path: workflowPath,
        status: "completed",
        conclusion: "failure"
      }))
    ).resolves.toBeUndefined();
  });

  it("refuses force evidence for a failed run that has been rerun", async () => {
    const read = vi.fn(async () => ({
      id: 8,
      run_attempt: 2,
      repository: { full_name: repo, id: 5 },
      event: "workflow_dispatch",
      path: workflowPath,
      status: "completed",
      conclusion: "failure"
    }));
    await expect(assertOriginalFailedDeleteRun(repo, 8, read)).rejects.toThrow(
      "A re-run cannot prove"
    );
    expect(read).toHaveBeenCalledExactlyOnceWith(
      `/repos/${repo}/actions/runs/8`
    );
  });
  it.each([
    { id: 9 },
    { repository: { full_name: "octo/other" } },
    { repository: { full_name: 17 } },
    { event: "push" },
    { path: ".github/workflows/another.yml" },
    { status: 42 },
    { status: "in_progress" },
    { conclusion: "success" }
  ])("rejects terminal evidence from an unapproved run %#", async (changes) => {
    await expect(
      assertOriginalFailedDeleteRun(repo, 8, async () => ({
        id: 8,
        run_attempt: 1,
        repository: { full_name: repo },
        event: "workflow_dispatch",
        path: workflowPath,
        status: "completed",
        conclusion: "failure",
        ...changes
      }))
    ).rejects.toThrow("requires the original failed delete run");
  });
  it.each([
    "accepted",
    "ordinary delete",
    "missing force proof",
    "invalid artifact id",
    "invalid digest",
    "unsupported provider",
    "disabled provider",
    "long run title",
    "malformed history",
    "accepted without details",
    "definitive rejection",
    "rate limited",
    "rate limited invalid delay",
    "rate limited no delay",
    "ambiguous rate limit",
    "server failure",
    "invalid run details",
    "malformed run details",
    "lost response",
    "uncertain",
    "before execution",
    "approval revoked under lease",
    "reservation retired before the dispatch arm",
    "deploy acquires during preflight",
    "newer record",
    "rollout",
    "rollout installs missing workflows",
    "rollout updated dispatcher still registering",
    "rollout inactive dispatcher",
    "rollout cannot write the dispatcher",
    "rollout cannot verify the branch commit",
    "rollout branch changed",
    "original attempt"
  ] as const)("guards dispatch when the outcome is %s", async (outcome) => {
    const directory = await mkdtemp(join(tmpdir(), "radius-delete-admission-"));
    try {
      const store = createDeploymentAdmissionStore(directory);
      const otherProcess = createDeploymentAdmissionStore(directory);
      const key = { host: "github.com", repositoryId: 5, environment: "dev" };
      const deployRecord = {
        workflow: "run-rad-commands.yml",
        account: "deployer",
        application: "todo",
        environment: "dev",
        correlation: "dep-other",
        startedAt: 1800000000000
      };
      const rollout = outcome.startsWith("rollout");
      const force = outcome !== "ordinary delete";
      const installs = outcome === "rollout installs missing workflows";
      const updates =
        outcome === "rollout updated dispatcher still registering" ||
        outcome === "rollout cannot write the dispatcher";
      const writes: string[] = [];
      const sleep = vi.fn(async (_delay: number) => {});
      const post = vi.fn(async () => {
        expect((await store.read(key))?.record).toMatchObject({
          approvedRunId: 7,
          deploymentId: "42",
          account: "octocat"
        });
        if (outcome === "lost response") throw new Error("Connection dropped");
        const responses = {
          accepted: [200, '{"workflow_run_id":8}'],
          "ordinary delete": [200, '{"workflow_run_id":8}'],
          "accepted without details": [204, ""],
          "definitive rejection": [403, '{"message":"Forbidden"}'],
          "rollout updated dispatcher still registering": [
            422,
            '{"message":"Unexpected inputs provided: [approved_force_proof]"}'
          ],
          "rate limited": [429, '{"message":"Rate limited"}'],
          "rate limited invalid delay": [429, '{"message":"Rate limited"}'],
          "rate limited no delay": [429, '{"message":"Rate limited"}'],
          "ambiguous rate limit": [429, "HTTP/2 502\r\n\r\n"],
          "server failure": [503, '{"message":"Unavailable"}'],
          "invalid run details": [200, '{"workflow_run_id":"8"}'],
          "malformed run details": [200, '{"workflow_run_id":']
        } as const;
        if (!(outcome in responses))
          return { code: 1, stdout: "", stderr: "timed out", timedOut: true };
        const statusAndBody = Object.entries(responses).find(
          ([name]) => name === outcome
        )?.[1];
        if (!statusAndBody) throw new Error(`Unexpected outcome: ${outcome}`);
        const [status, body] = statusAndBody;
        const retry =
          outcome === "rate limited" ? "Retry-After: 30\r\n"
          : outcome === "rate limited invalid delay" ? "Retry-After: -1\r\n"
          : "";
        return {
          code: status >= 400 ? 1 : 0,
          stdout: `HTTP/2.0 ${status}\r\nContent-Type: application/json\r\n${retry}\r\n${body}`,
          stderr: status === 403 ? "workflow scope required" : ""
        };
      });
      const run: SelectedGhExecutor["run"] = async (args, options) => {
        if (args.includes("POST") && outcome === "before execution")
          throw new Error("Execution did not start");
        options?.beforeExecute?.();
        const route = args.find((arg) => arg.startsWith("/repos/"));
        if (
          outcome === "deploy acquires during preflight" &&
          route === `/repos/${repo}/contents/${providerPath}?ref=${sha}`
        )
          expect(await otherProcess.acquire(key, deployRecord)).not.toBeNull();
        if (args.includes("PUT")) {
          expect(installs || updates).toBe(true);
          const name =
            route === `/repos/${repo}/contents/${workflowPath}` ? dispatcher : (
              "delete-azure.yml"
            );
          expect(route).toBe(
            `/repos/${repo}/contents/.github/workflows/${name}`
          );
          expect(JSON.parse(options?.stdin ?? "")).toMatchObject({
            branch: "main",
            content: Buffer.from(workflows[name]).toString("base64"),
            ...(updates ? { sha } : {})
          });
          writes.push(name);
          if (outcome === "rollout cannot write the dispatcher")
            return { code: 1, stdout: "", stderr: "Protected branch" };
          return { code: 0, stdout: "", stderr: "" };
        }
        if (args.includes("POST")) {
          expect(route).toBe(`/repos/${repo}/actions/workflows/21/dispatches`);
          const dispatched = JSON.parse(options?.stdin ?? "");
          expect(dispatched).toEqual({
            ref: rollout ? "refs/heads/main" : `refs/tags/${tag}`,
            return_run_details: true,
            inputs: {
              environment: "dev",
              application: "todo",
              force,
              approved_deployment_id: "42",
              approved_run_id: "7",
              approved_run_attempt: "1",
              approved_provider: "azure",
              ...(force ? { approved_force_proof: `9:${"a".repeat(64)}` } : {}),
              correlation_id: "dep-test"
            }
          });
          if (!force)
            expect(dispatched.inputs).not.toHaveProperty(
              "approved_force_proof"
            );
          return post();
        }
        const read = new Map([
          [
            `/repos/${repo}`,
            { id: 5, full_name: repo, default_branch: "main" }
          ],
          [
            `/repos/${repo}/releases?per_page=100&page=1`,
            rollout ? [] : [{ tag_name: tag, draft: false, immutable: true }]
          ],
          [
            `/repos/${repo}/git/ref/tags/${tag}`,
            { ref: `refs/tags/${tag}`, object: { type: "commit", sha } }
          ],
          [
            `/repos/${repo}/git/ref/heads/main`,
            {
              object: {
                sha,
                type:
                  outcome === "rollout cannot verify the branch commit" ? "blob"
                  : "commit"
              }
            }
          ],
          [
            `/repos/${repo}/actions/workflows/${dispatcher}`,
            {
              id: 21,
              state:
                outcome === "rollout inactive dispatcher" ? "disabled_manually"
                : "active",
              path: workflowPath
            }
          ],
          [
            `/repos/${repo}/contents/${workflowPath}`,
            { type: "file", path: workflowPath }
          ],
          [
            `/repos/${repo}/contents/${workflowPath}?ref=main`,
            updates ?
              { ...encode(workflowPath, "jobs: {}\n"), sha }
            : encode(workflowPath, workflows[dispatcher])
          ],
          [
            `/repos/${repo}/contents/${providerPath}?ref=main`,
            encode(providerPath, workflows["delete-azure.yml"])
          ],
          [
            `/repos/${repo}/contents/${workflowPath}?ref=${sha}`,
            encode(
              workflowPath,
              outcome === "rollout branch changed" ? "jobs: {}\n" : (
                workflows[dispatcher]
              )
            )
          ],
          [
            `/repos/${repo}/contents/${providerPath}?ref=${sha}`,
            encode(providerPath, workflows["delete-azure.yml"])
          ],
          [
            `/repos/${repo}/deployments?environment=dev&per_page=1`,
            outcome === "malformed history" ?
              {}
            : [{ id: outcome === "newer record" ? 43 : 42, environment: "dev" }]
          ],
          [
            `/repos/${repo}/actions/runs/8/attempts/1`,
            {
              id: 8,
              run_attempt: 1,
              repository: { full_name: repo, id: 5 },
              event: "workflow_dispatch",
              path: workflowPath,
              status: "completed",
              conclusion: "failure",
              display_title: "Radius - Delete dev [radius:v1 app=todo] dep-test"
            }
          ]
        ] as [string, unknown][]);
        if (route === `/repos/${repo}/actions/runs/8`)
          return {
            code: 0,
            stdout: JSON.stringify({
              id: 8,
              run_attempt: 2,
              repository: { full_name: repo, id: 5 },
              event: "workflow_dispatch",
              path: workflowPath,
              status: "completed",
              conclusion: "success",
              display_title: "Radius - Delete dev [radius:v1 app=todo] dep-test"
            }),
            stderr: ""
          };
        if (installs && route?.endsWith("?ref=main"))
          return { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
        if (route?.includes("/runs?")) {
          expect(route).toContain(
            encodeURIComponent(`>=${new Date(1799999400000).toISOString()}`)
          );
          const workflow_runs =
            outcome === "original attempt" ?
              [
                {
                  id: 8,
                  run_attempt: 2,
                  display_title:
                    "Radius - Delete dev [radius:v1 app=todo] dep-test"
                }
              ]
            : [];
          return {
            code: 0,
            stdout: JSON.stringify([
              { total_count: workflow_runs.length, workflow_runs }
            ]),
            stderr: ""
          };
        }
        if (!route || !read.has(route))
          throw new Error(`Unexpected read: ${route}`);
        return { code: 0, stdout: JSON.stringify(read.get(route)), stderr: "" };
      };
      const executor = selectedExecutor(run);
      const arm: typeof store.arm = async (target, nonce, ...transition) => {
        if (outcome === "reservation retired before the dispatch arm")
          await otherProcess.release(target, nonce, transition[0]);
        return store.arm(target, nonce, ...transition);
      };
      const input = {
        target: {
          repo,
          application: outcome === "long run title" ? "a".repeat(250) : "todo",
          environment: "dev"
        },
        identity: {
          deploymentId: "42",
          runId: 7,
          runAttempt: 1,
          runUrl: `https://github.com/${repo}/actions/runs/7`,
          provider:
            outcome === "unsupported provider" ? "other"
            : outcome === "disabled provider" ? "aws"
            : "azure",
          forceProof:
            outcome === "missing force proof" ? undefined : (
              {
                artifactId: outcome === "invalid artifact id" ? 0 : 9,
                digest: outcome === "invalid digest" ? "a" : "a".repeat(64)
              }
            )
        },
        force,
        executor,
        workflows,
        store: { ...store, arm },
        id: () => "test",
        now: () => 1800000000000,
        sleep,
        assertCurrent: () => {},
        selectReconciliationExecutor: async () => executor,
        verifyApproval: async () => {
          expect((await otherProcess.read(key))?.record.workflow).toBe(
            dispatcher
          );
          if (outcome === "approval revoked under lease")
            throw new Error("The confirmed force proof changed.");
        }
      };
      if (
        [
          "missing force proof",
          "invalid artifact id",
          "invalid digest",
          "unsupported provider",
          "disabled provider",
          "long run title"
        ].includes(outcome)
      ) {
        await expect(executeGuardedApplicationDelete(input)).rejects.toThrow(
          outcome === "unsupported provider" ? "supported provider"
          : outcome === "disabled provider" ? "not enabled"
          : outcome === "long run title" ? "workflow run title"
          : /force|artifact/i
        );
        expect(await store.read(key)).toBeNull();
        expect(post).not.toHaveBeenCalled();
      } else if (outcome === "deploy acquires during preflight") {
        await expect(
          executeGuardedApplicationDelete(input)
        ).resolves.toMatchObject({
          kind: "refused",
          error: expect.stringContaining("already reserved")
        });
        expect((await store.read(key))?.record).toEqual(deployRecord);
        expect(post).not.toHaveBeenCalled();
      } else if (
        outcome === "before execution" ||
        outcome === "approval revoked under lease" ||
        outcome === "reservation retired before the dispatch arm"
      ) {
        await expect(executeGuardedApplicationDelete(input)).rejects.toThrow(
          outcome === "before execution" ? "did not start"
          : outcome === "reservation retired before the dispatch arm" ?
            "reservation changed"
          : "confirmed force proof changed"
        );
        expect(await store.read(key)).toBeNull();
        expect(post).not.toHaveBeenCalled();
      } else if (
        outcome === "newer record" ||
        outcome === "malformed history"
      ) {
        await expect(
          executeGuardedApplicationDelete(input)
        ).resolves.toMatchObject({
          kind: "refused",
          error: expect.stringContaining("newest")
        });
        expect(await store.read(key)).toBeNull();
        expect(post).not.toHaveBeenCalled();
      } else if (
        outcome === "rate limited" ||
        outcome === "rate limited invalid delay" ||
        outcome === "rate limited no delay"
      ) {
        await expect(
          executeGuardedApplicationDelete(input)
        ).resolves.toMatchObject({
          kind: "refused",
          error: expect.stringContaining(
            outcome === "rate limited" ?
              "Wait at least 30 seconds"
            : "Wait before retrying"
          )
        });
        expect(await store.read(key)).toBeNull();
        expect(post).toHaveBeenCalledOnce();
      } else if (
        outcome === "rollout inactive dispatcher" ||
        outcome === "rollout cannot write the dispatcher" ||
        outcome === "rollout cannot verify the branch commit"
      ) {
        const diagnostics = {
          "rollout inactive dispatcher": "has not registered",
          "rollout cannot write the dispatcher": "Could not synchronize",
          "rollout cannot verify the branch commit":
            "Could not verify the current default branch commit"
        };
        await expect(executeGuardedApplicationDelete(input)).rejects.toThrow(
          diagnostics[outcome]
        );
        expect(post).not.toHaveBeenCalled();
        expect(await store.read(key)).toBeNull();
      } else if (updates) {
        await expect(
          executeGuardedApplicationDelete(input)
        ).resolves.toMatchObject({
          kind: "refused",
          error: expect.stringContaining(
            "Wait a moment, then confirm and retry"
          )
        });
        expect(writes).toEqual([dispatcher]);
        expect(sleep).toHaveBeenCalledExactlyOnceWith(3000);
        expect(post).toHaveBeenCalledOnce();
        expect(await store.read(key)).toBeNull();
      } else if (outcome === "definitive rejection") {
        await expect(
          executeGuardedApplicationDelete(input)
        ).resolves.toMatchObject({
          kind: "refused",
          error: expect.stringContaining("workflow scope required")
        });
        expect(await store.read(key)).toBeNull();
        expect(post).toHaveBeenCalledOnce();
      } else if (outcome === "rollout branch changed") {
        await expect(executeGuardedApplicationDelete(input)).rejects.toThrow(
          "Could not verify the synchronized"
        );
        expect(await store.read(key)).toBeNull();
        expect(post).not.toHaveBeenCalled();
      } else {
        await expect(
          executeGuardedApplicationDelete(input)
        ).resolves.toMatchObject({
          ...(outcome === "accepted" || outcome === "ordinary delete" ?
            { kind: "accepted", runId: 8 }
          : outcome === "accepted without details" ?
            { kind: "accepted", runId: null }
          : { kind: "uncertain" })
        });
        if (outcome === "original attempt") {
          await expect(
            reconcilePendingDeployment(
              store,
              repo,
              5,
              "dev",
              async () => executor
            )
          ).resolves.toBe(true);
          expect(await store.read(key)).toBeNull();
        } else {
          await expect(executeGuardedApplicationDelete(input)).rejects.toThrow(
            "earlier Radius deployment operation"
          );
        }
        expect(post).toHaveBeenCalledOnce();
      }
      if (installs) {
        expect(writes).toEqual(["delete-azure.yml", dispatcher]);
        expect(sleep).toHaveBeenCalledExactlyOnceWith(3000);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
