import {
  isProtectedBranchFailure,
  readWorkflowCommitProvenance,
  setupWorkflowBranchName
} from "./setup-workflow-committer.js";
import { describe, expect, it } from "vitest";
import { createWorkflowFileCommitter } from "./setup-workflow-committer.js";
import {
  SETUP_BASE_SHA,
  setupEnvironmentHarness
} from "../test/support/setup-environment.js";
import type { SetupWorkflowCommandResult } from "./setup-workflow-contracts.js";
import {
  assertSetupExecutionActive,
  ProviderMutationRecoveryError
} from "./setup-recovery-error.js";
import type { RecoverableMutationResult } from "./setup-azure-recovery.js";

const target = {
  targetRepo: "octo/app",
  envName: "dev",
  defaultBranch: "main"
};
const path = ".github/workflows/verify.yml";
const HEAD = "1".repeat(40);
const OLD_BLOB = "2".repeat(40);
const COMMIT = "3".repeat(40);
const head = { stdout: HEAD };
const absent = { code: 1, stderr: "gh: Not Found (HTTP 404)" };
const committed = (oid = COMMIT) => ({
  code: 0,
  stdout: JSON.stringify({
    data: { createCommitOnBranch: { commit: { oid } } }
  }),
  stderr: ""
});
const refused = (type: string, message: string) => ({
  code: 1,
  stdout: JSON.stringify({
    data: { createCommitOnBranch: null },
    errors: [{ type, path: ["createCommitOnBranch"], message }]
  }),
  stderr: `gh: ${message}`
});
const PROTECTED = refused(
  "BRANCH_PROTECTION_RULE_VIOLATION",
  "protected branch 'main' check failed: Changes must be made through a pull request."
);

function harness(results: Partial<SetupWorkflowCommandResult>[] = []) {
  const h = setupEnvironmentHarness();
  const calls: string[][] = [];
  const queue = [...results];
  const run = async (args: string[]) => {
    calls.push(args);
    const result = queue.shift();
    if (!result) throw new Error(`Unexpected read: ${args.join(" ")}`);
    return { code: 0, stdout: "", stderr: "", ...result };
  };
  const ports = h.ports.workflowFiles({
    ...target,
    runGh: run,
    runGhWorkflow: async () => committed()
  });
  ports.mutationRecovery = h.ports.recovery;
  return { ...h, ports, calls };
}

function recoveringBranchHarness() {
  const h = harness([{ stdout: '{"object":{"sha":"base"}}' }]);
  h.mutations.push({
    mutationId: "branch",
    kind: "github_branch.create",
    target: "octo/app\0saved\0base",
    status: "confirmed",
    evidence: null
  });
  const recovery = h.ports.mutationRecovery;
  if (!recovery) throw new Error("Missing recovery fixture");
  recovery.rollbackPending = () => true;
  return { ...h, recovery };
}

describe("workflow publication recovery decisions", () => {
  it.each([
    "before",
    "preflight",
    "default",
    "base",
    "empty-default",
    "empty-base"
  ] as const)(
    "fences workflow reads and temporary files across shutdown at %s",
    async (boundary) => {
      const h = harness([head, absent]);
      let stopped = boundary === "before";
      const recovery = h.ports.mutationRecovery;
      if (!recovery) throw new Error("Missing recovery fixture");
      recovery.assertActive = () => assertSetupExecutionActive(() => stopped);
      const read = h.ports.runGh;
      h.ports.runGh = async (args) => {
        const result = await read(args);
        if (boundary === "preflight") stopped = true;
        return result;
      };
      h.ports.runGhWorkflow = async () => PROTECTED;
      h.ports.getDefaultBranch = async () => {
        if (boundary === "default" || boundary === "empty-default")
          stopped = true;
        return boundary === "empty-default" ? null : "main";
      };
      h.ports.getBranchHeadSha = async () => {
        stopped = true;
        return boundary === "empty-base" ? null : "base";
      };
      // The simple fixture does not model engine admission; retain its normal
      // mutation behavior but enforce the same required pre-request contract.
      const execute = recovery.execute;
      recovery.execute = async (input) => {
        recovery.assertActive();
        return execute(input);
      };
      await expect(
        createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
          path,
          "content",
          "message"
        )
      ).rejects.toMatchObject({ code: "setup-execution-interrupted" });
      expect(h.calls).toHaveLength(
        boundary === "before" ? 0
        : boundary === "preflight" ? 1
        : 2
      );
      if (boundary === "before" || boundary === "preflight")
        expect(
          h.transcript.some(
            (entry) => Array.isArray(entry) && entry[0] === "file"
          )
        ).toBe(false);
    }
  );

  it.each([
    ["not found", { code: 1, stderr: "HTTP 404" }, "absent"],
    ["denied", { code: 1, stderr: "HTTP 403" }, "HTTP 403"],
    ["missing diagnostic", { code: 1 }, "could not"],
    ["unreadable JSON", { stdout: "invalid" }, "unreadable"],
    ["missing object", { stdout: "{}" }, "did not report"],
    ["missing sha", { stdout: '{"object":{}}' }, "did not report"],
    [
      "replacement",
      { stdout: '{"object":{"sha":"replacement"}}' },
      "different commit"
    ]
  ] as const)(
    "reconciles a recorded branch with %s without repeating creation",
    async (_, read, expected) => {
      const h = harness([read]);
      h.mutations.push({
        mutationId: "branch",
        kind: "github_branch.create",
        target: "octo/app\0saved-branch\0base-sha",
        status: "prepared",
        evidence: null
      });
      const committer = createWorkflowFileCommitter(h.ports, target);
      if (expected === "absent") {
        await expect(
          committer.commitWorkflowFileSmart(path, "content", "message")
        ).rejects.toThrow('could not create branch "saved-branch"');
      } else {
        await expect(
          committer.commitWorkflowFileSmart(path, "content", "message")
        ).rejects.toThrow(expected);
      }
      expect(
        h.transcript.some((item) => Array.isArray(item) && item[0] === "branch")
      ).toBe(false);
      expect(h.calls).toHaveLength(1);
    }
  );

  it("does not accept a bare branch 404 without the enumeration proof", async () => {
    const h = harness([{ code: 1, stdout: "Not Found" }]);
    h.mutations.push({
      mutationId: "branch",
      kind: "github_branch.create",
      target: "octo/app\0saved\0base",
      status: "prepared",
      evidence: null
    });
    h.ports.proveBranchAbsent = async () => ({
      state: "unknown",
      detail: "listing forbidden"
    });
    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        path,
        "content",
        "message"
      )
    ).rejects.toThrow("could not be proven absent");
  });

  it.each(["pre-write", "after-prepare"] as const)(
    "observes stop %s on a direct contents write",
    async (when) => {
      const h = harness([head, absent]);
      const recovery = h.ports.mutationRecovery;
      if (!recovery) throw new Error("Missing recovery fixture");
      let stopObserved = when === "pre-write";
      h.ports.mutationRecovery = {
        ...recovery,
        beforeMutation: async () => !stopObserved
      };
      if (when === "after-prepare") {
        recovery.persist = async () => {
          stopObserved = true;
          h.stop();
        };
      }
      const result = await createWorkflowFileCommitter(
        h.ports,
        target
      ).commitWorkflowFileSmart(path, "content", "message");
      expect(result).toMatchObject({
        ok: false,
        changed: false,
        cancelled: true,
        viaPr: false
      });
      expect(
        h.transcript.some(
          (entry) => Array.isArray(entry) && entry[0] === "write"
        )
      ).toBe(false);
    }
  );

  it.each([
    ["absent", { code: 1, stderr: "HTTP 404" }, "not-applied"],
    ["empty diagnostic", { code: 1 }, "unreadable"],
    ["invalid JSON", { stdout: "{" }, "manual"],
    ["missing content", { stdout: '{"sha":"blob"}' }, "manual"],
    [
      "mismatched content",
      { stdout: '{"sha":"blob","content":"other"}' },
      "manual"
    ]
  ] as const)(
    "rereads an interrupted workflow that is %s",
    async (_, current, expected) => {
      const h = harness([head, { stdout: OLD_BLOB }, current]);
      h.mutations.push({
        mutationId: "workflow",
        kind: "github_workflow.put",
        target: `octo/app:<default>:${path}`,
        status: "prepared",
        evidence: null,
        intent: {
          branch: "<default>",
          path,
          contentSha256: "digest:content",
          operationMarker: "marker",
          previousBlobKnown: true,
          previousBlobSha: null
        }
      });
      const pending = createWorkflowFileCommitter(
        h.ports,
        target
      ).commitWorkflowFileSmart(path, "content", "message");
      if (expected === "not-applied") {
        await expect(pending).resolves.toMatchObject({
          ok: false,
          stderr: "GitHub confirmed the workflow write was not applied."
        });
      } else if (expected === "unreadable") {
        await expect(pending).rejects.toThrow(
          "GitHub workflow state could not be read."
        );
      } else {
        await expect(pending).rejects.toBeInstanceOf(
          ProviderMutationRecoveryError
        );
      }
      expect(
        h.transcript.some(
          (entry) => Array.isArray(entry) && entry[0] === "file"
        )
      ).toBe(false);
    }
  );

  it("does not accept identical content when the durable pre-write provenance disappeared", async () => {
    const h = harness([
      head,
      { stdout: OLD_BLOB },
      { stdout: '{"sha":"blob","content":"content"}' }
    ]);
    h.mutations.push({
      mutationId: "workflow",
      kind: "github_workflow.put",
      target: `octo/app:<default>:${path}`,
      status: "prepared",
      evidence: null
    });
    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        path,
        "content",
        "message"
      )
    ).rejects.toThrow("complete pre-write deletion provenance");
  });

  it.each(["before-branch", "after-branch-prepare"] as const)(
    "stops %s without the first fallback workflow write",
    async (when) => {
      const h = harness([head, absent]);
      const recovery = h.ports.mutationRecovery;
      if (!recovery) throw new Error("Missing recovery fixture");
      let observed = when === "before-branch";
      h.ports.mutationRecovery = {
        ...recovery,
        beforeMutation: async (kind) =>
          kind !== "github_branch.create" || !observed
      };
      h.ports.runGhWorkflow = async () => PROTECTED;
      if (when === "after-branch-prepare") {
        recovery.persist = async () => {
          if (h.mutations.at(-1)?.kind === "github_branch.create") {
            observed = true;
            h.stop();
          }
        };
      }
      expect(
        await createWorkflowFileCommitter(
          h.ports,
          target
        ).commitWorkflowFileSmart(path, "content", "message")
      ).toMatchObject({
        ok: false,
        changed: false,
        cancelled: true,
        viaPr: false
      });
      expect(
        h.transcript.some(
          (entry) => Array.isArray(entry) && entry[0] === "branch"
        )
      ).toBe(false);
    }
  );

  it("stops before a new write on a previously recorded fallback branch", async () => {
    const h = harness([head, { stdout: OLD_BLOB }]);
    h.mutations.push(
      {
        mutationId: "branch",
        kind: "github_branch.create",
        target: "octo/app\0saved\0base",
        status: "confirmed",
        evidence: null
      },
      {
        mutationId: "other",
        kind: "github_workflow.put",
        target: "other",
        status: "prepared",
        evidence: null,
        intent: { branch: "saved" }
      }
    );
    const recovery = h.ports.mutationRecovery;
    if (!recovery) throw new Error("Missing recovery fixture");
    h.ports.mutationRecovery = {
      ...recovery,
      beforeMutation: async () => false
    };
    expect(
      await createWorkflowFileCommitter(
        h.ports,
        target
      ).commitWorkflowFileSmart(path, "content", "message")
    ).toMatchObject({ ok: false, cancelled: true, viaPr: true });
  });

  it.each(["direct", "branch"] as const)(
    "preserves a recovery error from the %s intent checkpoint",
    async (phase) => {
      const h = harness([head, { stdout: OLD_BLOB }]);
      const recovery = h.ports.mutationRecovery;
      if (!recovery) throw new Error("Missing recovery fixture");
      const error = new ProviderMutationRecoveryError("save failed");
      recovery.persist = async () => {
        if (
          phase === "direct" ||
          h.mutations.at(-1)?.kind === "github_branch.create"
        )
          throw error;
      };
      h.ports.runGhWorkflow = async () => PROTECTED;
      await expect(
        createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
          path,
          "content",
          "message"
        )
      ).rejects.toBe(error);
    }
  );

  it.each(["direct", "branch"] as const)(
    "does not invent a successful stop when the %s caller has no stop handler",
    async (phase) => {
      const h = harness([head, { stdout: OLD_BLOB }]);
      const recovery = h.ports.mutationRecovery;
      if (!recovery) throw new Error("Missing recovery fixture");
      recovery.persist = async () => {
        if (
          phase === "direct" ||
          h.mutations.at(-1)?.kind === "github_branch.create"
        )
          h.stop();
      };
      h.ports.runGhWorkflow = async () => PROTECTED;
      await expect(
        createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
          path,
          "content",
          "message"
        )
      ).rejects.toMatchObject({ code: "provider-mutation-outcome-unknown" });
    }
  );

  it.each([
    {
      name: "no detail",
      removal: { state: "not_applied" },
      expectedDetail: ""
    },
    {
      name: "diagnostic before stderr and stdout",
      removal: {
        state: "not_applied",
        diagnostic: "Branch deletion was refused.",
        result: {
          code: 1,
          stdout: "Deletion rejected.",
          stderr: "Deletion denied."
        }
      },
      expectedDetail: "Branch deletion was refused. "
    },
    {
      name: "stderr before stdout",
      removal: {
        state: "not_applied",
        result: {
          code: 1,
          stdout: "Deletion rejected.",
          stderr: "Deletion denied."
        }
      },
      expectedDetail: "Deletion denied. "
    },
    {
      name: "stdout fallback",
      removal: {
        state: "not_applied",
        result: { code: 1, stdout: "Deletion rejected.", stderr: "" }
      },
      expectedDetail: "Deletion rejected. "
    },
    {
      name: "cancellation",
      removal: { state: "cancelled" },
      expectedDetail: "The removal was cancelled. "
    }
  ] satisfies {
    name: string;
    removal: RecoverableMutationResult<never>;
    expectedDetail: string;
  }[])(
    "persists manual guidance with $name and blocks downstream rollback",
    async ({ removal, expectedDetail }) => {
      const h = recoveringBranchHarness();
      const recovery = h.recovery;
      const execute = recovery.execute;
      recovery.execute = (input) =>
        input.kind === "github_branch.delete" ?
          Promise.resolve(removal)
        : execute(input);

      const expectedGuidance =
        'Radius could not confirm removal of recovered setup branch "saved" in octo/app. ' +
        expectedDetail +
        "It will not repeat the delete or remove the remaining setup resources. Review that exact branch before starting setup again.";
      await expect(
        createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
          path,
          "content",
          "message"
        )
      ).rejects.toMatchObject({
        code: "provider-mutation-manual-required",
        message: expectedGuidance
      });
      expect(h.transcript).not.toContain("rollback");
      expect(h.transcript.slice(-2)).toEqual([
        [
          "manual",
          "github_branch.create",
          "octo/app\0saved\0base",
          expectedGuidance
        ],
        "persist"
      ]);
    }
  );

  it("requests rollback only after confirmed branch removal is persisted", async () => {
    const h = recoveringBranchHarness();
    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        path,
        "content",
        "message"
      )
    ).rejects.toMatchObject({ code: "provider-mutation-recovered-rollback" });
    expect(h.mutations.at(-1)).toMatchObject({
      kind: "github_branch.delete",
      status: "confirmed"
    });
    expect(h.transcript.slice(-2)).toEqual(["rollback", "persist"]);
  });

  it.each(["execution", "manual persistence"] as const)(
    "preserves a %s failure without announcing branch removal",
    async (failureAt) => {
      const h = recoveringBranchHarness();
      const failure = new Error("Recovery storage unavailable.");
      const execute = h.recovery.execute;
      h.recovery.execute = (input) => {
        if (input.kind !== "github_branch.delete") return execute(input);
        if (failureAt === "execution") throw failure;
        return Promise.resolve({ state: "cancelled" });
      };
      h.recovery.persist = async () => {
        throw failure;
      };
      await expect(
        createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
          path,
          "content",
          "message"
        )
      ).rejects.toBe(failure);
      expect(h.transcript).not.toContain("rollback");
    }
  );

  it("preserves stdout evidence when the recovered-branch delete is definitively refused", async () => {
    const h = harness([{ stdout: '{"object":{"sha":"base"}}' }]);
    h.mutations.push({
      mutationId: "branch",
      kind: "github_branch.create",
      target: "octo/app\0saved\0base",
      status: "confirmed",
      evidence: null
    });
    const recovery = h.ports.mutationRecovery;
    if (!recovery) throw new Error("Missing recovery fixture");
    recovery.rollbackPending = () => true;
    h.ports.runGhWorkflow = async () => ({
      code: 1,
      stdout: "HTTP 403: forbidden",
      stderr: ""
    });
    await expect(
      createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
        path,
        "content",
        "message"
      )
    ).rejects.toThrow("HTTP 403: forbidden");
  });

  it.each([
    { code: 1, stdout: "", stderr: "HTTP 404" },
    { code: 0, stdout: '{"object":{"sha":"replacement"}}', stderr: "" }
  ])(
    "does not guess after branch state changes between enumeration and ref read: %j",
    async (current) => {
      const h = harness([{ stdout: '{"object":{"sha":"base"}}' }, current]);
      h.mutations.push(
        {
          mutationId: "branch",
          kind: "github_branch.create",
          target: "octo/app\0saved\0base",
          status: "confirmed",
          evidence: null
        },
        {
          mutationId: "delete",
          kind: "github_branch.delete",
          target: "octo/app\0saved\0base",
          status: "prepared",
          evidence: null
        }
      );
      const recovery = h.ports.mutationRecovery;
      if (!recovery) throw new Error("Missing recovery fixture");
      recovery.rollbackPending = () => true;
      h.ports.proveBranchAbsent = async () => ({
        state: "present",
        detail: "present at enumeration"
      });
      await expect(
        createWorkflowFileCommitter(h.ports, target).commitWorkflowFileSmart(
          path,
          "content",
          "message"
        )
      ).rejects.toMatchObject({ code: "provider-mutation-manual-required" });
    }
  );
});

describe("signed workflow commits", () => {
  const fileBodies = (transcript: unknown[]) =>
    transcript
      .filter(
        (entry): entry is ["file", unknown] =>
          Array.isArray(entry) && entry[0] === "file"
      )
      .map(
        ([, body]) => body as { variables: { input: Record<string, unknown> } }
      );

  it("commits a direct write to the resolved default branch through GraphQL", async () => {
    const h = harness([head, absent]);
    const writes: string[][] = [];
    h.ports.runGhWorkflow = async (args) => {
      writes.push(args);
      return committed();
    };

    const result = await createWorkflowFileCommitter(
      h.ports,
      target
    ).commitWorkflowFileSmart(path, "Y29udGVudA==", "Add verify.yml");

    expect(result).toMatchObject({
      ok: true,
      changed: true,
      viaPr: false,
      commitSha: COMMIT,
      blobSha: "blob:Y29udGVudA==",
      previousBlobSha: null,
      previousBlobKnown: true
    });
    expect(h.calls[0]).toEqual([
      "api",
      "/repos/octo/app/git/ref/heads/main",
      "--jq",
      ".object.sha"
    ]);
    expect(writes).toEqual([["api", "graphql", "--input", "body.json"]]);
    const [body] = fileBodies(h.transcript);
    expect(body.variables.input).toMatchObject({
      branch: { repositoryNameWithOwner: "octo/app", branchName: "main" },
      expectedHeadOid: HEAD,
      message: {
        headline: "Add verify.yml",
        body: expect.stringMatching(
          /^Radius-Operation: radius-operation:op_setup:workflow:/
        )
      },
      fileChanges: { additions: [{ path, contents: "Y29udGVudA==" }] }
    });
    expect(h.mutations).toEqual([
      expect.objectContaining({
        kind: "github_workflow.put",
        target: `octo/app:<default>:${path}`,
        intent: expect.objectContaining({ branch: "<default>" })
      })
    ]);
    expect(h.transcript).toContainEqual(["remove", "body.json"]);
  });

  it("resends a write on a moved default branch inside one journal entry", async () => {
    const moved = "4".repeat(40);
    const h = harness([
      head,
      { stdout: OLD_BLOB },
      { stdout: moved },
      { stdout: OLD_BLOB }
    ]);
    const answers = [
      refused("STALE_DATA", "Expected branch to point to x but it did not."),
      committed()
    ];
    h.ports.runGhWorkflow = async () =>
      answers.shift() ?? committed("f".repeat(40));

    const result = await createWorkflowFileCommitter(
      h.ports,
      target
    ).commitWorkflowFileSmart(path, "content", "Update verify.yml");

    expect(result).toMatchObject({ ok: true, previousBlobSha: OLD_BLOB });
    expect(
      fileBodies(h.transcript).map(
        (body) => body.variables.input.expectedHeadOid
      )
    ).toEqual([HEAD, moved]);
    expect(h.mutations).toHaveLength(1);
  });

  it("never stacks a write on someone else's commit on the setup branch", async () => {
    const h = harness([head, absent, absent]);
    const answers = [
      PROTECTED,
      refused("STALE_DATA", "Expected branch to point to x but it did not.")
    ];
    h.ports.runGhWorkflow = async () => answers.shift() ?? committed();

    const result = await createWorkflowFileCommitter(
      h.ports,
      target
    ).commitWorkflowFileSmart(path, "content", "Add verify.yml");

    expect(result).toMatchObject({
      ok: false,
      viaPr: true,
      stderr: "Expected branch to point to x but it did not."
    });
    expect(fileBodies(h.transcript)).toHaveLength(2);
    expect(h.calls).toHaveLength(3);
  });

  it("falls back to a setup branch when GitHub refuses a protected default branch", async () => {
    const h = harness([head, absent, absent]);
    const answers = [PROTECTED, committed()];
    h.ports.runGhWorkflow = async () => answers.shift() ?? committed();

    const result = await createWorkflowFileCommitter(
      h.ports,
      target
    ).commitWorkflowFileSmart(path, "content", "Add verify.yml");

    expect(result).toMatchObject({ ok: true, viaPr: true, commitSha: COMMIT });
    const branch = setupWorkflowBranchName("dev", "op_setup", 100);
    // The new branch's first commit builds on the base it was just created at,
    // not on a branch read that could lag behind its creation.
    expect(h.calls[2][1]).toBe(
      `/repos/octo/app/contents/${path}?ref=${SETUP_BASE_SHA}`
    );
    expect(fileBodies(h.transcript)[1].variables.input).toMatchObject({
      branch: { branchName: branch },
      expectedHeadOid: SETUP_BASE_SHA
    });
  });

  // GitHub's answers, recorded live, for rulesets that block a direct commit.
  it.each([
    "Repository rule violations found\n\nWaiting for Code Scanning results. Code Scanning may not be configured for the target branch.\n\n",
    "Repository rule violations found\n\nMissing successful active prod deployment.\n\n",
    "Repository rule violations found\n\nCannot update this protected ref.\n\n"
  ])(
    "opens a setup branch when a ruleset refuses the commit: %j",
    async (message) => {
      const h = harness([head, absent, absent]);
      const answers = [refused("FORBIDDEN", message), committed()];
      h.ports.runGhWorkflow = async () => answers.shift() ?? committed();

      const result = await createWorkflowFileCommitter(
        h.ports,
        target
      ).commitWorkflowFileSmart(path, "content", "Add verify.yml");

      expect(result).toMatchObject({
        ok: true,
        viaPr: true,
        commitSha: COMMIT
      });
    }
  );

  it("builds each commit on Radius's previous one, not on a branch read", async () => {
    const h = harness([head, absent, absent]);
    const committer = createWorkflowFileCommitter(h.ports, target);

    await committer.commitWorkflowFileSmart(path, "Zmlyc3Q=", "Add first");
    const second = await committer.commitWorkflowFileSmart(
      ".github/workflows/deploy.yml",
      "c2Vjb25k",
      "Add second"
    );

    expect(second).toMatchObject({ ok: true });
    expect(h.calls[2]).toEqual([
      "api",
      `/repos/octo/app/contents/.github/workflows/deploy.yml?ref=${COMMIT}`,
      "--jq",
      ".sha"
    ]);
    expect(fileBodies(h.transcript)[1].variables.input).toMatchObject({
      expectedHeadOid: COMMIT
    });
    expect(committer.knownBranchHead("main")).toBe(COMMIT);
  });

  it("reads the branch again after a commit whose outcome is unknown", async () => {
    const h = harness([absent, head, absent]);
    const answers = [
      { code: 1, stdout: "", stderr: "", timedOut: true },
      committed()
    ];
    h.ports.runGhWorkflow = async () => answers.shift() ?? committed();
    const committer = createWorkflowFileCommitter(h.ports, target);
    const earlier = "6".repeat(40);
    committer.recordBranchHead("main", earlier);

    await committer.commitWorkflowFileSmart(path, "Zmlyc3Q=", "Add first");
    expect(committer.knownBranchHead("main")).toBeUndefined();
    await committer.commitWorkflowFileSmart(
      ".github/workflows/deploy.yml",
      "c2Vjb25k",
      "Add second"
    );

    expect(h.calls.map((args) => args[1])).toEqual([
      `/repos/octo/app/contents/${path}?ref=${earlier}`,
      "/repos/octo/app/git/ref/heads/main",
      `/repos/octo/app/contents/.github/workflows/deploy.yml?ref=${HEAD}`
    ]);
  });

  it("reads the head of a setup branch an earlier run created", async () => {
    const earlier = "5".repeat(40);
    const h = harness([
      { stdout: JSON.stringify({ object: { sha: SETUP_BASE_SHA } }) },
      { stdout: earlier },
      absent
    ]);
    h.mutations.push({
      mutationId: "branch",
      kind: "github_branch.create",
      target: `octo/app\0saved\0${SETUP_BASE_SHA}`,
      status: "confirmed",
      evidence: null
    });

    const result = await createWorkflowFileCommitter(
      h.ports,
      target
    ).commitWorkflowFileSmart(path, "content", "Add verify.yml");

    expect(result).toMatchObject({ ok: true, viaPr: true });
    expect(h.calls[1]).toEqual([
      "api",
      "/repos/octo/app/git/ref/heads/saved",
      "--jq",
      ".object.sha"
    ]);
    expect(fileBodies(h.transcript)[0].variables.input).toMatchObject({
      expectedHeadOid: earlier
    });
  });

  it.each([
    ["a server error", "gh: Server Error (HTTP 502)"],
    ["a missing diagnostic", ""]
  ])(
    "never writes a workflow it could not read (%s)",
    async (_case, stderr) => {
      const h = harness([head, { code: 1, stderr }]);

      const result = await createWorkflowFileCommitter(
        h.ports,
        target
      ).commitWorkflowFileSmart(path, "content", "Add verify.yml");

      expect(result).toMatchObject({ ok: false, viaPr: false });
      expect(result.stderr).toContain(
        `Radius could not read "${path}" on "main"`
      );
      expect(h.mutations).toHaveLength(0);
      expect(fileBodies(h.transcript)).toHaveLength(0);
    }
  );

  it("does not open a setup branch because a read was refused", async () => {
    const h = harness([head, { code: 1, stderr: "gh: Forbidden (HTTP 403)" }]);
    h.ports.createBranchRef = async () => {
      throw new Error("a refused read must not create a setup branch");
    };

    const result = await createWorkflowFileCommitter(
      h.ports,
      target
    ).commitWorkflowFileSmart(path, "content", "Add verify.yml");

    expect(result).toMatchObject({ ok: false, viaPr: false });
    expect(result.stderr).toContain("HTTP 403");
    expect(result.stderr).not.toContain("PR fallback");
    expect(h.mutations).toHaveLength(0);
    expect(fileBodies(h.transcript)).toHaveLength(0);
  });

  it("does not resend on a moved default branch after shutdown", async () => {
    const h = harness([
      head,
      { stdout: OLD_BLOB },
      { stdout: "4".repeat(40) },
      { stdout: OLD_BLOB }
    ]);
    const recovery = h.ports.mutationRecovery;
    if (!recovery) throw new Error("Missing recovery fixture");
    let stopped = false;
    recovery.assertActive = () => assertSetupExecutionActive(() => stopped);
    h.ports.runGhWorkflow = async () => {
      stopped = true;
      return refused(
        "STALE_DATA",
        "Expected branch to point to x but it did not."
      );
    };

    const result = await createWorkflowFileCommitter(
      h.ports,
      target
    ).commitWorkflowFileSmart(path, "content", "Update verify.yml");

    expect(result).toMatchObject({ ok: false, viaPr: false });
    expect(fileBodies(h.transcript)).toHaveLength(1);
    expect(h.calls).toHaveLength(4);
    expect(h.mutations[0]?.status).toBe("not_applied");
  });

  it.each([
    ["could not be re-read", { code: 1, stderr: "gh: Forbidden (HTTP 403)" }],
    ["changed after the read", { stdout: "5".repeat(40) }]
  ])(
    "does not open a setup branch when a moved file %s",
    async (_case, reread) => {
      const h = harness([
        head,
        { stdout: OLD_BLOB },
        { stdout: "4".repeat(40) },
        reread
      ]);
      h.ports.runGhWorkflow = async () =>
        refused("STALE_DATA", "Expected branch to point to x but it did not.");

      const result = await createWorkflowFileCommitter(
        h.ports,
        target
      ).commitWorkflowFileSmart(path, "content", "Update verify.yml");

      expect(result).toMatchObject({ ok: false, viaPr: false });
      expect(result.stderr).not.toContain("PR fallback");
      expect(
        h.mutations.filter(({ kind }) => kind === "github_branch.create")
      ).toHaveLength(0);
      expect(fileBodies(h.transcript)).toHaveLength(1);
    }
  );

  it("still reconciles a recorded write when the workflow cannot be read", async () => {
    const h = harness([
      head,
      { code: 1, stderr: "gh: Server Error (HTTP 502)" },
      absent
    ]);
    h.mutations.push({
      mutationId: "workflow",
      kind: "github_workflow.put",
      target: `octo/app:<default>:${path}`,
      status: "prepared",
      evidence: null
    });

    expect(
      await createWorkflowFileCommitter(
        h.ports,
        target
      ).commitWorkflowFileSmart(path, "content", "Add verify.yml")
    ).toMatchObject({
      ok: false,
      stderr: "GitHub confirmed the workflow write was not applied."
    });
    expect(h.transcript).toContainEqual([
      "reconcile",
      "github_workflow.put",
      `octo/app:<default>:${path}`
    ]);
  });

  it("never sends a write without a snapshot even if a journal asks", async () => {
    const h = harness([
      head,
      { code: 1, stderr: "gh: Server Error (HTTP 502)" }
    ]);
    h.mutations.push({
      mutationId: "workflow",
      kind: "github_workflow.put",
      target: `octo/app:<default>:${path}`,
      status: "outcome_unknown",
      evidence: null
    });
    const recovery = h.ports.mutationRecovery;
    if (!recovery) throw new Error("Missing recovery fixture");
    let verdict: [boolean | undefined, boolean | undefined] = [
      undefined,
      undefined
    ];
    recovery.execute = async (input) => {
      const result = await input.mutate();
      verdict = [
        input.conclusiveRejection?.(result),
        input.ambiguousRejection?.(result)
      ];
      return { state: "not_applied", result };
    };

    const result = await createWorkflowFileCommitter(
      h.ports,
      target
    ).commitWorkflowFileSmart(path, "content", "Add verify.yml");

    expect(result.ok).toBe(false);
    expect(result.stderr).toContain("HTTP 502");
    expect(verdict).toEqual([true, false]);
    expect(fileBodies(h.transcript)).toHaveLength(0);
  });

  it.each([
    [
      "a GraphQL refusal",
      refused("NOT_FOUND", "Branch not found"),
      [true, false],
      undefined
    ],
    [
      "a timeout",
      { code: 1, stdout: "", stderr: "", timedOut: true },
      [false, true],
      true
    ],
    [
      "an unreadable answer",
      { code: 1, stdout: "", stderr: "gh: oops" },
      [false, true],
      undefined
    ]
  ] as const)(
    "tells the journal whether %s was refused or may have landed",
    async (_case, answer, expected, timedOut) => {
      const h = harness([head, absent]);
      h.ports.runGhWorkflow = async () => answer;
      const recovery = h.ports.mutationRecovery;
      if (!recovery) throw new Error("Missing recovery fixture");
      let verdict: boolean[] = [];
      let mutated: SetupWorkflowCommandResult | undefined;
      recovery.execute = async (input) => {
        const result = await input.mutate();
        mutated = result;
        verdict = [
          input.conclusiveRejection?.(result) === true,
          input.ambiguousRejection?.(result) === true
        ];
        return { state: "not_applied", result };
      };

      await createWorkflowFileCommitter(
        h.ports,
        target
      ).commitWorkflowFileSmart(path, "content", "Add verify.yml");

      expect(verdict).toEqual(expected);
      expect(mutated?.timedOut).toBe(timedOut);
    }
  );
});

describe("setup workflow branch identity", () => {
  it("uses the persisted operation suffix and a clock fallback", () => {
    expect(setupWorkflowBranchName("dev", "op_abcdef123456789", 99)).toBe(
      "radius/setup-dev-workflows-abcdef123456"
    );
    expect(setupWorkflowBranchName("dev", "", 99)).toBe(
      "radius/setup-dev-workflows-99"
    );
  });
});

describe("isProtectedBranchFailure", () => {
  it.each([
    "HTTP 409: branch protection rules",
    "changes must be made through a pull request",
    "required status check is expected",
    "at least 1 approving review is required",
    "you do not have permission to push",
    "Resource not accessible by integration",
    "push declined due to repository rule violations",
    "HTTP 403: review is required",
    "kachawla does not have the correct permissions to execute `CreateCommitOnBranch`",
    "protected branch 'main' check failed: Changes must be made through a pull request.",
    "Repository rule violations found Changes must be made through a pull request.",
    "Repository rule violations found\n\nCannot update this protected ref.\n\n"
  ])("treats %s as a protected-branch refusal", (stderr) => {
    expect(isProtectedBranchFailure(stderr)).toBe(true);
  });

  it("does not treat a missing workflow scope as a protected branch", () => {
    // A pull request cannot fix a missing token scope, so this must not divert
    // the commit into the PR fallback even though the message is an HTTP 403.
    expect(
      isProtectedBranchFailure(
        "HTTP 403: refusing to allow an OAuth App to create or update workflow `.github/workflows/x.yml` without `workflow` scope"
      )
    ).toBe(false);
  });

  it.each([["HTTP 500: internal error"], [""], [undefined]])(
    "does not divert %s into the pull-request fallback",
    (stderr) => {
      expect(isProtectedBranchFailure(stderr as string)).toBe(false);
    }
  );
});

describe("reading a contents-API write back", () => {
  it("reads the commit and blob identities GitHub reported", () => {
    expect(
      readWorkflowCommitProvenance(
        '{"content":{"sha":"blob-1"},"commit":{"sha":"commit-1"}}'
      )
    ).toEqual({
      commitSha: "commit-1",
      blobSha: "blob-1"
    });
  });

  it.each([
    ["empty output", ""],
    ["unparseable output", "not json"],
    ["a JSON scalar", "42"],
    ["an object with no identities", '{"content":{},"commit":{}}'],
    ["an object with neither key", "{}"],
    ["blank identities", '{"content":{"sha":"  "},"commit":{"sha":""}}'],
    ["non-string identities", '{"content":{"sha":7},"commit":{"sha":null}}']
  ])("reports no provenance for %s rather than guessing", (_label, stdout) => {
    expect(readWorkflowCommitProvenance(stdout)).toEqual({
      commitSha: null,
      blobSha: null
    });
  });

  it("reports no provenance when the response is undefined", () => {
    expect(readWorkflowCommitProvenance(undefined)).toEqual({
      commitSha: null,
      blobSha: null
    });
  });
});
