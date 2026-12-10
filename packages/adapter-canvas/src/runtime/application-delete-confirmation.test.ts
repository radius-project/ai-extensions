import { expect, it, vi } from "vitest";
import { createApplicationDeleteConfirmation } from "./application-delete-confirmation.js";

type Confirmation = ReturnType<typeof createApplicationDeleteConfirmation>;
type Elicit = Parameters<
  typeof createApplicationDeleteConfirmation
>[0]["elicit"];

const request = {
  approvalId: "ordinary-approval",
  requestId: "request",
  correlationId: "correlation",
  kind: "delete",
  accountId: 20,
  login: "octocat",
  repositoryId: 40,
  target: { repo: "owner/repo", environment: "test", application: "app" },
  identity: {
    deploymentId: "100",
    runId: 200,
    runAttempt: 1,
    runUrl: "https://github.com/owner/repo/actions/runs/200",
    provider: "azure"
  },
  workflow: { ref: "immutable-tag", commit: "a".repeat(40), id: 300 }
} satisfies Parameters<Confirmation>[0];

it("shows the bound target and returns an explicit approval for that decision only", async () => {
  const elicit = vi.fn<Elicit>().mockResolvedValue({
    action: "accept",
    content: { approve: true }
  });
  const confirm = createApplicationDeleteConfirmation({
    supportsElicitation: () => true,
    elicit
  });
  const signal = new AbortController().signal;
  await expect(confirm(request, signal)).resolves.toEqual({
    approvalId: request.approvalId,
    approved: true
  });
  const forceRequest = {
    ...request,
    kind: "force",
    approvalId: "force-approval",
    identity: {
      ...request.identity,
      forceProof: { artifactId: 400, digest: "b".repeat(64) }
    }
  } satisfies Parameters<Confirmation>[0];
  await expect(confirm(forceRequest, signal)).resolves.toEqual({
    approvalId: forceRequest.approvalId,
    approved: true
  });
  const [ordinary, force] = elicit.mock.calls.map(([params]) => params.message);
  expect(ordinary).toContain("GitHub account: octocat (20)");
  expect(ordinary).toContain("Repository: owner/repo (40)");
  expect(ordinary).toContain(
    "Environment: test; application: app; provider: azure"
  );
  expect(ordinary).toContain("Deployment: 100; run: 200; attempt: 1");
  expect(ordinary).toContain(
    `Tag: immutable-tag; commit: ${request.workflow.commit}; workflow ID: 300`
  );
  expect(ordinary).not.toContain("Conflict artifact");
  expect(force).toContain("Approve force deletion?");
  expect(force).toContain(
    `Conflict artifact: 400; digest: ${forceRequest.identity.forceProof.digest}`
  );
});

it.each<Awaited<ReturnType<Elicit>>>([
  { action: "cancel" },
  { action: "decline" },
  { action: "accept" },
  { action: "accept", content: { approve: false } },
  { action: "accept", content: { approve: "true" } }
])("does not grant approval for %j", async (response) => {
  const confirm = createApplicationDeleteConfirmation({
    supportsElicitation: () => true,
    elicit: async () => response
  });
  await expect(confirm(request, new AbortController().signal)).resolves.toEqual(
    {
      approvalId: request.approvalId,
      approved: false
    }
  );
});

it("refuses unsupported and unproven force approvals before opening a dialog", async () => {
  const elicit = vi.fn<Elicit>();
  const signal = new AbortController().signal;
  await expect(
    createApplicationDeleteConfirmation({
      supportsElicitation: () => false,
      elicit
    })(request, signal)
  ).rejects.toThrow("Trusted host approval is unavailable");
  await expect(
    createApplicationDeleteConfirmation({
      supportsElicitation: () => true,
      elicit
    })({ ...request, kind: "force" }, signal)
  ).rejects.toThrow("requires exact conflict evidence");
  expect(elicit).not.toHaveBeenCalled();
});

it("does not accept an affirmative response after cancellation", async () => {
  const abort = new AbortController();
  const elicit = vi.fn<Elicit>(async () => {
    abort.abort();
    return { action: "accept", content: { approve: true } };
  });
  const confirm = createApplicationDeleteConfirmation({
    supportsElicitation: () => true,
    elicit
  });
  await expect(confirm(request, abort.signal)).rejects.toThrow();
  await expect(confirm(request, abort.signal)).rejects.toThrow();
  expect(elicit).toHaveBeenCalledTimes(1);
});
