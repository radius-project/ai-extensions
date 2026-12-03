import { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDeploymentAdmissionStore,
  deploymentAdmissionRunTitle
} from "@radius-project/adapter-shared";
import { describe, expect, it, vi } from "vitest";
import * as gh from "../gh.js";
import { createProductionDeploymentRuntime } from "./production-deployment.js";

const workflows = ["delete-application.yml", "run-rad-commands.yml"];

describe("Canvas deployment host composition", () => {
  it("constructs independent owners without opening a panel or issuing commands", async () => {
    const first = createProductionDeploymentRuntime({ awsEnabled: false });
    const second = createProductionDeploymentRuntime({ awsEnabled: false });
    try {
      expect(first.owner).not.toBe(second.owner);
      first.setDeployRepairHandoff(vi.fn());
      first.setDeployFailureNotice(vi.fn());
      first.setDeployRepairHandoff(null);
      first.setDeployFailureNotice(null);
      expect(await first.start({})).toMatchObject({ ok: false, status: 400 });
      expect(first.owner.hasActiveWork()).toBe(false);
      expect(second.owner.hasActiveWork()).toBe(false);
    } finally {
      expect(await first.owner.shutdown(0)).toEqual({
        complete: true,
        pending: []
      });
      expect(await second.owner.shutdown(0)).toEqual({
        complete: true,
        pending: []
      });
    }
  });

  it.each(workflows)("waits on %s after restart", async (workflow) => {
    const root = await mkdtemp(join(tmpdir(), "radius-delete-runtime-"));
    const store = createDeploymentAdmissionStore(root);
    const repo = "octo/app";
    const key = { host: "github.com", repositoryId: 7, environment: "dev" };
    const record = {
      workflow,
      correlation: "dep-fixture",
      account: "confirmed-user",
      application: "app",
      environment: "dev",
      ...(workflow === "delete-application.yml" ?
        { deploymentId: "41", approvedRunId: 17 }
      : {}),
      startedAt: 1800000000000
    };
    const title = deploymentAdmissionRunTitle(record.workflow, record);
    let terminal = false;
    let allowRepositoryRead = false;
    const execute = vi
      .spyOn(gh, "cliExec")
      .mockImplementation((command, args, _options, callback) => {
        expect(command).toBe("gh");
        if (args[1] === `/repos/${repo}`) {
          if (allowRepositoryRead)
            callback(
              null,
              JSON.stringify({
                id: 7,
                full_name: repo,
                default_branch: "main"
              }),
              ""
            );
          else
            callback(
              Object.assign(new Error("Unavailable"), { code: 1 }),
              "",
              ""
            );
        } else if (
          terminal &&
          args[1]?.includes(`/repos/${repo}/environments/dev/variables`)
        ) {
          callback(null, "", "");
        } else if (
          terminal &&
          args[1]?.startsWith(`/repos/${repo}/deployments?`)
        ) {
          callback(
            Object.assign(new Error("Fixture stopped before deploy"), {
              code: 1
            }),
            "",
            ""
          );
        } else {
          throw new Error(`Unexpected command: ${args.join(" ")}`);
        }
        return new ChildProcess();
      });
    const run: gh.SelectedGhExecutor["run"] = async ([method, path]) => {
      expect(method).toBe("api");
      let payload: unknown;
      if (
        path?.startsWith(
          `/repos/${repo}/actions/workflows/${record.workflow}/runs?`
        )
      ) {
        payload = [
          { total_count: 1, workflow_runs: [{ id: 42, display_title: title }] }
        ];
      } else if (path === `/repos/${repo}/actions/runs/42`) {
        payload = { run_attempt: 1 };
      } else if (path === `/repos/${repo}/actions/runs/42/attempts/1`) {
        payload = {
          id: 42,
          repository: { id: 7, full_name: repo },
          run_attempt: 1,
          event: "workflow_dispatch",
          path: `.github/workflows/${record.workflow}`,
          display_title: title,
          status: terminal ? "completed" : "in_progress",
          conclusion: terminal ? "success" : null
        };
      } else {
        throw new Error(`Unexpected account-scoped read: ${path}`);
      }
      return { code: 0, stdout: JSON.stringify(payload), stderr: "" };
    };
    const executor: gh.SelectedGhExecutor = {
      login: record.account,
      credentialSource: "injected",
      scopes: [],
      requiresKeyringSwitch: false,
      run,
      runOrThrow: (args) => run(args),
      verifyIdentity: async () => {},
      packageCredentials: () => {
        throw new Error("Unexpected package access");
      },
      redact: (message) => message,
      errorMessage: String
    };
    const selected = vi
      .spyOn(gh, "createSelectedGhExecutor")
      .mockResolvedValue(executor);
    const runtime = createProductionDeploymentRuntime({
      awsEnabled: false,
      deleteAdmissionStore: createDeploymentAdmissionStore(root)
    });
    const input = { repo, environment: key.environment, branch: "main" };
    try {
      const admission = await store.acquire(key, record);
      if (!admission) throw new Error("Missing test admission.");
      await store.arm(key, admission.nonce, "reserved", "issued");
      const issued = { ...admission, phase: "issued" };
      expect(await runtime.start(input)).toMatchObject({
        ok: false,
        status: 503,
        error: expect.stringContaining("Could not verify the repository")
      });
      expect(selected).not.toHaveBeenCalled();

      allowRepositoryRead = true;
      const wrongAccountRun = vi.fn(run);
      selected.mockResolvedValueOnce({
        ...executor,
        login: "different-user",
        run: wrongAccountRun
      });
      expect(await runtime.start(input)).toMatchObject({
        ok: false,
        status: 503,
        error: expect.stringContaining(
          `awaiting verification for @${record.account}`
        )
      });
      expect(wrongAccountRun).not.toHaveBeenCalled();
      expect(await store.read(key)).toEqual(issued);

      expect(await runtime.start(input)).toMatchObject({
        ok: false,
        status: 503,
        error: expect.stringContaining("verified terminal outcome")
      });
      expect(await store.read(key)).toEqual(issued);
      expect(selected).toHaveBeenCalledWith(record.account);

      terminal = true;
      expect(await runtime.start(input)).toMatchObject({
        ok: false,
        status: 503,
        error: expect.stringContaining("Fixture stopped before deploy")
      });
      expect(await store.read(key)).toBeNull();
      expect(await runtime.start(input)).toMatchObject({
        ok: false,
        status: 503,
        error: expect.stringContaining("Fixture stopped before deploy")
      });
      expect(selected).toHaveBeenCalledTimes(3);
    } finally {
      await runtime.owner.shutdown(0);
      execute.mockRestore();
      selected.mockRestore();
      await rm(root, { force: true, recursive: true });
    }
  });
});
