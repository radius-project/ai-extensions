// Writes the version and source commit into a built plugin's manifests. The
// Canvas build and the radius-skills build both use it, so every plugin
// records them the same way.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const SOURCE_SHA = /^[0-9a-f]{40}$/;
// A build with no resolvable source commit cannot pin anything, so it stays
// unstamped and every release validator rejects it.
export const DEVELOPMENT_REF = "main";

/**
 * The full source commit to record: $RADIUS_SOURCE_REF, the HEAD commit of
 * the checkout at `repoRoot`, or DEVELOPMENT_REF outside a checkout. Throws
 * when $RADIUS_SOURCE_REF is set to anything but a full commit SHA.
 */
export function resolveSourceRef(repoRoot) {
  const explicit = process.env.RADIUS_SOURCE_REF?.trim();
  if (explicit) {
    if (!SOURCE_SHA.test(explicit)) {
      throw new Error(
        `RADIUS_SOURCE_REF must be the full source commit SHA, got ${JSON.stringify(explicit)}.`
      );
    }
    return explicit;
  }
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    if (SOURCE_SHA.test(head)) return head;
  } catch {
    // Building outside a checkout, e.g. from a source archive or a fixture.
  }
  return DEVELOPMENT_REF;
}

/** Writes `version` into the top-level "version" of the manifest at `manifestPath`, when one is given. */
export function stampVersion(manifestPath, version) {
  if (!version) return;
  const raw = readFileSync(manifestPath, "utf8");
  // Non-global: only the top-level "version" key, never a dependency range.
  const versionKey = /("version":\s*")[^"]*(")/;
  if (!versionKey.test(raw)) {
    throw new Error(`${manifestPath} has no "version" field to stamp.`);
  }
  // A no-op replace is fine: `changeset version` may already have written this
  // exact version into the source manifest.
  const next = raw.replace(versionKey, `$1${version}$2`);
  if (next !== raw) writeFileSync(manifestPath, next);
}

/** Records `sourceRef` as radiusSourceRef in the package.json at `manifestPath`, unless it is DEVELOPMENT_REF. */
export function stampSourceRef(manifestPath, sourceRef) {
  if (sourceRef === DEVELOPMENT_REF) return;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.radiusSourceRef = sourceRef;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}
