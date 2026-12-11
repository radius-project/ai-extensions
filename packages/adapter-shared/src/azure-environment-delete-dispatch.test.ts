import { describe, expect, it, vi } from "vitest";
import { DELETE_ENV_GUARD_STEP_NAME } from "@radius-project/core";
import {
  findAzureEnvironmentDeleteRun,
  readAzureEnvironmentDeleteDispatch,
  runAzureEnvironmentDeleteDispatch,
  type AzureEnvironmentDeleteDispatch,
  type AzureEnvironmentDeleteDispatchPorts
} from "./azure-environment-delete-dispatch.js";

const target = {
  repo: "octo/project",
  repoId: 11,
  environment: "Dev",
  environmentId: 12,
  login: "operator",
  tenantId: "tenant",
  clientId: "client"
};
const workflow = { id: 44, ref: "main", revision: "a".repeat(40) };
const sentAt = Date.parse("2026-01-01T12:00:00.100Z");
const prepared: AzureEnvironmentDeleteDispatch = {
  target,
  workflow,
  sentAt,
  correlationId: "env-delete-01234567-89ab-4cde-8f01-23456789abcd",
  state: "prepared"
};
const run = {
  id: 55,
  workflow_id: workflow.id,
  path: ".github/workflows/delete-environment.yml",
  event: "workflow_dispatch",
  run_attempt: 1,
  head_sha: workflow.revision,
  head_branch: workflow.ref,
  display_title: `Radius - Delete Environment Dev ${prepared.correlationId}`,
  repository: { id: target.repoId },
  actor: { login: target.login },
  created_at: "2026-01-01T12:00:00Z",
  status: "completed",
  conclusion: "success"
};

function runFor(evidence: AzureEnvironmentDeleteDispatch | null) {
  if (!evidence) throw new Error("Expected a dispatch record before observing");
  return {
    ...run,
    display_title: `Radius - Delete Environment Dev ${evidence.correlationId}`
  };
}
const guardBlockedJobs = [
  {
    name: "Azure / Delete with Radius",
    run_attempt: 1,
    steps: [
      { name: "Recheck approved Azure provider", conclusion: "success" },
      { name: DELETE_ENV_GUARD_STEP_NAME, conclusion: "failure" },
      { name: "Delete Radius resource", conclusion: "skipped" },
      { name: "Teardown", conclusion: "success" }
    ]
  }
];

function setup() {
  let now = sentAt;
  let saved: AzureEnvironmentDeleteDispatch | null = null;
  const ports = {
    readGitHub: vi.fn(async (path: string): Promise<unknown> => {
      if (path.endsWith("/runs/55")) return runFor(saved ?? prepared);
      if (path.includes("/44/runs?"))
        return { total_count: 1, workflow_runs: [runFor(saved ?? prepared)] };
      throw new Error(`Unexpected read: ${path}`);
    }),
    send: vi.fn<AzureEnvironmentDeleteDispatchPorts["send"]>(
      async (_args, options) => {
        options.beforeExecute();
        return {
          code: 0,
          stderr: "",
          stdout: 'HTTP/2 200 OK\r\n\r\n{"workflow_run_id":55}'
        };
      }
    ),
    prepareWorkflow: vi.fn(async () => workflow),
    revalidate: vi.fn<AzureEnvironmentDeleteDispatchPorts["revalidate"]>(
      async () => {}
    ),
    assertWorkflowCurrent: vi.fn(async () => {}),
    assertOwner: vi.fn(() => {}),
    readProviderJobs: vi.fn(async () => [
      {
        name: "Azure / Delete with Radius",
        run_attempt: 1,
        steps: [
          "Recheck approved Azure provider",
          DELETE_ENV_GUARD_STEP_NAME,
          "Delete Radius resource",
          "Teardown"
        ].map((name) => ({ name, conclusion: "success" }))
      }
    ]),
    save: vi.fn(async (record: AzureEnvironmentDeleteDispatch) => {
      saved = structuredClone(record);
    }),
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
    heartbeat: vi.fn(async () => {})
  } satisfies AzureEnvironmentDeleteDispatchPorts;
  return { ports, saved: () => saved };
}

describe("guarded Azure receipt recovery", () => {
  const accountId = 17;
  const candidate = { ...run, actor: { id: accountId, login: target.login } };

  it("re-reads a candidate and rejects an attempt changed after listing", async () => {
    const readGitHub = vi
      .fn<(path: string) => Promise<unknown>>()
      .mockResolvedValueOnce({ total_count: 1, workflow_runs: [candidate] })
      .mockResolvedValueOnce({ ...candidate, run_attempt: 2 });
    await expect(
      findAzureEnvironmentDeleteRun(
        target,
        prepared,
        { readGitHub, assertOwner: () => {} },
        accountId
      )
    ).resolves.toBeNull();
    expect(readGitHub.mock.calls[1]).toEqual([
      `/repos/${target.repo}/actions/runs/${candidate.id}`
    ]);
  });

  it.each([
    [
      "duplicate IDs",
      { total_count: 2, workflow_runs: [candidate, candidate] }
    ],
    ["incomplete listing", { total_count: 2, workflow_runs: [candidate] }]
  ] as const)(
    "does not adopt a run from a listing with %s",
    async (_, listing) => {
      const readGitHub = vi.fn(async () => listing);
      await expect(
        findAzureEnvironmentDeleteRun(
          target,
          prepared,
          { readGitHub, assertOwner: () => {} },
          accountId
        )
      ).resolves.toBeNull();
      expect(readGitHub).toHaveBeenCalledTimes(1);
    }
  );
});

describe("Azure environment delete dispatch", () => {
  it("saves bound intent before sending, uses the Azure provider pin, then saves the receipt before reading", async () => {
    const { ports, saved } = setup();
    ports.send.mockImplementationOnce(async (_args, options) => {
      expect(saved()).toMatchObject({
        ...prepared,
        correlationId: expect.stringMatching(/^env-delete-[0-9a-f-]{36}$/u)
      });
      expect(JSON.parse(options.stdin)).toEqual({
        ref: "main",
        return_run_details: true,
        inputs: {
          environment: "Dev",
          correlation_id: saved()?.correlationId,
          expected_provider: "azure"
        }
      });
      options.beforeExecute();
      return {
        code: 0,
        stderr: "",
        stdout: 'HTTP/2 200\r\n\r\n{"workflow_run_id":55}'
      };
    });
    ports.readGitHub.mockImplementationOnce(async () => {
      expect(saved()).toMatchObject({ state: "received", runId: 55 });
      return runFor(saved());
    });

    expect(
      await runAzureEnvironmentDeleteDispatch(target, null, ports)
    ).toEqual({ outcome: "deleted" });
    expect(ports.revalidate.mock.calls).toEqual([
      [target],
      [target],
      [target],
      [target]
    ]);
    expect(ports.assertWorkflowCurrent).toHaveBeenCalledWith(workflow);
    expect(ports.send).toHaveBeenCalledOnce();
  });

  it.each(["save", "revalidate", "assertWorkflowCurrent"] as const)(
    "does not send when %s fails",
    async (step) => {
      const { ports } = setup();
      ports[step].mockRejectedValueOnce(new Error("Unavailable"));
      await expect(
        runAzureEnvironmentDeleteDispatch(target, null, ports)
      ).rejects.toThrow("Unavailable");
      expect(ports.send).not.toHaveBeenCalled();
    }
  );

  it.each(["revalidate", "assertWorkflowCurrent", "send"] as const)(
    "records a retryable rejection when %s fails before the send boundary",
    async (boundary) => {
      const { ports, saved } = setup();
      if (boundary !== "send") ports[boundary].mockResolvedValueOnce(undefined);
      if (boundary === "revalidate")
        ports.revalidate.mockResolvedValueOnce(undefined);
      ports[boundary].mockRejectedValueOnce(new Error("Pre-send failure"));

      await expect(
        runAzureEnvironmentDeleteDispatch(target, null, ports, 0)
      ).rejects.toThrow("Pre-send failure");
      expect(saved()).toMatchObject({ state: "rejected" });
      expect(ports.readGitHub).not.toHaveBeenCalled();
      await expect(
        runAzureEnvironmentDeleteDispatch(target, saved(), ports, 0)
      ).resolves.toEqual({ outcome: "deleted" });
    }
  );

  it("reconciles a lost send via exact run identity without sending again", async () => {
    const { ports, saved } = setup();
    ports.send.mockImplementationOnce(async (_args, options) => {
      options.beforeExecute();
      throw new Error("Lost response");
    });
    ports.readGitHub.mockResolvedValueOnce({
      total_count: 0,
      workflow_runs: []
    });
    expect(
      await runAzureEnvironmentDeleteDispatch(target, null, ports, 0)
    ).toMatchObject({ outcome: "failed" });
    expect(saved()).toMatchObject({ state: "prepared" });

    expect(
      await runAzureEnvironmentDeleteDispatch(target, saved(), ports, 0)
    ).toEqual({ outcome: "deleted" });
    expect(saved()).toMatchObject({ state: "received", runId: 55 });
    expect(ports.send).toHaveBeenCalledOnce();
  });

  it("recovers after persistence of an accepted receipt failed", async () => {
    const { ports, saved } = setup();
    ports.send.mockImplementationOnce(async (_args, options) => {
      options.beforeExecute();
      ports.save.mockRejectedValueOnce(new Error("Disk unavailable"));
      return {
        code: 0,
        stderr: "",
        stdout: 'HTTP/2 200\r\n\r\n{"workflow_run_id":55}'
      };
    });
    await expect(
      runAzureEnvironmentDeleteDispatch(target, null, ports)
    ).rejects.toThrow("Disk unavailable");
    expect(saved()).toMatchObject({ state: "prepared" });
    expect(
      await runAzureEnvironmentDeleteDispatch(target, saved(), ports, 0)
    ).toEqual({ outcome: "deleted" });
    expect(ports.send).toHaveBeenCalledOnce();
  });

  it("permits a later explicit attempt only after a positive rejection", async () => {
    const { ports, saved } = setup();
    ports.send.mockImplementationOnce(async (_args, options) => {
      options.beforeExecute();
      return { code: 1, stderr: "", stdout: "HTTP/2 403\r\n\r\n" };
    });
    expect(
      await runAzureEnvironmentDeleteDispatch(target, null, ports, 0)
    ).toMatchObject({ outcome: "failed" });
    expect(saved()).toMatchObject({ state: "rejected" });
    const rejected = saved();
    expect(ports.readGitHub).not.toHaveBeenCalled();
    expect(
      await runAzureEnvironmentDeleteDispatch(target, saved(), ports, 0)
    ).toEqual({ outcome: "deleted" });
    expect(saved()?.correlationId).not.toBe(rejected?.correlationId);
    expect(ports.send).toHaveBeenCalledTimes(2);
  });

  it("does not trust a response from an executor that omitted the send boundary", async () => {
    const { ports, saved } = setup();
    ports.send.mockResolvedValueOnce({
      code: 1,
      stderr: "",
      stdout: "HTTP/2 403\r\n\r\n"
    });
    await expect(
      runAzureEnvironmentDeleteDispatch(target, null, ports, 0)
    ).rejects.toThrow("did not report the delete send boundary");
    expect(saved()).toMatchObject({ state: "prepared" });
    expect(ports.readGitHub).not.toHaveBeenCalled();
  });

  it.each([
    { status: "queued", conclusion: null },
    { status: "in_progress", conclusion: null },
    { status: "completed", conclusion: "cancelled" },
    { workflow_id: 45 },
    { path: ".github/workflows/other.yml" },
    { event: "push" },
    { run_attempt: 2 },
    { head_sha: "b".repeat(40) },
    { head_branch: "other" },
    { display_title: "other" },
    { repository: { id: 999 } },
    { actor: { login: "someone-else" } },
    { created_at: "invalid timestamp" }
  ])("does not converge or resend a saved receipt with %j", async (change) => {
    const { ports } = setup();
    ports.readGitHub.mockResolvedValue({ ...run, ...change });
    expect(
      await runAzureEnvironmentDeleteDispatch(
        target,
        { ...prepared, state: "received", runId: 55 },
        ports,
        10_000
      )
    ).toMatchObject({ outcome: "failed" });
    expect(ports.send).not.toHaveBeenCalled();
    expect(ports.save).not.toHaveBeenCalled();
  });

  it.each(["receipt", "lost reply"] as const)(
    "confirms the exact run despite clock skew after a %s",
    async (mode) => {
      const { ports, saved } = setup();
      const skewedRun = () => ({
        ...runFor(saved()),
        created_at: "2026-01-01T11:55:00Z"
      });
      if (mode === "lost reply") {
        ports.send.mockImplementationOnce(async (_args, options) => {
          options.beforeExecute();
          throw new Error("Lost response");
        });
        ports.readGitHub.mockImplementationOnce(async () => ({
          total_count: 2,
          workflow_runs: [
            { ...skewedRun(), id: 56, display_title: "Other run" },
            skewedRun()
          ]
        }));
      }
      ports.readGitHub.mockImplementationOnce(async () => skewedRun());
      expect(
        await runAzureEnvironmentDeleteDispatch(target, null, ports, 0)
      ).toEqual({ outcome: "deleted" });
      expect(saved()).toMatchObject({ state: "received", runId: 55 });
      expect(ports.send).toHaveBeenCalledOnce();
    }
  );

  it("stops on a malformed reconciliation response without resending", async () => {
    const { ports } = setup();
    ports.readGitHub.mockResolvedValueOnce({ workflow_runs: null });
    await expect(
      runAzureEnvironmentDeleteDispatch(target, prepared, ports, 0)
    ).rejects.toThrow("invalid environment delete run evidence");
    expect(ports.send).not.toHaveBeenCalled();
    expect(ports.save).not.toHaveBeenCalled();
  });

  it("refuses to send if the correlated run title exceeds GitHub's limit", async () => {
    const { ports } = setup();
    await expect(
      runAzureEnvironmentDeleteDispatch(
        { ...target, environment: "e".repeat(256) },
        null,
        ports,
        0
      )
    ).rejects.toThrow("Could not bind");
    expect(ports.save).not.toHaveBeenCalled();
    expect(ports.send).not.toHaveBeenCalled();
  });

  it("refuses ambiguity even if both candidate runs match the dispatch", async () => {
    const { ports } = setup();
    ports.readGitHub.mockResolvedValue({
      total_count: 2,
      workflow_runs: [run, { ...run, id: 56 }]
    });
    expect(
      await runAzureEnvironmentDeleteDispatch(target, prepared, ports, 0)
    ).toMatchObject({ outcome: "failed" });
    expect(ports.send).not.toHaveBeenCalled();
    expect(ports.save).not.toHaveBeenCalled();
  });

  it.each([
    "later match",
    "duplicate",
    "incomplete",
    "count changed",
    "budget"
  ] as const)("reconciles paginated lost replies safely: %s", async (mode) => {
    const { ports, saved } = setup();
    const unrelated = Array.from({ length: 100 }, (_, index) => ({
      id: 1000 + index,
      display_title: "Unrelated run"
    }));
    ports.readGitHub.mockImplementation(async (path) => {
      if (path.endsWith("/runs/55")) return run;
      if (path.endsWith("&page=1"))
        return {
          total_count: mode === "budget" ? 1001 : 101,
          workflow_runs:
            mode === "later match" ? unrelated : [run, ...unrelated.slice(1)]
        };
      if (mode === "budget")
        return { total_count: 1001, workflow_runs: unrelated };
      if (path.endsWith("&page=2"))
        return {
          total_count: mode === "count changed" ? 102 : 101,
          workflow_runs:
            mode === "incomplete" ?
              []
            : [{ ...run, id: mode === "duplicate" ? 56 : 55 }]
        };
      throw new Error(`Unexpected read: ${path}`);
    });

    const result = await runAzureEnvironmentDeleteDispatch(
      target,
      prepared,
      ports,
      0
    );
    expect(ports.send).not.toHaveBeenCalled();
    if (mode === "later match") {
      expect(result).toEqual({ outcome: "deleted" });
      expect(saved()).toMatchObject({ state: "received", runId: 55 });
    } else {
      expect(result.outcome).toBe("failed");
      expect(ports.save).not.toHaveBeenCalled();
      expect(ports.readProviderJobs).not.toHaveBeenCalled();
      expect(ports.readGitHub).toHaveBeenCalledTimes(
        mode === "budget" ? 10 : 2
      );
    }
  });
  it("reports the live application guard from the matched run", async () => {
    const { ports, saved } = setup();
    ports.readGitHub.mockResolvedValue({ ...run, conclusion: "failure" });
    ports.readProviderJobs.mockResolvedValue(guardBlockedJobs);
    expect(
      await runAzureEnvironmentDeleteDispatch(
        target,
        { ...prepared, state: "received", runId: 55 },
        ports,
        0
      )
    ).toMatchObject({ outcome: "apps_present" });
    expect(saved()).toMatchObject({ state: "guard_blocked", runId: 55 });
  });

  it("sends a fresh correlation only on retry after rechecking the original guard refusal", async () => {
    const { ports, saved } = setup();
    const blocked = { ...prepared, state: "guard_blocked", runId: 55 } as const;
    ports.readGitHub.mockResolvedValueOnce({ ...run, conclusion: "failure" });
    ports.readProviderJobs.mockResolvedValueOnce(guardBlockedJobs);
    ports.send.mockImplementationOnce(async (_args, options) => {
      expect(saved()).toMatchObject({ state: "prepared" });
      expect(JSON.parse(options.stdin).inputs.correlation_id).toBe(
        saved()?.correlationId
      );
      expect(saved()?.correlationId).not.toBe(blocked.correlationId);
      options.beforeExecute();
      return { code: 1, stdout: "HTTP/2 403\r\n\r\n", stderr: "" };
    });
    await runAzureEnvironmentDeleteDispatch(target, blocked, ports, 0);
    expect(ports.send).toHaveBeenCalledOnce();
  });

  it("does not adopt an earlier attempt after the retry reply is lost", async () => {
    const { ports, saved } = setup();
    ports.send.mockImplementationOnce(async (_args, options) => {
      options.beforeExecute();
      throw new Error("Lost response");
    });
    ports.readGitHub.mockImplementation(async (path) => {
      if (path.includes("/44/runs?"))
        return { total_count: 1, workflow_runs: [run] };
      if (path.endsWith("/runs/55")) return run;
      throw new Error(`Unexpected read: ${path}`);
    });

    expect(
      await runAzureEnvironmentDeleteDispatch(
        target,
        { ...prepared, state: "rejected" },
        ports,
        1
      )
    ).toMatchObject({ outcome: "failed" });
    expect(ports.send).toHaveBeenCalledOnce();
    expect(ports.save).toHaveBeenCalledOnce();
    expect(saved()).toMatchObject({ state: "prepared" });
    expect(saved()?.correlationId).not.toBe(prepared.correlationId);
    expect(ports.readProviderJobs).not.toHaveBeenCalled();
  });

  it.each([{ run_attempt: 2 }, { status: "queued", conclusion: null }])(
    "will not resend if the original guard-blocked run changes: %j",
    async (change) => {
      const { ports } = setup();
      ports.readGitHub.mockResolvedValue({
        ...run,
        conclusion: "failure",
        ...change
      });
      expect(
        await runAzureEnvironmentDeleteDispatch(
          target,
          { ...prepared, state: "guard_blocked", runId: 55 },
          ports,
          0
        )
      ).toMatchObject({
        outcome: "failed",
        detail: expect.stringContaining("could not be verified")
      });
      expect(ports.send).not.toHaveBeenCalled();
    }
  );

  it.each(["Delete Radius resource", "Teardown"])(
    "does not authorize retry without evidence of %s",
    async (missingStep) => {
      const { ports } = setup();
      ports.readGitHub.mockResolvedValue({ ...run, conclusion: "failure" });
      ports.readProviderJobs.mockResolvedValue(
        guardBlockedJobs.map((job) => ({
          ...job,
          steps: job.steps.filter((step) => step.name !== missingStep)
        }))
      );
      expect(
        await runAzureEnvironmentDeleteDispatch(
          target,
          { ...prepared, state: "received", runId: 55 },
          ports,
          0
        )
      ).toMatchObject({
        outcome: "failed",
        detail: expect.stringContaining("will not resend")
      });
      expect(ports.save).not.toHaveBeenCalled();
      expect(ports.send).not.toHaveBeenCalled();
    }
  );

  it("keeps a prepared record if the executor loses ownership before spawning", async () => {
    const { ports, saved } = setup();
    const spawn = vi.fn();
    ports.send.mockImplementationOnce(async (_args, options) => {
      ports.assertOwner.mockImplementation(() => {
        throw new Error("Lost owner");
      });
      options.beforeExecute();
      spawn();
      throw new Error("Unexpected spawn");
    });
    await expect(
      runAzureEnvironmentDeleteDispatch(target, null, ports, 0)
    ).rejects.toThrow("Lost owner");
    expect(spawn).not.toHaveBeenCalled();
    expect(saved()).toMatchObject({ state: "prepared" });
  });

  it("does not authorize cloud completion if ownership changes during final revalidation", async () => {
    const { ports } = setup();
    ports.revalidate
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        ports.assertOwner.mockImplementation(() => {
          throw new Error("Lost owner");
        });
      });
    await expect(
      runAzureEnvironmentDeleteDispatch(
        target,
        { ...prepared, state: "received", runId: 55 },
        ports,
        0
      )
    ).rejects.toThrow("Lost owner");
    expect(ports.send).not.toHaveBeenCalled();
  });

  it("does not converge a success-shaped run with no state-save step", async () => {
    const { ports } = setup();
    const [job] = await ports.readProviderJobs();
    ports.readProviderJobs.mockResolvedValue([
      { ...job, steps: job.steps.filter((step) => step.name !== "Teardown") }
    ]);
    expect(
      await runAzureEnvironmentDeleteDispatch(
        target,
        { ...prepared, state: "received", runId: 55 },
        ports,
        0
      )
    ).toMatchObject({
      outcome: "failed",
      detail: expect.stringContaining("state-save")
    });
  });

  it.each([{ name: "AWS / Delete with Radius" }, { run_attempt: 2 }])(
    "does not accept a completed job outside the original Azure attempt: %j",
    async (change) => {
      const { ports } = setup();
      const [job] = await ports.readProviderJobs();
      ports.readProviderJobs.mockResolvedValue([{ ...job, ...change }]);
      expect(
        await runAzureEnvironmentDeleteDispatch(
          target,
          { ...prepared, state: "received", runId: 55 },
          ports,
          0
        )
      ).toMatchObject({ outcome: "failed" });
      expect(ports.revalidate).toHaveBeenCalledOnce();
    }
  );

  it.each([{ head_sha: "b".repeat(40) }, { run_attempt: 2 }])(
    "reports known receipt drift without polling: %j",
    async (change) => {
      const { ports } = setup();
      ports.readGitHub.mockResolvedValue({ ...run, ...change });
      expect(
        await runAzureEnvironmentDeleteDispatch(
          target,
          { ...prepared, state: "received", runId: 55 },
          ports
        )
      ).toMatchObject({
        outcome: "failed",
        detail: expect.stringContaining("unverified workflow revision")
      });
      expect(ports.readGitHub).toHaveBeenCalledOnce();
      expect(ports.send).not.toHaveBeenCalled();
    }
  );

  it("refuses a saved intent when the Azure tenant has changed", async () => {
    const { ports } = setup();
    await expect(
      runAzureEnvironmentDeleteDispatch(
        { ...target, tenantId: "other" },
        prepared,
        ports
      )
    ).rejects.toThrow("different target or account");
    expect(ports.send).not.toHaveBeenCalled();
    expect(ports.readGitHub).not.toHaveBeenCalled();
  });

  it.each([
    null,
    {},
    { ...prepared, target: { ...target, repoId: 0 } },
    { ...prepared, correlationId: "env-delete-predictable" },
    { ...prepared, state: "received" },
    { ...prepared, runId: 55 }
  ])("rejects incomplete persisted evidence %j", (value) => {
    expect(readAzureEnvironmentDeleteDispatch(value)).toBeNull();
  });
});
