import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  createApplicationDeleteRecovery,
  deleteWorkflowDigest,
  observeRecordedDelete,
  type PrepareDeleteJournal
} from "./application-delete-recovery.js";
import { createDeploymentMutationClaims } from "./deployment-mutation-claims.js";
import { dispatchApprovedApplicationDelete } from "./application-delete-dispatch.js";

const target = {
  host: "github.com",
  repo: "octo/todo",
  repositoryId: 7,
  environment: "preview"
};
const path = "/repos/octo/todo/actions/runs/42";
const account = { id: 17, login: "operator" };
const sha = "a".repeat(40);
const alternate = "b".repeat(40);
const run = {
  id: 42,
  run_attempt: 1,
  repository: { id: 7 },
  workflow_id: 11,
  event: "workflow_dispatch",
  path: ".github/workflows/delete-application.yml",
  display_title: "Radius - Delete preview [radius:v1 app=checkout] dep-one",
  head_sha: sha,
  actor: { id: account.id },
  status: "in_progress",
  conclusion: null
};
const evidence = {
  environment: target.environment,
  application: "checkout",
  deploymentId: "9",
  sourceRunId: 3,
  sourceRunAttempt: 1,
  provider: "azure",
  workflowId: 11,
  ref: "refs/tags/release",
  commit: sha
};
const correlation = { correlationId: "dep-one", dispatchedAt: 1_000_000 };
const day = 24 * 60 * 60 * 1000;
const operatorConfirmation = {
  application: evidence.application,
  correlationId: correlation.correlationId,
  acceptLateDeleteRisk: true as const
};

function seedUnconfirmed(
  claims: ReturnType<typeof createDeploymentMutationClaims>
) {
  const prepared = claims.prepareDelete(target);
  if (!prepared) throw new Error("Missing claim");
  return prepared.recordSend({
    ...evidence,
    ...correlation,
    account: account.login,
    accountId: account.id
  });
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "radius-delete-recovery-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const claims = createDeploymentMutationClaims(directory);
  const make = () =>
    createApplicationDeleteRecovery(createDeploymentMutationClaims(directory));
  const gh = {
    login: "operator",
    verifyIdentity: vi.fn(async () => {}),
    read: vi.fn<(request: string) => Promise<unknown>>(async (request) => {
      if (request === "/user") return account;
      if (request === `/repos/${target.repo}`)
        return {
          id: target.repositoryId,
          full_name: target.repo,
          default_branch: "main"
        };
      if (request === path) return run;
      return { total_count: 0, workflow_runs: [] };
    }),
    file: vi.fn<
      (repo: string, file: string, commit: string) => Promise<string | null>
    >(async () => {
      throw new Error("Unexpected workflow read.");
    }),
    reportError: vi.fn()
  };
  return { claims, make, gh };
}

it("reports no pending delete without creating the claim store", async () => {
  const { gh } = fixture();
  const parent = mkdtempSync(join(tmpdir(), "radius-delete-observation-"));
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
  const store = join(parent, "unused");
  const recovery = createApplicationDeleteRecovery(
    createDeploymentMutationClaims(store)
  );
  await expect(
    recovery.observeForAccount(
      target,
      "checkout",
      gh,
      undefined,
      Date.now,
      false,
      vi.fn()
    )
  ).resolves.toBeNull();
  expect(existsSync(store)).toBe(false);
  expect(gh.read).not.toHaveBeenCalled();
});

it("does not expose or settle a pending delete for another application", async () => {
  const { claims, make, gh } = fixture();
  claims.recordReceipt(seedUnconfirmed(claims), run.id);
  const pending = claims.pendingDelete(target);
  await expect(
    make().observeForAccount(
      target,
      "other",
      gh,
      run.id,
      Date.now,
      true,
      vi.fn()
    )
  ).resolves.toBeNull();
  expect(gh.read).not.toHaveBeenCalled();
  expect(claims.pendingDelete(target)).toEqual(pending);
});

it.each(["success", "failure", "cancelled"])(
  "reports a verified %s conclusion independently of settlement",
  async (conclusion) => {
    const { claims, make, gh } = fixture();
    claims.recordReceipt(seedUnconfirmed(claims), run.id);
    const pending = claims.pendingDelete(target);
    gh.read.mockImplementation(async (request) =>
      request === "/user" ? account : (
        { ...run, status: "completed", conclusion }
      )
    );
    const recovery = make();
    const observed = { id: run.id, terminal: true, conclusion };
    await expect(
      recovery.observeForAccount(
        target,
        evidence.application,
        gh,
        undefined,
        Date.now,
        false,
        vi.fn()
      )
    ).resolves.toMatchObject({ run: observed, settled: false });
    expect(claims.pendingDelete(target)).toEqual(pending);
    await expect(
      recovery.observeForAccount(
        target,
        evidence.application,
        gh,
        run.id,
        Date.now,
        true,
        vi.fn()
      )
    ).resolves.toMatchObject({ run: observed, settled: true });
    expect(claims.pendingDelete(target)).toBeNull();
  }
);

it.each(["account drift", "cancellation"])(
  "preserves the claim when the final recovery check detects %s",
  async (scenario) => {
    const { claims, make, gh } = fixture();
    claims.recordReceipt(seedUnconfirmed(claims), run.id);
    const pending = claims.pendingDelete(target);
    const abort = new AbortController();
    gh.read
      .mockResolvedValueOnce(account)
      .mockResolvedValueOnce({
        ...run,
        status: "completed",
        conclusion: "success"
      })
      .mockImplementationOnce(async () => {
        if (scenario === "account drift") return { ...account, id: 18 };
        abort.abort(new Error("Recovery cancelled"));
        return account;
      });
    await expect(
      make().observeForAccount(
        target,
        evidence.application,
        gh,
        run.id,
        Date.now,
        true,
        () => abort.signal.throwIfAborted()
      )
    ).rejects.toThrow(
      scenario === "account drift" ?
        "account changed during recovery"
      : "Recovery cancelled"
    );
    expect(claims.pendingDelete(target)).toEqual(pending);
  }
);

it("refuses an unverifiable numeric account before preparing the send", async () => {
  const { claims, make, gh } = fixture();
  gh.read.mockResolvedValueOnce({ login: gh.login });
  const send = vi.fn();
  await expect(make().execute(target, gh, send)).rejects.toThrow(
    "could not be verified"
  );
  expect(send).not.toHaveBeenCalled();
  expect(claims.pendingDelete(target)).toBeNull();
  const release = claims.acquireTransient(target);
  expect(release).not.toBeNull();
  release?.();
});

it("rejects account evidence for a different login even when the adapter resolves the account", async () => {
  const { claims, make, gh } = fixture();
  const send = vi.fn();
  await expect(
    make().execute(
      target,
      {
        ...gh,
        readAccount: async () => ({ id: account.id, login: "different" })
      },
      send
    )
  ).rejects.toThrow("could not be verified");
  expect(send).not.toHaveBeenCalled();
  expect(claims.pendingDelete(target)).toBeNull();
  expect(gh.read).not.toHaveBeenCalledWith("/user");
});

it("holds an ambiguous dispatch through restart and only reconciles later requests", async () => {
  const { claims, make, gh } = fixture();
  const send = vi.fn(async (prepare: PrepareDeleteJournal) => {
    const journal = prepare(evidence);
    journal.beforeSend(correlation);
    expect(claims.pendingDelete(target)?.intent.correlationId).toBe("dep-one");
    return { kind: "accepted", runId: null, ...correlation } as const;
  });
  await expect(make().execute(target, gh, send)).resolves.toMatchObject({
    kind: "uncertain"
  });
  await expect(make().execute(target, gh, send)).resolves.toMatchObject({
    kind: "refused",
    error: expect.stringContaining("dep-one")
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(claims.acquireTransient(target)).toBeNull();
  gh.read.mockImplementation(async (request) =>
    request === "/user" ? account
    : request === path ? { ...run, status: "completed", conclusion: "failure" }
    : { total_count: 1, workflow_runs: [run] }
  );
  await expect(make().execute(target, gh, send)).resolves.toMatchObject({
    kind: "refused",
    error: expect.stringContaining("confirm again")
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(claims.pendingDelete(target)).toBeNull();
});

it.each([
  { conclusion: "failure", latestId: 10 },
  { conclusion: "cancelled", latestId: 9 }
])(
  "reconciles a terminal reviewed run ($conclusion) and checks the newest deployment ($latestId) for a fresh request",
  async ({ conclusion, latestId }) => {
    const { claims, make, gh } = fixture();
    const pending = seedUnconfirmed(claims);
    claims.recordReceipt(pending, run.id);
    const deploymentPath = `/repos/${target.repo}/deployments?environment=${target.environment}&per_page=1`;
    gh.read.mockImplementation(async (request) => {
      if (request === path) return { ...run, status: "completed", conclusion };
      if (request === "/user") return account;
      if (request === deploymentPath)
        return [{ id: latestId, environment: target.environment }];
      throw new Error(`Unexpected GitHub read: ${request}`);
    });
    const send = vi.fn<
      Parameters<typeof dispatchApprovedApplicationDelete>[0]["send"]
    >(async (_args, options) => {
      options.beforeExecute();
      return {
        code: 0,
        stdout: 'HTTP/2 200\n\n{"workflow_run_id":43}',
        stderr: ""
      };
    });
    const freshRequest = vi.fn(async (prepare: PrepareDeleteJournal) =>
      dispatchApprovedApplicationDelete({
        target: { ...target, application: evidence.application },
        identity: {
          deploymentId: evidence.deploymentId,
          runId: evidence.sourceRunId,
          runAttempt: evidence.sourceRunAttempt,
          runUrl: `https://github.com/${target.repo}/actions/runs/${evidence.sourceRunId}`,
          provider: evidence.provider
        },
        force: false,
        ref: evidence.ref,
        workflowId: evidence.workflowId,
        read: gh.read,
        send,
        journal: prepare(evidence),
        redact: (value) => value,
        now: () => correlation.dispatchedAt,
        id: () => "fresh",
        assertCurrent() {},
        async verifyApproval() {}
      })
    );
    await expect(
      make().execute(target, gh, freshRequest)
    ).resolves.toMatchObject({
      kind: "refused",
      error: expect.stringContaining("confirm again")
    });
    expect(freshRequest).not.toHaveBeenCalled();
    expect(claims.pendingDelete(target)).toBeNull();

    const response = make().execute(target, gh, freshRequest);
    if (latestId === 10) {
      await expect(response).resolves.toMatchObject({
        kind: "refused",
        error: expect.stringContaining(
          "not the newest GitHub deployment record"
        )
      });
      expect(send).not.toHaveBeenCalled();
      expect(claims.pendingDelete(target)).toBeNull();
    } else {
      await expect(response).resolves.toMatchObject({
        kind: "accepted",
        runId: 43,
        correlationId: "dep-fresh"
      });
      expect(send).toHaveBeenCalledOnce();
      expect(claims.pendingDelete(target)?.intent.correlationId).toBe(
        "dep-fresh"
      );
    }
    expect(freshRequest).toHaveBeenCalledOnce();
  }
);

it("keeps a receiptless claim blocked when automatic lookup finds a different actor", async () => {
  const { claims, make, gh } = fixture();
  seedUnconfirmed(claims);
  const completed = { ...run, status: "completed", conclusion: "success" };
  let actor = { id: 21 };
  gh.read.mockImplementation(async (request) => {
    if (request === path) return { ...completed, actor };
    if (request === `/repos/${target.repo}`)
      return {
        id: target.repositoryId,
        full_name: target.repo,
        default_branch: "main"
      };
    return { total_count: 1, workflow_runs: [completed] };
  });
  expect(await make().reserveMutation(target, gh)).toBeNull();
  expect(claims.pendingDelete(target)).not.toBeNull();
  actor = { id: account.id };
  const release = await make().reserveMutation(target, gh);
  expect(release).not.toBeNull();
  release?.();
  expect(claims.pendingDelete(target)).toBeNull();
});

it.each(["published", "replaced", "budget expired"] as const)(
  "does not resend while observing a receiptless dispatch: %s",
  async (outcome) => {
    const { claims, make, gh } = fixture();
    const send = vi.fn(async (prepare: PrepareDeleteJournal) => {
      prepare(evidence).beforeSend(correlation);
      return { kind: "accepted", runId: null, ...correlation } as const;
    });
    const completed = { ...run, status: "completed", conclusion: "success" };
    let published = false;
    gh.read.mockImplementation(async (request) => {
      if (request === "/user") return account;
      if (request === path) return completed;
      return published ?
          { total_count: 1, workflow_runs: [completed] }
        : { total_count: 0, workflow_runs: [] };
    });
    const result = await make().execute(target, gh, send, async (observe) => {
      expect(await observe()).toBeNull();
      published = true;
      if (outcome === "replaced") {
        const prior = claims.pendingDelete(target);
        if (!prior || !claims.settleDelete(prior))
          throw new Error("Missing original test claim");
        seedUnconfirmed(claims);
      }
      const observed = await observe();
      if (outcome === "budget expired") return null;
      return observed;
    });
    expect(send).toHaveBeenCalledOnce();
    if (outcome === "published") {
      expect(result).toMatchObject({ kind: "accepted", runId: run.id });
      expect(claims.pendingDelete(target)).toBeNull();
    } else {
      expect(result).toMatchObject({ kind: "uncertain" });
      expect(claims.pendingDelete(target)).not.toBeNull();
      expect(gh.read.mock.calls.some(([request]) => request === path)).toBe(
        outcome === "budget expired"
      );
    }
  }
);

it("holds an identified deployment mutation throughout the caller's work", async () => {
  const { claims, make, gh } = fixture();
  const release = await make().reserveMutation(target, gh);
  if (!release) throw new Error("Missing mutation lease");
  try {
    expect(await make().reserveMutation(target, gh)).toBeNull();
    expect(claims.prepareDelete(target)).toBeNull();
  } finally {
    release();
  }
  const prepared = claims.prepareDelete(target);
  if (!prepared) throw new Error("Missing delete preparation");
  prepared.close();
  gh.read.mockResolvedValueOnce({
    id: 8,
    full_name: "other/target",
    default_branch: "main"
  });
  await expect(make().reserveMutation(target, gh)).rejects.toThrow(
    "could not verify"
  );
});

it("blocks during a rerun and lets a verified reader reserve the target after both attempts finish", async () => {
  const { claims, make, gh } = fixture();
  let latest: Omit<typeof run, "conclusion"> & { conclusion: string | null } = {
    ...run,
    run_attempt: 2
  };
  const completed = { ...run, status: "completed", conclusion: "failure" };
  let original = completed;
  gh.read.mockImplementation(async (request) => {
    if (request === "/user") return account;
    if (request === `/repos/${target.repo}`)
      return {
        id: target.repositoryId,
        full_name: target.repo,
        default_branch: "main"
      };
    expect(claims.pendingDelete(target)?.receipt).toBe(42);
    return request === path ? latest : original;
  });
  await expect(
    make().execute(target, gh, async (prepare) => {
      const journal = prepare(evidence);
      journal.beforeSend(correlation);
      journal.received(42);
      return { kind: "accepted", runId: 42, ...correlation };
    })
  ).resolves.toMatchObject({ kind: "accepted", runId: 42 });
  expect(claims.acquireTransient(target)).toBeNull();
  const reader = {
    ...gh,
    login: "other",
    verifyIdentity: vi.fn(async () => {})
  };
  expect(await make().reserveMutation(target, reader)).toBeNull();
  latest = { ...completed, run_attempt: 2, conclusion: "success" };
  original = { ...completed, head_sha: alternate };
  expect(await make().reserveMutation(target, reader)).toBeNull();
  expect(claims.pendingDelete(target)?.receipt).toBe(42);
  original = completed;
  const release = await make().reserveMutation(target, reader);
  if (!release) throw new Error("Missing mutation lease after reconciliation");
  release();
  expect(reader.verifyIdentity).toHaveBeenCalled();
  expect(claims.pendingDelete(target)).toBeNull();
});

it("checks enough pages to establish a unique original run", async () => {
  const { claims, make, gh } = fixture();
  const prepared = claims.prepareDelete(target);
  if (!prepared) throw new Error("Expected claim");
  prepared.recordSend({
    ...evidence,
    ...correlation,
    account: gh.login,
    accountId: account.id
  });
  const pageOne = Array.from({ length: 100 }, (_, index) => ({
    id: 1000 + index,
    display_title: `Other run ${index}`
  }));
  gh.read.mockImplementation(async (request) => {
    if (request === "/user") return account;
    if (request === path)
      return { ...run, status: "completed", conclusion: "success" };
    const params = new URLSearchParams(request.split("?")[1]);
    expect(params.get("created")).toBe(
      `${new Date(400_000).toISOString()}..${new Date(1_600_000).toISOString()}`
    );
    return {
      total_count: 101,
      workflow_runs: params.get("page") === "1" ? pageOne : [run]
    };
  });
  await expect(make().reconcile(target, gh)).resolves.toMatchObject({
    run: { id: 42, terminal: true }
  });
  expect(claims.pendingDelete(target)).toBeNull();
});

it.each([
  { total_count: 1000, workflow_runs: [] },
  { total_count: 2, workflow_runs: [run] },
  { total_count: 2, workflow_runs: [run, run] },
  { total_count: 2, workflow_runs: [run, { ...run, id: 43 }] }
])(
  "keeps the claim when history is capped, incomplete, or ambiguous (%#)",
  async (history) => {
    const { claims, make, gh } = fixture();
    const prepared = claims.prepareDelete(target);
    if (!prepared) throw new Error("Expected claim");
    prepared.recordSend({
      ...evidence,
      ...correlation,
      account: gh.login,
      accountId: account.id
    });
    gh.read.mockResolvedValue(history);
    await expect(make().reconcile(target, gh)).resolves.toMatchObject({
      run: null
    });
    expect(gh.read).toHaveBeenCalledOnce();
    expect(claims.pendingDelete(target)?.intent.correlationId).toBe("dep-one");
  }
);

it("returns a durable receipt without reading the run and leaves the claim for reconciliation", async () => {
  const { claims, make, gh } = fixture();
  const completed = { ...run, status: "completed", conclusion: "success" };
  gh.read.mockImplementation(async (request) => {
    if (request === "/user") return account;
    if (request === path) return completed;
    throw new Error(`Unexpected read: ${request}`);
  });
  await expect(
    make().execute(target, gh, async (prepare) => {
      const journal = prepare(evidence);
      journal.beforeSend(correlation);
      journal.received(42);
      return { kind: "accepted", runId: 42, ...correlation };
    })
  ).resolves.toEqual({ kind: "accepted", runId: 42, ...correlation });
  expect(gh.read).not.toHaveBeenCalledWith(
    expect.stringContaining("/actions/runs/")
  );
  expect(gh.reportError).not.toHaveBeenCalled();
  expect(claims.pendingDelete(target)?.receipt).toBe(42);
  expect(claims.acquireTransient(target)).toBeNull();
  await expect(make().reconcile(target, gh)).resolves.toMatchObject({
    run: { id: 42, terminal: true },
    settled: true
  });
  expect(claims.pendingDelete(target)).toBeNull();
});

it("does not return a run receipt if the durable write fails", async () => {
  const { claims, gh } = fixture();
  const error = new Error("Storage unavailable");
  const recovery = createApplicationDeleteRecovery({
    ...claims,
    recordReceipt() {
      throw error;
    }
  });
  await expect(
    recovery.execute(target, gh, async (prepare) => {
      const journal = prepare(evidence);
      journal.beforeSend(correlation);
      journal.received(42);
      return { kind: "accepted", runId: 42, ...correlation };
    })
  ).resolves.toMatchObject({
    kind: "uncertain",
    error: expect.stringContaining("GitHub returned run ID 42")
  });
  expect(gh.reportError).toHaveBeenCalledWith(error);
  expect(claims.pendingDelete(target)?.receipt).toBeNull();
  expect(claims.acquireTransient(target)).toBeNull();
});

it.each(["receipt", "rejection"])(
  "refuses an executor's premature %s without leaving a durable claim",
  async (event) => {
    const { claims, make, gh } = fixture();
    await expect(
      make().execute(target, gh, async (prepare) => {
        const journal = prepare(evidence);
        if (event === "receipt") journal.received(42);
        else journal.rejected();
        throw new Error("Unreachable after a premature response.");
      })
    ).rejects.toThrow("intent was not recorded");
    expect(claims.pendingDelete(target)).toBeNull();
    const release = claims.acquireTransient(target);
    expect(release).not.toBeNull();
    release?.();
  }
);

it("allows only an explicit operator decision after the wait when no run is visible", async () => {
  const { claims, make, gh } = fixture();
  seedUnconfirmed(claims);
  const recovery = make();
  const now = correlation.dispatchedAt + day;
  await expect(
    recovery.inspectUnconfirmed(target, evidence.application, gh)
  ).resolves.toEqual({
    correlationId: correlation.correlationId,
    eligibleAt: now
  });
  await expect(recovery.reconcile(target, gh)).resolves.toMatchObject({
    settled: false
  });
  await expect(recovery.reserveMutation(target, gh)).resolves.toBeNull();
  await expect(
    recovery.abandonUnconfirmed(target, operatorConfirmation, gh, () => now - 1)
  ).rejects.toThrow("at least 24 hours");
  expect(claims.pendingDelete(target)).not.toBeNull();
  await expect(
    recovery.abandonUnconfirmed(target, operatorConfirmation, gh, () => now)
  ).resolves.toEqual({
    correlationId: correlation.correlationId,
    abandonedAt: now
  });
  expect(claims.pendingDelete(target)).toBeNull();
  expect(gh.read).toHaveBeenCalledWith(
    expect.stringContaining(
      encodeURIComponent(new Date(now + 600_000).toISOString())
    )
  );
  expect(
    gh.read.mock.calls.every(
      ([request]) => request.startsWith("/repos/") || request === "/user"
    )
  ).toBe(true);
});

it("uses adapter-resolved account evidence for audited abandonment", async () => {
  const { claims, make, gh } = fixture();
  seedUnconfirmed(claims);
  const now = correlation.dispatchedAt + day;
  const readAccount = vi.fn(async () => account);
  await expect(
    make().abandonUnconfirmed(
      target,
      operatorConfirmation,
      { ...gh, readAccount },
      () => now
    )
  ).resolves.toEqual({
    correlationId: correlation.correlationId,
    abandonedAt: now
  });
  expect(readAccount).toHaveBeenCalledTimes(2);
  expect(gh.read).not.toHaveBeenCalledWith("/user");
  expect(claims.pendingDelete(target)).toBeNull();
});

it.each([
  [1000, [], "complete bounded"],
  [2, [run], "complete bounded"],
  [1, [run], "Use exact-run"],
  [1, [{ ...run, display_title: "Different title dep-one" }], "Use exact-run"],
  [2, [run, { ...run, id: 43 }], "Use exact-run"]
] as const)(
  "refuses exceptional release without complete history or when correlation is visible (%#)",
  async (total_count, workflow_runs, error) => {
    const { claims, make, gh } = fixture();
    seedUnconfirmed(claims);
    gh.read.mockImplementation(async (request) =>
      request === "/user" ? account : { total_count, workflow_runs }
    );
    await expect(
      make().abandonUnconfirmed(
        target,
        operatorConfirmation,
        gh,
        () => correlation.dispatchedAt + day
      )
    ).rejects.toThrow(error);
    expect(claims.pendingDelete(target)).not.toBeNull();
  }
);

it("refuses stale confirmation, an account change, and a receipt added during the listing", async () => {
  const { claims, make, gh } = fixture();
  const claim = seedUnconfirmed(claims);
  const recovery = make();
  const now = () => correlation.dispatchedAt + day;
  await expect(
    recovery.abandonUnconfirmed(
      target,
      { ...operatorConfirmation, correlationId: "dep-stale" },
      gh,
      now
    )
  ).rejects.toThrow("Re-enter the exact correlation");
  gh.read.mockResolvedValueOnce({ ...account, id: 99 });
  await expect(
    recovery.abandonUnconfirmed(target, operatorConfirmation, gh, now)
  ).rejects.toThrow("Only the original GitHub account");
  gh.read
    .mockResolvedValueOnce(account)
    .mockResolvedValueOnce({ total_count: 0, workflow_runs: [] })
    .mockResolvedValueOnce({ ...account, id: 99 });
  await expect(
    recovery.abandonUnconfirmed(target, operatorConfirmation, gh, now)
  ).rejects.toThrow("account changed");
  gh.read.mockImplementation(async (request) => {
    if (request === "/user") return account;
    claims.recordReceipt(claim, 42);
    return { total_count: 0, workflow_runs: [] };
  });
  await expect(
    recovery.abandonUnconfirmed(target, operatorConfirmation, gh, now)
  ).rejects.toThrow("claim changed");
  await expect(
    recovery.abandonUnconfirmed(target, operatorConfirmation, gh, now)
  ).rejects.toThrow("receipt is on file");
  expect(claims.pendingDelete(target)?.receipt).toBe(42);
});

it("requires explicit acceptance before reading history and refuses a clock that invalidates the search window", async () => {
  const { claims, make, gh } = fixture();
  seedUnconfirmed(claims);
  const recovery = make();
  const ready = correlation.dispatchedAt + day;
  await expect(
    recovery.abandonUnconfirmed(
      target,
      { ...operatorConfirmation, acceptLateDeleteRisk: false },
      gh,
      () => ready
    )
  ).rejects.toThrow("Explicit acknowledgement");
  expect(gh.read).not.toHaveBeenCalled();
  await expect(
    recovery.abandonUnconfirmed(target, operatorConfirmation, gh, () => NaN)
  ).rejects.toThrow("at least 24 hours");
  for (const finalTime of [ready - 1, ready + 600_001, NaN]) {
    const now = vi.fn(() => finalTime).mockReturnValueOnce(ready);
    await expect(
      recovery.abandonUnconfirmed(target, operatorConfirmation, gh, now)
    ).rejects.toThrow("clock changed");
  }
  expect(claims.pendingDelete(target)).not.toBeNull();
});

it("does not reveal a pending claim for a different application or a nonexistent claim", async () => {
  const { claims, make, gh } = fixture();
  const recovery = make();
  await expect(
    recovery.inspectUnconfirmed(target, evidence.application, gh)
  ).rejects.toThrow("No pending delete");
  seedUnconfirmed(claims);
  await expect(
    recovery.inspectUnconfirmed(target, "different-app", gh)
  ).rejects.toThrow("No pending delete");
  expect(gh.read).not.toHaveBeenCalled();
  expect(claims.pendingDelete(target)).not.toBeNull();
});

it("settles an operator-supplied run only with exact original and terminal evidence, without relying on history", async () => {
  const { claims, make, gh } = fixture();
  const claim = seedUnconfirmed(claims);
  const candidate = {
    application: evidence.application,
    runId: 42,
    now: () => correlation.dispatchedAt
  };
  const completed = {
    ...run,
    status: "completed",
    conclusion: "success",
    actor: account,
    created_at: new Date(correlation.dispatchedAt).toISOString()
  };
  await expect(make().reconcile(target, gh)).resolves.toMatchObject({
    run: null
  });
  gh.read.mockClear();
  for (const invalid of [
    { ...candidate, application: "another" },
    { ...candidate, runId: 0 }
  ]) {
    await expect(make().reconcile(target, gh, invalid)).resolves.toMatchObject({
      run: null
    });
  }
  expect(gh.read).not.toHaveBeenCalled();
  for (const unproven of [
    { ...completed, display_title: "A different delete" },
    { ...completed, workflow_id: 12 },
    { ...completed, actor: { ...account, id: 8 } },
    { ...completed, created_at: undefined },
    { ...completed, created_at: new Date(1).toISOString() }
  ]) {
    gh.read.mockResolvedValueOnce(unproven);
    await expect(
      make().reconcile(target, gh, candidate)
    ).resolves.toMatchObject({
      run: null
    });
  }
  gh.read.mockResolvedValueOnce({ ...completed, status: "in_progress" });
  await expect(make().reconcile(target, gh, candidate)).resolves.toMatchObject({
    run: { id: 42, terminal: false }
  });
  expect(claims.pendingDelete(target)?.claim).toEqual(claim);
  gh.read.mockImplementationOnce(async () => {
    claims.recordReceipt(claim, 42);
    return completed;
  });
  await expect(make().reconcile(target, gh, candidate)).resolves.toMatchObject({
    run: { id: 42, terminal: true },
    settled: false
  });
  expect(claims.pendingDelete(target)?.receipt).toBe(42);
  await expect(
    make().reconcile(target, gh, { ...candidate, runId: 43 })
  ).resolves.toMatchObject({ run: null, settled: false });
  gh.read.mockResolvedValueOnce(completed);
  await expect(make().reconcile(target, gh, candidate)).resolves.toMatchObject({
    run: { id: 42, terminal: true },
    settled: true
  });
  expect(gh.read.mock.calls).toEqual(Array.from({ length: 8 }, () => [path]));
  expect(claims.pendingDelete(target)).toBeNull();
});

it.each([
  [-600_001, false],
  [-600_000, true],
  [day + 600_000, true],
  [day + 600_001, false]
])(
  "applies the explicit recovery time bounds at offset %s",
  async (offset, settles) => {
    const { claims, make, gh } = fixture();
    seedUnconfirmed(claims);
    const now = vi.fn(() => correlation.dispatchedAt + day);
    gh.read.mockResolvedValueOnce({
      ...run,
      actor: account,
      created_at: new Date(correlation.dispatchedAt + offset).toISOString(),
      status: "completed",
      conclusion: "success"
    });
    await expect(
      make().reconcile(target, gh, {
        application: evidence.application,
        runId: 42,
        now
      })
    ).resolves.toMatchObject({ settled: settles });
    expect(now).toHaveBeenCalledOnce();
    expect(gh.read.mock.calls).toEqual([[path]]);
    expect(claims.pendingDelete(target) === null).toBe(settles);
  }
);

it.each([NaN, Number.MAX_SAFE_INTEGER, 399_999])(
  "keeps the claim when the host clock cannot verify a run (%s)",
  async (now) => {
    const { claims, make, gh } = fixture();
    seedUnconfirmed(claims);
    gh.read.mockResolvedValueOnce({
      ...run,
      actor: account,
      created_at: new Date(correlation.dispatchedAt).toISOString(),
      status: "completed",
      conclusion: "success"
    });
    await expect(
      make().reconcile(target, gh, {
        application: evidence.application,
        runId: 42,
        now: () => now
      })
    ).rejects.toThrow("Check the host clock");
    expect(claims.pendingDelete(target)).not.toBeNull();
  }
);

it("does not settle a replacement claim after reading the original run", async () => {
  const { claims, make, gh } = fixture();
  const original = seedUnconfirmed(claims);
  gh.read.mockImplementationOnce(async () => {
    claims.releaseRejected(original);
    seedUnconfirmed(claims);
    return {
      ...run,
      actor: account,
      created_at: new Date(correlation.dispatchedAt + day).toISOString(),
      status: "completed",
      conclusion: "success"
    };
  });
  await expect(
    make().reconcile(target, gh, {
      application: evidence.application,
      runId: 42,
      now: () => correlation.dispatchedAt + day
    })
  ).resolves.toMatchObject({
    run: { id: 42, terminal: true },
    settled: false
  });
  expect(claims.pendingDelete(target)?.claim.token).not.toBe(original.token);
});

it("checks the exact expected Canvas workflow chain if a branch moves before dispatch", async () => {
  const { claims, gh } = fixture();
  const prepared = claims.prepareDelete(target);
  if (!prepared) throw new Error("Expected claim");
  const claim = prepared.recordSend({
    ...evidence,
    ...correlation,
    account: gh.login,
    accountId: account.id,
    ref: "refs/heads/main",
    workflowDigests: {
      "delete-application.yml": deleteWorkflowDigest("dispatcher"),
      "delete-azure.yml": deleteWorkflowDigest("provider")
    }
  });
  claims.recordReceipt(claim, 42);
  const pending = claims.pendingDelete(target);
  if (!pending) throw new Error("Expected pending delete");
  gh.read.mockImplementation(async (request) =>
    request === "/user" ? account : { ...run, head_sha: alternate }
  );
  gh.file.mockResolvedValueOnce("dispatcher").mockResolvedValueOnce("changed");
  await expect(observeRecordedDelete(target, pending, gh)).resolves.toBeNull();
  gh.file.mockResolvedValueOnce("dispatcher").mockResolvedValueOnce("provider");
  await expect(observeRecordedDelete(target, pending, gh)).resolves.toEqual({
    id: 42,
    terminal: false,
    conclusion: null,
    latestAttempt: 1
  });
  expect(gh.file).toHaveBeenLastCalledWith(
    target.repo,
    ".github/workflows/delete-azure.yml",
    alternate
  );
});
