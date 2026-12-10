import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { ChildProcess } from "node:child_process";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cliExec } from "./gh.js";
import {
  createDeployStatusReader,
  DEPLOY_STATUS_FILES,
  listWorkflowArtifacts,
  downloadWorkflowArtifact
} from "./deploy-artifacts.js";
import { probeDeleteConflict } from "./server/services/delete-conflict.js";
import { createWorkflowReadSession } from "@radius-project/adapter-shared";

vi.mock("./gh.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gh.js")>()),
  cliExec: vi.fn()
}));

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("Canvas artifact execution binding", () => {
  it("retains caller-owned cooldowns across export calls without sharing them between instances", async () => {
    vi.useFakeTimers();
    const session = createWorkflowReadSession();
    const context = session.observe(30000);
    vi.mocked(cliExec).mockImplementation(
      (_file, _args, _options, callback) => {
        callback(null, 'HTTP/2 200\nRetry-After: 60\n\n{"artifacts":[]}', "");
        return new ChildProcess();
      }
    );
    expect(
      await listWorkflowArtifacts("org/app", 41, undefined, context)
    ).toEqual([]);
    for (const next of [context.limit(10000), session.observe(30000)]) {
      await expect(
        listWorkflowArtifacts("org/app", 41, undefined, next)
      ).rejects.toMatchObject({
        decision: { state: "deferred", reason: "not-before" }
      });
    }
    expect(cliExec).toHaveBeenCalledTimes(1);
    expect(
      await listWorkflowArtifacts(
        "org/app",
        41,
        undefined,
        createWorkflowReadSession().observe(30000)
      )
    ).toEqual([]);
    expect(cliExec).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { label: "omitted", options: {}, status: "ok" },
    {
      label: "explicit false",
      options: { allowApplicationFallback: false },
      status: "missing"
    },
    {
      label: "explicit undefined",
      options: { allowApplicationFallback: undefined },
      status: "ok"
    }
  ] as const)(
    "preserves repo-wide guessed-name policy with $label fallback",
    async ({ options, status }) => {
      const reader = createDeployStatusReader({
        repo: "org/app",
        environment: "dev",
        application: "guessed-from-repo",
        ...options,
        listArtifacts: async () => [
          {
            id: 1,
            name: "radius-deploy-status-dev-actual",
            workflow_run: { id: 41 }
          }
        ],
        downloadArtifact: async () => ({
          [DEPLOY_STATUS_FILES.progress]: JSON.stringify({
            schemaVersion: 1,
            application: "actual",
            environment: "dev",
            runId: 41,
            sequence: 1,
            resources: []
          })
        })
      });

      expect(await reader.read()).toMatchObject({
        status,
        progress:
          status === "ok" ? { application: "actual", environment: "dev" } : null
      });
      expect(cliExec).not.toHaveBeenCalled();
    }
  );

  it("retains useful artifact errors while redacting the host's opaque credential", async () => {
    vi.stubEnv("GH_TOKEN", "fixture-private-credential");
    vi.mocked(cliExec).mockImplementation(
      (_file, _args, _options, callback) => {
        callback(
          new Error("denied"),
          "HTTP/2.0 403 Forbidden\n\r\n{}",
          "SAML enforcement: grant your OAuth token access (fixture-private-credential)"
        );
        return new ChildProcess();
      }
    );
    await expect(listWorkflowArtifacts("org/app", 41)).rejects.toMatchObject({
      message: "SAML enforcement: grant your OAuth token access ([REDACTED])",
      code: "GH_ARTIFACT_AUTH",
      evidence: [{ response: { status: 403, classification: "authorization" } }]
    });
  });
  it("retains force-delete conflict proof through the real generic artifact binding", async () => {
    let directory = "";
    const source = JSON.stringify({
      resourceType: "application",
      name: "app",
      outcome: "failed",
      output: "in progress state: Updating",
      forced: false
    });
    vi.mocked(cliExec).mockImplementation((_file, args, _options, callback) => {
      if (args[0] === "api") {
        callback(
          null,
          "HTTP/2 200\n\n" +
            JSON.stringify({
              artifacts: [
                {
                  id: 1,
                  name: "rad-delete-result",
                  workflow_run: { id: 41 },
                  created_at: null
                }
              ]
            }),
          ""
        );
      } else {
        expect(args.slice(0, 6)).toEqual([
          "run",
          "download",
          "41",
          "--name",
          "rad-delete-result",
          "--dir"
        ]);
        directory = args[6];
        writeFileSync(path.join(directory, "rad-delete-result.json"), source);
        callback(null, "", "");
      }
      return new ChildProcess();
    });
    expect(
      await probeDeleteConflict(
        {
          repo: "org/app",
          environment: "dev",
          application: "app"
        },
        {
          resolveEnvDeployment: async () => ({
            app: "app",
            identity: { state: "known", application: "app" },
            environment: "dev",
            provider: "azure",
            status: "delete-failed",
            deploymentId: "7",
            runUrl: "https://github.com/org/app/actions/runs/41"
          }),
          listArtifacts: listWorkflowArtifacts,
          downloadArtifact: downloadWorkflowArtifact
        }
      )
    ).toEqual({
      state: "conflict",
      resourceState: "Updating",
      cleanupInventoryUnavailable: false,
      unrecoverableDeployments: [],
      forced: false,
      forceProof: {
        artifactId: 1,
        digest: createHash("sha256").update(source).digest("hex")
      }
    });
    expect(existsSync(directory)).toBe(false);
  });

  it("uses shared argv, validation and temporary cleanup with the ambient executor", async () => {
    let directory = "";
    vi.mocked(cliExec).mockImplementation((file, args, options, callback) => {
      expect(file).toBe("gh");
      if (args[0] === "api") {
        expect(args).toEqual([
          "api",
          "/repos/org/app/actions/runs/41/artifacts?per_page=100",
          "--include",
          "--method",
          "GET"
        ]);
        expect(options).toEqual({
          timeout: expect.any(Number),
          maxBuffer: 10 * 1024 * 1024,
          signal: expect.any(AbortSignal)
        });
        expect(options.timeout).toBeGreaterThan(0);
        expect(options.timeout).toBeLessThanOrEqual(20000);
        callback(
          null,
          "HTTP/2 200\n\n" +
            JSON.stringify({
              artifacts: [
                {
                  id: 1,
                  name: "radius-deploy-status-dev-app",
                  workflow_run: { id: 41 }
                }
              ]
            }),
          ""
        );
      } else {
        expect(args.slice(0, 6)).toEqual([
          "run",
          "download",
          "41",
          "--name",
          "radius-deploy-status-dev-app",
          "--dir"
        ]);
        expect(args.slice(7)).toEqual(["--repo", "org/app"]);
        expect(options).toEqual({
          timeout: expect.any(Number),
          signal: expect.any(AbortSignal)
        });
        expect(options.timeout).toBeGreaterThan(0);
        expect(options.timeout).toBeLessThanOrEqual(60000);
        directory = args[6];
        writeFileSync(
          path.join(directory, DEPLOY_STATUS_FILES.progress),
          JSON.stringify({
            schemaVersion: 1,
            application: "app",
            environment: "dev",
            runId: 41,
            sequence: 1,
            resources: []
          })
        );
        callback(null, "", "");
      }
      return new ChildProcess();
    });
    const reader = createDeployStatusReader({
      repo: "org/app",
      runId: 41,
      application: "app",
      environment: "dev"
    });
    expect(await reader.read()).toMatchObject({
      status: "ok",
      progress: { runId: 41 }
    });
    expect(existsSync(directory)).toBe(false);
    expect(cliExec).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      error: Object.assign(new Error("original failure"), { code: 7 }),
      stderr: "HTTP 401",
      status: "auth"
    },
    { error: new Error("spawn unavailable"), stderr: "", status: "error" },
    { error: new Error(""), stderr: "", status: "error" }
  ])(
    "preserves ambient callback errors: $status / $stderr",
    async ({ error, stderr, status }) => {
      vi.mocked(cliExec).mockImplementation(
        (_file, _args, _options, callback) => {
          callback(error, "not authentication evidence", stderr);
          return new ChildProcess();
        }
      );
      const reader = createDeployStatusReader({ repo: "org/app" });
      expect(await reader.read()).toMatchObject({ status, progress: null });
    }
  );
});
