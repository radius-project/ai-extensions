import {
  fetchPluginRecipePack,
  type PluginCloud,
  type PluginRecipePackSource,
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
  findCloud(name: string): Promise<PluginCloud | null>;
  // Null when the file can't be read.
  readPack(source: PluginRecipePackSource): Promise<string | null>;
  readTemplate: RecipeTemplateReader;
  report(message: string): void;
}

// A plugin cloud's file names its recipe pack, at one commit.
export function createPlannedRecipeReader(
  dependencies: PlannedRecipeDependencies
): PlannedRecipeReader {
  return async (provider, app) => {
    const cloud = await dependencies.findCloud(provider);
    if (!cloud) return dependencies.fetchKnownPack(provider);
    const pack = await dependencies.readPack(cloud.recipePack);
    if (!pack)
      throw new Error(
        `Could not read the ${cloud.displayName} recipe pack from ${cloud.recipePack.repository}.`
      );
    return fetchPluginRecipePack(
      pack,
      provider,
      app.resourceTypes,
      dependencies.readTemplate,
      dependencies.report
    );
  };
}
