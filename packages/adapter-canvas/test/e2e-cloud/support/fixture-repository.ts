// The fixture repository's pinned baseline, and every name a cloud run derives.
//
// Two rules hold this file together:
//
// 1. The baseline commit is pinned in exactly one place. Updating the fixture
//    application is then a deliberate, reviewable SHA bump rather than an
//    invisible upstream change that rots the suite into an unexplained
//    overnight failure. The pinned SHA doubles as the cleanup reset target.
//
// 2. Names the *product* chooses are derived from the product's own rules, not
//    restated from memory. `appRegistrationName` mirrors
//    `src/server/routes/azure-auto-setup-application.ts`, so the clean-slate
//    probe looks for precisely what the product would create. Names the
//    *fixture* chooses are run-scoped so two runs never collide.

import type { AwsJourneyProfile } from "./aws-journey-profile.js";

/** The private, machine-owned repository used by Cloud E2E. */
export const FIXTURE_REPO_OWNER = "radius-project";
export const FIXTURE_REPO_NAME = "ai-extensions-fixture";
export const FIXTURE_REPO_DEFAULT_BRANCH = "main";
/**
 * The commit the fixture repository is reset to before and after every run.
 */
export const FIXTURE_BASELINE_SHA = "c4aebc8271ded56e6915926ae650238804aa16c5";

/**
 * The AWS run's baseline: the Azure baseline's app replaced by a managed
 * MySQL database and a client that signs in to it, then a second database
 * and a Kubernetes write late enough to prove the deploy's EKS token was
 * refreshed.
 */
export const FIXTURE_AWS_BASELINE_SHA =
  "242a5264feca97a85edf4499c87186cd43d5822d";
/**
 * The AWS failed deploy's model: one secret whose key Kubernetes rejects, and
 * no AWS resources. Its value comes from a `@secure()` parameter, because the
 * canvas refuses to graph a secret whose value is a literal. The failed-deploy
 * stage deploys only its `.radius/` directory.
 */
export const FIXTURE_AWS_FAILED_DEPLOY_SHA =
  "1ad2f44a941b1d00351ce26ff317fe19477f861d";
/**
 * The failed deploy's fix: the same secret with a key Kubernetes accepts, so
 * the redeploy succeeds and an ordinary delete removes the app.
 */
export const FIXTURE_AWS_FIXED_DEPLOY_SHA =
  "6b63239fe9a24734e48161b37e499096eab6ce1c";
/**
 * Keeps the AWS baseline and the two failed-deploy commits reachable.
 * Cleanup force-resets the default branch to the Azure baseline, which would
 * otherwise leave them unreferenced.
 */
export const FIXTURE_AWS_BASELINES_BRANCH = "baselines/aws";
/**
 * The AWS recipe stage's baseline: the AWS baseline plus every other aws-eks
 * recipe service and a container connected to them, compiled against the
 * Radius edge types.
 */
export const FIXTURE_AWS_RECIPES_BASELINE_SHA =
  "e6e4232346513419b013f665d6a838b2e93ebd3d";
/**
 * Keeps the AWS recipes baseline reachable, as `baselines/aws` does the AWS
 * baseline.
 */
export const FIXTURE_AWS_RECIPES_BASELINES_BRANCH = "baselines/aws-recipes";
/**
 * The Kubernetes Secrets the AWS baseline's `Radius.Security/secrets`
 * resources render: the client's database password and the late write.
 * The pinned recipe names each after its resource.
 */
export const FIXTURE_AWS_SECRET_NAMES = [
  "cloud-e2e-late-write",
  "cloud-e2e-mysql-client"
] as const;
/**
 * The Secret the AWS baseline writes last, only after its second database
 * exists. Its creation time is the deploy's proof of EKS token refresh.
 */
export const FIXTURE_AWS_LATE_WRITE_SECRET = FIXTURE_AWS_SECRET_NAMES[0];

/** `owner/name`, the form both `gh` and the product's OIDC lookup use. */
export const FIXTURE_REPOSITORY = `${FIXTURE_REPO_OWNER}/${FIXTURE_REPO_NAME}`;

/** Where the baseline's staged model lives inside the repository. */
export const FIXTURE_RADIUS_DIRECTORY = ".radius";
/** The application name declared by the pinned fixture model. */
export const FIXTURE_APPLICATION_NAME = "cloud-e2e";
/** The Kubernetes namespace selected by the fixture environment journey. */
export const FIXTURE_KUBERNETES_NAMESPACE = "default";
/** The target-cluster namespace created for the fixture's Radius environment. */
export const FIXTURE_RADIUS_ENVIRONMENT_NAMESPACE = `${FIXTURE_KUBERNETES_NAMESPACE}-${FIXTURE_APPLICATION_NAME}`;

/**
 * The scheduled Cloud E2E cleanup workflow deletes tagged groups with this
 * prefix first. The shared Radius purge job also deletes `^radtest-` groups
 * older than six hours, so this prefix keeps that job as the fallback safety net
 * when our own cleanup cannot run.
 */
export const RESOURCE_GROUP_PREFIX = "radtest-canvas";

/** Branch prefix the product uses when it lacks `workflow` token scope. */
export const WORKFLOW_FALLBACK_BRANCH_PREFIX = "radius/setup-";

/** Repository-scoped mutex shared by cloud runs and scheduled cleanup. */
export const CLOUD_E2E_LEASE_REF = "refs/heads/radius/cloud-e2e-lease";

/** Commit-message field that binds a held lease to its GitHub Actions run. */
export const CLOUD_E2E_LEASE_OWNER_PREFIX = "cloud-e2e-owner-run-id:";

/**
 * Prefix every per-run GitHub Environment name carries.
 *
 * Exported rather than inlined into `environmentName` because the cleanup
 * workflow matches stale environments on it. A second copy of the prefix in
 * YAML would be a destructive operation keyed off a value nothing keeps in
 * step with this one.
 *
 * Azure runs use this prefix directly. AWS runs extend it with
 * `AWS_ENVIRONMENT_NAME_PREFIX`, and the Azure cleanup skips those names.
 */
export const ENVIRONMENT_NAME_PREFIX = "radtest-";

/** Prefix of every AWS Cloud E2E environment name. */
export const AWS_ENVIRONMENT_NAME_PREFIX = `${ENVIRONMENT_NAME_PREFIX}aws-`;

const PLACEHOLDER_PATTERN = /^TODO-/;
const UNSET_SHA_PATTERN = /^0+$/;

/** The three constants that must all be real before a cloud run may proceed. */
export interface FixtureRepositoryPin {
  readonly owner: string;
  readonly name: string;
  readonly baselineSha: string;
}

export interface FixtureClusterTarget {
  readonly resourceGroup: string;
  readonly clusterName: string;
}

export const FIXTURE_REPOSITORY_PIN: FixtureRepositoryPin = {
  owner: FIXTURE_REPO_OWNER,
  name: FIXTURE_REPO_NAME,
  baselineSha: FIXTURE_BASELINE_SHA
};

export function cloudE2ELeaseCommitMessage(githubRunId: string): string {
  const normalized = githubRunId.trim();
  if (!/^[1-9]\d*$/.test(normalized))
    throw new Error(
      `A GitHub Actions run id must be a positive integer; received "${githubRunId}".`
    );
  return `Radius Cloud E2E lease\n\n${CLOUD_E2E_LEASE_OWNER_PREFIX}${normalized}`;
}

export function parseCloudE2ELeaseOwnerRunId(
  commitMessage: unknown
): string | null {
  if (typeof commitMessage !== "string") return null;
  const ownerLine = commitMessage
    .split(/\r?\n/)
    .find((line) => line.startsWith(CLOUD_E2E_LEASE_OWNER_PREFIX));
  if (!ownerLine) return null;
  const runId = ownerLine.slice(CLOUD_E2E_LEASE_OWNER_PREFIX.length).trim();
  return /^[1-9]\d*$/.test(runId) ? runId : null;
}

/**
 * Which of the pinned constants still hold placeholder values.
 *
 * Takes the pin as a parameter rather than reading the constants directly, so
 * the rule is provable in both directions today. The day someone provisions the
 * repository the guard must already be known to answer yes — discovering that
 * for the first time during a cloud run is the silent failure this layer exists
 * to prevent.
 */
export function findUnprovisionedFixtureFields(
  pin: FixtureRepositoryPin = FIXTURE_REPOSITORY_PIN
): string[] {
  const missing: string[] = [];
  if (PLACEHOLDER_PATTERN.test(pin.owner)) missing.push("FIXTURE_REPO_OWNER");
  if (PLACEHOLDER_PATTERN.test(pin.name)) missing.push("FIXTURE_REPO_NAME");
  if (UNSET_SHA_PATTERN.test(pin.baselineSha))
    missing.push("FIXTURE_BASELINE_SHA");
  return missing;
}

/**
 * Whether the constants above name a real repository.
 *
 * The live conformance check and, from layer 4, the journey skip on this. A
 * placeholder must never be able to produce a green cloud result.
 */
export function isFixtureRepositoryProvisioned(
  pin: FixtureRepositoryPin = FIXTURE_REPOSITORY_PIN
): boolean {
  return findUnprovisionedFixtureFields(pin).length === 0;
}

/** Explains, in a skip message, exactly what is still missing. */
export function describeUnprovisionedFixtureRepository(
  pin: FixtureRepositoryPin = FIXTURE_REPOSITORY_PIN
): string {
  const missing = findUnprovisionedFixtureFields(pin);
  return missing.length === 0 ?
      "The fixture repository is provisioned."
    : `The fixture repository is not provisioned yet: ${missing.join(", ")} still hold placeholder values in test/e2e-cloud/support/fixture-repository.ts.`;
}

/** The fixture repository a run uses, and the commits pinned in it. */
export interface FixtureSelection {
  readonly repository: string;
  readonly baselineSha: string;
  readonly awsBaselineSha: string;
  readonly awsRecipesBaselineSha: string;
  readonly awsFailedDeploySha: string;
  readonly awsFixedDeploySha: string;
  /** Whether a developer pointed the run at their own copy. */
  readonly overridden: boolean;
}

/** The shared fixture repository and its pinned commits. */
export const PINNED_FIXTURE: FixtureSelection = {
  repository: FIXTURE_REPOSITORY,
  baselineSha: FIXTURE_BASELINE_SHA,
  awsBaselineSha: FIXTURE_AWS_BASELINE_SHA,
  awsRecipesBaselineSha: FIXTURE_AWS_RECIPES_BASELINE_SHA,
  awsFailedDeploySha: FIXTURE_AWS_FAILED_DEPLOY_SHA,
  awsFixedDeploySha: FIXTURE_AWS_FIXED_DEPLOY_SHA,
  overridden: false
};

/**
 * Point a local run at the developer's own fixture copy. A copy's commits are
 * not the pinned ones, so all six are set together or not at all.
 */
export const FIXTURE_OVERRIDE_VARIABLES = [
  "RADIUS_CLOUD_E2E_FIXTURE_REPOSITORY",
  "RADIUS_CLOUD_E2E_FIXTURE_BASELINE_SHA",
  "RADIUS_CLOUD_E2E_FIXTURE_AWS_BASELINE_SHA",
  "RADIUS_CLOUD_E2E_FIXTURE_AWS_RECIPES_BASELINE_SHA",
  "RADIUS_CLOUD_E2E_FIXTURE_AWS_FAILED_DEPLOY_SHA",
  "RADIUS_CLOUD_E2E_FIXTURE_AWS_FIXED_DEPLOY_SHA"
] as const;

// GitHub owners are letters, digits, and hyphens; repository names also allow
// dots and underscores.
const REPOSITORY_PATTERN = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;

/** Any non-empty `CI` counts, so an unusual value fails closed. */
export function isContinuousIntegration(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return !!env.CI?.trim();
}

/**
 * The fixture a run uses: the pinned one, or the developer's own copy.
 *
 * A partial override fails rather than mixing a copy with pinned commits it
 * doesn't contain. An override in CI fails rather than being ignored: ignoring
 * it could leave a developer testing the shared repository by mistake, and
 * honoring it could point CI at somebody's copy.
 */
export function resolveFixtureSelection(
  env: NodeJS.ProcessEnv = process.env
): FixtureSelection {
  const values = FIXTURE_OVERRIDE_VARIABLES.map(
    (name) => env[name]?.trim() ?? ""
  );
  const [repository, ...shas] = values;
  const set = FIXTURE_OVERRIDE_VARIABLES.filter((_name, i) => values[i]);
  if (set.length === 0) return PINNED_FIXTURE;
  if (isContinuousIntegration(env))
    throw new Error(
      `${set.join(", ")} must not be set when CI is set. They point a local run at your own fixture copy; unset them.`
    );
  const missing = FIXTURE_OVERRIDE_VARIABLES.filter((_name, i) => !values[i]);
  if (missing.length > 0)
    throw new Error(
      `Set ${FIXTURE_OVERRIDE_VARIABLES.join(", ")} together. Missing: ${missing.join(", ")}.`
    );
  if (!REPOSITORY_PATTERN.test(repository))
    throw new Error(
      `RADIUS_CLOUD_E2E_FIXTURE_REPOSITORY must be owner/name; received "${repository}".`
    );
  FIXTURE_OVERRIDE_VARIABLES.slice(1).forEach((name, i) => {
    if (!COMMIT_SHA_PATTERN.test(shas[i]))
      throw new Error(
        `${name} must be a full 40-character commit SHA; received "${shas[i]}".`
      );
    if (UNSET_SHA_PATTERN.test(shas[i]))
      throw new Error(`${name} must name a real commit, not all zeros.`);
  });
  const [
    baselineSha,
    awsBaselineSha,
    awsRecipesBaselineSha,
    awsFailedDeploySha,
    awsFixedDeploySha
  ] = shas.map((sha) => sha.toLowerCase());
  if (
    new Set([
      baselineSha,
      awsBaselineSha,
      awsRecipesBaselineSha,
      awsFailedDeploySha,
      awsFixedDeploySha
    ]).size !== shas.length
  )
    throw new Error(
      `${FIXTURE_OVERRIDE_VARIABLES.slice(1).join(", ")} must name five different commits.`
    );
  return {
    repository,
    baselineSha,
    awsBaselineSha,
    awsRecipesBaselineSha,
    awsFailedDeploySha,
    awsFixedDeploySha,
    overridden: true
  };
}

/**
 * The commit the AWS journey's profile resets the fixture to: the AWS
 * baseline for the baseline profile, and the recipes baseline for the recipe
 * stage and the S3 case. Those refuse to start while the recipes pin is all
 * zeros; an override can't be.
 */
export function selectAwsBaselineSha(
  fixture: FixtureSelection,
  profile: AwsJourneyProfile
): string {
  if (profile === "baseline") return fixture.awsBaselineSha;
  if (UNSET_SHA_PATTERN.test(fixture.awsRecipesBaselineSha))
    throw new Error(
      `The AWS recipes baseline isn't pinned yet: FIXTURE_AWS_RECIPES_BASELINE_SHA in test/e2e-cloud/support/fixture-repository.ts is all zeros, so the ${profile} profile can't run. Pin the fixture's baselines/aws-recipes commit, or run the baseline profile.`
    );
  return fixture.awsRecipesBaselineSha;
}

/**
 * Every baseline but `own` that a run may find the shared default branch at,
 * because another cloud or profile left it there. The recipes baseline counts
 * once it is pinned.
 */
export function otherFixtureBaselines(
  fixture: FixtureSelection,
  own: string
): string[] {
  const all = [
    fixture.baselineSha,
    fixture.awsBaselineSha,
    ...(UNSET_SHA_PATTERN.test(fixture.awsRecipesBaselineSha) ?
      []
    : [fixture.awsRecipesBaselineSha])
  ].map((sha) => sha.toLowerCase());
  return [...new Set(all)].filter((sha) => sha !== own.toLowerCase());
}

/**
 * The Copilot app names a project after its repository, so this is the
 * fixture's project name, whichever repository the run uses.
 */
export function fixtureProjectName(repository: string): string {
  const [owner, name, ...rest] = repository.split("/");
  if (!owner || !name || rest.length > 0)
    throw new Error(
      `A fixture repository must be owner/name; received "${repository}".`
    );
  return name;
}

/**
 * The per-run resource group. Everything the fixture creates lives here, so
 * teardown targets one name and never a wildcard.
 */
export function resourceGroupName(uniqueId: string): string {
  return `${RESOURCE_GROUP_PREFIX}-${requireUniqueId(uniqueId)}`;
}

/** The per-run AKS cluster, which exists only so `az aks list` finds it. */
export function clusterName(uniqueId: string): string {
  return `aks-${requireUniqueId(uniqueId)}`;
}

/**
 * The per-run GitHub Environment name.
 *
 * Environment naming is what carries per-run isolation on a long-lived fixture
 * repository, so it must be unique even though the app registration name (see
 * below) cannot be.
 */
export function environmentName(uniqueId: string): string {
  return `${ENVIRONMENT_NAME_PREFIX}${requireUniqueId(uniqueId)}`;
}

/**
 * The app registration the product creates, derived from
 * `azure-auto-setup-application.ts`:
 *
 *     let appName = `radius-deploy-${oidc.fullName.replace("/", "-")}`;
 *
 * Note this is scoped to the repository only — not to the environment and not
 * to the run. Two concurrent runs against one fixture repository therefore
 * share a single app registration name. That is the product's rule and the
 * fixture must not "fix" it by inventing a run-scoped name, or the clean-slate
 * probe would stop looking for the thing the product actually creates. Runs are
 * serialized by CI concurrency instead.
 */
export function appRegistrationName(repository = FIXTURE_REPOSITORY): string {
  return `radius-deploy-${repository.replace("/", "-")}`;
}

/** The resource-group scope the product assigns `Contributor` at. */
export function resourceGroupScope(
  subscriptionId: string,
  resourceGroup: string
): string {
  return `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}`;
}

/**
 * A run id short enough for Azure's name limits and containing nothing that
 * would need escaping in a resource name.
 */
export function shortenUniqueId(value: string): string {
  const normalized = value.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!normalized)
    throw new Error(
      `A run unique id must contain at least one alphanumeric character; received "${value}".`
    );
  return normalized.slice(0, 12);
}

function requireUniqueId(value: string): string {
  if (!value || !value.trim())
    throw new Error("A run unique id is required to name cloud resources.");
  return value;
}

/**
 * An Azure region token: lowercase letters and digits, beginning with a letter,
 * as in `westus3` or `eastus2euap`. Deliberately narrow. The value reaches
 * `az group create --location`, so anything unexpected should be rejected here
 * with a readable message rather than surfacing forty minutes later as an
 * opaque `az` failure that triages as an infrastructure fault.
 */
const AZURE_REGION_PATTERN = /^[a-z]+[a-z0-9]*$/;

/**
 * The region CI asks for, or `undefined` to leave the fixture's own default.
 *
 * `AIEXT_CLOUD_E2E_AZURE_LOCATION` is published by the upstream Terraform so the
 * region can move without a code change. It is absent locally and absent until
 * that Terraform is applied, and an absent value must mean "use the default"
 * rather than "use the empty string" — `az group create --location ""` fails in
 * a way that looks nothing like a missing variable.
 */
export function resolveFixtureLocation(
  value: string | undefined
): string | undefined {
  const normalized = (value ?? "").trim().toLowerCase();
  if (!normalized) return undefined;
  if (!AZURE_REGION_PATTERN.test(normalized))
    throw new Error(
      `AIEXT_CLOUD_E2E_AZURE_LOCATION must be an Azure region such as "westus3"; received "${value}".`
    );
  return normalized;
}

const RESOURCE_GROUP_PATTERN = /^[A-Za-z0-9_().-]{1,90}$/;
const CLUSTER_NAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9])?$/;

export function resolveFixtureClusterTarget(
  resourceGroupValue: string | undefined,
  clusterNameValue: string | undefined,
  required: boolean
): FixtureClusterTarget | undefined {
  const resourceGroup = resourceGroupValue?.trim() ?? "";
  const clusterName = clusterNameValue?.trim() ?? "";

  if (!resourceGroup && !clusterName) {
    if (!required) return undefined;
    throw new Error(
      "AIEXT_CLOUD_E2E_RESOURCE_GROUP and AIEXT_CLOUD_E2E_AKS_CLUSTER_NAME must identify the precreated CI cluster."
    );
  }
  if (!resourceGroup || !clusterName)
    throw new Error(
      "AIEXT_CLOUD_E2E_RESOURCE_GROUP and AIEXT_CLOUD_E2E_AKS_CLUSTER_NAME must be set together."
    );
  if (
    !RESOURCE_GROUP_PATTERN.test(resourceGroup) ||
    resourceGroup.endsWith(".")
  )
    throw new Error(
      `AIEXT_CLOUD_E2E_RESOURCE_GROUP is not a valid Azure resource-group name: "${resourceGroupValue}".`
    );
  if (!CLUSTER_NAME_PATTERN.test(clusterName))
    throw new Error(
      `AIEXT_CLOUD_E2E_AKS_CLUSTER_NAME is not a valid AKS cluster name: "${clusterNameValue}".`
    );

  return { resourceGroup, clusterName };
}
