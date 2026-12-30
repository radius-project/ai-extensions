import type { GcpSwitch } from "../../gcp-switch.js";
import type { PluginCloudSource } from "../../plugin-clouds.js";
import type { PluginCloudSecrets } from "./plugin-cloud-secrets.js";
import type { SetupResumeRequest } from "@radius-project/core";
import type { EnvironmentExecutionOwner } from "../../runtime/environment-execution-owner.js";
import type { SelectionHandleClaim } from "./github-account-readiness.js";

type OperationRequest = SetupResumeRequest;

// The record `createOperation` returns and every seam that touches it. Typed as
// broadly as `operations.ts` types it (that module is all `any`), so the route
// stays a pass-through and never reimplements a field the registry owns.
export type OperationRecord = {
  operationId: string;
  currentStage: unknown;
  request?: unknown;
  resumeRequest?: unknown;
  [key: string]: unknown;
};

export type StartOperationResult =
  | { ok: true; operation: OperationRecord }
  | {
      ok: false;
      reason?: "operation-in-progress" | "previous-cleanup-required";
      conflict: { operationId: string; [key: string]: unknown };
    };

export type OperationStartConflict = Extract<
  StartOperationResult,
  { ok: false }
>;

// Seams the POST handler drives to register and start an environment operation.
// Every one is a single function the legacy arm already called; grouping them
// under one interface keeps the composition root readable without turning any
// of them into a broad port object.
export interface CreateOperationDependencies {
  // The developer-only AWS switch. Off, AWS environments are refused.
  awsEnabled: boolean;
  // Off unless the composition root turns GCP on.
  gcp?: GcpSwitch;
  // Off unless the composition root turns plugin clouds on.
  pluginClouds?: PluginCloudSource;
  pluginCloudSecrets?: PluginCloudSecrets;
  // Pure guards and factories. Injected rather than imported so the module
  // spawns nothing and the boundary of what this route can reach stays visible.
  isValidRepoSlug(value: unknown): boolean;
  isResourceGroupName(value: unknown): boolean;
  isAksClusterName(value: unknown): boolean;
  isKubernetesNamespace(value: string): boolean;
  isUuid(value: unknown): boolean;
  buildStages(options: {
    includeIdentity: boolean;
    pluginCloud?: boolean;
  }): unknown;
  createOperation(input: unknown): OperationRecord;
  claimSelectionHandle(input: {
    instanceId: string;
    repo: string;
    environment: string;
    handle: string;
  }): SelectionHandleClaim;
  startConflict(repo: string): OperationStartConflict | null;
  // Registry writes. `start` refuses a second operation for a repo already in
  // flight; `persist` durably records the registration before any work runs.
  startOperation(op: OperationRecord): StartOperationResult;
  persistOperations(): Promise<void>;
  // Closes a record out in a terminal state. Only reached on the persist-failure
  // path, exactly as the legacy arm reached it.
  finish(
    op: OperationRecord,
    state: string,
    options: { failure: Record<string, unknown> }
  ): void;
  // Bridges to the per-instance server-owned task runner. The migrated handler
  // is composed once at module init, but scheduling is per-instance closure
  // state, so the instance that received the request is passed through and the
  // composition root resolves the right runner. This is the one place the
  // module-level route reaches per-instance state, and it does so through a
  // single function rather than a handle to the instance map.
  //
  // Returns whether the operation was actually handed to a runner. In the
  // legacy arm this could not fail: the request was dispatched by the very
  // per-instance handler that owned the scheduler, so the scheduler was always
  // in scope. The migration replaced that closure with a map lookup keyed by
  // instance id, which reintroduces a should-never-happen miss (a stopped
  // instance, or a map out of sync). The handler repairs that case rather than
  // leaving an accepted operation durably `running` with no work behind it.
  scheduleEnvironmentOperation(
    instanceId: string | undefined,
    op: OperationRecord
  ): boolean;
  errorMessage(error: unknown): string;
}

export interface OperationActionRecord extends OperationRecord {
  state?: string;
  failure?: { code?: unknown; message?: unknown; [key: string]: unknown };
  inputRequired?: unknown;
  executionActive?: boolean;
  request?: OperationRequest;
  resumeRequest?: OperationRequest;
  repo?: unknown;
  environment?: unknown;
  provider?: unknown;
}

export interface OperationActionDependencies {
  claimAdmission: EnvironmentExecutionOwner["claimAdmission"];
  getOperation(operationId: string): OperationActionRecord | null | undefined;
  canResumeInput(
    operation: OperationActionRecord,
    input: {
      code: string;
      checkpoint?: string;
      repo?: string;
      environment?: string;
      provider?: string;
    }
  ): boolean;
  resumeAfterInput(operation: OperationActionRecord): void;
  requireInput(operation: OperationActionRecord, input: unknown): void;
  finish(
    operation: OperationActionRecord,
    state: string,
    options?: { failure: Record<string, unknown> }
  ): void;
  isTerminalState(state: unknown): boolean;
  canDismissOperation(operation: OperationActionRecord): boolean;
  dismissOperation(operation: OperationActionRecord): void;
  persistOperations(): Promise<void>;
  toClientView(operation: OperationActionRecord): unknown;
  scheduleEnvironmentOperation(
    instanceId: string | undefined,
    operation: OperationActionRecord
  ): boolean;
  errorMessage(error: unknown): string;
  inputRequiredState: string;
}
