import { gcpConsoleUrl } from "../domain/gcp-console.js";
import type { ComputePlatform } from "./types.js";

// The GitHub environment variable GCP setup always writes: the workload
// identity provider the deploy workflow exchanges its GitHub token with.
export const GCP_WORKLOAD_IDENTITY_PROVIDER_VARIABLE =
  "GCP_WORKLOAD_IDENTITY_PROVIDER";

export const gcp: ComputePlatform = {
  id: "gcp",
  displayName: "Google Cloud",
  // Workloads run on any Kubernetes cluster, not only GKE.
  clusterServiceName: "Kubernetes",
  credentialMarker: GCP_WORKLOAD_IDENTITY_PROVIDER_VARIABLE,

  // A GCP resource ID names its own project, so the link comes from the ID
  // alone. A bare type, or an ID the canvas does not recognize, gets no link.
  portalUrl(resourceId: string): string {
    return gcpConsoleUrl(resourceId);
  }
};
