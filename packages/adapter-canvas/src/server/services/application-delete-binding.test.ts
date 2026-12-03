import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeploymentAdmissionStore } from "@radius-project/adapter-shared";
import { describe, expect, it, vi } from "vitest";
import { successfulSelectedGhExecutor } from "../../../test/support/server/selected-gh.js";
import type { SelectedGhExecutor } from "../../gh.js";
import { generateDeleteWorkflow } from "../../infra.js";
import { createApplicationDeleteBinding } from "./application-delete-binding.js";
import type { DeploymentRow } from "./deployment-resolver.js";

type Ports = Parameters<typeof createApplicationDeleteBinding>[0];
const target = { repo: "octo/todo", environment: "dev", application: "todo" };
const login = "octocat";
const runUrl = `https://github.com/${target.repo}/actions/runs/7`;
const approved = {
  deploymentId: "42",
  runId: 7,
  runAttempt: 1,
  runUrl,
  provider: "azure"
};
const key = { host: "github.com", repositoryId: 5, environment: "dev" };
const sha = "a".repeat(40);
const workflowFile = "delete-application.yml";
const workflowPath = `.github/workflows/${workflowFile}`;
const row: DeploymentRow = {
  app: target.application,
  identity: { state: "known", application: target.application },
  environment: target.environment,
  provider: approved.provider,
  status: "deployed",
  deploymentId: approved.deploymentId,
  runAttempt: approved.runAttempt,
  runUrl
};
const failedRun = {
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
const proof = {
  artifactId: 9,
  digest: createHash("sha256").update(artifactBody).digest("hex")
};
const readTemplate = (name: string) =>
  readFile(
    new URL(`../../../../../.github/extension/${name}`, import.meta.url),
    "utf8"
  );
const file = (path: string, content: string) => ({
  path,
  sha,
  type: "file",
  size: Buffer.byteLength(content),
  encoding: "base64",
  content: Buffer.from(content).toString("base64")
});
const ok = (payload: unknown) => ({
  code: 0,
  stdout: JSON.stringify(payload),
  stderr: ""
});
const missing = { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };

async function fixture(
  test: (context: {
    ports: Ports;
    run: ReturnType<typeof vi.fn<SelectedGhExecutor["run"]>>;
    executor: SelectedGhExecutor;
    stop: () => void;
    unsubscribe: ReturnType<typeof vi.fn>;
  }) => Promise<void>
) {
  const generated = await generateDeleteWorkflow(
    target.environment,
    { fetchTemplate: readTemplate },
    sha
  );
  const root = await mkdtemp(join(tmpdir(), "radius-delete-binding-"));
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
    createExecutor: async () => executor,
    isShuttingDown: () => false,
    readDeleteLogin: async () => login,
    onExecutionShutdown: (listener) => {
      stop = listener;
      return unsubscribe;
    },
    resolveDeploymentWith: () => async () => row,
    store: createDeploymentAdmissionStore(root),
    selectReconciliationExecutor: async () => {
      throw new Error("Unexpected reconciliation");
    },
    awsEnabled: false,
    now: () => 1800000000000,
    id: () => "fixture",
    sleep: async () => {}
  };
  try {
    await test({ ports, run, executor, stop: () => stop(), unsubscribe });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

describe("selected application delete binding", () => {
  it.each([
    ["shutdown", "runtime has shut down"],
    ["empty", "account changed"],
    ["changed", "account changed"],
    ["executor drift", "could not be verified"],
    ["identity refused", "identity refused"]
  ])(
    "rejects binding on %s without observing GitHub",
    async (scenario, diagnostic) => {
      await fixture(async ({ ports, run, executor }) => {
        if (scenario === "shutdown") ports.isShuttingDown = () => true;
        if (scenario === "changed") ports.readDeleteLogin = async () => "other";
        if (scenario === "executor drift")
          ports.createExecutor = async () => ({ ...executor, login: "other" });
        if (scenario === "identity refused")
          executor.verifyIdentity = async () => {
            throw new Error("identity refused");
          };
        await expect(
          createApplicationDeleteBinding(ports)(
            scenario === "empty" ? "" : login
          )
        ).rejects.toThrow(diagnostic);
        expect(run).not.toHaveBeenCalled();
      });
    }
  );

  it.each([
    "success",
    "nonzero",
    "rejection",
    "different command",
    "late shutdown"
  ])("keeps observation on the selected executor: %s", async (scenario) => {
    await fixture(async ({ ports, run, executor }) => {
      let shuttingDown = false;
      ports.isShuttingDown = () => shuttingDown;
      executor.errorMessage = () => "redacted diagnostic";
      const redact = executor.redact;
      ports.resolveDeploymentWith =
        (execute, redactDiagnostic) => async (repo, env, app) => {
          expect([repo, env, app]).toEqual([
            target.repo,
            target.environment,
            target.application
          ]);
          expect(redactDiagnostic).toBe(redact);
          await new Promise<void>((resolve, reject) => {
            execute(
              scenario === "different command" ? "rad" : "gh",
              ["fixture"],
              { timeout: 1000 },
              (error, stdout, stderr) => {
                if (error) return reject(new Error(error.message));
                expect([stdout, stderr]).toEqual(["fixture output", ""]);
                resolve();
              }
            );
          });
          return row;
        };
      if (scenario === "success")
        run.mockResolvedValueOnce({
          code: 0,
          stdout: "fixture output",
          stderr: ""
        });
      if (scenario === "nonzero")
        run.mockResolvedValueOnce({ code: 9, stdout: "", stderr: "refused" });
      if (scenario === "rejection")
        run.mockRejectedValueOnce(new Error("private diagnostic"));
      // The real selected executor rejects asynchronously when beforeExecute throws.
      const selectedRun = executor.run;
      executor.run = async (...args) => selectedRun(...args);
      const selected = await createApplicationDeleteBinding(ports)(login);
      shuttingDown = scenario === "late shutdown";
      const result = selected.resolveDeployment(target);
      if (scenario === "success") await expect(result).resolves.toEqual(row);
      else
        await expect(result).rejects.toThrow(
          scenario === "nonzero" ? "refused"
          : scenario === "different command" ? "only uses GitHub"
          : "redacted diagnostic"
        );
      expect(run).toHaveBeenCalledTimes(
        ["different command", "late shutdown"].includes(scenario) ? 0 : 1
      );
    });
  });

  it.each(["clear", "conflict", "shutdown", "failed run"])(
    "always unsubscribes its observation scope: %s",
    async (scenario) => {
      await fixture(async ({ ports, run, stop, unsubscribe }) => {
        if (scenario === "shutdown")
          run.mockImplementationOnce(async () => {
            stop();
            return ok(failedRun);
          });
        if (scenario === "failed run")
          run.mockResolvedValueOnce(ok({ ...failedRun, run_attempt: 2 }));
        const selected = await createApplicationDeleteBinding(ports)(login);
        const result = await selected.probeConflict(
          target,
          scenario === "clear" ? undefined : approved
        );
        expect(result).toMatchObject(
          scenario === "clear" ? { state: "clear" }
          : scenario === "conflict" ? { state: "conflict", forceProof: proof }
          : { state: "unknown" }
        );
        if (scenario === "shutdown") expect(run).toHaveBeenCalledOnce();
        expect(unsubscribe).toHaveBeenCalledOnce();
      });
    }
  );

  it.each([
    "missing template",
    "old dispatcher",
    "old provider",
    "login",
    "refused",
    "provider",
    "artifact",
    "digest"
  ])(
    "stops before dispatch when approval is no longer valid: %s",
    async (scenario) => {
      await fixture(async ({ ports, run }) => {
        let display = login;
        ports.readDeleteLogin = async () => display;
        ports.resolveDeploymentWith = () => async () =>
          scenario === "refused" ? null
          : scenario === "provider" ? { ...row, provider: "aws" }
          : { ...row, status: "delete-failed" };
        const original = run.getMockImplementation();
        if (!original) throw new Error("Missing GitHub fixture");
        run.mockImplementation(async (...args) => {
          const path = args[0][1];
          if (path.includes("/contents/.github/extension/")) {
            const filename = path.split("?")[0].split("/").pop();
            if (filename === workflowFile && scenario === "missing template")
              return missing;
            if (
              (filename === workflowFile && scenario === "old dispatcher") ||
              (filename === "delete-azure.yml" && scenario === "old provider")
            )
              return ok(
                file(
                  `.github/extension/${filename}`,
                  (await readTemplate(filename ?? "")).replaceAll(
                    filename === workflowFile ?
                      "approved_force_proof:"
                    : "approved-force-proof:",
                    "older-proof:"
                  )
                )
              );
          }
          return original(...args);
        });
        const selected = await createApplicationDeleteBinding(ports)(login);
        if (scenario === "login") display = "different";
        const force = scenario === "artifact" || scenario === "digest";
        const forceProof = {
          artifactId: scenario === "artifact" ? 10 : proof.artifactId,
          digest: scenario === "digest" ? "b".repeat(64) : proof.digest
        };
        await expect(
          selected.execute(
            target,
            { ...approved, ...(force ? { forceProof } : {}) },
            force
          )
        ).rejects.toThrow(
          scenario === "missing template" ? "template is unavailable"
          : scenario.startsWith("old") ? "does not support guarded"
          : scenario === "login" ? "account changed"
          : "deployment or force evidence changed"
        );
        expect(run.mock.calls.some(([args]) => args.includes("POST"))).toBe(
          false
        );
        expect(await ports.store.read(key)).toBeNull();
      });
    }
  );

  it("uses the bound repository and computed workflow title for exact discovery", async () => {
    await fixture(async ({ ports, run }) => {
      const selected = await createApplicationDeleteBinding(ports)(login);
      await expect(
        selected.discover(target, "dep-fixture", ports.now())
      ).resolves.toBe(8);
      expect(run.mock.calls[0][0][1]).toContain(
        `/repos/${target.repo}/actions/workflows/${workflowFile}/runs?`
      );
    });
  });

  it.each(["ordinary", "force", "uncertain"] as const)(
    "keeps the approved account and durable record for %s dispatch",
    async (scenario) => {
      await fixture(async ({ ports, run }) => {
        const force = scenario === "force";
        const resolve = vi.fn(async () =>
          force ? { ...row, status: "delete-failed" } : row
        );
        ports.resolveDeploymentWith = () => resolve;
        const original = run.getMockImplementation();
        if (!original) throw new Error("Missing GitHub fixture");
        const post = vi.fn(
          async (options: Parameters<SelectedGhExecutor["run"]>[1]) => {
            expect((await ports.store.read(key))?.record).toMatchObject({
              account: login,
              approvedRunId: 7,
              deploymentId: "42"
            });
            const dispatch = JSON.parse(options?.stdin ?? "");
            expect(dispatch.inputs).toMatchObject({
              approved_deployment_id: "42",
              approved_run_id: "7",
              approved_run_attempt: "1",
              force
            });
            if (force)
              expect(dispatch.inputs.approved_force_proof).toBe(
                `${proof.artifactId}:${proof.digest}`
              );
            else
              expect(dispatch.inputs).not.toHaveProperty(
                "approved_force_proof"
              );
            return {
              code: 0,
              stderr: "",
              stdout:
                scenario === "uncertain" ? "" : (
                  'HTTP/2 200\n\n{"workflow_run_id":8}'
                )
            };
          }
        );
        run.mockImplementation(async (...args) =>
          args[0].includes("POST") ? post(args[1]) : original(...args)
        );
        const selected = await createApplicationDeleteBinding(ports)(login);
        await expect(
          selected.execute(
            target,
            { ...approved, ...(force ? { forceProof: proof } : {}) },
            force
          )
        ).resolves.toMatchObject(
          scenario === "uncertain" ?
            { kind: "uncertain" }
          : { kind: "accepted", runId: 8 }
        );
        expect(post).toHaveBeenCalledOnce();
        expect(resolve).toHaveBeenCalledOnce();
        expect((await ports.store.read(key))?.record.account).toBe(login);
      });
    }
  );
});
