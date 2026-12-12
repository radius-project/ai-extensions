// Shared by the Canvas deployment listing and the guarded delete workflow
// (`validate-deployment-identity/approved-deployment.mjs` imports this file
// directly), so keep it dependency-free and limited to erasable TypeScript.

/**
 * The Radius deploy and delete workflows only read before this step, on both
 * clouds. A run that never started it failed before it changed anything.
 */
export const CHANGE_BOUNDARY_STEP = "Set up control plane";

/** More attempts than this are not inspected; the run is treated as changing. */
export const MAX_PREFLIGHT_RUN_ATTEMPTS = 10;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Reads one page of `GET /repos/{repo}/actions/runs/{id}/attempts/{n}/jobs`.
 * Only positive evidence counts: every job finished, the list is complete, at
 * least one job has the boundary step, and every boundary step was skipped.
 * Anything missing or malformed means the attempt may have changed something.
 */
export function attemptStoppedBeforeChanges(page: unknown): boolean {
  if (
    !isRecord(page) ||
    !Array.isArray(page.jobs) ||
    page.jobs.length === 0 ||
    page.total_count !== page.jobs.length
  )
    return false;
  let boundaries = 0;
  for (const job of page.jobs) {
    if (
      !isRecord(job) ||
      job.status !== "completed" ||
      !Array.isArray(job.steps)
    )
      return false;
    for (const step of job.steps) {
      if (!isRecord(step) || step.name !== CHANGE_BOUNDARY_STEP) continue;
      if (step.conclusion !== "skipped") return false;
      boundaries++;
    }
  }
  return boundaries > 0;
}

/** Every attempt of the run, in any order, must have stopped before changes. */
export function runStoppedBeforeChanges(attempts: readonly unknown[]): boolean {
  return (
    attempts.length > 0 &&
    attempts.length <= MAX_PREFLIGHT_RUN_ATTEMPTS &&
    attempts.every(attemptStoppedBeforeChanges)
  );
}

/**
 * Only a finished, unsuccessful run can have stopped at preflight. Returns the
 * attempt count to inspect, or 0 when the run can't qualify.
 */
export function preflightAttemptsToInspect(run: {
  status?: unknown;
  conclusion?: unknown;
  attempt?: unknown;
}): number {
  return (
      run.status === "completed" &&
        typeof run.conclusion === "string" &&
        run.conclusion !== "" &&
        run.conclusion !== "success" &&
        typeof run.attempt === "number" &&
        Number.isSafeInteger(run.attempt) &&
        run.attempt >= 1 &&
        run.attempt <= MAX_PREFLIGHT_RUN_ATTEMPTS
    ) ?
      run.attempt
    : 0;
}
