import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";

export async function buildHostedDeleteQualification(
  outfile: string,
  sourceRef: string,
  plugins: Plugin[] = [],
) {
  if (!/^[0-9a-f]{40}$/u.test(sourceRef))
    throw new Error(
      "Provide the full reviewed source commit SHA for the qualification build.",
    );

  await build({
    entryPoints: [
      fileURLToPath(new URL("./hosted-extension.ts", import.meta.url)),
    ],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile,
    define: { "process.env.RADIUS_DELETE_REF": JSON.stringify(sourceRef) },
    alias: {
      yaml: resolve(
        dirname(fileURLToPath(import.meta.resolve("yaml"))),
        "../browser/index.js",
      ),
      "jsonc-parser": createRequire(
        import.meta.resolve("@radius-project/adapter-shared"),
      ).resolve("jsonc-parser/lib/esm/main.js"),
    },
    external: ["@github/copilot-sdk", "@github/copilot-sdk/extension"],
    legalComments: "none",
    plugins,
  });
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [outfile, sourceRef] = process.argv.slice(2);
  if (!outfile || !sourceRef)
    throw new Error(
      "Usage: node build-hosted.ts <outfile> <source-commit-sha>",
    );
  await buildHostedDeleteQualification(outfile, sourceRef);
}
