import { createHash } from "node:crypto";
import type {
  AzureDeleteCleanupStage,
  AzureDeleteReservation
} from "@radius-project/adapter-shared";
import { DEFAULT_STATE_ARCHIVE } from "@radius-project/core";
import { bindAzureEnvironmentCleanup } from "./azure-environment-delete-journal.js";
import {
  reclaimAzureEnvironmentCredentials,
  type EnvironmentDeletionPorts
} from "./environment-deletion.js";

type BoundCleanup = ReturnType<typeof bindAzureEnvironmentCleanup>;
type CredentialPorts = Parameters<typeof reclaimAzureEnvironmentCredentials>[1];

interface GuardedCleanupPorts
  extends
    CredentialPorts,
    Pick<
      EnvironmentDeletionPorts,
      "withCredentialProvenanceLock" | "clearEnvironmentCredentialProvenance"
    > {
  assertEnvironment(
    reservation: Readonly<AzureDeleteReservation>
  ): Promise<void>;
  stateRegistryForEnvironment(repo: string, environment: string): string;
  bindCleanup(reservation: Readonly<AzureDeleteReservation>): BoundCleanup;
  assertCurrent(): void;
}

export function createGuardedAzureEnvironmentCleanup(
  ports: GuardedCleanupPorts
) {
  return async (
    reservation: Readonly<AzureDeleteReservation>,
    stage: AzureDeleteCleanupStage
  ) => {
    const {
      repository: repo,
      repositoryId: repoId,
      environment,
      clientId,
      tenantId
    } = reservation;
    const target = { repo, environment };
    ports.assertCurrent();
    let outcome: string;
    switch (stage) {
      case "credential":
        outcome = await ports.withCredentialProvenanceLock(async () => {
          await ports.assertEnvironment(reservation);
          const result = await reclaimAzureEnvironmentCredentials(
            { ...target, repoId, clientId, tenantId },
            {
              ...ports,
              runAz: (args) => {
                ports.assertCurrent();
                return ports.runAz(args);
              },
              removeCredentialProvenance: (appId, credentialId) => {
                ports.assertCurrent();
                return ports.removeCredentialProvenance(appId, credentialId);
              }
            },
            () => {}
          );
          if (result.state === "failed") throw new Error(result.message);
          if (!result.retirementReady)
            throw new Error(
              "Federated credential ownership is unresolved. The GitHub environment was kept."
            );
          return result.state;
        });
        break;
      case "environment":
        outcome = await ports.withCredentialProvenanceLock(async () => {
          const cleanup = ports.bindCleanup(reservation);
          const result = await cleanup.deleteGitHubEnvironment(
            target,
            async () => {
              const verified = await reclaimAzureEnvironmentCredentials(
                { ...target, repoId, clientId, tenantId },
                ports,
                () => {},
                "verify-retired"
              );
              if (verified.state === "failed")
                throw new Error(verified.message);
              if (!verified.retirementReady)
                throw new Error(
                  "Federated credential ownership changed after cleanup. The GitHub environment was kept."
                );
            }
          );
          if (result.outcome === "failed")
            throw new Error(
              result.detail ||
                "GitHub did not confirm the environment deletion."
            );
          await cleanup.assertEnvironmentAbsent(repo, environment);
          ports.assertCurrent();
          await ports.clearEnvironmentCredentialProvenance(repoId, environment);
          return result.outcome;
        });
        break;
      case "package":
        if (
          ports.stateRegistryForEnvironment(repo, environment) !==
            reservation.registry ||
          reservation.archive !== DEFAULT_STATE_ARCHIVE
        ) {
          throw new Error(
            "The confirmed archive is not the environment's dedicated state package."
          );
        }
        outcome = await ports
          .bindCleanup(reservation)
          .deleteStatePackage(target);
        break;
    }
    return {
      evidenceDigest: createHash("sha256")
        .update(
          JSON.stringify([
            reservation.operationId,
            repoId,
            reservation.environmentId,
            stage,
            outcome
          ])
        )
        .digest("hex")
    };
  };
}
