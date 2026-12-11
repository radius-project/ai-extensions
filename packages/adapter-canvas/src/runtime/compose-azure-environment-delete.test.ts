import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeploymentMutationClaims } from "@radius-project/adapter-shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { composeAzureEnvironmentDelete } from "./compose-azure-environment-delete.js";

type Ports = Extract<
  Parameters<typeof composeAzureEnvironmentDelete>[0],
  { archiveEvidence: "exact-run"; admission: "enabled" }
>;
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
const binding = {
  ...account,
  environment: request.environment,
  repository: request.repo,
  environmentId: 9,
  tenantId: "tenant",
  clientId: "client",
  subscriptionId: "subscription",
  resourceGroup: "group",
  cluster: "cluster",
  registry: "example.test",
  archive: "octo/todo/preview",
  workflowId: 11,
  workflowRevision: "a".repeat(40),
  workflowChainDigest: "b".repeat(64)
};

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "radius-delete-compose-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const unexpected = () => {
    throw new Error("Unexpected provider call");
  };
  const ports = {
    claims: createDeploymentMutationClaims(root),
    authorize: async () => account,
    identifyReservation: vi.fn<Ports["identifyReservation"]>(
      async () => binding
    ),
    approve: vi.fn<Ports["approve"]>(async () => false),
    revalidate: unexpected,
    send: unexpected,
    findRun: unexpected,
    observeRun: unexpected,
    cleanup: unexpected,
    archiveEvidence: "exact-run",
    admission: "enabled"
  } satisfies Ports;
  return ports;
}

it.each([
  ["disabled", "exact-run", "provider-contract-unverified"],
  ["enabled", "unavailable", "archive-evidence-unavailable"]
] as const)(
  "does not resolve a new reservation when admission is %s and evidence is %s",
  async (admission, archiveEvidence, reason) => {
    const ports = fixture();
    const handlers = composeAzureEnvironmentDelete({
      ...ports,
      admission,
      archiveEvidence
    });
    await expect(handlers.start(request)).resolves.toEqual({
      kind: "blocked",
      reason
    });
    await expect(handlers.status(request)).resolves.toEqual({
      kind: "not-found"
    });
    expect(ports.identifyReservation).not.toHaveBeenCalled();
    expect(ports.approve).not.toHaveBeenCalled();
  }
);

it("uses the mapped reservation for explicit retry without rediscovering its target", async () => {
  const ports = fixture();
  const handlers = composeAzureEnvironmentDelete(ports);
  await expect(handlers.retry(request)).resolves.toEqual({ kind: "not-found" });
  await expect(handlers.start(request)).resolves.toEqual({
    kind: "settled-nonexecution"
  });
  await expect(handlers.start(request)).resolves.toEqual({
    kind: "operation-id-consumed"
  });
  await expect(handlers.retry(request)).resolves.toEqual({
    kind: "settled-nonexecution"
  });
  await expect(handlers.status(request)).resolves.toEqual({
    kind: "settled-nonexecution"
  });
  expect(ports.identifyReservation).toHaveBeenCalledTimes(1);
  const attempts = ports.approve.mock.calls.map(
    ([reservation]) => reservation.operationId
  );
  expect(new Set(attempts).size).toBe(2);
});

it("keeps an existing possible send read-only with respect to dispatch when admission is off", async () => {
  const ports = fixture();
  const reservation = { ...binding, operationId: "old-attempt" };
  const result = ports.claims.reserveAzureDelete(reservation, {
    visibleOperationId: request.operationId
  });
  if (result.kind !== "acquired") throw new Error("Expected reservation");
  try {
    result.owner.record({
      kind: "possible-send",
      correlationId: "correlation"
    });
  } finally {
    result.owner.close();
  }
  const findRun = vi.fn<Ports["findRun"]>(async () => null);
  const handlers = composeAzureEnvironmentDelete({
    ...ports,
    admission: "disabled",
    findRun
  });
  await expect(handlers.retry(request)).resolves.toEqual({
    kind: "unresolved",
    phase: "send"
  });
  expect(findRun).toHaveBeenCalledExactlyOnceWith(reservation, "correlation");
  expect(ports.approve).not.toHaveBeenCalled();
});

it("reports an owned attempt as already reserved and never requests another approval", async () => {
  const ports = fixture();
  const result = ports.claims.reserveAzureDelete(
    { ...binding, operationId: "active-attempt" },
    { visibleOperationId: request.operationId }
  );
  if (result.kind !== "acquired") throw new Error("Expected reservation");
  try {
    const handlers = composeAzureEnvironmentDelete(ports);
    await expect(handlers.start(request)).resolves.toEqual({
      kind: "already-reserved"
    });
    await expect(handlers.retry(request)).resolves.toEqual({ kind: "busy" });
    expect(ports.identifyReservation).not.toHaveBeenCalled();
    expect(ports.approve).not.toHaveBeenCalled();
  } finally {
    try {
      result.owner.settleUnsent();
    } finally {
      result.owner.close();
    }
  }
});

it("does not turn disabled recovery of proven nonexecution into a successor", async () => {
  const ports = fixture();
  const enabled = composeAzureEnvironmentDelete(ports);
  await expect(enabled.start(request)).resolves.toEqual({
    kind: "settled-nonexecution"
  });
  const disabled = composeAzureEnvironmentDelete({
    ...ports,
    admission: "disabled"
  });
  await expect(disabled.recover(request)).resolves.toEqual({
    kind: "settled-nonexecution"
  });
  await expect(disabled.retry(request)).resolves.toEqual({
    kind: "blocked",
    reason: "provider-contract-unverified"
  });
  expect(ports.approve).toHaveBeenCalledTimes(1);
});

it("keeps a received run pending without cleanup when production lacks the archive producer", async () => {
  const ports = fixture();
  const result = ports.claims.reserveAzureDelete(
    { ...binding, operationId: "old-attempt" },
    { visibleOperationId: request.operationId }
  );
  if (result.kind !== "acquired") throw new Error("Expected reservation");
  try {
    result.owner.record({
      kind: "possible-send",
      correlationId: "correlation"
    });
    result.owner.record({ kind: "receipt", runId: 42, attempt: 1 });
  } finally {
    result.owner.close();
  }
  const handlers = composeAzureEnvironmentDelete({
    ...ports,
    admission: "disabled",
    archiveEvidence: "unavailable"
  });
  await expect(handlers.retry(request)).resolves.toEqual({
    kind: "unresolved",
    phase: "save"
  });
  await expect(handlers.status(request)).resolves.toEqual({
    kind: "active",
    phase: "awaiting-save-evidence"
  });
  expect(ports.claims.acquireTransient(binding)).toBeNull();
});

it("discovers an orphaned journal by authorized target without recovering it", async () => {
  const ports = fixture();
  const acquired = ports.claims.reserveAzureDelete(
    { ...binding, operationId: "orphan-attempt" },
    { visibleOperationId: request.operationId }
  );
  if (acquired.kind !== "acquired") throw new Error("Expected reservation");
  acquired.owner.close();
  const target = { repo: request.repo, environment: request.environment };
  const handlers = composeAzureEnvironmentDelete({
    ...ports,
    admission: "disabled",
    archiveEvidence: "unavailable"
  });
  await expect(handlers.inspectTarget(target)).resolves.toMatchObject({
    kind: "active",
    operationId: request.operationId
  });
  await expect(handlers.status(request)).resolves.toEqual({
    kind: "active",
    phase: "reserved"
  });
  const otherAccount = composeAzureEnvironmentDelete({
    ...ports,
    authorize: async () => ({ ...account, accountId: 18 })
  });
  await expect(otherAccount.inspectTarget(target)).resolves.toEqual({
    kind: "not-found"
  });
  expect(ports.approve).not.toHaveBeenCalled();
});
