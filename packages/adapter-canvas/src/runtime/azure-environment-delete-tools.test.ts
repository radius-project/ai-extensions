import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDeploymentMutationClaims,
  type AzureDeleteReservation
} from "@radius-project/adapter-shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { createAzureEnvironmentDeleteHandlers } from "./azure-environment-delete-tools.js";

const request = {
  repo: "octo/todo",
  environment: "preview",
  operationId: "op"
};
const target = {
  host: "github.com",
  repositoryId: 7,
  accountId: 17,
  login: "operator"
};

const reservation: AzureDeleteReservation = {
  ...target,
  environment: request.environment,
  environmentId: 9,
  operationId: request.operationId,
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

it("blocks start and retry before authorization or journal access", () => {
  const root = mkdtempSync(join(tmpdir(), "radius-offline-delete-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const claims = createDeploymentMutationClaims(root);
  const authorize = vi.fn(async () => target);
  const lookup = vi.fn(claims.lookupAzureDelete);
  const handlers = createAzureEnvironmentDeleteHandlers({ authorize, lookup });
  for (const result of [handlers.start(), handlers.retry()]) {
    expect(result).toEqual({
      kind: "blocked",
      reason: "provider-contract-unverified"
    });
  }
  expect(authorize).not.toHaveBeenCalled();
  expect(lookup).not.toHaveBeenCalled();
  expect(readdirSync(root)).toEqual([]);
  return expect(handlers.status(request)).resolves.toEqual({
    kind: "not-found"
  });
});

it("rejects incomplete and unauthorized status requests before lookup", async () => {
  const authorize = vi.fn(async () => null);
  const lookup = vi.fn(() => {
    throw new Error("Unexpected journal access");
  });
  const handlers = createAzureEnvironmentDeleteHandlers({ authorize, lookup });
  await expect(
    handlers.status({ ...request, operationId: " " })
  ).resolves.toEqual({ kind: "invalid-target" });
  expect(authorize).not.toHaveBeenCalled();
  await expect(handlers.status(request)).resolves.toEqual({
    kind: "unauthorized"
  });
  expect(authorize).toHaveBeenCalledWith({
    repo: request.repo,
    environment: request.environment
  });
  expect(lookup).not.toHaveBeenCalled();
});

it("looks up only the identity verified by authorization", async () => {
  const lookup = vi.fn(
    (): ReturnType<
      ReturnType<typeof createDeploymentMutationClaims>["lookupAzureDelete"]
    > => ({ kind: "unavailable", reason: "storage-busy" })
  );
  const handlers = createAzureEnvironmentDeleteHandlers({
    authorize: async () => target,
    lookup
  });
  await expect(handlers.status(request)).resolves.toEqual({
    kind: "unavailable"
  });
  expect(lookup).toHaveBeenCalledWith({
    ...target,
    environment: request.environment,
    operationId: request.operationId
  });
});

it.each([{ host: "" }, { repositoryId: 0 }, { accountId: 0 }])(
  "reports unavailable without touching storage for invalid authorized identity %j",
  async (invalid) => {
    const root = mkdtempSync(join(tmpdir(), "radius-offline-delete-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const claims = createDeploymentMutationClaims(root);
    const handlers = createAzureEnvironmentDeleteHandlers({
      authorize: async () => ({ ...target, ...invalid }),
      lookup: claims.lookupAzureDelete
    });
    await expect(handlers.status(request)).resolves.toEqual({
      kind: "unavailable"
    });
    expect(readdirSync(root)).toEqual([]);
  }
);

it.each(["different-operation", "application-delete-claim"] as const)(
  "hides %s from exact-operation status",
  async (kind) => {
    const handlers = createAzureEnvironmentDeleteHandlers({
      authorize: async () => target,
      lookup: () => ({ kind })
    });
    await expect(handlers.status(request)).resolves.toEqual({
      kind: "not-found"
    });
  }
);

it("reports unresolved and settled evidence from the real journal without exposing it", async () => {
  const root = mkdtempSync(join(tmpdir(), "radius-offline-delete-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const claims = createDeploymentMutationClaims(root);
  const result = claims.reserveAzureDelete(reservation);
  if (result.kind !== "acquired") throw new Error("Expected owner");
  const { owner } = result;
  const handlers = createAzureEnvironmentDeleteHandlers({
    authorize: async () => target,
    lookup: claims.lookupAzureDelete
  });

  try {
    owner.record({ kind: "possible-send", correlationId: "test" });
    await expect(handlers.status(request)).resolves.toEqual({
      kind: "active",
      phase: "send-unconfirmed"
    });
    owner.settleNonexecution({
      kind: "send-rejected",
      correlationId: "test",
      evidenceDigest: "d".repeat(64)
    });
    await expect(handlers.status(request)).resolves.toEqual({
      kind: "settled-nonexecution"
    });
  } finally {
    owner.close();
  }
});

it("reports unfinished and completed cleanup without a live environment identity", async () => {
  const root = mkdtempSync(join(tmpdir(), "radius-offline-delete-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const claims = createDeploymentMutationClaims(root);
  const result = claims.reserveAzureDelete(reservation);
  if (result.kind !== "acquired") throw new Error("Expected owner");
  const { owner } = result;
  const handlers = createAzureEnvironmentDeleteHandlers({
    authorize: async () => target,
    lookup: claims.lookupAzureDelete
  });
  try {
    owner.record({ kind: "possible-send", correlationId: "test" });
    owner.record({ kind: "receipt", runId: 42, attempt: 1 });
    owner.record({ kind: "state-saved", manifestDigest: "c".repeat(64) });
    for (const stage of ["credential", "environment"] as const) {
      owner.record({ kind: "cleanup-intent", stage });
      owner.record({
        kind: "cleanup-settled",
        stage,
        evidenceDigest: "d".repeat(64)
      });
    }
    await expect(handlers.status(request)).resolves.toEqual({
      kind: "active",
      phase: "cleanup-unfinished"
    });
    owner.record({ kind: "cleanup-intent", stage: "package" });
    owner.record({
      kind: "cleanup-settled",
      stage: "package",
      evidenceDigest: "e".repeat(64)
    });
    owner.complete();
    const replacement = claims.reserveAzureDelete({
      ...reservation,
      environmentId: 10,
      operationId: "replacement"
    });
    if (replacement.kind !== "acquired") throw new Error("Expected new owner");
    try {
      await expect(handlers.status(request)).resolves.toEqual({
        kind: "completed"
      });
    } finally {
      replacement.owner.discardUnsent();
    }
  } finally {
    owner.close();
  }
});
