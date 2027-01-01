import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createWorkflowObservationScope,
  type DeploymentRuntime
} from "@radius-project/adapter-shared";
import { createTestDeploymentRuntime } from "../../../test/support/server/deployment-runtime.js";
import { createDeferred } from "../../../test/support/browser/fakes.js";
import {
  createDeployRequestService,
  type DeployRequestDependencies
} from "./deploy-request.js";
import type { PlannedGraphRecoveryService } from "./deploy-planned-graph.js";
import { createDeploymentViews } from "./deployment-views.js";
import type { CanvasState } from "../../shared.js";
import type { DeployModelSource } from "./deploy-model-source.js";
import type { DeploymentPreparation } from "../../deploy-tools.js";
import { hashAppBicep } from "../../app-bicep-hash.js";

const runtimes: DeploymentRuntime[] = [];
afterEach(async () => {
  await Promise.all(
    runtimes.splice(0).map((runtime) => runtime.owner.shutdown(1000))
  );
});

function harness(state: CanvasState = {}) {
  const finished = createDeferred<void>();
  const checked = vi.fn(async () => null);
  const runtime = createTestDeploymentRuntime({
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
    readModelForSelection: vi.fn<
      DeployRequestDependencies["readModelForSelection"]
    >(async () => ({
      status: "available",
      content: "model",
      fromWorkspace: true
    })),
    readModelOnGitHub: vi.fn<DeployRequestDependencies["readModelOnGitHub"]>(
      async () => ({ status: "missing" })
    ),
    runtime: { ...runtime, start },
    readInstanceEntry: () => entry,
    readDeploymentDefaults: views.defaults,
    attach,
    reportError: vi.fn(),
    errorMessage: (error: unknown) =>
      error instanceof Error ? error.message : String(error),
    queuePreparation: vi.fn(
      async (
        _preparation: DeploymentPreparation
      ): Promise<{ status: number; error?: string }> => ({ status: 200 })
    )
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

  describe("a model that needs the later modeling stages", () => {
    const MODEL =
      "resource app 'Radius.Core/applications@2025-08-01-preview' = {}\n";
    const needs =
      "This app is not ready to deploy to Azure yet, so nothing was deployed yet.";
    const ask = "plan my app for Azure, make it ready to deploy, and deploy it";
    const handed =
      "It asks you before it commits and pushes, and then it deploys.";
    const unpublished =
      "Your app is ready to deploy, but deployments run from GitHub, and branch feature on GitHub does not have these changes yet. Nothing was deployed yet.";
    // The model and its origin record from one source.
    function files(
      record: Record<string, string> | undefined,
      fromWorkspace = true,
      content = MODEL
    ) {
      const origin = JSON.stringify({
        generatedAt: "2026-12-01T00:00:00Z",
        sourceCommit: "a".repeat(40),
        appBicepHash: hashAppBicep(MODEL),
        ...record
      });
      return async (
        _entry: unknown,
        _repo: string,
        _branch: string,
        path: string
      ): Promise<DeployModelSource> => ({
        status: "available",
        content: path === ".radius/app.bicep" ? content : origin,
        fromWorkspace
      });
    }
    async function deploy(h: ReturnType<typeof harness>) {
      return h.service.deploy({
        instanceId: "panel",
        body: body({ provider: "azure" })
      });
    }
    // Nothing was admitted, so no deployment exists or holds the target.
    function expectNoDeployment(h: ReturnType<typeof harness>) {
      expect(h.runtime.owner.lookup()).toEqual({ kind: "missing" });
      expect(h.runtime.owner.hasActiveWork()).toBe(false);
      expect(h.attach).not.toHaveBeenCalled();
    }

    it("queues one prompt for a worktree model and deploys nothing", async () => {
      const h = harness();
      h.dependencies.readModelForSelection.mockImplementation(
        files({ stage: "model" })
      );
      expect(await deploy(h)).toEqual({
        status: 409,
        body: {
          error: `${needs} Copilot is planning it for Azure, making it ready to deploy, and publishing it in the chat. ${handed}`,
          severity: "info",
          copilot: { since: 0 }
        }
      });
      expect(h.dependencies.queuePreparation).toHaveBeenCalledOnce();
      expect(h.dependencies.queuePreparation.mock.calls[0][0]).toMatchObject({
        target: {
          repo: "acme/widgets",
          branch: "feature",
          environment: "production",
          provider: "azure"
        },
        stages: ["plan", "complete"],
        paths: [".radius"]
      });
      expectNoDeployment(h);
    });

    it("names only Complete when the model is already planned", async () => {
      const h = harness();
      h.dependencies.readModelForSelection.mockImplementation(
        files({ stage: "plan", provider: "azure" })
      );
      expect(await deploy(h)).toMatchObject({
        status: 409,
        body: {
          error: `${needs} Copilot is making it ready to deploy and publishing it in the chat. ${handed}`
        }
      });
      expect(h.dependencies.queuePreparation.mock.calls[0][0].stages).toEqual([
        "complete"
      ]);
    });

    it("hands Copilot the newest deploy of the target, so the page waits for a later one", async () => {
      const h = harness();
      h.dependencies.readModelForSelection.mockImplementation(
        files({ stage: "complete", provider: "azure" })
      );
      h.dependencies.readModelOnGitHub.mockImplementation(
        files({ stage: "complete", provider: "azure" }, false)
      );
      expect(await deploy(h)).toMatchObject({ status: 200 });
      h.finished.resolve();
      const found = h.runtime.owner.lookupTarget({
        repo: "acme/widgets",
        environment: "production"
      });
      if (found.kind !== "found") throw new Error("No deploy was admitted.");
      await vi.waitFor(() =>
        expect(h.runtime.owner.hasActiveWork()).toBe(false)
      );
      h.dependencies.readModelOnGitHub.mockImplementation(
        files({ stage: "model" }, false, "earlier model")
      );
      expect(await deploy(h)).toMatchObject({
        status: 409,
        body: { copilot: { since: found.invocation.generation } }
      });
      expect(found.invocation.generation).toBeGreaterThan(0);
    });

    it("names the stages without a prompt for a model read from GitHub", async () => {
      const h = harness();
      h.dependencies.readModelForSelection.mockImplementation(
        files({ stage: "model" }, false)
      );
      expect(await deploy(h)).toEqual({
        status: 409,
        body: {
          error: `${needs} Open a Copilot session on branch feature of acme/widgets, and ask Copilot to "${ask}".`,
          severity: "info"
        }
      });
      expect(h.dependencies.queuePreparation).not.toHaveBeenCalled();
      expectNoDeployment(h);
    });

    it("reports a prompt that the session did not accept", async () => {
      const h = harness();
      h.dependencies.readModelForSelection.mockImplementation(
        files({ stage: "model" })
      );
      h.dependencies.queuePreparation.mockResolvedValue({
        status: 503,
        error: "Could not reach the Copilot session to run this command."
      });
      expect(await deploy(h)).toEqual({
        status: 409,
        body: {
          error: `${needs} Radius could not ask Copilot to do this. Could not reach the Copilot session to run this command. In the chat, ask Copilot to "${ask}".`
        }
      });
      expectNoDeployment(h);
    });

    it("leaves a provider that is not enabled to the runtime", async () => {
      const h = harness();
      h.dependencies.readModelForSelection.mockImplementation(
        files({ stage: "model" })
      );
      expect(
        await h.service.deploy({
          instanceId: "panel",
          body: body({ provider: "aws" })
        })
      ).toEqual({
        status: 400,
        body: { error: "The requested deployment provider is not enabled." }
      });
      expect(h.dependencies.readModelForSelection).not.toHaveBeenCalled();
      expect(h.dependencies.queuePreparation).not.toHaveBeenCalled();
    });

    it("leaves a target that another operation holds to the runtime", async () => {
      const h = harness();
      h.dependencies.readModelForSelection.mockImplementation(
        files({ stage: "model" })
      );
      h.runtime.owner.reserve(
        { repo: "acme/widgets", environment: "production" },
        "delete"
      );
      expect(await deploy(h)).toEqual({
        status: 409,
        body: {
          error:
            "Another deployment operation for this repository and environment is in progress."
        }
      });
      expect(h.dependencies.readModelForSelection).not.toHaveBeenCalled();
      expect(h.dependencies.queuePreparation).not.toHaveBeenCalled();
    });

    it("queues no prompt when the Canvas context changes during the check", async () => {
      const h = harness({ contextBranch: "feature" });
      const read = createDeferred<void>();
      const stageModel = files({ stage: "model" });
      h.dependencies.readModelForSelection.mockImplementation(
        async (entry, repo, branch, path) => {
          await read.promise;
          return stageModel(entry, repo, branch, path);
        }
      );
      const result = deploy(h);
      await vi.waitFor(() =>
        expect(h.dependencies.readModelForSelection).toHaveBeenCalled()
      );
      h.state.contextBranch = "other";
      read.resolve();
      expect(await result).toEqual({
        status: 409,
        body: { error: "The model selection changed. Nothing was deployed." }
      });
      expect(h.dependencies.queuePreparation).not.toHaveBeenCalled();
    });

    it("fails closed when the record of a GitHub model cannot be read", async () => {
      const h = harness();
      const model = files({ stage: "model" }, false);
      h.dependencies.readModelForSelection.mockImplementation(
        async (entry, repo, branch, path) =>
          path === ".radius/app.bicep" ?
            model(entry, repo, branch, path)
          : { status: "unavailable", error: "GitHub unavailable" }
      );
      expect(await deploy(h)).toMatchObject({
        status: 503,
        body: { error: expect.stringContaining("GitHub unavailable") }
      });
      expect(h.dependencies.queuePreparation).not.toHaveBeenCalled();
      expectNoDeployment(h);
    });

    it("reads a worktree model's record from the worktree only", async () => {
      const h = harness();
      const local = files({});
      h.dependencies.readModelForSelection.mockImplementation(
        async (entry, repo, branch, path, options) =>
          path === ".radius/app.bicep" ? local(entry, repo, branch, path)
          : options?.workspaceOnly ? { status: "missing" }
          : { status: "unavailable", error: "GitHub unavailable" }
      );
      expect(await deploy(h)).toMatchObject({ status: 200 });
      expect(h.dependencies.readModelForSelection).toHaveBeenCalledWith(
        expect.anything(),
        "acme/widgets",
        "feature",
        ".radius/app.origin.json",
        { workspaceOnly: true }
      );
      expect(h.dependencies.queuePreparation).not.toHaveBeenCalled();
      h.finished.resolve();
    });

    it("hands a ready worktree model that GitHub does not have to Copilot", async () => {
      const h = harness();
      h.dependencies.readModelForSelection.mockImplementation(
        files({ stage: "complete", provider: "azure" })
      );
      h.dependencies.readModelOnGitHub.mockImplementation(
        files({ stage: "model" }, false, "earlier model")
      );
      expect(await deploy(h)).toEqual({
        status: 409,
        body: {
          error: `${unpublished} Copilot is publishing it in the chat. ${handed}`,
          severity: "info",
          copilot: { since: 0 }
        }
      });
      expect(h.dependencies.queuePreparation).toHaveBeenCalledWith({
        target: expect.objectContaining({
          repo: "acme/widgets",
          branch: "feature",
          environment: "production",
          provider: "azure"
        }),
        stages: [],
        paths: [".radius"]
      });
      expectNoDeployment(h);
    });

    it("hands Copilot a ready worktree model while GitHub has no model", async () => {
      const h = harness();
      h.dependencies.readModelForSelection.mockImplementation(
        files({ stage: "complete", provider: "azure" })
      );
      expect(await deploy(h)).toMatchObject({
        status: 409,
        body: {
          error: expect.stringContaining("does not have these changes yet"),
          copilot: { since: 0 }
        }
      });
      expect(h.dependencies.readModelOnGitHub).toHaveBeenCalledOnce();
      expect(h.dependencies.queuePreparation).toHaveBeenCalledOnce();
      expectNoDeployment(h);
    });

    it("says what to ask Copilot when the ready model's prompt is refused", async () => {
      const h = harness();
      h.dependencies.readModelForSelection.mockImplementation(
        files({ stage: "complete", provider: "azure" })
      );
      h.dependencies.queuePreparation.mockResolvedValue({ status: 400 });
      expect(await deploy(h)).toEqual({
        status: 409,
        body: {
          error: `${unpublished} Radius could not ask Copilot to do this. The session did not accept the prompt. In the chat, ask Copilot to "commit and push the changes in .radius/, and deploy my app".`
        }
      });
    });

    it("deploys a ready worktree model that GitHub has", async () => {
      const h = harness();
      const ready = files({ stage: "complete", provider: "azure" });
      h.dependencies.readModelForSelection.mockImplementation(ready);
      h.dependencies.readModelOnGitHub.mockImplementation(
        files({ stage: "complete", provider: "azure" }, false)
      );
      expect(await deploy(h)).toMatchObject({ status: 200 });
      h.finished.resolve();
    });

    it("deploys a model whose record has no stage, without reading GitHub", async () => {
      const h = harness();
      h.dependencies.readModelForSelection.mockImplementation(files({}));
      expect(await deploy(h)).toMatchObject({ status: 200 });
      expect(h.dependencies.readModelOnGitHub).not.toHaveBeenCalled();
      expect(h.dependencies.queuePreparation).not.toHaveBeenCalled();
      h.finished.resolve();
    });

    it("deploys a model that its stage record no longer describes", async () => {
      const h = harness();
      h.dependencies.readModelForSelection.mockImplementation(
        files({ stage: "model" }, true, `${MODEL}// edited\n`)
      );
      expect(await deploy(h)).toMatchObject({ status: 200 });
      expect(h.dependencies.queuePreparation).not.toHaveBeenCalled();
      h.finished.resolve();
    });

    it.each([".radius/app.bicep", "./.radius/app.bicep"])(
      "refuses a named %j as it refuses the Deploy button's model",
      async (appFile) => {
        const h = harness();
        h.dependencies.readModelForSelection.mockImplementation(
          files({ stage: "model" })
        );
        const named = await h.service.deploy({
          instanceId: "panel",
          body: body({ provider: "azure", appFile })
        });
        expect(named.status).toBe(409);
        expect(named).toEqual(await deploy(h));
        expect(h.dependencies.queuePreparation).toHaveBeenCalledTimes(2);
        expectNoDeployment(h);
      }
    );
  });

  it.each([
    "readInstanceEntry",
    "attach",
    "errorMessage",
    "reportError",
    "readModelForSelection",
    "readModelOnGitHub",
    "queuePreparation"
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
      body: body({ appFile: "app.bicep" })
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
