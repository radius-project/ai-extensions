// The shared Radius type loader, through types.mjs: it reads the definitions
// that Radius generates at the commit of the installed rad, caches them by
// that commit, and never reads the Bicep cache.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createStageWorkspace,
  type FetchResponses,
  RAD_COMMIT,
  radiusTypeDefinitions,
  TYPES_FILE,
  TYPES_INDEX_URL,
  TYPES_ROOT_URL,
  type StageWorkspace
} from "./support/harness.js";

const DATABASE = "Radius.Data/postgreSqlDatabases";
const DEFINITIONS = radiusTypeDefinitions();
const INDEX = String(DEFINITIONS[TYPES_INDEX_URL]);
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

let workspace: StageWorkspace | undefined;
afterEach(() => {
  workspace?.cleanup();
  workspace = undefined;
});

function setup(fetchResponses: FetchResponses = {}): StageWorkspace {
  workspace = createStageWorkspace({ fetchResponses });
  return workspace;
}

const types = (w: StageWorkspace, ...args: string[]) =>
  w.runScript(
    path.join(w.skillsRoot, "radius-app-model", "scripts", "types.mjs"),
    ...args
  );

function expectDatabaseCard(w: StageWorkspace) {
  const result = types(w, DATABASE);
  expect(result.status, result.stdout).toBe(0);
  expect(result.stdout).toContain(
    "password: string (sensitive) - The password."
  );
}

describe("Radius type definitions", () => {
  it("prints whether each property is required, read-only, write-only, or sensitive", () => {
    const w = setup();

    const result = types(w, DATABASE);

    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).toContain(
      [
        "    database: string (required)",
        "    username: string",
        "    password: string (sensitive) - The password.",
        "    host: string (read-only) - The host name.",
        "    initialSchema: string (write-only) - SQL that runs once, when the database is created."
      ].join("\n")
    );
  });

  it("fails for a type that the definitions do not have", () => {
    const w = setup();

    const result = types(w, "Radius.Data/unknownThings", DATABASE);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      "Radius.Data/unknownThings: not a type in br:biceptypes.azurecr.io/radius:0.60. Run node types.mjs to list the types."
    );
    expect(result.stdout).toContain(`${DATABASE}@2025-08-01-preview`);
  });

  it("reads the definitions at the commit of rad, not the Bicep cache", () => {
    const w = setup();
    const bicepCache = path.join(
      w.home,
      ".bicep",
      "br",
      "biceptypes.azurecr.io",
      "radius",
      "0.60$"
    );
    mkdirSync(bicepCache, { recursive: true });
    writeFileSync(path.join(bicepCache, "types.tgz"), "a stale package");

    expectDatabaseCard(w);
    expect(
      JSON.parse(readFileSync(w.typesCache(RAD_COMMIT, "index.json"), "utf8"))
    ).toEqual(JSON.parse(String(DEFINITIONS[TYPES_INDEX_URL])));
    expect(existsSync(w.typesCache(RAD_COMMIT, ...TYPES_FILE.split("/")))).toBe(
      true
    );
  });

  it("uses the cached definitions without the network", () => {
    const w = setup();
    expectDatabaseCard(w);
    w.env.FAKE_FETCH_RESPONSES = "{}";

    expectDatabaseCard(w);
  });

  it("downloads a damaged cached file again", () => {
    const w = setup();
    expectDatabaseCard(w);
    const cached = w.typesCache(RAD_COMMIT, ...TYPES_FILE.split("/"));
    writeFileSync(cached, "{");

    expectDatabaseCard(w);
    expect(() => JSON.parse(readFileSync(cached, "utf8"))).not.toThrow();
  });

  it("downloads a cached file again when it is JSON of the wrong shape", () => {
    const w = setup();
    expectDatabaseCard(w);
    const cached = w.typesCache(RAD_COMMIT, "index.json");
    writeFileSync(cached, "[]");

    expectDatabaseCard(w);
    expect(JSON.parse(readFileSync(cached, "utf8"))).toEqual(JSON.parse(INDEX));
  });

  it("works without the cache when a cached file cannot be removed", () => {
    const w = setup();
    mkdirSync(w.typesCache(RAD_COMMIT, "index.json", "folder"), {
      recursive: true
    });

    expectDatabaseCard(w);
  });

  // Windows does not keep POSIX file modes.
  it.skipIf(process.platform === "win32")(
    "caches each file so that only the user can read it",
    () => {
      const w = setup();

      expectDatabaseCard(w);

      const folder = w.typesCache(RAD_COMMIT);
      for (const file of [
        path.join(folder, "index.json"),
        path.join(folder, ...TYPES_FILE.split("/"))
      ])
        expect(statSync(file).mode & 0o777, file).toBe(0o600);
      expect(
        readdirSync(folder, { recursive: true }).filter((name) =>
          String(name).endsWith(".tmp")
        )
      ).toEqual([]);
    }
  );

  it("tries a temporary server error a second time", () => {
    const w = setup({
      [TYPES_INDEX_URL]: [503, String(DEFINITIONS[TYPES_INDEX_URL])]
    });

    expectDatabaseCard(w);
  });

  it.each([
    ["an HTTP 408", 408],
    ["an HTTP 429", 429],
    ["a network error", { error: "network" as const }]
  ])("tries %s a second time", (_name, first) => {
    const w = setup({ [TYPES_INDEX_URL]: [first, INDEX] });

    expectDatabaseCard(w);
  });

  it("waits as long as Retry-After asks before the second try", () => {
    const w = setup({
      [TYPES_INDEX_URL]: [
        { status: 503, headers: { "retry-after": "1" } },
        INDEX
      ]
    });
    const started = performance.now();

    expectDatabaseCard(w);

    expect(performance.now() - started).toBeGreaterThanOrEqual(1_000);
  });

  it("waits no longer than 5 seconds when Retry-After asks for more", () => {
    const w = setup({
      [TYPES_INDEX_URL]: [
        { status: 503, headers: { "retry-after": "60" } },
        INDEX
      ]
    });
    const started = performance.now();

    expectDatabaseCard(w);

    const waited = performance.now() - started;
    expect(waited).toBeGreaterThanOrEqual(5_000);
    expect(waited).toBeLessThan(10_000);
  });

  it.each([
    [
      "a commit with no definitions",
      { [TYPES_INDEX_URL]: 404 },
      `Could not download the Radius type definitions ${TYPES_INDEX_URL}: HTTP 404: no definitions are published for this commit. Fix: install a Radius CLI release, then run this again.`,
      false
    ],
    [
      "a client error",
      // A second try would succeed, so this shows that there is none.
      { [TYPES_INDEX_URL]: [403, INDEX] },
      `Could not download the Radius type definitions ${TYPES_INDEX_URL}: HTTP 403. Fix: check the network connection, then run this again.`,
      false
    ],
    [
      "a response larger than the limit",
      { [TYPES_INDEX_URL]: { size: MAX_RESPONSE_BYTES + 1 } },
      `Could not download the Radius type definitions ${TYPES_INDEX_URL}: the response is larger than ${MAX_RESPONSE_BYTES} bytes.`,
      false
    ],
    [
      "a declared length larger than the limit",
      {
        [TYPES_INDEX_URL]: {
          headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) }
        }
      },
      `Could not download the Radius type definitions ${TYPES_INDEX_URL}: the response is larger than ${MAX_RESPONSE_BYTES} bytes.`,
      false
    ],
    [
      "a server that does not answer in time",
      { [TYPES_INDEX_URL]: { error: "timeout" as const } },
      `Could not download the Radius type definitions ${TYPES_INDEX_URL}: no response in 15 seconds.`,
      false
    ],
    [
      "a server error that lasts",
      // A third try would succeed, so this shows that there is only a second.
      { [TYPES_INDEX_URL]: [503, 503, INDEX] },
      `Could not download the Radius type definitions ${TYPES_INDEX_URL}: HTTP 503. Fix: check the network connection, then run this again.`,
      false
    ],
    [
      "a redirect",
      {
        [TYPES_INDEX_URL]: { redirect: "https://example.invalid/index.json" },
        "https://example.invalid/index.json": INDEX
      },
      `Could not download the Radius type definitions ${TYPES_INDEX_URL}: fetch failed.`,
      false
    ],
    [
      "an index without resources",
      { [TYPES_INDEX_URL]: "[]" },
      `${TYPES_INDEX_URL} is not a Radius type definitions file: it has no resources object. Fix: tell the user.`,
      false
    ],
    [
      "a types file that is not a list",
      { [`${TYPES_ROOT_URL}/${TYPES_FILE}`]: "{}" },
      "is not a Radius type definitions file: it is not a JSON array.",
      true
    ],
    [
      "a reference that leaves the definitions folder",
      {
        [TYPES_INDEX_URL]: JSON.stringify({
          resources: {
            [`${DATABASE}@2025-08-01-preview`]: {
              $ref: "radius/../../escape/types.json#/1"
            }
          }
        })
      },
      'the resource reference "radius/../../escape/types.json#/1" is not valid',
      false
    ]
  ])("refuses %s", (_name, responses, expected, indexCached) => {
    const w = setup(responses);

    const result = types(w, DATABASE);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(expected);
    // Only a file that passed its checks is cached.
    expect(existsSync(w.typesCache(RAD_COMMIT, "index.json"))).toBe(
      indexCached
    );
    expect(existsSync(w.typesCache(RAD_COMMIT, ...TYPES_FILE.split("/")))).toBe(
      false
    );
    expect(existsSync(path.join(w.typesCache(), "escape"))).toBe(false);
  });

  it("refuses when rad reports no release commit", () => {
    const w = setup();
    w.env.FAKE_RAD_COMMIT = "not-a-commit";

    const result = types(w, DATABASE);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      "No Radius CLI was found, or rad reports no release commit, so the types of br:biceptypes.azurecr.io/radius:0.60 are unknown."
    );
  });

  it("keeps the cache of the current commit and the newest other commit", () => {
    const w = setup();
    const folders = {
      newest: "b".repeat(40),
      older: "a".repeat(40),
      oldest: "c".repeat(40)
    };
    for (const [age, name] of Object.entries(folders)) {
      mkdirSync(w.typesCache(name), { recursive: true });
      const seconds = { newest: 3_000, older: 2_000, oldest: 1_000 }[age] ?? 0;
      utimesSync(w.typesCache(name), seconds, seconds);
    }
    mkdirSync(w.typesCache("notes"));

    expectDatabaseCard(w);

    expect(readdirSync(w.typesCache()).sort()).toEqual(
      [RAD_COMMIT, folders.newest, "notes"].sort()
    );
  });
});
