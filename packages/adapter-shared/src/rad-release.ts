// The release-to-extension rules live in @radius-project/core, which the
// Radius modeling skills also ship, so the Canvas and the skills pick the same
// Radius Bicep extension.
export {
  RADIUS_EXTENSION_REGISTRY,
  RADIUS_GHCR_EXTENSION_REGISTRY,
  isRadiusEdgeRelease,
  isRadiusPullRequestRelease,
  radiusExtensionRefForRelease,
  radiusVersionFromExtensionRef
} from "@radius-project/core/modeling";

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

export function radiusEdgeAuthorizationError(extension: string): string {
  return (
    'Radius release "edge" may use the mutable Radius Bicep extension ' +
    `"${extension}" only when the selected executable is a valid ` +
    "RADIUS_RAD_BINARY developer override. Set RADIUS_RAD_BINARY to the " +
    "edge Radius CLI executable and retry."
  );
}
