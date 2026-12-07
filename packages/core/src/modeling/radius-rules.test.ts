import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  bicepRestoresFromGhcr,
  compareRadiusVersions,
  hashAppBicepWith,
  isRadiusEdgeRelease,
  isRadiusPullRequestRelease,
  RADIUS_EXTENSION_REGISTRY,
  RADIUS_GHCR_EXTENSION_REGISTRY,
  radiusExtensionRefForRelease,
  radiusVersionFromExtensionRef
} from "./radius-rules.mjs";

describe("compareRadiusVersions", () => {
  it.each([
    ["0.60", "0.61"],
    ["0.99", "0.100"],
    ["0.61", "1.0"],
    ["0.61.0-rc1", "0.61"],
    ["0.61.0-rc1", "0.61.0-rc2"],
    ["0.61.0-rc.2", "0.61.0-rc.10"],
    ["0.61.0-1", "0.61.0-rc"],
    ["0.61.0-rc", "0.61.0-rc.1"],
    ["0.61.0-rc1", "0.61.1-rc1"],
    ["0.60", "0.61.0-rc1"]
  ])("orders %s before %s", (older, newer) => {
    expect(compareRadiusVersions(older, newer)).toBeLessThan(0);
    expect(compareRadiusVersions(newer, older)).toBeGreaterThan(0);
  });

  it.each([
    ["0.60", "0.60"],
    [" 0.60 ", "0.60"],
    ["0.61.0-rc1", "0.61.0-rc1"]
  ])("treats %s and %s as the same Radius version", (a, b) => {
    expect(compareRadiusVersions(a, b)).toBe(0);
  });

  it.each([
    ["blank", ""],
    ["an edge build", "latest"],
    ["a full stable version", "0.60.2"],
    ["a leading v", "v0.60"],
    ["a leading zero", "0.060"],
    ["an empty prerelease identifier", "0.61.0-rc..1"],
    ["a registry reference", "br:biceptypes.azurecr.io/radius:0.60"]
  ])("cannot order %s", (_label, value) => {
    expect(compareRadiusVersions(value, "0.60")).toBeNull();
    expect(compareRadiusVersions("0.60", value)).toBeNull();
  });
});

describe("release kinds", () => {
  it.each([
    [" edge ", true, false],
    ["pr-1234", false, true],
    ["v0.63.0", false, false],
    [undefined, false, false]
  ])("classifies %j", (release, edge, pullRequest) => {
    expect(isRadiusEdgeRelease(release)).toBe(edge);
    expect(isRadiusPullRequestRelease(release)).toBe(pullRequest);
  });
});

describe("release registry selection", () => {
  it.each([
    ["v0.61.1", `${RADIUS_EXTENSION_REGISTRY}:0.61`],
    ["v0.62.0", `${RADIUS_EXTENSION_REGISTRY}:0.62`],
    ["v0.62.0-rc.1", `${RADIUS_EXTENSION_REGISTRY}:0.62.0-rc.1`],
    ["v0.62.1", `${RADIUS_GHCR_EXTENSION_REGISTRY}:0.62`],
    ["v0.63.0", `${RADIUS_GHCR_EXTENSION_REGISTRY}:0.63`],
    ["v1.0.0", `${RADIUS_GHCR_EXTENSION_REGISTRY}:1.0`],
    ["v0.63.0-rc.1", `${RADIUS_GHCR_EXTENSION_REGISTRY}:0.63.0-rc.1`],
    ["edge", `${RADIUS_GHCR_EXTENSION_REGISTRY}:edge`]
  ])("selects the published registry policy for %s", (release, expected) => {
    expect(radiusExtensionRefForRelease(release)).toBe(expected);
  });

  it.each(["pr-1234", "", "latest", "v0.63.0-rc.1+build.5", null, undefined])(
    "has no extension for %j",
    (release) => {
      expect(radiusExtensionRefForRelease(release)).toBeNull();
    }
  );
});

describe("bicepRestoresFromGhcr", () => {
  it.each([
    ["0.46.1", true],
    ["0.47.0", true],
    ["1.0.0", true],
    [" 0.46.1 ", true],
    ["0.46.0", false],
    ["0.42.1", false],
    ["unknown", false]
  ])("returns %s for Bicep %j", (version, expected) => {
    expect(bicepRestoresFromGhcr(version)).toBe(expected);
  });
});

describe("radiusVersionFromExtensionRef", () => {
  it.each([
    ["a stable release", "v0.60.2", "0.60"],
    ["a prerelease", "v0.61.0-rc1", "0.61.0-rc1"],
    ["an edge build", "edge", "edge"]
  ])(
    "returns the version part of the reference for %s",
    (_label, release, expected) => {
      expect(
        radiusVersionFromExtensionRef(radiusExtensionRefForRelease(release))
      ).toBe(expected);
    }
  );

  it("ignores surrounding whitespace", () => {
    expect(
      radiusVersionFromExtensionRef(`  ${RADIUS_EXTENSION_REGISTRY}:0.60  `)
    ).toBe("0.60");
  });

  it.each([
    [`${RADIUS_EXTENSION_REGISTRY}:latest`, "latest"],
    [`${RADIUS_GHCR_EXTENSION_REGISTRY}:0.63`, "0.63"],
    [`${RADIUS_GHCR_EXTENSION_REGISTRY}:edge`, "edge"]
  ])("records the explicit supported reference %s", (ref, expected) => {
    expect(radiusVersionFromExtensionRef(ref)).toBe(expected);
  });

  it.each([
    ["no reference", null],
    ["an undefined reference", undefined],
    ["a blank reference", "  "],
    ["a local package", "./radius.tgz"],
    ["another registry", "br:example.invalid/radius:0.60"],
    ["the registry without a separator", RADIUS_EXTENSION_REGISTRY]
  ])("returns nothing for %s", (_label, ref) => {
    expect(radiusVersionFromExtensionRef(ref)).toBe("");
  });
});

describe("hashAppBicepWith", () => {
  const hash = (content: string) => hashAppBicepWith(createHash, content);
  const MODEL =
    "resource app 'Radius.Core/applications@2025-08-01-preview' = {}";

  it("produces a stable algorithm-prefixed digest", () => {
    expect(hash(MODEL)).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(hash(MODEL)).toBe(hash(MODEL));
  });

  it("ignores checkout artifacts but not content differences", () => {
    expect(hash("a\r\nb\n")).toBe(hash("a\nb"));
    expect(hash("a\nb  ")).toBe(hash("a\nb"));
    expect(hash("a\nb")).not.toBe(hash("a\nc"));
  });
});
