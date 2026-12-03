import { confirmedWorkflowConclusion } from "@radius-project/core";
import { applicationDeleteRunTitle } from "./application-delete-dispatch.js";
import type {
  DeploymentAdmissionKey,
  DeploymentAdmissionPhase,
  StoredDeploymentAdmission
} from "./deployment-admission-store.js";

export function exactTerminalDeploymentRun(
  value: unknown,
  expected: {
    repo: string;
    repositoryId?: number;
    runId: number;
    workflow: string;
    title?: string;
    attempt?: number;
  }
): boolean {
  return Boolean(
    value &&
    typeof value === "object" &&
    "id" in value &&
    value.id === expected.runId &&
    "repository" in value &&
    value.repository &&
    typeof value.repository === "object" &&
    "full_name" in value.repository &&
    typeof value.repository.full_name === "string" &&
    value.repository.full_name.toLowerCase() === expected.repo.toLowerCase() &&
    (expected.repositoryId === undefined ||
      ("id" in value.repository &&
        value.repository.id === expected.repositoryId)) &&
    "run_attempt" in value &&
    value.run_attempt === (expected.attempt ?? 1) &&
    "event" in value &&
    value.event === "workflow_dispatch" &&
    "path" in value &&
    value.path === `.github/workflows/${expected.workflow}` &&
    (expected.title === undefined ||
      ("display_title" in value && value.display_title === expected.title)) &&
    "status" in value &&
    typeof value.status === "string" &&
    "conclusion" in value &&
    typeof value.conclusion === "string" &&
    confirmedWorkflowConclusion({
      status: value.status,
      conclusion: value.conclusion
    })
  );
}

type AdmissionObservation = {
  key: DeploymentAdmissionKey;
  repo: string;
  account: string;
  workflow: string;
  pending: StoredDeploymentAdmission;
};

type AdmissionObservationPorts = {
  discover(
    correlation: string,
    since: number,
    workflow: string
  ): Promise<number | null>;
  readRun(runId: number, attempt?: number): Promise<unknown>;
};

export async function observeDeploymentAdmission(
  input: AdmissionObservation,
  ports: AdmissionObservationPorts
): Promise<"terminal" | "none" | "inconclusive"> {
  const { key, repo, account, pending } = input;
  const { record } = pending;
  if (account.toLowerCase() !== record.account.toLowerCase())
    return "inconclusive";
  const workflow = record.workflow ?? input.workflow;
  const runId = await ports.discover(
    record.correlation,
    record.startedAt,
    workflow
  );
  if (runId === null) return "none";
  if (!Number.isSafeInteger(runId) || runId < 1) return "inconclusive";
  const expected = {
    repo,
    repositoryId: key.repositoryId,
    runId,
    workflow,
    title: deploymentAdmissionRunTitle(workflow, record)
  };
  if (!exactTerminalDeploymentRun(await ports.readRun(runId, 1), expected))
    return "inconclusive";
  const latest = await ports.readRun(runId);
  if (!latest || typeof latest !== "object" || !("run_attempt" in latest))
    return "inconclusive";
  const attempt = latest.run_attempt;
  if (
    typeof attempt !== "number" ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1 ||
    !exactTerminalDeploymentRun(latest, { ...expected, attempt })
  )
    return "inconclusive";
  return "terminal";
}

export async function reconcileDeploymentAdmission(
  input: AdmissionObservation,
  ports: AdmissionObservationPorts & {
    release(
      key: DeploymentAdmissionKey,
      nonce: string,
      phase: DeploymentAdmissionPhase
    ): Promise<boolean>;
  }
): Promise<boolean> {
  const { key, pending } = input;
  return (
    pending.phase === "issued" &&
    (await observeDeploymentAdmission(input, ports)) === "terminal" &&
    (await ports.release(key, pending.nonce, pending.phase))
  );
}

export function deploymentAdmissionRunTitle(
  workflow: string,
  record: { environment: string; application: string; correlation: string }
): string {
  if (workflow !== "run-rad-commands.yml")
    return applicationDeleteRunTitle(record, record.correlation);
  return `Radius - Deploy ${record.environment} [radius:v1 app=${record.application}] ${record.correlation}`;
}
