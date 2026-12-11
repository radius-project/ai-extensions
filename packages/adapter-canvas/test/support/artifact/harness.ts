import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface ArtifactRegistrationSnapshot {
  joinCount: number;
  canvases: Array<{
    id: string;
    displayName: string;
    description: string;
    inputSchema: Record<string, unknown>;
    actions: Array<{
      name: string;
      description: string;
      inputSchema: Record<string, unknown>;
      handlerCallable: boolean;
    }>;
    hasOpen: boolean;
    hasOnClose: boolean;
  }>;
  tools: Array<{
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    handlerCallable: boolean;
  }>;
  hooks: Array<{ name: string; callable: boolean }>;
  bootstrap: {
    fields: string[];
    skill: string;
    repoPathMatchesWorkspace: boolean;
    skillBaseRelativeToArtifact: string;
    skillVersionMatchesPackage: boolean;
    nodeCommandRunsScripts: boolean;
    instruction: string;
    requiredFiles: string[];
    containsLegacyInlinedHeading: boolean;
  };
}

interface ChildMessage {
  type:
    | "registered"
    | "ready"
    | "shutdown"
    | "blocked"
    | "page"
    | "render-error"
    | "plugin-approval"
    | "plugin-update"
    | "readiness";
  code?: string;
  calls?: string[];
  snapshot?: ArtifactRegistrationSnapshot;
  closeCount?: number;
  kind?: string;
  detail?: string;
  html?: string;
}

export interface ArtifactSmokeResult {
  registration: ArtifactRegistrationSnapshot;
  closeCount: number;
  stderr: string;
  renderedPage: string;
  exitCode: number;
  pluginUpdateEvents: Array<{ stage: "approval" | "update"; detail: string }>;
  readiness?: { code: string; calls: string[] };
}

function waitForExit(child: ChildProcess): Promise<number | null> {
  return new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolveExit(code));
  });
}

export async function runArtifactSmoke(
  artifactPath: string,
  timeoutMs = 20_000,
  artifactRoot = dirname(artifactPath),
  shutdownBehavior:
    | "clean"
    | "hung-session"
    | "failed-session"
    | "readiness"
    | "readiness-restoration-failed"
    | "readiness-external-change" = "clean",
  updateApproval: "approve" | "decline" | "unavailable" = "approve",
  profileDirectory?: string
): Promise<ArtifactSmokeResult> {
  // Native resolution expands Windows 8.3 aliases, matching the checkout
  // identity the shipped extension derives for the strict subprocess checks.
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "radius-artifact-smoke-"))
  );
  const fakeRad = join(root, process.platform === "win32" ? "rad.exe" : "rad");
  const fakeGh = join(root, process.platform === "win32" ? "gh.exe" : "gh");
  const fakeBicep = join(
    profileDirectory ?? root,
    ".radius",
    "ai-extensions",
    "bin",
    process.platform === "win32" ? "bicep.exe" : "bicep"
  );
  mkdirSync(dirname(fakeBicep), { recursive: true });
  writeFileSync(fakeRad, "artifact smoke rad sentinel\n");
  writeFileSync(fakeBicep, "artifact smoke bicep sentinel\n");
  const checksReadiness = shutdownBehavior.startsWith("readiness");
  if (checksReadiness) writeFileSync(fakeGh, "artifact smoke gh sentinel\n");
  if (process.platform !== "win32") {
    chmodSync(fakeRad, 0o755);
    chmodSync(fakeBicep, 0o755);
    if (checksReadiness) chmodSync(fakeGh, 0o755);
  }

  const env = { ...process.env };
  if (checksReadiness) {
    const key = Object.keys(env).find((key) => key.toLowerCase() === "path");
    const path = key ? env[key] : "";
    env[key ?? "PATH"] = [root, path]
      .filter(Boolean)
      .join(process.platform === "win32" ? ";" : ":");
  }
  const supportDir = dirname(fileURLToPath(import.meta.url));
  const loader = pathToFileURL(join(supportDir, "sdk-loader.mjs")).href;
  const runner = join(supportDir, "subprocess.mjs");
  const child = spawn(
    process.execPath,
    ["--no-warnings", "--experimental-loader", loader, runner],
    {
      cwd: root,
      env: {
        ...env,
        CI: "",
        COPILOT_AUTO_UPDATE: "true",
        RADIUS_ARTIFACT_UPDATE_APPROVAL: updateApproval,
        HOME: profileDirectory ?? root,
        USERPROFILE: profileDirectory ?? root,
        TMPDIR: root,
        TEMP: root,
        TMP: root,
        RADIUS_ARTIFACT_PATH: resolve(artifactPath),
        RADIUS_ARTIFACT_ROOT: resolve(artifactRoot),
        RADIUS_ARTIFACT_WORKSPACE: root,
        RADIUS_RAD_BINARY: fakeRad,
        RADIUS_RAD_SKIP_VERSION_CHECK: "1",
        RADIUS_CANVAS_DEV: "0",
        RADIUS_ARTIFACT_SHUTDOWN: shutdownBehavior
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true
    }
  );
  const exitPromise = waitForExit(child);
  // The first consumer is the shutdown race far below, so claim the rejection
  // now: a spawn failure would otherwise surface as an unhandled rejection that
  // kills the worker instead of this harness's own diagnostic.
  exitPromise.catch(() => undefined);

  let stderr = "";
  let registration: ArtifactRegistrationSnapshot | undefined;
  let ready = false;
  let closeCount = 0;
  const pluginUpdateEvents: ArtifactSmokeResult["pluginUpdateEvents"] = [];
  let renderedPage: string | undefined;
  let failure: Error | undefined;
  let readiness: ArtifactSmokeResult["readiness"];
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderr.length < 16_384) stderr += chunk.toString();
  });
  child.on("message", (raw: ChildMessage) => {
    if (raw.type === "registered") registration = raw.snapshot;
    else if (raw.type === "ready") ready = true;
    else if (raw.type === "shutdown") closeCount += raw.closeCount ?? 0;
    else if (raw.type === "plugin-update" || raw.type === "plugin-approval") {
      if (typeof raw.detail !== "string") {
        failure = new Error(
          "Artifact plugin update event did not identify its source."
        );
      } else {
        pluginUpdateEvents.push({
          stage: raw.type === "plugin-approval" ? "approval" : "update",
          detail: raw.detail
        });
      }
    } else if (raw.type === "readiness" && raw.code && raw.calls)
      readiness = { code: raw.code, calls: raw.calls };
    else if (raw.type === "blocked") {
      failure ??= new Error(
        `Artifact attempted ${raw.kind}: ${raw.detail ?? "unknown target"}`
      );
    } else if (raw.type === "page") {
      renderedPage = raw.html;
    } else if (raw.type === "render-error") {
      failure = new Error(
        `Artifact page render failed: ${raw.detail ?? "unknown error"}`
      );
    }
  });

  const deadline = Date.now() + timeoutMs;
  try {
    while (!failure && (!registration || !ready) && Date.now() < deadline) {
      if (child.exitCode !== null) break;
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
    if (failure) throw failure;
    if (!registration || !ready) {
      throw new Error(
        `Artifact did not register within ${timeoutMs}ms. stderr: ${stderr.slice(-2000)}`
      );
    }

    child.send({ type: "render-page" });
    const renderDeadline = Date.now() + timeoutMs;
    while (
      !failure &&
      renderedPage === undefined &&
      Date.now() < renderDeadline
    ) {
      if (child.exitCode !== null) break;
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
    if (failure) throw failure;
    if (renderedPage === undefined) {
      throw new Error(
        `Artifact did not render a page within ${timeoutMs}ms. stderr: ${stderr.slice(-2000)}`
      );
    }

    child.send({ type: "shutdown" });
    const exitDeadline = Date.now() + 5_000;
    while (
      child.exitCode === null &&
      !failure &&
      closeCount === 0 &&
      Date.now() < exitDeadline
    ) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
    if (failure) throw failure;
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    const exitCode = await Promise.race([
      exitPromise,
      new Promise<never>(
        (_, reject) =>
          (exitTimer = setTimeout(
            () =>
              reject(
                new Error(
                  `Artifact did not shut down within 5 seconds. stderr: ${stderr.slice(-2000)}`
                )
              ),
            Math.max(0, exitDeadline - Date.now())
          ))
      )
    ]).finally(() => clearTimeout(exitTimer));
    if (failure) throw failure;
    if (
      exitCode !==
      ((
        shutdownBehavior === "clean" ||
        shutdownBehavior === "readiness" ||
        shutdownBehavior === "readiness-external-change"
      ) ?
        0
      : 1)
    ) {
      throw new Error(
        `Artifact subprocess exited with ${exitCode}. stderr: ${stderr.slice(-2000)}`
      );
    }
    return {
      registration,
      closeCount,
      stderr,
      renderedPage,
      exitCode,
      pluginUpdateEvents,
      readiness
    };
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await Promise.race([
        exitPromise.catch(() => null),
        new Promise<null>((resolveWait) =>
          setTimeout(() => resolveWait(null), 2_000)
        )
      ]);
    }
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100
    });
  }
}
