// An in-memory GitHub repository that answers the `gh` reads and the GraphQL
// `createCommitOnBranch` request the signed-commit helper sends.
//
// It enforces the mutation's rules as GitHub applied them in live checks
// (https://docs.github.com/graphql/reference/mutations#createcommitonbranch):
// - the branch must exist, otherwise NOT_FOUND "Branch not found";
// - `expectedHeadOid` must equal the branch head, otherwise STALE_DATA;
// - deleting a path that is not at the head is NOT_FOUND;
// - addition contents must be base64, and an addition replaces whatever the
//   path held, with no per-file check;
// - paths are repository-relative and unique across additions and deletions
//   (https://docs.github.com/graphql/reference/input-objects#filechanges);
// - `message.headline` is required.
// Anything else it is asked throws, so a test cannot pass against a request it
// did not model.

import { createHash } from "node:crypto";
import type {
  SignedCommitCommandResult,
  SignedCommitPorts
} from "../../src/github-signed-commit.js";

type Files = ReadonlyMap<string, string>;

export interface SignedCommitGitHub {
  ports: SignedCommitPorts;
  /** GraphQL request bodies, parsed, in the order they were sent. */
  readonly writes: unknown[];
  readonly reads: string[][];
  head(branch: string): string | undefined;
  file(branch: string, path: string): string | undefined;
  /** Another actor's commit landing on the branch. */
  push(branch: string, change: Record<string, string | null>): string;
  /** Runs before each write is applied; can push or replace the answer. */
  beforeWrite?: (
    attempt: number
  ) => SignedCommitCommandResult | undefined | void;
  /** Replaces the answer to the next matching read. */
  failRead(match: RegExp, result: SignedCommitCommandResult): void;
}

export function gitBlobSha(contentBase64: string): string {
  const bytes = Buffer.from(contentBase64, "base64");
  return createHash("sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
}

const ok = (stdout: string): SignedCommitCommandResult => ({
  code: 0,
  stdout,
  stderr: ""
});
const notFound = (): SignedCommitCommandResult => ({
  code: 1,
  stdout: '{"message":"Not Found","status":"404"}',
  stderr: "gh: Not Found (HTTP 404)"
});
const graphqlError = (
  type: string,
  message: string
): SignedCommitCommandResult => ({
  code: 1,
  stdout: JSON.stringify({
    data: { createCommitOnBranch: null },
    errors: [{ type, path: ["createCommitOnBranch"], message }]
  }),
  stderr: `gh: ${message}`
});

export function createSignedCommitGitHub(input: {
  repo: string;
  branches: Record<string, Record<string, string>>;
}): SignedCommitGitHub {
  const commits = new Map<string, Files>();
  const heads = new Map<string, string>();
  let counter = 0;
  const commit = (files: Files) => {
    counter += 1;
    const sha = createHash("sha1").update(`commit ${counter}`).digest("hex");
    commits.set(sha, files);
    return sha;
  };
  for (const [branch, files] of Object.entries(input.branches)) {
    heads.set(branch, commit(new Map(Object.entries(files))));
  }
  const reads: string[][] = [];
  const writes: unknown[] = [];
  const readFailures: Array<{
    match: RegExp;
    result: SignedCommitCommandResult;
  }> = [];
  let attempts = 0;

  const apply = (branch: string, change: Record<string, string | null>) => {
    const head = heads.get(branch);
    if (!head) throw new Error(`no branch ${branch}`);
    const files = new Map(commits.get(head));
    for (const [path, content] of Object.entries(change)) {
      if (content === null) files.delete(path);
      else files.set(path, content);
    }
    const sha = commit(files);
    heads.set(branch, sha);
    return sha;
  };

  const read = (args: string[]): SignedCommitCommandResult => {
    reads.push(args);
    const failure = readFailures.findIndex(({ match }) =>
      match.test(args.join(" "))
    );
    if (failure >= 0) return readFailures.splice(failure, 1)[0].result;
    const [command, path, jq, filter] = args;
    if (command !== "api" || jq !== "--jq")
      throw new Error(`unmodeled read: ${args.join(" ")}`);
    const refPrefix = `/repos/${input.repo}/git/ref/heads/`;
    if (path.startsWith(refPrefix) && filter === ".object.sha") {
      const head = heads.get(decodeURIComponent(path.slice(refPrefix.length)));
      return head ? ok(`${head}\n`) : notFound();
    }
    const contents = path.match(
      new RegExp(`^/repos/${input.repo}/contents/(.+)\\?ref=([0-9a-f]{40})$`)
    );
    if (contents && filter === ".sha") {
      const files = commits.get(contents[2]);
      if (!files) return notFound();
      const content = files.get(
        contents[1].split("/").map(decodeURIComponent).join("/")
      );
      return content === undefined ? notFound() : (
          ok(`${gitBlobSha(content)}\n`)
        );
    }
    throw new Error(`unmodeled read: ${args.join(" ")}`);
  };

  const write = (body: string): SignedCommitCommandResult => {
    attempts += 1;
    const parsed = JSON.parse(body) as {
      query: string;
      variables: {
        input: {
          branch: { repositoryNameWithOwner: string; branchName: string };
          message: { headline: string; body?: string };
          expectedHeadOid: string;
          fileChanges: {
            additions?: Array<{ path: string; contents: string }>;
            deletions?: Array<{ path: string }>;
          };
        };
      };
    };
    writes.push(parsed);
    const injected = api.beforeWrite?.(attempts);
    if (injected) return injected;
    if (!parsed.query.includes("createCommitOnBranch"))
      throw new Error(`unmodeled GraphQL request: ${parsed.query}`);
    const request = parsed.variables.input;
    if (request.branch.repositoryNameWithOwner !== input.repo)
      return graphqlError("NOT_FOUND", "Branch not found");
    const head = heads.get(request.branch.branchName);
    if (!head) return graphqlError("NOT_FOUND", "Branch not found");
    if (!request.message.headline)
      return graphqlError("UNPROCESSABLE", "Headline can't be blank");
    if (request.expectedHeadOid !== head)
      return graphqlError(
        "STALE_DATA",
        `Expected branch to point to "${request.expectedHeadOid}" but it did not.  Pull and try again.`
      );
    const files = commits.get(head) as Files;
    const paths = [
      ...(request.fileChanges.deletions ?? []),
      ...(request.fileChanges.additions ?? [])
    ].map(({ path }) => path);
    if (
      new Set(paths).size !== paths.length ||
      paths.some((path) => !path || path.startsWith("/"))
    )
      return graphqlError("UNPROCESSABLE", "Invalid file paths");
    const change: Record<string, string | null> = {};
    for (const deletion of request.fileChanges.deletions ?? []) {
      if (!files.has(deletion.path))
        return graphqlError(
          "NOT_FOUND",
          `A path was requested for deletion which does not exist as of commit oid \`${head}\``
        );
      change[deletion.path] = null;
    }
    for (const addition of request.fileChanges.additions ?? []) {
      if (
        Buffer.from(addition.contents, "base64").toString("base64") !==
        addition.contents
      )
        throw new Error(`addition for ${addition.path} is not base64`);
      change[addition.path] = addition.contents;
    }
    const oid = apply(request.branch.branchName, change);
    return ok(
      JSON.stringify({ data: { createCommitOnBranch: { commit: { oid } } } })
    );
  };

  const api: SignedCommitGitHub = {
    ports: {
      read: async (args) => read(args),
      write: async (body) => write(body)
    },
    writes,
    reads,
    head: (branch) => heads.get(branch),
    file: (branch, path) => {
      const head = heads.get(branch);
      return head ? commits.get(head)?.get(path) : undefined;
    },
    push: apply,
    failRead: (match, result) => {
      readFailures.push({ match, result });
    }
  };
  return api;
}
