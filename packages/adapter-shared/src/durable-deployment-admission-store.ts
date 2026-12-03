import { randomUUID } from "node:crypto";
import {
  admissionKeyHash,
  createDeploymentAdmissionStore,
  isAdmissionPhase,
  isRecord,
  noncePattern,
  type DeploymentAdmissionKey,
  type StoredDeploymentAdmission
} from "./deployment-admission-store.js";
import { windowsAdmissionRegistry } from "./windows-admission-registry.js";

export function createDurableDeploymentAdmissionStore(
  root: string,
  stableParent: string,
  registry: typeof windowsAdmissionRegistry | null = (
    process.platform === "win32"
  ) ?
    windowsAdmissionRegistry
  : null,
  namespace = "canvas-v2"
): ReturnType<typeof createDeploymentAdmissionStore> {
  const files = createDeploymentAdmissionStore(
    root,
    undefined,
    registry ? undefined : stableParent
  );
  if (!registry) return files;
  const execute = registry;
  function target(key: DeploymentAdmissionKey) {
    return { namespace, id: admissionKeyHash(key) };
  }
  async function rejectLegacyFiles(key: DeploymentAdmissionKey) {
    if (await files.read(key))
      throw new Error("Unexpected Windows file admission; it remains blocked.");
  }
  async function read(
    key: DeploymentAdmissionKey
  ): Promise<StoredDeploymentAdmission | null> {
    await rejectLegacyFiles(key);
    const saved = await execute({ operation: "read", ...target(key) });
    if (saved === null) return null;
    if (
      !saved ||
      typeof saved !== "object" ||
      !("nonce" in saved) ||
      typeof saved.nonce !== "string" ||
      !noncePattern.test(saved.nonce) ||
      !("phase" in saved) ||
      !isAdmissionPhase(saved.phase) ||
      !("record" in saved) ||
      !isRecord(saved.record) ||
      saved.record.environment.toLowerCase() !== key.environment.toLowerCase()
    )
      throw new Error(
        "Windows deployment admission is invalid; it remains blocked."
      );
    return { nonce: saved.nonce, phase: saved.phase, record: saved.record };
  }
  function mutationResult(result: unknown): boolean {
    if (typeof result !== "boolean")
      throw new Error("Invalid Windows deployment admission mutation result.");
    return result;
  }
  return {
    owner: files.owner,
    async acquire(key, record, nonce = randomUUID()) {
      if (
        !noncePattern.test(nonce) ||
        !isRecord(record) ||
        record.environment.toLowerCase() !== key.environment.toLowerCase()
      )
        throw new Error("Invalid deployment admission.");
      await rejectLegacyFiles(key);
      const lease: StoredDeploymentAdmission = {
        nonce,
        phase: "reserved",
        record
      };
      return (
          mutationResult(
            await registry({
              operation: "acquire",
              ...target(key),
              value: JSON.stringify(lease)
            })
          )
        ) ?
          lease
        : null;
    },
    read,
    async arm(key, nonce, from, to) {
      if (!noncePattern.test(nonce))
        throw new Error("Invalid admission nonce.");
      const saved = await read(key);
      if (saved?.nonce !== nonce || saved.phase !== from) return false;
      return mutationResult(
        await registry({
          operation: "compare",
          ...target(key),
          expected: JSON.stringify(saved),
          value: JSON.stringify({ ...saved, phase: to })
        })
      );
    },
    async release(key, nonce, phase) {
      if (!noncePattern.test(nonce))
        throw new Error("Invalid admission nonce.");
      const saved = await read(key);
      if (saved?.nonce !== nonce || saved.phase !== phase) return false;
      return mutationResult(
        await registry({
          operation: "compare",
          ...target(key),
          expected: JSON.stringify(saved),
          value: null
        })
      );
    }
  };
}
