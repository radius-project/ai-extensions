import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, toNamespacedPath } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  admissionKeyHash,
  createDeploymentAdmissionStore
} from "./deployment-admission-store.js";
import { createDurableDeploymentAdmissionStore } from "./durable-deployment-admission-store.js";
import {
  windowsAdmissionRegistry,
  type WindowsAdmissionRegistry
} from "./windows-admission-registry.js";

const key = { host: "github.com", repositoryId: 123, environment: "test" };
const record = {
  correlation: "dep-test",
  account: "fixture",
  application: "fixture-\u6d4b\u8bd5",
  environment: key.environment,
  workflow: "run-rad-commands.yml",
  startedAt: 12345
};

function fakeRegistry(): WindowsAdmissionRegistry {
  const saved = new Map<string, string>();
  return async (request) => {
    const key = `${request.namespace}/${request.id}`;
    const current = saved.get(key);
    if (request.operation === "read")
      return current ? JSON.parse(current) : null;
    if (request.operation === "compare") {
      if (current !== request.expected) return false;
      if (request.value === null) return saved.delete(key);
      saved.set(key, request.value);
      return true;
    } else if (request.operation !== "acquire") {
      throw new Error("Unexpected registry operation");
    } else if (current) {
      return false;
    }
    saved.set(key, request.value);
    return true;
  };
}

describe("authoritative Windows deployment admission", () => {
  let base: string;
  let root: string;
  let namespace: string;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "radius-durable-admission-"));
    root = join(base, "admissions");
    namespace = `test-v2-${randomUUID().replaceAll("-", "")}`;
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  async function checkAuthority(
    registry: WindowsAdmissionRegistry,
    alias = join(base, "other-spelling")
  ) {
    const first = createDurableDeploymentAdmissionStore(
      root,
      base,
      registry,
      namespace
    );
    const next = createDurableDeploymentAdmissionStore(
      alias,
      base,
      registry,
      namespace
    );
    const lease = await first.acquire(key, record);
    if (!lease) throw new Error("Missing test reservation.");
    try {
      expect(await next.acquire(key, record)).toBeNull();
      await rm(root, { force: true, recursive: true });
      expect(await next.read(key)).toEqual(lease);
      expect(await next.arm(key, lease.nonce, "reserved", "issued")).toBe(true);
      expect(await first.release(key, lease.nonce, "reserved")).toBe(false);
      expect(await first.read(key)).toMatchObject({ phase: "issued" });
    } finally {
      const current = await next.read(key);
      if (current) await next.release(key, current.nonce, current.phase);
    }
    expect(await first.read(key)).toBeNull();
  }

  it("uses the registry across separate roots and refuses stale phase revocation", async () => {
    await checkAuthority(fakeRegistry());
  });

  it.runIf(process.platform === "win32")(
    "persists exact phase and nonce across fresh registry helper processes",
    async () => {
      await checkAuthority(windowsAdmissionRegistry, toNamespacedPath(root));
    },
    30_000
  );

  it("isolates test namespaces and protects a successor from a stale nonce", async () => {
    const registry = fakeRegistry();
    const first = createDurableDeploymentAdmissionStore(
      root,
      base,
      registry,
      namespace
    );
    const independent = createDurableDeploymentAdmissionStore(
      root,
      base,
      registry,
      `${namespace}-other`
    );
    const lease = await first.acquire(key, record);
    if (!lease) throw new Error("Missing test admission.");
    expect(await independent.acquire(key, record)).not.toBeNull();
    expect(await first.release(key, lease.nonce, "reserved")).toBe(true);
    const successor = await first.acquire(key, record);
    expect(successor?.nonce).not.toBe(lease.nonce);
    expect(await first.arm(key, lease.nonce, "reserved", "issued")).toBe(false);
    expect(await first.read(key)).toEqual(successor);
  });

  it("blocks records from the preview even when the new registry is empty", async () => {
    const directory = join(root, admissionKeyHash(key));
    await mkdir(directory, { recursive: true });
    const nonce = randomUUID();
    await writeFile(
      join(directory, nonce),
      JSON.stringify({ version: 1, record })
    );
    const store = createDurableDeploymentAdmissionStore(
      root,
      base,
      fakeRegistry(),
      namespace
    );
    await expect(store.read(key)).rejects.toThrow("from a preview");
    await expect(store.acquire(key, record)).rejects.toThrow("from a preview");
    await expect(store.release(key, nonce, "reserved")).rejects.toThrow(
      "from a preview"
    );
  });

  it("refuses a file-backed reservation and invalid nonce in registry mode", async () => {
    const store = createDurableDeploymentAdmissionStore(
      root,
      base,
      fakeRegistry(),
      namespace
    );
    await expect(
      store.arm(key, "invalid", "reserved", "issued")
    ).rejects.toThrow("Invalid admission nonce");
    await expect(store.release(key, "invalid", "reserved")).rejects.toThrow(
      "Invalid admission nonce"
    );
    await expect(
      store.acquire(key, record, "not-a-valid-v4-nonce")
    ).rejects.toThrow("Invalid deployment admission");
    const file = await createDeploymentAdmissionStore(root).acquire(
      key,
      record
    );
    await expect(store.read(key)).rejects.toThrow(
      "Unexpected Windows file admission"
    );
    expect(file).toMatchObject({ phase: "reserved" });
  });

  it("leaves a visible record blocked when flushing its acquisition failed", async () => {
    const registry = fakeRegistry();
    const first = createDurableDeploymentAdmissionStore(
      root,
      base,
      async (request) => {
        if (request.operation !== "acquire")
          throw new Error("Unexpected mutation");
        await registry(request);
        throw new Error("Flush outcome unknown");
      },
      namespace
    );
    await expect(first.acquire(key, record)).rejects.toThrow(
      "Flush outcome unknown"
    );
    const next = createDurableDeploymentAdmissionStore(
      root,
      base,
      registry,
      namespace
    );
    expect(await next.read(key)).toMatchObject({ phase: "reserved", record });
    expect(await next.acquire(key, record)).toBeNull();
  });

  it("keeps a visible arm blocked when its flush outcome is unknown", async () => {
    const registry = fakeRegistry();
    const store = createDurableDeploymentAdmissionStore(
      root,
      base,
      registry,
      namespace
    );
    const lease = await store.acquire(key, record);
    if (!lease) throw new Error("Missing test reservation.");
    const broken = createDurableDeploymentAdmissionStore(
      root,
      base,
      async (request) => {
        const result = await registry(request);
        if (request.operation === "compare")
          throw new Error("Flush outcome unknown");
        return result;
      },
      namespace
    );
    await expect(
      broken.arm(key, lease.nonce, "reserved", "issued")
    ).rejects.toThrow("Flush outcome unknown");
    expect(await store.read(key)).toMatchObject({
      nonce: lease.nonce,
      phase: "issued"
    });
    expect(await store.release(key, lease.nonce, "reserved")).toBe(false);
    expect(await store.acquire(key, record)).toBeNull();
  });

  it("does not use malformed records or non-boolean mutation results", async () => {
    const store = createDurableDeploymentAdmissionStore(
      root,
      base,
      async ({ operation }) => (operation === "read" ? {} : null),
      namespace
    );
    await expect(store.read(key)).rejects.toThrow("remains blocked");
    await expect(store.acquire(key, record)).rejects.toThrow(
      "Invalid Windows deployment admission mutation"
    );
    await expect(store.release(key, "not-a-nonce", "reserved")).rejects.toThrow(
      "Invalid admission nonce"
    );
  });
});
