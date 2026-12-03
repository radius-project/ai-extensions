import { describe, expect, it, vi } from "vitest";
import { executeApplicationDelete } from "./application-delete-execution.js";

const target = { repo: "octo/todo", environment: "dev", application: "todo" };
const dispatcher = ".github/workflows/delete-application.yml";
const args = [
  "workflow",
  "run",
  "delete-application.yml",
  "-f",
  "environment=dev",
  "-f",
  "application=todo",
  "-f",
  "correlation_id=dep-fixture",
  "-f",
  "force=true",
  "--repo",
  "octo/todo"
];

type Ports = Parameters<typeof executeApplicationDelete>[3];

function fixture() {
  return {
    syncWorkflows: vi.fn<Ports["syncWorkflows"]>().mockResolvedValue({
      created: [],
      failed: []
    }),
    runGh: vi.fn<Ports["runGh"]>().mockResolvedValue({ code: 0, stderr: "" }),
    readProcessEnv: vi.fn<Ports["readProcessEnv"]>().mockReturnValue({}),
    now: vi.fn(() => 123),
    id: vi.fn(() => "fixture"),
    sleep: vi.fn<Ports["sleep"]>().mockResolvedValue(undefined)
  };
}

describe("executeApplicationDelete", () => {
  it("refuses a failed dispatcher write before obtaining a correlation or dispatching", async () => {
    const ports = fixture();
    ports.syncWorkflows.mockResolvedValue({
      created: [],
      failed: [{ path: dispatcher, branch: "main" }]
    });
    await expect(
      executeApplicationDelete(target, true, [dispatcher], ports)
    ).resolves.toEqual({
      kind: "sync-refused",
      branch: "main"
    });
    expect(ports.id).not.toHaveBeenCalled();
    expect(ports.runGh).not.toHaveBeenCalled();
  });

  it("preserves the correlation and argv across registration and schema lag", async () => {
    const ports = fixture();
    ports.syncWorkflows.mockResolvedValue({
      created: [dispatcher],
      failed: [{ path: "delete-azure.yml", branch: "main" }]
    });
    ports.runGh
      .mockResolvedValueOnce({ code: 1, stderr: "HTTP 404" })
      .mockResolvedValueOnce({ code: 1, stderr: "unexpected inputs" });
    await expect(
      executeApplicationDelete(target, true, [dispatcher], ports)
    ).resolves.toEqual({
      kind: "accepted",
      dispatchedAt: 123,
      correlationId: "dep-fixture"
    });
    expect(ports.syncWorkflows).toHaveBeenCalledExactlyOnceWith(
      "octo/todo",
      "dev",
      "",
      [dispatcher]
    );
    expect(ports.sleep.mock.calls).toEqual([[3000], [2000], [5000]]);
    expect(ports.runGh.mock.calls).toEqual([[args], [args], [args]]);
    expect(ports.syncWorkflows).toHaveBeenCalledBefore(ports.now);
    expect(ports.now).toHaveBeenCalledBefore(ports.id);
    expect(ports.id).toHaveBeenCalledBefore(ports.sleep);
  });

  it.each([true, false])(
    "preserves credential fallback outcome (success: %s)",
    async (succeeds) => {
      const ports = fixture();
      const env = {
        GH_TOKEN: "fixture",
        GITHUB_TOKEN: "fixture",
        OTHER: "keep"
      };
      const stderr = "missing workflow scope";
      ports.readProcessEnv.mockReturnValue(env);
      ports.runGh
        .mockResolvedValueOnce({ code: 1, stderr })
        .mockResolvedValueOnce({ code: succeeds ? 0 : 1, stderr: "HTTP 404" });
      await expect(
        executeApplicationDelete(target, true, [dispatcher], ports)
      ).resolves.toMatchObject(
        succeeds ? { kind: "accepted" } : { kind: "dispatch-refused", stderr }
      );
      expect(ports.runGh.mock.calls).toEqual([
        [args],
        [args, 20000, { OTHER: "keep" }]
      ]);
      expect(ports.sleep).not.toHaveBeenCalled();
      expect(env.GH_TOKEN).toBe("fixture");
    }
  );

  it.each([false, true])(
    "does not redispatch after a timeout (fallback: %s)",
    async (fallback) => {
      const ports = fixture();
      if (fallback) {
        ports.readProcessEnv.mockReturnValue({ GH_TOKEN: "fixture" });
        ports.runGh.mockResolvedValueOnce({
          code: 1,
          stderr: "HTTP 404: missing workflow scope"
        });
      }
      ports.runGh.mockResolvedValue({
        code: 1,
        stderr: "HTTP 404",
        timedOut: true
      });
      await expect(
        executeApplicationDelete(target, false, [dispatcher], ports)
      ).resolves.toEqual({
        kind: "dispatch-indeterminate",
        correlationId: "dep-fixture",
        dispatchedAt: 123
      });
      expect(ports.runGh).toHaveBeenCalledTimes(fallback ? 2 : 1);
      expect(ports.sleep).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["invalid ID", "!", target.application],
    ["overlong title", "fixture", "a".repeat(256)]
  ])(
    "rejects %s after synchronization without dispatching",
    async (_reason, id, application) => {
      const ports = fixture();
      ports.id.mockReturnValue(id);
      await expect(
        executeApplicationDelete(
          { ...target, application },
          false,
          [dispatcher],
          ports
        )
      ).rejects.toThrow(
        "The delete identity cannot fit the supported run-title contract. No workflow was dispatched."
      );
      expect(ports.syncWorkflows).toHaveBeenCalledBefore(ports.id);
      expect(ports.runGh).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["ID minimum minus one", "", target.application, false],
    ["ID minimum", "a", target.application, true],
    ["ID maximum", "a".repeat(64), target.application, true],
    ["ID maximum plus one", "a".repeat(65), target.application, false],
    ...[255, 256, 257].map(
      (length) =>
        [
          `title length ${length}`,
          "fixture",
          "a".repeat(
            length - "Radius - Delete dev [radius:v1 app=] dep-fixture".length
          ),
          length <= 256
        ] as const
    )
  ] as const)(
    "enforces %s before dispatch",
    async (_label, id, application, allowed) => {
      const ports = fixture();
      ports.id.mockReturnValue(id);
      const result = executeApplicationDelete(
        { ...target, application },
        false,
        [dispatcher],
        ports
      );
      if (allowed)
        await expect(result).resolves.toMatchObject({ kind: "accepted" });
      else await expect(result).rejects.toThrow("No workflow was dispatched.");
      expect(ports.runGh).toHaveBeenCalledTimes(allowed ? 1 : 0);
    }
  );
});
