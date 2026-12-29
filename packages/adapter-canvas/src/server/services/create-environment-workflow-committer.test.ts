import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { createWorkflowFileCommitter as createCoreCommitter } from "@radius-project/core";
import { createSetupWorkflowRecoveryPort } from "./setup-workflow-recovery.js";
import {
  createOperation,
  fromPersistedOperation,
  prepareProviderMutation,
  providerRecoveryManualGuidance,
  requestStop,
  settleProviderMutation,
  stopAtBoundary,
  toPersistedOperation
} from "../../operations.js";
import {
  createWorkflowFileCommitter,
  bindWorkflowFileCommitterPorts,
  recordedSetupBranchCreate,
  workflowContentDigest,
  type WorkflowFileCommitterPorts
} from "./create-environment-workflow-committer.js";
import type { CreateEnvironmentCommandResult } from "./create-environment-types.js";

interface GhCall {
  kind: "runGh" | "runGhWorkflow";
  args: string[];
}

interface Script {
  trace?: unknown[];
  runGh?: Partial<CreateEnvironmentCommandResult>[];
  runGhWorkflow?: Partial<CreateEnvironmentCommandResult>[];
  defaultBranch?: string | null;
  headSha?: string | null;
  createBranch?: { ok: boolean; stderr: string; timedOut?: boolean };
}

interface Harness {
  ports: WorkflowFileCommitterPorts;
  calls: GhCall[];
  steps: string[];
  tempWrites: string[];
  tempRemovals: string[];
}

const CONTENT = Buffer.from("on: push").toString("base64");
// sha256 of the exact bytes CONTENT carries, written out rather than recomputed
// with the production formula so a change to that formula is visible here.
const CONTENT_DIGEST =
  "fff71b97a5a9494941aa5f1ec40300f7e40c4d68b3890ca7a3f27b8f6270763a";
// The git blob sha of the exact bytes CONTENT carries (`git hash-object`),
// written out for the same reason as CONTENT_DIGEST.
const BLOB = "cafed2e87a7516e3d4276dc88252153ce38726ca";
const HEAD = "1".repeat(40);
const BRANCH_HEAD = "5".repeat(40);
const COMMIT = "3".repeat(40);
const BLOB_BEFORE = "6".repeat(40);
const BLOB_AFTER = "7".repeat(40);
// The two reads every signed write starts from: the branch head, then the
// file's blob at exactly that commit.
const head = (sha = HEAD) => ({ stdout: `${sha}\n` });
const present = (sha: string) => ({ stdout: `${sha}\n` });
const ABSENT = { code: 1, stderr: "gh: Not Found (HTTP 404)" };
// What `gh api graphql` answers a createCommitOnBranch request with.
const committed = (oid = COMMIT) => ({
  code: 0,
  stdout: JSON.stringify({
    data: { createCommitOnBranch: { commit: { oid } } }
  })
});
const refused = (type: string, message: string) => ({
  code: 1,
  stdout: JSON.stringify({
    data: { createCommitOnBranch: null },
    errors: [{ type, path: ["createCommitOnBranch"], message }]
  }),
  stderr: `gh: ${message}`
});
const PROTECTED_MESSAGE =
  "protected branch 'main' check failed: Changes must be made through a pull request.";
const PROTECTED = refused(
  "BRANCH_PROTECTION_RULE_VIOLATION",
  PROTECTED_MESSAGE
);
const COMMITTED_PROVENANCE = {
  commitSha: COMMIT,
  blobSha: BLOB,
  contentSha256: CONTENT_DIGEST,
  previousBlobSha: null,
  previousBlobKnown: true
};

function graphqlBody(body: string | undefined): {
  query: string;
  variables: {
    input: {
      branch: { repositoryNameWithOwner: string; branchName: string };
      message: { headline: string; body?: string };
      expectedHeadOid: string;
      fileChanges: { additions?: Array<{ path: string; contents: string }> };
    };
  };
} {
  if (body === undefined) throw new Error("no GraphQL request body written");
  return JSON.parse(body);
}

// `gh` and the filesystem are isolated behind scripted fakes that throw on any
// unmodelled call. `isProtectedBranchFailure` is pure and is imported, never
// doubled — a double for it could only diverge from production.
function harness(script: Script = {}): Harness {
  const calls: GhCall[] = [];
  const steps: string[] = [];
  const tempWrites: string[] = [];
  const tempRemovals: string[] = [];
  const runGh = [...(script.runGh ?? [])];
  const runGhWorkflow = [...(script.runGhWorkflow ?? [])];

  const take = (
    kind: GhCall["kind"],
    queue: Partial<CreateEnvironmentCommandResult>[],
    args: string[]
  ): Promise<CreateEnvironmentCommandResult> => {
    calls.push({ kind, args });
    script.trace?.push([kind, args]);
    const next = queue.shift();
    if (!next) throw new Error(`unscripted ${kind}: ${args.join(" ")}`);
    return Promise.resolve({
      code: next.code ?? 0,
      stdout: next.stdout ?? "",
      stderr: next.stderr ?? "",
      ...(next.timedOut ? { timedOut: true } : {})
    });
  };

  return {
    calls,
    steps,
    tempWrites,
    tempRemovals,
    ports: {
      runGh: (args) => take("runGh", runGh, args),
      runGhWorkflow: (args) => take("runGhWorkflow", runGhWorkflow, args),
      getDefaultBranch: () => {
        if (!("defaultBranch" in script)) {
          throw new Error("unscripted getDefaultBranch");
        }
        return Promise.resolve(script.defaultBranch);
      },
      getBranchHeadSha: () => {
        if (!("headSha" in script)) {
          throw new Error("unscripted getBranchHeadSha");
        }
        return Promise.resolve(script.headSha);
      },
      createBranchRef: () => {
        if (!script.createBranch) throw new Error("unscripted createBranchRef");
        return Promise.resolve(script.createBranch);
      },
      tempFile: {
        write: (contents) => {
          tempWrites.push(contents);
          return `/tmp/body-${tempWrites.length}.json`;
        },
        remove: (path) => {
          tempRemovals.push(path);
        }
      },
      errorMessage: (error) =>
        error instanceof Error ? error.message : String(error),
      pushStep: (message) => {
        steps.push(message);
      },
      now: () => 1700000000000
    }
  };
}

const target = {
  targetRepo: "octo/app",
  envName: "dev",
  defaultBranch: "main"
};

afterEach(() => vi.useRealTimers());

it.each(["saved-base", "replacement", "absent", "malformed"] as const)(
  "settles only complete issued branch-create proof after shutdown (%s)",
  async (boundary) => {
    const operation = createOperation({ operationId: "op_branch-proof" });
    const create = prepareProviderMutation(operation, {
      kind: "github_branch.create",
      target: "octo/app\0saved-branch\0base-sha"
    });
    settleProviderMutation(
      operation,
      create.mutationId,
      "outcome_unknown",
      "Lost acknowledgement"
    );
    const unknown = structuredClone(operation.providerRecovery);
    const h = harness({ defaultBranch: "main" });
    let stopped = false;
    const read = vi.fn(async () => {
      stopped = true;
      return {
        code: boundary === "absent" ? 1 : 0,
        stderr: boundary === "absent" ? "HTTP 404" : "",
        stdout:
          boundary === "malformed" ? "{" : (
            JSON.stringify({
              object: {
                sha: boundary === "saved-base" ? "base-sha" : "replacement"
              }
            })
          )
      };
    });
    h.ports.runGh = read;
    const persist = vi.fn(async () => {});
    h.ports.mutationRecovery = { operation, persist, isStopped: () => stopped };
    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toMatchObject({ code: "setup-execution-interrupted" });
    expect(read).toHaveBeenCalledOnce();
    expect(h.calls).toEqual([]);
    expect(h.tempWrites).toEqual([]);
    if (boundary === "saved-base") {
      expect(operation.providerRecovery.mutations).toHaveLength(1);
      expect(operation.providerRecovery.mutations[0].status).toBe("confirmed");
      expect(persist).toHaveBeenCalledOnce();
    } else {
      expect(operation.providerRecovery).toEqual(unknown);
      expect(persist).not.toHaveBeenCalled();
    }
  }
);

describe.each(["new", 0, 11] as const)(
  "workflow nested reads (%s prior attempts)",
  (attempts) => {
    it.each([
      "content",
      "absent",
      "malformed-content",
      "digest",
      "between-pages",
      "page-100",
      "malformed-history",
      "denied",
      "rejection",
      "ambiguous",
      "unmatched",
      "positive"
    ] as const)(
      "fences shutdown during %s without losing issued positive proof",
      async (boundary) => {
        let operation = createOperation({
          operationId: "op_workflow-nested",
          repo: "octo/app",
          environment: "dev",
          provider: "azure"
        });
        const marker = `radius-operation:op_workflow-nested:workflow:p:${CONTENT_DIGEST.slice(0, 16)}`;
        if (attempts !== "new") {
          const mutation = prepareProviderMutation(operation, {
            kind: "github_workflow.put",
            target: "octo/app:<default>:p",
            intent: {
              branch: "<default>",
              path: "p",
              previousBlobSha: null,
              previousBlobKnown: true,
              contentSha256: CONTENT_DIGEST,
              operationMarker: marker
            }
          });
          settleProviderMutation(
            operation,
            mutation.mutationId,
            "outcome_unknown",
            "Lost acknowledgement"
          );
          operation.providerRecovery.mutations[0].reconcileAttempts = attempts;
          operation = fromPersistedOperation(toPersistedOperation(operation));
          expect(
            operation.providerRecovery.mutations[0].reconcileAttempts ?? 0
          ).toBe(attempts);
        }
        const h = harness();
        let stopped = false;
        let unknown: unknown;
        const persist = vi.fn(async () => {});
        let savesAtShutdown = 0;
        const shutdown = () => {
          unknown = structuredClone(operation.providerRecovery);
          savesAtShutdown = persist.mock.calls.length;
          stopped = true;
        };
        const fullPage = Array.from({ length: 100 }, (_, i) => ({
          sha: String(i).padStart(40, "0"),
          commit: { message: "unrelated" }
        }));
        const matching = {
          sha: "a".repeat(40),
          commit: { message: `Radius-Operation: ${marker}` }
        };
        const read = vi.fn(async (args: string[]) => {
          // The pre-write snapshot: the default branch head, then the path
          // absent at that commit.
          if (args.includes("--jq"))
            return args[1].includes("/git/ref/heads/") ?
                { code: 0, stdout: `${HEAD}\n`, stderr: "" }
              : { code: 1, stdout: "", stderr: "HTTP 404" };
          if (args[1].includes("/contents/")) {
            if (
              ["content", "absent", "malformed-content", "digest"].includes(
                boundary
              )
            )
              shutdown();
            return {
              code: boundary === "absent" ? 1 : 0,
              stdout:
                boundary === "malformed-content" ? "{" : (
                  JSON.stringify({
                    sha: "blob-1",
                    content: boundary === "digest" ? "b3RoZXI=" : CONTENT
                  })
                ),
              stderr: boundary === "absent" ? "HTTP 404" : ""
            };
          }
          if (!args[1].includes("/commits?"))
            throw new Error(`Unexpected read ${args}`);
          if (boundary !== "page-100" || args[1].endsWith("page=100"))
            shutdown();
          if (boundary === "rejection") throw new Error("Read rejected");
          return {
            code: boundary === "denied" ? 1 : 0,
            stdout:
              boundary === "malformed-history" ? "{" : (
                JSON.stringify(
                  boundary === "between-pages" || boundary === "page-100" ?
                    fullPage
                  : boundary === "ambiguous" ? [matching, matching]
                  : boundary === "unmatched" ? []
                  : [matching]
                )
              ),
            stderr: boundary === "denied" ? "HTTP 403" : ""
          };
        });
        const write = vi.fn(async () => ({
          code: 1,
          stdout: "",
          stderr: "ECONNRESET"
        }));
        h.ports.runGh = read;
        h.ports.runGhWorkflow = write;
        h.ports.mutationRecovery = {
          operation,
          persist,
          isStopped: () => stopped
        };
        const pending = createWorkflowFileCommitter(
          h.ports,
          target
        ).commitWorkflowFileSmart("p", CONTENT, "m");
        if (boundary === "positive") {
          await expect(pending).resolves.toMatchObject({
            ok: true,
            blobSha: "blob-1",
            commitSha: matching.sha
          });
          expect(operation.providerRecovery.mutations[0].status).toBe(
            "confirmed"
          );
        } else {
          await expect(pending).rejects.toMatchObject({
            code: "setup-execution-interrupted"
          });
          expect(operation.providerRecovery).toEqual(unknown);
          expect(persist).toHaveBeenCalledTimes(savesAtShutdown);
        }
        expect(read).toHaveBeenCalledTimes(
          (
            ["content", "absent", "malformed-content", "digest"].includes(
              boundary
            )
          ) ?
            3
          : boundary === "page-100" ? 103
          : 4
        );
        expect(write).toHaveBeenCalledTimes(attempts === "new" ? 1 : 0);
        // A recorded write is only reconciled, so no request body is staged.
        expect(h.tempRemovals).toEqual(
          attempts === "new" ? ["/tmp/body-1.json"] : []
        );
      }
    );
  }
);

describe.each(["create", "delete"] as const)(
  "core-injected branch %s recovery",
  (kind) => {
    it.each(["page", "exact", "negative", "positive"] as const)(
      "uses the core assertion at the nested %s boundary",
      async (boundary) => {
        const operation = createOperation({ operationId: "op_workflow" });
        operation.recoveryState = "provider_reconciliation_pending";
        const branch = "radius/setup-dev-workflows-workflow";
        const create = prepareProviderMutation(operation, {
          kind: "github_branch.create",
          target: `octo/app\0${branch}\0sha-1`
        });
        settleProviderMutation(
          operation,
          create.mutationId,
          "outcome_unknown",
          "Lost create acknowledgement"
        );
        operation.providerRecovery.mutations[0].reconcileAttempts = 11;
        const h = harness({ defaultBranch: "main" });
        let stopped = false;
        let unknown: unknown;
        let exactReads = 0;
        let savesAtShutdown = 0;
        const persist = vi.fn(async () => {});
        const shutdown = () => {
          unknown = structuredClone(operation.providerRecovery);
          savesAtShutdown = persist.mock.calls.length;
          stopped = true;
        };
        const read = vi.fn(async (args: string[]) => {
          if (args[1].includes("/matching-refs/")) {
            if (boundary === "page" || boundary === "exact") shutdown();
            return {
              code: 0,
              stderr: "",
              stdout: JSON.stringify(
                boundary === "page" ?
                  Array.from({ length: 100 }, (_, i) => ({
                    ref: `refs/heads/${branch}-${i}`
                  }))
                : []
              )
            };
          }
          if (args[1].includes("/git/ref/heads/")) {
            exactReads++;
            if (exactReads === 1 && kind === "delete")
              return {
                code: 0,
                stderr: "",
                stdout: '{"object":{"sha":"sha-1"}}'
              };
            if (exactReads === 2) shutdown();
            return {
              code: boundary === "negative" && exactReads === 2 ? 0 : 1,
              stderr: "HTTP 404",
              stdout: ""
            };
          }
          throw new Error(`Unexpected read ${args}`);
        });
        h.ports.runGh = read;
        const write = vi.fn(async () => ({
          code: 1,
          stderr: "ECONNRESET",
          stdout: ""
        }));
        h.ports.runGhWorkflow = write;
        // Production binds transport first; core injects recovery afterwards.
        const ports = bindWorkflowFileCommitterPorts(h.ports);
        ports.mutationRecovery = createSetupWorkflowRecoveryPort(
          operation,
          persist,
          () => stopped
        );
        const pending = createCoreCommitter(
          ports,
          target
        ).commitWorkflowFileSmart("p", CONTENT, "m");
        if (kind === "delete" && boundary === "positive") {
          await expect(pending).rejects.toMatchObject({
            code: "provider-mutation-recovered-rollback"
          });
          expect(operation.providerRecovery.mutations.at(-1)?.status).toBe(
            "confirmed"
          );
        } else {
          await expect(pending).rejects.toMatchObject({
            code: "setup-execution-interrupted"
          });
          expect(operation.providerRecovery).toEqual(unknown);
          expect(persist).toHaveBeenCalledTimes(savesAtShutdown);
        }
        expect(read).toHaveBeenCalledTimes(
          boundary === "page" || boundary === "exact" ? 2 : 3
        );
        expect(write).toHaveBeenCalledTimes(kind === "delete" ? 1 : 0);
        expect(h.tempWrites).toEqual([]);
      }
    );
  }
);

it("does not start history after shutdown during matching content reconciliation", async () => {
  const operation = createOperation({
    operationId: "workflow-content-shutdown"
  });
  const h = harness({
    runGh: [
      head(),
      ABSENT,
      { stdout: JSON.stringify({ sha: "blob-1", content: CONTENT }) },
      {
        stdout: JSON.stringify([
          {
            sha: "a".repeat(40),
            commit: {
              message: `Radius-Operation: radius-operation:workflow-content-shutdown:workflow:p:${CONTENT_DIGEST.slice(0, 16)}`
            }
          }
        ])
      }
    ],
    runGhWorkflow: [{ code: 1, stderr: "ECONNRESET" }]
  });
  let stopped = false;
  let unknown: unknown;
  const read = h.ports.runGh;
  h.ports.runGh = async (args) => {
    const result = await read(args);
    if (!args.includes("--jq")) {
      unknown = structuredClone(operation.providerRecovery);
      stopped = true;
    }
    return result;
  };
  h.ports.mutationRecovery = {
    operation,
    isStopped: () => stopped,
    persist: async () => {}
  };
  await expect(
    createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
      "p",
      CONTENT,
      "m"
    )
  ).rejects.toMatchObject({ code: "setup-execution-interrupted" });
  expect(h.calls).toHaveLength(4);
  expect(operation.providerRecovery).toEqual(unknown);
  expect(h.tempRemovals).toEqual(["/tmp/body-1.json"]);
});

it.each(["github_workflow.put", "github_branch.create"])(
  "sends no %s request when shutdown wins prepared-intent persistence",
  async (kind) => {
    const operation = createOperation({ operationId: "held-publication" });
    const h = harness({
      runGh: [head(), ABSENT],
      runGhWorkflow: [PROTECTED],
      defaultBranch: "main",
      headSha: "sha-1"
    });
    const branch = vi.spyOn(h.ports, "createBranchRef");
    let stopped = false;
    let release = () => {};
    let entered = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prepared = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const statuses: string[] = [];
    h.ports.mutationRecovery = {
      operation,
      isStopped: () => stopped,
      persist: async () => {
        const mutation = operation.providerRecovery.mutations.at(-1);
        if (mutation?.kind !== kind) return;
        statuses.push(mutation.status);
        if (mutation.status === "prepared") {
          entered();
          await gate;
        }
      }
    };
    const pending = createWorkflowFileCommitter(
      h.ports,
      target
    ).commitWorkflowFileSmart("p", CONTENT, "m");
    const rejected = expect(pending).rejects.toMatchObject({
      code: "setup-execution-interrupted"
    });
    await prepared;
    const before = h.calls.length;
    stopped = true;
    release();
    await rejected;
    expect(h.calls).toHaveLength(before);
    expect(branch).not.toHaveBeenCalled();
    expect(statuses).toEqual(["prepared", "not_applied"]);
    expect(h.tempRemovals).toEqual(
      h.tempWrites.map((_, index) => `/tmp/body-${index + 1}.json`)
    );
  }
);

it("publication baseline parity: recovered empty-branch deletion", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1700000000000);
  const trace: unknown[] = [];
  const h = harness({
    trace,
    runGh: [{ code: 0, stdout: '{"object":{"sha":"sha-1"}}' }],
    runGhWorkflow: [{ code: 0 }],
    defaultBranch: "main",
    headSha: "sha-1"
  });
  const operation = createOperation({ operationId: "op_workflow" });
  operation.recoveryState = "provider_reconciliation_pending";
  prepareProviderMutation(operation, {
    kind: "github_branch.create",
    target: "octo/app\0radius/setup-dev-workflows-workflow\0sha-1",
    providerIdempotencyKey: "radius/setup-dev-workflows-workflow"
  });
  h.ports.mutationRecovery = {
    isStopped: () => false,
    operation,
    persist: async () => {
      trace.push([
        "save",
        JSON.parse(JSON.stringify(operation.providerRecovery))
      ]);
    }
  };
  await expect(
    createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
      "p",
      CONTENT,
      "m"
    )
  ).rejects.toMatchObject({ code: "provider-mutation-recovered-rollback" });
  expect(h.calls.filter((call) => call.args.includes("DELETE"))).toHaveLength(
    1
  );
  expect({
    trace,
    steps: h.steps,
    durable: operation.providerRecovery
  }).toMatchSnapshot();
});

describe("committing a workflow file", () => {
  it("does not commit twice after a successful write, persisted stop, and restart", async () => {
    const operation = createOperation({ operationId: "op_workflow" });
    const saved: string[] = [];
    const commitSha = "a".repeat(40);
    const first = harness({
      runGh: [head(), ABSENT],
      runGhWorkflow: [committed(commitSha)]
    });
    first.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {
        saved.push(JSON.stringify(toPersistedOperation(operation)));
      }
    };
    const file = ".github/workflows/a.yml";
    const written = await createWorkflowFileCommitter(
      first.ports,
      target
    ).commitWorkflowFileSmart(file, CONTENT, "Add a");

    expect(written).toMatchObject({ ok: true, commitSha, blobSha: BLOB });
    expect(JSON.parse(saved.at(-1) ?? "{}").providerRecovery.mutations).toEqual(
      [
        expect.objectContaining({
          kind: "github_workflow.put",
          status: "confirmed"
        })
      ]
    );
    expect(requestStop(operation)).toBe(true);
    stopAtBoundary(operation, "after-workflow-commit");
    const persisted = JSON.stringify(toPersistedOperation(operation));
    const reloaded = fromPersistedOperation(JSON.parse(persisted));
    expect(reloaded).toMatchObject({
      state: "cancelled",
      control: { stop: { boundary: "after-workflow-commit" } }
    });

    const second = harness({
      runGh: [
        head(),
        present(BLOB),
        {
          code: 0,
          stdout: JSON.stringify({ sha: BLOB, content: CONTENT })
        },
        {
          code: 0,
          stdout: JSON.stringify([
            {
              sha: commitSha,
              commit: {
                message:
                  "Add a\n\nRadius-Operation: radius-operation:op_workflow:workflow:.github/workflows/a.yml:fff71b97a5a94949"
              }
            }
          ])
        }
      ]
    });
    second.ports.mutationRecovery = {
      isStopped: () => false,
      operation: reloaded,
      persist: async () => {
        saved.push(JSON.stringify(toPersistedOperation(reloaded)));
      }
    };

    await expect(
      createWorkflowFileCommitter(second.ports, target).commitWorkflowFileSmart(
        file,
        CONTENT,
        "Add a"
      )
    ).resolves.toEqual(written);
    expect(
      first.calls.filter((call) => call.kind === "runGhWorkflow")
    ).toHaveLength(1);
    expect(
      second.calls.filter((call) => call.kind === "runGhWorkflow")
    ).toEqual([]);
    expect(second.calls.map((call) => call.args[1])).toEqual([
      "/repos/octo/app/git/ref/heads/main",
      `/repos/octo/app/contents/.github/workflows/a.yml?ref=${HEAD}`,
      "/repos/octo/app/contents/.github/workflows/a.yml",
      "/repos/octo/app/commits?per_page=100&page=1"
    ]);
    // The confirmed write is only reconciled, so no request body is staged.
    expect(second.tempWrites).toEqual([]);
    expect(reloaded.state).toBe("cancelled");
  });

  it("does not write when the workflow already matches generated content", async () => {
    const bytes = Buffer.from(CONTENT, "base64");
    const blobSha = createHash("sha1")
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest("hex");
    const h = harness({
      runGh: [head(), { code: "0", stdout: blobSha }]
    });
    const committer = createWorkflowFileCommitter(h.ports, target);

    await expect(
      committer.commitWorkflowFileSmart(
        ".github/workflows/a.yml",
        CONTENT,
        "Add a"
      )
    ).resolves.toEqual({
      ok: true,
      changed: false,
      stderr: "",
      viaPr: false,
      commitSha: null,
      blobSha,
      contentSha256: CONTENT_DIGEST,
      previousBlobSha: blobSha,
      previousBlobKnown: true
    });
    expect(h.calls.filter((call) => call.kind === "runGhWorkflow")).toEqual([]);
    expect(h.tempWrites).toEqual([]);
  });

  it("does not trust stdout from a failed string command code", async () => {
    // Trusted, this blob would match the generated content and skip the write
    // as already done.
    const h = harness({
      runGh: [head(), { code: "ENOENT", stdout: BLOB }]
    });

    const result = await createWorkflowFileCommitter(
      h.ports,
      target
    ).commitWorkflowFileSmart(".github/workflows/a.yml", CONTENT, "Add a");
    expect(result).toMatchObject({
      ok: false,
      changed: false,
      viaPr: false
    });
    expect(result.stderr).toContain(
      'Radius could not read ".github/workflows/a.yml" on "main"'
    );
    expect(h.calls.filter((call) => call.kind === "runGhWorkflow")).toEqual([]);
    expect(h.tempWrites).toEqual([]);
  });

  it.each([
    ["the branch head cannot be read", [{ code: 1, stderr: "HTTP 500" }]],
    ["the branch head is not a commit id", [{ stdout: "main\n" }]],
    [
      "the file cannot be read at that head",
      [head(), { code: 1, stderr: "HTTP 403: Resource not accessible" }]
    ],
    ["the file blob is not an object id", [head(), { stdout: "blob-1\n" }]]
  ])(
    "neither journals nor sends a write when %s",
    async (_label, reads: Partial<CreateEnvironmentCommandResult>[]) => {
      const h = harness({ runGh: reads });
      const operation = createOperation({ operationId: "op_workflow" });
      h.ports.mutationRecovery = {
        isStopped: () => false,
        operation,
        persist: async () => {}
      };

      // A signed commit replaces the file without checking it, so a write
      // Radius cannot compare against the current file is never sent.
      const result = await createWorkflowFileCommitter(
        h.ports,
        target
      ).commitWorkflowFileSmart("p", CONTENT, "m");
      expect(result).toMatchObject({ ok: false, changed: false, viaPr: false });
      expect(result.stderr).toMatch(/could not read|did not report/);
      expect(operation.providerRecovery?.mutations ?? []).toEqual([]);
      expect(h.calls.filter((call) => call.kind === "runGhWorkflow")).toEqual(
        []
      );
      expect(h.tempWrites).toEqual([]);
    }
  );

  it("uses the workflow path to distinguish equal-content operation markers", async () => {
    const h = harness({
      runGh: [head(), ABSENT, head(), ABSENT],
      runGhWorkflow: [committed(), committed()]
    });
    const operation = createOperation({ operationId: "op_workflow" });
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };
    const committer = createWorkflowFileCommitter(h.ports, target);

    await committer.commitWorkflowFileSmart("first.yml", CONTENT, "Add first");
    await committer.commitWorkflowFileSmart(
      "second.yml",
      CONTENT,
      "Add second"
    );

    const messages = h.tempWrites.map(
      (body) => graphqlBody(body).variables.input.message
    );
    expect(messages[0]).toEqual({
      headline: "Add first",
      body: "Radius-Operation: radius-operation:op_workflow:workflow:first.yml:fff71b97a5a94949"
    });
    expect(messages[1]).toEqual({
      headline: "Add second",
      body: "Radius-Operation: radius-operation:op_workflow:workflow:second.yml:fff71b97a5a94949"
    });
  });

  it("adopts an unchanged workflow write from branch history after a timed-out response", async () => {
    const h = harness({
      runGh: [
        head(),
        ABSENT,
        {
          code: 0,
          stdout: JSON.stringify({ sha: "blob-recovered", content: CONTENT })
        },
        {
          code: 0,
          stdout: JSON.stringify(
            Array.from({ length: 100 }, () => ({
              sha: "d".repeat(40),
              commit: { message: "Unrelated commit" }
            }))
          )
        },
        {
          code: 0,
          // GitHub excludes an unchanged-content commit from path-filtered
          // history, but paginated branch history still returns its marker.
          stdout: JSON.stringify([
            {
              sha: "a".repeat(40),
              commit: {
                message:
                  "Add a\n\nRadius-Operation: radius-operation:op_workflow:workflow:.github/workflows/a.yml:fff71b97a5a94949"
              }
            }
          ])
        }
      ],
      runGhWorkflow: [{ code: 1, timedOut: true }]
    });
    const operation = createOperation({ operationId: "op_workflow" });
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };
    const committer = createWorkflowFileCommitter(h.ports, target);

    await expect(
      committer.commitWorkflowFileSmart(
        ".github/workflows/a.yml",
        CONTENT,
        "Add a"
      )
    ).resolves.toMatchObject({
      ok: true,
      viaPr: false,
      commitSha: "a".repeat(40),
      blobSha: "blob-recovered",
      contentSha256: CONTENT_DIGEST,
      previousBlobKnown: true
    });
    expect(
      h.calls.filter((call) => call.kind === "runGhWorkflow")
    ).toHaveLength(1);
    expect(
      h.calls
        .filter((call) => call.args[1]?.includes("/commits?"))
        .map((call) => call.args[1])
    ).toEqual([
      "/repos/octo/app/commits?per_page=100&page=1",
      "/repos/octo/app/commits?per_page=100&page=2"
    ]);
    expect(operation.providerRecovery.mutations[0]).toMatchObject({
      status: "confirmed",
      intent: {
        branch: "<default>",
        path: ".github/workflows/a.yml",
        previousBlobSha: null,
        previousBlobKnown: true,
        contentSha256: CONTENT_DIGEST
      }
    });
  });

  it("stops pagination once the exact commit is found on a full page", async () => {
    const operationMarker =
      "radius-operation:op_workflow:workflow:.github/workflows/a.yml:fff71b97a5a94949";
    const history = [
      {
        sha: "a".repeat(40),
        commit: { message: `Add a\n\nRadius-Operation: ${operationMarker}` }
      },
      ...Array.from({ length: 99 }, () => ({
        sha: "d".repeat(40),
        commit: { message: "Unrelated commit" }
      }))
    ];
    const h = harness({
      runGh: [
        head(),
        ABSENT,
        {
          code: 0,
          stdout: JSON.stringify({ sha: "blob-recovered", content: CONTENT })
        },
        { code: 0, stdout: JSON.stringify(history) }
      ],
      runGhWorkflow: [{ code: 1, timedOut: true }]
    });
    const operation = createOperation({ operationId: "op_workflow" });
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        ".github/workflows/a.yml",
        CONTENT,
        "Add a"
      )
    ).resolves.toMatchObject({ ok: true, commitSha: "a".repeat(40) });
    expect(
      h.calls.filter((call) => call.args[1]?.includes("/commits?"))
    ).toHaveLength(1);
  });

  it("stops pagination once the operation marker is ambiguous", async () => {
    const operationMarker =
      "radius-operation:op_workflow:workflow:.github/workflows/a.yml:fff71b97a5a94949";
    const history = [
      {
        sha: "a".repeat(40),
        commit: { message: `Add a\n\nRadius-Operation: ${operationMarker}` }
      },
      {
        sha: "b".repeat(40),
        commit: { message: `Add a\n\nRadius-Operation: ${operationMarker}` }
      },
      ...Array.from({ length: 98 }, () => ({
        sha: "d".repeat(40),
        commit: { message: "Unrelated commit" }
      }))
    ];
    const h = harness({
      runGh: [
        head(),
        ABSENT,
        {
          code: 0,
          stdout: JSON.stringify({ sha: "blob-recovered", content: CONTENT })
        },
        { code: 0, stdout: JSON.stringify(history) }
      ],
      runGhWorkflow: [{ code: 1, timedOut: true }]
    });
    const operation = createOperation({ operationId: "op_workflow" });
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        ".github/workflows/a.yml",
        CONTENT,
        "Add a"
      )
    ).rejects.toMatchObject({
      code: "provider-mutation-manual-required",
      message: expect.stringContaining("one exact commit")
    });
    expect(
      h.calls.filter((call) => call.args[1]?.includes("/commits?"))
    ).toHaveLength(1);
  });

  it.each([
    ["invalid JSON", "not-json"],
    ["a non-array response", JSON.stringify({ message: "unexpected" })]
  ])("fails closed for %s in commit history", async (_label, history) => {
    const h = harness({
      runGh: [
        head(),
        ABSENT,
        {
          code: 0,
          stdout: JSON.stringify({ sha: "blob-recovered", content: CONTENT })
        },
        { code: 0, stdout: history }
      ],
      runGhWorkflow: [{ code: 1, timedOut: true }]
    });
    const operation = createOperation({ operationId: "op_workflow" });
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        ".github/workflows/a.yml",
        CONTENT,
        "Add a"
      )
    ).rejects.toMatchObject({
      code: "provider-mutation-manual-required",
      message: expect.stringContaining("unreadable commit history")
    });
  });

  it("fails closed when commit history exceeds the pagination bound", async () => {
    const fullPage = JSON.stringify(
      Array.from({ length: 100 }, () => ({
        sha: "d".repeat(40),
        commit: { message: "Unrelated commit" }
      }))
    );
    const h = harness({
      runGh: [
        head(),
        ABSENT,
        {
          code: 0,
          stdout: JSON.stringify({ sha: "blob-recovered", content: CONTENT })
        },
        ...Array.from({ length: 100 }, () => ({
          code: 0,
          stdout: fullPage
        }))
      ],
      runGhWorkflow: [{ code: 1, timedOut: true }]
    });
    const operation = createOperation({ operationId: "op_workflow" });
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        ".github/workflows/a.yml",
        CONTENT,
        "Add a"
      )
    ).rejects.toMatchObject({
      code: "provider-mutation-manual-required",
      message: expect.stringContaining("could not finish searching")
    });
    expect(
      h.calls.filter((call) => call.args[1]?.includes("/commits?"))
    ).toHaveLength(100);
  });

  it("fails closed immediately when commit history cannot be read", async () => {
    const h = harness({
      runGh: [
        head(),
        ABSENT,
        {
          code: 0,
          stdout: JSON.stringify({ sha: "blob-recovered", content: CONTENT })
        },
        { code: 1, stderr: "commit history temporarily unavailable" }
      ],
      runGhWorkflow: [{ code: 1, timedOut: true }]
    });
    const operation = createOperation({ operationId: "op_workflow" });
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        ".github/workflows/a.yml",
        CONTENT,
        "Add a"
      )
    ).rejects.toMatchObject({
      code: "provider-mutation-manual-required",
      message: expect.stringContaining("unreadable commit history")
    });
    expect(operation.providerRecovery.mutations[0]).toMatchObject({
      status: "manual_required"
    });
  });

  it("fails closed when exact created commit provenance cannot be recovered", async () => {
    const h = harness({
      runGh: [
        head(),
        ABSENT,
        {
          code: 0,
          stdout: JSON.stringify({ sha: "blob-recovered", content: CONTENT })
        },
        { code: 0, stdout: "[]" }
      ],
      runGhWorkflow: [{ code: 1, timedOut: true }]
    });
    const operation = createOperation({ operationId: "op_workflow" });
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        ".github/workflows/a.yml",
        CONTENT,
        "Add a"
      )
    ).rejects.toMatchObject({
      code: "provider-mutation-manual-required",
      message: expect.stringContaining("one exact commit")
    });
    expect(operation.providerRecovery.mutations[0]).toMatchObject({
      status: "manual_required"
    });
  });

  it("fails closed when the workflow path changed after a timed-out response", async () => {
    const otherContent = Buffer.from("different").toString("base64");
    const h = harness({
      runGh: [
        head(),
        ABSENT,
        {
          code: 0,
          stdout: JSON.stringify({
            sha: "blob-other",
            content: otherContent
          })
        }
      ],
      runGhWorkflow: [{ code: 1, timedOut: true }]
    });
    const operation = createOperation({ operationId: "op_workflow" });
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        ".github/workflows/a.yml",
        CONTENT,
        "Add a"
      )
    ).rejects.toMatchObject({
      code: "provider-mutation-manual-required",
      message: expect.stringContaining("will not overwrite or remove it")
    });
    expect(operation.providerRecovery.state).toBe("manual_required");
  });

  it("commits straight to the default branch and reports no pull request", async () => {
    const h = harness({
      runGh: [head(), ABSENT],
      runGhWorkflow: [committed()]
    });
    const committer = createWorkflowFileCommitter(h.ports, target);

    await expect(
      committer.commitWorkflowFileSmart(
        ".github/workflows/a.yml",
        CONTENT,
        "Add a"
      )
    ).resolves.toEqual({
      ok: true,
      changed: true,
      stderr: "",
      viaPr: false,
      ...COMMITTED_PROVENANCE
    });
    expect(committer.pullRequestState()).toBeUndefined();
    expect(h.steps).toEqual([]);
    expect(h.calls.map((call) => call.args)).toEqual([
      ["api", "/repos/octo/app/git/ref/heads/main", "--jq", ".object.sha"],
      [
        "api",
        `/repos/octo/app/contents/.github/workflows/a.yml?ref=${HEAD}`,
        "--jq",
        ".sha"
      ],
      ["api", "graphql", "--input", "/tmp/body-1.json"]
    ]);
    expect(graphqlBody(h.tempWrites[0])).toEqual({
      query: expect.stringContaining("createCommitOnBranch"),
      variables: {
        input: {
          branch: { repositoryNameWithOwner: "octo/app", branchName: "main" },
          message: { headline: "Add a" },
          expectedHeadOid: HEAD,
          fileChanges: {
            additions: [{ path: ".github/workflows/a.yml", contents: CONTENT }]
          }
        }
      }
    });
  });

  it("updates an existing file on top of the head commit it read", async () => {
    const h = harness({
      runGh: [head(), present(BLOB_BEFORE)],
      runGhWorkflow: [committed()]
    });
    const committer = createWorkflowFileCommitter(h.ports, target);

    await committer.commitWorkflowFileSmart(
      ".github/workflows/a.yml",
      CONTENT,
      "Update a"
    );
    // The commit only lands while the branch is still at the head whose blob
    // Radius read, so the file it replaces is the one it saw.
    expect(graphqlBody(h.tempWrites[0]).variables.input).toMatchObject({
      message: { headline: "Update a" },
      expectedHeadOid: HEAD,
      fileChanges: {
        additions: [{ path: ".github/workflows/a.yml", contents: CONTENT }]
      }
    });
  });

  it("removes the request body file after the commit, success or failure", async () => {
    const h = harness({
      runGh: [head(), ABSENT, head(), ABSENT],
      runGhWorkflow: [{ code: 1, stderr: "HTTP 500" }, committed()]
    });
    const committer = createWorkflowFileCommitter(h.ports, target);

    await committer.commitWorkflowFileSmart("p", CONTENT, "m");
    expect(h.tempRemovals).toEqual(["/tmp/body-1.json"]);
    await committer.commitWorkflowFileSmart("q", CONTENT, "m");
    expect(h.tempRemovals).toEqual(["/tmp/body-1.json", "/tmp/body-2.json"]);
  });

  it("captures the commit, blob and content identities of a successful write", async () => {
    const h = harness({
      runGh: [head(), ABSENT],
      runGhWorkflow: [committed()]
    });
    const committer = createWorkflowFileCommitter(h.ports, target);

    // Everything a later rollback needs to prove this file is still Radius's
    // own work, captured at the moment of the write rather than reconstructed.
    // The blob is the git blob of the exact content sent, since the GraphQL
    // answer names only the commit.
    await expect(
      committer.commitWorkflowFileSmart(
        ".github/workflows/a.yml",
        CONTENT,
        "Add a"
      )
    ).resolves.toEqual({
      ok: true,
      changed: true,
      stderr: "",
      viaPr: false,
      commitSha: COMMIT,
      blobSha: BLOB,
      contentSha256: CONTENT_DIGEST,
      previousBlobSha: null,
      previousBlobKnown: true
    });
  });

  it("records the blob it replaced so a rollback can restore it", async () => {
    const h = harness({
      runGh: [head(), present(BLOB_BEFORE)],
      runGhWorkflow: [committed()]
    });
    const committer = createWorkflowFileCommitter(h.ports, target);

    await expect(
      committer.commitWorkflowFileSmart(
        ".github/workflows/a.yml",
        CONTENT,
        "Update a"
      )
    ).resolves.toMatchObject({
      previousBlobSha: BLOB_BEFORE,
      previousBlobKnown: true
    });
  });

  it("keeps a failed commit free of provenance", async () => {
    const h = harness({
      runGh: [head(), ABSENT],
      runGhWorkflow: [{ code: 1, stderr: "HTTP 500" }]
    });
    const committer = createWorkflowFileCommitter(h.ports, target);

    await expect(
      committer.commitWorkflowFileSmart("p", CONTENT, "m")
    ).resolves.toEqual({
      ok: false,
      changed: false,
      stderr: "HTTP 500",
      viaPr: false
    });
  });

  it("surfaces a non-permission failure verbatim without opening a pull request", async () => {
    const h = harness({
      runGh: [head(), ABSENT],
      runGhWorkflow: [{ code: 1, stderr: "HTTP 500: server error" }]
    });
    const committer = createWorkflowFileCommitter(h.ports, target);

    await expect(
      committer.commitWorkflowFileSmart("p", CONTENT, "m")
    ).resolves.toEqual({
      ok: false,
      changed: false,
      stderr: "HTTP 500: server error",
      viaPr: false
    });
    expect(committer.pullRequestState()).toBeUndefined();
  });
});

describe("the protected-branch pull-request fallback", () => {
  it("adopts a timed-out operation-specific branch without creating a duplicate", async () => {
    const h = harness({
      runGh: [
        head(),
        ABSENT,
        {
          code: 0,
          stdout: JSON.stringify({ object: { sha: "sha-1" } })
        },
        head(BRANCH_HEAD),
        ABSENT
      ],
      runGhWorkflow: [PROTECTED, committed()],
      defaultBranch: "main",
      headSha: "sha-1",
      createBranch: { ok: false, stderr: "terminated", timedOut: true }
    });
    const operation = createOperation({ operationId: "op_workflow" });
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };
    const committer = createWorkflowFileCommitter(h.ports, target);

    await expect(
      committer.commitWorkflowFileSmart("p", CONTENT, "m")
    ).resolves.toMatchObject({ ok: true, viaPr: true });
    expect(operation.providerRecovery.mutations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "github_branch.create",
          status: "confirmed"
        })
      ])
    );
  });

  it("removes a recovered empty setup branch before automatic rollback", async () => {
    const h = harness({
      runGh: [
        {
          code: 0,
          stdout: JSON.stringify({ object: { sha: "sha-1" } })
        }
      ],
      runGhWorkflow: [{ code: 0 }],
      defaultBranch: "main",
      headSha: "sha-1"
    });
    const operation = createOperation({ operationId: "op_workflow" });
    operation.recoveryState = "provider_reconciliation_pending";
    prepareProviderMutation(operation, {
      kind: "github_branch.create",
      target: "octo/app\0radius/setup-dev-workflows-workflow\0sha-1",
      providerIdempotencyKey: "radius/setup-dev-workflows-workflow"
    });
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };
    const committer = createWorkflowFileCommitter(h.ports, target);

    await expect(
      committer.commitWorkflowFileSmart("p", CONTENT, "m")
    ).rejects.toMatchObject({
      code: "provider-mutation-recovered-rollback"
    });
    expect(
      h.calls.filter(
        (call) => call.kind === "runGhWorkflow" && call.args.includes("DELETE")
      )
    ).toHaveLength(1);
  });

  it("reports no removal and starts no rollback when GitHub refuses the delete", async () => {
    const h = harness({
      runGh: [
        { code: 0, stdout: JSON.stringify({ object: { sha: "sha-1" } }) }
      ],
      runGhWorkflow: [
        { code: 1, stderr: "HTTP 403: Required status check is not met" }
      ],
      defaultBranch: "main",
      headSha: "sha-1"
    });
    const operation = createOperation({ operationId: "op_workflow" });
    operation.recoveryState = "provider_reconciliation_pending";
    prepareProviderMutation(operation, {
      kind: "github_branch.create",
      target: "octo/app\0radius/setup-dev-workflows-workflow\0sha-1",
      providerIdempotencyKey: "radius/setup-dev-workflows-workflow"
    });
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toMatchObject({
      code: "provider-mutation-manual-required"
    });
    // One delete attempt, never repeated, and no rollback claimed off the back
    // of a removal that did not happen.
    expect(
      h.calls.filter(
        (call) => call.kind === "runGhWorkflow" && call.args.includes("DELETE")
      )
    ).toHaveLength(1);
    expect(operation.providerRecovery.state).toBe("rollback_pending");
    expect(
      operation.providerRecovery.mutations.find(
        (entry: { kind: string }) => entry.kind === "github_branch.delete"
      )
    ).toMatchObject({ status: "manual_required" });
    // Manual guidance is what stops the automatic rollback from starting off a
    // removal that never happened; the record still offers a customer-driven
    // rollback for the resources Radius can prove it owns.
    expect(providerRecoveryManualGuidance(operation)).toContain(
      "Remove that exact branch yourself"
    );
  });

  it("leaves the delete unresolved when its answer is lost rather than refused", async () => {
    const h = harness({
      runGh: [
        { code: 0, stdout: JSON.stringify({ object: { sha: "sha-1" } }) },
        // The reconcile read that follows the lost delete.
        { code: 1, stderr: "HTTP 500: server error" }
      ],
      runGhWorkflow: [{ code: 1, stderr: "socket hang up" }],
      defaultBranch: "main",
      headSha: "sha-1"
    });
    const operation = createOperation({ operationId: "op_workflow" });
    operation.recoveryState = "provider_reconciliation_pending";
    prepareProviderMutation(operation, {
      kind: "github_branch.create",
      target: "octo/app\0radius/setup-dev-workflows-workflow\0sha-1",
      providerIdempotencyKey: "radius/setup-dev-workflows-workflow"
    });
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toMatchObject({ code: "provider-mutation-outcome-unknown" });
    expect(
      operation.providerRecovery.mutations.find(
        (entry: { kind: string }) => entry.kind === "github_branch.delete"
      )
    ).toMatchObject({ status: "outcome_unknown" });
    expect(
      h.calls.filter(
        (call) => call.kind === "runGhWorkflow" && call.args.includes("DELETE")
      )
    ).toHaveLength(1);
  });

  it("creates a branch off the default branch head and re-commits there", async () => {
    const trunk = { ...target, defaultBranch: "trunk" };
    const h = harness({
      runGh: [head(), ABSENT, ABSENT],
      runGhWorkflow: [
        refused(
          "BRANCH_PROTECTION_RULE_VIOLATION",
          "protected branch 'trunk' check failed: Changes must be made through a pull request."
        ),
        committed()
      ],
      defaultBranch: "trunk",
      headSha: BRANCH_HEAD,
      createBranch: { ok: true, stderr: "" }
    });
    const committer = createWorkflowFileCommitter(h.ports, trunk);

    await expect(
      committer.commitWorkflowFileSmart("p", CONTENT, "m")
    ).resolves.toEqual({
      ok: true,
      changed: true,
      stderr: "",
      viaPr: true,
      ...COMMITTED_PROVENANCE
    });
    expect(committer.pullRequestState()).toEqual({
      branch: "radius/setup-dev-workflows-1700000000000",
      base: "trunk"
    });
    expect(h.steps).toEqual([
      'ℹ️ No permission to push to "trunk" directly — committing workflows to branch "radius/setup-dev-workflows-1700000000000" and opening a pull request.'
    ]);
    expect(graphqlBody(h.tempWrites[0]).variables.input.branch.branchName).toBe(
      "trunk"
    );
    // The branch was just cut from this commit, so the retry reads the blob
    // there and commits on top of it without reading the new ref.
    expect(h.calls.slice(3).map((call) => call.args[1])).toEqual([
      `/repos/octo/app/contents/p?ref=${BRANCH_HEAD}`,
      "graphql"
    ]);
    expect(graphqlBody(h.tempWrites[1]).variables.input).toMatchObject({
      branch: {
        repositoryNameWithOwner: "octo/app",
        branchName: "radius/setup-dev-workflows-1700000000000"
      },
      expectedHeadOid: BRANCH_HEAD
    });
  });

  it("finishes the first fallback commit when Stop arrives after branch creation", async () => {
    const h = harness({
      runGh: [head(), ABSENT, ABSENT],
      runGhWorkflow: [PROTECTED, committed()],
      defaultBranch: "main",
      headSha: BRANCH_HEAD,
      createBranch: { ok: true, stderr: "" }
    });
    const operation = createOperation({ operationId: "op_workflow" });
    const boundaries: string[] = [];
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {
        const fallbackWrite = operation.providerRecovery.mutations.find(
          (entry: {
            kind: string;
            status: string;
            intent?: { branch?: string };
          }) =>
            entry.kind === "github_workflow.put" &&
            entry.intent?.branch === "radius/setup-dev-workflows-workflow" &&
            entry.status === "prepared"
        );
        if (fallbackWrite) requestStop(operation);
      },
      beforeMutation: async (kind) => {
        boundaries.push(kind);
        return true;
      }
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).resolves.toMatchObject({ ok: true, viaPr: true });

    expect(operation.stopRequested).toBe(true);
    expect(
      boundaries.filter((kind) => kind === "github_workflow.put")
    ).toHaveLength(1);
    expect(
      h.calls.filter((call) => call.kind === "runGhWorkflow")
    ).toHaveLength(2);
  });

  it("refuses PR fallback when the repository reports no default branch", async () => {
    const h = harness({
      runGh: [head(), ABSENT],
      runGhWorkflow: [PROTECTED],
      defaultBranch: null
    });
    const committer = createWorkflowFileCommitter(h.ports, target);

    await expect(
      committer.commitWorkflowFileSmart("p", CONTENT, "m")
    ).resolves.toEqual({
      ok: false,
      changed: false,
      stderr: `${PROTECTED_MESSAGE} (PR fallback failed: could not resolve the repository default branch)`,
      viaPr: false
    });
    expect(committer.pullRequestState()).toBeUndefined();
  });

  it("reports the branch commit failure when the fallback commit is refused too", async () => {
    const stale =
      'Expected branch to point to "5555555555555555555555555555555555555555" but it did not.  Pull and try again.';
    const h = harness({
      runGh: [head(), ABSENT, ABSENT],
      runGhWorkflow: [PROTECTED, refused("STALE_DATA", stale)],
      defaultBranch: "trunk",
      headSha: BRANCH_HEAD,
      createBranch: { ok: true, stderr: "" }
    });
    const committer = createWorkflowFileCommitter(h.ports, target);

    // The branch exists, so the failure belongs to it: no provenance is
    // reported, and the caller is told the commit went through the pull-request
    // path. A moved setup branch is not re-read and resent.
    await expect(
      committer.commitWorkflowFileSmart("p", CONTENT, "m")
    ).resolves.toEqual({
      ok: false,
      changed: false,
      stderr: stale,
      viaPr: true
    });
    expect(committer.pullRequestState()).toMatchObject({ base: "trunk" });
    expect(
      h.calls.filter((call) => call.kind === "runGhWorkflow")
    ).toHaveLength(2);
  });

  it("sends every later commit to the established branch without probing the default branch again", async () => {
    const second = "4".repeat(40);
    const h = harness({
      runGh: [head(), ABSENT, ABSENT, ABSENT],
      runGhWorkflow: [PROTECTED, committed(), committed(second)],
      defaultBranch: "main",
      headSha: BRANCH_HEAD,
      createBranch: { ok: true, stderr: "" }
    });
    const committer = createWorkflowFileCommitter(h.ports, target);

    await committer.commitWorkflowFileSmart("first", CONTENT, "m");
    const before = h.calls.length;
    await expect(
      committer.commitWorkflowFileSmart("second", CONTENT, "m")
    ).resolves.toEqual({
      ok: true,
      changed: true,
      stderr: "",
      viaPr: true,
      ...COMMITTED_PROVENANCE,
      commitSha: second
    });
    // `createBranchRef` is scripted once; a second branch creation would exhaust
    // it and throw, so a single announcement pins the laziness.
    expect(h.steps).toHaveLength(1);
    // The second write builds on Radius's own first commit there.
    expect(h.calls.slice(before).map((call) => call.args[1])).toEqual([
      `/repos/octo/app/contents/second?ref=${COMMIT}`,
      "graphql"
    ]);
    expect(graphqlBody(h.tempWrites[2]).variables.input.expectedHeadOid).toBe(
      COMMIT
    );
  });

  it("reports a failed commit on the pull-request branch as a pull-request commit", async () => {
    const h = harness({
      runGh: [head(), ABSENT, ABSENT, ABSENT],
      runGhWorkflow: [PROTECTED, committed(), { code: 1, stderr: "HTTP 422" }],
      defaultBranch: "main",
      headSha: BRANCH_HEAD,
      createBranch: { ok: true, stderr: "" }
    });
    const committer = createWorkflowFileCommitter(h.ports, target);

    await committer.commitWorkflowFileSmart("first", CONTENT, "m");
    await expect(
      committer.commitWorkflowFileSmart("second", CONTENT, "m")
    ).resolves.toEqual({
      ok: false,
      changed: false,
      stderr: "HTTP 422",
      viaPr: true
    });
  });

  it("reports cancellation on an established pull-request branch", async () => {
    const h = harness({
      runGh: [head(), ABSENT, ABSENT, ABSENT],
      runGhWorkflow: [PROTECTED, committed()],
      defaultBranch: "main",
      headSha: BRANCH_HEAD,
      createBranch: { ok: true, stderr: "" }
    });
    const operation = createOperation({ operationId: "op_workflow" });
    let stopLaterWrites = false;
    h.ports.mutationRecovery = {
      operation,
      isStopped: () => false,
      persist: async () => {},
      beforeMutation: async (kind) =>
        kind !== "github_workflow.put" || !stopLaterWrites
    };
    const committer = createWorkflowFileCommitter(h.ports, target);

    await expect(
      committer.commitWorkflowFileSmart("first", CONTENT, "m")
    ).resolves.toMatchObject({ ok: true, viaPr: true });
    stopLaterWrites = true;

    await expect(
      committer.commitWorkflowFileSmart("second", CONTENT, "m")
    ).resolves.toEqual({
      ok: false,
      changed: false,
      cancelled: true,
      stderr: "Operation stopped before writing the workflow.",
      viaPr: true
    });
    expect(
      h.calls.filter((call) => call.kind === "runGhWorkflow")
    ).toHaveLength(2);
  });

  it("keeps the original refusal and explains the fallback failure when the base head cannot be resolved", async () => {
    const h = harness({
      runGh: [head(), ABSENT],
      runGhWorkflow: [PROTECTED],
      defaultBranch: "main",
      headSha: null
    });
    const committer = createWorkflowFileCommitter(h.ports, target);

    await expect(
      committer.commitWorkflowFileSmart("p", CONTENT, "m")
    ).resolves.toEqual({
      ok: false,
      changed: false,
      stderr: `${PROTECTED_MESSAGE} (PR fallback failed: could not resolve head of base branch "main")`,
      viaPr: false
    });
    expect(committer.pullRequestState()).toBeUndefined();
  });

  it("keeps the original refusal when the branch cannot be created", async () => {
    const h = harness({
      runGh: [head(), ABSENT],
      runGhWorkflow: [PROTECTED],
      defaultBranch: "main",
      headSha: "sha-1",
      createBranch: { ok: false, stderr: "name already exists" }
    });
    const committer = createWorkflowFileCommitter(h.ports, target);

    await expect(
      committer.commitWorkflowFileSmart("p", CONTENT, "m")
    ).resolves.toEqual({
      ok: false,
      changed: false,
      stderr: `${PROTECTED_MESSAGE} (PR fallback failed: could not create branch "radius/setup-dev-workflows-1700000000000": name already exists)`,
      viaPr: false
    });
    expect(committer.pullRequestState()).toBeUndefined();
  });

  it("honors Stop after journaling the fallback branch without creating it", async () => {
    const h = harness({
      runGh: [head(), ABSENT],
      runGhWorkflow: [PROTECTED],
      defaultBranch: "main",
      headSha: "sha-1"
    });
    const operation = createOperation({ operationId: "op_workflow" });
    let branchBoundaries = 0;
    h.ports.mutationRecovery = {
      operation,
      isStopped: () => false,
      persist: async () => {
        if (
          operation.providerRecovery.mutations.some(
            (entry: { kind: string; status: string }) =>
              entry.kind === "github_branch.create" &&
              entry.status === "prepared"
          )
        ) {
          requestStop(operation);
        }
      },
      beforeMutation: async (kind) => {
        if (kind !== "github_branch.create") return true;
        branchBoundaries += 1;
        return branchBoundaries === 1;
      }
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).resolves.toEqual({
      ok: false,
      changed: false,
      cancelled: true,
      stderr: "Operation stopped before creating the setup branch.",
      viaPr: false
    });
    expect(branchBoundaries).toBe(2);
    expect(committerBranchCreate(operation)).toMatchObject({
      status: "not_applied"
    });
  });

  it("fails closed when an interrupted branch create cannot read the branch", async () => {
    const operation = recoveringBranchCreate();
    const h = harness({
      runGh: [{ code: 1, stdout: "branch lookup unavailable" }],
      defaultBranch: "main"
    });
    h.ports.mutationRecovery = {
      operation,
      isStopped: () => false,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toThrow("branch lookup unavailable");
  });

  it.each([
    ["unreadable JSON", "not-json", "unreadable state"],
    ["a missing head sha", JSON.stringify({ object: {} }), "did not report"]
  ])(
    "fails closed when an interrupted branch create returns %s",
    async (_label, stdout, message) => {
      const operation = recoveringBranchCreate();
      const h = harness({
        runGh: [{ code: 0, stdout }],
        defaultBranch: "main"
      });
      h.ports.mutationRecovery = {
        operation,
        isStopped: () => false,
        persist: async () => {}
      };

      await expect(
        createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
          "p",
          CONTENT,
          "m"
        )
      ).rejects.toThrow(message);
    }
  );

  it("requires manual recovery when the interrupted branch moved", async () => {
    const operation = recoveringBranchCreate();
    const h = harness({
      runGh: [
        { code: 0, stdout: JSON.stringify({ object: { sha: "sha-other" } }) }
      ],
      defaultBranch: "main"
    });
    h.ports.mutationRecovery = {
      operation,
      isStopped: () => false,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toMatchObject({
      code: "provider-mutation-manual-required",
      message: expect.stringContaining("different commit")
    });
  });

  it("does not recreate an interrupted branch until its absence is proven", async () => {
    const operation = recoveringBranchCreate();
    const h = harness({
      runGh: [
        { code: 1, stderr: "HTTP 404: Not Found" },
        { code: 0, stdout: JSON.stringify([{ ref: "refs/heads/main" }]) },
        { code: 1, stderr: "HTTP 404: Not Found" }
      ],
      defaultBranch: "main"
    });
    h.ports.mutationRecovery = {
      operation,
      isStopped: () => false,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toThrow(
      'could not create branch "radius/setup-dev-workflows-workflow"'
    );
    expect(
      h.calls.map((call) => call.args[1]).filter((value) => value !== undefined)
    ).toEqual([
      "/repos/octo/app/git/ref/heads/radius%2Fsetup-dev-workflows-workflow",
      "/repos/octo/app/git/matching-refs/heads/radius%2Fsetup-dev-workflows-workflow?per_page=100&page=1",
      "/repos/octo/app/git/ref/heads/radius%2Fsetup-dev-workflows-workflow"
    ]);
    expect(committerBranchCreate(operation)).toMatchObject({
      status: "not_applied"
    });
  });
});

function recoveringBranchCreate() {
  const operation = createOperation({ operationId: "op_workflow" });
  operation.recoveryState = "provider_reconciliation_pending";
  prepareProviderMutation(operation, {
    kind: "github_branch.create",
    target: "octo/app\0radius/setup-dev-workflows-workflow\0sha-1",
    providerIdempotencyKey: "radius/setup-dev-workflows-workflow"
  });
  return operation;
}

function committerBranchCreate(operation: {
  providerRecovery: { mutations: Array<{ kind: string; status: string }> };
}) {
  return operation.providerRecovery.mutations.find(
    (entry) => entry.kind === "github_branch.create"
  );
}

describe("what survives a crash during a recovered branch delete", () => {
  function refusedDeleteHarness() {
    const h = harness({
      runGh: [
        { code: 0, stdout: JSON.stringify({ object: { sha: "sha-1" } }) }
      ],
      runGhWorkflow: [
        { code: 1, stderr: "HTTP 403: Required status check is not met" }
      ],
      defaultBranch: "main",
      headSha: "sha-1"
    });
    const operation = createOperation({ operationId: "op_workflow" });
    operation.recoveryState = "provider_reconciliation_pending";
    prepareProviderMutation(operation, {
      kind: "github_branch.create",
      target: "octo/app\u0000radius/setup-dev-workflows-workflow\u0000sha-1",
      providerIdempotencyKey: "radius/setup-dev-workflows-workflow"
    });
    return { h, operation };
  }

  it("never persists the refusal as a resolved non-application", async () => {
    const { h, operation } = refusedDeleteHarness();
    // Every state the record reaches disk in. A crash can land on any of them,
    // so none may say the delete is settled while the branch is still there.
    const saved: Array<string | undefined> = [];
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {
        saved.push(
          operation.providerRecovery.mutations.find(
            (entry: { kind: string }) => entry.kind === "github_branch.delete"
          )?.status
        );
      }
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toMatchObject({ code: "provider-mutation-manual-required" });

    expect(saved).toContain("manual_required");
    expect(saved).not.toContain("not_applied");
  });

  it("keeps the blocker after the refused record is reloaded", async () => {
    const { h, operation } = refusedDeleteHarness();
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toMatchObject({ code: "provider-mutation-manual-required" });
    const reloaded = fromPersistedOperation(toPersistedOperation(operation));

    expect(providerRecoveryManualGuidance(reloaded)).toContain(
      "Remove that exact branch yourself"
    );
  });
});

describe("the predecessor blob a workflow retry records", () => {
  const PATH = ".github/workflows/a.yml";
  const MARKED_COMMIT = JSON.stringify([
    {
      sha: "b".repeat(40),
      commit: {
        message:
          "Add a\n\nRadius-Operation: radius-operation:op_workflow:workflow:.github/workflows/a.yml:fff71b97a5a94949"
      }
    }
  ]);

  it("captures the blob the retry actually read, not the refused attempt's", async () => {
    const operation = createOperation({ operationId: "op_workflow" });
    // The branch moved and the re-read finds somebody else changed the file,
    // so GitHub wrote nothing and Radius refuses to overwrite it.
    const first = harness({
      runGh: [
        head(),
        present(BLOB_BEFORE),
        head(BRANCH_HEAD),
        present(BLOB_AFTER)
      ],
      runGhWorkflow: [
        refused(
          "STALE_DATA",
          `Expected branch to point to "${HEAD}" but it did not.  Pull and try again.`
        )
      ]
    });
    first.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };
    await expect(
      createWorkflowFileCommitter(first.ports, target).commitWorkflowFileSmart(
        PATH,
        CONTENT,
        "Add a"
      )
    ).resolves.toMatchObject({ ok: false });
    expect(operation.providerRecovery.mutations[0]).toMatchObject({
      status: "not_applied"
    });

    const second = harness({
      runGh: [head(BRANCH_HEAD), present(BLOB_AFTER)],
      runGhWorkflow: [committed()]
    });
    second.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(second.ports, target).commitWorkflowFileSmart(
        PATH,
        CONTENT,
        "Add a"
      )
    ).resolves.toMatchObject({
      ok: true,
      previousBlobSha: BLOB_AFTER,
      previousBlobKnown: true
    });
    expect(operation.providerRecovery.mutations[0].intent.previousBlobSha).toBe(
      BLOB_AFTER
    );
  });

  it("keeps the predecessor of a write still awaiting an answer", async () => {
    const operation = createOperation({ operationId: "op_workflow" });
    const first = harness({
      runGh: [
        head(),
        present(BLOB_BEFORE),
        { code: 1, stderr: "HTTP 500: server error" }
      ],
      runGhWorkflow: [{ code: 1, timedOut: true }]
    });
    first.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };
    await expect(
      createWorkflowFileCommitter(first.ports, target).commitWorkflowFileSmart(
        PATH,
        CONTENT,
        "Add a"
      )
    ).rejects.toMatchObject({ code: "provider-mutation-outcome-unknown" });

    // The file moved on, but this write is being reconciled rather than
    // retried, so the blob a revert would restore is still the one it read.
    const second = harness({
      runGh: [
        head(BRANCH_HEAD),
        present(BLOB_AFTER),
        {
          code: 0,
          stdout: JSON.stringify({ sha: "blob-written", content: CONTENT })
        },
        { code: 0, stdout: MARKED_COMMIT }
      ]
    });
    second.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(second.ports, target).commitWorkflowFileSmart(
        PATH,
        CONTENT,
        "Add a"
      )
    ).resolves.toMatchObject({ ok: true, previousBlobSha: BLOB_BEFORE });
    expect(
      second.calls.filter((call) => call.kind === "runGhWorkflow")
    ).toEqual([]);
  });
});

describe("workflow write interruption recovery", () => {
  it("cancels before journaling when the workflow boundary refuses the write", async () => {
    const h = harness({
      runGh: [head(), present(BLOB_BEFORE)]
    });
    const operation = createOperation({ operationId: "op_workflow" });
    h.ports.mutationRecovery = {
      operation,
      isStopped: () => false,
      persist: async () => {},
      beforeMutation: async () => false
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).resolves.toEqual({
      ok: false,
      changed: false,
      cancelled: true,
      stderr: "Operation stopped before writing the workflow.",
      viaPr: false
    });
    expect(operation.providerRecovery.mutations).toEqual([]);
    expect(h.tempWrites).toEqual([]);
  });

  it("honors Stop after journaling a workflow without calling GitHub", async () => {
    const h = harness({
      runGh: [head(), ABSENT]
    });
    const operation = createOperation({ operationId: "op_workflow" });
    let boundaries = 0;
    h.ports.mutationRecovery = {
      operation,
      isStopped: () => false,
      persist: async () => {
        if (
          operation.providerRecovery.mutations.some(
            (entry: { kind: string; status: string }) =>
              entry.kind === "github_workflow.put" &&
              entry.status === "prepared"
          )
        ) {
          requestStop(operation);
        }
      },
      beforeMutation: async () => {
        boundaries += 1;
        return boundaries === 1;
      }
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).resolves.toEqual({
      ok: false,
      changed: false,
      cancelled: true,
      stderr: "Operation stopped before writing the workflow.",
      viaPr: false
    });
    expect(boundaries).toBe(2);
    expect(h.calls.filter((call) => call.kind === "runGhWorkflow")).toEqual([]);
    expect(h.tempWrites).toEqual([]);
  });

  it("keeps the journal unresolved when Stop cannot complete without a boundary", async () => {
    const h = harness({
      runGh: [head(), ABSENT]
    });
    const operation = createOperation({ operationId: "op_workflow" });
    h.ports.mutationRecovery = {
      operation,
      isStopped: () => false,
      persist: async () => {
        if (
          operation.providerRecovery.mutations.some(
            (entry: { kind: string; status: string }) =>
              entry.kind === "github_workflow.put" &&
              entry.status === "prepared"
          )
        ) {
          requestStop(operation);
        }
      }
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toMatchObject({
      code: "provider-mutation-outcome-unknown"
    });
    expect(h.calls.filter((call) => call.kind === "runGhWorkflow")).toEqual([]);
    expect(h.tempWrites).toEqual([]);
  });

  it("reports a recovered workflow write as not applied when the path is absent", async () => {
    const operation = recoveringWorkflowPut();
    const h = harness({
      runGh: [
        { code: 1, stderr: "HTTP 404: Not Found" },
        { code: 1, stderr: "HTTP 404: Not Found" }
      ]
    });
    h.ports.mutationRecovery = {
      operation,
      isStopped: () => false,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).resolves.toEqual({
      ok: false,
      changed: false,
      stderr: "GitHub confirmed the workflow write was not applied.",
      viaPr: false
    });
    expect(h.calls.filter((call) => call.kind === "runGhWorkflow")).toEqual([]);
  });

  it("keeps a workflow write unresolved when GitHub cannot read its path", async () => {
    const operation = recoveringWorkflowPut();
    const h = harness({
      runGh: [
        { code: 1, stderr: "HTTP 404: Not Found" },
        { code: 1, stdout: "workflow lookup unavailable" }
      ]
    });
    h.ports.mutationRecovery = {
      operation,
      isStopped: () => false,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toMatchObject({
      code: "provider-mutation-outcome-unknown",
      message: expect.stringContaining("workflow lookup unavailable")
    });
  });

  it("uses a stable diagnostic when GitHub returns no workflow read detail", async () => {
    const operation = recoveringWorkflowPut();
    const h = harness({
      runGh: [{ code: 1, stderr: "HTTP 404: Not Found" }, { code: 1 }]
    });
    h.ports.mutationRecovery = {
      operation,
      isStopped: () => false,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toMatchObject({
      code: "provider-mutation-outcome-unknown",
      message: expect.stringContaining(
        "GitHub workflow state could not be read."
      )
    });
  });

  it("requires manual recovery for unreadable workflow state", async () => {
    const operation = recoveringWorkflowPut();
    const h = harness({
      runGh: [
        { code: 1, stderr: "HTTP 404: Not Found" },
        { code: 0, stdout: "not-json" }
      ]
    });
    h.ports.mutationRecovery = {
      operation,
      isStopped: () => false,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toMatchObject({
      code: "provider-mutation-manual-required",
      message: expect.stringContaining("unreadable state")
    });
  });

  it("requires exact content when the workflow response omits its body", async () => {
    const operation = recoveringWorkflowPut();
    const h = harness({
      runGh: [
        { code: 1, stderr: "HTTP 404: Not Found" },
        { code: 0, stdout: JSON.stringify({ sha: "blob-written" }) }
      ]
    });
    h.ports.mutationRecovery = {
      operation,
      isStopped: () => false,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toMatchObject({
      code: "provider-mutation-manual-required",
      message: expect.stringContaining("does not match the exact content")
    });
  });

  it("requires complete durable provenance before adopting a workflow write", async () => {
    const operation = recoveringWorkflowPut({
      branch: "<default>",
      path: "p",
      previousBlobSha: null,
      contentSha256: CONTENT_DIGEST,
      operationMarker:
        "radius-operation:op_workflow:workflow:p:fff71b97a5a94949"
    });
    const h = harness({
      runGh: [
        { code: 1, stderr: "HTTP 404: Not Found" },
        {
          code: 0,
          stdout: JSON.stringify({ sha: "blob-written", content: CONTENT })
        }
      ]
    });
    h.ports.mutationRecovery = {
      operation,
      isStopped: () => false,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toMatchObject({
      code: "provider-mutation-manual-required",
      message: expect.stringContaining("complete pre-write deletion provenance")
    });
  });
});

function recoveringWorkflowPut(intent?: {
  branch: string;
  path: string;
  previousBlobSha: string | null;
  previousBlobKnown?: boolean;
  contentSha256: string;
  operationMarker: string;
}) {
  const operation = createOperation({ operationId: "op_workflow" });
  operation.recoveryState = "provider_reconciliation_pending";
  prepareProviderMutation(operation, {
    kind: "github_workflow.put",
    target: "octo/app:<default>:p",
    intent: intent ?? {
      branch: "<default>",
      path: "p",
      previousBlobSha: null,
      previousBlobKnown: true,
      contentSha256: CONTENT_DIGEST,
      operationMarker:
        "radius-operation:op_workflow:workflow:p:fff71b97a5a94949"
    }
  });
  return operation;
}

describe("recovering a setup branch after the default branch moved", () => {
  const CREATE_TARGET =
    "octo/app\u0000radius/setup-dev-workflows-workflow\u0000sha-1";

  it("reads the branch and base commit the interrupted attempt journaled", () => {
    const operation = createOperation({ operationId: "op_workflow" });
    prepareProviderMutation(operation, {
      kind: "github_branch.create",
      target: CREATE_TARGET,
      providerIdempotencyKey: "radius/setup-dev-workflows-workflow"
    });

    expect(recordedSetupBranchCreate(operation, "octo/app")).toEqual({
      branch: "radius/setup-dev-workflows-workflow",
      baseSha: "sha-1"
    });
  });

  it.each([
    ["there is no record at all", null],
    ["the record names another repository", "other/repo"],
    ["the recorded target is malformed", "malformed"]
  ])("returns nothing when %s", (_label, variant) => {
    const operation = createOperation({ operationId: "op_workflow" });
    if (variant === "other/repo") {
      prepareProviderMutation(operation, {
        kind: "github_branch.create",
        target: "other/repo\u0000radius/setup-dev-workflows-workflow\u0000sha-1"
      });
    } else if (variant === "malformed") {
      prepareProviderMutation(operation, {
        kind: "github_branch.create",
        target: "malformed"
      });
    }

    expect(recordedSetupBranchCreate(operation, "octo/app")).toBeNull();
  });

  it("settles the journaled create before any new default-branch write", async () => {
    const operation = createOperation({ operationId: "op_workflow" });
    operation.recoveryState = "provider_reconciliation_pending";
    prepareProviderMutation(operation, {
      kind: "github_branch.create",
      target: CREATE_TARGET,
      providerIdempotencyKey: "radius/setup-dev-workflows-workflow"
    });
    const h = harness({
      runGh: [
        // The reconcile read of the recovered branch.
        { code: 0, stdout: JSON.stringify({ object: { sha: "sha-1" } }) }
      ],
      runGhWorkflow: [{ code: 0 }],
      // The default branch advanced while the extension was down.
      defaultBranch: "main",
      headSha: "sha-moved"
    });
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toMatchObject({ code: "provider-mutation-recovered-rollback" });

    // Exactly one create entry, and it is the one the interrupted attempt
    // wrote. A second entry keyed on the moved head could never be settled,
    // which would hold the repository behind a journal nothing can clear.
    const creates = operation.providerRecovery.mutations.filter(
      (entry: { kind: string }) => entry.kind === "github_branch.create"
    );
    expect(creates).toHaveLength(1);
    expect(creates[0]).toMatchObject({
      target: CREATE_TARGET,
      status: "confirmed"
    });
    expect(
      h.calls.filter((call) => call.kind === "runGhWorkflow")
    ).toHaveLength(1);
    expect(
      operation.providerRecovery.mutations.some(
        (entry: { status: string }) =>
          entry.status === "prepared" || entry.status === "outcome_unknown"
      )
    ).toBe(false);
  });

  it("reconciles a branch workflow after that workflow advanced the branch", async () => {
    const operation = createOperation({ operationId: "op_workflow" });
    operation.recoveryState = "provider_reconciliation_pending";
    const branchCreate = prepareProviderMutation(operation, {
      kind: "github_branch.create",
      target: CREATE_TARGET,
      providerIdempotencyKey: "radius/setup-dev-workflows-workflow"
    });
    settleProviderMutation(
      operation,
      branchCreate.mutationId,
      "confirmed",
      "GitHub acknowledged the branch."
    );
    const marker = "radius-operation:op_workflow:workflow:p:fff71b97a5a94949";
    prepareProviderMutation(operation, {
      kind: "github_workflow.put",
      target: "octo/app:radius/setup-dev-workflows-workflow:p",
      intent: {
        branch: "radius/setup-dev-workflows-workflow",
        path: "p",
        previousBlobSha: null,
        previousBlobKnown: true,
        contentSha256: workflowContentDigest(CONTENT),
        operationMarker: marker
      }
    });
    const h = harness({
      runGh: [
        { code: 0, stdout: "blob-written" },
        {
          code: 0,
          stdout: JSON.stringify({ sha: "blob-written", content: CONTENT })
        },
        {
          code: 0,
          stdout: JSON.stringify([
            {
              sha: "a".repeat(40),
              commit: { message: `m\n\nRadius-Operation: ${marker}` }
            }
          ])
        }
      ],
      defaultBranch: "main"
    });
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).resolves.toMatchObject({ ok: true, viaPr: true });

    expect(
      h.calls.filter((call) => call.kind === "runGhWorkflow")
    ).toHaveLength(0);
    expect(
      h.calls.find((call) => call.args[1]?.includes("/commits?"))?.args[1]
    ).toBe(
      "/repos/octo/app/commits?sha=radius%2Fsetup-dev-workflows-workflow&per_page=100&page=1"
    );
  });

  it("compares a recovered branch against the commit Radius cut it from", async () => {
    const operation = createOperation({ operationId: "op_workflow" });
    operation.recoveryState = "provider_reconciliation_pending";
    prepareProviderMutation(operation, {
      kind: "github_branch.create",
      target: CREATE_TARGET,
      providerIdempotencyKey: "radius/setup-dev-workflows-workflow"
    });
    const h = harness({
      runGh: [
        { code: 0, stdout: JSON.stringify({ object: { sha: "sha-1" } }) }
      ],
      runGhWorkflow: [
        { code: 1, stderr: "HTTP 403: Required status check is not met" }
      ],
      defaultBranch: "main",
      headSha: "sha-moved"
    });
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toMatchObject({ code: "provider-mutation-manual-required" });

    // The branch is exactly as Radius left it, so the refusal is about the
    // delete GitHub rejected — not a claim the branch holds somebody's work.
    expect(providerRecoveryManualGuidance(operation)).toContain(
      "Remove that exact branch yourself"
    );
    const deletes = operation.providerRecovery.mutations.filter(
      (entry: { kind: string }) => entry.kind === "github_branch.delete"
    );
    expect(deletes).toHaveLength(1);
    expect(deletes[0].target).toBe(CREATE_TARGET);
  });
});

describe("the in-process recovered branch delete", () => {
  const CREATE_TARGET =
    "octo/app\u0000radius/setup-dev-workflows-workflow\u0000sha-1";
  const NOT_FOUND = { code: 1, stderr: "HTTP 404: Not Found" };

  function recovering() {
    const operation = createOperation({ operationId: "op_workflow" });
    operation.recoveryState = "provider_reconciliation_pending";
    prepareProviderMutation(operation, {
      kind: "github_branch.create",
      target: CREATE_TARGET,
      providerIdempotencyKey: "radius/setup-dev-workflows-workflow"
    });
    return operation;
  }

  // The create reconcile read, then whatever the delete's own reconciliation
  // asks for.
  function script(...afterDelete: Array<Record<string, unknown>>) {
    return {
      runGh: [
        { code: 0, stdout: JSON.stringify({ object: { sha: "sha-1" } }) },
        ...afterDelete
      ],
      runGhWorkflow: [{ code: 1, stderr: "terminated", timedOut: true }],
      defaultBranch: "main",
      headSha: "sha-1"
    };
  }

  function deleteMutation(operation: {
    providerRecovery: { mutations: Array<{ kind: string; status: string }> };
  }) {
    return operation.providerRecovery.mutations.find(
      (entry) => entry.kind === "github_branch.delete"
    );
  }

  it("does not call the branch gone from the ref endpoint's 404 alone", async () => {
    const operation = recovering();
    // The ref 404s and the ref listing is refused: the account may simply not
    // be allowed to see this repository's refs, so nothing is concluded.
    const h = harness(
      script(NOT_FOUND, {
        code: 1,
        stderr: "HTTP 403: Resource not accessible"
      })
    );
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toMatchObject({ code: "provider-mutation-outcome-unknown" });

    expect(deleteMutation(operation)).toMatchObject({
      status: "outcome_unknown"
    });
  });

  it("settles the delete only from an exhaustive listing and a confirming reread", async () => {
    const operation = recovering();
    const h = harness(
      script(
        // The listing the account can complete, then the confirming reread.
        { code: 0, stdout: JSON.stringify([{ ref: "refs/heads/main" }]) },
        NOT_FOUND
      )
    );
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toMatchObject({ code: "provider-mutation-recovered-rollback" });

    expect(deleteMutation(operation)).toMatchObject({ status: "confirmed" });
  });

  it("refuses when the listing still holds the branch", async () => {
    const operation = recovering();
    const h = harness(
      script(
        {
          code: 0,
          stdout: JSON.stringify([
            { ref: "refs/heads/radius/setup-dev-workflows-workflow" }
          ])
        },
        // The head read that decides which refusal the customer reads.
        { code: 0, stdout: JSON.stringify({ object: { sha: "sha-1" } }) }
      )
    );
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toMatchObject({ code: "provider-mutation-manual-required" });

    expect(deleteMutation(operation)).toMatchObject({
      status: "manual_required"
    });
    expect(providerRecoveryManualGuidance(operation)).toContain(
      "will not repeat the delete blindly"
    );
  });

  it("refuses to delete a recovered branch that moved to replacement work", async () => {
    const operation = recovering();
    const h = harness(
      script(
        {
          code: 0,
          stdout: JSON.stringify([
            { ref: "refs/heads/radius/setup-dev-workflows-workflow" }
          ])
        },
        {
          code: 0,
          stdout: JSON.stringify({ object: { sha: "replacement-sha" } })
        }
      )
    );
    h.ports.mutationRecovery = {
      operation,
      isStopped: () => false,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toMatchObject({ code: "provider-mutation-manual-required" });

    expect(providerRecoveryManualGuidance(operation)).toContain(
      "may contain replacement work"
    );
    expect(deleteMutation(operation)).toMatchObject({
      status: "manual_required"
    });
  });

  it("issues the delete exactly once whatever the reconciliation decides", async () => {
    const operation = recovering();
    const h = harness(
      script(NOT_FOUND, {
        code: 1,
        stderr: "HTTP 403: Resource not accessible"
      })
    );
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toMatchObject({ code: "provider-mutation-outcome-unknown" });

    expect(
      h.calls.filter(
        (call) => call.kind === "runGhWorkflow" && call.args.includes("DELETE")
      )
    ).toHaveLength(1);
  });
});

describe("signed workflow commits through the recovery journal", () => {
  const MOVED_HEAD = "8".repeat(40);
  const SETUP_BRANCH = "radius/setup-dev-workflows-workflow";
  const MARKER = `radius-operation:op_workflow:workflow:p:${CONTENT_DIGEST.slice(0, 16)}`;
  const NOT_APPLIED = {
    ok: false,
    changed: false,
    stderr: "GitHub confirmed the workflow write was not applied.",
    viaPr: false
  };

  // Every status each workflow write reaches disk in, in order, keyed by the
  // journal target.
  function journal(h: Harness) {
    const operation = createOperation({ operationId: "op_workflow" });
    const saved = new Map<string, string[]>();
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {
        for (const entry of operation.providerRecovery.mutations as Array<{
          kind: string;
          target: string;
          status: string;
        }>) {
          if (entry.kind !== "github_workflow.put") continue;
          const history = saved.get(entry.target) ?? [];
          if (history.at(-1) !== entry.status) history.push(entry.status);
          saved.set(entry.target, history);
        }
      }
    };
    return { operation, saved };
  }

  function mutation(
    operation: ReturnType<typeof createOperation>,
    kind: string,
    target: string
  ) {
    return (
      operation.providerRecovery.mutations as Array<{
        kind: string;
        target: string;
        status: string;
      }>
    ).find((entry) => entry.kind === kind && entry.target === target);
  }

  const writes = (h: Harness) =>
    h.calls.filter((call) => call.kind === "runGhWorkflow");

  it.each([
    ["a branch protection rule", PROTECTED],
    [
      "a repository ruleset",
      refused(
        "FORBIDDEN",
        "Repository rule violations found\n\nChanges must be made through a pull request."
      )
    ],
    [
      "a missing write permission",
      refused(
        "FORBIDDEN",
        "kachawla does not have the correct permissions to execute `CreateCommitOnBranch`"
      )
    ],
    [
      "an integration without access",
      refused("FORBIDDEN", "Resource not accessible by integration")
    ],
    // GitHub's recorded answers for rulesets that block a direct commit.
    [
      "a ruleset waiting for code scanning",
      refused(
        "FORBIDDEN",
        "Repository rule violations found\n\nWaiting for Code Scanning results. Code Scanning may not be configured for the target branch.\n\n"
      )
    ],
    [
      "a ruleset requiring a deployment",
      refused(
        "FORBIDDEN",
        "Repository rule violations found\n\nMissing successful active prod deployment.\n\n"
      )
    ],
    [
      "a ruleset protecting the ref",
      refused(
        "FORBIDDEN",
        "Repository rule violations found\n\nCannot update this protected ref.\n\n"
      )
    ]
  ])(
    "journals a direct write GitHub refused for %s as not applied and commits on the setup branch",
    async (_label, refusal) => {
      const h = harness({
        runGh: [head(), ABSENT, ABSENT],
        runGhWorkflow: [refusal, committed()],
        defaultBranch: "main",
        headSha: BRANCH_HEAD,
        createBranch: { ok: true, stderr: "" }
      });
      const { operation, saved } = journal(h);

      await expect(
        createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
          "p",
          CONTENT,
          "m"
        )
      ).resolves.toEqual({
        ok: true,
        changed: true,
        stderr: "",
        viaPr: true,
        ...COMMITTED_PROVENANCE
      });
      // Refused is settled at once: no reconcile read ran between the refusal
      // and the fallback.
      expect(saved.get("octo/app:<default>:p")).toEqual([
        "prepared",
        "not_applied"
      ]);
      expect(saved.get(`octo/app:${SETUP_BRANCH}:p`)).toEqual([
        "prepared",
        "confirmed"
      ]);
      expect(
        mutation(
          operation,
          "github_branch.create",
          `octo/app\0${SETUP_BRANCH}\0${BRANCH_HEAD}`
        )
      ).toMatchObject({ status: "confirmed" });
      expect(writes(h)).toHaveLength(2);
      expect(
        graphqlBody(h.tempWrites[1]).variables.input.branch.branchName
      ).toBe(SETUP_BRANCH);
    }
  );

  it.each([
    ["a timed-out request", { code: 1, timedOut: true, stderr: "" }],
    [
      "a killed process",
      { code: "SIGKILL", stderr: "", stdout: committed().stdout }
    ],
    ["a gateway error", { code: 1, stderr: "HTTP 502: Bad Gateway" }],
    [
      "a plain-text protected-branch answer",
      { code: 1, stderr: "HTTP 403: protected branch" }
    ],
    [
      "an error type GitHub is not known to refuse with",
      refused("INTERNAL", "Something went wrong while executing your query.")
    ],
    [
      "a success without a commit id",
      {
        code: 0,
        stdout: JSON.stringify({ data: { createCommitOnBranch: null } })
      }
    ]
  ])(
    "reconciles %s from GitHub instead of resending it",
    async (_label, answer: Partial<CreateEnvironmentCommandResult>) => {
      const h = harness({
        runGh: [
          head(),
          ABSENT,
          { stdout: JSON.stringify({ sha: BLOB, content: CONTENT }) },
          {
            stdout: JSON.stringify([
              {
                sha: COMMIT,
                commit: { message: `m\n\nRadius-Operation: ${MARKER}` }
              }
            ])
          }
        ],
        runGhWorkflow: [answer]
      });
      const { saved } = journal(h);

      await expect(
        createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
          "p",
          CONTENT,
          "m"
        )
      ).resolves.toEqual({
        ok: true,
        changed: true,
        stderr: "",
        viaPr: false,
        ...COMMITTED_PROVENANCE
      });
      expect(saved.get("octo/app:<default>:p")).toEqual([
        "prepared",
        "outcome_unknown",
        "confirmed"
      ]);
      expect(writes(h)).toHaveLength(1);
      expect(h.tempWrites).toHaveLength(1);
      expect(h.calls.slice(3).map((call) => call.args[1])).toEqual([
        "/repos/octo/app/contents/p",
        "/repos/octo/app/commits?per_page=100&page=1"
      ]);
    }
  );

  it("re-reads and resends within one journal entry when another commit moved the default branch", async () => {
    const h = harness({
      runGh: [head(), ABSENT, head(MOVED_HEAD), ABSENT],
      runGhWorkflow: [
        refused(
          "STALE_DATA",
          `Expected branch to point to "${HEAD}" but it did not.  Pull and try again.`
        ),
        committed()
      ]
    });
    const { operation, saved } = journal(h);

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).resolves.toEqual({
      ok: true,
      changed: true,
      stderr: "",
      viaPr: false,
      ...COMMITTED_PROVENANCE
    });
    expect(saved.get("octo/app:<default>:p")).toEqual([
      "prepared",
      "confirmed"
    ]);
    expect(operation.providerRecovery.mutations).toHaveLength(1);
    const requests = h.tempWrites.map(
      (body) => graphqlBody(body).variables.input
    );
    expect(requests.map((input) => input.expectedHeadOid)).toEqual([
      HEAD,
      MOVED_HEAD
    ]);
    expect(requests[1].message).toEqual(requests[0].message);
    expect(h.tempRemovals).toEqual(["/tmp/body-1.json", "/tmp/body-2.json"]);
  });

  it("settles a default-branch write as not applied after three moved-branch refusals", async () => {
    const stale = (sha: string) =>
      refused(
        "STALE_DATA",
        `Expected branch to point to "${sha}" but it did not.  Pull and try again.`
      );
    const h = harness({
      runGh: [
        head(),
        ABSENT,
        head(MOVED_HEAD),
        ABSENT,
        head(BRANCH_HEAD),
        ABSENT
      ],
      runGhWorkflow: [stale(HEAD), stale(MOVED_HEAD), stale(BRANCH_HEAD)]
    });
    const { saved } = journal(h);

    const result = await createWorkflowFileCommitter(
      h.ports,
      target
    ).commitWorkflowFileSmart("p", CONTENT, "m");
    expect(result).toMatchObject({ ok: false, changed: false, viaPr: false });
    expect(result.stderr).toContain(`"${BRANCH_HEAD}"`);
    expect(saved.get("octo/app:<default>:p")).toEqual([
      "prepared",
      "not_applied"
    ]);
    expect(writes(h)).toHaveLength(3);
  });

  it("refuses to overwrite a file another commit changed after the default branch moved", async () => {
    const h = harness({
      runGh: [head(), ABSENT, head(MOVED_HEAD), present(BLOB_AFTER)],
      runGhWorkflow: [
        refused(
          "STALE_DATA",
          `Expected branch to point to "${HEAD}" but it did not.  Pull and try again.`
        )
      ]
    });
    const { saved } = journal(h);

    const result = await createWorkflowFileCommitter(
      h.ports,
      target
    ).commitWorkflowFileSmart("p", CONTENT, "m");
    expect(result).toMatchObject({ ok: false, viaPr: false });
    expect(result.stderr).toContain("did not overwrite it");
    expect(saved.get("octo/app:<default>:p")).toEqual([
      "prepared",
      "not_applied"
    ]);
    expect(writes(h)).toHaveLength(1);
  });

  it.each([
    {
      label: "a protection refusal on a branch named like a timeout",
      defaultBranch: "timeout",
      path: ".github/workflows/Not Found.yml",
      refusal: refused(
        "BRANCH_PROTECTION_RULE_VIOLATION",
        "protected branch 'timeout' check failed: Changes must be made through a pull request."
      ),
      fallback: true
    },
    {
      label: "a missing branch whose name reads like a lost answer",
      defaultBranch: "release/timed-out-ETIMEDOUT",
      path: ".github/workflows/socket hang up.yml",
      refusal: refused("NOT_FOUND", "Branch not found"),
      fallback: false
    }
  ])(
    "keeps the verdict of $label",
    async ({ defaultBranch, path, refusal, fallback }) => {
      const h = harness({
        runGh: [head(), ABSENT, ...(fallback ? [ABSENT] : [])],
        runGhWorkflow: [refusal, ...(fallback ? [committed()] : [])],
        ...(fallback ?
          {
            defaultBranch,
            headSha: BRANCH_HEAD,
            createBranch: { ok: true, stderr: "" }
          }
        : {})
      });
      const { saved } = journal(h);

      const result = await createWorkflowFileCommitter(h.ports, {
        ...target,
        defaultBranch
      }).commitWorkflowFileSmart(path, CONTENT, "m");
      expect(h.calls[1]?.args[1]).toBe(
        `/repos/octo/app/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${HEAD}`
      );
      expect(saved.get(`octo/app:<default>:${path}`)).toEqual([
        "prepared",
        "not_applied"
      ]);
      if (fallback) {
        expect(result).toMatchObject({ ok: true, viaPr: true });
      } else {
        expect(result).toEqual({
          ok: false,
          changed: false,
          stderr: "Branch not found",
          viaPr: false
        });
      }
      // A refusal is never followed by a reconcile read of the path.
      expect(
        h.calls.filter(
          (call) =>
            call.kind === "runGh" &&
            call.args[1]?.includes("/contents/") &&
            !call.args.includes("--jq")
        )
      ).toEqual([]);
    }
  );

  it.each([
    [
      "an error beside a returned commit",
      {
        code: 1,
        stdout: JSON.stringify({
          data: { createCommitOnBranch: { commit: { oid: COMMIT } } },
          errors: [
            {
              type: "FORBIDDEN",
              path: ["createCommitOnBranch"],
              message: "Resource not accessible by integration"
            }
          ]
        })
      }
    ],
    [
      "an error on a nested field",
      {
        code: 1,
        stdout: JSON.stringify({
          data: { createCommitOnBranch: null },
          errors: [
            {
              type: "FORBIDDEN",
              path: ["createCommitOnBranch", "commit", "oid"],
              message: "Resource not accessible by integration"
            }
          ]
        })
      }
    ],
    [
      "a refusal beside an unknown error",
      {
        code: 1,
        stdout: JSON.stringify({
          data: { createCommitOnBranch: null },
          errors: [
            {
              type: "FORBIDDEN",
              path: ["createCommitOnBranch"],
              message: "Resource not accessible by integration"
            },
            {
              type: "INTERNAL",
              path: ["createCommitOnBranch"],
              message: "Something went wrong"
            }
          ]
        })
      }
    ],
    [
      "a successful exit carrying errors",
      {
        code: 0,
        stdout: JSON.stringify({
          data: { createCommitOnBranch: { commit: { oid: COMMIT } } },
          errors: [{ message: "Resource not accessible by integration" }]
        })
      }
    ]
  ])(
    "treats a partial answer with %s as unknown rather than refused",
    async (_label, answer: Partial<CreateEnvironmentCommandResult>) => {
      // The reconcile read finds nothing at the path. getDefaultBranch is
      // unscripted, so a PR fallback would surface as a fallback failure.
      const h = harness({
        runGh: [head(), ABSENT, { code: 1, stderr: "HTTP 404: Not Found" }],
        runGhWorkflow: [answer]
      });
      const { saved } = journal(h);

      await expect(
        createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
          "p",
          CONTENT,
          "m"
        )
      ).resolves.toEqual(NOT_APPLIED);
      expect(saved.get("octo/app:<default>:p")).toEqual([
        "prepared",
        "outcome_unknown",
        "not_applied"
      ]);
      expect(writes(h)).toHaveLength(1);
    }
  );

  it("reconciles a write journaled before signed commits without sending a new one", async () => {
    const journaled = recoveringWorkflowPut({
      branch: "<default>",
      path: "p",
      previousBlobSha: BLOB_BEFORE,
      previousBlobKnown: true,
      contentSha256: CONTENT_DIGEST,
      operationMarker: MARKER
    });
    const operation = fromPersistedOperation(
      JSON.parse(JSON.stringify(toPersistedOperation(journaled)))
    );
    const h = harness({
      runGh: [
        head(),
        present(BLOB),
        { stdout: JSON.stringify({ sha: BLOB, content: CONTENT }) },
        {
          stdout: JSON.stringify([
            {
              sha: COMMIT,
              commit: { message: `m\n\nRadius-Operation: ${MARKER}` }
            }
          ])
        }
      ]
    });
    h.ports.mutationRecovery = {
      isStopped: () => false,
      operation,
      persist: async () => {}
    };

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).resolves.toEqual({
      ok: true,
      changed: true,
      stderr: "",
      viaPr: false,
      commitSha: COMMIT,
      blobSha: BLOB,
      contentSha256: CONTENT_DIGEST,
      previousBlobSha: BLOB_BEFORE,
      previousBlobKnown: true
    });
    expect(
      mutation(operation, "github_workflow.put", "octo/app:<default>:p")
    ).toMatchObject({ status: "confirmed" });
    expect(writes(h)).toEqual([]);
    expect(h.tempWrites).toEqual([]);
    expect(h.calls.slice(2).map((call) => call.args)).toEqual([
      ["api", "/repos/octo/app/contents/p"],
      ["api", "/repos/octo/app/commits?per_page=100&page=1"]
    ]);
  });

  // GitHub's answer when another commit moved the branch while it handled this
  // one. It can come back for a commit that landed.
  const moved = (actual: string, expected: string) =>
    refused("FORBIDDEN", `is at ${actual} but expected ${expected}`);
  const markedHistory = (sha: string) => ({
    stdout: JSON.stringify([
      { sha, commit: { message: `m\n\nRadius-Operation: ${MARKER}` } }
    ])
  });

  it("reconciles a moved answer on the setup branch without resending it", async () => {
    const landed = "4".repeat(40);
    const h = harness({
      runGh: [
        head(),
        ABSENT,
        ABSENT,
        // The reconcile reads the path on the setup branch, then finds the
        // commit by its marker in that branch's history.
        { stdout: JSON.stringify({ sha: BLOB, content: CONTENT }) },
        markedHistory(landed),
        // A later write cannot trust the head it knew before the unknown answer.
        head(landed),
        ABSENT
      ],
      runGhWorkflow: [
        PROTECTED,
        moved("8".repeat(40), BRANCH_HEAD),
        committed()
      ],
      defaultBranch: "main",
      headSha: BRANCH_HEAD,
      createBranch: { ok: true, stderr: "" }
    });
    const { saved } = journal(h);
    const committer = createWorkflowFileCommitter(h.ports, target);

    await expect(
      committer.commitWorkflowFileSmart("p", CONTENT, "m")
    ).resolves.toEqual({
      ok: true,
      changed: true,
      stderr: "",
      viaPr: true,
      ...COMMITTED_PROVENANCE,
      commitSha: landed
    });
    expect(saved.get(`octo/app:${SETUP_BRANCH}:p`)).toEqual([
      "prepared",
      "outcome_unknown",
      "confirmed"
    ]);
    expect(writes(h)).toHaveLength(2);
    expect(h.calls.slice(3).map((call) => call.args[1])).toEqual([
      `/repos/octo/app/contents/p?ref=${BRANCH_HEAD}`,
      "graphql",
      `/repos/octo/app/contents/p?ref=${encodeURIComponent(SETUP_BRANCH)}`,
      `/repos/octo/app/commits?sha=${encodeURIComponent(SETUP_BRANCH)}&per_page=100&page=1`
    ]);

    await committer.commitWorkflowFileSmart("q", CONTENT, "m");
    expect(h.calls.slice(7).map((call) => call.args[1])).toEqual([
      `/repos/octo/app/git/ref/heads/${encodeURIComponent(SETUP_BRANCH)}`,
      `/repos/octo/app/contents/q?ref=${landed}`,
      "graphql"
    ]);
  });

  it("does not resend a moved answer on the default branch once the re-read shows the change landed", async () => {
    const h = harness({
      runGh: [
        head(),
        ABSENT,
        // The re-read after the moved answer: the file already holds the blob
        // this write sent.
        head(MOVED_HEAD),
        present(BLOB),
        { stdout: JSON.stringify({ sha: BLOB, content: CONTENT }) },
        markedHistory(MOVED_HEAD)
      ],
      runGhWorkflow: [moved(MOVED_HEAD, HEAD)]
    });
    const { saved } = journal(h);

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).resolves.toEqual({
      ok: true,
      changed: true,
      stderr: "",
      viaPr: false,
      ...COMMITTED_PROVENANCE,
      commitSha: MOVED_HEAD
    });
    expect(saved.get("octo/app:<default>:p")).toEqual([
      "prepared",
      "outcome_unknown",
      "confirmed"
    ]);
    expect(writes(h)).toHaveLength(1);
    expect(h.calls.slice(3).map((call) => call.args[1])).toEqual([
      "/repos/octo/app/git/ref/heads/main",
      `/repos/octo/app/contents/p?ref=${MOVED_HEAD}`,
      "/repos/octo/app/contents/p",
      "/repos/octo/app/commits?per_page=100&page=1"
    ]);
  });

  it.each([
    ["a missing file", { code: 1, stderr: "gh: Not Found (HTTP 404)" }],
    [
      "a commit GitHub cannot find yet",
      {
        code: 1,
        stdout:
          '{"message":"No commit found for the ref radius/setup","status":"404"}',
        stderr: "gh: No commit found for the ref radius/setup (HTTP 404)"
      }
    ]
  ])(
    "keeps a moved answer unknown when the reconcile reads %s",
    async (_case, reconcileRead) => {
      const h = harness({
        runGh: [head(), ABSENT, ABSENT, reconcileRead],
        runGhWorkflow: [PROTECTED, moved("8".repeat(40), BRANCH_HEAD)],
        defaultBranch: "main",
        headSha: BRANCH_HEAD,
        createBranch: { ok: true, stderr: "" }
      });
      const { saved } = journal(h);

      await expect(
        createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
          "p",
          CONTENT,
          "m"
        )
      ).rejects.toThrow(
        'GitHub has not confirmed whether the commit for "p" landed.'
      );
      expect(saved.get(`octo/app:${SETUP_BRANCH}:p`)?.at(-1)).toBe(
        "outcome_unknown"
      );
      expect(writes(h)).toHaveLength(2);
    }
  );

  describe("a file that existed before setup", () => {
    const EARLIER = Buffer.from("on: workflow_dispatch").toString("base64");
    // What the contents API answers while the file still holds what Radius
    // replaced.
    const unchanged = {
      stdout: JSON.stringify({ sha: BLOB_BEFORE, content: EARLIER })
    };
    const MOVED = ["8", "9", "a"].map((digit) => digit.repeat(40));

    it("keeps a moved answer open, then settles it as not applied on a later pass", async () => {
      const h = harness({
        runGh: [
          head(),
          present(BLOB_BEFORE),
          head(MOVED[0]),
          present(BLOB_BEFORE),
          head(MOVED[1]),
          present(BLOB_BEFORE),
          unchanged
        ],
        runGhWorkflow: [
          moved(MOVED[0], HEAD),
          moved(MOVED[1], MOVED[0]),
          moved(MOVED[2], MOVED[1])
        ]
      });
      const { operation, saved } = journal(h);

      await expect(
        createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
          "p",
          CONTENT,
          "m"
        )
      ).rejects.toThrow(
        'GitHub has not confirmed whether the commit for "p" landed.'
      );
      expect(saved.get("octo/app:<default>:p")).toEqual([
        "prepared",
        "outcome_unknown"
      ]);
      expect(writes(h)).toHaveLength(3);

      // A later pass, from what was saved, did not hear the moved answer, so
      // the earlier content means this write did not land.
      const restored = fromPersistedOperation(
        JSON.parse(JSON.stringify(toPersistedOperation(operation)))
      );
      const later = harness({
        runGh: [head(MOVED[2]), present(BLOB_BEFORE), unchanged]
      });
      later.ports.mutationRecovery = {
        isStopped: () => false,
        operation: restored,
        persist: async () => {}
      };

      await expect(
        createWorkflowFileCommitter(
          later.ports,
          target
        ).commitWorkflowFileSmart("p", CONTENT, "m")
      ).resolves.toEqual(NOT_APPLIED);
      expect(
        mutation(restored, "github_workflow.put", "octo/app:<default>:p")
      ).toMatchObject({ status: "not_applied" });
      expect(writes(later)).toEqual([]);
    });

    it("keeps a timed-out write open while the file still has its earlier content", async () => {
      const h = harness({
        runGh: [head(), present(BLOB_BEFORE), unchanged],
        runGhWorkflow: [{ code: 1, stdout: "", stderr: "", timedOut: true }]
      });
      const { saved } = journal(h);

      // GitHub may still be handling the commit, so the earlier content right
      // after the timeout does not show it won't land.
      await expect(
        createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
          "p",
          CONTENT,
          "m"
        )
      ).rejects.toThrow(
        'GitHub has not confirmed whether the commit for "p" landed.'
      );
      expect(saved.get("octo/app:<default>:p")).toEqual([
        "prepared",
        "outcome_unknown"
      ]);
      expect(writes(h)).toHaveLength(1);
    });

    it("keeps a moved answer on the setup branch open", async () => {
      const h = harness({
        runGh: [head(), present(BLOB_BEFORE), present(BLOB_BEFORE), unchanged],
        runGhWorkflow: [PROTECTED, moved(MOVED[0], BRANCH_HEAD)],
        defaultBranch: "main",
        headSha: BRANCH_HEAD,
        createBranch: { ok: true, stderr: "" }
      });
      const { saved } = journal(h);

      await expect(
        createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
          "p",
          CONTENT,
          "m"
        )
      ).rejects.toThrow(
        'GitHub has not confirmed whether the commit for "p" landed.'
      );
      expect(saved.get(`octo/app:${SETUP_BRANCH}:p`)?.at(-1)).toBe(
        "outcome_unknown"
      );
      expect(writes(h)).toHaveLength(2);
    });

    it.each([
      [
        "Radius could not read what it replaced",
        { previousBlobSha: null, previousBlobKnown: false },
        "prepared"
      ],
      [
        "the file did not exist before",
        { previousBlobSha: null, previousBlobKnown: true },
        "prepared"
      ],
      [
        "the write was already confirmed",
        { previousBlobSha: BLOB_BEFORE, previousBlobKnown: true },
        "confirmed"
      ]
    ] as const)(
      "still needs manual review when %s",
      async (_case, provenance, status) => {
        const operation = recoveringWorkflowPut({
          branch: "<default>",
          path: "p",
          ...provenance,
          contentSha256: CONTENT_DIGEST,
          operationMarker: MARKER
        });
        if (status === "confirmed") {
          const [entry] = operation.providerRecovery.mutations as Array<{
            mutationId: string;
          }>;
          settleProviderMutation(
            operation,
            entry.mutationId,
            "confirmed",
            "The provider acknowledged the mutation."
          );
        }
        const h = harness({
          runGh: [head(), present(BLOB_BEFORE), unchanged]
        });
        h.ports.mutationRecovery = {
          isStopped: () => false,
          operation,
          persist: async () => {}
        };

        await expect(
          createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
            "p",
            CONTENT,
            "m"
          )
        ).rejects.toThrow("does not match the exact content");
        expect(
          mutation(operation, "github_workflow.put", "octo/app:<default>:p")
        ).toMatchObject({ status: "manual_required" });
        expect(writes(h)).toEqual([]);
      }
    );
  });

  it("does not read a missing commit as a missing file after a lost answer", async () => {
    const h = harness({
      runGh: [
        head(),
        ABSENT,
        {
          code: 1,
          stdout:
            '{"message":"No commit found for the ref main","status":"404"}',
          stderr: "gh: No commit found for the ref main (HTTP 404)"
        }
      ],
      runGhWorkflow: [{ code: 1, stdout: "", stderr: "", timedOut: true }]
    });
    const { saved } = journal(h);

    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        "p",
        CONTENT,
        "m"
      )
    ).rejects.toThrow("No commit found for the ref main");
    expect(saved.get("octo/app:<default>:p")?.at(-1)).toBe("outcome_unknown");
  });

  it("builds each setup-branch commit on Radius's previous commit there", async () => {
    const second = "4".repeat(40);
    const h = harness({
      runGh: [head(), ABSENT, ABSENT, ABSENT],
      runGhWorkflow: [PROTECTED, committed(), committed(second)],
      defaultBranch: "main",
      headSha: BRANCH_HEAD,
      createBranch: { ok: true, stderr: "" }
    });
    // A branch read just after a commit can still answer with the older head;
    // building on that would be refused or land on the wrong parent.
    const scripted = h.ports.runGh;
    const staleRefReads: string[][] = [];
    h.ports.runGh = (args) => {
      if (
        args[1] ===
        `/repos/octo/app/git/ref/heads/${encodeURIComponent(SETUP_BRANCH)}`
      ) {
        staleRefReads.push(args);
        return Promise.resolve({
          code: 0,
          stdout: `${BRANCH_HEAD}\n`,
          stderr: ""
        });
      }
      return scripted(args);
    };
    const { saved } = journal(h);
    const committer = createWorkflowFileCommitter(h.ports, target);

    await expect(
      committer.commitWorkflowFileSmart("first", CONTENT, "m")
    ).resolves.toMatchObject({ ok: true, viaPr: true, commitSha: COMMIT });
    await expect(
      committer.commitWorkflowFileSmart("second", CONTENT, "m")
    ).resolves.toMatchObject({ ok: true, viaPr: true, commitSha: second });

    expect(staleRefReads).toEqual([]);
    expect(
      h.tempWrites
        .slice(1)
        .map((body) => graphqlBody(body).variables.input.expectedHeadOid)
    ).toEqual([BRANCH_HEAD, COMMIT]);
    expect(h.calls.slice(3).map((call) => call.args[1])).toEqual([
      `/repos/octo/app/contents/first?ref=${BRANCH_HEAD}`,
      "graphql",
      `/repos/octo/app/contents/second?ref=${COMMIT}`,
      "graphql"
    ]);
    for (const path of ["first", "second"])
      expect(saved.get(`octo/app:${SETUP_BRANCH}:${path}`)).toEqual([
        "prepared",
        "confirmed"
      ]);
  });
});
