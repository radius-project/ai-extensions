import {
  deriveConcreteResource,
  parseRecipePack,
  type ConcreteResource,
  type RecipePackEntry
} from "./recipe-pack.js";

// What an app's Radius types become on a cloud that a plugin adds. The Canvas
// has no table for such a cloud: the repository's recipe pack names a recipe for
// each type, and the published recipe names the resources it creates.

/** The same file name the deploy workflows use for AWS. */
export function pluginRecipePackPath(cloud: string): string {
  return `.radius/custom-recipe-pack-${cloud}.bicep`;
}

/** Reads a published Bicep recipe's compiled template. Throws when it can't. */
export type RecipeTemplateReader = (
  source: string,
  options: { plainHttp: boolean }
) => Promise<Record<string, unknown>>;

export interface PluginRecipe {
  name: string;
  resourceType: string;
  templateKind: string;
  templatePath: string;
  provider: string;
  concreteResources: ConcreteResource[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The resources a compiled template creates, including those of its modules.
// Bicep writes them as a map by symbolic name, or as a list.
function createdResources(
  template: Record<string, unknown>,
  cloud: string
): ConcreteResource[] {
  const resources =
    isRecord(template.resources) || Array.isArray(template.resources) ?
      Object.entries(template.resources)
    : [];
  return resources.flatMap(([symbol, resource]) => {
    if (!isRecord(resource) || resource.existing === true) return [];
    const type = String(resource.type ?? "").split("@")[0];
    if (type === "Microsoft.Resources/deployments") {
      const properties =
        isRecord(resource.properties) ? resource.properties : {};
      return isRecord(properties.template) ?
          createdResources(properties.template, cloud)
        : [];
    }
    if (!type) return [];
    return [
      {
        name:
          Array.isArray(template.resources) ?
            type.slice(type.lastIndexOf("/") + 1)
          : symbol,
        type,
        displayType: "",
        provider: cloud,
        apiVersion: ""
      }
    ];
  });
}

/**
 * The pack's recipes for the resource types an app uses, each with what it
 * creates. A recipe that can't be read keeps no resources, so the graph shows
 * the Radius type and says so, and `report` gets the reason.
 */
export async function fetchPluginRecipePack(
  pack: string,
  cloud: string,
  resourceTypes: readonly string[],
  readTemplate: RecipeTemplateReader,
  report: (message: string) => void
): Promise<PluginRecipe[]> {
  const used = new Set(resourceTypes.map((type) => type.split("@")[0]));
  const created = async (
    entry: RecipePackEntry
  ): Promise<ConcreteResource[]> => {
    const known = deriveConcreteResource(entry.source, cloud);
    if (known) return [known];
    try {
      if (entry.kind !== "bicep")
        throw new Error("Only Bicep recipes say what they create.");
      const template = await readTemplate(entry.source, {
        plainHttp: entry.plainHttp === true
      });
      return createdResources(template, cloud);
    } catch (error) {
      report(
        `Couldn't read the ${cloud} recipe for ${entry.resourceType}: ${error instanceof Error ? error.message : String(error)}`
      );
      return [];
    }
  };
  return Promise.all(
    parseRecipePack(pack)
      .filter((entry) => used.has(entry.resourceType))
      .map(async (entry) => ({
        name: entry.resourceType.slice(entry.resourceType.lastIndexOf("/") + 1),
        resourceType: entry.resourceType,
        templateKind: entry.kind,
        templatePath: entry.source,
        provider: cloud,
        concreteResources: await created(entry)
      }))
  );
}
