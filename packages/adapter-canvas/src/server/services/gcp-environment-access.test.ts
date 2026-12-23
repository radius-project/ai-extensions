import { describe, expect, it } from "vitest";
import {
  parseGcpAccessRecord,
  type GcpAccessRecord
} from "@radius-project/core";
import {
  createGcpEnvironmentAccess,
  type GcloudResult,
  type GkeKubectl
} from "./gcp-environment-access.js";
import type { GkeClusterAccess } from "./gke-cluster-access.js";

const PROVIDER =
  "projects/123456789012/locations/global/workloadIdentityPools/radius-github/providers/github";
const PRINCIPAL =
  "principal://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/radius-github/subject/gh:987:dev";
const CONDITION = "assertion.repository_owner_id == '42'";

// A stateful stand-in for gcloud: what a write creates, a later read sees.
// Any command it does not model fails the test.
class FakeGcloud {
  account = "dev@contoso.com";
  projectNumber = "123456789012";
  pool: string | null = null;
  provider: { state: string; attributeCondition: string } | null = null;
  bindings = new Set<string>();
  readonly calls: string[][] = [];
  failOn: RegExp | null = null;
  // The GKE cluster `container clusters describe` answers, or null for none.
  cluster: Record<string, unknown> | null = {
    status: "RUNNING",
    endpoint: "34.1.2.3",
    masterAuth: { clusterCaCertificate: "Q0E=" },
    workloadIdentityConfig: { workloadPool: "contoso-dev.svc.id.goog" },
    autopilot: { enabled: true }
  };
  token = "developer-token";

  run = async (args: string[]): Promise<GcloudResult> => {
    this.calls.push(args);
    const command = args.filter((arg) => arg !== "--quiet").join(" ");
    if (this.failOn?.test(command))
      return { code: 1, stdout: "", stderr: "ERROR: PERMISSION_DENIED" };
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    const missing = () => ({ code: 1, stdout: "", stderr: "NOT_FOUND: x" });
    if (command === "config get-value account") return ok(this.account);
    if (command.startsWith("projects describe contoso-dev"))
      return ok(JSON.stringify({ projectNumber: this.projectNumber }));
    if (command.startsWith("services enable")) return ok();
    if (
      command ===
      "container clusters describe demo --location=us-central1 --project=contoso-dev --format=json"
    )
      return this.cluster ? ok(JSON.stringify(this.cluster)) : missing();
    if (command === "auth print-access-token") return ok(this.token);
    if (command.startsWith("iam workload-identity-pools describe"))
      return this.pool ? ok(JSON.stringify({ state: this.pool })) : missing();
    if (command.startsWith("iam workload-identity-pools create")) {
      this.pool = "ACTIVE";
      return ok();
    }
    if (command.startsWith("iam workload-identity-pools undelete")) {
      this.pool = "ACTIVE";
      return ok();
    }
    if (command.startsWith("iam workload-identity-pools providers describe"))
      return this.provider ? ok(JSON.stringify(this.provider)) : missing();
    if (
      command.startsWith("iam workload-identity-pools providers create-oidc")
    ) {
      const condition = args.find((arg) =>
        arg.startsWith("--attribute-condition=")
      );
      this.provider = {
        state: "ACTIVE",
        attributeCondition: String(condition).slice(
          "--attribute-condition=".length
        )
      };
      return ok();
    }
    if (command.startsWith("iam workload-identity-pools providers undelete")) {
      this.provider = { ...this.provider!, state: "ACTIVE" };
      return ok();
    }
    const binding =
      /^projects (add|remove)-iam-policy-binding contoso-dev --member=(\S+) --role=(\S+) --condition=(.+) --format=none$/.exec(
        command
      );
    if (binding) {
      const key =
        binding[4] === "None" ?
          `${binding[2]} ${binding[3]}`
        : `${binding[2]} ${binding[3]} if ${binding[4]}`;
      if (binding[1] === "add") this.bindings.add(key);
      else if (!this.bindings.delete(key))
        return { code: 1, stdout: "", stderr: "Policy binding not found" };
      return ok();
    }
    throw new Error(`Unmodeled gcloud call: ${command}`);
  };
}

const request = {
  repo: "contoso/storefront",
  environment: "dev",
  projectId: "contoso-dev",
  projectNumber: "123456789012",
  region: "us-central1"
};
const readRepository = async () => ({ repoId: 987, ownerId: 42 });

// A stand-in for kubectl on one cluster: ClusterRoleBindings by name.
class FakeKubectl {
  bindings = new Map<string, unknown>();
  readonly accesses: GkeClusterAccess[] = [];
  readonly calls: string[][] = [];
  failOn: RegExp | null = null;

  with: GkeKubectl = async (access, work) => {
    this.accesses.push(access);
    return work(async (args) => {
      this.calls.push(args);
      const command = args.join(" ");
      if (this.failOn?.test(command))
        return { code: 1, stdout: "", stderr: "Error from server (Forbidden)" };
      const [verb, kind, name] = args;
      if (kind !== "clusterrolebinding" || !name)
        throw new Error(`Unmodeled kubectl call: ${command}`);
      if (verb === "get") {
        const found = this.bindings.get(name);
        return found ?
            { code: 0, stdout: JSON.stringify(found), stderr: "" }
          : {
              code: 1,
              stdout: "",
              stderr: `Error from server (NotFound): "${name}" not found`
            };
      }
      if (verb === "delete") {
        this.bindings.delete(name);
        return { code: 0, stdout: "", stderr: "" };
      }
      if (verb === "create") {
        const role = args.find((arg) => arg.startsWith("--clusterrole="));
        const user = args.find((arg) => arg.startsWith("--user="));
        this.bindings.set(name, {
          roleRef: {
            apiGroup: "rbac.authorization.k8s.io",
            kind: "ClusterRole",
            name: String(role).slice("--clusterrole=".length)
          },
          subjects: [
            {
              apiGroup: "rbac.authorization.k8s.io",
              kind: "User",
              name: String(user).slice("--user=".length)
            }
          ]
        });
        return { code: 0, stdout: "", stderr: "" };
      }
      throw new Error(`Unmodeled kubectl call: ${command}`);
    });
  };
}

function access(
  fake = false,
  gcloud = new FakeGcloud(),
  kubectl: FakeKubectl | null = new FakeKubectl()
) {
  const steps: string[] = [];
  return {
    gcloud,
    kubectl,
    steps,
    service: createGcpEnvironmentAccess({
      fake,
      runGcloud: gcloud.run,
      ...(kubectl ? { withGkeKubectl: kubectl.with } : {}),
      report: (message) => steps.push(message)
    })
  };
}

function recorded(result: unknown): GcpAccessRecord {
  const value =
    typeof result === "object" && result !== null && "gcpAccess" in result ?
      result.gcpAccess
    : undefined;
  const parsed = parseGcpAccessRecord(value);
  if (!parsed) throw new Error("setup recorded no access");
  return parsed;
}

describe("GCP environment access", () => {
  it("creates the pool and provider and grants the environment's deploys", async () => {
    const { gcloud, service, steps } = access();
    const result = await service.setup(request, readRepository);
    expect(result).toMatchObject({
      ok: true,
      workloadIdentityProvider: PROVIDER,
      bucketPrefix: "contoso-dev-dev",
      fake: false,
      gkeRbacUser: ""
    });
    expect(recorded(result)).toEqual({
      version: 1,
      projectBindings: [
        { member: PRINCIPAL, role: "roles/storage.admin" },
        { member: PRINCIPAL, role: "roles/pubsub.editor" }
      ]
    });
    expect(gcloud.pool).toBe("ACTIVE");
    expect(gcloud.provider).toEqual({
      state: "ACTIVE",
      attributeCondition: CONDITION
    });
    expect([...gcloud.bindings].sort()).toEqual([
      `${PRINCIPAL} roles/pubsub.editor`,
      `${PRINCIPAL} roles/storage.admin`
    ]);
    const create = gcloud.calls.find((args) => args.includes("create-oidc"));
    expect(create).toContain(
      "--issuer-uri=https://token.actions.githubusercontent.com"
    );
    expect(create).toContain(
      '--attribute-mapping=google.subject="gh:" + assertion.repository_id + ":" + assertion.environment'
    );
    expect(gcloud.calls.every((args) => args.at(-1) === "--quiet")).toBe(true);
    expect(steps).toHaveLength(3);
  });

  it("reuses what an earlier setup made, so a second environment only adds its grants", async () => {
    const { gcloud, service } = access();
    await service.setup(request, readRepository);
    const before = gcloud.calls.length;
    await service.setup({ ...request, environment: "prod" }, readRepository);
    const writes = gcloud.calls
      .slice(before)
      .filter((args) => /create|undelete|add-iam/.test(args.join(" ")));
    expect(writes.map((args) => args[1])).toEqual([
      "add-iam-policy-binding",
      "add-iam-policy-binding"
    ]);
    expect(gcloud.bindings.size).toBe(4);
  });

  it("restores a deleted pool and provider instead of recreating them", async () => {
    const gcloud = new FakeGcloud();
    gcloud.pool = "DELETED";
    gcloud.provider = { state: "DELETED", attributeCondition: CONDITION };
    const { service } = access(false, gcloud);
    expect((await service.setup(request, readRepository)).ok).toBe(true);
    expect(
      gcloud.calls.filter((args) => args.includes("undelete")).length
    ).toBe(2);
    expect(gcloud.calls.some((args) => args.includes("create"))).toBe(false);
  });

  it("refuses another owner's provider without changing anything", async () => {
    const gcloud = new FakeGcloud();
    gcloud.pool = "ACTIVE";
    gcloud.provider = {
      state: "ACTIVE",
      attributeCondition: "assertion.repository_owner_id == '7'"
    };
    const { service } = access(false, gcloud);
    expect(await service.setup(request, readRepository)).toMatchObject({
      ok: false,
      status: 409,
      code: "gcp-provider-conflict"
    });
    expect(gcloud.bindings.size).toBe(0);
  });

  it.each([
    [
      "no signed-in account",
      (g: FakeGcloud) => (g.account = ""),
      "gcloud-login-required"
    ],
    [
      "a project number that doesn't match",
      (g: FakeGcloud) => (g.projectNumber = "999999999999"),
      "gcp-project-mismatch"
    ],
    [
      "gcloud that can't run",
      (g: FakeGcloud) => (g.failOn = /^config get-value/),
      "gcloud-unavailable"
    ],
    [
      "an unreadable project",
      (g: FakeGcloud) => (g.failOn = /^projects describe/),
      "gcp-project-unreadable"
    ]
  ])("stops before any write with %s", async (_case, arrange, code) => {
    const gcloud = new FakeGcloud();
    arrange(gcloud);
    const { service } = access(false, gcloud);
    expect(await service.setup(request, readRepository)).toMatchObject({
      ok: false,
      code
    });
    expect(
      gcloud.calls.some((args) => /enable|create|add-iam/.test(args.join(" ")))
    ).toBe(false);
  });

  it.each([
    [/^services enable/, "gcp-services-failed"],
    [/^iam workload-identity-pools describe/, "gcp-pool-unreadable"],
    [/^iam workload-identity-pools create/, "gcp-pool-failed"],
    [/providers describe/, "gcp-provider-unreadable"],
    [/providers create-oidc/, "gcp-provider-failed"],
    [/add-iam-policy-binding/, "gcp-iam-failed"]
  ])("names the failed step for %s", async (failOn, code) => {
    const gcloud = new FakeGcloud();
    gcloud.failOn = failOn;
    const { service } = access(false, gcloud);
    const result = await service.setup(request, readRepository);
    expect(result).toMatchObject({ ok: false, code });
    expect(result.ok === false && result.error).toContain("PERMISSION_DENIED");
  });

  it("refuses invalid inputs and an environment name that can't be a principal", async () => {
    const { gcloud, service } = access();
    expect(
      await service.setup({ ...request, projectId: "Contoso" }, readRepository)
    ).toMatchObject({ ok: false, code: "invalid-gcp-operation-input" });
    expect(
      await service.setup({ ...request, environment: "a b" }, readRepository)
    ).toMatchObject({ ok: false, code: "invalid-gcp-operation-input" });
    expect(gcloud.calls).toEqual([]);
  });

  it("fails when GitHub can't name the repository", async () => {
    const { gcloud, service } = access();
    expect(
      await service.setup(request, async () => {
        throw new Error("HTTP 404");
      })
    ).toMatchObject({
      ok: false,
      status: 502,
      code: "github-repository-unreadable",
      error: expect.stringContaining("HTTP 404")
    });
    expect(gcloud.calls).toEqual([]);
  });

  it("changes nothing in fake mode and still names the provider", async () => {
    const { gcloud, service, steps } = access(true);
    expect(
      await service.setup(request, async () => {
        throw new Error("not called");
      })
    ).toEqual({
      ok: true,
      workloadIdentityProvider: PROVIDER,
      bucketPrefix: "contoso-dev-dev",
      fake: true,
      gcpAccess: "",
      gkeRbacUser: ""
    });
    expect(gcloud.calls).toEqual([]);
    expect(steps[0]).toContain("fake");
    expect(
      await service.removeGrants({
        projectId: "contoso-dev",
        record: {
          version: 1,
          projectBindings: [{ member: PRINCIPAL, role: "roles/storage.admin" }]
        }
      })
    ).toEqual({ ok: true, lines: [] });
    expect(gcloud.calls).toEqual([]);
  });

  it("removes only the environment's recorded grants, and treats missing ones as removed", async () => {
    const { gcloud, service } = access();
    const dev = recorded(await service.setup(request, readRepository));
    const prod = recorded(
      await service.setup({ ...request, environment: "prod" }, readRepository)
    );
    const target = { projectId: "contoso-dev", record: dev };
    expect(await service.removeGrants(target)).toEqual({
      ok: true,
      lines: [
        `Removed roles/storage.admin from ${PRINCIPAL}.`,
        `Removed roles/pubsub.editor from ${PRINCIPAL}.`
      ]
    });
    expect(
      [...gcloud.bindings].every((key) => key.includes("gh:987:prod"))
    ).toBe(true);
    expect(await service.removeGrants(target)).toMatchObject({ ok: true });
    expect(gcloud.pool).toBe("ACTIVE");
    gcloud.failOn = /remove-iam-policy-binding/;
    expect(
      await service.removeGrants({ projectId: "contoso-dev", record: prod })
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining("PERMISSION_DENIED")
    });
  });

  it("reads unparseable project output as an unknown project number", async () => {
    const gcloud = new FakeGcloud();
    const run = gcloud.run;
    gcloud.run = async (args) =>
      args[0] === "projects" && args[1] === "describe" ?
        { code: 0, stdout: "not json", stderr: "" }
      : run(args);
    const { service } = access(false, gcloud);
    expect(await service.setup(request, readRepository)).toMatchObject({
      ok: false,
      code: "gcp-project-mismatch",
      error: expect.stringContaining("project number unknown")
    });
  });

  it("says when gcloud timed out or exited without output", async () => {
    const results: GcloudResult[] = [
      { code: 1, stdout: "", stderr: "", timedOut: true },
      { code: 7, stdout: "", stderr: "" }
    ];
    for (const result of results) {
      const service = createGcpEnvironmentAccess({
        fake: false,
        runGcloud: async () => result,
        report: () => {}
      });
      const outcome = await service.setup(request, readRepository);
      expect(outcome.ok === false && outcome.error).toContain(
        result.timedOut ? "gcloud timed out." : "gcloud exited with 7."
      );
    }
  });

  it("names a non-Error GitHub failure", async () => {
    const { service } = access();
    expect(
      await service.setup(request, () => Promise.reject("offline"))
    ).toMatchObject({ error: expect.stringContaining("offline") });
  });

  it("needs its ports", () => {
    expect(() =>
      createGcpEnvironmentAccess({
        fake: false,
        runGcloud: undefined as never,
        report: () => {}
      })
    ).toThrow("needs runGcloud");
  });
});

describe("GCP environment access on GKE", () => {
  const gkeRequest = {
    ...request,
    gcpCluster: "gke",
    gkeCluster: "demo",
    gkeLocation: "us-central1",
    namespace: "gcp-canvas"
  };
  const PODS =
    "principalSet://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/contoso-dev.svc.id.goog/namespace/gcp-canvas";
  const BUCKET_CONDITION =
    'expression=resource.name.startsWith("projects/_/buckets/contoso-dev-dev-"),title=Radius buckets contoso-dev-dev';

  it("lets the deploys into the cluster and the pods into GCP, and records every grant", async () => {
    const { gcloud, kubectl, service, steps } = access();
    const result = await service.setup(gkeRequest, readRepository);
    expect(result).toMatchObject({ ok: true, gkeRbacUser: PRINCIPAL });
    expect(gcloud.calls.find((args) => args[0] === "services")).toContain(
      "container.googleapis.com"
    );
    expect([...gcloud.bindings].sort()).toEqual(
      [
        `${PRINCIPAL} roles/storage.admin`,
        `${PRINCIPAL} roles/pubsub.editor`,
        `${PRINCIPAL} roles/container.clusterViewer`,
        `${PODS} roles/storage.objectUser if ${BUCKET_CONDITION}`,
        `${PODS} roles/pubsub.publisher`,
        `${PODS} roles/pubsub.subscriber`
      ].sort()
    );
    expect(kubectl?.accesses).toEqual([
      { server: "https://34.1.2.3", ca: "Q0E=", token: "developer-token" }
    ]);
    const name = [...(kubectl?.bindings.keys() ?? [])];
    expect(name).toEqual([
      expect.stringMatching(/^radius-deploy-987-[0-9a-f]{8}$/)
    ]);
    expect(kubectl?.bindings.get(name[0] ?? "")).toMatchObject({
      roleRef: { name: "cluster-admin" },
      subjects: [{ kind: "User", name: PRINCIPAL }]
    });
    const record = recorded(result);
    expect(record.gkeBinding).toEqual({
      location: "us-central1",
      cluster: "demo",
      name: name[0]
    });
    expect(record.projectBindings).toHaveLength(6);
    expect(steps.join("\n")).toContain("cluster-admin on GKE cluster demo");
    expect(steps.join("\n")).toContain("Pods in namespace gcp-canvas");
  });

  it("keeps a matching binding and replaces one Radius's name points elsewhere", async () => {
    const { kubectl, service } = access();
    await service.setup(gkeRequest, readRepository);
    const name = [...(kubectl?.bindings.keys() ?? [])][0] ?? "";
    await service.setup(gkeRequest, readRepository);
    expect(kubectl?.calls.filter((args) => args[0] === "create")).toHaveLength(
      1
    );
    kubectl?.bindings.set(name, {
      roleRef: { name: "cluster-admin" },
      subjects: [{ kind: "User", name: "someone-else" }]
    });
    await service.setup(gkeRequest, readRepository);
    expect(kubectl?.bindings.get(name)).toMatchObject({
      subjects: [{ name: PRINCIPAL }]
    });
  });

  it.each([
    ["a cluster that isn't there", { cluster: null }, "gke-cluster-not-found"],
    [
      "a cluster still being created",
      { cluster: { status: "PROVISIONING" } },
      "gke-cluster-not-ready"
    ],
    [
      "a cluster without Workload Identity",
      {
        cluster: {
          status: "RUNNING",
          endpoint: "34.1.2.3",
          masterAuth: { clusterCaCertificate: "Q0E=" }
        }
      },
      "gke-workload-identity-off"
    ],
    [
      "a cluster GitHub can't reach",
      {
        cluster: {
          status: "RUNNING",
          endpoint: "10.0.0.2",
          controlPlaneEndpointsConfig: {
            ipEndpointsConfig: { enablePublicEndpoint: false }
          },
          workloadIdentityConfig: { workloadPool: "contoso-dev.svc.id.goog" }
        }
      },
      "gke-cluster-unreachable"
    ],
    ["no gcloud access token", { token: "" }, "gke-cluster-unreachable"]
  ])("refuses %s before changing the cluster", async (_label, state, code) => {
    const gcloud = Object.assign(new FakeGcloud(), state);
    const { kubectl, service } = access(false, gcloud);
    expect(await service.setup(gkeRequest, readRepository)).toMatchObject({
      ok: false,
      code
    });
    expect(kubectl?.calls).toEqual([]);
    expect(
      [...gcloud.bindings].some((key) => key.includes("clusterViewer"))
    ).toBe(false);
  });

  it("names the fix when Workload Identity is off", async () => {
    const gcloud = Object.assign(new FakeGcloud(), {
      cluster: { status: "RUNNING", workloadIdentityConfig: {} }
    });
    const { service } = access(false, gcloud);
    expect(await service.setup(gkeRequest, readRepository)).toMatchObject({
      error: expect.stringContaining("--workload-pool=contoso-dev.svc.id.goog")
    });
  });

  it("stops when the cluster can't be read", async () => {
    const gcloud = new FakeGcloud();
    gcloud.failOn = /container clusters describe/;
    const { service } = access(false, gcloud);
    expect(await service.setup(gkeRequest, readRepository)).toMatchObject({
      ok: false,
      code: "gke-cluster-unreadable"
    });
  });

  it.each([
    [/get clusterrolebinding/, "Could not read ClusterRoleBinding"],
    [/^create/, "Could not create ClusterRoleBinding"]
  ])("reports an RBAC failure (%s)", async (failOn, message) => {
    const kubectl = new FakeKubectl();
    kubectl.failOn = failOn;
    const { service } = access(false, new FakeGcloud(), kubectl);
    expect(await service.setup(gkeRequest, readRepository)).toMatchObject({
      ok: false,
      code: "gke-rbac-failed",
      error: expect.stringContaining(message)
    });
  });

  it("reports a binding it can't replace", async () => {
    const kubectl = new FakeKubectl();
    const { service } = access(false, new FakeGcloud(), kubectl);
    await service.setup(gkeRequest, readRepository);
    const name = [...kubectl.bindings.keys()][0] ?? "";
    kubectl.bindings.set(name, { roleRef: { name: "view" }, subjects: [] });
    kubectl.failOn = /^delete/;
    expect(await service.setup(gkeRequest, readRepository)).toMatchObject({
      code: "gke-rbac-failed",
      error: expect.stringContaining("Could not replace ClusterRoleBinding")
    });
  });

  it("refuses GKE without kubectl in this build", async () => {
    const { service } = access(false, new FakeGcloud(), null);
    expect(await service.setup(gkeRequest, readRepository)).toMatchObject({
      code: "gke-unsupported"
    });
  });

  it.each([
    [{ gkeCluster: "Demo" }],
    [{ gkeLocation: "us" }],
    [{ namespace: undefined }],
    [{ namespace: "Bad_NS" }],
    [{ gkeLocation: "europe-west1" }]
  ])("refuses GKE input %j before any gcloud call", async (change) => {
    const { gcloud, service } = access();
    expect(
      await service.setup({ ...gkeRequest, ...change }, readRepository)
    ).toMatchObject({ ok: false, code: "invalid-gcp-operation-input" });
    expect(gcloud.calls).toEqual([]);
  });

  it("reports a failed app grant", async () => {
    const gcloud = new FakeGcloud();
    gcloud.failOn = /roles\/pubsub.publisher/;
    const { service } = access(false, gcloud);
    expect(await service.setup(gkeRequest, readRepository)).toMatchObject({
      code: "gcp-iam-failed",
      error: expect.stringContaining("the app's pods in namespace gcp-canvas")
    });
  });

  it("names the stand-in cluster in fake mode and grants nothing", async () => {
    const { gcloud, kubectl, service, steps } = access(true);
    expect(await service.setup(gkeRequest, readRepository)).toMatchObject({
      ok: true,
      gcpAccess: "",
      gkeRbacUser: ""
    });
    expect(steps[0]).toContain("stands in for GKE cluster demo");
    expect(gcloud.calls).toEqual([]);
    expect(kubectl?.calls).toEqual([]);
  });

  it("removes the cluster binding and every recorded grant", async () => {
    const { gcloud, kubectl, service } = access();
    const record = recorded(await service.setup(gkeRequest, readRepository));
    const result = await service.removeGrants({
      projectId: "contoso-dev",
      record
    });
    expect(result).toMatchObject({ ok: true });
    expect(result.ok && result.lines[0]).toMatch(
      /^Removed ClusterRoleBinding radius-deploy-987-[0-9a-f]{8} from GKE cluster demo\.$/
    );
    expect(kubectl?.bindings.size).toBe(0);
    expect(gcloud.bindings.size).toBe(0);
  });

  it("treats a deleted cluster as having no binding to remove", async () => {
    const { gcloud, kubectl, service } = access();
    const record = recorded(await service.setup(gkeRequest, readRepository));
    gcloud.cluster = null;
    const result = await service.removeGrants({
      projectId: "contoso-dev",
      record
    });
    expect(result.ok && result.lines[0]).toContain("is gone");
    expect(kubectl?.calls.filter((args) => args[0] === "delete")).toEqual([]);
    expect(gcloud.bindings.size).toBe(0);
  });

  it.each([
    [
      "the cluster can't be read",
      "describe",
      "Could not read GKE cluster demo"
    ],
    [
      "the binding can't be deleted",
      "kubectl",
      "Could not delete ClusterRoleBinding"
    ],
    ["no token", "token", "could not print an access token"],
    ["no kubectl", "nokubectl", "can't remove access from GKE clusters"]
  ])("keeps the IAM grants when %s", async (_label, fault, message) => {
    const gcloud = new FakeGcloud();
    const kubectl = new FakeKubectl();
    const record = recorded(
      await access(false, gcloud, kubectl).service.setup(
        gkeRequest,
        readRepository
      )
    );
    if (fault === "describe") gcloud.failOn = /container clusters describe/;
    if (fault === "kubectl") kubectl.failOn = /^delete/;
    if (fault === "token") gcloud.token = "";
    const { service } = access(
      false,
      gcloud,
      fault === "nokubectl" ? null : kubectl
    );
    expect(
      await service.removeGrants({ projectId: "contoso-dev", record })
    ).toMatchObject({ ok: false, error: expect.stringContaining(message) });
    expect(gcloud.bindings.size).toBe(6);
  });
});
