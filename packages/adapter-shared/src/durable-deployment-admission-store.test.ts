import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDeploymentAdmissionStore } from "./deployment-admission-store.js";
import { createDurableDeploymentAdmissionStore } from "./durable-deployment-admission-store.js";
import type { windowsAdmissionRegistry } from "./windows-admission-registry.js";

const key = { host: "github.com", repositoryId: 123, environment: "test" };
const record = {
  correlation: "dep-test",
  account: "fixture",
  application: "fixture-\u6d4b\u8bd5",
  environment: key.environment,
  workflow: "run-rad-commands.yml",
  startedAt: 12345
};

function fakeRegistry(): typeof windowsAdmissionRegistry {
  const saved = new Map<string, { nonce: string; record: unknown }>();
  return async (request) => {
    const current = saved.get(request.id);
    if (request.operation === "read") return current ?? null;
    if (request.operation === "release") {
      if (current?.nonce !== request.nonce) return false;
      return saved.delete(request.id);
    }
    if (current) return false;
    saved.set(request.id, JSON.parse(request.value));
    return true;
  };
}

describe("durable deployment admission", () => {
  let base: string;
  let root: string;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "radius-durable-admission-"));
    root = join(base, "admissions");
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  async function recoverAfterFileLoss(
    registry?: typeof windowsAdmissionRegistry
  ) {
    const first = createDurableDeploymentAdmissionStore(root, base, registry);
    const next = createDurableDeploymentAdmissionStore(root, base, registry);
    const lease = await first.acquire(key, record);
    if (!lease) throw new Error("Could not reserve the test environment.");
    try {
      expect(await next.acquire(key, record)).toBeNull();
      await rm(root, { force: true, recursive: true });
      expect(await next.read(key)).toEqual(lease);
      expect(await next.acquire(key, record)).toBeNull();
      expect(
        await next.release(key, "00000000-0000-0000-0000-000000000000")
      ).toBe(false);
      expect(await next.read(key)).toEqual(lease);
    } finally {
      await next.release(key, lease.nonce);
    }
    expect(await first.read(key)).toBeNull();
  }

  it("reconciles an exact registry reservation even when the file name is lost", async () => {
    await recoverAfterFileLoss(fakeRegistry());
  });

  it.runIf(process.platform === "win32")(
    "recovers a flushed real registry record in a fresh helper process",
    async () => {
      await recoverAfterFileLoss();
    },
    30_000
  );

  it("preserves reservations that predate the registry store", async () => {
    const files = createDeploymentAdmissionStore(root);
    const store = createDurableDeploymentAdmissionStore(
      root,
      base,
      fakeRegistry()
    );
    const lease = await files.acquire(key, record);
    if (!lease) throw new Error("Could not reserve the test environment.");
    expect(await store.read(key)).toEqual(lease);
    expect(await store.acquire(key, record)).toBeNull();
    expect(await store.release(key, lease.nonce)).toBe(true);
    expect(await store.read(key)).toBeNull();
  });

  it.each([false, true])(
    "retires the exact nonce after a failed helper call, written=%s",
    async (written) => {
      const registry = fakeRegistry();
      const store = createDurableDeploymentAdmissionStore(
        root,
        base,
        async (request) => {
          if (request.operation === "acquire") {
            if (written) await registry(request);
            throw new Error("Flush outcome unknown");
          }
          return registry(request);
        }
      );
      await expect(store.acquire(key, record)).rejects.toThrow(
        "Flush outcome unknown"
      );
      expect(await createDeploymentAdmissionStore(root).read(key)).toBeNull();
      expect(await store.read(key)).toBeNull();
      await expect(
        createDurableDeploymentAdmissionStore(root, base, registry).acquire(
          key,
          record
        )
      ).resolves.toMatchObject({ record });
    }
  );

  it("removes the file nonce even if the registry helper cannot start for cleanup", async () => {
    const store = createDurableDeploymentAdmissionStore(
      root,
      base,
      async () => {
        throw new Error("Helper blocked");
      }
    );
    await expect(store.acquire(key, record)).rejects.toMatchObject({
      cause: expect.objectContaining({ message: "Helper blocked" }),
      errors: [expect.any(Error), expect.any(Error)]
    });
    expect(await createDeploymentAdmissionStore(root).read(key)).toBeNull();
  });

  it("blocks reconciliation of malformed or contradictory registry values", async () => {
    const registry = fakeRegistry();
    const store = createDurableDeploymentAdmissionStore(root, base, registry);
    const lease = await store.acquire(key, record);
    if (!lease) throw new Error("Could not reserve the test environment.");
    const invalid = createDurableDeploymentAdmissionStore(
      root,
      base,
      async () => ({})
    );
    await expect(invalid.read(key)).rejects.toThrow(
      "invalid; it remains blocked"
    );
    const conflicting = createDurableDeploymentAdmissionStore(
      root,
      base,
      async () => ({
        ...lease,
        nonce: "00000000-0000-0000-0000-000000000000"
      })
    );
    await expect(conflicting.read(key)).rejects.toThrow("disagree");
  });

  it("fails closed if the helper does not return explicit mutation results", async () => {
    const store = createDurableDeploymentAdmissionStore(
      root,
      base,
      async ({ operation }) => (operation === "release" ? false : null)
    );
    await expect(store.acquire(key, record)).rejects.toThrow(
      "Invalid Windows deployment admission result"
    );
    expect(await store.read(key)).toBeNull();
    const legacy = await createDeploymentAdmissionStore(root).acquire(
      key,
      record
    );
    if (!legacy) throw new Error("Missing file reservation.");
    const invalid = createDurableDeploymentAdmissionStore(
      root,
      base,
      async () => null
    );
    await expect(invalid.release(key, legacy.nonce)).rejects.toThrow(
      "Invalid Windows deployment admission release"
    );
    await expect(store.release(key, "not-a-nonce")).rejects.toThrow(
      "Invalid admission nonce"
    );
    expect(await store.read(key)).toEqual(legacy);
  });
});
