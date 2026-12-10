import type { ElicitationParams, ElicitationResult } from "@github/copilot-sdk";
import type { createApplicationDeleteTools } from "./application-delete-tools.js";

type Confirm = NonNullable<
  Parameters<typeof createApplicationDeleteTools>[0]["confirm"]
>;

export function createApplicationDeleteConfirmation(host: {
  supportsElicitation(): boolean;
  elicit(params: ElicitationParams): Promise<ElicitationResult>;
}): Confirm {
  return async (approval, signal) => {
    const {
      approvalId,
      accountId,
      login,
      repositoryId,
      target,
      identity,
      workflow
    } = approval;
    signal.throwIfAborted();
    if (!host.supportsElicitation())
      throw new Error(
        "Trusted host approval is unavailable. No delete was dispatched."
      );

    const force = approval.kind === "force";
    const proof = identity.forceProof;
    if (force && !proof)
      throw new Error("Force approval requires exact conflict evidence.");

    const response = await host.elicit({
      message: [
        force ? "Approve force deletion?" : "Approve application deletion?",
        `GitHub account: ${login} (${accountId})`,
        `Repository: ${target.repo} (${repositoryId})`,
        `Environment: ${target.environment}; application: ${target.application}; provider: ${identity.provider}`,
        `Deployment: ${identity.deploymentId}; run: ${identity.runId}; attempt: ${identity.runAttempt}`,
        `Tag: ${workflow.ref}; commit: ${workflow.commit}; workflow ID: ${workflow.id}`,
        ...(force && proof ?
          [`Conflict artifact: ${proof.artifactId}; digest: ${proof.digest}`]
        : [])
      ].join("\n"),
      requestedSchema: {
        type: "object",
        properties: {
          approve: {
            type: "boolean",
            title: force ? "Approve force deletion" : "Approve deletion"
          }
        },
        required: ["approve"]
      }
    });
    signal.throwIfAborted();
    return {
      approvalId,
      approved:
        response.action === "accept" && response.content?.approve === true
    };
  };
}
