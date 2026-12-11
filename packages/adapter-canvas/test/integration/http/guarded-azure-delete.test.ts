import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createDeploymentMutationClaims } from "@radius-project/adapter-shared";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  buildDeleteStages,
  configureOperationStore,
  createOperation,
  operations
} from "../../../src/operations.js";
import {
  createFileOperationStore,
  disabledOperationStore
} from "../../../src/operation-store.js";
import { createEnvironmentExecutionOwner } from "../../../src/runtime/environment-execution-owner.js";
import { composeAzureEnvironmentDelete } from "../../../src/runtime/compose-azure-environment-delete.js";
import { createProductionAzureEnvironmentDelete } from "../../../src/runtime/production-azure-environment-delete.js";
import {
  login,
  ok,
  target
} from "../../support/server/application-delete-fixture.js";
import { successfulSelectedGhExecutor } from "../../support/server/selected-gh.js";
import { createTestCanvasServerRuntime } from "../../support/server/production-runtime.js";

it.each([
  "awaiting-save",
  "identity-unavailable",
  "partial-cleanup",
  "unsent-reservation",
  "completed",
  "corrupt-evidence",
  "missing-attempt",
  "retry"
] as const)(
  "projects the exact restored Azure journal (%s) over real loopback (RF-08)",
  async (ending) => {
    const dir = await mkdtemp(join(tmpdir(), "radius-delete-http-"));
    const claims = createDeploymentMutationClaims(dir);
    const owner = createEnvironmentExecutionOwner();
    const op = createOperation({
      kind: "delete",
      provider: "azure",
      repo: target.repo,
      environment: target.environment,
      stages: buildDeleteStages({ includeAzureCleanup: true })
    });
    op.request = {
      ...target,
      provider: "azure",
      guardedAzureDelete: true
    };
    const store = createFileOperationStore({
      filePath: join(dir, "operations.json")
    });
    await configureOperationStore(store);
    operations.start(op);
    await operations.persist();
    operations.clear();
    await configureOperationStore(store);
    const reservation = {
      host: "github.com",
      repository: target.repo,
      repositoryId: 5,
      environment: target.environment,
      environmentId: 11,
      operationId: "attempt",
      accountId: 17,
      login,
      tenantId: "tenant",
      clientId: "client",
      subscriptionId: "subscription",
      resourceGroup: "group",
      cluster: "cluster",
      registry: "ghcr.io/octo/radius-state",
      archive: "radius-state",
      workflowId: 22,
      workflowRevision: "b".repeat(40),
      workflowChainDigest: "c".repeat(64)
    };
    const acquired = claims.reserveAzureDelete(reservation, {
      visibleOperationId: op.operationId
    });
    if (acquired.kind !== "acquired") throw new Error("Missing test journal");
    if (ending === "retry") acquired.owner.settleUnsent();
    else if (ending !== "unsent-reservation") {
      acquired.owner.record({
        kind: "possible-send",
        correlationId: "env-delete-01234567-89ab-4cde-8f01-23456789abcd"
      });
      acquired.owner.record({ kind: "receipt", runId: 99, attempt: 1 });
    }
    if (ending === "completed" || ending === "partial-cleanup") {
      acquired.owner.record({
        kind: "state-saved",
        manifestDigest: "d".repeat(64)
      });
      const stages = ["credential", "environment", "package"] as const;
      for (const stage of ending === "completed" ? stages : (
        stages.slice(0, 1)
      )) {
        acquired.owner.record({ kind: "cleanup-intent", stage });
        acquired.owner.record({
          kind: "cleanup-settled",
          stage,
          evidenceDigest: "e".repeat(64)
        });
      }
      if (ending === "completed") acquired.owner.complete();
    }
    acquired.owner.close();
    if (ending === "corrupt-evidence" || ending === "missing-attempt") {
      const file = (await readdir(dir)).find((name) =>
        name.endsWith(".sqlite")
      );

      if (!file) throw new Error("Missing test journal file");
      const db = new DatabaseSync(join(dir, file));
      try {
        db.exec(
          ending === "missing-attempt" ?
            "DELETE FROM deployment_claims"
          : "UPDATE deployment_claims SET intent = '{invalid'"
        );
      } finally {
        db.close();
      }
    }
    const run = vi.fn(async (args: string[]) => {
      if (args[0] === "api" && args[1] === "/user") {
        if (ending === "identity-unavailable")
          return { code: 1, stderr: "gh: HTTP 403 Forbidden", stdout: "" };
        return ok({ login, id: 17 });
      }
      if (args[0] === "api" && args[1] === `/repos/${target.repo}`)
        return ok({ full_name: target.repo, id: 5, default_branch: "main" });
      throw new Error(`Unexpected operation ${args.join(" ")}`);
    });
    const disabled = createProductionAzureEnvironmentDelete({
      admission: "disabled",
      claims,
      selectedLogin: async () => login,
      createExecutor: async () => successfulSelectedGhExecutor({ run }),
      assertCurrent: () => {}
    });
    const refuse = () => {
      throw new Error("Unapproved retry must have no external effects.");
    };
    const approve = vi.fn(async () => false);
    const cleanup = vi
      .fn(async () => ({ evidenceDigest: "f".repeat(64) }))
      .mockImplementationOnce(async () => {
        throw new Error("Environment read unavailable");
      });
    const guardedAzureDelete =
      ending === "retry" || ending === "partial-cleanup" ?
        {
          ...composeAzureEnvironmentDelete({
            admission: "enabled",
            archiveEvidence: "exact-run",
            claims,
            authorize: async () => ({
              host: reservation.host,
              repositoryId: reservation.repositoryId,
              accountId: reservation.accountId,
              login
            }),
            identifyReservation: refuse,
            approve,
            revalidate: refuse,
            send: refuse,
            findRun: refuse,
            observeRun: refuse,
            cleanup: ending === "partial-cleanup" ? cleanup : refuse
          }),
          admission: "enabled" as const
        }
      : disabled;
    const legacy = vi.fn(async () => {
      throw new Error("Legacy runner received a guarded record.");
    });
    const runtime = createTestCanvasServerRuntime({
      executionOwner: owner,
      guardedAzureDelete,
      environmentOperationRunner: legacy
    });
    onTestFinished(async () => {
      await runtime.stopServer("exact-delete", true);
      operations.clear();
      await configureOperationStore(disabledOperationStore());
      await rm(dir, { force: true, recursive: true });
    });
    const entry = await runtime.getOrCreateServer(
      "exact-delete",
      "environment"
    );
    if (ending === "partial-cleanup") {
      await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1));
    }
    if (ending === "unsent-reservation") {
      await vi.waitFor(() => {
        expect(claims.lookupAzureDelete(reservation)).toEqual({
          kind: "settled-nonexecution"
        });
      });
    }
    const response = await fetch(
      `${entry.baseUrl}/api/operations/${op.operationId}`
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject(
      ending === "completed" ?
        {
          operation: {
            operationId: op.operationId,
            state: "succeeded",
            actions: []
          },
          guardedAzureDelete: { kind: "completed" }
        }
      : ending === "awaiting-save" ?
        {
          operation: {
            operationId: op.operationId,
            state: "running",
            actions: []
          },
          guardedAzureDelete: {
            kind: "active",
            phase: "awaiting-save-evidence"
          }
        }
      : ending === "retry" || ending === "unsent-reservation" ?
        {
          operation: {
            operationId: op.operationId,
            state: "failed",
            actions: ending === "retry" ? [{ kind: "retry_deletion" }] : []
          },
          guardedAzureDelete: { kind: "settled-nonexecution" }
        }
      : ending === "partial-cleanup" ?
        {
          operation: {
            operationId: op.operationId,
            state: "failed",
            actions: [{ kind: "retry_deletion" }]
          },
          guardedAzureDelete: { kind: "active", phase: "cleanup-unfinished" }
        }
      : ending === "identity-unavailable" ?
        {
          operation: {
            operationId: op.operationId,
            state: "failed",
            actions: [],
            failure: {
              message: expect.stringContaining(
                "could not verify the exact Azure deletion"
              )
            }
          },
          guardedAzureDelete: { kind: "unavailable", retry: false }
        }
      : {
          operation: {
            operationId: op.operationId,
            state: "failed",
            actions: [],
            failure: {
              message: expect.stringContaining("Escalate without retrying")
            }
          },
          guardedAzureDelete: {
            kind: "unavailable",
            reason: ending
          }
        }
    );
    if (ending === "completed") {
      await vi.waitFor(async () => {
        expect((await store.load())?.operations).toContainEqual(
          expect.objectContaining({
            operationId: op.operationId,
            state: "succeeded"
          })
        );
      });
    }
    const control = (action: string) =>
      fetch(`${entry.baseUrl}/api/operations/${op.operationId}/${action}`, {
        method: "POST",
        headers: {
          origin: entry.baseUrl,
          "sec-fetch-site": "same-origin",
          "x-radius-mutation-nonce": String(entry.state.browserMutationNonce)
        }
      });
    expect((await control("abandon")).status).toBe(409);
    expect(approve).not.toHaveBeenCalled();
    expect((await control("retry/deletion")).status).toBe(
      ending === "retry" || ending === "partial-cleanup" ? 202 : 409
    );
    if (ending === "retry") {
      await vi.waitFor(() => {
        expect(approve).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            operationId: expect.not.stringMatching(/^attempt$/u)
          })
        );
        expect(
          claims.resolveAzureDeleteOperation({
            ...reservation,
            operationId: op.operationId
          })
        ).toMatchObject({
          kind: "settled-nonexecution",
          reservation: { operationId: expect.not.stringMatching(/^attempt$/u) }
        });
      });
      expect(claims.lookupAzureDelete(reservation)).toEqual({
        kind: "settled-nonexecution"
      });
    }
    if (ending === "partial-cleanup") {
      await vi.waitFor(async () => {
        expect((await store.load())?.operations).toContainEqual(
          expect.objectContaining({
            operationId: op.operationId,
            state: "succeeded"
          })
        );
      });
      expect(cleanup.mock.calls).toEqual([
        [reservation, "environment", false],
        [reservation, "environment", true],
        [reservation, "package", false]
      ]);
      expect(approve).not.toHaveBeenCalled();
    }
    expect((await control("dismiss")).status).toBe(
      ending === "completed" || ending === "partial-cleanup" ? 200 : 409
    );
    expect(legacy).not.toHaveBeenCalled();
    expect(run.mock.calls.every(([args]) => !args.includes("POST"))).toBe(true);
  }
);

it("does not reserve or replay a restored legacy Azure deletion", async () => {
  const dir = await mkdtemp(join(tmpdir(), "radius-delete-legacy-http-"));
  const store = createFileOperationStore({
    filePath: join(dir, "operations.json")
  });
  const reserve = vi.fn(
    createDeploymentMutationClaims(dir).reserveLegacyAzureDelete
  );
  const runtime = createTestCanvasServerRuntime({
    executionOwner: createEnvironmentExecutionOwner(),
    reserveLegacyAzureDelete: reserve
  });
  onTestFinished(async () => {
    await runtime.stopServer("legacy-delete", true);
    operations.clear();
    await configureOperationStore(disabledOperationStore());
    await rm(dir, { force: true, recursive: true });
  });
  const op = createOperation({
    kind: "delete",
    provider: "azure",
    repo: target.repo,
    environment: target.environment,
    stages: buildDeleteStages({ includeAzureCleanup: true })
  });
  op.request = { ...target, provider: "azure", repoId: 5 };
  await configureOperationStore(store);
  operations.start(op);
  await operations.persist();
  operations.clear();
  await configureOperationStore(store);

  const entry = await runtime.getOrCreateServer("legacy-delete", "environment");
  await vi.waitFor(() => {
    expect(operations.get(op.operationId)).toMatchObject({
      state: "failed",
      failure: {
        message: expect.stringContaining("earlier legacy Azure deletion")
      }
    });
  });
  const retry = await fetch(
    `${entry.baseUrl}/api/operations/${op.operationId}/retry/deletion`,
    {
      method: "POST",
      headers: {
        origin: entry.baseUrl,
        "sec-fetch-site": "same-origin",
        "x-radius-mutation-nonce": String(entry.state.browserMutationNonce)
      }
    }
  );
  expect(retry.status).toBe(409);
  expect(await retry.json()).toMatchObject({
    code: "legacy-azure-deletion-unverified"
  });
  expect(reserve).not.toHaveBeenCalled();
});
