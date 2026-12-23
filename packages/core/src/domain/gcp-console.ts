import { parseResourceId } from "./resource-id.js";

// A GCP project ID: 6 to 30 lowercase letters, digits, and hyphens, starting
// with a letter and not ending with a hyphen. Legacy domain-scoped IDs such as
// `example.com:project` get no link.
// https://cloud.google.com/resource-manager/docs/creating-managing-projects
const GCP_PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

// Each recognized GCP resource type (keyed by its lowercased UCP type) maps to
// the console list page of its service. A UCP resource is keyed by its alias,
// not its GCP name, so a list page is the only page the ID can name. Only the
// bucket path is documented; the Pub/Sub and GKE paths are the console's own
// URLs.
const GCP_CONSOLE_PATHS: Readonly<Record<string, string>> = {
  "gcp.storage/bucket": "/storage/browser",
  "gcp.pubsub/topic": "/cloudpubsub/topic/list",
  "gcp.pubsub/subscription": "/cloudpubsub/subscription/list",
  // The GKE counterpart of the EKS cluster link AWS has.
  "gcp.container/cluster": "/kubernetes/list/overview"
};

/**
 * The Google Cloud console list page for the service that owns the resource
 * `id`, in the project the ID names. Returns `""` for anything else, including
 * a GCP type the canvas does not recognize, so a caller never shows a
 * fabricated link.
 */
export function gcpConsoleUrl(id: string): string {
  const parsed = parseResourceId(id);
  if (parsed?.plane?.type.toLowerCase() !== "gcp") return "";
  const project = parsed.scopes.find(
    (scope) => scope.type.toLowerCase() === "projects"
  )?.name;
  if (!project || !GCP_PROJECT_ID.test(project)) return "";
  const path = GCP_CONSOLE_PATHS[parsed.type.toLowerCase()];
  if (!path) return "";
  return `https://console.cloud.google.com${path}?project=${project}`;
}
