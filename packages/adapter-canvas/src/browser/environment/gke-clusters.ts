// The GCP environment form's cluster picker: GKE clusters discovered in the
// profile's project and region, then the kind and runner options the page
// renders. A GKE option's value names its location and cluster, so the form
// sends both. Each load replaces the last one's options, and a response for
// an earlier profile is dropped.

import { isRecord, readArray, readBoolean, readString } from "../json.js";
import type { BrowserContext, DomSelectElement } from "../ports.js";
import type { CredentialProfile } from "./profiles.js";

export const DISCOVER_GKE_PATH = "/api/discover-gke";
const GKE_PREFIX = "gke:";

export interface GkeClusterOption {
  readonly name: string;
  readonly location: string;
  readonly mode: string;
  readonly usable: boolean;
  readonly reason: string;
}

export interface GkeDiscovery {
  readonly clusters: readonly GkeClusterOption[];
  readonly simulated: boolean;
  readonly error: string;
}

export type GcpClusterChoice =
  | { readonly gcpCluster: "kind" | "runner" }
  | {
      readonly gcpCluster: "gke";
      readonly gkeLocation: string;
      readonly gkeCluster: string;
    };

export function parseGkeDiscovery(payload: unknown): GkeDiscovery {
  const clusters: GkeClusterOption[] = [];
  for (const entry of readArray(payload, "clusters")) {
    if (!isRecord(entry)) continue;
    const name = readString(entry, "name");
    const location = readString(entry, "location");
    if (name === "" || location === "") continue;
    clusters.push({
      name,
      location,
      mode: readString(entry, "mode") || "Standard",
      usable: readBoolean(entry, "usable"),
      reason: readString(entry, "reason")
    });
  }
  return {
    clusters,
    simulated: readBoolean(payload, "simulated"),
    error: readString(payload, "error")
  };
}

export function gkeClusterValue(location: string, name: string): string {
  return `${GKE_PREFIX}${location}/${name}`;
}

/** What the picker's value asks for. Anything unrecognized is kind. */
export function parseGcpClusterChoice(value: string): GcpClusterChoice {
  if (value === "runner") return { gcpCluster: "runner" };
  if (value.startsWith(GKE_PREFIX)) {
    const rest = value.slice(GKE_PREFIX.length);
    const slash = rest.indexOf("/");
    if (slash > 0 && slash < rest.length - 1)
      return {
        gcpCluster: "gke",
        gkeLocation: rest.slice(0, slash),
        gkeCluster: rest.slice(slash + 1)
      };
  }
  return { gcpCluster: "kind" };
}

export function gkeClusterLabel(cluster: GkeClusterOption): string {
  const label = `GKE: ${cluster.name} (${cluster.mode}, ${cluster.location})`;
  return cluster.usable ? label : `${label}, can't be used: ${cluster.reason}`;
}

export function gkeDiscoveryStatus(
  discovery: GkeDiscovery,
  region: string
): string {
  if (discovery.error !== "") return discovery.error;
  if (discovery.simulated)
    return "GCP fake: this GKE cluster is simulated. Deploys reach the runner kit's kind cluster in its place.";
  if (discovery.clusters.length === 0)
    return `No GKE clusters in ${region}. Create one (see the demo repository's scripts/gke-up.sh), or use the local kind cluster.`;
  return "";
}

export interface GkeClusterPicker {
  load(profile: CredentialProfile): Promise<void>;
}

export function initializeGkeClusterPicker(
  context: BrowserContext
): GkeClusterPicker | null {
  const select = context.dom.selectById("gcp-cluster-select");
  const status = context.dom.byId("gcp-cluster-status");
  if (!select || !status) return null;
  let token = 0;

  const fixedOptions = (picker: DomSelectElement) =>
    Array.from(picker.options)
      .filter((option) => !option.value.startsWith(GKE_PREFIX))
      .map((option) => ({
        value: option.value,
        label: option.textContent ?? option.value
      }));

  const render = (discovery: GkeDiscovery, region: string): void => {
    const fixed = fixedOptions(select);
    const firstUsable = discovery.clusters.find((cluster) => cluster.usable);
    const options = [
      ...discovery.clusters.map((cluster) => {
        const value = gkeClusterValue(cluster.location, cluster.name);
        const option = context.dom.createOption({
          value,
          label: gkeClusterLabel(cluster),
          selected: cluster === firstUsable
        });
        if (!cluster.usable) option.setAttribute("disabled", "true");
        return option;
      }),
      ...fixed.map((option, index) =>
        context.dom.createOption({
          ...option,
          selected: !firstUsable && index === 0
        })
      )
    ];
    select.replaceChildren(...options);
    select.value =
      firstUsable ?
        gkeClusterValue(firstUsable.location, firstUsable.name)
      : (fixed[0]?.value ?? "");
    const message = gkeDiscoveryStatus(discovery, region);
    status.textContent = message;
    status.hidden = message === "";
  };

  return {
    async load(profile) {
      const current = ++token;
      const region = profile.region ?? "";
      status.textContent = `Looking for GKE clusters in ${profile.projectId ?? ""}, ${region}…`;
      status.hidden = false;
      let discovery: GkeDiscovery;
      try {
        const response = await context.net.fetch(DISCOVER_GKE_PATH, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projectId: profile.projectId, region })
        });
        discovery = parseGkeDiscovery(await response.json());
      } catch {
        discovery = {
          clusters: [],
          simulated: false,
          error:
            "Could not look for GKE clusters. You can still use the local kind cluster."
        };
      }
      if (current !== token) return;
      render(discovery, region);
    }
  };
}
