import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createWindowsAdmissionRegistry,
  windowsAdmissionRegistry
} from "./windows-admission-registry.js";

describe("Windows admission helper transport", () => {
  const namespace = `test-v2-${randomBytes(16).toString("hex")}`;
  const command = (script: string) =>
    createWindowsAdmissionRegistry(process.execPath, ["-e", script]);

  it.runIf(process.platform === "win32")(
    "admits only one of two concurrent real helper processes for the same slot",
    async () => {
      const id = randomBytes(32).toString("hex");
      const contenders = [{ nonce: randomUUID() }, { nonce: randomUUID() }];
      try {
        const results = await Promise.all(
          contenders.map((value) =>
            windowsAdmissionRegistry({
              id,
              namespace,
              operation: "acquire",
              value: JSON.stringify(value)
            })
          )
        );
        expect(results.filter((result) => result === true)).toHaveLength(1);
        const winner = contenders[results.indexOf(true)];
        expect(
          await windowsAdmissionRegistry({ id, namespace, operation: "read" })
        ).toEqual(winner);
      } finally {
        for (const contender of contenders)
          await windowsAdmissionRegistry({
            id,
            namespace,
            operation: "compare",
            expected: JSON.stringify(contender),
            value: null
          });
      }
    },
    30_000
  );

  it("reports an unavailable system helper without calling another shell", async () => {
    const root = await mkdtemp(join(tmpdir(), "radius-system-helper-"));
    try {
      vi.stubEnv("SystemRoot", root);
      await expect(
        windowsAdmissionRegistry({
          id: "fixture",
          namespace,
          operation: "read"
        })
      ).rejects.toThrow("storage failed");
      vi.stubEnv("SystemRoot", "");
      await expect(
        windowsAdmissionRegistry({
          id: "fixture",
          namespace,
          operation: "read"
        })
      ).rejects.toThrow("Cannot locate Windows admission storage");
    } finally {
      vi.unstubAllEnvs();
      await rmdir(root);
    }
  });

  it("round-trips JSON through a subprocess without interpreting the record", async () => {
    const helper = command("process.stdin.pipe(process.stdout)");
    const request = {
      id: "fixture",
      namespace,
      operation: "acquire",
      value: "\u6d4b\u8bd5 & echo"
    } as const;
    await expect(helper(request)).resolves.toEqual(request);
  });

  it("waits for the helper to exit before reporting a broken input pipe", async () => {
    const helper = command(
      "require('node:fs').closeSync(0); process.stdout.write('true');"
    );
    await expect(
      helper({
        id: "fixture",
        namespace,
        operation: "acquire",
        value: "x".repeat(4 * 1024 * 1024)
      })
    ).rejects.toMatchObject({
      code: expect.stringMatching(/^(EPIPE|ECONNRESET|EOF)$/)
    });
  });

  it.each([
    [
      "process.stdin.resume(); process.stdin.on('end', () => process.exit(1));",
      "storage failed"
    ],
    [
      "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('unexpected'));",
      "invalid data"
    ],
    [
      "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(JSON.stringify('legacy-admission')));",
      "Legacy Radius registry admissions remain"
    ]
  ])(
    "rejects unsuccessful or malformed helper responses",
    async (script, error) => {
      await expect(
        command(script)({ id: "fixture", namespace, operation: "read" })
      ).rejects.toThrow(error);
    }
  );
});
