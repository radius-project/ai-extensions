// Workflow commits go through GraphQL `createCommitOnBranch` because GitHub
// signs those (committer "GitHub", verified) when they are made with the user's
// own token. Contents API and Git Data API commits made with the same token are
// unsigned, and branches that require signed commits reject them.
//
// The mutation replaces a file without checking what it held, and its only
// concurrency guard is the branch head. So every write starts from a snapshot:
// the branch head and the file's blob at that exact commit. The caller decides
// from that snapshot, and the commit is sent with `expectedHeadOid` set to its
// head, so nothing can change between the read and the write unnoticed.

export interface SignedCommitCommandResult {
  code: string | number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface SignedCommitPorts {
  /** Runs a read-only `gh` command. */
  read(args: string[]): Promise<SignedCommitCommandResult>;
  /** Sends one GraphQL request body to `gh api graphql`. */
  write(body: string): Promise<SignedCommitCommandResult>;
}

export interface SignedCommitTarget {
  repo: string;
  branch: string;
  path: string;
}

export type SignedCommitSnapshot =
  | { state: "absent"; headSha: string }
  | { state: "present"; headSha: string; blobSha: string };

export type SignedCommitRead =
  SignedCommitSnapshot | { state: "unreadable"; detail: string };

export type SignedFileChange =
  { kind: "add"; contentBase64: string; blobSha: string } | { kind: "delete" };

export interface SignedCommitRequest extends SignedCommitTarget {
  message: string;
  change: SignedFileChange;
  snapshot: SignedCommitSnapshot;
  /**
   * Re-read and resend when another commit moved the branch but left this file
   * as the snapshot saw it. Off for branches whose head identity matters, such
   * as a setup branch rollback deletes by its head commit.
   */
  retryStale: boolean;
  /**
   * Runs before each resend after a moved branch. Returning false stops with
   * GitHub's refusal as the outcome, so nothing further is written.
   */
  beforeRetry?(): boolean | Promise<boolean>;
}

export type SignedCommitOutcome =
  | { state: "committed"; commitSha: string; blobSha: string | null }
  | {
      // GitHub wrote nothing: the file no longer matched, a re-read failed, or
      // GitHub refused the mutation.
      state: "rejected";
      reason: "conflict" | "unreadable" | "refused";
      errorType: string | null;
      detail: string;
    }
  | {
      state: "unknown";
      detail: string;
      timedOut: boolean;
      // GitHub said the branch moved while it handled this commit. That answer
      // can come back for a commit that landed, so it is never a refusal.
      branchMoved?: true;
      // A re-read after that answer found the branch already holds the change.
      changePresent?: true;
    };

const MAX_ATTEMPTS = 3;
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

// Mutation-level error types GitHub answered with in live checks, each meaning
// nothing was written. Any other type is treated as an unknown outcome.
// GitHub's answer when another commit moves the branch while it is handling
// this one, observed live as type FORBIDDEN.
const MOVED_DURING_COMMIT = /^is at [0-9a-f]{40} but expected [0-9a-f]{40}$/;

const REFUSAL_TYPES = new Set([
  "STALE_DATA",
  "NOT_FOUND",
  "FORBIDDEN",
  "BRANCH_PROTECTION_RULE_VIOLATION"
]);

const MUTATION =
  "mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }";

const succeeded = (result: SignedCommitCommandResult) =>
  result.code === 0 || result.code === "0";

const commandDetail = (result: SignedCommitCommandResult, fallback: string) =>
  result.stderr.trim() || result.stdout.trim() || fallback;

function contentsPath(target: SignedCommitTarget, headSha: string): string {
  const path = target.path.split("/").map(encodeURIComponent).join("/");
  return `/repos/${target.repo}/contents/${path}?ref=${headSha}`;
}

/**
 * Reads the branch head and the file's blob at that exact commit.
 *
 * `knownHead` is a commit the caller itself just left at the head of the
 * branch, such as the one GitHub returned for its last commit there. It is used
 * instead of reading the branch, because a read can briefly answer with an
 * older head after a commit lands.
 */
export async function readSignedCommitSnapshot(
  ports: Pick<SignedCommitPorts, "read">,
  target: SignedCommitTarget,
  knownHead?: string
): Promise<SignedCommitRead> {
  if (knownHead !== undefined) return readFileAt(ports, target, knownHead);
  const head = await ports.read([
    "api",
    `/repos/${target.repo}/git/ref/heads/${encodeURIComponent(target.branch)}`,
    "--jq",
    ".object.sha"
  ]);
  if (!succeeded(head)) {
    return {
      state: "unreadable",
      detail: `Radius could not read branch "${target.branch}" in ${target.repo}: ${commandDetail(head, "GitHub did not answer.")}`
    };
  }
  return readFileAt(ports, target, head.stdout.trim());
}

async function readFileAt(
  ports: Pick<SignedCommitPorts, "read">,
  target: SignedCommitTarget,
  headSha: string
): Promise<SignedCommitRead> {
  if (!OBJECT_ID.test(headSha)) {
    return {
      state: "unreadable",
      detail: `GitHub did not report the head commit of "${target.branch}" in ${target.repo}.`
    };
  }
  const file = await ports.read([
    "api",
    contentsPath(target, headSha),
    "--jq",
    ".sha"
  ]);
  if (succeeded(file)) {
    const blobSha = file.stdout.trim();
    return OBJECT_ID.test(blobSha) ?
        { state: "present", headSha, blobSha }
      : {
          state: "unreadable",
          detail: `GitHub did not report a file blob for "${target.path}" on "${target.branch}".`
        };
  }
  // A 404 for a path at a commit Radius just saw is the path being absent. A
  // 404 for the commit itself means GitHub could not find that commit yet, which
  // says nothing about the file.
  const answer = `${file.stderr}\n${file.stdout}`;
  if (/\bHTTP\s*404\b/.test(answer) && !/No commit found/i.test(answer)) {
    return { state: "absent", headSha };
  }
  return {
    state: "unreadable",
    detail: `Radius could not read "${target.path}" on "${target.branch}": ${commandDetail(file, "GitHub did not answer.")}`
  };
}

function requestBody(request: SignedCommitRequest, headSha: string): string {
  const [headline = "", ...rest] = request.message.split("\n");
  const body = rest.join("\n").trim();
  return JSON.stringify({
    query: MUTATION,
    variables: {
      input: {
        branch: {
          repositoryNameWithOwner: request.repo,
          branchName: request.branch
        },
        message: { headline: headline.trim(), ...(body ? { body } : {}) },
        expectedHeadOid: headSha,
        fileChanges:
          request.change.kind === "add" ?
            {
              additions: [
                {
                  path: request.path,
                  contents: request.change.contentBase64
                }
              ]
            }
          : { deletions: [{ path: request.path }] }
      }
    }
  });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ?
    (value as Record<string, unknown>)
  : null;

function processEndedWithoutAnswer(result: SignedCommitCommandResult) {
  if (result.timedOut === true) return true;
  if (typeof result.code === "string" && /^SIG[A-Z0-9]+$/.test(result.code))
    return true;
  const status = Number(result.code);
  return Number.isFinite(status) && (status < 0 || status >= 128);
}

/** Reads what `gh api graphql` answered to one createCommitOnBranch request. */
export function interpretSignedCommitResponse(
  result: SignedCommitCommandResult,
  blobSha: string | null
): SignedCommitOutcome {
  if (processEndedWithoutAnswer(result)) {
    return {
      state: "unknown",
      detail: commandDetail(
        result,
        "The GitHub commit request ended without an answer."
      ),
      timedOut: result.timedOut === true
    };
  }
  const response = record(parseJson(result.stdout.trim()));
  const data = record(response?.data);
  const errors = response?.errors;
  if (succeeded(result)) {
    const oid = record(record(data?.createCommitOnBranch)?.commit)?.oid;
    if (errors === undefined && typeof oid === "string" && OBJECT_ID.test(oid))
      return { state: "committed", commitSha: oid, blobSha };
    return {
      state: "unknown",
      detail:
        "GitHub answered the commit request without a commit Radius could read.",
      timedOut: false
    };
  }
  const refusal =
    (
      Array.isArray(errors) &&
      errors.length > 0 &&
      (data === null || data?.createCommitOnBranch === null)
    ) ?
      errors.map((entry) => {
        const error = record(entry);
        const path = error?.path;
        const mutationLevel =
          path === undefined ||
          (Array.isArray(path) &&
            path.length === 1 &&
            path[0] === "createCommitOnBranch");
        return mutationLevel && typeof error?.type === "string" ?
            {
              type: error.type,
              message: typeof error.message === "string" ? error.message : ""
            }
          : null;
      })
    : [];
  const [first] = refusal;
  if (
    refusal.length === 1 &&
    first?.type === "FORBIDDEN" &&
    MOVED_DURING_COMMIT.test(first.message.trim())
  ) {
    return {
      state: "unknown",
      detail: first.message.trim(),
      timedOut: false,
      branchMoved: true
    };
  }
  if (
    refusal.length > 0 &&
    refusal.every((entry) => entry !== null && REFUSAL_TYPES.has(entry.type))
  ) {
    const entries = refusal as Array<{ type: string; message: string }>;
    return {
      state: "rejected",
      reason: "refused",
      errorType: entries[0].type,
      detail:
        entries
          .map((entry) => entry.message.trim())
          .filter(Boolean)
          .join(" ") || entries[0].type
    };
  }
  return {
    state: "unknown",
    detail: commandDetail(result, "GitHub did not answer the commit request."),
    timedOut: false
  };
}

const sameFile = (a: SignedCommitSnapshot, b: SignedCommitSnapshot) =>
  a.state === b.state &&
  (a.state === "absent" || (b.state === "present" && a.blobSha === b.blobSha));

const holdsChange = (
  snapshot: SignedCommitSnapshot,
  change: SignedFileChange
) =>
  change.kind === "delete" ?
    snapshot.state === "absent"
  : snapshot.state === "present" && snapshot.blobSha === change.blobSha;

/** Commits one file change on top of the snapshot's head, signed by GitHub. */
export async function commitSignedFileChange(
  ports: SignedCommitPorts,
  request: SignedCommitRequest
): Promise<SignedCommitOutcome> {
  const blobSha = request.change.kind === "add" ? request.change.blobSha : null;
  let snapshot = request.snapshot;
  // Once GitHub has said the branch moved during one of these sends, that send
  // may have landed. Nothing later in this call (another refusal, a changed or
  // unreadable file) can prove it did not, so the result stays unknown.
  let mayHaveLanded: SignedCommitOutcome | null = null;
  const settle = (outcome: SignedCommitOutcome) =>
    mayHaveLanded && outcome.state === "rejected" ? mayHaveLanded : outcome;
  for (let attempt = 1; ; attempt += 1) {
    if (request.change.kind === "delete" && snapshot.state === "absent") {
      return settle({
        state: "rejected",
        reason: "conflict",
        errorType: null,
        detail: `"${request.path}" is no longer on "${request.branch}".`
      });
    }
    const outcome = interpretSignedCommitResponse(
      await ports.write(requestBody(request, snapshot.headSha)),
      blobSha
    );
    const stale =
      outcome.state === "rejected" && outcome.errorType === "STALE_DATA";
    const moved = outcome.state === "unknown" && outcome.branchMoved === true;
    if (moved) mayHaveLanded ??= outcome;
    if ((!stale && !moved) || !request.retryStale || attempt >= MAX_ATTEMPTS) {
      return settle(outcome);
    }
    const current = await readSignedCommitSnapshot(ports, request);
    if (current.state === "unreadable") {
      return settle({
        state: "rejected",
        reason: "unreadable",
        errorType: null,
        detail: current.detail
      });
    }
    if (mayHaveLanded && holdsChange(current, request.change)) {
      return { ...mayHaveLanded, changePresent: true };
    }
    if (!sameFile(current, request.snapshot)) {
      return settle({
        state: "rejected",
        reason: "conflict",
        errorType: null,
        detail: `"${request.path}" on "${request.branch}" changed after Radius read it, so Radius did not overwrite it.`
      });
    }
    if (request.beforeRetry && !(await request.beforeRetry()))
      return settle(outcome);
    snapshot = current;
  }
}
