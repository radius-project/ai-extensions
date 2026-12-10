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
//
// The same proof covers a second failure that only force gets past: Radius
// can't recover what a failed recipe deployment created, so it refuses the
// delete with `RecipeCleanupInventoryUnavailable` and names the deployment
// (radius-project/radius#13841). A forced delete then skips those deployments
// and `rad` lists them, which `readForcedDeleteResult` reads back for the user.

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
  DELETE_RESULT_ARTIFACT,
  DELETE_RESULT_FILE,
  findDeleteResultArtifact,
  type AdmittedApplicationDelete,
  deploymentIdentityRefusal,
  deploymentRunId,
  evaluateDeleteConflictEvidence,
  evaluateForcedDeleteResult
} from "@radius-project/core";

export { DELETE_RESULT_ARTIFACT, DELETE_RESULT_FILE };

/** The deployment status a failed delete run is reported under. */
export { DELETE_FAILED_STATUS };

export type DeleteConflictProbe =
  | {
      state: "conflict";
      /** The non-terminal state a resource is stuck in, or "" when none is. */
      resourceState: string;
      cleanupInventoryUnavailable: boolean;
      unrecoverableDeployments: string[];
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

/**
 * Decide whether the most recent delete of `application` in `environment`
 * failed with a conflict only force gets past, and may therefore be retried
 * with `--force`.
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

type ArtifactReads = Pick<
  DeleteConflictDependencies,
  "listArtifacts" | "downloadArtifact"
>;

type DeleteResultFile =
  | { state: "read"; artifact: WorkflowArtifact; source: string }
  | { state: "unknown"; detail: string };

async function readDeleteResultFile(
  repo: string,
  runId: number,
  dependencies: ArtifactReads
): Promise<DeleteResultFile> {
  let artifacts: readonly WorkflowArtifact[];
  try {
    artifacts = await dependencies.listArtifacts(repo, runId);
  } catch (error) {
    return {
      state: "unknown",
      detail: `The delete run's artifacts could not be listed: ${errorDetail(error)}.`
    };
  }
  const artifact = findDeleteResultArtifact(artifacts, runId);
  if (!artifact) {
    return {
      state: "unknown",
      detail: `The delete run no longer has a ${DELETE_RESULT_ARTIFACT} artifact, so its result cannot be read.`
    };
  }

  let files: ArtifactFiles | null;
  try {
    files = await dependencies.downloadArtifact(repo, {
      ...artifact,
      workflow_run: { id: runId }
    });
  } catch (error) {
    return {
      state: "unknown",
      detail: `The delete run's result could not be downloaded: ${errorDetail(error)}.`
    };
  }
  if (!files) {
    return {
      state: "unknown",
      detail: `The ${DELETE_RESULT_ARTIFACT} artifact could not be downloaded from the delete run.`
    };
  }
  return {
    state: "read",
    artifact,
    source: files[DELETE_RESULT_FILE] ?? ""
  };
}

async function readDeleteConflict(
  request: DeleteConflictRequest,
  runId: number,
  dependencies: ArtifactReads
): Promise<DeleteConflictProbe> {
  const file = await readDeleteResultFile(request.repo, runId, dependencies);
  if (file.state === "unknown") return file;
  const { artifact, source } = file;

  const evidence = evaluateDeleteConflictEvidence(source, request.application);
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
          digest: createHash("sha256").update(source).digest("hex")
        }
      }
    : evidence;
}

export type ForcedDeleteResult =
  | {
      state: "read";
      /** Recipe deployments the forced delete skipped, or may have skipped. */
      skippedDeployments: string[];
      /** `rad` couldn't list some deployments the delete may have skipped. */
      skippedListIncomplete: boolean;
    }
  | { state: "unknown"; detail: string };

export interface ForcedDeleteResultRequest {
  repo: string;
  application: string;
  runUrl: string;
}

/**
 * Read which recipe deployments a successful forced delete of `application`
 * skipped, from the result its own run uploaded. Informational only: anything
 * it can't establish is `unknown`, and the user is pointed to the run.
 */
export async function readForcedDeleteResult(
  request: ForcedDeleteResultRequest,
  dependencies: ArtifactReads
): Promise<ForcedDeleteResult> {
  const runId = deploymentRunId(request.repo, request.runUrl);
  if (!runId)
    return {
      state: "unknown",
      detail: "The forced delete has no workflow run to read its result from."
    };
  const file = await readDeleteResultFile(request.repo, runId, dependencies);
  if (file.state === "unknown") return file;
  const result = evaluateForcedDeleteResult(file.source, request.application);
  if (result.state === "forced-success") {
    return {
      state: "read",
      skippedDeployments: result.skippedDeployments,
      skippedListIncomplete: result.skippedListIncomplete
    };
  }
  return {
    state: "unknown",
    detail:
      result.state === "not-forced-success" ?
        "The delete run did not record a successful forced delete."
      : result.state === "wrong-application" ?
        "The delete result does not identify the requested application."
      : `The ${DELETE_RESULT_FILE} written by the delete run could not be read.`
  };
}
