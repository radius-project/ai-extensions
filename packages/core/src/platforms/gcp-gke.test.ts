import { describe, expect, it } from "vitest";
import { gcpDeployPrincipal } from "./gcp-identity.js";
import {
  gcpClusterIdentity,
  gkeAppBindings,
  gkeDeployBindingName,
  gkeLocationInRegion,
  gkeNamespacePrincipalSet,
  isGcpClusterKind,
  isGkeClusterName,
  isGkeLocation,
  parseGcpAccessRecord,
  type GcpAccessRecord
} from "./gcp-gke.js";

describe("GKE names", () => {
  it.each([
    ["demo", true],
    ["a", true],
    ["a".repeat(40), true],
    ["a".repeat(41), false],
    ["Demo", false],
    ["1demo", false],
    ["demo-", false],
    ["demo;x", false],
    [7, false]
  ])("reads %j as a cluster name: %s", (value, valid) => {
    expect(isGkeClusterName(value)).toBe(valid);
  });

  it.each([
    ["us-central1", true],
    ["us-central1-a", true],
    ["europe-west10-b", true],
    ["us-central1-ab", false],
    ["us", false],
    ["US-CENTRAL1", false]
  ])("reads %j as a location: %s", (value, valid) => {
    expect(isGkeLocation(value)).toBe(valid);
  });

  it.each([
    ["us-central1", "us-central1", true],
    ["us-central1-f", "us-central1", true],
    ["us-east1-b", "us-central1", false],
    ["us-central1", "nope", false],
    ["bad", "us-central1", false]
  ])("puts %s in region %s: %s", (location, region, inside) => {
    expect(gkeLocationInRegion(location, region)).toBe(inside);
  });

  it.each(["kind", "runner", "gke"])("knows cluster kind %s", (kind) => {
    expect(isGcpClusterKind(kind)).toBe(true);
  });

  it("refuses other cluster kinds", () => {
    expect(isGcpClusterKind("eks")).toBe(false);
  });
});

describe("gcpClusterIdentity", () => {
  it("names a GKE cluster by its location and name, and others by kind", () => {
    expect(gcpClusterIdentity("gke", "us-central1", "demo")).toBe(
      "gke:us-central1/demo"
    );
    expect(gcpClusterIdentity("kind", "us-central1", "demo")).toBe("kind");
    expect(gcpClusterIdentity("runner")).toBe("runner");
  });

  it("can't name a GKE cluster without both parts", () => {
    expect(gcpClusterIdentity("gke", "", "demo")).toBe("");
    expect(gcpClusterIdentity("gke", "us-central1")).toBe("");
  });
});

describe("gkeDeployBindingName", () => {
  it("is stable, Kubernetes-safe, and distinct per environment", () => {
    const name = gkeDeployBindingName(42, "Prod.Env");
    expect(name).toMatch(/^radius-deploy-42-[0-9a-f]{8}$/);
    expect(gkeDeployBindingName(42, "Prod.Env")).toBe(name);
    expect(gkeDeployBindingName(42, "prod-env")).not.toBe(name);
    expect(gkeDeployBindingName(43, "Prod.Env")).not.toBe(name);
  });

  it("refuses what can't name a deploy principal", () => {
    expect(() => gkeDeployBindingName(0, "dev")).toThrow();
    expect(() => gkeDeployBindingName(42, "a/b")).toThrow();
  });
});

describe("gkeNamespacePrincipalSet", () => {
  it("names the namespace in the cluster's built-in pool", () => {
    expect(
      gkeNamespacePrincipalSet("123456789012", "contoso-dev", "gcp-canvas")
    ).toBe(
      "principalSet://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/contoso-dev.svc.id.goog/namespace/gcp-canvas"
    );
  });

  it.each([
    ["12", "contoso-dev", "ns"],
    ["123456789012", "Contoso", "ns"],
    ["123456789012", "contoso-dev", "Bad_NS"]
  ])("refuses %s %s %s", (number, id, namespace) => {
    expect(() => gkeNamespacePrincipalSet(number, id, namespace)).toThrow();
  });
});

describe("gkeAppBindings", () => {
  const input = {
    projectNumber: "123456789012",
    projectId: "contoso-dev",
    namespace: "gcp-canvas",
    bucketPrefix: "contoso-dev-dev"
  };

  it("limits object access to the environment's buckets and adds Pub/Sub", () => {
    const bindings = gkeAppBindings(input);
    expect(bindings.map((binding) => binding.role)).toEqual([
      "roles/storage.objectUser",
      "roles/pubsub.publisher",
      "roles/pubsub.subscriber"
    ]);
    expect(bindings[0]?.condition).toEqual({
      title: "Radius buckets contoso-dev-dev",
      expression:
        'resource.name.startsWith("projects/_/buckets/contoso-dev-dev-")'
    });
    expect(bindings[1]?.condition).toBeUndefined();
    expect(new Set(bindings.map((binding) => binding.member)).size).toBe(1);
  });

  it("refuses a bucket prefix that could widen the condition", () => {
    expect(() =>
      gkeAppBindings({ ...input, bucketPrefix: 'x")||true||("' })
    ).toThrow();
    expect(() => gkeAppBindings({ ...input, bucketPrefix: "" })).toThrow();
  });
});

describe("parseGcpAccessRecord", () => {
  const record: GcpAccessRecord = {
    version: 1,
    projectBindings: [
      {
        member: gcpDeployPrincipal("123456789012", 42, "dev"),
        role: "roles/storage.admin"
      },
      ...gkeAppBindings({
        projectNumber: "123456789012",
        projectId: "contoso-dev",
        namespace: "gcp-canvas",
        bucketPrefix: "contoso-dev-dev"
      })
    ],
    gkeBinding: {
      location: "us-central1",
      cluster: "demo",
      name: gkeDeployBindingName(42, "dev")
    }
  };

  it("reads back what setup records", () => {
    expect(parseGcpAccessRecord(JSON.stringify(record))).toEqual(record);
    const { gkeBinding: _omitted, ...withoutGke } = record;
    expect(parseGcpAccessRecord(JSON.stringify(withoutGke))).toEqual(
      withoutGke
    );
  });

  it.each([
    ["nothing", undefined],
    ["an empty value", " "],
    ["broken JSON", "{"],
    ["JSON null", "null"],
    [
      "a binding that isn't an object",
      JSON.stringify({ ...record, projectBindings: [null] })
    ],
    [
      "a condition without an expression",
      JSON.stringify({
        ...record,
        projectBindings: [
          { ...record.projectBindings[1], condition: { title: "t" } }
        ]
      })
    ],
    ["a null GKE binding", JSON.stringify({ ...record, gkeBinding: null })],
    ["another version", JSON.stringify({ ...record, version: 2 })],
    [
      "a user member",
      JSON.stringify({
        ...record,
        projectBindings: [{ member: "user:a@b.c", role: "roles/owner" }]
      })
    ],
    [
      "a malformed role",
      JSON.stringify({
        ...record,
        projectBindings: [
          { member: record.projectBindings[0]?.member, role: "owner" }
        ]
      })
    ],
    [
      "a malformed condition",
      JSON.stringify({
        ...record,
        projectBindings: [{ ...record.projectBindings[1], condition: "x" }]
      })
    ],
    [
      "a binding Radius didn't name",
      JSON.stringify({
        ...record,
        gkeBinding: { ...record.gkeBinding, name: "cluster-admin" }
      })
    ],
    [
      "a bad cluster",
      JSON.stringify({
        ...record,
        gkeBinding: { ...record.gkeBinding, cluster: "Demo" }
      })
    ]
  ])("refuses %s", (_label, value) => {
    expect(parseGcpAccessRecord(value)).toBeNull();
  });
});
