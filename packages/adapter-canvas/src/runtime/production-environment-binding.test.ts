import { afterEach, describe, expect, it, vi } from "vitest";
import {
  successfulSelectedGhExecutor,
  repositoryHistory
} from "../../test/support/server/selected-gh.js";
import {
  createOperation,
  enterStage,
  operations,
  STAGE_AUTHORIZE_IDENTITY,
  STAGE_CONFIGURE_ENVIRONMENT
} from "../operations.js";
import { createGitHubAccountCoordinator } from "../server/services/github-account-coordinator.js";
import { createEnvironmentAccountContext } from "./environment-account-context.js";
import { createEnvironmentExecutionOwner } from "./environment-execution-owner.js";
import {
  createProductionEnvironmentBinding,
  type ProductionEnvironmentBindingOptions
} from "./production-environment-binding.js";
import { createProductionGitHubAccountContext } from "./production-github-account-context.js";

afterEach(() => {
  operations.clear();
  vi.restoreAllMocks();
});

describe("production environment binding", () => {
  it.each([
    "executionOwner",
    "accountContext",
    "awsEnabled",
    "invalidateEnvironmentListing"
  ] as const)("refuses construction without %s", (missing) => {
    const options: ProductionEnvironmentBindingOptions = {
      executionOwner: createEnvironmentExecutionOwner(),
      accountContext: createProductionGitHubAccountContext(),
      awsEnabled: false,
      invalidateEnvironmentListing: () => {}
    };
    Reflect.deleteProperty(options, missing);
    expect(() => createProductionEnvironmentBinding(options)).toThrow(
      `Missing environment binding dependency: ${missing}`
    );
  });

  it("leaves a pending Stop unacknowledged when configuration reaches its boundary during shutdown", async () => {
    const executionOwner = createEnvironmentExecutionOwner();
    const op = createOperation({
      operationId: "shutdown-setup",
      repo: "fixture/app",
      environment: "dev",
      provider: "azure"
    });
    op.context.githubLogin = "saved-account";
    op.request = { azure: {}, environment: {} };
    enterStage(op, STAGE_AUTHORIZE_IDENTITY);
    operations.put(op);
    vi.spyOn(operations, "persist").mockResolvedValue(undefined);
    const listEnvironments =
      "api --paginate /repos/fixture/app/environments?per_page=100 --jq .environments[].name";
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
          stdout: '{"permissions":{"admin":true}}',
          stderr: ""
        };
      if (command === "api repos/fixture/app/commits?per_page=1")
        return repositoryHistory();
      if (command === "api /repos/fixture/app/environments/dev")
        return { code: 0, stdout: '{"name":"dev","id":17}', stderr: "" };
      if (command === listEnvironments)
        return { code: 0, stdout: "", stderr: "" };
      throw new Error(`Unexpected command: ${command}`);
    });
    const executor = successfulSelectedGhExecutor({
      login: "saved-account",
      requiresKeyringSwitch: false,
      run
    });
    let shutdown: ReturnType<typeof executionOwner.shutdown> | undefined;
    executor.verifyIdentity = async () => {
      if (op.currentStage === STAGE_CONFIGURE_ENVIRONMENT) {
        expect(
          await binding.control({
            operationId: op.operationId,
            command: "stop"
          })
        ).toMatchObject({
          status: 202,
          body: { code: "operation-stop-pending" }
        });
        shutdown = executionOwner.shutdown();
      }
    };
    const binding = createProductionEnvironmentBinding({
      executionOwner,
      accountContext: createEnvironmentAccountContext(
        "runtime",
        createGitHubAccountCoordinator({
          createExecutor: async () => executor,
          getActiveKeyringLogin: async () => executor.login,
          switchKeyringAccount: async () => {
            throw new Error("Unexpected GitHub account switch");
          },
          resetIdentityCache: () => {}
        })
      ),
      awsEnabled: false,
      invalidateEnvironmentListing: vi.fn()
    });
    try {
      expect(binding.scheduleResume(op)).toBe(true);
      await vi.waitFor(() =>
        expect(
          shutdown,
          JSON.stringify({ failure: op.failure, calls: run.mock.calls })
        ).toBeDefined()
      );
      expect(await shutdown).toEqual({ complete: true, failures: [] });
      expect(op.control.stop).toMatchObject({
        requestedAt: expect.any(String),
        acknowledgedAt: null,
        boundary: null
      });
      expect(run.mock.calls.map(([args]) => args.join(" "))).toEqual([
        "api user",
        "api repos/fixture/app",
        "api repos/fixture/app/commits?per_page=1",
        "api /repos/fixture/app/environments/dev",
        listEnvironments
      ]);
      expect(op.failure).toBeNull();
    } finally {
      await executionOwner.shutdown();
    }
  });
});
