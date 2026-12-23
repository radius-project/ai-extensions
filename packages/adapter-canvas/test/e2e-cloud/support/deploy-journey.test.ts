import { readFileSync } from "node:fs";
import { DELETE_FAILED_STATUS } from "@radius-project/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DELETE_APP_DISPATCHER_FILE,
  DELETE_AWS_FILE,
  DELETE_AZURE_FILE,
  DELETE_ENV_AWS_FILE,
  DELETE_ENV_AZURE_FILE,
  DELETE_ENV_DISPATCHER_FILE,
  DEPLOY_AWS_FILE,
  DEPLOY_AZURE_FILE,
  DEPLOY_DISPATCHER_FILE
} from "../../../src/infra.js";
import { REQUIRED_DEFAULT_BRANCH_WORKFLOWS } from "./create-environment-journey.js";
import {
  azureLifecycleWorkflows,
  deploymentNamespace,
  classifyDeploymentDeletion,
  classifyDeploymentPresence,
  createTolerantProbe,
  DELETE_DEPLOYMENT_WORKFLOW,
  DELETE_ENVIRONMENT_WORKFLOW,
  describeDeployFailure,
  describeProblems,
  findDeleteEnvironmentRefusalProblems,
  findForcedDeleteProblems,
  isSettledDeleteClaimRefusal,
  SETTLED_DELETE_CLAIM_REFUSAL,
  FORCED_DELETE_SKIPPED_NOTICE,
  type ForcedDeleteEvidence,
  findDeployedApplicationProblems,
  findSurvivingArtifactProblems,
  isDeploymentDeletionSettled,
  DELETION_POLL_INTERVAL_MS,
  waitForDeploymentDeletion,
  withReadTimeout,
  isKubernetesWorkloadReady,
  RADIUS_APPLICATION_LABEL,
  radiusApplicationSelector,
  readApplicationNames,
  readDeploymentRows,
  readDeployStatusSnapshot,
  readKubernetesResourceNames,
  readKubernetesWorkloads,
  RADIUS_WORKLOAD_KINDS,
  selectRenderedWorkloads,
  readOptionalDispatchedWorkflowRunId,
  readWorkflowRunStatus,
  quiesceOwnedWorkflowRuns,
  acceptWorkflowCancellation,
  REQUIRED_DELETE_WORKFLOWS,
  REQUIRED_DEPLOY_WORKFLOWS,
  REQUIRED_ENVIRONMENT_VARIABLES,
  REQUIRED_LIFECYCLE_WORKFLOWS,
  REQUIRED_STATE_VARIABLES,
  repositoryListingPath,
  refuseForcedDelete,
  requireDeploymentDeletion,
  requireWorkflowRunId,
  requireSingleApplication,
  SUCCESSFUL_DEPLOY_STATE,
  TERMINAL_DEPLOY_STATES,
  type KubernetesWorkload
} from "./deploy-journey.js";

function workload(
  overrides: Partial<KubernetesWorkload> = {}
): KubernetesWorkload {
  return {
    kind: "Deployment",
    name: "demo-frontend",
    application: "demo",
    desiredReplicas: 1,
    availableReplicas: 1,
    ...overrides
  };
}

function survivingInput(
  overrides: Partial<Parameters<typeof findSurvivingArtifactProblems>[0]> = {}
): Parameters<typeof findSurvivingArtifactProblems>[0] {
  return {
    environmentName: "radtest-env",
    environmentExists: true,
    expectedVariables: new Map(
      REQUIRED_ENVIRONMENT_VARIABLES.map((name) => [name, `${name}-value`])
    ),
    variables: new Map(
      REQUIRED_ENVIRONMENT_VARIABLES.map((name) => [name, `${name}-value`])
    ),
    appIdBefore: "11111111-1111-1111-1111-111111111111",
    appIdAfter: "11111111-1111-1111-1111-111111111111",
    federatedSubjects: ["repo:acme/fixture:ref:refs/heads/main"],
    expectedFederatedSubjects: ["repo:acme/fixture:ref:refs/heads/main"],
    remainingWorkloads: [],
    ...overrides
  };
}

describe("required workflow and variable inventories", () => {
  it("takes the deploy and delete workflow file names from the product", () => {
    expect(REQUIRED_DEPLOY_WORKFLOWS).toEqual([
      DEPLOY_DISPATCHER_FILE,
      DEPLOY_AZURE_FILE
    ]);
    expect(REQUIRED_DELETE_WORKFLOWS).toEqual([
      DELETE_APP_DISPATCHER_FILE,
      DELETE_AZURE_FILE
    ]);
    expect(REQUIRED_LIFECYCLE_WORKFLOWS).toEqual([
      ...REQUIRED_DEFAULT_BRANCH_WORKFLOWS,
      ...[
        ...REQUIRED_DEPLOY_WORKFLOWS,
        ...REQUIRED_DELETE_WORKFLOWS,
        DELETE_ENV_DISPATCHER_FILE,
        DELETE_ENV_AZURE_FILE
      ].map((file) => `.github/workflows/${file}`)
    ]);
  });

  it("requires the AWS workflows too when the Azure journey runs with AWS on", () => {
    expect(azureLifecycleWorkflows(false)).toEqual(
      REQUIRED_LIFECYCLE_WORKFLOWS
    );
    expect(azureLifecycleWorkflows(true)).toEqual([
      ...REQUIRED_LIFECYCLE_WORKFLOWS,
      `.github/workflows/${DEPLOY_AWS_FILE}`,
      `.github/workflows/${DELETE_AWS_FILE}`,
      `.github/workflows/${DELETE_ENV_AWS_FILE}`
    ]);
  });

  it("requires the Radius state variables the workflows read on top of the Azure ones", () => {
    expect(REQUIRED_STATE_VARIABLES).toEqual([
      "RADIUS_STATE_BACKEND",
      "RADIUS_STATE_REGISTRY",
      "RADIUS_STATE_ARCHIVE"
    ]);
    for (const name of REQUIRED_STATE_VARIABLES)
      expect(REQUIRED_ENVIRONMENT_VARIABLES).toContain(name);
    expect(REQUIRED_ENVIRONMENT_VARIABLES).toContain("AZURE_CLIENT_ID");
    expect(REQUIRED_ENVIRONMENT_VARIABLES).toContain("KUBERNETES_NAMESPACE");
  });

  it("treats complete and failed as terminal, and only complete as success", () => {
    expect(TERMINAL_DEPLOY_STATES).toEqual(["complete", "failed"]);
    expect(SUCCESSFUL_DEPLOY_STATE).toBe("complete");
    expect(TERMINAL_DEPLOY_STATES).not.toContain("success");
  });
});

describe("workflow run ownership", () => {
  it("extracts a run id only from the fixture repository", () => {
    expect(
      requireWorkflowRunId(
        "https://github.com/acme/fixture/actions/runs/123",
        "acme/fixture"
      )
    ).toBe("123");
  });

  it.each([
    ["", /did not report/],
    ["https://github.com/other/fixture/actions/runs/123", /did not report/],
    ["https://github.com/acme/fixture/actions/runs/0", /invalid/],
    ["https://github.com/acme/fixture/actions/runs/123/jobs/1", /invalid/]
  ])("rejects unsafe workflow run URL %j", (url, error) => {
    expect(() => requireWorkflowRunId(url, "acme/fixture")).toThrow(error);
  });

  it.each([
    "completed",
    "in_progress",
    "pending",
    "queued",
    "requested",
    "waiting"
  ] as const)("reads the workflow run status %s", (status) => {
    expect(readWorkflowRunStatus({ status: ` ${status} ` })).toBe(status);
  });

  it("reads an optional best-effort dispatch run URL", () => {
    expect(
      readOptionalDispatchedWorkflowRunId(
        { success: true, runUrl: "" },
        "acme/fixture"
      )
    ).toBeUndefined();
    expect(
      readOptionalDispatchedWorkflowRunId({ success: true }, "acme/fixture")
    ).toBeUndefined();
    expect(
      readOptionalDispatchedWorkflowRunId(
        { runUrl: "https://github.com/acme/fixture/actions/runs/456" },
        "acme/fixture"
      )
    ).toBe("456");
  });

  it.each([null, [], { runUrl: 456 }])(
    "rejects malformed optional dispatch response %#",
    (payload) => {
      expect(() =>
        readOptionalDispatchedWorkflowRunId(payload, "acme/fixture")
      ).toThrow();
    }
  );

  it.each([null, {}, { status: 3 }, { status: " " }])(
    "rejects malformed workflow status %#",
    (payload) => {
      expect(() => readWorkflowRunStatus(payload)).toThrow(/no usable status/);
    }
  );

  it("rejects an unknown workflow run status", () => {
    expect(() => readWorkflowRunStatus({ status: "mysterious" })).toThrow(
      /unknown status/
    );
  });

  it("exposes the exact delete dispatcher used for run discovery", () => {
    expect(DELETE_DEPLOYMENT_WORKFLOW).toBe(DELETE_APP_DISPATCHER_FILE);
    expect(DELETE_ENVIRONMENT_WORKFLOW).toBe(DELETE_ENV_DISPATCHER_FILE);
  });

  it("cancels active owned runs and waits for completion", async () => {
    const calls: string[] = [];
    await quiesceOwnedWorkflowRuns(new Set(["11", "12"]), {
      readStatus: async (runId) =>
        runId === "11" ? "completed" : "in_progress",
      cancel: async (runId) => {
        calls.push(`cancel:${runId}`);
      },
      waitUntilCompleted: async (runId) => {
        calls.push(`wait:${runId}`);
      }
    });
    expect(calls).toEqual(["cancel:12", "wait:12"]);
  });

  it("waits for a run that GitHub has not queued before allowing cleanup", async () => {
    const calls: string[] = [];
    await expect(
      quiesceOwnedWorkflowRuns(new Set(["16"]), {
        readStatus: async () => "requested",
        cancel: async () => {
          acceptWorkflowCancellation(
            {
              code: 1,
              stdout: "",
              stderr:
                "gh: Cannot cancel a workflow run that has not been queued yet. (HTTP 409)"
            },
            "cancel 16"
          );
          calls.push("not queued");
        },
        waitUntilCompleted: async () => {
          calls.push("wait for completion");
          throw new Error("still requested");
        }
      })
    ).rejects.toThrow("still requested");
    expect(calls).toEqual(["not queued", "wait for completion"]);
  });

  it("allows cleanup only after the pre-queue run reaches completion", async () => {
    const wait = vi.fn(async () => {});
    await quiesceOwnedWorkflowRuns(new Set(["17"]), {
      readStatus: async () => "requested",
      cancel: async () =>
        acceptWorkflowCancellation(
          {
            code: 1,
            stdout: "",
            stderr:
              "gh: Cannot cancel a workflow run that has not been queued yet. (HTTP 409)"
          },
          "cancel 17"
        ),
      waitUntilCompleted: wait
    });
    expect(wait).toHaveBeenCalledWith("17");
  });

  it("with neverCancel, waits for each active run instead of cancelling it", async () => {
    const calls: string[] = [];
    await quiesceOwnedWorkflowRuns(new Set(["20", "21", "22"]), {
      readStatus: async (runId) =>
        runId === "20" ? "completed" : "in_progress",
      neverCancel: true,
      cancel: async (runId) => {
        calls.push(`cancel:${runId}`);
      },
      waitUntilCompleted: async (runId) => {
        calls.push(`wait:${runId}`);
      }
    });
    expect(calls).toEqual(["wait:21", "wait:22"]);
  });

  it("with neverCancel, fails naming a run still running at the deadline, and leaves it running", async () => {
    const cancel = vi.fn(async () => {});
    const stillRunning = new Error("workflow remained active");
    const failure = await quiesceOwnedWorkflowRuns(new Set(["23"]), {
      readStatus: async () => "in_progress",
      neverCancel: true,
      cancel,
      waitUntilCompleted: async () => {
        throw stillRunning;
      }
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(
      "Workflow run 23 was still running, so it was left to finish rather than cancelled. " +
        "The fixture keeps its state and lease for the cleanup workflow."
    );
    expect((failure as Error).cause).toBe(stillRunning);
    expect(cancel).not.toHaveBeenCalled();
  });

  it("accepts a successful cancellation response", () => {
    expect(() =>
      acceptWorkflowCancellation({ code: 0, stdout: "", stderr: "" }, "cancel")
    ).not.toThrow();
  });

  it("rejects a timed-out cancellation even with a zero exit code", () => {
    expect(() =>
      acceptWorkflowCancellation(
        { code: 0, stdout: "", stderr: "", timedOut: true },
        "cancel"
      )
    ).toThrow(/cancel/);
  });

  it.each([
    ["HTTP 403: cancellation denied", false],
    ["HTTP 409: a different conflict", false],
    [
      "Cannot cancel a workflow run that has not been queued yet. (HTTP 403)",
      false
    ],
    [
      "Cannot cancel a workflow run that has not been queued yet. (HTTP 409)",
      true
    ]
  ])("rejects cancellation failure %s (timedOut=%s)", (stderr, timedOut) => {
    expect(() =>
      acceptWorkflowCancellation(
        { code: 1, stdout: "", stderr, timedOut },
        "cancel"
      )
    ).toThrow(/cancel/);
  });

  it("accepts a cancellation race only after confirming completion", async () => {
    let reads = 0;
    await expect(
      quiesceOwnedWorkflowRuns(new Set(["13"]), {
        readStatus: async () => (++reads === 1 ? "in_progress" : "completed"),
        cancel: async () => {
          throw new Error("already completed");
        },
        waitUntilCompleted: async () => {
          throw new Error("must not wait after confirmed completion");
        }
      })
    ).resolves.toBeUndefined();
  });

  it("propagates cancellation failure while the workflow remains active", async () => {
    const cancellation = new Error("cancellation denied");
    await expect(
      quiesceOwnedWorkflowRuns(new Set(["14"]), {
        readStatus: async () => "in_progress",
        cancel: async () => {
          throw cancellation;
        },
        waitUntilCompleted: async () => undefined
      })
    ).rejects.toBe(cancellation);
  });

  it("propagates failure to confirm terminal completion", async () => {
    const timeout = new Error("workflow remained active");
    await expect(
      quiesceOwnedWorkflowRuns(new Set(["15"]), {
        readStatus: async () => "queued",
        cancel: async () => undefined,
        waitUntilCompleted: async () => {
          throw timeout;
        }
      })
    ).rejects.toBe(timeout);
  });
});

describe("readDeployStatusSnapshot", () => {
  it("reports a completed deploy as terminal and successful", () => {
    const snapshot = readDeployStatusSnapshot({
      status: "complete",
      active: false,
      deployRunUrl: "https://github.com/acme/fixture/actions/runs/1"
    });

    expect(snapshot).toEqual({
      status: "complete",
      terminal: true,
      succeeded: true,
      active: false,
      logs: [],
      error: "",
      errorKind: "",
      runUrl: "https://github.com/acme/fixture/actions/runs/1"
    });
  });

  it("reports a failed deploy as terminal but not successful, carrying its error", () => {
    const snapshot = readDeployStatusSnapshot({
      status: "failed",
      error: "bicep build failed",
      errorKind: "compile"
    });
    expect(snapshot.terminal).toBe(true);
    expect(snapshot.succeeded).toBe(false);
    expect(snapshot.error).toBe("bicep build failed");
    expect(snapshot.errorKind).toBe("compile");
  });

  it("carries the bounded deploy logs returned by the status route", () => {
    const snapshot = readDeployStatusSnapshot({
      status: "failed",
      logs: ["Compiling app.bicep", "Deployment failed"]
    });
    expect(snapshot.logs).toEqual(["Compiling app.bicep", "Deployment failed"]);
  });

  it("treats absent or null deploy logs as an empty list", () => {
    expect(readDeployStatusSnapshot({ status: "idle" }).logs).toEqual([]);
    expect(
      readDeployStatusSnapshot({ status: "idle", logs: null }).logs
    ).toEqual([]);
  });

  it("reports an in-progress deploy as neither terminal nor successful", () => {
    const snapshot = readDeployStatusSnapshot({
      status: "in_progress",
      active: true
    });
    expect(snapshot.terminal).toBe(false);
    expect(snapshot.succeeded).toBe(false);
    expect(snapshot.active).toBe(true);
  });

  it("treats a non-boolean active flag as inactive", () => {
    expect(
      readDeployStatusSnapshot({ status: "idle", active: "yes" }).active
    ).toBe(false);
  });

  it("trims surrounding whitespace before classifying the status", () => {
    const snapshot = readDeployStatusSnapshot({ status: "  complete  " });
    expect(snapshot.status).toBe("complete");
    expect(snapshot.terminal).toBe(true);
  });

  it("treats a null optional field as absent rather than as a value", () => {
    const snapshot = readDeployStatusSnapshot({
      status: "complete",
      error: null,
      errorKind: undefined
    });
    expect(snapshot.error).toBe("");
    expect(snapshot.errorKind).toBe("");
  });

  it.each([
    ["null", null],
    ["an array", []],
    ["a string", "complete"],
    ["a number", 7]
  ])("rejects a payload that is %s", (_label, payload) => {
    expect(() => readDeployStatusSnapshot(payload)).toThrow(
      /not a JSON object/
    );
  });

  it.each([
    ["missing", {}],
    ["not a string", { status: 3 }],
    ["empty", { status: "" }],
    ["only whitespace", { status: "   " }]
  ])("rejects a status that is %s", (_label, payload) => {
    expect(() => readDeployStatusSnapshot(payload)).toThrow(
      /carried no usable "status"/
    );
  });

  it.each(["error", "errorKind", "deployRunUrl"])(
    "rejects a non-string %s rather than silently dropping it",
    (field) => {
      expect(() =>
        readDeployStatusSnapshot({ status: "complete", [field]: 42 })
      ).toThrow(new RegExp(`non-string "${field}"`));
    }
  );

  it("rejects a non-array logs field", () => {
    expect(() =>
      readDeployStatusSnapshot({ status: "failed", logs: "not-an-array" })
    ).toThrow(/non-array "logs"/);
  });

  it("rejects a non-string log entry", () => {
    expect(() =>
      readDeployStatusSnapshot({ status: "failed", logs: ["valid", 42] })
    ).toThrow(/non-string "logs" entry at index 1/);
  });
});

describe("readApplicationNames", () => {
  it("narrows the listing to usable names", () => {
    expect(
      readApplicationNames({
        applications: [{ name: "demo" }, { name: "api" }]
      })
    ).toEqual(["demo", "api"]);
  });

  it("trims a padded name", () => {
    expect(
      readApplicationNames({ applications: [{ name: "  demo  " }] })
    ).toEqual(["demo"]);
  });

  it.each([null, "demo", { name: 4 }, { name: "  " }, {}])(
    "rejects a malformed application entry %#",
    (entry) => {
      expect(() => readApplicationNames({ applications: [entry] })).toThrow(
        /malformed entry at index 0/
      );
    }
  );

  it("rejects an endpoint error instead of accepting a guessed application", () => {
    expect(() =>
      readApplicationNames({
        applications: [{ name: "guessed-repository-name" }],
        error: "app.bicep could not be read"
      })
    ).toThrow(/application listing failed: app\.bicep could not be read/);
  });

  it("rejects a malformed endpoint error", () => {
    expect(() =>
      readApplicationNames({ applications: [], error: { message: "failed" } })
    ).toThrow(/non-string "error"/);
  });

  it.each([
    ["a non-object payload", null],
    ["a payload with no applications key", {}],
    ["a payload whose applications is not an array", { applications: 1 }]
  ])("refuses to read %s as no applications", (_label, payload) => {
    expect(() => readApplicationNames(payload)).toThrow(
      /carried no "applications" array/
    );
  });
});

describe("requireSingleApplication", () => {
  it("returns the fixture's single application", () => {
    expect(requireSingleApplication(["demo"])).toBe("demo");
  });

  it("refuses to deploy when the repository exposes no application", () => {
    expect(() => requireSingleApplication([])).toThrow(
      /exposes no application to deploy/
    );
  });

  it("refuses to pick one of several rather than depending on listing order", () => {
    expect(() => requireSingleApplication(["demo", "api"])).toThrow(
      /exposes 2 applications \(demo, api\)/
    );
  });
});

describe("readDeploymentRows", () => {
  it("narrows well-formed rows and defaults the optional text fields", () => {
    const rows = readDeploymentRows({
      deployments: [
        {
          app: "demo",
          environment: "radtest-env",
          status: "success",
          runUrl: "https://example.invalid/run"
        },
        { app: "other", environment: "radtest-env" }
      ]
    });
    expect(rows).toEqual([
      {
        app: "demo",
        environment: "radtest-env",
        status: "success",
        runUrl: "https://example.invalid/run"
      },
      { app: "other", environment: "radtest-env", status: "", runUrl: "" }
    ]);
  });

  it("returns an empty list for a listing with no deployments", () => {
    expect(readDeploymentRows({ deployments: [] })).toEqual([]);
    expect(
      readDeploymentRows({ deployments: [], environmentDiagnostics: [] })
    ).toEqual([]);
  });

  it("keeps polling after an environment lookup failure instead of declaring deletion complete", async () => {
    const responses = [
      {
        deployments: [],
        environmentDiagnostics: [
          {
            environment: "radtest-env",
            kind: "error",
            message: "Could not identify GitHub deployment 7990692706."
          }
        ]
      },
      {
        deployments: [
          { app: "demo", environment: "radtest-env", status: "deleting" }
        ]
      },
      { deployments: [] }
    ];
    const probe = createTolerantProbe(async () =>
      isDeploymentDeletionSettled(
        classifyDeploymentDeletion(
          classifyDeploymentPresence(
            readDeploymentRows(responses.shift()),
            "demo",
            "radtest-env"
          )
        )
      )
    );
    expect(await probe.read()).toBeUndefined();
    expect(probe.lastFailure()).toContain(
      "Could not identify GitHub deployment"
    );
    expect(await probe.read()).toBe(false);
    expect(await probe.read()).toBe(true);
  });

  it.each([null, {}, [{ kind: "incomplete" }]])(
    "rejects malformed or incomplete environment diagnostics %#",
    (environmentDiagnostics) => {
      expect(() =>
        readDeploymentRows({ deployments: [], environmentDiagnostics })
      ).toThrow(/environment diagnostics/);
    }
  );

  it.each([
    [null, /must be an object/],
    ["demo", /must be an object/],
    [["demo"], /must be an object/],
    [{ app: 1, environment: "radtest-env" }, /must be strings/],
    [{ app: "demo", environment: 2 }, /must be strings/],
    [{ app: "", environment: "radtest-env" }, /canonical non-empty/],
    [{ app: "   ", environment: "radtest-env" }, /canonical non-empty/],
    [{ app: " demo", environment: "radtest-env" }, /canonical non-empty/],
    [{ app: "demo ", environment: "radtest-env" }, /canonical non-empty/],
    [{ app: "demo", environment: "" }, /canonical non-empty/],
    [{ app: "demo", environment: "   " }, /canonical non-empty/],
    [{ app: "demo", environment: " radtest-env" }, /canonical non-empty/],
    [{ app: "demo", environment: "radtest-env " }, /canonical non-empty/],
    [{ app: "demo", environment: "radtest-env", status: 1 }, /"status"/],
    [{ app: "demo", environment: "radtest-env", runUrl: 1 }, /"runUrl"/]
  ])("rejects malformed deployment row %#", (entry, message) => {
    expect(() => readDeploymentRows({ deployments: [entry] })).toThrow(
      message as RegExp
    );
  });

  it("rejects an endpoint error instead of proving false absence", () => {
    expect(() =>
      readDeploymentRows({
        deployments: [],
        error: "GitHub deployments are unavailable"
      })
    ).toThrow(/deployment listing failed: GitHub deployments are unavailable/);
  });

  it("rejects a malformed endpoint error", () => {
    expect(() =>
      readDeploymentRows({ deployments: [], error: { message: "failed" } })
    ).toThrow(/non-string "error"/);
  });

  it.each([
    ["a non-object payload", null],
    ["a payload with no deployments key", {}],
    ["a payload whose deployments is not an array", { deployments: {} }]
  ])("refuses to read %s as an empty listing", (_label, payload) => {
    expect(() => readDeploymentRows(payload)).toThrow(
      /carried no "deployments" array/
    );
  });
});

describe("repositoryListingPath", () => {
  it("scopes application discovery to the encoded repository", () => {
    expect(
      repositoryListingPath("/api/list-applications", "owner/repo name")
    ).toBe("/api/list-applications?repo=owner%2Frepo%20name");
  });

  it("preserves the fresh deployment flag with repository scope", () => {
    expect(
      repositoryListingPath("/api/list-deployments", "owner/repo", true)
    ).toBe("/api/list-deployments?repo=owner%2Frepo&fresh=1");
  });
});

describe("classifyDeploymentPresence", () => {
  const rows = [
    {
      app: "demo",
      environment: "RadTest-Env",
      status: "success",
      runUrl: "https://example.invalid/run"
    }
  ];

  it("reports a matching row with its status and run url", () => {
    expect(classifyDeploymentPresence(rows, "demo", "radtest-env")).toEqual({
      present: true,
      status: "success",
      runUrl: "https://example.invalid/run"
    });
  });

  it("reports absence once the row is gone", () => {
    expect(classifyDeploymentPresence([], "demo", "radtest-env")).toEqual({
      present: false
    });
  });

  it("does not match a different application in the same environment", () => {
    expect(
      classifyDeploymentPresence(rows, "other", "radtest-env").present
    ).toBe(false);
  });

  it("does not match the same application in a different environment", () => {
    expect(classifyDeploymentPresence(rows, "demo", "other-env").present).toBe(
      false
    );
  });
});

describe("classifyDeploymentDeletion", () => {
  const runUrl = "https://example.invalid/run";

  it("settles as deleted once the row is gone", () => {
    const deletion = classifyDeploymentDeletion({ present: false });
    expect(deletion).toEqual({ state: "deleted" });
    expect(isDeploymentDeletionSettled(deletion)).toBe(true);
  });

  it("settles as failed with the run url when the product reports delete-failed", () => {
    const deletion = classifyDeploymentDeletion({
      present: true,
      status: DELETE_FAILED_STATUS,
      runUrl
    });
    expect(deletion).toEqual({
      state: "failed",
      status: "delete-failed",
      runUrl
    });
    expect(isDeploymentDeletionSettled(deletion)).toBe(true);
  });

  it.each(["deleting", "success", "in_progress", "", "Delete-Failed"])(
    "keeps waiting while the row reports %j",
    (status) => {
      const deletion = classifyDeploymentDeletion({
        present: true,
        status,
        runUrl
      });
      expect(deletion).toEqual({ state: "deleting", status });
      expect(isDeploymentDeletionSettled(deletion)).toBe(false);
    }
  );
});

describe("waitForDeploymentDeletion", () => {
  const row = (status: string) => ({
    app: "cloud-e2e",
    environment: "radtest-env",
    status,
    runUrl: "https://example.invalid/run"
  });
  const gap = {
    deployments: [],
    environmentDiagnostics: [
      {
        environment: "radtest-env",
        kind: "error",
        message: "Could not identify GitHub deployment 1."
      }
    ]
  };

  // Answers each read from `script` in turn (the last entry repeats), on a
  // clock only `sleep` moves.
  // A read that stalls until its limit, as the bounded real read does.
  const STALL = Symbol("stall");
  function world(script: readonly unknown[]) {
    let clock = 0;
    const reads: { at: number; fresh: boolean; timeoutMs: number }[] = [];
    const port = {
      readListing: async (fresh: boolean, timeoutMs: number) => {
        reads.push({ at: clock, fresh, timeoutMs });
        const answer = script[Math.min(reads.length - 1, script.length - 1)];
        if (answer === STALL) {
          clock += timeoutMs;
          throw new Error(`stalled for ${timeoutMs} ms`);
        }
        return answer;
      },
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      }
    };
    return { port, reads };
  }
  const input = {
    application: "cloud-e2e",
    environment: "radtest-env",
    timeoutMs: 20 * 60_000
  };

  it("keeps waiting on an earlier run's failed row until this run's own result shows", async () => {
    const failedBy = (runId: string) => ({
      deployments: [
        {
          ...row("delete-failed"),
          runUrl: `https://github.com/owner/repo/actions/runs/${runId}`
        }
      ]
    });
    const retried = world([
      failedBy("41"),
      failedBy("41"),
      { deployments: [] }
    ]);
    await expect(
      waitForDeploymentDeletion(retried.port, { ...input, runId: "42" })
    ).resolves.toEqual({ state: "deleted" });
    expect(retried.reads).toHaveLength(4);

    const failedAgain = world([failedBy("41"), failedBy("42")]);
    await expect(
      waitForDeploymentDeletion(failedAgain.port, { ...input, runId: "42" })
    ).resolves.toEqual({
      state: "failed",
      status: "delete-failed",
      runUrl: "https://github.com/owner/repo/actions/runs/42"
    });

    const stale = world([failedBy("41")]);
    await expect(
      waitForDeploymentDeletion(stale.port, { ...input, runId: "42" })
    ).rejects.toThrow(
      'The listing last reported status "delete-failed (from an earlier run, not 42)".'
    );
  });

  it("settles on any failed row when it doesn't know the run", async () => {
    const { port } = world([{ deployments: [row("delete-failed")] }]);
    await expect(waitForDeploymentDeletion(port, input)).resolves.toMatchObject(
      { state: "failed" }
    );
  });

  it("reads the listing at most 8 times in any minute of a 12-minute delete", async () => {
    const deleting = Array.from({ length: 48 }, () => ({
      deployments: [row("deleting")]
    }));
    const { port, reads } = world([...deleting, { deployments: [] }]);
    await expect(waitForDeploymentDeletion(port, input)).resolves.toEqual({
      state: "deleted"
    });
    expect(DELETION_POLL_INTERVAL_MS).toBe(15_000);
    for (const { at } of reads)
      expect(
        reads.filter((read) => read.at >= at && read.at < at + 60_000).length
      ).toBeLessThanOrEqual(8);
  });

  it("gives each read only the time left before its deadline", async () => {
    const { port, reads } = world([
      { deployments: [row("deleting")] },
      { deployments: [] },
      { deployments: [] }
    ]);
    await waitForDeploymentDeletion(port, input);
    for (const read of reads)
      expect(read.timeoutMs).toBe(input.timeoutMs - read.at);
  });

  it("fails at its own deadline, naming the stall, when a read never answers", async () => {
    const { port, reads } = world([{ deployments: [row("deleting")] }, STALL]);
    await expect(waitForDeploymentDeletion(port, input)).rejects.toThrow(
      `did not settle within 20 minutes. The listing last reported status "deleting".\n  The last attempt failed with: stalled for ${input.timeoutMs - DELETION_POLL_INTERVAL_MS} ms`
    );
    expect(port.now()).toBeLessThanOrEqual(input.timeoutMs);
    expect(reads).toHaveLength(2);
  });

  it("uses the uncached listing only to confirm a settled delete", async () => {
    const { port, reads } = world([
      { deployments: [row("deleting")] },
      { deployments: [] },
      { deployments: [] }
    ]);
    await waitForDeploymentDeletion(port, input);
    expect(reads.map((read) => read.fresh)).toEqual([false, false, true]);
  });

  it("keeps waiting when the uncached read doesn't confirm the cached one", async () => {
    const { port, reads } = world([
      { deployments: [] },
      { deployments: [row("deleting")] },
      { deployments: [] },
      { deployments: [] }
    ]);
    await expect(waitForDeploymentDeletion(port, input)).resolves.toEqual({
      state: "deleted"
    });
    expect(reads.map((read) => read.fresh)).toEqual([false, true, false, true]);
  });

  it("waits through the listing gap while a delete job's record has no status", async () => {
    const { port } = world([
      gap,
      { deployments: [row("deleting")] },
      gap,
      { deployments: [] }
    ]);
    await expect(waitForDeploymentDeletion(port, input)).resolves.toEqual({
      state: "deleted"
    });
  });

  it("settles on delete-failed, confirmed uncached", async () => {
    const { port } = world([{ deployments: [row(DELETE_FAILED_STATUS)] }]);
    await expect(waitForDeploymentDeletion(port, input)).resolves.toEqual({
      state: "failed",
      status: "delete-failed",
      runUrl: "https://example.invalid/run"
    });
  });

  it("times out naming the last status and the last read failure", async () => {
    const { port } = world([{ deployments: [row("deleting")] }, gap]);
    await expect(
      waitForDeploymentDeletion(port, { ...input, timeoutMs: 60_000 })
    ).rejects.toThrow(
      /did not settle within 1 minutes\. The listing last reported status "deleting"\.\n  The last attempt failed with: The deployment listing carried environment diagnostics/
    );
  });
});

describe("withReadTimeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects a read that never answers at the limit, and aborts its signal", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const pending = withReadTimeout(
      (abort) => {
        signal = abort;
        return new Promise<never>(() => {});
      },
      30_000,
      "the deployment listing"
    );
    const failure = expect(pending).rejects.toThrow(
      "Reading the deployment listing took longer than 30 seconds."
    );
    await vi.advanceTimersByTimeAsync(30_000);
    await failure;
    expect(signal?.aborted).toBe(true);
  });

  it("answers a read that finishes in time and leaves no timer behind", async () => {
    vi.useFakeTimers();
    await expect(
      withReadTimeout(async () => "listing", 30_000, "the deployment listing")
    ).resolves.toBe("listing");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes a read's own failure through", async () => {
    const failure = new Error("page closed");
    await expect(
      withReadTimeout(() => Promise.reject(failure), 30_000, "x")
    ).rejects.toBe(failure);
  });
});

describe("requireDeploymentDeletion when the delete must succeed", () => {
  it("accepts a completed delete", () => {
    expect(() =>
      requireDeploymentDeletion({ state: "deleted" }, "deleted", "demo", "dev")
    ).not.toThrow();
  });

  it("fails a delete-failed row with its status and run url", () => {
    expect(() =>
      requireDeploymentDeletion(
        {
          state: "failed",
          status: "delete-failed",
          runUrl: "https://github.com/owner/repo/actions/runs/42"
        },
        "deleted",
        "demo",
        "dev"
      )
    ).toThrow(
      'The delete of deployment "demo" in environment "dev" failed: the deployment listing reports status "delete-failed". ' +
        "Workflow run: https://github.com/owner/repo/actions/runs/42"
    );
  });

  it("says so when a failed row carries no run url", () => {
    expect(() =>
      requireDeploymentDeletion(
        { state: "failed", status: "delete-failed", runUrl: "" },
        "deleted",
        "demo",
        "dev"
      )
    ).toThrow(/Workflow run: <the listing reported no run URL>$/);
  });

  it("refuses a delete that has not settled", () => {
    expect(() =>
      requireDeploymentDeletion(
        { state: "deleting", status: "deleting" },
        "deleted",
        "demo",
        "dev"
      )
    ).toThrow(
      /had not settled: the deployment listing still reports status "deleting"/
    );
  });

  it("names an empty status rather than printing nothing", () => {
    expect(() =>
      requireDeploymentDeletion(
        { state: "deleting", status: "" },
        "deleted",
        "demo",
        "dev"
      )
    ).toThrow(/still reports status "<empty>"/);
  });

  it("refuses when the listing was never read successfully", () => {
    expect(() =>
      requireDeploymentDeletion(undefined, "deleted", "demo", "dev")
    ).toThrow(
      'The delete of deployment "demo" in environment "dev" was never observed in the deployment listing.'
    );
  });
});

describe("requireDeploymentDeletion when the delete must fail", () => {
  const failed = {
    state: "failed",
    status: "delete-failed",
    runUrl: "https://github.com/owner/repo/actions/runs/42"
  } as const;

  it("accepts a delete-failed row when the delete is expected to fail", () => {
    expect(() =>
      requireDeploymentDeletion(failed, "failed", "demo", "dev")
    ).not.toThrow();
  });

  it("fails a delete that succeeded when it was expected to fail", () => {
    expect(() =>
      requireDeploymentDeletion({ state: "deleted" }, "failed", "demo", "dev")
    ).toThrow(
      'The delete of deployment "demo" in environment "dev" succeeded, but it was expected to fail and leave a "delete-failed" row.'
    );
  });
});

describe("refuseForcedDelete", () => {
  const ordinary = {
    forcePromptShown: false,
    requestBodies: [{ force: false }, "not an object"],
    forcedResultReads: 0
  };

  it("accepts an ordinary delete", () => {
    expect(() => refuseForcedDelete(ordinary, "demo", "dev")).not.toThrow();
  });

  it.each([
    [
      { ...ordinary, forcePromptShown: true },
      'The canvas offered to force the delete of deployment "demo" in environment "dev" instead of confirming an ordinary delete.'
    ],
    [
      { ...ordinary, requestBodies: [{ force: true }] },
      'The canvas sent the delete of deployment "demo" in environment "dev" as a forced delete.'
    ],
    [
      { ...ordinary, forcedResultReads: 1 },
      `The canvas read a forced delete's result for the delete of deployment "demo" in environment "dev".`
    ]
  ])("refuses a forced delete (%#)", (evidence, message) => {
    expect(() => refuseForcedDelete(evidence, "demo", "dev")).toThrow(
      `${message} Only the force-delete case forces a delete; the Cloud E2E cleanup workflow removes what is left.`
    );
  });
});

describe("isSettledDeleteClaimRefusal", () => {
  it("is the canvas's own answer after a delete it started finished", () => {
    const binding = readFileSync(
      new URL(
        "../../../src/server/services/application-delete-binding.ts",
        import.meta.url
      ),
      "utf8"
    ).replace(/"\s*\n\s*"/g, "");
    expect(binding).toContain(`"${SETTLED_DELETE_CLAIM_REFUSAL}"`);
  });

  it("accepts only that 409", () => {
    expect(
      isSettledDeleteClaimRefusal(409, { error: SETTLED_DELETE_CLAIM_REFUSAL })
    ).toBe(true);
    expect(
      isSettledDeleteClaimRefusal(500, { error: SETTLED_DELETE_CLAIM_REFUSAL })
    ).toBe(false);
    expect(
      isSettledDeleteClaimRefusal(409, {
        error:
          "The original delete may still be in progress (c-1). The target remains blocked. Radius did not resend it."
      })
    ).toBe(false);
    expect(isSettledDeleteClaimRefusal(409, undefined)).toBe(false);
    expect(isSettledDeleteClaimRefusal(409, "not an object")).toBe(false);
  });
});

describe("findForcedDeleteProblems", () => {
  const DEPLOYMENT =
    "/planes/radius/local/resourceGroups/default/providers/Microsoft.Resources/deployments/recipe1797916298178860950";
  const RUN = "https://github.com/owner/fixture/actions/runs/77";
  const forced: ForcedDeleteEvidence = {
    dialogDeployments: [DEPLOYMENT],
    requestBody: { force: true, application: "demo" },
    runUrl: RUN,
    forcedResultRunUrls: [RUN],
    status: `Deployment of application demo in environment dev has been successfully deleted. ${FORCED_DELETE_SKIPPED_NOTICE}, so resources they created may remain: ${DEPLOYMENT}. Check your cloud provider for them and remove them by hand.`
  };
  const subject = 'the forced delete of deployment "demo" in environment "dev"';
  const problems = (evidence: ForcedDeleteEvidence) =>
    findForcedDeleteProblems(evidence, DEPLOYMENT, "demo", "dev");

  it("accepts a forced delete that offered, sent, and reported the deployment", () => {
    expect(problems(forced)).toEqual([]);
  });

  it("refuses a dialog that listed another deployment, or none", () => {
    const other = DEPLOYMENT.replace("recipe1797", "recipe2797");
    expect(problems({ ...forced, dialogDeployments: [other] })).toEqual([
      `The force dialog for ${subject} didn't list recipe deployment ${DEPLOYMENT}; it listed ${other}.`
    ]);
    expect(problems({ ...forced, dialogDeployments: [] })).toEqual([
      `The force dialog for ${subject} didn't list recipe deployment ${DEPLOYMENT}; it listed none.`
    ]);
  });

  it.each([{ force: false }, {}, "not an object", undefined])(
    "refuses a request that wasn't forced (%j)",
    (requestBody) => {
      expect(problems({ ...forced, requestBody })).toEqual([
        `The canvas didn't send ${subject} with force.`
      ]);
    }
  );

  it("refuses a dispatch with no run URL, since the skipped list then can't be read", () => {
    expect(
      problems({ ...forced, runUrl: "", forcedResultRunUrls: [] })
    ).toEqual([
      `The dispatch of ${subject} answered with no workflow run URL, so the canvas can't read which recipe deployments Radius skipped.`
    ]);
  });

  it("refuses a page that read another run's result, or none", () => {
    const other = RUN.replace("/77", "/78");
    for (const forcedResultRunUrls of [[other], []])
      expect(problems({ ...forced, forcedResultRunUrls })).toEqual([
        `The canvas never read the result of ${subject} from run ${RUN}.`
      ]);
  });

  it("refuses a status that never reported the deletion or the skipped deployment", () => {
    const status = "Force deleting deployment of application demo…";
    expect(problems({ ...forced, status })).toEqual([
      `The Deployments page didn't report ${subject} as done: "${status}".`,
      `The Deployments page didn't list recipe deployment ${DEPLOYMENT} as skipped by ${subject}: "${status}".`
    ]);
  });

  it("refuses a status that points to the run instead of listing the deployment", () => {
    const status =
      "Deployment of application demo in environment dev has been successfully deleted. Check the delete workflow run for recipe deployments Radius skipped.";
    expect(problems({ ...forced, status })).toEqual([
      `The Deployments page didn't list recipe deployment ${DEPLOYMENT} as skipped by ${subject}: "${status}".`
    ]);
  });
});

describe("createTolerantProbe", () => {
  it("passes a successful reading straight through", async () => {
    const probe = createTolerantProbe(async () => "ready");
    expect(await probe.read()).toBe("ready");
    expect(probe.lastFailure()).toBe("");
  });

  it("reports an unreadable answer as undefined so polling continues", async () => {
    const probe = createTolerantProbe(async () => {
      throw new Error("The list-deployments endpoint failed: not identifiable");
    });
    expect(await probe.read()).toBeUndefined();
    expect(probe.lastFailure()).toMatch(/not identifiable/);
  });

  it("forgets a failure once a later attempt succeeds", async () => {
    let attempt = 0;
    const probe = createTolerantProbe(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("transient");
      return "ready";
    });
    await probe.read();
    expect(await probe.read()).toBe("ready");
    expect(probe.lastFailure()).toBe("");
  });

  it("describes a thrown non-error rather than reporting no failure", async () => {
    const probe = createTolerantProbe(async () => {
      throw "listing rejected";
    });
    await probe.read();
    expect(probe.lastFailure()).toBe("listing rejected");
  });

  it("puts the last failure back into a timeout", async () => {
    const probe = createTolerantProbe(async () => {
      throw new Error("endpoint down");
    });
    await probe.read();
    const explained = probe.explain(new Error("Timed out waiting"));
    expect(explained).toBeInstanceOf(Error);
    expect((explained as Error).message).toMatch(/Timed out waiting/);
    expect((explained as Error).message).toMatch(/endpoint down/);
    expect((explained as Error).cause).toBeInstanceOf(Error);
  });

  it("leaves a failure that is not a polling timeout exactly as it is", async () => {
    const probe = createTolerantProbe(async () => "ready");
    await probe.read();
    const assertion = new Error("expected false, received true");
    expect(probe.explain(assertion)).toBe(assertion);
  });
});

describe("deploymentNamespace", () => {
  it("uses the environment namespace the recipe renders into, normalized", () => {
    expect(deploymentNamespace("RadTest-NS")).toBe("radtest-ns");
  });

  it("trims the namespace", () => {
    expect(deploymentNamespace("  default  ")).toBe("default");
  });

  it.each([
    ["empty environment namespace", ""],
    ["environment namespace of whitespace", "   "]
  ])("rejects an %s", (_label, namespace) => {
    expect(() => deploymentNamespace(namespace)).toThrow(
      /environment namespace is empty/
    );
  });

  it("accepts a namespace of exactly the 63-character limit", () => {
    expect(deploymentNamespace("a".repeat(63))).toHaveLength(63);
  });

  it("rejects a namespace one character over the limit Kubernetes accepts", () => {
    expect(() => deploymentNamespace("a".repeat(64))).toThrow(
      /is 64 characters; Kubernetes rejects anything longer than 63/
    );
  });
});

describe("radiusApplicationSelector", () => {
  it("selects on the label Radius stamps on rendered workloads", () => {
    expect(radiusApplicationSelector("Demo")).toBe(
      `${RADIUS_APPLICATION_LABEL}=demo`
    );
  });

  it("refuses to build a selector that would match every workload", () => {
    expect(() => radiusApplicationSelector("  ")).toThrow(
      /application name is empty/
    );
  });
});

describe("readKubernetesWorkloads", () => {
  it("narrows a listing into names, labels and replica counts", () => {
    expect(
      readKubernetesWorkloads({
        items: [
          {
            kind: "Deployment",
            metadata: {
              name: "  demo-frontend  ",
              labels: { [RADIUS_APPLICATION_LABEL]: "demo" }
            },
            spec: { replicas: 2 },
            status: { availableReplicas: 2 }
          }
        ]
      })
    ).toEqual([
      {
        kind: "Deployment",
        name: "demo-frontend",
        application: "demo",
        desiredReplicas: 2,
        availableReplicas: 2
      }
    ]);
  });

  it("returns an empty list for an empty listing", () => {
    expect(readKubernetesWorkloads({ items: [] })).toEqual([]);
  });

  it("reports an unlabelled workload with no application rather than guessing one", () => {
    const [parsed] = readKubernetesWorkloads({
      items: [{ metadata: { name: "orphan" } }]
    });
    expect(parsed?.application).toBe("");
  });

  it("ignores a non-string application label", () => {
    const [parsed] = readKubernetesWorkloads({
      items: [
        {
          metadata: {
            name: "orphan",
            labels: { [RADIUS_APPLICATION_LABEL]: 5 }
          }
        }
      ]
    });
    expect(parsed?.application).toBe("");
  });

  it.each([
    ["missing", {}],
    ["not a number", { replicas: "2", availableReplicas: "2" }],
    [
      "not finite",
      { replicas: Number.NaN, availableReplicas: Number.POSITIVE_INFINITY }
    ]
  ])("counts replicas as zero when they are %s", (_label, counts) => {
    const [parsed] = readKubernetesWorkloads({
      items: [
        {
          metadata: { name: "demo-frontend" },
          spec: { replicas: (counts as Record<string, unknown>).replicas },
          status: {
            availableReplicas: (counts as Record<string, unknown>)
              .availableReplicas
          }
        }
      ]
    });
    expect(parsed?.desiredReplicas).toBe(0);
    expect(parsed?.availableReplicas).toBe(0);
  });

  it.each([
    ["a non-object payload", null, /not a JSON object/],
    ["a payload with no items", {}, /carried no "items" array/],
    [
      "a payload whose items is not an array",
      { items: 3 },
      /carried no "items" array/
    ],
    ["a non-object entry", { items: [null] }, /non-object entry at index 0/],
    [
      "an entry with no metadata",
      { items: [{}] },
      /entry at index 0 with no usable "metadata.name"/
    ],
    [
      "an entry with a non-string name",
      { items: [{ metadata: { name: 4 } }] },
      /entry at index 0 with no usable "metadata.name"/
    ],
    [
      "an entry with a blank name",
      { items: [{ metadata: { name: "  " } }] },
      /entry at index 0 with no usable "metadata.name"/
    ]
  ])("refuses to read %s as no workloads", (_label, payload, expected) => {
    expect(() => readKubernetesWorkloads(payload)).toThrow(expected);
  });

  it("reads a DaemonSet's counts from its own status fields", () => {
    const [parsed] = readKubernetesWorkloads({
      items: [
        {
          kind: "DaemonSet",
          metadata: { name: "demo-agent" },
          spec: { replicas: 0 },
          status: { desiredNumberScheduled: 3, numberAvailable: 3 }
        }
      ]
    });
    expect(parsed).toMatchObject({
      kind: "DaemonSet",
      desiredReplicas: 3,
      availableReplicas: 3
    });
  });

  it("records an unlabelled kind as empty rather than inventing one", () => {
    const [parsed] = readKubernetesWorkloads({
      items: [{ metadata: { name: "demo-frontend" } }]
    });
    expect(parsed?.kind).toBe("");
  });

  it("names the offending index rather than the first one", () => {
    expect(() =>
      readKubernetesWorkloads({
        items: [{ metadata: { name: "ok" } }, null]
      })
    ).toThrow(/non-object entry at index 1/);
  });
});

describe("findDeleteEnvironmentRefusalProblems", () => {
  const refusal = (
    overrides: Partial<
      Parameters<typeof findDeleteEnvironmentRefusalProblems>[0]
    > = {}
  ): Parameters<typeof findDeleteEnvironmentRefusalProblems>[0] => ({
    status: 409,
    payload: {
      error:
        'Application "demo" is still deployed to environment "radtest-env". Delete the application deployment first, then delete the environment.',
      code: "app-deployed",
      app: "demo",
      environment: "radtest-env"
    },
    application: "demo",
    environmentName: "radtest-env",
    environmentExists: true,
    ...overrides
  });

  it("accepts a refusal that names the application and leaves the environment standing", () => {
    expect(findDeleteEnvironmentRefusalProblems(refusal())).toEqual([]);
  });

  it("reports a delete that was allowed while an application was still deployed", () => {
    const problems = findDeleteEnvironmentRefusalProblems(
      refusal({ status: 200, payload: { success: true } })
    );
    expect(problems[0]).toMatch(/answered 200, not 409/);
    expect(problems[0]).toMatch(/never orphaned/);
  });

  it("stops at a payload it cannot inspect", () => {
    const problems = findDeleteEnvironmentRefusalProblems(
      refusal({ payload: "conflict" })
    );
    expect(problems).toEqual([
      "The refusal carried no JSON object to inspect."
    ]);
  });

  it("reports a refusal the browser cannot tell apart from another conflict", () => {
    const problems = findDeleteEnvironmentRefusalProblems(
      refusal({
        payload: {
          error: 'Application "demo" is still deployed.',
          code: "conflict",
          app: "demo"
        }
      })
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/reported code "conflict"/);
  });

  it.each([
    ["no message at all", { code: "app-deployed", app: "demo" }],
    ["an empty message", { error: "  ", code: "app-deployed", app: "demo" }]
  ])("reports a refusal carrying %s", (_label, payload) => {
    const problems = findDeleteEnvironmentRefusalProblems(refusal({ payload }));
    expect(problems).toEqual([
      "The refusal carried no error message to show the user."
    ]);
  });

  it("reports a message that never names the application to delete first", () => {
    const problems = findDeleteEnvironmentRefusalProblems(
      refusal({
        payload: {
          error: "Something is still deployed.",
          code: "app-deployed",
          app: "demo"
        }
      })
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/does not name application "demo"/);
  });

  it("reports a refusal naming a different application than the deploy created", () => {
    const problems = findDeleteEnvironmentRefusalProblems(
      refusal({
        payload: {
          error: 'Application "demo" is still deployed.',
          code: "app-deployed",
          app: "other"
        }
      })
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/named application "other"/);
  });

  it("reports a guard that refused and deleted the environment anyway", () => {
    const problems = findDeleteEnvironmentRefusalProblems(
      refusal({ environmentExists: false })
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/worse than no guard/);
  });
});

describe("selectRenderedWorkloads", () => {
  const labels = { "radapp.io/application": "cloud-e2e" };
  const item = (kind: string, name: string, extra: object = {}) => ({
    kind,
    metadata: { name, labels },
    ...extra
  });

  it("judges a running app on its rendered kinds, not the ReplicaSets, Pods, and ServiceAccounts a wider listing returns", () => {
    // Run 12's listing of the cleanup kinds, with a healthy client.
    const listed = readKubernetesWorkloads({
      items: [
        item("Deployment", "mysql-client", {
          spec: { replicas: 1 },
          status: { availableReplicas: 1 }
        }),
        item("ServiceAccount", "radius-app-mysql-client"),
        item("ReplicaSet", "mysql-client-86cb6575b6", {
          spec: { replicas: 1 },
          status: { availableReplicas: 1 }
        }),
        item("Pod", "mysql-client-86cb6575b6-4gwxn")
      ]
    });
    const check = (workloads: typeof listed) =>
      findDeployedApplicationProblems({
        application: "cloud-e2e",
        namespace: "default-cloud-e2e",
        namespaceExists: true,
        workloads
      });
    expect(check(listed)).toHaveLength(2);
    expect(check(selectRenderedWorkloads(listed))).toEqual([]);
  });

  it("keeps every kind Radius renders", () => {
    const kinds = [
      "Deployment",
      "StatefulSet",
      "DaemonSet",
      "Service",
      "HorizontalPodAutoscaler"
    ];
    expect(kinds).toHaveLength(RADIUS_WORKLOAD_KINDS.length);
    const workloads = kinds.map((kind) => ({
      kind,
      name: kind,
      application: "cloud-e2e",
      desiredReplicas: 1,
      availableReplicas: 0
    }));
    expect(selectRenderedWorkloads(workloads)).toEqual(workloads);
  });
});

describe("findDeployedApplicationProblems", () => {
  it("accepts a namespace holding a running workload for the application", () => {
    expect(
      findDeployedApplicationProblems({
        application: "demo",
        namespace: "ns-demo",
        namespaceExists: true,
        workloads: [workload()]
      })
    ).toEqual([]);
  });

  it("matches the application label without regard to case", () => {
    expect(
      findDeployedApplicationProblems({
        application: "Demo",
        namespace: "ns-demo",
        namespaceExists: true,
        workloads: [workload({ application: "demo" })]
      })
    ).toEqual([]);
  });

  it("reports a missing namespace as the deploy never reaching the cluster, and stops there", () => {
    const problems = findDeployedApplicationProblems({
      application: "demo",
      namespace: "ns-demo",
      namespaceExists: false,
      workloads: []
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/does not exist on the target cluster/);
    expect(problems[0]).toMatch(/ephemeral control plane/);
  });

  it("distinguishes an empty namespace from one holding unrelated workloads", () => {
    const empty = findDeployedApplicationProblems({
      application: "demo",
      namespace: "ns-demo",
      namespaceExists: true,
      workloads: []
    });
    expect(empty).toHaveLength(1);
    expect(empty[0]).toMatch(/The namespace is empty/);

    const unrelated = findDeployedApplicationProblems({
      application: "demo",
      namespace: "ns-demo",
      namespaceExists: true,
      workloads: [workload({ name: "stray", application: "other" })]
    });
    expect(unrelated).toHaveLength(1);
    expect(unrelated[0]).toMatch(/1 unrelated workload\(s\): "stray"/);
  });

  it("reports every workload that applied but never became available", () => {
    const problems = findDeployedApplicationProblems({
      application: "demo",
      namespace: "ns-demo",
      namespaceExists: true,
      workloads: [
        workload({
          name: "frontend",
          availableReplicas: 0,
          desiredReplicas: 1
        }),
        workload({ name: "backend", availableReplicas: 0, desiredReplicas: 2 }),
        workload({ name: "partial", availableReplicas: 1, desiredReplicas: 2 }),
        workload({
          name: "scaled-down",
          availableReplicas: 0,
          desiredReplicas: 0
        }),
        workload({ name: "worker" })
      ]
    });
    expect(problems).toHaveLength(4);
    expect(problems[0]).toMatch(
      /"frontend" applied but has 0 available replica\(s\) of 1 desired/
    );
    expect(problems[1]).toMatch(/"backend"/);
    expect(problems[2]).toMatch(/"partial"/);
    expect(problems[3]).toMatch(/"scaled-down"/);
  });
});

describe("isKubernetesWorkloadReady", () => {
  it.each([
    ["ready", 1, 1, true],
    ["over-available", 3, 2, true],
    ["partially available", 1, 2, false],
    ["unavailable", 0, 1, false],
    ["scaled to zero", 0, 0, false]
  ])(
    "classifies %s workloads",
    (_label, availableReplicas, desiredReplicas, expected) => {
      expect(
        isKubernetesWorkloadReady(
          workload({ availableReplicas, desiredReplicas })
        )
      ).toBe(expected);
    }
  );

  it.each(["Service", "HorizontalPodAutoscaler", "Secret", "ConfigMap"])(
    "counts an existing %s as ready because it has no replicas to await",
    (kind) => {
      expect(
        isKubernetesWorkloadReady(
          workload({ kind, desiredReplicas: 0, availableReplicas: 0 })
        )
      ).toBe(true);
    }
  );

  it("still awaits replicas for a kind it does not recognise", () => {
    expect(
      isKubernetesWorkloadReady(
        workload({ kind: "Job", desiredReplicas: 1, availableReplicas: 0 })
      )
    ).toBe(false);
  });
});

describe("findSurvivingArtifactProblems", () => {
  it("accepts an environment, identity and cluster left in the required state", () => {
    expect(findSurvivingArtifactProblems(survivingInput())).toEqual([]);
  });

  it("reports a deleted environment and does not then audit its variables", () => {
    const problems = findSurvivingArtifactProblems(
      survivingInput({ environmentExists: false, variables: new Map() })
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/no longer exists/);
    expect(problems[0]).toMatch(/delete-environment journey's job/);
  });

  it("reports a removed environment variable", () => {
    const variables = new Map(survivingInput().variables);
    variables.delete("RADIUS_STATE_ARCHIVE");
    const problems = findSurvivingArtifactProblems(
      survivingInput({ variables })
    );
    expect(problems).toEqual([
      "Environment variable RADIUS_STATE_ARCHIVE was removed by the delete; the environment can no longer deploy."
    ]);
  });

  it("reports a variable that survived but was emptied", () => {
    const variables = new Map(survivingInput().variables);
    variables.set("AZURE_CLIENT_ID", "   ");
    const problems = findSurvivingArtifactProblems(
      survivingInput({ variables })
    );
    expect(problems).toEqual([
      "Environment variable AZURE_CLIENT_ID changed across the delete; the surviving environment no longer matches " +
        "the configuration stage one proved."
    ]);
  });

  it("reports a variable whose non-empty value changed", () => {
    const variables = new Map(survivingInput().variables);
    variables.set("AZURE_AKS_CLUSTER_NAME", "different-cluster");
    expect(
      findSurvivingArtifactProblems(survivingInput({ variables }))
    ).toEqual([
      "Environment variable AZURE_AKS_CLUSTER_NAME changed across the delete; the surviving environment no longer " +
        "matches the configuration stage one proved."
    ]);
  });

  it("reports removal of a captured product variable outside the required inventory", () => {
    const expectedVariables = new Map(survivingInput().expectedVariables);
    expectedVariables.set("RADIUS_MANAGED", "true");
    expect(
      findSurvivingArtifactProblems(
        survivingInput({
          expectedVariables,
          variables: survivingInput().variables
        })
      )
    ).toEqual([
      "Environment variable RADIUS_MANAGED was removed by the delete; the environment can no longer deploy."
    ]);
  });

  it("reports changes to a captured product variable outside the required inventory", () => {
    const expectedVariables = new Map(survivingInput().expectedVariables);
    const variables = new Map(survivingInput().variables);
    expectedVariables.set("RADIUS_CREDENTIAL_PROFILE", "cloud-e2e");
    variables.set("RADIUS_CREDENTIAL_PROFILE", "other");
    expect(
      findSurvivingArtifactProblems(
        survivingInput({ expectedVariables, variables })
      )
    ).toEqual([
      "Environment variable RADIUS_CREDENTIAL_PROFILE changed across the delete; the surviving environment no longer matches the configuration stage one proved."
    ]);
  });

  it("refuses to claim survival without a stage-one variable value", () => {
    const expectedVariables = new Map(survivingInput().expectedVariables);
    expectedVariables.delete("AZURE_RESOURCE_GROUP");
    expect(
      findSurvivingArtifactProblems(survivingInput({ expectedVariables }))
    ).toEqual([
      "Stage one did not record environment variable AZURE_RESOURCE_GROUP, so its survival cannot be proved."
    ]);
  });

  it("reports a deleted Entra application", () => {
    const problems = findSurvivingArtifactProblems(
      survivingInput({ appIdAfter: "  " })
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/no longer exists/);
    expect(problems[0]).toMatch(/must not touch the identity/);
  });

  describe("readKubernetesResourceNames", () => {
    it("reads kind-qualified deployment and pod names", () => {
      expect(
        readKubernetesResourceNames({
          items: [
            { kind: "Deployment", metadata: { name: "frontend" } },
            { kind: "Pod", metadata: { name: "frontend-abc" } }
          ]
        })
      ).toEqual(["Deployment/frontend", "Pod/frontend-abc"]);
    });

    it("accepts a resource without a kind and trims its name", () => {
      expect(
        readKubernetesResourceNames({
          items: [{ metadata: { name: " frontend " } }]
        })
      ).toEqual(["frontend"]);
    });

    it.each([
      [[], "not a JSON object"],
      [{}, 'no "items" array'],
      [{ items: [null] }, "non-object entry at index 0"],
      [{ items: [{ metadata: {} }] }, 'no usable "metadata.name"']
    ])("rejects malformed resource listings", (payload, message) => {
      expect(() => readKubernetesResourceNames(payload)).toThrow(message);
    });
  });

  it("reports an Entra application replaced by a different one", () => {
    const problems = findSurvivingArtifactProblems(
      survivingInput({
        appIdAfter: "22222222-2222-2222-2222-222222222222"
      })
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/changed from 1111.* to 2222/);
  });

  it("accepts the same application id reported in a different case", () => {
    expect(
      findSurvivingArtifactProblems(
        survivingInput({
          appIdBefore: "AAAAAAAA-1111-1111-1111-111111111111",
          appIdAfter: " aaaaaaaa-1111-1111-1111-111111111111 "
        })
      )
    ).toEqual([]);
  });

  it("reports a federated credential subject the delete removed", () => {
    const problems = findSurvivingArtifactProblems(
      survivingInput({
        federatedSubjects: [],
        expectedFederatedSubjects: ["repo:acme/fixture:ref:refs/heads/main"]
      })
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/can no longer exchange a GitHub token/);
  });

  it("reports a case-mutated federated credential subject", () => {
    const problems = findSurvivingArtifactProblems(
      survivingInput({
        federatedSubjects: ["REPO:ACME/FIXTURE:REF:REFS/HEADS/MAIN"],
        expectedFederatedSubjects: ["repo:acme/fixture:ref:refs/heads/main"]
      })
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/can no longer exchange a GitHub token/);
  });

  it("reports every workload the delete failed to tear down", () => {
    const problems = findSurvivingArtifactProblems(
      survivingInput({
        remainingWorkloads: [
          workload({ name: "frontend" }),
          workload({ name: "backend" })
        ]
      })
    );
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/"frontend" is still labelled/);
    expect(problems[1]).toMatch(/"backend" is still labelled/);
  });
});

describe("describeDeployFailure", () => {
  it("reports the state, kind, error, run url and the tail of the logs", () => {
    const message = describeDeployFailure(
      {
        status: "failed",
        terminal: true,
        succeeded: false,
        active: false,
        logs: [],
        error: "deployment failed",
        errorKind: "deploy",
        runUrl: "https://example.invalid/run"
      },
      ["first", "second"]
    );
    expect(message).toContain('finished in state "failed" (deploy)');
    expect(message).toContain(": deployment failed");
    expect(message).toContain("Workflow run: https://example.invalid/run");
    expect(message).toContain("Last 2 log line(s):");
    expect(message).toContain("  first");
  });

  it("keeps only the last twenty log lines", () => {
    const message = describeDeployFailure(
      {
        status: "failed",
        terminal: true,
        succeeded: false,
        active: false,
        logs: [],
        error: "",
        errorKind: "",
        runUrl: ""
      },
      Array.from({ length: 25 }, (_value, index) => `line-${index}`)
    );
    expect(message).toContain("Last 20 log line(s):");
    expect(message).toContain("line-24");
    expect(message).not.toContain("line-4\n");
  });

  it("says plainly when a deploy produced no logs and no error detail", () => {
    const message = describeDeployFailure(
      {
        status: "failed",
        terminal: true,
        succeeded: false,
        active: false,
        logs: [],
        error: "",
        errorKind: "",
        runUrl: ""
      },
      []
    );
    expect(message).toBe(
      'The deploy finished in state "failed".\nThe deploy produced no log lines at all.'
    );
  });
});

describe("describeProblems", () => {
  it("returns nothing when there is nothing wrong", () => {
    expect(describeProblems("Stage two failed:", [])).toBe("");
  });

  it("renders each problem under the headline", () => {
    expect(describeProblems("Stage two failed:", ["one", "two"])).toBe(
      "Stage two failed:\n  - one\n  - two"
    );
  });
});
