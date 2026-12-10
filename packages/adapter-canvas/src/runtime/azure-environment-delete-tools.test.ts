import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeploymentMutationClaims } from "@radius-project/adapter-shared";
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
  environment: "preview",
  environmentId: 9,
  accountId: 17,
  login: "operator"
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
    > => ({ kind: "unavailable" })
  );
  const handlers = createAzureEnvironmentDeleteHandlers({
    authorize: async () => target,
    lookup
  });
  await expect(handlers.status(request)).resolves.toEqual({
    kind: "unavailable"
  });
  expect(lookup).toHaveBeenCalledWith({ ...target, operationId: "op" });
});

it("reports unresolved and settled evidence from the real journal without exposing it", async () => {
  const root = mkdtempSync(join(tmpdir(), "radius-offline-delete-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const claims = createDeploymentMutationClaims(root);
  const result = claims.reserveAzureDelete({
    ...target,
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
  });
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
