import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createWorkflowObservationScope,
  type DeploymentRuntime
} from "@radius-project/adapter-shared";
import { createTestDeploymentRuntime } from "../../../test/support/server/deployment-runtime.js";
import { createDeferred } from "../../../test/support/browser/fakes.js";
import {
  createDeployCopilotService,
  currentDeployGeneration
} from "./deploy-copilot.js";
import type { CanvasState } from "../../shared.js";
import type { DeploymentPreparation } from "../../deploy-tools.js";

const runtimes: DeploymentRuntime[] = [];
afterEach(async () => {
  await Promise.all(
    runtimes.splice(0).map((runtime) => runtime.owner.shutdown(1000))
  );
});

const TARGET = { repo: "acme/widgets", environment: "dev" };
// A status read that accepts a deploy of any branch.
const ANY = { ...TARGET, branch: "" };

function failedPush(extra: Partial<CanvasState> = {}): CanvasState {
  return {
    workspaceRepo: "Acme/Widgets",
    workspaceBranch: "feature",
    deployStatus: "failed",
    deployErrorKind: "branch-not-pushed",
    deployErrorPaths: ".radius,app.origin.json",
    deployGeneration: 4,
    deployAttempt: {
      id: "attempt",
      targetRepo: "acme/widgets",
      branch: "feature",
      environment: "dev",
      provider: "azure",
      appFile: ".radius/app.bicep"
    },
    ...extra
  };
}

function harness(state?: CanvasState, firstStatus = "in_progress") {
  const finished = createDeferred<void>();
  let status = firstStatus;
  const runtime = createTestDeploymentRuntime({
    resolveDeployment: async () => null,
    createExecution: () => ({
      observation: createWorkflowObservationScope(() => {
        throw new Error("Unexpected artifact read");
      }),
      monitor: {
        async run({ entry }) {
          entry.state.deployStatus = status;
          // A run URL exists only once the monitor found the run.
          if (status)
            entry.state.deployRunUrl = "https://github.com/acme/widgets/run/1";
          await finished.promise;
          entry.state.deployStatus = "failed";
          entry.state.deployError = "The deploy failed.";
          entry.state.deployErrorKind = "workflow-preflight-failed";
        }
      }
    })
  });
  runtimes.push(runtime);
  const queuePreparation = vi.fn(
    async (
      _preparation: DeploymentPreparation
    ): Promise<{ status: number; error?: string }> => ({ status: 200 })
  );
  const entry = state ? { state } : undefined;
  const service = createDeployCopilotService({
    runtime,
    readInstanceEntry: (instanceId) =>
      instanceId === "panel" ? entry : undefined,
    isValidRepoSlug: (value) =>
      typeof value === "string" && /^[\w.-]+\/[\w.-]+$/.test(value),
    queuePreparation
  });
  async function deploy() {
    const result = await runtime.start({
      ...TARGET,
      branch: "feature",
      provider: "azure",
      appFile: "app.bicep"
    });
    if (!result.ok) throw new Error(result.error);
    return result.invocation;
  }
  return {
    runtime,
    service,
    queuePreparation,
    deploy,
    finish() {
      status = "failed";
      finished.resolve();
    }
  };
}

describe("createDeployCopilotService", () => {
  it("fails construction without the runtime's target lookup", () => {
    expect(() =>
      createDeployCopilotService({
        runtime: {} as Pick<DeploymentRuntime, "owner">,
        readInstanceEntry: () => undefined,
        isValidRepoSlug: () => true,
        queuePreparation: async () => ({ status: 200 })
      })
    ).toThrow(
      "createDeployCopilotService requires runtime.owner.lookupTarget."
    );
  });

  describe("status", () => {
    it("reports generation 0 when the runtime knows no deploy of the target", () => {
      const h = harness();
      expect(h.service.status(ANY)).toEqual({
        status: 200,
        body: { generation: 0 }
      });
      expect(currentDeployGeneration(h.runtime, TARGET)).toBe(0);
    });

    it("reports a deploy that someone else started, through its outcome", async () => {
      const h = harness();
      const invocation = await h.deploy();
      await vi.waitFor(() =>
        expect(h.service.status(ANY).body).toMatchObject({
          status: "in_progress"
        })
      );
      expect(h.service.status(ANY)).toEqual({
        status: 200,
        body: {
          generation: invocation.generation,
          status: "in_progress",
          error: "",
          errorKind: "",
          runUrl: "https://github.com/acme/widgets/run/1"
        }
      });
      expect(
        currentDeployGeneration(h.runtime, {
          repo: "ACME/widgets",
          environment: "DEV"
        })
      ).toBe(invocation.generation);
      h.finish();
      await vi.waitFor(() =>
        expect(h.service.status(ANY).body).toMatchObject({
          status: "failed",
          error: "The deploy failed.",
          errorKind: "workflow-preflight-failed"
        })
      );
      expect(h.service.status({ ...ANY, environment: "prod" })).toEqual({
        status: 200,
        body: { generation: 0 }
      });
    });

    it("reads another branch's deploy to the environment as no deploy yet", async () => {
      const h = harness();
      const invocation = await h.deploy();
      expect(h.service.status({ ...TARGET, branch: "main" })).toEqual({
        status: 200,
        body: { generation: 0 }
      });
      expect(
        h.service.status({ ...TARGET, branch: "feature" }).body
      ).toMatchObject({ generation: invocation.generation });
      h.finish();
    });

    it("reports a deploy whose monitor has not set a status as pending", async () => {
      const h = harness(undefined, "");
      await h.deploy();
      await vi.waitFor(() =>
        expect(h.service.status(ANY).body).toMatchObject({
          status: "pending",
          runUrl: ""
        })
      );
      h.finish();
    });

    it.each([
      { repo: "", environment: "dev", branch: "" },
      { repo: "not a repo", environment: "dev", branch: "" },
      { repo: "acme/widgets", environment: " ", branch: "feature" }
    ])("refuses an invalid target $repo $environment", (target) => {
      expect(harness().service.status(target)).toEqual({
        status: 400,
        body: {
          error: "A valid repo (owner/repo) and environment are required."
        }
      });
    });
  });

  describe("publish", () => {
    it("hands the failed deploy's own target and uncommitted paths to Copilot", async () => {
      const h = harness(failedPush());
      expect(
        await h.service.publish({ instanceId: "panel", generation: 4 })
      ).toEqual({ status: 200, body: { ok: true, since: 0 } });
      expect(h.queuePreparation).toHaveBeenCalledWith({
        target: {
          repo: "acme/widgets",
          branch: "feature",
          environment: "dev",
          provider: "azure",
          appFile: ".radius/app.bicep"
        },
        stages: [],
        paths: [".radius", "app.origin.json"]
      });
    });

    it("pushes only when no generated file is uncommitted, and returns the newest deploy", async () => {
      const state = failedPush({ deployErrorPaths: null });
      delete state.deployAttempt?.appFile;
      const h = harness(state);
      const invocation = await h.deploy();
      expect(
        await h.service.publish({ instanceId: "panel", generation: 4 })
      ).toEqual({
        status: 200,
        body: { ok: true, since: invocation.generation }
      });
      expect(h.queuePreparation.mock.calls[0][0]).toMatchObject({
        target: { appFile: "" },
        paths: []
      });
      h.finish();
    });

    it.each([
      ["no canvas", "other", undefined],
      ["a deploy that did not fail", "panel", { deployStatus: "in_progress" }],
      ["another failure", "panel", { deployErrorKind: "cloud-auth-drift" }],
      ["no attempt", "panel", { deployAttempt: undefined }],
      [
        "an attempt without a provider",
        "panel",
        {
          deployAttempt: {
            id: "a",
            targetRepo: "acme/widgets",
            branch: "feature",
            environment: "dev"
          }
        }
      ]
    ] as const)("asks nothing for %s", async (_label, instanceId, change) => {
      const h = harness(failedPush(change));
      expect(await h.service.publish({ instanceId, generation: 4 })).toEqual({
        status: 409,
        body: {
          error:
            "This canvas has no deploy that is waiting for a push, so Radius asked Copilot nothing. Deploy again to see the current result."
        }
      });
      expect(h.queuePreparation).not.toHaveBeenCalled();
    });

    it.each([3, 5])("refuses a panel for generation %i", async (generation) => {
      const h = harness(failedPush());
      expect(
        await h.service.publish({ instanceId: "panel", generation })
      ).toEqual({
        status: 409,
        body: {
          error:
            "This deploy is no longer the canvas's latest one, so Radius asked Copilot nothing. Deploy again to see the current result."
        }
      });
      expect(h.queuePreparation).not.toHaveBeenCalled();
    });

    it("treats a missing generation as 0", async () => {
      const h = harness(failedPush({ deployGeneration: undefined }));
      expect(
        (await h.service.publish({ instanceId: "panel", generation: 0 })).status
      ).toBe(200);
    });

    it.each([
      { workspaceRepo: "acme/other" },
      { workspaceRepo: undefined },
      { workspaceBranch: "main" }
    ])(
      "refuses a workspace that is not the deploy's branch: %o",
      async (change) => {
        const h = harness(failedPush(change));
        expect(
          await h.service.publish({ instanceId: "panel", generation: 4 })
        ).toEqual({
          status: 409,
          body: {
            error:
              "This Copilot session's workspace is not branch feature of acme/widgets, so Copilot cannot push it from here. Push the branch from its own workspace, then deploy again."
          }
        });
        expect(h.queuePreparation).not.toHaveBeenCalled();
      }
    );

    it.each([
      [
        { status: 503, error: "Could not reach the Copilot session." },
        "Could not reach the Copilot session."
      ],
      [{ status: 400 }, "The session did not accept the prompt."]
    ])(
      "reports a prompt the session did not accept",
      async (queued, reason) => {
        const h = harness(failedPush());
        h.queuePreparation.mockResolvedValue(queued);
        expect(
          await h.service.publish({ instanceId: "panel", generation: 4 })
        ).toEqual({
          status: 502,
          body: {
            error: `Radius could not ask Copilot to push and deploy. ${reason}`
          }
        });
      }
    );
  });
});
