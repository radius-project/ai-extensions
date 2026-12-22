import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  afterAll,
  vi
} from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import https from "node:https";
import crypto from "node:crypto";
import { ClientRequest, IncomingMessage } from "node:http";
import { Socket } from "node:net";
import {
  RADIUS_EXTENSION_REGISTRY,
  RADIUS_BICEP_EXPERIMENTAL_FEATURES,
  resolveRadiusExtensionRef,
  MODELED_APP_GRAPH_FLAGS,
  MANAGED_RAD_PATH,
  MANAGED_BICEP_PATH,
  resolveExistingRadBinary,
  buildGraphViaRad,
  runRadAppGraph,
  writeBicepCompileConfig,
  runRadBicepPublishExtension,
  spawnRad,
  bicepPublishExtensionArgs,
  bicepPublishArgs,
  saveGraphJson,
  normalizeSha256,
  expectedDigest,
  tryAcquireLock,
  radBinaryRelease,
  releaseAsset,
  ensureRadBinary,
  ensureManagedBicep,
  managedBicepEnv,
  type SpawnRadOptions,
  type BicepCompileConfig
} from "./rad.js";
import { radSpawnOptions } from "./rad-process.mjs";
import { RADIUS_RELEASE_TAG } from "./radius-release.js";
import {
  radiusExtensionRefForRelease,
  radiusVersionFromExtensionRef
} from "./rad-release.js";

// rad.js derives its managed bin directory from os.homedir() at import time.
// Point HOME and USERPROFILE at a throwaway directory before that import so the
// suite never replaces, locks, or deletes the developer's real managed rad and
// Bicep binaries.
const isolatedHome = vi.hoisted(() => {
  const nodeFs = process.getBuiltinModule("node:fs");
  const nodeOs = process.getBuiltinModule("node:os");
  const nodePath = process.getBuiltinModule("node:path");
  const home = nodeFs.mkdtempSync(
    nodePath.join(nodeOs.tmpdir(), "rad-test-home-")
  );
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE
  };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return { home, previous };
});

// Tests run a copy of node.exe from the managed bin directory, and Windows can
// briefly keep it locked after the process exits.
const WINDOWS_LOCKED_REMOVAL = {
  recursive: true,
  force: true,
  maxRetries: 10,
  retryDelay: 100
};

afterAll(() => {
  for (const [key, value] of Object.entries(isolatedHome.previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(isolatedHome.home, WINDOWS_LOCKED_REMOVAL);
});

function resetManagedBin(): void {
  fs.rmSync(path.dirname(MANAGED_RAD_PATH), WINDOWS_LOCKED_REMOVAL);
}

function writeManagedBicepStub(bicepPath: string = MANAGED_BICEP_PATH): void {
  fs.mkdirSync(path.dirname(bicepPath), { recursive: true });
  fs.writeFileSync(bicepPath, "bicep");
  if (process.platform !== "win32") fs.chmodSync(bicepPath, 0o755);
}

const RAD = `rad${process.platform === "win32" ? ".exe" : ""}`;
const BICEP = `bicep${process.platform === "win32" ? ".exe" : ""}`;

interface FakeHttpResponse {
  statusCode?: number;
  headers?: Record<string, string>;
  body?: string;
  requestError?: Error;
  responseError?: Error;
}

/** Narrows `options.env.BICEP` to a string, asserting the invariant that
 * `ensureManagedBicep` always calls `run` with a computed BICEP path rather
 * than silently trusting an unchecked cast. */
function requireBicepEnvPath(options: SpawnRadOptions): string {
  const value = options.env?.BICEP;
  if (typeof value !== "string") {
    throw new Error("expected options.env.BICEP to be set to a string path");
  }
  return value;
}

function mockHttpsGet(
  responses: Record<string, FakeHttpResponse>,
  calls: string[],
  optionsCalls: https.RequestOptions[] = []
) {
  const implementation = (
    url: string | URL,
    options: https.RequestOptions,
    callback?: (res: IncomingMessage) => void
  ) => {
    const key = String(url);
    calls.push(key);
    optionsCalls.push(options);
    const response = responses[key];
    if (!response) throw new Error(`Unexpected URL: ${key}`);
    if (!callback) throw new Error("mockHttpsGet requires a callback");

    const req = new ClientRequest({
      host: "fixture.invalid",
      createConnection: () => new Socket()
    });
    if (response.requestError) {
      process.nextTick(() => req.emit("error", response.requestError));
      return req;
    }
    const resp = new IncomingMessage(new Socket());
    resp.statusCode = response.statusCode ?? 200;
    resp.headers = response.headers ?? {};
    process.nextTick(() => {
      callback(resp);
      if (response.body !== undefined) {
        resp.emit("data", Buffer.from(response.body));
      }
      if (response.responseError) {
        resp.emit("error", response.responseError);
        return;
      }
      resp.emit("end");
      req.destroy();
    });
    return req;
  };
  return vi.spyOn(https, "get").mockImplementation(implementation);
}

describe("managed rad platform paths", () => {
  it("keeps the suite's managed binaries inside the isolated test home", () => {
    expect(os.homedir()).toBe(isolatedHome.home);
    expect(MANAGED_RAD_PATH.startsWith(isolatedHome.home + path.sep)).toBe(
      true
    );
    expect(MANAGED_BICEP_PATH.startsWith(isolatedHome.home + path.sep)).toBe(
      true
    );
  });

  it("uses the platform executable suffix at the stable managed location", () => {
    expect(MANAGED_RAD_PATH).toBe(
      path.join(os.homedir(), ".radius", "ai-extensions", "bin", RAD)
    );
    expect(MANAGED_BICEP_PATH).toBe(
      path.join(os.homedir(), ".radius", "ai-extensions", "bin", BICEP)
    );
  });

  const releaseAssetCases: Array<
    [NodeJS.Platform, NodeJS.Architecture, string]
  > = [
    ["win32", "x64", "rad_windows_amd64.exe"],
    ["win32", "arm64", "rad_windows_amd64.exe"],
    ["darwin", "x64", "rad_darwin_amd64"],
    ["darwin", "arm64", "rad_darwin_arm64"],
    ["linux", "x64", "rad_linux_amd64"],
    ["linux", "arm64", "rad_linux_arm64"],
    ["linux", "arm", "rad_linux_arm"]
  ];
  it.each(releaseAssetCases)(
    "maps %s/%s to %s",
    (platform, architecture, expected) => {
      expect(releaseAsset(platform, architecture)).toBe(expected);
    }
  );

  it("rejects unsupported platform and architecture combinations", () => {
    expect(() => releaseAsset("freebsd", "x64")).toThrow(
      "Unsupported platform"
    );
    expect(() => releaseAsset("linux", "ia32")).toThrow("Unsupported platform");
    expect(() => releaseAsset("win32", "arm")).toThrow("Unsupported platform");
  });
});

describe("managed Bicep", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "managed-bicep-"));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("forces every managed rad environment to the extension-owned Bicep path", () => {
    expect(managedBicepEnv({ TOKEN: "secret", BICEP: "user-bicep" })).toEqual({
      TOKEN: "secret",
      BICEP: MANAGED_BICEP_PATH
    });
  });

  it("downloads Bicep once for concurrent callers and verifies the expected path", async () => {
    const bicepPath = path.join(tmp, "bin", BICEP);
    const calls: Array<{
      radPath: string;
      args: string[];
      options: SpawnRadOptions;
    }> = [];
    let releaseDownload: () => void = () => {
      throw new Error("download release callback was not initialized");
    };
    const downloadBlocked = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    const run = vi.fn(
      async (radPath: string, args: string[], options: SpawnRadOptions) => {
        calls.push({ radPath, args, options });
        expect(options.env?.BICEP).toMatch(
          new RegExp(
            `^${bicepPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.\\d+\\..+\\.download$`
          )
        );
        const bicepEnvPath = requireBicepEnvPath(options);
        expect(fs.existsSync(bicepEnvPath)).toBe(true);
        expect(fs.statSync(bicepEnvPath).size).toBe(0);
        expect(fs.existsSync(bicepPath)).toBe(false);
        await downloadBlocked;
        fs.writeFileSync(bicepEnvPath, "bicep");
      }
    );

    const first = ensureManagedBicep("managed-rad", { bicepPath, run });
    const second = ensureManagedBicep("managed-rad", { bicepPath, run });
    expect(run).toHaveBeenCalledTimes(1);
    releaseDownload();

    await expect(Promise.all([first, second])).resolves.toEqual([
      bicepPath,
      bicepPath
    ]);
    expect(calls[0]).toMatchObject({
      radPath: "managed-rad",
      args: ["bicep", "download"],
      options: {
        cwd: path.dirname(bicepPath),
        label: "rad bicep download"
      }
    });
    expect(fs.readFileSync(bicepPath, "utf8")).toBe("bicep");
    expect(fs.readdirSync(path.dirname(bicepPath))).toEqual([BICEP]);
  });

  it("rejects when rad reports success without creating the managed Bicep binary", async () => {
    const bicepPath = path.join(tmp, "bin", BICEP);
    await expect(
      ensureManagedBicep("managed-rad", {
        bicepPath,
        run: vi.fn().mockResolvedValue({})
      })
    ).rejects.toThrow(`without creating ${bicepPath}`);
    expect(fs.existsSync(bicepPath)).toBe(false);
    expect(fs.readdirSync(path.dirname(bicepPath))).toEqual([]);
  });

  it("skips the download when the managed Bicep binary already exists", async () => {
    const bicepPath = path.join(tmp, "bin", BICEP);
    fs.mkdirSync(path.dirname(bicepPath), { recursive: true });
    fs.writeFileSync(bicepPath, "bicep");
    if (process.platform !== "win32") fs.chmodSync(bicepPath, 0o755);
    const run = vi.fn();

    await expect(
      ensureManagedBicep("managed-rad", { bicepPath, run })
    ).resolves.toBe(bicepPath);
    expect(run).not.toHaveBeenCalled();
  });

  it("replaces a partial binary left behind with a stale download lock", async () => {
    const bicepPath = path.join(tmp, "bin", BICEP);
    const lockPath = `${bicepPath}.download.lock`;
    fs.mkdirSync(path.dirname(bicepPath), { recursive: true });
    fs.writeFileSync(bicepPath, "partial");
    fs.writeFileSync(lockPath, "abandoned");
    const stale = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(lockPath, stale, stale);
    const run = vi.fn(
      async (_radPath: string, _args: string[], options: SpawnRadOptions) => {
        expect(fs.readFileSync(bicepPath, "utf8")).toBe("partial");
        fs.writeFileSync(requireBicepEnvPath(options), "complete-bicep");
      }
    );

    await expect(
      ensureManagedBicep("managed-rad", { bicepPath, run })
    ).resolves.toBe(bicepPath);
    expect(run).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(bicepPath, "utf8")).toBe("complete-bicep");
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("takes over when another downloader releases its lock without a binary", async () => {
    const bicepPath = path.join(tmp, "bin", BICEP);
    const lockPath = `${bicepPath}.download.lock`;
    fs.mkdirSync(path.dirname(bicepPath), { recursive: true });
    fs.writeFileSync(lockPath, "peer");
    const run = vi.fn(
      async (_radPath: string, _args: string[], options: SpawnRadOptions) => {
        fs.writeFileSync(requireBicepEnvPath(options), "complete-bicep");
      }
    );
    setTimeout(() => fs.rmSync(lockPath, { force: true }), 20);

    await expect(
      ensureManagedBicep("managed-rad", { bicepPath, run })
    ).resolves.toBe(bicepPath);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("accepts the completed binary published by another downloader", async () => {
    const bicepPath = path.join(tmp, "bin", BICEP);
    const lockPath = `${bicepPath}.download.lock`;
    fs.mkdirSync(path.dirname(bicepPath), { recursive: true });
    fs.writeFileSync(lockPath, "peer");
    const run = vi.fn();
    setTimeout(() => {
      fs.writeFileSync(bicepPath, "complete-bicep");
      if (process.platform !== "win32") fs.chmodSync(bicepPath, 0o755);
      fs.rmSync(lockPath, { force: true });
    }, 20);

    await expect(
      ensureManagedBicep("managed-rad", { bicepPath, run })
    ).resolves.toBe(bicepPath);
    expect(run).not.toHaveBeenCalled();
    expect(fs.readFileSync(bicepPath, "utf8")).toBe("complete-bicep");
  });

  it("times out when another Bicep downloader never releases its lock", async () => {
    vi.useFakeTimers();
    const bicepPath = path.join(tmp, "bin", BICEP);
    const lockPath = `${bicepPath}.download.lock`;
    fs.mkdirSync(path.dirname(bicepPath), { recursive: true });
    fs.writeFileSync(lockPath, "peer");
    const run = vi.fn();

    try {
      const pending = ensureManagedBicep("managed-rad", { bicepPath, run });
      await vi.advanceTimersByTimeAsync(120000);
      await expect(pending).rejects.toThrow(
        `Timed out waiting for another process to create ${bicepPath}`
      );
      expect(run).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cleans its temporary file and lock when the downloader rejects a non-Error value", async () => {
    const bicepPath = path.join(tmp, "bin", BICEP);

    await expect(
      ensureManagedBicep("managed-rad", {
        bicepPath,
        run: async () => Promise.reject("download refused")
      })
    ).rejects.toBe("download refused");
    expect(
      fs
        .readdirSync(path.dirname(bicepPath))
        .filter((name) => name.includes(".download"))
    ).toEqual([]);
  });
});

describe("RADIUS_EXTENSION_REGISTRY", () => {
  it("names the legacy repository retaining released Radius Bicep extensions", () => {
    // This is what lets `rad app graph` resolve `extension radius` + `Radius.*`
    // types offline; a wrong value surfaces as BCP204 at compile time.
    expect(RADIUS_EXTENSION_REGISTRY).toBe("br:biceptypes.azurecr.io/radius");
  });

  it("carries no tag of its own so a reference is never built untagged", () => {
    expect(RADIUS_EXTENSION_REGISTRY.split("/").pop()).not.toContain(":");
  });
});

describe("RADIUS_BICEP_EXPERIMENTAL_FEATURES", () => {
  it("enables Bicep extensibility and OCI extension pulls", () => {
    expect(RADIUS_BICEP_EXPERIMENTAL_FEATURES).toEqual({
      extensibility: true,
      ociEnabled: true
    });
  });

  it("is frozen so a compile cannot mutate the shared defaults", () => {
    expect(Object.isFrozen(RADIUS_BICEP_EXPERIMENTAL_FEATURES)).toBe(true);
  });
});

describe("resolveRadiusExtensionRef", () => {
  it("derives the reference from the release of the binary that will run the compile", async () => {
    const readVersion = vi.fn().mockResolvedValue("v0.60.0-rc3");
    await expect(
      resolveRadiusExtensionRef({ radPath: "/bin/rad", readVersion })
    ).resolves.toBe("br:biceptypes.azurecr.io/radius:0.60.0-rc3");
    expect(readVersion).toHaveBeenCalledWith("/bin/rad");
  });

  it("returns null and logs when no rad binary can be located", async () => {
    const log = vi.fn();
    const readVersion = vi.fn();
    await expect(
      resolveRadiusExtensionRef({
        log,
        locateRadBinary: () => null,
        readVersion
      })
    ).resolves.toBeNull();
    expect(readVersion).not.toHaveBeenCalled();
    expect(log.mock.calls[0][0]).toContain("Could not locate a rad binary");
  });

  it("locates a binary itself when the caller does not supply one", async () => {
    await expect(
      resolveRadiusExtensionRef({
        locateRadBinary: () => "/located/rad",
        readVersion: async (binary) =>
          binary === "/located/rad" ? "v0.59.0" : null
      })
    ).resolves.toBe("br:biceptypes.azurecr.io/radius:0.59");
  });

  it("allows an executable RADIUS_RAD_BINARY edge override and warns that edge is mutable", async () => {
    const log = vi.fn();
    const previousBinary = process.env.RADIUS_RAD_BINARY;
    try {
      process.env.RADIUS_RAD_BINARY = process.execPath;
      await expect(
        resolveRadiusExtensionRef({
          log,
          radPath: process.execPath,
          readVersion: async () => "edge"
        })
      ).resolves.toBe("br:ghcr.io/radius-project/bicep-types-radius:edge");
      expect(log).toHaveBeenCalledWith(
        expect.stringMatching(/mutable.*:edge.*may not match.*binary/iu)
      );
    } finally {
      if (previousBinary === undefined) delete process.env.RADIUS_RAD_BINARY;
      else process.env.RADIUS_RAD_BINARY = previousBinary;
    }
  });

  const itPosix = process.platform === "win32" ? it.skip : it;
  itPosix(
    "rejects a non-executable RADIUS_RAD_BINARY edge override",
    async () => {
      const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), "rad-edge-override-")
      );
      const override = path.join(directory, "rad");
      const previousBinary = process.env.RADIUS_RAD_BINARY;
      try {
        fs.writeFileSync(override, "edge rad");
        fs.chmodSync(override, 0o644);
        process.env.RADIUS_RAD_BINARY = override;

        await expect(
          resolveRadiusExtensionRef({
            radPath: override,
            readVersion: async () => "edge"
          })
        ).rejects.toThrow(/RADIUS_RAD_BINARY/u);
      } finally {
        if (previousBinary === undefined) delete process.env.RADIUS_RAD_BINARY;
        else process.env.RADIUS_RAD_BINARY = previousBinary;
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }
  );

  it("rejects an edge override when RADIUS_RAD_BINARY and radPath name the same missing file", async () => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "rad-edge-missing-")
    );
    const missing = path.join(directory, RAD);
    const previousBinary = process.env.RADIUS_RAD_BINARY;
    try {
      process.env.RADIUS_RAD_BINARY = missing;
      await expect(
        resolveRadiusExtensionRef({
          radPath: missing,
          readVersion: async () => "edge"
        })
      ).rejects.toThrow(/edge.*RADIUS_RAD_BINARY/iu);
    } finally {
      if (previousBinary === undefined) delete process.env.RADIUS_RAD_BINARY;
      else process.env.RADIUS_RAD_BINARY = previousBinary;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects edge from a different binary while an executable RADIUS_RAD_BINARY override is set", async () => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "rad-edge-different-")
    );
    const selected = path.join(directory, RAD);
    const previousBinary = process.env.RADIUS_RAD_BINARY;
    try {
      fs.writeFileSync(selected, "");
      if (process.platform !== "win32") fs.chmodSync(selected, 0o755);
      process.env.RADIUS_RAD_BINARY = process.execPath;
      await expect(
        resolveRadiusExtensionRef({
          radPath: selected,
          readVersion: async () => "edge"
        })
      ).rejects.toThrow(/edge.*RADIUS_RAD_BINARY/iu);
    } finally {
      if (previousBinary === undefined) delete process.env.RADIUS_RAD_BINARY;
      else process.env.RADIUS_RAD_BINARY = previousBinary;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects a pull-request release with a useful diagnostic", async () => {
    const log = vi.fn();
    await expect(
      resolveRadiusExtensionRef({
        log,
        radPath: "/bin/rad",
        readVersion: async () => "pr-720"
      })
    ).rejects.toThrow(/pull-request.*no Radius Bicep types.*published/iu);
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(/pull-request.*no Radius Bicep types.*published/iu)
    );
  });

  it("returns null and reports an unsupported release", async () => {
    const log = vi.fn();
    await expect(
      resolveRadiusExtensionRef({
        log,
        radPath: "/bin/rad",
        readVersion: async () => "stable"
      })
    ).resolves.toBeNull();
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(
        /Unsupported Radius release "stable".*no Radius Bicep extension reference could be derived/iu
      )
    );
  });

  it("returns null when the selected binary has no release identity", async () => {
    const log = vi.fn();
    await expect(
      resolveRadiusExtensionRef({
        log,
        radPath: "/bin/rad",
        readVersion: async () => null
      })
    ).resolves.toBeNull();
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(
        /Could not determine the Radius release of \/bin\/rad.*no Radius Bicep extension reference could be derived/iu
      )
    );
  });

  it("propagates an injected release-reader failure", async () => {
    await expect(
      resolveRadiusExtensionRef({
        radPath: "/bin/rad",
        readVersion: async () => {
          throw new Error("release read failed");
        }
      })
    ).rejects.toThrow("release read failed");
  });

  it.each([
    [
      "a flat release",
      JSON.stringify({ release: "v0.60.0", version: "deadbee" }),
      "br:biceptypes.azurecr.io/radius:0.60"
    ],
    [
      "an enveloped release",
      JSON.stringify({
        cli: { release: "v0.60.0-rc3", version: "v0.60.0-rc1-1-gdeadbee" }
      }),
      "br:biceptypes.azurecr.io/radius:0.60.0-rc3"
    ]
  ])(
    "reads %s from rad output without falling back to version",
    async (_label, output, expected) => {
      const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), "rad-release-output-")
      );
      const previousDirectory = process.cwd();
      try {
        fs.writeFileSync(
          path.join(directory, "version"),
          `process.stdout.write(${JSON.stringify(output)});\n`
        );
        process.chdir(directory);
        await expect(
          resolveRadiusExtensionRef({ radPath: process.execPath })
        ).resolves.toBe(expected);
      } finally {
        process.chdir(previousDirectory);
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }
  );

  it.each([
    [
      "a stable channel with a usable version",
      JSON.stringify({ release: "stable", version: "v0.60.0" }),
      /Unsupported Radius release "stable".*no Radius Bicep extension reference could be derived/iu
    ],
    [
      "a missing release with a usable version",
      JSON.stringify({ version: "v0.60.0" }),
      /Could not determine the Radius release.*no Radius Bicep extension reference could be derived/iu
    ],
    [
      "non-object JSON",
      "[]",
      /Could not determine the Radius release.*no Radius Bicep extension reference could be derived/iu
    ],
    [
      "invalid JSON",
      "not-json",
      /Could not determine the Radius release.*no Radius Bicep extension reference could be derived/iu
    ]
  ])(
    "returns null for %s without falling back to version",
    async (_label, output, expected) => {
      const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), "rad-release-output-")
      );
      const previousDirectory = process.cwd();
      const log = vi.fn();
      try {
        fs.writeFileSync(
          path.join(directory, "version"),
          `process.stdout.write(${JSON.stringify(output)});\n`
        );
        process.chdir(directory);
        await expect(
          resolveRadiusExtensionRef({ log, radPath: process.execPath })
        ).resolves.toBeNull();
        expect(log).toHaveBeenCalledWith(expect.stringMatching(expected));
      } finally {
        process.chdir(previousDirectory);
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }
  );
});

describe("MODELED_APP_GRAPH_FLAGS", () => {
  it("requests icon metadata without switching to the deployed preview runner", () => {
    expect(MODELED_APP_GRAPH_FLAGS).toEqual(["--include-icons"]);
  });
});

describe("resolveExistingRadBinary", () => {
  let tmp: string;
  let savedBinaryEnv: string | undefined;
  let managed: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rad-resolve-"));
    savedBinaryEnv = process.env.RADIUS_RAD_BINARY;
    managed = path.join(tmp, "managed", RAD);
    delete process.env.RADIUS_RAD_BINARY;
  });

  afterEach(() => {
    if (savedBinaryEnv === undefined) delete process.env.RADIUS_RAD_BINARY;
    else process.env.RADIUS_RAD_BINARY = savedBinaryEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("returns RADIUS_RAD_BINARY when it points at an existing file", () => {
    const bin = path.join(tmp, "custom-rad");
    fs.writeFileSync(bin, "");
    process.env.RADIUS_RAD_BINARY = bin;
    expect(resolveExistingRadBinary(managed)).toBe(bin);
  });

  it("resolves a relative override before a graph changes its working directory", () => {
    const previousDirectory = process.cwd();
    const relative = path.join("custom-bin", RAD);
    const bin = path.join(tmp, relative);
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, "");
    try {
      process.chdir(tmp);
      process.env.RADIUS_RAD_BINARY = relative;
      expect(resolveExistingRadBinary(managed)).toBe(
        path.join(process.cwd(), relative)
      );
    } finally {
      process.chdir(previousDirectory);
    }
  });

  const itPosix = process.platform === "win32" ? it.skip : it;
  itPosix(
    "keeps a relative symlink override as configured instead of its target",
    () => {
      const previousDirectory = process.cwd();
      const relative = path.join("custom-bin", RAD);
      const target = path.join(tmp, "custom-bin", "rad-v0.61.0");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "");
      fs.symlinkSync(path.basename(target), path.join(tmp, relative));
      try {
        process.chdir(tmp);
        process.env.RADIUS_RAD_BINARY = relative;
        expect(resolveExistingRadBinary(managed)).toBe(
          path.join(process.cwd(), relative)
        );
      } finally {
        process.chdir(previousDirectory);
      }
    }
  );

  it("ignores a missing RADIUS_RAD_BINARY and falls through to the managed path", () => {
    fs.mkdirSync(path.dirname(managed), { recursive: true });
    fs.writeFileSync(managed, "");
    process.env.RADIUS_RAD_BINARY = path.join(tmp, "does-not-exist");
    expect(resolveExistingRadBinary(managed)).toBe(managed);
  });

  it("returns the stable managed binary when no override is set", () => {
    fs.mkdirSync(path.dirname(managed), { recursive: true });
    fs.writeFileSync(managed, "");
    expect(resolveExistingRadBinary(managed)).toBe(managed);
  });

  it("does not use rad from PATH", () => {
    const pathDir = path.join(tmp, "path-bin");
    fs.mkdirSync(pathDir);
    const onPath = path.join(pathDir, RAD);
    fs.writeFileSync(onPath, "");
    const savedPath = process.env.PATH;
    process.env.PATH = pathDir;
    try {
      expect(resolveExistingRadBinary(managed)).toBeNull();
    } finally {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
    }
  });

  it("prefers RADIUS_RAD_BINARY over the managed binary", () => {
    const envBin = path.join(tmp, "env-rad");
    fs.writeFileSync(envBin, "");
    fs.mkdirSync(path.dirname(managed), { recursive: true });
    fs.writeFileSync(managed, "");
    process.env.RADIUS_RAD_BINARY = envBin;
    expect(resolveExistingRadBinary(managed)).toBe(envBin);
  });

  it("does not treat a directory at the managed path as a usable binary", () => {
    fs.mkdirSync(managed, { recursive: true });
    expect(resolveExistingRadBinary(managed)).toBeNull();
  });
});

it("rejects a managed edge binary before honoring a repository extension or invoking graph", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rad-edge-managed-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  const preload = path.join(root, "fake-rad.cjs");
  const graphMarker = path.join(root, "graph-invoked");
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  const previousNodeOptions = process.env.NODE_OPTIONS;
  const previousRadBinary = process.env.RADIUS_RAD_BINARY;
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(workspace);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.RADIUS_RAD_BINARY;
    vi.resetModules();
    const mod = await import("./rad.js");
    const managedRadPath = mod.MANAGED_RAD_PATH;
    expect(managedRadPath).toBe(
      path.join(home, ".radius", "ai-extensions", "bin", RAD)
    );
    expect(mod.MANAGED_BICEP_PATH).toBe(
      path.join(home, ".radius", "ai-extensions", "bin", BICEP)
    );

    fs.writeFileSync(
      path.join(workspace, "bicepconfig.json"),
      JSON.stringify({
        experimentalFeaturesEnabled: { extensibility: true },
        extensions: {
          radius: "br:biceptypes.azurecr.io/radius:0.60"
        }
      })
    );
    fs.mkdirSync(path.dirname(managedRadPath), { recursive: true });
    fs.copyFileSync(process.execPath, managedRadPath);
    if (process.platform !== "win32") fs.chmodSync(managedRadPath, 0o755);
    fs.writeFileSync(
      preload,
      [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'require("node:module").runMain = () => {',
        '  if (path.basename(process.argv[1] || "") === "version") {',
        '    fs.writeSync(1, JSON.stringify({ release: "edge", version: "deadbee" }));',
        "    return;",
        "  }",
        `  fs.writeFileSync(${JSON.stringify(graphMarker)}, process.argv.join("\\n"));`,
        '  process.stderr.write("graph must not run");',
        "  process.exitCode = 3;",
        "};"
      ].join("\n")
    );
    const preloadOption = `--require="${preload.replaceAll("\\", "/")}"`;
    process.env.NODE_OPTIONS =
      previousNodeOptions ?
        `${previousNodeOptions} ${preloadOption}`
      : preloadOption;

    await expect(
      mod.buildGraphViaRad(
        "resource app 'Radius.Core/applications@2023-10-01-preview' = {}",
        ".radius/app.bicep",
        { radArtifactsDir: workspace }
      )
    ).rejects.toThrow(/edge.*RADIUS_RAD_BINARY/iu);
    expect(fs.existsSync(graphMarker)).toBe(false);
    expect(fs.statSync(managedRadPath).size).toBe(
      fs.statSync(process.execPath).size
    );
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previousNodeOptions;
    if (previousRadBinary === undefined) delete process.env.RADIUS_RAD_BINARY;
    else process.env.RADIUS_RAD_BINARY = previousRadBinary;
    vi.resetModules();
    fs.rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 50,
      retryDelay: 100
    });
  }
}, 10000);

describe("resolveRadForGraph", () => {
  const RELEASES_API = `https://api.github.com/repos/radius-project/radius/releases/tags/${RADIUS_RELEASE_TAG}`;
  const savedEnv: Record<string, string | undefined> = {};

  async function primeCachedRadViaEnsure(calls: string[]) {
    vi.resetModules();
    const mod = await import("./rad.js");
    const asset = mod.releaseAsset();
    const tag = RADIUS_RELEASE_TAG;
    const downloadUrl = `https://github.com/radius-project/radius/releases/download/${tag}/${asset}`;
    mockHttpsGet(
      {
        [RELEASES_API]: {
          body: JSON.stringify({
            tag_name: tag,
            assets: [{ name: asset, digest: "" }]
          })
        },
        [downloadUrl]: {
          body: "#!/usr/bin/env node\nprocess.stdout.write('{}');\n"
        }
      },
      calls
    );
    const resolved = await mod.resolveRadForGraph();
    return { mod, resolved };
  }

  beforeEach(() => {
    savedEnv.RADIUS_RAD_BINARY = process.env.RADIUS_RAD_BINARY;
    savedEnv.RADIUS_RAD_SKIP_VERSION_CHECK =
      process.env.RADIUS_RAD_SKIP_VERSION_CHECK;
    resetManagedBin();
    writeManagedBicepStub();
  });

  afterEach(() => {
    if (savedEnv.RADIUS_RAD_BINARY === undefined)
      delete process.env.RADIUS_RAD_BINARY;
    else process.env.RADIUS_RAD_BINARY = savedEnv.RADIUS_RAD_BINARY;
    if (savedEnv.RADIUS_RAD_SKIP_VERSION_CHECK === undefined)
      delete process.env.RADIUS_RAD_SKIP_VERSION_CHECK;
    else
      process.env.RADIUS_RAD_SKIP_VERSION_CHECK =
        savedEnv.RADIUS_RAD_SKIP_VERSION_CHECK;
    resetManagedBin();
    vi.restoreAllMocks();
  });

  it("uses an on-disk binary as-is when no cached path exists", async () => {
    vi.resetModules();
    const mod = await import("./rad.js");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rad-graph-existing-"));
    const override = path.join(tmp, RAD);
    fs.writeFileSync(override, "");
    process.env.RADIUS_RAD_BINARY = override;

    await expect(mod.resolveRadForGraph()).resolves.toBe(override);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("falls back to ensureRadBinary when no cached or on-disk binary exists", async () => {
    delete process.env.RADIUS_RAD_BINARY;
    const calls: string[] = [];
    const { resolved } = await primeCachedRadViaEnsure(calls);

    expect(resolved).toBe(MANAGED_RAD_PATH);
    expect(calls).toContain(RELEASES_API);
  });

  it("rejects a missing pinned release with HTTP 404 and can retry after it becomes available", async () => {
    delete process.env.RADIUS_RAD_BINARY;
    vi.resetModules();
    const mod = await import("./rad.js");
    const calls: string[] = [];
    const connect = vi
      .spyOn(Socket.prototype, "connect")
      .mockImplementation(() => {
        throw new Error("Unexpected network connection");
      });
    const get = mockHttpsGet(
      { [RELEASES_API]: { statusCode: 404, body: '{"message":"Not Found"}' } },
      calls
    );

    await expect(mod.ensureRadBinary()).rejects.toThrow(
      `GET ${RELEASES_API} failed: HTTP 404`
    );
    expect(calls).toEqual([RELEASES_API]);
    expect(fs.existsSync(MANAGED_RAD_PATH)).toBe(false);
    expect(fs.readdirSync(path.dirname(MANAGED_BICEP_PATH))).toEqual([BICEP]);

    get.mockRestore();
    const asset = mod.releaseAsset();
    const downloadUrl = `https://github.com/radius-project/radius/releases/download/${RADIUS_RELEASE_TAG}/${asset}`;
    mockHttpsGet(
      {
        [RELEASES_API]: {
          body: JSON.stringify({
            tag_name: RADIUS_RELEASE_TAG,
            assets: [{ name: asset, digest: "" }]
          })
        },
        [downloadUrl]: { body: "fixture rad binary" }
      },
      calls
    );

    await expect(mod.ensureRadBinary()).resolves.toBe(MANAGED_RAD_PATH);
    expect(calls).toEqual([RELEASES_API, RELEASES_API, downloadUrl]);
    expect(fs.readFileSync(MANAGED_RAD_PATH, "utf8")).toBe(
      "fixture rad binary"
    );
    expect(connect).not.toHaveBeenCalled();
  });

  it("prefers the cached ensure result over a later on-disk override", async () => {
    delete process.env.RADIUS_RAD_BINARY;
    const calls: string[] = [];
    const { mod, resolved: cached } = await primeCachedRadViaEnsure(calls);
    expect(cached).toBe(MANAGED_RAD_PATH);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rad-graph-override-"));
    const override = path.join(tmp, RAD);
    fs.writeFileSync(override, "");
    process.env.RADIUS_RAD_BINARY = override;

    await expect(mod.resolveRadForGraph()).resolves.toBe(cached);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // Forces the load-time-warm-up interleaving: a stale managed binary is on
  // disk, a fire-and-forget ensureRadBinary() (as extension.ts issues at load)
  // is reconciling it, and a graph build resolves in that window. The warm-up
  // publishes the upgrade by renaming it over the same managed path, so
  // resolving without waiting hands back a path whose contents change
  // underneath the caller. POSIX-only: the fake binaries are shebang scripts.
  const itPosix = process.platform === "win32" ? it.skip : it;
  itPosix(
    "waits for an in-flight warm-up so the release read is the release that runs",
    async () => {
      delete process.env.RADIUS_RAD_BINARY;
      delete process.env.RADIUS_RAD_SKIP_VERSION_CHECK;
      vi.resetModules();
      const mod = await import("./rad.js");

      const fakeRad = (version: string) =>
        `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ version: ${JSON.stringify(version)}, release: ${JSON.stringify(version)} }));\n`;

      // The stale binary the extension starts with.
      fs.mkdirSync(path.dirname(MANAGED_RAD_PATH), { recursive: true });
      fs.writeFileSync(MANAGED_RAD_PATH, fakeRad("v0.59.0"));
      fs.chmodSync(MANAGED_RAD_PATH, 0o755);

      const tag = RADIUS_RELEASE_TAG;
      const asset = mod.releaseAsset();
      const calls: string[] = [];
      mockHttpsGet(
        {
          [RELEASES_API]: {
            body: JSON.stringify({
              tag_name: tag,
              assets: [{ name: asset, digest: "" }]
            })
          },
          [`https://github.com/radius-project/radius/releases/download/${tag}/${asset}`]:
            { body: fakeRad(tag) }
        },
        calls
      );

      // Started but deliberately not awaited, exactly as the extension does.
      const warmUp = mod.ensureRadBinary();
      const resolved = await mod.resolveRadForGraph();
      const releaseRead = await mod.radBinaryRelease(resolved);
      await warmUp;
      const releaseThatRuns = await mod.radBinaryRelease(resolved);

      // Resolving mid-warm-up must not observe the superseded release: without
      // the wait this reads v0.59.0 and then executes the pinned release, pinning
      // bicepconfig to a different schema than the compile actually uses.
      expect(releaseRead).toBe(tag);
      expect(releaseThatRuns).toBe(releaseRead);
    }
  );
});

describe("resolveInstalledRadiusVersion", () => {
  const RELEASES_API = `https://api.github.com/repos/radius-project/radius/releases/tags/${RADIUS_RELEASE_TAG}`;
  const savedEnv: Record<string, string | undefined> = {};
  const fakeRad = (release: string) =>
    `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ version: ${JSON.stringify(release)}, release: ${JSON.stringify(release)} }));\n`;

  beforeEach(() => {
    savedEnv.RADIUS_RAD_BINARY = process.env.RADIUS_RAD_BINARY;
    savedEnv.RADIUS_RAD_SKIP_VERSION_CHECK =
      process.env.RADIUS_RAD_SKIP_VERSION_CHECK;
    delete process.env.RADIUS_RAD_BINARY;
    delete process.env.RADIUS_RAD_SKIP_VERSION_CHECK;
    resetManagedBin();
    writeManagedBicepStub();
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetManagedBin();
    vi.restoreAllMocks();
  });

  const itPosix = process.platform === "win32" ? it.skip : it;
  const itWindows = process.platform === "win32" ? it : it.skip;

  itWindows(
    "reads the pinned release through the Windows executable boundary",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "rad-version-win-"));
      const preload = path.join(root, "fake-version.cjs");
      const previousNodeOptions = process.env.NODE_OPTIONS;
      try {
        fs.writeFileSync(
          preload,
          [
            'require("node:module").runMain = () => {',
            `  process.stdout.write(JSON.stringify({ release: ${JSON.stringify(RADIUS_RELEASE_TAG)} }));`,
            "};"
          ].join("\n")
        );
        const preloadOption = `--require="${preload.replaceAll("\\", "/")}"`;
        process.env.NODE_OPTIONS =
          previousNodeOptions ?
            `${previousNodeOptions} ${preloadOption}`
          : preloadOption;
        process.env.RADIUS_RAD_BINARY = process.execPath;
        process.env.RADIUS_RAD_SKIP_VERSION_CHECK = "1";
        vi.resetModules();
        const mod = await import("./rad.js");

        await expect(mod.resolveInstalledRadiusVersion()).resolves.toBe(
          radiusVersionFromExtensionRef(
            radiusExtensionRefForRelease(RADIUS_RELEASE_TAG)
          )
        );
      } finally {
        if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = previousNodeOptions;
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  );

  // The interleaving the extension produces: the session is attached, a graph
  // opens, and only then does the load-time warm-up start. The canvas keeps
  // this answer for the whole load, so reading the stale binary on disk here
  // would hide the upgrade until the next restart. POSIX-only: the fake
  // binaries are shebang scripts.
  itPosix(
    "reads the pinned release when the read starts before the load-time warm-up",
    async () => {
      vi.resetModules();
      const mod = await import("./rad.js");
      fs.mkdirSync(path.dirname(MANAGED_RAD_PATH), { recursive: true });
      fs.writeFileSync(MANAGED_RAD_PATH, fakeRad("v0.59.0"));
      fs.chmodSync(MANAGED_RAD_PATH, 0o755);
      const asset = mod.releaseAsset();
      mockHttpsGet(
        {
          [RELEASES_API]: {
            body: JSON.stringify({
              tag_name: RADIUS_RELEASE_TAG,
              assets: [{ name: asset, digest: "" }]
            })
          },
          [`https://github.com/radius-project/radius/releases/download/${RADIUS_RELEASE_TAG}/${asset}`]:
            { body: fakeRad(RADIUS_RELEASE_TAG) }
        },
        []
      );

      const version = await mod.resolveInstalledRadiusVersion();

      expect(version).not.toBe("0.59");
      expect(version).toBe(
        radiusVersionFromExtensionRef(
          radiusExtensionRefForRelease(RADIUS_RELEASE_TAG)
        )
      );
    }
  );

  // Every plugin process on the machine shares the managed binary, and another
  // session's load-time update replaces it with an atomic rename. The next
  // read has to report the binary now on disk, which is the one graph builds
  // compile with. POSIX-only: the fake binaries are shebang scripts.
  itPosix(
    "reports the binary another session put in place after an earlier read",
    async () => {
      vi.resetModules();
      const mod = await import("./rad.js");
      fs.mkdirSync(path.dirname(MANAGED_RAD_PATH), { recursive: true });
      fs.writeFileSync(MANAGED_RAD_PATH, fakeRad(RADIUS_RELEASE_TAG));
      fs.chmodSync(MANAGED_RAD_PATH, 0o755);
      const pinned = radiusVersionFromExtensionRef(
        radiusExtensionRefForRelease(RADIUS_RELEASE_TAG)
      );
      await expect(mod.resolveInstalledRadiusVersion()).resolves.toBe(pinned);

      const replacement = `${MANAGED_RAD_PATH}.other-session`;
      fs.writeFileSync(replacement, fakeRad("v9.1.0"));
      fs.chmodSync(replacement, 0o755);
      fs.renameSync(replacement, MANAGED_RAD_PATH);

      await expect(mod.resolveInstalledRadiusVersion()).resolves.toBe("9.1");
    }
  );

  itPosix(
    "rejects a pull-request build rather than reporting a version",
    async () => {
      vi.resetModules();
      const mod = await import("./rad.js");
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rad-version-pr-"));
      const override = path.join(tmp, RAD);
      fs.writeFileSync(override, fakeRad("pr-1234"));
      fs.chmodSync(override, 0o755);
      process.env.RADIUS_RAD_BINARY = override;
      process.env.RADIUS_RAD_SKIP_VERSION_CHECK = "1";

      try {
        await expect(mod.resolveInstalledRadiusVersion()).rejects.toThrow(
          /pull-request build/u
        );
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  );
});

describe("buildGraphViaRad", () => {
  it("returns an empty array for empty content without invoking rad", async () => {
    // Short-circuits before any spawn/download, so this is safe to run offline.
    expect(await buildGraphViaRad("")).toEqual([]);
  });

  describe("unsupported release repository pin precedence", () => {
    let root: string;
    let home: string;
    let workspace: string;
    let preload: string;
    let releaseMarker: string;
    let graphMarker: string;
    let capturedConfig: string;
    let savedGraph: string;
    let previousHome: string | undefined;
    let previousUserProfile: string | undefined;
    let previousBinary: string | undefined;
    let previousNodeOptions: string | undefined;
    let previousTmpdir: string | undefined;
    let mod: typeof import("./rad.js");

    beforeEach(async () => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), "rad-unsupported-graph-"));
      home = path.join(root, "home");
      workspace = path.join(root, "workspace");
      preload = path.join(root, "fake-rad.cjs");
      releaseMarker = path.join(root, "release-read");
      graphMarker = path.join(root, "graph-invoked");
      capturedConfig = path.join(root, "effective-bicepconfig.json");
      savedGraph = path.join(root, "saved-graph.json");
      previousHome = process.env.HOME;
      previousUserProfile = process.env.USERPROFILE;
      previousBinary = process.env.RADIUS_RAD_BINARY;
      previousNodeOptions = process.env.NODE_OPTIONS;
      previousTmpdir = process.env.TMPDIR;
      fs.mkdirSync(home);
      fs.mkdirSync(workspace);
      fs.writeFileSync(
        preload,
        [
          'const fs = require("node:fs");',
          'const path = require("node:path");',
          'require("node:module").runMain = () => {',
          '  if (path.basename(process.argv[1] || "") === "version") {',
          `    fs.writeFileSync(${JSON.stringify(releaseMarker)}, "");`,
          '    fs.writeSync(1, JSON.stringify({ release: "stable", version: "v0.60.0" }));',
          "    return;",
          "  }",
          '  const bicepFile = process.argv.find((arg) => arg.endsWith(".bicep"));',
          '  if (!bicepFile) throw new Error("missing bicep path");',
          `  fs.writeFileSync(${JSON.stringify(graphMarker)}, process.argv.join("\\n"));`,
          `  fs.writeFileSync(${JSON.stringify(capturedConfig)}, fs.readFileSync(path.join(path.dirname(bicepFile), "bicepconfig.json"), "utf8"));`,
          '  fs.writeFileSync("app-graph.json", JSON.stringify({ resources: [] }));',
          "};"
        ].join("\n")
      );
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      process.env.RADIUS_RAD_BINARY = process.execPath;
      const preloadOption = `--require="${preload.replaceAll("\\", "/")}"`;
      process.env.NODE_OPTIONS =
        previousNodeOptions ?
          `${previousNodeOptions} ${preloadOption}`
        : preloadOption;
      process.env.TMPDIR = root;
      vi.resetModules();
      mod = await import("./rad.js");
      writeManagedBicepStub(mod.MANAGED_BICEP_PATH);
    });

    afterEach(() => {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      if (previousBinary === undefined) delete process.env.RADIUS_RAD_BINARY;
      else process.env.RADIUS_RAD_BINARY = previousBinary;
      if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previousNodeOptions;
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
      vi.resetModules();
      fs.rmSync(root, { recursive: true, force: true });
    });

    it("honors the repository pin and passes it through the graph process boundary", async () => {
      const pinned = "br:biceptypes.azurecr.io/radius:0.48";
      fs.writeFileSync(
        path.join(workspace, "bicepconfig.json"),
        JSON.stringify({
          experimentalFeaturesEnabled: { extensibility: true },
          extensions: { radius: pinned }
        })
      );
      const log = vi.fn();
      await expect(
        mod.buildGraphViaRad(
          "resource app 'Radius.Core/applications@2023-10-01-preview' = {}",
          ".radius/app.bicep",
          {
            log,
            radArtifactsDir: workspace,
            cleanupRadArtifactsDir: true,
            saveGraphJsonTo: savedGraph
          }
        )
      ).resolves.toEqual([]);
      const effectiveConfig: BicepCompileConfig = JSON.parse(
        fs.readFileSync(capturedConfig, "utf8")
      );
      expect(effectiveConfig.extensions.radius).toBe(pinned);
      expect(fs.existsSync(releaseMarker)).toBe(true);
      expect(fs.readFileSync(graphMarker, "utf8")).toContain("app\ngraph");
      expect(fs.existsSync(savedGraph)).toBe(true);
      expect(fs.existsSync(workspace)).toBe(false);
      expect(log).toHaveBeenCalledWith(
        expect.stringMatching(/Unsupported Radius release "stable"/iu)
      );
      expect(log).toHaveBeenCalledWith(
        `Compiling with radius extension: ${pinned}`
      );
    });

    it("fails without a repository pin and does not invoke graph", async () => {
      const log = vi.fn();
      await expect(
        mod.buildGraphViaRad(
          "resource app 'Radius.Core/applications@2023-10-01-preview' = {}",
          ".radius/app.bicep",
          {
            log,
            radArtifactsDir: workspace,
            cleanupRadArtifactsDir: true,
            saveGraphJsonTo: savedGraph
          }
        )
      ).rejects.toThrow(
        /Cannot determine which Radius Bicep extension to compile with.*Pin it/iu
      );
      expect(log).toHaveBeenCalledWith(
        expect.stringMatching(/Unsupported Radius release "stable"/iu)
      );
      expect(fs.existsSync(releaseMarker)).toBe(true);
      expect(fs.existsSync(graphMarker)).toBe(false);
      expect(fs.existsSync(capturedConfig)).toBe(false);
      expect(fs.existsSync(savedGraph)).toBe(false);
      expect(fs.existsSync(workspace)).toBe(false);
    });
  });

  it("rejects a pull-request rad before honoring a pinned extension or invoking graph", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rad-pr-graph-"));
    const workspace = path.join(root, "workspace");
    const preload = path.join(root, "fake-rad.cjs");
    const graphMarker = path.join(root, "graph-invoked");
    const previousBinary = process.env.RADIUS_RAD_BINARY;
    const previousNodeOptions = process.env.NODE_OPTIONS;
    const preloadOption = `--require="${preload.replaceAll("\\", "/")}"`;
    try {
      fs.mkdirSync(workspace);
      fs.writeFileSync(
        path.join(workspace, "bicepconfig.json"),
        JSON.stringify({
          experimentalFeaturesEnabled: { extensibility: true },
          extensions: {
            radius: "br:biceptypes.azurecr.io/radius:0.60"
          }
        })
      );
      fs.writeFileSync(
        preload,
        [
          'const fs = require("node:fs");',
          'const path = require("node:path");',
          'require("node:module").runMain = () => {',
          '  if (path.basename(process.argv[1] || "") === "version") {',
          '    fs.writeSync(1, JSON.stringify({ release: "pr-720", version: "v0.60.0" }));',
          "    return;",
          "  }",
          `  fs.writeFileSync(${JSON.stringify(graphMarker)}, process.argv.join("\\n"));`,
          "};"
        ].join("\n")
      );
      process.env.RADIUS_RAD_BINARY = process.execPath;
      process.env.NODE_OPTIONS =
        previousNodeOptions ?
          `${previousNodeOptions} ${preloadOption}`
        : preloadOption;

      await expect(
        buildGraphViaRad(
          "resource app 'Radius.Core/applications@2023-10-01-preview' = {}",
          ".radius/app.bicep",
          { radArtifactsDir: workspace }
        )
      ).rejects.toThrow(/pull-request.*no Radius Bicep types.*published/iu);
      expect(fs.existsSync(graphMarker)).toBe(false);
    } finally {
      if (previousBinary === undefined) delete process.env.RADIUS_RAD_BINARY;
      else process.env.RADIUS_RAD_BINARY = previousBinary;
      if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previousNodeOptions;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// A failing compile drives the real `rad` binary via RADIUS_RAD_BINARY, so the
// fake `rad` is an executable node shebang script; that only works on POSIX.
const describePosixBuildFailure =
  process.platform === "win32" ? describe.skip : describe;
describePosixBuildFailure(
  "buildGraphViaRad failure surfaces the selected extension",
  () => {
    let ws: string;
    let bin: string;
    let prevBinary: string | undefined;
    beforeEach(() => {
      ws = fs.mkdtempSync(path.join(os.tmpdir(), "rad-fail-ws-"));
      const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "rad-fail-bin-"));
      bin = path.join(binDir, "rad");
      // Emulate rad rejecting the compile (e.g. BCP204) with a non-zero exit.
      fs.writeFileSync(
        bin,
        [
          "#!/usr/bin/env node",
          'if (process.argv[2] === "version") {',
          '  process.stdout.write(JSON.stringify({ release: "v0.48.0" }));',
          "} else {",
          '  process.stdout.write("BCP204: Extension not recognized");',
          "  process.exitCode = 1;",
          "}",
          ""
        ].join("\n"),
        "utf8"
      );
      fs.chmodSync(bin, 0o755);
      prevBinary = process.env.RADIUS_RAD_BINARY;
      process.env.RADIUS_RAD_BINARY = bin;
    });
    afterEach(() => {
      if (prevBinary === undefined) delete process.env.RADIUS_RAD_BINARY;
      else process.env.RADIUS_RAD_BINARY = prevBinary;
      try {
        fs.rmSync(ws, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
      try {
        fs.rmSync(path.dirname(bin), { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    });

    it("appends the repository's pinned radius extension to the thrown error even with the default logger", async () => {
      fs.writeFileSync(
        path.join(ws, "bicepconfig.json"),
        JSON.stringify({
          experimentalFeaturesEnabled: { extensibility: true },
          extensions: {
            radius: "br:biceptypes.azurecr.io/radius:0.48"
          }
        })
      );
      // No `log` is passed, so the default no-op is used: the extension must still
      // reach the caller through the thrown error (issue #173).
      await expect(
        buildGraphViaRad(
          "resource app 'Radius.Core/applications@2023-10-01-preview' = {}",
          ".radius/app.bicep",
          { radArtifactsDir: ws }
        )
      ).rejects.toThrow(
        /Compiled with radius extension: br:biceptypes\.azurecr\.io\/radius:0\.48/
      );
    }, 20000);
  }
);

describe("runRadAppGraph artifact completion", () => {
  let binDir: string;
  let bin: string;
  let prevNodeOptions: string | undefined;
  let prevScenario: string | undefined;
  let prevGraph: string | undefined;
  let prevBinary: string | undefined;

  beforeEach(() => {
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), "rad-graph-bin-"));
    bin = process.execPath;
    const preload = path.join(binDir, "fake-rad.cjs");
    fs.writeFileSync(
      preload,
      [
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        'fs.writeFileSync("app", "");',
        'if (process.argv[1]?.endsWith("app")) {',
        '  if (process.env.FAKE_RAD_SCENARIO === "hang") {',
        "    setInterval(() => {}, 5000);",
        "    return;",
        "  }",
        '  if (process.env.FAKE_RAD_SCENARIO === "output-failure") {',
        '    process.stdout.write("BCP204 from stdout");',
        '    process.stderr.write("fatal stderr");',
        "    process.exit(9);",
        "    return;",
        "  }",
        '  if (process.env.FAKE_RAD_SCENARIO === "success-no-descendant") {',
        '    fs.writeFileSync("app-graph.json", process.env.FAKE_RAD_GRAPH || JSON.stringify({ resources: [] }));',
        "    process.exit(0);",
        "    return;",
        "  }",
        '  fs.writeFileSync("app-graph.json", "{");',
        "  setTimeout(() => {",
        '    fs.writeFileSync("app-graph.json", process.env.FAKE_RAD_GRAPH || JSON.stringify({ resources: [] }));',
        '    if (process.env.FAKE_RAD_SCENARIO === "failure") {',
        '      process.stderr.write("late graph diagnostic");',
        "      process.exit(3);",
        "    }",
        '    const childOptions = process.env.FAKE_RAD_SCENARIO === "grace" ? { stdio: "inherit", env: { ...process.env, NODE_OPTIONS: "" } } : { stdio: "inherit" };',
        '    spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], childOptions);',
        "    process.exit(0);",
        "  }, 300);",
        "}",
        ""
      ].join("\n"),
      "utf8"
    );
    prevNodeOptions = process.env.NODE_OPTIONS;
    const preloadOption = `--require="${preload.replaceAll("\\", "/")}"`;
    process.env.NODE_OPTIONS =
      prevNodeOptions ? `${prevNodeOptions} ${preloadOption}` : preloadOption;
    prevScenario = process.env.FAKE_RAD_SCENARIO;
    delete process.env.FAKE_RAD_SCENARIO;
    prevGraph = process.env.FAKE_RAD_GRAPH;
    delete process.env.FAKE_RAD_GRAPH;
    writeManagedBicepStub();
    prevBinary = process.env.RADIUS_RAD_BINARY;
    process.env.RADIUS_RAD_BINARY = bin;
  });

  afterEach(() => {
    if (prevBinary === undefined) delete process.env.RADIUS_RAD_BINARY;
    else process.env.RADIUS_RAD_BINARY = prevBinary;
    if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prevNodeOptions;
    if (prevScenario === undefined) delete process.env.FAKE_RAD_SCENARIO;
    else process.env.FAKE_RAD_SCENARIO = prevScenario;
    if (prevGraph === undefined) delete process.env.FAKE_RAD_GRAPH;
    else process.env.FAKE_RAD_GRAPH = prevGraph;
    fs.rmSync(binDir, { recursive: true, force: true });
    resetManagedBin();
  });

  it("accepts a valid graph after a successful exit without waiting for a lingering pipe", async () => {
    const bicepFile = path.join(binDir, "app.bicep");
    fs.writeFileSync(
      bicepFile,
      "resource app 'Radius.Core/applications@2023-10-01-preview' = {}"
    );
    await expect(
      runRadAppGraph(bicepFile, {
        radPath: bin,
        timeout: 4000,
        processPlatform: "win32",
        artifactPollIntervalMs: 10,
        exitCloseGraceMs: 60_000
      })
    ).resolves.toEqual({
      resources: []
    });
  }, 10000);

  it.skipIf(process.platform === "win32")(
    "upgrades an existing 0.42.1 compiler before running a GHCR graph",
    async () => {
      const app = path.join(binDir, "app.bicep");
      const rad = path.join(binDir, "rad");
      fs.writeFileSync(app, "extension radius");
      fs.writeFileSync(
        path.join(binDir, "bicepconfig.json"),
        JSON.stringify({
          extensions: {
            radius: "br:ghcr.io/radius-project/bicep-types-radius:edge"
          }
        })
      );
      fs.writeFileSync(
        MANAGED_BICEP_PATH,
        "#!/bin/sh\necho 'Bicep CLI version 0.42.1 (old)'\n"
      );
      fs.writeFileSync(
        rad,
        `#!/bin/sh
set -eu
case "$1 $2" in
  'bicep download')
    test -f "${MANAGED_BICEP_PATH}.download.lock"
    printf '%s\\n' '#!/bin/sh' 'echo "Bicep CLI version 0.46.1 (new)"' > "$BICEP" ;;
  'app graph')
    test "$("$BICEP" --version)" = 'Bicep CLI version 0.46.1 (new)'
    echo '{"resources":[]}' > app-graph.json ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o755 }
      );
      await expect(runRadAppGraph(app, { radPath: rad })).resolves.toEqual({
        resources: []
      });
    }
  );

  it("preserves a non-zero exit and diagnostics written after a valid artifact", async () => {
    process.env.FAKE_RAD_SCENARIO = "failure";
    const bicepFile = path.join(binDir, "app.bicep");
    fs.writeFileSync(
      bicepFile,
      "resource app 'Radius.Core/applications@2023-10-01-preview' = {}"
    );
    await expect(
      runRadAppGraph(bicepFile, { radPath: bin })
    ).rejects.toMatchObject({
      message: expect.stringContaining("late graph diagnostic"),
      cause: expect.objectContaining({
        message: expect.stringContaining("rad exited with code 3"),
        stderr: "late graph diagnostic"
      })
    });
  }, 10000);

  it("persists and returns only safety-projected graph metadata", async () => {
    const sentinel = "fixture-plaintext-value";
    const iconHash =
      "1e8500bafa3c1523488304fe478d570e4f518b8347f42a0796abd560fa08c7e5";
    const icon =
      '<svg viewBox="0 0 8 8" fill="none" xmlns="http://www.w3.org/2000/svg"><mask id="resource-icon" maskUnits="userSpaceOnUse" x="0" y="0" width="8" height="8"><path d="M1 1h6v6H1z" fill="white"/></mask><rect x="0" y="0" width="8" height="8" fill="currentColor" mask="url(#resource-icon)"/></svg>';
    const unreferencedIconHash = "f".repeat(64);
    process.env.FAKE_RAD_GRAPH = JSON.stringify({
      resources: [
        {
          id: "container",
          name: "container",
          type: "Radius.Compute/containers",
          diffHash: `sha256:${"a".repeat(64)}`,
          iconHash,
          properties: {
            codeReference: "src/index.ts#L1",
            token: sentinel
          },
          connections: [
            {
              id: "database",
              direction: "Outbound",
              kind: "Connection",
              properties: { password: sentinel }
            }
          ],
          outputResources: [
            {
              id: "provider/output",
              type: "Provider/type",
              properties: { password: sentinel }
            }
          ]
        }
      ],
      icons: {
        [iconHash]: icon,
        [unreferencedIconHash]: sentinel,
        "not-a-hash": sentinel,
        __proto__: sentinel
      }
    });
    const bicepFile = path.join(binDir, "app.bicep");
    const saved = path.join(binDir, ".radius", "app-graph.json");
    fs.writeFileSync(bicepFile, "resource app {}");

    const result = await runRadAppGraph(bicepFile, {
      radPath: bin,
      saveGraphJsonTo: saved
    });

    const serialized = JSON.stringify(result);
    const persisted = fs.readFileSync(saved, "utf8");
    expect(serialized).not.toContain(sentinel);
    expect(persisted).not.toContain(sentinel);
    expect(result).toMatchObject({
      resources: [
        {
          properties: { codeReference: "src/index.ts#L1" },
          iconHash,
          connections: [
            {
              id: "database",
              direction: "Outbound",
              kind: "Connection"
            }
          ],
          outputResources: [{ id: "provider/output", type: "Provider/type" }]
        }
      ],
      icons: { [iconHash]: icon }
    });
    if (
      !result ||
      typeof result !== "object" ||
      !("icons" in result) ||
      !result.icons ||
      typeof result.icons !== "object"
    ) {
      throw new Error("projected graph did not retain its referenced icon map");
    }
    expect(Object.getPrototypeOf(result.icons)).toBeNull();
  }, 10000);

  it("refuses graph-visible Secret data before saving the workspace artifact", async () => {
    const sentinel = "fixture-plaintext-value";
    process.env.FAKE_RAD_GRAPH = JSON.stringify({
      resources: [
        {
          id: "secret",
          name: "app-secret",
          type: "Radius.Security/secrets",
          properties: { data: { password: sentinel } }
        }
      ]
    });
    const bicepFile = path.join(binDir, "app.bicep");
    const saved = path.join(binDir, ".radius", "app-graph.json");
    fs.writeFileSync(bicepFile, "resource app {}");
    fs.mkdirSync(path.dirname(saved), { recursive: true });
    fs.writeFileSync(saved, sentinel);

    const failure = await runRadAppGraph(bicepFile, {
      radPath: bin,
      saveGraphJsonTo: saved
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).not.toContain(sentinel);
    expect(fs.existsSync(saved)).toBe(false);
  }, 10000);

  it("fails before graph generation when an existing artifact cannot be removed", async () => {
    const bicepFile = path.join(binDir, "app.bicep");
    const saved = path.join(binDir, ".radius", "app-graph.json");
    fs.writeFileSync(bicepFile, "resource app {}");
    fs.mkdirSync(saved, { recursive: true });

    await expect(
      runRadAppGraph(bicepFile, {
        radPath: bin,
        saveGraphJsonTo: saved
      })
    ).rejects.toThrow(
      "Cannot safely replace the existing application graph artifact."
    );
  }, 10000);

  it("does not expose malformed graph content through the parse failure", async () => {
    const sentinel = "fixture-plaintext-value";
    process.env.FAKE_RAD_SCENARIO = "success-no-descendant";
    process.env.FAKE_RAD_GRAPH = `{"password":${sentinel}`;
    const bicepFile = path.join(binDir, "app.bicep");
    const saved = path.join(binDir, ".radius", "app-graph.json");
    fs.writeFileSync(bicepFile, "resource app {}");

    const failure = await runRadAppGraph(bicepFile, {
      radPath: bin,
      timeout: 4000,
      saveGraphJsonTo: saved
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain(
      "rad app graph produced invalid graph JSON"
    );
    expect((failure as Error).message).not.toContain(sentinel);
    expect(fs.existsSync(saved)).toBe(false);
  }, 10000);

  it("reports a spawn failure and removes the temporary graph directory", async () => {
    const bicepFile = path.join(binDir, "app.bicep");
    const missing = path.join(binDir, "missing-rad.exe");
    fs.writeFileSync(bicepFile, "resource app {}");
    const removed: string[] = [];
    const originalRmSync = fs.rmSync;
    const rmSpy = vi
      .spyOn(fs, "rmSync")
      .mockImplementation((target, options) => {
        if (
          typeof target === "string" &&
          path.basename(target).startsWith("rad-graph-")
        ) {
          removed.push(target);
        }
        return originalRmSync(target, options);
      });

    try {
      await expect(
        runRadAppGraph(bicepFile, { radPath: missing, timeout: 1000 })
      ).rejects.toThrow(/rad app graph failed/iu);
      expect(removed).toHaveLength(1);
      expect(fs.existsSync(removed[0])).toBe(false);
    } finally {
      rmSpy.mockRestore();
    }
  });

  it("times out a non-responsive graph process and cleans its workspace", async () => {
    process.env.FAKE_RAD_SCENARIO = "hang";
    const bicepFile = path.join(binDir, "app.bicep");
    fs.writeFileSync(bicepFile, "resource app {}");

    await expect(
      runRadAppGraph(bicepFile, {
        radPath: bin,
        timeout: 100,
        processPlatform: process.platform
      })
    ).rejects.toMatchObject({
      message: expect.stringContaining("timed out after 100ms"),
      cause: expect.objectContaining({
        message: expect.stringContaining("timed out after 100ms")
      })
    });
  }, 10000);

  it("preserves both streams while preferring stderr in a failed graph diagnostic", async () => {
    process.env.FAKE_RAD_SCENARIO = "output-failure";
    const bicepFile = path.join(binDir, "app.bicep");
    fs.writeFileSync(bicepFile, "resource app {}");

    const failure = await runRadAppGraph(bicepFile, {
      radPath: bin
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("fatal stderr");
    expect((failure as Error).cause).toMatchObject({
      stdout: "BCP204 from stdout",
      stderr: "fatal stderr"
    });
  });

  it("warns and ignores a relative artifact destination after a successful graph", async () => {
    process.env.FAKE_RAD_SCENARIO = "success-no-descendant";
    const bicepFile = path.join(binDir, "app.bicep");
    fs.writeFileSync(bicepFile, "resource app {}");
    const log = vi.fn();

    await expect(
      runRadAppGraph(bicepFile, {
        radPath: bin,
        saveGraphJsonTo: path.join(".radius", "app-graph.json"),
        log
      })
    ).resolves.toEqual({ resources: [] });
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(
        "saveGraphJsonTo must be an absolute path; ignoring"
      )
    );
  });

  it("uses the bounded post-exit grace when inherited stdio delays close", async () => {
    process.env.FAKE_RAD_SCENARIO = "grace";
    const bicepFile = path.join(binDir, "app.bicep");
    fs.writeFileSync(bicepFile, "resource app {}");

    await expect(
      runRadAppGraph(bicepFile, {
        radPath: bin,
        processPlatform: "linux",
        exitCloseGraceMs: 20,
        timeout: 4000
      })
    ).resolves.toEqual({ resources: [] });
  }, 10000);
});

describe("writeBicepCompileConfig", () => {
  let dir: string;
  let ws: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "rad-cfg-"));
    ws = fs.mkdtempSync(path.join(os.tmpdir(), "rad-ws-"));
  });
  afterEach(() => {
    for (const d of [dir, ws]) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    }
  });

  function readConfig(): BicepCompileConfig {
    return JSON.parse(
      fs.readFileSync(path.join(dir, "bicepconfig.json"), "utf8")
    );
  }

  // The reference resolveRadiusExtensionRef derives from the installed binary.
  const DERIVED = "br:biceptypes.azurecr.io/radius:0.60";

  it("writes the derived Radius extension when no workspace artifacts dir is given", () => {
    const returned = writeBicepCompileConfig(dir, "", undefined, DERIVED);
    const cfg = readConfig();
    expect(cfg.extensions.radius).toBe(DERIVED);
    expect(Object.keys(cfg.extensions)).toEqual(["radius"]);
    expect(cfg.experimentalFeaturesEnabled.extensibility).toBe(true);
    expect(cfg.experimentalFeaturesEnabled.ociEnabled).toBe(true);
    // The effective config is returned so callers can report the selected
    // extension even with the default no-op logger.
    expect(returned.extensions.radius).toBe(DERIVED);
  });

  it("returns the effective config carrying the repository's pinned radius extension", () => {
    fs.writeFileSync(
      path.join(ws, "bicepconfig.json"),
      JSON.stringify({
        experimentalFeaturesEnabled: { extensibility: true },
        extensions: {
          radius: "br:ghcr.io/radius-project/bicep-types-radius:0.48"
        }
      })
    );
    const returned = writeBicepCompileConfig(dir, ws);
    expect(returned.extensions.radius).toBe(
      "br:ghcr.io/radius-project/bicep-types-radius:0.48"
    );
  });

  it("merges workspace extension aliases and copies the local custom-types artifact", () => {
    // A generated app declares `extension customTypes` -> ./custom-types.tgz, so
    // the alias must be merged and the tgz copied next to bicepconfig.json in the
    // temp compile dir, otherwise `rad app graph` cannot resolve the extension.
    fs.writeFileSync(
      path.join(ws, "bicepconfig.json"),
      JSON.stringify({
        experimentalFeaturesEnabled: { extensibility: true },
        extensions: {
          radius: "br:ghcr.io/radius-project/bicep-types-radius:edge",
          customTypes: "./custom-types.tgz"
        }
      })
    );
    fs.writeFileSync(path.join(ws, "custom-types.tgz"), "TGZBYTES");

    writeBicepCompileConfig(dir, ws);

    const cfg = readConfig();
    expect(cfg.extensions.radius).toBe(
      "br:ghcr.io/radius-project/bicep-types-radius:edge"
    );
    expect(cfg.extensions.customTypes).toBe("./custom-types.tgz");
    expect(fs.readFileSync(path.join(dir, "custom-types.tgz"), "utf8")).toBe(
      "TGZBYTES"
    );
  });

  it("compiles JSONC custom extensions without substituting the base configuration", () => {
    const config = [
      "{",
      '  // "extensions": { "radius": "ignored" },',
      '  "extensions": {',
      '    "radius": "br:biceptypes.azurecr.io/radius:0.48",',
      '    "customTypes": "./nested/custom-types.tgz",',
      "  },",
      '  "url": "https://example.test/a//b",',
      '  "commentLike": "/* literal */ // retained",',
      "  /* block comment */",
      "}"
    ].join("\r\n");
    const binary = Buffer.from([255, 0, 128, 31, 139]);
    fs.writeFileSync(path.join(ws, "bicepconfig.json"), config);
    fs.mkdirSync(path.join(ws, "nested"));
    fs.writeFileSync(path.join(ws, "nested", "custom-types.tgz"), binary);
    const log = vi.fn();

    writeBicepCompileConfig(dir, ws, log, DERIVED);

    const compiled = readConfig();
    expect(compiled.extensions).toEqual({
      radius: "br:biceptypes.azurecr.io/radius:0.48",
      customTypes: "./nested/custom-types.tgz"
    });
    expect(compiled.url).toBe("https://example.test/a//b");
    expect(compiled.commentLike).toBe("/* literal */ // retained");
    expect(
      fs.readFileSync(path.join(dir, "nested", "custom-types.tgz"))
    ).toEqual(binary);
    expect(log).not.toHaveBeenCalledWith(
      expect.stringContaining("could not read repository bicepconfig.json")
    );
  });

  it.each([
    '{ /* malformed */ "extensions": {"radius": "br:registry/radius:pinned", "custom":,}}',
    '{ "extensions": {} /* unterminated'
  ])("retains warning and fallback for malformed JSONC %j", (config) => {
    fs.writeFileSync(path.join(ws, "bicepconfig.json"), config);
    const log = vi.fn();

    writeBicepCompileConfig(dir, ws, log, DERIVED);

    expect(readConfig().extensions).toEqual({ radius: DERIVED });
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("could not read repository bicepconfig.json")
    );
  });

  it.each([
    '{"__proto__":{"extensions":{"radius":"br:registry/unexpected:v1"}}}',
    '{"extensions":{"__proto__":{"radius":"br:registry/unexpected:v1"}}}'
  ])("only accepts explicit Radius pins in JSONC %j", (config) => {
    fs.writeFileSync(path.join(ws, "bicepconfig.json"), `// config\n${config}`);

    writeBicepCompileConfig(dir, ws, undefined, DERIVED);

    expect(readConfig().extensions.radius).toBe(DERIVED);
  });

  it("keeps a missing local extension alias while reporting that no artifact was copied", () => {
    fs.writeFileSync(
      path.join(ws, "bicepconfig.json"),
      JSON.stringify({
        extensions: {
          radius: DERIVED,
          customTypes: "./missing/custom-types.tgz"
        }
      })
    );
    const log = vi.fn();

    writeBicepCompileConfig(dir, ws, log, DERIVED);

    expect(readConfig().extensions.customTypes).toBe(
      "./missing/custom-types.tgz"
    );
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("extension artifact not found, skipping copy")
    );
  });

  it("keeps a local extension alias when its destination cannot be created", () => {
    const ref = "./nested/custom-types.tgz";
    fs.mkdirSync(path.join(ws, "nested"), { recursive: true });
    fs.writeFileSync(path.join(ws, "nested", "custom-types.tgz"), "TGZBYTES");
    fs.writeFileSync(path.join(dir, "nested"), "destination collision");
    fs.writeFileSync(
      path.join(ws, "bicepconfig.json"),
      JSON.stringify({
        extensions: {
          radius: DERIVED,
          customTypes: ref
        }
      })
    );
    const log = vi.fn();

    expect(() => writeBicepCompileConfig(dir, ws, log, DERIVED)).not.toThrow();
    expect(readConfig().extensions.customTypes).toBe(ref);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(`could not copy extension artifact ${ref}`)
    );
  });

  describe("with symlinked repository inputs", () => {
    let outside: string;
    beforeEach(() => {
      outside = fs.mkdtempSync(path.join(os.tmpdir(), "rad-outside-"));
    });
    afterEach(() => {
      fs.rmSync(outside, { recursive: true, force: true });
    });

    it("refuses a bicepconfig.json that links outside the artifacts directory", () => {
      fs.writeFileSync(
        path.join(outside, "bicepconfig.json"),
        JSON.stringify({ extensions: { radius: "br:registry/outside:v1" } })
      );
      fs.symlinkSync(
        path.join(outside, "bicepconfig.json"),
        path.join(ws, "bicepconfig.json"),
        "file"
      );

      expect(() =>
        writeBicepCompileConfig(dir, ws, undefined, DERIVED)
      ).toThrow(
        "bicepconfig.json resolves through a symlink to a path outside"
      );
      expect(fs.existsSync(path.join(dir, "bicepconfig.json"))).toBe(false);
    });

    it("refuses an extension artifact that links outside the artifacts directory", () => {
      fs.writeFileSync(path.join(outside, "custom-types.tgz"), "OUTSIDE");
      fs.symlinkSync(
        path.relative(ws, path.join(outside, "custom-types.tgz")),
        path.join(ws, "custom-types.tgz"),
        "file"
      );
      fs.writeFileSync(
        path.join(ws, "bicepconfig.json"),
        JSON.stringify({
          extensions: { radius: DERIVED, customTypes: "./custom-types.tgz" }
        })
      );

      expect(() =>
        writeBicepCompileConfig(dir, ws, undefined, DERIVED)
      ).toThrow(
        "Extension artifact ./custom-types.tgz resolves through a symlink to a path outside"
      );
      expect(fs.existsSync(path.join(dir, "custom-types.tgz"))).toBe(false);
    });

    it("refuses a bicepconfig.json link that does not resolve instead of deriving a config", () => {
      fs.symlinkSync(
        path.join(outside, "missing.json"),
        path.join(ws, "bicepconfig.json"),
        "file"
      );

      expect(() =>
        writeBicepCompileConfig(dir, ws, undefined, DERIVED)
      ).toThrow(
        /^bicepconfig\.json in .* cannot be read: a symlink on its path has a target that does not exist\.$/
      );
      expect(fs.existsSync(path.join(dir, "bicepconfig.json"))).toBe(false);
    });

    it("refuses an extension artifact link that does not resolve instead of skipping it", () => {
      fs.symlinkSync(
        path.join(outside, "missing.tgz"),
        path.join(ws, "custom-types.tgz"),
        "file"
      );
      fs.writeFileSync(
        path.join(ws, "bicepconfig.json"),
        JSON.stringify({
          extensions: { radius: DERIVED, customTypes: "./custom-types.tgz" }
        })
      );
      const log = vi.fn();

      expect(() => writeBicepCompileConfig(dir, ws, log, DERIVED)).toThrow(
        /^Extension artifact \.\/custom-types\.tgz in .* cannot be read: a symlink on its path has a target that does not exist\.$/
      );
      expect(log).not.toHaveBeenCalledWith(
        expect.stringContaining("extension artifact not found")
      );
    });

    it("refuses an extension artifact in a directory link without a target instead of skipping it", () => {
      fs.symlinkSync(
        path.join(outside, "missing-dir"),
        path.join(ws, "linked"),
        process.platform === "win32" ? "junction" : "dir"
      );
      fs.writeFileSync(
        path.join(ws, "bicepconfig.json"),
        JSON.stringify({
          extensions: { radius: DERIVED, customTypes: "./linked/types.tgz" }
        })
      );
      const log = vi.fn();

      expect(() => writeBicepCompileConfig(dir, ws, log, DERIVED)).toThrow(
        /^Extension artifact \.\/linked\/types\.tgz in .* cannot be read: a symlink on its path has a target that does not exist\.$/
      );
      expect(log).not.toHaveBeenCalledWith(
        expect.stringContaining("extension artifact not found")
      );
    });

    it("refuses an extension artifact in a directory link outside, even when the file is missing", () => {
      fs.symlinkSync(
        outside,
        path.join(ws, "linked"),
        process.platform === "win32" ? "junction" : "dir"
      );
      fs.writeFileSync(
        path.join(ws, "bicepconfig.json"),
        JSON.stringify({
          extensions: { radius: DERIVED, customTypes: "./linked/types.tgz" }
        })
      );

      expect(() =>
        writeBicepCompileConfig(dir, ws, undefined, DERIVED)
      ).toThrow(
        "Extension artifact ./linked/types.tgz resolves through a symlink to a path outside"
      );
    });

    it("refuses an artifacts directory link without a target instead of deriving a config", () => {
      const linked = path.join(outside, "linked-radius");
      fs.symlinkSync(
        path.join(outside, "missing-radius"),
        linked,
        process.platform === "win32" ? "junction" : "dir"
      );

      expect(() =>
        writeBicepCompileConfig(dir, linked, undefined, DERIVED)
      ).toThrow(
        /^bicepconfig\.json in .* cannot be read: a symlink on its path has a target that does not exist\.$/
      );
      expect(fs.existsSync(path.join(dir, "bicepconfig.json"))).toBe(false);
    });

    it.skipIf(process.platform === "win32")(
      "keeps the resolver error for a symlink loop",
      () => {
        fs.symlinkSync(
          path.join(ws, "bicepconfig.json"),
          path.join(ws, "bicepconfig.json"),
          "file"
        );

        expect(() =>
          writeBicepCompileConfig(dir, ws, undefined, DERIVED)
        ).toThrow(/^ELOOP/);
        expect(fs.existsSync(path.join(dir, "bicepconfig.json"))).toBe(false);
      }
    );

    it("derives a config when the artifacts directory does not exist", () => {
      writeBicepCompileConfig(
        dir,
        path.join(outside, "missing-radius"),
        undefined,
        DERIVED
      );

      expect(readConfig().extensions).toEqual({ radius: DERIVED });
    });

    // POSIX reports ENOTDIR when a regular file is used as a directory.
    const itPosix = process.platform === "win32" ? it.skip : it;
    itPosix(
      "refuses an artifacts path that is not a directory instead of deriving a config",
      () => {
        const notDirectory = path.join(outside, "not-a-directory");
        fs.writeFileSync(notDirectory, "");

        expect(() =>
          writeBicepCompileConfig(dir, notDirectory, undefined, DERIVED)
        ).toThrow(/^ENOTDIR/);
        expect(fs.existsSync(path.join(dir, "bicepconfig.json"))).toBe(false);
      }
    );

    it("compiles with links that stay inside the artifacts directory", () => {
      fs.mkdirSync(path.join(ws, "shared"));
      fs.writeFileSync(
        path.join(ws, "shared", "bicepconfig.json"),
        JSON.stringify({
          extensions: {
            radius: "br:registry/inside:v1",
            customTypes: "./custom-types.tgz"
          }
        })
      );
      fs.writeFileSync(path.join(ws, "shared", "types.tgz"), "INSIDE");
      fs.symlinkSync(
        path.join("shared", "bicepconfig.json"),
        path.join(ws, "bicepconfig.json"),
        "file"
      );
      fs.symlinkSync(
        path.join("shared", "types.tgz"),
        path.join(ws, "custom-types.tgz"),
        "file"
      );

      writeBicepCompileConfig(dir, ws, undefined, DERIVED);

      expect(readConfig().extensions.radius).toBe("br:registry/inside:v1");
      const copied = path.join(dir, "custom-types.tgz");
      expect(fs.readFileSync(copied, "utf8")).toBe("INSIDE");
      expect(fs.lstatSync(copied).isSymbolicLink()).toBe(false);
    });
  });

  it("preserves a pinned extensions.radius reference from the repository config", () => {
    // The canvas must compile against the repository's exact pinned extension,
    // not a floating edge tag, otherwise validation runs against a different
    // contract than the generated app targets.
    fs.writeFileSync(
      path.join(ws, "bicepconfig.json"),
      JSON.stringify({
        experimentalFeaturesEnabled: { extensibility: true },
        extensions: {
          radius: "br:ghcr.io/radius-project/bicep-types-radius:0.48"
        }
      })
    );

    writeBicepCompileConfig(dir, ws);

    const cfg = readConfig();
    expect(cfg.extensions.radius).toBe(
      "br:ghcr.io/radius-project/bicep-types-radius:0.48"
    );
  });

  it("preserves unrelated Bicep settings from the repository config verbatim", () => {
    // The applicable bicepconfig.json may carry settings beyond extensions (e.g.
    // analyzers, formatting); the compile config must keep them so the canvas
    // compiles with the same Bicep behavior the repository configures.
    fs.writeFileSync(
      path.join(ws, "bicepconfig.json"),
      JSON.stringify({
        experimentalFeaturesEnabled: { extensibility: true },
        extensions: {
          radius: "br:ghcr.io/radius-project/bicep-types-radius:0.48"
        },
        analyzers: {
          core: {
            enabled: true,
            rules: { "no-unused-params": { level: "warning" } }
          }
        },
        formatting: { indentKind: "space", indentSize: 2 }
      })
    );

    writeBicepCompileConfig(dir, ws);

    const cfg = readConfig();
    expect(cfg.analyzers).toEqual({
      core: {
        enabled: true,
        rules: { "no-unused-params": { level: "warning" } }
      }
    });
    expect(cfg.formatting).toEqual({ indentKind: "space", indentSize: 2 });
  });

  it("backfills the derived radius alias when the repository config omits it", () => {
    // A repo config might declare only a custom extension; the radius alias must
    // be added so `extension radius` still resolves during compilation.
    fs.writeFileSync(
      path.join(ws, "bicepconfig.json"),
      JSON.stringify({
        experimentalFeaturesEnabled: { extensibility: true },
        extensions: { customTypes: "./custom-types.tgz" }
      })
    );
    fs.writeFileSync(path.join(ws, "custom-types.tgz"), "TGZBYTES");

    writeBicepCompileConfig(dir, ws, undefined, DERIVED);

    const cfg = readConfig();
    expect(cfg.extensions.radius).toBe(DERIVED);
    expect(cfg.extensions.customTypes).toBe("./custom-types.tgz");
    expect(fs.readFileSync(path.join(dir, "custom-types.tgz"), "utf8")).toBe(
      "TGZBYTES"
    );
  });

  it("enables OCI and extensibility while preserving other settings and OCI aliases", () => {
    fs.writeFileSync(
      path.join(ws, "bicepconfig.json"),
      JSON.stringify({
        experimentalFeaturesEnabled: {
          extensibility: false,
          ociEnabled: false,
          symbolicNameCodegen: true
        },
        extensions: {
          radius: "br:ghcr.io/radius-project/bicep-types-radius:edge",
          aws: "br:ghcr.io/radius-project/bicep-types-aws:0.61.0",
          other: "br:ghcr.io/acme/app/ext:1.0.0"
        }
      })
    );

    writeBicepCompileConfig(dir, ws);

    const cfg = readConfig();
    expect(cfg.extensions.other).toBe("br:ghcr.io/acme/app/ext:1.0.0");
    expect(cfg.extensions.aws).toBe(
      "br:ghcr.io/radius-project/bicep-types-aws:0.61.0"
    );
    expect(cfg.experimentalFeaturesEnabled).toEqual({
      extensibility: true,
      ociEnabled: true,
      symbolicNameCodegen: true
    });
    expect(fs.existsSync(path.join(dir, "ext"))).toBe(false);
  });

  it.each([
    "br:ghcr.io/radius-project/bicep-types-radius:0.61",
    "br:ghcr.io/radius-project/bicep-types-radius:0.61.1",
    "br:ghcr.io/radius-project/bicep-types-radius:0.62.0-rc.1",
    `br:ghcr.io/radius-project/bicep-types-radius@sha256:${"a".repeat(64)}`,
    "br:biceptypes.azurecr.io/radius:0.48",
    "br:biceptypes.azurecr.io/radius:latest"
  ])("preserves the explicit repository Radius pin %s", (radius) => {
    const aws = `br:ghcr.io/radius-project/bicep-types-aws@sha256:${"b".repeat(64)}`;
    fs.writeFileSync(
      path.join(ws, "bicepconfig.json"),
      JSON.stringify({ extensions: { radius, aws } })
    );

    writeBicepCompileConfig(dir, ws, undefined, DERIVED);

    expect(readConfig().extensions).toEqual({ radius, aws });
    expect(readConfig().experimentalFeaturesEnabled.ociEnabled).toBe(true);
  });

  it("preserves a traversing alias but refuses to copy outside the compile dir", () => {
    fs.writeFileSync(
      path.join(ws, "bicepconfig.json"),
      JSON.stringify({
        extensions: {
          radius: "br:ghcr.io/radius-project/bicep-types-radius:edge",
          evil: "../../secret.tgz"
        }
      })
    );

    // Must not throw; the alias is kept but the referenced file is never copied.
    writeBicepCompileConfig(dir, ws);

    const cfg = readConfig();
    expect(cfg.extensions.evil).toBe("../../secret.tgz");
    expect(fs.existsSync(path.join(dir, "secret.tgz"))).toBe(false);
  });

  it("falls back to the derived extension when the workspace bicepconfig.json is unreadable", () => {
    fs.writeFileSync(path.join(ws, "bicepconfig.json"), "{ not valid json");
    const log = vi.fn();
    writeBicepCompileConfig(dir, ws, log, DERIVED);
    const cfg = readConfig();
    expect(cfg.extensions.radius).toBe(DERIVED);
    expect(cfg.experimentalFeaturesEnabled.extensibility).toBe(true);
    expect(log.mock.calls[0][0]).toContain(
      "could not read repository bicepconfig.json"
    );
  });

  it("recovers a resolvable config when array-valued sections make the repo config malformed", () => {
    // A JSON-valid but malformed config could set these to arrays; typeof still
    // reports "object", so the code must reject arrays explicitly, otherwise the
    // forced extensibility flag and radius alias would be written as dropped
    // non-index array properties, breaking `extension radius` resolution.
    fs.writeFileSync(
      path.join(ws, "bicepconfig.json"),
      JSON.stringify({
        experimentalFeaturesEnabled: [],
        extensions: []
      })
    );
    writeBicepCompileConfig(dir, ws, undefined, DERIVED);
    const cfg = readConfig();
    expect(cfg.experimentalFeaturesEnabled.extensibility).toBe(true);
    expect(cfg.extensions.radius).toBe(DERIVED);
  });

  it("treats a non-object repository config as absent", () => {
    fs.writeFileSync(path.join(ws, "bicepconfig.json"), JSON.stringify([1, 2]));
    writeBicepCompileConfig(dir, ws, undefined, DERIVED);
    expect(readConfig().extensions.radius).toBe(DERIVED);
  });

  it("honors an explicit repository pin of the mutable edge tag", () => {
    // Only *inventing* a floating tag is forbidden. A repository that
    // deliberately tracks an edge/development release still owns that choice.
    fs.writeFileSync(
      path.join(ws, "bicepconfig.json"),
      JSON.stringify({
        extensions: {
          radius: "br:ghcr.io/radius-project/bicep-types-radius:edge"
        }
      })
    );
    writeBicepCompileConfig(dir, ws, undefined, DERIVED);
    expect(readConfig().extensions.radius).toBe(
      "br:ghcr.io/radius-project/bicep-types-radius:edge"
    );
  });

  it("trims surrounding whitespace from a repository pin", () => {
    fs.writeFileSync(
      path.join(ws, "bicepconfig.json"),
      JSON.stringify({
        extensions: {
          radius: "  br:ghcr.io/radius-project/bicep-types-radius:0.48  "
        }
      })
    );
    writeBicepCompileConfig(dir, ws, undefined, DERIVED);
    expect(readConfig().extensions.radius).toBe(
      "br:ghcr.io/radius-project/bicep-types-radius:0.48"
    );
  });

  it.each([
    ["an empty", ""],
    ["a whitespace-only", "   "]
  ])(
    "treats %s repository pin as no pin and uses the derived reference",
    (_label, pinned) => {
      // Written through verbatim this would emit an unresolvable
      // `extensions.radius` (BCP204) and be handed to the artifact copier as if
      // it were a local path.
      fs.writeFileSync(
        path.join(ws, "bicepconfig.json"),
        JSON.stringify({ extensions: { radius: pinned } })
      );
      const log = vi.fn();
      writeBicepCompileConfig(dir, ws, log, DERIVED);
      expect(readConfig().extensions.radius).toBe(DERIVED);
      expect(log.mock.calls.map(([m]) => m).join("\n")).not.toContain(
        "extension artifact"
      );
    }
  );

  it("fails closed on a blank repository pin when nothing can be derived", () => {
    fs.writeFileSync(
      path.join(ws, "bicepconfig.json"),
      JSON.stringify({ extensions: { radius: "   " } })
    );
    expect(() => writeBicepCompileConfig(dir, ws, undefined, "")).toThrow(
      /does not pin extensions\.radius/
    );
  });

  it("preserves a blank extension alias without resolving it as an artifact", () => {
    // `path.resolve(root, "")` is the workspace directory itself, so copying it
    // fails with EISDIR and logs a warning naming no artifact at all.
    fs.writeFileSync(
      path.join(ws, "bicepconfig.json"),
      JSON.stringify({ extensions: { radius: DERIVED, customTypes: "" } })
    );
    const log = vi.fn();
    writeBicepCompileConfig(dir, ws, log, DERIVED);
    expect(readConfig().extensions.customTypes).toBe("");
    expect(log.mock.calls.map(([m]) => m).join("\n")).not.toContain(
      "extension artifact"
    );
  });

  describe("fail-closed when no extension reference can be established", () => {
    // Regression guard for issue #487: substituting a floating tag compiles the
    // model against a contract it does not target, so the compile must not run.
    it("throws instead of guessing when there is no repository config", () => {
      expect(() => writeBicepCompileConfig(dir, "", undefined, "")).toThrow(
        /Cannot determine which Radius Bicep extension to compile with/
      );
    });

    it("throws when the repository config omits extensions.radius", () => {
      fs.writeFileSync(
        path.join(ws, "bicepconfig.json"),
        JSON.stringify({ extensions: { customTypes: "./custom-types.tgz" } })
      );
      expect(() => writeBicepCompileConfig(dir, ws, undefined, "")).toThrow(
        /does not pin extensions\.radius/
      );
    });

    it("names the malformed config rather than reporting it as missing", () => {
      // A user whose config is invalid JSON must not be told the file is absent
      // and sent to create a pin they already have. The parse detail only
      // reaches `log`, which defaults to a no-op, so it belongs in the error.
      fs.writeFileSync(path.join(ws, "bicepconfig.json"), "{ not valid json");
      expect(() => writeBicepCompileConfig(dir, ws, undefined, "")).toThrow(
        /the repository bicepconfig\.json could not be read/
      );
      expect(() => writeBicepCompileConfig(dir, ws, undefined, "")).not.toThrow(
        /no applicable repository bicepconfig\.json was found/
      );
    });

    it("names a non-object config root as unreadable", () => {
      fs.writeFileSync(
        path.join(ws, "bicepconfig.json"),
        JSON.stringify([1, 2])
      );
      expect(() => writeBicepCompileConfig(dir, ws, undefined, "")).toThrow(
        /its root is not a JSON object/
      );
    });

    it("treats a whitespace-only reference as absent", () => {
      expect(() => writeBicepCompileConfig(dir, "", undefined, "   ")).toThrow(
        /Cannot determine which Radius Bicep extension/
      );
    });

    it("names an actionable remedy and writes no config file", () => {
      expect(() => writeBicepCompileConfig(dir, "", undefined, "")).toThrow(
        /Pin it by setting "extensions\.radius" in \.radius\/bicepconfig\.json/
      );
      expect(fs.existsSync(path.join(dir, "bicepconfig.json"))).toBe(false);
    });

    it("does not assert a cause it cannot know for the missing reference", () => {
      // The throw also fires when a version was readable but mapped to no
      // release channel, so claiming the binary could not be read would send
      // the user after the wrong problem. The specific cause is logged by
      // resolveRadiusExtensionRef instead.
      expect(() => writeBicepCompileConfig(dir, "", undefined, "")).toThrow(
        /no reference could be derived from the rad release/
      );
      expect(() => writeBicepCompileConfig(dir, "", undefined, "")).not.toThrow(
        /the release of the managed rad binary could not be read/
      );
    });
  });
});

// Opt-in end-to-end check that a generated custom-type app actually compiles
// through buildGraphViaRad once its extension is published locally. Needs the
// managed `rad` binary + bundled bicep, so it is skipped unless
// RUN_LIVE_RAD_TESTS is set (e.g. in a scheduled job), never on the offline PR run.
const LIVE_RAD = !!process.env.RUN_LIVE_RAD_TESTS;
describe.skipIf(!LIVE_RAD)(
  "live: custom-type app compiles via buildGraphViaRad (opt-in: RUN_LIVE_RAD_TESTS)",
  () => {
    it("resolves `extension customTypes` from a locally published tgz", async () => {
      const ws = fs.mkdtempSync(path.join(os.tmpdir(), "rad-live-ws-"));
      try {
        const manifest = [
          "namespace: Radius.Resources",
          "types:",
          "  testStores:",
          "    apiVersions:",
          "      '2025-08-01-preview':",
          "        schema:",
          "          type: object",
          "          properties:",
          "            environment:",
          "              type: string",
          "            application:",
          "              type: string",
          "          required:",
          "            - environment",
          ""
        ].join("\n");
        fs.writeFileSync(path.join(ws, "custom-types.yaml"), manifest);
        await runRadBicepPublishExtension({
          fromFile: path.join(ws, "custom-types.yaml"),
          target: path.join(ws, "custom-types.tgz")
        });
        fs.writeFileSync(
          path.join(ws, "bicepconfig.json"),
          JSON.stringify({
            experimentalFeaturesEnabled: { extensibility: true },
            extensions: {
              radius: "br:ghcr.io/radius-project/bicep-types-radius:edge",
              customTypes: "./custom-types.tgz"
            }
          })
        );
        const app = [
          "extension radius",
          "extension customTypes",
          "",
          "param environment string",
          "",
          "resource store 'Radius.Resources/testStores@2025-08-01-preview' = {",
          "  name: 'store'",
          "  properties: {",
          "    environment: environment",
          "  }",
          "}",
          ""
        ].join("\n");
        // The assertion that matters: this does not throw. Without the merged
        // config + copied tgz, rad would fail with BCP204 (extension not recognized).
        const resources = await buildGraphViaRad(app, ".radius/app.bicep", {
          radArtifactsDir: ws
        });
        expect(Array.isArray(resources)).toBe(true);
      } finally {
        try {
          fs.rmSync(ws, { recursive: true, force: true });
        } catch {
          /* best-effort */
        }
      }
    }, 180000);
  }
);

describe("bicep publish arg builders", () => {
  it("builds publish-extension args with --force", () => {
    expect(bicepPublishExtensionArgs("/a/from.yaml", "/a/out.tgz")).toEqual([
      "bicep",
      "publish-extension",
      "--from-file",
      "/a/from.yaml",
      "--target",
      "/a/out.tgz",
      "--force"
    ]);
  });
  it("builds publish args (no --force, auth flows through env)", () => {
    expect(
      bicepPublishArgs("/a/recipe.bicep", "br:ghcr.io/acme/app/r:1.0.0")
    ).toEqual([
      "bicep",
      "publish",
      "--file",
      "/a/recipe.bicep",
      "--target",
      "br:ghcr.io/acme/app/r:1.0.0"
    ]);
  });
});

describe("managed Bicep publishing", () => {
  let root: string;
  let preload: string;
  let invocation: string;
  let previousBinary: string | undefined;
  let previousSkipCheck: string | undefined;
  let previousNodeOptions: string | undefined;
  let previousScenario: string | undefined;

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "rad-publish-"))
    );
    preload = path.join(root, "fake-rad.cjs");
    invocation = path.join(root, "invocation.json");
    previousBinary = process.env.RADIUS_RAD_BINARY;
    previousSkipCheck = process.env.RADIUS_RAD_SKIP_VERSION_CHECK;
    previousNodeOptions = process.env.NODE_OPTIONS;
    previousScenario = process.env.FAKE_RAD_PUBLISH_SCENARIO;
    process.env.RADIUS_RAD_BINARY = process.execPath;
    process.env.RADIUS_RAD_SKIP_VERSION_CHECK = "1";
    fs.writeFileSync(
      preload,
      [
        'const fs = require("node:fs");',
        'require("node:module").runMain = () => {',
        `  fs.writeFileSync(${JSON.stringify(invocation)}, JSON.stringify({ argv: process.argv.slice(1), cwd: process.cwd(), bicep: process.env.BICEP, registryToken: process.env.REGISTRY_TOKEN }));`,
        '  if (process.env.FAKE_RAD_PUBLISH_SCENARIO === "stderr") {',
        '    process.stderr.write("registry denied");',
        "    process.exitCode = 7;",
        "  }",
        '  if (process.env.FAKE_RAD_PUBLISH_SCENARIO === "stdout") {',
        '    process.stdout.write("BCP192: invalid manifest");',
        "    process.exitCode = 8;",
        "  }",
        '  if (process.env.FAKE_RAD_PUBLISH_SCENARIO === "silent") {',
        "    process.exitCode = 9;",
        "  }",
        "};"
      ].join("\n")
    );
    const preloadOption = `--require="${preload.replaceAll("\\", "/")}"`;
    process.env.NODE_OPTIONS =
      previousNodeOptions ?
        `${previousNodeOptions} ${preloadOption}`
      : preloadOption;
    writeManagedBicepStub();
  });

  afterEach(() => {
    if (previousBinary === undefined) delete process.env.RADIUS_RAD_BINARY;
    else process.env.RADIUS_RAD_BINARY = previousBinary;
    if (previousSkipCheck === undefined)
      delete process.env.RADIUS_RAD_SKIP_VERSION_CHECK;
    else process.env.RADIUS_RAD_SKIP_VERSION_CHECK = previousSkipCheck;
    if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previousNodeOptions;
    if (previousScenario === undefined)
      delete process.env.FAKE_RAD_PUBLISH_SCENARIO;
    else process.env.FAKE_RAD_PUBLISH_SCENARIO = previousScenario;
    vi.resetModules();
    resetManagedBin();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("publishes a local extension with resolved paths and the managed Bicep environment", async () => {
    vi.resetModules();
    const mod = await import("./rad.js");
    writeManagedBicepStub();
    const fromFile = path.join(root, "types", "manifest.yaml");
    const target = path.join(root, "artifacts", "custom-types.tgz");
    fs.mkdirSync(path.dirname(fromFile), { recursive: true });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(fromFile, "namespace: Radius.Resources");

    await expect(
      mod.runRadBicepPublishExtension({
        fromFile,
        target,
        timeout: 4321
      })
    ).resolves.toBe(path.resolve(target));

    expect(JSON.parse(fs.readFileSync(invocation, "utf8"))).toEqual({
      argv: [
        path.join(path.dirname(path.resolve(target)), "bicep"),
        "publish-extension",
        "--from-file",
        path.resolve(fromFile),
        "--target",
        path.resolve(target),
        "--force"
      ],
      cwd: path.dirname(path.resolve(target)),
      bicep: mod.MANAGED_BICEP_PATH
    });
  });

  it("rechecks admission before either managed publish command spawns", async () => {
    vi.resetModules();
    const mod = await import("./rad.js");
    writeManagedBicepStub();
    let prepared = 0;
    const prepareSpawn = async () => {
      await Promise.resolve();
      prepared++;
    };
    const beforeSpawn = () => {
      if (prepared) throw new Error("request cancelled after preparation");
    };
    const compilation = mod.runRadBicepPublishExtension({
      fromFile: path.join(root, "manifest.yaml"),
      target: path.join(root, "extension.tgz"),
      prepareSpawn,
      beforeSpawn
    });
    const publication = mod.runRadBicepPublish({
      file: path.join(root, "recipe.bicep"),
      target: "br:registry.invalid/acme/recipe:v1",
      prepareSpawn,
      beforeSpawn
    });

    for (const result of await Promise.allSettled([compilation, publication])) {
      expect(result).toMatchObject({
        status: "rejected",
        reason: { message: expect.stringContaining("request cancelled") }
      });
    }
    expect(prepared).toBe(2);
    expect(fs.existsSync(invocation)).toBe(false);
  });

  it("preserves the unconfirmed-exit warning and cause through both publish wrappers", async () => {
    vi.resetModules();
    const mod = await import("./rad.js");
    const { isRadProcessExitUnconfirmed } = await import("./index.js");
    writeManagedBicepStub();
    const unconfirmed = new mod.RadProcessExitUnconfirmedError(
      "timed out",
      "",
      "partial compiler output"
    );
    const beforeSpawn = () => {
      throw unconfirmed;
    };

    const outcomes = await Promise.allSettled([
      mod.runRadBicepPublishExtension({
        fromFile: path.join(root, "manifest.yaml"),
        target: path.join(root, "extension.tgz"),
        beforeSpawn
      }),
      mod.runRadBicepPublish({
        file: path.join(root, "recipe.bicep"),
        target: "br:registry.invalid/acme/recipe:v1",
        beforeSpawn
      })
    ]);

    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({
        status: "rejected",
        reason: {
          message: expect.stringContaining("do not use the affected target"),
          cause: unconfirmed
        }
      });
      if (outcome.status === "rejected") {
        expect(isRadProcessExitUnconfirmed(outcome.reason)).toBe(true);
      }
    }
  });

  it("publishes a Bicep module with caller authentication isolated in the child environment", async () => {
    vi.resetModules();
    const mod = await import("./rad.js");
    writeManagedBicepStub();
    const file = path.join(root, "modules", "recipe.bicep");
    const target = "br:registry.invalid/acme/recipe:v1";
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "param environment string");

    await expect(
      mod.runRadBicepPublish({
        file,
        target,
        env: { REGISTRY_TOKEN: "fixture-token" }
      })
    ).resolves.toBe(target);

    expect(JSON.parse(fs.readFileSync(invocation, "utf8"))).toEqual({
      argv: [
        path.join(path.dirname(path.resolve(file)), "bicep"),
        "publish",
        "--file",
        path.resolve(file),
        "--target",
        target
      ],
      cwd: path.dirname(path.resolve(file)),
      bicep: mod.MANAGED_BICEP_PATH,
      registryToken: "fixture-token"
    });
  });

  it.each([
    [
      "publish-extension",
      "stdout",
      "BCP192: invalid manifest",
      async (mod: typeof import("./rad.js")) =>
        mod.runRadBicepPublishExtension({
          fromFile: path.join(root, "manifest.yaml"),
          target: path.join(root, "extension.tgz")
        })
    ],
    [
      "publish",
      "stderr",
      "registry denied",
      async (mod: typeof import("./rad.js")) =>
        mod.runRadBicepPublish({
          file: path.join(root, "recipe.bicep"),
          target: "br:registry.invalid/acme/recipe:v1"
        })
    ],
    [
      "publish",
      "silent",
      "rad bicep publish exited with code 9",
      async (mod: typeof import("./rad.js")) =>
        mod.runRadBicepPublish({
          file: path.join(root, "recipe.bicep"),
          target: "br:registry.invalid/acme/recipe:v1"
        })
    ]
  ])(
    "surfaces %s diagnostics from %s",
    async (_command, scenario, detail, invoke) => {
      process.env.FAKE_RAD_PUBLISH_SCENARIO = scenario;
      vi.resetModules();
      const mod = await import("./rad.js");
      writeManagedBicepStub();

      const failure = await invoke(mod).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain(detail);
      expect((failure as Error).cause).toMatchObject({
        message: expect.stringMatching(/exited with code [789]/u)
      });
    }
  );
});

describe("managed rad download and reconciliation boundaries", () => {
  const RELEASES_API = `https://api.github.com/repos/radius-project/radius/releases/tags/${RADIUS_RELEASE_TAG}`;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of [
      "RADIUS_RAD_BINARY",
      "RADIUS_RAD_SKIP_VERSION_CHECK",
      "RADIUS_RAD_SHA256",
      "NODE_OPTIONS",
      "GITHUB_TOKEN",
      "GH_TOKEN"
    ]) {
      savedEnv[key] = process.env[key];
    }
    delete process.env.RADIUS_RAD_BINARY;
    delete process.env.RADIUS_RAD_SKIP_VERSION_CHECK;
    delete process.env.RADIUS_RAD_SHA256;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    resetManagedBin();
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.resetModules();
    vi.restoreAllMocks();
    resetManagedBin();
  });

  it("downloads and installs bytes that match the pinned release digest", async () => {
    vi.resetModules();
    const mod = await import("./rad.js");
    const body = Buffer.from("offline rad fixture");
    const digest = crypto.createHash("sha256").update(body).digest("hex");
    const asset = mod.releaseAsset();
    const downloadUrl = `https://github.com/radius-project/radius/releases/download/${RADIUS_RELEASE_TAG}/${asset}`;
    const calls: string[] = [];
    mockHttpsGet(
      {
        [RELEASES_API]: {
          body: JSON.stringify({
            tag_name: RADIUS_RELEASE_TAG,
            assets: [{ name: asset, digest: `sha256:${digest}` }]
          })
        },
        [downloadUrl]: { body: body.toString("utf8") }
      },
      calls
    );
    writeManagedBicepStub();
    const logs: string[] = [];

    await expect(
      mod.ensureRadBinary({ log: (message) => logs.push(message) })
    ).resolves.toBe(mod.MANAGED_RAD_PATH);

    expect(fs.readFileSync(mod.MANAGED_RAD_PATH)).toEqual(body);
    expect(calls).toEqual([RELEASES_API, downloadUrl]);
    expect(logs).toContain(
      `Installed rad to ${mod.MANAGED_RAD_PATH} (verified against GitHub release digest)`
    );
  });

  it("rejects a checksum mismatch without publishing or retaining download files", async () => {
    vi.resetModules();
    const mod = await import("./rad.js");
    const asset = mod.releaseAsset();
    const downloadUrl = `https://github.com/radius-project/radius/releases/download/${RADIUS_RELEASE_TAG}/${asset}`;
    mockHttpsGet(
      {
        [RELEASES_API]: {
          body: JSON.stringify({
            tag_name: RADIUS_RELEASE_TAG,
            assets: [{ name: asset, digest: `sha256:${"0".repeat(64)}` }]
          })
        },
        [downloadUrl]: { body: "corrupted fixture" }
      },
      []
    );

    await expect(mod.ensureRadBinary()).rejects.toThrow(
      /failed SHA-256 verification.*GitHub release digest/iu
    );
    const binDir = path.dirname(mod.MANAGED_RAD_PATH);
    expect(fs.existsSync(mod.MANAGED_RAD_PATH)).toBe(false);
    expect(
      fs.existsSync(binDir) ?
        fs.readdirSync(binDir).filter((name) => name.includes(".download"))
      : []
    ).toEqual([]);
  });

  it("follows release redirects and tolerates unrelated malformed assets", async () => {
    vi.resetModules();
    const mod = await import("./rad.js");
    const redirectedApi = "https://fixtures.invalid/releases/pinned";
    const asset = mod.releaseAsset();
    const downloadUrl = `https://github.com/radius-project/radius/releases/download/${RADIUS_RELEASE_TAG}/${asset}`;
    const calls: string[] = [];
    mockHttpsGet(
      {
        [RELEASES_API]: {
          statusCode: 302,
          headers: { location: redirectedApi }
        },
        [redirectedApi]: {
          body: JSON.stringify({
            tag_name: RADIUS_RELEASE_TAG,
            assets: [
              null,
              {},
              { name: 42 },
              { name: "unrelated", digest: 17 },
              { name: asset }
            ]
          })
        },
        [downloadUrl]: { body: "unverified offline fixture" }
      },
      calls
    );
    writeManagedBicepStub();
    const logs: string[] = [];

    await expect(
      mod.ensureRadBinary({ log: (message) => logs.push(message) })
    ).resolves.toBe(mod.MANAGED_RAD_PATH);
    expect(calls).toEqual([RELEASES_API, redirectedApi, downloadUrl]);
    expect(logs).toEqual(
      expect.arrayContaining([
        expect.stringContaining("has no SHA-256 digest"),
        expect.stringContaining("(unverified)")
      ])
    );
  });

  it("uses GH_TOKEN for release metadata when GITHUB_TOKEN is absent", async () => {
    process.env.GH_TOKEN = "fixture-gh-token";
    vi.resetModules();
    const mod = await import("./rad.js");
    const asset = mod.releaseAsset();
    const downloadUrl = `https://github.com/radius-project/radius/releases/download/${RADIUS_RELEASE_TAG}/${asset}`;
    const optionsCalls: https.RequestOptions[] = [];
    mockHttpsGet(
      {
        [RELEASES_API]: {
          body: JSON.stringify({
            tag_name: RADIUS_RELEASE_TAG,
            assets: {}
          })
        },
        [downloadUrl]: { body: "offline fixture" }
      },
      [],
      optionsCalls
    );
    fs.mkdirSync(path.dirname(mod.MANAGED_BICEP_PATH), { recursive: true });
    writeManagedBicepStub();

    await expect(mod.ensureRadBinary()).resolves.toBe(mod.MANAGED_RAD_PATH);
    expect(optionsCalls[0].headers).toMatchObject({
      Authorization: `Bearer ${process.env.GH_TOKEN}`,
      Accept: "application/vnd.github+json"
    });
    expect(optionsCalls[1].headers).not.toHaveProperty("Authorization");
  });

  it("falls back to its own download after a peer lock wait expires", async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const mod = await import("./rad.js");
    const asset = mod.releaseAsset();
    const downloadUrl = `https://github.com/radius-project/radius/releases/download/${RADIUS_RELEASE_TAG}/${asset}`;
    mockHttpsGet(
      {
        [RELEASES_API]: {
          body: JSON.stringify({
            tag_name: RADIUS_RELEASE_TAG,
            assets: [{ name: asset }]
          })
        },
        [downloadUrl]: { body: "fallback download" }
      },
      []
    );
    fs.mkdirSync(path.dirname(mod.MANAGED_RAD_PATH), { recursive: true });
    fs.writeFileSync(`${mod.MANAGED_RAD_PATH}.download.lock`, "peer");
    writeManagedBicepStub();
    const logs: string[] = [];

    try {
      const pending = mod.ensureRadBinary({
        log: (message) => logs.push(message)
      });
      await vi.advanceTimersByTimeAsync(120000);
      await expect(pending).resolves.toBe(mod.MANAGED_RAD_PATH);
      expect(fs.readFileSync(mod.MANAGED_RAD_PATH, "utf8")).toBe(
        "fallback download"
      );
      expect(logs).toEqual(
        expect.arrayContaining([
          expect.stringContaining("Another process is downloading"),
          expect.stringContaining("Downloading rad")
        ])
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("accepts a pinned peer binary when atomic publication loses a rename race", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rad-rename-race-"));
    const preload = path.join(root, "fake-version.cjs");
    const previousNodeOptions = process.env.NODE_OPTIONS;
    const originalRenameSync = fs.renameSync;
    try {
      fs.writeFileSync(
        preload,
        [
          'require("node:module").runMain = () => {',
          `  process.stdout.write(JSON.stringify({ release: ${JSON.stringify(RADIUS_RELEASE_TAG)} }));`,
          "};"
        ].join("\n")
      );
      const preloadOption = `--require="${preload.replaceAll("\\", "/")}"`;
      process.env.NODE_OPTIONS =
        previousNodeOptions ?
          `${previousNodeOptions} ${preloadOption}`
        : preloadOption;
      vi.resetModules();
      const mod = await import("./rad.js");
      const asset = mod.releaseAsset();
      const downloadUrl = `https://github.com/radius-project/radius/releases/download/${RADIUS_RELEASE_TAG}/${asset}`;
      mockHttpsGet(
        {
          [RELEASES_API]: {
            body: JSON.stringify({
              tag_name: RADIUS_RELEASE_TAG,
              assets: [{ name: asset }]
            })
          },
          [downloadUrl]: { body: "losing writer" }
        },
        []
      );
      writeManagedBicepStub();
      vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
        if (destination === mod.MANAGED_RAD_PATH) {
          fs.copyFileSync(process.execPath, mod.MANAGED_RAD_PATH);
          throw new Error("destination already published");
        }
        return originalRenameSync(source, destination);
      });

      await expect(mod.ensureRadBinary()).resolves.toBe(mod.MANAGED_RAD_PATH);
      expect(fs.statSync(mod.MANAGED_RAD_PATH).size).toBe(
        fs.statSync(process.execPath).size
      );
      expect(
        fs
          .readdirSync(path.dirname(mod.MANAGED_RAD_PATH))
          .filter((name) => name.endsWith(".download"))
      ).toEqual([]);
    } finally {
      if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previousNodeOptions;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["release HTTP failure", { statusCode: 503 }, /GET .* failed: HTTP 503/iu],
    [
      "request failure",
      { requestError: new Error("offline request failed") },
      /offline request failed/iu
    ],
    [
      "response stream failure",
      { responseError: new Error("truncated response") },
      /truncated response/iu
    ]
  ])(
    "propagates a %s without leaving a managed binary",
    async (_label, response, expected) => {
      vi.resetModules();
      const mod = await import("./rad.js");
      mockHttpsGet({ [RELEASES_API]: response }, []);

      await expect(mod.ensureRadBinary()).rejects.toThrow(expected);
      expect(fs.existsSync(mod.MANAGED_RAD_PATH)).toBe(false);
    }
  );

  it("waits for a peer download and accepts the binary it publishes", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rad-peer-download-"));
    const preload = path.join(root, "fake-version.cjs");
    const previousNodeOptions = process.env.NODE_OPTIONS;
    try {
      fs.writeFileSync(
        preload,
        [
          'require("node:module").runMain = () => {',
          `  process.stdout.write(JSON.stringify({ release: ${JSON.stringify(RADIUS_RELEASE_TAG)} }));`,
          "};"
        ].join("\n")
      );
      const preloadOption = `--require="${preload.replaceAll("\\", "/")}"`;
      process.env.NODE_OPTIONS =
        previousNodeOptions ?
          `${previousNodeOptions} ${preloadOption}`
        : preloadOption;
      vi.resetModules();
      const mod = await import("./rad.js");
      fs.mkdirSync(path.dirname(mod.MANAGED_RAD_PATH), { recursive: true });
      fs.writeFileSync(`${mod.MANAGED_RAD_PATH}.download.lock`, "peer");
      writeManagedBicepStub();
      const asset = mod.releaseAsset();
      mockHttpsGet(
        {
          [RELEASES_API]: {
            body: JSON.stringify({
              tag_name: RADIUS_RELEASE_TAG,
              assets: [{ name: asset }]
            })
          }
        },
        []
      );
      const logs: string[] = [];
      const pending = mod.ensureRadBinary({
        log: (message) => logs.push(message)
      });
      setTimeout(() => {
        fs.copyFileSync(process.execPath, mod.MANAGED_RAD_PATH);
      }, 20);

      await expect(pending).resolves.toBe(mod.MANAGED_RAD_PATH);
      expect(logs).toContain(
        `Another process is downloading rad ${RADIUS_RELEASE_TAG}; waiting...`
      );
      expect(fs.statSync(mod.MANAGED_RAD_PATH).size).toBe(
        fs.statSync(process.execPath).size
      );
    } finally {
      if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previousNodeOptions;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["non-object metadata", JSON.stringify([])],
    ["metadata without a tag", JSON.stringify({ assets: [] })],
    ["invalid JSON", "not-json"]
  ])("rejects %s before requesting an asset", async (_label, body) => {
    vi.resetModules();
    const mod = await import("./rad.js");
    const calls: string[] = [];
    mockHttpsGet({ [RELEASES_API]: { body } }, calls);

    await expect(mod.ensureRadBinary()).rejects.toBeInstanceOf(Error);
    expect(calls).toEqual([RELEASES_API]);
    expect(fs.existsSync(mod.MANAGED_RAD_PATH)).toBe(false);
  });

  it("keeps an installed binary whose release cannot be read", async () => {
    vi.resetModules();
    const mod = await import("./rad.js");
    fs.mkdirSync(path.dirname(mod.MANAGED_RAD_PATH), { recursive: true });
    fs.writeFileSync(mod.MANAGED_RAD_PATH, "not an executable image");
    writeManagedBicepStub();
    const logs: string[] = [];

    await expect(
      mod.ensureRadBinary({ log: (message) => logs.push(message) })
    ).resolves.toBe(mod.MANAGED_RAD_PATH);
    expect(logs).toContain(
      `Could not determine the Radius release of ${mod.MANAGED_RAD_PATH}; using it as-is.`
    );
  });

  it("replaces a mismatched managed binary but keeps it when the offline replacement fails", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rad-reconcile-win-"));
    const preload = path.join(root, "fake-version.cjs");
    const previousNodeOptions = process.env.NODE_OPTIONS;
    try {
      fs.writeFileSync(
        preload,
        [
          'require("node:module").runMain = () => {',
          '  process.stdout.write(JSON.stringify({ release: "v0.1.0" }));',
          "};"
        ].join("\n")
      );
      const preloadOption = `--require="${preload.replaceAll("\\", "/")}"`;
      process.env.NODE_OPTIONS =
        previousNodeOptions ?
          `${previousNodeOptions} ${preloadOption}`
        : preloadOption;
      vi.resetModules();
      const mod = await import("./rad.js");
      fs.mkdirSync(path.dirname(mod.MANAGED_RAD_PATH), { recursive: true });
      fs.copyFileSync(process.execPath, mod.MANAGED_RAD_PATH);
      writeManagedBicepStub();
      mockHttpsGet({}, []);
      const logs: string[] = [];

      await expect(
        mod.ensureRadBinary({ log: (message) => logs.push(message) })
      ).resolves.toBe(mod.MANAGED_RAD_PATH);
      expect(logs).toEqual(
        expect.arrayContaining([
          expect.stringContaining("differs from the pinned release"),
          expect.stringContaining("Could not install rad")
        ])
      );
      expect(fs.statSync(mod.MANAGED_RAD_PATH).size).toBe(
        fs.statSync(process.execPath).size
      );
    } finally {
      if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previousNodeOptions;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a managed binary that matches the pinned release", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rad-release-match-"));
    const preload = path.join(root, "fake-version.cjs");
    const previousNodeOptions = process.env.NODE_OPTIONS;
    try {
      fs.writeFileSync(
        preload,
        [
          'require("node:module").runMain = () => {',
          `  process.stdout.write(JSON.stringify({ release: ${JSON.stringify(RADIUS_RELEASE_TAG)} }));`,
          "};"
        ].join("\n")
      );
      const preloadOption = `--require="${preload.replaceAll("\\", "/")}"`;
      process.env.NODE_OPTIONS =
        previousNodeOptions ?
          `${previousNodeOptions} ${preloadOption}`
        : preloadOption;
      vi.resetModules();
      const mod = await import("./rad.js");
      fs.mkdirSync(path.dirname(mod.MANAGED_RAD_PATH), { recursive: true });
      fs.copyFileSync(process.execPath, mod.MANAGED_RAD_PATH);
      writeManagedBicepStub();

      await expect(mod.ensureRadBinary()).resolves.toBe(mod.MANAGED_RAD_PATH);
      expect(fs.statSync(mod.MANAGED_RAD_PATH).size).toBe(
        fs.statSync(process.execPath).size
      );
    } finally {
      if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previousNodeOptions;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("shares an in-flight resolution and reuses its cached binary on later calls", async () => {
    process.env.RADIUS_RAD_BINARY = process.execPath;
    process.env.RADIUS_RAD_SKIP_VERSION_CHECK = "1";
    vi.resetModules();
    const mod = await import("./rad.js");
    writeManagedBicepStub();

    const first = mod.ensureRadBinary();
    const second = mod.ensureRadBinary();
    expect(second).toBe(first);
    await expect(Promise.all([first, second])).resolves.toEqual([
      process.execPath,
      process.execPath
    ]);
    await expect(mod.ensureRadBinary()).resolves.toBe(process.execPath);
  });
});

// spawnRad drives a real child process, so the fake `rad` is an executable
// shebang script; that only works on POSIX. Skip (don't drop) on Windows.
const describeSpawn = process.platform === "win32" ? describe.skip : describe;
describeSpawn("spawnRad", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "spawnrad-"));
  });
  afterEach(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  });

  function fakeRad(body: string): string {
    const p = path.join(dir, "rad");
    fs.writeFileSync(p, `#!/usr/bin/env node\n${body}\n`, "utf8");
    fs.chmodSync(p, 0o755);
    return p;
  }

  it("resolves with stdout/stderr on a zero exit", async () => {
    const bin = fakeRad(
      `process.stdout.write("out");process.stderr.write("err");process.exit(0);`
    );
    const { stdout, stderr } = await spawnRad(bin, ["x"], { timeout: 5000 });
    expect(stdout).toBe("out");
    expect(stderr).toBe("err");
  });

  it("rejects with the exit code and both streams on a non-zero exit", async () => {
    // rad prints BCP* compile errors to stdout, so stdout must survive on the error.
    const bin = fakeRad(`process.stdout.write("BCP204 boom");process.exit(3);`);
    await expect(
      spawnRad(bin, ["x"], { timeout: 5000, label: "rad bicep publish" })
    ).rejects.toMatchObject({
      message: expect.stringContaining("rad bicep publish exited with code 3"),
      stdout: "BCP204 boom"
    });
  });

  it("rejects with a timeout when the process does not exit", async () => {
    const bin = fakeRad(`setTimeout(() => {}, 60000);`);
    await expect(
      spawnRad(bin, ["x"], { timeout: 300, label: "rad bicep publish" })
    ).rejects.toThrow(/timed out after 300ms/);
  }, 10000);

  it("rejects when the binary cannot be spawned", async () => {
    await expect(
      spawnRad(path.join(dir, "does-not-exist"), ["x"], { timeout: 2000 })
    ).rejects.toBeInstanceOf(Error);
  });
});

describe("managed rad process options", () => {
  it("keeps Windows processes in the caller job with hidden windows and piped output", () => {
    expect(radSpawnOptions("win32")).toEqual({
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: false
    });
  });

  it.each<NodeJS.Platform>(["darwin", "linux"])(
    "keeps a detached process group on %s for tree cancellation",
    (platform) => {
      expect(radSpawnOptions(platform)).toEqual({
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: true
      });
    }
  );
});

describe("saveGraphJson", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rad-save-"));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("writes the raw bytes verbatim, creating parent directories", () => {
    const dest = path.join(tmp, ".radius", "app-graph.json");
    const raw = '{"resources":[{"id":"a"}]}';
    saveGraphJson(dest, raw);
    expect(fs.readFileSync(dest, "utf8")).toBe(raw);
  });

  it("logs and swallows errors instead of throwing", () => {
    // A directory where the file should go makes writeFileSync fail.
    const dest = path.join(tmp, "collide");
    fs.mkdirSync(dest);
    const messages: string[] = [];
    expect(() =>
      saveGraphJson(dest, "{}", (m) => messages.push(m))
    ).not.toThrow();
    expect(messages.some((m) => m.includes("could not save"))).toBe(true);
  });
});

describe("normalizeSha256", () => {
  it("strips the sha256: prefix and lowercases", () => {
    expect(normalizeSha256("sha256:ABCDEF")).toBe("abcdef");
  });

  it("accepts a bare hex value", () => {
    expect(normalizeSha256("ABCDEF")).toBe("abcdef");
  });

  it("trims surrounding whitespace", () => {
    expect(normalizeSha256("  sha256:abc123  ")).toBe("abc123");
  });

  it("returns empty string for nullish or empty input", () => {
    expect(normalizeSha256(undefined)).toBe("");
    expect(normalizeSha256(null)).toBe("");
    expect(normalizeSha256("")).toBe("");
  });
});

describe("expectedDigest", () => {
  const ASSET = "rad_linux_amd64";
  const publishedHex = "a".repeat(64);
  const pinnedHex = "b".repeat(64);
  const assets = [{ name: ASSET, digest: `sha256:${publishedHex}` }];
  let savedPin: string | undefined;

  beforeEach(() => {
    savedPin = process.env.RADIUS_RAD_SHA256;
    delete process.env.RADIUS_RAD_SHA256;
  });

  afterEach(() => {
    if (savedPin === undefined) delete process.env.RADIUS_RAD_SHA256;
    else process.env.RADIUS_RAD_SHA256 = savedPin;
  });

  it("uses the GitHub-published asset digest by default", () => {
    expect(expectedDigest(assets, ASSET, "v1.2.3")).toEqual({
      hex: publishedHex,
      source: "GitHub release digest"
    });
  });

  it("prefers an explicit RADIUS_RAD_SHA256 pin over the published digest", () => {
    process.env.RADIUS_RAD_SHA256 = `sha256:${pinnedHex.toUpperCase()}`;
    expect(expectedDigest(assets, ASSET, "v1.2.3")).toEqual({
      hex: pinnedHex,
      source: "RADIUS_RAD_SHA256"
    });
  });

  it("returns null when no pin and no published digest are available", () => {
    // e.g. the matched asset carries no digest field — download proceeds
    // without verification.
    expect(expectedDigest([{ name: ASSET }], ASSET, "v1.2.3")).toBeNull();
  });

  it("returns null when the asset is missing from the release", () => {
    expect(expectedDigest([], ASSET, "v1.2.3")).toBeNull();
  });

  it("still resolves the pin when the asset is missing entirely", () => {
    process.env.RADIUS_RAD_SHA256 = pinnedHex;
    expect(expectedDigest([], ASSET, "v1.2.3")).toEqual({
      hex: pinnedHex,
      source: "RADIUS_RAD_SHA256"
    });
  });
});

describe("tryAcquireLock", () => {
  let tmp: string;
  let lockPath: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rad-lock-"));
    lockPath = path.join(tmp, "rad.download.lock");
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("acquires a free lock and returns a release function that removes it", () => {
    const release = tryAcquireLock(lockPath);
    expect(typeof release).toBe("function");
    expect(fs.existsSync(lockPath)).toBe(true);
    release?.();
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("writes the current pid into the lock file", () => {
    const release = tryAcquireLock(lockPath);
    try {
      expect(fs.readFileSync(lockPath, "utf8")).toBe(String(process.pid));
    } finally {
      release?.();
    }
  });

  it("returns null when a fresh lock is already held", () => {
    const release = tryAcquireLock(lockPath);
    try {
      expect(tryAcquireLock(lockPath)).toBeNull();
    } finally {
      release?.();
    }
  });

  it("reaps a stale lock and re-acquires it", () => {
    // Simulate a lock left by a crashed peer: create it, then backdate its mtime
    // well past the staleness threshold (5 minutes).
    fs.writeFileSync(lockPath, "99999");
    const stale = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(lockPath, stale, stale);

    const release = tryAcquireLock(lockPath);
    expect(typeof release).toBe("function");
    // The reaped lock is now owned by us (our pid), not the crashed peer.
    expect(fs.readFileSync(lockPath, "utf8")).toBe(String(process.pid));
    release?.();
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("lets a lock be re-acquired after it is released", () => {
    tryAcquireLock(lockPath)?.();
    const second = tryAcquireLock(lockPath);
    expect(typeof second).toBe("function");
    second?.();
  });
});

describe("radBinaryRelease", () => {
  it("resolves to null (never throws) when the binary path does not exist", async () => {
    const missing = path.join(
      os.tmpdir(),
      "definitely-not-rad",
      `rad-${Date.now()}`
    );
    await expect(
      radBinaryRelease(missing, { timeout: 2000 })
    ).resolves.toBeNull();
  });

  it("drains stderr beyond the pipe buffer while reading the release", async () => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "rad-version-stderr-")
    );
    const preload = path.join(directory, "fake-rad.cjs");
    const previousNodeOptions = process.env.NODE_OPTIONS;
    fs.writeFileSync(
      preload,
      [
        'require("node:module").runMain = () => {};',
        'process.stderr.write("x".repeat(2 * 1024 * 1024), () => {',
        '  process.stdout.write(JSON.stringify({ release: "v0.60.0", commit: "abc" }), () => {',
        "    process.exit(0);",
        "  });",
        "});"
      ].join("\n"),
      "utf8"
    );
    const preloadOption = `--require="${preload.replaceAll("\\", "/")}"`;
    process.env.NODE_OPTIONS =
      previousNodeOptions ?
        `${previousNodeOptions} ${preloadOption}`
      : preloadOption;

    try {
      await expect(
        radBinaryRelease(process.execPath, { timeout: 5000 })
      ).resolves.toBe("v0.60.0");
    } finally {
      if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previousNodeOptions;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("terminates a version command that exceeds its timeout", async () => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "rad-version-hang-")
    );
    const preload = path.join(directory, "fake-rad.cjs");
    const previousNodeOptions = process.env.NODE_OPTIONS;
    fs.writeFileSync(
      preload,
      [
        'require("node:module").runMain = () => {',
        "  setInterval(() => {}, 5000);",
        "};"
      ].join("\n")
    );
    const preloadOption = `--require="${preload.replaceAll("\\", "/")}"`;
    process.env.NODE_OPTIONS =
      previousNodeOptions ?
        `${previousNodeOptions} ${preloadOption}`
      : preloadOption;

    try {
      await expect(
        radBinaryRelease(process.execPath, { timeout: 50 })
      ).resolves.toBeNull();
    } finally {
      if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previousNodeOptions;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

// These reconciliation tests write executable shebang scripts and spawn them as
// a fake `rad`, which only works on POSIX. Skip (don't silently drop) on Windows
// so the suite still registers tests rather than erroring as empty.
const describeReconcile =
  process.platform === "win32" ? describe.skip : describe;
describeReconcile("ensureRadBinary version reconciliation", () => {
  const RELEASES_API = `https://api.github.com/repos/radius-project/radius/releases/tags/${RADIUS_RELEASE_TAG}`;
  const savedEnv: Record<string, string | undefined> = {};

  // ensureRadBinary caches its resolved path per module, so each test loads a
  // fresh module to exercise the reconcile path.
  async function freshEnsureRadBinary(
    options?: Parameters<typeof ensureRadBinary>[0]
  ): Promise<string> {
    vi.resetModules();
    const mod = await import("./rad.js");
    return mod.ensureRadBinary(options);
  }

  function writeFakeRad(dest: string, version: string): void {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(
      dest,
      `#!/usr/bin/env node
if (process.argv.includes("version")) {
  process.stdout.write(JSON.stringify({ version: "${version}", release: "${version}" }));
}
`,
      "utf8"
    );
    fs.chmodSync(dest, 0o755);
  }

  beforeEach(() => {
    savedEnv.RADIUS_RAD_BINARY = process.env.RADIUS_RAD_BINARY;
    savedEnv.RADIUS_RAD_SKIP_VERSION_CHECK =
      process.env.RADIUS_RAD_SKIP_VERSION_CHECK;
    resetManagedBin();
    writeManagedBicepStub();
  });

  afterEach(() => {
    if (savedEnv.RADIUS_RAD_BINARY === undefined)
      delete process.env.RADIUS_RAD_BINARY;
    else process.env.RADIUS_RAD_BINARY = savedEnv.RADIUS_RAD_BINARY;
    if (savedEnv.RADIUS_RAD_SKIP_VERSION_CHECK === undefined)
      delete process.env.RADIUS_RAD_SKIP_VERSION_CHECK;
    else
      process.env.RADIUS_RAD_SKIP_VERSION_CHECK =
        savedEnv.RADIUS_RAD_SKIP_VERSION_CHECK;
    resetManagedBin();
    vi.restoreAllMocks();
  });

  const fakeRadSource = (version: string) => `#!/usr/bin/env node
if (process.argv.includes("version")) {
  process.stdout.write(JSON.stringify({ version: "${version}", release: "${version}" }));
}
`;

  function mockPinnedRelease(calls: string[]): string {
    const asset = releaseAsset();
    const downloadUrl = `https://github.com/radius-project/radius/releases/download/${RADIUS_RELEASE_TAG}/${asset}`;
    mockHttpsGet(
      {
        [RELEASES_API]: {
          body: JSON.stringify({
            tag_name: RADIUS_RELEASE_TAG,
            assets: [{ name: asset, digest: "" }]
          })
        },
        [downloadUrl]: { body: fakeRadSource(RADIUS_RELEASE_TAG) }
      },
      calls
    );
    return downloadUrl;
  }

  it.each([
    ["older", "v0.1.0"],
    ["newer", "v99.0.0"],
    ["unparseable", "edge"],
    ["prerelease", `${RADIUS_RELEASE_TAG}-rc.1`]
  ])(
    "replaces a %s managed binary with the pinned release",
    async (_label, installed) => {
      delete process.env.RADIUS_RAD_BINARY;
      writeFakeRad(MANAGED_RAD_PATH, installed);

      const calls: string[] = [];
      const downloadUrl = mockPinnedRelease(calls);

      const logs: string[] = [];
      const resolved = await freshEnsureRadBinary({ log: (m) => logs.push(m) });

      expect(resolved).toBe(MANAGED_RAD_PATH);
      expect(calls).toContain(RELEASES_API);
      expect(calls).toContain(downloadUrl);
      expect(logs.some((m) => m.includes("pinned release"))).toBe(true);
      await expect(radBinaryRelease(MANAGED_RAD_PATH)).resolves.toBe(
        RADIUS_RELEASE_TAG
      );
    }
  );

  it("keeps a managed binary that already matches the pinned release without network calls", async () => {
    delete process.env.RADIUS_RAD_BINARY;
    writeFakeRad(MANAGED_RAD_PATH, RADIUS_RELEASE_TAG);

    const calls: string[] = [];
    mockHttpsGet({}, calls);
    const resolved = await freshEnsureRadBinary();

    expect(resolved).toBe(MANAGED_RAD_PATH);
    expect(calls).toEqual([]);
  });

  it("keeps the installed binary and reports HTTP 404 when the pinned tag is missing", async () => {
    delete process.env.RADIUS_RAD_BINARY;
    writeFakeRad(MANAGED_RAD_PATH, "v0.1.0");

    const calls: string[] = [];
    mockHttpsGet(
      { [RELEASES_API]: { statusCode: 404, body: '{"message":"Not Found"}' } },
      calls
    );
    const logs: string[] = [];
    const resolved = await freshEnsureRadBinary({ log: (m) => logs.push(m) });

    expect(resolved).toBe(MANAGED_RAD_PATH);
    expect(calls).toEqual([RELEASES_API]);
    expect(logs).toContain(
      `Could not install rad ${RADIUS_RELEASE_TAG} (GET ${RELEASES_API} failed: HTTP 404); using v0.1.0.`
    );
    await expect(radBinaryRelease(MANAGED_RAD_PATH)).resolves.toBe("v0.1.0");
  });

  it.each([
    ["older", "v0.1.0"],
    ["newer", "v99.0.0"],
    ["unparseable", "edge"],
    ["prerelease", `${RADIUS_RELEASE_TAG}-rc.1`]
  ])(
    "warns but never replaces or rejects a %s RADIUS_RAD_BINARY",
    async (_label, installed) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rad-override-"));
      const override = path.join(tmp, "rad");
      writeFakeRad(override, installed);
      process.env.RADIUS_RAD_BINARY = override;

      const calls: string[] = [];
      mockHttpsGet({}, calls);

      const logs: string[] = [];
      const resolved = await freshEnsureRadBinary({ log: (m) => logs.push(m) });

      expect(resolved).toBe(override);
      expect(calls).toEqual([]);
      expect(
        logs.some(
          (m) =>
            m.includes("RADIUS_RAD_BINARY") &&
            m.includes(RADIUS_RELEASE_TAG) &&
            m.includes("using it anyway")
        )
      ).toBe(true);

      fs.rmSync(tmp, { recursive: true, force: true });
    }
  );

  it("does not warn when RADIUS_RAD_BINARY matches the pinned release", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rad-override-match-"));
    const override = path.join(tmp, "rad");
    writeFakeRad(override, RADIUS_RELEASE_TAG);
    process.env.RADIUS_RAD_BINARY = override;

    const logs: string[] = [];
    const resolved = await freshEnsureRadBinary({ log: (m) => logs.push(m) });

    expect(resolved).toBe(override);
    expect(logs.some((m) => m.includes("using it anyway"))).toBe(false);

    fs.rmSync(tmp, { recursive: true, force: true });
  });
  it("skips the version check network call when RADIUS_RAD_SKIP_VERSION_CHECK is set", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rad-skip-check-"));
    const override = path.join(tmp, "rad");
    writeFakeRad(override, "v0.1.0");
    process.env.RADIUS_RAD_BINARY = override;
    process.env.RADIUS_RAD_SKIP_VERSION_CHECK = "1";

    const calls: string[] = [];
    mockHttpsGet({}, calls);
    const resolved = await freshEnsureRadBinary();

    expect(resolved).toBe(override);
    expect(calls).toEqual([]);

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
