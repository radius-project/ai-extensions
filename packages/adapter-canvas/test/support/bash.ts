// GitHub runs a `shell: bash` step with the runner's own bash, which is bash 5
// on its Ubuntu runners, and the extension's steps rely on that: `local -A`,
// `mapfile`, and `${name,,}` need bash 4.0, and expanding an empty array under
// `set -u` needs bash 4.4. macOS ships bash 3.2 as /bin/bash, which fails
// those steps, in some cases with exit status 0.
//
// A test that runs such a step spawns `bash` with the PATH that bashStepPath
// returns, so the step, and any `bash` the step starts, get the same bash 4.4
// or later that a GitHub runner would give them.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, symlinkSync } from "node:fs";
import path from "node:path";

// The version that `bash --version` reports, such as "5.2.21(1)-release".
// The environment holds only PATH, so the message is in the C locale.
function bashVersion(command: string, searchPath: string): string | undefined {
  const result = spawnSync(command, ["--version"], {
    encoding: "utf8",
    env: { PATH: searchPath }
  });
  if (result.error) return undefined;
  return /^GNU bash, version (\S+)/.exec(result.stdout)?.[1];
}

function isSupported(version: string | undefined): boolean {
  const match = /^(\d+)\.(\d+)/.exec(version ?? "");
  if (!match) return false;
  const major = Number(match[1]);
  return major > 4 || (major === 4 && Number(match[2]) >= 4);
}

/**
 * Returns the PATH to run a GitHub Actions bash step with.
 *
 * When the first `bash` on `searchPath` is 4.4 or later, as on GitHub's
 * Ubuntu and Windows runners, `searchPath` is returned unchanged. Otherwise a
 * link to the first bash 4.4 or later on `searchPath` is made in a new
 * directory under `scratchDirectory`, which the caller removes, and that
 * directory is put first. Throws when `searchPath` has no bash 4.4 or later.
 * The fallback is POSIX-only: it looks for a file named `bash`, not
 * `bash.exe`, so on Windows this throws unless the first `bash` on
 * `searchPath` is already 4.4 or later.
 */
export function bashStepPath(
  searchPath: string,
  scratchDirectory: string
): string {
  const first = bashVersion("bash", searchPath);
  if (isSupported(first)) return searchPath;

  const supported = searchPath
    .split(path.delimiter)
    .filter((directory) => directory !== "")
    .map((directory) => path.resolve(directory, "bash"))
    .find(
      (candidate) =>
        existsSync(candidate) && isSupported(bashVersion(candidate, searchPath))
    );
  if (!supported) {
    throw new Error(
      `This test runs a GitHub Actions bash step, which needs bash 4.4 or ` +
        `later, as GitHub's Ubuntu runners have. PATH has ` +
        `${first ? `bash ${first}` : "no bash"} and no bash 4.4 or later. ` +
        "On macOS, install one with `brew install bash`, as the " +
        "Prerequisites in CONTRIBUTING.md describe."
    );
  }

  const linkDirectory = mkdtempSync(path.join(scratchDirectory, "bash-"));
  symlinkSync(supported, path.join(linkDirectory, "bash"));
  return `${linkDirectory}${path.delimiter}${searchPath}`;
}
