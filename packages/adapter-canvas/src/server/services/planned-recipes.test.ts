import { describe, expect, it, vi } from "vitest";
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
  const ports = {
    fetchKnownPack: vi.fn(async (provider: string) => [`${provider} pack`]),
    readFile: vi.fn(async () => pack),
    readTemplate: vi.fn(async () => ({
      resources: { bucket: { type: "Fabrikam.Storage/Bucket@v1" } }
    })),
    report: vi.fn()
  };
  return { ports, read: createPlannedRecipeReader(ports) };
}

describe("createPlannedRecipeReader", () => {
  it("reads a plugin cloud's pack from the app's own repository and branch", async () => {
    const { ports, read } = reader(PACK);
    expect(await read("fabrikam", APP)).toEqual([
      expect.objectContaining({
        concreteResources: [
          expect.objectContaining({ type: "Fabrikam.Storage/Bucket" })
        ]
      })
    ]);
    expect(ports.readFile).toHaveBeenCalledWith(
      APP,
      ".radius/custom-recipe-pack-fabrikam.bicep"
    );
    expect(ports.fetchKnownPack).not.toHaveBeenCalled();
  });

  it("uses the pack it knows when the repository has none", async () => {
    const { read } = reader(null);
    expect(await read("fabrikam", APP)).toEqual(["fabrikam pack"]);
  });

  it.each(["azure", "aws", "gcp", "kubernetes", "../../secrets"])(
    "never reads a repository file for %s",
    async (provider) => {
      const { ports, read } = reader(PACK);
      expect(await read(provider, APP)).toEqual([`${provider} pack`]);
      expect(ports.readFile).not.toHaveBeenCalled();
    }
  );
});
