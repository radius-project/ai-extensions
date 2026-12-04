import {
  admitApplicationDelete,
  type AdmittedApplicationDelete,
  type DeploymentRow
} from "@radius-project/core";
import {
  applicationDeleteRunTitle,
  dispatchApprovedApplicationDelete,
  type ApplicationDeleteDispatchResult
} from "./application-delete-dispatch.js";
import {
  resolveDeleteTemplateCommit,
  resolveImmutableDeleteBundle
} from "./application-delete-revision.js";

type Dispatch = Parameters<typeof dispatchApprovedApplicationDelete>[0];
type Target = Dispatch["target"];
type Selection = Pick<
  AdmittedApplicationDelete,
  "deploymentId" | "runUrl" | "runAttempt" | "provider"
>;
type SelectedGitHub = Parameters<typeof resolveImmutableDeleteBundle>[1] &
  Pick<Dispatch, "send" | "redact"> & {
    login: string;
    verifyIdentity(): Promise<void>;
    resolveDeployment(target: Target): Promise<DeploymentRow | null>;
  };

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ?
      Object.fromEntries(Object.entries(value))
    : null;
}

function runId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function refuseForce(): never {
  throw new Error("Force deletion is not supported by this entry point.");
}

async function findVerifiedRun(
  target: Target,
  bundle: Awaited<ReturnType<typeof resolveImmutableDeleteBundle>>,
  result: Exclude<ApplicationDeleteDispatchResult, { kind: "refused" }>,
  read: SelectedGitHub["read"]
): Promise<number | null> {
  const base = `/repos/${target.repo}/actions`;
  const workflow = bundle.workflowIds.application;
  const title = applicationDeleteRunTitle(target, result.correlationId);
  let candidate = result.kind === "accepted" ? result.runId : null;
  if (candidate === null) {
    const since = new Date(result.dispatchedAt - 10 * 60 * 1000).toISOString();
    const search = new URLSearchParams({
      event: "workflow_dispatch",
      created: `>=${since}`,
      per_page: "100"
    });
    const history = record(
      await read(`${base}/workflows/${workflow}/runs?${search}`)
    );
    const runs: unknown = history?.workflow_runs;
    if (!Array.isArray(runs) || history?.total_count !== runs.length)
      return null;
    for (const entry of runs as unknown[]) {
      const run = record(entry);
      if (!run || !runId(run.id) || typeof run.display_title !== "string")
        return null;
      if (run.display_title === title) {
        if (candidate !== null) return null;
        candidate = run.id;
      }
    }
    if (candidate === null) return null;
  }
  const run = record(await read(`${base}/runs/${candidate}`));
  const repository = record(run?.repository)?.full_name;
  return (
      run?.id === candidate &&
        run.workflow_id === workflow &&
        run.event === "workflow_dispatch" &&
        run.head_sha === bundle.commit &&
        run.display_title === title &&
        typeof repository === "string" &&
        repository.toLowerCase() === target.repo.toLowerCase()
    ) ?
      candidate
    : null;
}

export async function executeImmutableApplicationDelete(input: {
  target: Target;
  selection: Selection;
  approvedLogin: string;
  force: boolean;
  awsEnabled: boolean;
  github: SelectedGitHub;
  verifyApproval(context: {
    target: Target;
    identity: AdmittedApplicationDelete;
    login: string;
    workflow: { ref: string; commit: string; id: number };
  }): Promise<void>;
  now: Dispatch["now"];
  id: Dispatch["id"];
  assertCurrent: Dispatch["assertCurrent"];
}): Promise<ApplicationDeleteDispatchResult> {
  const {
    github,
    approvedLogin,
    force,
    awsEnabled,
    verifyApproval,
    now,
    id,
    assertCurrent
  } = input;
  const target = { ...input.target };
  const selection = { ...input.selection };
  if (force) refuseForce();
  if (!approvedLogin || approvedLogin !== github.login)
    return {
      kind: "refused",
      error: "The selected GitHub account does not match the approval."
    };
  if (!selection.deploymentId || !selection.runUrl)
    return {
      kind: "refused",
      error: "Deletion requires an exact deployment and source run."
    };
  if (
    selection.provider !== "azure" &&
    !(selection.provider === "aws" && awsEnabled)
  )
    return {
      kind: "refused",
      error: "The approved deployment provider is not enabled."
    };

  assertCurrent();
  await github.verifyIdentity();
  const sourceRevision = await resolveDeleteTemplateCommit((path) =>
    github.read(path)
  );
  const bundle = await resolveImmutableDeleteBundle(
    {
      repo: target.repo,
      sourceRevision,
      variant: awsEnabled ? "azure-aws" : "azure"
    },
    github
  );
  const admit = () =>
    admitApplicationDelete(target, selection, false, {
      async resolveDeployment() {
        const row = await github.resolveDeployment({ ...target });
        return row?.environment === target.environment ? row : null;
      },
      probeConflict: refuseForce
    });
  const admitted = await admit();
  if (admitted.kind !== "admitted")
    return {
      kind: "refused",
      error:
        admitted.kind === "identity-refused" ?
          admitted.error
        : `Deletion admission refused: ${admitted.kind}.`
    };

  const result = await dispatchApprovedApplicationDelete({
    target,
    identity: admitted.identity,
    force: false,
    ref: bundle.ref,
    workflowId: bundle.workflowIds.application,
    read: (path) => github.read(path),
    send: (args, options) => github.send(args, options),
    redact: (value) => github.redact(value),
    now,
    id,
    assertCurrent,
    async verifyApproval() {
      await verifyApproval({
        target: { ...target },
        identity: { ...admitted.identity },
        login: approvedLogin,
        workflow: {
          ref: bundle.ref,
          commit: bundle.commit,
          id: bundle.workflowIds.application
        }
      });
      if (github.login !== approvedLogin)
        throw new Error(
          "The selected GitHub account does not match the approval."
        );
      await github.verifyIdentity();
      if ((await admit()).kind !== "admitted")
        throw new Error(
          "The approved deployment changed or could not be revalidated."
        );
    }
  });
  if (result.kind === "refused") return result;

  let verified: number | null;
  try {
    verified = await findVerifiedRun(target, bundle, result, (path) =>
      github.read(path)
    );
  } catch {
    return {
      kind: "uncertain",
      correlationId: result.correlationId,
      dispatchedAt: result.dispatchedAt,
      error: `Could not read the GitHub run evidence (${result.correlationId}). The deletion may have started; Radius did not resend it.`
    };
  }
  if (verified === null)
    return {
      kind: "uncertain",
      correlationId: result.correlationId,
      dispatchedAt: result.dispatchedAt,
      error: `No unique delete run could be verified (${result.correlationId}). GitHub may not have listed the run yet, or the run evidence did not match. The deletion may have started; Radius did not resend it.`
    };
  return {
    kind: "accepted",
    runId: verified,
    correlationId: result.correlationId,
    dispatchedAt: result.dispatchedAt
  };
}
