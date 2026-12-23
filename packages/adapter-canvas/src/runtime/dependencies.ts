// Dependency ports for the Radius runtime factories.
//
// createRadiusCanvas / createRadiusTools / createRadiusExtension take a single
// RadiusExtensionDependencies object instead of importing server.ts, gh.ts,
// workspace.ts, etc. directly. Production wiring (the thin src/extension.ts
// composition root) constructs this object from the real adapter modules;
// tests construct it from fakes. No factory or its module-level code performs
// I/O, binds a port, spawns a process, or calls joinSession — only invoking a
// handler exercises the injected dependencies.

import type { CanvasServerEntry, SessionPromptMessage } from "../server.js";
import type {
  CanvasGraphResource,
  CanvasState,
  GraphProgressView
} from "../shared.js";
import type { SessionHolder } from "./session.js";
import type { EnvironmentExecutionOwner } from "./environment-execution-owner.js";
import type { EnvironmentTools } from "./environment-tools.js";
import type { PluginUpdatePreferences } from "./plugin-update-preferences.js";
import type {
  AnonymousPull,
  DeploymentRuntime,
  GraphSourceBindings
} from "@radius-project/adapter-shared";
import type { DeploymentToolsPorts } from "./deployment-tools.js";

export interface WorkspaceContext {
  workspacePath: string;
  repo: string;
  branch: string;
}

export interface WorkspaceDependencies {
  hasRadiusApplicationModel(
    workspacePath: string | null | undefined
  ): Promise<boolean>;
  detectWorkspaceContext(session: {
    cwd?: string;
    workspacePath?: string;
  }): Promise<WorkspaceContext>;
  defaultBranchForState(state: CanvasState | null | undefined): string;
  isWorkspaceSelection(
    state: CanvasState | null | undefined,
    repo: string | null | undefined,
    branch: string | null | undefined
  ): boolean;
  // Repo-relative paths in the local worktree, or null when the selection is not
  // the workspace or the tree could not be walked. Null is distinct from an
  // empty list on purpose: a listing that failed proves nothing about the
  // repository's contents.
  fetchWorkspaceTree(
    state: CanvasState,
    repo: string | null | undefined,
    branch: string | null | undefined
  ): Promise<string[] | null>;
  parseRepoFromRemote(remoteUrl: unknown): string;
  toSafeRepoRelPath(input: unknown): string;
  isWorkspacePath(
    workspacePath: string | null | undefined,
    candidate: string | null | undefined
  ): boolean;
  workspaceFileExists(worktree: string, relPath: string): Promise<boolean>;
}

export interface GitHubContentReader {
  getContent(apiPath: string): Promise<string | null>;
  getContentBytes(apiPath: string): Promise<Buffer | { tooLarge: true } | null>;
  listNames(apiPath: string): Promise<string[]>;
  treePaths(requestedRepo: string, branch?: string): Promise<string[]>;
  getDefaultBranch(repo: string): Promise<string>;
}

export interface CoreGraphDependencies {
  computeGraphDiff(
    base: CanvasGraphResource[],
    head: CanvasGraphResource[]
  ): CanvasGraphResource[];
  filterGraphVisualizationResources(
    resources: CanvasGraphResource[]
  ): CanvasGraphResource[];
}

export interface RadDependencies {
  buildGraphViaRad(
    content: string,
    bicepRepoPath: string,
    options: {
      log?: (message: string) => void;
      radArtifactsDir?: string;
      cleanupRadArtifactsDir?: boolean;
    }
  ): Promise<CanvasGraphResource[]>;
  ensureRadBinary(options: {
    log?: (message: string) => void;
  }): Promise<unknown>;
  runRadBicepPublishExtension(options: {
    fromFile: string;
    target: string;
    log?: (message: string) => void;
    prepareSpawn?: () => Promise<void>;
    beforeSpawn?: () => void;
  }): Promise<unknown>;
  runRadBicepPublish(options: {
    file: string;
    target: string;
    env?: Record<string, string>;
    log?: (message: string) => void;
    prepareSpawn?: () => Promise<void>;
    beforeSpawn?: () => void;
  }): Promise<unknown>;
}

export interface SourceRefsDependencies {
  getSourceRefResources(
    entry: CanvasServerEntry,
    requestedView?: string
  ): {
    ready: boolean;
    view: string;
    context?: {
      token: string;
      repo?: string;
      branch?: string;
      baseBranch?: string;
      headBranch?: string;
    };
    resources: CanvasGraphResource[];
  };
  prepareSourceRefResources(
    entry: CanvasServerEntry,
    view: unknown,
    context: Record<string, unknown>
  ): { token: string };
  setSourceRefResources(
    entry: CanvasServerEntry,
    view: unknown,
    resources: CanvasGraphResource[],
    context: Record<string, unknown>,
    expectedToken?: string
  ): boolean;
  updateSourceRefs(
    entry: CanvasServerEntry,
    contextToken: string,
    refs: ReadonlyArray<{ id: string; codeReference: string }>
  ): {
    error?: string;
    updated: number;
    queued: number;
    skipped: number;
    view?: string;
  };
}

export interface PublishTargetsDependencies {
  resolveExistingRadiusArtifact(
    workspacePath: string | null | undefined,
    value: unknown,
    fallback: string | null | undefined
  ): string;
  resolveRadiusArtifactTarget(
    workspacePath: string | null | undefined,
    value: unknown,
    fallback: string | null | undefined
  ): string;
  resolveStagingDirPrefix(
    workspacePath: string | null | undefined,
    value: unknown
  ): string;
  validateGhcrTargetForRepo(
    target: unknown,
    workspaceRepo: string | null | undefined
  ): string | null;
}

export interface HostCallbackDependencies {
  setAuthoringLifecycle(lifecycle: {
    liveStage(
      state: CanvasState,
      repo: string,
      branches: readonly string[]
    ): string | undefined;
    selectionChanged(state: CanvasState): void;
    isCancelled(
      input: import("./app-model-handoff.js").CancelledAuthoringQuery
    ): Promise<boolean>;
    modelingInFlight(
      state: CanvasState,
      repo: string,
      branches: readonly string[]
    ): Promise<boolean>;
  }): void;
  setAppBicepHandoff(
    fn: (input: {
      repo: string;
      branches: string[];
      page: string;
      progressView?: GraphProgressView;
      isCurrent?: () => boolean;
      environmentKey?: string;
      userRequested?: boolean;
      freshnessOnly?: boolean;
      onAuthoringSent?: () => void;
      // The canvas instance's state, so the runtime resolves each branch's model
      // against the same workspace context the route rendered from and can
      // deduplicate against this panel's last handoff.
      state?: CanvasState;
    }) => Promise<unknown>
  ): void;
  setDeployRepairHandoff(
    fn:
      | ((input: {
          repo: string;
          branch: string;
          error: string;
          deployRunUrl: string;
          attemptId: string;
          appFile?: string;
          provider?: string;
          instanceId: string;
        }) => unknown)
      | null
  ): void;
  setDeployFailureNotice(
    fn:
      | ((input: {
          repo: string;
          branch: string;
          error: string;
          deployRunUrl: string;
          instanceId: string;
        }) => unknown)
      | null
  ): void;
  setOpenSourceHandler(
    fn: (input: {
      path: string;
      line: number;
      instanceId: string;
      state?: CanvasState;
    }) => Promise<unknown>
  ): void;
  setSessionPromptHandler(
    fn: (prompt: string | SessionPromptMessage) => Promise<unknown>
  ): void;
}

export interface ProcessDependencies {
  existsSync(path: string): boolean;
  runValidator(
    cmd: string,
    args: string[],
    options: {
      cwd: string;
      timeout: number;
      signal: AbortSignal;
      label: string;
    }
  ): Promise<{ stdout: string; stderr: string }>;
  execFile(
    cmd: string,
    args: string[],
    options: { cwd?: string; timeout?: number; encoding?: BufferEncoding }
  ): Promise<{ stdout: string; stderr: string }>;
}

// Time, injected so the runtime owns no ambient clock and no test has to spend
// real seconds waiting for a window to close.
export interface ClockDependencies {
  now(): number;
  wait(ms: number): Promise<void>;
}

// Facts needed to decide whether an existing application model still describes
// the branch it sits on. Grouped into one narrow port so the freshness check has
// a single seam: a graph open reads an origin record, a head commit, the installed
// generator version, and the installed Radius version, and nothing else.
export interface AppModelDependencies {
  // Installed generator (Radius modeling skills) version, or "" when unresolvable.
  generatorVersion(): string;
  // Radius version the installed Radius CLI compiles with, in the form the
  // origin record saves it (`0.60`), or "" when it cannot be resolved.
  radiusVersion(): Promise<string>;
  // Commit the local worktree is on. "" when it cannot be resolved.
  workspaceHeadCommit(
    workspacePath: string | null | undefined
  ): Promise<string>;
  workspaceSourceRevision(
    workspacePath: string | null | undefined
  ): Promise<string>;
  // Whether application source (excluding the model's own directory) changed
  // between a recorded commit and the worktree head. undefined when git cannot
  // answer, so the caller falls back instead of reading silence as "unchanged".
  workspaceSourceChangedSince(
    workspacePath: string | null | undefined,
    sinceCommit: string
  ): Promise<boolean | undefined>;
  // Whether the workspace app model is committed and unmodified, so an
  // overwrite could be undone from git. undefined when git cannot answer.
  workspaceModelRecoverable(
    workspacePath: string | null | undefined
  ): Promise<boolean | undefined>;
  // Head commit of a branch on GitHub. "" when it cannot be resolved.
  branchHeadCommit(repo: string, branch: string): Promise<string>;
  // Newest filesystem activity from a modeling run staging into the workspace
  // checkout, or null when none is observable. A run creates
  // `.radius/.staging-<runId>/` before it writes anything and removes it when
  // it publishes or aborts. Consumers must apply an inactivity limit because
  // an interrupted run can leave its staging directory behind.
  modelingRunLastActivityAtMs(
    workspacePath: string | null | undefined,
    liveManagedStage?: string,
    strict?: boolean
  ): Promise<number | null>;
  // Repo-relative file read from the local worktree, when the selection is it.
  fetchWorkspaceFile(
    state: CanvasState,
    repo: string,
    branch: string,
    repoPath: string
  ): Promise<string | null>;
  // Repo-relative file read from a branch on GitHub.
  fetchRepoFile(
    repo: string,
    branch: string,
    repoPath: string
  ): Promise<string | null>;
}

export interface OperationsDependencies {
  setupInFlight(): boolean;
}

// The single dependency object shared by createRadiusCanvas, createRadiusTools,
// and createRadiusExtension. Every I/O boundary the runtime touches is named
// here, so a test can construct a complete fake without importing any adapter
// module (server.ts/gh.ts/workspace.ts/...) or performing real I/O.
export interface RadiusExtensionDependencies {
  logError(message: string): void;
  automaticPluginUpdates: boolean;
  pluginUpdatePreferences: PluginUpdatePreferences;
  session: SessionHolder;
  executionOwner: EnvironmentExecutionOwner;
  environment: EnvironmentTools;
  clock: ClockDependencies;
  servers: Map<string, CanvasServerEntry>;
  getOrCreateServer(
    instanceId: string,
    page?: string
  ): Promise<CanvasServerEntry>;
  stopServer(instanceId: string, force?: boolean): Promise<void>;
  getLastWebviewActivityAt(): number;
  workspace: WorkspaceDependencies;
  github: GitHubContentReader;
  graphSources: GraphSourceBindings;
  core: CoreGraphDependencies;
  rad: RadDependencies;
  deployment: DeploymentRuntime;
  readDeploymentModel: DeploymentToolsPorts["readModel"];
  readDeploymentModelOnGitHub: DeploymentToolsPorts["readModelOnGitHub"];
  sourceRefs: SourceRefsDependencies;
  publishTargets: PublishTargetsDependencies;
  hostCallbacks: HostCallbackDependencies;
  process: ProcessDependencies;
  operations: OperationsDependencies;
  appModel: AppModelDependencies;
  beginManagedModel: typeof import("../../../../extensions/radius/skills/radius-app-bicep/scripts/app-model-staging.mjs").beginManagedRun;
  radiusAppBicepSkill(repoPath?: string, brief?: string): string;
  renderPrDiffMarkdown(
    resources: CanvasGraphResource[],
    baseBranch: string,
    headBranch: string
  ): string;
  withGhcrDockerConfig(
    fn: (env: { DOCKER_CONFIG: string }) => Promise<unknown>
  ): Promise<unknown>;
  checkAnonymousPull(reference: string): Promise<AnonymousPull>;
}
