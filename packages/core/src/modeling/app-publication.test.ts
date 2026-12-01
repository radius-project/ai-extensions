import { describe, expect, it, vi } from "vitest";
import { createAppPublication } from "./app-publication.js";

const workspace = async () => ({
  workspacePath: "workspace",
  workspaceRepo: "org/repo"
});

function fixture() {
  const ports = {
    resolveExisting: vi.fn((_workspace, value, fallback) => value ?? fallback),
    resolveTarget: vi.fn((_workspace, value, fallback) => value ?? fallback),
    stagingPrefix: vi.fn(() => ".staging-run/"),
    validateRegistryTarget: vi.fn<() => string | null>(() => null),
    isUnconfirmedExit: vi.fn((_error: unknown) => false),
    localTargetKey: (target: string) => target.toLowerCase(),
    exists: vi.fn(() => true),
    compileExtension: vi.fn(async () => {}),
    publishRecipe: vi.fn(async () => "registry reference")
  };
  return { ports, publication: createAppPublication(ports) };
}

describe("application publication", () => {
  it("drains the running publication and refuses queued writes at shutdown", async () => {
    const { publication } = fixture();
    let release = () => {};
    let started = () => {};
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = publication.enqueue("recipe", async () => {
      started();
      await hold;
    });
    await running;
    const write = vi.fn(async () => {});
    const refused = expect(
      publication.enqueue("recipe", write)
    ).rejects.toThrow("shutting down");
    const drained = vi.fn();
    const closing = publication.close().then(drained);
    expect(drained).not.toHaveBeenCalled();
    release();
    await Promise.all([first, refused, closing]);
    expect(write).not.toHaveBeenCalled();
    expect(drained).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("compiles staged assets locally without publishing to the registry", async () => {
    const { ports, publication } = fixture();
    await expect(
      publication.compileExtension("workspace", {})
    ).resolves.toEqual({
      kind: "compiled",
      target: ".radius/.staging-run/custom-types.tgz"
    });
    expect(ports.compileExtension).toHaveBeenCalledWith(
      ".radius/.staging-run/custom-types.yaml",
      ".radius/.staging-run/custom-types.tgz",
      "workspace"
    );
    expect(ports.publishRecipe).not.toHaveBeenCalled();
  });

  it("refuses missing assets without calling either writer", async () => {
    const { ports, publication } = fixture();
    ports.exists.mockReturnValue(false);
    await expect(
      publication.compileExtension("workspace", {})
    ).resolves.toEqual({
      kind: "missing",
      path: ".radius/.staging-run/custom-types.yaml"
    });
    await expect(
      publication.publishRecipe(workspace, { file: "recipe" })
    ).resolves.toEqual({
      kind: "missing",
      path: "recipe"
    });
    expect(ports.compileExtension).not.toHaveBeenCalled();
    expect(ports.publishRecipe).not.toHaveBeenCalled();
  });

  it("refuses a registry target before touching the artifact and never retries a failed write", async () => {
    const { ports, publication } = fixture();
    const input = { file: "recipe", target: " target " };
    ports.validateRegistryTarget.mockReturnValueOnce("wrong repository");
    await expect(publication.publishRecipe(workspace, input)).resolves.toEqual({
      kind: "refused",
      error: "wrong repository"
    });
    expect(ports.resolveExisting).not.toHaveBeenCalled();
    ports.publishRecipe.mockRejectedValueOnce(new Error("unknown outcome"));
    await expect(publication.publishRecipe(workspace, input)).rejects.toThrow(
      "unknown outcome"
    );
    expect(ports.publishRecipe).toHaveBeenCalledExactlyOnceWith(
      "recipe",
      "target",
      "workspace"
    );
    await expect(publication.publishRecipe(workspace, input)).resolves.toEqual({
      kind: "published",
      reference: "registry reference"
    });
  });

  it("orders writes to one target after a failed predecessor without blocking other targets", async () => {
    const { ports, publication } = fixture();
    let finishFirst: (error: Error) => void = () => {
      throw new Error("First publication did not start");
    };
    ports.publishRecipe.mockImplementationOnce(() => {
      return new Promise<string>((_resolve, reject) => {
        finishFirst = reject;
      });
    });
    const target = "br:ghcr.io/org/repo/database:v1";
    const request = (file: string, reference: string) =>
      publication.publishRecipe(workspace, {
        file,
        target: reference
      });
    const older = request("old.bicep", target);
    const olderResult = expect(older).rejects.toThrow("unknown outcome");
    await vi.waitFor(() => expect(ports.publishRecipe).toHaveBeenCalledOnce());
    const successor = request("new.bicep", target);
    await request("cache.bicep", "br:ghcr.io/org/repo/cache:v1");
    expect(ports.publishRecipe).toHaveBeenCalledTimes(2);
    expect(ports.publishRecipe).not.toHaveBeenCalledWith(
      "new.bicep",
      target,
      "workspace"
    );
    finishFirst(new Error("unknown outcome"));
    await olderResult;
    await expect(successor).resolves.toEqual({
      kind: "published",
      reference: "registry reference"
    });
    expect(ports.publishRecipe).toHaveBeenLastCalledWith(
      "new.bicep",
      target,
      "workspace"
    );
  });

  it("reserves the tag before a synchronous checkout lookup can reenter", async () => {
    const { ports, publication } = fixture();
    const target = "br:ghcr.io/org/repo/database:v1";
    let nested: Promise<unknown> | undefined;
    await publication.publishRecipe(
      async () => {
        nested = publication.publishRecipe(workspace, {
          file: "nested",
          target
        });
        return workspace();
      },
      { file: "original", target }
    );
    await nested;
    expect(ports.publishRecipe.mock.calls).toEqual([
      ["original", target, "workspace"],
      ["nested", target, "workspace"]
    ]);
  });

  it("reports an unconfirmed exit and refuses both a queued successor and later calls to that tag", async () => {
    const { ports, publication } = fixture();
    const unconfirmed = new Error("Windows process tree exit unconfirmed");
    ports.isUnconfirmedExit.mockImplementation(
      (error) => error === unconfirmed
    );
    ports.publishRecipe.mockRejectedValueOnce(unconfirmed);
    const target = "br:ghcr.io/org/repo/database:v1";
    const recipe = (reference: string) =>
      publication.publishRecipe(workspace, {
        file: "recipe.bicep",
        target: reference
      });

    const older = expect(recipe(target)).rejects.toBe(unconfirmed);
    const queued = expect(recipe(target)).rejects.toThrow(
      "previous process tree"
    );
    await Promise.all([older, queued]);
    await expect(recipe("BR:GHCR.IO/ORG/REPO/DATABASE:v1")).rejects.toThrow(
      "previous process tree"
    );
    expect(ports.publishRecipe).toHaveBeenCalledOnce();
    await expect(
      recipe("br:ghcr.io/org/repo/database:V1")
    ).resolves.toMatchObject({
      kind: "published"
    });
    await expect(recipe("br:ghcr.io/org/repo/cache:v1")).resolves.toMatchObject(
      {
        kind: "published"
      }
    );
  });

  it("blocks a standalone compiler from reusing an unconfirmed managed output path", async () => {
    const { ports, publication } = fixture();
    const target = ".radius/.staging-run/custom-types.tgz";
    const unconfirmed = new Error("Windows process tree exit unconfirmed");
    ports.isUnconfirmedExit.mockImplementation(
      (error) => error === unconfirmed
    );
    await expect(
      publication.enqueue(publication.extensionKey(target), async () => {
        throw unconfirmed;
      })
    ).rejects.toBe(unconfirmed);
    await expect(
      publication.compileExtension("workspace", {
        targetPath: target.toUpperCase()
      })
    ).rejects.toThrow("previous process tree");
    expect(ports.compileExtension).not.toHaveBeenCalled();
  });

  it("holds an already queued same-tag call and refuses it without starting after an unconfirmed exit", async () => {
    const { publication, ports } = fixture();
    let failFirst: (error: Error) => void = () => {
      throw new Error("First publication did not start");
    };
    const unconfirmed = new Error("Windows process tree exit unconfirmed");
    ports.isUnconfirmedExit.mockImplementation(
      (error) => error === unconfirmed
    );
    const key = publication.recipeKey(" br:ghcr.io/org/repo/database:v1 ");
    const first = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          failFirst = reject;
        })
    );
    const older = expect(publication.enqueue(key, first)).rejects.toBe(
      unconfirmed
    );
    const successor = vi.fn();
    const queued = expect(
      publication.enqueue(
        publication.recipeKey("BR:GHCR.IO/ORG/REPO/DATABASE:v1"),
        successor
      )
    ).rejects.toThrow("previous process tree");
    await vi.waitFor(() => expect(first).toHaveBeenCalledOnce());
    expect(successor).not.toHaveBeenCalled();
    failFirst(unconfirmed);
    await Promise.all([older, queued]);
    expect(successor).not.toHaveBeenCalled();
  });

  it("reserves a recipe tag before resolving its workspace", async () => {
    const { publication, ports } = fixture();
    let releaseFirst: () => void = () => {
      throw new Error("Workspace lookup was not started");
    };
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let checkout = "second-checkout";
    const second = vi.fn(async () => ({
      workspacePath: checkout,
      workspaceRepo: "org/repo"
    }));
    const target = "br:ghcr.io/org/repo/database:RC1";
    const older = publication.publishRecipe(
      async () => {
        await first;
        return workspace();
      },
      { target, file: "old.bicep" }
    );
    const newer = publication.publishRecipe(second, {
      target,
      file: "new.bicep"
    });
    checkout = "switched-checkout";
    try {
      await publication.publishRecipe(workspace, {
        target: "br:ghcr.io/org/repo/database:rc1",
        file: "other.bicep"
      });
      expect(second).toHaveBeenCalledOnce();
    } finally {
      releaseFirst();
      await Promise.all([older, newer]);
    }
    expect(ports.publishRecipe.mock.calls).toEqual([
      ["other.bicep", "br:ghcr.io/org/repo/database:rc1", "workspace"],
      ["old.bicep", target, "workspace"],
      ["new.bicep", target, "second-checkout"]
    ]);
  });

  it.each([false, true])(
    "observes an immediate rejected lookup waiting for the tag (shutdown: %s)",
    async (shutdown) => {
      const { publication, ports } = fixture();
      const input = {
        target: "br:ghcr.io/org/repo/database:v1",
        file: "recipe.bicep"
      };
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const started = vi.fn();
      const first = publication.enqueue(
        publication.recipeKey(input.target),
        async () => {
          started();
          await held;
        }
      );

      await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
      const lookup = vi.fn(async () => {
        throw new Error("checkout unavailable");
      });
      const queued = expect(
        publication.publishRecipe(lookup, input)
      ).rejects.toThrow(shutdown ? "shutting down" : "checkout unavailable");
      try {
        await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
        expect(ports.publishRecipe).not.toHaveBeenCalled();
      } finally {
        const closing = shutdown ? publication.close() : undefined;
        release();
        await Promise.all([first, queued, closing]);
      }
    }
  );

  it("checks standalone admission inside the tag slot, after capturing the checkout", async () => {
    const { publication, ports } = fixture();
    const input = {
      target: "br:ghcr.io/org/repo/database:v1",
      file: "recipe.bicep"
    };
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = publication.enqueue(
      publication.recipeKey(input.target),
      () => held
    );
    let managed = false;
    const assertStandalone = vi.fn(() => {
      if (managed) throw new Error("managed run active");
    });
    const lookup = vi.fn(workspace);
    const queued = expect(
      publication.publishRecipe(lookup, input, assertStandalone)
    ).rejects.toThrow("managed run active");
    try {
      expect(lookup).toHaveBeenCalledOnce();
      expect(assertStandalone).not.toHaveBeenCalled();
      managed = true;
    } finally {
      release();
      await Promise.all([first, queued]);
    }
    expect(assertStandalone).toHaveBeenCalledExactlyOnceWith("workspace");
    expect(ports.publishRecipe).not.toHaveBeenCalled();
  });

  it("does not mistake a registry port for a tag", () => {
    const { publication } = fixture();
    expect(publication.recipeKey("br:REGISTRY.EXAMPLE:5000/org/name:RC1")).toBe(
      "recipe:br:registry.example:5000/org/name:RC1"
    );
    expect(publication.recipeKey("br:REGISTRY.EXAMPLE:5000/org/name")).toBe(
      "recipe:br:registry.example:5000/org/name"
    );
  });
});
