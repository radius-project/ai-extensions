import { afterEach, describe, expect, it } from "vitest";
import { readRecordedAwsLock } from "@radius-project/core";
import {
  applyDeletionRetry,
  beginRetryAttempt,
  configureOperationStore,
  isTerminalState,
  operations,
  projectOperationActions,
  provenOwnedCleanupTargets,
  requestStop,
  STAGE_DELETE_GITHUB_ENV,
  STAGE_DELETE_RADIUS_ENV,
  unresolvedProviderMutations
} from "../../../src/operations.js";
import {
  awsAppBoundary,
  awsEnvironmentPolicyName
} from "../../../src/aws-deploy-role-name.js";
import { disabledOperationStore } from "../../../src/operation-store.js";
import { removeAwsDeployIdentityLock } from "../../../src/server/services/aws-deploy-identity-lock.js";
import { releaseRecordedAwsLock } from "../../../src/server/services/aws-recorded-lock.js";
import { isAwsCleanupArtifactType } from "../../../src/server/services/aws-setup-rollback.js";
import type { FakeAwsSnapshot } from "../../support/aws/fake-aws.js";
import {
  ACCOUNT,
  assertSetupFinished,
  completedSetup,
  createAwsScenario,
  createDeleteOperation,
  createSetupOperation,
  ENVIRONMENT,
  REPO,
  ROLE,
  runAwsRollback,
  runDelete,
  runRepair,
  runSetup,
  SETUP_INPUT,
  type AwsScenario,
  type SetupRole
} from "../../support/aws/scenarios.js";
import {
  callsAfterCrash,
  lostLocks,
  readOwnership,
  unsavedRollbackResults,
  unsavedSetupChanges
} from "../../support/aws/checks.js";
import {
  argument,
  isLockRelease,
  restart,
  writeLabels,
  writesAfterStop,
  type OutsideCall,
  type StopKind
} from "../../support/aws/stop-points.js";

// Every AWS-touching operation, stopped at each AWS and GitHub call in turn:
// a Stop while the call is in flight, a crash before it reaches the service,
// and, for a write, a crash after it lands with the answer lost. At each one
// the restored record must hold every confirmed change, name every lock it
// still holds, land where the design says, and lead to a clean end when the
// person picks the next step.

afterEach(async () => {
  operations.clear();
  await configureOperationStore(disabledOperationStore());
});

interface Point {
  at: number;
  command: string;
  kind: StopKind;
}

interface Prepared {
  run(): Promise<unknown>;
}

// Run the operation once without stopping, and list a stop point per call.
async function discover(
  role: SetupRole,
  prepare: (scenario: AwsScenario) => Promise<Prepared>,
  kinds: readonly StopKind[] = ["stop", "crash-before", "crash-after"]
): Promise<Point[]> {
  const scenario = await createAwsScenario(role);
  const prepared = await prepare(scenario);
  const start = scenario.outside.calls.length;
  await prepared.run();
  const points = scenario.outside.calls.slice(start).flatMap((call) =>
    kinds
      .filter((kind) => kind !== "crash-after" || call.write)
      .map((kind) => ({
        at: call.index - start,
        command: call.command,
        kind
      }))
  );
  operations.clear();
  await configureOperationStore(disabledOperationStore());
  return points;
}

// The environment policy every setup of dev in octo/shop, repository ID 42,
// attaches.
const SETUP_POLICY = awsEnvironmentPolicyName(42, ENVIRONMENT);

// The account's GitHub identity provider is never removed, by design.
function withoutProvider(snapshot: FakeAwsSnapshot) {
  return { ...snapshot, oidcProviders: [] };
}

function recordedLocks(): Set<string> {
  return new Set(
    operations
      .all()
      .flatMap(
        (record: { context?: unknown }) =>
          readRecordedAwsLock(record.context)?.policyId ?? []
      )
  );
}

function actionIds(operationId: string): string[] {
  return projectOperationActions(operations.get(operationId)).map(
    (action: { id: string }) => action.id
  );
}

/**
 * Delete setup from where a restart left the setup: settle any AWS write it
 * sent without an answer by reading, then roll back. A lock the record never
 * saved names this setup, so a run that needs it offers to remove it; the
 * person does, and Retry deletion finishes.
 */
async function deleteSetup(
  scenario: AwsScenario,
  operationId: string
): Promise<void> {
  const op = operations.get(operationId);
  const settling = scenario.outside.calls.length;
  await scenario.journal.reconcile(op);
  expect(writeLabels(scenario.outside.callsAfter(settling - 1))).toEqual([]);
  const recorded = recordedLocks();
  const stray = scenario.aws
    .locks()
    .filter((lock) => !recorded.has(lock.PolicyId));
  const changesAws = provenOwnedCleanupTargets(op).some((target) =>
    isAwsCleanupArtifactType(target.artifactType)
  );
  await runAwsRollback(scenario, op, 1);
  for (const lock of stray) {
    // Delete setup offers it when it has AWS changes to undo. Otherwise the
    // next run that needs the lock does, as Continue setup would.
    if (changesAws) {
      expect(
        (op.setupArtifacts.cleanup.results ?? []).some(
          (result: { detail: string | null }) =>
            result.detail?.includes(`prints ${lock.PolicyId}`)
        )
      ).toBe(true);
    }
    await removeAwsDeployIdentityLock(
      { policyArn: lock.Arn, policyId: lock.PolicyId },
      scenario.outside.runAws
    );
  }
  if (stray.length > 0 && changesAws) await runAwsRollback(scenario, op, 2);
}

// A clean setup must finish, or the matrix would quietly lose its points.
const cleanSetup = (s: AwsScenario): Prepared => {
  const op = createSetupOperation(s);
  return {
    run: async () => {
      await runSetup(s, op);
      assertSetupFinished(s, op);
    }
  };
};

const setupPoints = {
  new: await discover("new", async (s) => cleanSetup(s)),
  reused: await discover("reused", async (s) => cleanSetup(s))
};

describe.each(["new", "reused"] as const)(
  "AWS setup with a %s role, stopped at each outside call",
  (role) => {
    it.each(setupPoints[role])("$at $command ($kind)", async ({ at, kind }) => {
      const s = await createAwsScenario(role);
      const baseline = s.aws.snapshot();
      const before = readOwnership(s);
      const op = createSetupOperation(s);
      await operations.persist();
      const index = s.outside.arm(at, kind, () => requestStop(op));
      const outcome = await s.outside.until(() => runSetup(s, op));
      expect(outcome).toBe(kind === "stop" ? "done" : "crashed");
      if (kind === "stop") {
        expect(writeLabels(writesAfterStop(s.outside, index))).toEqual([]);
      }
      const savesAtCrash = s.disk.saves;
      const restarting = s.outside.calls.length;
      await restart(s.outside);
      expect(s.outside.calls.length).toBe(restarting);
      expect(callsAfterCrash(s)).toEqual([]);
      expect(unsavedSetupChanges(s, op.operationId, before)).toEqual([]);
      expect(lostLocks(s, op.operationId, kind, savesAtCrash)).toEqual([]);

      // A restarted AWS setup never rolls back by itself. It pauses for
      // Continue setup or Delete setup, once any unanswered write is settled.
      const restored = operations.get(op.operationId);
      expect(restored.providerRecovery?.state).not.toBe("rollback_pending");
      if (kind === "stop") {
        expect(actionIds(op.operationId)).toEqual(
          expect.arrayContaining(["continue-setup", "rollback"])
        );
      } else if (unresolvedProviderMutations(restored).length > 0) {
        expect(restored.recoveryState).toBe("provider_reconciliation_pending");
      } else {
        expect(actionIds(op.operationId)).toEqual(["continue-setup", "stop"]);
      }

      await deleteSetup(s, op.operationId);
      expect(withoutProvider(s.aws.snapshot())).toEqual(
        withoutProvider(baseline)
      );
    });
  }
);

const rollbackPoints = {
  new: await discover("new", async (s) => {
    const op = await completedSetup(s);
    return { run: () => runAwsRollback(s, op, 1) };
  }),
  reused: await discover("reused", async (s) => {
    const op = await completedSetup(s);
    return { run: () => runAwsRollback(s, op, 1) };
  })
};

describe.each(["new", "reused"] as const)(
  "Delete setup, Exit setup, and Retry deletion of a %s role, stopped at each outside call",
  (role) => {
    it.each(rollbackPoints[role])(
      "$at $command ($kind)",
      async ({ at, kind }) => {
        const s = await createAwsScenario(role);
        const baseline = s.aws.snapshot();
        const op = await completedSetup(s);
        const from = s.outside.calls.length;
        const index = s.outside.arm(at, kind, () => {
          s.stopped = true;
        });
        const outcome = await s.outside.until(() => runAwsRollback(s, op, 1));
        expect(outcome).toBe(kind === "stop" ? "done" : "crashed");
        if (kind === "stop") {
          expect(writeLabels(writesAfterStop(s.outside, index))).toEqual([]);
        }
        const savesAtCrash = s.disk.saves;
        await restart(s.outside);
        expect(callsAfterCrash(s)).toEqual([]);
        expect(unsavedRollbackResults(s, op.operationId, from)).toEqual([]);
        expect(lostLocks(s, op.operationId, kind, savesAtCrash)).toEqual([]);

        // Retry deletion repeats nothing AWS confirmed and finishes the job.
        s.stopped = false;
        await deleteSetup(s, op.operationId);
        expect(withoutProvider(s.aws.snapshot())).toEqual(
          withoutProvider(baseline)
        );
      }
    );
  }
);

// What a clean delete leaves, to compare a delete that was cut short with.
async function cleanDeleteResult(role: SetupRole) {
  const s = await createAwsScenario(role);
  await completedSetup(s, "succeeded");
  const op = createDeleteOperation(s);
  await runDelete(s, op);
  const result = {
    state: op.state,
    aws: withoutProvider(s.aws.snapshot()),
    github: s.github.snapshot()
  };
  operations.clear();
  await configureOperationStore(disabledOperationStore());
  return result;
}

const deleteKinds = ["crash-before", "crash-after"] as const;
const deletePoints = {
  new: await discover(
    "new",
    async (s) => {
      await completedSetup(s, "succeeded");
      const op = createDeleteOperation(s);
      return { run: () => runDelete(s, op) };
    },
    deleteKinds
  ),
  reused: await discover(
    "reused",
    async (s) => {
      await completedSetup(s, "succeeded");
      const op = createDeleteOperation(s);
      return { run: () => runDelete(s, op) };
    },
    deleteKinds
  )
};
const cleanDelete = {
  new: await cleanDeleteResult("new"),
  reused: await cleanDeleteResult("reused")
};

describe.each(["new", "reused"] as const)(
  "environment delete of an environment on a %s role, crashed at each outside call",
  (role) => {
    it.each(deletePoints[role])(
      "$at $command ($kind)",
      async ({ at, kind }) => {
        const s = await createAwsScenario(role);
        await completedSetup(s, "succeeded");
        const op = createDeleteOperation(s);
        await operations.persist();
        s.outside.arm(at, kind);
        expect(await s.outside.until(() => runDelete(s, op))).toBe("crashed");
        const savesAtCrash = s.disk.saves;
        await restart(s.outside);
        expect(callsAfterCrash(s)).toEqual([]);
        expect(lostLocks(s, op.operationId, kind, savesAtCrash)).toEqual([]);

        // Retry deletion takes back the lock this deletion recorded by itself.
        // Only one it never saved needs the person's Remove lock.
        const recorded = recordedLocks();
        const stray = new Set(
          s.aws
            .locks()
            .filter((lock) => !recorded.has(lock.PolicyId))
            .map((lock) => lock.PolicyId)
        );
        s.onSleep = async () => {
          const wait = operations.get(op.operationId)?.context?.awsLockWait;
          if (!wait) return;
          expect(stray.has(wait.policyId)).toBe(true);
          expect(wait.removable).toBe(true);
          await removeAwsDeployIdentityLock(wait, s.outside.runAws);
        };
        await runDelete(s, operations.get(op.operationId));
        expect(withoutProvider(s.aws.snapshot())).toEqual(
          cleanDelete[role].aws
        );
        expect(s.github.snapshot()).toEqual(cleanDelete[role].github);
        expect(recordedLocks()).toEqual(new Set());
      }
    );
  }
);

// A deletion's journal stays in the session that started it. Another session
// starts a new deletion from what the GitHub environment shows, and while
// that environment is there it must finish, wherever the first one stopped.
// A lock the first deletion left is not this one's, so it waits until Remove
// lock is offered, and the person removes it.
async function deleteFromAnotherSession(
  s: AwsScenario
): Promise<ReturnType<typeof createDeleteOperation>> {
  s.onSleep = async () => {
    const wait = operations.get("op_delete_again")?.context?.awsLockWait;
    if (wait?.removable) {
      await removeAwsDeployIdentityLock(wait, s.outside.runAws);
    }
  };
  const again = createDeleteOperation(s, "op_delete_again");
  await runDelete(s, again);
  s.onSleep = null;
  return again;
}

describe.each(["new", "reused"] as const)(
  "environment delete of an environment on a %s role, crashed at each outside call, then deleted from another session",
  (role) => {
    it.each(deletePoints[role])(
      "$at $command ($kind)",
      async ({ at, kind }) => {
        const s = await createAwsScenario(role);
        await completedSetup(s, "succeeded");
        const op = createDeleteOperation(s);
        await operations.persist();
        s.outside.arm(at, kind);
        expect(await s.outside.until(() => runDelete(s, op))).toBe("crashed");
        await restart(s.outside);

        // Once the GitHub environment is gone, no other session can start a
        // deletion; the first one's Retry deletion finishes it.
        const elsewhere = Boolean(s.github.environment(ENVIRONMENT));
        if (elsewhere) {
          const again = await deleteFromAnotherSession(s);
          expect(again.failure).toBeNull();
          expect(again.state).toBe(cleanDelete[role].state);
          expect(withoutProvider(s.aws.snapshot())).toEqual(
            cleanDelete[role].aws
          );
          expect(s.github.snapshot()).toEqual(cleanDelete[role].github);
        }

        // The first session's Retry deletion still ends in the same place,
        // once its own workflow had finished. Before that, it would run the
        // workflow again for an environment that is already gone. The fake
        // state package always answers deleted; a real one already deleted
        // answers 404, which ghcr.ts accepts only with read:packages (#1466).
        const restored = operations.get(op.operationId);
        const workflowDone =
          restored.stages.find(
            (stage: { id: string }) => stage.id === STAGE_DELETE_RADIUS_ENV
          )?.state === "succeeded";
        if (elsewhere && !workflowDone) return;
        s.onSleep = async () => {
          const wait = operations.get(op.operationId)?.context?.awsLockWait;
          if (wait) await removeAwsDeployIdentityLock(wait, s.outside.runAws);
        };
        await runDelete(s, restored);
        expect(restored.failure).toBeNull();
        expect(withoutProvider(s.aws.snapshot())).toEqual(
          cleanDelete[role].aws
        );
        expect(s.github.snapshot()).toEqual(cleanDelete[role].github);
        expect(recordedLocks()).toEqual(new Set());
      }
    );
  }
);

describe.each(["new", "reused"] as const)(
  "environment delete on a %s role whose trust update failed after the policy was removed",
  (role) => {
    it("finishes when deleted again from another session", async () => {
      const s = await createAwsScenario(role);
      await completedSetup(s, "succeeded");
      const op = createDeleteOperation(s);
      // As seen live: the CLI timed out and the update never reached IAM.
      s.aws.refuseOnce("iam update-assume-role-policy", "RequestTimeout");
      await runDelete(s, op);
      expect(op.state).toBe("failed_partial");
      expect(op.failure?.code).toBe("aws-role-access-delete-failed");
      expect(s.aws.role(ROLE)?.inline.has(SETUP_POLICY)).toBe(false);
      expect(s.github.environment(ENVIRONMENT)).toBeDefined();
      const workflows = () =>
        s.outside.calls.filter(
          (call) => call.command === "dispatch delete-environment workflow"
        ).length;
      const dispatched = workflows();

      const again = await deleteFromAnotherSession(s);

      expect(again.failure).toBeNull();
      expect(again.state).toBe(cleanDelete[role].state);
      expect(workflows()).toBe(dispatched);
      expect(withoutProvider(s.aws.snapshot())).toEqual(cleanDelete[role].aws);
      expect(s.github.snapshot()).toEqual(cleanDelete[role].github);
    });
  }
);

describe.each(["new", "reused"] as const)(
  "environment delete on a %s role that stopped after recording, then set up again",
  (role) => {
    it("runs the delete workflow again, even once the policy is removed by hand", async () => {
      const s = await createAwsScenario(role);
      await completedSetup(s, "succeeded");
      const op = createDeleteOperation(s);
      s.aws.refuseOnce("iam delete-role-policy", "Throttling");
      await runDelete(s, op);
      expect(op.failure?.code).toBe("aws-role-access-delete-failed");
      expect(
        s.github
          .environment(ENVIRONMENT)
          ?.variables.get("RADIUS_ENVIRONMENT_DELETED")
      ).toBe("true");

      await runSetup(s, createSetupOperation(s, "op_setup_again"));
      expect(
        s.github
          .environment(ENVIRONMENT)
          ?.variables.get("RADIUS_ENVIRONMENT_DELETED")
      ).toBe("false");
      s.aws.role(ROLE)?.inline.delete(SETUP_POLICY);
      const dispatches = () =>
        s.outside.calls.filter(
          (call) => call.command === "dispatch delete-environment workflow"
        ).length;
      const before = dispatches();

      const again = await deleteFromAnotherSession(s);

      expect(dispatches()).toBe(before + 1);
      expect(again.failure?.code).toBe("radius-env-delete-failed");
      expect(s.github.environment(ENVIRONMENT)).toBeDefined();
    });
  }
);

describe.each(["new", "reused"] as const)(
  "environment delete on a %s role while another setup holds the lock",
  (role) => {
    it("keeps its record when that setup resets it before the deletion's first change", async () => {
      const s = await createAwsScenario(role);
      await completedSetup(s, "succeeded");
      // Another session's setup holds the lock through Configure environment.
      const setup = createSetupOperation(s, "op_setup_again");
      expect((await s.access.setup(setup, SETUP_INPUT, s.executor)).ok).toBe(
        true
      );
      const op = createDeleteOperation(s);
      s.aws.refuseOnce("iam update-assume-role-policy", "RequestTimeout");
      let configured = false;
      s.onSleep = async () => {
        if (configured) return;
        configured = true;
        // What Configure environment writes, then the setup's release.
        await s.outside.gh([
          "variable",
          "set",
          "RADIUS_ENVIRONMENT_DELETED",
          "--body",
          "false",
          "--env",
          ENVIRONMENT,
          "--repo",
          REPO
        ]);
        await s.access.release(setup);
      };
      await runDelete(s, op);
      s.onSleep = null;
      expect(configured).toBe(true);
      expect(op.failure?.code).toBe("aws-role-access-delete-failed");
      expect(
        s.github
          .environment(ENVIRONMENT)
          ?.variables.get("RADIUS_ENVIRONMENT_DELETED")
      ).toBe("true");

      const again = await deleteFromAnotherSession(s);

      expect(again.failure).toBeNull();
      expect(withoutProvider(s.aws.snapshot())).toEqual(cleanDelete[role].aws);
      expect(s.github.snapshot()).toEqual(cleanDelete[role].github);
    });
  }
);

describe.each(["new", "reused"] as const)(
  "environment delete on a %s role whose policy read failed, then set up again",
  (role) => {
    it("runs the workflow on Retry deletion once the record is cleared, even with the policy removed by hand", async () => {
      const s = await createAwsScenario(role);
      await completedSetup(s, "succeeded");
      const first = createDeleteOperation(s);
      s.aws.refuseOnce("iam update-assume-role-policy", "RequestTimeout");
      await runDelete(s, first);
      expect(first.failure?.code).toBe("aws-role-access-delete-failed");
      const again = createDeleteOperation(s, "op_delete_again");
      s.aws.refuseOnce("iam get-role-policy", "AccessDenied");
      await runDelete(s, again);
      expect(again.failure?.code).toBe("aws-environment-policy-unreadable");

      await runSetup(s, createSetupOperation(s, "op_setup_again"));
      s.aws.role(ROLE)?.inline.delete(SETUP_POLICY);
      const dispatches = () =>
        s.outside.calls.filter(
          (call) => call.command === "dispatch delete-environment workflow"
        ).length;
      const before = dispatches();

      beginRetryAttempt(again, "deletion");
      applyDeletionRetry(again);
      await runDelete(s, again);

      expect(dispatches()).toBe(before + 1);
      expect(again.failure?.code).toBe("radius-env-delete-failed");
      expect(s.github.environment(ENVIRONMENT)).toBeDefined();
    });
  }
);

// A deletion that stopped after it removed the environment's policy, with the
// record that lets another session skip the delete workflow.
async function stoppedAfterPolicy(s: AwsScenario): Promise<void> {
  await completedSetup(s, "succeeded");
  const first = createDeleteOperation(s);
  s.aws.refuseOnce("iam update-assume-role-policy", "RequestTimeout");
  await runDelete(s, first);
  expect(first.failure?.code).toBe("aws-role-access-delete-failed");
  expect(s.aws.role(ROLE)?.inline.has(SETUP_POLICY)).toBe(false);
}

// The outside calls of a deletion from another session that skips the
// workflow, with nobody else at work.
async function skipPathPoints(role: SetupRole) {
  const s = await createAwsScenario(role);
  await stoppedAfterPolicy(s);
  const start = s.outside.calls.length;
  await runDelete(s, createDeleteOperation(s, "op_delete_again"));
  const points = s.outside.calls.slice(start).map((call) => ({
    at: call.index - start,
    command: call.command
  }));
  operations.clear();
  await configureOperationStore(disabledOperationStore());
  return points;
}

const skipPoints = {
  new: await skipPathPoints("new"),
  reused: await skipPathPoints("reused")
};

// Another session's setup starts just before the skipping deletion's call
// `at`. It runs to the end then, or, when the deletion holds the deploy role's
// lock, waits for that lock while the deletion goes on. A setup that gets the
// lock only after the deletion removed the GitHub environment fails, so its
// error is returned rather than thrown.
async function setupDuringSkip(s: AwsScenario, at: number) {
  let setup: Promise<unknown> = Promise.resolve(null);
  s.outside.interleave(at, async () => {
    setup = runSetup(s, createSetupOperation(s, "op_setup_again")).then(
      () => null,
      (error: unknown) => error
    );
    if (s.aws.locks().length === 0) await setup;
  });
  const start = s.outside.calls.length;
  const again = createDeleteOperation(s, "op_delete_again");
  await runDelete(s, again);
  const setupError = await setup;
  return { again, setupError, calls: s.outside.calls.slice(start) };
}

const dispatched = (call: OutsideCall) =>
  call.command === "dispatch delete-environment workflow";

describe.each(["new", "reused"] as const)(
  "environment delete on a %s role that skips the workflow, with another session's setup at each of its outside calls",
  (role) => {
    it.each(skipPoints[role])("$at $command", async ({ at }) => {
      const s = await createAwsScenario(role);
      await stoppedAfterPolicy(s);

      const { again, setupError, calls } = await setupDuringSkip(s, at);

      expect(again.failure).toBeNull();
      if (setupError) expect(s.github.environment(ENVIRONMENT)).toBeUndefined();
      expect(s.aws.locks()).toEqual([]);
      expect(recordedLocks()).toEqual(new Set());
      // A setup that finished before the deletion's first AWS change set the
      // environment up again, so the deletion must run the workflow, with its
      // check for deployed applications, before it removes anything.
      const configured = calls.findIndex(
        (call) =>
          call.command === "gh variable set" &&
          call.args.includes("RADIUS_ENVIRONMENT_DELETED") &&
          argument(call, "--body") === "false"
      );
      const firstChange = calls.findIndex(
        (call) => call.command === "iam delete-role-policy"
      );
      if (configured >= 0 && configured < firstChange) {
        expect(calls.slice(configured, firstChange).some(dispatched)).toBe(
          true
        );
        expect(withoutProvider(s.aws.snapshot())).toEqual(
          cleanDelete[role].aws
        );
        expect(s.github.snapshot()).toEqual(cleanDelete[role].github);
      }
    });
  }
);

describe.each(["new", "reused"] as const)(
  "environment delete on a %s role that skips the workflow, then another session's setup restores the environment before the deletion takes the lock",
  (role) => {
    it("runs the workflow instead of removing the restored environment", async () => {
      const s = await createAwsScenario(role);
      await stoppedAfterPolicy(s);
      // The deletion has read the record and the missing policy, and decided
      // to skip; its next call takes the lock.
      const at =
        skipPoints[role].findIndex(
          (point) => point.command === "iam get-role-policy"
        ) + 1;

      const { again, setupError, calls } = await setupDuringSkip(s, at);

      expect(setupError).toBeNull();
      expect(calls.filter(dispatched)).toHaveLength(1);
      expect(again.failure).toBeNull();
      expect(again.steps.map((step: { label: string }) => step.label)).toEqual(
        expect.arrayContaining([
          "An earlier deletion already deleted the Radius environment and started removing its AWS access",
          "The environment may have been set up again since the delete workflow ran, so it runs the workflow again"
        ])
      );
      expect(withoutProvider(s.aws.snapshot())).toEqual(cleanDelete[role].aws);
      expect(s.github.snapshot()).toEqual(cleanDelete[role].github);
    });
  }
);

describe.each(["new", "reused"] as const)(
  "environment delete on a %s role that skipped the workflow and crashed before taking the lock",
  (role) => {
    it("checks the skip again under the lock after a restart, and runs the workflow once setup restored the environment", async () => {
      const s = await createAwsScenario(role);
      await stoppedAfterPolicy(s);
      const again = createDeleteOperation(s, "op_delete_again");
      await operations.persist();
      const at = skipPoints[role].findIndex(
        (point) => point.command === "iam get-role-policy"
      );
      s.outside.arm(at + 1, "crash-before");
      expect(await s.outside.until(() => runDelete(s, again))).toBe("crashed");
      await restart(s.outside);
      const restored = operations.get(again.operationId);
      expect(
        restored.stages.find(
          (stage: { id: string }) => stage.id === STAGE_DELETE_RADIUS_ENV
        )?.state
      ).toBe("succeeded");

      await runSetup(s, createSetupOperation(s, "op_setup_again"));
      const from = s.outside.calls.length;
      await runDelete(s, restored);

      expect(s.outside.calls.slice(from).filter(dispatched)).toHaveLength(1);
      expect(restored.failure).toBeNull();
      expect(withoutProvider(s.aws.snapshot())).toEqual(cleanDelete[role].aws);
      expect(s.github.snapshot()).toEqual(cleanDelete[role].github);
    });
  }
);

// The outside calls of a clean delete from after its workflow finished
// through its GitHub environment delete. After that, no other session can
// start a delete, because the delete route reads the GitHub environment.
async function afterWorkflowPoints(role: SetupRole) {
  const s = await createAwsScenario(role);
  await completedSetup(s, "succeeded");
  const start = s.outside.calls.length;
  await runDelete(s, createDeleteOperation(s));
  const calls = s.outside.calls.slice(start);
  const workflow = calls.findIndex(dispatched);
  const githubDelete = calls.findIndex(
    (call) => call.command === `DELETE environment ${ENVIRONMENT}`
  );
  const points = calls.slice(workflow + 1, githubDelete + 1).map((call) => ({
    at: call.index - start,
    command: call.command
  }));
  operations.clear();
  await configureOperationStore(disabledOperationStore());
  return points;
}

const secondDeletePoints = {
  new: await afterWorkflowPoints("new"),
  reused: await afterWorkflowPoints("reused")
};

describe.each(["new", "reused"] as const)(
  "environment delete on a %s role, with a delete from another session started at each outside call after the first one's workflow",
  (role) => {
    it.each(secondDeletePoints[role])("$at $command", async ({ at }) => {
      const s = await createAwsScenario(role);
      await completedSetup(s, "succeeded");
      const first = createDeleteOperation(s);
      let second: ReturnType<typeof createDeleteOperation> | null = null;
      let running: Promise<void> = Promise.resolve();
      s.outside.interleave(at, async () => {
        // Admitted while the GitHub environment is still there.
        second = createDeleteOperation(s, "op_delete_again");
        running = runDelete(s, second);
        if (s.aws.locks().length === 0) await running;
      });

      await runDelete(s, first);
      await running;

      expect(first.failure).toBeNull();
      if (!second) throw new Error("The second delete never started.");
      const again: ReturnType<typeof createDeleteOperation> = second;
      // A second delete that read the record before the first one wrote it
      // runs the workflow too, which fails once the first one removed the
      // role's access. Its Retry deletion then skips the workflow and
      // finishes. Any other failure is a bug.
      if (again.failure) {
        expect(again.failure.code).toBe("radius-env-delete-failed");
        const dispatches = s.outside.calls.filter(dispatched).length;
        beginRetryAttempt(again, "deletion");
        applyDeletionRetry(again);
        await runDelete(s, again);
        expect(again.failure).toBeNull();
        expect(s.outside.calls.filter(dispatched)).toHaveLength(dispatches);
      }
      expect(s.aws.locks()).toEqual([]);
      expect(withoutProvider(s.aws.snapshot())).toEqual(cleanDelete[role].aws);
      expect(s.github.snapshot()).toEqual(cleanDelete[role].github);
    });
  }
);

// Another session's setup, run to the end. A lock a stopped deletion left
// is removed once Remove lock is offered, as the person would.
async function setUpAgain(s: AwsScenario): Promise<void> {
  if (!s.github.environment(ENVIRONMENT)) s.github.addEnvironment(ENVIRONMENT);
  const setup = createSetupOperation(s, "op_setup_again");
  s.onSleep = async () => {
    const wait = operations.get(setup.operationId)?.context?.awsLockWait;
    if (wait?.removable) {
      await removeAwsDeployIdentityLock(wait, s.outside.runAws);
    }
  };
  await runSetup(s, setup);
  s.onSleep = null;
  assertSetupFinished(s, setup);
}

// Retry deletion of `operationId`, as the person does after a stop or a
// restart. A lock the deletion never saved is removed once offered.
async function retryDeletion(s: AwsScenario, operationId: string) {
  const op = operations.get(operationId);
  if (isTerminalState(op.state)) {
    beginRetryAttempt(op, "deletion");
    applyDeletionRetry(op);
  }
  s.onSleep = async () => {
    const wait = operations.get(operationId)?.context?.awsLockWait;
    if (wait?.removable) {
      await removeAwsDeployIdentityLock(wait, s.outside.runAws);
    }
  };
  const from = s.outside.calls.length;
  await runDelete(s, op);
  s.onSleep = null;
  return { op, calls: s.outside.calls.slice(from) };
}

const failGitHubDelete = (s: AwsScenario) =>
  s.outside.armWhen(
    (call) => call.command === `DELETE environment ${ENVIRONMENT}`,
    "fail"
  );

describe.each(["new", "reused"] as const)(
  "environment delete on a %s role whose GitHub environment delete failed, then set up again before Retry deletion",
  (role) => {
    it("runs the workflow, and keeps the restored environment while apps are deployed, after it skipped the workflow", async () => {
      const s = await createAwsScenario(role);
      await stoppedAfterPolicy(s);
      const again = createDeleteOperation(s, "op_delete_again");
      const from = s.outside.calls.length;
      failGitHubDelete(s);
      await runDelete(s, again);
      expect(again.failure?.stage).toBe(STAGE_DELETE_GITHUB_ENV);
      expect(s.outside.calls.slice(from).filter(dispatched)).toHaveLength(0);

      await setUpAgain(s);
      const restored = withoutProvider(s.aws.snapshot());
      s.appsDeployed = true;

      const { op, calls } = await retryDeletion(s, again.operationId);

      expect(calls.filter(dispatched)).toHaveLength(1);
      expect(op.state).toBe("action_required");
      expect(withoutProvider(s.aws.snapshot())).toEqual(restored);
      expect(s.github.environment(ENVIRONMENT)).toBeDefined();
    });

    it("runs the workflow again, and keeps the restored environment while apps are deployed, after its own workflow ran", async () => {
      const s = await createAwsScenario(role);
      await completedSetup(s, "succeeded");
      const op = createDeleteOperation(s);
      failGitHubDelete(s);
      await runDelete(s, op);
      expect(op.failure?.stage).toBe(STAGE_DELETE_GITHUB_ENV);

      await setUpAgain(s);
      const restored = withoutProvider(s.aws.snapshot());
      s.appsDeployed = true;

      const { calls } = await retryDeletion(s, op.operationId);

      expect(calls.filter(dispatched)).toHaveLength(1);
      expect(op.state).toBe("action_required");
      expect(withoutProvider(s.aws.snapshot())).toEqual(restored);
      expect(s.github.environment(ENVIRONMENT)).toBeDefined();
    });
  }
);

// Every way a delete stops part way: refused, or crashed before or after,
// at each of its outside calls.
const partialDeletePoints = {
  new: await discover(
    "new",
    async (s) => {
      await completedSetup(s, "succeeded");
      const op = createDeleteOperation(s);
      return { run: () => runDelete(s, op) };
    },
    ["fail", "crash-before", "crash-after"]
  ),
  reused: await discover(
    "reused",
    async (s) => {
      await completedSetup(s, "succeeded");
      const op = createDeleteOperation(s);
      return { run: () => runDelete(s, op) };
    },
    ["fail", "crash-before", "crash-after"]
  )
};

describe.each(["new", "reused"] as const)(
  "environment delete on a %s role stopped at each outside call, then set up again in another session before Retry deletion",
  (role) => {
    it.each(partialDeletePoints[role])(
      "$at $command ($kind)",
      async ({ at, kind }) => {
        const s = await createAwsScenario(role);
        await completedSetup(s, "succeeded");
        const op = createDeleteOperation(s);
        await operations.persist();
        s.outside.arm(at, kind);
        if ((await s.outside.until(() => runDelete(s, op))) === "crashed") {
          await restart(s.outside);
        }
        const stopped = operations.get(op.operationId);
        if (stopped.state === "succeeded") return;
        await setUpAgain(s);
        const restored = withoutProvider(s.aws.snapshot());
        s.appsDeployed = true;

        const { calls } = await retryDeletion(s, op.operationId);

        // Nothing the setup restored is removed without the workflow, whose
        // check refuses while apps are deployed. Known gap, apart from AWS
        // access: a Retry after the GitHub environment delete still deletes
        // the state package, which is named by repository and environment,
        // so it is the restored environment's.
        expect(
          writeLabels(
            calls.filter(
              (call) =>
                !dispatched(call) &&
                !isLockRelease(call) &&
                call.command !== "DELETE state package" &&
                !(
                  call.command === "iam create-policy" &&
                  argument(call, "--policy-name").startsWith("radius-lock-")
                )
            )
          )
        ).toEqual([]);
        expect(withoutProvider(s.aws.snapshot())).toEqual(restored);
        expect(s.github.environment(ENVIRONMENT)).toBeDefined();
      }
    );
  }
);

describe.each(["new", "reused"] as const)(
  "environment delete on a %s role whose lock release landed but was never saved",
  (role) => {
    it("releases only the lock on Retry deletion, keeping an environment created again since", async () => {
      const s = await createAwsScenario(role);
      await completedSetup(s, "succeeded");
      const op = createDeleteOperation(s);
      await operations.persist();
      s.outside.armWhen(
        (call) =>
          call.command === "iam delete-policy" &&
          call.args.join(" ").includes(":policy/radius-lock-"),
        "crash-after"
      );
      expect(await s.outside.until(() => runDelete(s, op))).toBe("crashed");
      await restart(s.outside);
      expect(recordedLocks()).toEqual(new Set([expect.any(String)]));

      // Another setup creates the environment again before the retry.
      s.github.addEnvironment(ENVIRONMENT);
      const again = createSetupOperation(s, "op_setup_again");
      await runSetup(s, again);
      const recreated = withoutProvider(s.aws.snapshot());
      expect(recreated.roles[0]?.inline).toContain(SETUP_POLICY);

      await runDelete(s, operations.get(op.operationId));

      expect(withoutProvider(s.aws.snapshot())).toEqual(recreated);
      expect(recordedLocks()).toEqual(new Set());
      // The new environment adopted the state package, so it stays.
      expect(s.statePackage).toBe(true);
      expect(operations.get(op.operationId).state).toBe(
        "succeeded_with_warnings"
      );
    });
  }
);

describe.each(["new", "reused"] as const)(
  "environment delete on a %s role whose lock release IAM refused",
  (role) => {
    it.each([
      ["the person removed the lock by hand", true],
      ["the lock is still there", false]
    ])(
      "retries only the lock after a restart, when %s, keeping an environment created again since",
      async (_label, removedByHand) => {
        const s = await createAwsScenario(role);
        await completedSetup(s, "succeeded");
        const op = createDeleteOperation(s);
        await operations.persist();
        // With the boundary already gone, the next delete-policy is the lock
        // release. IAM refuses it, and the deletion finishes without it.
        s.aws.policies.delete(
          awsAppBoundary(ACCOUNT, s.github.repoId, ENVIRONMENT).arn
        );
        s.aws.refuseOnce("iam delete-policy", "AccessDenied");
        await runDelete(s, op);
        expect(op.state).toBe("succeeded_with_warnings");
        const [held] = s.aws.locks();
        expect(held).toBeDefined();

        await restart(s.outside);
        expect(recordedLocks()).toEqual(new Set([held?.PolicyId]));
        expect(actionIds(op.operationId)).toEqual(["retry-deletion"]);
        if (removedByHand && held) {
          await removeAwsDeployIdentityLock(
            { policyArn: held.Arn, policyId: held.PolicyId },
            s.outside.runAws
          );
        }

        // Another setup creates the environment again before the retry.
        // While the old lock is still there, it waits; the old deletion has
        // stopped, so the person removes that lock to let it go on.
        s.github.addEnvironment(ENVIRONMENT);
        const again = createSetupOperation(s, "op_setup_again");
        s.onSleep = async () => {
          const wait = operations.get(again.operationId)?.context?.awsLockWait;
          if (wait?.policyId === held?.PolicyId) {
            await removeAwsDeployIdentityLock(wait, s.outside.runAws);
          }
        };
        await runSetup(s, again);
        s.onSleep = null;
        const recreated = withoutProvider(s.aws.snapshot());
        expect(recreated.roles[0]?.inline).toContain(SETUP_POLICY);

        const retrying = s.outside.calls.length;
        const restored = operations.get(op.operationId);
        beginRetryAttempt(restored, "deletion");
        applyDeletionRetry(restored);
        await runDelete(s, restored);

        expect(withoutProvider(s.aws.snapshot())).toEqual(recreated);
        expect(
          writeLabels(s.outside.calls.slice(retrying)).filter(
            (label) => !label.endsWith("iam delete-policy")
          )
        ).toEqual([]);
        expect(recordedLocks()).toEqual(new Set());
        expect(restored.state).toBe("succeeded");
      }
    );
  }
);

const DRIFTED_SUBJECT = "repo:octo@7/shop@42:environment:dev";

// The state package is named by repository and environment, so a setup of dev
// again uses the same package. A deletion that stopped after its GitHub
// environment delete must not take it from the environment created since.
// The package stage's outside calls of a clean delete: its environment list
// reads and the package delete, after the GitHub environment delete.
function packageStagePoints(role: SetupRole) {
  const calls: Point[] = [];
  let seen = false;
  for (const point of deletePoints[role]) {
    if (point.command === `DELETE environment ${ENVIRONMENT}`) seen = true;
    else if (
      seen &&
      (point.command === "DELETE state package" ||
        point.command.startsWith("gh api"))
    ) {
      calls.push(point);
    }
  }
  const order = [...new Set(calls.map((point) => point.at))];
  return calls.map((point) => ({
    n: order.indexOf(point.at),
    command: point.command,
    kind: point.kind
  }));
}
const packagePoints = {
  new: packageStagePoints("new"),
  reused: packageStagePoints("reused")
};

// The `n`th package stage call of the deletion, not counting calls a setup
// makes meanwhile.
function packageStageCall(n: number, settingUp: () => boolean) {
  let seen = false;
  let count = 0;
  return (call: { command: string }) => {
    if (call.command === `DELETE environment ${ENVIRONMENT}`) seen = true;
    if (!seen || settingUp()) return false;
    if (
      call.command !== "DELETE state package" &&
      !call.command.startsWith("gh api")
    ) {
      return false;
    }
    return count++ === n;
  };
}

it("lists the package stage's check, delete, and post-delete check", () => {
  for (const role of ["new", "reused"] as const) {
    expect(
      packagePoints[role].map(
        ({ n, command, kind }) => `${n} ${command} ${kind}`
      )
    ).toEqual([
      "0 gh api --paginate crash-before",
      "1 DELETE state package crash-before",
      "1 DELETE state package crash-after",
      "2 gh api --paginate crash-before"
    ]);
  }
});

describe.each(["new", "reused"] as const)(
  "environment delete on a %s role stopped at its state package delete, then set up again",
  (role) => {
    it.each([
      [
        "refused for access, then Retry deletion",
        "fail",
        "state-package-environment-exists"
      ],
      ["crashed before the call", "crash-before", "state-package-may-be-lost"],
      [
        "crashed after the call landed",
        "crash-after",
        "state-package-may-be-lost"
      ]
    ] as const)(
      "deletes nothing more on Retry: %s",
      async (_label, kind, code) => {
        const s = await createAwsScenario(role);
        await completedSetup(s, "succeeded");
        const op = createDeleteOperation(s);
        await operations.persist();
        s.outside.armWhen(
          (call) => call.command === "DELETE state package",
          kind
        );
        if (kind === "fail") {
          await runDelete(s, op);
          expect(op.failure?.code).toBe("state-package-delete-failed");
        } else {
          expect(await s.outside.until(() => runDelete(s, op))).toBe("crashed");
          await restart(s.outside);
        }
        expect(s.github.environment(ENVIRONMENT)).toBeUndefined();
        expect(s.statePackage).toBe(kind !== "crash-after");

        // Another session sets dev up again. Its bootstrap adopts the package
        // that is there, or creates one.
        s.github.addEnvironment(ENVIRONMENT);
        await runSetup(s, createSetupOperation(s, "op_setup_again"));
        s.statePackage = true;
        const recreated = withoutProvider(s.aws.snapshot());
        const github = s.github.snapshot();

        const restored = operations.get(op.operationId);
        if (kind === "fail") {
          beginRetryAttempt(restored, "deletion");
          applyDeletionRetry(restored);
        }
        const retrying = s.outside.calls.length;
        await runDelete(s, restored);

        expect(s.statePackage).toBe(true);
        expect(writeLabels(s.outside.calls.slice(retrying))).toEqual([]);
        expect(withoutProvider(s.aws.snapshot())).toEqual(recreated);
        expect(s.github.snapshot()).toEqual(github);
        expect(restored.state).toBe("succeeded_with_warnings");
        expect(
          restored.steps.find(
            (step: { kind: string }) => step.kind === "warning"
          )?.warning?.code
        ).toBe(code);
        expect(actionIds(op.operationId)).not.toContain("retry-deletion");
      }
    );

    it.each(packagePoints[role])(
      "crashed at package stage call $n, $command ($kind), with dev set up again before the package delete",
      async ({ n, kind }) => {
        const s = await createAwsScenario(role);
        await completedSetup(s, "succeeded");
        const op = createDeleteOperation(s);
        await operations.persist();
        let settingUp = false;
        const setUpAgain = async () => {
          if (s.github.environment(ENVIRONMENT)) return;
          settingUp = true;
          s.github.addEnvironment(ENVIRONMENT);
          await runSetup(s, createSetupOperation(s, "op_setup_again"));
          // Bootstrap adopts the package that is there, or creates one.
          s.statePackage = true;
          settingUp = false;
        };
        s.beforeStatePackageDelete = setUpAgain;
        s.outside.armWhen(
          packageStageCall(n, () => settingUp),
          kind
        );
        expect(await s.outside.until(() => runDelete(s, op))).toBe("crashed");
        await restart(s.outside);
        // A crash before the run reached the package delete: dev is set up
        // again before the restarted run goes on.
        s.beforeStatePackageDelete = null;
        await setUpAgain();
        const adopted = s.statePackage;

        const restored = operations.get(op.operationId);
        await runDelete(s, restored);

        const codes = restored.steps
          .filter((step: { kind: string }) => step.kind === "warning")
          .map((step: { warning?: { code?: string } }) => step.warning?.code);
        expect(s.github.environment(ENVIRONMENT)).toBeDefined();
        expect(restored.state).toBe("succeeded_with_warnings");
        if (s.statePackage) {
          // Nothing deleted the package dev uses now.
          expect(adopted).toBe(true);
        } else {
          // dev lost the package it adopted: say so, and never that it was kept.
          expect(codes).not.toContain("state-package-environment-exists");
          expect(
            codes.some(
              (code: string | undefined) =>
                code === "state-package-may-be-lost" ||
                code === "state-package-environment-created"
            )
          ).toBe(true);
        }
      }
    );

    it("deletes the package on a first attempt", async () => {
      const s = await createAwsScenario(role);
      await completedSetup(s, "succeeded");
      const op = createDeleteOperation(s);
      await runDelete(s, op);
      expect(s.statePackage).toBe(false);
      expect(op.state).toBe("succeeded");
    });

    it("warns when dev is set up again between its check and the package delete", async () => {
      const s = await createAwsScenario(role);
      await completedSetup(s, "succeeded");
      const op = createDeleteOperation(s);
      s.beforeStatePackageDelete = async () => {
        s.beforeStatePackageDelete = null;
        s.github.addEnvironment(ENVIRONMENT);
        await runSetup(s, createSetupOperation(s, "op_setup_again"));
      };
      await runDelete(s, op);
      expect(s.statePackage).toBe(false);
      expect(op.state).toBe("succeeded_with_warnings");
      expect(
        op.steps.find((step: { kind: string }) => step.kind === "warning")
          ?.warning?.code
      ).toBe("state-package-environment-created");
    });
  }
);

// Someone removed the ID-based subject from the role's trust by hand.
async function driftedEnvironment(s: AwsScenario): Promise<void> {
  await completedSetup(s, "succeeded");
  const role = s.aws.role(ROLE);
  if (!role) throw new Error("Setup created no role.");
  role.AssumeRolePolicyDocument = JSON.parse(
    JSON.stringify(role.AssumeRolePolicyDocument).replace(
      `,"${DRIFTED_SUBJECT}"`,
      ""
    )
  );
}

const repairPoints = await discover(
  "new",
  async (s) => {
    await driftedEnvironment(s);
    return { run: () => runRepair(s) };
  },
  ["crash-before", "crash-after"]
);

describe("Repair, crashed at each outside call", () => {
  it("starts from a role that no longer trusts the environment's ID-based subject", async () => {
    const s = await createAwsScenario("new");
    await driftedEnvironment(s);
    expect(
      JSON.stringify(s.aws.role(ROLE)?.AssumeRolePolicyDocument)
    ).not.toContain(DRIFTED_SUBJECT);
  });

  it.each(repairPoints)("$at $command ($kind)", async ({ at, kind }) => {
    const s = await createAwsScenario("new");
    await driftedEnvironment(s);
    s.outside.arm(at, kind);
    expect(await s.outside.until(() => runRepair(s))).toBe("crashed");
    await restart(s.outside);
    expect(callsAfterCrash(s)).toEqual([]);

    // Repair keeps no record, so a lock it left names no operation. Until a
    // follow-up records it, another run offers Remove lock once it is 10
    // minutes old, and not before.
    const [stray, ...others] = s.aws.locks();
    expect(others).toEqual([]);
    if (stray) {
      expect(stray.Description).toContain('"action":"repair"');
      expect(stray.Description).toContain('"operationId":""');
      const early = await runRepair(s);
      expect(early.status).toBe(409);
      expect(String(early.body.error)).not.toContain("aws iam delete-policy");
      s.clock.now = Date.parse(stray.CreateDate) + 10 * 60 * 1000;
      const late = await runRepair(s);
      expect(String(late.body.error)).toContain(
        `prints ${stray.PolicyId}, the lock shown here`
      );
      await removeAwsDeployIdentityLock(
        { policyArn: stray.Arn, policyId: stray.PolicyId },
        s.outside.runAws
      );
    }
    const repaired = await runRepair(s);
    expect(repaired.status).toBe(200);
    expect(
      JSON.stringify(s.aws.role(ROLE)?.AssumeRolePolicyDocument)
    ).toContain(DRIFTED_SUBJECT);
    expect(s.aws.locks()).toEqual([]);
  });
});

// The first role read comes after the lock is taken and saved.
const lockedAt =
  setupPoints.new.find((point) => point.command === "iam get-role")?.at ?? -1;

// A setup the extension crashed in while it held the lock, so its release
// never ran and the restored record still names the lock.
async function crashedHoldingLock(s: AwsScenario): Promise<string> {
  const op = createSetupOperation(s);
  await operations.persist();
  s.outside.arm(lockedAt, "crash-before");
  expect(await s.outside.until(() => runSetup(s, op))).toBe("crashed");
  await restart(s.outside);
  return op.operationId;
}

// Abandon setup and Exit setup release a lock the setup still records.
async function releaseLock(s: AwsScenario, operationId: string) {
  await releaseRecordedAwsLock(operations.get(operationId), {
    awsEnabled: true,
    remove: (lock) => removeAwsDeployIdentityLock(lock, s.outside.runAws),
    errorMessage: String
  });
  await operations.persist();
}

const releasePoints = await discover(
  "new",
  async (s) => {
    const operationId = await crashedHoldingLock(s);
    return { run: () => releaseLock(s, operationId) };
  },
  ["crash-before", "crash-after"]
);

describe("Abandon setup's lock release, crashed at each outside call", () => {
  it("starts from a lock the crashed setup recorded", async () => {
    const s = await createAwsScenario("new");
    await crashedHoldingLock(s);
    expect(recordedLocks().size).toBe(1);
    expect(s.aws.locks()).toHaveLength(1);
  });

  it.each(releasePoints)("$at $command ($kind)", async ({ at, kind }) => {
    const s = await createAwsScenario("new");
    const operationId = await crashedHoldingLock(s);
    s.outside.arm(at, kind);
    expect(await s.outside.until(() => releaseLock(s, operationId))).toBe(
      "crashed"
    );
    const savesAtCrash = s.disk.saves;
    await restart(s.outside);
    expect(callsAfterCrash(s)).toEqual([]);
    expect(lostLocks(s, operationId, kind, savesAtCrash)).toEqual([]);

    // Released or still named, the next release ends with neither.
    await releaseLock(s, operationId);
    expect(s.aws.locks()).toEqual([]);
    expect(recordedLocks()).toEqual(new Set());
  });
});
