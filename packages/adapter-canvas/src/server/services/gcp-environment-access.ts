import {
  GCP_DEPLOY_POOL,
  GCP_DEPLOY_PROVIDER,
  GCP_DEPLOY_ROLES,
  GCP_REQUIRED_SERVICES,
  GITHUB_OIDC_ISSUER,
  gcpBucketPrefix,
  gcpDeployPrincipal,
  gcpDeployProviderName,
  gcpGitHubAttributeCondition,
  gcpGitHubAttributeMapping,
  isGcpProjectId,
  isGcpProjectNumber,
  isGcpRegion
} from "@radius-project/core";

// GCP environment setup: trust the environment's GitHub deploys in the GCP
// project, with the developer's gcloud. Each step reads before it writes and
// skips what exists, so a resumed setup runs every step again.
//
// In fake mode, deploys call the prototype's GCP fake, so nothing in GCP needs
// changing: setup checks the inputs and answers the provider name the GitHub
// environment records.

export interface GcloudResult {
  code: number | string;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type GcloudRunner = (args: string[]) => Promise<GcloudResult>;

export interface GcpRepositoryIds {
  repoId: number;
  ownerId: number;
}

export interface GcpSetupRequest {
  repo: string;
  environment: string;
  projectId: unknown;
  projectNumber: unknown;
  region: unknown;
}

export type GcpSetupResult =
  | {
      ok: true;
      workloadIdentityProvider: string;
      bucketPrefix: string;
      fake: boolean;
    }
  | { ok: false; status: number; code: string; error: string };

export interface GcpEnvironmentAccessDependencies {
  fake: boolean;
  runGcloud: GcloudRunner;
  report(message: string): void;
}

const succeeded = (result: GcloudResult) =>
  result.code === 0 || result.code === "0";

const notFound = (result: GcloudResult) =>
  /NOT_FOUND|not found|does not exist/i.test(result.stderr);

function failure(
  code: string,
  error: string,
  status = 400
): Extract<GcpSetupResult, { ok: false }> {
  return { ok: false, status, code, error };
}

function gcloudError(result: GcloudResult): string {
  if (result.timedOut) return "gcloud timed out.";
  const text = (result.stderr || result.stdout).trim();
  return text.slice(0, 600) || `gcloud exited with ${result.code}.`;
}

function json(result: GcloudResult): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(result.stdout);
    return (
        typeof value === "object" && value !== null && !Array.isArray(value)
      ) ?
        Object.fromEntries(Object.entries(value))
      : null;
  } catch {
    return null;
  }
}

export function createGcpEnvironmentAccess(
  dependencies: GcpEnvironmentAccessDependencies
) {
  const { runGcloud, report } = dependencies;
  if (typeof runGcloud !== "function" || typeof report !== "function")
    throw new Error("GCP environment access needs runGcloud and report.");

  async function run(
    args: string[]
  ): Promise<GcloudResult & { failed: boolean }> {
    const result = await runGcloud([...args, "--quiet"]);
    return { ...result, failed: !succeeded(result) };
  }

  // gcloud's own account, and the project's number, which must match the
  // profile's: a different number would trust deploys in another project.
  async function checkProject(
    projectId: string,
    projectNumber: string
  ): Promise<Extract<GcpSetupResult, { ok: false }> | null> {
    const account = await run(["config", "get-value", "account"]);
    if (account.failed)
      return failure(
        "gcloud-unavailable",
        `Could not run gcloud: ${gcloudError(account)} Install the Google Cloud CLI, then retry.`
      );
    if (!account.stdout.trim())
      return failure(
        "gcloud-login-required",
        'gcloud has no signed-in account. Run "gcloud auth login", then retry.'
      );
    const project = await run([
      "projects",
      "describe",
      projectId,
      "--format=json"
    ]);
    if (project.failed)
      return failure(
        "gcp-project-unreadable",
        `gcloud could not read project ${projectId}: ${gcloudError(project)}`
      );
    const number = String(json(project)?.projectNumber ?? "");
    if (number !== projectNumber)
      return failure(
        "gcp-project-mismatch",
        `Project ${projectId} has project number ${number || "unknown"}, not ${projectNumber}. Nothing was changed. Correct the credential profile, then retry.`
      );
    return null;
  }

  async function ensurePool(
    projectId: string
  ): Promise<Extract<GcpSetupResult, { ok: false }> | null> {
    const scope = ["--location=global", `--project=${projectId}`];
    const pool = await run([
      "iam",
      "workload-identity-pools",
      "describe",
      GCP_DEPLOY_POOL,
      ...scope,
      "--format=json"
    ]);
    if (pool.failed && !notFound(pool))
      return failure(
        "gcp-pool-unreadable",
        `Could not read the workload identity pool: ${gcloudError(pool)}`
      );
    // A deleted pool keeps its name for 30 days, and only undelete brings it
    // back.
    const verb =
      pool.failed ? "create"
      : json(pool)?.state === "DELETED" ? "undelete"
      : null;
    if (!verb) return null;
    const changed = await run([
      "iam",
      "workload-identity-pools",
      verb,
      GCP_DEPLOY_POOL,
      ...scope,
      ...(verb === "create" ? ["--display-name=Radius GitHub deploys"] : [])
    ]);
    if (changed.failed)
      return failure(
        "gcp-pool-failed",
        `Could not ${verb} the workload identity pool ${GCP_DEPLOY_POOL}: ${gcloudError(changed)}`
      );
    report(
      `✅ Workload identity pool ${GCP_DEPLOY_POOL} ${verb === "create" ? "created" : "restored"}.`
    );
    return null;
  }

  async function ensureProvider(
    projectId: string,
    ownerId: number
  ): Promise<Extract<GcpSetupResult, { ok: false }> | null> {
    const scope = [
      `--workload-identity-pool=${GCP_DEPLOY_POOL}`,
      "--location=global",
      `--project=${projectId}`
    ];
    const condition = gcpGitHubAttributeCondition(ownerId);
    const provider = await run([
      "iam",
      "workload-identity-pools",
      "providers",
      "describe",
      GCP_DEPLOY_PROVIDER,
      ...scope,
      "--format=json"
    ]);
    if (provider.failed && !notFound(provider))
      return failure(
        "gcp-provider-unreadable",
        `Could not read the workload identity provider: ${gcloudError(provider)}`
      );
    if (!provider.failed) {
      const existing = json(provider);
      // Another owner's provider trusts their tokens, so it can't be reused.
      if (existing?.attributeCondition !== condition)
        return failure(
          "gcp-provider-conflict",
          `The workload identity provider ${GCP_DEPLOY_PROVIDER} in pool ${GCP_DEPLOY_POOL} trusts a different condition (${String(existing?.attributeCondition ?? "none")}). Nothing was changed. Delete it, or use another project.`,
          409
        );
      if (existing?.state !== "DELETED") return null;
    }
    const created = await run([
      "iam",
      "workload-identity-pools",
      "providers",
      provider.failed ? "create-oidc" : "undelete",
      GCP_DEPLOY_PROVIDER,
      ...scope,
      ...(provider.failed ?
        [
          `--issuer-uri=${GITHUB_OIDC_ISSUER}`,
          `--attribute-mapping=${gcpGitHubAttributeMapping()}`,
          `--attribute-condition=${condition}`
        ]
      : [])
    ]);
    if (created.failed)
      return failure(
        "gcp-provider-failed",
        `Could not set up the workload identity provider ${GCP_DEPLOY_PROVIDER}: ${gcloudError(created)}`
      );
    report(
      `✅ Workload identity provider ${GCP_DEPLOY_PROVIDER} trusts GitHub.`
    );
    return null;
  }

  async function setup(
    request: GcpSetupRequest,
    readRepository: (repo: string) => Promise<GcpRepositoryIds>
  ): Promise<GcpSetupResult> {
    const { projectId, projectNumber, region } = request;
    if (
      !isGcpProjectId(projectId) ||
      !isGcpProjectNumber(projectNumber) ||
      !isGcpRegion(region)
    )
      return failure(
        "invalid-gcp-operation-input",
        "GCP setup requires a valid project ID, project number, and region."
      );
    const workloadIdentityProvider = gcpDeployProviderName(projectNumber);
    const bucketPrefix = gcpBucketPrefix(projectId, request.environment);
    if (dependencies.fake) {
      report(
        "✅ GCP fake mode: deploys call the GCP fake, so nothing in GCP changes."
      );
      return { ok: true, workloadIdentityProvider, bucketPrefix, fake: true };
    }

    let ids: GcpRepositoryIds;
    try {
      ids = await readRepository(request.repo);
    } catch (error) {
      return failure(
        "github-repository-unreadable",
        `Could not read ${request.repo}'s IDs: ${error instanceof Error ? error.message : String(error)}`,
        502
      );
    }
    let principal: string;
    try {
      principal = gcpDeployPrincipal(
        projectNumber,
        ids.repoId,
        request.environment
      );
    } catch (error) {
      return failure(
        "invalid-gcp-operation-input",
        error instanceof Error ? error.message : String(error)
      );
    }

    // The account and project checks only read, and run before any write.
    const blocked = await checkProject(projectId, projectNumber);
    if (blocked) return blocked;

    const services = await run([
      "services",
      "enable",
      ...GCP_REQUIRED_SERVICES,
      `--project=${projectId}`
    ]);
    if (services.failed)
      return failure(
        "gcp-services-failed",
        `Could not enable the GCP APIs Radius uses: ${gcloudError(services)}`
      );

    const pool = await ensurePool(projectId);
    if (pool) return pool;
    const provider = await ensureProvider(projectId, ids.ownerId);
    if (provider) return provider;

    // add-iam-policy-binding retries on a concurrent policy change itself.
    for (const role of GCP_DEPLOY_ROLES) {
      const bound = await run([
        "projects",
        "add-iam-policy-binding",
        projectId,
        `--member=${principal}`,
        `--role=${role}`,
        "--condition=None",
        "--format=none"
      ]);
      if (bound.failed)
        return failure(
          "gcp-iam-failed",
          `Could not grant ${role} to the environment's deploys: ${gcloudError(bound)}`
        );
    }
    report(
      `✅ Deploys from environment "${request.environment}" can manage Cloud Storage and Pub/Sub in ${projectId}.`
    );
    return { ok: true, workloadIdentityProvider, bucketPrefix, fake: false };
  }

  // Environment delete: remove only this environment's grants. The pool and
  // provider stay, because other environments may use them.
  async function removeGrants(input: {
    projectId: string;
    projectNumber: string;
    repoId: number;
    environment: string;
  }): Promise<{ ok: true } | { ok: false; error: string }> {
    if (dependencies.fake) return { ok: true };
    const principal = gcpDeployPrincipal(
      input.projectNumber,
      input.repoId,
      input.environment
    );
    for (const role of GCP_DEPLOY_ROLES) {
      const removed = await run([
        "projects",
        "remove-iam-policy-binding",
        input.projectId,
        `--member=${principal}`,
        `--role=${role}`,
        "--condition=None",
        "--format=none"
      ]);
      if (removed.failed && !/not found|does not exist/i.test(removed.stderr))
        return {
          ok: false,
          error: `Could not remove ${role} from the environment's deploys: ${gcloudError(removed)}`
        };
    }
    return { ok: true };
  }

  return { setup, removeGrants };
}

export type GcpEnvironmentAccess = ReturnType<
  typeof createGcpEnvironmentAccess
>;
