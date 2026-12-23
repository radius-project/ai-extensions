// The workflow steps run on Ubuntu runners, whose bash is 5. Bash 4.4 is the
// oldest that runs them: they use `local -A`, `mapfile`, and `${name,,}` (4.0),
// and expand empty arrays under `set -u` (4.4). macOS ships bash 3.2, which
// fails some of those steps with exit status 0.

import { spawnSync } from "node:child_process";

const probe = spawnSync(
  "bash",
  [
    "-c",
    'echo "$BASH_VERSION"; ((BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] >= 404))'
  ],
  { encoding: "utf8" }
);

/** Fails the calling test when the first `bash` on PATH is older than 4.4. */
export function requireStepBash(): void {
  if (probe.status === 0) return;
  throw new Error(
    "This test runs a GitHub Actions bash step, which needs bash 4.4 or " +
      `later. The first bash on PATH is ${probe.stdout?.trim() || "missing"}. ` +
      "On macOS, run `brew install bash` and put Homebrew first on PATH, as " +
      "the Prerequisites in CONTRIBUTING.md describe."
  );
}
