import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface DeploymentMutationTarget {
  host: string;
  repositoryId: number;
  environment: string;
}

export interface DeleteSendIntent {
  account: string;
  accountId: number;
  environment: string;
  application: string;
  deploymentId: string;
  sourceRunId: number;
  sourceRunAttempt: number;
  provider: string;
  workflowId: number;
  ref: string;
  commit: string;
  workflowDigests?: Record<string, string>;
  correlationId: string;
  dispatchedAt: number;
}

export interface DeploymentMutationClaim {
  readonly key: string;
  readonly token: string;
}

export interface PendingDelete {
  claim: DeploymentMutationClaim;
  intent: DeleteSendIntent;
  receipt: number | null;
}

export interface DeploymentMutationClaims {
  prepareDelete(target: DeploymentMutationTarget): {
    recordSend(intent: DeleteSendIntent): DeploymentMutationClaim;
    close(): void;
  } | null;
  acquireTransient(target: DeploymentMutationTarget): (() => void) | null;
  pendingDelete(target: DeploymentMutationTarget): PendingDelete | null;
  recordReceipt(claim: DeploymentMutationClaim, runId: number): void;
  releaseRejected(claim: DeploymentMutationClaim): void;
  settleDelete(pending: PendingDelete): boolean;
  abandonUnconfirmedDelete(
    pending: PendingDelete,
    operator: { accountId: number; login: string; at: number }
  ): boolean;
}

function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function targetKey(target: DeploymentMutationTarget): string {
  if (
    !target.host.trim() ||
    !isId(target.repositoryId) ||
    !target.environment.trim()
  )
    throw new Error("Cannot identify the deployment mutation target.");
  return JSON.stringify([
    target.host.toLowerCase(),
    target.repositoryId,
    target.environment.toLowerCase()
  ]);
}

function parseIntent(json: string): DeleteSendIntent {
  const value: unknown = JSON.parse(json);
  if (
    !value ||
    typeof value !== "object" ||
    !("account" in value) ||
    typeof value.account !== "string" ||
    !value.account ||
    !("accountId" in value) ||
    !isId(value.accountId) ||
    !("environment" in value) ||
    typeof value.environment !== "string" ||
    !value.environment ||
    !("application" in value) ||
    typeof value.application !== "string" ||
    !value.application ||
    !("deploymentId" in value) ||
    typeof value.deploymentId !== "string" ||
    !value.deploymentId ||
    !("sourceRunId" in value) ||
    !isId(value.sourceRunId) ||
    !("sourceRunAttempt" in value) ||
    !isId(value.sourceRunAttempt) ||
    !("provider" in value) ||
    typeof value.provider !== "string" ||
    !value.provider ||
    !("workflowId" in value) ||
    !isId(value.workflowId) ||
    !("ref" in value) ||
    typeof value.ref !== "string" ||
    !value.ref ||
    !("commit" in value) ||
    typeof value.commit !== "string" ||
    !/^[a-f0-9]{40}$/u.test(value.commit) ||
    !("correlationId" in value) ||
    typeof value.correlationId !== "string" ||
    !value.correlationId ||
    !("dispatchedAt" in value) ||
    !isId(value.dispatchedAt)
  )
    throw new Error("The recorded delete dispatch evidence is invalid.");
  let workflowDigests: Record<string, string> | undefined;
  if ("workflowDigests" in value) {
    const raw = value.workflowDigests;
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw new Error("The recorded delete workflow digests are invalid.");
    workflowDigests = {};
    for (const [file, digest] of Object.entries(raw)) {
      if (
        !/^(delete-application|delete-azure|delete-aws)\.yml$/u.test(file) ||
        typeof digest !== "string" ||
        !/^[a-f0-9]{64}$/u.test(digest)
      )
        throw new Error("The recorded delete workflow digests are invalid.");
      workflowDigests[file] = digest;
    }
    if (
      !workflowDigests["delete-application.yml"] ||
      !workflowDigests[`delete-${value.provider}.yml`]
    )
      throw new Error("The recorded delete workflow chain is incomplete.");
  }
  return {
    account: value.account,
    accountId: value.accountId,
    environment: value.environment,
    application: value.application,
    deploymentId: value.deploymentId,
    sourceRunId: value.sourceRunId,
    sourceRunAttempt: value.sourceRunAttempt,
    provider: value.provider,
    workflowId: value.workflowId,
    ref: value.ref,
    commit: value.commit,
    ...(workflowDigests ? { workflowDigests } : {}),
    correlationId: value.correlationId,
    dispatchedAt: value.dispatchedAt
  };
}

export function createDeploymentMutationClaims(
  directory: string
): DeploymentMutationClaims {
  function open(key: string): DatabaseSync {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = `${createHash("sha256").update(key).digest("hex")}.sqlite`;
    const db = new DatabaseSync(join(directory, file), { timeout: 100 });
    try {
      db.exec(`
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS deployment_claims (
          target TEXT PRIMARY KEY NOT NULL,
          token TEXT NOT NULL,
          intent TEXT NOT NULL,
          receipt INTEGER
        ) STRICT;
      `);
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  function access<T>(key: string, work: (db: DatabaseSync) => T): T {
    const db = open(key);
    try {
      return work(db);
    } finally {
      db.close();
    }
  }

  function requireOwner(changes: number | bigint) {
    if (changes !== 1)
      throw new Error("The deployment mutation no longer owns its claim.");
  }

  function lockFreeTarget(key: string) {
    let db: DatabaseSync | undefined;
    try {
      db = open(key);
      db.exec("BEGIN IMMEDIATE");
      if (
        db
          .prepare("SELECT token FROM deployment_claims WHERE target = ?")
          .get(key)
      ) {
        db.close();
        return null;
      }
      return db;
    } catch (error) {
      db?.close();
      // SQLITE_BUSY means a different connection owns the per-target write lock.
      if (
        error &&
        typeof error === "object" &&
        "errcode" in error &&
        error.errcode === 5
      )
        return null;
      throw error;
    }
  }

  return {
    prepareDelete(target) {
      const key = targetKey(target);
      const db = lockFreeTarget(key);
      if (!db) return null;
      let held = true;
      const close = () => {
        if (!held) return;
        held = false;
        db.close();
      };
      return {
        recordSend(intent) {
          if (!held)
            throw new Error("The delete no longer owns its preparation lock.");
          const json = JSON.stringify(intent);
          parseIntent(json);
          if (
            intent.environment.toLowerCase() !==
            target.environment.toLowerCase()
          )
            throw new Error(
              "The delete send intent does not match the reserved environment."
            );
          const token = randomUUID();
          db.prepare(
            "INSERT INTO deployment_claims (target, token, intent) VALUES (?, ?, ?)"
          ).run(key, token, json);
          // A crash before this commit rolls back preparation. Automatic release
          // after it requires positive run evidence or a definitive no-send result.
          db.exec("COMMIT");
          close();
          return Object.freeze({ key, token });
        },
        close
      };
    },
    acquireTransient(target) {
      const db = lockFreeTarget(targetKey(target));
      if (!db) return null;
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        db.close();
      };
    },
    pendingDelete(target) {
      const key = targetKey(target);
      return access(key, (db) => {
        const row = db
          .prepare(
            "SELECT token, intent, receipt FROM deployment_claims WHERE target = ?"
          )
          .get(key);
        if (!row) return null;
        if (
          typeof row.token !== "string" ||
          typeof row.intent !== "string" ||
          (row.receipt !== null && !isId(row.receipt))
        )
          throw new Error("The recorded deployment mutation claim is invalid.");
        return {
          claim: { key, token: row.token },
          intent: parseIntent(row.intent),
          receipt: row.receipt
        };
      });
    },
    recordReceipt({ key, token }, runId) {
      if (!isId(runId))
        throw new Error("The delete dispatch receipt is invalid.");
      access(key, (db) =>
        requireOwner(
          db
            .prepare(
              "UPDATE deployment_claims SET receipt = ? WHERE target = ? AND token = ? AND receipt IS NULL"
            )
            .run(runId, key, token).changes
        )
      );
    },
    releaseRejected({ key, token }) {
      access(key, (db) =>
        requireOwner(
          db
            .prepare(
              "DELETE FROM deployment_claims WHERE target = ? AND token = ? AND receipt IS NULL"
            )
            .run(key, token).changes
        )
      );
    },
    settleDelete({ claim: { key, token }, receipt }) {
      return access(
        key,
        (db) =>
          db
            .prepare(
              "DELETE FROM deployment_claims WHERE target = ? AND token = ? AND receipt IS ?"
            )
            .run(key, token, receipt).changes === 1
      );
    },
    abandonUnconfirmedDelete(
      { claim: { key, token }, intent, receipt },
      operator
    ) {
      if (receipt !== null) return false;
      return access(key, (db) => {
        db.exec("BEGIN IMMEDIATE");
        db.exec(`
          CREATE TABLE IF NOT EXISTS delete_abandonment_audit (
            token TEXT PRIMARY KEY NOT NULL,
            target TEXT NOT NULL,
            correlation TEXT NOT NULL,
            operator_id INTEGER NOT NULL,
            operator_login TEXT NOT NULL,
            abandoned_at INTEGER NOT NULL
          ) STRICT;
        `);
        const inserted = db
          .prepare(
            `
          INSERT INTO delete_abandonment_audit
            (token, target, correlation, operator_id, operator_login, abandoned_at)
          SELECT token, target, ?, ?, ?, ?
            FROM deployment_claims WHERE target = ? AND token = ? AND receipt IS NULL
        `
          )
          .run(
            intent.correlationId,
            operator.accountId,
            operator.login,
            operator.at,
            key,
            token
          );
        if (inserted.changes !== 1) return false;
        requireOwner(
          db
            .prepare(
              "DELETE FROM deployment_claims WHERE target = ? AND token = ? AND receipt IS NULL"
            )
            .run(key, token).changes
        );
        db.exec("COMMIT");
        return true;
      });
    }
  };
}
