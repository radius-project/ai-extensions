// Canvas adapter: the clouds that Radius plugins add to this repository. Each has
// a description in .radius/clouds/, written when the plugin was added.

import { promises as fs } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  getPlatform,
  parsePluginCloud,
  PLUGIN_CLOUDS_DIR,
  type PluginCloud
} from "@radius-project/core";
import { safeWorkspacePath } from "@radius-project/adapter-shared";

export interface PluginClouds {
  readonly clouds: readonly PluginCloud[];
  // Why a description can't be used, one message per file.
  readonly problems: readonly string[];
}

export const NO_PLUGIN_CLOUDS: PluginClouds = { clouds: [], problems: [] };

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function readPluginCloud(
  directory: string,
  file: string
): Promise<{ cloud: PluginCloud } | { problem: string }> {
  const problem = (reason: string) => ({
    problem: `${PLUGIN_CLOUDS_DIR}/${file} can't be used: ${reason}.`
  });
  let value: unknown;
  try {
    value = parseYaml(await fs.readFile(path.join(directory, file), "utf8"));
  } catch {
    // The parser's message quotes the file, which may hold something private.
    return problem("it can't be read as YAML");
  }
  const parsed = parsePluginCloud(value);
  if (!parsed.ok) return problem(parsed.error);
  // One file per cloud, so two files can't describe the same one.
  if (file !== `${parsed.cloud.name}.yaml`)
    return problem(`it must be named ${parsed.cloud.name}.yaml`);
  return { cloud: parsed.cloud };
}

export async function readPluginClouds(
  workspacePath: string | null | undefined
): Promise<PluginClouds> {
  if (!workspacePath) return NO_PLUGIN_CLOUDS;
  const directory = safeWorkspacePath(workspacePath, PLUGIN_CLOUDS_DIR);
  let files: string[];
  try {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    // Regular files only, so a link can't point the Canvas outside the repo.
    // A built-in cloud's plugin has a file too, which the Canvas doesn't need.
    files = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".yaml"))
      .map((entry) => entry.name)
      .filter((name) => !getPlatform(name.slice(0, -".yaml".length)))
      .sort();
  } catch (error) {
    if (isMissing(error)) return NO_PLUGIN_CLOUDS;
    return { clouds: [], problems: [`${PLUGIN_CLOUDS_DIR} can't be read.`] };
  }
  const read = await Promise.all(
    files.map((file) => readPluginCloud(directory, file))
  );
  return {
    clouds: read.flatMap((entry) => ("cloud" in entry ? [entry.cloud] : [])),
    problems: read.flatMap((entry) =>
      "problem" in entry ? [entry.problem] : []
    )
  };
}
