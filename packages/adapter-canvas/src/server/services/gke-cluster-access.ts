// The developer's own access to a GKE cluster during environment setup and
// delete: the cluster's API endpoint, from `gcloud container clusters
// describe`, and a bearer token from `gcloud auth print-access-token`. The
// kubeconfig carries the token itself, the way the deploy workflows' does,
// so kubectl needs no GKE auth plugin.

export interface GkeClusterAccess {
  readonly server: string;
  // Base64 PEM, or "" for the DNS endpoint, whose certificate is publicly
  // trusted.
  readonly ca: string;
  readonly token: string;
}

export interface GkeEndpoint {
  readonly server: string;
  readonly ca: string;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ?
      Object.fromEntries(Object.entries(value))
    : {};
}

/**
 * The endpoint to reach, by the same rule the deploy workflows use
 * (gcp-credentials.sh): the public IP endpoint with the cluster's CA, else the
 * DNS endpoint when it allows external traffic. Null when neither is
 * reachable from outside Google.
 */
export function gkeEndpoint(description: unknown): GkeEndpoint | null {
  const cluster = record(description);
  const endpoints = record(cluster.controlPlaneEndpointsConfig);
  const ip = record(endpoints.ipEndpointsConfig);
  const dns = record(endpoints.dnsEndpointConfig);
  const address = typeof cluster.endpoint === "string" ? cluster.endpoint : "";
  const ca = record(cluster.masterAuth).clusterCaCertificate;
  if (address !== "" && ip.enablePublicEndpoint !== false) {
    return typeof ca === "string" && ca !== "" ?
        { server: `https://${address}`, ca }
      : null;
  }
  if (
    typeof dns.endpoint === "string" &&
    dns.endpoint !== "" &&
    dns.allowExternalTraffic === true
  )
    return { server: `https://${dns.endpoint}`, ca: "" };
  return null;
}

/** A kubeconfig, as JSON, which kubectl reads as YAML. */
export function gkeKubeconfig(access: GkeClusterAccess): string {
  return JSON.stringify({
    apiVersion: "v1",
    kind: "Config",
    clusters: [
      {
        name: "gke",
        cluster: {
          server: access.server,
          ...(access.ca ? { "certificate-authority-data": access.ca } : {})
        }
      }
    ],
    contexts: [{ name: "gke", context: { cluster: "gke", user: "gke-user" } }],
    "current-context": "gke",
    users: [{ name: "gke-user", user: { token: access.token } }]
  });
}

export interface KubectlResult {
  code: number | string;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type KubectlRunner = (args: string[]) => Promise<KubectlResult>;

export interface GkeKubectlDependencies {
  createTemporaryKubeconfig(): { path: string; remove(): void };
  write(path: string, content: string): void;
  runKubectl: KubectlRunner;
}

/**
 * Runs `work` with kubectl pointed at the cluster through a kubeconfig only
 * this user can read, and removes the kubeconfig, and the token in it, when
 * `work` ends or fails.
 */
export function createGkeKubectl(dependencies: GkeKubectlDependencies) {
  return async <T>(
    access: GkeClusterAccess,
    work: (kubectl: KubectlRunner) => Promise<T>
  ): Promise<T> => {
    const kubeconfig = dependencies.createTemporaryKubeconfig();
    try {
      dependencies.write(kubeconfig.path, gkeKubeconfig(access));
      return await work((args) =>
        dependencies.runKubectl([
          "--kubeconfig",
          kubeconfig.path,
          "--request-timeout=30s",
          ...args
        ])
      );
    } finally {
      kubeconfig.remove();
    }
  };
}
