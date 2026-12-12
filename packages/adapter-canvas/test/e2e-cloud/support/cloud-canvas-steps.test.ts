import { describe, expect, it } from "vitest";
import {
  beginTrackedDispatch,
  createWorkflowRunLedger,
  discoverNewWorkflowRunId,
  isDispatchServerError,
  settleEnvironmentDeletion,
  trackFinishedDeploy,
  WorkflowRunNotFoundError,
  type EnvironmentDeletionAttempt
} from "./cloud-canvas-steps.js";
import type { OperationSnapshot } from "./create-environment-journey.js";
import type { DeployStatusSnapshot } from "./deploy-journey.js";

// Every deploy, delete, and verify dispatch goes through these, and teardown
// keeps the fixture's state and lease while the ledger says untracked.
describe("beginTrackedDispatch", () => {
  it("records the run it finds, in the stage too, and clears the mark it set", async () => {
    const runs = createWorkflowRunLedger();
    const stage = new Set<string>();
    const dispatch = beginTrackedDispatch(runs, stage);
    expect(runs.untracked).toBe(true);

    await expect(dispatch.track(async () => "41")).resolves.toBe("41");
    expect(runs).toEqual({ owned: new Set(["41"]), untracked: false });
    expect(stage).toEqual(new Set(["41"]));
  });

  // The click's response failing, or a wait timing out, throws before the
  // run is found, so nothing calls track.
  it("stays untracked when the dispatch fails before its run is found", () => {
    const runs = createWorkflowRunLedger();
    beginTrackedDispatch(runs);
    expect(runs).toEqual({ owned: new Set(), untracked: true });
  });

  it("stays untracked, records nothing, and rethrows when finding the run fails", async () => {
    const runs = createWorkflowRunLedger();
    const stage = new Set<string>();
    const dispatch = beginTrackedDispatch(runs, stage);
    const failure = new Error("no new delete-application.yml run appeared");

    await expect(dispatch.track(() => Promise.reject(failure))).rejects.toBe(
      failure
    );
    expect(runs).toEqual({ owned: new Set(), untracked: true });
    expect(stage).toEqual(new Set());
  });

  it("keeps an earlier dispatch untracked after a later one is found", async () => {
    const runs = createWorkflowRunLedger();
    beginTrackedDispatch(runs);
    const later = beginTrackedDispatch(runs);

    await later.track(() => "42");
    expect(runs).toEqual({ owned: new Set(["42"]), untracked: true });
  });

  it("stays tracked when a later read of the same run fails", async () => {
    const runs = createWorkflowRunLedger();
    const dispatch = beginTrackedDispatch(runs);
    await dispatch.track(() => "43");

    await expect(
      dispatch.track(() => {
        throw new Error("transient");
      })
    ).rejects.toThrow("transient");
    expect(runs).toEqual({ owned: new Set(["43"]), untracked: false });
  });
});

describe("discoverNewWorkflowRunId", () => {
  const TIMEOUT_MS = 50;
  const INTERVAL_MS = 30;
  // The first reading starts the window; later ones say how long it ran.
  const clock = (elapsedMs: number) => {
    let reads = 0;
    return () => (reads++ === 0 ? 1_000 : 1_000 + elapsedMs);
  };
  const discover = (
    readRunIds: () => Promise<ReadonlySet<string>>,
    now = clock(TIMEOUT_MS)
  ): Promise<string> =>
    discoverNewWorkflowRunId(
      { runGh: () => Promise.reject(new Error("unexpected gh call")) },
      "contoso/fixture",
      "delete-environment.yml",
      new Set(["1"]),
      { readRunIds, timeoutMs: TIMEOUT_MS, intervalMs: INTERVAL_MS, now }
    );

  it("answers with the one new run", async () => {
    await expect(discover(async () => new Set(["1", "2"]))).resolves.toBe("2");
  });

  it("reports no run when GitHub listed no new run for the whole window", async () => {
    const failure = await discover(async () => new Set(["1"])).catch(
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(WorkflowRunNotFoundError);
    expect(failure).toHaveProperty(
      "message",
      "The delete-environment.yml dispatch did not produce a discoverable workflow run."
    );
  });

  // A listing that failed, or several new runs, can't show the dispatch made
  // no run.
  it.each([
    [
      "the listing fails",
      () => Promise.reject(new Error("gh run list: HTTP 502"))
    ],
    ["several new runs appear", async () => new Set(["1", "2", "3"])]
  ])("doesn't report no run when %s", async (_case, readRunIds) => {
    const failure = await discover(readRunIds).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(WorkflowRunNotFoundError);
  });

  // Reads at 0 and 30 ms; one at 60 would pass the timeout, so the poll ends.
  it("reports no run when the poll's last read falls short of the timeout", async () => {
    await expect(
      discover(async () => new Set(["1"]), Date.now)
    ).rejects.toBeInstanceOf(WorkflowRunNotFoundError);
  });

  // The test's own deadline can end the poll before the window has run.
  it("doesn't report no run when the window was cut short", async () => {
    const failure = await discover(
      async () => new Set(["1"]),
      clock(TIMEOUT_MS - INTERVAL_MS - 1)
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(WorkflowRunNotFoundError);
  });
});

describe("isDispatchServerError", () => {
  const dispatchError = (status: string) =>
    `could not create workflow dispatch event: HTTP ${status} (https://api.github.com/repos/contoso/fixture/actions/workflows/9/dispatches)`;

  it.each([
    "500: Internal Server Error",
    "502: Server Error",
    "503",
    "599: Unknown"
  ])("matches a dispatch that got HTTP %s", (status) => {
    expect(isDispatchServerError(dispatchError(status))).toBe(true);
  });

  it.each([
    ["a client error", dispatchError("404: Not Found")],
    ["a rate limit", dispatchError("429: Too Many Requests")],
    ["a four-digit status", dispatchError("5020")],
    ["a server error on another call", "gh run list: HTTP 502: Server Error"],
    [
      "a failed run",
      "The delete-environment workflow did not complete within 30 minutes."
    ],
    ["no error", ""]
  ])("doesn't match %s", (_case, error) => {
    expect(isDispatchServerError(error)).toBe(false);
  });
});

describe("settleEnvironmentDeletion", () => {
  const DISPATCH_502 =
    "could not create workflow dispatch event: HTTP 502: Server Error (https://api.github.com/repos/contoso/fixture/actions/workflows/9/dispatches)";
  const succeeded: OperationSnapshot = {
    state: "succeeded",
    terminal: true,
    error: ""
  };
  const failed = (error: string): OperationSnapshot => ({
    state: "failed_partial",
    terminal: true,
    error
  });
  const noRun = () =>
    new WorkflowRunNotFoundError(
      "The delete-environment.yml dispatch did not produce a discoverable workflow run."
    );

  /** Answers each call from its script, in order, and fails on any extra. */
  function scripted(script: {
    readonly operations: readonly (OperationSnapshot | Error)[];
    readonly runs: readonly (string | Error)[];
    readonly retries?: readonly (Error | "accepted")[];
  }) {
    const calls: string[] = [];
    const operations = [...script.operations];
    const runs = [...script.runs];
    const retries = [...(script.retries ?? [])];
    const next = <T>(queue: T[], call: string): T => {
      calls.push(call);
      const value = queue.shift();
      if (value === undefined) throw new Error(`unexpected ${call}`);
      return value;
    };
    const attempt: EnvironmentDeletionAttempt = {
      waitForOperation: async () => {
        const value = next(operations, "wait");
        if (value instanceof Error) throw value;
        return value;
      },
      findRun: async () => {
        const value = next(runs, "find");
        if (value instanceof Error) throw value;
        return value;
      },
      retry: async () => {
        const value = next(retries, "retry");
        if (value instanceof Error) throw value;
      }
    };
    return { attempt, calls };
  }

  const settle = (script: Parameters<typeof scripted>[0]) => {
    const runs = createWorkflowRunLedger();
    const stage = new Set<string>();
    const { attempt, calls } = scripted(script);
    const result = settleEnvironmentDeletion(
      beginTrackedDispatch(runs, stage),
      attempt
    );
    return { result, runs, stage, calls };
  };

  it("owns the run of a deletion that succeeds", async () => {
    const { result, runs, stage, calls } = settle({
      operations: [succeeded],
      runs: ["51"]
    });

    await expect(result).resolves.toBe(succeeded);
    expect(runs).toEqual({ owned: new Set(["51"]), untracked: false });
    expect(stage).toEqual(new Set(["51"]));
    expect(calls).toEqual(["wait", "find"]);
  });

  it("fails on discovery when a deletion that succeeded shows no run", async () => {
    const missing = noRun();
    const { result, runs } = settle({
      operations: [succeeded],
      runs: [missing]
    });

    await expect(result).rejects.toBe(missing);
    expect(runs).toEqual({ owned: new Set(), untracked: true });
  });

  it("retries once after a dispatch server error with no run, and owns the retry's run", async () => {
    const { result, runs, stage, calls } = settle({
      operations: [failed(DISPATCH_502), succeeded],
      runs: [noRun(), "52"],
      retries: ["accepted"]
    });

    await expect(result).resolves.toBe(succeeded);
    expect(calls).toEqual(["wait", "find", "retry", "wait", "find"]);
    expect(runs).toEqual({ owned: new Set(["52"]), untracked: false });
    expect(stage).toEqual(new Set(["52"]));
  });

  it("doesn't retry a dispatch server error whose run appeared, and owns that run", async () => {
    const { result, runs, calls } = settle({
      operations: [failed(DISPATCH_502)],
      runs: ["53"]
    });

    await expect(result).rejects.toThrow(
      `The delete-environment operation ended failed_partial: ${DISPATCH_502}`
    );
    expect(calls).toEqual(["wait", "find"]);
    expect(runs).toEqual({ owned: new Set(["53"]), untracked: false });
  });

  // A listing that failed can't show the dispatch made no run, so a retry
  // could start a second deletion beside the first.
  it("doesn't retry a dispatch server error when discovery itself failed", async () => {
    const listing = new Error("gh run list: HTTP 502: Server Error");
    const { result, runs, calls } = settle({
      operations: [failed(DISPATCH_502)],
      runs: [listing]
    });

    const failure = await result.catch((error: unknown) => error);
    expect(failure).toHaveProperty(
      "message",
      `The delete-environment operation ended failed_partial: ${DISPATCH_502}`
    );
    expect(failure).toHaveProperty("cause", listing);
    expect(calls).toEqual(["wait", "find"]);
    expect(runs).toEqual({ owned: new Set(), untracked: true });
  });

  it.each([
    [
      "a dispatch client error",
      "could not create workflow dispatch event: HTTP 422: Unexpected inputs provided"
    ],
    [
      "a run that didn't finish",
      "The delete-environment workflow did not complete within 30 minutes."
    ]
  ])(
    "fails with the product's error, without a retry, on %s",
    async (_case, error) => {
      const { result, runs, calls } = settle({
        operations: [failed(error)],
        runs: [noRun()]
      });

      await expect(result).rejects.toThrow(
        `The delete-environment operation ended failed_partial: ${error}`
      );
      expect(calls).toEqual(["wait", "find"]);
      expect(runs).toEqual({ owned: new Set(), untracked: true });
    }
  );

  it("names a failure that reported no error", async () => {
    const { result } = settle({ operations: [failed("")], runs: [noRun()] });

    await expect(result).rejects.toThrow(
      "The delete-environment operation ended failed_partial: no error was reported."
    );
  });

  it("retries only once, and names the second server error", async () => {
    const { result, runs, calls } = settle({
      operations: [failed(DISPATCH_502), failed(DISPATCH_502)],
      runs: [noRun()],
      retries: ["accepted"]
    });

    await expect(result).rejects.toThrow(
      `The delete-environment operation ended failed_partial after one retry: ${DISPATCH_502}`
    );
    expect(calls).toEqual(["wait", "find", "retry", "wait"]);
    expect(runs).toEqual({ owned: new Set(), untracked: true });
  });

  // The first dispatch's run showing up late, beside the retry's, leaves two
  // new runs, and discovery can't tell which one this journey owns.
  it("stays untracked when a retried deletion succeeds but its run can't be told apart", async () => {
    const ambiguous = new Error(
      "Workflow run discovery found 2 new runs and cannot prove which one this journey owns."
    );
    const { result, runs } = settle({
      operations: [failed(DISPATCH_502), succeeded],
      runs: [noRun(), ambiguous],
      retries: ["accepted"]
    });

    await expect(result).rejects.toBe(ambiguous);
    expect(runs).toEqual({ owned: new Set(), untracked: true });
  });

  // One run found then can't account for both dispatches: the first one's
  // run could show up while the retry's never does.
  it("stays untracked when the retried deletion fails for another reason", async () => {
    const error = "The delete-environment workflow run failed.";
    const { result, runs, calls } = settle({
      operations: [failed(DISPATCH_502), failed(error)],
      runs: [noRun()],
      retries: ["accepted"]
    });

    await expect(result).rejects.toThrow(
      `The delete-environment operation ended failed_partial after one retry: ${error}`
    );
    expect(calls).toEqual(["wait", "find", "retry", "wait"]);
    expect(runs).toEqual({ owned: new Set(), untracked: true });
  });

  it("stays untracked when the product refuses the retry", async () => {
    const refused = new Error(
      "The product refused to retry the deletion with HTTP 409: busy"
    );
    const { result, runs, calls } = settle({
      operations: [failed(DISPATCH_502)],
      runs: [noRun()],
      retries: [refused]
    });

    await expect(result).rejects.toBe(refused);
    expect(calls).toEqual(["wait", "find", "retry"]);
    expect(runs).toEqual({ owned: new Set(), untracked: true });
  });

  it("stays untracked when the retried operation never ends", async () => {
    const timeout = new Error("operation poll timed out");
    const { result, runs, calls } = settle({
      operations: [failed(DISPATCH_502), timeout],
      runs: [noRun()],
      retries: ["accepted"]
    });

    await expect(result).rejects.toBe(timeout);
    expect(calls).toEqual(["wait", "find", "retry", "wait"]);
    expect(runs).toEqual({ owned: new Set(), untracked: true });
  });
});

describe("trackFinishedDeploy", () => {
  const REPOSITORY = "contoso/fixture";
  const deploy = (
    overrides: Partial<DeployStatusSnapshot>
  ): DeployStatusSnapshot => ({
    status: "failed",
    terminal: true,
    succeeded: false,
    active: false,
    logs: [],
    error: "rad deploy failed",
    errorKind: "",
    runUrl: "",
    ...overrides
  });

  // The caller then fails on the deploy's own error.
  it("leaves a failed deploy that reported no run untracked", async () => {
    const runs = createWorkflowRunLedger();
    await trackFinishedDeploy(
      beginTrackedDispatch(runs),
      deploy({}),
      REPOSITORY
    );
    expect(runs).toEqual({ owned: new Set(), untracked: true });
  });

  it("owns the run of a failed deploy that reported one", async () => {
    const runs = createWorkflowRunLedger();
    await trackFinishedDeploy(
      beginTrackedDispatch(runs),
      deploy({ runUrl: `https://github.com/${REPOSITORY}/actions/runs/61` }),
      REPOSITORY
    );
    expect(runs).toEqual({ owned: new Set(["61"]), untracked: false });
  });

  it("fails a successful deploy that reported no run", async () => {
    const runs = createWorkflowRunLedger();
    await expect(
      trackFinishedDeploy(
        beginTrackedDispatch(runs),
        deploy({ status: "succeeded", succeeded: true, error: "" }),
        REPOSITORY
      )
    ).rejects.toThrow(
      `The lifecycle operation did not report a workflow run in ${REPOSITORY}.`
    );
    expect(runs).toEqual({ owned: new Set(), untracked: true });
  });
});
