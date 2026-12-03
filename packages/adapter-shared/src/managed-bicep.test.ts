import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureManagedBicep } from "./managed-bicep.js";

// These executable stand-ins use a POSIX shebang.
describe.skipIf(process.platform === "win32")(
  "managed Bicep OCI compatibility",
  () => {
    let directory: string;
    let binary: string;
    beforeEach(() => {
      directory = mkdtempSync(path.join(os.tmpdir(), "managed-bicep-oci-"));
      binary = path.join(directory, "bicep");
    });
    afterEach(() => rmSync(directory, { recursive: true, force: true }));

    function compiler(version: string): string {
      return `#!/bin/sh\n[ "$1" = --version ] || exit 1\necho 'Bicep CLI version ${version} (test)'\n`;
    }

    it.each(["0.46.1", "0.47.0", "1.0.0"])(
      "keeps compatible %s offline",
      async (version) => {
        writeFileSync(binary, compiler(version), { mode: 0o755 });
        const run = vi.fn();
        await expect(
          ensureManagedBicep("rad", {
            bicepPath: binary,
            requireOci: true,
            run
          })
        ).resolves.toBe(binary);
        expect(run).not.toHaveBeenCalled();
      }
    );

    it("rechecks a legacy compiler published by a concurrent ordinary install", async () => {
      const downloads: string[] = [];
      function install(version: string) {
        return ensureManagedBicep("rad", {
          bicepPath: binary,
          requireOci: version !== "0.42.1",
          run: async (_rad, _args, { env }) => {
            if (!env?.BICEP) throw new Error("Missing download destination");
            downloads.push(version);
            await Promise.resolve();
            writeFileSync(env.BICEP, compiler(version));
          }
        });
      }
      await Promise.all([
        install("0.42.1"),
        install("0.46.1"),
        install("0.46.1")
      ]);
      expect(downloads).toEqual(["0.42.1", "0.46.1"]);
      expect(readFileSync(binary, "utf8")).toBe(compiler("0.46.1"));
    });

    it.each([
      ["0.46.0", /GHCR requires Bicep 0\.46\.1 or later/u],
      ["unknown", /Unrecognized Bicep CLI version/u]
    ])(
      "rejects a %s download without replacing the old installation",
      async (version, error) => {
        const previous = compiler("0.42.1");
        writeFileSync(binary, previous, { mode: 0o755 });
        await expect(
          ensureManagedBicep("rad", {
            bicepPath: binary,
            requireOci: true,
            run: async (_rad, _args, { env }) => {
              if (!env?.BICEP) throw new Error("Missing download destination");
              writeFileSync(env.BICEP, compiler(version));
            }
          })
        ).rejects.toThrow(error);
        expect(readFileSync(binary, "utf8")).toBe(previous);
        expect(readdirSync(directory)).toEqual(["bicep"]);
      }
    );
  }
);
