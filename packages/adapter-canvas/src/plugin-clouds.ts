// Canvas adapter: the clouds that Radius plugins add. Each has one file in the
// extension's clouds folder, so a new cloud needs no code here.
//
// They are a prototype and stay off unless the Copilot app starts with
// RADIUS_CANVAS_PLUGIN_CLOUDS=1. Off, the Canvas offers no plugin cloud,
// refuses to create, deploy to, or delete an environment on one, and commits no
// workflows for them. The composition root reads the switch once and injects it.

import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  getPlatform,
  parsePluginCloud,
  PLUGIN_CLOUDS_DIR,
  type PluginCloud
} from "@radius-project/core";
import { resolvePluginRoot } from "./plugin-root.js";

export const PLUGIN_CLOUDS_SWITCH_VARIABLE = "RADIUS_CANVAS_PLUGIN_CLOUDS";

export interface PluginClouds {
  readonly clouds: readonly PluginCloud[];
  // Why a description can't be used, one message per file.
  readonly problems: readonly string[];
}

export interface PluginCloudSource {
  readonly enabled: boolean;
  read(): Promise<PluginClouds>;
  find(name: string): Promise<PluginCloud | null>;
}

export const NO_PLUGIN_CLOUDS: PluginClouds = { clouds: [], problems: [] };

export const PLUGIN_CLOUDS_OFF: PluginCloudSource = {
  enabled: false,
  read: async () => NO_PLUGIN_CLOUDS,
  find: async () => null
};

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
  directory: string
): Promise<PluginClouds> {
  let files: string[];
  try {
    // A built-in cloud can have a plugin too, which the Canvas doesn't need.
    files = (await fs.readdir(directory))
      .filter((name) => name.endsWith(".yaml"))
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

export function createPluginCloudSource(directory: string): PluginCloudSource {
  return {
    enabled: true,
    read: () => readPluginClouds(directory),
    find: async (name) =>
      (await readPluginClouds(directory)).clouds.find(
        (cloud) => cloud.name === name
      ) ?? null
  };
}

export function pluginCloudSourceFromSwitch(
  environment: Readonly<Record<string, string | undefined>>,
  moduleDirectory: string = path.dirname(fileURLToPath(import.meta.url))
): PluginCloudSource {
  if (environment[PLUGIN_CLOUDS_SWITCH_VARIABLE] !== "1")
    return PLUGIN_CLOUDS_OFF;
  const installed = path.join(
    resolvePluginRoot(moduleDirectory),
    PLUGIN_CLOUDS_DIR
  );
  // A dev run loads this module from packages/adapter-canvas/src.
  const source = path.resolve(
    moduleDirectory,
    "../../../extensions/radius",
    PLUGIN_CLOUDS_DIR
  );
  return createPluginCloudSource(existsSync(installed) ? installed : source);
}
