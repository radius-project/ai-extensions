import { needsWorkflowScope } from "./setup-workflow-scope.js";
import type {
  SetupWorkflowCommandResult,
  PullRequestBranchState,
  WorkflowCommitOutcome
} from "./setup-workflow-contracts.js";
import type {
  SetupWorkflowRecoveryPort,
  SetupWorkflowMutation
} from "./setup-workflow-recovery.js";
import { ProviderMutationRecoveryError } from "./setup-recovery-error.js";
import type { ProviderMutationReconciliation } from "./setup-azure-recovery.js";
import {
  commitSignedFileChange,
  readSignedCommitSnapshot,
  type SignedCommitOutcome,
  type SignedCommitPorts,
  type SignedCommitSnapshot
} from "./github-signed-commit.js";
export interface WorkflowTempFilePort {
  // Writes the request body for `gh api --input` and returns its path.
  write(contents: string): string;
  // Best-effort removal; the legacy arm swallowed unlink failures.
  remove(path: string): void;
}

export interface WorkflowFileCommitterPorts {
  runGh(args: string[]): Promise<SetupWorkflowCommandResult>;
  runGhWorkflow(args: string[]): Promise<SetupWorkflowCommandResult>;
  getDefaultBranch(repo: string): Promise<string | null | undefined>;
  getBranchHeadSha(
    repo: string,
    branch: string
  ): Promise<string | null | undefined>;
  createBranchRef(
    repo: string,
    branch: string,
    sha: string
  ): Promise<{ ok: boolean; stderr: string; timedOut?: boolean }>;
  mutationRecovery?: SetupWorkflowRecoveryPort & {
    beforeMutation?(kind: string, target: string): Promise<boolean>;
  };
  contentDigest(contentB64: string): string;
  blobSha(contentB64: string): string;
  parseBranchTarget(
    target: string
  ): { repo: string; branch: string; baseSha: string } | null;
  proveBranchAbsent(
    repo: string,
    branch: string,
    assertActive: () => void
  ): Promise<
    | { state: "absent"; evidence: string }
    | { state: "unknown" | "present"; detail: string }
  >;
  tempFile: WorkflowTempFilePort;
  errorMessage(error: unknown): string;
  report(event: {
    kind: "branch-fallback";
    branch: string;
    base: string;
  }): void;
  now(): number;
}

export interface WorkflowFileCommitterTarget {
  targetRepo: string;
  envName: string;
  /** The default branch setup resolved; direct writes commit to exactly it. */
  defaultBranch: string;
}

export function setupWorkflowBranchName(
  environment: string,
  operationId: string,
  now: number
): string {
  const suffix = operationId.replace(/^op_/, "").slice(0, 12) || String(now);
  return `radius/setup-${environment}-workflows-${suffix}`;
}

export interface WorkflowFileCommitter {
  // The lazily created PR branch, or undefined while commits still go direct.
  pullRequestState(): PullRequestBranchState | undefined;
  commitWorkflowFileSmart(
    path: string,
    contentB64: string,
    message: string
  ): Promise<WorkflowCommitOutcome>;
  /** The commit Radius last left at the head of `branch` in this run. */
  knownBranchHead(branch: string): string | undefined;
  /** Records Radius's own commit on `branch`; null when its head is unknown. */
  recordBranchHead(branch: string, commitSha: string | null): void;
}

// A protected-branch / missing-write-access failure (as opposed to a missing
// `workflow` token scope, which a PR can't fix). Kept deliberately broad; branch
// creation gates the fallback, so a genuine no-access repo still surfaces the
// original error.
export function isProtectedBranchFailure(stderr: string): boolean {
  const s = stderr || "";
  if (needsWorkflowScope(s)) return false;
  return /HTTP 40[39]|repository rule violations|does not have the correct permissions|protected branch|through a pull request|required status check|approving review|not have permission|Resource not accessible|refusing to allow|review is required|push declined|branch protection/i.test(
    s
  );
}

class WorkflowCommitCancelledError extends Error {}

/**
 * The branch and base commit an interrupted attempt already journaled.
 *
 * Looked up by kind rather than by recomputing the target, because the target
 * embeds the base commit: recomputing it after the default branch moved would
 * produce a different mutation id, leave the original entry unresolvable, and
 * lock the repository behind a journal entry nothing could ever settle.
 */
export function recordedSetupBranchCreate(
  mutations: readonly SetupWorkflowMutation[],
  repo: string,
  parseBranchTarget: WorkflowFileCommitterPorts["parseBranchTarget"]
): { branch: string; baseSha: string } | null {
  for (const mutation of mutations) {
    const parsed = parseBranchTarget(mutation.target);
    if (parsed && parsed.repo === repo) {
      return { branch: parsed.branch, baseSha: parsed.baseSha };
    }
  }
  return null;
}

/**
 * The commit and blob identities the contents API reported for a write.
 *
 * Returns nulls rather than throwing when the response is unreadable: a
 * successful commit whose provenance could not be captured is still a
 * successful commit, and the null is what later refuses to roll it back
 * automatically.
 */
export function readWorkflowCommitProvenance(stdout: string | undefined): {
  commitSha: string | null;
  blobSha: string | null;
} {
  const readSha = (value: unknown): string | null => {
    if (!value || typeof value !== "object") return null;
    const sha = (value as { sha?: unknown }).sha;
    return typeof sha === "string" && sha.trim() ? sha.trim() : null;
  };
  try {
    const parsed: unknown = JSON.parse((stdout || "").trim() || "null");
    if (!parsed || typeof parsed !== "object") {
      return { commitSha: null, blobSha: null };
    }
    const body = parsed as { content?: unknown; commit?: unknown };
    return {
      commitSha: readSha(body.commit),
      blobSha: readSha(body.content)
    };
  } catch {
    return { commitSha: null, blobSha: null };
  }
}

function signedCommitCommandResult(
  outcome: SignedCommitOutcome
): SetupWorkflowCommandResult {
  if (outcome.state === "committed") {
    return {
      code: 0,
      stdout: JSON.stringify({
        content: { sha: outcome.blobSha },
        commit: { sha: outcome.commitSha }
      }),
      stderr: ""
    };
  }
  return {
    code: 1,
    stdout: "",
    stderr: outcome.detail,
    ...(outcome.state === "unknown" && outcome.timedOut ?
      { timedOut: true }
    : {})
  };
}

export function createWorkflowFileCommitter(
  ports: WorkflowFileCommitterPorts,
  target: WorkflowFileCommitterTarget
): WorkflowFileCommitter {
  // PR-fallback state; populated lazily on the first protected-branch failure.
  // Once set, every subsequent workflow commit targets the PR branch instead of
  // the default branch.
  let prState: PullRequestBranchState | undefined;
  let atomicFallbackWrite = false;

  const assertActive = () => ports.mutationRecovery?.assertActive();
  // Radius's own last commit on each branch in this run. A branch read can
  // briefly answer with an older head after a commit lands, so the next commit
  // builds on this instead, and anyone else's commit since then is refused.
  const knownHeads = new Map<string, string>();
  const recordBranchHead = (branch: string, commitSha: string | null) => {
    if (commitSha) knownHeads.set(branch, commitSha);
    else knownHeads.delete(branch);
  };
  // Reads inside one journaled write, including retries after a moved branch,
  // are not fenced: stopping between them would turn a write that was never
  // sent into an unknown outcome. Reads before the journal entry are fenced.
  const signedReads: Pick<SignedCommitPorts, "read"> = {
    read: (args) => ports.runGh(args)
  };
  // Declining a resend after shutdown keeps GitHub's refusal as the answer,
  // so the journal settles it as not applied instead of an unknown outcome.
  const isActive = () => {
    try {
      assertActive();
      return true;
    } catch {
      return false;
    }
  };
  const fencedReads: Pick<SignedCommitPorts, "read"> = {
    read: (args) => {
      assertActive();
      return ports.runGh(args);
    }
  };
  const reconcileWhileActive =
    <T extends ProviderMutationReconciliation<unknown>>(
      reconcile: () => Promise<T>
    ) =>
    async (): Promise<T> => {
      const result = await reconcile();
      if (result.state !== "applied") assertActive();
      return result;
    };

  const readBranchHead = async (
    branch: string
  ): Promise<{ state: "absent" } | { state: "present"; sha: string }> => {
    assertActive();
    const result = await ports.runGh([
      "api",
      `/repos/${target.targetRepo}/git/ref/heads/${encodeURIComponent(branch)}`
    ]);
    if (result.code !== 0 && result.code !== "0") {
      if (
        /(?:HTTP\s+404|\bNot Found\b)/i.test(result.stderr || result.stdout)
      ) {
        return { state: "absent" };
      }
      throw new Error(
        result.stderr ||
          result.stdout ||
          `GitHub branch "${branch}" could not be read.`
      );
    }
    let sha = "";
    try {
      const parsed = JSON.parse(result.stdout) as {
        object?: { sha?: unknown };
      };
      sha = typeof parsed.object?.sha === "string" ? parsed.object.sha : "";
    } catch {
      throw new Error(
        `GitHub returned unreadable state for branch "${branch}".`
      );
    }
    if (!sha) {
      throw new Error(`GitHub did not report the head of branch "${branch}".`);
    }
    return { state: "present", sha };
  };

  const beginPrFallback = async (): Promise<PullRequestBranchState> => {
    assertActive();
    const base = await ports.getDefaultBranch(target.targetRepo);
    if (!base) {
      assertActive();
      throw new Error("could not resolve the repository default branch");
    }
    // The commit this branch was cut from is part of the mutation's identity
    // and is also what a later delete compares the branch head against. Reading
    // it fresh on every attempt would move that identity whenever the default
    // branch advanced, journaling a second entry the interrupted one could
    // never be settled from — and comparing the recovered branch against a
    // commit Radius never created it at. So a recorded attempt supplies both.
    const recorded = recordedSetupBranchCreate(
      ports.mutationRecovery?.byKind("github_branch.create") ?? [],
      target.targetRepo,
      ports.parseBranchTarget
    );
    let baseSha = recorded?.baseSha;
    if (!baseSha) {
      assertActive();
      baseSha =
        (await ports.getBranchHeadSha(target.targetRepo, base)) || undefined;
    }
    if (!baseSha) {
      assertActive();
      throw new Error(`could not resolve head of base branch "${base}"`);
    }
    const branch =
      recorded?.branch ||
      setupWorkflowBranchName(
        target.envName,
        ports.mutationRecovery?.operationId || "",
        ports.now()
      );
    let createdNow = true;
    if (ports.mutationRecovery) {
      const mutationTarget = `${target.targetRepo}\0${branch}\0${baseSha}`;
      const recordedCreate = ports.mutationRecovery.find(
        "github_branch.create",
        mutationTarget
      );
      const recoveringWorkflowOnRecordedBranch =
        recordedCreate?.status === "confirmed" &&
        ports.mutationRecovery
          .byKind("github_workflow.put")
          .some(
            (mutation) =>
              (mutation.status === "prepared" ||
                mutation.status === "outcome_unknown") &&
              mutation.intent?.branch === branch
          );
      if (recoveringWorkflowOnRecordedBranch) {
        prState = { branch, base };
        return prState;
      }
      if (
        ports.mutationRecovery.willWrite(
          "github_branch.create",
          mutationTarget
        ) &&
        ports.mutationRecovery.beforeMutation &&
        !(await ports.mutationRecovery.beforeMutation(
          "github_branch.create",
          mutationTarget
        ))
      ) {
        throw new WorkflowCommitCancelledError(
          "Operation stopped before creating the setup branch."
        );
      }
      const creation = await ports.mutationRecovery.execute({
        kind: "github_branch.create",
        target: mutationTarget,
        providerIdempotencyKey: branch,
        beforeMutation: () =>
          ports.mutationRecovery?.beforeMutation?.(
            "github_branch.create",
            mutationTarget
          ) ?? Promise.resolve(true),
        mutate: async () => {
          const result = await ports.createBranchRef(
            target.targetRepo,
            branch,
            baseSha
          );
          return {
            code: result.ok ? 0 : 1,
            stdout: "",
            stderr: result.stderr,
            timedOut: result.timedOut
          };
        },
        accept: () => ({ branch, base }),
        reconcile: reconcileWhileActive(async () => {
          const current = await readBranchHead(branch);
          if (current.state === "absent") {
            // A bare 404 is what GitHub answers both for a ref that is gone and
            // for one this token may not read, and `not_applied` is the verdict
            // that licenses reissuing the create. So absence is proven from the
            // ref listing the account can actually enumerate — the same proof
            // the delete reconcile below and restart recovery both use, so no
            // two paths reach different conclusions about the same branch.
            const proof = await ports.proveBranchAbsent(
              target.targetRepo,
              branch,
              assertActive
            );
            if (proof.state !== "absent") {
              throw new Error(
                `The setup branch "${branch}" could not be proven absent after the interrupted create. ${proof.detail}`
              );
            }
            return {
              state: "not_applied" as const,
              evidence: `GitHub confirmed the setup branch is absent. ${proof.evidence}`
            };
          }
          if (current.sha !== baseSha) {
            return {
              state: "manual_required" as const,
              guidance:
                `Branch "${branch}" exists at a different commit than the saved base. ` +
                "Radius will not overwrite or delete it."
            };
          }
          return {
            state: "applied" as const,
            value: { branch, base },
            evidence:
              "The exact operation-specific branch exists at the saved base commit."
          };
        })
      });
      if (creation.state === "cancelled") {
        throw new WorkflowCommitCancelledError(
          "Operation stopped before creating the setup branch."
        );
      }
      if (creation.state === "not_applied") {
        throw new Error(`could not create branch "${branch}"`);
      }
      createdNow = !creation.recovered;
      if (creation.recovered && ports.mutationRecovery.rollbackPending()) {
        const removal = await ports.mutationRecovery.execute({
          kind: "github_branch.delete",
          target: `${target.targetRepo}\0${branch}\0${baseSha}`,
          providerIdempotencyKey: branch,
          mutate: () =>
            ports.runGhWorkflow([
              "api",
              "--method",
              "DELETE",
              `/repos/${target.targetRepo}/git/refs/heads/${encodeURIComponent(
                branch
              )}`
            ]),
          // GitHub answering "no" is not the branch being gone. Reporting a
          // removal here — and then starting the rollback that removal was meant
          // to unblock — would tell the customer their setup branch had been
          // cleaned up while it is still sitting in the repository. The refusal
          // is recorded as the blocker itself, in the same settle, so a crash
          // cannot reload a record that looks resolved with the branch present.
          rejectionGuidance: (result) =>
            `Radius could not remove the setup branch "${branch}" it recovered in ${target.targetRepo}: ` +
            `${result.stderr.trim() || result.stdout.trim()} ` +
            "It did not repeat the delete and did not start setup deletion, because deleting other resources while leaving this branch behind would report work it has not done. " +
            "Remove that exact branch yourself, then start setup again.",
          accept: () => true,
          reconcile: reconcileWhileActive(async () => {
            // A 404 from the ref endpoint is not the branch being gone: GitHub
            // answers the same way for a ref this token is not allowed to see.
            // The proof is the ref listing the account can actually enumerate,
            // read to its end and confirmed once more against the ref itself —
            // the same proof restart recovery uses, so the two paths cannot
            // reach different conclusions about the same branch.
            const proof = await ports.proveBranchAbsent(
              target.targetRepo,
              branch,
              assertActive
            );
            if (proof.state === "absent") {
              return {
                state: "applied" as const,
                value: true,
                evidence: `GitHub confirmed the recovered setup branch is absent. ${proof.evidence}`
              };
            }
            if (proof.state === "unknown") {
              // Unreadable, not refused. Leaving the entry unresolved is what
              // keeps the next pass from repeating a delete whose outcome
              // nobody can establish.
              throw new Error(proof.detail);
            }
            const current = await readBranchHead(branch);
            return {
              state: "manual_required" as const,
              guidance:
                current.state === "present" && current.sha !== baseSha ?
                  `Recovered branch "${branch}" now points to a different commit. Radius will not delete it because it may contain replacement work.`
                : `Recovered branch "${branch}" still exists after Radius's single deletion request. Radius will not repeat the delete blindly. Delete that exact branch manually before retrying setup.`
            };
          })
        });
        if (removal.state !== "applied") {
          const diagnostic =
            removal.state === "not_applied" ?
              removal.diagnostic ||
              removal.result?.stderr ||
              removal.result?.stdout ||
              ""
            : "The removal was cancelled.";
          const guidance =
            `Radius could not confirm removal of recovered setup branch "${branch}" in ${target.targetRepo}. ` +
            (diagnostic ? `${diagnostic} ` : "") +
            "It will not repeat the delete or remove the remaining setup resources. Review that exact branch before starting setup again.";
          ports.mutationRecovery.settleManual(
            "github_branch.create",
            `${target.targetRepo}\0${branch}\0${baseSha}`,
            guidance
          );
          await ports.mutationRecovery.persist();
          throw new ProviderMutationRecoveryError(
            guidance,
            "provider-mutation-manual-required"
          );
        }
        ports.mutationRecovery.markRollbackPending();
        await ports.mutationRecovery.persist();
        throw new ProviderMutationRecoveryError(
          `Radius reconciled and removed recovered setup branch "${branch}". The remaining proven-owned setup resources will now be deleted.`,
          "provider-mutation-recovered-rollback"
        );
      }
    } else {
      const created = await ports.createBranchRef(
        target.targetRepo,
        branch,
        baseSha
      );
      if (!created.ok)
        throw new Error(
          `could not create branch "${branch}": ${created.stderr}`
        );
    }
    prState = { branch, base };
    // A branch created in an earlier run may already hold Radius's commits
    // from that run, so only a branch created now starts at its base.
    if (createdNow) knownHeads.set(branch, baseSha);
    ports.report({ kind: "branch-fallback", branch, base });
    return prState;
  };

  // Commit one workflow file with a GitHub-signed GraphQL commit. `branch === ''`
  // targets the default branch. Reads the branch head and the file's blob at
  // that commit, so the commit lands only on the state Radius saw, and keeps
  // that blob as the one a revert would restore. Returns a command-shaped result
  // plus the provenance of the write.
  const putWorkflowContent = async (
    path: string,
    contentB64: string,
    message: string,
    branch = ""
  ): Promise<
    SetupWorkflowCommandResult & {
      changed?: boolean;
      previousBlobSha: string | null;
      previousBlobKnown: boolean;
      commitSha: string | null;
      blobSha: string | null;
      cancelled?: boolean;
      // GitHub did not refuse a commit: Radius could not read the file, or the
      // file changed after Radius read it.
      unread?: boolean;
    }
  > => {
    const refQ = branch ? "?ref=" + encodeURIComponent(branch) : "";
    const signedTarget = {
      repo: target.targetRepo,
      branch: branch || target.defaultBranch,
      path
    };
    const read = await readSignedCommitSnapshot(
      fencedReads,
      signedTarget,
      knownHeads.get(signedTarget.branch)
    );
    const snapshot: SignedCommitSnapshot | null =
      read.state === "unreadable" ? null : read;
    const unreadableDetail = read.state === "unreadable" ? read.detail : "";
    const sha = read.state === "present" ? read.blobSha : "";
    const previousBlobKnown = snapshot !== null;
    const mutationKind = "github_workflow.put";
    const mutationTarget = `${target.targetRepo}:${branch || "<default>"}:${path}`;
    const mutationRecovery = ports.mutationRecovery;
    const recoveryOperation = mutationRecovery;
    const existingMutation =
      recoveryOperation ?
        recoveryOperation.find(mutationKind, mutationTarget)
      : null;
    const recoveringExistingMutation =
      existingMutation?.status === "prepared" ||
      existingMutation?.status === "outcome_unknown" ||
      existingMutation?.status === "confirmed";
    if (!snapshot && !recoveringExistingMutation) {
      // A signed commit replaces the file without checking it, so a write
      // Radius cannot compare against what is there is never sent.
      return {
        code: 1,
        stdout: "",
        stderr: unreadableDetail,
        previousBlobSha: null,
        previousBlobKnown: false,
        commitSha: null,
        blobSha: null,
        unread: true
      };
    }
    if (
      !recoveringExistingMutation &&
      sha &&
      sha === ports.blobSha(contentB64)
    ) {
      return {
        code: 0,
        stdout: "",
        stderr: "",
        changed: false,
        previousBlobSha: sha,
        previousBlobKnown: true,
        commitSha: null,
        blobSha: sha
      };
    }
    if (
      mutationRecovery &&
      !atomicFallbackWrite &&
      mutationRecovery.willWrite(mutationKind, mutationTarget) &&
      mutationRecovery.beforeMutation &&
      !(await mutationRecovery.beforeMutation(mutationKind, mutationTarget))
    ) {
      return {
        code: 1,
        stdout: "",
        stderr: "Operation stopped before writing the workflow.",
        previousBlobSha: sha || null,
        previousBlobKnown,
        commitSha: null,
        blobSha: null,
        cancelled: true
      };
    }
    // A refused or hand-off write is not a write this attempt is reconciling —
    // it is one this attempt is about to make for the first time. Its recorded
    // intent describes a repository state that has since moved on, so only a
    // record still awaiting an answer contributes the predecessor a revert
    // would restore.
    const reconcilableIntent =
      (
        existingMutation?.status === "prepared" ||
        existingMutation?.status === "outcome_unknown" ||
        existingMutation?.status === "confirmed"
      ) ?
        existingMutation
      : null;
    const existingIntent = reconcilableIntent?.intent;
    const operationMarker =
      typeof existingIntent?.operationMarker === "string" ?
        existingIntent.operationMarker
      : recoveryOperation ?
        `radius-operation:${recoveryOperation.operationId}:workflow:${path}:${ports.contentDigest(contentB64).slice(0, 16)}`
      : "";
    const intendedPreviousBlobSha =
      (
        existingIntent &&
        "previousBlobSha" in existingIntent &&
        (typeof existingIntent.previousBlobSha === "string" ||
          existingIntent.previousBlobSha === null)
      ) ?
        existingIntent.previousBlobSha
      : sha || null;
    const intendedPreviousBlobKnown =
      typeof existingIntent?.previousBlobKnown === "boolean" ?
        existingIntent.previousBlobKnown
      : previousBlobKnown;
    const commitMessage =
      operationMarker ?
        `${message}\n\nRadius-Operation: ${operationMarker}`
      : message;
    let lastOutcome: SignedCommitOutcome | null = null;
    const write = async (): Promise<SetupWorkflowCommandResult> => {
      lastOutcome = null;
      // Only a recovered record can reach here without a snapshot, and the
      // journal reconciles those rather than resending them.
      if (!snapshot) {
        lastOutcome = {
          state: "rejected",
          reason: "unreadable",
          errorType: null,
          detail: unreadableDetail
        };
        return { code: 1, stdout: "", stderr: unreadableDetail };
      }
      lastOutcome = await commitSignedFileChange(
        {
          ...signedReads,
          write: async (body) => {
            const tmp = ports.tempFile.write(body);
            try {
              return await ports.runGhWorkflow([
                "api",
                "graphql",
                "--input",
                tmp
              ]);
            } finally {
              ports.tempFile.remove(tmp);
            }
          }
        },
        {
          ...signedTarget,
          message: commitMessage,
          change: {
            kind: "add",
            contentBase64: contentB64,
            blobSha: ports.blobSha(contentB64)
          },
          snapshot,
          // Rollback deletes the setup branch only while its head is Radius's
          // own commit, so a write there never lands on top of someone else's.
          retryStale: !branch,
          beforeRetry: isActive
        }
      );
      recordBranchHead(
        signedTarget.branch,
        lastOutcome.state === "committed" ? lastOutcome.commitSha
        : lastOutcome.state === "unknown" ? null
        : (knownHeads.get(signedTarget.branch) ?? null)
      );
      return signedCommitCommandResult(lastOutcome);
    };
    assertActive();
    let r: SetupWorkflowCommandResult;
    let cancelled = false;
    if (mutationRecovery) {
      const mutation =
        await mutationRecovery.execute<SetupWorkflowCommandResult>({
          kind: mutationKind,
          target: mutationTarget,
          intent: {
            branch: branch || "<default>",
            path,
            previousBlobSha: intendedPreviousBlobSha,
            previousBlobKnown: intendedPreviousBlobKnown,
            contentSha256: ports.contentDigest(contentB64),
            operationMarker
          },
          beforeMutation:
            atomicFallbackWrite ? undefined : (
              () =>
                mutationRecovery.beforeMutation?.(
                  mutationKind,
                  mutationTarget
                ) ?? Promise.resolve(true)
            ),
          mutate: write,
          accept: (result) => result,
          conclusiveRejection: () => lastOutcome?.state === "rejected",
          ambiguousRejection: () => lastOutcome?.state === "unknown",
          reconcile: reconcileWhileActive(async () => {
            assertActive();
            const current = await ports.runGh([
              "api",
              "/repos/" + target.targetRepo + "/contents/" + path + refQ
            ]);
            const answered = lastOutcome as SignedCommitOutcome | null;
            const notConfirmed = () =>
              new Error(
                `GitHub has not confirmed whether the commit for "${path}" landed. Radius will check again before writing it.`
              );
            if (current.code !== 0 && current.code !== "0") {
              const detail = `${current.stderr}\n${current.stdout}`;
              // After GitHub said the branch moved during this commit, a
              // missing file can be a branch read that has not caught up with
              // it yet, so only a later pass may conclude it did not land.
              if (answered?.state === "unknown" && answered.branchMoved) {
                throw notConfirmed();
              }
              if (
                /(?:HTTP\s+404|\bNot Found\b)/i.test(detail) &&
                !/No commit found/i.test(detail)
              ) {
                return {
                  state: "not_applied" as const,
                  evidence: "GitHub confirmed the workflow path is absent."
                };
              }
              throw new Error(
                current.stderr ||
                  current.stdout ||
                  "GitHub workflow state could not be read."
              );
            }
            let body: { sha?: unknown; content?: unknown };
            try {
              body = JSON.parse(current.stdout) as {
                sha?: unknown;
                content?: unknown;
              };
            } catch {
              return {
                state: "manual_required" as const,
                guidance:
                  `GitHub returned unreadable state for "${path}" on "${branch || "the default branch"}". ` +
                  "Radius will not overwrite or remove that file."
              };
            }
            const currentContent =
              typeof body.content === "string" ?
                body.content.replace(/\s+/g, "")
              : "";
            const currentDigest =
              currentContent ? ports.contentDigest(currentContent) : "";
            const expectedDigest = ports.contentDigest(contentB64);
            const durable = mutationRecovery.find(mutationKind, mutationTarget);
            const durableIntent = durable?.intent;
            if (
              typeof body.sha !== "string" ||
              !body.sha ||
              currentDigest !== expectedDigest
            ) {
              // A file that still holds exactly the blob this write would
              // replace shows the write did not land, but only on a later
              // pass: right after a timeout or a moved answer GitHub may still
              // be handling it. A write already confirmed keeps its record: a
              // later restore of the file does not undo it.
              if (
                durable?.status !== "confirmed" &&
                durableIntent?.path === path &&
                durableIntent.branch === (branch || "<default>") &&
                durableIntent.previousBlobKnown === true &&
                typeof durableIntent.previousBlobSha === "string" &&
                durableIntent.previousBlobSha !== "" &&
                body.sha === durableIntent.previousBlobSha
              ) {
                if (answered?.state === "unknown") throw notConfirmed();
                return {
                  state: "not_applied" as const,
                  evidence:
                    "GitHub confirmed the workflow still holds the content it had before this write."
                };
              }
              return {
                state: "manual_required" as const,
                guidance:
                  `Workflow "${path}" on "${branch || "the default branch"}" does not match the exact content from this operation. ` +
                  "Radius will not overwrite or remove it."
              };
            }
            if (
              typeof durableIntent?.operationMarker !== "string" ||
              durableIntent.operationMarker !== operationMarker ||
              durableIntent.contentSha256 !== expectedDigest ||
              durableIntent.path !== path ||
              durableIntent.branch !== (branch || "<default>") ||
              typeof durableIntent.previousBlobKnown !== "boolean"
            ) {
              return {
                state: "manual_required" as const,
                guidance:
                  `Radius does not have complete pre-write deletion provenance for "${path}" on "${branch || "the default branch"}". ` +
                  "It will not accept, overwrite, or remove that workflow."
              };
            }
            // GitHub omits empty commits from path-filtered history. A PUT of
            // unchanged workflow content can still create such a commit, so
            // recover it by its unique marker in the branch history instead.
            const unreadableHistory = () => ({
              state: "manual_required" as const,
              guidance:
                `GitHub returned unreadable commit history for "${path}" on "${branch || "the default branch"}". ` +
                "Radius will not accept, overwrite, or remove that workflow."
            });
            const ambiguousHistory = () => ({
              state: "manual_required" as const,
              guidance:
                `Radius could not prove one exact commit for "${path}" on "${branch || "the default branch"}" using this operation's immutable marker. ` +
                "It will not accept, overwrite, or remove that workflow."
            });
            let matchingCommits: Array<{ sha: string }> = [];
            for (let page = 1; page <= 100; page += 1) {
              const commitsPath =
                `/repos/${target.targetRepo}/commits?` +
                `${branch ? `sha=${encodeURIComponent(branch)}&` : ""}` +
                `per_page=100&page=${page}`;
              assertActive();
              const commits = await ports.runGh(["api", commitsPath]);
              if (commits.code !== 0 && commits.code !== "0") {
                return unreadableHistory();
              }
              let parsed: unknown;
              try {
                parsed = JSON.parse(commits.stdout);
              } catch {
                return unreadableHistory();
              }
              if (!Array.isArray(parsed)) {
                return unreadableHistory();
              }
              matchingCommits.push(
                ...parsed.filter(
                  (
                    candidate
                  ): candidate is {
                    sha: string;
                    commit: { message: string };
                  } =>
                    candidate !== null &&
                    typeof candidate === "object" &&
                    "sha" in candidate &&
                    typeof candidate.sha === "string" &&
                    candidate.sha.length === 40 &&
                    "commit" in candidate &&
                    candidate.commit !== null &&
                    typeof candidate.commit === "object" &&
                    "message" in candidate.commit &&
                    typeof candidate.commit.message === "string" &&
                    candidate.commit.message.includes(
                      `Radius-Operation: ${operationMarker}`
                    )
                )
              );
              if (matchingCommits.length > 1) return ambiguousHistory();
              if (matchingCommits.length === 1) break;
              if (parsed.length < 100) break;
              if (page === 100) {
                return {
                  state: "manual_required" as const,
                  guidance:
                    `Radius could not finish searching commit history for "${path}" on "${branch || "the default branch"}". ` +
                    "It will not accept, overwrite, or remove that workflow."
                };
              }
            }
            if (matchingCommits.length !== 1) return ambiguousHistory();
            return {
              state: "applied" as const,
              value: {
                code: 0,
                stdout: JSON.stringify({
                  content: { sha: body.sha },
                  commit: { sha: matchingCommits[0].sha }
                }),
                stderr: ""
              },
              evidence:
                "The workflow path, branch, blob identity, and content digest matched."
            };
          })
        });
      if (mutation.state === "cancelled") {
        cancelled = true;
        r = {
          code: 1,
          stdout: "",
          stderr: "Operation stopped before writing the workflow."
        };
      } else {
        r =
          mutation.state === "applied" ?
            mutation.value
          : mutation.result || {
              code: 1,
              stdout: "",
              stderr: "GitHub confirmed the workflow write was not applied."
            };
      }
    } else {
      r = await write();
    }
    // Only a refusal GitHub gave to the commit itself can mean the branch is
    // protected. A failed re-read or a file that changed was never sent there.
    const settled = lastOutcome as SignedCommitOutcome | null;
    const unread =
      settled?.state === "rejected" && settled.reason !== "refused";
    return {
      ...r,
      ...(unread ? { unread: true } : {}),
      previousBlobSha: intendedPreviousBlobSha,
      previousBlobKnown: intendedPreviousBlobKnown,
      ...(cancelled ? { cancelled: true } : {}),
      ...readWorkflowCommitProvenance(r.stdout)
    };
  };

  const succeeded = (
    result: Awaited<ReturnType<typeof putWorkflowContent>>,
    contentB64: string,
    viaPr: boolean
  ): WorkflowCommitOutcome => ({
    ok: true,
    changed: result.changed !== false,
    stderr: result.stderr,
    viaPr,
    commitSha: result.commitSha,
    blobSha: result.blobSha,
    contentSha256: ports.contentDigest(contentB64),
    previousBlobSha: result.previousBlobSha,
    previousBlobKnown: result.previousBlobKnown
  });

  // Commit a workflow file, transparently switching to the PR branch (creating
  // it on first use) when the default branch rejects the push for permission
  // reasons. Returns { ok, stderr, viaPr } plus the write's provenance.
  const commitWorkflowFileSmart = async (
    path: string,
    contentB64: string,
    message: string
  ): Promise<WorkflowCommitOutcome> => {
    if (
      !prState &&
      ports.mutationRecovery &&
      recordedSetupBranchCreate(
        ports.mutationRecovery.byKind("github_branch.create"),
        target.targetRepo,
        ports.parseBranchTarget
      )
    ) {
      // A restart must return to the exact recorded fallback branch before it
      // considers another default-branch write. This lets the saved branch or
      // workflow mutation reconcile without issuing unrelated forward work.
      prState = await beginPrFallback();
    }
    if (prState) {
      const r = await putWorkflowContent(
        path,
        contentB64,
        message,
        prState.branch
      );
      if (r.cancelled) {
        return {
          ok: false,
          changed: false,
          cancelled: true,
          stderr: r.stderr,
          viaPr: true
        };
      }
      return r.code === 0 ?
          succeeded(r, contentB64, true)
        : { ok: false, changed: false, stderr: r.stderr, viaPr: true };
    }
    const direct = await putWorkflowContent(path, contentB64, message, "");
    if (direct.cancelled) {
      return {
        ok: false,
        changed: false,
        cancelled: true,
        stderr: direct.stderr,
        viaPr: false
      };
    }
    if (direct.code === 0) return succeeded(direct, contentB64, false);
    if (!direct.unread && isProtectedBranchFailure(direct.stderr)) {
      let fallback: PullRequestBranchState;
      try {
        // Branch creation and its first workflow commit are one atomic fallback.
        // Stopping between them would leave an untracked setup branch that no
        // operation record can resume or remove.
        fallback = await beginPrFallback();
        prState = fallback;
        atomicFallbackWrite = true;
      } catch (e) {
        if (e instanceof WorkflowCommitCancelledError) {
          return {
            ok: false,
            changed: false,
            cancelled: true,
            stderr: e.message,
            viaPr: false
          };
        }
        if (e instanceof ProviderMutationRecoveryError) throw e;
        return {
          ok: false,
          changed: false,
          stderr: `${direct.stderr} (PR fallback failed: ${ports.errorMessage(
            e
          )})`,
          viaPr: false
        };
      }
      let r: Awaited<ReturnType<typeof putWorkflowContent>>;
      try {
        r = await putWorkflowContent(
          path,
          contentB64,
          message,
          fallback.branch
        );
      } finally {
        atomicFallbackWrite = false;
      }
      return r.code === 0 ?
          succeeded(r, contentB64, true)
        : { ok: false, changed: false, stderr: r.stderr, viaPr: true };
    }
    return {
      ok: false,
      changed: false,
      stderr: direct.stderr,
      viaPr: false
    };
  };

  return {
    pullRequestState: () => prState,
    knownBranchHead: (branch) => knownHeads.get(branch),
    recordBranchHead,
    commitWorkflowFileSmart
  };
}
