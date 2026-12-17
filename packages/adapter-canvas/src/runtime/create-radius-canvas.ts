// createRadiusCanvas — builds the "radius" canvas definition (metadata, the 2
// actions, open/onClose) from RADIUS_ACTION_DECLARATIONS plus a
// RadiusExtensionDependencies dependency object. No SDK import, no I/O at
// module load, and no joinSession: constructing the canvas only wires
// closures — every closure's first real I/O happens when the SDK later
// invokes a handler (after the production entry has attached a real session).

import {
  RADIUS_CANVAS_ID,
  RADIUS_CANVAS_DISPLAY_NAME,
  RADIUS_CANVAS_DESCRIPTION,
  RADIUS_ACTION_DECLARATIONS,
  buildRadiusCanvasInputSchema
} from "./declarations.js";
import { record, optionalString, errorMessage } from "./util.js";
import { DEFAULT_CANVAS_PAGE } from "./hooks.js";
import { reloadCanvasInstance } from "./canvas-lifecycle.js";
import {
  createGraphContextHelpers,
  createRuntimeGraphOrchestrator
} from "./graph-context.js";
import type { RadiusExtensionDependencies } from "./dependencies.js";
import {
  createRadiusCanvasInstanceRegistry,
  type RadiusCanvasInstanceRegistry
} from "./canvas-instance-registry.js";
import type { CanvasGraphResource, CanvasState } from "../shared.js";
import {
  asGraphModelingFailure,
  GraphModelingFailure
} from "../graph-modeling-failure.js";
import {
  beginGraphRepairAttempt,
  clearGraphRepairAttempt,
  graphRepairHandoffMessage
} from "../graph-model-repair.js";

const MAX_DEFERRED_ENVIRONMENT_CLOSE_MS = 46 * 60 * 1000;

// The Radius application resource owns the model, not a service's source, so it
// never counts as missing a code reference. Matched as a whole type segment with
// an optional API version so only `<namespace>/applications` is excluded and a
// workload type is never swept up by a loose substring.
const APPLICATION_RESOURCE_TYPE = /\/applications(@|$)/i;

interface CanvasContext {
  extensionId: string;
  canvasId: string;
  instanceId: string;
  // Host-supplied JSON of any shape; every consumer narrows it via record().
  input?: unknown;
}

// Mirrors server.ts's isCurrentSourceRefToken: true only when `token` is
// non-empty and still matches the view's live context token. Kept local
// (rather than injected) since it is pure logic over the CanvasState already
// in scope, with no I/O.
function isCurrentSourceRefToken(
  state: CanvasState,
  view: "graph" | "planned" | "diff",
  token: unknown
): boolean {
  return !!token && state?.sourceRefContexts?.[view]?.token === token;
}

// Everything below this line is created by createRadiusCanvas so it can close
// over `deps` instead of module-level imports of server.ts/gh.ts/workspace.ts.
export function createRadiusCanvas(
  deps: RadiusExtensionDependencies,
  authoring: {
    openPanel(state: CanvasState): void;
    closePanel(state: CanvasState): void;
  },
  canvasInstances: RadiusCanvasInstanceRegistry = createRadiusCanvasInstanceRegistry()
) {
  const closeGenerations = new Map<string, number>();
  const { workspaceState, readBicepForBranch } =
    createGraphContextHelpers(deps);

  const declarationByName = new Map(
    RADIUS_ACTION_DECLARATIONS.map((decl) => [decl.name, decl])
  );

  const actions = [
    {
      ...declarationByName.get("get_graph_resources")!,
      handler: async (ctx: CanvasContext) => {
        const entry = await deps.getOrCreateServer(ctx.instanceId);
        const input = record(ctx.input);
        const result = deps.sourceRefs.getSourceRefResources(
          entry,
          optionalString(input.view) || undefined
        );
        if (!result.ready) {
          return {
            ready: false,
            resources: [],
            message:
              "Graph has not been built yet. Open the graph page and wait for it to load, then try again."
          };
        }
        const missingOnly = input.missingOnly !== false;
        if (!result.context) {
          return {
            ready: false,
            resources: [],
            message: "Graph context is unavailable."
          };
        }
        const resources =
          missingOnly ?
            result.resources.filter(
              (r) =>
                !r.codeReference &&
                !APPLICATION_RESOURCE_TYPE.test(r.type || "")
            )
          : result.resources;
        return {
          ready: true,
          view: result.view,
          contextToken: result.context.token,
          repo: result.context.repo,
          branch: result.context.branch || null,
          baseBranch: result.context.baseBranch || null,
          headBranch: result.context.headBranch || null,
          resources: resources.map((r) => ({
            name: r.name,
            type: r.type,
            id: r.id,
            codeReference: r.codeReference || null
          }))
        };
      }
    },
    {
      ...declarationByName.get("update_source_refs")!,
      handler: async (ctx: CanvasContext) => {
        const entry = await deps.getOrCreateServer(ctx.instanceId);
        const input = record(ctx.input);
        const contextToken = input.contextToken;
        if (!contextToken || typeof contextToken !== "string") {
          return {
            error: "contextToken is required",
            updated: 0,
            queued: 0,
            skipped: 0
          };
        }
        const refs = input.refs;
        if (!Array.isArray(refs) || refs.length === 0) {
          return {
            error: "refs array is required",
            updated: 0,
            queued: 0,
            skipped: 0
          };
        }
        const parsedRefs = refs.flatMap((value) => {
          const fields = record(value);
          const id = optionalString(fields.id);
          const codeReference = optionalString(fields.codeReference);
          return id && codeReference ? [{ id, codeReference }] : [];
        });
        const result = deps.sourceRefs.updateSourceRefs(
          entry,
          contextToken,
          parsedRefs
        );
        if (result.error) return result;
        const page = result.view === "diff" ? "graph-diff" : result.view;
        entry.url = `${entry.baseUrl}/?page=${page}&sourceRefs=${Date.now()}`;
        await reloadCanvasInstance(deps.session.get(), ctx, { page });
        return {
          ...result,
          message: `Updated ${result.updated} resource(s); queued ${result.queued}; skipped ${result.skipped}.`,
          url: entry.url
        };
      }
    }
  ];

  const canvas = {
    id: RADIUS_CANVAS_ID,
    displayName: RADIUS_CANVAS_DISPLAY_NAME,
    description: RADIUS_CANVAS_DESCRIPTION,
    inputSchema: buildRadiusCanvasInputSchema(DEFAULT_CANVAS_PAGE),
    actions,
    open: async (ctx: CanvasContext) => {
      const activeInstanceId = canvasInstances.claim(ctx.instanceId);
      if (activeInstanceId !== ctx.instanceId) {
        throw new Error(
          `Radius canvas instance ${activeInstanceId} is already open; reuse it instead of opening ${ctx.instanceId}.`
        );
      }
      const openGeneration = (closeGenerations.get(ctx.instanceId) || 0) + 1;
      closeGenerations.set(ctx.instanceId, openGeneration);
      const input = record(ctx.input);
      const page = optionalString(input.page) || DEFAULT_CANVAS_PAGE;
      let entry;
      try {
        entry = await deps.getOrCreateServer(ctx.instanceId, page);
      } catch (error) {
        if (!deps.servers.has(ctx.instanceId)) {
          canvasInstances.release(ctx.instanceId);
        }
        throw error;
      }
      const isCurrentOpen = () =>
        deps.servers.get(ctx.instanceId) === entry &&
        closeGenerations.get(ctx.instanceId) === openGeneration;
      if (!isCurrentOpen()) return { title: "Radius", url: entry.url };
      authoring.openPanel(entry.state);
      entry.state.canvasInstanceId = ctx.instanceId;
      entry.state.activeGraphView =
        page === "graph-diff" ? "diff"
        : page === "planned" ? "planned"
        : page === "graph" ? "graph"
        : entry.state.activeGraphView;
      if (!deps.session.tryGet()) {
        // The host restores a panel that was open before the extension
        // restarted by calling open() while joinSession() is still in flight.
        // The workspace context comes from the session, so answer with the URL
        // now (the host may be waiting on this reply to finish the join) and
        // resolve the context once the session attaches. Only the current open
        // clears the flag, once it has resolved the context or failed to, so a
        // superseded restore cannot end the wait early.
        entry.state.contextRestoring = true;
        void deps.session
          .whenAttached()
          .then(async () => {
            if (isCurrentOpen()) await canvas.open(ctx);
          })
          .catch((error: unknown) => {
            deps.logError(
              `Could not restore the Radius canvas ${ctx.instanceId}: ${errorMessage(error)}`
            );
          });
        return { title: "Radius", url: entry.url };
      }
      const previousExplicitContext =
        entry.state.contextBranchSource === "explicit" ?
          {
            repo: entry.state.contextRepo,
            branch: entry.state.contextBranch
          }
        : undefined;
      let workspace;
      try {
        workspace = await workspaceState();
      } catch (error) {
        if (isCurrentOpen()) delete entry.state.contextRestoring;
        throw error;
      }
      if (!isCurrentOpen()) return { title: "Radius", url: entry.url };
      Object.assign(entry.state, workspace);
      const inputRepo = optionalString(input.repo);
      const inputBranch = optionalString(input.branch);
      if (inputRepo) {
        entry.state.contextRepo = inputRepo;
        // An explicit branch can name another branch of the workspace repository.
        // Only an omitted branch means "use the checked-out worktree branch".
        entry.state.contextBranch =
          inputBranch ||
          (inputRepo === workspace.workspaceRepo ?
            workspace.workspaceBranch
          : "main");
        entry.state.contextBranchSource =
          !inputBranch && inputRepo === workspace.workspaceRepo ?
            "workspace"
          : "explicit";
      } else if (inputBranch) {
        // Omitting the repository selects the current context repository, but an
        // explicitly named branch still identifies the remote selection to use.
        entry.state.contextBranch = inputBranch;
        entry.state.contextBranchSource = "explicit";
      } else if (previousExplicitContext) {
        entry.state.contextRepo = previousExplicitContext.repo;
        entry.state.contextBranch = previousExplicitContext.branch;
        entry.state.contextBranchSource = "explicit";
      } else {
        entry.state.contextBranchSource = "workspace";
      }
      if (
        !inputRepo &&
        !entry.state.contextRepo &&
        deps.session.get().workspacePath
      ) {
        try {
          const session = deps.session.get();
          const { stdout } = await deps.process.execFile(
            "git",
            [
              "-C",
              session.workspacePath as string,
              "remote",
              "get-url",
              "origin"
            ],
            { timeout: 5000, encoding: "utf8" }
          );
          if (!isCurrentOpen()) return { title: "Radius", url: entry.url };
          const remoteUrl = stdout.trim();
          const repo = deps.workspace.parseRepoFromRemote(remoteUrl);
          if (repo) {
            entry.state.contextRepo = repo;
          }
        } catch (e) {
          /* ignore */
        }
        if (!isCurrentOpen()) return { title: "Radius", url: entry.url };
      }

      if (page === "graph" || page === "planned") {
        deps.sourceRefs.prepareSourceRefResources(entry, page, {
          repo: entry.state.contextRepo || "",
          branch: entry.state.contextBranch || ""
        });
      }

      if (
        page === "graph-diff" &&
        optionalString(input.baseBranch) &&
        optionalString(input.headBranch)
      ) {
        const baseBranch = optionalString(input.baseBranch);
        const headBranch = optionalString(input.headBranch);
        const repo = entry.state.contextRepo || inputRepo;
        const sourceRefContext = deps.sourceRefs.prepareSourceRefResources(
          entry,
          "diff",
          { repo, baseBranch, headBranch }
        );
        entry.state.diffBase = baseBranch;
        entry.state.diffHead = headBranch;
        entry.state.diffTargetRepo = repo;
        delete entry.state.diffError;
        delete entry.state.diffModelingFailed;
        const isCurrent = () =>
          isCurrentOpen() &&
          entry.state.activeGraphView === "diff" &&
          isCurrentSourceRefToken(entry.state, "diff", sourceRefContext.token);
        const checkCancelled = () => {
          if (!isCurrent())
            throw new Error("Graph comparison is no longer current.");
        };
        try {
          const selection = { ...entry.state };
          const [baseRead, headRead] = await Promise.all([
            readBicepForBranch(repo, baseBranch, selection),
            readBicepForBranch(repo, headBranch, selection)
          ]);
          const assertCurrentSources = async () => {
            checkCancelled();
            await Promise.all(
              [baseRead, headRead].map(({ source }) =>
                deps.graphSources.assertWorkspaceSource(source)
              )
            );
            checkCancelled();
          };
          checkCancelled();
          const session = deps.session.get();
          const log = (m: string) => {
            try {
              session.log?.(m);
            } catch {}
          };

          let diffResources: CanvasGraphResource[];
          try {
            const result = await createRuntimeGraphOrchestrator(
              deps,
              log
            ).compare(baseRead, headRead, { checkCancelled });
            checkCancelled();
            if (result.status === "definitions-absent") {
              throw new Error(
                `No .radius/app.bicep or app.bicep could be read for ${baseBranch} or ${headBranch}.`
              );
            }
            diffResources = result.diff;
          } catch (error) {
            const failure = asGraphModelingFailure(error);
            if (!(failure instanceof GraphModelingFailure)) throw error;
            deps.logError(
              `[radius graph] modeling failed for ${repo}@${baseBranch}...${headBranch}: ${failure.diagnostic}`
            );
            const request = {
              view: "diff" as const,
              repo,
              branches: [baseBranch, headBranch],
              diagnostic: failure.diagnostic
            };
            await assertCurrentSources();
            const attempt = beginGraphRepairAttempt(entry.state, request);
            entry.state.diffModelingFailed = true;
            if (attempt.repairing) {
              try {
                await deps.session
                  .get()
                  .send(graphRepairHandoffMessage(request, attempt));
              } catch (handoffError) {
                deps.logError(
                  `[radius graph] failed to hand repair attempt ${attempt.attempt} to the agent: ${errorMessage(handoffError)}`
                );
              }
            }
            throw failure;
          }
          await assertCurrentSources();
          const committed = deps.sourceRefs.setSourceRefResources(
            entry,
            "diff",
            diffResources,
            { repo, baseBranch, headBranch },
            sourceRefContext.token
          );
          if (committed) {
            clearGraphRepairAttempt(entry.state, "diff");
            delete entry.state.diffModelingFailed;
            const hasChanges = diffResources.some(
              (r) => r.diffStatus !== "unchanged"
            );
            entry.state.diffNoChanges = !hasChanges;
          }
        } catch (e) {
          if (isCurrent()) {
            entry.state.diffError = errorMessage(e);
          }
        }
      }

      // A restored panel stays in the restoring state until this open has
      // finished, including the comparison above. Clearing it earlier lets the
      // page reload and start its own comparison of the same selection, which
      // can finish first and then be overwritten by this one.
      if (isCurrentOpen()) delete entry.state.contextRestoring;
      return { title: "Radius", url: entry.url };
    },
    onClose: async (ctx: CanvasContext) => {
      const generation = closeGenerations.get(ctx.instanceId);
      if (generation !== undefined) {
        closeGenerations.set(ctx.instanceId, generation + 1);
      }
      const entry = deps.servers.get(ctx.instanceId);
      if (entry) {
        authoring.closePanel(entry.state);
        if (deps.executionOwner.hasActiveDeletionTasks(ctx.instanceId)) {
          const closeGeneration = closeGenerations.get(ctx.instanceId) || 0;
          let closeTimer: ReturnType<typeof setTimeout> | undefined;
          const closeEntry = () => {
            stopListening();
            if (closeTimer) clearTimeout(closeTimer);
            if (closeGenerations.get(ctx.instanceId) !== closeGeneration)
              return;
            if (deps.servers.get(ctx.instanceId) !== entry) return;
            deps.executionOwner.markEnvironmentInstanceShuttingDown(
              ctx.instanceId
            );
            closeGenerations.delete(ctx.instanceId);
            canvasInstances.release(ctx.instanceId);
            void deps
              .stopServer(ctx.instanceId)
              .catch((error: unknown) =>
                deps.logError(`Could not stop Radius canvas: ${String(error)}`)
              );
          };
          const stopListening = deps.executionOwner.onDeletionTasksSettled(
            ctx.instanceId,
            () => {
              closeEntry();
            }
          );
          closeTimer = setTimeout(
            closeEntry,
            MAX_DEFERRED_ENVIRONMENT_CLOSE_MS
          );
          closeTimer.unref?.();
          return;
        }
        deps.executionOwner.markEnvironmentInstanceShuttingDown(ctx.instanceId);
        closeGenerations.delete(ctx.instanceId);
        canvasInstances.release(ctx.instanceId);
        await deps.stopServer(ctx.instanceId);
      }
    }
  };
  return canvas;
}

export type RadiusCanvas = ReturnType<typeof createRadiusCanvas>;
