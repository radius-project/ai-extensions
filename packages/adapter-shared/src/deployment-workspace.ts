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

async function entryExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

function repoRelative(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join("/");
}

/**
 * The path of `repoPath` under the real workspace root, which may not exist.
 * Checks real paths, because lexical confinement alone permits symlink escapes.
 * Throws when the path, or its nearest existing ancestor, resolves outside the
 * workspace, and when a symlink on the path has no target. Each message names
 * the symlink that causes the refusal.
 */
export async function confineWorkspacePath(
  root: string,
  repoPath: string
): Promise<string> {
  let actualRoot: string;
  try {
    actualRoot = await fs.realpath(root);
  } catch (error) {
    throw new Error(
      `Radius cannot resolve the repository folder ${root}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
  const inside = (actual: string) =>
    actual === actualRoot || actual.startsWith(actualRoot + path.sep);
  const candidate = safeWorkspacePath(actualRoot, repoPath);
  const named = (link: string) => repoRelative(actualRoot, link);
  const reading = (link: string) =>
    link === candidate ? "" : `, so Radius cannot read ${named(candidate)}`;
  let ancestor = candidate;
  for (;;) {
    let actual: string;
    try {
      actual = await fs.realpath(ancestor);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      if (!(await entryExists(ancestor))) {
        ancestor = path.dirname(ancestor);
        continue;
      }
      // The entry exists but does not resolve: a symlink without a target.
      throw new Error(
        `${named(ancestor)} is a symlink whose target does not exist${reading(ancestor)}.`,
        { cause: error }
      );
    }
    if (inside(actual)) return candidate;
    // The shallowest component that resolves outside is the symlink: every
    // component above it resolves inside the workspace.
    let link = actualRoot;
    for (const part of named(ancestor).split("/")) {
      link = path.join(link, part);
      if (!inside(await fs.realpath(link))) break;
    }
    throw new Error(
      `${named(link)} is a symlink that points outside the repository${reading(link)}.`
    );
  }
}

/**
 * Reads a workspace file, or returns null when it is absent or unreadable so
 * callers can fall back to the remote copy. Throws when a symlink on the path
 * resolves outside the workspace or has no target, and when the workspace
 * folder exists but cannot be resolved: those are refusals, not missing files.
 */
export async function readWorkspaceFile(
  workspacePath: string | null | undefined,
  repoPath: string | null | undefined
): Promise<string | null> {
  if (!workspacePath || !repoPath) return null;
  try {
    safeWorkspacePath(workspacePath, repoPath);
  } catch {
    // A `..` path names no workspace file: keep the remote fallback.
    return null;
  }
  // A workspace folder that no longer exists holds no local copy. Normalize
  // first: lstat follows a link spelled with a trailing `/` or `/.`, which
  // would make a link without a target look like a missing folder.
  const root = path.resolve(workspacePath);
  if (!(await entryExists(root))) return null;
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
