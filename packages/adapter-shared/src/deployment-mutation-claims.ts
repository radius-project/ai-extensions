import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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

export interface AzureDeleteReservation extends DeploymentMutationTarget {
  repository: string;
  environmentId: number;
  operationId: string;
  accountId: number;
  login: string;
  tenantId: string;
  clientId: string;
  subscriptionId: string;
  resourceGroup: string;
  cluster: string;
  registry: string;
  archive: string;
  workflowId: number;
  workflowRevision: string;
  workflowChainDigest: string;
}

type CleanupStage = "credential" | "environment" | "package";

export type AzureDeleteEvent =
  | { kind: "possible-send"; correlationId: string }
  | { kind: "receipt"; runId: number; attempt: 1 }
  | { kind: "state-saved"; manifestDigest: string }
  | { kind: "cleanup-intent"; stage: CleanupStage }
  | { kind: "cleanup-settled"; stage: CleanupStage; evidenceDigest: string };

export interface AzureDeleteJournal {
  kind: "azure-environment-delete";
  version: 1;
  reservation: AzureDeleteReservation;
  events: readonly AzureDeleteEvent[];
}

type AzureDeleteNonexecution =
  | { kind: "send-rejected"; correlationId: string; evidenceDigest: string }
  | {
      kind: "not-executed";
      runId: number;
      attempt: 1;
      evidenceDigest: string;
    };

interface AzureDeleteLookup extends DeploymentMutationTarget {
  operationId: string;
  accountId: number;
  login: string;
}

type AzureDeleteStatus =
  | {
      kind: "active";
      phase:
        | "reserved"
        | "send-unconfirmed"
        | "awaiting-save-evidence"
        | "cleanup-unfinished";
    }
  | { kind: "completed" | "settled-nonexecution" }
  | { kind: "not-found" | "different-operation" | "application-delete-claim" }
  | { kind: "unavailable"; reason?: "storage-busy" };

interface AzureDeleteOwner {
  record(event: AzureDeleteEvent): void;
  discardUnsent(): void;
  /** The caller must verify the original send or run evidence before settling. */
  settleNonexecution(disposition: AzureDeleteNonexecution): void;
  complete(): void;
  /** Call in finally after all owned work has settled. */
  close(): void;
}

type AzureDeleteAcquisition =
  | { kind: "acquired"; owner: AzureDeleteOwner }
  | { kind: "busy" }
  | { kind: "missing" }
  | { kind: "application-delete" }
  | { kind: "reservation-mismatch" }
  | { kind: "already-reserved" }
  | { kind: "operation-id-consumed" };

export interface DeploymentMutationClaims {
  prepareDelete(target: DeploymentMutationTarget): {
    recordSend(intent: DeleteSendIntent): DeploymentMutationClaim;
    close(): void;
  } | null;
  acquireTransient(target: DeploymentMutationTarget): (() => void) | null;
  pendingDelete(target: DeploymentMutationTarget): PendingDelete | null;
  lookupPendingDelete(target: DeploymentMutationTarget): PendingDelete | null;
  recordReceipt(claim: DeploymentMutationClaim, runId: number): void;
  releaseRejected(claim: DeploymentMutationClaim): void;
  settleDelete(pending: PendingDelete): boolean;
  abandonUnconfirmedDelete(
    pending: PendingDelete,
    operator: { accountId: number; login: string; at: number }
  ): boolean;
  /**
   * After checking active claims, refuse IDs archived for this target.
   * Both completion and nonexecution consume an ID; discarding an unsent
   * reservation does not. Consumption does not prove deletion succeeded.
   */
  reserveAzureDelete(
    reservation: AzureDeleteReservation
  ): AzureDeleteAcquisition;
  /** A missing active claim does not distinguish an archived ID from an unused one. */
  resumeAzureDelete(
    reservation: AzureDeleteReservation
  ): AzureDeleteAcquisition;
  readAzureDelete(target: DeploymentMutationTarget): AzureDeleteJournal | null;
  /** Does not create or migrate the database or modify rows. SQLite may create WAL sidecars. */
  lookupAzureDelete(input: AzureDeleteLookup): AzureDeleteStatus;
}

const azureKind = "azure-environment-delete";
const azureGenerationPrefix = "azure:";
const azureGenerationPattern =
  /^azure:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const cleanupOrder = ["credential", "environment", "package"] as const;
const azureTextFields = [
  "host",
  "repository",
  "environment",
  "operationId",
  "login",
  "tenantId",
  "clientId",
  "subscriptionId",
  "resourceGroup",
  "cluster",
  "registry",
  "archive",
  "workflowRevision",
  "workflowChainDigest"
] as const;
const azureIdFields = [
  "repositoryId",
  "environmentId",
  "accountId",
  "workflowId"
] as const;

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function digest(value: unknown, length: 40 | 64): boolean {
  return (
    typeof value === "string" &&
    value.length === length &&
    /^[a-f0-9]+$/u.test(value)
  );
}

function isAzureReservation(value: unknown): value is AzureDeleteReservation {
  return (
    object(value) &&
    azureTextFields.every((field) => text(value[field])) &&
    azureIdFields.every((field) => isId(value[field])) &&
    digest(value.workflowRevision, 40) &&
    digest(value.workflowChainDigest, 64)
  );
}

function sameAzureReservation(
  a: AzureDeleteReservation,
  b: AzureDeleteReservation
): boolean {
  return (
    targetKey(a) === targetKey(b) &&
    azureTextFields.every(
      (field) =>
        field === "host" || field === "environment" || a[field] === b[field]
    ) &&
    azureIdFields.every((field) => a[field] === b[field])
  );
}

function copyAzureReservation(
  value: AzureDeleteReservation
): AzureDeleteReservation {
  const {
    host,
    repositoryId,
    environment,
    repository,
    environmentId,
    operationId,
    accountId,
    login,
    tenantId,
    clientId,
    subscriptionId,
    resourceGroup,
    cluster,
    registry,
    archive,
    workflowId,
    workflowRevision,
    workflowChainDigest
  } = value;
  return {
    host,
    repositoryId,
    environment,
    repository,
    environmentId,
    operationId,
    accountId,
    login,
    tenantId,
    clientId,
    subscriptionId,
    resourceGroup,
    cluster,
    registry,
    archive,
    workflowId,
    workflowRevision,
    workflowChainDigest
  };
}

function validAzureEvent(
  event: unknown,
  index: number
): event is AzureDeleteEvent {
  if (!object(event)) return false;
  const size = Object.keys(event).length;
  switch (index) {
    case 0:
      return (
        size === 2 &&
        event.kind === "possible-send" &&
        text(event.correlationId)
      );
    case 1:
      return (
        size === 3 &&
        event.kind === "receipt" &&
        isId(event.runId) &&
        event.attempt === 1
      );
    case 2:
      return (
        size === 2 &&
        event.kind === "state-saved" &&
        digest(event.manifestDigest, 64)
      );
    default: {
      const stage = cleanupOrder[Math.floor((index - 3) / 2)];
      return (
        stage !== undefined &&
        event.stage === stage &&
        (index % 2 === 1 ?
          size === 2 && event.kind === "cleanup-intent"
        : size === 3 &&
          event.kind === "cleanup-settled" &&
          digest(event.evidenceDigest, 64))
      );
    }
  }
}

function readAzureJournal(value: unknown, key: string): AzureDeleteJournal {
  if (
    !object(value) ||
    value.kind !== azureKind ||
    value.version !== 1 ||
    !isAzureReservation(value.reservation) ||
    targetKey(value.reservation) !== key ||
    !Array.isArray(value.events) ||
    !value.events.every(validAzureEvent)
  ) {
    throw new Error(
      "The Azure environment deletion journal is invalid or unsupported."
    );
  }

  return {
    kind: azureKind,
    version: 1,
    reservation: copyAzureReservation(value.reservation),
    events: value.events
  };
}

function matchesNonexecution(
  disposition: unknown,
  events: readonly AzureDeleteEvent[]
): boolean {
  if (!object(disposition) || !digest(disposition.evidenceDigest, 64))
    return false;
  const [send, receipt] = events;
  if (disposition.kind === "send-rejected")
    return (
      send?.kind === "possible-send" &&
      events.length === 1 &&
      send.correlationId === disposition.correlationId
    );
  return (
    disposition.kind === "not-executed" &&
    receipt?.kind === "receipt" &&
    events.length === 2 &&
    receipt.runId === disposition.runId &&
    receipt.attempt === disposition.attempt
  );
}

function matchesAzureLookup(
  reservation: AzureDeleteReservation,
  input: AzureDeleteLookup
): boolean {
  return (
    reservation.operationId === input.operationId &&
    reservation.accountId === input.accountId
  );
}

function isBusy(error: unknown): boolean {
  return object(error) && error.errcode === 5;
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
  const filename = (key: string) =>
    join(directory, `${createHash("sha256").update(key).digest("hex")}.sqlite`);

  function open(key: string): DatabaseSync {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(filename(key), { timeout: 100 });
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

  function openReadOnly(key: string) {
    const file = filename(key);
    if (!lstatSync(file, { throwIfNoEntry: false })) {
      // Windows can report ENOENT rather than ENOTDIR below a regular file.
      // Only a missing journal under a usable directory means no claim.
      let parent = resolve(directory);
      while (!lstatSync(parent, { throwIfNoEntry: false })) {
        const next = dirname(parent);
        if (next === parent)
          throw new Error(`Storage is unavailable: ${parent}`);
        parent = next;
      }
      if (!statSync(parent).isDirectory())
        throw new Error(`Not a storage directory: ${parent}`);
      return null;
    }
    return new DatabaseSync(file, { readOnly: true, timeout: 100 });
  }

  function readPendingDelete(
    db: DatabaseSync,
    key: string
  ): PendingDelete | null {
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
    if (row.token.startsWith(azureGenerationPrefix))
      throw new Error(
        "An Azure environment deletion owns this target. Application-delete recovery cannot clear this claim."
      );
    return {
      claim: { key, token: row.token },
      intent: parseIntent(row.intent),
      receipt: row.receipt
    };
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
      if (isBusy(error)) return null;
      throw error;
    }
  }

  function azureOwner(
    reservation: AzureDeleteReservation,
    resume: boolean
  ): AzureDeleteAcquisition {
    if (!isAzureReservation(reservation))
      throw new Error(
        "Cannot identify the Azure environment deletion reservation."
      );
    const key = targetKey(reservation);
    const generation = `${azureGenerationPrefix}${randomUUID()}`;
    let current: AzureDeleteJournal = {
      kind: azureKind,
      version: 1,
      reservation: copyAzureReservation(reservation),
      events: []
    };
    let json = JSON.stringify(current);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    // This separate SQLite lock stays held across awaits and journal commits.
    // Never unlink the lock file; independent processes must lock the same inode.
    const lock = new DatabaseSync(`${filename(key)}.azure-owner`, {
      timeout: 100
    });
    let held = false;
    const close = () => {
      if (!held) return;
      held = false;
      lock.close();
    };
    try {
      lock.exec("BEGIN IMMEDIATE");
      held = true;
    } catch (error) {
      lock.close();
      if (isBusy(error)) return { kind: "busy" };
      throw error;
    }

    let acquired = false;
    try {
      const kind = access(key, (db) => {
        db.exec("BEGIN IMMEDIATE");
        const row = db
          .prepare(
            "SELECT token, intent, receipt FROM deployment_claims WHERE target = ?"
          )
          .get(key);
        if (row) {
          if (typeof row.intent !== "string" || typeof row.token !== "string")
            throw new Error(
              "The recorded deployment mutation claim is invalid."
            );
          if (!row.token.startsWith(azureGenerationPrefix)) {
            parseIntent(row.intent);
            return "application-delete";
          }
          const prior = readAzureJournal(JSON.parse(row.intent), key);
          if (row.receipt !== null)
            throw new Error(
              "The recorded Azure environment deletion claim is invalid."
            );
          if (!sameAzureReservation(prior.reservation, reservation))
            return "reservation-mismatch";
          if (!resume) return "already-reserved";
          current = prior;
          json = row.intent;
          requireOwner(
            db
              .prepare(
                "UPDATE deployment_claims SET token = ? WHERE target = ? AND token = ?"
              )
              .run(generation, key, row.token).changes
          );
        } else {
          if (resume) return "missing";
          db.exec(`CREATE TABLE IF NOT EXISTS azure_delete_completion (
            operation_id TEXT PRIMARY KEY NOT NULL,
            generation TEXT NOT NULL,
            journal TEXT NOT NULL
          ) STRICT;`);
          if (
            db
              .prepare(
                "SELECT operation_id FROM azure_delete_completion WHERE operation_id = ?"
              )
              .get(reservation.operationId)
          )
            return "operation-id-consumed";
          // Older deploy readers refuse any row. Older application-delete
          // readers cannot parse this as a legacy send intent or obtain its token.
          db.prepare(
            "INSERT INTO deployment_claims (target, token, intent) VALUES (?, ?, ?)"
          ).run(key, generation, json);
        }
        db.exec("COMMIT");
        return "acquired";
      });
      if (kind !== "acquired") return { kind };
      acquired = true;
    } catch (error) {
      if (isBusy(error)) return { kind: "busy" };
      throw error;
    } finally {
      if (!acquired) close();
    }

    function assertHeld() {
      if (!held)
        throw new Error(
          "The Azure environment deletion no longer owns its journal."
        );
    }

    function finish(audit: string | null) {
      access(key, (db) => {
        db.exec("BEGIN IMMEDIATE");
        if (audit !== null) {
          db.prepare(
            "INSERT INTO azure_delete_completion (operation_id, generation, journal) VALUES (?, ?, ?)"
          ).run(current.reservation.operationId, generation, audit);
        }
        requireOwner(
          db
            .prepare(
              "DELETE FROM deployment_claims WHERE target = ? AND token = ? AND intent = ? AND receipt IS NULL"
            )
            .run(key, generation, json).changes
        );
        db.exec("COMMIT");
      });
      close();
    }

    const owner: AzureDeleteOwner = {
      record(event) {
        assertHeld();
        const index = current.events.length;
        if (
          !validAzureEvent(event, index) ||
          (resume && event.kind === "possible-send")
        )
          throw new Error(
            "The Azure environment deletion journal does not permit this transition."
          );
        const next = { ...current, events: [...current.events, { ...event }] };
        const encoded = JSON.stringify(next);
        access(key, (db) =>
          requireOwner(
            db
              .prepare(
                "UPDATE deployment_claims SET intent = ? WHERE target = ? AND token = ? AND intent = ? AND receipt IS NULL"
              )
              .run(encoded, key, generation, json).changes
          )
        );
        json = encoded;
        current = next;
      },
      discardUnsent() {
        assertHeld();
        if (current.events.length !== 0)
          throw new Error(
            "Cannot discard an Azure deletion after a possible send."
          );
        finish(null);
      },
      settleNonexecution(disposition) {
        assertHeld();
        if (
          (resume && disposition.kind === "send-rejected") ||
          !matchesNonexecution(disposition, current.events)
        )
          throw new Error(
            "Cannot settle Azure deletion without matching nonexecution evidence."
          );
        finish(JSON.stringify({ ...current, disposition }));
      },
      complete() {
        assertHeld();
        if (current.events.length !== 3 + 2 * cleanupOrder.length)
          throw new Error(
            "Cannot complete an Azure deletion without all cleanup evidence."
          );
        finish(json);
      },
      close
    };
    return { kind: "acquired", owner };
  }

  return {
    reserveAzureDelete: (reservation) => azureOwner(reservation, false),
    resumeAzureDelete: (reservation) => azureOwner(reservation, true),
    readAzureDelete(target) {
      const key = targetKey(target);
      const db = openReadOnly(key);
      if (!db) return null;
      try {
        const row = db
          .prepare(
            "SELECT token, intent, receipt FROM deployment_claims WHERE target = ?"
          )
          .get(key);
        if (!row) return null;
        if (typeof row.intent !== "string" || typeof row.token !== "string")
          throw new Error("The recorded deployment mutation claim is invalid.");
        if (!row.token.startsWith(azureGenerationPrefix)) {
          parseIntent(row.intent);
          return null;
        }
        const journal = readAzureJournal(JSON.parse(row.intent), key);
        if (row.receipt !== null)
          throw new Error(
            "The recorded Azure environment deletion claim is invalid."
          );
        return journal;
      } finally {
        db.close();
      }
    },
    lookupAzureDelete(input) {
      try {
        if (!isId(input.accountId)) return { kind: "unavailable" };
        const key = targetKey(input);
        const db = openReadOnly(key);
        if (!db) return { kind: "not-found" };
        try {
          db.exec("BEGIN");
          const completionTable = db
            .prepare(
              "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'azure_delete_completion'"
            )
            .get();
          const archived =
            completionTable &&
            db
              .prepare(
                "SELECT generation, journal FROM azure_delete_completion WHERE operation_id = ?"
              )
              .get(input.operationId);
          const active = db
            .prepare(
              "SELECT token, intent, receipt FROM deployment_claims WHERE target = ?"
            )
            .get(key);
          let activeJournal: AzureDeleteJournal | undefined;
          if (active) {
            if (
              typeof active.token !== "string" ||
              typeof active.intent !== "string" ||
              (active.receipt !== null && !isId(active.receipt))
            )
              return { kind: "unavailable" };
            if (active.token.startsWith(azureGenerationPrefix)) {
              if (
                !azureGenerationPattern.test(active.token) ||
                active.receipt !== null
              )
                return { kind: "unavailable" };
              activeJournal = readAzureJournal(JSON.parse(active.intent), key);
            } else {
              parseIntent(active.intent);
            }
          }
          if (archived) {
            if (
              typeof archived.generation !== "string" ||
              !azureGenerationPattern.test(archived.generation) ||
              typeof archived.journal !== "string" ||
              activeJournal?.reservation.operationId === input.operationId
            )
              return { kind: "unavailable" };
            const value: unknown = JSON.parse(archived.journal);
            const journal = readAzureJournal(value, key);
            if (journal.reservation.operationId !== input.operationId)
              return { kind: "unavailable" };
            if (!matchesAzureLookup(journal.reservation, input))
              return { kind: "different-operation" };
            if (object(value) && Object.hasOwn(value, "disposition"))
              return {
                kind:
                  matchesNonexecution(value.disposition, journal.events) ?
                    "settled-nonexecution"
                  : "unavailable"
              };
            return {
              kind:
                journal.events.length === 3 + 2 * cleanupOrder.length ?
                  "completed"
                : "unavailable"
            };
          }
          if (!active) return { kind: "not-found" };
          if (!activeJournal) return { kind: "application-delete-claim" };
          if (!matchesAzureLookup(activeJournal.reservation, input))
            return { kind: "different-operation" };
          return {
            kind: "active",
            phase:
              (
                [
                  "reserved",
                  "send-unconfirmed",
                  "awaiting-save-evidence"
                ] as const
              )[activeJournal.events.length] ?? "cleanup-unfinished"
          };
        } finally {
          db.close();
        }
      } catch (error) {
        return isBusy(error) ?
            { kind: "unavailable", reason: "storage-busy" }
          : { kind: "unavailable" };
      }
    },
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
      return access(key, (db) => readPendingDelete(db, key));
    },
    lookupPendingDelete(target) {
      const key = targetKey(target);
      const db = openReadOnly(key);
      if (!db) return null;
      try {
        return readPendingDelete(db, key);
      } finally {
        db.close();
      }
    },
    recordReceipt({ key, token }, runId) {
      requireOwner(token.startsWith(azureGenerationPrefix) ? 0 : 1);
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
      requireOwner(token.startsWith(azureGenerationPrefix) ? 0 : 1);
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
      if (token.startsWith(azureGenerationPrefix)) return false;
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
      if (receipt !== null || token.startsWith(azureGenerationPrefix))
        return false;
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
