// GCP identity rules for the Canvas: the shapes of a GCP project, region, and
// workload identity provider, and the GitHub OIDC federation setup creates.
//
// GitHub Actions deploys authenticate to Google with workload identity
// federation, with no service account. One pool per project, `radius-github`,
// has one OIDC provider, `github`, that trusts only the repository owner's
// tokens. Each environment's deploys get their own principal, named from the
// repository and environment IDs GitHub puts in the token: IDs rather than
// names, because a renamed or recreated repository must not inherit access.
// https://cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines

// https://cloud.google.com/resource-manager/docs/creating-managing-projects
const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const PROJECT_NUMBER = /^[1-9][0-9]{5,18}$/;
const REGION = /^[a-z]+-[a-z]+[0-9]{1,2}$/;
const PROVIDER =
  /^projects\/([1-9][0-9]{5,18})\/locations\/global\/workloadIdentityPools\/([a-z0-9-]{4,32})\/providers\/([a-z0-9-]{4,32})$/;

export const GCP_DEPLOY_POOL = "radius-github";
export const GCP_DEPLOY_PROVIDER = "github";
export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";

// The roles a GCP environment's deploys need for the gcp-kubernetes pack:
// Cloud Storage buckets, and Pub/Sub topics and subscriptions.
export const GCP_DEPLOY_ROLES: readonly string[] = [
  "roles/storage.admin",
  "roles/pubsub.editor"
];

// The APIs federation and the pack's resources call.
export const GCP_REQUIRED_SERVICES: readonly string[] = [
  "iam.googleapis.com",
  "iamcredentials.googleapis.com",
  "sts.googleapis.com",
  "cloudresourcemanager.googleapis.com",
  "storage.googleapis.com",
  "pubsub.googleapis.com"
];

// Google limits google.subject to 127 bytes. The subject is "gh:", the
// repository ID (at most 19 digits), ":", and the environment name.
const SUBJECT_LIMIT = 127;

export function isGcpProjectId(value: unknown): value is string {
  return typeof value === "string" && PROJECT_ID.test(value);
}

export function isGcpProjectNumber(value: unknown): value is string {
  return typeof value === "string" && PROJECT_NUMBER.test(value);
}

export function isGcpRegion(value: unknown): value is string {
  return typeof value === "string" && REGION.test(value);
}

// The first problem with a GCP credential profile's fields, or "" when they're
// valid. Checked in the form before verification and again by the server.
export function gcpProfileFieldError(input: {
  projectId: unknown;
  projectNumber: unknown;
  region: unknown;
}): string {
  if (!isGcpProjectId(input.projectId))
    return "Enter a GCP project ID: 6 to 30 lowercase letters, digits, and hyphens, starting with a letter.";
  if (!isGcpProjectNumber(input.projectNumber))
    return "Enter the project's number, the digits gcloud projects describe shows as projectNumber.";
  if (!isGcpRegion(input.region))
    return "Enter a GCP region such as us-central1.";
  return "";
}

/** The full name of the provider GitHub deploys exchange their tokens with. */
export function gcpDeployProviderName(projectNumber: string): string {
  if (!isGcpProjectNumber(projectNumber))
    throw new Error(`"${projectNumber}" is not a GCP project number.`);
  return `projects/${projectNumber}/locations/global/workloadIdentityPools/${GCP_DEPLOY_POOL}/providers/${GCP_DEPLOY_PROVIDER}`;
}

/** The project number a provider name names, or undefined for anything else. */
export function gcpProviderProjectNumber(name: unknown): string | undefined {
  return typeof name === "string" ? PROVIDER.exec(name)?.[1] : undefined;
}

/** The provider's attribute mapping, in gcloud's --attribute-mapping form. */
export function gcpGitHubAttributeMapping(): string {
  return 'google.subject="gh:" + assertion.repository_id + ":" + assertion.environment';
}

/** The provider's condition: only the repository owner's tokens. */
export function gcpGitHubAttributeCondition(ownerId: number): string {
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0)
    throw new Error("The repository owner ID must be a positive integer.");
  return `assertion.repository_owner_id == '${ownerId}'`;
}

/** The google.subject GitHub deploys of one environment map to. */
export function gcpDeploySubject(repoId: number, environment: string): string {
  if (!Number.isSafeInteger(repoId) || repoId <= 0)
    throw new Error("The repository ID must be a positive integer.");
  if (!environment || /[\s/]/.test(environment))
    throw new Error(
      `"${environment}" can't name a GCP deploy principal: it must not be empty or contain spaces or slashes.`
    );
  const subject = `gh:${repoId}:${environment}`;
  if (new TextEncoder().encode(subject).length > SUBJECT_LIMIT)
    throw new Error(
      `The environment name "${environment}" is too long for a GCP deploy principal. Use a shorter name.`
    );
  return subject;
}

/** The IAM member that names one environment's deploys. */
export function gcpDeployPrincipal(
  projectNumber: string,
  repoId: number,
  environment: string
): string {
  if (!isGcpProjectNumber(projectNumber))
    throw new Error(`"${projectNumber}" is not a GCP project number.`);
  return `principal://iam.googleapis.com/projects/${projectNumber}/locations/global/workloadIdentityPools/${GCP_DEPLOY_POOL}/subject/${gcpDeploySubject(repoId, environment)}`;
}

/**
 * The start of every Cloud Storage bucket name the environment's recipes
 * create. Bucket names are global, and project IDs are too, so the project ID
 * and the environment name keep two environments' buckets apart. The prefix
 * allows at most 49 characters and must not contain "google".
 */
export function gcpBucketPrefix(
  projectId: string,
  environment: string
): string {
  const env = environment
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const prefix = `${projectId}-${env || "env"}`
    .slice(0, 49)
    .replace(/-+$/, "")
    .replace(/google/g, "g00gle");
  return prefix.startsWith("goog") ? `r-${prefix}`.slice(0, 49) : prefix;
}
