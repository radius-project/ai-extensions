import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const source = readFileSync(
  new URL("../../../../.github/workflows/build.yml", import.meta.url),
  "utf8"
);
const workflow = parse(source);
const job = workflow.jobs["claude-plugin-validation"];
const step = (name) => job.steps.find((candidate) => candidate.name === name);

describe("Claude Code plugin validation", () => {
  it("runs a hash-pinned Claude Code in a job that holds no secrets", () => {
    const install = step("Install Claude Code");

    expect(job.permissions).toEqual({ contents: "read" });
    expect(JSON.stringify(job)).not.toContain("secrets.");
    expect(install.env.CLAUDE_CODE_VERSION).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(install.env.CLAUDE_CODE_INTEGRITY).toMatch(
      /^sha512-[A-Za-z0-9+/]{86}==$/u
    );
    expect(install.run).toContain(
      'if [ "$integrity" != "$CLAUDE_CODE_INTEGRITY" ]; then'
    );
    expect(workflow.jobs["ci-gate"].needs).toContain(
      "claude-plugin-validation"
    );
  });

  it("validates the built radius-skills plugin and the Claude catalog strictly", () => {
    const steps = job.steps.map((candidate) => candidate.name);
    const commands = step(
      "Validate the radius-skills plugin and the Claude catalog"
    )
      .run.split("\n")
      .filter((line) => line.includes("plugin validate"));

    expect(steps.indexOf("Build the radius-skills plugin")).toBeLessThan(
      steps.indexOf("Validate the radius-skills plugin and the Claude catalog")
    );
    expect(commands).toEqual([
      '"$claude" plugin validate --strict .artifacts/radius-skills',
      '"$claude" plugin validate --strict .claude-plugin/marketplace.json'
    ]);
  });

  it("uploads the plugin dist with its hidden .claude-plugin folder", () => {
    const upload = workflow.jobs.build.steps.find(
      (candidate) => candidate.name === "Upload plugin dist artifact"
    );

    // upload-artifact leaves out files and folders that start with a dot
    // unless this is set, and publish and release validate the downloaded dist.
    expect(upload.with["include-hidden-files"]).toBe(true);
  });
});
