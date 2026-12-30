import { describe, expect, it } from "vitest";
import {
  parsePluginCloud,
  pluginCloudFieldSecret,
  pluginCloudOf,
  pluginCloudSettings
} from "./plugin-cloud.js";

const COMMIT = "b".repeat(40);
const IMAGE = `ghcr.io/fabrikam/plugin-fabrikam@sha256:${"a".repeat(64)}`;

// What the plugin of a cloud with an API key describes.
const FABRIKAM = {
  image: IMAGE,
  name: "fabrikam",
  displayName: "Fabrikam",
  namespace: "Fabrikam",
  scope: ["projects", "regions"],
  credentials: [
    {
      kind: "apiKey",
      auth: "apiKey",
      apiKey: { header: "X-Fabrikam-Key" },
      description: "An API key.",
      fields: ["key"]
    }
  ],
  types: ["Fabrikam.Storage/Bucket"],
  recipePack: {
    repository: "https://github.com/fabrikam/recipes",
    path: "packs/fabrikam.bicep",
    commit: COMMIT
  }
};

describe("parsePluginCloud", () => {
  it("turns the scope and the sign-in fields into form fields", () => {
    expect(parsePluginCloud(FABRIKAM)).toEqual({
      ok: true,
      cloud: {
        name: "fabrikam",
        displayName: "Fabrikam",
        image: IMAGE,
        scope: [
          {
            name: "projects",
            label: "Project",
            jsonDocument: false,
            secret: false
          },
          {
            name: "regions",
            label: "Region",
            jsonDocument: false,
            secret: false
          }
        ],
        signIns: [
          {
            kind: "apiKey",
            label: "API key",
            description: "An API key.",
            fields: [
              { name: "key", label: "Key", jsonDocument: false, secret: true }
            ]
          }
        ],
        recipePack: {
          repository: "fabrikam/recipes",
          path: "packs/fabrikam.bicep",
          commit: COMMIT
        }
      }
    });
  });

  // The credentials of the GCP plugin's cloud.yaml, and one that names its key
  // field.
  it("knows which field holds a service account key's JSON", () => {
    const result = parsePluginCloud({
      ...FABRIKAM,
      displayName: "",
      credentials: [
        { kind: "serviceAccountKey", auth: "jwtBearer", fields: ["key"] },
        { kind: "accessToken", auth: "staticToken", fields: ["token"] },
        {
          kind: "keyFile",
          auth: "jwtBearer",
          jwtBearer: { keyField: "secretFile" },
          fields: ["user", "secretFile"]
        }
      ]
    });
    expect(result).toMatchObject({
      ok: true,
      cloud: {
        displayName: "FABRIKAM",
        signIns: [
          { label: "Service account key", fields: [{ jsonDocument: true }] },
          { description: "", fields: [{ jsonDocument: false }] },
          {
            fields: [
              { jsonDocument: false },
              { label: "Secret file", jsonDocument: true }
            ]
          }
        ]
      }
    });
  });

  it("takes the plugin's label for a way to sign in", () => {
    const result = parsePluginCloud({
      ...FABRIKAM,
      credentials: [
        { kind: "apiKeyAndQueues", label: "API key", fields: ["k"] }
      ]
    });
    expect(result.ok && result.cloud.signIns[0].label).toBe("API key");
  });

  // What `rad cloud install` writes for a credential with several fields.
  it("takes the plugin's labels and secret fields, and hides every field without them", () => {
    const fields = ["access_key", "secret_key", "userId"];
    const parse = (extra: Record<string, unknown>) => {
      const result = parsePluginCloud({
        ...FABRIKAM,
        credentials: [{ kind: "apiKey", fields, ...extra }]
      });
      if (!result.ok) throw new Error(result.error);
      return result.cloud.signIns[0].fields.map((field) => [
        field.label,
        field.secret
      ]);
    };
    expect(
      parse({
        labels: { access_key: "Access key ID", secret_key: 7 },
        secret: ["secret_key"]
      })
    ).toEqual([
      ["Access key ID", false],
      ["Secret key", true],
      ["User ID", false]
    ]);
    for (const secret of [undefined, "secret_key"])
      expect(parse({ secret })).toEqual([
        ["Access key", true],
        ["Secret key", true],
        ["User ID", true]
      ]);
  });

  it.each([
    ["a list", [], "it isn't a list of settings"],
    ["no name", { ...FABRIKAM, name: undefined }, "`name` must be"],
    [
      "a name that isn't safe in an ID",
      { ...FABRIKAM, name: 'x"><script>' },
      "`name` must be"
    ],
    [
      "a built-in cloud",
      { ...FABRIKAM, name: "gcp" },
      "the Canvas has Google Cloud built in"
    ],
    [
      "a name Radius uses",
      { ...FABRIKAM, name: "kubernetes" },
      "Radius uses the name kubernetes"
    ],
    [
      "an image by tag",
      { ...FABRIKAM, image: "ghcr.io/fabrikam/plugin-fabrikam:1.0.0" },
      "`image` must name the plugin's image by digest"
    ],
    ["no scope", { ...FABRIKAM, scope: [] }, "`scope` must list"],
    [
      "a scope segment that isn't a name",
      { ...FABRIKAM, scope: ["projects", "a b"] },
      "`scope` must list"
    ],
    ["no credentials", { ...FABRIKAM, credentials: [] }, "`credentials` must"],
    [
      "credentials that aren't a list",
      { ...FABRIKAM, credentials: "apiKey" },
      "`credentials` must"
    ],
    [
      "a credential that isn't settings",
      { ...FABRIKAM, credentials: ["apiKey"] },
      "needs a kind"
    ],
    [
      "a credential with no kind",
      { ...FABRIKAM, credentials: [{ fields: ["key"] }] },
      "needs a kind"
    ],
    [
      "a credential with no fields",
      { ...FABRIKAM, credentials: [{ kind: "apiKey" }] },
      "the credential apiKey needs a list of fields"
    ],
    [
      "two fields with one secret name",
      {
        ...FABRIKAM,
        credentials: [{ kind: "apiKey", fields: ["user_id", "user-id"] }]
      },
      "would be saved as the same secret"
    ],
    ["no recipe pack", { ...FABRIKAM, recipePack: undefined }, "`recipePack`"],
    ...[
      { repository: "https://example.com/fabrikam/recipes" },
      { path: "../packs/fabrikam.bicep" },
      { path: "packs/fabrikam.json" },
      { commit: "main" }
    ].map(
      (change) =>
        [
          `a recipe pack with ${JSON.stringify(change)}`,
          { ...FABRIKAM, recipePack: { ...FABRIKAM.recipePack, ...change } },
          "`recipePack` must name"
        ] as const
    )
  ])("refuses %s", (_case, value, error) => {
    const result = parsePluginCloud(value);
    expect(result).toMatchObject({ ok: false });
    expect(!result.ok && result.error).toContain(error);
  });
});

describe("pluginCloudOf", () => {
  it.each([
    [{ RADIUS_CLOUD: "fabrikam" }, "fabrikam"],
    [{}, ""],
    [{ RADIUS_CLOUD: "" }, ""],
    [{ RADIUS_CLOUD: "../secrets" }, ""],
    // A built-in cloud has a marker of its own, so this can't stand in for it.
    [{ RADIUS_CLOUD: "azure" }, ""]
  ])("reads %j as %j", (variables, cloud) => {
    expect(pluginCloudOf(variables)).toBe(cloud);
  });
});

describe("pluginCloudFieldSecret", () => {
  it("names the GitHub secret of a field", () => {
    expect(pluginCloudFieldSecret("secret_key")).toBe(
      "RADIUS_CLOUD_FIELD_SECRET_KEY"
    );
    expect(pluginCloudFieldSecret("user-id")).toBe(
      "RADIUS_CLOUD_FIELD_USER_ID"
    );
  });
});

describe("pluginCloudSettings", () => {
  const parsed = parsePluginCloud(FABRIKAM);
  if (!parsed.ok) throw new Error(parsed.error);
  const { cloud } = parsed;

  it("turns what a person entered into what the workflows read", () => {
    expect(
      pluginCloudSettings(cloud, {
        scope: { regions: "region-1", projects: " demo ", other: "ignored" },
        credential: "apiKey"
      })
    ).toEqual({
      ok: true,
      settings: {
        image: IMAGE,
        scope: "projects/demo/regions/region-1",
        credential: "apiKey",
        fields: ["key"],
        recipePack: `fabrikam/recipes//packs/fabrikam.bicep@${COMMIT}`
      }
    });
  });

  it.each([
    ["a missing value", { projects: "demo" }, "apiKey", "Region must have"],
    [
      "a value that would change the path",
      { projects: "demo/regions/other", regions: "region-1" },
      "apiKey",
      "Project must have"
    ],
    [
      "a sign-in the cloud doesn't have",
      { projects: "demo", regions: "region-1" },
      "password",
      "Choose how to sign in to Fabrikam."
    ]
  ])("refuses %s", (_case, scope, credential, error) => {
    const result = pluginCloudSettings(cloud, { scope, credential });
    expect(!result.ok && result.error).toContain(error);
  });
});
