import { parsePluginCloud } from "@radius-project/core";
import { describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { fabrikamDescription } from "../../../test/support/pages/plugin-cloud.js";
import {
  createPlannedRecipeReader,
  type PlannedApp
} from "./planned-recipes.js";

const APP: PlannedApp = {
  state: {},
  repo: "octo/app",
  branch: "feature/x",
  resourceTypes: ["Radius.Storage/objectStorage"]
};
const PACK = `
      'Radius.Storage/objectStorage': {
        kind: 'bicep'
        source: 'registry.fabrikam.example/recipes/objectstorage:1.0.0'
      }`;

function reader(pack: string | null) {
  const parsed = parsePluginCloud(parseYaml(fabrikamDescription()));
  if (!parsed.ok) throw new Error(parsed.error);
  const { cloud } = parsed;
  const ports = {
    fetchKnownPack: vi.fn(async (provider: string) => [`${provider} pack`]),
    findCloud: vi.fn(async (name: string) =>
      name === cloud.name ? cloud : null
    ),
    readPack: vi.fn(async () => pack),
    readTemplate: vi.fn(async () => ({
      resources: { bucket: { type: "Fabrikam.Storage/Bucket@v1" } }
    })),
    report: vi.fn()
  };
  return { ports, read: createPlannedRecipeReader(ports) };
}

describe("createPlannedRecipeReader", () => {
  it("reads a plugin cloud's pack at the commit its file names", async () => {
    const { ports, read } = reader(PACK);
    expect(await read("fabrikam", APP)).toEqual([
      expect.objectContaining({
        concreteResources: [
          expect.objectContaining({ type: "Fabrikam.Storage/Bucket" })
        ]
      })
    ]);
    expect(ports.readPack).toHaveBeenCalledWith({
      repository: "fabrikam/recipes",
      path: "packs/fabrikam.bicep",
      commit: "4f1c0d2e7b9a5c3d8e6f1a2b3c4d5e6f7a8b9c0d"
    });
    expect(ports.fetchKnownPack).not.toHaveBeenCalled();
  });

  it("says so when the pack can't be read", async () => {
    const { ports, read } = reader(null);
    await expect(read("fabrikam", APP)).rejects.toThrow(
      "Could not read the Fabrikam recipe pack from fabrikam/recipes."
    );
    expect(ports.fetchKnownPack).not.toHaveBeenCalled();
  });

  it.each(["azure", "gcp", "kubernetes", "unknown"])(
    "uses the pack it knows for %s",
    async (provider) => {
      const { ports, read } = reader(PACK);
      expect(await read(provider, APP)).toEqual([`${provider} pack`]);
      expect(ports.readPack).not.toHaveBeenCalled();
    }
  );
});
