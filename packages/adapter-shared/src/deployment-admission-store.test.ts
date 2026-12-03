import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import { mkdtemp, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDeploymentAdmissionStore } from "./deployment-admission-store.js";

const key = { host: "github.com", repositoryId: 42, environment: "prod" };
const record = {
  correlation: "dep-fixture",
  account: "fixture-user",
  application: "fixture-app",
  environment: "prod",
  deploymentId: "7",
  approvedRunId: 17,
  startedAt: 123
};
const failure = (code: string) => Object.assign(new Error(code), { code });

describe("host-local deployment admission", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "radius-deployment-admission-"));
  });

  afterEach(async () => {
    await rm(root, { force: true, recursive: true });
  });

  it("admits only one owner and retains the record across store reconstruction", async () => {
    const alias = { ...key, host: "GITHUB.COM", environment: "Prod" };
    const first = createDeploymentAdmissionStore(root);
    const second = createDeploymentAdmissionStore(root);
    expect(await first.read(key)).toBeNull();
    const results = await Promise.all([
      first.acquire(key, record),
      second.acquire(alias, record)
    ]);
    const winners = results.filter((result) => result !== null);
    expect(winners).toHaveLength(1);
    expect(await createDeploymentAdmissionStore(root).read(alias)).toEqual(
      winners[0]
    );
    expect(
      await first.acquire({ ...key, repositoryId: 43 }, record)
    ).not.toBeNull();
  });

  it("does not let a stale owner release a replacement", async () => {
    const store = createDeploymentAdmissionStore(root);
    const first = await store.acquire(key, record);
    if (!first) throw new Error("Fixture could not acquire admission.");
    expect(await store.release(key, first.nonce, "reserved")).toBe(true);
    const replacement = await store.acquire(key, record);
    expect(replacement).not.toBeNull();
    expect(await store.release(key, first.nonce, "reserved")).toBe(false);
    expect(await store.read(key)).toEqual(replacement);
  });

  it.skipIf(process.platform === "win32")(
    "retains validated boot evidence across POSIX store reconstruction",
    async () => {
      const ownerBootId = "linux:11111111-2222-3333-4444-555555555555";
      const first = createDeploymentAdmissionStore(root);
      await expect(
        first.acquire(key, { ...record, ownerBootId: "linux:bad" })
      ).rejects.toThrow("Invalid deployment admission");
      await first.acquire(key, { ...record, ownerBootId });
      await expect(
        createDeploymentAdmissionStore(root).read(key)
      ).resolves.toMatchObject({ record: { ownerBootId } });
    }
  );

  it("allows exactly one winner when revocation races with issuance", async () => {
    const owner = createDeploymentAdmissionStore(root);
    const recovery = createDeploymentAdmissionStore(root);
    const lease = await owner.acquire(key, record);
    if (!lease) throw new Error("Missing test reservation");
    const [armed, revoked] = await Promise.allSettled([
      owner.arm(key, lease.nonce, "reserved", "issued"),
      recovery.release(key, lease.nonce, "reserved")
    ]);
    expect(
      [armed, revoked].filter(
        (result) => result.status === "fulfilled" && result.value
      )
    ).toHaveLength(1);
    if (armed.status === "fulfilled" && armed.value) {
      expect(await owner.read(key)).toMatchObject({ phase: "issued" });
      expect(await recovery.release(key, lease.nonce, "reserved")).toBe(false);
    } else {
      expect(await owner.read(key)).toBeNull();
      expect(await owner.arm(key, lease.nonce, "reserved", "issued")).toBe(
        false
      );
    }
  });

  it("does not revoke a reservation armed after the release read", async () => {
    const owner = createDeploymentAdmissionStore(root);
    const lease = await owner.acquire(key, record);
    if (!lease) throw new Error("Missing test reservation");
    const recovery = createDeploymentAdmissionStore(root, {
      ...fs,
      unlink: async (path) => {
        expect(await owner.arm(key, lease.nonce, "reserved", "issued")).toBe(
          true
        );
        return fs.unlink(path);
      }
    });

    await expect(recovery.release(key, lease.nonce, "reserved")).resolves.toBe(
      false
    );
    await expect(owner.read(key)).resolves.toMatchObject({
      nonce: lease.nonce,
      phase: "issued"
    });
  });

  it("does not allow revocation after preparation has been durably authorized", async () => {
    const store = createDeploymentAdmissionStore(root);
    const lease = await store.acquire(key, record);
    if (!lease) throw new Error("Missing test reservation");
    expect(await store.arm(key, lease.nonce, "reserved", "preparing")).toBe(
      true
    );
    expect(await store.release(key, lease.nonce, "reserved")).toBe(false);
    expect(await store.arm(key, lease.nonce, "preparing", "issued")).toBe(true);
    expect(await store.read(key)).toMatchObject({ phase: "issued" });
  });

  it("keeps the winning admission after both competing processes exit", async () => {
    const module = join(root, "store.mjs");
    await build({
      entryPoints: [
        fileURLToPath(
          new URL("./deployment-admission-store.ts", import.meta.url)
        )
      ],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile: module
    });
    const source = pathToFileURL(module).href;
    const run = promisify(execFile);
    const acquire = () =>
      run(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const [source, root, key, record] = process.argv.slice(1);
          const {createDeploymentAdmissionStore} = await import(source);
          const lease = await createDeploymentAdmissionStore(root).acquire(
            JSON.parse(key), JSON.parse(record)
          );
          process.stdout.write(JSON.stringify(lease));`,
          source,
          root,
          JSON.stringify(key),
          JSON.stringify(record)
        ],
        { windowsHide: true }
      );
    const results = await Promise.all([acquire(), acquire()]);
    const store = createDeploymentAdmissionStore(root);
    const remaining = await store.read(key);
    expect(remaining).toMatchObject({ record });
    expect(results.map(({ stdout }) => stdout)).toEqual(
      expect.arrayContaining(["null", JSON.stringify(remaining)])
    );
    expect(await store.acquire(key, record)).toBeNull();
  });

  it("keeps a corrupt or incomplete admission blocked", async () => {
    const store = createDeploymentAdmissionStore(root);
    const lease = await store.acquire(key, record);
    if (!lease) throw new Error("Fixture could not acquire admission.");
    const [directory] = await readdir(root);
    if (!directory) throw new Error("Fixture admission directory is missing.");
    const file = join(root, directory, `${lease.nonce}.reserved`);
    await writeFile(file, '{"version":2,"record":');
    await expect(store.read(key)).rejects.toThrow();
    expect(await store.acquire(key, record)).toBeNull();
    await writeFile(file, JSON.stringify({ version: 1, record }));
    await expect(store.read(key)).rejects.toThrow("remains blocked");
    expect(await store.acquire(key, record)).toBeNull();
    await writeFile(
      file,
      JSON.stringify({ version: 2, record: { ...record, environment: "qa" } })
    );
    await expect(store.read(key)).rejects.toThrow("remains blocked");
    await unlink(file);
    await writeFile(join(root, directory, "not-a-nonce"), "");
    await expect(store.read(key)).rejects.toThrow("incomplete");
    await unlink(join(root, directory, "not-a-nonce"));
    await expect(store.read(key)).resolves.toBeNull();
    const next = await store.acquire(key, record);
    if (process.platform === "win32") expect(next).toBeNull();
    else expect(next).not.toBeNull();
  });

  it("reports unavailable storage rather than treating it as an empty store", async () => {
    const unusableRoot = join(root, "regular-file");
    await writeFile(unusableRoot, "");
    const store = createDeploymentAdmissionStore(unusableRoot);
    await expect(store.acquire(key, record)).rejects.toThrow();
    await expect(store.read(key)).rejects.toThrow();
  });

  it("refuses an unverified repository or an admission for a different environment", async () => {
    const store = createDeploymentAdmissionStore(root);
    await expect(store.read({ ...key, repositoryId: 0 })).rejects.toThrow(
      "verified target"
    );
    await expect(
      store.acquire(key, { ...record, environment: "other" })
    ).rejects.toThrow("Invalid deployment admission");
    await expect(store.read(key)).resolves.toBeNull();
  });

  it("does not use an invalid nonce to release an existing admission", async () => {
    const store = createDeploymentAdmissionStore(root);
    const lease = await store.acquire(key, record);
    await expect(
      store.release(key, "../elsewhere", "reserved")
    ).rejects.toThrow("Invalid admission nonce");
    expect(await store.read(key)).toEqual(lease);
  });

  it.each([
    ["a delete without a deployment ID", { approvedRunId: 17 }],
    ["a delete without a run ID", { deploymentId: "7" }],
    [
      "a delete with an invalid deployment ID",
      { deploymentId: "0", approvedRunId: 17 }
    ],
    [
      "a delete with an invalid run ID",
      { deploymentId: "7", approvedRunId: 0 }
    ],
    ["a deploy with an unrecognized workflow", { workflow: "untrusted.yml" }]
  ] as const)(
    "refuses to acquire a durable admission for %s",
    async (_label, binding) => {
      const store = createDeploymentAdmissionStore(root);
      await expect(
        store.acquire(key, {
          correlation: "dep-invalid",
          account: record.account,
          application: record.application,
          environment: record.environment,
          startedAt: record.startedAt,
          ...binding
        })
      ).rejects.toThrow("Invalid deployment admission");
      await expect(store.read(key)).resolves.toBeNull();
    }
  );

  it("treats a not-yet-created store as empty and creates it on acquisition", async () => {
    const store = createDeploymentAdmissionStore(join(root, "first-use"));
    await expect(store.read(key)).resolves.toBeNull();
    const lease = await store.acquire(key, record);
    expect(lease).not.toBeNull();
    await expect(store.read(key)).resolves.toEqual(lease);
  });

  it.each(["ENOTEMPTY", "EEXIST", "EPERM"])(
    "keeps the existing record and cleans staging after a contended %s rename",
    async (code) => {
      const owner = createDeploymentAdmissionStore(root);
      const lease = await owner.acquire(key, record);
      const contender = createDeploymentAdmissionStore(root, {
        ...fs,
        rename: async () => {
          throw failure(code);
        }
      });
      await expect(contender.acquire(key, record)).resolves.toBeNull();
      expect(await owner.read(key)).toEqual(lease);
      expect(await readdir(root)).toHaveLength(1);
    }
  );

  it.each([
    ["missing destination", "ENOENT", "EPERM"],
    ["stat failed", "EACCES", "EACCES"]
  ])(
    "propagates a failed rename with %s",
    async (_label, statCode, expected) => {
      const store = createDeploymentAdmissionStore(root, {
        ...fs,
        rename: async () => {
          throw failure("EPERM");
        },
        stat: async () => {
          throw failure(statCode);
        }
      });
      await expect(store.acquire(key, record)).rejects.toMatchObject({
        code: expected
      });
      expect(await readdir(root)).toEqual([]);
    }
  );

  it("preserves the original error when opening the staging file failed", async () => {
    const store = createDeploymentAdmissionStore(root, {
      ...fs,
      open: async () => {
        throw failure("ENOSPC");
      }
    });
    await expect(store.acquire(key, record)).rejects.toMatchObject({
      code: "ENOSPC"
    });
    expect(await readdir(root)).toEqual([]);
  });

  it
    .skipIf(process.platform === "win32")
    .each(["staging", "ancestor", "published"] as const)(
    "does not grant admission when syncing the %s directory fails",
    async (when) => {
      const resolved = await fs.realpath(root);
      let failed = false;
      const store = createDeploymentAdmissionStore(
        root,
        {
          ...fs,
          open: async (path, flags, mode) => {
            const handle = await fs.open(path, flags, mode);
            if (
              !failed &&
              flags === "r" &&
              (when === "staging" ? String(path).includes(".stage-")
              : when === "ancestor" ? path === dirname(resolved)
              : path === resolved)
            )
              handle.sync = async () => {
                failed = true;
                throw failure("EIO");
              };
            return handle;
          }
        },
        dirname(resolved)
      );
      await expect(store.acquire(key, record)).rejects.toMatchObject({
        code: "EIO"
      });
      const restarted = createDeploymentAdmissionStore(root);
      expect(await restarted.read(key)).toBeNull();
      expect(await readdir(root)).toEqual([]);
      await expect(restarted.acquire(key, record)).resolves.toMatchObject({
        record
      });
    }
  );

  it.skipIf(process.platform === "win32")(
    "keeps a visible phase change blocked if the arm durability barrier fails",
    async () => {
      const owner = createDeploymentAdmissionStore(root, undefined, root);
      const lease = await owner.acquire(key, record);
      if (!lease) throw new Error("Missing test admission.");
      const broken = createDeploymentAdmissionStore(
        root,
        {
          ...fs,
          open: async (path, flags, mode) => {
            const handle = await fs.open(path, flags, mode);
            handle.sync = async () => {
              throw failure("EIO");
            };
            return handle;
          }
        },
        root
      );
      await expect(
        broken.arm(key, lease.nonce, "reserved", "issued")
      ).rejects.toMatchObject({ code: "EIO" });
      expect(await owner.read(key)).toMatchObject({ phase: "issued" });
      expect(await owner.release(key, lease.nonce, "reserved")).toBe(false);
      expect(await owner.acquire(key, record)).toBeNull();
    }
  );

  it.skipIf(process.platform === "win32").each(["record", "parent"] as const)(
    "does not report successful retirement after the %s barrier fails and flushes a successor",
    async (barrier) => {
      const directory = await fs.realpath(root);
      const owner = createDeploymentAdmissionStore(
        directory,
        undefined,
        directory
      );
      const lease = await owner.acquire(key, record);
      if (!lease) throw new Error("Missing test admission.");
      const broken = createDeploymentAdmissionStore(
        directory,
        {
          ...fs,
          open: async (path, flags, mode) => {
            const handle = await fs.open(path, flags, mode);
            if ((barrier === "parent") === (path === directory))
              handle.sync = async () => {
                throw failure("EIO");
              };
            return handle;
          }
        },
        directory
      );
      await expect(
        broken.release(key, lease.nonce, "reserved")
      ).rejects.toMatchObject({ code: "EIO" });
      const observed: string[] = [];
      const next = createDeploymentAdmissionStore(
        directory,
        {
          ...fs,
          open: async (path, flags, mode) => {
            const handle = await fs.open(path, flags, mode);
            const sync = handle.sync.bind(handle);
            handle.sync = async () => {
              observed.push(String(path));
              await sync();
            };
            return handle;
          }
        },
        directory
      );
      const replacement = await next.acquire(key, record);
      expect(replacement?.nonce).not.toBe(lease.nonce);
      expect(observed.at(-1)).toBe(directory);
      expect(await owner.read(key)).toEqual(replacement);
    }
  );

  it.skipIf(process.platform === "win32")(
    "reports both publication sync and reservation cleanup failures",
    async () => {
      const resolved = await fs.realpath(root);
      const store = createDeploymentAdmissionStore(
        root,
        {
          ...fs,
          open: async (path, flags, mode) => {
            const handle = await fs.open(path, flags, mode);
            if (flags === "r" && path === resolved)
              handle.sync = async () => {
                throw failure("EIO");
              };
            return handle;
          },
          unlink: async () => {
            throw failure("EACCES");
          }
        },
        dirname(resolved)
      );
      await expect(store.acquire(key, record)).rejects.toMatchObject({
        errors: [
          expect.objectContaining({ code: "EIO" }),
          expect.objectContaining({ code: "EACCES" })
        ]
      });
      expect(await store.read(key)).toMatchObject({ record });
    }
  );

  it.skipIf(process.platform === "win32")(
    "syncs publication through the stable parent without opening its ancestors",
    async () => {
      const anchor = await fs.realpath(root);
      const nested = join(anchor, "one", "two");
      const opened: string[] = [];
      const store = createDeploymentAdmissionStore(
        nested,
        {
          ...fs,
          open: async (path, flags, mode) => {
            if (flags === "r") opened.push(String(path));
            return fs.open(path, flags, mode);
          }
        },
        anchor
      );
      await expect(store.acquire(key, record)).resolves.toMatchObject({
        record
      });
      expect(opened.slice(1)).toEqual([join(anchor, "one"), anchor, nested]);
    }
  );

  it.skipIf(process.platform === "win32")(
    "refuses to publish outside the stable parent",
    async () => {
      const anchor = join(root, "home");
      await fs.mkdir(anchor);
      const store = createDeploymentAdmissionStore(
        join(root, "outside"),
        fs,
        anchor
      );
      await expect(store.acquire(key, record)).rejects.toThrow(
        "outside its stable parent"
      );
      expect(await store.read(key)).toBeNull();
    }
  );

  it.each(["unlink", "rmdir"] as const)(
    "reports a staging %s failure",
    async (syscall) => {
      const store = createDeploymentAdmissionStore(root, {
        ...fs,
        rename: async () => {
          throw failure("ENOTEMPTY");
        },
        ...(syscall === "unlink" ?
          {
            unlink: async () => {
              throw failure("EACCES");
            }
          }
        : {
            rmdir: async (path: Parameters<typeof fs.rmdir>[0]) => {
              if (String(path).includes(".stage-")) throw failure("EACCES");
              return fs.rmdir(path);
            }
          })
      });
      await expect(store.acquire(key, record)).rejects.toMatchObject({
        code: "EACCES"
      });
      expect(await store.read(key)).toBeNull();
    }
  );

  it("reports a non-directory root even when the child lookup reports ENOENT", async () => {
    const file = join(root, "regular-file");
    await writeFile(file, "");
    const store = createDeploymentAdmissionStore(file, {
      ...fs,
      readdir: async () => {
        throw failure("ENOENT");
      }
    });

    await expect(store.read(key)).rejects.toThrow("not a directory");
  });

  it("does not mistake an unreadable admission root for an absent reservation", async () => {
    const store = createDeploymentAdmissionStore(root, {
      ...fs,
      stat: async () => {
        throw failure("EACCES");
      }
    });
    await expect(store.read(key)).rejects.toMatchObject({ code: "EACCES" });
  });

  it.each(["ENOENT", "EACCES"])(
    "does not grant authority when reading a visible reservation fails with %s",
    async (code) => {
      const owner = createDeploymentAdmissionStore(root);
      const lease = await owner.acquire(key, record);
      if (!lease) throw new Error("Missing test admission.");
      const observer = createDeploymentAdmissionStore(root, {
        ...fs,
        readFile: async () => {
          throw failure(code);
        }
      });
      if (code === "ENOENT")
        await expect(observer.read(key)).rejects.toThrow(
          "changed while reading"
        );
      else await expect(observer.read(key)).rejects.toMatchObject({ code });
      expect(await owner.read(key)).toEqual(lease);
    }
  );

  it("reports an unexpected transition failure without returning issuance authority", async () => {
    const owner = createDeploymentAdmissionStore(root);
    const lease = await owner.acquire(key, record);
    if (!lease) throw new Error("Missing test admission.");
    const observer = createDeploymentAdmissionStore(root, {
      ...fs,
      rename: async () => {
        throw failure("EIO");
      }
    });
    await expect(
      observer.arm(key, lease.nonce, "reserved", "issued")
    ).rejects.toMatchObject({ code: "EIO" });
    await expect(
      observer.arm(key, "invalid", "reserved", "issued")
    ).rejects.toThrow("Invalid admission nonce");
    expect(await owner.read(key)).toEqual(lease);
  });
  it("does not arm a reservation retired after the phase was read", async () => {
    const owner = createDeploymentAdmissionStore(root);
    const lease = await owner.acquire(key, record);
    if (!lease) throw new Error("Missing test admission.");
    const observer = createDeploymentAdmissionStore(root, {
      ...fs,
      rename: async (from, to) => {
        expect(await owner.release(key, lease.nonce, "reserved")).toBe(true);
        await fs.rename(from, to);
      }
    });
    await expect(
      observer.arm(key, lease.nonce, "reserved", "issued")
    ).resolves.toBe(false);
    expect(await owner.read(key)).toBeNull();
  });

  it("does not remove a successor that replaced the empty reservation directory", async () => {
    const owner = createDeploymentAdmissionStore(root);
    const lease = await owner.acquire(key, record);
    if (!lease) throw new Error("Missing test admission.");
    const successor = { ...record, correlation: "dep-replacement" };
    const observer = createDeploymentAdmissionStore(root, {
      ...fs,
      rmdir: async (path) => {
        // Windows cannot rename over an empty directory, so model the
        // successor's publication after the kernel removed the empty one.
        if (process.platform === "win32") await fs.rmdir(path);
        expect(await owner.acquire(key, successor)).not.toBeNull();
        await fs.rmdir(path);
      }
    });
    await expect(observer.release(key, lease.nonce, "reserved")).resolves.toBe(
      true
    );
    expect(await owner.read(key)).toMatchObject({ record: successor });
  });

  it("keeps the lease when nonce removal is denied", async () => {
    const store = createDeploymentAdmissionStore(root, {
      ...fs,
      unlink: async () => {
        throw failure("EACCES");
      }
    });
    const lease = await store.acquire(key, record);
    if (!lease) throw new Error("Fixture could not acquire admission.");
    await expect(
      store.release(key, lease.nonce, "reserved")
    ).rejects.toMatchObject({
      code: "EACCES"
    });
    expect(await store.read(key)).toEqual(lease);
  });
});
