import { describe, expect, it } from "vitest";
import {
  createGkeKubectl,
  gkeEndpoint,
  gkeKubeconfig,
  type KubectlResult
} from "./gke-cluster-access.js";

describe("gkeEndpoint", () => {
  it("uses the public IP endpoint with the cluster's CA", () => {
    expect(
      gkeEndpoint({
        endpoint: "34.1.2.3",
        masterAuth: { clusterCaCertificate: "Q0E=" }
      })
    ).toEqual({ server: "https://34.1.2.3", ca: "Q0E=" });
  });

  it("uses the DNS endpoint, which needs no CA, when the IP endpoint is private", () => {
    expect(
      gkeEndpoint({
        endpoint: "10.0.0.2",
        masterAuth: { clusterCaCertificate: "Q0E=" },
        controlPlaneEndpointsConfig: {
          ipEndpointsConfig: { enablePublicEndpoint: false },
          dnsEndpointConfig: {
            endpoint: "gke-abc.us-central1.gke.goog",
            allowExternalTraffic: true
          }
        }
      })
    ).toEqual({ server: "https://gke-abc.us-central1.gke.goog", ca: "" });
  });

  it.each([
    ["nothing", null],
    ["an IP endpoint without its CA", { endpoint: "34.1.2.3" }],
    [
      "a DNS endpoint closed to outside traffic",
      {
        controlPlaneEndpointsConfig: {
          dnsEndpointConfig: { endpoint: "gke-abc.goog" }
        }
      }
    ],
    ["no endpoint at all", { endpoint: "" }]
  ])("finds no reachable endpoint for %s", (_label, description) => {
    expect(gkeEndpoint(description)).toBeNull();
  });
});

describe("gkeKubeconfig", () => {
  it("carries the server, the CA when there is one, and the token", () => {
    const config = JSON.parse(
      gkeKubeconfig({ server: "https://34.1.2.3", ca: "Q0E=", token: "t" })
    );
    expect(config.clusters[0].cluster).toEqual({
      server: "https://34.1.2.3",
      "certificate-authority-data": "Q0E="
    });
    expect(config.users[0].user).toEqual({ token: "t" });
    expect(config["current-context"]).toBe("gke");
  });

  it("leaves the CA out for a publicly trusted endpoint", () => {
    const config = JSON.parse(
      gkeKubeconfig({ server: "https://gke.goog", ca: "", token: "t" })
    );
    expect(config.clusters[0].cluster).toEqual({ server: "https://gke.goog" });
  });
});

describe("createGkeKubectl", () => {
  function fakes() {
    const events: string[] = [];
    const written = new Map<string, string>();
    const calls: string[][] = [];
    const withKubectl = createGkeKubectl({
      createTemporaryKubeconfig: () => {
        events.push("create");
        return { path: "/tmp/k/config", remove: () => events.push("remove") };
      },
      write: (path, content) => {
        events.push("write");
        written.set(path, content);
      },
      runKubectl: async (args): Promise<KubectlResult> => {
        calls.push(args);
        return { code: 0, stdout: "ok", stderr: "" };
      }
    });
    return { events, written, calls, withKubectl };
  }

  const access = { server: "https://34.1.2.3", ca: "Q0E=", token: "t" };

  it("points kubectl at a private kubeconfig and removes it afterwards", async () => {
    const { events, written, calls, withKubectl } = fakes();
    const result = await withKubectl(access, (kubectl) =>
      kubectl(["get", "ns"])
    );
    expect(result.stdout).toBe("ok");
    expect(calls).toEqual([
      ["--kubeconfig", "/tmp/k/config", "--request-timeout=30s", "get", "ns"]
    ]);
    expect(JSON.parse(written.get("/tmp/k/config") ?? "{}")).toMatchObject({
      users: [{ user: { token: "t" } }]
    });
    expect(events).toEqual(["create", "write", "remove"]);
  });

  it("removes the kubeconfig when the work fails", async () => {
    const { events, withKubectl } = fakes();
    await expect(
      withKubectl(access, async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
    expect(events.at(-1)).toBe("remove");
  });

  it("removes the kubeconfig when it can't be written", async () => {
    const events: string[] = [];
    const withKubectl = createGkeKubectl({
      createTemporaryKubeconfig: () => ({
        path: "/tmp/k/config",
        remove: () => events.push("remove")
      }),
      write: () => {
        throw new Error("disk full");
      },
      runKubectl: async () => {
        throw new Error("not called");
      }
    });
    await expect(withKubectl(access, async () => 1)).rejects.toThrow(
      "disk full"
    );
    expect(events).toEqual(["remove"]);
  });
});
