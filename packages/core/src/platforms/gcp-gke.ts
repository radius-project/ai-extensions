// GKE rules for GCP environments whose workloads run on a GKE cluster.
//
// Deploys reach the cluster as the environment's deploy principal (see
// gcp-identity.ts). Two grants let them in: roles/container.clusterViewer on
// the project, which only lets them read the cluster and connect to its API
// server, and a Kubernetes ClusterRoleBinding to cluster-admin on that one
// cluster. Radius needs cluster scope there, not a namespace: it creates the
// environment's namespaces, and the routes Gateway installs CRDs and Contour.
// EKS environments get the same cluster-admin access entry. The binding's user
// is the deploy principal's IAM name (gcpDeployPrincipal). GKE's documentation
// lists users, service accounts, and groups as RBAC subjects, not federated
// principals, so connect-gke reports the name GKE actually saw when the two
// differ.
//
// Apps reach GCP through Workload Identity Federation for GKE: every pod in the
// environment's namespace is a member of the cluster's built-in pool, which
// gets object access to the environment's buckets and Pub/Sub publish and
// subscribe in the project.
//
// Setup records every grant it made on the GitHub environment, so environment
// delete removes exactly those.
import {
  gcpDeploySubject,
  isGcpProjectId,
  isGcpProjectNumber,
  isGcpRegion
} from "./gcp-identity.js";

// https://cloud.google.com/kubernetes-engine/docs/how-to/creating-a-zonal-cluster
const GKE_CLUSTER_NAME = /^[a-z]([-a-z0-9]{0,38}[a-z0-9])?$/;
// A region, or a zone in it.
const GKE_LOCATION = /^([a-z]+-[a-z]+[0-9]{1,2})(-[a-z])?$/;
const NAMESPACE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const BUCKET_PREFIX = /^[a-z0-9][a-z0-9-]{0,48}$/;
const RBAC_NAME = /^radius-deploy-[1-9][0-9]{0,18}-[0-9a-f]{8}$/;

// Where an environment's workloads run. "kind" is a cluster a self-hosted
// runner shares a Docker network with, "runner" is the control plane's own
// cluster, and "gke" is a GKE cluster in the project.
export type GcpClusterKind = "kind" | "runner" | "gke";

export function isGcpClusterKind(value: unknown): value is GcpClusterKind {
  return value === "kind" || value === "runner" || value === "gke";
}

export const GCP_ACCESS_VARIABLE = "RADIUS_GCP_ACCESS";
export const GCP_GKE_CLUSTER_VARIABLE = "GCP_GKE_CLUSTER";
export const GCP_GKE_LOCATION_VARIABLE = "GCP_GKE_LOCATION";
export const GCP_GKE_RBAC_USER_VARIABLE = "GCP_GKE_RBAC_USER";

export const GKE_DEPLOY_ROLE = "roles/container.clusterViewer";
export const GKE_SERVICE = "container.googleapis.com";
export const GKE_ADMIN_CLUSTER_ROLE = "cluster-admin";

export function isGkeClusterName(value: unknown): value is string {
  return typeof value === "string" && GKE_CLUSTER_NAME.test(value);
}

export function isGkeLocation(value: unknown): value is string {
  return typeof value === "string" && GKE_LOCATION.test(value);
}

/** True for the region itself and for any zone in it. */
export function gkeLocationInRegion(location: string, region: string): boolean {
  return GKE_LOCATION.exec(location)?.[1] === region && isGcpRegion(region);
}

/**
 * The cluster an environment's namespace lives on, as one string, so two
 * environments on the same cluster compare equal. A GKE cluster is named by
 * its location too, because names are unique only within one.
 */
export function gcpClusterIdentity(
  kind: string,
  gkeLocation = "",
  gkeCluster = ""
): string {
  if (kind !== "gke") return kind;
  return gkeLocation && gkeCluster ? `gke:${gkeLocation}/${gkeCluster}` : "";
}

// 32-bit FNV-1a, so the binding name is the same wherever it is computed.
// The name only has to be stable and unlikely to collide within one cluster.
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * The ClusterRoleBinding that admits one environment's deploys. Kubernetes
 * names allow fewer characters than GitHub environment names, so the
 * environment is hashed.
 */
export function gkeDeployBindingName(
  repoId: number,
  environment: string
): string {
  gcpDeploySubject(repoId, environment);
  return `radius-deploy-${repoId}-${fnv1a(environment)}`;
}

/** Every pod in one namespace of the project's GKE clusters. */
export function gkeNamespacePrincipalSet(
  projectNumber: string,
  projectId: string,
  namespace: string
): string {
  if (!isGcpProjectNumber(projectNumber) || !isGcpProjectId(projectId))
    throw new Error("A GKE namespace principal needs a project number and ID.");
  if (!NAMESPACE.test(namespace))
    throw new Error(`"${namespace}" is not a Kubernetes namespace name.`);
  return `principalSet://iam.googleapis.com/projects/${projectNumber}/locations/global/workloadIdentityPools/${projectId}.svc.id.goog/namespace/${namespace}`;
}

export interface GcpIamCondition {
  readonly title: string;
  readonly expression: string;
}

export interface GcpIamBinding {
  readonly member: string;
  readonly role: string;
  readonly condition?: GcpIamCondition;
}

export interface GkeBindingRecord {
  readonly location: string;
  readonly cluster: string;
  readonly name: string;
}

/** What setup granted, which environment delete removes. */
export interface GcpAccessRecord {
  readonly version: 1;
  readonly projectBindings: readonly GcpIamBinding[];
  readonly gkeBinding?: GkeBindingRecord;
}

/**
 * The app grants for one environment on GKE: object access to the buckets its
 * recipes create, which all start with the bucket prefix, and Pub/Sub publish
 * and subscribe. Pub/Sub grants are project-wide, because the app names its
 * topics and subscriptions and they share no prefix.
 */
export function gkeAppBindings(input: {
  projectNumber: string;
  projectId: string;
  namespace: string;
  bucketPrefix: string;
}): GcpIamBinding[] {
  if (!BUCKET_PREFIX.test(input.bucketPrefix))
    throw new Error(`"${input.bucketPrefix}" is not a bucket prefix.`);
  const member = gkeNamespacePrincipalSet(
    input.projectNumber,
    input.projectId,
    input.namespace
  );
  return [
    {
      member,
      role: "roles/storage.objectUser",
      condition: {
        // The same title as the recipe pack's gcp-setup.sh --gke. gcloud matches
        // the whole condition when it removes a binding, so the two must agree
        // to remove each other's grants.
        title: `Radius buckets ${input.bucketPrefix}`,
        // The recipe pack names buckets PREFIX-HASH. The hyphen keeps one
        // environment's prefix from matching another's that extends it.
        expression: `resource.name.startsWith("projects/_/buckets/${input.bucketPrefix}-")`
      }
    },
    { member, role: "roles/pubsub.publisher" },
    { member, role: "roles/pubsub.subscriber" }
  ];
}

function readCondition(value: unknown): GcpIamCondition | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null) return null;
  const { title, expression } = value as Record<string, unknown>;
  return typeof title === "string" && typeof expression === "string" ?
      { title, expression }
    : null;
}

function readBinding(value: unknown): GcpIamBinding | null {
  if (typeof value !== "object" || value === null) return null;
  const { member, role, condition } = value as Record<string, unknown>;
  if (
    typeof member !== "string" ||
    !/^principal(Set)?:\/\/iam\.googleapis\.com\//.test(member) ||
    typeof role !== "string" ||
    !/^roles\/[A-Za-z.]+$/.test(role)
  )
    return null;
  const parsed = readCondition(condition);
  if (parsed === null) return null;
  return parsed ? { member, role, condition: parsed } : { member, role };
}

/**
 * Reads a recorded access record. Anything that isn't exactly the shape setup
 * writes is refused, because delete acts on what it names.
 */
export function parseGcpAccessRecord(value: unknown): GcpAccessRecord | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1 || !Array.isArray(record.projectBindings))
    return null;
  const projectBindings: GcpIamBinding[] = [];
  for (const entry of record.projectBindings) {
    const binding = readBinding(entry);
    if (!binding) return null;
    projectBindings.push(binding);
  }
  if (record.gkeBinding === undefined) return { version: 1, projectBindings };
  const gke = record.gkeBinding as Record<string, unknown> | null;
  if (
    typeof gke !== "object" ||
    gke === null ||
    !isGkeLocation(gke.location) ||
    !isGkeClusterName(gke.cluster) ||
    typeof gke.name !== "string" ||
    !RBAC_NAME.test(gke.name)
  )
    return null;
  return {
    version: 1,
    projectBindings,
    gkeBinding: { location: gke.location, cluster: gke.cluster, name: gke.name }
  };
}
