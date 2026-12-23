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

/** A symlink that Radius does not follow. The message names the symlink. */
class RefusedSymlinkError extends Error {}

/**
 * Returns the path of a workspace file after checking every symlink on it.
 * Throws when one leaves the workspace or does not resolve, which
 * `safeWorkspacePath` cannot see because it compares only the text of the path.
 * A path where nothing exists is returned, so the read reports it as missing.
 * Only symlinks are resolved, because native `realpath` fails for every path on
 * some Windows volumes, such as ImDisk RAM disks
 * (https://github.com/nodejs/node/issues/6861).
 */
export async function confineWorkspacePath(
  workspacePath: string,
  repoPath: string
): Promise<string> {
  const root = path.resolve(workspacePath);
  const file = safeWorkspacePath(root, repoPath);
  let entry = root;
  for (const name of path.relative(root, file).split(path.sep)) {
    entry = path.join(entry, name);
    const stat = await fs.lstat(entry).catch(() => null);
    // The read stops at this entry too, and reports the reason.
    if (!stat) break;
    if (!stat.isSymbolicLink()) continue;
    const link = path.relative(root, entry).split(path.sep).join("/");
    const [realRoot, target] = await Promise.all([
      fs.realpath(root),
      fs.realpath(entry)
    ]).catch((error: unknown) => {
      const missing =
        error instanceof Error && "code" in error && error.code === "ENOENT";
      throw new RefusedSymlinkError(
        missing ?
          `${link} is a symlink whose target does not exist.`
        : `${link} is a symlink that cannot be resolved: ${String(error)}`,
        { cause: error }
      );
    });
    if (target !== realRoot && !target.startsWith(realRoot + path.sep))
      throw new RefusedSymlinkError(
        `${link} is a symlink that points outside the repository, so Radius did not read it. Point it to a path inside the repository.`
      );
  }
  return file;
}

/**
 * Reads a workspace file, or returns null when the workspace has no readable
 * copy, so that callers can use the remote one. A refused symlink throws
 * instead, because using the remote copy would hide it.
 */
export async function readWorkspaceFile(
  workspacePath: string | null | undefined,
  repoPath: string | null | undefined
): Promise<string | null> {
  if (!workspacePath || !repoPath) return null;
  try {
    return await fs.readFile(
      await confineWorkspacePath(workspacePath, repoPath),
      "utf8"
    );
  } catch (error) {
    if (error instanceof RefusedSymlinkError) throw error;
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
