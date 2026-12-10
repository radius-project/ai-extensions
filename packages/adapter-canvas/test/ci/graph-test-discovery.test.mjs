import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, onTestFinished } from "vitest";
import { parse } from "yaml";
import reliabilityConfig from "../../vitest.reliability.config.ts";

const execFileAsync = promisify(execFile);
// A nested Vitest process loads every project config. On a loaded machine that
// regularly takes longer than the 15-second default, so this subprocess check
// uses the 30-second subprocess smoke budget instead of its own shorter timer.
const NESTED_VITEST_TIMEOUT_MS = 30_000;

const repoRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../.."
);
const adapterRoot = join(repoRoot, "packages", "adapter-canvas");
const runner = join(repoRoot, "node_modules", "vitest", "vitest.mjs");

describe("shared graph test discovery", () => {
  it.each([
    {
      gate: "pull-request coverage",
      cwd: repoRoot,
      config: "vitest.config.ts"
    },
    {
      gate: "scheduled reliability",
      cwd: adapterRoot,
      config: "vitest.reliability.config.ts"
    }
  ])(
    "keeps migrated suites executable in $gate",
    async ({ cwd, config }) => {
      const controller = new AbortController();
      onTestFinished(() => controller.abort());
      const { stdout } = await execFileAsync(
        process.execPath,
        [runner, "list", "--filesOnly", "--json", "--config", config],
        {
          cwd,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
          signal: controller.signal
        }
      );
      const specifications = JSON.parse(stdout);
      const files = specifications.map(({ file }) =>
        relative(repoRoot, file).replaceAll("\\", "/")
      );
      expect(files).toEqual(
        expect.arrayContaining([
          ...[
            "build",
            "details",
            "external-url",
            "html",
            "layout",
            "legend",
            "model",
            "node"
          ].map((name) => `packages/react-graph/src/${name}.test.ts`),
          "packages/react-graph/src/graph.browser.test.ts",
          "packages/core/src/modeling/app-authoring.test.ts",
          "packages/adapter-shared/src/environment-inspection.test.ts",
          "packages/adapter-canvas/src/browser/graph/surface.test.ts",
          "packages/adapter-canvas/src/browser/graph/navigation.test.ts",
          "packages/adapter-canvas/src/browser/graph/progress.test.ts",
          "packages/adapter-canvas/test/integration/http/liveness-source.test.ts",
          "packages/adapter-canvas/test/integration/http/graphs-planning.test.ts",
          "packages/adapter-canvas/test/e2e-cloud/support/cloud-command-port.test.ts",
          "packages/adapter-canvas/test/e2e-cloud/support/cloud-fixture.test.ts"
        ])
      );
      expect(
        specifications.find(({ file }) =>
          file
            .replaceAll("\\", "/")
            .endsWith("/react-graph/src/graph.browser.test.ts")
        )
      ).toMatchObject({ projectName: "react-graph-component (chromium)" });
    },
    NESTED_VITEST_TIMEOUT_MS
  );

  it("provisions Chromium before the cross-platform reliability command", () => {
    const workflow = parse(
      readFileSync(
        join(repoRoot, ".github", "workflows", "canvas-reliability.yml"),
        "utf8"
      )
    );
    const steps = workflow.jobs.resilience.steps;
    const install = steps.findIndex(
      (step) => step.run === "pnpm exec playwright install --with-deps chromium"
    );
    const run = steps.findIndex(
      (step) => step.run === "pnpm run test:reliability"
    );
    expect(install).toBeGreaterThan(-1);
    expect(run).toBeGreaterThan(install);
  });

  it("uploads the reliability report even when the reliability run fails", () => {
    const workflow = parse(
      readFileSync(
        join(repoRoot, ".github", "workflows", "canvas-reliability.yml"),
        "utf8"
      )
    );
    const steps = workflow.jobs.resilience.steps;
    const run = steps.findIndex(
      (step) => step.run === "pnpm run test:reliability"
    );
    const upload = steps.findIndex(
      (step) => step.name === "Upload reliability test report"
    );
    const reportFile = join(
      "packages",
      "adapter-canvas",
      reliabilityConfig.test.outputFile.json
    );
    expect(upload).toBeGreaterThan(run);
    expect(steps[upload]).toMatchObject({
      if: "always()",
      with: { path: dirname(reportFile).replaceAll("\\", "/") }
    });
    expect(steps[upload].uses).toMatch(/^actions\/upload-artifact@/);
  });
});
