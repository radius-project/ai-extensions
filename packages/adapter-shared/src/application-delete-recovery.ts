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
type OperatorGitHub = GitHubReader & {
  login: string;
  readAccount?(): Promise<unknown>;
};
type GitHub = OperatorGitHub & {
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
const minimumAbandonmentAge = 24 * 60 * 60 * 1000;

interface ExplicitRunCandidate {
  runId: number;
  now(): number;
}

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

async function selectedAccountId(
  github: Pick<OperatorGitHub, "read" | "login" | "readAccount">
): Promise<number> {
  const account = record(
    await (github.readAccount ? github.readAccount() : github.read("/user"))
  );
  if (
    !isId(account?.id) ||
    typeof account.login !== "string" ||
    account.login.toLowerCase() !== github.login.toLowerCase()
  )
    throw new Error("The selected GitHub account could not be verified.");
  return account.id;
}

async function scanRecordedDeleteHistory(
  target: Target,
  intent: DeleteSendIntent,
  github: GitHubReader,
  until: number
): Promise<{ exactRuns: number[]; correlationVisible: boolean } | null> {
  const title = applicationDeleteRunTitle(intent, intent.correlationId);
  const created = `${new Date(intent.dispatchedAt - clockSkew).toISOString()}..${new Date(until).toISOString()}`;
  let total: number | undefined;
  const seen = new Set<number>();
  const exactRuns: number[] = [];
  let correlationVisible = false;
  // The validated count is below GitHub's 1000-result cap, and every
  // nonterminal page must contribute 100 new rows.
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({
      event: "workflow_dispatch",
      created,
      per_page: "100",
      page: String(page)
    });
    const data = record(
      await github.read(
        `/repos/${target.repo}/actions/workflows/${intent.workflowId}/runs?${params}`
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
    if (count !== total || rows.length !== Math.min(100, total - seen.size))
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
      if (run.display_title === title) exactRuns.push(run.id);
      if (run.display_title.split(/\s+/u).includes(intent.correlationId))
        correlationVisible = true;
    }
    if (seen.size === total) return { exactRuns, correlationVisible };
  }
}

export async function observeRecordedDelete(
  target: Target,
  pending: PendingDelete,
  github: GitHubReader,
  explicit?: ExplicitRunCandidate
): Promise<{
  id: number;
  terminal: boolean;
  conclusion: string | null;
  latestAttempt: number;
} | null> {
  const { intent } = pending;
  const recoveryRunId = explicit?.runId;
  await github.verifyIdentity();
  const base = `/repos/${target.repo}/actions`;
  const title = applicationDeleteRunTitle(
    { environment: intent.environment, application: intent.application },
    intent.correlationId
  );
  if (
    recoveryRunId !== undefined &&
    (!isId(recoveryRunId) ||
      (pending.receipt !== null && pending.receipt !== recoveryRunId))
  )
    return null;
  let candidate = pending.receipt ?? recoveryRunId ?? null;
  if (candidate === null) {
    const matches = await scanRecordedDeleteHistory(
      target,
      intent,
      github,
      intent.dispatchedAt + clockSkew
    );
    if (matches?.exactRuns.length !== 1) return null;
    candidate = matches.exactRuns[0];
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
  const conclusion = (run: Record<string, unknown>) =>
    (typeof run.status === "string" &&
      typeof run.conclusion === "string" &&
      confirmedWorkflowConclusion({
        status: run.status,
        conclusion: run.conclusion
      })) ||
    null;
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
  if (
    pending.receipt === null &&
    record(original.actor)?.id !== intent.accountId
  )
    return null;
  if (explicit && pending.receipt === null) {
    // A supplied run bypasses listing, not original dispatch provenance.
    const createdAt =
      typeof original.created_at === "string" ?
        Date.parse(original.created_at)
      : NaN;
    if (!Number.isFinite(createdAt)) return null;
    const now = explicit.now();
    const earliest = intent.dispatchedAt - clockSkew;
    const latestAllowed = now + clockSkew;
    if (
      !Number.isSafeInteger(now) ||
      !Number.isSafeInteger(latestAllowed) ||
      now < earliest
    )
      throw new Error(
        "Radius could not verify the recovery time window. Check the host clock and try again. The target remains blocked."
      );
    if (createdAt < earliest || createdAt > latestAllowed) return null;
  }
  const originalConclusion = conclusion(original);
  return {
    id: candidate,
    terminal: originalConclusion !== null && conclusion(latest) !== null,
    // A rerun cannot replace the original dispatch's outcome.
    conclusion: originalConclusion,
    latestAttempt: latest.run_attempt
  };
}

export function createApplicationDeleteRecovery(
  claims: DeploymentMutationClaims
) {
  async function readUnconfirmedForOperator(
    target: Target,
    application: string,
    github: OperatorGitHub
  ) {
    const pending = claims.pendingDelete(target);
    if (!pending || pending.intent.application !== application)
      throw new Error("No pending delete was found for this application.");
    if (pending.receipt !== null)
      throw new Error(
        "A run receipt is on file. Use exact-run recovery instead."
      );
    await github.verifyIdentity();
    if ((await selectedAccountId(github)) !== pending.intent.accountId)
      throw new Error(
        "Only the original GitHub account may abandon this claim."
      );
    return pending;
  }

  async function reconcile(
    target: Target,
    github: GitHubReader,
    candidate?: ExplicitRunCandidate & { application: string }
  ) {
    // Mutation admission can clear a verified terminal run without requiring
    // the original account. This only releases the claim; it cannot send a delete.
    const pending = claims.pendingDelete(target);
    if (!pending) return null;
    const run =
      candidate && pending.intent.application !== candidate.application ?
        null
      : await observeRecordedDelete(target, pending, github, candidate);
    const settled = run?.terminal === true && claims.settleDelete(pending);
    return { pending, run, settled };
  }

  return {
    reconcile,
    // Unlike automatic settlement, explicit status and reconciliation expose
    // the pending run only to the original dispatch account.
    async observeForAccount(
      target: Target,
      application: string,
      github: OperatorGitHub,
      runId: number | undefined,
      now: () => number,
      settle: boolean,
      assertCurrent: () => void
    ) {
      const pending = claims.lookupPendingDelete(target);
      if (!pending || pending.intent.application !== application) return null;
      await github.verifyIdentity();
      if ((await selectedAccountId(github)) !== pending.intent.accountId)
        throw new Error(
          "Only the original GitHub account may inspect or reconcile this delete."
        );
      const run = await observeRecordedDelete(
        target,
        pending,
        github,
        runId === undefined ? undefined : { runId, now }
      );
      await github.verifyIdentity();
      if ((await selectedAccountId(github)) !== pending.intent.accountId)
        throw new Error("The original GitHub account changed during recovery.");
      assertCurrent();
      return {
        correlationId: pending.intent.correlationId,
        run,
        settled:
          settle && run?.terminal === true && claims.settleDelete(pending)
      };
    },
    async inspectUnconfirmed(
      target: Target,
      application: string,
      github: OperatorGitHub
    ) {
      const { intent } = await readUnconfirmedForOperator(
        target,
        application,
        github
      );
      return {
        correlationId: intent.correlationId,
        eligibleAt: intent.dispatchedAt + minimumAbandonmentAge
      };
    },
    async abandonUnconfirmed(
      target: Target,
      confirmation: {
        application: string;
        correlationId: string;
        acceptLateDeleteRisk: boolean;
      },
      github: OperatorGitHub,
      now: () => number
    ) {
      if (confirmation.acceptLateDeleteRisk !== true)
        throw new Error(
          "Explicit acknowledgement of the late-delete risk is required."
        );
      const pending = await readUnconfirmedForOperator(
        target,
        confirmation.application,
        github
      );
      if (confirmation.correlationId !== pending.intent.correlationId)
        throw new Error(
          "Re-enter the exact correlation of the pending delete."
        );
      const beforeScan = now();
      if (
        !Number.isSafeInteger(beforeScan) ||
        beforeScan - pending.intent.dispatchedAt < minimumAbandonmentAge
      )
        throw new Error(
          "Wait at least 24 hours from the original delete dispatch before abandoning its claim."
        );
      const matches = await scanRecordedDeleteHistory(
        target,
        pending.intent,
        github,
        beforeScan + clockSkew
      );
      if (!matches)
        throw new Error(
          "GitHub did not provide complete bounded run history. The claim remains blocked."
        );
      if (matches.correlationVisible)
        throw new Error(
          "GitHub lists a run with this correlation. Use exact-run recovery instead."
        );
      await github.verifyIdentity();
      const accountId = await selectedAccountId(github);
      if (accountId !== pending.intent.accountId)
        throw new Error("The original GitHub account changed during recovery.");
      const at = now();
      if (
        !Number.isSafeInteger(at) ||
        at < beforeScan ||
        at - beforeScan > clockSkew
      )
        throw new Error(
          "The recovery clock changed during verification. The claim remains blocked."
        );
      if (
        !claims.abandonUnconfirmedDelete(pending, {
          accountId,
          login: github.login,
          at
        })
      )
        throw new Error(
          "The deployment mutation claim changed during recovery. Refresh before deciding again."
        );
      return {
        correlationId: pending.intent.correlationId,
        abandonedAt: at
      };
    },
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
      ) => Promise<ApplicationDeleteDispatchResult>,
      retryObservation: <T>(
        findRun: () => Promise<T | null>
      ) => Promise<T | null> = (findRun) => findRun()
    ): Promise<ApplicationDeleteDispatchResult> {
      const prepared = claims.prepareDelete(target);
      if (!prepared) {
        const observed = await reconcile(target, github);
        return {
          kind: "refused",
          error:
            observed?.settled ?
              "The original delete workflow finished. Refresh the deployment and confirm again before sending a new request."
            : `A deployment mutation already owns this environment${observed ? ` (${observed.pending.intent.correlationId})` : ""}. Radius did not send another delete.`
        };
      }
      let claim: DeploymentMutationClaim | undefined;
      let intent: DeleteSendIntent | undefined;
      let returnedRunId: number | undefined;
      let receipt: ApplicationDeleteDispatchResult | undefined;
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
            rejected: releaseRejected,
            received(runId) {
              if (!intent)
                throw new Error("The delete dispatch intent was not recorded.");
              const { correlationId, dispatchedAt } = intent;
              returnedRunId = runId;
              claims.recordReceipt(sentClaim(), runId);
              receipt = {
                kind: "accepted",
                correlationId,
                dispatchedAt,
                runId
              };
            }
          }),
          accountId
        );
        if (!intent || released) return result;
        // GitHub can briefly 404 a run it just created, and the run isn't
        // terminal yet. The next reconcile checks provenance and settles.
        if (receipt) return receipt;
        const findRun = async () => {
          const pending = claims.pendingDelete(target);
          if (pending?.claim.token !== sentClaim().token) return null;
          const run = await observeRecordedDelete(target, pending, github);
          return run ? { pending, run } : null;
        };
        const observed = await retryObservation(findRun);
        if (observed) {
          // A read that finishes after the retry budget must not settle the claim.
          if (observed.run.terminal) claims.settleDelete(observed.pending);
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
        return receipt ?? uncertain(intent, true, returnedRunId);
      } finally {
        prepared.close();
      }
    }
  };
}

function uncertain(
  intent: DeleteSendIntent,
  observationFailed = false,
  returnedRunId?: number
): ApplicationDeleteDispatchResult {
  return {
    kind: "uncertain",
    correlationId: intent.correlationId,
    dispatchedAt: intent.dispatchedAt,
    error: `Could not ${observationFailed ? "read or save evidence for" : "confirm"} the original GitHub delete run (${intent.correlationId}). ${returnedRunId === undefined ? "The target remains blocked." : `GitHub returned run ID ${returnedRunId}, but Radius could not save its receipt or confirm the claim's current state.`} Check GitHub Actions for the original run; Radius did not resend it.`
  };
}

export type ApplicationDeleteRecovery = ReturnType<
  typeof createApplicationDeleteRecovery
>;
