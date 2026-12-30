import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createPluginCloudSource,
  PLUGIN_CLOUDS_OFF,
  pluginCloudSourceFromSwitch,
  readPluginClouds
} from "./plugin-clouds.js";
import { fabrikamDescription } from "../test/support/pages/plugin-cloud.js";

let root: string;
const directory = () => path.join(root, "clouds");
const write = async (file: string, content: string): Promise<void> => {
  await fs.mkdir(directory(), { recursive: true });
  await fs.writeFile(path.join(directory(), file), content);
};

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "plugin-clouds-"));
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

describe("readPluginClouds", () => {
  it("finds no clouds without a clouds folder", async () => {
    expect(await readPluginClouds(directory())).toEqual({
      clouds: [],
      problems: []
    });
  });

  it("reads each cloud, in name order, and ignores other files", async () => {
    await write("fabrikam.yaml", fabrikamDescription());
    await write("adatum.yaml", fabrikamDescription("adatum"));
    await write("README.md", "Clouds that plugins add.");
    // The Canvas has GCP built in, so its plugin's file isn't a problem.
    await write("gcp.yaml", fabrikamDescription("gcp"));
    const { clouds, problems } = await readPluginClouds(directory());
    expect(clouds.map((cloud) => cloud.name)).toEqual(["adatum", "fabrikam"]);
    expect(problems).toEqual([]);
  });

  it("names each file it can't use and why, and keeps the rest", async () => {
    await write("fabrikam.yaml", fabrikamDescription());
    await write("broken.yaml", "key: 'not-for-the-page");
    await write("empty.yaml", "name: empty\n");
    await write("other.yaml", fabrikamDescription());
    const { clouds, problems } = await readPluginClouds(directory());
    expect(clouds.map((cloud) => cloud.name)).toEqual(["fabrikam"]);
    expect(problems).toEqual([
      "clouds/broken.yaml can't be used: it can't be read as YAML.",
      "clouds/empty.yaml can't be used: `image` must name the plugin's image by digest.",
      "clouds/other.yaml can't be used: it must be named fabrikam.yaml."
    ]);
  });

  it("reports a clouds folder it can't list", async () => {
    await fs.writeFile(directory(), "a file");
    expect(await readPluginClouds(directory())).toEqual({
      clouds: [],
      problems: ["clouds can't be read."]
    });
  });
});

describe("plugin cloud source", () => {
  it("finds a cloud by name", async () => {
    await write("fabrikam.yaml", fabrikamDescription());
    const source = createPluginCloudSource(directory());
    expect(source.enabled).toBe(true);
    expect((await source.find("fabrikam"))?.displayName).toBe("Fabrikam");
    expect(await source.find("adatum")).toBeNull();
  });

  it("is off unless the switch is 1", async () => {
    await write("fabrikam.yaml", fabrikamDescription());
    for (const value of [undefined, "", "0", "true"]) {
      const source = pluginCloudSourceFromSwitch(
        { RADIUS_CANVAS_PLUGIN_CLOUDS: value },
        root
      );
      expect(source).toBe(PLUGIN_CLOUDS_OFF);
      expect((await source.read()).clouds).toEqual([]);
      expect(await source.find("fabrikam")).toBeNull();
    }
  });

  it("reads the installed extension's folder", async () => {
    await write("fabrikam.yaml", fabrikamDescription());
    const source = pluginCloudSourceFromSwitch(
      { RADIUS_CANVAS_PLUGIN_CLOUDS: "1" },
      root
    );
    expect((await source.read()).clouds).toHaveLength(1);
  });

  // Each file in the repository must work, because nothing else checks it.
  it("reads every cloud the extension ships", async () => {
    const { clouds, problems } = await pluginCloudSourceFromSwitch({
      RADIUS_CANVAS_PLUGIN_CLOUDS: "1"
    }).read();
    expect(problems).toEqual([]);
    expect(clouds.length).toBeGreaterThan(0);
  });
});
