import type { WorkflowArtifact } from "./deploy-artifact-evidence.js";

/** Artifact the `delete-resource` composite action uploads, and its file. */
export const DELETE_RESULT_ARTIFACT = "rad-delete-result";
export const DELETE_RESULT_FILE = "rad-delete-result.json";

/**
 * The one unexpired `rad-delete-result` artifact `runId` uploaded, or null
 * when there is none or more than one.
 */
export function findDeleteResultArtifact(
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

// Match the control plane's conflict phrase, which survives CLI error wrapping.
const IN_PROGRESS_STATE = /in progress state:\s*"?([A-Za-z]+)"?/i;

// Radius's error code when it can't confirm what a failed recipe deployment
// created (radius-project/radius#13841). Forcing is the only way past it.
// Matched only as an error code, which `rad` prints as `Code: X`,
// `ERROR CODE: X`, or a JSON `"code": "X"` field, so the same word in a
// resource name or other output never unlocks force.
const CLEANUP_INVENTORY_UNAVAILABLE =
  /\bcode\\?"?\s*:\s*\\?"?RecipeCleanupInventoryUnavailable\b/i;

// The deployment the error names. `rad` prints the error either as text or
// inside a JSON response body, so the quotes around the ID may be escaped.
const UNRECOVERABLE_DEPLOYMENT =
  /failed deployment \\?"([^"\\\s]+)\\?" of recipe/g;

// The lists `rad` prints after a forced delete skipped recipe deployments, or
// may have skipped them: IDs joined with ", " between one of these prefixes
// and one of these endings, on one line.
const SKIPPED_LIST_STARTS = ["skipped them: ", "may have been skipped: "];
const SKIPPED_LIST_ENDS = [". Check for leftover", ". If it no longer exists"];

// Printed when `rad` couldn't read which deployments a forced delete skipped.
const SKIPPED_DEPLOYMENTS_UNLISTED =
  /can't list recipe deployments whose resources it may have skipped/;

const RECIPE_DEPLOYMENT_ID =
  /^\/planes\/[\w.~()/-]+\/providers\/Microsoft\.Resources\/deployments\/[\w.()-]+$/i;
const MAX_DEPLOYMENT_ID_LENGTH = 1024;
const MAX_DEPLOYMENTS = 50;

type DeleteResourceType = "application" | "environment";

function deleteResultName(
  value: unknown,
  resourceType: DeleteResourceType
): string | null {
  if (
    !value ||
    typeof value !== "object" ||
    !("resourceType" in value) ||
    value.resourceType !== resourceType ||
    !("name" in value) ||
    typeof value.name !== "string" ||
    !value.name.trim()
  )
    return null;
  return value.name.trim();
}

export function deleteApplicationNameFromResult(value: unknown): string | null {
  return deleteResultName(value, "application");
}

type DeleteResultRead =
  | { state: "unreadable" }
  | { state: "wrong-resource" }
  | { state: "read"; outcome: unknown; output: string; forced: boolean };

function readDeleteResult(
  source: string | undefined,
  resourceType: DeleteResourceType,
  name: string
): DeleteResultRead {
  if (typeof source !== "string" || !source.trim())
    return { state: "unreadable" };
  let payload: unknown;
  try {
    payload = JSON.parse(source);
  } catch {
    return { state: "unreadable" };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return { state: "unreadable" };

  const recorded = deleteResultName(payload, resourceType);
  if (!recorded || recorded.toLowerCase() !== name.trim().toLowerCase())
    return { state: "wrong-resource" };
  return {
    state: "read",
    outcome: "outcome" in payload ? payload.outcome : undefined,
    output:
      "output" in payload && typeof payload.output === "string" ?
        payload.output
      : "",
    forced: "forced" in payload && payload.forced === true
  };
}

// Keeps the first MAX_DEPLOYMENTS distinct well-formed deployment IDs, in the
// order `rad` printed them, and says whether any were left out. Anything else
// in the output is not shown.
function deploymentIds(candidates: Iterable<string>): {
  ids: string[];
  truncated: boolean;
} {
  const ids = new Set<string>();
  for (const candidate of candidates) {
    const id = candidate.trim();
    if (
      id.length > MAX_DEPLOYMENT_ID_LENGTH ||
      !RECIPE_DEPLOYMENT_ID.test(id) ||
      ids.has(id)
    )
      continue;
    if (ids.size === MAX_DEPLOYMENTS) return { ids: [...ids], truncated: true };
    ids.add(id);
  }
  return { ids: [...ids], truncated: false };
}

// The IDs in each skipped-deployments warning line, found with plain string
// searches so a long or malformed line is scanned in linear time.
function* skippedDeploymentCandidates(output: string): Generator<string> {
  for (const line of output.split("\n")) {
    for (const start of SKIPPED_LIST_STARTS) {
      const from = line.indexOf(start);
      if (from === -1) continue;
      const listStart = from + start.length;
      const ends = SKIPPED_LIST_ENDS.map((end) =>
        line.indexOf(end, listStart)
      ).filter((index) => index !== -1);
      if (ends.length === 0) continue;
      yield* line.slice(listStart, Math.min(...ends)).split(", ");
    }
  }
}

function unrecoverableDeploymentIds(output: string): string[] {
  return deploymentIds(
    Array.from(output.matchAll(UNRECOVERABLE_DEPLOYMENT), (match) => match[1])
  ).ids;
}

type DeleteConflictEvidence =
  | { state: "unreadable" }
  | { state: "wrong-application" }
  | { state: "clear" }
  | {
      state: "conflict";
      /** The non-terminal state a resource is stuck in, or "" when none is. */
      resourceState: string;
      /** Radius couldn't recover a failed recipe deployment's cleanup inventory. */
      cleanupInventoryUnavailable: boolean;
      /** The deployments that error names, when `rad` printed them. */
      unrecoverableDeployments: string[];
      forced: boolean;
    };

export function evaluateDeleteConflictEvidence(
  source: string | undefined,
  application: string
): DeleteConflictEvidence {
  const result = readDeleteResult(source, "application", application);
  if (result.state === "unreadable") return result;
  if (result.state === "wrong-resource") return { state: "wrong-application" };
  if (result.outcome !== "failed") return { state: "clear" };

  const { output } = result;
  const resourceState = IN_PROGRESS_STATE.exec(output)?.[1] ?? "";
  const cleanupInventoryUnavailable =
    CLEANUP_INVENTORY_UNAVAILABLE.test(output);
  if (!resourceState && !cleanupInventoryUnavailable) return { state: "clear" };
  return {
    state: "conflict",
    resourceState,
    cleanupInventoryUnavailable,
    unrecoverableDeployments:
      cleanupInventoryUnavailable ? unrecoverableDeploymentIds(output) : [],
    forced: result.forced
  };
}

type ForcedDeleteEvidence =
  | { state: "unreadable" }
  | { state: "wrong-application" }
  | { state: "not-forced-success" }
  | {
      state: "forced-success";
      /** Recipe deployments `rad` reported the forced delete skipped, or may have. */
      skippedDeployments: string[];
      /** Some skipped deployments aren't listed: `rad` couldn't read them, or there were too many. */
      skippedListIncomplete: boolean;
    };

/**
 * Read which recipe deployments a successful forced delete skipped, from the
 * warnings `rad` prints for them (radius-project/radius#13841).
 */
export function evaluateForcedDeleteResult(
  source: string | undefined,
  application: string
): ForcedDeleteEvidence {
  const result = readDeleteResult(source, "application", application);
  if (result.state === "unreadable") return result;
  if (result.state === "wrong-resource") return { state: "wrong-application" };
  if (result.outcome !== "succeeded" || !result.forced)
    return { state: "not-forced-success" };
  const { output } = result;
  const skipped = deploymentIds(skippedDeploymentCandidates(output));
  return {
    state: "forced-success",
    skippedDeployments: skipped.ids,
    skippedListIncomplete:
      skipped.truncated || SKIPPED_DEPLOYMENTS_UNLISTED.test(output)
  };
}

type EnvironmentDeleteFailure =
  | { state: "unknown" }
  | {
      state: "cleanup-inventory-unavailable";
      unrecoverableDeployments: string[];
    };

/**
 * Tell whether an environment delete failed because Radius couldn't recover a
 * failed recipe deployment's cleanup inventory. Environments have no forced
 * delete in the canvas, so this only names the deployments for the user.
 */
export function evaluateEnvironmentDeleteFailure(
  source: string | undefined,
  environment: string
): EnvironmentDeleteFailure {
  const result = readDeleteResult(source, "environment", environment);
  if (
    result.state !== "read" ||
    result.outcome !== "failed" ||
    !CLEANUP_INVENTORY_UNAVAILABLE.test(result.output)
  )
    return { state: "unknown" };
  return {
    state: "cleanup-inventory-unavailable",
    unrecoverableDeployments: unrecoverableDeploymentIds(result.output)
  };
}
