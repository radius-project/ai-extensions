import { describe, expect, it, vi } from "vitest";
import {
  reclaimVerifiedRun,
  tearDownAwsRun,
  UNTRACKED_RUN_MESSAGE,
  type AwsRunTeardown
} from "./aws-run-teardown.js";
import { quiesceOwnedWorkflowRuns } from "./deploy-journey.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function teardown(overrides: Partial<AwsRunTeardown> = {}) {
  const events: string[] = [];
  const step = (label: string) => ({
    label,
    run: async () => {
      events.push(label);
    }
  });
  const input: AwsRunTeardown = {
    refreshToken: async () => {
      events.push("refresh");
    },
    untracked: false,
    waitForRuns: async () => {
      events.push("wait");
    },
    diagnostics: [step("diagnostics")],
    reclaim: step("reclaim"),
    dispose: async () => {
      events.push("dispose");
    },
    stopNodeGroups: async () => {
      events.push("stop");
    },
    ...overrides
  };
  return { events, input };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("tearDownAwsRun", () => {
  it("stops the node groups and releases the fixture", async () => {
    const { events, input } = teardown();
    await tearDownAwsRun(input);
    expect(events).toContain("stop");
    expect(events.filter((event) => event !== "stop")).toEqual([
      "refresh",
      "wait",
      "diagnostics",
      "reclaim",
      "dispose"
    ]);
  });

  // The stop must not wait for anything the release waits on, so it starts
  // while each of the release's awaits is still pending.
  it.each([
    ["the token refresh", "refreshToken"],
    ["the wait for the run's workflows", "waitForRuns"],
    ["dispose", "dispose"]
  ] as const)(
    "has started the stop while %s is still pending",
    async (_label, pending) => {
      const gate = deferred();
      const { events, input } = teardown({ [pending]: () => gate.promise });
      const done = tearDownAwsRun(input);
      await flush();
      expect(events).toContain("stop");
      gate.resolve();
      await done;
    }
  );

  it("keeps the fixture but stops the node groups when a run is untracked", async () => {
    const { events, input } = teardown({ untracked: true });
    await expect(tearDownAwsRun(input)).rejects.toThrow(UNTRACKED_RUN_MESSAGE);
    expect(events.sort()).toEqual(["refresh", "stop"]);
  });

  it("keeps the fixture but stops the node groups when the run's workflows don't finish", async () => {
    const { events, input } = teardown({
      waitForRuns: () => Promise.reject(new Error("still running"))
    });
    await expect(tearDownAwsRun(input)).rejects.toThrow("still running");
    expect(events).toContain("stop");
    expect(events).not.toContain("dispose");
  });

  it("leaves a deploy still running at teardown, keeps the fixture, names the run, and stops the node groups", async () => {
    const cancel = vi.fn(async () => {});
    const { events, input } = teardown({
      waitForRuns: () =>
        quiesceOwnedWorkflowRuns(new Set(["45244701208"]), {
          readStatus: async () => "in_progress",
          neverCancel: true,
          cancel,
          waitUntilCompleted: async () => {
            throw new Error("the deploy was still in_progress at the deadline");
          }
        })
    });
    await expect(tearDownAwsRun(input)).rejects.toThrow(
      "Workflow run 45244701208 was still running, so it was left to finish rather than cancelled."
    );
    expect(cancel).not.toHaveBeenCalled();
    expect(events).toContain("stop");
    expect(events).toContain("diagnostics");
    expect(events).not.toContain("reclaim");
    expect(events).not.toContain("dispose");
  });

  it("stops the node groups when the token refresh fails", async () => {
    const { events, input } = teardown({
      refreshToken: () => Promise.reject(new Error("no token"))
    });
    await expect(tearDownAwsRun(input)).rejects.toThrow("no token");
    expect(events).toEqual(["stop"]);
  });

  it("stops the node groups when dispose fails, and keeps the dispose failure", async () => {
    const { events, input } = teardown({
      dispose: () => Promise.reject(new Error("lease stuck"))
    });
    await expect(tearDownAwsRun(input)).rejects.toThrow(
      "dispose AWS cloud fixture: lease stuck"
    );
    expect(events).toContain("stop");
  });

  it("finishes the release when the stop fails, then throws the stop's failure", async () => {
    const gate = deferred();
    const { events, input } = teardown({
      stopNodeGroups: () => Promise.reject(new Error("nodes still up")),
      dispose: async () => {
        await gate.promise;
        events.push("dispose");
      }
    });
    let settled = false;
    const done = tearDownAwsRun(input).finally(() => {
      settled = true;
    });
    await flush();
    expect(settled).toBe(false);
    gate.resolve();
    await expect(done).rejects.toThrow(
      "scale the node groups to zero: nodes still up"
    );
    expect(events).toContain("dispose");
  });

  it("finishes the release when the stop throws before it returns a promise", async () => {
    const { events, input } = teardown({
      stopNodeGroups: () => {
        throw new Error("no ports");
      }
    });
    await expect(tearDownAwsRun(input)).rejects.toThrow(
      "scale the node groups to zero: no ports"
    );
    expect(events).toContain("dispose");
  });

  it("reports the release's failure and the stop's together", async () => {
    const { input } = teardown({
      untracked: true,
      stopNodeGroups: () => Promise.reject(new Error("nodes still up"))
    });
    const failure = await tearDownAwsRun(input).catch(
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(AggregateError);
    expect(
      (failure as AggregateError).errors.map((error: Error) => error.message)
    ).toEqual([
      UNTRACKED_RUN_MESSAGE,
      "scale the node groups to zero: nodes still up"
    ]);
  });
});

describe("reclaimVerifiedRun", () => {
  function reclaim(
    overrides: Partial<Parameters<typeof reclaimVerifiedRun>[0]> = {}
  ) {
    const events: string[] = [];
    const input = {
      leftoversVerified: true,
      deleteOwnedNamespace: async () => {
        events.push("namespace");
        return ["namespace default-cloud-e2e on cluster main"];
      },
      reclaimGitHubState: async () => {
        events.push("github");
        return ["GitHub environment x"];
      },
      log: (line: string) => {
        events.push(`log: ${line}`);
      },
      ...overrides
    };
    return { events, input };
  }

  it("deletes the namespace, then reclaims the GitHub state", async () => {
    const { events, input } = reclaim();
    await reclaimVerifiedRun(input);
    expect(events).toEqual([
      "namespace",
      "log: Deleted the run's namespace default-cloud-e2e on cluster main.",
      "github",
      "log: Cleaned up this run's GitHub state: GitHub environment x."
    ]);
  });

  it("keeps the namespace and GitHub state when the leftover check didn't pass", async () => {
    const { events, input } = reclaim({ leftoversVerified: false });
    await reclaimVerifiedRun(input);
    expect(events).toEqual([]);
  });

  it("keeps the GitHub state the cleanup workflow needs when the namespace stays", async () => {
    const { events, input } = reclaim({
      deleteOwnedNamespace: () => Promise.reject(new Error("still terminating"))
    });
    await expect(reclaimVerifiedRun(input)).rejects.toThrow(
      "still terminating"
    );
    expect(events).not.toContain("github");
  });

  it("runs only on the release path of the teardown", async () => {
    for (const blocked of [
      { untracked: true },
      { waitForRuns: () => Promise.reject(new Error("still running")) }
    ]) {
      const { events, input } = reclaim();
      const run = teardown({
        ...blocked,
        reclaim: { label: "reclaim", run: () => reclaimVerifiedRun(input) }
      });
      await expect(tearDownAwsRun(run.input)).rejects.toThrow();
      expect(events).toEqual([]);
    }
  });
});
