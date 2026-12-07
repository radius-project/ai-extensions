// The Radius rules that Radius Canvas and the Radius modeling skills apply the
// same way: which Radius Bicep extension a Radius release compiles with, how
// Radius versions order, how a model is normalized before it is hashed, which
// Bicep CLI can restore an extension from GHCR, and where the Radius extension
// keeps the rad and Bicep binaries that it manages.
//
// The file has no imports and uses only standard JavaScript, so it runs in the
// browser bundle, in Node.js 18 or later, and as a script. The radius-skills
// build copies it unchanged into each modeling skill, so the Canvas and the
// skills run one implementation.

export const RADIUS_EXTENSION_REGISTRY = "br:biceptypes.azurecr.io/radius";
export const RADIUS_GHCR_EXTENSION_REGISTRY =
  "br:ghcr.io/radius-project/bicep-types-radius";

// Releases through v0.62.0 published their versioned types to ACR. Later
// releases publish the matching GHCR channel before the CLI pin advances.
const LAST_ACR_RELEASE = [0, 62, 0];

const SEMVER =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;

/** Orders two lists of version numbers: negative, 0, or positive. */
function compareParts(a, b) {
  const index = a.findIndex((part, i) => part !== b[i]);
  return index === -1 ? 0 : Math.sign(a[index] - b[index]);
}

export function isRadiusEdgeRelease(release) {
  return release?.trim() === "edge";
}

export function isRadiusPullRequestRelease(release) {
  return /^pr-/u.test(release?.trim() ?? "");
}

/**
 * The Radius Bicep extension reference for a rad release: ACR for releases
 * through v0.62.0, GHCR for later releases, and GHCR `edge` for an edge build.
 * A stable release uses its `major.minor` tag, because Radius publishes one set
 * of types per minor version; a prerelease uses its exact tag. Returns null for
 * a pull-request build or a value that is not a release.
 */
export function radiusExtensionRefForRelease(release) {
  const value = release?.trim() ?? "";
  if (isRadiusEdgeRelease(value)) {
    return `${RADIUS_GHCR_EXTENSION_REGISTRY}:edge`;
  }
  if (isRadiusPullRequestRelease(value)) return null;

  const match = SEMVER.exec(value);
  if (match === null || (match[4] !== undefined && match[5] !== undefined)) {
    return null;
  }
  const tag =
    match[4] === undefined ?
      `${match[1]}.${match[2]}`
    : `${match[1]}.${match[2]}.${match[3]}-${match[4]}`;
  const registry =
    compareParts(match.slice(1, 4).map(Number), LAST_ACR_RELEASE) <= 0 ?
      RADIUS_EXTENSION_REGISTRY
    : RADIUS_GHCR_EXTENSION_REGISTRY;
  return `${registry}:${tag}`;
}

/**
 * The Radius version part of a Radius Bicep extension reference on ACR or
 * GHCR: `0.60` for `br:biceptypes.azurecr.io/radius:0.60`. This is the form the
 * origin record saves as `radiusVersion`. Returns "" for a reference outside
 * the Radius registries, such as a local package, since it names no Radius
 * version.
 */
export function radiusVersionFromExtensionRef(ref) {
  const value = ref?.trim() ?? "";
  for (const registry of [
    RADIUS_EXTENSION_REGISTRY,
    RADIUS_GHCR_EXTENSION_REGISTRY
  ]) {
    const prefix = `${registry}:`;
    if (value.startsWith(prefix)) return value.slice(prefix.length);
  }
  return "";
}

const RADIUS_VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*)-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;

function parseRadiusVersion(value) {
  const match = RADIUS_VERSION.exec(value.trim());
  if (match === null) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    prerelease:
      match[4] === undefined ?
        null
      : { patch: Number(match[3]), identifiers: match[4].split(".") }
  };
}

function compareNumbers(a, b) {
  return Math.sign(a - b);
}

// Semantic Versioning precedence for two prerelease identifier lists: numeric
// identifiers compare as numbers and sort before alphanumeric ones, and a
// shorter list sorts first when every shared identifier is equal.
function comparePrerelease(a, b) {
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const left = a[index];
    const right = b[index];
    if (left === right) continue;
    const leftNumeric = /^\d+$/u.test(left);
    const rightNumeric = /^\d+$/u.test(right);
    if (leftNumeric && rightNumeric) {
      return compareNumbers(Number(left), Number(right));
    }
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return left < right ? -1 : 1;
  }
  return compareNumbers(a.length, b.length);
}

/**
 * Orders two Radius versions, as an extension tag records them: `0.60` for a
 * stable minor version and `0.61.0-rc1` for a prerelease. Returns a negative
 * number when `a` is older than `b`, zero when they name the same Radius types,
 * and a positive number when `a` is newer. Returns null when either value is
 * not a Radius version, such as blank, `latest`, or `edge`; callers treat null
 * as unknown and skip their check. A stable value is newer than any prerelease
 * of the same minor version, since it names the released types that the
 * prerelease led up to.
 */
export function compareRadiusVersions(a, b) {
  const left = parseRadiusVersion(a);
  const right = parseRadiusVersion(b);
  if (left === null || right === null) return null;

  const byMinor =
    compareNumbers(left.major, right.major) ||
    compareNumbers(left.minor, right.minor);
  if (byMinor !== 0) return byMinor;

  if (left.prerelease === null || right.prerelease === null) {
    if (left.prerelease === right.prerelease) return 0;
    return left.prerelease === null ? 1 : -1;
  }
  return (
    compareNumbers(left.prerelease.patch, right.prerelease.patch) ||
    comparePrerelease(left.prerelease.identifiers, right.prerelease.identifiers)
  );
}

/**
 * The text of a model that its `appBicepHash` covers. Line endings and
 * trailing whitespace are checkout artifacts (a CRLF clone of an LF-committed
 * model is not a hand edit), so they do not change the hash.
 */
export function normalizeAppBicep(content) {
  return content
    .replace(/\r\n/gu, "\n")
    .replace(/[ \t]+$/gmu, "")
    .trimEnd();
}

/**
 * The `appBicepHash` of a model: `sha256:` and the hex SHA-256 of its
 * normalized text. The caller passes `createHash` from `node:crypto`, because
 * this file also runs in the browser, where that module does not exist.
 */
export function hashAppBicepWith(createHash, content) {
  const digest = createHash("sha256")
    .update(normalizeAppBicep(content), "utf8")
    .digest("hex");

  return `sha256:${digest}`;
}

// The Bicep settings a Radius compile needs whichever extension tag it uses.
// `extensibility` gates the `extension` keyword; `ociEnabled` lets Bicep
// restore an extension from GHCR and does not affect ACR.
export const RADIUS_BICEP_EXPERIMENTAL_FEATURES = Object.freeze({
  extensibility: true,
  ociEnabled: true
});

// The oldest Bicep CLI that restores an extension from GHCR.
const OLDEST_GHCR_BICEP = [0, 46, 1];

/** Whether the Bicep CLI version `version`, such as `0.46.1`, restores an extension from GHCR. */
export function bicepRestoresFromGhcr(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/u.exec(String(version).trim());
  return (
    match !== null &&
    compareParts(match.slice(1, 4).map(Number), OLDEST_GHCR_BICEP) >= 0
  );
}

// The folder, under the home directory, where the Radius extension keeps the
// rad and Bicep binaries that it manages.
export const MANAGED_TOOLS_DIR = Object.freeze([
  ".radius",
  "ai-extensions",
  "bin"
]);
