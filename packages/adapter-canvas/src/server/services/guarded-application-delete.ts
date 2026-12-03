import { homedir } from "node:os";
import { join } from "node:path";
import {
  createDurableDeploymentAdmissionStore,
  deploymentAdmissionRunTitle,
  exactTerminalDeploymentRun,
  matchesApplicationDeleteWorkflow,
  observeDeploymentAdmission,
  reconcileDeploymentAdmission,
  resolveApplicationDeleteRevision
} from "@radius-project/adapter-shared";
import {
  DELETE_APP_DISPATCHER_FILE,
  DELETE_RADIUS_REF,
  type AdmittedApplicationDelete
} from "@radius-project/core";
import type { SelectedGhExecutor } from "../../gh.js";

type Store = ReturnType<typeof createDurableDeploymentAdmissionStore>;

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
type Target = { repo: string; environment: string; application: string };
const workflowFile = DELETE_APP_DISPATCHER_FILE;
const workflowPath = `.github/workflows/${workflowFile}`;
const commitId = /^[a-f0-9]{40}$/u;
const workflowClockSkewMs = 10 * 60 * 1000;

export function createCanvasDeleteAdmissionStore() {
  const home = process.env.USERPROFILE || homedir();
  return createDurableDeploymentAdmissionStore(
    join(home, ".copilot", "radius", "application-delete-admissions"),
    home
  );
}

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

export async function resolveDeleteTemplateCommit(
  read: (path: string) => Promise<unknown>,
  ref = DELETE_RADIUS_REF
): Promise<string> {
  if (commitId.test(ref)) return ref;
  const { sha } = data(
    await read(
      `/repos/radius-project/ai-extensions/commits/${encodeURIComponent(ref)}`
    )
  );
  if (typeof sha !== "string" || !commitId.test(sha))
    throw new Error(
      "Could not resolve the trusted Radius delete templates to a commit."
    );
  return sha;
}

export async function assertOriginalFailedDeleteRun(
  repo: string,
  runId: number,
  read: (path: string) => Promise<unknown>
): Promise<void> {
  const run = data(await read(`/repos/${repo}/actions/runs/${runId}`));
  if (
    run.conclusion !== "failure" ||
    !exactTerminalDeploymentRun(run, { repo, runId, workflow: workflowFile })
  )
    throw new Error(
      "Force deletion requires the original failed delete run. A re-run cannot prove which attempt produced the artifact."
    );
}

export function createSelectedDeleteGitHub(executor: SelectedGhExecutor) {
  const run = (args: string[]) => executor.run(args, { timeout: 15000 });
  const readArgs = async (args: string[]) => {
    const result = await run(args);
    if (result.code !== 0 || result.timedOut)
      throw new Error(
        "Could not verify GitHub deletion evidence: " +
          executor.redact(result.stderr)
      );
    const value: unknown = JSON.parse(result.stdout);
    return value;
  };
  const read = (path: string) => readArgs(["api", path]);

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

  async function discover(
    repo: string,
    title: string,
    since: number,
    workflow = workflowFile,
    requireComplete = false
  ) {
    const created = new Date(
      Math.floor((since - workflowClockSkewMs) / 1000) * 1000
    ).toISOString();
    const pages = await readArgs([
      "api",
      `/repos/${repo}/actions/workflows/${workflow}/runs?event=workflow_dispatch&created=${encodeURIComponent(`>=${created}`)}&per_page=100`,
      "--paginate",
      "--slurp"
    ]);
    if (!Array.isArray(pages) || !pages.length)
      throw new Error("Invalid delete workflow run history.");
    const matches: number[] = [];
    const seen = new Set<number>();
    let expectedTotal: number | undefined;
    let total = 0;
    for (const page of pages) {
      const { workflow_runs, total_count } = data(page);
      if (!Array.isArray(workflow_runs))
        throw new Error("Invalid delete workflow run history page.");
      if (requireComplete) {
        if (
          typeof total_count !== "number" ||
          !Number.isSafeInteger(total_count) ||
          total_count < 0 ||
          (expectedTotal !== undefined && expectedTotal !== total_count)
        )
          throw new Error(
            "GitHub did not report complete workflow run history."
          );
        expectedTotal = total_count;
      }
      total += workflow_runs.length;
      for (const entry of workflow_runs) {
        const { id, display_title } = data(entry);
        if (!safeId(id) || typeof display_title !== "string")
          throw new Error("Incomplete delete workflow run identity.");
        if (requireComplete && seen.has(id))
          throw new Error("GitHub returned duplicate workflow runs.");
        seen.add(id);
        if (display_title === title) matches.push(id);
      }
    }
    if (
      total >= 1000 ||
      matches.length > 1 ||
      (requireComplete && total !== expectedTotal)
    )
      throw new Error("The delete workflow run cannot be identified uniquely.");
    return matches[0] ?? null;
  }
  return { read, file, discover };
}

function workflowRunObservationPorts(
  repo: string,
  pending: NonNullable<Awaited<ReturnType<Store["read"]>>>,
  executor: SelectedGhExecutor
) {
  const github = createSelectedDeleteGitHub(executor);
  return {
    discover: (_correlation: string, since: number, workflow: string) =>
      github.discover(
        repo,
        deploymentAdmissionRunTitle(workflow, pending.record),
        since,
        workflow,
        true
      ),
    readRun: (id: number, attempt?: number) => {
      const path = `/repos/${repo}/actions/runs/${id}`;
      return github.read(
        attempt === undefined ? path : `${path}/attempts/${attempt}`
      );
    }
  };
}

export async function inspectPendingDeploymentRun(
  repo: string,
  key: Parameters<Store["read"]>[0],
  pending: NonNullable<Awaited<ReturnType<Store["read"]>>>,
  executor: SelectedGhExecutor
) {
  return observeDeploymentAdmission(
    { key, repo, account: executor.login, pending, workflow: workflowFile },
    workflowRunObservationPorts(repo, pending, executor)
  );
}

export async function reconcilePendingDeployment(
  store: Store,
  repo: string,
  repositoryId: number,
  environment: string,
  selectExecutor: (login: string) => Promise<SelectedGhExecutor>
): Promise<boolean> {
  const key = { host: "github.com", repositoryId, environment };
  const pending = await store.read(key);
  if (!pending) return true;
  const executor = await selectExecutor(pending.record.account);
  if (executor.login.toLowerCase() !== pending.record.account.toLowerCase())
    throw new Error(
      `An earlier Radius deployment operation is awaiting verification for @${pending.record.account}. Select that GitHub account to reconcile it.`
    );
  return reconcileDeploymentAdmission(
    { key, repo, account: executor.login, pending, workflow: workflowFile },
    {
      ...workflowRunObservationPorts(repo, pending, executor),
      release: store.release
    }
  );
}

type Execution =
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

export async function executeGuardedApplicationDelete(input: {
  target: Target;
  identity: AdmittedApplicationDelete;
  force: boolean;
  executor: SelectedGhExecutor;
  workflows: Readonly<Record<string, string>>;
  store: Store;
  now(): number;
  id(): string;
  sleep(ms: number): Promise<void>;
  assertCurrent(): void;
  verifyApproval(): Promise<void>;
  selectReconciliationExecutor(login: string): Promise<SelectedGhExecutor>;
}): Promise<Execution> {
  const { target, identity, executor, workflows, store, assertCurrent } = input;
  const proof = identity.forceProof;
  if (
    input.force &&
    (!proof ||
      !safeId(proof.artifactId) ||
      !/^[a-f0-9]{64}$/u.test(proof.digest))
  )
    throw new Error("The force deletion has no verifiable conflict artifact.");
  const { repo, application, environment } = target;
  const github = createSelectedDeleteGitHub(executor);
  const base = `/repos/${repo}`;
  const { id: repositoryId, branch } = await readDeleteRepository(
    repo,
    github.read
  );
  if (
    !(await reconcilePendingDeployment(
      store,
      repo,
      repositoryId,
      environment,
      (login) =>
        login.toLowerCase() === executor.login.toLowerCase() ?
          Promise.resolve(executor)
        : input.selectReconciliationExecutor(login)
    ))
  )
    throw new Error(
      "An earlier Radius deployment operation may still be running. Check GitHub Actions for its outcome; Radius will not dispatch it again."
    );
  if (identity.provider !== "azure" && identity.provider !== "aws")
    throw new Error(
      "The approved deployment does not identify a supported provider."
    );
  if (!Object.hasOwn(workflows, `delete-${identity.provider}.yml`))
    throw new Error("The approved deployment provider is not enabled.");
  const revision = await resolveApplicationDeleteRevision(repo, workflows, {
    read: github.read,
    file: async (owner, path, sha) =>
      (await github.file(owner, path, sha))?.content ?? null
  });
  let ref: string;
  let registration: number | string;
  if (revision.kind === "verified") {
    ref = revision.ref;
    registration = revision.workflowId;
  } else {
    // Commit providers before the dispatcher so registration never points at
    // an incomplete reusable workflow set.
    const files = Object.keys(workflows).sort(
      (a, b) => Number(a === workflowFile) - Number(b === workflowFile)
    );
    let updatedDispatcher = false;
    for (const name of files) {
      const path = `.github/workflows/${name}`;
      const current = await github.file(repo, path, branch);
      const expected = workflows[name];
      if (
        current &&
        matchesApplicationDeleteWorkflow(name, current.content, expected)
      )
        continue;
      if (name === workflowFile) updatedDispatcher = true;
      const commit = await executor.run(
        ["api", "--method", "PUT", `${base}/contents/${path}`, "--input", "-"],
        {
          timeout: 30000,
          beforeExecute: assertCurrent,
          stdin: JSON.stringify({
            message: `Update Radius application deletion workflow: ${name}`,
            branch,
            content: Buffer.from(expected).toString("base64"),
            ...(current ? { sha: current.sha } : {})
          })
        }
      );
      if (commit.code !== 0)
        throw new Error(
          `Could not synchronize ${name} on the default branch. Check branch protection and the selected account's workflow permissions.`
        );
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
    for (const name of files) {
      const current = await github.file(
        repo,
        `.github/workflows/${name}`,
        head.sha
      );
      if (
        !current ||
        !matchesApplicationDeleteWorkflow(
          name,
          current.content,
          workflows[name]
        )
      )
        throw new Error(`Could not verify the synchronized ${name}.`);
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

  const correlation = `dep-${input.id()}`;
  const startedAt = input.now();
  const record = {
    application,
    environment,
    correlation,
    startedAt,
    account: executor.login,
    deploymentId: identity.deploymentId,
    approvedRunId: identity.runId,
    workflow: workflowFile
  };
  if (deploymentAdmissionRunTitle(workflowFile, record).length > 256)
    throw new Error(
      "The deletion target cannot fit the supported workflow run title."
    );
  const key = { host: "github.com", repositoryId, environment };
  assertCurrent();
  const lease = await store.owner.bind();
  let mayStillBeReserved = true;
  try {
    const pending = await store.acquire(
      key,
      {
        ...record,
        ...(lease.ownerBootId ? { ownerBootId: lease.ownerBootId } : {})
      },
      lease.nonce
    );
    if (!pending) {
      mayStillBeReserved = false;
      return {
        kind: "refused",
        error:
          "Another Radius deployment operation already reserved this environment."
      };
    }

    const uncertain = {
      kind: "uncertain" as const,
      correlationId: correlation,
      dispatchedAt: startedAt,
      error:
        "GitHub did not confirm the delete dispatch. The delete may already have started. Check GitHub Actions for the original run; Radius will not resend this request."
    };
    let dispatchStarted = false;
    let armed = false;
    let response;
    try {
      await input.verifyApproval();
      const history = await github.read(
        `${base}/deployments?environment=${encodeURIComponent(environment)}&per_page=1`
      );
      const latest =
        Array.isArray(history) && history.length === 1 ?
          data(history[0])
        : null;
      if (
        !latest ||
        latest.environment !== environment ||
        !safeId(latest.id) ||
        String(latest.id) !== identity.deploymentId
      ) {
        await store.release(key, pending.nonce, "reserved");
        mayStillBeReserved = false;
        return {
          kind: "refused",
          error:
            "The approved deployment is not the newest GitHub deployment record for this environment. No delete was dispatched."
        };
      }
      if (!(await store.arm(key, pending.nonce, "reserved", "issued")))
        throw new Error("The delete reservation changed before dispatch.");
      armed = true;
      mayStillBeReserved = false;
      response = await executor.run(
        [
          "api",
          "--include",
          "--method",
          "POST",
          `${base}/actions/workflows/${registration}/dispatches`,
          "-H",
          "X-GitHub-Api-Version: 2026-03-10",
          "--input",
          "-"
        ],
        {
          timeout: 20000,
          beforeExecute: () => {
            assertCurrent();
            dispatchStarted = true;
          },
          stdin: JSON.stringify({
            ref,
            return_run_details: true,
            inputs: {
              application,
              environment,
              correlation_id: correlation,
              force: input.force,
              approved_provider: identity.provider,
              approved_deployment_id: identity.deploymentId,
              approved_run_id: String(identity.runId),
              approved_run_attempt: String(identity.runAttempt),
              ...(input.force && proof ?
                { approved_force_proof: `${proof.artifactId}:${proof.digest}` }
              : {})
            }
          })
        }
      );
    } catch (error) {
      if (!dispatchStarted) {
        await store.release(key, pending.nonce, armed ? "issued" : "reserved");
        mayStillBeReserved = false;
        throw error;
      }
      return uncertain;
    }
    const raw = readDispatchResponse(response.stdout);
    if (response.timedOut || !raw) return uncertain;
    const { status, headers, body } = raw;
    if (status === "429") {
      const retryHeaders = headers
        .split(/\r?\n/u)
        .filter((header) => /^retry-after:/iu.test(header));
      const delay =
        retryHeaders.length === 1 ?
          /^retry-after:\s*([1-9]\d{0,3})\s*$/iu.exec(retryHeaders[0])?.[1]
        : undefined;
      await store.release(key, pending.nonce, "issued");
      return {
        kind: "refused",
        error:
          "GitHub rate limited the delete dispatch (HTTP 429). " +
          (delay ?
            `Wait at least ${delay} seconds before retrying.`
          : "Wait before retrying.")
      };
    }
    if (dispatchWasRejected(status)) {
      await store.release(key, pending.nonce, "issued");
      const registrationHint =
        (
          revision.kind === "rollout" &&
          (status === "404" ||
            (status === "422" &&
              /unexpected inputs?.*(?:approved_|correlation_id|force|application)/iu.test(
                body + "\n" + response.stderr
              )))
        ) ?
          " GitHub may still be registering the delete workflow. Wait a moment, then confirm and retry the delete."
        : "";
      return {
        kind: "refused",
        error:
          `GitHub rejected the delete dispatch (HTTP ${status}). ${executor.redact(response.stderr).slice(0, 1000)}`.trim() +
          registrationHint
      };
    }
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
    }
    return {
      kind: "accepted",
      runId,
      correlationId: correlation,
      dispatchedAt: startedAt
    };
  } finally {
    await lease.close(mayStillBeReserved);
  }
}
