import {
  fetchPluginRecipePack,
  isPluginCloudName,
  pluginRecipePackPath,
  type RecipeTemplateReader
} from "@radius-project/core";
import type { CanvasState } from "../../shared.js";

// The app a planned graph is for: where its files are, and its types.
export interface PlannedApp {
  state: CanvasState;
  repo: string;
  branch: string;
  resourceTypes: readonly string[];
}

export type PlannedRecipeReader = (
  provider: string,
  app: PlannedApp
) => Promise<unknown[]>;

export interface PlannedRecipeDependencies {
  // The recipe pack the Canvas knows for a built-in cloud, or the Kubernetes
  // one for any other.
  fetchKnownPack(provider: string): Promise<unknown[]>;
  readFile(app: PlannedApp, path: string): Promise<string | null>;
  readTemplate: RecipeTemplateReader;
  report(message: string): void;
}

// A cloud that a plugin adds brings no recipes, so its pack is in the app's
// repository.
export function createPlannedRecipeReader(
  dependencies: PlannedRecipeDependencies
): PlannedRecipeReader {
  return async (provider, app) => {
    const pack =
      isPluginCloudName(provider) ?
        await dependencies.readFile(app, pluginRecipePackPath(provider))
      : null;
    return pack ?
        fetchPluginRecipePack(
          pack,
          provider,
          app.resourceTypes,
          dependencies.readTemplate,
          dependencies.report
        )
      : dependencies.fetchKnownPack(provider);
  };
}
