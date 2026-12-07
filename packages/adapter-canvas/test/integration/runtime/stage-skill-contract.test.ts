// What the Canvas reads from the Radius modeling skills: the run folder that
// marks modeling in progress, and the origin record that decides whether a
// published model is current. The skills' own behavior is tested in
// plugins/radius-skills/test.

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateAppModelFreshness,
  isStagingDirName,
  parseAppOrigin
} from "@radius-project/core";
import {
  CREDENTIAL_WARNING,
  createStageWorkspace,
  stage1Template,
  stagingDir,
  type StageWorkspace
} from "radius-skills/test/harness";
import { hashAppBicep } from "../../../src/app-bicep-hash.js";

let workspace: StageWorkspace | undefined;
afterEach(() => {
  workspace?.cleanup();
  workspace = undefined;
});

function begin(w: StageWorkspace): string {
  const result = w.run("radius-app-model", "begin");
  expect(result.status, result.stdout).toBe(0);
  return stagingDir(result.stdout);
}

describe("what the Canvas reads from the modeling skills", () => {
  it("names a run folder that the modeling-activity probe counts", () => {
    const w = (workspace = createStageWorkspace());

    const dir = begin(w);

    expect(path.dirname(dir)).toBe(w.radius());
    expect(isStagingDirName(path.basename(dir))).toBe(true);
  });

  it("writes an origin record that the Canvas reads as current for the published model", () => {
    const w = (workspace = createStageWorkspace());
    const dir = begin(w);
    // Trailing spaces and CRLF are checkout noise that both hashes ignore.
    writeFileSync(
      path.join(dir, "app.bicep"),
      `extension radius   \r\n// fake-bicep ${JSON.stringify({ template: stage1Template(), diagnostics: [CREDENTIAL_WARNING] })}\r\n`
    );
    const result = w.run("radius-app-model", "check", dir);
    expect(result.status, result.stdout).toBe(0);

    const model = readFileSync(w.radius("app.bicep"), "utf8");
    const originText = readFileSync(w.radius("app.origin.json"), "utf8");
    const origin = parseAppOrigin(originText);

    expect(origin).toMatchObject({
      sourceCommit: w.head(),
      skillVersion: "",
      radiusVersion: "0.60",
      appBicepHash: hashAppBicep(model)
    });
    expect(
      evaluateAppModelFreshness({
        model,
        originText,
        headCommit: w.head(),
        generatorVersion: "9.9.9",
        radiusVersion: "0.60",
        hashAppBicep
      }).status
    ).toBe("up-to-date");
  });
});
