import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeploymentAdmissionStore } from "@radius-project/adapter-shared";
import { expect, it, vi } from "vitest";
import type { SelectedGhExecutor } from "../../gh.js";
import { createGuardedDeployDispatch } from "./guarded-deploy-dispatch.js";

const repo = "octo/todo";
const environment = "dev";
const workflow = "run-rad-commands.yml";
const key = { host: "github.com", repositoryId: 7, environment };
const base = `/repos/${repo}`;
const inputs = {
  environment,
  application: "todo",
  correlation_id: "dep-test",
  app_file: ".radius/app.bicep",
  rad_commands: '["deploy .radius/app.bicep"]'
};
const request = {
  repo,
  environment,
  workflow,
  branch: "feature",
  inputs,
  startedAt: 1800000000000,
  assertCurrent: () => {}
};

it("refuses a deploy without an acting account before reading or reserving GitHub state", async () => {
  const unexpected = vi.fn(() => {
    throw new Error("Must not use an unverified account");
  });
  const dispatch = createGuardedDeployDispatch(
    {
      read: unexpected,
      acquire: unexpected,
      release: unexpected,
      arm: unexpected,
      owner: {
        bind: unexpected,
        isQuiesced: unexpected,
        cleanQuiesced: unexpected
      }
    },
    { readActingLogin: async () => "", createExecutor: unexpected }
  );
  await expect(dispatch(request)).rejects.toThrow(
    "deployment account could not be verified"
  );
  expect(unexpected).not.toHaveBeenCalled();
});

it.each([
  "accepted",
  "no prior deployment",
  "delete owns reservation",
  "invalid remote history",
  "wrong environment in remote history",
  "active remote deployment",
  "cancelled before send",
  "cancelled before the armed preparation starts",
  "reservation revoked before preparation",
  "reservation revoked before dispatch",
  "secret provisioning failed",
  "secret read-back failed after accepted write",
  "secret write timed out",
  "secret read failed",
  "cancelled during secret provisioning",
  "rate limited",
  "ambiguous gateway response",
  "lost response"
] as const)("guards deploy dispatch when %s", async (scenario) => {
  const root = await mkdtemp(join(tmpdir(), "radius-guarded-deploy-"));
  const store = createDeploymentAdmissionStore(root);
  const otherProcess = createDeploymentAdmissionStore(root);
  let finalReads = 0;
  let sends = 0;
  let secretInvocations = 0;
  let cancelled = false;
  let activeLogin = "requester";
  type Prepare = NonNullable<
    Parameters<ReturnType<typeof createGuardedDeployDispatch>>[0]["prepare"]
  >;
  const prepare = vi.fn<Prepare>(async (writeSecret, readSecret) => {
    expect((await otherProcess.read(key))?.record.correlation).toBe("dep-test");
    const contender = createGuardedDeployDispatch(otherProcess, accounts);
    await expect(contender(request)).rejects.toThrow("already reserved");
    expect(await otherProcess.read(key)).toMatchObject({ phase: "reserved" });
    activeLogin = "other-active-user";
    if (
      (await readSecret(["api", `${base}/environments/dev/secrets`])).code !== 0
    )
      return "Secret listing unavailable";
    await writeSecret(
      ["secret", "set", "RADIUS_DEPLOY_PARAMS"],
      '{"db":"fixture"}'
    );
    if (scenario === "secret provisioning failed")
      return "Secret write refused";
    if (scenario === "secret write timed out") return "Secret write timed out";
    if (
      (await readSecret(["api", `${base}/environments/dev/secrets`])).code !== 0
    )
      return "Secret read-back unavailable";
    return null;
  });
  const run: SelectedGhExecutor["run"] = async (args, options) => {
    let payload: unknown;
    if (args[1] === base) {
      payload = { id: 7, full_name: repo, default_branch: "main" };
    } else if (args[1] === `${base}/deployments?environment=dev&per_page=1`) {
      finalReads++;
      expect((await otherProcess.read(key))?.record.workflow).toBe(workflow);
      expect(
        await otherProcess.acquire(key, {
          account: "requester",
          environment,
          application: "todo",
          workflow: "delete-application.yml",
          startedAt: request.startedAt,
          correlation: "dep-delete",
          deploymentId: "8",
          approvedRunId: 17
        })
      ).toBeNull();
      cancelled = scenario === "cancelled before send";
      payload =
        scenario === "no prior deployment" ? []
        : scenario === "invalid remote history" ? { deployments: [] }
        : [
            {
              id: 8,
              environment:
                scenario === "wrong environment in remote history" ? "other" : (
                  environment
                )
            }
          ];
    } else if (args[1] === `${base}/deployments/8/statuses?per_page=1`) {
      payload = [
        {
          state:
            scenario === "active remote deployment" ? "in_progress" : "success"
        }
      ];
    } else if (args[1] === `${base}/environments/dev/secrets`) {
      options?.beforeExecute?.();
      expect(activeLogin).toBe("other-active-user");
      expect((await store.read(key))?.record.account).toBe("requester");
      return {
        code:
          (
            scenario === "secret read failed" ||
            (scenario === "secret read-back failed after accepted write" &&
              secretInvocations > 0)
          ) ?
            1
          : 0,
        stdout: "",
        stderr: ""
      };
    } else if (args[0] === "secret") {
      options?.beforeExecute?.();
      secretInvocations++;
      expect(activeLogin).toBe("other-active-user");
      expect(await store.read(key)).toMatchObject({
        phase: "preparing",
        record: { account: "requester" }
      });
      expect(options?.stdin).toBe('{"db":"fixture"}');
      if (scenario === "cancelled during secret provisioning")
        throw new Error("Cancelled during preparation");
      return {
        code: scenario === "secret provisioning failed" ? 1 : 0,
        timedOut: scenario === "secret write timed out",
        stdout: "",
        stderr: ""
      };
    } else if (
      args.includes(`${base}/actions/workflows/${workflow}/dispatches`)
    ) {
      options?.beforeExecute?.();
      sends++;
      expect(JSON.parse(options?.stdin ?? "")).toEqual({
        ref: "refs/heads/feature",
        return_run_details: false,
        inputs
      });
      if (scenario === "rate limited")
        return {
          code: 1,
          stdout: "HTTP/2 429 Too Many Requests\r\n\r\n",
          stderr: ""
        };
      if (scenario === "lost response") throw new Error("Connection reset");
      if (scenario === "ambiguous gateway response")
        return {
          code: 1,
          stdout: "HTTP/2 504 Gateway Timeout\r\n\r\n",
          stderr: ""
        };
      return { code: 0, stdout: "HTTP/2 204 No Content\r\n\r\n", stderr: "" };
    } else {
      throw new Error(`Unexpected GitHub request: ${args.join(" ")}`);
    }
    return { code: 0, stdout: JSON.stringify(payload), stderr: "" };
  };
  const executor: SelectedGhExecutor = {
    login: "requester",
    credentialSource: "injected",
    scopes: [],
    requiresKeyringSwitch: false,
    run,
    runOrThrow: (args, _message, options) => run(args, options),
    verifyIdentity: async () => {},
    packageCredentials: () => {
      throw new Error("Unexpected package access");
    },
    redact: (message) => message,
    errorMessage: String
  };
  const accounts = {
    readActingLogin: async () => activeLogin,
    createExecutor: async (login: string) => {
      expect(login).toBe(executor.login);
      return executor;
    }
  };
  const dispatch = createGuardedDeployDispatch(
    {
      ...store,
      arm: async (target, nonce, ...transition) => {
        if (
          (scenario === "reservation revoked before preparation" &&
            transition[1] === "preparing") ||
          (scenario === "reservation revoked before dispatch" &&
            transition[1] === "issued")
        )
          await otherProcess.release(target, nonce, transition[0]);
        const armed = await store.arm(target, nonce, ...transition);
        if (scenario === "cancelled before the armed preparation starts")
          cancelled = armed && transition[1] === "preparing";
        return armed;
      }
    },
    accounts
  );
  try {
    if (scenario === "delete owns reservation") {
      const deleteRecord = await otherProcess.acquire(key, {
        account: "requester",
        environment,
        application: "todo",
        workflow: "delete-application.yml",
        startedAt: request.startedAt,
        correlation: "dep-delete",
        deploymentId: "8",
        approvedRunId: 17
      });
      await expect(dispatch({ ...request, prepare })).rejects.toThrow(
        "already reserved"
      );
      expect(prepare).not.toHaveBeenCalled();
      expect(finalReads).toBe(0);
      expect(sends).toBe(0);
      expect(await store.read(key)).toEqual(deleteRecord);
      return;
    }
    const outcome = dispatch({
      ...request,
      prepare:
        scenario === "reservation revoked before dispatch" ? undefined : (
          prepare
        ),
      assertCurrent: () => {
        if (cancelled) throw new Error("Cancelled");
      }
    });
    if (
      scenario === "active remote deployment" ||
      scenario === "cancelled before send" ||
      scenario === "cancelled before the armed preparation starts" ||
      scenario === "invalid remote history" ||
      scenario === "wrong environment in remote history"
    ) {
      await expect(outcome).rejects.toThrow(
        scenario === "active remote deployment" ?
          "environment deployment is active"
        : (
          scenario === "cancelled before send" ||
          scenario === "cancelled before the armed preparation starts"
        ) ?
          "Cancelled"
        : "Could not verify the current environment deployment"
      );
      expect(prepare).toHaveBeenCalledTimes(
        scenario === "cancelled before the armed preparation starts" ? 1 : 0
      );
      expect(secretInvocations).toBe(0);
      expect(sends).toBe(0);
    } else if (scenario.startsWith("reservation revoked")) {
      await expect(outcome).rejects.toThrow("reservation changed");
      expect(prepare).toHaveBeenCalledTimes(
        scenario === "reservation revoked before preparation" ? 1 : 0
      );
      expect(sends).toBe(0);
    } else if (scenario === "cancelled during secret provisioning") {
      await expect(outcome).rejects.toThrow("Cancelled during preparation");
      expect(sends).toBe(0);
    } else if (
      scenario === "secret provisioning failed" ||
      scenario === "secret read failed" ||
      scenario === "secret read-back failed after accepted write" ||
      scenario === "secret write timed out"
    ) {
      await expect(outcome).resolves.toEqual({
        preDispatchError:
          scenario === "secret read failed" ? "Secret listing unavailable"
          : scenario === "secret read-back failed after accepted write" ?
            "Secret read-back unavailable"
          : scenario === "secret write timed out" ? "Secret write timed out"
          : "Secret write refused"
      });
      expect(prepare).toHaveBeenCalledOnce();
      expect(secretInvocations).toBe(scenario === "secret read failed" ? 0 : 1);
      expect(sends).toBe(0);
    } else {
      const completed = await outcome;
      if ("preDispatchError" in completed)
        throw new Error(completed.preDispatchError);
      const { result } = completed;
      expect(sends).toBe(1);
      if (scenario === "accepted" || scenario === "no prior deployment")
        expect(result.code).toBe(0);
      if (scenario === "rate limited")
        expect(result.stderr).toContain("HTTP 429");
      if (
        scenario === "lost response" ||
        scenario === "ambiguous gateway response"
      )
        expect(result.timedOut).toBe(true);
    }
    expect(finalReads).toBe(1);
    activeLogin = "requester";
    if (
      scenario === "accepted" ||
      scenario === "no prior deployment" ||
      scenario === "ambiguous gateway response" ||
      scenario === "lost response"
    ) {
      const restarted = createGuardedDeployDispatch(otherProcess, accounts);
      await expect(restarted(request)).rejects.toThrow("already reserved");
      expect(sends).toBe(1);
    } else if (
      scenario === "secret provisioning failed" ||
      scenario === "secret write timed out" ||
      scenario === "cancelled during secret provisioning"
    ) {
      expect(await otherProcess.read(key)).toMatchObject({
        phase: "preparing"
      });
      await expect(dispatch(request)).rejects.toThrow("already reserved");
      expect(sends).toBe(0);
    } else {
      expect(await otherProcess.read(key)).toBeNull();
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
