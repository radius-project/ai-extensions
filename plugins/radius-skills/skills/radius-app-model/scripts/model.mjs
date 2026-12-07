// Stage 1 of Radius modeling. `begin` starts a staged run in .radius/ and
// prints its directory. `check` checks the model in that directory: it
// compiles the model, allows only BCP035 warnings for the database
// credentials that Stage 3 adds, refuses a Bicep security rule that is turned
// off, checks each image build and source reference against the git checkout,
// and prints the resources and connections. When the model passes, it writes
// the origin record and publishes the run into .radius/. `abort` deletes the
// run. Run it from the application's directory.
//
// Usage: node model.mjs begin
//        node model.mjs check|abort <staging-dir>
// Exit code 0 when the command succeeds, 1 when it has problems.

import fs from "node:fs";
import path from "node:path";

import {
  compile,
  compileProblems,
  isCredentialWarning,
  requireBicep,
  securityProblems
} from "./bicep.mjs";
import {
  abortRun,
  afterProblems,
  beginRun,
  buildCustomTypes,
  ensureBicepConfig,
  publishRun,
  runDir,
  startCheck,
  stopped,
  writeOrigin
} from "./common.mjs";
import { checkModel, gitCheckout } from "./model-checks.mjs";

// The run that this command's `begin` created.
let started;

function main() {
  const [command, arg] = process.argv.slice(2);

  if (command === "begin") {
    const dir = (started = beginRun());

    console.log(
      `Staging directory: ${dir}\nNext: write the model in ${path.join(dir, "app.bicep")}${fs.existsSync(path.join(dir, "app.bicep")) ? ", which starts as a copy of the current model" : ""}. Do not edit .radius/ directly. Then run \`model.mjs check ${dir}\`.`
    );

    return 0;
  }
  const dir = runDir(arg);

  if (!["check", "abort"].includes(command) || !dir) {
    console.log(
      "Usage: node model.mjs begin\n       node model.mjs check|abort <staging directory that begin printed>"
    );

    return 1;
  }

  if (command === "abort") {
    console.log(abortRun(dir));

    return 0;
  }
  startCheck(dir);
  const file = path.join(dir, "app.bicep");

  if (!fs.existsSync(file)) {
    console.log(
      `${file} does not exist.\nNext: write the model there, then run this check again.`
    );

    return 1;
  }
  const notes = [ensureBicepConfig(dir)].filter(Boolean);
  const bicep = requireBicep(dir);
  const problems = [buildCustomTypes(dir, bicep, notes)].filter(Boolean);

  problems.push(...securityProblems(dir, ["app.bicep"]));
  const { template, diagnostics } = compile(bicep, file);
  const credentialWarnings = diagnostics.filter(isCredentialWarning).length;
  const checkout = gitCheckout(dir);
  const model = checkModel(template, checkout, process.cwd());

  problems.push(
    ...compileProblems(diagnostics, file, { credentials: true }),
    ...model.problems
  );

  if (!checkout)
    notes.push(
      "This is not a git checkout, so image sources and source references were not checked against it."
    );
  console.log(`Resources:\n${model.resources.join("\n") || "  none"}`);
  console.log(`Connections:\n${model.connections.join("\n") || "  none"}`);

  if (credentialWarnings > 0)
    notes.push(
      `${credentialWarnings} BCP035 warning(s) for missing credentials are expected. Stage 3 adds them.`
    );

  if (model.laterStage.length > 0)
    notes.push(
      `The model has content that a later stage owns: ${model.laterStage.join(", ")}. A new Stage 1 model leaves it out; keep it only if the model already had it.`
    );
  let published = false;

  if (problems.length === 0) {
    notes.push(writeOrigin(file, { stage: "model" }));
    const result = publishRun(dir);

    if (!result.ok) problems.push(result.message);
    else notes.push(result.message);
    published = result.published;
  }

  for (const note of notes) console.log(`Note: ${note}`);

  if (problems.length === 0) {
    console.log(
      `Problems: none\nNext: the model passes the Stage 1 checks${published ? " and is published in .radius/" : ""}. Describe it to the user.`
    );

    return 0;
  }
  console.log(
    `Problems:\n${problems.map((p, i) => `  ${i + 1}. ${p}`).join("\n")}`
  );
  const ending = afterProblems(dir, problems, {
    check: true,
    fix: `fix each problem in ${file}, then run \`model.mjs check ${dir}\` again`,
    abort: `model.mjs abort ${dir}`
  });

  if (ending) console.log(ending);

  return 1;
}

try {
  process.exitCode = main();
} catch (error) {
  console.log(stopped(error, started));
  process.exitCode = 1;
}
