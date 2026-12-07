// Helpers that the Radius modeling scripts share: running tools, finding Bicep
// and the Radius CLI, writing bicepconfig.json, reading the Recipe packs of a
// Radius release, writing the origin record, and the staged run that
// publishes a model. Each skill ships an identical copy.
// Node.js 18 or later.

import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MANAGED_TOOLS_DIR,
  RADIUS_BICEP_EXPERIMENTAL_FEATURES,
  bicepRestoresFromGhcr,
  compareRadiusVersions,
  hashAppBicepWith,
  radiusExtensionRefForRelease,
  radiusVersionFromExtensionRef
} from "./radius-rules.mjs";

/**
 * A problem that stops a script. Its message ends with the fix, and `next` is
 * the line that the script prints after it.
 */
export class Refusal extends Error {
  constructor(
    message,
    next = "Next: fix the problem, then run this command again."
  ) {
    super(message);
    this.next = next;
  }
}

/**
 * The output of a script that stopped on an error: the error as its only
 * problem, and what to do next. Deletes `started`, the run that the command's
 * `begin` created, so a failed `begin` leaves .radius/ as it was.
 */
export function stopped(error, started) {
  if (started) fs.rmSync(started, { recursive: true, force: true });

  return error instanceof Refusal ?
      `Problems:\n  1. ${error.message}\n${error.next}`
    : `The command could not run: ${error instanceof Error ? error.message : String(error)}\nNext: stop, and report this to the user.`;
}

/** Runs a command and returns its exit status and output. Never throws. */
export function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 10 * 60_000,
    ...options
  });

  return {
    status: result.error ? -1 : result.status,
    stdout: result.stdout ?? "",
    stderr: result.error ? result.error.message : result.stderr
  };
}

const isObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);

    return fs.statSync(file).size > 0;
  } catch {
    return false;
  }
}

/** The paths that a tool named `name` can have in `dir`: Windows adds .exe. */
const toolPaths = (dir, name) => [
  path.join(dir, `${name}.exe`),
  path.join(dir, name)
];

// Where the Radius extension for the Copilot app keeps the rad and Bicep
// binaries that it manages. Other agents have no copy there.
const managedBin = () => path.join(os.homedir(), ...MANAGED_TOOLS_DIR);

/**
 * The Radius CLI to use: $RADIUS_RAD_BINARY, the copy that the Radius
 * extension manages, or `rad` on PATH.
 */
export function findRad() {
  return (
    [process.env.RADIUS_RAD_BINARY, ...toolPaths(managedBin(), "rad")].find(
      (file) => file && isExecutable(file)
    ) ?? "rad"
  );
}

/**
 * Whether the Bicep CLI `bicep` is 0.46.1 or later, the oldest version that
 * restores an extension from GHCR. Compiles an empty file, which needs no
 * network, and reads the version that Bicep records in the template.
 */
function supportsOci(bicep) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "radius-bicep-version-"));

  try {
    const file = path.join(dir, "version.bicep");

    fs.writeFileSync(file, "");
    const { stdout } = run(bicep, ["build", file, "--stdout"], { cwd: dir });
    let version;

    try {
      version = JSON.parse(stdout)?.metadata?._generator?.version;
    } catch {
      version = undefined;
    }
    return bicepRestoresFromGhcr(String(version));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The Bicep CLI to use: $BICEP, the copy that the Radius extension manages,
 * the copy that `rad bicep download` writes, or `bicep` on PATH. When none
 * exists, downloads one with rad. Returns undefined when that fails. With
 * `oci`, uses only Bicep 0.46.1 or later. An executable $BICEP is the only
 * candidate, so a Bicep chosen on purpose is never replaced.
 */
export function findBicep({ oci = false } = {}) {
  const usable = (file) => isExecutable(file) && (!oci || supportsOci(file));
  const chosen = process.env.BICEP;

  if (chosen && isExecutable(chosen))
    return usable(chosen) ? chosen : undefined;
  const downloaded = toolPaths(path.join(os.homedir(), ".rad", "bin"), "bicep");
  const found = [...toolPaths(managedBin(), "bicep"), ...downloaded].find(
    usable
  );

  if (found) return found;

  if (
    run("bicep", ["--version"]).status === 0 &&
    (!oci || supportsOci("bicep"))
  )
    return "bicep";

  run(findRad(), ["bicep", "download"]);

  return downloaded.find(usable);
}

const OLDEST_RADIUS = "0.60";
/** Set to 1 to model with an edge build of rad. Only for Radius developers. */
export const EDGE_OVERRIDE = "RADIUS_MODELING_ALLOW_EDGE";

/**
 * The radius extension tag for a rad release: "0.62" for 0.62.0, the exact
 * tag "0.63.0-rc.1" for a prerelease, "edge" for edge, and undefined for
 * anything else.
 */
export function radiusTag(release) {
  const ref = radiusExtensionRefForRelease(String(release));

  return (ref && radiusVersionFromExtensionRef(ref)) || undefined;
}

/**
 * The installed rad: its release, its release commit, and the tag and
 * reference of the radius extension that it compiles with. Undefined when no
 * rad runs. Refuses a release that the modeling scripts do not support. An
 * edge build needs $RADIUS_MODELING_ALLOW_EDGE=1, and then has a `warning`.
 */
export function installedRadius() {
  let identity;

  try {
    identity = JSON.parse(
      run(findRad(), ["version", "--cli", "-o", "json"]).stdout
    );
  } catch {
    return undefined;
  }
  // `--cli` prints the release at the top level; without it, under `cli`.
  const release = String(identity?.release ?? identity?.cli?.release).trim();
  const commit = String(identity?.commit ?? identity?.cli?.commit);
  const tag = radiusTag(release);

  if (!tag)
    throw new Refusal(
      `The installed rad reports the release '${release}', which is not a Radius release. Fix: install a Radius CLI release, then run this again.`
    );

  if (tag === "edge" && process.env[EDGE_OVERRIDE] !== "1")
    throw new Refusal(
      "The installed rad is an edge build, whose Radius types can change at any time. Fix: install a Radius CLI release, or set the developer override that CONTRIBUTING.md in radius-project/ai-extensions describes."
    );

  if (compareRadiusVersions(tag, OLDEST_RADIUS) < 0)
    throw new Refusal(
      `The installed rad is Radius ${release}, but the modeling scripts need Radius ${OLDEST_RADIUS} or later. Fix: upgrade the Radius CLI to ${OLDEST_RADIUS} or later, then run this again.`
    );

  return {
    release,
    commit: /^[0-9a-f]{40}$/.test(commit) ? commit : undefined,
    tag,
    ref: radiusExtensionRefForRelease(release),
    warning:
      tag === "edge" ?
        "The installed rad is an edge build, so the model uses the radius edge types, which can change and may not match this rad."
      : undefined
  };
}

/**
 * The radius extension that a bicepconfig.json with the radius pin `pinned`
 * compiles against with the installed rad `cli`, and how the pin changes:
 * "add" when the pin is missing or blank, "move" when it is an older Radius
 * version. Any other pin, such as `latest` or `edge`, stays. Refuses a pin newer than
 * rad, because moving it back would put the model on older types.
 */
function radiusPin(pinned, cli, file) {
  if (typeof pinned !== "string" || !pinned.trim()) {
    if (!cli)
      throw new Refusal(
        `No Radius CLI was found, and ${file} names no radius extension, so the Radius version of the model is unknown. Fix: install the Radius CLI ${OLDEST_RADIUS} or later, then run this again.`
      );

    return { ref: cli.ref, change: "add" };
  }
  const pin = radiusVersionFromExtensionRef(pinned);
  const order = cli ? compareRadiusVersions(pin, cli.tag) : null;

  if (order > 0)
    throw new Refusal(
      `The model pins Radius ${pin}, but the installed rad is ${cli.tag}. Fix: switch to a Radius CLI release ${pin} or later, then run this again.`
    );

  return order < 0 ?
      { ref: cli.ref, change: "move", from: pin }
    : { ref: pinned.trim() };
}

function decodeUtf32(bytes, littleEndian) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let text = "";

  for (let offset = 0; offset + 4 <= bytes.length; offset += 4) {
    const codePoint = view.getUint32(offset, littleEndian);
    text += String.fromCodePoint(codePoint <= 0x10ffff ? codePoint : 0xfffd);
  }

  return text;
}

/** A file's text as Bicep reads it: its byte-order mark selects the encoding, and UTF-8 is the default. */
export function decodeText(bytes) {
  const [first, second, third, fourth] = bytes;

  if (first === 0xef && second === 0xbb && third === 0xbf)
    return bytes.subarray(3).toString("utf8");

  if (first === 0xff && second === 0xfe && third === 0 && fourth === 0)
    return decodeUtf32(bytes.subarray(4), true);

  if (first === 0 && second === 0 && third === 0xfe && fourth === 0xff)
    return decodeUtf32(bytes.subarray(4), false);

  if (first === 0xff && second === 0xfe)
    return bytes.subarray(2).toString("utf16le");

  if (first === 0xfe && second === 0xff)
    return Buffer.from(bytes.subarray(2, bytes.length - (bytes.length % 2)))
      .swap16()
      .toString("utf16le");

  return bytes.toString("utf8");
}

/**
 * Replaces each comment outside a string with a space. Returns null for an
 * unterminated block comment, which Bicep refuses too.
 */
function stripJsonComments(text) {
  let output = "";
  let index = 0;
  let inString = false;

  while (index < text.length) {
    const character = text[index];

    if (inString) {
      const escape = character === "\\";

      inString = escape || character !== '"';
      output += text.slice(index, index + (escape ? 2 : 1));
      index += escape ? 2 : 1;
    } else if (text.startsWith("//", index)) {
      const end = text.slice(index).search(/[\r\n]/u);

      if (end === -1) break;
      output += " ";
      index += end;
    } else if (text.startsWith("/*", index)) {
      const end = text.indexOf("*/", index + 2);

      if (end === -1) return null;
      output += " ";
      index = end + 2;
    } else {
      inString = character === '"';
      output += character;
      index += 1;
    }
  }

  return output;
}

/**
 * A parsed bicepconfig.json, which is JSON with comments as Bicep reads it: a
 * // comment also ends at a carriage return, and a duplicate key takes its
 * last value. Returns `{ config }`, with `comments: true` when the text has a
 * comment, or why it cannot be parsed, as `{ error }`.
 */
export function parseBicepConfig(text) {
  const json = stripJsonComments(text);

  if (json === null) return { error: "it has an unterminated comment" };

  try {
    return {
      config: JSON.parse(json),
      ...(json !== text && { comments: true })
    };
  } catch (error) {
    return { error: error.message };
  }
}

/**
 * The parsed bicepconfig.json, as `{ config, comments }`, or undefined when it
 * is not a JSON object with an optional `extensions` object. Bicep, and the
 * check of its security rules, report what is wrong with it.
 */
function parseConfig(bytes) {
  const { config, comments = false } = parseBicepConfig(decodeText(bytes));

  return (
      isObject(config) &&
        (config.extensions === undefined || isObject(config.extensions))
    ) ?
      { config, comments }
    : undefined;
}

// Rewriting a config with JSON.stringify drops its comments.
const LOST_COMMENTS =
  " Its comments were removed, because the script rewrote the file.";

/**
 * Makes sure `dir/bicepconfig.json` loads the radius extension of the
 * installed rad release. Writes the file when it is missing, adds a missing or
 * blank radius alias and keeps the other settings, and moves an older release
 * pin forward, from ACR to GHCR when the release is on GHCR. It never moves a
 * pin back, refuses a pin newer than rad, and leaves any other reference, such
 * as `latest`, alone. It also turns on the experimental features that a Radius
 * model needs, including ociEnabled for GHCR. Returns a note when it writes or
 * warns, and refuses when it needs rad and finds none.
 */
export function ensureBicepConfig(dir) {
  const file = path.join(dir, "bicepconfig.json");
  const cli = installedRadius();
  const bytes = readRegularFile(file);
  const { config, comments } =
    (bytes ?
      parseConfig(bytes)
    : {
        config: {
          experimentalFeaturesEnabled: {
            ...RADIUS_BICEP_EXPERIMENTAL_FEATURES
          },
          extensions: {}
        }
      }) ?? {};
  const pin = config && radiusPin(config.extensions?.radius, cli, file);
  const features = config?.experimentalFeaturesEnabled ?? {};
  // A file that does not parse, or a value that is not an object, is left for
  // Bicep to report.
  const missing =
    config && isObject(features) ?
      Object.keys(RADIUS_BICEP_EXPERIMENTAL_FEATURES).filter(
        (name) => features[name] !== true
      )
    : [];
  const notes = [cli?.warning];

  if (pin?.change || missing.length > 0) {
    if (pin?.change)
      config.extensions = { ...config.extensions, radius: pin.ref };

    if (missing.length > 0)
      config.experimentalFeaturesEnabled = {
        ...features,
        ...RADIUS_BICEP_EXPERIMENTAL_FEATURES
      };
    writeFileAtomic(file, `${JSON.stringify(config, null, 2)}\n`);
    const changes = [
      !bytes ? `Wrote ${file} for the ${pin.ref} extension.`
      : pin?.change === "add" ? `Added the ${pin.ref} extension to ${file}.`
      : pin?.change === "move" ?
        `Moved the radius extension in ${file} from ${pin.from} to ${cli.tag}, the installed Radius release.`
      : "",
      bytes && missing.length > 0 ?
        `Turned on the Bicep features ${missing.join(" and ")} in ${file}.`
      : ""
    ].filter(Boolean);

    notes.push(`${changes.join(" ")}${comments ? LOST_COMMENTS : ""}`);
  }

  return notes.filter(Boolean).join(" ") || undefined;
}

/**
 * Whether the bicepconfig.json in `dir` loads an extension from GHCR, which
 * needs Bicep 0.46.1 or later.
 */
export function usesGhcr(dir) {
  const bytes = readRegularFile(path.join(dir, "bicepconfig.json"));
  const extensions = bytes && parseConfig(bytes)?.config.extensions;

  return (
    isObject(extensions) &&
    Object.values(extensions).some(
      (ref) => typeof ref === "string" && /^br:ghcr\.io\//i.test(ref.trim())
    )
  );
}

/**
 * The radius extension that the model in `dir` compiles against: the pin in
 * its bicepconfig.json as ensureBicepConfig leaves it, or the installed rad's.
 * Writes nothing. Returns `{ ref, warning }`.
 */
export function radiusTypesRef(dir) {
  const file = path.join(dir, "bicepconfig.json");
  const cli = installedRadius();
  const bytes = readRegularFile(file);
  const pinned = bytes && parseConfig(bytes)?.config.extensions?.radius;

  return { ref: radiusPin(pinned, cli, file).ref, warning: cli?.warning };
}

/**
 * How long `rad bicep publish-extension` may take: less than the 300 seconds
 * that the Radius canvas gives a whole check, as for a Bicep compile.
 */
const PUBLISH_EXTENSION_TIMEOUT = 120_000;

/**
 * Compiles `dir/custom-types.yaml`, the schema of the app's custom resource
 * types, into the local Bicep extension `dir/custom-types.tgz`, and points the
 * `customTypes` extension in bicepconfig.json at it. When the schema does not
 * exist, removes both. rad compiles with the Bicep CLI `bicep`. Returns a
 * problem, or undefined. Changes nothing when bicepconfig.json is missing or
 * not a JSON object, which the compile and the security rule check report.
 * Adds a note to `notes` when it rewrites a bicepconfig.json with comments.
 */
export function buildCustomTypes(dir, bicep = findBicep(), notes = []) {
  const schema = path.join(dir, "custom-types.yaml");
  const extension = path.join(dir, "custom-types.tgz");
  const configFile = path.join(dir, "bicepconfig.json");
  const bytes = readRegularFile(configFile);
  const { config, comments } = (bytes && parseConfig(bytes)) ?? {};
  const alias = "./custom-types.tgz";
  const exists = fs.existsSync(schema);

  if (!config) return undefined;

  if (exists) {
    const built = run(
      findRad(),
      [
        "bicep",
        "publish-extension",
        "--from-file",
        schema,
        "--target",
        extension,
        "--force"
      ],
      {
        cwd: dir,
        timeout: PUBLISH_EXTENSION_TIMEOUT,
        // rad otherwise looks only in ~/.rad/bin, which the managed install
        // leaves empty. It needs a path, not a command name.
        env: {
          ...process.env,
          ...(path.isAbsolute(String(bicep)) && { BICEP: bicep })
        }
      }
    );

    // No exit code: rad did not start, ran past the timeout, or was stopped.
    if (built.status === -1 || built.status === null)
      return `rad did not finish building custom-types.yaml into a Bicep extension: ${built.stderr.trim() || "it stopped without an exit code"}. It must start and finish within ${PUBLISH_EXTENSION_TIMEOUT / 1000} seconds. Fix: check that the Radius CLI runs, then run check again; if it stops again, report this to the user.`;

    if (built.status !== 0)
      return `custom-types.yaml does not compile into a Bicep extension: ${(built.stderr || built.stdout).trim()} Fix: correct custom-types.yaml.`;
  } else fs.rmSync(extension, { force: true });

  if (exists !== (config.extensions?.customTypes === alias)) {
    config.extensions = { ...config.extensions, customTypes: alias };
    if (!exists) delete config.extensions.customTypes;
    writeFileAtomic(configFile, `${JSON.stringify(config, null, 2)}\n`);

    if (comments)
      notes.push(
        `${exists ? "Added" : "Removed"} the customTypes extension in ${configFile}.${LOST_COMMENTS}`
      );
  }

  return undefined;
}

// Radius releases before the azure-aks rename (0.60 and 0.61) publish the AKS
// pack as `azure`. A release uses the first pack in its list that its
// deploy/manifest/defaults.yaml pins.
export const RECIPE_PACKS = {
  azure: [
    { name: "azure-aks", path: "recipe-packs/azure-aks/azure-aks.bicep" },
    { name: "azure", path: "recipe-packs/azure/aks-recipepack.bicep" }
  ]
};

/**
 * The entries of the `recipePacks:` list in a Radius release's
 * deploy/manifest/defaults.yaml, each as `{ name, repo, ref }`. Skips
 * comments and nested values, and reads the fields in any order.
 */
export function recipePackEntries(text) {
  const entries = [];
  let section;
  let itemIndent;
  let keyIndent;

  const field = (entry, text) => {
    const [, key, value] = /^([\w-]+):\s*(.*)$/.exec(text) ?? [];

    if (["name", "repo", "ref"].includes(key))
      entry[key] = value.replace(/^(["'])(.*)\1$/, "$2");
  };

  for (const line of String(text).split(/\r?\n/)) {
    const content = line.replace(/(^|\s)#.*$/, "").trimEnd();
    const indent = content.length - content.trimStart().length;
    const item = /^(\s*-\s+)(.*)$/.exec(content);

    if (!content) continue;

    if (section === undefined) {
      if (/^\s*recipePacks:$/.test(content)) section = indent;
      continue;
    }

    if (indent < section || (indent === section && !item)) break;

    if (item && indent === (itemIndent ??= indent)) {
      entries.push({});
      keyIndent = item[1].length;
      field(entries.at(-1), item[2]);
    } else if (indent === keyIndent) field(entries.at(-1), content.trim());
  }

  return entries;
}

/** The pack of `provider` that defaults.yaml pins, with its repo and ref, or undefined. */
export function pinnedRecipePack(defaults, provider) {
  const entries = recipePackEntries(defaults);

  for (const pack of RECIPE_PACKS[provider]) {
    const entry = entries.find(({ name }) => name === pack.name);

    if (entry) return { ...pack, repo: entry.repo, ref: entry.ref };
  }

  return undefined;
}

// A Recipe key of a pack, at the start of a line, so a commented-out entry
// does not count.
const RECIPE_KEY =
  /^[ \t]*'(Radius(?:\.[A-Za-z][A-Za-z0-9]*)+\/[A-Za-z][A-Za-z0-9]*)'[ \t]*:[ \t]*\{/gm;

/** The resource types that a Recipe pack's Bicep source has a Recipe for. */
export function recipePackTypes(source) {
  return new Set([...source.matchAll(RECIPE_KEY)].map((match) => match[1]));
}

/**
 * The `'<type>': { ... }` block of a Recipe pack's Bicep source, or undefined.
 * Braces in strings and comments do not count.
 */
export function recipeEntry(source, type) {
  const key = [...source.matchAll(RECIPE_KEY)].find(
    (match) => match[1] === type
  );

  if (!key) return undefined;
  let depth = 0;

  for (let i = key.index + key[0].length - 1; i < source.length; i += 1) {
    if (source.startsWith("//", i)) i = source.indexOf("\n", i) >>> 0;
    else if (source[i] === "'")
      for (i += 1; i < source.length && source[i] !== "'"; i += 1)
        i += Number(source[i] === "\\");
    else if (source[i] === "{") depth += 1;
    else if (source[i] === "}" && (depth -= 1) === 0)
      return source.slice(key.index + key[0].indexOf("'"), i + 1);
  }

  return undefined;
}

async function download(url) {
  let response;

  try {
    response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    throw new Refusal(
      `Could not download ${url}: ${error.message}. Fix: check the network connection, then run this again.`
    );
  }

  if (!response.ok)
    throw new Refusal(
      `Could not download ${url}: HTTP ${response.status}. Fix: check the network connection, then run this again.`
    );

  return response.text();
}

/**
 * The Recipe pack of `provider` for the installed Radius release, as
 * `{ name, source }`: the release's defaults.yaml pins the pack's commit.
 */
export async function readRecipePack(provider) {
  const cli = installedRadius();

  if (!cli?.commit)
    throw new Refusal(
      `No Radius CLI was found, or rad reports no release commit, so its Recipe packs are unknown. Fix: install the Radius CLI ${OLDEST_RADIUS} or later, then run this again.`
    );
  const pack = pinnedRecipePack(
    await download(
      `https://raw.githubusercontent.com/radius-project/radius/${cli.commit}/deploy/manifest/defaults.yaml`
    ),
    provider
  );
  const names = RECIPE_PACKS[provider].map(({ name }) => name).join(" or ");

  if (!pack)
    throw new Refusal(
      `Radius ${cli.release} pins no ${names} Recipe pack in its defaults.yaml. Fix: tell the user that the modeling scripts know no ${provider} Recipe pack for this Radius release.`
    );
  const repo = /^github\.com\/([\w.-]+\/[\w.-]+)$/.exec(String(pack.repo))?.[1];

  if (!repo || !/^[0-9a-f]{40}$/.test(String(pack.ref)))
    throw new Refusal(
      `Radius ${cli.release} pins the ${pack.name} Recipe pack without a GitHub repository and a full commit. Fix: tell the user.`
    );

  return {
    name: pack.name,
    source: await download(
      `https://raw.githubusercontent.com/${repo}/${pack.ref}/${pack.path}`
    )
  };
}

/** The hash that the origin record keeps of a model. Tools compare it to tell whether the model changed. */
export function hashModel(text) {
  return hashAppBicepWith(createHash, text);
}

/** The Radius version that bicepconfig.json in `dir` pins, or "" when it pins none. */
function pinnedRadiusVersion(dir) {
  try {
    const pin = parseConfig(fs.readFileSync(path.join(dir, "bicepconfig.json")))
      ?.config.extensions?.radius;

    return (
        /^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(radiusVersionFromExtensionRef(pin))
      ) ?
        radiusVersionFromExtensionRef(pin)
      : "";
  } catch {
    return "";
  }
}

/**
 * Writes `app.origin.json` beside the model after a stage's check passes. It
 * records the source commit, the Radius version that bicepconfig.json pins,
 * the hash of the model, and the stage, so a tool such as the Radius canvas
 * can tell a current model from a stale or hand-edited one.
 *
 * `start` is the model that a later stage began from. When the existing record
 * describes that model, its source commit is kept: the model still comes from
 * that commit. When no commit is known, removes the existing record, which
 * describes another model. Returns a note for the check's output.
 */
export function writeOrigin(file, { stage, provider, start } = {}) {
  const dir = path.dirname(file);
  const target = path.join(dir, "app.origin.json");
  let previous;

  try {
    previous = JSON.parse(fs.readFileSync(target, "utf8"));
  } catch {
    previous = undefined;
  }
  const keep =
    start !== undefined &&
    typeof previous?.sourceCommit === "string" &&
    previous.appBicepHash === hashModel(start);
  const head = run("git", ["-C", dir, "rev-parse", "HEAD"]);
  const sourceCommit =
    keep ? previous.sourceCommit
    : head.status === 0 ? head.stdout.trim()
    : "";

  if (!sourceCommit) {
    fs.rmSync(target, { force: true });

    return `${target} was not written, because ${dir} is not in a git checkout with a commit.`;
  }
  const origin = {
    generatedAt: new Date().toISOString(),
    sourceCommit,
    radiusVersion: pinnedRadiusVersion(dir),
    appBicepHash: hashModel(fs.readFileSync(file, "utf8")),
    stage,
    ...((provider ?? previous?.provider) ?
      { provider: provider ?? previous.provider }
    : {})
  };
  writeFileAtomic(target, `${JSON.stringify(origin, null, 2)}\n`);

  return `Recorded the source commit and the ${stage} stage in app.origin.json.`;
}

// A stage never writes into .radius/ directly. `begin` copies the published
// files into a staging directory, the agent edits the copy, and a passing check
// moves the files into .radius/. A run that fails or stops leaves .radius/ as
// it was. The Radius canvas reads `.radius/.staging-*` as a run in progress.
const STAGING_PREFIX = ".staging-";
const IGNORE_RULE = `${STAGING_PREFIX}*/`;
const PUBLISHED = [
  "app.bicep",
  "bicepconfig.json",
  "app.origin.json",
  "custom-types.yaml",
  "custom-types.tgz",
  "custom-recipe-pack.bicep"
];
/** The checks that one run allows: the first check and five repairs. */
export const CHECK_LIMIT = 6;

/** Whether a file in .radius/ belongs to the published model. */
function isPublished(name) {
  return PUBLISHED.includes(name) || /^[A-Za-z0-9-]+-recipe\.bicep$/.test(name);
}

/**
 * Whether a run was started by another tool, such as the Radius canvas, which
 * names it `.staging-managed-<id>`, and publishes and ends it itself. The name
 * decides, because an agent can edit the run's files.
 */
export function isManagedRun(dir) {
  return path
    .basename(dir)
    .toLowerCase()
    .startsWith(`${STAGING_PREFIX}managed-`);
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * The bytes of a regular file, read without following a symbolic link, or
 * undefined when nothing is there. Refuses a link, a folder, or another kind
 * of entry, so a model never includes a file from outside the repository.
 */
function readRegularFile(file) {
  const refusal = (detail) =>
    new Refusal(
      `${file} is not a regular file${detail}. Fix: replace it with a regular file; model files cannot be symbolic links or folders.`
    );
  let fd;

  try {
    // Windows has no O_NOFOLLOW or O_NONBLOCK, and a bitwise OR reads a
    // missing constant as 0.
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
    );
  } catch (error) {
    // Without O_NOFOLLOW, a dangling link can also fail with ENOENT.
    if (
      error.code === "ENOENT" &&
      !fs.lstatSync(file, { throwIfNoEntry: false })
    )
      return undefined;
    throw refusal(` (${error.code})`);
  }

  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    const entry = fs.lstatSync(file, { bigint: true });

    if (
      !opened.isFile() ||
      !entry.isFile() ||
      entry.dev !== opened.dev ||
      entry.ino !== opened.ino
    )
      throw refusal("");

    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function isRealDirectory(dir) {
  const entry = fs.lstatSync(dir, { throwIfNoEntry: false });

  return entry !== undefined && entry.isDirectory();
}

/** Writes a file through a new file and a rename, so it never writes through a link. */
function writeFileAtomic(file, data, scratch = path.dirname(file)) {
  const temporary = path.join(scratch, `.${randomUUID()}.tmp`);

  fs.writeFileSync(temporary, data, { flag: "wx" });
  fs.renameSync(temporary, file);
}

/** The published files in `dir`, by name in sorted order. */
function publishedFiles(dir) {
  return new Map(
    fs
      .readdirSync(dir)
      .filter(isPublished)
      .sort()
      .map((name) => [name, readRegularFile(path.join(dir, name))])
  );
}

function hashes(files) {
  return Object.fromEntries(
    [...files].map(([name, bytes]) => [name, sha256(bytes)])
  );
}

/**
 * Starts a run: makes `.radius/.staging-<id>/` with a copy of the published
 * files, and `start.bicep`, the model that the run starts from. Reads every
 * file before it creates the run, and refuses links. Returns the staging
 * directory.
 */
export function beginRun(radiusDir = path.resolve(".radius")) {
  const exists = fs.lstatSync(radiusDir, { throwIfNoEntry: false });

  if (exists && !exists.isDirectory())
    throw new Refusal(
      `${radiusDir} is not a directory, so no run was started. Fix: replace it with a real directory; .radius cannot be a symbolic link.`
    );
  const files = exists ? publishedFiles(radiusDir) : new Map();

  if (exists) readRegularFile(path.join(radiusDir, ".gitignore"));
  fs.mkdirSync(radiusDir, { recursive: true });
  const dir = path.join(radiusDir, `${STAGING_PREFIX}${randomUUID()}`);
  const record = { version: 1, startedAt: new Date().toISOString() };

  fs.mkdirSync(dir);

  try {
    // Hides the run from git from the start, so a stopped run is never committed.
    fs.writeFileSync(path.join(dir, ".gitignore"), "*\n", { flag: "wx" });

    for (const [name, bytes] of files)
      fs.writeFileSync(path.join(dir, name), bytes, { flag: "wx" });

    if (files.has("app.bicep"))
      fs.writeFileSync(path.join(dir, "start.bicep"), files.get("app.bicep"), {
        flag: "wx"
      });
    fs.writeFileSync(
      path.join(dir, "run.json"),
      `${JSON.stringify({ ...record, baseline: hashes(files) }, null, 2)}\n`,
      { flag: "wx" }
    );
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }

  return dir;
}

/**
 * The staging directory that `arg` names, or undefined when `arg` does not
 * name one. Refuses a directory that is not a real directory directly inside
 * `radiusDir`.
 */
export function runDir(arg, radiusDir = path.resolve(".radius")) {
  const dir = path.resolve(
    arg && path.basename(arg) === "app.bicep" ? path.dirname(arg) : (arg ?? "")
  );

  if (!path.basename(dir).startsWith(STAGING_PREFIX)) return undefined;

  if (
    !isRealDirectory(radiusDir) ||
    !isRealDirectory(dir) ||
    fs.realpathSync(path.dirname(dir)) !== fs.realpathSync(radiusDir)
  )
    throw new Refusal(
      `${dir} is not a staging directory in ${radiusDir}. Fix: pass the staging directory that begin printed, from the application's directory.`
    );

  return dir;
}

/** The run's record, run.json. Refuses a missing or damaged one. */
function readRun(dir) {
  const file = path.join(dir, "run.json");
  let record;

  try {
    record = JSON.parse(readRegularFile(file).toString("utf8"));
  } catch {
    record = undefined;
  }

  if (
    !isObject(record?.baseline) ||
    !Object.entries(record.baseline).every(
      ([name, hash]) => isPublished(name) && /^[0-9a-f]{64}$/.test(hash)
    ) ||
    !(record.checks === undefined || Number.isSafeInteger(record.checks))
  )
    throw new Refusal(
      `The run record ${file} is missing or damaged, so this run cannot be checked or published. Fix: run abort, then begin a new run.`,
      `Staging directory: ${dir}\nNext: run abort, then begin a new run.`
    );

  return record;
}

function writeRun(dir, record) {
  writeFileAtomic(
    path.join(dir, "run.json"),
    `${JSON.stringify(record, null, 2)}\n`
  );
}

/**
 * The refusal for a run whose last publish could not put every file back: the
 * previous versions of the published files wait in `<run>/.previous`, and
 * check and abort would delete them. Undefined when nothing waits.
 */
function recoveryRefusal(dir) {
  const previous = path.join(dir, ".previous");
  const waiting = isRealDirectory(previous) ? fs.readdirSync(previous) : [];

  return waiting.length > 0 ?
      new Refusal(
        `A publish of this run failed and could not put every file back, so the previous versions of ${waiting.join(", ")} wait in ${previous}. Fix: move each file in ${previous} back into ${path.dirname(dir)}, replacing the file there, then run abort.`,
        `Staging directory: ${dir}\nNext: restore the files as the fix says, or ask the user to. Check and abort refuse this run until ${previous} is empty.`
      )
    : undefined;
}

function refuseRecovery(dir) {
  const refusal = recoveryRefusal(dir);

  if (refusal) throw refusal;
}

/** The line that tells the agent what to do when a run used all its checks. */
const limitNext = (dir) =>
  `Staging directory: ${dir}\nNext: ${isManagedRun(dir) ? "stop, and end the run the way its instructions say" : "run abort"}, then report the remaining problems to the user.`;

/**
 * Starts a `check` of the run in `dir`: refuses a run that waits for its
 * backups to be restored, a damaged run record, and a run that used all
 * CHECK_LIMIT checks. Otherwise counts the check in run.json before the check
 * compiles. A record without a count, such as one that the canvas writes,
 * starts at 0.
 */
export function startCheck(dir) {
  refuseRecovery(dir);
  const record = readRun(dir);
  const checks = record.checks ?? 0;

  if (checks >= CHECK_LIMIT)
    throw new Refusal(
      `This run already used its ${CHECK_LIMIT} checks: the first check and ${CHECK_LIMIT - 1} repairs, so this check did not run. Fix: stop repairing this run.`,
      limitNext(dir)
    );
  writeRun(dir, { ...record, checks: checks + 1 });
}

/**
 * The lines that end the output of a command that found `problems` in the run
 * in `dir`: a note when a check found the same problems as the previous failed
 * check, the staging directory, and the Next: line. `fix` is the script's
 * next step, and `abort` its abort command. Returns "" when the run is gone,
 * because the problem then says what to do.
 */
export function afterProblems(dir, problems, { check, fix, abort }) {
  if (!isRealDirectory(dir)) return "";
  const lines = [];
  const record = readRun(dir);

  if (check) {
    const hash = sha256(JSON.stringify(problems));

    if (record.lastProblems === hash)
      lines.push(
        "Note: the last fix did not change the result. This check found the same problems as the previous check, so a different fix is needed."
      );
    writeRun(dir, { ...record, lastProblems: hash });
  }
  const recovery = recoveryRefusal(dir);

  if (recovery) lines.push(recovery.next);
  else if ((record.checks ?? 0) >= CHECK_LIMIT)
    lines.push(
      `Note: this run used all ${CHECK_LIMIT} of its checks.`,
      limitNext(dir)
    );
  else
    lines.push(
      `Staging directory: ${dir}\nNext: ${fix}.${isManagedRun(dir) ? "" : ` To stop, run \`${abort}\`.`}`
    );

  return lines.join("\n");
}

/** Deletes a run and writes nothing. Refuses a managed run, and a run that waits for recovery. */
export function abortRun(dir) {
  if (isManagedRun(dir))
    throw new Refusal(
      `${dir} is a run that another tool, such as the Radius canvas, started and ends itself. Fix: do not abort it.`,
      "Next: stop, and end the run the way its instructions say."
    );
  refuseRecovery(dir);
  fs.rmSync(dir, { recursive: true, force: true });

  return `Deleted ${dir}. Nothing was written: .radius/ is as it was before the run.`;
}

/**
 * The files in `names` that git ignores in `radiusDir`, each as
 * `{ file, rule }`. A file that git tracks is never ignored.
 */
function ignoredFiles(radiusDir, names) {
  const result = run(
    "git",
    ["-C", radiusDir, "check-ignore", "-v", "-z", "--stdin"],
    { input: names.map((name) => `${name}\0`).join("") }
  );

  if (![0, 1].includes(result.status))
    throw new Refusal(
      `git could not check whether it ignores the model files: ${result.stderr.trim()} Fix: correct the git checkout, then run check again.`
    );
  const fields = result.stdout.split("\0");
  const ignored = [];

  // Each match is the source, line, pattern, and path. A pattern that starts
  // with ! is an exception, so its path is not ignored.
  for (let i = 0; i + 3 < fields.length; i += 4)
    if (!fields[i + 2].startsWith("!"))
      ignored.push({
        file: `.radius/${fields[i + 3]}`,
        rule: `the rule '${fields[i + 2]}' in ${fields[i]}, line ${fields[i + 1]}`
      });

  return ignored;
}

/**
 * Moves the run's files into .radius/, removes the published files that the
 * run deleted, deletes the run, and stages the files in git. Refuses a blank
 * model, a link, and a run that waits for recovery. Refuses, and deletes the
 * run, when a published file changed after `begin`. Refuses, and changes
 * nothing, when git ignores a file that it would publish and does not track
 * yet. When a move fails,
 * puts every file back, keeps the run, and refuses; when a file cannot be put
 * back, keeps its previous version in `<run>/.previous`. Returns
 * `{ ok, published, message }`.
 *
 * A run that another tool started (see isManagedRun) is published by that
 * tool, so this function then changes nothing.
 */
export function publishRun(dir) {
  const radiusDir = path.dirname(dir);

  if (isManagedRun(dir))
    return {
      ok: true,
      published: false,
      message: `Did not publish ${dir}, because the tool that started the run publishes it.`
    };
  refuseRecovery(dir);
  const { baseline } = readRun(dir);
  const now = hashes(publishedFiles(radiusDir));
  const changed = [
    ...new Set([...Object.keys(baseline), ...Object.keys(now)])
  ].filter((name) => baseline[name] !== now[name]);

  if (changed.length > 0) {
    fs.rmSync(dir, { recursive: true, force: true });

    return {
      ok: false,
      published: false,
      message: `${changed.map((name) => `.radius/${name}`).join(", ")} changed while this run was working, so the run was deleted and nothing was written. Edit only the files in the staging directory. Next: run begin again.`
    };
  }
  const files = publishedFiles(dir);

  if (!files.get("app.bicep")?.toString("utf8").trim())
    return {
      ok: false,
      published: false,
      message:
        "The staged app.bicep is empty. Fix: write the model there, then run check again."
    };
  const staged = [...files.keys()];
  const deleted = Object.keys(baseline).filter((n) => !files.has(n));
  const ignoreFile = path.join(radiusDir, ".gitignore");
  const rules = readRegularFile(ignoreFile)?.toString("utf8") ?? "";
  const addRule = !rules
    .split(/\r?\n/)
    .some((line) => line.trim() === IGNORE_RULE);
  const inGit =
    run("git", ["-C", radiusDir, "rev-parse", "--show-toplevel"]).status === 0;
  const toStage = [...(addRule ? [".gitignore"] : []), ...staged];
  const ignored = inGit ? ignoredFiles(radiusDir, toStage) : [];

  if (ignored.length > 0)
    return {
      ok: false,
      published: false,
      message: `git ignores ${ignored.map(({ file, rule }) => `${file} (${rule})`).join(", ")}, so nothing was published: the model needs every file in git, and this run stops until git can track them. Fix: tell the user to change .gitignore so that git tracks these files, for example with the exception !${ignored[0].file} after the rule, or by removing a rule that ignores the whole .radius/ folder. Then run check again.`
    };
  // The published files that the run replaces or deletes wait here, so that a
  // failed move can put them back.
  const previous = path.join(dir, ".previous");
  const moves = [];

  const move = (from, to) => {
    fs.renameSync(from, to);
    moves.push([from, to]);
  };

  // refuseRecovery found no backups there, so whatever is there, such as a
  // link that an agent made, goes.
  fs.rmSync(previous, { recursive: true, force: true });
  fs.mkdirSync(previous);

  try {
    for (const name of [...staged, ...deleted]) {
      const target = path.join(radiusDir, name);

      if (Object.hasOwn(baseline, name))
        move(target, path.join(previous, name));

      if (files.has(name)) move(path.join(dir, name), target);
    }

    if (addRule)
      writeFileAtomic(
        ignoreFile,
        `${rules}${rules && !rules.endsWith("\n") ? "\n" : ""}${IGNORE_RULE}\n`,
        dir
      );
  } catch (error) {
    const stuck = [];

    for (const [from, to] of moves.reverse())
      try {
        fs.renameSync(to, from);
      } catch {
        stuck.push(from);
      }

    return {
      ok: false,
      published: false,
      message:
        stuck.length === 0 ?
          `Could not publish into ${radiusDir}: ${error.message} Nothing was written: .radius/ is as it was. Fix: correct the cause, then run check again with the same staging directory.`
        : `Could not publish into ${radiusDir}: ${error.message} These files could not be put back: ${stuck.join(", ")}. Fix: move each file in ${previous} back into ${radiusDir}, replacing the file there, then run abort.`
    };
  }
  fs.rmSync(dir, { recursive: true, force: true });

  if (!inGit)
    return {
      ok: true,
      published: true,
      message: `Published ${staged.join(", ")} in ${radiusDir}, which is not in a git checkout, so nothing was staged.`
    };
  const tracked = new Set(
    run("git", [
      "-C",
      radiusDir,
      "ls-files",
      "-z",
      "--",
      ...toStage
    ]).stdout.split("\0")
  );
  // git add -u stages a tracked file even in an ignored folder, where a plain
  // git add fails. Without paths, it would stage every tracked change.
  const failed = [
    ["add", "-u", "--", ...toStage.filter((name) => tracked.has(name))],
    ["add", "--", ...toStage.filter((name) => !tracked.has(name))]
  ]
    .filter((args) => args.at(-1) !== "--")
    .map((args) => run("git", ["-C", radiusDir, ...args]))
    .find(({ status }) => status !== 0);

  if (deleted.length > 0)
    run("git", [
      "-C",
      radiusDir,
      "rm",
      "-q",
      "--cached",
      "--ignore-unmatch",
      "--",
      ...deleted
    ]);

  return {
    ok: true,
    published: true,
    message: `Published ${staged.join(", ")} in ${radiusDir}${failed ? `, but git did not stage them: ${failed.stderr.trim()}` : " and staged them in git"}.`
  };
}
