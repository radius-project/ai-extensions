import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createDeploymentMutationClaims,
  type AzureDeleteReservation
} from "@radius-project/adapter-shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { createAzureEnvironmentDeleteHandlers } from "../../runtime/azure-environment-delete-tools.js";
import { createGuardedAzureEnvironmentDelete } from "./guarded-azure-environment-delete.js";

const request = {
  repo: "octo/todo",
  environment: "preview",
  operationId: "visible"
};
const account = {
  host: "github.com",
  repositoryId: 7,
  accountId: 17,
  login: "operator"
};
const reservation: AzureDeleteReservation = {
  ...account,
  environment: request.environment,
  environmentId: 9,
  operationId: "attempt-1",
  repository: request.repo,
  tenantId: "tenant",
  clientId: "client",
  subscriptionId: "subscription",
  resourceGroup: "group",
  cluster: "cluster",
  registry: "ghcr.io",
  archive: "octo/todo/preview",
  workflowId: 11,
  workflowRevision: "a".repeat(40),
  workflowChainDigest: "b".repeat(64)
};
const receipt = { runId: 42, attempt: 1 } as const;
const evidenceDigest = "d".repeat(64);
const start = {
  kind: "start",
  visibleOperationId: request.operationId
} as const;
const recover = { ...start, kind: "recover" } as const;

type Ports = Extract<
  Parameters<typeof createGuardedAzureEnvironmentDelete>[0],
  { archiveEvidence: "exact-run" }
>;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "radius-guarded-delete-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const claims = createDeploymentMutationClaims(root);
  const ports = {
    claims,
    archiveEvidence: "exact-run" as const,
    approve: vi.fn<Ports["approve"]>(async () => true),
    revalidate: vi.fn<Ports["revalidate"]>(async () => {}),
    send: vi.fn<Ports["send"]>(async () => ({ kind: "accepted", receipt })),
    findRun: vi.fn<Ports["findRun"]>(async () => null),
    observeRun: vi.fn<Ports["observeRun"]>(async (attempt, correlationId) => ({
      kind: "saved",
      receipt,
      operationId: attempt.operationId,
      correlationId,
      workflowChainDigest: attempt.workflowChainDigest,
      archive: attempt.archive,
      registry: attempt.registry,
      manifestDigest: "c".repeat(64)
    })),
    cleanup: vi.fn<Ports["cleanup"]>(async () => ({ evidenceDigest }))
  };
  const status = (operationId = request.operationId) =>
    claims.lookupAzureDeleteOperation({
      ...account,
      operationId,
      environment: request.environment
    });
  return {
    root,
    claims,
    ports,
    execute: createGuardedAzureEnvironmentDelete(ports),
    status
  };
}

it("keeps the visible operation stable and requires a fresh approved attempt after nonexecution", async () => {
  const { claims, ports, execute, status } = fixture();
  ports.approve.mockResolvedValueOnce(false);
  const successor = { ...reservation, operationId: "attempt-2" };
  const resolve = vi
    .fn()
    .mockResolvedValueOnce({ kind: "start", reservation })
    .mockResolvedValueOnce({
      kind: "start",
      reservation: successor,
      previousAttemptId: reservation.operationId
    });
  const handlers = createAzureEnvironmentDeleteHandlers({
    authorize: async () => account,
    lookupOperation: claims.lookupAzureDeleteOperation,
    guarded: { resolve, execute }
  });
  await expect(handlers.start(request)).resolves.toEqual({
    kind: "settled-nonexecution"
  });
  expect(ports.send).not.toHaveBeenCalled();
  expect(status()).toEqual({ kind: "settled-nonexecution" });
  await expect(execute(successor, start)).resolves.toEqual({
    kind: "operation-binding-mismatch"
  });
  await expect(handlers.retry(request)).resolves.toEqual({ kind: "completed" });
  await expect(handlers.status(request)).resolves.toEqual({
    kind: "completed"
  });
  expect(ports.approve.mock.calls).toEqual([[reservation], [successor]]);
  expect(ports.send).toHaveBeenCalledExactlyOnceWith(
    successor,
    expect.any(String)
  );
  expect(
    claims.lookupAzureDelete({
      ...account,
      operationId: reservation.operationId,
      environment: request.environment
    })
  ).toEqual({ kind: "settled-nonexecution" });
  await expect(
    execute(
      { ...reservation, operationId: "attempt-3" },
      {
        ...start,
        previousAttemptId: successor.operationId
      }
    )
  ).resolves.toEqual({ kind: "operation-binding-mismatch" });
});

it("settles a pre-intent revalidation failure and never starts it on recovery", async () => {
  const { ports, execute, status } = fixture();
  ports.revalidate.mockRejectedValueOnce(new Error("workflow drift"));
  await expect(execute(reservation, start)).rejects.toThrow("workflow drift");
  expect(status()).toEqual({ kind: "settled-nonexecution" });
  await expect(execute(reservation, recover)).resolves.toEqual({
    kind: "missing"
  });

  expect(ports.approve).toHaveBeenCalledTimes(1);
  expect(ports.send).not.toHaveBeenCalled();
  expect(status()).toEqual({ kind: "settled-nonexecution" });
});

function archiveWriteFailure(root: string) {
  const file = readdirSync(root).find((name) => name.endsWith(".sqlite"));
  if (!file) throw new Error("Missing test journal");
  const path = join(root, file);
  function executeSql(sql: string) {
    const db = new DatabaseSync(path);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  }
  executeSql(`
    CREATE TRIGGER refuse_archive BEFORE INSERT ON azure_delete_completion
    BEGIN SELECT RAISE(ABORT, 'archive write refused'); END
  `);
  return () => executeSql("DROP TRIGGER refuse_archive");
}

it("reports both failures when a pre-send refusal cannot be durably settled", async () => {
  const { root, ports, execute, status } = fixture();
  let restore: () => void = () => {
    throw new Error("Expected archive failure to be installed");
  };
  ports.revalidate.mockImplementationOnce(async () => {
    restore = archiveWriteFailure(root);
    throw new Error("workflow drift");
  });
  await expect(execute(reservation, start)).rejects.toMatchObject({
    message: expect.stringContaining("reservation could not be settled"),
    errors: [
      expect.objectContaining({ message: "workflow drift" }),
      expect.objectContaining({
        message: expect.stringContaining("archive write refused")
      })
    ]
  });
  expect(status()).toEqual({ kind: "active", phase: "reserved" });
  expect(ports.send).not.toHaveBeenCalled();
  restore();
  await expect(execute(reservation, recover)).resolves.toEqual({
    kind: "settled-nonexecution"
  });
  expect(ports.send).not.toHaveBeenCalled();
});

it("retains intent and never resends if the definitive dispatch refusal could not be archived", async () => {
  const { root, claims, ports, execute, status } = fixture();
  let restore: () => void = () => {
    throw new Error("Expected archive failure to be installed");
  };
  ports.send.mockImplementationOnce(async () => {
    restore = archiveWriteFailure(root);
    return { kind: "rejected", evidenceDigest };
  });
  await expect(execute(reservation, start)).rejects.toThrow(
    "archive write refused"
  );
  expect(status()).toEqual({ kind: "active", phase: "send-unconfirmed" });
  restore();
  await expect(execute(reservation, recover)).resolves.toEqual({
    kind: "unresolved",
    phase: "send"
  });
  expect(ports.send).toHaveBeenCalledTimes(1);
  expect(ports.cleanup).not.toHaveBeenCalled();
  expect(claims.acquireTransient(reservation)).toBeNull();
});

it("blocks a fresh operation before approval or SQLite reservation without the archive producer", async () => {
  const { ports, status } = fixture();
  const execute = createGuardedAzureEnvironmentDelete({
    ...ports,
    archiveEvidence: "unavailable"
  });
  await expect(execute(reservation, start)).resolves.toEqual({
    kind: "blocked",
    reason: "archive-evidence-unavailable"
  });
  expect(status()).toEqual({ kind: "not-found" });
  expect(ports.approve).not.toHaveBeenCalled();
  expect(ports.send).not.toHaveBeenCalled();
});

it("keeps a mismatched account out of SQLite even if a resolver returns a reservation", async () => {
  const { claims, ports, execute, status } = fixture();
  const handlers = createAzureEnvironmentDeleteHandlers({
    authorize: async () => account,
    lookupOperation: claims.lookupAzureDeleteOperation,
    guarded: {
      resolve: async () => ({
        kind: "start",
        reservation: { ...reservation, accountId: 99 }
      }),
      execute
    }
  });
  await expect(handlers.start()).resolves.toEqual({ kind: "invalid-target" });
  await expect(handlers.start(request)).resolves.toEqual({
    kind: "unauthorized"
  });
  expect(status()).toEqual({ kind: "not-found" });
  expect(ports.approve).not.toHaveBeenCalled();
});

it("retains a lost send under the original attempt until an exact receipt can be found", async () => {
  const { ports, execute, status } = fixture();
  ports.send.mockImplementationOnce(async () => {
    expect(status()).toEqual({ kind: "active", phase: "send-unconfirmed" });
    await expect(execute(reservation, recover)).resolves.toEqual({
      kind: "busy"
    });
    throw new Error("transport lost after intent");
  });
  await expect(execute(reservation, start)).rejects.toThrow("transport lost");
  await expect(execute(reservation, recover)).resolves.toEqual({
    kind: "unresolved",
    phase: "send"
  });
  expect(ports.cleanup).not.toHaveBeenCalled();
  await expect(
    execute(
      { ...reservation, operationId: "attempt-2" },
      {
        ...start,
        previousAttemptId: reservation.operationId
      }
    )
  ).resolves.toEqual({ kind: "reservation-mismatch" });
  ports.findRun.mockResolvedValueOnce(receipt);
  await expect(execute(reservation, recover)).resolves.toEqual({
    kind: "completed"
  });
  expect(ports.send).toHaveBeenCalledTimes(1);
  expect(ports.findRun.mock.calls[0]).toEqual(ports.send.mock.calls[0]);
});

it("does not convert receipt or stale archive evidence into permission to clean up", async () => {
  const { ports, execute, status } = fixture();
  ports.observeRun.mockResolvedValueOnce({ kind: "unresolved" });
  await expect(execute(reservation, start)).resolves.toEqual({
    kind: "unresolved",
    phase: "save"
  });
  ports.observeRun.mockResolvedValueOnce({
    kind: "permanent-nonexecution",
    receipt: { ...receipt, runId: 41 },
    evidenceDigest
  });
  await expect(execute(reservation, recover)).rejects.toThrow("different run");
  ports.observeRun.mockResolvedValueOnce({
    kind: "saved",
    receipt,
    operationId: "older-attempt",
    correlationId: ports.send.mock.calls[0][1],
    workflowChainDigest: reservation.workflowChainDigest,
    archive: reservation.archive,
    registry: reservation.registry,
    manifestDigest: evidenceDigest
  });
  await expect(execute(reservation, recover)).rejects.toThrow(
    "reserved attempt"
  );
  expect(status()).toEqual({ kind: "active", phase: "awaiting-save-evidence" });
  expect(ports.cleanup).not.toHaveBeenCalled();
});

it("does not allow another send when a refusal cannot be recorded", async () => {
  const { ports, execute, status } = fixture();
  ports.send.mockResolvedValueOnce({
    kind: "rejected",
    evidenceDigest: "invalid-proof"
  });
  await expect(execute(reservation, start)).rejects.toThrow(
    "without matching nonexecution evidence"
  );
  expect(status()).toEqual({ kind: "active", phase: "send-unconfirmed" });
  await expect(execute(reservation, recover)).resolves.toEqual({
    kind: "unresolved",
    phase: "send"
  });
  expect(ports.send).toHaveBeenCalledTimes(1);
});

it("allows retry after exact permanent nonexecution but refuses environment replacement", async () => {
  const { ports, execute, status } = fixture();
  ports.observeRun.mockResolvedValueOnce({
    kind: "permanent-nonexecution",
    receipt,
    evidenceDigest
  });
  await expect(execute(reservation, start)).resolves.toEqual({
    kind: "settled-nonexecution"
  });
  expect(status()).toEqual({ kind: "settled-nonexecution" });
  expect(ports.cleanup).not.toHaveBeenCalled();
  await expect(
    execute(
      { ...reservation, environmentId: 99, operationId: "attempt-2" },
      { ...start, previousAttemptId: reservation.operationId }
    )
  ).resolves.toEqual({ kind: "operation-binding-mismatch" });
  expect(ports.approve).toHaveBeenCalledTimes(1);
});

it.each(["credential", "environment", "package"] as const)(
  "reconciles an interrupted %s effect before proceeding",
  async (interrupted) => {
    const { root, claims, ports, execute, status } = fixture();
    ports.cleanup.mockImplementation(async (_reservation, stage, recovery) => {
      if (stage === interrupted && !recovery) return null;
      return { evidenceDigest };
    });
    await expect(execute(reservation, start)).resolves.toEqual({
      kind: "unresolved",
      phase: interrupted
    });
    expect(status()).toEqual({ kind: "active", phase: "cleanup-unfinished" });
    expect(claims.acquireTransient(reservation)).toBeNull();
    const restarted = createGuardedAzureEnvironmentDelete({
      ...ports,
      claims: createDeploymentMutationClaims(root)
    });
    await expect(restarted(reservation, recover)).resolves.toEqual({
      kind: "completed"
    });
    const calls = ports.cleanup.mock.calls.map(([, stage, recovery]) => [
      stage,
      recovery
    ]);
    const order = ["credential", "environment", "package"];
    expect(
      calls.filter(([, recovery]) => !recovery).map(([stage]) => stage)
    ).toEqual(order);
    expect(calls.filter(([, recovery]) => recovery)).toEqual([
      [interrupted, true]
    ]);
    expect(ports.observeRun).toHaveBeenCalledTimes(1);
    expect(ports.send).toHaveBeenCalledTimes(1);
  }
);
