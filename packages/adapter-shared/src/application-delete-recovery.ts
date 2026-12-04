import { createHash } from "node:crypto";
import {
  confirmedWorkflowConclusion,
  DELETE_APP_DISPATCHER_FILE
} from "@radius-project/core";
import {
  applicationDeleteRunTitle,
  type ApplicationDeleteDispatchJournal,
  type ApplicationDeleteDispatchResult
} from "./application-delete-dispatch.js";
import type {
  DeleteSendIntent,
  DeploymentMutationClaim,
  DeploymentMutationClaims,
  DeploymentMutationTarget,
  PendingDelete
} from "./deployment-mutation-claims.js";

type Target = DeploymentMutationTarget & { repo: string };
type GitHubReader = {
  verifyIdentity(): Promise<void>;
  read(path: string): Promise<unknown>;
  file(repo: string, path: string, commit: string): Promise<string | null>;
};
type GitHub = GitHubReader & {
  login: string;
  reportError(error: unknown): void;
};
export type PrepareDeleteJournal = (
  evidence: Omit<
    DeleteSendIntent,
    "account" | "accountId" | "correlationId" | "dispatchedAt"
  >
) => ApplicationDeleteDispatchJournal;

const workflowPath = `.github/workflows/${DELETE_APP_DISPATCHER_FILE}`;
const clockSkew = 10 * 60 * 1000;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ?
      Object.fromEntries(Object.entries(value))
    : null;
}

function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export async function readDeploymentMutationRepository(
  repo: string,
  read: GitHubReader["read"]
): Promise<{ id: number; branch: string }> {
  const data = record(await read(`/repos/${repo}`));
  if (
    !isId(data?.id) ||
    typeof data.full_name !== "string" ||
    data.full_name.toLowerCase() !== repo.toLowerCase() ||
    typeof data.default_branch !== "string" ||
    !data.default_branch
  )
    throw new Error(
      "The selected account could not verify the deployment repository."
    );
  return { id: data.id, branch: data.default_branch };
}

export function deleteWorkflowDigest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function selectedAccountId(github: GitHub): Promise<number> {
  const account = record(await github.read("/user"));
  if (
    !isId(account?.id) ||
    typeof account.login !== "string" ||
    account.login.toLowerCase() !== github.login.toLowerCase()
  )
    throw new Error("The selected GitHub account could not be verified.");
  return account.id;
}

export async function observeRecordedDelete(
  target: Target,
  pending: PendingDelete,
  github: GitHubReader
): Promise<{ id: number; terminal: boolean } | null> {
  const { intent } = pending;
  await github.verifyIdentity();
  const base = `/repos/${target.repo}/actions`;
  const title = applicationDeleteRunTitle(
    { environment: intent.environment, application: intent.application },
    intent.correlationId
  );
  let candidate = pending.receipt;
  if (candidate === null) {
    const from = new Date(intent.dispatchedAt - clockSkew).toISOString();
    const until = new Date(intent.dispatchedAt + clockSkew).toISOString();
    let remaining: number | undefined;
    let total: number | undefined;
    const seen = new Set<number>();
    for (let page = 1; page <= 10; page++) {
      const params = new URLSearchParams({
        event: "workflow_dispatch",
        created: `${from}..${until}`,
        per_page: "100",
        page: String(page)
      });
      const data = record(
        await github.read(
          `${base}/workflows/${intent.workflowId}/runs?${params}`
        )
      );
      const rows: unknown = data?.workflow_runs;
      const count = data?.total_count;
      if (
        !Array.isArray(rows) ||
        typeof count !== "number" ||
        !Number.isSafeInteger(count) ||
        count < 0 ||
        count >= 1000
      )
        return null;
      total ??= count;
      remaining ??= count;
      if (count !== total || rows.length !== Math.min(100, remaining))
        return null;
      for (const value of rows as unknown[]) {
        const run = record(value);
        if (
          !isId(run?.id) ||
          typeof run.display_title !== "string" ||
          seen.has(run.id)
        )
          return null;
        seen.add(run.id);
        if (run.display_title === title) {
          if (candidate !== null) return null;
          candidate = run.id;
        }
      }
      remaining -= rows.length;
      if (remaining === 0) break;
    }
    if (remaining !== 0 || candidate === null) return null;
  }
  const runPath = `${base}/runs/${candidate}`;
  const latest = record(await github.read(runPath));
  const matches = (run: Record<string, unknown> | null) =>
    run?.id === candidate &&
    record(run.repository)?.id === target.repositoryId &&
    run.workflow_id === intent.workflowId &&
    run.path === workflowPath &&
    run.event === "workflow_dispatch" &&
    run.display_title === title &&
    typeof run.head_sha === "string" &&
    /^[a-f0-9]{40}$/u.test(run.head_sha);
  const terminal = (run: Record<string, unknown>) =>
    typeof run.status === "string" &&
    typeof run.conclusion === "string" &&
    Boolean(
      confirmedWorkflowConclusion({
        status: run.status,
        conclusion: run.conclusion
      })
    );
  if (!latest || !isId(latest.run_attempt) || !matches(latest)) return null;
  const original =
    latest.run_attempt === 1 ?
      latest
    : record(await github.read(`${runPath}/attempts/1`));
  if (
    !original ||
    original.run_attempt !== 1 ||
    !matches(original) ||
    typeof original.head_sha !== "string" ||
    latest.head_sha !== original.head_sha
  )
    return null;
  if (original.head_sha !== intent.commit) {
    if (!intent.ref.startsWith("refs/heads/") || !intent.workflowDigests)
      return null;
    for (const [file, digest] of Object.entries(intent.workflowDigests)) {
      const actual = await github.file(
        target.repo,
        `.github/workflows/${file}`,
        original.head_sha
      );
      if (actual === null || deleteWorkflowDigest(actual) !== digest)
        return null;
    }
  }
  return {
    id: candidate,
    terminal: terminal(original) && terminal(latest)
  };
}

export function createApplicationDeleteRecovery(
  claims: DeploymentMutationClaims
) {
  async function reconcile(target: Target, github: GitHubReader) {
    const pending = claims.pendingDelete(target);
    if (!pending) return null;
    const run = await observeRecordedDelete(target, pending, github);
    if (run?.terminal) claims.settleDelete(pending);
    return { pending, run };
  }

  return {
    reconcile,
    async reserveMutation(
      target: Pick<Target, "repo" | "environment">,
      github: GitHubReader
    ): Promise<(() => void) | null> {
      const { id } = await readDeploymentMutationRepository(
        target.repo,
        github.read
      );
      const identified = { ...target, host: "github.com", repositoryId: id };
      const release = claims.acquireTransient(identified);
      if (release) return release;
      const observed = await reconcile(identified, github);
      return observed?.run?.terminal ?
          claims.acquireTransient(identified)
        : null;
    },
    async execute(
      target: Target,
      github: GitHub,
      dispatch: (
        journal: PrepareDeleteJournal,
        accountId: number
      ) => Promise<ApplicationDeleteDispatchResult>
    ): Promise<ApplicationDeleteDispatchResult> {
      const prepared = claims.prepareDelete(target);
      if (!prepared) {
        const observed = await reconcile(target, github);
        return {
          kind: "refused",
          error:
            observed?.run?.terminal ?
              "The original delete workflow finished. Refresh the deployment and confirm again before sending a new request."
            : `A deployment mutation already owns this environment${observed ? ` (${observed.pending.intent.correlationId})` : ""}. Radius did not send another delete.`
        };
      }
      let claim: DeploymentMutationClaim | undefined;
      let intent: DeleteSendIntent | undefined;
      let released = false;
      const sentClaim = () => {
        if (!claim)
          throw new Error("The delete dispatch intent was not recorded.");
        return claim;
      };
      const releaseRejected = () => {
        claims.releaseRejected(sentClaim());
        released = true;
      };
      try {
        const accountId = await selectedAccountId(github);
        const result = await dispatch(
          (evidence) => ({
            async verifyAccount() {
              if ((await selectedAccountId(github)) !== accountId)
                throw new Error(
                  "The GitHub account changed before the approved dispatch."
                );
            },
            beforeSend(dispatchEvidence) {
              const next = {
                ...evidence,
                ...dispatchEvidence,
                account: github.login,
                accountId
              };
              claim = prepared.recordSend(next);
              intent = next;
            },
            noSend: releaseRejected,
            rejected: releaseRejected,
            received: (runId) => claims.recordReceipt(sentClaim(), runId)
          }),
          accountId
        );
        if (!intent || released) return result;
        const observed = await reconcile(target, github);
        if (
          observed?.pending.claim.token === sentClaim().token &&
          observed.run
        ) {
          return {
            kind: "accepted",
            runId: observed.run.id,
            correlationId: intent.correlationId,
            dispatchedAt: intent.dispatchedAt
          };
        }
        return uncertain(intent);
      } catch (error) {
        if (!intent || released) throw error;
        github.reportError(error);
        return uncertain(intent, true);
      } finally {
        prepared.close();
      }
    }
  };
}

function uncertain(
  intent: DeleteSendIntent,
  observationFailed = false
): ApplicationDeleteDispatchResult {
  return {
    kind: "uncertain",
    correlationId: intent.correlationId,
    dispatchedAt: intent.dispatchedAt,
    error: `Could not ${observationFailed ? "read or save evidence for" : "confirm"} the original GitHub delete run (${intent.correlationId}). The target remains blocked. Check GitHub Actions for the original run; Radius did not resend it.`
  };
}

export type ApplicationDeleteRecovery = ReturnType<
  typeof createApplicationDeleteRecovery
>;
