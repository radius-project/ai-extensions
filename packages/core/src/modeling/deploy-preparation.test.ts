import { describe, expect, it } from "vitest";
import { normalizeAppBicep } from "./app-origin.js";
import { deployStages, stagesBeforeDeploy } from "./deploy-preparation.js";

function hashAppBicep(content: string): string {
  return `test:${normalizeAppBicep(content)}`;
}

const MODEL =
  "resource app 'Radius.Core/applications@2025-08-01-preview' = {}\n";
const EDITED = `${MODEL}// edited\n`;

function record(fields: Record<string, unknown> = {}): string {
  return JSON.stringify({
    generatedAt: "2026-12-01T00:00:00Z",
    sourceCommit: "a".repeat(40),
    radiusVersion: "0.60",
    appBicepHash: hashAppBicep(MODEL),
    ...fields
  });
}

const stages = (
  model: string | null,
  origin: string | null,
  provider = "azure"
) => deployStages({ model, origin }, provider, hashAppBicep);

describe("deployStages", () => {
  it.each([
    ["no model or record", null, null],
    ["a hand-written model with no record", MODEL, null],
    ["a radius-app-bicep record with no stage", MODEL, record()],
    ["an unknown stage", MODEL, record({ stage: "deploy" })],
    ["a hand edit after a stage", EDITED, record({ stage: "model" })],
    ["a stage record without a model", null, record({ stage: "model" })],
    [
      "a model completed for the provider",
      MODEL,
      record({ stage: "complete", provider: "azure" })
    ]
  ])("deploys %s as it does today", (_name, model, origin) => {
    expect(stages(model, origin)).toEqual([]);
  });

  it("names the stages that a stage-recorded model still needs", () => {
    expect(stages(MODEL, record({ stage: "model" }))).toEqual([
      "plan",
      "complete"
    ]);
    expect(stages(MODEL, record({ stage: "model" }), "aws")).toEqual([
      "plan",
      "complete"
    ]);
  });

  it("treats checkout line endings as the same model", () => {
    expect(
      stages(
        MODEL.replace(/\n/g, "\r\n"),
        record({ stage: "plan", provider: "azure" })
      )
    ).toEqual(["complete"]);
  });
});

describe("stagesBeforeDeploy", () => {
  it.each([
    ["model", undefined, "azure", ["plan", "complete"]],
    ["plan", "azure", "azure", ["complete"]],
    ["complete", "azure", "azure", []],
    ["complete", "aws", "azure", ["plan", "complete"]],
    ["model", undefined, "aws", ["plan", "complete"]],
    ["plan", "azure", "aws", ["plan", "complete"]],
    ["complete", "azure", "aws", ["plan", "complete"]],
    ["plan", "aws", "aws", ["complete"]],
    ["complete", "aws", "aws", []],
    ["complete", undefined, "azure", ["plan", "complete"]]
  ] as const)(
    "needs %s/%s for %s: %j",
    (stage, recorded, provider, expected) => {
      expect(
        stagesBeforeDeploy(
          { stage, ...(recorded ? { provider: recorded } : {}) },
          provider
        )
      ).toEqual(expected);
    }
  );
});
