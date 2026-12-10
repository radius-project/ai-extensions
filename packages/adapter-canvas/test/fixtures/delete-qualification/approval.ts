import type { ElicitationParams, ElicitationResult } from "@github/copilot-sdk";
import { dispatchApprovedApplicationDelete } from "../../../../adapter-shared/src/application-delete-dispatch.js";
import type { executeImmutableApplicationDelete } from "../../../../adapter-shared/src/immutable-application-delete.js";

type VerifyApproval = Parameters<
  typeof executeImmutableApplicationDelete
>[0]["verifyApproval"];
type Evidence = Parameters<VerifyApproval>[0];
export type Preview = Omit<Evidence, "correlationId">;

function fingerprint({
  accountId,
  login,
  target,
  identity,
  workflow
}: Preview) {
  return JSON.stringify([
    accountId,
    login,
    target.repo,
    target.environment,
    target.application,
    identity.deploymentId,
    identity.runId,
    identity.runAttempt,
    identity.runUrl,
    identity.provider,
    identity.forceProof,
    workflow.ref,
    workflow.commit,
    workflow.id
  ]);
}

export function createApprovalProbe(ports: {
  now(): number;
  elicit?: (params: ElicitationParams) => Promise<ElicitationResult>;
  supportsElicitation?(): boolean;
  execute(
    preview: Preview,
    verifyApproval: VerifyApproval,
    assertCurrent: () => void
  ): Promise<string | undefined>;
}) {
  let active: { invocationId: string; nonce: symbol } | undefined;

  return async (
    preview: Preview,
    invocationId: string,
    signal?: AbortSignal
  ) => {
    if (signal?.aborted) return { kind: "cancelled", recordedDispatches: 0 };
    const request = { invocationId, nonce: Symbol() };
    active = request;
    const isCurrent = () =>
      !signal?.aborted &&
      active?.invocationId === request.invocationId &&
      active.nonce === request.nonce;
    let approvedCorrelationId: string | undefined;
    try {
      if (!ports.elicit || ports.supportsElicitation?.() === false)
        return { kind: "unsupported", recordedDispatches: 0 };
      const expected = fingerprint(preview);
      const { accountId, login, target, identity, workflow } = preview;
      const response = await ports.elicit({
        message: [
          "Approve recording one simulated application deletion? No GitHub request or cloud operation will be sent.",
          `Account: ${login} (${accountId})`,
          `Repository: ${target.repo}; environment: ${target.environment}; application: ${target.application}`,
          `Deployment: ${identity.deploymentId}; run: ${identity.runId}; attempt: ${identity.runAttempt}; provider: ${identity.provider}`,
          `Run URL: ${identity.runUrl}`,
          `Tag: ${workflow.ref}; commit: ${workflow.commit}; workflow ID: ${workflow.id}`
        ].join("\n"),
        requestedSchema: {
          type: "object",
          properties: {
            approve: { type: "boolean", title: "Approve simulation" }
          },
          required: ["approve"]
        }
      });
      if (signal?.aborted) return { kind: "cancelled", recordedDispatches: 0 };
      if (!isCurrent()) return { kind: "stale", recordedDispatches: 0 };
      if (response.action !== "accept")
        return { kind: response.action, recordedDispatches: 0 };
      if (response.content?.approve !== true)
        return { kind: "not-approved", recordedDispatches: 0 };

      const approvedAt = ports.now();
      const recordedCorrelationId = await ports.execute(
        preview,
        async (evidence) => {
          const age = ports.now() - approvedAt;
          if (
            approvedCorrelationId !== undefined ||
            !isCurrent() ||
            !Number.isFinite(age) ||
            age < 0 ||
            age >= 60_000 ||
            fingerprint(evidence) !== expected
          )
            return false;
          approvedCorrelationId = evidence.correlationId;
          return true;
        },
        () => {
          if (!isCurrent())
            throw new Error("The qualification request is no longer current.");
        }
      );
      if (
        recordedCorrelationId !== undefined &&
        recordedCorrelationId !== approvedCorrelationId
      )
        throw new Error(
          "The fixture recorded a dispatch without matching approval."
        );
      return recordedCorrelationId === undefined ?
          { kind: "not-recorded", recordedDispatches: 0 }
        : {
            kind: "recorded",
            recordedDispatches: 1,
            correlationId: recordedCorrelationId
          };
    } finally {
      if (active === request) active = undefined;
    }
  };
}

export async function executeNoopDispatch(
  preview: Preview,
  verifyApproval: VerifyApproval,
  assertCurrent: () => void,
  id: () => string
) {
  const { target, identity, workflow } = preview;
  const result = await dispatchApprovedApplicationDelete({
    target,
    identity,
    ref: workflow.ref,
    workflowId: workflow.id,
    force: false,
    assertCurrent,
    id,
    now: Date.now,
    async verifyApproval({ correlationId }) {
      if (!(await verifyApproval({ ...preview, correlationId })))
        throw new Error("The simulated dispatch was not explicitly approved.");
    },
    async read(path) {
      const expected = `/repos/${target.repo}/deployments?environment=${encodeURIComponent(target.environment)}&per_page=1`;
      if (path !== expected) throw new Error("Unexpected fixture read.");
      return [
        { environment: target.environment, id: Number(identity.deploymentId) }
      ];
    },
    async send(_args, { beforeExecute }) {
      beforeExecute();
      return { code: 0, stdout: "HTTP/2 204\r\n\r\n", stderr: "" };
    },
    redact: (value) => value
  });
  if (result.kind !== "accepted") throw new Error(result.error);
  return result.correlationId;
}
