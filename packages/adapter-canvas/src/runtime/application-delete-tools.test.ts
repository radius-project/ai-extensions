import { renderImmutableDeleteBundle } from "@radius-project/adapter-shared";
import { expect, it, vi } from "vitest";
import {
  approved,
  file,
  fixture,
  login,
  ok,
  proof,
  readTemplate,
  row,
  target
} from "../../test/support/server/application-delete-fixture.js";
import { createApplicationDeleteTools } from "./application-delete-tools.js";
import { createSelectedDeleteRecoveryGitHub } from "../server/services/guarded-application-delete.js";

type Ports = Parameters<typeof createApplicationDeleteTools>[0];
const source = "a".repeat(40);
const commit = "b".repeat(40);
const root = `/repos/${target.repo}`;
const runUrl = `${root}/actions/runs/99`;
const receipt = {
  id: 99,
  repository: { id: 5 },
  workflow_id: 21,
  head_sha: commit,
  run_attempt: 1,
  event: "workflow_dispatch",
  path: ".github/workflows/delete-application.yml",
  display_title: "Radius - Delete dev [radius:v1 app=todo] dep-fixture"
};
const request = { ...target, selection: approved, force: false };

async function setup(
  test: (data: {
    ports: Ports;
    confirm: ReturnType<typeof vi.fn<NonNullable<Ports["confirm"]>>>;
    send: ReturnType<typeof vi.fn>;
    abort: AbortController;
    context: Parameters<
      ReturnType<typeof createApplicationDeleteTools>["status"]
    >[1];
    respond(path: string, value: unknown): void;
    setRow(value: typeof row): void;
  }) => Promise<void>
) {
  await fixture(async ({ ports, run }) => {
    const { tag, workflows } = await renderImmutableDeleteBundle(
      target.environment,
      source,
      "azure",
      (_repo, path) => readTemplate(path.replace(".github/extension/", ""))
    );
    const envWorkflow = ".github/workflows/delete-environment.yml";
    const replies = new Map<string, unknown>([
      [
        `${root}/releases/tags/${tag}`,
        { tag_name: tag, draft: false, immutable: true }
      ],
      [
        `${root}/git/ref/tags/${tag}`,
        { ref: `refs/tags/${tag}`, object: { type: "commit", sha: commit } }
      ],
      [
        `${root}/actions/workflows/delete-environment.yml`,
        { state: "active", id: 22, path: envWorkflow }
      ],
      [runUrl, { ...receipt, status: "in_progress" }]
    ]);
    const send = vi.fn((_body: unknown) => ({
      code: 0,
      stdout: 'HTTP/2 200\n\n{"workflow_run_id":99}',
      stderr: ""
    }));
    const base = run.getMockImplementation();
    if (!base) throw new Error("Missing GitHub fixture.");
    run.mockImplementation(async (args, options) => {
      if (args.includes("POST")) return send(JSON.parse(options?.stdin ?? ""));
      const path = args[1];
      if (replies.has(path)) return ok(replies.get(path));
      if (path.startsWith(`${root}/contents/`)) {
        const location = path.split("/contents/")[1].split("?")[0];
        if (path.includes("?ref="))
          return ok(
            file(location, workflows[location.split("/").at(-1) ?? ""])
          );
        return ok({ path: location, type: "file" });
      }
      if (path.endsWith("action.yml") || path.includes("action.yml?ref="))
        return ok(
          file(
            path.split("/contents/")[1].split("?")[0],
            "runs:\n  using: node24\n  main: index.js"
          )
        );
      return base(args, options);
    });
    const abort = new AbortController();
    const context = {
      signal: abort.signal,
      requestId: "host-call",
      assertCurrent: vi.fn()
    };
    const confirm = vi.fn<NonNullable<Ports["confirm"]>>(
      async ({ approvalId }) => ({
        approvalId,
        approved: true
      })
    );
    let current = row;
    await test({
      ports: {
        ...ports,
        resolveDeploymentWith: () => async () => current,
        resolveTarget: async (target) => ({ ...target }),
        confirm,
        reportError: vi.fn()
      },
      context,
      abort,
      confirm,
      send,
      respond: (path, value) => replies.set(path, value),
      setRow: (value) => {
        current = value;
      }
    });
  });
}

it("binds ordinary and separate force approvals to the exact failed run, proof, and workflow", async () => {
  await setup(async ({ ports, context, setRow, confirm, send }) => {
    setRow({ ...row, status: "delete-failed" });
    await expect(
      createApplicationDeleteTools(ports).delete(
        { ...request, force: true },
        context
      )
    ).resolves.toMatchObject({ kind: "accepted", runId: 99 });
    expect(confirm.mock.calls.map(([approval]) => approval)).toEqual(
      ["delete", "force"].map((kind) => ({
        kind,
        requestId: "host-call",
        approvalId: JSON.stringify(["host-call", "dep-fixture", kind]),
        correlationId: "dep-fixture",
        target,
        accountId: 17,
        repositoryId: 5,
        login,
        identity: { ...approved, forceProof: proof },
        workflow: {
          ref: expect.stringMatching(/^refs\/tags\//u),
          commit,
          id: 21
        }
      }))
    );
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        inputs: expect.objectContaining({
          force: true,
          approved_deployment_id: "42",
          approved_run_id: "7",
          approved_force_proof: `${proof.artifactId}:${proof.digest}`
        })
      })
    );
  });
});

it.each([
  "decline",
  "force decline",
  "cancel",
  "account drift",
  "repository drift",
  "target drift",
  "stale force",
  "workflow drift",
  "registration drift"
] as const)("dispatches nothing on %s", async (scenario) => {
  await setup(
    async ({ ports, context, setRow, abort, confirm, respond, send }) => {
      const force = scenario === "force decline" || scenario === "stale force";
      if (force) setRow({ ...row, status: "delete-failed" });
      confirm.mockImplementation(async ({ kind, workflow, approvalId }) => {
        if (scenario === "cancel") abort.abort(new Error("Cancelled"));
        if (scenario === "account drift")
          ports.readDeleteLogin = async () => "another";
        if (scenario === "target drift") setRow({ ...row, deploymentId: "43" });
        if (scenario === "repository drift")
          respond(root, {
            id: 8,
            full_name: target.repo,
            default_branch: "main"
          });
        if (scenario === "registration drift")
          respond(`${root}/actions/workflows/delete-application.yml`, {
            id: 24,
            state: "active",
            path: ".github/workflows/delete-application.yml"
          });
        if (scenario === "stale force" && kind === "force")
          respond(`${root}/actions/runs/7`, { id: 7, run_attempt: 2 });
        if (scenario === "workflow drift")
          respond(
            `${root}/releases/tags/${workflow.ref.replace("refs/tags/", "")}`,
            { immutable: false }
          );
        return {
          approvalId,
          approved:
            scenario !== "decline" &&
            !(scenario === "force decline" && kind === "force")
        };
      });
      await expect(
        createApplicationDeleteTools(ports).delete(
          { ...request, force },
          context
        )
      ).rejects.toThrow();
      expect(send).not.toHaveBeenCalled();
    }
  );
});

it("fails closed when the host cannot independently approve", async () => {
  await setup(async ({ ports, context, send }) => {
    const { createExecutor } = ports;
    ports.confirm = undefined;
    ports.createExecutor = vi.fn(createExecutor);
    await expect(
      createApplicationDeleteTools(ports).delete(request, context)
    ).resolves.toMatchObject({ kind: "refused" });
    expect(ports.createExecutor).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

it.each([
  ["shutdown", "runtime has shut down"],
  ["invalid repo", "exact GitHub application target"],
  ["dot path", "exact GitHub application target"],
  ["missing environment", "exact GitHub application target"],
  ["missing application", "exact GitHub application target"],
  ["missing login", "Select a GitHub account"],
  ["wrong executor", "selected GitHub account changed"],
  ["invalid recovery ID", "exact GitHub delete run ID"]
] as const)(
  "refuses %s before approval or dispatch",
  async (scenario, reason) => {
    await setup(async ({ ports, context, confirm, send }) => {
      if (scenario === "shutdown") ports.isShuttingDown = () => true;
      if (scenario === "missing login") ports.readDeleteLogin = async () => "";
      if (scenario === "wrong executor") {
        const createExecutor = ports.createExecutor;
        ports.createExecutor = async (login) => ({
          ...(await createExecutor(login)),
          login: "other"
        });
      }
      ports.resolveTarget = async (target) => ({
        ...target,
        repo:
          scenario === "invalid repo" ? "https://example.test/octo/todo"
          : scenario === "dot path" ? "octo/.."
          : target.repo,
        environment:
          scenario === "missing environment" ? "" : target.environment,
        application:
          scenario === "missing application" ? "" : target.application
      });
      const tools = createApplicationDeleteTools(ports);
      await expect(
        scenario === "invalid recovery ID" ?
          tools.reconcile(target, 0, context)
        : tools.delete(request, context)
      ).rejects.toThrow(reason);
      expect(confirm).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    });
  }
);

it("stops a force evidence read when the invocation is cancelled", async () => {
  await setup(async ({ ports, context, setRow, abort, confirm, send }) => {
    setRow({ ...row, status: "delete-failed" });
    const unsubscribe = vi.fn();
    ports.onExecutionShutdown = () => {
      abort.abort();
      return unsubscribe;
    };
    await expect(
      createApplicationDeleteTools(ports).delete(
        { ...request, force: true },
        context
      )
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(confirm).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

it("does not allow a cached ordinary approval to authorize force", async () => {
  await setup(async ({ ports, context, setRow, confirm, send }) => {
    setRow({ ...row, status: "delete-failed" });
    let response: { approvalId: string; approved: boolean } | undefined;
    confirm.mockImplementation(async ({ approvalId }) => {
      response ??= { approvalId, approved: true };
      return response;
    });
    await expect(
      createApplicationDeleteTools(ports).delete(
        { ...request, force: true },
        context
      )
    ).rejects.toThrow("not separately approved");
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
  });
});

it("refuses a non-boolean force value instead of coercing it", async () => {
  await setup(async ({ ports, context, confirm, send }) => {
    await expect(
      createApplicationDeleteTools(ports).delete(
        { ...request, force: "false" },
        context
      )
    ).resolves.toMatchObject({ kind: "refused" });
    expect(confirm).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

it("never resends during reconciliation and permits a newer deployment record after settlement", async () => {
  await setup(async ({ ports, context, setRow, confirm, respond, send }) => {
    const tools = createApplicationDeleteTools(ports);
    await expect(tools.delete(request, context)).resolves.toMatchObject({
      kind: "accepted"
    });
    const deployGitHub = createSelectedDeleteRecoveryGitHub(
      await ports.createExecutor(login)
    );
    await expect(
      ports.recovery.reserveMutation(target, deployGitHub)
    ).resolves.toBeNull();
    respond(runUrl, { ...receipt, status: "completed", conclusion: "failure" });
    const restarted = createApplicationDeleteTools(ports);
    await expect(restarted.status(target, context)).resolves.toMatchObject({
      run: { id: 99, terminal: true },
      settled: false
    });
    await expect(
      restarted.reconcile(target, 100, context)
    ).resolves.toMatchObject({
      run: null,
      settled: false
    });
    await expect(
      restarted.reconcile(target, 99, context)
    ).resolves.toMatchObject({ settled: true });
    await expect(restarted.status(target, context)).resolves.toBeNull();
    expect(send).toHaveBeenCalledOnce();
    respond(`${root}/deployments?environment=dev&per_page=1`, [
      { id: 43, environment: "dev" }
    ]);
    await expect(restarted.delete(request, context)).resolves.toMatchObject({
      kind: "refused",
      error: expect.stringContaining("Do not redeploy")
    });
    expect(send).toHaveBeenCalledOnce();
    const fresh = {
      ...approved,
      deploymentId: "44",
      runUrl: `https://github.com/${target.repo}/actions/runs/10`
    };
    const releaseDeploy = await ports.recovery.reserveMutation(
      target,
      deployGitHub
    );
    if (!releaseDeploy)
      throw new Error("The settled claim still blocks deploy.");
    try {
      setRow({ ...row, ...fresh });
      respond(`${root}/deployments?environment=dev&per_page=1`, [
        { id: 44, environment: "dev" }
      ]);
    } finally {
      releaseDeploy();
    }
    await expect(
      restarted.delete(
        { ...request, selection: fresh },
        { ...context, requestId: "fresh-call" }
      )
    ).resolves.toMatchObject({ kind: "accepted" });
    expect(confirm).toHaveBeenLastCalledWith(
      expect.objectContaining({
        requestId: "fresh-call",
        identity: expect.objectContaining({ deploymentId: "44", runId: 10 })
      }),
      context.signal
    );
    expect(send).toHaveBeenCalledTimes(2);
  });
});

it("keeps the claim when reconciliation is cancelled during the final account lookup", async () => {
  await setup(async ({ ports, context, abort, respond, send }) => {
    const tools = createApplicationDeleteTools(ports);
    await expect(tools.delete(request, context)).resolves.toMatchObject({
      kind: "accepted"
    });
    respond(runUrl, { ...receipt, status: "completed", conclusion: "failure" });
    const createExecutor = ports.createExecutor;
    ports.createExecutor = async (login) => {
      const executor = await createExecutor(login);
      let observedRun = false;
      return {
        ...executor,
        async run(args, options) {
          const result = await executor.run(args, options);
          if (args[1] === runUrl) observedRun = true;
          if (observedRun && args[1] === "/user") abort.abort();
          return result;
        }
      };
    };
    await expect(tools.reconcile(target, 99, context)).rejects.toMatchObject({
      name: "AbortError"
    });
    ports.createExecutor = createExecutor;
    await expect(
      tools.status(target, { ...context, signal: new AbortController().signal })
    ).resolves.toMatchObject({
      run: { id: 99, terminal: true },
      settled: false
    });
    expect(send).toHaveBeenCalledOnce();
  });
});

it("refuses another account's explicit recovery but allows automatic settlement without dispatch", async () => {
  await setup(async ({ ports, context, respond, send, confirm }) => {
    const tools = createApplicationDeleteTools(ports);
    await expect(tools.delete(request, context)).resolves.toMatchObject({
      kind: "accepted"
    });
    respond(runUrl, { ...receipt, status: "completed", conclusion: "failure" });
    const createExecutor = ports.createExecutor;
    const otherLogin = "another";
    ports.readDeleteLogin = async () => otherLogin;
    ports.createExecutor = async () => ({
      ...(await createExecutor(login)),
      login: otherLogin
    });
    respond("/user", { id: 18, login: otherLogin });
    await expect(tools.reconcile(target, 99, context)).rejects.toThrow(
      "original GitHub account"
    );
    await expect(tools.delete(request, context)).resolves.toMatchObject({
      kind: "refused",
      error: expect.stringContaining("The original delete workflow finished")
    });
    await expect(tools.status(target, context)).resolves.toBeNull();
    expect(confirm).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
  });
});

it("retains a lost receipt until the original account reconciles its exact run without sending again", async () => {
  await setup(async ({ ports, context, respond, send, confirm }) => {
    const createExecutor = ports.createExecutor;
    let driftDuringRead = false;
    ports.createExecutor = async (login) => {
      const executor = await createExecutor(login);
      return {
        ...executor,
        errorMessage: () => "redacted observation failure",
        async run(args, options) {
          if (args[1]?.includes("/actions/workflows/21/runs?"))
            throw new Error("Run history unavailable.");
          const result = await executor.run(args, options);
          if (driftDuringRead && args[1] === runUrl)
            respond("/user", { id: 18, login });
          return result;
        }
      };
    };
    send.mockImplementationOnce(() => {
      throw new Error("Response lost.");
    });
    const dispatched = await createApplicationDeleteTools(ports).delete(
      request,
      context
    );
    expect(dispatched).toMatchObject({
      kind: "uncertain",
      correlationId: "dep-fixture"
    });
    expect(ports.reportError).toHaveBeenCalledWith(
      "redacted observation failure"
    );
    const restarted = createApplicationDeleteTools(ports);
    respond("/user", { id: 18, login });
    await expect(restarted.reconcile(target, 99, context)).rejects.toThrow(
      "original GitHub account"
    );
    respond("/user", { id: 17, login });
    respond(runUrl, {
      ...receipt,
      actor: { id: 17 },
      status: "completed",
      conclusion: "failure",
      created_at: new Date(ports.now()).toISOString()
    });
    driftDuringRead = true;
    await expect(restarted.reconcile(target, 99, context)).rejects.toThrow(
      "account changed during recovery"
    );
    driftDuringRead = false;
    respond("/user", { id: 17, login });
    await expect(
      restarted.reconcile(target, 99, context)
    ).resolves.toMatchObject({ settled: true });
    expect(send).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledOnce();
  });
});
