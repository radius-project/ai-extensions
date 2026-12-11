import { describe, expect, it, vi } from "vitest";
import { readAzureEnvironmentDeleteDispatch } from "@radius-project/adapter-shared";
import { DELETE_ENV_GUARD_STEP_NAME } from "@radius-project/core";
import {
  addStep,
  applyDeletionRetry,
  beginRetryAttempt,
  buildDeleteStages,
  canRetryDeletion,
  createOperation,
  fromPersistedOperation,
  reconcileRestoredOperation,
  toPersistedOperation,
  STAGE_DELETE_CREDENTIAL,
  STAGE_DELETE_GITHUB_ENV,
  STAGE_DELETE_RADIUS_ENV,
  STAGE_DELETE_STATE_PACKAGE
} from "../../operations.js";
import type { DeletionOperation } from "./environment-deletion.js";
import { BARE_GH_COMMAND_PRESENTATION } from "../../gh-command-display.js";
import {
  bindAzureEnvironmentCleanup,
  runBoundAzureEnvironmentDeletion,
  runJournaledAzureEnvironmentDelete
} from "./azure-environment-delete-journal.js";

const target = {
  repo: "octo/project",
  repoId: 11,
  environment: "dev",
  environmentId: 12,
  login: "account",
  tenantId: "tenant",
  clientId: "client"
};
const workflow = { id: 44, ref: "main", revision: "a".repeat(40) };

function operation(): DeletionOperation {
  const op = createOperation({
    operationId: "op_azure-delete",
    kind: "delete",
    provider: "azure",
    repo: target.repo,
    environment: target.environment,
    stages: buildDeleteStages({ includeAzureCleanup: true })
  });
  op.request = {
    clientId: target.clientId,
    tenantId: target.tenantId,
    repoId: target.repoId,
    azureDeleteTarget: target,
    azureDeleteDispatch: null
  };
  return op;
}

function fixture() {
  return {
    readGitHub: vi.fn(async (): Promise<unknown> => {
      throw new Error("Unexpected observation");
    }),
    send: vi.fn(
      async (_args: string[], { beforeExecute }: { beforeExecute(): void }) => {
        beforeExecute();
        return {
          code: 1,
          stdout: "HTTP/2 403\r\n\r\n",
          stderr: ""
        };
      }
    ),
    prepareWorkflow: vi.fn(async () => workflow),
    revalidate: vi.fn(async () => {}),
    assertWorkflowCurrent: vi.fn(async () => {}),
    assertOwner: vi.fn(() => {}),
    readProviderJobs: vi.fn(async () => []),
    now: () => 1000,
    sleep: vi.fn(async () => {
      throw new Error("Unexpected sleep");
    }),
    persist: vi.fn(async () => {})
  };
}

function restore(op: DeletionOperation): DeletionOperation {
  return reconcileRestoredOperation(
    fromPersistedOperation(JSON.parse(JSON.stringify(toPersistedOperation(op))))
  );
}

describe("Canvas Azure environment delete journal", () => {
  it("round-trips a bound attempt through the existing delete operation record", async () => {
    const op = operation();
    const ports = fixture();
    let beforeSend: DeletionOperation | undefined;
    ports.persist.mockImplementation(async () => {
      beforeSend = restore(op);
    });
    ports.send.mockImplementationOnce(async (_args, { beforeExecute }) => {
      beforeExecute();
      expect(beforeSend?.request?.azureDeleteDispatch).toMatchObject({
        state: "prepared",
        target,
        workflow
      });
      return { code: 1, stdout: "HTTP/2 403\r\n\r\n", stderr: "" };
    });
    const result = await runJournaledAzureEnvironmentDelete(op, ports);
    expect(result).toMatchObject({
      outcome: "failed",
      detail: expect.stringContaining("403")
    });
    expect(restore(op).request?.azureDeleteDispatch).toMatchObject({
      state: "rejected",
      target
    });
  });

  function boundFixture() {
    const unexpected = vi.fn(async () => {
      throw new Error("Unexpected operation");
    });
    const ports = {
      github: {
        ...fixture(),
        login: target.login,
        verifyGitHubIdentity: vi.fn(async () => {}),
        readGitHub: vi.fn(async (path: string): Promise<unknown> => {
          if (path === "/repos/octo/project")
            return { id: 11, full_name: target.repo };
          throw new Error(`Unexpected read: ${path}`);
        }),
        readAzureTenant: unexpected,
        hasActiveDeployment: unexpected,
        defaultBranch: unexpected,
        branchHead: unexpected,
        readWorkflow: unexpected,
        syncWorkflows: unexpected,
        workflowTemplates: unexpected,
        errorMessage: String,
        runGh: vi.fn(
          async (
            _args: string[]
          ): ReturnType<
            Parameters<
              typeof runBoundAzureEnvironmentDeletion
            >[1]["github"]["runGh"]
          > => {
            throw new Error("Unexpected GitHub command");
          }
        ),
        invalidateEnvListCache: vi.fn()
      },
      runner: {
        runAz: unexpected,
        withCredentialProvenanceLock: async <T>(work: () => Promise<T>) =>
          work(),
        readAzureIdentity: unexpected,
        readRepositoryId: unexpected,
        removeAwsEnvironmentAccess: unexpected,
        removeAwsDeployIdentityLock: unexpected,
        reportStatePackageDeletionFailure: vi.fn(async () => {}),
        readCredentialProvenance: vi.fn(() => []),
        removeCredentialProvenance: unexpected,
        clearEnvironmentCredentialProvenance: unexpected,
        persist: vi.fn(async () => {}),
        errorMessage: String
      },
      package: {
        stateRegistryForEnvironment: () => "ghcr.io/octo/project-dev",
        getCredentials: vi.fn(async () => ({
          token: "synthetic",
          username: target.login,
          source: "keyring" as const
        })),
        verifyIdentity: vi.fn(async () => target.login),
        deletePackage: vi.fn(async () => ({
          outcome: "not_found" as const,
          registry: "ghcr.io/octo/project-dev"
        })),
        ghCommandPresentation: BARE_GH_COMMAND_PRESENTATION
      },
      ownership: fixture()
    } satisfies Parameters<typeof runBoundAzureEnvironmentDeletion>[1];
    return ports;
  }

  it("does not accept an unreadable environment lookup or a permission-masked 404 as absence", async () => {
    const ports = boundFixture();
    const binding = {
      assertRepository: vi.fn(async () => {}),
      assertEnvironment: vi.fn(async () => {})
    };
    const cleanup = bindAzureEnvironmentCleanup(
      target,
      binding,
      ports.github,
      ports.package,
      ports.ownership.assertOwner
    );
    ports.github.runGh.mockResolvedValueOnce({
      code: 1,
      stderr: "gh: HTTP 403 Forbidden"
    });
    await expect(cleanup.deleteGitHubEnvironment(target)).rejects.toThrow(
      "did not confirm the environment identity"
    );
    expect(ports.github.runGh).toHaveBeenCalledTimes(1);
    ports.github.runGh
      .mockResolvedValueOnce({ code: 1, stderr: "gh: HTTP 404 Not Found" })
      .mockResolvedValueOnce({ code: 1, stderr: "gh: HTTP 403 Forbidden" });
    await expect(cleanup.deleteGitHubEnvironment(target)).rejects.toThrow(
      "did not confirm the environment is gone"
    );
    expect(binding.assertEnvironment).not.toHaveBeenCalled();
    expect(ports.github.invalidateEnvListCache).not.toHaveBeenCalled();
    expect(ports.package.deletePackage).not.toHaveBeenCalled();
  });

  it("rechecks the environment identity after verifying credential retirement and before deletion", async () => {
    const ports = boundFixture();
    let replaced = false;
    const cleanup = bindAzureEnvironmentCleanup(
      target,
      {
        assertRepository: async () => {},
        assertEnvironment: async () => {
          if (replaced) throw new Error("Environment was replaced.");
        }
      },
      ports.github,
      ports.package,
      ports.ownership.assertOwner
    );
    ports.github.runGh.mockResolvedValueOnce({ code: 0 });
    await expect(
      cleanup.deleteGitHubEnvironment(target, async () => {
        replaced = true;
      })
    ).rejects.toThrow("Environment was replaced.");
    expect(ports.github.runGh).toHaveBeenCalledTimes(1);
    expect(ports.github.invalidateEnvListCache).not.toHaveBeenCalled();
    expect(ports.package.deletePackage).not.toHaveBeenCalled();
  });

  function packageRetry() {
    const op = operation();
    for (const stage of op.stages) {
      if (
        [
          STAGE_DELETE_RADIUS_ENV,
          STAGE_DELETE_CREDENTIAL,
          STAGE_DELETE_GITHUB_ENV
        ].includes(stage.id)
      ) {
        stage.state = "succeeded";
      }
    }
    if (op.request)
      op.request.azureDeleteDispatch = {
        state: "received",
        runId: 55,
        target,
        workflow,
        sentAt: 1000,
        correlationId: "env-delete-01234567-89ab-4cde-8f01-23456789abcd"
      };
    return op;
  }

  describe("selected Canvas Azure teardown", () => {
    it.each(["fresh", "resumed"] as const)(
      "checks the bound target and teardown order for a %s cloud run",
      async (mode) => {
        const op = mode === "fresh" ? operation() : packageRetry();
        for (const stage of op.stages) stage.state = "pending";
        const ports = boundFixture();
        const trace: string[] = [];
        let queued = mode === "fresh";
        let now = 1000;
        const templates: Record<string, string> = {
          "delete-environment.yml": "dispatcher",
          "delete-environment-azure.yml": "provider"
        };
        const credential = {
          id: "credential-id",
          name: "github-octo-project-dev-mutable",
          subject: "",
          issuer: "https://token.actions.githubusercontent.com",
          audiences: ["api://AzureADTokenExchange"]
        };
        ports.github.readGitHub.mockImplementation(async (path) => {
          if (path === "/repos/octo/project") {
            return { id: target.repoId, full_name: target.repo };
          }
          if (path.endsWith("/environments/dev")) {
            return { id: target.environmentId, name: target.environment };
          }
          if (path.endsWith("/variables?per_page=100")) {
            return {
              total_count: 2,
              variables: [
                { name: "AZURE_CLIENT_ID", value: target.clientId },
                { name: "AZURE_TENANT_ID", value: target.tenantId }
              ]
            };
          }
          if (path.endsWith("/actions/runs/55")) {
            const receipt = readAzureEnvironmentDeleteDispatch(
              op.request?.azureDeleteDispatch
            );
            if (receipt?.state !== "received")
              throw new Error("Expected saved dispatch receipt");
            const status = queued ? "queued" : "completed";
            queued = false;
            return {
              id: 55,
              repository: { id: target.repoId },
              actor: { login: target.login },
              path: ".github/workflows/delete-environment.yml",
              workflow_id: workflow.id,
              event: "workflow_dispatch",
              head_sha: workflow.revision,
              head_branch: workflow.ref,
              display_title: `Radius - Delete Environment dev ${receipt.correlationId}`,
              created_at: new Date(1000).toISOString(),
              run_attempt: 1,
              status,
              conclusion: status === "completed" ? "success" : null
            };
          }
          if (path.endsWith("/actions/workflows/delete-environment.yml")) {
            return {
              id: workflow.id,
              path: ".github/workflows/delete-environment.yml",
              state: "active"
            };
          }
          throw new Error(`Unexpected read: ${path}`);
        });
        await runBoundAzureEnvironmentDeletion(op, {
          ...ports,
          ownership: {
            ...ports.ownership,
            now: () => now,
            sleep: async (ms) => {
              now += ms;
            }
          },
          github: {
            ...ports.github,
            syncWorkflows: async () => {
              trace.push("sync");
            },
            defaultBranch: async () => workflow.ref,
            branchHead: async () => workflow.revision,
            workflowTemplates: async () => templates,
            readWorkflow: async (_repo, path) =>
              templates[path.slice(path.lastIndexOf("/") + 1)] ?? null,
            send: async (_args, { beforeExecute }) => {
              beforeExecute();
              expect(op.request?.azureDeleteDispatch).toMatchObject({
                state: "prepared"
              });
              trace.push("send");
              return {
                code: 0,
                stderr: "",
                stdout: 'HTTP/2 200\r\n\r\n{"workflow_run_id":55}'
              };
            },
            readAzureTenant: async () => target.tenantId,
            hasActiveDeployment: async () => false,
            readProviderJobs: async () => {
              trace.push("cloud");
              return [
                {
                  name: "Azure / Delete with Radius",
                  run_attempt: 1,
                  steps: [
                    "Recheck approved Azure provider",
                    DELETE_ENV_GUARD_STEP_NAME,
                    "Delete Radius resource",
                    "Teardown"
                  ].map((name) => ({
                    name,
                    conclusion: "success"
                  }))
                }
              ];
            },
            runGh: async (args) => {
              if (args.includes("DELETE")) trace.push("github");
              return { code: 0, stdout: "" };
            }
          },
          runner: {
            ...ports.runner,
            readCredentialProvenance: () => [
              {
                ...credential,
                schemaVersion: 2,
                repo: target.repo,
                repoId: target.repoId,
                environment: target.environment,
                tenantId: target.tenantId,
                clientId: target.clientId,
                applicationObjectId: "app-object",
                credentialId: credential.id,
                subjectConfig: { useDefault: true },
                origin: "created",
                operationId: "setup-op",
                recordedAt: new Date(0).toISOString()
              }
            ],
            removeCredentialProvenance: async (clientId, credentialId) => {
              expect([clientId, credentialId]).toEqual([
                target.clientId,
                credential.id
              ]);
              trace.push("retire credential");
            },
            clearEnvironmentCredentialProvenance: async () => {
              trace.push("retire provenance");
            },
            readAzureIdentity: async () => ({
              tenantId: target.tenantId,
              applicationObjectId: "app-object"
            }),
            runAz: async (args) => {
              switch (args[3]) {
                case "list":
                  trace.push("list credentials");
                  return { code: 0, stdout: JSON.stringify([credential]) };
                case "show":
                  trace.push("recheck credential");
                  return { code: 0, stdout: JSON.stringify(credential) };
                case "delete":
                  expect(args).toContain(credential.id);
                  trace.push("delete credential");
                  return { code: 0, stdout: "" };
                default:
                  throw new Error(
                    `Unexpected Azure command: ${args.join(" ")}`
                  );
              }
            }
          },
          package: {
            ...ports.package,
            deletePackage: async () => {
              trace.push("package");
              return ports.package.deletePackage();
            }
          }
        });
        expect(trace).toEqual([
          ...(mode === "fresh" ? ["sync", "send"] : []),
          "cloud",
          "list credentials",
          "recheck credential",
          "delete credential",
          "retire credential",
          "github",
          "retire provenance",
          "package"
        ]);
        expect(op.request?.azureDeleteDispatch).toMatchObject({
          state: "received",
          runId: 55
        });
        expect(op.stages.map((stage) => stage.state)).toEqual([
          "succeeded",
          "succeeded",
          "succeeded",
          "succeeded",
          "succeeded"
        ]);
      }
    );

    it("refuses a package credential owned by another account, reloads it on retry, and does not replay cleanup", async () => {
      const op = packageRetry();
      const ports = boundFixture();
      ports.github.runGh.mockResolvedValue({ code: 0, stdout: "" });
      ports.package.verifyIdentity.mockResolvedValueOnce("another");
      await runBoundAzureEnvironmentDeletion(op, ports);
      expect(op.state).toBe("failed_partial");
      expect(ports.package.deletePackage).not.toHaveBeenCalled();
      const stage = op.stages.find(
        (item) => item.id === STAGE_DELETE_STATE_PACKAGE
      );
      if (!stage) throw new Error("Expected a package stage");
      applyDeletionRetry(op);
      await runBoundAzureEnvironmentDeletion(op, ports);
      expect(stage.state).toBe("succeeded");
      expect(ports.package.getCredentials.mock.calls).toEqual([
        [{ fresh: true }],
        [{ fresh: true }]
      ]);
      expect(ports.package.deletePackage).toHaveBeenCalledOnce();
      expect(ports.github.runGh.mock.calls.flat()).not.toContain("DELETE");
      expect(ports.runner.runAz).not.toHaveBeenCalled();
    });

    it("preserves a settled credential warning while retrying package cleanup after restart", async () => {
      const op = packageRetry();
      const credential = op.stages.find(
        (stage) => stage.id === STAGE_DELETE_CREDENTIAL
      );
      if (!credential) throw new Error("Expected credential cleanup");
      credential.state = "warning";
      addStep(op, {
        stage: STAGE_DELETE_CREDENTIAL,
        kind: "warning",
        label: "Credential retained",
        state: "warning",
        warning: {
          code: "credential-retained",
          message: "Credential ownership could not be confirmed.",
          impact: "The credential was not removed."
        }
      });
      const first = boundFixture();
      first.github.runGh.mockResolvedValue({ code: 0, stdout: "" });
      first.package.verifyIdentity.mockResolvedValueOnce("another");
      await runBoundAzureEnvironmentDeletion(op, first);
      expect(op.state).toBe("failed_partial");
      const resumed = restore(op);
      expect(canRetryDeletion(resumed)).toMatchObject({
        ok: true,
        resumeFrom: STAGE_DELETE_STATE_PACKAGE
      });
      beginRetryAttempt(resumed, "deletion");
      applyDeletionRetry(resumed);
      const ports = boundFixture();
      ports.github.runGh.mockResolvedValue({ code: 0, stdout: "" });

      await runBoundAzureEnvironmentDeletion(resumed, ports);

      expect(
        resumed.stages.find((stage) => stage.id === STAGE_DELETE_CREDENTIAL)
          ?.state
      ).toBe("warning");
      expect(
        resumed.stages.find((stage) => stage.id === STAGE_DELETE_STATE_PACKAGE)
          ?.state
      ).toBe("succeeded");
      expect(ports.github.runGh).toHaveBeenCalledOnce();
      expect(ports.runner.runAz).not.toHaveBeenCalled();
      expect(ports.package.deletePackage).toHaveBeenCalledOnce();
      expect(resumed.state).toBe("succeeded_with_warnings");
      expect(canRetryDeletion(resumed)).toEqual({
        ok: false,
        code: "deletion-retry-nothing-unresolved"
      });
    });

    it("converges a lost DELETE response after restart without replaying GitHub or Azure deletion", async () => {
      const op = packageRetry();
      const stage = op.stages.find(
        (item) => item.id === STAGE_DELETE_GITHUB_ENV
      );
      if (!stage) throw new Error("Expected GitHub environment cleanup");
      stage.state = "failed";
      const resumed = restore(op);
      applyDeletionRetry(resumed);
      const ports = boundFixture();
      ports.github.runGh
        .mockResolvedValueOnce({ code: 1, stderr: "gh: Not Found (HTTP 404)" })
        .mockResolvedValue({ code: 0, stdout: "another-environment\n" });
      await runBoundAzureEnvironmentDeletion(resumed, ports);
      expect(
        resumed.stages.find((item) => item.id === STAGE_DELETE_GITHUB_ENV)
          ?.state
      ).toBe("succeeded");
      expect(ports.github.runGh.mock.calls).toHaveLength(3);
      expect(ports.github.runGh.mock.calls.flat()).not.toContain("DELETE");
      expect(ports.github.invalidateEnvListCache).toHaveBeenCalledWith(
        target.repo
      );
      expect(ports.runner.runAz).not.toHaveBeenCalled();
      expect(ports.package.deletePackage).toHaveBeenCalledOnce();
    });

    it.each([
      { code: 1, stderr: "gh: Forbidden (HTTP 403)" },
      { code: 0, stdout: "DEV\n" },
      { code: 0, stdout: "", timedOut: true }
    ])(
      "does not trust a GET 404 when absence is unproven: %j",
      async (listing) => {
        const op = packageRetry();
        const stage = op.stages.find(
          (item) => item.id === STAGE_DELETE_GITHUB_ENV
        );
        if (!stage) throw new Error("Expected GitHub environment cleanup");
        stage.state = "failed";
        applyDeletionRetry(op);
        const ports = boundFixture();
        ports.github.runGh
          .mockResolvedValueOnce({
            code: 1,
            stderr: "gh: Not Found (HTTP 404)"
          })
          .mockResolvedValueOnce(listing);
        await runBoundAzureEnvironmentDeletion(op, ports);
        expect(op.state).toBe("failed_partial");
        expect(ports.github.runGh.mock.calls.flat()).not.toContain("DELETE");
        expect(ports.package.deletePackage).not.toHaveBeenCalled();
      }
    );

    it("refuses cleanup when the GitHub environment was recreated", async () => {
      const op = packageRetry();
      const stage = op.stages.find(
        (item) => item.id === STAGE_DELETE_GITHUB_ENV
      );
      if (!stage) throw new Error("Expected GitHub environment cleanup");
      stage.state = "failed";
      applyDeletionRetry(op);
      const ports = boundFixture();
      ports.github.runGh.mockResolvedValueOnce({ code: 0 });
      ports.github.readGitHub
        .mockResolvedValueOnce({ id: 11, full_name: target.repo })
        .mockResolvedValueOnce({ id: 11, full_name: target.repo })
        .mockResolvedValueOnce({ id: 99, name: target.environment });
      await runBoundAzureEnvironmentDeletion(op, ports);
      expect(op.state).toBe("failed_partial");
      expect(ports.github.runGh).toHaveBeenCalledOnce();
      expect(ports.package.deletePackage).not.toHaveBeenCalled();
    });

    it("keeps the environment and package when the selected account cannot read the environment", async () => {
      const op = packageRetry();
      const stage = op.stages.find(
        (item) => item.id === STAGE_DELETE_GITHUB_ENV
      );
      if (!stage) throw new Error("Expected GitHub environment cleanup");
      stage.state = "failed";
      applyDeletionRetry(op);
      const ports = boundFixture();
      ports.github.runGh.mockResolvedValueOnce({
        code: 1,
        stderr: "gh: Forbidden (HTTP 403)"
      });
      await runBoundAzureEnvironmentDeletion(op, ports);
      expect(op.state).toBe("failed_partial");
      expect(ports.github.runGh.mock.calls).toEqual([
        [["api", "/repos/octo/project/environments/dev"]]
      ]);
      expect(ports.package.deletePackage).not.toHaveBeenCalled();
    });

    it("refuses even cleanup-only retry without confirmed saved cloud evidence", async () => {
      const op = packageRetry();
      if (op.request) op.request.azureDeleteDispatch = null;
      const ports = boundFixture();
      await expect(runBoundAzureEnvironmentDeletion(op, ports)).rejects.toThrow(
        "workflow receipt"
      );
      expect(ports.github.readGitHub).not.toHaveBeenCalled();
      expect(ports.package.getCredentials).not.toHaveBeenCalled();
    });

    it("refuses a cleanup-only retry when the saved receipt binds a different environment ID", async () => {
      const op = packageRetry();
      const receipt = op.request?.azureDeleteDispatch;
      if (!op.request || !receipt || typeof receipt !== "object")
        throw new Error("Expected a receipt");
      op.request.azureDeleteDispatch = {
        ...receipt,
        target: { ...target, environmentId: 99 }
      };
      const ports = boundFixture();
      await expect(runBoundAzureEnvironmentDeletion(op, ports)).rejects.toThrow(
        "different Azure target"
      );
      expect(ports.github.readGitHub).not.toHaveBeenCalled();
    });

    it("preserves the state package if the GitHub environment is present again", async () => {
      const op = packageRetry();
      const ports = boundFixture();
      ports.github.runGh.mockResolvedValue({ code: 0, stdout: "dev\n" });
      await runBoundAzureEnvironmentDeletion(op, ports);
      expect(op.state).toBe("failed_partial");
      expect(ports.package.getCredentials).not.toHaveBeenCalled();
    });

    it("does not mutate a package if ownership changes while reloading its credentials", async () => {
      const op = packageRetry();
      const ports = boundFixture();
      ports.github.runGh.mockResolvedValue({ code: 0, stdout: "" });
      ports.package.verifyIdentity.mockImplementationOnce(async () => {
        ports.ownership.assertOwner.mockImplementation(() => {
          throw new Error("Lost owner");
        });
        return target.login;
      });
      await runBoundAzureEnvironmentDeletion(op, ports);
      expect(op.state).toBe("failed_partial");
      expect(ports.package.deletePackage).not.toHaveBeenCalled();
    });
  });
  it.each(["legacy", "corrupt", "moved"] as const)(
    "will not dispatch a %s saved operation",
    async (kind) => {
      const op = operation();
      if (kind === "legacy" && op.request)
        delete op.request.azureDeleteDispatch;
      if (kind === "corrupt" && op.request)
        op.request.azureDeleteDispatch = { unexpected: true };
      if (kind === "moved") op.environment = "other";
      const ports = fixture();
      await expect(
        runJournaledAzureEnvironmentDelete(restore(op), ports)
      ).rejects.toThrow(/will not replay/);
      expect(ports.persist).not.toHaveBeenCalled();
      expect(ports.send).not.toHaveBeenCalled();
    }
  );

  it("retains conservative in-memory evidence after an ambiguous durable write failure", async () => {
    const op = operation();
    const ports = fixture();
    ports.persist.mockRejectedValueOnce(new Error("Lost storage response"));
    await expect(runJournaledAzureEnvironmentDelete(op, ports)).rejects.toThrow(
      "Lost storage response"
    );
    expect(ports.send).not.toHaveBeenCalled();
    expect(op.request?.azureDeleteDispatch).toMatchObject({
      state: "prepared"
    });
  });
});
