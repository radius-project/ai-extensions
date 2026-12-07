// The run folder and the published files of an application model, as the
// Radius modeling skills write them and Radius Canvas reads them.
//
// A skill writes each run into `.radius/.staging-<id>/` and moves it into
// `.radius/` only when its check passes, so the Canvas reads a run folder as
// modeling in progress.
//
// Pure by construction, with no filesystem and no `node:` built-ins, because
// `packages/core` is compiled into the browser bundle through its barrel.

// Reserved prefix for modeling run folders directly under `.radius/`.
export const STAGING_DIR_PREFIX = ".staging-";

// Files every published model holds.
export const REQUIRED_STAGED_FILES: readonly string[] = [
  "app.bicep",
  "bicepconfig.json",
  "app.origin.json"
];

// Recognizes a run folder name, not whether the run is active or safe to remove.
export function isStagingDirName(name: unknown): boolean {
  return (
    typeof name === "string" &&
    name.startsWith(STAGING_DIR_PREFIX) &&
    name.length > STAGING_DIR_PREFIX.length
  );
}
