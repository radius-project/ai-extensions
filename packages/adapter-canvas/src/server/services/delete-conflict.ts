// Canvas adapter — telling a stranded-resource delete failure apart from every
// other one.
//
// The delete workflow runs on an ephemeral control plane that restores state
// from the OCI archive. A resource left in a non-terminal `provisioningState`
// by an interrupted earlier run comes back exactly as it was, and because no
// async operation is running to finish it, `rad app delete` answers
// `409 Conflict — The target resource is in progress state: Updating` forever
// (radius-project/ai-extensions#283). `rad app delete --force` is the escape,
// but forcing can orphan the external resources those records own, so the
// canvas only offers it once it can *prove* this is the failure it is looking
// at.
//
// The proof is the `rad-delete-result` artifact the `delete-resource` composite
// action uploads, which carries the raw `rad` output alongside the outcome.
// Anything less than a readable artifact from the failed run — an unresolvable
// run, an expired or missing artifact, an unreadable or malformed payload, a
// refused download — is reported as `unknown` and never unlocks the force path.
// This probe fails closed: it is the gate in front of a destructive operation.

import { createHash } from "node:crypto";
import type {
  ArtifactFiles,
  DownloadArtifact,
  ListArtifacts,
  WorkflowArtifact
} from "../../deploy-artifacts.js";
import type { DeploymentRow } from "./deployment-resolver.js";
import {
  DELETE_FAILED_STATUS,
  type AdmittedApplicationDelete,
  deploymentIdentityRefusal,
  deploymentRunId,
  evaluateDeleteConflictEvidence
} from "@radius-project/core";

/** Artifact the `delete-resource` composite action uploads, and its file. */
export const DELETE_RESULT_ARTIFACT = "rad-delete-result";
export const DELETE_RESULT_FILE = "rad-delete-result.json";

/** The deployment status a failed delete run is reported under. */
export { DELETE_FAILED_STATUS };

export type DeleteConflictProbe =
  | {
      state: "conflict";
      resourceState: string;
      forced: boolean;
      forceProof?: AdmittedApplicationDelete["forceProof"];
    }
  | { state: "clear" }
  | { state: "unknown"; detail: string };

export interface DeleteConflictDependencies {
  resolveEnvDeployment(
    repo: string,
    environment: string,
    application: string
  ): Promise<DeploymentRow | null>;
  listArtifacts(repo: string, runId: number): ReturnType<ListArtifacts>;
  downloadArtifact: DownloadArtifact;
}

export interface DeleteConflictRequest {
  repo: string;
  environment: string;
  application: string;
  deploymentId?: string;
  runUrl?: string;
}

function errorDetail(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error ?? "");
  return text.trim() || "the request was refused";
}

function findResultArtifact(
  artifacts: readonly WorkflowArtifact[],
  runId: number
): WorkflowArtifact | null {
  const results = artifacts.filter(
    (artifact) => artifact.name === DELETE_RESULT_ARTIFACT
  );
  const result = results[0];
  if (
    results.length !== 1 ||
    result.expired === true ||
    (result.workflow_run && result.workflow_run.id !== runId)
  )
    return null;
  return result;
}

/**
 * Decide whether the most recent delete of `application` in `environment`
 * failed with the stranded-resource conflict, and may therefore be retried with
 * `--force`.
 *
 * Reports `clear` only when the deployment state itself says there is nothing
 * to force — no tracked deployment, a deployment that is not in the failed
 * state, or a failure whose recorded output is a different failure. Every other
 * way of not knowing is `unknown`, which leaves the ordinary delete path in
 * place.
 */
export async function probeDeleteConflict(
  request: DeleteConflictRequest,
  dependencies: DeleteConflictDependencies,
  admitted?: AdmittedApplicationDelete
): Promise<DeleteConflictProbe> {
  if (admitted)
    return readDeleteConflict(request, admitted.runId, dependencies);
  let current: DeploymentRow | null;
  try {
    current = await dependencies.resolveEnvDeployment(
      request.repo,
      request.environment,
      request.application
    );
  } catch (error) {
    return {
      state: "unknown",
      detail: `The current deployment state could not be read: ${errorDetail(error)}.`
    };
  }
  if (!current || current.status !== DELETE_FAILED_STATUS) {
    return { state: "clear" };
  }
  const refusal = deploymentIdentityRefusal(
    current,
    request.application,
    request
  );
  if (refusal) return { state: "unknown", detail: refusal.error };

  const runId = deploymentRunId(request.repo, current.runUrl);
  if (!runId) {
    return {
      state: "unknown",
      detail:
        "The failed delete has no workflow run Radius can read its result from."
    };
  }

  return readDeleteConflict(request, runId, dependencies);
}

async function readDeleteConflict(
  request: DeleteConflictRequest,
  runId: number,
  dependencies: Pick<
    DeleteConflictDependencies,
    "listArtifacts" | "downloadArtifact"
  >
): Promise<DeleteConflictProbe> {
  let artifacts: readonly WorkflowArtifact[];
  try {
    artifacts = await dependencies.listArtifacts(request.repo, runId);
  } catch (error) {
    return {
      state: "unknown",
      detail: `The failed delete run's artifacts could not be listed: ${errorDetail(error)}.`
    };
  }
  const artifact = findResultArtifact(artifacts, runId);
  if (!artifact) {
    return {
      state: "unknown",
      detail: `The failed delete run no longer has a ${DELETE_RESULT_ARTIFACT} artifact, so why it failed cannot be established.`
    };
  }

  let files: ArtifactFiles | null;
  try {
    files = await dependencies.downloadArtifact(request.repo, {
      ...artifact,
      workflow_run: { id: runId }
    });
  } catch (error) {
    return {
      state: "unknown",
      detail: `The failed delete run's result could not be downloaded: ${errorDetail(error)}.`
    };
  }
  if (!files) {
    return {
      state: "unknown",
      detail: `The ${DELETE_RESULT_ARTIFACT} artifact could not be downloaded from the failed delete run.`
    };
  }

  const evidence = evaluateDeleteConflictEvidence(
    files[DELETE_RESULT_FILE],
    request.application
  );
  if (evidence.state === "unreadable") {
    return {
      state: "unknown",
      detail: `The ${DELETE_RESULT_FILE} written by the failed delete run could not be read.`
    };
  }
  if (evidence.state === "wrong-application")
    return {
      state: "unknown",
      detail: "The delete result does not identify the requested application."
    };
  return (
      evidence.state === "conflict" &&
        typeof artifact.id === "number" &&
        Number.isSafeInteger(artifact.id) &&
        artifact.id > 0
    ) ?
      {
        ...evidence,
        forceProof: {
          artifactId: artifact.id,
          digest: createHash("sha256")
            .update(files[DELETE_RESULT_FILE])
            .digest("hex")
        }
      }
    : evidence;
}
