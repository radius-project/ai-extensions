import { describe, expect, it, vi } from "vitest";
import type { RadiusEnvDeletionOutcome } from "@radius-project/core";
import { holdMutationDuringEnvironmentDeletion } from "./environment-deletion-mutation.js";
import type { EnvironmentDeletionPorts } from "./environment-deletion.js";

type DeleteRadiusEnvironment =
  EnvironmentDeletionPorts["deleteRadiusEnvironment"];
import { createTestMutationClaims } from "../../../test/support/server/mutation-claims.js";

const target = { repo: "octo/shop", environment: "dev" };
const input = { ...target, provider: "aws" };
const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

describe("environment deletion mutation claim", () => {
  it("stops before the workflow when a deploy holds the environment", async () => {
    const mutations = createTestMutationClaims();
    const deploy = await mutations.reserveDeploymentMutation(target);
    const deleteRadiusEnvironment = vi.fn<DeleteRadiusEnvironment>();
    const ports = holdMutationDuringEnvironmentDeletion(
      { deleteRadiusEnvironment, errorMessage },
      mutations.reserveDeploymentMutation
    );

    expect(await ports.deleteRadiusEnvironment(input)).toEqual({
      outcome: "failed",
      detail:
        "A deploy or delete run is still in progress in this environment. The environment was not deleted. Try again after the run finishes."
    });
    expect(deleteRadiusEnvironment).not.toHaveBeenCalled();
    deploy?.();
  });

  it("refuses a deploy while the workflow runs and frees the environment after it", async () => {
    const mutations = createTestMutationClaims();
    const heartbeat = vi.fn();
    let finish: (outcome: RadiusEnvDeletionOutcome) => void = () => {};
    const deleteRadiusEnvironment = vi.fn<DeleteRadiusEnvironment>(
      () =>
        new Promise<RadiusEnvDeletionOutcome>((resolve) => {
          finish = resolve;
        })
    );
    const ports = holdMutationDuringEnvironmentDeletion(
      { deleteRadiusEnvironment, errorMessage },
      mutations.reserveDeploymentMutation
    );

    const running = ports.deleteRadiusEnvironment(input, heartbeat);
    await vi.waitFor(() => expect(deleteRadiusEnvironment).toHaveBeenCalled());
    expect(deleteRadiusEnvironment).toHaveBeenCalledWith(input, heartbeat);
    expect(await mutations.reserveDeploymentMutation(target)).toBeNull();
    // Another environment in the same repository is not blocked.
    const other = await mutations.reserveDeploymentMutation({
      ...target,
      environment: "prod"
    });
    expect(other).toBeTypeOf("function");
    other?.();

    finish({ outcome: "apps_present", detail: "Still deployed." });
    expect(await running).toEqual({
      outcome: "apps_present",
      detail: "Still deployed."
    });
    const deploy = await mutations.reserveDeploymentMutation(target);
    expect(deploy).toBeTypeOf("function");
    deploy?.();
  });

  it("frees the environment when the workflow step throws", async () => {
    const mutations = createTestMutationClaims();
    const failure = new Error("dispatch failed");
    const ports = holdMutationDuringEnvironmentDeletion(
      {
        deleteRadiusEnvironment: vi.fn<DeleteRadiusEnvironment>(async () => {
          throw failure;
        }),
        errorMessage
      },
      mutations.reserveDeploymentMutation
    );

    await expect(ports.deleteRadiusEnvironment(input)).rejects.toBe(failure);
    const deploy = await mutations.reserveDeploymentMutation(target);
    expect(deploy).toBeTypeOf("function");
    deploy?.();
  });

  it("fails closed when the claim cannot be checked", async () => {
    const deleteRadiusEnvironment = vi.fn<DeleteRadiusEnvironment>();
    const ports = holdMutationDuringEnvironmentDeletion(
      { deleteRadiusEnvironment, errorMessage },
      async () => {
        throw new Error("GitHub repository read failed");
      }
    );

    expect(await ports.deleteRadiusEnvironment(input)).toEqual({
      outcome: "failed",
      detail:
        "Could not check whether a deploy or delete is in progress in this environment (GitHub repository read failed). The environment was not deleted. Retry the deletion."
    });
    expect(deleteRadiusEnvironment).not.toHaveBeenCalled();
  });
});
