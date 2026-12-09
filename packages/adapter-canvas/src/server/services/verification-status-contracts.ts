import type { SelectedGhExecutor } from "../../gh.js";
import type { WorkflowReadRequest } from "@radius-project/adapter-shared";

// A single completed-run step as `verify-status` reads it, shaped exactly like
// `getRunDetail`'s `WorkflowStep`: `conclusion` is nullable because the GitHub
// API returns null for a step that has not concluded.
export interface EnvironmentRunStep {
  name?: string;
  status?: string;
  conclusion?: string | null;
}

// The run detail `verify-status` consumes, shaped exactly like `getRunDetail`'s
// return: `status`/`conclusion` are the raw run strings and `steps` may be
// absent when the jobs sub-resource degraded.
export interface EnvironmentRunDetail {
  status?: string;
  conclusion?: string | null;
  steps?: EnvironmentRunStep[];
}

export interface VerificationStatusDependencies {
  errorMessage(error: unknown): string;
  redactDiagnostic(value: string): string;
  getOperation(operationId: string): unknown;
  getSelectedGitHubExecutor(
    operationId: string
  ): SelectedGhExecutor | null | undefined;
  isSelectedGitHubAuthorizationError(error: unknown): boolean;
  hasCompleteVerificationIdentity(operation: unknown): boolean;
  getRunDetail(
    repo: string,
    runId: number | string,
    executor?: SelectedGhExecutor,
    request?: WorkflowReadRequest
  ): Promise<EnvironmentRunDetail | null>;
  fetchRunLog(
    repo: string,
    runId: number | string,
    executor?: SelectedGhExecutor,
    request?: WorkflowReadRequest
  ): Promise<string | null>;
  extractErrorLines(logText?: string | null, max?: number): string[];
  extractGitHubActionsStepLog(
    logText: string | null | undefined,
    stepName: string
  ): string;
  explainOidcEnterpriseClaim(logText?: string | null): string;
  explainNoSubscriptions(logText?: string | null): string;
  addLegacyStep(operation: unknown, text: string): unknown;
  isTerminalState(state: unknown): boolean;
  finish(operation: unknown, state: unknown, options?: unknown): unknown;
  finishSucceeded(operation: unknown, terminal?: unknown): unknown;
  persistBestEffort(input: {
    operation: unknown;
    persist: () => Promise<void>;
    report?: (diagnostic: { code: string; message: string }) => void;
  }): Promise<boolean>;
  persistOperations(): Promise<void>;
  reportOperationDiagnostic(diagnostic: {
    code: string;
    message: string;
  }): void;
  stageVerify: string;
}
