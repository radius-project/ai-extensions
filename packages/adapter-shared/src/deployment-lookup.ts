import {
  ABANDONED_DEPLOYMENT_DESCRIPTION,
  classifyDeploymentWorkflow,
  PLUGIN_CLOUD_VARIABLE,
  pluginCloudOf,
  preflightAttemptsToInspect,
  runStoppedBeforeChanges,
  selectDeploymentRecord,
  deploymentRunId,
  parseWorkflowApplicationTitle,
  type DeploymentApplicationIdentity,
  type DeploymentRecord,
  type DeploymentRow
} from "@radius-project/core";
import { inspectApplicationDefinition } from "@radius-project/core/inspection";
import {
  cleanupConfirmation,
  cleanupMarker,
  cleanupRevision
} from "./deployment-cleanup-marker.js";
import type { createDeploymentRepository } from "./deployment-repository.js";

export interface DeploymentResolverDependencies {
  readApplicationIdentity(
    repo: string,
    environment: string,
    runId: number,
    workflow: "deploy" | "delete",
    running: boolean
  ): Promise<DeploymentApplicationIdentity>;
  ghOrThrow(args: string[]): Promise<string>;
  deployWorkflowFile: string;
  deleteWorkflowFile: string;
  maxParallelRecords: number;
  now?: () => number;
}

// How long a deployment record with no run link yet counts as a run that is
// starting, either side of the local clock. GitHub posts the first status a
// few seconds after it creates the record; the margin absorbs clock skew.
const STARTING_RECORD_MS = 5 * 60 * 1000;

function runIsActive(record: DeploymentRecord): boolean {
  return (
    ["queued", "in_progress", "waiting", "requested", "pending"].includes(
      record.runStatus
    ) && !record.runConclusion
  );
}

export interface DeploymentSelection {
  runId: number;
  runAttempt: number;
  deploymentId: string;
  runUrl: string;
}

export interface EnvironmentDeploymentListing {
  deployment: DeploymentRow | null;
  selection?: DeploymentSelection;
  incomplete: boolean;
}

export async function resolveEnvironmentDeployment(
  repo: string,
  environment: string,
  appName: string,
  dependencies: DeploymentResolverDependencies
): Promise<DeploymentRow | null> {
  return (
    await readEnvironmentDeployment(
      repo,
      environment,
      appName,
      dependencies,
      "complete"
    )
  ).deployment;
}

export function listEnvironmentDeployment(
  repo: string,
  environment: string,
  appName: string,
  dependencies: DeploymentResolverDependencies
): Promise<EnvironmentDeploymentListing> {
  return readEnvironmentDeployment(
    repo,
    environment,
    appName,
    dependencies,
    "listing"
  );
}

async function readEnvironmentDeployment(
  repo: string,
  environment: string,
  _appName: string,
  dependencies: DeploymentResolverDependencies,
  purpose: "listing" | "complete"
): Promise<EnvironmentDeploymentListing> {
  const finish = (
    deployment: DeploymentRow | null,
    record?: DeploymentRecord
  ): EnvironmentDeploymentListing => {
    if (purpose === "complete") return { deployment, incomplete: false };
    const runId = record && deploymentRunId(repo, record.runUrl);
    const selection =
      (
        record &&
        runId &&
        record.runId === runId &&
        record.runRepository?.toLowerCase() === repo.toLowerCase() &&
        record.runAttempt !== undefined
      ) ?
        {
          runId,
          runAttempt: record.runAttempt,
          deploymentId: record.id,
          runUrl: record.runUrl
        }
      : undefined;
    if (!deployment) return { deployment: null, incomplete: false };
    const { recovery: _recovery, ...row } = deployment;
    return { deployment: row, selection, incomplete: false };
  };
  if (
    !Number.isSafeInteger(dependencies.maxParallelRecords) ||
    dependencies.maxParallelRecords < 1
  )
    throw new Error("Deployment lookup requires a positive concurrency limit.");
  let provider = "";
  try {
    const variables = `/repos/${repo}/environments/${encodeURIComponent(
      environment
    )}/variables`;
    const varsRaw = await dependencies.ghOrThrow([
      "api",
      `${variables}?per_page=100`,
      "--jq",
      ".variables[].name"
    ]);
    if (/AZURE_/.test(varsRaw)) provider = "azure";
    else if (/AWS_/.test(varsRaw)) provider = "aws";
    else if (varsRaw.split(/\r?\n/).includes(PLUGIN_CLOUD_VARIABLE)) {
      const name = await dependencies.ghOrThrow([
        "api",
        `${variables}/${PLUGIN_CLOUD_VARIABLE}`,
        "--jq",
        ".value"
      ]);
      provider = pluginCloudOf({ [PLUGIN_CLOUD_VARIABLE]: name.trim() });
    }
  } catch {
    provider = "";
  }

  const ids: string[] = [];
  const readIds = async (page: number): Promise<boolean> => {
    const idsRaw = await dependencies.ghOrThrow([
      "api",
      `/repos/${repo}/deployments?per_page=100&environment=${encodeURIComponent(
        environment
      )}${page === 1 ? "" : `&page=${page}`}`,
      "--jq",
      ".[].id"
    ]);
    const next = idsRaw ? idsRaw.split("\n").filter(Boolean) : [];
    if (
      next.some((id) => ids.includes(id)) ||
      new Set(next).size !== next.length
    )
      throw new Error(
        "GitHub deployment history changed during pagination. Refresh and retry."
      );
    ids.push(...next);
    return next.length === 100;
  };
  let more = await readIds(1);

  const resolveRecord = async (id: string): Promise<DeploymentRecord> => {
    const latestStatusRaw = await dependencies.ghOrThrow([
      "api",
      `/repos/${repo}/deployments/${id}/statuses?per_page=1`,
      "--jq",
      '(.[0].state // "") + "\\t" + (.[0].log_url // .[0].target_url // "") + "\\t" + (.[0].description // "")'
    ]);
    const [state = "", latestLogUrl = "", description = ""] =
      latestStatusRaw.split("\t");
    if (
      state === "inactive" &&
      description === ABANDONED_DEPLOYMENT_DESCRIPTION
    ) {
      return {
        id,
        state,
        description,
        runUrl: "",
        workflow: "unknown",
        runStatus: "",
        runConclusion: ""
      };
    }
    let logUrl = latestLogUrl;
    if (!logUrl) {
      logUrl = await dependencies.ghOrThrow([
        "api",
        `/repos/${repo}/deployments/${id}/statuses?per_page=100`,
        "--jq",
        '[.[] | (.log_url // .target_url // "") | select(. != "")][0] // ""'
      ]);
    }
    let starting = false;
    if (!logUrl) {
      const createdAt = Date.parse(
        await dependencies.ghOrThrow([
          "api",
          `/repos/${repo}/deployments/${id}`,
          "--jq",
          '.created_at // ""'
        ])
      );
      starting =
        Math.abs((dependencies.now ?? Date.now)() - createdAt) <
        STARTING_RECORD_MS;
    }
    let runUrl = "";
    const matchedRunId = deploymentRunId(repo, logUrl);
    if (matchedRunId) {
      runUrl = `https://github.com/${repo}/actions/runs/${matchedRunId}`;
    } else if (/^https?:\/\//.test(logUrl)) {
      runUrl = logUrl;
    }

    let runPath = "";
    let runStatus = "";
    let runConclusion = "";
    let runAttempt: number | undefined;
    let headSha: string | undefined;
    let runTitle: string | undefined;
    let runEvent: string | undefined;
    let runRepository: string | undefined;
    let confirmedRunId: number | undefined;
    if (matchedRunId) {
      const runInfo = await dependencies.ghOrThrow([
        "api",
        `/repos/${repo}/actions/runs/${matchedRunId}`,
        "--jq",
        '(.path // "") + "\\t" + (.status // "") + "\\t" + (.conclusion // "") + "\\t" + ((.run_attempt // 0) | tostring) + "\\t" + (.head_sha // "") + "\\t" + (.display_title // "") + "\\t" + ((.id // 0) | tostring) + "\\t" + (.repository.full_name // "") + "\\t" + (.event // "")'
      ]);
      const [
        path = "",
        status = "",
        conclusion = "",
        attempt = "",
        sha = "",
        title = "",
        id = "",
        repository = "",
        event = ""
      ] = runInfo.split("\t");
      runPath = path;
      runStatus = status;
      runConclusion = conclusion;
      if (/^[1-9]\d*$/.test(attempt) && Number.isSafeInteger(Number(attempt)))
        runAttempt = Number(attempt);
      if (/^[a-f0-9]{40}$/.test(sha)) headSha = sha;
      runTitle = title;
      runEvent = event;
      runRepository = repository;
      if (Number(id) === matchedRunId) confirmedRunId = matchedRunId;
    }
    const workflow = classifyDeploymentWorkflow(
      !!matchedRunId,
      runPath,
      dependencies.deployWorkflowFile,
      dependencies.deleteWorkflowFile
    );

    return {
      id,
      state,
      description,
      runUrl,
      workflow,
      runStatus,
      runConclusion,
      runAttempt,
      headSha,
      runTitle,
      runPath,
      runEvent,
      runRepository,
      runId: confirmedRunId,
      ...(starting ? { starting } : {})
    };
  };

  const decide = async (record: DeploymentRecord) => {
    const context: {
      identity: DeploymentApplicationIdentity;
      environment: string;
      provider: string;
    } = {
      identity: {
        state: "unavailable",
        reason: "Application identity has not been verified."
      },
      environment,
      provider
    };
    const row = selectDeploymentRecord(record, context);
    if (!row || row === "skip") return row;
    const runId = deploymentRunId(repo, row.runUrl);
    if (
      runId &&
      (record.workflow === "deploy" || record.workflow === "delete")
    ) {
      let identity = await dependencies.readApplicationIdentity(
        repo,
        environment,
        runId,
        record.workflow,
        runIsActive(record)
      );
      // The run's title names the application it was dispatched for. It is
      // shown while the run hasn't reported one, but never authorizes a delete.
      if (identity.state === "pending" && record.runTitle) {
        const declared = parseWorkflowApplicationTitle(
          record.runTitle,
          environment,
          record.workflow
        )?.application;
        if (declared) identity = { ...identity, application: declared };
      }
      context.identity = identity;
    }
    return selectDeploymentRecord(record, context);
  };

  // A run that failed before it changed anything doesn't replace the older
  // deployment it left running. Every record of that run (the dispatcher's
  // detect job has one too) is skipped, and the newest one becomes a note on
  // the row that is shown instead.
  const stoppedRuns = new Map<string, Promise<boolean>>();
  interface StoppedRun {
    record: DeploymentRecord;
    workflow: "deploy" | "delete";
    runAttempt: number;
  }
  const stoppedRun = async (
    record: DeploymentRecord
  ): Promise<StoppedRun | null> => {
    const { runId, workflow } = record;
    const attempts = preflightAttemptsToInspect({
      status: record.runStatus,
      conclusion: record.runConclusion,
      attempt: record.runAttempt
    });
    if (
      !attempts ||
      runId === undefined ||
      (workflow !== "deploy" && workflow !== "delete") ||
      record.runRepository?.toLowerCase() !== repo.toLowerCase()
    )
      return null;
    const key = `${runId}:${attempts}`;
    let result = stoppedRuns.get(key);
    if (!result) {
      result = Promise.all(
        Array.from({ length: attempts }, async (_, index): Promise<unknown> =>
          JSON.parse(
            await dependencies.ghOrThrow([
              "api",
              `/repos/${repo}/actions/runs/${runId}/attempts/${index + 1}/jobs?per_page=100`,
              "--jq",
              "{total_count, jobs: [.jobs[] | {status, steps: [(.steps // [])[] | {name, conclusion}]}]}"
            ])
          )
        )
      ).then(runStoppedBeforeChanges);
      stoppedRuns.set(key, result);
    }
    return (await result) ? { record, workflow, runAttempt: attempts } : null;
  };
  let stopped: StoppedRun | undefined;
  const skipStopped = async (record: DeploymentRecord): Promise<boolean> => {
    const run = await stoppedRun(record);
    if (run) stopped ??= run;
    return run !== null;
  };
  const settle = async (
    deployment: DeploymentRow | null,
    record?: DeploymentRecord
  ): Promise<EnvironmentDeploymentListing> => {
    if (!stopped) return finish(deployment, record);
    if (deployment)
      return finish(
        {
          ...deployment,
          preflightFailure: {
            workflow: stopped.workflow,
            runUrl: stopped.record.runUrl
          },
          deleteAnchor: {
            deploymentId: stopped.record.id,
            runUrl: stopped.record.runUrl,
            runAttempt: stopped.runAttempt
          }
        },
        record
      );
    // Nothing older is deployed, so the failed run is shown as it was before
    // runs were skipped, with its own cleanup evidence.
    const own = await decide(stopped.record);
    if (own === "skip" || !own) return finish(null, stopped.record);
    const recovery =
      stopped.record.runId === undefined ?
        undefined
      : stoppedRecoveries.get(stopped.record.runId);
    if (!recovery) return finish(own, stopped.record);
    const others = [...stoppedRecoveries.values()].filter(
      (other) => other.runId !== recovery.runId
    );
    return finish(
      withRecovery(own, {
        ...recovery,
        ...(others.length ? { preflightRuns: preflightRunsOf(others) } : {})
      }),
      stopped.record
    );
  };
  type Recovery = NonNullable<DeploymentRow["recovery"]>;
  const stoppedRecoveries = new Map<number, Recovery>();
  const preflightRunsOf = (runs: readonly Recovery[]) =>
    runs.map(({ runId, runAttempt, revision, deploymentIds }) => ({
      runId,
      runAttempt,
      revision,
      deploymentIds
    }));
  const withRecovery = (
    deployment: DeploymentRow,
    recovery: Recovery
  ): DeploymentRow => {
    recovery.confirmation = cleanupConfirmation(
      repo,
      environment,
      recovery.runId,
      recovery.runAttempt,
      deployment.app
    );
    recovery.canMarkCleanupComplete &&=
      deployment.identity?.state !== "unavailable" ||
      deployment.identity.readFailed !== true;
    deployment.recovery = recovery;
    return deployment;
  };
  const resolved = new Map<string, Promise<DeploymentRecord>>();
  const readRecord = (id: string): Promise<DeploymentRecord> => {
    let result = resolved.get(id);
    if (!result) {
      result = resolveRecord(id);
      resolved.set(id, result);
    }
    return result;
  };
  const records: DeploymentRecord[] = [];
  const isVerifiedActive = (record: DeploymentRecord): boolean => {
    return (
      (record.workflow === "deploy" || record.workflow === "delete") &&
      // resolveRecord only sets runId after matching the repository-bound URL.
      record.runId !== undefined &&
      record.runRepository?.toLowerCase() === repo.toLowerCase() &&
      runIsActive(record) &&
      record.description !== ABANDONED_DEPLOYMENT_DESCRIPTION &&
      !record.description.startsWith("Radius cleanup v1 ")
    );
  };
  const first = ids[0] ? await readRecord(ids[0]) : undefined;
  if (first) {
    // The newest record decides while its run starts; older history can't
    // change that answer.
    if (first.starting) {
      const starting = await decide(first);
      if (starting && starting !== "skip") return finish(starting, first);
    }
    if (isVerifiedActive(first)) {
      const active = await decide(first);
      if (active !== "skip") return finish(active, first);
    }
    if (
      (first.state === "inactive" &&
        first.description === ABANDONED_DEPLOYMENT_DESCRIPTION) ||
      (first.workflow === "delete" && first.runConclusion === "success")
    )
      return finish(null);
    if (
      first.state === "success" &&
      first.workflow === "deploy" &&
      first.runConclusion === "success"
    ) {
      const healthy = await decide(first);
      if (healthy && healthy !== "skip" && healthy.identity?.state === "known")
        return finish(healthy, first);
    }
  }
  let nextPage = 2;
  let offset = 0;
  let stopHistory = false;
  let needsRecovery = false;
  while (!stopHistory) {
    if (offset === ids.length) {
      if (!more) break;
      if (purpose === "listing")
        return { ...(await settle(null)), incomplete: true };
      if (nextPage > 20)
        throw new Error(
          "Deployment history exceeds the recovery read budget. Tracking was not changed."
        );
      more = await readIds(nextPage++);
    }
    const batch = await Promise.allSettled(
      ids
        .slice(offset, offset + dependencies.maxParallelRecords)
        .map(readRecord)
    );
    offset += batch.length;
    for (const result of batch) {
      if (result.status === "rejected") throw result.reason;
      const record = result.value;
      if (!needsRecovery && isVerifiedActive(record)) {
        const active = await decide(record);
        if (active !== "skip") return settle(active, record);
      }
      records.push(record);
      if (
        (record.state === "inactive" &&
          record.description === ABANDONED_DEPLOYMENT_DESCRIPTION) ||
        (record.workflow === "delete" && record.runConclusion === "success")
      ) {
        stopHistory = true;
        break;
      }
      if (
        purpose === "listing" &&
        !needsRecovery &&
        !record.description.startsWith("Radius cleanup v1 ")
      ) {
        if (await skipStopped(record)) continue;
        const deployment = await decide(record);
        if (deployment !== "skip") return settle(deployment, record);
      }
      if (
        record.workflow !== "unrelated" ||
        record.description.startsWith("Radius cleanup v1 ")
      ) {
        needsRecovery = true;
      }
    }
  }
  const skipped = new Set<number>();
  for (const record of records) {
    const runId = deploymentRunId(repo, record.runUrl);
    if (runId && skipped.has(runId)) continue;
    const group =
      runId ?
        records.filter(
          (candidate) => deploymentRunId(repo, candidate.runUrl) === runId
        )
      : [];
    if (
      group.some(
        (candidate) =>
          candidate.workflow !== record.workflow ||
          candidate.runId !== record.runId ||
          candidate.runRepository?.toLowerCase() !==
            record.runRepository?.toLowerCase() ||
          candidate.runAttempt !== record.runAttempt ||
          candidate.headSha !== record.headSha ||
          candidate.runStatus !== record.runStatus ||
          candidate.runConclusion !== record.runConclusion
      )
    )
      throw new Error(
        "The workflow run changed while resolving deployment history. Refresh and retry."
      );
    const attempt = record.runAttempt;
    const recovery: Recovery | undefined =
      (
        runId !== null &&
        attempt !== undefined &&
        record.headSha !== undefined &&
        record.runId === runId &&
        record.runRepository?.toLowerCase() === repo.toLowerCase()
      ) ?
        {
          runId,
          runAttempt: attempt,
          revision: cleanupRevision(repo, environment, runId, group),
          deploymentIds: group.map((candidate) => candidate.id),
          confirmation: "",
          canMarkCleanupComplete:
            record.runStatus === "completed" && Boolean(record.runConclusion)
        }
      : undefined;
    if (
      recovery &&
      group.every(
        (candidate) =>
          candidate.state === "inactive" &&
          candidate.description === cleanupMarker(recovery)
      )
    ) {
      skipped.add(recovery.runId);
      continue;
    }
    // Checked after cleanup markers, so a run already marked stays hidden.
    if (await skipStopped(record)) {
      if (runId) skipped.add(runId);
      if (recovery) stoppedRecoveries.set(recovery.runId, recovery);
      continue;
    }
    const deployment = await decide(record);
    if (deployment === "skip") continue;
    if (deployment && recovery) {
      withRecovery(deployment, recovery);
      // Cleanup of this row also marks the runs above it that changed
      // nothing, so none of them becomes the current row afterwards.
      if (stoppedRecoveries.size)
        recovery.preflightRuns = preflightRunsOf([
          ...stoppedRecoveries.values()
        ]);
    }
    return settle(deployment, record);
  }
  return settle(null);
}

export function createDeploymentLookup(
  dependencies: Omit<DeploymentResolverDependencies, "maxParallelRecords"> & {
    maxParallelRecords?: number;
    repository: Pick<
      ReturnType<typeof createDeploymentRepository>,
      "readJson" | "readContentResult"
    >;
  }
) {
  const resolverDependencies = {
    ...dependencies,
    maxParallelRecords: dependencies.maxParallelRecords ?? 10
  };

  function inspectRepoApplication(repo: string, branch: string) {
    async function readRevision(ref: string): Promise<string | null> {
      const { ok, json } = await dependencies.repository.readJson(
        `/repos/${repo}/commits/${encodeURIComponent(ref)}`
      );
      return (
          ok &&
            json &&
            typeof json === "object" &&
            "sha" in json &&
            typeof json.sha === "string" &&
            /^[a-f0-9]{40}$/i.test(json.sha)
        ) ?
          json.sha
        : null;
    }

    let revision: Promise<string | null> | undefined;
    return inspectApplicationDefinition(repo, branch, async (path, ref) => {
      try {
        const sha = await (revision ??= readRevision(ref));
        if (!sha) return { kind: "unavailable" };
        const file = await dependencies.repository.readContentResult(
          `/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(sha)}`
        );
        if (file.content !== null)
          return { kind: "read", source: file.content };
        // GitHub also returns 404 if the revision is no longer accessible.
        if (file.status === 404 && (await readRevision(sha)) === sha)
          return { kind: "missing" };
        return { kind: "unavailable" };
      } catch {
        return { kind: "unavailable" };
      }
    });
  }

  async function resolveRepoAppName(
    repo: string,
    branch: string
  ): Promise<string> {
    const inspected = await inspectRepoApplication(repo, branch);
    return inspected.kind === "defined" ?
        inspected.name
      : inspected.fallbackName;
  }

  return {
    inspectRepoApplication,
    resolveRepoAppName,
    listEnvDeployment: (repo: string, environment: string, appName: string) =>
      listEnvironmentDeployment(
        repo,
        environment,
        appName,
        resolverDependencies
      ),
    resolveEnvDeployment: (
      repo: string,
      environment: string,
      appName: string
    ) =>
      resolveEnvironmentDeployment(
        repo,
        environment,
        appName,
        resolverDependencies
      )
  };
}
