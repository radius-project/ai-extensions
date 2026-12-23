import {
  azureOnlyDeleteWorkflows,
  deleteWorkflowDigest,
  dispatchApprovedApplicationDelete,
  matchesApplicationDeleteWorkflow,
  resolveApplicationDeleteRevision,
  workflowBlobSha,
  type ApplicationDeleteDispatchResult,
  type ApplicationDeleteRecovery,
  type PrepareDeleteJournal
} from "@radius-project/adapter-shared";
import {
  commitSignedFileChange,
  confirmedWorkflowConclusion,
  DELETE_APP_DISPATCHER_FILE,
  parseGhHttpStatus,
  readSignedCommitSnapshot,
  type AdmittedApplicationDelete,
  type SignedCommitPorts
} from "@radius-project/core";
import type {
  cliExec,
  SelectedGhCommandResult,
  SelectedGhExecutor
} from "../../gh.js";
import {
  isGitHubAppBotLogin,
  isGitHubAppUserEndpointFailure
} from "../../github-app-installation.js";
import { reconcileApplicationDelete } from "./application-delete-reconciliation.js";
import { toGhCommandResult } from "./gh-command-result.js";

type Target = { repo: string; environment: string; application: string };
const workflowFile = DELETE_APP_DISPATCHER_FILE;
const workflowPath = `.github/workflows/${workflowFile}`;
const commitId = /^[a-f0-9]{40}$/u;
const workflowClockSkewMs = 10 * 60 * 1000;

function data(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("GitHub returned invalid application deletion evidence.");
  return Object.fromEntries(Object.entries(value));
}

function safeId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export async function readDeleteRepository(
  repo: string,
  read: (path: string) => Promise<unknown>
): Promise<{ id: number; branch: string }> {
  const { id, full_name, default_branch } = data(await read(`/repos/${repo}`));
  if (
    typeof full_name !== "string" ||
    full_name.toLowerCase() !== repo.toLowerCase() ||
    !safeId(id) ||
    typeof default_branch !== "string" ||
    !default_branch
  )
    throw new Error(
      "The selected account could not verify the deletion repository."
    );
  return { id, branch: default_branch };
}

async function readDeleteApplicationRun(
  repo: string,
  runId: number,
  read: (path: string) => Promise<unknown>
): Promise<Record<string, unknown> | null> {
  const run = data(await read(`/repos/${repo}/actions/runs/${runId}`));
  const repository = data(run.repository);
  return (
      run.id === runId &&
        typeof repository.full_name === "string" &&
        repository.full_name.toLowerCase() === repo.toLowerCase() &&
        run.event === "workflow_dispatch" &&
        run.path === workflowPath
    ) ?
      run
    : null;
}

/** The run is a dispatched Radius application delete in `repo`. */
export async function assertDeleteApplicationRun(
  repo: string,
  runId: number,
  read: (path: string) => Promise<unknown>
): Promise<void> {
  if (!(await readDeleteApplicationRun(repo, runId, read)))
    throw new Error(
      "The delete result does not come from a Radius application delete run."
    );
}

export async function assertOriginalFailedDeleteRun(
  repo: string,
  runId: number,
  read: (path: string) => Promise<unknown>
): Promise<void> {
  const run = await readDeleteApplicationRun(repo, runId, read);
  if (
    !run ||
    run.run_attempt !== 1 ||
    typeof run.status !== "string" ||
    run.conclusion !== "failure" ||
    !confirmedWorkflowConclusion({
      status: run.status,
      conclusion: run.conclusion
    })
  )
    throw new Error(
      "Force deletion requires the original failed delete run. A re-run cannot prove which attempt produced the artifact."
    );
}

function createDeleteGitHubReads(
  executor: Pick<SelectedGhExecutor, "run" | "redact">
) {
  const run = (args: string[]) => executor.run(args, { timeout: 15000 });
  const decode = (result: SelectedGhCommandResult): unknown => {
    if (result.code !== 0 || result.timedOut)
      throw new Error(
        "Could not verify GitHub deletion evidence: " +
          executor.redact(result.stderr)
      );
    return JSON.parse(result.stdout);
  };
  const readArgs = async (args: string[]) => decode(await run(args));
  const read = (path: string) => readArgs(["api", path]);
  async function readRelease(path: string) {
    const result = await run(["api", path]);
    if (
      result.code !== 0 &&
      !result.timedOut &&
      parseGhHttpStatus(result.stderr) === 404
    )
      return null;
    return decode(result);
  }

  async function file(repo: string, path: string, ref: string) {
    const result = await run([
      "api",
      `/repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`
    ]);
    if (result.code !== 0) {
      if (!result.timedOut && /\bHTTP 404\b/u.test(result.stderr)) return null;
      throw new Error(
        "Could not read the committed delete workflow or action."
      );
    }
    const value = data(JSON.parse(result.stdout));
    if (
      value.path !== path ||
      value.type !== "file" ||
      typeof value.sha !== "string" ||
      !commitId.test(value.sha) ||
      value.encoding !== "base64" ||
      typeof value.content !== "string" ||
      !safeId(value.size)
    )
      throw new Error(
        "GitHub returned incomplete committed workflow or action data."
      );
    const encoded = value.content.replace(/\s/gu, "");
    const raw = Buffer.from(encoded, "base64");
    if (raw.length !== value.size || raw.toString("base64") !== encoded)
      throw new Error("GitHub returned invalid workflow or action content.");
    return { sha: value.sha, content: raw.toString("utf8") };
  }

  async function discover(repo: string, title: string, since: number) {
    const created = new Date(
      Math.floor((since - workflowClockSkewMs) / 1000) * 1000
    ).toISOString();
    const pages = await readArgs([
      "api",
      `/repos/${repo}/actions/workflows/${workflowFile}/runs?event=workflow_dispatch&created=${encodeURIComponent(`>=${created}`)}&per_page=100`,
      "--paginate",
      "--slurp"
    ]);
    if (!Array.isArray(pages) || !pages.length)
      throw new Error("Invalid delete workflow run history.");
    const matches: number[] = [];
    let total = 0;
    for (const page of pages) {
      const { workflow_runs } = data(page);
      if (!Array.isArray(workflow_runs))
        throw new Error("Invalid delete workflow run history page.");
      total += workflow_runs.length;
      for (const entry of workflow_runs) {
        const { id, display_title } = data(entry);
        if (!safeId(id) || typeof display_title !== "string")
          throw new Error("Incomplete delete workflow run identity.");
        if (display_title === title) matches.push(id);
      }
    }
    if (total >= 1000 || matches.length > 1)
      throw new Error("The delete workflow run cannot be identified uniquely.");
    return matches[0] ?? null;
  }
  return { read, readRelease, file, discover, run, decode };
}

export function createSelectedDeleteGitHub(executor: SelectedGhExecutor) {
  const { read, readRelease, file, discover, run, decode } =
    createDeleteGitHubReads(executor);
  return {
    read,
    readRelease,
    file,
    discover,
    async readAccount() {
      const user = await run(["api", "/user"]);
      const detail = user.stderr || user.stdout;
      if (
        user.code !== 0 &&
        !user.timedOut &&
        isGitHubAppBotLogin(executor.login) &&
        parseGhHttpStatus(detail) === 403 &&
        isGitHubAppUserEndpointFailure(detail)
      ) {
        // The executor pins the credential selected for this login.
        // Resolve its bot user ID, not the App or installation ID.
        const bot = data(
          await read(`/users/${encodeURIComponent(executor.login)}`)
        );
        if (bot.type !== "Bot")
          throw new Error(
            "GitHub did not return the selected installation bot."
          );
        return bot;
      }
      return decode(user);
    }
  };
}

export function createSelectedDeleteRecoveryGitHub(
  executor: SelectedGhExecutor
) {
  const github = createSelectedDeleteGitHub(executor);
  return {
    login: executor.login,
    verifyIdentity: () => executor.verifyIdentity(),
    read: github.read,
    readRelease: github.readRelease,
    readAccount: github.readAccount,
    file: async (...args: Parameters<typeof github.file>) =>
      (await github.file(...args))?.content ?? null
  };
}

export function bindDeploymentMutationReservation(input: {
  recovery: ApplicationDeleteRecovery;
  prepareCredential(): Promise<unknown>;
  execute: typeof cliExec;
  redact(value: string): string;
}) {
  const github = createDeleteGitHubReads({
    redact: input.redact,
    run: (args, options) =>
      new Promise((resolve) => {
        input.execute("gh", args, options ?? {}, (error, stdout, stderr) =>
          resolve(toGhCommandResult(error, stdout, stderr))
        );
      })
  });
  return async (target: Pick<Target, "repo" | "environment">) => {
    await input.prepareCredential();
    return input.recovery.reserveMutation(target, {
      verifyIdentity: async () => {
        await input.prepareCredential();
      },
      read: github.read,
      file: async (...args) => (await github.file(...args))?.content ?? null
    });
  };
}

type GuardedDeleteInput = {
  target: Target;
  identity: AdmittedApplicationDelete;
  force: boolean;
  executor: SelectedGhExecutor;
  workflows: Readonly<Record<string, string>>;
  now(): number;
  id(): string;
  sleep(ms: number): Promise<void>;
  assertCurrent(): void;
  verifyApproval(): Promise<void>;
  recovery: ApplicationDeleteRecovery;
};

export async function executeGuardedApplicationDelete(
  input: GuardedDeleteInput
): Promise<ApplicationDeleteDispatchResult> {
  const { target, identity, executor } = input;
  const proof = identity.forceProof;
  if (
    input.force &&
    (!proof ||
      !safeId(proof.artifactId) ||
      !/^[a-f0-9]{64}$/u.test(proof.digest))
  )
    throw new Error("The force deletion has no verifiable conflict artifact.");
  const { repo } = target;
  const github = createSelectedDeleteGitHub(executor);
  const { id, branch } = await readDeleteRepository(repo, github.read);
  const execute = (journal?: PrepareDeleteJournal) =>
    executePreparedDelete(input, github, branch, journal);
  return input.recovery.execute(
    { ...target, host: "github.com", repositoryId: id },
    {
      ...createSelectedDeleteRecoveryGitHub(executor),
      reportError: (error) => console.error(executor.errorMessage(error))
    },
    execute,
    reconcileApplicationDelete
  );
}

async function executePreparedDelete(
  input: GuardedDeleteInput,
  github: ReturnType<typeof createSelectedDeleteGitHub>,
  branch: string,
  journal?: PrepareDeleteJournal
): Promise<ApplicationDeleteDispatchResult> {
  const { target, identity, executor, workflows, assertCurrent } = input;
  const { repo } = target;
  const base = `/repos/${repo}`;
  if (identity.provider !== "azure" && identity.provider !== "aws")
    throw new Error(
      "The approved deployment does not identify a supported provider."
    );
  if (!Object.hasOwn(workflows, `delete-${identity.provider}.yml`))
    throw new Error("The approved deployment provider is not enabled.");
  // An Azure deployment can still be deleted by the workflows a release
  // before AWS committed, so a protected branch needs no update for it.
  const azureOnly =
    identity.provider === "azure" ? azureOnlyDeleteWorkflows(workflows) : null;
  const revision = await resolveApplicationDeleteRevision(
    repo,
    azureOnly ? [workflows, azureOnly] : [workflows],
    {
      read: github.read,
      file: async (owner, path, sha) =>
        (await github.file(owner, path, sha))?.content ?? null
    }
  );
  let ref: string;
  let registration: number;
  let commit: string;
  let workflowDigests: Record<string, string> | undefined;
  if (revision.kind === "verified") {
    ref = revision.ref;
    registration = revision.workflowId;
    commit = revision.commit;
  } else {
    let selected = workflows;
    if (azureOnly) {
      const dispatcher = await github.file(repo, workflowPath, branch);
      if (
        dispatcher &&
        matchesApplicationDeleteWorkflow(
          workflowFile,
          dispatcher.content,
          azureOnly[workflowFile]
        )
      )
        selected = azureOnly;
    }
    // Commit providers before the dispatcher so registration never points at
    // an incomplete reusable workflow set.
    const files = Object.keys(selected).sort(
      (a, b) => Number(a === workflowFile) - Number(b === workflowFile)
    );
    let updatedDispatcher = false;
    const signed: SignedCommitPorts = {
      read: (args) => executor.run(args, { timeout: 30000 }),
      write: (body) =>
        executor.run(["api", "graphql", "--input", "-"], {
          timeout: 30000,
          beforeExecute: assertCurrent,
          stdin: body
        })
    };
    for (const name of files) {
      const path = `.github/workflows/${name}`;
      const current = await github.file(repo, path, branch);
      const expected = selected[name];
      if (
        current &&
        matchesApplicationDeleteWorkflow(name, current.content, expected)
      )
        continue;
      if (name === workflowFile) updatedDispatcher = true;
      const unsynchronized = new Error(
        `Could not synchronize ${name} on the default branch. Check branch protection and the selected account's workflow permissions.`
      );
      const file = { repo, branch, path };
      const snapshot = await readSignedCommitSnapshot(signed, file);
      if (
        snapshot.state === "unreadable" ||
        (current ?
          snapshot.state !== "present" || snapshot.blobSha !== current.sha
        : snapshot.state !== "absent")
      )
        throw unsynchronized;
      const contentBase64 = Buffer.from(expected).toString("base64");
      const commit = await commitSignedFileChange(signed, {
        ...file,
        message: `Update Radius application deletion workflow: ${name}`,
        change: {
          kind: "add",
          contentBase64,
          blobSha: workflowBlobSha(contentBase64)
        },
        snapshot,
        retryStale: true
      });
      // The branch is read back and every workflow verified below, so a
      // "moved" answer for a change already on the branch can continue.
      if (
        commit.state !== "committed" &&
        !(commit.state === "unknown" && commit.changePresent === true)
      )
        throw unsynchronized;
    }
    const head = data(
      data(
        await github.read(`${base}/git/ref/heads/${encodeURIComponent(branch)}`)
      ).object
    );
    if (
      head.type !== "commit" ||
      typeof head.sha !== "string" ||
      !commitId.test(head.sha)
    )
      throw new Error("Could not verify the current default branch commit.");
    commit = head.sha;
    workflowDigests = {};
    for (const name of files) {
      const current = await github.file(
        repo,
        `.github/workflows/${name}`,
        head.sha
      );
      if (
        !current ||
        !matchesApplicationDeleteWorkflow(name, current.content, selected[name])
      )
        throw new Error(`Could not verify the synchronized ${name}.`);
      workflowDigests[name] = deleteWorkflowDigest(current.content);
    }
    if (updatedDispatcher) await input.sleep(3000);
    const active = data(
      await github.read(`${base}/actions/workflows/${workflowFile}`)
    );
    if (
      active.state !== "active" ||
      active.path !== workflowPath ||
      !safeId(active.id)
    )
      throw new Error(
        "GitHub has not registered the synchronized delete workflow. Wait for it to become active before retrying."
      );
    ref = `refs/heads/${branch}`;
    registration = active.id;
  }

  return dispatchApprovedApplicationDelete({
    target,
    identity,
    force: input.force,
    ref,
    workflowId: registration,
    read: github.read,
    send: (args, options) => executor.run(args, options),
    redact: (value) => executor.redact(value),
    now: input.now,
    id: input.id,
    assertCurrent,
    verifyApproval: input.verifyApproval,
    journal: journal?.({
      environment: target.environment,
      application: target.application,
      deploymentId: identity.deploymentId,
      sourceRunId: identity.runId,
      sourceRunAttempt: identity.runAttempt,
      provider: identity.provider,
      workflowId: registration,
      ref,
      commit,
      workflowDigests
    }),
    rejectionHint: (status, detail) =>
      (
        revision.kind === "rollout" &&
        (status === "404" ||
          (status === "422" &&
            /unexpected inputs?.*(?:approved_|correlation_id|force|application)/iu.test(
              detail
            )))
      ) ?
        " GitHub may still be registering the delete workflow. Wait a moment, then confirm and retry the delete."
      : ""
  });
}
