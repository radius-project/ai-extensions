import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  GITHUB_API_VERSION,
  type GitHubJsonResponse
} from "../../../src/azure-oidc.js";
import type { AwsCommandResult } from "../../../src/server/services/aws-cli-session.js";
import {
  createAwsEnvironmentAccess,
  type AwsEnvironmentRemovalResult
} from "../../../src/server/services/aws-environment-access.js";
import {
  createSelectedNamespaceClaimsPorts,
  type NamespaceClaimsPorts
} from "../../../src/server/services/create-environment-namespace-claims.js";
import {
  ApplicationDeleteFailed,
  type AwsAccessRemovalRequest,
  type AwsCleanupCluster,
  type AwsCleanupGitHub,
  type AwsCleanupKubernetes
} from "./aws-cloud-cleanup.js";
import { RADIUS_CLEANUP_KINDS } from "./radius-workload-kinds.js";
import type { LeakedClusterWorkload } from "./cloud-cleanup.js";

// The CLI-backed ports the AWS cleanup sweep runs on in CI: `gh` for GitHub,
// `kubectl` for the clusters, and the product's own deploy-role removal.

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options?: { env?: Record<string, string>; timeoutMs?: number }
) => Promise<CommandResult>;

// This process's environment without the GitHub App's private key, which only
// this process uses to renew its token.
function childEnvironment(): NodeJS.ProcessEnv {
  const inherited = { ...process.env };
  delete inherited.CLOUD_E2E_BOT_PRIVATE_KEY;
  return inherited;
}

/** Run a CLI with an argv array, never a shell. Never throws. */
export const runCommand: CommandRunner = (command, args, options = {}) =>
  new Promise((resolve) => {
    execFile(
      command,
      [...args],
      {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        timeout: options.timeoutMs ?? 120_000,
        env: { ...childEnvironment(), ...options.env }
      },
      (error, stdout, stderr) => {
        const code =
          !error ? 0
          : typeof error.code === "number" ? error.code
          : 1;
        resolve({
          code,
          stdout: stdout ?? "",
          stderr: stderr || (error && !stdout ? error.message : "")
        });
      }
    );
  });

export function httpStatus(result: CommandResult): number | null {
  const match = /\(HTTP (\d{3})\)|HTTP (\d{3}):/.exec(result.stderr);
  const status = match?.[1] ?? match?.[2];
  return status ? Number(status) : null;
}

function detail(result: CommandResult): string {
  return (result.stderr || result.stdout).trim() || `exit ${result.code}`;
}

function parse(result: CommandResult, what: string): unknown {
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`${what} did not return JSON.`);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ?
      (value as Record<string, unknown>)
    : null;
}

// What the sweep's fixture token may do. The workflow's token step asks for
// the same, and a test keeps the two equal.
export const AWS_CLEANUP_APP_TOKEN_PERMISSIONS: Readonly<
  Record<string, string>
> = {
  actions: "write",
  administration: "write",
  contents: "read",
  deployments: "write",
  environments: "read"
};

// An installation token lives one hour. The sweep can run for two, so it
// renews its token well before the hour is up.
export const APP_TOKEN_RENEW_AFTER_MS = 45 * 60 * 1000;

/**
 * The fixture token for each `gh` call: `initial` until it is due for
 * renewal, then a freshly minted one. Calls that arrive together share one
 * mint, and a failed mint is tried again on the next call.
 */
export function createAppTokenSource(options: {
  initial: string;
  mint(): Promise<string>;
  now(): number;
}): () => Promise<string> {
  let token = options.initial;
  let mintedAt = options.now();
  let pending: Promise<string> | null = null;
  return () => {
    if (token && options.now() - mintedAt < APP_TOKEN_RENEW_AFTER_MS)
      return Promise.resolve(token);
    pending ??= options
      .mint()
      .then((minted) => {
        token = minted;
        mintedAt = options.now();
        return minted;
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  };
}

export interface GhCleanupOptions {
  readonly repository: string;
  readonly defaultBranch: string;
  // Runs `gh <args>`. `packages` selects the token that can delete packages.
  gh(args: readonly string[], packages?: boolean): Promise<CommandResult>;
  sleep(milliseconds: number): Promise<void>;
  now(): number;
  // A new unique ID for each dispatch, so its run can be told apart from any
  // other, such as the Azure job's, by its title.
  correlationId(): string;
}

/**
 * The ID of the one listed run with `title`, or undefined when none is
 * listed yet. More than one can't be this dispatch's, so that throws.
 */
export function findRunByTitle(
  payload: unknown,
  title: string
): string | undefined {
  if (!Array.isArray(payload))
    throw new Error("The workflow run listing was not a JSON array.");
  const matches = payload
    .map((value) => asRecord(value))
    .filter((run) => run?.displayTitle === title);
  if (matches.length > 1)
    throw new Error(
      `${matches.length} delete-application.yml runs are titled "${title}".`
    );
  const id = matches[0]?.databaseId;
  if (
    matches.length === 1 &&
    (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0)
  )
    throw new Error(`The run titled "${title}" has no valid database id.`);
  return matches.length === 1 ? String(id) : undefined;
}

// How long a delete-application run may take: its RDS delete alone can take
// 15 minutes.
export const APPLICATION_DELETE_TIMEOUT_MS = 60 * 60 * 1000;
const RUN_DISCOVERY_ATTEMPTS = 24;
// Every status GitHub gives a workflow run that hasn't finished.
// https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-repository
const ACTIVE_RUN_STATUSES = [
  "requested",
  "queued",
  "pending",
  "waiting",
  "in_progress"
] as const;
const ACTIVE_RUN_LIMIT = 100;
const RUN_POLL_MS = 15 * 1000;
const GONE_ATTEMPTS = 12;
const GONE_POLL_MS = 5 * 1000;

/** The sweep's GitHub port over `gh`, for the fixture repository. */
export function createGhCleanupGitHub(
  options: GhCleanupOptions
): AwsCleanupGitHub {
  const { repository: repo, gh } = options;
  const owner = repo.split("/")[0] ?? "";
  let packagesBase: Promise<string> | null = null;

  async function api(
    args: readonly string[],
    what: string,
    packages = false
  ): Promise<unknown> {
    const result = await gh(["api", ...args], packages);
    if (result.code !== 0) throw new Error(`${what}: ${detail(result)}`);
    return parse(result, what);
  }

  // Confirm `path` answers 404, polling while GitHub catches up.
  async function confirmGone(
    path: string,
    what: string,
    packages = false
  ): Promise<void> {
    for (let attempt = 0; attempt < GONE_ATTEMPTS; attempt += 1) {
      const result = await gh(["api", path], packages);
      if (result.code !== 0) {
        if (httpStatus(result) === 404) return;
        throw new Error(`Checking that ${what} is gone: ${detail(result)}`);
      }
      await options.sleep(GONE_POLL_MS);
    }
    throw new Error(`${what} is still there after it was deleted.`);
  }

  function base(): Promise<string> {
    packagesBase ??= api(
      [`users/${owner}`],
      `Reading GitHub account ${owner}`,
      true
    ).then((account) =>
      asRecord(account)?.type === "Organization" ?
        `orgs/${owner}`
      : `users/${owner}`
    );
    return packagesBase;
  }

  // The delete-application.yml runs for `environment`, other than `own`, that
  // haven't finished. One listing of the newest runs with their statuses sees
  // each recent run at a single moment, so a run that moves between unfinished
  // statuses can't slip past. A read of each unfinished status then finds
  // older ones.
  async function activeRuns(
    environment: string,
    own: string
  ): Promise<string[]> {
    const prefix = `Radius - Delete ${environment} [`;
    // A run can be listed more than once.
    const active = new Set<string>();
    const add = (item: Record<string, unknown> | null) => {
      const id = String(item?.databaseId ?? "with no ID");
      if (
        id !== own &&
        typeof item?.displayTitle === "string" &&
        item.displayTitle.startsWith(prefix)
      )
        active.add(id);
    };
    const recent = await listRuns();
    if (!Array.isArray(recent))
      throw new Error("The workflow run listing was not a JSON array.");
    // A run without a status can't be shown to be finished.
    for (const item of recent.map(asRecord))
      if (item?.status !== "completed") add(item);
    for (const status of ACTIVE_RUN_STATUSES) {
      const result = await gh([
        "run",
        "list",
        "--repo",
        repo,
        "--workflow",
        "delete-application.yml",
        "--status",
        status,
        "--limit",
        String(ACTIVE_RUN_LIMIT),
        "--json",
        "databaseId,displayTitle"
      ]);
      if (result.code !== 0)
        throw new Error(
          `Listing ${status} delete-application.yml runs: ${detail(result)}`
        );
      const runs = parse(result, "gh run list");
      if (!Array.isArray(runs))
        throw new Error("The workflow run listing was not a JSON array.");
      if (runs.length >= ACTIVE_RUN_LIMIT)
        throw new Error(
          `${runs.length} delete-application.yml runs are ${status}, so the sweep can't tell whether one is for ${environment}.`
        );
      for (const item of runs.map(asRecord)) add(item);
    }
    return [...active];
  }

  async function listRuns(): Promise<unknown> {
    const result = await gh([
      "run",
      "list",
      "--repo",
      repo,
      "--workflow",
      "delete-application.yml",
      "--event",
      "workflow_dispatch",
      "--limit",
      "100",
      "--json",
      "databaseId,displayTitle,status"
    ]);
    if (result.code !== 0)
      throw new Error(`Listing delete-application.yml runs: ${detail(result)}`);
    return parse(result, "gh run list");
  }

  return {
    readRepositoryId: () =>
      readRepositoryId(
        ghJsonRunner((args) => gh(args)),
        repo
      ),

    listEnvironments: () =>
      api(
        ["--paginate", "--slurp", `repos/${repo}/environments?per_page=100`],
        `Listing environments in ${repo}`
      ),

    async readEnvironmentVariables(environment) {
      const pages = await api(
        [
          "--paginate",
          "--slurp",
          `repos/${repo}/environments/${encodeURIComponent(environment)}/variables?per_page=30`
        ],
        `Reading the variables of ${environment}`
      );
      const variables: Record<string, string> = {};
      for (const page of Array.isArray(pages) ? pages : []) {
        const list = asRecord(page)?.variables;
        if (!Array.isArray(list))
          throw new Error(
            `GitHub returned no variables list for ${environment}.`
          );
        for (const entry of list) {
          const item = asRecord(entry);
          if (typeof item?.name === "string")
            variables[item.name] =
              typeof item.value === "string" ? item.value : "";
        }
      }
      return variables;
    },

    async deleteApplication(environment, application) {
      const correlationId = options.correlationId();
      // The run title delete-application.yml sets, as the product reads it.
      const title = `Radius - Delete ${environment} [radius:v1 app=${application}] ${correlationId}`;
      const dispatch = await gh([
        "workflow",
        "run",
        "delete-application.yml",
        "--repo",
        repo,
        "--ref",
        options.defaultBranch,
        "-f",
        `environment=${environment}`,
        "-f",
        `application=${application}`,
        "-f",
        `correlation_id=${correlationId}`
      ]);
      if (dispatch.code !== 0)
        throw new Error(
          `Could not dispatch delete-application.yml (${detail(dispatch)}). Check that it exists on ${options.defaultBranch}.`
        );
      let runId: string | undefined;
      for (
        let attempt = 0;
        attempt < RUN_DISCOVERY_ATTEMPTS && !runId;
        attempt += 1
      ) {
        await options.sleep(GONE_POLL_MS);
        runId = findRunByTitle(await listRuns(), title);
      }
      if (!runId)
        throw new Error("The delete-application.yml run never appeared.");
      const deadline = options.now() + APPLICATION_DELETE_TIMEOUT_MS;
      for (;;) {
        const view = await gh([
          "run",
          "view",
          runId,
          "--repo",
          repo,
          "--json",
          "status,conclusion"
        ]);
        if (view.code !== 0)
          throw new Error(`Reading run ${runId}: ${detail(view)}`);
        const run = asRecord(parse(view, "gh run view"));
        if (run?.status === "completed") {
          const succeeded = run.conclusion === "success";
          const ended = `delete-application.yml run ${runId} ${succeeded ? "succeeded" : `ended ${String(run.conclusion)}`}.`;
          // Another run for the environment, such as an earlier one from a
          // sweep that stopped waiting, may still be deleting with the access
          // step 4 removes, whether this one succeeded or not.
          const others = await activeRuns(environment, runId);
          if (others.length > 0)
            throw new Error(
              `${ended} Run ${others.join(", ")} for ${environment} is still going.`
            );
          if (succeeded) return;
          throw new ApplicationDeleteFailed(ended);
        }
        if (options.now() >= deadline)
          throw new Error(
            `delete-application.yml run ${runId} did not finish in time.`
          );
        await options.sleep(RUN_POLL_MS);
      }
    },

    listDeployments: () =>
      api(
        ["--paginate", "--slurp", `repos/${repo}/deployments?per_page=100`],
        `Listing deployments in ${repo}`
      ),

    async deleteDeployment(id) {
      const path = `repos/${repo}/deployments/${id}`;
      // GitHub refuses to delete an active deployment.
      const deactivate = await gh([
        "api",
        "--method",
        "POST",
        `${path}/statuses`,
        "-f",
        "state=inactive"
      ]);
      if (deactivate.code !== 0 && httpStatus(deactivate) !== 404)
        throw new Error(`Deactivating deployment ${id}: ${detail(deactivate)}`);
      const remove = await gh(["api", "--method", "DELETE", path]);
      if (remove.code !== 0 && httpStatus(remove) !== 404)
        throw new Error(`Deleting deployment ${id}: ${detail(remove)}`);
      await confirmGone(path, `Deployment ${id}`);
    },

    async listPackages() {
      return api(
        [
          "--paginate",
          "--slurp",
          `${await base()}/packages?package_type=container`
        ],
        `Listing ${owner}'s container packages`,
        true
      );
    },

    async deletePackage(name) {
      const path = `${await base()}/packages/container/${encodeURIComponent(name)}`;
      const read = await gh(["api", path], true);
      if (read.code !== 0) {
        if (httpStatus(read) === 404) return "absent";
        throw new Error(`Reading GHCR package ${name}: ${detail(read)}`);
      }
      const item = asRecord(parse(read, `GHCR package ${name}`));
      const visibility = item?.visibility;
      const linked = asRecord(item?.repository)?.full_name;
      if (visibility !== "private" && visibility !== "internal")
        throw new Error(
          `Refusing GHCR package ${name}, whose visibility is ${String(visibility ?? "unknown")}.`
        );
      if (
        typeof linked === "string" &&
        linked.toLowerCase() !== repo.toLowerCase()
      )
        throw new Error(`Refusing GHCR package ${name}, linked to ${linked}.`);
      const remove = await gh(["api", "--method", "DELETE", path], true);
      if (remove.code !== 0 && httpStatus(remove) !== 404)
        throw new Error(`Deleting GHCR package ${name}: ${detail(remove)}`);
      await confirmGone(path, `GHCR package ${name}`, true);
      return "deleted";
    },

    async deleteEnvironment(environment) {
      const path = `repos/${repo}/environments/${encodeURIComponent(environment)}`;
      const remove = await gh(["api", "--method", "DELETE", path]);
      if (remove.code !== 0 && httpStatus(remove) !== 404)
        throw new Error(
          `Deleting GitHub environment ${environment}: ${detail(remove)}`
        );
      await confirmGone(path, `GitHub environment ${environment}`);
    }
  };
}

// Every kind the label rule reclaims, owners first.
const WORKLOAD_KINDS = RADIUS_CLEANUP_KINDS.join(",");
// The label every object Radius renders for an environment carries.
export const WORKLOAD_SELECTOR = "radapp.io/environment";

// Everything that can be left in the fixture-owned namespace, labelled or not.
// Every namespace holds an unlabelled `default` ServiceAccount, which the
// leftover check ignores; any other ServiceAccount is a leftover.
export const NAMESPACE_CONTENT_KINDS = WORKLOAD_KINDS;

export interface KubectlCleanupOptions {
  run: CommandRunner;
  // A directory for the clusters' kubeconfig files.
  directory(): Promise<string>;
}

/** The sweep's Kubernetes port over `kubectl`, signed in through `aws eks`. */
export function createKubectlCleanupKubernetes(
  options: KubectlCleanupOptions
): AwsCleanupKubernetes {
  const configs = new Map<string, Promise<string>>();

  function kubeconfig(cluster: AwsCleanupCluster): Promise<string> {
    const key = `${cluster.region}/${cluster.name}`;
    let config = configs.get(key);
    if (!config) {
      config = (async () => {
        const file = path.join(
          await options.directory(),
          `${cluster.region}-${cluster.name}.kubeconfig`
        );
        const result = await options.run("aws", [
          "eks",
          "update-kubeconfig",
          "--region",
          cluster.region,
          "--name",
          cluster.name,
          "--kubeconfig",
          file
        ]);
        if (result.code !== 0)
          throw new Error(
            `Could not sign in to cluster ${cluster.name}: ${detail(result)}`
          );
        return file;
      })();
      // A failed sign-in is tried again by the next call.
      config.catch(() => configs.delete(key));
      configs.set(key, config);
    }
    return config;
  }

  async function kubectl(
    cluster: AwsCleanupCluster,
    args: readonly string[]
  ): Promise<CommandResult> {
    return options.run("kubectl", [
      "--kubeconfig",
      await kubeconfig(cluster),
      ...args
    ]);
  }

  return {
    async listWorkloads(cluster) {
      const result = await kubectl(cluster, [
        "get",
        WORKLOAD_KINDS,
        "--all-namespaces",
        "--selector",
        WORKLOAD_SELECTOR,
        "--request-timeout=60s",
        "--output",
        "json"
      ]);
      if (result.code !== 0)
        throw new Error(
          `Listing workloads on ${cluster.name}: ${detail(result)}`
        );
      return parse(result, "kubectl get");
    },

    async deleteWorkload(cluster, workload: LeakedClusterWorkload) {
      const result = await kubectl(cluster, [
        "delete",
        `${workload.kind.toLowerCase()}/${workload.name}`,
        "--namespace",
        workload.namespace,
        "--ignore-not-found",
        // The workload stays listed until its Pods are gone, so the sweep's
        // wait and check cover them. Kubernetes's default, background,
        // removes it at once and its Pods later.
        "--cascade=foreground",
        "--wait=false",
        "--request-timeout=60s"
      ]);
      if (result.code !== 0) throw new Error(detail(result));
    },

    async namespaceExists(cluster, namespace) {
      const result = await kubectl(cluster, [
        "get",
        "namespace",
        namespace,
        "--ignore-not-found",
        "--output",
        "name",
        "--request-timeout=30s"
      ]);
      if (result.code !== 0)
        throw new Error(`Reading namespace ${namespace}: ${detail(result)}`);
      return result.stdout.trim() !== "";
    },

    async listNamespaceWorkloads(cluster, namespace) {
      const result = await kubectl(cluster, [
        "get",
        NAMESPACE_CONTENT_KINDS,
        "--namespace",
        namespace,
        "--request-timeout=60s",
        "--output",
        "json"
      ]);
      if (result.code !== 0)
        throw new Error(
          `Listing namespace ${namespace} on ${cluster.name}: ${detail(result)}`
        );
      return parse(result, "kubectl get");
    },

    async deleteNamespace(cluster, namespace) {
      const result = await kubectl(cluster, [
        "delete",
        "namespace",
        namespace,
        "--ignore-not-found",
        "--wait=false",
        "--request-timeout=60s"
      ]);
      if (result.code !== 0) throw new Error(detail(result));
    },

    async listSecrets(cluster, selector) {
      const result = await kubectl(cluster, [
        "get",
        "secrets",
        "--all-namespaces",
        "--selector",
        selector,
        "--request-timeout=60s",
        "--output",
        "json"
      ]);
      if (result.code !== 0)
        throw new Error(
          `Listing Secrets on ${cluster.name}: ${detail(result)}`
        );
      return parse(result, "kubectl get secrets");
    },

    async deleteSecret(cluster, namespace, name) {
      const result = await kubectl(cluster, [
        "delete",
        `secret/${name}`,
        "--namespace",
        namespace,
        "--ignore-not-found",
        "--wait=false",
        "--request-timeout=60s"
      ]);
      if (result.code !== 0) throw new Error(detail(result));
    }
  };
}

/** `runGitHubJson` for the product's removal, over `gh api`. */
export function ghJsonRunner(
  gh: (args: readonly string[]) => Promise<CommandResult>
): (apiPath: string) => Promise<GitHubJsonResponse> {
  return async (apiPath) => {
    const result = await gh([
      "api",
      apiPath.replace(/^\//, ""),
      "-H",
      `X-GitHub-Api-Version: ${GITHUB_API_VERSION}`
    ]);
    if (result.code !== 0)
      return {
        ok: false,
        status: httpStatus(result),
        json: null,
        stderr: detail(result)
      };
    const json = asRecord(parse(result, `gh api ${apiPath}`));
    return { ok: true, status: 200, json, stderr: "" };
  };
}

/**
 * GitHub's numeric ID for the repository, which names its app roles' IAM
 * path and tags its deploy-role grants. Throws when it can't be read.
 */
export async function readRepositoryId(
  runGitHubJson: (apiPath: string) => Promise<GitHubJsonResponse>,
  repository: string
): Promise<number> {
  const response = await runGitHubJson(`/repos/${repository}`);
  const id = Number(response.json?.id);
  if (!response.ok || !Number.isSafeInteger(id) || id <= 0)
    throw new Error(
      `Could not read the ID of ${repository} (${response.stderr || `HTTP ${response.status ?? "unknown"}`}).`
    );
  return id;
}

function unexpected(name: string): never {
  throw new Error(`The cleanup sweep does not use ${name}.`);
}

export interface AccessRemovalOptions {
  readonly repository: string;
  runAws(args: string[]): Promise<AwsCommandResult>;
  runGitHubJson(apiPath: string): Promise<GitHubJsonResponse>;
  environments: NamespaceClaimsPorts;
  sleep(milliseconds: number): Promise<void>;
  now(): number;
}

/**
 * The product's deploy-role removal, `createAwsEnvironmentAccess().remove()`,
 * composed for the fixture repository. Removal uses none of the operation
 * store's hooks, so each one refuses to run.
 */
export function createAwsCleanupAccessRemoval(
  options: AccessRemovalOptions
): (request: AwsAccessRemovalRequest) => Promise<AwsEnvironmentRemovalResult> {
  const access = createAwsEnvironmentAccess<never>({
    runAws: options.runAws,
    runGitHubJson: (apiPath) => options.runGitHubJson(apiPath),
    environments: options.environments,
    sleep: options.sleep,
    now: options.now,
    isStopRequested: () => unexpected("isStopRequested"),
    // No Radius operation shares the fixture with the sweep, so it knows of
    // none that stopped. A lock is removable only by its age.
    isStoppedOperation: () => false,
    operationId: () => unexpected("operationId"),
    operations: {
      getContext: () => unexpected("operations"),
      enterStage: () => unexpected("operations"),
      setStageState: () => unexpected("operations"),
      addLegacyStep: () => unexpected("operations"),
      setContext: () => unexpected("operations"),
      touch: () => unexpected("operations")
    },
    store: { persist: async () => unexpected("store") },
    stageAuthorizeIdentity: "",
    errorMessage: (error) =>
      error instanceof Error ? error.message : String(error)
  });
  let repoId: Promise<number> | null = null;
  return async (request) => {
    repoId ??= readRepositoryId(options.runGitHubJson, options.repository);
    repoId.catch(() => {
      repoId = null;
    });
    return access.remove({
      repo: options.repository,
      repoId: await repoId,
      environment: request.environment,
      roleArn: request.roleArn,
      trustSubjects: request.trustSubjects,
      region: request.region,
      cluster: request.cluster,
      operationId: request.operationId,
      waiting: request.waiting,
      whileLocked: (removal) => request.whileLocked(removal)
    });
  };
}

/** Namespace-claim reads for the product's removal, over `gh`. */
export function ghNamespaceClaims(
  gh: (args: readonly string[]) => Promise<CommandResult>
): NamespaceClaimsPorts {
  return createSelectedNamespaceClaimsPorts({ run: (args) => gh(args) });
}

/** A temporary directory, made once. */
export function temporaryDirectory(prefix: string): () => Promise<string> {
  let directory: Promise<string> | null = null;
  return () => (directory ??= mkdtemp(path.join(tmpdir(), prefix)));
}
