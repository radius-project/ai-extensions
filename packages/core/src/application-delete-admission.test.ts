import { describe, expect, it, vi } from "vitest";
import {
  admitApplicationDelete,
  sameAdmittedApplicationDelete
} from "./application-delete-admission.js";
import type { DeploymentRow } from "./deployment-lookup-policy.js";

const target = { repo: "octo/todo", environment: "dev", application: "todo" };
const failed: DeploymentRow = {
  app: target.application,
  environment: target.environment,
  provider: "azure",
  status: "delete-failed",
  deploymentId: "42",
  runAttempt: 1,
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
          { provider: "azure", runAttempt: 1, ...identity },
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
            runAttempt: 1,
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
          runAttempt: 1,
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
          { runUrl: failed.runUrl, provider: "azure", runAttempt: 1 },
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
        runAttempt: 1,
        runUrl: failed.runUrl,
        provider: "azure"
      });
    }
  );

  const cause = new Error("Workflow observation instance is unavailable");

  it.each([undefined, 2])(
    "refuses an unavailable or changed run attempt (%s)",
    async (runAttempt) => {
      const probeConflict = vi.fn(unexpectedProbe);
      await expect(
        admitApplicationDelete(
          target,
          { provider: "azure", runAttempt: 1 },
          true,
          {
            resolveDeployment: async () => ({ ...failed, runAttempt }),
            probeConflict
          }
        )
      ).resolves.toMatchObject({
        kind: "identity-refused",
        status: 409,
        error: expect.stringContaining("run attempt changed")
      });
      expect(probeConflict).not.toHaveBeenCalled();
    }
  );

  it.each([0, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "refuses an invalid approved attempt even when the listing matches (%s)",
    async (runAttempt) => {
      const probeConflict = vi.fn(unexpectedProbe);
      await expect(
        admitApplicationDelete(
          target,
          { provider: "azure", runAttempt },
          true,
          {
            resolveDeployment: async () => ({ ...failed, runAttempt }),
            probeConflict
          }
        )
      ).resolves.toMatchObject({ kind: "identity-refused", status: 409 });
      expect(probeConflict).not.toHaveBeenCalled();
    }
  );

  it("confirms the row shown and names the newest record past a run that changed nothing", async () => {
    const deleteAnchor = {
      deploymentId: "44",
      runUrl: "https://github.com/octo/todo/actions/runs/9",
      runAttempt: 2
    };
    const running: DeploymentRow = {
      ...failed,
      status: "success",
      preflightFailure: { workflow: "deploy", runUrl: deleteAnchor.runUrl },
      deleteAnchor
    };
    const resolve = async () => running;
    await expect(
      admitApplicationDelete(
        target,
        {
          deploymentId: "42",
          runUrl: failed.runUrl,
          provider: "azure",
          runAttempt: 1
        },
        false,
        { resolveDeployment: resolve, probeConflict: unexpectedProbe }
      )
    ).resolves.toEqual({
      kind: "admitted",
      identity: {
        deploymentId: "44",
        runId: 9,
        runAttempt: 2,
        runUrl: "https://github.com/octo/todo/actions/runs/9",
        provider: "azure"
      }
    });
    // The anchor is not the row the user confirmed.
    await expect(
      admitApplicationDelete(
        target,
        { deploymentId: "44", provider: "azure", runAttempt: 1 },
        false,
        { resolveDeployment: resolve, probeConflict: unexpectedProbe }
      )
    ).resolves.toMatchObject({ kind: "identity-refused", status: 409 });
    await expect(
      admitApplicationDelete(
        target,
        { provider: "azure", runAttempt: 1 },
        false,
        {
          resolveDeployment: async () => ({
            ...running,
            deleteAnchor: { ...deleteAnchor, deploymentId: "x" }
          }),
          probeConflict: unexpectedProbe
        }
      )
    ).resolves.toMatchObject({ kind: "identity-refused", status: 409 });
  });

  it.each([
    { runUrl: "https://github.com/octo/other/actions/runs/7" },
    { deploymentId: "unknown" }
  ])("refuses an unverifiable source identity (%j)", async (invalid) => {
    const probeConflict = vi.fn(unexpectedProbe);
    await expect(
      admitApplicationDelete(
        target,
        { provider: "azure", runAttempt: 1 },
        true,
        {
          resolveDeployment: async () => ({ ...failed, ...invalid }),
          probeConflict
        }
      )
    ).resolves.toMatchObject({
      kind: "identity-refused",
      status: 409,
      error:
        "The current deployment has no verifiable deployment and run identity."
    });
    expect(probeConflict).not.toHaveBeenCalled();
  });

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
      admitApplicationDelete(
        target,
        { provider: "azure", runAttempt: 1 },
        true,
        {
          resolveDeployment: fail,
          probeConflict
        }
      )
    ).resolves.toEqual({ kind: "state-unreadable" });
    expect(probeConflict).not.toHaveBeenCalled();
    await expect(
      admitApplicationDelete(
        target,
        { provider: "azure", runAttempt: 1 },
        true,
        {
          resolveDeployment: async () => failed,
          probeConflict: fail
        }
      )
    ).resolves.toEqual({ kind: "conflict-unreadable", cause });
  });
});

describe("sameAdmittedApplicationDelete", () => {
  const admitted = {
    deploymentId: "44",
    runId: 9,
    runAttempt: 1,
    runUrl: "https://github.com/octo/todo/actions/runs/9",
    provider: "azure",
    forceProof: { artifactId: 3, digest: "a".repeat(64) }
  };
  it.each([
    [{}, true],
    [{ deploymentId: "45" }, false],
    [{ runId: 10 }, false],
    [{ runAttempt: 2 }, false],
    [{ runUrl: "https://github.com/octo/todo/actions/runs/10" }, false],
    [{ provider: "aws" }, false],
    [{ forceProof: { artifactId: 4, digest: "a".repeat(64) } }, false],
    [{ forceProof: { artifactId: 3, digest: "b".repeat(64) } }, false],
    [{ forceProof: undefined }, false]
  ])("compares %j => %s", (changed, same) => {
    expect(
      sameAdmittedApplicationDelete(admitted, { ...admitted, ...changed })
    ).toBe(same);
  });
});
