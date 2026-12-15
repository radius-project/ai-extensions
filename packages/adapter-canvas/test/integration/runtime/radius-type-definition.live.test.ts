// Opt-in compatibility test for the latest stable Radius release. The
// synthetic radius-type-definition fixture keeps pull-request tests hermetic,
// but it cannot reveal an upstream change to the generated index or type-file
// shapes. This test asks a real rad binary for its exact source commit and then
// exercises the resolver against the generated definitions at that commit.
//
// The live-upstream workflow enables this test only on scheduled and manual
// runs. It intentionally does not run in the default pull-request suite because
// it downloads a released CLI and definitions from public GitHub endpoints.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const LIVE = process.env.RUN_LIVE_RADIUS_TYPE_DEFINITION_TESTS === "1";
const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../.."
);
const script = path.join(
  root,
  "extensions",
  "radius",
  "skills",
  "radius-app-bicep",
  "scripts",
  "show-radius-type.mjs"
);
const resolver = await import(pathToFileURL(script).href);
const representativeTypes = [
  "Radius.Core/applications",
  "Radius.Compute/containers",
  "Radius.Data/redisCaches",
  "Radius.AI/models"
] as const;
// The username rules in the radius-app-model and radius-app-complete skills
// depend on these upstream contract facts.
// The RabbitMQ check asserts the flags behind its username description,
// "exposed as a read-only connection value": readable and not sensitive.
const GUIDANCE = "The modeling skills' username rules";
const usernameTypes = [
  "Radius.Messaging/rabbitMQ",
  "Radius.Data/mySqlDatabases",
  "Radius.Data/postgreSqlDatabases",
  "Radius.Data/sqlServerDatabases"
] as const;
const adminLoginTypes = new Set<string>([
  "Radius.Data/mySqlDatabases",
  "Radius.Data/postgreSqlDatabases",
  "Radius.Data/sqlServerDatabases"
]);
const ADMIN_LOGIN_MAPPING =
  /^\s*administratorLogin:\s*'\{\{context\.resource\.properties\.username\}\}'\s*(?:\/\/.*)?$/mu;
const CONTEXT_PROPERTIES = "[parameters('context').resource.properties]";

interface ResolvedResource {
  type: string;
  schema: {
    properties?: {
      properties?: { properties?: Record<string, Record<string, unknown>> };
    };
  };
  recipe?: {
    status?: string;
    definition?: unknown;
    implementation?: { status?: string; template?: unknown };
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// A Recipe that owns the mapping passes the resource's username to an
// administratorLogin parameter, either straight from the Recipe context or
// through a variable that holds the context's resource properties.
function templateMapsAdminLogin(template: unknown): boolean {
  if (!isRecord(template)) return false;
  const variables = isRecord(template.variables) ? template.variables : {};
  const usernames = new Set([
    "[parameters('context').resource.properties.username]",
    ...Object.entries(variables)
      .filter(([, value]) => value === CONTEXT_PROPERTIES)
      .map(([name]) => `[variables('${name}').username]`)
  ]);
  const visit = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(visit);
    if (!isRecord(value)) return false;
    const login = value.administratorLogin;
    if (
      isRecord(login) &&
      typeof login.value === "string" &&
      usernames.has(login.value)
    ) {
      return true;
    }
    return Object.values(value).some(visit);
  };
  return visit(template.resources);
}

describe.skipIf(!LIVE)("live generated Radius definition compatibility", () => {
  it("resolves representative definitions from the managed Radius release", async () => {
    const cacheRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "radius-type-live-")
    );
    try {
      const contract = await resolver.resolveRadiusTypes(
        [...representativeTypes],
        {
          cacheRoot,
          processTimeoutMs: 30_000,
          fetchTimeoutMs: 30_000
        }
      );

      expect(contract.extension).toMatch(
        /^br:(?:biceptypes\.azurecr\.io\/radius|ghcr\.io\/radius-project\/bicep-types-radius):/u
      );
      expect(contract.notFound).toEqual([]);
      expect(
        contract.resources.map((resource: { type: string }) => resource.type)
      ).toEqual(representativeTypes);
      const containers = contract.resources.find(
        (resource: { type: string }) =>
          resource.type === "Radius.Compute/containers"
      );
      expect(containers?.recipe).toMatchObject({
        status: "available",
        provenance: "managed-release-default",
        recipePack: "azure-aks",
        repository: "radius-project/resource-types-contrib",
        commit: expect.stringMatching(/^[0-9a-f]{40}$/u),
        path: "recipe-packs/azure-aks/azure-aks.bicep",
        definition: expect.stringContaining("'Radius.Compute/containers':")
      });
      for (const resource of contract.resources) {
        expect(resource.apiVersion).toMatch(/^\d{4}-\d{2}-\d{2}/u);
        expect(resource.schema).toMatchObject({
          type: "object",
          properties: {
            name: { type: "string" },
            properties: { type: "object" }
          },
          required: expect.arrayContaining(["name", "properties"])
        });
      }
    } finally {
      fs.rmSync(cacheRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("keeps the upstream username contract the skill guidance relies on", async () => {
    const cacheRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "radius-type-live-")
    );
    try {
      const contract = await resolver.resolveRadiusTypes([...usernameTypes], {
        cacheRoot,
        processTimeoutMs: 30_000,
        fetchTimeoutMs: 30_000
      });

      expect(contract.notFound, `${GUIDANCE} names these types`).toEqual([]);
      const resources = contract.resources as ResolvedResource[];
      expect(resources.map((resource) => resource.type)).toEqual(usernameTypes);

      for (const resource of resources) {
        const username =
          resource.schema.properties?.properties?.properties?.username;
        expect(
          username,
          `${GUIDANCE} sets username on ${resource.type}, so its schema must define it`
        ).toBeDefined();
        expect(
          username?.type,
          `${GUIDANCE} writes a string username on ${resource.type}`
        ).toBe("string");
        expect(
          username?.readOnly,
          `${GUIDANCE} sets username on ${resource.type}, so it must stay writable`
        ).not.toBe(true);

        if (resource.type === "Radius.Messaging/rabbitMQ") {
          expect(
            username?.writeOnly,
            `${GUIDANCE} binds consumers to rabbitMQ.properties.username, so it must stay readable`
          ).not.toBe(true);
          expect(
            username?.sensitive,
            `${GUIDANCE} passes rabbitMQ.properties.username through plain env.value, so it must not be sensitive`
          ).not.toBe(true);
        }

        if (adminLoginTypes.has(resource.type)) {
          const reason = `${GUIDANCE} keeps the existing username on refresh because the Azure pack or its Recipe maps it to administratorLogin for ${resource.type}`;
          expect(resource.recipe?.status, reason).toBe("available");
          // The pack registration can map the username itself, or leave the
          // mapping to the Recipe, as the azure-aks-recipes PostgreSQL Recipe does.
          const definition = resource.recipe?.definition;
          if (
            typeof definition !== "string" ||
            !ADMIN_LOGIN_MAPPING.test(definition)
          ) {
            expect(resource.recipe?.implementation?.status, reason).toBe(
              "available"
            );
            expect(
              templateMapsAdminLogin(resource.recipe?.implementation?.template),
              reason
            ).toBe(true);
          }
        }
      }
    } finally {
      fs.rmSync(cacheRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("keeps the AWS reserved words the same as the AWS Recipes at the deploy's pin", async () => {
    const { AWS_EKS_RECIPE_PACK, RECIPE_PACK_REPO } = await import(
      pathToFileURL(
        path.join(root, "packages/core/src/modeling/recipe-pack.ts")
      ).href
    );
    const { AWS_RESERVED_WORDS } = await import(
      pathToFileURL(
        path.join(
          root,
          "extensions/radius/skills/radius-app-bicep/scripts/provider-value-rules.mjs"
        )
      ).href
    );
    const recipeFiles: Record<string, string> = {
      mySqlDatabases: "aws-rds-mysql.bicep",
      postgreSqlDatabases: "aws-rds-postgresql.bicep",
      sqlServerDatabases: "aws-rds-sqlserver.bicep"
    };

    for (const [type, lists] of Object.entries(
      AWS_RESERVED_WORDS as Record<string, Record<string, Set<string>>>
    )) {
      const url = `https://raw.githubusercontent.com/${RECIPE_PACK_REPO}/${AWS_EKS_RECIPE_PACK.ref}/Data/${type}/recipes/aws/bicep/${recipeFiles[type]}`;
      const response = await fetch(url, {
        signal: AbortSignal.timeout(30_000)
      });
      expect(response.status, url).toBe(200);
      const recipe = await response.text();

      for (const [variable, words] of Object.entries(lists)) {
        // A word list is a ''' string that the Recipe splits on spaces, and a
        // short list is an array of quoted words.
        const block = new RegExp(
          `^var ${variable} = (?:filter\\(split\\(replace\\(replace\\('''([^]*?)'''|\\[([^\\]]*)\\])`,
          "mu"
        ).exec(recipe);
        expect(block, `${url} has no ${variable}`).not.toBeNull();
        const upstream =
          block?.[1] !== undefined ?
            block[1].trim().split(/\s+/u)
          : [...(block?.[2] ?? "").matchAll(/'([^']*)'/gu)].map(
              (match) => match[1]
            );
        expect(
          [...words].sort(),
          `provider-value-rules.mjs copies ${variable} from ${url}`
        ).toEqual([...new Set(upstream)].sort());
      }
    }
  }, 120_000);
});
