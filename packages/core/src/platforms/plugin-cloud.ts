import { getPlatform, PLATFORMS } from "./index.js";

// A cloud that a Radius plugin adds. The Canvas has no code for it: everything
// here comes from one file per cloud, which `rad cloud publish` writes from the
// plugin's cloud.yaml and image, and which ships with the extension.

/** The folder of the extension with one file per plugin cloud. */
export const PLUGIN_CLOUDS_DIR = "clouds";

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

/** The file with a cloud's recipes, in a GitHub repository at one commit. */
export interface PluginRecipePackSource {
  /** `owner/name`. */
  repository: string;
  path: string;
  commit: string;
}

export interface PluginCloud {
  name: string;
  displayName: string;
  /** The plugin's image, by digest. */
  image: string;
  /** Where resources go, such as a project and a region. */
  scope: readonly PluginCloudField[];
  signIns: readonly PluginCloudSignIn[];
  recipePack: PluginRecipePackSource;
}

// The GitHub environment variable that names an environment's cloud when a
// plugin adds it. Azure, AWS, and GCP environments have markers of their own,
// which win.
export const PLUGIN_CLOUD_VARIABLE = "RADIUS_CLOUD";

// What setup saves on the GitHub environment for the workflows, which have no
// code for a plugin cloud either. plugin-cloud.sh checks each value.
export const PLUGIN_CLOUD_IMAGE_VARIABLE = "RADIUS_CLOUD_IMAGE";
export const PLUGIN_CLOUD_SCOPE_VARIABLE = "RADIUS_CLOUD_SCOPE";
export const PLUGIN_CLOUD_CREDENTIAL_VARIABLE = "RADIUS_CLOUD_CREDENTIAL";
export const PLUGIN_CLOUD_FIELDS_VARIABLE = "RADIUS_CLOUD_CREDENTIAL_FIELDS";
export const PLUGIN_CLOUD_PACK_VARIABLE = "RADIUS_CLOUD_RECIPE_PACK";
// The address of the cluster the kubeconfig names, so the Canvas can tell two
// environments on one cluster apart from two clusters. The workflows don't use
// it.
export const PLUGIN_CLOUD_CLUSTER_VARIABLE = "RADIUS_CLOUD_CLUSTER";
export const PLUGIN_CLOUD_KUBECONFIG_SECRET = "RADIUS_CLOUD_KUBECONFIG";

/** The GitHub environment secret that holds one field of a credential. */
export function pluginCloudFieldSecret(field: string): string {
  return `RADIUS_CLOUD_FIELD_${field.replaceAll("-", "_").toUpperCase()}`;
}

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
const IMAGE_BY_DIGEST =
  /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{2,5})?(?:\/[a-z0-9][a-z0-9._-]*)+@sha256:[0-9a-f]{64}$/;
const GITHUB_REPOSITORY =
  /^(?:https:\/\/github\.com\/)?([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_-][A-Za-z0-9._-]*?)(?:\.git)?$/;
const PACK_PATH =
  /^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*\.bicep$/;
const COMMIT = /^[0-9a-f]{40}$/;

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
  if (new Set(names.map(pluginCloudFieldSecret)).size !== names.length)
    return `two fields of the credential ${kind} would be saved as the same secret`;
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

function parseRecipePackSource(value: unknown): PluginRecipePackSource | null {
  if (!isRecord(value)) return null;
  const repository = GITHUB_REPOSITORY.exec(text(value.repository))?.[1];
  const path = text(value.path);
  const commit = text(value.commit);
  return repository && PACK_PATH.test(path) && COMMIT.test(commit) ?
      { repository, path, commit }
    : null;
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
  const recipePack = parseRecipePackSource(value.recipePack);
  if (!recipePack)
    return fail(
      "`recipePack` must name a GitHub repository, the path of a .bicep file, and a 40-character commit"
    );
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
      signIns,
      recipePack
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

/** The settings a new environment on a plugin cloud needs, but not its secrets. */
export interface PluginCloudSettings {
  image: string;
  /** Pairs of a segment and its value, such as `projects/my-project`. */
  scope: string;
  credential: string;
  fields: readonly string[];
  recipePack: string;
}

export type PluginCloudSettingsResult =
  { ok: true; settings: PluginCloudSettings } | { ok: false; error: string };

// One segment of a cloud scope, which becomes part of a path.
const SCOPE_VALUE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Checks what a person entered for `cloud`, except the secret values. */
export function pluginCloudSettings(
  cloud: PluginCloud,
  input: { scope: Record<string, unknown>; credential: string }
): PluginCloudSettingsResult {
  const signIn = cloud.signIns.find((entry) => entry.kind === input.credential);
  if (!signIn)
    return {
      ok: false,
      error: `Choose how to sign in to ${cloud.displayName}.`
    };
  const segments: string[] = [];
  for (const field of cloud.scope) {
    const value = text(input.scope[field.name]);
    if (!SCOPE_VALUE.test(value))
      return {
        ok: false,
        error: `${field.label} must have only letters, digits, dots, underscores, and hyphens.`
      };
    segments.push(field.name, value);
  }
  const { repository, path, commit } = cloud.recipePack;
  return {
    ok: true,
    settings: {
      image: cloud.image,
      scope: segments.join("/"),
      credential: signIn.kind,
      fields: signIn.fields.map((field) => field.name),
      recipePack: `${repository}//${path}@${commit}`
    }
  };
}
