import { readFile } from "node:fs/promises";
import {
  DELETE_ENV_AWS_FILE,
  DELETE_ENV_AZURE_FILE,
  DELETE_ENV_DISPATCHER_FILE
} from "@radius-project/core";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Job {
  environment?: unknown;
}

// App delete refuses unless its deployment is the environment's newest GitHub
// deployment record. A job that binds an environment writes a record unless it
// opts out, so an environment delete, even one its guard refuses, would leave
// the app undeletable until it is deployed again.
describe("environment deletion workflows write no GitHub deployment records", () => {
  it.each([
    DELETE_ENV_DISPATCHER_FILE,
    DELETE_ENV_AZURE_FILE,
    DELETE_ENV_AWS_FILE
  ])("%s binds every environment with deployment: false", async (file) => {
    const source = await readFile(
      new URL(`../../../../.github/extension/${file}`, import.meta.url),
      "utf8"
    );
    const { jobs } = parse(source) as { jobs: Record<string, Job> };
    const bound = Object.entries(jobs).filter(
      ([, job]) => job.environment !== undefined
    );
    expect(bound.length).toBeGreaterThan(0);
    for (const [name, job] of bound) {
      expect(job.environment, `${file} job "${name}"`).toMatchObject({
        name: expect.stringMatching(/\S/),
        deployment: false
      });
    }
  });
});
