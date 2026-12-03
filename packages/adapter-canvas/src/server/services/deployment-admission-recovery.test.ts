import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeploymentAdmissionStore } from "@radius-project/adapter-shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SelectedGhExecutor } from "../../gh.js";
import type { CanvasState } from "../../shared.js";
import { createDeploymentAdmissionRecovery } from "./deployment-admission-recovery.js";

const target = { repo: "octo/todo", environment: "dev" };
const key = { host: "github.com", repositoryId: 7, environment: "dev" };
const record = {
  account: "fixture",
  application: "todo",
  environment: key.environment,
  workflow: "run-rad-commands.yml",
  correlation: "dep-test",
  startedAt: 1800000000000
};
const input = { instanceId: "panel", target, view: "deployments" as const };
const title = "Radius - Deploy dev [radius:v1 app=todo] dep-test";

describe("Canvas deployment admission recovery", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "radius-rec-"));
  });
  afterEach(async () => {
    await rm(root, { force: true, recursive: true });
  });

  function fixture() {
    const store = createDeploymentAdmissionStore(root);
    const state: CanvasState = { contextRepo: target.repo };
    const remote = {
      account: record.account,
      displayAccount: "",
      displayRepositoryDenied: false,
      count: 0,
      attempt: 1,
      latestStatus: "completed",
      match: false,
      error: false,
      now: 0,
      environment: "dev",
      executorLogin: "",
      shuttingDown: false,
      afterEvidence: async () => {}
    };
    const prefix = `/repos/${target.repo}`;
    const run = vi.fn<SelectedGhExecutor["run"]>(async (args) => {
      const path = args[1] ?? "";
      let payload: unknown;
      if (args[0] !== "api") throw new Error("Unexpected non-read command");
      if (path === prefix)
        payload = {
          id: key.repositoryId,
          full_name: target.repo,
          default_branch: "main"
        };
      else if (path === `${prefix}/environments/dev`)
        payload = { name: remote.environment };
      else if (
        path.startsWith(`${prefix}/actions/workflows/${record.workflow}/runs?`)
      ) {
        if (remote.error) return { code: 1, stdout: "", stderr: "Unavailable" };
        payload = [
          {
            total_count: remote.count,
            workflow_runs:
              remote.match ? [{ id: 21, display_title: title }] : []
          }
        ];
        await remote.afterEvidence();
      } else if (
        path === `${prefix}/actions/runs/21` ||
        path === `${prefix}/actions/runs/21/attempts/1`
      ) {
        const original = path.endsWith("/attempts/1");
        payload = {
          id: 21,
          repository: { full_name: target.repo, id: key.repositoryId },
          run_attempt: original ? 1 : remote.attempt,
          event: "workflow_dispatch",
          status: original ? "completed" : remote.latestStatus,
          conclusion: "success",
          path: `.github/workflows/${record.workflow}`,
          display_title: title
        };
      } else throw new Error(`Unexpected API request: ${path}`);
      return { code: 0, stdout: JSON.stringify(payload), stderr: "" };
    });
    const selectExecutor = vi.fn<
      Parameters<typeof createDeploymentAdmissionRecovery>[0]["selectExecutor"]
    >(async (login) => ({
      login: remote.executorLogin || login,
      credentialSource: "injected",
      scopes: [],
      requiresKeyringSwitch: false,
      run: (args, options) =>
        (
          remote.displayRepositoryDenied &&
          login === remote.displayAccount &&
          args[1] === prefix
        ) ?
          Promise.resolve({ code: 1, stdout: "", stderr: "HTTP 404" })
        : run(args, options),
      runOrThrow: () => {
        throw new Error("Unexpected executor operation");
      },
      verifyIdentity: () => {
        throw new Error("Unexpected executor operation");
      },
      packageCredentials: () => {
        throw new Error("Unexpected executor operation");
      },
      redact: (value) => value,
      errorMessage: String
    }));
    const recover = createDeploymentAdmissionRecovery({
      store,
      readState: (id) => (id === input.instanceId ? state : undefined),
      readLogin: async (workflow) =>
        workflow === record.workflow ?
          remote.account
        : remote.displayAccount || remote.account,
      selectExecutor,
      isShuttingDown: () => remote.shuttingDown,
      now: () => remote.now,
      id: randomUUID
    });
    return { store, recover, remote, run, state, selectExecutor };
  }

  it.each([false, true])(
    "clears with the deploy acting account (display repository access denied: %s)",
    async (denied) => {
      const { store, recover, remote, selectExecutor } = fixture();
      remote.displayAccount = "display-user";
      remote.displayRepositoryDenied = denied;
      const lease = await store.owner.bind();
      try {
        expect(await store.acquire(key, record, lease.nonce)).not.toBeNull();
      } finally {
        await lease.close();
      }
      const preview = await recover(input);
      const token = "token" in preview.body ? preview.body.token : undefined;
      expect(token).toBeTypeOf("string");
      const result = await recover({ ...input, token });
      expect(result.body).toEqual({
        message: "Reservation cleared. Radius did not dispatch any workflow."
      });
      expect(selectExecutor.mock.calls.flat()).toEqual([
        "display-user",
        record.account,
        "display-user",
        record.account
      ]);
      expect(await store.read(key)).toBeNull();
    }
  );

  it("cannot use the deploy acting account to recover a delete reservation", async () => {
    const { store, recover, remote, run } = fixture();
    remote.displayAccount = "display-user";
    remote.displayRepositoryDenied = true;
    const lease = await store.owner.bind();
    try {
      await store.acquire(
        key,
        {
          ...record,
          account: remote.displayAccount,
          workflow: "delete-application.yml"
        },
        lease.nonce
      );
    } finally {
      await lease.close();
    }

    await expect(recover(input)).rejects.toThrow("HTTP 404");
    expect(await store.read(key)).toMatchObject({ phase: "reserved" });
    expect(run.mock.calls.map(([args]) => args[1])).toEqual([
      `/repos/${target.repo}`
    ]);
  });

  it.skipIf(process.platform !== "linux").each([false, true])(
    "uses persisted reboot evidence when the owner socket and close marker are gone (prior boot: %s)",
    async (rebooted) => {
      const { store, recover, run } = fixture();
      const lease = await store.owner.bind();
      await lease.close(false);
      const current = lease.ownerBootId;
      if (!current) throw new Error("Missing Linux boot evidence in fixture.");
      const prior = `linux:${randomUUID()}`;
      await store.acquire(
        key,
        { ...record, ownerBootId: rebooted ? prior : current },
        lease.nonce
      );

      const response = await recover(input);
      if (!rebooted) {
        expect(response.body).not.toHaveProperty("token");
        expect(run).toHaveBeenCalledTimes(1);
        expect(await store.read(key)).toMatchObject({ phase: "reserved" });
        return;
      }
      const token = response.body.token;
      if (!token) throw new Error("Missing reboot recovery confirmation.");
      expect(await recover({ ...input, token })).toMatchObject({ status: 200 });
      expect(await store.read(key)).toBeNull();
    }
  );

  it("checks a closed owner twice, consumes one confirmation, and never dispatches", async () => {
    const { store, recover, run } = fixture();
    const owner = await store.owner.bind();
    try {
      await store.acquire(key, record, owner.nonce);
      expect((await recover(input)).body).toMatchObject({
        message: expect.stringContaining("could not verify")
      });
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      await owner.close();
    }
    const preview = await recover(input);
    expect(preview.body).toMatchObject({
      token: expect.any(String),
      message: expect.stringContaining("no workflow was issued")
    });
    const token = preview.body.token;
    if (!token) throw new Error("Fixture did not get a confirmation.");
    expect(await store.read(key)).toMatchObject({ phase: "reserved" });
    expect(await recover({ ...input, token })).toMatchObject({
      status: 200,
      body: { message: expect.stringContaining("Reservation cleared") }
    });
    expect(await store.read(key)).toBeNull();
    expect(await recover({ ...input, token })).toMatchObject({ status: 409 });
    expect(
      run.mock.calls.filter(([args]) => args.includes("--paginate"))
    ).toHaveLength(2);
    expect(run.mock.calls.every(([args]) => !args.includes("--method"))).toBe(
      true
    );
  });

  it.each([
    "incomplete",
    "unavailable",
    "replacement",
    "account",
    "repository",
    "expiry"
  ] as const)(
    "keeps the original confirmation from clearing state after %s",
    async (change) => {
      const { store, recover, remote, state } = fixture();
      const owner = await store.owner.bind();
      const lease = await store
        .acquire(key, record, owner.nonce)
        .finally(() => owner.close());
      if (!lease) throw new Error("Missing test reservation");
      const token = (await recover(input)).body.token;
      if (!token) throw new Error("Expected a confirmation");
      if (change === "incomplete") remote.count = 1;
      if (change === "unavailable") remote.error = true;
      if (change === "account") remote.account = "other";
      if (change === "repository") state.contextRepo = "octo/other";
      if (change === "expiry") remote.now = 121_000;
      if (change === "replacement") {
        await store.release(key, lease.nonce, lease.phase);
        await store.owner.cleanQuiesced(lease.nonce);
        await store.acquire(key, { ...record, correlation: "dep-next" });
      }
      const attempted = recover({ ...input, token });
      if (
        ["incomplete", "unavailable", "account", "repository"].includes(change)
      )
        await expect(attempted).rejects.toThrow();
      else await expect(attempted).resolves.toMatchObject({ status: 409 });
      expect(await store.read(key)).not.toBeNull();
      await store.owner.cleanQuiesced(owner.nonce);
    }
  );

  it("keeps issued state with no match or an active rerun and rechecks both attempts before clearing", async () => {
    const { store, recover, remote } = fixture();
    const lease = await store.acquire(key, record);
    if (!lease) throw new Error("Missing test reservation");
    await store.arm(key, lease.nonce, "reserved", "issued");
    expect((await recover(input)).body).not.toHaveProperty("token");
    remote.match = true;
    remote.count = 1;
    remote.attempt = 2;
    remote.latestStatus = "in_progress";
    expect((await recover(input)).body).not.toHaveProperty("token");
    remote.latestStatus = "completed";
    const token = (await recover(input)).body.token;
    if (!token) throw new Error("Expected a confirmation");
    remote.attempt = 3;
    remote.latestStatus = "queued";
    expect(await recover({ ...input, token })).toMatchObject({ status: 409 });
    remote.latestStatus = "completed";
    const refreshed = (await recover(input)).body.token;
    if (!refreshed) throw new Error("Expected a fresh confirmation");
    expect(await recover({ ...input, token: refreshed })).toMatchObject({
      status: 200
    });
    expect(await store.read(key)).toBeNull();
  });

  it("reports an empty slot and rejects an executor for the wrong account", async () => {
    const { recover, remote, run } = fixture();
    expect(await recover(input)).toMatchObject({
      status: 200,
      body: { message: expect.stringContaining("no pending") }
    });
    remote.executorLogin = "other";
    await expect(recover(input)).rejects.toThrow(
      "verify the selected GitHub account"
    );
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("uses the current deployed graph repository and does not recover after shutdown", async () => {
    const { recover, remote, state, run } = fixture();
    delete state.contextRepo;
    state.deployingRepo = target.repo;
    state.plannedRepo = "wrong/project";
    await expect(
      recover({ ...input, view: "deployed" })
    ).resolves.toMatchObject({
      status: 200
    });
    await expect(recover(input)).rejects.toThrow("repository changed");
    await expect(recover({ ...input, instanceId: "stale" })).rejects.toThrow(
      "no longer available"
    );
    remote.shuttingDown = true;
    await expect(recover({ ...input, view: "deployed" })).rejects.toThrow(
      "repository changed"
    );
    expect(run).toHaveBeenCalledTimes(1);
  });
  it.each([
    "wrong login",
    "wrong environment",
    "switched login",
    "expired"
  ] as const)(
    "keeps the original reservation when evidence cannot authorize recovery: %s",
    async (change) => {
      const { store, recover, remote } = fixture();
      const lease = await store.acquire(key, record);
      if (!lease) throw new Error("Missing test reservation");
      await store.arm(key, lease.nonce, "reserved", "issued");
      remote.match = true;
      remote.count = 1;
      const token = (await recover(input)).body.token;
      if (!token) throw new Error("Expected a confirmation");
      if (change === "wrong login") remote.account = "other";
      if (change === "wrong environment") remote.environment = "qa";
      if (change === "switched login")
        remote.afterEvidence = async () => {
          remote.account = "other";
        };
      if (change === "expired")
        remote.afterEvidence = async () => {
          remote.now = 121_000;
        };
      const attempt = recover(
        change === "wrong login" ? input : { ...input, token }
      );

      if (change === "switched login")
        await expect(attempt).rejects.toThrow("account changed");
      else
        await expect(attempt).resolves.toMatchObject({
          status: change === "wrong login" ? 200 : 409,
          body:
            change === "expired" ?
              { error: expect.stringContaining("expired") }
            : {
                message: expect.stringContaining(
                  change === "wrong login" ? "Select @" : (
                    "verify the environment"
                  )
                )
              }
        });
      expect(await store.read(key)).toMatchObject({
        nonce: lease.nonce,
        phase: "issued"
      });
    }
  );

  it.each([false, true])(
    "rejects a confirmation when the original slot was retired (during evidence check: %s)",
    async (duringEvidence) => {
      const { store, recover, remote } = fixture();
      const lease = await store.acquire(key, record);
      if (!lease) throw new Error("Missing test reservation");
      await store.arm(key, lease.nonce, "reserved", "issued");
      remote.match = true;
      remote.count = 1;
      const token = (await recover(input)).body.token;
      if (!token) throw new Error("Expected a confirmation");
      const retire = async () => {
        expect(await store.release(key, lease.nonce, "issued")).toBe(true);
      };
      if (duringEvidence) remote.afterEvidence = retire;
      else await retire();
      await expect(recover({ ...input, token })).resolves.toMatchObject({
        status: 409,
        body: {
          error: expect.stringContaining(
            duringEvidence ? "changed" : "no longer exists"
          )
        }
      });
    }
  );

  it("blocks any interrupted preparation even when the owner is gone", async () => {
    const { store, recover, run } = fixture();
    const lease = await store.acquire(key, record);
    if (!lease) throw new Error("Missing test reservation");
    await store.arm(key, lease.nonce, "reserved", "preparing");
    expect((await recover(input)).body).toEqual({
      message: expect.stringContaining("A secret write may have reached GitHub")
    });
    expect(run).toHaveBeenCalledTimes(1);
  });
});
