import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import { mkdtemp, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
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
    expect(await store.release(key, first.nonce)).toBe(true);
    const replacement = await store.acquire(key, record);
    expect(replacement).not.toBeNull();
    expect(await store.release(key, first.nonce)).toBe(false);
    expect(await store.read(key)).toEqual(replacement);
  });

  it("keeps the winning admission after both competing processes exit", async () => {
    const source = new URL("./deployment-admission-store.ts", import.meta.url)
      .href;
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
    const file = join(root, directory, lease.nonce);
    await writeFile(file, '{"version":1,"record":');
    await expect(store.read(key)).rejects.toThrow();
    expect(await store.acquire(key, record)).toBeNull();
    await writeFile(file, JSON.stringify({ version: 2, record }));
    await expect(store.read(key)).rejects.toThrow("remains blocked");
    expect(await store.acquire(key, record)).toBeNull();
    await writeFile(
      file,
      JSON.stringify({ version: 1, record: { ...record, environment: "qa" } })
    );
    await expect(store.read(key)).rejects.toThrow("remains blocked");
    await unlink(file);
    await writeFile(join(root, directory, "not-a-nonce"), "");
    await expect(store.read(key)).rejects.toThrow("incomplete");
    await unlink(join(root, directory, "not-a-nonce"));
    await expect(store.read(key)).resolves.toBeNull();
    expect(await store.acquire(key, record)).not.toBeNull();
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
    await expect(store.release(key, "../elsewhere")).rejects.toThrow(
      "Invalid admission nonce"
    );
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
      const store = createDeploymentAdmissionStore(
        root,
        {
          ...fs,
          open: async (path, flags, mode) => {
            const handle = await fs.open(path, flags, mode);
            if (
              flags === "r" &&
              (when === "staging" ? String(path).includes(".stage-")
              : when === "ancestor" ? path === dirname(resolved)
              : path === resolved)
            )
              handle.sync = async () => {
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

  it("keeps the lease when nonce removal is denied", async () => {
    const store = createDeploymentAdmissionStore(root, {
      ...fs,
      unlink: async () => {
        throw failure("EACCES");
      }
    });
    const lease = await store.acquire(key, record);
    if (!lease) throw new Error("Fixture could not acquire admission.");
    await expect(store.release(key, lease.nonce)).rejects.toMatchObject({
      code: "EACCES"
    });
    expect(await store.read(key)).toEqual(lease);
  });
});
