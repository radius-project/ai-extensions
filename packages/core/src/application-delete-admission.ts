import { deploymentStatusBlocksMutation } from "./deploy-admission.js";
import {
  DELETE_FAILED_STATUS,
  deploymentIdentityRefusal,
  type DeploymentRow
} from "./deployment-lookup-policy.js";

type ApplicationDeleteTarget = {
  repo: string;
  environment: string;
  application: string;
};

type ApplicationDeleteAdmission =
  | { kind: "admitted" }
  | { kind: "state-unreadable" }
  | { kind: "identity-refused"; status: 409 | 503; error: string }
  | { kind: "already-deleting" }
  | { kind: "deployment-active" }
  | { kind: "no-failed-delete" }
  | { kind: "no-conflict" }
  | { kind: "conflict-unknown"; detail: string }
  | { kind: "conflict-unreadable"; cause: unknown };

export async function admitApplicationDelete(
  target: ApplicationDeleteTarget,
  expected: { deploymentId?: string; runUrl?: string },
  force: boolean,
  ports: {
    resolveDeployment(
      target: ApplicationDeleteTarget
    ): Promise<DeploymentRow | null>;
    probeConflict(
      target: ApplicationDeleteTarget
    ): Promise<
      { state: "conflict" | "clear" } | { state: "unknown"; detail: string }
    >;
  }
): Promise<ApplicationDeleteAdmission> {
  let current: DeploymentRow | null;
  try {
    current = await ports.resolveDeployment(target);
  } catch {
    return { kind: "state-unreadable" };
  }

  const refusal = deploymentIdentityRefusal(
    current,
    target.application,
    expected
  );
  if (refusal) return { kind: "identity-refused", ...refusal };
  if (current && deploymentStatusBlocksMutation(current.status)) {
    return {
      kind:
        current.status === "deleting" ? "already-deleting" : "deployment-active"
    };
  }
  if (!force) return { kind: "admitted" };
  if (current?.status !== DELETE_FAILED_STATUS)
    return { kind: "no-failed-delete" };

  // The host rereads conflict evidence independently of the first lookup.
  try {
    const proof = await ports.probeConflict(target);
    if (proof.state === "unknown")
      return { kind: "conflict-unknown", detail: proof.detail };
    return { kind: proof.state === "conflict" ? "admitted" : "no-conflict" };
  } catch (cause) {
    return { kind: "conflict-unreadable", cause };
  }
}
