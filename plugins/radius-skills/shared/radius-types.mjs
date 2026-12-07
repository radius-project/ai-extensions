// Reads the resource types of the installed Radius release, and prints them as
// cards. types.mjs runs it.
//
// The types come from the definitions that Radius generates at the commit of
// the installed rad, not from the Bicep cache. A tag in the Bicep registry,
// such as radius:0.60, can be published again with different types, and the
// Bicep cache does not check for that. A commit cannot change, so the
// definitions at the commit of rad are exactly the types of that release. The
// downloaded definitions are cached by commit, so a later run needs no network.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Refusal, installedRadius, radiusTypesRef } from "./common.mjs";

const FLAGS = [
  [1, "required"],
  [2, "read-only"],
  [4, "write-only"]
];
// Deep enough for every property of the Radius types, and a stop for a type
// that contains itself.
const MAX_DEPTH = 6;

const GENERATED_ROOT =
  "https://raw.githubusercontent.com/radius-project/radius";
const GENERATED_PATH = "hack/bicep-types-radius/generated";
// One folder for each commit. The pattern also guards the only recursive
// removal in the cache: never let it match another folder name.
const COMMIT = /^[0-9a-f]{40}$/;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const RETRY_DELAY_MS = 300;
const MAX_RETRY_DELAY_MS = 5_000;

const cacheRoot = () =>
  path.join(
    os.homedir(),
    ".radius",
    "ai-extensions",
    "cache",
    "radius-resource-types",
    "v1"
  );

const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The types file and the entry in it that an index reference such as
 * `radius/radius.data/2025-08-01-preview/types.json#/5` names. Refuses a path
 * that could leave the definitions folder, because the path becomes part of a
 * download URL and of a cache file name.
 */
function parseReference(reference) {
  const match = /^([A-Za-z0-9._/-]+\/types\.json)#\/(0|[1-9]\d*)$/.exec(
    String(reference)
  );
  const segments = match?.[1].split("/") ?? [];

  if (
    !match ||
    segments.some((part) => part === "" || part === "." || part === "..") ||
    !Number.isSafeInteger(Number(match[2]))
  )
    throw new Error(`the resource reference "${reference}" is not valid`);

  return { file: match[1], index: Number(match[2]) };
}

function validateIndex(value) {
  if (!isObject(value) || !isObject(value.resources))
    throw new Error("it has no resources object");

  for (const entry of Object.values(value.resources))
    parseReference(entry?.$ref);
}

function validateTypes(value) {
  if (!Array.isArray(value)) throw new Error("it is not a JSON array");
}

/** An error that a second attempt cannot fix. */
const final = (message) => Object.assign(new Error(message), { final: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** How long to wait before the second attempt, from a Retry-After header. */
function retryDelay(headers) {
  const value = headers.get("retry-after");

  if (value === null) return RETRY_DELAY_MS;
  const seconds = Number(value);
  const requested =
    Number.isFinite(seconds) && seconds >= 0 ?
      seconds * 1_000
    : Date.parse(value) - Date.now();

  return Number.isFinite(requested) ?
      Math.min(MAX_RETRY_DELAY_MS, Math.max(RETRY_DELAY_MS, requested))
    : RETRY_DELAY_MS;
}

/** The body of `response`, refused when it is larger than MAX_RESPONSE_BYTES. */
async function boundedText(response) {
  const tooLarge = `the response is larger than ${MAX_RESPONSE_BYTES} bytes`;

  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES)
    throw final(tooLarge);

  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (done) break;
      total += value.byteLength;

      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw final(tooLarge);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * The text at `url`. Tries a second time after a network error or an HTTP 408,
 * 429, or 5xx, and waits as long as Retry-After asks, up to MAX_RETRY_DELAY_MS.
 */
async function fetchText(url) {
  for (let attempt = 1; ; attempt += 1) {
    let delay = RETRY_DELAY_MS;

    try {
      const response = await fetch(url, {
        redirect: "error",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      });

      if (response.ok) return await boundedText(response);
      const retry =
        response.status === 408 ||
        response.status === 429 ||
        response.status >= 500;

      if (response.status === 404)
        throw Object.assign(
          final("HTTP 404: no definitions are published for this commit"),
          { fix: "install a Radius CLI release, then run this again" }
        );

      if (!retry || attempt === 2) throw final(`HTTP ${response.status}`);
      delay = retryDelay(response.headers);
    } catch (error) {
      if (error?.name === "TimeoutError")
        throw final(`no response in ${FETCH_TIMEOUT_MS / 1_000} seconds`);

      if (error?.final || attempt === 2) throw error;
    }
    await sleep(delay);
  }
}

/** Writes `text` to `file` as one step, so a reader never sees half a file. */
function writeCache(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;

  try {
    fs.writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/**
 * The generated definitions file `relative` at `commit`: from the cache when a
 * valid copy is there, otherwise downloaded and then cached. Deletes a cached
 * copy that is not valid.
 */
async function definitions(commit, relative, validate) {
  const file = path.join(cacheRoot(), commit, ...relative.split("/"));

  try {
    const cached = JSON.parse(fs.readFileSync(file, "utf8"));

    validate(cached);

    return cached;
  } catch (error) {
    if (error?.code !== "ENOENT")
      try {
        fs.rmSync(file, { force: true });
      } catch (removeError) {
        // The download below still runs; writing the cache then fails, and
        // that is only a warning too.
        console.error(
          `Warning: could not remove the cached Radius type definitions ${file}: ${removeError.message}`
        );
      }
  }
  const url = `${GENERATED_ROOT}/${commit}/${GENERATED_PATH}/${relative}`;
  let text;

  try {
    text = await fetchText(url);
  } catch (error) {
    throw new Refusal(
      `Could not download the Radius type definitions ${url}: ${error.message}. Fix: ${error.fix ?? "check the network connection, then run this again"}.`
    );
  }
  let value;

  try {
    value = JSON.parse(text);
    validate(value);
  } catch (error) {
    throw new Refusal(
      `${url} is not a Radius type definitions file: ${error.message}. Fix: tell the user.`
    );
  }

  try {
    writeCache(file, text);
  } catch (error) {
    console.error(
      `Warning: could not cache the Radius type definitions: ${error.message}`
    );
  }

  return value;
}

/** Keeps the cache of `commit` and of the newest other commit, and removes the rest. */
function pruneCache(commit) {
  const root = cacheRoot();

  try {
    const now = new Date();

    fs.utimesSync(path.join(root, commit), now, now);
    const others = fs
      .readdirSync(root, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          COMMIT.test(entry.name) &&
          entry.name !== commit
      )
      .map((entry) => ({
        name: entry.name,
        modified: fs.statSync(path.join(root, entry.name)).mtimeMs
      }))
      .sort((a, b) => b.modified - a.modified);

    for (const { name } of others.slice(1))
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
  } catch (error) {
    console.error(
      `Warning: could not clean the Radius type definitions cache: ${error.message}`
    );
  }
}

/**
 * The generated type definitions of the installed rad release, for the radius
 * extension `ref` that the model compiles against: `index.json` and the types
 * file of each Radius.* type it names, by path, as parsed JSON.
 */
export async function loadTypes(ref) {
  if (!/^br:[^/]+\/.+:[^:]+$/.test(ref))
    throw new Refusal(
      `The radius extension '${ref}' is not a br: reference. Fix: set extensions.radius in .radius/bicepconfig.json to a br:ghcr.io/radius-project/bicep-types-radius or br:biceptypes.azurecr.io/radius reference, or remove it.`
    );
  const commit = installedRadius()?.commit;

  if (!commit)
    throw new Refusal(
      `No Radius CLI was found, or rad reports no release commit, so the types of ${ref} are unknown. Fix: install a Radius CLI release, then run this again.`
    );
  const index = await definitions(commit, "index.json", validateIndex);
  const files = new Map([["index.json", index]]);
  // The index also names the older Applications.* types, which no stage uses.
  const typeFiles = new Set(
    Object.entries(index.resources)
      .filter(([name]) => name.startsWith("Radius."))
      .map(([, entry]) => parseReference(entry.$ref).file)
  );

  for (const file of typeFiles)
    files.set(file, await definitions(commit, file, validateTypes));
  pruneCache(commit);

  return files;
}

function firstSentence(text) {
  const clean = String(text ?? "")
    .replace(/^\((Optional|Required|Read Only)\)\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  // A sentence ends at . ! or ? before a capital letter, so "e.g." does not end one.
  const sentence = /^.*?[.!?](?=\s+[A-Z]|$)/.exec(clean)?.[0] ?? clean;

  return sentence.length > 160 ? `${sentence.slice(0, 157)}...` : sentence;
}

/**
 * One type's card: its properties as an indented tree, each with its type,
 * flags (required, read-only, write-only, and sensitive), and the first
 * sentence of its description. A line ends the branch where the tree stops at
 * MAX_DEPTH.
 */
export function card(files, typeName, typesFile, index) {
  const types = files.get(typesFile);
  const resolve = (ref) => types[Number(String(ref.$ref).replace("#/", ""))];
  const lines = [`${typeName}`];

  const label = (type) => {
    switch (type.$type) {
      case "StringType":
        return "string";
      case "IntegerType":
        return "int";
      case "BooleanType":
        return "bool";
      case "StringLiteralType":
        return `'${type.value}'`;
      case "UnionType":
        return type.elements
          .map((element) => label(resolve(element)))
          .join(" | ");
      case "ArrayType":
        return `${label(resolve(type.itemType))}[]`;
      case "ObjectType":
        if (Object.keys(type.properties ?? {}).length > 0) return "object";

        return type.additionalProperties ?
            `map of ${label(resolve(type.additionalProperties))}`
          : "object";
      default:
        return type.$type.replace(/Type$/, "").toLowerCase();
    }
  };

  /** The type whose properties a line lists, or undefined when it has none. */
  const listed = (type) => {
    if (type.$type === "ArrayType") return listed(resolve(type.itemType));

    if (type.$type !== "ObjectType") return undefined;

    if (Object.keys(type.properties ?? {}).length > 0) return type;

    return type.additionalProperties ?
        listed(resolve(type.additionalProperties))
      : undefined;
  };

  const children = (type, indent, depth) => {
    const object = listed(type);

    if (!object) return;

    if (depth > MAX_DEPTH) {
      lines.push(`${indent}... (deeper properties are not shown)`);

      return;
    }

    for (const [name, property] of Object.entries(object.properties)) {
      const propertyType = resolve(property.type);
      const flags = [
        ...FLAGS.filter(([bit]) => (property.flags ?? 0) & bit).map(
          ([, word]) => word
        ),
        ...(propertyType.sensitive === true ? ["sensitive"] : [])
      ];
      const note = firstSentence(property.description);
      lines.push(
        `${indent}${name}: ${label(propertyType)}${flags.length ? ` (${flags.join(", ")})` : ""}${note ? ` - ${note}` : ""}`
      );
      children(propertyType, `${indent}  `, depth + 1);
    }
  };

  const body = resolve(resolve({ $ref: `#/${index}` }).body);
  const properties = body.properties?.properties;

  lines.push(`  name: string (required)`);

  if (properties) {
    lines.push(`  properties: object`);
    children(resolve(properties.type), "    ", 1);
  }

  return lines.join("\n");
}

/**
 * Whether the type definitions `files` mark a property sensitive. The function
 * that it returns, `sensitive(type, keys)`, follows `keys` from the properties
 * of `type`, such as `Radius.Data/postgreSqlDatabases@2025-08-01-preview`,
 * through objects, maps, arrays, and unions. It returns true for a sensitive
 * string, false for any other type, and undefined when the definitions do not
 * have the type or the property.
 */
export function sensitivity(files) {
  const index = files.get("index.json").resources;

  return (typeName, keys) => {
    const entry = index[typeName];

    if (!entry) return undefined;
    const [file, at] = String(entry.$ref).split("#/");
    const types = files.get(file);
    const resolve = (ref) => types[Number(String(ref.$ref).replace("#/", ""))];

    const child = (type, key) => {
      switch (type?.$type) {
        case "ObjectType":
          return type.properties?.[key] ?
              resolve(type.properties[key].type)
            : type.additionalProperties && resolve(type.additionalProperties);
        case "ArrayType":
          return resolve(type.itemType);
        case "UnionType":
          return type.elements
            .map((element) => child(resolve(element), key))
            .find(Boolean);
        default:
          return undefined;
      }
    };
    let type = resolve(resolve({ $ref: `#/${at}` }).body);

    for (const key of ["properties", ...keys]) type = child(type, key);

    return type && type.sensitive === true;
  };
}

/**
 * The output of types.mjs and its exit code: the Radius resource types of the
 * extension that the model in `radiusDir` compiles against, or a card for each
 * type that `args` names.
 */
export async function typeCards(args, radiusDir = path.resolve(".radius")) {
  const output = [];
  let status = 0;

  try {
    const { ref, warning } = radiusTypesRef(radiusDir);

    if (warning) output.push(`Note: ${warning}`);
    const files = await loadTypes(ref);
    const index = files.get("index.json").resources;
    const names = Object.keys(index).filter((name) =>
      name.startsWith("Radius.")
    );

    if (args.length === 0) {
      output.push(
        `Radius resource types in ${ref}:`,
        ...names.sort().map((name) => `  ${name}`),
        "Next: print the cards you need, such as: node types.mjs Radius.Compute/containers"
      );

      return { status, output: output.join("\n") };
    }

    for (const want of args) {
      const name = names
        .filter((n) => n === want || n.startsWith(`${want}@`))
        .sort()
        .at(-1);

      if (!name) {
        output.push(
          `${want}: not a type in ${ref}. Run node types.mjs to list the types.\n`
        );
        status = 1;
        continue;
      }
      const [typesFile, at] = String(index[name].$ref).split("#/");
      output.push(`${card(files, name, typesFile, at)}\n`);
    }
  } catch (error) {
    output.push(`types.mjs: ${error.message}`);
    status = 1;
  }

  return { status, output: output.join("\n") };
}
