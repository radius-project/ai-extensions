import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { beginManagedRun } from "../../../../../extensions/radius/skills/radius-app-bicep/scripts/app-model-staging.mjs";
import { modelingRunLastActivityAtMs } from "../../../src/workspace.js";
import { GRAPH_APP_BICEP_MAX_WAIT_MS } from "../../../src/graph-progress-contract.js";
import { createRuntimeSdkHarness } from "../../support/runtime/sdk-harness.js";

describe("managed authoring retry with real staging activity", () => {
  it("waits for explicit Refresh after cancelling a missing-model run", async () => {
    const workspace = await realpath(
      await mkdtemp(join(tmpdir(), "radius-authoring-retry-"))
    );
    const repo = "acme/widgets";
    const branch = "main";
    const stages: string[] = [];
    let now = Date.now();
    let harness:
      Awaited<ReturnType<typeof createRuntimeSdkHarness>> | undefined;
    try {
      harness = await createRuntimeSdkHarness(
        {
          workspaceContext: { workspacePath: workspace, repo, branch },
          workspaceTreeByRepoBranch: { [`${repo}@${branch}`]: ["Dockerfile"] }
        },
        (deps) => {
          deps.clock.now = () => now;
          deps.appModel.workspaceSourceRevision = async () => "saved-source";
          deps.appModel.modelingRunLastActivityAtMs =
            modelingRunLastActivityAtMs;
          deps.beginManagedModel = (worktree) => {
            const stage = beginManagedRun(worktree);
            stages.push(stage.stagingDir);
            return stage;
          };
          deps.radiusAppBicepSkill = () =>
            JSON.stringify({
              nodeCommand: resolve("test", "node"),
              skillBase: resolve("test", "skill"),
              instruction: "Run the skill."
            });
        }
      );
      const { deps, capturedHostCallbacks, extension, session } = harness;
      const { state } = await deps.getOrCreateServer("model-panel", "graph");
      Object.assign(state, {
        canvasInstanceId: "model-panel",
        workspacePath: workspace,
        workspaceRepo: repo,
        workspaceBranch: branch
      });
      const handoff = capturedHostCallbacks.appBicepHandoff;
      const lifecycle = capturedHostCallbacks.authoringLifecycle;
      const complete = extension.tools.find(
        ({ name }) => name === "radius_complete_app_authoring"
      );
      if (!handoff || !complete || !lifecycle)
        throw new Error("Missing registered authoring");
      const request = { repo, branches: [branch], page: "graph", state };

      await handoff(request);
      expect(stages).toHaveLength(1);
      const token = state.appModelAttemptTokens?.[`${repo}::${branch}`];
      expect(token).toBeTruthy();
      await writeFile(join(stages[0], "app.bicep"), "// staged model\n");
      expect(lifecycle.liveStage(state, repo, [branch])).toBe(stages[0]);
      expect(
        await modelingRunLastActivityAtMs(workspace, stages[0])
      ).not.toBeNull();
      now += GRAPH_APP_BICEP_MAX_WAIT_MS * 2;
      await handoff(request);
      expect(stages).toHaveLength(1);
      expect(state.appModelAttemptTokens?.[`${repo}::${branch}`]).toBe(token);
      await expect(
        complete.handler({ requestToken: token, outcome: "cancel" })
      ).resolves.toEqual({ kind: "cancelled" });
      expect(lifecycle.liveStage(state, repo, [branch])).toBeUndefined();
      expect(await modelingRunLastActivityAtMs(workspace)).toBeNull();

      await handoff(request);
      expect(stages).toHaveLength(1);
      expect(session.send).toHaveBeenCalledOnce();
      await handoff({ ...request, userRequested: true });
      expect(stages).toHaveLength(2);
      expect(state.appModelAttemptTokens?.[`${repo}::${branch}`]).not.toBe(
        token
      );
      expect(session.send).toHaveBeenCalledTimes(2);
    } finally {
      await harness?.extension.shutdown("test");
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

describe("modeling in flight for a view with no model", () => {
  it("reports a run the user asked for in chat or with Generate model", async () => {
    const workspace = await realpath(
      await mkdtemp(join(tmpdir(), "radius-modeling-in-flight-"))
    );
    const repo = "acme/widgets";
    const branch = "main";
    const options = {
      workspaceContext: { workspacePath: workspace, repo, branch },
      workspaceTreeByRepoBranch: { [`${repo}@${branch}`]: ["Dockerfile"] }
    };
    const harness = await createRuntimeSdkHarness(options, (deps) => {
      deps.appModel.workspaceSourceRevision = async () => "saved-source";
      deps.beginManagedModel = (worktree) => beginManagedRun(worktree);
      deps.radiusAppBicepSkill = () =>
        JSON.stringify({
          nodeCommand: resolve("test", "node"),
          skillBase: resolve("test", "skill"),
          instruction: "Run the skill."
        });
    });
    const chat = await createRuntimeSdkHarness(options);
    try {
      const { deps, capturedHostCallbacks, session } = harness;
      const { state } = await deps.getOrCreateServer("model-panel", "graph");
      Object.assign(state, {
        canvasInstanceId: "model-panel",
        workspacePath: workspace,
        workspaceRepo: repo,
        workspaceBranch: branch
      });
      const lifecycle = capturedHostCallbacks.authoringLifecycle;
      const handoff = capturedHostCallbacks.appBicepHandoff;
      const chatLifecycle = chat.capturedHostCallbacks.authoringLifecycle;
      const chatGenerate = chat.extension.tools.find(
        ({ name }) => name === "radius_generate_app"
      );
      if (!lifecycle || !handoff || !chatLifecycle || !chatGenerate)
        throw new Error("Missing registered authoring");

      expect(await lifecycle.modelingInFlight(state, repo, [branch])).toBe(
        false
      );
      expect(await lifecycle.modelingInFlight({}, repo, [branch])).toBe(false);
      let duringGrace: boolean | undefined;
      vi.mocked(deps.clock.wait).mockImplementationOnce(async () => {
        duringGrace = await lifecycle.modelingInFlight(state, repo, [branch]);
      });
      await handoff({
        repo,
        branches: [branch],
        page: "graph",
        state,
        userRequested: true
      });
      // A Generate model request is claimed before its turn is sent.
      expect(duringGrace).toBe(true);
      expect(session.send).toHaveBeenCalledOnce();
      expect(await lifecycle.modelingInFlight(state, repo, [branch])).toBe(
        true
      );
      expect(await lifecycle.modelingInFlight(state, repo, ["other"])).toBe(
        false
      );

      expect(await chatLifecycle.modelingInFlight(state, repo, [branch])).toBe(
        false
      );
      await chatGenerate.handler({});
      expect(await chatLifecycle.modelingInFlight(state, repo, [branch])).toBe(
        true
      );
    } finally {
      await chat.extension.shutdown("test");
      await harness.extension.shutdown("test");
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

describe("Generate model while a canvas run is registered", () => {
  it.each([
    ["keeps a run that is still writing its stage", 10 * 60_000, 1],
    [
      "replaces a run whose stage went quiet",
      GRAPH_APP_BICEP_MAX_WAIT_MS * 2,
      2
    ]
  ])("%s", async (_case, elapsedMs, runs) => {
    const workspace = await realpath(
      await mkdtemp(join(tmpdir(), "radius-generate-again-"))
    );
    const repo = "acme/widgets";
    const branch = "main";
    const stages: string[] = [];
    let now = Date.now();
    const harness = await createRuntimeSdkHarness(
      {
        workspaceContext: { workspacePath: workspace, repo, branch },
        workspaceTreeByRepoBranch: { [`${repo}@${branch}`]: ["Dockerfile"] }
      },
      (deps) => {
        deps.clock.now = () => now;
        deps.appModel.workspaceSourceRevision = async () => "saved-source";
        deps.appModel.modelingRunLastActivityAtMs = modelingRunLastActivityAtMs;
        deps.beginManagedModel = (worktree) => {
          const stage = beginManagedRun(worktree);
          stages.push(stage.stagingDir);
          return stage;
        };
        deps.radiusAppBicepSkill = () =>
          JSON.stringify({
            nodeCommand: resolve("test", "node"),
            skillBase: resolve("test", "skill"),
            instruction: "Run the skill."
          });
      }
    );
    try {
      const { deps, capturedHostCallbacks, session } = harness;
      const { state } = await deps.getOrCreateServer("model-panel", "graph");
      Object.assign(state, {
        canvasInstanceId: "model-panel",
        workspacePath: workspace,
        workspaceRepo: repo,
        workspaceBranch: branch
      });
      const handoff = capturedHostCallbacks.appBicepHandoff;
      if (!handoff) throw new Error("Missing registered authoring");
      const request = {
        repo,
        branches: [branch],
        page: "graph",
        state,
        userRequested: true
      };

      await handoff(request);
      await writeFile(join(stages[0], "app.bicep"), "// staged model\n");
      now = Date.now() + elapsedMs;
      await handoff(request);

      expect(stages).toHaveLength(runs);
      expect(session.send).toHaveBeenCalledTimes(runs);
    } finally {
      await harness.extension.shutdown("test");
      await rm(workspace, { recursive: true, force: true });
    }
  });
});
