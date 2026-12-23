import { afterEach, describe, expect, it, vi } from "vitest";
import {
  successfulSelectedGhExecutor,
  repositoryHistory
} from "../../test/support/server/selected-gh.js";
import { createOperation, operations, requestStop } from "../operations.js";
import { createGitHubAccountCoordinator } from "../server/services/github-account-coordinator.js";
import type { SetupServices } from "../server/services/setup-outcome.js";
import { createEnvironmentAccountContext } from "./environment-account-context.js";
import { createEnvironmentExecutionOwner } from "./environment-execution-owner.js";
import {
  createEnvironmentOperationExecution,
  type EnvironmentOperationExecutionDependencies
} from "./environment-operation-execution.js";

async function unavailable(): Promise<never> {
  throw new Error("Unexpected external operation");
}

function operation(id = "op") {
  const op = createOperation({
    operationId: id,
    repo: "fixture/app",
    environment: "dev",
    provider: "azure"
  });
  operations.put(op);
  return op;
}

function executionDependencies(
  executionOwner = createEnvironmentExecutionOwner()
): EnvironmentOperationExecutionDependencies {
  return {
    awsEnabled: false,
    awsEnvironmentAccess: {
      setup: unavailable,
      release: unavailable,
      rollback: unavailable
    },
    executionOwner,
    scope: executionOwner.attachRuntime(),
    accountContext: createEnvironmentAccountContext("runtime", {
      createReadOnlyExecutor: unavailable,
      withSelectedAccount: unavailable
    }),
    verificationStatus: unavailable,
    admitRecoveryRollback: unavailable,
    invalidateEnvironmentListing: () => {},
    setupServices: {
      authorizeAzure: unavailable,
      configureEnvironment: unavailable
    }
  };
}

function settled(scope: EnvironmentOperationExecutionDependencies["scope"]) {
  return new Promise<void>((resolve) => {
    const stop = scope.onTasksSettled(() => {
      stop();
      resolve();
    });
  });
}

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(() => {
  operations.clear();
  vi.restoreAllMocks();
});

describe("environment operation execution", () => {
  it.each([
    "accountContext",
    "awsEnabled",
    "awsEnvironmentAccess",
    "verificationStatus",
    "invalidateEnvironmentListing"
  ] as const)("requires the explicit %s dependency", (name) => {
    const dependencies = executionDependencies();
    Reflect.deleteProperty(dependencies, name);
    expect(() => createEnvironmentOperationExecution(dependencies)).toThrow(
      `Missing request coordinator dependency: ${name}`
    );
  });

  it.each([
    { deleteResult: { code: 0, stdout: "", stderr: "" }, warning: null },
    {
      deleteResult: { code: 1, stdout: "", stderr: "HTTP 403" },
      warning: "HTTP 403"
    },
    {
      deleteResult: {
        code: 1,
        stdout: "The environment is protected",
        stderr: ""
      },
      warning: "The environment is protected"
    },
    {
      deleteResult: { code: 1, stdout: "", stderr: "" },
      warning: "GitHub API request failed."
    }
  ])(
    "invalidates the listing only after checkpoint rollback confirms deletion (warning=$warning)",
    async ({ deleteResult, warning }) => {
      const owner = createEnvironmentExecutionOwner();
      const scope = owner.attachRuntime();
      const op = operation("op_checkpoint_cleanup");
      op.context.githubLogin = "saved-account";
      op.request = { azure: {}, environment: {} };
      const effects: string[] = [];
      const envPath = "/repos/fixture/app/environments/dev";
      const run = vi.fn(async (args: string[]) => {
        if (args.join(" ") === "api user")
          return { code: 0, stdout: '{"login":"saved-account"}', stderr: "" };
        if (
          args.join(" ") === "api repos/fixture/app" ||
          args.join(" ") === "api /repos/fixture/app"
        )
          return {
            code: 0,
            stdout: '{"permissions":{"admin":true}}',
            stderr: ""
          };
        if (args.join(" ") === "api repos/fixture/app/commits?per_page=1")
          return repositoryHistory();
        if (!args.includes(envPath))
          throw new Error(`Unexpected command: ${args.join(" ")}`);
        if (args.includes("PUT")) {
          effects.push("create");
          return {
            code: 0,
            stdout: JSON.stringify({
              name: "dev",
              id: 17,
              created_at: new Date().toISOString()
            }),
            stderr: ""
          };
        }
        if (args.includes("DELETE")) {
          effects.push("delete");
          return deleteResult;
        }
        return (
            effects.includes("create") &&
              (!effects.includes("delete") || deleteResult.code !== 0)
          ) ?
            { code: 0, stdout: '{"name":"dev","id":17}', stderr: "" }
          : { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
      });
      const executor = successfulSelectedGhExecutor({
        login: "saved-account",
        requiresKeyringSwitch: false,
        run
      });
      const accountContext = createEnvironmentAccountContext(
        "runtime",
        createGitHubAccountCoordinator({
          createExecutor: async () => executor,
          getActiveKeyringLogin: async () => executor.login,
          switchKeyringAccount: unavailable,
          resetIdentityCache: () => {}
        })
      );
      vi.spyOn(operations, "persist").mockImplementation(async () => {
        if (
          op.setupArtifacts.githubEnvironment.state === "created" &&
          !effects.includes("checkpoint failed")
        ) {
          effects.push("checkpoint failed");
          throw new Error(
            "Operation store could not save environment resolution"
          );
        }
      });
      const execution = createEnvironmentOperationExecution({
        awsEnabled: false,
        awsEnvironmentAccess: {
          setup: unavailable,
          release: unavailable,
          rollback: unavailable
        },
        executionOwner: owner,
        scope,
        accountContext,
        setupServices: {
          authorizeAzure: unavailable,
          configureEnvironment: unavailable
        },
        verificationStatus: unavailable,
        admitRecoveryRollback: unavailable,
        invalidateEnvironmentListing: (repo) =>
          effects.push(`invalidate ${repo}`)
      });
      try {
        expect(execution.scheduleEnvironmentOperation(op)).toBe(true);
        await new Promise<void>((resolve) => {
          const stop = scope.onTasksSettled(() => {
            stop();
            resolve();
          });
        });
        expect(op.failure?.code, JSON.stringify(op.failure)).toBe(
          "operation-persistence-failed"
        );
        expect(effects).toEqual([
          "create",
          "checkpoint failed",
          "delete",
          ...(warning ? [] : ["invalidate fixture/app"])
        ]);
        expect(op.setupArtifacts.githubEnvironment.state).toBe(
          warning ? "created" : "deleted"
        );
        if (warning) {
          expect(op.state).toBe("failed_partial");
          expect(op.setupArtifacts.cleanup).toMatchObject({
            state: "succeeded_with_warnings",
            results: [
              expect.objectContaining({
                artifactType: "github_environment",
                outcome: "warning",
                detail: expect.stringContaining(warning)
              })
            ]
          });
        }
      } finally {
        owner.shutdown();
      }
    }
  );

  it("cannot execute environment deletion through panel-free setup construction", async () => {
    const owner = createEnvironmentExecutionOwner();
    const scope = owner.attachRuntime();
    const op = operation();
    op.kind = "delete";
    const persist = vi
      .spyOn(operations, "persist")
      .mockResolvedValue(undefined);
    const account = createEnvironmentAccountContext("runtime", {
      createReadOnlyExecutor: unavailable,
      withSelectedAccount: unavailable
    });
    const execution = createEnvironmentOperationExecution({
      awsEnabled: false,
      awsEnvironmentAccess: {
        setup: unavailable,
        release: unavailable,
        rollback: unavailable
      },
      executionOwner: owner,
      scope,
      accountContext: account,
      setupServices: {
        authorizeAzure: unavailable,
        configureEnvironment: unavailable
      },
      verificationStatus: unavailable,
      admitRecoveryRollback: unavailable,
      invalidateEnvironmentListing: () => {}
    });
    expect(persist).not.toHaveBeenCalled();
    execution.scheduleEnvironmentOperation(op);
    await new Promise<void>((resolve) => {
      const stop = scope.onTasksSettled(() => {
        stop();
        resolve();
      });
    });
    expect(op.failure).toMatchObject({
      code: "server-owned-task-failed",
      message: "Environment deletion requires the server-ready deletion runner."
    });
    expect(persist).toHaveBeenCalledOnce();
    expect(scope.hasActiveTasks()).toBe(false);
  });

  it.each(["authorizeAzure", "configureEnvironment"] as const)(
    "requires the explicit %s service at construction",
    (name) => {
      const services: SetupServices = {
        authorizeAzure: unavailable,
        configureEnvironment: unavailable
      };
      Reflect.deleteProperty(services, name);
      expect(() =>
        createEnvironmentOperationExecution({
          ...executionDependencies(),
          setupServices: services
        })
      ).toThrow(
        `Missing request coordinator dependency: setupServices.${name}`
      );
    }
  );

  it.each(["before", "during"] as const)(
    "refuses setup after shutdown %s a direct Azure invocation",
    async (when) => {
      vi.spyOn(operations, "persist").mockResolvedValue(undefined);
      const owner = createEnvironmentExecutionOwner();
      const op = operation();
      op.context.githubLogin = "saved-account";
      op.request = { needsAzureCredentials: true, azure: {}, environment: {} };
      const run = vi.fn(async (args: string[]) => {
        const command = args.join(" ");
        if (command === "api user")
          return { code: 0, stdout: '{"login":"saved-account"}', stderr: "" };
        if (
          command === "api repos/fixture/app" ||
          command === "api /repos/fixture/app"
        )
          return {
            code: 0,
            stdout: '{"full_name":"fixture/app","permissions":{"admin":true}}',
            stderr: ""
          };
        if (command === "api repos/fixture/app/commits?per_page=1")
          return repositoryHistory();
        if (command === "api /repos/fixture/app/environments/dev") {
          if (when === "before") owner.shutdown();
          return { code: 0, stdout: '{"name":"dev","id":17}', stderr: "" };
        }
        throw new Error(`Unexpected command: ${command}`);
      });
      const executor = successfulSelectedGhExecutor({
        login: "saved-account",
        requiresKeyringSwitch: false,
        run
      });
      const context = createEnvironmentAccountContext(
        "runtime",
        createGitHubAccountCoordinator({
          createExecutor: async () => executor,
          getActiveKeyringLogin: async () => "original",
          switchKeyringAccount: unavailable,
          resetIdentityCache: () => {}
        })
      );
      const entered = deferred();
      const gate = deferred();
      const authorizeAzure = vi.fn<SetupServices["authorizeAzure"]>(
        async () => {
          entered.resolve();
          await gate.promise;
          return {
            kind: "completed",
            status: 200,
            body: { clientId: "completed-group" }
          };
        }
      );
      const configureEnvironment = vi.fn(unavailable);
      const dependencies = executionDependencies(owner);
      const handler = createEnvironmentOperationExecution({
        ...dependencies,
        accountContext: context,
        setupServices: { authorizeAzure, configureEnvironment }
      });
      const done = settled(dependencies.scope);
      handler.scheduleEnvironmentOperation(op);
      try {
        if (when === "during") {
          await Promise.race([entered.promise, done]);
          expect(op.failure, JSON.stringify(run.mock.calls)).toBeNull();
          expect(authorizeAzure).toHaveBeenCalledOnce();
          owner.shutdown();
          expect(context.getExecutor(op.operationId)).toBe(executor);
        }
      } finally {
        gate.resolve();
        await done;
      }
      expect(authorizeAzure).toHaveBeenCalledTimes(when === "before" ? 0 : 1);
      expect(configureEnvironment).not.toHaveBeenCalled();
      expect(op.state).not.toBe("succeeded");
      expect(op.failure, JSON.stringify(run.mock.calls)).toBeNull();
      expect(op.endedAt).toBeNull();
      expect(context.getExecutor(op.operationId)).toBeUndefined();
      expect(run.mock.calls.every(([args]) => !args.includes("--method"))).toBe(
        true
      );
    }
  );

  it("leases setup under the runtime key and saved account before honoring a stop", async () => {
    const owner = createEnvironmentExecutionOwner();
    const op = operation();
    op.context.githubLogin = "saved-account";
    op.request = { github: { login: "new-panel-account" } };
    requestStop(op);
    const executor = successfulSelectedGhExecutor({
      login: "saved-account",
      requiresKeyringSwitch: false
    });
    const accountCoordinator = createGitHubAccountCoordinator({
      createExecutor: async (login) => {
        expect(login).toBe("saved-account");
        return executor;
      },
      getActiveKeyringLogin: async () => "original",
      switchKeyringAccount: unavailable,
      resetIdentityCache: () => {}
    });
    const lease = vi.spyOn(accountCoordinator, "withSelectedAccount");
    const context = createEnvironmentAccountContext(
      "runtime",
      accountCoordinator
    );
    const registered = vi.spyOn(context, "registerExecutor");
    const dependencies = executionDependencies(owner);
    const done = settled(dependencies.scope);
    createEnvironmentOperationExecution({
      ...dependencies,
      accountContext: context
    }).scheduleEnvironmentOperation(op);
    await done;
    expect(lease).toHaveBeenCalledExactlyOnceWith(
      "saved-account",
      { ownerKey: "runtime", operationId: op.operationId },
      expect.any(Function),
      30000
    );
    expect(registered).toHaveBeenCalledExactlyOnceWith(
      op.operationId,
      executor
    );
    expect(context.getExecutor(op.operationId)).toBeUndefined();
    expect(op.state).toBe("cancelled");
  });
});
