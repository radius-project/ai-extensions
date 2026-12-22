import { describe, expect, it } from "vitest";
import { gcp } from "./gcp.js";

const ctx = { subscriptionId: "", resourceGroup: "", clusterName: "" };

describe("gcp.portalUrl", () => {
  it("links a GCP resource ID to its service's list page in the ID's project", () => {
    expect(
      gcp.portalUrl(
        "/planes/gcp/gcp/projects/contoso-dev/locations/us-central1/providers/GCP.Storage/Bucket/uploads",
        ctx
      )
    ).toBe(
      "https://console.cloud.google.com/storage/browser?project=contoso-dev"
    );
  });

  it.each([
    ["a bare resource type", "GCP.Storage/Bucket"],
    ["a Kubernetes type", "apps/Deployment"],
    ["an empty value", ""]
  ])("returns no link for %s", (_label, value) => {
    expect(gcp.portalUrl(value, ctx)).toBe("");
  });
});
