---
name: radius-app-complete
description: Makes a Radius application model (.radius/app.bicep) ready to deploy, after radius-app-plan planned it for Azure or AWS. Wires each setting that the app reads to reach its services, adds credentials as @secure() parameters and Radius secrets, and finishes the image builds. Use when the user asks to make the Radius app ready to deploy, complete the model, or prepare it for deployment. Not for first-time modeling, for planning the model for a cloud provider, or for running the deployment.
---

# Make a Radius app ready to deploy (Stage 3)

Complete the model in `.radius/app.bicep` so that it deploys and the app runs. This is Stage 3 of 3. Stage 1 modeled the app's resources and connections, and Stage 2 planned it for a cloud provider. Stage 3 adds what a deployment needs.

## What Stage 3 changes

Stage 3 adds any credentials and `@secure()` parameters that the model lacks, `Radius.Security/secrets` resources, environment variables, `command` and `args`, probes, volume mounts, build platforms, and the registry secret.

It changes nothing that Stage 1 or Stage 2 decided: no resource or connection is added or removed (except secrets), no name, image, port, build source, or provider value changes, and no custom type schema or Recipe file changes. If the app needs a resource or connection that the model lacks, or a published image does not work, do not fix it here. Finish what you can, and tell the user to correct the model with Stage 1.

The finished model compiles with no warning or error in the model.

Gotchas:

- **Set only these properties:** `env`, `command`, `args`, `readinessProbe`, `livenessProbe`, `volumeMounts`, `workingDir`, `resources`, `username`, `password`, each input that a custom type marks `x-radius-sensitive: true`, `platforms`, a build's `args`, `connections`, `volumes`, and `secrets`. Leave every other property as the model has it, such as a container's `replicas` or a database's `port`, `tls`, `version`, or `size`. Read a service's host, port, and TLS settings from its outputs instead.
- **Keep each workload's connections.** When a setting that you add references a resource that a Stage 1 `dependsOn` entry names, such as `db.properties.host`, remove that entry: the reference keeps the connection, and the check fails on Bicep's `no-unnecessary-dependson` warning for the entry. A reference through a secret does not keep it, so when a workload reaches a resource only through a secret, replace the entry with `connections: { db: { source: db.id, disableDefaultEnvVars: true } }`. Stage 3 adds a `dependsOn` entry only for the registry secret, and for a MongoDB credentials secret that the check reports missing.
- **On AWS, connect each container to the resources that give it IAM access:** object storage, AI models, search, and each custom type that declares `awsIamPolicy`. The connection is how the container's role gets access. See [references/wiring.md](references/wiring.md).
- **Do not build images, run containers, or write test scripts to try the model.** Decide `build.platforms` from the Dockerfile text, as [references/wiring.md](references/wiring.md) says, and each setting from its parser. The deploy workflow builds the images. A local build or run adds minutes to the stage.
- **The app's parser decides each setting.** Find the code that reads each setting. It decides the name, the format (one URL, or separate host and port; the TLS options), and whether the setting is required. A setting that a compose file or `.env` example sets is a hint, not the format.
- **Leave no required setting out.** An unchanged model is not a result. If the app cannot work with what a Recipe provides, wire everything else, and name the gap in your reply. Never change the app's source: name the change it needs, and send a client that can't reach its service back to Stage 1.
- **A target Environment's own Recipes come first.** If the user supplies a target Environment's own Recipes or Recipe pack, take what each service provides from them instead of the provider's managed pack. An Environment name alone is not such a contract.
- **Take each other required setting from the deployment files that the model follows.** A required setting that no model resource provides, such as a mode or profile, keeps their value: another value can turn on code paths that need settings the model lacks.
- **Add a probe only when the deployment files define one.** When the deployment files that the model follows define a health check for a workload, such as a compose `healthcheck` or a Kubernetes probe, copy its path, port, or command. Do not build a probe path from route code: it can miss a prefix, and a wrong probe keeps the workload from becoming ready.
- **Secrets never appear as literals.** A password or key comes from a `@secure()` parameter with no default, or from the secret that a Recipe makes. A container reads it with `secretKeyRef` or a connection's environment variable, or, when the app reads it only from a file, from a secret volume. The exception is a password that the app's code fixes: a service that runs in the cluster for it takes the same value.
- **Know the provider,** `azure` or `aws`: the one that the user asks for, or else the one that `.radius/app.origin.json` records, or else `azure`. Each needs the model that `radius-app-plan` planned for it: if `.radius/app.origin.json` does not record that `"provider"` with `"stage": "plan"` or `"complete"`, run the `radius-app-plan` skill first. The provider's managed services require TLS, and AWS databases a CA file: set both in each client that can use TLS, as [references/wiring.md](references/wiring.md) shows.
- **Keep a username that the model already sets.** An existing server cannot rename its admin login, so do not change it. Otherwise, use the username that the app's code fixes, or `myadmin` when the code does not fix one.
- **Use dot access** for outputs, such as `peer.properties.hosts.web`. Quoted access, such as `hosts['web']`, makes a Bicep warning.

## Workflow

`<skill-dir>` is this skill's base directory. Run the scripts with absolute paths, from the application's directory. Never run, install, or replace `rad` or Bicep, or change `RADIUS_RAD_BINARY`: the Radius extension manages them. If `show-radius-type.mjs` fails, except for several API versions, stop as for a check that exits 2, and report its error.

1. **Begin and look up what each service provides.** Run `node <skill-dir>/scripts/show-radius-type.mjs --begin --provider <provider> <type> ...` once, with every predefined type in the model (not `Radius.Core/applications` or `Radius.Resources/*`) and `Radius.Security/secrets`, at the API version that the model uses, as `<type>@<version>`. It starts a run and prints its staging directory, `<run>`, first. Then it copies the model files from `.radius/` into the run, except `app.origin.json`, and prints a card for each type, with its Recipe. Edit only `<run>/app.bicep`, never `.radius/`. If a Recipe or its implementation is not available, name the missing evidence in your reply instead of guessing.
2. **Find the settings.** For each container, find every setting that it reads at startup or to reach a service: environment variables, command-line flags, and config files. Find the code that parses each one, with the file and line. Find how each client signs in to its service. For an app with many workloads, you can give each workload to a subagent and ask for this list.
3. **Write the settings.** Read [references/wiring.md](references/wiring.md) first. It shows each pattern: chosen credentials, Recipe-made secrets, connection environment variables, peer addresses, volumes, and the registry secret.
4. **Compare each setting with its parser** once more, and compare `<run>/app.bicep` with `.radius/app.bicep`: no Stage 1 or Stage 2 value, resource, connection, or file may change.
5. **Check and publish** in one command, also when the reply will name gaps: `node <skill-dir>/scripts/validate-bicep.mjs <run>/app.bicep --baseline .radius/app.bicep --provider <provider> --stage complete && node <skill-dir>/scripts/write-app-origin.mjs <run>/app.bicep --stage complete --provider <provider> --keep-source .radius/app.origin.json && node <skill-dir>/scripts/promote-app-model.mjs --staging <run>`. The check compiles the model, fails on every Bicep warning or error in the model, and fails when a connection of the published model is gone. On AWS, it also fails when a container uses a resource that gives its access through the container's IAM role and has no `connections` entry for it, as [references/wiring.md](references/wiring.md) shows. When the check passes, the other two scripts publish the run into `.radius/` and stage it in git.
   - When the user named the target Environment's own Recipe or Recipe pack for a MySQL, PostgreSQL, SQL Server, or MongoDB database, add `--recipes supplied` to the check. It then skips its database CA rules, which describe the provider's managed Recipes, so say in your reply that it skipped them because the Recipe is supplied.
   - Check exit 1: fix each problem and run the command again, up to 5 times.
   - If the check reports `aws-iam-connection` for a loop whose size is known only at deployment, abort as for exit 2 instead, and report it for Stage 1: no Stage 3 change can connect a container to every instance of such a loop.
   - Check exit 2: it could not check, or the run used its repairs. Run `node <skill-dir>/scripts/promote-app-model.mjs --abort --staging <run>`, which leaves `.radius/` as it was, and report the problems that remain. If the stage fails and the `radius-report-issue` skill is installed, use the `radius-report-issue` skill to offer a report to the Radius team. The user reviews the draft first, and you require separate explicit permission to submit the reviewed draft.
   - Publish exit 1 means that nothing was written, and exit 2 that git did not stage the files: report either. Publishing refuses an origin record that does not match the model, so do not compute `appBicepHash` yourself.
6. **Reply** with the description below.

## Reply

1. **Any gaps first,** each with the reason: a type that the provider's Recipe pack lacks, a setting that you could not wire, a format that a Recipe output does not fit, or a change that Stage 1 must make. Say plainly which part of the app will not work because of each gap.
2. **What you added,** for each workload: the settings, with the source file and line of each parser.
3. **The parameters** that the user must supply at deployment, such as passwords and the registry credentials.
4. **Build platforms:** each image whose `build.platforms` you set or changed, the platforms, and the reason.
5. **Assumptions,** each with the reason.
