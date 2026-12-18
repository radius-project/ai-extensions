---
name: radius-app-plan
description: Plans an existing Radius application model (.radius/app.bicep) for a cloud provider, Azure or AWS. Checks that each resource type has a Recipe in the provider's Recipe pack, writes Recipes for custom resource types, and changes values that the provider rejects, such as a reserved database name, when the app's source allows another value. Use when the user asks to plan the app for Azure or AWS, choose a provider or environment, or see what will be deployed. Not for first-time modeling or for making the model deployable.
---

# Plan a Radius app for a cloud provider (Stage 2)

Check that the Stage 1 model in `.radius/app.bicep` works on the selected provider, and fix the values that the provider rejects. This is Stage 2 of 3. Stage 1 modeled the app, and Stage 3 makes the model deployable.

A Recipe deploys each Radius resource type on a platform. The provider's Recipe pack decides which cloud resource each type becomes, so Stage 2 does not change types. It changes only values that the provider limits, such as a database name that Azure reserves.

## What Stage 2 changes

Only the values that the check reports as breaking the provider's rules, and only when the app's source lets the app use another value, the settings that the check says to remove, and the Recipes of custom resource types. Nothing else: no resources, connections, images, ports, names, credentials, or settings. If you see a problem outside these values, such as a missing service, name it in your reply for Stage 1 or Stage 3 to fix.

No change is the correct result when every value meets the rules. Most models need no change.

Gotchas:

- **The source decides whether a value can change.** The app may read a database name from an environment variable, a connection string, a flag, or a config file. Then a new name works, because Stage 3 sets that setting. If code or the image fixes the name, a new name breaks the app. Then keep the value and report the conflict.
- **Choose a new value from the app,** such as the application's name.
- **Leave usernames and passwords as the model has them.**
- **A custom resource type (`Radius.Resources/*`) needs a Recipe that you write.** Write it in the run, as [references/custom-recipes.md](references/custom-recipes.md) shows.
- **A type that the provider's Recipe pack lacks is a gap, not a stop.** Publish the plan, and name each such type first in your reply.
- **A target Environment's own Recipes come first.** If the user supplies a target Environment's own Recipes or Recipe pack, check each type against them instead of the provider's managed pack, and report each type that they do not cover. An Environment name alone is not such a contract.
- **Add a MongoDB credentials secret that the check reports missing,** as its message says. A model that Stage 1 published before the secret was required lacks it.
- If `.radius/app.bicep` does not exist, stop and tell the user to model the app first with the Stage 1 skill, `radius-app-model`.

## Workflow

`<skill-dir>` is this skill's base directory. Run the scripts with absolute paths, from the application's directory. `<provider>` is `azure` or `aws`: the one that the user asks for, or else the one that `.radius/app.origin.json` records, or else `azure`. Never run, install, or replace `rad` or Bicep, or change `RADIUS_RAD_BINARY`: the Radius extension manages them. If `show-radius-type.mjs` fails, except for several API versions, stop as for a check that exits 2, and report its error.

1. **Begin and look up the Recipes.** Run `node <skill-dir>/scripts/show-radius-type.mjs --begin --provider <provider> <type> ...` once, with every predefined type in the model (not `Radius.Core/applications` or `Radius.Resources/*`), at the API version that the model uses, as `<type>@<version>`. It starts a run and prints its staging directory, `<run>`, first. Then it copies the model files from `.radius/` into the run, except `app.origin.json`, and prints a card for each type, with its Recipe. Edit only in `<run>`, never in `.radius/`. If a Recipe or its implementation is not available, name the missing evidence in your reply instead of guessing.
2. **Check and publish the plan,** also when nothing changed, in one command: `node <skill-dir>/scripts/validate-bicep.mjs <run>/app.bicep --provider <provider> && node <skill-dir>/scripts/write-app-origin.mjs <run>/app.bicep --stage plan --provider <provider> --keep-source .radius/app.origin.json && node <skill-dir>/scripts/promote-app-model.mjs --staging <run>`. The check also reports each value that the provider rejects, as a `provider-value` problem: find in the source where the app gets the value, with the file and line, and change the value in `<run>/app.bicep` only when a setting can change it. When the check passes, the other two scripts publish the run into `.radius/` and stage it in git. If the check reports a value that you may not change, such as a username or a value that the source fixes, abort as for exit 2 instead. If the user also asked to make the app ready to deploy, load `radius-app-complete` in the same turn.
   - Check exit 1: fix each problem and run the command again, up to 5 times.
   - Check exit 2: it could not check, or the run used its repairs. Run `node <skill-dir>/scripts/promote-app-model.mjs --abort --staging <run>`, which leaves `.radius/` as it was, and report the problems that remain. If the stage fails and the `radius-report-issue` skill is installed, use the `radius-report-issue` skill to offer a report to the Radius team. The user reviews the draft first, and you require separate explicit permission to submit the reviewed draft.
   - Publish exit 1 means that nothing was written, and exit 2 that git did not stage the files: report either. Publishing refuses an origin record that does not match the model, so do not compute `appBicepHash` yourself.
3. **Publish each authored Recipe.** When the published plan has an authored Recipe, ask the user, and then publish it as [references/custom-recipes.md](references/custom-recipes.md) describes. Report the plan as ready only after the push succeeds. If the user declines or the push fails, say that the plan is published but the app cannot deploy until the Recipe is in the registry.
4. **Reply** with the description below. If the user also asked to make the app ready to deploy, do not end here: go on with the `radius-app-complete` skill.

## Reply

1. **Any gaps first:** each type that the provider's Recipe pack lacks. The app cannot deploy on this provider until the pack has its Recipe.
2. **The provider and its Recipe pack,** and whether each resource type has a Recipe. For each custom type, give its Recipe, and whether an authored Recipe is in the registry.
3. **Each value that you changed,** from what to what, with the source file and line that show the app accepts the new value. Stage 3 must set that setting.
4. **Each conflict that you did not change,** with the file and line that fix the value, and the choices the user has.
5. If nothing changed, say that the model already meets the provider's rules.
