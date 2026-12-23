import {
  gkeLocationInRegion,
  isGcpProjectId,
  isGcpRegion
} from "@radius-project/core";
import {
  gcloudError,
  gcloudSucceeded,
  type GcloudRunner
} from "./gcp-cli-session.js";
import { gkeEndpoint } from "./gke-cluster-access.js";

// Lists the GKE clusters a GCP environment can use: those in the profile's
// project, in its region or a zone of it. Each says whether it is Autopilot or
// Standard, and why it can't be used when it can't, by the same checks
// environment setup applies. Only reads.
//
// In fake mode there is no Google to ask: one simulated Autopilot cluster
// stands for the runner kit's kind cluster, which the deploys reach instead.

export const SIMULATED_GKE_CLUSTER = "radius-demo";

export interface GkeClusterSummary {
  readonly name: string;
  readonly location: string;
  readonly mode: "Autopilot" | "Standard";
  readonly status: string;
  readonly usable: boolean;
  // Why the cluster can't be used, or "" when it can.
  readonly reason: string;
}

export type GkeDiscoveryResult =
  | { clusters: GkeClusterSummary[]; simulated: boolean }
  | { clusters: []; simulated: false; error: string; code: string };

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ?
      Object.fromEntries(Object.entries(value))
    : {};
}

function summarize(entry: unknown, projectId: string): GkeClusterSummary {
  const cluster = record(entry);
  const status = typeof cluster.status === "string" ? cluster.status : "";
  const pool = record(cluster.workloadIdentityConfig).workloadPool;
  const reason =
    status !== "RUNNING" ? `It is ${status || "in an unknown state"}.`
    : pool !== `${projectId}.svc.id.goog` ?
      "Workload Identity Federation for GKE is off."
    : !gkeEndpoint(cluster) ?
      "Its control plane isn't reachable from outside Google."
    : "";
  return {
    name: String(cluster.name),
    location: String(cluster.location),
    mode: record(cluster.autopilot).enabled === true ? "Autopilot" : "Standard",
    status,
    usable: reason === "",
    reason
  };
}

function failed(error: string, code: string): GkeDiscoveryResult {
  return { clusters: [], simulated: false, error, code };
}

export async function discoverGkeClusters(
  input: { projectId: unknown; region: unknown },
  dependencies: { runGcloud: GcloudRunner; fake: boolean }
): Promise<GkeDiscoveryResult> {
  const { projectId, region } = input;
  if (!isGcpProjectId(projectId) || !isGcpRegion(region))
    return failed(
      "GKE discovery needs the profile's project ID and region.",
      "invalid-gcp-discovery-input"
    );
  if (dependencies.fake)
    return {
      simulated: true,
      clusters: [
        {
          name: SIMULATED_GKE_CLUSTER,
          location: region,
          mode: "Autopilot",
          status: "RUNNING",
          usable: true,
          reason: ""
        }
      ]
    };
  const listed = await dependencies.runGcloud([
    "container",
    "clusters",
    "list",
    `--project=${projectId}`,
    "--format=json",
    "--quiet"
  ]);
  if (!gcloudSucceeded(listed)) {
    const detail = gcloudError(listed);
    return /SERVICE_DISABLED|has not been used|is disabled/i.test(detail) ?
        failed(
          `The GKE API isn't on in ${projectId}. Create a cluster first, which turns it on.`,
          "gke-api-disabled"
        )
      : failed(`Could not list GKE clusters: ${detail}`, "gke-list-failed");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(listed.stdout || "[]");
  } catch {
    return failed(
      "gcloud returned an unreadable GKE cluster list.",
      "gke-list-failed"
    );
  }
  if (!Array.isArray(parsed))
    return failed(
      "gcloud returned an unreadable GKE cluster list.",
      "gke-list-failed"
    );
  const clusters = parsed
    .map((entry) => summarize(entry, projectId))
    .filter((cluster) => gkeLocationInRegion(cluster.location, region))
    .sort(
      (a, b) =>
        Number(b.usable) - Number(a.usable) || a.name.localeCompare(b.name)
    );
  return { clusters, simulated: false };
}
