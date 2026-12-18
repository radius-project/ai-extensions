import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bashStepPath } from "./bash.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

// A directory for each version, holding a `bash` that reports that version
// the way `bash --version` does, then a directory with no bash, and an empty
// scratch directory.
function fixture(versions: readonly string[]) {
  const root = mkdtempSync(path.join(tmpdir(), "bash-step-path-"));
  roots.push(root);
  const directories = versions.map((version, index) => {
    const directory = path.join(root, `bin-${index}`);
    mkdirSync(directory);
    const bash = path.join(directory, "bash");
    writeFileSync(
      bash,
      `#!/bin/sh\necho "GNU bash, version ${version} (fake)"\n`
    );
    chmodSync(bash, 0o755);
    return directory;
  });
  const withoutBash = path.join(root, "bin-without-bash");
  mkdirSync(withoutBash);
  const scratch = path.join(root, "scratch");
  mkdirSync(scratch);
  return {
    searchPath: [...directories, withoutBash].join(path.delimiter),
    scratch
  };
}

function versionOnPath(searchPath: string): string {
  return spawnSync("bash", ["--version"], {
    encoding: "utf8",
    env: { PATH: searchPath }
  }).stdout.trim();
}

// The fakes are shell scripts, which Windows cannot start directly.
describe.skipIf(process.platform === "win32")("bashStepPath", () => {
  it("returns PATH unchanged when its first bash is 4.4 or later", () => {
    const { searchPath, scratch } = fixture([
      "4.4.0(1)-release",
      "3.2.57(1)-release"
    ]);

    expect(bashStepPath(searchPath, scratch)).toBe(searchPath);
    expect(readdirSync(scratch)).toEqual([]);
  });

  it("puts the first bash 4.4 or later ahead of an older bash", () => {
    const { searchPath, scratch } = fixture([
      "3.2.57(1)-release",
      "4.3.48(1)-release",
      "4.4.0(1)-release",
      "5.3.0(1)-release"
    ]);

    const stepPath = bashStepPath(searchPath, scratch);

    expect(stepPath.endsWith(`${path.delimiter}${searchPath}`)).toBe(true);
    expect(path.dirname(stepPath.split(path.delimiter)[0])).toBe(scratch);
    expect(versionOnPath(stepPath)).toBe(
      "GNU bash, version 4.4.0(1)-release (fake)"
    );
  });

  it("accepts bash 5.0, whose minor version is below 4", () => {
    const { searchPath, scratch } = fixture([
      "3.2.57(1)-release",
      "5.0.0(1)-release"
    ]);

    expect(versionOnPath(bashStepPath(searchPath, scratch))).toBe(
      "GNU bash, version 5.0.0(1)-release (fake)"
    );
  });

  it.each([
    {
      case: "only older bash",
      versions: ["3.2.57(1)-release", "4.3.48(1)-release"],
      found: "PATH has bash 3.2.57(1)-release and no bash 4.4 or later"
    },
    {
      case: "no bash",
      versions: [],
      found: "PATH has no bash and no bash 4.4 or later"
    }
  ])("names the requirement when PATH has $case", ({ versions, found }) => {
    const { searchPath, scratch } = fixture(versions);

    expect(() => bashStepPath(searchPath, scratch)).toThrow(found);
    expect(() => bashStepPath(searchPath, scratch)).toThrow(
      "On macOS, install one with `brew install bash`"
    );
    expect(readdirSync(scratch)).toEqual([]);
  });
});
