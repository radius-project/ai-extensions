import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeploymentAdmissionOwner } from "./deployment-admission-owner.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    statfs: vi.fn(actual.statfs),
    readFile: vi.fn(actual.readFile)
  };
});

describe("deployment admission owner", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "radius-o-"));
  });

  afterEach(async () => {
    await rm(root, { force: true, recursive: true });
  });

  it("reports closed and active owners using the actual local transport", async () => {
    const publisher = createDeploymentAdmissionOwner(root);
    const observer = createDeploymentAdmissionOwner(root);
    const lease = await publisher.bind();
    try {
      await expect(observer.isQuiesced(lease.nonce)).resolves.toBe(false);
    } finally {
      await lease.close();
    }
    await expect(observer.isQuiesced(lease.nonce)).resolves.toBe(true);
    await observer.cleanQuiesced(lease.nonce);
  });

  it("does not mistake an unrelated live owner for the exact nonce", async () => {
    const owner = createDeploymentAdmissionOwner(root);
    const lease = await owner.bind();
    try {
      await expect(owner.isQuiesced(randomUUID())).resolves.toBe(
        process.platform === "win32"
      );
      await expect(owner.isQuiesced(lease.nonce)).resolves.toBe(false);
    } finally {
      await lease.close();
    }
  });

  it.skipIf(process.platform === "win32")(
    "does not infer owner death when the socket pathname disappears",
    async () => {
      const owner = createDeploymentAdmissionOwner(root);
      const lease = await owner.bind();
      try {
        await unlink(join(root, lease.nonce));
        await expect(owner.isQuiesced(lease.nonce)).resolves.toBe(false);
      } finally {
        await lease.close();
      }
      await expect(owner.isQuiesced(lease.nonce)).resolves.toBe(true);
      await unlink(join(root, `${lease.nonce}.closed`));
      await expect(owner.isQuiesced(lease.nonce)).resolves.toBe(false);
    }
  );

  it.skipIf(process.platform === "win32")(
    "requires a socket or clean-close proof and reports unexpected endpoint errors",
    async () => {
      const owner = createDeploymentAdmissionOwner(root);
      const nonce = randomUUID();
      const path = join(root, nonce);
      await writeFile(path, "");
      await expect(owner.isQuiesced(nonce)).resolves.toBe(false);
      await unlink(path);
      await symlink(path, path);
      await expect(owner.isQuiesced(nonce)).rejects.toThrow(
        "Could not verify the deployment owner"
      );
      await unlink(path);
      await mkdir(`${path}.closed`);
      await expect(owner.isQuiesced(nonce)).resolves.toBe(false);
      await expect(owner.cleanQuiesced(nonce)).rejects.toMatchObject({
        code: expect.stringMatching(/^(EISDIR|EPERM)$/)
      });
    }
  );

  it("observes owner loss after a different process exits abruptly", async () => {
    const source = new URL("./deployment-admission-owner.ts", import.meta.url)
      .href;
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const [source, root] = process.argv.slice(1);
      const { createDeploymentAdmissionOwner } = await import(source);
      const lease = await createDeploymentAdmissionOwner(root).bind();
      process.stdout.write(lease.nonce + "\\n");
      setInterval(() => {}, 1000);`,
        source,
        root
      ],
      { stdio: ["ignore", "pipe", "inherit"], windowsHide: true }
    );
    const exited = once(child, "exit");
    const observer = createDeploymentAdmissionOwner(root);
    try {
      const nonce = await Promise.race([
        once(child.stdout, "data").then(([chunk]) => String(chunk).trim()),
        exited.then(() => {
          throw new Error("Owner exited before publishing its nonce.");
        })
      ]);
      await expect(observer.isQuiesced(nonce)).resolves.toBe(false);
      child.kill("SIGKILL");
      await exited;
      await expect(observer.isQuiesced(nonce)).resolves.toBe(true);
      await observer.cleanQuiesced(nonce);
    } finally {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      await exited;
    }
  });

  it.each(["ENOENT", "EACCES", "ABORT_ERR"])(
    "checks the Windows named pipe and treats only absence as proof (%s)",
    async (code) => {
      const nonce = randomUUID();
      const error = Object.assign(new Error("Fixture transport failure"), {
        code
      });
      const owner = createDeploymentAdmissionOwner(
        undefined,
        "win32",
        async (path) => {
          expect(path).toBe(`\\\\.\\pipe\\radius-admission-${nonce}`);
          throw error;
        }
      );

      const proof = owner.isQuiesced(nonce);
      if (code === "ENOENT") await expect(proof).resolves.toBe(true);
      else await expect(proof).rejects.toMatchObject({ cause: error });
      await owner.cleanQuiesced(nonce);
    }
  );

  it.skipIf(process.platform === "win32")(
    "uses persisted Linux boot evidence without treating same-boot absence as quiescence",
    async () => {
      const original = `linux:${randomUUID()}`;
      const nonce = randomUUID();
      let boot: string | undefined = original;
      const owner = createDeploymentAdmissionOwner(
        join(root, "boots"),
        "linux",
        async () => {
          throw Object.assign(new Error("Missing socket"), { code: "ENOENT" });
        },
        async () => boot
      );
      await expect(owner.isQuiesced(nonce, original)).resolves.toBe(false);
      boot = undefined;
      await expect(owner.isQuiesced(nonce, original)).resolves.toBe(false);
      boot = "linux:corrupt";
      await expect(owner.isQuiesced(nonce, original)).resolves.toBe(false);
      boot = `linux:${randomUUID()}`;
      await expect(owner.isQuiesced(nonce, undefined)).resolves.toBe(false);
      await expect(owner.isQuiesced(nonce, "linux:corrupt")).resolves.toBe(
        false
      );
      await expect(owner.isQuiesced(nonce, original)).resolves.toBe(true);
    }
  );

  it.skipIf(process.platform !== "linux")(
    "records the Linux kernel boot ID",
    async () => {
      const owner = createDeploymentAdmissionOwner(join(root, "boots"));
      const lease = await owner.bind();
      try {
        expect(lease.ownerBootId).toBe(
          `linux:${(await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim()}`
        );
      } finally {
        await lease.close(false);
      }
    }
  );

  it
    .skipIf(process.platform === "win32")
    .each(["substituted proc mount", "missing boot ID", "malformed boot ID"])(
    "has no Linux reboot evidence with a %s",
    async (failure) => {
      const statfs = vi.mocked(fs.statfs).mockClear();
      const read = vi.mocked(fs.readFile).mockClear();
      if (failure === "substituted proc mount") {
        statfs.mockResolvedValueOnce({
          type: 0xef53,
          bsize: 4096,
          blocks: 1,
          bfree: 0,
          bavail: 0,
          files: 1,
          ffree: 0
        });
      } else if (failure === "missing boot ID") {
        statfs.mockRejectedValueOnce(
          Object.assign(new Error("Missing proc entry"), { code: "ENOENT" })
        );
      } else {
        statfs.mockResolvedValueOnce({
          type: 0x9fa0,
          bsize: 4096,
          blocks: 1,
          bfree: 0,
          bavail: 0,
          files: 1,
          ffree: 0
        });
        read.mockResolvedValueOnce("not-a-boot-id");
      }
      try {
        const owner = createDeploymentAdmissionOwner(
          join(root, "boots"),
          "linux"
        );
        const lease = await owner.bind();
        try {
          expect(lease).not.toHaveProperty("ownerBootId");
          expect(read).toHaveBeenCalledTimes(
            failure === "malformed boot ID" ? 1 : 0
          );
        } finally {
          await lease.close(false);
        }
      } finally {
        statfs.mockRestore();
        read.mockRestore();
      }
    }
  );

  it.skipIf(process.platform === "win32")(
    "fails closed if the private directory breaks during observation",
    async () => {
      const path = join(root, "sockets");
      const displaced = join(root, "displaced");
      const owner = createDeploymentAdmissionOwner(
        path,
        process.platform,
        async () => {
          await rename(path, displaced);
          await writeFile(path, "");
          throw Object.assign(new Error("Missing socket"), { code: "ENOENT" });
        }
      );
      await expect(owner.isQuiesced(randomUUID())).rejects.toMatchObject({
        code: "ENOTDIR"
      });
    }
  );

  it.skipIf(process.platform === "win32")(
    "reports a startup error if it cannot create the endpoint directory",
    async () => {
      const path = join(root, "regular-file");
      await writeFile(path, "");
      await expect(
        createDeploymentAdmissionOwner(path).bind()
      ).rejects.toMatchObject({ code: "EEXIST" });
      await expect(
        createDeploymentAdmissionOwner(join(root, "a".repeat(90))).bind()
      ).rejects.toThrow("path is too long");
      await chmod(root, 0o755);
      await expect(createDeploymentAdmissionOwner(root).bind()).rejects.toThrow(
        "not private"
      );
    }
  );
});
