import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import {
  resolveExistingRadiusArtifact,
  resolveRadiusArtifactTarget,
  resolveStagingDirPrefix,
  validateGhcrTargetForRepo
} from "./publish-targets.js";

const validationError = (
  target: unknown,
  workspaceRepo: string | null | undefined
): string => validateGhcrTargetForRepo(target, workspaceRepo) ?? "";

const WS = path.join(os.tmpdir(), "ws");
const RADIUS = path.join(WS, ".radius");

test("standalone publication refuses managed staging paths, including aliases", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "managed-publication-"));
  try {
    const managed = path.join(ws, ".radius", ".staging-managed-fixture");
    fs.mkdirSync(managed, { recursive: true });
    fs.symlinkSync(managed, path.join(ws, ".radius", "alias"), "junction");
    assert.throws(
      () => resolveStagingDirPrefix(ws, ".staging-managed-fixture"),
      /request token/
    );
    assert.throws(
      () =>
        resolveExistingRadiusArtifact(
          ws,
          ".staging-managed-fixture/example-recipe.bicep",
          null
        ),
      /request token/
    );
    assert.throws(
      () => resolveRadiusArtifactTarget(ws, "alias/custom-types.tgz", null),
      /request token/
    );
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("resolveRadiusArtifactTarget confines relative paths under .radius/", () => {
  assert.equal(
    resolveRadiusArtifactTarget(WS, "custom-types.yaml", null),
    path.join(RADIUS, "custom-types.yaml")
  );
  // A leading .radius/ is accepted and normalized (not doubled).
  assert.equal(
    resolveRadiusArtifactTarget(WS, ".radius/custom-types.tgz", null),
    path.join(RADIUS, "custom-types.tgz")
  );
  assert.equal(
    resolveRadiusArtifactTarget(WS, "sub/dir/x.bicep", null),
    path.join(RADIUS, "sub/dir/x.bicep")
  );
});

test("resolveRadiusArtifactTarget uses the fallback when no value is given", () => {
  assert.equal(
    resolveRadiusArtifactTarget(WS, "", ".radius/custom-types.yaml"),
    path.join(RADIUS, "custom-types.yaml")
  );
  assert.equal(
    resolveRadiusArtifactTarget(WS, "   ", "custom-types.tgz"),
    path.join(RADIUS, "custom-types.tgz")
  );
});

test("resolveRadiusArtifactTarget verifies the nearest existing parent for a new nested target", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ws-parent-"));
  try {
    fs.mkdirSync(path.join(ws, ".radius", "existing"), { recursive: true });
    // The resolver returns a canonical path. On macOS the temporary directory
    // is under /var, a link to /private/var.
    assert.equal(
      resolveRadiusArtifactTarget(
        ws,
        "existing/new/deeper/custom-types.tgz",
        null
      ),
      path.join(
        fs.realpathSync(ws),
        ".radius",
        "existing",
        "new",
        "deeper",
        "custom-types.tgz"
      )
    );
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("resolves new compiler targets below an in-tree junction to the same writer path", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "radius-output-alias-"));
  try {
    const root = path.join(ws, ".radius");
    const output = path.join(root, "output");
    fs.mkdirSync(output, { recursive: true });
    fs.symlinkSync(output, path.join(root, "alias"), "junction");
    const canonical = resolveRadiusArtifactTarget(
      ws,
      "output/new/types.tgz",
      null
    );
    assert.equal(
      canonical,
      path.join(fs.realpathSync(output), "new", "types.tgz")
    );
    assert.equal(
      resolveRadiusArtifactTarget(ws, "alias/new/types.tgz", null),
      canonical
    );
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("radius artifact resolvers reject absolute paths", () => {
  assert.throws(
    () => resolveRadiusArtifactTarget(WS, "/etc/passwd", null),
    /not absolute/
  );
  assert.throws(
    () => resolveExistingRadiusArtifact(WS, "/etc/passwd", null),
    /not absolute/
  );
});

test("radius artifact resolvers reject parent-directory traversal", () => {
  assert.throws(
    () => resolveRadiusArtifactTarget(WS, "../../secret.tgz", null),
    /invalid path/
  );
  assert.throws(
    () => resolveExistingRadiusArtifact(WS, ".radius/../secret", null),
    /invalid path/
  );
});

test("radius artifact resolvers require a workspace and a path", () => {
  assert.throws(
    () => resolveRadiusArtifactTarget("", "custom-types.yaml", null),
    /No repository workspace/
  );
  assert.throws(
    () => resolveRadiusArtifactTarget(WS, "", null),
    /file path is required/
  );
});

test("validateGhcrTargetForRepo accepts an immutable target under the modeled repo", () => {
  assert.equal(
    validateGhcrTargetForRepo("br:ghcr.io/acme/app/recipe:1.0.0", "acme/app"),
    null
  );
  assert.equal(
    validateGhcrTargetForRepo("br:ghcr.io/acme/app:1.0.0", "acme/app"),
    null
  );
  // GHCR image paths are lowercase; a mixed-case repo still matches.
  assert.equal(
    validateGhcrTargetForRepo("br:ghcr.io/acme/app/recipe:1.0.0", "Acme/App"),
    null
  );
});

test("validateGhcrTargetForRepo rejects a cross-repository target", () => {
  assert.match(
    validationError("br:ghcr.io/evil/x:1.0.0", "acme/app"),
    /under the repository being modeled/
  );
  // A repo that is only a prefix of the target owner must not match.
  assert.match(
    validationError("br:ghcr.io/acme/app-evil:1.0.0", "acme/app"),
    /under the repository being modeled/
  );
});

test("validateGhcrTargetForRepo rejects non-ghcr, missing, and malformed tags", () => {
  assert.match(
    validationError("br:docker.io/acme/app:1", "acme/app"),
    /must be br:ghcr.io/
  );
  assert.match(
    validationError("br:ghcr.io/acme/app/recipe", "acme/app"),
    /must be br:ghcr.io/
  );
  assert.match(
    validationError("br:ghcr.io/acme/app:", "acme/app"),
    /must be br:ghcr.io/
  );
});

test("validateGhcrTargetForRepo rejects the mutable :latest tag", () => {
  assert.match(
    validationError("br:ghcr.io/acme/app/recipe:latest", "acme/app"),
    /immutable tag/
  );
  assert.match(
    validationError("br:ghcr.io/acme/app/recipe:LATEST", "acme/app"),
    /immutable tag/
  );
});

test("validateGhcrTargetForRepo requires a known workspace repo", () => {
  assert.match(
    validationError("br:ghcr.io/acme/app:1.0.0", ""),
    /Cannot determine the repository/
  );
});

// Symlink-escape confinement. Creating symlinks can require privileges on some
// platforms (notably Windows), so detect capability and skip if unavailable
// rather than failing.
function symlinkCapable() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "symcap-"));
  try {
    fs.symlinkSync(os.tmpdir(), path.join(dir, "l"), "dir");
    return true;
  } catch {
    return false;
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
}
const SYMLINK_OK = symlinkCapable();

test.skipIf(!SYMLINK_OK)(
  "rejects a target reached through a symlinked directory that escapes .radius/",
  () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ws-sym-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "outside-"));
    try {
      fs.mkdirSync(path.join(ws, ".radius"), { recursive: true });
      fs.symlinkSync(outside, path.join(ws, ".radius", "link"), "dir");
      // Lexically fine (no `..`), but `.radius/link` resolves outside the workspace.
      assert.throws(
        () => resolveRadiusArtifactTarget(ws, "link/evil.tgz", null),
        /via a symlink/
      );
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }
);

test.skipIf(!SYMLINK_OK)(
  "rejects an existing source reached through a symlink out of .radius/",
  () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ws-sym-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "outside-"));
    try {
      fs.mkdirSync(path.join(ws, ".radius"), { recursive: true });
      fs.writeFileSync(path.join(outside, "secret.bicep"), "secret");
      fs.symlinkSync(outside, path.join(ws, ".radius", "link"), "dir");
      assert.throws(
        () => resolveExistingRadiusArtifact(ws, "link/secret.bicep", null),
        /via a symlink/
      );
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }
);

test.skipIf(!SYMLINK_OK)(
  "rejects a --force target that is itself a symlink pointing outside .radius/",
  () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ws-sym-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "outside-"));
    try {
      fs.mkdirSync(path.join(ws, ".radius"), { recursive: true });
      fs.writeFileSync(path.join(outside, "target.tgz"), "");
      fs.symlinkSync(
        path.join(outside, "target.tgz"),
        path.join(ws, ".radius", "custom-types.tgz"),
        "file"
      );
      assert.throws(
        () => resolveRadiusArtifactTarget(ws, "custom-types.tgz", null),
        /via a symlink/
      );
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }
);

test.skipIf(!SYMLINK_OK)("allows a real subdirectory under .radius/", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ws-sym-"));
  try {
    fs.mkdirSync(path.join(ws, ".radius", "sub"), { recursive: true });
    const p = resolveRadiusArtifactTarget(ws, "sub/custom-types.tgz", null);
    assert.ok(p.endsWith(path.join("sub", "custom-types.tgz")));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// resolveStagingDirPrefix — a modeling run writes into `.radius/.staging-<runId>/`
// and the publish tool's defaults have to move with it. The argument stays
// confined under `.radius/` and must additionally name a direct `.staging-*`
// child, so it cannot redirect the defaults anywhere else.
test("resolveStagingDirPrefix returns a .radius-relative prefix", () => {
  assert.equal(
    resolveStagingDirPrefix(WS, ".staging-run-1"),
    ".staging-run-1/"
  );
  assert.equal(
    resolveStagingDirPrefix(WS, ".radius/.staging-run-1"),
    ".staging-run-1/"
  );
});

test("resolveStagingDirPrefix returns an empty prefix when no directory is given", () => {
  for (const value of [undefined, null, "", "   "]) {
    assert.equal(resolveStagingDirPrefix(WS, value), "");
  }
});

test("resolveStagingDirPrefix rejects anything that is not a direct staging child", () => {
  for (const value of [
    "custom-types",
    ".staging-",
    "nested/.staging-run",
    ".staging-run/nested",
    "."
  ]) {
    assert.throws(
      () => resolveStagingDirPrefix(WS, value),
      /must be a \.staging-\* directory/
    );
  }
});

test("resolveStagingDirPrefix rejects paths that escape the workspace", () => {
  assert.throws(
    () => resolveStagingDirPrefix(WS, "../.staging-run"),
    /invalid path/
  );
  assert.throws(
    () => resolveStagingDirPrefix(WS, "/tmp/.staging-run"),
    /not absolute/
  );
  assert.throws(
    () => resolveStagingDirPrefix(null, ".staging-run"),
    /No repository workspace is open/
  );
});
