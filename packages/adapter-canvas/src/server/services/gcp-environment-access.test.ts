import { describe, expect, it } from "vitest";
import {
  createGcpEnvironmentAccess,
  type GcloudResult
} from "./gcp-environment-access.js";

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
      /^projects (add|remove)-iam-policy-binding contoso-dev --member=(\S+) --role=(\S+)/.exec(
        command
      );
    if (binding) {
      const key = `${binding[2]} ${binding[3]}`;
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

function access(fake = false, gcloud = new FakeGcloud()) {
  const steps: string[] = [];
  return {
    gcloud,
    steps,
    service: createGcpEnvironmentAccess({
      fake,
      runGcloud: gcloud.run,
      report: (message) => steps.push(message)
    })
  };
}

describe("GCP environment access", () => {
  it("creates the pool and provider and grants the environment's deploys", async () => {
    const { gcloud, service, steps } = access();
    expect(await service.setup(request, readRepository)).toEqual({
      ok: true,
      workloadIdentityProvider: PROVIDER,
      bucketPrefix: "contoso-dev-dev",
      fake: false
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
      fake: true
    });
    expect(gcloud.calls).toEqual([]);
    expect(steps[0]).toContain("fake");
    expect(
      await service.removeGrants({
        projectId: "contoso-dev",
        projectNumber: "123456789012",
        repoId: 987,
        environment: "dev"
      })
    ).toEqual({ ok: true });
    expect(gcloud.calls).toEqual([]);
  });

  it("removes only the environment's grants, and treats missing ones as removed", async () => {
    const { gcloud, service } = access();
    await service.setup(request, readRepository);
    await service.setup({ ...request, environment: "prod" }, readRepository);
    const target = {
      projectId: "contoso-dev",
      projectNumber: "123456789012",
      repoId: 987,
      environment: "dev"
    };
    expect(await service.removeGrants(target)).toEqual({ ok: true });
    expect(
      [...gcloud.bindings].every((key) => key.includes("gh:987:prod"))
    ).toBe(true);
    expect(await service.removeGrants(target)).toEqual({ ok: true });
    expect(gcloud.pool).toBe("ACTIVE");
    gcloud.failOn = /remove-iam-policy-binding/;
    expect(
      await service.removeGrants({ ...target, environment: "prod" })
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
