import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const env = {
  APPROVED_DEPLOYMENT_ID: "42",
  APPROVED_RUN_ID: "7",
  GITHUB_RUN_ID: "8",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_REPOSITORY: "octo/todo",
  TARGET_ENVIRONMENT: "dev"
};
const {
  verifyApprovedDeployment
}: {
  verifyApprovedDeployment(
    environment: typeof env,
    read: (path: string) => Promise<unknown>
  ): Promise<void>;
} = createRequire(import.meta.url)(
  "../../../.github/extension/actions/validate-deployment-identity/approved-deployment.mjs"
);
const row = (id: number) => ({
  id,
  node_id: `deployment-${id}`,
  environment: "dev"
});

describe("application delete preflight in the provider workflow", () => {
  it.each([
    "unchanged",
    "intervening deployment",
    "unlinked own record",
    "wrong approved run",
    "changed reread",
    "rerun"
  ] as const)("handles %s before allowing cloud work", async (scenario) => {
    let historyReads = 0;
    const read = async (path: string) => {
      switch (path) {
        case "/repos/octo/todo/deployments?environment=dev&per_page=10":
          historyReads++;
          return (
              scenario === "intervening deployment" ||
                (scenario === "changed reread" && historyReads === 2)
            ) ?
              [row(100), row(43), row(42)]
            : [row(100), row(42)];
        case "/repos/octo/todo/actions/runs/8":
          return {
            id: 8,
            node_id: "run-8",
            run_attempt: 1,
            event: "workflow_dispatch",
            path: ".github/workflows/delete-application.yml",
            repository: { full_name: "octo/todo" }
          };
        case "/repos/octo/todo/actions/runs/8/attempts/1/jobs?per_page=30":
          return { total_count: 1, jobs: [{ node_id: "check-8" }] };
        case "/graphql":
          return {
            data: {
              nodes: [
                {
                  id: "check-8",
                  checkSuite: { workflowRun: { id: "run-8" } },
                  deployment: {
                    id:
                      scenario === "unlinked own record" ? "deployment-101" : (
                        "deployment-100"
                      ),
                    environment: "dev"
                  }
                }
              ]
            }
          };
        case "/repos/octo/todo/deployments/42/statuses?per_page=1":
          return [
            {
              state: "success",
              log_url: `https://github.com/octo/todo/actions/runs/${scenario === "wrong approved run" ? 70 : 7}/job/9`
            }
          ];
        default:
          throw new Error(`Unexpected request: ${path}`);
      }
    };
    const result = verifyApprovedDeployment(
      scenario === "rerun" ? { ...env, GITHUB_RUN_ATTEMPT: "2" } : env,
      read
    );
    if (scenario === "unchanged") {
      await expect(result).resolves.toBeUndefined();
      expect(historyReads).toBe(2);
    } else {
      await expect(result).rejects.toThrow("No cloud work was started");
    }
  });
});
