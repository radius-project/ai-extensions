// Compute-platform abstraction for the Radius Canvas product.
//
// Each supported deployment target (Azure, AWS, GCP) implements
// ComputePlatform. The interface owns platform identity, the managed-cluster
// label, the GitHub environment variable that marks an environment as the
// platform's, and portal deep-links, so those need no provider branching at the
// call site. Workflow selection is not behind this interface: the
// verify/deploy workflow modules still resolve provider-specific fragments
// themselves.

/** A cloud the Canvas can deploy to. */
export type CloudProvider = "azure" | "aws" | "gcp";

/** Inputs used to build cloud-portal deep links for a deployed resource. */
export interface PortalContext {
  subscriptionId: string;
  resourceGroup: string;
  clusterName?: string;
}

export interface ComputePlatform {
  /** Stable identifier used in the UI and persisted state (e.g. "azure"). */
  readonly id: CloudProvider;
  /** Human-readable name (e.g. "Azure"). */
  readonly displayName: string;

  /** Managed-cluster label used to annotate K8s nodes (e.g. "AKS"/"EKS"). */
  readonly clusterServiceName: string;

  /**
   * The GitHub environment variable that setup always writes for this
   * platform, and whose presence marks an environment as the platform's.
   */
  readonly credentialMarker: string;

  /** Cloud-portal deep link for a deployed resource, or "" when unknown. */
  portalUrl(resourceType: string, ctx: PortalContext): string;
}
