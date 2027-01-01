import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serializeAppOrigin } from "@radius-project/core";
import { createDeferred } from "../../test/support/browser/fakes.js";
import { hashAppBicep } from "../app-bicep-hash.js";
import {
  createRadiusExtension,
  KEEPALIVE_INTERVAL_MS,
  KEEPALIVE_ACTIVE_WINDOW_MS
} from "./create-radius-extension.js";
import { sourceEditorInstanceId } from "./canvas-lifecycle.js";
import {
  createFakeDependencies,
  createFakeSession,
  createFakeServerEntry
} from "../../test/support/runtime/fakes.js";
import {
  appBicepHandoffPrompt,
  appBicepHandoffDisplayPrompt,
  deployRepairHandoffDisplayPrompt,
  deployFailureNoticeDisplayPrompt
} from "./hooks.js";

// RU-20: the composition factory never calls joinSession — only the
// production thin entry (src/extension.ts) does, exactly once. The real
// guarantee is that no runtime/*.ts module imports the SDK's joinSession at
// all (a module that never imports it cannot call it), so that is what these
// checks assert rather than banning the word "joinSession" from comments.
describe("RU-20: createRadiusExtension never joins a session", () => {
  it("requires a deployment runtime at construction", () => {
    const { deps } = createFakeDependencies();
    Reflect.deleteProperty(deps, "deployment");
    expect(() => createRadiusExtension(deps)).toThrow(
      "Missing Radius runtime dependency: deployment"
    );
  });

  it("bounds pending readiness at 2000ms without releasing it and gives SDK teardown its separate budget", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { deps } = createFakeDependencies();
    const extension = createRadiusExtension(deps);
    let release = () => {};
    let releaseSdk = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sdkGate = new Promise<void>((resolve) => {
      releaseSdk = resolve;
    });
    const close = vi.fn(async () => sdkGate);
    extension.attachSession(Object.assign(createFakeSession(), { close }));
    const work = deps.executionOwner.runReadiness(async () => gate);
    try {
      const shutdown = extension.shutdown();
      const done = vi.fn();
      void shutdown.then(done);
      await vi.advanceTimersByTimeAsync(1999);
      expect(close).not.toHaveBeenCalled();
      expect(deps.executionOwner.pendingReadinessCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(close).toHaveBeenCalledOnce();
      expect(deps.logError).toHaveBeenCalledWith(
        expect.stringContaining("pending readiness checks: 1")
      );
      expect(deps.executionOwner.pendingReadinessCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1999);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(shutdown).resolves.toEqual({ complete: false, exitCode: 1 });
      expect(deps.executionOwner.pendingReadinessCount()).toBe(1);
      release();
      await work;
      expect(deps.executionOwner.pendingReadinessCount()).toBe(0);
      const callback = vi.fn(async () => {});
      await expect(
        deps.executionOwner.runReadiness(callback)
      ).rejects.toMatchObject({ code: "setup-execution-interrupted" });
      expect(callback).not.toHaveBeenCalled();
    } finally {
      release();
      releaseSdk();
      await work;
      await extension.shutdown();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("this module never imports the SDK's joinSession", () => {
    const source = readFileSync(
      new URL("./create-radius-extension.ts", import.meta.url),
      "utf8"
    );
    expect(source).not.toMatch(/import[^;]*joinSession[^;]*from/);
    expect(source).not.toMatch(/@github\/copilot-sdk/);
  });

  it("factory and dependency modules never import the SDK at all", () => {
    for (const file of [
      "create-radius-canvas.ts",
      "create-radius-tools.ts",
      "bootstrap.ts",
      "dependencies.ts",
      "session.ts",
      "declarations.ts"
    ]) {
      const source = readFileSync(
        new URL(`./${file}`, import.meta.url),
        "utf8"
      );
      expect(source).not.toMatch(/@github\/copilot-sdk/);
    }
  });

  it("constructing and attaching a session never touches the network or a real SDK session", () => {
    const { deps } = createFakeDependencies();
    // Constructing the factory + attaching a fake session must not throw or
    // require any join — this is the entire point of the deferred holder.
    const ext = createRadiusExtension(deps);
    expect(() => ext.attachSession(createFakeSession())).not.toThrow();
  });
});

// Review follow-up: attachSession() is a once-per-process operation. Replacing
// an attached session would orphan the original, which shutdown would then
// never tear down.
describe("attachSession is single-use", () => {
  it("rejects a second attach with a different session", () => {
    const { deps } = createFakeDependencies();
    const ext = createRadiusExtension(deps);
    ext.attachSession(createFakeSession());

    expect(() => ext.attachSession(createFakeSession())).toThrow(
      /already attached/
    );
  });

  it("keeps the originally attached session as the one shutdown tears down", async () => {
    const { deps } = createFakeDependencies();
    const ext = createRadiusExtension(deps);
    const first = createFakeSession({ close: vi.fn() } as never);
    const second = createFakeSession({ close: vi.fn() } as never);
    ext.attachSession(first);
    try {
      ext.attachSession(second);
    } catch {
      /* expected */
    }

    await ext.shutdown("SIGTERM");
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(second.close).not.toHaveBeenCalled();
  });

  it("treats re-attaching the identical session as a no-op", () => {
    const { deps } = createFakeDependencies();
    const ext = createRadiusExtension(deps);
    const session = createFakeSession();
    ext.attachSession(session);

    expect(() => ext.attachSession(session)).not.toThrow();
  });

  it("rejects a session attached after shutdown without mutating the holder or starting keepalive", async () => {
    vi.useFakeTimers();
    try {
      const { deps } = createFakeDependencies();
      const ext = createRadiusExtension(deps);
      await ext.shutdown("SIGTERM");

      const session = createFakeSession();
      let attachError: unknown;
      try {
        ext.attachSession(session);
      } catch (error) {
        attachError = error;
      }
      // Assert state first: the old store-then-return behavior must fail here,
      // even before checking the public error contract.
      expect(deps.session.tryGet()).toBeUndefined();
      expect(() => {
        throw attachError;
      }).toThrow(/cannot attach a session after shutdown/);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

function setup() {
  const fake = createFakeDependencies();
  fake.sessionHolder.set(createFakeSession());
  const ext = createRadiusExtension(fake.deps);
  return { ...fake, ext };
}

// RU-19: hooks context/permission/session/keepalive/failure.
describe("RU-19: onPreToolUse hook", () => {
  it("allows (returns undefined) for a non-graph-triggering tool", async () => {
    const { ext } = setup();
    const result = await ext.hooks.onPreToolUse({
      toolName: "some_other_tool",
      toolArgs: {}
    });
    expect(result).toBeUndefined();
  });

  it("uses the canonical instance initially, then reuses the live Radius instance", async () => {
    const { ext } = setup();

    const missing = await ext.hooks.onPreToolUse({
      toolName: "open_canvas",
      toolArgs: { canvasId: "radius", input: { page: "graph" } }
    });
    const differentAfterDefault = await ext.hooks.onPreToolUse({
      toolName: "open_canvas",
      toolArgs: {
        canvasId: "radius",
        instanceId: "app-graph-studious",
        input: { page: "graph" }
      }
    });
    const canonicalAgain = await ext.hooks.onPreToolUse({
      toolName: "open_canvas",
      toolArgs: {
        canvasId: "radius",
        instanceId: "radius-panel",
        input: { page: "graph" }
      }
    });

    expect(missing).toBeUndefined();
    expect(differentAfterDefault).toEqual(
      expect.objectContaining({ permissionDecision: "deny" })
    );
    expect(differentAfterDefault?.additionalContext).toContain("radius-panel");
    expect(canonicalAgain).toBeUndefined();
  });

  it("reuses an arbitrary existing Radius instance instead of opening the canonical default", async () => {
    const { ext } = setup();
    await ext.canvases[0].open({
      extensionId: "radius-project.radius",
      canvasId: "radius",
      instanceId: "app-graph",
      input: { page: "graph" }
    });

    const canonical = await ext.hooks.onPreToolUse({
      toolName: "open_canvas",
      toolArgs: {
        canvasId: "radius",
        instanceId: "radius-panel",
        input: { page: "planned" }
      }
    });
    const existing = await ext.hooks.onPreToolUse({
      toolName: "open_canvas",
      toolArgs: {
        canvasId: "radius",
        instanceId: "app-graph",
        input: { page: "planned" }
      }
    });

    expect(canonical).toEqual(
      expect.objectContaining({ permissionDecision: "deny" })
    );
    expect(canonical?.additionalContext).toContain("`app-graph`");
    expect(existing).toBeUndefined();
  });

  it("releases an unfulfilled Radius reservation after open_canvas fails", async () => {
    const { ext } = setup();
    await ext.hooks.onPreToolUse({
      toolName: "open_canvas",
      toolArgs: { canvasId: "radius" }
    });

    await ext.hooks.onPostToolUseFailure({
      toolName: "open_canvas",
      toolArgs: { canvasId: "radius" },
      error: "host unavailable"
    });

    await expect(
      ext.hooks.onPreToolUse({
        toolName: "open_canvas",
        toolArgs: { canvasId: "radius", instanceId: "replacement-panel" }
      })
    ).resolves.toBeUndefined();
  });

  it("allows opening a graph page with no application model, leaving the decision to the graph routes", async () => {
    const { ext, deps } = setup();
    (
      deps.workspace.detectWorkspaceContext as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      workspacePath: "/ws",
      repo: "acme/widgets",
      branch: "main"
    });
    const result = await ext.hooks.onPreToolUse({
      toolName: "open_canvas",
      toolArgs: {
        canvasId: "radius",
        instanceId: "radius-panel",
        input: { page: "graph", repo: "acme/widgets" }
      }
    });
    expect(result).toBeUndefined();
  });

  it("never inspects the application model for an open_canvas call", async () => {
    const { ext, deps } = setup();
    const fetchBicep = vi.mocked(deps.graphSources.read);
    fetchBicep.mockClear();

    await ext.hooks.onPreToolUse({
      toolName: "open_canvas",
      toolArgs: {
        canvasId: "radius",
        input: { page: "graph", repo: "acme/widgets" }
      }
    });

    expect(fetchBicep).not.toHaveBeenCalled();
  });

  it("allows when app.bicep exists on the branch", async () => {
    const fake = createFakeDependencies({
      bicepByRepoBranch: { "remote:acme/widgets@main": "resource db {}" }
    });
    fake.sessionHolder.set(createFakeSession());
    const ext = createRadiusExtension(fake.deps);
    const result = await ext.hooks.onPreToolUse({
      toolName: "open_canvas",
      toolArgs: {
        canvasId: "radius",
        instanceId: "radius-panel",
        input: { page: "graph", repo: "acme/widgets", branch: "main" }
      }
    });
    expect(result).toBeUndefined();
  });

  it("never intercepts pull request creation, even in a modeled worktree", async () => {
    const fake = createFakeDependencies({ radiusEnabled: true });
    const session = createFakeSession();
    fake.sessionHolder.set(session);
    const ext = createRadiusExtension(fake.deps);
    await ext.hooks.onSessionStart({ workingDirectory: "/worktrees/widgets" });

    const result = await ext.hooks.onPreToolUse({
      toolName: "create_pull_request",
      toolArgs: { title: "Fix CLI flag", body: "Summary" },
      workingDirectory: "/worktrees/widgets"
    });

    expect(result).toBeUndefined();
    expect(fake.deps.github.getDefaultBranch).not.toHaveBeenCalled();
    expect(session.rpc.canvas.open).not.toHaveBeenCalled();
  });

  it("ignores failures of non-Radius tools", async () => {
    const { ext } = setup();

    await expect(
      ext.hooks.onPostToolUseFailure({
        toolName: "open_canvas",
        toolArgs: { canvasId: "browser" },
        error: "host unavailable"
      })
    ).resolves.toBeUndefined();
    await expect(
      ext.hooks.onPostToolUseFailure({
        toolName: "radius_generate_pr_diff_markdown",
        toolArgs: null,
        error: "rad unavailable"
      })
    ).resolves.toBeUndefined();
  });
});

describe("RU-19: onSessionStart hook", () => {
  it("returns the full guidance for a Radius-enabled worktree before session attachment", async () => {
    const fake = createFakeDependencies({ radiusEnabled: true });
    const ext = createRadiusExtension(fake.deps);

    const result = await ext.hooks.onSessionStart({
      workingDirectory: "/worktrees/radius-app"
    });

    expect(result?.additionalContext).toContain("radius-panel");
    expect(result?.additionalContext).toContain("radius_generate_app");
    expect(
      fake.deps.workspace.hasRadiusApplicationModel
    ).toHaveBeenCalledExactlyOnceWith("/worktrees/radius-app");
  });

  it("returns no context or side effects for an unrelated worktree", async () => {
    const fake = createFakeDependencies();
    const session = createFakeSession();
    fake.sessionHolder.set(session);
    const ext = createRadiusExtension(fake.deps);

    const result = await ext.hooks.onSessionStart({
      workingDirectory: "/worktrees/unrelated"
    });

    expect(result).toBeUndefined();
    expect(session.send).not.toHaveBeenCalled();
    expect(session.rpc.canvas.open).not.toHaveBeenCalled();
    expect(fake.deps.radiusAppBicepSkill).not.toHaveBeenCalled();
    expect(fake.deps.graphSources.read).not.toHaveBeenCalled();
  });

  it("returns no context when the working directory is unavailable", async () => {
    const { ext, deps } = setup();

    await expect(
      ext.hooks.onSessionStart({ workingDirectory: undefined })
    ).resolves.toBeUndefined();
    await expect(
      ext.hooks.onSessionStart({ workingDirectory: "   " })
    ).resolves.toBeUndefined();
    expect(deps.workspace.hasRadiusApplicationModel).not.toHaveBeenCalled();
  });

  it("trims the working directory before checking for a model", async () => {
    const fake = createFakeDependencies({ radiusEnabled: true });
    const ext = createRadiusExtension(fake.deps);

    await ext.hooks.onSessionStart({
      workingDirectory: "  /worktrees/radius-app  "
    });

    expect(
      fake.deps.workspace.hasRadiusApplicationModel
    ).toHaveBeenCalledExactlyOnceWith("/worktrees/radius-app");
  });

  it("does not block session startup when model detection fails", async () => {
    const { ext, deps } = setup();
    (
      deps.workspace.hasRadiusApplicationModel as ReturnType<typeof vi.fn>
    ).mockRejectedValue(new Error("filesystem unavailable"));

    await expect(
      ext.hooks.onSessionStart({ workingDirectory: "/worktrees/widgets" })
    ).resolves.toBeUndefined();
    expect(deps.session.get().log).toHaveBeenCalledWith(
      expect.stringContaining("filesystem unavailable"),
      { level: "warning", ephemeral: true }
    );
  });

  it("logs a deferred startup diagnostic after the session attaches", async () => {
    const fake = createFakeDependencies();
    const ext = createRadiusExtension(fake.deps);
    (
      fake.deps.workspace.hasRadiusApplicationModel as ReturnType<typeof vi.fn>
    ).mockRejectedValue(new Error("worktree still materializing"));

    await ext.hooks.onSessionStart({
      workingDirectory: "/worktrees/widgets"
    });
    const session = createFakeSession();
    ext.attachSession(session);

    expect(session.log).toHaveBeenCalledWith(
      expect.stringContaining("worktree still materializing"),
      { level: "warning", ephemeral: true }
    );
  });

  it("does not block attachment when startup diagnostic logging fails", async () => {
    const fake = createFakeDependencies();
    const ext = createRadiusExtension(fake.deps);
    (
      fake.deps.workspace.hasRadiusApplicationModel as ReturnType<typeof vi.fn>
    ).mockRejectedValue(new Error("worktree still materializing"));
    await ext.hooks.onSessionStart({
      workingDirectory: "/worktrees/widgets"
    });
    const session = createFakeSession({
      log: vi.fn(() => {
        throw new Error("log unavailable");
      })
    });

    expect(() => ext.attachSession(session)).not.toThrow();
  });

  it("does not leak an asynchronous startup diagnostic logging failure", async () => {
    const fake = createFakeDependencies();
    const ext = createRadiusExtension(fake.deps);
    (
      fake.deps.workspace.hasRadiusApplicationModel as ReturnType<typeof vi.fn>
    ).mockRejectedValue(new Error("worktree still materializing"));
    await ext.hooks.onSessionStart({
      workingDirectory: "/worktrees/widgets"
    });
    const session = createFakeSession({
      log: vi.fn(() => Promise.reject(new Error("log unavailable")))
    });

    expect(() => ext.attachSession(session)).not.toThrow();
    await Promise.resolve();
  });
});

describe("RU-19: host-channel callback wiring (context/permission/session)", () => {
  it("registers an app.bicep handoff that sends the full prompt to the agent and a short display prompt to the timeline", async () => {
    const { ext, deps, capturedHostCallbacks } = setup();
    deps.appModel.workspaceSourceRevision = async () => "saved-source";
    const session = createFakeSession();
    ext.attachSession(session);
    await ext.canvases[0].open({
      extensionId: "radius-project.radius",
      canvasId: "radius",
      instanceId: "app-graph",
      input: { page: "graph" }
    });
    const state = deps.servers.get("app-graph")?.state;
    expect(capturedHostCallbacks.appBicepHandoff).toBeTypeOf("function");
    await capturedHostCallbacks.appBicepHandoff!({
      repo: "acme/widgets",
      branches: ["main"],
      page: "graph",
      state
    });
    expect(session.send).toHaveBeenCalledOnce();
    const sent = (session.send as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as { prompt: string; displayPrompt: string };
    const attemptToken = state?.appModelAttemptTokens?.["acme/widgets::main"];
    if (!attemptToken) throw new Error("expected current modeling attempt");
    // The Canvas embeds the skill bootstrap, so the agent never has to find
    // and call radius_generate_app to start modeling.
    const skillHandoff = JSON.stringify({
      ...JSON.parse(deps.radiusAppBicepSkill()),
      repoPath: "/workspace",
      managedAuthoring: {
        requestToken: attemptToken,
        stagingDir: resolve("/workspace", ".radius", ".staging-managed-test")
      }
    });
    // The agent half must carry the full instructions...
    expect(sent.prompt).toBe(
      appBicepHandoffPrompt(
        "acme/widgets",
        skillHandoff,
        "graph",
        ["main"],
        "app-graph",
        {
          attemptToken,
          instanceId: "app-graph",
          branches: ["main"]
        }
      )
    );
    // ...and the timeline half must be the short stand-in, not the reverse.
    expect(sent.displayPrompt).toBe(
      appBicepHandoffDisplayPrompt("acme/widgets", "graph", ["main"])
    );
    expect(sent.displayPrompt).not.toContain("radius_generate_app");
    void deps;
  });

  it("routes a stale worktree model through the same handoff, asking for a refresh instead of authoring", async () => {
    const fake = createFakeDependencies({
      bicepByRepoBranch: { "workspace:acme/widgets@main": "resource db {}" }
    });
    fake.sessionHolder.set(createFakeSession());
    const ext = createRadiusExtension(fake.deps);
    const session = createFakeSession();
    ext.attachSession(session);

    await fake.capturedHostCallbacks.appBicepHandoff!({
      repo: "acme/widgets",
      branches: ["main"],
      page: "graph",
      state: {
        workspacePath: "/ws",
        workspaceRepo: "acme/widgets",
        workspaceBranch: "main"
      }
    });

    const sent = (session.send as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => call[0] as { prompt: string }
    );
    expect(sent).toHaveLength(1);
    expect(sent[0].prompt).toContain("needs to be regenerated");
  });

  it("reports the same unchanged model only once per panel", async () => {
    const { ext, capturedHostCallbacks, deps } = setup();
    const session = createFakeSession();
    ext.attachSession(session);
    const { state } = await deps.getOrCreateServer("model-panel", "graph");
    Object.assign(state, {
      canvasInstanceId: "model-panel",
      workspaceRepo: "acme/widgets",
      workspaceBranch: "main",
      workspacePath: "/workspace"
    });
    deps.appModel.workspaceSourceRevision = async () => "fixture-source";

    await capturedHostCallbacks.appBicepHandoff!({
      repo: "acme/widgets",
      branches: ["main"],
      page: "graph",
      state
    });
    await capturedHostCallbacks.appBicepHandoff!({
      repo: "acme/widgets",
      branches: ["main"],
      page: "graph",
      state
    });

    expect(session.send).toHaveBeenCalledOnce();
  });

  // The memo key names the commit each origin record carries, so a long session
  // that regenerates repeatedly would otherwise grow it for as long as the
  // process runs.
  it("evicts the oldest memo without letting late failure release its replacement", async () => {
    let commit = 0;
    const fake = createFakeDependencies({
      bicepByRepoBranch: { "workspace:acme/widgets@main": "resource db {}" },
      headCommits: { "workspace:/ws": "f".repeat(40) },
      sourceChangedSince: true
    });
    fake.deps.appModel.fetchWorkspaceFile = async () =>
      serializeAppOrigin({
        generatedAt: "2026-08-11T05:32:32.000Z",
        sourceCommit: String(commit).padStart(40, "0"),
        skillVersion: "0.1.0-test",
        radiusVersion: "0.60",
        appBicepHash: hashAppBicep("resource db {}")
      });
    fake.sessionHolder.set(createFakeSession());
    const ext = createRadiusExtension(fake.deps);
    const session = createFakeSession();
    ext.attachSession(session);
    const send = session.send as ReturnType<typeof vi.fn>;
    // No panel state, so only the extension-scoped memo can suppress anything.
    const report = async (at: number) => {
      commit = at;
      send.mockClear();
      await fake.capturedHostCallbacks.appBicepHandoff!({
        repo: "acme/widgets",
        branches: ["main"],
        page: "graph"
      });
      return send.mock.calls.length;
    };

    const sending = createDeferred<void>();
    const delivery = createDeferred<void>();
    send.mockImplementationOnce(() => {
      sending.resolve();
      return delivery.promise;
    });
    const first = report(1);
    const failed = expect(first).rejects.toThrow("old delivery failed");
    await sending.promise;
    try {
      expect(await report(1)).toBe(0);
      for (let at = 2; at <= 101; at += 1) await report(at);
      expect(await report(1)).toBe(1);
    } finally {
      delivery.reject(new Error("old delivery failed"));
      await failed;
    }

    expect(await report(1)).toBe(0);
  });

  it("releases the handoff reservation when the session rejects delivery, allowing a later call to deliver", async () => {
    const { ext, capturedHostCallbacks, deps } = setup();
    const session = createFakeSession();
    const send = session.send as ReturnType<typeof vi.fn>;
    send.mockRejectedValueOnce(new Error("session closed"));
    send.mockResolvedValueOnce(undefined);
    ext.attachSession(session);
    const { state } = await deps.getOrCreateServer("model-panel", "graph");
    Object.assign(state, {
      canvasInstanceId: "model-panel",
      workspaceRepo: "acme/widgets",
      workspaceBranch: "main",
      workspacePath: "/workspace"
    });
    deps.appModel.workspaceSourceRevision = async () => "fixture-source";

    // First call fails — the reservation must be released.
    await expect(
      capturedHostCallbacks.appBicepHandoff!({
        repo: "acme/widgets",
        branches: ["main"],
        page: "graph",
        state
      })
    ).rejects.toThrow("session closed");
    expect(send).toHaveBeenCalledOnce();

    // Second call succeeds — proves the dedupe key was freed.
    await capturedHostCallbacks.appBicepHandoff!({
      repo: "acme/widgets",
      branches: ["main"],
      page: "graph",
      state
    });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("registers a deploy-repair handoff that sends the full prompt to the agent and a short display prompt to the timeline", async () => {
    const { ext, capturedHostCallbacks } = setup();
    const session = createFakeSession();
    ext.attachSession(session);
    await capturedHostCallbacks.deployRepairHandoff!({
      appFile: "models/custom.bicep",
      repo: "acme/widgets",
      branch: "main",
      error: "BCP037",
      deployRunUrl: "https://github.com/acme/widgets/actions/runs/1",
      attemptId: "attempt-A",
      instanceId: "radius-panel"
    });
    expect(session.send).toHaveBeenCalledOnce();
    const sent = (session.send as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as { prompt: string; displayPrompt: string };
    expect(sent.prompt).toContain("BCP037");
    expect(sent.prompt).toContain("attempt-A");
    expect(sent.prompt).toContain("Repair `models/custom.bicep` in place");
    expect(sent.prompt).not.toContain(".radius/app.bicep");
    expect(sent.displayPrompt).toBe(
      deployRepairHandoffDisplayPrompt("acme/widgets", "main")
    );
    // The raw deploy diagnostic must never reach the timeline half.
    expect(sent.displayPrompt).not.toContain("BCP037");
    expect(sent.displayPrompt).not.toContain("radius_deploy_status");
  });

  it("registers a deploy-failure notice that reports a run-unconfirmed failure without a repair prompt", async () => {
    const { ext, capturedHostCallbacks } = setup();
    const session = createFakeSession();
    ext.attachSession(session);
    await capturedHostCallbacks.deployFailureNotice!({
      repo: "acme/widgets",
      branch: "main",
      error: "dispatch rejected: missing workflow scope",
      deployRunUrl: "https://github.com/acme/widgets/actions/runs/1",
      instanceId: "radius-panel"
    });
    expect(session.send).toHaveBeenCalledOnce();
    const sent = (session.send as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as { prompt: string; displayPrompt: string };
    expect(sent.prompt).toContain("missing workflow scope");
    expect(sent.prompt).toMatch(/do not automatically redeploy/i);
    // A run-unconfirmed failure must not push the agent into the repair loop.
    expect(sent.prompt).not.toContain("radius_generate_app");
    expect(sent.displayPrompt).toBe(
      deployFailureNoticeDisplayPrompt("acme/widgets", "main")
    );
    expect(sent.displayPrompt).not.toContain("missing workflow scope");
  });

  it("registers a session-prompt handler that forwards a bare prompt string", async () => {
    const { ext, capturedHostCallbacks } = setup();
    const session = createFakeSession();
    ext.attachSession(session);
    await capturedHostCallbacks.sessionPromptHandler!("please log in");
    expect(session.send).toHaveBeenCalledWith("please log in");
  });

  it("forwards an already-paired session prompt message untouched", async () => {
    const { ext, capturedHostCallbacks } = setup();
    const session = createFakeSession();
    ext.attachSession(session);
    const message = { prompt: "run az login …", displayPrompt: "Signing in." };
    await capturedHostCallbacks.sessionPromptHandler!(message);
    expect(session.send).toHaveBeenCalledWith(message);
  });

  it("registers an open-source handler that opens the editor canvas only for a file on the worktree", async () => {
    const { ext, deps, capturedHostCallbacks } = setup();
    const session = createFakeSession();
    ext.attachSession(session);
    (
      deps.workspace.workspaceFileExists as ReturnType<typeof vi.fn>
    ).mockResolvedValue(true);
    await capturedHostCallbacks.openSourceHandler!({
      path: "src/index.ts",
      line: 1,
      instanceId: "radius-panel",
      state: { workspacePath: "/ws" }
    });
    expect(session.rpc.canvas.open).toHaveBeenCalledWith(
      expect.objectContaining({
        canvasId: "editor",
        instanceId: sourceEditorInstanceId("src/index.ts"),
        input: expect.objectContaining({ path: "src/index.ts" })
      })
    );
  });

  it("opens each source file under its own editor handle so a second node does not just refocus the first file", async () => {
    const { ext, deps, capturedHostCallbacks } = setup();
    const session = createFakeSession();
    ext.attachSession(session);
    (
      deps.workspace.workspaceFileExists as ReturnType<typeof vi.fn>
    ).mockResolvedValue(true);

    for (const path of ["src/api.ts", "src/worker.ts"]) {
      await capturedHostCallbacks.openSourceHandler!({
        path,
        line: 0,
        instanceId: "radius-panel",
        state: { workspacePath: "/ws" }
      });
    }

    const open = session.rpc.canvas.open as ReturnType<typeof vi.fn>;
    expect(open).toHaveBeenCalledTimes(2);
    const [first, second] = open.mock.calls.map(
      (call) => call[0] as { instanceId: string; input: { path: string } }
    );
    expect(first.input.path).toBe("src/api.ts");
    expect(second.input.path).toBe("src/worker.ts");
    expect(second.instanceId).not.toBe(first.instanceId);
  });

  it("throws (and logs) instead of opening a file that is not on the worktree", async () => {
    const { ext, deps, capturedHostCallbacks } = setup();
    const session = createFakeSession();
    ext.attachSession(session);
    (
      deps.workspace.workspaceFileExists as ReturnType<typeof vi.fn>
    ).mockResolvedValue(false);
    await expect(
      capturedHostCallbacks.openSourceHandler!({
        path: "src/index.ts",
        line: 1,
        instanceId: "radius-panel",
        state: { workspacePath: "/ws" }
      })
    ).rejects.toThrow(/not on this worktree/);
    expect(session.log).toHaveBeenCalled();
    expect(session.rpc.canvas.open).not.toHaveBeenCalled();
  });
});

describe("RU-19: keepalive", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("pings session.metadata.snapshot when a canvas panel was recently active", async () => {
    const { ext, deps, setLastWebviewActivityAt } = setup();
    const session = createFakeSession();
    ext.attachSession(session);
    setLastWebviewActivityAt(Date.now());
    void deps;

    await vi.advanceTimersByTimeAsync(KEEPALIVE_INTERVAL_MS + 10);
    expect(session.metadata!.snapshot).toHaveBeenCalled();
  });

  it("does not ping when no panel is active and no deploy is in flight", async () => {
    const { ext, setLastWebviewActivityAt } = setup();
    const session = createFakeSession();
    ext.attachSession(session);
    setLastWebviewActivityAt(Date.now() - KEEPALIVE_ACTIVE_WINDOW_MS - 1000);

    await vi.advanceTimersByTimeAsync(KEEPALIVE_INTERVAL_MS + 10);
    expect(session.metadata!.snapshot).not.toHaveBeenCalled();
  });

  it("pings during deployment admission without an open panel", async () => {
    const { ext, deps, setLastWebviewActivityAt } = setup();
    const session = createFakeSession();
    ext.attachSession(session);
    setLastWebviewActivityAt(Date.now() - KEEPALIVE_ACTIVE_WINDOW_MS - 1000);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const admission = deps.deployment.owner.trackAdmission(() => gate);
    try {
      await vi.advanceTimersByTimeAsync(KEEPALIVE_INTERVAL_MS + 10);
      expect(session.metadata!.snapshot).toHaveBeenCalled();
      expect(deps.servers.size).toBe(0);
    } finally {
      release();
      await admission;
      await ext.shutdown("test");
    }
  });

  it("never throws even when session.metadata.snapshot rejects", async () => {
    const { ext, setLastWebviewActivityAt } = setup();
    const session = createFakeSession({
      metadata: { snapshot: vi.fn().mockRejectedValue(new Error("boom")) }
    });
    ext.attachSession(session);
    setLastWebviewActivityAt(Date.now());

    await expect(
      vi.advanceTimersByTimeAsync(KEEPALIVE_INTERVAL_MS + 10)
    ).resolves.not.toThrow();
  });

  it("stops pinging once shutdown has run", async () => {
    const { ext, setLastWebviewActivityAt } = setup();
    const session = createFakeSession();
    ext.attachSession(session);
    setLastWebviewActivityAt(Date.now());
    await ext.shutdown("test");

    await vi.advanceTimersByTimeAsync(KEEPALIVE_INTERVAL_MS + 10);
    expect(session.metadata!.snapshot).not.toHaveBeenCalled();
  });
});

describe("RU-21: operation-aware host keepalive", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the host channel alive while setup is in flight, then stops after terminal state", async () => {
    const { ext, deps, setLastWebviewActivityAt } = setup();
    const session = createFakeSession();
    // Model the operation registry as state rather than a call-ordered mock, so
    // the assertions describe "setup running" vs "setup finished" instead of
    // how many times the runtime happens to read the predicate per tick.
    let setupRunning = true;
    const setupInFlight = deps.operations.setupInFlight as ReturnType<
      typeof vi.fn
    >;
    setupInFlight.mockImplementation(() => setupRunning);
    ext.attachSession(session);
    setLastWebviewActivityAt(Date.now() - KEEPALIVE_ACTIVE_WINDOW_MS - 1000);

    await vi.advanceTimersByTimeAsync(KEEPALIVE_INTERVAL_MS + 10);
    await vi.advanceTimersByTimeAsync(KEEPALIVE_INTERVAL_MS);
    expect(session.metadata!.snapshot).toHaveBeenCalledTimes(2);

    // The operation reaches a terminal state: the panel is still inactive and no
    // deploy is running, so the host channel must stop being kept alive.
    setupRunning = false;
    await vi.advanceTimersByTimeAsync(KEEPALIVE_INTERVAL_MS * 2);
    expect(session.metadata!.snapshot).toHaveBeenCalledTimes(2);
  });

  it("fails safely when setup state cannot be read", async () => {
    const { ext, deps, setLastWebviewActivityAt } = setup();
    const session = createFakeSession();
    (
      deps.operations.setupInFlight as ReturnType<typeof vi.fn>
    ).mockImplementation(() => {
      throw new Error("operation registry unavailable");
    });
    ext.attachSession(session);
    setLastWebviewActivityAt(Date.now() - KEEPALIVE_ACTIVE_WINDOW_MS - 1000);

    await expect(
      vi.advanceTimersByTimeAsync(KEEPALIVE_INTERVAL_MS + 10)
    ).resolves.not.toThrow();
    expect(session.metadata!.snapshot).not.toHaveBeenCalled();
  });

  it("stops keeping the channel alive after shutdown even while setup is still in flight", async () => {
    const { ext, deps, setLastWebviewActivityAt } = setup();
    const session = createFakeSession();
    const setupInFlight = deps.operations.setupInFlight as ReturnType<
      typeof vi.fn
    >;
    // The operation never reaches a terminal state: shutdown, not the operation,
    // must be what stops the keepalive.
    setupInFlight.mockReturnValue(true);
    ext.attachSession(session);
    setLastWebviewActivityAt(Date.now() - KEEPALIVE_ACTIVE_WINDOW_MS - 1000);

    await vi.advanceTimersByTimeAsync(KEEPALIVE_INTERVAL_MS + 10);
    expect(session.metadata!.snapshot).toHaveBeenCalledTimes(1);

    await ext.shutdown("SIGTERM");
    const readsAtShutdown = setupInFlight.mock.calls.length;

    await vi.advanceTimersByTimeAsync(KEEPALIVE_INTERVAL_MS * 3);
    expect(session.metadata!.snapshot).toHaveBeenCalledTimes(1);
    // The runtime also stops polling the operation registry after teardown.
    expect(setupInFlight.mock.calls.length).toBe(readsAtShutdown);
    // Cleanup runs once and completely: the interval is released rather than
    // left firing behind the shutdown guard.
    expect(vi.getTimerCount()).toBe(0);
  });
});

// RU-18 (extension half): shutdown closes every server and tears down the
// session exactly once, even under a duplicate/concurrent call.
describe("RU-18: shutdown is idempotent and closes every server exactly once", () => {
  it.each([1999, 2000, 2001])(
    "drains panel-free deployment work against the 2000ms deadline (settles at %dms)",
    async (delay) => {
      vi.useFakeTimers();
      const { ext, deps } = setup();
      const owner = deps.deployment.owner;
      const target = {
        repo: "org/app",
        branch: "feature",
        environment: "production",
        provider: "azure",
        appFile: ".radius/app.bicep"
      };
      const reservation = owner.reserve(target, "deploy");
      if (!reservation) throw new Error("Expected an available target");
      const invocation = owner.begin(
        target,
        { deployStatus: "in_progress" },
        reservation
      );
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const work = owner.run(invocation, () => held);
      owner.release(reservation);
      const close = vi.fn();
      ext.attachSession(createFakeSession({ close }));
      try {
        await vi.advanceTimersByTimeAsync(0);
        const stopping = ext.shutdown("SIGTERM");
        expect(ext.shutdown("SIGINT")).toBe(stopping);
        expect(invocation.signal.aborted).toBe(true);
        expect(owner.hasActiveWork()).toBe(true);
        expect(owner.retire(invocation)).toBe(false);
        setTimeout(release, delay);
        await vi.advanceTimersByTimeAsync(1998);
        expect(close).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(2);
        await expect(stopping).resolves.toEqual({
          complete: delay < 2000,
          exitCode: delay < 2000 ? 0 : 1
        });
        expect(close).toHaveBeenCalledOnce();
        expect(deps.servers.size).toBe(0);
        if (delay >= 2000) {
          expect(deps.logError).toHaveBeenCalledWith(
            expect.stringContaining(
              `pending attempts: ${invocation.observationId}`
            )
          );
        } else {
          expect(deps.logError).not.toHaveBeenCalled();
        }
        await vi.advanceTimersByTimeAsync(1);
        await work;
        expect(owner.hasActiveWork()).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        release();
        await work;
        await ext.shutdown("test");
        vi.useRealTimers();
      }
    }
  );

  it("reports a server-only timeout without inventing a pending operation", async () => {
    vi.useFakeTimers();
    try {
      const { ext, deps } = setup();
      deps.servers.set(
        "held-panel",
        createFakeServerEntry("held-panel", "deployed")
      );
      let release = () => {};
      vi.mocked(deps.stopServer).mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          })
      );
      const stopping = ext.shutdown();
      await vi.advanceTimersByTimeAsync(2000);
      await expect(stopping).resolves.toEqual({ complete: false, exitCode: 1 });
      expect(deps.logError).toHaveBeenCalledWith(
        expect.stringContaining("pending operations: none")
      );
      expect(vi.getTimerCount()).toBe(0);
      release();
    } finally {
      vi.useRealTimers();
    }
  });
  it("reports a rejected task finalizer and still tears down the session", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { ext, deps } = setup();
    const close = vi.fn();
    ext.attachSession(createFakeSession({ close }));
    let release = () => {};
    let started = () => {};
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    deps.executionOwner.attachRuntime().schedule("failed-finalizer", {
      run: async () => {
        started();
        await held;
      },
      failed: async () => {},
      settling: () => {},
      settled: async () => {
        throw new Error("sensitive provider diagnostic");
      }
    });
    await entered;
    const stopping = ext.shutdown();
    release();
    await expect(stopping).resolves.toEqual({ complete: false, exitCode: 1 });
    expect(close).toHaveBeenCalledOnce();
    expect(deps.logError).toHaveBeenCalledExactlyOnceWith(
      "Radius setup drain failed: operation failed-finalizer: finalization failed"
    );
    vi.restoreAllMocks();
  });
  it.each(["throws", "rejects"] as const)(
    "returns failure when session teardown %s",
    async (failure) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { ext } = setup();
      ext.attachSession(
        createFakeSession({
          close: () => {
            if (failure === "throws") throw new Error("session close failed");
            return Promise.reject(new Error("session close failed"));
          }
        })
      );
      await expect(ext.shutdown()).resolves.toEqual({
        complete: false,
        exitCode: 1
      });
      vi.restoreAllMocks();
    }
  );
  it.each([1999, 2000, 2001])(
    "uses a single 2000ms task/server deadline for settlement at %dms",
    async (delay) => {
      vi.useFakeTimers();
      try {
        const { ext, deps } = setup();
        const scope = deps.executionOwner.attachRuntime();
        let release = () => {};
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        scope.schedule("held-operation", {
          run: () => held,
          failed: async () => {},
          settling: () => {},
          settled: () => {}
        });
        await vi.advanceTimersByTimeAsync(0);
        deps.servers.set(
          "held-panel",
          createFakeServerEntry("held-panel", "deployed")
        );
        vi.mocked(deps.stopServer).mockImplementation(() => held);
        const close = vi.fn();
        ext.attachSession(createFakeSession({ close }));
        const stopping = ext.shutdown("SIGTERM");
        expect(ext.shutdown("SIGINT")).toBe(stopping);
        setTimeout(release, delay);
        let outcome: unknown;
        void stopping.then((value) => {
          outcome = value;
        });
        await vi.advanceTimersByTimeAsync(1998);
        expect(outcome).toBeUndefined();
        await vi.advanceTimersByTimeAsync(2);
        expect(outcome).toMatchObject({
          complete: delay < 2000,
          exitCode: delay < 2000 ? 0 : 1
        });
        expect(close).toHaveBeenCalledOnce();
        if (delay >= 2000)
          expect(deps.logError).toHaveBeenCalledWith(
            expect.stringContaining("held-operation")
          );
        await vi.advanceTimersByTimeAsync(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }
  );
  it.each(["rejects", "throws", "marking throws"] as const)(
    "reports a server stop that %s and still closes its sibling and session once",
    async (failure) => {
      const { ext, deps } = setup();
      const close = vi.fn();
      ext.attachSession(createFakeSession({ close }));
      deps.servers.set("failed", createFakeServerEntry("failed", "deployed"));
      const sibling = createFakeServerEntry("sibling", "deployed");
      deps.servers.set("sibling", sibling);
      const error = new Error("controlled stop failure");
      if (failure === "rejects") {
        vi.mocked(deps.stopServer).mockRejectedValueOnce(error);
      } else if (failure === "throws") {
        vi.mocked(deps.stopServer).mockImplementationOnce(() => {
          throw error;
        });
      } else {
        vi.mocked(
          deps.executionOwner.markEnvironmentInstanceShuttingDown
        ).mockImplementationOnce(() => {
          throw error;
        });
      }

      const stopping = ext.shutdown("SIGTERM");
      expect(ext.shutdown("SIGINT")).toBe(stopping);
      await expect(stopping).resolves.toEqual({ complete: false, exitCode: 1 });
      await ext.shutdown("SIGTERM");

      expect(deps.logError).toHaveBeenCalledExactlyOnceWith(
        "Could not stop Radius canvas failed: controlled stop failure"
      );
      expect(deps.stopServer).toHaveBeenCalledWith("sibling", true);
      expect(sibling.server.close).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
    }
  );

  it("closes every open canvas server and never twice", async () => {
    const { ext, deps } = setup();
    const closeA = vi.fn((cb?: () => void) => cb?.());
    const closeB = vi.fn((cb?: () => void) => cb?.());
    deps.servers.set("panel-a", {
      server: { close: closeA, closeAllConnections: vi.fn() } as never,
      baseUrl: "http://127.0.0.1:0",
      url: "http://127.0.0.1:0/?page=graph",
      page: "graph",
      state: {}
    });
    deps.servers.set("panel-b", {
      server: { close: closeB, closeAllConnections: vi.fn() } as never,
      baseUrl: "http://127.0.0.1:0",
      url: "http://127.0.0.1:0/?page=graph",
      page: "graph",
      state: {}
    });

    await ext.shutdown("SIGTERM");
    expect(
      deps.executionOwner.markEnvironmentInstanceShuttingDown
    ).toHaveBeenCalledWith("panel-a");
    expect(
      deps.executionOwner.markEnvironmentInstanceShuttingDown
    ).toHaveBeenCalledWith("panel-b");
    expect(closeA).toHaveBeenCalledTimes(1);
    expect(closeB).toHaveBeenCalledTimes(1);
    expect(deps.servers.size).toBe(0);

    // A second (duplicate) shutdown call must be a no-op.
    await ext.shutdown("SIGTERM");
    expect(closeA).toHaveBeenCalledTimes(1);
    expect(closeB).toHaveBeenCalledTimes(1);
  });

  it("tears down the session via its close/dispose method exactly once", async () => {
    const { ext } = setup();
    const close = vi.fn();
    const session = createFakeSession({ close } as never);
    ext.attachSession(session);

    await expect(ext.shutdown("SIGTERM")).resolves.toEqual({
      complete: true,
      exitCode: 0
    });
    await ext.shutdown("SIGTERM");
    expect(close).toHaveBeenCalledTimes(1);
  });

  // Review follow-up: a session exposing BOTH a named teardown and
  // Symbol.asyncDispose was previously cleaned up twice.
  it("uses Symbol.asyncDispose only as a fallback, never in addition to close()", async () => {
    const { ext } = setup();
    const close = vi.fn();
    const asyncDispose = vi.fn();
    const session = createFakeSession({
      close,
      [Symbol.asyncDispose]: asyncDispose
    } as never);
    ext.attachSession(session);

    await ext.shutdown("SIGTERM");
    expect(close).toHaveBeenCalledTimes(1);
    expect(asyncDispose).not.toHaveBeenCalled();
  });

  it("falls back to Symbol.asyncDispose when no named teardown method exists", async () => {
    const { ext } = setup();
    const asyncDispose = vi.fn();
    const session = createFakeSession({
      [Symbol.asyncDispose]: asyncDispose
    } as never);
    ext.attachSession(session);

    await ext.shutdown("SIGTERM");
    expect(asyncDispose).toHaveBeenCalledTimes(1);
  });

  // Review follow-up: a session teardown that never settles must not hang
  // shutdown or leave the keepalive running.
  it("completes and stops the keepalive even when session teardown never settles", async () => {
    vi.useFakeTimers();
    try {
      const { ext, setLastWebviewActivityAt } = setup();
      const session = createFakeSession({
        close: vi.fn(() => new Promise<void>(() => {}))
      } as never);
      ext.attachSession(session);
      setLastWebviewActivityAt(Date.now());

      let settled = false;
      const shutdownDone = ext.shutdown("SIGTERM").then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(5000);
      await shutdownDone;

      expect(settled).toBe(true);
      expect(ext.isShutDown()).toBe(true);
      // The hung teardown must not leave the keepalive interval behind.
      await vi.advanceTimersByTimeAsync(KEEPALIVE_INTERVAL_MS * 2);
      expect(session.metadata!.snapshot).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns the same in-flight promise for concurrent shutdown calls", async () => {
    const { ext } = setup();
    const promise1 = ext.shutdown("SIGTERM");
    const promise2 = ext.shutdown("SIGINT");
    expect(promise1).toBe(promise2);
    await Promise.all([promise1, promise2]);
    expect(ext.isShutDown()).toBe(true);
  });

  it("marks isShutDown() true after shutdown and stays true", async () => {
    const { ext } = setup();
    expect(ext.isShutDown()).toBe(false);
    await ext.shutdown("SIGTERM");
    expect(ext.isShutDown()).toBe(true);
  });

  it("never throws even when a server's close callback throws", async () => {
    const { ext, deps } = setup();
    deps.servers.set("panel-a", {
      server: {
        close: () => {
          throw new Error("close exploded");
        }
      } as never,
      baseUrl: "http://127.0.0.1:0",
      url: "http://127.0.0.1:0/?page=graph",
      page: "graph",
      state: {}
    });
    await expect(ext.shutdown("SIGTERM")).resolves.toEqual({
      complete: false,
      exitCode: 1
    });
  });
});
