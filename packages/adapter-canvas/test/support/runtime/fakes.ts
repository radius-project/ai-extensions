// Shared test fakes for the runtime factory unit suites. This file lives outside
// src/ so test infrastructure cannot be counted as production coverage.
//
// Every fake here is in-memory only: no port is bound, no CLI is spawned, no
// network call is made, and no real filesystem is mutated. Pure, already
// well-tested adapter modules (source-refs.ts,
// publish-targets.ts) are reused as-is since they perform no I/O themselves;
// everything that actually touches the outside world (servers, github,
// workspace/git, rad, fetch, fs, execFile, the SDK session) is faked.

import { vi } from "vitest";
import type { Mock } from "vitest";
import { computeGraphDiff } from "@radius-project/core";
import type {
  GraphSourceIdentity,
  GraphSourceRead
} from "@radius-project/core";
import {
  getSourceRefResources,
  prepareSourceRefResources,
  setSourceRefResources,
  updateSourceRefs
} from "../../../src/source-refs.js";
import {
  resolveExistingRadiusArtifact,
  resolveRadiusArtifactTarget,
  resolveStagingDirPrefix,
  validateGhcrTargetForRepo
} from "../../../src/publish-targets.js";
import {
  isWorkspacePath,
  isWorkspaceSelection
} from "../../../src/workspace.js";
import { renderPrDiffMarkdown } from "../../../src/pr-diff-markdown.js";
import { createSessionHolder } from "../../../src/runtime/session.js";
import { createEnvironmentExecutionOwner } from "../../../src/runtime/environment-execution-owner.js";
import { createFakeDeploymentRuntime } from "./deployment.js";
import type { SessionPort } from "../../../src/runtime/session.js";
import type {
  RadiusExtensionDependencies,
  WorkspaceContext
} from "../../../src/runtime/dependencies.js";
import type {
  CanvasServerEntry,
  SessionPromptMessage
} from "../../../src/server.js";
import type { CanvasGraphResource } from "../../../src/shared.js";

export interface FakeServer {
  close: Mock;
  closeAllConnections?: Mock;
  closed: boolean;
}

export function createFakeServerEntry(
  instanceId: string,
  page: string
): CanvasServerEntry {
  const fakeServer: FakeServer = {
    closed: false,
    closeAllConnections: vi.fn(),
    close: vi.fn((cb?: () => void) => {
      fakeServer.closed = true;
      cb?.();
    })
  };
  return {
    server: fakeServer as unknown as CanvasServerEntry["server"],
    baseUrl: `http://127.0.0.1:0/${instanceId}`,
    url: `http://127.0.0.1:0/${instanceId}/?page=${page}`,
    page,
    state: {}
  };
}

export function createFakeSession(
  overrides: Partial<SessionPort> = {}
): SessionPort {
  return {
    workspacePath: "/workspace",
    log: vi.fn(),
    send: vi.fn(async () => undefined),
    rpc: { canvas: { open: vi.fn(async () => ({})) } },
    metadata: { snapshot: vi.fn(async () => ({})) },
    ...overrides
  };
}

export interface FakeDependenciesOptions {
  radiusEnabled?: boolean;
  defaultBranch?: string;
  workspaceContext?: WorkspaceContext;
  bicepByRepoBranch?: Record<string, string | null>;
  // Keyed `workspace:<repo>@<branch>:<repoPath>` / `remote:<repo>@<branch>:<repoPath>`.
  filesByRepoBranch?: Record<string, string | null>;
  // Keyed `workspace:<workspacePath>` / `<repo>@<branch>`.
  headCommits?: Record<string, string>;
  // Answer for workspaceSourceChangedSince; undefined means "git cannot say".
  sourceChangedSince?: boolean;
  // Answer for workspaceModelRecoverable. Defaults to true, the ordinary case
  // of a committed, unmodified model, so tests opt in to the risky states.
  modelRecoverable?: boolean;
  generatorVersion?: string;
  // Radius version the installed CLI uses. Defaults to "0.60", the version the
  // shared origin fixtures record.
  radiusVersion?: string;
  // Newest modeling-run staging activity in the workspace checkout. Defaults to
  // null: no run in flight, which is the ordinary case, so tests opt in to a
  // run that is already under way.
  modelingRunLastActivityAtMs?: number | null;
  // Worktree file listings keyed `<repo>@<branch>`. A missing key resolves to
  // null, matching fetchWorkspaceTree's "could not list" answer.
  workspaceTreeByRepoBranch?: Record<string, string[] | null>;
  // Remote git-tree listings keyed `<repo>@<branch>`. A missing key resolves to
  // an empty array, matching what the real lister returns on failure.
  remoteTreeByRepoBranch?: Record<string, string[]>;
}

// Builds a complete RadiusExtensionDependencies fake. `servers` is a real Map
// (not a fake) since it is just in-memory bookkeeping the SUT is expected to
// read/write directly, mirroring the production runtime's server Map.
export function createFakeDependencies(options: FakeDependenciesOptions = {}) {
  const servers = new Map<string, CanvasServerEntry>();
  const sessionHolder = createSessionHolder();
  const executionOwner = createEnvironmentExecutionOwner();
  const pluginUpdateAnswers = new Map<string, number>();

  const workspaceContext: WorkspaceContext = options.workspaceContext ?? {
    workspacePath: "/workspace",
    repo: "acme/widgets",
    branch: "main"
  };

  const bicepByRepoBranch = options.bicepByRepoBranch ?? {};
  const filesByRepoBranch = options.filesByRepoBranch ?? {};
  const headCommits = options.headCommits ?? {};
  const workspaceTreeByRepoBranch = options.workspaceTreeByRepoBranch ?? {};
  const remoteTreeByRepoBranch = options.remoteTreeByRepoBranch ?? {};

  const getOrCreateServer = vi.fn(
    async (instanceId: string, page?: string): Promise<CanvasServerEntry> => {
      let entry = servers.get(instanceId);
      if (entry) {
        if (page && entry.page !== page) {
          entry.page = page;
          entry.url = `${entry.baseUrl}/?page=${page}`;
        }
        return entry;
      }
      entry = createFakeServerEntry(instanceId, page || "graph");
      servers.set(instanceId, entry);
      return entry;
    }
  );

  let lastWebviewActivityAt = 0;

  const capturedHostCallbacks: {
    authoringLifecycle?: Parameters<
      RadiusExtensionDependencies["hostCallbacks"]["setAuthoringLifecycle"]
    >[0];
    appBicepHandoff?: Parameters<
      RadiusExtensionDependencies["hostCallbacks"]["setAppBicepHandoff"]
    >[0];
    deployRepairHandoff?: Parameters<
      RadiusExtensionDependencies["hostCallbacks"]["setDeployRepairHandoff"]
    >[0];
    deployFailureNotice?:
      | ((input: {
          repo: string;
          branch: string;
          error: string;
          deployRunUrl: string;
          instanceId: string;
        }) => unknown)
      | null;
    openSourceHandler?: (input: {
      path: string;
      line: number;
      instanceId: string;
      state?: { workspacePath?: string };
    }) => Promise<unknown>;
    sessionPromptHandler?: (
      prompt: string | SessionPromptMessage
    ) => Promise<unknown>;
  } = {};

  const graphReadFile = vi.fn(
    async (
      source: GraphSourceIdentity,
      repoPath: string
    ): Promise<GraphSourceRead> => {
      try {
        const local = source.kind === "workspace";
        const content = await (local ?
          deps.appModel.fetchWorkspaceFile(
            {
              workspacePath: source.workspacePath,
              workspaceRepo: source.repo,
              workspaceBranch: source.ref
            },
            source.repo,
            source.ref,
            repoPath
          )
        : deps.appModel.fetchRepoFile(source.repo, source.ref, repoPath));
        return content === null ?
            {
              status: "absent",
              source: { ...source, definitionPath: repoPath }
            }
          : {
              status: "present",
              source: { ...source, definitionPath: repoPath },
              content
            };
      } catch (error) {
        return { status: "unavailable", source, diagnostic: String(error) };
      }
    }
  );

  const deps: RadiusExtensionDependencies = {
    logError: vi.fn(),
    automaticPluginUpdates: false,
    pluginUpdatePreferences: {
      lastAnsweredAt: async (marketplace) =>
        pluginUpdateAnswers.get(marketplace),
      rememberAnswer: async (marketplace, answeredAt) => {
        pluginUpdateAnswers.set(marketplace, answeredAt);
      }
    },
    session: sessionHolder,
    // Instant, so no suite spends real seconds inside a runtime wait. The
    // durations themselves are asserted by the unit tests that own them.
    clock: {
      now: () => Date.now(),
      wait: vi.fn(async () => {})
    },
    servers,
    getOrCreateServer,
    stopServer: vi.fn(async (instanceId, force) => {
      const entry = servers.get(instanceId);
      if (!entry) return;
      entry.observation?.stop();
      servers.delete(instanceId);
      if (force) entry.server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => {
        entry.server.close((error) => {
          if (
            error &&
            !("code" in error && error.code === "ERR_SERVER_NOT_RUNNING")
          )
            reject(error);
          else resolve();
        });
      });
    }),
    getLastWebviewActivityAt: vi.fn(() => lastWebviewActivityAt),
    workspace: {
      hasRadiusApplicationModel: vi.fn(
        async () => options.radiusEnabled ?? false
      ),
      detectWorkspaceContext: vi.fn(async () => workspaceContext),
      defaultBranchForState: vi.fn(
        (state) => (state?.contextBranch as string) || "main"
      ),
      // Real implementation, not a restatement. This predicate is fail-closed on
      // an empty repo or branch, and the "never a false unsupported" argument
      // rests on it, so a hand-synced copy that drifted looser would let tests
      // assert behavior production cannot produce.
      isWorkspaceSelection: vi.fn(isWorkspaceSelection),
      fetchWorkspaceTree: vi.fn(
        async (
          _state,
          repo: string | null | undefined,
          branch: string | null | undefined
        ) => workspaceTreeByRepoBranch[`${repo}@${branch}`] ?? null
      ),
      parseRepoFromRemote: vi.fn((url: unknown) => {
        const match = String(url || "").match(
          /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/
        );
        return match ? match[1] : "";
      }),
      toSafeRepoRelPath: vi.fn((input: unknown) => {
        const raw = String(input ?? "");
        if (!raw || raw.includes("..")) throw new Error("invalid path");
        return raw.replace(/^\/+/, "");
      }),
      workspaceFileExists: vi.fn(async () => true),
      // Real implementation: path confinement is exactly the behavior the gate
      // depends on, so a hand-rolled fake would test the wrong thing.
      isWorkspacePath: vi.fn(isWorkspacePath)
    },
    github: {
      getContent: vi.fn(async () => null),
      getContentBytes: vi.fn(async () => null),
      listNames: vi.fn(async () => []),
      treePaths: vi.fn(
        async (requestedRepo: string, branch = "main") =>
          remoteTreeByRepoBranch[`${requestedRepo}@${branch}`] ?? []
      ),
      getDefaultBranch: vi.fn(async () => options.defaultBranch ?? "main")
    },
    graphSources: {
      assertWorkspaceSource: vi.fn(async () => {}),
      read: vi.fn(async (request): Promise<GraphSourceRead> => {
        const workspace = request.workspace;
        const local =
          !request.committedOnly &&
          !!workspace?.authorized &&
          workspace.repo === request.repo &&
          workspace.ref === request.ref;
        const source: GraphSourceIdentity = {
          kind: local ? "workspace" : "github",
          repo: request.repo,
          ref: request.ref,
          definitionPath: request.definitionPath || ".radius/app.bicep",
          ...(local ?
            { workspacePath: workspace?.path }
          : {
              revision:
                headCommits[`${request.repo}@${request.ref}`] || "a".repeat(40)
            })
        };
        try {
          if (request.definitionPath)
            return graphReadFile(source, request.definitionPath);
          const content =
            bicepByRepoBranch[
              `${local ? "workspace" : "remote"}:${request.repo}@${request.ref}`
            ] ?? null;
          return content === null ?
              { status: "absent", source }
            : { status: "present", source, content };
        } catch (error) {
          return { status: "unavailable", source, diagnostic: String(error) };
        }
      }),
      readFile: graphReadFile,
      stage: vi.fn(async () => ({
        dir: "/workspace/.radius",
        owned: false,
        fingerprint: "fixture-artifacts",
        dispose: vi.fn(async () => {})
      }))
    },
    core: {
      computeGraphDiff: vi.fn(
        (base: CanvasGraphResource[], head: CanvasGraphResource[]) =>
          computeGraphDiff(base, head)
      ),
      filterGraphVisualizationResources: vi.fn(
        (resources: CanvasGraphResource[]) =>
          resources.filter((r) => r.type !== "containerImages")
      )
    },
    rad: {
      buildGraphViaRad: vi.fn(async () => []),
      ensureRadBinary: vi.fn(async () => undefined),
      runRadBicepPublishExtension: vi.fn(async () => undefined),
      runRadBicepPublish: vi.fn(async () => "br:ghcr.io/acme/widgets/recipe:v1")
    },
    deployment: createFakeDeploymentRuntime(),
    readDeploymentModel: vi.fn(async () => ({
      status: "available" as const,
      content: "fixture managed model",
      fromWorkspace: true
    })),
    readDeploymentModelOnGitHub: vi.fn(async () => ({
      status: "missing" as const
    })),
    environment: {
      start: vi.fn(async () => {
        throw new Error("Environment setup was not scripted.");
      }),
      status: vi.fn(async () => {
        throw new Error("Environment status was not scripted.");
      }),
      control: vi.fn(async () => {
        throw new Error("Environment control was not scripted.");
      })
    },
    sourceRefs: {
      getSourceRefResources,
      prepareSourceRefResources,
      setSourceRefResources,
      updateSourceRefs
    },
    publishTargets: {
      resolveExistingRadiusArtifact: vi.fn(resolveExistingRadiusArtifact),
      resolveRadiusArtifactTarget: vi.fn(resolveRadiusArtifactTarget),
      resolveStagingDirPrefix: vi.fn(resolveStagingDirPrefix),
      validateGhcrTargetForRepo: vi.fn(validateGhcrTargetForRepo)
    },
    hostCallbacks: {
      setAuthoringLifecycle: vi.fn((lifecycle) => {
        capturedHostCallbacks.authoringLifecycle = lifecycle;
      }),
      setAppBicepHandoff: vi.fn((fn) => {
        capturedHostCallbacks.appBicepHandoff = fn;
      }),
      setDeployRepairHandoff: vi.fn((fn) => {
        capturedHostCallbacks.deployRepairHandoff = fn;
      }),
      setDeployFailureNotice: vi.fn((fn) => {
        capturedHostCallbacks.deployFailureNotice = fn;
      }),
      setOpenSourceHandler: vi.fn((fn) => {
        capturedHostCallbacks.openSourceHandler = fn;
      }),
      setSessionPromptHandler: vi.fn((fn) => {
        capturedHostCallbacks.sessionPromptHandler = fn;
      })
    },
    process: {
      runValidator: vi.fn(async () => ({ stdout: "", stderr: "" })),
      existsSync: vi.fn(() => true),
      execFile: vi.fn(async () => ({ stdout: "", stderr: "" }))
    },
    executionOwner: {
      ...executionOwner,
      shutdown: vi.fn(executionOwner.shutdown),
      hasActiveDeletionTasks: vi.fn(executionOwner.hasActiveDeletionTasks),
      onDeletionTasksSettled: vi.fn(executionOwner.onDeletionTasksSettled),
      hasActiveEnvironmentTasks: vi.fn(
        executionOwner.hasActiveEnvironmentTasks
      ),
      markEnvironmentInstanceShuttingDown: vi.fn(
        executionOwner.markEnvironmentInstanceShuttingDown
      ),
      onEnvironmentTasksSettled: vi.fn(executionOwner.onEnvironmentTasksSettled)
    },
    operations: {
      setupInFlight: vi.fn(() => false)
    },
    appModel: {
      generatorVersion: vi.fn(() => options.generatorVersion ?? "0.1.0-test"),
      radiusVersion: vi.fn(async () => options.radiusVersion ?? "0.60"),
      workspaceHeadCommit: vi.fn(
        async (workspacePath: string | null | undefined) =>
          headCommits[`workspace:${workspacePath}`] ?? ""
      ),
      workspaceSourceRevision: vi.fn(
        async (workspacePath: string | null | undefined) =>
          headCommits[`workspace:${workspacePath}`] ?? ""
      ),
      workspaceSourceChangedSince: vi.fn(
        async () => options.sourceChangedSince
      ),
      workspaceModelRecoverable: vi.fn(async () =>
        options.modelRecoverable === undefined ? true : options.modelRecoverable
      ),
      branchHeadCommit: vi.fn(
        async (repo: string, branch: string) =>
          headCommits[`${repo}@${branch}`] ?? ""
      ),
      modelingRunLastActivityAtMs: vi.fn(
        async () => options.modelingRunLastActivityAtMs ?? null
      ),
      fetchWorkspaceFile: vi.fn(
        async (_state, repo: string, branch: string, repoPath: string) =>
          filesByRepoBranch[`workspace:${repo}@${branch}:${repoPath}`] ?? null
      ),
      fetchRepoFile: vi.fn(
        async (repo: string, branch: string, repoPath: string) =>
          filesByRepoBranch[`remote:${repo}@${branch}:${repoPath}`] ?? null
      )
    },
    beginManagedModel: vi.fn((workspace: string) => ({
      stagingDir: `${workspace}/.radius/.staging-managed-test`,
      artifact: () => {
        throw new Error("No test publication artifact configured");
      },
      assertBaseline: vi.fn(),
      cancel: vi.fn(),
      validate: async () => {
        throw new Error("No test model validation configured");
      },
      promote: async () => {
        throw new Error("No test promotion configured");
      }
    })),
    radiusAppBicepSkill: vi.fn((repoPath?: string, brief?: string) =>
      JSON.stringify({
        skill: "radius-app-bicep",
        repoPath: repoPath || ".",
        skillBase: "/test/skills/radius-app-bicep",
        skillVersion: "0.1.0-test",
        nodeCommand: "/test/bin/node",
        instruction: `SKILL.md content for ${repoPath || "."}`,
        ...(brief ? { brief } : {})
      })
    ),
    renderPrDiffMarkdown,
    withGhcrDockerConfig: vi.fn(async (fn) =>
      fn({ DOCKER_CONFIG: "/tmp/fake-docker-config" })
    ),
    checkAnonymousPull: vi.fn(async () => ({
      status: "pullable" as const,
      reason: "GHCR served the manifest without credentials."
    }))
  };

  return {
    deps,
    servers,
    sessionHolder,
    getOrCreateServer,
    capturedHostCallbacks,
    setLastWebviewActivityAt: (at: number) => {
      lastWebviewActivityAt = at;
    }
  };
}
