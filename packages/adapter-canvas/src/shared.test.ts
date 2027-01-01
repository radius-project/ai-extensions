// Tests for credential-profile persistence (Environments → Credentials tab) and
// for the instance-scoped graph build record.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  listCredentialProfiles,
  saveCredentialProfile,
  deleteCredentialProfile,
  cloudCredential,
  expireGraphProgressWait,
  recordGraphBuildEvent,
  resolveCredentialsFilePath,
  sharedCredentials
} from "./shared.js";
import type { GraphBuildEvent, GraphProgressRecord } from "./shared.js";

const REPO = "octo-test/creds-" + Math.random().toString(36).slice(2);

describe("credential store path", () => {
  it("uses the configured isolated path when one is supplied", () => {
    expect(
      resolveCredentialsFilePath(
        { RADIUS_CREDENTIALS_FILE: "  fixture/credentials.json  " },
        "package"
      )
    ).toBe("fixture/credentials.json");
  });

  it("falls back to the package-local path", () => {
    expect(resolveCredentialsFilePath({}, "package")).toBe(
      path.join("package", ".radius-credentials.json")
    );
  });

  it("stores credentials at the canonical bundle's plugin root", () => {
    const pluginRoot = path.join(path.parse(process.cwd()).root, "plugin");
    const moduleDirectory = path.join(
      pluginRoot,
      "com.github.copilot",
      "extensions",
      "radius"
    );

    expect(resolveCredentialsFilePath({}, moduleDirectory)).toBe(
      path.join(pluginRoot, ".radius-credentials.json")
    );
  });
});

describe("credential profiles", () => {
  beforeEach(() => {
    for (const p of listCredentialProfiles(REPO))
      deleteCredentialProfile(REPO, p.name);
  });

  it("returns an empty list for an unknown repo", () => {
    delete sharedCredentials.profiles;
    expect(listCredentialProfiles(REPO)).toEqual([]);
  });

  it("normalizes cloud credential containers and filters malformed profiles", () => {
    expect(cloudCredential({ tenantId: "tenant" })).toEqual({
      tenantId: "tenant"
    });
    expect(cloudCredential(null)).toEqual({});
    expect(cloudCredential([])).toEqual({});

    sharedCredentials.profiles = {
      [REPO]: [{ name: "valid" }, null, "invalid"]
    };
    expect(listCredentialProfiles(REPO)).toEqual([{ name: "valid" }]);
  });

  it("rejects incomplete profile saves and missing deletes", () => {
    expect(saveCredentialProfile("", { name: "profile" })).toBeNull();
    expect(saveCredentialProfile(REPO, null)).toBeNull();
    expect(saveCredentialProfile(REPO, { name: "   " })).toBeNull();
    expect(deleteCredentialProfile("missing/repo", "profile")).toBe(false);

    saveCredentialProfile(REPO, { name: "kept" });
    expect(deleteCredentialProfile(REPO, "other")).toBe(false);
  });

  it("deletes only a matching valid profile from malformed stored data", () => {
    sharedCredentials.profiles = {
      [REPO]: [{ name: "kept" }, null, { name: "removed" }]
    };

    expect(deleteCredentialProfile(REPO, "removed")).toBe(true);
    expect(sharedCredentials.profiles).toEqual({
      [REPO]: [{ name: "kept" }]
    });

    sharedCredentials.profiles = { [REPO]: [{ name: "kept" }, null] };
    expect(deleteCredentialProfile(REPO, "missing")).toBe(false);
    expect(sharedCredentials.profiles).toEqual({
      [REPO]: [{ name: "kept" }]
    });
  });

  it("saves an azure profile with normalized fields and 'verified' status", () => {
    const saved = saveCredentialProfile(REPO, {
      name: "azure-staging",
      provider: "azure",
      user: "u@d.com",
      tenantId: "t1",
      subscriptionId: "s1"
    });
    expect(saved).toMatchObject({
      name: "azure-staging",
      provider: "azure",
      status: "verified",
      user: "u@d.com"
    });
    const list = listCredentialProfiles(REPO);
    expect(list).toHaveLength(1);
    expect(list[0].tenantId).toBe("t1");
  });

  it("persists the friendly subscription/tenant display names for the env picker", () => {
    const saved = saveCredentialProfile(REPO, {
      name: "azure-prod",
      provider: "azure",
      user: "u@d.com",
      tenantId: "t1",
      tenantName: "Contoso",
      subscriptionId: "s1",
      subscriptionName: "Radius Test"
    });
    expect(saved?.subscriptionName).toBe("Radius Test");
    expect(saved?.tenantName).toBe("Contoso");
    // Older profiles saved without the display names round-trip as empty strings.
    const bare = saveCredentialProfile(REPO, {
      name: "azure-bare",
      provider: "azure",
      subscriptionId: "s2"
    });
    expect(bare?.subscriptionName).toBe("");
    expect(bare?.tenantName).toBe("");
  });

  it("upserts by name (case-insensitive) instead of duplicating", () => {
    saveCredentialProfile(REPO, {
      name: "prod",
      provider: "azure",
      subscriptionId: "s1"
    });
    saveCredentialProfile(REPO, {
      name: "PROD",
      provider: "azure",
      subscriptionId: "s2"
    });
    const list = listCredentialProfiles(REPO);
    expect(list).toHaveLength(1);
    expect(list[0].subscriptionId).toBe("s2");
  });

  it("defaults an unknown provider to azure and keeps aws when given", () => {
    expect(
      saveCredentialProfile(REPO, { name: "a", provider: "gcp" })?.provider
    ).toBe("azure");
    expect(
      saveCredentialProfile(REPO, {
        name: "b",
        provider: "aws",
        accountId: "123"
      })?.provider
    ).toBe("aws");
  });

  it("deletes a profile by name", () => {
    saveCredentialProfile(REPO, { name: "gone", provider: "aws" });
    expect(deleteCredentialProfile(REPO, "gone")).toBe(true);
    expect(listCredentialProfiles(REPO)).toEqual([]);
  });
});

describe("credential file writes", () => {
  const WRITE_FAILURE = expect.objectContaining({
    message: expect.stringMatching(
      /^Could not write the Radius credentials file: \S/
    ),
    cause: expect.any(Error)
  });
  let directory = "";
  let file = "";

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "radius-credentials-"));
    file = path.join(directory, "credentials.json");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    rmSync(directory, { recursive: true, force: true });
  });

  // The module reads the file path once, when it loads, so each case loads
  // its own copy against a temporary file.
  async function loadStore(stored: unknown) {
    writeFileSync(file, JSON.stringify(stored));
    vi.stubEnv("RADIUS_CREDENTIALS_FILE", file);
    vi.resetModules();
    return import("./credentials.js");
  }

  function readFile(): unknown {
    return JSON.parse(readFileSync(file, "utf8"));
  }

  // A directory at the file's path makes the next write fail on any platform.
  function blockWrites(): void {
    rmSync(file);
    mkdirSync(file);
  }

  it("writes saved and deleted profiles and keeps the other stored data", async () => {
    const store = await loadStore({
      azure: { tenantId: "t1" },
      profiles: { "octo/other": [{ name: "other" }], [REPO]: [{ name: "a" }] }
    });

    store.saveCredentialProfile(REPO, { name: "b" });
    expect(readFile()).toEqual({
      azure: { tenantId: "t1" },
      profiles: {
        "octo/other": [{ name: "other" }],
        [REPO]: [{ name: "a" }, expect.objectContaining({ name: "b" })]
      }
    });

    expect(store.deleteCredentialProfile(REPO, "a")).toBe(true);
    expect(readFile()).toEqual({
      azure: { tenantId: "t1" },
      profiles: {
        "octo/other": [{ name: "other" }],
        [REPO]: [expect.objectContaining({ name: "b" })]
      }
    });
  });

  it("throws and keeps the profiles when a save cannot be written", async () => {
    const store = await loadStore({
      profiles: { [REPO]: [{ name: "kept", region: "old" }] }
    });
    blockWrites();

    expect(() => store.saveCredentialProfile(REPO, { name: "added" })).toThrow(
      WRITE_FAILURE
    );
    expect(() =>
      store.saveCredentialProfile(REPO, { name: "KEPT", region: "new" })
    ).toThrow(WRITE_FAILURE);
    expect(() =>
      store.saveCredentialProfile("octo/new", { name: "first" })
    ).toThrow(WRITE_FAILURE);
    expect(store.sharedCredentials.profiles).toEqual({
      [REPO]: [{ name: "kept", region: "old" }]
    });
  });

  it("throws and keeps the profile when a delete cannot be written", async () => {
    const store = await loadStore({ profiles: { [REPO]: [{ name: "kept" }] } });
    blockWrites();

    expect(() => store.deleteCredentialProfile(REPO, "kept")).toThrow(
      WRITE_FAILURE
    );
    expect(store.listCredentialProfiles(REPO)).toEqual([{ name: "kept" }]);

    // The next successful write must not store the failed delete.
    rmSync(file, { recursive: true });
    store.saveCredentialProfile(REPO, { name: "added" });
    expect(readFile()).toEqual({
      profiles: {
        [REPO]: [{ name: "kept" }, expect.objectContaining({ name: "added" })]
      }
    });
  });

  it("does not write when a delete has nothing to remove", async () => {
    const store = await loadStore({ profiles: { [REPO]: [{ name: "kept" }] } });
    blockWrites();

    expect(store.deleteCredentialProfile(REPO, "missing")).toBe(false);
    expect(store.listCredentialProfiles(REPO)).toEqual([{ name: "kept" }]);
  });

  it("writes the credentials in memory and throws when it cannot", async () => {
    const store = await loadStore({});
    store.sharedCredentials.azure = { tenantId: "t1" };

    store.saveCredentials();
    expect(readFile()).toEqual({ azure: { tenantId: "t1" } });

    blockWrites();
    expect(() => store.saveCredentials()).toThrow(WRITE_FAILURE);
  });
});
describe("graph build record", () => {
  interface EventStore {
    graphBuildEvents?: GraphBuildEvent[];
  }

  function stages(state: EventStore): string[] {
    return (state.graphBuildEvents ?? []).map(
      (event) => `${event.sequence}:${event.stage}:${event.state}`
    );
  }

  it("retains a terminal app-model wait verdict for an in-flight retry", () => {
    const record: GraphProgressRecord = {
      graphBuildEvents: [],
      graphProgressGeneration: 1,
      graphProgressStartedAtMs: 1_000,
      graphProgressActive: true,
      graphProgressView: "graph",
      graphProgressKey: "octo/app@main",
      graphProgressOwner: 1,
      graphProgressAwaitingModel: true,
      graphProgressWaitStartedAtMs: 1_000,
      graphProgressLastActivityAtMs: 2_000
    };

    expireGraphProgressWait(record, "The modeling wait expired.");
    expireGraphProgressWait(record, "The modeling wait expired.");

    expect(record).toMatchObject({
      graphProgressActive: false,
      graphProgressAwaitingModel: false,
      graphProgressWaitExpiredMessage: "The modeling wait expired."
    });
    expect(record.graphProgressWaitStartedAtMs).toBeUndefined();
    expect(record.graphProgressLastActivityAtMs).toBeUndefined();
    expect(record.graphBuildEvents.at(-1)).toMatchObject({
      stage: "creating_model",
      state: "failed",
      detail: "The modeling wait expired."
    });
    expect(record.graphBuildEvents).toHaveLength(1);
  });

  it("starts a record on the first event and numbers events in order", () => {
    const state: EventStore = {};
    recordGraphBuildEvent(state, {
      stage: "checking_model",
      state: "running",
      detail: "Checking for an application model."
    });
    recordGraphBuildEvent(state, {
      stage: "checking_model",
      state: "succeeded",
      detail: ""
    });
    expect(stages(state)).toEqual([
      "1:checking_model:running",
      "2:checking_model:succeeded"
    ]);
  });

  // The app.bicep wait re-issues its request every few seconds and each attempt
  // re-reports the stages it already completed. Recording those would walk the
  // panel backwards, which reads as a stuck build rather than a wait.
  it("drops a running event for a stage that already settled", () => {
    const state: EventStore = {};
    recordGraphBuildEvent(state, {
      stage: "checking_model",
      state: "running",
      detail: ""
    });
    recordGraphBuildEvent(state, {
      stage: "checking_model",
      state: "succeeded",
      detail: ""
    });
    recordGraphBuildEvent(state, {
      stage: "checking_model",
      state: "running",
      detail: "Checking again."
    });
    expect(stages(state)).toEqual([
      "1:checking_model:running",
      "2:checking_model:succeeded"
    ]);
  });

  // A stage that settled can still fail later: a compile that succeeded and a
  // deploy that then rejected its output is a real sequence, and suppressing the
  // failure would leave the panel claiming success.
  it("records a settled stage failing after the fact", () => {
    const state: EventStore = {};
    recordGraphBuildEvent(state, {
      stage: "building_graph",
      state: "succeeded",
      detail: ""
    });
    recordGraphBuildEvent(state, {
      stage: "building_graph",
      state: "failed",
      detail: "The model was rejected."
    });
    expect(stages(state)).toEqual([
      "1:building_graph:succeeded",
      "2:building_graph:failed"
    ]);
  });

  it("keeps recording a stage that is still running", () => {
    const state: EventStore = {};
    recordGraphBuildEvent(state, {
      stage: "building_graph",
      state: "running",
      detail: "first"
    });
    recordGraphBuildEvent(state, {
      stage: "building_graph",
      state: "running",
      detail: "second"
    });
    expect(stages(state)).toEqual([
      "1:building_graph:running",
      "2:building_graph:running"
    ]);
  });

  // Every poll of an in-flight app.bicep wait replays the whole stage list.
  // Appending those replays would grow a duplicate tail on the checklist once
  // per poll, so an event that repeats a stage's latest one verbatim is dropped.
  it("drops an event that repeats a stage verbatim", () => {
    const state: EventStore = {};
    for (let attempt = 0; attempt < 3; attempt += 1) {
      recordGraphBuildEvent(state, {
        stage: "checking_model",
        state: "succeeded",
        detail: "Found the application model."
      });
      recordGraphBuildEvent(state, {
        stage: "creating_model",
        state: "running",
        detail: "Copilot is authoring the model."
      });
    }
    expect(stages(state)).toEqual([
      "1:checking_model:succeeded",
      "2:creating_model:running"
    ]);
  });

  it("records a repeat that carries new detail", () => {
    const state: EventStore = {};
    recordGraphBuildEvent(state, {
      stage: "creating_model",
      state: "running",
      detail: "Waiting."
    });
    recordGraphBuildEvent(state, {
      stage: "creating_model",
      state: "running",
      detail: "Still waiting."
    });
    expect(stages(state)).toEqual([
      "1:creating_model:running",
      "2:creating_model:running"
    ]);
  });

  // The verbatim rule keys on the stage's own latest event, not the record's,
  // so two stages narrating in turn do not suppress each other.
  it("compares against the stage's own latest event", () => {
    const state: EventStore = {};
    recordGraphBuildEvent(state, {
      stage: "checking_model",
      state: "running",
      detail: "same"
    });
    recordGraphBuildEvent(state, {
      stage: "building_graph",
      state: "running",
      detail: "same"
    });
    recordGraphBuildEvent(state, {
      stage: "checking_model",
      state: "running",
      detail: "same"
    });
    expect(stages(state)).toEqual([
      "1:checking_model:running",
      "2:building_graph:running"
    ]);
  });

  it("does not let one stage settling suppress another", () => {
    const state: EventStore = {};
    recordGraphBuildEvent(state, {
      stage: "checking_model",
      state: "succeeded",
      detail: ""
    });
    recordGraphBuildEvent(state, {
      stage: "building_graph",
      state: "running",
      detail: ""
    });
    expect(stages(state)).toEqual([
      "1:checking_model:succeeded",
      "2:building_graph:running"
    ]);
  });

  it("appends to a record that already carries events", () => {
    const state: EventStore = {
      graphBuildEvents: [
        { sequence: 1, stage: "checking_model", state: "running", detail: "" }
      ]
    };
    recordGraphBuildEvent(state, {
      stage: "building_graph",
      state: "running",
      detail: ""
    });
    expect(stages(state)).toEqual([
      "1:checking_model:running",
      "2:building_graph:running"
    ]);
  });
});
