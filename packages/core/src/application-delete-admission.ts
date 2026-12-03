import { deploymentStatusBlocksMutation } from "./deploy-admission.js";
import {
  DELETE_FAILED_STATUS,
  deploymentIdentityRefusal,
  deploymentRunId,
  type DeploymentRow
} from "./deployment-lookup-policy.js";

type ApplicationDeleteTarget = {
  repo: string;
  environment: string;
  application: string;
};

export interface AdmittedApplicationDelete {
  deploymentId: string;
  runId: number;
  runAttempt: number;
  runUrl: string;
  provider: string;
  forceProof?: { artifactId: number; digest: string };
}

type ApplicationDeleteAdmission =
  | { kind: "admitted"; identity: AdmittedApplicationDelete }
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
  expected: {
    deploymentId?: string;
    runUrl?: string;
    provider: string;
    runAttempt: number;
  },
  force: boolean,
  ports: {
    resolveDeployment(
      target: ApplicationDeleteTarget
    ): Promise<DeploymentRow | null>;
    probeConflict(
      target: ApplicationDeleteTarget,
      identity: AdmittedApplicationDelete
    ): Promise<
      | {
          state: "conflict";
          forceProof?: AdmittedApplicationDelete["forceProof"];
        }
      | { state: "clear" }
      | { state: "unknown"; detail: string }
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
  if (current && (!expected.provider || current.provider !== expected.provider))
    return {
      kind: "identity-refused",
      status: 409,
      error:
        "The deployment provider changed. Refresh the deployment listing and confirm again."
    };
  if (current && deploymentStatusBlocksMutation(current.status)) {
    return {
      kind:
        current.status === "deleting" ? "already-deleting" : "deployment-active"
    };
  }
  if (force && current?.status !== DELETE_FAILED_STATUS)
    return { kind: "no-failed-delete" };
  if (
    !Number.isSafeInteger(expected.runAttempt) ||
    expected.runAttempt < 1 ||
    current?.runAttempt !== expected.runAttempt
  ) {
    return {
      kind: "identity-refused",
      status: 409,
      error:
        "The deployment run attempt changed or could not be verified. Refresh the deployment listing and confirm again."
    };
  }
  const runId = current && deploymentRunId(target.repo, current.runUrl);
  if (!current || !runId || !/^[1-9]\d*$/.test(current.deploymentId)) {
    return {
      kind: "identity-refused",
      status: 409,
      error:
        "The current deployment has no verifiable deployment and run identity."
    };
  }
  const identity = {
    deploymentId: current.deploymentId,
    runId,
    runAttempt: expected.runAttempt,
    runUrl: current.runUrl,
    provider: current.provider
  };
  if (!force) return { kind: "admitted", identity };

  // Read fresh evidence from the admitted run, never from a second selection.
  try {
    const proof = await ports.probeConflict(target, identity);
    if (proof.state === "unknown")
      return { kind: "conflict-unknown", detail: proof.detail };
    return proof.state === "conflict" ?
        {
          kind: "admitted",
          identity:
            proof.forceProof ?
              { ...identity, forceProof: proof.forceProof }
            : identity
        }
      : { kind: "no-conflict" };
  } catch (cause) {
    return { kind: "conflict-unreadable", cause };
  }
}
