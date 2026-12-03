import { spawnSync } from "node:child_process";
import {
  immutableDeleteBundleTag,
  renderImmutableDeleteBundle,
  resolveImmutableDeleteBundle,
  verifyDeleteBundleCommit,
  verifyDeleteBundleDraft
} from "../packages/adapter-shared/src/application-delete-revision.js";

declare const RADIUS_DELETE_BUNDLE_BUILD_SOURCE: string;

function request(path: string, allowMissing = false): unknown {
  const result = spawnSync(
    "gh",
    [
      "api",
      "--hostname",
      "github.com",
      "--method",
      "GET",
      "-H",
      "X-GitHub-Api-Version: 2022-11-28",
      path
    ],
    {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      timeout: 20_000
    }
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const error = result.stderr.trim();
    if (allowMissing && /\(HTTP 404\)$/u.test(error)) return null;
    throw new Error(
      `Unable to read ${path} with the active GitHub account: ${error}`
    );
  }
  return JSON.parse(result.stdout);
}

async function file(
  repo: string,
  path: string,
  revision: string
): Promise<string | null> {
  const data = request(
    `/repos/${repo}/contents/${path}?ref=${encodeURIComponent(revision)}`,
    true
  );
  if (data === null) return null;
  if (
    typeof data !== "object" ||
    !("type" in data) ||
    data.type !== "file" ||
    !("path" in data) ||
    data.path !== path ||
    !("encoding" in data) ||
    data.encoding !== "base64" ||
    !("content" in data) ||
    typeof data.content !== "string" ||
    !("size" in data) ||
    typeof data.size !== "number" ||
    !Number.isSafeInteger(data.size) ||
    data.size < 0
  )
    throw new Error(
      `GitHub did not return the expected file: ${repo}/${path}.`
    );
  const encoded = data.content.replace(/[\r\n]/gu, "");
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length !== data.size || bytes.toString("base64") !== encoded)
    throw new Error(
      `GitHub returned invalid base64 file content: ${repo}/${path}.`
    );
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes
    );
  } catch (error) {
    throw new Error(
      `GitHub returned invalid UTF-8 file content: ${repo}/${path}.`,
      {
        cause: error
      }
    );
  }
}

async function main(): Promise<void> {
  const [command, revision, variant, target, commit, releaseId, ...rest] =
    process.argv.slice(2);
  if (
    rest.length ||
    !revision ||
    !target ||
    (variant !== "azure" && variant !== "azure-aws") ||
    (command !== "render" &&
      command !== "verify" &&
      command !== "verify-commit" &&
      command !== "verify-draft") ||
    (command === "verify-draft" ? !commit || !releaseId
    : command === "verify-commit" ? !commit || releaseId !== undefined
    : commit !== undefined)
  )
    throw new Error(
      "Usage: immutable-delete-bundle render <source-sha> <azure|azure-aws> <default-environment>\n" +
        "       immutable-delete-bundle verify <source-sha> <azure|azure-aws> <owner/repo>\n" +
        "       immutable-delete-bundle verify-commit <source-sha> <azure|azure-aws> <owner/repo> <commit-sha>\n" +
        "       immutable-delete-bundle verify-draft <source-sha> <azure|azure-aws> <owner/repo> <commit-sha> <release-id>"
    );
  if (typeof RADIUS_DELETE_BUNDLE_BUILD_SOURCE === "undefined")
    throw new Error(
      "Build this verifier with scripts/build-immutable-delete-bundle.mjs."
    );
  if (revision !== RADIUS_DELETE_BUNDLE_BUILD_SOURCE)
    throw new Error(
      `This verifier was built for ${RADIUS_DELETE_BUNDLE_BUILD_SOURCE}, not ${revision}. Rebuild from the installed Radius source commit.`
    );
  const host = {
    read: async (path: string) => request(path),
    readRelease: async (path: string) => request(path, true),
    file
  };
  if (command === "verify-draft" && commit && releaseId) {
    await verifyDeleteBundleDraft(
      { repo: target, sourceRevision: revision, variant, commit, releaseId },
      { ...host, readTagRef: async (path) => request(path, true) }
    );
    console.log(
      "The draft delete bundle targets the verified workflow commit."
    );
    return;
  }
  if (command === "verify-commit" && commit) {
    const candidate = await verifyDeleteBundleCommit(
      { repo: target, sourceRevision: revision, variant, commit },
      host
    );
    const tag = immutableDeleteBundleTag(revision, variant);
    if (request(`/repos/${target}/git/ref/tags/${tag}`, true) !== null)
      throw new Error(
        `Tag "${tag}" already exists. Verify its published release instead; do not reuse it.`
      );
    console.log(JSON.stringify({ ...candidate, tag }, null, 2));
    return;
  }
  if (command === "verify") {
    console.log(
      JSON.stringify(
        await resolveImmutableDeleteBundle(
          { repo: target, sourceRevision: revision, variant },
          host
        ),
        null,
        2
      )
    );
    return;
  }
  console.log(
    JSON.stringify(
      await renderImmutableDeleteBundle(target, revision, variant, file),
      null,
      2
    )
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
