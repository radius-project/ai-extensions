import { randomUUID } from "node:crypto";
import {
  DELETE_ENV_DISPATCHER_FILE,
  DELETE_ENV_GUARD_STEP_NAME,
  classifyCompletedDeleteEnvRun,
  type GhCommandResult,
  type RadiusEnvDeletionOutcome
} from "@radius-project/core";
import {
  dispatchWasRejected,
  readDispatchResponse
} from "./application-delete-dispatch.js";

export interface AzureEnvironmentDeleteTarget {
  repo: string;
  repoId: number;
  environment: string;
  environmentId: number;
  login: string;
  tenantId: string;
  clientId: string;
}

interface WorkflowIdentity {
  id: number;
  ref: string;
  revision: string;
}

export interface AzureEnvironmentDeleteDispatch {
  target: AzureEnvironmentDeleteTarget;
  workflow: WorkflowIdentity;
  correlationId: string;
  sentAt: number;
  state: "prepared" | "rejected" | "received" | "guard_blocked";
  runId?: number;
}

export interface AzureEnvironmentDeleteDispatchPorts {
  readGitHub(path: string): Promise<unknown>;
  // The executor must call beforeExecute immediately before starting the send.
  send(
    args: string[],
    options: { timeout: number; stdin: string; beforeExecute(): void }
  ): Promise<GhCommandResult>;
  prepareWorkflow(): Promise<WorkflowIdentity>;
  revalidate(target: AzureEnvironmentDeleteTarget): Promise<void>;
  assertWorkflowCurrent(workflow: WorkflowIdentity): Promise<void>;
  assertOwner(): void;
  readProviderJobs(runId: number): Promise<readonly ProviderJob[]>;
  save(dispatch: AzureEnvironmentDeleteDispatch): Promise<void>;
  now(): number;
  sleep(ms: number): Promise<void>;
  heartbeat?(): void | Promise<void>;
}

type ProviderStep = { name?: string; conclusion?: string | null };
type ProviderJob = {
  name: string;
  run_attempt: number;
  steps: readonly ProviderStep[];
};

function azureSteps(jobs: readonly ProviderJob[]): readonly ProviderStep[] {
  const azure = jobs.filter((job) => job.name === "Azure / Delete with Radius");
  return azure.length === 1 && azure[0].run_attempt === 1 ? azure[0].steps : [];
}

function uniqueStep(
  steps: readonly ProviderStep[],
  name: string,
  conclusion: string
): boolean {
  const matches = steps.filter((step) => step.name === name);
  return matches.length === 1 && matches[0].conclusion === conclusion;
}

function guardPreventedDeletion(steps: readonly ProviderStep[]): boolean {
  return (
    uniqueStep(steps, "Recheck approved Azure provider", "success") &&
    uniqueStep(steps, DELETE_ENV_GUARD_STEP_NAME, "failure") &&
    uniqueStep(steps, "Delete Radius resource", "skipped") &&
    uniqueStep(steps, "Teardown", "success")
  );
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ?
      Object.fromEntries(Object.entries(value))
    : {};
}

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function readAzureEnvironmentDeleteTarget(
  value: unknown
): AzureEnvironmentDeleteTarget | null {
  const {
    repo,
    repoId,
    environment,
    environmentId,
    login,
    tenantId,
    clientId
  } = object(value);
  if (
    typeof repo !== "string" ||
    !/^[\w.-]+\/[\w.-]+$/u.test(repo) ||
    !positiveId(repoId) ||
    typeof environment !== "string" ||
    !environment.trim() ||
    !positiveId(environmentId) ||
    typeof login !== "string" ||
    !login.trim() ||
    typeof tenantId !== "string" ||
    !tenantId.trim() ||
    typeof clientId !== "string" ||
    !clientId.trim()
  )
    return null;
  return {
    repo,
    repoId,
    environment,
    environmentId,
    login,
    tenantId,
    clientId
  };
}

export function sameAzureEnvironmentDeleteTarget(
  a: AzureEnvironmentDeleteTarget,
  b: AzureEnvironmentDeleteTarget
): boolean {
  return (
    a.repo.toLowerCase() === b.repo.toLowerCase() &&
    a.repoId === b.repoId &&
    a.environment.toLowerCase() === b.environment.toLowerCase() &&
    a.environmentId === b.environmentId &&
    a.login.toLowerCase() === b.login.toLowerCase() &&
    a.tenantId.toLowerCase() === b.tenantId.toLowerCase() &&
    a.clientId.toLowerCase() === b.clientId.toLowerCase()
  );
}

export function readAzureEnvironmentDeleteDispatch(
  value: unknown
): AzureEnvironmentDeleteDispatch | null {
  const {
    target: rawTarget,
    workflow,
    correlationId,
    sentAt,
    state,
    runId
  } = object(value);
  const target = readAzureEnvironmentDeleteTarget(rawTarget);
  const { id, ref, revision } = object(workflow);
  if (
    !target ||
    !positiveId(id) ||
    typeof ref !== "string" ||
    !ref ||
    typeof revision !== "string" ||
    !/^[a-f0-9]{40}$/u.test(revision) ||
    typeof correlationId !== "string" ||
    !/^env-delete-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      correlationId
    ) ||
    !positiveId(sentAt) ||
    (state !== "prepared" &&
      state !== "rejected" &&
      state !== "received" &&
      state !== "guard_blocked") ||
    (state === "received" || state === "guard_blocked" ?
      !positiveId(runId)
    : runId !== undefined)
  ) {
    return null;
  }
  return {
    target,
    workflow: { id, ref, revision },
    correlationId,
    sentAt,
    state,
    ...(positiveId(runId) ? { runId } : {})
  };
}

function runTitle(environment: string, correlationId: string): string {
  return `Radius - Delete Environment ${environment} ${correlationId}`;
}

function matchesRun(
  run: Record<string, unknown>,
  target: Pick<
    AzureEnvironmentDeleteTarget,
    "repoId" | "environment" | "login"
  >,
  evidence: Pick<AzureEnvironmentDeleteDispatch, "workflow" | "correlationId">,
  accountId?: number
): boolean {
  return (
    positiveId(run.id) &&
    run.workflow_id === evidence.workflow.id &&
    run.path === `.github/workflows/${DELETE_ENV_DISPATCHER_FILE}` &&
    run.event === "workflow_dispatch" &&
    run.run_attempt === 1 &&
    run.head_sha === evidence.workflow.revision &&
    run.head_branch === evidence.workflow.ref &&
    run.display_title ===
      runTitle(target.environment, evidence.correlationId) &&
    object(run.repository).id === target.repoId &&
    String(object(run.actor).login ?? "").toLowerCase() ===
      target.login.toLowerCase() &&
    (accountId === undefined || object(run.actor).id === accountId) &&
    typeof run.created_at === "string" &&
    Number.isFinite(Date.parse(run.created_at))
  );
}

export function matchesGuardedAzureEnvironmentDeleteRun(
  value: unknown,
  runId: number,
  target: Pick<
    AzureEnvironmentDeleteTarget,
    "repoId" | "environment" | "login"
  >,
  evidence: Pick<AzureEnvironmentDeleteDispatch, "workflow" | "correlationId">,
  accountId: number
): boolean {
  const run = object(value);
  return run.id === runId && matchesRun(run, target, evidence, accountId);
}

export async function findAzureEnvironmentDeleteRun(
  target: Pick<
    AzureEnvironmentDeleteTarget,
    "repo" | "repoId" | "environment" | "login"
  >,
  evidence: Pick<AzureEnvironmentDeleteDispatch, "workflow" | "correlationId">,
  ports: Pick<
    AzureEnvironmentDeleteDispatchPorts,
    "readGitHub" | "assertOwner"
  >,
  accountId?: number
): Promise<number | null> {
  const base = `/repos/${target.repo}/actions`;
  const pageSize = 100;
  const maxPages = 10;
  let candidate: number | undefined;
  let total: number | undefined;
  const seen = new Set<number>();
  for (let page = 1; page <= maxPages; page += 1) {
    ports.assertOwner();
    const response = object(
      await ports.readGitHub(
        `${base}/workflows/${evidence.workflow.id}/runs?event=workflow_dispatch&per_page=${pageSize}&page=${page}`
      )
    );
    const runs = response.workflow_runs;
    const count = response.total_count;
    if (
      !Array.isArray(runs) ||
      runs.length > pageSize ||
      typeof count !== "number" ||
      !Number.isSafeInteger(count) ||
      count < 0
    ) {
      throw new Error(
        "GitHub returned invalid environment delete run evidence."
      );
    }
    if (total !== undefined && count !== total) return null;
    total = count;
    for (const value of runs) {
      const run = object(value);
      if (accountId !== undefined) {
        if (!positiveId(run.id) || seen.has(run.id)) return null;
        seen.add(run.id);
      }
      if (!matchesRun(run, target, evidence, accountId)) continue;
      if (candidate !== undefined || !positiveId(run.id)) return null;
      candidate = run.id;
    }
    if (
      runs.length < pageSize ||
      (accountId !== undefined && seen.size === total)
    ) {
      if (
        (page - 1) * pageSize + runs.length !== total ||
        candidate === undefined
      )
        return null;
      if (accountId !== undefined) {
        ports.assertOwner();
        const run = object(await ports.readGitHub(`${base}/runs/${candidate}`));
        if (
          run.id !== candidate ||
          !matchesRun(run, target, evidence, accountId)
        )
          return null;
      }
      return candidate;
    }
  }
  return null;
}

export async function runAzureEnvironmentDeleteDispatch(
  target: AzureEnvironmentDeleteTarget,
  prior: AzureEnvironmentDeleteDispatch | null,
  ports: AzureEnvironmentDeleteDispatchPorts,
  waitMs = 30 * 60 * 1000
): Promise<RadiusEnvDeletionOutcome> {
  const base = `/repos/${target.repo}/actions`;
  const runPath = (id: number) => `${base}/runs/${id}`;
  let evidence = prior;
  if (evidence && !sameAzureEnvironmentDeleteTarget(evidence.target, target)) {
    throw new Error(
      "The saved environment deletion belongs to a different target or account."
    );
  }
  ports.assertOwner();
  await ports.revalidate(target);
  if (evidence?.state === "guard_blocked") {
    const runId = evidence.runId;
    const run = runId && object(await ports.readGitHub(runPath(runId)));
    if (
      !runId ||
      !run ||
      run.id !== runId ||
      !matchesRun(run, target, evidence) ||
      run.status !== "completed" ||
      run.conclusion !== "failure" ||
      !guardPreventedDeletion(azureSteps(await ports.readProviderJobs(runId)))
    ) {
      return {
        outcome: "failed",
        detail:
          "The earlier application guard refusal could not be verified. Inspect the recorded run manually; Radius will not resend."
      };
    }
  }
  if (
    !evidence ||
    evidence.state === "rejected" ||
    evidence.state === "guard_blocked"
  ) {
    ports.assertOwner();
    const workflow = await ports.prepareWorkflow();
    await ports.revalidate(target);
    await ports.assertWorkflowCurrent(workflow);
    const correlationId = `env-delete-${randomUUID()}`;
    evidence = readAzureEnvironmentDeleteDispatch({
      state: "prepared",
      target,
      workflow,
      correlationId,
      sentAt: ports.now()
    });
    if (
      !evidence ||
      correlationId === prior?.correlationId ||
      runTitle(target.environment, correlationId).length > 256
    ) {
      throw new Error("Could not bind the Azure environment delete dispatch.");
    }
    ports.assertOwner();
    await ports.save(evidence);
    let response: GhCommandResult | undefined;
    let started = false;
    try {
      await ports.revalidate(target);
      await ports.assertWorkflowCurrent(workflow);
      response = await ports.send(
        [
          "api",
          "--include",
          "--method",
          "POST",
          `${base}/workflows/${workflow.id}/dispatches`,
          "-H",
          "X-GitHub-Api-Version: 2026-03-10",
          "--input",
          "-"
        ],
        {
          timeout: 20000,
          beforeExecute: () => {
            ports.assertOwner();
            started = true;
          },
          stdin: JSON.stringify({
            ref: workflow.ref,
            return_run_details: true,
            inputs: {
              environment: target.environment,
              correlation_id: correlationId,
              expected_provider: "azure"
            }
          })
        }
      );
    } catch (error) {
      if (!started) {
        ports.assertOwner();
        await ports.save({ ...evidence, state: "rejected" });
        throw error;
      }
      // Once the executor crosses beforeExecute, a lost reply is ambiguous.
    }
    if (!started) {
      throw new Error("The executor did not report the delete send boundary.");
    }
    const raw =
      response && !response.timedOut ?
        readDispatchResponse(response.stdout)
      : null;
    if (raw && dispatchWasRejected(raw.status)) {
      ports.assertOwner();
      await ports.save({ ...evidence, state: "rejected" });
      return {
        outcome: "failed",
        detail: `GitHub refused environment deletion (HTTP ${raw.status}).`
      };
    }
    if (raw?.status === "200" && response?.code === 0) {
      let runId: unknown;
      try {
        runId = object(JSON.parse(raw.body)).workflow_run_id;
      } catch {
        // Reconcile the prepared record without trusting malformed receipts.
      }
      if (positiveId(runId)) {
        ports.assertOwner();
        evidence = { ...evidence, state: "received", runId };
        await ports.save(evidence);
      }
    }
  }

  let pending: AzureEnvironmentDeleteDispatch = evidence;
  const deadline = ports.now() + waitMs;
  let delay = 5000;
  do {
    ports.assertOwner();
    const proof: AzureEnvironmentDeleteDispatch = pending;
    let runId = proof.runId;
    if (!runId) {
      runId =
        (await findAzureEnvironmentDeleteRun(target, proof, ports)) ??
        undefined;
    }
    if (runId) {
      const run = object(await ports.readGitHub(runPath(runId)));
      if (
        run.id === runId &&
        run.workflow_id === proof.workflow.id &&
        run.display_title ===
          runTitle(target.environment, proof.correlationId) &&
        (run.head_sha !== proof.workflow.revision || run.run_attempt !== 1)
      ) {
        return {
          outcome: "failed",
          detail:
            "The recorded run used an unverified workflow revision or was rerun. It may have changed resources. Inspect it in GitHub Actions; Radius will not resend or clean up."
        };
      }
      if (run.id === runId && matchesRun(run, target, proof)) {
        if (proof.runId === undefined) {
          ports.assertOwner();
          pending = { ...proof, state: "received", runId };
          await ports.save(pending);
        }
        if (run.status === "completed") {
          const conclusion =
            typeof run.conclusion === "string" ? run.conclusion : null;
          const jobs =
            conclusion === "success" || conclusion === "failure" ?
              await ports.readProviderJobs(runId)
            : [];
          const steps = azureSteps(jobs);
          if (conclusion === "success") {
            if (
              ![
                "Recheck approved Azure provider",
                DELETE_ENV_GUARD_STEP_NAME,
                "Delete Radius resource",
                "Teardown"
              ].every((name) => uniqueStep(steps, name, "success"))
            ) {
              return {
                outcome: "failed",
                detail:
                  "GitHub did not confirm the Azure delete and state-save steps. Radius did not clean up the environment."
              };
            }
            await ports.revalidate(target);
            ports.assertOwner();
          }
          const classification = classifyCompletedDeleteEnvRun(
            conclusion,
            steps
          );
          if (classification.outcome === "apps_present") {
            if (!guardPreventedDeletion(steps)) {
              return {
                outcome: "failed",
                detail:
                  "The application guard failed, but GitHub did not confirm that deletion was skipped and state was saved. Inspect the recorded run manually; Radius will not resend."
              };
            }
            ports.assertOwner();
            await ports.save({ ...proof, state: "guard_blocked", runId });
          }
          if (classification.outcome === "failed") {
            return {
              ...classification,
              detail: `${classification.detail} Review the recorded run and resources manually. Radius will not resend it.`
            };
          }
          return classification;
        }
      }
    }
    const remaining = deadline - ports.now();
    if (remaining <= 0) break;
    await ports.heartbeat?.();
    await ports.sleep(Math.min(delay, remaining));
    delay = Math.min(Math.ceil(delay * 1.5), 15000);
  } while (ports.now() < deadline);

  return {
    outcome: "failed",
    detail: `Radius could not confirm environment deletion (${pending.correlationId}). Review the original GitHub Actions run. Radius did not send another request or clean up the environment.`
  };
}
