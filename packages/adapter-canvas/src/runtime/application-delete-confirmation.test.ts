import { expect, it, vi } from "vitest";
import { createApplicationDeleteConfirmation } from "./application-delete-confirmation.js";

const forceApproval: Parameters<
  ReturnType<typeof createApplicationDeleteConfirmation>
>[0] = {
  kind: "force",
  approvalId: "force",
  requestId: "request",
  correlationId: "dep-fixture",
  accountId: 1,
  repositoryId: 2,
  login: "operator",
  target: { repo: "fixture/demo", environment: "dev", application: "app" },
  identity: {
    deploymentId: "3",
    runId: 4,
    runAttempt: 1,
    runUrl: "https://github.com/fixture/demo/actions/runs/4",
    provider: "azure",
    forceProof: { artifactId: 5, digest: "a".repeat(64) }
  },
  workflow: { ref: "fixture-ref", commit: "b".repeat(40), id: 6 }
};

it("does not prompt to force delete without the exact conflict details", async () => {
  const elicit = vi.fn();
  const confirm = createApplicationDeleteConfirmation({
    supportsElicitation: () => true,
    elicit
  });

  await expect(
    confirm(forceApproval, new AbortController().signal)
  ).rejects.toThrow("Force approval requires exact conflict evidence.");
  expect(elicit).not.toHaveBeenCalled();
});

it.each([
  [true, [], "Cleanup inventory is unavailable."],
  [false, ["fixture-resource"], "Potential leftover: fixture-resource"]
] as const)(
  "shows the cleanup risk on a previously forced delete (inventory unavailable: %s)",
  async (cleanupInventoryUnavailable, leftovers, expected) => {
    const elicit = vi.fn(async () => ({
      action: "accept",
      content: { approve: true }
    }));
    const confirm = createApplicationDeleteConfirmation({
      supportsElicitation: () => true,
      elicit
    });
    await expect(
      confirm(
        {
          ...forceApproval,
          conflict: {
            resourceState: "Updating",
            cleanupInventoryUnavailable,
            unrecoverableDeployments: [...leftovers],
            previouslyForced: true,
            warning: "Force deletion can leave resources behind."
          }
        },
        new AbortController().signal
      )
    ).resolves.toEqual({ approvalId: "force", approved: true });
    expect(elicit).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(`prior force: yes\n${expected}`)
      })
    );
  }
);
