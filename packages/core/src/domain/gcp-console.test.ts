import { describe, expect, it } from "vitest";
import { gcpConsoleUrl } from "./gcp-console.js";

const scope =
  "/planes/gcp/gcp/projects/contoso-dev/locations/us-central1/providers";

describe("Google Cloud console link for a resource ID", () => {
  it.each([
    [
      "a Cloud Storage bucket",
      `${scope}/GCP.Storage/Bucket/uploads`,
      "https://console.cloud.google.com/storage/browser?project=contoso-dev"
    ],
    [
      "a Pub/Sub topic",
      `${scope}/GCP.PubSub/Topic/jobs`,
      "https://console.cloud.google.com/cloudpubsub/topic/list?project=contoso-dev"
    ],
    [
      "a Pub/Sub subscription",
      `${scope}/GCP.PubSub/Subscription/jobs-worker`,
      "https://console.cloud.google.com/cloudpubsub/subscription/list?project=contoso-dev"
    ],
    [
      "a GKE cluster",
      `${scope}/GCP.Container/Cluster/demo`,
      "https://console.cloud.google.com/kubernetes/list/overview?project=contoso-dev"
    ],
    [
      "a type and plane written in another case",
      "/planes/GCP/gcp/Projects/contoso-dev/locations/us-central1/providers/gcp.storage/bucket/b",
      "https://console.cloud.google.com/storage/browser?project=contoso-dev"
    ],
    [
      "a project at the 6-character minimum",
      "/planes/gcp/gcp/projects/abcdef/locations/us-central1/providers/GCP.Storage/Bucket/b",
      "https://console.cloud.google.com/storage/browser?project=abcdef"
    ],
    [
      "a project at the 30-character maximum",
      `/planes/gcp/gcp/projects/${"a".repeat(30)}/locations/us-central1/providers/GCP.Storage/Bucket/b`,
      `https://console.cloud.google.com/storage/browser?project=${"a".repeat(30)}`
    ]
  ])("links %s to its service's list page", (_case, id, url) => {
    expect(gcpConsoleUrl(id)).toBe(url);
  });

  it.each([
    ["an unrecognized GCP type", `${scope}/GCP.SQL/Instance/db`],
    [
      "an AWS resource",
      "/planes/aws/aws/accounts/123456789012/regions/us-west-2/providers/AWS.S3/Bucket/b"
    ],
    [
      "an Azure resource",
      "/subscriptions/s/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/a"
    ],
    [
      "a Kubernetes resource",
      "/planes/kubernetes/local/namespaces/demo/providers/apps/Deployment/web"
    ],
    [
      "an ID without a project",
      "/planes/gcp/gcp/locations/us-central1/providers/GCP.Storage/Bucket/b"
    ],
    [
      "a project one character too short",
      "/planes/gcp/gcp/projects/abcde/locations/l/providers/GCP.Storage/Bucket/b"
    ],
    [
      "a project one character too long",
      `/planes/gcp/gcp/projects/${"a".repeat(31)}/locations/l/providers/GCP.Storage/Bucket/b`
    ],
    [
      "a project that starts with a digit",
      "/planes/gcp/gcp/projects/1contoso/locations/l/providers/GCP.Storage/Bucket/b"
    ],
    [
      "a project that ends with a hyphen",
      "/planes/gcp/gcp/projects/contoso-/locations/l/providers/GCP.Storage/Bucket/b"
    ],
    [
      "a domain-scoped project",
      "/planes/gcp/gcp/projects/example.com:p/locations/l/providers/GCP.Storage/Bucket/b"
    ],
    ["a malformed ID", "GCP.Storage/Bucket"],
    ["an empty value", ""]
  ])("carries no link for %s", (_case, id) => {
    expect(gcpConsoleUrl(id)).toBe("");
  });
});
