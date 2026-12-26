// Whether a modeling run is already under way for a repo and branch.
//
// The graph routes ask the agent to author .radius/app.bicep whenever a render
// finds no model. That question is only worth asking when nobody is already
// answering it: a handoff raised while a run is in flight arrives after the run
// finishes and asks for work that was just done, which regenerates the model
// and overwrites what the first run wrote.
//
// Two signals, because neither covers the whole run on its own:
//
//   * Handing the skill over is the earliest moment the extension can observe:
//     the Canvas delivering a missing-model handoff, or `radius_generate_app`
//     returning the bootstrap to an agent that called it. Neither says
//     anything about when the run ends, so the announcement is only trusted
//     for a bounded window.
//   * `.radius/.staging-<runId>/` is definitive at both ends — a run creates it
//     before it writes anything and removes it when it publishes or aborts —
//     but it does not exist until the run calls `--begin`, and it exists only
//     for a run staging into the workspace checkout.
//
// The announcement therefore bridges the gap up to the staging directory, and
// the staging directory carries the rest of the run.

import {
  GRAPH_APP_BICEP_IDLE_TIMEOUT_MS,
  GRAPH_APP_BICEP_MAX_WAIT_MS
} from "../graph-progress-contract.js";

// These signals suppress the recovery handoff, so each must expire before the
// graph's corresponding wait budget. The remaining minute lets the live page
// poll again and enqueue recovery before its own terminal timeout.
export const MODELING_ANNOUNCEMENT_TTL_MS =
  GRAPH_APP_BICEP_IDLE_TIMEOUT_MS - 60_000;
export const MODELING_STAGING_ACTIVITY_TTL_MS =
  GRAPH_APP_BICEP_MAX_WAIT_MS - 60_000;

export interface ModelingAnnouncement {
  repo: string;
  branch: string;
}

export interface ModelingWorkspace {
  repo: string;
  branch: string;
  path?: string | null;
  waitStartedAtMs?: number;
}

export interface ModelingActivityDependencies {
  now(): number;
  // Newest filesystem activity from a run staging into the workspace checkout,
  // or null when none is observable. Must answer null for a target that is not
  // the workspace, because local staging directories say nothing about a remote
  // branch or a different repository.
  observeStagedRun(
    repo: string,
    branches: ReadonlyArray<string>,
    workspace: ModelingWorkspace,
    strict?: boolean
  ): Promise<number | null>;
}

export interface ModelingActivity {
  announce(announcement: ModelingAnnouncement): () => void;
  release(announcement: ModelingAnnouncement): void;
  inFlight(
    repo: string,
    branches: ReadonlyArray<string>,
    workspace: ModelingWorkspace
  ): Promise<boolean>;
  // True only when the probe could read the workspace and saw no recent
  // modeling: the evidence needed before a registered run is replaced.
  idle(
    repo: string,
    branches: ReadonlyArray<string>,
    workspace: ModelingWorkspace
  ): Promise<boolean>;
}

export async function observeWorkspaceModelingRun(
  repo: string,
  branches: ReadonlyArray<string>,
  workspace: ModelingWorkspace,
  modelingRunLastActivityAtMs: (
    workspacePath: string | null | undefined,
    managedStage?: string,
    strict?: boolean
  ) => Promise<number | null>,
  liveStage?: (workspacePath: string | null | undefined) => string | undefined,
  // Report an unreadable workspace instead of answering "no activity".
  strict = false
): Promise<number | null> {
  if (
    !repo ||
    !workspace.repo ||
    workspace.repo !== repo ||
    !branches.some((branch) => branch === workspace.branch)
  ) {
    if (strict)
      throw new Error("The modeling target is not the workspace checkout.");
    return null;
  }
  const stage = liveStage?.(workspace.path);
  if (!stage)
    return modelingRunLastActivityAtMs(workspace.path, undefined, strict);
  const activity = await modelingRunLastActivityAtMs(
    workspace.path,
    stage,
    strict
  );
  return liveStage?.(workspace.path) === stage ?
      activity
    : modelingRunLastActivityAtMs(workspace.path, undefined, strict);
}

// Bounds the announcement map. One entry per repo+branch modeled in this
// process, so this is a ceiling against a pathological caller rather than an
// expected limit.
const ANNOUNCEMENT_LIMIT = 100;

export function createModelingActivity(
  deps: ModelingActivityDependencies
): ModelingActivity {
  const announcements = new Map<string, { atMs: number }>();
  const keyFor = (repo: string, branch: string): string => `${repo}::${branch}`;

  // Bounds the map against a pathological caller. Expiry itself is enforced when
  // an announcement is read, so this only has to stop unbounded growth.
  const trim = (): void => {
    for (const key of announcements.keys()) {
      if (announcements.size <= ANNOUNCEMENT_LIMIT) break;
      announcements.delete(key);
    }
  };

  const announced = (
    nowMs: number,
    repo: string,
    branches: ReadonlyArray<string>,
    workspace: ModelingWorkspace
  ): boolean => {
    if (
      workspace.waitStartedAtMs !== undefined &&
      nowMs - workspace.waitStartedAtMs >= MODELING_ANNOUNCEMENT_TTL_MS
    ) {
      return false;
    }
    return branches.some((branch) => {
      const entry = announcements.get(keyFor(repo, branch));
      return !!entry && nowMs - entry.atMs < MODELING_ANNOUNCEMENT_TTL_MS;
    });
  };

  const stagedActivity = async (
    repo: string,
    branches: ReadonlyArray<string>,
    workspace: ModelingWorkspace,
    strict = false
  ): Promise<"active" | "idle" | "unknown"> => {
    let activityAtMs: number | null;
    try {
      activityAtMs = await deps.observeStagedRun(
        repo,
        branches,
        workspace,
        strict
      );
    } catch {
      return "unknown";
    }
    return (
        activityAtMs !== null &&
          deps.now() - activityAtMs < MODELING_STAGING_ACTIVITY_TTL_MS &&
          (workspace.waitStartedAtMs === undefined ||
            deps.now() - workspace.waitStartedAtMs <
              MODELING_STAGING_ACTIVITY_TTL_MS)
      ) ?
        "active"
      : "idle";
  };

  return {
    announce({ repo, branch }: ModelingAnnouncement): () => void {
      if (!repo || !branch) return () => {};
      const key = keyFor(repo, branch);
      const entry = { atMs: deps.now() };
      announcements.delete(key);
      announcements.set(key, entry);
      trim();
      return () => {
        if (announcements.get(key) === entry) announcements.delete(key);
      };
    },

    release({ repo, branch }: ModelingAnnouncement): void {
      announcements.delete(keyFor(repo, branch));
    },

    async inFlight(
      repo: string,
      branches: ReadonlyArray<string>,
      workspace: ModelingWorkspace
    ): Promise<boolean> {
      if (!repo) return false;
      if (announced(deps.now(), repo, branches, workspace)) return true;
      // A probe that cannot answer must not claim a run is in flight: this
      // suppresses the authoring handoff, so an unreadable workspace has to
      // leave the question askable rather than silence it.
      return (await stagedActivity(repo, branches, workspace)) === "active";
    },

    async idle(
      repo: string,
      branches: ReadonlyArray<string>,
      workspace: ModelingWorkspace
    ): Promise<boolean> {
      if (!repo || announced(deps.now(), repo, branches, workspace))
        return false;
      return (await stagedActivity(repo, branches, workspace, true)) === "idle";
    }
  };
}
