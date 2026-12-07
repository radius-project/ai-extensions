// Validates the generic artifact contract every plugin must satisfy before its
// dist can be attested, tagged, or pushed.
//
// A Canvas plugin, one whose manifest has the `canvas` keyword, must also ship
// its logo, its canvas entry point, and the `workflows/` copy of
// .github/extension, and must not ship `.claude-plugin/`. Any other plugin
// must ship neither `workflows/` nor `com.github.copilot/`, and must ship
// `.claude-plugin/plugin.json`, and nothing else in `.claude-plugin/`, because
// Claude Code reads its manifest from there. It must hold the same JSON as
// `plugin.json` without `$schema`. Every skill folder under
// `skills/` must run on its own, by the same rules that the radius-skills
// build applies.
//
// Usage:
//   node scripts/validate-plugin-dist.mjs --plugin <name>
//     [--version <semver>] [--source <full-sha>]

import { lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
// Uses only Node built-ins, so it also runs in publish jobs with no install.
import { checkSkillFolder } from "../plugins/radius-skills/assemble.mjs";
import {
  claudeManifestFor,
  isCanvasManifest,
  repoRoot,
  requirePlugin
} from "./plugins.mjs";

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SHA = /^[0-9a-f]{40}$/;
const MANIFEST_SCHEMA_URL =
  "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
// Publish jobs run without installed packages, so evaluate the fetched schema
// here and reject future keywords rather than silently skipping a new contract.
const SUPPORTED_SCHEMA_KEYWORDS = new Set([
  "$schema",
  "$id",
  "title",
  "description",
  "type",
  "properties",
  "required",
  "additionalProperties",
  "const",
  "minLength",
  "maxLength",
  "pattern",
  "items"
]);
const DNS_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const CANVAS_KEYWORD = "canvas";
const CANVAS_LOGO = "assets/preview.png";
const COPILOT_CLIENT_NAMESPACE = "com.github.copilot";
// The Agent Skills spec limit that Awesome Copilot's listing gate enforces,
// counted the way its linter does: the number of "\n"-separated segments.
const MAX_SKILL_FILE_LINES = 500;
const CLAUDE_MANIFEST = ".claude-plugin/plugin.json";

class Failure extends Error {}

function fail(message) {
  throw new Failure(message);
}

function option(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fail(`${label} is not readable JSON: ${errorMessage(error)}`);
  }
}

function isJsonObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function fetchManifestSchema() {
  let response;
  try {
    response = await fetch(MANIFEST_SCHEMA_URL, {
      headers: { accept: "application/schema+json, application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000)
    });
  } catch (error) {
    fail(
      `Agent Plugins schema could not be fetched from ${MANIFEST_SCHEMA_URL}: ${errorMessage(error)}`
    );
  }

  if (!response.ok) {
    fail(`Agent Plugins schema request failed with HTTP ${response.status}`);
  }

  let schema;
  try {
    schema = await response.json();
  } catch (error) {
    fail(`Agent Plugins schema is not readable JSON: ${errorMessage(error)}`);
  }
  if (!isJsonObject(schema)) {
    fail("Agent Plugins schema must be a JSON object");
  }
  if (schema.$id !== MANIFEST_SCHEMA_URL) {
    fail(`Agent Plugins schema has unexpected $id: ${String(schema.$id)}`);
  }
  return schema;
}

function childLocation(location, property) {
  return `${location}${location.includes("#") ? "." : "#"}${property}`;
}

function findUnsupportedSchemaKeyword(schema, location = "schema") {
  for (const keyword of Object.keys(schema)) {
    if (!SUPPORTED_SCHEMA_KEYWORDS.has(keyword)) {
      return `${location}.${keyword}`;
    }
  }

  for (const [property, propertySchema] of Object.entries(
    schema.properties ?? {}
  )) {
    const unsupported = findUnsupportedSchemaKeyword(
      propertySchema,
      `${location}.properties.${property}`
    );
    if (unsupported !== undefined) return unsupported;
  }

  if (isJsonObject(schema.additionalProperties)) {
    const unsupported = findUnsupportedSchemaKeyword(
      schema.additionalProperties,
      `${location}.additionalProperties`
    );
    if (unsupported !== undefined) return unsupported;
  }
  if (isJsonObject(schema.items)) {
    return findUnsupportedSchemaKeyword(schema.items, `${location}.items`);
  }
  return undefined;
}

function matchesSchemaType(value, type) {
  if (type === "array") return Array.isArray(value);
  if (type === "object") return isJsonObject(value);
  return typeof value === type;
}

function schemaTypeDescription(type) {
  return `${type === "array" || type === "object" ? "an" : "a"} ${type}`;
}

function validateSchema(value, schema, location) {
  if (schema.type !== undefined && !matchesSchemaType(value, schema.type)) {
    return `${location} must be ${schemaTypeDescription(schema.type)}`;
  }
  if (Object.hasOwn(schema, "const") && value !== schema.const) {
    return `${location} must be ${schema.const}`;
  }

  if (typeof value === "string") {
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength) {
      return `${location} must contain at least ${schema.minLength} characters`;
    }
    if (schema.maxLength !== undefined && length > schema.maxLength) {
      return `${location} must contain at most ${schema.maxLength} characters`;
    }
    if (
      schema.pattern !== undefined &&
      !new RegExp(schema.pattern).test(value)
    ) {
      return `${location} does not match the required pattern`;
    }
  }

  if (Array.isArray(value) && schema.items !== undefined) {
    for (const [index, item] of value.entries()) {
      const error = validateSchema(item, schema.items, `${location}[${index}]`);
      if (error !== undefined) return error;
    }
  }

  if (isJsonObject(value)) {
    for (const required of schema.required ?? []) {
      if (!Object.hasOwn(value, required)) {
        return `${childLocation(location, required)} is required`;
      }
    }

    const properties = schema.properties ?? {};
    for (const [property, propertySchema] of Object.entries(properties)) {
      if (!Object.hasOwn(value, property)) continue;
      const error = validateSchema(
        value[property],
        propertySchema,
        childLocation(location, property)
      );
      if (error !== undefined) return error;
    }

    const additional = Object.keys(value).filter(
      (property) => !Object.hasOwn(properties, property)
    );
    if (schema.additionalProperties === false && additional.length > 0) {
      return `${location} declares unknown fields: ${additional.join(", ")}`;
    }
    if (isJsonObject(schema.additionalProperties)) {
      for (const property of additional) {
        const error = validateSchema(
          value[property],
          schema.additionalProperties,
          childLocation(location, property)
        );
        if (error !== undefined) return error;
      }
    }
  }

  return undefined;
}

function isReverseDomainNamespace(namespace) {
  const labels = namespace.split(".");
  return labels.length >= 2 && labels.every((label) => DNS_LABEL.test(label));
}

function requireCanvasContract(dist, manifest, packageJson, pluginName) {
  const logo = manifest.extensions?.[COPILOT_CLIENT_NAMESPACE]?.logo;
  if (logo !== CANVAS_LOGO) {
    fail(
      `plugin.json#extensions.${COPILOT_CLIENT_NAMESPACE}.logo must be ${JSON.stringify(CANVAS_LOGO)} for a plugin keyworded "${CANVAS_KEYWORD}"`
    );
  }
  requirePath(
    dist,
    logo,
    `plugin.json#extensions.${COPILOT_CLIENT_NAMESPACE}.logo`,
    "file"
  );
  const canvasEntryPoint = `${COPILOT_CLIENT_NAMESPACE}/extensions/${pluginName}/extension.mjs`;
  if (packageJson.main !== canvasEntryPoint) {
    fail(`package.json#main must be ${JSON.stringify(canvasEntryPoint)}`);
  }
  requirePath(dist, canvasEntryPoint, "canvas entry point", "file");
}

function requirePath(root, declared, label, type) {
  if (typeof declared !== "string" || declared.length === 0) {
    fail(`${label} must be a non-empty relative path`);
  }
  if (isAbsolute(declared)) fail(`${label} must stay inside the plugin dist`);

  const target = resolve(root, declared);
  const within = relative(root, target);
  if (within.startsWith("..") || isAbsolute(within)) {
    fail(`${label} escapes the plugin dist: ${declared}`);
  }

  let stats;
  try {
    stats = statSync(target);
  } catch {
    fail(`${label} does not exist: ${declared}`);
  }
  if (type === "file" && !stats.isFile()) fail(`${label} must be a file`);
  if (type === "directory" && !stats.isDirectory()) {
    fail(`${label} must be a directory`);
  }
}

function requireSkillFileLengths(dist) {
  for (const entry of readdirSync(resolve(dist, "skills"), {
    withFileTypes: true
  })) {
    if (!entry.isDirectory()) continue;
    const declared = `skills/${entry.name}/SKILL.md`;
    requirePath(dist, declared, "skill instructions", "file");
    const lines = readFileSync(resolve(dist, declared), "utf8").split(
      "\n"
    ).length;
    if (lines > MAX_SKILL_FILE_LINES) {
      fail(
        `${declared} has ${lines} lines; Agent Skills allows at most ${MAX_SKILL_FILE_LINES}`
      );
    }
  }
}

function rejectComponent(root, component, owner) {
  if (lstatSync(resolve(root, component), { throwIfNoEntry: false })) {
    fail(`${component} belongs only in ${owner}`);
  }
}

function requireClaudeManifest(root, manifest) {
  requirePath(root, CLAUDE_MANIFEST, CLAUDE_MANIFEST, "file");
  const others = readdirSync(resolve(root, ".claude-plugin")).filter(
    (name) => name !== "plugin.json"
  );
  if (others.length > 0) {
    fail(
      `.claude-plugin must contain only plugin.json, not ${others.join(", ")}`
    );
  }
  if (
    !isDeepStrictEqual(
      readJson(resolve(root, CLAUDE_MANIFEST), CLAUDE_MANIFEST),
      claudeManifestFor(manifest)
    )
  ) {
    fail(`${CLAUDE_MANIFEST} must equal plugin.json without $schema`);
  }
}

function requireSelfContainedSkills(root) {
  const skills = resolve(root, "skills");
  const problems = readdirSync(skills, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) =>
      checkSkillFolder(resolve(skills, entry.name)).map(
        (problem) => `skills/${entry.name}: ${problem}`
      )
    );
  if (problems.length > 0) {
    fail(`a skill folder cannot run on its own:\n- ${problems.join("\n- ")}`);
  }
}

function rejectSymlinks(directory, root = directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (lstatSync(path).isSymbolicLink()) {
      fail(`plugin dist contains a symlink: ${relative(root, path)}`);
    }
    if (entry.isDirectory()) rejectSymlinks(path, root);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const plugin = requirePlugin(option(args, "--plugin"));
  const expectedVersion = option(args, "--version");
  const expectedSource = option(args, "--source");
  if (expectedSource !== undefined && !SHA.test(expectedSource)) {
    fail("--source must be a full lowercase commit SHA");
  }
  const dist = resolve(repoRoot, plugin.distDir);
  // Checked before anything reads through it: every path check below follows a
  // symlinked dist root and would validate files outside the plugin tree.
  if (lstatSync(dist).isSymbolicLink()) {
    fail(`plugin dist must be a directory, not a symlink: ${plugin.distDir}`);
  }
  const packageJson = readJson(resolve(dist, "package.json"), "package.json");
  const manifest = readJson(resolve(dist, "plugin.json"), "plugin.json");

  if (!isJsonObject(packageJson)) {
    fail("package.json must be a JSON object");
  }
  const manifestSchema = await fetchManifestSchema();
  const unsupportedSchemaKeyword = findUnsupportedSchemaKeyword(manifestSchema);
  if (unsupportedSchemaKeyword !== undefined) {
    fail(
      `Agent Plugins schema uses an unsupported keyword: ${unsupportedSchemaKeyword}`
    );
  }
  const canvas = isJsonObject(manifest) && isCanvasManifest(manifest);
  const manifestError = validateSchema(manifest, manifestSchema, "plugin.json");
  if (manifestError !== undefined) fail(manifestError);
  // The publish workflows read the Canvas decision from the source manifest,
  // so the built manifest must agree with it.
  if (canvas !== plugin.canvas) {
    fail(
      `dist plugin.json ${canvas ? "has" : "lacks"} the "${CANVAS_KEYWORD}" keyword, but ${plugin.manifestFile} ${plugin.canvas ? "has" : "lacks"} it`
    );
  }
  if (canvas) requireCanvasContract(dist, manifest, packageJson, plugin.name);

  if (packageJson.name !== plugin.name || manifest.name !== plugin.name) {
    fail(`dist manifests must both be named "${plugin.name}"`);
  }
  if (isJsonObject(manifest.extensions)) {
    for (const namespace of Object.keys(manifest.extensions)) {
      if (!isReverseDomainNamespace(namespace)) {
        fail(
          `plugin.json#extensions key must be a reverse-domain namespace: ${namespace}`
        );
      }
    }
  }
  if (
    typeof packageJson.version !== "string" ||
    !SEMVER.test(packageJson.version) ||
    manifest.version !== packageJson.version
  ) {
    fail(
      "dist package.json and plugin.json must carry the same semver version"
    );
  }
  if (expectedVersion && packageJson.version !== expectedVersion) {
    fail(`dist version is ${packageJson.version}, expected ${expectedVersion}`);
  }
  if (
    typeof packageJson.radiusSourceRef !== "string" ||
    !SHA.test(packageJson.radiusSourceRef)
  ) {
    fail("dist package.json must carry a full radiusSourceRef commit SHA");
  }
  if (expectedSource && packageJson.radiusSourceRef !== expectedSource) {
    fail(
      `dist source ref is ${packageJson.radiusSourceRef}, expected ${expectedSource}`
    );
  }

  requirePath(dist, "README.md", "README.md", "file");
  if (statSync(resolve(dist, "README.md")).size === 0) {
    fail("README.md must not be empty");
  }
  requirePath(dist, "LICENSE", "LICENSE", "file");
  if (statSync(resolve(dist, "LICENSE")).size === 0) {
    fail("LICENSE must not be empty");
  }
  if (canvas) {
    requirePath(dist, "workflows", "workflows", "directory");
    rejectComponent(
      dist,
      ".claude-plugin",
      `a plugin without the "${CANVAS_KEYWORD}" keyword`
    );
  } else {
    for (const component of ["workflows", COPILOT_CLIENT_NAMESPACE]) {
      rejectComponent(
        dist,
        component,
        `a plugin keyworded "${CANVAS_KEYWORD}"`
      );
    }
    requireClaudeManifest(dist, manifest);
  }
  // Fixed component location: clients discover skills from here, not from a
  // manifest path.
  requirePath(dist, "skills", "skills", "directory");
  if (packageJson.main !== undefined) {
    requirePath(dist, packageJson.main, "package.json#main", "file");
  }

  rejectSymlinks(dist);
  // After the symlink check, so a skill file cannot be read from outside the dist.
  requireSkillFileLengths(dist);
  requireSelfContainedSkills(dist);
  console.log(`${plugin.name}@${packageJson.version}`);
}

try {
  await main();
} catch (error) {
  if (!(error instanceof Failure)) throw error;
  console.error(`error: ${error.message}`);
  process.exitCode = 1;
}
