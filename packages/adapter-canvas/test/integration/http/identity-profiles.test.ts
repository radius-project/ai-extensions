import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createCanvasServer } from "../../../src/server/create-canvas-server.js";
import { createRequestHandler } from "../../../src/server/create-request-handler.js";
import { createIdentityProfilesRoutes } from "../../../src/server/routes/identity-profiles.js";
import { createTestRouteTable } from "../../support/server/route-table.js";
import type { CanvasServerContainer } from "../../../src/server/create-canvas-server.js";
import type { GitHubIdentity } from "../../../src/gh.js";
import type { CredentialProfile } from "../../../src/shared.js";
import { GCP_OFF, type GcpSwitch } from "../../../src/gcp-switch.js";

let container: CanvasServerContainer | undefined;

afterEach(async () => {
  await container?.stopAll();
  container = undefined;
});

interface Harness {
  awsAccountId: string;
  gcpProjectNumber: string;
  profiles: Map<string, CredentialProfile[]>;
  calls: string[];
  login: string;
  preflight: string | Error;
  validSlugs: string[];
  identityThrows?: Error;
  identityOverrides?: Partial<GitHubIdentity>;
}

function identityFor(login: string): GitHubIdentity {
  return {
    actingLogin: login,
    displayLogin: `display-${login}`,
    mismatch: false,
    actingHasWorkflow: true,
    actingHasPackages: false,
    packagesLogin: "octo",
    packagesHasWrite: false,
    packagesCredentialSource: "keyring",
    reason: `reason-${login}`,
    accounts: []
  };
}

function start(gcp: GcpSwitch = GCP_OFF): Harness {
  const harness: Harness = {
    awsAccountId: "123456789012",
    gcpProjectNumber: "123456789012",
    profiles: new Map(),
    calls: [],
    login: "initial-login",
    preflight: "",
    validSlugs: []
  };

  const routes = createTestRouteTable(
    createIdentityProfilesRoutes({
      runAws: async (args) => {
        harness.calls.push(`aws(${args.join(" ")})`);
        if (args.join(" ") === "--version")
          return { code: 0, stdout: "aws-cli/2.39.0", stderr: "" };
        expect(args).toEqual([
          "sts",
          "get-caller-identity",
          "--output",
          "json",
          "--region",
          "us-east-2"
        ]);
        return {
          code: 0,
          stdout: JSON.stringify({ Account: harness.awsAccountId }),
          stderr: ""
        };
      },
      runGcloud: async (args) => {
        harness.calls.push(`gcloud(${args.join(" ")})`);
        if (args[0] === "config")
          return { code: 0, stdout: "dev@contoso.com\n", stderr: "" };
        expect(args).toEqual([
          "projects",
          "describe",
          "contoso-dev",
          "--format=json",
          "--quiet"
        ]);
        return {
          code: 0,
          stdout: JSON.stringify({ projectNumber: harness.gcpProjectNumber }),
          stderr: ""
        };
      },
      gcp,
      listCredentialProfiles: (repo) => {
        harness.calls.push(`list(${repo})`);
        return harness.profiles.get(repo) ?? [];
      },
      saveCredentialProfile: (repo, profile) => {
        harness.calls.push(`save(${repo})`);
        const saved: CredentialProfile = {
          name: String(profile.name || "").trim(),
          status: "verified",
          ...(profile.provider === "gcp" ?
            {
              provider: "gcp",
              projectId: profile.projectId,
              projectNumber: profile.projectNumber,
              region: profile.region,
              user: profile.user
            }
          : {})
        };
        harness.profiles.set(repo, [
          ...(harness.profiles.get(repo) ?? []),
          saved
        ]);
        return saved;
      },
      deleteCredentialProfile: (repo, name) => {
        harness.calls.push(`delete(${repo},${name})`);
        const list = harness.profiles.get(repo) ?? [];
        const next = list.filter((p) => p.name !== name);
        harness.profiles.set(repo, next);
        return next.length !== list.length;
      },
      getGitHubIdentity: () => {
        harness.calls.push(`identity->${harness.login}`);
        if (harness.identityThrows) {
          return Promise.reject(harness.identityThrows);
        }
        return Promise.resolve({
          ...identityFor(harness.login),
          ...(harness.identityOverrides ?? {})
        });
      },
      resetGhIdentityCache: () => {
        harness.calls.push("reset");
      },
      prepareGitHubAccount: async ({ login }) => ({
        readiness: {
          ready: true,
          login,
          credentialSource: "keyring",
          summary: "Ready to configure deployments",
          checks: {
            repository: { state: "ready", detail: "ready" },
            workflow: { state: "ready", detail: "ready" },
            environment: { state: "ready", detail: "ready" },
            packages: { state: "ready", detail: "ready" },
            identity: { state: "ready", detail: "ready" }
          },
          repair: null,
          repairRemediation: null,
          restoration: null
        },
        selectionHandle: "selection-handle",
        expiresAt: 1
      }),
      preflightRepoAdmin: (repo) => {
        harness.calls.push(`preflight(${repo})`);
        if (harness.preflight instanceof Error) {
          return Promise.reject(harness.preflight);
        }
        return Promise.resolve(harness.preflight);
      },
      isValidRepoSlug: (value) => harness.validSlugs.includes(String(value)),
      errorMessage: (error) =>
        error instanceof Error ? error.message : String(error)
    })
  );

  container = createCanvasServer({
    createHttpServer: (handler) => createServer(handler),
    createRequestHandler: ({ instanceId, instances, markActivity }) =>
      createRequestHandler({
        instanceId,
        instances,
        routes,
        markActivity,
        validateBrowserMutation: () => true,
        handleUnmatchedRequest: (_request, response) => {
          response.writeHead(404);
          response.end("unmatched");
        }
      }),
    createState: () => ({}),
    defaultPage: "graph",
    now: () => Date.now(),
    preferredPort: async () => 0,
    prepareIdentity: () => {}
  });

  return harness;
}

function post(baseUrl: string, path: string, body: string): Promise<Response> {
  return fetch(`${baseUrl}${path}`, { method: "POST", body });
}

describe("identity-profiles real-loopback HIT (RF-02)", () => {
  it("rechecks the AWS account before saving, ignoring client verification claims", async () => {
    const harness = start();
    const entry = await container!.getOrCreate("panel-a");
    const body = JSON.stringify({
      repo: "octo/app",
      name: "aws",
      provider: "aws",
      status: "verified",
      accountId: "999988887777",
      region: "us-east-2"
    });
    const mismatch = await post(
      entry.baseUrl,
      "/api/save-credential-profile",
      body
    );
    expect(mismatch.status).toBe(400);
    expect(await mismatch.json()).toMatchObject({
      code: "aws-account-mismatch"
    });
    expect(harness.profiles.size).toBe(0);
    expect(harness.calls).not.toContain("save(octo/app)");

    harness.awsAccountId = "999988887777";
    const saved = await post(
      entry.baseUrl,
      "/api/save-credential-profile",
      body
    );
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ success: true });
    expect(harness.profiles.get("octo/app")).toHaveLength(1);
  });

  it.each([{ accountId: 123 }, { region: 42 }, { accountId: "" }])(
    "rejects invalid AWS profile fields before storage: %j",
    async (invalid) => {
      const harness = start();
      const entry = await container!.getOrCreate("panel-a");
      const response = await post(
        entry.baseUrl,
        "/api/save-credential-profile",
        JSON.stringify({
          repo: "octo/app",
          name: "aws",
          provider: "aws",
          accountId: "123456789012",
          region: "us-east-2",
          ...invalid
        })
      );
      expect(response.status).toBe(400);
      expect(harness.calls).toEqual([]);
      expect(harness.profiles.size).toBe(0);
    }
  );

  describe("GCP profiles", () => {
    const gcpProfile = {
      repo: "octo/app",
      name: "gcp",
      provider: "gcp",
      projectId: "contoso-dev",
      projectNumber: "123456789012",
      region: "us-central1"
    };

    it("rechecks the project number with gcloud before saving", async () => {
      const harness = start({ enabled: true, fake: false });
      const entry = await container!.getOrCreate("panel-a");
      harness.gcpProjectNumber = "999999999999";
      const verify = await post(
        entry.baseUrl,
        "/api/verify-gcp-login",
        JSON.stringify(gcpProfile)
      );
      expect(verify.status).toBe(200);
      expect(await verify.json()).toMatchObject({
        code: "gcp-project-mismatch"
      });
      const refused = await post(
        entry.baseUrl,
        "/api/save-credential-profile",
        JSON.stringify(gcpProfile)
      );
      expect(refused.status).toBe(400);
      expect(harness.profiles.size).toBe(0);

      harness.gcpProjectNumber = "123456789012";
      expect(
        await (
          await post(
            entry.baseUrl,
            "/api/verify-gcp-login",
            JSON.stringify(gcpProfile)
          )
        ).json()
      ).toEqual({
        success: true,
        user: "dev@contoso.com",
        projectId: "contoso-dev",
        projectNumber: "123456789012",
        region: "us-central1"
      });
      const saved = await post(
        entry.baseUrl,
        "/api/save-credential-profile",
        JSON.stringify({ ...gcpProfile, user: "claimed" })
      );
      expect(saved.status).toBe(200);
      expect(harness.profiles.get("octo/app")).toEqual([
        {
          name: "gcp",
          status: "verified",
          provider: "gcp",
          projectId: "contoso-dev",
          projectNumber: "123456789012",
          region: "us-central1",
          user: "dev@contoso.com"
        }
      ]);
    });

    it("checks only the shape in fake mode, without gcloud", async () => {
      const harness = start({ enabled: true, fake: true });
      const entry = await container!.getOrCreate("panel-a");
      const saved = await post(
        entry.baseUrl,
        "/api/save-credential-profile",
        JSON.stringify(gcpProfile)
      );
      expect(saved.status).toBe(200);
      expect(harness.calls.some((call) => call.startsWith("gcloud"))).toBe(
        false
      );
      expect(harness.profiles.get("octo/app")?.[0]).toMatchObject({
        user: "GCP fake"
      });
    });

    it.each([
      [{ projectId: "Contoso" }, "gcp-input-invalid"],
      [{ projectNumber: "abc" }, "gcp-input-invalid"],
      [{ region: "us" }, "gcp-input-invalid"]
    ])("refuses %j before gcloud or storage", async (invalid, code) => {
      const harness = start({ enabled: true, fake: false });
      const entry = await container!.getOrCreate("panel-a");
      const verify = await post(
        entry.baseUrl,
        "/api/verify-gcp-login",
        JSON.stringify({ ...gcpProfile, ...invalid })
      );
      expect(await verify.json()).toMatchObject({ code });
      const saved = await post(
        entry.baseUrl,
        "/api/save-credential-profile",
        JSON.stringify({ ...gcpProfile, ...invalid })
      );
      expect(saved.status).toBe(400);
      expect(harness.calls).toEqual([]);
    });

    it("refuses GCP while the switch is off, and a body that isn't an object", async () => {
      const harness = start();
      const entry = await container!.getOrCreate("panel-a");
      const verify = await post(
        entry.baseUrl,
        "/api/verify-gcp-login",
        JSON.stringify(gcpProfile)
      );
      expect(verify.status).toBe(400);
      expect(await verify.json()).toMatchObject({
        code: "provider-unsupported"
      });
      const saved = await post(
        entry.baseUrl,
        "/api/save-credential-profile",
        JSON.stringify(gcpProfile)
      );
      expect(saved.status).toBe(400);
      const malformed = await post(
        entry.baseUrl,
        "/api/verify-gcp-login",
        "[1]"
      );
      expect(malformed.status).toBe(400);
      expect(harness.calls).toEqual([]);
    });
  });

  it("round-trips a credential profile over a real socket", async () => {
    start();
    const entry = await container!.getOrCreate("panel-a");

    const empty = await fetch(
      `${entry.baseUrl}/api/credential-profiles?repo=octo/app`
    );
    expect(empty.status).toBe(200);
    expect(empty.headers.get("content-type")).toBe("application/json");
    expect(await empty.text()).toBe('{"profiles":[]}');

    const saved = await post(
      entry.baseUrl,
      "/api/save-credential-profile",
      '{"repo":"octo/app","name":"prod","provider":"azure"}'
    );
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({
      success: true,
      profile: { name: "prod", status: "verified" }
    });

    const listed = await fetch(
      `${entry.baseUrl}/api/credential-profiles?repo=octo/app`
    );
    expect(await listed.json()).toEqual({
      profiles: [{ name: "prod", status: "verified" }]
    });

    // A different repo never sees the profile.
    const other = await fetch(
      `${entry.baseUrl}/api/credential-profiles?repo=octo/site`
    );
    expect(await other.text()).toBe('{"profiles":[]}');

    const removed = await post(
      entry.baseUrl,
      "/api/delete-credential-profile",
      '{"repo":"octo/app","name":"prod"}'
    );
    expect(removed.status).toBe(200);
    expect(await removed.text()).toBe('{"success":true,"removed":true}');
  });

  it("answers a missing repo with an empty list and no store call", async () => {
    const harness = start();
    const entry = await container!.getOrCreate("panel-a");

    const response = await fetch(`${entry.baseUrl}/api/credential-profiles`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"profiles":[]}');
    expect(harness.calls).toEqual([]);

    // Only GET is declared, so POST reaches unmatched routing.
    const posted = await post(entry.baseUrl, "/api/credential-profiles", "");
    expect(posted.status).toBe(404);
  });

  it("keeps save validating and delete unvalidated on the wire", async () => {
    const harness = start();
    const entry = await container!.getOrCreate("panel-a");

    const rejected = await post(
      entry.baseUrl,
      "/api/save-credential-profile",
      "{}"
    );
    expect(rejected.status).toBe(400);
    expect(rejected.headers.get("content-type")).toBe("application/json");
    expect(await rejected.text()).toBe(
      '{"error":"repo and name are required."}'
    );

    // The same empty body is a 200 for delete, and it reaches the store.
    const deleted = await post(
      entry.baseUrl,
      "/api/delete-credential-profile",
      ""
    );
    expect(deleted.status).toBe(200);
    expect(await deleted.text()).toBe('{"success":true,"removed":false}');
    expect(harness.calls).toEqual(["delete(,)"]);

    const malformed = await post(
      entry.baseUrl,
      "/api/delete-credential-profile",
      "not json"
    );
    expect(malformed.status).toBe(400);
    expect(malformed.headers.get("content-type")).toBe("application/json");
  });

  it("serves the identity, folds in the preflight, and refreshes on demand", async () => {
    const harness = start();
    harness.validSlugs = ["octo/app"];
    harness.preflight = "write, not admin";
    const entry = await container!.getOrCreate("panel-a");

    const plain = await fetch(`${entry.baseUrl}/api/github-identity`);
    expect(plain.status).toBe(200);
    expect(plain.headers.get("content-type")).toBe("application/json");
    expect(await plain.json()).toEqual(identityFor("initial-login"));

    harness.calls.length = 0;
    const withRepo = await fetch(
      `${entry.baseUrl}/api/github-identity?repo=octo/app&fresh=1`
    );
    expect((await withRepo.json()) as GitHubIdentity).toHaveProperty(
      "repoAccess",
      "write, not admin"
    );
    // Cache reset precedes the read, and the preflight follows it.
    expect(harness.calls).toEqual([
      "reset",
      "identity->initial-login",
      "preflight(octo/app)"
    ]);

    // An invalid slug silently skips the preflight and still renders.
    harness.calls.length = 0;
    const invalid = await fetch(
      `${entry.baseUrl}/api/github-identity?repo=not-a-slug`
    );
    expect(invalid.status).toBe(200);
    expect(harness.calls).toEqual(["identity->initial-login"]);
  });

  it("serves the resolved packages credential and an unresolved account selection verbatim", async () => {
    // The dialog decides what guidance to show from these fields, so the route
    // must pass through the resolved credential source so the dialog can give
    // guidance that applies to the credential that will actually publish.
    const harness = start();
    harness.identityOverrides = {
      packagesLogin: "tokuser",
      packagesCredentialSource: "injected-token",
      packagesHasWrite: false,
      reason: "token-has-workflow"
    };
    const entry = await container!.getOrCreate("panel-a");

    const response = await fetch(`${entry.baseUrl}/api/github-identity`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      packagesCredentialSource: "injected-token",
      packagesHasWrite: false,
      reason: "token-has-workflow"
    });
  });

  it("answers a failed identity resolution with 200 and an empty account list", async () => {
    const harness = start();
    harness.identityThrows = new Error("gh unavailable");
    const entry = await container!.getOrCreate("panel-a");

    const response = await fetch(`${entry.baseUrl}/api/github-identity`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.text()).toBe(
      '{"error":"gh unavailable","accounts":[]}'
    );
  });

  it("returns selected-account readiness and rejects invalid input", async () => {
    const harness = start();
    harness.validSlugs = ["octo/app"];
    const entry = await container!.getOrCreate("panel-a");

    const switched = await post(
      entry.baseUrl,
      "/api/github-account",
      '{"login":"  octocat  ","repo":"octo/app","environment":"dev"}'
    );
    expect(switched.status).toBe(200);
    expect(await switched.json()).toMatchObject({
      success: true,
      selectionHandle: "selection-handle",
      readiness: { ready: true, login: "octocat" }
    });

    const failed = await post(
      entry.baseUrl,
      "/api/github-account",
      '{"login":"ghost","repo":"not-a-repo"}'
    );
    expect(failed.status).toBe(400);
    expect(failed.headers.get("content-type")).toBe("application/json");
    expect(await failed.text()).toBe(
      '{"error":"A GitHub login, environment, and valid repository are required."}'
    );

    const malformed = await post(
      entry.baseUrl,
      "/api/github-account",
      "not json"
    );
    expect(malformed.status).toBe(400);
  });
});
