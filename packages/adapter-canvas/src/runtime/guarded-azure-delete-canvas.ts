import type { composeAzureEnvironmentDelete } from "./compose-azure-environment-delete.js";

type Handlers = ReturnType<typeof composeAzureEnvironmentDelete>;
export type GuardedAzureDeleteCanvasRuntime = Handlers & {
  admission: "enabled" | "disabled";
};
export type GuardedAzureDeleteCanvasStatus = Awaited<
  ReturnType<ReturnType<typeof createGuardedAzureDeleteCanvas>["status"]>
>;

function record(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}

export function guardedAzureDeleteLocator(operation: unknown) {
  if (!record(operation)) return { kind: "legacy" } as const;
  const saved = [operation.request, operation.deleteRecovery].filter(
    (candidate): candidate is Record<string, unknown> =>
      record(candidate) && Object.hasOwn(candidate, "guardedAzureDelete")
  );
  if (saved.length === 0) return { kind: "legacy" } as const;
  const { operationId, repo, environment } = operation;
  if (
    operation.kind !== "delete" ||
    typeof operationId !== "string" ||
    !operationId ||
    typeof repo !== "string" ||
    !repo ||
    typeof environment !== "string" ||
    !environment ||
    saved.some(
      (locator) =>
        locator.guardedAzureDelete !== true ||
        locator.provider !== "azure" ||
        locator.repo !== repo ||
        locator.environment !== environment
    )
  )
    return { kind: "unreadable" } as const;
  return {
    kind: "guarded",
    request: { repo, environment, operationId }
  } as const;
}

export function createGuardedAzureDeleteCanvas(
  handlers: GuardedAzureDeleteCanvasRuntime
) {
  const unreadable = {
    kind: "unavailable",
    guidance:
      "The saved Azure deletion locator is unreadable. Inspect the exact target and operation; do not retry in legacy Radius."
  } as const;
  const guidance =
    "Inspect the exact Azure deletion attempt before changing the environment. Radius will not resend unresolved work.";
  const unavailableGuidance = {
    "storage-busy": "The Azure deletion journal is busy. Check status again.",
    "missing-attempt":
      "The mapped Azure deletion attempt is missing. Escalate without retrying.",
    "corrupt-evidence":
      "The Azure deletion journal is unreadable. Escalate without retrying."
  };
  return {
    admission: handlers.admission,
    async status(operation: unknown) {
      const locator = guardedAzureDeleteLocator(operation);
      if (locator.kind === "legacy") return null;
      if (locator.kind === "unreadable") return unreadable;
      const status = await handlers.status(locator.request);
      return status.kind === "completed" ?
          status
        : {
            ...status,
            guidance:
              status.kind === "settled-nonexecution" ?
                "The previous Azure deletion did not execute. A new attempt requires fresh approval."
              : status.kind === "unavailable" && status.reason ?
                unavailableGuidance[status.reason]
              : guidance,
            retry:
              handlers.admission === "enabled" &&
              (status.kind === "settled-nonexecution" ||
                (status.kind === "active" &&
                  status.phase === "cleanup-unfinished"))
          };
    },
    async execute(action: "start" | "retry" | "recover", operation: unknown) {
      const locator = guardedAzureDeleteLocator(operation);
      if (locator.kind !== "guarded") return unreadable;
      const result = await handlers[action](locator.request);
      if (result.kind === "completed" || result.kind === "settled-nonexecution")
        return result;
      return { kind: result.kind, guidance };
    }
  };
}

export function projectGuardedAzureDeleteView(
  view: unknown,
  status:
    | NonNullable<GuardedAzureDeleteCanvasStatus>
    | { kind: "unavailable"; guidance: string }
) {
  if (!record(view)) return view;
  const completed = status.kind === "completed";
  const retry = "retry" in status && status.retry === true;
  const active = status.kind === "active" && !retry;
  const state =
    completed ? "succeeded"
    : active ? "running"
    : "failed";
  return {
    ...view,
    state,
    terminalState: active ? null : state,
    stages:
      completed && Array.isArray(view.stages) ?
        view.stages.map((stage: unknown) =>
          record(stage) ? { ...stage, state: "succeeded" } : stage
        )
      : view.stages,
    failure: "guidance" in status ? { message: status.guidance } : null,
    actions:
      retry && typeof view.operationId === "string" ?
        [
          {
            id: "retry-deletion",
            kind: "retry_deletion",
            label: "Retry Deletion",
            placement: "row",
            tone: "primary",
            requiresConfirmation: false,
            description:
              "Radius checks the exact attempt and asks for fresh approval before any new send.",
            method: "POST",
            path: `/api/operations/${encodeURIComponent(view.operationId)}/retry/deletion`,
            pending: false
          }
        ]
      : []
  };
}
