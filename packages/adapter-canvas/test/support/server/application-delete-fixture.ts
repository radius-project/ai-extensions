import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { vi } from "vitest";
import { successfulSelectedGhExecutor } from "./selected-gh.js";
import { createTestMutationClaims } from "./mutation-claims.js";
import type { SelectedGhExecutor } from "../../../src/gh.js";
import { generateDeleteWorkflow } from "../../../src/infra.js";
import type { createApplicationDeleteBinding } from "../../../src/server/services/application-delete-binding.js";
import type { DeploymentRow } from "../../../src/server/services/deployment-resolver.js";

type Ports = Parameters<typeof createApplicationDeleteBinding>[0];
export const target = {
  repo: "octo/todo",
  environment: "dev",
  application: "todo"
};
export const login = "octocat";
const runUrl = `https://github.com/${target.repo}/actions/runs/7`;
export const approved = {
  deploymentId: "42",
  runId: 7,
  runAttempt: 1,
  runUrl,
  provider: "azure"
};
const sha = "a".repeat(40);
export const workflowFile = "delete-application.yml";
const workflowPath = `.github/workflows/${workflowFile}`;
export const row: DeploymentRow = {
  app: target.application,
  identity: { state: "known", application: target.application },
  environment: target.environment,
  provider: approved.provider,
  status: "deployed",
  deploymentId: approved.deploymentId,
  runAttempt: approved.runAttempt,
  runUrl
};
export const failedRun = {
  id: 7,
  run_attempt: 1,
  repository: { full_name: target.repo, id: 5 },
  event: "workflow_dispatch",
  path: workflowPath,
  status: "completed",
  conclusion: "failure"
};
const artifactBody = JSON.stringify({
  schemaVersion: "1.0",
  resourceType: "application",
  name: "todo",
  outcome: "failed",
  exitCode: 1,
  forced: false,
  output:
    "RESPONSE 409: 409 Conflict\nERROR CODE: Conflict\nThe target resource is in progress state: Updating."
});
export const proof = {
  artifactId: 9,
  digest: createHash("sha256").update(artifactBody).digest("hex")
};
export const readTemplate = (name: string) =>
  readFile(
    new URL(`../../../../../.github/extension/${name}`, import.meta.url),
    "utf8"
  );
export const file = (path: string, content: string) => ({
  path,
  sha,
  type: "file",
  size: Buffer.byteLength(content),
  encoding: "base64",
  content: Buffer.from(content).toString("base64")
});
export const ok = (payload: unknown) => ({
  code: 0,
  stdout: JSON.stringify(payload),
  stderr: ""
});
export const missing = {
  code: 1,
  stdout: "",
  stderr: "gh: Not Found (HTTP 404)"
};

export async function fixture(
  test: (context: {
    ports: Ports;
    run: ReturnType<typeof vi.fn<SelectedGhExecutor["run"]>>;
    executor: SelectedGhExecutor;
    stop: () => void;
    unsubscribe: ReturnType<typeof vi.fn>;
    workflows: Readonly<Record<string, string>>;
  }) => Promise<void>,
  { awsEnabled = false }: { awsEnabled?: boolean } = {}
) {
  const generated = await generateDeleteWorkflow(
    target.environment,
    { includeAws: awsEnabled, fetchTemplate: readTemplate },
    sha
  );
  let stop = () => {};
  const unsubscribe = vi.fn();
  const run = vi.fn<SelectedGhExecutor["run"]>(async (args) => {
    if (args.includes("POST"))
      throw new Error("Unconfigured dispatch response");
    const path = args[1];
    if (args[0] === "run" && path === "download") {
      await writeFile(join(args[6], "rad-delete-result.json"), artifactBody);
      return ok({});
    }
    if (path.includes("/commits/")) return ok({ sha });
    if (path.includes("/contents/")) {
      const location = path.split("/contents/")[1].split("?")[0];
      const name = location.split("/").pop() ?? "";
      return ok(
        file(
          location,
          location.startsWith(".github/extension/") ?
            await readTemplate(name)
          : generated[name]
        )
      );
    }
    if (path === `/repos/${target.repo}`)
      return ok({ id: 5, full_name: target.repo, default_branch: "main" });
    if (path === "/user") return ok({ id: 17, login });
    if (path.includes("/releases?")) return ok([]);
    if (path.includes("/deployments?"))
      return ok([{ id: 42, environment: target.environment }]);
    if (path.includes("/git/ref/heads/"))
      return ok({ object: { sha, type: "commit" } });
    if (path.endsWith(`/actions/workflows/${workflowFile}`))
      return ok({ id: 21, state: "active", path: workflowPath });
    if (path.endsWith("/actions/runs/7")) return ok(failedRun);
    if (path.includes("/artifacts?"))
      return {
        code: 0,
        stdout:
          "HTTP/2 200\n\n" +
          JSON.stringify({
            artifacts: [
              { name: "rad-delete-result", id: 9, workflow_run: { id: 7 } }
            ]
          }),
        stderr: ""
      };
    if (path.includes("/runs?"))
      return ok([
        {
          workflow_runs: [
            {
              id: 8,
              display_title:
                "Radius - Delete dev [radius:v1 app=todo] dep-fixture"
            }
          ]
        }
      ]);
    throw new Error(`Unexpected GitHub command: ${args.join(" ")}`);
  });
  const executor = successfulSelectedGhExecutor({ run });
  const ports: Ports = {
    recovery: createTestMutationClaims().applicationDeleteRecovery,
    createExecutor: async () => executor,
    isShuttingDown: () => false,
    readDeleteLogin: async () => login,
    onExecutionShutdown: (listener) => {
      stop = listener;
      return unsubscribe;
    },
    resolveDeploymentWith: () => async () => row,
    awsEnabled,
    now: () => 1800000000000,
    id: () => "fixture",
    sleep: async () => {}
  };
  await test({
    ports,
    run,
    executor,
    stop: () => stop(),
    unsubscribe,
    workflows: generated
  });
}
