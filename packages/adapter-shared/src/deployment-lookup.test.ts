import { describe, expect, it, vi } from "vitest";
import {
  ABANDONED_DEPLOYMENT_DESCRIPTION,
  deploymentIdentityRefusal,
  type DeploymentApplicationIdentity
} from "@radius-project/core";
import { createDeploymentIdentityReader } from "./deployment-identity.js";
import { createDeploymentLookup } from "./deployment-lookup.js";
import { cleanupMarker } from "./deployment-cleanup-marker.js";
import { createDeploymentRepository } from "./deployment-repository.js";
import type { DeploymentCommandExecutor } from "./deployment-command-bindings.js";
import { createDeploymentDeferred } from "../test/support/deployment.js";

const REPO = "octo/app";
const ENVIRONMENT = "dev";
const DEPLOY_WORKFLOW = "run-rad-commands.yml";
const DELETE_WORKFLOW = "delete-application.yml";
const NOW = Date.parse("2026-12-18T12:00:00Z");
const unexpectedRepository = createDeploymentRepository({
  execute: () => {
    throw new Error("Unexpected repository read");
  },
  redactDiagnostic: String
});

it("keeps a healthy latest deployment readable without resolving thousands of older runs", async () => {
  const h = resolver(
    Array.from({ length: 100 }, (_, i) => String(3000 - i)),
    {
      "3000": {
        state: "success",
        logUrl: `https://github.com/${REPO}/actions/runs/42`,
        runPath: `.github/workflows/${DEPLOY_WORKFLOW}`,
        runStatus: "completed",
        runConclusion: "success"
      }
    }
  );
  expect(await h.resolve()).toMatchObject({
    app: "radius-app",
    status: "success"
  });
  expect(h.ghOrThrow.mock.calls).toHaveLength(4);
});

it.each([false, true])(
  "keeps expired identity recoverable but read failure fail-closed: %s",
  async (readFailed) => {
    const h = resolver(
      ["7"],
      {
        "7": {
          state: "failure",
          logUrl: `https://github.com/${REPO}/actions/runs/42`,
          runPath: DEPLOY_WORKFLOW,
          runStatus: "completed",
          runConclusion: "cancelled",
          runAttempt: 1,
          headSha: "a".repeat(40)
        }
      },
      {
        identity: {
          state: "unavailable",
          reason: "Artifact missing",
          readFailed
        }
      }
    );
    expect(await h.resolve()).toMatchObject({
      app: "",
      recovery: {
        runId: 42,
        runAttempt: 1,
        canMarkCleanupComplete: !readFailed,
        confirmation: "octo/app/run-42@1/dev"
      }
    });
  }
);

it.each([0, -1, 1.5, Number.NaN])(
  "refuses invalid lookup concurrency %s before I/O",
  async (maxParallelRecords) => {
    const h = resolver([], {}, { maxParallelRecords });
    await expect(h.resolve()).rejects.toThrow("positive concurrency");
    expect(h.ghOrThrow).not.toHaveBeenCalled();
  }
);

it("fails closed at the full history budget without an unbounded recovery scan", async () => {
  const h = resolver(
    ["1"],
    Object.fromEntries(
      Array.from({ length: 2000 }, (_, index) => [
        String(index + 1),
        {
          state: "failure",
          logUrl: `https://github.com/${REPO}/actions/runs/1`,
          runPath: DEPLOY_WORKFLOW,
          runStatus: "completed",
          runConclusion: "failure"
        }
      ])
    )
  );
  let pages = 0;
  const lookup = createDeploymentLookup({
    repository: unexpectedRepository,
    ghOrThrow: async (args) => {
      if (!args[1].includes("/deployments?")) return h.ghOrThrow(args);
      const page = Number(/&page=(\d+)/.exec(args[1])?.[1] ?? 1);
      pages++;
      return Array.from({ length: 100 }, (_, i) =>
        String((page - 1) * 100 + i + 1)
      ).join("\n");
    },
    readApplicationIdentity: async () => ({
      state: "unavailable",
      reason: "Missing"
    }),
    deployWorkflowFile: DEPLOY_WORKFLOW,
    deleteWorkflowFile: DELETE_WORKFLOW
  });
  await expect(
    lookup.resolveEnvDeployment(REPO, ENVIRONMENT, "")
  ).rejects.toThrow("read budget");
  expect(pages).toBe(20);
});

it("propagates an older grouped-record read failure instead of offering incomplete recovery", async () => {
  const h = resolver(["1", "2"], {
    "1": {
      state: "failure",
      logUrl: `https://github.com/${REPO}/actions/runs/1`,
      runPath: DEPLOY_WORKFLOW,
      runStatus: "completed",
      runConclusion: "failure"
    }
  });
  const lookup = createDeploymentLookup({
    repository: unexpectedRepository,
    ghOrThrow: (args) =>
      args[1].includes("/deployments/2/statuses") ?
        Promise.reject(new Error("Older record unavailable"))
      : h.ghOrThrow(args),
    readApplicationIdentity: async () => ({
      state: "unavailable",
      reason: "Missing"
    }),
    deployWorkflowFile: DEPLOY_WORKFLOW,
    deleteWorkflowFile: DELETE_WORKFLOW
  });
  await expect(
    lookup.resolveEnvDeployment(REPO, ENVIRONMENT, "")
  ).rejects.toThrow("Older record unavailable");
});
interface RecordFixture {
  state: string;
  description?: string;
  logUrl?: string;
  previousLogUrl?: string;
  runPath?: string;
  runStatus?: string;
  runConclusion?: string;
  runAttempt?: number;
  headSha?: string;
  runId?: number;
  runRepository?: string;
  runTitle?: string;
  /** The record's `created_at`, read only when no status links a run. */
  createdAt?: string;
  runError?: Error;
  /** Jobs pages per attempt; by default every attempt reached control plane setup. */
  jobs?: readonly unknown[] | Error;
}

const reachedSetup = {
  total_count: 1,
  jobs: [
    {
      status: "completed",
      steps: [{ name: "Set up control plane", conclusion: "failure" }]
    }
  ]
};
const stoppedAtPreflight = {
  total_count: 2,
  jobs: [
    {
      status: "completed",
      steps: [{ name: "Determine provider", conclusion: "success" }]
    },
    {
      status: "completed",
      steps: [
        { name: "Check AWS deployment inputs", conclusion: "failure" },
        { name: "Set up control plane", conclusion: "skipped" }
      ]
    }
  ]
};

const activeRecord: RecordFixture = {
  state: "in_progress",
  logUrl: `https://github.com/${REPO}/actions/runs/42`,
  runPath: DEPLOY_WORKFLOW,
  runStatus: "in_progress",
  runAttempt: 1,
  headSha: "a".repeat(40),
  runRepository: REPO.toUpperCase()
};
const missingOlderRun: RecordFixture = {
  state: "failure",
  logUrl: `https://github.com/${REPO}/actions/runs/41`,
  runError: new Error("HTTP 404: older run missing")
};

function resolver(
  ids: string[],
  records: Record<string, RecordFixture>,
  options: {
    variables?: string | Error;
    pluginCloud?: string;
    maxParallelRecords?: number;
    application?: string;
    identity?: DeploymentApplicationIdentity;
    identities?: Readonly<Record<number, DeploymentApplicationIdentity>>;
    pages?: readonly string[][];
  } = {}
) {
  const ghOrThrow = vi.fn((args: string[]) => {
    const path = args[1] ?? "";
    if (path.endsWith("/variables/RADIUS_CLOUD"))
      return Promise.resolve(`${options.pluginCloud ?? ""}\n`);
    if (path.includes("/variables?")) {
      return options.variables instanceof Error ?
          Promise.reject(options.variables)
        : Promise.resolve(options.variables ?? "AZURE_CLIENT_ID");
    }
    if (path.includes("/deployments?")) {
      const page = Number(/&page=(\d+)/.exec(path)?.[1] ?? 1);
      return Promise.resolve(
        (options.pages ? (options.pages[page - 1] ?? []) : ids).join("\n")
      );
    }
    const statusMatch = /\/deployments\/([^/]+)\/statuses/.exec(path);
    if (statusMatch) {
      const record = records[statusMatch[1]];
      if (!record) throw new Error(`missing record ${statusMatch[1]}`);
      if (path.includes("per_page=100")) {
        return Promise.resolve(record.previousLogUrl ?? record.logUrl ?? "");
      }
      return Promise.resolve(
        [record.state, record.logUrl ?? "", record.description ?? ""].join("\t")
      );
    }
    const recordMatch = /\/deployments\/(\d+)$/.exec(path);
    if (recordMatch) {
      const record = records[recordMatch[1]];
      if (record?.createdAt === undefined)
        throw new Error(`unexpected record read ${recordMatch[1]}`);
      return Promise.resolve(record.createdAt);
    }
    const jobsMatch = /\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs/.exec(
      path
    );
    if (jobsMatch) {
      const record = Object.values(records).find((candidate) =>
        candidate.logUrl?.endsWith(`/runs/${jobsMatch[1]}`)
      );
      if (!record) throw new Error(`missing jobs for run ${jobsMatch[1]}`);
      if (record.jobs instanceof Error) return Promise.reject(record.jobs);
      return Promise.resolve(
        JSON.stringify(
          record.jobs ? record.jobs[Number(jobsMatch[2]) - 1] : reachedSetup
        )
      );
    }
    const runMatch = /\/actions\/runs\/(\d+)/.exec(path);
    if (runMatch) {
      const record = Object.values(records).find((candidate) =>
        (candidate.logUrl ?? candidate.previousLogUrl)?.endsWith(
          `/runs/${runMatch[1]}`
        )
      );
      if (!record) throw new Error(`missing run ${runMatch[1]}`);
      if (record.runError) return Promise.reject(record.runError);
      return Promise.resolve(
        [
          record.runPath ?? "",
          record.runStatus ?? "",
          record.runConclusion ?? "",
          record.runAttempt ?? "",
          record.headSha ?? "",
          record.runTitle ?? "",
          record.runId ?? runMatch[1],
          record.runRepository ?? REPO,
          "workflow_dispatch"
        ].join("\t")
      );
    }
    throw new Error(`unexpected gh call: ${JSON.stringify(args)}`);
  });

  return {
    ghOrThrow,
    list: () =>
      createDeploymentLookup({
        repository: unexpectedRepository,
        readApplicationIdentity: async () =>
          options.identity ?? {
            state: "known",
            application: "radius-app"
          },
        ghOrThrow,
        deployWorkflowFile: DEPLOY_WORKFLOW,
        deleteWorkflowFile: DELETE_WORKFLOW,
        now: () => NOW
      }).listEnvDeployment(REPO, ENVIRONMENT, ""),
    resolve: (appName = "radius-app") =>
      createDeploymentLookup({
        repository: unexpectedRepository,
        readApplicationIdentity: async (_repo, _environment, runId) =>
          options.identities?.[runId] ??
          options.identity ?? {
            state: "known",
            application: options.application ?? "radius-app"
          },
        ghOrThrow,
        deployWorkflowFile: DEPLOY_WORKFLOW,
        deleteWorkflowFile: DELETE_WORKFLOW,
        maxParallelRecords: options.maxParallelRecords ?? 10,
        now: () => NOW
      }).resolveEnvDeployment(REPO, ENVIRONMENT, appName)
  };
}

describe("resolveEnvironmentDeployment", () => {
  it("reports verified absence from an empty bounded listing", async () => {
    const h = resolver([], {});
    expect(await h.list()).toEqual({ deployment: null, incomplete: false });
  });

  it.each(["active", "successful delete", "legacy stop"] as const)(
    "keeps bounded %s history decisive without reading older records",
    async (kind) => {
      const h = resolver(["7", "6"], {
        "7": {
          state: kind === "legacy stop" ? "inactive" : "success",
          description:
            kind === "legacy stop" ? ABANDONED_DEPLOYMENT_DESCRIPTION : "",
          logUrl: `https://github.com/${REPO}/actions/runs/42`,
          runPath:
            kind === "successful delete" ? DELETE_WORKFLOW : DEPLOY_WORKFLOW,
          runStatus: kind === "active" ? "queued" : "completed",
          runConclusion: kind === "active" ? "" : "success",
          runAttempt: 1,
          headSha: "a".repeat(40)
        }
      });
      const result = await h.list();
      expect(result.incomplete).toBe(false);
      if (kind === "active") {
        expect(result).toMatchObject({
          deployment: { status: "pending" },
          selection: { runId: 42, runAttempt: 1 }
        });
        expect(result.deployment?.recovery).toBeUndefined();
      } else expect(result.deployment).toBeNull();
      expect(
        h.ghOrThrow.mock.calls.some(([args]) =>
          args[1].includes("/deployments/6/")
        )
      ).toBe(false);
    }
  );

  it.each([1999, 2000])(
    "keeps ordinary listing bounded for %i historical records without confirmation authority",
    async (length) => {
      const ids = Array.from({ length }, (_, i) => String(i + 1));
      const records = Object.fromEntries(
        ids.map((id) => [
          id,
          {
            state: "failure",
            logUrl: `https://github.com/${REPO}/actions/runs/${id}`,
            runPath: DEPLOY_WORKFLOW,
            runStatus: "completed",
            runConclusion: "failure",
            runAttempt: 1,
            headSha: "a".repeat(40)
          }
        ])
      );
      const h = resolver([], records, {
        pages: [ids.slice(0, 100), ids.slice(100, 200)]
      });
      expect(await h.list()).toMatchObject({
        deployment: { deploymentId: "1", status: "failed" },
        selection: { runId: 1, runAttempt: 1 },
        incomplete: false
      });
      expect((await h.list()).deployment?.recovery).toBeUndefined();
      expect(
        h.ghOrThrow.mock.calls.filter(([args]) =>
          args[1].includes("/deployments?")
        )
      ).toHaveLength(2);
      expect(h.ghOrThrow.mock.calls.length).toBeLessThanOrEqual(48);
    }
  );

  it.each(["delete", "legacy abandonment"] as const)(
    "honors a %s stop before requesting any older page",
    async (stop) => {
      const ids = Array.from({ length: 100 }, (_, i) => String(i + 1));
      const records = Object.fromEntries(
        ids.map((id) => [
          id,
          {
            state:
              id === "3" && stop === "legacy abandonment" ?
                "inactive"
              : "failure",
            description:
              id === "3" && stop === "legacy abandonment" ?
                ABANDONED_DEPLOYMENT_DESCRIPTION
              : "",
            logUrl: `https://github.com/${REPO}/actions/runs/${id}`,
            runPath:
              id === "3" ? DELETE_WORKFLOW
              : id === "2" ? DEPLOY_WORKFLOW
              : "unrelated.yml",
            runStatus: "completed",
            runConclusion: id === "3" ? "success" : "failure",
            runAttempt: 1,
            headSha: "a".repeat(40)
          }
        ])
      );
      const h = resolver([], records, { pages: [ids] });
      expect(await h.resolve()).toMatchObject({ deploymentId: "2" });
      expect(
        h.ghOrThrow.mock.calls.filter(([args]) =>
          args[1].includes("/deployments?")
        )
      ).toHaveLength(1);
    }
  );

  it.each(["partial", "complete", "rerun"] as const)(
    "does not trust %s cleanup groups cut off at record 100",
    async (mode) => {
      const ids = Array.from({ length: 101 }, (_, i) => String(i + 1));
      const records: Record<string, RecordFixture> = Object.fromEntries(
        ids.map((id) => [
          id,
          {
            state: "failure",
            logUrl: `https://github.com/${REPO}/actions/runs/${id === "101" ? "1" : id}`,
            runPath:
              id === "1" || id === "101" ? DEPLOY_WORKFLOW : "unrelated.yml",
            runStatus: "completed",
            runConclusion: "failure",
            runAttempt: 1,
            headSha: "a".repeat(40)
          }
        ])
      );
      const h = resolver([], records, {
        pages: [ids.slice(0, 100), ids.slice(100)]
      });
      const recovery = (await h.resolve())?.recovery;
      if (!recovery) throw new Error("Missing recovery");
      records["1"].state = "inactive";
      records["1"].description = cleanupMarker(recovery);
      if (mode !== "partial") {
        records["101"].state = "inactive";
        records["101"].description = cleanupMarker(recovery);
      }
      if (mode === "rerun") {
        records["1"].runAttempt = 2;
        records["101"].runAttempt = 2;
      }
      h.ghOrThrow.mockClear();
      expect(await h.list()).toEqual({ deployment: null, incomplete: true });
      expect(
        h.ghOrThrow.mock.calls.filter(([args]) =>
          args[1].includes("/deployments?")
        )
      ).toHaveLength(1);
      const resolved = await h.resolve();
      if (mode === "complete") expect(resolved).toBeNull();
      else expect(resolved?.deploymentId).toBe("1");
    }
  );
  it.each(["delete", "legacy abandonment"] as const)(
    "preserves an older %s history stop without adopting unrelated records",
    async (kind) => {
      const h = resolver(["3", "2", "1"], {
        "3": {
          state: "success",
          logUrl: `https://github.com/${REPO}/actions/runs/30`,
          runPath: "unrelated.yml",
          runStatus: "completed",
          runConclusion: "success"
        },
        "2": {
          state: kind === "delete" ? "success" : "inactive",
          description:
            kind === "delete" ? "" : ABANDONED_DEPLOYMENT_DESCRIPTION,
          logUrl: `https://github.com/${REPO}/actions/runs/20`,
          runPath: DELETE_WORKFLOW,
          runStatus: "completed",
          runConclusion: "success"
        }
      });
      expect(await h.resolve()).toBeNull();
    }
  );

  it("does not borrow identity from older history for a successful unknown deployment", async () => {
    const h = resolver(
      ["3", "2"],
      {
        "3": {
          state: "success",
          logUrl: `https://github.com/${REPO}/actions/runs/30`,
          runPath: DEPLOY_WORKFLOW,
          runStatus: "completed",
          runConclusion: "success",
          runAttempt: 1,
          headSha: "a".repeat(40)
        },
        "2": {
          state: "success",
          logUrl: `https://github.com/${REPO}/actions/runs/20`,
          runPath: DEPLOY_WORKFLOW,
          runStatus: "completed",
          runConclusion: "success"
        }
      },
      {
        identities: {
          30: { state: "unavailable", reason: "Artifact expired" },
          20: { state: "known", application: "older-only-app" }
        }
      }
    );
    expect(await h.resolve("current-model-app")).toMatchObject({
      app: "",
      status: "success",
      identity: { state: "unavailable" },
      recovery: {
        runId: 30,
        confirmation: `${REPO}/run-30@1/${ENVIRONMENT}`
      }
    });
  });

  it.each([
    { runAttempt: 0 },
    { runAttempt: Number.MAX_SAFE_INTEGER + 1 },
    { headSha: "truncated" },
    { runId: 43 },
    { runRepository: "another/repository" }
  ])("withholds recovery for unverified run evidence %j", async (evidence) => {
    const h = resolver(["3"], {
      "3": {
        state: "failure",
        logUrl: `https://github.com/${REPO}/actions/runs/42`,
        runPath: DEPLOY_WORKFLOW,
        runStatus: "completed",
        runConclusion: "failure",
        runAttempt: 1,
        headSha: "a".repeat(40),
        ...evidence
      }
    });
    expect(await h.resolve()).toMatchObject({ status: "failed" });
    expect((await h.resolve())?.recovery).toBeUndefined();
  });

  it.each([
    { index: 0, value: DELETE_WORKFLOW },
    { index: 1, value: "in_progress" },
    { index: 2, value: "cancelled" },
    { index: 3, value: "2" },
    { index: 4, value: "b".repeat(40) },
    { index: 6, value: "43" },
    { index: 7, value: "another/repository" }
  ])(
    "refuses conflicting evidence across duplicate run records %j",
    async ({ index, value }) => {
      const record: RecordFixture = {
        state: "failure",
        logUrl: `https://github.com/${REPO}/actions/runs/42`,
        runPath: DEPLOY_WORKFLOW,
        runStatus: "completed",
        runConclusion: "failure",
        runAttempt: 1,
        headSha: "a".repeat(40)
      };
      const h = resolver(["3", "2"], { "3": record, "2": record });
      const read = h.ghOrThrow.getMockImplementation();
      if (!read) throw new Error("Missing API fixture");
      let runReads = 0;
      h.ghOrThrow.mockImplementation(async (args) => {
        const response = await read(args);
        if (!args[1].includes("/actions/runs/") || args[1].includes("/jobs"))
          return response;
        if (++runReads === 1) return response;
        const fields = response.split("\t");
        fields[index] = value;
        return fields.join("\t");
      });
      await expect(h.resolve()).rejects.toThrow("run changed");
    }
  );

  it("exposes queued runs without recovery metadata", async () => {
    const h = resolver(["3"], {
      "3": {
        state: "pending",
        logUrl: `https://github.com/${REPO}/actions/runs/42`,
        runPath: DEPLOY_WORKFLOW,
        runStatus: "queued",
        runAttempt: 1,
        headSha: "a".repeat(40),
        runRepository: REPO.toUpperCase()
      }
    });
    const row = await h.resolve();
    expect(row).toMatchObject({ status: "pending" });
    expect(row?.recovery).toBeUndefined();
  });

  it.each([DEPLOY_WORKFLOW, DELETE_WORKFLOW])(
    "keeps an active %s visible after unrelated history despite an older missing run",
    async (runPath) => {
      const h = resolver(["3", "2", "1"], {
        "3": {
          state: "success",
          logUrl: `https://github.com/${REPO}/actions/runs/43`,
          runPath: "unrelated.yml",
          runStatus: "completed",
          runConclusion: "success"
        },
        "2": {
          state: "in_progress",
          logUrl: `https://github.com/${REPO}/actions/runs/42`,
          runPath,
          runStatus: "in_progress"
        },
        "1": {
          state: "failure",
          logUrl: `https://github.com/${REPO}/actions/runs/41`
        }
      });
      const read = h.ghOrThrow.getMockImplementation();
      if (!read) throw new Error("Missing API fixture");
      h.ghOrThrow.mockImplementation((args) =>
        args[1].endsWith("/actions/runs/41") ?
          Promise.reject(new Error("HTTP 404: older run missing"))
        : read(args)
      );
      const row = await h.resolve();
      expect(row).toMatchObject({
        deploymentId: "2",
        app: "radius-app",
        status: runPath === DEPLOY_WORKFLOW ? "pending" : "deleting"
      });
      expect(row?.recovery).toBeUndefined();
    }
  );

  describe.each([DEPLOY_WORKFLOW, DELETE_WORKFLOW])(
    "verified active %s",
    (runPath) => {
      it.each(["queued", "in_progress", "waiting", "requested", "pending"])(
        "returns %s without reading older pages or exposing recovery",
        async (runStatus) => {
          const h = resolver(
            Array.from({ length: 100 }, (_, index) => String(100 - index)),
            { "100": { ...activeRecord, runPath, runStatus } }
          );
          const row = await h.resolve();
          expect(row).toMatchObject({
            app: "radius-app",
            status: runPath === DEPLOY_WORKFLOW ? "pending" : "deleting",
            deploymentId: "100"
          });
          expect(row?.recovery).toBeUndefined();
          expect(h.ghOrThrow.mock.calls).toHaveLength(4);
        }
      );

      it("does not fabricate identity when the active run's artifact is unavailable", async () => {
        const h = resolver(
          ["2", "1"],
          { "2": { ...activeRecord, runPath }, "1": missingOlderRun },
          { identity: { state: "unavailable", reason: "Artifact missing" } }
        );
        const row = await h.resolve("guessed-from-model");
        expect(row).toMatchObject({
          app: "",
          identity: { state: "unavailable", reason: "Artifact missing" }
        });
        expect(row?.recovery).toBeUndefined();
      });
    }
  );

  it.each([
    { runStatus: "" },
    { runStatus: "unsupported" },
    { runStatus: "completed" },
    { runConclusion: "failure" },
    { runId: 43 },
    { runRepository: "another/repository" },
    { description: "Radius cleanup v1 previous-revision", state: "inactive" },
    { description: ABANDONED_DEPLOYMENT_DESCRIPTION },
    { logUrl: "https://github.com/another/repository/actions/runs/42" }
  ])(
    "does not fast-path unverified or marked activity %j",
    async (evidence) => {
      const h = resolver(["2", "1"], {
        "2": { ...activeRecord, ...evidence },
        "1": missingOlderRun
      });
      await expect(h.resolve()).rejects.toThrow("HTTP 404: older run missing");
    }
  );

  it.each(["read failure", "unknown workflow"] as const)(
    "preserves a newer %s before an active row",
    async (failure) => {
      const h = resolver(["3", "2"], {
        "3": {
          state: "failure",
          logUrl: `https://github.com/${REPO}/actions/runs/43`,
          ...(failure === "read failure" ?
            { runError: new Error("HTTP 404: newer run missing") }
          : {})
        },
        "2": activeRecord
      });
      await expect(h.resolve()).rejects.toThrow(
        failure === "read failure" ? "newer run missing" : "Could not identify"
      );
    }
  );

  it("propagates the active run's application identity read error", async () => {
    const h = resolver(["2"], { "2": activeRecord });
    const lookup = createDeploymentLookup({
      repository: unexpectedRepository,
      ghOrThrow: h.ghOrThrow,
      readApplicationIdentity: async () => {
        throw new Error("Application identity read failed");
      },
      deployWorkflowFile: DEPLOY_WORKFLOW,
      deleteWorkflowFile: DELETE_WORKFLOW
    });
    await expect(
      lookup.resolveEnvDeployment(REPO, ENVIRONMENT, "")
    ).rejects.toThrow("Application identity read failed");
  });

  it("propagates a batched read failure before an otherwise verified active row", async () => {
    const h = resolver(["4", "3", "2"], {
      "4": {
        state: "success",
        logUrl: `https://github.com/${REPO}/actions/runs/44`,
        runPath: "unrelated.yml",
        runStatus: "completed",
        runConclusion: "success"
      },
      "3": {
        ...missingOlderRun,
        runError: new Error("Newer record unreadable")
      },
      "2": activeRecord
    });
    await expect(h.resolve()).rejects.toThrow("Newer record unreadable");
  });

  it.each([2, 20])(
    "finds active history on page %s without fetching beyond it",
    async (activePage) => {
      const pages = Array.from({ length: activePage }, (_, page) =>
        Array.from({ length: 100 }, (_, index) =>
          String(page * 100 + index + 1)
        )
      );
      const activeId = pages[activePage - 1][0];
      const olderId = pages[activePage - 1][1];
      const records: Record<string, RecordFixture> = Object.fromEntries(
        pages
          .slice(0, -1)
          .flat()
          .map((id) => [
            id,
            {
              state: "success",
              logUrl: `https://github.com/${REPO}/actions/runs/${Number(id) + 1000}`,
              runPath: "unrelated.yml",
              runStatus: "completed",
              runConclusion: "success"
            }
          ])
      );
      records[activeId] = activeRecord;
      records[olderId] = missingOlderRun;
      const h = resolver([], records, { pages });
      const row = await h.resolve();
      expect(row).toMatchObject({ deploymentId: activeId, status: "pending" });
      expect(row?.recovery).toBeUndefined();
      expect(
        h.ghOrThrow.mock.calls.filter(([args]) =>
          args[1].includes("/deployments?")
        )
      ).toHaveLength(activePage);
    }
  );

  it.each(["unrelated", "terminal"] as const)(
    "refuses excess %s history after scanning twenty full unrelated pages",
    async (last) => {
      const pages = Array.from({ length: 20 }, (_, page) =>
        Array.from({ length: 100 }, (_, index) =>
          String(page * 100 + index + 1)
        )
      );
      const records = Object.fromEntries(
        pages.flat().map((id) => [
          id,
          {
            state: "failure",
            logUrl: `https://github.com/${REPO}/actions/runs/${Number(id) + 1000}`,
            runPath:
              last === "terminal" && id === "1901" ?
                DEPLOY_WORKFLOW
              : "unrelated.yml",
            runStatus: "completed",
            runConclusion: "failure"
          }
        ])
      );
      const h = resolver([], records, { pages });
      await expect(h.resolve()).rejects.toThrow("read budget");
      expect(
        h.ghOrThrow.mock.calls.filter(([args]) =>
          args[1].includes("/deployments?")
        )
      ).toHaveLength(20);
    }
  );

  it.each([DEPLOY_WORKFLOW, "unrelated.yml"])(
    "does not bypass a newer %s cleanup marker to expose an older active row",
    async (runPath) => {
      const h = resolver(["3", "2", "1"], {
        "3": {
          ...activeRecord,
          runPath,
          state: "inactive",
          runStatus: "completed",
          runConclusion: "failure",
          description: "Radius cleanup v1 previous-revision"
        },
        "2": {
          ...activeRecord,
          logUrl: `https://github.com/${REPO}/actions/runs/40`
        },
        "1": missingOlderRun
      });
      await expect(h.resolve()).rejects.toThrow("older run missing");
      expect(
        h.ghOrThrow.mock.calls.filter(([args]) =>
          args[1].endsWith("/actions/runs/42")
        )
      ).toHaveLength(1);
    }
  );
  it.each(["partial", "complete", "rerun"] as const)(
    "keeps cleanup run-scoped with %s markers across duplicate deployment records",
    async (mode) => {
      const records: Record<string, RecordFixture> = {
        "3": {
          state: "failure",
          logUrl: `https://github.com/${REPO}/actions/runs/30`,
          runPath: DEPLOY_WORKFLOW,
          runStatus: "completed",
          runConclusion: "failure",
          runAttempt: 1,
          headSha: "a".repeat(40)
        },
        "2": {
          state: "failure",
          logUrl: `https://github.com/${REPO}/actions/runs/30`,
          runPath: DEPLOY_WORKFLOW,
          runStatus: "completed",
          runConclusion: "failure",
          runAttempt: 1,
          headSha: "a".repeat(40)
        },
        "1": {
          state: "success",
          logUrl: `https://github.com/${REPO}/actions/runs/10`,
          runPath: DEPLOY_WORKFLOW,
          runStatus: "completed",
          runConclusion: "success",
          runAttempt: 1,
          headSha: "b".repeat(40)
        }
      };
      const h = resolver(["3", "2", "1"], records);
      const first = await h.resolve();
      if (!first?.recovery) throw new Error("Missing recovery projection");
      expect(first.recovery.deploymentIds).toEqual(["3", "2"]);
      const marker = cleanupMarker(first.recovery);
      expect(marker.length).toBeLessThanOrEqual(140);
      records["3"].state = "inactive";
      records["3"].description = marker;
      if (mode !== "partial") {
        records["2"].state = "inactive";
        records["2"].description = marker;
      }
      if (mode === "rerun") {
        records["3"].runAttempt = 2;
        records["2"].runAttempt = 2;
      }
      expect(await h.resolve()).toMatchObject({
        deploymentId: mode === "complete" ? "1" : "3",
        status: mode === "complete" ? "success" : "failed"
      });
    }
  );

  it("walks beyond the first 100 records without treating truncation as absence", async () => {
    const ids = Array.from({ length: 101 }, (_, index) => String(200 - index));
    const records = Object.fromEntries(
      ids.map((id, index) => [
        id,
        {
          state: "success",
          logUrl: `https://github.com/${REPO}/actions/runs/${id}`,
          runPath: index === 100 ? DEPLOY_WORKFLOW : "unrelated.yml",
          runStatus: "completed",
          runConclusion: "success"
        }
      ])
    );
    const h = resolver(ids, records);
    const ghOrThrow = vi.fn(async (args: string[]) =>
      args[1].includes("/deployments?") ?
        (args[1].includes("&page=2") ? ids.slice(100) : ids.slice(0, 100)).join(
          "\n"
        )
      : h.ghOrThrow(args)
    );
    const lookup = createDeploymentLookup({
      repository: unexpectedRepository,
      ghOrThrow,
      deployWorkflowFile: DEPLOY_WORKFLOW,
      deleteWorkflowFile: DELETE_WORKFLOW,
      readApplicationIdentity: async () => ({
        state: "known",
        application: "older-app"
      })
    });
    expect(
      await lookup.resolveEnvDeployment(REPO, ENVIRONMENT, "")
    ).toMatchObject({ app: "older-app", deploymentId: "100" });
    expect(ghOrThrow).toHaveBeenCalledWith(
      expect.arrayContaining([expect.stringContaining("&page=2")])
    );
  });

  it("refuses duplicated pages instead of silently dropping unresolved history", async () => {
    const ids = Array.from({ length: 100 }, (_, index) => String(index + 1));
    const h = resolver(
      ids,
      Object.fromEntries(
        ids.map((id) => [
          id,
          {
            state: "failure",
            logUrl: `https://github.com/${REPO}/actions/runs/${id}`,
            runPath: "unrelated.yml",
            runStatus: "completed",
            runConclusion: "failure"
          }
        ])
      )
    );
    await expect(h.resolve()).rejects.toThrow("pagination");
  });
  it("bounds the default concurrent batch to ten before walking older records", async () => {
    const release = createDeploymentDeferred<void>();
    const batchStarted = createDeploymentDeferred<void>();
    const statusIds: number[] = [];
    const ghOrThrow = async (args: string[]) => {
      const path = args[1];
      if (path.includes("/variables?")) return "AZURE_CLIENT_ID";
      if (path.includes("/deployments?"))
        return Array.from({ length: 11 }, (_, index) => String(index + 1)).join(
          "\n"
        );
      const status = /deployments\/(\d+)\/statuses/.exec(path);
      if (status) {
        const id = Number(status[1]);
        statusIds.push(id);
        if (statusIds.length === 10) batchStarted.resolve();
        if (id !== 1) await release.promise;
        return `success\thttps://github.com/${REPO}/actions/runs/${id}\t`;
      }
      const run = /actions\/runs\/(\d+)/.exec(path);
      if (run)
        return `.github/workflows/${Number(run[1]) === 11 ? DEPLOY_WORKFLOW : "unrelated.yml"}\tcompleted\tsuccess`;
      throw new Error(`Unexpected request ${path}`);
    };
    const lookup = createDeploymentLookup({
      repository: unexpectedRepository,
      readApplicationIdentity: async () => ({
        state: "known",
        application: "modeled-app"
      }),
      ghOrThrow,
      deployWorkflowFile: DEPLOY_WORKFLOW,
      deleteWorkflowFile: DELETE_WORKFLOW
    });
    const result = lookup.resolveEnvDeployment(
      REPO,
      ENVIRONMENT,
      "modeled-app"
    );
    try {
      await batchStarted.promise;
      expect(statusIds).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    } finally {
      release.resolve();
      await result;
    }
    expect(await result).toMatchObject({
      deploymentId: "11",
      app: "modeled-app",
      status: "success"
    });
    expect(statusIds).toHaveLength(11);
  });

  it("returns the failed deploy with its provider, identity and run URL", async () => {
    const harness = resolver(["20"], {
      "20": {
        state: "in_progress",
        logUrl: "https://github.com/octo/app/actions/runs/200",
        runPath: `.github/workflows/${DEPLOY_WORKFLOW}`,
        runStatus: "completed",
        runConclusion: "failure"
      }
    });

    await expect(harness.resolve()).resolves.toEqual({
      app: "radius-app",
      identity: { state: "known", application: "radius-app" },
      environment: ENVIRONMENT,
      provider: "azure",
      status: "failed",
      deploymentId: "20",
      runUrl: "https://github.com/octo/app/actions/runs/200"
    });
    expect(harness.ghOrThrow).toHaveBeenCalledWith([
      "api",
      `/repos/${REPO}/deployments/20/statuses?per_page=1`,
      "--jq",
      expect.any(String)
    ]);
    expect(harness.ghOrThrow).not.toHaveBeenCalledWith([
      "api",
      `/repos/${REPO}/deployments/20/statuses?per_page=100`,
      "--jq",
      expect.any(String)
    ]);
  });

  it("keeps a failed redeploy current when an older successful deployment exists", async () => {
    const harness = resolver(["20", "10"], {
      "20": {
        state: "failure",
        logUrl: "https://github.com/octo/app/actions/runs/200",
        runPath: `.github/workflows/${DEPLOY_WORKFLOW}`,
        runStatus: "completed",
        runConclusion: "failure"
      },
      "10": {
        state: "success",
        logUrl: "https://github.com/octo/app/actions/runs/100",
        runPath: `.github/workflows/${DEPLOY_WORKFLOW}`,
        runStatus: "completed",
        runConclusion: "success"
      }
    });

    await expect(harness.resolve()).resolves.toMatchObject({
      deploymentId: "20",
      status: "failed"
    });
  });

  it("does not treat a generic inactive deploy status as a Canvas tombstone", async () => {
    const harness = resolver(["20", "10"], {
      "20": {
        state: "inactive",
        logUrl: "https://github.com/octo/app/actions/runs/200",
        runPath: `.github/workflows/${DEPLOY_WORKFLOW}`,
        runStatus: "completed",
        runConclusion: "failure"
      },
      "10": {
        state: "success",
        logUrl: "https://github.com/octo/app/actions/runs/100",
        runPath: `.github/workflows/${DEPLOY_WORKFLOW}`,
        runStatus: "completed",
        runConclusion: "success"
      }
    });

    await expect(harness.resolve()).resolves.toMatchObject({
      deploymentId: "20",
      status: "failed"
    });
    expect(harness.ghOrThrow).not.toHaveBeenCalledWith([
      "api",
      `/repos/${REPO}/deployments/20/statuses?per_page=100`,
      "--jq",
      expect.any(String)
    ]);
  });

  it("surfaces a generic inactive failed delete as a recovery state", async () => {
    const harness = resolver(["30", "20"], {
      "30": {
        state: "inactive",
        logUrl: "https://github.com/octo/app/actions/runs/300",
        runPath: `.github/workflows/${DELETE_WORKFLOW}`,
        runStatus: "completed",
        runConclusion: "failure"
      },
      "20": {
        state: "failure",
        logUrl: "https://github.com/octo/app/actions/runs/200",
        runPath: `.github/workflows/${DEPLOY_WORKFLOW}`,
        runStatus: "completed",
        runConclusion: "failure"
      }
    });

    await expect(harness.resolve()).resolves.toMatchObject({
      deploymentId: "30",
      status: "delete-failed"
    });
  });

  it("recognizes a Canvas abandonment marker even when the inactive status has no run URL", async () => {
    const harness = resolver(["20", "10"], {
      "20": {
        state: "inactive",
        description: ABANDONED_DEPLOYMENT_DESCRIPTION
      },
      "10": {
        state: "success",
        logUrl: "https://github.com/octo/app/actions/runs/100",
        runPath: `.github/workflows/${DEPLOY_WORKFLOW}`,
        runStatus: "completed",
        runConclusion: "success"
      }
    });

    await expect(harness.resolve()).resolves.toBeNull();
    expect(harness.ghOrThrow).not.toHaveBeenCalledWith([
      "api",
      `/repos/${REPO}/deployments/20/statuses?per_page=100`,
      "--jq",
      expect.any(String)
    ]);
  });

  it("recognizes a Canvas abandonment marker without resolving its retained workflow run", async () => {
    const harness = resolver(["20", "10"], {
      "20": {
        state: "inactive",
        description: ABANDONED_DEPLOYMENT_DESCRIPTION,
        logUrl: "https://github.com/octo/app/actions/runs/200"
      },
      "10": {
        state: "success",
        logUrl: "https://github.com/octo/app/actions/runs/100",
        runPath: `.github/workflows/${DEPLOY_WORKFLOW}`,
        runStatus: "completed",
        runConclusion: "success"
      }
    });

    await expect(harness.resolve()).resolves.toBeNull();
    expect(harness.ghOrThrow).not.toHaveBeenCalledWith([
      "api",
      `/repos/${REPO}/actions/runs/200`,
      "--jq",
      expect.any(String)
    ]);
  });

  it("lets a newest Canvas tombstone remain decisive when an older record cannot be resolved", async () => {
    const harness = resolver(["20", "10"], {
      "20": {
        state: "inactive",
        description: ABANDONED_DEPLOYMENT_DESCRIPTION
      },
      "10": {
        state: "success",
        logUrl: "https://github.com/octo/app/actions/runs/100"
      }
    });
    const original = harness.ghOrThrow.getMockImplementation()!;
    harness.ghOrThrow.mockImplementation((args) => {
      if ((args[1] ?? "").includes("/actions/runs/100")) {
        return Promise.reject(new Error("expired"));
      }
      return original(args);
    });

    await expect(harness.resolve()).resolves.toBeNull();
  });

  it("fails closed when a record before any decisive result cannot be resolved", async () => {
    const harness = resolver(["20", "10"], {
      "20": {
        state: "failure",
        logUrl: "https://github.com/octo/app/actions/runs/200"
      },
      "10": {
        state: "success",
        logUrl: "https://github.com/octo/app/actions/runs/100",
        runPath: `.github/workflows/${DEPLOY_WORKFLOW}`,
        runStatus: "completed",
        runConclusion: "success"
      }
    });
    const original = harness.ghOrThrow.getMockImplementation()!;
    harness.ghOrThrow.mockImplementation((args) => {
      if ((args[1] ?? "").includes("/actions/runs/200")) {
        return Promise.reject(new Error("offline"));
      }
      return original(args);
    });

    await expect(harness.resolve()).rejects.toThrow("offline");
  });

  it("does not let an unrelated inactive workflow hide an older Radius deployment", async () => {
    const harness = resolver(["30", "20"], {
      "30": {
        state: "inactive",
        logUrl: "https://github.com/octo/app/actions/runs/300",
        runPath: ".github/workflows/verify-credentials.yml",
        runStatus: "completed",
        runConclusion: "success"
      },
      "20": {
        state: "success",
        logUrl: "https://github.com/octo/app/actions/runs/200",
        runPath: `.github/workflows/${DEPLOY_WORKFLOW}`,
        runStatus: "completed",
        runConclusion: "success"
      }
    });

    await expect(harness.resolve()).resolves.toMatchObject({
      deploymentId: "20",
      status: "success"
    });
  });

  it("surfaces a failed delete but treats a successful delete as decisive", async () => {
    const failedDelete = resolver(["30", "20"], {
      "30": {
        state: "failure",
        logUrl: "https://github.com/octo/app/actions/runs/300",
        runPath: `.github/workflows/${DELETE_WORKFLOW}`,
        runStatus: "completed",
        runConclusion: "failure"
      },
      "20": {
        state: "success",
        logUrl: "https://github.com/octo/app/actions/runs/200",
        runPath: `.github/workflows/${DEPLOY_WORKFLOW}`,
        runStatus: "completed",
        runConclusion: "success"
      }
    });
    await expect(failedDelete.resolve()).resolves.toMatchObject({
      deploymentId: "30",
      status: "delete-failed"
    });

    const successfulDelete = resolver(["40", "20"], {
      "40": {
        state: "success",
        logUrl: "https://github.com/octo/app/actions/runs/400",
        runPath: `.github/workflows/${DELETE_WORKFLOW}`,
        runStatus: "completed",
        runConclusion: "success"
      },
      "20": {
        state: "success",
        logUrl: "https://github.com/octo/app/actions/runs/200",
        runPath: `.github/workflows/${DEPLOY_WORKFLOW}`,
        runStatus: "completed",
        runConclusion: "success"
      }
    });
    await expect(successfulDelete.resolve()).resolves.toBeNull();
  });

  it("returns deleting while the latest delete workflow is still running", async () => {
    const harness = resolver(["30"], {
      "30": {
        state: "in_progress",
        logUrl: "https://github.com/octo/app/actions/runs/300",
        runPath: `.github/workflows/${DELETE_WORKFLOW}`,
        runStatus: "in_progress"
      }
    });

    await expect(harness.resolve()).resolves.toMatchObject({
      deploymentId: "30",
      status: "deleting"
    });
  });

  it("recovers a workflow run URL from older statuses only when the latest status has none", async () => {
    const harness = resolver(["20"], {
      "20": {
        state: "failure",
        previousLogUrl: "https://github.com/octo/app/actions/runs/200",
        runPath: `.github/workflows/${DEPLOY_WORKFLOW}`,
        runStatus: "completed",
        runConclusion: "failure"
      }
    });

    await expect(harness.resolve()).resolves.toMatchObject({
      deploymentId: "20",
      status: "failed",
      runUrl: "https://github.com/octo/app/actions/runs/200"
    });
    expect(harness.ghOrThrow).toHaveBeenCalledWith([
      "api",
      `/repos/${REPO}/deployments/20/statuses?per_page=100`,
      "--jq",
      expect.any(String)
    ]);
  });

  it.each([
    [
      "no status or run URL for over five minutes",
      { state: "", createdAt: "2026-12-18T11:54:59Z" }
    ],
    ["no status or a readable creation time", { state: "", createdAt: "" }],
    [
      "a creation time far ahead of the local clock",
      { state: "", createdAt: "2027-01-18T12:00:00Z" }
    ],
    [
      "a non-Actions target URL",
      { state: "pending", logUrl: "https://example.test/deployment" }
    ]
  ] as const)(
    "fails closed when the newest deployment has %s",
    async (_description, newest) => {
      const harness = resolver(["30", "20"], {
        "30": newest,
        "20": {
          state: "failure",
          logUrl: "https://github.com/octo/app/actions/runs/200",
          runPath: `.github/workflows/${DEPLOY_WORKFLOW}`,
          runStatus: "completed",
          runConclusion: "failure"
        }
      });

      await expect(harness.resolve()).rejects.toThrow(
        "Could not identify GitHub deployment 30 for environment dev."
      );
    }
  );

  it("returns a deployment beyond the parallel batch and soft-fails provider discovery", async () => {
    const harness = resolver(
      ["30", "25", "20"],
      {
        "30": {
          state: "success",
          logUrl: "https://github.com/octo/app/actions/runs/300",
          runPath: ".github/workflows/verify-credentials.yml",
          runStatus: "completed",
          runConclusion: "success"
        },
        "25": {
          state: "success",
          logUrl: "https://github.com/octo/app/actions/runs/250",
          runPath: ".github/workflows/cleanup.yml",
          runStatus: "completed",
          runConclusion: "success"
        },
        "20": {
          state: "success",
          logUrl: "https://github.com/octo/app/actions/runs/200",
          runPath: `.github/workflows/${DEPLOY_WORKFLOW}`,
          runStatus: "completed",
          runConclusion: "success"
        }
      },
      { variables: new Error("unavailable"), maxParallelRecords: 2 }
    );

    await expect(harness.resolve("")).resolves.toEqual({
      app: "radius-app",
      identity: { state: "known", application: "radius-app" },
      environment: ENVIRONMENT,
      provider: "",
      status: "success",
      deploymentId: "20",
      runUrl: "https://github.com/octo/app/actions/runs/200"
    });
    expect(harness.ghOrThrow).toHaveBeenCalledWith([
      "api",
      `/repos/${REPO}/deployments/20/statuses?per_page=1`,
      "--jq",
      expect.any(String)
    ]);
  });

  it("skips unrelated workflows after the parallel batch", async () => {
    const harness = resolver(
      ["40", "30", "20"],
      {
        "40": {
          state: "success",
          logUrl: "https://github.com/octo/app/actions/runs/400",
          runPath: ".github/workflows/verify-credentials.yml",
          runStatus: "completed",
          runConclusion: "success"
        },
        "30": {
          state: "success",
          logUrl: "https://github.com/octo/app/actions/runs/300",
          runPath: ".github/workflows/cleanup.yml",
          runStatus: "completed",
          runConclusion: "success"
        },
        "20": {
          state: "success",
          logUrl: "https://github.com/octo/app/actions/runs/200",
          runPath: `.github/workflows/${DEPLOY_WORKFLOW}`,
          runStatus: "completed",
          runConclusion: "success"
        }
      },
      { maxParallelRecords: 1 }
    );

    await expect(harness.resolve()).resolves.toMatchObject({
      deploymentId: "20",
      status: "success"
    });
  });

  it.each([
    ["RADIUS_MANAGED\nRADIUS_CLOUD\nRADIUS_CLOUD_IMAGE", "fabrikam"],
    // Its settings alone don't name a cloud, and a reserved name isn't one.
    ["RADIUS_MANAGED\nRADIUS_CLOUD_IMAGE", ""],
    ["RADIUS_CLOUD", "system", ""]
  ])(
    "names a deployment's plugin cloud from %j",
    async (variables, pluginCloud, provider = pluginCloud) => {
      const harness = resolver(
        ["20"],
        {
          "20": {
            state: "success",
            logUrl: "https://github.com/octo/app/actions/runs/200",
            runPath: `.github/workflows/${DEPLOY_WORKFLOW}`,
            runStatus: "completed",
            runConclusion: "success"
          }
        },
        { variables, pluginCloud }
      );

      await expect(harness.resolve()).resolves.toMatchObject({ provider });
    }
  );

  it("returns null for an environment with no deployment records", async () => {
    const harness = resolver([], {}, { variables: "AWS_ROLE_ARN" });

    await expect(harness.resolve()).resolves.toBeNull();
  });

  it("propagates deployment history lookup failures", async () => {
    const failure = new Error("GitHub unavailable");
    const ghOrThrow = vi.fn((args: string[]) =>
      args[1]?.includes("/variables?") ?
        Promise.resolve("")
      : Promise.reject(failure)
    );

    await expect(
      createDeploymentLookup({
        repository: unexpectedRepository,
        readApplicationIdentity: async () => {
          throw new Error("Unexpected identity read");
        },
        ghOrThrow,
        deployWorkflowFile: DEPLOY_WORKFLOW,
        deleteWorkflowFile: DELETE_WORKFLOW,
        maxParallelRecords: 10
      }).resolveEnvDeployment(REPO, ENVIRONMENT, "app")
    ).rejects.toBe(failure);
  });
});

describe("runs that failed before changing anything", () => {
  const run = (
    runId: number,
    overrides: Partial<RecordFixture> = {}
  ): RecordFixture => ({
    state: "failure",
    logUrl: `https://github.com/${REPO}/actions/runs/${runId}`,
    runPath: DEPLOY_WORKFLOW,
    runStatus: "completed",
    runConclusion: "failure",
    runAttempt: 1,
    headSha: "a".repeat(40),
    ...overrides
  });
  const stopped = (runId: number, overrides: Partial<RecordFixture> = {}) =>
    run(runId, { jobs: [stoppedAtPreflight], ...overrides });
  const healthy = run(40, { state: "success", runConclusion: "success" });
  const jobReads = (h: ReturnType<typeof resolver>) =>
    h.ghOrThrow.mock.calls.filter(([args]) => args[1].includes("/jobs")).length;

  it("keeps the running app listed and notes the failed deploy", async () => {
    // A dispatched deploy run has two records: the detect job and the deploy job.
    const records = { "10": stopped(50), "9": stopped(50), "8": healthy };
    const h = resolver(["10", "9", "8"], records);
    const note = {
      workflow: "deploy",
      runUrl: `https://github.com/${REPO}/actions/runs/50`
    };
    expect(await h.list()).toMatchObject({
      deployment: {
        deploymentId: "8",
        status: "success",
        identity: { state: "known", application: "radius-app" },
        preflightFailure: note
      },
      selection: { deploymentId: "8", runId: 40 },
      incomplete: false
    });
    expect(jobReads(h)).toBe(1);
    // A delete must still name the newest record, the failed run's deploy job.
    expect((await h.list()).deployment?.deleteAnchor).toEqual({
      deploymentId: "10",
      runUrl: `https://github.com/${REPO}/actions/runs/50`,
      runAttempt: 1
    });
    // Delete and cleanup resolve the same row the listing offered.
    expect(await h.resolve()).toMatchObject({
      deploymentId: "8",
      status: "success",
      preflightFailure: note
    });
  });

  it("notes the newest of several stopped runs, including a delete", async () => {
    const h = resolver(["11", "10", "8"], {
      "11": stopped(51, { runPath: DELETE_WORKFLOW }),
      "10": stopped(50, { runConclusion: "cancelled" }),
      "8": healthy
    });
    for (const result of [(await h.list()).deployment, await h.resolve()])
      expect(result).toMatchObject({
        deploymentId: "8",
        status: "success",
        preflightFailure: {
          workflow: "delete",
          runUrl: `https://github.com/${REPO}/actions/runs/51`
        },
        deleteAnchor: { deploymentId: "11", runAttempt: 1 }
      });
  });

  it("keeps a deploy that failed partway as the current row", async () => {
    const h = resolver(["10", "9"], { "10": stopped(50), "9": run(49) });
    expect(await h.list()).toMatchObject({
      deployment: {
        deploymentId: "9",
        status: "failed",
        preflightFailure: { workflow: "deploy" }
      }
    });
  });

  it.each([
    ["no older deployment", ["10"], {}],
    [
      "an app deleted before the failed deploy",
      ["10", "9"],
      { "9": run(49, { runPath: DELETE_WORKFLOW, runConclusion: "success" }) }
    ],
    [
      "abandoned tracking before the failed deploy",
      ["10", "9"],
      {
        "9": {
          state: "inactive",
          description: ABANDONED_DEPLOYMENT_DESCRIPTION
        }
      }
    ]
  ] as const)(
    "shows the failed run itself when there is %s",
    async (_name, ids, older) => {
      const h = resolver([...ids], { "10": stopped(50), ...older });
      const listed = (await h.list()).deployment;
      const resolved = await h.resolve();
      for (const result of [listed, resolved]) {
        expect(result).toMatchObject({ deploymentId: "10", status: "failed" });
        expect(result?.preflightFailure).toBeUndefined();
        expect(result?.deleteAnchor).toBeUndefined();
      }
      // Cleanup details need the run's recovery evidence, as before.
      expect(resolved?.recovery).toMatchObject({
        runId: 50,
        runAttempt: 1,
        deploymentIds: ["10"],
        canMarkCleanupComplete: true,
        confirmation: "radius-app/dev"
      });
    }
  );

  it("clears a lone failed run once its own cleanup is marked", async () => {
    const records = { "10": stopped(50), "9": stopped(50) };
    const h = resolver(["10", "9"], records);
    const recovery = (await h.resolve())?.recovery;
    if (!recovery) throw new Error("Missing recovery");
    expect(recovery.deploymentIds).toEqual(["10", "9"]);
    for (const id of ["10", "9"] as const) {
      records[id].state = "inactive";
      records[id].description = cleanupMarker(recovery);
    }
    expect(await h.resolve()).toBeNull();
    expect(await h.list()).toEqual({ deployment: null, incomplete: false });
  });

  it("clears every failed run in one cleanup when nothing older is deployed", async () => {
    const records = { "11": stopped(51), "10": stopped(50) };
    const h = resolver(["11", "10"], records);
    const recovery = (await h.resolve())?.recovery;
    if (!recovery?.preflightRuns) throw new Error("Missing preflight runs");
    expect(recovery).toMatchObject({ runId: 51, deploymentIds: ["11"] });
    expect(recovery.preflightRuns).toEqual([
      expect.objectContaining({ runId: 50, deploymentIds: ["10"] })
    ]);
    for (const run of [recovery, ...recovery.preflightRuns])
      for (const id of run.deploymentIds) {
        const record = records[id as keyof typeof records];
        record.state = "inactive";
        record.description = cleanupMarker(run);
      }
    expect(await h.resolve()).toBeNull();
  });

  it("keeps a failed run hidden when an earlier build marked its cleanup", async () => {
    const records = { "10": stopped(50), "8": healthy };
    const marked = resolver(["10"], { "10": stopped(50) });
    const recovery = (await marked.resolve())?.recovery;
    if (!recovery) throw new Error("Missing recovery");
    records["10"].state = "inactive";
    records["10"].description = cleanupMarker(recovery);
    const h = resolver(["10", "8"], records);
    for (const result of [(await h.list()).deployment, await h.resolve()]) {
      expect(result).toMatchObject({ deploymentId: "8", status: "success" });
      expect(result?.preflightFailure).toBeUndefined();
      expect(result?.deleteAnchor).toBeUndefined();
    }
  });

  it("lets cleanup of the restored row also mark the runs above it", async () => {
    const records = {
      "11": stopped(51, { runPath: DELETE_WORKFLOW }),
      "10": stopped(50),
      "9": stopped(50),
      "8": run(40)
    };
    const h = resolver(["11", "10", "9", "8"], records);
    const recovery = (await h.resolve())?.recovery;
    if (!recovery?.preflightRuns) throw new Error("Missing preflight runs");
    expect(recovery).toMatchObject({ runId: 40, deploymentIds: ["8"] });
    expect(recovery.preflightRuns).toEqual([
      expect.objectContaining({ runId: 51, deploymentIds: ["11"] }),
      expect.objectContaining({ runId: 50, deploymentIds: ["10", "9"] })
    ]);
    for (const run of [recovery, ...recovery.preflightRuns])
      for (const id of run.deploymentIds) {
        const record = records[id as keyof typeof records];
        record.state = "inactive";
        record.description = cleanupMarker(run);
      }
    expect(await h.resolve()).toBeNull();
    expect(await h.list()).toEqual({ deployment: null, incomplete: false });
  });

  it("shows the failed run when the first history page holds nothing else", async () => {
    // Only a full page reports more history; fill it with one run's records.
    const page = Array.from({ length: 100 }, (_, i) => String(1000 + i));
    const records: Record<string, RecordFixture> = Object.fromEntries(
      page.map((id) => [id, stopped(50)])
    );
    const h = resolver([], records, { pages: [page, ["9"]] });
    expect(await h.list()).toMatchObject({
      deployment: { deploymentId: "1000", status: "failed" },
      incomplete: true
    });
    expect(jobReads(h)).toBe(1);
  });

  it.each([
    [
      "an earlier attempt reached setup",
      { runAttempt: 2, jobs: [reachedSetup, stoppedAtPreflight] }
    ],
    ["the jobs list is incomplete", { jobs: [{ total_count: 3, jobs: [] }] }],
    ["the run has too many attempts", { runAttempt: 11 }],
    ["the run is from another repository", { runRepository: "other/app" }]
  ] as const)(
    "keeps a failed run current when %s",
    async (_name, overrides) => {
      const h = resolver(["10", "8"], {
        "10": stopped(50, overrides),
        "8": healthy
      });
      expect(await h.list()).toMatchObject({
        deployment: { deploymentId: "10", status: "failed" }
      });
      expect(await h.resolve()).toMatchObject({ deploymentId: "10" });
    }
  );

  it("skips a run only when every attempt stopped before changes", async () => {
    const h = resolver(["10", "8"], {
      "10": stopped(50, {
        runAttempt: 2,
        jobs: [stoppedAtPreflight, stoppedAtPreflight]
      }),
      "8": healthy
    });
    expect(await h.list()).toMatchObject({
      deployment: {
        deploymentId: "8",
        preflightFailure: { workflow: "deploy" },
        deleteAnchor: { deploymentId: "10", runAttempt: 2 }
      }
    });
    expect(
      h.ghOrThrow.mock.calls
        .map(([args]) => args[1])
        .filter((path) => path.includes("/jobs"))
    ).toEqual([
      `/repos/${REPO}/actions/runs/50/attempts/1/jobs?per_page=100`,
      `/repos/${REPO}/actions/runs/50/attempts/2/jobs?per_page=100`
    ]);
  });

  it("never reads jobs for a successful or unfinished run", async () => {
    const h = resolver(["8"], { "8": healthy });
    const active = resolver(["9"], { "9": activeRecord });
    await h.list();
    await h.resolve();
    await active.list();
    expect(jobReads(h) + jobReads(active)).toBe(0);
  });

  it("propagates a jobs read failure", async () => {
    const h = resolver(["10", "8"], {
      "10": stopped(50, { jobs: new Error("HTTP 502: jobs unavailable") }),
      "8": healthy
    });
    await expect(h.list()).rejects.toThrow("jobs unavailable");
    await expect(h.resolve()).rejects.toThrow("jobs unavailable");
  });
});

describe("repository application-name compatibility", () => {
  const sha = "a".repeat(40);
  const repo = "acme/repo";
  const revision = (ref: string) =>
    `/repos/${repo}/commits/${encodeURIComponent(ref)}`;
  const file = (path: string) => `/repos/${repo}/contents/${path}?ref=${sha}`;
  const managed = file(".radius/app.bicep");
  const root = file("app.bicep");
  const ref = "feature/model";
  const tip = { sha };
  const named = (source: string) => ({
    encoding: "base64",
    content: Buffer.from(source).toString("base64"),
    size: Buffer.byteLength(source)
  });
  function lookup(
    ...responses: {
      path: string;
      json?: unknown;
      status?: number;
      error?: Error;
    }[]
  ) {
    const execute = vi.fn<DeploymentCommandExecutor>(
      (command, _args, _options, callback) => {
        expect(command).toBe("gh");
        const reply = responses.shift();
        if (!reply) throw new Error("Unexpected GitHub request");
        if (reply.error) throw reply.error;
        if (reply.status)
          callback({ code: 1 }, "", `gh: lookup failed (HTTP ${reply.status})`);
        else callback(null, JSON.stringify(reply.json), "");
        return {};
      }
    );
    const expected = responses.map(({ path }) => ["api", path]);
    return {
      assertReads: () =>
        expect(execute.mock.calls.map((call) => call[1])).toEqual(expected),
      lookup: createDeploymentLookup({
        repository: createDeploymentRepository({
          execute,
          redactDiagnostic: String
        }),
        readApplicationIdentity: async () => {
          throw new Error("Unexpected identity read");
        },
        ghOrThrow: async () => {
          throw new Error("Unexpected legacy GitHub read");
        },
        deployWorkflowFile: DEPLOY_WORKFLOW,
        deleteWorkflowFile: DELETE_WORKFLOW
      })
    };
  }

  it("resolves the escaped branch and returns the preferred definition from its commit", async () => {
    const h = lookup(
      { path: revision(ref), json: tip },
      { path: managed, json: named("name: 'modeled-app'") }
    );
    await expect(h.lookup.inspectRepoApplication(repo, ref)).resolves.toEqual({
      kind: "defined",
      name: "modeled-app",
      path: ".radius/app.bicep",
      branch: ref
    });
    h.assertReads();
  });

  it.each([named(""), named("param location string")])(
    "falls back to root at the same commit when the preferred definition has no name",
    async (json) => {
      const h = lookup(
        { path: revision(ref), json: tip },
        { path: managed, json },
        { path: root, json: named("name: 'legacy-app'") }
      );
      await expect(h.lookup.resolveRepoAppName(repo, ref)).resolves.toBe(
        "legacy-app"
      );
      h.assertReads();
    }
  );

  it("confirms both files are absent only after proving the exact commit after each 404", async () => {
    const h = lookup(
      { path: revision("main"), json: tip },
      { path: managed, status: 404 },
      { path: revision(sha), json: tip },
      { path: root, status: 404 },
      { path: revision(sha), json: tip }
    );
    await expect(h.lookup.inspectRepoApplication(repo, "")).resolves.toEqual({
      kind: "unconfirmed",
      fallbackName: "repo",
      unavailable: false
    });
    h.assertReads();
  });

  it("keeps the basename display fallback when the GitHub executor throws", async () => {
    const h = lookup({
      path: revision(ref),
      error: new Error("GitHub executor failed")
    });
    await expect(h.lookup.resolveRepoAppName(repo, ref)).resolves.toBe("repo");
    h.assertReads();
  });

  it.each([{ status: 404 }, { json: { sha: "short" } }])(
    "does not read files or infer absence when the ref cannot be resolved: %j",
    async (reply) => {
      const h = lookup({ path: revision(ref), ...reply });
      await expect(h.lookup.inspectRepoApplication(repo, ref)).resolves.toEqual(
        {
          kind: "unconfirmed",
          fallbackName: "repo",
          unavailable: true
        }
      );
      h.assertReads();
    }
  );

  it.each([{ status: 404 }, { json: { sha: "b".repeat(40) } }])(
    "does not infer absence when a 404 cannot be backed by the pinned revision: %j",
    async (reply) => {
      const h = lookup(
        { path: revision(ref), json: tip },
        { path: managed, status: 404 },
        { path: revision(sha), ...reply },
        { path: root, status: 404 },
        { path: revision(sha), json: tip }
      );
      await expect(h.lookup.inspectRepoApplication(repo, ref)).resolves.toEqual(
        {
          kind: "unconfirmed",
          fallbackName: "repo",
          unavailable: true
        }
      );
      h.assertReads();
    }
  );

  it.each([
    {
      failure: "permission denied",
      preferred: [{ path: managed, status: 403 }]
    },
    {
      failure: "unverifiable 404",
      preferred: [
        { path: managed, status: 404 },
        { path: revision(sha), json: { sha: "b".repeat(40) } }
      ]
    }
  ])("keeps a named root unconfirmed after $failure", async ({ preferred }) => {
    const h = lookup({ path: revision(ref), json: tip }, ...preferred, {
      path: root,
      json: named("name: 'legacy-app'")
    });
    await expect(h.lookup.inspectRepoApplication(repo, ref)).resolves.toEqual({
      kind: "unconfirmed",
      fallbackName: "legacy-app",
      unavailable: true
    });
    h.assertReads();
  });

  it.each([
    { status: 403 },
    { json: [{ name: "subfile" }] },
    { json: { encoding: "none", content: "", size: 2 } },
    { json: { ...named("name: 'invalid'"), size: 1 } }
  ])("does not mistake an unreadable file for missing: %j", async (reply) => {
    const h = lookup(
      { path: revision(ref), json: tip },
      { path: managed, ...reply },
      { path: root, json: named("") }
    );
    await expect(h.lookup.inspectRepoApplication(repo, ref)).resolves.toEqual({
      kind: "unconfirmed",
      fallbackName: "repo",
      unavailable: true
    });
    h.assertReads();
  });
});

describe("a run that hasn't reported its application yet", () => {
  const PENDING_REASON =
    "The workflow run is in progress and hasn't reported its application yet.";
  const runningDelete: RecordFixture = {
    ...activeRecord,
    runPath: DELETE_WORKFLOW,
    runTitle: "Radius - Delete dev [radius:v1 app=todo] dep-abc"
  };
  const runningDeploy: RecordFixture = {
    ...activeRecord,
    runTitle: "Radius - Deploy dev [radius:v1 app=todo] dep-abc"
  };
  // The real identity reader over a run with no artifacts yet.
  const listWithoutArtifacts = (record: RecordFixture) => {
    const h = resolver(["7"], { "7": record });
    const listWorkflowArtifacts = vi.fn(async () => []);
    const lookup = createDeploymentLookup({
      repository: unexpectedRepository,
      ghOrThrow: h.ghOrThrow,
      readApplicationIdentity: createDeploymentIdentityReader({
        listWorkflowArtifacts,
        downloadWorkflowArtifact: () => {
          throw new Error("Unexpected artifact download");
        },
        redactDiagnostic: String
      }),
      deployWorkflowFile: DEPLOY_WORKFLOW,
      deleteWorkflowFile: DELETE_WORKFLOW
    });
    return { list: () => lookup.listEnvDeployment(REPO, ENVIRONMENT, "") };
  };

  it.each([
    ["deploy", runningDeploy, "pending"],
    ["delete", runningDelete, "deleting"]
  ] as const)(
    "shows a running %s with the application its title declares",
    async (_workflow, record, status) => {
      const { deployment } = await listWithoutArtifacts(record).list();
      expect(deployment).toMatchObject({
        app: "",
        status,
        identity: {
          state: "pending",
          reason: PENDING_REASON,
          application: "todo"
        }
      });
    }
  );

  it.each([
    [
      "an unknown application",
      "Radius - Deploy dev [radius:v1 app=unknown] dep-abc"
    ],
    [
      "another environment",
      "Radius - Deploy prod [radius:v1 app=todo] dep-abc"
    ],
    ["the other workflow", "Radius - Delete dev [radius:v1 app=todo] dep-abc"],
    ["no marker", "Radius - Deploy dev"],
    ["no title", undefined]
  ])("names no application when the title has %s", async (_case, runTitle) => {
    const { deployment } = await listWithoutArtifacts({
      ...runningDeploy,
      runTitle
    }).list();
    expect(deployment?.identity).toEqual({
      state: "pending",
      reason: PENDING_REASON
    });
  });

  it.each([
    ["completed", "failure"],
    ["", ""]
  ])(
    "keeps a finished or unreadable run (status %j) without evidence missing or expired",
    async (runStatus, runConclusion) => {
      const { deployment } = await listWithoutArtifacts({
        ...runningDeploy,
        state: "failure",
        runStatus,
        runConclusion
      }).list();
      expect(deployment?.identity).toEqual({
        state: "unavailable",
        reason:
          "Application identity is unavailable; the run's identity artifact is missing or expired."
      });
    }
  );

  it("does not use the title to override evidence the run already published", async () => {
    const h = resolver(["7"], { "7": runningDeploy });
    const readApplicationIdentity = vi.fn(
      async (): Promise<DeploymentApplicationIdentity> => ({
        state: "unavailable",
        reason: "Mismatch"
      })
    );
    const { deployment } = await createDeploymentLookup({
      repository: unexpectedRepository,
      ghOrThrow: h.ghOrThrow,
      readApplicationIdentity,
      deployWorkflowFile: DEPLOY_WORKFLOW,
      deleteWorkflowFile: DELETE_WORKFLOW
    }).listEnvDeployment(REPO, ENVIRONMENT, "");
    expect(deployment?.identity).toEqual({
      state: "unavailable",
      reason: "Mismatch"
    });
    expect(readApplicationIdentity).toHaveBeenCalledWith(
      REPO,
      ENVIRONMENT,
      42,
      "deploy",
      true
    );
  });
});

describe("a deployment record GitHub hasn't linked to its run yet", () => {
  const starting = {
    app: "",
    status: "pending",
    deploymentId: "30",
    runUrl: "",
    identity: {
      state: "pending",
      reason:
        "A workflow run is starting and hasn't reported its application yet."
    }
  };
  const older: RecordFixture = {
    state: "success",
    logUrl: `https://github.com/${REPO}/actions/runs/200`,
    runPath: `.github/workflows/${DEPLOY_WORKFLOW}`,
    runStatus: "completed",
    runConclusion: "success"
  };

  it.each([
    ["just now", "2026-12-18T12:00:00Z"],
    ["almost five minutes ago", "2026-12-18T11:55:01Z"],
    ["ahead of the local clock", "2026-12-18T12:00:30Z"]
  ])(
    "shows a record created %s as a starting run instead of the older deployment",
    async (_when, createdAt) => {
      const h = resolver(["30", "20"], {
        "30": { state: "", createdAt },
        "20": older
      });
      expect((await h.list()).deployment).toMatchObject(starting);
      expect(await h.resolve()).toMatchObject(starting);
      expect(h.ghOrThrow).toHaveBeenCalledWith([
        "api",
        `/repos/${REPO}/deployments/30`,
        "--jq",
        '.created_at // ""'
      ]);
    }
  );

  it("answers from a starting newest record without reading older history", async () => {
    const h = resolver(["30", "20"], {
      "30": { state: "", createdAt: "2026-12-18T12:00:00Z" },
      "20": missingOlderRun
    });
    expect(await h.resolve()).toMatchObject(starting);
    expect((await h.list()).deployment).toMatchObject(starting);
  });

  it("refuses a delete of a starting run", async () => {
    const h = resolver(["30"], {
      "30": { state: "", createdAt: "2026-12-18T12:00:00Z" }
    });
    const row = await h.resolve();
    expect(deploymentIdentityRefusal(row, "radius-app")).toEqual({
      status: 409,
      error:
        "A deploy or delete run is still in progress in this environment. Nothing was changed. Try again after the run finishes."
    });
  });

  it("propagates a failed creation-time read", async () => {
    const h = resolver(["30"], { "30": { state: "" } });
    await expect(h.resolve()).rejects.toThrow("unexpected record read 30");
  });

  it("does not read the creation time of a record that links its run", async () => {
    const h = resolver(["20"], { "20": older });
    await h.resolve();
    expect(
      h.ghOrThrow.mock.calls.some(([args]) =>
        /\/deployments\/\d+$/.test(args[1] ?? "")
      )
    ).toBe(false);
  });
});
