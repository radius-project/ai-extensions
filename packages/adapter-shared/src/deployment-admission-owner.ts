import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  lstat,
  mkdir,
  readFile,
  statfs,
  unlink,
  writeFile
} from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";

export const admissionBootIdPattern =
  /^linux:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function readBootId(
  platform: NodeJS.Platform
): Promise<string | undefined> {
  if (platform !== "linux") return undefined;
  const path = "/proc/sys/kernel/random/boot_id";
  try {
    // Do not trust a boot ID supplied by a container's overlay mount.
    if ((await statfs(path)).type !== 0x9fa0) return undefined;
    const id = `linux:${(await readFile(path, "utf8")).trim()}`;
    return admissionBootIdPattern.test(id) ? id : undefined;
  } catch {
    // Missing boot evidence must not turn socket absence into proof.
    return undefined;
  }
}

function isCode(error: unknown, ...codes: string[]): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    codes.includes(error.code)
  );
}

async function connectToOwner(address: string): Promise<void> {
  const client = createConnection({
    path: address,
    signal: AbortSignal.timeout(1500)
  });
  try {
    await once(client, "connect");
  } finally {
    client.destroy();
  }
}

export function createDeploymentAdmissionOwner(
  root?: string,
  platform = process.platform,
  connect = connectToOwner,
  bootId = readBootId
) {
  async function privateDirectory() {
    const uid = process.getuid?.();
    if (uid === undefined)
      throw new Error("Could not verify the deployment owner user.");
    // Keep the address independent of profile spelling, profile length and
    // TMPDIR, which may change between the owner and the recovery process.
    const directory = root ?? join("/tmp", `.radius-admission-${uid}`);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0)
      throw new Error(
        "The deployment admission owner directory is not private."
      );
    return directory;
  }

  const endpoint = async (nonce: string) => {
    if (platform === "win32") return `\\\\.\\pipe\\radius-admission-${nonce}`;
    const address = join(await privateDirectory(), nonce);
    // POSIX sockaddr_un paths can be silently truncated by the platform.
    if (Buffer.byteLength(address) > 103)
      throw new Error("The deployment admission owner path is too long.");
    return address;
  };
  async function endpointExists(
    path: string,
    matches: (info: Awaited<ReturnType<typeof lstat>>) => boolean
  ) {
    try {
      return matches(await lstat(path));
    } catch (error) {
      if (isCode(error, "ENOENT")) return false;
      throw error;
    }
  }
  return {
    async bind() {
      const nonce = randomUUID();
      const ownerBootId = await bootId(platform);
      const address = await endpoint(nonce);
      const server = createServer((client) => client.destroy());
      const listening = once(server, "listening");
      server.listen(address);
      await listening;
      server.unref();
      return {
        nonce,
        ...(ownerBootId ? { ownerBootId } : {}),
        async close(preserveEvidence = true) {
          await server[Symbol.asyncDispose]();
          if (preserveEvidence && platform !== "win32") {
            // A missing pathname alone is ambiguous: a temp cleaner can unlink
            // a socket while its owner is alive.
            await writeFile(`${address}.closed`, "", {
              flag: "wx",
              mode: 0o600
            });
          }
        }
      };
    },
    async isQuiesced(nonce: string, ownerBootId?: string): Promise<boolean> {
      const address = await endpoint(nonce);
      try {
        await connect(address);
      } catch (error) {
        if (platform === "win32") {
          if (isCode(error, "ENOENT")) return true;
        } else {
          if (isCode(error, "ECONNREFUSED"))
            return endpointExists(address, (info) => info.isSocket());
          if (isCode(error, "ENOENT")) {
            if (
              ownerBootId?.startsWith(`${platform}:`) &&
              admissionBootIdPattern.test(ownerBootId)
            ) {
              const current = await bootId(platform);
              if (
                current &&
                admissionBootIdPattern.test(current) &&
                current !== ownerBootId
              )
                return true;
            }
            return endpointExists(`${address}.closed`, (info) => info.isFile());
          }
        }
        throw new Error("Could not verify the deployment owner.", {
          cause: error
        });
      }
      return false;
    },
    async cleanQuiesced(nonce: string) {
      if (platform === "win32") return;
      const address = await endpoint(nonce);
      for (const path of [address, `${address}.closed`]) {
        try {
          await unlink(path);
        } catch (error) {
          if (!isCode(error, "ENOENT")) throw error;
        }
      }
    }
  };
}
