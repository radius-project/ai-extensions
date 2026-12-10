import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { normalizeAppBicep } from "@radius-project/core";
import {
  createDeploymentModelCheck,
  type DeploymentModelCheckPorts
} from "./deployment-model-check.js";
import type { DeploymentFileResult } from "./deployment-repository.js";

const MODEL =
  "resource app 'Radius.Core/applications@2025-08-01-preview' = {}\n";
const EDITED = `${MODEL}// edited\n`;
const target = {
  repo: "Octo/App",
  branch: "topic",
  environment: "dev",
  provider: "azure",
  appFile: ".radius/app.bicep"
};

function origin(fields: Record<string, unknown> = {}, model = MODEL): string {
  return JSON.stringify({
    generatedAt: "2026-12-01T00:00:00Z",
    sourceCommit: "a".repeat(40),
    radiusVersion: "0.60",
    appBicepHash: `sha256:${createHash("sha256").update(normalizeAppBicep(model), "utf8").digest("hex")}`,
    ...fields
  });
}

function found(content: string): DeploymentFileResult {
  return { content, error: null, status: 200 };
}

const NOT_FOUND: DeploymentFileResult = {
  content: null,
  error: "Not Found",
  status: 404
};

function harness(branch: Record<string, DeploymentFileResult> = {}) {
  const ports = {
    readRepositoryFile: vi.fn(
      async (repo: string, path: string, ref: string) => {
        expect(repo).toBe(target.repo);
        expect(ref).toBe(target.branch);
        return branch[path] ?? NOT_FOUND;
      }
    ),
    redactDiagnostic: (value: string) => value.replace("secret", "[redacted]")
  } satisfies DeploymentModelCheckPorts;
  return { ports, check: createDeploymentModelCheck(ports) };
}

const ORIGIN = ".radius/app.origin.json";
const BICEP = ".radius/app.bicep";

function remote(record: string, model: string = MODEL) {
  return { [ORIGIN]: found(record), [BICEP]: found(model) };
}

describe("deployment model check", () => {
  it("deploys a custom model path without reading anything", async () => {
    const h = harness();
    expect(await h.check({ ...target, appFile: "models/app.bicep" })).toEqual({
      kind: "deploy"
    });
    expect(h.ports.readRepositoryFile).not.toHaveBeenCalled();
  });

  it.each([
    ["no record", {}],
    ["a radius-app-bicep record", { [ORIGIN]: found(origin()) }]
  ])("deploys a branch model with %s after one read", async (_name, branch) => {
    const h = harness(branch);
    expect(await h.check(target)).toEqual({ kind: "deploy" });
    expect(h.ports.readRepositoryFile).toHaveBeenCalledOnce();
  });

  it("refuses when the branch record cannot be read", async () => {
    const h = harness({
      [ORIGIN]: { content: null, error: "secret 502", status: 502 }
    });
    expect(await h.check(target)).toEqual({
      kind: "refuse",
      status: 503,
      error:
        "Could not read `.radius/app.origin.json` from branch `topic` of Octo/App to check whether the model is ready to deploy ([redacted] 502). Try again. Nothing was deployed."
    });
  });

  it("deploys a model completed for the target's provider", async () => {
    const h = harness(remote(origin({ stage: "complete", provider: "azure" })));
    expect(await h.check(target)).toEqual({ kind: "deploy" });
    expect(
      h.ports.readRepositoryFile.mock.calls.map((call) => call[1])
    ).toEqual([ORIGIN, BICEP]);
  });

  it.each([
    ["truncated", "truncated"],
    [null, "no content"]
  ])(
    "refuses a staged record whose model cannot be read (%s)",
    async (readError, reason) => {
      const h = harness({
        [ORIGIN]: found(origin({ stage: "complete", provider: "azure" })),
        [BICEP]: { content: null, error: readError, status: 200 }
      });
      expect(await h.check(target)).toMatchObject({
        kind: "refuse",
        status: 503,
        error: expect.stringContaining(
          `Could not read \`.radius/app.bicep\` from branch \`topic\` of Octo/App to check whether the model is ready to deploy (${reason}).`
        )
      });
    }
  );

  it("rejects with an unexpected read failure for the runtime to refuse", async () => {
    const h = harness();
    h.ports.readRepositoryFile.mockRejectedValueOnce(new Error("spawn gh"));
    await expect(h.check(target)).rejects.toThrow("spawn gh");
  });

  it("deploys a hand-edited branch model as before", async () => {
    const h = harness(remote(origin({ stage: "model" }), EDITED));
    expect(await h.check(target)).toEqual({ kind: "deploy" });
  });

  it.each([
    ["azure", ["plan", "complete"], "radius-app-plan and radius-app-complete"],
    ["aws", ["complete"], "radius-app-complete"]
  ] as const)(
    "names the stages that a Stage 1 model needs for %s",
    async (provider, stages, skills) => {
      const h = harness(remote(origin({ stage: "model" })));
      expect(await h.check({ ...target, provider })).toEqual({
        kind: "prepare",
        stages,
        error: `The model on branch \`topic\` of Octo/App needs ${skills} for ${provider} before it can deploy. Nothing was deployed.`
      });
    }
  );
});
