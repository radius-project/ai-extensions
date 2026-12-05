import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import {
  createDeploymentMutationClaims,
  type DeleteSendIntent
} from "./deployment-mutation-claims.js";

const target = { host: "github.com", repositoryId: 7, environment: "preview" };
const intent: DeleteSendIntent = {
  account: "operator",
  accountId: 17,
  environment: "preview",
  application: "checkout",
  deploymentId: "9",
  sourceRunId: 3,
  sourceRunAttempt: 1,
  provider: "azure",
  workflowId: 11,
  ref: "refs/tags/release",
  commit: "a".repeat(40),
  correlationId: "dep-test",
  dispatchedAt: 1_000_000
};

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "radius-claims-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return {
    directory,
    first: createDeploymentMutationClaims(directory),
    second: createDeploymentMutationClaims(directory)
  };
}

it.each([false, true])(
  "recovers safely after the executor exits (passed the pre-spawn hook: %s)",
  (recorded) => {
    const { directory, first } = fixture();
    const { status, stderr } = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `import {createDeploymentMutationClaims as create} from ${JSON.stringify(
          new URL("./deployment-mutation-claims.ts", import.meta.url).href
        )};
    import {dispatchApprovedApplicationDelete as dispatch} from ${JSON.stringify(
      new URL("./application-delete-dispatch.ts", import.meta.url).href
    )};
    const [directory, key, evidence, recorded] = process.argv.slice(1);
    const store = create(directory);
    const prepared = store.prepareDelete(JSON.parse(key));
    if (!prepared) process.exit(2);
    const intent = JSON.parse(evidence);
    await dispatch({
      target: { repo: "octo/todo", ...intent },
      identity: { deploymentId: intent.deploymentId, provider: intent.provider,
        runId: intent.sourceRunId, runAttempt: intent.sourceRunAttempt },
      ref: intent.ref, workflowId: intent.workflowId, force: false,
      read: async () => [{ id: Number(intent.deploymentId), environment: intent.environment }],
      verifyApproval: async () => {}, assertCurrent() {},
      id: () => "test", now: () => intent.dispatchedAt,
      journal: {
        verifyAccount: async () => {},
        beforeSend: (boundary) => prepared.recordSend({ ...intent, ...boundary })
      },
      send: async (_args, options) => {
        await Promise.resolve();
        if (recorded === "true") options.beforeExecute();
        process.exit(0);
      }
    });
    process.exit(3);`,
        directory,
        JSON.stringify(target),
        JSON.stringify(intent),
        String(recorded)
      ],
      { encoding: "utf8" }
    );
    expect(status, stderr).toBe(0);
    const pending = first.pendingDelete(target);
    const next = first.prepareDelete({ ...target, environment: "PREVIEW" });
    try {
      if (recorded) {
        expect(next).toBeNull();
        expect(pending?.intent).toEqual(intent);
        expect(pending?.receipt).toBeNull();
      } else {
        expect(next).not.toBeNull();
        expect(pending).toBeNull();
      }
    } finally {
      next?.close();
    }
  }
);

it("serializes against transient deploy admissions without blocking unrelated environments", () => {
  const { first, second } = fixture();
  const release = first.acquireTransient(target);
  expect(release).not.toBeNull();
  try {
    expect(second.prepareDelete(target)).toBeNull();
    const unrelated = second.prepareDelete({ ...target, environment: "other" });
    expect(unrelated).not.toBeNull();
    unrelated?.close();
  } finally {
    release?.();
  }
  const deleteClaim = second.prepareDelete(target);
  expect(deleteClaim).not.toBeNull();
  try {
    expect(first.acquireTransient(target)).toBeNull();
  } finally {
    deleteClaim?.close();
  }
});

it("keeps the original send intent and receipt and refuses stale-owner writes", () => {
  const { first, second } = fixture();
  const prepared = first.prepareDelete(target);
  if (!prepared) throw new Error("Missing first claim");
  const claim = prepared.recordSend(intent);
  const beforeReceipt = second.pendingDelete(target);
  if (!beforeReceipt) throw new Error("Missing intent");
  expect(() => prepared.recordSend(intent)).toThrow("no longer owns");
  first.recordReceipt(claim, 42);
  expect(second.settleDelete(beforeReceipt)).toBe(false);
  const withReceipt = second.pendingDelete(target);
  if (!withReceipt) throw new Error("Missing receipt");
  expect(withReceipt.receipt).toBe(42);
  expect(() => first.releaseRejected(claim)).toThrow("no longer owns");
  expect(second.settleDelete(withReceipt)).toBe(true);
  const next = second.prepareDelete(target);
  expect(next).not.toBeNull();
  next?.close();
  expect(() => first.releaseRejected(claim)).toThrow("no longer owns");
});

it("allows a new claim only after the owner proves that no dispatch can exist", () => {
  const { first, second } = fixture();
  const prepared = first.prepareDelete(target);
  if (!prepared) throw new Error("Missing first claim");
  expect(second.pendingDelete(target)).toBeNull();
  prepared.close();
  const next = second.prepareDelete(target);
  if (!next) throw new Error("Missing next claim");
  second.releaseRejected(next.recordSend(intent));
  const release = first.acquireTransient(target);
  expect(release).not.toBeNull();
  release?.();
});

it("atomically audits operator abandonment of only the original receiptless claim", () => {
  const { directory, first, second } = fixture();
  const prepared = first.prepareDelete(target);
  if (!prepared) throw new Error("Missing claim");
  const claim = prepared.recordSend(intent);
  const pending = first.pendingDelete(target);
  if (!pending) throw new Error("Missing pending claim");
  const operator = {
    accountId: intent.accountId,
    login: intent.account,
    at: 90_000_000
  };
  expect(second.abandonUnconfirmedDelete(pending, operator)).toBe(true);
  const db = new DatabaseSync(join(directory, readdirSync(directory)[0]));
  try {
    expect(db.prepare("SELECT * FROM delete_abandonment_audit").all()).toEqual([
      {
        token: claim.token,
        target: claim.key,
        correlation: intent.correlationId,
        operator_id: operator.accountId,
        operator_login: operator.login,
        abandoned_at: operator.at
      }
    ]);
    const next = first.prepareDelete(target);
    if (!next) throw new Error("Missing next claim");
    next.recordSend({ ...intent, correlationId: "dep-next" });
    expect(second.abandonUnconfirmedDelete(pending, operator)).toBe(false);
    const nextPending = first.pendingDelete(target);
    if (!nextPending) throw new Error("Missing new pending claim");
    db.exec(`CREATE TRIGGER fail_delete BEFORE DELETE ON deployment_claims
      BEGIN SELECT RAISE(ABORT, 'delete failed'); END;`);
    expect(() =>
      second.abandonUnconfirmedDelete(nextPending, operator)
    ).toThrow("delete failed");
    expect(first.pendingDelete(target)).toEqual(nextPending);
    expect(
      db.prepare("SELECT correlation FROM delete_abandonment_audit").all()
    ).toEqual([{ correlation: intent.correlationId }]);
    first.recordReceipt(nextPending.claim, 42);
    const receipt = first.pendingDelete(target);
    if (!receipt) throw new Error("Missing claim with receipt");
    expect(second.abandonUnconfirmedDelete(receipt, operator)).toBe(false);
    expect(first.pendingDelete(target)).toEqual(receipt);
  } finally {
    db.close();
  }
});

it("fails closed on unavailable storage and refuses to journal evidence for another target", () => {
  const { directory, first } = fixture();
  const file = join(directory, "not-a-directory");
  writeFileSync(file, "");
  const unavailable = createDeploymentMutationClaims(file);
  expect(() => unavailable.prepareDelete(target)).toThrow();
  const prepared = first.prepareDelete(target);
  if (!prepared) throw new Error("Missing claim");
  try {
    expect(() =>
      prepared.recordSend({ ...intent, environment: "other" })
    ).toThrow("does not match");
    expect(() =>
      prepared.recordSend({ ...intent, workflowDigests: {} })
    ).toThrow("workflow chain is incomplete");
  } finally {
    prepared.close();
  }
  expect(first.pendingDelete(target)).toBeNull();
});

it.each([
  { accountId: 0 },
  { sourceRunAttempt: 0 },
  { commit: "main" },
  { dispatchedAt: 0 },
  { workflowDigests: { "delete-application.yml": "invalid" } }
])(
  "rejects malformed evidence before recording send intent (%#)",
  (invalid) => {
    const { first } = fixture();
    const prepared = first.prepareDelete(target);
    if (!prepared) throw new Error("Missing claim");
    try {
      expect(() => prepared.recordSend({ ...intent, ...invalid })).toThrow(
        "recorded delete"
      );
      expect(first.pendingDelete(target)).toBeNull();
    } finally {
      prepared.close();
    }
  }
);

it("blocks mutations rather than clearing corrupted durable evidence", () => {
  const { directory, first, second } = fixture();
  const prepared = first.prepareDelete(target);
  if (!prepared) throw new Error("Missing claim");
  const claim = prepared.recordSend(intent);
  expect(() => first.recordReceipt(claim, 0)).toThrow("receipt is invalid");
  const files = readdirSync(directory);
  expect(files).toHaveLength(1);
  const db = new DatabaseSync(join(directory, files[0]));
  try {
    db.exec("UPDATE deployment_claims SET receipt = -1");
    expect(() => second.pendingDelete(target)).toThrow("claim is invalid");
    expect(second.acquireTransient(target)).toBeNull();
    db.exec("UPDATE deployment_claims SET receipt = NULL, intent = '{}'");
    expect(() => second.pendingDelete(target)).toThrow("evidence is invalid");
    expect(second.prepareDelete(target)).toBeNull();
    db.prepare("UPDATE deployment_claims SET intent = ?").run(
      JSON.stringify({ ...intent, workflowDigests: [] })
    );
    expect(() => second.pendingDelete(target)).toThrow(
      "workflow digests are invalid"
    );
    expect(second.acquireTransient(target)).toBeNull();
  } finally {
    db.close();
  }
});

it("requires a complete target and fails closed on a corrupt database file", () => {
  const { directory, first } = fixture();
  expect(() => first.prepareDelete({ ...target, repositoryId: 0 })).toThrow(
    "Cannot identify"
  );
  expect(first.pendingDelete(target)).toBeNull();
  const files = readdirSync(directory);
  expect(files).toHaveLength(1);
  writeFileSync(join(directory, files[0]), Buffer.alloc(512, 1));
  expect(() => first.prepareDelete(target)).toThrow("not a database");
  expect(() => first.acquireTransient(target)).toThrow("not a database");
});
