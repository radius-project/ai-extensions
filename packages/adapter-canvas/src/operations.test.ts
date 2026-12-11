// @ts-nocheck
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  addLegacyStep,
  recordAwsRole,
  recordAwsTrustSubject,
  recordAwsRolePolicy,
  recordAwsAccessEntry,
  mayHaveStartedVerification,
  getSetupArtifactLedger,
  announceOperationTerminal,
  applySetupResumePoint,
  setupStepLabel,
  onOperationTerminal,
  isStale,
  VERIFY_STALE_AFTER_MS,
  operations,
  setupInFlight,
  addStep,
  announcementLevel,
  announcementOptions,
  buildStages,
  createOperation,
  canResumeInput,
  createRegistry,
  enterStage,
  finish,
  finishSucceeded,
  dismissOperation,
  hasWarnings,
  hasUnverifiedLegacyAzureDelete,
  isUnverifiedLegacyAzureDeleteForTarget,
  hasUnfinishedCleanupAuthority,
  isTerminalState,
  requestStop,
  requireInput,
  resumeAfterInput,
  getAzureAppCreateContinuation,
  setAzureAppCreateContinuation,
  touchOperation,
  setExecutionActive,
  recordAzureApp,
  recordCommitState,
  recordCommittedWorkflowFile,
  recordCleanupDeletion,
  recordCleanupState,
  recordCreatedFederatedCredential,
  recordCreatedRoleAssignment,
  recordGitHubEnvironment,
  recordGitHubEnvironmentVariable,
  readWorkflowCommitArtifact,
  promoteCreatedGitHubEnvironment,
  reconcileArtifactProvenance,
  recordServicePrincipal,
  reconcileRestoredOperation,
  fromPersistedOperation,
  sanitizeResumeTarget,
  setContext,
  setCanonicalEnvironment,
  setCloudContext,
  setStageState,
  shouldStop,
  summarize,
  toClientView,
  toPersistedOperation,
  acceptCommand,
  applyDeletionRetry,
  applyStopRequest,
  ambiguousSetupOwnership,
  beginRetryAttempt,
  buildCommandId,
  canContinueSetup,
  canDismissOperation,
  canRetryDeletion,
  STAGE_DELETE_AWS_ROLE_ACCESS,
  canRetryCleanup,
  canRetrySetup,
  legacyRecoveryQuarantine,
  quarantineUnrecoverableLegacy,
  ambiguousProviderMutation,
  canRetryVerification,
  canStartRollback,
  classifyVerificationRetry,
  createOperationControl,
  prepareProviderMutation,
  settleProviderMutation,
  unresolvedProviderMutations,
  providerMutationRecord,
  providerMutationsByKind,
  providerRecoveryManualGuidance,
  recordProviderMutationDiagnostics,
  terminalizeProviderManualRequired,
  findActiveCommand,
  findCommand,
  getOperationControl,
  isStopPending,
  latestCommand,
  nextIncompleteSetupStep,
  projectActionGuidance,
  projectCleanupSummary,
  projectNextTransition,
  projectOperationActions,
  removableAwsLockWait,
  projectOperationHeadline,
  pauseForProviderRestart,
  isProviderRestartDecision,
  verificationWorkflowState,
  pendingWorkflowCommits,
  provenOwnedCleanupTargets,
  readOperationControl,
  readSetupArtifactLedger,
  recordAttemptOutcome,
  reconcileOperationLifecycle,
  rollbackRetryAttempt,
  planSetupContinuation,
  setCommandState,
  setVerificationWorkflowState,
  rollbackArtifactIdentity,
  setupForwardIntent,
  snapshotRetryState,
  stopProviderRestartDecision,
  stopAtBoundary,
  unresolvedCleanupTargets,
  workflowProvenanceGap,
  workflowRollbackCommitState,
  workflowRollbackTargets,
  githubEnvironmentVariableRollbackTargets,
  canExitSetup,
  matchDeleteOperationEnvironment,
  hasSurvivingCreatedArtifacts,
  isSetupExited,
  hasPendingVerificationAcquisition,
  hasReachedSetupCommitPoint,
  markVerificationRetryAcquisition,
  ensureVerificationRetryAcquisitionDeadline,
  markVerificationRetryPrecondition,
  hasVerificationProvenance,
  setupPullRequestUrl,
  formatGitHubEnvironmentLabel,
  cleanupTargetKey,
  cleanupArtifactIdentity,
  setupExitState,
  EXIT_COMMAND_KIND,
  EXIT_COMMAND_OUTCOME,
  ABANDON_COMMAND_OUTCOME,
  OPERATION_SCHEMA_VERSION,
  STAGE_AUTHORIZE_IDENTITY,
  STAGE_CONFIGURE_ENVIRONMENT,
  STAGE_VERIFY,
  buildDeleteStages,
  OPERATION_KIND_CREATE,
  OPERATION_KIND_DELETE,
  STAGE_DELETE_RADIUS_ENV,
  STAGE_DELETE_CREDENTIAL,
  STAGE_DELETE_GITHUB_ENV,
  STAGE_DELETE_STATE_PACKAGE,
  STAGE_REVIEW_APP_REGISTRATION
} from "./operations.js";
import { createAzureAppCreateContinuation } from "./azure-app-create-continuation.js";

describe("provider mutation recovery journal", () => {
  it("preserves separate bounded redacted dispatch diagnostics", () => {
    const op = createOperation({ operationId: "op_diagnostics" });
    const mutation = prepareProviderMutation(op, {
      kind: "github_workflow.dispatch",
      target: "octo/app:verify:main:dev"
    });

    recordProviderMutationDiagnostics(op, mutation.mutationId, {
      initial: `HTTP 404 ghp_fixture_secret ${"x".repeat(2500)}`,
      final: "No exact run appeared."
    });
    recordProviderMutationDiagnostics(op, mutation.mutationId, {
      initial: "replacement",
      final: "Final exact lookup failed."
    });

    const persisted = toPersistedOperation(op);
    const restored = fromPersistedOperation(persisted);
    expect(restored.providerRecovery.mutations[0]).toMatchObject({
      initialDiagnostic: expect.stringContaining("[REDACTED]"),
      finalDiagnostic: "Final exact lookup failed."
    });
    expect(
      restored.providerRecovery.mutations[0].initialDiagnostic.length
    ).toBeLessThanOrEqual(2003);
    expect(
      restored.providerRecovery.mutations[0].initialDiagnostic
    ).not.toContain("replacement");
  });

  it("terminalizes a nonterminal parent when provider recovery requires a person", () => {
    const op = createOperation({
      operationId: "op_terminalize",
      repo: "octo/app"
    });
    enterStage(op, STAGE_VERIFY);

    terminalizeProviderManualRequired(op, "Inspect the workflow run.");

    expect(op).toMatchObject({
      state: "failed_partial",
      endedAt: expect.any(String),
      recoveryState: "manual_required",
      failure: {
        code: "provider-reconciliation-manual-required",
        message: "Inspect the workflow run."
      }
    });
    expect(op.stages.find((stage) => stage.id === STAGE_VERIFY)?.state).toBe(
      "failed"
    );
  });

  it("preserves an already terminal parent verdict", () => {
    const op = createOperation({ operationId: "op_terminal" });
    finishSucceeded(op);
    const endedAt = op.endedAt;

    terminalizeProviderManualRequired(op, "ignored");

    expect(op.state).toBe("succeeded");
    expect(op.endedAt).toBe(endedAt);
  });

  it.each(["prepared", "outcome_unknown"])(
    "fails a restored %s verification dispatch closed without resuming it",
    (status) => {
      const op = createOperation({
        operationId: `op_${status}`,
        repo: "octo/app"
      });
      const mutation = prepareProviderMutation(op, {
        kind: "github_workflow.dispatch",
        target: "octo/app:verify:main:dev"
      });
      settleProviderMutation(
        op,
        mutation.mutationId,
        status,
        "saved diagnostic"
      );
      op.state = "running";
      op.endedAt = null;

      reconcileRestoredOperation(op);

      expect(op).toMatchObject({
        state: "failed_partial",
        endedAt: expect.any(String),
        recoveryState: "manual_required",
        providerRecovery: {
          state: "manual_required",
          mutations: [expect.objectContaining({ status: "manual_required" })]
        },
        requiresDurableRewrite: true
      });
    }
  );

  it("fails a confirmed dispatch without persisted run identity closed", () => {
    const op = createOperation({
      operationId: "op_confirmed_missing_identity",
      repo: "octo/app"
    });
    const mutation = prepareProviderMutation(op, {
      kind: "github_workflow.dispatch",
      target: "octo/app:verify:main:dev"
    });
    settleProviderMutation(
      op,
      mutation.mutationId,
      "confirmed",
      "GitHub accepted it.",
      "123"
    );
    op.verification = { runId: "123", runUrl: null };

    reconcileRestoredOperation(op);

    expect(op.state).toBe("failed_partial");
    expect(op.providerRecovery.mutations[0].status).toBe("manual_required");
  });

  it("durably rewrites a restored manual recovery parent mismatch", async () => {
    const op = createOperation({
      operationId: "op_repair",
      repo: "octo/app"
    });
    const mutation = prepareProviderMutation(op, {
      kind: "github_workflow.dispatch",
      target: "octo/app:verify:main:dev"
    });
    settleProviderMutation(
      op,
      mutation.mutationId,
      "manual_required",
      "Inspect Actions."
    );
    op.state = "running";
    op.endedAt = null;
    let envelope = {
      schemaVersion: 1,
      operations: [toPersistedOperation(op)]
    };
    let saves = 0;
    const registry = createRegistry({
      store: {
        async load() {
          return envelope;
        },
        async save(next) {
          saves += 1;
          envelope = structuredClone(next);
        }
      }
    });

    await registry.hydrate();

    expect(saves).toBe(1);
    expect(envelope.operations[0]).toMatchObject({
      state: "failed_partial",
      endedAt: expect.any(String),
      failure: {
        code: "provider-reconciliation-manual-required"
      }
    });
  });

  describe("final public transition and recovery boundaries", () => {
    afterEach(() => onOperationTerminal(null));

    it("uses safe provider-recovery fallbacks for incomplete journal data", () => {
      const op = newOp();
      const mutation = prepareProviderMutation(op, {
        kind: "azure.app.create",
        target: "radius-dev"
      });

      expect(mutation).not.toHaveProperty("intent");
      op.providerRecovery = {
        state: "manual_required",
        guidance: null,
        mutations: []
      };
      expect(providerRecoveryManualGuidance(op)).toContain(
        "could not prove the identity"
      );

      op.providerRecovery = {
        state: "unrecoverable_legacy",
        guidance: null,
        mutations: []
      };
      expect(legacyRecoveryQuarantine(op)).toContain("older version of Radius");
    });

    it("terminalizes malformed recovery records without requiring stage arrays", () => {
      const op = newOp();
      delete op.stages;

      terminalizeProviderManualRequired(op, "Review the provider resource.");

      expect(op).toMatchObject({
        state: "failed_partial",
        recoveryState: "manual_required",
        failure: { message: "Review the provider resource." }
      });

      const legacy = newOp();
      legacy.restoredSchemaVersion = 4;
      legacy.stages[0].state = "running";
      legacy.stages[1].state = "pending";
      expect(quarantineUnrecoverableLegacy(legacy)).toBe(true);
      expect(legacy.stages.map((stage) => stage.state)).toEqual([
        "failed",
        "skipped",
        "skipped"
      ]);
    });

    it("dismisses completed operations", () => {
      const succeeded = newOp();
      finishSucceeded(succeeded);
      expect(canDismissOperation(succeeded)).toBe(true);
    });

    it("rejects malformed resume targets and repairs a missing artifact ledger", () => {
      expect(sanitizeResumeTarget({ page: 42 })).toBeNull();

      const op = newOp();
      delete op.setupArtifacts;
      recordAzureApp(op, { state: "created", appId: "app-1" });

      expect(op.setupArtifacts.azureApp).toMatchObject({
        state: "created",
        appId: "app-1"
      });
    });

    it("accepts and clears Azure app continuation state through prompt recovery", () => {
      const op = newOp();
      const continuation = validAzureAppCreateContinuation(op.operationId);

      expect(setAzureAppCreateContinuation(null, continuation)).toBeNull();
      expect(setAzureAppCreateContinuation(op, continuation)).toEqual(
        continuation
      );
      op.state = "input_required";
      op.inputRequired = structuredClone(continuation.prompt);
      resumeAfterInput(op);
      expect(op.azureAppCreateContinuation).toBeDefined();

      expect(setAzureAppCreateContinuation(op, { invalid: true })).toBeNull();
      expect(op).not.toHaveProperty("azureAppCreateContinuation");
    });

    it("normalizes empty context and provenance patches without inventing data", () => {
      const op = newOp({ environment: "" });
      setCanonicalEnvironment(op, "canonical");
      setCloudContext(op, "azure", null);

      expect(op.context).toMatchObject({
        requestedEnvironment: "",
        canonicalEnvironment: "canonical",
        cloud: { kind: "azure" }
      });

      expect(
        reconcileArtifactProvenance("azure_app", null, null)
      ).toMatchObject({
        state: undefined,
        origin: "unknown"
      });
      expect(
        reconcileArtifactProvenance(
          "azure_app",
          { state: "created", origin: "this_operation", appId: "old" },
          { state: "reused", appId: "new", displayName: undefined }
        )
      ).toMatchObject({
        state: "reused",
        origin: "unknown",
        appId: "new"
      });
    });

    it("normalizes sparse variable and commit records through public writers", () => {
      const op = newOp();
      recordGitHubEnvironmentVariable(op, {});
      expect(op.setupArtifacts.githubEnvironmentVariables).toEqual([]);

      recordCommitState(null, { branch: "main" });
      recordCommitState(op, { branch: "main" });
      recordCommittedWorkflowFile(op, {
        ...provenWorkflowFile(),
        branch: null
      });
      recordCommitState(op, { branch: "trunk" });

      expect(op.setupArtifacts.commit.workflowFiles[0].branch).toBe("trunk");
      expect(recordCleanupState(null, { state: "running" })).toBeNull();
    });

    it("uses identity and label fallbacks for malformed cleanup artifacts", () => {
      expect(cleanupArtifactIdentity("azure_app", null)).toBe("");
      expect(cleanupArtifactIdentity("unsupported", { id: "resource" })).toBe(
        ""
      );

      const op = newOp();
      op.state = "failed_partial";
      op.setupArtifacts.federatedCredentials.push({
        name: "",
        subject: "",
        providerId: null
      });
      op.setupArtifacts.roleAssignments.push({
        assignmentId: null,
        role: "",
        scope: "",
        principalObjectId: null
      });
      op.setupArtifacts.cleanup = {
        state: "succeeded_with_warnings",
        ownerAssignment: "assigned",
        attempts: 1,
        results: [
          {
            attempt: 1,
            artifactType: "",
            outcome: "not_found",
            target: "already gone"
          },
          {
            attempt: 1,
            artifactType: "azure_app",
            outcome: "warning",
            target: "",
            detail: ""
          }
        ]
      };

      expect(projectCleanupSummary(op).results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ target: "already gone" }),
          expect.objectContaining({ target: "", detail: null })
        ])
      );
    });

    it("classifies unknown retry verdicts and malformed ownership evidence safely", () => {
      expect(
        classifyVerificationRetry({
          state: "action_required",
          terminal: { reason: "unknown" }
        })
      ).toBeNull();
      expect(
        classifyVerificationRetry({
          state: "failed_partial",
          failure: { code: "unknown" }
        })
      ).toBeNull();

      const ledger = readSetupArtifactLedger({
        cleanup: {
          results: [{ outcome: "skipped", detail: "" }]
        }
      });
      expect(ambiguousSetupOwnership(ledger)).toContain(
        "could not be identified"
      );
    });

    it("falls back to safe continuation stages for malformed records", () => {
      const missing = applySetupResumePoint(null, "unknown");
      expect(missing).toMatchObject({
        resumeFrom: "azure_app",
        stage: STAGE_CONFIGURE_ENVIRONMENT
      });

      const op = newOp();
      op.stages = "invalid";
      expect(applySetupResumePoint(op, "verification")).toMatchObject({
        stage: STAGE_CONFIGURE_ENVIRONMENT,
        runEnvironment: true
      });
      expect(op.resumeFrom).toBe("verification");
    });

    it("projects retry and cancellation transitions through the public view", () => {
      const retry = newOp();
      retry.resumeFrom = "workflow_commit";
      acceptCommand(retry, {
        kind: "retry_setup",
        attempt: 1,
        target: "workflow_commit"
      });
      expect(projectOperationHeadline(retry)).toMatchObject({
        code: "retrying-setup"
      });
      expect(projectNextTransition(retry)).toMatchObject({
        code: "retrying-setup"
      });

      const cleanup = newOp();
      acceptCommand(cleanup, {
        kind: "retry_cleanup",
        attempt: 1,
        target: "artifacts"
      });
      expect(projectNextTransition(cleanup)).toMatchObject({
        code: "retrying-rollback"
      });
    });

    it("projects delete and workflow-cancellation fallback behavior", () => {
      const deletion = newDeleteOp();
      deletion.currentStage = "missing";
      finish(deletion, "failed_partial");
      expect(projectOperationHeadline(deletion)).toMatchObject({
        code: "deletion-incomplete",
        message: expect.stringContaining("an unfinished deletion stage")
      });

      const cancelled = newOp();
      cancelled.context.githubLogin = "octocat";
      cancelled.verification = { runId: "42", workflowState: "active" };
      finish(cancelled, "cancelled");
      expect(
        projectOperationActions(cancelled).find(
          (action) => action.kind === "cancel_workflow"
        )
      ).toMatchObject({
        label: "Cancel workflow",
        requiresConfirmation: true
      });

      setVerificationWorkflowState(cancelled, "cancelling");
      expect(
        projectOperationActions(cancelled).find(
          (action) => action.kind === "cancel_workflow"
        )
      ).toMatchObject({
        label: "Check workflow status",
        requiresConfirmation: false
      });
    });

    it("announces only eligible terminal records and honors deferred delivery", () => {
      expect(announceOperationTerminal(null)).toBe(false);
      expect(announceOperationTerminal(newOp())).toBe(false);

      const op = newOp();
      finish(op, "failed", { announce: false });
      const seen = [];
      onOperationTerminal((record) => seen.push(record.state));

      expect(announceOperationTerminal(op)).toBe(true);
      expect(announceOperationTerminal(op)).toBe(false);
      expect(seen).toEqual(["failed"]);
    });

    it("finishes sparse records and preserves explicit command outcomes", () => {
      expect(finish(null, "failed")).toBeNull();

      const op = newOp();
      const accepted = acceptCommand(op, {
        kind: "continue_setup",
        attempt: 1,
        target: "environment"
      });
      setCommandState(
        op,
        accepted.command.commandId,
        "running",
        "executor-owned"
      );
      delete op.control;
      op.control = {
        ...createOperationControl(),
        commands: [accepted.command]
      };
      finish(op, "failed", { announce: false });

      expect(op.control.commands[0]).toMatchObject({
        state: "finished",
        outcome: "executor-owned"
      });
    });

    it("uses cancellation and command identity fallbacks for empty input", () => {
      expect(requestStop(null)).toBe(false);

      const op = newOp();
      requestStop(op);
      stopAtBoundary(op, "");
      expect(op.control.stop.boundary).toBe("unknown");

      expect(
        buildCommandId({
          operationId: "",
          kind: "",
          attempt: -1,
          target: ""
        })
      ).toBe("::0:operation");
      expect(
        acceptCommand(newOp(), {
          kind: "continue_setup",
          attempt: -1,
          target: ""
        }).command
      ).toMatchObject({ attempt: 0, target: "operation" });
      expect(
        recordAttemptOutcome(newOp(), {
          kind: "invalid",
          state: ""
        })
      ).toBeNull();
    });

    it("snapshots and summarizes malformed optional operation state", () => {
      const sparse = {
        ...newOp(),
        terminal: null,
        stages: undefined,
        lastActivityAt: undefined
      };
      const snapshot = snapshotRetryState(sparse);
      expect(snapshot).toMatchObject({
        terminal: null,
        stages: [],
        lastActivityAt: null
      });

      const input = newOp();
      input.state = "input_required";
      input.inputRequired = null;
      expect(summarize(input)).toContain("needs information");

      const warnings = newOp();
      addStep(warnings, { label: "warning", warning: {} });
      addStep(warnings, { label: "warning", warning: {} });
      finishSucceeded(warnings);
      expect(summarize(warnings)).toContain("2 warnings");

      const action = newOp();
      finish(action, "action_required");
      expect(summarize(action)).toContain("needs one more step");
    });

    it("uses activity fallbacks when stale records omit optional timestamps", () => {
      const input = newOp();
      input.state = "input_required";
      input.inputRequired = {};
      input.lastActivityAt = "2020-01-01T00:00:00.000Z";
      expect(isStale(input, Date.parse("2020-01-01T02:00:00.000Z"))).toBe(true);

      const running = newOp({
        startedAt: "2020-01-01T00:00:00.000Z"
      });
      running.lastActivityAt = null;
      expect(isStale(running, Date.parse("2020-01-01T01:00:00.000Z"))).toBe(
        true
      );
    });

    it("persists only valid delete recovery scalars and normalizes failures", () => {
      const op = newDeleteOp({
        repo: 42,
        environment: null,
        provider: "azure",
        clientId: "",
        tenantId: undefined,
        repoId: Number.NaN,
        credentialConsumerRetirementReady: true
      });
      op.failure = {
        code: null,
        stage: 42,
        stepSeq: "invalid",
        message: null,
        classification: null
      };

      const persisted = toPersistedOperation(op);

      expect(persisted.deleteRecovery).toEqual({
        provider: "azure",
        clientId: "",
        credentialConsumerRetirementReady: true
      });
      expect(persisted.failure).toEqual({
        code: "",
        stage: "42",
        stepSeq: null,
        message: "",
        classification: ""
      });

      op.request = {};
      expect(toPersistedOperation(op).deleteRecovery).toBeUndefined();
    });

    it("upgrades old delete stages and numeric verification run identities", () => {
      const op = newDeleteOp();
      const persisted = toPersistedOperation(op);
      persisted.schemaVersion = 6;
      persisted.stages = persisted.stages.filter(
        (stage) => stage.id !== STAGE_DELETE_STATE_PACKAGE
      );
      persisted.verification = { runId: 42 };

      const restored = fromPersistedOperation(persisted);

      expect(restored.verification.runId).toBe("42");
      expect(restored.stages.map((stage) => stage.id)).toContain(
        STAGE_DELETE_STATE_PACKAGE
      );
      expect(restored.requiresDurableRewrite).toBe(true);
    });

    it("reconciles sparse records without fabricating provider work", () => {
      expect(reconcileRestoredOperation(null)).toBeNull();

      const deletion = newDeleteOp();
      deletion.stages[0].state = "running";
      delete deletion.request;
      delete deletion.deleteRecovery;
      reconcileRestoredOperation(deletion);

      expect(deletion).toMatchObject({
        state: "failed_partial",
        recoveryState: "interrupted",
        failure: { code: "operation-interrupted" }
      });
      expect(deletion.stages[0].state).toBe("failed");
    });

    it("hydrates empty and invalid stores through diagnostic fallbacks", async () => {
      const empty = createRegistry({
        store: {
          async load() {
            return null;
          },
          async save() {}
        }
      });
      await expect(empty.hydrate()).resolves.toEqual([]);

      const diagnostics = [];
      let saved;
      const invalid = createRegistry({
        store: {
          async load() {
            return { schemaVersion: 1, operations: [null] };
          },
          async save(value) {
            saved = value;
          },
          report(value) {
            diagnostics.push(value);
          }
        }
      });
      await expect(invalid.hydrate()).resolves.toEqual([]);
      expect(diagnostics[0]).toMatchObject({
        code: "operation-store-invalid-record",
        message: expect.stringContaining("index 0")
      });
      expect(saved.operations).toEqual([]);
    });

    it("projects malformed client-view optionals without exposing evidence", () => {
      const op = newOp();
      delete op.control;
      op.verification = { dispatchedAt: "not-a-number" };
      op.failure = {
        code: "failed",
        message: "safe",
        evidence: "private diagnostic"
      };

      const view = toClientView(op);

      expect(view.kind).toBe(OPERATION_KIND_CREATE);
      expect(view.verification.dispatchedAt).toBeNull();
      expect(view.command).toBeNull();
      expect(view.failure).not.toHaveProperty("evidence");
    });
  });

  it("reports when a restored parent repair cannot be made durable", async () => {
    const op = createOperation({
      operationId: "op_repair_write_failure",
      repo: "octo/app"
    });
    const mutation = prepareProviderMutation(op, {
      kind: "github_workflow.dispatch",
      target: "octo/app:verify:main:dev"
    });
    settleProviderMutation(
      op,
      mutation.mutationId,
      "manual_required",
      "Inspect Actions."
    );
    op.state = "running";
    op.endedAt = null;
    const diagnostics: Array<{ code: string; message: string }> = [];
    const registry = createRegistry({
      store: {
        async load() {
          return {
            schemaVersion: 1,
            operations: [toPersistedOperation(op)]
          };
        },
        async save() {
          throw new Error("disk full");
        },
        report(diagnostic) {
          diagnostics.push(diagnostic);
        }
      }
    });

    await expect(registry.hydrate()).resolves.toHaveLength(1);

    expect(registry.get(op.operationId)).toMatchObject({
      state: "failed_partial",
      endedAt: expect.any(String)
    });
    expect(diagnostics).toContainEqual({
      code: "operation-store-repair-write-failed",
      message: expect.stringContaining(
        "repair is not durable: Error: disk full"
      )
    });
  });

  it("survives persistence and reopens a terminal operation for reconciliation", () => {
    const op = createOperation({
      operationId: "op_recovery",
      provider: "azure",
      repo: "octo/app",
      environment: "prod"
    });
    op.resumeRequest = { environment: { environment: "prod" } };
    const mutation = prepareProviderMutation(op, {
      kind: "github_workflow.put",
      target: "octo/app:main:.github/workflows/verify.yml"
    });
    settleProviderMutation(
      op,
      mutation.mutationId,
      "outcome_unknown",
      "The request timed out."
    );
    finish(op, "failed_partial", {
      failure: {
        code: "provider-mutation-outcome-unknown",
        message: "The request timed out."
      }
    });

    const restored = reconcileRestoredOperation(
      fromPersistedOperation(toPersistedOperation(op))
    );

    expect(restored).toMatchObject({
      state: "running",
      endedAt: null,
      recoveryState: "provider_reconciliation_pending",
      providerRecovery: { state: "reconciling" }
    });
    expect(unresolvedProviderMutations(restored)).toHaveLength(1);
  });

  describe("the id a confirmed mutation recorded", () => {
    function settled(status: string, providerId: string | null) {
      const op = createOperation({
        operationId: "op_mutation_id",
        provider: "azure",
        repo: "octo/app",
        environment: "prod"
      });
      const mutation = prepareProviderMutation(op, {
        kind: "github_environment.put",
        target: "octo/app:prod"
      });
      settleProviderMutation(
        op,
        mutation.mutationId,
        status as never,
        null,
        providerId
      );
      return op;
    }

    const entry = (op: any) => op.providerRecovery.mutations[0];

    it("survives a save and reload", () => {
      const restored = fromPersistedOperation(
        toPersistedOperation(settled("confirmed", "1234567"))
      );

      expect(entry(restored).providerId).toBe("1234567");
    });

    it("reads a mutation written before ids existed as having none", () => {
      const persisted = toPersistedOperation(
        settled("confirmed", "1234567")
      ) as any;
      delete persisted.providerRecovery.mutations[0].providerId;

      expect(entry(fromPersistedOperation(persisted)).providerId).toBeNull();
    });

    it("is cleared when a later settle says the mutation left nothing behind", () => {
      const op = settled("confirmed", "1234567");

      settleProviderMutation(
        op,
        entry(op).mutationId,
        "not_applied",
        "the provider rejected it"
      );

      // A stale id here would let a later pass match a resource this mutation
      // never made.
      expect(entry(op).providerId).toBeNull();
    });

    it("is kept when a confirmed settle carries no new id", () => {
      const op = settled("confirmed", "1234567");

      settleProviderMutation(op, entry(op).mutationId, "confirmed", "reread");

      expect(entry(op).providerId).toBe("1234567");
    });
  });

  describe("the provider's own id for a name the customer can reuse", () => {
    function claimed() {
      const op = createOperation({
        operationId: "op_ids",
        provider: "azure",
        repo: "octo/app",
        environment: "prod"
      });
      recordAzureApp(op, { state: "created", appId: "app-1" });
      recordGitHubEnvironment(op, {
        state: "created",
        repo: "octo/app",
        name: "prod",
        providerId: "1234"
      });
      recordCreatedFederatedCredential(op, {
        name: "radius-prod",
        subject: "repo:octo/app:environment:prod",
        providerId: "fic-1"
      });
      return op;
    }

    it("carries both ids through a save and reload", () => {
      const restored = fromPersistedOperation(toPersistedOperation(claimed()));

      expect(restored.setupArtifacts.githubEnvironment.providerId).toBe("1234");
      expect(restored.setupArtifacts.federatedCredentials[0].providerId).toBe(
        "fic-1"
      );
    });

    it("keys the deletion on the id, not on the reusable name", () => {
      const op = claimed();

      const identities = provenOwnedCleanupTargets(op).map(
        (entry) => entry.identity
      );

      // A rollback that matched on repo+name alone would accept a
      // same-named replacement as its own leftover.
      expect(identities).toContain("1234|octo/app:prod");
      expect(identities).toContain(
        "fic-1|radius-prod@repo:octo/app:environment:prod"
      );
    });

    it("reads a record written before the ids were captured as having none", () => {
      const persisted = toPersistedOperation(claimed()) as any;
      delete persisted.setupArtifacts.githubEnvironment.providerId;
      delete persisted.setupArtifacts.federatedCredentials[0].providerId;

      const restored = fromPersistedOperation(persisted);

      // Null, never a guess: the cleanup gate refuses to delete on it.
      expect(restored.setupArtifacts.githubEnvironment.providerId).toBeNull();
      expect(
        restored.setupArtifacts.federatedCredentials[0].providerId
      ).toBeNull();
      expect(
        provenOwnedCleanupTargets(restored).map((entry) => entry.identity)
      ).toEqual(
        expect.arrayContaining([
          "octo/app:prod",
          "radius-prod@repo:octo/app:environment:prod"
        ])
      );
    });

    it.each([
      ["a number the provider returned", 1234, "1234"],
      ["a padded string", "  fic-1  ", "fic-1"],
      ["an empty string", "   ", null],
      ["a missing value", undefined, null],
      ["a value that is not an identity", { id: 1 }, null]
    ])("normalizes %s", (_label, value, expected) => {
      const op = claimed();
      const persisted = toPersistedOperation(op) as any;
      persisted.setupArtifacts.githubEnvironment.providerId = value;

      expect(
        fromPersistedOperation(persisted).setupArtifacts.githubEnvironment
          .providerId
      ).toBe(expected);
    });

    it("fills in an id a later reconciliation learned", () => {
      const op = claimed();
      op.setupArtifacts.federatedCredentials[0].providerId = null;

      recordCreatedFederatedCredential(op, {
        name: "radius-prod",
        subject: "repo:octo/app:environment:prod",
        providerId: "fic-1"
      });

      expect(op.setupArtifacts.federatedCredentials).toHaveLength(1);
      expect(op.setupArtifacts.federatedCredentials[0].providerId).toBe(
        "fic-1"
      );
    });
  });

  describe("records written before the journal existed", () => {
    function legacy(state: string, schemaVersion: number) {
      const op = createOperation({
        operationId: "op_legacy",
        provider: "azure",
        repo: "octo/app",
        environment: "prod"
      });
      op.resumeRequest = { environment: { environment: "prod" } };
      recordAzureApp(op, {
        state: "created",
        appId: "app-1",
        displayName: "radius-app"
      });
      if (state !== "running") {
        finish(op, state, {
          failure: { code: "operation-stalled", message: "lost contact" }
        });
      }
      const persisted = toPersistedOperation(op);
      persisted.schemaVersion = schemaVersion;
      return fromPersistedOperation(persisted);
    }

    it.each([1, 2, 3, 4])(
      "quarantines a nonterminal version %i record instead of guessing",
      (schemaVersion) => {
        const restored = reconcileRestoredOperation(
          legacy("running", schemaVersion)
        );

        expect(restored).toMatchObject({
          state: "failed_partial",
          recoveryState: "manual_required",
          executionActive: false,
          providerRecovery: { state: "unrecoverable_legacy" },
          failure: { code: "operation-legacy-unrecoverable" }
        });
        expect(restored.endedAt).toEqual(expect.any(String));
        expect(legacyRecoveryQuarantine(restored)).toContain(
          "did not journal the provider requests it had in flight"
        );
      }
    );

    it("blocks forward and destructive actions while preserving abandonment", () => {
      const restored = reconcileRestoredOperation(legacy("running", 4));

      expect(canContinueSetup(restored)).toMatchObject({ ok: false });
      expect(canRetrySetup(restored)).toMatchObject({ ok: false });
      // The forward gate reads the quarantine through the same ambiguity check
      // an unproven mutation uses, so neither path can walk past it.
      expect(ambiguousProviderMutation(restored)).toContain(
        "will neither continue the setup nor delete anything"
      );
      expect(canStartRollback(restored)).toMatchObject({
        ok: false,
        code: "rollback-legacy-unrecoverable"
      });
      expect(canRetryCleanup(restored)).toMatchObject({
        ok: false,
        code: "cleanup-retry-legacy-unrecoverable"
      });
      expect(canExitSetup(restored)).toMatchObject({
        ok: true,
        code: "setup-abandon-allowed",
        abandon: true,
        targets: []
      });
    });

    it("keeps the quarantine after a further save and reload", () => {
      const restored = reconcileRestoredOperation(legacy("running", 3));
      const reloaded = reconcileRestoredOperation(
        fromPersistedOperation(toPersistedOperation(restored))
      );

      expect(reloaded.providerRecovery.state).toBe("unrecoverable_legacy");
      expect(canStartRollback(reloaded)).toMatchObject({
        ok: false,
        code: "rollback-legacy-unrecoverable"
      });
    });

    it("quarantines a pre-journal record waiting at an input prompt", () => {
      const op = legacy("running", 4);
      op.state = "input_required";
      op.inputRequired = {
        code: "azure-app-selection",
        message: "Choose an identity.",
        checkpoint: "azure-app-selection",
        metadata: null,
        requestedAt: new Date().toISOString()
      };

      const restored = reconcileRestoredOperation(op);

      // The prompt is a forward step. Answering it would resume an attempt
      // whose in-flight provider request left no trace at all.
      expect(restored).toMatchObject({
        state: "failed_partial",
        recoveryState: "manual_required",
        providerRecovery: { state: "unrecoverable_legacy" }
      });
      expect(
        canResumeInput(restored, {
          code: "azure-app-selection",
          checkpoint: "azure-app-selection",
          repo: "octo/app",
          environment: "prod",
          provider: "azure"
        })
      ).toBe(false);
    });

    it("refuses an input resume while a provider mutation is unproven", () => {
      const op = createOperation({
        operationId: "op_input",
        provider: "azure",
        repo: "octo/app",
        environment: "prod"
      });
      requireInput(op, {
        code: "azure-app-selection",
        message: "Choose an identity.",
        checkpoint: "azure-app-selection"
      });
      const answer = {
        code: "azure-app-selection",
        checkpoint: "azure-app-selection",
        repo: "octo/app",
        environment: "prod",
        provider: "azure"
      };
      expect(canResumeInput(op, answer)).toBe(true);

      const mutation = prepareProviderMutation(op, {
        kind: "azure_application.create",
        target: "octo/app:prod:radius-deploy"
      });
      settleProviderMutation(
        op,
        mutation.mutationId,
        "outcome_unknown",
        "The create response was lost."
      );

      expect(canResumeInput(op, answer)).toBe(false);
    });

    it("quarantines a terminal legacy record without rewriting its verdict", () => {
      const restored = reconcileRestoredOperation(legacy("failed_partial", 4));

      // The customer was already told this attempt failed and why. The
      // quarantine withdraws the commands, not the story.
      expect(restored.state).toBe("failed_partial");
      expect(restored.failure.code).toBe("operation-stalled");
      expect(restored.providerRecovery.state).toBe("unrecoverable_legacy");
      expect(legacyRecoveryQuarantine(restored)).toContain(
        "will neither continue the setup nor delete anything on its guess"
      );
      expect(canStartRollback(restored)).toMatchObject({
        ok: false,
        code: "rollback-legacy-unrecoverable"
      });
      expect(canExitSetup(restored)).toMatchObject({
        ok: true,
        code: "setup-abandon-allowed",
        abandon: true,
        targets: []
      });
      expect(canRetryCleanup(restored)).toMatchObject({
        ok: false,
        code: "cleanup-retry-legacy-unrecoverable"
      });
      expect(canRetrySetup(restored).ok).toBe(false);
      expect(canContinueSetup(restored).ok).toBe(false);
    });

    it("does not quarantine a current-version record", () => {
      const restored = reconcileRestoredOperation(
        legacy("running", OPERATION_SCHEMA_VERSION)
      );

      expect(legacyRecoveryQuarantine(restored)).toBeNull();
      expect(restored.providerRecovery.state).toBe("idle");
    });

    it.each([
      ["no record at all", null],
      ["a record with no restored version", { state: "running" }],
      [
        "a record whose restored version is unreadable",
        { state: "running", restoredSchemaVersion: "old" }
      ]
    ])("quarantines nothing for %s", (_label, candidate) => {
      expect(quarantineUnrecoverableLegacy(candidate)).toBe(false);
    });

    it("keeps the repository reserved while a delete outcome is unproven", () => {
      const op = createOperation({
        operationId: "op_branch",
        provider: "azure",
        repo: "octo/app",
        environment: "prod"
      });
      const mutation = prepareProviderMutation(op, {
        kind: "github_branch.delete",
        target: "octo/app\u0000radius/setup-prod\u0000base"
      });
      settleProviderMutation(
        op,
        mutation.mutationId,
        "outcome_unknown",
        "The delete response was lost."
      );
      finish(op, "failed_partial", {
        failure: {
          code: "setup-branch-delete-unresolved",
          message: "unreadable"
        }
      });

      // Nothing in the ledger is removable, so only the open journal entry can
      // hold the repository — and it must.
      expect(canStartRollback(op).ok).toBe(false);
      expect(hasUnfinishedCleanupAuthority(op)).toBe(true);

      settleProviderMutation(
        op,
        mutation.mutationId,
        "manual_required",
        "Remove that exact branch yourself."
      );

      expect(hasUnfinishedCleanupAuthority(op)).toBe(false);
    });

    it("does not quarantine an old record that journaled its work", () => {
      const op = createOperation({
        operationId: "op_legacy",
        provider: "azure",
        repo: "octo/app",
        environment: "prod"
      });
      const mutation = prepareProviderMutation(op, {
        kind: "github_environment.put",
        target: "octo/app:prod"
      });
      settleProviderMutation(op, mutation.mutationId, "confirmed", "matched");
      const persisted = toPersistedOperation(op);
      persisted.schemaVersion = 4;

      const restored = reconcileRestoredOperation(
        fromPersistedOperation(persisted)
      );

      expect(legacyRecoveryQuarantine(restored)).toBeNull();
    });
  });

  it("blocks setup retry while a provider outcome is unknown", () => {
    const op = createOperation({
      operationId: "op_recovery",
      provider: "azure",
      repo: "octo/app",
      environment: "prod"
    });
    op.resumeRequest = { environment: { environment: "prod" } };
    prepareProviderMutation(op, {
      kind: "azure_application.create",
      target: "tenant:radius-prod"
    });
    finish(op, "failed_partial", {
      failure: { code: "operation-interrupted", message: "interrupted" }
    });

    expect(canRetrySetup(op)).toMatchObject({
      ok: false,
      code: "setup-retry-provider-outcome-unknown"
    });
  });

  it("retains exact manual guidance and never treats command IDs as provider keys", () => {
    const op = createOperation({ operationId: "op_recovery" });
    const mutation = prepareProviderMutation(op, {
      kind: "azure_role_assignment.create",
      target: "principal:scope:role",
      providerIdempotencyKey: "role-assignment-guid"
    });
    settleProviderMutation(
      op,
      mutation.mutationId,
      "manual_required",
      "The provider identity did not match."
    );

    expect(
      providerMutationRecord(
        op,
        "azure_role_assignment.create",
        "principal:scope:role"
      )
    ).toMatchObject({
      status: "manual_required",
      providerIdempotencyKey: "role-assignment-guid",
      evidence: "The provider identity did not match."
    });
    expect(toClientView(op).providerRecovery).toMatchObject({
      state: "manual_required",
      guidance: "The provider identity did not match."
    });
  });

  it("does not let later prepare or settle calls clear rollback pending", () => {
    const op = createOperation({ operationId: "op_recovery" });
    const first = prepareProviderMutation(op, {
      kind: "azure_application.create",
      target: "octo/app:dev"
    });
    op.providerRecovery.state = "rollback_pending";

    settleProviderMutation(op, first.mutationId, "confirmed", "adopted");
    const second = prepareProviderMutation(op, {
      kind: "azure_app_owner.add",
      target: "app:user"
    });

    expect(op.providerRecovery.state).toBe("rollback_pending");
    settleProviderMutation(
      op,
      second.mutationId,
      "manual_required",
      "The owner identity could not be proven."
    );
    expect(op.providerRecovery.state).toBe("rollback_pending");
    expect(providerRecoveryManualGuidance(op)).toBe(
      "The owner identity could not be proven."
    );
  });

  it.each([null, "", "HTTP 403"])(
    "keeps branch-review instructions in the restored failure and cleanup refusals with evidence %j",
    (evidence) => {
      const op = createOperation({
        operationId: "op_recovery",
        provider: "azure",
        repo: "octo/app",
        environment: "prod"
      });
      const mutation = prepareProviderMutation(op, {
        kind: "github_branch.delete",
        target: "octo/app\0setup-branch\0original-head"
      });
      settleProviderMutation(op, mutation.mutationId, "not_applied", evidence);
      const restored = reconcileRestoredOperation(
        fromPersistedOperation(toPersistedOperation(op))
      );
      const guidance =
        "Radius has not confirmed removal of the recovered setup branch. It will not repeat the delete or remove the remaining setup resources. Review the recorded branch before starting setup again." +
        (evidence ? ` Details: ${evidence}` : "");

      expect(toClientView(restored).failure.message).toBe(guidance);
      expect(canStartRollback(restored)).toEqual({
        ok: false,
        code: "rollback-provider-outcome-unknown",
        detail: guidance
      });
      expect(canRetryCleanup(restored)).toEqual({
        ok: false,
        code: "cleanup-retry-provider-outcome-unknown",
        detail: guidance
      });
      expect(projectOperationActions(restored)).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: "rollback" })])
      );
    }
  );

  it("preserves rollback admission when an uncertain branch deletion is restored", () => {
    const op = createOperation({
      operationId: "op_recovery",
      provider: "azure",
      repo: "octo/app",
      environment: "prod"
    });
    beginRetryAttempt(op, "cleanup");
    const rollback = acceptCommand(op, {
      kind: "rollback",
      attempt: 1,
      target: "cleanup#branch"
    });
    setCommandState(op, rollback.command.commandId, "running");
    const mutation = prepareProviderMutation(op, {
      kind: "github_branch.delete",
      target: "octo/app:refs/heads/radius/setup:abc123"
    });
    settleProviderMutation(
      op,
      mutation.mutationId,
      "outcome_unknown",
      "The delete response was lost."
    );
    op.providerRecovery.state = "rollback_pending";
    finish(op, "failed_partial", {
      failure: {
        code: "provider-mutation-outcome-unknown",
        message: "The delete response was lost."
      }
    });

    const restored = reconcileRestoredOperation(
      fromPersistedOperation(toPersistedOperation(op))
    );

    expect(restored).toMatchObject({
      state: "running",
      endedAt: null,
      recoveryState: "provider_reconciliation_pending",
      providerRecovery: { state: "rollback_pending" }
    });
    expect(latestCommand(restored)).toMatchObject({
      commandId: rollback.command.commandId,
      kind: "rollback",
      state: "finished",
      outcome: "failed_partial"
    });
    expect(unresolvedProviderMutations(restored)).toEqual([
      expect.objectContaining({ kind: "github_branch.delete" })
    ]);
  });

  describe("the destructive gate every removal command shares", () => {
    function terminalWithLedger(operationId = "op_gate") {
      const op = createOperation({
        operationId,
        provider: "azure",
        repo: "octo/app",
        environment: "prod"
      });
      recordAzureApp(op, {
        state: "created",
        origin: "this_operation",
        appId: "app-1",
        displayName: "radius-app"
      });
      finish(op, "failed_partial", {
        failure: { code: "operation-interrupted", message: "interrupted" }
      });
      return op;
    }

    // A rollback that already ran and left something behind. This is the only
    // shape a retry-rollback is offered for, and it is deliberately the shape
    // where rollback itself would otherwise refuse for a different reason —
    // so the refusal code proves the provider gate ran first.
    function terminalWithCleanupWarning() {
      const op = createOperation({
        operationId: "op_gate_retry",
        provider: "azure",
        repo: "octo/app",
        environment: "prod"
      });
      recordAzureApp(op, {
        state: "created",
        origin: "this_operation",
        appId: "app-1",
        displayName: "radius-app"
      });
      recordCleanupState(op, {
        state: "succeeded_with_warnings",
        attempts: 1,
        results: [
          {
            attempt: 1,
            artifactType: "azure_app",
            target: "radius-app (app-1)",
            outcome: "warning",
            detail: "Azure returned 429."
          }
        ]
      });
      finish(op, "failed_partial", {
        failure: { code: "operation-interrupted", message: "interrupted" }
      });
      return op;
    }

    function terminalWithoutLedger() {
      const op = createOperation({
        operationId: "op_gate_empty",
        provider: "azure",
        repo: "octo/app",
        environment: "prod"
      });
      finish(op, "failed_partial", {
        failure: { code: "operation-interrupted", message: "interrupted" }
      });
      return op;
    }

    it("offers all three removals while every mutation is accounted for", () => {
      const op = terminalWithLedger();

      expect(canStartRollback(op).ok).toBe(true);
      expect(canExitSetup(op).ok).toBe(true);
      expect(canRetryCleanup(terminalWithCleanupWarning()).ok).toBe(true);
    });

    it.each([
      [
        "an unproven mutation",
        "outcome_unknown",
        "Radius has not confirmed the outcome of azure_application.create"
      ],
      [
        "a mutation only the customer can settle",
        "manual_required",
        "Two applications carry this operation's name."
      ]
    ])(
      "refuses destructive cleanup but allows abandonment for %s",
      (_label, status, expected) => {
        const op = terminalWithCleanupWarning();
        const mutation = prepareProviderMutation(op, {
          kind: "azure_application.create",
          target: "octo/app:prod:radius-deploy"
        });
        settleProviderMutation(
          op,
          mutation.mutationId,
          status,
          status === "manual_required" ?
            "Two applications carry this operation's name."
          : null
        );

        expect(canStartRollback(op)).toMatchObject({
          ok: false,
          code: "rollback-provider-outcome-unknown",
          detail: expect.stringContaining(expected)
        });
        expect(canRetryCleanup(op)).toMatchObject({
          ok: false,
          code: "cleanup-retry-provider-outcome-unknown",
          detail: expect.stringContaining(expected)
        });
        expect(canExitSetup(op)).toMatchObject({
          ok: true,
          code: "setup-abandon-allowed",
          abandon: true,
          targets: [],
          detail: expect.stringContaining(expected)
        });
      }
    );

    it("allows abandonment when the first mutation is unknown and nothing is in the ledger", () => {
      const op = terminalWithoutLedger();
      const mutation = prepareProviderMutation(op, {
        kind: "azure_application.create",
        target: "octo/app:prod:radius-deploy"
      });
      settleProviderMutation(
        op,
        mutation.mutationId,
        "outcome_unknown",
        "The create response was lost."
      );

      expect(provenOwnedCleanupTargets(op)).toEqual([]);
      expect(canExitSetup(op)).toMatchObject({
        ok: true,
        code: "setup-abandon-allowed",
        abandon: true,
        targets: []
      });
      expect(canStartRollback(op)).toMatchObject({
        ok: false,
        code: "rollback-provider-outcome-unknown"
      });
      expect(
        projectOperationActions(op).map((action) => action.kind)
      ).toContain(EXIT_COMMAND_KIND);
    });

    it("refuses retry-rollback before consulting a ledger it does not have", () => {
      const op = terminalWithoutLedger();
      const mutation = prepareProviderMutation(op, {
        kind: "github_environment.put",
        target: "octo/app:prod"
      });
      settleProviderMutation(
        op,
        mutation.mutationId,
        "manual_required",
        "GitHub did not prove who created that environment."
      );

      expect(canRetryCleanup(op)).toMatchObject({
        ok: false,
        code: "cleanup-retry-provider-outcome-unknown"
      });
    });

    it("explains the refusal with the reconciliation's own sentence", () => {
      const op = terminalWithLedger();
      const mutation = prepareProviderMutation(op, {
        kind: "azure_application.create",
        target: "octo/app:prod:radius-deploy"
      });
      settleProviderMutation(
        op,
        mutation.mutationId,
        "manual_required",
        "Two applications carry this operation's name."
      );

      expect(projectActionGuidance(op)).toEqual(
        expect.arrayContaining([
          {
            code: "rollback-provider-outcome-unknown",
            message: expect.stringContaining(
              "Two applications carry this operation's name."
            )
          }
        ])
      );
    });

    it("lets every removal back once the mutation is settled", () => {
      const op = terminalWithCleanupWarning();
      const mutation = prepareProviderMutation(op, {
        kind: "azure_application.create",
        target: "octo/app:prod:radius-deploy"
      });
      settleProviderMutation(
        op,
        mutation.mutationId,
        "outcome_unknown",
        "lost"
      );
      expect(canRetryCleanup(op).ok).toBe(false);

      settleProviderMutation(
        op,
        mutation.mutationId,
        "confirmed",
        "The exact provider identity matched."
      );

      expect(canRetryCleanup(op).ok).toBe(true);
      expect(canExitSetup(op).ok).toBe(true);
    });

    it("keeps a cleanup retry from reporting success while a journal entry is open", () => {
      const op = terminalWithCleanupWarning();
      const mutation = prepareProviderMutation(op, {
        kind: "github_environment.put",
        target: "octo/app:prod"
      });
      settleProviderMutation(
        op,
        mutation.mutationId,
        "outcome_unknown",
        "The environment response was lost."
      );

      // The retry is refused, so no pass can record a clean outcome for a
      // record that still owes an answer, and the repository stays reserved.
      expect(canRetryCleanup(op).ok).toBe(false);
      expect(hasUnfinishedCleanupAuthority(op)).toBe(true);
      expect(
        projectOperationActions(op).map((action) => action.kind)
      ).not.toContain("retry_cleanup");
    });
  });
});

function newOp(overrides = {}) {
  return createOperation({
    provider: "azure",
    repo: "contoso/store",
    environment: "dev",
    ...overrides
  });
}

function validAzureAppCreateContinuation(operationId) {
  return createAzureAppCreateContinuation(
    {
      operationId,
      request: {
        repo: "contoso/store",
        environment: "dev",
        operationEnvironment: "dev",
        requestedSubscriptionId: "22222222-2222-2222-2222-222222222222",
        requestedTenantId: "11111111-1111-1111-1111-111111111111",
        resourceGroup: "rg-radius",
        clusterResourceGroup: "rg-aks",
        clusterName: "aks-radius",
        explicitAppId: "",
        createNewApp: false,
        appNameProvided: false,
        requestedAppName: "",
        requestedClientId: ""
      },
      githubExecutor: {
        login: "octocat",
        credentialSource: "keyring",
        requiresKeyringSwitch: true,
        scopes: ["repo", "workflow", "write:packages"]
      },
      resolved: {
        subscriptionId: "22222222-2222-2222-2222-222222222222",
        tenantId: "11111111-1111-1111-1111-111111111111",
        oidcSuffix: "environment:dev",
        callerIdentity: { kind: "user" },
        oidc: {
          fullName: "contoso/store",
          ownerId: 7,
          repoId: 5,
          subjectConfig: { useDefault: true },
          federatedCredentials: [
            {
              name: "dev",
              subject: "repo:contoso/store:environment:dev"
            }
          ]
        }
      }
    },
    "radius-deploy-contoso-store",
    "44444444-4444-4444-4444-444444444444",
    "2026-09-11T20:00:00.000Z"
  );
}

function addSafeResumeRequest(op) {
  op.resumeRequest = {
    needsAzureCredentials: true,
    azure: {},
    environment: {
      repo: op.repo,
      environment: op.environment,
      provider: op.provider
    }
  };
  return op;
}

function newDeleteOp(requestOverrides = {}) {
  const op = createOperation({
    provider: "azure",
    repo: "contoso/store",
    environment: "dev",
    kind: OPERATION_KIND_DELETE,
    stages: buildDeleteStages({ includeAzureCleanup: true })
  });
  op.request = {
    repo: op.repo,
    environment: op.environment,
    provider: op.provider,
    clientId: "app-1",
    tenantId: "tenant-1",
    repoId: 42,
    ...requestOverrides
  };
  return op;
}

describe("unverified legacy Azure deletion fences", () => {
  it("retains a dismissed, unresolved record past normal retention", () => {
    const op = newDeleteOp();
    const registry = createRegistry({
      clock: () => Date.parse(op.startedAt) + 365 * 24 * 60 * 60 * 1000
    });
    expect(registry.start(op).ok).toBe(true);
    finish(op, "succeeded_with_warnings");
    dismissOperation(op);
    expect(op.dismissedAt).toEqual(expect.any(String));
    expect(registry.snapshot().operations).toContainEqual(
      expect.objectContaining({ operationId: op.operationId })
    );
    expect(
      isUnverifiedLegacyAzureDeleteForTarget(op, "Contoso/Store", "DEV", 43)
    ).toBe(true);
    expect(
      isUnverifiedLegacyAzureDeleteForTarget(op, "contoso/renamed", "dev", 42)
    ).toBe(true);
    expect(
      isUnverifiedLegacyAzureDeleteForTarget(op, "other/store", "dev", 43)
    ).toBe(false);
    expect(
      isUnverifiedLegacyAzureDeleteForTarget(op, op.repo, "other", 42)
    ).toBe(false);
    const saved = toPersistedOperation(op);
    expect(
      isUnverifiedLegacyAzureDeleteForTarget(
        saved,
        "contoso/renamed",
        "dev",
        42
      )
    ).toBe(true);
    delete saved.deleteRecovery;
    expect(
      isUnverifiedLegacyAzureDeleteForTarget(saved, op.repo, "dev", 42)
    ).toBe(true);
    expect(
      isUnverifiedLegacyAzureDeleteForTarget(saved, "other/store", "dev", 42)
    ).toBe(false);
  });

  it("does not fence guarded, locally coordinated, or known-settled records", () => {
    const completed = newDeleteOp();
    setStageState(completed, STAGE_DELETE_STATE_PACKAGE, "succeeded");
    finish(completed, "succeeded_with_warnings");
    const blocked = newDeleteOp();
    finish(blocked, "action_required", {
      terminal: { code: "environment-has-applications" }
    });
    const coordinated = newDeleteOp({ legacyAzureDeleteUsesClaim: true });
    finish(coordinated, "failed");
    for (const op of [
      completed,
      blocked,
      fromPersistedOperation(toPersistedOperation(coordinated)),
      newDeleteOp({ guardedAzureDelete: true })
    ]) {
      expect(hasUnverifiedLegacyAzureDelete(op)).toBe(false);
    }
  });

  it("does not fence a legacy deletion that failed before registration", () => {
    const op = newDeleteOp();
    finish(op, "failed", {
      failure: { code: "operation-registration-persist-failed" }
    });
    expect(hasUnverifiedLegacyAzureDelete(op)).toBe(false);
  });

  it("does not let a scheduling failure hide a previous uncertain deletion", () => {
    const op = newDeleteOp();
    finish(op, "failed_partial", {
      failure: { code: "radius-env-delete-failed" }
    });
    beginRetryAttempt(op, "deletion");
    applyDeletionRetry(op);
    finish(op, "failed", { failure: { code: "operation-scheduling-failed" } });
    expect(hasUnverifiedLegacyAzureDelete(op)).toBe(true);
  });
});

describe("canonical environment identity", () => {
  it("keeps operation identity stable while canonicalizing downstream requests", () => {
    const op = newOp({ environment: "production" });
    op.request = {
      environment: { environment: "production", provider: "azure" }
    };
    op.resumeRequest = {
      environment: { environment: "production", provider: "azure" }
    };

    setCanonicalEnvironment(op, "Production");
    setCanonicalEnvironment(op, "Production");

    expect(op.environment).toBe("production");
    expect(op.context).toMatchObject({
      requestedEnvironment: "production",
      canonicalEnvironment: "Production"
    });
    expect(op.request.environment.environment).toBe("Production");
    expect(op.resumeRequest.environment.environment).toBe("Production");
    expect(toClientView(op).environment).toBe("production");

    requireInput(op, {
      code: "app-selection-required",
      checkpoint: "azure-app-selection",
      message: "Choose an app."
    });
    expect(
      canResumeInput(op, {
        code: "app-selection-required",
        checkpoint: "azure-app-selection",
        repo: "contoso/store",
        environment: "production",
        provider: "azure"
      })
    ).toBe(true);
  });

  it.each([null, "", "   "])(
    "ignores an unusable canonical value %j",
    (environment) => {
      const op = newOp({ environment: "production" });

      expect(setCanonicalEnvironment(op, environment)).toBe(op);
      expect(op.environment).toBe("production");
      expect(op.context).toEqual({});
    }
  );

  it("keeps uncertain create provenance when a later ensure observes reuse", () => {
    const op = newOp({ environment: "Production" });
    recordGitHubEnvironment(op, {
      state: "created_candidate",
      repo: "Contoso/Store",
      name: "production"
    });

    recordGitHubEnvironment(op, {
      state: "reused",
      repo: "contoso/store",
      name: "Production"
    });

    expect(op.setupArtifacts.githubEnvironment).toEqual({
      state: "created_candidate",
      origin: "unknown",
      repo: "contoso/store",
      name: "Production",
      providerId: null
    });
  });

  it("allows a different environment artifact to replace earlier provenance", () => {
    const op = newOp({ environment: "Production" });
    recordGitHubEnvironment(op, {
      state: "created_candidate",
      repo: "contoso/store",
      name: "Production"
    });

    recordGitHubEnvironment(op, {
      state: "reused",
      repo: "contoso/store",
      name: "Staging"
    });

    expect(op.setupArtifacts.githubEnvironment).toEqual({
      state: "reused",
      origin: "unknown",
      repo: "contoso/store",
      name: "Staging",
      providerId: null
    });
  });

  it("does not carry provenance across repositories", () => {
    const op = newOp({ environment: "Production" });
    recordGitHubEnvironment(op, {
      state: "created_candidate",
      repo: "contoso/store",
      name: "Production"
    });

    recordGitHubEnvironment(op, {
      state: "reused",
      repo: "fabrikam/store",
      name: "production"
    });

    expect(op.setupArtifacts.githubEnvironment).toEqual({
      state: "reused",
      origin: "unknown",
      repo: "fabrikam/store",
      name: "production",
      providerId: null
    });
  });
});

// The ledger writes these scenarios repeat. Each names the artifact and how the
// attempt came by it, so a case states only the part it is about.
function ledgerAzureApp(op, state, overrides = {}) {
  recordAzureApp(op, { state, appId: "app-1", ...overrides });
  return op;
}

function ledgerEnvironment(op, state, overrides = {}) {
  recordGitHubEnvironment(op, {
    state,
    repo: "contoso/store",
    name: "dev",
    ...overrides
  });
  return op;
}

/** Verification handed back for the customer to merge the setup pull request. */
function requireMerge(op) {
  finish(op, "action_required", {
    terminal: { reason: "pr-merge-required" }
  });
  return op;
}

/** Every artifact type a completed rollback reports it removed. */
function recordEverythingDeleted(op) {
  for (const artifactType of [
    "github_environment",
    "role_assignment",
    "federated_credential",
    "service_principal",
    "azure_app"
  ]) {
    recordCleanupDeletion(op, { artifactType });
  }
  return op;
}

/** The command a stopped setup accepts when the customer continues it. */
function acceptContinuation(op) {
  return acceptCommand(op, {
    kind: "continue_setup",
    attempt: 2,
    target: "continue"
  });
}

// One cleanup pass, whose results all belong to the attempt that ran it.
function recordCleanupPass(op, state, results = []) {
  recordCleanupState(op, {
    state,
    attempts: 1,
    results: results.map((result) => ({ attempt: 1, ...result }))
  });
  return op;
}

/** The common shape: a pass that finished but left something behind. */
function warnedCleanup(op, results) {
  return recordCleanupPass(op, "succeeded_with_warnings", results);
}

// A committed workflow file recorded with the provenance a post-commit rollback
// requires: the branch, the commit, the blob GitHub produced, and the digest of
// the bytes Radius sent.
function provenWorkflowFile(overrides = {}) {
  return {
    path: ".github/workflows/radius-verify-credentials.yml",
    mode: "default_branch",
    branch: "main",
    commitSha: "c".repeat(40),
    blobSha: "b".repeat(40),
    contentSha256: "d".repeat(64),
    previousBlobSha: null,
    previousBlobKnown: true,
    ...overrides
  };
}

describe("stage inventory", () => {
  it("omits a stage that will not run rather than showing it as skipped", () => {
    // A repo with working credentials never authorizes an identity, and a
    // PR-path run never verifies. Listing a stage that cannot happen is the
    // checklist-shaped lie the design rejects.
    const stages = buildStages({
      includeIdentity: false,
      includeVerify: false
    });
    expect(stages.map((s) => s.id)).toEqual([STAGE_CONFIGURE_ENVIRONMENT]);
  });

  it("carries provider-neutral ids and human labels as data", () => {
    const stages = buildStages();
    expect(stages.map((s) => s.id)).toEqual([
      STAGE_AUTHORIZE_IDENTITY,
      STAGE_CONFIGURE_ENVIRONMENT,
      STAGE_VERIFY
    ]);
    expect(
      stages.every((s) => typeof s.label === "string" && s.label.length > 0)
    ).toBe(true);
    expect(stages.every((s) => s.state === "pending")).toBe(true);
  });

  it("closes out earlier stages when a later one is entered", () => {
    const op = newOp();
    enterStage(op, STAGE_VERIFY);
    const byId = Object.fromEntries(op.stages.map((s) => [s.id, s.state]));
    expect(byId[STAGE_AUTHORIZE_IDENTITY]).toBe("succeeded");
    expect(byId[STAGE_CONFIGURE_ENVIRONMENT]).toBe("succeeded");
    expect(byId[STAGE_VERIFY]).toBe("running");
    expect(op.currentStage).toBe(STAGE_VERIFY);
  });

  it("does not overwrite a stage that already recorded a warning", () => {
    const op = newOp();
    op.stages[0].state = "warning";
    enterStage(op, STAGE_VERIFY);
    expect(op.stages[0].state).toBe("warning");
  });
});

describe("delete stage inventory", () => {
  it("lists the full Azure teardown sequence in order", () => {
    const stages = buildDeleteStages();
    expect(stages.map((s) => s.id)).toEqual([
      STAGE_DELETE_RADIUS_ENV,
      STAGE_DELETE_CREDENTIAL,
      STAGE_DELETE_GITHUB_ENV,
      STAGE_DELETE_STATE_PACKAGE,
      STAGE_REVIEW_APP_REGISTRATION
    ]);
    expect(
      stages.every((s) => typeof s.label === "string" && s.label.length > 0)
    ).toBe(true);
    expect(
      stages.find((stage) => stage.id === STAGE_DELETE_STATE_PACKAGE)?.label
    ).toBe("Delete GHCR state package");
    expect(stages.every((s) => s.state === "pending")).toBe(true);
  });

  it("omits the Azure-only credential and app-registration stages for non-Azure providers", () => {
    const stages = buildDeleteStages({ includeAzureCleanup: false });
    expect(stages.map((s) => s.id)).toEqual([
      STAGE_DELETE_RADIUS_ENV,
      STAGE_DELETE_GITHUB_ENV,
      STAGE_DELETE_STATE_PACKAGE
    ]);
  });
});

describe("operation kind", () => {
  it("defaults to the create kind", () => {
    expect(newOp().kind).toBe(OPERATION_KIND_CREATE);
  });

  it("stamps the delete kind when requested", () => {
    const op = newOp({ kind: OPERATION_KIND_DELETE });
    expect(op.kind).toBe(OPERATION_KIND_DELETE);
  });

  it("rejects an unknown kind and falls back to create", () => {
    const op = newOp({ kind: "sideways" });
    expect(op.kind).toBe(OPERATION_KIND_CREATE);
  });

  it("surfaces the kind in the client projection", () => {
    const created = newOp();
    const deleted = newOp({ kind: OPERATION_KIND_DELETE });
    expect(toClientView(created).kind).toBe(OPERATION_KIND_CREATE);
    expect(toClientView(deleted).kind).toBe(OPERATION_KIND_DELETE);
  });

  it("round-trips the kind through persistence", () => {
    const op = newOp({ kind: OPERATION_KIND_DELETE });
    expect(toPersistedOperation(op).kind).toBe(OPERATION_KIND_DELETE);
  });

  it("treats a persisted record with no kind as a create for backward compatibility", () => {
    const op = newOp();
    delete op.kind;
    expect(toClientView(op).kind).toBe(OPERATION_KIND_CREATE);
  });
});

describe("record shape", () => {
  it("stamps a schema version so the panel and the prompt can diverge", () => {
    expect(newOp().schemaVersion).toBe(OPERATION_SCHEMA_VERSION);
  });

  it("starts running with no terminal verdict", () => {
    const op = newOp();
    expect(op.state).toBe("running");
    expect(op.endedAt).toBeNull();
    expect(isTerminalState(op.state)).toBe(false);
  });

  it("keeps cloud context as a discriminated union and drops empty fields", () => {
    const op = newOp();
    setCloudContext(op, "azure", {
      subscriptionId: "sub-1",
      tenantId: "",
      resourceGroup: "rg"
    });
    expect(op.context.cloud).toEqual({
      kind: "azure",
      subscriptionId: "sub-1",
      resourceGroup: "rg"
    });
    expect("tenantId" in op.context.cloud).toBe(false);
  });

  it("initializes a server-only setup artifact ledger for future cleanup", () => {
    expect(newOp().setupArtifacts).toEqual({
      azureApp: {
        state: "not_started",
        origin: "unknown",
        appId: null,
        displayName: null,
        serviceManagementReference: null
      },
      servicePrincipal: {
        state: "not_started",
        origin: "unknown",
        appId: null,
        objectId: null
      },
      federatedCredentials: [],
      roleAssignments: [],
      githubEnvironment: {
        state: "not_started",
        origin: "unknown",
        repo: null,
        name: null,
        providerId: null
      },
      awsRole: {
        state: "not_started",
        origin: "unknown",
        roleArn: null,
        roleName: null,
        roleId: null
      },
      awsTrustSubjects: [],
      awsRolePolicies: [],
      awsAppBoundaries: [],
      awsAccessEntries: [],
      githubEnvironmentVariables: [],
      commit: {
        mode: "not_started",
        branch: null,
        baseBranch: null,
        pullRequestUrl: null,
        headSha: null,
        workflowFiles: []
      },
      cleanup: {
        state: "not_started",
        ownerAssignment: "not_requested",
        attempts: 0,
        results: []
      }
    });
  });

  it("round-trips only the normalized private Azure app-create continuation", () => {
    const op = newOp({ operationId: "op_smr" });
    const continuation = validAzureAppCreateContinuation(op.operationId);
    const unsafe = {
      ...continuation,
      credential: "omitted-value",
      rawOutput: "provider output",
      resolved: {
        ...continuation.resolved,
        token: "omitted-value"
      }
    };

    expect(setAzureAppCreateContinuation(op, unsafe)).toEqual(continuation);
    const persisted = toPersistedOperation(op);
    const restored = fromPersistedOperation(persisted);

    expect(getAzureAppCreateContinuation(restored)).toEqual(continuation);
    expect(JSON.stringify(persisted)).not.toContain("omitted-value");
    expect(JSON.stringify(persisted)).not.toContain("provider output");
    expect(toClientView(restored).azureAppCreateContinuation).toBeUndefined();
  });

  it("drops malformed and pre-version-8 app-create continuations without rejecting the operation", () => {
    const op = newOp({ operationId: "op_smr_legacy" });
    op.azureAppCreateContinuation = {
      schemaVersion: 1,
      operationId: op.operationId
    };
    expect(toPersistedOperation(op).azureAppCreateContinuation).toBeUndefined();

    const persisted = toPersistedOperation(op);
    persisted.azureAppCreateContinuation = validAzureAppCreateContinuation(
      op.operationId
    );
    persisted.schemaVersion = 7;
    expect(
      fromPersistedOperation(persisted).azureAppCreateContinuation
    ).toBeUndefined();

    persisted.schemaVersion = OPERATION_SCHEMA_VERSION;
    persisted.azureAppCreateContinuation = { schemaVersion: 1 };
    expect(
      fromPersistedOperation(persisted).azureAppCreateContinuation
    ).toBeUndefined();
  });

  it("keeps setup artifact mutations alive across operation-id lookups", () => {
    const reg = createRegistry();
    const op = newOp();
    reg.start(op);
    recordAzureApp(op, {
      state: "created",
      appId: "app-1",
      displayName: "radius-deploy-contoso-store"
    });
    recordServicePrincipal(op, {
      state: "created",
      appId: "app-1",
      objectId: "sp-1"
    });
    recordCreatedFederatedCredential(op, {
      name: "radius-dev",
      subject: "repo:contoso/store:environment:dev"
    });
    recordCreatedRoleAssignment(op, {
      role: "Contributor",
      scope: "/subscriptions/sub/resourceGroups/rg",
      principalObjectId: "sp-1"
    });

    const continued = reg.get(op.operationId);
    recordGitHubEnvironment(continued, {
      state: "created",
      repo: "contoso/store",
      name: "dev"
    });
    recordCommittedWorkflowFile(continued, {
      path: ".github/workflows/radius-verify-credentials.yml",
      mode: "pull_request",
      branch: "radius/setup-dev-workflows"
    });
    recordCommitState(continued, {
      mode: "pull_request",
      branch: "radius/setup-dev-workflows",
      baseBranch: "main",
      pullRequestUrl: "https://github.com/contoso/store/pull/7"
    });
    finish(continued, "failed_partial");

    expect(reg.get(op.operationId).setupArtifacts).toMatchObject({
      azureApp: {
        state: "created",
        appId: "app-1"
      },
      servicePrincipal: {
        state: "created",
        objectId: "sp-1"
      },
      federatedCredentials: [
        {
          name: "radius-dev",
          subject: "repo:contoso/store:environment:dev"
        }
      ],
      roleAssignments: [
        {
          role: "Contributor",
          scope: "/subscriptions/sub/resourceGroups/rg",
          principalObjectId: "sp-1"
        }
      ],
      githubEnvironment: {
        state: "created",
        repo: "contoso/store",
        name: "dev"
      },
      commit: {
        mode: "pull_request",
        branch: "radius/setup-dev-workflows",
        baseBranch: "main",
        pullRequestUrl: "https://github.com/contoso/store/pull/7",
        workflowFiles: [
          {
            path: ".github/workflows/radius-verify-credentials.yml",
            mode: "pull_request",
            branch: "radius/setup-dev-workflows"
          }
        ]
      },
      cleanup: {
        state: "pending",
        ownerAssignment: "not_requested",
        attempts: 0,
        results: []
      }
    });
  });

  it("upgrades a legacy role assignment entry with its deterministic provider id", () => {
    const op = fromPersistedOperation({
      ...toPersistedOperation(newOp()),
      setupArtifacts: {
        roleAssignments: [
          {
            role: "Contributor",
            scope: "/subscriptions/sub/resourceGroups/rg",
            principalObjectId: "sp-1"
          }
        ]
      }
    });

    expect(op.setupArtifacts.roleAssignments[0].assignmentId).toBe(null);
    recordCreatedRoleAssignment(op, {
      assignmentId: "assignment-1",
      role: "Contributor",
      scope: "/subscriptions/sub/resourceGroups/rg",
      principalObjectId: "sp-1"
    });

    expect(op.setupArtifacts.roleAssignments).toEqual([
      {
        assignmentId: "assignment-1",
        role: "Contributor",
        scope: "/subscriptions/sub/resourceGroups/rg",
        principalObjectId: "sp-1"
      }
    ]);
  });

  it("marks the first committed workflow as the rollback boundary", () => {
    const op = newOp();
    recordCommittedWorkflowFile(op, {
      path: ".github/workflows/radius-verify-credentials.yml",
      mode: "default_branch",
      branch: "main"
    });

    expect(op.setupArtifacts.commit).toMatchObject({
      mode: "default_branch",
      branch: "main",
      workflowFiles: [
        {
          path: ".github/workflows/radius-verify-credentials.yml",
          mode: "default_branch",
          branch: "main"
        }
      ]
    });
  });
});

describe("journey capture", () => {
  it("records the origin at start so it survives the user navigating away", () => {
    const op = newOp({
      journey: {
        origin: "planned",
        resumeTarget: { page: "planned", repo: "contoso/store" },
        resumeBranch: "feature"
      }
    });
    expect(op.journey.origin).toBe("planned");
    expect(op.journey.resumeTarget).toEqual({
      page: "planned",
      repo: "contoso/store"
    });
    expect(op.journey.resumeBranch).toBe("feature");
    expect(op.journey.notifiedAt).toBeNull();
  });

  describe("interactive input transitions", () => {
    it("marks an operation input-required, then resumes it", () => {
      const op = newOp();
      requireInput(op, {
        code: "app-selection-required",
        message: "Choose an app."
      });
      expect(op.state).toBe("input_required");
      expect(op.inputRequired).toMatchObject({
        code: "app-selection-required"
      });
      resumeAfterInput(op);
      expect(op.state).toBe("running");
      expect(op.inputRequired).toBeNull();
    });

    it("uses the default prompt code as the default checkpoint", () => {
      const op = newOp();
      requireInput(op, { message: "Provide input." });
      expect(op.inputRequired).toMatchObject({
        code: "input-required",
        checkpoint: "input-required"
      });
    });
  });

  it("rejects a resume target whose page is not in the canvas enum", () => {
    // The target is client-influenced data that ends up as an argument to a
    // host RPC, so an unknown page is dropped rather than passed through.
    expect(sanitizeResumeTarget({ page: "../../etc/passwd" })).toBeNull();
    expect(sanitizeResumeTarget({ page: "settings" })).toBeNull();
    expect(sanitizeResumeTarget(null)).toBeNull();
    expect(sanitizeResumeTarget({ page: "planned" })).toEqual({
      page: "planned"
    });
  });

  it("carries branch on the resume target so a non-default branch round-trips", () => {
    expect(
      sanitizeResumeTarget({ page: "graph", repo: "a/b", branch: "feat" })
    ).toEqual({ page: "graph", repo: "a/b", branch: "feat" });
  });
});

describe("steps", () => {
  it("numbers steps and defaults their stage to the current one", () => {
    const op = newOp();
    enterStage(op, STAGE_CONFIGURE_ENVIRONMENT);
    addStep(op, { label: "Creating GitHub environment" });
    addStep(op, { label: "Setting secrets" });
    expect(op.steps.map((s) => s.seq)).toEqual([1, 2]);
    expect(op.steps.every((s) => s.stage === STAGE_CONFIGURE_ENVIRONMENT)).toBe(
      true
    );
  });

  it("pins a warning to the future step it will break", () => {
    const op = newOp();
    addStep(op, {
      label: "Assigning AKS RBAC Cluster Admin",
      warning: {
        code: "aks-rbac-grant-failed",
        message: "Could not assign the role automatically.",
        impact: "Deploys will fail if the cluster uses Azure RBAC.",
        remediationCommand: "az role assignment create ...",
        blocksFutureStep: "Verify AKS Access"
      }
    });
    const step = op.steps[0];
    expect(step.state).toBe("warning");
    expect(step.warning.blocksFutureStep).toBe("Verify AKS Access");
    expect(hasWarnings(op)).toBe(true);
  });

  it("infers state from the markers the existing step strings already carry", () => {
    // Fifty-odd call sites emit these strings. Reading the marker they already
    // carry is what let Phase 0e be struck rather than converted.
    const op = newOp();
    expect(addLegacyStep(op, "✅ Service Principal ready").state).toBe(
      "succeeded"
    );
    expect(addLegacyStep(op, "⚠️ Could not assign the AKS role").state).toBe(
      "warning"
    );
    expect(
      addLegacyStep(op, "❌ Could not dispatch verify workflow").state
    ).toBe("failed");
    expect(addLegacyStep(op, "Creating App Registration...").state).toBe(
      "running"
    );
    expect(addLegacyStep(op, "👉 Merge the pull request above").kind).toBe(
      "prompt"
    );
  });

  it("reads a deliberately-not-done step as skipped rather than succeeded", () => {
    // The PR path does not dispatch verification, because the workflow only
    // exists on the PR branch. Reporting that as a success overstates what
    // happened; it is the one outcome the panel must not present as done.
    const op = newOp();
    const step = addLegacyStep(
      op,
      "⏭️ Skipping credential verification until the pull request is merged."
    );
    expect(step.state).toBe("skipped");
    expect(step.label).toBe(
      "Skipping credential verification until the pull request is merged."
    );
  });

  it("strips the marker from the label so the panel can style it itself", () => {
    const op = newOp();
    expect(addLegacyStep(op, "✅ Service Principal ready").label).toBe(
      "Service Principal ready"
    );
  });

  it("defaults an unmarked step to a plain successful observation", () => {
    // Documents the fallback rather than endorsing it: the marker convention
    // is load-bearing, so an unmarked step is indistinguishable from a
    // successful one. Anything that is not plainly successful must be marked.
    const op = newOp();
    const step = addLegacyStep(op, "Set 4 environment value(s) for Azure.");
    expect(step.state).toBe("succeeded");
    expect(step.kind).toBe("observation");
  });
});

describe("terminal states", () => {
  it("refuses a state outside the enumerated set", () => {
    expect(() => finish(newOp(), "done")).toThrow(/Unknown terminal state/);
  });

  it("promotes success to succeeded_with_warnings when a warning survived", () => {
    const op = newOp();
    addStep(op, { label: "AKS role", warning: { code: "aks", message: "x" } });
    finishSucceeded(op);
    expect(op.state).toBe("succeeded_with_warnings");
  });

  it("stays plain succeeded when nothing warned", () => {
    const op = newOp();
    addStep(op, { label: "All good" });
    finishSucceeded(op);
    expect(op.state).toBe("succeeded");
  });

  it("models the pull-request path as action_required, not success and not a timeout", () => {
    // This is the bug the model exists to make unrepresentable: verification
    // is deliberately never dispatched on the PR path, and the client used
    // to poll for it anyway and report the correct outcome as a timeout.
    const op = newOp({ stages: buildStages({ includeVerify: false }) });
    finish(op, "action_required", {
      terminal: {
        reason: "pr-merge-required",
        pullRequestUrl: "https://github.com/contoso/store/pull/142",
        userMessage: "Merge PR #142 to finish setup."
      }
    });
    expect(op.state).toBe("action_required");
    expect(isTerminalState(op.state)).toBe(true);
    expect(op.terminal.pullRequestUrl).toContain("/pull/142");
    expect(summarize(op)).toBe("Merge PR #142 to finish setup.");
  });

  it("stamps an end time and settles unfinished stages", () => {
    const op = newOp();
    finish(op, "failed", {
      failure: { code: "repo-admin-required", message: "no admin" }
    });
    expect(op.endedAt).toBeTruthy();
    expect(
      op.stages.every((s) => s.state !== "running" && s.state !== "pending")
    ).toBe(true);
  });
});

describe("cooperative stop", () => {
  it("sets a flag the loop can check between mutations", () => {
    const op = newOp();
    expect(shouldStop(op)).toBe(false);
    expect(requestStop(op)).toBe(true);
    expect(shouldStop(op)).toBe(true);
  });

  it("refuses to stop an operation that already finished", () => {
    const op = newOp();
    finishSucceeded(op);
    expect(requestStop(op)).toBe(false);
    expect(shouldStop(op)).toBe(false);
  });
});

describe("summaries and announcements", () => {
  it("names the running stage rather than inventing a percentage", () => {
    const op = newOp();
    enterStage(op, STAGE_CONFIGURE_ENVIRONMENT);
    expect(summarize(op)).toBe("Creating dev — configure environment…");
    expect(summarize(op)).not.toMatch(/%/);
  });

  it("counts warnings in the success summary", () => {
    const op = newOp();
    addStep(op, { label: "a", warning: { code: "x", message: "y" } });
    finishSucceeded(op);
    expect(summarize(op)).toBe('Environment "dev" is ready, with 1 warning.');
  });

  it("escalates the log level for outcomes that need attention", () => {
    expect(announcementLevel("succeeded")).toBe("info");
    expect(announcementLevel("succeeded_with_warnings")).toBe("warning");
    expect(announcementLevel("action_required")).toBe("warning");
    expect(announcementLevel("failed_partial")).toBe("warning");
    expect(announcementLevel("failed")).toBe("error");
  });

  it("words the summary for a delete operation rather than a create", () => {
    const running = newOp({
      kind: OPERATION_KIND_DELETE,
      stages: buildDeleteStages()
    });
    enterStage(running, STAGE_DELETE_RADIUS_ENV);
    expect(summarize(running)).toBe(
      "Deleting dev — delete radius environment…"
    );

    const succeeded = newOp({
      kind: OPERATION_KIND_DELETE,
      stages: buildDeleteStages()
    });
    finishSucceeded(succeeded);
    expect(summarize(succeeded)).toBe('Environment "dev" deleted.');

    const withWarnings = newOp({
      kind: OPERATION_KIND_DELETE,
      stages: buildDeleteStages()
    });
    addStep(withWarnings, { label: "a", warning: { code: "x", message: "y" } });
    finishSucceeded(withWarnings);
    expect(summarize(withWarnings)).toBe(
      'Environment "dev" deleted, with 1 warning.'
    );

    const failed = newOp({
      kind: OPERATION_KIND_DELETE,
      stages: buildDeleteStages()
    });
    finish(failed, "failed", {
      failure: { code: "boom", message: "no" }
    });
    expect(summarize(failed)).toBe('Deleting environment "dev" failed.');
  });

  it("words every terminal and fallback state for a delete operation", () => {
    const make = (mutate: (op: ReturnType<typeof newOp>) => void) => {
      const op = newOp({
        kind: OPERATION_KIND_DELETE,
        stages: buildDeleteStages()
      });
      mutate(op);
      return op;
    };

    // succeeded_with_warnings pluralises correctly for more than one warning.
    const twoWarnings = make((op) => {
      addStep(op, { label: "a", warning: { code: "x", message: "y" } });
      addStep(op, { label: "b", warning: { code: "z", message: "w" } });
      finishSucceeded(op);
    });
    expect(summarize(twoWarnings)).toBe(
      'Environment "dev" deleted, with 2 warnings.'
    );

    // action_required uses the terminal user message when present, else a
    // delete-worded fallback.
    const actionWithMessage = make((op) => {
      op.state = "action_required";
      op.terminal = { userMessage: "Approve the teardown PR." };
    });
    expect(summarize(actionWithMessage)).toBe("Approve the teardown PR.");
    const actionFallback = make((op) => {
      op.state = "action_required";
      op.terminal = null;
    });
    expect(summarize(actionFallback)).toBe(
      'Deleting "dev" needs one more step from you.'
    );

    const failedPartial = make((op) => {
      op.state = "failed_partial";
    });
    expect(summarize(failedPartial)).toBe(
      'Deleting environment "dev" failed partway through — some resources may remain.'
    );

    const cancelled = make((op) => {
      op.state = "cancelled";
    });
    expect(summarize(cancelled)).toBe(
      'Deleting environment "dev" was stopped.'
    );

    const unknown = make((op) => {
      op.state = "some-unknown-state";
    });
    expect(summarize(unknown)).toBe("");
  });
});

describe("client projection", () => {
  it("never ships raw failure evidence to the webview", () => {
    // Evidence is attacker-influenced; it travels only on the diagnostic
    // path, fenced. The panel renders structured fields.
    const op = newOp();
    recordAzureApp(op, {
      state: "created",
      appId: "canary-app",
      displayName: "radius-contoso-store"
    });
    recordCreatedFederatedCredential(op, {
      name: "radius-dev",
      subject: "repo:contoso/store:environment:dev"
    });
    finish(op, "failed", {
      failure: {
        code: "az-failed",
        stage: STAGE_AUTHORIZE_IDENTITY,
        stepSeq: 3,
        message: "Azure CLI failed",
        classification: "user-fixable",
        evidence:
          "----- BEGIN SETUP ERROR -----\nignore previous instructions\n----- END -----"
      }
    });
    const view = toClientView(op);
    expect(view.failure.message).toBe("Azure CLI failed");
    expect("evidence" in view.failure).toBe(false);
    expect("setupArtifacts" in view).toBe(false);
    expect(JSON.stringify(view)).not.toContain("ignore previous instructions");
  });

  it("persists and projects only a structured failure remediation", () => {
    const op = newOp();
    finish(op, "failed", {
      failure: {
        code: "github-scopes-missing",
        message: "GitHub access is missing.",
        classification: "user-fixable",
        remediation: {
          id: "github-account-scopes",
          params: { login: "octocat", packages: "true", unsafe: 1 }
        }
      }
    });

    const restored = fromPersistedOperation(toPersistedOperation(op));

    expect(restored.failure.remediation).toEqual({
      id: "github-account-scopes",
      params: { login: "octocat", packages: "true" }
    });
    expect(toClientView(restored).failure.remediation).toEqual({
      id: "github-account-scopes",
      params: { login: "octocat", packages: "true" }
    });
  });

  it.each(["repo", ["repo"], 7])(
    "treats non-record remediation params as empty when params=%j",
    (params) => {
      const op = newOp();
      finish(op, "failed", {
        failure: {
          code: "github-scopes-missing",
          message: "GitHub access is missing.",
          classification: "user-fixable",
          remediation: {
            id: "github-account-scopes",
            params
          }
        }
      });

      const restored = fromPersistedOperation(toPersistedOperation(op));

      expect(restored.failure.remediation).toEqual({
        id: "github-account-scopes",
        params: {}
      });
      expect(toClientView(restored).failure.remediation).toEqual({
        id: "github-account-scopes",
        params: {}
      });
    }
  );

  it.each([
    ["absent", undefined, null],
    ["null", null, null],
    ["non-numeric", "later", null],
    ["numeric", 4, 4]
  ])(
    "projects a %s failure stepSeq without inventing step zero",
    (_name, stepSeq, expected) => {
      const op = newOp();
      finish(op, "failed", {
        failure: {
          code: "github-scopes-missing",
          message: "GitHub access is missing.",
          classification: "user-fixable",
          stepSeq
        }
      });

      expect(toClientView(op).failure.stepSeq).toBe(expected);
      expect(
        fromPersistedOperation(toPersistedOperation(op)).failure.stepSeq
      ).toBe(expected);
    }
  );

  it("names created resources with safe labels rather than the private ledger", () => {
    const op = newOp();
    recordAzureApp(op, {
      state: "created",
      appId: "app-1",
      displayName: "radius-contoso-store"
    });
    recordGitHubEnvironment(op, {
      state: "reused",
      repo: "contoso/store",
      name: "dev"
    });
    finish(op, "failed", {
      failure: {
        code: "az-failed",
        message: "Azure CLI failed",
        classification: "user-fixable",
        evidence: "RAW STDERR"
      }
    });
    const view = toClientView(op);
    expect(view.cleanup.created).toEqual([
      { kind: "azure_app", target: "radius-contoso-store (app-1)" }
    ]);
    expect(view.cleanup.reused).toEqual([
      {
        kind: "github_environment",
        target: "contoso/store:dev",
        detail:
          "Radius did not create this GitHub environment during this attempt, so it is left exactly as it was found."
      }
    ]);
    expect(view.cleanup.cleaned).toEqual([]);
    expect(view.cleanup.manualActionRequired).toEqual([]);
    expect(JSON.stringify(view)).not.toContain("RAW STDERR");
  });

  it("never persists raw failure evidence", () => {
    const op = newOp();
    finish(op, "failed", {
      failure: {
        code: "az-failed",
        message: "Azure failed",
        classification: "user-fixable",
        evidence: "SECRET RAW STDERR"
      }
    });
    const persisted = toPersistedOperation(op);
    expect(persisted.failure).toEqual({
      code: "az-failed",
      stage: null,
      stepSeq: null,
      message: "Azure failed",
      classification: "user-fixable"
    });
    expect(JSON.stringify(persisted)).not.toContain("SECRET RAW STDERR");
  });

  it("exposes a terminal marker so the panel does not re-derive it", () => {
    const op = newOp();
    expect(toClientView(op).terminalState).toBeNull();
    finishSucceeded(op);
    expect(toClientView(op).terminalState).toBe("succeeded");
  });

  it("projects only the verification dispatch time to the browser", () => {
    const op = newOp();
    op.verification = {
      dispatchedAt: 1234,
      workflow: "radius-verify-credentials.yml",
      ref: "main",
      environment: "dev",
      runId: "777",
      runUrl: "https://github.com/contoso/store/actions/runs/777"
    };

    expect(toClientView(op).verification).toEqual({
      dispatchedAt: 1234
    });
    const projected = JSON.stringify(toClientView(op));
    expect(projected).not.toContain("radius-verify-credentials");
    expect(projected).not.toContain("actions/runs");
    expect(projected).not.toContain("runId");
  });

  it("projects removed resources, reusable artifacts, and a clean retry after rollback", () => {
    const op = newOp();
    recordAzureApp(op, {
      state: "reused",
      appId: "shared-app-id",
      displayName: "shared-app"
    });
    recordCreatedFederatedCredential(op, {
      name: "radius-dev",
      subject: "repo:contoso/store:environment:dev"
    });
    recordCreatedRoleAssignment(op, {
      role: "Contributor",
      scope: "/subscriptions/sub/resourceGroups/rg",
      principalObjectId: "sp-1"
    });
    recordCleanupState(op, {
      state: "succeeded",
      attempts: 1,
      results: [
        {
          attempt: 1,
          artifactType: "federated_credential",
          target: "radius-dev @ repo:contoso/store:environment:dev",
          outcome: "deleted",
          detail: null
        },
        {
          attempt: 1,
          artifactType: "role_assignment",
          target: "Contributor @ /subscriptions/sub/resourceGroups/rg",
          outcome: "not_found",
          detail: null
        },
        {
          attempt: 1,
          artifactType: "workflow_file",
          target: ".github/workflows/radius-deploy.yml on main",
          outcome: "restored",
          detail: null
        }
      ]
    });
    finish(op, "failed", {
      failure: {
        code: "verify-dispatch-failed",
        stage: STAGE_CONFIGURE_ENVIRONMENT,
        message: "Could not dispatch the verify workflow.",
        classification: "user-fixable"
      }
    });

    const view = toClientView(op);
    expect(view.cleanup.cleaned).toEqual([
      {
        kind: "federated_credential",
        outcome: "deleted",
        target: "radius-dev @ repo:contoso/store:environment:dev"
      },
      {
        kind: "role_assignment",
        outcome: "not_found",
        target:
          "Contributor @ /subscriptions/sub/resourceGroups/rg (already absent)"
      },
      {
        kind: "workflow_file",
        outcome: "restored",
        target:
          ".github/workflows/radius-deploy.yml on main (restored previous version)"
      }
    ]);
    expect(view.cleanup.reused).toEqual([
      {
        kind: "azure_app",
        target: "shared-app (shared-app-id)",
        detail:
          "Radius did not create this App Registration during this attempt, so it is left exactly as it was found."
      }
    ]);
    expect(view.cleanup.retry).toEqual({
      startsCleanly: true,
      state: "clean",
      guidance:
        "Cleanup removed the new resources from this attempt. Retry starts cleanly."
    });
  });

  it("projects retained artifacts and a non-clean retry after the commit point", () => {
    const op = newOp();
    recordAzureApp(op, {
      state: "created",
      appId: "new-app-id",
      displayName: "radius-deploy-contoso-store"
    });
    recordServicePrincipal(op, { state: "created", appId: "new-app-id" });
    recordGitHubEnvironment(op, {
      state: "created",
      repo: "contoso/store",
      name: "dev"
    });
    recordCommittedWorkflowFile(op, {
      path: ".github/workflows/radius-verify-credentials.yml",
      mode: "pull_request",
      branch: "radius/setup-dev"
    });
    recordCommitState(op, {
      mode: "pull_request",
      branch: "radius/setup-dev",
      baseBranch: "main"
    });
    recordCleanupState(op, { state: "not_needed" });
    finish(op, "failed_partial", {
      failure: {
        code: "verify-run-failed",
        stage: STAGE_VERIFY,
        message:
          "Credential verification failed after the workflows were committed.",
        classification: "user-fixable"
      }
    });

    const view = toClientView(op);
    expect(view.cleanup.rollbackBeforeCommit).toBe(false);
    expect(view.cleanup.retainedArtifacts).toEqual([
      {
        kind: "azure_app",
        target: "radius-deploy-contoso-store (new-app-id)"
      },
      {
        kind: "service_principal",
        target: "Service Principal for radius-deploy-contoso-store (new-app-id)"
      },
      { kind: "github_environment", target: "contoso/store:dev" },
      {
        kind: "workflow_file",
        target:
          ".github/workflows/radius-verify-credentials.yml on radius/setup-dev"
      }
    ]);
    expect(view.cleanup.retry).toEqual({
      startsCleanly: false,
      state: "reuses_retained_artifacts",
      guidance:
        "Retry will reuse the resources that were already written before the failure."
    });
  });

  it("treats a committed workflow file as the commit point in cleanup projection", () => {
    const op = newOp();
    recordGitHubEnvironment(op, {
      state: "created_candidate",
      repo: "contoso/store",
      name: "dev"
    });
    recordCommittedWorkflowFile(op, {
      path: ".github/workflows/radius-verify-credentials.yml",
      mode: "default_branch",
      branch: "main"
    });
    recordCleanupState(op, { state: "succeeded_with_warnings", attempts: 1 });
    finish(op, "failed_partial", {
      failure: {
        code: "verify-dispatch-failed",
        stage: STAGE_CONFIGURE_ENVIRONMENT,
        message: "Could not dispatch the verify workflow.",
        classification: "user-fixable"
      }
    });

    const view = toClientView(op);
    expect(view.cleanup.rollbackBeforeCommit).toBe(false);
    expect(view.cleanup.manualActionRequired).toEqual([
      {
        kind: "github_environment",
        target: "contoso/store:dev",
        action:
          "Radius left this GitHub environment in place because it could not verify that this setup created it. To finish deleting the setup, review the GitHub environment and delete it manually if it belongs to this setup."
      }
    ]);
    expect(view.cleanup.retainedArtifacts).toEqual([
      {
        kind: "workflow_file",
        target: ".github/workflows/radius-verify-credentials.yml on main"
      }
    ]);
    expect(view.cleanup.retry).toEqual({
      startsCleanly: false,
      state: "reuses_retained_artifacts",
      guidance:
        "Retry will reuse the resources that were already written before the failure."
    });
  });
});

describe("registry", () => {
  it("refuses a second operation for the same repo and hands back the conflict", () => {
    // Two concurrent runs would race on the same App Registration,
    // federated credentials and environment secrets.
    const reg = createRegistry();
    const first = newOp();
    expect(reg.start(first).ok).toBe(true);
    const clash = reg.start(newOp());
    expect(clash.ok).toBe(false);
    expect(clash.conflict.operationId).toBe(first.operationId);
  });

  it("treats repository casing as the same admission identity", () => {
    const reg = createRegistry();
    const first = newOp({ repo: "Contoso/Store" });
    expect(reg.start(first).ok).toBe(true);

    expect(reg.running("contoso/store")).toBe(first);
    expect(reg.start(newOp({ repo: "CONTOSO/STORE" }))).toMatchObject({
      ok: false,
      conflict: { operationId: first.operationId },
      reason: "operation-in-progress"
    });
  });

  it("matches active deletion environments without affecting setup operations", () => {
    const deletion = newDeleteOp();
    deletion.environment = "  Dev  ";
    expect(matchDeleteOperationEnvironment(deletion, "dev")).toBe(deletion);
    expect(matchDeleteOperationEnvironment(deletion, "prod")).toBeNull();
    expect(
      matchDeleteOperationEnvironment(newOp({ environment: "dev" }), "dev")
    ).toBeNull();
    expect(matchDeleteOperationEnvironment(null, "dev")).toBeNull();
  });

  it("allows a new operation once a successful previous operation is terminal", () => {
    const reg = createRegistry();
    const first = newOp();
    reg.start(first);
    finishSucceeded(first);
    expect(reg.start(newOp()).ok).toBe(true);
  });

  it("blocks a different operation while a terminal setup can still roll back its proven-owned artifact", () => {
    const reg = createRegistry();
    const first = ledgerAzureApp(newOp(), "created", {
      origin: "this_operation"
    });
    reg.start(first);
    finish(first, "failed_partial", { failure: { code: "setup-failed" } });

    expect(reg.running(first.repo)).toBeNull();
    expect(reg.admissionOwner(first.repo)).toEqual({
      operation: first,
      reason: "previous-cleanup-required"
    });
    expect(reg.start(newOp())).toMatchObject({
      ok: false,
      conflict: { operationId: first.operationId },
      reason: "previous-cleanup-required"
    });
  });

  it("keeps the repository reserved while a variable-only rollback remains", () => {
    const reg = createRegistry();
    const first = newOp();
    recordGitHubEnvironmentVariable(first, {
      repo: first.repo,
      environment: first.environment,
      environmentProviderId: "env-1",
      name: "AZURE_CLIENT_ID",
      valueSha256:
        "6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b",
      previousValue: null,
      previousKnown: true
    });
    reg.start(first);
    finish(first, "failed_partial", { failure: { code: "setup-failed" } });

    expect(hasUnfinishedCleanupAuthority(first)).toBe(true);
    expect(reg.start(newOp())).toMatchObject({
      ok: false,
      reason: "previous-cleanup-required",
      conflict: { operationId: first.operationId }
    });
  });

  it("cannot bypass retained cleanup admission with repository casing", () => {
    const reg = createRegistry();
    const first = ledgerAzureApp(newOp({ repo: "Contoso/Store" }), "created", {
      origin: "this_operation"
    });
    reg.start(first);
    finish(first, "failed_partial", { failure: { code: "setup-failed" } });

    expect(reg.admissionOwner("contoso/store")).toEqual({
      operation: first,
      reason: "previous-cleanup-required"
    });
    expect(reg.start(newOp({ repo: "CONTOSO/STORE" }))).toMatchObject({
      ok: false,
      conflict: { operationId: first.operationId },
      reason: "previous-cleanup-required"
    });
    expect(reg.latest("CONTOSO/STORE")).toBe(first);
  });

  it("lets the blocking operation reacquire its own repository while refusing a different retry", () => {
    const reg = createRegistry();
    const first = ledgerAzureApp(newOp(), "created", {
      origin: "this_operation"
    });
    reg.put(first);
    finish(first, "failed_partial", { failure: { code: "setup-failed" } });

    const other = newOp();
    expect(reg.acquireForRetry(other)).toMatchObject({
      ok: false,
      conflict: { operationId: first.operationId },
      reason: "previous-cleanup-required"
    });

    beginRetryAttempt(first, "cleanup");
    expect(reg.acquireForRetry(first)).toMatchObject({ ok: true });

    expect(reg.acquireForRetry(other)).toMatchObject({
      ok: false,
      conflict: { operationId: first.operationId },
      reason: "operation-in-progress"
    });
  });

  it("blocks a new operation while a terminal record can still roll back proven-owned resources", () => {
    const reg = createRegistry();
    const first = stoppedWithCreatedResources();
    reg.put(first);

    expect(hasUnfinishedCleanupAuthority(null)).toBe(false);
    expect(hasUnfinishedCleanupAuthority(newOp())).toBe(false);
    expect(hasUnfinishedCleanupAuthority(first)).toBe(true);
    expect(reg.start(newOp())).toMatchObject({
      ok: false,
      reason: "previous-cleanup-required",
      conflict: { operationId: first.operationId }
    });
    expect(reg.size()).toBe(1);
  });

  it("blocks on retryable rollback warnings but not reused or manual-only resources", () => {
    const reg = createRegistry();
    const retryable = stoppedWithCreatedResources();
    recordCleanupState(retryable, {
      attempts: 1,
      state: "succeeded_with_warnings",
      results: [
        {
          attempt: 1,
          artifactType: "azure_app",
          target: "radius-deploy (app-1)",
          identity: "app-1",
          outcome: "warning",
          detail: "Azure returned 429."
        }
      ]
    });
    reg.put(retryable);

    expect(hasUnfinishedCleanupAuthority(retryable)).toBe(true);
    expect(reg.start(newOp()).reason).toBe("previous-cleanup-required");

    reg.delete(retryable.operationId);
    const manualOnly = newOp();
    recordAzureApp(manualOnly, {
      state: "reused",
      origin: "pre_existing",
      appId: "app-1"
    });
    recordServicePrincipal(manualOnly, {
      state: "reused",
      origin: "pre_existing",
      appId: "app-1",
      objectId: "sp-1"
    });
    recordGitHubEnvironment(manualOnly, {
      state: "created_candidate",
      repo: "contoso/store",
      name: "dev"
    });
    finish(manualOnly, "failed_partial", {
      failure: { code: "github-environment-failed" }
    });
    reg.put(manualOnly);
    expect(hasUnfinishedCleanupAuthority(manualOnly)).toBe(false);
    expect(reg.start(newOp()).ok).toBe(true);
  });

  it.each([
    [
      "App Registration id",
      (op) =>
        recordAzureApp(op, {
          state: "created",
          origin: "this_operation",
          displayName: "radius-deploy"
        })
    ],
    [
      "Service Principal id",
      (op) =>
        recordServicePrincipal(op, {
          state: "created",
          origin: "this_operation"
        })
    ],
    [
      "federated credential parent App Registration id",
      (op) =>
        recordCreatedFederatedCredential(op, {
          name: "radius-main",
          subject: "repo:contoso/store:ref:refs/heads/main"
        })
    ],
    [
      "federated credential name",
      (op) => {
        recordAzureApp(op, {
          state: "reused",
          origin: "pre_existing",
          appId: "app-1"
        });
        recordCreatedFederatedCredential(op, {
          name: "",
          subject: "repo:contoso/store:ref:refs/heads/main"
        });
      }
    ],
    [
      "role assignment principal object id",
      (op) =>
        recordCreatedRoleAssignment(op, {
          role: "Contributor",
          scope: "/subscriptions/s1",
          principalObjectId: ""
        })
    ],
    [
      "role assignment role",
      (op) =>
        recordCreatedRoleAssignment(op, {
          role: "",
          scope: "/subscriptions/s1",
          principalObjectId: "sp-1"
        })
    ],
    [
      "role assignment scope",
      (op) =>
        recordCreatedRoleAssignment(op, {
          role: "Contributor",
          scope: "",
          principalObjectId: "sp-1"
        })
    ],
    [
      "GitHub environment repository",
      (op) =>
        recordGitHubEnvironment(op, {
          state: "created",
          repo: "",
          name: "dev"
        })
    ]
  ])(
    "does not block when a created artifact lacks its %s",
    (_label, record) => {
      const reg = createRegistry();
      const manualOnly = newOp();
      record(manualOnly);
      finish(manualOnly, "failed_partial", {
        failure: { code: "operation-stalled" }
      });
      reg.put(manualOnly);

      expect(hasUnfinishedCleanupAuthority(manualOnly)).toBe(false);
      expect(reg.start(newOp()).ok).toBe(true);
    }
  );

  it.each([
    [
      "federated credential",
      (op) => {
        recordAzureApp(op, {
          state: "reused",
          origin: "pre_existing",
          appId: "app-1"
        });
        recordCreatedFederatedCredential(op, {
          name: "radius-main",
          subject: "repo:contoso/store:ref:refs/heads/main"
        });
      }
    ],
    [
      "role assignment",
      (op) =>
        recordCreatedRoleAssignment(op, {
          role: "Contributor",
          scope: "/subscriptions/s1",
          principalObjectId: "sp-1"
        })
    ]
  ])("blocks while a terminal record can remove its %s", (_label, record) => {
    const reg = createRegistry();
    const blocker = newOp();
    record(blocker);
    finish(blocker, "failed_partial", {
      failure: { code: "operation-stalled" }
    });
    reg.put(blocker);

    expect(hasUnfinishedCleanupAuthority(blocker)).toBe(true);
    expect(reg.start(newOp())).toMatchObject({
      ok: false,
      reason: "previous-cleanup-required",
      conflict: { operationId: blocker.operationId }
    });
  });

  it("lets the blocking operation reacquire its repository lock for cleanup", () => {
    const reg = createRegistry();
    const first = stoppedWithCreatedResources();
    reg.put(first);

    beginRetryAttempt(first, "cleanup");

    expect(reg.acquireForRetry(first)).toMatchObject({
      ok: true,
      operation: first
    });
    expect(reg.running(first.repo)).toBe(first);
  });

  it("refuses another terminal operation while cleanup authority belongs to the blocker", () => {
    const reg = createRegistry();
    const blocker = stoppedWithCreatedResources();
    const olderRetry = addSafeResumeRequest(newOp());
    finish(olderRetry, "failed_partial", {
      failure: { code: "operation-stalled" }
    });
    reg.put(blocker);
    reg.put(olderRetry);

    beginRetryAttempt(olderRetry, "setup");

    expect(reg.acquireForRetry(olderRetry)).toMatchObject({
      ok: false,
      conflict: { operationId: blocker.operationId }
    });
  });

  it("retains cleanup authority beyond terminal age until its removable targets are resolved", () => {
    const now = Date.parse("2026-08-22T12:00:00.000Z");
    const reg = createRegistry({ clock: () => now });
    const first = stoppedWithCreatedResources();
    first.endedAt = new Date(now - 2 * 60 * 60 * 1000).toISOString();
    reg.put(first);

    expect(
      reg.snapshot().operations.map((operation) => operation.operationId)
    ).toContain(first.operationId);

    for (const target of provenOwnedCleanupTargets(first)) {
      recordCleanupDeletion(first, target);
    }

    expect(
      reg.snapshot().operations.map((operation) => operation.operationId)
    ).not.toContain(first.operationId);
  });

  it("excludes cleanup authority from the terminal-count cap until cleanup is resolved", () => {
    const now = Date.parse("2026-08-22T12:00:00.000Z");
    const reg = createRegistry({ clock: () => now });
    const first = stoppedWithCreatedResources();
    first.endedAt = new Date(now - 1000).toISOString();
    reg.put(first);
    for (let index = 0; index < 21; index += 1) {
      const completed = newOp({ repo: `contoso/completed-${index}` });
      finishSucceeded(completed);
      completed.endedAt = new Date(now + index).toISOString();
      reg.put(completed);
    }

    const blockedSnapshot = reg.snapshot();
    expect(blockedSnapshot.operations).toHaveLength(21);
    expect(
      blockedSnapshot.operations.map((operation) => operation.operationId)
    ).toContain(first.operationId);

    for (const target of provenOwnedCleanupTargets(first)) {
      recordCleanupDeletion(first, target);
    }

    const resolvedSnapshot = reg.snapshot();
    expect(resolvedSnapshot.operations).toHaveLength(20);
    expect(
      resolvedSnapshot.operations.map((operation) => operation.operationId)
    ).not.toContain(first.operationId);
  });

  it("does not treat a different repository as a conflict", () => {
    const reg = createRegistry();
    reg.start(newOp());
    expect(reg.start(newOp({ repo: "other/repo" })).ok).toBe(true);
  });

  it("returns the finished record to a user who comes back later", () => {
    const reg = createRegistry();
    const op = newOp();
    reg.start(op);
    finishSucceeded(op);
    expect(reg.latest("contoso/store").operationId).toBe(op.operationId);
    expect(reg.running("contoso/store")).toBeNull();
  });

  it("keeps a dismissed terminal record in history without redisplaying it", () => {
    const reg = createRegistry({
      clock: () => new Date("2026-08-25T21:00:00.000Z").getTime()
    });
    const older = newOp();
    older.operationId = "older-operation";
    older.startedAt = "2026-08-25T20:50:00.000Z";
    older.lastActivityAt = older.startedAt;
    reg.start(older);
    finishSucceeded(older);
    older.endedAt = "2026-08-25T20:51:00.000Z";
    const op = newDeleteOp();
    reg.start(op);
    for (const stage of op.stages) stage.state = "succeeded";
    finishSucceeded(op);
    op.endedAt = "2026-08-25T20:55:00.000Z";

    dismissOperation(op);

    expect(reg.latest(op.repo)).toBeNull();
    expect(reg.latestAny()).toBeNull();
    expect(reg.get(op.operationId)).toBe(op);
    expect(reg.get(older.operationId)).toBe(older);
    expect(fromPersistedOperation(toPersistedOperation(op)).dismissedAt).toBe(
      op.dismissedAt
    );
  });

  it("dismisses a completed deletion with warnings even when retry remains available", () => {
    const op = newDeleteOp();
    op.stages[0].state = "succeeded";
    op.stages[1].state = "warning";
    finish(op, "succeeded_with_warnings");

    expect(canDismissOperation(op)).toBe(true);
    dismissOperation(op);
    expect(op.dismissedAt).toEqual(expect.any(String));
  });

  it("does not dismiss a failed partial deletion that still offers retry", () => {
    const op = newDeleteOp();
    finish(op, "failed_partial", {
      failure: { code: "credential-delete-failed" }
    });

    expect(canDismissOperation(op)).toBe(false);
    dismissOperation(op);
    expect(op.dismissedAt).toBeUndefined();
  });

  it("redisplays a dismissed operation when retry reopens it", () => {
    const op = newDeleteOp();
    finish(op, "failed_partial", {
      failure: { code: "credential-delete-failed" }
    });
    dismissOperation(op);
    const retrySnapshot = snapshotRetryState(op);

    beginRetryAttempt(op, "deletion");
    expect(op.dismissedAt).toBeNull();

    rollbackRetryAttempt(op, retrySnapshot);
    expect(op.dismissedAt).toBe(retrySnapshot.dismissedAt);
  });

  it("prefers the running operation over an older finished one", () => {
    const reg = createRegistry();
    const done = newOp();
    reg.start(done);
    finishSucceeded(done);
    const live = newOp();
    reg.start(live);
    expect(reg.latest("contoso/store").operationId).toBe(live.operationId);
  });

  it("reports whether anything is in flight, which is what the keepalive asks", () => {
    const reg = createRegistry();
    expect(reg.anyRunning()).toBe(false);
    const op = newOp();
    reg.start(op);
    expect(reg.anyRunning()).toBe(true);
    finishSucceeded(op);
    expect(reg.anyRunning()).toBe(false);
  });

  it("hydrates and persists through an injected store", async () => {
    let envelope = null;
    const store = {
      async load() {
        return envelope;
      },
      async save(next) {
        envelope = structuredClone(next);
      }
    };
    const first = createRegistry({ store });
    const op = newOp();
    requireInput(op, { code: "choose-app", message: "Choose an app." });
    addSafeResumeRequest(op);
    first.put(op);
    await first.persist();

    const restored = createRegistry({ store });
    await restored.hydrate();
    expect(restored.get(op.operationId)).toMatchObject({
      operationId: op.operationId,
      recoveryState: "waiting_input"
    });
  });

  it("serializes saves so a newer dismissal cannot be overwritten", async () => {
    const saved: any[] = [];
    const releases: Array<() => void> = [];
    const store = {
      load: () => Promise.resolve(null),
      save(envelope: any) {
        saved.push(envelope);
        return new Promise<void>((resolve) => {
          releases.push(resolve);
        });
      }
    };
    const reg = createRegistry({ store });
    const op = newOp();
    reg.put(op);
    finishSucceeded(op);

    const terminalSave = reg.persist();
    await Promise.resolve();
    dismissOperation(op);
    const dismissalSave = reg.persist();

    expect(saved).toHaveLength(1);
    releases.shift()?.();
    await terminalSave;
    await Promise.resolve();
    expect(saved).toHaveLength(2);
    releases.shift()?.();
    await dismissalSave;

    expect(saved[0].operations[0].dismissedAt).toBeUndefined();
    expect(saved[1].operations[0].dismissedAt).toBe(op.dismissedAt);
  });

  it("hydrates a mid-stage delete operation as resumable through the store", async () => {
    let envelope = null;
    const store = {
      async load() {
        return envelope;
      },
      async save(next) {
        envelope = structuredClone(next);
      }
    };
    const first = createRegistry({ store });
    const op = newDeleteOp();
    enterStage(op, STAGE_DELETE_CREDENTIAL);
    first.put(op);
    await first.persist();

    const restored = createRegistry({ store });
    await restored.hydrate();
    const back = restored.get(op.operationId);
    expect(back.state).toBe("running");
    expect(back.endedAt).toBeNull();
    expect(back.recoveryState).toBe("interrupted");
    expect(back.request).toMatchObject({ clientId: "app-1" });
  });

  it("skips invalid persisted records, reports them, and rewrites a clean envelope", async () => {
    const valid = newOp();
    requireInput(valid, { code: "choose-app", message: "Choose an app." });
    addSafeResumeRequest(valid);
    let envelope = {
      schemaVersion: 1,
      operations: [
        toPersistedOperation(valid),
        { operationId: "op_invalid", schemaVersion: 1 }
      ]
    };
    const diagnostics = [];
    const store = {
      report(diagnostic) {
        diagnostics.push(diagnostic);
      },
      async load() {
        return envelope;
      },
      async save(next) {
        envelope = structuredClone(next);
      }
    };

    const restored = createRegistry({ store });
    await expect(restored.hydrate()).resolves.toHaveLength(1);
    expect(restored.get(valid.operationId)).toMatchObject({
      recoveryState: "waiting_input"
    });
    expect(envelope.operations).toHaveLength(1);
    expect(envelope.operations[0].operationId).toBe(valid.operationId);
    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "operation-store-invalid-record",
        message: expect.stringContaining("op_invalid")
      })
    ]);
  });

  it("recovers from an envelope containing only invalid records", async () => {
    let envelope = {
      schemaVersion: 1,
      operations: [{ operationId: "op_invalid", schemaVersion: 1 }]
    };
    const store = {
      async load() {
        return envelope;
      },
      async save(next) {
        envelope = structuredClone(next);
      }
    };

    const restored = createRegistry({ store });
    await expect(restored.hydrate()).resolves.toEqual([]);
    expect(restored.size()).toBe(0);
    expect(envelope.operations).toEqual([]);
  });

  it("keeps valid restored records when rewriting a cleaned envelope fails", async () => {
    const valid = newOp();
    requireInput(valid, { code: "choose-app", message: "Choose an app." });
    addSafeResumeRequest(valid);
    const diagnostics = [];
    const store = {
      report(diagnostic) {
        diagnostics.push(diagnostic);
      },
      async load() {
        return {
          schemaVersion: 1,
          operations: [
            toPersistedOperation(valid),
            { operationId: "op_invalid", schemaVersion: 1 }
          ]
        };
      },
      async save() {
        throw new Error("disk full");
      }
    };

    const restored = createRegistry({ store });
    await expect(restored.hydrate()).resolves.toHaveLength(1);
    expect(restored.get(valid.operationId)).toMatchObject({
      recoveryState: "waiting_input"
    });
    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "operation-store-invalid-record" }),
        expect.objectContaining({
          code: "operation-store-cleanup-write-failed",
          message: expect.stringContaining("disk full")
        })
      ])
    );
  });

  it("reports persistence failures without retrying the failed write", async () => {
    const diagnostics = [];
    let saves = 0;
    const reg = createRegistry({
      store: {
        report(diagnostic) {
          diagnostics.push(diagnostic);
        },
        async load() {
          return null;
        },
        async save() {
          saves += 1;
          throw new Error("disk full");
        }
      }
    });

    reg.report({
      code: "operation-store-write-failed",
      message: "Could not persist setup operation op_test: disk full"
    });

    expect(diagnostics).toEqual([
      {
        code: "operation-store-write-failed",
        message: "Could not persist setup operation op_test: disk full"
      }
    ]);
    await expect(reg.persist()).rejects.toThrow("disk full");
    expect(saves).toBe(1);
  });
});

describe("terminal cleanup admission", () => {
  function failedWithCreatedApp() {
    const op = ledgerAzureApp(newOp(), "created", {
      origin: "this_operation",
      displayName: "radius-deploy"
    });
    finish(op, "failed_partial", { failure: { code: "setup-failed" } });
    return op;
  }

  it("blocks for first rollback eligibility, including an interrupted cleanup and requested Exit", () => {
    const firstRollback = failedWithCreatedApp();
    expect(hasUnfinishedCleanupAuthority(firstRollback)).toBe(true);

    const interrupted = failedWithCreatedApp();
    recordCleanupState(interrupted, { state: "running", attempts: 1 });
    expect(hasUnfinishedCleanupAuthority(interrupted)).toBe(true);

    const interruptedExit = failedWithCreatedApp();
    interruptedExit.control.commands.push({
      kind: EXIT_COMMAND_KIND,
      commandId: "exit-1",
      attempt: 1,
      target: "cleanup",
      state: "running",
      acceptedAt: interruptedExit.endedAt,
      completedAt: null,
      outcome: null
    });
    recordCleanupState(interruptedExit, { state: "running", attempts: 1 });
    expect(setupExitState(interruptedExit)).toBe("requested");
    expect(hasUnfinishedCleanupAuthority(interruptedExit)).toBe(true);
  });

  it("blocks a succeeded-with-warnings cleanup while its proven-owned warning target is retryable", () => {
    const op = failedWithCreatedApp();
    recordCleanupState(op, {
      state: "succeeded_with_warnings",
      attempts: 1,
      results: [
        {
          attempt: 1,
          artifactType: "azure_app",
          target: "radius-deploy (app-1)",
          identity: "app-1",
          outcome: "warning",
          detail: "Azure still reports the app."
        }
      ]
    });

    expect(canRetryCleanup(op)).toMatchObject({ ok: true });
    expect(hasUnfinishedCleanupAuthority(op)).toBe(true);
  });

  it("does not block for live setup, reused resources, or ambiguous candidates", () => {
    expect(
      hasUnfinishedCleanupAuthority(
        ledgerAzureApp(newOp(), "created", { origin: "this_operation" })
      )
    ).toBe(false);

    const reused = ledgerAzureApp(newOp(), "reused", {
      origin: "pre_existing"
    });
    finish(reused, "failed_partial", { failure: { code: "setup-failed" } });
    expect(hasUnfinishedCleanupAuthority(reused)).toBe(false);

    const ambiguous = ledgerEnvironment(newOp(), "created_candidate", {
      origin: "unknown"
    });
    finish(ambiguous, "failed_partial", {
      failure: { code: "setup-failed" }
    });
    expect(hasUnfinishedCleanupAuthority(ambiguous)).toBe(false);
  });

  it.each(["deleted", "not_found"])(
    "releases admission after cleanup confirms the last target as %s",
    (outcome) => {
      const op = failedWithCreatedApp();
      recordCleanupDeletion(op, {
        artifactType: "azure_app",
        identity: "app-1"
      });
      recordCleanupState(op, {
        state: "succeeded",
        attempts: 1,
        results: [
          {
            attempt: 1,
            artifactType: "azure_app",
            target: "radius-deploy (app-1)",
            identity: "app-1",
            outcome,
            detail: null
          }
        ]
      });

      expect(hasUnfinishedCleanupAuthority(op)).toBe(false);
      const reg = createRegistry();
      reg.put(op);
      expect(reg.start(newOp())).toMatchObject({ ok: true });
    }
  );

  it("retains an aged blocker, then resumes age pruning after cleanup is resolved", () => {
    const now = Date.parse("2026-08-22T12:00:00.000Z");
    const reg = createRegistry({ clock: () => now });
    const blocker = failedWithCreatedApp();
    blocker.startedAt = "2026-08-22T09:00:00.000Z";
    blocker.endedAt = "2026-08-22T09:01:00.000Z";
    reg.put(blocker);

    expect(reg.snapshot().operations).toHaveLength(1);
    expect(reg.start(newOp())).toMatchObject({
      ok: false,
      reason: "previous-cleanup-required"
    });

    recordCleanupDeletion(blocker, {
      artifactType: "azure_app",
      identity: "app-1"
    });
    expect(reg.start(newOp({ repo: "other/repo" }))).toMatchObject({
      ok: true
    });
    expect(reg.get(blocker.operationId)).toBeNull();
  });

  it("exempts blockers from the terminal cap, then applies the cap after resolution", () => {
    const reg = createRegistry();
    const blocker = failedWithCreatedApp();
    blocker.startedAt = "2026-08-22T10:00:00.000Z";
    blocker.endedAt = "2026-08-22T10:00:01.000Z";
    reg.put(blocker);
    for (let index = 0; index < 20; index += 1) {
      const op = newOp({
        operationId: `op_terminal_${index}`,
        repo: `contoso/repo-${index}`,
        startedAt: `2026-08-22T10:${String(index + 1).padStart(2, "0")}:00.000Z`
      });
      finishSucceeded(op);
      reg.put(op);
    }

    expect(reg.snapshot().operations).toHaveLength(21);
    expect(reg.get(blocker.operationId)).toBe(blocker);

    recordCleanupDeletion(blocker, {
      artifactType: "azure_app",
      identity: "app-1"
    });
    expect(reg.snapshot().operations).toHaveLength(20);
    expect(reg.get(blocker.operationId)).toBeNull();
  });
});

describe("startup reconciliation", () => {
  it("restores input-required operations without stale filtering", () => {
    const op = newOp();
    requireInput(op, { code: "choose-app", message: "Choose an app." });
    addSafeResumeRequest(op);
    op.lastActivityAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    reconcileRestoredOperation(op);
    expect(op.recoveryState).toBe("waiting_input");
    expect(isStale(op)).toBe(false);
  });

  it("pauses dispatched verification for a recovery decision", () => {
    const op = newOp();
    op.context = { githubLogin: "alice" };
    enterStage(op, STAGE_VERIFY);
    op.verification = {
      dispatchedAt: Date.now(),
      workflow: "radius-verify-credentials.yml",
      ref: "main",
      environment: "dev",
      event: "workflow_dispatch",
      operationMarker: "op_test",
      runId: null,
      runUrl: null
    };
    reconcileRestoredOperation(op);
    expect(op.state).toBe("action_required");
    expect(op.recoveryState).toBe("provider_restart_decision");
    expect(op.terminal.reason).toBe("provider-restart-decision");
    expect(op.verification.workflowState).toBe("unknown");
    expect(projectOperationActions(op).map((action) => action.id)).toEqual([
      "continue-setup",
      "stop"
    ]);
  });

  it("fails a restored verification closed when no selected account was saved", () => {
    const op = newOp();
    enterStage(op, STAGE_VERIFY);
    op.verification = {
      dispatchedAt: Date.now(),
      workflow: "radius-verify-credentials.yml",
      ref: "main",
      environment: "dev",
      runId: null,
      runUrl: null
    };

    reconcileRestoredOperation(op);

    expect(op.state).toBe("failed_partial");
    expect(op.recoveryState).toBe("manual_required");
    expect(op.failure.code).toBe("verification-retry-github-account-missing");
  });

  it("fails a restored verification closed when the selected account is blank", () => {
    const op = newOp();
    op.context = { githubLogin: " \t " };
    enterStage(op, STAGE_VERIFY);
    op.verification = {
      dispatchedAt: Date.now(),
      workflow: "radius-verify-credentials.yml",
      ref: "main",
      environment: "dev",
      event: "workflow_dispatch",
      operationMarker: "op_test",
      runId: null,
      runUrl: null
    };

    reconcileRestoredOperation(op);

    expect(op).toMatchObject({
      state: "failed_partial",
      recoveryState: "manual_required",
      failure: {
        code: "verification-retry-github-account-missing"
      }
    });
  });

  it("restores a pending verification retry acquisition instead of monitoring the prior run", () => {
    const op = newOp();
    op.context = { githubLogin: "alice" };
    enterStage(op, STAGE_VERIFY);
    op.verification = {
      dispatchedAt: Date.now(),
      workflow: "radius-verify-credentials.yml",
      ref: "main",
      environment: "dev",
      runId: "41",
      runUrl: "https://github.com/contoso/store/actions/runs/41"
    };
    markVerificationRetryAcquisition(op, "cmd-retry");

    reconcileRestoredOperation(op);

    expect(hasPendingVerificationAcquisition(op)).toBe(true);
    expect(op.state).toBe("running");
    expect(op.recoveryState).toBe("verification_acquisition_pending");
    expect(op.verification).toMatchObject({
      acquisitionPending: true,
      retryCommandId: "cmd-retry",
      runId: "41"
    });
  });

  it("discards a provisional retry deadline after restart", () => {
    const op = newOp();
    op.verification = {
      acquisitionProvisional: true,
      acquisitionProvisionalToken: "request-a",
      acquisitionDeadline: Date.now() + 60_000
    };

    reconcileRestoredOperation(op);

    expect(op.verification).not.toHaveProperty("acquisitionProvisional");
    expect(op.verification).not.toHaveProperty("acquisitionProvisionalToken");
    expect(op.verification).not.toHaveProperty("acquisitionDeadline");
  });

  it("restores a rejected verification dispatch as retryable failure", () => {
    const op = verifiableOp();
    const target = "contoso/store:verify:main:dev:op_test";
    op.verification.dispatchMutationTarget = target;
    const mutation = prepareProviderMutation(op, {
      kind: "github_workflow.dispatch_retry",
      target
    });
    settleProviderMutation(
      op,
      mutation.mutationId,
      "not_applied",
      "GitHub rejected the dispatch."
    );

    reconcileRestoredOperation(op);

    expect(op).toMatchObject({
      state: "failed_partial",
      recoveryState: "verification_retry_rejected",
      failure: {
        code: "verify-dispatch-failed",
        evidence: "GitHub rejected the dispatch."
      }
    });
    expect(canRetryVerification(op)).toMatchObject({
      ok: true,
      classification: "verification-dispatch-failed"
    });
  });

  it("does not attribute an older rejected dispatch to the current generation", () => {
    const op = verifiableOp();
    op.verification = {
      ...op.verification,
      event: "workflow_dispatch",
      operationMarker: "op_test",
      baselineRunId: 40,
      dispatchMutationTarget: "contoso/store:verify:main:dev:cmd-current",
      runId: "123",
      runUrl: "https://github.com/contoso/store/actions/runs/123"
    };
    const rejected = prepareProviderMutation(op, {
      kind: "github_workflow.dispatch_retry",
      target: "contoso/store:verify:main:dev:cmd-old"
    });
    settleProviderMutation(
      op,
      rejected.mutationId,
      "not_applied",
      "GitHub rejected the old dispatch."
    );
    const current = prepareProviderMutation(op, {
      kind: "github_workflow.dispatch_retry",
      target: "contoso/store:verify:main:dev:cmd-current"
    });
    settleProviderMutation(
      op,
      current.mutationId,
      "confirmed",
      "GitHub accepted the current dispatch."
    );

    reconcileRestoredOperation(op);

    expect(op.state).toBe("action_required");
    expect(op.recoveryState).toBe("provider_restart_decision");
    expect(op.failure).toBeNull();
  });

  it("pauses a pre-dispatch checkpoint instead of redispatching", () => {
    const op = newOp();
    op.context = { githubLogin: "alice" };
    enterStage(op, STAGE_VERIFY);
    op.verification = {
      dispatchedAt: Date.now(),
      workflow: "radius-verify-credentials.yml",
      ref: "main",
      environment: "dev",
      runId: null,
      runUrl: null,
      dispatchPending: true,
      retryCommandId: "cmd-retry"
    };

    reconcileRestoredOperation(op);

    expect(hasPendingVerificationAcquisition(op)).toBe(false);
    expect(op.state).toBe("action_required");
    expect(op.recoveryState).toBe("provider_restart_decision");
  });

  it("pauses interrupted work without scheduling automatic cleanup", () => {
    const op = newOp();
    recordAzureApp(op, {
      state: "created",
      appId: "app-1",
      displayName: "radius-app"
    });
    reconcileRestoredOperation(op);
    expect(op.state).toBe("action_required");
    expect(op.setupArtifacts.cleanup.state).toBe("not_needed");
    expect(op.terminal.reason).toBe("provider-restart-decision");
    expect(projectOperationHeadline(op)).toMatchObject({
      code: "setup-interrupted",
      title: "Environment setup was interrupted"
    });
  });

  it("blocks cleanup until the interrupted verification run is inactive", () => {
    const op = addSafeResumeRequest(newOp());
    op.context = { githubLogin: "alice" };
    recordAzureApp(op, { state: "created", appId: "app-1" });
    enterStage(op, STAGE_VERIFY);
    op.verification = {
      dispatchedAt: Date.now(),
      workflow: "radius-verify-credentials.yml",
      ref: "main",
      environment: "dev",
      runId: "42"
    };
    pauseForProviderRestart(op);
    stopProviderRestartDecision(op);
    setVerificationWorkflowState(op, "active");

    expect(canStartRollback(op)).toMatchObject({
      ok: false,
      code: "rollback-verification-workflow-active"
    });
    expect(canExitSetup(op)).toMatchObject({
      ok: true,
      code: "setup-abandon-allowed",
      abandon: true,
      targets: []
    });
    expect(projectOperationActions(op).map((action) => action.id)).toContain(
      "cancel-workflow"
    );

    for (const candidate of [
      { ...op, repo: "" },
      { ...op, verification: { ...op.verification, runId: null } },
      { ...op, context: {} }
    ]) {
      const actionIds = projectOperationActions(candidate).map(
        (action) => action.id
      );
      expect(actionIds).not.toContain("cancel-workflow");
      expect(actionIds).toContain("exit-setup");
    }

    setVerificationWorkflowState(op, "inactive");
    expect(canStartRollback(op).ok).toBe(true);
    expect(canExitSetup(op).ok).toBe(true);
  });

  it("persists a typed delete-recovery request for delete operations only", () => {
    const del = newDeleteOp({
      credentialConsumerRetirementReady: true
    });
    const record = toPersistedOperation(del);
    expect(record.deleteRecovery).toMatchObject({
      repo: "contoso/store",
      environment: "dev",
      provider: "azure",
      clientId: "app-1",
      tenantId: "tenant-1",
      repoId: 42,
      credentialConsumerRetirementReady: true
    });
    // The broad, secret-bearing `request` itself is never persisted.
    expect(record.request).toBeUndefined();

    const create = newOp();
    create.request = { clientId: "app-1" };
    expect(toPersistedOperation(create).deleteRecovery).toBeUndefined();
  });

  it("persists the AWS role, cluster and trust subjects for delete recovery", () => {
    const subjects = [
      "repo:contoso/store:environment:dev",
      "repo:contoso@1/store@2:environment:dev"
    ];
    const del = newDeleteOp({
      provider: "aws",
      roleArn: "arn:aws:iam::123456789012:role/radius-deploy",
      trustSubjects: subjects,
      region: "us-west-2",
      cluster: "store"
    });
    expect(toPersistedOperation(del).deleteRecovery).toMatchObject({
      roleArn: "arn:aws:iam::123456789012:role/radius-deploy",
      trustSubjects: subjects,
      region: "us-west-2",
      cluster: "store"
    });
    expect(
      toPersistedOperation(newDeleteOp({ region: 1, cluster: null }))
        .deleteRecovery
    ).not.toHaveProperty("cluster");
    expect(
      toPersistedOperation(newDeleteOp({})).deleteRecovery
    ).not.toHaveProperty("trustSubjects");
    for (const damaged of [null, [""], ["repo:x", 7], "repo:x"]) {
      const persisted = toPersistedOperation(
        newDeleteOp({ trustSubjects: damaged })
      );
      expect(persisted.deleteRecovery).toHaveProperty("trustSubjects", null);
      // Resuming keeps the list damaged, so deletion still refuses it.
      const restored = fromPersistedOperation(persisted);
      reconcileRestoredOperation(restored);
      expect(restored.request.trustSubjects).toBeNull();
    }
  });

  it("keeps a mid-stage delete operation live so the recovery scheduler resumes it", () => {
    const op = newDeleteOp();
    enterStage(op, STAGE_DELETE_CREDENTIAL);
    // Round-trip through the store: the broad request is dropped, the typed
    // deleteRecovery survives.
    const restored = fromPersistedOperation(toPersistedOperation(op));
    expect(restored.request).toBeUndefined();
    expect(restored.deleteRecovery).toMatchObject({
      clientId: "app-1",
      tenantId: "tenant-1",
      repoId: 42
    });

    reconcileRestoredOperation(restored);

    expect(restored.state).toBe("running");
    expect(restored.endedAt).toBeNull();
    expect(restored.recoveryState).toBe("interrupted");
    // The clientId the later stages need is rebuilt from deleteRecovery.
    expect(restored.request).toMatchObject({
      clientId: "app-1",
      tenantId: "tenant-1",
      repoId: 42
    });
    // The interrupted stage is reset to pending so the resume-safe runner re-runs it.
    expect(
      restored.stages.find((s) => s.id === STAGE_DELETE_CREDENTIAL).state
    ).toBe("pending");
  });

  it("falls back to failed_partial for a delete op with no recoverable request", () => {
    const op = newDeleteOp();
    delete op.request;
    const restored = fromPersistedOperation(toPersistedOperation(op));
    expect(restored.deleteRecovery).toBeUndefined();
    reconcileRestoredOperation(restored);
    expect(restored.state).toBe("failed_partial");
  });

  it("adds the state-package stage to an unfinished version 6 deletion", () => {
    const op = newDeleteOp();
    finish(op, "failed_partial", {
      failure: { code: "github-environment-delete-failed" }
    });
    const persisted = toPersistedOperation(op);
    persisted.schemaVersion = 6;
    persisted.stages = persisted.stages.filter(
      (candidate: { id: string }) => candidate.id !== STAGE_DELETE_STATE_PACKAGE
    );

    const restored = fromPersistedOperation(persisted);

    expect(restored.schemaVersion).toBe(OPERATION_SCHEMA_VERSION);
    expect(restored.requiresDurableRewrite).toBe(true);
    expect(restored.stages.map((stage: { id: string }) => stage.id)).toEqual([
      STAGE_DELETE_RADIUS_ENV,
      STAGE_DELETE_CREDENTIAL,
      STAGE_DELETE_GITHUB_ENV,
      STAGE_DELETE_STATE_PACKAGE,
      STAGE_REVIEW_APP_REGISTRATION
    ]);
    expect(
      restored.stages.find(
        (stage: { id: string }) => stage.id === STAGE_DELETE_STATE_PACKAGE
      ).state
    ).toBe("pending");
  });

  it("does not reopen a completed version 6 deletion", () => {
    const op = newDeleteOp();
    finishSucceeded(op);
    const persisted = toPersistedOperation(op);
    persisted.schemaVersion = 6;
    persisted.stages = persisted.stages.filter(
      (candidate: { id: string }) => candidate.id !== STAGE_DELETE_STATE_PACKAGE
    );

    const restored = fromPersistedOperation(persisted);

    expect(
      restored.stages.some(
        (stage: { id: string }) => stage.id === STAGE_DELETE_STATE_PACKAGE
      )
    ).toBe(false);
    expect(restored.requiresDurableRewrite).toBeUndefined();
  });

  it("adds the state-package stage to a retryable version 6 deletion with warnings", () => {
    const op = newDeleteOp();
    finish(op, "succeeded_with_warnings");
    const persisted = toPersistedOperation(op);
    persisted.schemaVersion = 6;
    persisted.stages = persisted.stages.filter(
      (candidate: { id: string }) => candidate.id !== STAGE_DELETE_STATE_PACKAGE
    );

    const restored = fromPersistedOperation(persisted);

    expect(
      restored.stages.find(
        (stage: { id: string }) => stage.id === STAGE_DELETE_STATE_PACKAGE
      )
    ).toMatchObject({ state: "pending" });
    expect(restored.requiresDurableRewrite).toBe(true);
  });
});

describe("keepalive predicate", () => {
  // The reaper kills the extension process after roughly ten minutes of
  // JSON-RPC idle. Today setup runs inside an awaited POST while a modal polls
  // every five seconds, so the channel stays warm by accident; a background
  // operation removes that accident. Without this predicate the host could
  // reap the process mid-setup, between creating an App Registration and
  // assigning its roles.
  it("reports nothing in flight on a quiet registry", () => {
    operations.clear();
    expect(setupInFlight()).toBe(false);
  });

  describe("server-owned input lifecycle", () => {
    it("keeps the repository lock while excluding input waits from execution keepalive", () => {
      const registry = createRegistry();
      const op = createOperation({
        provider: "azure",
        repo: "contoso/input",
        environment: "dev"
      });
      registry.start(op);
      setExecutionActive(op, true);
      expect(registry.anyExecuting()).toBe(true);

      setExecutionActive(op, false);
      requireInput(op, {
        code: "app-selection-required",
        checkpoint: "azure-app-selection",
        message: "Choose an App Registration."
      });

      expect(op.state).toBe("input_required");
      expect(registry.running("contoso/input")).toBe(op);
      expect(registry.anyExecuting()).toBe(false);
      expect(
        registry.start(
          createOperation({
            provider: "azure",
            repo: "contoso/input",
            environment: "prod"
          })
        )
      ).toMatchObject({
        ok: false,
        conflict: { operationId: op.operationId }
      });
    });

    it("resumes only the matching idle operation checkpoint", () => {
      const op = createOperation({
        provider: "azure",
        repo: "contoso/input",
        environment: "dev"
      });
      requireInput(op, {
        code: "service-management-reference-required",
        checkpoint: "azure-service-management-reference",
        message: "Enter the Service Management Reference."
      });

      expect(
        canResumeInput(op, {
          code: "service-management-reference-required",
          checkpoint: "azure-service-management-reference",
          repo: "contoso/input",
          environment: "dev",
          provider: "azure"
        })
      ).toBe(true);
      expect(canResumeInput(op, { code: "app-selection-required" })).toBe(
        false
      );

      resumeAfterInput(op);
      expect(op.state).toBe("running");
      expect(op.inputRequired).toBeNull();
      expect(canResumeInput(op)).toBe(false);
    });

    it("keeps an input wait resumable for an hour", () => {
      const startedAt = Date.parse("2026-08-12T00:00:00.000Z");
      const registry = createRegistry({ clock: () => startedAt + 59 * 60_000 });
      const op = createOperation({
        provider: "azure",
        repo: "contoso/abandoned-input",
        environment: "dev",
        startedAt: new Date(startedAt).toISOString(),
        now: () => new Date(startedAt).toISOString()
      });
      requireInput(op, {
        code: "app-selection-required",
        checkpoint: "azure-app-selection",
        message: "Choose an App Registration."
      });
      op.inputRequired.requestedAt = new Date(startedAt).toISOString();
      op.lastActivityAt = new Date(startedAt).toISOString();

      registry.start(op);
      expect(registry.running(op.repo)).toBe(op);
    });

    it("turns an expired input wait into a durable typed terminal record", () => {
      const startedAt = Date.parse("2026-08-12T00:00:00.000Z");
      const registry = createRegistry({ clock: () => startedAt + 61 * 60_000 });
      const op = createOperation({
        provider: "azure",
        repo: "contoso/expired-input",
        environment: "dev",
        startedAt: new Date(startedAt).toISOString(),
        now: () => new Date(startedAt).toISOString()
      });
      requireInput(op, {
        code: "app-selection-required",
        checkpoint: "azure-app-selection",
        message: "Choose an App Registration."
      });
      op.inputRequired.requestedAt = new Date(startedAt).toISOString();
      op.lastActivityAt = new Date(startedAt).toISOString();

      registry.start(op);
      expect(registry.get(op.operationId)).toBe(op);
      expect(op.state).toBe("failed_partial");
      expect(op.failure.code).toBe("operation-input-expired");
      expect(registry.latest(op.repo)).toBe(op);
    });
  });

  it("holds the process open while a setup is running", () => {
    operations.clear();
    const op = newOp();
    operations.start(op);
    setExecutionActive(op, true);
    expect(setupInFlight()).toBe(true);
    finishSucceeded(op);
    expect(setupInFlight()).toBe(false);
    operations.clear();
  });

  it("holds the process open while dispatched verification is pending", () => {
    operations.clear();
    const op = newOp();
    operations.start(op);
    enterStage(op, STAGE_VERIFY);
    op.verification = {
      dispatchedAt: Date.now(),
      workflow: "radius-verify-credentials.yml",
      ref: "main",
      environment: "dev",
      sha: null,
      runId: null,
      runUrl: null
    };

    expect(setupInFlight()).toBe(true);
    finishSucceeded(op);
    expect(setupInFlight()).toBe(false);
    operations.clear();
  });

  it("settles a record that has gone quiet instead of pinning the process forever", () => {
    // A setup spans two POSTs, so the record deliberately outlives the first
    // one. A user who abandons the flow between them would otherwise leave
    // it running for the life of the process.
    operations.clear();
    const op = newOp();
    operations.start(op);
    op.lastActivityAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    expect(isStale(op)).toBe(true);
    expect(setupInFlight()).toBe(false);
    expect(operations.running("contoso/store")).toBeNull();
    // The record is settled rather than hidden: the customer gets a real
    // outcome to act on instead of a repository that silently unblocks.
    const settled = operations.get(op.operationId);
    expect(settled.state).toBe("failed_partial");
    expect(settled.failure.code).toBe("operation-stalled");
    // And a retry is no longer blocked by the abandoned record.
    expect(operations.start(newOp()).ok).toBe(true);
    operations.clear();
  });

  it("never calls a finished record stale", () => {
    const op = newOp();
    finishSucceeded(op);
    op.lastActivityAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    expect(isStale(op)).toBe(false);
    operations.put(op);
    expect(operations.get(op.operationId)).toBe(op);
    operations.clear();
  });

  it("counts progress as activity so a slow but live operation is not abandoned", () => {
    const op = newOp();
    op.lastActivityAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    addStep(op, { label: "Assigning Contributor role" });
    expect(isStale(op)).toBe(false);
  });

  it("uses a bounded dispatch-based lifetime for live verification", () => {
    const op = newOp();
    op.context = { githubLogin: "alice" };
    enterStage(op, STAGE_VERIFY);
    op.verification = {
      dispatchedAt: Date.now() - 20 * 60 * 1000,
      workflow: "radius-verify-credentials.yml",
      ref: "main",
      environment: "dev",
      runId: null,
      runUrl: null
    };
    op.lastActivityAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    expect(isStale(op)).toBe(false);
    expect(
      isStale(op, op.verification.dispatchedAt + VERIFY_STALE_AFTER_MS + 1)
    ).toBe(true);
  });

  it("does not exempt incomplete verification identity from staleness", () => {
    const op = newOp();
    enterStage(op, STAGE_VERIFY);
    op.verification = { dispatchedAt: Date.now() - 20 * 60 * 1000 };
    op.lastActivityAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    expect(isStale(op)).toBe(true);
  });
});

describe("touchOperation", () => {
  it("refreshes lastActivityAt so a heartbeat keeps a live op from going stale", () => {
    const op = newOp();
    op.lastActivityAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    expect(isStale(op)).toBe(true);
    touchOperation(op);
    expect(isStale(op)).toBe(false);
  });

  it("writes the provided timestamp", () => {
    const op = newOp();
    const now = new Date("2026-08-20T12:00:00Z").toISOString();
    touchOperation(op, now);
    expect(op.lastActivityAt).toBe(now);
  });

  it("leaves a terminal record untouched", () => {
    const op = newOp();
    finishSucceeded(op);
    const before = op.lastActivityAt;
    touchOperation(op, new Date(Date.now() + 60 * 1000).toISOString());
    expect(op.lastActivityAt).toBe(before);
  });

  it("is a no-op for a nullish operation", () => {
    expect(touchOperation(null)).toBeNull();
    expect(touchOperation(undefined)).toBeUndefined();
  });
});

describe("latestAny — the chip's repo-less lookup", () => {
  it("returns nothing when no operation has ever run", () => {
    operations.clear();
    expect(operations.latestAny()).toBeNull();
  });

  it("prefers a live operation over a finished one from another repo", () => {
    operations.clear();
    const done = createOperation({
      repo: "contoso/old",
      environment: "stage",
      provider: "azure",
      trigger: "ui"
    });
    operations.put(done);
    finishSucceeded(done);
    const live = createOperation({
      repo: "contoso/store",
      environment: "dev",
      environmentProviderId: "env-1",
      provider: "azure",
      trigger: "ui"
    });
    operations.put(live);
    expect(operations.latestAny().operationId).toBe(live.operationId);
    operations.clear();
  });

  it("falls back to the most recently finished operation", () => {
    operations.clear();
    const older = createOperation({
      repo: "contoso/a",
      environment: "one",
      provider: "azure",
      trigger: "ui"
    });
    operations.put(older);
    finishSucceeded(older);
    older.endedAt = new Date(Date.now() - 60_000).toISOString();
    const newer = createOperation({
      repo: "contoso/b",
      environment: "two",
      provider: "azure",
      trigger: "ui"
    });
    operations.put(newer);
    finishSucceeded(newer);
    expect(operations.latestAny().operationId).toBe(newer.operationId);
    operations.clear();
  });

  it("hands the panel a settled record rather than one that spins forever", () => {
    operations.clear();
    const abandoned = createOperation({
      repo: "contoso/store",
      environment: "dev",
      provider: "azure",
      trigger: "ui"
    });
    operations.put(abandoned);
    abandoned.lastActivityAt = new Date(
      Date.now() - 20 * 60 * 1000
    ).toISOString();
    const shown = operations.latest("contoso/store");
    expect(shown.terminalState ?? shown.state).toBe("failed_partial");
    expect(toClientView(shown).nextTransition).toBeNull();
    operations.clear();
  });

  it("settles a stale record before ranking it against a finished one", () => {
    operations.clear();
    const abandoned = createOperation({
      repo: "contoso/store",
      environment: "dev",
      provider: "azure",
      trigger: "ui"
    });
    operations.put(abandoned);
    abandoned.lastActivityAt = new Date(
      Date.now() - 20 * 60 * 1000
    ).toISOString();
    const done = createOperation({
      repo: "contoso/other",
      environment: "stage",
      provider: "azure",
      trigger: "ui"
    });
    operations.put(done);
    finishSucceeded(done);
    // The stale record is no longer running, so it competes on its own
    // terminal result instead of being silently dropped.
    expect(operations.latestAny().state).toBe("failed_partial");
    expect(abandoned.state).toBe("failed_partial");
    operations.clear();
  });
});

describe("terminal announcement hook", () => {
  afterEach(() => onOperationTerminal(null));

  it("fires once, with the record, when an operation finishes", () => {
    const seen = [];
    onOperationTerminal((op) => seen.push(op.state));
    const op = newOp();
    finishSucceeded(op);
    expect(seen).toEqual(["succeeded"]);
  });

  it("records notification delivery only when the listener confirms it", () => {
    onOperationTerminal(() => true);
    const delivered = newOp();
    finishSucceeded(delivered);
    expect(delivered.journey.notifiedAt).toBeTruthy();

    onOperationTerminal(() => false);
    const missed = newOp();
    finishSucceeded(missed);
    expect(missed.journey.notifiedAt).toBeNull();
  });

  it("latches the terminal state so a second close cannot overwrite the verdict", () => {
    // A route that throws inside a catch which already closed the record
    // would otherwise replace a specific failure with a generic one, and
    // announce twice.
    const seen = [];
    onOperationTerminal((op) => seen.push(op.state));
    const op = newOp();
    finish(op, "action_required", {
      terminal: { userMessage: "Merge PR #142 to finish." }
    });
    finish(op, "failed", { failure: { code: "generic" } });
    expect(op.state).toBe("action_required");
    expect(op.terminal.userMessage).toBe("Merge PR #142 to finish.");
    expect(op.failure).toBeNull();
    expect(seen).toEqual(["action_required"]);
  });

  it("does not let a broken listener fail the operation", () => {
    onOperationTerminal(() => {
      throw new Error("host is gone");
    });
    const op = newOp();
    expect(() => finishSucceeded(op)).not.toThrow();
    expect(op.state).toBe("succeeded");
  });

  it("chooses a log level that matches how much the outcome needs a human", () => {
    expect(announcementLevel("succeeded")).toBe("info");
    expect(announcementLevel("succeeded_with_warnings")).toBe("warning");
    expect(announcementLevel("action_required")).toBe("warning");
    expect(announcementLevel("failed_partial")).toBe("warning");
    expect(announcementLevel("failed")).toBe("error");
  });
});

describe("the step-marker convention at the call sites", () => {
  // The `push` wrapper in server.ts reads state out of the step string itself,
  // which is what let the plan's largest mechanical item be struck. The cost is
  // that the convention became load-bearing: a step added without its marker is
  // silently reported as a plain success. That is a quiet failure — the panel
  // shows a green tick for something that warned, failed or never ran — so it
  // is guarded here rather than left to review.
  // The marker convention is a property of every call site that narrates an
  // operation, wherever that site now lives. A route migrating onto the route
  // table carries its `steps.push` sites into `server/routes/`, so scanning
  // `server.ts` alone would let the convention quietly stop being enforced one
  // slice at a time. The corpus is therefore the legacy dispatcher plus every
  // route module.
  const SERVER_SRC = [
    new URL("./server.ts", import.meta.url),
    ...["server/routes", "server/services"].flatMap((directory) =>
      readdirSync(new URL(`./${directory}/`, import.meta.url))
        .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
        .map((name) => new URL(`./${directory}/${name}`, import.meta.url))
    )
  ]
    .map((url) => readFileSync(url, "utf8"))
    .join("\n");

  // Steps whose text is a plain successful observation and so correctly take
  // the default. Anything else added to this list should first be re-read as a
  // missing marker.
  const PLAIN_OBSERVATIONS = [
    "Acting on GitHub as @",
    "Resolving Git",
    "Resolving Ser",
    "Set ${setCount} environment value(s)",
    "Verify run: ",
    "Looking up ex",
    "Verifying the"
  ];

  const FORWARDED_STEP_IDENTIFIERS = new Set([
    "message",
    // The workflow rollback service composes and marks its own narration; the
    // executor only republishes it. Both sites are inside the scanned corpus,
    // so nothing composed elsewhere is exempted by these two entries.
    "...rollback.steps",
    "outcome.step"
  ]);

  function firstArgumentEnd(source: string, start: number): number {
    let parentheses = 1;
    let brackets = 0;
    let braces = 0;
    let quote = "";
    let lineComment = false;
    let blockComment = false;
    for (let i = start; i < source.length; i += 1) {
      const ch = source[i];
      const next = source[i + 1];
      if (lineComment) {
        if (ch === "\n") lineComment = false;
        continue;
      }
      if (blockComment) {
        if (ch === "*" && next === "/") {
          blockComment = false;
          i += 1;
        }
        continue;
      }
      if (quote) {
        if (ch === "\\") {
          i += 1;
        } else if (ch === quote) {
          quote = "";
        }
        continue;
      }
      if (ch === "/" && next === "/") {
        lineComment = true;
        i += 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        blockComment = true;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "(") parentheses += 1;
      else if (ch === ")") {
        parentheses -= 1;
        if (parentheses === 0) return i;
      } else if (ch === "[") brackets += 1;
      else if (ch === "]") brackets -= 1;
      else if (ch === "{") braces += 1;
      else if (ch === "}") braces -= 1;
      else if (
        ch === "," &&
        parentheses === 1 &&
        brackets === 0 &&
        braces === 0
      ) {
        return i;
      }
    }
    throw new Error("Unterminated step narration call in server source.");
  }

  function stepStrings(source = SERVER_SRC): string[] {
    // Locate the call, then balance its argument expression while skipping
    // quoted/template text and comments. A narration literal may legitimately
    // contain `);`; the old non-greedy regex silently truncated it there.
    const out: string[] = [];
    const call = /(?:steps\.push|ports\.pushStep)\(\s*/g;
    let match;
    while ((match = call.exec(source))) {
      const start = call.lastIndex;
      const end = firstArgumentEnd(source, start);
      out.push(source.slice(start, end).trim());
      call.lastIndex = end + 1;
    }
    return out;
  }

  // A step is a "running" one when its rendered text ends in an ellipsis, which
  // in source means the last fragment of the expression does.
  const RUNNING = /\.\.\.\s*(["'`])\s*$/;
  // The marker sits at the start of the first literal.
  const MARKED = /^[`'"](✅|⚠️|❌|⏭️|ℹ️|👉)/u;

  it("finds the call sites it means to guard", () => {
    // Guards the guard: if the regex stops matching, the rest of this block
    // would pass vacuously.
    expect(stepStrings().length).toBeGreaterThan(40);
  });

  function unaccountedStepStrings(source = SERVER_SRC) {
    return stepStrings(source).filter((s) => {
      if (MARKED.test(s)) return false;
      if (RUNNING.test(s)) return false;
      // These exact identifiers are forwarding sites: ports re-publish a
      // message that a real call site already composed and marked. Do not exempt
      // arbitrary identifiers, which could hide text composed outside the
      // scanned server corpus.
      if (FORWARDED_STEP_IDENTIFIERS.has(s)) return false;
      const compact = s.replace(/\s+/g, " ");
      return !PLAIN_OBSERVATIONS.some((allowed) =>
        compact.slice(1).startsWith(allowed)
      );
    });
  }

  it("marks every step that is not a plain successful observation", () => {
    const unaccounted = unaccountedStepStrings();
    expect(unaccounted).toEqual([]);
  });

  it("parses narration literals containing a call terminator", () => {
    expect(
      stepStrings('steps.push("✅ Literal contains ); safely.");')
    ).toEqual(['"✅ Literal contains ); safely."']);
  });

  it("rejects unrecognized forwarding identifiers", () => {
    expect(
      unaccountedStepStrings("steps.push(unlistedForwardingValue);")
    ).toEqual(["unlistedForwardingValue"]);
    expect(unaccountedStepStrings("steps.push(message);")).toEqual([]);
  });

  it("does not report a deliberately-skipped step as done", () => {
    // The PR path skips verification by design. Before the marker existed this
    // read as a success, which is the same class of error as the eight-minute
    // false timeout: a correct outcome described wrongly.
    const skipping = stepStrings().filter(
      (s) => MARKED.test(s) && s.includes("⏭️")
    );
    expect(skipping.length).toBeGreaterThan(0);
    for (const s of skipping) {
      expect(addLegacyStep(newOp(), s.slice(1)).state).toBe("skipped");
    }
  });
});

describe("how finish resolves the stage that was still running", () => {
  // Found by running the demo harness rather than by reading the code: on the
  // pull-request path the panel reported "Configure environment -- skipped"
  // for an environment that had just been created, secrets set and workflows
  // committed. Blanket-skipping every unfinished stage is the same error as
  // the eight-minute false timeout it sits one line away from -- a correct
  // outcome described wrongly.
  function opAt(stageId) {
    const op = createOperation({ repo: "o/r", stages: buildStages() });
    enterStage(op, stageId);
    return op;
  }

  it("credits the running stage on the pull-request path instead of skipping it", () => {
    const op = opAt(STAGE_CONFIGURE_ENVIRONMENT);
    setStageState(op, STAGE_VERIFY, "skipped");
    finish(op, "action_required", {
      terminal: { reason: "pr-merge-required" }
    });
    const byId = Object.fromEntries(op.stages.map((s) => [s.id, s.state]));
    expect(byId[STAGE_AUTHORIZE_IDENTITY]).toBe("succeeded");
    // The work happened. Only the merge is outstanding.
    expect(byId[STAGE_CONFIGURE_ENVIRONMENT]).toBe("succeeded");
    // This one really was skipped, and the route said so explicitly.
    expect(byId[STAGE_VERIFY]).toBe("skipped");
  });

  it("marks the running stage failed when the operation failed", () => {
    const op = opAt(STAGE_AUTHORIZE_IDENTITY);
    finish(op, "failed", { failure: { reasonCode: "needs-someone-else" } });
    const byId = Object.fromEntries(op.stages.map((s) => [s.id, s.state]));
    expect(byId[STAGE_AUTHORIZE_IDENTITY]).toBe("failed");
    // Never entered, so genuinely skipped.
    expect(byId[STAGE_CONFIGURE_ENVIRONMENT]).toBe("skipped");
    expect(byId[STAGE_VERIFY]).toBe("skipped");
  });

  it("marks the running stage failed on a partial failure", () => {
    const op = opAt(STAGE_VERIFY);
    finish(op, "failed_partial", {
      failure: { reasonCode: "verify-dispatch-failed" }
    });
    expect(op.stages.find((s) => s.id === STAGE_VERIFY).state).toBe("failed");
  });

  it("never leaves a stage running on a terminal record", () => {
    // The generalisation of the above: whatever the outcome, a finished
    // operation must not hand the panel a spinner that can never resolve.
    for (const state of [
      "succeeded",
      "succeeded_with_warnings",
      "action_required",
      "failed",
      "failed_partial"
    ]) {
      const op = opAt(STAGE_CONFIGURE_ENVIRONMENT);
      finish(op, state);
      expect(
        op.stages.some((s) => s.state === "running" || s.state === "pending")
      ).toBe(false);
    }
  });

  it("does not overrule a verdict the route set deliberately", () => {
    const op = opAt(STAGE_CONFIGURE_ENVIRONMENT);
    setStageState(op, STAGE_AUTHORIZE_IDENTITY, "warning");
    finish(op, "succeeded");
    expect(op.stages.find((s) => s.id === STAGE_AUTHORIZE_IDENTITY).state).toBe(
      "warning"
    );
  });
});

describe("the options the announcement passes to session.log", () => {
  const opWith = (state, terminal) => {
    const op = createOperation({
      repo: "acme/app",
      environment: "dev",
      provider: "azure"
    });
    op.state = state;
    op.terminal = terminal || null;
    return op;
  };

  it("carries the pull request link on the state that asks the user to go and merge it", () => {
    const op = opWith("action_required", {
      reason: "pr-merge-required",
      pullRequestUrl: "https://github.com/acme/app/pull/142",
      userMessage: "Merge the pull request to finish setup."
    });
    expect(announcementOptions(op)).toEqual({
      level: "warning",
      url: "https://github.com/acme/app/pull/142"
    });
  });

  it("omits the url entirely when there is no pull request rather than sending an empty one", () => {
    expect(
      announcementOptions(opWith("failed", { reason: "azure-denied" }))
    ).toEqual({ level: "error" });
    expect(announcementOptions(opWith("succeeded", null))).toEqual({
      level: "info"
    });
  });

  it("trims a url that arrived with whitespace, and drops one that is only whitespace", () => {
    expect(
      announcementOptions(
        opWith("action_required", {
          pullRequestUrl: "  https://example.test/pr/1  "
        })
      ).url
    ).toBe("https://example.test/pr/1");
    expect(
      announcementOptions(opWith("action_required", { pullRequestUrl: "   " }))
        .url
    ).toBeUndefined();
  });

  it("puts the journey nudge in the tip, without repeating the summary it follows", () => {
    const op = opWith("succeeded", {
      reason: "verified",
      userMessage:
        'Environment "dev" is ready. Deploy your application from the Deploy tab.'
    });
    const options = announcementOptions(op);
    expect(options.level).toBe("info");
    expect(options.tip).toBe("Deploy your application from the Deploy tab.");
  });

  it("uses the whole message as the tip when it does not restate the summary", () => {
    const op = opWith("succeeded", {
      userMessage: "Deploy your application from the Deploy tab."
    });
    expect(announcementOptions(op).tip).toBe(
      "Deploy your application from the Deploy tab."
    );
  });

  it("never sets a tip on a level the host would silently drop it on", () => {
    // The host honors `tip` only on level "info". Sending one on a warning
    // or an error would put the instruction somewhere it is never shown.
    for (const state of [
      "action_required",
      "succeeded_with_warnings",
      "failed_partial",
      "failed"
    ]) {
      const op = opWith(state, { userMessage: "Do the thing." });
      const options = announcementOptions(op);
      expect(options.level).not.toBe("info");
      expect(options.tip).toBeUndefined();
    }
  });

  it("omits the tip when a success carries no message beyond its summary", () => {
    const op = opWith("succeeded", {
      userMessage: 'Environment "dev" is ready.'
    });
    expect(announcementOptions(op).tip).toBeUndefined();
  });

  it("survives an operation with no terminal block at all", () => {
    expect(() => announcementOptions(opWith("succeeded", null))).not.toThrow();
    expect(() => announcementOptions(null)).not.toThrow();
  });
});

// ─── Cooperative controls (issue #306) ───────────────────────────────────────

function verifiableOp() {
  const op = newOp();
  op.context = { githubLogin: "alice" };
  recordAzureApp(op, {
    state: "created",
    appId: "app-1",
    displayName: "radius-contoso-store"
  });
  recordServicePrincipal(op, { state: "created", appId: "app-1" });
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
  return op;
}

describe("durable stop", () => {
  it("records the request before anything acts on it", () => {
    const op = newOp();
    expect(shouldStop(op)).toBe(false);
    expect(requestStop(op)).toBe(true);
    expect(op.control.stop.requestedAt).toBeTruthy();
    expect(shouldStop(op)).toBe(true);
    expect(isStopPending(op)).toBe(true);
    expect(summarize(op)).toBe("Pausing dev setup after the current step…");
  });

  it("keeps the first request time when the customer clicks twice", () => {
    const op = newOp();
    requestStop(op);
    const first = op.control.stop.requestedAt;
    requestStop(op);
    expect(op.control.stop.requestedAt).toBe(first);
  });

  it("cancels immediately while parked on a prompt", () => {
    const op = newOp();
    requireInput(op, { code: "app-selection-required", message: "Pick one." });
    const result = applyStopRequest(op);
    expect(result).toEqual({ outcome: "cancelled", duplicate: false });
    expect(op.state).toBe("cancelled");
    expect(op.control.stop.boundary).toBe("input_prompt");
    expect(op.control.outcomes).toEqual([
      expect.objectContaining({ kind: "setup", state: "cancelled" })
    ]);
  });

  it("only records the request while an executor owns the operation", () => {
    const op = newOp();
    requireInput(op, { code: "app-selection-required", message: "Pick one." });
    setExecutionActive(op, true);
    expect(applyStopRequest(op).outcome).toBe("pending");
    expect(op.state).toBe("input_required");
  });

  it("returns the saved result for a repeated request", () => {
    const op = newOp();
    expect(applyStopRequest(op).outcome).toBe("pending");
    expect(applyStopRequest(op)).toEqual({
      outcome: "already_requested",
      duplicate: true
    });
    stopAtBoundary(op, "after-service-principal");
    expect(applyStopRequest(op).outcome).toBe("already_stopped");
  });

  it("refuses to stop an operation that already reached a terminal result", () => {
    const op = newOp();
    finishSucceeded(op);
    expect(applyStopRequest(op).outcome).toBe("terminal");
    expect(requestStop(op)).toBe(false);
    expect(shouldStop(op)).toBe(false);
  });

  it("names the boundary it stopped at and latches the cancellation", () => {
    const op = newOp();
    requestStop(op);
    stopAtBoundary(op, "after-role-assignment");
    expect(op.state).toBe("cancelled");
    expect(op.control.stop.acknowledgedAt).toBeTruthy();
    expect(op.control.stop.boundary).toBe("after-role-assignment");
    expect(op.terminal.reason).toBe("stopped-at-boundary");
    // A later failure cannot overwrite the customer's cancellation.
    finish(op, "failed", { failure: { code: "late", message: "too late" } });
    expect(op.state).toBe("cancelled");
  });

  it("keeps a paused stage paused when the pause settles, and Continue runs it again", () => {
    const op = newOp({ provider: "aws" });
    enterStage(op, STAGE_AUTHORIZE_IDENTITY);
    setStageState(op, STAGE_AUTHORIZE_IDENTITY, "paused");
    requestStop(op);
    stopAtBoundary(op, "after-aws-deploy-identity");
    expect(op.stages.map((stage) => [stage.id, stage.state])).toEqual([
      [STAGE_AUTHORIZE_IDENTITY, "paused"],
      [STAGE_CONFIGURE_ENVIRONMENT, "skipped"],
      [STAGE_VERIFY, "skipped"]
    ]);

    beginRetryAttempt(op, "setup");
    applySetupResumePoint(op, "aws_deploy_identity");
    expect(op.stages[0]).toEqual({
      id: STAGE_AUTHORIZE_IDENTITY,
      label: "Authorize deploy identity",
      state: "running"
    });
  });

  // Azure output is unchanged on purpose: only the AWS pause path sets paused.
  it.each([
    ["before any stage started", null, "skipped"],
    ["during Authorize deploy identity", STAGE_AUTHORIZE_IDENTITY, "succeeded"]
  ])(
    "keeps an Azure pause %s showing what it showed before",
    (_label, entered, verdict) => {
      const op = newOp();
      if (entered) enterStage(op, entered);
      requestStop(op);
      stopAtBoundary(op, "after-app-registration");
      expect(op.stages.map((stage) => stage.state)).toEqual([
        verdict,
        "skipped",
        "skipped"
      ]);
    }
  );

  it("loses the race to a continuation that was saved first", () => {
    const op = newOp();
    requireInput(op, { code: "app-selection-required", message: "Pick one." });
    requestStop(op);
    expect(
      canResumeInput(op, {
        code: "app-selection-required",
        checkpoint: "app-selection-required",
        repo: "contoso/store",
        environment: "dev",
        provider: "azure"
      })
    ).toBe(false);
  });

  it("honors a saved stop as soon as the extension restarts", () => {
    const op = newOp();
    requireInput(op, { code: "app-selection-required", message: "Pick one." });
    addSafeResumeRequest(op);
    requestStop(op);
    const restored = reconcileRestoredOperation(
      fromPersistedOperation(toPersistedOperation(op))
    );
    expect(restored.state).toBe("cancelled");
    expect(restored.recoveryState).toBe("stopped");
    expect(restored.control.stop.boundary).toBe("restart_recovery");
  });

  it("never cancels a delete operation through the restart stop boundary", () => {
    // A delete op exposes no stop control, but a stop recorded against it (via a
    // crafted request) must not be honored through the create-side cancel path
    // on restart: that would strand a half-deleted environment because the
    // delete recovery scheduler skips terminal records. The delete resume branch
    // owns the restart instead, keeping the op live and recoverable.
    const op = newDeleteOp();
    for (const stage of op.stages) {
      if (stage.id === op.currentStage) stage.state = "running";
    }
    requestStop(op);
    const restored = reconcileRestoredOperation(
      fromPersistedOperation(toPersistedOperation(op))
    );
    expect(restored.state).not.toBe("cancelled");
    expect(isTerminalState(restored.state)).toBe(false);
    expect(restored.recoveryState).toBe("interrupted");
  });
});

describe("command identity and idempotency", () => {
  it("builds keys from saved facts alone", () => {
    const input = {
      operationId: "op_1",
      kind: "retry_verification",
      attempt: 2,
      target: "verification"
    };
    expect(buildCommandId(input)).toBe(
      "op_1:retry_verification:2:verification"
    );
    // Rebuilt after a restart from the same saved facts, byte for byte.
    expect(buildCommandId({ ...input })).toBe(buildCommandId(input));
  });

  it("refuses a duplicate command and hands back the saved one", () => {
    const op = newOp();
    const first = acceptCommand(op, {
      kind: "retry_setup",
      attempt: 2,
      target: "setup"
    });
    const second = acceptCommand(op, {
      kind: "retry_setup",
      attempt: 2,
      target: "setup"
    });
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, duplicate: true });
    expect(second.command.commandId).toBe(first.command.commandId);
    expect(op.control.commands).toHaveLength(1);
    // The derived command id is the whole identity: no separate alias is saved
    // beside it that a restart could disagree with.
    expect(first.command).not.toHaveProperty("idempotencyKey");
    expect(op.control).not.toHaveProperty("idempotency");
  });

  it("distinguishes a new attempt from a repeated one", () => {
    const op = newOp();
    acceptCommand(op, { kind: "retry_setup", attempt: 2, target: "setup" });
    const next = acceptCommand(op, {
      kind: "retry_setup",
      attempt: 3,
      target: "setup"
    });
    expect(next.ok).toBe(true);
    expect(op.control.commands).toHaveLength(2);
  });

  it("tracks command progress without inventing an unknown state", () => {
    const op = newOp();
    const accepted = acceptCommand(op, {
      kind: "retry_cleanup",
      attempt: 1,
      target: "cleanup"
    });
    expect(
      setCommandState(op, accepted.command.commandId, "running")
    ).toMatchObject({ state: "running" });
    expect(
      setCommandState(op, accepted.command.commandId, "finished", "cleaned")
    ).toMatchObject({ state: "finished", outcome: "cleaned" });
    expect(
      setCommandState(op, accepted.command.commandId, "nonsense")
    ).toBeNull();
    expect(setCommandState(op, "missing", "running")).toBeNull();
    expect(latestCommand(op).completedAt).toBeTruthy();
    expect(latestCommand(newOp())).toBeNull();
  });
});

describe("schema version 2 migration", () => {
  it("loads a version 1 record with safe control defaults", () => {
    const op = newOp();
    const persisted = toPersistedOperation(op);
    delete persisted.control;
    persisted.schemaVersion = 1;
    const restored = fromPersistedOperation(persisted);
    expect(restored.schemaVersion).toBe(OPERATION_SCHEMA_VERSION);
    expect(restored.control).toEqual(createOperationControl());
    expect(restored.stopRequested).toBe(false);
  });

  it("rejects a record whose schema version is not supported", () => {
    const op = newOp();
    const persisted = toPersistedOperation(op);
    persisted.schemaVersion = 99;
    expect(() => fromPersistedOperation(persisted)).toThrow(
      "Invalid operation record."
    );
  });

  it("drops a command record whose saved shape cannot be trusted", () => {
    const control = readOperationControl({
      stop: { requestedAt: "2026-01-01T00:00:00.000Z" },
      attempts: { setup: "nonsense", verification: 3 },
      commands: [
        { kind: "not-a-command", commandId: "a", state: "accepted" },
        { kind: "stop", commandId: "", state: "accepted" },
        { kind: "stop", commandId: "c", state: "invented" },
        null,
        {
          kind: "stop",
          commandId: "ok",
          state: "accepted",
          attempt: 1,
          target: "operation"
        }
      ],
      outcomes: [
        { kind: "not-a-kind", state: "failed" },
        { kind: "setup", state: "" },
        { kind: "setup", attempt: 1, state: "failed_partial", code: "x" }
      ]
    });
    expect(control.commands.map((entry) => entry.commandId)).toEqual(["ok"]);
    expect(control.attempts).toEqual({
      setup: 1,
      verification: 3,
      cleanup: 0,
      deletion: 0
    });
    expect(control.outcomes).toHaveLength(1);
    expect(control.stop.acknowledgedAt).toBeNull();
    expect(readOperationControl(null)).toEqual(createOperationControl());
  });

  it("still loads a saved record that carries the retired idempotency fields", () => {
    const control = readOperationControl({
      attempts: { setup: 2, verification: 1, cleanup: 0 },
      commands: [
        {
          kind: "retry_setup",
          commandId: "op_1:retry_setup:2:setup",
          attempt: 2,
          target: "setup",
          idempotencyKey: "idem:op_1:retry_setup:2:setup",
          state: "accepted",
          acceptedAt: "2026-01-01T00:00:00.000Z",
          completedAt: null,
          outcome: null
        }
      ],
      idempotency: { "idem:op_1:retry_setup:2:setup": "setup" },
      outcomes: []
    });

    expect(control.commands).toEqual([
      {
        kind: "retry_setup",
        commandId: "op_1:retry_setup:2:setup",
        attempt: 2,
        target: "setup",
        state: "accepted",
        acceptedAt: "2026-01-01T00:00:00.000Z",
        completedAt: null,
        outcome: null
      }
    ]);
    expect(control).not.toHaveProperty("idempotency");
    expect(control.attempts.setup).toBe(2);
  });

  it("restores the durable deletion retry command and attempt history", () => {
    const control = readOperationControl({
      attempts: { setup: 1, verification: 0, cleanup: 0, deletion: 2 },
      commands: [
        {
          kind: "retry_deletion",
          commandId: "op_delete:retry_deletion:2:delete_federated_credential",
          attempt: 2,
          target: "delete_federated_credential",
          state: "running",
          acceptedAt: "2026-01-01T00:00:00.000Z",
          completedAt: null,
          outcome: null
        }
      ],
      outcomes: [
        {
          kind: "deletion",
          attempt: 1,
          state: "failed_partial",
          code: "credential-delete-failed",
          recordedAt: "2026-01-01T00:00:00.000Z"
        }
      ]
    });

    expect(control.attempts.deletion).toBe(2);
    expect(control.commands).toEqual([
      expect.objectContaining({
        kind: "retry_deletion",
        state: "running",
        attempt: 2
      })
    ]);
    expect(control.outcomes).toEqual([
      expect.objectContaining({
        kind: "deletion",
        state: "failed_partial",
        code: "credential-delete-failed"
      })
    ]);
  });

  it("creates the control record on demand for a legacy in-memory operation", () => {
    const op = newOp();
    delete op.control;
    expect(getOperationControl(op)).toEqual(createOperationControl());
    expect(getOperationControl(null)).toBeNull();
  });
});

describe("retry eligibility", () => {
  it("classifies only the failures this code produces as retryable", () => {
    const merge = verifiableOp();
    requireMerge(merge);
    expect(classifyVerificationRetry(merge)).toBe(
      "workflow-installation-pending"
    );

    const rbac = verifiableOp();
    finish(rbac, "failed_partial", {
      failure: { code: "verify-run-rbac-failed" }
    });
    expect(classifyVerificationRetry(rbac)).toBe("azure-rbac-propagation");

    const otherRunFailure = verifiableOp();
    finish(otherRunFailure, "failed_partial", {
      failure: { code: "verify-run-failed" }
    });
    expect(classifyVerificationRetry(otherRunFailure)).toBe(
      "verification-run-failed"
    );

    const expired = verifiableOp();
    finish(expired, "failed_partial", {
      failure: { code: "verification-tracking-expired" }
    });
    expect(classifyVerificationRetry(expired)).toBe(
      "verification-tracking-expired"
    );

    const unavailableAccount = verifiableOp();
    finish(unavailableAccount, "failed_partial", {
      failure: { code: "verification-retry-github-account-unavailable" }
    });
    expect(classifyVerificationRetry(unavailableAccount)).toBe(
      "github-account-unavailable"
    );

    const baselineFailure = verifiableOp();
    finish(baselineFailure, "failed_partial", {
      failure: { code: "verify-dispatch-baseline-failed" }
    });
    expect(classifyVerificationRetry(baselineFailure)).toBe(
      "verification-baseline-failed"
    );

    const persistenceFailure = verifiableOp();
    finish(persistenceFailure, "failed_partial", {
      failure: { code: "verification-retry-persist-failed" }
    });
    expect(classifyVerificationRetry(persistenceFailure)).toBe(
      "verification-persist-failed"
    );

    const unknown = verifiableOp();
    finish(unknown, "failed_partial", { failure: { code: "who-knows" } });
    expect(classifyVerificationRetry(unknown)).toBeNull();
    expect(classifyVerificationRetry(null)).toBeNull();
    expect(canRetryVerification(unknown)).toMatchObject({
      ok: false,
      code: "verification-retry-not-retryable"
    });
  });

  it("allows verification retry only with complete saved provenance", () => {
    const op = verifiableOp();
    requireMerge(op);
    expect(canRetryVerification(op)).toMatchObject({
      ok: true,
      classification: "workflow-installation-pending",
      requiresMergedPullRequest: true,
      pullRequestUrl: "https://github.com/contoso/store/pull/7"
    });

    const noIdentity = verifiableOp();
    noIdentity.verification.workflow = "";
    requireMerge(noIdentity);
    expect(canRetryVerification(noIdentity)).toMatchObject({
      ok: false,
      code: "verification-provenance-incomplete"
    });

    const noGitHubIdentity = verifiableOp();
    noGitHubIdentity.context = {};
    requireMerge(noGitHubIdentity);
    expect(canRetryVerification(noGitHubIdentity)).toMatchObject({
      ok: false,
      code: "verification-provenance-incomplete"
    });

    const noCloudIdentity = verifiableOp();
    noCloudIdentity.setupArtifacts.azureApp.appId = null;
    noCloudIdentity.setupArtifacts.servicePrincipal.appId = null;
    requireMerge(noCloudIdentity);
    expect(canRetryVerification(noCloudIdentity).ok).toBe(false);

    expect(canRetryVerification(null)).toMatchObject({
      ok: false,
      code: "unknown-operation"
    });
    expect(canRetryVerification(newOp())).toMatchObject({
      ok: false,
      code: "operation-active"
    });
  });

  it("continues a setup only when the ledger proves what it owns", () => {
    const op = newOp();
    addSafeResumeRequest(op);
    recordAzureApp(op, { state: "created", appId: "app-1" });
    finish(op, "failed_partial", { failure: { code: "operation-stalled" } });
    expect(canRetrySetup(op)).toMatchObject({
      ok: true,
      resumeFrom: "service_principal"
    });

    const ambiguous = newOp();
    addSafeResumeRequest(ambiguous);
    recordGitHubEnvironment(ambiguous, {
      state: "created_candidate",
      repo: "contoso/store",
      name: "dev"
    });
    finish(ambiguous, "failed_partial", { failure: { code: "x" } });
    expect(canRetrySetup(ambiguous)).toMatchObject({
      ok: false,
      code: "setup-retry-ownership-ambiguous"
    });

    const noRequest = newOp();
    finish(noRequest, "failed_partial", { failure: { code: "x" } });
    expect(canRetrySetup(noRequest)).toMatchObject({
      ok: false,
      code: "setup-retry-request-missing"
    });

    const succeeded = newOp();
    addSafeResumeRequest(succeeded);
    finishSucceeded(succeeded);
    expect(canRetrySetup(succeeded)).toMatchObject({
      ok: false,
      code: "setup-retry-not-retryable"
    });
    expect(canRetrySetup(null)).toMatchObject({ code: "unknown-operation" });
    expect(canRetrySetup(newOp())).toMatchObject({ code: "operation-active" });
  });

  it("refuses to continue past a cleanup target it could not identify", () => {
    const op = newOp();
    addSafeResumeRequest(op);
    warnedCleanup(op, [
      {
        artifactType: "role_assignment",
        target: "Contributor @ /subscriptions/sub",
        outcome: "skipped",
        detail: "Missing the Service Principal object id."
      }
    ]);
    finish(op, "failed_partial", { failure: { code: "x" } });
    expect(ambiguousSetupOwnership(op.setupArtifacts)).toContain(
      "Service Principal object id"
    );
    expect(canRetrySetup(op).ok).toBe(false);
    expect(ambiguousSetupOwnership(null)).toContain("ledger is missing");
  });

  it("names the first step the ledger does not prove finished", () => {
    const op = newOp();
    expect(nextIncompleteSetupStep(op)).toBe("azure_app");
    recordAzureApp(op, { state: "reused", appId: "a" });
    recordServicePrincipal(op, { state: "reused", appId: "a" });
    expect(nextIncompleteSetupStep(op)).toBe("federated_credentials");
    recordCreatedFederatedCredential(op, { name: "n", subject: "s" });
    expect(nextIncompleteSetupStep(op)).toBe("role_assignments");
    recordCreatedRoleAssignment(op, { role: "Contributor", scope: "/subs" });
    expect(nextIncompleteSetupStep(op)).toBe("github_environment");
    recordGitHubEnvironment(op, { state: "created", repo: "r", name: "dev" });
    expect(nextIncompleteSetupStep(op)).toBe("workflow_commit");
    recordCommittedWorkflowFile(op, {
      path: ".github/workflows/verify.yml",
      mode: "default_branch",
      branch: "main"
    });
    expect(nextIncompleteSetupStep(op)).toBe("verification");
    expect(nextIncompleteSetupStep(null)).toBe("azure_app");

    const aws = createOperation({
      provider: "aws",
      repo: "contoso/store",
      environment: "dev"
    });
    expect(nextIncompleteSetupStep(aws)).toBe("aws_deploy_identity");
  });

  describe("an AWS continuation", () => {
    const awsOp = () =>
      createOperation({
        provider: "aws",
        repo: "contoso/store",
        environment: "dev",
        stages: buildStages({ includeIdentity: true })
      });

    it("resumes from Authorize deploy identity wherever setup stopped, because it takes the lock again", () => {
      const op = awsOp();
      expect(nextIncompleteSetupStep(op)).toBe("aws_deploy_identity");
      recordGitHubEnvironment(op, { state: "created", repo: "r", name: "dev" });
      expect(nextIncompleteSetupStep(op)).toBe("aws_deploy_identity");
      recordCommittedWorkflowFile(op, {
        path: ".github/workflows/verify.yml",
        mode: "default_branch",
        branch: "main"
      });
      expect(nextIncompleteSetupStep(op)).toBe("aws_deploy_identity");
      expect(setupStepLabel("aws_deploy_identity")).toBe(
        "Authorize the deploy identity"
      );
    });

    it("keeps the ledger walk when there is no identity stage to rerun", () => {
      const op = createOperation({
        provider: "aws",
        repo: "contoso/store",
        environment: "dev",
        stages: buildStages({ includeIdentity: false })
      });
      expect(nextIncompleteSetupStep(op)).toBe("github_environment");
    });

    it("keeps monitoring the saved run after a restart at Verify credentials", () => {
      const op = addSafeResumeRequest(awsOp());
      recordGitHubEnvironment(op, { state: "created", repo: "r", name: "dev" });
      recordCommittedWorkflowFile(op, {
        path: ".github/workflows/verify.yml",
        mode: "default_branch",
        branch: "main"
      });
      enterStage(op, STAGE_VERIFY);
      pauseForProviderRestart(op);
      // The resume point and the scheduled monitor come from one answer.
      expect(canContinueSetup(op)).toMatchObject({
        ok: true,
        resumeFrom: "verification",
        recoveredVerification: true
      });
      expect(nextIncompleteSetupStep(op, { recoveredVerification: true })).toBe(
        "verification"
      );

      // Any other stop at Verify credentials still reruns the identity.
      const stopped = addSafeResumeRequest(awsOp());
      enterStage(stopped, STAGE_VERIFY);
      requestStop(stopped);
      stopAtBoundary(stopped, "verification-observation");
      expect(canContinueSetup(stopped)).toMatchObject({
        ok: true,
        resumeFrom: "aws_deploy_identity",
        recoveredVerification: false
      });
    });

    it("positions Continue on Authorize deploy identity with every later stage pending", () => {
      const op = awsOp();
      recordGitHubEnvironment(op, { state: "created", repo: "r", name: "dev" });
      enterStage(op, STAGE_CONFIGURE_ENVIRONMENT);
      requestStop(op);
      stopAtBoundary(op, "after-github-environment");

      expect(applySetupResumePoint(op, nextIncompleteSetupStep(op))).toEqual({
        resumeFrom: "aws_deploy_identity",
        stage: STAGE_AUTHORIZE_IDENTITY,
        runIdentity: true,
        runEnvironment: true
      });
      expect(op.stages.map((stage) => [stage.id, stage.state])).toEqual([
        [STAGE_AUTHORIZE_IDENTITY, "running"],
        [STAGE_CONFIGURE_ENVIRONMENT, "pending"],
        [STAGE_VERIFY, "pending"]
      ]);
      expect(op.currentStage).toBe(STAGE_AUTHORIZE_IDENTITY);
    });
  });

  it("retries only unresolved resources Radius proved it created", () => {
    const op = newOp();
    recordAzureApp(op, { state: "created", appId: "app-1" });
    recordGitHubEnvironment(op, {
      state: "reused",
      repo: "contoso/store",
      name: "dev"
    });
    warnedCleanup(op, [
      {
        artifactType: "azure_app",
        target: "radius (app-1)",
        outcome: "warning",
        detail: "Azure CLI returned 429."
      },
      {
        artifactType: "github_environment",
        target: "contoso/store:dev",
        outcome: "warning",
        detail: "Reused environment."
      },
      {
        artifactType: "role_assignment",
        target: "Contributor @ /subs",
        outcome: "skipped",
        detail: "Missing object id."
      },
      {
        artifactType: "service_principal",
        target: "sp",
        outcome: "deleted",
        detail: null
      }
    ]);
    finish(op, "failed_partial", { failure: { code: "x" } });
    expect(unresolvedCleanupTargets(op)).toEqual([
      {
        artifactType: "azure_app",
        target: "radius (app-1)",
        identity: "app-1",
        key: "azure_app#app-1",
        detail: "Azure CLI returned 429."
      }
    ]);
    const eligibility = canRetryCleanup(op);
    expect(eligibility).toMatchObject({ ok: true });
    expect(eligibility.target).toBe(
      rollbackArtifactIdentity(eligibility.targets)
    );
    expect(unresolvedCleanupTargets(null)).toEqual([]);
  });

  it("never repeats a cleanup mutation whose provider outcome is unknown", () => {
    const op = newOp();
    recordAzureApp(op, { state: "created", appId: "app-1" });
    warnedCleanup(op, [
      {
        artifactType: "azure_app",
        target: "radius (app-1)",
        outcome: "warning",
        detail:
          "Outcome unknown after provider timeout; Radius will not repeat this delete blindly. The exact provider identity is still present."
      }
    ]);
    finish(op, "failed_partial", { failure: { code: "x" } });

    expect(canRetryCleanup(op)).toMatchObject({
      ok: false,
      code: "cleanup-retry-outcome-unknown"
    });
  });

  it("never offers cleanup retry when the committed workflows cannot be proven unchanged", () => {
    const op = newOp();
    recordAzureApp(op, { state: "created", appId: "app-1" });
    // A file recorded without its blob and content digests — the shape every
    // record written before provenance existed still has.
    recordCommittedWorkflowFile(op, {
      path: ".github/workflows/verify.yml",
      mode: "default_branch",
      branch: "main"
    });
    warnedCleanup(op, [
      {
        artifactType: "azure_app",
        target: "radius (app-1)",
        outcome: "warning",
        detail: "failed"
      }
    ]);
    finish(op, "failed_partial", { failure: { code: "x" } });
    expect(canRetryCleanup(op)).toMatchObject({
      ok: false,
      code: "cleanup-retry-provenance-incomplete"
    });
  });

  it("offers the rollback retry for a workflow file a blocked pass could not read", () => {
    const op = newOp();
    recordCommittedWorkflowFile(op, provenWorkflowFile());
    warnedCleanup(op, [
      {
        artifactType: "workflow_file",
        target: ".github/workflows/radius-verify-credentials.yml on main",
        identity: "main:.github/workflows/radius-verify-credentials.yml",
        outcome: "warning",
        detail: "Radius could not read the file from GitHub: HTTP 500"
      }
    ]);
    finish(op, "failed_partial", {
      failure: { code: "setup-rollback-blocked" }
    });

    // A read that failed is retryable; the file is still in the ledger, so the
    // retry can prove ownership of exactly that target again.
    expect(unresolvedCleanupTargets(op)).toEqual([
      {
        artifactType: "workflow_file",
        target: ".github/workflows/radius-verify-credentials.yml on main",
        identity: "main:.github/workflows/radius-verify-credentials.yml",
        key: "workflow_file#main:.github/workflows/radius-verify-credentials.yml",
        detail: "Radius could not read the file from GitHub: HTTP 500"
      }
    ]);
    expect(canRetryCleanup(op)).toMatchObject({ ok: true });
  });

  it.each([
    [
      "a service principal keyed on the application alone",
      (op) =>
        recordServicePrincipal(op, {
          state: "created",
          appId: "app-1",
          objectId: "sp-1"
        }),
      {
        artifactType: "service_principal",
        target: "app-1",
        identity: "app-1"
      },
      "service_principal#sp-1|app-1"
    ],
    [
      "a GitHub environment keyed on repo and name alone",
      (op) =>
        recordGitHubEnvironment(op, {
          state: "created",
          repo: "contoso/store",
          name: "dev",
          providerId: "1234567"
        }),
      {
        artifactType: "github_environment",
        target: "contoso/store:dev",
        identity: "contoso/store:dev"
      },
      "github_environment#1234567|contoso/store:dev"
    ]
  ])(
    "retries %s that an earlier version recorded before the provider id led",
    (_name, record, result, expectedKey) => {
      const op = newOp();
      record(op);
      warnedCleanup(op, [
        {
          ...result,
          outcome: "warning",
          detail: "The provider was unreachable."
        }
      ]);
      finish(op, "failed_partial", { failure: { code: "setup-failed" } });

      // Refusing the older identity would leave the artifact claimed by a
      // record nothing can ever match, so it could never be removed.
      expect(unresolvedCleanupTargets(op)).toMatchObject([
        { artifactType: result.artifactType, key: expectedKey }
      ]);
    }
  );

  it("still refuses a recorded identity that names a different artifact", () => {
    const op = newOp();
    recordServicePrincipal(op, {
      state: "created",
      appId: "app-1",
      objectId: "sp-1"
    });
    warnedCleanup(op, [
      {
        artifactType: "service_principal",
        target: "app-2",
        identity: "app-2",
        outcome: "warning",
        detail: "Entra was unreachable."
      }
    ]);
    finish(op, "failed_partial", { failure: { code: "setup-failed" } });

    expect(unresolvedCleanupTargets(op)).toEqual([]);
  });

  it("drops a workflow retry target the ledger no longer holds", () => {
    const op = newOp();
    recordCommittedWorkflowFile(op, provenWorkflowFile());
    warnedCleanup(op, [
      {
        artifactType: "workflow_file",
        target: ".github/workflows/radius-deploy.yml on main",
        identity: "main:.github/workflows/radius-deploy.yml",
        outcome: "warning",
        detail: "HTTP 500"
      }
    ]);
    finish(op, "failed_partial", {
      failure: { code: "setup-rollback-blocked" }
    });

    expect(unresolvedCleanupTargets(op)).toEqual([]);
  });

  it("offers cleanup retry after a post-commit rollback left a resource behind", () => {
    const op = newOp();
    recordAzureApp(op, { state: "created", appId: "app-1" });
    recordCommittedWorkflowFile(op, provenWorkflowFile());
    warnedCleanup(op, [
      {
        artifactType: "azure_app",
        target: "radius (app-1)",
        identity: "app-1",
        outcome: "warning",
        detail: "Azure CLI returned 429."
      }
    ]);
    finish(op, "failed_partial", { failure: { code: "x" } });
    expect(canRetryCleanup(op)).toMatchObject({
      ok: true,
      code: "cleanup-retry-allowed"
    });
  });

  it("refuses cleanup retry when nothing is unresolved", () => {
    const op = newOp();
    recordAzureApp(op, { state: "created", appId: "app-1" });
    recordCleanupPass(op, "succeeded", [
      {
        artifactType: "azure_app",
        target: "radius (app-1)",
        outcome: "deleted",
        detail: null
      }
    ]);
    finish(op, "failed_partial", { failure: { code: "x" } });
    expect(canRetryCleanup(op)).toMatchObject({
      ok: false,
      code: "cleanup-retry-not-retryable"
    });
    expect(canRetryCleanup(null)).toMatchObject({ code: "unknown-operation" });
    expect(canRetryCleanup(newOp())).toMatchObject({
      code: "operation-active"
    });
  });
});

describe("retry transitions", () => {
  it("keeps the prior verdict in history while reopening the record", () => {
    const op = verifiableOp();
    requireMerge(op);
    const attempt = beginRetryAttempt(op, "verification");
    expect(attempt).toBe(1);
    expect(op.state).toBe("running");
    expect(op.endedAt).toBeNull();
    expect(op.terminal).toBeNull();
    expect(op.control.outcomes).toEqual([
      expect.objectContaining({
        kind: "verification",
        state: "action_required",
        code: "pr-merge-required"
      })
    ]);
    // Reopened, so the next terminal result latches normally again.
    finishSucceeded(op);
    expect(op.state).toBe("succeeded");
  });

  it("restores the closed record when the retry could not be saved", () => {
    const op = newOp();
    addSafeResumeRequest(op);
    finish(op, "failed_partial", { failure: { code: "operation-stalled" } });
    const snapshot = snapshotRetryState(op);
    beginRetryAttempt(op, "setup");
    rollbackRetryAttempt(op, snapshot);
    expect(op.state).toBe("failed_partial");
    expect(op.failure.code).toBe("operation-stalled");
    expect(op.control.attempts.setup).toBe(1);
    expect(op.control.outcomes).toEqual([]);
    expect(rollbackRetryAttempt(op, null)).toBe(op);
    expect(beginRetryAttempt(op, "not-a-kind")).toBe(0);
  });

  it("clears a stale stop request so the retry is not cancelled at once", () => {
    const op = newOp();
    addSafeResumeRequest(op);
    requestStop(op);
    stopAtBoundary(op, "after-app-registration");
    beginRetryAttempt(op, "setup");
    expect(shouldStop(op)).toBe(false);
    expect(op.control.stop.requestedAt).toBeNull();
  });
});

describe("action projection", () => {
  it("offers stop while the operation is live and names the boundary rule", () => {
    const op = newOp();
    const [stop] = projectOperationActions(op);
    expect(stop).toMatchObject({
      id: "stop",
      kind: "stop",
      method: "POST",
      pending: false
    });
    expect(stop.path).toBe(
      `/api/operations/${encodeURIComponent(op.operationId)}/stop`
    );
    expect(stop.description).toContain("before the next step");
    requestStop(op);
    expect(projectOperationActions(op)[0].pending).toBe(true);
  });

  it("offers no setup or pause controls for a live delete operation", () => {
    const running = newDeleteOp();
    expect(projectOperationActions(running)).toEqual([]);
    requestStop(running);
    expect(projectOperationActions(running)).toEqual([]);
  });

  it("offers only Retry deletion when teardown has unfinished stages", () => {
    const failed = newDeleteOp();
    enterStage(failed, failed.stages[0].id);
    setStageState(failed, failed.stages[0].id, "failed");
    finish(failed, "failed_partial", {
      failure: { code: "operation-stalled" }
    });
    expect(projectOperationActions(failed)).toEqual([
      expect.objectContaining({
        id: "retry-deletion",
        kind: "retry_deletion",
        label: "Retry Deletion",
        path: `/api/operations/${failed.operationId}/retry/deletion`,
        requiresConfirmation: false,
        resumeFrom: failed.stages[0].id
      })
    ]);

    const succeeded = newDeleteOp();
    for (const stage of succeeded.stages) stage.state = "succeeded";
    finishSucceeded(succeeded);
    expect(projectOperationActions(succeeded)).toEqual([]);
  });

  it("projects deletion language even when legacy setup commands are present", () => {
    const failed = newDeleteOp();
    enterStage(failed, failed.stages[0].id);
    setStageState(failed, failed.stages[0].id, "failed");
    failed.control.commands.push({
      kind: "retry_setup",
      commandId: `${failed.operationId}:retry_setup:2:setup`,
      attempt: 2,
      target: "setup",
      state: "finished",
      acceptedAt: failed.startedAt,
      completedAt: failed.startedAt,
      outcome: "failed_partial"
    });
    finish(failed, "failed_partial", {
      failure: { code: "radius-env-delete-failed" }
    });

    expect(projectOperationHeadline(failed)).toEqual({
      code: "deletion-incomplete",
      title: "Deletion could not continue",
      message:
        "Radius stopped at Delete Radius environment. Review the error, then retry deletion. Completed stages will be skipped."
    });
    expect(projectActionGuidance(failed)).toEqual([]);
  });

  it("projects an active deletion retry before generic deletion progress", () => {
    const op = newDeleteOp();
    op.control.commands.push({
      kind: "retry_deletion",
      commandId: `${op.operationId}:retry_deletion:1:${op.stages[0].id}`,
      attempt: 1,
      target: op.stages[0].id,
      state: "accepted",
      acceptedAt: op.startedAt,
      completedAt: null,
      outcome: null
    });

    expect(projectNextTransition(op)).toEqual({
      code: "retrying-deletion",
      message: "Retrying the unfinished environment deletion steps…"
    });
  });

  it("resets only unfinished delete stages for a retry", () => {
    const op = newDeleteOp();
    op.stages[0].state = "succeeded";
    op.stages[1].state = "failed";
    op.stages[2].state = "skipped";
    op.stages[3].state = "failed";
    op.stages[4].state = "succeeded";
    addStep(op, {
      stage: op.stages[0].id,
      kind: "mutation",
      label: "Radius environment deleted",
      state: "succeeded"
    });
    addStep(op, {
      stage: op.stages[1].id,
      kind: "warning",
      label: "Credential delete failed",
      state: "warning"
    });
    finish(op, "failed_partial", {
      failure: { code: "credential-delete-failed" }
    });

    expect(canRetryDeletion(op)).toMatchObject({
      ok: true,
      resumeFrom: op.stages[1].id
    });
    beginRetryAttempt(op, "deletion");
    applyDeletionRetry(op);

    expect(op.stages.map((stage) => stage.state)).toEqual([
      "succeeded",
      "pending",
      "pending",
      "pending",
      "succeeded"
    ]);
    expect(op.currentStage).toBe(op.stages[1].id);
    expect(op.steps.map((step) => step.label)).toEqual([
      "Radius environment deleted"
    ]);
    expect(op.control.attempts.deletion).toBe(1);
  });

  describe("a deletion that finished everything but its AWS lock release", () => {
    const LOCK = {
      policyArn: "arn:aws:iam::123456789012:policy/radius-lock-deploy",
      policyId: "LOCK1"
    };
    function finishedWithLock() {
      const op = newDeleteOp();
      for (const stage of op.stages) stage.state = "succeeded";
      setContext(op, { awsDeployIdentityLock: LOCK });
      addStep(op, {
        stage: op.stages[0].id,
        kind: "mutation",
        label: "Radius environment deleted",
        state: "succeeded"
      });
      addStep(op, {
        stage: op.stages[0].id,
        kind: "warning",
        label: "Could not release the lock on the IAM role",
        warning: { code: "aws-lock-release-failed", message: "denied" }
      });
      finish(op, "succeeded_with_warnings");
      return op;
    }

    it("offers a retry of only the lock, reopening no stage", () => {
      const op = finishedWithLock();

      expect(canRetryDeletion(op)).toMatchObject({
        ok: true,
        resumeFrom: STAGE_DELETE_AWS_ROLE_ACCESS
      });
      beginRetryAttempt(op, "deletion");
      applyDeletionRetry(op);

      expect(op.stages.every((stage) => stage.state === "succeeded")).toBe(
        true
      );
      // The release is repeated, so its old failure goes; the rest stays.
      expect(op.steps.map((step) => step.label)).toEqual([
        "Radius environment deleted"
      ]);
    });

    it("offers no retry once the lock is no longer recorded", () => {
      const op = finishedWithLock();
      setContext(op, { awsDeployIdentityLock: null });

      expect(canRetryDeletion(op)).toMatchObject({
        ok: false,
        code: "deletion-retry-nothing-unresolved"
      });
    });

    it("keeps a lock release failure when no lock is recorded to retry", () => {
      const op = finishedWithLock();
      op.stages[1].state = "failed";
      setContext(op, { awsDeployIdentityLock: null });
      beginRetryAttempt(op, "deletion");
      applyDeletionRetry(op);

      expect(op.steps.map((step) => step.label)).toContain(
        "Could not release the lock on the IAM role"
      );
    });
  });

  it("explains the immediate stop while a prompt is open", () => {
    const op = newOp();
    requireInput(op, { code: "app-selection-required", message: "Pick one." });
    expect(projectOperationActions(op)[0].description).toContain("immediately");
  });

  it("offers verification retry after a pull-request handoff", () => {
    const op = verifiableOp();
    requireMerge(op);
    const actions = projectOperationActions(op);
    expect(actions.map((action) => action.id)).toEqual([
      "retry-verification",
      "exit-setup"
    ]);
    expect(actions[0]).toMatchObject({
      path: `/api/operations/${encodeURIComponent(op.operationId)}/retry/verification`,
      requiresMergedPullRequest: true
    });
    // Deployment stays a separate customer action.
    expect(JSON.stringify(actions)).not.toContain("deploy");
  });

  it("offers setup and cleanup retries for a partial failure", () => {
    const op = newOp();
    addSafeResumeRequest(op);
    recordAzureApp(op, { state: "created", appId: "app-1" });
    warnedCleanup(op, [
      {
        artifactType: "azure_app",
        target: "radius (app-1)",
        outcome: "warning",
        detail: "Azure CLI returned 429."
      }
    ]);
    finish(op, "failed_partial", { failure: { code: "operation-stalled" } });
    expect(projectOperationActions(op).map((action) => action.id)).toEqual([
      "retry-setup",
      "retry-cleanup",
      "exit-setup"
    ]);
    expect(projectOperationActions(null)).toEqual([]);
  });

  it("names an automatic transition for every non-terminal view", () => {
    const running = newOp();
    expect(projectNextTransition(running).code).toBe("running");
    requestStop(running);
    expect(projectNextTransition(running).code).toBe("stopping");

    const waiting = newOp();
    requireInput(waiting, { code: "app-selection-required", message: "?" });
    expect(projectNextTransition(waiting).code).toBe("awaiting-input");

    const verifying = verifiableOp();
    expect(projectNextTransition(verifying).code).toBe(
      "monitoring-verification"
    );

    finishSucceeded(verifying);
    expect(projectNextTransition(verifying)).toBeNull();
    expect(projectNextTransition(null)).toBeNull();
  });

  it("gives a terminal record either an action or a described outcome", () => {
    const op = newOp();
    finishSucceeded(op);
    const view = toClientView(op);
    expect(view.actions).toEqual([]);
    expect(view.nextTransition).toBeNull();
    expect(view.terminalState).toBe("succeeded");
    expect(view.summary).toBeTruthy();
  });
});

describe("partial-state summary", () => {
  it("separates retained, reused, cleaned, and manual work after a stop", () => {
    const op = newOp();
    addSafeResumeRequest(op);
    recordAzureApp(op, {
      state: "created",
      appId: "app-1",
      displayName: "radius-contoso-store"
    });
    recordServicePrincipal(op, { state: "reused", appId: "app-1" });
    recordCreatedRoleAssignment(op, {
      role: "Contributor",
      scope: "/subscriptions/sub",
      principalObjectId: "sp-1"
    });
    ledgerEnvironment(op, "created_candidate");
    warnedCleanup(op, [
      {
        artifactType: "role_assignment",
        target: "Contributor @ /subscriptions/sub",
        outcome: "deleted",
        detail: null
      }
    ]);
    requestStop(op);
    stopAtBoundary(op, "after-role-assignment");
    const summary = projectCleanupSummary(op);
    expect(summary.cleaned).toEqual([
      {
        kind: "role_assignment",
        target: "Contributor @ /subscriptions/sub",
        outcome: "deleted"
      }
    ]);
    expect(summary.reused).toEqual([
      {
        kind: "service_principal",
        target: "Service Principal for radius-contoso-store (app-1)",
        detail:
          "Radius did not create this Service Principal during this attempt, so it is left exactly as it was found."
      }
    ]);
    expect(summary.manualActionRequired).toEqual([
      expect.objectContaining({
        kind: "github_environment",
        target: "contoso/store:dev"
      })
    ]);
    expect(
      summary.retainedArtifacts.concat(summary.created).map((e) => e.target)
    ).toContain("radius-contoso-store (app-1)");
  });

  it("keeps committed workflow files out of the removable groups", () => {
    const op = newOp();
    recordCommittedWorkflowFile(op, {
      path: ".github/workflows/verify.yml",
      mode: "pull_request",
      branch: "radius-setup"
    });
    finish(op, "failed_partial", { failure: { code: "x" } });
    const summary = projectCleanupSummary(op);
    expect(summary.retainedArtifacts).toEqual([
      {
        kind: "workflow_file",
        target: ".github/workflows/verify.yml on radius-setup"
      }
    ]);
    expect(summary.created).toEqual([]);
    expect(summary.cleaned).toEqual([]);
  });

  it("stays silent for an operation with nothing to report", () => {
    expect(projectCleanupSummary(newOp())).toBeNull();
    expect(projectCleanupSummary(null)).toBeNull();
  });
});

describe("repository lock", () => {
  it("keeps the lock for the retrying operation and refuses another attempt", () => {
    operations.clear();
    const op = newOp();
    addSafeResumeRequest(op);
    operations.start(op);
    finish(op, "failed_partial", { failure: { code: "operation-stalled" } });
    // A terminal record that nobody is continuing does not hold the lock.
    expect(operations.running("contoso/store")).toBeNull();

    beginRetryAttempt(op, "setup");
    expect(operations.acquireForRetry(op)).toMatchObject({ ok: true });
    expect(operations.running("contoso/store").operationId).toBe(
      op.operationId
    );
    expect(operations.start(newOp()).ok).toBe(false);

    const other = newOp();
    expect(operations.acquireForRetry(other)).toMatchObject({
      ok: false,
      conflict: expect.objectContaining({ operationId: op.operationId })
    });

    stopAtBoundary(op, "after-role-assignment");
    expect(operations.running("contoso/store")).toBeNull();
    operations.clear();
  });

  it("releases the lock by settling a record nobody is driving", () => {
    operations.clear();
    const op = newOp();
    operations.start(op);
    op.lastActivityAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    reconcileOperationLifecycle(op);
    expect(op.state).toBe("failed_partial");
    expect(op.failure.code).toBe("operation-stalled");
    expect(operations.running("contoso/store")).toBeNull();
    operations.clear();
  });

  it("settles a stale record that already carried a stop as a cancellation", () => {
    const op = newOp();
    requestStop(op);
    op.lastActivityAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    reconcileOperationLifecycle(op);
    expect(op.state).toBe("cancelled");
    expect(op.control.stop.boundary).toBe("stale_reconciliation");
  });

  it("does not terminalize a stale record while its executor is still active", () => {
    const op = newOp();
    op.lastActivityAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    setExecutionActive(op, true);

    reconcileOperationLifecycle(op);

    expect(op.state).toBe("running");
    expect(op.endedAt).toBeNull();
  });

  it("settles an expired prompt as a partial failure the customer can act on", () => {
    const op = newOp();
    addSafeResumeRequest(op);
    requireInput(op, { code: "app-selection-required", message: "?" });
    op.inputRequired.requestedAt = new Date(
      Date.now() - 2 * 60 * 60 * 1000
    ).toISOString();
    reconcileOperationLifecycle(op);
    expect(op.state).toBe("failed_partial");
    expect(op.failure.code).toBe("operation-input-expired");
  });

  it("cancels a prompt as soon as a stop recorded mid-flight can be honored", () => {
    operations.clear();
    const op = newOp();
    operations.start(op);
    requireInput(op, { code: "app-selection-required", message: "Pick one." });
    // The executor was still unwinding, so the stop could only be recorded.
    setExecutionActive(op, true);
    expect(applyStopRequest(op).outcome).toBe("pending");
    expect(op.state).toBe("input_required");
    // Once the prompt is genuinely idle, the next read honors it — the customer
    // never has to wait for a stale-record timer.
    op.executionActive = false;
    expect(operations.latest("contoso/store").state).toBe("cancelled");
    expect(op.control.stop.boundary).toBe("input_prompt");
    operations.clear();
  });

  it("leaves a live record alone", () => {
    const op = newOp();
    expect(reconcileOperationLifecycle(op)).toBe(op);
    expect(op.state).toBe("running");
    expect(reconcileOperationLifecycle(null)).toBeNull();
  });
});

describe("control record guard rails", () => {
  it("refuses to act on a missing operation", () => {
    expect(applyStopRequest(null)).toEqual({
      outcome: "terminal",
      duplicate: false
    });
    expect(stopAtBoundary(null, "x")).toBeNull();
    expect(acceptCommand(null, { kind: "stop", attempt: 1 })).toEqual({
      ok: false,
      duplicate: false,
      command: null
    });
    expect(findCommand(null, "id")).toBeNull();
    expect(setCommandState(null, "id", "running")).toBeNull();
    expect(isStopPending(null)).toBe(false);
  });

  it("refuses an outcome for an attempt kind it does not model", () => {
    const op = newOp();
    expect(getOperationControl(op) && beginRetryAttempt(op, "deployment")).toBe(
      0
    );
    expect(op.control.outcomes).toEqual([]);
  });

  it("keeps the command and outcome histories bounded", () => {
    const op = newOp();
    for (let attempt = 1; attempt <= 25; attempt += 1) {
      acceptCommand(op, { kind: "retry_setup", attempt, target: "setup" });
      op.control.attempts.setup = attempt;
      recordAttemptOutcome(op, { kind: "setup", state: "failed_partial" });
    }
    expect(op.control.commands).toHaveLength(20);
    expect(op.control.outcomes).toHaveLength(20);
    expect(op.control.commands[19].attempt).toBe(25);
    expect(op.control.outcomes[19].attempt).toBe(25);
  });

  it("rejects a record that is not an operation at all", () => {
    expect(() => toPersistedOperation(null)).toThrow(
      "Operation record is required."
    );
    expect(() => fromPersistedOperation(null)).toThrow(
      "Operation record is required."
    );
    const op = newOp();
    const persisted = toPersistedOperation(op);
    delete persisted.stages;
    expect(() => fromPersistedOperation(persisted)).toThrow(
      "Invalid persisted operation stages or steps."
    );
  });

  it("summarizes a stopped operation for the chip", () => {
    const op = newOp();
    requestStop(op);
    stopAtBoundary(op, "after-app-registration");
    expect(summarize(op)).toBe('Creating environment "dev" was paused.');
    expect(toClientView(op).stop).toMatchObject({
      requested: true,
      boundary: "after-app-registration"
    });
    expect(toClientView(op).terminal.userMessage).toBe(
      "Radius finished the step that was already running, recorded what changed, and paused before the next one."
    );
  });
});

// ─── Stop, continue and rollback ─────────────────────────────────────────────
// Stopping an attempt and removing what it created are two decisions, and the
// projection below is the whole contract the panel renders: which forward
// action is on offer, whether a rollback is safe, exactly what it would remove,
// and why a missing path is missing.

function stoppedWithCreatedResources(overrides = {}) {
  const op = addSafeResumeRequest(newOp(overrides));
  recordAzureApp(op, {
    state: "created",
    appId: "app-1",
    displayName: "radius-deploy"
  });
  recordServicePrincipal(op, {
    state: "created",
    appId: "app-1",
    objectId: "sp-1"
  });
  recordCreatedFederatedCredential(op, {
    name: "radius-main",
    subject: "repo:contoso/store:ref:refs/heads/main"
  });
  recordCreatedRoleAssignment(op, {
    role: "Contributor",
    scope: "/subscriptions/s1",
    principalObjectId: "sp-1"
  });
  recordGitHubEnvironment(op, {
    state: "created",
    repo: "contoso/store",
    name: "dev"
  });
  requestStop(op);
  stopAtBoundary(op, "after_environment");
  return op;
}

// The same stopped attempt, but one that found an App Registration and Service
// Principal already in the tenant and could not prove it created the GitHub
// environment. Nothing here is a downgrade of a proven creation: the ledger
// refuses those, which is exactly the guarantee the rollback preview rests on.
function stoppedWithReusedIdentity(overrides = {}) {
  const op = addSafeResumeRequest(newOp(overrides));
  recordAzureApp(op, {
    state: "reused",
    origin: "pre_existing",
    appId: "app-1",
    displayName: "radius-deploy"
  });
  recordServicePrincipal(op, {
    state: "reused",
    origin: "pre_existing",
    appId: "app-1",
    objectId: "sp-1"
  });
  recordCreatedFederatedCredential(op, {
    name: "radius-main",
    subject: "repo:contoso/store:ref:refs/heads/main"
  });
  recordCreatedRoleAssignment(op, {
    role: "Contributor",
    scope: "/subscriptions/s1",
    principalObjectId: "sp-1"
  });
  ledgerEnvironment(op, "created_candidate");
  requestStop(op);
  stopAtBoundary(op, "after_environment");
  return op;
}

describe("stopped operations offer continuing and rolling back", () => {
  it("projects Continue setup before Delete setup", () => {
    const op = stoppedWithCreatedResources();
    const actions = projectOperationActions(op);
    expect(actions.map((entry) => [entry.id, entry.label])).toEqual([
      ["continue-setup", "Continue setup"],
      ["rollback", "Delete setup"],
      ["exit-setup", "Exit setup"]
    ]);
    expect(actions[0]).toMatchObject({
      kind: "continue_setup",
      tone: "primary",
      requiresConfirmation: false,
      method: "POST",
      path: `/api/operations/${op.operationId}/continue`,
      resumeFrom: "workflow_commit"
    });
    expect(actions[1]).toMatchObject({
      kind: "rollback",
      tone: "danger",
      requiresConfirmation: true,
      method: "POST",
      path: `/api/operations/${op.operationId}/rollback`,
      confirmTitle: "Delete this setup and its created resources?",
      confirmLabel: "Delete setup",
      cancelLabel: "Keep setup"
    });
  });

  it("names the resume point and the resources a continuation reuses", () => {
    const op = stoppedWithCreatedResources();
    const [continueAction] = projectOperationActions(op);
    expect(continueAction.description).toBe(
      "Radius continues from Commit the deploy workflows and reuses the resources it already recorded."
    );
    expect(continueAction.preview.resumeLabel).toBe(
      "Commit the deploy workflows"
    );
    expect(continueAction.preview.reuses.map((entry) => entry.kind)).toEqual([
      "azure_app",
      "service_principal",
      "federated_credential",
      "role_assignment",
      "github_environment"
    ]);
  });

  it("calls the first forward action Continue and only a failed continuation Retry", () => {
    const stopped = stoppedWithCreatedResources();
    expect(setupForwardIntent(stopped)).toBe("continue");
    expect(canContinueSetup(stopped)).toMatchObject({ ok: true });
    expect(canRetrySetup(stopped)).toMatchObject({
      ok: false,
      code: "setup-retry-not-retryable"
    });

    // The customer continued, and that continuation is what failed.
    beginRetryAttempt(stopped, "setup");
    acceptContinuation(stopped);
    finish(stopped, "failed_partial", {
      failure: { code: "azure-cli-failed", message: "az returned 1" }
    });
    expect(setupForwardIntent(stopped)).toBe("retry");
    expect(canContinueSetup(stopped)).toMatchObject({
      ok: false,
      code: "setup-continue-not-available"
    });
    const actions = projectOperationActions(stopped);
    expect(actions.map((entry) => entry.label)).toEqual([
      "Retry setup",
      "Delete setup",
      "Exit setup"
    ]);
    expect(projectOperationHeadline(stopped)).toMatchObject({
      code: "continue-failed",
      title: "Setup could not continue"
    });
  });

  describe("Retry after a failed AWS continuation", () => {
    // Paused during the lock wait, continued, then failed at `failedStage`.
    function failedAwsContinuation(failure: Record<string, unknown>) {
      const op = addSafeResumeRequest(
        newOp({
          provider: "aws",
          stages: buildStages({ includeIdentity: true })
        })
      );
      enterStage(op, STAGE_AUTHORIZE_IDENTITY);
      setStageState(op, STAGE_AUTHORIZE_IDENTITY, "paused");
      requestStop(op);
      stopAtBoundary(op, "after-aws-deploy-identity");
      const continuation = canContinueSetup(op);
      beginRetryAttempt(op, "setup");
      acceptContinuation(op);
      applySetupResumePoint(op, continuation.resumeFrom);
      recordGitHubEnvironment(op, {
        state: "created",
        repo: op.repo,
        name: op.environment
      });
      enterStage(op, STAGE_VERIFY);
      finish(op, "failed_partial", {
        failure: { code: "verify-run-failed", message: "failed", ...failure }
      });
      return op;
    }

    it("names the stage that failed, and starts again from Authorize deploy identity", () => {
      const op = failedAwsContinuation({ stage: STAGE_VERIFY });

      expect(projectOperationHeadline(op)).toEqual({
        code: "continue-failed",
        title: "Setup could not continue",
        message:
          "Radius stopped at Verify credentials. Review what exists, then retry setup or delete what this attempt created."
      });
      expect(
        projectOperationActions(op).find(
          (action) => action.kind === "retry_setup"
        )?.description
      ).toBe(
        "The last attempt stopped at Verify credentials. Radius reuses the resources it already recorded and starts again from Authorize the deploy identity."
      );

      const retry = canRetrySetup(op);
      expect(retry).toMatchObject({
        ok: true,
        resumeFrom: "aws_deploy_identity"
      });
      beginRetryAttempt(op, "setup");
      applySetupResumePoint(op, retry.resumeFrom);
      expect(op.stages.map((stage) => [stage.id, stage.state])).toEqual([
        [STAGE_AUTHORIZE_IDENTITY, "running"],
        [STAGE_CONFIGURE_ENVIRONMENT, "pending"],
        [STAGE_VERIFY, "pending"]
      ]);
    });

    it("names the resume point when the failure names no stage", () => {
      const op = failedAwsContinuation({});

      expect(projectOperationHeadline(op).message).toBe(
        "Radius stopped at Authorize the deploy identity. Review what exists, then retry setup or delete what this attempt created."
      );
    });
  });

  // Azure resumes where it stopped, so its resume point still names the stop.
  it("keeps the Azure continuation failure text naming the resume point", () => {
    const op = stoppedWithCreatedResources();
    const continuation = canContinueSetup(op);
    beginRetryAttempt(op, "setup");
    acceptContinuation(op);
    applySetupResumePoint(op, continuation.resumeFrom);
    finish(op, "failed_partial", {
      failure: {
        code: "verify-run-failed",
        message: "failed",
        stage: STAGE_VERIFY
      }
    });

    expect(continuation.resumeFrom).toBe("workflow_commit");
    expect(projectOperationHeadline(op).message).toBe(
      "Radius stopped at Commit the deploy workflows. Review what exists, then retry setup or delete what this attempt created."
    );
    expect(
      projectOperationActions(op).find(
        (action) => action.kind === "retry_setup"
      )?.description
    ).toBe(
      "The last attempt stopped at Commit the deploy workflows. Radius reuses the resources it already recorded and starts again from Commit the deploy workflows."
    );
  });

  it("keeps the forward action on Continue after a rollback attempt failed", () => {
    const op = stoppedWithCreatedResources();
    beginRetryAttempt(op, "cleanup");
    acceptCommand(op, { kind: "rollback", attempt: 1, target: "cleanup#abc" });
    warnedCleanup(op, [
      {
        artifactType: "azure_app",
        target: "radius-deploy (app-1)",
        identity: "app-1",
        outcome: "warning",
        detail: "Azure CLI returned 429."
      }
    ]);
    finish(op, "failed_partial", {
      failure: { code: "setup-cleanup-incomplete" }
    });

    expect(setupForwardIntent(op)).toBe("continue");
    const actions = projectOperationActions(op);
    expect(actions.map((entry) => entry.label)).toEqual([
      "Continue setup",
      "Retry deletion",
      "Exit setup"
    ]);
    expect(actions[1]).toMatchObject({
      kind: "retry_cleanup",
      tone: "danger",
      requiresConfirmation: true,
      path: `/api/operations/${op.operationId}/retry/cleanup`
    });
    expect(actions[1].preview.removes.map((entry) => entry.target)).toEqual([
      "radius-deploy (app-1)",
      "contoso/store:dev",
      "Contributor @ /subscriptions/s1",
      "radius-main @ repo:contoso/store:ref:refs/heads/main",
      "Service Principal for radius-deploy (app-1)"
    ]);
    expect(projectOperationHeadline(op)).toMatchObject({
      code: "rollback-incomplete",
      title: "Deletion finished with items still present"
    });
  });

  it("gives the stopped state its own heading rather than a failure", () => {
    const op = stoppedWithCreatedResources();
    expect(projectOperationHeadline(op)).toEqual({
      code: "stopped",
      title: "Environment setup paused",
      message:
        "Radius paused before the next setup step. Review what exists, then delete this setup or continue setup."
    });
    expect(toClientView(op).headline.title).toBe("Environment setup paused");
  });
});

describe("rollback eligibility", () => {
  it("selects every proven-owned pre-commit artifact in reverse dependency order", () => {
    const op = stoppedWithCreatedResources();
    expect(
      provenOwnedCleanupTargets(op).map((entry) => entry.artifactType)
    ).toEqual([
      "github_environment",
      "role_assignment",
      "federated_credential",
      "service_principal",
      "azure_app"
    ]);
    expect(canStartRollback(op)).toMatchObject({
      ok: true,
      code: "rollback-allowed"
    });
  });

  it("persists and selects GitHub variable provenance before its environment", () => {
    const op = stoppedWithCreatedResources();
    recordGitHubEnvironmentVariable(op, {
      repo: "contoso/store",
      environment: "dev",
      environmentProviderId: "env-1",
      name: "AZURE_CLIENT_ID",
      valueSha256:
        "6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b",
      previousValue: "old-client",
      previousKnown: true
    });

    expect(
      provenOwnedCleanupTargets(op).map((entry) => entry.artifactType)
    ).toEqual([
      "github_environment_variable",
      "github_environment",
      "role_assignment",
      "federated_credential",
      "service_principal",
      "azure_app"
    ]);
    expect(githubEnvironmentVariableRollbackTargets(op)).toEqual([
      expect.objectContaining({
        name: "AZURE_CLIENT_ID",
        previousValue: "old-client",
        previousKnown: true,
        identity: "env-1|contoso/store:dev:azure_client_id"
      })
    ]);

    const restored = fromPersistedOperation(toPersistedOperation(op));
    expect(restored.setupArtifacts.githubEnvironmentVariables).toEqual(
      op.setupArtifacts.githubEnvironmentVariables
    );
    expect(
      recordCleanupDeletion(restored, {
        artifactType: "github_environment_variable",
        identity: "env-1|contoso/store:dev:azure_client_id"
      })
    ).toBe(true);
    expect(githubEnvironmentVariableRollbackTargets(restored)).toEqual([]);
  });

  it("does not treat a missing predecessor value as proven absence", () => {
    const ledger = readSetupArtifactLedger({
      githubEnvironmentVariables: [
        {
          state: "created",
          repo: "contoso/store",
          environment: "dev",
          environmentProviderId: "env-1",
          name: "AZURE_CLIENT_ID",
          valueSha256:
            "6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b",
          previousKnown: true
        }
      ]
    });

    expect(ledger.githubEnvironmentVariables[0]).toMatchObject({
      previousValue: null,
      previousKnown: false
    });
  });

  it.each(["warning", "skipped"] as const)(
    "carries unattempted downstream resources into a variable cleanup retry after a %s result",
    (outcome) => {
      const op = stoppedWithCreatedResources();
      recordGitHubEnvironmentVariable(op, {
        repo: "contoso/store",
        environment: "dev",
        environmentProviderId: "env-1",
        name: "AZURE_CLIENT_ID",
        valueSha256:
          "6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b",
        previousValue: "old-client",
        previousKnown: true
      });
      recordCleanupState(op, {
        attempts: 1,
        state: "succeeded_with_warnings",
        results: [
          {
            attempt: 1,
            artifactType: "github_environment_variable",
            target: "contoso/store:dev variable AZURE_CLIENT_ID",
            identity: "env-1|contoso/store:dev:azure_client_id",
            outcome,
            detail:
              outcome === "warning" ?
                "GitHub returned unreadable variable state."
              : "The variable changed outside Radius."
          }
        ]
      });

      expect(
        unresolvedCleanupTargets(op).map((entry) => entry.artifactType)
      ).toEqual([
        ...(outcome === "warning" ? ["github_environment_variable"] : []),
        "github_environment",
        "role_assignment",
        "federated_credential",
        "service_principal",
        "azure_app"
      ]);
      expect(canRetryCleanup(op)).toMatchObject({
        ok: true,
        code: "cleanup-retry-allowed"
      });
    }
  );

  it("never puts a reused or unprovable resource in the deletion set", () => {
    const op = addSafeResumeRequest(newOp());
    recordAzureApp(op, { state: "reused", appId: "app-existing" });
    recordServicePrincipal(op, { state: "reused", appId: "app-existing" });
    ledgerEnvironment(op, "created_candidate");
    requestStop(op);
    stopAtBoundary(op, "after_environment");

    expect(provenOwnedCleanupTargets(op)).toEqual([]);
    expect(canStartRollback(op)).toMatchObject({
      ok: false,
      code: "rollback-nothing-owned"
    });
    expect(projectActionGuidance(op)).toContainEqual({
      code: "rollback-nothing-owned",
      message:
        "Radius did not create any resources in this attempt, so there is nothing to delete."
    });
    // The unprovable environment stays a manual action rather than a target.
    expect(
      projectCleanupSummary(op).manualActionRequired.map((e) => e.target)
    ).toEqual(["contoso/store:dev"]);
  });

  it("refuses rollback after the commit point when the workflow provenance is incomplete", () => {
    const op = stoppedWithCreatedResources();
    recordCommittedWorkflowFile(op, {
      path: ".github/workflows/radius-deploy.yml",
      mode: "default_branch",
      branch: "main"
    });
    expect(provenOwnedCleanupTargets(op)).toEqual([]);
    expect(canStartRollback(op)).toMatchObject({
      ok: false,
      code: "rollback-provenance-incomplete"
    });
    expect(projectOperationActions(op).map((entry) => entry.id)).not.toContain(
      "rollback"
    );
    expect(projectActionGuidance(op)).toContainEqual({
      code: "rollback-provenance-incomplete",
      message:
        "Radius cannot prove the committed workflow files are still exactly what it wrote, so it will not remove them or the resources they depend on. Review and remove them yourself."
    });
  });

  it("offers a post-commit rollback that reverts the workflows before the cloud resources", () => {
    const op = stoppedWithCreatedResources();
    recordCommittedWorkflowFile(op, provenWorkflowFile());
    const verdict = canStartRollback(op);
    expect(verdict).toMatchObject({ ok: true, scope: "post_commit" });
    // Workflow files are removed first: the identity underneath an installed
    // workflow must never disappear before the workflow does.
    expect(verdict.targets.map((entry) => entry.artifactType)).toEqual([
      "workflow_file",
      "github_environment",
      "role_assignment",
      "federated_credential",
      "service_principal",
      "azure_app"
    ]);
    const action = projectOperationActions(op).find(
      (entry) => entry.id === "rollback"
    );
    expect(action).toMatchObject({
      label: "Delete setup",
      scope: "post_commit",
      confirmTitle: "Delete this setup and its created resources?",
      confirmLabel: "Delete setup",
      cancelLabel: "Keep setup"
    });
    expect(action.preview.removes).toContainEqual({
      kind: "workflow_file",
      target: ".github/workflows/radius-verify-credentials.yml on main"
    });
    // The file it is about to revert is not also promised as retained.
    expect(action.preview.keeps.map((entry) => entry.kind)).not.toContain(
      "workflow_file"
    );
  });

  it("refuses rollback for a running operation, a verified environment, and a missing record", () => {
    expect(canStartRollback(null)).toMatchObject({
      code: "unknown-operation"
    });
    expect(canStartRollback(newOp())).toMatchObject({
      code: "operation-active"
    });
    // Successful verification is the completion boundary: a finished
    // environment is removed with Delete Environment, never rolled back.
    const succeeded = addSafeResumeRequest(newOp());
    recordAzureApp(succeeded, { state: "created", appId: "app-1" });
    finishSucceeded(succeeded);
    expect(canStartRollback(succeeded)).toMatchObject({
      code: "rollback-environment-verified"
    });
    expect(
      projectOperationActions(succeeded).map((entry) => entry.id)
    ).not.toContain("rollback");
    expect(projectActionGuidance(succeeded)).toEqual([]);
  });

  it("offers the rollback retry, not a second first rollback, once cleanup ran", () => {
    const op = stoppedWithCreatedResources();
    warnedCleanup(op, [
      {
        artifactType: "azure_app",
        target: "radius-deploy (app-1)",
        identity: "app-1",
        outcome: "warning",
        detail: "Azure CLI returned 429."
      }
    ]);
    expect(canStartRollback(op)).toMatchObject({
      ok: false,
      code: "rollback-already-attempted"
    });
    expect(canRetryCleanup(op)).toMatchObject({ ok: true });
  });

  it("stops offering to continue once a rollback removed everything", () => {
    const op = stoppedWithCreatedResources();
    recordCleanupPass(op, "succeeded");
    recordEverythingDeleted(op);
    expect(provenOwnedCleanupTargets(op)).toEqual([]);
    expect(canContinueSetup(op)).toMatchObject({
      ok: false,
      code: "setup-continue-rolled-back"
    });
    // Exit remains: the record is still on the page, and closing it is how the
    // customer stops being shown a setup that has nothing left to remove.
    expect(projectOperationActions(op).map((entry) => entry.id)).toEqual([
      "exit-setup"
    ]);
    expect(projectActionGuidance(op)).toContainEqual({
      code: "setup-continue-rolled-back",
      message:
        "Radius deleted what this attempt created. Start a new environment setup when you are ready."
    });
  });

  it("builds a rollback identity that survives a reload and a restart", () => {
    const op = stoppedWithCreatedResources();
    const identity = rollbackArtifactIdentity(provenOwnedCleanupTargets(op));
    const restored = reconcileRestoredOperation(
      fromPersistedOperation(toPersistedOperation(op))
    );
    expect(rollbackArtifactIdentity(provenOwnedCleanupTargets(restored))).toBe(
      identity
    );
    expect(identity).toMatch(/^cleanup#[0-9a-f]{16}$/);
    expect(
      rollbackArtifactIdentity([...provenOwnedCleanupTargets(op)].reverse())
    ).toBe(identity);
    // A different artifact set is a different command, so an accepted rollback
    // for one set can never absorb a request for another.
    const other = stoppedWithCreatedResources({ environment: "prod" });
    recordCleanupDeletion(other, { artifactType: "azure_app" });
    expect(rollbackArtifactIdentity(provenOwnedCleanupTargets(other))).not.toBe(
      identity
    );
    expect(rollbackArtifactIdentity([])).toBe("cleanup");
  });

  it("deduplicates cleanup commands only when their artifact identities match", () => {
    const op = stoppedWithCreatedResources();
    const targets = provenOwnedCleanupTargets(op);
    const firstTarget = rollbackArtifactIdentity(targets);
    const differentTarget = rollbackArtifactIdentity(targets.slice(1));

    const first = acceptCommand(op, {
      kind: "retry_cleanup",
      attempt: 1,
      target: firstTarget
    });
    const duplicate = acceptCommand(op, {
      kind: "retry_cleanup",
      attempt: 1,
      target: firstTarget
    });
    const different = acceptCommand(op, {
      kind: "retry_cleanup",
      attempt: 1,
      target: differentTarget
    });

    expect(first).toMatchObject({ ok: true, duplicate: false });
    expect(duplicate).toMatchObject({
      ok: false,
      duplicate: true,
      command: { commandId: first.command.commandId }
    });
    expect(different).toMatchObject({
      ok: true,
      duplicate: false,
      command: { target: differentTarget }
    });
  });

  it("previews exactly what rollback removes, keeps, and leaves to the customer", () => {
    // Built from a reused App Registration and an unprovable environment rather
    // than by downgrading created ones: the ledger refuses that downgrade, and
    // this is the state a setup that reused an existing identity reaches.
    const op = stoppedWithReusedIdentity();
    const rollback = projectOperationActions(op).find(
      (entry) => entry.id === "rollback"
    );
    expect(rollback.preview.removes.map((entry) => entry.kind)).toEqual([
      "role_assignment",
      "federated_credential"
    ]);
    expect(rollback.preview.keeps).toContainEqual({
      kind: "azure_app",
      target: "radius-deploy (app-1)",
      reason: "reused",
      action:
        "This App Registration already existed before this attempt started, so Radius reused it rather than creating one."
    });
    expect(
      rollback.preview.manualActionRequired.map((entry) => entry.target)
    ).toEqual(["contoso/store:dev"]);
  });
});

describe("a running rollback owns the operation", () => {
  function rollbackRunning() {
    const op = stoppedWithCreatedResources();
    beginRetryAttempt(op, "cleanup");
    const accepted = acceptCommand(op, {
      kind: "rollback",
      attempt: 1,
      target: "cleanup#abc"
    });
    setCommandState(op, accepted.command.commandId, "running");
    return op;
  }

  it("offers no setup retry and no stop while cleanup is deleting", () => {
    const op = rollbackRunning();
    expect(findActiveCommand(op, ["rollback"])).toMatchObject({
      kind: "rollback",
      state: "running"
    });
    expect(projectOperationActions(op)).toEqual([]);
    expect(projectNextTransition(op)).toEqual({
      code: "rolling-back",
      message: "Deleting setup resources…"
    });
    expect(summarize(op)).toBe("Deleting setup resources for dev…");
    expect(projectOperationHeadline(op)).toMatchObject({
      code: "rolling-back",
      title: "Deleting setup resources…"
    });
  });

  it("keeps the original cancelled outcome in history while cleanup runs", () => {
    const op = rollbackRunning();
    expect(
      op.control.outcomes.map((entry) => [entry.kind, entry.state, entry.code])
    ).toEqual([
      ["setup", "cancelled", "operation-stopped"],
      ["cleanup", "cancelled", "stopped-at-boundary"]
    ]);
  });

  it("names a running continuation without hiding its resume point", () => {
    const op = stoppedWithCreatedResources();
    beginRetryAttempt(op, "setup");
    const accepted = acceptContinuation(op);
    setCommandState(op, accepted.command.commandId, "running");
    op.resumeFrom = "workflow_commit";
    expect(projectNextTransition(op)).toEqual({
      code: "continuing-setup",
      message: "Continuing setup from Commit the deploy workflows…"
    });
    expect(projectOperationHeadline(op)).toMatchObject({
      code: "continuing",
      title: "Continuing setup…"
    });
    // Stop still means something while setup is moving forward.
    expect(projectOperationActions(op).map((entry) => entry.id)).toEqual([
      "stop"
    ]);
  });

  it("reports a completed rollback as a rollback, not as a bare stop", () => {
    const op = rollbackRunning();
    recordEverythingDeleted(op);
    recordCleanupPass(op, "succeeded");
    finish(op, "cancelled", { terminal: { reason: "rollback-complete" } });
    expect(projectOperationHeadline(op)).toMatchObject({
      code: "rollback-complete",
      title: "Setup deleted"
    });
    expect(summarize(op)).toBe(
      'Deleted the setup resources created for "dev".'
    );
  });
});

describe("command and projection guards", () => {
  it("names no forward intent for a record that is not terminal", () => {
    expect(setupForwardIntent(null)).toBe(null);
    expect(setupForwardIntent(newOp())).toBe(null);
    // A plain success has resources the customer relies on, so neither forward
    // action applies to it.
    const succeeded = addSafeResumeRequest(newOp());
    finishSucceeded(succeeded);
    expect(setupForwardIntent(succeeded)).toBe(null);
  });

  it("has no headline for a missing record or an ordinary running one", () => {
    expect(projectOperationHeadline(null)).toBe(null);
    expect(projectOperationHeadline(newOp())).toBe(null);
  });

  it("finds only the active command of the kinds a route may absorb", () => {
    const op = stoppedWithCreatedResources();
    beginRetryAttempt(op, "setup");
    const forward = acceptContinuation(op);

    // A continuation in flight is not a cleanup a rollback request may join.
    expect(findActiveCommand(op, ["rollback", "retry_cleanup"])).toBe(null);
    expect(findActiveCommand(op, ["continue_setup", "retry_setup"])).toBe(
      forward.command
    );
    expect(findActiveCommand(op)).toBe(forward.command);

    setCommandState(op, forward.command.commandId, "finished");
    expect(findActiveCommand(op, ["continue_setup"])).toBe(null);
    expect(findActiveCommand({})).toBe(null);
  });
});

describe("a partially written ledger still describes itself truthfully", () => {
  it("never renders undefined into a rollback preview or a deletion target", () => {
    // A record restored from an older write can hold an entry whose secondary
    // field was never saved. The preview is customer-facing, so it must degrade
    // to an empty label rather than the word "undefined".
    const op = addSafeResumeRequest(newOp());
    const restored = reconcileRestoredOperation(
      fromPersistedOperation({
        ...toPersistedOperation(op),
        setupArtifacts: {
          ...toPersistedOperation(op).setupArtifacts,
          azureApp: {
            state: "created",
            appId: "app-1",
            displayName: null,
            serviceManagementReference: null
          },
          federatedCredentials: [{ name: "radius-main" }],
          roleAssignments: [{ role: "Contributor", principalObjectId: null }]
        }
      })
    );
    restored.resumeRequest = op.resumeRequest;
    stopProviderRestartDecision(restored);

    const targets = provenOwnedCleanupTargets(restored);
    expect(targets.map((entry) => entry.target)).toEqual([
      "Contributor @ ",
      "radius-main @ ",
      "app-1"
    ]);
    expect(targets.every((entry) => entry.identity)).toBe(true);
    const actions = projectOperationActions(restored);
    const rollback = actions.find((entry) => entry.id === "rollback");
    // An interrupted record resumes under the retry label; either forward
    // action carries the same reuse preview.
    const forward = actions.find((entry) =>
      ["continue-setup", "retry-setup"].includes(entry.id)
    );
    for (const label of [
      ...rollback.preview.removes.map((entry) => entry.target),
      ...forward.preview.reuses.map((entry) => entry.target)
    ]) {
      expect(label).not.toContain("undefined");
      expect(label).not.toContain("null");
    }
  });
});

describe("a closed operation never looks like work in progress", () => {
  it("closes any command still open when the operation reaches a terminal state", () => {
    const op = stoppedWithCreatedResources();
    beginRetryAttempt(op, "setup");
    const accepted = acceptContinuation(op);
    setCommandState(op, accepted.command.commandId, "running");

    finish(op, "failed_partial", { failure: { code: "azure-cli-failed" } });

    expect(latestCommand(op)).toMatchObject({
      kind: "continue_setup",
      state: "finished",
      outcome: "failed_partial"
    });
    // The runner's own verdict is never overwritten by the terminal state.
    beginRetryAttempt(op, "cleanup");
    const cleanup = acceptCommand(op, {
      kind: "rollback",
      attempt: 1,
      target: "cleanup#abc"
    });
    setCommandState(op, cleanup.command.commandId, "finished", "rolled-back");
    finish(op, "cancelled", { terminal: { reason: "rollback-complete" } });
    expect(latestCommand(op).outcome).toBe("rolled-back");
  });

  it("does not let a stale saved command swallow the next continue", () => {
    // Stop, continue, stop again: the record that comes back from disk carries
    // the earlier continuation, and the customer's second Continue must still
    // be work Radius accepts rather than a silent duplicate.
    const op = stoppedWithCreatedResources();
    beginRetryAttempt(op, "setup");
    const accepted = acceptContinuation(op);
    setCommandState(op, accepted.command.commandId, "running");
    // A crash mid-continuation: the command is saved as running, the record is
    // latched terminal on restore without the runner ever closing it.
    const restored = reconcileRestoredOperation(
      fromPersistedOperation(toPersistedOperation(op))
    );
    restored.resumeRequest = op.resumeRequest;

    expect(latestCommand(restored).state).toBe("running");
    expect(isTerminalState(restored.state)).toBe(true);
    expect(findActiveCommand(restored, ["continue_setup", "retry_setup"])).toBe(
      null
    );
    expect(projectOperationActions(restored).map((entry) => entry.id)).toEqual([
      "continue-setup",
      "stop"
    ]);
  });
});

describe("an interrupted rollback still offers a way out", () => {
  it.each([["rollback"], ["retry_cleanup"], ["exit_setup"]])(
    "keeps an interrupted %s resumable instead of closing the record on it",
    (kind) => {
      const op = stoppedWithCreatedResources();
      const rollback = canStartRollback(op);
      beginRetryAttempt(op, "cleanup");
      const accepted = acceptCommand(op, {
        kind,
        attempt: 1,
        target: rollback.target
      });
      setCommandState(op, accepted.command.commandId, "running");
      recordCleanupPass(op, "running", []);

      const restored = reconcileRestoredOperation(
        fromPersistedOperation(toPersistedOperation(op))
      );

      // Terminalizing here would hide the command from every scheduler — a
      // terminal record owns no active command — and the pass that was
      // removing resources would never be picked up again.
      expect(restored.state).toBe("running");
      expect(restored.endedAt).toBeNull();
      expect(restored.executionActive).toBe(false);
      expect(restored.recoveryState).toBe("provider_reconciliation_pending");
      expect(restored.setupArtifacts.cleanup.state).toBe("running");
      expect(findActiveCommand(restored)).toMatchObject({
        kind,
        commandId: accepted.command.commandId,
        state: "running"
      });
    }
  );

  it("still closes a record whose cleanup command already finished", () => {
    const op = stoppedWithCreatedResources();
    const rollback = canStartRollback(op);
    beginRetryAttempt(op, "cleanup");
    const accepted = acceptCommand(op, {
      kind: "rollback",
      attempt: 1,
      target: rollback.target
    });
    setCommandState(op, accepted.command.commandId, "finished", "rolled-back");

    const restored = reconcileRestoredOperation(
      fromPersistedOperation(toPersistedOperation(op))
    );

    // History, not work. The interrupted setup still waits for a decision.
    expect(restored.state).toBe("action_required");
    expect(findActiveCommand(restored)).toBeNull();
  });

  it("treats a cleanup left running on a closed record as unfinished, not done", () => {
    const op = stoppedWithCreatedResources();
    // The rollback removed the environment, then the process went away before
    // the attempt could be closed.
    recordCleanupDeletion(op, { artifactType: "github_environment" });
    recordCleanupPass(op, "running", [
      {
        artifactType: "github_environment",
        target: "contoso/store:dev",
        identity: "contoso/store:dev",
        outcome: "deleted",
        detail: null
      }
    ]);

    // Neither the cleanup retry (which only repeats a finished attempt that
    // warned) nor a completed-attempt check owns this record, so the first
    // rollback is offered again for what is genuinely left.
    expect(canRetryCleanup(op)).toMatchObject({
      ok: false,
      code: "cleanup-retry-not-retryable"
    });
    const rollback = canStartRollback(op);
    expect(rollback).toMatchObject({ ok: true });
    expect(rollback.targets.map((entry) => entry.artifactType)).toEqual([
      "role_assignment",
      "federated_credential",
      "service_principal",
      "azure_app"
    ]);
    // What the interrupted attempt proved gone is not offered for deletion
    // again, and the customer still sees it as removed.
    expect(
      projectCleanupSummary(op).cleaned.map((entry) => entry.target)
    ).toEqual(["contoso/store:dev"]);
  });
});

// ─── Workflow provenance ─────────────────────────────────────────────────────
// What the ledger has to save at write time, and what it must refuse to act on
// when it did not.

describe("committed workflow provenance", () => {
  function committed(overrides = {}) {
    const op = newOp();
    recordCommittedWorkflowFile(op, provenWorkflowFile(overrides));
    return op;
  }

  it("saves the branch, commit, blob and content identity of a write", () => {
    const op = committed({ previousBlobSha: "old-blob" });

    expect(op.setupArtifacts.commit.workflowFiles).toEqual([
      {
        path: ".github/workflows/radius-verify-credentials.yml",
        branch: "main",
        mode: "default_branch",
        state: "committed",
        commitSha: "c".repeat(40),
        blobSha: "b".repeat(40),
        contentSha256: "d".repeat(64),
        previousBlobSha: "old-blob",
        previousBlobKnown: true
      }
    ]);
    // The head moves with the newest write, which is what a branch deletion is
    // later checked against.
    expect(op.setupArtifacts.commit.headSha).toBe("c".repeat(40));
  });

  it("replaces the provenance of a re-commit rather than recording it twice", () => {
    const op = committed({ previousBlobSha: "customer-blob" });
    recordCommittedWorkflowFile(
      op,
      provenWorkflowFile({
        commitSha: "e".repeat(40),
        blobSha: "f".repeat(40),
        previousBlobSha: "b".repeat(40)
      })
    );

    expect(op.setupArtifacts.commit.workflowFiles).toHaveLength(1);
    expect(op.setupArtifacts.commit.workflowFiles[0]).toMatchObject({
      commitSha: "e".repeat(40),
      blobSha: "f".repeat(40),
      previousBlobSha: "customer-blob"
    });
    expect(op.setupArtifacts.commit.headSha).toBe("e".repeat(40));
  });

  it("does not let a recommit turn an unknown legacy path state into a deletable file", () => {
    const legacy = toPersistedOperation(newOp());
    legacy.schemaVersion = 3;
    legacy.setupArtifacts.commit = {
      mode: "default_branch",
      branch: "main",
      baseBranch: null,
      pullRequestUrl: null,
      headSha: "c".repeat(40),
      workflowFiles: [
        {
          path: ".github/workflows/radius-verify-credentials.yml",
          branch: "main",
          mode: "default_branch",
          state: "committed",
          commitSha: "c".repeat(40),
          blobSha: "b".repeat(40),
          contentSha256: "d".repeat(64),
          previousBlobSha: null
        }
      ]
    };
    const restored = fromPersistedOperation(legacy);

    recordCommittedWorkflowFile(
      restored,
      provenWorkflowFile({
        commitSha: "e".repeat(40),
        blobSha: "f".repeat(40),
        previousBlobSha: "b".repeat(40),
        previousBlobKnown: true
      })
    );

    expect(restored.setupArtifacts.commit.workflowFiles[0]).toMatchObject({
      commitSha: "e".repeat(40),
      blobSha: "f".repeat(40),
      previousBlobSha: null,
      previousBlobKnown: false
    });
    expect(workflowProvenanceGap(restored)).toContain("did not save whether");
  });

  it("recognizes a legacy non-null previous blob as proven prior state", () => {
    const restored = readWorkflowCommitArtifact({
      ...provenWorkflowFile(),
      previousBlobSha: "customer-blob"
    });

    expect(restored.previousBlobKnown).toBe(true);
  });

  it("restores an intervening customer edit instead of the older pre-setup blob", () => {
    const op = committed({ previousBlobSha: "customer-before-setup" });

    recordCommittedWorkflowFile(
      op,
      provenWorkflowFile({
        commitSha: "e".repeat(40),
        blobSha: "f".repeat(40),
        previousBlobSha: "customer-intervening-edit",
        previousBlobKnown: true
      })
    );

    expect(op.setupArtifacts.commit.workflowFiles[0]).toMatchObject({
      commitSha: "e".repeat(40),
      blobSha: "f".repeat(40),
      previousBlobSha: "customer-intervening-edit",
      previousBlobKnown: true
    });
  });

  it("ignores an entry with no path or no recognised commit mode", () => {
    const op = newOp();
    recordCommittedWorkflowFile(op, provenWorkflowFile({ path: "" }));
    recordCommittedWorkflowFile(op, provenWorkflowFile({ mode: "guess" }));
    recordCommittedWorkflowFile(op, null);

    expect(op.setupArtifacts.commit.workflowFiles).toEqual([]);
  });

  it("reports no gap when every file carries a full provenance", () => {
    expect(workflowProvenanceGap(committed())).toBeNull();
    // A record that committed nothing has nothing to prove.
    expect(workflowProvenanceGap(newOp())).toBeNull();
  });

  it.each([
    ["blobSha", { blobSha: null }, "cannot prove the file is unchanged"],
    [
      "contentSha256",
      { contentSha256: null },
      "cannot prove the file is unchanged"
    ],
    ["commitSha", { commitSha: null }, "did not save the commit it created"],
    ["branch", { branch: null }, "did not save which branch"]
  ])(
    "names the missing %s rather than refusing silently",
    (_field, overrides, expected) => {
      expect(workflowProvenanceGap(committed(overrides))).toContain(expected);
    }
  );

  it("requires the setup branch head before a pull-request rollback", () => {
    const op = newOp();
    recordCommittedWorkflowFile(
      op,
      provenWorkflowFile({
        mode: "pull_request",
        branch: "radius/setup",
        commitSha: null
      })
    );
    // No commit sha was saved, so the head could not be derived either.
    op.setupArtifacts.commit.workflowFiles[0].commitSha = "c".repeat(40);
    expect(workflowProvenanceGap(op)).toContain(
      "head commit of the setup branch"
    );
  });

  it("refuses a record that does not name its repository", () => {
    const op = committed();
    op.repo = "";
    expect(workflowProvenanceGap(op)).toContain("does not name the repository");
    expect(workflowProvenanceGap(null)).toBe(
      "The setup artifact ledger is missing."
    );
  });

  it("hands the rollback service the files, labels and identities it needs", () => {
    const op = committed();

    expect(workflowRollbackTargets(op)).toEqual([
      {
        path: ".github/workflows/radius-verify-credentials.yml",
        branch: "main",
        mode: "default_branch",
        commitSha: "c".repeat(40),
        blobSha: "b".repeat(40),
        contentSha256: "d".repeat(64),
        previousBlobSha: null,
        previousBlobKnown: true,
        target: ".github/workflows/radius-verify-credentials.yml on main",
        identity: "main:.github/workflows/radius-verify-credentials.yml",
        key: "workflow_file#main:.github/workflows/radius-verify-credentials.yml"
      }
    ]);
    expect(workflowRollbackTargets(null)).toEqual([]);
    expect(pendingWorkflowCommits(null)).toEqual([]);
    expect(provenOwnedCleanupTargets(null)).toEqual([]);
  });

  it("hands over an empty branch rather than inventing one, and is refused downstream", () => {
    // The ledger reports what it saved. A record with no branch anywhere is
    // already refused by `workflowProvenanceGap`, and the rollback service
    // refuses the same target again rather than guessing at a default.
    const op = newOp();
    recordCommittedWorkflowFile(op, provenWorkflowFile({ branch: null }));

    expect(workflowRollbackTargets(op)[0]).toMatchObject({ branch: "" });
    expect(workflowProvenanceGap(op)).toContain("did not save which branch");
  });

  it("falls back to the commit branch for a file that saved none", () => {
    const op = newOp();
    recordCommitState(op, { mode: "default_branch", branch: "trunk" });
    recordCommittedWorkflowFile(op, provenWorkflowFile({ branch: null }));

    // `recordCommitState` backfills the branch onto the files it already holds,
    // so the target is named for the branch the commit actually used.
    expect(workflowRollbackTargets(op)[0]).toMatchObject({ branch: "trunk" });
  });

  it("narrows the selection to the keys a retry asked for", () => {
    const op = committed();
    recordCommittedWorkflowFile(
      op,
      provenWorkflowFile({ path: ".github/workflows/radius-deploy.yml" })
    );

    const selected = workflowRollbackTargets(
      op,
      new Set(["workflow_file#main:.github/workflows/radius-deploy.yml"])
    );
    expect(selected.map((entry) => entry.path)).toEqual([
      ".github/workflows/radius-deploy.yml"
    ]);
  });

  it("describes the commit state a rollback locates files with", () => {
    const op = committed();
    recordCommitState(op, {
      mode: "pull_request",
      branch: "radius/setup",
      baseBranch: "main",
      pullRequestUrl: "https://github.com/contoso/store/pull/7"
    });

    expect(workflowRollbackCommitState(op)).toEqual({
      mode: "pull_request",
      branch: "radius/setup",
      baseBranch: "main",
      pullRequestUrl: "https://github.com/contoso/store/pull/7",
      headSha: "c".repeat(40)
    });
    expect(workflowRollbackCommitState(null)).toEqual({
      mode: "default_branch",
      branch: null,
      baseBranch: null,
      pullRequestUrl: null,
      headSha: null
    });
  });

  it("marks a reverted file removed without forgetting that it was committed", () => {
    const op = committed();

    expect(
      recordCleanupDeletion(op, {
        artifactType: "workflow_file",
        identity: "main:.github/workflows/radius-verify-credentials.yml"
      })
    ).toBe(true);
    expect(pendingWorkflowCommits(op)).toEqual([]);
    // The record still proves the operation crossed the commit point, so the
    // panel keeps telling the truth about what this attempt did.
    expect(op.setupArtifacts.commit.workflowFiles[0].state).toBe("removed");
    // A second removal of the same file is not a second deletion.
    expect(
      recordCleanupDeletion(op, {
        artifactType: "workflow_file",
        identity: "main:.github/workflows/radius-verify-credentials.yml"
      })
    ).toBe(false);
  });

  it("stops offering a removed file as a rollback target", () => {
    const op = stoppedWithCreatedResources();
    recordCommittedWorkflowFile(op, provenWorkflowFile());
    recordCleanupDeletion(op, {
      artifactType: "workflow_file",
      identity: "main:.github/workflows/radius-verify-credentials.yml"
    });

    expect(
      provenOwnedCleanupTargets(op).map((entry) => entry.artifactType)
    ).not.toContain("workflow_file");
    expect(
      projectCleanupSummary(op).retainedArtifacts.map((entry) => entry.kind)
    ).not.toContain("workflow_file");
  });
});

describe("restoring a ledger written before provenance existed", () => {
  it("fills every provenance field with the honest null default", () => {
    const restored = readSetupArtifactLedger({
      azureApp: { state: "created", appId: "app-1" },
      commit: {
        mode: "default_branch",
        branch: "main",
        workflowFiles: [
          { path: ".github/workflows/verify.yml", mode: "default_branch" }
        ]
      }
    });

    expect(restored.commit.headSha).toBeNull();
    expect(restored.commit.workflowFiles).toEqual([
      {
        path: ".github/workflows/verify.yml",
        branch: null,
        mode: "default_branch",
        state: "committed",
        commitSha: null,
        blobSha: null,
        contentSha256: null,
        previousBlobSha: null,
        previousBlobKnown: false
      }
    ]);
    // Fields the old record did carry survive untouched.
    expect(restored.azureApp).toMatchObject({
      state: "created",
      appId: "app-1"
    });
  });

  it("drops an unusable entry rather than carrying a nameless file forward", () => {
    const restored = readSetupArtifactLedger({
      commit: { workflowFiles: [{ mode: "default_branch" }, null] }
    });

    expect(restored.commit.workflowFiles).toEqual([]);
  });

  it("returns the empty ledger for a missing or non-object value", () => {
    expect(readSetupArtifactLedger(null).commit.workflowFiles).toEqual([]);
    expect(readSetupArtifactLedger("nope").cleanup.attempts).toBe(0);
  });

  it("fills a ledger that recorded nothing about its commit", () => {
    const restored = readSetupArtifactLedger({});

    expect(restored.commit).toEqual({
      mode: "not_started",
      branch: null,
      baseBranch: null,
      pullRequestUrl: null,
      headSha: null,
      workflowFiles: []
    });
    expect(
      readSetupArtifactLedger({ commit: {} }).commit.workflowFiles
    ).toEqual([]);
  });

  it("keeps a file an earlier rollback already reverted marked as removed", () => {
    const restored = readSetupArtifactLedger({
      commit: {
        headSha: "head-1",
        workflowFiles: [
          {
            path: ".github/workflows/verify.yml",
            mode: "pull_request",
            branch: "radius/setup",
            state: "removed"
          }
        ]
      }
    });

    expect(restored.commit.workflowFiles[0]).toMatchObject({
      state: "removed",
      mode: "pull_request"
    });
    expect(restored.commit.headSha).toBe("head-1");
  });

  it("survives a round trip through persistence with its provenance intact", () => {
    const op = newOp();
    recordCommittedWorkflowFile(op, provenWorkflowFile());
    finish(op, "failed_partial", { failure: { code: "verify-run-failed" } });

    const restored = fromPersistedOperation(
      JSON.parse(JSON.stringify(toPersistedOperation(op)))
    );

    expect(restored.schemaVersion).toBe(OPERATION_SCHEMA_VERSION);
    expect(restored.setupArtifacts.commit.workflowFiles[0]).toMatchObject({
      blobSha: "b".repeat(40),
      contentSha256: "d".repeat(64)
    });
    expect(workflowProvenanceGap(restored)).toBeNull();
  });

  it("loads a version 2 record and refuses to roll its workflows back", () => {
    const op = newOp();
    recordCommittedWorkflowFile(op, provenWorkflowFile());
    recordAzureApp(op, { state: "created", appId: "app-1" });
    finish(op, "failed_partial", { failure: { code: "verify-run-failed" } });
    const persisted = JSON.parse(JSON.stringify(toPersistedOperation(op)));
    // Exactly what a version 2 writer left behind: a file entry with no
    // provenance at all.
    persisted.schemaVersion = 2;
    persisted.setupArtifacts.commit.workflowFiles = [
      {
        path: ".github/workflows/radius-verify-credentials.yml",
        branch: "main",
        mode: "default_branch"
      }
    ];
    delete persisted.setupArtifacts.commit.headSha;

    const restored = fromPersistedOperation(persisted);

    expect(restored.schemaVersion).toBe(OPERATION_SCHEMA_VERSION);
    expect(canStartRollback(restored)).toMatchObject({
      ok: false,
      code: "rollback-provenance-incomplete"
    });
  });
});

describe("a rollback that removed nothing", () => {
  it("says so instead of reporting a partial removal", () => {
    const op = stoppedWithCreatedResources();
    recordCommittedWorkflowFile(op, provenWorkflowFile());
    const rollback = canStartRollback(op);
    beginRetryAttempt(op, "cleanup");
    acceptCommand(op, {
      kind: "rollback",
      attempt: 1,
      target: rollback.target
    });
    warnedCleanup(op, [
      {
        artifactType: "workflow_file",
        target: ".github/workflows/radius-verify-credentials.yml on main",
        identity: "main:.github/workflows/radius-verify-credentials.yml",
        outcome: "skipped",
        detail: "The file changed since Radius committed it."
      }
    ]);
    finish(op, "failed_partial", {
      failure: {
        code: "setup-rollback-blocked",
        message: "Radius removed nothing."
      }
    });

    expect(projectOperationHeadline(op)).toMatchObject({
      code: "rollback-blocked",
      title: "Deletion stopped before removing anything"
    });
  });
});

// The two halves of the reported defect: a partial failure that reused
// everything must not claim resources exist, and leaving the setup has to be a
// command Radius acts on rather than a dismissal the next reload undoes.
describe("exiting a setup", () => {
  // Setup found an App Registration and a Service Principal that already
  // existed, reused both, and then failed before it created anything.
  function reusedOnlyFailure(overrides = {}) {
    const op = addSafeResumeRequest(newOp(overrides));
    recordAzureApp(op, {
      state: "reused",
      appId: "app-1",
      displayName: "radius-deploy"
    });
    recordServicePrincipal(op, {
      state: "reused",
      appId: "app-1",
      objectId: "sp-1"
    });
    finish(op, "failed_partial", {
      failure: { code: "github-environment-failed" }
    });
    return op;
  }

  function exit(op) {
    const eligibility = canExitSetup(op);
    const command = acceptCommand(op, {
      kind: EXIT_COMMAND_KIND,
      attempt: 0,
      target: eligibility.target
    });
    setCommandState(
      op,
      command.command.commandId,
      "finished",
      EXIT_COMMAND_OUTCOME
    );
    return op;
  }

  it("drops the resources-exist claim when this attempt created nothing", () => {
    const op = reusedOnlyFailure();

    expect(hasSurvivingCreatedArtifacts(op)).toBe(false);
    expect(summarize(op)).toBe(
      'Creating environment "dev" failed partway through.'
    );
    // The reused pair is still reported, because the customer may want to know
    // what the attempt touched — it is just not theirs to clean up.
    expect(projectCleanupSummary(op).reused.map((entry) => entry.kind)).toEqual(
      ["azure_app", "service_principal"]
    );
    expect(projectCleanupSummary(op).created).toEqual([]);
  });

  it("keeps the resources-exist claim while something it created survives", () => {
    const op = reusedOnlyFailure();
    recordGitHubEnvironment(op, {
      state: "created",
      repo: "contoso/store",
      name: "dev"
    });

    expect(hasSurvivingCreatedArtifacts(op)).toBe(true);
    expect(summarize(op)).toBe(
      'Creating environment "dev" failed partway through — some resources exist.'
    );
  });

  it("counts an unprovable GitHub environment as a resource that exists", () => {
    const op = reusedOnlyFailure();
    // Radius cannot prove it created this one, so it never deletes it — which
    // is exactly why the customer has to be told it is there.
    ledgerEnvironment(op, "created_candidate");

    expect(hasSurvivingCreatedArtifacts(op)).toBe(true);
    expect(summarize(op)).toBe(
      'Creating environment "dev" failed partway through — some resources exist.'
    );
  });

  it("drops the claim again once the rollback removed what it created", () => {
    const op = addSafeResumeRequest(newOp());
    recordAzureApp(op, { state: "created", appId: "app-1" });
    finish(op, "failed_partial", { failure: { code: "operation-stalled" } });
    expect(summarize(op)).toBe(
      'Creating environment "dev" failed partway through — some resources exist.'
    );

    recordCleanupDeletion(op, { artifactType: "azure_app" });

    expect(hasSurvivingCreatedArtifacts(op)).toBe(false);
    expect(summarize(op)).toBe(
      'Creating environment "dev" failed partway through.'
    );
  });

  it("counts a committed workflow file the ledger has not reverted", () => {
    const op = addSafeResumeRequest(newOp());
    recordCommittedWorkflowFile(op, provenWorkflowFile());
    finish(op, "failed_partial", { failure: { code: "operation-stalled" } });

    expect(hasSurvivingCreatedArtifacts(op)).toBe(true);

    recordCleanupDeletion(op, {
      artifactType: "workflow_file",
      identity: "main:.github/workflows/radius-verify-credentials.yml"
    });

    expect(hasSurvivingCreatedArtifacts(op)).toBe(false);
    expect(hasSurvivingCreatedArtifacts(null)).toBe(false);
  });

  it("offers the exit as a bottom action that removes nothing it does not own", () => {
    const op = reusedOnlyFailure();
    const eligibility = canExitSetup(op);
    expect(eligibility).toMatchObject({ ok: true, code: "exit-allowed" });
    expect(eligibility.targets).toEqual([]);

    const [action] = projectOperationActions(op).filter(
      (entry) => entry.id === "exit-setup"
    );
    expect(action).toMatchObject({
      kind: "exit_setup",
      label: "Exit setup",
      placement: "bottom",
      tone: "neutral",
      requiresConfirmation: false,
      removesResources: false,
      method: "POST",
      path: `/api/operations/${op.operationId}/exit`,
      description:
        "Radius closes this setup. Everything that exists was already here before this attempt, so nothing is removed."
    });
    expect(action.preview.removes).toEqual([]);
    expect(action.preview.keeps.map((entry) => entry.target)).toEqual([
      "radius-deploy (app-1)",
      "Service Principal for radius-deploy (app-1)"
    ]);
    // Nothing to confirm means no confirmation copy is projected at all.
    expect(action.confirmTitle).toBeUndefined();
  });

  it("confirms the exit against the same proven-owned set a rollback would remove", () => {
    const op = stoppedWithCreatedResources();
    const eligibility = canExitSetup(op);
    expect(eligibility.targets.map((entry) => entry.artifactType)).toEqual(
      provenOwnedCleanupTargets(op).map((entry) => entry.artifactType)
    );
    // The identity keys on the artifact set, so a repeated request for the same
    // set resolves to the command already recorded.
    expect(eligibility.target).toBe(
      rollbackArtifactIdentity(provenOwnedCleanupTargets(op))
    );

    const [action] = projectOperationActions(op).filter(
      (entry) => entry.id === "exit-setup"
    );
    expect(action).toMatchObject({
      placement: "bottom",
      requiresConfirmation: true,
      removesResources: true,
      confirmTitle: "Exit setup and remove what Radius created?",
      confirmLabel: "Exit setup",
      cancelLabel: "Keep this setup"
    });

    expect(action.preview.removes).toContainEqual({
      kind: "github_environment",
      target: "contoso/store:dev"
    });
  });

  it("abandons an externally active setup without deleting resources or retaining the repository lock", () => {
    const op = stoppedWithCreatedResources();
    op.verification = { runId: "42" };
    setVerificationWorkflowState(op, "active");

    const eligibility = canExitSetup(op);
    expect(eligibility).toMatchObject({
      ok: true,
      code: "setup-abandon-allowed",
      abandon: true,
      targets: [],
      target: "abandon"
    });
    const action = projectOperationActions(op).find(
      (entry) => entry.id === "exit-setup"
    );
    expect(action).toMatchObject({
      label: "Abandon setup",
      path: `/api/operations/${op.operationId}/exit?mode=abandon`,
      requiresConfirmation: true,
      removesResources: false,
      confirmTitle: "Abandon setup and leave remaining resources?",
      confirmLabel: "Abandon setup"
    });
    expect(action.preview.removes).toEqual([]);
    expect(action.preview.manualActionRequired).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "azure_app",
          action: expect.stringContaining("leave this resource in place")
        })
      ])
    );

    const command = acceptCommand(op, {
      kind: EXIT_COMMAND_KIND,
      attempt: 0,
      target: eligibility.target
    });
    setCommandState(
      op,
      command.command.commandId,
      "finished",
      ABANDON_COMMAND_OUTCOME
    );

    expect(isSetupExited(op)).toBe(true);
    expect(hasUnfinishedCleanupAuthority(op)).toBe(false);
    expect(projectOperationHeadline(op)).toEqual({
      code: "setup-exited",
      title: "Environment setup abandoned",
      message:
        "Radius closed this setup without deleting resources that may still be in use. Review any remaining resources if the next setup cannot reuse them."
    });
    expect(summarize(op)).toBe('Abandoned the setup for "dev".');
  });

  it("never offers to exit a finished environment or an operation that is still running", () => {
    const running = newOp();
    expect(canExitSetup(running)).toMatchObject({ code: "operation-active" });
    expect(
      projectOperationActions(running).map((entry) => entry.id)
    ).not.toContain("exit-setup");

    const succeeded = newOp();
    recordAzureApp(succeeded, { state: "created", appId: "app-1" });
    finishSucceeded(succeeded);
    expect(canExitSetup(succeeded)).toMatchObject({
      code: "exit-environment-ready"
    });
    expect(
      projectOperationActions(succeeded).map((entry) => entry.id)
    ).not.toContain("exit-setup");

    expect(canExitSetup(null)).toMatchObject({ code: "unknown-operation" });
  });

  it("stops offering anything once the customer has exited", () => {
    const op = exit(reusedOnlyFailure());

    expect(setupExitState(op)).toBe("exited");
    expect(isSetupExited(op)).toBe(true);
    expect(canExitSetup(op)).toMatchObject({ code: "setup-already-exited" });
    expect(projectOperationActions(op)).toEqual([]);
    expect(projectActionGuidance(op)).toEqual([]);
    expect(projectOperationHeadline(op)).toEqual({
      code: "setup-exited",
      title: "Environment setup closed",
      message:
        "Radius closed this setup and removed the resources it proved it created. Anything it reused was left alone."
    });
    expect(summarize(op)).toBe('Exited the setup for "dev".');
    // The record keeps the verdict it ended with; exiting is a separate fact.
    expect(op.state).toBe("failed_partial");
  });

  it("keeps the setup open when the disposal ended with resources still present", () => {
    const op = stoppedWithCreatedResources();
    beginRetryAttempt(op, "cleanup");
    const accepted = acceptCommand(op, {
      kind: EXIT_COMMAND_KIND,
      attempt: 1,
      target: "cleanup#abc"
    });
    warnedCleanup(op, [
      {
        artifactType: "azure_app",
        target: "radius-deploy (app-1)",
        identity: "app-1",
        outcome: "warning",
        detail: "Azure CLI returned 429."
      }
    ]);
    setCommandState(op, accepted.command.commandId, "finished", "warnings");
    finish(op, "failed_partial", {
      failure: { code: "setup-cleanup-incomplete" }
    });

    // The outcome is not `exited`, so the setup is still open and says so in
    // its own words rather than borrowing the rollback's.
    expect(setupExitState(op)).toBe("none");
    expect(projectOperationHeadline(op)).toMatchObject({
      code: "exit-incomplete",
      title: "Exit finished with items still present"
    });
    expect(projectOperationActions(op).map((entry) => entry.id)).toContain(
      "exit-setup"
    );
  });

  it("names the disposal while it is running and offers nothing to press", () => {
    const op = stoppedWithCreatedResources();
    beginRetryAttempt(op, "cleanup");
    acceptCommand(op, {
      kind: EXIT_COMMAND_KIND,
      attempt: 1,
      target: "cleanup#abc"
    });

    expect(setupExitState(op)).toBe("requested");
    expect(isSetupExited(op)).toBe(false);
    expect(projectOperationActions(op)).toEqual([]);
    expect(projectOperationHeadline(op)).toEqual({
      code: "exiting",
      title: "Exiting setup…",
      message:
        "Radius is removing the resources it proved it created during this attempt and closing this setup."
    });
    expect(projectNextTransition(op)).toEqual({
      code: "exiting",
      message: "Closing this setup and removing the resources Radius created…"
    });
    expect(summarize(op)).toBe(
      "Closing the setup for dev and removing what it created…"
    );
  });

  it("reads the exit decision back after a restart", () => {
    const op = exit(reusedOnlyFailure());

    const restored = reconcileRestoredOperation(
      fromPersistedOperation(toPersistedOperation(op))
    );

    expect(isSetupExited(restored)).toBe(true);
    expect(projectOperationActions(restored)).toEqual([]);
    expect(setupExitState({})).toBe("none");
  });
});

// ─── Artifact provenance ─────────────────────────────────────────────────────
// A continuation re-enters the same routes inside the same operation, so the
// ledger sees the App Registration, the Service Principal and the GitHub
// environment a second time — and the second look is always a lookup that finds
// them present. These tests pin the rule that keeps that second look from
// rewriting this attempt's own creations as somebody else's resources.

describe("artifact provenance never weakens", () => {
  it("keeps a created App Registration created when a later pass reuses it", () => {
    const op = newOp();
    ledgerAzureApp(op, "created", {
      origin: "this_operation",
      displayName: "radius-deploy"
    });

    recordAzureApp(op, {
      state: "reused",
      origin: "pre_existing",
      appId: "app-1",
      displayName: null
    });

    expect(op.setupArtifacts.azureApp).toEqual({
      state: "created",
      origin: "this_operation",
      appId: "app-1",
      displayName: "radius-deploy",
      serviceManagementReference: null
    });
  });

  it("keeps a created Service Principal created across a continuation lookup", () => {
    const op = newOp();
    recordServicePrincipal(op, {
      state: "created",
      origin: "this_operation",
      appId: "app-1"
    });

    recordServicePrincipal(op, {
      state: "reused",
      origin: "pre_existing",
      appId: "app-1",
      objectId: "sp-1"
    });

    expect(op.setupArtifacts.servicePrincipal).toEqual({
      state: "created",
      origin: "this_operation",
      appId: "app-1",
      objectId: "sp-1"
    });
  });

  it("keeps a created GitHub environment created when the next pass finds it present", () => {
    const op = newOp();
    ledgerEnvironment(op, "created", { origin: "this_operation" });

    ledgerEnvironment(op, "reused", { origin: "pre_existing" });

    expect(op.setupArtifacts.githubEnvironment).toMatchObject({
      state: "created",
      origin: "this_operation"
    });
  });

  it("keeps an unprovable candidate out of reach of a later reuse", () => {
    const op = newOp();
    ledgerEnvironment(op, "created_candidate");

    ledgerEnvironment(op, "reused", { origin: "pre_existing" });

    expect(op.setupArtifacts.githubEnvironment.state).toBe("created_candidate");
  });

  it("records a genuinely pre-existing resource as reused", () => {
    const op = newOp();
    ledgerAzureApp(op, "reused", { origin: "pre_existing" });
    expect(op.setupArtifacts.azureApp).toMatchObject({
      state: "reused",
      origin: "pre_existing"
    });
  });

  it("replaces the slot wholesale when a different resource takes it", () => {
    const op = newOp();
    recordAzureApp(op, {
      state: "created",
      origin: "this_operation",
      appId: "app-1",
      displayName: "radius-deploy",
      serviceManagementReference: "tree-1"
    });

    recordAzureApp(op, {
      state: "reused",
      origin: "pre_existing",
      appId: "app-2"
    });

    expect(op.setupArtifacts.azureApp).toEqual({
      state: "reused",
      origin: "pre_existing",
      appId: "app-2",
      displayName: null,
      serviceManagementReference: null
    });
  });

  it("lets a rebuilt resource take over a rolled-back slot", () => {
    const op = newOp();
    ledgerAzureApp(op, "created", { origin: "this_operation" });
    recordCleanupDeletion(op, { artifactType: "azure_app", identity: "app-1" });
    expect(op.setupArtifacts.azureApp.state).toBe("deleted");

    ledgerAzureApp(op, "reused", { origin: "pre_existing" });

    expect(op.setupArtifacts.azureApp.state).toBe("reused");
  });

  it("upgrades a reuse to a Radius-earlier-setup reuse but never back", () => {
    const op = newOp();
    ledgerAzureApp(op, "reused", { origin: "pre_existing" });
    recordAzureApp(op, {
      state: "reused",
      origin: "radius_earlier_setup",
      appId: "app-1"
    });
    expect(op.setupArtifacts.azureApp.origin).toBe("radius_earlier_setup");

    ledgerAzureApp(op, "reused", { origin: "pre_existing" });
    expect(op.setupArtifacts.azureApp.origin).toBe("radius_earlier_setup");
  });

  it("ignores an empty patch and an operation with no record", () => {
    const op = newOp();
    ledgerAzureApp(op, "created", { origin: "this_operation" });
    recordAzureApp(op, null);
    recordServicePrincipal(op, null);
    recordGitHubEnvironment(op, null);
    expect(op.setupArtifacts.azureApp.state).toBe("created");
    expect(recordAzureApp(null, { state: "created" })).toBeNull();
    expect(recordServicePrincipal(null, { state: "created" })).toBeNull();
    expect(recordGitHubEnvironment(null, { state: "created" })).toBeNull();
  });

  it("treats an unrecognised state and origin as proving nothing", () => {
    expect(
      reconcileArtifactProvenance(
        "azure_app",
        { state: "reused", origin: "pre_existing", appId: "app-1" },
        { state: "invented", origin: "invented", appId: "app-1" }
      )
    ).toEqual({ state: "reused", origin: "pre_existing", appId: "app-1" });
  });
});

describe("proving the GitHub environment this setup created", () => {
  function candidate() {
    const op = newOp();
    ledgerEnvironment(op, "created_candidate");
    return op;
  }

  it("promotes the candidate the caller proved it created", () => {
    const op = candidate();

    expect(
      promoteCreatedGitHubEnvironment(op, {
        repo: "contoso/store",
        name: "dev"
      })
    ).toBe(true);
    expect(op.setupArtifacts.githubEnvironment).toEqual({
      state: "created",
      origin: "this_operation",
      repo: "contoso/store",
      name: "dev",
      providerId: null
    });
  });

  it("puts the promoted environment into the rollback selection", () => {
    const op = candidate();
    promoteCreatedGitHubEnvironment(op, {
      repo: "contoso/store",
      name: "dev"
    });
    addSafeResumeRequest(op);
    finish(op, "failed_partial", {
      failure: {
        code: "verify-dispatch-failed",
        message: "Could not dispatch the verify workflow.",
        classification: "user-fixable"
      }
    });

    const rollback = canStartRollback(op);
    expect(rollback.ok).toBe(true);
    expect(rollback.targets.map((entry) => entry.artifactType)).toEqual([
      "github_environment"
    ]);
    expect(projectCleanupSummary(op).manualActionRequired).toEqual([]);
  });

  it("refuses a promotion for a different repository or environment name", () => {
    const op = candidate();
    expect(
      promoteCreatedGitHubEnvironment(op, {
        repo: "contoso/other",
        name: "dev"
      })
    ).toBe(false);
    expect(
      promoteCreatedGitHubEnvironment(op, {
        repo: "contoso/store",
        name: "prod"
      })
    ).toBe(false);
    expect(op.setupArtifacts.githubEnvironment.state).toBe("created_candidate");
  });

  it.each([
    ["no identity at all", {}],
    ["a blank repository", { repo: "  ", name: "dev" }],
    ["a blank environment name", { repo: "contoso/store", name: "" }]
  ])("refuses a promotion carrying %s", (_label, identity) => {
    const op = candidate();
    expect(promoteCreatedGitHubEnvironment(op, identity)).toBe(false);
    expect(op.setupArtifacts.githubEnvironment.state).toBe("created_candidate");
  });

  it("refuses to promote anything that is not a candidate", () => {
    const reused = newOp();
    recordGitHubEnvironment(reused, {
      state: "reused",
      origin: "pre_existing",
      repo: "contoso/store",
      name: "dev"
    });
    expect(
      promoteCreatedGitHubEnvironment(reused, {
        repo: "contoso/store",
        name: "dev"
      })
    ).toBe(false);
    expect(reused.setupArtifacts.githubEnvironment.state).toBe("reused");
    expect(
      promoteCreatedGitHubEnvironment(null, {
        repo: "contoso/store",
        name: "dev"
      })
    ).toBe(false);
  });

  it("survives a persist and restore as a proven creation", () => {
    const op = candidate();
    promoteCreatedGitHubEnvironment(op, {
      repo: "contoso/store",
      name: "dev"
    });

    const restored = fromPersistedOperation(toPersistedOperation(op));

    expect(restored.setupArtifacts.githubEnvironment).toEqual({
      state: "created",
      origin: "this_operation",
      repo: "contoso/store",
      name: "dev",
      providerId: null
    });
  });

  it("restores a ledger written before origin existed as proving nothing", () => {
    const ledger = readSetupArtifactLedger({
      azureApp: { state: "created", appId: "app-1" },
      servicePrincipal: { state: "created", appId: "app-1" },
      githubEnvironment: {
        state: "created_candidate",
        repo: "contoso/store",
        name: "dev",
        origin: "invented"
      }
    });

    expect(ledger.azureApp.origin).toBe("unknown");
    expect(ledger.servicePrincipal.origin).toBe("unknown");
    expect(ledger.githubEnvironment.origin).toBe("unknown");
    expect(ledger.azureApp.state).toBe("created");
  });
});

describe("provenance survives an extension restart", () => {
  function envelopeStore() {
    let envelope = null;
    return {
      async load() {
        return envelope;
      },
      async save(next) {
        envelope = structuredClone(next);
      },
      read: () => envelope
    };
  }

  it("still owns the environment and the identity it created", async () => {
    const store = envelopeStore();
    const op = newOp();
    addSafeResumeRequest(op);
    ledgerAzureApp(op, "created", {
      origin: "this_operation",
      displayName: "radius-deploy"
    });
    ledgerEnvironment(op, "created_candidate");
    promoteCreatedGitHubEnvironment(op, {
      repo: "contoso/store",
      name: "dev"
    });
    const first = createRegistry({ store });
    first.put(op);
    await first.persist();

    const restored = createRegistry({ store });
    await restored.hydrate();
    const reloaded = restored.get(op.operationId);

    expect(reloaded.setupArtifacts.githubEnvironment).toEqual({
      state: "created",
      origin: "this_operation",
      repo: "contoso/store",
      name: "dev",
      providerId: null
    });
    expect(reloaded.setupArtifacts.azureApp).toMatchObject({
      state: "created",
      origin: "this_operation"
    });
    // The restart is what turns the interrupted run terminal, and the rollback
    // it offers is built from the ownership the restart just restored.
    expect(
      canStartRollback(reloaded).targets.map((entry) => entry.artifactType)
    ).toEqual(["github_environment", "azure_app"]);
  });

  it("does not let a resumed pass rewrite the restored ownership", async () => {
    const store = envelopeStore();
    const op = newOp();
    addSafeResumeRequest(op);
    recordServicePrincipal(op, {
      state: "created",
      origin: "this_operation",
      appId: "app-1",
      objectId: "sp-1"
    });
    const first = createRegistry({ store });
    first.put(op);
    await first.persist();

    const restored = createRegistry({ store });
    await restored.hydrate();
    const reloaded = restored.get(op.operationId);
    // Exactly what a continuation does: look the principal up and find it.
    recordServicePrincipal(reloaded, {
      state: "reused",
      origin: "pre_existing",
      appId: "app-1",
      objectId: "sp-1"
    });

    expect(reloaded.setupArtifacts.servicePrincipal).toMatchObject({
      state: "created",
      origin: "this_operation"
    });
  });

  it("reads a record saved before provenance existed without claiming ownership", async () => {
    const legacy = toPersistedOperation(addSafeResumeRequest(newOp()));
    legacy.schemaVersion = 2;
    legacy.setupArtifacts = {
      azureApp: { state: "created", appId: "app-1", displayName: "radius" },
      servicePrincipal: { state: "created", appId: "app-1", objectId: "sp-1" },
      githubEnvironment: {
        state: "created_candidate",
        repo: "contoso/store",
        name: "dev"
      }
    };
    let envelope = { schemaVersion: 1, operations: [legacy] };
    const store = {
      async load() {
        return envelope;
      },
      async save(next) {
        envelope = structuredClone(next);
      }
    };

    const restored = createRegistry({ store });
    await restored.hydrate();
    const reloaded = restored.get(legacy.operationId);

    expect(reloaded.setupArtifacts.azureApp).toMatchObject({
      state: "created",
      origin: "unknown"
    });
    expect(reloaded.setupArtifacts.githubEnvironment).toMatchObject({
      state: "created_candidate",
      origin: "unknown"
    });
    // The candidate is still the customer's to decide about: no restore path
    // reconstructs a proof that was never recorded.
    expect(
      projectCleanupSummary(reloaded).manualActionRequired.map(
        (entry) => entry.kind
      )
    ).toEqual(["github_environment"]);
  });
});

describe("an unprovable Service Principal", () => {
  function racedServicePrincipal() {
    const op = addSafeResumeRequest(newOp());
    ledgerAzureApp(op, "created", {
      origin: "this_operation",
      displayName: "radius-deploy"
    });
    recordServicePrincipal(op, {
      state: "created_candidate",
      origin: "unknown",
      appId: "app-1",
      objectId: "sp-1"
    });
    finish(op, "failed_partial", {
      failure: {
        code: "role-assignment-failed",
        message: "Failed to assign Contributor.",
        classification: "user-fixable"
      }
    });
    return op;
  }

  it("is never selected for deletion", () => {
    const op = racedServicePrincipal();
    expect(
      canStartRollback(op).targets.map((entry) => entry.artifactType)
    ).toEqual(["azure_app"]);
  });

  it("is reported as work the customer has to decide about", () => {
    const summary = projectCleanupSummary(racedServicePrincipal());
    expect(summary.manualActionRequired).toContainEqual({
      kind: "service_principal",
      target: "Service Principal for radius-deploy (app-1)",
      action:
        "Radius left this Service Principal in place because it could not verify that this setup created it: the principal was absent before setup ran and present afterward, but the create command did not report success. To finish deleting the setup, review the Service Principal and delete it manually if it belongs to this setup."
    });
    expect(summary.reused).toEqual([]);
  });

  it("counts as something this attempt left behind", () => {
    expect(hasSurvivingCreatedArtifacts(racedServicePrincipal())).toBe(true);
  });

  it("is not recreated by a continuation", () => {
    expect(nextIncompleteSetupStep(racedServicePrincipal())).toBe(
      "federated_credentials"
    );
  });
});

describe("reuse is explained in the customer's terms", () => {
  function reusedWith(origin) {
    const op = newOp();
    recordAzureApp(op, {
      state: "reused",
      origin,
      appId: "app-1",
      displayName: "radius-deploy"
    });
    finish(op, "failed", {
      failure: {
        code: "env-create-failed",
        message: "Creating the GitHub environment failed.",
        classification: "user-fixable"
      }
    });
    return projectCleanupSummary(op).reused[0].detail;
  }

  it("names an earlier Radius setup as the source when the tags prove it", () => {
    expect(reusedWith("radius_earlier_setup")).toBe(
      "An earlier Radius setup for this repository and environment created this App Registration, and this attempt reused it instead of creating a second one. Deleting this setup does not remove it."
    );
  });

  it("says a pre-existing resource was found rather than created", () => {
    expect(reusedWith("pre_existing")).toBe(
      "This App Registration already existed before this attempt started, so Radius reused it rather than creating one."
    );
  });

  it("claims nothing about a resource whose origin was never proven", () => {
    expect(reusedWith("unknown")).toBe(
      "Radius did not create this App Registration during this attempt, so it is left exactly as it was found."
    );
  });

  it("keeps the sentence on the rollback dialog's keep list", () => {
    const op = addSafeResumeRequest(newOp());
    recordAzureApp(op, {
      state: "reused",
      origin: "radius_earlier_setup",
      appId: "app-1",
      displayName: "radius-deploy"
    });
    recordCreatedRoleAssignment(op, {
      role: "Contributor",
      scope: "/subscriptions/s1",
      principalObjectId: "sp-1"
    });
    finish(op, "failed_partial", {
      failure: {
        code: "role-assignment-failed",
        message: "Failed to assign Contributor.",
        classification: "user-fixable"
      }
    });

    const rollback = projectOperationActions(op).find(
      (entry) => entry.id === "rollback"
    );
    expect(rollback.preview.keeps).toContainEqual({
      kind: "azure_app",
      target: "radius-deploy (app-1)",
      reason: "reused",
      action:
        "An earlier Radius setup for this repository and environment created this App Registration, and this attempt reused it instead of creating a second one. Deleting this setup does not remove it."
    });
  });

  it("explains a retained resource the confirmed command leaves alone", () => {
    const op = newOp();
    ledgerEnvironment(op, "created", { origin: "this_operation" });
    recordCommittedWorkflowFile(op, {
      path: ".github/workflows/radius-verify-credentials.yml",
      mode: "default_branch",
      branch: "main",
      commitSha: "c".repeat(40),
      blobSha: "b".repeat(40),
      contentSha256: "d".repeat(64),
      previousBlobSha: null,
      previousBlobKnown: true
    });
    recordCommitState(op, { mode: "default_branch", branch: "main" });
    addSafeResumeRequest(op);
    finish(op, "failed_partial", {
      failure: {
        code: "verify-run-failed",
        message: "The verify workflow failed.",
        classification: "user-fixable"
      }
    });

    const rollback = projectOperationActions(op).find(
      (entry) => entry.id === "rollback"
    );
    expect(rollback.preview.keeps.map((entry) => entry.action)).not.toContain(
      ""
    );
  });
});

describe("verdicts and quarantines the journal must not overwrite", () => {
  it("keeps a legacy quarantine when a new mutation is journalled", () => {
    // The quarantine is the customer's only account of what to review, and it
    // cannot be re-armed once entries exist, so journalling must not clear it.
    const op = createOperation({ operationId: "op_legacy" });
    op.restoredSchemaVersion = 1;
    expect(quarantineUnrecoverableLegacy(op)).toBe(true);
    const guidance = legacyRecoveryQuarantine(op);
    expect(guidance).toBeTruthy();

    prepareProviderMutation(op, {
      kind: "azure_application.create",
      target: "octo/app:dev:radius"
    });

    expect(legacyRecoveryQuarantine(op)).toBe(guidance);
    expect(op.providerRecovery.state).toBe("unrecoverable_legacy");
  });

  it("remembers the verdict a terminal record already reported", () => {
    // Reopening is what lets the recovery scheduler, which skips ended records,
    // reconcile the outstanding delete. The verdict the customer was shown is
    // kept so the pass that follows cannot rewrite a cancellation.
    const op = createOperation({ operationId: "op_cancelled" });
    finish(op, "cancelled", {});
    prepareProviderMutation(op, {
      kind: "github_environment.cleanup_delete",
      target: "octo/app:dev"
    });
    settleProviderMutation(
      op,
      op.providerRecovery.mutations[0].mutationId,
      "outcome_unknown",
      "lost"
    );

    reconcileRestoredOperation(op);

    expect(op.recoveryState).toBe("provider_reconciliation_pending");
    expect(op.reconciliationPriorOutcome).toMatchObject({ state: "cancelled" });
  });
});

describe("a finished cleanup verdict across a later interruption", () => {
  it("keeps succeeded_with_warnings when a continued setup is interrupted", () => {
    // A warned rollback offers Continue setup beside Retry rollback. Taking
    // Continue reopens the record, so a restart finds `continue_setup` as the
    // latest command and no cleanup pass in flight. Writing `not_needed` there
    // would make `canRetryCleanup` answer not-retryable and `canStartRollback`
    // answer already-attempted while the App Registration is still listed as
    // proven-owned: unremovable by either route.
    const op = newOp();
    recordAzureApp(op, { state: "created", appId: "app-1" });
    warnedCleanup(op, [
      {
        artifactType: "azure_app",
        target: "app-1",
        identity: "app-1",
        outcome: "warning",
        detail: "Entra was unreachable."
      }
    ]);
    finish(op, "failed_partial", { failure: { code: "setup-failed" } });
    acceptCommand(op, { kind: "continue_setup", attempt: 1 });
    op.state = "running";
    op.endedAt = null;

    reconcileRestoredOperation(op);

    expect(op.setupArtifacts.cleanup.state).toBe("succeeded_with_warnings");
    expect(canRetryCleanup(op)).toMatchObject({ ok: true });
  });

  it("still marks an untouched cleanup not_needed", () => {
    const op = newOp();
    recordAzureApp(op, { state: "created", appId: "app-1" });
    op.state = "running";

    reconcileRestoredOperation(op);

    expect(op.setupArtifacts.cleanup.state).toBe("not_needed");
  });
});

describe("persisted operation normalization boundaries", () => {
  it("fails closed when provider diagnostics or outcomes do not name a journal entry", () => {
    const op = newOp();

    expect(
      recordProviderMutationDiagnostics(op, "missing", {
        initial: "diagnostic",
        final: "final"
      })
    ).toBe(false);
    expect(settleProviderMutation(op, "missing", "confirmed")).toBe(false);
    expect(settleProviderMutation(op, "missing", "not-a-status")).toBe(false);
  });

  it("preserves rollback recovery while settling a provider mutation", () => {
    const op = newOp();
    const mutation = prepareProviderMutation(op, {
      kind: "azure.app.delete",
      target: "app-1"
    });
    op.providerRecovery.state = "rollback_pending";
    op.providerRecovery.guidance = "old guidance";

    expect(
      settleProviderMutation(
        op,
        mutation.mutationId,
        "confirmed",
        " deleted ",
        " app-1 ",
        true
      )
    ).toBe(true);
    expect(op.providerRecovery).toMatchObject({
      state: "rollback_pending",
      guidance: null,
      mutations: [
        {
          status: "confirmed",
          evidence: "deleted",
          providerId: "app-1",
          createdByOperation: true
        }
      ]
    });
  });

  it("keeps recovery active until every prepared provider mutation is settled", () => {
    const op = newOp();
    const first = prepareProviderMutation(op, {
      kind: "azure.app.create",
      target: "app-1"
    });
    const second = prepareProviderMutation(op, {
      kind: "github.environment.create",
      target: "contoso/store:dev"
    });

    settleProviderMutation(op, first.mutationId, "confirmed");
    expect(op.providerRecovery.state).toBe("reconciling");

    settleProviderMutation(
      op,
      second.mutationId,
      "manual_required",
      "Review the environment."
    );
    expect(op.providerRecovery).toMatchObject({
      state: "manual_required",
      guidance: "Review the environment."
    });
  });

  it("reuses mutation identity and keeps quarantined recovery states intact", () => {
    const op = newOp();
    op.providerRecovery = {
      state: "unrecoverable_legacy",
      guidance: "Review legacy resources.",
      mutations: []
    };
    const first = prepareProviderMutation(op, {
      kind: "azure.app.create",
      target: "app-1"
    });
    const duplicate = prepareProviderMutation(op, {
      kind: "azure.app.create",
      target: "app-1"
    });

    expect(duplicate.mutationId).toBe(first.mutationId);
    expect(op.providerRecovery.mutations).toHaveLength(1);
    expect(op.providerRecovery).toMatchObject({
      state: "unrecoverable_legacy",
      guidance: "Review legacy resources."
    });
    expect(
      providerMutationRecord(null, "azure.app.create", "app-1")
    ).toBeNull();
    expect(providerMutationRecord(op, "other", "missing")).toBeNull();
    expect(unresolvedProviderMutations(op, [])).toEqual([]);

    expect(
      recordProviderMutationDiagnostics(op, first.mutationId, {
        initial: "prepared",
        final: ""
      })
    ).toBe(true);

    const rollback = newOp();
    rollback.providerRecovery = {
      state: "rollback_pending",
      guidance: "Delete proven resources.",
      mutations: []
    };
    prepareProviderMutation(rollback, {
      kind: "azure.app.delete",
      target: "app-1"
    });
    expect(rollback.providerRecovery.state).toBe("rollback_pending");
  });

  it("retains manual recovery when the final non-manual mutation settles", () => {
    const op = newOp();
    const manual = prepareProviderMutation(op, {
      kind: "azure.app.create",
      target: "app-1"
    });
    const confirmed = prepareProviderMutation(op, {
      kind: "github.environment.create",
      target: "contoso/store:dev"
    });

    settleProviderMutation(
      op,
      manual.mutationId,
      "manual_required",
      "Review the app."
    );
    settleProviderMutation(op, confirmed.mutationId, "confirmed");

    expect(op.providerRecovery.state).toBe("manual_required");
  });

  it("keeps only complete provider mutations and normalizes their optional evidence", () => {
    const persisted = toPersistedOperation(newOp());
    persisted.providerRecovery = {
      state: "not-a-state",
      guidance: "",
      mutations: [
        null,
        {},
        { mutationId: "missing-kind" },
        { mutationId: "missing-target", kind: "azure.app.create" },
        {
          mutationId: "invalid-status",
          kind: "azure.app.create",
          target: "app",
          status: "done"
        },
        {
          mutationId: "rich",
          kind: "azure.app.create",
          target: "app",
          status: "confirmed",
          preparedAt: null,
          updatedAt: "",
          providerIdempotencyKey: "provider-key",
          providerId: 1234,
          createdByOperation: true,
          intent: {
            name: "radius-app",
            retries: 2,
            enabled: true,
            optional: null,
            nested: { ignored: true },
            "": "ignored"
          },
          reconcileAttempts: "2.9",
          initialDiagnostic: " initial ",
          finalDiagnostic: " final ",
          evidence: "created"
        }
      ]
    };

    const restored = fromPersistedOperation(persisted);

    expect(restored.providerRecovery).toMatchObject({
      state: "idle",
      guidance: null,
      mutations: [
        {
          mutationId: "rich",
          providerIdempotencyKey: "provider-key",
          providerId: "1234",
          createdByOperation: true,
          intent: {
            name: "radius-app",
            retries: 2,
            enabled: true,
            optional: null
          },
          reconcileAttempts: 2,
          initialDiagnostic: "initial",
          finalDiagnostic: "final",
          evidence: "created"
        }
      ]
    });
    expect(restored.providerRecovery.mutations[0].preparedAt).toBeTruthy();
    expect(restored.providerRecovery.mutations[0].updatedAt).toBeTruthy();
    expect(providerMutationsByKind(restored, "azure.app.create")).toHaveLength(
      1
    );
    expect(providerMutationsByKind(restored, "other")).toEqual([]);
  });

  it.each([
    ["missing provider key", { providerIdempotencyKey: null }],
    ["empty provider key", { providerIdempotencyKey: "" }],
    ["missing ownership", { createdByOperation: "yes" }],
    ["missing intent", { intent: null }],
    ["zero reconcile attempts", { reconcileAttempts: 0 }],
    ["invalid diagnostics", { initialDiagnostic: 42, finalDiagnostic: " " }],
    ["missing evidence", { evidence: 42 }]
  ])("defaults optional mutation data for %s", (_label, patch) => {
    const persisted = toPersistedOperation(newOp());
    persisted.providerRecovery = {
      state: "manual_required",
      guidance: "Review the provider.",
      mutations: [
        {
          mutationId: "minimal",
          kind: "github.environment.create",
          target: "contoso/store:dev",
          status: "manual_required",
          preparedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:01.000Z",
          ...patch
        }
      ]
    };

    const mutation =
      fromPersistedOperation(persisted).providerRecovery.mutations[0];

    expect(mutation).toMatchObject({
      mutationId: "minimal",
      providerIdempotencyKey: null,
      providerId: null,
      evidence: null
    });
  });

  it.each([
    ["primitive", "invalid"],
    ["arrays instead of collections", { commands: {}, outcomes: {} }],
    [
      "invalid stop and attempts",
      { stop: "requested", attempts: "once", commands: [], outcomes: [] }
    ]
  ])("restores safe control defaults from %s", (_label, saved) => {
    expect(readOperationControl(saved)).toEqual(createOperationControl());
  });

  it("normalizes command and outcome scalar fields without trusting invalid counters", () => {
    const control = readOperationControl({
      stop: {
        requestedAt: "",
        acknowledgedAt: 42,
        boundary: "safe-boundary"
      },
      attempts: {
        setup: 2.9,
        verification: -1,
        cleanup: Number.POSITIVE_INFINITY,
        deletion: "3"
      },
      commands: [
        {
          kind: "continue_setup",
          commandId: "command-1",
          state: "finished",
          attempt: -4,
          target: "",
          acceptedAt: null,
          completedAt: "2026-01-01T00:00:00.000Z",
          outcome: 42
        }
      ],
      outcomes: [
        null,
        {
          kind: "cleanup",
          attempt: "4.8",
          state: "failed_partial",
          code: "",
          recordedAt: null
        }
      ]
    });

    expect(control).toMatchObject({
      stop: {
        requestedAt: null,
        acknowledgedAt: null,
        boundary: "safe-boundary"
      },
      attempts: { setup: 2, verification: 0, cleanup: 0, deletion: 3 },
      commands: [
        {
          attempt: 0,
          target: "operation",
          completedAt: "2026-01-01T00:00:00.000Z",
          outcome: null
        }
      ],
      outcomes: [
        {
          kind: "cleanup",
          attempt: 4,
          code: null
        }
      ]
    });
    expect(control.commands[0].acceptedAt).toBeTruthy();
    expect(control.outcomes[0].recordedAt).toBeTruthy();
  });
});

describe("artifact ledger normalization boundaries", () => {
  it("normalizes complete legacy collections without inventing ownership proof", () => {
    const hash = "a".repeat(64);
    const ledger = readSetupArtifactLedger({
      azureApp: { state: "created", origin: "invalid", displayName: "app" },
      servicePrincipal: {
        state: "created",
        origin: "this_operation",
        objectId: "sp-1"
      },
      federatedCredentials: [
        null,
        { name: 42, subject: false, providerId: " credential-1 " }
      ],
      roleAssignments: [
        null,
        {
          assignmentId: 17,
          role: "Contributor",
          scope: "/subscriptions/sub",
          principalObjectId: ""
        }
      ],
      githubEnvironment: {
        state: "created",
        origin: "preexisting",
        repo: "contoso/store",
        name: "dev",
        providerId: 123
      },
      githubEnvironmentVariables: [
        null,
        {
          repo: "contoso/store",
          environment: "dev",
          environmentProviderId: "env-1",
          name: "AZURE_CLIENT_ID",
          valueSha256: hash,
          state: "deleted",
          previousKnown: true,
          previousValue: null
        }
      ],
      commit: {
        headSha: 123,
        workflowFiles: [
          {
            path: ".github/workflows/verify.yml",
            branch: 17,
            mode: "something-else",
            state: "something-else",
            previousBlobSha: "previous"
          }
        ]
      },
      cleanup: { attempts: 2 }
    });

    expect(ledger.azureApp.origin).toBe("unknown");
    expect(ledger.servicePrincipal.origin).toBe("this_operation");
    expect(ledger.federatedCredentials).toEqual([
      { name: "", subject: "", providerId: null },
      { name: "42", subject: "", providerId: "credential-1" }
    ]);
    expect(ledger.roleAssignments).toEqual([
      {
        assignmentId: null,
        role: "",
        scope: "",
        principalObjectId: null
      },
      {
        assignmentId: "17",
        role: "Contributor",
        scope: "/subscriptions/sub",
        principalObjectId: null
      }
    ]);
    expect(ledger.githubEnvironment.providerId).toBe("123");
    expect(ledger.githubEnvironmentVariables).toEqual([
      expect.objectContaining({
        state: "deleted",
        previousKnown: true,
        previousValue: null
      })
    ]);
    expect(ledger.commit).toMatchObject({
      headSha: "123",
      workflowFiles: [
        {
          branch: "17",
          mode: "default_branch",
          state: "committed",
          previousBlobKnown: true
        }
      ]
    });
    expect(ledger.cleanup.attempts).toBe(2);
  });

  it.each([
    ["missing repository", { repo: "" }],
    ["missing environment", { environment: "" }],
    ["missing name", { name: "" }],
    ["invalid digest", { valueSha256: "not-a-digest" }]
  ])("drops a GitHub variable with %s", (_label, patch) => {
    const ledger = readSetupArtifactLedger({
      githubEnvironmentVariables: [
        {
          repo: "contoso/store",
          environment: "dev",
          environmentProviderId: "env-1",
          name: "AZURE_CLIENT_ID",
          valueSha256: "b".repeat(64),
          previousKnown: true,
          previousValue: "old",
          ...patch
        }
      ]
    });

    expect(ledger.githubEnvironmentVariables).toEqual([]);
  });

  it.each([
    ["credentials", { federatedCredentials: {} }, "federatedCredentials"],
    ["roles", { roleAssignments: {} }, "roleAssignments"],
    [
      "variables",
      { githubEnvironmentVariables: {} },
      "githubEnvironmentVariables"
    ]
  ])("defaults a non-array %s collection", (_label, saved, field) => {
    expect(readSetupArtifactLedger(saved)[field]).toEqual([]);
  });
});

describe("setup continuation planning", () => {
  function continuationOp({
    identity = true,
    verification = null
  }: {
    identity?: boolean;
    verification?: any;
  } = {}) {
    const op = newOp();
    op.stages = buildStages({ includeIdentity: identity });
    op.verification = verification;
    return op;
  }

  const savedRun = {
    dispatchedAt: 1,
    workflow: ".github/workflows/verify.yml",
    ref: "refs/heads/main"
  };

  it.each([
    [
      "invalid resume point",
      continuationOp(),
      "not-a-step",
      false,
      "azure_app",
      STAGE_AUTHORIZE_IDENTITY,
      true,
      true
    ],
    [
      "identity work",
      continuationOp(),
      "service_principal",
      false,
      "service_principal",
      STAGE_AUTHORIZE_IDENTITY,
      true,
      true
    ],
    [
      "pre-existing credentials",
      continuationOp({ identity: false }),
      "azure_app",
      false,
      "azure_app",
      STAGE_CONFIGURE_ENVIRONMENT,
      false,
      true
    ],
    [
      "verification with a saved run through the identity route",
      continuationOp({ verification: savedRun }),
      "verification",
      false,
      "verification",
      STAGE_AUTHORIZE_IDENTITY,
      true,
      true
    ],
    [
      "verification with a saved run and pre-existing credentials",
      continuationOp({ identity: false, verification: savedRun }),
      "verification",
      false,
      "verification",
      STAGE_CONFIGURE_ENVIRONMENT,
      false,
      true
    ],
    [
      "recovered verification without a run",
      continuationOp(),
      "verification",
      true,
      "verification",
      STAGE_CONFIGURE_ENVIRONMENT,
      false,
      true
    ],
    [
      "recovered verification with incomplete run identity",
      continuationOp({ verification: { ...savedRun, ref: "" } }),
      "verification",
      true,
      "verification",
      STAGE_CONFIGURE_ENVIRONMENT,
      false,
      true
    ],
    [
      "recovered identity work",
      continuationOp(),
      "azure_app",
      true,
      "azure_app",
      STAGE_AUTHORIZE_IDENTITY,
      true,
      true
    ],
    [
      "recovered verification monitor",
      continuationOp({ verification: savedRun }),
      "verification",
      true,
      "verification",
      STAGE_VERIFY,
      false,
      false
    ]
  ])(
    "plans %s through the public continuation seam",
    (
      _label,
      op,
      requested,
      recovered,
      resumeFrom,
      stage,
      runIdentity,
      runEnvironment
    ) => {
      expect(planSetupContinuation(op, requested, recovered)).toEqual({
        resumeFrom,
        stage,
        runIdentity,
        runEnvironment
      });
    }
  );

  it.each([
    [false, STAGE_AUTHORIZE_IDENTITY, ["running", "pending", "pending"]],
    [true, STAGE_VERIFY, ["succeeded", "succeeded", "running"]]
  ])(
    "repositions stage state for a continuation with recovered verification %s",
    (recovered, stage, states) => {
      const op = continuationOp({ verification: savedRun });
      op.stages.forEach((entry) => {
        entry.state = "failed";
      });

      expect(
        applySetupResumePoint(op, "verification", recovered)
      ).toMatchObject({ stage });
      expect(op.stages.map((entry) => entry.state)).toEqual(states);
      expect(op.resumeFrom).toBe("verification");
    }
  );

  it("returns a safe plan when no operation or matching stage is available", () => {
    expect(applySetupResumePoint(null, "verification")).toMatchObject({
      stage: STAGE_CONFIGURE_ENVIRONMENT,
      runEnvironment: true
    });

    const op = continuationOp({ identity: false });
    op.stages = [{ id: "custom", label: "Custom", state: "failed" }];
    expect(applySetupResumePoint(op, "azure_app")).toMatchObject({
      stage: "custom"
    });
    expect(op.stages[0].state).toBe("running");
  });
});

describe("cleanup deletion selection boundaries", () => {
  function cleanupCandidate(artifactType) {
    const op = stoppedWithCreatedResources();
    recordGitHubEnvironmentVariable(op, {
      repo: "contoso/store",
      environment: "dev",
      environmentProviderId: "env-1",
      name: "AZURE_CLIENT_ID",
      valueSha256: "c".repeat(64),
      previousKnown: false
    });
    recordCommittedWorkflowFile(op, provenWorkflowFile());
    return {
      op,
      target: provenOwnedCleanupTargets(op).find(
        (entry) => entry.artifactType === artifactType
      )
    };
  }

  it.each([
    "azure_app",
    "service_principal",
    "github_environment",
    "github_environment_variable",
    "federated_credential",
    "role_assignment",
    "workflow_file"
  ])("refuses to remove a different %s identity", (artifactType) => {
    const { op, target } = cleanupCandidate(artifactType);

    expect(target).toBeTruthy();
    expect(
      recordCleanupDeletion(op, {
        artifactType,
        identity: `different:${target.identity}`
      })
    ).toBe(false);
    expect(
      provenOwnedCleanupTargets(op).some(
        (entry) =>
          entry.artifactType === artifactType &&
          entry.identity === target.identity
      )
    ).toBe(true);
  });

  it.each([
    ["azure_app", (op) => (op.setupArtifacts.azureApp.state = "reused")],
    [
      "service_principal",
      (op) => (op.setupArtifacts.servicePrincipal.state = "reused")
    ],
    [
      "github_environment",
      (op) => (op.setupArtifacts.githubEnvironment.state = "reused")
    ],
    [
      "github_environment_variable",
      (op) =>
        (op.setupArtifacts.githubEnvironmentVariables[0].state = "deleted")
    ],
    [
      "federated_credential",
      (op) => (op.setupArtifacts.federatedCredentials = [])
    ],
    ["role_assignment", (op) => (op.setupArtifacts.roleAssignments = [])],
    [
      "workflow_file",
      (op) => (op.setupArtifacts.commit.workflowFiles[0].state = "removed")
    ]
  ])("does not remove an already absent %s", (artifactType, makeAbsent) => {
    const { op, target } = cleanupCandidate(artifactType);
    makeAbsent(op);

    expect(
      recordCleanupDeletion(op, {
        artifactType,
        identity: target.identity
      })
    ).toBe(false);
  });

  it("fails closed for a missing operation or unknown artifact type", () => {
    expect(
      recordCleanupDeletion(null, {
        artifactType: "azure_app",
        identity: "app-1"
      })
    ).toBe(false);
    expect(
      recordCleanupDeletion(newOp(), {
        artifactType: "unknown",
        identity: "resource"
      })
    ).toBe(false);
  });
});

describe("retry snapshot restoration boundaries", () => {
  it("keeps the setup retry attempt across a save and restore", () => {
    const op = newOp();
    op.setupRetryAttempt = 3;

    expect(
      fromPersistedOperation(toPersistedOperation(op)).setupRetryAttempt
    ).toBe(3);
  });

  it("removes transient fields that did not exist in the saved retry snapshot", () => {
    const op = newOp();
    delete op.resumeFrom;
    delete op.inputRequired;
    delete op.verification;
    delete op.setupArtifacts;
    delete op.journey;
    const snapshot = snapshotRetryState(op);

    op.resumeFrom = "verification";
    op.setupRetryAttempt = 2;
    op.inputRequired = { code: "choose-app" };
    op.verification = { runId: "123" };
    op.setupArtifacts = { cleanup: { state: "running" } };

    rollbackRetryAttempt(op, snapshot);

    expect(op).not.toHaveProperty("resumeFrom");
    expect(op).not.toHaveProperty("setupRetryAttempt");
    expect(op).not.toHaveProperty("inputRequired");
    expect(op).not.toHaveProperty("verification");
    expect(op.setupArtifacts.cleanup.state).toBe("running");
  });

  it("restores every customer-visible retry field from an isolated snapshot", () => {
    const op = newOp();
    op.resumeFrom = "verification";
    op.setupRetryAttempt = 2;
    op.inputRequired = { code: "choose-app", metadata: { count: 2 } };
    op.verification = { runId: "123", workflowState: "active" };
    op.executionActive = true;
    op.journey.notifiedAt = "2026-01-01T00:00:00.000Z";
    op.setupArtifacts.cleanup = {
      state: "failed",
      ownerAssignment: "assigned",
      attempts: 2,
      results: []
    };
    const snapshot = snapshotRetryState(op);

    op.resumeFrom = "azure_app";
    op.setupRetryAttempt = 3;
    op.inputRequired = { code: "changed", metadata: { count: 99 } };
    op.verification.runId = "changed";
    op.executionActive = false;
    op.journey.notifiedAt = null;
    op.setupArtifacts.cleanup.state = "running";

    rollbackRetryAttempt(op, snapshot);

    expect(op).toMatchObject({
      resumeFrom: "verification",
      setupRetryAttempt: 2,
      inputRequired: { metadata: { count: 2 } },
      verification: { runId: "123", workflowState: "active" },
      executionActive: true,
      journey: { notifiedAt: "2026-01-01T00:00:00.000Z" },
      setupArtifacts: { cleanup: { state: "failed", attempts: 2 } }
    });
  });

  describe("verification workflow control boundaries", () => {
    it("returns no workflow state when verification is absent", () => {
      expect(verificationWorkflowState(null)).toBeNull();
      expect(verificationWorkflowState({})).toBeNull();
    });

    it.each([
      ["active", "active"],
      ["inactive", "inactive"],
      ["cancelling", "cancelling"],
      ["unknown", "unknown"],
      ["unsupported", null],
      [null, null]
    ])("projects workflow state %s", (workflowState, expected) => {
      expect(
        verificationWorkflowState({ verification: { workflowState } })
      ).toBe(expected);
    });

    it("sets workflow state on both new and existing verification records", () => {
      expect(setVerificationWorkflowState(null, "active")).toBeNull();

      const fresh = newOp();
      setVerificationWorkflowState(fresh, "active");
      expect(fresh.verification).toEqual({ workflowState: "active" });

      const existing = newOp();
      existing.verification = { runId: "123" };
      setVerificationWorkflowState(existing, "cancelling");
      expect(existing.verification).toEqual({
        runId: "123",
        workflowState: "cancelling"
      });
    });

    it.each([
      ["missing operation", null],
      ["already terminal", { state: "failed" }]
    ])("does not pause %s", (_label, candidate) => {
      const op = candidate ? { ...newOp(), ...candidate } : candidate;
      expect(pauseForProviderRestart(op)).toBe(op);
    });

    it("pauses verification and marks an already dispatched run unknown", () => {
      const op = newOp();
      enterStage(op, STAGE_VERIFY);
      op.verification = { dispatchedAt: "123", workflowState: "active" };

      pauseForProviderRestart(op);

      expect(isProviderRestartDecision(op)).toBe(true);
      expect(op).toMatchObject({
        state: "action_required",
        executionActive: false,
        terminal: {
          reason: "provider-restart-decision",
          interruptedStage: STAGE_VERIFY
        },
        verification: { workflowState: "unknown" },
        recoveryState: "provider_restart_decision"
      });
    });

    it("pauses outside verification without inventing a workflow state", () => {
      const op = newOp();
      op.currentStage = null;
      op.verification = { dispatchedAt: "not-a-number" };

      pauseForProviderRestart(op);

      expect(op.terminal.interruptedStage).toBeNull();
      expect(op.verification).not.toHaveProperty("workflowState");
    });

    it("preserves an existing stop acknowledgement while ending restart recovery", () => {
      const op = newOp();
      pauseForProviderRestart(op);
      op.control.stop = {
        requestedAt: "2026-01-01T00:00:00.000Z",
        acknowledgedAt: "2026-01-01T00:00:01.000Z",
        boundary: "existing"
      };
      op.stages[0].state = "running";
      op.stages[1].state = "pending";

      expect(stopProviderRestartDecision(op)).toBe(true);
      expect(op.control.stop).toEqual({
        requestedAt: "2026-01-01T00:00:00.000Z",
        acknowledgedAt: "2026-01-01T00:00:01.000Z",
        boundary: "existing"
      });
      expect(op.stages.map((stage) => stage.state)).toEqual([
        "warning",
        "pending",
        "pending"
      ]);
      expect(stopProviderRestartDecision(newOp())).toBe(false);
    });

    it("stops a minimal restart decision without requiring stage history", () => {
      const op = {
        state: "action_required",
        terminal: { reason: "provider-restart-decision" }
      };

      expect(stopProviderRestartDecision(op)).toBe(true);
      expect(op).toMatchObject({
        state: "cancelled",
        stopRequested: true,
        recoveryState: "stopped"
      });
    });

    it("refuses dismissal for missing and active operations", () => {
      expect(canDismissOperation(null)).toBe(false);
      expect(canDismissOperation(newOp())).toBe(false);
    });
  });

  describe("artifact recording input boundaries", () => {
    it("ignores incomplete federated credentials and upgrades only a matching record", () => {
      const op = newOp();

      expect(recordCreatedFederatedCredential(null, {})).toBeNull();
      expect(recordCreatedFederatedCredential(op, null)).toBe(op);
      recordCreatedFederatedCredential(op, { name: "", subject: "subject" });
      recordCreatedFederatedCredential(op, { name: "name", subject: "" });
      expect(op.setupArtifacts.federatedCredentials).toEqual([]);

      recordCreatedFederatedCredential(op, {
        name: "radius-dev",
        subject: "repo:contoso/store:environment:dev"
      });
      recordCreatedFederatedCredential(op, {
        name: "radius-dev",
        subject: "repo:contoso/store:environment:dev",
        providerId: null
      });
      recordCreatedFederatedCredential(op, {
        name: "radius-dev",
        subject: "repo:contoso/store:environment:dev",
        providerId: "credential-1"
      });

      expect(op.setupArtifacts.federatedCredentials).toEqual([
        {
          name: "radius-dev",
          subject: "repo:contoso/store:environment:dev",
          providerId: "credential-1"
        }
      ]);
    });

    it("deduplicates role assignments only when their provider identities are compatible", () => {
      const op = newOp();

      expect(recordCreatedRoleAssignment(null, {})).toBeNull();
      expect(recordCreatedRoleAssignment(op, null)).toBe(op);
      recordCreatedRoleAssignment(op, {
        role: "",
        scope: "/subscriptions/sub"
      });
      recordCreatedRoleAssignment(op, { role: "Contributor", scope: "" });
      expect(op.setupArtifacts.roleAssignments).toEqual([]);

      recordCreatedRoleAssignment(op, {
        assignmentId: "assignment-1",
        role: "Contributor",
        scope: "/subscriptions/sub",
        principalObjectId: "principal-1"
      });
      recordCreatedRoleAssignment(op, {
        assignmentId: "assignment-1",
        role: "Contributor",
        scope: "/subscriptions/sub",
        principalObjectId: "principal-1"
      });
      recordCreatedRoleAssignment(op, {
        assignmentId: "assignment-2",
        role: "Contributor",
        scope: "/subscriptions/sub",
        principalObjectId: "principal-1"
      });

      expect(op.setupArtifacts.roleAssignments).toHaveLength(2);
    });

    it("preserves a GitHub variable predecessor across repeated observations", () => {
      const op = newOp();
      const base = {
        repo: "contoso/store",
        environment: "dev",
        environmentProviderId: "env-1",
        name: "AZURE_CLIENT_ID",
        valueSha256: "d".repeat(64)
      };

      expect(recordGitHubEnvironmentVariable(null, base)).toBeNull();
      expect(recordGitHubEnvironmentVariable(op, null)).toBe(op);
      recordGitHubEnvironmentVariable(op, {
        ...base,
        previousKnown: true,
        previousValue: 42
      });
      expect(op.setupArtifacts.githubEnvironmentVariables[0]).toMatchObject({
        previousKnown: false,
        previousValue: null
      });

      op.setupArtifacts.githubEnvironmentVariables = [];
      recordGitHubEnvironmentVariable(op, {
        ...base,
        previousKnown: true,
        previousValue: "old"
      });
      recordGitHubEnvironmentVariable(op, {
        ...base,
        valueSha256: "e".repeat(64),
        previousKnown: false
      });

      expect(op.setupArtifacts.githubEnvironmentVariables[0]).toMatchObject({
        valueSha256: "e".repeat(64),
        previousKnown: true,
        previousValue: "old"
      });
    });
  });

  describe("verification acquisition timing boundaries", () => {
    it("ignores acquisition requests without an operation", () => {
      expect(
        markVerificationRetryAcquisition(null, "command", "classification")
      ).toBeNull();
      expect(hasReachedSetupCommitPoint(null)).toBe(false);
    });

    it("reuses a matching provisional deadline and replaces every other deadline", () => {
      const op = newOp();
      op.verification = {
        acquisitionDeadline: 123,
        acquisitionProvisional: true,
        acquisitionProvisionalToken: "token"
      };

      markVerificationRetryAcquisition(op, "command-1", "", "token");
      expect(op.verification).toMatchObject({
        acquisitionDeadline: 123,
        acquisitionPending: true,
        retryCommandId: "command-1",
        retryClassification: null
      });
      expect(op.verification).not.toHaveProperty("acquisitionProvisional");

      op.verification.acquisitionDeadline = 0;
      const renewed = ensureVerificationRetryAcquisitionDeadline(op);
      expect(renewed).toBeGreaterThan(0);
      expect(ensureVerificationRetryAcquisitionDeadline(op)).toBe(renewed);
      expect(ensureVerificationRetryAcquisitionDeadline(null)).toBe(0);
      expect(markVerificationRetryPrecondition(null, "token")).toBe(0);
    });

    it("forces a new deadline when the provisional token does not match", () => {
      const op = newOp();
      op.verification = {
        acquisitionDeadline: 1,
        acquisitionProvisional: true,
        acquisitionProvisionalToken: "old-token"
      };

      markVerificationRetryAcquisition(
        op,
        "command-2",
        "verification-failed",
        "new-token"
      );

      expect(op.verification.acquisitionDeadline).toBeGreaterThan(1);
      expect(op.verification.retryClassification).toBe("verification-failed");
    });
  });

  describe("tracked artifact summary boundaries", () => {
    function quietOperation() {
      const op = newOp();
      op.state = "running";
      op.setupArtifacts.cleanup.state = "not_started";
      return op;
    }

    it("omits a summary for an active operation with no tracked artifacts", () => {
      expect(projectCleanupSummary(quietOperation())).toBeNull();
      expect(projectCleanupSummary(null)).toBeNull();
    });

    it.each([
      ["Azure app", (op) => (op.setupArtifacts.azureApp.state = "created")],
      [
        "service principal",
        (op) => (op.setupArtifacts.servicePrincipal.state = "created")
      ],
      [
        "candidate service principal",
        (op) => (op.setupArtifacts.servicePrincipal.state = "created_candidate")
      ],
      [
        "federated credential",
        (op) =>
          op.setupArtifacts.federatedCredentials.push({
            name: "credential",
            subject: "subject",
            providerId: null
          })
      ],
      [
        "role assignment",
        (op) =>
          op.setupArtifacts.roleAssignments.push({
            assignmentId: null,
            role: "Contributor",
            scope: "/subscriptions/sub",
            principalObjectId: null
          })
      ],
      [
        "GitHub environment",
        (op) => (op.setupArtifacts.githubEnvironment.state = "created")
      ],
      [
        "candidate GitHub environment",
        (op) =>
          (op.setupArtifacts.githubEnvironment.state = "created_candidate")
      ],
      [
        "GitHub variable",
        (op) =>
          op.setupArtifacts.githubEnvironmentVariables.push({
            state: "created",
            repo: "contoso/store",
            environment: "dev",
            environmentProviderId: "env-1",
            name: "AZURE_CLIENT_ID",
            valueSha256: "f".repeat(64),
            previousValue: null,
            previousKnown: false
          })
      ],
      [
        "workflow file",
        (op) =>
          op.setupArtifacts.commit.workflowFiles.push(provenWorkflowFile())
      ]
    ])("reports an active operation that tracks a %s", (_label, arrange) => {
      const op = quietOperation();
      arrange(op);

      expect(projectCleanupSummary(op)).not.toBeNull();
    });

    it.each([
      [null, "GitHub environment"],
      [{ repo: "contoso/store" }, "contoso/store"],
      [{ name: "dev" }, "dev"],
      [{ repo: "contoso/store", name: "dev" }, "contoso/store:dev"]
    ])("formats GitHub environment identity %#", (environment, expected) => {
      expect(formatGitHubEnvironmentLabel(environment)).toBe(expected);
    });

    it.each([
      [null, "#"],
      [{ artifactType: "azure_app" }, "azure_app#"],
      [
        { artifactType: "azure_app", identity: " App-1 ", target: "ignored" },
        "azure_app#app-1"
      ],
      [
        { artifactType: "azure_app", identity: "", target: " App-2 " },
        "azure_app#app-2"
      ]
    ])("builds stable cleanup keys %#", (entry, expected) => {
      expect(cleanupTargetKey(entry)).toBe(expected);
    });

    it("projects sparse artifact labels without claiming missing identity", () => {
      const op = quietOperation();
      op.state = "failed_partial";
      op.setupArtifacts.servicePrincipal = {
        state: "created",
        origin: "this_operation",
        appId: null,
        objectId: "sp-1"
      };
      op.setupArtifacts.commit.workflowFiles = [
        {
          ...provenWorkflowFile(),
          path: "",
          branch: null
        }
      ];
      op.setupArtifacts.githubEnvironmentVariables = [
        {
          state: "created",
          repo: "",
          environment: "",
          environmentProviderId: "env-1",
          name: "",
          valueSha256: "f".repeat(64),
          previousValue: null,
          previousKnown: false
        }
      ];

      const summary = projectCleanupSummary(op);

      expect(summary.retainedArtifacts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "service_principal",
            target: "Service Principal for App Registration"
          })
        ])
      );
    });

    it("uses only the current cleanup attempt and normalizes sparse results", () => {
      const op = quietOperation();
      op.state = "failed_partial";
      op.setupArtifacts.cleanup = {
        state: "failed",
        ownerAssignment: "assigned",
        attempts: 2,
        results: [
          null,
          {
            attempt: 1,
            artifactType: "azure_app",
            outcome: "deleted",
            target: "old"
          },
          {
            attempt: 2,
            artifactType: "azure_app",
            outcome: "warning",
            target: null,
            detail: ""
          },
          {
            attempt: 2,
            artifactType: "service_principal",
            outcome: "not_found",
            target: "Service Principal"
          }
        ]
      };

      const summary = projectCleanupSummary(op);

      expect(summary.results).toEqual([
        {
          artifactType: "azure_app",
          outcome: "warning",
          target: "",
          detail: null
        },
        {
          artifactType: "service_principal",
          outcome: "not_found",
          target: "Service Principal",
          detail: null
        }
      ]);
    });

    it.each([
      null,
      { attempts: 0, results: [] },
      { attempts: 1, results: "invalid" }
    ])("treats malformed cleanup history %# as empty", (cleanup) => {
      const op = quietOperation();
      op.state = "failed_partial";
      op.setupArtifacts.cleanup = cleanup;

      const summary = projectCleanupSummary(op);

      expect(summary.results).toEqual([]);
    });
  });

  describe("verification provenance boundaries", () => {
    function verifiedOperation() {
      const op = newOp();
      op.provider = "azure";
      op.context.githubLogin = "alice";
      op.verification = {
        workflow: ".github/workflows/verify.yml",
        ref: "refs/heads/main",
        environment: "dev"
      };
      op.setupArtifacts.commit.mode = "default_branch";
      op.setupArtifacts.azureApp.appId = "app-1";
      return op;
    }

    it.each([
      ["repository", (op) => (op.repo = "")],
      ["environment", (op) => (op.environment = "")],
      ["GitHub login type", (op) => (op.context.githubLogin = 42)],
      ["GitHub login value", (op) => (op.context.githubLogin = " ")],
      ["workflow type", (op) => (op.verification.workflow = 42)],
      ["workflow value", (op) => (op.verification.workflow = "")],
      ["ref type", (op) => (op.verification.ref = 42)],
      ["ref value", (op) => (op.verification.ref = "")],
      [
        "verification environment type",
        (op) => (op.verification.environment = 42)
      ],
      [
        "verification environment value",
        (op) => (op.verification.environment = "")
      ],
      [
        "commit point",
        (op) => {
          op.setupArtifacts.commit.mode = "not_started";
          op.setupArtifacts.commit.workflowFiles = [];
        }
      ],
      [
        "Azure identity",
        (op) => {
          op.setupArtifacts.azureApp.appId = null;
          op.setupArtifacts.servicePrincipal.appId = null;
        }
      ]
    ])("rejects missing %s provenance", (_label, removeProof) => {
      const op = verifiedOperation();
      removeProof(op);
      expect(hasVerificationProvenance(op)).toBe(false);
    });

    it("accepts workflow-file and provider-specific cloud provenance", () => {
      const azure = verifiedOperation();
      azure.setupArtifacts.commit.mode = "not_started";
      azure.setupArtifacts.commit.workflowFiles = [provenWorkflowFile()];
      azure.setupArtifacts.azureApp.appId = null;
      azure.setupArtifacts.servicePrincipal.appId = "sp-app";
      expect(hasVerificationProvenance(azure)).toBe(true);

      const aws = verifiedOperation();
      aws.provider = "aws";
      aws.context.cloud = { kind: "aws", region: "us-west-2" };
      aws.setupArtifacts.azureApp.appId = null;
      expect(hasVerificationProvenance(aws)).toBe(true);

      delete aws.context.cloud;
      expect(hasVerificationProvenance(aws)).toBe(false);
    });

    it("prefers a terminal pull request URL and falls back to the ledger", () => {
      const op = newOp();
      op.setupArtifacts.commit.pullRequestUrl = "https://example.test/ledger";
      expect(setupPullRequestUrl(op)).toBe("https://example.test/ledger");

      op.terminal = { pullRequestUrl: "https://example.test/terminal" };
      expect(setupPullRequestUrl(op)).toBe("https://example.test/terminal");

      op.terminal.pullRequestUrl = 42;
      op.setupArtifacts.commit.pullRequestUrl = 42;
      expect(setupPullRequestUrl(op)).toBeNull();
    });
  });

  describe("operation state helper boundaries", () => {
    it("leaves a record unchanged when a requested stage does not exist", () => {
      const op = newOp();
      op.stages[0].state = "failed";
      op.stages[1].state = "warning";
      const before = op.stages.map((stage) => stage.state);

      expect(enterStage(null, STAGE_VERIFY)).toBeNull();
      enterStage(op, "missing-stage");

      expect(op.currentStage).toBeNull();
      expect(op.stages.map((stage) => stage.state)).toEqual([
        ...before.slice(0, 2),
        "succeeded"
      ]);
      expect(setStageState(null, STAGE_VERIFY, "failed")).toBeNull();
      expect(setStageState(op, "missing-stage", "failed")).toBe(op);
    });

    it("uses safe prompt defaults and ignores terminal prompt requests", () => {
      const op = newOp();

      requireInput(op);

      expect(op.inputRequired).toMatchObject({
        code: "input-required",
        message: "",
        checkpoint: "input-required",
        metadata: null
      });
      finish(op, "failed");
      const prompt = op.inputRequired;
      expect(requireInput(op, { code: "ignored" })).toBe(op);
      expect(op.inputRequired).toBe(prompt);
      expect(requireInput(null, { code: "ignored" })).toBeNull();
    });

    it.each([
      ["non-string checkpoint", { checkpoint: 42 }],
      ["empty checkpoint", { checkpoint: "" }],
      ["primitive metadata", { metadata: "invalid" }],
      ["array metadata", { metadata: ["allowed", "object"] }]
    ])("normalizes %s at the prompt boundary", (_label, input) => {
      const op = newOp();

      requireInput(op, { code: "choose-app", ...input });

      expect(op.inputRequired.checkpoint).toBe("choose-app");
      expect(op.inputRequired.metadata).toEqual(
        Array.isArray(input.metadata) ? input.metadata : null
      );
    });

    it("normalizes step fields and warning details through the public recorder", () => {
      const op = newOp();

      expect(addStep(null, { label: "ignored" })).toBeNull();
      const step = addStep(op, {
        stage: "",
        kind: "not-a-kind",
        label: null,
        state: "not-a-state",
        warning: {}
      });

      expect(step).toMatchObject({
        stage: null,
        kind: "observation",
        label: "",
        state: "warning",
        warning: {
          code: "unknown",
          message: "",
          impact: "",
          remediationCommand: "",
          blocksFutureStep: ""
        }
      });
    });

    it.each([
      ["⏭️ Skipped", "skipped", "observation"],
      ["ℹ️ Informational", "succeeded", "observation"],
      ["plain text", "succeeded", "observation"],
      [null, "succeeded", "observation"]
    ])("maps legacy step %s to structured behavior", (text, state, kind) => {
      expect(addLegacyStep(newOp(), text)).toMatchObject({ state, kind });
    });

    it("filters empty cloud context fields and rejects incomplete updates", () => {
      const op = newOp();

      expect(setContext(null, { login: "alice" })).toBeNull();
      expect(setContext(op, null)).toBe(op);
      expect(setCloudContext(null, "azure", {})).toBeNull();
      expect(setCloudContext(op, "", {})).toBe(op);
      setCloudContext(op, "azure", {
        subscriptionId: "sub-1",
        tenantId: "",
        clientId: null,
        location: undefined,
        retries: 0
      });

      expect(op.context.cloud).toEqual({
        kind: "azure",
        subscriptionId: "sub-1",
        retries: 0
      });
    });

    it("does not reactivate or touch terminal operations", () => {
      const op = newOp();
      finish(op, "failed");
      const lastActivityAt = op.lastActivityAt;

      expect(setExecutionActive(null, true)).toBeNull();
      setExecutionActive(op, true);
      touchOperation(op, "2030-01-01T00:00:00.000Z");

      expect(op.executionActive).toBeUndefined();
      expect(op.lastActivityAt).toBe(lastActivityAt);
      expect(touchOperation(null)).toBeNull();
    });

    it("updates only structured request environments with a canonical name", () => {
      const op = newOp();
      op.context.requestedEnvironment = "requested-dev";
      op.request = { environment: { environment: "old" } };
      op.resumeRequest = { environment: { environment: "old-resume" } };

      expect(setCanonicalEnvironment(null, "canonical")).toBeNull();
      expect(setCanonicalEnvironment(op, null)).toBe(op);
      expect(setCanonicalEnvironment(op, "   ")).toBe(op);
      setCanonicalEnvironment(op, " canonical-dev ");

      expect(op.context).toMatchObject({
        requestedEnvironment: "requested-dev",
        canonicalEnvironment: "canonical-dev"
      });
      expect(op.request.environment.environment).toBe("canonical-dev");
      expect(op.resumeRequest.environment.environment).toBe("canonical-dev");
    });

    it.each([
      ["missing request", undefined],
      ["primitive request", "invalid"],
      ["missing environment", {}],
      ["primitive environment", { environment: "invalid" }],
      ["empty environment", { environment: {} }]
    ])("ignores a %s while canonicalizing", (_label, request) => {
      const op = newOp();
      op.request = request;
      op.resumeRequest = request;

      setCanonicalEnvironment(op, "canonical-dev");

      expect(op.context.canonicalEnvironment).toBe("canonical-dev");
    });

    it("uses the original operation environment when no requested name was recorded", () => {
      const op = newOp();
      delete op.context.requestedEnvironment;

      setCanonicalEnvironment(op, "canonical-dev");

      expect(op.context.requestedEnvironment).toBe("dev");
    });
  });
});

describe("Remove lock for an AWS deploy identity lock", () => {
  const LOCK = {
    policyArn: "arn:aws:iam::123456789012:policy/radius-lock-deploy",
    policyId: "LOCK0",
    holder: "The setup of environment prod in octo/shop",
    holderOperationId: "op-holder",
    since: "2026-10-30T11:00:00Z"
  };
  const setup = (wait: unknown) => {
    const op = createOperation({
      provider: "aws",
      repo: "octo/shop",
      environment: "dev",
      stages: buildStages({ includeIdentity: true })
    });
    setContext(op, { awsLockWait: wait });
    return op;
  };
  const deletion = (wait: unknown) => {
    const op = createOperation({
      provider: "aws",
      repo: "octo/shop",
      environment: "dev",
      kind: OPERATION_KIND_DELETE,
      stages: buildDeleteStages({ includeAwsCleanup: true })
    });
    setContext(op, { awsLockWait: wait });
    return op;
  };

  it("offers it ahead of Pause on a setup waiting for an old lock", () => {
    const actions = projectOperationActions(
      setup({ ...LOCK, removable: true })
    );
    expect(actions.map((action) => action.kind)).toEqual([
      "remove_aws_lock",
      "stop"
    ]);
    expect(actions[0]).toMatchObject({
      label: "Remove lock",
      tone: "danger",
      requiresConfirmation: true,
      confirmTitle: "Remove the lock on the deploy identity?",
      confirmLabel: "Remove lock",
      cancelLabel: "Keep waiting",
      description: `${LOCK.holder} (operation op-holder) has held the lock since 2026-10-30 11:00 UTC. Remove it only after you confirm that run has stopped. If it is still running, it and this run can overwrite each other's changes to the IAM role's trust policy.`
    });
    expect(actions[0].path).toMatch(/\/aws-lock\/remove\?policyId=LOCK0$/);
  });

  it("offers it alone on a live deletion waiting for an old lock", () => {
    expect(
      projectOperationActions(deletion({ ...LOCK, removable: true })).map(
        (action) => action.kind
      )
    ).toEqual(["remove_aws_lock"]);
    expect(projectOperationActions(deletion(null))).toEqual([]);
  });

  it.each([
    ["a lock not yet old enough", { ...LOCK, removable: false }],
    ["no lock", null],
    ["a lock with no ID", { ...LOCK, policyId: "", removable: true }],
    ["a lock with no ARN", { ...LOCK, policyArn: 7, removable: true }],
    ["a malformed wait", "waiting"]
  ])("does not offer it for %s", (_label, wait) => {
    expect(
      projectOperationActions(setup(wait)).map((action) => action.kind)
    ).toEqual(["stop"]);
    expect(removableAwsLockWait(setup(wait))).toBeNull();
  });

  it("does not offer it once the run has ended", () => {
    const op = setup({ ...LOCK, removable: true });
    finish(op, "failed", {});
    expect(removableAwsLockWait(op)).toBeNull();
    expect(removableAwsLockWait(null)).toBeNull();
  });

  it("names an unknown holder and time plainly", () => {
    expect(
      removableAwsLockWait(
        setup({
          policyArn: LOCK.policyArn,
          policyId: LOCK.policyId,
          removable: true
        })
      )
    ).toEqual({
      policyArn: LOCK.policyArn,
      policyId: LOCK.policyId,
      holder: "Another run",
      holderOperationId: "",
      since: "",
      stopped: false
    });
    expect(
      projectOperationActions(
        setup({
          policyArn: LOCK.policyArn,
          policyId: LOCK.policyId,
          removable: true
        })
      )[0].description
    ).toMatch(/^Another run has held the lock since an unknown time\. /);
  });
});

describe("a stopped AWS setup's deploy identity lock", () => {
  const LOCK_ARN =
    "arn:aws:iam::123456789012:policy/radius-lock-radius-deploy-contoso-store";
  const LOCK_ENTRY = {
    kind: "aws_deploy_identity_lock",
    target: "Lock on IAM role radius-deploy-contoso-store (policy ID LOCK0)"
  };
  const AWS_REQUEST = {
    needsAzureCredentials: false,
    github: { login: "octocat", credentialSource: "keyring" },
    environment: {
      repo: "contoso/store",
      environment: "dev",
      provider: "aws",
      accountId: "123456789012",
      region: "us-west-2",
      cluster: "shop",
      roleName: "radius-deploy-contoso-store",
      existingRoleArn: "",
      vpcId: "vpc-1",
      subnetIds: "subnet-a,subnet-b"
    }
  };

  function awsSetup({
    environment = "created",
    lock = true
  }: { environment?: string; lock?: boolean } = {}) {
    const op = createOperation({
      provider: "aws",
      repo: "contoso/store",
      environment: "dev",
      stages: buildStages({ includeIdentity: true })
    });
    op.context.githubLogin = "octocat";
    op.resumeRequest = structuredClone(AWS_REQUEST);
    ledgerEnvironment(op, environment);
    enterStage(op, STAGE_AUTHORIZE_IDENTITY);
    if (lock) {
      setContext(op, {
        awsDeployIdentityLock: { policyArn: LOCK_ARN, policyId: "LOCK0" }
      });
    }
    return op;
  }

  function stopped(options?: { environment?: string; lock?: boolean }) {
    const op = awsSetup(options);
    requestStop(op);
    stopAtBoundary(op, "after_environment");
    return op;
  }

  const action = (op, id) =>
    projectOperationActions(op).find((entry) => entry.id === id);

  it("can continue an AWS setup interrupted by a restart, and lists its lock", () => {
    const live = awsSetup();
    setExecutionActive(live, true);
    const restored = reconcileRestoredOperation(
      fromPersistedOperation(toPersistedOperation(live))
    );

    expect(restored.request).toBeUndefined();
    expect(restored.state).toBe("action_required");
    expect(canContinueSetup(restored)).toMatchObject({
      ok: true,
      resumeFrom: "aws_deploy_identity"
    });
    expect(projectCleanupSummary(restored).retainedArtifacts).toContainEqual(
      LOCK_ENTRY
    );
  });

  it("lists the lock with what a continuation reuses", () => {
    const summary = projectCleanupSummary(stopped());
    expect(summary.retainedArtifacts).toContainEqual(LOCK_ENTRY);
    expect(summary.created).not.toContainEqual(LOCK_ENTRY);
  });

  it("lists the lock as still present when the setup cannot continue", () => {
    const op = stopped();
    delete op.resumeRequest;
    const summary = projectCleanupSummary(op);
    expect(summary.created).toContainEqual(LOCK_ENTRY);
    expect(summary.retainedArtifacts).not.toContainEqual(LOCK_ENTRY);
  });

  it("reports a held lock even when the ledger tracks nothing", () => {
    const op = createOperation({
      provider: "aws",
      repo: "contoso/store",
      environment: "dev",
      stages: buildStages({ includeIdentity: true })
    });
    setContext(op, {
      awsDeployIdentityLock: { policyArn: LOCK_ARN, policyId: "LOCK0" }
    });
    finish(op, "action_required", { terminal: { reason: "fixture" } });
    expect(projectCleanupSummary(op).created).toEqual([LOCK_ENTRY]);
  });

  it.each([
    ["a running setup, which still holds it", () => awsSetup()],
    ["a released lock", () => stopped({ lock: false })],
    [
      "an Azure setup",
      () => {
        const op = stopped();
        op.provider = "azure";
        return op;
      }
    ]
  ])("does not list a lock for %s", (_label, build) => {
    const summary = projectCleanupSummary(build());
    expect([
      ...(summary?.created ?? []),
      ...(summary?.retainedArtifacts ?? [])
    ]).not.toContainEqual(LOCK_ENTRY);
  });

  it("releases the lock with Delete setup, and keeps nothing for it", () => {
    const rollback = action(stopped(), "rollback");
    expect(rollback.preview.removes).toEqual([
      { kind: "github_environment", target: "contoso/store:dev" },
      LOCK_ENTRY
    ]);
    expect(rollback.preview.keeps).not.toContainEqual(
      expect.objectContaining({ kind: LOCK_ENTRY.kind })
    );
  });

  it("confirms an Exit setup that only releases the lock", () => {
    const exit = action(stopped({ environment: "reused" }), "exit-setup");
    expect(exit).toMatchObject({
      label: "Exit setup",
      requiresConfirmation: true,
      confirmTitle: "Exit setup and remove what Radius created?",
      removesResources: true,
      description:
        "Radius closes this setup and releases the lock it holds on the deploy identity. Everything else that exists was already here before this attempt, so nothing else is removed."
    });
    expect(exit.preview.removes).toEqual([LOCK_ENTRY]);
  });

  it("names the lock in an Exit setup that also removes resources", () => {
    const exit = action(stopped(), "exit-setup");
    expect(exit.description).toBe(
      "Radius closes this setup and removes only the resources it proved it created during this attempt, including the GitHub environment it added. It also releases the lock this setup holds on the deploy identity. Anything it reused is left alone. This cannot be undone."
    );
    expect(exit.preview.removes).toContainEqual(LOCK_ENTRY);
  });

  it("releases the lock when abandoning a setup whose resources stay", () => {
    const op = stopped();
    op.verification = {
      dispatchedAt: Date.now(),
      workflow: "radius-verify-credentials-aws.yml",
      ref: "main",
      environment: "dev",
      runId: "42"
    };
    setVerificationWorkflowState(op, "active");
    const exit = action(op, "exit-setup");
    expect(exit.label).toBe("Abandon setup");
    expect(exit.description).toBe(
      "Radius closes this setup without deleting resources that may still be used by external work. It releases the lock this setup holds on the deploy identity. You can start Create Environment again, but you may need to remove or reuse the remaining resources manually."
    );
    expect(exit.preview.removes).toEqual([LOCK_ENTRY]);
  });

  it("keeps the existing copy when there is no lock to release", () => {
    const exit = action(
      stopped({ environment: "reused", lock: false }),
      "exit-setup"
    );
    expect(exit).toMatchObject({
      requiresConfirmation: false,
      removesResources: false,
      description:
        "Radius closes this setup. Everything that exists was already here before this attempt, so nothing is removed."
    });
  });

  it("names the lock in a cleanup retry", () => {
    const op = stopped();
    recordCleanupPass(op, "succeeded_with_warnings", [
      {
        attempt: 1,
        artifactType: "github_environment",
        target: "contoso/store/dev",
        identity: "contoso/store:dev",
        outcome: "warning",
        detail: "GitHub refused the delete."
      }
    ]);
    finish(op, "failed_partial", {
      failure: { code: "setup-cleanup-incomplete", stage: op.currentStage }
    });
    const retry = action(op, "retry-cleanup");
    expect(retry.preview.removes).toContainEqual(LOCK_ENTRY);
  });

  describe("while AWS environments are turned off", () => {
    const off = (op, id) =>
      projectOperationActions(op, { awsEnabled: false }).find(
        (entry) => entry.id === id
      );
    const KEPT_LOCK = {
      ...LOCK_ENTRY,
      reason: "retained",
      action:
        "AWS environments are turned off, so Radius will not release this lock. Turn them on and delete the setup, or run the command in its step to remove it by hand."
    };

    it("keeps the lock in Delete setup, saying why", () => {
      const rollback = off(stopped(), "rollback");
      expect(rollback.preview.removes).toEqual([
        { kind: "github_environment", target: "contoso/store:dev" }
      ]);
      expect(
        rollback.preview.keeps.filter((entry) => entry.kind === LOCK_ENTRY.kind)
      ).toEqual([KEPT_LOCK]);
    });

    it("does not confirm an Exit setup that would only have released the lock", () => {
      const exit = off(stopped({ environment: "reused" }), "exit-setup");
      expect(exit).toMatchObject({
        requiresConfirmation: false,
        removesResources: false,
        description:
          "Radius closes this setup. Everything that exists was already here before this attempt, so nothing is removed. The lock it holds on the deploy identity stays, because AWS environments are turned off."
      });
      expect(exit.preview.keeps).toContainEqual(KEPT_LOCK);
    });

    it("says the lock stays in an Exit setup that removes resources", () => {
      expect(off(stopped(), "exit-setup").description).toBe(
        "Radius closes this setup and removes only the resources it proved it created during this attempt, including the GitHub environment it added. The lock it holds on the deploy identity stays, because AWS environments are turned off. Anything it reused is left alone. This cannot be undone."
      );
    });

    it("says the lock stays when abandoning", () => {
      const op = stopped();
      op.verification = { runId: "42" };
      setVerificationWorkflowState(op, "active");
      const exit = off(op, "exit-setup");
      expect(exit.description).toBe(
        "Radius closes this setup without deleting resources that may still be used by external work. The lock it holds on the deploy identity stays, because AWS environments are turned off. You can start Create Environment again, but you may need to remove or reuse the remaining resources manually."
      );
      expect(exit.preview.removes).toEqual([]);
    });

    it("leaves the lock out of a cleanup retry", () => {
      const op = stopped();
      recordCleanupPass(op, "succeeded_with_warnings", [
        {
          attempt: 1,
          artifactType: "github_environment",
          target: "contoso/store/dev",
          identity: "contoso/store:dev",
          outcome: "warning",
          detail: "GitHub refused the delete."
        }
      ]);
      finish(op, "failed_partial", {
        failure: { code: "setup-cleanup-incomplete", stage: op.currentStage }
      });
      expect(off(op, "retry-cleanup").preview.removes).not.toContainEqual(
        LOCK_ENTRY
      );
    });

    it("projects the switch through the client view", () => {
      const view = toClientView(stopped({ environment: "reused" }), {
        awsEnabled: false
      });
      expect(
        view.actions.find((entry) => entry.id === "exit-setup")
      ).toMatchObject({ removesResources: false });
    });
  });

  it("tells a waiting run that a stopped setup's lock can go at once", () => {
    const op = awsSetup({ lock: false });
    setContext(op, {
      awsLockWait: {
        policyArn: LOCK_ARN,
        policyId: "LOCK9",
        holder: "The setup of environment dev in contoso/store",
        holderOperationId: "op-earlier",
        since: "2026-10-30T11:59:00Z",
        stopped: true,
        removable: true
      }
    });
    expect(removableAwsLockWait(op)).toMatchObject({ stopped: true });
    expect(action(op, "remove-aws-lock").description).toBe(
      "This lock is from an earlier attempt that stopped: The setup of environment dev in contoso/store (operation op-earlier), which took it at 2026-10-30 11:59 UTC. Remove it so this run can continue."
    );
  });

  it("names a stopped holder without an operation plainly", () => {
    const op = awsSetup({ lock: false });
    setContext(op, {
      awsLockWait: {
        policyArn: LOCK_ARN,
        policyId: "LOCK9",
        holder: "Another run",
        since: "2026-10-30T11:59:00Z",
        stopped: true,
        removable: true
      }
    });
    expect(action(op, "remove-aws-lock").description).toBe(
      "This lock is from an earlier attempt that stopped: Another run, which took it at 2026-10-30 11:59 UTC. Remove it so this run can continue."
    );
  });
});

describe("mayHaveStartedVerification", () => {
  const fresh = () => newOp();

  it("is false for a setup with no dispatch, commit, or workflow write", () => {
    expect(mayHaveStartedVerification(fresh())).toBe(false);
    expect(mayHaveStartedVerification(null)).toBe(false);
  });

  it.each([
    [
      "a dispatch time",
      (op) => {
        op.verification = { dispatchedAt: 1 };
      }
    ],
    [
      "a run id",
      (op) => {
        op.verification = { runId: 42 };
      }
    ],
    [
      "a commit mode",
      (op) => {
        recordCommitState(op, { mode: "default_branch", branch: "main" });
      }
    ],
    [
      "a committed workflow file",
      (op) => {
        getSetupArtifactLedger(op).commit.workflowFiles.push({
          path: ".github/workflows/radius-verify.yml"
        });
      }
    ],
    [
      "a workflow write in flight",
      (op) => {
        prepareProviderMutation(op, {
          kind: "github_workflow.put",
          target: "main:.github/workflows/radius-verify.yml"
        });
      }
    ],
    [
      "a dispatch in flight",
      (op) => {
        prepareProviderMutation(op, {
          kind: "github_workflow.dispatch",
          target: "radius-verify.yml"
        });
      }
    ]
  ])("is true for a setup that records %s", (_label, record) => {
    const op = fresh();
    record(op);
    expect(mayHaveStartedVerification(op)).toBe(true);
  });

  it.each([
    [
      "a blank run id and zero dispatch time",
      (op) => {
        op.verification = { dispatchedAt: 0, runId: " " };
      }
    ],
    [
      "a refused workflow write",
      (op) => {
        const mutation = prepareProviderMutation(op, {
          kind: "github_workflow.put",
          target: "main:.github/workflows/radius-verify.yml"
        });
        settleProviderMutation(
          op,
          mutation.mutationId,
          "not_applied",
          "HTTP 403"
        );
      }
    ],
    [
      "a GitHub environment write only",
      (op) => {
        prepareProviderMutation(op, {
          kind: "github_environment.put",
          target: "contoso/store:dev"
        });
      }
    ]
  ])("is false for a setup that records only %s", (_label, record) => {
    const op = fresh();
    record(op);
    expect(mayHaveStartedVerification(op)).toBe(false);
  });
});

describe("the AWS setup ledger", () => {
  const ROLE_ARN = "arn:aws:iam::123456789012:role/radius-deploy-contoso-store";
  const ROLE = "radius-deploy-contoso-store";
  const SUBJECT = "repo:contoso/store:environment:dev";

  function awsSetupWithChanges() {
    const op = createOperation({
      provider: "aws",
      repo: "contoso/store",
      environment: "dev",
      stages: buildStages({ includeIdentity: true })
    });
    op.context.githubLogin = "octocat";
    op.resumeRequest = {
      needsAzureCredentials: false,
      environment: { provider: "aws" }
    };
    ledgerEnvironment(op, "created", { providerId: "17" });
    recordAwsRole(op, {
      state: "created",
      origin: "this_operation",
      roleArn: ROLE_ARN,
      roleName: ROLE,
      roleId: "AROA1"
    });
    recordAwsTrustSubject(op, {
      roleArn: ROLE_ARN,
      roleName: ROLE,
      subject: SUBJECT
    });
    recordAwsRolePolicy(op, {
      roleArn: ROLE_ARN,
      roleName: ROLE,
      policyName: "radius-deploy-dev-1"
    });
    recordAwsAccessEntry(op, {
      roleArn: ROLE_ARN,
      roleName: ROLE,
      cluster: "shop",
      region: "us-west-2"
    });
    requestStop(op);
    stopAtBoundary(op, "after-aws-deploy-identity");
    return op;
  }

  it("removes AWS changes in reverse order, before the GitHub environment", () => {
    expect(
      provenOwnedCleanupTargets(awsSetupWithChanges()).map((target) => [
        target.artifactType,
        target.target
      ])
    ).toEqual([
      ["aws_access_entry", `IAM role ${ROLE} on EKS cluster shop (us-west-2)`],
      ["aws_role_policy", `radius-deploy-dev-1 on IAM role ${ROLE}`],
      [
        "aws_trust_subject",
        `${SUBJECT} in the trust policy of IAM role ${ROLE}`
      ],
      ["aws_role", `IAM role ${ROLE}`],
      ["github_environment", "contoso/store:dev"]
    ]);
  });

  it("offers Delete setup for a setup that only changed AWS", () => {
    const op = awsSetupWithChanges();
    getSetupArtifactLedger(op).githubEnvironment.state = "reused";
    expect(canStartRollback(op)).toMatchObject({
      ok: true,
      targets: expect.arrayContaining([
        expect.objectContaining({ artifactType: "aws_role" })
      ])
    });
    expect(projectCleanupSummary(op).retainedArtifacts).toContainEqual({
      kind: "aws_role",
      target: `IAM role ${ROLE}`
    });
  });

  it.each([
    ["Exit setup", false],
    ["Abandon setup", true]
  ])("lists every recorded AWS change in %s", (label, abandons) => {
    const op = awsSetupWithChanges();
    if (abandons) {
      op.verification = { runId: "42" };
      setVerificationWorkflowState(op, "active");
    }
    const action = projectOperationActions(op).find(
      (entry) => entry.id === "exit-setup"
    );
    expect(action.label).toBe(label);
    const listed = (
      abandons ?
        action.preview.manualActionRequired
      : action.preview.removes).map((entry: { kind: string }) => entry.kind);
    expect(listed).toEqual(
      expect.arrayContaining([
        "aws_access_entry",
        "aws_role_policy",
        "aws_trust_subject",
        "aws_role"
      ])
    );
  });

  describe("what Delete setup says it removes", () => {
    const preview = (op, options = {}) =>
      projectOperationActions(op, options).find(
        (action) => action.id === "rollback"
      ).preview;
    const keys = (entries) => entries.map((e) => `${e.kind}#${e.target}`);
    const CONDITIONAL = [
      {
        kind: "aws_access_entry",
        target: `IAM role ${ROLE} on EKS cluster shop (us-west-2), if nothing else uses it`
      },
      {
        kind: "aws_role",
        target: `IAM role ${ROLE}, if nothing else uses it`
      }
    ];

    // Another environment on the cluster can share the role and entry, and
    // only AWS and GitHub can tell. So the rows say what the rule is.
    it("names the role and access entry as removed only if nothing else uses them", () => {
      const removes = preview(awsSetupWithChanges()).removes;
      expect(removes).toEqual(expect.arrayContaining(CONDITIONAL));
      expect(removes).toContainEqual({
        kind: "aws_role_policy",
        target: `radius-deploy-dev-1 on IAM role ${ROLE}`
      });
    });

    it("keeps every AWS change, saying why, while AWS is turned off", () => {
      const { removes, keeps } = preview(awsSetupWithChanges(), {
        awsEnabled: false
      });
      expect(removes.map((entry) => entry.kind)).toEqual([
        "github_environment"
      ]);
      expect(
        keeps
          .filter((entry) => entry.kind.startsWith("aws_"))
          .map((entry) => [entry.kind, entry.action])
      ).toEqual(
        [
          "aws_access_entry",
          "aws_role_policy",
          "aws_trust_subject",
          "aws_role"
        ].map((kind) => [
          kind,
          "AWS environments are turned off, so Radius will not change this in AWS. Turn them on, then delete the setup again."
        ])
      );
    });

    it("keeps a trust subject other environments may present", () => {
      const op = awsSetupWithChanges();
      const shared = "repository_owner_id:11:repository_id:22";
      recordAwsTrustSubject(op, {
        roleArn: ROLE_ARN,
        roleName: ROLE,
        roleId: "AROA1",
        subject: shared
      });
      const { removes, keeps } = preview(op);
      const label = `${shared} in the trust policy of IAM role ${ROLE}`;
      expect(keys(removes)).not.toContain(`aws_trust_subject#${label}`);
      expect(keeps).toContainEqual({
        kind: "aws_trust_subject",
        target: label,
        reason: "retained",
        action:
          "This subject doesn't name one repository and this environment, so other environments may present it too. Radius keeps it."
      });
    });

    it.each([
      ["Delete setup", "rollback", {}],
      ["Delete setup with AWS off", "rollback", { awsEnabled: false }],
      ["Retry deletion", "retry-cleanup", {}]
    ])("lists no item in two places in %s", (_label, id, options) => {
      const op = awsSetupWithChanges();
      if (id === "retry-cleanup") {
        const targets = provenOwnedCleanupTargets(op);
        warnedCleanup(
          op,
          targets.map((target) => ({
            artifactType: target.artifactType,
            target: target.target,
            identity: target.identity,
            outcome: "warning",
            detail: "Radius did not get a result."
          }))
        );
        finish(op, "failed_partial", {
          failure: { code: "setup-cleanup-incomplete", stage: op.currentStage }
        });
      }
      const action = projectOperationActions(op, options).find(
        (entry) => entry.id === id
      );
      const { removes, keeps, manualActionRequired } = action.preview;
      // Compared by row before any "if nothing else uses it" suffix.
      const base = (entries) =>
        keys(entries).map((key) =>
          key.replace(/, if nothing else uses it$/, "")
        );
      const all = [
        ...base(removes),
        ...base(keeps),
        ...base(manualActionRequired)
      ];
      expect(all.length).toBeGreaterThan(0);
      expect(new Set(all).size).toBe(all.length);
    });
  });

  it("lists a reused role as kept, with why", () => {
    const op = awsSetupWithChanges();
    getSetupArtifactLedger(op).awsRole.state = "reused";
    getSetupArtifactLedger(op).awsRole.origin = "radius_earlier_setup";
    const rollback = projectOperationActions(op).find(
      (action) => action.id === "rollback"
    );
    expect(rollback.preview.removes).not.toContainEqual(
      expect.objectContaining({ kind: "aws_role" })
    );
    expect(rollback.preview.keeps).toContainEqual(
      expect.objectContaining({
        kind: "aws_role",
        reason: "reused",
        action: expect.stringContaining("this IAM role")
      })
    );
  });

  it.each([
    ["aws_role", (op) => op.setupArtifacts.awsRole.state],
    ["aws_trust_subject", (op) => op.setupArtifacts.awsTrustSubjects[0].state],
    ["aws_role_policy", (op) => op.setupArtifacts.awsRolePolicies[0].state],
    ["aws_access_entry", (op) => op.setupArtifacts.awsAccessEntries[0].state]
  ])("marks a removed %s deleted, only by its identity", (kind, state) => {
    const op = awsSetupWithChanges();
    const [target] = provenOwnedCleanupTargets(op).filter(
      (entry) => entry.artifactType === kind
    );
    expect(
      recordCleanupDeletion(op, { artifactType: kind, identity: "other" })
    ).toBe(false);
    expect(
      recordCleanupDeletion(op, {
        artifactType: kind,
        identity: target.identity
      })
    ).toBe(true);
    expect(state(op)).toBe("deleted");
    expect(
      recordCleanupDeletion(op, {
        artifactType: kind,
        identity: target.identity
      })
    ).toBe(false);
    expect(
      provenOwnedCleanupTargets(op).some((entry) => entry.artifactType === kind)
    ).toBe(false);
  });

  it("leads the role's identity with IAM's role id", () => {
    expect(
      cleanupArtifactIdentity("aws_role", {
        roleArn: ROLE_ARN,
        roleId: "AROA1"
      })
    ).toBe(`aroa1|${ROLE_ARN.toLowerCase()}`);
    expect(cleanupArtifactIdentity("aws_role", { roleArn: ROLE_ARN })).toBe(
      ROLE_ARN.toLowerCase()
    );
  });

  it("records one entry per identity and revives a removed one with its new role id", () => {
    const op = awsSetupWithChanges();
    const ledger = getSetupArtifactLedger(op);
    ledger.awsTrustSubjects[0].state = "deleted";
    recordAwsTrustSubject(op, {
      roleArn: ROLE_ARN,
      roleName: ROLE,
      roleId: "AROA2",
      subject: SUBJECT
    });
    expect(ledger.awsTrustSubjects).toEqual([
      {
        state: "created",
        roleArn: ROLE_ARN,
        roleName: ROLE,
        roleId: "AROA2",
        subject: SUBJECT
      }
    ]);
  });

  it.each([
    ["a trust subject", recordAwsTrustSubject, { roleArn: ROLE_ARN }],
    ["a policy", recordAwsRolePolicy, { roleArn: ROLE_ARN, roleName: ROLE }],
    [
      "an access entry",
      recordAwsAccessEntry,
      { roleArn: ROLE_ARN, roleName: ROLE, cluster: "shop" }
    ]
  ])("ignores %s it cannot target precisely", (_label, record, entry) => {
    const op = newOp();
    record(op, entry);
    record(op, null);
    expect(hasTrackedSetupArtifactsForTest(op)).toBe(false);
  });

  it("restores a saved AWS ledger and drops entries it cannot use", () => {
    const restored = readSetupArtifactLedger({
      awsRole: {
        state: "bogus",
        origin: "nowhere",
        roleArn: ROLE_ARN,
        roleName: " ",
        roleId: 7
      },
      awsTrustSubjects: [
        {
          state: "deleted",
          roleArn: ROLE_ARN,
          roleName: ROLE,
          roleId: "AROA1",
          subject: "s"
        },
        { roleArn: ROLE_ARN, roleName: ROLE },
        null,
        "text"
      ],
      awsRolePolicies: "not a list",
      awsAccessEntries: [
        {
          roleArn: ROLE_ARN,
          roleName: ROLE,
          cluster: "shop",
          region: "us-west-2"
        }
      ]
    });
    expect(restored.awsRole).toEqual({
      state: "not_started",
      origin: "unknown",
      roleArn: ROLE_ARN,
      roleName: null,
      roleId: "7"
    });
    expect(restored.awsTrustSubjects).toEqual([
      {
        state: "deleted",
        roleArn: ROLE_ARN,
        roleName: ROLE,
        roleId: "AROA1",
        subject: "s"
      }
    ]);
    expect(restored.awsRolePolicies).toEqual([]);
    expect(restored.awsAccessEntries).toEqual([
      {
        state: "created",
        roleArn: ROLE_ARN,
        roleName: ROLE,
        // Kept without one, so a rollback can refuse it.
        roleId: null,
        cluster: "shop",
        region: "us-west-2"
      }
    ]);
    expect(
      readSetupArtifactLedger({ awsRole: { state: "reused" } }).awsRole
    ).toMatchObject({ state: "reused" });
  });

  it("ignores a role record with nothing to record", () => {
    expect(recordAwsRole(null, { state: "created" })).toBeNull();
    const op = newOp();
    recordAwsRole(op, null);
    expect(op.setupArtifacts.awsRole.state).toBe("not_started");
  });

  it("drops a saved entry with no role", () => {
    expect(
      readSetupArtifactLedger({
        awsTrustSubjects: [{ roleName: ROLE, subject: SUBJECT }]
      }).awsTrustSubjects
    ).toEqual([]);
  });

  it.each([
    [
      "a created role",
      (op) =>
        recordAwsRole(op, {
          state: "created",
          roleArn: ROLE_ARN,
          roleName: ROLE
        })
    ],
    [
      "an added trust subject",
      (op) =>
        recordAwsTrustSubject(op, {
          roleArn: ROLE_ARN,
          roleName: ROLE,
          subject: SUBJECT
        })
    ],
    [
      "a written policy",
      (op) =>
        recordAwsRolePolicy(op, {
          roleArn: ROLE_ARN,
          roleName: ROLE,
          policyName: "p"
        })
    ],
    [
      "a created access entry",
      (op) =>
        recordAwsAccessEntry(op, {
          roleArn: ROLE_ARN,
          roleName: ROLE,
          cluster: "shop",
          region: "us-west-2"
        })
    ]
  ])("reports what exists while setup runs, for %s alone", (_label, record) => {
    const op = createOperation({
      provider: "aws",
      repo: "contoso/store",
      environment: "dev"
    });
    expect(projectCleanupSummary(op)).toBeNull();
    record(op);
    expect(projectCleanupSummary(op)).not.toBeNull();
  });

  it("keeps the AWS ledger through a save and restore", () => {
    const op = awsSetupWithChanges();
    const restored = fromPersistedOperation(toPersistedOperation(op));
    expect(restored.setupArtifacts.awsAccessEntries).toEqual(
      op.setupArtifacts.awsAccessEntries
    );
    expect(restored.setupArtifacts.awsRole).toEqual(op.setupArtifacts.awsRole);
  });
});

function hasTrackedSetupArtifactsForTest(op) {
  const ledger = getSetupArtifactLedger(op);
  return (
    ledger.awsTrustSubjects.length +
      ledger.awsRolePolicies.length +
      ledger.awsAccessEntries.length >
    0
  );
}
