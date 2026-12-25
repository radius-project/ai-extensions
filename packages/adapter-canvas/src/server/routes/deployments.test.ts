import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { captureDeployedApplicationState } from "../services/deployed-view-state.js";
import { createEnvironmentListingCache } from "../services/environment-listing-cache.js";
import type { EnvironmentListingCache } from "../services/environment-listing-cache.js";
import { createRequestContext } from "../request-context.js";
import {
  createDeploymentsRoutes,
  handleAbandonDeployment,
  handleDeleteConflict,
  handleForcedDeleteResult,
  handleDeleteDeployment,
  handleDeploy,
  handleDeployNotification,
  handleDeployReset,
  handleDeployStatus,
  handleListApplications,
  handleListDeployments,
  handleCleanupDetails,
  type DeployListCacheEntry,
  type DeploymentsInstanceEntry,
  type DeploymentsDependencies,
  type DeploymentRow
} from "./deployments.js";
import type { CanvasState } from "../../shared.js";
import type { CanvasServerEntry } from "../types.js";

interface Recording {
  headers: Record<string, string>;
  status: number;
  body: string;
}

function recorder() {
  const recording: Recording = { headers: {}, status: 0, body: "" };
  const target = {
    setHeader(name: string, value: string) {
      recording.headers[name] = value;
      return this;
    },
    writeHead(status: number) {
      recording.status = status;
      return this;
    },
    end(value = "") {
      recording.body += value;
      return this;
    }
  };
  return {
    recording,
    response: target as unknown as ServerResponse<IncomingMessage>
  };
}

function request(method: string, url: string, body = ""): IncomingMessage {
  return Object.assign(Readable.from(body ? [body] : []), {
    url,
    method,
    headers: {}
  }) as unknown as IncomingMessage;
}

function context(method: string, url: string, body = "") {
  const { recording, response } = recorder();
  return {
    recording,
    context: createRequestContext(
      request(method, url, body),
      response,
      "panel-a",
      new Map<string, CanvasServerEntry>()
    )
  };
}

// Every seam throws unless the test opts into it, so a handler that reaches for
// a dependency it should not need fails loudly rather than silently getting a
// benign default.
function dependencies(
  overrides: Partial<DeploymentsDependencies> & {
    probeDeleteConflict?: Awaited<
      ReturnType<DeploymentsDependencies["bindDelete"]>
    >["probeConflict"];
    readForcedDeleteResult?: Awaited<
      ReturnType<DeploymentsDependencies["bindDelete"]>
    >["readForcedResult"];
  } = {}
): DeploymentsDependencies {
  const { probeDeleteConflict, readForcedDeleteResult, ...routeOverrides } =
    overrides;
  return {
    readDeleteLogin: async () => "",
    bindDelete: async () => ({
      resolveDeployment: (target) => {
        if (!overrides.resolveEnvDeployment)
          throw new Error("resolveEnvDeployment not stubbed");
        return overrides.resolveEnvDeployment(
          target.repo,
          target.environment,
          target.application
        );
      },
      probeConflict: (target, admitted) => {
        if (!probeDeleteConflict)
          throw new Error("probeDeleteConflict not stubbed");
        return probeDeleteConflict(target, admitted);
      },
      readForcedResult: (target) => {
        if (!readForcedDeleteResult)
          throw new Error("readForcedDeleteResult not stubbed");
        return readForcedDeleteResult(target);
      },
      execute: () => {
        throw new Error("execute not stubbed");
      },
      discover: () => {
        throw new Error("discover not stubbed");
      }
    }),
    isValidRepoSlug: (value) => value === "octo/todolist",
    readInstanceEntry: () => {
      throw new Error("readInstanceEntry not stubbed");
    },
    triggerDeployRepairHandoff: () => {
      throw new Error("triggerDeployRepairHandoff not stubbed");
    },
    triggerDeployFailureNotice: () => false,
    deployHandoffStatus: () => {
      throw new Error("deployHandoffStatus not stubbed");
    },
    inspectRepoApplication: () => {
      throw new Error("inspectRepoApplication not stubbed");
    },
    resolveEnvDeployment: () => {
      throw new Error("resolveEnvDeployment not stubbed");
    },
    listEnvDeployment: async (...args) => {
      if (!overrides.resolveEnvDeployment)
        throw new Error("listEnvDeployment not stubbed");
      return {
        deployment: await overrides.resolveEnvDeployment(...args),
        incomplete: false
      };
    },
    ghOrThrow: () => {
      throw new Error("ghOrThrow not stubbed");
    },
    resetDeploymentViewState: () => {
      throw new Error("resetDeploymentViewState not stubbed");
    },
    deployListCache: {
      get: () => {
        throw new Error("deployListCache.get not stubbed");
      },
      set: () => {
        throw new Error("deployListCache.set not stubbed");
      },
      invalidate: () => {
        throw new Error("deployListCache.invalidate not stubbed");
      },
      generation: () => {
        throw new Error("deployListCache.generation not stubbed");
      }
    },
    deployListTtlMs: 15000,
    scheduleDeleteLeaseRelease: () => {
      throw new Error("scheduleDeleteLeaseRelease not stubbed");
    },
    activeDeploymentMutation: () => {
      throw new Error("activeDeploymentMutation not stubbed");
    },
    reserveDeploymentMutation: () => {
      throw new Error("reserveDeploymentMutation not stubbed");
    },
    releaseDeploymentMutation: () => {
      throw new Error("releaseDeploymentMutation not stubbed");
    },
    localDeploymentBlocksMutation: () => {
      throw new Error("localDeploymentBlocksMutation not stubbed");
    },
    readProcessEnv: () => ({}),
    captureDeletedDeployment: captureDeployedApplicationState,
    logError: () => {
      throw new Error("logError not stubbed");
    },
    deployRequest: {
      deploy: () => {
        throw new Error("deployRequest.deploy not stubbed");
      }
    },
    abandonment: {
      abandon: () => {
        throw new Error("abandonment.abandon not stubbed");
      }
    },
    deployCopilot: {
      status: () => {
        throw new Error("deployCopilot.status not stubbed");
      },
      publish: () => {
        throw new Error("deployCopilot.publish not stubbed");
      }
    },
    awsTrustRepair: {
      repair: () => {
        throw new Error("awsTrustRepair.repair not stubbed");
      }
    },
    ...routeOverrides
  };
}

// The delete route needs far more collaborators than the read routes, so its
// happy path is assembled once here and narrowed per test.
function deleteDependencies(
  overrides: Partial<DeploymentsDependencies> = {}
): DeploymentsDependencies {
  return dependencies({
    readInstanceEntry: () => ({ state: {} }),
    activeDeploymentMutation: () => undefined,
    localDeploymentBlocksMutation: () => false,
    reserveDeploymentMutation: () => LEASE,
    releaseDeploymentMutation: () => {},
    resolveEnvDeployment: () => Promise.resolve(null),
    deployListCache: {
      get: () => undefined,
      set: () => undefined,
      invalidate: () => undefined,
      generation: () => 0
    },
    ...overrides
  });
}

const LEASE = {
  repo: "octo/todolist",
  environment: "dev",
  kind: "delete" as const,
  expiresAt: 0
};

const IDLE_HANDOFF = {
  state: "idle",
  attempts: 0,
  maxAttempts: 3,
  pending: false
};

function statusDependencies(
  state: CanvasState | undefined,
  overrides: Partial<DeploymentsDependencies> = {}
): DeploymentsDependencies {
  return dependencies({
    readInstanceEntry: () => (state ? { state } : undefined),
    triggerDeployRepairHandoff: () => false,
    deployHandoffStatus: () => IDLE_HANDOFF,
    ...overrides
  });
}

function row(environment: string, status = "deployed"): DeploymentRow {
  return {
    app: "todolist",
    identity: { state: "known", application: "todolist" },
    environment,
    provider: "azure",
    status,
    deploymentId: `dep-${environment}`,
    runUrl: `https://example.test/${environment}`
  };
}

const JSON_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
};

describe("deployments routes (SU-06)", () => {
  it("declares exactly the routes it owns", () => {
    const routes = createDeploymentsRoutes(dependencies());
    expect(Object.keys(routes)).toEqual([
      "GET /api/deploy-status",
      "POST /api/deploy/repair-aws-trust",
      "GET /api/deploy/copilot",
      "POST /api/deploy/copilot",
      "GET /api/deploy-notification",
      "GET /api/list-applications",
      "GET /api/list-deployments",
      "POST /api/deployment-cleanup-details",
      "GET /api/delete-conflict",
      "GET /api/forced-delete-result",
      "POST /api/deploy",
      "POST /api/deploy-reset",
      "POST /api/delete-deployment",
      "POST /api/recover-application-delete",
      "POST /api/abandon-deployment"
    ]);
  });

  it.each(["error", "incomplete"] as const)(
    "keeps healthy rows visible when another environment has %s history",
    async (kind) => {
      const { recording, context: ctx } = context(
        "GET",
        "/api/list-deployments?repo=octo/todolist"
      );
      const resolveEnvDeployment = vi.fn(async () => null);
      await handleListDeployments(
        ctx,
        dependencies({
          deployListCache: createEnvironmentListingCache(),
          deployListTtlMs: 15000,
          ghOrThrow: async () => "dev\nprod",
          resolveEnvDeployment,
          listEnvDeployment: async (_repo, environment) => {
            if (environment === "dev") {
              if (kind === "error") throw new Error("rate limit exceeded");
              return { deployment: null, incomplete: true };
            }
            return {
              deployment: {
                app: "app",
                environment,
                provider: "azure",
                status: "success",
                deploymentId: "7",
                runUrl: "https://github.com/octo/todolist/actions/runs/42"
              },
              incomplete: false
            };
          }
        })
      );
      expect(JSON.parse(recording.body)).toMatchObject({
        deployments: [{ app: "app", environment: "prod" }],
        environmentDiagnostics: [
          { environment: "dev", kind, message: expect.any(String) }
        ]
      });
      expect(resolveEnvDeployment).not.toHaveBeenCalled();
    }
  );

  it("refuses malformed cleanup details JSON before any resolver call", async () => {
    const { recording, context: ctx } = context(
      "POST",
      "/api/deployment-cleanup-details",
      "{"
    );
    await handleCleanupDetails(ctx, dependencies());
    expect(recording.status).toBe(400);
    expect(JSON.parse(recording.body)).toEqual({
      error: "Invalid cleanup request."
    });
  });

  it("dispatches each declared key to its own handler", async () => {
    const state: CanvasState = {};
    const routes = createDeploymentsRoutes(
      dependencies({
        readInstanceEntry: () => ({ state }),
        triggerDeployRepairHandoff: () => false,
        deployHandoffStatus: () => IDLE_HANDOFF,
        inspectRepoApplication: () =>
          Promise.resolve({
            kind: "defined",
            name: "todolist",
            path: ".radius/app.bicep",
            branch: "main"
          }),
        deployListCache: {
          get: () => undefined,
          set: () => undefined,
          invalidate: () => undefined,
          generation: () => 0
        },
        ghOrThrow: () => Promise.resolve(""),
        resetDeploymentViewState: () => {},
        deployRequest: {
          deploy: () => Promise.resolve({ status: 200, body: { ok: true } })
        },
        abandonment: {
          abandon: () =>
            Promise.resolve({
              status: 400,
              body: {
                error:
                  "A valid repo, environment, and application are required to abandon deployment tracking."
              }
            })
        }
      })
    );

    const status = context("GET", "/api/deploy-status");
    await routes["GET /api/deploy-status"](status.context);
    expect(JSON.parse(status.recording.body)).toHaveProperty("logs");

    const notification = context("GET", "/api/deploy-notification");
    await routes["GET /api/deploy-notification"](notification.context);
    expect(JSON.parse(notification.recording.body)).toHaveProperty("status");

    const applications = context(
      "GET",
      "/api/list-applications?repo=octo/todolist"
    );
    await routes["GET /api/list-applications"](applications.context);
    expect(JSON.parse(applications.recording.body)).toEqual({
      applications: [{ name: "todolist" }]
    });

    const deployments = context(
      "GET",
      "/api/list-deployments?repo=octo/todolist"
    );
    await routes["GET /api/list-deployments"](deployments.context);
    expect(JSON.parse(deployments.recording.body)).toEqual({
      deployments: []
    });

    const reset = context("POST", "/api/deploy-reset", "{}");
    await routes["POST /api/deploy-reset"](reset.context);
    expect(JSON.parse(reset.recording.body)).toEqual({ ok: true });

    const deploy = context("POST", "/api/deploy", "{}");
    await routes["POST /api/deploy"](deploy.context);
    expect(JSON.parse(deploy.recording.body)).toEqual({ ok: true });

    const remove = context("POST", "/api/delete-deployment", "{}");
    await routes["POST /api/delete-deployment"](remove.context);
    expect(JSON.parse(remove.recording.body)).toEqual({
      error: "A valid repo, environment, and application are required."
    });

    const abandon = context("POST", "/api/abandon-deployment", "{}");
    await routes["POST /api/abandon-deployment"](abandon.context);
    expect(JSON.parse(abandon.recording.body)).toEqual({
      error:
        "A valid repo, environment, and application are required to abandon deployment tracking."
    });
  });

  describe("GET /api/deploy-notification", () => {
    // Every other seam in `dependencies()` throws, so these cases also prove
    // the notification route reads state and nothing else: if it reached
    // `triggerDeployRepairHandoff` the way `/api/deploy-status` does, the chip
    // polling from any page would open a repair loop, and the call would throw
    // here instead of passing quietly.
    it("answers the empty-state defaults when the instance has no entry", () => {
      const { recording, context: ctx } = context(
        "GET",
        "/api/deploy-notification"
      );
      handleDeployNotification(
        ctx,
        dependencies({ readInstanceEntry: () => undefined })
      );

      expect(recording.status).toBe(200);
      expect(recording.headers).toEqual(JSON_HEADERS);
      expect(JSON.parse(recording.body)).toEqual({
        attemptId: "",
        generation: 0,
        runId: "",
        status: "pending",
        application: "",
        environment: "",
        error: "",
        runUrl: "",
        repairing: false,
        finishedAt: 0
      });
    });

    it("reports a finished deploy without the resource list or log buffer", () => {
      const state: CanvasState = {
        deployAttempt: {
          id: "attempt-7",
          targetRepo: "octo/todolist",
          environment: "dev"
        },
        deployRunId: 4242,
        deployGeneration: 5,
        deployStatus: "success",
        deployAppName: "todolist",
        deployEnvName: "dev",
        deployRunUrl: "https://github.com/octo/todolist/actions/runs/7",
        deployFinishedAt: 1700,
        deployingResources: [{ id: "db", name: "db", type: "Radius.Data/x" }],
        deployLogs: ["noisy", "log", "lines"]
      };
      const { recording, context: ctx } = context(
        "GET",
        "/api/deploy-notification"
      );
      handleDeployNotification(
        ctx,
        dependencies({ readInstanceEntry: () => ({ state }) })
      );

      expect(JSON.parse(recording.body)).toEqual({
        attemptId: "attempt-7",
        generation: 5,
        runId: "4242",
        status: "success",
        application: "todolist",
        environment: "dev",
        error: "",
        runUrl: "https://github.com/octo/todolist/actions/runs/7",
        repairing: false,
        finishedAt: 1700
      });
    });

    // `deployEnvName` is only written during dispatch, so a deploy that failed
    // preflight would otherwise be reported against the previous deploy's
    // environment. The attempt records it when the deploy opens.
    it("names the current attempt's environment rather than the previous deploy's", () => {
      const state: CanvasState = {
        deployAttempt: { id: "attempt-8", environment: "prod" },
        deployStatus: "failed",
        deployEnvName: "dev"
      };
      const { recording, context: ctx } = context(
        "GET",
        "/api/deploy-notification"
      );
      handleDeployNotification(
        ctx,
        dependencies({ readInstanceEntry: () => ({ state }) })
      );

      expect(JSON.parse(recording.body)).toMatchObject({
        environment: "prod"
      });
    });

    it("falls back to the dispatched environment when the attempt names none", () => {
      const state: CanvasState = {
        deployAttempt: { id: "attempt-8" },
        deployStatus: "failed",
        deployEnvName: "dev"
      };
      const { recording, context: ctx } = context(
        "GET",
        "/api/deploy-notification"
      );
      handleDeployNotification(
        ctx,
        dependencies({ readInstanceEntry: () => ({ state }) })
      );

      expect(JSON.parse(recording.body)).toMatchObject({ environment: "dev" });
    });

    it.each([
      ["a numeric run id", 99, "99"],
      ["a string run id", "99", "99"],
      ["a cleared run id", null, ""]
    ])("serializes %s", (_name, deployRunId, expected) => {
      const state: CanvasState = { deployStatus: "in_progress", deployRunId };
      const { recording, context: ctx } = context(
        "GET",
        "/api/deploy-notification"
      );
      handleDeployNotification(
        ctx,
        dependencies({ readInstanceEntry: () => ({ state }) })
      );

      expect(JSON.parse(recording.body)).toMatchObject({ runId: expected });
    });

    // The generation is what separates two deploys that failed before dispatch
    // inside one repair loop: they share an attempt id, have no run, and never
    // update the finish time.
    it("reports the per-invocation generation", () => {
      const state: CanvasState = {
        deployStatus: "failed",
        deployGeneration: 4,
        deployAttempt: { id: "attempt-8" }
      };
      const { recording, context: ctx } = context(
        "GET",
        "/api/deploy-notification"
      );
      handleDeployNotification(
        ctx,
        dependencies({ readInstanceEntry: () => ({ state }) })
      );

      expect(JSON.parse(recording.body)).toMatchObject({ generation: 4 });
    });

    it("carries the failure message and repair flag a failed deploy needs", () => {
      const state: CanvasState = {
        deployStatus: "failed",
        deployError: "Bicep template failed to compile",
        deployRepairing: true
      };
      const { recording, context: ctx } = context(
        "GET",
        "/api/deploy-notification"
      );
      handleDeployNotification(
        ctx,
        dependencies({ readInstanceEntry: () => ({ state }) })
      );

      expect(JSON.parse(recording.body)).toMatchObject({
        status: "failed",
        error: "Bicep template failed to compile",
        repairing: true
      });
    });

    it("reports empty-state defaults for a present but blank state", () => {
      const { recording, context: ctx } = context(
        "GET",
        "/api/deploy-notification"
      );
      handleDeployNotification(
        ctx,
        dependencies({ readInstanceEntry: () => ({ state: {} }) })
      );

      expect(JSON.parse(recording.body)).toEqual({
        attemptId: "",
        generation: 0,
        runId: "",
        status: "pending",
        application: "",
        environment: "",
        error: "",
        runUrl: "",
        repairing: false,
        finishedAt: 0
      });
    });

    it("normalizes a null run URL and error to empty strings", () => {
      const state: CanvasState = {
        deployStatus: "in_progress",
        deployError: null,
        deployRunUrl: null
      };
      const { recording, context: ctx } = context(
        "GET",
        "/api/deploy-notification"
      );
      handleDeployNotification(
        ctx,
        dependencies({ readInstanceEntry: () => ({ state }) })
      );

      expect(JSON.parse(recording.body)).toMatchObject({
        status: "in_progress",
        error: "",
        runUrl: ""
      });
    });
  });

  describe("GET /api/deploy-status", () => {
    it("answers the empty-state defaults when the instance has no entry", () => {
      const { recording, context: ctx } = context("GET", "/api/deploy-status");
      handleDeployStatus(ctx, statusDependencies(undefined));

      expect(recording.status).toBe(200);
      expect(recording.headers).toEqual({
        "Content-Type": "application/json"
      });
      expect(JSON.parse(recording.body)).toEqual({
        resources: [],
        logs: [],
        logBase: 0,
        logTotal: 0,
        status: "pending",
        error: null,
        errorKind: null,
        errorBranch: null,
        errorPaths: null,
        startedAt: null,
        finishedAt: null,
        deployedGraph: null,
        deployRunUrl: null,
        attempt: null,
        generation: 0,
        active: false,
        repairing: false,
        handoff: IDLE_HANDOFF
      });
    });

    it("prefers the deploying resources over the planned ones", () => {
      const state: CanvasState = {
        deployingResources: [{ id: "a", name: "a", type: "t" }],
        plannedResources: [{ id: "b", name: "b", type: "t" }]
      };
      const { recording, context: ctx } = context("GET", "/api/deploy-status");
      handleDeployStatus(ctx, statusDependencies(state));

      expect(JSON.parse(recording.body).resources).toEqual([
        { id: "a", name: "a", type: "t" }
      ]);
    });

    it("projects deployed graph state before serializing the status response", () => {
      const sentinel = "fixture-private-field";
      const state: CanvasState = {
        deployedGraph: [
          {
            id: "safe",
            name: "safe",
            type: "Radius.Data/redisCaches",
            properties: { privateField: sentinel }
          }
        ]
      };
      const { recording, context: ctx } = context("GET", "/api/deploy-status");

      handleDeployStatus(ctx, statusDependencies(state));

      const payload = JSON.parse(recording.body);
      expect(payload.deployedGraph).toEqual([
        {
          id: "safe",
          name: "safe",
          type: "Radius.Data/redisCaches",
          connections: [],
          outputResources: []
        }
      ]);
      expect(recording.body).not.toContain(sentinel);
    });

    it("fails closed on unsafe legacy deployed graph state", () => {
      const sentinel = "fixture-private-field";
      const state: CanvasState = {
        deployedGraph: [
          {
            id: "unsafe",
            name: "unsafe",
            type: "Radius.Security/secrets",
            properties: { data: { privateField: sentinel } }
          }
        ]
      };
      const { recording, context: ctx } = context("GET", "/api/deploy-status");

      handleDeployStatus(ctx, statusDependencies(state));

      expect(JSON.parse(recording.body).deployedGraph).toBeNull();
      expect(recording.body).not.toContain(sentinel);
    });

    it("falls back to the planned resources when a deploy has not started", () => {
      const state: CanvasState = {
        deployingResources: null,
        plannedResources: [{ id: "b", name: "b", type: "t" }]
      };
      const { recording, context: ctx } = context("GET", "/api/deploy-status");
      handleDeployStatus(ctx, statusDependencies(state));

      expect(JSON.parse(recording.body).resources).toEqual([
        { id: "b", name: "b", type: "t" }
      ]);
    });

    it("reports every populated field and marks an in-flight deploy active", () => {
      const state: CanvasState = {
        deployLogs: ["one", "two"],
        deployLogBase: 10,
        deployStatus: "in_progress",
        workspaceRepo: "octo/todolist",
        workspaceBranch: "feature/x",
        deployError: "boom",
        deployErrorKind: "branch-not-pushed",
        deployErrorBranch: "feature/x",
        deployErrorPaths: ".radius,app.bicep",
        deployStartedAt: 111,
        deployFinishedAt: 222,
        deployedGraph: [{ id: "g", name: "g", type: "t" }],
        deployRunUrl: "https://example.test/run",
        deployAttempt: {
          id: "attempt-1",
          targetRepo: "octo/todolist",
          branch: "feature/x"
        }
      };
      const { recording, context: ctx } = context("GET", "/api/deploy-status");
      handleDeployStatus(ctx, statusDependencies(state));

      const payload = JSON.parse(recording.body);
      expect(payload).toMatchObject({
        logs: ["one", "two"],
        logBase: 10,
        // Absolute index of the next line the client has not seen: base plus
        // the buffered count, not the buffered count alone.
        logTotal: 12,
        status: "in_progress",
        error: "boom",
        errorKind: "branch-not-pushed",
        errorBranch: "feature/x",
        errorPaths: ".radius,app.bicep",
        startedAt: 111,
        finishedAt: 222,
        deployRunUrl: "https://example.test/run",
        attempt: { id: "attempt-1" },
        active: true
      });
    });

    it.each([
      { workspaceRepo: undefined, workspaceBranch: "feature", expected: null },
      {
        workspaceRepo: "acme/other",
        workspaceBranch: "feature",
        expected: null
      },
      {
        workspaceRepo: "acme/widgets",
        workspaceBranch: undefined,
        expected: null
      },
      { workspaceRepo: "acme/widgets", workspaceBranch: "", expected: null },
      {
        workspaceRepo: "acme/widgets",
        workspaceBranch: "other",
        expected: null
      },
      {
        workspaceRepo: "ACME/WIDGETS",
        workspaceBranch: "feature",
        expected: "feature"
      }
    ])(
      "offers branch remediation only for the verified workspace $workspaceRepo@$workspaceBranch",
      ({ workspaceRepo, workspaceBranch, expected }) => {
        const state: CanvasState = {
          workspaceRepo,
          workspaceBranch,
          deployErrorKind: "branch-not-pushed",
          deployErrorBranch: "feature",
          deployAttempt: {
            id: "attempt",
            targetRepo: "acme/widgets",
            branch: "feature"
          }
        };
        const { recording, context: ctx } = context(
          "GET",
          "/api/deploy-status"
        );

        handleDeployStatus(ctx, statusDependencies(state));

        expect(JSON.parse(recording.body)).toMatchObject({
          errorKind: "branch-not-pushed",
          errorBranch: expected,
          attempt: state.deployAttempt
        });
      }
    );

    it.each([
      ["success", false],
      ["in_progress", true]
    ])("reports active=%s for status %s", (status, active) => {
      const { recording, context: ctx } = context("GET", "/api/deploy-status");
      handleDeployStatus(
        ctx,
        statusDependencies({ deployStatus: status } as CanvasState)
      );
      expect(JSON.parse(recording.body).active).toBe(active);
    });

    // `||` rather than `??` throughout the projection: an empty string or a
    // zero is "no value" to this poll, and the client renders `null`/"pending"
    // differently from `""`/`0`. `deployErrorKind: ""` is deliberately outside
    // `DeployErrorKind`, so the cast goes through `unknown`: the point of the
    // case is that a value the type forbids still normalizes to `null`.
    it("normalizes empty-string and zero state to the absent values", () => {
      const state: CanvasState = {
        deployStatus: "",
        deployError: "",
        deployErrorBranch: "",
        deployErrorPaths: "",
        deployStartedAt: 0,
        deployFinishedAt: 0,
        deployRunUrl: ""
      };
      // Persisted state can predate the DeployErrorKind union. Inject the
      // malformed legacy value at runtime without weakening CanvasState's type.
      Object.defineProperty(state, "deployErrorKind", {
        value: "",
        enumerable: true
      });
      const { recording, context: ctx } = context("GET", "/api/deploy-status");
      handleDeployStatus(ctx, statusDependencies(state));

      expect(JSON.parse(recording.body)).toMatchObject({
        status: "pending",
        error: null,
        errorKind: null,
        errorBranch: null,
        errorPaths: null,
        startedAt: null,
        finishedAt: null,
        deployRunUrl: null,
        active: false
      });
    });

    it("reports repairing on the very poll that opens the repair loop", () => {
      const state: CanvasState = { deployStatus: "failed" };
      const seen: (DeploymentsInstanceEntry | undefined)[] = [];
      const { recording, context: ctx } = context("GET", "/api/deploy-status");
      handleDeployStatus(
        ctx,
        statusDependencies(state, {
          triggerDeployRepairHandoff: (entry, instanceId) => {
            seen.push(entry);
            expect(instanceId).toBe("panel-a");
            return true;
          },
          deployHandoffStatus: () => IDLE_HANDOFF
        })
      );

      expect(JSON.parse(recording.body).repairing).toBe(true);
      // The trigger receives the live entry, not the request context's `{}`
      // snapshot, because it has to mutate handoff bookkeeping on it.
      expect(seen).toEqual([{ state }]);
    });

    it("relays a run-unconfirmed failure to chat without marking the poll as repairing", () => {
      const state: CanvasState = {
        deployStatus: "failed",
        deployErrorKind: "run-unconfirmed"
      };
      const seen: (DeploymentsInstanceEntry | undefined)[] = [];
      const { recording, context: ctx } = context("GET", "/api/deploy-status");
      handleDeployStatus(
        ctx,
        statusDependencies(state, {
          triggerDeployRepairHandoff: () => false,
          triggerDeployFailureNotice: (entry, instanceId) => {
            seen.push(entry);
            expect(instanceId).toBe("panel-a");
            return true;
          },
          deployHandoffStatus: () => IDLE_HANDOFF
        })
      );

      // The notice is informational: it must not turn on the repairing note.
      expect(JSON.parse(recording.body).repairing).toBe(false);
      // It still receives the live entry so it can record its own bookkeeping.
      expect(seen).toEqual([{ state }]);
    });

    it("keeps reporting repairing from state once the loop is already open", () => {
      const { recording, context: ctx } = context("GET", "/api/deploy-status");
      handleDeployStatus(
        ctx,
        statusDependencies(
          { deployRepairing: true },
          {
            triggerDeployRepairHandoff: () => false
          }
        )
      );
      expect(JSON.parse(recording.body).repairing).toBe(true);
    });

    it("passes an empty state to the handoff summary when the entry is gone", () => {
      const seen: CanvasState[] = [];
      const { context: ctx } = context("GET", "/api/deploy-status");
      handleDeployStatus(
        ctx,
        statusDependencies(undefined, {
          deployHandoffStatus: (state) => {
            seen.push(state);
            return IDLE_HANDOFF;
          }
        })
      );
      expect(seen).toEqual([{}]);
    });

    it("sends only the lines after ?since and never a negative slice", () => {
      const state: CanvasState = {
        deployLogs: ["a", "b", "c"],
        deployLogBase: 10
      };

      const ahead = context("GET", "/api/deploy-status?since=11");
      handleDeployStatus(ahead.context, statusDependencies(state));
      const aheadPayload = JSON.parse(ahead.recording.body);
      expect(aheadPayload.logsNew).toEqual(["b", "c"]);
      expect(aheadPayload).not.toHaveProperty("logs");
      expect(aheadPayload.logBase).toBe(10);
      expect(aheadPayload.logTotal).toBe(13);

      // A client that lost its place and asks from before the buffer's base
      // gets the whole buffer rather than an out-of-range slice. `since` is
      // clamped to 0 first: a bare `logs.slice(since - logBase)` would count
      // backwards from the end and silently drop the oldest lines.
      const behind = context("GET", "/api/deploy-status?since=8");
      handleDeployStatus(behind.context, statusDependencies(state));
      expect(JSON.parse(behind.recording.body).logsNew).toEqual([
        "a",
        "b",
        "c"
      ]);

      const wayBehind = context("GET", "/api/deploy-status?since=0");
      handleDeployStatus(wayBehind.context, statusDependencies(state));
      expect(JSON.parse(wayBehind.recording.body).logsNew).toEqual([
        "a",
        "b",
        "c"
      ]);

      // Caught up: nothing new.
      const caught = context("GET", "/api/deploy-status?since=13");
      handleDeployStatus(caught.context, statusDependencies(state));
      expect(JSON.parse(caught.recording.body).logsNew).toEqual([]);
    });

    it("treats a non-numeric ?since as absent and sends the whole buffer", () => {
      const state: CanvasState = { deployLogs: ["a"], deployLogBase: 3 };
      const { recording, context: ctx } = context(
        "GET",
        "/api/deploy-status?since=abc"
      );
      handleDeployStatus(ctx, statusDependencies(state));

      const payload = JSON.parse(recording.body);
      expect(payload.logs).toEqual(["a"]);
      expect(payload).not.toHaveProperty("logsNew");
    });

    it("accepts a partially numeric ?since the way parseInt does", () => {
      const state: CanvasState = { deployLogs: ["a", "b"], deployLogBase: 0 };
      const { recording, context: ctx } = context(
        "GET",
        "/api/deploy-status?since=1px"
      );
      handleDeployStatus(ctx, statusDependencies(state));
      expect(JSON.parse(recording.body).logsNew).toEqual(["b"]);
    });
  });

  describe("GET /api/list-applications", () => {
    it("answers an empty list without consulting anything when repo is absent", async () => {
      const { recording, context: ctx } = context(
        "GET",
        "/api/list-applications"
      );
      // Every dependency throws, so reaching one here would fail the test.
      await handleListApplications(ctx, dependencies());

      expect(recording.status).toBe(200);
      expect(recording.headers).toEqual(JSON_HEADERS);
      expect(recording.body).toBe('{"applications":[]}');
    });

    it("resolves the application name declared in app.bicep", async () => {
      const seen: [string, string][] = [];
      const { recording, context: ctx } = context(
        "GET",
        "/api/list-applications?repo=octo/todolist"
      );
      await handleListApplications(
        ctx,
        dependencies({
          readInstanceEntry: () => ({ state: { contextBranch: "feature/x" } }),
          inspectRepoApplication: (repo, branch) => {
            seen.push([repo, branch]);
            return Promise.resolve({
              kind: "defined",
              name: "todo-app",
              path: ".radius/app.bicep",
              branch
            });
          }
        })
      );

      expect(seen).toEqual([["octo/todolist", "feature/x"]]);
      expect(recording.body).toBe('{"applications":[{"name":"todo-app"}]}');
    });

    it.each([
      [
        "context wins over planned and graph",
        {
          contextBranch: "ctx",
          plannedBranch: "planned",
          graphBranch: "graph"
        },
        "ctx"
      ],
      [
        "planned wins over graph",
        {
          plannedBranch: "planned",
          graphBranch: "graph"
        },
        "planned"
      ],
      [
        "graph is used when nothing else is set",
        { graphBranch: "graph" },
        "graph"
      ],
      ["main is the floor", {}, "main"],
      // An empty string is not a branch: the chain must fall through it rather
      // than resolving app.bicep against "".
      ["an empty context branch falls through", { contextBranch: "" }, "main"]
    ])("resolves the branch so %s", async (_label, state, expected) => {
      const seen: string[] = [];
      const { context: ctx } = context(
        "GET",
        "/api/list-applications?repo=octo/todolist"
      );
      await handleListApplications(
        ctx,
        dependencies({
          readInstanceEntry: () => ({ state: state as CanvasState }),
          inspectRepoApplication: (_repo, branch) => {
            seen.push(branch);
            return Promise.resolve({
              kind: "defined",
              name: "todo-app",
              path: ".radius/app.bicep",
              branch
            });
          }
        })
      );
      expect(seen).toEqual([expected]);
    });

    it("uses main when the instance has no entry at all", async () => {
      const seen: string[] = [];
      const { context: ctx } = context(
        "GET",
        "/api/list-applications?repo=octo/todolist"
      );
      await handleListApplications(
        ctx,
        dependencies({
          readInstanceEntry: () => undefined,
          inspectRepoApplication: (_repo, branch) => {
            seen.push(branch);
            return Promise.resolve({
              kind: "defined",
              name: "todo-app",
              path: ".radius/app.bicep",
              branch
            });
          }
        })
      );
      expect(seen).toEqual(["main"]);
    });

    it("still answers 200 with the repo basename and an error when resolution fails", async () => {
      const { recording, context: ctx } = context(
        "GET",
        "/api/list-applications?repo=octo/todolist"
      );
      await handleListApplications(
        ctx,
        dependencies({
          readInstanceEntry: () => undefined,
          inspectRepoApplication: () => Promise.reject(new Error("gh exploded"))
        })
      );

      expect(recording.status).toBe(200);
      expect(recording.headers).toEqual(JSON_HEADERS);
      expect(JSON.parse(recording.body)).toEqual({
        applications: [{ name: "todolist" }],
        error: "gh exploded"
      });
    });

    it("stringifies a non-Error rejection into the error field", async () => {
      const { recording, context: ctx } = context(
        "GET",
        "/api/list-applications?repo=octo/todolist"
      );
      await handleListApplications(
        ctx,
        dependencies({
          readInstanceEntry: () => undefined,
          inspectRepoApplication: () => Promise.reject("plain string")
        })
      );
      expect(JSON.parse(recording.body).error).toBe("plain string");
    });

    it("falls back to the whole slug when the basename is empty", async () => {
      const { recording, context: ctx } = context(
        "GET",
        "/api/list-applications?repo=octo/"
      );
      await handleListApplications(
        ctx,
        dependencies({
          readInstanceEntry: () => undefined,
          inspectRepoApplication: () => Promise.reject(new Error("nope"))
        })
      );
      expect(JSON.parse(recording.body).applications).toEqual([
        { name: "octo/" }
      ]);
    });
  });

  describe("GET /api/list-deployments", () => {
    it("answers an empty list without consulting anything when repo is absent", async () => {
      const { recording, context: ctx } = context(
        "GET",
        "/api/list-deployments"
      );
      await handleListDeployments(ctx, dependencies());

      expect(recording.status).toBe(200);
      expect(recording.headers).toEqual(JSON_HEADERS);
      expect(recording.body).toBe('{"deployments":[]}');
    });

    it("serves a cached listing without touching GitHub", async () => {
      const { recording, context: ctx } = context(
        "GET",
        "/api/list-deployments?repo=octo/todolist"
      );
      const seen: string[] = [];
      await handleListDeployments(
        ctx,
        dependencies({
          deployListCache: {
            get: (repo) => {
              seen.push(repo);
              return { at: Date.now(), payload: { deployments: [row("dev")] } };
            },
            set: () => {
              throw new Error("a cache hit must not rewrite the cache");
            },
            invalidate: () => undefined,
            generation: () => 0
          }
        })
      );

      expect(seen).toEqual(["octo/todolist"]);
      expect(JSON.parse(recording.body)).toEqual({
        deployments: [row("dev")]
      });
    });

    it("recomputes once the cached entry is older than the TTL", async () => {
      const { recording, context: ctx } = context(
        "GET",
        "/api/list-deployments?repo=octo/todolist"
      );
      const written: DeployListCacheEntry[] = [];
      await handleListDeployments(
        ctx,
        dependencies({
          deployListTtlMs: 15000,
          deployListCache: {
            get: () => ({
              at: Date.now() - 15001,
              payload: { deployments: [row("stale")] }
            }),
            set: (_repo, entry) => written.push(entry),
            invalidate: () => undefined,
            generation: () => 0
          },
          readInstanceEntry: () => undefined,
          ghOrThrow: () => Promise.resolve("dev"),
          inspectRepoApplication: () =>
            Promise.resolve({
              kind: "defined",
              name: "todolist",
              path: ".radius/app.bicep",
              branch: "main"
            }),
          resolveEnvDeployment: (_repo, environment) =>
            Promise.resolve(row(environment))
        })
      );

      expect(JSON.parse(recording.body)).toEqual({
        deployments: [row("dev")]
      });
      expect(written).toHaveLength(1);
      expect(written[0].payload).toEqual({ deployments: [row("dev")] });
    });

    // The cache is injected rather than owned by this module, because server.ts
    // still invalidates it (`deployListCache.invalidate(repo)`) on deploy and
    // delete dispatch. A stubbed get/set pair cannot model that, so this case
    // drives the real cache through the full round trip and then invalidates
    // from the outside exactly the way server.ts does. If a later refactor moved
    // the cache inward, that external invalidation would silently stop working
    // and this is the test that would catch it.
    it("round-trips the real cache and misses again after an external invalidation", async () => {
      const cache = createEnvironmentListingCache();
      let ghCalls = 0;
      const shared: Partial<DeploymentsDependencies> = {
        deployListCache: cache,
        readInstanceEntry: () => undefined,
        ghOrThrow: () => {
          ghCalls += 1;
          return Promise.resolve("dev");
        },
        inspectRepoApplication: () =>
          Promise.resolve({
            kind: "defined",
            name: "todolist",
            path: ".radius/app.bicep",
            branch: "main"
          }),
        resolveEnvDeployment: (_repo, environment) =>
          Promise.resolve(row(environment))
      };

      const first = context("GET", "/api/list-deployments?repo=octo/todolist");
      await handleListDeployments(first.context, dependencies(shared));
      expect(ghCalls).toBe(1);
      expect(cache.get("octo/todolist")).toBeDefined();
      expect(JSON.parse(first.recording.body).deployments).toEqual([
        row("dev")
      ]);

      const second = context("GET", "/api/list-deployments?repo=octo/todolist");
      await handleListDeployments(second.context, dependencies(shared));
      expect(ghCalls).toBe(1);
      expect(JSON.parse(second.recording.body).deployments).toEqual([
        row("dev")
      ]);

      cache.invalidate("octo/todolist");

      const third = context("GET", "/api/list-deployments?repo=octo/todolist");
      await handleListDeployments(third.context, dependencies(shared));
      expect(ghCalls).toBe(2);
      expect(JSON.parse(third.recording.body).deployments).toEqual([
        row("dev")
      ]);
    });

    // A delete dispatched while a listing is still being assembled, or a reset
    // of every listing, has to win: otherwise the listing that started first
    // writes the pre-dispatch deployments back into the cache the dispatch just
    // emptied, and every non-fresh read serves them for a whole TTL.
    it.each([
      [
        "an invalidation",
        (cache: EnvironmentListingCache) => cache.invalidate("octo/todolist")
      ],
      ["a reset", (cache: EnvironmentListingCache) => cache.clear()]
    ])(
      "answers but does not cache a listing that %s overtook",
      async (_overtaker, overtake) => {
        const cache = createEnvironmentListingCache();
        let enterNames!: () => void;
        const readingNames = new Promise<void>((resolve) => {
          enterNames = resolve;
        });
        let releaseNames!: (names: string) => void;
        const names = new Promise<string>((resolve) => {
          releaseNames = resolve;
        });
        let ghCalls = 0;
        const shared: Partial<DeploymentsDependencies> = {
          deployListCache: cache,
          readInstanceEntry: () => undefined,
          ghOrThrow: () => {
            ghCalls += 1;
            if (ghCalls > 1) return Promise.resolve("dev");
            enterNames();
            return names;
          },
          resolveEnvDeployment: (_repo, environment) =>
            Promise.resolve(row(environment))
        };

        const overtaken = context(
          "GET",
          "/api/list-deployments?repo=octo/todolist&fresh=1"
        );
        const listing = handleListDeployments(
          overtaken.context,
          dependencies(shared)
        );
        await readingNames;
        overtake(cache);
        releaseNames("dev");
        await listing;

        expect(JSON.parse(overtaken.recording.body).deployments).toEqual([
          row("dev")
        ]);
        expect(cache.get("octo/todolist")).toBeUndefined();

        const next = context("GET", "/api/list-deployments?repo=octo/todolist");
        await handleListDeployments(next.context, dependencies(shared));
        expect(ghCalls).toBe(2);
        expect(cache.get("octo/todolist")).toBeDefined();
      }
    );

    it("bypasses the cache read entirely for ?fresh=1", async () => {
      const { recording, context: ctx } = context(
        "GET",
        "/api/list-deployments?repo=octo/todolist&fresh=1"
      );
      await handleListDeployments(
        ctx,
        dependencies({
          deployListCache: {
            get: () => {
              throw new Error("?fresh=1 must not read the cache");
            },
            set: () => undefined,
            invalidate: () => undefined,
            generation: () => 0
          },
          readInstanceEntry: () => undefined,
          ghOrThrow: () => Promise.resolve("dev"),
          inspectRepoApplication: () =>
            Promise.resolve({
              kind: "defined",
              name: "todolist",
              path: ".radius/app.bicep",
              branch: "main"
            }),
          resolveEnvDeployment: (_repo, environment) =>
            Promise.resolve(row(environment))
        })
      );
      expect(JSON.parse(recording.body).deployments).toEqual([row("dev")]);
    });

    it("only treats the literal 1 as a cache bypass", async () => {
      const { recording, context: ctx } = context(
        "GET",
        "/api/list-deployments?repo=octo/todolist&fresh=true"
      );
      await handleListDeployments(
        ctx,
        dependencies({
          deployListCache: {
            get: () => ({
              at: Date.now(),
              payload: { deployments: [row("cached")] }
            }),
            set: () => undefined,
            invalidate: () => undefined,
            generation: () => 0
          }
        })
      );
      expect(JSON.parse(recording.body).deployments).toEqual([row("cached")]);
    });

    it("queries every environment once, deduped, and drops resolved nulls", async () => {
      const { recording, context: ctx } = context(
        "GET",
        "/api/list-deployments?repo=octo/todolist"
      );
      const ghCalls: string[][] = [];
      const resolveCalls: [string, string, string][] = [];
      await handleListDeployments(
        ctx,
        dependencies({
          deployListCache: {
            get: () => undefined,
            set: () => undefined,
            invalidate: () => undefined,
            generation: () => 0
          },
          readInstanceEntry: () => ({ state: { plannedBranch: "feature/x" } }),
          ghOrThrow: (args) => {
            ghCalls.push(args);
            // Duplicates and blank lines are exactly what `gh --paginate`
            // produces across page boundaries.
            return Promise.resolve("dev\nprod\ndev\n\n");
          },
          inspectRepoApplication: () =>
            Promise.resolve({
              kind: "defined",
              name: "todo-app",
              path: ".radius/app.bicep",
              branch: "main"
            }),
          resolveEnvDeployment: (repo, environment, appName) => {
            resolveCalls.push([repo, environment, appName]);
            return Promise.resolve(
              environment === "prod" ? null : row(environment)
            );
          }
        })
      );

      expect(ghCalls).toEqual([
        [
          "api",
          "--paginate",
          "/repos/octo/todolist/environments?per_page=100",
          "--jq",
          ".environments[].name"
        ]
      ]);
      expect(resolveCalls).toEqual([
        ["octo/todolist", "dev", ""],
        ["octo/todolist", "prod", ""]
      ]);
      expect(JSON.parse(recording.body)).toEqual({
        deployments: [row("dev")]
      });
    });

    it("answers an empty list when the repo declares no environments", async () => {
      const { recording, context: ctx } = context(
        "GET",
        "/api/list-deployments?repo=octo/todolist"
      );
      await handleListDeployments(
        ctx,
        dependencies({
          deployListCache: {
            get: () => undefined,
            set: () => undefined,
            invalidate: () => undefined,
            generation: () => 0
          },
          readInstanceEntry: () => undefined,
          ghOrThrow: () => Promise.resolve(""),
          inspectRepoApplication: () =>
            Promise.resolve({
              kind: "defined",
              name: "todolist",
              path: ".radius/app.bicep",
              branch: "main"
            }),
          resolveEnvDeployment: () => {
            throw new Error("no environment to resolve");
          }
        })
      );
      expect(JSON.parse(recording.body)).toEqual({ deployments: [] });
    });

    it("surfaces a GitHub failure as an error rather than an empty listing", async () => {
      const { recording, context: ctx } = context(
        "GET",
        "/api/list-deployments?repo=octo/todolist"
      );
      await handleListDeployments(
        ctx,
        dependencies({
          deployListCache: {
            get: () => undefined,
            set: () => {
              throw new Error("a failed listing must not be cached");
            },
            invalidate: () => undefined,
            generation: () => 0
          },
          ghOrThrow: () => Promise.reject(new Error("HTTP 502")),
          readInstanceEntry: () => undefined
        })
      );

      expect(recording.status).toBe(200);
      expect(recording.headers).toEqual(JSON_HEADERS);
      expect(JSON.parse(recording.body)).toEqual({
        deployments: [],
        error: "HTTP 502"
      });
    });

    it("stringifies a non-Error failure into the error field", async () => {
      const { recording, context: ctx } = context(
        "GET",
        "/api/list-deployments?repo=octo/todolist"
      );
      await handleListDeployments(
        ctx,
        dependencies({
          deployListCache: {
            get: () => undefined,
            set: () => undefined,
            invalidate: () => undefined,
            generation: () => 0
          },
          ghOrThrow: () => Promise.reject("gh vanished"),
          readInstanceEntry: () => undefined
        })
      );
      expect(JSON.parse(recording.body).error).toBe("gh vanished");
    });
  });

  describe("POST /api/deploy", () => {
    it("hands the raw body and instance id to the admission service and serializes its exact result", async () => {
      const calls: { instanceId: string; body: string }[] = [];
      const { recording, context: ctx } = context(
        "POST",
        "/api/deploy",
        '{"targetRepo":"octo/todolist","environment":"dev"}'
      );

      await handleDeploy(
        ctx,
        dependencies({
          deployRequest: {
            deploy: (input) => {
              calls.push(input);
              return Promise.resolve({
                status: 200,
                body: { ok: true, repairAttempt: 2, repairAttemptCap: 5 }
              });
            }
          }
        })
      );

      // The adapter parses nothing: the body reaches the service byte for byte,
      // so the service owns the single 400 envelope the legacy arm had.
      expect(calls).toEqual([
        {
          instanceId: "panel-a",
          body: '{"targetRepo":"octo/todolist","environment":"dev"}'
        }
      ]);
      expect(recording.status).toBe(200);
      expect(recording.headers).toEqual({
        "Content-Type": "application/json"
      });
      expect(recording.body).toBe(
        '{"ok":true,"repairAttempt":2,"repairAttemptCap":5}'
      );
    });

    it.each([
      [409, { error: "This repair loop has already used its 5 attempts." }],
      [503, { error: "Could not verify whether this environment…" }],
      [400, { error: "targetRepo and environment are required." }]
    ])("passes a %i refusal through unchanged", async (status, body) => {
      const { recording, context: ctx } = context("POST", "/api/deploy", "{}");

      await handleDeploy(
        ctx,
        dependencies({
          deployRequest: { deploy: () => Promise.resolve({ status, body }) }
        })
      );

      expect(recording.status).toBe(status);
      expect(JSON.parse(recording.body)).toEqual(body);
    });

    it("reads an empty body without inventing a default", async () => {
      const bodies: string[] = [];
      const { context: ctx } = context("POST", "/api/deploy", "");

      await handleDeploy(
        ctx,
        dependencies({
          deployRequest: {
            deploy: ({ body }) => {
              bodies.push(body);
              return Promise.resolve({ status: 400, body: { error: "bad" } });
            }
          }
        })
      );

      expect(bodies).toEqual([""]);
    });
  });

  describe("POST /api/deploy-reset", () => {
    it("forwards the requested attempt id to the reset", async () => {
      const state: CanvasState = {};
      const calls: [CanvasState, unknown][] = [];
      const { recording, context: ctx } = context(
        "POST",
        "/api/deploy-reset",
        '{"attemptId":"attempt-1"}'
      );
      await handleDeployReset(
        ctx,
        dependencies({
          readInstanceEntry: () => ({ state }),
          resetDeploymentViewState: (target, attemptId) =>
            calls.push([target, attemptId])
        })
      );

      expect(calls).toEqual([[state, "attempt-1"]]);
      expect(recording.status).toBe(200);
      expect(recording.headers).toEqual({
        "Content-Type": "application/json"
      });
      expect(recording.body).toBe('{"ok":true}');
    });

    it("treats an empty body as an unconditional reset", async () => {
      const calls: unknown[] = [];
      const { recording, context: ctx } = context(
        "POST",
        "/api/deploy-reset",
        ""
      );
      await handleDeployReset(
        ctx,
        dependencies({
          readInstanceEntry: () => ({ state: {} }),
          resetDeploymentViewState: (_state, attemptId) => calls.push(attemptId)
        })
      );

      expect(calls).toEqual([undefined]);
      expect(recording.status).toBe(200);
    });

    it.each([["null"], ["7"], ['["attempt-1"]']])(
      "flattens the non-object JSON body %s to no attempt id",
      async (body) => {
        const calls: unknown[] = [];
        const { recording, context: ctx } = context(
          "POST",
          "/api/deploy-reset",
          body
        );
        await handleDeployReset(
          ctx,
          dependencies({
            readInstanceEntry: () => ({ state: {} }),
            resetDeploymentViewState: (_state, attemptId) =>
              calls.push(attemptId)
          })
        );

        expect(calls).toEqual([undefined]);
        expect(recording.status).toBe(200);
      }
    );

    it("answers 400 for a malformed body and resets nothing", async () => {
      const { recording, context: ctx } = context(
        "POST",
        "/api/deploy-reset",
        "not json"
      );
      await handleDeployReset(
        ctx,
        dependencies({
          readInstanceEntry: () => ({ state: {} }),
          resetDeploymentViewState: () => {
            throw new Error("a malformed body must not reset anything");
          }
        })
      );

      expect(recording.status).toBe(400);
      expect(recording.headers).toEqual({
        "Content-Type": "application/json"
      });
      expect(JSON.parse(recording.body)).toHaveProperty("error");
    });

    it("still answers 200 when the instance entry is already gone", async () => {
      const { recording, context: ctx } = context(
        "POST",
        "/api/deploy-reset",
        '{"attemptId":"attempt-1"}'
      );
      await handleDeployReset(
        ctx,
        dependencies({
          readInstanceEntry: () => undefined,
          resetDeploymentViewState: () => {
            throw new Error("there is no state to reset");
          }
        })
      );

      expect(recording.status).toBe(200);
      expect(recording.body).toBe('{"ok":true}');
    });
  });

  // This is the only destructive route in the family, so the refusal paths are
  // the point: each one must keep its exact status, and must not leave a
  // reservation behind that would deadlock the next attempt.
  describe("POST /api/delete-deployment", () => {
    const target = {
      repo: "octo/todolist",
      environment: "dev",
      application: "todolist"
    };
    const identity = {
      deploymentId: "42",
      runId: 7,
      runAttempt: 1,
      runUrl: "https://github.com/octo/todolist/actions/runs/7",
      provider: "azure"
    };
    const body = {
      ...target,
      deploymentId: identity.deploymentId,
      runUrl: identity.runUrl,
      runAttempt: identity.runAttempt,
      provider: identity.provider,
      deleteLogin: "fixture"
    };
    const confirmed = {
      deploymentId: identity.deploymentId,
      runUrl: identity.runUrl,
      runAttempt: identity.runAttempt,
      provider: identity.provider
    };

    function setup(
      input: {
        status?: string;
        outcome?: "accepted" | "uncertain" | "refused";
        proof?: "clear" | "conflict";
        busy?: boolean;
      } = {}
    ) {
      const invalidate = vi.fn();
      const release = vi.fn();
      const scheduleRelease =
        vi.fn<(release: () => void, delay: number) => void>();
      const executor = {
        resolveDeployment: vi.fn(async () => ({
          ...row("dev", input.status ?? "deployed"),
          ...identity
        })),
        probeConflict: vi.fn<
          Awaited<
            ReturnType<DeploymentsDependencies["bindDelete"]>
          >["probeConflict"]
        >(async () =>
          input.proof === "conflict" ?
            {
              state: "conflict" as const,
              forced: false,
              resourceState: "Updating",
              cleanupInventoryUnavailable: false,
              unrecoverableDeployments: []
            }
          : { state: "clear" as const }
        ),
        readForcedResult: vi.fn(async () => {
          throw new Error("readForcedResult not stubbed");
        }),
        execute: vi.fn(async () =>
          input.outcome && input.outcome !== "accepted" ?
            {
              kind: input.outcome,
              error: "GitHub did not accept a confirmed dispatch",
              correlationId: "dep-fixture",
              dispatchedAt: 12
            }
          : {
              kind: "accepted" as const,
              runId: null,
              correlationId: "dep-fixture",
              dispatchedAt: 12
            }
        ),
        discover: vi.fn(async () => {
          expect(invalidate).toHaveBeenCalledOnce();
          return 8;
        })
      };
      const bindDelete = vi.fn(async () => executor);
      const deployListCache = createEnvironmentListingCache();
      deployListCache.set(target.repo, { at: 0, payload: {} });
      const deps = deleteDependencies({
        bindDelete,
        logError: vi.fn(),
        captureDeletedDeployment: () => invalidate,
        releaseDeploymentMutation: release,
        scheduleDeleteLeaseRelease: scheduleRelease,
        localDeploymentBlocksMutation: () => input.busy ?? false,
        deployListCache
      });
      return {
        executor,
        bindDelete,
        invalidate,
        release,
        scheduleRelease,
        deps,
        deployListCache
      };
    }

    it.each([
      [{ recoveryRunId: 8 }, 503, true],
      [{ action: "inspect" }, 503, true],
      [
        { action: "abandon-unconfirmed", correlationId: "dep-fixture" },
        400,
        false
      ],
      [{ recoveryRunId: 8, repo: "octo/../todo" }, 400, false],
      [{ recoveryRunId: 0 }, 400, false],
      [{ recoveryRunId: 8, deleteLogin: "" }, 400, false]
    ] as const)(
      "does not fall back to deletion after a rejected recovery request (%#)",
      async (recovery, status, bound) => {
        const h = setup();
        const { context: ctx, recording } = context(
          "POST",
          "/api/recover-application-delete",
          JSON.stringify({ ...body, ...recovery })
        );
        await createDeploymentsRoutes(h.deps)[
          "POST /api/recover-application-delete"
        ](ctx);
        expect(recording.status).toBe(status);
        expect(h.bindDelete).toHaveBeenCalledTimes(bound ? 1 : 0);
        expect(h.executor.execute).not.toHaveBeenCalled();
        expect(h.invalidate).not.toHaveBeenCalled();
      }
    );

    it.each([
      [
        "the deployment is gone",
        { gone: true },
        409,
        "The deployment changed. Refresh the listing before trying again."
      ],
      [
        "the run attempt changed",
        { runAttempt: 2 },
        409,
        "The deployment run attempt changed"
      ],
      [
        "the deployment is deploying again",
        { status: "in_progress" },
        409,
        "still being deployed"
      ],
      ["the deployment is unchanged", {}, 200, undefined]
    ] as const)(
      "admits a delete afresh after a finished delete's claim is released when %s",
      async (_case, change, status, refusal) => {
        const h = setup();
        const reconcile = vi.fn(async () => ({
          settled: true,
          message: "The original delete workflow finished."
        }));
        Object.assign(h.executor, { reconcile });
        if ("gone" in change)
          h.executor.resolveDeployment.mockResolvedValue(null as never);
        else
          h.executor.resolveDeployment.mockResolvedValue({
            ...row("dev", "deployed"),
            ...identity,
            ...change
          });
        const { context: ctx, recording } = context(
          "POST",
          "/api/delete-deployment",
          JSON.stringify(body)
        );
        await handleDeleteDeployment(ctx, h.deps);

        expect(reconcile).toHaveBeenCalledExactlyOnceWith(target);
        expect(h.executor.resolveDeployment).toHaveBeenCalledWith(target);
        expect(recording.status).toBe(status);
        if (refusal)
          expect(JSON.parse(recording.body).error).toContain(refusal);
        if (status === 200) {
          expect(h.executor.execute).toHaveBeenCalledOnce();
          // A reconciling binding drops its lease once the dispatch answers.
          expect(h.release).toHaveBeenCalledOnce();
        } else {
          expect(h.executor.execute).not.toHaveBeenCalled();
          expect(h.release).toHaveBeenCalledOnce();
        }
      }
    );

    it("keeps refusing a delete while the earlier one may still run", async () => {
      const h = setup();
      Object.assign(h.executor, {
        reconcile: vi.fn(async () => ({
          settled: false,
          message: "The original delete may still be in progress (c-1)."
        }))
      });
      const { context: ctx, recording } = context(
        "POST",
        "/api/delete-deployment",
        JSON.stringify(body)
      );
      await handleDeleteDeployment(ctx, h.deps);

      expect(recording.status).toBe(409);
      expect(JSON.parse(recording.body)).toEqual({
        error: "The original delete may still be in progress (c-1)."
      });
      expect(h.executor.resolveDeployment).not.toHaveBeenCalled();
      expect(h.executor.execute).not.toHaveBeenCalled();
      expect(h.release).toHaveBeenCalledOnce();
    });

    it("binds the confirmed account and deployment, then evicts matching views before discovering the run", async () => {
      const h = setup();
      const { context: ctx, recording } = context(
        "POST",
        "/api/delete-deployment",
        JSON.stringify(body)
      );
      await handleDeleteDeployment(ctx, h.deps);
      expect(h.bindDelete).toHaveBeenCalledExactlyOnceWith("fixture");
      expect(h.executor.execute).toHaveBeenCalledExactlyOnceWith(
        target,
        identity,
        false,
        confirmed
      );
      expect(h.executor.probeConflict).not.toHaveBeenCalled();
      expect(h.executor.discover).toHaveBeenCalledExactlyOnceWith(
        target,
        "dep-fixture",
        12
      );
      expect(h.deployListCache.get(target.repo)).toBeUndefined();
      expect(h.deployListCache.generation(target.repo)).toBe(1);
      expect(h.release).not.toHaveBeenCalled();
      expect(h.scheduleRelease).toHaveBeenCalledExactlyOnceWith(
        expect.any(Function),
        30000
      );
      h.scheduleRelease.mock.calls[0][0]();
      expect(h.release).toHaveBeenCalledOnce();
      expect(recording.status).toBe(200);
      expect(JSON.parse(recording.body)).toEqual({
        success: true,
        runUrl: "https://github.com/octo/todolist/actions/runs/8",
        forced: false
      });
    });

    it.each([
      [{ deploymentId: "" }, 409],
      [{ runUrl: false }, 400],
      [{ deleteLogin: "" }, 409],
      [{ provider: "" }, 409],
      [{ provider: true }, 400],
      [{ provider: "aws" }, 409],
      [{ deploymentId: "43" }, 409],
      [{ runUrl: "https://github.com/octo/todolist/actions/runs/70" }, 409]
    ])("refuses incomplete or stale approval %j", async (changes, status) => {
      const h = setup();
      const { context: ctx, recording } = context(
        "POST",
        "/api/delete-deployment",
        JSON.stringify({ ...body, ...changes })
      );
      await handleDeleteDeployment(ctx, h.deps);
      expect(recording.status).toBe(status);
      expect(h.executor.execute).not.toHaveBeenCalled();
      expect(h.invalidate).not.toHaveBeenCalled();
    });

    it.each(["uncertain", "refused"] as const)(
      "keeps the existing graph on %s dispatch",
      async (outcome) => {
        const h = setup({ outcome });
        if (outcome === "uncertain")
          h.executor.discover.mockRejectedValueOnce(
            new Error("Lookup unavailable")
          );
        const { context: ctx, recording } = context(
          "POST",
          "/api/delete-deployment",
          JSON.stringify(body)
        );
        await handleDeleteDeployment(ctx, h.deps);
        expect(recording.status).toBe(outcome === "uncertain" ? 504 : 400);
        expect(h.invalidate).not.toHaveBeenCalled();
        expect(h.executor.discover).toHaveBeenCalledTimes(
          outcome === "uncertain" ? 1 : 0
        );
        expect(h.deployListCache.get(target.repo)).toBeDefined();
        expect(h.deployListCache.generation(target.repo)).toBe(0);
        if (outcome === "uncertain") {
          expect(h.release).not.toHaveBeenCalled();
          expect(h.scheduleRelease).toHaveBeenCalledOnce();
          h.scheduleRelease.mock.calls[0][0]();
        } else {
          expect(h.scheduleRelease).not.toHaveBeenCalled();
        }
        expect(h.release).toHaveBeenCalledOnce();
      }
    );

    it("observes the original uncertain dispatch before invalidating the graph", async () => {
      const h = setup({ outcome: "uncertain" });
      h.executor.discover.mockImplementationOnce(async () => {
        expect(h.invalidate).not.toHaveBeenCalled();
        expect(h.deployListCache.get(target.repo)).toBeDefined();
        expect(h.deployListCache.generation(target.repo)).toBe(0);
        return 8;
      });
      const { context: ctx, recording } = context(
        "POST",
        "/api/delete-deployment",
        JSON.stringify(body)
      );
      await handleDeleteDeployment(ctx, h.deps);
      expect(recording.status).toBe(200);
      expect(h.executor.discover).toHaveBeenCalledExactlyOnceWith(
        target,
        "dep-fixture",
        12
      );
      expect(h.executor.execute).toHaveBeenCalledOnce();
      expect(h.invalidate).toHaveBeenCalledOnce();
      expect(h.deployListCache.get(target.repo)).toBeUndefined();
      expect(h.deployListCache.generation(target.repo)).toBe(1);
    });

    it.each(["clear", "conflict"] as const)(
      "forces only when the exact admitted run has evidence: %s",
      async (proof) => {
        const h = setup({ status: "delete-failed", proof });
        const { context: ctx, recording } = context(
          "POST",
          "/api/delete-deployment",
          JSON.stringify({ ...body, force: true })
        );
        await handleDeleteDeployment(ctx, h.deps);
        expect(h.executor.probeConflict).toHaveBeenCalledExactlyOnceWith(
          target,
          identity
        );
        expect(recording.status).toBe(proof === "conflict" ? 200 : 409);
        if (proof === "conflict")
          expect(h.executor.execute).toHaveBeenCalledExactlyOnceWith(
            target,
            identity,
            true,
            confirmed
          );
        else expect(h.executor.execute).not.toHaveBeenCalled();
      }
    );

    it("refuses while a shared deployment mutation is active", async () => {
      const h = setup({ busy: true });
      const { context: ctx, recording } = context(
        "POST",
        "/api/delete-deployment",
        JSON.stringify(body)
      );
      await handleDeleteDeployment(ctx, h.deps);
      expect(recording.status).toBe(409);
      expect(h.bindDelete).not.toHaveBeenCalled();
    });

    it.each([
      ["missing instance", 503, "Canvas server state is unavailable"],
      ["unreadable state", 503, "Could not verify the current deployment"],
      ["deleting", 409, "already being deleted"],
      ["in_progress", 409, "still being deployed"],
      ["no failed delete", 409, "previous delete of this application failed"],
      ["unknown proof", 409, "artifact expired"],
      ["unreadable proof", 503, "artifact read failed"]
    ] as const)("fails closed for %s", async (scenario, status, message) => {
      const h = setup({
        status: scenario.endsWith("proof") ? "delete-failed" : scenario
      });
      if (scenario === "missing instance")
        h.deps.readInstanceEntry = () => undefined;
      if (scenario === "unreadable state")
        h.executor.resolveDeployment.mockRejectedValueOnce(
          new Error("unavailable")
        );
      if (scenario === "unknown proof")
        h.executor.probeConflict.mockResolvedValueOnce({
          state: "unknown",
          detail: "artifact expired"
        });
      if (scenario === "unreadable proof")
        h.executor.probeConflict.mockRejectedValueOnce(
          new Error("artifact read failed")
        );
      const { context: ctx, recording } = context(
        "POST",
        "/api/delete-deployment",
        JSON.stringify({
          ...body,
          force: scenario.endsWith("proof") || scenario === "no failed delete"
        })
      );
      await handleDeleteDeployment(ctx, h.deps);
      expect(recording.status).toBe(status);
      expect(JSON.parse(recording.body)).toEqual({
        error: expect.stringContaining(message)
      });
      expect(h.executor.execute).not.toHaveBeenCalled();
      expect(h.invalidate).not.toHaveBeenCalled();
      expect(h.release).toHaveBeenCalledTimes(
        scenario === "missing instance" ? 0 : 1
      );
    });

    it("preserves accepted dispatch when discovery fails and reports the diagnostic", async () => {
      const h = setup();
      h.executor.discover.mockRejectedValueOnce(new Error("Runs unavailable"));
      const { context: ctx, recording } = context(
        "POST",
        "/api/delete-deployment",
        JSON.stringify(body)
      );
      await handleDeleteDeployment(ctx, h.deps);
      expect(recording.status).toBe(200);
      expect(JSON.parse(recording.body)).toMatchObject({
        success: true,
        runUrl: ""
      });
      expect(h.deps.logError).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("Runs unavailable")
      );
      expect(h.release).not.toHaveBeenCalled();
      expect(h.scheduleRelease).toHaveBeenCalledOnce();
    });
  });

  describe("GET /api/delete-conflict", () => {
    const QUERY =
      "/api/delete-conflict?repo=octo%2Ftodolist&environment=dev&application=todolist";

    it.each([
      ["repo is missing", "/api/delete-conflict?environment=dev&application=a"],
      [
        "environment is missing",
        "/api/delete-conflict?repo=octo%2Ftodolist&application=a"
      ],
      [
        "application is missing",
        "/api/delete-conflict?repo=octo%2Ftodolist&environment=dev"
      ],
      [
        "repo is not a valid slug",
        "/api/delete-conflict?repo=invalid&environment=dev&application=a"
      ]
    ])("refuses the probe when %s", async (_case, url) => {
      const { recording, context: ctx } = context("GET", url);
      await handleDeleteConflict(
        ctx,
        dependencies({
          probeDeleteConflict: () => {
            throw new Error("must refuse before probing");
          }
        })
      );

      expect(recording.status).toBe(400);
      expect(JSON.parse(recording.body)).toEqual({
        error: "A valid repo, environment, and application are required."
      });
    });

    it("reports a stranded-resource conflict and never caches the answer", async () => {
      const probed: unknown[] = [];
      const { recording, context: ctx } = context("GET", QUERY);
      await handleDeleteConflict(
        ctx,
        dependencies({
          probeDeleteConflict: (request) => {
            probed.push(request);
            return Promise.resolve({
              state: "conflict",
              resourceState: "Updating",
              cleanupInventoryUnavailable: false,
              unrecoverableDeployments: [],
              forced: false
            });
          }
        })
      );

      expect(recording.status).toBe(200);
      expect(recording.headers).toEqual(JSON_HEADERS);
      expect(JSON.parse(recording.body)).toEqual({
        conflict: true,
        resourceState: "Updating",
        cleanupInventoryUnavailable: false,
        unrecoverableDeployments: [],
        forced: false,
        detail: ""
      });
      expect(probed).toEqual([
        { repo: "octo/todolist", environment: "dev", application: "todolist" }
      ]);
    });

    it("reports that the stranded delete had already been forced", async () => {
      const { recording, context: ctx } = context("GET", QUERY);
      await handleDeleteConflict(
        ctx,
        dependencies({
          probeDeleteConflict: () =>
            Promise.resolve({
              state: "conflict",
              resourceState: "Deleting",
              cleanupInventoryUnavailable: false,
              unrecoverableDeployments: [],
              forced: true
            })
        })
      );

      expect(JSON.parse(recording.body)).toEqual({
        conflict: true,
        resourceState: "Deleting",
        cleanupInventoryUnavailable: false,
        unrecoverableDeployments: [],
        forced: true,
        detail: ""
      });
    });

    it("reports no conflict when the probe is clear", async () => {
      const { recording, context: ctx } = context("GET", QUERY);
      await handleDeleteConflict(
        ctx,
        dependencies({
          probeDeleteConflict: () => Promise.resolve({ state: "clear" })
        })
      );

      expect(recording.status).toBe(200);
      expect(JSON.parse(recording.body)).toEqual({
        conflict: false,
        resourceState: "",
        cleanupInventoryUnavailable: false,
        unrecoverableDeployments: [],
        forced: false,
        detail: ""
      });
    });

    it("passes an inconclusive probe through as no conflict with its reason", async () => {
      const { recording, context: ctx } = context("GET", QUERY);
      await handleDeleteConflict(
        ctx,
        dependencies({
          probeDeleteConflict: () =>
            Promise.resolve({ state: "unknown", detail: "artifact expired." })
        })
      );

      expect(JSON.parse(recording.body)).toEqual({
        conflict: false,
        resourceState: "",
        cleanupInventoryUnavailable: false,
        unrecoverableDeployments: [],
        forced: false,
        detail: "artifact expired."
      });
    });

    // The probe runs on a delete click, so a thrown port must never be what the
    // user sees instead of the ordinary delete confirmation.
    it("reports no conflict when the probe itself throws", async () => {
      const { recording, context: ctx } = context("GET", QUERY);
      await handleDeleteConflict(
        ctx,
        dependencies({
          probeDeleteConflict: () => Promise.reject(new Error("gh exploded"))
        })
      );

      expect(recording.status).toBe(200);
      expect(JSON.parse(recording.body)).toEqual({
        conflict: false,
        resourceState: "",
        cleanupInventoryUnavailable: false,
        unrecoverableDeployments: [],
        forced: false,
        detail: "gh exploded"
      });
    });

    it("names the deployments a failed recipe deployment's cleanup inventory blocks", async () => {
      const deployment =
        "/planes/radius/local/resourceGroups/default/providers/Microsoft.Resources/deployments/recipe1";
      const { recording, context: ctx } = context("GET", QUERY);
      await handleDeleteConflict(
        ctx,
        dependencies({
          probeDeleteConflict: () =>
            Promise.resolve({
              state: "conflict",
              resourceState: "",
              cleanupInventoryUnavailable: true,
              unrecoverableDeployments: [deployment],
              forced: false
            })
        })
      );

      expect(JSON.parse(recording.body)).toEqual({
        conflict: true,
        resourceState: "",
        cleanupInventoryUnavailable: true,
        unrecoverableDeployments: [deployment],
        forced: false,
        detail: ""
      });
    });
  });

  describe("GET /api/forced-delete-result", () => {
    const RUN_URL = "https://github.com/octo/todolist/actions/runs/9";
    const RESULT_QUERY = `/api/forced-delete-result?repo=octo%2Ftodolist&application=todolist&runUrl=${encodeURIComponent(RUN_URL)}`;
    const skipped =
      "/planes/radius/local/resourceGroups/default/providers/Microsoft.Resources/deployments/recipe1";

    it.each([
      ["repo is missing", "/api/forced-delete-result?application=a&runUrl=u"],
      [
        "application is missing",
        "/api/forced-delete-result?repo=octo%2Ftodolist&runUrl=u"
      ],
      [
        "run URL is missing",
        "/api/forced-delete-result?repo=octo%2Ftodolist&application=a"
      ],
      [
        "repo is invalid",
        "/api/forced-delete-result?repo=bad&application=a&runUrl=u"
      ]
    ])("refuses the read when %s", async (_case, url) => {
      const { recording, context: ctx } = context("GET", url);
      await handleForcedDeleteResult(
        ctx,
        dependencies({
          readForcedDeleteResult: () => {
            throw new Error("must refuse before reading");
          }
        })
      );

      expect(recording.status).toBe(400);
      expect(JSON.parse(recording.body)).toEqual({
        error: "A valid repo, application, and run URL are required."
      });
    });

    it("reports the skipped deployments with the account that started the delete", async () => {
      const reads: unknown[] = [];
      const logins: string[] = [];
      const { recording, context: ctx } = context(
        "GET",
        `${RESULT_QUERY}&deleteLogin=octocat`
      );
      const deps = dependencies({
        readForcedDeleteResult: (target) => {
          reads.push(target);
          return Promise.resolve({
            state: "read",
            skippedDeployments: [skipped],
            skippedListIncomplete: true
          });
        }
      });
      const bind = deps.bindDelete;
      await handleForcedDeleteResult(ctx, {
        ...deps,
        bindDelete: (login) => {
          logins.push(login);
          return bind(login);
        }
      });

      expect(recording.status).toBe(200);
      expect(recording.headers).toEqual(JSON_HEADERS);
      expect(JSON.parse(recording.body)).toEqual({
        read: true,
        skippedDeployments: [skipped],
        skippedListIncomplete: true,
        detail: ""
      });
      expect(reads).toEqual([
        { repo: "octo/todolist", application: "todolist", runUrl: RUN_URL }
      ]);
      expect(logins).toEqual(["octocat"]);
    });

    it.each([
      [
        "an unreadable result",
        () =>
          Promise.resolve({ state: "unknown" as const, detail: "expired." }),
        "expired."
      ],
      [
        "a failed read",
        () => Promise.reject(new Error("gh exploded")),
        "gh exploded"
      ]
    ])("passes %s through as nothing read", async (_case, read, detail) => {
      const { recording, context: ctx } = context("GET", RESULT_QUERY);
      await handleForcedDeleteResult(
        ctx,
        dependencies({
          readDeleteLogin: async () => "fixture",
          readForcedDeleteResult: read
        })
      );

      expect(recording.status).toBe(200);
      expect(JSON.parse(recording.body)).toEqual({
        read: false,
        skippedDeployments: [],
        skippedListIncomplete: false,
        detail
      });
    });
  });

  describe("POST /api/abandon-deployment", () => {
    it("rejects malformed JSON without acquiring a lease", async () => {
      const { recording, context: ctx } = context(
        "POST",
        "/api/abandon-deployment",
        "{"
      );
      await handleAbandonDeployment(
        ctx,
        dependencies({
          abandonment: {
            abandon: () => {
              throw new Error("must not delegate malformed input");
            }
          }
        })
      );

      expect(recording.status).toBe(400);
      expect(JSON.parse(recording.body)).toHaveProperty("error");
    });

    it("delegates parsed input and serializes the service result", async () => {
      const calls: unknown[] = [];
      const { recording, context: ctx } = context(
        "POST",
        "/api/abandon-deployment",
        '{"repo":"octo/todolist","environment":"dev","application":"todolist"}'
      );
      await handleAbandonDeployment(
        ctx,
        dependencies({
          abandonment: {
            abandon: (input) => {
              calls.push(input);
              return Promise.resolve({
                status: 200,
                body: { outcome: "abandoned" }
              });
            }
          }
        })
      );

      expect(calls).toEqual([
        {
          instanceId: "panel-a",
          payload: {
            repo: "octo/todolist",
            environment: "dev",
            application: "todolist"
          }
        }
      ]);
      expect(recording.status).toBe(200);
      expect(JSON.parse(recording.body)).toEqual({
        outcome: "abandoned"
      });
    });

    it("delegates an empty body as an empty request object", async () => {
      const calls: unknown[] = [];
      const { recording, context: ctx } = context(
        "POST",
        "/api/abandon-deployment"
      );
      await handleAbandonDeployment(
        ctx,
        dependencies({
          abandonment: {
            abandon: (input) => {
              calls.push(input);
              return Promise.resolve({
                status: 400,
                body: { error: "missing identity" }
              });
            }
          }
        })
      );

      expect(calls).toEqual([
        {
          instanceId: "panel-a",
          payload: {}
        }
      ]);
      expect(recording.status).toBe(400);
    });
  });
});

describe("POST /api/deploy/repair-aws-trust", () => {
  it.each([
    ["no body", ""],
    ["text that is not JSON", "not json"],
    ["no generation", "{}"],
    ["a fractional generation", '{"generation":1.5}'],
    ["a string generation", '{"generation":"4"}'],
    ["a JSON array", "[4]"],
    ["JSON null", "null"]
  ])(
    "answers 400 for a body with %s, without asking the repair service",
    async (_label, body) => {
      const calls: unknown[] = [];
      const routes = createDeploymentsRoutes(
        dependencies({
          awsTrustRepair: {
            repair: async (input) => {
              calls.push(input);
              return { status: 200, body: {} };
            }
          }
        })
      );
      const { context: ctx, recording } = context(
        "POST",
        "/api/deploy/repair-aws-trust",
        body
      );

      await routes["POST /api/deploy/repair-aws-trust"](ctx);

      expect(recording.status).toBe(400);
      expect(JSON.parse(recording.body)).toEqual({
        code: "repair-request-invalid",
        error:
          "Repair needs the deploy the panel shows, as an integer generation. Reload the page and try again."
      });
      expect(calls).toEqual([]);
    }
  );

  it("drains the body and answers with the repair service's result", async () => {
    const calls: unknown[] = [];
    const routes = createDeploymentsRoutes(
      dependencies({
        awsTrustRepair: {
          repair: async (input) => {
            calls.push(input);
            return { status: 409, body: { code: "aws-lock-busy" } };
          }
        }
      })
    );
    const { context: ctx, recording } = context(
      "POST",
      "/api/deploy/repair-aws-trust",
      '{"repo":"ignored/repo","generation":4}'
    );

    await routes["POST /api/deploy/repair-aws-trust"](ctx);

    // Only the deploy the panel showed is read; the repository is ignored.
    expect(calls).toEqual([{ instanceId: "panel-a", generation: 4 }]);
    expect(recording.status).toBe(409);
    expect(JSON.parse(recording.body)).toEqual({ code: "aws-lock-busy" });
  });
});

describe("/api/deploy/copilot", () => {
  it("reads the named target's deploy without caching", async () => {
    const calls: unknown[] = [];
    const routes = createDeploymentsRoutes(
      dependencies({
        deployCopilot: {
          status: (input) => {
            calls.push(input);
            return { status: 200, body: { generation: 3, status: "failed" } };
          },
          publish: () => {
            throw new Error("deployCopilot.publish not stubbed");
          }
        }
      })
    );
    const { context: ctx, recording } = context(
      "GET",
      "/api/deploy/copilot?repo=octo%2Ftodolist&environment=dev&branch=feature"
    );

    await routes["GET /api/deploy/copilot"](ctx);

    expect(calls).toEqual([
      { repo: "octo/todolist", environment: "dev", branch: "feature" }
    ]);
    expect(recording.status).toBe(200);
    expect(recording.headers).toMatchObject(JSON_HEADERS);
    expect(JSON.parse(recording.body)).toEqual({
      generation: 3,
      status: "failed"
    });
  });

  it("passes empty values for a request that names no target", async () => {
    const calls: unknown[] = [];
    const routes = createDeploymentsRoutes(
      dependencies({
        deployCopilot: {
          status: (input) => {
            calls.push(input);
            return { status: 400, body: { error: "bad" } };
          },
          publish: () => {
            throw new Error("deployCopilot.publish not stubbed");
          }
        }
      })
    );
    const { context: ctx, recording } = context("GET", "/api/deploy/copilot");

    await routes["GET /api/deploy/copilot"](ctx);

    expect(calls).toEqual([{ repo: "", environment: "", branch: "" }]);
    expect(recording.status).toBe(400);
  });

  it.each([
    ["no body", ""],
    ["text that is not JSON", "not json"],
    ["no generation", "{}"],
    ["a fractional generation", '{"generation":1.5}'],
    ["a string generation", '{"generation":"4"}'],
    ["JSON null", "null"]
  ])(
    "answers 400 for a hand-off with %s, without asking Copilot",
    async (_label, body) => {
      const calls: unknown[] = [];
      const routes = createDeploymentsRoutes(
        dependencies({
          deployCopilot: {
            status: () => {
              throw new Error("deployCopilot.status not stubbed");
            },
            publish: async (input) => {
              calls.push(input);
              return { status: 200, body: {} };
            }
          }
        })
      );
      const { context: ctx, recording } = context(
        "POST",
        "/api/deploy/copilot",
        body
      );

      await routes["POST /api/deploy/copilot"](ctx);

      expect(recording.status).toBe(400);
      expect(JSON.parse(recording.body)).toEqual({
        error:
          "Push and deploy needs the deploy the panel shows, as an integer generation. Reload the page and try again."
      });
      expect(calls).toEqual([]);
    }
  );

  it("hands only the panel's generation to the service and returns its result", async () => {
    const calls: unknown[] = [];
    const routes = createDeploymentsRoutes(
      dependencies({
        deployCopilot: {
          status: () => {
            throw new Error("deployCopilot.status not stubbed");
          },
          publish: async (input) => {
            calls.push(input);
            return { status: 200, body: { ok: true, since: 4 } };
          }
        }
      })
    );
    const { context: ctx, recording } = context(
      "POST",
      "/api/deploy/copilot",
      '{"branch":"ignored","generation":4}'
    );

    await routes["POST /api/deploy/copilot"](ctx);

    expect(calls).toEqual([{ instanceId: "panel-a", generation: 4 }]);
    expect(recording.status).toBe(200);
    expect(JSON.parse(recording.body)).toEqual({ ok: true, since: 4 });
  });
});
