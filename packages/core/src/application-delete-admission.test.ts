import { describe, expect, it, vi } from "vitest";
import { admitApplicationDelete } from "./application-delete-admission.js";
import type { DeploymentRow } from "./deployment-lookup-policy.js";

const target = { repo: "octo/todo", environment: "dev", application: "todo" };
const failed: DeploymentRow = {
  app: target.application,
  environment: target.environment,
  provider: "azure",
  status: "delete-failed",
  deploymentId: "42",
  runUrl: "https://github.com/octo/todo/actions/runs/7",
  identity: { state: "known", application: target.application }
};

function unexpectedProbe(): never {
  throw new Error("Force evidence should not be read");
}

describe("admitApplicationDelete", () => {
  it.each([
    [
      "ordinary delete without tracked history",
      null,
      {},
      false,
      "identity-refused"
    ],
    [
      "missing selected deployment",
      null,
      { deploymentId: "42" },
      false,
      "identity-refused"
    ],
    [
      "missing selected run",
      null,
      { runUrl: failed.runUrl },
      false,
      "identity-refused"
    ],
    ["force without tracked history", null, {}, true, "no-failed-delete"],
    [
      "changed identity takes precedence over busy state",
      { ...failed, status: "deleting" },
      { deploymentId: "other" },
      true,
      "identity-refused"
    ],
    [
      "already deleting",
      { ...failed, status: "deleting" },
      {},
      true,
      "already-deleting"
    ],
    [
      "deployment in progress",
      { ...failed, status: "in_progress" },
      {},
      true,
      "deployment-active"
    ],
    [
      "force before a delete failure",
      { ...failed, status: "success" },
      {},
      true,
      "no-failed-delete"
    ],
    ["ordinary retry of a failed delete", failed, {}, false, "admitted"]
  ] as const)(
    "handles %s without reading force evidence",
    async (_label, row, identity, force, kind) => {
      const probeConflict = vi.fn(unexpectedProbe);
      await expect(
        admitApplicationDelete(
          target,
          { provider: "azure", ...identity },
          force,
          {
            resolveDeployment: async () => row,
            probeConflict
          }
        )
      ).resolves.toMatchObject({ kind });
      expect(probeConflict).not.toHaveBeenCalled();
    }
  );

  it.each([false, true])(
    "refuses a changed provider before probing (force=%s)",
    async (force) => {
      const probeConflict = vi.fn(unexpectedProbe);
      await expect(
        admitApplicationDelete(
          target,
          {
            deploymentId: failed.deploymentId,
            runUrl: failed.runUrl,
            provider: "azure"
          },
          force,
          {
            resolveDeployment: async () => ({ ...failed, provider: "aws" }),
            probeConflict
          }
        )
      ).resolves.toMatchObject({ kind: "identity-refused", status: 409 });
      expect(probeConflict).not.toHaveBeenCalled();
    }
  );

  it.each([
    [
      { state: "conflict" },
      {
        kind: "admitted",
        identity: {
          deploymentId: "42",
          runId: 7,
          runUrl: failed.runUrl,
          provider: "azure"
        }
      }
    ],
    [{ state: "clear" }, { kind: "no-conflict" }],
    [
      { state: "unknown", detail: "Artifact is missing" },
      { kind: "conflict-unknown", detail: "Artifact is missing" }
    ]
  ] as const)(
    "admits force only with fresh conflict evidence: %j",
    async (proof, outcome) => {
      const resolveDeployment = vi.fn(async () => failed);
      const probeConflict = vi.fn(async () => proof);
      await expect(
        admitApplicationDelete(
          target,
          { runUrl: failed.runUrl, provider: "azure" },
          true,
          {
            resolveDeployment,
            probeConflict
          }
        )
      ).resolves.toEqual(outcome);
      expect(resolveDeployment).toHaveBeenCalledExactlyOnceWith(target);
      expect(probeConflict).toHaveBeenCalledExactlyOnceWith(target, {
        deploymentId: "42",
        runId: 7,
        runUrl: failed.runUrl,
        provider: "azure"
      });
    }
  );

  const cause = new Error("Workflow observation instance is unavailable");

  it.each([
    [
      "synchronous throw",
      () => {
        throw cause;
      }
    ],
    ["rejection", () => Promise.reject(cause)]
  ] as const)("refuses after a port's %s", async (_label, fail) => {
    const probeConflict = vi.fn(unexpectedProbe);
    await expect(
      admitApplicationDelete(target, { provider: "azure" }, true, {
        resolveDeployment: fail,
        probeConflict
      })
    ).resolves.toEqual({ kind: "state-unreadable" });
    expect(probeConflict).not.toHaveBeenCalled();
    await expect(
      admitApplicationDelete(target, { provider: "azure" }, true, {
        resolveDeployment: async () => failed,
        probeConflict: fail
      })
    ).resolves.toEqual({ kind: "conflict-unreadable", cause });
  });
});
