// Helpers that the Radius modeling checks share: compiling a model with Bicep
// and reading its diagnostics, refusing a Bicep security rule that is turned
// off or suppressed, refusing local modules, reading values from the compiled
// ARM template, and comparing a run with the model that it started from. Each
// skill ships an identical copy.
// Node.js 18 or later.

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  Refusal,
  decodeText,
  findBicep,
  parseBicepConfig,
  run,
  usesGhcr
} from "./common.mjs";

/** How long one compile may take: less than the 300 seconds that the Radius canvas gives a whole check. */
export const BICEP_TIMEOUT = 120_000;

// Bicep 0.46.1 prints this notice on stderr before the SARIF.
const EXPERIMENTAL_NOTICE =
  /^WARNING: The following experimental Bicep features have been enabled: [^\r\n]+\. Experimental features should be enabled for testing purposes only,[^\r\n]+\r?\n/u;
// SARIF levels as Bicep's text output names them. SARIF reads a result
// without a level as a warning, and Bicep writes warnings that way.
const SARIF_LEVELS = new Map([
  ["error", "Error"],
  ["warning", "Warning"],
  ["note", "Info"],
  ["none", "Info"]
]);
const HELP_LINK = / \[https?:\/\/\S+\]$/u;
const MISSING_PROPERTIES =
  /missing the following required propert(?:y|ies): ((?:"[^"]*"(?:, )?)+)/;
const CREDENTIALS = ["username", "password"];

const isObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The type of a template resource without its API version. */
export const typeOf = (resource) => String(resource?.type).split("@")[0];

/** The resources of an ARM template, as [symbol, resource] pairs. */
export const resourcesOf = (template) =>
  Object.entries(template?.resources ?? {});

// A dependsOn entry for one item of a copy loop, as Bicep writes `caches[0]`:
// [format('caches[{0}]', 0)].
const LOOP_ITEM = /^\[format\('([^'[\]]+)\[\{0\}\]', (.+)\)\]$/;

/**
 * The resource symbol that a dependsOn entry names, and, for one item of a
 * copy loop, its label, such as `caches[0]` or `caches[parameters('idx')]`.
 */
export function dependencyOf(entry) {
  const item = LOOP_ITEM.exec(String(entry));

  return item ?
      { symbol: item[1], label: `${item[1]}[${item[2]}]` }
    : { symbol: String(entry), label: undefined };
}

/**
 * The Bicep CLI to compile the model in `dir` with. A radius extension on GHCR
 * needs Bicep 0.46.1 or later. Throws when there is none, because then no
 * check can run.
 */
export function requireBicep(dir) {
  const oci = usesGhcr(dir);
  const bicep = findBicep({ oci });

  if (bicep) return bicep;

  if (oci)
    throw new Refusal(
      "No Bicep CLI 0.46.1 or later was found. bicepconfig.json loads an extension from GHCR, and an older Bicep cannot restore it. Fix: update the Radius CLI so that `rad bicep download` installs a newer Bicep, or set $BICEP to Bicep 0.46.1 or later, then run this again."
    );
  throw new Error(
    "No Bicep CLI was found, and `rad bicep download` failed. Install the Radius CLI."
  );
}

/**
 * The diagnostics in the SARIF that `bicep build --diagnostics-format sarif`
 * prints on stderr, each as `{ file, line, column, level, code, message }`,
 * with the
 * level and message as Bicep's text output gives them. Returns undefined when
 * the output is not SARIF with a readable result for each diagnostic, so a
 * change in Bicep's output stops the check instead of hiding a diagnostic.
 */
export function parseDiagnostics(stderr) {
  const text = String(stderr);
  let runs;

  try {
    runs = JSON.parse(
      text.slice(EXPERIMENTAL_NOTICE.exec(text)?.[0].length ?? 0)
    )?.runs;
  } catch {
    return undefined;
  }
  if (!Array.isArray(runs) || runs.length === 0) return undefined;
  const diagnostics = [];

  for (const sarifRun of runs) {
    const results = isObject(sarifRun) ? (sarifRun.results ?? []) : undefined;

    if (!Array.isArray(results)) return undefined;
    for (const result of results) {
      const diagnostic = sarifDiagnostic(result);

      if (!diagnostic) return undefined;
      diagnostics.push(diagnostic);
    }
  }
  return diagnostics;
}

function sarifDiagnostic(result) {
  if (!isObject(result)) return undefined;
  const level = SARIF_LEVELS.get(result.level ?? "warning");
  const message = isObject(result.message) ? result.message.text : undefined;

  if (
    !level ||
    (result.ruleId !== undefined && typeof result.ruleId !== "string")
  )
    return undefined;
  // An Info diagnostic is not a problem, so it may have no text.
  if ((typeof message !== "string" || !message.trim()) && level !== "Info")
    return undefined;
  const location = result.locations?.[0]?.physicalLocation;
  const uri = location?.artifactLocation?.uri;
  const line = location?.region?.startLine;
  const hasLine = Number.isSafeInteger(line) && line > 0;
  // Bicep 0.42.1 and 0.44.1 put the 1-based column in `charOffset`, not in
  // SARIF's `startColumn`. Prefer the standard field when it is there.
  const column = location?.region?.startColumn ?? location?.region?.charOffset;
  let file = typeof uri === "string" ? uri : "";

  if (file.startsWith("file:")) {
    try {
      file = fileURLToPath(file);
    } catch {
      // Keep the URI, which still names the file.
    }
  }
  return {
    file,
    line: hasLine ? line : undefined,
    column:
      hasLine && Number.isSafeInteger(column) && column > 0 ?
        column
      : undefined,
    level,
    code: result.ruleId ?? "",
    message: String(message ?? "").replace(HELP_LINK, "")
  };
}

/** A diagnostic as a problem: its line and column, and its file when that is not `file`. */
export function diagnosticProblem(diagnostic, file) {
  const where = [
    diagnostic.file && path.basename(diagnostic.file) !== path.basename(file) ?
      path.basename(diagnostic.file)
    : "",
    diagnostic.line ?
      `line ${diagnostic.line}${diagnostic.column ? `, column ${diagnostic.column}` : ""}`
    : ""
  ]
    .filter(Boolean)
    .join(" ");

  return `${where ? `${where}: ` : ""}${diagnostic.level}${diagnostic.code ? ` ${diagnostic.code}` : ""}: ${diagnostic.message}`;
}

/**
 * Whether a diagnostic is the BCP035 warning that a model gets before Stage 3
 * adds credentials: every property that it names as missing is a username or
 * a password.
 */
export function isCredentialWarning(diagnostic) {
  const listed = MISSING_PROPERTIES.exec(diagnostic.message)?.[1];
  const names = [...String(listed).matchAll(/"([^"]*)"/g)].map(
    (match) => match[1]
  );

  return (
    diagnostic.level === "Warning" &&
    diagnostic.code === "BCP035" &&
    names.length > 0 &&
    names.every((name) => CREDENTIALS.includes(name))
  );
}

/**
 * The diagnostics of a compile as problems, without Info diagnostics. With
 * `credentials`, also without the BCP035 warnings for the credentials that
 * Stage 3 adds.
 */
export function compileProblems(
  diagnostics,
  file,
  { credentials = false } = {}
) {
  return diagnostics
    .filter(
      (diagnostic) =>
        diagnostic.level !== "Info" &&
        !(credentials && isCredentialWarning(diagnostic))
    )
    .map((diagnostic) => diagnosticProblem(diagnostic, file));
}

/**
 * Compiles `file` and returns the ARM template, which is undefined when Bicep
 * reports an error, and the diagnostics. Throws when the compile cannot run:
 * Bicep does not start, does not finish within BICEP_TIMEOUT, prints
 * diagnostics that are not SARIF, fails without an error diagnostic, or
 * prints something that is not a template.
 */
export function compile(bicep, file) {
  // Bicep writes a .bicep folder where it runs, so it runs outside the repository.
  const build = run(
    bicep,
    ["build", file, "--diagnostics-format", "sarif", "--stdout"],
    {
      cwd: os.tmpdir(),
      timeout: BICEP_TIMEOUT
    }
  );
  const name = path.basename(file);

  if (build.status === -1 || build.status === null)
    throw new Error(
      `Bicep did not finish compiling ${name}: ${build.stderr.trim() || "it stopped without an exit code"}`
    );
  const diagnostics = parseDiagnostics(build.stderr);

  if (!diagnostics)
    throw new Error(
      `Bicep did not print SARIF diagnostics for ${name}: ${build.stderr.trim() || "it printed nothing on stderr"}`
    );
  if (build.status !== 0) {
    if (diagnostics.some(({ level }) => level === "Error"))
      return { template: undefined, diagnostics };
    throw new Error(
      `Bicep failed to compile ${name} without an error diagnostic: ${(build.stderr || build.stdout).trim()}`
    );
  }
  let template;

  try {
    template = JSON.parse(build.stdout);
  } catch {
    template = undefined;
  }

  if (!isObject(template))
    throw new Error(
      `Bicep compiled ${name}, but printed something that is not an ARM template.`
    );

  return { template, diagnostics };
}

/**
 * A problem for each local module in the template: the run does not copy a
 * module's file, and the checks do not read the resources in it.
 */
export function moduleProblems(template) {
  return resourcesOf(template)
    .filter(
      ([, resource]) => typeOf(resource) === "Microsoft.Resources/deployments"
    )
    .map(
      ([symbol]) =>
        `${symbol} is a Bicep module. Local Bicep modules are not supported. Fix: put the module's resources in app.bicep.`
    );
}

const REFERENCE = /^\[(variables|parameters)\('([^']+)'\)\]$/;
const FORMAT =
  /^\[format\('((?:[^']|'')*)', (variables|parameters)\('([^']+)'\)\)\]$/;

/**
 * The string that a template value deploys, or undefined when the template
 * does not fix it: a literal, a variable, a parameter's default value, or a
 * format() with one of them.
 */
export function templateValue(template, value, seen = new Set()) {
  if (typeof value !== "string") return undefined;

  if (value.startsWith("[[")) return value.slice(1);

  if (!value.startsWith("[") || !value.endsWith("]")) return value;
  const reference = REFERENCE.exec(value);
  const formatted = FORMAT.exec(value);
  const [kind, name] =
    reference ? reference.slice(1)
    : formatted ? formatted.slice(2)
    : [];
  const key = `${kind}:${name}`;

  if (!kind || seen.has(key)) return undefined;
  const source =
    kind === "variables" ?
      template.variables?.[name]
    : template.parameters?.[name]?.defaultValue;
  const resolved = templateValue(template, source, new Set([...seen, key]));

  if (resolved === undefined || !formatted) return resolved;

  return formatted[1]
    .replaceAll("''", "'")
    .replace(/\{\{|\}\}|\{0\}/g, (token) =>
      token === "{0}" ? resolved : token[0]
    );
}

const DECLARATION = /\b(variables|parameters)\('([^']+)'\)/g;

/**
 * The variables and parameters that `values` read, and the ones that those
 * variables and parameter defaults read in turn.
 */
export function declarationsUsed(template, values) {
  const used = { variables: new Set(), parameters: new Set() };
  const pending = [...values];

  while (pending.length > 0) {
    for (const [, kind, name] of JSON.stringify(pending.pop() ?? null).matchAll(
      DECLARATION
    ))
      if (!used[kind].has(name)) {
        used[kind].add(name);
        pending.push(
          kind === "variables" ?
            template.variables?.[name]
          : template.parameters?.[name]?.defaultValue
        );
      }
  }

  return used;
}

/**
 * A problem for each variable or parameter default of `before`, in `names`,
 * that `after` changes or removes. `owner` ends each fix. Secure parameters
 * have no default to compare.
 */
export function declarationChanges(before, after, names, owner) {
  const problems = [];
  const describe = (value) =>
    value === undefined ? "nothing" : JSON.stringify(value);

  for (const name of names.variables) {
    if (!Object.hasOwn(before.variables ?? {}, name)) continue;
    const [was, now] = [before.variables[name], after.variables?.[name]];

    if (JSON.stringify(was) !== JSON.stringify(now))
      problems.push(
        `The variable ${name} changed from ${describe(was)} to ${describe(now)}. Fix: restore it. ${owner}`
      );
  }

  for (const name of names.parameters) {
    const was = before.parameters?.[name];

    if (!was || /^secure/i.test(String(was.type))) continue;
    const now = after.parameters?.[name];

    if (
      !now ||
      JSON.stringify(was.defaultValue) !== JSON.stringify(now.defaultValue)
    )
      problems.push(
        `The default of the parameter ${name} changed from ${describe(was.defaultValue)} to ${now ? describe(now.defaultValue) : "a removed parameter"}. Fix: restore it. ${owner}`
      );
  }

  return problems;
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function readIfPresent(file) {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Whether `file` in the run `dir` differs from the published file `name` that
 * the run started with, as its run.json records. A file that is missing in
 * both is unchanged.
 */
export function changedSinceBegin(dir, name, file = name) {
  let baseline;

  try {
    baseline = JSON.parse(
      fs.readFileSync(path.join(dir, "run.json"), "utf8")
    ).baseline;
  } catch {
    return true;
  }
  const bytes = readIfPresent(path.join(dir, file));

  return (bytes && sha256(bytes)) !== baseline?.[name];
}

/**
 * The compiled start.bicep of the run in `dir`, the model that the run
 * started from, as `{ template }`, or `{ problem }` when it was edited or
 * does not compile, so nothing can be compared with it.
 */
export function startTemplate(bicep, dir) {
  if (changedSinceBegin(dir, "app.bicep", "start.bicep"))
    return {
      problem:
        "start.bicep is not the model that this run started from, so the check cannot compare the model with it. Fix: do not edit start.bicep; abort this run, then begin a new one."
    };
  const file = path.join(dir, "start.bicep");
  const { template, diagnostics } = compile(bicep, file);

  return template ?
      { template }
    : {
        problem: `start.bicep, the published model that this run started from, does not compile (${diagnostics
          .filter(({ level }) => level === "Error")
          .map((diagnostic) => diagnosticProblem(diagnostic, file))
          .join(
            "; "
          )}), so the check cannot compare the model with it. Fix: abort this run, and tell the user to correct .radius/app.bicep with radius-app-model.`
      };
}

// Bicep security rules. Each one is the only check for a credential that is
// written into a property, set as a parameter default, declared without
// @secure(), returned as an output, or evaluated outside a nested deployment.
// Bicep lets a model turn each one off without a trace: a rule set to "off" in
// bicepconfig.json, or named by a #disable-next-line or #disable-diagnostics
// directive, reports nothing, so a clean compile does not prove that the rules
// ran.
//
// The parsers follow Bicep 0.42:
//
// - bicepconfig.json is JSON with comments, which parseBicepConfig in
//   common.mjs reads.
// - A rule's level ignores case and spaces. Only "warning" and "error" fail a
//   compile, so every other level is refused.
// - A directive is the first token on its line, outside a string or comment.
//   Its keyword is a prefix, so text can follow it with no space, and its
//   codes are runs of letters, digits, _ and -, ended by the first other
//   character. A multiline string ends at the end of the first run of three or
//   more quotes, and one opened with dollar signs, as in $''', interpolates
//   where at least that many dollar signs come before {.
// - A file is decoded by its byte-order mark, as decodeText in common.mjs does.
//
// Bicep matches configuration keys and diagnostic codes case-sensitively.
// These parsers ignore case, so a Bicep that stops matching case cannot
// reopen the gap.

export const SECURITY_RULES = Object.freeze([
  "use-secure-value-for-secure-inputs",
  "secure-parameter-default",
  "secure-secrets-in-params",
  "outputs-should-not-contain-secrets",
  "secure-params-in-nested-deploy"
]);

const ENFORCING_LEVELS = new Set(["warning", "error"]);
const SUPPRESSION_DIRECTIVE =
  /#(disable-next-line|disable-diagnostics)([^\r\n]*)/uy;
// Bicep reads only spaces and tabs between codes. This also reads other
// white space as a separator, which can only find more codes.
const DIRECTIVE_CODES_END = /[^A-Za-z0-9_\-\s]/u;
const MULTILINE_QUOTE = "'''";
const CONFIG_CASE_NOTE =
  "; Bicep matches configuration keys case-sensitively, so this spelling has no effect today, but it is refused anyway because a compiler that matched keys case-insensitively would honor it";

const isSecurityRule = (name) => SECURITY_RULES.includes(name.toLowerCase());

/** Every entry of `object` whose key is `name` in any case, in key order. */
const entriesNamed = (object, name) =>
  Object.entries(object).filter(([key]) => key.toLowerCase() === name);

function levelProblem(level) {
  if (typeof level !== "string")
    return `is ${JSON.stringify(level)}, which is not a level`;
  const normalized = level.trim().toLowerCase();

  if (ENFORCING_LEVELS.has(normalized)) return null;

  if (normalized === "off")
    return `is ${JSON.stringify(level)}, which turns the rule off`;

  if (normalized === "info")
    return `is ${JSON.stringify(level)}, which reports the rule's findings as notes that do not fail validation`;

  return `is ${JSON.stringify(level)}, which is not a level known to enforce the rule`;
}

function ruleProblems(rules, prefix, exactPrefix) {
  const problems = [];

  for (const [name, rule] of Object.entries(rules)) {
    if (!isSecurityRule(name)) continue;
    const setting = `${prefix}.${name}`;
    const exactRule = exactPrefix && SECURITY_RULES.includes(name);

    if (!isObject(rule)) {
      problems.push(
        `${setting} is not an object, so whether ${name} runs cannot be established${exactRule ? "" : CONFIG_CASE_NOTE}`
      );
      continue;
    }

    for (const [key, level] of entriesNamed(rule, "level")) {
      const problem = levelProblem(level);

      if (problem !== null)
        problems.push(
          `${setting}.${key} ${problem}${exactRule && key === "level" ? "" : CONFIG_CASE_NOTE}`
        );
    }
  }

  return problems;
}

/**
 * Each setting in a parsed bicepconfig.json that keeps a security rule from
 * running, or makes it unknown whether it runs. A missing section is Bicep's
 * default, which runs every security rule as a warning. Each setting is named
 * as it is spelled, and one that matches only when case is ignored says that
 * Bicep ignores it today.
 */
export function configurationProblems(config) {
  if (!isObject(config))
    return [
      "the configuration is not a JSON object, so whether the security rules run cannot be established"
    ];
  const problems = [];

  const notObject = (setting, exact) =>
    `${setting} is not an object, so whether the security rules run cannot be established${exact ? "" : CONFIG_CASE_NOTE}`;

  for (const [analyzersKey, analyzers] of entriesNamed(config, "analyzers")) {
    const analyzersExact = analyzersKey === "analyzers";

    if (!isObject(analyzers)) {
      problems.push(notObject(analyzersKey, analyzersExact));
      continue;
    }

    for (const [coreKey, core] of entriesNamed(analyzers, "core")) {
      const corePath = `${analyzersKey}.${coreKey}`;
      const coreExact = analyzersExact && coreKey === "core";

      if (!isObject(core)) {
        problems.push(notObject(corePath, coreExact));
        continue;
      }

      for (const [enabledKey, enabled] of entriesNamed(core, "enabled"))
        if (enabled !== true)
          problems.push(
            `${corePath}.${enabledKey} is ${JSON.stringify(enabled)}, which ${enabled === false ? "turns off the Bicep linter and every security rule with it" : "is not true, so whether the linter runs cannot be established"}${coreExact && enabledKey === "enabled" ? "" : CONFIG_CASE_NOTE}`
          );

      for (const [rulesKey, rules] of entriesNamed(core, "rules")) {
        const rulesPath = `${corePath}.${rulesKey}`;
        const rulesExact = coreExact && rulesKey === "rules";

        if (isObject(rules))
          problems.push(...ruleProblems(rules, rulesPath, rulesExact));
        else problems.push(notObject(rulesPath, rulesExact));
      }
    }
  }

  return problems;
}

const isLineBreak = (character) => character === "\n" || character === "\r";

/** The length of the run of `character` that starts at `index`. */
function runLength(source, index, character) {
  let end = index;

  while (source[end] === character) end += 1;

  return end - index;
}

/**
 * Where the body of a one-line string stops: after its closing quote, at the
 * start of an interpolation, or at the line break or the end of the text that
 * leaves it open.
 */
function scanStringBody(source, start) {
  let index = start;

  while (index < source.length) {
    const character = source[index];

    if (character === "\\") index += 2;
    else if (character === "'")
      return { index: index + 1, interpolation: false };
    else if (character === "$" && source[index + 1] === "{")
      return { index: index + 2, interpolation: true };
    else if (isLineBreak(character)) return { index, interpolation: false };
    else index += 1;
  }

  return { index: source.length, interpolation: false };
}

/**
 * Where the body of a multiline string stops: after the run of three or more
 * quotes that closes it, or at the start of an interpolation, which needs at
 * least `dollars` dollar signs before {. A string opened without dollar signs
 * never interpolates.
 */
function scanMultilineBody(source, start, dollars) {
  let index = start;

  while (index < source.length) {
    const character = source[index];

    if (character === "$") {
      const length = runLength(source, index, "$");
      index += length;

      if (dollars > 0 && length >= dollars && source[index] === "{")
        return { index: index + 1, interpolation: true };
    } else if (character === "'") {
      const length = runLength(source, index, "'");
      index += length;

      if (length >= MULTILINE_QUOTE.length)
        return { index, interpolation: false };
    } else index += 1;
  }

  return { index: source.length, interpolation: false };
}

/**
 * Each directive in a Bicep source that suppresses a security rule, as
 * `{ line, directive, rules }`, with its 1-based line. Reads the source as
 * Bicep does, so text that looks like a directive in a string or a comment is
 * not one, and an interpolation is code.
 */
export function securitySuppressions(source) {
  const suppressions = [];
  // Each open interpolation, innermost last: the string that it goes back to
  // when it closes, and the depth of the braces opened in it.
  const interpolations = [];
  let index = 0;
  let lineStart = true;

  const enterString = (start, multiline, dollars) => {
    const body =
      multiline ?
        scanMultilineBody(source, start, dollars)
      : scanStringBody(source, start);

    if (body.interpolation)
      interpolations.push({ multiline, dollars, depth: 0 });
    index = body.index;
  };

  while (index < source.length) {
    const character = source[index];

    if (isLineBreak(character)) {
      lineStart = true;
      index += 1;
      continue;
    }

    if (character === " " || character === "\t") {
      index += 1;
      continue;
    }

    if (source.startsWith("//", index)) {
      const end = source.slice(index).search(/[\r\n]/u);
      index = end === -1 ? source.length : index + end;
      continue;
    }

    if (source.startsWith("/*", index)) {
      const end = source.indexOf("*/", index + 2);
      index = end === -1 ? source.length : end + 2;
      lineStart = false;
      continue;
    }
    SUPPRESSION_DIRECTIVE.lastIndex = index;
    const directive = lineStart ? SUPPRESSION_DIRECTIVE.exec(source) : null;
    lineStart = false;
    const dollars = character === "$" ? runLength(source, index, "$") : 0;
    const open = interpolations.at(-1);

    if (directive !== null) {
      const rest = directive[2];
      const end = rest.search(DIRECTIVE_CODES_END);
      const codes = end === -1 ? rest : rest.slice(0, end);
      const rules = codes
        .trim()
        .split(/\s+/u)
        .filter((code) => code !== "" && isSecurityRule(code));

      if (rules.length > 0)
        suppressions.push({
          line: source.slice(0, index).split(/\r\n|\r|\n/u).length,
          directive: directive[1],
          rules
        });
      // What ends the codes is read as code: a comment that starts there runs
      // to its end, and a decorator is code.
      index += directive[0].length - rest.length + codes.length;
    } else if (source.startsWith(MULTILINE_QUOTE, index + dollars))
      enterString(index + dollars + MULTILINE_QUOTE.length, true, dollars);
    else if (character === "'") enterString(index + 1, false, 0);
    else if (open !== undefined && character === "{") {
      open.depth += 1;
      index += 1;
    } else if (open !== undefined && character === "}") {
      if (open.depth > 0) {
        open.depth -= 1;
        index += 1;
      } else {
        interpolations.pop();
        enterString(index + 1, open.multiline, open.dollars);
      }
    } else index += Math.max(dollars, 1);
  }

  return suppressions;
}

const KEEP_RULES =
  "a Radius model cannot turn off or suppress a Bicep security rule";

/**
 * A problem for each setting in `dir/bicepconfig.json` and each directive in
 * the Bicep files `names` in `dir` that turns off or suppresses a Bicep
 * security rule. A file that does not exist has none.
 */
export function securityProblems(dir, names) {
  const problems = [];
  const config = readIfPresent(path.join(dir, "bicepconfig.json"));

  if (config !== undefined) {
    const parsed = parseBicepConfig(decodeText(config));

    if (parsed.error !== undefined)
      problems.push(
        `bicepconfig.json cannot be parsed (${parsed.error}), so whether the Bicep security rules run is unknown. Fix: make it valid JSON; comments are allowed, and trailing commas are not.`
      );
    else
      for (const problem of configurationProblems(parsed.config))
        problems.push(
          `bicepconfig.json: ${problem}. Fix: remove the setting; ${KEEP_RULES}.`
        );
  }

  for (const name of names) {
    const bytes = readIfPresent(path.join(dir, name));

    for (const { line, directive, rules } of bytes ?
      securitySuppressions(decodeText(bytes))
    : [])
      problems.push(
        `${name} line ${line}: #${directive} suppresses the Bicep security rule${rules.length > 1 ? "s" : ""} ${rules.join(", ")}. Fix: remove the directive, then fix what the rule reports; ${KEEP_RULES}.`
      );
  }

  return problems;
}
