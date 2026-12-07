// Stage 3 of Radius modeling: makes a model ready to deploy. `begin` starts a
// staged run in .radius/ and lists the problems to fix. `check` checks the
// model in the staging directory: it compiles with zero warnings, no Bicep
// security rule is turned off, no Stage 1 or Stage 2 value, connection, or
// existing username changed, each @secure() parameter goes to a property that
// its type marks sensitive, the containers' settings are wired so that they
// resolve, and build platforms, the registry secret, and provider username
// rules hold. When `check` passes, the script writes the origin record and
// publishes the run into .radius/. `abort` deletes the run. Run it from the
// application's directory.
//
// Usage: node deploy.mjs begin
//        node deploy.mjs check|abort <staging-dir>
// Exit code 0 when the command succeeds, 1 when it has problems.

import fs from "node:fs";
import path from "node:path";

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
  radiusTypesRef,
  runDir,
  startCheck,
  stopped,
  writeOrigin
} from "./common.mjs";
import {
  edges,
  imageProblems,
  secureTargetProblems,
  secureTargets,
  stageChanges,
  usernameRuleProblems,
  wiringProblems
} from "./deploy-checks.mjs";
import { loadTypes, sensitivity } from "./radius-types.mjs";

// The run that this command's `begin` created.
let started;

async function main() {
  const [command, arg] = process.argv.slice(2);
  const usage =
    "Usage: node deploy.mjs begin\n       node deploy.mjs check|abort <staging directory that begin printed>";

  if (!["begin", "check", "abort"].includes(command)) {
    console.log(usage);

    return 1;
  }

  if (
    command === "begin" &&
    !fs.existsSync(path.resolve(".radius", "app.bicep"))
  ) {
    console.log(
      ".radius/app.bicep does not exist.\nNext: model and plan the app first, with radius-app-model and radius-app-plan."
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

  problems.push(...securityProblems(dir, ["app.bicep"]));
  const { template, diagnostics } = compile(bicep, file);
  const modules = moduleProblems(template);

  problems.push(...compileProblems(diagnostics, file), ...modules);

  if (template && modules.length === 0) {
    if (command === "check") {
      const start = startTemplate(bicep, dir);

      problems.push(
        ...(start.problem ?
          [start.problem]
        : stageChanges(start.template, template))
      );
    }
    const targets = secureTargets(template);

    problems.push(
      ...wiringProblems(template),
      ...(targets.length > 0 ?
        secureTargetProblems(
          targets,
          sensitivity(await loadTypes(radiusTypesRef(dir).ref))
        )
      : []),
      ...imageProblems(template),
      ...usernameRuleProblems(template)
    );
  }
  console.log(
    `Resources: ${Object.keys(template?.resources ?? {}).length}. Connections between non-secret resources: ${edges(template).size}.`
  );
  let published = false;

  if (problems.length === 0 && command === "check") {
    notes.push(
      writeOrigin(file, {
        stage: "deploy",
        start: fs.readFileSync(path.join(dir, "start.bicep"), "utf8")
      })
    );
    const result = publishRun(dir);

    if (!result.ok) problems.push(result.message);
    else notes.push(result.message);
    published = result.published;
  }

  for (const note of notes) console.log(`Note: ${note}`);

  if (problems.length === 0 && command === "check") {
    console.log(
      `Problems: none\nNext: the model passes the Stage 3 checks${published ? " and is published in .radius/" : ""}. Reply to the user.`
    );

    return 0;
  }

  console.log(
    problems.length === 0 ?
      "Problems: none"
    : `Problems:\n${problems.map((p, i) => `  ${i + 1}. ${p}`).join("\n")}`
  );
  const ending = afterProblems(dir, problems, {
    check: command === "check",
    fix: `edit ${file}, check each setting against its parser, then run \`deploy.mjs check ${dir}\``,
    abort: `deploy.mjs abort ${dir}`
  });

  if (ending) console.log(ending);

  return problems.length === 0 ? 0 : 1;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.log(stopped(error, started));
  process.exitCode = 1;
}
