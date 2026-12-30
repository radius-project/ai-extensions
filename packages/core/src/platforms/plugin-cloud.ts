import { getPlatform, PLATFORMS } from "./index.js";

// A cloud that a Radius plugin adds. The Canvas has no code for it: everything
// here comes from the plugin's description, a file in the repository with the
// settings of the plugin's cloud.yaml (all but its API specs) and its image.

/** Where a repository keeps the descriptions of the clouds it uses. */
export const PLUGIN_CLOUDS_DIR = ".radius/clouds";

export interface PluginCloudField {
  /** The plugin's own name for the field, such as `projects` or `key`. */
  name: string;
  label: string;
  /** The value is a JSON document, such as a service account key. */
  jsonDocument: boolean;
  /** The value must never be shown, logged, or written to a file. */
  secret: boolean;
}

/** One way to sign in to the cloud. */
export interface PluginCloudSignIn {
  kind: string;
  label: string;
  description: string;
  fields: readonly PluginCloudField[];
}

export interface PluginCloud {
  name: string;
  displayName: string;
  /** The plugin's image, by digest. */
  image: string;
  /** Where resources go, such as a project and a region. */
  scope: readonly PluginCloudField[];
  signIns: readonly PluginCloudSignIn[];
}

// The GitHub environment variable that names an environment's cloud when a
// plugin adds it. Azure, AWS, and GCP environments have markers of their own,
// which win.
export const PLUGIN_CLOUD_VARIABLE = "RADIUS_CLOUD";

export type PluginCloudResult =
  { ok: true; cloud: PluginCloud } | { ok: false; error: string };

// Radius's own rules: see Validate in its pkg/plugin/folder.
const CLOUD_NAME = /^[a-z][a-z0-9]*$/;
const RESERVED_NAMES: ReadonlySet<string> = new Set([
  ...PLATFORMS.map((platform) => platform.id),
  "kubernetes",
  "local",
  "radius",
  "system"
]);
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;
const IMAGE_BY_DIGEST = /^[a-z0-9][^\s@]*@sha256:[0-9a-f]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

// The names in a list, or null when it is empty or holds anything else.
function fieldNames(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const names = value.map(text);
  return names.every((name) => FIELD_NAME.test(name)) ? names : null;
}

// "secretKey" and "secret_key" both read "Secret key".
function label(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .toLowerCase()
    .replace(/\b(api|id|url)\b/g, (word) => word.toUpperCase());
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function parseSignIn(value: unknown): PluginCloudSignIn | string {
  const kind = isRecord(value) ? text(value.kind) : "";
  if (!isRecord(value) || !FIELD_NAME.test(kind))
    return "each entry in `credentials` needs a kind, such as apiKey";
  const names = fieldNames(value.fields);
  if (!names) return `the credential ${kind} needs a list of fields`;
  const jwt = isRecord(value.jwtBearer) ? value.jwtBearer : {};
  const documentField =
    value.auth === "jwtBearer" ? text(jwt.keyField) || "key" : "";
  const labels = isRecord(value.labels) ? value.labels : {};
  // A plugin that doesn't say which fields are secret gets all of them hidden.
  const secret = Array.isArray(value.secret) ? value.secret : names;
  return {
    kind,
    label: text(value.label) || label(kind),
    description: text(value.description),
    fields: names.map((name) => ({
      name,
      label: text(labels[name]) || label(name),
      jsonDocument: name === documentField,
      secret: secret.includes(name)
    }))
  };
}

export function parsePluginCloud(value: unknown): PluginCloudResult {
  const fail = (error: string): PluginCloudResult => ({ ok: false, error });
  if (!isRecord(value)) return fail("it isn't a list of settings");
  const name = text(value.name);
  if (!CLOUD_NAME.test(name))
    return fail("`name` must be lowercase letters and digits");
  const builtIn = getPlatform(name);
  if (builtIn)
    return fail(
      `the Canvas has ${builtIn.displayName} built in, so it doesn't use the plugin`
    );
  if (!isPluginCloudName(name)) return fail(`Radius uses the name ${name}`);
  const image = text(value.image);
  if (!IMAGE_BY_DIGEST.test(image))
    return fail("`image` must name the plugin's image by digest");
  const scope = fieldNames(value.scope);
  if (!scope)
    return fail("`scope` must list at least one segment, such as projects");
  if (!Array.isArray(value.credentials) || value.credentials.length === 0)
    return fail("`credentials` must list at least one way to sign in");
  const signIns: PluginCloudSignIn[] = [];
  for (const credential of value.credentials) {
    const signIn = parseSignIn(credential);
    if (typeof signIn === "string") return fail(signIn);
    signIns.push(signIn);
  }
  return {
    ok: true,
    cloud: {
      name,
      displayName: text(value.displayName) || name.toUpperCase(),
      image,
      // A segment is plural, as in projects/{project}. Its value is one of them.
      scope: scope.map((segment) => ({
        name: segment,
        label: label(segment.replace(/s$/, "")),
        jsonDocument: false,
        secret: false
      })),
      signIns
    }
  };
}

/** Whether `name` can be the name of a cloud that a plugin adds. */
export function isPluginCloudName(name: string): boolean {
  return CLOUD_NAME.test(name) && !RESERVED_NAMES.has(name);
}

/** The plugin cloud an environment's variables name, or "" for none. */
export function pluginCloudOf(variables: Record<string, string>): string {
  const name = variables[PLUGIN_CLOUD_VARIABLE] ?? "";
  return isPluginCloudName(name) ? name : "";
}
