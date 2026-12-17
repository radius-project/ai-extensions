import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AWS_BICEP_TYPES, AWS_RADIUS_TYPES } from "@radius-project/core";
import {
  STAGING_DIR_PREFIX,
  STAGING_RUN_RECORD
} from "@radius-project/core/modeling";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../.."
);
const script = path.join(
  root,
  "extensions",
  "radius",
  "skills",
  "radius-app-bicep",
  "scripts",
  "show-radius-type.mjs"
);
const fixtureRoot = path.join(
  root,
  "packages",
  "adapter-canvas",
  "test",
  "fixtures",
  "radius-type-definition"
);
const fixtureTypePath = path.join(
  "radius",
  "radius.test",
  "2025-08-01-preview",
  "types.json"
);
const resolver = await import(pathToFileURL(script).href);
const temporaryDirectories = new Set<string>();
const commit = "0123456789abcdef0123456789abcdef01234567";
const identity = {
  release: "v0.60.0",
  version: "v0.60.0",
  commit,
  extension: "br:biceptypes.azurecr.io/radius:0.60"
};
const managedVersion = {
  release: identity.release,
  version: identity.version,
  commit: identity.commit
};
const generatedRoot = "https://raw.githubusercontent.com/radius-project/radius";
const fixtureIndex = JSON.parse(
  fs.readFileSync(path.join(fixtureRoot, "index.json"), "utf8")
);
const fixtureTypes = JSON.parse(
  fs.readFileSync(path.join(fixtureRoot, fixtureTypePath), "utf8")
);
const fixtureDefaults = fs.readFileSync(
  path.join(fixtureRoot, "defaults.yaml"),
  "utf8"
);
const fixtureRecipePack = fs.readFileSync(
  path.join(fixtureRoot, "aks-recipepack.bicep"),
  "utf8"
);
const fixturePostgreSqlRecipeDefinition = fs
  .readFileSync(path.join(fixtureRoot, "postgresql-recipe.bicep"), "utf8")
  .trimEnd();
// Immutable snapshot of radius-project/resource-types-contrib main on 2026-08-30.
const resourceTypesContribCommit = "d35ca390587661117a45a37bc2916f7aebf11428";
const defaultsPath = "deploy/manifest/defaults.yaml";
const recipePackPath = "recipe-packs/azure/aks-recipepack.bicep";
const azureAksRecipePackPath = "recipe-packs/azure-aks/azure-aks.bicep";
const defaultsCachePath = "managed-recipes/defaults.json";
const recipePackCachePath = `managed-recipes/azure/${resourceTypesContribCommit}/aks-recipepack.json`;
const avmManifestUrl =
  "https://mcr.microsoft.com/v2/bicep/avm/res/db-for-postgre-sql/flexible-server/manifests/0.15.2";
const offlineNetwork = `data:text/javascript,${encodeURIComponent(
  "globalThis.fetch = async () => { throw new Error('Offline test: network disabled'); };"
)}`;

assert.ok(fs.existsSync(script), `resolver script not found: ${script}`);

afterEach(() => {
  for (const directory of temporaryDirectories) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "radius-type-"));
  temporaryDirectories.add(directory);
  return directory;
}

const SAVED_LINE =
  "Full JSON, with the schemas, the Recipe pack, and each implementation template, in a temporary file that needs no cleanup: ";

// The line before the path, so that an agent can read the saved file without
// guessing its layout.
// The path that the command prints last, removed after the test. The contract
// is read like the stdout JSON that it replaced.
function savedPath(stdout: string): string {
  const last = stdout.trimEnd().split("\n").at(-1) ?? "";
  expect(last.startsWith(SAVED_LINE), stdout).toBe(true);
  const file = last.slice(SAVED_LINE.length);
  temporaryDirectories.add(path.dirname(file));
  return file;
}

function savedContract(stdout: string) {
  return JSON.parse(fs.readFileSync(savedPath(stdout), "utf8"));
}

function stagingDirectory(root = temporaryDirectory()): string {
  const directory = path.join(root, ".radius", `${STAGING_DIR_PREFIX}test`);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, STAGING_RUN_RECORD),
    JSON.stringify({
      version: 1,
      runId: "test",
      startedAt: "2026-01-01T00:00:00.000Z",
      baseline: {}
    })
  );
  return directory;
}

function managedIdentityOptions({
  radiusIdentity = managedVersion,
  runRadImpl = vi.fn(() =>
    Promise.resolve({
      stdout: JSON.stringify(radiusIdentity),
      stderr: ""
    })
  )
} = {}) {
  return {
    env: { ...process.env, RADIUS_RAD_BINARY: process.execPath },
    home: temporaryDirectory(),
    runRadImpl
  };
}

function cacheFile(
  cacheRoot: string,
  relativePath: string,
  cacheCommit = commit
): string {
  return path.join(cacheRoot, cacheCommit, ...relativePath.split("/"));
}

function seedCache(cacheRoot: string, cacheCommit = commit): void {
  const indexPath = cacheFile(cacheRoot, "index.json", cacheCommit);
  const typesPath = cacheFile(cacheRoot, fixtureTypePath, cacheCommit);
  const defaultsCache = cacheFile(cacheRoot, defaultsCachePath, cacheCommit);
  const recipePackCache = cacheFile(
    cacheRoot,
    recipePackCachePath,
    cacheCommit
  );
  fs.mkdirSync(path.dirname(indexPath), { recursive: true });
  fs.mkdirSync(path.dirname(typesPath), { recursive: true });
  fs.mkdirSync(path.dirname(defaultsCache), { recursive: true });
  fs.mkdirSync(path.dirname(recipePackCache), { recursive: true });
  fs.copyFileSync(path.join(fixtureRoot, "index.json"), indexPath);
  fs.copyFileSync(path.join(fixtureRoot, fixtureTypePath), typesPath);
  fs.writeFileSync(defaultsCache, JSON.stringify(fixtureDefaults));
  fs.writeFileSync(recipePackCache, JSON.stringify(fixtureRecipePack));
}

function fixtureFetch(
  calls: string[],
  {
    defaults = fixtureDefaults,
    recipePack = fixtureRecipePack
  }: { defaults?: string; recipePack?: string } = {}
) {
  return async (url: string) => {
    calls.push(url);
    if (url.endsWith(`/${defaultsPath}`)) {
      return new Response(defaults, {
        status: 200,
        headers: { "content-type": "text/plain" }
      });
    }
    if (
      url.endsWith(`/${resourceTypesContribCommit}/${recipePackPath}`) ||
      url.endsWith(`/${resourceTypesContribCommit}/${azureAksRecipePackPath}`)
    ) {
      return new Response(recipePack, {
        status: 200,
        headers: { "content-type": "text/plain" }
      });
    }
    const value =
      url.endsWith("/index.json") ? fixtureIndex
      : url.endsWith(`/${fixtureTypePath.replaceAll(path.sep, "/")}`) ?
        fixtureTypes
      : null;
    return new Response(JSON.stringify(value), {
      status: value === null ? 404 : 200,
      headers: { "content-type": "application/json" }
    });
  };
}

describe("resource selection and release identity", () => {
  it("parses exact predefined selectors", () => {
    expect(
      resolver.parseResourceSelector("Radius.Data/postgreSqlDatabases")
    ).toEqual({
      type: "Radius.Data/postgreSqlDatabases",
      apiVersion: undefined
    });
    expect(
      resolver.parseResourceSelector(
        "Radius.Data/postgreSqlDatabases@2025-08-01-preview"
      )
    ).toEqual({
      type: "Radius.Data/postgreSqlDatabases",
      apiVersion: "2025-08-01-preview"
    });
    expect(
      resolver.parseResourceSelector(
        "Radius.Company1.Data2/widgets@2025-08-01-preview"
      )
    ).toEqual({
      type: "Radius.Company1.Data2/widgets",
      apiVersion: "2025-08-01-preview"
    });
    expect(() =>
      resolver.parseResourceSelector("Radius.Resources/widgets")
    ).toThrow(/Invalid predefined/u);
    for (const invalid of [
      "radius.data/postgreSqlDatabases",
      "Radius.Core./applications",
      "Radius.Core..Preview/applications",
      "Radius./applications",
      "Radius.1Core/applications"
    ]) {
      expect(() => resolver.parseResourceSelector(invalid)).toThrow(
        /Invalid predefined/u
      );
    }
  });

  it("selects only a unique or explicit API version", () => {
    const selected = resolver.selectResource(fixtureIndex, {
      type: "Radius.Data/postgreSqlDatabases"
    });
    expect(selected.apiVersion).toBe("2025-08-01-preview");

    const ambiguous = structuredClone(fixtureIndex);
    ambiguous.resources["Radius.Data/postgreSqlDatabases@2026-01-01"] =
      ambiguous.resources["Radius.Data/postgreSqlDatabases@2025-08-01-preview"];
    expect(() =>
      resolver.selectResource(ambiguous, {
        type: "Radius.Data/postgreSqlDatabases"
      })
    ).toThrow(/multiple API versions.*2025-08-01-preview, 2026-01-01/u);
    expect(() =>
      resolver.selectResource(fixtureIndex, {
        type: "Radius.Data/postgreSqlDatabases",
        apiVersion: "2026-01-01"
      })
    ).toThrow(/unavailable.*Available versions/u);
    expect(() =>
      resolver.selectResource(fixtureIndex, {
        type: "Radius.Data/neo4jDatabases"
      })
    ).toThrow(
      /^Definition for resource type "Radius\.Data\/neo4jDatabases" was not found in the generated catalog for this Radius release\.$/u
    );
    expect(() =>
      resolver.selectResource(fixtureIndex, {
        type: "Radius.Data/neo4jDatabases",
        apiVersion: "2025-08-01-preview"
      })
    ).toThrow(
      /^Definition for resource type "Radius\.Data\/neo4jDatabases" was not found in the generated catalog for this Radius release\.$/u
    );
  });

  it("uses the shared canonical release policy", () => {
    expect(resolver.deriveExtensionReference("0.60.0")).toBe(
      "br:biceptypes.azurecr.io/radius:0.60"
    );
    expect(resolver.deriveExtensionReference("v0.61.0-rc.1")).toBe(
      "br:biceptypes.azurecr.io/radius:0.61.0-rc.1"
    );
    expect(() => resolver.deriveExtensionReference("pr-720")).toThrow(
      /pull-request.*no Radius Bicep types.*published/iu
    );
  });

  it("parses the canonical release identity used by production", () => {
    expect(
      resolver.parseRadiusIdentity(
        JSON.stringify({
          release: "v0.60.0",
          commit
        })
      )
    ).toEqual({
      release: "v0.60.0",
      commit,
      extension: identity.extension
    });
    expect(
      resolver.parseRadiusIdentity(
        JSON.stringify({
          release: "v0.61.0-rc.1",
          version: "v9.9.9-1-gdeadbee",
          commit
        })
      ).extension
    ).toBe("br:biceptypes.azurecr.io/radius:0.61.0-rc.1");
    expect(
      resolver.parseRadiusIdentity(
        JSON.stringify({
          cli: {
            release: "v0.60.0",
            commit
          }
        })
      )
    ).toEqual({
      release: "v0.60.0",
      commit,
      extension: identity.extension
    });
    expect(() =>
      resolver.parseRadiusIdentity(
        JSON.stringify({
          release: "v0.60.0",
          commit: commit.slice(0, 12)
        })
      )
    ).toThrow(/not a full 40-character SHA/u);
  });

  it.each([
    ["empty top-level release", { release: "", commit }, "release"],
    ["whitespace top-level release", { release: " \t ", commit }, "release"],
    ["empty nested release", { cli: { release: "", commit } }, "release"],
    [
      "whitespace nested release",
      { cli: { release: " \n ", commit } },
      "release"
    ],
    ["empty top-level commit", { release: "v0.60.0", commit: "" }, "commit"],
    [
      "whitespace top-level commit",
      { release: "v0.60.0", commit: " \t " },
      "commit"
    ],
    [
      "empty nested commit",
      { cli: { release: "v0.60.0", commit: "" } },
      "commit"
    ],
    [
      "whitespace nested commit",
      { cli: { release: "v0.60.0", commit: " \n " } },
      "commit"
    ]
  ])("rejects an %s", (_label, value, field) => {
    expect(() => resolver.parseRadiusIdentity(JSON.stringify(value))).toThrow(
      `missing "${field}"`
    );
  });

  it("rejects malformed or incomplete managed Radius identities", () => {
    for (const [output, expected] of [
      ["not-json", /invalid version JSON/u],
      ["[]", /must be an object/u],
      [JSON.stringify({ commit }), /missing "release"/u],
      [JSON.stringify({ version: "v0.60.0", commit }), /missing "release"/u],
      [JSON.stringify({ release: "v0.60.0" }), /missing "commit"/u]
    ] as const) {
      expect(() => resolver.parseRadiusIdentity(output)).toThrow(expected);
    }
    expect(() => resolver.deriveExtensionReference(undefined)).toThrow(
      /Unsupported Radius release/u
    );
  });

  it("allows edge from an executable RADIUS_RAD_BINARY override and warns that edge is mutable", async () => {
    const cacheRoot = temporaryDirectory();
    const warn = vi.fn();
    seedCache(cacheRoot);

    const contract = await resolver.resolveRadiusTypes(
      ["Radius.Core/applications"],
      {
        ...managedIdentityOptions({
          radiusIdentity: {
            release: "edge",
            version: "deadbee",
            commit
          }
        }),
        cacheRoot,
        fetchImpl: fixtureFetch([]),
        warn
      }
    );

    expect(contract.extension).toBe(
      "br:ghcr.io/radius-project/bicep-types-radius:edge"
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/mutable.*:edge.*may not match.*binary/iu)
    );
  });

  it("accepts only safe generated index references", () => {
    expect(
      resolver.parseIndexReference(
        "radius/radius.data/2025-08-01-preview/types.json#/66"
      )
    ).toEqual({
      relativePath: "radius/radius.data/2025-08-01-preview/types.json",
      index: 66
    });
    for (const invalid of [
      "/radius/types.json#/1",
      "radius/../types.json#/1",
      "radius\\types.json#/1",
      "https://example.com/types.json#/1",
      "radius/types.json#/x"
    ]) {
      expect(() => resolver.parseIndexReference(invalid)).toThrow();
    }
    expect(() =>
      resolver.parseIndexReference(`radius/types.json#/${"9".repeat(400)}`)
    ).toThrow(/invalid/u);
  });

  it("validates the generated index shape and selected entry", () => {
    for (const invalid of [null, [], {}, { resources: [] }]) {
      expect(() =>
        resolver.selectResource(invalid, { type: "Radius.Core/applications" })
      ).toThrow(/must be an object/u);
    }
    expect(() =>
      resolver.selectResource(
        {
          resources: {
            "Radius.Core/applications@2025-08-01-preview": null
          }
        },
        {
          type: "Radius.Core/applications",
          apiVersion: "2025-08-01-preview"
        }
      )
    ).toThrow(/unavailable/u);
    expect(() =>
      resolver.selectResource(
        { resources: {} },
        {
          type: "Radius.Core/applications",
          apiVersion: "2025-08-01-preview"
        }
      )
    ).toThrow(
      /^Definition for resource type "Radius\.Core\/applications" was not found in the generated catalog for this Radius release\.$/u
    );
  });

  it("preserves inline comments on Recipe boundaries", async () => {
    const source = `resource recipes 'Radius.Core/recipePacks@2025-08-01-preview' = {
  properties: {
    recipes: {
      'Radius.Data/postgreSqlDatabases': { // PostgreSQL default
        kind: 'bicep'
        source: 'example.azurecr.io/postgresql:1.0.0'
      } // end PostgreSQL
    }
  }
}`;

    const contract = await resolver.resolveRadiusTypes(
      ["Radius.Data/postgreSqlDatabases"],
      {
        ...managedIdentityOptions(),
        cacheRoot: temporaryDirectory(),
        fetchImpl: fixtureFetch([], { recipePack: source })
      }
    );

    expect(contract.resources[0].recipe.definition).toContain(
      "} // end PostgreSQL"
    );
  });
});

describe("network and cache behavior", () => {
  it("retries retryable responses once", async () => {
    let attempts = 0;
    const delays: number[] = [];
    const result = await resolver.fetchJson(
      `https://raw.githubusercontent.com/radius-project/radius/${commit}/index.json`,
      {
        fetchImpl: async () => {
          attempts += 1;
          return new Response(attempts === 1 ? "busy" : '{"ok":true}', {
            status: attempts === 1 ? 500 : 200
          });
        },
        sleep: async (milliseconds: number) => delays.push(milliseconds)
      }
    );
    expect(attempts).toBe(2);
    expect(delays).toEqual([300]);
    expect(result.value).toEqual({ ok: true });
  });

  it("uses the default retry clock", async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const pending = resolver.fetchJson(
        `https://raw.githubusercontent.com/radius-project/radius/${commit}/default-clock.json`,
        {
          fetchImpl: async () => {
            attempts += 1;
            return new Response(attempts === 1 ? "busy" : '{"ok":true}', {
              status: attempts === 1 ? 500 : 200
            });
          }
        }
      );
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toMatchObject({ value: { ok: true } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry ordinary 4xx responses", async () => {
    let attempts = 0;
    await expect(
      resolver.fetchJson(
        `https://raw.githubusercontent.com/radius-project/radius/${commit}/missing.json`,
        {
          fetchImpl: async () => {
            attempts += 1;
            return new Response("missing", { status: 404 });
          }
        }
      )
    ).rejects.toThrow(/HTTP 404/u);
    expect(attempts).toBe(1);
  });

  it("allows only the pinned HTTPS source and rejects redirects", async () => {
    const fetchImpl = vi.fn();
    for (const url of [
      "https://evil.example.com/index.json",
      "http://raw.githubusercontent.com/radius-project/radius/index.json"
    ]) {
      await expect(resolver.fetchJson(url, { fetchImpl })).rejects.toThrow(
        /unsupported source URL/u
      );
    }
    expect(fetchImpl).not.toHaveBeenCalled();

    let attempts = 0;
    const redirected = new Response('{"ok":true}', { status: 200 });
    Object.defineProperty(redirected, "redirected", { value: true });
    await expect(
      resolver.fetchJson(
        `https://raw.githubusercontent.com/radius-project/radius/${commit}/redirected.json`,
        {
          fetchImpl: async () => {
            attempts += 1;
            return redirected;
          }
        }
      )
    ).rejects.toThrow(/redirected unexpectedly/u);
    expect(attempts).toBe(1);
  });

  it("bounds responses before and while reading the body", async () => {
    let bodyRead = false;
    await expect(
      resolver.fetchJson(
        `https://raw.githubusercontent.com/radius-project/radius/${commit}/declared-large.json`,
        {
          maxBytes: 4,
          fetchImpl: async () => ({
            redirected: false,
            ok: true,
            status: 200,
            headers: new Headers({ "content-length": "50000" }),
            body: {
              getReader: () => {
                bodyRead = true;
                throw new Error("body must not be read");
              }
            }
          })
        }
      )
    ).rejects.toThrow(/exceeded 4 bytes/u);
    expect(bodyRead).toBe(false);

    await expect(
      resolver.fetchJson(
        `https://raw.githubusercontent.com/radius-project/radius/${commit}/streamed-large.json`,
        {
          maxBytes: 4,
          fetchImpl: async () => new Response("12345", { status: 200 })
        }
      )
    ).rejects.toThrow(/exceeded 4 bytes/u);

    const result = await resolver.fetchJson(
      `https://raw.githubusercontent.com/radius-project/radius/${commit}/sized.json`,
      {
        maxBytes: 11,
        fetchImpl: async () =>
          new Response('{"ok":true}', {
            status: 200,
            headers: { "content-length": "11" }
          })
      }
    );
    expect(result.value).toEqual({ ok: true });

    await expect(
      resolver.fetchJson(
        `https://raw.githubusercontent.com/radius-project/radius/${commit}/empty.json`,
        {
          fetchImpl: async () => new Response(null, { status: 200 })
        }
      )
    ).rejects.toThrow(/invalid JSON/u);
  });

  it("treats invalid JSON as permanent and retries transient transport failures", async () => {
    let invalidAttempts = 0;
    await expect(
      resolver.fetchJson(
        `https://raw.githubusercontent.com/radius-project/radius/${commit}/invalid.json`,
        {
          fetchImpl: async () => {
            invalidAttempts += 1;
            return new Response("not-json", { status: 200 });
          }
        }
      )
    ).rejects.toThrow(/invalid JSON/u);
    expect(invalidAttempts).toBe(1);

    let transportAttempts = 0;
    const transportDelays: number[] = [];
    const result = await resolver.fetchJson(
      `https://raw.githubusercontent.com/radius-project/radius/${commit}/transient.json`,
      {
        fetchImpl: async () => {
          transportAttempts += 1;
          if (transportAttempts === 1) throw new Error("connection reset");
          return new Response('{"ok":true}', { status: 200 });
        },
        sleep: async (milliseconds: number) =>
          transportDelays.push(milliseconds)
      }
    );
    expect(transportAttempts).toBe(2);
    expect(transportDelays).toEqual([300]);
    expect(result.value).toEqual({ ok: true });
  });

  it.each([408, 429])("retries HTTP %s once", async (status) => {
    let attempts = 0;
    const delays: number[] = [];
    const result = await resolver.fetchJson(
      `https://raw.githubusercontent.com/radius-project/radius/${commit}/${status}.json`,
      {
        fetchImpl: async () => {
          attempts += 1;
          return new Response(attempts === 1 ? "retry" : '{"ok":true}', {
            status: attempts === 1 ? status : 200
          });
        },
        sleep: async (milliseconds: number) => delays.push(milliseconds)
      }
    );
    expect(attempts).toBe(2);
    expect(delays).toEqual([300]);
    expect(result.value).toEqual({ ok: true });
  });

  it.each([
    ["2", 2_000],
    ["60", 5_000],
    ["invalid", 300],
    ["0", 300]
  ])("honors a bounded Retry-After value %s", async (retryAfter, expected) => {
    let attempts = 0;
    const delays: number[] = [];
    await resolver.fetchJson(
      `https://raw.githubusercontent.com/radius-project/radius/${commit}/rate-limit.json`,
      {
        fetchImpl: async () => {
          attempts += 1;
          return new Response(attempts === 1 ? "retry" : '{"ok":true}', {
            status: attempts === 1 ? 429 : 200,
            headers: attempts === 1 ? { "retry-after": retryAfter } : undefined
          });
        },
        sleep: async (milliseconds: number) => delays.push(milliseconds)
      }
    );
    expect(delays).toEqual([expected]);
  });

  it("honors an HTTP-date Retry-After value", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-26T00:00:00.000Z"));
    try {
      let attempts = 0;
      const delays: number[] = [];
      await resolver.fetchJson(
        `https://raw.githubusercontent.com/radius-project/radius/${commit}/dated-rate-limit.json`,
        {
          fetchImpl: async () => {
            attempts += 1;
            return new Response(attempts === 1 ? "retry" : '{"ok":true}', {
              status: attempts === 1 ? 429 : 200,
              headers:
                attempts === 1 ?
                  { "retry-after": "Wed, 26 Aug 2026 00:00:02 GMT" }
                : undefined
            });
          },
          sleep: async (milliseconds: number) => delays.push(milliseconds)
        }
      );
      expect(delays).toEqual([2_000]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds timed-out requests", async () => {
    let attempts = 0;
    await expect(
      resolver.fetchJson(
        `https://raw.githubusercontent.com/radius-project/radius/${commit}/slow.json`,
        {
          timeoutMs: 5,
          fetchImpl: async (_url: string, options: RequestInit) => {
            attempts += 1;
            return await new Promise((_resolve, reject) => {
              options.signal?.addEventListener("abort", () => {
                reject(new DOMException("aborted", "AbortError"));
              });
            });
          }
        }
      )
    ).rejects.toThrow(/timed out/u);
    expect(attempts).toBe(1);
  });

  it("keeps cached schemas and registration when implementation evidence is offline", async () => {
    const cacheRoot = temporaryDirectory();
    seedCache(cacheRoot);
    const contract = await resolver.resolveRadiusTypes(
      ["Radius.Data/postgreSqlDatabases"],
      {
        ...managedIdentityOptions(),
        cacheRoot,
        fetchImpl: async () => {
          throw new Error("network should not be used");
        }
      }
    );
    expect(contract.resources[0].apiVersion).toBe("2025-08-01-preview");
    expect(contract.resources[0].schema.properties.application).toBeUndefined();
    expect(contract.resources[0].recipe).toEqual({
      status: "available",
      provenance: "managed-release-default",
      recipePack: "azure",
      repository: "radius-project/resource-types-contrib",
      commit: resourceTypesContribCommit,
      path: recipePackPath,
      definition: fixturePostgreSqlRecipeDefinition,
      packDefinition: fixtureRecipePack,
      implementation: {
        status: "unavailable",
        message: expect.stringContaining("supply the exact implementation")
      }
    });
  });

  it("resolves the azure-aks Recipe pack entry from newer Radius releases", async () => {
    const cacheRoot = temporaryDirectory();
    const calls: string[] = [];
    const defaults = fixtureDefaults.replace(
      "  - name: azure\n",
      "  - name: azure-aks\n"
    );
    expect(defaults).not.toBe(fixtureDefaults);

    const contract = await resolver.resolveRadiusTypes(
      ["Radius.Data/postgreSqlDatabases"],
      {
        ...managedIdentityOptions(),
        cacheRoot,
        fetchImpl: fixtureFetch(calls, { defaults })
      }
    );

    expect(calls).toContain(
      `https://raw.githubusercontent.com/radius-project/resource-types-contrib/${resourceTypesContribCommit}/${azureAksRecipePackPath}`
    );
    expect(calls).not.toContain(
      `https://raw.githubusercontent.com/radius-project/resource-types-contrib/${resourceTypesContribCommit}/${recipePackPath}`
    );
    expect(contract.resources[0].recipe).toEqual({
      status: "available",
      provenance: "managed-release-default",
      recipePack: "azure-aks",
      repository: "radius-project/resource-types-contrib",
      commit: resourceTypesContribCommit,
      path: azureAksRecipePackPath,
      definition: fixturePostgreSqlRecipeDefinition,
      packDefinition: fixtureRecipePack,
      implementation: {
        status: "unavailable",
        message: expect.stringContaining("HTTP 404")
      }
    });
    expect(
      fs.existsSync(
        cacheFile(
          cacheRoot,
          `managed-recipes/azure-aks/${resourceTypesContribCommit}/azure-aks.json`
        )
      )
    ).toBe(true);
  });

  it("replaces a malformed managed Recipe defaults cache entry", async () => {
    const cacheRoot = temporaryDirectory();
    seedCache(cacheRoot);
    fs.writeFileSync(cacheFile(cacheRoot, defaultsCachePath), "{}");
    const calls: string[] = [];

    const contract = await resolver.resolveRadiusTypes(
      ["Radius.Data/postgreSqlDatabases"],
      {
        ...managedIdentityOptions(),
        cacheRoot,
        fetchImpl: fixtureFetch(calls)
      }
    );

    expect(calls).toEqual([
      `${generatedRoot}/${commit}/${defaultsPath}`,
      avmManifestUrl
    ]);
    expect(contract.resources[0].recipe.status).toBe("available");
  });

  it("resolves definitions when an unreadable cache entry cannot be removed", async () => {
    const cacheRoot = temporaryDirectory();
    seedCache(cacheRoot);
    const indexPath = cacheFile(cacheRoot, "index.json");
    fs.rmSync(indexPath);
    fs.mkdirSync(indexPath);
    const sentinel = path.join(indexPath, "keep.txt");
    fs.writeFileSync(sentinel, "keep");
    const calls: string[] = [];
    const warnings: string[] = [];

    const contract = await resolver.resolveRadiusTypes(
      ["Radius.Core/applications"],
      {
        ...managedIdentityOptions(),
        cacheRoot,
        fetchImpl: fixtureFetch(calls),
        warn: (warning: string) => warnings.push(warning)
      }
    );

    expect(contract.resources[0].type).toBe("Radius.Core/applications");
    expect(calls).toEqual([
      `${generatedRoot}/${commit}/hack/bicep-types-radius/generated/index.json`
    ]);
    expect(warnings).toEqual([
      expect.stringContaining("could not cache Radius definitions")
    ]);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("keep");
    expect(
      fs
        .readdirSync(path.dirname(indexPath))
        .filter((name) => name.endsWith(".tmp"))
    ).toEqual([]);
  });

  it("replaces a malformed Azure Recipe-pack cache entry", async () => {
    const cacheRoot = temporaryDirectory();
    seedCache(cacheRoot);
    fs.writeFileSync(
      cacheFile(cacheRoot, recipePackCachePath),
      JSON.stringify("not a Recipe pack")
    );
    const calls: string[] = [];

    const contract = await resolver.resolveRadiusTypes(
      ["Radius.Data/postgreSqlDatabases"],
      {
        ...managedIdentityOptions(),
        cacheRoot,
        fetchImpl: fixtureFetch(calls)
      }
    );

    expect(calls).toEqual([
      `https://raw.githubusercontent.com/radius-project/resource-types-contrib/${resourceTypesContribCommit}/${recipePackPath}`,
      avmManifestUrl
    ]);
    expect(contract.resources[0].recipe.status).toBe("available");
  });

  it("retains the active and most recent previous commit caches", async () => {
    const cacheRoot = temporaryDirectory();
    seedCache(cacheRoot);
    const previousCommit = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const staleCommit = "cccccccccccccccccccccccccccccccccccccccc";
    const commitNamedFile = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const previousDirectory = path.join(cacheRoot, previousCommit);
    const staleDirectory = path.join(cacheRoot, staleCommit);
    const unrelatedDirectory = path.join(cacheRoot, "local-notes");
    const unrelatedFile = path.join(cacheRoot, commitNamedFile);
    fs.mkdirSync(previousDirectory);
    fs.writeFileSync(path.join(previousDirectory, "index.json"), "{}");
    fs.mkdirSync(staleDirectory);
    fs.writeFileSync(path.join(staleDirectory, "index.json"), "{}");
    fs.utimesSync(previousDirectory, new Date(2_000), new Date(2_000));
    fs.utimesSync(staleDirectory, new Date(1_000), new Date(1_000));
    fs.mkdirSync(unrelatedDirectory);
    fs.writeFileSync(unrelatedFile, "keep");

    await resolver.resolveRadiusTypes(["Radius.Core/applications"], {
      ...managedIdentityOptions(),
      cacheRoot,
      fetchImpl: async () => {
        throw new Error("network should not be used");
      }
    });

    expect(fs.existsSync(staleDirectory)).toBe(false);
    expect(fs.existsSync(previousDirectory)).toBe(true);
    expect(fs.existsSync(path.join(cacheRoot, commit))).toBe(true);
    expect(fs.existsSync(unrelatedDirectory)).toBe(true);
    expect(fs.readFileSync(unrelatedFile, "utf8")).toBe("keep");
  });

  it("keeps the release cache that an AWS run reads its Recipes from", async () => {
    const cacheRoot = temporaryDirectory();
    seedCache(cacheRoot, AWS_RADIUS_TYPES.commit);
    seedCache(cacheRoot);
    const newer = path.join(cacheRoot, "a".repeat(40));
    const older = path.join(cacheRoot, "b".repeat(40));
    fs.mkdirSync(newer);
    fs.mkdirSync(older);
    fs.utimesSync(older, new Date(1_000), new Date(1_000));
    fs.utimesSync(
      path.join(cacheRoot, commit),
      new Date(2_000),
      new Date(2_000)
    );

    await resolver.resolveRadiusTypes(["Radius.Core/applications"], {
      ...managedIdentityOptions(),
      cacheRoot,
      provider: "aws",
      warn: () => {},
      fetchImpl: async () => {
        throw new Error("network should not be used");
      }
    });

    expect(fs.existsSync(path.join(cacheRoot, commit))).toBe(true);
    expect(fs.existsSync(path.join(cacheRoot, AWS_RADIUS_TYPES.commit))).toBe(
      true
    );
    expect(fs.existsSync(newer)).toBe(true);
    expect(fs.existsSync(older)).toBe(false);
  });

  it("lets two managed Radius versions reuse the same cache", async () => {
    const cacheRoot = temporaryDirectory();
    const previousCommit = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    seedCache(cacheRoot);
    seedCache(cacheRoot, previousCommit);
    const offline = async () => {
      throw new Error("network should not be used");
    };

    await resolver.resolveRadiusTypes(["Radius.Core/applications"], {
      ...managedIdentityOptions(),
      cacheRoot,
      fetchImpl: offline
    });
    await resolver.resolveRadiusTypes(["Radius.Core/applications"], {
      ...managedIdentityOptions({
        radiusIdentity: {
          release: identity.release,
          version: identity.version,
          commit: previousCommit
        }
      }),
      cacheRoot,
      fetchImpl: offline
    });

    expect(fs.existsSync(path.join(cacheRoot, commit))).toBe(true);
    expect(fs.existsSync(path.join(cacheRoot, previousCommit))).toBe(true);
  });

  it("preserves existing commit caches when a replacement index is unavailable", async () => {
    const cacheRoot = temporaryDirectory();
    const first = path.join(
      cacheRoot,
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    );
    const second = path.join(
      cacheRoot,
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    );
    fs.mkdirSync(first);
    fs.mkdirSync(second);

    await expect(
      resolver.resolveRadiusTypes(["Radius.Core/applications"], {
        ...managedIdentityOptions(),
        cacheRoot,
        fetchImpl: async () => {
          throw new Error("offline");
        },
        sleep: async () => {}
      })
    ).rejects.toThrow(/offline/u);

    expect(fs.existsSync(first)).toBe(true);
    expect(fs.existsSync(second)).toBe(true);
  });

  it("treats cache-pruning failures as non-fatal", async () => {
    const cacheRoot = temporaryDirectory();
    seedCache(cacheRoot);
    const previousCommit = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const staleCommit = "cccccccccccccccccccccccccccccccccccccccc";
    const previousDirectory = path.join(cacheRoot, previousCommit);
    const staleDirectory = path.join(cacheRoot, staleCommit);
    fs.mkdirSync(previousDirectory);
    fs.mkdirSync(staleDirectory);
    fs.utimesSync(previousDirectory, new Date(2_000), new Date(2_000));
    fs.utimesSync(staleDirectory, new Date(1_000), new Date(1_000));
    const warnings: string[] = [];

    const readdir = vi
      .spyOn(fs.promises, "readdir")
      .mockRejectedValueOnce(new Error("inspection denied"));
    try {
      const contract = await resolver.resolveRadiusTypes(
        ["Radius.Core/applications"],
        {
          ...managedIdentityOptions(),
          cacheRoot,
          fetchImpl: async () => {
            throw new Error("network should not be used");
          },
          warn: (warning: string) => warnings.push(warning)
        }
      );
      expect(contract.resources[0].type).toBe("Radius.Core/applications");
    } finally {
      readdir.mockRestore();
    }
    expect(warnings).toEqual([
      "Warning: could not inspect Radius definition cache: inspection denied"
    ]);

    const remove = vi
      .spyOn(fs.promises, "rm")
      .mockRejectedValueOnce(new Error("removal denied"));
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      const contract = await resolver.resolveRadiusTypes(
        ["Radius.Core/applications"],
        {
          ...managedIdentityOptions(),
          cacheRoot,
          fetchImpl: async () => {
            throw new Error("network should not be used");
          }
        }
      );
      expect(contract.resources[0].type).toBe("Radius.Core/applications");
      expect(consoleError).toHaveBeenCalledWith(
        `Warning: could not prune stale Radius definition cache "${staleCommit}": removal denied`
      );
    } finally {
      remove.mockRestore();
      consoleError.mockRestore();
    }
    expect(fs.existsSync(staleDirectory)).toBe(true);
  });

  it("keeps cache maintenance failures non-fatal and fail-safe", async () => {
    const cacheRoot = temporaryDirectory();
    seedCache(cacheRoot);
    const previousCommit = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const previousDirectory = path.join(cacheRoot, previousCommit);
    fs.mkdirSync(previousDirectory);
    const warnings: string[] = [];

    const update = vi
      .spyOn(fs.promises, "utimes")
      .mockRejectedValueOnce(new Error("timestamp denied"));
    const inspect = vi
      .spyOn(fs.promises, "stat")
      .mockRejectedValueOnce(new Error("stat denied"));
    try {
      const contract = await resolver.resolveRadiusTypes(
        ["Radius.Core/applications"],
        {
          ...managedIdentityOptions(),
          cacheRoot,
          fetchImpl: async () => {
            throw new Error("network should not be used");
          },
          warn: (warning: string) => warnings.push(warning)
        }
      );
      expect(contract.resources[0].type).toBe("Radius.Core/applications");
    } finally {
      update.mockRestore();
      inspect.mockRestore();
    }

    expect(warnings).toEqual([
      "Warning: could not update the active Radius definition cache: timestamp denied",
      `Warning: could not inspect Radius definition cache "${previousCommit}": stat denied`
    ]);
    expect(fs.existsSync(previousDirectory)).toBe(true);

    const absent = Object.assign(new Error("gone"), { code: "ENOENT" });
    const read = vi.spyOn(fs.promises, "readdir").mockRejectedValueOnce(absent);
    try {
      await resolver.resolveRadiusTypes(["Radius.Core/applications"], {
        ...managedIdentityOptions(),
        cacheRoot,
        fetchImpl: async () => {
          throw new Error("network should not be used");
        },
        warn: (warning: string) => warnings.push(warning)
      });
    } finally {
      read.mockRestore();
    }
    expect(warnings).toHaveLength(2);
  });

  it("resolves multiple types with one index and one namespace fetch", async () => {
    const cacheRoot = temporaryDirectory();
    const calls: string[] = [];
    const options = {
      ...managedIdentityOptions(),
      cacheRoot,
      fetchImpl: fixtureFetch(calls, {
        defaults: fixtureDefaults.replace(
          "recipePacks:",
          `  - name: Radius.Compute\n    ref: ${"b".repeat(40)}\nrecipePacks:`
        )
      })
    };
    const contract = await resolver.resolveRadiusTypes(
      ["Radius.Compute/containers", "Radius.Core/applications"],
      options
    );
    expect(calls).toHaveLength(5);
    expect(
      contract.resources.map((resource: { type: string }) => resource.type)
    ).toEqual(["Radius.Compute/containers", "Radius.Core/applications"]);
    expect(
      contract.resources.map(
        (resource: { recipe: { status: string } }) => resource.recipe.status
      )
    ).toEqual(["available", "notFound"]);
    await resolver.resolveRadiusTypes(["Radius.Compute/containers"], options);
    expect(calls).toHaveLength(6);
  });

  it("returns selectors that resolve to the same API version only once", async () => {
    const calls: string[] = [];
    const contract = await resolver.resolveRadiusTypes(
      [
        "Radius.Core/applications",
        "Radius.Core/applications@2025-08-01-preview",
        "Radius.Core/applications"
      ],
      {
        ...managedIdentityOptions(),
        cacheRoot: temporaryDirectory(),
        fetchImpl: fixtureFetch(calls)
      }
    );

    expect(
      contract.resources.map((resource: { type: string }) => resource.type)
    ).toEqual(["Radius.Core/applications"]);
    expect(calls).toHaveLength(4);
  });

  it("returns every found definition alongside catalog misses", async () => {
    const calls: string[] = [];
    const contract = await resolver.resolveRadiusTypes(
      [
        "Radius.Core/applications",
        "Radius.Data/neo4jDatabases",
        "Radius.Data/neo4jDatabases@2025-08-01-preview",
        "Radius.Data/postgreSqlDatabases"
      ],
      {
        ...managedIdentityOptions(),
        cacheRoot: temporaryDirectory(),
        fetchImpl: fixtureFetch(calls)
      }
    );

    expect(
      contract.resources.map((resource: { type: string }) => resource.type)
    ).toEqual(["Radius.Core/applications", "Radius.Data/postgreSqlDatabases"]);
    expect(contract.notFound).toEqual([
      {
        type: "Radius.Data/neo4jDatabases",
        message:
          'Definition for resource type "Radius.Data/neo4jDatabases" was not found in the generated catalog for this Radius release.'
      }
    ]);
    expect(contract.resources[1].recipe).toEqual({
      status: "available",
      provenance: "managed-release-default",
      recipePack: "azure",
      repository: "radius-project/resource-types-contrib",
      commit: resourceTypesContribCommit,
      path: recipePackPath,
      definition: fixturePostgreSqlRecipeDefinition,
      packDefinition: fixtureRecipePack,
      implementation: {
        status: "unavailable",
        message: expect.stringContaining("HTTP 404")
      }
    });
    expect(calls).toHaveLength(5);
  });

  it("returns OCI implementation evidence separately from missing registration and unavailable implementation", async () => {
    const calls: string[] = [];
    const namespaceCommit = "b".repeat(40);
    const defaults = fixtureDefaults.replace(
      "recipePacks:",
      `  - name: Radius.Compute\n    ref: ${namespaceCommit}\nrecipePacks:`
    );
    const sourceFetch = fixtureFetch(calls, { defaults });
    const artifactCalls: string[] = [];
    const template = {
      $schema:
        "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
      parameters: {
        registry: { type: "string" },
        registrySecretName: { type: "string", defaultValue: "" }
      },
      variables: {
        tag: "[coalesce(tryGet(parameters('context').resource.properties, 'tag'), 'latest')]"
      },
      resources: { build: { type: "batch/Job@v1" } },
      outputs: {
        result: {
          value: { values: { image: "[variables('image')]" }, secrets: {} }
        }
      }
    };
    const text = JSON.stringify(template);
    const digest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
    const manifest = JSON.stringify({
      schemaVersion: 2,
      layers: [
        {
          mediaType: "application/vnd.ms.bicep.module.layer.v1+json",
          digest,
          size: Buffer.byteLength(text)
        }
      ]
    });
    const manifestDigest = `sha256:${createHash("sha256").update(manifest).digest("hex")}`;
    const contract = await resolver.resolveRadiusTypes(
      [
        "Radius.Compute/containerImages",
        "Radius.Core/applications",
        "Radius.Data/postgreSqlDatabases"
      ],
      {
        ...managedIdentityOptions(),
        cacheRoot: temporaryDirectory(),
        fetchImpl: async (url: string) => {
          artifactCalls.push(url);
          if (url.startsWith("https://ghcr.io/token?"))
            return Response.json({ token: "anonymous-fixture" });
          if (
            url ===
            `https://ghcr.io/v2/radius-project/kube-recipes/containerimages/manifests/${namespaceCommit}`
          )
            return new Response(manifest);
          if (
            url ===
            `https://ghcr.io/v2/radius-project/kube-recipes/containerimages/blobs/${digest}`
          )
            return new Response(text);
          return sourceFetch(url);
        }
      }
    );
    expect(contract.resources[0].recipe).toMatchObject({
      status: "available",
      definition: expect.stringContaining("containerimages:latest"),
      packDefinition: fixtureRecipePack,
      implementation: {
        status: "available",
        source: "ghcr.io/radius-project/kube-recipes/containerimages:latest",
        selectedSource: `ghcr.io/radius-project/kube-recipes/containerimages:${namespaceCommit}`,
        resolvedSource: `ghcr.io/radius-project/kube-recipes/containerimages@${manifestDigest}`,
        sourceIsDigest: false,
        manifestDigest,
        templateDigest: digest,
        template
      }
    });
    expect(contract.resources[1].recipe.status).toBe("notFound");
    expect(contract.resources[1].recipe).not.toHaveProperty("implementation");
    expect(contract.resources[2].recipe).toMatchObject({
      status: "available",
      implementation: {
        status: "unavailable",
        message: expect.stringContaining("HTTP 404")
      }
    });
    expect(contract.notFound).toEqual([]);
    expect(artifactCalls).toContain(
      `https://ghcr.io/v2/radius-project/kube-recipes/containerimages/manifests/${namespaceCommit}`
    );
    expect(artifactCalls.some((url) => url.endsWith("/manifests/latest"))).toBe(
      false
    );
    expect(artifactCalls).not.toContain(
      `https://ghcr.io/v2/radius-project/kube-recipes/containerimages/manifests/${resourceTypesContribCommit}`
    );
    expect(artifactCalls).toContain(avmManifestUrl);
  });

  it("keeps registration but refuses implementation when a latest Recipe has no namespace pin", async () => {
    const calls: string[] = [];
    const contract = await resolver.resolveRadiusTypes(
      ["Radius.Compute/containerImages"],
      {
        ...managedIdentityOptions(),
        cacheRoot: temporaryDirectory(),
        fetchImpl: fixtureFetch(calls)
      }
    );
    expect(contract.resources[0].recipe).toMatchObject({
      status: "available",
      definition: expect.stringContaining("containerimages:latest"),
      implementation: {
        status: "unavailable",
        message: expect.stringContaining(
          'resourceTypes entry for "Radius.Compute"'
        )
      }
    });
    expect(calls.some((url) => url.includes("ghcr.io"))).toBe(false);
  });

  it("reads AWS Recipes from the pack that the AWS deploy pins, not the release's pack", async () => {
    const calls: string[] = [];
    const { AWS_EKS_RECIPE_PACK } = await import(
      pathToFileURL(
        path.join(root, "packages/core/src/modeling/recipe-pack.ts")
      ).href
    );
    const deployCommit: string = AWS_EKS_RECIPE_PACK.ref;
    const releaseCommit = "c".repeat(40);
    const awsPackPath = "recipe-packs/aws-eks/aws-eks.bicep";
    const awsPack = `resource awsEks 'Radius.Core/recipePacks@2025-08-01-preview' = {
  name: 'aws-eks'
  properties: {
    recipes: {
      'Radius.Data/postgreSqlDatabases': {
        kind: 'bicep'
        source: 'ghcr.io/radius-project/aws-eks-recipes/postgresqldatabases:latest'
      }
    }
  }
}
`;
    const sourceFetch = fixtureFetch(calls, {
      defaults: fixtureDefaults.replace(
        "recipePacks:\n",
        `recipePacks:\n  - name: aws-eks\n    repo: github.com/radius-project/resource-types-contrib\n    ref: ${releaseCommit}\n`
      )
    });
    const contract = await resolver.resolveRadiusTypes(
      ["Radius.Data/postgreSqlDatabases", "Radius.Compute/containerImages"],
      {
        ...managedIdentityOptions(),
        cacheRoot: temporaryDirectory(),
        provider: "aws",
        fetchImpl: async (url: string) => {
          if (url.endsWith(`/${deployCommit}/${awsPackPath}`)) {
            calls.push(url);
            return new Response(awsPack);
          }
          if (url.startsWith("https://ghcr.io/token?")) {
            calls.push(url);
            return Response.json({ token: "anonymous-fixture" });
          }
          return sourceFetch(url);
        }
      }
    );

    expect(contract.resources[0].recipe).toMatchObject({
      status: "available",
      provenance: "aws-deploy-pin",
      recipePack: "aws-eks",
      commit: deployCommit,
      path: awsPackPath,
      implementation: { status: "unavailable" }
    });
    expect(contract.resources[1].recipe).toMatchObject({
      status: "notFound",
      provenance: "aws-deploy-pin",
      recipePack: "aws-eks",
      message:
        'The managed AWS Recipe pack does not contain a Recipe definition for "Radius.Compute/containerImages".'
    });
    expect(calls).toContain(
      `https://ghcr.io/v2/radius-project/aws-eks-recipes/postgresqldatabases/manifests/${deployCommit}`
    );
    expect(calls.some((url) => url.includes(releaseCommit))).toBe(false);
    expect(calls.some((url) => url.endsWith(`/${recipePackPath}`))).toBe(false);
  });

  it("reads azure-aks-recipes at the azure-aks pack commit that the release pins", async () => {
    const calls: string[] = [];
    const packCommit = "e".repeat(40);
    const azurePack = `resource azureAks 'Radius.Core/recipePacks@2025-08-01-preview' = {
  name: 'azure-aks'
  properties: {
    recipes: {
      'Radius.Data/postgreSqlDatabases': {
        kind: 'bicep'
        source: 'ghcr.io/radius-project/azure-aks-recipes/postgresqldatabases:latest'
      }
    }
  }
}
`;
    // The Radius.Data entry keeps its own ref, so only the pack's ref can
    // select the image tag.
    const defaults = fixtureDefaults.replace(
      `  - name: azure\n    repo: github.com/radius-project/resource-types-contrib\n    ref: ${resourceTypesContribCommit}\n`,
      `  - name: azure-aks\n    repo: github.com/radius-project/resource-types-contrib\n    ref: ${packCommit}\n`
    );
    expect(defaults).not.toBe(fixtureDefaults);
    const sourceFetch = fixtureFetch(calls, { defaults });
    const contract = await resolver.resolveRadiusTypes(
      ["Radius.Data/postgreSqlDatabases"],
      {
        ...managedIdentityOptions(),
        cacheRoot: temporaryDirectory(),
        fetchImpl: async (url: string) => {
          if (url.endsWith(`/${packCommit}/${azureAksRecipePackPath}`)) {
            calls.push(url);
            return new Response(azurePack);
          }
          if (url.startsWith("https://ghcr.io/token?")) {
            calls.push(url);
            return Response.json({ token: "anonymous-fixture" });
          }
          return sourceFetch(url);
        }
      }
    );

    expect(contract.resources[0].recipe).toMatchObject({
      status: "available",
      provenance: "managed-release-default",
      recipePack: "azure-aks",
      commit: packCommit,
      path: azureAksRecipePackPath,
      implementation: {
        status: "unavailable",
        message: expect.stringContaining("HTTP 404")
      }
    });
    expect(calls.filter((url) => url.includes("/manifests/"))).toEqual([
      `https://ghcr.io/v2/radius-project/azure-aks-recipes/postgresqldatabases/manifests/${packCommit}`
    ]);
  });

  // Radius releases before v0.63.0 pin Azure packs whose PostgreSQL entry is
  // the AVM module with an inline administratorLogin mapping.
  it.each([
    { recipePack: "azure", packPath: recipePackPath },
    { recipePack: "azure-aks", packPath: azureAksRecipePackPath }
  ])(
    "keeps reading the AVM PostgreSQL Recipe from a pre-0.63 $recipePack pack",
    async ({ recipePack, packPath }) => {
      const calls: string[] = [];
      const avm =
        "mcr.microsoft.com/bicep/avm/res/db-for-postgre-sql/flexible-server";
      const defaults = fixtureDefaults.replace(
        "  - name: azure\n",
        `  - name: ${recipePack}\n`
      );
      const template = {
        $schema:
          "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
        parameters: { administratorLogin: { type: "string", nullable: true } },
        resources: {
          flexibleServer: {
            type: "Microsoft.DBforPostgreSQL/flexibleServers",
            properties: {
              administratorLogin: "[parameters('administratorLogin')]"
            }
          }
        }
      };
      const text = JSON.stringify(template);
      const templateDigest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
      const manifest = JSON.stringify({
        schemaVersion: 2,
        layers: [
          {
            mediaType: "application/vnd.ms.bicep.module.layer.v1+json",
            digest: templateDigest,
            size: Buffer.byteLength(text)
          }
        ]
      });
      const manifestDigest = `sha256:${createHash("sha256").update(manifest).digest("hex")}`;
      const sourceFetch = fixtureFetch(calls, { defaults });
      const contract = await resolver.resolveRadiusTypes(
        ["Radius.Data/postgreSqlDatabases"],
        {
          ...managedIdentityOptions(),
          cacheRoot: temporaryDirectory(),
          fetchImpl: async (url: string) => {
            if (url === avmManifestUrl) {
              calls.push(url);
              return new Response(manifest);
            }
            if (
              url ===
              avmManifestUrl.replace(
                "/manifests/0.15.2",
                `/blobs/${templateDigest}`
              )
            ) {
              calls.push(url);
              return new Response(text);
            }
            return sourceFetch(url);
          }
        }
      );

      expect(contract.resources[0].recipe).toMatchObject({
        status: "available",
        provenance: "managed-release-default",
        recipePack,
        commit: resourceTypesContribCommit,
        path: packPath,
        definition: fixturePostgreSqlRecipeDefinition,
        implementation: {
          status: "available",
          source: `${avm}:0.15.2`,
          selectedSource: `${avm}:0.15.2`,
          resolvedSource: `${avm}@${manifestDigest}`,
          sourceIsDigest: false,
          manifestDigest,
          templateDigest,
          template
        }
      });
      expect(calls.some((url) => new URL(url).hostname === "ghcr.io")).toBe(
        false
      );
    }
  );

  it("reports the aws-eks pack as unavailable when the deploy's pin cannot be read", async () => {
    const warnings: string[] = [];
    const contract = await resolver.resolveRadiusTypes(
      ["Radius.Data/postgreSqlDatabases"],
      {
        ...managedIdentityOptions(),
        cacheRoot: temporaryDirectory(),
        provider: "aws",
        warn: (warning: string) => warnings.push(warning),
        fetchImpl: fixtureFetch([])
      }
    );

    expect(contract.resources[0].recipe).toEqual({
      status: "unavailable",
      provenance: "aws-deploy-pin",
      recipePack: "aws-eks",
      message: expect.stringContaining("Source request failed with HTTP 404.")
    });
    expect(warnings).toEqual([
      expect.stringContaining(
        "Warning: could not resolve the managed AWS Recipe pack: Source request failed with HTTP 404."
      )
    ]);
  });

  it("reads the AWS types at their pinned commit and the Recipes at the managed release", async () => {
    const index = (at: string) =>
      `${generatedRoot}/${at}/hack/bicep-types-radius/generated/index.json`;
    const awsCalls: string[] = [];
    const awsCache = temporaryDirectory();
    const aws = await resolver.resolveRadiusTypes(
      ["Radius.Compute/containers"],
      {
        ...managedIdentityOptions(),
        cacheRoot: awsCache,
        provider: "aws",
        warn: () => {},
        fetchImpl: fixtureFetch(awsCalls)
      }
    );

    expect(aws.extension).toBe(identity.extension);
    expect(awsCalls).toContain(index(AWS_RADIUS_TYPES.commit));
    expect(awsCalls).not.toContain(index(commit));
    expect(awsCalls).toContain(`${generatedRoot}/${commit}/${defaultsPath}`);
    expect(
      fs.existsSync(cacheFile(awsCache, "index.json", AWS_RADIUS_TYPES.commit))
    ).toBe(true);

    for (const provider of ["azure", undefined]) {
      const calls: string[] = [];
      await resolver.resolveRadiusTypes(["Radius.Compute/containers"], {
        ...managedIdentityOptions(),
        cacheRoot: temporaryDirectory(),
        provider,
        recipes: provider !== undefined,
        fetchImpl: fixtureFetch(calls)
      });
      expect(calls).toContain(index(commit));
      expect(calls).not.toContain(index(AWS_RADIUS_TYPES.commit));
    }
  });

  it("loads no Recipe data when Recipes are not requested", async () => {
    const calls: string[] = [];
    const contract = await resolver.resolveRadiusTypes(
      ["Radius.Compute/containers"],
      {
        ...managedIdentityOptions(),
        cacheRoot: temporaryDirectory(),
        fetchImpl: fixtureFetch(calls),
        recipes: false
      }
    );

    expect(contract.resources.map((resource: object) => resource)).toEqual([
      expect.not.objectContaining({ recipe: expect.anything() })
    ]);
    expect(
      calls.every((url) => url.includes("/hack/bicep-types-radius/generated/"))
    ).toBe(true);
  });

  it("returns an all-missing batch without loading Recipe data", async () => {
    const calls: string[] = [];
    const contract = await resolver.resolveRadiusTypes(
      ["Radius.Data/neo4jDatabases"],
      {
        ...managedIdentityOptions(),
        cacheRoot: temporaryDirectory(),
        fetchImpl: fixtureFetch(calls)
      }
    );

    expect(contract.resources).toEqual([]);
    expect(contract.notFound).toHaveLength(1);
    expect(calls).toEqual([
      `${generatedRoot}/${commit}/hack/bicep-types-radius/generated/index.json`
    ]);
  });

  it("reports when a type has no exact entry in the managed Azure Recipe pack", async () => {
    const calls: string[] = [];
    const warnings: string[] = [];
    const contract = await resolver.resolveRadiusTypes(
      ["Radius.Data/postgreSqlDatabases"],
      {
        ...managedIdentityOptions(),
        cacheRoot: temporaryDirectory(),
        fetchImpl: fixtureFetch(calls, {
          recipePack: fixtureRecipePack.replace(
            "'Radius.Data/postgreSqlDatabases'",
            "'Radius.Data/postgreSqlDatabase'"
          )
        }),
        warn: (warning: string) => warnings.push(warning)
      }
    );

    expect(contract.resources[0].recipe).toEqual({
      status: "notFound",
      provenance: "managed-release-default",
      recipePack: "azure",
      repository: "radius-project/resource-types-contrib",
      commit: resourceTypesContribCommit,
      path: recipePackPath,
      message:
        'The managed Azure Recipe pack does not contain a Recipe definition for "Radius.Data/postgreSqlDatabases".'
    });
    expect(contract.notFound).toEqual([]);
    expect(calls).toHaveLength(4);
    expect(warnings).toEqual([]);
  });

  it("keeps pack provenance when one Recipe definition is ambiguous", async () => {
    const duplicatedRecipePack = fixtureRecipePack.replace(
      "      'Radius.Data/sqlServerDatabases': {",
      `${fixturePostgreSqlRecipeDefinition}
      'Radius.Data/sqlServerDatabases': {`
    );
    const warnings: string[] = [];

    const contract = await resolver.resolveRadiusTypes(
      ["Radius.Data/postgreSqlDatabases", "Radius.Compute/containers"],
      {
        ...managedIdentityOptions(),
        cacheRoot: temporaryDirectory(),
        fetchImpl: fixtureFetch([], { recipePack: duplicatedRecipePack }),
        warn: (warning: string) => warnings.push(warning)
      }
    );

    expect(contract.resources[0].recipe).toEqual({
      status: "unavailable",
      provenance: "managed-release-default",
      recipePack: "azure",
      repository: "radius-project/resource-types-contrib",
      commit: resourceTypesContribCommit,
      path: recipePackPath,
      message:
        'The Azure Recipe pack contains multiple Recipe definitions for "Radius.Data/postgreSqlDatabases".'
    });
    expect(contract.resources[1].recipe.status).toBe("available");
    expect(warnings).toEqual([
      'Warning: could not resolve the managed Azure Recipe for Radius.Data/postgreSqlDatabases: The Azure Recipe pack contains multiple Recipe definitions for "Radius.Data/postgreSqlDatabases".'
    ]);
  });

  it("uses the default warning sink for unavailable Recipe data", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      await resolver.resolveRadiusTypes(["Radius.Data/postgreSqlDatabases"], {
        ...managedIdentityOptions(),
        cacheRoot: temporaryDirectory(),
        fetchImpl: fixtureFetch([], {
          recipePack: "not a Recipe pack"
        })
      });
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringMatching(
          /could not resolve the managed Azure Recipe pack/u
        )
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it("uses the default warning sink for an ambiguous Recipe definition", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      await resolver.resolveRadiusTypes(["Radius.Data/postgreSqlDatabases"], {
        ...managedIdentityOptions(),
        cacheRoot: temporaryDirectory(),
        fetchImpl: fixtureFetch([], {
          recipePack: fixtureRecipePack.replace(
            "      'Radius.Data/sqlServerDatabases': {",
            `${fixturePostgreSqlRecipeDefinition}
      'Radius.Data/sqlServerDatabases': {`
          )
        })
      });
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringMatching(
          /could not resolve the managed Azure Recipe for Radius.Data\/postgreSqlDatabases/u
        )
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it.each([
    ["empty", " ", "The Azure Recipe pack must be non-empty text."],
    [
      "malformed",
      "not a Recipe pack",
      "The Azure Recipe pack does not contain the expected Recipe-pack structure."
    ]
  ])(
    "keeps schema resolution successful when the Azure Recipe pack is %s",
    async (_description, recipePack, expectedMessage) => {
      const calls: string[] = [];
      const warnings: string[] = [];
      const contract = await resolver.resolveRadiusTypes(
        ["Radius.Data/postgreSqlDatabases"],
        {
          ...managedIdentityOptions(),
          cacheRoot: temporaryDirectory(),
          fetchImpl: fixtureFetch(calls, { recipePack }),
          warn: (warning: string) => warnings.push(warning)
        }
      );

      expect(contract.resources).toHaveLength(1);
      expect(contract.resources[0].recipe).toEqual({
        status: "unavailable",
        provenance: "managed-release-default",
        recipePack: "azure",
        message: expectedMessage
      });
      expect(contract.notFound).toEqual([]);
      expect(calls).toHaveLength(4);
      expect(warnings).toEqual([
        `Warning: could not resolve the managed Azure Recipe pack: ${expectedMessage}`
      ]);
    }
  );

  it("replaces malformed cache entries and tolerates concurrent writers", async () => {
    const corruptRoot = temporaryDirectory();
    const corruptIndex = cacheFile(corruptRoot, "index.json");
    fs.mkdirSync(path.dirname(corruptIndex), { recursive: true });
    fs.writeFileSync(corruptIndex, "{");
    const corruptCalls: string[] = [];
    await resolver.resolveRadiusTypes(["Radius.Core/applications"], {
      ...managedIdentityOptions(),
      cacheRoot: corruptRoot,
      fetchImpl: fixtureFetch(corruptCalls)
    });
    expect(corruptCalls).toHaveLength(4);

    const concurrentRoot = temporaryDirectory();
    const concurrentCalls: string[] = [];
    await Promise.all([
      resolver.resolveRadiusTypes(["Radius.Compute/containerImages"], {
        ...managedIdentityOptions(),
        cacheRoot: concurrentRoot,
        fetchImpl: fixtureFetch(concurrentCalls)
      }),
      resolver.resolveRadiusTypes(["Radius.Compute/containerImages"], {
        ...managedIdentityOptions(),
        cacheRoot: concurrentRoot,
        fetchImpl: fixtureFetch(concurrentCalls)
      })
    ]);
    expect(
      JSON.parse(
        fs.readFileSync(cacheFile(concurrentRoot, fixtureTypePath), "utf8")
      )
    ).toEqual(fixtureTypes);
  });

  it("refreshes a structurally stale cached namespace before returning a contract", async () => {
    const cacheRoot = temporaryDirectory();
    seedCache(cacheRoot);
    fs.writeFileSync(
      cacheFile(cacheRoot, fixtureTypePath),
      JSON.stringify([{ $type: "FutureType" }])
    );
    const calls: string[] = [];

    const contract = await resolver.resolveRadiusTypes(
      ["Radius.Core/applications"],
      {
        ...managedIdentityOptions(),
        cacheRoot,
        fetchImpl: fixtureFetch(calls)
      }
    );

    expect(calls).toHaveLength(1);
    expect(contract.resources[0].type).toBe("Radius.Core/applications");
    expect(
      JSON.parse(fs.readFileSync(cacheFile(cacheRoot, fixtureTypePath), "utf8"))
    ).toEqual(fixtureTypes);
  });

  it("warns and continues when fetched definitions cannot be cached", async () => {
    const root = temporaryDirectory();
    const blockedCacheRoot = path.join(root, "cache-file");
    fs.writeFileSync(blockedCacheRoot, "not a directory");
    const warnings: string[] = [];
    const calls: string[] = [];

    const contract = await resolver.resolveRadiusTypes(
      ["Radius.Data/postgreSqlDatabases"],
      {
        ...managedIdentityOptions(),
        cacheRoot: blockedCacheRoot,
        fetchImpl: fixtureFetch(calls),
        warn: (warning: string) => warnings.push(warning)
      }
    );

    expect(contract.resources[0].recipe.status).toBe("available");
    expect(calls).toHaveLength(5);
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/could not cache Radius definitions/u),
        expect.stringMatching(/could not cache managed Radius Recipe source/u)
      ])
    );
    expect(warnings).toHaveLength(4);
  });

  it("uses the default cache and warning boundary when no overrides are supplied", async () => {
    const home = temporaryDirectory();
    const defaultCacheRoot = path.join(
      home,
      ".radius",
      "ai-extensions",
      "cache",
      "radius-resource-types",
      "v1"
    );
    fs.mkdirSync(path.dirname(defaultCacheRoot), { recursive: true });
    fs.writeFileSync(defaultCacheRoot, "not a directory");
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      const contract = await resolver.resolveRadiusTypes(
        [
          {
            type: "Radius.Core/applications",
            apiVersion: "2025-08-01-preview"
          }
        ],
        {
          ...managedIdentityOptions(),
          fetchImpl: fixtureFetch([])
        }
      );
      expect(contract.resources[0].apiVersion).toBe("2025-08-01-preview");
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringMatching(/could not cache Radius definitions/u)
      );
    } finally {
      consoleError.mockRestore();
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
    }
  });

  it("reports the resolution stage and selected resource on failures", async () => {
    await expect(
      resolver.resolveRadiusTypes(["Radius.Core/applications"], {
        ...managedIdentityOptions(),
        cacheRoot: temporaryDirectory(),
        fetchImpl: async () => new Response(JSON.stringify({}), { status: 200 })
      })
    ).rejects.toThrow(
      /Could not resolve "Radius.Core\/applications" during generated resource index/u
    );

    await expect(
      resolver.resolveRadiusTypes(["Radius.Core/applications@1900-01-01"], {
        ...managedIdentityOptions(),
        cacheRoot: temporaryDirectory(),
        fetchImpl: fixtureFetch([])
      })
    ).rejects.toThrow(/during resource selection.*unavailable/u);

    await expect(
      resolver.resolveRadiusTypes(["Radius.Core/applications"], {
        ...managedIdentityOptions(),
        cacheRoot: temporaryDirectory(),
        fetchImpl: async (url: string) =>
          new Response(
            JSON.stringify(url.endsWith("/index.json") ? fixtureIndex : {}),
            { status: 200 }
          )
      })
    ).rejects.toThrow(/during generated namespace definitions/u);

    await expect(
      resolver.resolveRadiusTypes(
        ["Radius.Core/applications@2025-08-01-preview"],
        {
          ...managedIdentityOptions(),
          cacheRoot: temporaryDirectory(),
          fetchImpl: async (url: string) =>
            new Response(
              JSON.stringify(
                url.endsWith("/index.json") ? fixtureIndex : (
                  [{ $type: "FutureType" }]
                )
              ),
              { status: 200 }
            )
        }
      )
    ).rejects.toThrow(/during generated resource contract/u);
  });

  it("attributes a namespace fetch failure to the resource being loaded", async () => {
    const splitIndex = structuredClone(fixtureIndex);
    splitIndex.resources["Radius.Core/applications@2025-08-01-preview"].$ref =
      "radius/radius.core/2025-08-01-preview/types.json#/32";
    splitIndex.resources[
      "Radius.Data/postgreSqlDatabases@2025-08-01-preview"
    ].$ref = "radius/radius.data/2025-08-01-preview/types.json#/14";

    await expect(
      resolver.resolveRadiusTypes(
        ["Radius.Core/applications", "Radius.Data/postgreSqlDatabases"],
        {
          ...managedIdentityOptions(),
          cacheRoot: temporaryDirectory(),
          fetchImpl: async (url: string) =>
            url.endsWith("/index.json") ?
              new Response(JSON.stringify(splitIndex), { status: 200 })
            : new Response("missing", { status: 404 }),
          sleep: async () => {}
        }
      )
    ).rejects.toThrow(
      /Could not resolve "Radius\.Core\/applications" during generated namespace definitions/u
    );
  });
});

describe("command boundary", () => {
  it.each([
    { platform: "win32", mode: 0o644, executable: true },
    { platform: "linux", mode: 0o755, executable: true },
    { platform: "linux", mode: 0o644, executable: false }
  ])(
    "checks executable permissions for $platform with mode $mode",
    async ({ platform, mode, executable }) => {
      const cacheRoot = temporaryDirectory();
      seedCache(cacheRoot);
      const options = managedIdentityOptions();
      const binary = path.join(options.home, "custom-rad");
      const resolve = resolver.resolveRadiusTypes(
        ["Radius.Core/applications"],
        {
          ...options,
          env: { RADIUS_RAD_BINARY: binary },
          platform,
          statSyncImpl: (file: string) => {
            if (file !== binary) {
              throw Object.assign(new Error("missing executable"), {
                code: "ENOENT"
              });
            }
            return { isFile: () => true, mode };
          },
          cacheRoot,
          fetchImpl: async () => {
            throw new Error("network should not be used");
          }
        }
      );

      if (!executable) {
        await expect(resolve).rejects.toThrow("binary not found");
        expect(options.runRadImpl).not.toHaveBeenCalled();
        return;
      }
      await expect(resolve).resolves.toMatchObject({
        extension: identity.extension
      });
      expect(options.runRadImpl).toHaveBeenCalledExactlyOnceWith(
        binary,
        ["version", "--cli", "--output", "json"],
        expect.objectContaining({
          env: expect.objectContaining({
            BICEP: path.join(
              options.home,
              ".radius",
              "ai-extensions",
              "bin",
              platform === "win32" ? "bicep.exe" : "bicep"
            )
          })
        })
      );
    }
  );

  it("queries managed identity through the injected process boundary", async () => {
    const cacheRoot = temporaryDirectory();
    seedCache(cacheRoot);
    const runRadImpl = vi.fn(() =>
      Promise.resolve({ stdout: JSON.stringify(identity), stderr: "" })
    );
    const identityOptions = managedIdentityOptions({ runRadImpl });

    const contract = await resolver.resolveRadiusTypes(
      ["Radius.Core/applications"],
      {
        ...identityOptions,
        cacheRoot,
        fetchImpl: fixtureFetch([])
      }
    );

    expect(contract.extension).toBe(identity.extension);
    expect(runRadImpl).toHaveBeenCalledExactlyOnceWith(
      process.execPath,
      ["version", "--cli", "--output", "json"],
      expect.objectContaining({
        label: "Managed Radius version query",
        timeout: 10_000,
        env: expect.objectContaining({
          BICEP: path.join(
            identityOptions.home,
            ".radius",
            "ai-extensions",
            "bin",
            `bicep${process.platform === "win32" ? ".exe" : ""}`
          )
        })
      })
    );
  });

  it("propagates a managed-runner timeout without fetching definitions", async () => {
    const cacheRoot = temporaryDirectory();
    seedCache(cacheRoot);
    const runRadImpl = vi.fn(() =>
      Promise.reject(
        new Error("Managed Radius version query timed out after 1ms")
      )
    );
    const fetchImpl = vi.fn();

    await expect(
      resolver.resolveRadiusTypes(["Radius.Core/applications"], {
        ...managedIdentityOptions({ runRadImpl }),
        cacheRoot,
        processTimeoutMs: 1,
        fetchImpl
      })
    ).rejects.toThrow(
      /Managed Radius version query failed: Managed Radius version query timed out after 1ms/u
    );
    expect(runRadImpl).toHaveBeenCalledWith(
      process.execPath,
      ["version", "--cli", "--output", "json"],
      expect.objectContaining({ timeout: 1 })
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fails closed when the managed binary reports edge without an executable RADIUS_RAD_BINARY override", async () => {
    const root = temporaryDirectory();
    const staging = stagingDirectory(root);
    const managedBinary = path.join(
      root,
      ".radius",
      "ai-extensions",
      "bin",
      `rad${process.platform === "win32" ? ".exe" : ""}`
    );
    const binaryContents = "extension-managed edge rad";
    fs.mkdirSync(path.dirname(managedBinary), { recursive: true });
    fs.writeFileSync(managedBinary, binaryContents);
    if (process.platform !== "win32") fs.chmodSync(managedBinary, 0o755);
    const stagedConfig = JSON.stringify({
      experimentalFeaturesEnabled: { extensibility: true, ociEnabled: true },
      extensions: {
        radius: "br:ghcr.io/radius-project/bicep-types-radius:edge"
      }
    });
    const stagedConfigPath = path.join(staging, "bicepconfig.json");
    fs.writeFileSync(stagedConfigPath, stagedConfig);
    const fetchCalls: string[] = [];
    const runRadImpl = vi.fn(() =>
      Promise.resolve({
        stdout: JSON.stringify({
          release: "edge",
          version: "deadbee",
          commit
        }),
        stderr: ""
      })
    );
    const env = { ...process.env };
    delete env.RADIUS_RAD_BINARY;
    let stdout = "";
    let stderr = "";

    const status = await resolver.main(
      ["--provider", "azure", "--staging", staging, "Radius.Core/applications"],
      {
        stdout: { write: (value: string) => (stdout += value) },
        stderr: { write: (value: string) => (stderr += value) },
        resolve: (
          selectors: unknown[],
          options: { warn?: (text: string) => void }
        ) =>
          resolver.resolveRadiusTypes(selectors, {
            ...options,
            env,
            home: root,
            cacheRoot: path.join(root, "cache"),
            fetchImpl: fixtureFetch(fetchCalls),
            runRadImpl
          })
      }
    );

    expect(status).toBe(1);
    expect(stderr).toMatch(/edge.*RADIUS_RAD_BINARY/iu);
    expect(stderr).not.toContain("Warning:");
    expect(stdout).toBe("");
    expect(fetchCalls).toEqual([]);
    expect(runRadImpl).toHaveBeenCalledExactlyOnceWith(
      managedBinary,
      ["version", "--cli", "--output", "json"],
      expect.any(Object)
    );
    expect(fs.readFileSync(stagedConfigPath, "utf8")).toBe(stagedConfig);
    expect(fs.existsSync(path.join(staging, "resolved-types.json"))).toBe(
      false
    );
    expect(fs.readFileSync(managedBinary, "utf8")).toBe(binaryContents);
  });

  it.each([
    [
      "pull-request release",
      JSON.stringify({ release: "pr-720", version: "v0.60.0", commit }),
      /pull-request.*no Radius Bicep types.*published/iu
    ],
    [
      "stable channel name",
      JSON.stringify({ release: "stable", version: "v0.60.0", commit }),
      /Unsupported Radius release "stable"/u
    ],
    [
      "missing release",
      JSON.stringify({ version: "v0.60.0", commit }),
      /missing "release"/u
    ],
    ["invalid JSON", "not-json", /invalid version JSON/u]
  ])(
    "fails closed for %s before fetch or staged writes and preserves the configured binary",
    async (_label, output, expected) => {
      const root = temporaryDirectory();
      const staging = stagingDirectory(root);
      const binary = path.join(root, "configured-rad");
      const binaryContents = "developer-owned rad";
      fs.writeFileSync(binary, binaryContents);
      if (process.platform !== "win32") fs.chmodSync(binary, 0o755);
      const fetchImpl = vi.fn();
      const versionArgs = ["version", "--cli", "--output", "json"];
      let runRadInvocationCount = 0;
      const runRadImpl = vi.fn(
        async (invokedBinary: string, invokedArgs: string[]) => {
          runRadInvocationCount += 1;
          if (
            runRadInvocationCount !== 1 ||
            invokedBinary !== binary ||
            invokedArgs.length !== versionArgs.length ||
            invokedArgs.some((value, index) => value !== versionArgs[index])
          ) {
            throw new Error("Unexpected managed Radius version invocation.");
          }
          return { stdout: output, stderr: "" };
        }
      );
      let stdout = "";
      let stderr = "";

      const status = await resolver.main(
        [
          "--provider",
          "azure",
          "--staging",
          staging,
          "Radius.Core/applications"
        ],
        {
          stdout: { write: (value: string) => (stdout += value) },
          stderr: { write: (value: string) => (stderr += value) },
          resolve: (
            selectors: unknown[],
            options: { warn?: (text: string) => void }
          ) =>
            resolver.resolveRadiusTypes(selectors, {
              ...options,
              env: { ...process.env, RADIUS_RAD_BINARY: binary },
              home: root,
              cacheRoot: path.join(root, "cache"),
              fetchImpl,
              runRadImpl
            })
        }
      );

      expect(status).toBe(1);
      expect(stderr).toMatch(expected);
      expect(stdout).toBe("");
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(runRadImpl).toHaveBeenCalledExactlyOnceWith(
        binary,
        versionArgs,
        expect.any(Object)
      );
      expect(fs.existsSync(path.join(staging, "bicepconfig.json"))).toBe(false);
      expect(fs.existsSync(path.join(staging, "resolved-types.json"))).toBe(
        false
      );
      expect(fs.readFileSync(binary, "utf8")).toBe(binaryContents);
    }
  );

  it("reports the unpublished commit-pinned source for an edge build without staging output", async () => {
    const edgeCommit = "fedcba9876543210fedcba9876543210fedcba98";
    const root = temporaryDirectory();
    const staging = stagingDirectory(root);
    const binary = path.join(root, "configured-rad");
    const binaryContents = "developer-owned edge rad";
    const sourceUrl = `${generatedRoot}/${edgeCommit}/hack/bicep-types-radius/generated/index.json`;
    const fetchCalls: string[] = [];
    fs.writeFileSync(binary, binaryContents);
    if (process.platform !== "win32") fs.chmodSync(binary, 0o755);
    const versionArgs = ["version", "--cli", "--output", "json"];
    let runRadInvocationCount = 0;
    const runRadImpl = vi.fn(
      async (invokedBinary: string, invokedArgs: string[]) => {
        runRadInvocationCount += 1;
        if (
          runRadInvocationCount !== 1 ||
          invokedBinary !== binary ||
          invokedArgs.length !== versionArgs.length ||
          invokedArgs.some((value, index) => value !== versionArgs[index])
        ) {
          throw new Error("Unexpected managed Radius version invocation.");
        }
        return {
          stdout: JSON.stringify({
            release: "edge",
            version: edgeCommit.slice(0, 7),
            commit: edgeCommit
          }),
          stderr: ""
        };
      }
    );
    let stdout = "";
    let stderr = "";

    const status = await resolver.main(
      ["--provider", "azure", "--staging", staging, "Radius.Core/applications"],
      {
        stdout: { write: (value: string) => (stdout += value) },
        stderr: { write: (value: string) => (stderr += value) },
        resolve: (
          selectors: unknown[],
          options: { warn?: (text: string) => void }
        ) =>
          resolver.resolveRadiusTypes(selectors, {
            ...options,
            env: { ...process.env, RADIUS_RAD_BINARY: binary },
            home: root,
            cacheRoot: path.join(root, "cache"),
            fetchImpl: async (url: string) => {
              fetchCalls.push(url);
              if (url === sourceUrl) {
                return new Response("missing", { status: 404 });
              }
              throw new Error(`Unexpected source request: ${url}`);
            },
            runRadImpl
          })
      }
    );

    expect(status).toBe(1);
    expect(stderr).toContain(edgeCommit);
    expect(stderr).toMatch(/No source is published at/u);
    expect(runRadImpl).toHaveBeenCalledExactlyOnceWith(
      binary,
      versionArgs,
      expect.any(Object)
    );
    expect(fetchCalls).toEqual([sourceUrl]);
    expect(stdout).toBe("");
    expect(fs.existsSync(path.join(staging, "bicepconfig.json"))).toBe(false);
    expect(fs.existsSync(path.join(staging, "resolved-types.json"))).toBe(
      false
    );
    expect(fs.readFileSync(binary, "utf8")).toBe(binaryContents);
  });

  it("queries the configured managed binary through the importable resolver seam", async () => {
    const home = temporaryDirectory();
    const fakeVersion = path.join(home, "version");
    fs.writeFileSync(
      fakeVersion,
      `console.log(${JSON.stringify(JSON.stringify(identity))});\n`
    );
    const cacheRoot = path.join(home, "cache");
    seedCache(cacheRoot);
    const previousDirectory = process.cwd();
    process.chdir(home);
    try {
      const contract = await resolver.resolveRadiusTypes(
        ["Radius.Core/applications"],
        {
          env: { ...process.env, RADIUS_RAD_BINARY: process.execPath },
          home,
          cacheRoot,
          fetchImpl: fixtureFetch([])
        }
      );
      expect(contract.extension).toBe(identity.extension);
    } finally {
      process.chdir(previousDirectory);
    }
  });

  it("reports missing and failing managed binaries as identity failures", async () => {
    const missingHome = temporaryDirectory();
    await expect(
      resolver.resolveRadiusTypes(["Radius.Core/applications"], {
        env: {},
        home: missingHome,
        cacheRoot: path.join(missingHome, "cache")
      })
    ).rejects.toThrow(/managed Radius identity.*binary not found/u);

    const failingHome = temporaryDirectory();
    fs.writeFileSync(
      path.join(failingHome, "version"),
      'console.error("version failed"); process.exit(3);\n'
    );
    const previousDirectory = process.cwd();
    process.chdir(failingHome);
    try {
      await expect(
        resolver.resolveRadiusTypes(["Radius.Core/applications"], {
          env: { ...process.env, RADIUS_RAD_BINARY: process.execPath },
          home: failingHome,
          cacheRoot: path.join(failingHome, "cache")
        })
      ).rejects.toThrow(/Managed Radius version query failed: version failed/u);

      fs.writeFileSync(path.join(failingHome, "version"), "process.exit(4);\n");
      await expect(
        resolver.resolveRadiusTypes(["Radius.Core/applications"], {
          env: { ...process.env, RADIUS_RAD_BINARY: process.execPath },
          home: failingHome,
          cacheRoot: path.join(failingHome, "cache")
        })
      ).rejects.toThrow(
        /Managed Radius version query failed: Managed Radius version query exited with/u
      );
    } finally {
      process.chdir(previousDirectory);
    }
  });

  it("prints help and rejects malformed command arguments", async () => {
    for (const help of ["--help", "-h"]) {
      let stdout = "";
      let stderr = "";
      expect(
        await resolver.main([help], {
          stdout: { write: (value: string) => (stdout += value) },
          stderr: { write: (value: string) => (stderr += value) }
        })
      ).toBe(0);
      expect(stdout).toMatch(/^Usage:/u);
      expect(stderr).toBe("");
    }

    for (const args of [
      ["--staging"],
      ["--staging", "/tmp/one", "--staging", "/tmp/two"],
      ["--staging", "--help", "Radius.Core/applications"],
      ["--unknown"],
      ["--staging", "/tmp/staging"],
      ["Radius.Core/applications"],
      ["--begin"],
      ["--begin", "--staging", "/tmp/staging", "Radius.Core/applications"],
      ["--begin", "--provider", "gcp", "Radius.Core/applications"],
      ["--begin", "--provider", "Radius.Core/applications"],
      ["--staging", "/tmp/staging", "Radius.Core/applications"],
      [
        "--begin",
        "--provider",
        "aws",
        "--provider",
        "aws",
        "Radius.Core/applications"
      ]
    ]) {
      let stdout = "";
      let stderr = "";
      expect(
        await resolver.main(args, {
          stdout: { write: (value: string) => (stdout += value) },
          stderr: { write: (value: string) => (stderr += value) }
        })
      ).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toMatch(/Usage:/u);
    }
  });

  it("prints a type card and a compact Recipe summary, not the Recipe sources", () => {
    const cards: string = resolver.formatTypeCards(
      {
        resources: [
          {
            type: "Radius.Messaging/rabbitMQ",
            apiVersion: "2025-08-01-preview",
            schema: {
              type: "object",
              required: ["name", "properties"],
              properties: {
                id: { type: "string", readOnly: true },
                name: { type: "string", description: "The resource name." },
                properties: {
                  type: "object",
                  required: ["environment"],
                  properties: {
                    environment: { type: "string" },
                    password: {
                      type: "string",
                      description:
                        "(Optional) The resource ID of the `Radius.Security/secrets` resource that holds the password under the data key `password`. Set to `<secret>.id`."
                    },
                    host: { type: "string", readOnly: true },
                    tier: {
                      type: "string",
                      enum: ["basic", "premium"],
                      description:
                        "The service tier. Choose it for the expected load. When omitted, defaults to `basic`."
                    },
                    connections: {
                      type: "object",
                      properties: {},
                      additionalProperties: {
                        type: "object",
                        required: ["source"],
                        properties: { source: { type: "string" } },
                        additionalProperties: false
                      }
                    },
                    token: { type: "string", writeOnly: true, sensitive: true }
                  },
                  additionalProperties: false
                }
              },
              additionalProperties: false
            },
            recipe: {
              status: "available",
              recipePack: "azure-aks",
              definition:
                "      'Radius.Messaging/rabbitMQ': {\n        kind: 'bicep'\n      }",
              packDefinition: "PACK SOURCE",
              implementation: {
                status: "available",
                source: "ghcr.io/example/rabbitmq:latest",
                resolvedSource: "ghcr.io/example/rabbitmq@sha256:abc",
                format: "arm-template",
                template: {
                  parameters: { context: {}, generatedPassword: {} },
                  outputs: {
                    result: {
                      value: {
                        values: { host: "[host]", port: "[port]" },
                        secrets: "[if(supplied, {}, generated)]"
                      }
                    }
                  }
                }
              }
            }
          }
        ],
        notFound: [
          {
            type: "Radius.Data/neo4jDatabases",
            message: "Not in this release."
          }
        ]
      },
      "/tmp/radius-types-test/types.json"
    );

    expect(cards).toBe(
      [
        "Radius.Messaging/rabbitMQ@2025-08-01-preview",
        "  name: string (required) - The resource name.",
        "  properties: object (required)",
        "    environment: string (required)",
        "    password: string - The resource ID of the `Radius.Security/secrets` resource that holds the password under the data key `password`.",
        "    host: string (read-only)",
        "    tier: 'basic' | 'premium' - The service tier. When omitted, defaults to `basic`.",
        "    connections: map of object",
        "      source: string (required)",
        "    token: string (write-only, sensitive)",
        "  Recipe: available in the azure-aks pack",
        "  registration:",
        "    'Radius.Messaging/rabbitMQ': {",
        "      kind: 'bicep'",
        "    }",
        "  implementation: ghcr.io/example/rabbitmq@sha256:abc (arm-template)",
        "    parameters: context, generatedPassword",
        "    values: host, port",
        "    secrets: computed by the template",
        "",
        "Not found: Radius.Data/neo4jDatabases - Not in this release.",
        "",
        `${SAVED_LINE}/tmp/radius-types-test/types.json`,
        ""
      ].join("\n")
    );
  });

  it("prints each schema shape and Recipe state in a type card", () => {
    const object = (properties: object) => ({ type: "object", properties });
    let deep: object = object({ leaf: { type: "string" } });
    for (const name of ["l6", "l5", "l4", "l3", "l2"])
      deep = object({ [name]: deep });
    const available = { status: "available", source: "src", format: "bicep" };
    const card = (type: string, recipe: object, schema: object = {}) => ({
      type,
      apiVersion: "v1",
      schema,
      recipe
    });
    const cards: string = resolver.formatTypeCards(
      {
        resources: [
          card(
            "Radius.Test/shapes",
            { status: "notFound", message: "No Recipe." },
            object({
              properties: object({
                note: { type: "string", description: `${"x".repeat(210)}.` },
                anything: true,
                untyped: { description: "No type." },
                mode: { const: "fixed" },
                either: { oneOf: [{ type: "string" }, { type: "integer" }] },
                tags: {
                  type: "array",
                  items: object({ key: { type: "string" } })
                },
                route: {
                  type: "object",
                  discriminator: "kind",
                  variants: {
                    http: object({ port: { type: "integer" } }),
                    tcp: { type: "object" }
                  }
                },
                store: {
                  ...object({ kind: { type: "string" } }),
                  required: ["kind"],
                  discriminator: "kind",
                  variants: {
                    disk: object({
                      kind: { type: "string" },
                      size: { type: "integer" }
                    })
                  }
                },
                deep
              })
            })
          ),
          card("Radius.Test/failed", {
            status: "available",
            recipePack: "p",
            implementation: { status: "unavailable", message: "HTTP 404" }
          }),
          card("Radius.Test/unknown", {
            status: "available",
            implementation: { status: "unavailable" }
          }),
          card("Radius.Test/noTemplate", {
            status: "available",
            implementation: { ...available, template: "not an object" }
          }),
          card("Radius.Test/empty", {
            status: "available",
            implementation: {
              ...available,
              template: {
                parameters: {},
                outputs: { result: { value: { values: {} } } }
              }
            }
          }),
          card("Radius.Test/noParameters", {
            status: "available",
            implementation: { ...available, template: { outputs: {} } }
          })
        ],
        notFound: []
      },
      "/tmp/radius-types-test/types.json"
    );

    expect(cards).toBe(
      [
        "Radius.Test/shapes@v1",
        "  properties: object",
        `    note: string - ${"x".repeat(197)}...`,
        "    anything: unknown",
        "    untyped: unknown - No type.",
        "    mode: 'fixed'",
        "    either: string | integer",
        "    tags: object[]",
        "      key: string",
        "    route: object, by kind: 'http' | 'tcp'",
        "      when kind is 'http':",
        "        port: integer",
        "      when kind is 'tcp':",
        "    store: object, by kind: 'disk'",
        "      kind: string (required)",
        "      when kind is 'disk':",
        "        size: integer",
        "    deep: object",
        "      l2: object",
        "        l3: object",
        "          l4: object",
        "            l5: object",
        "              l6: object",
        "                ... (deeper properties are in the saved JSON)",
        "  Recipe: notFound - No Recipe.",
        "",
        "Radius.Test/failed@v1",
        "  Recipe: available in the p pack",
        "  implementation: unavailable - HTTP 404",
        "",
        "Radius.Test/unknown@v1",
        "  Recipe: available",
        "  implementation: unavailable",
        "",
        "Radius.Test/noTemplate@v1",
        "  Recipe: available",
        "  implementation: src (bicep)",
        "",
        "Radius.Test/empty@v1",
        "  Recipe: available",
        "  implementation: src (bicep)",
        "    parameters: none",
        "    values: none",
        "",
        "Radius.Test/noParameters@v1",
        "  Recipe: available",
        "  implementation: src (bicep)",
        "",
        `${SAVED_LINE}/tmp/radius-types-test/types.json`,
        ""
      ].join("\n")
    );
  });

  it("starts a run from the published model files with --begin", async () => {
    const radiusDir = path.join(temporaryDirectory(), ".radius");
    fs.mkdirSync(radiusDir);
    for (const file of [
      "app.bicep",
      "bicepconfig.json",
      "app.origin.json",
      "custom-recipe-pack.bicep",
      "notes.txt"
    ])
      fs.writeFileSync(path.join(radiusDir, file), file);
    let stdout = "";
    let configured = "";
    let options: { recipes?: boolean } = {};
    const status = await resolver.main(
      ["--begin", "--no-recipes", "Radius.Core/applications"],
      {
        stdout: { write: (value: string) => (stdout += value) },
        stderr: { write: () => true },
        resolve: async (_selectors: unknown, given: { recipes?: boolean }) => {
          options = given;
          return {
            contractVersion: 1,
            extension: identity.extension,
            resources: [],
            notFound: []
          };
        },
        writeConfig: async (directory: string) => {
          configured = directory;
        },
        writeResolvedTypes: async () => {},
        radiusDir
      }
    );

    expect(status).toBe(0);
    const [first, ...rest] = stdout.split("\n");
    const run = first.replace("Staging directory: ", "");
    expect(path.dirname(run)).toBe(fs.realpathSync(radiusDir));
    expect(path.basename(run)).toMatch(/^\.staging-/u);
    expect(configured).toBe(run);
    expect(fs.readdirSync(run).filter((name) => !name.startsWith("."))).toEqual(
      ["app.bicep", "bicepconfig.json", "custom-recipe-pack.bicep", "run.json"]
    );
    expect(options.recipes).toBe(false);
    expect(rest.join("\n")).toContain(
      "Full JSON, with the schemas, in a temporary file that needs no cleanup: "
    );
  });

  it("saves stable JSON outside the repository only after a successful resolution", async () => {
    let stdout = "";
    let stderr = "";
    let configured = "";
    const staging = stagingDirectory();
    const status = await resolver.main(
      ["--provider", "azure", "--staging", staging, "Radius.Core/applications"],
      {
        stdout: { write: (value: string) => (stdout += value) },
        stderr: { write: (value: string) => (stderr += value) },
        resolve: async () => ({
          contractVersion: 1,
          extension: identity.extension,
          resources: [],
          notFound: []
        }),
        writeConfig: async (_directory: string, extension: string) => {
          configured = extension;
        }
      }
    );
    expect(status).toBe(0);
    const file = savedPath(stdout);
    expect(stdout).toBe(`${SAVED_LINE}${file}\n`);
    expect(
      fs
        .realpathSync(file)
        .startsWith(`${fs.realpathSync(os.tmpdir())}${path.sep}`)
    ).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(
      '{"contractVersion":1,"resources":[],"notFound":[]}\n'
    );
    if (process.platform !== "win32")
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(stderr).toBe("");
    expect(configured).toBe(identity.extension);
  });

  it("routes an edge override warning while staging mutable edge", async () => {
    const staging = stagingDirectory();
    const cacheRoot = temporaryDirectory();
    const calls: string[] = [];
    const versionArgs = ["version", "--cli", "--output", "json"];
    let runRadInvocationCount = 0;
    const runRadImpl = vi.fn(
      async (invokedBinary: string, invokedArgs: string[]) => {
        runRadInvocationCount += 1;
        if (
          runRadInvocationCount !== 1 ||
          invokedBinary !== process.execPath ||
          invokedArgs.length !== versionArgs.length ||
          invokedArgs.some((value, index) => value !== versionArgs[index])
        ) {
          throw new Error("Unexpected managed Radius version invocation.");
        }
        return {
          stdout: JSON.stringify({
            release: "edge",
            version: "deadbee",
            commit
          }),
          stderr: ""
        };
      }
    );
    const identityOptions = { ...managedIdentityOptions(), runRadImpl };
    let stdout = "";
    let stderr = "";

    const status = await resolver.main(
      ["--provider", "azure", "--staging", staging, "Radius.Core/applications"],
      {
        stdout: { write: (value: string) => (stdout += value) },
        stderr: { write: (value: string) => (stderr += value) },
        resolve: (
          selectors: unknown[],
          options: { warn?: (text: string) => void }
        ) =>
          resolver.resolveRadiusTypes(selectors, {
            ...identityOptions,
            ...options,
            cacheRoot,
            fetchImpl: fixtureFetch(calls)
          })
      }
    );

    expect(status).toBe(0);
    expect(stderr).toMatch(
      /Warning:.*edge.*mutable.*:edge.*may not match.*configured Radius binary/iu
    );
    expect(runRadImpl).toHaveBeenCalledExactlyOnceWith(
      process.execPath,
      versionArgs,
      expect.any(Object)
    );
    const contract = savedContract(stdout);
    expect(contract).toEqual({
      contractVersion: 1,
      resources: [
        expect.objectContaining({ type: "Radius.Core/applications" })
      ],
      notFound: []
    });
    const stagedConfig: unknown = JSON.parse(
      fs.readFileSync(path.join(staging, "bicepconfig.json"), "utf8")
    );
    expect(stagedConfig).toEqual({
      experimentalFeaturesEnabled: { extensibility: true, ociEnabled: true },
      extensions: {
        radius: "br:ghcr.io/radius-project/bicep-types-radius:edge"
      }
    });
    expect(calls).toEqual(
      expect.arrayContaining([
        `${generatedRoot}/${commit}/hack/bicep-types-radius/generated/index.json`,
        `${generatedRoot}/${commit}/${defaultsPath}`
      ])
    );
  });

  it("queries the same absolute override when the configured binary is relative", async () => {
    const root = temporaryDirectory();
    const cacheRoot = temporaryDirectory();
    seedCache(cacheRoot);
    const binary = path.join(root, "rad.exe");
    fs.writeFileSync(binary, "");
    if (process.platform !== "win32") fs.chmodSync(binary, 0o755);
    const previousDirectory = process.cwd();
    try {
      process.chdir(root);
      const expected = path.join(process.cwd(), "rad.exe");
      const runRadImpl = vi.fn(async (selected: string) => {
        if (selected !== expected) {
          throw new Error(
            `Selected a different Radius executable: ${selected}`
          );
        }
        return { stdout: JSON.stringify(managedVersion), stderr: "" };
      });
      const result = await resolver.resolveRadiusTypes(
        ["Radius.Data/postgreSqlDatabases"],
        {
          env: { ...process.env, RADIUS_RAD_BINARY: path.join(".", "rad.exe") },
          home: root,
          cacheRoot,
          runRadImpl,
          fetchImpl: fixtureFetch([])
        }
      );
      expect(result.extension).toBe(identity.extension);
      expect(runRadImpl).toHaveBeenCalledWith(
        expected,
        ["version", "--cli", "--output", "json"],
        expect.any(Object)
      );
    } finally {
      process.chdir(previousDirectory);
    }
  });

  it("routes nonfatal resolver warnings through command stderr", async () => {
    let stdout = "";
    let stderr = "";
    const staging = stagingDirectory();
    const resource = {
      type: "Radius.Core/applications",
      apiVersion: "2025-08-01-preview",
      schema: { type: "object" },
      recipe: {
        status: "unavailable",
        provenance: "managed-release-default",
        recipePack: "azure",
        message: "Recipe source unavailable."
      }
    };

    const status = await resolver.main(
      ["--provider", "azure", "--staging", staging, "Radius.Core/applications"],
      {
        stdout: { write: (value: string) => (stdout += value) },
        stderr: { write: (value: string) => (stderr += value) },
        resolve: async (
          _selectors: Array<{ type: string; apiVersion?: string }>,
          options: { warn: (warning: string) => void }
        ) => {
          options.warn("Warning: Recipe source unavailable.");
          return {
            contractVersion: 1,
            extension: identity.extension,
            resources: [resource],
            notFound: []
          };
        },
        writeConfig: async () => {}
      }
    );

    expect(status).toBe(0);
    expect(savedContract(stdout)).toEqual({
      contractVersion: 1,
      resources: [resource],
      notFound: []
    });
    expect(stderr).toBe("Warning: Recipe source unavailable.\n");
  });

  it("prints and configures a successful partial contract", async () => {
    let stdout = "";
    let stderr = "";
    const staging = stagingDirectory();
    const writeConfig = vi.fn();
    const resource = {
      type: "Radius.Core/applications",
      apiVersion: "2025-08-01-preview",
      schema: { type: "object" }
    };
    const missing = {
      type: "Radius.Data/neo4jDatabases",
      message:
        'Definition for resource type "Radius.Data/neo4jDatabases" was not found in the generated catalog for this Radius release.'
    };

    const status = await resolver.main(
      [
        "--provider",
        "azure",
        "--staging",
        staging,
        "Radius.Core/applications",
        "Radius.Data/neo4jDatabases"
      ],
      {
        stdout: { write: (value: string) => (stdout += value) },
        stderr: { write: (value: string) => (stderr += value) },
        resolve: async () => ({
          contractVersion: 1,
          extension: identity.extension,
          resources: [resource],
          notFound: [missing]
        }),
        writeConfig
      }
    );

    expect(status).toBe(0);
    expect(savedContract(stdout)).toEqual({
      contractVersion: 1,
      resources: [resource],
      notFound: [missing]
    });
    expect(stdout).toContain(
      `Not found: Radius.Data/neo4jDatabases - ${missing.message}`
    );
    expect(stderr).toBe("");
    expect(writeConfig).toHaveBeenCalledExactlyOnceWith(
      staging,
      identity.extension,
      "azure"
    );
  });

  it.each([
    [["--provider", "aws"], AWS_RADIUS_TYPES.extension],
    [["--provider", "azure"], identity.extension],
    [["--no-recipes"], AWS_RADIUS_TYPES.extension]
  ])(
    "stages the Radius types that %j needs over an AWS model",
    async (flags, expected) => {
      const root = temporaryDirectory();
      const staging = stagingDirectory(root);
      fs.writeFileSync(
        path.join(root, ".radius", "bicepconfig.json"),
        JSON.stringify({ extensions: { radius: AWS_RADIUS_TYPES.extension } })
      );
      fs.writeFileSync(
        path.join(root, ".radius", "app.origin.json"),
        JSON.stringify({ radiusVersion: "edge" })
      );
      let stdout = "";
      let stderr = "";
      const status = await resolver.main(
        [...flags, "--staging", staging, "Radius.Core/applications"],
        {
          stdout: { write: (value: string) => (stdout += value) },
          stderr: { write: (value: string) => (stderr += value) },
          resolve: async () => ({
            contractVersion: 1,
            extension: identity.extension,
            resources: [],
            notFound: []
          })
        }
      );

      expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
      temporaryDirectories.add(
        path.dirname(stdout.trimEnd().split(": ").at(-1) ?? "")
      );
      expect(
        JSON.parse(
          fs.readFileSync(path.join(staging, "bicepconfig.json"), "utf8")
        ).extensions.radius
      ).toBe(expected);
    }
  );

  it.each([false, true])(
    "resolves a legacy pin upgrade and can abort without publishing (staged evidence invalid: %s)",
    async (invalidEvidence) => {
      const workspace = fs.realpathSync(temporaryDirectory());
      const staging = stagingDirectory(workspace);
      const current = path.join(workspace, ".radius", "bicepconfig.json");
      const originPath = path.join(workspace, ".radius", "app.origin.json");
      const config = JSON.stringify({
        extensions: {
          radius: "br:biceptypes.azurecr.io/radius:0.61",
          customTypes: "./custom-types.tgz"
        }
      });
      const originText = JSON.stringify({ skillVersion: "0.1.1" });
      fs.writeFileSync(current, config);
      fs.writeFileSync(originPath, originText);
      expect(
        spawnSync("git", ["init", "--quiet"], { cwd: workspace }).status
      ).toBe(0);
      expect(
        spawnSync(
          "git",
          ["add", ".radius/bicepconfig.json", ".radius/app.origin.json"],
          {
            cwd: workspace
          }
        ).status
      ).toBe(0);
      const indexPath = path.join(workspace, ".git", "index");
      const indexBefore = fs.readFileSync(indexPath);
      if (invalidEvidence) {
        fs.writeFileSync(path.join(staging, "resolved-types.json"), "{");
      }
      const calls: string[] = [];
      let stdout = "";
      let stderr = "";

      const status = await resolver.main(
        [
          "--provider",
          "azure",
          "--staging",
          staging,
          "Radius.Core/applications"
        ],
        {
          stdout: { write: (value: string) => (stdout += value) },
          stderr: { write: (value: string) => (stderr += value) },
          resolve: (
            selectors: unknown[],
            options: { warn: (warning: string) => void }
          ) =>
            resolver.resolveRadiusTypes(selectors, {
              ...options,
              ...managedIdentityOptions({
                radiusIdentity: {
                  release: "v0.62.0",
                  version: "v0.62.0",
                  commit
                }
              }),
              cacheRoot: temporaryDirectory(),
              fetchImpl: fixtureFetch(calls)
            })
        }
      );

      expect(status).toBe(invalidEvidence ? 1 : 0);
      if (invalidEvidence) {
        expect(stdout).toBe("");
        expect(stderr).toContain("Could not parse staged resolved types");
      } else {
        expect(savedContract(stdout).resources).toEqual([
          expect.objectContaining({ type: "Radius.Core/applications" })
        ]);
        expect(stderr).toBe("");
      }
      expect(
        JSON.parse(
          fs.readFileSync(path.join(staging, "bicepconfig.json"), "utf8")
        ).extensions
      ).toEqual({
        radius: "br:biceptypes.azurecr.io/radius:0.62",
        customTypes: "./custom-types.tgz"
      });
      expect(fs.readFileSync(current, "utf8")).toBe(config);
      expect(fs.readFileSync(originPath, "utf8")).toBe(originText);
      const aborted = spawnSync(
        process.execPath,
        [
          path.join(path.dirname(script), "promote-app-model.mjs"),
          "--abort",
          "--staging",
          staging
        ],
        { cwd: workspace, encoding: "utf8", timeout: 5_000 }
      );
      expect(aborted.status, aborted.stderr).toBe(0);
      expect(fs.existsSync(staging)).toBe(false);
      expect(fs.readFileSync(current, "utf8")).toBe(config);
      expect(fs.readFileSync(originPath, "utf8")).toBe(originText);
      expect(fs.readFileSync(indexPath)).toEqual(indexBefore);
    }
  );

  it("rejects an invalid staging directory before resolution", async () => {
    let stdout = "";
    let stderr = "";
    const resolve = vi.fn();
    const writeConfig = vi.fn();
    const staging = path.join(
      temporaryDirectory(),
      ".radius",
      `${STAGING_DIR_PREFIX}missing`
    );

    const status = await resolver.main(
      ["--provider", "azure", "--staging", staging, "Radius.Core/applications"],
      {
        stdout: { write: (value: string) => (stdout += value) },
        stderr: { write: (value: string) => (stderr += value) },
        resolve,
        writeConfig
      }
    );

    expect(status).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(`Invalid Radius staging directory "${staging}".\n`);
    expect(resolve).not.toHaveBeenCalled();
    expect(writeConfig).not.toHaveBeenCalled();
  });

  it("keeps stdout empty on usage and operational failures", async () => {
    let stdout = "";
    let stderr = "";
    expect(
      await resolver.main([], {
        stdout: { write: (value: string) => (stdout += value) },
        stderr: { write: (value: string) => (stderr += value) }
      })
    ).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toMatch(/Usage/u);

    stderr = "";
    const resolutionStaging = stagingDirectory();
    expect(
      await resolver.main(
        [
          "--provider",
          "azure",
          "--staging",
          resolutionStaging,
          "Radius.Core/applications"
        ],
        {
          stdout: { write: (value: string) => (stdout += value) },
          stderr: { write: (value: string) => (stderr += value) },
          resolve: async () => {
            throw "resolution failed";
          }
        }
      )
    ).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("resolution failed\n");

    stderr = "";
    const configStaging = stagingDirectory();
    expect(
      await resolver.main(
        [
          "--provider",
          "azure",
          "--staging",
          configStaging,
          "Radius.Core/applications"
        ],
        {
          stdout: { write: (value: string) => (stdout += value) },
          stderr: { write: (value: string) => (stderr += value) },
          resolve: async () => ({
            contractVersion: 1,
            extension: identity.extension,
            resources: [],
            notFound: []
          }),
          writeConfig: async () => {
            throw new Error("config conflict");
          }
        }
      )
    ).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("config conflict\n");
  });

  it("returns and configures partial results from the executable", () => {
    const home = temporaryDirectory();
    const staging = stagingDirectory(home);
    const fakeVersion = path.join(home, "version");
    fs.writeFileSync(
      fakeVersion,
      `console.log(${JSON.stringify(JSON.stringify(identity))});\n`
    );
    seedCache(
      path.join(
        home,
        ".radius",
        "ai-extensions",
        "cache",
        "radius-resource-types",
        "v1"
      )
    );

    const result = spawnSync(
      process.execPath,
      [
        "--import",
        offlineNetwork,
        script,
        "--provider",
        "azure",
        "--staging",
        staging,
        "Radius.Core/applications",
        "Radius.Data/neo4jDatabases",
        "Radius.Data/postgreSqlDatabases"
      ],
      {
        cwd: home,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          RADIUS_RAD_BINARY: process.execPath
        },
        encoding: "utf8",
        timeout: 20_000,
        windowsHide: true
      }
    );

    expect(result.status, result.stderr).toBe(0);
    const contract = savedContract(result.stdout);
    expect(result.stdout).toContain("Radius.Core/applications@");
    expect(result.stdout).toContain("Not found: Radius.Data/neo4jDatabases");
    expect(contract).toMatchObject({
      contractVersion: 1,
      resources: [
        { type: "Radius.Core/applications" },
        { type: "Radius.Data/postgreSqlDatabases" }
      ],
      notFound: [
        {
          type: "Radius.Data/neo4jDatabases",
          message:
            'Definition for resource type "Radius.Data/neo4jDatabases" was not found in the generated catalog for this Radius release.'
        }
      ]
    });
    expect(contract.resources[1].recipe.definition).toContain(
      "'Radius.Data/postgreSqlDatabases': {"
    );
    expect(result.stderr).toBe("");
    expect(
      JSON.parse(
        fs.readFileSync(path.join(staging, "bicepconfig.json"), "utf8")
      )
    ).toEqual({
      experimentalFeaturesEnabled: { extensibility: true, ociEnabled: true },
      extensions: { radius: identity.extension }
    });
  });

  it("runs end to end with the managed version command and offline cache", () => {
    const home = temporaryDirectory();
    const staging = stagingDirectory(home);
    const fakeVersion = path.join(home, "version");
    fs.writeFileSync(
      fakeVersion,
      `console.log(${JSON.stringify(JSON.stringify(identity))});\n`
    );
    const cacheRoot = path.join(
      home,
      ".radius",
      "ai-extensions",
      "cache",
      "radius-resource-types",
      "v1"
    );
    seedCache(cacheRoot);

    const result = spawnSync(
      process.execPath,
      [
        "--import",
        offlineNetwork,
        script,
        "--provider",
        "azure",
        "--staging",
        staging,
        "Radius.Data/postgreSqlDatabases",
        "Radius.Compute/containers",
        "Radius.Compute/containerImages",
        "Radius.Core/applications"
      ],
      {
        cwd: home,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          RADIUS_RAD_BINARY: process.execPath
        },
        encoding: "utf8",
        timeout: 20_000,
        windowsHide: true
      }
    );
    expect(result.status, result.stderr).toBe(0);
    expect(Buffer.byteLength(result.stdout, "utf8")).toBeLessThan(128 * 1024);
    const contract = savedContract(result.stdout);
    // The pack source stays in the saved file; the card shows the registration.
    expect(result.stdout).not.toContain(
      contract.resources[0].recipe.packDefinition
    );
    expect(result.stdout).toContain("'Radius.Data/postgreSqlDatabases': {");
    expect(contract.radius).toBeUndefined();
    expect(contract.extension).toBeUndefined();
    expect(contract.notFound).toEqual([]);
    expect(
      contract.resources.map((resource: { type: string }) => resource.type)
    ).toEqual([
      "Radius.Data/postgreSqlDatabases",
      "Radius.Compute/containers",
      "Radius.Compute/containerImages",
      "Radius.Core/applications"
    ]);
    expect(
      contract.resources.every((resource: object) => "schema" in resource)
    ).toBe(true);
    expect(contract.resources[0].recipe).toMatchObject({
      status: "available",
      provenance: "managed-release-default",
      recipePack: "azure",
      repository: "radius-project/resource-types-contrib",
      commit: resourceTypesContribCommit,
      path: recipePackPath
    });
    expect(contract.resources[0].recipe.definition).toContain(
      "'Radius.Data/postgreSqlDatabases': {"
    );
    expect(contract.resources[0].recipe.implementation).toMatchObject({
      status: "unavailable",
      message: expect.stringContaining("supply the exact implementation")
    });
    expect(
      JSON.parse(
        fs.readFileSync(path.join(staging, "bicepconfig.json"), "utf8")
      )
    ).toEqual({
      experimentalFeaturesEnabled: { extensibility: true, ociEnabled: true },
      extensions: { radius: identity.extension }
    });
    expect(result.stderr).toBe("");
  });
});

describe("staged Bicep configuration", () => {
  it("registers the pinned AWS extension for AWS only", async () => {
    const radius = "br:ghcr.io/radius-project/bicep-types-radius:0.63";
    const awsRadius = AWS_RADIUS_TYPES.extension;
    const extensionsFor = async (
      provider: string,
      current?: Record<string, unknown>,
      extension = radius
    ) => {
      const root = temporaryDirectory();
      const staging = stagingDirectory(root);
      if (current !== undefined)
        fs.writeFileSync(
          path.join(root, ".radius", "bicepconfig.json"),
          JSON.stringify({ extensions: current })
        );
      await resolver.writeStagedBicepConfig(staging, extension, provider);
      return JSON.parse(
        fs.readFileSync(path.join(staging, "bicepconfig.json"), "utf8")
      ).extensions;
    };

    // The AWS resource types come from AWS_BICEP_TYPES, not the CLI's
    // release, whose AWS types lack ones the edge runtime deploys.
    expect(await extensionsFor("aws")).toEqual({
      radius: awsRadius,
      aws: AWS_BICEP_TYPES.extension
    });
    expect(await extensionsFor("aws", undefined, identity.extension)).toEqual({
      radius: awsRadius,
      aws: AWS_BICEP_TYPES.extension
    });
    expect(await extensionsFor("azure")).toEqual({ radius });
    const release = "br:ghcr.io/radius-project/bicep-types-aws:0.63";
    expect(await extensionsFor("azure", { aws: release })).toEqual({
      radius,
      aws: release
    });
    // A configured AWS extension is kept, even one Bicep will reject.
    expect(await extensionsFor("aws", { aws: 1 })).toEqual({
      radius: awsRadius,
      aws: 1
    });
    expect(await extensionsFor("aws", { aws: "br:example.io/aws:1" })).toEqual({
      radius: awsRadius,
      aws: "br:example.io/aws:1"
    });
    expect(
      await extensionsFor(
        "aws",
        { aws: "br:example.io/aws:1" },
        identity.extension
      )
    ).toEqual({ radius: awsRadius, aws: "br:example.io/aws:1" });
    expect(
      await extensionsFor("aws", {
        aws: "br:ghcr.io/radius-project/bicep-types-aws:0.62"
      })
    ).toEqual({
      radius: awsRadius,
      aws: "br:ghcr.io/radius-project/bicep-types-aws:0.62"
    });
  });

  it.each([
    [
      "the CLI's release tag that edge modeling wrote",
      (release: string) => release
    ],
    ["with whitespace", (release: string) => ` ${release} `],
    [
      "an earlier digest pin",
      () => `br:ghcr.io/radius-project/bicep-types-aws@sha256:${"c".repeat(64)}`
    ]
  ])(
    "moves an AWS extension modeling wrote, %s, to the pin on AWS only",
    async (_, written: (release: string) => string) => {
      const radius = "br:ghcr.io/radius-project/bicep-types-radius:0.63";
      const aws = written("br:ghcr.io/radius-project/bicep-types-aws:0.63");
      const extensionsFor = async (provider: string) => {
        const root = temporaryDirectory();
        const staging = stagingDirectory(root);
        fs.writeFileSync(
          path.join(root, ".radius", "bicepconfig.json"),
          JSON.stringify({ extensions: { radius, aws } })
        );
        await resolver.writeStagedBicepConfig(staging, radius, provider);
        return JSON.parse(
          fs.readFileSync(path.join(staging, "bicepconfig.json"), "utf8")
        ).extensions;
      };

      expect(await extensionsFor("aws")).toEqual({
        radius: AWS_RADIUS_TYPES.extension,
        aws: AWS_BICEP_TYPES.extension
      });
      expect(await extensionsFor("azure")).toEqual({ radius, aws });
    }
  );

  it("creates a minimal config and fills a blank Radius alias", async () => {
    const root = temporaryDirectory();
    const staging = stagingDirectory(root);

    await resolver.writeStagedBicepConfig(staging, identity.extension);
    expect(
      JSON.parse(
        fs.readFileSync(path.join(staging, "bicepconfig.json"), "utf8")
      )
    ).toEqual({
      experimentalFeaturesEnabled: { extensibility: true, ociEnabled: true },
      extensions: { radius: identity.extension }
    });
    const blankRoot = temporaryDirectory();
    const blankStaging = stagingDirectory(blankRoot);
    fs.writeFileSync(
      path.join(blankRoot, ".radius", "bicepconfig.json"),
      JSON.stringify({ extensions: { radius: "   " } })
    );
    await resolver.writeStagedBicepConfig(blankStaging, identity.extension);
    expect(
      JSON.parse(
        fs.readFileSync(path.join(blankStaging, "bicepconfig.json"), "utf8")
      ).extensions.radius
    ).toBe(identity.extension);
  });

  it("uses the current Radius config when no staged config exists", async () => {
    const root = temporaryDirectory();
    const staging = stagingDirectory(root);
    fs.writeFileSync(
      path.join(root, ".radius", "bicepconfig.json"),
      JSON.stringify({
        analyzers: { core: { enabled: false } },
        experimentalFeaturesEnabled: {
          symbolicNameCodegen: true,
          ociEnabled: false
        },
        extensions: {
          radius: `  ${identity.extension}  `,
          aws: "br:ghcr.io/radius-project/bicep-types-aws:0.61.0",
          customTypes: "./custom-types.tgz"
        }
      })
    );

    await resolver.writeStagedBicepConfig(staging, identity.extension);

    expect(
      JSON.parse(
        fs.readFileSync(path.join(staging, "bicepconfig.json"), "utf8")
      )
    ).toEqual({
      analyzers: { core: { enabled: false } },
      experimentalFeaturesEnabled: {
        symbolicNameCodegen: true,
        extensibility: true,
        ociEnabled: true
      },
      extensions: {
        radius: identity.extension,
        aws: "br:ghcr.io/radius-project/bicep-types-aws:0.61.0",
        customTypes: "./custom-types.tgz"
      }
    });
  });

  it("preserves a staged customTypes alias on its first run", async () => {
    const staging = stagingDirectory();
    fs.writeFileSync(
      path.join(staging, "bicepconfig.json"),
      JSON.stringify({
        extensions: { customTypes: "./custom-types.tgz" }
      })
    );

    await resolver.writeStagedBicepConfig(staging, identity.extension);

    expect(
      JSON.parse(
        fs.readFileSync(path.join(staging, "bicepconfig.json"), "utf8")
      )
    ).toEqual({
      experimentalFeaturesEnabled: { extensibility: true, ociEnabled: true },
      extensions: {
        customTypes: "./custom-types.tgz",
        radius: identity.extension
      }
    });
  });

  it("fails without writing for mismatched, malformed, or fake staging input", async () => {
    const root = temporaryDirectory();
    const staging = stagingDirectory(root);
    const config = path.join(root, ".radius", "bicepconfig.json");
    fs.writeFileSync(
      config,
      JSON.stringify({
        extensions: { radius: "br:biceptypes.azurecr.io/radius:latest" }
      })
    );
    await expect(
      resolver.writeStagedBicepConfig(staging, identity.extension)
    ).rejects.toThrow(/cannot be updated automatically/u);
    expect(fs.existsSync(path.join(staging, "bicepconfig.json"))).toBe(false);

    fs.writeFileSync(config, "{");
    await expect(
      resolver.writeStagedBicepConfig(staging, identity.extension)
    ).rejects.toThrow(/Could not parse/u);
    expect(fs.existsSync(path.join(staging, "bicepconfig.json"))).toBe(false);

    await expect(
      resolver.writeStagedBicepConfig(root, identity.extension)
    ).rejects.toThrow(/Invalid Radius staging/u);
  });

  it("preserves a compatible released ACR Radius pin without rewriting the current config", async () => {
    const root = temporaryDirectory();
    const staging = stagingDirectory(root);
    const config = path.join(root, ".radius", "bicepconfig.json");
    const original = JSON.stringify({
      extensions: { radius: "br:biceptypes.azurecr.io/radius:0.60" }
    });
    fs.writeFileSync(config, original);

    await resolver.writeStagedBicepConfig(staging, identity.extension);

    expect(fs.readFileSync(config, "utf8")).toBe(original);
    expect(
      JSON.parse(
        fs.readFileSync(path.join(staging, "bicepconfig.json"), "utf8")
      ).extensions.radius
    ).toBe("br:biceptypes.azurecr.io/radius:0.60");
  });

  it("rejects malformed config sections, aliases, and staging records", async () => {
    for (const configValue of [
      [],
      { experimentalFeaturesEnabled: [] },
      { extensions: [] },
      { extensions: { radius: 60 } }
    ]) {
      const root = temporaryDirectory();
      const staging = stagingDirectory(root);
      fs.writeFileSync(
        path.join(root, ".radius", "bicepconfig.json"),
        JSON.stringify(configValue)
      );
      await expect(
        resolver.writeStagedBicepConfig(staging, identity.extension)
      ).rejects.toThrow(/must be an object|must be a string|Could not parse/u);
      expect(fs.existsSync(path.join(staging, "bicepconfig.json"))).toBe(false);
    }

    const wrongName = path.join(
      temporaryDirectory(),
      ".radius",
      "staging-test"
    );
    fs.mkdirSync(wrongName, { recursive: true });
    fs.writeFileSync(path.join(wrongName, STAGING_RUN_RECORD), "{}");
    await expect(
      resolver.writeStagedBicepConfig(wrongName, identity.extension)
    ).rejects.toThrow(/Invalid Radius staging/u);

    const invalidRun = stagingDirectory();
    fs.rmSync(path.join(invalidRun, STAGING_RUN_RECORD));
    fs.mkdirSync(path.join(invalidRun, STAGING_RUN_RECORD));
    await expect(
      resolver.writeStagedBicepConfig(invalidRun, identity.extension)
    ).rejects.toThrow(/Invalid Radius staging/u);
  });

  it("requires a parseable staging record with a valid baseline", async () => {
    for (const record of [
      "not valid json",
      "null",
      "[]",
      "{}",
      JSON.stringify({ baseline: null }),
      JSON.stringify({ baseline: [] }),
      JSON.stringify({ baseline: { "app.bicep": 7 } })
    ]) {
      const staging = stagingDirectory();
      fs.writeFileSync(path.join(staging, STAGING_RUN_RECORD), record);

      await expect(
        resolver.writeStagedBicepConfig(staging, identity.extension)
      ).rejects.toThrow(/Invalid Radius staging/u);
      expect(fs.existsSync(path.join(staging, "bicepconfig.json"))).toBe(false);
    }

    const staging = stagingDirectory();
    fs.writeFileSync(
      path.join(staging, STAGING_RUN_RECORD),
      JSON.stringify({
        version: 1,
        runId: "test",
        startedAt: "2026-01-01T00:00:00.000Z",
        baseline: {
          "app.bicep": null,
          "bicepconfig.json": "0123456789abcdef"
        }
      })
    );
    await resolver.writeStagedBicepConfig(staging, identity.extension);
    expect(fs.existsSync(path.join(staging, "bicepconfig.json"))).toBe(true);
  });
});

describe("updating Radius-owned release pins", () => {
  const registry = "br:biceptypes.azurecr.io/radius";
  const edge = "br:ghcr.io/radius-project/bicep-types-radius:edge";

  interface PinCase {
    pin: string;
    // Raw text of .radius/app.origin.json, or null for no record.
    origin: string | null;
    cli?: string;
  }

  function origin(radiusVersion: unknown): string {
    return `${JSON.stringify({
      generatedAt: "2026-01-01T00:00:00.000Z",
      sourceCommit: "a".repeat(40),
      skillVersion: "1",
      radiusVersion,
      appBicepHash: "sha256:model"
    })}\n`;
  }

  function arrange({ pin, origin: originText }: PinCase) {
    const root = temporaryDirectory();
    const staging = stagingDirectory(root);
    const current = path.join(root, ".radius", "bicepconfig.json");
    const currentText = `${JSON.stringify(
      {
        analyzers: { core: { enabled: true } },
        experimentalFeaturesEnabled: { extensibility: true, ociEnabled: true },
        extensions: { radius: pin, customTypes: "./custom-types.tgz" }
      },
      null,
      2
    )}\n`;
    fs.writeFileSync(current, currentText);
    if (originText !== null) {
      fs.writeFileSync(
        path.join(root, ".radius", "app.origin.json"),
        originText
      );
    }
    return { staging, current, currentText };
  }

  it.each([
    ["a stable pin", `${registry}:0.59`, origin("0.59"), identity.extension],
    ["an edge pin", edge, origin("edge"), identity.extension],
    ["a legacy developer pin", `${registry}:latest`, origin("latest"), edge],
    [
      "a legacy edge pin",
      `${registry}:latest`,
      origin("latest"),
      identity.extension
    ],
    [
      "a prerelease pin",
      `${registry}:0.61.0-rc1`,
      origin("0.61.0-rc1"),
      `${registry}:0.61`
    ]
  ])(
    "moves %s the last run saved to the managed extension",
    async (_label, pin, originText, cli) => {
      const { staging, current, currentText } = arrange({
        pin,
        origin: originText
      });

      await resolver.writeStagedBicepConfig(staging, cli);

      expect(
        JSON.parse(
          fs.readFileSync(path.join(staging, "bicepconfig.json"), "utf8")
        )
      ).toEqual({
        analyzers: { core: { enabled: true } },
        experimentalFeaturesEnabled: { extensibility: true, ociEnabled: true },
        extensions: { radius: cli, customTypes: "./custom-types.tgz" }
      });
      // The move is staged like every other file in the run. `.radius/` stays
      // byte-identical until the run publishes.
      expect(fs.readFileSync(current, "utf8")).toBe(currentText);
    }
  );

  it.each([
    ["no origin record", null],
    [
      "a legacy origin record",
      JSON.stringify({ skillVersion: "0.1.1", appBicepHash: "sha256:model" })
    ],
    ["an empty saved version", origin("")],
    ["a different saved version", origin("0.60")],
    ["a non-string saved version", origin(61)],
    ["invalid origin JSON", "{"],
    ["a non-object origin record", "[]"]
  ])(
    "updates a legacy 0.61 pin to 0.62 with %s and preserves published files",
    async (_label, originText) => {
      const { staging, current, currentText } = arrange({
        pin: `${registry}:0.61`,
        origin: originText
      });
      const cli = `${registry}:0.62`;

      await resolver.writeStagedBicepConfig(staging, cli);
      await resolver.writeStagedBicepConfig(staging, cli);

      expect(
        JSON.parse(
          fs.readFileSync(path.join(staging, "bicepconfig.json"), "utf8")
        )
      ).toEqual({
        analyzers: { core: { enabled: true } },
        experimentalFeaturesEnabled: { extensibility: true, ociEnabled: true },
        extensions: { radius: cli, customTypes: "./custom-types.tgz" }
      });
      expect(fs.readFileSync(current, "utf8")).toBe(currentText);
      const originPath = path.join(path.dirname(current), "app.origin.json");
      if (originText === null) {
        expect(fs.existsSync(originPath)).toBe(false);
      } else {
        expect(fs.readFileSync(originPath, "utf8")).toBe(originText);
      }
    }
  );

  it.each([
    ["numeric minor ordering", "0.9", "0.10"],
    ["a prerelease becoming stable", "0.62.0-rc1", "0.62"],
    ["numeric prerelease ordering", "0.62.0-rc.9", "0.62.0-rc.10"]
  ])("updates without origin metadata using %s", async (_label, pin, cli) => {
    const { staging } = arrange({
      pin: `${registry}:${pin}`,
      origin: null
    });

    await resolver.writeStagedBicepConfig(staging, `${registry}:${cli}`);

    expect(
      JSON.parse(
        fs.readFileSync(path.join(staging, "bicepconfig.json"), "utf8")
      ).extensions.radius
    ).toBe(`${registry}:${cli}`);
  });

  it.each([
    ["an edge pin has a different saved version", edge, origin("0.58")],
    ["an edge pin has no origin record", edge, null],
    ["an edge origin record is not JSON", edge, "{"],
    ["an edge origin record is not an object", edge, "[]"],
    ["an edge saved version is not a string", edge, origin(59)],
    ["an edge pin has no saved version", edge, origin("")],
    ["the pin is a local package", "./radius.tgz", origin("")],
    [
      "the pin has an unrecognized version",
      `${registry}:custom`,
      origin("custom")
    ],
    [
      "the pin names another registry",
      "br:example.invalid/radius:0.59",
      origin("0.59")
    ]
  ])(
    "leaves a pin unchanged and fails when %s",
    async (_label, pin, originText) => {
      const { staging } = arrange({ pin, origin: originText });

      await expect(
        resolver.writeStagedBicepConfig(staging, identity.extension)
      ).rejects.toThrow(
        /cannot be updated automatically to managed Radius extension "br:biceptypes\.azurecr\.io\/radius:0\.60", so it was left unchanged\. Ask the user to set extensions\.radius/u
      );
      expect(fs.existsSync(path.join(staging, "bicepconfig.json"))).toBe(false);
    }
  );

  it.each([
    ["the last run saved it", origin("0.61")],
    ["no version was saved", origin("")],
    ["there is no origin record", null]
  ])(
    "never moves a pin newer than the managed extension back, even when %s",
    async (_label, originText) => {
      const { staging } = arrange({
        pin: `${registry}:0.61`,
        origin: originText
      });

      await expect(
        resolver.writeStagedBicepConfig(staging, identity.extension)
      ).rejects.toThrow(
        /is newer than the managed Radius CLI's .* Update the Radius plugin and run modeling again\. Do not change extensions\.radius\./u
      );
      expect(fs.existsSync(path.join(staging, "bicepconfig.json"))).toBe(false);
    }
  );

  it("preserves the published ACR channel across the v0.62.1 registry switch", async () => {
    const pin = `${registry}:0.62`;
    const { staging, current, currentText } = arrange({ pin, origin: null });
    await resolver.writeStagedBicepConfig(
      staging,
      resolver.deriveExtensionReference("v0.62.1")
    );
    expect(
      JSON.parse(
        fs.readFileSync(path.join(staging, "bicepconfig.json"), "utf8")
      ).extensions.radius
    ).toBe(pin);
    expect(fs.readFileSync(current, "utf8")).toBe(currentText);
  });

  const awsPin = AWS_RADIUS_TYPES.extension;
  const olderAwsPin = `br:ghcr.io/radius-project/bicep-types-radius@sha256:${"1".repeat(64)}`;
  const staged = (staging: string) =>
    JSON.parse(fs.readFileSync(path.join(staging, "bicepconfig.json"), "utf8"))
      .extensions.radius;

  it.each([
    ["the managed release", identity.extension, origin("0.60")],
    ["an older release with no origin record", `${registry}:0.59`, null],
    ["a saved edge pin", edge, origin("edge")],
    ["an older AWS types pin", olderAwsPin, origin("edge")],
    ["the AWS types pin", awsPin, null]
  ])(
    "pins the AWS types over %s for an AWS run",
    async (_label, pin, originText) => {
      const { staging, current, currentText } = arrange({
        pin,
        origin: originText
      });

      await resolver.writeStagedBicepConfig(staging, identity.extension, "aws");
      await resolver.writeStagedBicepConfig(staging, identity.extension, "aws");

      expect(staged(staging)).toBe(awsPin);
      expect(fs.readFileSync(current, "utf8")).toBe(currentText);
    }
  );

  it.each([
    ["its own pin", edge, null],
    ["a saved older AWS types pin", olderAwsPin, origin("edge")]
  ])(
    "pins the AWS types over %s with an edge CLI",
    async (_label, pin, originText) => {
      const { staging } = arrange({ pin, origin: originText });

      await resolver.writeStagedBicepConfig(staging, edge, "aws");

      expect(staged(staging)).toBe(awsPin);
    }
  );

  it("leaves an older AWS types pin the last run did not save for an edge CLI", async () => {
    const { staging } = arrange({ pin: olderAwsPin, origin: null });

    await expect(
      resolver.writeStagedBicepConfig(staging, edge, "aws")
    ).rejects.toThrow(/cannot be updated automatically/u);
  });

  it("moves a saved AWS types pin back to the managed release for an Azure run", async () => {
    const { staging } = arrange({ pin: awsPin, origin: origin("edge") });

    await resolver.writeStagedBicepConfig(staging, identity.extension, "azure");

    expect(staged(staging)).toBe(identity.extension);
  });

  it.each([
    ["the AWS types pin", awsPin, origin("edge")],
    ["an older AWS types pin with no origin record", olderAwsPin, null]
  ])(
    "keeps %s for a run without a provider",
    async (_label, pin, originText) => {
      const { staging } = arrange({ pin, origin: originText });

      await resolver.writeStagedBicepConfig(staging, identity.extension);

      expect(staged(staging)).toBe(pin);
    }
  );

  it("still moves a saved edge tag for a run without a provider", async () => {
    const { staging } = arrange({ pin: edge, origin: origin("edge") });

    await resolver.writeStagedBicepConfig(staging, identity.extension);

    expect(staged(staging)).toBe(identity.extension);
  });

  it.each([
    ["an edge pin the last run did not save", edge, origin("0.60"), "aws"],
    ["a local package", "./radius.tgz", origin(""), "aws"],
    [
      "an AWS types pin the last run did not save",
      awsPin,
      origin("0.60"),
      "azure"
    ]
  ])(
    "leaves %s unchanged and fails",
    async (_label, pin, originText, provider) => {
      const { staging } = arrange({ pin, origin: originText });
      const target = provider === "aws" ? awsPin : identity.extension;

      await expect(
        resolver.writeStagedBicepConfig(staging, identity.extension, provider)
      ).rejects.toThrow(
        `cannot be updated automatically to managed Radius extension "${target}"`
      );
      expect(fs.existsSync(path.join(staging, "bicepconfig.json"))).toBe(false);
    }
  );

  it("never moves a release pin newer than the managed CLI to the AWS types", async () => {
    const { staging } = arrange({
      pin: `${registry}:0.61`,
      origin: origin("0.61")
    });

    await expect(
      resolver.writeStagedBicepConfig(staging, identity.extension, "aws")
    ).rejects.toThrow(
      `is newer than the managed Radius CLI's ("${identity.extension}")`
    );
    expect(fs.existsSync(path.join(staging, "bicepconfig.json"))).toBe(false);
  });

  it.each([
    [identity.extension, origin("0.60")],
    [`${registry}:latest`, null],
    [`${registry}:latest`, origin("edge")]
  ])(
    "rejects moving %s to edge without a verified legacy rolling pin",
    async (pin, originText) => {
      const { staging } = arrange({ pin, origin: originText });
      await expect(
        resolver.writeStagedBicepConfig(staging, edge)
      ).rejects.toThrow(/cannot be updated automatically/u);
      expect(fs.existsSync(path.join(staging, "bicepconfig.json"))).toBe(false);
    }
  );
});

describe("staged resolved types", () => {
  const RESOLVED_TYPES = "resolved-types.json";
  const postgreSqlType = "Radius.Data/postgreSqlDatabases@2025-08-01-preview";

  function readResolvedTypes(staging: string): unknown {
    return JSON.parse(
      fs.readFileSync(path.join(staging, RESOLVED_TYPES), "utf8")
    );
  }

  async function resolvePostgreSql() {
    const cacheRoot = temporaryDirectory();
    seedCache(cacheRoot);
    return await resolver.resolveRadiusTypes(
      ["Radius.Data/postgreSqlDatabases"],
      {
        ...managedIdentityOptions(),
        cacheRoot,
        fetchImpl: fixtureFetch([])
      }
    );
  }

  it("stages the schema sensitivity of every resolved property", async () => {
    const staging = stagingDirectory();
    const contract = await resolvePostgreSql();

    await resolver.writeStagedResolvedTypes(staging, contract.resources);

    expect(readResolvedTypes(staging)).toEqual({
      contractVersion: 1,
      types: {
        [postgreSqlType]: {
          application: false,
          connections: false,
          environment: false,
          host: false,
          password: true,
          port: false,
          size: false,
          username: false
        }
      }
    });
  });

  it("merges the types a later invocation resolves", async () => {
    const staging = stagingDirectory();
    await resolver.writeStagedResolvedTypes(staging, [
      {
        type: "Radius.Messaging/rabbitMQ",
        apiVersion: "2025-08-01-preview",
        schema: {
          type: "object",
          properties: {
            properties: {
              type: "object",
              properties: { password: { type: "string" } }
            }
          }
        }
      }
    ]);
    const contract = await resolvePostgreSql();

    await resolver.writeStagedResolvedTypes(staging, contract.resources);

    const staged = readResolvedTypes(staging) as {
      types: Record<string, unknown>;
    };
    expect(Object.keys(staged.types)).toEqual([
      postgreSqlType,
      "Radius.Messaging/rabbitMQ@2025-08-01-preview"
    ]);
    expect(
      staged.types["Radius.Messaging/rabbitMQ@2025-08-01-preview"]
    ).toEqual({ password: false });
  });

  it("stages nothing when the run resolved no type", async () => {
    const staging = stagingDirectory();

    await resolver.writeStagedResolvedTypes(staging, []);

    expect(fs.existsSync(path.join(staging, RESOLVED_TYPES))).toBe(false);
  });

  it("records a property that any variant of a discriminated envelope marks sensitive", async () => {
    const staging = stagingDirectory();

    await resolver.writeStagedResolvedTypes(staging, [
      {
        type: "Radius.Test/discriminated",
        apiVersion: "2025-08-01-preview",
        schema: {
          type: "object",
          properties: {
            properties: {
              type: "object",
              discriminator: "kind",
              properties: { kind: { type: "string" } },
              variants: {
                inline: {
                  properties: {
                    kind: { type: "string" },
                    credential: { type: "string", sensitive: true }
                  }
                },
                reference: {
                  properties: {
                    kind: { type: "string" },
                    credential: { type: "string" }
                  }
                }
              }
            }
          }
        }
      }
    ]);

    expect(
      (readResolvedTypes(staging) as { types: Record<string, unknown> }).types[
        "Radius.Test/discriminated@2025-08-01-preview"
      ]
    ).toEqual({ kind: false, credential: true });
  });

  it.each([
    { name: "no properties at all", schema: { type: "object" } },
    {
      name: "no properties envelope",
      schema: { type: "object", properties: { name: { type: "string" } } }
    },
    {
      name: "an envelope with no properties",
      schema: {
        type: "object",
        properties: { properties: { type: "object" } }
      }
    },
    {
      name: "a variant with no properties",
      schema: {
        type: "object",
        properties: {
          properties: { type: "object", properties: {}, variants: { a: {} } }
        }
      }
    },
    {
      name: "a variant that is not an object",
      schema: {
        type: "object",
        properties: {
          properties: { type: "object", properties: {}, variants: { a: null } }
        }
      }
    },
    {
      name: "a property that is not an object",
      schema: {
        type: "object",
        properties: {
          properties: { type: "object", properties: { size: null } }
        }
      },
      expected: { size: false }
    }
  ])(
    "derives no sensitive property from a schema with $name",
    async ({ schema, expected = {} }) => {
      const staging = stagingDirectory();

      await resolver.writeStagedResolvedTypes(staging, [
        { type: "Radius.Test/empty", apiVersion: "2025-08-01-preview", schema }
      ]);

      expect(
        (readResolvedTypes(staging) as { types: Record<string, unknown> })
          .types["Radius.Test/empty@2025-08-01-preview"]
      ).toEqual(expected);
    }
  );

  it.each([
    { name: "unparseable", staged: "{not json", expected: /Could not parse/u },
    {
      name: "from another contract version",
      staged: JSON.stringify({ contractVersion: 2, types: {} }),
      expected: /not a version 1 contract/u
    },
    {
      name: "missing its type map",
      staged: JSON.stringify({ contractVersion: 1 }),
      expected: /not a version 1 contract/u
    },
    {
      name: "a JSON array",
      staged: "[]",
      expected: /not a version 1 contract/u
    },
    {
      name: "holding a type entry that is not an object",
      staged: JSON.stringify({
        contractVersion: 1,
        types: { "Radius.Messaging/rabbitMQ@2025-08-01-preview": "password" }
      }),
      expected:
        /do not map each property of "Radius\.Messaging\/rabbitMQ@2025-08-01-preview" to a boolean/u
    },
    {
      name: "holding a non-boolean property sensitivity",
      staged: JSON.stringify({
        contractVersion: 1,
        types: {
          "Radius.Messaging/rabbitMQ@2025-08-01-preview": { password: "false" }
        }
      }),
      expected:
        /do not map each property of "Radius\.Messaging\/rabbitMQ@2025-08-01-preview" to a boolean/u
    },
    {
      name: "holding a null type entry",
      staged: JSON.stringify({
        contractVersion: 1,
        types: { "Radius.Test/empty@2025-08-01-preview": null }
      }),
      expected: /do not map each property of "Radius\.Test\/empty/u
    }
  ])(
    "refuses a staged contract that is $name",
    async ({ staged, expected }) => {
      const staging = stagingDirectory();
      fs.writeFileSync(path.join(staging, RESOLVED_TYPES), staged);

      await expect(
        resolver.writeStagedResolvedTypes(staging, [
          {
            type: "Radius.Test/empty",
            apiVersion: "2025-08-01-preview",
            schema: { type: "object" }
          }
        ])
      ).rejects.toThrow(expected);
      expect(fs.readFileSync(path.join(staging, RESOLVED_TYPES), "utf8")).toBe(
        staged
      );
    }
  );

  it("validates the staging directory before writing", async () => {
    const staging = path.join(
      temporaryDirectory(),
      ".radius",
      `${STAGING_DIR_PREFIX}missing`
    );

    await expect(
      resolver.writeStagedResolvedTypes(staging, [
        {
          type: "Radius.Test/empty",
          apiVersion: "2025-08-01-preview",
          schema: { type: "object" }
        }
      ])
    ).rejects.toThrow(/Invalid Radius staging directory/u);
  });

  it("stages the resolved types the command resolved", async () => {
    let stdout = "";
    const staging = stagingDirectory();
    const writeResolvedTypes = vi.fn();
    const resource = {
      type: "Radius.Core/applications",
      apiVersion: "2025-08-01-preview",
      schema: { type: "object" }
    };

    const status = await resolver.main(
      ["--provider", "azure", "--staging", staging, "Radius.Core/applications"],
      {
        stdout: { write: (value: string) => (stdout += value) },
        stderr: { write: () => {} },
        resolve: async () => ({
          contractVersion: 1,
          extension: identity.extension,
          resources: [resource],
          notFound: []
        }),
        writeConfig: async () => {},
        writeResolvedTypes
      }
    );

    expect(status).toBe(0);
    expect(stdout).not.toBe("");
    expect(writeResolvedTypes).toHaveBeenCalledExactlyOnceWith(staging, [
      resource
    ]);
  });

  it("keeps stdout empty when the resolved types cannot be staged", async () => {
    let stdout = "";
    let stderr = "";
    const staging = stagingDirectory();

    const status = await resolver.main(
      ["--provider", "azure", "--staging", staging, "Radius.Core/applications"],
      {
        stdout: { write: (value: string) => (stdout += value) },
        stderr: { write: (value: string) => (stderr += value) },
        resolve: async () => ({
          contractVersion: 1,
          extension: identity.extension,
          resources: [
            {
              type: "Radius.Core/applications",
              apiVersion: "2025-08-01-preview",
              schema: { type: "object" }
            }
          ],
          notFound: []
        }),
        writeConfig: async () => {},
        writeResolvedTypes: async () => {
          throw new Error("staged resolved types are unwritable");
        }
      }
    );

    expect(status).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("staged resolved types are unwritable\n");
  });
});
