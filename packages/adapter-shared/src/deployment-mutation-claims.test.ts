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
  "recovers safely after the sender exits (recorded: %s)",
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
    const [directory, key, evidence, recorded] = process.argv.slice(1);
    const store = create(directory);
    const prepared = store.prepareDelete(JSON.parse(key));
    if (!prepared) process.exit(2);
    if (recorded === "true") prepared.recordSend(JSON.parse(evidence));
    process.exit(0);`,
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
  second.settleDelete(beforeReceipt);
  const withReceipt = second.pendingDelete(target);
  if (!withReceipt) throw new Error("Missing receipt");
  expect(withReceipt.receipt).toBe(42);
  expect(() => first.releaseRejected(claim)).toThrow("no longer owns");
  second.settleDelete(withReceipt);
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
