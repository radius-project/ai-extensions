import type { ComputePlatform } from "./types.js";
import { azure } from "./azure.js";
import { aws } from "./aws.js";
import { gcp } from "./gcp.js";

export type { CloudProvider, ComputePlatform, PortalContext } from "./types.js";
export { GCP_WORKLOAD_IDENTITY_PROVIDER_VARIABLE } from "./gcp.js";
export {
  buildOidcSubject,
  buildEnvironmentSuffix,
  buildFederatedCredentialName
} from "./oidc-subject.js";
export type {
  OidcSubjectConfig,
  BuildOidcSubjectInput
} from "./oidc-subject.js";
export {
  KUBERNETES_NAMESPACE_ERROR,
  KUBERNETES_NAMESPACE_PATTERN,
  isKubernetesNamespace
} from "./kubernetes.js";
export * from "./aws-cli-error.js";
export * from "./aws-identity.js";
export * from "./aws-network.js";
export * from "./gcp-identity.js";
export * from "./gcp-gke.js";

/**
 * Every platform, in the order an environment's provider is decided: an
 * environment that carries more than one marker belongs to the first.
 */
export const PLATFORMS: readonly ComputePlatform[] = [azure, aws, gcp];

const REGISTRY: Record<string, ComputePlatform> = Object.fromEntries(
  PLATFORMS.map((platform) => [platform.id, platform])
);

// Placeholder deep-link context. See generatePortalUrl below: no live source
// populates a real subscription or resource group today.
const PLACEHOLDER_SUBSCRIPTION_ID = "00000000-0000-0000-0000-000000000000";
const PLACEHOLDER_RESOURCE_GROUP = "radius-rg";

/** Look up a registered compute platform by id, or undefined if unknown. */
export function getPlatform(id: string): ComputePlatform | undefined {
  return Object.prototype.hasOwnProperty.call(REGISTRY, id) ?
      REGISTRY[id]
    : undefined;
}

/**
 * Cloud-portal deep link for a deployed resource.
 *
 * The link is built from a fixed placeholder context (subscription, resource
 * group). AWS and GCP links need neither: they take their region or project
 * from the resource ID.
 * Nothing populates a real context today: the canvas state
 * fields this once read were only ever written by the OIDC bootstrap route,
 * which has been removed. Restoring real deep links requires a live source for
 * that context, not a state read.
 */
export function generatePortalUrl(
  resourceType: string,
  provider: string
): string {
  const platform = getPlatform(provider);
  if (!platform) return "";
  return platform.portalUrl(resourceType, {
    subscriptionId: PLACEHOLDER_SUBSCRIPTION_ID,
    resourceGroup: PLACEHOLDER_RESOURCE_GROUP,
    clusterName: ""
  });
}

export * from "./setup-azure-identity.js";
