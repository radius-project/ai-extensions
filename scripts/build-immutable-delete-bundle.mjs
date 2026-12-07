import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const git = (...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const requireClean = () => {
  if (git("status", "--porcelain", "--untracked-files=all"))
    throw new Error(
      "Build the immutable delete bundle verifier from a clean source checkout."
    );
};

try {
  requireClean();
  const source = git("rev-parse", "--verify", "HEAD");
  if (!/^[0-9a-f]{40}$/u.test(source))
    throw new Error("The checkout does not have a full Git source commit.");
  const outfile = "node_modules/.cache/immutable-delete-bundle.cjs";
  const { outputFiles } = await build({
    absWorkingDir: root,
    entryPoints: ["scripts/immutable-delete-bundle.ts"],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    define: { RADIUS_DELETE_BUNDLE_BUILD_SOURCE: JSON.stringify(source) },
    write: false
  });
  requireClean();
  if (git("rev-parse", "--verify", "HEAD") !== source)
    throw new Error("The checkout changed while building the verifier.");
  await mkdir(new URL("../node_modules/.cache/", import.meta.url), {
    recursive: true
  });
  await writeFile(
    new URL(`../${outfile}`, import.meta.url),
    outputFiles[0].contents
  );
  console.log(`Built ${outfile} at ${source}.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
