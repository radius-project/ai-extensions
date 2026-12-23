import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ChildProcess,
  execFileSync,
  execFile,
  spawnSync
} from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createWorkflowObservationScope } from "@radius-project/adapter-shared";
import { hashAppBicep } from "../../../src/app-bicep-hash.js";
import { setSessionPromptHandler } from "../../../src/server.js";
import type {
  DeployMonitorRequest,
  WorkflowObservationScope,
  buildGraphViaRad
} from "@radius-project/adapter-shared";
import { createEnvironmentExecutionOwner } from "../../../src/runtime/environment-execution-owner.js";
import { createTestCanvasServerRuntime } from "../../support/server/production-runtime.js";
import { createTestDeploymentRuntime } from "../../support/server/deployment-runtime.js";
import { createDeferred } from "../../support/browser/fakes.js";
import type { CanvasServerEntry } from "../../../src/server/types.js";
import { redactCredentials } from "@radius-project/core";
import { github } from "../../../src/gh.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  try {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  } finally {
    vi.restoreAllMocks();
  }
});

function harness(
  abandonment = false,
  graphBuild?: typeof buildGraphViaRad,
  awsEnabled = false
) {
  // The branch has no stage record unless a test sets one.
  const modelSources = new Map<string, string | null | Error>([
    [".radius/app.origin.json", null]
  ]);
  let trackedApplication = "another-app";
  let trackedRunId = 31;
  const finished = createDeferred<void>();
  const graphRecovery = createDeferred<{ error?: unknown }>();
  const sendRepair = vi.fn(async () => {});
  let terminal: "success" | "failed" = "success";
  let request: DeployMonitorRequest | undefined;
  let observation: WorkflowObservationScope | undefined;
  const resolveDeployment = vi.fn(async () => null);
  const deployment = createTestDeploymentRuntime({
    awsEnabled,
    resolveDeployment,
    createExecution: (_invocation, _workspace, plannedGraph) => {
      observation = createWorkflowObservationScope(() => {
        throw new Error("Unexpected artifact read");
      });
      return {
        observation,
        monitor: {
          async run(input) {
            request = input;
            if (graphBuild) {
              if (!plannedGraph)
                throw new Error("Missing Canvas graph recovery");
              try {
                const resources = await plannedGraph.recover(input);
                if (resources) input.entry.state.deployingResources = resources;
                input.log("Graph recovery finished");
                graphRecovery.resolve({});
              } catch (error) {
                graphRecovery.resolve({ error });
                throw error;
              }
            }
            await finished.promise;
            input.entry.state.deployStatus = terminal;
            if (terminal === "failed")
              input.entry.state.deployError = "Model failed";
          }
        }
      };
    },
    delivery: {
      sendRepair,
      redactDiagnostic: redactCredentials,
      reportDiagnostic: () => {}
    }
  });
  const cli = vi.fn<
    NonNullable<Parameters<typeof createTestCanvasServerRuntime>[0]["cliExec"]>
  >((command, args, _options, callback) => {
    if (command === "git") {
      return execFile(
        command,
        args,
        { timeout: 5000 },
        (error, stdout, stderr) => callback(error, stdout, stderr)
      );
    }
    const endpoint = args
      .find((arg) => /^\/?repos\//.test(arg))
      ?.replace(/^\/?/, "/");
    const graphRevision = "a".repeat(40);
    if (
      endpoint?.match(
        /^\/repos\/acme\/(?:widgets|other)\/commits\/(?:feature|a{40})$/
      )
    ) {
      callback(null, JSON.stringify({ sha: graphRevision }), "");
      return new ChildProcess();
    }
    const model = endpoint?.match(
      /^\/repos\/acme\/(?:widgets|other)\/contents\/(.+)\?ref=(?:feature|a{40})$/
    )?.[1];
    if (model && modelSources.has(model)) {
      const source = modelSources.get(model);
      callback(
        source instanceof Error ? source
        : source === null ? new Error("Not Found")
        : null,
        typeof source === "string" ?
          JSON.stringify({
            content: Buffer.from(source).toString("base64"),
            encoding: "base64",
            size: Buffer.byteLength(source)
          })
        : "",
        source === null ? "gh: Not Found (HTTP 404)" : ""
      );
      return new ChildProcess();
    }
    if (!abandonment) throw new Error("Unexpected external command");
    let output: string;
    if (
      endpoint ===
      "/repos/acme/widgets/environments/production/variables?per_page=100"
    )
      output = "";
    else if (
      endpoint ===
      "/repos/acme/widgets/deployments?per_page=100&environment=production"
    )
      output = `failed-delete-${trackedRunId}`;
    else if (
      endpoint ===
      `/repos/acme/widgets/deployments/failed-delete-${trackedRunId}/statuses?per_page=1`
    )
      output = `failure\thttps://github.com/acme/widgets/actions/runs/${trackedRunId}\t`;
    else if (endpoint === `/repos/acme/widgets/actions/runs/${trackedRunId}`)
      output = ".github/workflows/delete-application.yml\tcompleted\tfailure";
    else if (
      endpoint ===
      `/repos/acme/widgets/actions/runs/${trackedRunId}/artifacts?per_page=100`
    )
      output = JSON.stringify({
        artifacts: [
          {
            id: trackedRunId,
            name: "rad-delete-result",
            workflow_run: { id: trackedRunId }
          }
        ]
      });
    else if (args[0] === "run" && args[1] === "download") {
      writeFileSync(
        join(args[args.indexOf("--dir") + 1], "rad-delete-result.json"),
        JSON.stringify({
          resourceType: "application",
          name: trackedApplication
        })
      );
      output = "";
    } else if (
      endpoint ===
        `/repos/acme/widgets/deployments/failed-delete-${trackedRunId}/statuses` &&
      args.includes("POST")
    )
      output = "";
    else
      throw new Error(
        `Unexpected abandonment command: ${JSON.stringify(args)}`
      );
    callback(
      null,
      args.includes("--include") ? `HTTP/2 200\n\n${output}` : output,
      ""
    );
    return new ChildProcess();
  });
  const executionOwner = createEnvironmentExecutionOwner();
  const server = createTestCanvasServerRuntime({
    executionOwner,
    deploymentRuntime: deployment,
    buildGraphViaRad: graphBuild,
    cliExec: cli
  });
  cleanups.push(async () => {
    finished.resolve();
    await deployment.owner.shutdown(1000);
    await Promise.all(
      [...server.servers.keys()].map((id) => server.stopServer(id, true))
    );
  });
  return {
    server,
    deployment,
    executionOwner,
    finished,
    graphRecovery,
    sendRepair,
    cli,
    modelSources,
    resolveDeployment,
    trackApplication(application: string) {
      trackedApplication = application;
      trackedRunId++;
    },
    request() {
      return request;
    },
    fail() {
      terminal = "failed";
    },
    observation() {
      if (!observation) throw new Error("Deployment not started");
      return observation;
    },
    log(message: string) {
      if (!request) throw new Error("Deployment not started");
      request.log(message);
    }
  };
}

async function post(entry: CanvasServerEntry, route: string, payload: object) {
  return fetch(`${entry.baseUrl}${route}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: entry.baseUrl,
      "Sec-Fetch-Site": "same-origin",
      "X-Radius-Mutation-Nonce": String(entry.state.browserMutationNonce || "")
    },
    body: JSON.stringify(payload)
  });
}

const target = {
  appFile: ".radius/app.bicep",
  targetRepo: "acme/widgets",
  repo: "acme/widgets",
  branch: "feature",
  environment: "production",
  application: "widgets"
};

describe("shared deployment runtime through production Canvas HTTP", () => {
  it("refuses application deletion when only the execution owner has stopped", async () => {
    const h = harness();
    const entry = await h.server.getOrCreateServer("panel", "deploying");
    await h.executionOwner.shutdown();
    expect(h.executionOwner.isShuttingDown()).toBe(true);
    expect(h.deployment.owner.isShuttingDown()).toBe(false);

    const response = await post(entry, "/api/delete-deployment", {
      ...target,
      deploymentId: "42",
      provider: "azure",
      runAttempt: 1,
      runUrl: `https://github.com/${target.repo}/actions/runs/42`,
      deleteLogin: "fixture"
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "The Radius deletion runtime has shut down."
    });
    expect(h.cli).not.toHaveBeenCalled();
  });

  it("keeps an explicit target visible from a different ambient repository until context changes", async () => {
    const h = harness();
    const entry = await h.server.getOrCreateServer("panel", "deploying");
    entry.state.contextRepo = "acme/ambient";
    entry.state.contextBranch = "feature";
    expect((await post(entry, "/api/deploy", target)).status).toBe(200);
    for (let poll = 0; poll < 2; poll++) {
      const response = await fetch(`${entry.baseUrl}/api/deploy-status`);
      expect(await response.json()).toMatchObject({
        attempt: { targetRepo: target.repo }
      });
    }
    entry.state.contextRepo = "acme/new-context";
    const response = await fetch(`${entry.baseUrl}/api/deploy-status`);
    expect(await response.json()).toMatchObject({ attempt: null });
    expect(h.deployment.owner.lookup().kind).toBe("found");
  });

  it("clears projected defaults before a new deployment after switching repositories", async () => {
    const h = harness(false, undefined, true);
    const entry = await h.server.getOrCreateServer("panel", "deploying");
    entry.state.contextRepo = target.repo;
    entry.state.plannedRepo = target.repo;
    expect(
      (
        await post(entry, "/api/deploy", {
          ...target,
          provider: "aws",
          appFile: "models/old.bicep"
        })
      ).status
    ).toBe(200);
    expect(entry.state.deployProvider).toBe("aws");
    entry.state.contextRepo = "acme/other";
    // Admission itself must reconcile context; no preceding status poll.
    const missingEnvironment = await post(entry, "/api/deploy", {
      branch: "feature"
    });
    expect(missingEnvironment.status).toBe(400);
    expect(entry.state.envName).toBeUndefined();
    expect(entry.state.deployProvider).toBeUndefined();
    expect(entry.state.appFile).toBeUndefined();
    h.modelSources.set(".radius/app.bicep", null);
    const next = await post(entry, "/api/deploy", {
      branch: "feature",
      environment: "staging"
    });
    expect(next.status, await next.clone().text()).toBe(200);
    expect(h.request()).toMatchObject({
      repo: "acme/other",
      provider: "azure",
      appFile: "app.bicep"
    });
    expect(entry.state.deployAttempt?.environment).toBe("staging");
  });

  it.each(["workspace", "remote", "missing workspace"] as const)(
    "binds fresh-panel graph recovery to the admitted %s model",
    async (source) => {
      const workspace = mkdtempSync(join(tmpdir(), "radius-deploy-graph-"));
      const build = vi
        .fn<typeof buildGraphViaRad>()
        .mockResolvedValue([
          { id: "web", name: "web", type: "Radius.Compute/containers" }
        ]);
      const h = harness(false, build);
      h.modelSources.set("models/custom.bicep", "selected model");
      h.modelSources.set("models/bicepconfig.json", null);
      cleanups.push(async () => {
        h.finished.resolve();
        await h.deployment.owner.shutdown(1000);
        rmSync(workspace, { recursive: true, force: true });
      });
      mkdirSync(join(workspace, "models"));
      execFileSync("git", ["init", "--initial-branch=feature"], {
        cwd: workspace,
        stdio: "ignore"
      });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Radius Fixture",
          "-c",
          "user.email=radius-fixture@example.invalid",
          "-c",
          "commit.gpgSign=false",
          "commit",
          "--allow-empty",
          "--no-verify",
          "-m",
          "fixture"
        ],
        { cwd: workspace, stdio: "ignore" }
      );
      writeFileSync(join(workspace, "app.bicep"), "wrong default model");
      if (source === "workspace")
        writeFileSync(
          join(workspace, "models", "custom.bicep"),
          "selected model"
        );
      vi.spyOn(github, "getContent").mockImplementation(async (apiPath) => {
        if (
          apiPath ===
          "/repos/acme/widgets/contents/models/custom.bicep?ref=feature"
        )
          return "selected model";
        if (
          apiPath ===
          "/repos/acme/widgets/contents/models/bicepconfig.json?ref=feature"
        )
          return null;
        if (
          apiPath ===
          "/repos/radius-project/resource-types-contrib/contents/recipe-packs/azure-aks/azure-aks.bicep?ref=main"
        )
          return "param environment string";
        throw new Error(`Unexpected graph source read: ${apiPath}`);
      });
      const entry = await h.server.getOrCreateServer("panel", "deploying");
      if (source !== "remote")
        Object.assign(entry.state, {
          workspacePath: workspace,
          workspaceRepo: target.repo,
          workspaceBranch: target.branch
        });
      expect(
        (
          await post(entry, "/api/deploy", {
            ...target,
            appFile: "models/custom.bicep"
          })
        ).status
      ).toBe(200);
      const recovery = await h.graphRecovery.promise;
      if ("error" in recovery) throw recovery.error;
      if (source === "missing workspace") {
        expect(entry.state.deployingResources).toEqual([]);
        expect(entry.state.deployLogs?.join("\n")).toContain(
          "models/custom.bicep not present"
        );
        expect(build).not.toHaveBeenCalled();
        expect(h.cli.mock.calls.map(([command]) => command)).toEqual([
          "git",
          "git"
        ]);
        expect(entry.state.plannedResources).toBeUndefined();
        return;
      }
      expect(
        entry.state.deployingResources,
        entry.state.deployLogs?.join("\n")
      ).toMatchObject([{ name: "web", deployStatus: "pending" }]);
      expect(build).toHaveBeenCalledExactlyOnceWith(
        "selected model",
        "models/custom.bicep",
        expect.any(Object)
      );
      expect(
        h.cli.mock.calls.some(([, args]) =>
          args.includes(
            `/repos/acme/widgets/contents/models/custom.bicep?ref=${"a".repeat(40)}`
          )
        )
      ).toBe(source !== "workspace");
      expect(entry.state.plannedResources).toBeUndefined();
    }
  );

  it("reattaches a reused panel to the current repository's tool-started deployment", async () => {
    const h = harness();
    const entry = await h.server.getOrCreateServer("panel", "deploying");
    entry.state.contextRepo = target.repo;
    expect((await post(entry, "/api/deploy", target)).status).toBe(200);
    const first = h.deployment.owner.lookup();
    if (first.kind !== "found") throw new Error("Missing first deployment");
    const second = await h.deployment.start({
      repo: "acme/other",
      branch: "feature",
      environment: "production"
    });
    if (!second.ok) throw new Error(second.error);
    entry.state.contextRepo = "acme/other";
    for (let poll = 0; poll < 2; poll++) {
      const response = await fetch(`${entry.baseUrl}/api/deploy-status`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        attempt: { id: second.invocation.attemptId, targetRepo: "acme/other" }
      });
    }
    first.invocation.state.deployError = "previous repository";
    h.deployment.owner.publish(first.invocation);
    expect(entry.state.deployError).toBe(second.invocation.state.deployError);
    expect(first.invocation.signal.aborted).toBe(false);
    expect(second.invocation.signal.aborted).toBe(false);
  });

  it.each(["app.bicep", ".radius/app.bicep", null])(
    "resolves the selected branch model through real HTTP (%s)",
    async (appFile) => {
      const h = harness();
      h.modelSources.set(
        ".radius/app.bicep",
        appFile === ".radius/app.bicep" ? "managed model" : null
      );
      const entry = await h.server.getOrCreateServer("panel", "deploying");
      const response = await post(entry, "/api/deploy", {
        ...target,
        appFile: undefined
      });
      expect(response.status, await response.clone().text()).toBe(200);
      expect(h.request()?.appFile).toBe(appFile || "app.bicep");
      expect(entry.state.deployAttempt?.appFile).toBe(appFile || "app.bicep");
      expect(entry.state.deployParams).not.toHaveProperty("appFile");
    }
  );

  it("carries the selected model from Canvas into the shared execution request", async () => {
    const h = harness();
    const entry = await h.server.getOrCreateServer("panel", "deploying");
    const response = await post(entry, "/api/deploy", {
      ...target,
      appFile: "models/custom.bicep"
    });
    expect(response.status).toBe(200);
    await response.json();
    expect(h.request()?.appFile).toBe("models/custom.bicep");
  });

  it("fails closed on a real model read error before creating owned execution", async () => {
    const h = harness();
    h.modelSources.set(".radius/app.bicep", new Error("GitHub unavailable"));
    const entry = await h.server.getOrCreateServer("panel", "deploying");
    const response = await post(entry, "/api/deploy", {
      ...target,
      appFile: undefined
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining("GitHub unavailable")
    });
    expect(h.request()).toBeUndefined();
    expect(h.deployment.owner.lookup()).toEqual({ kind: "missing" });
    expect(h.deployment.owner.hasActiveWork()).toBe(false);
    expect(h.cli).toHaveBeenCalledTimes(1);
  });

  it("preserves another application's handles and both attached panels after abandonment", async () => {
    const h = harness(true);
    h.fail();
    const first = await h.server.getOrCreateServer("first", "deploying");
    await (await post(first, "/api/deploy", target)).json();
    const selected = h.deployment.owner.lookup();
    if (selected.kind !== "found") throw new Error("Missing invocation");
    selected.invocation.state.deployAppName = "widgets";
    h.finished.resolve();
    await vi.waitFor(() =>
      expect(h.deployment.owner.hasActiveWork()).toBe(false)
    );
    const second = await h.server.getOrCreateServer("second", "deploying");
    for (const entry of [first, second])
      await (await fetch(`${entry.baseUrl}/api/deploy-status`)).json();
    const response = await post(second, "/api/abandon-deployment", {
      ...target,
      application: "another-app"
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({ outcome: "abandoned" });
    expect(
      h.deployment.owner.lookup({ attemptId: selected.invocation.attemptId })
        .kind
    ).toBe("found");
    expect(
      h.deployment.owner.lookup({
        observationId: selected.invocation.observationId
      }).kind
    ).toBe("found");
    for (const entry of [first, second]) {
      const status = await (
        await fetch(`${entry.baseUrl}/api/deploy-status`)
      ).json();
      expect(status).toMatchObject({
        status: "failed",
        attempt: { id: selected.invocation.attemptId }
      });
    }
    h.trackApplication("widgets");
    const matching = await post(second, "/api/abandon-deployment", target);
    expect(matching.status).toBe(200);
    await matching.json();
    expect(
      h.deployment.owner.lookup({
        observationId: selected.invocation.observationId
      }).kind
    ).toBe("missing");
    expect(first.state.deployAttempt).toBeUndefined();
    expect(second.state.deployAttempt).toBeUndefined();
  });

  it("survives close, reattaches on reopen, and keeps active reset independent of target locks", async () => {
    const h = harness();
    const entry = await h.server.getOrCreateServer("panel", "deploying");
    const response = await post(entry, "/api/deploy", target);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    const selected = h.deployment.owner.lookup();
    if (selected.kind !== "found") throw new Error("Missing deployment");
    const invocation = selected.invocation;
    const scope = h.observation();
    expect(entry.state).not.toBe(invocation.state);

    await h.server.stopServer("panel", true);
    expect(scope.stopped).toBe(false);
    expect(h.deployment.owner.hasActiveWork()).toBe(true);
    h.log("still observing");
    const reopened = await h.server.getOrCreateServer("panel", "deploying");
    const status = await fetch(`${reopened.baseUrl}/api/deploy-status`);
    expect(await status.json()).toMatchObject({
      status: "in_progress",
      logs: ["still observing"],
      attempt: { id: invocation.attemptId }
    });
    const reset = await post(reopened, "/api/deploy-reset", {
      attemptId: invocation.attemptId
    });
    expect(reset.status).toBe(200);
    await reset.json();
    expect(reopened.state.deployAttempt).toBeUndefined();
    expect(
      h.deployment.owner.lookup({ observationId: invocation.observationId })
        .kind
    ).toBe("found");
    expect(scope.stopped).toBe(false);

    const suppressed = await fetch(`${reopened.baseUrl}/api/deploy-status`);
    expect(await suppressed.json()).toMatchObject({ attempt: null });
    await h.server.stopServer("panel", true);
    const nextLifetime = await h.server.getOrCreateServer("panel", "deploying");
    const reattached = await fetch(`${nextLifetime.baseUrl}/api/deploy-status`);
    expect(await reattached.json()).toMatchObject({
      attempt: { id: invocation.attemptId }
    });
    await post(nextLifetime, "/api/deploy-reset", {
      attemptId: invocation.attemptId
    });

    const other = await h.server.getOrCreateServer("other", "deploying");
    for (const route of [
      "/api/deploy",
      "/api/delete-deployment",
      "/api/abandon-deployment"
    ]) {
      const blocked = await post(other, route, {
        ...target,
        environment: "PRODUCTION"
      });
      expect(blocked.status, route).toBe(409);
      await blocked.json();
    }
    expect(h.cli).not.toHaveBeenCalled();
    expect(h.resolveDeployment).toHaveBeenCalledOnce();
    h.finished.resolve();
    await vi.waitFor(() =>
      expect(h.deployment.owner.hasActiveWork()).toBe(false)
    );
    expect(scope.stopped).toBe(true);
    expect(reopened.state.deployStatus).toBeUndefined();
    expect(invocation.state.deployStatus).toBe("success");

    const terminal = await fetch(`${other.baseUrl}/api/deploy-status`);
    await terminal.json();
    const terminalReset = await post(other, "/api/deploy-reset", {
      attemptId: invocation.attemptId
    });
    expect(terminalReset.status).toBe(200);
    await terminalReset.json();
    expect(
      h.deployment.owner.lookup({ observationId: invocation.observationId })
        .kind
    ).toBe("missing");
  });

  it("delivers terminal repair without any open panel and keeps subsequent status reads passive", async () => {
    const h = harness();
    h.fail();
    const entry = await h.server.getOrCreateServer("panel", "deploying");
    const started = await post(entry, "/api/deploy", target);
    expect(started.status).toBe(200);
    await started.json();
    await h.server.stopServer("panel", true);
    h.finished.resolve();
    await vi.waitFor(() => expect(h.sendRepair).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(h.deployment.owner.hasActiveWork()).toBe(false)
    );
    const reopened = await h.server.getOrCreateServer("panel", "deploying");
    for (let count = 0; count < 3; count++) {
      const status = await fetch(`${reopened.baseUrl}/api/deploy-status`);
      expect(await status.json()).toMatchObject({
        status: "failed",
        error: "Model failed",
        repairing: true
      });
    }
    expect(h.sendRepair).toHaveBeenCalledOnce();
  });

  it("does not allow forged Canvas state to suppress or retarget an independent deployment", async () => {
    const h = harness();
    const admitted = await h.deployment.start({
      repo: "acme/widgets",
      environment: "production",
      branch: "feature"
    });
    if (!admitted.ok) throw new Error(admitted.error);
    const entry = await h.server.getOrCreateServer("panel", "deploying");
    entry.state.deployStatus = "success";
    entry.state.deployAttempt = { id: "forged", targetRepo: "elsewhere/repo" };
    const result = await post(entry, "/api/deploy", target);
    expect(result.status).toBe(409);
    await result.json();
    expect(admitted.invocation.state.deployStatus).toBe("in_progress");
    expect(admitted.invocation.target.repo).toBe("acme/widgets");
    const status = await fetch(`${entry.baseUrl}/api/deploy-status`);
    expect(await status.json()).toMatchObject({
      status: "in_progress",
      attempt: { id: admitted.invocation.attemptId }
    });
  });
});

describe("Deploy on a stage-recorded model through production Canvas HTTP", () => {
  const MODEL =
    "resource app 'Radius.Core/applications@2025-08-01-preview' = {\n  name: 'widgets'\n}\n";
  const record = (fields: Record<string, unknown>, model = MODEL) =>
    JSON.stringify({
      generatedAt: "2026-12-01T00:00:00Z",
      sourceCommit: "a".repeat(40),
      radiusVersion: "0.60",
      appBicepHash: hashAppBicep(model),
      ...fields
    });

  // `remote` is the branch on GitHub. With `git`, the workspace is a git
  // checkout of branch `feature` that pushes to a real bare repository, which
  // then backs the branch on GitHub in place of `remote`.
  function preparation(options: {
    remote?: { origin?: string; model?: string };
    local?: { origin?: string; model?: string };
    awsEnabled?: boolean;
    prompt?: () => Promise<unknown>;
    git?: boolean;
  }) {
    const root = mkdtempSync(join(tmpdir(), "radius-prepare-http-"));
    const workspace = join(root, "workspace");
    const origin = join(root, "origin.git");
    mkdirSync(join(workspace, ".radius"), { recursive: true });
    const write = (path: string, text: string) =>
      writeFileSync(join(workspace, path), text);
    if (options.local?.model) write(".radius/app.bicep", options.local.model);
    if (options.local?.origin)
      write(".radius/app.origin.json", options.local.origin);
    // No user or system git configuration applies, so signing and hooks on
    // this machine cannot change the result.
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0"
    };
    const runGit = (cwd: string, args: readonly string[]) =>
      spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
    const git = (cwd: string, ...args: string[]) => {
      const result = runGit(cwd, args);
      if (result.status !== 0)
        throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
      return result.stdout.trim();
    };
    // The test's steps run git between requests to a server in this process.
    // Synchronous git would stop the event loop, and with it the timers that
    // retire an idle connection. After about 6 seconds of that, fetch reuses a
    // connection that the server is about to close, and fails with ECONNRESET.
    // The synchronous helpers above are for setup before the server starts, and
    // for a single read inside a request.
    const gitStep = async (cwd: string, ...args: string[]) => {
      const { stdout } = await promisify(execFile)("git", args, {
        cwd,
        env: gitEnv
      });
      return stdout.trim();
    };
    if (options.git) {
      writeFileSync(
        join(root, "gitconfig"),
        "[user]\n\tname = Radius Fixture\n\temail = radius-fixture@example.invalid\n[commit]\n\tgpgSign = false\n"
      );
      git(
        root,
        "init",
        "--quiet",
        "--bare",
        "--initial-branch=feature",
        origin
      );
      git(workspace, "init", "--quiet", "--initial-branch=feature");
      git(workspace, "remote", "add", "origin", origin);
      write("README.md", "widgets\n");
      git(workspace, "add", "--", ".");
      git(workspace, "commit", "--quiet", "-m", "app");
      git(workspace, "push", "--quiet", "-u", "origin", "feature");
    }
    const remote = (path: string) => {
      if (!options.git)
        return path === ".radius/app.origin.json" ?
            options.remote?.origin
          : options.remote?.model;
      const shown = runGit(root, [
        "--git-dir",
        origin,
        "show",
        `refs/heads/feature:${path}`
      ]);
      return shown.status === 0 ? shown.stdout : undefined;
    };
    const prompts: { prompt: string; displayPrompt: string }[] = [];
    setSessionPromptHandler(async (prompt) => {
      if (typeof prompt === "string") throw new Error("Expected a message.");
      prompts.push(prompt);
      await options.prompt?.();
    });
    const finished = createDeferred<void>();
    const monitored = vi.fn();
    const deployment = createTestDeploymentRuntime({
      awsEnabled: options.awsEnabled ?? false,
      resolveDeployment: async () => null,
      createExecution: () => ({
        observation: createWorkflowObservationScope(() => {
          throw new Error("Unexpected artifact read");
        }),
        monitor: {
          async run(input) {
            monitored(input);
            await finished.promise;
            input.entry.state.deployStatus = "success";
          }
        }
      })
    });
    // The Deploy button's model selection reads the branch on GitHub.
    const server = createTestCanvasServerRuntime({
      executionOwner: createEnvironmentExecutionOwner(),
      deploymentRuntime: deployment,
      awsEnabled: options.awsEnabled ?? false,
      cliExec: (_command, args, _options, callback) => {
        const path = args
          .find((arg) => arg.startsWith("/repos/acme/widgets/contents/"))
          ?.match(/contents\/(.+)\?ref=feature$/)?.[1];
        if (!path) throw new Error(`Unexpected command ${args.join(" ")}`);
        const content = remote(path);
        callback(
          content === undefined ? new Error("Not Found") : null,
          content === undefined ? "" : (
            JSON.stringify({
              content: Buffer.from(content).toString("base64"),
              encoding: "base64",
              size: Buffer.byteLength(content)
            })
          ),
          content === undefined ? "gh: Not Found (HTTP 404)" : ""
        );
        return new ChildProcess();
      }
    });
    cleanups.push(async () => {
      setSessionPromptHandler(null);
      finished.resolve();
      await deployment.owner.shutdown(1000);
      await Promise.all(
        [...server.servers.keys()].map((id) => server.stopServer(id, true))
      );
      rmSync(root, { recursive: true, force: true });
    });
    return {
      deployment,
      monitored,
      prompts,
      write,
      git: (...args: string[]) => gitStep(workspace, ...args),
      // A commit that reaches the branch on GitHub without the workspace, as
      // Radius commits the deploy workflows through the API.
      async commitOnGitHub(path: string, text: string) {
        const clone = join(root, "github");
        await gitStep(
          root,
          "clone",
          "--quiet",
          "--branch",
          "feature",
          origin,
          clone
        );
        mkdirSync(join(clone, path, ".."), { recursive: true });
        writeFileSync(join(clone, path), text);
        await gitStep(clone, "add", "--", path);
        await gitStep(clone, "commit", "--quiet", "-m", `Add ${path}`);
        await gitStep(clone, "push", "--quiet", "origin", "feature");
        rmSync(clone, { recursive: true, force: true });
      },
      async panel() {
        const entry = await server.getOrCreateServer("panel", "planned");
        Object.assign(entry.state, {
          contextRepo: "acme/widgets",
          workspaceRepo: "acme/widgets",
          workspaceBranch: "feature",
          workspacePath: workspace
        });
        return entry;
      }
    };
  }

  // The Deploy button's request body.
  const click = {
    targetRepo: "acme/widgets",
    branch: "feature",
    environment: "production",
    provider: "azure"
  };

  it("hands a Stage 1 model to Copilot, and deploys the model its prompt commits and pushes", async () => {
    const h = preparation({ git: true });
    h.write(".radius/app.bicep", MODEL);
    h.write(".radius/app.origin.json", record({ stage: "model" }));
    await h.git("add", "--", ".radius");
    await h.git("commit", "--quiet", "-m", "Add Radius application model");
    await h.git("push", "--quiet", "origin", "feature");
    // The user's own work, which nothing in this flow commits.
    h.write("README.md", "edited\n");
    const entry = await h.panel();

    const response = await post(entry, "/api/deploy", click);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error:
        "This app is not ready to deploy to Azure yet, so nothing was deployed yet. Copilot is planning it for Azure, making it ready to deploy, and publishing it in the chat. It asks you before it commits and pushes, and then it deploys.",
      severity: "info",
      copilot: { since: 0 }
    });
    expect(h.prompts).toHaveLength(1);
    const [{ prompt, displayPrompt }] = h.prompts;
    expect(displayPrompt).toBe(
      "Preparing the Radius model on branch `feature` and deploying it to environment `production`."
    );
    expect(prompt).toContain("radius-app-plan, then radius-app-complete");
    expect(prompt).toContain(
      'Call the radius_deploy tool with repo "acme/widgets", branch "feature", environment "production", and provider "azure".'
    );
    expect(h.monitored).not.toHaveBeenCalled();
    expect(entry.state.deployAttempt).toBeUndefined();

    // What a passing radius-app-complete check publishes in the workspace.
    const completed = `${MODEL}// completed\n`;
    h.write(".radius/app.bicep", completed);
    h.write(
      ".radius/app.origin.json",
      record({ stage: "complete", provider: "azure" }, completed)
    );
    await h.git("add", "--", ".radius");

    // GitHub, which the workflow deploys, still has the Stage 1 model, so a
    // second click hands only the publish to Copilot.
    const early = await post(entry, "/api/deploy", click);
    expect(early.status).toBe(409);
    expect(await early.json()).toEqual({
      error:
        "Your app is ready to deploy, but deployments run from GitHub, and branch feature on GitHub does not have these changes yet. Nothing was deployed yet. Copilot is publishing it in the chat. It asks you before it commits and pushes, and then it deploys.",
      severity: "info",
      copilot: { since: 0 }
    });
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[1].prompt).not.toContain("radius-app-");
    expect(h.monitored).not.toHaveBeenCalled();

    // Radius committed the deploy workflow to the branch on GitHub, so the
    // workspace is behind and a plain push would be rejected.
    await h.commitOnGitHub(".github/workflows/radius.yml", "name: radius\n");
    // A tag and another branch that end in the same name must not be read
    // as this branch.
    await h.git("push", "--quiet", "origin", "HEAD~1:refs/tags/feature");
    await h.git(
      "push",
      "--quiet",
      "origin",
      "HEAD~1:refs/heads/someone/feature"
    );
    // Copilot runs the prompt's commands as written, after the user says yes.
    const publish = h.prompts[1].prompt;
    const run = (line: string) => {
      expect(line.startsWith("git ")).toBe(true);
      return h.git(
        ...line
          .slice(4)
          .split(/ (?=(?:[^"]*"[^"]*")*[^"]*$)/)
          .map((token) => token.replace(/^"|"$/g, ""))
      );
    };
    const commands = /```console\n([^`]*)\n```/.exec(publish);
    if (!commands) throw new Error("The prompt has no commands.");
    expect(
      await h.git("status", "--porcelain", "-uall", "--", ".radius")
    ).not.toBe("");
    for (const line of commands[1].split("\n")) await run(line);
    const modelCommit = await h.git("rev-parse", "HEAD");
    await expect(h.git("push", "origin", "feature")).rejects.toThrow(
      /rejected/
    );
    for (const line of [
      "git ls-remote --exit-code origin refs/heads/feature",
      "git fetch origin refs/heads/feature",
      "git log --oneline HEAD..FETCH_HEAD",
      "git merge --no-edit --signoff FETCH_HEAD",
      "git push -u origin feature"
    ]) {
      expect(publish).toContain(`\`${line}\``);
      if (line === "git log --oneline HEAD..FETCH_HEAD")
        expect(await run(line)).toContain("Add .github/workflows/radius.yml");
      else await run(line);
    }
    // The merge keeps the workspace's own commit as it was.
    expect(await h.git("rev-parse", "HEAD^1")).toBe(modelCommit);
    // Both commits carry a sign-off, so a branch that enforces DCO accepts
    // the push.
    for (const commit of [modelCommit, "HEAD"])
      expect(
        await h.git(
          "log",
          "-1",
          "--format=%(trailers:key=Signed-off-by)",
          commit
        )
      ).toBe("Signed-off-by: Radius Fixture <radius-fixture@example.invalid>");
    expect(await h.git("log", "-1", "--format=%s", modelCommit)).toBe(
      "Add Radius application model"
    );
    expect(publish).toContain("Merge, never rebase");
    expect(await h.git("status", "--porcelain")).toBe("M README.md");

    const deployed = await post(entry, "/api/deploy", click);
    expect(deployed.status, await deployed.clone().text()).toBe(200);
    await vi.waitFor(() => expect(h.monitored).toHaveBeenCalledOnce());
    const admitted = h.deployment.owner.lookup();
    if (admitted.kind !== "found") throw new Error("Nothing was admitted.");
    expect(admitted.invocation.target).toEqual({
      repo: "acme/widgets",
      branch: "feature",
      environment: "production",
      provider: "azure",
      appFile: ".radius/app.bicep"
    });
    expect(h.prompts).toHaveLength(2);
    // The page waits for exactly this deploy.
    const waited = await fetch(
      `${entry.baseUrl}/api/deploy/copilot?repo=acme%2Fwidgets&environment=production&branch=feature`
    );
    expect(await waited.json()).toMatchObject({
      generation: admitted.invocation.generation
    });
    expect(admitted.invocation.generation).toBeGreaterThan(0);
  });

  it("names radius-app-plan and radius-app-complete for AWS", async () => {
    const files = { model: MODEL, origin: record({ stage: "model" }) };
    const h = preparation({ awsEnabled: true, local: files });
    const entry = await h.panel();
    const response = await post(entry, "/api/deploy", {
      ...click,
      provider: "aws"
    });
    expect(response.status).toBe(409);
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0].prompt).toContain(
      "each with `--provider aws`: radius-app-plan, then radius-app-complete."
    );
    expect(h.monitored).not.toHaveBeenCalled();
  });

  it.each([
    ["a radius-app-bicep model", { model: MODEL, origin: record({}) }],
    [
      "a hand-edited stage model",
      {
        model: `${MODEL}// edited\n`,
        origin: record({ stage: "model" })
      }
    ],
    [
      "a model completed for the environment's provider",
      { model: MODEL, origin: record({ stage: "complete", provider: "azure" }) }
    ]
  ])("deploys %s as before", async (_name, files) => {
    const h = preparation({ remote: files });
    const entry = await h.panel();
    const response = await post(entry, "/api/deploy", click);
    expect(response.status, await response.clone().text()).toBe(200);
    await vi.waitFor(() => expect(h.monitored).toHaveBeenCalledOnce());
    expect(h.prompts).toEqual([]);
  });

  it("prepares a new Stage 1 model in the workspace over the branch's radius-app-bicep model", async () => {
    const regenerated = `${MODEL}// regenerated\n`;
    const h = preparation({
      remote: { model: MODEL, origin: record({}) },
      local: {
        model: regenerated,
        origin: record({ stage: "model" }, regenerated)
      }
    });
    const entry = await h.panel();
    const response = await post(entry, "/api/deploy", click);
    expect(response.status, await response.clone().text()).toBe(409);
    expect(h.prompts).toHaveLength(1);
    expect(h.monitored).not.toHaveBeenCalled();
  });

  it("reports a prompt that the session did not accept, without retrying or deploying", async () => {
    const files = { model: MODEL, origin: record({ stage: "model" }) };
    const h = preparation({
      local: files,
      prompt: async () => {
        throw new Error("session closed");
      }
    });
    const entry = await h.panel();
    const response = await post(entry, "/api/deploy", click);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: expect.stringMatching(
        /so nothing was deployed yet\. Radius could not ask Copilot to do this\. The Copilot session could not run this command\. In the chat, ask Copilot to "plan my app for Azure, make it ready to deploy, and deploy it"\.$/
      )
    });
    expect(h.prompts).toHaveLength(1);
    expect(h.monitored).not.toHaveBeenCalled();
  });
});
