// The Stage 2 checks that plan.mjs runs: the values that each provider
// limits, the Recipe of each resource type, and a comparison with the model
// that the run started from, which lets only the limited values change.

import fs from "node:fs";
import path from "node:path";

import {
  changedSinceBegin,
  compile,
  compileProblems,
  declarationChanges,
  resourcesOf,
  templateValue,
  typeOf
} from "./bicep.mjs";
import { decodeText, parseBicepConfig } from "./common.mjs";

/** The values that each provider limits. RECIPE_PACKS in common.mjs lists its Recipe packs. */
export const PROVIDERS = {
  azure: {
    rules: {
      "Radius.Data/postgreSqlDatabases": {
        property: "database",
        rule: "1 to 63 characters: an ASCII letter or underscore, then letters, digits, hyphens, or underscores. Not postgres, azure_maintenance, azure_sys, template0, or template1, which already exist on the server, so the Recipe cannot create them.",
        ok: (v) =>
          /^[A-Za-z_][A-Za-z0-9_-]{0,62}$/.test(v) &&
          ![
            "postgres",
            "azure_maintenance",
            "azure_sys",
            "template0",
            "template1"
          ].includes(v)
      },
      "Radius.Data/mySqlDatabases": {
        property: "database",
        rule: "Not information_schema, mysql, performance_schema, or sys, in any case. Azure creates these schemas on every server.",
        ok: (v) =>
          ![
            "information_schema",
            "mysql",
            "performance_schema",
            "sys"
          ].includes(v.toLowerCase())
      },
      "Radius.Data/sqlServerDatabases": {
        property: "database",
        rule: "1 to 128 characters, none of <>*%&:\\/? or control characters, no period or space at the end, and not master or tempdb in any case.",
        ok: (v) =>
          v.length <= 128 &&
          !/[<>*%&:\\/?]/.test(v) &&
          ![...v].some((c) => c.charCodeAt(0) < 32) &&
          !/[. ]$/.test(v) &&
          !["master", "tempdb"].includes(v.toLowerCase())
      },
      "Radius.Data/mongoDatabases": {
        property: "database",
        rule: "1 to 42 letters, digits, underscores, periods, parentheses, or hyphens.",
        ok: (v) => /^[A-Za-z0-9_.()-]{1,42}$/.test(v)
      },
      "Radius.Storage/objectStorage": {
        property: "containerName",
        rule: "3 to 63 lowercase letters, digits, or hyphens. It starts and ends with a letter or digit, and has no two hyphens in a row.",
        ok: (v) => /^[a-z0-9](?:[a-z0-9]|-(?!-)){1,61}[a-z0-9]$/.test(v)
      },
      "Radius.Messaging/kafka": {
        property: "topic",
        rule: "1 to 249 letters, digits, periods, underscores, or hyphens. It starts and ends with a letter or digit.",
        ok: (v) =>
          v.length <= 249 &&
          /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(v)
      },
      "Radius.AI/models": {
        property: "model",
        rule: "gpt-5, gpt-5-mini, or gpt-5-nano: the models that the Recipe's fixed model version, 2025-08-07, supports.",
        ok: (v) => ["gpt-5", "gpt-5-mini", "gpt-5-nano"].includes(v)
      }
    }
  }
};

const OWNER = "Stage 2 changes only the values that the provider limits.";

/**
 * The Recipe source of each type in the run's custom Recipe pack,
 * custom-recipe-pack.bicep, the problems in that file and in each authored
 * Recipe, `<name>-recipe.bicep`, the authored Recipes, and the files.
 */
export function customRecipes(bicep, dir) {
  const sources = new Map();
  const problems = [];
  const authored = fs
    .readdirSync(dir)
    .filter((name) => /^[A-Za-z0-9-]+-recipe\.bicep$/.test(name))
    .sort();
  const files = [
    ...(fs.existsSync(path.join(dir, "custom-recipe-pack.bicep")) ?
      ["custom-recipe-pack.bicep"]
    : []),
    ...authored
  ];

  for (const name of files) {
    const file = path.join(dir, name);
    const { template, diagnostics } = compile(bicep, file);

    problems.push(
      ...compileProblems(diagnostics, file, { credentials: true }).map(
        (problem) => `${name} ${problem}`
      )
    );

    for (const [, resource] of resourcesOf(template))
      if (typeOf(resource) === "Radius.Core/recipePacks")
        for (const [type, recipe] of Object.entries(
          resource.properties?.properties?.recipes ?? {}
        ))
          sources.set(type, String(recipe?.source ?? ""));
  }

  return { sources, problems, authored, files };
}

/** Whether a Recipe source names one version: a tag, a digest, or a git commit. */
export function isPinned(source) {
  return /(?::(?!latest$)[\w.-]+|@sha256:[0-9a-f]{64}|[?&]ref=[0-9a-f]{40})$/.test(
    source
  );
}

/** `value` with the keys of each object in sorted order, as JSON. */
function canonical(value) {
  const sort = (item) =>
    Array.isArray(item) ? item.map(sort)
    : item && typeof item === "object" ?
      Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, sort(item[key])])
      )
    : item;

  return JSON.stringify(sort(value));
}

/** A resource without the value that `rules` limits, as stable JSON. */
function comparable(resource, rules) {
  const copy = structuredClone(resource);
  const rule = rules[typeOf(copy)];

  if (rule && copy.properties?.properties)
    delete copy.properties.properties[rule.property];

  return canonical(copy);
}

/**
 * The problems with the changes from the start model `before` to `after`:
 * Stage 2 adds and removes no resources, and changes only the values that
 * `rules` limits, and the variables and parameter defaults that those values
 * read directly.
 */
export function planChanges(before, after, rules, provider) {
  const problems = [];
  const [was, now] = [before.resources ?? {}, after.resources ?? {}];
  const limited = [];

  for (const symbol of new Set([...Object.keys(was), ...Object.keys(now)]))
    if (!was[symbol])
      problems.push(
        `${symbol} was added. Fix: remove it. Stage 2 adds no resources.`
      );
    else if (!now[symbol])
      problems.push(
        `${symbol} was removed. Fix: restore it. Stage 2 removes no resources.`
      );
    else if (comparable(was[symbol], rules) !== comparable(now[symbol], rules))
      problems.push(
        `${symbol} changed in more than the value that ${provider} limits. Fix: restore everything else from the start model.`
      );

  for (const resource of Object.values(was)) {
    const rule = rules[typeOf(resource)];

    if (rule) limited.push(resource.properties?.properties?.[rule.property]);
  }
  // The variables and parameters that a limited value reads can change with it.
  const free = new Set(
    limited.flatMap((value) =>
      [...String(value).matchAll(/\b(variables|parameters)\('([^']+)'\)/g)].map(
        ([, kind, name]) => `${kind}:${name}`
      )
    )
  );
  const names = (kind, declarations) =>
    new Set(
      Object.keys(declarations ?? {}).filter(
        (name) => !free.has(`${kind}:${name}`)
      )
    );

  problems.push(
    ...declarationChanges(
      before,
      after,
      {
        variables: names("variables", before.variables),
        parameters: names("parameters", before.parameters)
      },
      OWNER
    )
  );

  return problems;
}

/**
 * A parsed bicepconfig.json without the settings that ensureBicepConfig owns:
 * the radius pin, and the experimental features that it turns on. Its text
 * when it does not parse.
 */
function configWithoutPin(file) {
  const text = decodeText(fs.readFileSync(file));
  const { config } = parseBicepConfig(text);

  for (const [section, keys] of [
    ["extensions", ["radius"]],
    ["experimentalFeaturesEnabled", ["extensibility", "ociEnabled"]]
  ]) {
    if (!config?.[section] || typeof config[section] !== "object") continue;

    for (const key of keys) delete config[section][key];

    if (Object.keys(config[section]).length === 0) delete config[section];
  }

  return config ?? text;
}

// The file that ensureBicepConfig writes when a model has none, without the
// settings that it owns.
const DEFAULT_CONFIG = {};

/**
 * The problems with the run's published files other than the model: Stage 2
 * changes no custom type schema, and no setting in bicepconfig.json other
 * than the radius pin and the experimental features that the scripts turn on.
 */
export function configChanges(dir) {
  const problems = [];

  if (changedSinceBegin(dir, "custom-types.yaml"))
    problems.push(
      `custom-types.yaml differs from the one that the run started with. Fix: restore it; Stage 1 owns custom resource type schemas, and ${OWNER.toLowerCase()}`
    );
  const published = path.join(path.dirname(dir), "bicepconfig.json");

  // A published file that changed during the run stops the publish anyway.
  if (
    !changedSinceBegin(
      dir,
      "bicepconfig.json",
      path.join("..", "bicepconfig.json")
    )
  ) {
    const before =
      fs.existsSync(published) ? configWithoutPin(published) : DEFAULT_CONFIG;
    const after = configWithoutPin(path.join(dir, "bicepconfig.json"));

    if (canonical(before) !== canonical(after))
      problems.push(
        `bicepconfig.json changed in more than the radius extension pin. Fix: restore it. ${OWNER}`
      );
  }

  return problems;
}

/**
 * The value that `rule` limits on a resource, and how it meets the rule:
 * `unset`, `expression` when the template does not fix it, `ok`, or `broken`.
 */
export function limitedValue(template, resource, rule) {
  const raw = resource.properties?.properties?.[rule.property];
  const value = templateValue(template, raw);

  return {
    value,
    status:
      raw === undefined ? "unset"
      : value === undefined ? "expression"
      : rule.ok(value) ? "ok"
      : "broken"
  };
}

/**
 * The plan of a compiled model: a line for each resource with its Recipe and
 * its limited value, and the problems. `recipeTypes` is the set of types that
 * the provider's pack has a Recipe for, or undefined when the pack could not
 * be read, and `custom` is the result of customRecipes.
 */
export function planResources(
  template,
  { provider, pack, recipeTypes, custom }
) {
  const lines = [];
  const problems = [];
  const { rules } = PROVIDERS[provider];

  for (const [symbol, resource] of resourcesOf(template)) {
    const type = typeOf(resource);

    if (type === "Radius.Core/applications") continue;
    const source = custom.sources.get(type);
    const recipe =
      source ? `custom Recipe ${source}`
      : !recipeTypes ? ""
      : recipeTypes.has(type) ? "Recipe found"
      : "NO RECIPE";

    if (source && !isPinned(source))
      problems.push(
        `${symbol}: the custom Recipe source '${source}' names no fixed version. Fix: pin a version tag or digest, never latest.`
      );

    if (recipe === "NO RECIPE")
      problems.push(
        type.startsWith("Radius.Resources/") ?
          `${symbol}: the custom type ${type} has no Recipe. Fix: add one to custom-recipe-pack.bicep in the staging directory, as references/custom-recipes.md shows.`
        : `${symbol}: the ${pack.name} pack has no Recipe for ${type}. Fix: tell the user; the Environment needs a Recipe for it.`
      );
    const rule = rules[type];
    const limit = rule && limitedValue(template, resource, rule);
    const property = rule?.property;
    const value =
      !limit ? ""
      : limit.status === "unset" ?
        `${property} unset: the Recipe default applies`
      : limit.status === "expression" ?
        `${property} is an expression that the check cannot read`
      : limit.status === "ok" ? `${property} '${limit.value}' meets the rule`
      : `${property} '${limit.value}' BREAKS THE RULE`;

    if (limit?.status === "expression")
      problems.push(
        `${symbol}: ${property} is an expression that the check cannot read, so the ${provider} rule was not checked. Fix: set it to a literal, or to a variable or parameter default with a literal value.`
      );

    if (limit?.status === "broken")
      problems.push(
        `${symbol}: ${property} '${limit.value}' breaks the ${provider} rule: ${rule.rule} Fix: if a setting in the source can change it, change it here; if code or the image fixes it, keep it and tell the user.`
      );
    lines.push(
      `  ${type} ${resource.properties?.name ?? symbol}: ${[recipe, value].filter(Boolean).join("; ")}`
    );
  }

  return { lines, problems };
}

/** The Next: line of a plan that passes. `authored` lists the Recipes that the user must publish first. */
export function planNext({ command, published, authored }) {
  if (authored.length > 0)
    return `Next: the plan passes${published ? " and is published" : ""}, but the app cannot deploy until ${authored.join(", ")} ${authored.length > 1 ? "are" : "is"} in a registry. Ask the user, then publish each authored Recipe as references/custom-recipes.md describes, before you tell the user that the plan is ready.`;

  return command === "begin" ?
      "Next: no change is needed, and the plan is published. Tell the user that the model is ready for the provider."
    : `Next: the plan passes${published ? " and is published" : ""}. Tell the user what changed and why.`;
}
