import type { ElicitationParams } from "@github/copilot-sdk";
import type { createApplicationDeleteTools } from "./application-delete-tools.js";

type Confirm = NonNullable<
  Parameters<typeof createApplicationDeleteTools>[0]["confirm"]
>;

type NativeApprovalReason =
  "unavailable" | "declined" | "cancelled" | "malformed";
type NativeApprovalPhase = Parameters<Confirm>[0]["kind"];

const refusalMessages: Record<NativeApprovalReason, string> = {
  unavailable: "Trusted host approval is unavailable.",
  declined: "The delete was declined in the native approval prompt.",
  // The desktop host auto-cancels elicitations in autopilot mode.
  cancelled:
    "The native approval prompt was cancelled before a decision was recorded. The desktop host cancels approval prompts automatically in autopilot mode; if this turn ran in autopilot, run the delete from an interactive turn.",
  malformed: "The native approval prompt returned an unrecognized response.",
};

// Raised only before any delete intent is recorded or sent.
class NativeApprovalRefusal extends Error {
  readonly stage = "native-approval";

  constructor(
    readonly reason: NativeApprovalReason,
    readonly phase: NativeApprovalPhase,
  ) {
    const message =
      reason === "declined" && phase === "force"
        ? "The force deletion was declined in the native approval prompt."
        : refusalMessages[reason];
    super(`${message} No delete was dispatched.`);
    this.name = "NativeApprovalRefusal";
  }
}

export async function refuseOnNativeApprovalFailure<T>(
  run: Promise<T>,
): Promise<
  | T
  | {
      kind: "refused";
      stage: "native-approval";
      phase: NativeApprovalPhase;
      reason: NativeApprovalReason;
      error: string;
    }
> {
  try {
    return await run;
  } catch (error) {
    if (!(error instanceof NativeApprovalRefusal)) throw error;
    return {
      kind: "refused",
      stage: error.stage,
      phase: error.phase,
      reason: error.reason,
      error: error.message,
    };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function refusalReason(response: unknown): NativeApprovalReason | undefined {
  if (!isRecord(response)) return "malformed";
  if (response.action === "decline") return "declined";
  if (response.action === "cancel") return "cancelled";
  if (response.action !== "accept") return "malformed";
  if (!isRecord(response.content)) return "malformed";
  const approve = response.content.approve;
  if (approve === true) return undefined;
  return approve === false ? "declined" : "malformed";
}

export function createApplicationDeleteConfirmation(host: {
  supportsElicitation(): boolean;
  elicit(params: ElicitationParams): Promise<unknown>;
}): Confirm {
  return async (approval, signal) => {
    const {
      approvalId,
      accountId,
      login,
      repositoryId,
      target,
      identity,
      workflow,
      conflict,
    } = approval;
    signal.throwIfAborted();
    if (!host.supportsElicitation())
      throw new NativeApprovalRefusal("unavailable", approval.kind);

    const force = approval.kind === "force";
    const proof = identity.forceProof;
    if (force && (!proof || !conflict))
      throw new Error("Force approval requires exact conflict evidence.");

    const response = await host.elicit({
      message: [
        force ? "Approve force deletion?" : "Approve application deletion?",
        `GitHub account: ${login} (${accountId})`,
        `Repository: ${target.repo} (${repositoryId})`,
        `Environment: ${target.environment}; application: ${target.application}; provider: ${identity.provider}`,
        `Deployment: ${identity.deploymentId}; run: ${identity.runId}; attempt: ${identity.runAttempt}`,
        `Tag: ${workflow.ref}; commit: ${workflow.commit}; workflow ID: ${workflow.id}`,
        ...(force && proof
          ? [`Conflict artifact: ${proof.artifactId}; digest: ${proof.digest}`]
          : []),
        ...(conflict
          ? [
              conflict.warning,
              `Resource state: ${conflict.resourceState}; prior force: ${conflict.previouslyForced ? "yes" : "no"}`,
              ...(conflict.cleanupInventoryUnavailable
                ? ["Cleanup inventory is unavailable."]
                : conflict.unrecoverableDeployments.map(
                    (deployment) => `Potential leftover: ${deployment}`,
                  )),
            ]
          : []),
      ].join("\n"),
      requestedSchema: {
        type: "object",
        properties: {
          approve: {
            type: "boolean",
            title: force ? "Approve force deletion" : "Approve deletion",
          },
        },
        required: ["approve"],
      },
    });
    signal.throwIfAborted();
    const reason = refusalReason(response);
    if (reason) throw new NativeApprovalRefusal(reason, approval.kind);
    return { approvalId, approved: true };
  };
}
