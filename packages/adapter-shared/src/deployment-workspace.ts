import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { GENERATED_MODEL_PATHS } from "@radius-project/core";

export function normalizeDeploymentAppFile(input: string): string {
  if (/^[\\/]/.test(input)) throw new Error("absolute path not allowed");
  if (/[\\/]$/.test(input)) throw new Error("model path must name a file");
  const relative = toSafeRepoRelPath(input)
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .join("/");
  if (
    !/^[A-Za-z0-9._/-]+$/.test(relative) ||
    relative.startsWith("-") ||
    !/\.bicep$/i.test(relative)
  ) {
    throw new Error(
      "Deployment model paths must end in .bicep and use only ASCII letters, digits, '.', '_', '-', and '/'; spaces and leading '-' are not supported."
    );
  }
  const basename = relative.split("/").pop()?.toLowerCase();
  if (
    basename === "radius-environment.bicep" ||
    basename === "radius-recipe-pack.bicep"
  )
    throw new Error(
      `Model "${relative}" is reserved for generated setup. Rename the application model before deploying.`
    );
  return relative;
}

export function toSafeRepoRelPath(input: unknown): string {
  const raw = String(input == null ? "" : input);
  if (!raw || raw.indexOf("\0") !== -1) throw new Error("invalid path");
  if (/^[A-Za-z]:/.test(raw) || /^[\\/]{2}/.test(raw))
    throw new Error("absolute path not allowed");
  const relative = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!relative || relative.split("/").some((segment) => segment === ".."))
    throw new Error("invalid path");
  return relative;
}

export function safeWorkspacePath(
  workspacePath: string | null | undefined,
  repoPath: string | null | undefined
): string {
  if (!workspacePath || !repoPath) return "";
  const normalized = repoPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const root = path.resolve(workspacePath);
  const resolved = path.resolve(root, normalized);
  if (resolved !== root && !resolved.startsWith(root + path.sep))
    throw new Error(`Path escapes workspace: ${repoPath}`);
  return resolved;
}

function errorCode(error: unknown): unknown {
  return error && typeof error === "object" && "code" in error ?
      error.code
    : undefined;
}

/**
 * The path of `repoPath` under the real workspace root, which may not exist.
 * Checks real paths, because lexical confinement alone permits symlink escapes.
 * Throws when the path, or its nearest existing ancestor, resolves outside the
 * workspace, and when a symlink on the path cannot be resolved.
 */
export async function confineWorkspacePath(
  root: string,
  repoPath: string,
  label = "Path"
): Promise<string> {
  const actualRoot = await fs.realpath(root);
  const candidate = safeWorkspacePath(actualRoot, repoPath);
  let ancestor = candidate;
  for (;;) {
    try {
      const actual = await fs.realpath(ancestor);
      if (actual !== actualRoot && !actual.startsWith(actualRoot + path.sep))
        throw new Error(`${label} escapes workspace: ${repoPath}`);
      return candidate;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      try {
        await fs.lstat(ancestor);
      } catch (entryError) {
        if (errorCode(entryError) !== "ENOENT") throw entryError;
        ancestor = path.dirname(ancestor);
        continue;
      }
      // The entry exists but does not resolve: a dangling symlink.
      throw new Error(`${label} is unreadable: ${repoPath}`, { cause: error });
    }
  }
}

/**
 * Reads a workspace file, or returns null when it is absent or unreadable so
 * callers can fall back to the remote copy. Throws when a symlink on the path
 * resolves outside the workspace or cannot be resolved: that is a refusal, not
 * a missing file.
 */
export async function readWorkspaceFile(
  workspacePath: string | null | undefined,
  repoPath: string | null | undefined
): Promise<string | null> {
  if (!workspacePath || !repoPath) return null;
  let root: string;
  try {
    root = await fs.realpath(workspacePath);
    safeWorkspacePath(root, repoPath);
  } catch {
    // Retain the existing optional workspace read and remote-source fallback.
    return null;
  }
  const file = await confineWorkspacePath(root, repoPath);
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
}

export function runWorkspaceGit(
  workspacePath: string | null | undefined,
  args: readonly string[],
  trimOutput = true,
  maxBuffer = 1024 * 1024
): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    if (!workspacePath) {
      resolve({ ok: false, stdout: "" });
      return;
    }
    execFile(
      "git",
      ["-C", workspacePath, ...args],
      {
        timeout: 5000,
        encoding: "utf8",
        maxBuffer
      },
      (error, stdout) =>
        resolve({
          ok: !error,
          stdout:
            error ? ""
            : trimOutput ? stdout.trim()
            : stdout
        })
    );
  });
}

export async function uncommittedGeneratedPaths(
  workspacePath: string | null | undefined
): Promise<readonly string[]> {
  const pending: string[] = [];
  for (const generated of GENERATED_MODEL_PATHS) {
    // Per-path queries avoid parsing significant porcelain leading whitespace.
    const result = await runWorkspaceGit(workspacePath, [
      "status",
      "--porcelain",
      "-uall",
      "--",
      generated
    ]);
    if (result.ok && result.stdout) pending.push(generated);
  }
  return pending;
}
