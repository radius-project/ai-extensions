import type { CanvasRequestContext } from "../request-context.js";
import {
  templatePathParameters,
  type RouteHandlerRegistry
} from "../route-table.js";
import {
  createOperationsControlService,
  type OperationControlInput,
  type OperationControlService,
  type OperationsControlDependencies
} from "../services/operation-control.js";

export {
  retryRefusalMessage,
  type OperationsControlDependencies,
  type OperationScheduleKind,
  type RepositoryLockResult
} from "../services/operation-control.js";

export const STOP_OPERATION_ROUTE = "/api/operations/:operationId/stop";
export const CONTINUE_OPERATION_ROUTE = "/api/operations/:operationId/continue";
export const ROLLBACK_OPERATION_ROUTE = "/api/operations/:operationId/rollback";
export const EXIT_OPERATION_ROUTE = "/api/operations/:operationId/exit";
export const CANCEL_WORKFLOW_ROUTE =
  "/api/operations/:operationId/cancel-workflow";
export const RETRY_OPERATION_ROUTE =
  "/api/operations/:operationId/retry/:retryKind";
export const REMOVE_AWS_LOCK_ROUTE =
  "/api/operations/:operationId/aws-lock/remove";

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return "";
  }
}

async function runControlRoute(
  context: CanvasRequestContext,
  template: string,
  command: OperationControlInput["command"],
  service: OperationControlService
): Promise<void> {
  await context.readTextBody();
  const params = templatePathParameters(template, context.pathname);
  await service(
    {
      instanceId: context.instanceId,
      operationId: decodeSegment(params?.operationId ?? ""),
      command,
      retryKind: decodeSegment(params?.retryKind ?? ""),
      abandon: context.url.searchParams.get("mode") === "abandon",
      policyId: context.url.searchParams.get("policyId") ?? ""
    },
    ({ status, body }) => {
      context.response.setHeader("Content-Type", "application/json");
      context.response.setHeader("Cache-Control", "no-store");
      context.response.writeHead(status);
      context.response.end(JSON.stringify(body));
    }
  );
}

export function handleStopOperation(
  context: CanvasRequestContext,
  dependencies: OperationsControlDependencies
): Promise<void> {
  return runControlRoute(
    context,
    STOP_OPERATION_ROUTE,
    "stop",
    createOperationsControlService(dependencies)
  );
}

export function handleContinueOperation(
  context: CanvasRequestContext,
  dependencies: OperationsControlDependencies
): Promise<void> {
  return runControlRoute(
    context,
    CONTINUE_OPERATION_ROUTE,
    "continue",
    createOperationsControlService(dependencies)
  );
}

export function handleCancelWorkflow(
  context: CanvasRequestContext,
  dependencies: OperationsControlDependencies
): Promise<void> {
  return runControlRoute(
    context,
    CANCEL_WORKFLOW_ROUTE,
    "cancel-workflow",
    createOperationsControlService(dependencies)
  );
}

export function handleRollbackOperation(
  context: CanvasRequestContext,
  dependencies: OperationsControlDependencies
): Promise<void> {
  return runControlRoute(
    context,
    ROLLBACK_OPERATION_ROUTE,
    "rollback",
    createOperationsControlService(dependencies)
  );
}

export function handleExitOperation(
  context: CanvasRequestContext,
  dependencies: OperationsControlDependencies
): Promise<void> {
  return runControlRoute(
    context,
    EXIT_OPERATION_ROUTE,
    "exit",
    createOperationsControlService(dependencies)
  );
}

export function handleRetryOperation(
  context: CanvasRequestContext,
  dependencies: OperationsControlDependencies
): Promise<void> {
  return runControlRoute(
    context,
    RETRY_OPERATION_ROUTE,
    "retry",
    createOperationsControlService(dependencies)
  );
}

/**
 * Remove the AWS deploy identity lock a live setup or deletion waits for, once
 * a person confirmed its holder stopped. The query names the lock they saw.
 */
export function handleRemoveAwsLock(
  context: CanvasRequestContext,
  dependencies: OperationsControlDependencies
): Promise<void> {
  return runControlRoute(
    context,
    REMOVE_AWS_LOCK_ROUTE,
    "remove-aws-lock",
    createOperationsControlService(dependencies)
  );
}

export function createOperationsControlRoutes(
  control: OperationControlService | OperationsControlDependencies
): RouteHandlerRegistry {
  const service =
    typeof control === "function" ? control : (
      createOperationsControlService(control)
    );
  const bind =
    (template: string, command: OperationControlInput["command"]) =>
    (context: CanvasRequestContext) =>
      runControlRoute(context, template, command, service);
  return {
    [`POST ${STOP_OPERATION_ROUTE}`]: bind(STOP_OPERATION_ROUTE, "stop"),
    [`POST ${CONTINUE_OPERATION_ROUTE}`]: bind(
      CONTINUE_OPERATION_ROUTE,
      "continue"
    ),
    [`POST ${CANCEL_WORKFLOW_ROUTE}`]: bind(
      CANCEL_WORKFLOW_ROUTE,
      "cancel-workflow"
    ),
    [`POST ${ROLLBACK_OPERATION_ROUTE}`]: bind(
      ROLLBACK_OPERATION_ROUTE,
      "rollback"
    ),
    [`POST ${EXIT_OPERATION_ROUTE}`]: bind(EXIT_OPERATION_ROUTE, "exit"),
    [`POST ${RETRY_OPERATION_ROUTE}`]: bind(RETRY_OPERATION_ROUTE, "retry"),
    [`POST ${REMOVE_AWS_LOCK_ROUTE}`]: bind(
      REMOVE_AWS_LOCK_ROUTE,
      "remove-aws-lock"
    )
  };
}
