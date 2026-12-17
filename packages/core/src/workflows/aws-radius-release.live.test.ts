// Opt-in live check of the AWS Radius runtime default: the installer checksum
// must match radius-project/radius deploy/install.sh at the pinned commit, and
// the catalog at that commit must carry the aws-eks recipe pack. The Radius and
// AWS Bicep extensions that AWS modeling pins must be the builds published from
// their pinned commits, and the AWS one must have the AWS types newer than v0.63
// that AWS Recipes use. Runs with the other live workflow suites when
// RUN_LIVE_WORKFLOW_TESTS is set.
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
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

interface BicepTypesManifest {
  annotations?: Record<string, string>;
  layers?: { digest?: string }[];
}

// The manifest of a `br:ghcr.io/radius-project/<name>@sha256:...` pin, and the
// fetch that reads blobs from its repository.
async function pinnedManifest(
  name: string,
  extension: string
): Promise<{
  manifest: BicepTypesManifest;
  get: (path: string, accept?: string) => Promise<Response>;
}> {
  const match = new RegExp(
    `^br:ghcr\\.io/(radius-project/${name})@(sha256:[0-9a-f]{64})$`,
    "u"
  ).exec(extension);
  expect(match).not.toBeNull();
  const [, repository = "", digest = ""] = match ?? [];
  const token = await ghcrToken(repository);
  const get = (path: string, accept?: string): Promise<Response> =>
    fetch(`https://ghcr.io/v2/${repository}/${path}`, {
      headers: {
        ...(accept === undefined ? {} : { Accept: accept }),
        Authorization: `Bearer ${token}`
      },
      signal: AbortSignal.timeout(15_000)
    });
  const response = await get(
    `manifests/${digest}`,
    "application/vnd.oci.image.manifest.v1+json"
  );
  expect(response.status).toBe(200);
  return { manifest: (await response.json()) as BicepTypesManifest, get };
}

// One file from an uncompressed ustar archive.
function tarEntry(archive: Buffer, name: string): Buffer | undefined {
  for (let offset = 0; offset + 512 <= archive.length;) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) return undefined;
    const entry = header
      .subarray(0, 100)
      .toString("utf8")
      .replace(/\0.*$/su, "");
    const size = Number.parseInt(
      header.subarray(124, 136).toString("utf8").replace(/\0.*$/su, "").trim(),
      8
    );
    const start = offset + 512;
    if (entry === name) return archive.subarray(start, start + size);
    offset = start + Math.ceil(size / 512) * 512;
  }
  return undefined;
}

describe.skipIf(!LIVE)("the AWS Bicep types (live)", () => {
  it.each([
    ["Radius", "bicep-types-radius", AWS_RADIUS_TYPES],
    ["AWS", "bicep-types-aws", AWS_BICEP_TYPES]
  ])(
    "pins the %s edge extension published from the pinned commit",
    async (_, name, pin) => {
      const { manifest } = await pinnedManifest(name, pin.extension);
      expect(manifest.annotations?.["org.opencontainers.image.revision"]).toBe(
        pin.commit
      );
    },
    30_000
  );

  // Types that bicep-types-aws:0.63 lacks and AWS Recipes need, so a repin to
  // an older build fails here rather than with BCP029 during modeling.
  it("pins an AWS extension that has the AWS types newer than v0.63", async () => {
    const { manifest, get } = await pinnedManifest(
      "bicep-types-aws",
      AWS_BICEP_TYPES.extension
    );
    expect(manifest.layers).toHaveLength(1);
    const response = await get(`blobs/${manifest.layers?.[0]?.digest ?? ""}`);
    expect(response.status).toBe(200);
    const index = tarEntry(
      gunzipSync(Buffer.from(await response.arrayBuffer())),
      "index.json"
    );
    expect(index).toBeDefined();
    const { resources } = JSON.parse(String(index)) as {
      resources: Record<string, unknown>;
    };
    expect(
      [
        "AWS.Redshift/CustomDomainAssociation@default",
        "AWS.RedshiftServerless/ScheduledAction@default",
        "AWS.SageMaker/HubContentReference@default",
        "AWS.SNS/PlatformApplication@default"
      ].filter((type) => resources[type] === undefined)
    ).toEqual([]);
  }, 60_000);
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
