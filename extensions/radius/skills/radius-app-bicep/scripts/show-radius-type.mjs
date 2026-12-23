#!/usr/bin/env node

// Resolves predefined Radius resource types for an application-modeling run.
// It asks the extension-managed `rad` binary for the exact Radius commit,
// downloads that release's generated Bicep definitions from a pinned source,
// converts them into compact model-facing schemas, includes exact matching
// registrations and digest-verified implementations from the release-pinned
// Recipe pack, and wires the matching Radius extension into staged bicepconfig.json.
// An AWS run (--provider aws) reads and pins AWS_RADIUS_TYPES instead, the newer
// Radius types that AWS models compile against, and pins AWS_BICEP_TYPES as the
// AWS Bicep extension.
//
// It prints a readable card for each type and a short Recipe summary, and saves
// the full JSON contract outside the repository, at the path it prints last.
// The pack source and implementation templates are in that file, not in the
// output, because they are many times larger than the schemas.
//
// This is executable code rather than prompt guidance so release selection,
// source confinement, cache safety, schema validation, and staged config
// updates cannot be skipped by an agent. The installed plugin has no workspace
// packages, so its staging constants intentionally mirror core and are guarded
// against drift by the runtime tests.

import {
  managedBicepEnv,
  spawnRad
} from "../../../../../packages/adapter-shared/src/rad-process.mjs";
import {
  RADIUS_EXTENSION_REGISTRY,
  RADIUS_GHCR_EXTENSION_REGISTRY,
  isRadiusEdgeRelease,
  isRadiusPullRequestRelease,
  radiusEdgeAuthorizationError,
  radiusCliIdentity,
  radiusExtensionRefForRelease,
  radiusVersionFromExtensionRef
} from "../../../../../packages/adapter-shared/src/rad-release.ts";
import { compareRadiusVersions } from "../../../../../packages/core/src/modeling/radius-version.ts";
import {
  AWS_EKS_RECIPE_PACK,
  RECIPE_PACK_REPO
} from "../../../../../packages/core/src/modeling/recipe-pack.ts";
import {
  AWS_BICEP_TYPES,
  AWS_RADIUS_TYPES
} from "../../../../../packages/core/src/workflows/aws-radius-release.ts";
import { resolveRecipeImplementation } from "../../../../../packages/adapter-shared/src/recipe-implementation.ts";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beginRun, isPublishableExtraArtifact } from "./app-model-staging.mjs";
import {
  DefinitionNotFoundError,
  buildSchema,
  selectResource,
  validateGeneratedIndex,
  validateGeneratedTypes
} from "./radius-type-schema.mjs";

export {
  buildSchema,
  decodePropertyFlags,
  normalizeTypeReference,
  parseIndexReference,
  selectResource
} from "./radius-type-schema.mjs";
import {
  extractRecipeDefinition,
  parseRecipePackPin,
  parseResourceTypeCommit,
  recipePackLabel,
  validateRecipePack
} from "./radius-recipe-pack.mjs";

export {
  extractRecipeDefinition,
  parseAzureRecipePackPin
} from "./radius-recipe-pack.mjs";

const CONTRACT_VERSION = 1;
const GENERATED_ROOT =
  "https://raw.githubusercontent.com/radius-project/radius";
const GENERATED_PATH = "hack/bicep-types-radius/generated";
const RADIUS_DEFAULTS_PATH = "deploy/manifest/defaults.yaml";
const MANAGED_RECIPES_CACHE_PATH = "managed-recipes";
// This exact SHA pattern is the safety boundary around the only recursive
// removal below ~/.radius. Never broaden it to accept arbitrary directory names.
const COMMIT_DIRECTORY = /^[0-9a-f]{40}$/iu;
// These copies must stay behavior-compatible with
// packages/core/src/modeling/app-staging.ts. This script cannot import core in
// the installed plugin; the runtime test imports core and guards against drift.
const STAGING_DIR_PREFIX = ".staging-";
const STAGING_RUN_RECORD = "run.json";
// Where this script hands validate-bicep.mjs the one fact about a resolved type
// that the compiled ARM template cannot carry: whether each property is marked
// sensitive. A `@secure()` parameter is only a `securestring` by the time the
// checker sees it, and both `password: securePassword` and
// `password: secret.id` compile, so without the schema flag the checker cannot
// tell an inline sensitive value from a plain Secret resource ID. The checker
// runs offline against the template alone and has no catalog of its own, so the
// flag has to be staged here, where the schemas are already resolved.
//
// The name must stay in step with the copy in validate-bicep.mjs; the
// built-extension smoke test asserts the two packaged scripts agree.
const STAGING_RESOLVED_TYPES = "resolved-types.json";
const RESOLVED_TYPES_CONTRACT_VERSION = 1;
const RETRY_DELAY_MS = 300;
const MAX_RETRY_DELAY_MS = 5_000;
const USAGE =
  "Usage: show-radius-type.mjs (--staging <directory> | --begin) (--provider azure|aws | --no-recipes) Radius.<namespace>/<type>[@<api-version>] [...]";
// The published files that a new run starts from. Each stage writes its own
// origin record, so app.origin.json stays behind.
const MODEL_FILES = [
  "app.bicep",
  "bicepconfig.json",
  "custom-types.yaml",
  "custom-types.tgz"
];

function message(error) {
  return error instanceof Error ? error.message : String(error);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function usageError(text = USAGE) {
  return Object.assign(new Error(text), { exitCode: 2 });
}

function requireObject(value, context) {
  if (!isObject(value)) throw new Error(`${context} must be an object.`);
  return value;
}

export function parseResourceSelector(value) {
  const match =
    /^(Radius(?:\.[A-Za-z][A-Za-z0-9]*)+)\/([A-Za-z][A-Za-z0-9]*)(?:@([A-Za-z0-9][A-Za-z0-9.-]*))?$/u.exec(
      value
    );
  if (match === null || match[1] === "Radius.Resources") {
    throw usageError(
      `Invalid predefined Radius resource selector "${value}". ${USAGE}`
    );
  }
  return {
    type: `${match[1]}/${match[2]}`,
    apiVersion: match[3]
  };
}

function parseArguments(args) {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    return { help: true };
  }
  let stagingDir;
  let begin = false;
  let recipes = true;
  let provider;
  const selectors = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--begin" && !begin) {
      begin = true;
    } else if (arg === "--provider" && provider === undefined) {
      provider = args[index + 1];
      if (provider !== "azure" && provider !== "aws") throw usageError();
      index += 1;
    } else if (arg === "--no-recipes") {
      recipes = false;
    } else if (arg === "--staging") {
      const value = args[index + 1];
      if (
        stagingDir !== undefined ||
        typeof value !== "string" ||
        value.startsWith("-")
      ) {
        throw usageError();
      }
      stagingDir = value;
      index += 1;
    } else if (arg.startsWith("-")) {
      throw usageError();
    } else {
      selectors.push(parseResourceSelector(arg));
    }
  }
  if (begin === (stagingDir !== undefined) || selectors.length === 0)
    throw usageError();
  // Recipes differ by provider, so a Recipe lookup never assumes one.
  if (recipes && provider === undefined)
    throw usageError(
      `--provider azure|aws is required unless --no-recipes is set.\n${USAGE}`
    );
  return {
    help: false,
    stagingDir,
    begin,
    recipes,
    provider,
    selectors
  };
}

export function deriveExtensionReference(release) {
  const extension = radiusExtensionRefForRelease(release);
  if (extension !== null) return extension;
  if (isRadiusPullRequestRelease(release)) {
    throw new Error(
      `Radius release "${release}" is a pull-request build; no Radius Bicep types are published for pull-request releases. Do not replace or modify the configured Radius CLI; report this error and stop modeling.`
    );
  }
  throw new Error(
    `Unsupported Radius release "${release ?? ""}". Do not replace or modify the configured Radius CLI; report this error and stop modeling.`
  );
}

export function parseRadiusIdentity(output) {
  let parsed;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new Error("Managed Radius returned invalid version JSON.");
  }
  requireObject(parsed, "Managed Radius version JSON");
  const { release, commit } = radiusCliIdentity(parsed);
  if (release === null) {
    throw new Error('Managed Radius version JSON is missing "release".');
  }
  if (commit === null) {
    throw new Error('Managed Radius version JSON is missing "commit".');
  }
  if (!/^[0-9a-f]{40}$/iu.test(commit)) {
    throw new Error(
      `Managed Radius commit "${commit}" is not a full 40-character SHA.`
    );
  }
  return {
    release,
    commit: commit.toLowerCase(),
    extension: deriveExtensionReference(release)
  };
}

function requirePlainConfigSection(config, name, source) {
  const value = config[name];
  if (value !== undefined && !isObject(value)) {
    throw new Error(`"${name}" in "${source}" must be an object.`);
  }
  return value ?? {};
}

function validateStagingDirectory(input) {
  const stagingDir = path.resolve(input);
  const runFile = path.join(stagingDir, STAGING_RUN_RECORD);
  let staging;
  let run;
  try {
    staging = fs.lstatSync(stagingDir);
    run = fs.lstatSync(runFile);
  } catch {
    throw new Error(`Invalid Radius staging directory "${input}".`);
  }
  if (
    !staging.isDirectory() ||
    staging.isSymbolicLink() ||
    !run.isFile() ||
    run.isSymbolicLink() ||
    !path.basename(stagingDir).startsWith(STAGING_DIR_PREFIX) ||
    path.basename(stagingDir).length === STAGING_DIR_PREFIX.length
  ) {
    throw new Error(`Invalid Radius staging directory "${input}".`);
  }

  let record;
  try {
    record = JSON.parse(fs.readFileSync(runFile, "utf8"));
  } catch {
    throw new Error(`Invalid Radius staging directory "${input}".`);
  }
  if (
    !isObject(record) ||
    !isObject(record.baseline) ||
    Object.values(record.baseline).some(
      (value) => value !== null && typeof value !== "string"
    )
  ) {
    throw new Error(`Invalid Radius staging directory "${input}".`);
  }
  return stagingDir;
}

// The Radius version the last published modeling run saved in its origin
// record, or "" when there is none or it cannot be read. Read from `.radius/`,
// beside the bicepconfig.json whose pin it describes.
function savedRadiusVersion(radiusDir) {
  let origin;
  try {
    origin = JSON.parse(
      fs.readFileSync(path.join(radiusDir, "app.origin.json"), "utf8")
    );
  } catch {
    return "";
  }
  return isObject(origin) && typeof origin.radiusVersion === "string" ?
      origin.radiusVersion.trim()
    : "";
}

// Decides what to do with a configured Radius pin that differs from `target`,
// the one this run needs: the managed CLI's extension, or the AWS types for an
// AWS run. Keep an equivalent release pin, move an older one, and throw on
// conflicts.
//
// Modeling owns release pins from the Radius registry, including legacy pins
// whose origin record has no saved version. A pin NEWER than the CLI is never
// moved back: moving it would put the model on older types for everyone else
// on the branch.
function mayMoveRadiusPin(configured, target, cliExtension, saved, source) {
  // The CLI's own pin is the one modeling writes, so an AWS run may move it.
  if (configured === cliExtension) return true;
  const pinVersion = radiusVersionFromExtensionRef(configured);
  const cliVersion = radiusVersionFromExtensionRef(cliExtension);
  const order = compareRadiusVersions(pinVersion, cliVersion);
  if (order !== null && order > 0) {
    throw new Error(
      `The Radius extension pinned in "${source}" ("${configured}") is newer than the managed Radius CLI's ("${cliExtension}"), so this application model was generated with a newer Radius version than this plugin provides. Update the Radius plugin and run modeling again. Do not change extensions.radius.`
    );
  }
  // An equivalent release pin is kept only when the run needs the CLI's types.
  if (order !== null) return order < 0 || target !== cliExtension;
  // Rolling pins, and the AWS types pinned by digest, which read as edge, need
  // matching provenance, even for the ACR-to-GHCR rename.
  if (
    (pinVersion === "edge" || pinVersion === "latest") &&
    saved === pinVersion &&
    (compareRadiusVersions(cliVersion, cliVersion) !== null ||
      (pinVersion === "edge" && cliVersion === "edge") ||
      (configured === `${RADIUS_EXTENSION_REGISTRY}:latest` &&
        cliExtension === radiusExtensionRefForRelease("edge")))
  ) {
    return true;
  }
  throw new Error(
    `Configured Radius extension "${configured}" in "${source}" cannot be updated automatically to managed Radius extension "${target}", so it was left unchanged. Ask the user to set extensions.radius to "${target}" or remove it, then run modeling again.`
  );
}

// The Radius types a run compiles against: AWS's own for an AWS run, and the
// managed CLI's otherwise.
function targetExtension(cliExtension, provider) {
  return provider === "aws" ? AWS_RADIUS_TYPES.extension : cliExtension;
}

// An AWS types pin, by digest. A run without a provider (Stage 1) keeps it,
// because a model planned or completed for AWS may read the AWS outputs, and
// Stage 1 keeps that later-stage content.
function isAwsTypesPin(ref) {
  return (
    radiusVersionFromExtensionRef(ref) === "edge" &&
    ref.startsWith(`${RADIUS_GHCR_EXTENSION_REGISTRY}@`)
  );
}

const AWS_GHCR_EXTENSION_REGISTRY = "br:ghcr.io/radius-project/bicep-types-aws";

// An AWS extension that modeling wrote, so a later AWS run may move it: an
// earlier digest pin, or the managed CLI's Radius tag that edge builds wrote
// before AWS_BICEP_TYPES.
function isModelingAwsExtension(configured, cliExtension) {
  if (typeof configured !== "string") return false;
  const ref = configured.trim();
  return (
    /^br:ghcr\.io\/radius-project\/bicep-types-aws@sha256:[0-9a-f]{64}$/u.test(
      ref
    ) ||
    (cliExtension.startsWith(`${RADIUS_GHCR_EXTENSION_REGISTRY}:`) &&
      ref ===
        AWS_GHCR_EXTENSION_REGISTRY +
          cliExtension.slice(RADIUS_GHCR_EXTENSION_REGISTRY.length))
  );
}

// `extension` is the managed CLI's Radius extension. `provider` is the run's
// `--provider`, or undefined for a run without one.
export async function writeStagedBicepConfig(
  stagingInput,
  extension,
  provider
) {
  const stagingDir = validateStagingDirectory(stagingInput);
  const staged = path.join(stagingDir, "bicepconfig.json");
  const current = path.join(path.dirname(stagingDir), "bicepconfig.json");
  const source =
    fs.existsSync(staged) ? staged
    : fs.existsSync(current) ? current
    : null;
  let config = {};
  if (source !== null) {
    try {
      config = JSON.parse(await fsp.readFile(source, "utf8"));
    } catch {
      throw new Error(`Could not parse Bicep configuration "${source}".`);
    }
    requireObject(config, `Bicep configuration "${source}"`);
  }

  const experimentalFeaturesEnabled = requirePlainConfigSection(
    config,
    "experimentalFeaturesEnabled",
    source ?? "new Bicep configuration"
  );
  const extensions = requirePlainConfigSection(
    config,
    "extensions",
    source ?? "new Bicep configuration"
  );
  const configuredRadius = extensions.radius;
  if (configuredRadius !== undefined && typeof configuredRadius !== "string") {
    throw new Error(`"extensions.radius" in "${source}" must be a string.`);
  }
  const configured =
    typeof configuredRadius === "string" ? configuredRadius.trim() : "";
  const target = targetExtension(extension, provider);
  const radius =
    (
      configured !== "" &&
      configured !== target &&
      !(provider === undefined && isAwsTypesPin(configured)) &&
      mayMoveRadiusPin(
        configured,
        target,
        extension,
        savedRadiusVersion(path.dirname(stagingDir)),
        source
      )
    ) ?
      target
    : configured;
  // The AWS Bicep extension that a Recipe for AWS declares with `extension
  // aws`, pinned like the AWS Radius types. A configured one is kept unless
  // modeling wrote it.
  const aws =
    (
      provider === "aws" &&
      (extensions.aws === undefined ||
        isModelingAwsExtension(extensions.aws, extension))
    ) ?
      AWS_BICEP_TYPES.extension
    : undefined;

  const output = {
    ...config,
    experimentalFeaturesEnabled: {
      ...experimentalFeaturesEnabled,
      extensibility: true,
      ociEnabled: true
    },
    extensions: {
      ...extensions,
      radius: radius || target,
      ...(aws === undefined ? {} : { aws })
    }
  };
  await fsp.writeFile(
    path.join(stagingDir, "bicepconfig.json"),
    `${JSON.stringify(output, null, 2)}\n`
  );
}

// Property sensitivity for one resolved type, taken from the schema this script
// already built. Credential inputs live in the properties envelope, which is
// where every Radius type puts them and the only place `validate-bicep.mjs`
// inspects, so the map is one level deep rather than a second copy of the whole
// schema. A discriminated envelope contributes its variants' properties too: a
// property is sensitive when any shape of the envelope marks it sensitive,
// because reporting a property the schema does treat as sensitive would fail a
// model that is correct.
export function propertySensitivity(schema) {
  const envelope = schema.properties;
  const properties = isObject(envelope) ? envelope.properties : undefined;
  if (!isObject(properties)) return {};
  const groups = [properties];
  if (isObject(properties.variants)) {
    groups.push(...Object.values(properties.variants));
  }
  const sensitivity = {};
  for (const group of groups) {
    if (!isObject(group) || !isObject(group.properties)) continue;
    for (const [name, property] of Object.entries(group.properties)) {
      sensitivity[name] =
        sensitivity[name] === true ||
        (isObject(property) && property.sensitive === true);
    }
  }
  return sensitivity;
}

// Whether one entry in the staged map is a usable `property -> sensitive`
// record. This is deliberately the same acceptance rule validate-bicep.mjs
// applies when it reads the file back. The two scripts cannot import each other
// in the installed plugin, so the rule is stated twice on purpose, in the same
// way the staging constants above mirror core; a runtime test asserts the two
// ends agree rather than trusting them to drift together.
function isPropertySensitivityEntry(entry) {
  return (
    isObject(entry) &&
    Object.values(entry).every((sensitive) => typeof sensitive === "boolean")
  );
}

// Records what the checker needs about the types this run resolved.
//
// The map is merged rather than replaced. A run may resolve types in more than
// one invocation, and rewriting the file would erase the earlier types, which
// the checker would then read as "never resolved" and report against a model
// that did resolve them.
export async function writeStagedResolvedTypes(stagingInput, resources) {
  if (resources.length === 0) return;
  const stagingDir = validateStagingDirectory(stagingInput);
  const staged = path.join(stagingDir, STAGING_RESOLVED_TYPES);
  let types = {};
  if (fs.existsSync(staged)) {
    let existing;
    try {
      existing = JSON.parse(await fsp.readFile(staged, "utf8"));
    } catch {
      throw new Error(`Could not parse staged resolved types "${staged}".`);
    }
    if (
      !isObject(existing) ||
      existing.contractVersion !== RESOLVED_TYPES_CONTRACT_VERSION ||
      !isObject(existing.types)
    ) {
      throw new Error(
        `Staged resolved types "${staged}" are not a version ${RESOLVED_TYPES_CONTRACT_VERSION} contract.`
      );
    }
    // Every entry being merged forward is validated, not just the envelope. An
    // entry this writer preserved unchecked would be written back out and only
    // rejected later by the checker, which reports against a file the user
    // never authored. Refusing here names the offending type at the step that
    // would have reproduced it. Dropping or repairing the entry instead would
    // be a success-shaped fallback over a file whose contents cannot be
    // trusted.
    for (const [type, entry] of Object.entries(existing.types)) {
      if (!isPropertySensitivityEntry(entry)) {
        throw new Error(
          `Staged resolved types "${staged}" do not map each property of "${type}" to a boolean.`
        );
      }
    }
    types = existing.types;
  }
  for (const resource of resources) {
    types[`${resource.type}@${resource.apiVersion}`] = propertySensitivity(
      resource.schema
    );
  }
  const sorted = {};
  for (const name of Object.keys(types).sort()) sorted[name] = types[name];
  await fsp.writeFile(
    staged,
    `${JSON.stringify({ contractVersion: RESOLVED_TYPES_CONTRACT_VERSION, types: sorted }, null, 2)}\n`
  );
}

function isExecutable(file, platform, statSyncImpl) {
  try {
    const stat = statSyncImpl(file);
    return stat.isFile() && (platform === "win32" || (stat.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}

function managedBinaries(home, platform) {
  const suffix = platform === "win32" ? ".exe" : "";
  const directory = path.join(home, ".radius", "ai-extensions", "bin");
  return {
    rad: path.join(directory, `rad${suffix}`),
    bicep: path.join(directory, `bicep${suffix}`)
  };
}

async function queryManagedRadiusIdentity({
  env = process.env,
  home = os.homedir(),
  platform = process.platform,
  statSyncImpl = fs.statSync,
  processTimeoutMs = 10_000,
  runRadImpl = spawnRad,
  warn = console.error
} = {}) {
  const binaries = managedBinaries(home, platform);
  const usesExecutableOverride = isExecutable(
    env.RADIUS_RAD_BINARY,
    platform,
    statSyncImpl
  );
  const rad =
    usesExecutableOverride ? path.resolve(env.RADIUS_RAD_BINARY) : binaries.rad;
  if (!isExecutable(rad, platform, statSyncImpl)) {
    throw new Error(`Extension-managed Radius binary not found at "${rad}".`);
  }
  try {
    const { stdout } = await runRadImpl(
      rad,
      ["version", "--cli", "--output", "json"],
      {
        env: managedBicepEnv(env, binaries.bicep),
        timeout: processTimeoutMs,
        label: "Managed Radius version query"
      }
    );
    const identity = parseRadiusIdentity(stdout);
    if (isRadiusEdgeRelease(identity.release)) {
      if (!usesExecutableOverride) {
        throw new Error(radiusEdgeAuthorizationError(identity.extension));
      }
      warn(
        `Warning: Radius release "edge" uses the mutable Radius Bicep extension "${identity.extension}", which may not match the configured Radius binary.`
      );
    }
    return identity;
  } catch (error) {
    const detail = error?.stderr?.trim() || message(error);
    throw new Error(`Managed Radius version query failed: ${detail}`, {
      cause: error
    });
  }
}

function noRetry(text) {
  return Object.assign(new Error(text), { noRetry: true });
}

function defaultSleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function retryDelay(headers) {
  const value = headers.get("retry-after");
  if (value === null) return RETRY_DELAY_MS;

  const seconds = Number(value);
  const requested =
    Number.isFinite(seconds) && seconds >= 0 ?
      seconds * 1_000
    : Date.parse(value) - Date.now();
  if (!Number.isFinite(requested)) return RETRY_DELAY_MS;
  return Math.min(MAX_RETRY_DELAY_MS, Math.max(RETRY_DELAY_MS, requested));
}

async function readBoundedText(response, maxBytes) {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && Number(contentLength) > maxBytes) {
    throw noRetry(`Response exceeded ${maxBytes} bytes.`);
  }

  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw noRetry(`Response exceeded ${maxBytes} bytes.`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

async function fetchText(
  url,
  {
    fetchImpl = globalThis.fetch,
    timeoutMs = 15_000,
    maxBytes = 5 * 1024 * 1024,
    sleep = defaultSleep,
    accept = "text/plain"
  } = {}
) {
  const source = new URL(url);
  if (
    source.protocol !== "https:" ||
    source.hostname !== "raw.githubusercontent.com"
  ) {
    throw new Error(`Refusing unsupported source URL "${url}".`);
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let delay;
    try {
      const response = await fetchImpl(url, {
        headers: { accept },
        redirect: "error",
        signal: controller.signal
      });
      if (response.redirected) {
        throw noRetry("Source request redirected unexpectedly.");
      }
      if (!response.ok) {
        const error = new Error(
          `Source request failed with HTTP ${response.status}.${response.status === 404 ? ` No source is published at "${url}".` : ""}`
        );
        error.noRetry = !(
          response.status === 408 ||
          response.status === 429 ||
          response.status >= 500
        );
        if (!error.noRetry) error.retryDelayMs = retryDelay(response.headers);
        throw error;
      }
      return await readBoundedText(response, maxBytes);
    } catch (error) {
      const timedOut = error?.name === "AbortError";
      if (timedOut) {
        throw new Error(`Source request timed out after ${timeoutMs}ms.`, {
          cause: error
        });
      }
      if (attempt === 1 || error?.noRetry === true) throw error;
      delay = error?.retryDelayMs ?? RETRY_DELAY_MS;
    } finally {
      clearTimeout(timer);
    }
    await sleep(delay);
  }
  throw new Error("Source request failed.");
}

export async function fetchJson(url, options = {}) {
  const text = await fetchText(url, {
    ...options,
    accept: "application/json"
  });
  try {
    return { value: JSON.parse(text), text };
  } catch {
    throw noRetry("Source returned invalid JSON.");
  }
}

function defaultCacheRoot(home = os.homedir()) {
  return path.join(
    home,
    ".radius",
    "ai-extensions",
    "cache",
    "radius-resource-types",
    "v1"
  );
}

function cacheFile(cacheRoot, commit, relativePath) {
  return path.join(cacheRoot, commit, ...relativePath.split("/"));
}

// `recipeCommit` is the release commit whose cache holds this run's Recipes.
// An AWS run reads its types at another commit, so both are kept.
async function pruneCachedCommits(
  currentCommit,
  recipeCommit,
  { cacheRoot = defaultCacheRoot(), warn = (text) => console.error(text) } = {}
) {
  let entries;
  try {
    entries = await fsp.readdir(cacheRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return;
    warn(
      `Warning: could not inspect Radius definition cache: ${message(error)}`
    );
    return;
  }

  try {
    const now = new Date();
    await fsp.utimes(path.join(cacheRoot, currentCommit), now, now);
  } catch (error) {
    warn(
      `Warning: could not update the active Radius definition cache: ${message(error)}`
    );
  }

  const candidates = [];
  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      !COMMIT_DIRECTORY.test(entry.name) ||
      [currentCommit, recipeCommit].some(
        (active) => active.toLowerCase() === entry.name.toLowerCase()
      )
    ) {
      continue;
    }
    try {
      const stat = await fsp.stat(path.join(cacheRoot, entry.name));
      candidates.push({ name: entry.name, modified: stat.mtimeMs });
    } catch (error) {
      warn(
        `Warning: could not inspect Radius definition cache "${entry.name}": ${message(error)}`
      );
    }
  }

  let previous;
  for (const candidate of candidates) {
    if (previous === undefined || candidate.modified > previous.modified) {
      previous = candidate;
    }
  }

  for (const candidate of candidates) {
    if (candidate.name === previous?.name) continue;
    try {
      await fsp.rm(path.join(cacheRoot, candidate.name), {
        recursive: true,
        force: true
      });
    } catch (error) {
      warn(
        `Warning: could not prune stale Radius definition cache "${candidate.name}": ${message(error)}`
      );
    }
  }
}

async function unlink(file) {
  try {
    await fsp.unlink(file);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

async function readCache(file, validate) {
  try {
    const value = JSON.parse(await fsp.readFile(file, "utf8"));
    validate(value);
    return value;
  } catch (error) {
    if (error?.code !== "ENOENT") await unlink(file).catch(() => {});
    return undefined;
  }
}

async function writeCache(file, text) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Math.random()
    .toString(16)
    .slice(2)}.tmp`;
  try {
    await fsp.writeFile(temporary, text, { flag: "wx", mode: 0o600 });
    await fsp.rename(temporary, file);
  } finally {
    await unlink(temporary).catch(
      // This requires the temporary file to become unremovable concurrently.
      /* v8 ignore next */
      () => {}
    );
  }
}

async function loadGeneratedJson(
  relativePath,
  commit,
  validate,
  {
    cacheRoot = defaultCacheRoot(),
    fetchImpl = globalThis.fetch,
    fetchTimeoutMs = 15_000,
    maxResponseBytes = 5 * 1024 * 1024,
    skipCache = false,
    sleep = defaultSleep,
    warn = (text) => console.error(text)
  } = {}
) {
  const file = cacheFile(cacheRoot, commit, relativePath);
  if (!skipCache) {
    const cached = await readCache(file, validate);
    if (cached !== undefined) {
      return { value: cached, cached: true, cacheReady: true, file };
    }
  }
  const url = `${GENERATED_ROOT}/${commit}/${GENERATED_PATH}/${relativePath}`;
  const fetched = await fetchJson(url, {
    fetchImpl,
    timeoutMs: fetchTimeoutMs,
    maxBytes: maxResponseBytes,
    sleep
  });
  validate(fetched.value);
  let cacheReady = false;
  try {
    await writeCache(file, fetched.text);
    cacheReady = true;
  } catch (error) {
    warn(`Warning: could not cache Radius definitions: ${message(error)}`);
  }
  return { value: fetched.value, cached: false, cacheReady, file };
}

async function loadCachedText(
  relativePath,
  commit,
  url,
  validate,
  {
    cacheRoot = defaultCacheRoot(),
    fetchImpl = globalThis.fetch,
    fetchTimeoutMs = 15_000,
    maxResponseBytes = 5 * 1024 * 1024,
    sleep = defaultSleep,
    warn = (text) => console.error(text)
  } = {}
) {
  const file = cacheFile(cacheRoot, commit, relativePath);
  let validationResult;
  const validateText = (value) => {
    if (typeof value !== "string") {
      throw new Error("Cached managed Recipe source must be text.");
    }
    validationResult = validate(value);
  };
  const cached = await readCache(file, validateText);
  if (cached !== undefined) {
    return { text: cached, validationResult };
  }

  const text = await fetchText(url, {
    fetchImpl,
    timeoutMs: fetchTimeoutMs,
    maxBytes: maxResponseBytes,
    sleep
  });
  validationResult = validate(text);
  try {
    await writeCache(file, JSON.stringify(text));
  } catch (error) {
    warn(
      `Warning: could not cache managed Radius Recipe source: ${message(error)}`
    );
  }
  return { text, validationResult };
}

// The AWS deploy registers the aws-eks pack at the canvas pin, not at the
// release's pin, so an AWS lookup reads the pack that the deploy uses. #1130
// moves both to the release's pin, which parseRecipePackPin reads. The release's
// defaults still give the commit of each kube-recipes image in the pack.
const AWS_DEPLOY_RECIPE_PACK = {
  repository: RECIPE_PACK_REPO,
  commit: AWS_EKS_RECIPE_PACK.ref,
  name: "aws-eks",
  path: AWS_EKS_RECIPE_PACK.path
};

async function loadManagedRecipePack(releaseCommit, provider, options) {
  const label = recipePackLabel(provider);
  // The Azure entry keeps its original name, so existing caches stay valid.
  const { text: defaults, validationResult: pin } = await loadCachedText(
    `${MANAGED_RECIPES_CACHE_PATH}/defaults${provider === "azure" ? "" : `-${provider}`}.json`,
    releaseCommit,
    `${GENERATED_ROOT}/${releaseCommit}/${RADIUS_DEFAULTS_PATH}`,
    (text) =>
      provider === "aws" ?
        AWS_DEPLOY_RECIPE_PACK
      : parseRecipePackPin(text, provider),
    options
  );
  const { text: source } = await loadCachedText(
    `${MANAGED_RECIPES_CACHE_PATH}/${pin.name}/${pin.commit}/${path.posix.basename(pin.path, ".bicep")}.json`,
    releaseCommit,
    `https://raw.githubusercontent.com/${pin.repository}/${pin.commit}/${pin.path}`,
    (text) => validateRecipePack(text, label),
    options
  );
  return {
    name: pin.name,
    repository: pin.repository,
    commit: pin.commit,
    path: pin.path,
    defaults,
    source
  };
}

export async function resolveRadiusTypes(selectors, options = {}) {
  const parsed = selectors.map((selector) =>
    typeof selector === "string" ? parseResourceSelector(selector) : selector
  );
  const requested = parsed.map(
    (selector) =>
      `${selector.type}${selector.apiVersion ? `@${selector.apiVersion}` : ""}`
  );
  let current = requested.join(", ");
  let stage = "managed Radius identity";
  try {
    const identity = await queryManagedRadiusIdentity(options);
    // An AWS run reads the types that AWS models compile against. Its Recipes
    // still come from the managed release.
    const typesCommit =
      options.provider === "aws" ? AWS_RADIUS_TYPES.commit : identity.commit;

    stage = "generated resource index";
    const index = await loadGeneratedJson(
      "index.json",
      typesCommit,
      validateGeneratedIndex,
      options
    );
    if (index.cacheReady)
      await pruneCachedCommits(typesCommit, identity.commit, options);
    const loadedTypes = new Map();
    const resources = [];
    const notFound = [];
    const resolvedKeys = new Set();
    const notFoundTypes = new Set();
    for (const selector of parsed) {
      current = `${selector.type}${selector.apiVersion ? `@${selector.apiVersion}` : ""}`;
      stage = "resource selection";
      let selected;
      try {
        selected = selectResource(index.value, selector);
      } catch (error) {
        if (!(error instanceof DefinitionNotFoundError)) throw error;
        if (notFoundTypes.has(selector.type)) continue;
        notFoundTypes.add(selector.type);
        notFound.push({
          type: selector.type,
          message: error.message
        });
        continue;
      }

      const resolvedKey = `${selected.type}@${selected.apiVersion}`;
      if (resolvedKeys.has(resolvedKey)) continue;
      resolvedKeys.add(resolvedKey);

      stage = "generated namespace definitions";
      let types = loadedTypes.get(selected.reference.relativePath);
      if (types === undefined) {
        types = await loadGeneratedJson(
          selected.reference.relativePath,
          typesCommit,
          validateGeneratedTypes,
          options
        );
        loadedTypes.set(selected.reference.relativePath, types);
      }

      stage = "generated resource contract";
      let schema;
      try {
        schema = buildSchema(types.value, selected.reference.index);
      } catch (error) {
        if (!types.cached) throw error;
        await unlink(types.file).catch(
          // This requires a valid cached file to become unremovable concurrently.
          /* v8 ignore next */
          () => {}
        );
        types = await loadGeneratedJson(
          selected.reference.relativePath,
          typesCommit,
          validateGeneratedTypes,
          { ...options, skipCache: true }
        );
        loadedTypes.set(selected.reference.relativePath, types);
        schema = buildSchema(types.value, selected.reference.index);
      }

      resources.push({
        type: selected.type,
        apiVersion: selected.apiVersion,
        schema
      });
    }

    const provider = options.provider ?? "azure";
    const label = recipePackLabel(provider);
    const provenance =
      provider === "aws" ? "aws-deploy-pin" : "managed-release-default";
    if (resources.length > 0 && options.recipes !== false) {
      try {
        const pack = await loadManagedRecipePack(
          identity.commit,
          provider,
          options
        );
        for (const resource of resources) {
          try {
            const definition = extractRecipeDefinition(
              pack.source,
              resource.type,
              label
            );
            resource.recipe =
              definition === undefined ?
                {
                  status: "notFound",
                  provenance,
                  recipePack: pack.name,
                  repository: pack.repository,
                  commit: pack.commit,
                  path: pack.path,
                  message: `The managed ${label} Recipe pack does not contain a Recipe definition for "${resource.type}".`
                }
              : {
                  status: "available",
                  provenance,
                  recipePack: pack.name,
                  repository: pack.repository,
                  commit: pack.commit,
                  path: pack.path,
                  definition,
                  packDefinition: pack.source,
                  implementation: await resolveRecipeImplementation(
                    definition,
                    {
                      ...options,
                      resolveKubeRecipeCommit: () =>
                        parseResourceTypeCommit(pack.defaults, resource.type),
                      resolveRecipePackCommit: () => pack.commit
                    }
                  )
                };
          } catch (error) {
            const detail = message(error);
            resource.recipe = {
              status: "unavailable",
              provenance,
              recipePack: pack.name,
              repository: pack.repository,
              commit: pack.commit,
              path: pack.path,
              message: detail
            };
            const warn = options.warn ?? ((text) => console.error(text));
            warn(
              `Warning: could not resolve the managed ${label} Recipe for ${resource.type}: ${detail}`
            );
          }
        }
      } catch (error) {
        const detail = message(error);
        const recipe = {
          status: "unavailable",
          provenance,
          recipePack: provider === "azure" ? "azure" : "aws-eks",
          message: detail
        };
        for (const resource of resources) resource.recipe = recipe;
        const warn = options.warn ?? ((text) => console.error(text));
        warn(
          `Warning: could not resolve the managed ${label} Recipe pack: ${detail}`
        );
      }
    }

    return {
      contractVersion: CONTRACT_VERSION,
      extension: identity.extension,
      resources,
      notFound
    };
  } catch (error) {
    throw new Error(
      `Could not resolve "${current}" during ${stage}: ${message(error)}`,
      { cause: error }
    );
  }
}

// The card shows this many levels below `properties`; the saved file has the rest.
const CARD_DEPTH = 6;
const DESCRIPTION_LIMIT = 200;

// The first sentence of a generated description, and the sentence that gives
// its default, without the "(Optional)" or "(Read Only)" prefix that the
// card's flags already show.
function descriptionNote(text) {
  if (typeof text !== "string") return "";
  const clean = text
    .replace(/^\((?:Optional|Required|Read[ -]Only)\)\s*/iu, "")
    .replace(/\s+/gu, " ")
    .trim();
  // A sentence ends at . ! or ? before a capital letter, so "e.g. a value"
  // does not end one.
  const [first = "", ...rest] = clean.split(/(?<=[.!?])\s+(?=[A-Z`])/u);
  const fallback = rest.find((sentence) =>
    /^(?:[^.]*,\s*)?defaults to\b/iu.test(sentence)
  );
  return [first, fallback]
    .filter((sentence) => sentence !== undefined)
    .map((sentence) =>
      sentence.length > DESCRIPTION_LIMIT ?
        `${sentence.slice(0, DESCRIPTION_LIMIT - 3)}...`
      : sentence
    )
    .join(" ");
}

// The object whose properties a card lists under a property, if any.
function listedObject(schema) {
  if (!isObject(schema)) return undefined;
  if (schema.type === "array") return listedObject(schema.items);
  if (schema.type !== "object") return undefined;
  if (isObject(schema.properties) && Object.keys(schema.properties).length > 0)
    return schema;
  if (isObject(schema.variants)) return schema;
  return listedObject(schema.additionalProperties);
}

function typeLabel(schema) {
  if (!isObject(schema)) return "unknown";
  if (Array.isArray(schema.enum))
    return schema.enum.map((value) => `'${value}'`).join(" | ");
  if (typeof schema.const === "string") return `'${schema.const}'`;
  if (Array.isArray(schema.oneOf))
    return schema.oneOf.map(typeLabel).join(" | ");
  if (schema.type === "array") return `${typeLabel(schema.items)}[]`;
  if (schema.type === "object") {
    if (isObject(schema.variants))
      return `object, by ${schema.discriminator}: ${Object.keys(schema.variants)
        .map((name) => `'${name}'`)
        .join(" | ")}`;
    const named =
      isObject(schema.properties) && Object.keys(schema.properties).length > 0;
    return !named && isObject(schema.additionalProperties) ?
        `map of ${typeLabel(schema.additionalProperties)}`
      : "object";
  }
  return typeof schema.type === "string" ? schema.type : "unknown";
}

function propertyLine(name, schema, required, indent) {
  const flags = [
    ...(required ? ["required"] : []),
    ...(schema.readOnly ? ["read-only"] : []),
    ...(schema.writeOnly ? ["write-only"] : []),
    ...(schema.sensitive ? ["sensitive"] : [])
  ];
  const note = descriptionNote(schema.description);
  return `${indent}${name}: ${typeLabel(schema)}${flags.length > 0 ? ` (${flags.join(", ")})` : ""}${note ? ` - ${note}` : ""}`;
}

function propertyTree(schema, indent, depth, lines, skip = new Set()) {
  const object = listedObject(schema);
  if (object === undefined) return;
  if (depth > CARD_DEPTH) {
    lines.push(`${indent}... (deeper properties are in the saved JSON)`);
    return;
  }
  const required = new Set(object.required ?? []);
  for (const [name, property] of Object.entries(object.properties ?? {})) {
    if (skip.has(name)) continue;
    lines.push(propertyLine(name, property, required.has(name), indent));
    propertyTree(property, `${indent}  `, depth + 1, lines);
  }
  for (const [name, variant] of Object.entries(object.variants ?? {})) {
    lines.push(`${indent}when ${object.discriminator} is '${name}':`);
    propertyTree(
      variant,
      `${indent}  `,
      depth + 1,
      lines,
      new Set(Object.keys(object.properties ?? {}))
    );
  }
}

// What the deployed module takes and returns: its parameter names and the
// value and secret keys of its `result` output, when they are literal.
function implementationSummary(implementation) {
  if (!isObject(implementation)) return [];
  if (implementation.status !== "available")
    return [
      `  implementation: ${implementation.status}${implementation.message ? ` - ${implementation.message}` : ""}`
    ];
  const lines = [
    `  implementation: ${implementation.resolvedSource ?? implementation.source} (${implementation.format})`
  ];
  const template = implementation.template;
  if (!isObject(template)) return lines;
  if (isObject(template.parameters))
    lines.push(
      `    parameters: ${Object.keys(template.parameters).join(", ") || "none"}`
    );
  const result = template.outputs?.result?.value;
  if (isObject(result))
    for (const key of ["values", "secrets"]) {
      if (!(key in result)) continue;
      lines.push(
        `    ${key}: ${
          isObject(result[key]) ?
            Object.keys(result[key]).join(", ") || "none"
          : "computed by the template"
        }`
      );
    }
  return lines;
}

function recipeSummary(recipe) {
  if (!isObject(recipe)) return [];
  const lines = [
    `  Recipe: ${recipe.status}${recipe.recipePack ? ` in the ${recipe.recipePack} pack` : ""}${recipe.message ? ` - ${recipe.message}` : ""}`
  ];
  if (typeof recipe.definition === "string") {
    const block = recipe.definition.split("\n");
    const margin = Math.min(
      ...block
        .filter((line) => line.trim() !== "")
        .map((line) => line.length - line.trimStart().length)
    );
    lines.push(
      "  registration:",
      ...block.map((line) => `    ${line.slice(margin)}`)
    );
  }
  lines.push(...implementationSummary(recipe.implementation));
  return lines;
}

// One card for each resolved type: `name`, the `properties` tree with each
// property's type, flags, and first description sentence, then the Recipe.
export function formatTypeCards(contract, savedFile, { recipes = true } = {}) {
  const lines = [];
  for (const resource of contract.resources) {
    lines.push(`${resource.type}@${resource.apiVersion}`);
    const root = resource.schema;
    const required = new Set(root?.required ?? []);
    for (const name of ["name", "properties"]) {
      const property = root?.properties?.[name];
      if (property === undefined) continue;
      lines.push(propertyLine(name, property, required.has(name), "  "));
      if (name === "properties") propertyTree(property, "    ", 1, lines);
    }
    lines.push(...recipeSummary(resource.recipe), "");
  }
  for (const missing of contract.notFound)
    lines.push(`Not found: ${missing.type} - ${missing.message}`, "");
  lines.push(
    `Full JSON, with the schemas${recipes ? ", the Recipe pack, and each implementation template" : ""}, in a temporary file that needs no cleanup: ${savedFile}`
  );
  return `${lines.join("\n")}\n`;
}

// Starts a run and copies the published model files into it, so a stage needs
// no separate call to start its run before it looks up the types.
function beginWithModel(radiusDir) {
  const stagingDir = beginRun(radiusDir);
  const published = path.dirname(stagingDir);
  for (const entry of fs.readdirSync(published, { withFileTypes: true })) {
    if (
      entry.isFile() &&
      (MODEL_FILES.includes(entry.name) ||
        isPublishableExtraArtifact(entry.name))
    )
      fs.copyFileSync(
        path.join(published, entry.name),
        path.join(stagingDir, entry.name)
      );
  }
  return stagingDir;
}

// Outside the repository, so the file never reaches a commit or a published run.
async function saveContract(text) {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), "radius-types-"));
  const file = path.join(directory, "types.json");
  await fsp.writeFile(file, text, { mode: 0o600 });
  return file;
}

export async function main(
  args = process.argv.slice(2),
  {
    stdout = process.stdout,
    stderr = process.stderr,
    resolve = resolveRadiusTypes,
    writeConfig = writeStagedBicepConfig,
    writeResolvedTypes = writeStagedResolvedTypes,
    radiusDir
  } = {}
) {
  try {
    const parsed = parseArguments(args);
    if (parsed.help) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    let stagingInput = parsed.stagingDir;
    if (parsed.begin) {
      stagingInput = beginWithModel(radiusDir);
      stdout.write(`Staging directory: ${stagingInput}\n`);
    }
    const stagingDir = validateStagingDirectory(stagingInput);
    const contract = await resolve(parsed.selectors, {
      warn: (text) => stderr.write(`${text}\n`),
      recipes: parsed.recipes,
      provider: parsed.provider
    });
    const output = `${JSON.stringify({
      contractVersion: contract.contractVersion,
      resources: contract.resources,
      notFound: contract.notFound
    })}\n`;
    await writeConfig(stagingDir, contract.extension, parsed.provider);
    await writeResolvedTypes(stagingDir, contract.resources);
    const savedFile = await saveContract(output);
    stdout.write(
      formatTypeCards(contract, savedFile, { recipes: parsed.recipes })
    );
    return 0;
  } catch (error) {
    stderr.write(`${message(error)}\n`);
    return error?.exitCode === 2 ? 2 : 1;
  }
}

// Direct execution is verified in a child process, whose V8 data Vitest cannot merge.
/* v8 ignore next 7 */
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  main().then((code) => {
    process.exitCode = code;
  });
}
