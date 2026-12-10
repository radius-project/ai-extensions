import type { createDeploymentMutationClaims } from "@radius-project/adapter-shared";

type Lookup = ReturnType<
  typeof createDeploymentMutationClaims
>["lookupAzureDelete"];

interface StatusRequest {
  repo: string;
  environment: string;
  operationId: string;
}

interface AzureDeleteStatusPorts {
  authorize(
    target: Omit<StatusRequest, "operationId">
  ): Promise<Omit<Parameters<Lookup>[0], "environment" | "operationId"> | null>;
  lookup: Lookup;
}

function blocked() {
  return { kind: "blocked", reason: "provider-contract-unverified" } as const;
}

export function createAzureEnvironmentDeleteHandlers(
  ports: AzureDeleteStatusPorts
) {
  return {
    start: blocked,
    retry: blocked,
    async status({ repo, environment, operationId }: StatusRequest) {
      if (
        ![repo, environment, operationId].every(
          (value) => typeof value === "string" && value.trim()
        )
      )
        return { kind: "invalid-target" } as const;
      const target = await ports.authorize({ repo, environment });
      if (!target) return { kind: "unauthorized" } as const;
      // The saved operation identifies the environment even after its removal.
      const result = ports.lookup({ ...target, environment, operationId });
      if (
        result.kind === "different-operation" ||
        result.kind === "application-delete-claim"
      )
        return { kind: "not-found" } as const;
      if (result.kind === "unavailable")
        return { kind: "unavailable" } as const;
      return result;
    }
  };
}
