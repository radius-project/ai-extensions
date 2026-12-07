// Prints the Recipe that the provider's Recipe pack registers for each named
// resource type, for the Radius release that rad reports: the module that it
// deploys, the parameters it passes, and how the module's outputs map to the
// type's read-only properties and secrets.
//
// Usage: node recipe.mjs [--provider azure] Radius.Data/redisCaches [...]

import { parseArgs } from "node:util";

import { RECIPE_PACKS, readRecipePack, recipeEntry } from "./common.mjs";

async function main() {
  const { values, positionals } = parseArgs({
    options: { provider: { type: "string", default: "azure" } },
    allowPositionals: true
  });

  if (
    !Object.hasOwn(RECIPE_PACKS, values.provider) ||
    positionals.length === 0
  ) {
    console.log(
      `Usage: node recipe.mjs [--provider ${Object.keys(RECIPE_PACKS).join("|")}] <Radius type> [...]`
    );

    return 1;
  }
  const pack = await readRecipePack(values.provider);
  let status = 0;

  for (const type of positionals) {
    const block = recipeEntry(pack.source, type.split("@")[0]);

    if (!block) status = 1;
    console.log(
      block ?
        `${block}\n`
      : `${type}: the ${pack.name} pack has no Recipe for this type.\n`
    );
  }

  return status;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(
    `recipe.mjs: ${error instanceof Error ? error.message : String(error)}`
  );
  process.exitCode = 1;
}
