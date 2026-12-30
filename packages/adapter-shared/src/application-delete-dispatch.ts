import type { AdmittedApplicationDelete } from "@radius-project/core";

type Target = { repo: string; environment: string; application: string };
type Send = (
  args: string[],
  options: { timeout: number; beforeExecute(): void; stdin: string }
) => Promise<{
  code: number | string;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}>;

export interface ApplicationDeleteDispatchJournal {
  verifyAccount(): Promise<void>;
  beforeSend(evidence: { correlationId: string; dispatchedAt: number }): void;
  rejected(): void;
  received(runId: number): void;
}

export type ApplicationDeleteDispatchResult =
  | {
      kind: "accepted";
      runId: number | null;
      correlationId: string;
      dispatchedAt: number;
    }
  | {
      kind: "uncertain";
      error: string;
      correlationId: string;
      dispatchedAt: number;
    }
  | { kind: "refused"; error: string };

function safeId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("GitHub returned invalid application deletion evidence.");
  return Object.fromEntries(Object.entries(value));
}

export function readDispatchResponse(stdout: string) {
  const raw =
    /^HTTP\/\d+(?:\.\d+)? (\d{3})(?: [^\r\n]*)?\r?\n((?:[^\r\n]+\r?\n)*)\r?\n([\s\S]*)$/u.exec(
      stdout
    );
  if (
    !raw ||
    (raw[2] &&
      !raw[2]
        .trimEnd()
        .split(/\r?\n/u)
        .every((line) => /^[\w-]+:/u.test(line))) ||
    /^\s*HTTP\/\S+ \d{3}/u.test(raw[3])
  )
    return null;
  const [, status, headers, body] = raw;
  return { status, headers, body };
}

export function dispatchWasRejected(status: string) {
  return ["400", "401", "403", "404", "422", "429"].includes(status);
}

export function applicationDeleteRunTitle(
  target: { environment: string; application: string },
  correlation: string
) {
  return `Radius - Delete ${target.environment} [radius:v1 app=${target.application}] ${correlation}`;
}

export async function dispatchApprovedApplicationDelete(input: {
  target: Target;
  identity: AdmittedApplicationDelete;
  // What the dispatcher calls the provider, when that isn't its own name.
  approvedProvider?: string;
  force: boolean;
  ref: string;
  workflowId: number;
  read(path: string): Promise<unknown>;
  send: Send;
  redact(value: string): string;
  now(): number;
  id(): string;
  assertCurrent(): void;
  verifyApproval(evidence: { correlationId: string }): Promise<void>;
  journal?: ApplicationDeleteDispatchJournal;
  rejectionHint?(status: string, detail: string): string;
  staleTargetMessage?: string;
}): Promise<ApplicationDeleteDispatchResult> {
  const { target, identity, force, assertCurrent } = input;
  const { repo, application, environment } = target;
  const base = `/repos/${repo}`;
  const proof = identity.forceProof;
  if (
    force &&
    (!proof ||
      !safeId(proof.artifactId) ||
      !/^[a-f0-9]{64}$/u.test(proof.digest))
  )
    throw new Error("The force deletion has no verifiable conflict artifact.");

  const correlation = `dep-${input.id()}`;
  if (applicationDeleteRunTitle(target, correlation).length > 256)
    throw new Error(
      "The deletion target cannot fit the supported workflow run title."
    );
  assertCurrent();
  await input.verifyApproval({ correlationId: correlation });
  await input.journal?.verifyAccount();
  const history = await input.read(
    `${base}/deployments?environment=${encodeURIComponent(environment)}&per_page=1`
  );
  const latest =
    Array.isArray(history) && history.length === 1 ? record(history[0]) : null;
  if (
    !latest ||
    latest.environment !== environment ||
    !safeId(latest.id) ||
    String(latest.id) !== identity.deploymentId
  ) {
    return {
      kind: "refused",
      error:
        input.staleTargetMessage ??
        "The approved deployment is not the newest GitHub deployment record for this environment. No delete was dispatched."
    };
  }

  assertCurrent();
  // The selected executor invokes this hook immediately before starting the subprocess.
  const boundary: { dispatchedAt?: number } = {};
  let response;
  try {
    response = await input.send(
      [
        "api",
        "--include",
        "--method",
        "POST",
        `${base}/actions/workflows/${input.workflowId}/dispatches`,
        "-H",
        "X-GitHub-Api-Version: 2026-03-10",
        "--input",
        "-"
      ],
      {
        timeout: 20000,
        beforeExecute: () => {
          assertCurrent();
          if (boundary.dispatchedAt !== undefined)
            throw new Error("Cannot start the same delete dispatch twice.");
          const dispatchedAt = input.now();
          input.journal?.beforeSend({
            correlationId: correlation,
            dispatchedAt
          });
          boundary.dispatchedAt = dispatchedAt;
        },
        stdin: JSON.stringify({
          ref: input.ref,
          return_run_details: true,
          inputs: {
            application,
            environment,
            correlation_id: correlation,
            force,
            approved_provider: input.approvedProvider ?? identity.provider,
            approved_deployment_id: identity.deploymentId,
            approved_run_id: String(identity.runId),
            approved_run_attempt: String(identity.runAttempt),
            ...(force && proof ?
              { approved_force_proof: `${proof.artifactId}:${proof.digest}` }
            : {})
          }
        })
      }
    );
  } catch (error) {
    if (boundary.dispatchedAt === undefined) throw error;
  }
  const { dispatchedAt } = boundary;
  if (dispatchedAt === undefined)
    throw new Error("The executor did not report the delete send boundary.");
  const uncertain = {
    kind: "uncertain" as const,
    correlationId: correlation,
    dispatchedAt,
    error: `GitHub did not confirm the delete dispatch (${correlation}). The delete may already have started. Check GitHub Actions for the original run before taking further action. Radius did not resend this request.`
  };
  if (!response) return uncertain;
  const raw = readDispatchResponse(response.stdout);
  if (response.timedOut || !raw) return uncertain;
  const { status, headers, body } = raw;
  if (dispatchWasRejected(status)) input.journal?.rejected();
  if (status === "429") {
    const retryHeaders = headers
      .split(/\r?\n/u)
      .filter((header) => /^retry-after:/iu.test(header));
    const delay =
      retryHeaders.length === 1 ?
        /^retry-after:\s*([1-9]\d{0,3})\s*$/iu.exec(retryHeaders[0])?.[1]
      : undefined;
    return {
      kind: "refused",
      error:
        "GitHub rate limited the delete dispatch (HTTP 429). " +
        (delay ?
          `Wait at least ${delay} seconds before retrying.`
        : "Wait before retrying.")
    };
  }
  if (dispatchWasRejected(status))
    return {
      kind: "refused",
      error:
        `GitHub rejected the delete dispatch (HTTP ${status}). ${input.redact(response.stderr).slice(0, 1000)}`.trim() +
        (input.rejectionHint?.(status, body + "\n" + response.stderr) ?? "")
    };
  if (response.code !== 0 || (status !== "200" && status !== "204"))
    return uncertain;
  let runId = null;
  if (status === "200") {
    let value: unknown;
    try {
      value = JSON.parse(body);
    } catch {
      return uncertain;
    }
    if (
      !value ||
      typeof value !== "object" ||
      !("workflow_run_id" in value) ||
      !safeId(value.workflow_run_id)
    )
      return uncertain;
    runId = value.workflow_run_id;
    input.journal?.received(runId);
  }
  return { kind: "accepted", runId, correlationId: correlation, dispatchedAt };
}
