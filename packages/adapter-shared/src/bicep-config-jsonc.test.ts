import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { modelUsesGhcr, readBicepConfigJsonc } from "./bicep-config-jsonc.js";

describe("Bicep JSONC reading", () => {
  it("preserves JSON property semantics in nested objects and arrays", () => {
    const json =
      '{"extensions":{"__proto__":{"radius":"not an alias"},"x":1,"x":2},"settings":[null,false,{"value":3}]}';
    const config = readBicepConfigJsonc(`/* Bicep settings */\n${json}`);
    expect(config).toStrictEqual(JSON.parse(json));
  });

  it.each(["", "{", "/* unterminated"])("rejects invalid config %j", (text) => {
    expect(() => readBicepConfigJsonc(text)).toThrow(SyntaxError);
  });

  it("uses the nearest configuration, including inherited JSONC and digest pins", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "model-config-"));
    try {
      const child = path.join(root, "child");
      mkdirSync(child);
      writeFileSync(
        path.join(root, "bicepconfig.json"),
        '\uFEFF{/* OCI */ "extensions":{"other":null,"radius":"br:ghcr.io/radius-project/bicep-types-radius@sha256:abc"},}'
      );
      const app = path.join(child, "app.bicep");
      expect(modelUsesGhcr(app)).toBe(true);
      for (const config of [
        '{"extensions":{"radius":"br:biceptypes.azurecr.io/radius:0.62"}}',
        "{}",
        '{"extensions":null}',
        "{"
      ]) {
        writeFileSync(path.join(child, "bicepconfig.json"), config);
        expect(modelUsesGhcr(app)).toBe(false);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
