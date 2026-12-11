import type { DeploymentMutationClaims } from "@radius-project/adapter-shared";
import type {
  DeletionOperation,
  EnvironmentDeletionPorts
} from "./environment-deletion.js";

type Claim = DeploymentMutationClaims["reserveLegacyAzureDelete"];
type ClaimPorts = Pick<
  EnvironmentDeletionPorts,
  | "readRepositoryId"
  | "deleteRadiusEnvironment"
  | "runAz"
  | "deleteGitHubEnvironment"
  | "deleteStatePackage"
>;

export async function runWithLegacyAzureEnvironmentClaim<
  Ports extends ClaimPorts
>(
  operation: DeletionOperation,
  ports: Ports,
  reserve: Claim,
  run: (ports: Ports) => Promise<void>
): Promise<void> {
  const { repo, environment } = operation;
  const repoId = operation.request?.repoId;
  if (
    !repo ||
    !environment ||
    !Number.isSafeInteger(repoId) ||
    typeof repoId !== "number" ||
    repoId < 1 ||
    repoId !== (await ports.readRepositoryId(repo))
  ) {
    throw new Error(
      "The numeric legacy Azure deletion target could not be verified."
    );
  }
  const claim = reserve(
    { host: "github.com", repositoryId: repoId, environment },
    operation.operationId
  );
  if (!claim)
    throw new Error(
      "An unresolved mutation owns this Azure target. Inspect the exact operation before retrying."
    );
  let possibleEffect = false;
  async function mutate<T>(effect: () => Promise<T>) {
    possibleEffect = true;
    return effect();
  }
  try {
    await run({
      ...ports,
      deleteRadiusEnvironment: (...args) =>
        mutate(() => ports.deleteRadiusEnvironment(...args)),
      runAz: (...args) => mutate(() => ports.runAz(...args)),
      deleteGitHubEnvironment: (...args) =>
        mutate(() => ports.deleteGitHubEnvironment(...args)),
      deleteStatePackage: (...args) =>
        mutate(() => ports.deleteStatePackage(...args))
    });
  } finally {
    if (!possibleEffect || operation.state === "succeeded") claim.settle();
  }
}
