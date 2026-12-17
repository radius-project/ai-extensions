export const RADIUS_EXTENSION_REGISTRY = "br:biceptypes.azurecr.io/radius";
export const RADIUS_GHCR_EXTENSION_REGISTRY =
  "br:ghcr.io/radius-project/bicep-types-radius";
const RADIUS_GHCR_DIGEST_REF =
  /^br:ghcr\.io\/radius-project\/bicep-types-radius@sha256:[0-9a-f]{64}$/u;

// Releases through v0.62.0 published their versioned types to ACR. Later
// releases must publish the matching GHCR channel before the CLI pin advances.
const LAST_ACR_RELEASE = [0, 62, 0];

const SEMVER =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function identityField(
  value: Record<string, unknown>,
  field: "release" | "commit"
): string | null {
  const cli = isObject(value.cli) ? value.cli : {};
  const selected = value[field] ?? cli[field];
  return typeof selected === "string" && selected.trim() ?
      selected.trim()
    : null;
}

export function radiusCliIdentity(value: unknown): {
  release: string | null;
  commit: string | null;
} {
  const identity = isObject(value) ? value : {};
  return {
    release: identityField(identity, "release"),
    commit: identityField(identity, "commit")
  };
}

export function isRadiusEdgeRelease(
  release: string | null | undefined
): boolean {
  return release?.trim() === "edge";
}

export function isRadiusPullRequestRelease(
  release: string | null | undefined
): boolean {
  return /^pr-/u.test(release?.trim() ?? "");
}

export function radiusEdgeAuthorizationError(extension: string): string {
  return (
    'Radius release "edge" may use the mutable Radius Bicep extension ' +
    `"${extension}" only when the selected executable is a valid ` +
    "RADIUS_RAD_BINARY developer override. Set RADIUS_RAD_BINARY to the " +
    "edge Radius CLI executable and retry."
  );
}

export function radiusExtensionRefForRelease(
  release: string | null | undefined
): string | null {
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
  const version = match.slice(1, 4).map(Number);
  const difference = version.findIndex(
    (part, index) => part !== LAST_ACR_RELEASE[index]
  );
  const legacy =
    difference === -1 || version[difference] < LAST_ACR_RELEASE[difference];
  const registry =
    legacy ? RADIUS_EXTENSION_REGISTRY : RADIUS_GHCR_EXTENSION_REGISTRY;
  return `${registry}:${tag}`;
}

// The Radius version part of a Radius Bicep extension reference: `0.60` for
// `br:biceptypes.azurecr.io/radius:0.60`. This is the form the origin record
// saves as `radiusVersion`. Returns "" for a reference outside the Radius
// registry, such as a local package, since it names no Radius version.
//
// A GHCR reference by digest reads as `edge`: Radius publishes each release
// under a tag, and modeling pins an edge build by digest for AWS
// (AWS_RADIUS_TYPES in packages/core/src/workflows/aws-radius-release.ts).
export function radiusVersionFromExtensionRef(
  ref: string | null | undefined
): string {
  const value = ref?.trim() ?? "";
  if (RADIUS_GHCR_DIGEST_REF.test(value)) return "edge";
  for (const registry of [
    RADIUS_EXTENSION_REGISTRY,
    RADIUS_GHCR_EXTENSION_REGISTRY
  ]) {
    const prefix = `${registry}:`;
    if (value.startsWith(prefix)) return value.slice(prefix.length);
  }
  return "";
}
