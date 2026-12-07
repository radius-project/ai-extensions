export declare const RADIUS_EXTENSION_REGISTRY: "br:biceptypes.azurecr.io/radius";
export declare const RADIUS_GHCR_EXTENSION_REGISTRY: "br:ghcr.io/radius-project/bicep-types-radius";

export declare function isRadiusEdgeRelease(
  release: string | null | undefined
): boolean;
export declare function isRadiusPullRequestRelease(
  release: string | null | undefined
): boolean;

/** The Radius Bicep extension reference for a rad release, or null. */
export declare function radiusExtensionRefForRelease(
  release: string | null | undefined
): string | null;

/** The Radius version part of a Radius Bicep extension reference, or "". */
export declare function radiusVersionFromExtensionRef(
  ref: string | null | undefined
): string;

/** Orders two Radius versions, or returns null when either is not one. */
export declare function compareRadiusVersions(
  a: string,
  b: string
): number | null;

/** The text of a model that its `appBicepHash` covers. */
export declare function normalizeAppBicep(content: string): string;

/** The `appBicepHash` of a model, hashed with `createHash` from `node:crypto`. */
export declare function hashAppBicepWith(
  createHash: (algorithm: "sha256") => {
    update(
      data: string,
      encoding: "utf8"
    ): { digest(encoding: "hex"): string };
  },
  content: string
): string;

export declare const RADIUS_BICEP_EXPERIMENTAL_FEATURES: Readonly<{
  extensibility: boolean;
  ociEnabled: boolean;
}>;

/** Whether a Bicep CLI version, such as `0.46.1`, restores an extension from GHCR. */
export declare function bicepRestoresFromGhcr(version: string): boolean;

/** The folder, under the home directory, for the binaries the Radius extension manages. */
export declare const MANAGED_TOOLS_DIR: readonly string[];
