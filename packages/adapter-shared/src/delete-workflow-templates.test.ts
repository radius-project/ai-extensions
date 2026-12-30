import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  DELETE_APP_DISPATCHER_FILE,
  DELETE_ENV_DISPATCHER_FILE,
  DELETE_ENV_GCP_FILE,
  DELETE_ENV_PLUGIN_FILE,
  DELETE_GCP_FILE,
  DELETE_PLUGIN_FILE
} from "@radius-project/core";
import { renderDeleteWorkflowBundle } from "./delete-workflow-templates.js";

const source = "a".repeat(40);
const template = (name: string) =>
  readFile(
    new URL(`../../../.github/extension/${name}`, import.meta.url),
    "utf8"
  );
const jobs = (workflow: string) => Object.keys(parse(workflow).jobs);

describe("delete workflow bundle", () => {
  it("adds the GCP provider workflows and dispatcher jobs while GCP is on", async () => {
    const workflows = await renderDeleteWorkflowBundle(
      "dev",
      false,
      source,
      template,
      true
    );

    expect(workflows).toHaveProperty(DELETE_GCP_FILE);
    expect(workflows).toHaveProperty(DELETE_ENV_GCP_FILE);
    expect(workflows[DELETE_GCP_FILE]).toContain(
      `actions/delete-resource@${source}`
    );
    expect(jobs(workflows[DELETE_APP_DISPATCHER_FILE])).toContain("gcp");
    expect(jobs(workflows[DELETE_ENV_DISPATCHER_FILE])).toContain("gcp");
    expect(jobs(workflows[DELETE_APP_DISPATCHER_FILE])).not.toContain("aws");
  });

  it.each([false, true])(
    "leaves GCP out entirely while GCP is off (AWS %s)",
    async (includeAws) => {
      const workflows = await renderDeleteWorkflowBundle(
        "dev",
        includeAws,
        source,
        template
      );

      expect(workflows).not.toHaveProperty(DELETE_GCP_FILE);
      expect(workflows).not.toHaveProperty(DELETE_ENV_GCP_FILE);
      for (const dispatcher of [
        DELETE_APP_DISPATCHER_FILE,
        DELETE_ENV_DISPATCHER_FILE
      ]) {
        expect(jobs(workflows[dispatcher])).not.toContain("gcp");
        expect(workflows[dispatcher]).not.toContain("-gcp.yml");
        expect(jobs(workflows[dispatcher]).includes("aws")).toBe(includeAws);
        expect(jobs(workflows[dispatcher])).not.toContain("plugin");
        expect(workflows[dispatcher]).not.toContain("-plugin.yml");
      }
    }
  );

  it("adds the plugin cloud workflows and dispatcher jobs while they are on", async () => {
    const workflows = await renderDeleteWorkflowBundle(
      "dev",
      false,
      source,
      template,
      false,
      true
    );
    expect(workflows).toHaveProperty(DELETE_PLUGIN_FILE);
    expect(workflows).toHaveProperty(DELETE_ENV_PLUGIN_FILE);
    for (const dispatcher of [
      DELETE_APP_DISPATCHER_FILE,
      DELETE_ENV_DISPATCHER_FILE
    ]) {
      expect(jobs(workflows[dispatcher])).toContain("plugin");
      expect(jobs(workflows[dispatcher])).not.toContain("gcp");
    }
  });
});
