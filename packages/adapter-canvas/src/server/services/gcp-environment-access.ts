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
  gkeAppBindings,
  gkeDeployBindingName,
  gkeLocationInRegion,
  GKE_ADMIN_CLUSTER_ROLE,
  GKE_DEPLOY_ROLE,
  GKE_SERVICE,
  isGcpProjectId,
  isGcpProjectNumber,
  isGcpRegion,
  isGkeClusterName,
  isGkeLocation,
  type GcpAccessRecord,
  type GcpIamBinding,
  type GkeBindingRecord
} from "@radius-project/core";
import { gkeEndpoint, type GkeClusterAccess } from "./gke-cluster-access.js";
import {
  gcloudError,
  gcloudSucceeded,
  verifyGcloudSession,
  type GcloudResult,
  type GcloudRunner
} from "./gcp-cli-session.js";

export type { GcloudResult, GcloudRunner } from "./gcp-cli-session.js";

// GCP environment setup: trust the environment's GitHub deploys in the GCP
// project, with the developer's gcloud. Each step reads before it writes and
// skips what exists, so a resumed setup runs every step again.
//
// In fake mode, deploys call the prototype's GCP fake, so nothing in GCP needs
// changing: setup checks the inputs and answers the provider name the GitHub
// environment records.
//
// On a GKE cluster, setup also lets the deploys into the cluster and the app's
// pods into GCP: see core's gcp-gke.ts. It answers a record of every grant it
// made, which the GitHub environment keeps for environment delete.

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
  // "kind", "runner", or "gke". GKE needs its cluster and location, and the
  // namespace the app's pods run in.
  gcpCluster?: unknown;
  gkeCluster?: unknown;
  gkeLocation?: unknown;
  namespace?: unknown;
}

export type GcpSetupResult =
  | {
      ok: true;
      workloadIdentityProvider: string;
      bucketPrefix: string;
      fake: boolean;
      // A GcpAccessRecord's JSON, or "" when setup granted nothing.
      gcpAccess: string;
      // GKE only: the Kubernetes user bound cluster-admin, else "".
      gkeRbacUser: string;
    }
  | { ok: false; status: number; code: string; error: string };

// Runs kubectl against a GKE cluster with the developer's access, then
// removes the credentials. Needed only for GKE environments.
export type GkeKubectl = <T>(
  access: GkeClusterAccess,
  work: (kubectl: GcloudRunner) => Promise<T>
) => Promise<T>;

export interface GcpEnvironmentAccessDependencies {
  fake: boolean;
  runGcloud: GcloudRunner;
  withGkeKubectl?: GkeKubectl;
  report(message: string): void;
}

interface GkeTarget {
  location: string;
  cluster: string;
}

export type GcpRemovalResult =
  { ok: true; lines: string[] } | { ok: false; error: string };

function conditionArgument(binding: GcpIamBinding): string {
  return binding.condition ?
      `--condition=expression=${binding.condition.expression},title=${binding.condition.title}`
    : "--condition=None";
}

const notFound = (result: GcloudResult) =>
  /NOT_FOUND|not found|does not exist/i.test(result.stderr);

function failure(
  code: string,
  error: string,
  status = 400
): Extract<GcpSetupResult, { ok: false }> {
  return { ok: false, status, code, error };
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
    return { ...result, failed: !gcloudSucceeded(result) };
  }

  // gcloud's own account, and the project's number, which must match the
  // profile's: a different number would trust deploys in another project.
  async function checkProject(
    projectId: string,
    projectNumber: string
  ): Promise<Extract<GcpSetupResult, { ok: false }> | null> {
    const session = await verifyGcloudSession(
      { projectId, projectNumber },
      runGcloud
    );
    if (session.ok) return null;
    return failure(
      session.code,
      session.code === "gcp-project-mismatch" ?
        `${session.message} Nothing was changed.`
      : session.message
    );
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

  async function addBinding(
    projectId: string,
    binding: GcpIamBinding,
    purpose: string
  ): Promise<Extract<GcpSetupResult, { ok: false }> | null> {
    // add-iam-policy-binding retries on a concurrent policy change itself.
    const bound = await run([
      "projects",
      "add-iam-policy-binding",
      projectId,
      `--member=${binding.member}`,
      `--role=${binding.role}`,
      conditionArgument(binding),
      "--format=none"
    ]);
    return bound.failed ?
        failure(
          "gcp-iam-failed",
          `Could not grant ${binding.role} to ${purpose}: ${gcloudError(bound)}`
        )
      : null;
  }

  async function describeGke(
    projectId: string,
    target: GkeTarget
  ): Promise<
    | { ok: true; description: Record<string, unknown> | null }
    | { ok: false; missing: boolean; error: string }
  > {
    const described = await run([
      "container",
      "clusters",
      "describe",
      target.cluster,
      `--location=${target.location}`,
      `--project=${projectId}`,
      "--format=json"
    ]);
    return described.failed ?
        {
          ok: false,
          missing: notFound(described),
          error: gcloudError(described)
        }
      : { ok: true, description: json(described) };
  }

  // The developer's own access to the cluster: its endpoint and a token.
  async function developerAccess(
    description: Record<string, unknown> | null,
    cluster: string
  ): Promise<GkeClusterAccess | { error: string }> {
    const endpoint = gkeEndpoint(description);
    if (!endpoint)
      return {
        error: `GKE cluster ${cluster} has no public IP endpoint and no DNS endpoint that allows external traffic, so GitHub Actions can't reach it.`
      };
    const token = await run(["auth", "print-access-token"]);
    const value = token.stdout.trim();
    if (token.failed || value === "")
      return {
        error: `gcloud could not print an access token: ${gcloudError(token)}`
      };
    return { ...endpoint, token: value };
  }

  // Lets the deploys into one GKE cluster: read access to the cluster through
  // IAM, then cluster-admin inside it through Kubernetes RBAC.
  async function setupGke(input: {
    projectId: string;
    target: GkeTarget;
    principal: string;
    bindingName: string;
  }): Promise<Extract<GcpSetupResult, { ok: false }> | null> {
    const { projectId, target, principal, bindingName } = input;
    const withGkeKubectl = dependencies.withGkeKubectl;
    if (!withGkeKubectl)
      return failure(
        "gke-unsupported",
        "This build of Radius can't set up GKE clusters."
      );
    const described = await describeGke(projectId, target);
    if (!described.ok)
      return failure(
        described.missing ? "gke-cluster-not-found" : "gke-cluster-unreadable",
        described.missing ?
          `GKE cluster ${target.cluster} isn't in ${target.location} in ${projectId}. Nothing in the cluster was changed.`
        : `Could not read GKE cluster ${target.cluster}: ${described.error}`
      );
    const cluster = described.description ?? {};
    if (cluster.status !== "RUNNING")
      return failure(
        "gke-cluster-not-ready",
        `GKE cluster ${target.cluster} is ${String(cluster.status ?? "in an unknown state")}, not RUNNING. Wait for it, then create the environment again.`,
        409
      );
    const pool =
      (
        typeof cluster.workloadIdentityConfig === "object" &&
        cluster.workloadIdentityConfig !== null
      ) ?
        Object.fromEntries(Object.entries(cluster.workloadIdentityConfig))
          .workloadPool
      : undefined;
    if (pool !== `${projectId}.svc.id.goog`)
      return failure(
        "gke-workload-identity-off",
        `GKE cluster ${target.cluster} doesn't have Workload Identity Federation for GKE turned on, so the app's pods can't reach GCP. Turn it on with: gcloud container clusters update ${target.cluster} --location=${target.location} --project=${projectId} --workload-pool=${projectId}.svc.id.goog`
      );
    const access = await developerAccess(cluster, target.cluster);
    if ("error" in access)
      return failure("gke-cluster-unreachable", access.error);

    const viewer = await addBinding(
      projectId,
      { member: principal, role: GKE_DEPLOY_ROLE },
      "the environment's deploys"
    );
    if (viewer) return viewer;

    const bound = await withGkeKubectl(access, async (kubectl) => {
      const existing = await kubectl([
        "get",
        "clusterrolebinding",
        bindingName,
        "-o",
        "json"
      ]);
      if (!gcloudSucceeded(existing) && !notFound(existing))
        return `Could not read ClusterRoleBinding ${bindingName}: ${gcloudError(existing)}`;
      if (gcloudSucceeded(existing)) {
        const binding = json(existing);
        const roleRef = JSON.stringify(binding?.roleRef ?? null);
        const subjects = JSON.stringify(binding?.subjects ?? null);
        if (
          roleRef.includes(`"name":"${GKE_ADMIN_CLUSTER_ROLE}"`) &&
          subjects ===
            JSON.stringify([
              {
                apiGroup: "rbac.authorization.k8s.io",
                kind: "User",
                name: principal
              }
            ])
        )
          return null;
        // Another principal or role under Radius's name: replace it.
        const removed = await kubectl([
          "delete",
          "clusterrolebinding",
          bindingName,
          "--ignore-not-found"
        ]);
        if (!gcloudSucceeded(removed))
          return `Could not replace ClusterRoleBinding ${bindingName}: ${gcloudError(removed)}`;
      }
      const created = await kubectl([
        "create",
        "clusterrolebinding",
        bindingName,
        `--clusterrole=${GKE_ADMIN_CLUSTER_ROLE}`,
        `--user=${principal}`
      ]);
      return gcloudSucceeded(created) ? null : (
          `Could not create ClusterRoleBinding ${bindingName}: ${gcloudError(created)}`
        );
    });
    if (bound)
      return failure(
        "gke-rbac-failed",
        `${bound} Your gcloud account needs to manage RBAC on the cluster, as a project owner or Kubernetes Engine Admin does.`
      );
    report(
      `✅ Deploys from this environment are cluster-admin on GKE cluster ${target.cluster}.`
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
    let gke: GkeTarget | null = null;
    if (request.gcpCluster === "gke") {
      if (
        !isGkeClusterName(request.gkeCluster) ||
        !isGkeLocation(request.gkeLocation) ||
        typeof request.namespace !== "string"
      )
        return failure(
          "invalid-gcp-operation-input",
          "A GKE environment requires a valid cluster name, location, and namespace."
        );
      if (!gkeLocationInRegion(request.gkeLocation, region))
        return failure(
          "invalid-gcp-operation-input",
          `GKE cluster ${request.gkeCluster} is in ${request.gkeLocation}, outside the profile's region ${region}. Use a cluster in ${region}, or a profile for its region.`
        );
      gke = { cluster: request.gkeCluster, location: request.gkeLocation };
    }
    const workloadIdentityProvider = gcpDeployProviderName(projectNumber);
    const bucketPrefix = gcpBucketPrefix(projectId, request.environment);
    if (dependencies.fake) {
      report(
        gke ?
          `✅ GCP fake mode: deploys call the GCP fake, and the runner kit's kind cluster stands in for GKE cluster ${gke.cluster}, so nothing in GCP changes.`
        : "✅ GCP fake mode: deploys call the GCP fake, so nothing in GCP changes."
      );
      return {
        ok: true,
        workloadIdentityProvider,
        bucketPrefix,
        fake: true,
        gcpAccess: "",
        gkeRbacUser: ""
      };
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
    let bindingName: string;
    let appBindings: GcpIamBinding[] = [];
    try {
      principal = gcpDeployPrincipal(
        projectNumber,
        ids.repoId,
        request.environment
      );
      bindingName = gkeDeployBindingName(ids.repoId, request.environment);
      if (gke)
        appBindings = gkeAppBindings({
          projectNumber,
          projectId,
          namespace: String(request.namespace),
          bucketPrefix
        });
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
      ...(gke ? [GKE_SERVICE] : []),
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

    const deployBindings = GCP_DEPLOY_ROLES.map((role) => ({
      member: principal,
      role
    }));
    for (const binding of deployBindings) {
      const failed = await addBinding(
        projectId,
        binding,
        "the environment's deploys"
      );
      if (failed) return failed;
    }
    report(
      `✅ Deploys from environment "${request.environment}" can manage Cloud Storage and Pub/Sub in ${projectId}.`
    );

    let gkeBinding: GkeBindingRecord | undefined;
    if (gke) {
      const cluster = await setupGke({
        projectId,
        target: gke,
        principal,
        bindingName
      });
      if (cluster) return cluster;
      gkeBinding = { ...gke, name: bindingName };
      for (const binding of appBindings) {
        const failed = await addBinding(
          projectId,
          binding,
          `the app's pods in namespace ${String(request.namespace)}`
        );
        if (failed) return failed;
      }
      report(
        `✅ Pods in namespace ${String(request.namespace)} can use the environment's buckets and Pub/Sub, through Workload Identity Federation for GKE.`
      );
    }

    const record: GcpAccessRecord = {
      version: 1,
      projectBindings: [
        ...deployBindings,
        ...(gke ? [{ member: principal, role: GKE_DEPLOY_ROLE }] : []),
        ...appBindings
      ],
      ...(gkeBinding ? { gkeBinding } : {})
    };
    return {
      ok: true,
      workloadIdentityProvider,
      bucketPrefix,
      fake: false,
      gcpAccess: JSON.stringify(record),
      gkeRbacUser: gke ? principal : ""
    };
  }

  // Environment delete: remove only the grants setup recorded. The pool and
  // provider stay, because other environments may use them.
  async function removeGrants(input: {
    projectId: string;
    record: GcpAccessRecord;
  }): Promise<GcpRemovalResult> {
    const lines: string[] = [];
    if (dependencies.fake) return { ok: true, lines };
    const { projectId, record } = input;
    const gke = record.gkeBinding;
    if (gke) {
      const described = await describeGke(projectId, gke);
      if (!described.ok && !described.missing)
        return {
          ok: false,
          error: `Could not read GKE cluster ${gke.cluster} to remove the deploys' access: ${described.error}`
        };
      if (!described.ok) {
        lines.push(
          `GKE cluster ${gke.cluster} is gone, and its ClusterRoleBinding ${gke.name} with it.`
        );
      } else {
        const withGkeKubectl = dependencies.withGkeKubectl;
        if (!withGkeKubectl)
          return {
            ok: false,
            error: "This build of Radius can't remove access from GKE clusters."
          };
        const access = await developerAccess(
          described.description,
          gke.cluster
        );
        if ("error" in access) return { ok: false, error: access.error };
        const removed = await withGkeKubectl(access, (kubectl) =>
          kubectl([
            "delete",
            "clusterrolebinding",
            gke.name,
            "--ignore-not-found"
          ])
        );
        if (!gcloudSucceeded(removed))
          return {
            ok: false,
            error: `Could not delete ClusterRoleBinding ${gke.name} on GKE cluster ${gke.cluster}: ${gcloudError(removed)}`
          };
        lines.push(
          `Removed ClusterRoleBinding ${gke.name} from GKE cluster ${gke.cluster}.`
        );
      }
    }
    for (const binding of record.projectBindings) {
      const removed = await run([
        "projects",
        "remove-iam-policy-binding",
        projectId,
        `--member=${binding.member}`,
        `--role=${binding.role}`,
        conditionArgument(binding),
        "--format=none"
      ]);
      if (removed.failed && !/not found|does not exist/i.test(removed.stderr))
        return {
          ok: false,
          error: `Could not remove ${binding.role} from ${binding.member}: ${gcloudError(removed)}`
        };
      lines.push(`Removed ${binding.role} from ${binding.member}.`);
    }
    return { ok: true, lines };
  }

  return { setup, removeGrants };
}

export type GcpEnvironmentAccess = ReturnType<
  typeof createGcpEnvironmentAccess
>;
