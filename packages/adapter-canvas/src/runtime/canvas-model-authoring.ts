import { redactCredentials } from "@radius-project/core";
import { appModelTargetKey } from "../app-model-authoring-failure.js";
import type { CanvasState } from "../shared.js";
import type { RadiusExtensionDependencies } from "./dependencies.js";
import {
  createModelAuthoringOwner,
  type AuthoringEvents
} from "./model-authoring-owner.js";
import { errorMessage } from "./util.js";
import {
  beginManagedModel,
  readCanvasAuthoringBootstrap
} from "./managed-model-validator.js";
import type {
  CommittedModelIdentity,
  ObservedModelFile
} from "../../../../extensions/radius/skills/radius-app-bicep/scripts/app-model-staging.mjs";

export { readCanvasAuthoringBootstrap } from "./managed-model-validator.js";

export function createCanvasModelAuthoring(
  deps: Pick<
    RadiusExtensionDependencies,
    | "beginManagedModel"
    | "appModel"
    | "servers"
    | "process"
    | "logError"
    | "clock"
  >,
  workspaceState: () => Promise<CanvasState>
) {
  const owner = createModelAuthoringOwner({
    staging: deps.beginManagedModel,
    now: () => deps.clock.now(),
    warnRevisionUnavailable: () =>
      deps.logError("Could not verify the saved Radius authoring source."),
    async resolveTarget() {
      const state = await workspaceState();
      const {
        workspaceRepo: repo,
        workspaceBranch: branch,
        workspacePath: workspace
      } = state;
      if (!repo || !branch || !workspace) return null;
      const sourceRevision =
        await deps.appModel.workspaceSourceRevision(workspace);
      const latest = await workspaceState();
      if (
        latest.workspaceRepo !== repo ||
        latest.workspaceBranch !== branch ||
        latest.workspacePath !== workspace
      )
        return null;
      return { repo, branch, workspace, sourceRevision };
    }
  });

  const panels = new WeakMap<CanvasState, Set<string> | null>();
  const panelRequests = (state: CanvasState): Set<string> | null => {
    const active = panels.get(state);
    if (active !== undefined) return active;
    const created = new Set<string>();
    panels.set(state, created);
    return created;
  };

  return {
    owner,
    selectionChanged(state: CanvasState): void {
      for (const token of panels.get(state) ?? []) owner.retireStale(token);
    },
    openPanel(state: CanvasState): void {
      if (panels.get(state) === null) panels.set(state, new Set());
    },
    closePanel(state: CanvasState): void {
      const active = panelRequests(state);
      panels.set(state, null);
      for (const token of active ?? []) {
        try {
          owner.retire(token);
        } catch (error) {
          deps.logError(
            `Could not cancel Radius canvas authoring: ${redactCredentials(errorMessage(error))}`
          );
        }
      }
    },
    capturePanel(state: CanvasState): () => boolean {
      const active = panelRequests(state);
      return () => active !== null && panels.get(state) === active;
    },
    begin(
      state: CanvasState,
      repo: string,
      branch: string,
      token: string,
      revision: string | undefined,
      skillHandoff: string,
      selectionIsCurrent: () => boolean,
      settled?: (promoted: boolean, identity?: CommittedModelIdentity) => void,
      mode?: "missing" | "refresh",
      observed?: readonly ObservedModelFile[],
      events?: AuthoringEvents
    ): string {
      const instanceId = state.canvasInstanceId;
      const workspace = state.workspacePath;
      const key = appModelTargetKey(repo, branch);
      const active = panelRequests(state);
      const current = () =>
        active !== null &&
        panels.get(state) === active &&
        !!instanceId &&
        deps.servers.get(instanceId)?.state === state &&
        state.workspacePath === workspace &&
        selectionIsCurrent() &&
        state.appModelAttemptTokens?.[key] === token;
      const bootstrap = readCanvasAuthoringBootstrap(skillHandoff);
      // The packaged bootstrap carries a specific stop instruction for this case.
      if (bootstrap.node === null) {
        settled?.(false);
        return skillHandoff;
      }
      if (!active || !workspace || !revision) {
        throw new Error(
          "Cannot establish the managed Radius authoring source or validator."
        );
      }
      const stagingDir = beginManagedModel(
        owner,
        bootstrap,
        (...args) => deps.process.runValidator(...args),
        token,
        {
          repo: state.workspaceRepo || repo,
          branch: state.workspaceBranch || branch,
          workspace,
          sourceRevision: revision
        },
        current,
        (promoted, identity) => {
          active.delete(token);
          if (identity) settled?.(promoted, identity);
          else settled?.(promoted);
        },
        mode,
        observed,
        events
      );
      active.add(token);
      return JSON.stringify({
        ...bootstrap.handoff,
        repoPath: workspace,
        managedAuthoring: { requestToken: token, stagingDir }
      });
    }
  };
}
