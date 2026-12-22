import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGitHubTrustPolicy } from "@radius-project/core";
import {
  createDeploymentObservationBindings,
  createRadiusEnvironmentWorkflowDeletion
} from "@radius-project/adapter-shared";
import { createCanvasServer } from "../../../src/server/create-canvas-server.js";
import { createRequestHandler } from "../../../src/server/create-request-handler.js";
import { validateBrowserMutationRequest } from "../../../src/server/browser-mutation.js";
import { createEnvironmentsRoutes } from "../../../src/server/routes/environments.js";
import { createEnvironmentListingCache } from "../../../src/server/services/environment-listing-cache.js";
import {
  deleteGitHubEnvironmentIdempotent,
  githubEnvironmentStaysListed
} from "../../../src/server/services/github-environment.js";
import {
  runEnvironmentDeletion,
  type DeletionOperation
} from "../../../src/server/services/environment-deletion.js";
import { createAwsEnvironmentAccess } from "../../../src/server/services/aws-environment-access.js";
import { awsEnvironmentPolicyName } from "../../../src/aws-deploy-role-name.js";
import { createEnvironmentTargetReader } from "../../../src/server/services/environment-target.js";
import { cleanupGitHubEnvironmentArtifact } from "../../../src/runtime/environment-setup-effects.js";
import { resolveEnvironmentDeployment } from "../../../src/server/services/deployment-resolver.js";
import { redactGhCredentials } from "../../../src/gh.js";
import type { GitHubJsonPayload } from "../../../src/azure-oidc.js";
import {
  buildDeleteStages,
  createOperation,
  recordGitHubEnvironment,
  toClientView,
  STAGE_DELETE_RADIUS_ENV,
  STAGE_DELETE_CREDENTIAL,
  STAGE_DELETE_GITHUB_ENV,
  STAGE_DELETE_STATE_PACKAGE,
  STAGE_DELETE_AWS_ROLE_ACCESS,
  STAGE_REVIEW_APP_REGISTRATION
} from "../../../src/operations.js";
import { createTestRouteTable } from "../../support/server/route-table.js";
import { createTestMutationClaims } from "../../support/server/mutation-claims.js";
import { holdMutationDuringEnvironmentDeletion } from "../../../src/server/services/environment-deletion-mutation.js";
import type { CanvasServerContainer } from "../../../src/server/create-canvas-server.js";
import type { EnvironmentsDependencies } from "../../../src/server/routes/environments.js";
import type { DeleteOperationRecord } from "../../../src/server/routes/environments-types.js";
import type { EnvironmentListingCache } from "../../../src/server/services/environment-listing-cache.js";

// The environment picker reads a repo-scoped, short-TTL cached listing. A
// rollback deletes the GitHub environment behind that listing outside the
// request that will serve it next, so the deleting pass has to invalidate the
// cache — otherwise the picker keeps answering with the rolled-back
// environment, still carrying the status its last verify run left behind.
//
// These cases drive the real listing route over loopback HTTP against the real
// cache the composition root owns, and remove the environment through the real
// rollback cleanup pass and the real delete route, wired the way
// `src/server.ts` wires them.

const REPO = "octo/app";
const TTL_MS = 15000;
const BROWSER_NONCE = "environment-page-nonce";

// The headers the environment page sends with a mutation: the same-origin proof
// and the page's nonce, which the delete route requires.
function browserHeaders(baseUrl: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Origin: new URL(baseUrl).origin,
    "Sec-Fetch-Site": "same-origin",
    "X-Radius-Mutation-Nonce": BROWSER_NONCE
  };
}

interface CliScript {
  [apiPath: string]: { error?: Error; stdout?: string; stderr?: string };
}

let container: CanvasServerContainer | undefined;

afterEach(async () => {
  await container?.stopAll();
  container = undefined;
});

/** The listing calls the route makes for a single managed `dev` environment. */
function listingScript(
  environments: string,
  variables = "RADIUS_MANAGED\ttrue\nAZURE_CLIENT_ID\tabc"
): CliScript {
  return {
    ["/repos/octo/app/actions/workflows/radius-verify-credentials.yml/runs?per_page=100"]:
      { stdout: "42\tcompleted\tsuccess" },
    ["/repos/octo/app/environments?per_page=100"]: { stdout: environments },
    ["/repos/octo/app/environments/dev/variables?per_page=100"]: {
      stdout: variables
    },
    ["/repos/octo/app/deployments?environment=dev&per_page=10"]: {
      stdout: "100"
    },
    ["/repos/octo/app/deployments/100/statuses?per_page=1"]: {
      stdout: "https://github.com/octo/app/actions/runs/42"
    }
  };
}

function configs(body: unknown): Array<Record<string, string> | undefined> {
  const environments = (
    body as { environments?: Array<{ config?: Record<string, string> }> }
  ).environments;
  return (environments ?? []).map((environment) => environment.config);
}

interface ListResult {
  status: number;
  cacheControl: string | null;
  contentType: string | null;
  rawBody: string;
  body: unknown;
}

/**
 * A `gh` call held open at one API path, so a listing can be observed
 * mid-assembly: `reached` settles once the listing has got that far, and
 * `release` lets it finish.
 */
interface HeldCall {
  reached: Promise<void>;
  release(): void;
}

interface Harness {
  /** The production listing cache this server was composed with. */
  cache: EnvironmentListingCache;
  commands: string[][];
  baseUrl: string;
  setScript(script: CliScript): void;
  holdPath(path: string): HeldCall;
  invalidate(repo: string): void;
  list(): Promise<ListResult>;
  deleteEnvironment(
    environment: string
  ): Promise<{ status: number; body: unknown }>;
}

async function start(
  initialScript: CliScript,
  extraDependencies: Partial<EnvironmentsDependencies> = {}
): Promise<Harness> {
  // The real cache the composition root owns, wired exactly as `src/server.ts`
  // wires it, so the eviction and generation behavior under test is production
  // behavior rather than a restatement of it.
  const cache = createEnvironmentListingCache();
  const held = new Map<string, { gate: Promise<void>; markReached(): void }>();
  const commands: string[][] = [];
  let script = initialScript;
  const dependencies: Partial<EnvironmentsDependencies> = {
    errorMessage: (error) =>
      error instanceof Error ? error.message : String(error),
    redactDiagnostic: (value) => redactGhCredentials(value, {}),
    repoMatchesWorkspace: () => false,
    readInstanceEntry: () => undefined,
    resolveRepoAppName: async () => "store",
    // No application is deployed to the environment, so the delete route's
    // fail-closed guard passes and the deletion itself is what is observed.
    resolveEnvDeployment: async () => null,
    activeDeleteEnvironment: () => "",
    activeDeleteOperation: () => null,
    reserveMutation: createTestMutationClaims().reserveDeploymentMutation,
    runCommand: async (command, args) => {
      commands.push([command, ...args]);
      return "";
    },
    cliExec: (_command, args, _options, callback) => {
      const path = args.find((arg) => arg.startsWith("/repos/")) ?? "";
      const answer = (): void => {
        const scripted = script[path];
        if (!scripted) {
          callback(new Error(`unscripted cliExec path: ${path}`), "", "");
          return;
        }
        callback(
          scripted.error ?? null,
          scripted.stdout ?? "",
          scripted.stderr ?? ""
        );
      };
      const gate = held.get(path);
      if (!gate) {
        answer();
        return;
      }
      gate.markReached();
      void gate.gate.then(answer);
    },
    envListCacheGet: (repo) => cache.get(repo),
    envListCacheSet: (repo, entry) => {
      cache.set(repo, entry);
    },
    envListCacheDelete: (repo) => {
      cache.invalidate(repo);
    },
    envListCacheGeneration: (repo) => cache.generation(repo),
    envListTtlMs: TTL_MS,
    // A frozen clock keeps the TTL from expiring on its own, so a listing that
    // refreshes proves invalidation rather than the passage of time.
    now: () => 0,
    kickoffWorkflowSync: () => {},
    ...extraDependencies
  };
  const routes = createTestRouteTable(
    createEnvironmentsRoutes(dependencies as EnvironmentsDependencies)
  );
  container = createCanvasServer({
    createHttpServer: (handler) => createServer(handler),
    createRequestHandler: ({ instanceId, instances, markActivity }) =>
      createRequestHandler({
        instanceId,
        instances,
        routes,
        markActivity,
        validateBrowserMutation: (context) =>
          validateBrowserMutationRequest({
            request: context.request,
            baseUrl: instances.get(instanceId)?.baseUrl ?? "",
            nonce: BROWSER_NONCE
          }),
        handleUnmatchedRequest: (_request, response) => {
          response.writeHead(404);
          response.end("unmatched");
        }
      }),
    createState: () => ({}),
    defaultPage: "environment",
    now: () => Date.now(),
    preferredPort: async () => 0,
    prepareIdentity: () => {}
  });
  const entry = await container.getOrCreate("environments-rollback-cache");
  return {
    cache,
    commands,
    baseUrl: entry.baseUrl,
    setScript(next) {
      script = next;
    },
    holdPath(path) {
      let release = (): void => {};
      let markReached = (): void => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reached = new Promise<void>((resolve) => {
        markReached = resolve;
      });
      held.set(path, { gate, markReached });
      return {
        reached,
        release() {
          held.delete(path);
          release();
        }
      };
    },
    invalidate(repo) {
      cache.invalidate(repo);
    },
    async list() {
      const response = await fetch(
        `${entry.baseUrl}/api/list-environments?repo=${encodeURIComponent(
          REPO
        )}`
      );
      const rawBody = await response.text();
      return {
        status: response.status,
        cacheControl: response.headers.get("cache-control"),
        contentType: response.headers.get("content-type"),
        rawBody,
        body: JSON.parse(rawBody) as unknown
      };
    },
    async deleteEnvironment(environment) {
      const response = await fetch(`${entry.baseUrl}/api/delete-environment`, {
        method: "POST",
        headers: browserHeaders(entry.baseUrl),
        body: JSON.stringify({ repo: REPO, environment })
      });
      return { status: response.status, body: await response.json() };
    }
  };
}

function names(body: unknown): string[] {
  const environments = (body as { environments?: Array<{ name: string }> })
    .environments;
  return (environments ?? []).map((environment) => environment.name);
}

function statuses(body: unknown): string[] {
  const environments = (body as { environments?: Array<{ status: string }> })
    .environments;
  return (environments ?? []).map((environment) => environment.status);
}

describe("bounded verification history over HTTP", () => {
  it("only bypasses the selected verification run's terminal failure", async () => {
    const variables =
      "RADIUS_MANAGED\ttrue\nAZURE_CLIENT_ID\tabc\nRADIUS_VERIFICATION_BYPASSED\t42";
    const runs =
      "/repos/octo/app/actions/workflows/radius-verify-credentials.yml/runs?per_page=100";
    const deploymentStatus =
      "/repos/octo/app/deployments/100/statuses?per_page=1";
    const script = listingScript("7\tdev", variables);
    script[runs] = { stdout: "42\tcompleted\tfailure" };
    const harness = await start(script);
    expect(statuses((await harness.list()).body)).toEqual(["bypassed"]);

    script[runs] = { stdout: "43\tcompleted\tfailure\n42\tcompleted\tfailure" };
    script[deploymentStatus] = {
      stdout: "https://github.com/octo/app/actions/runs/43"
    };
    harness.invalidate(REPO);
    expect(statuses((await harness.list()).body)).toEqual(["failed"]);
  });

  it("reads an older verification by id, rejects partial failure, and recovers on a fresh listing", async () => {
    const script = listingScript("7\tdev");
    const runPath =
      "/repos/octo/app/actions/workflows/radius-verify-credentials.yml/runs?per_page=100";
    const firstPage = Array.from(
      { length: 100 },
      (_, index) => `${200 - index}\tcompleted\tsuccess`
    ).join("\n");
    const runDetail = JSON.stringify({
      path: ".github/workflows/radius-verify-credentials.yml",
      status: "completed",
      conclusion: "success"
    });
    let failLookup = true;
    const runCalls: string[][] = [];
    const statusCalls: string[][] = [];
    const harness = await start(script, {
      cliExec: (_command, args, _options, callback) => {
        const path = args.find((arg) => arg.startsWith("/repos/")) ?? "";
        if (path === runPath) {
          runCalls.push(args);
          callback(null, firstPage, "");
          return;
        }
        if (path === "/repos/octo/app/actions/runs/42") {
          runCalls.push(args);
          if (failLookup) {
            callback(
              new Error("run lookup failed"),
              runDetail,
              "HTTP 403: API rate limit exceeded"
            );
          } else {
            callback(null, runDetail, "");
          }
          return;
        }
        if (path.includes("/statuses?")) statusCalls.push(args);
        const answer = script[path];
        if (!answer) throw new Error(`Unexpected API path: ${path}`);
        callback(
          answer.error ?? null,
          answer.stdout ?? "",
          answer.stderr ?? ""
        );
      }
    });

    const failed = await harness.list();

    expect(failed.status).toBe(200);
    expect(failed.cacheControl).toBe("no-store");
    expect(statuses(failed.body)).toEqual(["pending"]);
    expect(statusCalls).toHaveLength(1);
    expect(failed.rawBody).not.toContain("API rate limit");

    failLookup = false;
    harness.invalidate(REPO);
    const recovered = await harness.list();

    expect(recovered.status).toBe(200);
    expect(statuses(recovered.body)).toEqual(["success"]);
    expect(runCalls).toHaveLength(4);
    expect(runCalls.every((args) => !args.includes("--paginate"))).toBe(true);
    expect(statusCalls).toHaveLength(2);
  });

  it("does not treat a successful deployment run as credential verification", async () => {
    const script = listingScript("7\tdev");
    script[
      "/repos/octo/app/actions/workflows/radius-verify-credentials.yml/runs?per_page=100"
    ] = {
      stdout: "200\tcompleted\tsuccess"
    };
    script["/repos/octo/app/actions/runs/42"] = {
      stdout: JSON.stringify({
        path: ".github/workflows/run-rad-commands.yml",
        status: "completed",
        conclusion: "success"
      })
    };
    const harness = await start(script);

    const result = await harness.list();

    expect(result.status).toBe(200);
    expect(statuses(result.body)).toEqual(["unknown"]);
  });
});

function rolledBackOperation() {
  const operation = createOperation({
    provider: "azure",
    repo: REPO,
    environment: "dev"
  });
  recordGitHubEnvironment(operation, {
    state: "created",
    repo: REPO,
    name: "dev",
    // GitHub's own id for the environment. The deleting pass requires the
    // name to still answer for it, so a replacement created under the same
    // name is never what gets removed.
    providerId: "7"
  });
  return operation;
}

const ENV_PRESENT = {
  code: 0,
  stdout: JSON.stringify({ id: 7, name: "dev" }),
  stderr: ""
};
const ENV_GONE = { code: 1, stdout: "", stderr: "HTTP 404: Not Found" };

/**
 * The reads one delete makes: the identity check before it, the environments
 * listing when absence has to be proven, and the confirming reread after.
 */
function environmentReader(stillThere: boolean) {
  let sawIdentity = false;
  return async (args: string[]) => {
    const path = args[1] ?? "";
    if (path.includes("/environments?")) {
      return {
        code: 0,
        stdout: JSON.stringify({
          total_count: stillThere ? 1 : 0,
          environments: stillThere ? [{ name: "dev" }] : []
        }),
        stderr: ""
      };
    }
    if (!sawIdentity) {
      sawIdentity = true;
      return ENV_PRESENT;
    }
    return stillThere ? ENV_PRESENT : ENV_GONE;
  };
}

describe("environment listing diagnostics", () => {
  it("redacts GitHub credentials over HTTP and does not cache the failure", async () => {
    const credential = "ghp_fixture_secret";
    const harness = await start({
      ["/repos/octo/app/actions/workflows/radius-verify-credentials.yml/runs?per_page=100"]:
        { stdout: "" },
      ["/repos/octo/app/environments?per_page=100"]: {
        error: new Error("authentication failed"),
        stderr: `gh: authentication failed using ${credential}`
      }
    });

    const failed = await harness.list();

    expect(failed.status).toBe(200);
    expect(failed.contentType).toMatch(/^application\/json\b/);
    expect(failed.body).toEqual({
      environments: [],
      error: "gh: authentication failed using [REDACTED]"
    });
    expect(failed.rawBody).not.toContain(credential);

    harness.setScript(listingScript(""));
    const recovered = await harness.list();

    expect(recovered.status).toBe(200);
    expect(recovered.body).toEqual({ environments: [] });
  });

  it("bounds a browser-visible diagnostic over HTTP", async () => {
    const harness = await start({
      ["/repos/octo/app/actions/workflows/radius-verify-credentials.yml/runs?per_page=100"]:
        { stdout: "" },
      ["/repos/octo/app/environments?per_page=100"]: {
        error: new Error("failed"),
        stderr: "x".repeat(2001)
      }
    });

    const failed = await harness.list();

    expect(failed.status).toBe(200);
    expect(failed.body).toEqual({
      environments: [],
      error: `${"x".repeat(2000)}...`
    });
    expect(failed.rawBody).not.toContain("x".repeat(2001));
  });
});

describe("environment listing configuration over HTTP", () => {
  it("finds a live application beyond the listing window before allowing environment deletion", async () => {
    const pages: number[] = [];
    const h = await start(
      {},
      {
        resolveEnvDeployment: (repo, environment, application) =>
          resolveEnvironmentDeployment(repo, environment, application, {
            deployWorkflowFile: "run-rad-commands.yml",
            deleteWorkflowFile: "delete-application.yml",
            maxParallelRecords: 10,
            readApplicationIdentity: async () => ({
              state: "known",
              application: "live-app"
            }),
            ghOrThrow: async (args) => {
              const path = args[1];
              if (path.includes("/variables?")) return "AZURE_CLIENT_ID";
              if (path.includes("/deployments?")) {
                const page = Number(/&page=(\d+)/.exec(path)?.[1] ?? 1);
                pages.push(page);
                return page === 1 ?
                    Array.from({ length: 100 }, (_, i) => String(i + 1)).join(
                      "\n"
                    )
                  : "101";
              }
              const status = /\/deployments\/(\d+)\/statuses/.exec(path);
              if (status)
                return `in_progress\thttps://github.com/${repo}/actions/runs/${status[1]}\t`;
              const run = /\/actions\/runs\/(\d+)$/.exec(path);
              if (run)
                return [
                  run[1] === "101" ? "run-rad-commands.yml" : "unrelated.yml",
                  "in_progress",
                  "",
                  "1",
                  "a".repeat(40),
                  "",
                  run[1],
                  repo,
                  "workflow_dispatch"
                ].join("\t");
              throw new Error(`Unexpected history read: ${path}`);
            }
          })
      }
    );
    const result = await h.deleteEnvironment("dev");
    expect(result.status).toBe(409);
    expect(JSON.stringify(result.body)).toContain("live-app");
    expect(pages).toEqual([1, 2]);
    expect(h.commands).toEqual([]);
  });

  it.each([false, true])(
    "refuses environment deletion when application identity is unavailable (read failed: %s)",
    async (readFailed) => {
      const h = await start(
        {},
        {
          resolveRepoAppName: async () => {
            throw new Error("Default model is not deletion evidence");
          },
          resolveEnvDeployment: async () => ({
            app: "",
            environment: "dev",
            status: "success",
            provider: "azure",
            deploymentId: "100",
            runUrl: "https://github.com/octo/app/actions/runs/42",
            identity: {
              state: "unavailable",
              reason: "Cannot verify application identity.",
              readFailed
            }
          })
        }
      );
      const response = await h.deleteEnvironment("dev");
      expect(response).toMatchObject({
        status: readFailed ? 503 : 409,
        body: { code: "app-identity-unavailable", environment: "dev" }
      });
      expect(response.body).not.toHaveProperty("app");
      expect(h.commands).toEqual([]);
    }
  );

  it("refuses environment deletion while a run hasn't reported its application", async () => {
    const h = await start(
      {},
      {
        resolveEnvDeployment: async () => ({
          app: "",
          environment: "dev",
          status: "pending",
          provider: "azure",
          deploymentId: "100",
          runUrl: "https://github.com/octo/app/actions/runs/42",
          identity: {
            state: "pending",
            reason:
              "The workflow run is in progress and hasn't reported its application yet.",
            application: "todo"
          }
        })
      }
    );
    const response = await h.deleteEnvironment("dev");
    expect(response).toMatchObject({
      status: 409,
      body: {
        code: "app-identity-unavailable",
        environment: "dev",
        error:
          "A deploy or delete run is still in progress in this environment. The environment was not deleted. Try again after the run finishes."
      }
    });
    expect(response.body).not.toHaveProperty("app");
    expect(h.commands).toEqual([]);
  });

  // The namespace reaches the Edit form as serialized `config.namespace` on
  // this route's response, so the contract is asserted through the real
  // loopback server rather than only at the handler.
  const CLUSTER = "AZURE_AKS_CLUSTER_NAME\tprod-aks";

  it("serializes the namespace from the variable deployments read", async () => {
    const harness = await start(
      listingScript(
        "7\tdev",
        `RADIUS_MANAGED\ttrue\n${CLUSTER}\nKUBERNETES_NAMESPACE\tpayments`
      )
    );

    const result = await harness.list();

    expect(result.status).toBe(200);
    expect(configs(result.body)).toEqual([
      { cluster: "prod-aks", namespace: "payments" }
    ]);
  });

  it("serializes the namespace an environment predating the rename still carries", async () => {
    const harness = await start(
      listingScript(
        "7\tdev",
        `RADIUS_MANAGED\ttrue\n${CLUSTER}\nRADIUS_NAMESPACE\tlegacy-ns`
      )
    );

    const result = await harness.list();

    expect(configs(result.body)).toEqual([
      { cluster: "prod-aks", namespace: "legacy-ns" }
    ]);
  });

  // An existing but empty current variable is what the workflow resolves to
  // "default" itself, so the response must not carry a superseded legacy value
  // that Edit would show and save back.
  it("serializes no namespace when the current variable exists but is empty", async () => {
    const harness = await start(
      listingScript(
        "7\tdev",
        `RADIUS_MANAGED\ttrue\n${CLUSTER}\nKUBERNETES_NAMESPACE\t\nRADIUS_NAMESPACE\tstale-ns`
      )
    );

    const result = await harness.list();

    expect(configs(result.body)).toEqual([{ cluster: "prod-aks" }]);
  });
});

describe("environment listing cache after environment cleanup", () => {
  it("serves a repeat listing from the cache within the TTL", async () => {
    const harness = await start(listingScript("7\tdev"));

    const first = await harness.list();
    // GitHub no longer has the environment, but a repeat request inside the
    // TTL is answered from the cached payload — which is exactly why the
    // deleting pass has to invalidate it.
    harness.setScript(listingScript(""));
    const second = await harness.list();

    expect(first.status).toBe(200);
    expect(first.cacheControl).toBe("no-store");
    expect(names(first.body)).toEqual(["dev"]);
    expect(statuses(first.body)).toEqual(["success"]);
    expect(names(second.body)).toEqual(["dev"]);
  });

  it("stops listing an environment the rollback removed", async () => {
    const harness = await start(listingScript("7\tdev"));
    const operation = rolledBackOperation();
    const deleted: string[][] = [];

    expect(names((await harness.list()).body)).toEqual(["dev"]);

    const cleanup = await cleanupGitHubEnvironmentArtifact(operation, {
      attempt: 1,
      runDeleteEnvironment: async (args) => {
        deleted.push(args);
      },
      readEnvironment: environmentReader(false),
      invalidateEnvironmentListing: (repo) => {
        harness.invalidate(repo);
      }
    });
    harness.setScript(listingScript(""));
    const after = await harness.list();

    expect(deleted).toEqual([
      ["api", "--method", "DELETE", "/repos/octo/app/environments/dev"]
    ]);
    expect(cleanup.results).toMatchObject([
      { artifactType: "github_environment", outcome: "deleted" }
    ]);
    expect(after.status).toBe(200);
    expect(names(after.body)).toEqual([]);
    expect(harness.cache.get(REPO)).toEqual({
      at: 0,
      payload: { environments: [] }
    });
  });

  it("keeps listing an environment the rollback could not remove", async () => {
    const harness = await start(listingScript("7\tdev"));
    const operation = rolledBackOperation();

    expect(names((await harness.list()).body)).toEqual(["dev"]);

    const cleanup = await cleanupGitHubEnvironmentArtifact(operation, {
      attempt: 1,
      runDeleteEnvironment: async () => {
        throw new Error("GitHub API request failed.");
      },
      readEnvironment: environmentReader(true),
      invalidateEnvironmentListing: (repo) => {
        harness.invalidate(repo);
      }
    });
    const after = await harness.list();

    // The failure said nothing conclusive, so the delete is unresolved rather
    // than failed; the reread finds the environment exactly where it was and
    // the pass refuses to issue the delete a second time.
    expect(cleanup.results).toMatchObject([
      {
        outcome: "skipped",
        detail: expect.stringContaining("still present at the exact identity")
      }
    ]);
    // The environment is still there, so the listing that still reports it is
    // correct and the cached payload stands.
    expect(names(after.body)).toEqual(["dev"]);
    expect(harness.cache.get(REPO)).toBeDefined();
  });

  it("refreshes the listing when the delete flow tears down the environment", async () => {
    const harness = await start(listingScript("7\tdev"));

    expect(names((await harness.list()).body)).toEqual(["dev"]);

    // The delete route's GitHub-environment stage uses the idempotent primitive.
    // Rollback retains its stronger identity and mutation-journal adapter, but
    // both paths use the same argv builder and invalidate this cache on a
    // confirmed deletion.
    const outcome = await deleteGitHubEnvironmentIdempotent(REPO, "dev", {
      runGh: async (args) => {
        harness.commands.push(["gh", ...args]);
        return { code: 0 };
      },
      invalidateEnvListCache: (repo) => {
        harness.invalidate(repo);
      }
    });
    harness.setScript(listingScript(""));
    const after = await harness.list();

    expect(outcome).toEqual({ outcome: "deleted" });
    expect(harness.commands).toContainEqual([
      "gh",
      "api",
      "--method",
      "DELETE",
      "/repos/octo/app/environments/dev"
    ]);
    expect(names(after.body)).toEqual([]);
  });

  it("rejects a second delete request while the first operation is active", async () => {
    const operation = createOperation({
      kind: "delete",
      provider: "azure",
      repo: REPO,
      environment: "dev",
      stages: buildDeleteStages({ includeAzureCleanup: true })
    });
    const resolveEnvDeployment = vi.fn();
    const discoverEnvironmentTarget = vi.fn();
    const harness = await start(listingScript("7\tdev"), {
      activeDeleteOperation: (repo, environment) =>
        repo === REPO && environment === "dev" ? operation : null,
      resolveEnvDeployment,
      discoverEnvironmentTarget,
      toClientView
    });

    const duplicate = await harness.deleteEnvironment("dev");

    expect(duplicate.status).toBe(409);
    expect(duplicate.body).toMatchObject({
      code: "delete-operation-in-progress",
      operationId: operation.operationId,
      operation: {
        operationId: operation.operationId,
        kind: "delete",
        state: "running"
      }
    });
    expect(resolveEnvDeployment).not.toHaveBeenCalled();
    expect(discoverEnvironmentTarget).not.toHaveBeenCalled();
  });
});

// The focused cases above drive the rollback adapter and delete primitive. This
// one drives the whole async delete route end to end over loopback HTTP: POST the
// destructive route, take its 202, let the real background runner
// (`runEnvironmentDeletion`) execute every stage — wired through the same
// `scheduleEnvironmentOperation` seam `src/server.ts` uses — and confirm that
// the runner's GitHub-environment stage invalidated the very cache the listing
// route serves, so the picker stops offering the deleted environment. Only the
// leaf CLI/identity ports are faked; the route, the operation model, the runner,
// the shared delete primitive, and the cache are all production code.
// The route builds its operation with `createOperation` and hands that record
// to the scheduler, typed as the route sees it. Keep each record typed as the
// deletion runner reads it, and give the runner exactly the one the route
// scheduled.
function trackDeletions(): {
  createOperation(input: unknown): DeleteOperationRecord;
  scheduled(op: DeleteOperationRecord): DeletionOperation;
} {
  const created = new Map<string, DeletionOperation>();
  return {
    createOperation(input) {
      const record = createOperation(input);
      created.set(record.operationId, record);
      return record;
    },
    scheduled(op) {
      const deletion = created.get(op.operationId);
      if (deletion !== op) {
        throw new Error(`operation ${op.operationId} was not created here`);
      }
      return deletion;
    }
  };
}

function delayedDeleteWorkflow(
  outcome: "success" | "failure" | "missing",
  deleteResult?: string
) {
  let clock = 0;
  let lookups = 0;
  let correlation = "";
  const dispatch = vi.fn(async (args: string[]) => {
    correlation =
      args
        .find((arg) => arg.startsWith("correlation_id="))
        ?.slice("correlation_id=".length) ?? "";
    if (!correlation) throw new Error("Missing deletion correlation input");
    return { code: 0, stdout: "", stderr: "" };
  });
  const discovery = createDeploymentObservationBindings({
    execute: (_command, args, _options, callback) => {
      expect(args).toContain("--workflow=delete-environment.yml");
      lookups += 1;
      const unrelated = {
        databaseId: 43,
        displayTitle: `Radius ${correlation}-suffix`
      };
      const own = {
        databaseId: 42,
        createdAt: "1969-12-30T00:00:00Z",
        displayTitle: `Radius - Delete Environment dev ${correlation}`
      };
      const runs =
        outcome === "missing" ? [unrelated]
        : lookups < 4 ? [unrelated, own, { ...own, databaseId: 44 }]
        : [unrelated, own];
      callback(null, JSON.stringify(runs), "");
    },
    redactDiagnostic: redactGhCredentials
  });
  const findRun = vi.fn(discovery.findWorkflowRun);
  const readRun = vi.fn(async () => ({
    status: "completed",
    conclusion: outcome,
    steps:
      outcome === "failure" ?
        [{ name: "Verify EKS Access", conclusion: "failure" }]
      : []
  }));
  const run = createRadiusEnvironmentWorkflowDeletion({
    workflowFiles: ["delete-environment.yml"],
    ensureWorkflowsCurrent: async () => ({ created: [] }),
    generateDeleteWorkflow: async () => ({
      "delete-environment.yml": "workflow"
    }),
    getDefaultBranch: async () => "main",
    fetchFileFromRepo: async () => "workflow",
    runGh: dispatch,
    processEnv: {},
    findWorkflowRun: findRun,
    getRunDetail: readRun,
    listWorkflowArtifacts: async (_repo, runId) =>
      deleteResult === undefined ?
        []
      : [
          {
            id: 8,
            name: "rad-delete-result",
            workflow_run: { id: Number(runId) }
          }
        ],
    downloadWorkflowArtifact: async () =>
      deleteResult === undefined ? null : (
        { "rad-delete-result.json": deleteResult }
      ),
    sleep: async (milliseconds) => {
      clock += milliseconds;
    },
    now: () => clock,
    random: () => 0.5,
    errorMessage: (error) =>
      error instanceof Error ? error.message : String(error)
  });
  return { run, dispatch, findRun, readRun };
}

describe("the async delete route through its background runner", () => {
  // Reads an AWS environment with these variables in repository 42.
  const awsTarget = (variables: string) =>
    createEnvironmentTargetReader(async (_command, args) =>
      args[1] === `/repos/${REPO}` ? "42" : variables
    );

  const unrecoverable =
    "/planes/radius/local/resourceGroups/default/providers/Microsoft.Resources/deployments/recipe1";
  it.each([
    [
      "failure",
      undefined,
      `finished with conclusion "failure". Failed step: Verify EKS Access. Workflow run: https://github.com/${REPO}/actions/runs/42`
    ],
    ["missing", undefined, "its run could not be found"],
    [
      "failure",
      JSON.stringify({
        resourceType: "environment",
        name: "dev",
        outcome: "failed",
        output: `Code: RecipeCleanupInventoryUnavailable\ncannot confirm which resources failed deployment "${unrecoverable}" of recipe "default" created, so they may still exist.`
      }),
      `These recipe deployments are affected: ${unrecoverable}.`
    ]
  ] as const)(
    "keeps credentials and the environment when delayed workflow discovery ends in %s (%#)",
    async (outcome, deleteResult, message) => {
      const workflow = delayedDeleteWorkflow(outcome, deleteResult);
      const unexpectedCleanup = vi.fn(async () => {
        throw new Error("cleanup must not run before confirmed deletion");
      });
      const deletions = trackDeletions();
      let operation: DeletionOperation | undefined;
      let task: Promise<void> | undefined;
      const harness = await start(listingScript("7\tdev"), {
        discoverEnvironmentTarget: async () => ({
          provider: "azure",
          clientId: "app-xyz",
          tenantId: "tenant-1",
          repoId: 7
        }),
        createOperation: deletions.createOperation,
        buildDeleteStages,
        startOperation: (op) => ({ ok: true, operation: op }),
        toClientView,
        persistOperations: async () => {},
        scheduleEnvironmentOperation: (_instance, op) => {
          operation = deletions.scheduled(op);
          task = runEnvironmentDeletion(operation, {
            deleteRadiusEnvironment: workflow.run,
            runAz: unexpectedCleanup,
            recordRadiusEnvironmentDeleted: unexpectedCleanup,
            readRadiusEnvironmentDeleted: unexpectedCleanup,
            readAwsEnvironmentPolicy: unexpectedCleanup,
            withCredentialProvenanceLock: unexpectedCleanup,
            deleteGitHubEnvironment: unexpectedCleanup,
            readGitHubEnvironmentExists: unexpectedCleanup,
            deleteStatePackage: unexpectedCleanup,
            reportStatePackageDeletionFailure: unexpectedCleanup,
            readCredentialProvenance: unexpectedCleanup,
            readAzureIdentity: unexpectedCleanup,
            removeCredentialProvenance: unexpectedCleanup,
            clearEnvironmentCredentialProvenance: unexpectedCleanup,
            removeAwsDeployIdentityLock: async () => {
              throw new Error("Unexpected lock removal");
            },
            readRepositoryId: unexpectedCleanup,
            removeAwsEnvironmentAccess: unexpectedCleanup,
            persist: async () => {},
            errorMessage: (error) =>
              error instanceof Error ? error.message : String(error)
          });
          return true;
        }
      });

      const response = await harness.deleteEnvironment("dev");
      expect(response.status).toBe(202);
      expect(task).toBeDefined();
      await task;

      expect(operation).toMatchObject({
        state: "failed_partial",
        failure: {
          code: "radius-env-delete-failed",
          message: expect.stringContaining(message)
        }
      });
      expect(unexpectedCleanup).not.toHaveBeenCalled();
      expect(workflow.dispatch).toHaveBeenCalledTimes(1);
      expect(workflow.findRun.mock.calls.length).toBeGreaterThan(3);
      expect(names((await harness.list()).body)).toEqual(["dev"]);
      if (outcome === "missing") {
        expect(workflow.readRun).not.toHaveBeenCalled();
      } else {
        expect(workflow.readRun).toHaveBeenCalledTimes(1);
      }
    }
  );

  // #1545: a deploy writes its first GitHub deployment record seconds after it
  // starts, so the claim it holds from admission is what keeps Delete Env out.
  it("refuses Delete Env while a deploy holds the environment and admits it once the deploy ends", async () => {
    const mutations = createTestMutationClaims();
    const scheduleEnvironmentOperation = vi.fn(() => true);
    const harness = await start(listingScript("7\tdev"), {
      reserveMutation: mutations.reserveDeploymentMutation,
      discoverEnvironmentTarget: async () => ({
        provider: "azure",
        clientId: "app-xyz",
        tenantId: "tenant-1",
        repoId: 7
      }),
      createOperation,
      buildDeleteStages,
      startOperation: (op) => ({ ok: true, operation: op }),
      toClientView,
      persistOperations: async () => {},
      scheduleEnvironmentOperation
    });
    const deploy = await mutations.reserveDeploymentMutation({
      repo: REPO,
      environment: "dev"
    });
    expect(deploy).toBeTypeOf("function");

    const refused = await harness.deleteEnvironment("dev");
    expect(refused).toEqual({
      status: 409,
      body: {
        error:
          "A deploy or delete run is still in progress in this environment. The environment was not deleted. Try again after the run finishes.",
        code: "deployment-mutation-in-progress",
        environment: "dev"
      }
    });
    expect(scheduleEnvironmentOperation).not.toHaveBeenCalled();
    expect(harness.commands).toEqual([]);

    deploy?.();
    expect((await harness.deleteEnvironment("dev")).status).toBe(202);
    expect(scheduleEnvironmentOperation).toHaveBeenCalledTimes(1);
    // Admission does not keep the claim; the workflow stage takes it again.
    const next = await mutations.reserveDeploymentMutation({
      repo: REPO,
      environment: "dev"
    });
    expect(next).toBeTypeOf("function");
    next?.();
  });

  it("stops before dispatch when a deploy takes the environment after admission", async () => {
    const mutations = createTestMutationClaims();
    const unexpected = vi.fn(async () => {
      throw new Error("nothing may run after the refused workflow stage");
    });
    const deleteRadiusEnvironment = vi.fn(unexpected);
    const deletions = trackDeletions();
    let operation: DeletionOperation | undefined;
    let task: Promise<void> | undefined;
    const deploy: { release?: (() => void) | null } = {};
    const harness = await start(listingScript("7\tdev"), {
      reserveMutation: mutations.reserveDeploymentMutation,
      discoverEnvironmentTarget: async () => ({
        provider: "azure",
        clientId: "app-xyz",
        tenantId: "tenant-1",
        repoId: 7
      }),
      createOperation: deletions.createOperation,
      buildDeleteStages,
      startOperation: (op) => ({ ok: true, operation: op }),
      toClientView,
      persistOperations: async () => {},
      scheduleEnvironmentOperation: (_instance, op) => {
        operation = deletions.scheduled(op);
        const scheduled = operation;
        task = (async () => {
          deploy.release = await mutations.reserveDeploymentMutation({
            repo: REPO,
            environment: "dev"
          });
          await runEnvironmentDeletion(
            scheduled,
            holdMutationDuringEnvironmentDeletion(
              {
                deleteRadiusEnvironment,
                runAz: unexpected,
                recordRadiusEnvironmentDeleted: unexpected,
                readRadiusEnvironmentDeleted: unexpected,
                readAwsEnvironmentPolicy: unexpected,
                withCredentialProvenanceLock: unexpected,
                deleteGitHubEnvironment: unexpected,
                readGitHubEnvironmentExists: unexpected,
                deleteStatePackage: unexpected,
                reportStatePackageDeletionFailure: unexpected,
                readCredentialProvenance: unexpected,
                readAzureIdentity: unexpected,
                removeCredentialProvenance: unexpected,
                clearEnvironmentCredentialProvenance: unexpected,
                removeAwsDeployIdentityLock: unexpected,
                readRepositoryId: unexpected,
                removeAwsEnvironmentAccess: unexpected,
                persist: async () => {},
                errorMessage: (error) =>
                  error instanceof Error ? error.message : String(error)
              },
              mutations.reserveDeploymentMutation
            )
          );
        })();
        return true;
      }
    });

    expect((await harness.deleteEnvironment("dev")).status).toBe(202);
    await task;

    expect(deploy.release).toBeTypeOf("function");
    expect(operation).toMatchObject({
      state: "failed_partial",
      failure: {
        code: "radius-env-delete-failed",
        message:
          "A deploy or delete run is still in progress in this environment. The environment was not deleted. Try again after the run finishes."
      }
    });
    expect(deleteRadiusEnvironment).not.toHaveBeenCalled();
    expect(unexpected).not.toHaveBeenCalled();
    deploy.release?.();
  });

  it("schedules AWS deletion using the saved trust subjects, never the request's", async () => {
    let captured: unknown;
    const harness = await start(listingScript("7\tdev"), {
      awsEnabled: true,
      discoverEnvironmentTarget: awsTarget(
        `AWS_ROLE_ARN\tarn:aws:iam::123456789012:role/picked\nAWS_TRUST_SUBJECTS\t["repo:old/name:environment:dev"]`
      ),
      createOperation,
      buildDeleteStages,
      startOperation: (op) => ({ ok: true, operation: op }),
      toClientView,
      persistOperations: async () => {},
      scheduleEnvironmentOperation: (_instance, op) => {
        captured = op.request;
        return true;
      }
    });
    const response = await fetch(`${harness.baseUrl}/api/delete-environment`, {
      method: "POST",
      headers: browserHeaders(harness.baseUrl),
      body: JSON.stringify({
        repo: REPO,
        environment: "dev",
        trustSubjects: ["repo:client/replacement:environment:dev"]
      })
    });
    expect(response.status).toBe(202);
    expect(captured).toMatchObject({
      repo: REPO,
      repoId: 42,
      provider: "aws",
      trustSubjects: ["repo:old/name:environment:dev"]
    });
  });

  /** A deferred the test resolves once the scheduled runner has finished. */
  function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve = (): void => {};
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  it("stops listing the environment once the runner tears it down", async () => {
    const workflow = delayedDeleteWorkflow("success");
    let runnerFinished = deferred();
    const azCommands: string[][] = [];
    let packageFailure = false;
    const reportedPackageFailures: Array<{
      repo: string;
      environment: string;
      message: string;
    }> = [];
    const operations: Parameters<
      NonNullable<EnvironmentsDependencies["scheduleEnvironmentOperation"]>
    >[1][] = [];
    // The scheduler is invoked only during the POST, after `start` returns, so
    // the deps can close over this ref and read the live harness by then.
    let harness: Harness;

    // Production binds the scheduler to `runEnvironmentDeletion`; bind that same
    // runner here with the shared Azure argv builder and GitHub deletion
    // primitive used by the composition root.
    const deletions = trackDeletions();
    const deleteDeps: Partial<EnvironmentsDependencies> = {
      discoverEnvironmentTarget: async () => ({
        provider: "azure",
        clientId: "app-xyz",
        tenantId: "tenant-1",
        repoId: 7
      }),
      createOperation: deletions.createOperation,
      buildDeleteStages: (options) => buildDeleteStages(options),
      startOperation: (op) => ({ ok: true as const, operation: op }),
      toClientView: (op) => toClientView(op),
      persistOperations: async () => {},
      logError: () => {},
      scheduleEnvironmentOperation: (_instanceId, op) => {
        operations.push(op);
        void runEnvironmentDeletion(deletions.scheduled(op), {
          deleteRadiusEnvironment: workflow.run,
          removeAwsDeployIdentityLock: async () => {
            throw new Error("Unexpected lock removal");
          },
          readRepositoryId: async () => {
            throw new Error("unexpected repository read");
          },
          removeAwsEnvironmentAccess: async () => {
            throw new Error("unexpected AWS role cleanup");
          },
          // The listing the runner reads after its GitHub delete no longer
          // names dev.
          readGitHubEnvironmentExists: ({ repo, environment }) =>
            githubEnvironmentStaysListed(repo, environment, {
              runGh: async (args) => {
                harness.commands.push(["gh", ...args]);
                return { code: 0, stdout: "" };
              },
              sleep: async () => {}
            }),
          deleteStatePackage: async () => {
            if (packageFailure) {
              throw new Error(
                "GitHub Packages rejected deletion. Run gh auth refresh --hostname github.com --scopes delete:packages."
              );
            }
            return "deleted";
          },
          reportStatePackageDeletionFailure: async (failure) => {
            reportedPackageFailures.push(failure);
          },
          recordRadiusEnvironmentDeleted: async () => {
            throw new Error("unexpected deleted record");
          },
          readRadiusEnvironmentDeleted: async () => {
            throw new Error("unexpected deleted record read");
          },
          readAwsEnvironmentPolicy: async () => {
            throw new Error("unexpected AWS policy read");
          },
          withCredentialProvenanceLock: (work) => work(),
          runAz: async (args) => {
            azCommands.push(args);
            const credential = {
              id: "credential-1",
              name: "github-octo-app-dev-mutable",
              issuer: "https://token.actions.githubusercontent.com",
              subject: "repo:octo/app:environment:dev",
              audiences: ["api://AzureADTokenExchange"]
            };
            return {
              code: 0,
              stdout:
                args.includes("list") ? JSON.stringify([credential])
                : args.includes("show") ? JSON.stringify(credential)
                : "",
              stderr: ""
            };
          },
          readAzureIdentity: async () => ({
            tenantId: "tenant-1",
            applicationObjectId: "app-object-1"
          }),
          readCredentialProvenance: () => [
            {
              schemaVersion: 2,
              repo: "octo/app",
              repoId: 7,
              environment: "dev",
              tenantId: "tenant-1",
              clientId: "app-xyz",
              applicationObjectId: "app-object-1",
              credentialId: "credential-1",
              name: "github-octo-app-dev-mutable",
              subject: "repo:octo/app:environment:dev",
              issuer: "https://token.actions.githubusercontent.com",
              audiences: ["api://AzureADTokenExchange"],
              subjectConfig: { useDefault: true },
              origin: "created",
              operationId: "setup-op",
              recordedAt: "2026-08-22T00:00:00.000Z"
            }
          ],
          removeCredentialProvenance: async () => {},
          clearEnvironmentCredentialProvenance: async () => {},
          deleteGitHubEnvironment: ({ repo, environment }) =>
            deleteGitHubEnvironmentIdempotent(repo, environment, {
              runGh: async (args) => {
                harness.commands.push(["gh", ...args]);
                return { code: 0 };
              },
              invalidateEnvListCache: (repo) => {
                harness.invalidate(repo);
              }
            }),
          persist: async () => {},
          errorMessage: (error) =>
            error instanceof Error ? error.message : String(error)
        })
          .catch(() => {})
          .finally(() => runnerFinished.resolve());
        return true;
      }
    };
    harness = await start(listingScript("7\tdev"), deleteDeps);

    // The environment is offered before the deletion runs.
    expect(names((await harness.list()).body)).toEqual(["dev"]);

    const response = await fetch(`${harness.baseUrl}/api/delete-environment`, {
      method: "POST",
      headers: browserHeaders(harness.baseUrl),
      body: JSON.stringify({ repo: REPO, environment: "dev" })
    });
    const accepted = (await response.json()) as { operationId: string };

    expect(response.status).toBe(202);
    expect(response.headers.get("Location")).toBe(
      `/api/operations/${accepted.operationId}`
    );

    // The route returned 202 before the background work ran; wait for the real
    // runner to finish, then observe the listing the same cache now serves.
    await runnerFinished.promise;
    expect(workflow.dispatch).toHaveBeenCalledTimes(1);
    expect(workflow.findRun).toHaveBeenCalledTimes(4);
    expect(workflow.readRun).toHaveBeenCalledTimes(1);
    harness.setScript(listingScript(""));
    const after = await harness.list();

    expect(harness.commands).toContainEqual([
      "gh",
      "api",
      "--method",
      "DELETE",
      "/repos/octo/app/environments/dev"
    ]);
    expect(azCommands).toContainEqual([
      "ad",
      "app",
      "federated-credential",
      "delete",
      "--id",
      "app-xyz",
      "--federated-credential-id",
      "credential-1"
    ]);
    expect(after.status).toBe(200);
    expect(names(after.body)).toEqual([]);
    expect(operations[0]).toMatchObject({
      stages: expect.arrayContaining([
        expect.objectContaining({
          id: STAGE_DELETE_STATE_PACKAGE,
          state: "succeeded"
        })
      ])
    });

    // A missing destructive package scope is discovered only after the earlier
    // teardown has converged. The route still exposes the resulting operation as
    // a retryable partial failure while the removed GitHub environment stays out
    // of the listing.
    harness.setScript(listingScript("7\tdev"));
    harness.invalidate(REPO);
    expect(names((await harness.list()).body)).toEqual(["dev"]);
    packageFailure = true;
    runnerFinished = deferred();
    const partialResponse = await fetch(
      `${harness.baseUrl}/api/delete-environment`,
      {
        method: "POST",
        headers: browserHeaders(harness.baseUrl),
        body: JSON.stringify({ repo: REPO, environment: "dev" })
      }
    );
    expect(partialResponse.status).toBe(202);
    await runnerFinished.promise;
    harness.setScript(listingScript(""));

    const partial = operations[1];
    expect(partial).toMatchObject({
      state: "failed_partial",
      failure: {
        code: "state-package-delete-failed",
        message: expect.stringContaining("delete:packages")
      },
      stages: expect.arrayContaining([
        expect.objectContaining({
          id: STAGE_DELETE_GITHUB_ENV,
          state: "succeeded"
        }),
        expect.objectContaining({
          id: STAGE_DELETE_STATE_PACKAGE,
          state: "failed"
        })
      ])
    });
    expect(reportedPackageFailures).toEqual([
      {
        repo: REPO,
        environment: "dev",
        message: expect.stringContaining("delete:packages")
      }
    ]);
    expect(names((await harness.list()).body)).toEqual([]);
  });

  // The success case above proves a completed teardown drops the environment
  // from the picker. This one drives the same real route and background runner
  // when the GitHub-environment stage fails conclusively: the operation must end
  // as a retryable partial failure (never a success acknowledgement), the earlier
  // Radius and credential stages must stay succeeded so a retry resumes at the
  // GitHub stage, and — because the environment may still exist — the failed
  // delete must NOT invalidate the listing cache, so the picker keeps offering it.
  it("keeps the environment listed and ends failed_partial when the github delete fails", async () => {
    const runnerFinished = deferred();
    let harness: Harness;
    let capturedOp: DeletionOperation | undefined;
    const stageState = (id: string): string | undefined =>
      capturedOp?.stages.find((entry) => entry.id === id)?.state;

    const deletions = trackDeletions();
    const deleteDeps: Partial<EnvironmentsDependencies> = {
      discoverEnvironmentTarget: async () => ({
        provider: "azure",
        clientId: "app-xyz",
        tenantId: "tenant-1",
        repoId: 7
      }),
      createOperation: deletions.createOperation,
      buildDeleteStages: (options) => buildDeleteStages(options),
      startOperation: (op) => ({ ok: true as const, operation: op }),
      toClientView: (op) => toClientView(op),
      persistOperations: async () => {},
      logError: () => {},
      scheduleEnvironmentOperation: (_instanceId, op) => {
        capturedOp = deletions.scheduled(op);
        void runEnvironmentDeletion(capturedOp, {
          deleteRadiusEnvironment: async () => ({ outcome: "deleted" }),
          removeAwsDeployIdentityLock: async () => {
            throw new Error("Unexpected lock removal");
          },
          readRepositoryId: async () => {
            throw new Error("unexpected repository read");
          },
          removeAwsEnvironmentAccess: async () => {
            throw new Error("unexpected AWS role cleanup");
          },
          readGitHubEnvironmentExists: async () => false,
          deleteStatePackage: async () => "deleted",
          reportStatePackageDeletionFailure: async () => {},
          recordRadiusEnvironmentDeleted: async () => {
            throw new Error("unexpected deleted record");
          },
          readRadiusEnvironmentDeleted: async () => {
            throw new Error("unexpected deleted record read");
          },
          readAwsEnvironmentPolicy: async () => {
            throw new Error("unexpected AWS policy read");
          },
          withCredentialProvenanceLock: (work) => work(),
          runAz: async (args) => {
            const credential = {
              id: "credential-1",
              name: "github-octo-app-dev-mutable",
              issuer: "https://token.actions.githubusercontent.com",
              subject: "repo:octo/app:environment:dev",
              audiences: ["api://AzureADTokenExchange"]
            };
            return {
              code: 0,
              stdout:
                args.includes("list") ? JSON.stringify([credential])
                : args.includes("show") ? JSON.stringify(credential)
                : "",
              stderr: ""
            };
          },
          readAzureIdentity: async () => ({
            tenantId: "tenant-1",
            applicationObjectId: "app-object-1"
          }),
          readCredentialProvenance: () => [
            {
              schemaVersion: 2,
              repo: "octo/app",
              repoId: 7,
              environment: "dev",
              tenantId: "tenant-1",
              clientId: "app-xyz",
              applicationObjectId: "app-object-1",
              credentialId: "credential-1",
              name: "github-octo-app-dev-mutable",
              subject: "repo:octo/app:environment:dev",
              issuer: "https://token.actions.githubusercontent.com",
              audiences: ["api://AzureADTokenExchange"],
              subjectConfig: { useDefault: true },
              origin: "created",
              operationId: "setup-op",
              recordedAt: "2026-08-22T00:00:00.000Z"
            }
          ],
          removeCredentialProvenance: async () => {},
          clearEnvironmentCredentialProvenance: async () => {},
          // The GitHub environment delete cannot be confirmed (403). The real
          // primitive returns a `failed` outcome and never invalidates the
          // listing cache, so the picker keeps offering the environment that
          // may still exist.
          deleteGitHubEnvironment: ({ repo, environment }) =>
            deleteGitHubEnvironmentIdempotent(repo, environment, {
              runGh: async (args) => {
                harness.commands.push(["gh", ...args]);
                return { code: 1, stderr: "HTTP 403: forbidden" };
              },
              invalidateEnvListCache: (repo) => {
                harness.invalidate(repo);
              }
            }),
          persist: async () => {},
          errorMessage: (error) =>
            error instanceof Error ? error.message : String(error)
        })
          .catch(() => {})
          .finally(() => runnerFinished.resolve());
        return true;
      }
    };
    harness = await start(listingScript("7\tdev"), deleteDeps);

    // Populate the cache with the environment before the failed deletion runs.
    expect(names((await harness.list()).body)).toEqual(["dev"]);

    const response = await fetch(`${harness.baseUrl}/api/delete-environment`, {
      method: "POST",
      headers: browserHeaders(harness.baseUrl),
      body: JSON.stringify({ repo: REPO, environment: "dev" })
    });
    expect(response.status).toBe(202);

    await runnerFinished.promise;

    // The operation ended as a retryable partial failure at the GitHub stage,
    // with the completed earlier stages retained so a retry resumes there.
    expect(capturedOp?.state).toBe("failed_partial");
    expect(capturedOp?.failure).toMatchObject({
      code: "github-env-delete-failed"
    });
    expect(stageState(STAGE_DELETE_RADIUS_ENV)).toBe("succeeded");
    expect(stageState(STAGE_DELETE_CREDENTIAL)).toBe("succeeded");
    expect(stageState(STAGE_DELETE_GITHUB_ENV)).toBe("failed");
    expect(stageState(STAGE_REVIEW_APP_REGISTRATION)).not.toBe("succeeded");

    // The runner really reached the GitHub stage and attempted the delete.
    expect(harness.commands).toContainEqual([
      "gh",
      "api",
      "--method",
      "DELETE",
      "/repos/octo/app/environments/dev"
    ]);

    // The failed delete did not invalidate the cache: even though the underlying
    // data now reports no environments, the picker still serves the cached "dev".
    harness.setScript(listingScript(""));
    expect(names((await harness.list()).body)).toEqual(["dev"]);
  });

  // An AWS environment's cluster comes from its GitHub variables, rides the
  // delete request into the background runner, and decides which access entry
  // the deploy identity cleanup removes. Only the `gh` and `aws` leaves are
  // faked; the target reader, route, runner, and cleanup are production code.
  it("removes an AWS environment's trust, policy, and unused access entry on the cluster its variables record", async () => {
    const runnerFinished = deferred();
    const account = "123456789012";
    const role = "radius-deploy-octo-app";
    const roleArn = `arn:aws:iam::${account}:role/${role}`;
    const dev = "repo:octo/app:environment:dev";
    const prod = "repo:octo/app:environment:prod";
    const awsVariables = (cluster: string, subject: string) =>
      [
        "RADIUS_MANAGED\ttrue",
        `AWS_ROLE_ARN\t${roleArn}`,
        `AWS_ACCOUNT_ID\t${account}`,
        "AWS_REGION\tus-west-2",
        `AWS_EKS_CLUSTER_NAME\t${cluster}`,
        `AWS_TRUST_SUBJECTS\t${JSON.stringify([subject])}`
      ].join("\n");
    // Every AWS command, and the GitHub environment delete, in order.
    const awsCommands: string[][] = [];
    const lock = {
      Policy: {
        PolicyId: "LOCK1",
        Arn: `arn:aws:iam::${account}:policy/radius-lock-${role}`
      }
    };
    const awsAnswers: Record<string, unknown> = {
      "--version": "aws-cli/2.17.0 Python/3.11 Darwin/23",
      "iam create-policy": lock,
      "iam get-policy": lock,
      "iam delete-policy": "",
      "iam list-role-policies": {
        PolicyNames: [awsEnvironmentPolicyName(42, "dev")]
      },
      "iam get-role-policy": {
        PolicyName: awsEnvironmentPolicyName(42, "dev"),
        PolicyDocument: {
          Version: "2012-10-17",
          Statement: [{ Effect: "Allow", Action: "ec2:*", Resource: "*" }]
        }
      },
      "sts get-caller-identity": { Account: account },
      "iam get-role": {
        Role: {
          Arn: roleArn,
          AssumeRolePolicyDocument: buildGitHubTrustPolicy(account, [
            dev,
            prod
          ]),
          Tags: [
            { Key: "radius-managed", Value: "true" },
            { Key: "radius-repository", Value: "octo/app" },
            { Key: "radius-repository-id", Value: "42" }
          ]
        }
      },
      "iam update-assume-role-policy": "",
      "iam delete-role-policy": "",
      "eks describe-access-entry": {
        accessEntry: { tags: { "radius-managed": "true" } }
      },
      "eks delete-access-entry": ""
    };
    const access = createAwsEnvironmentAccess<never>({
      async runAws(args) {
        awsCommands.push(args);
        const command = args.slice(0, 2).join(" ");
        // IAM shows a trust update to the reads that follow it.
        if (command === "iam update-assume-role-policy") {
          const role = awsAnswers["iam get-role"] as { Role: object };
          awsAnswers["iam get-role"] = {
            Role: {
              ...role.Role,
              AssumeRolePolicyDocument: JSON.parse(
                args[args.indexOf("--policy-document") + 1] ?? "null"
              )
            }
          };
        }
        const answer = awsAnswers[command];
        if (answer === undefined) {
          throw new Error(`unexpected aws ${args.join(" ")}`);
        }
        return {
          code: 0,
          stdout: typeof answer === "string" ? answer : JSON.stringify(answer),
          stderr: ""
        };
      },
      runGitHubJson: async (path) => {
        const answers: Record<string, GitHubJsonPayload> = {
          "/repos/octo/app": {
            full_name: "octo/app",
            id: 42,
            owner: { id: 7 }
          },
          "/repos/octo/app/actions/oidc/customization/sub": {
            use_default: true,
            use_immutable_subject: false
          }
        };
        if (!(path in answers)) {
          throw new Error(`unexpected GitHub read ${path}`);
        }
        return { ok: true, status: 200, json: answers[path] };
      },
      environments: {
        listEnvironmentNames: async () => ({
          ok: true,
          names: ["dev", "prod"]
        }),
        readEnvironmentVariables: async (_repo, name) => ({
          ok: true,
          variables: Object.fromEntries(
            (name === "prod" ?
              awsVariables("storefront", prod)
            : awsVariables("shop", dev)
            )
              .split("\n")
              .map((line) => line.split("\t"))
          )
        })
      },
      sleep: async () => {},
      now: () => Date.parse("2026-11-03T12:00:00Z"),
      isStopRequested: () => false,
      isStoppedOperation: () => false,
      operationId: () => "",
      operations: {
        getContext: () => ({}),
        enterStage: () => {},
        setStageState: () => {},
        addLegacyStep: () => {},
        setContext: () => {},
        touch: () => {}
      },
      store: { persist: async () => {} },
      stageAuthorizeIdentity: "authorize",
      errorMessage: (error) =>
        error instanceof Error ? error.message : String(error)
    });
    let capturedOp: DeletionOperation | undefined;
    const deletions = trackDeletions();
    const deleteDeps: Partial<EnvironmentsDependencies> = {
      awsEnabled: true,
      discoverEnvironmentTarget: awsTarget(awsVariables("shop", dev)),
      createOperation: deletions.createOperation,
      buildDeleteStages: (options) => buildDeleteStages(options),
      startOperation: (op) => ({ ok: true as const, operation: op }),
      toClientView: (op) => toClientView(op),
      persistOperations: async () => {},
      logError: () => {},
      scheduleEnvironmentOperation: (_instanceId, op) => {
        capturedOp = deletions.scheduled(op);
        void runEnvironmentDeletion(capturedOp, {
          deleteRadiusEnvironment: async () => ({ outcome: "deleted" }),
          removeAwsDeployIdentityLock: async () => {
            throw new Error("Unexpected lock removal");
          },
          readRepositoryId: async () => 42,
          removeAwsEnvironmentAccess: access.remove,
          readGitHubEnvironmentExists: async () => false,
          deleteStatePackage: async () => "deleted",
          reportStatePackageDeletionFailure: async () => {},
          recordRadiusEnvironmentDeleted: async () => {
            awsCommands.push(["github", "record-deleted"]);
            return "recorded";
          },
          readRadiusEnvironmentDeleted: async () => {
            awsCommands.push(["github", "read-deleted"]);
            return "not_recorded";
          },
          readAwsEnvironmentPolicy: async () => {
            throw new Error("unexpected AWS policy read");
          },
          withCredentialProvenanceLock: async () => {
            throw new Error("unexpected credential lock");
          },
          runAz: async () => {
            throw new Error("unexpected az");
          },
          readAzureIdentity: async () => {
            throw new Error("unexpected Azure identity read");
          },
          readCredentialProvenance: () => [],
          removeCredentialProvenance: async () => {},
          clearEnvironmentCredentialProvenance: async () => {},
          deleteGitHubEnvironment: async () => {
            awsCommands.push(["github", "delete-environment"]);
            return { outcome: "deleted" };
          },
          persist: async () => {},
          errorMessage: (error) =>
            error instanceof Error ? error.message : String(error)
        })
          .catch(() => {})
          .finally(() => runnerFinished.resolve());
        return true;
      }
    };
    const harness = await start(listingScript("7\tdev"), deleteDeps);

    const response = await fetch(`${harness.baseUrl}/api/delete-environment`, {
      method: "POST",
      headers: browserHeaders(harness.baseUrl),
      body: JSON.stringify({ repo: REPO, environment: "dev" })
    });
    expect(response.status).toBe(202);
    await runnerFinished.promise;

    expect(capturedOp?.failure).toBeNull();
    expect(capturedOp?.state).toBe("succeeded");
    expect(awsCommands).toContainEqual([
      "eks",
      "delete-access-entry",
      "--cluster-name",
      "shop",
      "--principal-arn",
      roleArn,
      "--region",
      "us-west-2"
    ]);
    expect(
      capturedOp?.steps
        ?.filter((step) => step.stage === STAGE_DELETE_AWS_ROLE_ACCESS)
        .map((step) => step.label)
    ).toEqual(
      expect.arrayContaining([
        `Removed trust subject ${dev}`,
        `Removed policy ${awsEnvironmentPolicyName(42, "dev")}`,
        `Removed access entry for ${role} on shop`,
        `Kept IAM role ${role}`
      ])
    );
    // The GitHub environment is deleted while the deploy identity is locked.
    const order = awsCommands.map((args) => args.slice(0, 2).join(" "));
    expect(order.indexOf("github delete-environment")).toBeGreaterThan(
      order.indexOf("eks delete-access-entry")
    );
    expect(order.indexOf("github delete-environment")).toBeLessThan(
      order.indexOf("iam delete-policy")
    );
    // Recorded before the first AWS change, for a deletion in another session.
    expect(order.indexOf("github record-deleted")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("github record-deleted")).toBeLessThan(
      order.indexOf("iam delete-role-policy")
    );
  });
});

// The listing is assembled from many `gh` calls, and the browser asks for it the
// moment a rollback is accepted — while the setup's verify run is still
// incomplete, so the row reads **Pending**. The rollback then deletes the
// environment underneath that in-flight request. Without a guard, the listing
// finishes afterwards and writes the environment it read back into the cache it
// just invalidated, and the picker hands the customer the rolled-back
// environment for a full TTL, exactly when the panel says the rollback is done.
describe("a listing already in flight when the environment is removed", () => {
  const STATUSES_PATH = "/repos/octo/app/deployments/100/statuses?per_page=1";

  /** The listing while the setup's verify run has not completed: a Pending row. */
  function pendingListingScript(environments: string): CliScript {
    return {
      ...listingScript(environments),
      ["/repos/octo/app/actions/workflows/radius-verify-credentials.yml/runs?per_page=100"]:
        { stdout: "42\tin_progress\t" }
    };
  }

  it("is never cached when the rollback removed the environment meanwhile", async () => {
    const harness = await start(pendingListingScript("7\tdev"));
    const held = harness.holdPath(STATUSES_PATH);
    const inFlight = harness.list();
    // The listing has read the repository's environments and is part-way
    // through resolving their statuses when the rollback deletes one.
    await held.reached;

    const cleanup = await cleanupGitHubEnvironmentArtifact(
      rolledBackOperation(),
      {
        attempt: 1,
        runDeleteEnvironment: async () => {},
        readEnvironment: environmentReader(false),
        invalidateEnvironmentListing: (repo) => {
          harness.invalidate(repo);
        }
      }
    );
    held.release();
    const stale = await inFlight;

    expect(cleanup.results).toMatchObject([
      { artifactType: "github_environment", outcome: "deleted" }
    ]);
    // The in-flight request still answers with what it actually read — it is
    // not rewritten after the fact — but that reading is already history.
    expect(statuses(stale.body)).toEqual(["pending"]);
    expect(harness.cache.get(REPO)).toBeUndefined();

    harness.setScript(pendingListingScript(""));
    const after = await harness.list();
    expect(names(after.body)).toEqual([]);
  });

  it("is never cached when the delete flow removed the environment meanwhile", async () => {
    const harness = await start(pendingListingScript("7\tdev"));
    const held = harness.holdPath(STATUSES_PATH);
    const inFlight = harness.list();
    await held.reached;

    const outcome = await deleteGitHubEnvironmentIdempotent(REPO, "dev", {
      runGh: async () => ({ code: 0 }),
      invalidateEnvListCache: (repo) => {
        harness.invalidate(repo);
      }
    });
    held.release();
    await inFlight;

    expect(outcome).toEqual({ outcome: "deleted" });
    expect(harness.cache.get(REPO)).toBeUndefined();

    harness.setScript(pendingListingScript(""));
    expect(names((await harness.list()).body)).toEqual([]);
  });

  it("is cached as usual when nothing removed the environment meanwhile", async () => {
    const harness = await start(pendingListingScript("7\tdev"));
    const held = harness.holdPath(STATUSES_PATH);
    const inFlight = harness.list();
    await held.reached;

    held.release();
    const listed = await inFlight;

    expect(statuses(listed.body)).toEqual(["pending"]);
    expect(harness.cache.get(REPO)).toMatchObject({ at: 0 });
    // A repeat request inside the TTL is still served from that cache: the
    // guard refuses a stale write, it does not disable caching.
    harness.setScript(pendingListingScript(""));
    expect(names((await harness.list()).body)).toEqual(["dev"]);
  });
});
