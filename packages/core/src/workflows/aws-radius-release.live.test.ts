// Opt-in live check of the AWS Radius runtime default: the installer checksum
// must match radius-project/radius deploy/install.sh at the pinned commit, and
// the catalog at that commit must carry the aws-eks recipe pack. The Radius and
// AWS Bicep extensions that AWS modeling pins must be the builds published from
// their pinned commits. Runs with the other live workflow suites when
// RUN_LIVE_WORKFLOW_TESTS is set.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { fetchExtensionFile } from "../../test/support/live-github.js";
import {
  AWS_BICEP_TYPES,
  AWS_RADIUS_RELEASE,
  AWS_RADIUS_TYPES
} from "./aws-radius-release.js";

const LIVE = !!process.env.RUN_LIVE_WORKFLOW_TESTS;

// The anonymous pull token GHCR gives for a public package.
async function ghcrToken(repository: string): Promise<string> {
  const response = await fetch(
    `https://ghcr.io/token?scope=repository:${repository}:pull`,
    { signal: AbortSignal.timeout(15_000) }
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { token: string }).token;
}

describe.skipIf(!LIVE)("the AWS Bicep types (live)", () => {
  it.each([
    ["Radius", "bicep-types-radius", AWS_RADIUS_TYPES],
    ["AWS", "bicep-types-aws", AWS_BICEP_TYPES]
  ])(
    "pins the %s edge extension published from the pinned commit",
    async (_, name, pin) => {
      const match = new RegExp(
        `^br:ghcr\\.io/(radius-project/${name})@(sha256:[0-9a-f]{64})$`,
        "u"
      ).exec(pin.extension);
      expect(match).not.toBeNull();
      const [, repository = "", digest = ""] = match ?? [];
      const response = await fetch(
        `https://ghcr.io/v2/${repository}/manifests/${digest}`,
        {
          headers: {
            Accept: "application/vnd.oci.image.manifest.v1+json",
            Authorization: `Bearer ${await ghcrToken(repository)}`
          },
          signal: AbortSignal.timeout(15_000)
        }
      );
      expect(response.status).toBe(200);
      const manifest = (await response.json()) as {
        annotations?: Record<string, string>;
      };
      expect(manifest.annotations?.["org.opencontainers.image.revision"]).toBe(
        pin.commit
      );
    },
    30_000
  );
});

describe.skipIf(!LIVE)("the AWS Radius runtime default (live)", () => {
  it("pins the installer checksum at its commit", async () => {
    const installer = await fetchExtensionFile(
      "radius-project/radius",
      "deploy",
      "install.sh",
      AWS_RADIUS_RELEASE.commit
    );
    expect(createHash("sha256").update(installer).digest("hex")).toBe(
      AWS_RADIUS_RELEASE.checksum
    );
  }, 30_000);

  it("reads a catalog that carries the aws-eks recipe pack", async () => {
    const catalog = parseYaml(
      await fetchExtensionFile(
        "radius-project/radius",
        "deploy/manifest",
        "defaults.yaml",
        AWS_RADIUS_RELEASE.commit
      )
    ) as { recipePacks?: { name?: string; ref?: string }[] };
    expect(
      catalog.recipePacks?.find((pack) => pack.name === "aws-eks")?.ref
    ).toMatch(/^[0-9a-f]{40}$/u);
  }, 30_000);
});
