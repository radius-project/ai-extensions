import {
  DELETE_APP_DISPATCHER_FILE,
  shouldRetryWithKeyringCredential
} from "@radius-project/core";

type DispatchResult = {
  code: string | number;
  stderr: string;
  timedOut?: boolean;
};

interface ApplicationDeleteExecutionPorts {
  syncWorkflows(
    repo: string,
    environment: string,
    provider: string,
    files: string[]
  ): Promise<{ created: string[]; failed: { path: string; branch: string }[] }>;
  runGh(
    args: string[],
    timeout?: number,
    env?: NodeJS.ProcessEnv
  ): Promise<DispatchResult>;
  readProcessEnv(): NodeJS.ProcessEnv;
  now(): number;
  id(): string;
  sleep(ms: number): Promise<void>;
}

type ApplicationDeleteExecutionResult =
  | { kind: "sync-refused"; branch: string }
  | { kind: "dispatch-refused"; stderr: string }
  | {
      kind: "dispatch-indeterminate";
      dispatchedAt: number;
      correlationId: string;
    }
  | { kind: "accepted"; dispatchedAt: number; correlationId: string };

function isDispatcher(path: string): boolean {
  return path.split("/").pop() === DELETE_APP_DISPATCHER_FILE;
}

async function dispatchWithCredentialFallback(
  args: string[],
  ports: ApplicationDeleteExecutionPorts
): Promise<DispatchResult> {
  const first = await ports.runGh(args);
  if (first.code === 0 || first.timedOut) return first;
  const env = ports.readProcessEnv();
  if (
    !shouldRetryWithKeyringCredential({
      stderr: first.stderr,
      timedOut: first.timedOut,
      hasInjectedToken: Boolean(
        env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim()
      )
    })
  )
    return first;
  const fallbackEnv = { ...env };
  delete fallbackEnv.GH_TOKEN;
  delete fallbackEnv.GITHUB_TOKEN;
  const retry = await ports.runGh(args, 20000, fallbackEnv);
  return retry.code === 0 || retry.timedOut ? retry : first;
}

export async function executeApplicationDelete(
  target: { repo: string; environment: string; application: string },
  force: boolean,
  workflowFiles: readonly string[],
  ports: ApplicationDeleteExecutionPorts
): Promise<ApplicationDeleteExecutionResult> {
  const { repo, environment, application } = target;
  const sync = await ports.syncWorkflows(repo, environment, "", [
    ...workflowFiles
  ]);
  const failure = sync.failed.find(({ path }) => isDispatcher(path));
  if (failure) return { kind: "sync-refused", branch: failure.branch };

  const dispatchedAt = ports.now();
  const correlationId = `dep-${ports.id()}`;
  if (
    !/^dep-[a-zA-Z0-9-]{1,64}$/.test(correlationId) ||
    `Radius - Delete ${environment} [radius:v1 app=${application}] ${correlationId}`
      .length > 256
  )
    throw new Error(
      "The delete identity cannot fit the supported run-title contract. No workflow was dispatched."
    );
  const args = [
    "workflow",
    "run",
    DELETE_APP_DISPATCHER_FILE,
    "-f",
    "environment=" + environment,
    "-f",
    "application=" + application,
    "-f",
    "correlation_id=" + correlationId,
    ...(force ? ["-f", "force=true"] : []),
    "--repo",
    repo
  ];

  // Retry registration and input-schema lag, but never an ambiguous timeout.
  if (sync.created.some(isDispatcher)) await ports.sleep(3000);
  const retryDelays = [2000, 5000];
  let dispatch = await dispatchWithCredentialFallback(args, ports);
  for (const delay of retryDelays) {
    if (
      dispatch.code === 0 ||
      dispatch.timedOut ||
      (!/not found|HTTP 404/i.test(dispatch.stderr || "") &&
        !/unexpected inputs?/i.test(dispatch.stderr || ""))
    )
      break;
    await ports.sleep(delay);
    dispatch = await dispatchWithCredentialFallback(args, ports);
  }
  if (dispatch.timedOut)
    return { kind: "dispatch-indeterminate", dispatchedAt, correlationId };
  return dispatch.code === 0 ?
      { kind: "accepted", dispatchedAt, correlationId }
    : { kind: "dispatch-refused", stderr: dispatch.stderr };
}
