import { mkdtempSync, rmSync } from "node:fs";
import { ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createApplicationDeleteRecovery,
  createDeploymentMutationClaims,
  workflowBlobSha
} from "@radius-project/adapter-shared";
import { stripAwsDispatcherJob } from "@radius-project/core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { SelectedGhExecutor } from "../../gh.js";
import { createTestMutationClaims } from "../../../test/support/server/mutation-claims.js";
import {
  assertDeleteApplicationRun,
  assertOriginalFailedDeleteRun,
  bindDeploymentMutationReservation,
  createSelectedDeleteGitHub,
  executeGuardedApplicationDelete,
  readDeleteRepository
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

// A branch whose head advances with every commit, as GitHub's does, so a
// second commit sent against the first one's parent would be refused.
function branchHeads() {
  const commits = [sha];
  return {
    head: () => commits[commits.length - 1],
    commit() {
      const oid = (commits.length + 10).toString(16).repeat(40).slice(0, 40);
      commits.push(oid);
      return {
        code: 0,
        stdout: JSON.stringify({
          data: { createCommitOnBranch: { commit: { oid } } }
        }),
        stderr: ""
      };
    }
  };
}
const protectedAnswer = {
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
};

// The signed-commit snapshot reads the head and the file's blob through
// `--jq`. These fixtures hold the pre-write state at `?ref=main`, so a blob
// read at the head commit answers from there.
async function answerSignedRead(
  args: string[],
  read: (route: string) => ReturnType<SelectedGhExecutor["run"]>,
  head = sha
) {
  const route = args[1];
  if (route === `/repos/${repo}/git/ref/heads/main`)
    return { code: 0, stdout: `${head}\n`, stderr: "" };
  const result = await read(route.replace(`?ref=${head}`, "?ref=main"));
  if (result.code !== 0) return result;
  return { code: 0, stdout: `${JSON.parse(result.stdout).sha}\n`, stderr: "" };
}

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
  it("reserves the canonical target using the deployment CLI without selecting an executor", async () => {
    const directory = mkdtempSync(join(tmpdir(), "radius-reservation-"));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const claims = createDeploymentMutationClaims(directory);
    const execute = vi.fn<
      Parameters<typeof bindDeploymentMutationReservation>[0]["execute"]
    >((_tool, _args, _options, callback) => {
      callback(
        null,
        JSON.stringify({
          id: 5,
          full_name: repo,
          default_branch: "main"
        }),
        ""
      );
      return new ChildProcess();
    });
    const prepareCredential = vi.fn(async () => {});
    const reserve = bindDeploymentMutationReservation({
      recovery: createApplicationDeleteRecovery(claims),
      prepareCredential,
      execute,
      redact: String
    });

    const release = await reserve({ repo, environment: "preview" });
    if (!release) throw new Error("Missing mutation reservation.");
    try {
      expect(prepareCredential).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledWith(
        "gh",
        ["api", `/repos/${repo}`],
        {
          timeout: 15000
        },
        expect.any(Function)
      );
      expect(
        claims.prepareDelete({
          host: "github.com",
          repositoryId: 5,
          environment: "preview"
        })
      ).toBeNull();
    } finally {
      release();
    }
  });

  it.each([
    [
      "a non-bot login",
      "octocat",
      "Resource not accessible by integration (HTTP 403)",
      false
    ],
    [
      "an ordinary permission failure",
      "radius-app[bot]",
      "Forbidden (HTTP 403)",
      false
    ],
    [
      "a non-403 error",
      "radius-app[bot]",
      "Resource not accessible by integration (HTTP 500)",
      false
    ],
    [
      "a timeout",
      "radius-app[bot]",
      "Resource not accessible by integration (HTTP 403)",
      true
    ]
  ])(
    "does not use a public actor lookup for %s",
    async (_label, login, stderr, timedOut) => {
      const run = vi.fn<SelectedGhExecutor["run"]>(async () => ({
        code: 1,
        stdout: "",
        stderr,
        timedOut
      }));
      const github = createSelectedDeleteGitHub({
        ...selectedExecutor(run),
        login
      });
      await expect(github.readAccount()).rejects.toThrow(stderr);
      expect(run.mock.calls.map(([args]) => args)).toEqual([["api", "/user"]]);
    }
  );

  it("rejects a non-bot user record for an installation login", async () => {
    const login = "radius-app[bot]";
    const run: SelectedGhExecutor["run"] = async ([, path]) => {
      if (path === "/user")
        return {
          code: 1,
          stdout: "",
          stderr: "gh: Resource not accessible by integration (HTTP 403)"
        };
      expect(path).toBe("/users/radius-app%5Bbot%5D");
      return {
        code: 0,
        stdout: JSON.stringify({ id: 17, login, type: "User" }),
        stderr: ""
      };
    };
    const github = createSelectedDeleteGitHub({
      ...selectedExecutor(run),
      login
    });
    await expect(github.readAccount()).rejects.toThrow("installation bot");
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

  it("does not attach an unrelated run while waiting for the dispatched run", async () => {
    const github = createSelectedDeleteGitHub(
      selectedExecutor(async () => ({
        code: 0,
        stdout: JSON.stringify([
          { workflow_runs: [{ id: 8, display_title: "other-request" }] }
        ]),
        stderr: ""
      }))
    );
    await expect(
      github.discover(repo, "current-request", 1800000000000)
    ).resolves.toBeNull();
  });

  it("does not treat malformed run history as an empty result", async () => {
    const github = createSelectedDeleteGitHub(
      selectedExecutor(async () => ({
        code: 0,
        stdout: "[null]",
        stderr: ""
      }))
    );
    await expect(
      github.discover(repo, "current-request", 1800000000000)
    ).rejects.toThrow("invalid application deletion evidence");
  });

  it("reads a forced delete's result from any attempt of a dispatched delete run", async () => {
    await expect(
      assertDeleteApplicationRun(repo, 8, async () => ({
        id: 8,
        run_attempt: 2,
        repository: { full_name: repo.toUpperCase() },
        event: "workflow_dispatch",
        path: workflowPath,
        status: "in_progress",
        conclusion: null
      }))
    ).resolves.toBeUndefined();
  });

  it.each([
    { id: 9 },
    { repository: { full_name: "octo/other" } },
    { event: "push" },
    { path: ".github/workflows/another.yml" }
  ])(
    "refuses a result from a run that is not this repo's delete %#",
    async (changes) => {
      await expect(
        assertDeleteApplicationRun(repo, 8, async () => ({
          id: 8,
          repository: { full_name: repo },
          event: "workflow_dispatch",
          path: workflowPath,
          ...changes
        }))
      ).rejects.toThrow("does not come from a Radius application delete run");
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
    "before execution",
    "approval revoked before dispatch",
    "immutable workflow file disappeared",
    "rollout",
    "rollout installs missing workflows",
    "rollout updated dispatcher still registering",
    "rollout inactive dispatcher",
    "rollout cannot write the dispatcher",
    "rollout cannot verify the branch commit",
    "rollout branch changed",
    "rollout authorization changed before the write",
    "rollout dispatcher changed after it was read",
    "rollout install lands despite a moved answer"
  ] as const)("guards dispatch when the outcome is %s", async (outcome) => {
    const rollout = outcome.startsWith("rollout");
    const force = outcome !== "ordinary delete";
    const movedButLanded =
      outcome === "rollout install lands despite a moved answer";
    const installs =
      outcome === "rollout installs missing workflows" || movedButLanded;
    const landed = new Set<string>();
    const updates =
      outcome === "rollout updated dispatcher still registering" ||
      outcome === "rollout cannot write the dispatcher" ||
      outcome === "rollout authorization changed before the write" ||
      outcome === "rollout dispatcher changed after it was read";
    const writes: string[] = [];
    const heads = branchHeads();
    let snapshotRead = false;
    const sleep = vi.fn(async (_delay: number) => {});
    const post = vi.fn(async () => {
      if (outcome === "rollout updated dispatcher still registering")
        return {
          code: 1,
          stdout:
            'HTTP/2 422\n\n{"message":"Unexpected inputs provided: [approved_force_proof]"}',
          stderr: ""
        };
      return {
        code: 0,
        stdout: 'HTTP/2 200\n\n{"workflow_run_id":8}',
        stderr: ""
      };
    });
    const run: SelectedGhExecutor["run"] = async (args, options) => {
      if (args.includes("POST") && outcome === "before execution")
        throw new Error("Execution did not start");
      options?.beforeExecute?.();
      const route = args.find((arg) => arg.startsWith("/repos/"));
      if (args[1] === "/user")
        return { code: 0, stdout: '{"id":17,"login":"octocat"}', stderr: "" };
      if (args[1] === "graphql") {
        expect(installs || updates).toBe(true);
        const request = JSON.parse(options?.stdin ?? "").variables.input;
        const [addition] = request.fileChanges.additions;
        const name = addition.path.slice(".github/workflows/".length) as
          typeof dispatcher | "delete-azure.yml";
        expect(request).toEqual({
          branch: { repositoryNameWithOwner: repo, branchName: "main" },
          message: {
            headline: `Update Radius application deletion workflow: ${name}`
          },
          expectedHeadOid: heads.head(),
          fileChanges: {
            additions: [
              {
                path: `.github/workflows/${name}`,
                contents: Buffer.from(workflows[name]).toString("base64")
              }
            ]
          }
        });
        writes.push(name);
        if (outcome === "rollout cannot write the dispatcher")
          return protectedAnswer;
        landed.add(addition.path);
        const before = heads.head();
        const answer = heads.commit();
        // GitHub's recorded answer when the branch moves during a commit; it
        // can come back for a commit that did land, as this one did.
        if (movedButLanded && writes.length === 1) {
          const message = `is at ${heads.head()} but expected ${before}`;
          return {
            code: 1,
            stdout: JSON.stringify({
              data: { createCommitOnBranch: null },
              errors: [
                { type: "FORBIDDEN", path: ["createCommitOnBranch"], message }
              ]
            }),
            stderr: `gh: ${message}`
          };
        }
        return answer;
      }
      if (args.includes("--jq")) {
        snapshotRead = true;
        if (
          outcome === "rollout dispatcher changed after it was read" &&
          args[1].startsWith(`/repos/${repo}/contents/${workflowPath}?`)
        )
          return { code: 0, stdout: `${"c".repeat(40)}\n`, stderr: "" };
        const path = [...landed].find((file) =>
          args[1].startsWith(`/repos/${repo}/contents/${file}?`)
        );
        if (path)
          return {
            code: 0,
            stdout: `${workflowBlobSha(
              Buffer.from(
                workflows[
                  path.slice(
                    ".github/workflows/".length
                  ) as keyof typeof workflows
                ]
              ).toString("base64")
            )}\n`,
            stderr: ""
          };
        return answerSignedRead(
          args,
          (current) => run(["api", current], undefined),
          heads.head()
        );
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
          expect(dispatched.inputs).not.toHaveProperty("approved_force_proof");
        return post();
      }
      const read = new Map([
        [`/repos/${repo}`, { id: 5, full_name: repo, default_branch: "main" }],
        [
          `/repos/${repo}/actions/runs/8`,
          {
            id: 8,
            run_attempt: 1,
            workflow_id: 21,
            display_title: "Radius - Delete dev [radius:v1 app=todo] dep-test",
            repository: { id: 5 },
            event: "workflow_dispatch",
            path: workflowPath,
            head_sha: heads.head(),
            status: "in_progress"
          }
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
              sha: heads.head(),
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
          `/repos/${repo}/contents/${workflowPath}?ref=${heads.head()}`,
          encode(
            workflowPath,
            outcome === "rollout branch changed" ? "jobs: {}\n" : (
              workflows[dispatcher]
            )
          )
        ],
        [
          `/repos/${repo}/contents/${providerPath}?ref=${heads.head()}`,
          encode(providerPath, workflows["delete-azure.yml"])
        ],
        [
          `/repos/${repo}/deployments?environment=dev&per_page=1`,
          [{ id: 42, environment: "dev" }]
        ]
      ] as [string, unknown][]);
      if (installs && route?.endsWith("?ref=main"))
        return { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
      if (
        outcome === "immutable workflow file disappeared" &&
        route === `/repos/${repo}/contents/${workflowPath}?ref=${heads.head()}`
      )
        return { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
      if (!route || !read.has(route))
        throw new Error(`Unexpected read: ${route}`);
      return { code: 0, stdout: JSON.stringify(read.get(route)), stderr: "" };
    };
    const executor = selectedExecutor(run);
    const input = {
      recovery: createTestMutationClaims().applicationDeleteRecovery,
      target: {
        repo,
        application: "todo",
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
      id: () => "test",
      now: () => 1800000000000,
      sleep,
      assertCurrent: () => {
        if (
          outcome === "rollout authorization changed before the write" &&
          snapshotRead
        )
          throw new Error("The approved deployment changed.");
      },
      verifyApproval: async () => {
        if (outcome === "approval revoked before dispatch")
          throw new Error("The confirmed force proof changed.");
      }
    };
    if (
      [
        "missing force proof",
        "invalid artifact id",
        "invalid digest",
        "unsupported provider",
        "disabled provider"
      ].includes(outcome)
    ) {
      await expect(executeGuardedApplicationDelete(input)).rejects.toThrow(
        outcome === "unsupported provider" ? "supported provider"
        : outcome === "disabled provider" ? "not enabled"
        : /force|artifact/i
      );
      expect(post).not.toHaveBeenCalled();
    } else if (
      outcome === "before execution" ||
      outcome === "approval revoked before dispatch"
    ) {
      await expect(executeGuardedApplicationDelete(input)).rejects.toThrow(
        outcome === "before execution" ? "did not start" : (
          "confirmed force proof changed"
        )
      );
      expect(post).not.toHaveBeenCalled();
    } else if (outcome === "immutable workflow file disappeared") {
      await expect(executeGuardedApplicationDelete(input)).rejects.toThrow(
        /delete-application\.yml/
      );
      expect(writes).toEqual([]);
      expect(post).not.toHaveBeenCalled();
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
    } else if (outcome === "rollout dispatcher changed after it was read") {
      await expect(executeGuardedApplicationDelete(input)).rejects.toThrow(
        "Could not synchronize"
      );
      expect(writes).toEqual([]);
      expect(post).not.toHaveBeenCalled();
    } else if (outcome === "rollout authorization changed before the write") {
      await expect(executeGuardedApplicationDelete(input)).rejects.toThrow(
        "The approved deployment changed."
      );
      expect(writes).toEqual([]);
      expect(post).not.toHaveBeenCalled();
    } else if (updates) {
      await expect(
        executeGuardedApplicationDelete(input)
      ).resolves.toMatchObject({
        kind: "refused",
        error: expect.stringContaining("Wait a moment, then confirm and retry")
      });
      expect(writes).toEqual([dispatcher]);
      expect(sleep).toHaveBeenCalledExactlyOnceWith(3000);
      expect(post).toHaveBeenCalledOnce();
    } else if (outcome === "rollout branch changed") {
      await expect(executeGuardedApplicationDelete(input)).rejects.toThrow(
        "Could not verify the synchronized"
      );
      expect(post).not.toHaveBeenCalled();
    } else {
      await expect(
        executeGuardedApplicationDelete(input)
      ).resolves.toMatchObject({
        kind: "accepted",
        runId: 8
      });
      expect(post).toHaveBeenCalledOnce();
    }
    if (installs) {
      expect(writes).toEqual(["delete-azure.yml", dispatcher]);
      expect(sleep).toHaveBeenCalledExactlyOnceWith(3000);
    }
  });
});

describe("guarded application delete with workflows committed before AWS", () => {
  const awsPath = ".github/workflows/delete-aws.yml";
  const packaged = {
    [dispatcher]: `${workflows[dispatcher]}  aws:\n    uses: ./.github/workflows/delete-aws.yml\n`,
    "delete-azure.yml": workflows["delete-azure.yml"],
    "delete-aws.yml": "jobs:\n  delete:\n    steps: []\n"
  };
  // A protected default branch, or an immutable release, holding only the
  // Azure workflows an earlier release committed.
  function harness(provider: "azure" | "aws", release: boolean) {
    const writes: string[] = [];
    const post = vi.fn(async () => ({
      code: 0,
      stdout: 'HTTP/2 200\n\n{"workflow_run_id":8}',
      stderr: ""
    }));
    const committed = (ref: string) =>
      new Map<string, unknown>([
        [
          `/repos/${repo}/contents/${workflowPath}?ref=${ref}`,
          encode(workflowPath, stripAwsDispatcherJob(packaged[dispatcher]))
        ],
        [
          `/repos/${repo}/contents/${providerPath}?ref=${ref}`,
          encode(providerPath, workflows["delete-azure.yml"])
        ]
      ]);
    const reads = new Map<string, unknown>([
      ...committed("main"),
      ...committed(sha),
      [`/repos/${repo}`, { id: 5, full_name: repo, default_branch: "main" }],
      [
        `/repos/${repo}/actions/runs/8`,
        {
          id: 8,
          run_attempt: 1,
          workflow_id: 21,
          display_title: "Radius - Delete dev [radius:v1 app=todo] dep-test",
          repository: { id: 5 },
          event: "workflow_dispatch",
          path: workflowPath,
          head_sha: sha,
          status: "in_progress"
        }
      ],
      [
        `/repos/${repo}/releases?per_page=100&page=1`,
        release ? [{ tag_name: tag, draft: false, immutable: true }] : []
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
        `/repos/${repo}/deployments?environment=dev&per_page=1`,
        [{ id: 42, environment: "dev" }]
      ]
    ]);
    const run: SelectedGhExecutor["run"] = async (args, options) => {
      options?.beforeExecute?.();
      const route = args.find((arg) => arg.startsWith("/repos/"));
      if (args[1] === "/user")
        return { code: 0, stdout: '{"id":17,"login":"octocat"}', stderr: "" };
      if (args[1] === "graphql") {
        const request = JSON.parse(options?.stdin ?? "").variables.input;
        writes.push(request.fileChanges.additions[0].path);
        return protectedAnswer;
      }
      if (args.includes("--jq"))
        return answerSignedRead(args, (current) =>
          run(["api", current], undefined)
        );
      if (args.includes("POST")) return post();
      if (route?.startsWith(`/repos/${repo}/contents/${awsPath}`))
        return { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
      if (!route || !reads.has(route))
        throw new Error(`Unexpected read: ${route}`);
      return { code: 0, stdout: JSON.stringify(reads.get(route)), stderr: "" };
    };
    const input = {
      recovery: createTestMutationClaims().applicationDeleteRecovery,
      target: { repo, application: "todo", environment: "dev" },
      identity: {
        deploymentId: "42",
        runId: 7,
        runAttempt: 1,
        runUrl: `https://github.com/${repo}/actions/runs/7`,
        provider
      },
      force: false,
      executor: selectedExecutor(run),
      workflows: packaged,
      id: () => "test",
      now: () => 1800000000000,
      sleep: vi.fn(async () => {}),
      assertCurrent: () => {},
      verifyApproval: async () => {}
    };
    return { input, writes, post };
  }

  it.each([
    ["the default branch", false],
    ["an immutable release", true]
  ])(
    "deletes an Azure application from %s without updating them",
    async (_label, release) => {
      const h = harness("azure", release);
      await expect(
        executeGuardedApplicationDelete(h.input)
      ).resolves.toMatchObject({ kind: "accepted", runId: 8 });
      expect(h.writes).toEqual([]);
      expect(h.post).toHaveBeenCalledOnce();
    }
  );

  it("refuses an AWS application on the default branch, because it needs the AWS workflows", async () => {
    const h = harness("aws", false);
    await expect(executeGuardedApplicationDelete(h.input)).rejects.toThrow(
      "Could not synchronize"
    );
    expect(h.writes).toEqual([awsPath]);
    expect(h.post).not.toHaveBeenCalled();
  });

  it("refuses an AWS application from an immutable release without the AWS workflows", async () => {
    const h = harness("aws", true);
    await expect(executeGuardedApplicationDelete(h.input)).rejects.toThrow(
      `The immutable release does not contain the expected ${dispatcher}.`
    );
    expect(h.writes).toEqual([]);
    expect(h.post).not.toHaveBeenCalled();
  });
});
