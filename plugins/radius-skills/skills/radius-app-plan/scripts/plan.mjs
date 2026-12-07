// Stage 2 of Radius modeling: plans a model for a cloud provider. `begin`
// starts a staged run in .radius/ and checks the model: the provider's Recipe
// pack for the installed Radius release must have a Recipe for each resource
// type, and each value the provider limits, such as a database name, must meet
// the provider's rule. `check` checks the model in the staging directory again
// and confirms that only those values changed. Both refuse a Bicep security
// rule that is turned off. When the plan passes, the script writes the origin
// record and publishes the run into .radius/. `abort` deletes the run. Run it
// from the application's directory.
//
// Usage: node plan.mjs begin [--provider azure]
//        node plan.mjs check|abort [--provider azure] <staging-dir>
// Exit code 0 when the plan passes, 1 when it has problems.

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import {
  compile,
  compileProblems,
  moduleProblems,
  requireBicep,
  securityProblems,
  startTemplate
} from "./bicep.mjs";
import {
  abortRun,
  afterProblems,
  beginRun,
  buildCustomTypes,
  ensureBicepConfig,
  publishRun,
  readRecipePack,
  recipePackTypes,
  runDir,
  startCheck,
  stopped,
  writeOrigin
} from "./common.mjs";
import {
  PROVIDERS,
  configChanges,
  customRecipes,
  planChanges,
  planNext,
  planResources
} from "./plan-checks.mjs";

// The run that this command's `begin` created.
let started;

async function main() {
  const { values, positionals } = parseArgs({
    options: { provider: { type: "string", default: "azure" } },
    allowPositionals: true
  });
  const [command, arg] = positionals;
  const provider = PROVIDERS[values.provider];
  const usage = `Usage: node plan.mjs begin [--provider ${Object.keys(PROVIDERS).join("|")}]\n       node plan.mjs check|abort [--provider ${Object.keys(PROVIDERS).join("|")}] <staging directory that begin printed>`;

  if (!["begin", "check", "abort"].includes(command) || !provider) {
    console.log(usage);

    return 1;
  }

  if (
    command === "begin" &&
    !fs.existsSync(path.resolve(".radius", "app.bicep"))
  ) {
    console.log(
      ".radius/app.bicep does not exist.\nNext: model the app first with the Stage 1 skill, radius-app-model."
    );

    return 1;
  }
  const dir = command === "begin" ? (started = beginRun()) : runDir(arg);

  if (!dir) {
    console.log(usage);

    return 1;
  }

  if (command === "abort") {
    console.log(abortRun(dir));

    return 0;
  }

  if (command === "check") startCheck(dir);
  const file = path.join(dir, "app.bicep");
  const notes = [ensureBicepConfig(dir)].filter(Boolean);
  const bicep = requireBicep(dir);
  const problems = [buildCustomTypes(dir, bicep, notes)].filter(Boolean);
  const custom = customRecipes(bicep, dir);

  problems.push(...securityProblems(dir, ["app.bicep", ...custom.files]));
  const { template, diagnostics } = compile(bicep, file);
  const modules = moduleProblems(template);

  problems.push(
    ...compileProblems(diagnostics, file, { credentials: true }),
    ...modules
  );

  if (command === "check") {
    problems.push(...configChanges(dir));

    if (template && modules.length === 0) {
      // Stage 2 changes only provider-limited values. Compare everything else.
      const start = startTemplate(bicep, dir);

      problems.push(
        ...(start.problem ?
          [start.problem]
        : planChanges(
            start.template,
            template,
            provider.rules,
            values.provider
          ))
      );
    }
  }
  problems.push(...custom.problems);
  let pack;
  let recipeTypes;

  try {
    pack = await readRecipePack(values.provider);
    recipeTypes = recipePackTypes(pack.source);
  } catch (error) {
    problems.push(`Recipes were not checked. ${error.message}`);
  }
  const plan = planResources(template, {
    provider: values.provider,
    pack,
    recipeTypes,
    custom
  });

  problems.push(...plan.problems);
  console.log(
    `Plan for ${values.provider} (${pack ? `${pack.name} Recipe pack` : "no Recipe pack"}):`
  );

  for (const line of plan.lines) console.log(line);
  let published = false;

  if (problems.length === 0) {
    notes.push(
      writeOrigin(file, {
        stage: "plan",
        provider: values.provider,
        start: fs.readFileSync(path.join(dir, "start.bicep"), "utf8")
      })
    );
    const result = publishRun(dir);

    if (!result.ok) problems.push(result.message);
    else notes.push(result.message);
    published = result.published;
  }

  if (custom.authored.length > 0)
    notes.push(
      `${custom.authored.join(", ")} must be published to the source that custom-recipe-pack.bicep names before the app deploys. See references/custom-recipes.md.`
    );

  for (const note of notes) console.log(`Note: ${note}`);

  if (problems.length === 0) {
    console.log(
      `Problems: none\n${planNext({ command, published, authored: custom.authored })}`
    );

    return 0;
  }
  console.log(
    `Problems:\n${problems.map((p, i) => `  ${i + 1}. ${p}`).join("\n")}`
  );

  const ending = afterProblems(dir, problems, {
    check: command === "check",
    fix: `fix each problem that a setting in the source allows in ${file}, run \`plan.mjs check ${dir}\`, and report the rest`,
    abort: `plan.mjs abort ${dir}`
  });

  if (ending) console.log(ending);

  return 1;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.log(stopped(error, started));
  process.exitCode = 1;
}
