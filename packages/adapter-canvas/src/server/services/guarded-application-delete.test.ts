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
  reconcilePendingApplicationDelete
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
    "accepted",
    "accepted without details",
    "definitive rejection",
    "server failure",
    "invalid run details",
    "lost response",
    "uncertain",
    "before execution",
    "newer record",
    "rollout",
    "rollout installs missing workflows",
    "rollout branch changed",
    "original attempt"
  ] as const)("guards dispatch when the outcome is %s", async (outcome) => {
    const directory = await mkdtemp(join(tmpdir(), "radius-delete-admission-"));
    try {
      const store = createDeploymentAdmissionStore(directory);
      const key = { host: "github.com", repositoryId: 5, environment: "dev" };
      const rollout = outcome.startsWith("rollout");
      const installs = outcome === "rollout installs missing workflows";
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
          "accepted without details": [204, ""],
          "definitive rejection": [403, '{"message":"Forbidden"}'],
          "server failure": [503, '{"message":"Unavailable"}'],
          "invalid run details": [200, '{"workflow_run_id":"8"}']
        } as const;
        if (!(outcome in responses))
          return { code: 1, stdout: "", stderr: "timed out", timedOut: true };
        const statusAndBody = Object.entries(responses).find(
          ([name]) => name === outcome
        )?.[1];
        if (!statusAndBody) throw new Error(`Unexpected outcome: ${outcome}`);
        const [status, body] = statusAndBody;
        return {
          code: status >= 400 ? 1 : 0,
          stdout: `HTTP/2.0 ${status}\r\nContent-Type: application/json\r\n\r\n${body}`,
          stderr: status === 403 ? "workflow scope required" : ""
        };
      });
      const run: SelectedGhExecutor["run"] = async (args, options) => {
        if (args.includes("POST") && outcome === "before execution")
          throw new Error("Execution did not start");
        options?.beforeExecute?.();
        const route = args.find((arg) => arg.startsWith("/repos/"));
        if (args.includes("PUT")) {
          expect(installs).toBe(true);
          const name =
            route === `/repos/${repo}/contents/${workflowPath}` ? dispatcher : (
              "delete-azure.yml"
            );
          expect(route).toBe(
            `/repos/${repo}/contents/.github/workflows/${name}`
          );
          expect(JSON.parse(options?.stdin ?? "")).toMatchObject({
            branch: "main",
            content: Buffer.from(workflows[name]).toString("base64")
          });
          writes.push(name);
          return { code: 0, stdout: "", stderr: "" };
        }
        if (args.includes("POST")) {
          expect(route).toBe(`/repos/${repo}/actions/workflows/21/dispatches`);
          expect(JSON.parse(options?.stdin ?? "")).toEqual({
            ref: rollout ? "refs/heads/main" : `refs/tags/${tag}`,
            return_run_details: true,
            inputs: {
              environment: "dev",
              application: "todo",
              force: true,
              approved_deployment_id: "42",
              approved_run_id: "7",
              approved_provider: "azure",
              correlation_id: "dep-test"
            }
          });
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
            { object: { sha, type: "commit" } }
          ],
          [
            `/repos/${repo}/actions/workflows/${dispatcher}`,
            { id: 21, state: "active", path: workflowPath }
          ],
          [
            `/repos/${repo}/contents/${workflowPath}`,
            { type: "file", path: workflowPath }
          ],
          [
            `/repos/${repo}/contents/${workflowPath}?ref=main`,
            encode(workflowPath, workflows[dispatcher])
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
            [{ id: outcome === "newer record" ? 43 : 42, environment: "dev" }]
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
            stdout: JSON.stringify([{ workflow_runs }]),
            stderr: ""
          };
        }
        if (!route || !read.has(route))
          throw new Error(`Unexpected read: ${route}`);
        return { code: 0, stdout: JSON.stringify(read.get(route)), stderr: "" };
      };
      const executor = selectedExecutor(run);
      const input = {
        target: { repo, application: "todo", environment: "dev" },
        identity: {
          deploymentId: "42",
          runId: 7,
          runUrl: `https://github.com/${repo}/actions/runs/7`,
          provider: "azure"
        },
        force: true,
        executor,
        workflows,
        store,
        id: () => "test",
        now: () => 1800000000000,
        sleep,
        assertCurrent: () => {},
        verifyApproval: async () => {}
      };
      if (outcome === "before execution") {
        await expect(executeGuardedApplicationDelete(input)).rejects.toThrow(
          "did not start"
        );
        expect(await store.read(key)).toBeNull();
        expect(post).not.toHaveBeenCalled();
      } else if (outcome === "newer record") {
        await expect(
          executeGuardedApplicationDelete(input)
        ).resolves.toMatchObject({
          kind: "refused",
          error: expect.stringContaining("newest")
        });
        expect(await store.read(key)).toBeNull();
        expect(post).not.toHaveBeenCalled();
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
          ...(outcome === "accepted" ? { kind: "accepted", runId: 8 }
          : outcome === "accepted without details" ?
            { kind: "accepted", runId: null }
          : { kind: "uncertain" })
        });
        if (outcome === "original attempt") {
          await expect(
            reconcilePendingApplicationDelete(store, repo, 5, "dev", executor)
          ).resolves.toBe(true);
          expect(await store.read(key)).toBeNull();
        } else {
          await expect(executeGuardedApplicationDelete(input)).rejects.toThrow(
            "earlier deletion"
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
