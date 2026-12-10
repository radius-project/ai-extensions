import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ACCOUNT,
  databaseNames,
  MAIN,
  serviceNames
} from "../../support/aws/cleanup-scenario.js";
import { RDS_RECIPE_PREFIXES } from "./aws-cloud-cleanup.js";
import {
  RECIPE_NAMES,
  RECIPE_PREFIX,
  recipePrefix,
  type RecipeName
} from "./aws-recipe-names.js";
import {
  BROKER_PREFIX,
  BUCKET_PREFIX,
  CACHE_PREFIX,
  DOCDB_PREFIX,
  DOMAIN_PREFIX
} from "./aws-recipe-services.js";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../.."
);

describe("aws-eks recipe names", () => {
  it("takes each prefix from the pinned recipe expression", () => {
    expect(RECIPE_PREFIX).toEqual({
      mysql: "mysql-",
      postgresql: "postgresql-",
      sqlserver: "sqlserver-",
      mongo: "mongo-",
      redis: "redis-",
      search: "search-",
      rabbitmq: "rabbitmq-",
      objectstorage: "objectstorage-"
    });
    for (const name of Object.values(RECIPE_NAMES)) {
      expect(name.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(name.line).toBeGreaterThan(0);
    }
  });

  it("refuses an expression that doesn't start with a literal prefix", () => {
    const name: RecipeName = {
      path: "x.bicep",
      commit: "0".repeat(40),
      line: 7,
      expression: "'${prefix}-${uniqueString(context.resource.id)}'"
    };
    expect(() => recipePrefix(name)).toThrow(
      "The name expression at x.bicep:7 doesn't start with a literal prefix."
    );
  });

  it("is what the sweep selects", () => {
    expect([...RDS_RECIPE_PREFIXES]).toEqual([
      RECIPE_PREFIX.mysql,
      RECIPE_PREFIX.postgresql,
      RECIPE_PREFIX.sqlserver
    ]);
    expect([
      DOCDB_PREFIX,
      CACHE_PREFIX,
      DOMAIN_PREFIX,
      BROKER_PREFIX,
      BUCKET_PREFIX
    ]).toEqual([
      RECIPE_PREFIX.mongo,
      RECIPE_PREFIX.redis,
      RECIPE_PREFIX.search,
      RECIPE_PREFIX.rabbitmq,
      RECIPE_PREFIX.objectstorage
    ]);
  });

  it("is what the cleanup fixtures create", () => {
    const names = serviceNames("radtest-aws-aaaa11112222", MAIN.region);
    expect(names).toEqual({
      postgresql: expect.stringMatching(/^postgresql-[a-z0-9]{13}$/),
      sqlserver: expect.stringMatching(/^sqlserver-[a-z0-9]{13}$/),
      mongo: expect.stringMatching(/^mongo-[a-z0-9]{13}$/),
      redis: expect.stringMatching(/^redis-[a-z0-9]{13}$/),
      search: expect.stringMatching(/^search-[a-z0-9]{13}$/),
      rabbitmq: expect.stringMatching(/^rabbitmq-[a-z0-9]{13}$/),
      bucket: expect.stringMatching(
        new RegExp(`^objectstorage-[a-z0-9]{13}-${ACCOUNT}-${MAIN.region}-an$`)
      )
    });
    for (const name of databaseNames("radtest-aws-aaaa11112222"))
      expect(name.startsWith(RECIPE_PREFIX.mysql)).toBe(true);
  });

  it.each([
    "docs/eng/CLOUD_E2E_RUNBOOK.md",
    "docs/design/2026-11-aws-cloud-e2e.md"
  ])("is what %s tells an operator to look for", async (file) => {
    const text = await readFile(path.join(ROOT, file), "utf8");
    for (const prefix of Object.values(RECIPE_PREFIX))
      expect(text).toContain(`\`${prefix}*`);
    // No earlier guess at a recipe's name is left.
    expect(text).not.toMatch(/`postgres-\*`/);
  });
});
