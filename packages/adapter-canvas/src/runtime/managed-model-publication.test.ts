import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppPublication, serializeAppOrigin } from "@radius-project/core";
import { beginManagedRun } from "../../../../extensions/radius/skills/radius-app-bicep/scripts/app-model-staging.mjs";
import { createDeferred } from "../../test/support/browser/fakes.js";
import {
  createFakeDependencies,
  createFakeSession
} from "../../test/support/runtime/fakes.js";
import { hashAppBicep } from "../app-bicep-hash.js";
import { validateGhcrTargetForRepo } from "../publish-targets.js";
import type { RadiusExtensionDependencies } from "./dependencies.js";
import { createManagedModelPublication } from "./managed-model-publication.js";
import {
  beginManagedModel,
  readCanvasAuthoringBootstrap
} from "./managed-model-validator.js";
import { createModelAuthoringOwner } from "./model-authoring-owner.js";
import { createRadiusTools } from "./create-radius-tools.js";
import { createMissingModelHandoffClaims } from "./missing-model-handoff-claims.js";

const token = "direct-request";
const model = "output name string = 'fixture'\n";
const registry = "br:ghcr.io/fixture/app/recipe:v1";
const recipe = "postgres-recipe.bicep";
const trees = new Set<string>();

afterEach(() => {
  for (const tree of trees) rmSync(tree, { recursive: true, force: true });
  trees.clear();
});

function fixture() {
  const workspace = realpathSync.native(
    mkdtempSync(join(tmpdir(), "radius-direct-"))
  );
  trees.add(workspace);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=main");
  writeFileSync(join(workspace, "README.md"), "synthetic checkout");
  git("add", "README.md");
  const target = {
    workspace,
    repo: "fixture/app",
    branch: "main",
    sourceRevision: "source-1"
  };
  const resolveTarget = vi.fn(async () => ({ ...target }));
  const warnRevisionUnavailable = vi.fn();
  const owner = createModelAuthoringOwner({
    staging: beginManagedRun,
    resolveTarget,
    warnRevisionUnavailable,
    now: () => 0
  });
  const runValidator = vi.fn<
    RadiusExtensionDependencies["process"]["runValidator"]
  >(async (_, [, file], options) => {
    expect(options).toMatchObject({ cwd: workspace, timeout: 120_000 });
    expect(readFileSync(file, "utf8")).toBe(model);
    return { stdout: "", stderr: "" };
  });
  const unexpected = () => {
    throw new Error("Unexpected standalone port");
  };
  const queue = createAppPublication({
    resolveExisting: unexpected,
    resolveTarget: unexpected,
    stagingPrefix: unexpected,
    validateRegistryTarget: validateGhcrTargetForRepo,
    isUnconfirmedExit: () => false,
    localTargetKey: (path) => path,
    exists: unexpected,
    compileExtension: unexpected,
    publishRecipe: unexpected
  });
  const compile = vi.fn<
    RadiusExtensionDependencies["rad"]["runRadBicepPublishExtension"]
  >(async ({ fromFile, target, prepareSpawn, beforeSpawn }) => {
    await prepareSpawn?.();
    beforeSpawn?.();
    expect(dirname(fromFile)).toBe(dirname(target));
    expect(readFileSync(fromFile, "utf8")).toBe("manifest");
    writeFileSync(target, "package");
  });
  const publish = vi.fn<
    RadiusExtensionDependencies["rad"]["runRadBicepPublish"]
  >(async ({ file, target, prepareSpawn, beforeSpawn }) => {
    await prepareSpawn?.();
    beforeSpawn?.();
    expect(readFileSync(file, "utf8")).toBe("recipe");
    return target;
  });
  const credentials = vi.fn<
    RadiusExtensionDependencies["withGhcrDockerConfig"]
  >((run) => run({ DOCKER_CONFIG: "fixture-config" }));
  const publication = createManagedModelPublication(owner, queue, {
    rad: { runRadBicepPublishExtension: compile, runRadBicepPublish: publish },
    withGhcrDockerConfig: credentials,
    validateRegistryTarget: validateGhcrTargetForRepo,
    log: vi.fn()
  });
  function begin(
    nodeCommand: string | null = process.execPath,
    current = () => true,
    requestToken = token
  ) {
    return beginManagedModel(
      owner,
      readCanvasAuthoringBootstrap(
        JSON.stringify({ nodeCommand, skillBase: workspace })
      ),
      runValidator,
      requestToken,
      target,
      current
    );
  }
  function stage(current?: () => boolean) {
    const dir = begin(process.execPath, current);
    if (!dir) throw new Error("Expected fixture admission");
    writeFileSync(join(dir, "app.bicep"), model);
    writeFileSync(join(dir, "bicepconfig.json"), "{}");
    writeFileSync(
      join(dir, "app.origin.json"),
      serializeAppOrigin({
        generatedAt: "2026-08-20T00:00:00.000Z",
        sourceCommit: "a".repeat(40),
        skillVersion: "1.0.0",
        radiusVersion: "0.60",
        appBicepHash: hashAppBicep(model)
      })
    );
    writeFileSync(join(dir, recipe), "recipe");
    return dir;
  }
  return {
    workspace,
    git,
    target,
    resolveTarget,
    warnRevisionUnavailable,
    owner,
    queue,
    runValidator,
    publication,
    compile,
    publish,
    credentials,
    begin,
    stage
  };
}

describe("direct managed authoring with production staging", () => {
  it("does not identify a path below a file as the reserved checkout", async () => {
    const h = fixture();
    h.stage();
    try {
      const notDirectory = join(h.workspace, "README.md", "child");
      expect(h.owner.captureStandaloneWorkspace(notDirectory)).toBe(
        notDirectory
      );
      expect(() =>
        h.owner.begin(
          "not-directory",
          { ...h.target, workspace: notDirectory },
          () => true,
          vi.fn()
        )
      ).toThrow();
      h.resolveTarget.mockResolvedValue({
        ...h.target,
        workspace: notDirectory,
        sourceRevision: "changed"
      });
      await h.owner.retireIfSourceChanged(token);
      expect(h.warnRevisionUnavailable).not.toHaveBeenCalled();
      expect(() => h.owner.captureStandaloneWorkspace(h.workspace)).toThrow(
        "active managed"
      );
    } finally {
      await h.owner.close();
    }
  });

  it.skipIf(process.platform === "win32")(
    "refuses an unresolvable workspace and reports the failed revision check",
    async () => {
      const h = fixture();
      h.stage();
      try {
        const loop = join(h.workspace, "loop");
        symlinkSync(loop, loop, "dir");
        expect(() => h.owner.captureStandaloneWorkspace(loop)).toThrow();
        expect(() =>
          h.owner.begin(
            "unresolvable",
            { ...h.target, workspace: loop },
            () => true,
            vi.fn()
          )
        ).toThrow();
        h.resolveTarget.mockResolvedValue({
          ...h.target,
          workspace: loop,
          sourceRevision: "changed"
        });
        await h.owner.retireIfSourceChanged(token);
        expect(h.warnRevisionUnavailable).toHaveBeenCalledOnce();
        expect(() => h.owner.captureStandaloneWorkspace(h.workspace)).toThrow(
          "active managed"
        );
      } finally {
        await h.owner.close();
      }
    }
  );

  it("recognizes a checkout alias without blocking a distinct checkout", async () => {
    const h = fixture();
    h.stage();
    const other = fixture();
    const alias = join(other.workspace, "alias");
    symlinkSync(h.workspace, alias, "junction");
    expect(h.owner.captureStandaloneWorkspace(other.workspace)).toBe(
      other.workspace
    );
    expect(() => h.owner.captureStandaloneWorkspace(alias)).toThrow(
      "active managed"
    );
    expect(
      h.owner.currentRun(h.target.repo, [h.target.branch], alias)?.token
    ).toBe(token);
    h.target.workspace = alias;
    h.begin(process.execPath, undefined, "replacement");
    await expect(h.owner.finish(token)).rejects.toThrow("expired");
    expect(() => h.owner.captureStandaloneWorkspace(h.workspace)).toThrow(
      "active managed"
    );
    await h.owner.close();
  });

  it("keeps the checkout reserved when its original alias disappears", async () => {
    const h = fixture();
    const other = fixture();
    const alias = join(other.workspace, "alias");
    symlinkSync(h.workspace, alias, "junction");
    h.target.workspace = alias;
    h.stage();
    try {
      unlinkSync(alias);
      h.target.workspace = h.workspace;
      expect(() => h.owner.captureStandaloneWorkspace(h.workspace)).toThrow(
        "active managed"
      );
      expect(
        h.owner.currentRun(h.target.repo, [h.target.branch], h.workspace)?.token
      ).toBe(token);
      await expect(
        h.publication.recipe(token, recipe, registry)
      ).resolves.toEqual({ kind: "published", reference: registry });
      await expect(h.owner.finish(token)).resolves.toMatchObject({
        gitError: ""
      });
      expect(
        readFileSync(join(h.workspace, ".radius", "app.bicep"), "utf8")
      ).toBe(model);
    } finally {
      await h.owner.close();
    }
  });

  it("compiles and publishes the request's artifacts, then promotes only the checked model", async () => {
    const h = fixture();
    const dir = h.stage();
    await expect(
      h.publication.recipe(token, recipe, registry)
    ).resolves.toEqual({
      kind: "published",
      reference: registry
    });
    writeFileSync(join(dir, "custom-types.yaml"), "manifest");
    await expect(h.publication.compile(token)).resolves.toBe(
      join(dir, "custom-types.tgz")
    );
    expect(h.publish).toHaveBeenCalledWith(
      expect.objectContaining({ file: join(dir, recipe), target: registry })
    );
    expect(h.compile).toHaveBeenCalledWith(
      expect.objectContaining({ fromFile: join(dir, "custom-types.yaml") })
    );
    expect(() => h.owner.captureStandaloneWorkspace(h.workspace)).toThrow(
      "active managed"
    );
    expect(() =>
      h.owner.captureStandaloneWorkspace(`${h.workspace}${sep}.${sep}`)
    ).toThrow("active managed");
    expect(() =>
      h.owner.captureStandaloneWorkspace(`${h.workspace}${sep}absent${sep}..`)
    ).toThrow("active managed");
    await expect(h.owner.finish(token)).resolves.toMatchObject({
      gitError: ""
    });
    expect(h.runValidator).toHaveBeenCalledWith(
      process.execPath,
      [
        join(h.workspace, "scripts", "validate-bicep.mjs"),
        expect.stringContaining("app.bicep"),
        "--require-staged"
      ],
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(
      readFileSync(join(h.workspace, ".radius", "app.bicep"), "utf8")
    ).toBe(model);
    expect(h.owner.captureStandaloneWorkspace(h.workspace)).toBe(h.workspace);
    await expect(h.publication.compile(token)).rejects.toThrow("expired");
  });

  it("does not admit a stopped bootstrap", async () => {
    const h = fixture();
    expect(h.begin(null)).toBeNull();
    await expect(h.owner.finish(token)).rejects.toThrow("expired");
    expect(h.owner.cancel(token)).toBe(false);
    expect(h.runValidator).not.toHaveBeenCalled();
  });

  it("retires a replaced request and refuses incomplete output", async () => {
    const h = fixture();
    h.stage();
    const replacement = "replacement";
    h.begin(process.execPath, undefined, replacement);
    await expect(h.owner.finish(token)).rejects.toThrow("expired");
    await expect(h.owner.finish(replacement)).rejects.toThrow(
      /missing|incomplete/i
    );
    expect(h.runValidator).not.toHaveBeenCalled();
    expect(h.owner.captureStandaloneWorkspace(h.workspace)).toBe(h.workspace);
  });

  it("does not commit if cancellation re-enters from the final liveness check", async () => {
    const h = fixture();
    let retireAtGuard = false;
    let cancelled = false;
    h.stage(() => {
      if (retireAtGuard) {
        retireAtGuard = false;
        cancelled = h.owner.cancel(token);
      }
      return true;
    });
    let reads = 0;
    const { resolveTarget } = h;
    resolveTarget.mockImplementation(async () => {
      if (++reads === 2) {
        return {
          ...h.target,
          get sourceRevision() {
            retireAtGuard = true;
            return h.target.sourceRevision;
          }
        };
      }
      return { ...h.target };
    });
    const before = h.git("write-tree");
    await expect(h.owner.finish(token)).rejects.toThrow("no longer active");
    expect(cancelled).toBe(true);
    expect(h.git("write-tree")).toBe(before);
    expect(() =>
      readFileSync(join(h.workspace, ".radius", "app.bicep"))
    ).toThrow();
  });

  it("rejects paths, the recipe packs, and a target outside the repository", async () => {
    const h = fixture();
    h.stage();
    for (const invalid of [
      "nested/postgres-recipe.bicep",
      "custom-recipe-pack.bicep",
      "custom-recipe-pack-aws.bicep"
    ]) {
      expect(() => h.publication.recipe(token, invalid, registry)).toThrow(
        "staged recipe filename"
      );
    }
    await expect(
      h.publication.recipe(token, recipe, "br:ghcr.io/other/app/recipe:v1")
    ).rejects.toThrow("under the repository being modeled");
    expect(h.credentials).not.toHaveBeenCalled();
    expect(h.owner.cancel(token)).toBe(true);
    await expect(h.publication.recipe(token, recipe, registry)).rejects.toThrow(
      "expired"
    );
  });

  describe("registered managed authoring handlers", () => {
    it.each([
      { tool: "compile", change: "remove" },
      { tool: "compile", change: "retarget" },
      { tool: "recipe", change: "remove" },
      { tool: "recipe", change: "retarget" }
    ])(
      "rechecks the captured checkout after $tool preparation and alias $change",
      async ({ tool, change }) => {
        const h = fixture();
        const other = fixture();
        const alias = join(other.workspace, "alias");
        symlinkSync(h.workspace, alias, "junction");
        const radius = join(h.workspace, ".radius");
        mkdirSync(radius);
        writeFileSync(join(radius, "custom-types.yaml"), "manifest");
        writeFileSync(join(radius, recipe), "recipe");
        const { deps, sessionHolder } = createFakeDependencies({
          workspaceContext: { ...h.target, workspacePath: alias }
        });
        sessionHolder.set(createFakeSession());
        deps.publishTargets.validateGhcrTargetForRepo =
          validateGhcrTargetForRepo;
        const entered = createDeferred<void>();
        const release = createDeferred<void>();
        const effect = vi.fn();
        const prepare = async () => {
          entered.resolve();
          await release.promise;
        };
        deps.rad.runRadBicepPublishExtension = async ({
          fromFile,
          beforeSpawn
        }) => {
          expect(fromFile).toBe(join(radius, "custom-types.yaml"));
          await prepare();
          beforeSpawn?.();
          effect();
        };
        deps.withGhcrDockerConfig = async (run) => {
          if (change === "remove") await prepare();
          return run({ DOCKER_CONFIG: "fixture-config" });
        };
        deps.rad.runRadBicepPublish = async ({ file, target, beforeSpawn }) => {
          expect(file).toBe(join(radius, recipe));
          if (change === "retarget") await prepare();
          beforeSpawn?.();
          effect();
          return target;
        };
        const { tools } = createRadiusTools(
          deps,
          {
            announce: vi.fn(),
            release: vi.fn(),
            inFlight: async () => false,
            idle: async () => false
          },
          createMissingModelHandoffClaims(() => 0),
          h.owner
        );
        const name =
          tool === "compile" ?
            "radius_publish_custom_type_extension"
          : "radius_publish_recipe";
        const handler = tools.find((entry) => entry.name === name)?.handler;
        if (!handler) throw new Error(`Missing registered tool: ${name}`);
        const pending = handler(
          tool === "compile" ? {} : { file: recipe, target: registry }
        );
        try {
          await Promise.race([
            entered.promise,
            pending.then(() => {
              throw new Error("Publication returned before preparation");
            })
          ]);
          unlinkSync(alias);
          if (change === "retarget")
            symlinkSync(other.workspace, alias, "junction");
          h.stage();
        } finally {
          release.resolve();
          try {
            await expect(pending).resolves.toContain("active managed");
            expect(effect).not.toHaveBeenCalled();
          } finally {
            await h.owner.close();
          }
        }
      }
    );

    it("keeps managed and standalone result contracts through the registered boundary", async () => {
      const h = fixture();
      const dir = h.stage();
      writeFileSync(join(dir, "custom-types.yaml"), "manifest");
      const { deps, sessionHolder } = createFakeDependencies({
        workspaceContext: { ...h.target, workspacePath: h.workspace }
      });
      sessionHolder.set(createFakeSession());
      deps.rad.runRadBicepPublishExtension = h.compile;
      deps.rad.runRadBicepPublish = h.publish;
      deps.publishTargets.validateGhcrTargetForRepo = validateGhcrTargetForRepo;
      deps.withGhcrDockerConfig = h.credentials;
      const { tools } = createRadiusTools(
        deps,
        {
          announce: vi.fn(),
          release: vi.fn(),
          inFlight: async () => false,
          idle: async () => false
        },
        createMissingModelHandoffClaims(() => 0),
        h.owner
      );
      async function invoke(name: string, args: Record<string, unknown>) {
        const tool = tools.find((entry) => entry.name === name);
        if (!tool) throw new Error(`Missing registered tool: ${name}`);
        return tool.handler(args);
      }
      const compileTool = "radius_publish_custom_type_extension";
      const recipeTool = "radius_publish_recipe";
      const completeTool = "radius_complete_app_authoring";
      await expect(invoke(compileTool, {})).resolves.toContain(
        "active managed"
      );
      await expect(
        invoke(recipeTool, {
          requestToken: token,
          file: recipe,
          target: registry
        })
      ).resolves.toBe(
        `Published recipe to ${registry}. Reference it from the recipe pack (Radius.Core/recipePacks) for the custom type. GHCR serves it without credentials, so the deploy can pull it.`
      );
      await expect(
        invoke(compileTool, { requestToken: token })
      ).resolves.toContain(join(dir, "custom-types.tgz"));
      await expect(
        invoke(completeTool, { requestToken: token, outcome: "complete" })
      ).resolves.toMatchObject({ kind: "promoted", gitError: "" });
      await expect(
        invoke(completeTool, { requestToken: token, outcome: "cancel" })
      ).resolves.toMatchObject({
        kind: "refused",
        error: expect.stringContaining("expired")
      });
      const cancellation = "registered-cancel";
      h.begin(process.execPath, undefined, cancellation);
      await expect(
        invoke(completeTool, { requestToken: cancellation, outcome: "cancel" })
      ).resolves.toEqual({ kind: "cancelled" });
    });
  });

  it.each(["cancel", "close"] as const)(
    "lets a started publication settle but refuses a queued one on %s",
    async (action) => {
      const h = fixture();
      const dir = h.stage();
      const started = createDeferred<void>();
      const release = createDeferred<void>();
      h.publish.mockImplementationOnce(
        async ({ prepareSpawn, beforeSpawn }) => {
          await prepareSpawn?.();
          beforeSpawn?.();
          started.resolve();
          await release.promise;
          expect(readFileSync(join(dir, recipe), "utf8")).toBe("recipe");
          return registry;
        }
      );
      const inFlight = h.publication.recipe(token, recipe, registry);
      await started.promise;
      const queued = expect(
        h.publication.recipe(token, recipe, registry)
      ).rejects.toThrow("no longer current");
      const retired =
        action === "cancel" ? h.owner.cancel(token) : h.owner.close();
      release.resolve();
      await expect(inFlight).resolves.toEqual({
        kind: "published",
        reference: registry
      });
      await queued;
      await retired;
      expect(h.publish).toHaveBeenCalledOnce();
      await expect(h.owner.finish(token)).rejects.toThrow("expired");
    }
  );

  it("rechecks the source after registry credential preparation", async () => {
    const h = fixture();
    h.stage();
    h.credentials.mockImplementationOnce((run) => {
      h.target.sourceRevision = "source-2";
      return run({ DOCKER_CONFIG: "fixture-config" });
    });
    await expect(h.publication.recipe(token, recipe, registry)).rejects.toThrow(
      "source or worktree changed"
    );
    await expect(h.owner.finish(token)).rejects.toThrow("expired");
  });

  it("rechecks the recipe immediately before spawn", async () => {
    const h = fixture();
    h.stage();
    h.publish.mockImplementationOnce(
      async ({ file, prepareSpawn, beforeSpawn }) => {
        await prepareSpawn?.();
        rmSync(file);
        beforeSpawn?.();
        throw new Error("Unexpected spawn");
      }
    );
    await expect(h.publication.recipe(token, recipe, registry)).rejects.toThrow(
      /staged|staging/i
    );
    await expect(h.owner.finish(token)).rejects.toThrow("publication failed");
  });

  it.each([true, false])(
    "uses the latest result for a registry key, same target: %s",
    async (sameTarget) => {
      const h = fixture();
      const dir = h.stage();
      const otherRecipe = "redis-recipe.bicep";
      writeFileSync(join(dir, otherRecipe), "recipe");
      h.publish.mockRejectedValueOnce(new Error("Registry refused"));
      await expect(
        h.publication.recipe(token, recipe, registry)
      ).rejects.toThrow("Registry refused");
      await h.publication.recipe(
        token,
        otherRecipe,
        sameTarget ? registry : registry.replace(":v1", ":v2")
      );
      if (sameTarget)
        await expect(h.owner.finish(token)).resolves.toMatchObject({
          gitError: ""
        });
      else
        await expect(h.owner.finish(token)).rejects.toThrow(
          "publication failed"
        );
    }
  );

  it.each(["cancel", "close"] as const)(
    "does not promote when %s arrives during validation",
    async (action) => {
      const h = fixture();
      h.stage();
      const entered = createDeferred<AbortSignal>();
      const release = createDeferred<void>();
      h.runValidator.mockImplementationOnce(async (_, __, { signal }) => {
        entered.resolve(signal);
        await release.promise;
        return { stdout: "", stderr: "" };
      });
      const before = h.git("write-tree");
      const finished = expect(h.owner.finish(token)).rejects.toThrow();
      const signal = await entered.promise;
      const retired =
        action === "cancel" ? h.owner.cancel(token) : h.owner.close();
      expect(signal.aborted).toBe(true);
      release.resolve();
      await finished;
      await retired;
      expect(h.git("write-tree")).toBe(before);
      expect(() =>
        readFileSync(join(h.workspace, ".radius", "app.bicep"))
      ).toThrow();
      await expect(h.owner.finish(token)).rejects.toThrow("expired");
    }
  );
});
