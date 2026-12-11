import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDeploymentMutationClaims,
  renderImmutableDeleteBundle
} from "@radius-project/adapter-shared";
import {
  DEFAULT_STATE_ARCHIVE,
  stateRegistryForEnvironment
} from "@radius-project/core";
import { expect, it, vi } from "vitest";
import {
  file,
  fixture,
  login,
  ok,
  readTemplate,
  target
} from "../../test/support/server/application-delete-fixture.js";
import { createProductionAzureEnvironmentDelete } from "./production-azure-environment-delete.js";

type Ports = Parameters<typeof createProductionAzureEnvironmentDelete>[0];
type Archive = NonNullable<Ports["verifiedArchive"]>;
type Executor = Awaited<ReturnType<Ports["createExecutor"]>>;
type DispatchResult = Awaited<ReturnType<Executor["run"]>>;
const visible = {
  repo: target.repo,
  environment: target.environment,
  operationId: "visible"
};
const root = `/repos/${target.repo}`;
const environmentPath = `${root}/environments/${target.environment}`;
const commit = "b".repeat(40);
const source = "a".repeat(40);
const registry = stateRegistryForEnvironment(target.repo, target.environment);
const settings = Object.entries({
  AZURE_CLIENT_ID: "client",
  AZURE_TENANT_ID: "tenant",
  AZURE_SUBSCRIPTION_ID: "subscription",
  AZURE_AKS_RESOURCE_GROUP: "cluster-group",
  AZURE_AKS_CLUSTER_NAME: "cluster",
  RADIUS_STATE_REGISTRY: registry,
  RADIUS_STATE_ARCHIVE: DEFAULT_STATE_ARCHIVE
}).map(([name, value]) => ({ name, value }));

async function setup(
  use: (f: {
    ports: Ports;
    archive: Archive;
    confirm: ReturnType<typeof vi.fn<Archive["confirm"]>>;
    inventory: ReturnType<typeof vi.fn<Archive["assertNoLiveApps"]>>;
    send: ReturnType<typeof vi.fn<(body: unknown) => DispatchResult>>;
    readRun(run: (value: unknown) => unknown): void;
    setAccount(response: unknown): void;
    loseReceipt(actorId: number, total: number): void;
    historyReads: ReturnType<typeof vi.fn>;
    setEnvironment(response: unknown): void;
    setVariables(response: unknown): void;
    moveTag(): void;
    replace(): void;
  }) => Promise<void>
) {
  const dir = await mkdtemp(join(tmpdir(), "radius-provider-"));
  try {
    await fixture(async ({ run, executor }) => {
      const { tag, workflows } = await renderImmutableDeleteBundle(
        "radius-delete-bundle-default",
        source,
        "azure",
        (_repo, path) => readTemplate(path.replace(".github/extension/", ""))
      );
      const ref = `refs/tags/${tag}`;
      const path = ".github/workflows/delete-environment.yml";
      const replies = new Map<string, unknown>([
        [
          `${root}/releases/tags/${tag}`,
          { tag_name: tag, draft: false, immutable: true }
        ],
        [
          `${root}/git/ref/tags/${tag}`,
          { ref, object: { type: "commit", sha: commit } }
        ],
        [
          `${root}/actions/workflows/delete-environment.yml`,
          { state: "active", id: 22, path }
        ],
        [environmentPath, { id: 11, name: target.environment }],
        [
          `${environmentPath}/variables?per_page=100`,
          { total_count: settings.length, variables: settings }
        ]
      ]);
      const send = vi.fn<(body: unknown) => DispatchResult>(() => ({
        code: 0,
        stdout: 'HTTP/2 200\n\n{"workflow_run_id":99}',
        stderr: ""
      }));
      const base = run.getMockImplementation();
      if (!base) throw new Error("Missing GitHub fixture.");
      let lost: { actorId: number; total: number } | undefined;
      let transformRun = (value: unknown) => value;
      const historyReads = vi.fn();
      run.mockImplementation(async (args, options) => {
        if (args.includes("POST")) {
          options?.beforeExecute?.();
          const body = JSON.parse(options?.stdin ?? "");
          replies.set(`${root}/actions/runs/99`, {
            id: 99,
            repository: { id: 5 },
            actor: { id: lost?.actorId ?? 17, login },
            workflow_id: 22,
            path,
            event: "workflow_dispatch",
            run_attempt: 1,
            head_sha: commit,
            head_branch: ref,
            created_at: "2026-01-01T00:00:00Z",
            display_title: `Radius - Delete Environment ${target.environment} ${body.inputs.correlation_id}`
          });
          const sent = send(body);
          return lost ? { ...sent, stdout: "" } : sent;
        }
        const request = args[1];
        if (request.startsWith(`${root}/actions/workflows/22/runs?`)) {
          const page = Number(
            new URLSearchParams(request.split("?")[1]).get("page")
          );
          historyReads(page);
          const candidate = replies.get(`${root}/actions/runs/99`);
          if (!lost) return ok({ total_count: 0, workflow_runs: [] });
          if (!candidate) throw new Error("Unconfigured history.");
          return ok({
            total_count: lost.total,
            workflow_runs:
              lost.total === 1 ?
                [candidate]
              : Array.from({ length: 100 }, (_, i) =>
                  page === 1 && i === 0 ?
                    candidate
                  : { id: 100 + (page - 1) * 100 + i }
                )
          });
        }
        if (request === `${root}/actions/runs/99`)
          return ok(transformRun(replies.get(request)));
        if (replies.has(request)) return ok(replies.get(request));
        if (request.includes("action.yml") && request.includes("/contents/"))
          return ok(
            file(
              request.split("/contents/")[1].split("?")[0],
              "runs:\n  using: node24\n  main: index.js"
            )
          );
        if (request.startsWith(`${root}/contents/`)) {
          const location = request.split("/contents/")[1].split("?")[0];
          return ok(
            file(location, workflows[location.split("/").at(-1) ?? ""])
          );
        }
        return base(args, options);
      });
      const confirm = vi.fn<Archive["confirm"]>(async () => true);
      const inventory = vi.fn<Archive["assertNoLiveApps"]>(async () => {});
      const unexpected = () => {
        throw new Error("Unconfigured cleanup effect");
      };
      const archive: Archive = {
        confirm,
        assertNoLiveApps: inventory,
        readAzureTenant: async () => "tenant",
        observeRun: async (reservation, correlationId, receipt) => ({
          kind: "saved",
          operationId: reservation.operationId,
          workflowChainDigest: reservation.workflowChainDigest,
          registry,
          archive: DEFAULT_STATE_ARCHIVE,
          correlationId,
          receipt,
          manifestDigest: "c".repeat(64)
        }),
        cleanup: {
          assertCurrent: () => {},
          assertEnvironment: async () => {},
          stateRegistryForEnvironment,
          bindCleanup: () => ({
            deleteGitHubEnvironment: async () => ({ outcome: "not_found" }),
            assertEnvironmentAbsent: async () => {},
            deleteStatePackage: async () => "not_found"
          }),
          withCredentialProvenanceLock: (work) => work(),
          runAz: async () => ({ code: 0, stdout: "[]" }),
          readAzureIdentity: async () => ({
            tenantId: "tenant",
            applicationObjectId: "object"
          }),
          readCredentialProvenance: async () => [],
          removeCredentialProvenance: unexpected,
          clearEnvironmentCredentialProvenance: async () => {},
          errorMessage: String
        }
      };
      await use({
        ports: {
          admission: "enabled",
          claims: createDeploymentMutationClaims(dir),
          createExecutor: async () => executor,
          selectedLogin: async () => login,
          assertCurrent: () => {}
        },
        archive,
        confirm,
        inventory,
        send,
        readRun: (transform) => {
          transformRun = transform;
        },
        setAccount: (response) => replies.set("/user", response),
        historyReads,
        loseReceipt: (actorId, total) => {
          lost = { actorId, total };
        },
        setEnvironment: (response) => replies.set(environmentPath, response),
        setVariables: (response) =>
          replies.set(`${environmentPath}/variables?per_page=100`, response),
        moveTag: () =>
          replies.set(`${root}/git/ref/tags/${tag}`, {
            ref,
            object: { type: "commit", sha: "d".repeat(40) }
          }),
        replace: () =>
          replies.set(environmentPath, { id: 12, name: target.environment })
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it("cannot admit a production send without the verified archive capability", async () => {
  await setup(async ({ ports, confirm, send }) => {
    const handler = createProductionAzureEnvironmentDelete(ports);
    expect(handler.admission).toBe("disabled");
    await expect(handler.start(visible)).resolves.toMatchObject({
      kind: "blocked"
    });
    await expect(handler.status(visible)).resolves.toEqual({
      kind: "not-found"
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

it.each([
  ["the exact run", 17, 1, "completed"],
  ["the wrong numeric actor", 18, 1, "unresolved"],
  ["an exhausted lookup", 17, 1_001, "unresolved"]
] as const)(
  "observes %s after losing a dispatch receipt without sending twice",
  async (_label, actorId, total, kind) => {
    await setup(async ({ ports, archive, send, loseReceipt, historyReads }) => {
      loseReceipt(actorId, total);
      const handler = createProductionAzureEnvironmentDelete({
        ...ports,
        verifiedArchive: archive
      });
      await expect(handler.start(visible)).resolves.toMatchObject({ kind });
      if (kind === "unresolved") {
        await expect(handler.recover(visible)).resolves.toEqual({
          kind: "unresolved",
          phase: "send"
        });
        await expect(handler.status(visible)).resolves.toEqual({
          kind: "active",
          phase: "send-unconfirmed"
        });
      }
      expect(historyReads).toHaveBeenCalledTimes(
        kind === "completed" ? 1
        : total === 1 ? 2
        : 20
      );
      expect(send).toHaveBeenCalledTimes(1);
    });
  }
);

it("uses the immutable approved dispatch and settles only after exact-run and cleanup evidence", async () => {
  await setup(async ({ ports, archive, confirm, send }) => {
    const handler = createProductionAzureEnvironmentDelete({
      ...ports,
      verifiedArchive: archive
    });
    await expect(handler.start(visible)).resolves.toEqual({
      kind: "completed"
    });
    expect(confirm).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(`"environmentId": 11`)
    );
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ref: `refs/tags/radius-delete-bundle-${source}-azure`,
        inputs: expect.objectContaining({ expected_provider: "azure" })
      })
    );
    await expect(handler.status(visible)).resolves.toEqual({
      kind: "completed"
    });
    await expect(handler.retry(visible)).resolves.toEqual({
      kind: "operation-id-consumed"
    });
  });
});

it.each(["declined", "replacement", "active application"] as const)(
  "never sends after %s",
  async (kind) => {
    await setup(
      async ({ ports, archive, confirm, inventory, send, replace }) => {
        if (kind === "declined") confirm.mockResolvedValue(false);
        if (kind === "replacement")
          confirm.mockImplementationOnce(async () => {
            replace();
            return true;
          });
        if (kind === "active application")
          inventory.mockRejectedValueOnce(new Error("Active application"));
        const handler = createProductionAzureEnvironmentDelete({
          ...ports,
          verifiedArchive: archive
        });
        if (kind === "declined")
          await expect(handler.start(visible)).resolves.toEqual({
            kind: "settled-nonexecution"
          });
        else
          await expect(handler.start(visible)).rejects.toThrow(
            kind === "replacement" ?
              "target or immutable workflow changed"
            : "Active application"
          );
        expect(send).not.toHaveBeenCalled();
      }
    );
  }
);

it.each([
  ["invalid environment identity", "numeric Azure environment identity"],
  ["unreadable environment", "numeric Azure environment identity"],
  ["partial settings", "full Azure environment configuration"],
  ["truncated pagination", "full Azure environment configuration"],
  ["malformed settings", "ambiguous Azure environment settings"],
  ["duplicate settings", "ambiguous Azure environment settings"],
  ["an AWS role", "unambiguous Azure provider"],
  ["a shared archive", "dedicated state archive"],
  ["missing cluster configuration", "missing AZURE_AKS_CLUSTER_NAME"],
  ["the wrong tenant", "active Azure tenant"]
] as const)(
  "refuses %s before approval or reservation",
  async (scenario, diagnostic) => {
    await setup(
      async ({
        ports,
        archive,
        confirm,
        send,
        setEnvironment,
        setVariables
      }) => {
        let variables = settings;
        switch (scenario) {
          case "invalid environment identity":
            setEnvironment({ name: target.environment, id: "11" });
            break;
          case "unreadable environment":
            setEnvironment(null);
            break;
          case "partial settings":
            setVariables({
              variables,
              total_count: variables.length + 1
            });
            break;
          case "truncated pagination":
            setVariables({
              total_count: 101,
              variables: Array.from({ length: 101 }, (_, index) => ({
                name: `SETTING_${index}`,
                value: "placeholder"
              }))
            });
            break;
          case "malformed settings":
            setVariables({
              total_count: 1,
              variables: [{ name: "AZURE_TENANT_ID", value: 42 }]
            });
            break;
          case "duplicate settings":
            variables = [...settings, settings[0]];
            break;
          case "an AWS role":
            variables = [
              ...settings,
              { name: "AWS_ROLE_ARN", value: "aws-role" }
            ];
            break;
          case "a shared archive":
            variables = settings.map((variable) =>
              variable.name === "RADIUS_STATE_ARCHIVE" ?
                { ...variable, value: "different-archive" }
              : variable
            );
            break;
          case "missing cluster configuration":
            variables = settings.filter(
              ({ name }) => name !== "AZURE_AKS_CLUSTER_NAME"
            );
            break;
          case "the wrong tenant":
            archive.readAzureTenant = async () => "different-tenant";
            break;
        }
        if (variables !== settings)
          setVariables({ variables, total_count: variables.length });
        const handler = createProductionAzureEnvironmentDelete({
          ...ports,
          verifiedArchive: archive
        });
        await expect(handler.start(visible)).rejects.toThrow(diagnostic);
        await expect(handler.status(visible)).resolves.toEqual({
          kind: "not-found"
        });
        expect(confirm).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
      }
    );
  }
);

it("blocks fresh work with admission disabled even when archive recovery is configured", async () => {
  await setup(async ({ ports, archive, confirm, send }) => {
    const handler = createProductionAzureEnvironmentDelete({
      ...ports,
      admission: "disabled",
      verifiedArchive: archive
    });
    await expect(handler.start(visible)).resolves.toEqual({
      kind: "blocked",
      reason: "provider-contract-unverified"
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

it.each(["no login", "wrong executor", "changed login"] as const)(
  "denies authorization before resolving the provider with %s",
  async (scenario) => {
    await setup(async ({ ports, archive, confirm, send }) => {
      if (scenario === "wrong executor") {
        const executor = await ports.createExecutor(login);
        ports.createExecutor = async () => ({
          ...executor,
          login: "other"
        });
      } else {
        ports.selectedLogin = vi
          .fn<Ports["selectedLogin"]>(async () => "")
          .mockResolvedValueOnce(scenario === "no login" ? "" : login);
      }
      const handler = createProductionAzureEnvironmentDelete({
        ...ports,
        verifiedArchive: archive
      });
      await expect(handler.start(visible)).resolves.toEqual({
        kind: "unauthorized"
      });
      expect(confirm).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    });
  }
);

it.each([
  ["a missing account", null],
  ["a login-only response", { login }],
  ["a string account ID", { id: "17", login }],
  ["a fractional account ID", { id: 17.5, login }],
  ["an invalid numeric account ID", { id: 0, login }],
  ["an incomplete account", { id: 17 }],
  ["a different account", { id: 17, login: "other" }]
] as const)("does not authorize deletion from %s", async (_, account) => {
  await setup(async ({ ports, archive, confirm, send, setAccount }) => {
    setAccount(account);
    const handler = createProductionAzureEnvironmentDelete({
      ...ports,
      verifiedArchive: archive
    });
    await expect(handler.start(visible)).resolves.toEqual({
      kind: "unauthorized"
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

it("rejects a repository URL before consulting the selected GitHub account", async () => {
  await setup(async ({ ports, archive, confirm, send }) => {
    const selectedLogin = vi.fn(ports.selectedLogin);
    const handler = createProductionAzureEnvironmentDelete({
      ...ports,
      selectedLogin,
      verifiedArchive: archive
    });
    await expect(
      handler.start({ ...visible, repo: `https://github.com/${target.repo}` })
    ).resolves.toEqual({ kind: "unauthorized" });
    expect(selectedLogin).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

it("allows fresh approval after an HTTP refusal proves that dispatch did not execute", async () => {
  await setup(async ({ ports, archive, confirm, send }) => {
    send.mockReturnValueOnce({
      code: 1,
      stdout: "HTTP/2 422\n\n{}",
      stderr: ""
    });
    const handler = createProductionAzureEnvironmentDelete({
      ...ports,
      verifiedArchive: archive
    });
    await expect(handler.start(visible)).resolves.toEqual({
      kind: "settled-nonexecution"
    });
    expect(send).toHaveBeenCalledTimes(1);
    await expect(handler.retry(visible)).resolves.toEqual({
      kind: "completed"
    });
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(confirm.mock.calls[0]).not.toEqual(confirm.mock.calls[1]);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

it.each([
  ["truncated JSON", 'HTTP/2 200\n\n{"workflow_run_id":', false, 0],
  ["a nonnumeric receipt", 'HTTP/2 200\n\n{"workflow_run_id":"99"}', false, 0],
  ["an invalid receipt ID", 'HTTP/2 200\n\n{"workflow_run_id":0}', false, 0],
  [
    "a success response from a failed command",
    'HTTP/2 200\n\n{"workflow_run_id":99}',
    false,
    1
  ],
  ["a timed-out refusal", "HTTP/2 422\n\n{}", true, 0]
] as const)("retains the claim after %s", async (_, stdout, timedOut, code) => {
  await setup(async ({ ports, archive, send }) => {
    send.mockReturnValueOnce({
      code,
      stdout,
      stderr: "",
      timedOut
    });
    const handler = createProductionAzureEnvironmentDelete({
      ...ports,
      verifiedArchive: archive
    });
    await expect(handler.start(visible)).resolves.toEqual({
      kind: "unresolved",
      phase: "send"
    });
    await expect(handler.retry(visible)).resolves.toEqual({
      kind: "unresolved",
      phase: "send"
    });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

it("does not ask for archive proof when an accepted run fails exact identity checks", async () => {
  await setup(async ({ ports, archive, send, readRun }) => {
    readRun(() => ({ id: 99, run_attempt: 2 }));
    const observeRun = vi.spyOn(archive, "observeRun");
    const handler = createProductionAzureEnvironmentDelete({
      ...ports,
      verifiedArchive: archive
    });
    await expect(handler.start(visible)).resolves.toEqual({
      kind: "unresolved",
      phase: "save"
    });
    expect(observeRun).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });
});

it("retains the received run if the selected account's numeric identity changes after dispatch", async () => {
  await setup(async ({ ports, archive, send, setAccount }) => {
    send.mockImplementationOnce(() => {
      setAccount({ login, id: 18 });
      return {
        code: 0,
        stdout: 'HTTP/2 200\n\n{"workflow_run_id":99}',
        stderr: ""
      };
    });
    const observeRun = vi.spyOn(archive, "observeRun");
    const handler = createProductionAzureEnvironmentDelete({
      ...ports,
      verifiedArchive: archive
    });
    await expect(handler.start(visible)).resolves.toEqual({
      kind: "unresolved",
      phase: "save"
    });
    expect(observeRun).not.toHaveBeenCalled();
    setAccount({ login, id: 17 });
    await expect(handler.recover(visible)).resolves.toEqual({
      kind: "completed"
    });
    expect(observeRun).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

it("binds the older resource-group setting when Azure has no AKS-specific value", async () => {
  await setup(async ({ ports, archive, confirm, setVariables }) => {
    const variables = [
      ...settings.filter(({ name }) => name !== "AZURE_AKS_RESOURCE_GROUP"),
      { name: "AZURE_RESOURCE_GROUP", value: "legacy-group" }
    ];
    setVariables({ variables, total_count: variables.length });
    const handler = createProductionAzureEnvironmentDelete({
      ...ports,
      verifiedArchive: archive
    });
    await expect(handler.start(visible)).resolves.toEqual({
      kind: "completed"
    });
    expect(confirm).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('"resourceGroup": "legacy-group"')
    );
  });
});

it("settles without sending when the selected account changes during approval", async () => {
  await setup(async ({ ports, archive, confirm, send }) => {
    const selected = vi.fn(ports.selectedLogin);
    ports.selectedLogin = selected;
    confirm.mockImplementationOnce(async () => {
      selected.mockResolvedValueOnce("");
      return true;
    });
    const handler = createProductionAzureEnvironmentDelete({
      ...ports,
      verifiedArchive: archive
    });
    await expect(handler.start(visible)).rejects.toThrow(
      "selected account or repository changed"
    );
    await expect(handler.status(visible)).resolves.toEqual({
      kind: "settled-nonexecution"
    });
    expect(send).not.toHaveBeenCalled();
  });
});

it("settles without sending when the immutable ref changes during approval", async () => {
  await setup(async ({ ports, archive, confirm, send, moveTag }) => {
    confirm.mockImplementationOnce(async () => {
      moveTag();
      return true;
    });
    const handler = createProductionAzureEnvironmentDelete({
      ...ports,
      verifiedArchive: archive
    });
    await expect(handler.start(visible)).rejects.toThrow(
      "approved Azure target or immutable workflow changed"
    );
    await expect(handler.status(visible)).resolves.toEqual({
      kind: "settled-nonexecution"
    });
    expect(send).not.toHaveBeenCalled();
  });
});
