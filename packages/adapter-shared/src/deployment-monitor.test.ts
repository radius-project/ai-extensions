import {
  applyDeployMessages,
  applyDeployStatusToResources,
  redactCredentials
} from "@radius-project/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDeployMonitorService,
  type DeployMonitorDependencies,
  type DeployMonitorRequest,
  type DeployMonitorStatusReader,
  type DeployRunDetail,
  type DeployResourceStatus
} from "./deployment-monitor.js";
import { createDeployDispatchService } from "./deployment-dispatch.js";
import { createDeployOutcomeService } from "./deployment-outcome.js";
import {
  observeWorkflowRun,
  parseWorkflowProtection,
  WORKFLOW_READ_LIMITS
} from "@radius-project/core";
import { pendingEnvironment } from "@radius-project/adapter-shared/test-support/workflow-observation";
import { createWorkflowObservationScope } from "./workflow-observation-scope.js";
import {
  readWorkflowRun,
  readWorkflowLog,
  type WorkflowExecution
} from "@radius-project/adapter-shared";
import type { DeployOutcomeRequest } from "./deployment-outcome.js";
import type {
  DeploymentResource as CanvasGraphResource,
  DeploymentState as CanvasState
} from "@radius-project/core";
import { createDeploymentDeferred as createDeferred } from "../test/support/deployment.js";
import { DEPLOY_COMPLETED_UNCONFIRMED_MESSAGE as explanation } from "@radius-project/core";
import {
  DEPLOY_MONITOR_TIMED_OUT_MESSAGE,
  settleDeployStatuses
} from "@radius-project/core";

// A full watch window: 60 polls 5s apart for the first 5 minutes, then 220
// polls 15s apart up to 60 minutes, plus the read at the end of the window.
const WATCH_SLEEPS = 280;
const WATCH_READS = WATCH_SLEEPS + 1;

// A deterministic clock: every read advances by one tick, so the heartbeat and
// the pending-node fallback can be driven without a real timer.
function clock(step = 1000) {
  let value = 1_700_000_000_000;
  return {
    now: () => {
      value += step;
      return value;
    },
    set: (next: number) => {
      value = next;
    }
  };
}

function dependencies(
  overrides: Partial<DeployMonitorDependencies> = {}
): DeployMonitorDependencies {
  return {
    plannedGraph: {
      recover: () => {
        throw new Error("plannedGraph.recover not stubbed");
      }
    },
    dispatch: {
      prepareAndDispatch: () =>
        Promise.resolve({
          dispatched: true,
          workflowFile: "run-rad-commands.yml",
          dispatchedAt: 10,
          environment: "production",
          baselineRunId: null
        })
    },
    outcome: {
      settle: () => {
        throw new Error("outcome.settle not stubbed");
      }
    },
    deployRadCommandsStep: "Run rad commands",
    unconfirmedRunKind: "run-unconfirmed",
    findWorkflowRun: () => Promise.resolve(77),
    getRunDetail: () =>
      Promise.resolve({
        status: "completed",
        conclusion: "success",
        steps: []
      }),
    createStatusReader: () => Promise.resolve(reader()),
    buildDeployStatusMap: () => new Map<string, DeployResourceStatus>(),
    buildDeployMessageMap: () => new Map<string, string>(),
    applyDeployMessages: () => {},
    applyDeployStatusToResources: () => [],
    settleDeployStatuses: () => {},
    generatePortalUrl: (resourceType, provider) =>
      `https://portal.test/${provider}/${resourceType}`,
    optionalString: (value) => (typeof value === "string" ? value : ""),
    errorMessage: (error) =>
      error instanceof Error ? error.message : String(error),
    sleep: () => Promise.resolve(),
    now: () => 1_700_000_000_000,
    ...overrides
  };
}

// GitHub scopes a run read to one repository and run; answer only the run the
// default fakes dispatched and found.
function trackedRun(repo: string, runId: number | string): Promise<void> {
  if (repo !== "acme/widgets" || String(runId) !== "77")
    return Promise.reject(new Error(`Unexpected run read: ${repo} ${runId}`));
  return Promise.resolve();
}

function reader(): DeployMonitorStatusReader {
  return {
    progress: () => Promise.resolve(null),
    graph: () => Promise.resolve({ graph: null, status: "missing" }),
    controlPlaneLog: () => Promise.resolve(null)
  };
}

function request(overrides: Partial<DeployMonitorRequest> = {}): {
  request: DeployMonitorRequest;
  logs: string[];
  state: CanvasState;
} {
  const logs: string[] = [];
  const state: CanvasState = {};
  return {
    logs,
    state,
    request: {
      appFile: ".radius/app.bicep",
      entry: { state },
      repo: "acme/widgets",
      branch: "feat",
      provider: "azure",
      requestedEnvironment: "production",
      resources: [],
      log: (message) => logs.push(message),
      ...overrides
    }
  };
}

function completedRun(steps: DeployRunDetail["steps"] = []): DeployRunDetail {
  return { status: "completed", conclusion: "success", steps };
}

function settleRecorder() {
  const calls: DeployOutcomeRequest[] = [];
  return {
    calls,
    outcome: {
      settle: (call: DeployOutcomeRequest) => {
        calls.push(call);
        return Promise.resolve();
      }
    }
  };
}

afterEach(() => vi.useRealTimers());

describe("complete monitor progress notifications", () => {
  it("publishes message-only updates and fully propagated output statuses before transition logs", async () => {
    const resource: CanvasGraphResource = {
      name: "api",
      deployStatus: "in_progress",
      outputResources: [{ name: "container", type: "container" }]
    };
    const snapshots: CanvasGraphResource[] = [];
    const loggedSnapshots: CanvasGraphResource[] = [];
    let poll = 0;
    const f = request({
      resources: [resource],
      onProgress: () => snapshots.push(structuredClone(resource)),
      log: (message) => {
        if (message.includes("api") && message.endsWith("success"))
          loggedSnapshots.push(structuredClone(resource));
      }
    });
    await createDeployMonitorService(
      dependencies({
        applyDeployMessages,
        applyDeployStatusToResources,
        buildDeployStatusMap: () =>
          new Map([["api", poll >= 3 ? "success" : "in_progress"]]),
        now: clock(10_000).now,
        buildDeployMessageMap: () =>
          new Map([["api", poll === 1 ? "Starting" : "Still provisioning"]]),
        getRunDetail: async () => {
          poll++;
          return poll > 3 ? completedRun() : (
              {
                status: "in_progress",
                conclusion: null,
                steps: [{ name: "Run rad commands", status: "in_progress" }]
              }
            );
        },
        outcome: settleRecorder().outcome
      })
    ).run(f.request);
    expect(snapshots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ deployMessage: "Starting" }),
        expect.objectContaining({
          deployMessage: "Still provisioning",
          deployStatus: "in_progress"
        }),
        expect.objectContaining({
          deployStatus: "success",
          outputResources: [
            expect.objectContaining({
              deployStatus: "success",
              portalUrl: "https://portal.test/azure/container"
            })
          ]
        })
      ])
    );
    expect(loggedSnapshots).toEqual([
      expect.objectContaining({
        deployStatus: "success",
        outputResources: [
          expect.objectContaining({
            deployStatus: "success",
            portalUrl: "https://portal.test/azure/container"
          })
        ]
      })
    ]);
  });
});

describe("protection observation narration", () => {
  const waiting: DeployRunDetail = {
    status: "waiting",
    conclusion: null,
    steps: [],
    protection: parseWorkflowProtection([pendingEnvironment])
  };
  it.each(["queued", "in_progress"])(
    "narrates leaving protection wait for %s once without implying approval or lost evidence",
    async (status) => {
      const f = request();
      const settled = settleRecorder();
      const details: DeployRunDetail[] = [
        waiting,
        waiting,
        { status, steps: [] },
        { status, steps: [] },
        completedRun()
      ];
      await createDeployMonitorService(
        dependencies({
          plannedGraph: { recover: async () => null },
          ...settled,
          getRunDetail: async () => {
            expect(settled.calls).toHaveLength(0);
            const detail = details.shift();
            if (!detail) throw new Error("Unexpected poll");
            return detail;
          }
        })
      ).run(f.request);
      expect(
        f.logs.filter((line) => line.includes("is waiting on protection rules"))
      ).toHaveLength(1);
      expect(
        f.logs.filter((line) => line.includes("run left the protection wait"))
      ).toEqual([
        "Observation: run left the protection wait; continuing to monitor."
      ]);
      expect(f.logs.join("\n")).not.toMatch(
        /approved|approval status is unknown/
      );
      expect(settled.calls).toHaveLength(1);
      expect(settled.calls[0].conclusion).toBe("success");
    }
  );

  it("deduplicates lost protection detail while still waiting without claiming the run resumed", async () => {
    const f = request();
    const settled = settleRecorder();
    const details: DeployRunDetail[] = [
      waiting,
      { status: "waiting", steps: [] },
      { status: "waiting", steps: [] },
      waiting,
      completedRun()
    ];
    await createDeployMonitorService(
      dependencies({
        plannedGraph: { recover: async () => null },
        ...settled,
        getRunDetail: async () => {
          const detail = details.shift();
          if (!detail) throw new Error("Unexpected poll");
          return detail;
        }
      })
    ).run(f.request);
    expect(
      f.logs.filter((line) => line.includes("protection was not rechecked"))
    ).toEqual([
      "Observation: current environment protection was not rechecked; approval status is unknown."
    ]);
    expect(f.logs.join("\n")).not.toContain("run left the protection wait");
    expect(f.logs.join("\n")).toContain(
      "workflow completed; earlier protection observations are historical"
    );
    expect(settled.calls).toHaveLength(1);
  });
  it("supersedes waiting narration before an unsupported completed conclusion stops observation", async () => {
    const f = request();
    const getRunDetail = vi
      .fn<DeployMonitorDependencies["getRunDetail"]>()
      .mockResolvedValueOnce(waiting)
      .mockResolvedValueOnce({
        status: "completed",
        conclusion: "future_conclusion",
        steps: []
      });
    await createDeployMonitorService(
      dependencies({
        plannedGraph: { recover: async () => null },
        getRunDetail
      })
    ).run(f.request);
    expect(f.logs.join("\n")).toContain(
      "earlier protection observations are historical"
    );
    expect(f.state.deployErrorKind).toBe("run-unconfirmed");
    expect(f.state.deployError).toContain(explanation);
  });
  it.each(["success", "failure", "cancelled"])(
    "deduplicates historical waiting evidence and settles only confirmed %s",
    async (conclusion) => {
      const f = request();
      const settled = settleRecorder();
      const details: Array<DeployRunDetail | null> = [
        waiting,
        waiting,
        { ...waiting, protection: parseWorkflowProtection([]) },
        {
          ...waiting,
          protection: { state: "unavailable", reason: "authorization" }
        },
        null,
        waiting,
        { status: "in_progress", steps: [] },
        waiting,
        { status: "completed", conclusion, steps: [] }
      ];
      const monitor = createDeployMonitorService(
        dependencies({
          plannedGraph: { recover: async () => null },
          ...settled,
          getRunDetail: async () => {
            expect(settled.calls).toHaveLength(0);
            expect(f.state.deployErrorKind).not.toBe("run-unconfirmed");
            const detail = details.shift();
            if (detail === undefined) throw new Error("Unexpected poll");
            return detail;
          }
        })
      );
      await monitor.run(f.request);
      expect(
        f.logs.filter((line) => line.includes("is waiting on protection rules"))
      ).toHaveLength(3);
      expect(f.logs.join("\n")).toContain("Required reviewers are configured.");
      expect(f.logs.join("\n")).toContain("does not establish approval");
      expect(f.logs.join("\n")).toContain("unavailable (authorization)");
      expect(f.logs.join("\n")).toContain("workflow detail is unavailable");
      expect(f.logs.join("\n")).toContain("run left the protection wait");
      expect(f.logs.join("\n")).toContain(
        "earlier protection observations are historical"
      );
      expect(settled.calls).toHaveLength(1);
      expect(settled.calls[0].conclusion).toBe(conclusion);
    }
  );

  it.each(["stopped", "superseded"] as const)(
    "does not narrate late protection after %s",
    async (fence) => {
      const scope = createWorkflowObservationScope(() => {
        throw new Error("No artifact read");
      });
      let current = true;
      const started = createDeferred<void>();
      const detail = createDeferred<DeployRunDetail>();
      const f = request({ isCurrent: () => current });
      f.request.entry.observation = scope;
      const monitor = createDeployMonitorService(
        dependencies({
          plannedGraph: { recover: async () => null },
          getRunDetail: () => {
            started.resolve();
            return detail.promise;
          }
        })
      );
      const operation = monitor.run(f.request);
      await started.promise;
      if (fence === "stopped") scope.stop();
      else current = false;
      detail.resolve(waiting);
      await expect(operation).rejects.toMatchObject({ reason: "cancelled" });
      expect(f.logs.join("\n")).not.toContain("protection rules");
      expect(f.state.deployError).toBeUndefined();
      scope.stop();
    }
  );

  it("expires a protection wait as unconfirmed without asserting workflow failure or starting repair", async () => {
    const f = request();
    const settled = settleRecorder();
    const getRunDetail = vi.fn(async () => waiting);
    await createDeployMonitorService(
      dependencies({
        plannedGraph: { recover: async () => null },
        ...settled,
        getRunDetail
      })
    ).run(f.request);
    expect(getRunDetail).toHaveBeenCalledTimes(WATCH_READS);
    expect(
      f.logs.filter((line) => line.includes("is waiting on protection rules"))
    ).toHaveLength(1);
    expect(f.state.deployStatus).toBe("failed");
    expect(f.state.deployErrorKind).toBe("run-unconfirmed");
    expect(f.state.deployError).not.toContain("approval");
    expect(settled.calls).toHaveLength(0);
  });
});

describe("bounded monitor observation lifetime", () => {
  it.each([
    { fence: "superseded", conclusion: "future_conclusion" },
    { fence: "superseded", conclusion: "success" },
    { fence: "stopped", conclusion: "future_conclusion" },
    { fence: "stopped", conclusion: "success" }
  ])(
    "rejects late completed+$conclusion detail when $fence before publishing",
    async ({ fence, conclusion }) => {
      const scope =
        fence === "stopped" ?
          createWorkflowObservationScope(() => {
            throw new Error("No artifact read");
          })
        : undefined;
      const detail = createDeferred<DeployRunDetail>();
      const started = createDeferred<void>();
      let current = true;
      const state: CanvasState = { deployStatus: "deploying" };
      const resources: CanvasGraphResource[] = [
        {
          name: "api",
          deployStatus: "pending",
          outputResources: [{ name: "container", deployStatus: "pending" }]
        }
      ];
      const f = request({
        entry: { state, observation: scope },
        resources,
        isCurrent: () => current
      });
      const progress = vi.fn(async () => null);
      const settle = vi.fn(async () => {});
      const settleResources = vi.fn(settleDeployStatuses);
      const pending = createDeployMonitorService(
        dependencies({
          getRunDetail: () => {
            started.resolve();
            return detail.promise;
          },
          createStatusReader: async () => ({ ...reader(), progress }),
          outcome: { settle },
          settleDeployStatuses: settleResources
        })
      )
        .run(f.request)
        .catch((error: unknown) => error);

      await started.promise;
      const stateBefore = structuredClone(state);
      const resourcesBefore = structuredClone(resources);
      const logsBefore = [...f.logs];
      if (scope) scope.stop();
      else current = false;
      detail.resolve({
        status: "completed",
        conclusion,
        steps: [{ name: "Run rad commands", status: "in_progress" }]
      });

      try {
        expect(await pending).toMatchObject({ reason: "cancelled" });
        expect(state).toEqual(stateBefore);
        expect(resources).toEqual(resourcesBefore);
        expect(f.logs).toEqual(logsBefore);
        expect(progress).not.toHaveBeenCalled();
        expect(settle).not.toHaveBeenCalled();
        expect(settleResources).not.toHaveBeenCalled();
      } finally {
        scope?.stop();
      }
    }
  );

  it("retains elapsed run/progress work and retry credits when promoting to terminal evidence", async () => {
    let time = 0;
    const scope = createWorkflowObservationScope(
      () => {
        throw new Error("Reader supplied by monitor port");
      },
      {
        monotonic: () => time,
        wall: () => 1700000000000 + time,
        jitter: () => 0,
        sleep: async (milliseconds) => {
          time += milliseconds;
        }
      }
    );
    const resources: CanvasGraphResource[] = [
      { name: "api", deployStatus: "pending" }
    ];
    const f = request({
      entry: { state: {}, observation: scope },
      resources,
      isCurrent: () => true
    });
    const detail: DeployRunDetail = {
      status: "completed",
      conclusion: "failure",
      steps: [{ name: "Run rad commands", status: "in_progress" }],
      jobs: [{ name: "deploy" }]
    };
    let runGets = 0;
    let artifactGets = 0;
    const response = (status: number) => ({
      ok: status === 200,
      metadata: {
        source: "gh-api-include" as const,
        status,
        classification: "other" as const,
        receivedAtEpochMilliseconds: 1700000000000 + time,
        retryAfter: { state: "absent" as const },
        rateLimitReset: { state: "absent" as const },
        serverDate: { state: "absent" as const },
        rateLimitRemaining: null
      }
    });
    await createDeployMonitorService(
      dependencies({
        getRunDetail: async (_repo, _run, observation) => {
          if (!observation) throw new Error("Missing production observation");
          observation.onDecision?.({ state: "ready" });
          observation.onDecision?.({
            state: "exhausted",
            reason: "ineligible"
          });
          observation.onDecision?.({
            state: "deferred",
            reason: "missing-deadline"
          });
          observation.onDecision?.({
            state: "deferred",
            reason: "missing-deadline"
          });
          expect(observation.context.deadline).toBe(
            WORKFLOW_READ_LIMITS.observationMs
          );
          await observation.context.read("run", 15000, async () =>
            response(++runGets === 3 ? 200 : 503)
          );
          time += 12500;
          return detail;
        },
        createStatusReader: async () => ({
          ...reader(),
          progress: async (context) => {
            expect(context?.deadline).toBe(WORKFLOW_READ_LIMITS.monitorMs);
            expect(context?.remaining()).toBe(561000);
            time += 500000;
            return null;
          }
        }),
        now: () => 1700000000000 + time,
        outcome: {
          settle: async (call) => {
            const { observation } = call;
            expect(call.status).toBe(detail.status);
            expect(call.steps).toBe(detail.steps);
            expect(call.jobs).toBe(detail.jobs);
            expect(call.isCurrent).toBe(f.request.isCurrent);
            if (!observation) throw new Error("Terminal observation was lost");
            expect(observation.context.deadline).toBe(2855000);
            expect(observation.context.remaining()).toBe(2341000);
            const result = await observation.context.read(
              "artifacts",
              observation.context.deadline,
              async () => (++artifactGets, response(503))
            );
            expect(result.decision).toEqual({
              state: "exhausted",
              reason: "attempts"
            });
          }
        }
      })
    ).run(f.request);
    expect(runGets).toBe(3);
    expect(artifactGets).toBe(1);
    expect(time).toBe(514000);
    expect(f.logs.filter((line) => line.includes("Workflow evidence"))).toEqual(
      ["    Workflow evidence deferred: missing-deadline."]
    );
    scope.stop();
  });

  it("stops the five-second polling wait without remotely cancelling a workflow", async () => {
    vi.useFakeTimers();
    const scope = createWorkflowObservationScope(() => {
      throw new Error("No artifact read");
    });
    const find = vi.fn(async () => null);
    const f = request({
      entry: { state: {}, observation: scope },
      resources: [{ name: "api" }]
    });
    const pending = createDeployMonitorService(
      dependencies({ findWorkflowRun: find })
    )
      .run(f.request)
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(find).toHaveBeenCalledTimes(1);
    scope.stop();
    expect(await pending).toMatchObject({ reason: "cancelled" });
    expect(vi.getTimerCount()).toBe(0);
    expect(f.request.entry.state.deployStatus).toBeUndefined();
  });

  it("does not finish observation ownership early while dispatch is still pending", async () => {
    const scope = createWorkflowObservationScope(() => {
      throw new Error("No artifact read");
    });
    let dispatch: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      dispatch = resolve;
    });
    const find = vi.fn(async () => 42);
    const f = request({
      entry: { state: {}, observation: scope },
      resources: [{ name: "api" }]
    });
    let settled = false;
    const pending = createDeployMonitorService(
      dependencies({
        dispatch: {
          prepareAndDispatch: async () => {
            await started;
            return {
              dispatched: true,
              workflowFile: "run.yml",
              dispatchedAt: 1,
              baselineRunId: null,
              environment: "dev"
            };
          }
        },
        findWorkflowRun: find
      })
    )
      .run(f.request)
      .catch((error: unknown) => {
        settled = true;
        return error;
      });
    scope.stop();
    await Promise.resolve();
    expect(settled).toBe(false);
    if (!dispatch) throw new Error("Dispatch was not initialized");
    dispatch();
    expect(await pending).toMatchObject({ reason: "cancelled" });
    expect(find).not.toHaveBeenCalled();
  });
});

describe("workflow evidence uncertainty", () => {
  it.each([null, undefined, "", "   "])(
    "keeps completed+%j unconfirmed for the existing bound",
    async (conclusion) => {
      const { request: input, state } = request({
        resources: [{ name: "db", deployStatus: "pending" }]
      });
      let reads = 0;
      let sleeps = 0;
      await createDeployMonitorService(
        dependencies({
          getRunDetail: async () => {
            reads++;
            return { status: "completed", conclusion, steps: [] };
          },
          sleep: async () => {
            sleeps++;
          },
          settleDeployStatuses
        })
      ).run(input);
      expect(reads).toBe(WATCH_READS);
      expect(sleeps).toBe(WATCH_SLEEPS);
      expect(state.deployStatus).toBe("failed");
      expect(state.deployErrorKind).toBe("run-unconfirmed");
      expect(state.deployError).toBe(
        explanation +
          " View the full run: https://github.com/acme/widgets/actions/runs/77"
      );
      expect(input.resources[0].deployMessage).toBe(explanation);
    }
  );

  it.each(["future_conclusion", "Success", " success "])(
    "stops completed+%j before progress, heartbeat or further reads",
    async (conclusion) => {
      const resources: CanvasGraphResource[] = [
        {
          name: "running",
          deployStatus: "in_progress",
          deployMessage: "creating"
        },
        {
          name: "pending",
          deployStatus: "pending",
          outputResources: [{ name: "pending-output", deployStatus: "pending" }]
        },
        { name: "failed", deployStatus: "failed", deployMessage: "quota" },
        { name: "failed-without-detail", deployStatus: "failed" },
        {
          name: "ready",
          deployStatus: "success",
          deployMessage: "ready",
          outputResources: [{ name: "ready-output", type: "container" }]
        }
      ];
      const { request: input, state, logs } = request({ resources });
      const published: unknown[] = [];
      Object.defineProperty(state, "deployStatus", {
        get: () => (published.length ? "failed" : "in_progress"),
        set: (status: string) => {
          published.push({
            status,
            error: state.deployError,
            kind: state.deployErrorKind,
            resources: structuredClone(resources)
          });
        }
      });
      const getRunDetail = vi.fn(async () => ({
        status: "completed",
        conclusion,
        steps: [{ name: "Run rad commands", status: "in_progress" }]
      }));
      const sleep = vi.fn(async () => {});
      const progress = vi.fn(async () => null);
      const graph = vi.fn(async () => ({
        graph: null,
        status: "missing" as const
      }));
      const controlPlaneLog = vi.fn(async () => null);
      const outcome = settleRecorder();
      await createDeployMonitorService(
        dependencies({
          getRunDetail,
          sleep,
          outcome: outcome.outcome,
          createStatusReader: async () => ({
            progress,
            graph,
            controlPlaneLog
          }),
          settleDeployStatuses
        })
      ).run(input);
      expect(getRunDetail).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      expect(progress).not.toHaveBeenCalled();
      expect(graph).not.toHaveBeenCalled();
      expect(controlPlaneLog).not.toHaveBeenCalled();
      expect(outcome.calls).toEqual([]);
      expect(state.deployStartedAt).toBeUndefined();
      expect(state.deployFinishedAt).toBeUndefined();
      expect(logs).toEqual([
        "Waiting for the deploy workflow to start...",
        "Tracking deploy run: https://github.com/acme/widgets/actions/runs/77",
        "⚠ " + explanation
      ]);
      expect(
        resources.map(({ deployStatus, deployMessage }) => [
          deployStatus,
          deployMessage
        ])
      ).toEqual([
        ["failed", explanation],
        ["failed", explanation],
        ["failed", "quota"],
        ["failed", explanation],
        ["success", "ready"]
      ]);
      expect(resources[1].outputResources?.[0].deployStatus).toBe("failed");
      expect(resources[4].outputResources?.[0]).toMatchObject({
        deployStatus: "success",
        portalUrl: "https://portal.test/azure/container"
      });
      expect(published).toEqual([
        {
          status: "failed",
          error:
            explanation +
            " View the full run: https://github.com/acme/widgets/actions/runs/77",
          kind: "run-unconfirmed",
          resources
        }
      ]);
    }
  );

  it("stops after mixed unavailable and running observations without another sleep", async () => {
    const { request: input } = request({ resources: [{ name: "db" }] });
    const observations: Array<DeployRunDetail | null> = [
      null,
      { status: "in_progress", conclusion: "future_conclusion", steps: [] },
      { status: "completed", conclusion: "future_conclusion", steps: [] }
    ];
    const getRunDetail = vi.fn(async () => {
      const value = observations.shift();
      if (value === undefined) throw new Error("unexpected observation");
      return value;
    });
    const sleep = vi.fn(async () => {});
    await createDeployMonitorService(
      dependencies({ getRunDetail, sleep, settleDeployStatuses })
    ).run(input);
    expect(getRunDetail).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(observations).toEqual([]);
  });

  it.each([
    "Completed",
    "in_progress",
    "waiting",
    "queued",
    "future_status",
    undefined
  ])(
    "does not stop or infer completion from status %j and an unsupported conclusion",
    async (status) => {
      const { request: input, state } = request({
        resources: [{ name: "db" }]
      });
      const getRunDetail = vi.fn(async () => ({
        status,
        conclusion: "future_conclusion",
        steps: []
      }));
      const sleep = vi.fn(async () => {});
      await createDeployMonitorService(
        dependencies({ getRunDetail, sleep, settleDeployStatuses })
      ).run(input);
      expect(getRunDetail).toHaveBeenCalledTimes(WATCH_READS);
      expect(sleep).toHaveBeenCalledTimes(WATCH_SLEEPS);
      expect(state.deployError).toBe(
        "Timed out waiting for the deploy workflow to complete. It may still be running — view it at https://github.com/acme/widgets/actions/runs/77"
      );
      expect(input.resources[0].deployMessage).toBe(
        DEPLOY_MONITOR_TIMED_OUT_MESSAGE
      );
    }
  );

  it.each([null, { status: "in_progress", conclusion: "failure", steps: [] }])(
    "retains reported completion through later %j but not across monitor invocations",
    async (later) => {
      let reads = 0;
      const service = createDeployMonitorService(
        dependencies({
          getRunDetail: async () =>
            ++reads === 1 ?
              { status: "completed", conclusion: null, steps: [] }
            : later,
          settleDeployStatuses
        })
      );
      const first = request({ resources: [{ name: "db" }] });
      await service.run(first.request);
      expect(reads).toBe(WATCH_READS);
      expect(first.state.deployError).toContain(explanation);
      const second = request({ resources: [{ name: "db" }] });
      await service.run(second.request);
      expect(reads).toBe(2 * WATCH_READS);
      expect(second.state.deployError).toContain("It may still be running");
    }
  );

  it.each([null, undefined, "", "   "])(
    "recovers from completed+%j through unavailable and conflicting observations",
    async (conclusion) => {
      const { request: input, state } = request({
        resources: [{ name: "db" }]
      });
      const observations: Array<DeployRunDetail | null> = [
        { status: "waiting", conclusion: null, steps: [] },
        null,
        { status: "completed", conclusion, steps: [] },
        { status: "queued", conclusion: "future_conclusion", steps: [] },
        { status: "future_status", conclusion: "success", steps: [] },
        { status: "Completed", conclusion: "success", steps: [] },
        { conclusion: "failure", steps: [] },
        { status: "in_progress", conclusion: "failure", steps: [] },
        completedRun()
      ];
      const recorder = settleRecorder();
      await createDeployMonitorService(
        dependencies({
          getRunDetail: async (repo, runId) => {
            expect([repo, runId]).toEqual(["acme/widgets", 77]);
            const detail = observations.shift();
            if (detail === undefined) throw new Error("unexpected read");
            return detail;
          },
          outcome: recorder.outcome
        })
      ).run(input);
      expect(recorder.calls).toHaveLength(1);
      expect(recorder.calls[0].conclusion).toBe("success");
      expect(state.deployErrorKind).toBeUndefined();
      expect(observations).toEqual([]);
    }
  );
});

describe("deploy monitor construction", () => {
  it.each([
    "findWorkflowRun",
    "getRunDetail",
    "createStatusReader",
    "buildDeployStatusMap",
    "buildDeployMessageMap",
    "applyDeployMessages",
    "applyDeployStatusToResources",
    "settleDeployStatuses",
    "generatePortalUrl",
    "optionalString",
    "errorMessage",
    "sleep",
    "now"
  ] as const)("refuses to construct without %s", (name) => {
    const incomplete = dependencies();
    delete incomplete[name];
    expect(() => createDeployMonitorService(incomplete)).toThrow(
      `createDeployMonitorService is missing required dependencies: ${name}`
    );
  });

  it.each([
    ["dispatch", "dispatch.prepareAndDispatch"],
    ["outcome", "outcome.settle"]
  ] as const)(
    "refuses to construct without the %s service",
    (name, dependencyName) => {
      const incomplete = dependencies();
      delete incomplete[name];
      expect(() => createDeployMonitorService(incomplete)).toThrow(
        `createDeployMonitorService is missing required dependencies: ${dependencyName}`
      );
    }
  );

  it("constructs without optional graph enrichment", () => {
    const input = dependencies();
    delete input.plannedGraph;
    expect(() => createDeployMonitorService(input)).not.toThrow();
  });

  it.each([
    ["plannedGraph", "recover", "plannedGraph.recover"],
    ["dispatch", "prepareAndDispatch", "dispatch.prepareAndDispatch"],
    ["outcome", "settle", "outcome.settle"]
  ] as const)(
    "refuses to construct when %s.%s is missing or not callable",
    (serviceName, methodName, dependencyName) => {
      for (const value of [undefined, "not callable"]) {
        const incomplete = dependencies();
        Object.defineProperty(incomplete[serviceName], methodName, {
          configurable: true,
          value
        });
        expect(() => createDeployMonitorService(incomplete)).toThrow(
          `createDeployMonitorService is missing required dependencies: ${dependencyName}`
        );
      }
    }
  );

  it.each(["deployRadCommandsStep", "unconfirmedRunKind"] as const)(
    "refuses to construct without the %s value seam",
    (name) => {
      const incomplete = dependencies();
      delete incomplete[name];
      expect(() => createDeployMonitorService(incomplete)).toThrow(
        `createDeployMonitorService is missing required dependencies: ${name}`
      );
    }
  );

  it.each(["deployRadCommandsStep", "unconfirmedRunKind"] as const)(
    "refuses to construct when %s is present but empty",
    (name) => {
      const empty = dependencies();
      empty[name] = "" as never;
      expect(() => createDeployMonitorService(empty)).toThrow(
        `createDeployMonitorService is missing required dependencies: ${name}`
      );
    }
  );
});

describe("deploy monitor stage sequencing", () => {
  it("observes an existing correlated execution without dispatching or recovering a frontend graph", async () => {
    const settle = settleRecorder();
    const { request: input, state } = request();
    const findWorkflowRun = vi.fn(async () => 102);
    const service = createDeployMonitorService(
      dependencies({
        plannedGraph: {
          recover: () => {
            throw new Error("Observation must not rebuild a frontend graph");
          }
        },
        dispatch: {
          prepareAndDispatch: () => {
            throw new Error("Observation must not dispatch again");
          }
        },
        findWorkflowRun,
        outcome: settle.outcome
      })
    );
    await service.observe(input, {
      correlationId: "dep-original",
      workflowFile: "run-rad-commands.yml",
      dispatchedAt: 10,
      environment: "production",
      baselineRunId: 101
    });
    expect(findWorkflowRun).toHaveBeenCalledExactlyOnceWith(
      "acme/widgets",
      "run-rad-commands.yml",
      10,
      null,
      101,
      "dep-original"
    );
    expect(state.deployRunId).toBe(102);
    expect(settle.calls[0]).toMatchObject({ runId: 102, resources: [] });
  });

  it("refuses to run without a target repository", async () => {
    const { request: input, state, logs } = request({ repo: "" });
    const service = createDeployMonitorService(
      dependencies({
        dispatch: {
          prepareAndDispatch: () => {
            throw new Error("nothing may be dispatched without a repository");
          }
        }
      })
    );

    await service.run(input);

    expect(state.deployStatus).toBe("failed");
    expect(state.deployError).toBe(
      "No target repository was specified for the deployment."
    );
    expect(logs).toEqual(["❌ No target repository specified."]);
  });

  it("recovers the planned graph only when the deploy started without one", async () => {
    const recovered: CanvasGraphResource[] = [{ id: "r1", name: "db" }];
    const recoveries: unknown[] = [];
    const settle = settleRecorder();
    const { request: input, state } = request({
      appFile: "models/custom.bicep"
    });
    const service = createDeployMonitorService(
      dependencies({
        plannedGraph: {
          recover: (call) => {
            recoveries.push([call.repo, call.appFile]);
            return Promise.resolve(recovered);
          }
        },
        outcome: settle.outcome
      })
    );

    await service.run(input);

    expect(recoveries).toEqual([["acme/widgets", "models/custom.bicep"]]);
    expect(settle.calls[0].resources).toBe(recovered);
    expect(state.deployingResources).toBe(recovered);
  });

  it("discards graph recovery when the invocation stops being current", async () => {
    const graph = createDeferred<CanvasGraphResource[]>();
    let current = true;
    const f = request({ isCurrent: () => current });
    const dispatch = vi.fn(async () => ({ dispatched: false as const }));
    const monitor = createDeployMonitorService(
      dependencies({
        plannedGraph: { recover: () => graph.promise },
        dispatch: { prepareAndDispatch: dispatch }
      })
    );
    const pending = monitor.run(f.request);
    const rejected = expect(pending).rejects.toThrow();
    current = false;
    graph.resolve([{ name: "stale" }]);
    await rejected;
    expect(f.state.deployingResources).toBeUndefined();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps the request's graph when one was already snapshotted", async () => {
    const existing: CanvasGraphResource[] = [
      { id: "r1", deployStatus: "pending" }
    ];
    const settle = settleRecorder();
    const { request: input } = request({ resources: existing });
    const service = createDeployMonitorService(
      dependencies({
        plannedGraph: {
          recover: () => {
            throw new Error("an existing graph must not be rebuilt");
          }
        },
        outcome: settle.outcome
      })
    );

    await service.run(input);

    expect(settle.calls[0].resources).toBe(existing);
  });

  it("continues with an empty graph when recovery finds nothing", async () => {
    const settle = settleRecorder();
    const { request: input } = request();
    const service = createDeployMonitorService(
      dependencies({
        plannedGraph: { recover: () => Promise.resolve(null) },
        outcome: settle.outcome
      })
    );

    await service.run(input);

    expect(settle.calls[0].resources).toEqual([]);
  });

  it("stops when the dispatch stage refuses to start a run", async () => {
    const { request: input } = request({ resources: [] });
    const service = createDeployMonitorService(
      dependencies({
        plannedGraph: { recover: () => Promise.resolve(null) },
        dispatch: {
          prepareAndDispatch: () => Promise.resolve({ dispatched: false })
        },
        findWorkflowRun: () => {
          throw new Error("a refused dispatch must not be followed");
        }
      })
    );

    await expect(service.run(input)).resolves.toBeUndefined();
  });

  it("hands the dispatch stage the request's environment and branch", async () => {
    const calls: unknown[] = [];
    const settle = settleRecorder();
    const { request: input } = request({ resources: [] });
    const service = createDeployMonitorService(
      dependencies({
        plannedGraph: { recover: () => Promise.resolve(null) },
        dispatch: {
          prepareAndDispatch: (call) => {
            calls.push({
              repo: call.repo,
              branch: call.branch,
              provider: call.provider,
              requestedEnvironment: call.requestedEnvironment
            });
            return Promise.resolve({
              dispatched: true,
              workflowFile: "run-rad-commands.yml",
              dispatchedAt: 10,
              environment: "production",
              baselineRunId: null
            });
          }
        },
        outcome: settle.outcome
      })
    );

    await service.run(input);

    expect(calls).toEqual([
      {
        repo: "acme/widgets",
        branch: "feat",
        provider: "azure",
        requestedEnvironment: "production"
      }
    ]);
  });
});

describe("deploy monitor run discovery", () => {
  it("polls until the run appears and records its url", async () => {
    const sleeps: number[] = [];
    const lookups: [string, string, number][] = [];
    const settle = settleRecorder();
    const { request: input, state, logs } = request({ resources: [] });
    let attempts = 0;
    const service = createDeployMonitorService(
      dependencies({
        plannedGraph: { recover: () => Promise.resolve(null) },
        findWorkflowRun: (repo, workflowFile, sinceMs) => {
          lookups.push([repo, workflowFile, sinceMs]);
          attempts += 1;
          return Promise.resolve(attempts < 3 ? null : 77);
        },
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
        outcome: settle.outcome
      })
    );

    await service.run(input);

    expect(lookups).toHaveLength(3);
    expect(lookups[0]).toEqual(["acme/widgets", "run-rad-commands.yml", 10]);
    expect(sleeps.slice(0, 2)).toEqual([5000, 5000]);
    expect(state.deployRunId).toBe(77);
    expect(state.deployRunUrl).toBe(
      "https://github.com/acme/widgets/actions/runs/77"
    );
    expect(logs).toContain(
      "Tracking deploy run: https://github.com/acme/widgets/actions/runs/77"
    );
  });

  it("passes the dispatch baseline and correlation to run discovery", async () => {
    const afterRunIds: (number | string | null | undefined)[] = [];
    const correlations: (string | undefined)[] = [];
    const settle = settleRecorder();
    const { request: input } = request({ resources: [] });
    const service = createDeployMonitorService(
      dependencies({
        plannedGraph: { recover: () => Promise.resolve(null) },
        dispatch: {
          prepareAndDispatch: () =>
            Promise.resolve({
              dispatched: true,
              workflowFile: "run-rad-commands.yml",
              dispatchedAt: 10,
              environment: "production",
              baselineRunId: 101,
              correlationId: "dep-this-execution"
            })
        },
        findWorkflowRun: (
          _repo,
          _workflowFile,
          _sinceMs,
          _knownId,
          afterRunId,
          correlationId
        ) => {
          afterRunIds.push(afterRunId);
          correlations.push(correlationId);
          return Promise.resolve(102);
        },
        outcome: settle.outcome
      })
    );

    await service.run(input);

    expect(afterRunIds).toEqual([101]);
    expect(correlations).toEqual(["dep-this-execution"]);
  });

  it("marks a run it never found as unconfirmed rather than failed", async () => {
    let lookups = 0;
    const { request: input, state, logs } = request({ resources: [] });
    const service = createDeployMonitorService(
      dependencies({
        plannedGraph: { recover: () => Promise.resolve(null) },
        findWorkflowRun: () => {
          lookups += 1;
          return Promise.resolve(null);
        },
        getRunDetail: () => {
          throw new Error("no run means nothing to follow");
        }
      })
    );

    await service.run(input);

    expect(lookups).toBe(24);
    expect(state.deployStatus).toBe("failed");
    expect(state.deployErrorKind).toBe("run-unconfirmed");
    expect(state.deployError).toContain("did not start");
    expect(logs).toContain("⚠ No deploy run found for run-rad-commands.yml.");
  });

  it("lights up the first pending node once the run is being tracked", async () => {
    const first: CanvasGraphResource = {
      id: "r1",
      deployStatus: "pending",
      outputResources: [{ id: "o1" }]
    };
    const settle = settleRecorder();
    const { request: input } = request({ resources: [first] });
    const service = createDeployMonitorService(
      dependencies({ outcome: settle.outcome })
    );

    await service.run(input);

    expect(first.deployStatus).toBe("in_progress");
    expect(first.outputResources?.[0].deployStatus).toBe("in_progress");
  });

  it("leaves a graph whose first node already advanced", async () => {
    const first: CanvasGraphResource = { id: "r1", deployStatus: "success" };
    const settle = settleRecorder();
    const { request: input } = request({ resources: [first] });
    const service = createDeployMonitorService(
      dependencies({ outcome: settle.outcome })
    );

    await service.run(input);

    expect(first.deployStatus).toBe("success");
  });
});

describe("deploy monitor progress streaming", () => {
  it("announces each step's start and completion exactly once", async () => {
    const details: DeployRunDetail[] = [
      {
        status: "in_progress",
        conclusion: null,
        steps: [{ name: "Checkout", status: "in_progress" }]
      },
      {
        status: "in_progress",
        conclusion: null,
        steps: [
          { name: "Checkout", status: "completed", conclusion: "success" },
          { name: "Deploy", status: "completed", conclusion: "failure" },
          { name: "Cleanup", status: "completed", conclusion: null }
        ]
      },
      completedRun()
    ];
    let index = 0;
    const settle = settleRecorder();
    const { request: input, logs } = request({ resources: [] });
    const service = createDeployMonitorService(
      dependencies({
        plannedGraph: { recover: () => Promise.resolve(null) },
        getRunDetail: () => Promise.resolve(details[index++]),
        outcome: settle.outcome
      })
    );

    await service.run(input);

    expect(logs).toContain("  ▶ Checkout…");
    expect(logs.filter((line) => line === "  ▶ Checkout…")).toHaveLength(1);
    expect(logs).toContain("  ✓ Checkout");
    expect(logs).toContain("  ✗ Deploy");
    expect(logs).toContain("  • Cleanup");
  });

  it("keeps polling while the run detail is unavailable", async () => {
    const details: (DeployRunDetail | null)[] = [null, null, completedRun()];
    let index = 0;
    const sleeps: number[] = [];
    const settle = settleRecorder();
    const { request: input } = request({ resources: [] });
    const service = createDeployMonitorService(
      dependencies({
        plannedGraph: { recover: () => Promise.resolve(null) },
        getRunDetail: () => Promise.resolve(details[index++]),
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
        outcome: settle.outcome
      })
    );

    await service.run(input);

    expect(sleeps).toEqual([5000, 5000]);
    expect(settle.calls).toHaveLength(1);
  });

  it("beats once per running step and again after the heartbeat interval", async () => {
    const running = (name: string): DeployRunDetail => ({
      status: "in_progress",
      conclusion: null,
      steps: [{ name, status: "in_progress" }]
    });
    const details = [
      running("Checkout"),
      running("Checkout"),
      running("Deploy"),
      completedRun()
    ];
    let index = 0;
    const time = clock(40_000);
    const settle = settleRecorder();
    const { request: input, logs } = request({ resources: [] });
    const service = createDeployMonitorService(
      dependencies({
        plannedGraph: { recover: () => Promise.resolve(null) },
        getRunDetail: () => Promise.resolve(details[index++]),
        now: time.now,
        outcome: settle.outcome
      })
    );

    await service.run(input);

    expect(logs.filter((line) => line.includes("still running"))).toHaveLength(
      1
    );
    expect(logs.some((line) => line.includes("Checkout still running"))).toBe(
      true
    );
  });

  it("records the rad step's start time once and folds in published status", async () => {
    const resource: CanvasGraphResource = { id: "r1", deployStatus: "pending" };
    const details = [
      {
        status: "in_progress",
        conclusion: null,
        steps: [{ name: "Run rad commands", status: "in_progress" }]
      },
      {
        status: "in_progress",
        conclusion: null,
        steps: [{ name: "Run rad commands", status: "in_progress" }]
      },
      completedRun()
    ];
    let index = 0;
    const settle = settleRecorder();
    const { request: input, state, logs } = request({ resources: [resource] });
    const service = createDeployMonitorService(
      dependencies({
        getRunDetail: () => Promise.resolve(details[index++]),
        applyDeployStatusToResources: (resources) => {
          resources.forEach((r) => {
            r.deployStatus = "success";
          });
          return [{ name: "db", from: "pending", to: "success" }];
        },
        outcome: settle.outcome
      })
    );

    await service.run(input);

    expect(state.deployStartedAt).toBe(1_700_000_000_000);
    expect(
      logs.filter((line) => line.includes("rad deploy running"))
    ).toHaveLength(1);
    expect(logs).toContain("  ✓ db — success");
    // The announcement is deduplicated across polls.
    expect(logs.filter((line) => line === "  ✓ db — success")).toHaveLength(1);
    expect(settle.calls[0].deployStepStartedAt).toBe(1_700_000_000_000);
  });

  it("announces a failed and an unfinished resource transition distinctly", async () => {
    const resource: CanvasGraphResource = { id: "r1", deployStatus: "pending" };
    const details = [
      {
        status: "in_progress",
        conclusion: null,
        steps: [{ name: "Run rad commands", status: "in_progress" }]
      },
      completedRun()
    ];
    let index = 0;
    const settle = settleRecorder();
    const { request: input, logs } = request({ resources: [resource] });
    const service = createDeployMonitorService(
      dependencies({
        getRunDetail: () => Promise.resolve(details[index++]),
        applyDeployStatusToResources: () => [
          { name: "db", from: "pending", to: "failed" },
          { name: undefined, from: "pending", to: "in_progress" }
        ],
        outcome: settle.outcome
      })
    );

    await service.run(input);

    expect(logs).toContain("  ✗ db — failed");
    expect(logs).toContain("  ◐ resource — in_progress");
  });

  it("surfaces a status read failure without stopping the deploy", async () => {
    const resource: CanvasGraphResource = { id: "r1", deployStatus: "pending" };
    const details = [
      {
        status: "in_progress",
        conclusion: null,
        steps: [{ name: "Run rad commands", status: "in_progress" }]
      },
      completedRun()
    ];
    let index = 0;
    const settle = settleRecorder();
    const { request: input, logs } = request({ resources: [resource] });
    const service = createDeployMonitorService(
      dependencies({
        getRunDetail: () => Promise.resolve(details[index++]),
        createStatusReader: () =>
          Promise.resolve({
            progress: () => Promise.reject(new Error("artifact expired")),
            graph: () => Promise.resolve({ graph: null, status: "missing" }),
            controlPlaneLog: () => Promise.resolve(null)
          }),
        applyDeployStatusToResources: () => {
          throw new Error("a failed read must not reach the merge");
        },
        outcome: settle.outcome
      })
    );

    await service.run(input);

    expect(logs).toContain(
      "    ⚠ Could not read deploy status: artifact expired"
    );
    expect(settle.calls).toHaveLength(1);
  });

  it("announces an unchanged transition only once across polls", async () => {
    const named: CanvasGraphResource = { id: "r1", deployStatus: "pending" };
    const untracked: CanvasGraphResource = { id: "r2" };
    const inFlight: DeployRunDetail = {
      status: "in_progress",
      conclusion: null,
      steps: [{ name: "Run rad commands", status: "in_progress" }]
    };
    const details = [inFlight, inFlight, completedRun()];
    let index = 0;
    let merges = 0;
    // 20s per read, so the 15s publication throttle lets both polls read.
    const time = clock(20_000);
    const settle = settleRecorder();
    const { request: input, logs } = request({
      resources: [named, untracked]
    });
    const service = createDeployMonitorService(
      dependencies({
        getRunDetail: () => Promise.resolve(details[index++]),
        now: time.now,
        buildDeployStatusMap: () => new Map([["r1", "success"]]),
        applyDeployStatusToResources: () => {
          merges += 1;
          return [{ name: "db", from: "pending", to: "success" }];
        },
        outcome: settle.outcome
      })
    );

    await service.run(input);

    expect(merges).toBeGreaterThan(1);
    expect(logs.filter((line) => line === "  ✓ db — success")).toHaveLength(1);
    // A resource the merge left without a status is not pushed onto outputs.
    expect(untracked.deployStatus).toBeUndefined();
  });

  it("streams a step the runner reported without a name", async () => {
    const details: DeployRunDetail[] = [
      {
        status: "in_progress",
        conclusion: null,
        steps: [{ status: "in_progress" }]
      },
      {
        status: "in_progress",
        conclusion: null,
        steps: [{ status: "completed", conclusion: "success" }]
      },
      completedRun()
    ];
    let index = 0;
    const settle = settleRecorder();
    const { request: input, logs } = request({ resources: [] });
    const service = createDeployMonitorService(
      dependencies({
        plannedGraph: { recover: () => Promise.resolve(null) },
        getRunDetail: () => Promise.resolve(details[index++]),
        outcome: settle.outcome
      })
    );

    await service.run(input);

    expect(logs).toContain("  ▶ …");
    expect(logs).toContain("  ✓ ");
  });

  it("beats for a running step the runner reported without a name", async () => {
    const unnamed: DeployRunDetail = {
      status: "in_progress",
      conclusion: null,
      steps: [{ status: "in_progress" }]
    };
    const details = [unnamed, unnamed, completedRun()];
    let index = 0;
    const time = clock(40_000);
    const settle = settleRecorder();
    const { request: input, logs } = request({ resources: [] });
    const service = createDeployMonitorService(
      dependencies({
        plannedGraph: { recover: () => Promise.resolve(null) },
        getRunDetail: () => Promise.resolve(details[index++]),
        now: time.now,
        outcome: settle.outcome
      })
    );

    await service.run(input);

    expect(logs.some((line) => line.startsWith("    …  still running ("))).toBe(
      true
    );
  });

  it("skips the status poll while nothing has been planned", async () => {
    const details = [
      {
        status: "in_progress",
        conclusion: null,
        steps: [{ name: "Run rad commands", status: "in_progress" }]
      },
      completedRun()
    ];
    let index = 0;
    const settle = settleRecorder();
    const { request: input, state } = request({ resources: [] });
    const service = createDeployMonitorService(
      dependencies({
        plannedGraph: { recover: () => Promise.resolve(null) },
        getRunDetail: () => Promise.resolve(details[index++]),
        createStatusReader: () =>
          Promise.resolve({
            progress: () => {
              throw new Error("an empty graph must not be polled");
            },
            graph: () => Promise.resolve({ graph: null, status: "missing" }),
            controlPlaneLog: () => Promise.resolve(null)
          }),
        outcome: settle.outcome
      })
    );

    await service.run(input);

    // With no resources the rad-step handling is skipped entirely, so the
    // start time is never recorded either.
    expect(state.deployStartedAt).toBeUndefined();
  });

  it("throttles the status poll to the publication interval", async () => {
    const resource: CanvasGraphResource = { id: "r1", deployStatus: "pending" };
    const inFlight: DeployRunDetail = {
      status: "in_progress",
      conclusion: null,
      steps: [{ name: "Run rad commands", status: "in_progress" }]
    };
    const details = [inFlight, inFlight, completedRun()];
    let index = 0;
    let progressReads = 0;
    const time = clock(1000);
    const settle = settleRecorder();
    const { request: input } = request({ resources: [resource] });
    const service = createDeployMonitorService(
      dependencies({
        getRunDetail: () => Promise.resolve(details[index++]),
        now: time.now,
        createStatusReader: () =>
          Promise.resolve({
            progress: () => {
              progressReads += 1;
              return Promise.resolve(null);
            },
            graph: () => Promise.resolve({ graph: null, status: "missing" }),
            controlPlaneLog: () => Promise.resolve(null)
          }),
        outcome: settle.outcome
      })
    );

    await service.run(input);

    // Two in-flight polls one second apart: only the first reads the artifact.
    expect(progressReads).toBe(1);
  });

  it("advances pending and unset nodes without overwriting advanced output nodes", async () => {
    const advanced: CanvasGraphResource = {
      id: "r1",
      deployStatus: "success"
    };
    const waiting: CanvasGraphResource = {
      id: "r2",
      outputResources: [
        { id: "o1" },
        { id: "o2", deployStatus: "pending" },
        { id: "o3", deployStatus: "success" }
      ]
    };
    const inFlight: DeployRunDetail = {
      status: "in_progress",
      conclusion: null,
      steps: [{ name: "Run rad commands", status: "in_progress" }]
    };
    const details = [inFlight, completedRun()];
    let index = 0;
    const time = clock(30_000);
    const settle = settleRecorder();
    const { request: input } = request({ resources: [advanced, waiting] });
    const service = createDeployMonitorService(
      dependencies({
        getRunDetail: () => Promise.resolve(details[index++]),
        now: time.now,
        outcome: settle.outcome
      })
    );

    await service.run(input);

    expect(advanced.deployStatus).toBe("success");
    expect(waiting.deployStatus).toBe("in_progress");
    expect(
      waiting.outputResources?.map((output) => output.deployStatus)
    ).toEqual(["in_progress", "in_progress", "success"]);
  });

  it.each([
    ["status", new Map([["resource", "pending" as const]]), new Map()],
    ["message", new Map(), new Map([["resource", "Provisioning"]])]
  ])(
    "does not apply the fallback after artifact %s progress arrives",
    async (_kind, statusMap, messageMap) => {
      const advanced: CanvasGraphResource = {
        id: "r1",
        deployStatus: "success"
      };
      const pending: CanvasGraphResource = {
        id: "r2",
        deployStatus: "pending"
      };
      const inFlight: DeployRunDetail = {
        status: "in_progress",
        conclusion: null,
        steps: [{ name: "Run rad commands", status: "in_progress" }]
      };
      const details = [inFlight, completedRun()];
      let index = 0;
      const time = clock(30_000);
      const settle = settleRecorder();
      const { request: input } = request({ resources: [advanced, pending] });
      const service = createDeployMonitorService(
        dependencies({
          getRunDetail: () => Promise.resolve(details[index++]),
          buildDeployStatusMap: () => statusMap,
          buildDeployMessageMap: () => messageMap,
          now: time.now,
          outcome: settle.outcome
        })
      );

      await service.run(input);

      expect(advanced.deployStatus).toBe("success");
      expect(pending.deployStatus).toBe("pending");
    }
  );

  it("applies the no-artifact fallback only once", async () => {
    const advanced: CanvasGraphResource = { id: "r1", deployStatus: "success" };
    const pending: CanvasGraphResource = { id: "r2", deployStatus: "pending" };
    const inFlight: DeployRunDetail = {
      status: "in_progress",
      conclusion: null,
      steps: [{ name: "Run rad commands", status: "in_progress" }]
    };
    const details = [inFlight, inFlight, completedRun()];
    let index = 0;
    const time = clock(30_000);
    const settle = settleRecorder();
    const { request: input } = request({ resources: [advanced, pending] });
    const service = createDeployMonitorService(
      dependencies({
        getRunDetail: () => {
          // Push the node back to pending between the two in-flight polls: a
          // fallback that re-armed would advance it a second time.
          if (index === 1) pending.deployStatus = "pending";
          return Promise.resolve(details[index++]);
        },
        now: time.now,
        outcome: settle.outcome
      })
    );

    await service.run(input);

    expect(advanced.deployStatus).toBe("success");
    expect(pending.deployStatus).toBe("pending");
  });
});

describe("deploy monitor settlement", () => {
  it("hands the terminal run to the outcome stage with its own collaborators", async () => {
    const resource: CanvasGraphResource = { id: "r1", deployStatus: "pending" };
    const settle = settleRecorder();
    const statusReader = reader();
    const { request: input, state } = request({ resources: [resource] });
    const service = createDeployMonitorService(
      dependencies({
        getRunDetail: () =>
          Promise.resolve({
            status: "completed",
            conclusion: "failure",
            steps: [{ name: "Run rad commands", conclusion: "failure" }]
          }),
        createStatusReader: (_state, repo, branch, runId) => {
          expect([repo, branch, runId]).toEqual(["acme/widgets", "feat", 77]);
          return Promise.resolve(statusReader);
        },
        outcome: settle.outcome
      })
    );

    await service.run(input);

    expect(settle.calls).toHaveLength(1);
    expect(settle.calls[0]).toMatchObject({
      repo: "acme/widgets",
      runId: 77,
      provider: "azure",
      status: "completed",
      conclusion: "failure",
      statusReader
    });
    expect(settle.calls[0].entry.state).toBe(state);
  });

  it("generates portal links from the provider's own identifier order", async () => {
    const azure: CanvasGraphResource = {
      id: "r1",
      deployStatus: "pending",
      outputResources: [
        { id: "azure-id", type: "azure-type" },
        { type: "only-type" },
        { displayType: "only-display" },
        {}
      ]
    };
    const settle = settleRecorder();
    const { request: input } = request({ resources: [azure] });
    const service = createDeployMonitorService(
      dependencies({ outcome: settle.outcome })
    );

    await service.run(input);
    // The first node was lit up as in_progress, which does not generate links;
    // drive a success through the outcome stage's setStatus instead.
    settle.calls[0].setStatus(azure, "success");

    expect(azure.outputResources?.map((o) => o.portalUrl)).toEqual([
      "https://portal.test/azure/azure-id",
      "https://portal.test/azure/only-type",
      "https://portal.test/azure/only-display",
      "https://portal.test/azure/"
    ]);
  });

  it("prefers the id for an AWS provider too", async () => {
    const aws: CanvasGraphResource = {
      id: "r1",
      deployStatus: "pending",
      outputResources: [
        { id: "aws-id", type: "aws-type" },
        { id: "aws-id-2", displayType: "aws-display" },
        { id: "id-only" },
        {}
      ]
    };
    const settle = settleRecorder();
    const { request: input } = request({ resources: [aws], provider: "aws" });
    const service = createDeployMonitorService(
      dependencies({ outcome: settle.outcome })
    );

    await service.run(input);
    settle.calls[0].setStatus(aws, "success");

    expect(aws.outputResources?.map((o) => o.portalUrl)).toEqual([
      "https://portal.test/aws/aws-id",
      "https://portal.test/aws/aws-id-2",
      "https://portal.test/aws/id-only",
      "https://portal.test/aws/"
    ]);
  });

  it("leaves a node with no outputs alone", async () => {
    const bare: CanvasGraphResource = { id: "r1", deployStatus: "pending" };
    const settle = settleRecorder();
    const { request: input } = request({ resources: [bare] });
    const service = createDeployMonitorService(
      dependencies({ outcome: settle.outcome })
    );

    await service.run(input);
    settle.calls[0].setStatus(bare, "success");

    expect(bare).toEqual({ id: "r1", deployStatus: "success" });
  });

  it("forces the outcome stage's final status sweep through the same poll", async () => {
    let progressReads = 0;
    const resource: CanvasGraphResource = { id: "r1", deployStatus: "success" };
    const settle = settleRecorder();
    const { request: input } = request({ resources: [resource] });
    const service = createDeployMonitorService(
      dependencies({
        createStatusReader: () =>
          Promise.resolve({
            progress: () => {
              progressReads += 1;
              return Promise.resolve(null);
            },
            graph: () => Promise.resolve({ graph: null, status: "missing" }),
            controlPlaneLog: () => Promise.resolve(null)
          }),
        outcome: settle.outcome
      })
    );

    await service.run(input);
    await settle.calls[0].pollDeployStatus(true);

    expect(progressReads).toBe(1);
  });

  it("answers the forced sweep without reading anything when the graph is empty", async () => {
    let progressReads = 0;
    const settle = settleRecorder();
    const { request: input } = request({ resources: [] });
    const service = createDeployMonitorService(
      dependencies({
        plannedGraph: { recover: () => Promise.resolve(null) },
        createStatusReader: () =>
          Promise.resolve({
            progress: () => {
              progressReads += 1;
              return Promise.resolve(null);
            },
            graph: () => Promise.resolve({ graph: null, status: "missing" }),
            controlPlaneLog: () => Promise.resolve(null)
          }),
        outcome: settle.outcome
      })
    );

    await service.run(input);
    await settle.calls[0].pollDeployStatus(true);

    expect(progressReads).toBe(0);
  });

  it("marks a run it followed to the poll cap as unconfirmed", async () => {
    let polls = 0;
    const { request: input, state, logs } = request({ resources: [] });
    const service = createDeployMonitorService(
      dependencies({
        plannedGraph: { recover: () => Promise.resolve(null) },
        getRunDetail: () => {
          polls += 1;
          return Promise.resolve({
            status: "in_progress",
            conclusion: null,
            steps: []
          });
        },
        outcome: {
          settle: () => {
            throw new Error("an unfinished run must not be settled");
          }
        }
      })
    );

    await service.run(input);

    expect(polls).toBe(WATCH_READS);
    expect(state.deployStatus).toBe("failed");
    expect(state.deployErrorKind).toBe("run-unconfirmed");
    expect(state.deployError).toContain(
      "https://github.com/acme/widgets/actions/runs/77"
    );
    expect(logs).toContain(
      "⚠ Timed out waiting for the deploy workflow to complete."
    );
  });

  it("keeps watching a deploy that runs past 20 minutes and settles its real outcome", async () => {
    let waited = 0;
    const settle = settleRecorder();
    const { request: input, state, logs } = request({ resources: [] });
    await createDeployMonitorService(
      dependencies({
        plannedGraph: { recover: () => Promise.resolve(null) },
        getRunDetail: (repo, runId) =>
          trackedRun(repo, runId).then(() =>
            waited < 45 * 60 * 1000 ?
              { status: "in_progress", conclusion: null, steps: [] }
            : completedRun()
          ),
        sleep: async (ms) => {
          waited += ms;
        },
        outcome: settle.outcome
      })
    ).run(input);

    expect(settle.calls).toHaveLength(1);
    expect(settle.calls[0]).toMatchObject({
      status: "completed",
      conclusion: "success"
    });
    expect(state.deployErrorKind).toBeUndefined();
    expect(logs.join("\n")).not.toContain("Timed out");
  });

  it.each([
    ["a running run", { status: "in_progress", conclusion: null, steps: [] }],
    ["unavailable run detail", null]
  ])(
    "watches %s for 60 minutes, every 5 seconds for 5 minutes and every 15 seconds after",
    async (_, detail) => {
      const sleeps: number[] = [];
      let reads = 0;
      const { request: input, state } = request({ resources: [] });
      await createDeployMonitorService(
        dependencies({
          plannedGraph: { recover: () => Promise.resolve(null) },
          getRunDetail: async (repo, runId) => {
            await trackedRun(repo, runId);
            reads++;
            return detail as DeployRunDetail | null;
          },
          // Wall time jumps an hour on every read; the window counts only
          // the waits between polls.
          now: (() => {
            let at = 1_700_000_000_000;
            return () => (at += 60 * 60 * 1000);
          })(),
          sleep: async (ms) => {
            sleeps.push(ms);
          }
        })
      ).run(input);

      expect(sleeps.slice(0, 60)).toEqual(Array(60).fill(5000));
      expect(sleeps.slice(60)).toEqual(Array(220).fill(15000));
      expect(sleeps.reduce((total, ms) => total + ms, 0)).toBe(60 * 60 * 1000);
      expect(reads).toBe(sleeps.length + 1);
      expect(state.deployErrorKind).toBe("run-unconfirmed");
    }
  );

  it("settles the graph when it gives up watching, so no node is left in flight", async () => {
    // Exception 5.1: this path never reaches the outcome service's terminal
    // settle, so the nodes would otherwise stay pending forever.
    const resources: CanvasGraphResource[] = [
      { id: "r1", name: "db", deployStatus: "in_progress" },
      { id: "r2", name: "api", deployStatus: "pending" },
      {
        id: "r3",
        name: "queue",
        deployStatus: "failed",
        deployMessage: "queue provisioning failed"
      },
      {
        id: "r4",
        name: "cache",
        deployStatus: "success",
        deployMessage: "provisioned"
      }
    ];
    const settled: (string | undefined | null)[] = [];
    const { request: input, state } = request({ resources });
    const service = createDeployMonitorService(
      dependencies({
        plannedGraph: { recover: () => Promise.resolve(null) },
        getRunDetail: () =>
          Promise.resolve({
            status: "in_progress",
            conclusion: null,
            steps: []
          }),
        settleDeployStatuses: (list, conclusion) => {
          settled.push(conclusion);
          settleDeployStatuses(list, conclusion);
        },
        outcome: {
          settle: () => {
            throw new Error("an unfinished run must not be settled");
          }
        }
      })
    );

    await service.run(input);

    expect(settled).toEqual(["monitor_timed_out"]);
    expect(resources.map((r) => r.deployStatus)).toEqual([
      "failed",
      "failed",
      "failed",
      "success"
    ]);
    expect(resources.map((r) => r.deployMessage)).toEqual([
      DEPLOY_MONITOR_TIMED_OUT_MESSAGE,
      DEPLOY_MONITOR_TIMED_OUT_MESSAGE,
      "queue provisioning failed",
      "provisioned"
    ]);
    // The run may still be going, so a repair redeploy must stay refused.
    expect(state.deployErrorKind).toBe("run-unconfirmed");
  });
});

// ── Composed-pipeline parity ────────────────────────────────────────────────
// The suites above each exercise one stage against fakes of its neighbours,
// which cannot catch a seam that was wired in the wrong order. This one
// composes the three shared services with an optional graph-enrichment port.
// It records their external effects and terminal writes against the legacy
// transcript. Source-token and graph-preparation internals remain covered by
// the Canvas graph service's own tests rather than becoming shared dependencies.
describe("deploy pipeline parity with the legacy arm transcript", () => {
  function composed(effects: string[], conclusion = "success") {
    const record = (effect: string): void => {
      effects.push(effect);
    };
    const plannedGraph = {
      recover: async ({ log }: { log(message: string): void }) => {
        record("recover-planned-graph");
        log("Resolving planned application graph for acme/widgets...");
        log("Planned 1 resource(s).");
        return [{ id: "r1", name: "db" }];
      }
    };

    const dispatch = createDeployDispatchService({
      id: () => "execution",
      environmentProvider: async () => "azure",
      verifyAppFileInput: async () => ({ parameterSecrets: true }),
      deployWorkflowFile: "run-rad-commands.yml",
      deployWorkflowFiles: [
        "run-rad-commands.yml",
        "run-rad-commands-azure.yml"
      ],
      branchNotPushedKind: "branch-not-pushed",
      oidcSubjectMissingKind: "oidc-subject-missing",
      oidcSubjectCaseMismatchKind: "oidc-subject-case-mismatch",
      getBranchHeadSha: () => {
        record("branch-head-sha");
        return Promise.resolve("sha-1");
      },
      getDefaultBranch: () => {
        throw new Error("a resolvable branch must not fall back");
      },
      runGh: (args) => {
        record(`gh:${args.slice(0, 3).join(" ")}`);
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
      runGhWithStdin: () => {
        throw new Error("no secret params means no secret write");
      },
      runAz: (args) => {
        record(`az:${args.slice(0, 4).join(" ")}`);
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify([
            "repo:acme/widgets:environment:production",
            "repo:acme@101/widgets@202:environment:production"
          ]),
          stderr: ""
        });
      },
      runGitHubJson: (path) => {
        record(`github-json:${path}`);
        if (path.includes("/variables/AZURE_CLIENT_ID")) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: { value: "client-123" }
          });
        }
        if (path === "/repos/acme/widgets/environments/production") {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: { name: "production" }
          });
        }
        if (path === "/repos/acme/widgets") {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: {
              full_name: "acme/widgets",
              id: 202,
              owner: { id: 101 }
            }
          });
        }
        return Promise.resolve({ ok: false, status: 404 });
      },
      readProcessEnv: () => ({}),
      ghCredentialSource: () => "keyring",
      fetchFileForSelection: (_entry, _repo, _branch, repoPath) => {
        record(`fetch-file:${repoPath}`);
        return Promise.resolve("deploy bicep");
      },
      appParams: () => [],
      resolveDeployParams: () => ({}),
      partitionParams: () => ({ public: {}, secret: {} }),
      extractAppName: () => "todo-app",
      buildDeployRadCommand: () => "rad deploy",
      buildAppGraphRadCommand: () => "rad app graph",
      ensureDeployWorkflowsOnBranch: () => {
        record("publish-workflows");
        return Promise.resolve();
      },
      ensureWorkflowsCurrent: () => {
        record("sync-workflows");
        return Promise.resolve({ created: [], updated: [], failed: [] });
      },
      sleep: () => Promise.resolve(),
      latestWorkflowRunId: () => {
        record("latest-run-id");
        return Promise.resolve(76);
      },
      classifyDeployDispatchFailure: () => "run-unconfirmed",
      uncommittedGeneratedPaths: () => Promise.resolve([]),
      invalidateDeployListCache: () => record("evict-deploy-listing"),
      errorMessage: (error) => String(error),
      now: () => 1_700_000_000_000
    });

    const execution: WorkflowExecution = {
      mode: "ambient",
      run: async (args, options) => {
        if (args[0] === "api") {
          if (!args[1].includes("/jobs")) record("get-run-detail");
          expect(options.timeout).toBeGreaterThan(0);
          expect(options.timeout).toBeLessThanOrEqual(15000);
          return {
            code: 0,
            stderr: "",
            stdout:
              "HTTP/2 200\n\n" +
              JSON.stringify(
                args[1].includes("/jobs") ?
                  {
                    total_count: 1,
                    jobs: [
                      {
                        steps: [
                          {
                            name:
                              conclusion === "success" ? "Run rad commands" : (
                                "Azure Login (OIDC)"
                              ),
                            status: "completed",
                            conclusion
                          }
                        ]
                      }
                    ]
                  }
                : { status: "completed", conclusion }
              )
          };
        }
        if (
          conclusion === "failure" &&
          args.join(" ") === "run view 77 --log --repo acme/widgets"
        ) {
          record("read-run-log");
          expect(options).toEqual({
            timeout: expect.any(Number),
            maxBuffer: 20 * 1024 * 1024,
            signal: expect.any(AbortSignal)
          });
          expect(options.timeout).toBeGreaterThan(0);
          expect(options.timeout).toBeLessThanOrEqual(30000);
          expect(options.signal?.aborted).toBe(false);
          return { code: 0, stderr: "", stdout: "Error: login denied" };
        }
        throw new Error("Unexpected workflow command: " + args.join(" "));
      }
    };
    const outcome = createDeployOutcomeService({
      redactDiagnostic: redactCredentials,
      projectSafeGraphResources: (graph) =>
        Array.isArray(graph) ? (graph as CanvasGraphResource[]) : [],
      settleDeployStatuses: (resources, runConclusion, radiusError) => {
        record("settle-statuses");
        settleDeployStatuses(resources, runConclusion, radiusError);
      },
      fetchRunLog: (repo, runId) => readWorkflowLog(execution, repo, runId),

      cloudAuthDriftKind: "cloud-auth-drift",
      sleep: () => Promise.resolve(),
      now: () => 1_700_000_060_000
    });

    return createDeployMonitorService({
      plannedGraph,
      dispatch,
      outcome,
      deployRadCommandsStep: "Run rad commands",
      unconfirmedRunKind: "run-unconfirmed",
      findWorkflowRun: () => {
        record("find-workflow-run");
        return Promise.resolve(77);
      },
      getRunDetail: (repo, runId) =>
        observeWorkflowRun(
          { repo, runId },
          {
            readRun: (repo, runId) => readWorkflowRun(execution, repo, runId)
          }
        ),
      createStatusReader: () => {
        record("create-status-reader");
        return Promise.resolve({
          progress: () => {
            record("read-progress");
            return Promise.resolve(null);
          },
          graph: () => {
            record("read-graph");
            return Promise.resolve({ graph: [{ id: "r1" }], status: "ok" });
          },
          controlPlaneLog: () => {
            if (conclusion !== "failure")
              throw new Error("a successful run has no control-plane tail");
            record("read-control-plane");
            return Promise.resolve("control-plane evidence");
          }
        });
      },
      buildDeployStatusMap: () => new Map<string, DeployResourceStatus>(),
      buildDeployMessageMap: () => new Map<string, string>(),
      applyDeployMessages: () => {},
      applyDeployStatusToResources: () => [],
      settleDeployStatuses: () => {},
      generatePortalUrl: () => "https://portal.test/azure/db",
      optionalString: (value) => (typeof value === "string" ? value : ""),
      errorMessage: (error) => String(error),
      sleep: () => Promise.resolve(),
      now: () => 1_700_000_000_000
    });
  }

  it("performs the legacy arm's external effects in the legacy arm's order", async () => {
    const effects: string[] = [];
    const { request: input, state, logs } = request({ resources: [] });
    const service = composed(effects);

    await service.run(input);

    // Hand-written from the removed arm: planned-graph recovery, then the
    // dispatch preflight, then publication and synchronization, then the
    // dispatch and its cache eviction, then run discovery, then monitoring,
    // then the terminal artifact reads.
    expect(effects).toEqual([
      "recover-planned-graph",
      "branch-head-sha",
      "github-json:/repos/acme/widgets/environments/production/variables/AZURE_CLIENT_ID",
      "github-json:/repos/acme/widgets/environments/production",
      "github-json:/repos/acme/widgets",
      "github-json:/repos/acme/widgets/actions/oidc/customization/sub",
      "az:ad app federated-credential list",
      "fetch-file:.radius/app.bicep",
      "publish-workflows",
      "sync-workflows",
      "latest-run-id",
      "gh:workflow run run-rad-commands.yml",
      "evict-deploy-listing",
      "find-workflow-run",
      "create-status-reader",
      "get-run-detail",
      "read-graph",
      "read-progress",
      "settle-statuses"
    ]);
    expect(state.deployStatus).toBe("complete");
    expect(state.deployEnvName).toBe("production");
    expect(state.deployAppName).toBe("todo-app");
    expect(state.deployRunUrl).toBe(
      "https://github.com/acme/widgets/actions/runs/77"
    );
    expect(state.deployedGraph).toEqual([{ id: "r1" }]);
    expect(state.deployedGraphRepo).toBe("acme/widgets");
    // The log feed is the user-visible half of the same transcript.
    expect(logs).toEqual([
      "Resolving planned application graph for acme/widgets...",
      "Planned 1 resource(s).",
      "━━ Deploying Radius application ━━",
      "Deploying with rad commands: rad deploy  |  rad app graph",
      '🚀 Dispatching run rad commands workflow (run-rad-commands.yml) on branch "feat" for environment "production"...',
      "✅ Run rad commands workflow dispatched.",
      "Waiting for the deploy workflow to start...",
      "Tracking deploy run: https://github.com/acme/widgets/actions/runs/77",
      "  ✓ Run rad commands",
      "🗺  Retrieving deploy status and application graph…",
      // No duration line: the run reported the rad step as already completed,
      // so the monitor never observed it start and the legacy arm's
      // `if (deployStepStartedAt)` guard stays false.
      "  ✓ Deployed graph saved (from workflow artifact).",
      "",
      "🎉 Deployment complete! Application deployed to Azure.",
      "Click on deployed resources to view them in the Azure Portal."
    ]);
  });

  it("publishes real diagnostics, settled resources and drift kind before a failed status can initiate repair", async () => {
    const effects: string[] = [];
    const { request: input, state, logs } = request();
    const service = composed(effects, "failure");
    let status: CanvasState["deployStatus"];
    Object.defineProperty(state, "deployStatus", {
      configurable: true,
      get: () => status,
      set: (value: CanvasState["deployStatus"]) => {
        if (value === "failed") {
          expect(state.deployError).toContain("Error: login denied");
          expect(state.deployError).toContain("control-plane evidence");
          expect(state.deployError).toMatch(
            /^Cloud authentication or authorization failed/
          );
          expect(state.deployError).not.toContain(
            "This environment verified earlier"
          );
          expect(state.deployErrorKind).toBe("cloud-auth-drift");
          expect(
            input.resources.every(
              (resource) => resource.deployStatus === "failed"
            )
          ).toBe(true);
          effects.push("publish-failed");
        }
        status = value;
      }
    });
    await service.run(input);
    expect(state.deployStatus).toBe("failed");
    expect(effects.slice(effects.indexOf("get-run-detail"))).toEqual([
      "get-run-detail",
      "read-graph",
      "read-progress",
      "read-run-log",
      "read-control-plane",
      "settle-statuses",
      "publish-failed"
    ]);
    expect(
      logs.slice(logs.indexOf("❌ Deployment failed. Conclusion: failure"))
    ).toEqual([
      "❌ Deployment failed. Conclusion: failure",
      "",
      "──────── failure details ────────",
      "  Error: login denied",
      "─────────────────────────────────",
      "",
      "──────── control-plane log ────────",
      "  control-plane evidence",
      "───────────────────────────────────"
    ]);
  });
});
