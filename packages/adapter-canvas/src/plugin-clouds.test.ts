import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readPluginClouds } from "./plugin-clouds.js";
import { fabrikamDescription } from "../test/support/pages/plugin-cloud.js";

describe("readPluginClouds", () => {
  let workspace: string;
  const write = async (file: string, content: string): Promise<void> => {
    await fs.mkdir(path.join(workspace, ".radius/clouds"), { recursive: true });
    await fs.writeFile(path.join(workspace, ".radius/clouds", file), content);
  };

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), "plugin-clouds-"));
  });
  afterEach(() => fs.rm(workspace, { recursive: true, force: true }));

  it("finds no clouds without a workspace or a clouds folder", async () => {
    expect(await readPluginClouds("")).toEqual({ clouds: [], problems: [] });
    expect(await readPluginClouds(workspace)).toEqual({
      clouds: [],
      problems: []
    });
  });

  it("reads each cloud, in name order, and ignores other files", async () => {
    await write("fabrikam.yaml", fabrikamDescription());
    await write("adatum.yaml", fabrikamDescription("adatum"));
    await write("README.md", "Clouds this repository uses.");
    // The Canvas has GCP built in, so its plugin's file isn't a problem.
    await write("gcp.yaml", fabrikamDescription("gcp"));
    const { clouds, problems } = await readPluginClouds(workspace);
    expect(clouds.map((cloud) => cloud.name)).toEqual(["adatum", "fabrikam"]);
    expect(problems).toEqual([]);
  });

  it("names each file it can't use and why, and keeps the rest", async () => {
    await write("fabrikam.yaml", fabrikamDescription());
    await write("broken.yaml", "key: 'not-for-the-page");
    await write("empty.yaml", "name: empty\n");
    await write("other.yaml", fabrikamDescription());
    const { clouds, problems } = await readPluginClouds(workspace);
    expect(clouds.map((cloud) => cloud.name)).toEqual(["fabrikam"]);
    expect(problems).toEqual([
      ".radius/clouds/broken.yaml can't be used: it can't be read as YAML.",
      ".radius/clouds/empty.yaml can't be used: `image` must name the plugin's image by digest.",
      ".radius/clouds/other.yaml can't be used: it must be named fabrikam.yaml."
    ]);
  });

  it("reports a clouds folder it can't list", async () => {
    await fs.mkdir(path.join(workspace, ".radius"));
    await fs.writeFile(path.join(workspace, ".radius/clouds"), "a file");
    expect(await readPluginClouds(workspace)).toEqual({
      clouds: [],
      problems: [".radius/clouds can't be read."]
    });
  });

  it.skipIf(process.platform === "win32")(
    "doesn't follow a link out of the repository",
    async () => {
      const outside = path.join(workspace, "outside.yaml");
      await fs.writeFile(outside, fabrikamDescription());
      await fs.mkdir(path.join(workspace, ".radius/clouds"), {
        recursive: true
      });
      await fs.symlink(
        outside,
        path.join(workspace, ".radius/clouds/fabrikam.yaml")
      );
      expect(await readPluginClouds(workspace)).toEqual({
        clouds: [],
        problems: []
      });
    }
  );
});
