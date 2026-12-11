import { randomUUID } from "node:crypto";
import type {
  AzureDeleteReservation,
  DeploymentMutationClaims
} from "@radius-project/adapter-shared";
import { createGuardedAzureEnvironmentDelete } from "../server/services/guarded-azure-environment-delete.js";
import { createAzureEnvironmentDeleteHandlers } from "./azure-environment-delete-tools.js";

type HandlerPorts = Parameters<typeof createAzureEnvironmentDeleteHandlers>[0];
type CoordinatorPorts = Parameters<
  typeof createGuardedAzureEnvironmentDelete
>[0];
type Lookup = Parameters<
  DeploymentMutationClaims["resolveAzureDeleteOperation"]
>[0];

type AzureDeleteCompositionPorts = CoordinatorPorts & {
  claims: Pick<
    DeploymentMutationClaims,
    | "lookupAzureDeleteOperation"
    | "readAzureDelete"
    | "resolveAzureDeleteOperation"
    | "reserveAzureDelete"
    | "resumeAzureDelete"
  >;
  authorize: HandlerPorts["authorize"];
} & (
    | { admission: "disabled" }
    | {
        admission: "enabled";
        identifyReservation(
          target: Lookup & { repo: string }
        ): Promise<Omit<AzureDeleteReservation, "operationId"> | null>;
      }
  );

export function composeAzureEnvironmentDelete(
  ports: AzureDeleteCompositionPorts
) {
  const execute = createGuardedAzureEnvironmentDelete(ports);
  return createAzureEnvironmentDeleteHandlers({
    authorize: ports.authorize,
    lookupOperation: ports.claims.lookupAzureDeleteOperation,
    readActive: ports.claims.readAzureDelete,
    guarded: {
      async resolve(action, target) {
        const newAttemptBlock =
          ports.admission === "disabled" ? "provider-contract-unverified"
          : ports.archiveEvidence === "unavailable" ?
            "archive-evidence-unavailable"
          : null;
        if (action === "start" && newAttemptBlock)
          return { kind: "blocked", reason: newAttemptBlock };
        const current = ports.claims.resolveAzureDeleteOperation(target);
        switch (current.kind) {
          case "not-found": {
            if (action !== "start" || ports.admission !== "enabled")
              return null;
            const binding = await ports.identifyReservation(target);
            return binding ?
                {
                  kind: "start",
                  reservation: { ...binding, operationId: randomUUID() }
                }
              : null;
          }
          case "active":
            return { kind: "recover", reservation: current.reservation };
          case "settled-nonexecution":
            if (action === "recover") return { kind: "settled-nonexecution" };
            if (action !== "retry") return { kind: "operation-id-consumed" };
            if (newAttemptBlock)
              return { kind: "blocked", reason: newAttemptBlock };
            return {
              kind: "start",
              reservation: {
                ...current.reservation,
                operationId: randomUUID()
              },
              previousAttemptId: current.reservation.operationId
            };
          case "completed":
            return action === "recover" ?
                { kind: "completed" }
              : { kind: "operation-id-consumed" };
          case "application-delete-claim":
          case "legacy-environment-delete":
            return { kind: "busy" };
          case "different-operation":
            return null;
          case "unavailable":
            return { kind: "unavailable" };
        }
      },
      execute
    }
  });
}
