import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkAnonymousPull,
  classifyAnonymousPullFailure,
  RecipeRequestError,
  resolveRecipeImplementation
} from "./recipe-implementation.js";

const commit = "0123456789abcdef0123456789abcdef01234567";
const source = `ghcr.io/radius-project/kube-recipes/rabbitmq:${commit}`;
const avm =
  "mcr.microsoft.com/bicep/avm/res/db-for-postgre-sql/flexible-server:0.15.2";
const packRepositories = [
  "ghcr.io/radius-project/aws-eks-recipes/mysqldatabases",
  "ghcr.io/radius-project/azure-aks-recipes/postgresqldatabases"
];
const invalidCommits = [
  undefined,
  "",
  "latest",
  "a".repeat(39),
  "a".repeat(41),
  "A".repeat(40)
];
const template = {
  $schema:
    "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
  resources: { broker: { image: "rabbitmq:4-alpine" } },
  parameters: { password: { type: "securestring" } },
  outputs: {
    result: { value: { secrets: { password: "[parameters('password')]" } } }
  }
};
const sha = (text: string) =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;
const registration = (value = source) => `      'Radius.Messaging/rabbitMQ': {
        kind: 'bicep'
        source: '${value}'
      }`;

function fixture(templateText = JSON.stringify(template)) {
  const layer = {
    mediaType: "application/vnd.ms.bicep.module.layer.v1+json",
    digest: sha(templateText),
    size: Buffer.byteLength(templateText)
  };
  const manifest = { schemaVersion: 2, layers: [layer] };
  const fetchImpl = vi.fn<typeof fetch>(async (url) => {
    const value = String(url);
    if (value.includes("/token?"))
      return Response.json({ token: "anonymous-fixture" });
    if (value.includes("/manifests/"))
      return new Response(JSON.stringify(manifest));
    if (value.endsWith(`/blobs/${layer.digest}`))
      return new Response(templateText);
    throw new Error(`Unexpected request: ${value}`);
  });
  return { fetchImpl, manifest, layer };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("resolveRecipeImplementation", () => {
  it("selects the namespace commit before fetching latest and returns both sources", async () => {
    const { fetchImpl } = fixture();
    const latest = source.replace(commit, "latest");
    const resolveKubeRecipeCommit = vi.fn(() => commit);
    expect(
      await resolveRecipeImplementation(registration(latest), {
        fetchImpl,
        resolveKubeRecipeCommit
      })
    ).toMatchObject({
      status: "available",
      source: latest,
      selectedSource: source
    });
    expect(resolveKubeRecipeCommit).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toContain(
      `https://ghcr.io/v2/radius-project/kube-recipes/rabbitmq/manifests/${commit}`
    );
    expect(
      fetchImpl.mock.calls.some(([url]) => String(url).includes("latest"))
    ).toBe(false);
  });

  it.each(packRepositories)(
    "selects the pack commit before fetching latest (%s)",
    async (repository) => {
      const { fetchImpl } = fixture();
      const resolveRecipePackCommit = vi.fn(() => commit);
      expect(
        await resolveRecipeImplementation(
          registration(`${repository}:latest`),
          {
            fetchImpl,
            resolveRecipePackCommit
          }
        )
      ).toMatchObject({
        status: "available",
        selectedSource: `${repository}:${commit}`
      });
      expect(resolveRecipePackCommit).toHaveBeenCalledOnce();
      expect(fetchImpl.mock.calls.map(([url]) => String(url))).toContain(
        `https://${repository.replace("ghcr.io/", "ghcr.io/v2/")}/manifests/${commit}`
      );
      expect(
        fetchImpl.mock.calls.some(([url]) => String(url).includes("latest"))
      ).toBe(false);
    }
  );

  it.each(
    packRepositories.flatMap((repository) =>
      invalidCommits.map((pin) => [repository, pin] as const)
    )
  )(
    "does not fetch latest when the pack commit is invalid (%s, %s)",
    async (repository, pin) => {
      const { fetchImpl } = fixture();
      expect(
        await resolveRecipeImplementation(
          registration(`${repository}:latest`),
          {
            fetchImpl,
            ...(pin === undefined ? {} : { resolveRecipePackCommit: () => pin })
          }
        )
      ).toMatchObject({
        status: "unavailable",
        message: expect.stringContaining("pack's release-pinned commit")
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  );

  it.each(invalidCommits)(
    "does not fetch latest when the namespace commit is invalid (%s)",
    async (pin) => {
      const { fetchImpl } = fixture();
      expect(
        await resolveRecipeImplementation(
          registration(source.replace(commit, "latest")),
          {
            fetchImpl,
            ...(pin === undefined ? {} : { resolveKubeRecipeCommit: () => pin })
          }
        )
      ).toMatchObject({
        status: "unavailable",
        message: expect.stringContaining("namespace's release-pinned commit")
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  );

  it("reports missing release evidence without requesting registry artifacts", async () => {
    const { fetchImpl } = fixture();
    expect(
      await resolveRecipeImplementation(
        registration(source.replace(commit, "latest")),
        {
          fetchImpl,
          resolveKubeRecipeCommit: () => {
            throw new Error(
              "Recipe release defaults have no matching namespace."
            );
          }
        }
      )
    ).toMatchObject({
      status: "unavailable",
      message: expect.stringContaining("no matching namespace")
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([avm, source, source.replace(commit, "1.2.3")])(
    "preserves explicitly versioned references (%s)",
    async (reference) => {
      const { fetchImpl } = fixture();
      const resolveKubeRecipeCommit = vi.fn(() => {
        throw new Error("Must not select a namespace pin.");
      });
      expect(
        await resolveRecipeImplementation(registration(reference), {
          fetchImpl,
          resolveKubeRecipeCommit
        })
      ).toMatchObject({
        status: "available",
        source: reference,
        selectedSource: reference
      });
      expect(resolveKubeRecipeCommit).not.toHaveBeenCalled();
      expect(fetchImpl.mock.calls.map(([url]) => String(url))).toContain(
        `https://${reference.split("/")[0]}/v2/${reference.slice(reference.indexOf("/") + 1).replace(":", "/manifests/")}`
      );
    }
  );

  it("retrieves behavior rather than treating an OCI registration as implementation evidence", async () => {
    const { fetchImpl, manifest, layer } = fixture();
    const result = await resolveRecipeImplementation(registration(), {
      fetchImpl
    });
    expect(result).toEqual({
      status: "available",
      source,
      selectedSource: source,
      resolvedSource: `${source.split(":")[0]}@${sha(JSON.stringify(manifest))}`,
      sourceIsDigest: false,
      manifestDigest: sha(JSON.stringify(manifest)),
      templateDigest: layer.digest,
      format: "arm-template",
      template
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      "https://ghcr.io/token?service=ghcr.io&scope=repository%3Aradius-project%2Fkube-recipes%2Frabbitmq%3Apull"
    );
    expect(fetchImpl.mock.calls[1]?.[1]).toMatchObject({
      headers: { authorization: "Bearer anonymous-fixture" },
      redirect: "manual"
    });
  });

  it("supports immutable sources and anonymous AVM retrieval through the default fetch", async () => {
    const { fetchImpl, manifest } = fixture();
    vi.stubGlobal("fetch", fetchImpl);
    const immutable = `${avm.split(":")[0]}@${sha(JSON.stringify(manifest))}`;
    expect(
      await resolveRecipeImplementation(registration(immutable))
    ).toMatchObject({
      status: "available",
      sourceIsDigest: true,
      source: immutable,
      resolvedSource: immutable
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0]?.[1]?.headers).not.toHaveProperty(
      "authorization"
    );
  });

  it("accepts CRLF registration text and ignores nested source and kind parameters", async () => {
    const { fetchImpl } = fixture();
    const definition = registration()
      .replace(
        "      }",
        "        parameters: {\n          source: 'ignored'\n          kind: 'terraform'\n        }\n      }"
      )
      .replaceAll("\n", "\r\n");
    expect(
      await resolveRecipeImplementation(definition, { fetchImpl })
    ).toMatchObject({
      status: "available",
      source
    });
  });

  it("does not allow an MCR blob redirect to a different registry's CDN", async () => {
    const { fetchImpl, manifest } = fixture();
    fetchImpl
      .mockResolvedValueOnce(Response.json(manifest))
      .mockResolvedValueOnce(
        new Response(null, {
          status: 307,
          headers: {
            location: "https://pkg-containers.githubusercontent.com/blob"
          }
        })
      );
    expect(
      await resolveRecipeImplementation(registration(avm), { fetchImpl })
    ).toMatchObject({ status: "unavailable" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("accepts the exact byte limit and array-form ARM resources", async () => {
    const value = JSON.stringify({ ...template, resources: [] });
    const { fetchImpl } = fixture(value);
    expect(
      await resolveRecipeImplementation(registration(avm), {
        fetchImpl,
        maxResponseBytes: Buffer.byteLength(value)
      })
    ).toMatchObject({ status: "available" });
  });

  it("follows an MCR data CDN redirect without using registry credentials", async () => {
    const { fetchImpl, manifest } = fixture();
    fetchImpl
      .mockResolvedValueOnce(Response.json(manifest))
      .mockResolvedValueOnce(
        new Response("redirect", {
          status: 307,
          headers: { location: "https://westus2.data.mcr.microsoft.com/blob" }
        })
      )
      .mockResolvedValueOnce(Response.json(template));
    expect(
      await resolveRecipeImplementation(registration(avm), { fetchImpl })
    ).toMatchObject({ status: "available" });
    expect(fetchImpl.mock.calls[2]?.[1]?.headers).not.toHaveProperty(
      "authorization"
    );
  });

  it.each([
    ["no entry", "source: 'anything'"],
    ["nonliteral kind", registration().replace("'bicep'", "kindParameter")],
    ["wrong kind", registration().replace("'bicep'", "'terraform'")],
    [
      "duplicate source",
      registration().replace(
        "        kind:",
        `        source: '${source}'\n        kind:`
      )
    ],
    [
      "nested source only",
      registration().replace("        source:", "          source:")
    ],
    ["untrusted host", registration("evil.example/recipe:latest")],
    [
      "wrong GHCR owner",
      registration("ghcr.io/example/kube-recipes/rabbitmq:latest")
    ],
    [
      "missing tag",
      registration("ghcr.io/radius-project/kube-recipes/rabbitmq")
    ],
    [
      "path traversal",
      registration("mcr.microsoft.com/bicep/avm/../secret:latest")
    ],
    [
      "empty path segment",
      registration("mcr.microsoft.com/bicep/avm/res//server:latest")
    ],
    [
      "nonsha digest",
      registration("ghcr.io/radius-project/kube-recipes/rabbitmq@sha512:abcd")
    ]
  ])("rejects %s without fetching", async (_name, definition) => {
    const { fetchImpl } = fixture();
    expect(
      await resolveRecipeImplementation(definition, { fetchImpl })
    ).toMatchObject({
      status: "unavailable",
      message: expect.stringContaining("supply the exact implementation")
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([undefined, "", 42, "unsafe\nvalue"])(
    "rejects invalid anonymous token %s",
    async (token) => {
      const { fetchImpl } = fixture();
      fetchImpl.mockResolvedValueOnce(Response.json({ token }));
      expect(
        await resolveRecipeImplementation(registration(), { fetchImpl })
      ).toMatchObject({
        status: "unavailable",
        message: expect.stringContaining("anonymous pull token")
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    { schemaVersion: 1, layers: [] },
    { schemaVersion: 2 },
    { schemaVersion: 2, layers: [null, { mediaType: "other" }] },
    {
      schemaVersion: 2,
      layers: [
        {
          mediaType: "application/vnd.ms.bicep.module.layer.v1+json",
          digest: "bad",
          size: 1
        }
      ]
    }
  ])("rejects incomplete or unsupported manifests", async (manifest) => {
    const { fetchImpl } = fixture();
    fetchImpl.mockResolvedValueOnce(Response.json(manifest));
    expect(
      await resolveRecipeImplementation(registration(avm), { fetchImpl })
    ).toMatchObject({ status: "unavailable" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    "duplicate",
    "size-zero",
    "size-negative",
    "size-fraction",
    "size-missing",
    "size-large",
    "digest-missing"
  ])("rejects a %s layer descriptor", async (variation) => {
    const { fetchImpl, manifest, layer } = fixture();
    const invalid = { ...layer };
    if (variation === "duplicate") manifest.layers.push(layer);
    else if (variation === "digest-missing")
      Object.assign(invalid, { digest: undefined });
    else
      Object.assign(invalid, {
        size: {
          "size-zero": 0,
          "size-negative": -1,
          "size-fraction": 1.5,
          "size-missing": undefined,
          "size-large": 5 * 1024 * 1024 + 1
        }[variation]
      });
    manifest.layers[0] = invalid;
    expect(
      await resolveRecipeImplementation(registration(avm), { fetchImpl })
    ).toMatchObject({ status: "unavailable" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(["requested", "advertised"])(
    "verifies the %s manifest digest",
    async (variation) => {
      const { fetchImpl, manifest } = fixture();
      const wrong = `sha256:${"0".repeat(64)}`;
      fetchImpl.mockResolvedValueOnce(
        new Response(JSON.stringify(manifest), {
          headers:
            variation === "advertised" ? { "docker-content-digest": wrong } : {}
        })
      );
      const ref =
        variation === "requested" ? `${avm.split(":")[0]}@${wrong}` : avm;
      expect(
        await resolveRecipeImplementation(registration(ref), { fetchImpl })
      ).toMatchObject({
        status: "unavailable",
        message: expect.stringContaining("manifest digest")
      });
    }
  );

  it("accepts a matching advertised manifest digest", async () => {
    const { fetchImpl, manifest } = fixture();
    const text = JSON.stringify(manifest);
    fetchImpl.mockResolvedValueOnce(
      new Response(text, { headers: { "docker-content-digest": sha(text) } })
    );
    expect(
      await resolveRecipeImplementation(registration(avm), { fetchImpl })
    ).toMatchObject({ status: "available" });
  });

  it.each(["size", "digest"])("verifies the template %s", async (variation) => {
    const { fetchImpl, manifest } = fixture();
    fetchImpl
      .mockResolvedValueOnce(Response.json(manifest))
      .mockResolvedValueOnce(
        new Response(
          variation === "size" ? "{}" : (
            JSON.stringify(template).replace("4-alpine", "3-alpine")
          )
        )
      );
    expect(
      await resolveRecipeImplementation(registration(avm), { fetchImpl })
    ).toMatchObject({
      status: "unavailable",
      message: expect.stringContaining("OCI size and digest")
    });
  });

  it.each([
    "null",
    "[]",
    "{",
    "{}",
    JSON.stringify({ $schema: "wrong", resources: [] }),
    JSON.stringify({ $schema: template.$schema, resources: null })
  ])("reports malformed template %s explicitly", async (text) => {
    const { fetchImpl } = fixture(text);
    expect(
      await resolveRecipeImplementation(registration(avm), { fetchImpl })
    ).toMatchObject({ status: "unavailable" });
  });

  it.each([302, 307])(
    "follows a public GHCR blob %s redirect without forwarding credentials",
    async (status) => {
      const { fetchImpl, manifest } = fixture();
      const redirect =
        "https://pkg-containers.githubusercontent.com/blob?signature=fixture";
      fetchImpl
        .mockResolvedValueOnce(Response.json({ token: "anonymous-fixture" }))
        .mockResolvedValueOnce(Response.json(manifest))
        .mockResolvedValueOnce(
          new Response(null, { status, headers: { location: redirect } })
        )
        .mockResolvedValueOnce(Response.json(template));
      expect(
        await resolveRecipeImplementation(registration(), { fetchImpl })
      ).toMatchObject({ status: "available" });
      expect(fetchImpl.mock.calls[3]).toEqual([
        redirect,
        {
          headers: { accept: "application/vnd.ms.bicep.module.layer.v1+json" },
          redirect: "error",
          signal: expect.any(AbortSignal)
        }
      ]);
    }
  );

  it.each([
    undefined,
    "http://pkg-containers.githubusercontent.com/blob",
    "https://evil.example/blob",
    "https://pkg-containers.githubusercontent.com:444/blob",
    "https://user@pkg-containers.githubusercontent.com/blob",
    "https://:pass@pkg-containers.githubusercontent.com/blob"
  ])("rejects an unsafe blob redirect %s", async (location) => {
    const { fetchImpl, manifest } = fixture();
    fetchImpl
      .mockResolvedValueOnce(Response.json({ token: "anonymous-fixture" }))
      .mockResolvedValueOnce(Response.json(manifest))
      .mockResolvedValueOnce(
        new Response("redirect", {
          status: 307,
          headers: location ? { location } : {}
        })
      );
    expect(
      await resolveRecipeImplementation(registration(), { fetchImpl })
    ).toMatchObject({ status: "unavailable" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it.each([401, 403, 404, 429, 500, 307])(
    "reports HTTP %s without guessing or following authentication challenges",
    async (status) => {
      const { fetchImpl } = fixture();
      fetchImpl.mockResolvedValueOnce(new Response(null, { status }));
      expect(
        await resolveRecipeImplementation(registration(avm), { fetchImpl })
      ).toMatchObject({
        status: "unavailable",
        message: expect.stringContaining(`HTTP ${status}`)
      });
    }
  );

  it("rejects redirected responses even when a fetch adapter reports success", async () => {
    const { fetchImpl } = fixture();
    const response = Response.json({});
    Object.defineProperty(response, "redirected", { value: true });
    fetchImpl.mockResolvedValueOnce(response);
    expect(
      await resolveRecipeImplementation(registration(avm), { fetchImpl })
    ).toMatchObject({ status: "unavailable" });
  });

  it.each(["declared", "streamed", "no-body"])(
    "bounds %s response bodies",
    async (kind) => {
      const { fetchImpl } = fixture();
      fetchImpl.mockResolvedValueOnce(
        new Response(kind === "no-body" ? null : "x".repeat(501), {
          headers: kind === "declared" ? { "content-length": "501" } : {}
        })
      );
      expect(
        await resolveRecipeImplementation(registration(avm), {
          fetchImpl,
          maxResponseBytes: 500
        })
      ).toMatchObject({ status: "unavailable" });
    }
  );

  it("cancels a streaming response over the size limit and releases its reader", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(501));
      },
      cancel
    });
    const { fetchImpl } = fixture();
    fetchImpl.mockResolvedValueOnce(new Response(stream));
    await resolveRecipeImplementation(registration(avm), {
      fetchImpl,
      maxResponseBytes: 500
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it("bounds timed out requests and removes the timer", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new Error("request aborted"))
          );
        })
    );
    const result = resolveRecipeImplementation(registration(avm), {
      fetchImpl,
      fetchTimeoutMs: 10
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(await result).toMatchObject({
      status: "unavailable",
      message: expect.stringContaining("timeout")
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    new Error("https://cdn/?private-signature=secret"),
    "sensitive network error"
  ])("redacts unexpected transport errors", async (error) => {
    const { fetchImpl } = fixture();
    fetchImpl.mockRejectedValueOnce(error);
    const result = await resolveRecipeImplementation(registration(avm), {
      fetchImpl
    });
    expect(result).toMatchObject({ status: "unavailable" });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(JSON.stringify(result)).not.toContain("sensitive");
  });
});

describe("checkAnonymousPull", () => {
  const recipeManifest = JSON.stringify(fixture().manifest);
  const ghcrManifest = (
    status: number,
    tokenStatus = 200,
    body = recipeManifest
  ) =>
    vi.fn<typeof fetch>(async (url) =>
      String(url).includes("/token?") ?
        Response.json({ token: "anonymous-fixture" }, { status: tokenStatus })
      : new Response(body, { status })
    );

  it.each([
    [
      "<html>Sign in</html>",
      "GHCR answered an anonymous pull with malformed JSON."
    ],
    [
      recipeManifest.slice(0, -10),
      "GHCR answered an anonymous pull with malformed JSON."
    ],
    [
      "{}",
      "The anonymous pull from GHCR failed: Recipe artifact is not an OCI image manifest."
    ],
    [
      "[]",
      "The anonymous pull from GHCR failed: Recipe artifact must contain a JSON object."
    ],
    [
      JSON.stringify({ schemaVersion: 2, layers: [] }),
      "The anonymous pull from GHCR failed: Recipe manifest must identify one bounded Bicep template layer."
    ]
  ])(
    "does not call an HTTP 200 manifest body %j pullable",
    async (body, reason) => {
      expect(
        await checkAnonymousPull("ghcr.io/contoso/shop/recipes/widgets:v1", {
          fetchImpl: ghcrManifest(200, 200, body)
        })
      ).toEqual({ status: "unknown", reason });
    }
  );

  it("returns the repository name without the digest of a refused digest reference", async () => {
    expect(
      await checkAnonymousPull(
        `ghcr.io/contoso/shop/recipes/widgets@sha256:${"1".repeat(64)}`,
        { fetchImpl: ghcrManifest(401) }
      )
    ).toEqual({
      status: "denied",
      reason: "GHCR refused an anonymous pull with HTTP 401.",
      name: "contoso/shop/recipes/widgets"
    });
  });

  it("does not call a manifest pullable when its digest is not the requested one", async () => {
    expect(
      await checkAnonymousPull(
        `ghcr.io/contoso/shop/recipes/widgets@sha256:${"a".repeat(64)}`,
        { fetchImpl: ghcrManifest(200) }
      )
    ).toEqual({
      status: "unknown",
      reason:
        "The anonymous pull from GHCR failed: Recipe manifest digest does not match the requested or advertised identity."
    });
  });

  it.each([
    ["ghcr.io/contoso/shop/recipes/widgets:v1", "v1"],
    [
      `ghcr.io/contoso/shop/recipes/widgets@${sha(recipeManifest)}`,
      sha(recipeManifest)
    ]
  ])(
    "pulls the manifest of %s with an anonymous token",
    async (reference, version) => {
      const fetchImpl = ghcrManifest(200);
      expect(await checkAnonymousPull(reference, { fetchImpl })).toEqual({
        status: "pullable",
        reason: "GHCR served the manifest without credentials."
      });
      expect(
        fetchImpl.mock.calls.map(([url, init]) => [String(url), init?.headers])
      ).toEqual([
        [
          "https://ghcr.io/token?service=ghcr.io&scope=repository%3Acontoso%2Fshop%2Frecipes%2Fwidgets%3Apull",
          { accept: "application/json" }
        ],
        [
          `https://ghcr.io/v2/contoso/shop/recipes/widgets/manifests/${version}`,
          {
            accept: "application/vnd.oci.image.manifest.v1+json",
            authorization: "Bearer anonymous-fixture"
          }
        ]
      ]);
    }
  );

  it("checks a ghcr.io host written in uppercase", async () => {
    const fetchImpl = ghcrManifest(401);
    expect(
      await checkAnonymousPull("GHCR.IO/contoso/shop/recipes/widgets:v1", {
        fetchImpl
      })
    ).toEqual({
      status: "denied",
      reason: "GHCR refused an anonymous pull with HTTP 401.",
      name: "contoso/shop/recipes/widgets"
    });
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      "https://ghcr.io/token?service=ghcr.io&scope=repository%3Acontoso%2Fshop%2Frecipes%2Fwidgets%3Apull",
      "https://ghcr.io/v2/contoso/shop/recipes/widgets/manifests/v1"
    ]);
  });

  const name = "contoso/shop/recipes/widgets";
  it.each([
    [
      401,
      200,
      {
        status: "denied",
        reason: "GHCR refused an anonymous pull with HTTP 401.",
        name
      }
    ],
    [
      403,
      200,
      {
        status: "denied",
        reason: "GHCR refused an anonymous pull with HTTP 403.",
        name
      }
    ],
    [
      200,
      404,
      {
        status: "denied",
        reason: "GHCR refused an anonymous pull with HTTP 404.",
        name
      }
    ],
    [
      429,
      200,
      {
        status: "unknown",
        reason: "GHCR answered an anonymous pull with HTTP 429."
      }
    ],
    [
      200,
      503,
      {
        status: "unknown",
        reason: "GHCR answered an anonymous pull with HTTP 503."
      }
    ]
  ])(
    "classifies a token answer of HTTP %s and a manifest answer of HTTP %s",
    async (tokenStatus, manifestStatus, expected) => {
      const fetchImpl = ghcrManifest(manifestStatus, tokenStatus);
      expect(
        await checkAnonymousPull("ghcr.io/contoso/shop/recipes/widgets:v1", {
          fetchImpl
        })
      ).toEqual(expected);
      expect(fetchImpl).toHaveBeenCalledTimes(tokenStatus === 200 ? 2 : 1);
    }
  );

  it.each([
    [
      "mcr.microsoft.com/bicep/avm/res/storage/storage-account:0.9.0",
      "mcr.microsoft.com"
    ],
    ["contoso.azurecr.io/recipes/widgets:v1", "contoso.azurecr.io"],
    [
      "123456789012.dkr.ecr.us-east-1.amazonaws.com/recipes/widgets:v1",
      "123456789012.dkr.ecr.us-east-1.amazonaws.com"
    ],
    ["public.ecr.aws/contoso/widgets:v1", "public.ecr.aws"],
    ["localhost:5000/recipes/widgets:v1", "localhost:5000"]
  ])(
    "does not check %s, which is not on ghcr.io",
    async (reference, registry) => {
      expect(await checkAnonymousPull(reference)).toEqual({
        status: "unknown",
        reason: `Only the GHCR anonymous token flow is implemented, so ${registry} was not checked.`
      });
    }
  );

  it.each([
    "contoso",
    "/contoso/shop:v1",
    "ghcr.io/contoso/shop",
    "ghcr.io/contoso/shop:",
    "ghcr.io/:v1",
    "ghcr.io/Contoso/shop:v1",
    "ghcr.io/contoso/../shop:v1",
    "ghcr.io/contoso//shop:v1",
    "ghcr.io/contoso/shop:v1?scope=push",
    `ghcr.io/contoso/shop:${"v".repeat(129)}`,
    "ghcr.io/contoso/shop@sha256:abc",
    `ghcr.io/contoso/shop:v1@sha256:${"a".repeat(64)}`
  ])(
    "does not check %s, which has no valid tag or digest",
    async (reference) => {
      expect(await checkAnonymousPull(reference)).toEqual({
        status: "unknown",
        reason: `${reference} is not an OCI reference with a tag or digest, so it was not checked.`
      });
    }
  );
});

function parseError(text: string): unknown {
  try {
    JSON.parse(text);
  } catch (error) {
    return error;
  }
  throw new Error(`${text} parsed`);
}

describe("classifyAnonymousPullFailure", () => {
  it.each([401, 403, 404])("reports HTTP %s as a refusal", (status) => {
    expect(
      classifyAnonymousPullFailure(
        new RecipeRequestError(status),
        "contoso/shop"
      )
    ).toEqual({
      status: "denied",
      reason: `GHCR refused an anonymous pull with HTTP ${status}.`,
      name: "contoso/shop"
    });
  });

  it.each([307, 400, 405, 429, 500, 502, 503])(
    "does not report HTTP %s as a refusal",
    (status) => {
      expect(
        classifyAnonymousPullFailure(
          new RecipeRequestError(status),
          "contoso/shop"
        )
      ).toEqual({
        status: "unknown",
        reason: `GHCR answered an anonymous pull with HTTP ${status}.`
      });
    }
  );

  it.each(['{"token":', "<html>rate limited</html>", ""])(
    "reports the malformed JSON body %j as unknown",
    (body) => {
      expect(
        classifyAnonymousPullFailure(parseError(body), "contoso/shop")
      ).toEqual({
        status: "unknown",
        reason: "GHCR answered an anonymous pull with malformed JSON."
      });
    }
  );

  it("reports an aborted request as a timeout", () => {
    expect(
      classifyAnonymousPullFailure(AbortSignal.abort().reason, "contoso/shop")
    ).toEqual({
      status: "unknown",
      reason: "The anonymous pull from GHCR timed out."
    });
  });

  it.each([
    "Recipe registry did not return an anonymous pull token.",
    "Recipe artifact exceeded 5242880 bytes."
  ])("repeats this module's own message: %s", (message) => {
    expect(
      classifyAnonymousPullFailure(new Error(message), "contoso/shop")
    ).toEqual({
      status: "unknown",
      reason: `The anonymous pull from GHCR failed: ${message}`
    });
  });

  it.each([
    new TypeError("fetch failed", {
      cause: new Error("getaddrinfo ENOTFOUND ghcr.io")
    }),
    new Error("https://cdn/?private-signature=secret"),
    "connection reset"
  ])("does not repeat other failures, such as %s", (error) => {
    expect(classifyAnonymousPullFailure(error, "contoso/shop")).toEqual({
      status: "unknown",
      reason:
        "The anonymous pull from GHCR failed with a network error or an unreadable response."
    });
  });
});
