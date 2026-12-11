import { expect, it, vi } from "vitest";
import {
  createGuardedAzureDeleteCanvas,
  guardedAzureDeleteLocator
} from "./guarded-azure-delete-canvas.js";

const request = {
  repo: "octo/todo",
  environment: "preview",
  provider: "azure",
  guardedAzureDelete: true
};
const operation = {
  kind: "delete",
  operationId: "visible",
  repo: request.repo,
  environment: request.environment
};

function fixture() {
  const unexpected = vi.fn(() => {
    throw new Error("An unreadable locator must not reach the journal.");
  });
  const canvas = createGuardedAzureDeleteCanvas({
    admission: "enabled",
    status: unexpected,
    start: unexpected,
    retry: unexpected,
    recover: unexpected,
    inspectTarget: unexpected
  });
  return { canvas, unexpected };
}

it("uses the same exact-operation locator after it moves to the persisted recovery payload", () => {
  const locator = {
    kind: "guarded",
    request: {
      repo: operation.repo,
      environment: operation.environment,
      operationId: operation.operationId
    }
  };
  expect(guardedAzureDeleteLocator({ ...operation, request })).toEqual(locator);
  expect(
    guardedAzureDeleteLocator({ ...operation, deleteRecovery: request })
  ).toEqual(locator);
});

it.each([
  [
    "the recovery payload names a different repository",
    {
      ...operation,
      request,
      deleteRecovery: { ...request, repo: "octo/other" }
    }
  ],
  [
    "the recovery payload names a different environment",
    {
      ...operation,
      request,
      deleteRecovery: { ...request, environment: "other" }
    }
  ],
  [
    "the operation lacks a visible ID",
    { ...operation, request, operationId: "" }
  ],
  [
    "the marked operation has the wrong provider",
    { ...operation, request: { ...request, provider: "aws" } }
  ],
  [
    "the marker was decoded as unreadable",
    { ...operation, request: { ...request, guardedAzureDelete: "unreadable" } }
  ]
] as const)("fails closed when %s", async (_, saved) => {
  const { canvas, unexpected } = fixture();
  await expect(canvas.status(saved)).resolves.toMatchObject({
    kind: "unavailable",
    guidance: expect.stringContaining("do not retry in legacy Radius")
  });
  await expect(canvas.execute("recover", saved)).resolves.toMatchObject({
    kind: "unavailable"
  });
  expect(unexpected).not.toHaveBeenCalled();
});

it("leaves an unmarked legacy operation with its existing status reader", async () => {
  const { canvas, unexpected } = fixture();
  await expect(canvas.status(operation)).resolves.toBeNull();
  expect(unexpected).not.toHaveBeenCalled();
});
