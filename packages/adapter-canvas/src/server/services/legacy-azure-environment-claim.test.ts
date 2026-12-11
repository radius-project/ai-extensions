import { expect, it, vi } from "vitest";
import { runWithLegacyAzureEnvironmentClaim } from "./legacy-azure-environment-claim.js";

type Ports = Parameters<typeof runWithLegacyAzureEnvironmentClaim>[1];
type Operation = Parameters<typeof runWithLegacyAzureEnvironmentClaim>[0];

function fixture() {
  const unexpected = () => {
    throw new Error("Unexpected teardown effect");
  };
  const ports: Ports = {
    readRepositoryId: async () => 11,
    deleteRadiusEnvironment: vi.fn<Ports["deleteRadiusEnvironment"]>(
      async () => ({ outcome: "failed" })
    ),
    runAz: unexpected,
    deleteGitHubEnvironment: unexpected,
    deleteStatePackage: unexpected
  };
  const operation: Operation = {
    operationId: "legacy",
    repo: "octo/todo",
    environment: "preview",
    request: { repoId: 11 },
    stages: [],
    steps: []
  };
  const settle = vi.fn();
  const reserve = vi.fn<
    Parameters<typeof runWithLegacyAzureEnvironmentClaim>[2]
  >(() => ({ settle }));
  return { ports, operation, settle, reserve };
}

it("refuses a conflicting claim before any legacy effect", async () => {
  const { operation, ports, reserve, settle } = fixture();
  reserve.mockReturnValue(null);
  const run = vi.fn();
  await expect(
    runWithLegacyAzureEnvironmentClaim(operation, ports, reserve, run)
  ).rejects.toThrow("unresolved mutation");
  expect(reserve).toHaveBeenCalledWith(
    { host: "github.com", repositoryId: 11, environment: "preview" },
    "legacy"
  );
  expect(run).not.toHaveBeenCalled();
  expect(settle).not.toHaveBeenCalled();
});

it("refuses to claim a replacement repository", async () => {
  const { operation, ports, reserve } = fixture();
  await expect(
    runWithLegacyAzureEnvironmentClaim(
      operation,
      {
        ...ports,
        readRepositoryId: async () => 12
      },
      reserve,
      vi.fn()
    )
  ).rejects.toThrow("could not be verified");
  expect(reserve).not.toHaveBeenCalled();
});

it.each(["credential", "environment", "package"] as const)(
  "retains the claim when a legacy partial attempt reaches %s cleanup and fails",
  async (stage) => {
    const { operation, ports, reserve, settle } = fixture();
    const fail = vi.fn(async () => {
      throw new Error("Cleanup outcome unknown");
    });
    const cleanupPorts: Ports = {
      ...ports,
      runAz: fail,
      deleteGitHubEnvironment: fail,
      deleteStatePackage: fail
    };
    const target = { repo: "octo/todo", environment: "preview" };
    await expect(
      runWithLegacyAzureEnvironmentClaim(
        operation,
        cleanupPorts,
        reserve,
        async (owned) => {
          if (stage === "credential") await owned.runAz(["ad", "app"]);
          else if (stage === "environment")
            await owned.deleteGitHubEnvironment(target);
          else await owned.deleteStatePackage(target);
        }
      )
    ).rejects.toThrow("Cleanup outcome unknown");
    expect(fail).toHaveBeenCalledTimes(1);
    expect(settle).not.toHaveBeenCalled();
  }
);

it.each([
  ["unsent", undefined, "failed", 1],
  ["partial", undefined, "succeeded", 0],
  ["blocked", "blocked-by-apps", "action_required", 1],
  ["completed", "completed", "succeeded_with_warnings", 1]
] as const)(
  "releases the durable legacy claim only when safe: %s",
  async (scenario, outcome, state, settlements) => {
    const { operation, ports, reserve, settle } = fixture();
    await runWithLegacyAzureEnvironmentClaim(
      operation,
      ports,
      reserve,
      async (owned) => {
        if (scenario !== "unsent")
          await owned.deleteRadiusEnvironment({
            repo: "octo/todo",
            environment: "preview",
            provider: "azure"
          });
        operation.state = state;
        return outcome;
      }
    );
    expect(settle).toHaveBeenCalledTimes(settlements);
  }
);
