import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MANAGED_TOOLS_DIR,
  bicepRestoresFromGhcr
} from "@radius-project/core/modeling";
import { managedBicepEnv, spawnRad } from "./rad-process.mjs";
import type { SpawnRadOptions } from "./rad-process.mjs";

const IS_WIN = process.platform === "win32";
const EXE = IS_WIN ? ".exe" : "";
export const MANAGED_RAD_BIN = path.join(os.homedir(), ...MANAGED_TOOLS_DIR);
/**
 * The process-runner signature `ensureManagedBicep`'s `run` DI seam expects.
 * The resolved value is intentionally unobserved by every caller — only a
 * rejection is ever inspected — so it is typed `Promise<unknown>` rather than
 * `Promise<ProcessResult>`, which also lets tests substitute a fake that
 * resolves with whatever placeholder value is convenient.
 */
export type SpawnRadRunner = (
  radPath: string,
  args: string[],
  options: SpawnRadOptions
) => Promise<unknown>;

/** Options for {@link ensureManagedBicep}. */
export interface EnsureManagedBicepOptions {
  log?: (message: string) => void;
  timeout?: number;
  bicepPath?: string;
  run?: SpawnRadRunner;
  requireOci?: boolean;
}

function isErrnoException(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error && "code" in value;
}

export const MANAGED_BICEP_PATH = path.join(MANAGED_RAD_BIN, `bicep${EXE}`);

const ensureBicepPromises = new Map<string, Promise<string>>();

async function supportsOci(binary: string, timeout: number): Promise<boolean> {
  const { stdout } = await spawnRad(binary, ["--version"], {
    timeout,
    label: "managed Bicep version"
  });
  const match = /^Bicep CLI version (\d+)\.(\d+)\.(\d+)(?:\s|$)/u.exec(
    stdout.trim()
  );
  if (!match)
    throw new Error(
      `Unrecognized Bicep CLI version from ${binary}: ${stdout.trim()}`
    );
  return bicepRestoresFromGhcr(match.slice(1, 4).join("."));
}

export function isExecutableFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function isRunnableBinary(p: string): boolean {
  try {
    const stat = fs.statSync(p);
    return (
      stat.isFile() && stat.size > 0 && (IS_WIN || (stat.mode & 0o111) !== 0)
    );
  } catch {
    return false;
  }
}

// A lock older than this is treated as abandoned (owning process crashed) and
// reaped so a dead download can never wedge future ones.
const LOCK_STALE_MS = 5 * 60 * 1000;
// Longest a waiter blocks for a peer process's in-flight download to publish.
export const DOWNLOAD_WAIT_MS = 120000;

/**
 * tryAcquireLock - best-effort cross-process lock via an exclusive file create.
 * Returns a release() function on success, or null if another process holds a
 * fresh lock. A stale lock (mtime older than LOCK_STALE_MS) is reaped and the
 * acquisition retried once. Exported for deterministic unit testing.
 *
 * Correctness does not depend on this lock: it only avoids a redundant ~70MB
 * download when two processes cold-start at the same instant. The atomic
 * temp->rename publish in downloadRad keeps concurrent writers safe on its own.
 */
export function tryAcquireLock(lockPath: string): (() => void) | null {
  const write = (): (() => void) => {
    const fd = fs.openSync(lockPath, "wx");
    try {
      fs.writeSync(fd, String(process.pid));
    } finally {
      fs.closeSync(fd);
    }
    return () => {
      try {
        fs.rmSync(lockPath, { force: true });
      } catch {
        /* best-effort */
      }
    };
  };
  try {
    return write();
  } catch (err) {
    if (!isErrnoException(err) || err.code !== "EEXIST") throw err;
    // Someone holds it. Reap it only if it is stale, then retry the create.
    try {
      const age = Date.now() - fs.statSync(lockPath).mtimeMs;
      if (age > LOCK_STALE_MS) {
        fs.rmSync(lockPath, { force: true });
        return write();
      }
    } catch {
      /* lost the reap/retry race — treat as held */
    }
    return null;
  }
}

type BicepDownloadWaitResult = "complete" | "available" | "timeout";

async function waitForBicepDownload(
  file: string,
  lockPath: string,
  timeoutMs: number,
  intervalMs = 500
): Promise<BicepDownloadWaitResult> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isExecutableFile(lockPath)) {
      return isRunnableBinary(file) ? "complete" : "available";
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return "timeout";
}

/**
 * ensureManagedBicep - install the Bicep CLI beside the extension-managed rad
 * binary using `rad bicep download`. Concurrent callers preparing the same path
 * share one operation, and a successful command is accepted only when it
 * created the expected executable.
 */
export function ensureManagedBicep(
  radPath: string,
  {
    log = () => {},
    timeout = 120000,
    bicepPath = MANAGED_BICEP_PATH,
    run = spawnRad,
    requireOci = false
  }: EnsureManagedBicepOptions = {}
): Promise<string> {
  const lockPath = `${bicepPath}.download.lock`;
  if (
    !requireOci &&
    !isExecutableFile(lockPath) &&
    isRunnableBinary(bicepPath)
  ) {
    return Promise.resolve(bicepPath);
  }

  // An ordinary install does not establish OCI compatibility. Both kinds
  // share the same disk lock, including across extension/checker processes.
  const key = `${requireOci}:${bicepPath}`;
  const pending = ensureBicepPromises.get(key);
  if (pending) return pending;

  const preparation = (async (): Promise<string> => {
    fs.mkdirSync(path.dirname(bicepPath), { recursive: true });
    let lockWasPresent = isExecutableFile(lockPath);
    let release = tryAcquireLock(lockPath);
    while (!release) {
      log("Another process is downloading the managed Bicep CLI; waiting...");
      const result = await waitForBicepDownload(
        bicepPath,
        lockPath,
        DOWNLOAD_WAIT_MS
      );
      if (result === "complete" && !requireOci) return bicepPath;
      if (result === "timeout") {
        throw new Error(
          `Timed out waiting for another process to create ${bicepPath}`
        );
      }
      lockWasPresent = false;
      release = tryAcquireLock(lockPath);
    }

    let tmp = "";
    try {
      if (
        !lockWasPresent &&
        isRunnableBinary(bicepPath) &&
        (!requireOci || (await supportsOci(bicepPath, timeout)))
      )
        return bicepPath;
      tmp = `${bicepPath}.${process.pid}.${crypto.randomUUID()}.download${requireOci ? EXE : ""}`;
      // Radius requires a BICEP override to exist before its download command
      // will accept the destination. Download to a unique temporary file so a
      // stale-lock takeover can never expose partial bytes at the managed path.
      fs.closeSync(fs.openSync(tmp, "wx"));
      log(`Downloading Bicep to ${bicepPath}...`);
      await run(radPath, ["bicep", "download"], {
        cwd: path.dirname(bicepPath),
        env: managedBicepEnv({}, tmp),
        timeout,
        label: "rad bicep download"
      });
      if (!IS_WIN && isExecutableFile(tmp)) {
        try {
          fs.chmodSync(tmp, 0o755);
        } catch {
          /* validated below */
        }
      }
      if (!isRunnableBinary(tmp)) {
        throw new Error(
          `rad bicep download completed without creating ${bicepPath}`
        );
      }

      if (requireOci && !(await supportsOci(tmp, timeout))) {
        throw new Error(
          "The selected rad downloaded an incompatible Bicep CLI. GHCR requires Bicep 0.46.1 or later; update the Radius CLI before retrying."
        );
      }
      fs.renameSync(tmp, bicepPath);
      tmp = "";
      log(`Installed Bicep CLI to ${bicepPath}`);
      return bicepPath;
    } finally {
      if (tmp) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          /* best-effort */
        }
      }
      release();
    }
  })();

  ensureBicepPromises.set(key, preparation);
  preparation
    .catch(() => {})
    .finally(() => {
      if (ensureBicepPromises.get(key) === preparation) {
        ensureBicepPromises.delete(key);
      }
    });
  return preparation;
}
