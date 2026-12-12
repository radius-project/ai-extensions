import { describe, expect, it, vi } from "vitest";
import type { SelectedGhExecutor } from "../../gh.js";
import { createApplicationDeleteBinding } from "./application-delete-binding.js";
import {
  approved,
  failedRun,
  file,
  fixture,
  login,
  missing,
  ok,
  proof,
  readTemplate,
  row,
  target,
  workflowFile
} from "../../../test/support/server/application-delete-fixture.js";

const confirmed = {
  deploymentId: approved.deploymentId,
  runUrl: approved.runUrl,
  runAttempt: approved.runAttempt,
  provider: approved.provider
};
// The listing restored an older row past run 7, which failed before changing
// anything, so the delete confirms run 5's row and names record 42.
const restored = {
  ...row,
  status: "success",
  deploymentId: "40",
  runUrl: `https://github.com/${target.repo}/actions/runs/5`,
  preflightFailure: { workflow: "deploy" as const, runUrl: approved.runUrl },
  deleteAnchor: {
    deploymentId: approved.deploymentId,
    runUrl: approved.runUrl,
    runAttempt: approved.runAttempt
  }
};
const restoredConfirmation = {
  deploymentId: restored.deploymentId,
  runUrl: restored.runUrl,
  runAttempt: 1,
  provider: approved.provider
};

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
    [
      "the run's own result",
      undefined,
      "The delete run did not record a successful forced delete."
    ],
    [
      "a run that is not this repo's delete",
      { ...failedRun, path: ".github/workflows/other.yml" },
      "does not come from a Radius application delete run"
    ]
  ])(
    "reads a forced delete's result from %s through the selected executor",
    async (_case, run, detail) => {
      await fixture(async ({ ports, run: gh, unsubscribe }) => {
        if (run) gh.mockResolvedValueOnce(ok(run));
        const selected = await createApplicationDeleteBinding(ports)(login);

        await expect(
          selected.readForcedResult({
            repo: target.repo,
            application: target.application,
            runUrl: approved.runUrl
          })
        ).resolves.toEqual({
          state: "unknown",
          detail: expect.stringContaining(detail)
        });
        expect(
          gh.mock.calls.some(([args]) =>
            args.includes(`/repos/${target.repo}/actions/runs/7`)
          )
        ).toBe(true);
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
            force,
            confirmed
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
    "keeps the confirmed deployment and executor for %s dispatch",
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
            force,
            confirmed
          )
        ).resolves.toMatchObject(
          scenario === "uncertain" ?
            { kind: "uncertain" }
          : { kind: "accepted", runId: 8 }
        );
        expect(post).toHaveBeenCalledOnce();
        expect(resolve).toHaveBeenCalledOnce();
      });
    }
  );

  it("dispatches the newest record for a row restored past a run that changed nothing", async () => {
    await fixture(async ({ ports, run }) => {
      const resolve = vi.fn(async () => restored);
      ports.resolveDeploymentWith = () => resolve;
      const original = run.getMockImplementation();
      if (!original) throw new Error("Missing GitHub fixture");
      const post = vi.fn(
        async (options: Parameters<SelectedGhExecutor["run"]>[1]) => {
          expect(JSON.parse(options?.stdin ?? "").inputs).toMatchObject({
            approved_deployment_id: "42",
            approved_run_id: "7",
            approved_run_attempt: "1"
          });
          return {
            code: 0,
            stderr: "",
            stdout: 'HTTP/2 200\n\n{"workflow_run_id":8}'
          };
        }
      );
      run.mockImplementation(async (...args) =>
        args[0].includes("POST") ? post(args[1]) : original(...args)
      );
      const selected = await createApplicationDeleteBinding(ports)(login);
      await expect(
        selected.execute(target, approved, false, restoredConfirmation)
      ).resolves.toMatchObject({ kind: "accepted", runId: 8 });
      expect(post).toHaveBeenCalledOnce();
      expect(resolve).toHaveBeenCalledOnce();
    });
  });

  it.each([
    ["a newer record", { deploymentId: "43" }],
    [
      "another run",
      { runUrl: `https://github.com/${target.repo}/actions/runs/9` }
    ],
    ["another attempt", { runAttempt: 2 }]
  ])(
    "refuses a restored row whose anchor moved to %s before dispatch",
    async (_name, moved) => {
      await fixture(async ({ ports, run }) => {
        ports.resolveDeploymentWith = () => async () => ({
          ...restored,
          deleteAnchor: { ...restored.deleteAnchor, ...moved }
        });
        const selected = await createApplicationDeleteBinding(ports)(login);
        await expect(
          selected.execute(target, approved, false, restoredConfirmation)
        ).rejects.toThrow("deployment or force evidence changed");
        expect(run.mock.calls.some(([args]) => args.includes("POST"))).toBe(
          false
        );
      });
    }
  );
});
