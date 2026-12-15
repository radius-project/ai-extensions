import { describe, expect, it } from "vitest";
import {
  RADIUS_EXTENSION_REGISTRY,
  RADIUS_GHCR_EXTENSION_REGISTRY,
  radiusExtensionRefForRelease,
  radiusVersionFromExtensionRef
} from "./rad-release.js";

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
    [`${RADIUS_GHCR_EXTENSION_REGISTRY}:edge`, "edge"],
    [`${RADIUS_GHCR_EXTENSION_REGISTRY}@sha256:${"0a".repeat(32)}`, "edge"]
  ])("records the explicit supported reference %s", (ref, expected) => {
    expect(radiusVersionFromExtensionRef(ref)).toBe(expected);
  });

  it.each([
    ["no reference", null],
    ["an undefined reference", undefined],
    ["a blank reference", "  "],
    ["a local package", "./radius.tgz"],
    ["another registry", "br:example.invalid/radius:0.60"],
    ["the registry without a separator", RADIUS_EXTENSION_REGISTRY],
    ["an ACR digest", `${RADIUS_EXTENSION_REGISTRY}@sha256:${"0a".repeat(32)}`],
    [
      "a short GHCR digest",
      `${RADIUS_GHCR_EXTENSION_REGISTRY}@sha256:${"0a".repeat(31)}`
    ],
    [
      "an uppercase GHCR digest",
      `${RADIUS_GHCR_EXTENSION_REGISTRY}@sha256:${"0A".repeat(32)}`
    ]
  ])("returns nothing for %s", (_label, ref) => {
    expect(radiusVersionFromExtensionRef(ref)).toBe("");
  });
});
