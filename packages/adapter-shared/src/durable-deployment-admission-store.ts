import { createHash } from "node:crypto";
import { resolve } from "node:path";
import {
  admissionKeyHash,
  createDeploymentAdmissionStore,
  isRecord,
  noncePattern,
  type DeploymentAdmissionKey
} from "./deployment-admission-store.js";
import { windowsAdmissionRegistry } from "./windows-admission-registry.js";

export function createDurableDeploymentAdmissionStore(
  root: string,
  stableParent: string,
  registry: typeof windowsAdmissionRegistry | null = (
    process.platform === "win32"
  ) ?
    windowsAdmissionRegistry
  : null
): ReturnType<typeof createDeploymentAdmissionStore> {
  const files = createDeploymentAdmissionStore(
    root,
    undefined,
    registry ? undefined : stableParent
  );
  if (!registry) return files;
  const namespace = resolve(root).toLowerCase();
  function idFor(key: DeploymentAdmissionKey) {
    return createHash("sha256")
      .update(JSON.stringify([namespace, admissionKeyHash(key)]))
      .digest("hex");
  }
  return {
    async acquire(key, record) {
      const id = idFor(key);
      const lease = await files.acquire(key, record);
      if (!lease) return null;
      try {
        const written = await registry({
          operation: "acquire",
          id,
          value: JSON.stringify(lease)
        });
        if (written === true) return lease;
        if (written !== false)
          throw new Error("Invalid Windows deployment admission result.");
      } catch (cause) {
        // Dispatch has not started. Retire only this nonce in both stores.
        const cleanup = await Promise.allSettled([
          registry({ operation: "release", id, nonce: lease.nonce }),
          files.release(key, lease.nonce)
        ]);
        const failures = cleanup.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : []
        );
        if (failures.length)
          throw new AggregateError(
            [cause, ...failures],
            "Could not persist or clean up Windows deployment admission.",
            { cause }
          );
        throw cause;
      }
      await files.release(key, lease.nonce);
      return null;
    },
    async read(key) {
      const saved = await registry({ operation: "read", id: idFor(key) });
      const file = await files.read(key);
      if (saved === null) return file;
      if (
        typeof saved !== "object" ||
        !("nonce" in saved) ||
        typeof saved.nonce !== "string" ||
        !noncePattern.test(saved.nonce) ||
        !("record" in saved) ||
        !isRecord(saved.record) ||
        saved.record.environment.toLowerCase() !== key.environment.toLowerCase()
      )
        throw new Error(
          "Windows deployment admission is invalid; it remains blocked."
        );
      if (file && file.nonce !== saved.nonce)
        throw new Error(
          "Windows deployment admission records disagree; they remain blocked."
        );
      return { nonce: saved.nonce, record: saved.record };
    },
    async release(key, nonce) {
      if (!noncePattern.test(nonce))
        throw new Error("Invalid admission nonce.");
      const removed = await registry({
        operation: "release",
        id: idFor(key),
        nonce
      });
      if (typeof removed !== "boolean")
        throw new Error("Invalid Windows deployment admission release.");
      return (await files.release(key, nonce)) || removed;
    }
  };
}
