import { deleteApplicationNameFromResult } from "./delete-conflict-evidence.js";

export const ABANDONED_DEPLOYMENT_DESCRIPTION =
  "Tracking abandoned in Radius Canvas; cloud resources were not deleted.";

export type DeploymentApplicationIdentity =
  | { state: "known"; application: string }
  /**
   * The run is still running and hasn't published its identity yet.
   * `application` is the name the run's title declares: shown to the user,
   * never trusted to authorize a delete.
   */
  | { state: "pending"; reason: string; application?: string }
  | { state: "unavailable"; reason: string; readFailed?: boolean };

export const DELETE_FAILED_STATUS = "delete-failed";

export interface DeploymentRow {
  app: string;
  environment: string;
  provider: string;
  status: string;
  deploymentId: string;
  runUrl: string;
  runAttempt?: number;
  identity?: DeploymentApplicationIdentity;
  /**
   * The newest run after this row that failed before changing anything. It
   * doesn't replace this row, which still describes what is deployed.
   */
  preflightFailure?: {
    workflow: "deploy" | "delete";
    runUrl: string;
  };
  /**
   * Set with `preflightFailure`: the newest record, which a delete of this
   * row must name, because the delete workflow only accepts the newest one.
   */
  deleteAnchor?: {
    deploymentId: string;
    runUrl: string;
    runAttempt: number;
  };
  recovery?: {
    runId: number;
    runAttempt: number;
    revision: string;
    deploymentIds: string[];
    confirmation: string;
    canMarkCleanupComplete: boolean;
    /** Newer runs that changed nothing; cleanup of this row marks them too. */
    preflightRuns?: Array<{
      runId: number;
      runAttempt: number;
      revision: string;
      deploymentIds: string[];
    }>;
  };
}

export interface DeploymentRecord {
  id: string;
  state: string;
  description: string;
  runUrl: string;
  workflow: "deploy" | "delete" | "unrelated" | "unknown";
  runStatus: string;
  runConclusion: string;
  runAttempt?: number;
  headSha?: string;
  runTitle?: string;
  runPath?: string;
  runEvent?: string;
  runRepository?: string;
  runId?: number;
  /**
   * GitHub created this record moments ago and hasn't posted the status that
   * links its run yet.
   */
  starting?: boolean;
}

export function classifyDeploymentWorkflow(
  hasRun: boolean,
  path: string,
  deployWorkflowFile: string,
  deleteWorkflowFile: string
): DeploymentRecord["workflow"] {
  if (!hasRun || !path) return "unknown";
  const matches = (file: string) =>
    new RegExp(`(^|/)${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`).test(
      path
    );
  return (
    matches(deployWorkflowFile) ? "deploy"
    : matches(deleteWorkflowFile) ? "delete"
    : "unrelated"
  );
}

export function resolveDeployStatus(record: {
  runConclusion?: string;
  runStatus?: string;
  state?: string;
}): string {
  if (record.runConclusion === "success") return "success";
  if (record.runConclusion) return "failed";
  if (record.runStatus && record.runStatus !== "completed") return "pending";
  if (record.state === "success") return "success";
  if (record.state === "failure" || record.state === "error") return "failed";
  return "pending";
}

export function selectDeploymentRecord(
  record: DeploymentRecord,
  context: {
    identity: DeploymentApplicationIdentity;
    environment: string;
    provider: string;
  }
): DeploymentRow | "skip" | null {
  if (
    record.state === "inactive" &&
    record.description === ABANDONED_DEPLOYMENT_DESCRIPTION
  )
    return null;
  if (record.workflow === "unknown" && record.starting)
    return {
      app: "",
      identity: {
        state: "pending",
        reason:
          "A workflow run is starting and hasn't reported its application yet."
      },
      environment: context.environment,
      provider: context.provider,
      status: "pending",
      deploymentId: record.id,
      runUrl: ""
    };
  if (record.workflow === "unknown") {
    throw new Error(
      `Could not identify GitHub deployment ${record.id} for environment ${context.environment}.`
    );
  }
  if (record.workflow === "unrelated") return "skip";
  if (record.workflow === "delete" && record.runConclusion === "success")
    return null;
  return {
    app: context.identity.state === "known" ? context.identity.application : "",
    identity: context.identity,
    environment: context.environment,
    provider: context.provider,
    status:
      record.workflow === "delete" ?
        record.runConclusion ?
          DELETE_FAILED_STATUS
        : "deleting"
      : resolveDeployStatus(record),
    deploymentId: record.id,
    runUrl: record.runUrl,
    ...(record.runAttempt === undefined ?
      {}
    : { runAttempt: record.runAttempt })
  };
}

/** Refusal text for a mutation that waits on a run still in progress. */
export function pendingRunRefusal(kept: string): string {
  return `A deploy or delete run is still in progress in this environment. ${kept} Try again after the run finishes.`;
}

export function deploymentIdentityRefusal(
  row: DeploymentRow | null,
  application: string,
  expected: { deploymentId?: string; runUrl?: string } = {}
): { status: 409 | 503; error: string } | null {
  if (
    (expected.deploymentId && row?.deploymentId !== expected.deploymentId) ||
    (expected.runUrl && row?.runUrl !== expected.runUrl)
  )
    return {
      status: 409,
      error: "The deployment changed. Refresh the listing before trying again."
    };
  if (!row) return null;
  if (row.identity?.state === "pending")
    return { status: 409, error: pendingRunRefusal("Nothing was changed.") };
  if (row.identity?.state !== "known")
    return {
      status:
        row.identity?.state === "unavailable" && row.identity.readFailed ?
          503
        : 409,
      error:
        row.identity?.reason ||
        "The deployment's application identity is unavailable."
    };
  const actual = row.identity.application.trim().toLowerCase();
  if (
    !actual ||
    actual !== row.app.trim().toLowerCase() ||
    actual !== application.trim().toLowerCase()
  )
    return {
      status: 409,
      error:
        "The application does not match the current deployment. Refresh the listing before trying again."
    };
  return null;
}

export function readDeleteApplicationName(
  source: string | undefined
): string | null {
  if (!source) return null;
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    return null;
  }
  return deleteApplicationNameFromResult(value);
}

export function deploymentRunId(repo: string, runUrl: string): number | null {
  let url: URL;
  try {
    url = new URL(runUrl);
  } catch {
    return null;
  }
  const prefix = `/${repo}/actions/runs/`;
  if (
    url.origin !== "https://github.com" ||
    !url.pathname.toLowerCase().startsWith(prefix.toLowerCase())
  )
    return null;
  const suffix = url.pathname.slice(prefix.length);
  const match = /^(\d+)(?:\/job\/\d+)?\/?$/.exec(suffix);
  const id = match ? Number(match[1]) : 0;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** Retains the workflow-compatible first-name fallback for older application models. */
export function extractAppName(source: unknown): string {
  if (typeof source !== "string" || !source) return "";
  const skipWhitespace = (index: number): number => {
    while (/\s/.test(source.charAt(index))) index++;
    return index;
  };
  const name = /\bname:\s*['"]([^'"]+)['"]/g;
  let application = false;
  for (const token of source.matchAll(/applications@|['"]/g)) {
    if (token[0] === "applications@") {
      application = true;
      continue;
    }
    if (application) {
      const equals = skipWhitespace(token.index + 1);
      const opening =
        source[equals] === "=" ? skipWhitespace(equals + 1) : equals;
      if (source[equals] === "=" && source[opening] === "{") {
        // The first valid header owns the remaining name search, even across
        // braces, preserving the legacy fallback without rescanning suffixes.
        name.lastIndex = opening + 1;
        const onResource = name.exec(source);
        if (onResource) return onResource[1];
        break;
      }
    }
    application = false;
  }
  name.lastIndex = 0;
  const first = name.exec(source);
  return first ? first[1] : "";
}
