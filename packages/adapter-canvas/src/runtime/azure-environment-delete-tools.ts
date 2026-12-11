import type {
  AzureDeleteReservation,
  createDeploymentMutationClaims
} from "@radius-project/adapter-shared";
import type { createGuardedAzureEnvironmentDelete } from "../server/services/guarded-azure-environment-delete.js";

type Lookup = ReturnType<
  typeof createDeploymentMutationClaims
>["lookupAzureDeleteOperation"];
type ReadActive = ReturnType<
  typeof createDeploymentMutationClaims
>["readAzureDelete"];

interface StatusRequest {
  repo: string;
  environment: string;
  operationId: string;
}

interface AzureDeleteStatusPorts {
  authorize(
    target: Omit<StatusRequest, "operationId">
  ): Promise<Omit<Parameters<Lookup>[0], "environment" | "operationId"> | null>;
  lookupOperation: Lookup;
  readActive?: ReadActive;
  guarded?: {
    resolve(
      action: "start" | "retry" | "recover",
      target: Parameters<Lookup>[0] & { repo: string }
    ): Promise<
      | { kind: "recover"; reservation: AzureDeleteReservation }
      | {
          kind: "start";
          reservation: AzureDeleteReservation;
          previousAttemptId?: string;
        }
      | {
          kind:
            | "busy"
            | "already-reserved"
            | "completed"
            | "settled-nonexecution"
            | "operation-id-consumed"
            | "operation-binding-mismatch"
            | "unavailable";
        }
      | {
          kind: "blocked";
          reason:
            "provider-contract-unverified" | "archive-evidence-unavailable";
        }
      | null
    >;
    execute: ReturnType<typeof createGuardedAzureEnvironmentDelete>;
  };
}

function blocked() {
  return { kind: "blocked", reason: "provider-contract-unverified" } as const;
}

function validFields(...fields: string[]) {
  return fields.every((value) => typeof value === "string" && value.trim());
}

export function createAzureEnvironmentDeleteHandlers(
  ports: AzureDeleteStatusPorts
) {
  async function mutate(
    action: "start" | "retry" | "recover",
    request: StatusRequest | undefined,
    guarded: NonNullable<AzureDeleteStatusPorts["guarded"]>
  ) {
    if (!request) return { kind: "invalid-target" } as const;
    const { repo, environment, operationId } = request;
    if (!validFields(repo, environment, operationId))
      return { kind: "invalid-target" } as const;
    const target = await ports.authorize({ repo, environment });
    if (!target) return { kind: "unauthorized" } as const;
    const resolved = await guarded.resolve(action, {
      ...target,
      repo,
      environment,
      operationId
    });
    if (!resolved) return { kind: "not-found" } as const;
    if (resolved.kind !== "start" && resolved.kind !== "recover")
      return resolved;
    const { reservation } = resolved;
    if (
      reservation.host !== target.host ||
      reservation.repositoryId !== target.repositoryId ||
      reservation.accountId !== target.accountId ||
      reservation.login !== target.login ||
      reservation.repository !== repo ||
      reservation.environment !== environment
    )
      return { kind: "unauthorized" } as const;
    if (action === "start") {
      if (resolved.kind === "recover")
        return { kind: "already-reserved" } as const;
      if (resolved.previousAttemptId !== undefined)
        return { kind: "operation-binding-mismatch" } as const;
    }
    if (
      action === "retry" &&
      resolved.kind === "start" &&
      !resolved.previousAttemptId
    )
      return { kind: "operation-binding-mismatch" } as const;
    if (action === "recover" && resolved.kind !== "recover")
      return { kind: "operation-binding-mismatch" } as const;
    return guarded.execute(
      reservation,
      resolved.kind === "recover" ?
        { kind: "recover", visibleOperationId: operationId }
      : {
          kind: "start",
          visibleOperationId: operationId,
          previousAttemptId: resolved.previousAttemptId
        }
    );
  }

  return {
    start: (request?: StatusRequest) =>
      ports.guarded ? mutate("start", request, ports.guarded) : blocked(),
    retry: (request?: StatusRequest) =>
      ports.guarded ? mutate("retry", request, ports.guarded) : blocked(),
    recover: (request: StatusRequest) =>
      ports.guarded ? mutate("recover", request, ports.guarded) : blocked(),
    async inspectTarget({
      repo,
      environment
    }: Omit<StatusRequest, "operationId">) {
      if (!validFields(repo, environment))
        return { kind: "invalid-target" } as const;
      const authority = await ports.authorize({ repo, environment });
      if (!authority) return { kind: "unauthorized" } as const;
      if (!ports.readActive) return { kind: "unavailable" } as const;
      let active: ReturnType<ReadActive>;
      try {
        active = ports.readActive({ ...authority, environment });
      } catch {
        return { kind: "unavailable" } as const;
      }
      if (
        !active ||
        active.reservation.repository !== repo ||
        active.reservation.accountId !== authority.accountId ||
        active.reservation.login !== authority.login
      )
        return { kind: "not-found" } as const;
      return {
        kind: "active",
        operationId: active.visibleOperationId,
        guidance:
          "Inspect this exact Azure deletion operation. Finding its journal does not authorize recovery or a new send."
      } as const;
    },
    async status({ repo, environment, operationId }: StatusRequest) {
      if (!validFields(repo, environment, operationId))
        return { kind: "invalid-target" } as const;
      const target = await ports.authorize({ repo, environment });
      if (!target) return { kind: "unauthorized" } as const;
      // The saved operation identifies the environment even after its removal.
      const result = ports.lookupOperation({
        ...target,
        environment,
        operationId
      });
      if (
        result.kind === "different-operation" ||
        result.kind === "application-delete-claim" ||
        result.kind === "legacy-environment-delete"
      )
        return { kind: "not-found" } as const;
      return result;
    }
  };
}
