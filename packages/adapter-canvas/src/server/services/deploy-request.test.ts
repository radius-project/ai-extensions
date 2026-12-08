import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createWorkflowObservationScope,
  type DeploymentRuntime,
  type DeploymentRuntimePorts
} from "@radius-project/adapter-shared";
import { appModelDeployRefusal } from "@radius-project/core/modeling";
import { createTestDeploymentRuntime } from "../../../test/support/server/deployment-runtime.js";
import { createDeferred } from "../../../test/support/browser/fakes.js";
import { createDeployRequestService } from "./deploy-request.js";
import type { PlannedGraphRecoveryService } from "./deploy-planned-graph.js";
import { createDeploymentViews } from "./deployment-views.js";
import type { CanvasState } from "../../shared.js";
import type { DeployModelSource } from "./deploy-model-source.js";

const runtimes: DeploymentRuntime[] = [];
afterEach(async () => {
  await Promise.all(
    runtimes.splice(0).map((runtime) => runtime.owner.shutdown(1000))
  );
});

function harness(
  state: CanvasState = {},
  checkTarget?: DeploymentRuntimePorts["checkTarget"]
) {
  const finished = createDeferred<void>();
  const checked = vi.fn(async () => null);
  const runtime = createTestDeploymentRuntime({
    ...(checkTarget ? { checkTarget } : {}),
    resolveDeployment: checked,
    resolveDefaultBranch: async () => "default-feature",
    createExecution: () => ({
      observation: createWorkflowObservationScope(() => {
        throw new Error("Unexpected artifact read");
      }),
      monitor: {
        async run({ entry }) {
          await finished.promise;
          entry.state.deployStatus = "success";
        }
      }
    })
  });
  runtimes.push(runtime);
  const start = vi.fn(runtime.start);
  const views = createDeploymentViews(runtime);
  let entry: { state: CanvasState } | undefined = { state };
  const attach = vi.fn(views.attach);
  const dependencies = {
    plannedGraph: {
      recover: vi.fn<PlannedGraphRecoveryService["recover"]>(async () => null)
    },
    readModelForSelection: vi.fn<() => Promise<DeployModelSource>>(
      async () => ({
        status: "available",
        content: "model",
        fromWorkspace: true
      })
    ),
    runtime: { ...runtime, start },
    readInstanceEntry: () => entry,
    readDeploymentDefaults: views.defaults,
    attach,
    reportError: vi.fn(),
    errorMessage: (error: unknown) =>
      error instanceof Error ? error.message : String(error)
  };
  return {
    runtime,
    views,
    state,
    finished,
    checked,
    start,
    attach,
    dependencies,
    close() {
      entry = undefined;
    },
    service: createDeployRequestService(dependencies)
  };
}

function body(extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    targetRepo: "acme/widgets",
    environment: "production",
    branch: "feature",
    ...extra
  });
}

describe("deployment HTTP request adapter", () => {
  it.each([
    { source: { status: "missing" }, selected: "app.bicep" },
    {
      source: { status: "available", content: "", fromWorkspace: false },
      selected: "app.bicep"
    },
    {
      source: { status: "available", content: "  ", fromWorkspace: false },
      selected: ".radius/app.bicep"
    }
  ] satisfies { source: DeployModelSource; selected: string }[])(
    "preserves managed-first selection without trimming or guessing: $source",
    async ({ source, selected }) => {
      const h = harness();
      h.dependencies.readModelForSelection.mockResolvedValue(source);
      const response = await h.service.deploy({
        instanceId: "panel",
        body: body()
      });
      expect(response.status).toBe(200);
      expect(h.state.deployAttempt?.appFile).toBe(selected);
      expect(h.state.deployParams).not.toHaveProperty("appFile");
      h.finished.resolve();
    }
  );

  it("returns the exact readiness refusal for the selected model without minting an invocation", async () => {
    const error = appModelDeployRefusal({
      origin: {
        generatedAt: "2026-12-01T00:00:00Z",
        sourceCommit: "a".repeat(40),
        skillVersion: "",
        radiusVersion: "",
        appBicepHash: "sha256:model",
        stage: "model"
      },
      appBicepHash: "sha256:model",
      branch: "feature",
      environment: "production",
      provider: "azure"
    });
    if (!error) throw new Error("Expected a refusal");
    const checkTarget = vi.fn(async () => ({ status: 409 as const, error }));
    const h = harness({}, checkTarget);
    expect(
      await h.service.deploy({ instanceId: "panel", body: body() })
    ).toEqual({ status: 409, body: { error } });
    expect(checkTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        branch: "feature",
        appFile: ".radius/app.bicep"
      })
    );
    expect(h.runtime.owner.lookup()).toEqual({ kind: "missing" });
    expect(h.attach).not.toHaveBeenCalled();
  });

  it("fails closed on unavailable model selection before minting an invocation", async () => {
    const h = harness();
    h.dependencies.readModelForSelection.mockResolvedValue({
      status: "unavailable",
      error: "GitHub unavailable"
    });
    expect(
      await h.service.deploy({ instanceId: "panel", body: body() })
    ).toMatchObject({
      status: 503,
      body: { error: expect.stringContaining("GitHub unavailable") }
    });
    expect(h.runtime.owner.lookup()).toEqual({ kind: "missing" });
    expect(h.runtime.owner.hasActiveWork()).toBe(false);
  });

  it.each(["", null])(
    "rejects explicit empty model %j instead of selecting automatically",
    async (appFile) => {
      const h = harness();
      expect(
        await h.service.deploy({
          instanceId: "panel",
          body: body({ appFile })
        })
      ).toMatchObject({ status: 400 });
      expect(h.start).not.toHaveBeenCalled();
      expect(h.dependencies.readModelForSelection).not.toHaveBeenCalled();
    }
  );

  it("does not reuse automatic planned resources for an explicit selection", async () => {
    const h = harness({ plannedResources: [{ name: "wrong managed graph" }] });
    await h.service.deploy({
      instanceId: "panel",
      body: body({ appFile: "app.bicep" })
    });
    expect(h.state.deployingResources).toEqual([]);
    expect(h.state.plannedResources).toEqual([{ name: "wrong managed graph" }]);
    expect(h.state.deployParams?.appFile).toBe("app.bicep");
    expect(h.dependencies.readModelForSelection).not.toHaveBeenCalled();
    h.finished.resolve();
  });

  it.each([
    "readInstanceEntry",
    "attach",
    "errorMessage",
    "reportError",
    "readModelForSelection"
  ] as const)("requires the %s binding", (key) => {
    const h = harness();
    Object.defineProperty(h.dependencies, key, { value: undefined });
    expect(() => createDeployRequestService(h.dependencies)).toThrow(key);
  });

  it("requires a runtime", () => {
    const h = harness();
    Object.defineProperty(h.dependencies, "runtime", { value: undefined });
    expect(() => createDeployRequestService(h.dependencies)).toThrow("runtime");
  });

  it("requires a planned graph recovery binding", () => {
    const h = harness();
    Object.defineProperty(h.dependencies, "plannedGraph", { value: undefined });
    expect(() => createDeployRequestService(h.dependencies)).toThrow(
      "plannedGraph.recover"
    );
  });

  it("recovers the admitted model with isolated captured workspace state after panel close", async () => {
    const h = harness({
      workspaceRepo: "acme/widgets",
      workspaceBranch: "feature",
      workspacePath: "fixture-workspace"
    });
    await h.service.deploy({
      instanceId: "panel",
      body: body({ appFile: "models/custom.bicep" })
    });
    h.state.workspaceBranch = "other";
    h.state.contextRepo = "acme/other";
    h.close();
    const recovery = h.start.mock.calls[0][1]?.plannedGraph;
    if (!recovery) throw new Error("Missing graph recovery");
    const runtimeState = {};
    const log = vi.fn();
    h.dependencies.plannedGraph.recover.mockImplementationOnce(
      async ({ entry }) => {
        entry.state.plannedRepo = "acme/widgets";
        entry.state.deployingResources = [{ name: "recovered" }];
        return entry.state.deployingResources;
      }
    );
    expect(
      await recovery.recover({
        entry: { state: runtimeState },
        repo: "acme/widgets",
        branch: "feature",
        provider: "azure",
        appFile: "models/custom.bicep",
        log
      })
    ).toEqual([{ name: "recovered" }]);
    expect(h.dependencies.plannedGraph.recover).toHaveBeenCalledWith({
      entry: {
        state: expect.objectContaining({
          workspaceRepo: "acme/widgets",
          workspaceBranch: "feature",
          workspacePath: "fixture-workspace"
        })
      },
      repo: "acme/widgets",
      branch: "feature",
      provider: "azure",
      appFile: "models/custom.bicep",
      log
    });
    expect(h.state.plannedRepo).toBeUndefined();
    expect(h.state.deployingResources).toEqual([]);
    expect(runtimeState).toEqual({});
    h.finished.resolve();
  });

  it.each(["{", "null", "[]", "42", '"text"'])(
    "rejects malformed/objectless input %s",
    async (body) => {
      const h = harness();
      expect(
        await h.service.deploy({ instanceId: "panel", body })
      ).toMatchObject({ status: 400 });
      expect(h.start).not.toHaveBeenCalled();
    }
  );

  it.each([
    "targetRepo",
    "environment",
    "branch",
    "provider",
    "appFile",
    "attemptId"
  ])(
    "rejects a non-string %s rather than falling back to a different target",
    async (key) => {
      const h = harness();
      expect(
        await h.service.deploy({
          instanceId: "panel",
          body: body({ [key]: 7 })
        })
      ).toEqual({ status: 400, body: { error: `${key} must be a string.` } });
      expect(h.start).not.toHaveBeenCalled();
    }
  );

  it("fails before admission when the panel no longer exists", async () => {
    const h = harness();
    h.close();
    expect(
      await h.service.deploy({ instanceId: "panel", body: body() })
    ).toMatchObject({
      status: 400,
      body: { error: expect.stringContaining("unavailable") }
    });
    expect(h.start).not.toHaveBeenCalled();
  });

  it("returns acceptance before completion and projects rather than owns state", async () => {
    const h = harness({ plannedResources: [{ name: "web" }] });
    expect(
      await h.service.deploy({ instanceId: "panel", body: body() })
    ).toEqual({ status: 200, body: { ok: true } });
    const current = h.runtime.owner.lookup();
    expect(current.kind).toBe("found");
    if (current.kind !== "found") throw new Error("Missing deployment");
    expect(current.invocation.state).not.toBe(h.state);
    expect(h.state.deployingResources).toEqual([
      { name: "web", deployStatus: "pending" }
    ]);
    expect(h.state.deployingResources).not.toBe(
      current.invocation.state.deployingResources
    );
    h.state.deployStatus = "failed";
    expect(current.invocation.state.deployStatus).toBe("in_progress");
    h.finished.resolve();
    await vi.waitFor(() => expect(h.state.deployStatus).toBe("success"));
  });

  it("uses trusted workspace context but ignores workspace fields supplied in JSON", async () => {
    const h = harness({
      workspaceRepo: "acme/widgets",
      workspaceBranch: "worktree",
      workspacePath: "workspace",
      contextRepo: "acme/widgets",
      envName: "test",
      deployProvider: "azure",
      appFile: ".radius/custom.bicep"
    });
    await h.service.deploy({
      instanceId: "panel",
      body: JSON.stringify({
        workspacePath: "untrusted",
        workspaceBranch: "wrong"
      })
    });
    expect(h.start).toHaveBeenCalledWith(
      expect.objectContaining({
        repo: "acme/widgets",
        environment: "test",
        appFile: undefined
      }),
      expect.objectContaining({
        workspace: {
          repo: "acme/widgets",
          branch: "worktree",
          workspacePath: "workspace"
        }
      })
    );
    expect(h.state.deployingBranch).toBe("worktree");
    expect(h.state.appFile).toBe(".radius/app.bicep");
    h.finished.resolve();
  });

  it("does not fall back to Canvas target fields for explicit repair identity", async () => {
    const h = harness({
      contextRepo: "other/repo",
      envName: "other",
      deployProvider: "aws",
      appFile: "other.bicep"
    });
    const result = await h.service.deploy({
      instanceId: "panel",
      body: JSON.stringify({ attemptId: "attempt:missing" })
    });
    expect(result.status).toBe(409);
    expect(h.start).toHaveBeenCalledWith(
      {
        attemptId: "attempt:missing",
        repo: undefined,
        environment: undefined,
        branch: undefined,
        provider: undefined,
        appFile: undefined
      },
      expect.any(Object)
    );
  });

  it("serializes the repair budget returned by the owner without creating a new loop", async () => {
    const h = harness();
    const target = {
      repo: "acme/widgets",
      environment: "production",
      branch: "feature",
      provider: "azure",
      appFile: ".radius/app.bicep"
    };
    const reservation = h.runtime.owner.reserve(target, "deploy");
    if (!reservation) throw new Error("Target is busy");
    const previous = h.runtime.owner.begin(
      target,
      {
        deployStatus: "failed",
        deployRepairAttempts: 1
      },
      reservation
    );
    previous.state.deployAttempt = { id: previous.attemptId };
    h.runtime.owner.release(reservation);
    const response = await h.service.deploy({
      instanceId: "panel",
      body: JSON.stringify({ attemptId: previous.attemptId })
    });
    expect(response).toEqual({
      status: 200,
      body: { ok: true, repairAttempt: 2, repairAttemptCap: 5 }
    });
    expect(h.state.deployAttempt?.id).toBe(previous.attemptId);
    expect(h.state.deployGeneration).toBe(2);
    h.finished.resolve();
  });

  it("does not deploy into a stale planned repository after a context switch", async () => {
    const h = harness({
      plannedRepo: "acme/widgets",
      contextRepo: "other/repo",
      envName: "test"
    });
    await h.service.deploy({ instanceId: "panel", body: "{}" });
    expect(h.state.deployingRepo).toBe("other/repo");
    expect(h.start.mock.calls[0]?.[1]?.resources).toEqual([]);
    h.finished.resolve();
  });

  it("keeps admitted work when the view closes during an external target check", async () => {
    const h = harness();
    const check = createDeferred<null>();
    h.checked.mockImplementation(() => check.promise);
    const result = h.service.deploy({
      instanceId: "panel",
      body: body({ appFile: ".radius/app.bicep" })
    });
    h.close();
    check.resolve(null);
    expect(await result).toEqual({ status: 200, body: { ok: true } });
    expect(h.attach).not.toHaveBeenCalled();
    expect(h.runtime.owner.hasActiveWork()).toBe(true);
    h.finished.resolve();
  });

  it("uses the resolved root model instead of a previous deployment's file", async () => {
    const h = harness({ appFile: "old.bicep" });
    h.dependencies.readModelForSelection.mockResolvedValue({
      status: "missing"
    });
    expect(
      await h.service.deploy({ instanceId: "panel", body: body() })
    ).toMatchObject({ status: 200 });
    expect(h.dependencies.readModelForSelection).toHaveBeenCalledWith(
      { state: expect.objectContaining({ appFile: "old.bicep" }) },
      "acme/widgets",
      "feature",
      ".radius/app.bicep"
    );
    expect(h.state.appFile).toBe("app.bicep");
    h.finished.resolve();
  });

  it("refuses changed Canvas context while resolving the model", async () => {
    const h = harness({ contextBranch: "feature" });
    const selection = createDeferred<DeployModelSource>();
    h.dependencies.readModelForSelection.mockImplementation(
      () => selection.promise
    );
    const result = h.service.deploy({ instanceId: "panel", body: body() });
    await vi.waitFor(() =>
      expect(h.dependencies.readModelForSelection).toHaveBeenCalled()
    );
    h.state.contextBranch = "other";
    selection.resolve({ status: "missing" });
    expect(await result).toMatchObject({ status: 409 });
    expect(h.runtime.owner.hasActiveWork()).toBe(false);
    expect(h.attach).not.toHaveBeenCalled();
  });

  it("preserves fail-closed service errors and rejection status", async () => {
    const h = harness();
    h.checked.mockRejectedValue(new Error("GitHub unavailable"));
    const result = await h.service.deploy({
      instanceId: "panel",
      body: body()
    });
    expect(result).toMatchObject({
      status: 503,
      body: { error: expect.stringContaining("GitHub unavailable") }
    });
    expect(h.attach).not.toHaveBeenCalled();
  });

  it("serializes unexpected failures without accepting work", async () => {
    const h = harness();
    h.start.mockRejectedValue(new Error("invalid model path"));
    expect(
      await h.service.deploy({ instanceId: "panel", body: body() })
    ).toEqual({ status: 400, body: { error: "invalid model path" } });
  });

  it("preserves accepted work when attaching its optional view fails", async () => {
    const h = harness();
    const failure = new Error("View detached");
    h.attach.mockImplementation(() => {
      throw failure;
    });
    expect(
      await h.service.deploy({ instanceId: "panel", body: body() })
    ).toEqual({ status: 200, body: { ok: true } });
    expect(h.dependencies.reportError).toHaveBeenCalledWith(failure);
    expect(h.runtime.owner.hasActiveWork()).toBe(true);
    h.finished.resolve();
  });
});
