import { describe, expect, it } from "vitest";
import type { GcloudResult } from "./gcp-cli-session.js";
import { discoverGkeClusters } from "./gke-discovery.js";

const READY = {
  status: "RUNNING",
  endpoint: "34.1.2.3",
  masterAuth: { clusterCaCertificate: "Q0E=" },
  workloadIdentityConfig: { workloadPool: "contoso-dev.svc.id.goog" }
};

function gcloud(result: Partial<GcloudResult>) {
  const calls: string[][] = [];
  return {
    calls,
    run: async (args: string[]): Promise<GcloudResult> => {
      calls.push(args);
      return { code: 0, stdout: "", stderr: "", ...result };
    }
  };
}

const input = { projectId: "contoso-dev", region: "us-central1" };

describe("discoverGkeClusters", () => {
  it("lists the region's clusters, usable ones first, with their mode and why others can't be used", async () => {
    const fake = gcloud({
      stdout: JSON.stringify([
        {
          ...READY,
          name: "zeta",
          location: "us-central1-a",
          autopilot: {}
        },
        {
          ...READY,
          name: "alpha",
          location: "us-central1",
          autopilot: { enabled: true }
        },
        { ...READY, name: "elsewhere", location: "europe-west1" },
        {
          ...READY,
          name: "busy",
          location: "us-central1",
          status: "PROVISIONING"
        },
        {
          ...READY,
          name: "nowi",
          location: "us-central1",
          workloadIdentityConfig: {}
        },
        {
          ...READY,
          name: "private",
          location: "us-central1",
          controlPlaneEndpointsConfig: {
            ipEndpointsConfig: { enablePublicEndpoint: false }
          }
        }
      ])
    });
    expect(
      await discoverGkeClusters(input, { runGcloud: fake.run, fake: false })
    ).toEqual({
      simulated: false,
      clusters: [
        {
          name: "alpha",
          location: "us-central1",
          mode: "Autopilot",
          status: "RUNNING",
          usable: true,
          reason: ""
        },
        {
          name: "zeta",
          location: "us-central1-a",
          mode: "Standard",
          status: "RUNNING",
          usable: true,
          reason: ""
        },
        expect.objectContaining({
          name: "busy",
          usable: false,
          reason: "It is PROVISIONING."
        }),
        expect.objectContaining({
          name: "nowi",
          reason: "Workload Identity Federation for GKE is off."
        }),
        expect.objectContaining({
          name: "private",
          reason: "Its control plane isn't reachable from outside Google."
        })
      ]
    });
    expect(fake.calls).toEqual([
      [
        "container",
        "clusters",
        "list",
        "--project=contoso-dev",
        "--format=json",
        "--quiet"
      ]
    ]);
  });

  it("simulates one Autopilot cluster in fake mode without calling gcloud", async () => {
    const fake = gcloud({});
    expect(
      await discoverGkeClusters(input, { runGcloud: fake.run, fake: true })
    ).toEqual({
      simulated: true,
      clusters: [
        {
          name: "radius-demo",
          location: "us-central1",
          mode: "Autopilot",
          status: "RUNNING",
          usable: true,
          reason: ""
        }
      ]
    });
    expect(fake.calls).toEqual([]);
  });

  it.each([
    [{ projectId: "Contoso", region: "us-central1" }],
    [{ projectId: "contoso-dev", region: "" }]
  ])("refuses %j before calling gcloud", async (bad) => {
    const fake = gcloud({});
    expect(
      await discoverGkeClusters(bad, { runGcloud: fake.run, fake: false })
    ).toMatchObject({
      code: "invalid-gcp-discovery-input"
    });
    expect(fake.calls).toEqual([]);
  });

  it.each([
    [
      {
        code: 1,
        stderr: "ERROR: Kubernetes Engine API has not been used in project 1"
      },
      "gke-api-disabled",
      "isn't on in contoso-dev"
    ],
    [
      { code: 1, stderr: "ERROR: PERMISSION_DENIED" },
      "gke-list-failed",
      "PERMISSION_DENIED"
    ],
    [{ stdout: "not json" }, "gke-list-failed", "unreadable"],
    [{ stdout: "{}" }, "gke-list-failed", "unreadable"]
  ])("reports a failed listing %#", async (result, code, message) => {
    expect(
      await discoverGkeClusters(input, {
        runGcloud: gcloud(result).run,
        fake: false
      })
    ).toMatchObject({
      clusters: [],
      code,
      error: expect.stringContaining(message)
    });
  });

  it("reads empty gcloud output as no clusters", async () => {
    expect(
      await discoverGkeClusters(input, {
        runGcloud: gcloud({ stdout: "" }).run,
        fake: false
      })
    ).toEqual({ clusters: [], simulated: false });
  });

  it("describes a cluster with no status as in an unknown state", async () => {
    const fake = gcloud({
      stdout: JSON.stringify([{ name: "x", location: "us-central1" }])
    });
    const result = await discoverGkeClusters(input, {
      runGcloud: fake.run,
      fake: false
    });
    expect(result.clusters[0]?.reason).toBe("It is in an unknown state.");
  });
});
