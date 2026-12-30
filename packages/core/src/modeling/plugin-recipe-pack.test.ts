import { describe, expect, it, vi } from "vitest";
import {
  fetchPluginRecipePack,
  pluginRecipePackPath,
  type RecipeTemplateReader
} from "./plugin-recipe-pack.js";

const PACK = `extension radius
resource pack 'Radius.Core/recipePacks@2025-08-01-preview' = {
  name: 'fabrikam'
  properties: {
    recipes: {
      'Radius.Compute/containers': {
        kind: 'bicep'
        source: 'ghcr.io/radius-project/kube-recipes/containers:latest'
      }
      'Radius.Storage/objectStorage': {
        kind: 'bicep'
        source: 'localhost:5000/recipes/objectstorage:1.0.0'
        plainHttp: true
      }
      'Radius.Messaging/queues': {
        kind: 'bicep'
        source: 'registry.fabrikam.example/recipes/queues:1.0.0'
      }
      'Radius.Data/redisCaches': {
        kind: 'terraform'
        source: 'fabrikam/redis'
      }
    }
  }
}`;

const TEMPLATES: Record<string, Record<string, unknown>> = {
  "localhost:5000/recipes/objectstorage:1.0.0": {
    resources: {
      existingKey: { existing: true, type: "Fabrikam.Keys/Key@v1" },
      bucket: { import: "fabrikam", type: "Fabrikam.Storage/Bucket@v1" },
      nothing: "not a resource",
      untyped: {}
    }
  },
  // A list, with a module that creates the queue.
  "registry.fabrikam.example/recipes/queues:1.0.0": {
    resources: [
      {
        type: "Microsoft.Resources/deployments",
        properties: {
          template: { resources: [{ type: "Fabrikam.Queue/Topic" }] }
        }
      },
      { type: "Microsoft.Resources/deployments" }
    ]
  }
};

function read(
  types: readonly string[],
  readTemplate: RecipeTemplateReader = async (source) => TEMPLATES[source]
) {
  const template = vi.fn(readTemplate);
  const report = vi.fn();
  return {
    template,
    report,
    recipes: fetchPluginRecipePack(PACK, "fabrikam", types, template, report)
  };
}

describe("fetchPluginRecipePack", () => {
  it("names what each published recipe creates, for the app's own types only", async () => {
    const { recipes, template, report } = read([
      "Radius.Storage/objectStorage@2025-08-01-preview",
      "Radius.Messaging/queues",
      "Radius.Compute/containers"
    ]);
    const resources = (await recipes).map((recipe) => [
      recipe.resourceType,
      recipe.name,
      recipe.concreteResources
    ]);
    const fabrikam = { displayType: "", provider: "fabrikam", apiVersion: "" };
    expect(resources).toEqual([
      [
        "Radius.Compute/containers",
        "containers",
        [expect.objectContaining({ type: "apps/Deployment" })]
      ],
      [
        "Radius.Storage/objectStorage",
        "objectStorage",
        [{ name: "bucket", type: "Fabrikam.Storage/Bucket", ...fabrikam }]
      ],
      [
        "Radius.Messaging/queues",
        "queues",
        [{ name: "Topic", type: "Fabrikam.Queue/Topic", ...fabrikam }]
      ]
    ]);
    // Radius's own Kubernetes recipes are known, so nothing reads them.
    expect(template.mock.calls).toEqual([
      ["localhost:5000/recipes/objectstorage:1.0.0", { plainHttp: true }],
      ["registry.fabrikam.example/recipes/queues:1.0.0", { plainHttp: false }]
    ]);
    expect(report).not.toHaveBeenCalled();
  });

  it.each([
    [new Error("the registry said no"), "the registry said no"],
    ["offline", "offline"]
  ])(
    "keeps the type and reports why when a recipe can't be read: %s",
    async (failure, reason) => {
      const { recipes, report } = read(["Radius.Messaging/queues"], () =>
        Promise.reject(failure)
      );
      expect((await recipes)[0].concreteResources).toEqual([]);
      expect(report).toHaveBeenCalledWith(
        `Couldn't read the fabrikam recipe for Radius.Messaging/queues: ${reason}`
      );
    }
  );

  it("doesn't guess what a Terraform recipe or an empty template creates", async () => {
    const terraform = read(["Radius.Data/redisCaches"]);
    expect((await terraform.recipes)[0].concreteResources).toEqual([]);
    expect(terraform.template).not.toHaveBeenCalled();
    expect(terraform.report).toHaveBeenCalledOnce();

    const empty = read(["Radius.Messaging/queues"], async () => ({}));
    expect((await empty.recipes)[0].concreteResources).toEqual([]);
  });

  it("looks for the pack where the deploy workflows look for a cloud's pack", () => {
    expect(pluginRecipePackPath("fabrikam")).toBe(
      ".radius/custom-recipe-pack-fabrikam.bicep"
    );
  });
});
