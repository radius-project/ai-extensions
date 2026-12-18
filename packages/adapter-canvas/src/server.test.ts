import { createEnvironmentOperationExecution } from "./runtime/environment-operation-execution.js";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, afterEach, vi } from "vitest";
import {
  remediationView,
  DEPLOY_RAD_COMMANDS_STEP as CORE_DEPLOY_RAD_COMMANDS_STEP
} from "@radius-project/core";
import {
  activeDeploymentMutation,
  addGraphProgress,
  beginPlannedGraphRequest,
  beginDeployAttempt,
  azureCredentialIdValidationError,
  azureLoginRequiredResponse,
  buildAzureCliAssistPrompt,
  azureCliAssistDisplayPrompt,
  azureCliAssistMessage,
  createInstanceRequestCoordinator,
  canReuseModeledGraph,
  DEPLOY_RAD_COMMANDS_STEP,
  DEPLOYMENT_MUTATION_LEASE_MS,
  deployHandoffStatus,
  DEPLOY_HANDOFF_MAX_ATTEMPTS,
  DEPLOY_HANDOFF_RETRY_DELAY_MS,
  graphDefinitionHash,
  isCrossSiteMutation,
  isCliCommandMissing,
  isCurrentSourceRefToken,
  isCurrentPlannedGraphRequest,
  invokeSessionPrompt,
  localDeploymentBlocksMutation,
  resetListingCaches,
  resetDeploymentViewState,
  releaseDeploymentMutation,
  reserveDeploymentMutation,
  resolveDeploymentEnvironment,
  resolveDeployStatus,
  resolveDeployRepairLoop,
  setDeployRepairHandoff,
  triggerDeployRepairHandoff,
  setDeployFailureNotice,
  setSessionPromptHandler,
  triggerDeployFailureNotice,
  classifyDeployDispatchFailure,
  DEPLOY_BRANCH_NOT_PUSHED_KIND,
  DEPLOY_OIDC_SUBJECT_CASE_MISMATCH_KIND,
  DEPLOY_CLOUD_AUTH_DRIFT_KIND,
  DEPLOY_RUN_UNCONFIRMED_KIND,
  workspaceModelRevision
} from "./server.js";
import { createEnvironmentExecutionOwner } from "./runtime/environment-execution-owner.js";
import { createEnvironmentAccountContext } from "./runtime/environment-account-context.js";
import { DEPLOY_REPAIR_ATTEMPT_CAP } from "@radius-project/core";
import {
  createOperation,
  setStageState,
  buildDeleteStages,
  operations,
  STAGE_DELETE_CREDENTIAL,
  STAGE_DELETE_GITHUB_ENV,
  STAGE_DELETE_RADIUS_ENV,
  STAGE_DELETE_STATE_PACKAGE
} from "./operations.js";
import type { CanvasState } from "./shared.js";
import type {
  DeployRepairHandoffInput,
  DeployFailureNoticeInput
} from "./server.js";

describe("DEPLOY_RAD_COMMANDS_STEP", () => {
  it("matches the step name in the upstream run-rad-commands action", () => {
    // The deploy monitor gates all of its in-flight handling on finding a step
    // with this name. It previously read "Deploy Application", which exists
    // nowhere in radius-project/ai-extensions, so that entire code path never ran on
    // a real deploy. Pin the value so the same silent break cannot recur.
    expect(DEPLOY_RAD_COMMANDS_STEP).toBe("Run rad commands");
    expect(DEPLOY_RAD_COMMANDS_STEP).toBe(CORE_DEPLOY_RAD_COMMANDS_STEP);
  });

  describe("resetListingCaches", () => {
    it("clears environment and deployment listing entries", () => {
      const environments = new Map([["octo/app", { environments: ["dev"] }]]);
      const deployments = new Map([["octo/app", { deployments: ["run-1"] }]]);

      resetListingCaches(environments, deployments);

      expect(environments.get("octo/app")).toBeUndefined();
      expect(deployments.get("octo/app")).toBeUndefined();
    });
  });
});

// The real call order for one delete: the pre-delete identity read, the
// listing pages when a 404 or a lost answer has to be proven, and the
// confirming reread. Scripting them by role keeps each test saying which
// answer it is exercising.

// The Service Principal delete reads Entra's own object id back first and
// requires it to match the ledger, so a principal recreated for the same
// application is never what gets removed.

// Every name-addressed Azure delete first reads the resource's own id back and
// requires it to match the ledger. The fakes answer that read the way Azure
// would for a resource this attempt still owns.

describe("resolveDeployStatus", () => {
  it("returns success when the run concluded with success", () => {
    expect(
      resolveDeployStatus({
        runConclusion: "success",
        runStatus: "completed",
        state: "pending"
      })
    ).toBe("success");
  });

  describe("modeled graph refresh cache", () => {
    it("hashes the application definition deterministically", () => {
      expect(
        graphDefinitionHash(
          "resource app 'Radius.Core/applications@2023-10-01-preview' = {}"
        )
      ).toBe(
        graphDefinitionHash(
          "resource app 'Radius.Core/applications@2023-10-01-preview' = {}"
        )
      );
      expect(graphDefinitionHash("one")).not.toBe(graphDefinitionHash("two"));
      expect(graphDefinitionHash("app", "config-one")).not.toBe(
        graphDefinitionHash("app", "config-two")
      );
    });

    describe("graph diff request identity", () => {
      it("accepts results only for the current diff context", () => {
        const state = {
          sourceRefContexts: {
            diff: { token: "diff|octo/app|main...new" }
          }
        };
        expect(
          isCurrentSourceRefToken(state, "diff", "diff|octo/app|main...new")
        ).toBe(true);
        expect(
          isCurrentSourceRefToken(state, "diff", "diff|octo/app|main...old")
        ).toBe(false);
        expect(isCurrentSourceRefToken(state, "diff", null)).toBe(false);
      });
    });

    it("reuses resources only for the same repo, branch, and definition", () => {
      const hash = graphDefinitionHash("app");
      const state = {
        graphLoaded: true,
        graphTargetRepo: "octo/app",
        graphBranch: "main",
        graphDefinitionHash: hash,
        graphResources: []
      };
      expect(canReuseModeledGraph(state, "octo/app", "main", hash)).toBe(true);
      expect(canReuseModeledGraph(state, "octo/app", "feature", hash)).toBe(
        false
      );
      expect(
        canReuseModeledGraph(
          state,
          "octo/app",
          "main",
          graphDefinitionHash("changed")
        )
      ).toBe(false);
    });
  });

  it("returns pending when the run is still in progress (no conclusion yet)", () => {
    expect(
      resolveDeployStatus({
        runConclusion: "",
        runStatus: "in_progress",
        state: "pending"
      })
    ).toBe("pending");
    expect(
      resolveDeployStatus({
        runConclusion: "",
        runStatus: "queued",
        state: "pending"
      })
    ).toBe("pending");
  });

  it("returns failed for any non-success conclusion", () => {
    for (const conclusion of [
      "failure",
      "cancelled",
      "timed_out",
      "action_required",
      "skipped"
    ]) {
      expect(
        resolveDeployStatus({
          runConclusion: conclusion,
          runStatus: "completed",
          state: "pending"
        }),
        conclusion
      ).toBe("failed");
    }
  });

  it("falls back to the deployment-status state when no linked run is available", () => {
    expect(
      resolveDeployStatus({
        runConclusion: "",
        runStatus: "",
        state: "success"
      })
    ).toBe("success");
    expect(
      resolveDeployStatus({
        runConclusion: "",
        runStatus: "",
        state: "failure"
      })
    ).toBe("failed");
    expect(
      resolveDeployStatus({ runConclusion: "", runStatus: "", state: "error" })
    ).toBe("failed");
    expect(
      resolveDeployStatus({
        runConclusion: "",
        runStatus: "",
        state: "pending"
      })
    ).toBe("pending");
    expect(
      resolveDeployStatus({
        runConclusion: "",
        runStatus: "",
        state: "in_progress"
      })
    ).toBe("pending");
  });
});

describe("workspaceModelRevision", () => {
  it("reports the workspace model, a refused model, and no model as distinct revisions", async () => {
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), "radius-revision-"));
    const workspace = path.join(parent, "workspace");
    const model = path.join(workspace, ".radius", "app.bicep");
    const outside = path.join(parent, "outside.bicep");
    const state: CanvasState = {
      workspacePath: workspace,
      workspaceRepo: "owner/repo",
      workspaceBranch: "main",
      graphFromWorkspace: true,
      graphTargetRepo: "owner/repo",
      graphBranch: "main"
    };
    try {
      await fs.mkdir(path.dirname(model), { recursive: true });
      await fs.writeFile(model, "extension radius");
      await fs.writeFile(outside, "outside model");
      expect(await workspaceModelRevision(state)).toBe(
        graphDefinitionHash("extension radius", "")
      );

      await fs.rm(model);
      await fs.symlink(outside, model, "file");
      const refused = await workspaceModelRevision(state);
      expect(refused).toMatch(/^[0-9a-f]{64}$/);
      expect(refused).not.toBe(graphDefinitionHash("outside model", ""));
      // Edits to the outside file are invisible: Radius never reads it.
      await fs.writeFile(outside, "edited outside model");
      expect(await workspaceModelRevision(state)).toBe(refused);

      // A link that no longer resolves is refused too, not replaced by the
      // root model.
      await fs.writeFile(path.join(workspace, "app.bicep"), "root model");
      await fs.rm(outside);
      const dangling = await workspaceModelRevision(state);
      expect(dangling).toMatch(/^[0-9a-f]{64}$/);
      expect(dangling).not.toBe(graphDefinitionHash("root model", ""));

      await fs.rm(model);
      expect(await workspaceModelRevision(state)).toBe(
        graphDefinitionHash("root model", "")
      );
      await fs.rm(path.join(workspace, "app.bicep"));
      expect(await workspaceModelRevision(state)).toBeNull();
    } finally {
      await fs.rm(parent, { recursive: true, force: true });
    }
  });

  it.each([
    ["no instance state", undefined],
    ["a remote graph", { graphTargetRepo: "owner/repo", graphBranch: "main" }],
    ["no graph repository", { graphFromWorkspace: true, graphBranch: "main" }],
    ["no graph branch", { graphFromWorkspace: true, graphTargetRepo: "o/r" }]
  ])("reports no revision for %s", async (_label, state) => {
    expect(await workspaceModelRevision(state)).toBeNull();
  });
});

describe("addGraphProgress", () => {
  it("accepts progress only from the current graph generation", () => {
    const state: CanvasState = {
      graphBuildGeneration: 2,
      graphProgressRecords: {
        graph: {
          graphBuildEvents: [
            {
              sequence: 1,
              stage: "checking_model",
              state: "running",
              detail: "current"
            }
          ],
          graphProgressGeneration: 1,
          graphProgressStartedAtMs: 0,
          graphProgressActive: true,
          graphProgressView: "graph",
          graphProgressKey: "octo/app",
          graphProgressOwner: 1,
          graphProgressAwaitingModel: false
        }
      }
    };

    expect(
      addGraphProgress(state, 1, "graph", {
        stage: "building_graph",
        state: "running",
        detail: "stale"
      })
    ).toBe(false);
    expect(
      addGraphProgress(state, 2, "graph", {
        stage: "building_graph",
        state: "running",
        detail: "latest"
      })
    ).toBe(true);
    expect(state.graphProgressRecords?.graph?.graphBuildEvents).toEqual([
      {
        sequence: 1,
        stage: "checking_model",
        state: "running",
        detail: "current"
      },
      {
        sequence: 2,
        stage: "building_graph",
        state: "running",
        detail: "latest"
      }
    ]);
  });
});

describe("isCrossSiteMutation", () => {
  // Read-only methods always pass, regardless of the header.
  it("allows GET/HEAD from any site", () => {
    for (const site of [
      "cross-site",
      "same-site",
      "same-origin",
      "none",
      "",
      undefined
    ]) {
      expect(isCrossSiteMutation("GET", site), "GET " + site).toBe(false);
      expect(isCrossSiteMutation("HEAD", site), "HEAD " + site).toBe(false);
    }
  });

  // The extension's own page (same-origin) and user navigations (none) pass.
  it("allows same-origin and none state-changing requests", () => {
    expect(isCrossSiteMutation("POST", "same-origin")).toBe(false);
    expect(isCrossSiteMutation("POST", "none")).toBe(false);
    expect(isCrossSiteMutation("DELETE", "same-origin")).toBe(false);
  });

  // The attack: a browser page on another site issuing a simple POST.
  it("rejects cross-site and same-site state-changing requests", () => {
    expect(isCrossSiteMutation("POST", "cross-site")).toBe(true);
    expect(isCrossSiteMutation("POST", "same-site")).toBe(true);
    expect(isCrossSiteMutation("PUT", "cross-site")).toBe(true);
    expect(isCrossSiteMutation("PATCH", "same-site")).toBe(true);
    expect(isCrossSiteMutation("DELETE", "cross-site")).toBe(true);
  });

  // Non-browser callers (extension host, curl) never send the header — allow.
  it("allows state-changing requests with no Sec-Fetch-Site header", () => {
    expect(isCrossSiteMutation("POST", undefined)).toBe(false);
    expect(isCrossSiteMutation("POST", null)).toBe(false);
    expect(isCrossSiteMutation("POST", "")).toBe(false);
  });

  // Header parsing is case-insensitive, trimmed, and array-tolerant.
  it("normalizes header value casing, whitespace, and array form", () => {
    expect(isCrossSiteMutation("post", "  Cross-Site  ")).toBe(true);
    expect(isCrossSiteMutation("POST", ["cross-site"])).toBe(true);
    expect(isCrossSiteMutation("POST", ["same-origin"])).toBe(false);
    expect(isCrossSiteMutation("POST", "SAME-ORIGIN")).toBe(false);
  });
});

describe("deployment mutation reservations", () => {
  it("allows one mutation at a time and releases its owner", () => {
    const state: CanvasState = {};
    const deploy = reserveDeploymentMutation(state, {
      repo: "octo/app",
      environment: "prod",
      kind: "deploy"
    });

    expect(deploy).not.toBeNull();
    if (!deploy) throw new Error("expected deployment reservation");
    expect(
      reserveDeploymentMutation(state, {
        repo: "octo/app",
        environment: "prod",
        kind: "delete"
      })
    ).toBeNull();

    releaseDeploymentMutation(state, deploy);
    expect(state.deploymentMutation).toBeUndefined();
  });

  it("does not let a stale completion release a newer mutation", () => {
    const stale = {
      repo: "octo/app",
      environment: "prod",
      kind: "deploy" as const,
      expiresAt: 100
    };
    const current = {
      repo: "octo/app",
      environment: "prod",
      kind: "delete" as const,
      expiresAt: 200
    };
    const state: CanvasState = { deploymentMutation: current };

    releaseDeploymentMutation(state, stale);

    expect(state.deploymentMutation).toBe(current);
  });

  it("expires abandoned reservations and lets a later operation recover", () => {
    const state: CanvasState = {};
    const abandoned = reserveDeploymentMutation(
      state,
      {
        repo: "octo/app",
        environment: "prod",
        kind: "deploy"
      },
      100
    );
    expect(abandoned?.expiresAt).toBe(100 + DEPLOYMENT_MUTATION_LEASE_MS);
    expect(
      activeDeploymentMutation(state, 100 + DEPLOYMENT_MUTATION_LEASE_MS - 1)
    ).toBe(abandoned);

    const recovered = reserveDeploymentMutation(
      state,
      {
        repo: "octo/app",
        environment: "staging",
        kind: "deploy"
      },
      100 + DEPLOYMENT_MUTATION_LEASE_MS
    );

    expect(recovered).not.toBeNull();
    expect(state.deploymentMutation).toBe(recovered);
  });
});

describe("deployment mutation recovery", () => {
  it("bounds stale local in-progress state but preserves fresh and legacy state", () => {
    expect(
      localDeploymentBlocksMutation(
        { deployStatus: "in_progress", deployStartedAt: 100 },
        100 + DEPLOYMENT_MUTATION_LEASE_MS - 1
      )
    ).toBe(true);
    expect(
      localDeploymentBlocksMutation(
        { deployStatus: "in_progress", deployStartedAt: 100 },
        100 + DEPLOYMENT_MUTATION_LEASE_MS
      )
    ).toBe(false);
    expect(
      localDeploymentBlocksMutation({ deployStatus: "in_progress" }, 100)
    ).toBe(true);
    expect(
      localDeploymentBlocksMutation({ deployStatus: "success" }, 100)
    ).toBe(false);
  });

  it("restores the state-backed environment fallback for existing callers", () => {
    expect(resolveDeploymentEnvironment({ envName: "prod" }, undefined)).toBe(
      "prod"
    );
    expect(resolveDeploymentEnvironment({ envName: "prod" }, "staging")).toBe(
      "staging"
    );
    expect(resolveDeploymentEnvironment({}, undefined)).toBe("");
  });

  it("clears both the result and any abandoned reservation on reset", () => {
    const state: CanvasState = {
      deployResult: { message: "done" },
      deployAttempt: { id: "attempt-1" },
      deploymentMutation: {
        repo: "octo/app",
        environment: "prod",
        kind: "deploy",
        expiresAt: 1000,
        attemptId: "attempt-1"
      }
    };

    resetDeploymentViewState(state, "attempt-1", 100);

    expect(state.deployResult).toBeUndefined();
    expect(state.deploymentMutation).toBeUndefined();
  });

  it("does not let an old result page reset a newer reservation", () => {
    const current = {
      repo: "octo/app",
      environment: "staging",
      kind: "deploy" as const,
      expiresAt: 1000,
      attemptId: "attempt-2"
    };
    const state: CanvasState = {
      deployResult: { message: "new result" },
      deployAttempt: { id: "attempt-2" },
      deploymentMutation: current
    };

    resetDeploymentViewState(state, "attempt-1", 100);

    expect(state.deployResult).toEqual({ message: "new result" });
    expect(state.deploymentMutation).toBe(current);
  });

  it("clears an expired reservation even without an attempt match", () => {
    const state: CanvasState = {
      deploymentMutation: {
        repo: "octo/app",
        environment: "prod",
        kind: "deploy",
        expiresAt: 100
      }
    };

    resetDeploymentViewState(state, undefined, 100);

    expect(state.deploymentMutation).toBeUndefined();
  });
});

describe("planned graph request generations", () => {
  it("clears stale resources and lets only the latest request commit", () => {
    const state: CanvasState = { plannedResources: [{ name: "old" }] };

    const first = beginPlannedGraphRequest(state);
    const second = beginPlannedGraphRequest(state);

    expect(state.plannedResources).toBeNull();
    expect(isCurrentPlannedGraphRequest(state, first)).toBe(false);
    expect(isCurrentPlannedGraphRequest(state, second)).toBe(true);
  });
});

describe("triggerDeployRepairHandoff", () => {
  afterEach(() => {
    setDeployRepairHandoff(null);
  });

  function failedEntry(overrides: Partial<CanvasState> = {}) {
    return {
      state: {
        deployStatus: "failed",
        deployingRepo: "octo/app",
        deployingBranch: "feat",
        deployError: "BCP037: unknown property",
        deployRunUrl: "https://github.com/octo/app/actions/runs/42",
        deployAttempt: { id: "attempt-A" },
        ...overrides
      } satisfies CanvasState
    };
  }

  it("hands the failure to the agent with the repo, branch, error, run URL, and instance", () => {
    const calls: DeployRepairHandoffInput[] = [];
    setDeployRepairHandoff((payload) => {
      calls.push(payload);
    });
    expect(triggerDeployRepairHandoff(failedEntry(), "radius-panel")).toBe(
      true
    );
    // attemptId is what binds the repair loop to this deploy attempt.
    expect(calls).toEqual([
      {
        repo: "octo/app",
        branch: "feat",
        error: "BCP037: unknown property",
        deployRunUrl: "https://github.com/octo/app/actions/runs/42",
        attemptId: "attempt-A",
        instanceId: "radius-panel"
      }
    ]);
  });

  it("fires only once so the agent's own redeploys can't double-drive the loop", () => {
    const calls: DeployRepairHandoffInput[] = [];
    setDeployRepairHandoff((payload) => {
      calls.push(payload);
    });
    const entry = failedEntry();
    expect(triggerDeployRepairHandoff(entry)).toBe(true);
    expect(triggerDeployRepairHandoff(entry)).toBe(false);
    // A later attempt in the same loop fails differently; still no second handoff.
    entry.state.deployRunUrl = "https://github.com/octo/app/actions/runs/43";
    expect(triggerDeployRepairHandoff(entry)).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("hands off again once a fresh user-initiated deploy fails", () => {
    const calls: DeployRepairHandoffInput[] = [];
    setDeployRepairHandoff((payload) => {
      calls.push(payload);
    });
    const entry = failedEntry();
    triggerDeployRepairHandoff(entry);
    // A user deploy resets ownership AND the handoff delivery state; an agent
    // redeploy does not. Mirror exactly what /api/deploy assigns when
    // agentInitiated !== true, so this stays honest about the reset it models:
    // resetting deployRepairing alone leaves deployHandoffState "pending"
    // (delivery resolves in a microtask), which correctly suppresses a re-handoff.
    entry.state.deployRepairing = false;
    entry.state.deployHandoffState = "idle";
    entry.state.deployHandoffAttempts = 0;
    entry.state.deployAttempt = { id: "attempt-B" };
    expect(triggerDeployRepairHandoff(entry)).toBe(true);
    expect(calls).toHaveLength(2);
    // The handoff belongs to the new attempt, not a reopened attempt-A.
    expect(calls[1]).toMatchObject({ attemptId: "attempt-B" });
  });

  it("suppresses a re-handoff while delivery is still in flight", () => {
    // Ownership alone is not enough: an undelivered ("pending") handoff must not
    // be re-sent, otherwise a slow send would double-drive the repair loop.
    setDeployRepairHandoff(() => new Promise(() => {}));
    const entry = failedEntry();
    expect(triggerDeployRepairHandoff(entry)).toBe(true);
    entry.state.deployRepairing = false;
    expect(triggerDeployRepairHandoff(entry)).toBe(false);
    expect(entry.state.deployHandoffState).toBe("pending");
  });

  it("does not hand off a branch-not-pushed failure, which a model fix cannot solve", () => {
    const calls: DeployRepairHandoffInput[] = [];
    setDeployRepairHandoff((payload) => {
      calls.push(payload);
    });
    expect(
      triggerDeployRepairHandoff(
        failedEntry({ deployErrorKind: "branch-not-pushed" })
      )
    ).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("does not hand off an oidc-subject-missing refusal, which lives in cloud configuration", () => {
    const calls: DeployRepairHandoffInput[] = [];
    setDeployRepairHandoff((payload) => {
      calls.push(payload);
    });
    // The remedy is a federated credential in Azure, so a repair loop could only
    // burn its attempts redeploying an unchanged, still-doomed configuration.
    expect(
      triggerDeployRepairHandoff(
        failedEntry({ deployErrorKind: "oidc-subject-missing" })
      )
    ).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("does not hand off an OIDC subject case mismatch", () => {
    const calls: DeployRepairHandoffInput[] = [];
    setDeployRepairHandoff((payload) => {
      calls.push(payload);
    });
    expect(
      triggerDeployRepairHandoff(
        failedEntry({
          deployErrorKind: DEPLOY_OIDC_SUBJECT_CASE_MISMATCH_KIND
        })
      )
    ).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("does not hand off a cloud-auth-drift failure, which only re-verifying can fix", () => {
    const calls: DeployRepairHandoffInput[] = [];
    setDeployRepairHandoff((payload) => {
      calls.push(payload);
    });
    // Exception 5.2: the credentials drifted since the environment verified, so
    // redeploying the same model would only fail login again — the user must
    // re-verify first.
    expect(
      triggerDeployRepairHandoff(
        failedEntry({ deployErrorKind: DEPLOY_CLOUD_AUTH_DRIFT_KIND })
      )
    ).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("does not hand off unless the deploy actually failed", () => {
    const calls: DeployRepairHandoffInput[] = [];
    setDeployRepairHandoff((payload) => {
      calls.push(payload);
    });
    expect(
      triggerDeployRepairHandoff(failedEntry({ deployStatus: "in_progress" }))
    ).toBe(false);
    expect(triggerDeployRepairHandoff(undefined)).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("never throws when the handoff itself fails", () => {
    setDeployRepairHandoff(() => {
      throw new Error("session gone");
    });
    expect(() => triggerDeployRepairHandoff(failedEntry())).not.toThrow();
  });

  it("retries delivery on the next status poll when the first send rejects", async () => {
    // The browser stops polling once a deploy is terminal, so a rejected send
    // has to leave the handoff retryable for the poll that is still running.
    const entry = failedEntry();
    setDeployRepairHandoff(() => Promise.reject(new Error("send failed")));
    expect(triggerDeployRepairHandoff(entry)).toBe(true);
    await Promise.resolve();
    expect(deployHandoffStatus(entry.state)).toMatchObject({
      state: "retryable",
      attempts: 1,
      pending: true
    });
    expect(entry.state.deployRepairing).toBe(false);

    const calls: DeployRepairHandoffInput[] = [];
    setDeployRepairHandoff((payload) => {
      calls.push(payload);
      return Promise.resolve("message-id");
    });
    expect(triggerDeployRepairHandoff(entry)).toBe(true);
    await Promise.resolve();
    expect(calls).toHaveLength(1);
    expect(deployHandoffStatus(entry.state)).toMatchObject({
      state: "delivered",
      pending: false
    });
    expect(entry.state.deployRepairing).toBe(true);
  });

  it("gives up after the attempt budget so the user gets recovery guidance", async () => {
    const entry = failedEntry();
    setDeployRepairHandoff(() => Promise.reject(new Error("send failed")));
    for (let i = 0; i < DEPLOY_HANDOFF_MAX_ATTEMPTS; i++) {
      triggerDeployRepairHandoff(entry);
      await Promise.resolve();
    }
    expect(deployHandoffStatus(entry.state)).toMatchObject({
      state: "failed",
      attempts: DEPLOY_HANDOFF_MAX_ATTEMPTS,
      pending: false
    });
    // Terminal: no further delivery is attempted.
    expect(triggerDeployRepairHandoff(entry)).toBe(false);
  });

  it("does not deliver twice while a send is still in flight", () => {
    const calls: DeployRepairHandoffInput[] = [];
    setDeployRepairHandoff((payload) => {
      calls.push(payload);
      return new Promise(() => {});
    });
    const entry = failedEntry();
    expect(triggerDeployRepairHandoff(entry)).toBe(true);
    expect(triggerDeployRepairHandoff(entry)).toBe(false);
    expect(calls).toHaveLength(1);
    expect(deployHandoffStatus(entry.state)).toMatchObject({
      state: "pending",
      pending: true
    });
  });

  // A canvas panel is reused across deploys, so these settle against whatever
  // deploy is current, not the one that opened the handoff.
  it("ignores a delivery that lands after a new deploy replaced the attempt", async () => {
    let resolveSend: (value: string) => void = () => {};
    setDeployRepairHandoff(
      () =>
        new Promise<string>((resolve) => {
          resolveSend = resolve;
        })
    );
    const entry = failedEntry();
    expect(triggerDeployRepairHandoff(entry)).toBe(true);

    // The user starts a new deploy before the send settles. Mirror exactly what
    // /api/deploy assigns when agentInitiated !== true.
    entry.state.deployStatus = "in_progress";
    entry.state.deployRepairing = false;
    entry.state.deployHandoffState = "idle";
    entry.state.deployHandoffAttempts = 0;
    entry.state.deployAttempt = { id: "attempt-B" };

    resolveSend("message-id");
    await Promise.resolve();

    // Marking the new attempt delivered/owned would permanently suppress its
    // own handoff via the deployRepairing guard.
    expect(entry.state.deployRepairing).toBe(false);
    expect(deployHandoffStatus(entry.state)).toMatchObject({
      state: "idle",
      attempts: 0
    });

    // The new attempt still gets its own handoff when it fails.
    const calls: DeployRepairHandoffInput[] = [];
    setDeployRepairHandoff((payload) => {
      calls.push(payload);
      return Promise.resolve("message-id");
    });
    entry.state.deployStatus = "failed";
    expect(triggerDeployRepairHandoff(entry)).toBe(true);
    expect(calls).toEqual([
      expect.objectContaining({ attemptId: "attempt-B" })
    ]);
  });

  it("ignores a rejection that lands after a new deploy replaced the attempt", async () => {
    let rejectSend: (reason: Error) => void = () => {};
    setDeployRepairHandoff(
      () =>
        new Promise<string>((_resolve, reject) => {
          rejectSend = reject;
        })
    );
    const entry = failedEntry();
    expect(triggerDeployRepairHandoff(entry)).toBe(true);

    entry.state.deployStatus = "in_progress";
    entry.state.deployRepairing = false;
    entry.state.deployHandoffState = "idle";
    entry.state.deployHandoffAttempts = 0;
    entry.state.deployAttempt = { id: "attempt-B" };

    rejectSend(new Error("send failed"));
    await Promise.resolve();

    // "retryable" here would also keep the webview polling for a handoff that
    // belongs to a deploy that is already over.
    expect(deployHandoffStatus(entry.state)).toMatchObject({
      state: "idle",
      attempts: 0,
      pending: false
    });
  });

  // Every deploy mints an attempt id today, but a state without one must not
  // get stranded as pending - that would block every later handoff.
  it("still settles a handoff opened without an attempt id", async () => {
    setDeployRepairHandoff(() => Promise.resolve("message-id"));
    const entry = failedEntry({ deployAttempt: undefined });
    expect(triggerDeployRepairHandoff(entry)).toBe(true);
    await Promise.resolve();
    expect(entry.state.deployRepairing).toBe(true);
    expect(deployHandoffStatus(entry.state)).toMatchObject({
      state: "delivered",
      pending: false
    });
  });

  // The route resolves the deploy branch before calling beginDeployAttempt,
  // because an await between the reset and the new attempt id would leave the
  // previous attempt current for that window.
  it("revokes an in-flight handoff as soon as a new attempt begins", async () => {
    let resolveSend: (value: string) => void = () => {};
    setDeployRepairHandoff(
      () =>
        new Promise<string>((resolve) => {
          resolveSend = resolve;
        })
    );
    const entry = failedEntry();
    expect(triggerDeployRepairHandoff(entry)).toBe(true);

    beginDeployAttempt(entry.state, {
      repo: "octo/app",
      branch: "feat",
      provider: "azure",
      environment: "dev",
      appFile: ".radius/app.bicep",
      repairLoop: false
    });
    expect(entry.state.deployAttempt?.id).not.toBe("attempt-A");

    resolveSend("message-id");
    await Promise.resolve();

    expect(entry.state.deployRepairing).toBe(false);
    expect(deployHandoffStatus(entry.state)).toMatchObject({
      state: "idle",
      attempts: 0
    });
  });

  // Nothing else advances for a redeploy that fails before dispatch: the loop
  // reuses its attempt id, the run id is cleared here and never repopulated,
  // and deployFinishedAt is only written when a run concludes. The generation
  // is what keeps two such failures distinguishable to the notification chip.
  it("advances the deploy generation on every invocation", () => {
    const entry = failedEntry();
    const input = {
      repo: "octo/app",
      branch: "feat",
      provider: "azure",
      environment: "dev",
      appFile: ".radius/app.bicep"
    };
    expect(entry.state.deployGeneration).toBeUndefined();

    beginDeployAttempt(entry.state, { ...input, repairLoop: false });
    const first = entry.state.deployGeneration;
    const attemptId = entry.state.deployAttempt?.id;
    expect(first).toBe(1);

    // A redeploy inside the loop keeps the attempt id it was handed.
    beginDeployAttempt(entry.state, { ...input, repairLoop: true, attemptId });
    expect(entry.state.deployAttempt?.id).toBe(attemptId);
    expect(entry.state.deployGeneration).toBe(2);

    beginDeployAttempt(entry.state, { ...input, repairLoop: true, attemptId });
    expect(entry.state.deployGeneration).toBe(3);
    expect(entry.state.deployRunId).toBeNull();
  });

  it("keeps an agent redeploy owned by the repair loop it came from", () => {
    const entry = failedEntry();
    beginDeployAttempt(entry.state, {
      repo: "octo/app",
      branch: "feat",
      provider: "azure",
      environment: "dev",
      appFile: ".radius/app.bicep",
      repairLoop: true,
      attemptId: "attempt-A"
    });
    expect(entry.state.deployRepairing).toBe(true);
    expect(deployHandoffStatus(entry.state)).toMatchObject({
      state: "delivered"
    });
    // The loop keeps one identity across its retries, so the agent's next
    // status call is not told its own attempt is inactive.
    expect(entry.state.deployAttempt?.id).toBe("attempt-A");
  });

  it("hands off a failed first agent deploy, which opens no repair loop", async () => {
    // Regression: radius_deploy sets agentInitiated on every call, so keying
    // ownership off that flag pre-marked a first agent deploy as repairing and
    // triggerDeployRepairHandoff bailed out — the agent never learned it failed.
    const calls: DeployRepairHandoffInput[] = [];
    setDeployRepairHandoff((payload) => {
      calls.push(payload);
    });
    const entry = failedEntry();
    beginDeployAttempt(entry.state, {
      repo: "octo/app",
      branch: "feat",
      provider: "azure",
      environment: "dev",
      appFile: ".radius/app.bicep",
      repairLoop: false
    });
    entry.state.deployStatus = "failed";
    expect(entry.state.deployRepairing).toBe(false);
    expect(triggerDeployRepairHandoff(entry)).toBe(true);
    await Promise.resolve();
    expect(calls).toHaveLength(1);
  });

  it("carries the delivery budget across a repair loop but resets it otherwise", () => {
    // The budget belongs to the loop: resetting it on every redeploy let an
    // undeliverable handoff retry past DEPLOY_HANDOFF_MAX_ATTEMPTS forever.
    const entry = failedEntry();
    const input = {
      repo: "octo/app",
      branch: "feat",
      provider: "azure",
      environment: "dev",
      appFile: ".radius/app.bicep"
    };
    entry.state.deployHandoffAttempts = 2;
    beginDeployAttempt(entry.state, {
      ...input,
      repairLoop: true,
      attemptId: "attempt-A"
    });
    expect(entry.state.deployHandoffAttempts).toBe(2);
    beginDeployAttempt(entry.state, { ...input, repairLoop: false });
    expect(entry.state.deployHandoffAttempts).toBe(0);
  });

  it("advances the repair count on a loop redeploy and resets it on a new deploy", () => {
    // The count has to move exactly as resolveDeployRepairLoop projected it,
    // or the number reported to the agent would not be the one the next call
    // is checked against.
    const entry = failedEntry();
    const input = {
      repo: "octo/app",
      branch: "feat",
      provider: "azure",
      environment: "dev",
      appFile: ".radius/app.bicep"
    };
    entry.state.deployRepairAttempts = 1;
    beginDeployAttempt(entry.state, {
      ...input,
      repairLoop: true,
      attemptId: "attempt-A"
    });
    expect(entry.state.deployRepairAttempts).toBe(2);
    beginDeployAttempt(entry.state, { ...input, repairLoop: false });
    expect(entry.state.deployRepairAttempts).toBe(0);
  });

  it("resets the failure-notice state so a reused panel can relay a later failure", () => {
    // A canvas panel's CanvasState is reused across deploys. The notice has no
    // repair loop to inherit a budget from, so every new attempt — repair loop
    // or not — must clear a prior "delivered"/"failed" notice. Otherwise
    // triggerDeployFailureNotice would bail at its guard and a later
    // run-unconfirmed failure on the same panel would never reach chat.
    const entry = failedEntry();
    const input = {
      repo: "octo/app",
      branch: "feat",
      provider: "azure",
      environment: "dev",
      appFile: ".radius/app.bicep"
    };
    entry.state.deployNoticeState = "delivered";
    entry.state.deployNoticeAttempts = 3;
    beginDeployAttempt(entry.state, { ...input, repairLoop: false });
    expect(entry.state.deployNoticeState).toBe("idle");
    expect(entry.state.deployNoticeAttempts).toBe(0);
    entry.state.deployNoticeState = "failed";
    entry.state.deployNoticeAttempts = 3;
    beginDeployAttempt(entry.state, {
      ...input,
      repairLoop: true,
      attemptId: "attempt-A"
    });
    expect(entry.state.deployNoticeState).toBe("idle");
    expect(entry.state.deployNoticeAttempts).toBe(0);
  });

  it("clears concrete metadata from the previous deployment attempt", () => {
    const entry = failedEntry();
    entry.state.deployedGraph = [
      {
        id: "mysql",
        outputResources: [
          { id: "old-server", type: "Microsoft.DBforMySQL/flexibleServers" }
        ]
      }
    ];
    entry.state.deployedGraphRepo = "octo/app";

    beginDeployAttempt(entry.state, {
      repo: "octo/app",
      branch: "feat",
      provider: "azure",
      environment: "dev",
      appFile: ".radius/app.bicep",
      repairLoop: false
    });

    expect(entry.state.deployedGraph).toBeNull();
    expect(entry.state.deployedGraphRepo).toBeUndefined();
  });

  describe("resolveDeployRepairLoop", () => {
    it("treats a deploy with no attempt as an ordinary deploy", () => {
      expect(
        resolveDeployRepairLoop(
          { deployAttempt: { id: "attempt-A" } } as CanvasState,
          ""
        )
      ).toEqual({ repairLoop: false, attemptId: "", repairAttempt: 0 });
      expect(resolveDeployRepairLoop({} as CanvasState, undefined)).toEqual({
        repairLoop: false,
        attemptId: "",
        repairAttempt: 0
      });
    });

    it("keeps a redeploy on the attempt it was handed so the loop stays addressable", () => {
      expect(
        resolveDeployRepairLoop(
          {
            deployAttempt: { id: "attempt-A" },
            deployStatus: "failed"
          } as CanvasState,
          "attempt-A"
        )
      ).toEqual({ repairLoop: true, attemptId: "attempt-A", repairAttempt: 1 });
    });

    it("rejects a stale repair rather than letting it clobber a newer deploy", () => {
      // The tool validated the attempt before POSTing, but a newer deploy can
      // start in between. Re-checking server-side keeps that race from marking
      // the newer deploy as already owned and swallowing its handoff.
      const stale = resolveDeployRepairLoop(
        { deployAttempt: { id: "attempt-B" } } as CanvasState,
        "attempt-A"
      );
      expect(stale.repairLoop).toBe(false);
      expect(stale.attemptId).toBe("");
      expect(stale.error).toMatch(/no longer the current attempt/);
    });

    it("rejects an attempt-bound deploy when the panel holds no attempt", () => {
      const orphan = resolveDeployRepairLoop({} as CanvasState, "attempt-A");
      expect(orphan.repairLoop).toBe(false);
      expect(orphan.error).toMatch(/no longer the current attempt/);
    });

    it("counts each redeploy in the loop so the agent is told its budget", () => {
      expect(
        resolveDeployRepairLoop(
          {
            deployAttempt: { id: "attempt-A" },
            deployStatus: "failed",
            deployRepairAttempts: 2
          } as CanvasState,
          "attempt-A"
        ).repairAttempt
      ).toBe(3);
    });

    it("refuses a redeploy past the repair cap instead of dispatching another run", () => {
      // The cap is stated in the handoff prompt, but prompt text is only an
      // instruction: enforcing it here is what actually stops a runaway loop,
      // and refusing before dispatch means it costs no workflow run.
      const spent = resolveDeployRepairLoop(
        {
          deployAttempt: { id: "attempt-A" },
          deployStatus: "failed",
          deployRepairAttempts: DEPLOY_REPAIR_ATTEMPT_CAP
        } as CanvasState,
        "attempt-A"
      );
      expect(spent.error).toMatch(/already used its/);
      // Every error branch reports not-a-loop, so a caller that reads
      // repairLoop before error cannot turn a refusal into a live loop.
      expect(spent.repairLoop).toBe(false);
      expect(spent.error).toContain(String(DEPLOY_REPAIR_ATTEMPT_CAP));
    });

    it("allows the final attempt within the cap", () => {
      expect(
        resolveDeployRepairLoop(
          {
            deployAttempt: { id: "attempt-A" },
            deployStatus: "failed",
            deployRepairAttempts: DEPLOY_REPAIR_ATTEMPT_CAP - 1
          } as CanvasState,
          "attempt-A"
        ).error
      ).toBeUndefined();
    });

    it("refuses a redeploy while the attempt is still running", () => {
      // Otherwise a duplicate call would dispatch a second workflow run and a
      // second monitor over the same state.
      const running = resolveDeployRepairLoop(
        {
          deployAttempt: { id: "attempt-A" },
          deployStatus: "in_progress"
        } as CanvasState,
        "attempt-A"
      );
      expect(running.repairLoop).toBe(false);
      expect(running.repairAttempt).toBe(0);
      expect(running.error).toMatch(/still running/);
    });

    it("refuses a redeploy when the run's outcome was never confirmed", () => {
      // The timeout path sets deployStatus to "failed" while saying the run may
      // still be going, and a dispatch of unknown outcome does the same. Without
      // this, an attempt-bound retry would sail through the failed check and
      // race a second workflow against the same target.
      const lost = resolveDeployRepairLoop(
        {
          deployAttempt: { id: "attempt-A" },
          deployStatus: "failed",
          deployErrorKind: DEPLOY_RUN_UNCONFIRMED_KIND,
          deployRunUrl: "https://github.com/acme/widgets/actions/runs/7"
        } as CanvasState,
        "attempt-A"
      );
      expect(lost.repairLoop).toBe(false);
      expect(lost.repairAttempt).toBe(0);
      expect(lost.error).toMatch(/may still be in flight/);
      // The handoff told the agent to keep passing this id; the way out has to
      // be spelled out or it will keep addressing an attempt that can never be
      // repaired, because its outcome will never be confirmed.
      expect(lost.error).toMatch(/without an attemptId/);
      expect(lost.error).toContain(
        "https://github.com/acme/widgets/actions/runs/7"
      );
    });

    it("still repairs a confirmed failure that carries an unrelated error kind", () => {
      expect(
        resolveDeployRepairLoop(
          {
            deployAttempt: { id: "attempt-A" },
            deployStatus: "failed",
            deployErrorKind: "branch-not-pushed"
          } as CanvasState,
          "attempt-A"
        )
      ).toEqual({ repairLoop: true, attemptId: "attempt-A", repairAttempt: 1 });
    });

    it("refuses a redeploy on an attempt that already succeeded", () => {
      // The attempt stays current after it settles and the agent keeps passing
      // its id, so reuse has to be sent down the new-deploy path: a loop
      // redeploy is marked agent-owned, which would suppress the handoff if
      // this one failed.
      const done = resolveDeployRepairLoop(
        {
          deployAttempt: { id: "attempt-A" },
          deployStatus: "complete",
          deployRepairAttempts: 2
        } as CanvasState,
        "attempt-A"
      );
      expect(done.repairLoop).toBe(false);
      expect(done.error).toMatch(/without an attemptId/);
    });
  });

  it("drops a scheduled retry when a new deploy starts during the backoff", async () => {
    vi.useFakeTimers();
    try {
      const calls: DeployRepairHandoffInput[] = [];
      setDeployRepairHandoff((payload) => {
        calls.push(payload);
        return Promise.reject(new Error("send failed"));
      });
      const entry = failedEntry();
      expect(triggerDeployRepairHandoff(entry)).toBe(true);
      await Promise.resolve();
      expect(calls).toHaveLength(1);
      expect(deployHandoffStatus(entry.state)).toMatchObject({
        state: "retryable",
        attempts: 1
      });

      // The backoff is its own window for the user to start a new deploy, and
      // that deploy can fail fast enough to land back in the handoff window.
      entry.state.deployRepairing = false;
      entry.state.deployHandoffState = "idle";
      entry.state.deployHandoffAttempts = 0;
      entry.state.deployAttempt = { id: "attempt-B" };

      await vi.advanceTimersByTimeAsync(DEPLOY_HANDOFF_RETRY_DELAY_MS * 2);

      // The retry belonged to attempt-A, so it must not re-send that attempt's
      // payload against attempt-B or consume attempt-B's budget.
      expect(calls).toHaveLength(1);
      expect(deployHandoffStatus(entry.state)).toMatchObject({
        state: "idle",
        attempts: 0
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries from the server when nothing polls the status route", async () => {
    vi.useFakeTimers();
    try {
      const calls: DeployRepairHandoffInput[] = [];
      setDeployRepairHandoff((payload) => {
        calls.push(payload);
        return Promise.reject(new Error("send failed"));
      });
      const entry = failedEntry();
      expect(triggerDeployRepairHandoff(entry)).toBe(true);
      await Promise.resolve();
      expect(calls).toHaveLength(1);

      // No status poll happens here; the retry has to come from the timer.
      await vi.advanceTimersByTimeAsync(DEPLOY_HANDOFF_RETRY_DELAY_MS);
      expect(calls).toHaveLength(2);
      expect(deployHandoffStatus(entry.state)).toMatchObject({
        state: "retryable",
        attempts: 2
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("triggerDeployFailureNotice", () => {
  afterEach(() => {
    setDeployFailureNotice(null);
  });

  function unconfirmedEntry(overrides: Partial<CanvasState> = {}) {
    return {
      state: {
        deployStatus: "failed",
        deployErrorKind: DEPLOY_RUN_UNCONFIRMED_KIND,
        deployingRepo: "octo/app",
        deployingBranch: "feat",
        deployError: "dispatch rejected: missing workflow scope",
        deployRunUrl: "https://github.com/octo/app/actions",
        deployAttempt: { id: "attempt-A" },
        ...overrides
      } satisfies CanvasState
    };
  }

  it("reports a run-unconfirmed failure to the agent with repo, branch, error, run URL, and instance", () => {
    const calls: DeployFailureNoticeInput[] = [];
    setDeployFailureNotice((payload) => {
      calls.push(payload);
    });
    expect(triggerDeployFailureNotice(unconfirmedEntry(), "radius-panel")).toBe(
      true
    );
    expect(calls).toEqual([
      {
        repo: "octo/app",
        branch: "feat",
        error: "dispatch rejected: missing workflow scope",
        deployRunUrl: "https://github.com/octo/app/actions",
        instanceId: "radius-panel"
      }
    ]);
  });

  it("never opens a repair loop, so the panel does not show a repairing note", async () => {
    setDeployFailureNotice(() => Promise.resolve("message-id"));
    const entry = unconfirmedEntry();
    expect(triggerDeployFailureNotice(entry)).toBe(true);
    await Promise.resolve();
    expect(entry.state.deployRepairing).toBeUndefined();
    expect(entry.state.deployHandoffState).toBeUndefined();
    expect(entry.state.deployNoticeState).toBe("delivered");
  });

  it("fires once per failure so a re-poll does not report it twice", () => {
    const calls: DeployFailureNoticeInput[] = [];
    setDeployFailureNotice((payload) => {
      calls.push(payload);
    });
    const entry = unconfirmedEntry();
    expect(triggerDeployFailureNotice(entry)).toBe(true);
    expect(triggerDeployFailureNotice(entry)).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("relays a second failure on a reused panel after a new deploy begins", async () => {
    // The panel is reused across deploys. Once the first notice is delivered,
    // its guard would silence every later failure — beginDeployAttempt clears
    // the notice state, so a second run-unconfirmed failure still reaches chat.
    const calls: DeployFailureNoticeInput[] = [];
    setDeployFailureNotice((payload) => {
      calls.push(payload);
      return Promise.resolve("message-id");
    });
    const entry = unconfirmedEntry();
    expect(triggerDeployFailureNotice(entry)).toBe(true);
    await Promise.resolve();
    expect(entry.state.deployNoticeState).toBe("delivered");
    beginDeployAttempt(entry.state, {
      repo: "octo/app",
      branch: "feat",
      provider: "azure",
      environment: "dev",
      appFile: ".radius/app.bicep",
      repairLoop: false
    });
    entry.state.deployStatus = "failed";
    entry.state.deployErrorKind = DEPLOY_RUN_UNCONFIRMED_KIND;
    expect(triggerDeployFailureNotice(entry)).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("does not report a repairable failure, which the repair handoff owns", () => {
    const calls: DeployFailureNoticeInput[] = [];
    setDeployFailureNotice((payload) => {
      calls.push(payload);
    });
    // A modeling failure has no run-unconfirmed kind; the repair handoff relays it.
    expect(
      triggerDeployFailureNotice(unconfirmedEntry({ deployErrorKind: null }))
    ).toBe(false);
    // Branch-not-pushed has its own actionable canvas panel, so no chat report.
    expect(
      triggerDeployFailureNotice(
        unconfirmedEntry({ deployErrorKind: DEPLOY_BRANCH_NOT_PUSHED_KIND })
      )
    ).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("does not report unless the deploy actually failed", () => {
    const calls: DeployFailureNoticeInput[] = [];
    setDeployFailureNotice((payload) => {
      calls.push(payload);
    });
    expect(
      triggerDeployFailureNotice(
        unconfirmedEntry({ deployStatus: "in_progress" })
      )
    ).toBe(false);
    expect(triggerDeployFailureNotice(undefined)).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("does nothing when no notice callback is registered", () => {
    setDeployFailureNotice(null);
    expect(triggerDeployFailureNotice(unconfirmedEntry())).toBe(false);
  });

  it("falls back through planned then context repo and omits absent details", () => {
    const calls: DeployFailureNoticeInput[] = [];
    setDeployFailureNotice((payload) => {
      calls.push(payload);
    });
    // No deployingRepo/branch/error/runUrl: the payload must fall back to the
    // planned/context repo and empty strings rather than carry undefined.
    expect(
      triggerDeployFailureNotice({
        state: {
          deployStatus: "failed",
          deployErrorKind: DEPLOY_RUN_UNCONFIRMED_KIND,
          plannedRepo: "octo/planned"
        }
      })
    ).toBe(true);
    expect(calls[0]).toMatchObject({
      repo: "octo/planned",
      branch: "",
      error: "",
      deployRunUrl: ""
    });

    calls.length = 0;
    triggerDeployFailureNotice({
      state: {
        deployStatus: "failed",
        deployErrorKind: DEPLOY_RUN_UNCONFIRMED_KIND,
        contextRepo: "octo/context"
      }
    });
    expect(calls[0]).toMatchObject({ repo: "octo/context" });

    // No repo anywhere: the payload carries an empty repo, never undefined.
    calls.length = 0;
    triggerDeployFailureNotice({
      state: {
        deployStatus: "failed",
        deployErrorKind: DEPLOY_RUN_UNCONFIRMED_KIND
      }
    });
    expect(calls[0]).toMatchObject({ repo: "" });
  });

  it("never throws when the notice callback itself fails", () => {
    setDeployFailureNotice(() => {
      throw new Error("session gone");
    });
    expect(() => triggerDeployFailureNotice(unconfirmedEntry())).not.toThrow();
  });

  it("never throws if recording the notice bookkeeping fails", () => {
    // A frozen state makes the deployNoticeState assignment throw before the
    // callback runs; the defensive outer guard must swallow it.
    setDeployFailureNotice(() => {
      throw new Error("must not be reached");
    });
    const entry = { state: Object.freeze(unconfirmedEntry().state) };
    expect(triggerDeployFailureNotice(entry)).toBe(false);
  });

  it("retries delivery on the next status poll when the first send rejects", async () => {
    const entry = unconfirmedEntry();
    setDeployFailureNotice(() => Promise.reject(new Error("send failed")));
    expect(triggerDeployFailureNotice(entry)).toBe(true);
    await Promise.resolve();
    expect(entry.state.deployNoticeState).toBe("retryable");
    expect(entry.state.deployNoticeAttempts).toBe(1);

    const calls: DeployFailureNoticeInput[] = [];
    setDeployFailureNotice((payload) => {
      calls.push(payload);
      return Promise.resolve("message-id");
    });
    expect(triggerDeployFailureNotice(entry)).toBe(true);
    await Promise.resolve();
    expect(calls).toHaveLength(1);
    expect(entry.state.deployNoticeState).toBe("delivered");
  });

  it("gives up after the attempt budget so the report is not retried forever", async () => {
    const entry = unconfirmedEntry();
    setDeployFailureNotice(() => Promise.reject(new Error("send failed")));
    for (let i = 0; i < DEPLOY_HANDOFF_MAX_ATTEMPTS; i++) {
      triggerDeployFailureNotice(entry);
      await Promise.resolve();
    }
    expect(entry.state.deployNoticeState).toBe("failed");
    expect(entry.state.deployNoticeAttempts).toBe(DEPLOY_HANDOFF_MAX_ATTEMPTS);
    // Terminal: no further delivery is attempted.
    expect(triggerDeployFailureNotice(entry)).toBe(false);
  });

  it("does not deliver twice while a send is still in flight", () => {
    const calls: DeployFailureNoticeInput[] = [];
    setDeployFailureNotice((payload) => {
      calls.push(payload);
      return new Promise(() => {});
    });
    const entry = unconfirmedEntry();
    expect(triggerDeployFailureNotice(entry)).toBe(true);
    expect(triggerDeployFailureNotice(entry)).toBe(false);
    expect(calls).toHaveLength(1);
    expect(entry.state.deployNoticeState).toBe("pending");
  });

  // A canvas panel is reused across deploys, so a late delivery must settle
  // against whatever deploy is current, not the one that opened the notice.
  it("ignores a delivery that lands after a new deploy replaced the attempt", async () => {
    let resolveSend: (value: string) => void = () => {};
    setDeployFailureNotice(
      () =>
        new Promise<string>((resolve) => {
          resolveSend = resolve;
        })
    );
    const entry = unconfirmedEntry();
    expect(triggerDeployFailureNotice(entry)).toBe(true);

    entry.state.deployStatus = "in_progress";
    entry.state.deployNoticeState = "idle";
    entry.state.deployNoticeAttempts = 0;
    entry.state.deployAttempt = { id: "attempt-B" };

    resolveSend("message-id");
    await Promise.resolve();

    expect(entry.state.deployNoticeState).toBe("idle");
    expect(entry.state.deployNoticeAttempts).toBe(0);
  });

  it("ignores a rejection that lands after a new deploy replaced the attempt", async () => {
    let rejectSend: (reason: Error) => void = () => {};
    setDeployFailureNotice(
      () =>
        new Promise<string>((_resolve, reject) => {
          rejectSend = reject;
        })
    );
    const entry = unconfirmedEntry();
    expect(triggerDeployFailureNotice(entry)).toBe(true);

    entry.state.deployStatus = "in_progress";
    entry.state.deployNoticeState = "idle";
    entry.state.deployNoticeAttempts = 0;
    entry.state.deployAttempt = { id: "attempt-B" };

    rejectSend(new Error("send failed"));
    await Promise.resolve();

    expect(entry.state.deployNoticeState).toBe("idle");
    expect(entry.state.deployNoticeAttempts).toBe(0);
  });

  // Falls back to the run-unconfirmed kind if the state somehow lost its kind
  // between the guard and the payload assembly.
  it("still settles a notice opened without an attempt id", async () => {
    setDeployFailureNotice(() => Promise.resolve("message-id"));
    const entry = unconfirmedEntry({ deployAttempt: undefined });
    expect(triggerDeployFailureNotice(entry)).toBe(true);
    await Promise.resolve();
    expect(entry.state.deployNoticeState).toBe("delivered");
  });

  it("retries from the server when nothing polls the status route", async () => {
    vi.useFakeTimers();
    try {
      const calls: DeployFailureNoticeInput[] = [];
      setDeployFailureNotice((payload) => {
        calls.push(payload);
        return Promise.reject(new Error("send failed"));
      });
      const entry = unconfirmedEntry();
      expect(triggerDeployFailureNotice(entry)).toBe(true);
      await Promise.resolve();
      expect(calls).toHaveLength(1);

      // No status poll happens here; the retry has to come from the timer.
      await vi.advanceTimersByTimeAsync(DEPLOY_HANDOFF_RETRY_DELAY_MS);
      expect(calls).toHaveLength(2);
      expect(entry.state.deployNoticeState).toBe("retryable");
      expect(entry.state.deployNoticeAttempts).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a scheduled retry when a new deploy starts during the backoff", async () => {
    vi.useFakeTimers();
    try {
      const calls: DeployFailureNoticeInput[] = [];
      setDeployFailureNotice((payload) => {
        calls.push(payload);
        return Promise.reject(new Error("send failed"));
      });
      const entry = unconfirmedEntry();
      expect(triggerDeployFailureNotice(entry)).toBe(true);
      await Promise.resolve();
      expect(calls).toHaveLength(1);

      // A new deploy during the backoff must revoke the scheduled retry.
      entry.state.deployNoticeState = "idle";
      entry.state.deployNoticeAttempts = 0;
      entry.state.deployAttempt = { id: "attempt-B" };

      await vi.advanceTimersByTimeAsync(DEPLOY_HANDOFF_RETRY_DELAY_MS * 2);

      expect(calls).toHaveLength(1);
      expect(entry.state.deployNoticeState).toBe("idle");
      expect(entry.state.deployNoticeAttempts).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("isCliCommandMissing", () => {
  it("recognizes common missing-command errors", () => {
    expect(isCliCommandMissing("spawn az ENOENT")).toBe(true);
    expect(isCliCommandMissing("spawn az.exe ENOENT")).toBe(true);
    expect(isCliCommandMissing("/bin/sh: az: command not found")).toBe(true);
    expect(
      isCliCommandMissing(
        "'az' is not recognized as an internal or external command"
      )
    ).toBe(true);
  });

  it("does not treat ordinary auth or runtime failures as a missing CLI", () => {
    expect(isCliCommandMissing("Please run 'az login' to setup account.")).toBe(
      false
    );
    expect(isCliCommandMissing("ERROR: The subscription was not found.")).toBe(
      false
    );
    expect(
      isCliCommandMissing(
        "Failed to read token cache: No such file or directory"
      )
    ).toBe(false);
    expect(isCliCommandMissing("Token cache failed with ENOENT")).toBe(false);
    expect(isCliCommandMissing("helper: command not found")).toBe(false);
    expect(isCliCommandMissing("")).toBe(false);
  });
});

describe("azureCredentialIdValidationError", () => {
  const tenantId = "11111111-2222-3333-4444-555555555555";
  const subscriptionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

  it("accepts valid or omitted credential identifiers", () => {
    expect(azureCredentialIdValidationError({ tenantId, subscriptionId })).toBe(
      ""
    );
    expect(azureCredentialIdValidationError()).toBe("");
  });

  it("rejects an invalid tenant before generating login guidance", () => {
    expect(
      azureCredentialIdValidationError({
        tenantId: "not-a-guid",
        subscriptionId
      })
    ).toBe('Invalid tenantId "not-a-guid" (expected a GUID).');
  });

  it("rejects an invalid subscription before invoking Azure CLI", () => {
    expect(
      azureCredentialIdValidationError({
        tenantId,
        subscriptionId: "not-a-guid"
      })
    ).toBe('Invalid subscriptionId "not-a-guid" (expected a GUID).');
  });
});

describe("azureLoginRequiredResponse", () => {
  const tenantId = "11111111-2222-3333-4444-555555555555";

  it("returns structured login guidance for an unauthenticated session", () => {
    expect(azureLoginRequiredResponse({ tenantId })).toEqual({
      error:
        'No active Azure session. Run "az login --use-device-code" in your terminal, then click Verify Credentials again.',
      code: "az-login-required",
      tenantId,
      // The prose is unchanged; the runnable form of the same guidance rides
      // alongside it so the canvas can offer to run it.
      remediation: remediationView("azure-cli-login", { tenantId })
    });
    expect(azureLoginRequiredResponse({ tenantId }).remediation.command).toBe(
      `az login --use-device-code --tenant ${tenantId}`
    );
  });

  it("returns structured tenant-specific guidance for the wrong active tenant", () => {
    const response = azureLoginRequiredResponse({
      tenantId,
      activeTenantId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    });
    expect(response.code).toBe("az-login-required");
    expect(response.tenantId).toBe(tenantId);
    expect(response.error).toContain(`--tenant ${tenantId}`);
  });
});

describe("invokeSessionPrompt", () => {
  it("waits for the session prompt handler to finish", async () => {
    let completed = false;
    const result = await invokeSessionPrompt(async () => {
      await Promise.resolve();
      completed = true;
    }, "prompt");
    expect(completed).toBe(true);
    expect(result).toEqual({ status: 200 });
  });

  it("surfaces unavailable and rejected handlers as server errors", async () => {
    await expect(invokeSessionPrompt(null, "prompt")).resolves.toEqual({
      status: 503,
      error: "Could not reach the Copilot session to run this command."
    });
    await expect(
      invokeSessionPrompt(async () => {
        throw new Error("send failed");
      }, "prompt")
    ).resolves.toEqual({
      status: 502,
      error: "The Copilot session could not run this command."
    });
  });

  it("forwards a paired prompt/displayPrompt message to the handler untouched", async () => {
    const seen: unknown[] = [];
    const message = {
      prompt: "run az login …",
      displayPrompt: "Signing in to Azure CLI."
    };
    const result = await invokeSessionPrompt(async (value) => {
      seen.push(value);
    }, message);
    expect(seen).toEqual([message]);
    expect(result).toEqual({ status: 200 });
  });
});

describe("environment deletion session reporting coordinator", () => {
  afterEach(() => {
    setSessionPromptHandler(null);
    operations.clear();
  });

  it.each([
    ["forwards the failure prompt", false],
    ["preserves the deletion result when session delivery fails", true]
  ])("%s", async (_description, rejectSessionPrompt) => {
    const instanceId = `ghcr-report-${rejectSessionPrompt ? "failure" : "success"}`;
    const operation = createOperation({
      operationId: `op-${instanceId}`,
      kind: "delete",
      provider: "azure",
      repo: "octo/app",
      environment: "dev",
      stages: buildDeleteStages({ includeAzureCleanup: true })
    });
    for (const stage of [
      STAGE_DELETE_RADIUS_ENV,
      STAGE_DELETE_CREDENTIAL,
      STAGE_DELETE_GITHUB_ENV
    ]) {
      setStageState(operation, stage, "succeeded");
    }
    operation.currentStage = STAGE_DELETE_STATE_PACKAGE;
    operations.put(operation);

    const sessionPromptHandler = vi.fn(async () => {
      if (rejectSessionPrompt) throw new Error("session delivery failed");
    });
    setSessionPromptHandler(sessionPromptHandler);
    const persistedFailures: unknown[] = [];
    const persist = vi.fn(async () => {
      persistedFailures.push(structuredClone(operation.failure));
    });
    const log = vi.fn();
    const executionOwner = createEnvironmentExecutionOwner();
    const unexpectedSetup = async (): Promise<never> => {
      throw new Error("Unexpected setup during deletion");
    };
    const coordinator = createInstanceRequestCoordinator(
      instanceId,
      () => "http://127.0.0.1:0",
      {
        deleteRadiusEnvironment: vi.fn(async () => ({
          outcome: "deleted" as const
        })),
        removeAwsDeployIdentityLock: async () => {
          throw new Error("Unexpected lock removal");
        },
        removeAwsEnvironmentAccess: async () => {
          throw new Error("unexpected AWS role cleanup");
        },
        readRepositoryId: async () => {
          throw new Error("unexpected repository read");
        },
        runAz: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })),
        readAzureIdentity: vi.fn(async () => ({
          tenantId: "tenant-1",
          applicationObjectId: "application-1"
        })),
        deleteGitHubEnvironment: vi.fn(async () => ({
          outcome: "deleted" as const
        })),
        readGitHubEnvironmentExists: vi.fn(async () => false),
        deleteStatePackage: vi.fn(async () => {
          throw new Error("missing delete:packages");
        }),
        recordRadiusEnvironmentDeleted: async () => {
          throw new Error("unexpected deleted record");
        },
        readRadiusEnvironmentDeleted: async () => {
          throw new Error("unexpected deleted record read");
        },
        readAwsEnvironmentPolicy: async () => {
          throw new Error("unexpected AWS policy read");
        },
        withCredentialProvenanceLock: (work) => work(),
        readCredentialProvenance: vi.fn(() => []),
        removeCredentialProvenance: vi.fn(async () => {}),
        clearEnvironmentCredentialProvenance: vi.fn(async () => {}),
        persist,
        errorMessage: (error) =>
          error instanceof Error ? error.message : String(error),
        log
      },
      {
        awsEnabled: false,
        executionOwner,
        createExecution: ({ scope, runDeletion }) =>
          createEnvironmentOperationExecution({
            awsEnabled: false,
            awsEnvironmentAccess: {
              setup: unexpectedSetup,
              release: unexpectedSetup,
              rollback: unexpectedSetup
            },
            executionOwner,
            scope,
            accountContext: createEnvironmentAccountContext("runtime", {
              createReadOnlyExecutor: unexpectedSetup,
              withSelectedAccount: unexpectedSetup
            }),
            setupServices: {
              authorizeAzure: unexpectedSetup,
              configureEnvironment: unexpectedSetup
            },
            verificationStatus: unexpectedSetup,
            admitRecoveryRollback: unexpectedSetup,
            invalidateEnvironmentListing: () => {},
            runDeletion
          }),
        operationControl: unexpectedSetup,
        servers: new Map()
      }
    );
    const settled = new Promise<void>((resolve) => {
      let stop = (): void => {};
      stop = executionOwner.onEnvironmentTasksSettled(instanceId, () => {
        stop();
        resolve();
      });
    });

    coordinator.scheduleEnvironmentOperation(operation);
    await settled;

    expect(operation).toMatchObject({
      state: "failed_partial",
      failure: {
        code: "state-package-delete-failed",
        message: expect.stringContaining("missing delete:packages")
      }
    });
    expect(persist).toHaveBeenCalledTimes(2);
    expect(persistedFailures.at(-1)).toMatchObject({
      code: "state-package-delete-failed",
      message: expect.stringContaining("missing delete:packages")
    });
    expect(sessionPromptHandler).toHaveBeenCalledOnce();
    expect(sessionPromptHandler).toHaveBeenCalledWith({
      prompt: expect.stringContaining("missing delete:packages"),
      displayPrompt:
        'Resolving the failed GHCR cleanup for environment "dev" in octo/app.'
    });
    if (rejectSessionPrompt) {
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining(
          "Could not report the GHCR package deletion failure to Copilot chat"
        )
      );
    } else {
      expect(log).not.toHaveBeenCalled();
    }
  });
});

describe("buildAzureCliAssistPrompt", () => {
  it("builds a login prompt with the requested tenant when it is a valid guid", () => {
    const prompt = buildAzureCliAssistPrompt({
      action: "login",
      tenantId: "11111111-2222-3333-4444-555555555555"
    });
    expect(prompt).toContain(
      "Run `az login --use-device-code --tenant 11111111-2222-3333-4444-555555555555`"
    );
    expect(prompt).toContain(
      "remove COPILOT_AGENT_SESSION_ID from the az process environment"
    );
    expect(prompt).toContain("show me the device code and sign-in URL");
    expect(prompt).toContain("click Verify Credentials again");
  });

  it("falls back to tenant-agnostic device-code login for invalid tenant ids", () => {
    const prompt = buildAzureCliAssistPrompt({
      action: "login",
      tenantId: "not-a-guid"
    });
    expect(prompt).toContain("Run `az login --use-device-code`");
    expect(prompt).not.toContain("--tenant not-a-guid");
  });

  it("builds install guidance when Azure CLI is missing", () => {
    const prompt = buildAzureCliAssistPrompt({ action: "install" });
    expect(prompt).toContain("Azure CLI is not installed");
    expect(prompt).toContain("install Azure CLI");
  });
});

describe("azureCliAssistDisplayPrompt", () => {
  it("summarizes the login case without the command or environment mechanics", () => {
    const display = azureCliAssistDisplayPrompt({
      action: "login",
      tenantId: "11111111-2222-3333-4444-555555555555"
    });
    expect(display).toBe(
      "Signing in to Azure CLI so the Radius canvas can verify these Azure credentials."
    );
    expect(display).not.toContain("az login");
    expect(display).not.toContain("COPILOT_AGENT_SESSION_ID");
    // A tenant guid is internal detail; it must not leak into the timeline.
    expect(display).not.toContain("11111111");
  });

  it("summarizes the install case", () => {
    expect(azureCliAssistDisplayPrompt({ action: "install" })).toContain(
      "Installing Azure CLI"
    );
  });
});

describe("azure-cli-assist registry migration contract", () => {
  // Frozen copies of the prompts this route produced before they moved into the
  // core remediation registry. `/api/azure-cli-assist` is a shipped contract, so
  // the migration is only correct if the bytes are unchanged, apart from the one
  // divergence recorded below.
  const LEGACY_LOGIN_INSTRUCTIONS = [
    "Run `az login --use-device-code --tenant 11111111-2222-3333-4444-555555555555` in this Copilot session.",
    "For that command, remove COPILOT_AGENT_SESSION_ID from the az process environment so Azure CLI does not inject it into the authentication request.",
    "Use the shell-appropriate way to unset the variable only for the login invocation, and show me the device code and sign-in URL."
  ].join(" ");
  const LEGACY_LOGIN_FOLLOW_UP =
    "After the login finishes, return to the Radius canvas and click Verify Credentials again.";
  const LEGACY_INSTALL_FOLLOW_UP =
    "After the install and login finish, return to the Radius canvas and click Verify Credentials again.";
  // The trailing follow-up line is the one deliberate divergence from the legacy
  // bytes. It is written in the user's voice and names a step in the canvas UI,
  // so the agent read it as its own next action and carried it out — deploying
  // for the user rather than stopping at the command it was asked to run. It is
  // now relayed as the user's step. Every line before it is still frozen.
  const relayed = (followUp: string): string =>
    `Your task ends when the command finishes. Then tell the user: ${followUp} Do not carry out that step yourself; it belongs to the user in the Radius canvas.`;
  const LEGACY_LOGIN_PROMPT = [
    "The Radius canvas needs an active Azure CLI session before it can verify these credentials.",
    LEGACY_LOGIN_INSTRUCTIONS,
    relayed(LEGACY_LOGIN_FOLLOW_UP)
  ].join("\n\n");
  const LEGACY_INSTALL_PROMPT = [
    "Azure CLI is not installed in this environment, so the Radius canvas can't verify Azure credentials yet.",
    `Please install Azure CLI, then ${LEGACY_LOGIN_INSTRUCTIONS.replace(" --tenant 11111111-2222-3333-4444-555555555555", "")}`,
    relayed(LEGACY_INSTALL_FOLLOW_UP)
  ].join("\n\n");

  it("reproduces the legacy login prompt, with the follow-up relayed", () => {
    expect(
      buildAzureCliAssistPrompt({
        action: "login",
        tenantId: "11111111-2222-3333-4444-555555555555"
      })
    ).toBe(LEGACY_LOGIN_PROMPT);
  });

  it("reproduces the legacy install prompt, with the follow-up relayed", () => {
    expect(buildAzureCliAssistPrompt({ action: "install" })).toBe(
      LEGACY_INSTALL_PROMPT
    );
  });

  it("reproduces the legacy display prompts byte for byte", () => {
    expect(azureCliAssistDisplayPrompt({ action: "login" })).toBe(
      "Signing in to Azure CLI so the Radius canvas can verify these Azure credentials."
    );
    expect(azureCliAssistDisplayPrompt({ action: "install" })).toBe(
      "Installing Azure CLI and signing in so the Radius canvas can verify these Azure credentials."
    );
  });

  it.each([
    ["an unknown action", { action: "wipe", tenantId: "" }],
    ["a non-string tenant id", { action: "login", tenantId: 7 }],
    ["a tenant id that is not a guid", { action: "login", tenantId: "nope" }]
  ])("stays on the tenant-agnostic login prompt for %s", (_label, input) => {
    expect(
      buildAzureCliAssistPrompt(
        input as Parameters<typeof buildAzureCliAssistPrompt>[0]
      )
    ).toBe(
      LEGACY_LOGIN_PROMPT.replace(
        " --tenant 11111111-2222-3333-4444-555555555555",
        ""
      )
    );
  });
});

describe("azureCliAssistMessage", () => {
  // Issue #209: the canvas injects this turn on the user's behalf, so the
  // timeline must not show the multi-paragraph instructions as if the user
  // typed them, while the agent still receives them in full.
  it("pairs the full agent prompt with its short display stand-in", () => {
    const input = {
      action: "login",
      tenantId: "11111111-2222-3333-4444-555555555555"
    };
    const message = azureCliAssistMessage(input);
    expect(message.prompt).toBe(buildAzureCliAssistPrompt(input));
    expect(message.displayPrompt).toBe(azureCliAssistDisplayPrompt(input));
    expect(message.prompt).toContain("COPILOT_AGENT_SESSION_ID");
    expect(message.displayPrompt).not.toContain("COPILOT_AGENT_SESSION_ID");
    expect(message.displayPrompt.length).toBeLessThan(message.prompt.length);
  });
});

describe("deploy failures that may leave a run in flight", () => {
  it("treats an unresolved ref as proof that no run was created", () => {
    for (const stderr of [
      "No ref found for: feature-branch",
      "could not resolve to a Repository",
      "no commit found for the ref feature-branch"
    ])
      expect(classifyDeployDispatchFailure(stderr)).toBe(
        DEPLOY_BRANCH_NOT_PUSHED_KIND
      );
  });

  it("treats every other dispatch failure as a run that may exist", () => {
    // A non-zero exit is not proof GitHub created nothing: the request can be
    // accepted and the answer lost, and the token-scope retry can dispatch
    // twice. Guessing "no run" here is what starts a duplicate.
    for (const stderr of [
      "",
      "HTTP 504: Gateway Timeout",
      'missing required scope "workflow"',
      "context deadline exceeded"
    ])
      expect(classifyDeployDispatchFailure(stderr)).toBe(
        DEPLOY_RUN_UNCONFIRMED_KIND
      );
  });

  // The companion assertion — that every failure the monitor reports without a
  // confirmed outcome marks itself `run-unconfirmed` — used to be a
  // source-text probe over the `/api/deploy` legacy arm. It is now executed
  // against the extracted services instead, where each path is reachable:
  //   * no run found and the monitor's poll cap:
  //     `server/services/deploy-monitor.test.ts`
  //   * the monitor stopping unexpectedly:
  //     `server/services/deploy-request.test.ts` and
  //     `test/integration/http/deployments.test.ts`
  //   * the dispatch failure taking its kind from the classifier above:
  //     `server/services/deploy-dispatch.test.ts`
  // A confirmed workflow failure is deliberately excluded from that set — it is
  // the only kind a repair may act on.
});
