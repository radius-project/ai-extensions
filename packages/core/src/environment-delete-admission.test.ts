import { describe, expect, it, vi } from "vitest";
import { admitEnvironmentDelete } from "./environment-delete-admission.js";
import type { DeploymentApplicationIdentity } from "./deployment-lookup-policy.js";

const input = { repo: "octo/app", environment: "dev", awsEnabled: false };
const target = {
  provider: "azure",
  clientId: "app",
  tenantId: "tenant",
  repoId: 42
};
const operation = { operationId: "delete-dev" };
const known = {
  state: "known",
  application: "app"
} satisfies DeploymentApplicationIdentity;

function ports() {
  const release = vi.fn();
  return {
    release,
    activeDeleteOperation: vi.fn<() => typeof operation | null>(() => null),
    reserveMutation: vi.fn<() => Promise<(() => void) | null>>(
      async () => release
    ),
    readActiveDeployment: vi.fn<
      () => Promise<{
        app: string;
        status: string;
        identity?: DeploymentApplicationIdentity;
      } | null>
    >(async () => null),
    discoverEnvironmentTarget: vi.fn(async () => target)
  };
}

describe("environment delete admission", () => {
  it("reports the existing operation before reading GitHub", async () => {
    const dependencies = ports();
    dependencies.activeDeleteOperation.mockReturnValue(operation);

    expect(await admitEnvironmentDelete(input, dependencies)).toEqual({
      kind: "duplicate",
      operation
    });
    expect(dependencies.reserveMutation).not.toHaveBeenCalled();
    expect(dependencies.readActiveDeployment).not.toHaveBeenCalled();
    expect(dependencies.discoverEnvironmentTarget).not.toHaveBeenCalled();
  });

  it("refuses while a deploy or delete holds the environment's mutation claim", async () => {
    const dependencies = ports();
    dependencies.reserveMutation.mockResolvedValue(null);

    expect(await admitEnvironmentDelete(input, dependencies)).toEqual({
      kind: "mutation-in-progress"
    });
    expect(dependencies.reserveMutation).toHaveBeenCalledWith(
      "octo/app",
      "dev"
    );
    expect(dependencies.readActiveDeployment).not.toHaveBeenCalled();
    expect(dependencies.discoverEnvironmentTarget).not.toHaveBeenCalled();
  });

  it("fails closed when the mutation claim cannot be checked", async () => {
    const dependencies = ports();
    const error = new Error("Repository read failed");
    dependencies.reserveMutation.mockRejectedValue(error);

    expect(await admitEnvironmentDelete(input, dependencies)).toEqual({
      kind: "mutation-unreadable",
      error
    });
    expect(dependencies.readActiveDeployment).not.toHaveBeenCalled();
  });

  it("holds the claim while it reads GitHub and releases it once admitted", async () => {
    const dependencies = ports();
    dependencies.readActiveDeployment.mockImplementation(async () => {
      expect(dependencies.release).not.toHaveBeenCalled();
      return null;
    });
    dependencies.discoverEnvironmentTarget.mockImplementation(async () => {
      expect(dependencies.release).not.toHaveBeenCalled();
      return target;
    });

    expect(await admitEnvironmentDelete(input, dependencies)).toMatchObject({
      kind: "admitted"
    });
    expect(dependencies.release).toHaveBeenCalledTimes(1);
  });

  it("refuses to discover a target when the active deployment read fails", async () => {
    const dependencies = ports();
    const error = new Error("Deployment read failed");
    dependencies.readActiveDeployment.mockRejectedValue(error);

    expect(await admitEnvironmentDelete(input, dependencies)).toEqual({
      kind: "deployment-unreadable",
      error
    });
    expect(dependencies.release).toHaveBeenCalledTimes(1);
    expect(dependencies.discoverEnvironmentTarget).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, false, undefined],
    [{ state: "unavailable", reason: "Ambiguous" }, false, "Ambiguous"],
    [
      { state: "pending", reason: "Still running", application: "app" },
      false,
      "A deploy or delete run is still in progress in this environment. The environment was not deleted. Try again after the run finishes."
    ],
    [
      { state: "unavailable", reason: "Unreadable", readFailed: true },
      true,
      "Unreadable"
    ]
  ] satisfies [
    DeploymentApplicationIdentity | undefined,
    boolean,
    string | undefined
  ][])(
    "refuses to guess an unavailable application identity (%j)",
    async (identity, readFailed, reason) => {
      const dependencies = ports();
      dependencies.readActiveDeployment.mockResolvedValue({
        identity,
        app: "app",
        status: "active"
      });

      expect(await admitEnvironmentDelete(input, dependencies)).toEqual({
        kind: "identity-unavailable",
        readFailed,
        reason
      });
      expect(dependencies.discoverEnvironmentTarget).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["active", "deployed"],
    ["deleting", "deleting"],
    ["delete-failed", "delete-failed"]
  ])("refuses an identified deployment in %s state", async (status, state) => {
    const dependencies = ports();
    dependencies.readActiveDeployment.mockResolvedValue({
      identity: known,
      app: "app",
      status
    });

    expect(await admitEnvironmentDelete(input, dependencies)).toEqual({
      kind: "app-deployed",
      app: "app",
      state
    });
    expect(dependencies.discoverEnvironmentTarget).not.toHaveBeenCalled();
    expect(dependencies.release).toHaveBeenCalledTimes(1);
  });

  it("refuses when the target cannot be read", async () => {
    const dependencies = ports();
    const error = new Error("Environment read failed");
    dependencies.discoverEnvironmentTarget.mockRejectedValue(error);

    expect(await admitEnvironmentDelete(input, dependencies)).toEqual({
      kind: "target-unreadable",
      error
    });
    expect(dependencies.release).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["azure", false, false, true],
    ["aws", false, false, false],
    ["aws", true, false, true],
    ["gcp", true, false, false],
    ["gcp", false, true, true],
    ["unknown", true, true, false]
  ])(
    "admits %s with AWS enabled=%s and GCP enabled=%s only when supported",
    async (provider, awsEnabled, gcpEnabled, admitted) => {
      const dependencies = ports();
      const discovered = { ...target, provider };
      dependencies.discoverEnvironmentTarget.mockResolvedValue(discovered);
      const result = await admitEnvironmentDelete(
        { ...input, awsEnabled, gcpEnabled },
        dependencies
      );

      expect(result).toEqual(
        admitted ?
          { kind: "admitted", provider, target: discovered }
        : { kind: "provider-unsupported", provider }
      );
      expect(dependencies.readActiveDeployment).toHaveBeenCalledWith(
        "octo/app",
        "dev"
      );
      expect(dependencies.discoverEnvironmentTarget).toHaveBeenCalledWith(
        "octo/app",
        "dev"
      );
    }
  );

  it.each([
    ["fabrikam", true, true],
    ["fabrikam", false, false],
    ["", true, false]
  ])(
    "admits the plugin cloud %j with plugin clouds enabled=%s: %s",
    async (provider, pluginCloudsEnabled, admitted) => {
      const dependencies = ports();
      dependencies.discoverEnvironmentTarget.mockResolvedValue({
        ...target,
        provider
      });
      expect(
        await admitEnvironmentDelete(
          { ...input, pluginCloudsEnabled },
          dependencies
        )
      ).toMatchObject({
        kind: admitted ? "admitted" : "provider-unsupported",
        provider
      });
    }
  );
});
