// Deployment Bicep parameter parsing, partitioning, and command policy.
//
// The deploy UI renders an optional input for every `param` declared in the
// app's Bicep file. Values the user supplies are passed to `rad deploy` as
// `--parameters name=value`; params left blank fall back to their Bicep default
// (when present) or an auto-generated value (when they have no default). This
// module is the single source of truth for both the parse and the auto-gen so
// the UI, the /api/app-params endpoint, and the provisioning step agree.

// Parameters supplied outside the app-parameter provisioning path; never surface
// these in the UI, auto-generate values for them, or inline them into the
// `rad deploy` command. `environment` and `application` are injected by the rad
// CLI at deploy time (the CLI resolves them from the workspace/environment
// context, per Radius' automatic parameter injection), and `image` is supplied
// by the deploy workflow. Auto-generating a random `application` value here would
// both corrupt the application name and make `rad deploy` reject the deployment
// when the template does not declare an `application` parameter
// ("The following parameters were supplied, but do not correspond to any
// parameters defined in the template: 'application'").
//
// `registryUsername` / `registryPassword` are the OCI (ghcr.io) registry
// credentials the Radius.Compute/containerImages recipe uses to push built
// images (feeding the app's `ghcr-registry-creds` Radius.Security/secrets
// resource). Their values are the GitHub Actions runner's identity —
// `github.actor` and the runner-minted `GITHUB_TOKEN` — which only exist inside
// the runner at job time, so the deploy workflow injects them. The extension
// runs on the user's machine at dispatch time and never holds the runner token,
// so it MUST NOT auto-generate values for these: a random username/password
// would be inlined into the deploy command / written into RADIUS_DEPLOY_PARAMS
// and collide with the workflow-injected `--parameters`, breaking the push.
export const WORKFLOW_MANAGED_PARAMS = new Set([
  "environment",
  "application",
  "image",
  "registryUsername",
  "registryPassword"
]);

// The rules a generated value must meet. Each is present only when the model
// declares it: `@minLength(n)`, `@maxLength(n)`, and the `format` and `bytes`
// keys of `@metadata({ ... })`. A rule deploy can't read is kept as NaN, or as
// its source text for `format`, so the value planner reports it.
export interface BicepParamValueRules {
  minLength?: number;
  maxLength?: number;
  format?: string;
  bytes?: number;
}

export interface BicepParam extends BicepParamValueRules {
  name: string;
  type: string;
  secure: boolean;
  hasDefault: boolean;
  default: string | null;
  description: string;
}

interface DecoratorScan {
  depth: number;
  mode: "code" | "string" | "multiline" | "comment";
}

// Tracks open brackets through one line of a decorator, skipping strings and
// comments, so a decorator written over several lines stays one decorator.
function scanDecoratorLine(line: string, scan: DecoratorScan): void {
  for (let index = 0; index < line.length; index++) {
    const closing =
      scan.mode === "multiline" ? "'''"
      : scan.mode === "comment" ? "*/"
      : null;
    if (closing !== null) {
      if (line.startsWith(closing, index)) {
        scan.mode = "code";
        index += closing.length - 1;
      }
      continue;
    }
    const character = line[index];
    if (scan.mode === "string") {
      if (character === "\\") index++;
      else if (character === "'") scan.mode = "code";
      continue;
    }
    if (line.startsWith("//", index)) return;
    if (line.startsWith("/*", index)) {
      scan.mode = "comment";
      index++;
    } else if (line.startsWith("'''", index)) {
      scan.mode = "multiline";
      index += 2;
    } else if (character === "'") scan.mode = "string";
    else if ("([{".includes(character)) scan.depth++;
    else if (")]}".includes(character)) scan.depth--;
  }
  // A single-quoted Bicep string ends on its line.
  if (scan.mode === "string") scan.mode = "code";
}

const PLACEHOLDER = /^\u0000(\d+)\u0000$/;

// Decorator text with comments removed and each string literal replaced by a
// placeholder that indexes `strings`. One pass, so model text can't make it
// slow. An unterminated string or comment runs to the end of its line or of
// the text.
function maskBicep(text: string): { code: string; strings: string[] } {
  const strings: string[] = [];
  let code = "";
  let index = 0;
  const take = (end: number): void => {
    strings.push(text.slice(index, end));
    code += `\u0000${strings.length - 1}\u0000`;
    index = end;
  };
  while (index < text.length) {
    if (text.startsWith("//", index)) {
      const end = text.indexOf("\n", index);
      index = end === -1 ? text.length : end;
    } else if (text.startsWith("/*", index)) {
      const end = text.indexOf("*/", index + 2);
      index = end === -1 ? text.length : end + 2;
    } else if (text.startsWith("'''", index)) {
      const end = text.indexOf("'''", index + 3);
      take(end === -1 ? text.length : end + 3);
    } else if (text[index] === "'") {
      let end = index + 1;
      while (end < text.length && text[end] !== "'" && text[end] !== "\n")
        end += text[end] === "\\" ? 2 : 1;
      take(text[end] === "'" ? end + 1 : end);
    } else code += text[index++];
  }
  return { code, strings };
}

// The `format` and `bytes` keys at the top level of a `@metadata({ ... })`
// object. A nested object's keys are not the parameter's.
function metadataRules(
  text: string
): Pick<BicepParamValueRules, "format" | "bytes"> {
  const { code, strings } = maskBicep(text);
  const open = code.indexOf("{");
  const close = code.lastIndexOf("}");
  if (open === -1 || close < open) return {};
  let body = "";
  let depth = 0;
  for (const character of code.slice(open + 1, close)) {
    if ("{[".includes(character)) depth++;
    else if ("}]".includes(character)) depth--;
    else if (depth === 0) body += character;
  }
  // A plain string is its text. Escapes, interpolation, and an unterminated
  // string are left as source, which no supported rule matches.
  const stringValue = (token: string): string | null => {
    const placeholder = PLACEHOLDER.exec(token);
    if (placeholder === null) return null;
    const literal = strings[Number(placeholder[1])];
    const quotes = literal.startsWith("'''") ? 3 : 1;
    const inner = literal.slice(quotes, -quotes);
    return (
        literal.length < quotes * 2 ||
          !literal.endsWith("'".repeat(quotes)) ||
          /\\|\$\{/.test(inner)
      ) ?
        literal
      : inner;
  };
  const rules: Pick<BicepParamValueRules, "format" | "bytes"> = {};
  for (const entry of body.split(/[,\n]/)) {
    const separator = entry.indexOf(":");
    if (separator === -1) continue;
    const rawKey = entry.slice(0, separator).trim();
    const key = stringValue(rawKey) ?? rawKey;
    const value = entry.slice(separator + 1).trim();
    if (key === "format") rules.format = stringValue(value) ?? value;
    if (key === "bytes")
      rules.bytes = /^\d+$/.test(value) ? Number(value) : NaN;
  }
  return rules;
}

const lengthRule = (argument: string): number => {
  const match = /^\(\s*(\d+)\s*\)$/.exec(maskBicep(argument).code.trim());
  return match === null ? NaN : Number(match[1]);
};

interface PendingDecorators extends BicepParamValueRules {
  secure: boolean;
  description: string;
}

// Parse `param` declarations from Bicep source. Returns one entry per parameter:
//   { name, type, secure, hasDefault, default, description, ...value rules }
// Decorators (`@secure()`, `@description('…')`, `@minLength(n)`,
// `@maxLength(n)`, `@metadata({ … })`, with or without `sys.`) that precede a
// `param` line are attributed to it; blank lines and comments between a
// decorator and its param do not break the association, and a decorator may
// span several lines.
export function parseBicepParams(source: unknown): BicepParam[] {
  if (!source || typeof source !== "string") return [];
  const params: BicepParam[] = [];
  let pending: PendingDecorators = { secure: false, description: "" };
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (line === "" || line.startsWith("//")) continue;
    if (line.startsWith("@")) {
      let decorator = line;
      const scan: DecoratorScan = { depth: 0, mode: "code" };
      scanDecoratorLine(line, scan);
      // Outside a string or comment, a decorator or `param` line can't be
      // inside a decorator, so an unclosed decorator never swallows the
      // `@secure()` or declaration after it.
      while (
        scan.depth > 0 &&
        index + 1 < lines.length &&
        (scan.mode !== "code" ||
          !/^(?:@|param\s)/.test(lines[index + 1].trim()))
      ) {
        index++;
        decorator += "\n" + lines[index];
        scanDecoratorLine(lines[index], scan);
      }
      const named = /^@(?:sys\.)?([A-Za-z_][A-Za-z0-9_]*)/.exec(decorator);
      if (named === null) continue;
      const name = named[1];
      const argument = decorator.slice(named[0].length);
      if (name === "secure") pending.secure = true;
      else if (name === "description") {
        const { code, strings } = maskBicep(argument);
        const desc = /^\(\s*\u0000(\d+)\u0000\s*\)/.exec(code);
        if (desc) {
          const literal = strings[Number(desc[1])];
          const quotes = literal.startsWith("'''") ? 3 : 1;
          pending.description = literal.slice(quotes, -quotes);
        }
      } else if (name === "minLength") pending.minLength = lengthRule(argument);
      else if (name === "maxLength") pending.maxLength = lengthRule(argument);
      else if (name === "metadata")
        pending = { ...pending, ...metadataRules(argument) };
      continue;
    }
    const m = line.match(
      /^param\s+([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z0-9_.\[\]?]+)/
    );
    const suffix = m ? line.slice(m[0].length).trim() : "";
    if (
      m &&
      (suffix === "" ||
        (suffix.startsWith("=") && suffix.slice(1).trim() !== ""))
    ) {
      const [, name, type] = m;
      const def = suffix === "" ? undefined : suffix.slice(1).trim();
      const { secure, description, ...rules } = pending;
      params.push({
        name,
        type,
        secure,
        hasDefault: def !== undefined,
        default: def !== undefined ? def.trim() : null,
        description,
        ...rules
      });
      pending = { secure: false, description: "" };
      continue;
    }
    // Any other statement (resource, var, output, …) resets pending decorators.
    pending = { secure: false, description: "" };
  }
  return params;
}

export type GeneratedValueEncoding = "text" | "hex" | "base64";

// How deploy generates a string value: `bytes` random bytes, encoded and cut
// to `length` characters. `text` is base64url, which every secret store and
// shell accepts.
export interface GeneratedValuePlan {
  encoding: GeneratedValueEncoding;
  length: number;
  bytes: number;
}

const GENERATED_VALUE_FORMATS = ["hex", "base64"] as const;

// base64 always takes its size from `bytes`, so only these two take one from
// the length rules.
const DEFAULT_GENERATED_LENGTH = {
  // 18 random bytes, the length deploy generated before value rules.
  text: 24,
  hex: 64
} as const;
const LENGTH_STEP = { text: 1, hex: 2 } as const;

const encodedLength = (
  encoding: Exclude<GeneratedValueEncoding, "text">,
  bytes: number
): number => (encoding === "hex" ? bytes * 2 : Math.ceil(bytes / 3) * 4);

function lengthRuleText(minLength?: number, maxLength?: number): string {
  if (minLength !== undefined && maxLength !== undefined)
    return `@minLength(${minLength}) and @maxLength(${maxLength})`;
  if (minLength !== undefined) return `@minLength(${minLength})`;
  if (maxLength !== undefined) return `@maxLength(${maxLength})`;
  return "length";
}

// Plans the value deploy generates for a string parameter that has no value,
// or explains why no generated value meets its rules. Returns null for a type
// that isn't a string, which keeps its own generation. validate-bicep.mjs runs
// this same function on the compiled model, so a model that passes its check
// is one deploy can fill.
export function planGeneratedValue(
  param: Pick<BicepParam, "type"> & BicepParamValueRules
): { plan: GeneratedValuePlan } | { problem: string } | null {
  if (param.type.replace(/\?$/, "").toLowerCase() !== "string") return null;
  const { minLength, maxLength, format, bytes } = param;
  for (const [decorator, value] of [
    ["minLength", minLength],
    ["maxLength", maxLength]
  ] as const)
    if (value !== undefined && !Number.isInteger(value))
      return { problem: `deploy can't read its @${decorator}` };
  if (maxLength !== undefined && maxLength < 1)
    return {
      problem: `its @maxLength(${maxLength}) allows only an empty value, which deploy can't store`
    };
  const low = Math.max(minLength ?? 1, 1);
  const high = maxLength ?? Infinity;
  if (low > high)
    return {
      problem: `its @minLength(${minLength}) is greater than its @maxLength(${maxLength})`
    };
  const rules = lengthRuleText(minLength, maxLength);
  if (
    format !== undefined &&
    !(GENERATED_VALUE_FORMATS as readonly string[]).includes(format)
  )
    return {
      problem: `its format ${JSON.stringify(format)} is not one deploy can generate: use 'hex' or 'base64'`
    };
  const encoding = (format ?? "text") as GeneratedValueEncoding;
  if (bytes !== undefined) {
    if (encoding === "text")
      return {
        problem: "its bytes metadata needs a format: 'hex' or 'base64'"
      };
    if (!Number.isInteger(bytes) || bytes < 1)
      return {
        problem: "its bytes metadata must be a whole number of 1 or more"
      };
    const length = encodedLength(encoding, bytes);
    if (length < low || length > high)
      return {
        problem: `${bytes} bytes in ${encoding} are ${length} characters, which its ${rules} doesn't allow`
      };
    return { plan: { encoding, length, bytes } };
  }
  // A base64 length fits more than one decoded size: 44 characters hold 31,
  // 32, or 33 bytes. An app that decodes the key needs the size it expects.
  if (encoding === "base64")
    return {
      problem:
        "base64 needs bytes metadata, the number of bytes the app decodes, such as @metadata({ format: 'base64', bytes: 32 })"
    };
  const step = LENGTH_STEP[encoding];
  const target = Math.min(
    Math.max(DEFAULT_GENERATED_LENGTH[encoding], low),
    high
  );
  const up = Math.ceil(target / step) * step;
  const down = Math.floor(target / step) * step;
  const length =
    up <= high ? up
    : down >= low ? down
    : null;
  if (length === null)
    return {
      problem: `${encoding} needs a length that is a multiple of ${step}, and its ${rules} allows none`
    };
  return {
    plan: {
      encoding,
      length,
      bytes: encoding === "hex" ? length / 2 : Math.ceil((length * 3) / 4)
    }
  };
}

// Why deploy can't generate each secure parameter that needs a value. Deploy
// skips these and uses the value the environment stores, if any.
export function secureParamProblems(
  params: readonly BicepParam[]
): Record<string, string> {
  const problems: Record<string, string> = {};
  for (const param of params) {
    if (!param.secure || param.hasDefault) continue;
    if (WORKFLOW_MANAGED_PARAMS.has(param.name)) continue;
    const planned = planGeneratedValue(param);
    if (planned !== null && "problem" in planned)
      problems[param.name] = planned.problem;
  }
  return problems;
}

// The subset of parsed params the UI/provisioning cares about: everything the
// workflow does not manage itself.
export function appParams(source: unknown): BicepParam[] {
  return parseBicepParams(source).filter(
    (p) => !WORKFLOW_MANAGED_PARAMS.has(p.name)
  );
}

// Split a resolved param map into secret and non-secret buckets using the
// `secure` flag from the parsed Bicep params. Secret values are provisioned as
// a GitHub secret (and appended by the workflow at runtime); non-secret values
// are inlined into the `rad deploy` command string the extension builds.
export function partitionParams(
  params: readonly BicepParam[],
  resolved: Readonly<Record<string, string>>
): { secret: Record<string, string>; public: Record<string, string> } {
  const secureNames = new Set(
    params.filter((p) => p.secure).map((p) => p.name)
  );
  const secret: Record<string, string> = {};
  const pub: Record<string, string> = {};
  for (const [name, value] of Object.entries(resolved)) {
    if (secureNames.has(name)) secret[name] = value;
    else pub[name] = value;
  }
  return { secret, public: pub };
}

// Build the `rad deploy` command the workflow runs via its `rad_commands`
// input. Only NON-secret params are inlined here (word-split-safe for simple
// values); secret params are appended by the workflow from the secret JSON so
// their values never land in the dispatch input or the recorded artifact.
export function buildDeployRadCommand(
  appFile: string,
  environment: string,
  publicParams: Readonly<Record<string, string>> = {}
): string {
  const parts = ["deploy", appFile, "--environment", environment];
  for (const [name, value] of Object.entries(publicParams)) {
    parts.push("--parameters", `${name}=${value}`);
  }
  return parts.join(" ");
}

export function buildAppGraphRadCommand(appName: unknown): string {
  const safe = String(appName || "").trim();
  if (!safe || /[\s"'\\]/.test(safe)) {
    throw new Error(
      `Invalid application name for rad command: ${JSON.stringify(safe)}`
    );
  }
  return `app graph --application ${safe} --include-icons`;
}

// Build the map of application parameters to pass to `rad deploy`, given the
// app's parsed params and the (possibly partial) values the user supplied.
//   - user provided a non-empty value  -> use it
//   - blank + param has a Bicep default -> omit (Bicep applies the default)
//   - blank + param has no default      -> auto-generate a value that meets
//     its rules (see planGeneratedValue)
// A secure parameter whose rules no generated value meets is left out, so the
// environment's stored value is used; secureParamProblems reports it. Any
// other such parameter throws, because nothing else can supply it.
// Returns a plain object { name: value }.
export function resolveDeployParams(
  params: readonly BicepParam[],
  userValues: Readonly<Record<string, unknown>>,
  generateValue: (param: BicepParam, plan: GeneratedValuePlan | null) => string
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of params) {
    if (WORKFLOW_MANAGED_PARAMS.has(p.name)) continue;
    const raw = userValues[p.name];
    const provided = typeof raw === "string" ? raw.trim() : raw;
    if (provided !== undefined && provided !== null && provided !== "") {
      out[p.name] = String(provided);
    } else if (!p.hasDefault) {
      const planned = planGeneratedValue(p);
      if (planned === null) out[p.name] = generateValue(p, null);
      else if ("plan" in planned) out[p.name] = generateValue(p, planned.plan);
      else if (!p.secure)
        throw new Error(
          `Deploy can't generate a value for the parameter "${p.name}": ${planned.problem}. Give it a default or fix its rules in the model.`
        );
    }
  }
  return out;
}
