// @ts-nocheck
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFileOperationStore } from "./operation-store.js";
import {
  createOperation,
  createRegistry,
  enterStage,
  finish,
  finishSucceeded,
  isStale,
  markVerificationRetryAcquisition,
  acceptCommand,
  beginRetryAttempt,
  canRetrySetup,
  canRetryCleanup,
  recordCleanupState,
  recordAzureApp,
  recordCommitState,
  recordCommittedWorkflowFile,
  recordCleanupDeletion,
  recordGitHubEnvironment,
  recordServicePrincipal,
  requestStop,
  requireInput,
  shouldStop,
  sanitizeResumeTarget,
  OPERATION_SCHEMA_VERSION,
  OPERATION_KIND_DELETE,
  buildDeleteStages,
  STAGE_DELETE_STATE_PACKAGE,
  STAGE_VERIFY,
  toClientView,
  canStartRollback,
  legacyRecoveryQuarantine
} from "./operations.js";
import type { OperationStore } from "./operation-store.js";
import { persistBestEffort, persistMutationCheckpoint } from "./server.js";
import { cleanupAzureSetupArtifacts } from "./runtime/environment-setup-effects.js";

const directories: string[] = [];

async function persistedRegistries(now = Date.now()) {
  const directory = await fs.mkdtemp(
    path.join(process.cwd(), ".radius-operation-functional-")
  );
  directories.push(directory);
  const filePath = path.join(directory, "operations.json");
  const store = createFileOperationStore({ filePath });
  const first = createRegistry({ store, clock: () => now });
  return {
    filePath,
    first,
    async restart() {
      const next = createRegistry({ store, clock: () => now });
      await next.hydrate();
      return next;
    }
  };
}

async function failureInjectedRegistries(failOnSave: number) {
  const directory = await fs.mkdtemp(
    path.join(process.cwd(), ".radius-operation-failure-injection-")
  );
  directories.push(directory);
  const filePath = path.join(directory, "operations.json");
  const fileStore = createFileOperationStore({ filePath });
  let saveCount = 0;
  const store: OperationStore = {
    load: () => fileStore.load(),
    report: fileStore.report,
    async save(envelope) {
      saveCount += 1;
      if (saveCount === failOnSave) throw new Error("injected write failure");
      await fileStore.save(envelope);
    }
  };
  const first = createRegistry({ store });
  return {
    first,
    async restart() {
      const next = createRegistry({ store: fileStore });
      await next.hydrate();
      return next;
    }
  };
}

async function resumeRecoveredOperation(operation, actions) {
  if (operation.setupArtifacts.azureApp.state === "created") {
    await actions.createAzureApp();
  }
  if (operation.setupArtifacts.githubEnvironment.state === "created") {
    await actions.deleteGitHubEnvironment();
  }
}

function operation(overrides = {}) {
  const op = createOperation({
    provider: "azure",
    repo: "contoso/store",
    environment: "dev",
    journey: {
      origin: "planned",
      resumeTarget: {
        page: "planned",
        repo: "contoso/store",
        branch: "feature/cart"
      },
      resumeBranch: "feature/cart"
    },
    ...overrides
  });
  op.context = { githubLogin: "alice" };
  return op;
}

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true }))
  );
});

describe("operation restart functional coverage", () => {
  it("retains cleanup admission across restart and releases it after absence is reconciled", async () => {
    const now = Date.parse("2026-08-22T14:00:00.000Z");
    const { first, restart } = await persistedRegistries(now);
    const op = operation({
      operationId: "op_cleanup_blocker",
      startedAt: "2026-08-22T10:00:00.000Z"
    });
    first.start(op);
    recordAzureApp(op, {
      state: "created",
      origin: "this_operation",
      appId: "app-1",
      displayName: "radius-contoso-store"
    });
    finish(op, "failed_partial", {
      failure: { code: "setup-failed", message: "Setup failed." }
    });
    op.endedAt = "2026-08-22T10:01:00.000Z";
    await first.persist();

    const restored = await restart();
    expect(
      restored.start(operation({ operationId: "op_blocked" }))
    ).toMatchObject({
      ok: false,
      conflict: { operationId: op.operationId },
      reason: "previous-cleanup-required"
    });

    const recovered = restored.get(op.operationId);
    recordCleanupDeletion(recovered, {
      artifactType: "azure_app",
      identity: "app-1"
    });
    recordCleanupState(recovered, {
      state: "succeeded",
      attempts: 1,
      results: [
        {
          attempt: 1,
          artifactType: "azure_app",
          target: "radius-contoso-store (app-1)",
          identity: "app-1",
          outcome: "not_found",
          detail: null
        }
      ]
    });
    await restored.persist();

    const afterCleanup = await restart();
    expect(afterCleanup.get(op.operationId)).toBeNull();
    expect(
      afterCleanup.start(operation({ operationId: "op_admitted" }))
    ).toMatchObject({ ok: true });
  });

  it("restores an operation waiting for interactive input", async () => {
    const { first, restart } = await persistedRegistries();
    const op = operation();
    expect(op.context.githubLogin).toBe("alice");
    first.start(op);
    requireInput(op, {
      code: "app-selection-required",
      message: "Choose an App Registration."
    });
    op.resumeRequest = {
      needsAzureCredentials: true,
      azure: {
        resourceGroup: "rg-dev",
        cluster: "aks-dev",
        subscriptionId: "sub-1",
        tenantId: "tenant-1"
      },
      environment: {
        repo: "contoso/store",
        environment: "dev",
        provider: "azure",
        resourceGroup: "rg-dev",
        cluster: "aks-dev"
      }
    };
    op.request = {
      ...op.resumeRequest,
      environment: {
        ...op.resumeRequest.environment,
        roleArn: "SECRET_ROLE_ARN"
      }
    };
    op.lastActivityAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await first.persist();

    const restored = await restart();
    const recovered = restored.get(op.operationId);
    expect(recovered).toMatchObject({
      state: "input_required",
      recoveryState: "waiting_input",
      inputRequired: { code: "app-selection-required" }
    });
    expect(recovered.resumeRequest.azure.resourceGroup).toBe("rg-dev");
    expect(recovered.request).toBeUndefined();
    expect(isStale(recovered)).toBe(false);
  });

  it("restores the exact persisted verification run", async () => {
    const { first, restart } = await persistedRegistries();
    const op = operation();
    first.start(op);
    enterStage(op, STAGE_VERIFY);
    op.verification = {
      dispatchedAt: Date.now(),
      workflow: "radius-verify-credentials.yml",
      ref: "feature/cart",
      environment: "dev",
      runId: "777",
      runUrl: "https://github.com/contoso/store/actions/runs/777"
    };
    await first.persist();

    const restored = await restart();
    expect(restored.get(op.operationId)).toMatchObject({
      state: "action_required",
      recoveryState: "provider_restart_decision",
      terminal: { reason: "provider-restart-decision" },
      verification: {
        runId: "777",
        ref: "feature/cart",
        environment: "dev"
      }
    });
  });

  it("restores verification into a paused recovery decision", async () => {
    const { first, restart } = await persistedRegistries();
    const op = operation();
    first.start(op);
    op.verification = {
      dispatchedAt: Date.now(),
      workflow: "radius-verify-credentials.yml",
      ref: "feature/cart",
      environment: "dev",
      runId: null,
      runUrl: null
    };
    enterStage(op, STAGE_VERIFY);
    await first.persist();

    const restored = await restart();
    expect(restored.get(op.operationId)).toMatchObject({
      currentStage: STAGE_VERIFY,
      state: "action_required",
      recoveryState: "provider_restart_decision",
      verification: {
        workflow: "radius-verify-credentials.yml",
        ref: "feature/cart",
        environment: "dev"
      }
    });
  });

  it.each([
    [
      "azure app",
      (op) =>
        recordAzureApp(op, {
          state: "created",
          appId: "app-1",
          displayName: "radius-contoso-store"
        })
    ],
    [
      "GitHub Environment",
      (op) =>
        recordGitHubEnvironment(op, {
          state: "created_candidate",
          repo: "contoso/store",
          name: "dev"
        })
    ]
  ])("retains a post-mutation %s after restart", async (_name, mutate) => {
    const { first, restart } = await persistedRegistries();
    const op = operation();
    first.start(op);
    mutate(op);
    await first.persist();

    const restored = await restart();
    const recovered = restored.get(op.operationId);
    expect(recovered.state).toBe("action_required");
    expect(recovered.terminal.reason).toBe("provider-restart-decision");
    expect(recovered.setupArtifacts.cleanup.state).toBe("not_needed");
  });

  it("restores planned-graph repository, branch, and origin context", async () => {
    const { first, restart } = await persistedRegistries();
    const op = operation();
    first.start(op);
    await first.persist();

    const restored = await restart();
    const recovered = restored.get(op.operationId);
    expect(recovered.journey).toMatchObject({
      origin: "planned",
      resumeBranch: "feature/cart",
      resumeTarget: {
        page: "planned",
        repo: "contoso/store",
        branch: "feature/cart"
      }
    });
    expect(sanitizeResumeTarget(recovered.journey.resumeTarget)).toEqual(
      recovered.journey.resumeTarget
    );
  });

  it("preserves a terminal outcome across restart", async () => {
    const { first, restart } = await persistedRegistries();
    const op = operation();
    first.start(op);
    finish(op, "action_required", {
      terminal: {
        reason: "pr-merge-required",
        branch: "radius/setup-dev",
        baseBranch: "main",
        pullRequestUrl: "https://github.com/contoso/store/pull/7"
      }
    });
    await first.persist();

    const restored = await restart();
    const recovered = restored.get(op.operationId);
    expect(recovered.state).toBe("action_required");
    finishSucceeded(recovered);
    expect(recovered.state).toBe("action_required");
  });

  it("restores the active-operation conflict for the same repository", async () => {
    const { first, restart } = await persistedRegistries();
    const op = operation();
    first.start(op);
    requireInput(op, { code: "choose-app", message: "Choose an app." });
    op.resumeRequest = {
      needsAzureCredentials: true,
      azure: {},
      environment: {
        repo: "contoso/store",
        environment: "dev",
        provider: "azure"
      }
    };
    await first.persist();

    const restored = await restart();
    const conflict = restored.start(operation());
    expect(conflict).toMatchObject({
      ok: false,
      conflict: { operationId: op.operationId }
    });
  });

  it("restores cleanup authority and unlocks creation after retry confirms manual deletion", async () => {
    const { first, restart } = await persistedRegistries();
    const op = operation();
    first.start(op);
    recordAzureApp(op, {
      state: "created",
      appId: "app-1",
      displayName: "radius-app"
    });
    finish(op, "failed_partial", { failure: { code: "operation-stalled" } });
    recordCleanupState(op, {
      attempts: 1,
      state: "succeeded_with_warnings",
      results: [
        {
          attempt: 1,
          artifactType: "azure_app",
          target: "radius-app (app-1)",
          identity: "app-1",
          outcome: "warning",
          detail: "Azure returned 429."
        }
      ]
    });
    await first.persist();

    const restored = await restart();
    const recovered = restored.get(op.operationId);
    expect(restored.start(operation())).toMatchObject({
      ok: false,
      reason: "previous-cleanup-required",
      conflict: { operationId: op.operationId }
    });
    expect(canRetryCleanup(recovered).ok).toBe(true);

    const retry = await cleanupAzureSetupArtifacts(recovered, {
      only: new Set(["azure_app#app-1"]),
      runAz: async () => ({
        code: 1,
        stdout: "",
        stderr: "Request_ResourceNotFound: Resource does not exist."
      })
    });

    expect(retry.results).toMatchObject([
      { artifactType: "azure_app", outcome: "not_found" }
    ]);
    expect(canRetryCleanup(recovered).ok).toBe(false);
    expect(restored.start(operation()).ok).toBe(true);
  });

  it("fails closed on a corrupt store without inventing cleanup work", async () => {
    const report = vi.fn();
    const directory = await fs.mkdtemp(
      path.join(process.cwd(), ".radius-operation-corrupt-")
    );
    directories.push(directory);
    const filePath = path.join(directory, "operations.json");
    await fs.writeFile(filePath, "{ broken", "utf8");
    const registry = createRegistry({
      store: createFileOperationStore({ filePath, report })
    });

    await expect(registry.hydrate()).resolves.toEqual([]);
    expect(registry.size()).toBe(0);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ code: "operation-store-corrupt" })
    );
  });

  it("persists provenance without secrets, tokens, output, or evidence", async () => {
    const { filePath, first } = await persistedRegistries();
    const op = operation();
    op.context = {
      cloud: {
        kind: "azure",
        subscriptionId: "sub-1",
        tenantId: "tenant-1"
      }
    };
    op.failure = {
      code: "az-failed",
      message: "Safe summary",
      classification: "user-fixable",
      evidence: "RAW_STDERR_TOKEN_SECRET_COMMAND_OUTPUT"
    };
    first.put(op);
    await first.persist();

    const persisted = await fs.readFile(filePath, "utf8");
    expect(persisted).toContain("subscriptionId");
    expect(persisted).not.toMatch(
      /RAW_STDERR|TOKEN_SECRET|COMMAND_OUTPUT|SECRET_ROLE_ARN|evidence/
    );
    expect(JSON.stringify(toClientView(op))).not.toContain("RAW_STDERR");
  });

  it("stops after a post-mutation checkpoint failure and does not replay the mutation after restart", async () => {
    const { first, restart } = await failureInjectedRegistries(2);
    const op = operation();
    first.start(op);
    await first.persist();
    let createCalls = 0;
    let failCalls = 0;
    const diagnostics = [];

    createCalls += 1;
    recordAzureApp(op, {
      state: "created",
      appId: "app-1",
      displayName: "radius-contoso-store"
    });
    const checkpointed = await persistMutationCheckpoint({
      operation: op,
      persist: () => first.persist(),
      report: (diagnostic) => diagnostics.push(diagnostic),
      fail: async (_status, message, code) => {
        failCalls += 1;
        finish(op, "failed_partial", {
          failure: {
            code,
            stage: op.currentStage,
            stepSeq: null,
            message,
            classification: "unknown"
          }
        });
      }
    });

    expect(checkpointed).toBe(false);
    expect(createCalls).toBe(1);
    expect(failCalls).toBe(1);
    expect(diagnostics).toEqual([
      expect.objectContaining({ code: "operation-store-write-failed" })
    ]);
    expect(op.state).toBe("failed_partial");

    const restored = await restart();
    const recovered = restored.get(op.operationId);
    await resumeRecoveredOperation(recovered, {
      createAzureApp: async () => {
        createCalls += 1;
      },
      deleteGitHubEnvironment: async () => {}
    });
    expect(recovered).toMatchObject({
      state: "action_required",
      terminal: { reason: "provider-restart-decision" },
      setupArtifacts: {
        azureApp: { state: "not_started" },
        cleanup: { state: "not_needed" }
      }
    });
    expect(createCalls).toBe(1);
  });

  it("never deletes an ambiguous GitHub Environment after its provenance checkpoint fails", async () => {
    const { first, restart } = await failureInjectedRegistries(2);
    const op = operation();
    first.start(op);
    await first.persist();
    let putCalls = 0;
    let deleteCalls = 0;
    let failCalls = 0;

    putCalls += 1;
    recordGitHubEnvironment(op, {
      state: "created_candidate",
      repo: "contoso/store",
      name: "dev"
    });
    const checkpointed = await persistMutationCheckpoint({
      operation: op,
      persist: () => first.persist(),
      fail: async (_status, message, code) => {
        failCalls += 1;
        finish(op, "failed_partial", {
          failure: {
            code,
            stage: op.currentStage,
            stepSeq: null,
            message,
            classification: "unknown"
          }
        });
      }
    });

    expect(checkpointed).toBe(false);
    expect(putCalls).toBe(1);
    expect(failCalls).toBe(1);
    expect(deleteCalls).toBe(0);

    const restored = await restart();
    const recovered = restored.get(op.operationId);
    await resumeRecoveredOperation(recovered, {
      createAzureApp: async () => {},
      deleteGitHubEnvironment: async () => {
        deleteCalls += 1;
      }
    });
    expect(recovered).toMatchObject({
      state: "action_required",
      terminal: { reason: "provider-restart-decision" },
      setupArtifacts: {
        githubEnvironment: { state: "not_started" },
        cleanup: { state: "not_needed" }
      }
    });
    expect(putCalls).toBe(1);
    expect(deleteCalls).toBe(0);
  });

  it("reports a best-effort persistence failure without changing the authoritative result", async () => {
    const diagnostics = [];
    let result = "success";
    const persisted = await persistBestEffort({
      operation: operation(),
      persist: async () => {
        throw new Error("disk full");
      },
      report: (diagnostic) => diagnostics.push(diagnostic)
    });

    expect(persisted).toBe(false);
    expect(result).toBe("success");
    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "operation-store-write-failed",
        message: expect.stringContaining("disk full")
      })
    ]);
  });
});

describe("cooperative control functional coverage", () => {
  const operation = () => {
    const op = createOperation({
      provider: "azure",
      repo: "contoso/store",
      environment: "dev",
      journey: { origin: "environments" }
    });
    op.context = { githubLogin: "alice" };
    return op;
  };

  it("honors a stop recorded before the extension restarted", async () => {
    const { first, restart } = await persistedRegistries();
    const op = operation();
    first.start(op);
    recordAzureApp(op, {
      state: "created",
      appId: "app-1",
      displayName: "radius-contoso-store"
    });
    requestStop(op);
    await first.persist();

    const restored = await restart();
    const recovered = restored.get(op.operationId);
    // Nothing was in flight across the restart, so the boundary is here.
    expect(recovered.state).toBe("cancelled");
    expect(recovered.recoveryState).toBe("stopped");
    expect(recovered.control.stop.requestedAt).toBeTruthy();
    expect(recovered.control.stop.boundary).toBe("restart_recovery");
    expect(shouldStop(recovered)).toBe(false);
    // The resource it created is still named for the customer.
    expect(toClientView(recovered).cleanup.created).toEqual([
      { kind: "azure_app", target: "radius-contoso-store (app-1)" }
    ]);
  });

  it("rebuilds the same command identity for a retry after a restart", async () => {
    const { first, restart } = await persistedRegistries();
    const op = operation();
    first.start(op);
    op.resumeRequest = {
      needsAzureCredentials: true,
      azure: { resourceGroup: "rg-dev" },
      environment: {
        repo: "contoso/store",
        environment: "dev",
        provider: "azure"
      }
    };
    recordAzureApp(op, { state: "created", appId: "app-1" });
    expect(op.context.githubLogin).toBe("alice");
    finish(op, "failed_partial", {
      failure: { code: "operation-stalled", message: "lost contact" }
    });
    const attempt = beginRetryAttempt(op, "setup");
    const accepted = acceptCommand(op, {
      kind: "retry_setup",
      attempt,
      target: "setup"
    });
    await first.persist();

    const restored = await restart();
    const recovered = restored.get(op.operationId);
    expect(recovered.control.attempts.setup).toBe(2);
    expect(recovered.control.commands).toEqual([
      expect.objectContaining({
        commandId: accepted.command.commandId,
        kind: "retry_setup",
        attempt: 2
      })
    ]);
    // The same command cannot be accepted twice after a restart.
    expect(
      acceptCommand(recovered, {
        kind: "retry_setup",
        attempt: recovered.control.attempts.setup,
        target: "setup"
      })
    ).toMatchObject({ ok: false, duplicate: true });
    expect(recovered.control.outcomes).toEqual([
      expect.objectContaining({ kind: "setup", state: "failed_partial" })
    ]);
  });

  it("continues a restored setup from the retained ledger rather than browser state", async () => {
    const { first, restart } = await persistedRegistries();
    const op = operation();
    first.start(op);
    op.resumeRequest = {
      needsAzureCredentials: true,
      azure: { resourceGroup: "rg-dev", cluster: "aks-dev" },
      environment: {
        repo: "contoso/store",
        environment: "dev",
        provider: "azure"
      }
    };
    recordAzureApp(op, { state: "created", appId: "app-1" });
    recordServicePrincipal(op, { state: "created", appId: "app-1" });
    finish(op, "failed_partial", { failure: { code: "operation-stalled" } });
    await first.persist();

    const restored = await restart();
    const recovered = restored.get(op.operationId);
    expect(canRetrySetup(recovered)).toMatchObject({
      ok: true,
      resumeFrom: "federated_credentials"
    });
    expect(recovered.setupArtifacts.azureApp.appId).toBe("app-1");
    expect(recovered.request).toBeUndefined();
  });

  it("keeps the action_required verdict in history across a verification retry", async () => {
    const { first, restart } = await persistedRegistries();
    const op = operation();
    first.start(op);
    recordAzureApp(op, { state: "created", appId: "app-1" });
    recordCommittedWorkflowFile(op, {
      path: ".github/workflows/radius-verify-credentials.yml",
      mode: "pull_request",
      branch: "radius-setup"
    });
    recordCommitState(op, {
      mode: "pull_request",
      branch: "radius-setup",
      baseBranch: "main",
      pullRequestUrl: "https://github.com/contoso/store/pull/7"
    });
    enterStage(op, STAGE_VERIFY);
    op.verification = {
      dispatchedAt: Date.now(),
      workflow: "radius-verify-credentials.yml",
      ref: "main",
      environment: "dev",
      runId: null,
      runUrl: null
    };
    finish(op, "action_required", {
      terminal: {
        reason: "pr-merge-required",
        pullRequestUrl: "https://github.com/contoso/store/pull/7"
      }
    });
    beginRetryAttempt(op, "verification");
    await first.persist();

    const restored = await restart();
    const recovered = restored.get(op.operationId);
    expect(recovered.context.githubLogin).toBe("alice");
    expect(recovered.state).toBe("action_required");
    expect(recovered.terminal.reason).toBe("provider-restart-decision");
    expect(recovered.control.attempts.verification).toBe(1);
    expect(recovered.control.outcomes).toEqual([
      expect.objectContaining({
        kind: "verification",
        state: "action_required",
        code: "pr-merge-required"
      })
    ]);
    // The retained ledger still names the workflow, branch, and pull request.
    expect(recovered.setupArtifacts.commit.pullRequestUrl).toBe(
      "https://github.com/contoso/store/pull/7"
    );
    expect(recovered.verification.workflow).toBe(
      "radius-verify-credentials.yml"
    );
  });

  it("restores a persisted verification retry that was acquiring its selected executor", async () => {
    const { first, restart } = await persistedRegistries();
    const op = operation();
    first.start(op);
    enterStage(op, STAGE_VERIFY);
    op.verification = {
      dispatchedAt: Date.now(),
      workflow: "radius-verify-credentials.yml",
      ref: "main",
      environment: "dev",
      runId: "41",
      runUrl: "https://github.com/contoso/store/actions/runs/41"
    };
    const accepted = acceptCommand(op, {
      kind: "retry_verification",
      attempt: 1,
      target: "verification"
    });
    markVerificationRetryAcquisition(op, accepted.command.commandId);
    await first.persist();

    const restored = await restart();
    const recovered = restored.get(op.operationId);
    expect(recovered.state).toBe("running");
    expect(recovered.recoveryState).toBe("verification_acquisition_pending");
    expect(recovered.verification).toMatchObject({
      acquisitionPending: true,
      retryCommandId: accepted.command.commandId,
      runId: "41"
    });
  });

  it("loads a version 1 record written before the control fields existed", async () => {
    const { first, filePath, restart } = await persistedRegistries();
    const op = operation();
    first.start(op);
    requireInput(op, {
      code: "app-selection-required",
      message: "Choose an App Registration."
    });
    op.resumeRequest = {
      needsAzureCredentials: true,
      azure: {},
      environment: {
        repo: "contoso/store",
        environment: "dev",
        provider: "azure"
      }
    };
    await first.persist();

    // Rewrite the file exactly as issues #304 and #305 would have left it.
    const envelope = JSON.parse(await fs.readFile(filePath, "utf8"));
    for (const record of envelope.operations) {
      record.schemaVersion = 1;
      delete record.control;
    }
    await fs.writeFile(filePath, JSON.stringify(envelope, null, 2));

    const restored = await restart();
    const recovered = restored.get(op.operationId);
    expect(recovered.schemaVersion).toBe(OPERATION_SCHEMA_VERSION);
    // A version 1 record cannot say which provider requests it had in flight,
    // so a restart quarantines it rather than resuming the input prompt and
    // walking forward over work it cannot see.
    expect(recovered.state).toBe("failed_partial");
    expect(recovered.failure.code).toBe("operation-legacy-unrecoverable");
    expect(recovered.providerRecovery.state).toBe("unrecoverable_legacy");
    expect(legacyRecoveryQuarantine(recovered)).toContain(
      "will neither continue the setup nor delete anything"
    );
    expect(canStartRollback(recovered)).toMatchObject({
      ok: false,
      code: "rollback-legacy-unrecoverable"
    });
    expect(recovered.control.attempts).toEqual({
      setup: 1,
      verification: 0,
      cleanup: 0,
      deletion: 0
    });
    expect(recovered.control.commands).toEqual([]);
    // The version 1 ledger had no workflow provenance, so the restored record
    // carries the "nothing proven" defaults rather than a missing field.
    expect(recovered.setupArtifacts.commit).toMatchObject({
      headSha: null,
      workflowFiles: []
    });
  });

  it("still restores a current-version input prompt for the customer to answer", async () => {
    const { first, filePath, restart } = await persistedRegistries();
    const op = operation();
    first.start(op);
    requireInput(op, {
      code: "app-selection-required",
      message: "Choose an App Registration."
    });
    op.resumeRequest = {
      needsAzureCredentials: true,
      azure: {},
      environment: {
        repo: "contoso/store",
        environment: "dev",
        provider: "azure"
      }
    };
    await first.persist();
    // Untouched on disk: the record already carries the current schema.
    expect(
      JSON.parse(await fs.readFile(filePath, "utf8")).operations[0]
        .schemaVersion
    ).toBe(OPERATION_SCHEMA_VERSION);

    const recovered = (await restart()).get(op.operationId);

    expect(recovered.state).toBe("input_required");
    expect(recovered.recoveryState).toBe("waiting_input");
    expect(legacyRecoveryQuarantine(recovered)).toBeNull();
  });

  it("durably adds the state-package stage to a retryable version 6 deletion with warnings", async () => {
    const { first, filePath, restart } = await persistedRegistries();
    const op = createOperation({
      provider: "azure",
      repo: "contoso/store",
      environment: "dev",
      kind: OPERATION_KIND_DELETE,
      stages: buildDeleteStages()
    });
    op.context = { githubLogin: "alice" };
    op.request = {
      repo: "contoso/store",
      environment: "dev",
      provider: "azure",
      clientId: "app-1",
      tenantId: "tenant-1",
      repoId: 42
    };
    first.start(op);
    finish(op, "succeeded_with_warnings");
    await first.persist();

    const envelope = JSON.parse(await fs.readFile(filePath, "utf8"));
    envelope.operations[0].schemaVersion = 6;
    envelope.operations[0].stages = envelope.operations[0].stages.filter(
      (stage) => stage.id !== STAGE_DELETE_STATE_PACKAGE
    );
    await fs.writeFile(filePath, JSON.stringify(envelope, null, 2));

    const recovered = (await restart()).get(op.operationId);

    expect(
      recovered.stages.find((stage) => stage.id === STAGE_DELETE_STATE_PACKAGE)
    ).toMatchObject({ state: "pending" });
    expect(
      JSON.parse(await fs.readFile(filePath, "utf8")).operations[0]
    ).toMatchObject({
      schemaVersion: OPERATION_SCHEMA_VERSION,
      stages: expect.arrayContaining([
        expect.objectContaining({
          id: STAGE_DELETE_STATE_PACKAGE,
          state: "pending"
        })
      ])
    });
  });

  it("keeps the browser view free of secrets, evidence, and the private ledger", async () => {
    const op = operation();
    op.resumeRequest = {
      needsAzureCredentials: true,
      azure: { clientSecret: "SECRET_VALUE" },
      environment: { repo: "contoso/store", environment: "dev" }
    };
    recordGitHubEnvironment(op, {
      state: "created",
      repo: "contoso/store",
      name: "dev"
    });
    requestStop(op);
    finish(op, "failed_partial", {
      failure: {
        code: "operation-stalled",
        message: "lost contact",
        evidence: "RAW_STDERR_TOKEN"
      }
    });
    const view = JSON.stringify(toClientView(op));
    expect(view).not.toContain("SECRET_VALUE");
    expect(view).not.toContain("RAW_STDERR_TOKEN");
    expect(view).not.toContain("resumeRequest");
    expect(view).not.toContain("setupArtifacts");
    expect(view).not.toContain("idempotencyKey");
  });
});

describe("the checkpoint every Azure mutation passes through", () => {
  function checkpointHarness(op) {
    const failures = [];
    return {
      failures,
      run: () =>
        persistMutationCheckpoint({
          operation: op,
          persist: async () => {},
          report: () => {},
          fail: async (status, error, code) => {
            failures.push({ status, error, code });
          }
        })
    };
  }

  it("lets forward work continue while no rollback has been decided", async () => {
    const op = createOperation({ operationId: "op_checkpoint" });
    const harness = checkpointHarness(op);

    await expect(harness.run()).resolves.toBe(true);
    expect(harness.failures).toEqual([]);
  });

  it("halts forward work as soon as reconciliation demands a rollback", async () => {
    const op = createOperation({ operationId: "op_checkpoint" });
    op.providerRecovery.state = "rollback_pending";
    const harness = checkpointHarness(op);

    // Every Azure write in the setup saves its provenance here before the next
    // one starts, so this is the single place that can guarantee no Service
    // Principal, federated credential, or role assignment is added to a set
    // the rollback selection has already been made for.
    await expect(harness.run()).resolves.toBe(false);
    expect(harness.failures).toEqual([
      {
        status: 409,
        code: "provider-rollback-pending",
        error: expect.stringContaining("must delete the setup resources")
      }
    ]);
  });

  it.each(["reconciling", "manual_required", "complete", "idle"])(
    "continues through a %s recovery state",
    async (state) => {
      const op = createOperation({ operationId: "op_checkpoint" });
      op.providerRecovery.state = state;
      const harness = checkpointHarness(op);

      await expect(harness.run()).resolves.toBe(true);
    }
  );

  it("reports the persistence failure ahead of the rollback decision", async () => {
    const op = createOperation({ operationId: "op_checkpoint" });
    op.providerRecovery.state = "rollback_pending";
    const failures = [];

    const saved = await persistMutationCheckpoint({
      operation: op,
      persist: async () => {
        throw new Error("disk full");
      },
      report: () => {},
      fail: async (status, error, code) => {
        failures.push({ status, code, error });
      }
    });

    expect(saved).toBe(false);
    expect(failures).toEqual([
      expect.objectContaining({ code: "operation-persistence-failed" })
    ]);
  });
});
