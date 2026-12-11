---
name: radius-app-plan
description: Plans an existing Radius application model (.radius/app.bicep) for a cloud provider such as Azure. Checks that each resource type has a Recipe in the provider's Recipe pack, writes Recipes for custom resource types, and changes values that the provider rejects, such as a reserved database name, when the app's source allows another value. Use when the user asks to plan the app for Azure or another cloud, choose a provider or environment, or see what will be deployed. Not for first-time modeling or for making the model deployable.
---

# Plan a Radius app for a cloud provider (Stage 2)

Check that the Stage 1 model in `.radius/app.bicep` works on the selected provider, and fix the values that the provider rejects. This is Stage 2 of 3. Stage 1 modeled the app, and Stage 3 makes the model deployable.

A Recipe deploys each Radius resource type on a platform. The provider's Recipe pack decides which cloud resource each type becomes, so Stage 2 does not change types. It changes only values that the provider limits, such as a database name that Azure reserves.

## What Stage 2 changes

Only the values that break a rule in [references/azure-provider-value-rules.md](references/azure-provider-value-rules.md), and only when the app's source lets the app use another value, and the Recipes of custom resource types. Nothing else: no resources, connections, images, ports, names, credentials, or settings. If you see a problem outside these values, such as a missing service, name it in your reply for Stage 1 or Stage 3 to fix.

No change is the correct result when every value meets the rules. Most models need no change.

Gotchas:

- **The source decides whether a value can change.** The app may read a database name from an environment variable, a connection string, a flag, or a config file. Then a new name works, because Stage 3 sets that setting. If code or the image fixes the name, a new name breaks the app. Then keep the value and report the conflict.
- **Choose a new value from the app,** such as the application's name, and check it against the rule.
- **Leave usernames and passwords as the model has them,** even though the provider limits them too. Stage 3 checks them.
- **A custom resource type (`Radius.Resources/*`) needs a Recipe that you write.** Write it in the run, as [references/custom-recipes.md](references/custom-recipes.md) shows.
- **Stage 2 plans for Azure only.** For AWS, skip this stage: tell the user, and complete the model with the `radius-app-complete` skill and `--provider aws`. Azure's rules and Recipe evidence do not apply to AWS.
- **A target Environment's own Recipes come first.** If the user supplies a target Environment's own Recipes or Recipe pack, check each type against them instead of the release's pack, and report each type that they do not cover. An Environment name alone is not such a contract.
- If `.radius/app.bicep` does not exist, stop and tell the user to model the app first with the Stage 1 skill, `radius-app-model`.

## Workflow

`<skill-dir>` is this skill's base directory. Run the scripts with absolute paths, from the application's directory. The provider is `azure`. Never run, install, or replace `rad` or Bicep, or change `RADIUS_RAD_BINARY`: the Radius extension manages them. If `show-radius-type.mjs` fails, except for several API versions, stop as for a check that exits 2, and report its error.

1. **Begin.** Run `node <skill-dir>/scripts/promote-app-model.mjs --begin`. It prints a staging directory, `<run>`. Copy the model files from `.radius/` into `<run>`: `app.bicep`, `bicepconfig.json`, and any `custom-types.yaml`, `custom-types.tgz`, `custom-recipe-pack.bicep`, and `*-recipe.bicep`. Do not copy `app.origin.json`. Edit only in `<run>`, never in `.radius/`.
2. **Look up the Recipes.** Run `node <skill-dir>/scripts/show-radius-type.mjs --staging <run> <type> ...` once, with every predefined type in the model (not `Radius.Core/applications` or `Radius.Resources/*`), at the API version that the model uses, as `<type>@<version>`. Save its large output to a file outside the repository. The output is JSON: `resources` is a list of `{ type, apiVersion, schema, recipe }`. A resource's property definitions are in `schema.properties.properties.properties`, and its required property names are in `schema.properties.properties.required`. For each type, `recipe.status` says whether the Azure Recipe pack has a Recipe, `recipe.definition` is the Recipe that the Radius release registers, and `recipe.implementation` is the release-pinned module that the Recipe deploys. If `recipe.status` is not `available`, or there is no implementation, name the missing evidence in your reply instead of guessing.
3. **Decide each value that breaks a rule.** Read [references/azure-provider-value-rules.md](references/azure-provider-value-rules.md). If no type in the model appears in its tables, no value can break a rule: go to step 4 without reading the Recipe implementations. Otherwise, check each value that a Recipe copies into an Azure name or setting against the rules, and read the implementation to see how the Recipe uses the value. For each value that breaks a rule, find in the source where the app gets the value, with the file and line. Change the value in `<run>/app.bicep` only when a setting can change it. Change nothing else.
4. **Check and publish the plan,** also when nothing changed, in one command: `node <skill-dir>/scripts/validate-bicep.mjs <run>/app.bicep && node <skill-dir>/scripts/write-app-origin.mjs <run>/app.bicep --stage plan --provider azure --keep-source .radius/app.origin.json && node <skill-dir>/scripts/promote-app-model.mjs --staging <run>`. When the check passes, the other two scripts publish the run into `.radius/` and stage it in git. If a rule that the source fixes stays a problem, abort as for exit 2 instead. If the user also asked to make the app ready to deploy, load `radius-app-complete` in the same turn.
   - Check exit 1: fix each problem and run the command again, up to 5 times.
   - Check exit 2: it could not check, or the run used its repairs. Run `node <skill-dir>/scripts/promote-app-model.mjs --abort --staging <run>`, which leaves `.radius/` as it was, and report the problems that remain. If the stage fails and the `radius-report-issue` skill is installed, use the `radius-report-issue` skill to offer a report to the Radius team. The user reviews the draft first, and you require separate explicit permission to submit the reviewed draft.
   - Publish exit 1 means that nothing was written, and exit 2 that git did not stage the files: report either. Publishing refuses an origin record that does not match the model, so do not compute `appBicepHash` yourself.
5. **Publish each authored Recipe.** When the published plan has an authored Recipe, ask the user, and then publish it as [references/custom-recipes.md](references/custom-recipes.md) describes. Report the plan as ready only after the push succeeds. If the user declines or the push fails, say that the plan is published but the app cannot deploy until the Recipe is in the registry.
6. **Reply** with the description below. If the user also asked to make the app ready to deploy, do not end here: go on with the `radius-app-complete` skill.

## Reply

1. **The provider and its Recipe pack,** and whether each resource type has a Recipe. For each custom type, give its Recipe, and whether an authored Recipe is in the registry.
2. **Each value that you changed,** from what to what, with the source file and line that show the app accepts the new value. Stage 3 must set that setting.
3. **Each conflict that you did not change,** with the file and line that fix the value, and the choices the user has.
4. If nothing changed, say that the model already meets the provider's rules.
