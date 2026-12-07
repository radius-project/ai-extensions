// Builds the radius-skills plugin into .artifacts/radius-skills/, which a
// release publishes at plugins/radius-skills/. The build copies files and
// transforms nothing: the skills keep their own scripts and get a copy of each
// shared file that layout.mjs lists for them.
//
// PLUGIN_VERSION stamps a version, such as 0.1.0-edge-0b33186, into the built
// manifests. RADIUS_SOURCE_REF records the source commit; it defaults to the
// HEAD commit of this checkout.

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  resolveSourceRef,
  stampSourceRef,
  stampVersion
} from "../../scripts/plugin-stamp.mjs";
import { claudeManifestFor } from "../../scripts/plugins.mjs";
import { assembleSkills } from "./assemble.mjs";

const pluginDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(pluginDir, "../..");
const distDir = path.join(repoRoot, ".artifacts", "radius-skills");

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

for (const file of ["plugin.json", "README.md", "CHANGELOG.md"]) {
  // Changesets writes CHANGELOG.md, so a plain local build has none.
  if (file === "CHANGELOG.md" && !existsSync(path.join(pluginDir, file)))
    continue;
  copyFileSync(path.join(pluginDir, file), path.join(distDir, file));
}
copyFileSync(path.join(repoRoot, "LICENSE"), path.join(distDir, "LICENSE"));

// The shipped package.json names the release and nothing else: the workspace
// scripts and exports mean nothing in an installed plugin.
const { name, version } = JSON.parse(
  readFileSync(path.join(pluginDir, "package.json"), "utf8")
);
const distPackage = path.join(distDir, "package.json");
writeFileSync(distPackage, `${JSON.stringify({ name, version }, null, 2)}\n`);
stampVersion(distPackage, process.env.PLUGIN_VERSION?.trim());
stampSourceRef(distPackage, resolveSourceRef(repoRoot));
// The manifest that clients read must name the version that the package ships.
stampVersion(
  path.join(distDir, "plugin.json"),
  JSON.parse(readFileSync(distPackage, "utf8")).version
);
// Claude Code's validator ignores the root manifest, so the plugin also ships
// .claude-plugin/plugin.json.
const claudeManifest = claudeManifestFor(
  JSON.parse(readFileSync(path.join(distDir, "plugin.json"), "utf8"))
);
mkdirSync(path.join(distDir, ".claude-plugin"));
writeFileSync(
  path.join(distDir, ".claude-plugin", "plugin.json"),
  `${JSON.stringify(claudeManifest, null, 2)}\n`
);

const skills = assembleSkills(path.join(distDir, "skills"));
console.log(
  `[radius-skills] built ${path.relative(repoRoot, distDir)} with ${skills.join(", ")}`
);
