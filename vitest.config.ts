import { defineConfig } from "vitest/config";
import coverageBaseline from "./coverage-baseline.json" with { type: "json" };

export default defineConfig({
  test: {
    projects: [
      "packages/*/vitest.config.ts",
      "packages/adapter-canvas/vitest.toolchain.config.ts",
      "packages/react-graph/vitest.component.config.ts"
    ],
    coverage: {
      provider: "v8",
      reportOnFailure: true,
      reporter: ["text", "json-summary", "lcov"],
      include: [
        "packages/*/src/**/*.ts",
        "packages/*/src/**/*.mjs",
        "extensions/radius/skills/radius-app-bicep/scripts/show-radius-type.mjs",
        "extensions/radius/skills/radius-app-bicep/scripts/bicep-security-rules.mjs",
        "extensions/radius/skills/radius-app-bicep/scripts/radius-recipe-pack.mjs",
        "extensions/radius/skills/radius-app-bicep/scripts/radius-type-schema.mjs",
        "extensions/radius/skills/radius-app-bicep/scripts/mongodb-credentials.mjs",
        "extensions/radius/skills/radius-app-bicep/scripts/route-conflicts.mjs",
        "extensions/radius/skills/radius-app-bicep/scripts/tls-ca-rules.mjs"
      ],
      exclude: ["packages/*/src/**/*.test.ts"],
      thresholds: {
        ...coverageBaseline.aggregate,
        "packages/adapter-canvas/src/runtime/environment-execution-owner.ts": {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100
        },
        "packages/adapter-canvas/src/runtime/{environment-account-context,production-github-account-context}.ts":
          {
            statements: 100,
            branches: 100,
            functions: 100,
            lines: 100
          },
        "packages/core/src/setup-*.ts": {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100
        },
        "packages/adapter-canvas/src/server/services/setup-checkpoint.ts": {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100
        },
        "packages/adapter-canvas/src/server/services/create-environment-refusals.ts":
          {
            statements: 100,
            branches: 100,
            functions: 100,
            lines: 100
          },
        "packages/core/src/deploy-artifact-evidence.ts": {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100
        },
        "packages/adapter-shared/src/workflow-artifacts.ts": {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100
        },
        "packages/core/src/workflow-observation.ts": {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100
        },
        "packages/core/src/workflow-protection.ts": {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100
        },
        "packages/core/src/workflow-diagnostics.ts": {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100
        },
        "packages/adapter-shared/src/workflow-reads.ts": {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100
        },
        "packages/adapter-shared/src/workflow-read-response.ts": {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100
        },
        "packages/adapter-shared/src/workflow-read-budget.ts": {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100
        },
        "extensions/radius/skills/radius-app-bicep/scripts/show-radius-type.mjs":
          {
            statements: 100,
            branches: 100,
            functions: 100,
            lines: 100
          },
        "extensions/radius/skills/radius-app-bicep/scripts/bicep-security-rules.mjs":
          {
            statements: 100,
            branches: 100,
            functions: 100,
            lines: 100
          },
        "extensions/radius/skills/radius-app-bicep/scripts/radius-recipe-pack.mjs":
          {
            statements: 100,
            branches: 100,
            functions: 100,
            lines: 100
          },
        "extensions/radius/skills/radius-app-bicep/scripts/radius-type-schema.mjs":
          {
            statements: 100,
            branches: 100,
            functions: 100,
            lines: 100
          },
        "extensions/radius/skills/radius-app-bicep/scripts/mongodb-credentials.mjs":
          {
            statements: 100,
            branches: 100,
            functions: 100,
            lines: 100
          },
        "extensions/radius/skills/radius-app-bicep/scripts/route-conflicts.mjs":
          {
            statements: 100,
            branches: 100,
            functions: 100,
            lines: 100
          },
        "packages/adapter-canvas/src/**":
          coverageBaseline.packages["adapter-canvas"],
        "packages/adapter-shared/src/**":
          coverageBaseline.packages["adapter-shared"],
        "packages/core/src/**": coverageBaseline.packages.core,
        "packages/adapter-canvas/src/runtime/**":
          coverageBaseline.newlyExtracted.runtime,
        "packages/adapter-canvas/src/browser/**":
          coverageBaseline.newlyExtracted.browser,
        "packages/react-graph/src/**": coverageBaseline.packages["react-graph"]
      }
    }
  }
});
