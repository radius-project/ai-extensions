---
name: radius-app-complete
description: Makes a Radius application model (.radius/app.bicep) ready to deploy, after radius-app-plan planned it for Azure, or for AWS without a plan. Wires each setting that the app reads to reach its services, adds credentials as @secure() parameters and Radius secrets, and finishes the image builds. Use when the user asks to make the Radius app ready to deploy, complete the model, or prepare it for deployment. Not for first-time modeling, for planning the model for a cloud provider, or for running the deployment.
---

# Make a Radius app ready to deploy (Stage 3)

Complete the model in `.radius/app.bicep` so that it deploys and the app runs. This is Stage 3 of 3. Stage 1 modeled the app's resources and connections, and Stage 2 planned it for Azure. Stage 3 adds what a deployment needs.

## What Stage 3 changes

Stage 3 adds any credentials and `@secure()` parameters that the model lacks, `Radius.Security/secrets` resources, environment variables, `command` and `args`, probes, volume mounts, build platforms, and the registry secret.

It changes nothing that Stage 1 or Stage 2 decided: no resource or connection is added or removed (except secrets), no name, image, port, build source, or provider value changes, and no custom type schema or Recipe file changes. If the app needs a resource or connection that the model lacks, or a published image does not work, do not fix it here. Finish what you can, and tell the user to correct the model with Stage 1.

The finished model compiles with zero warnings.

Gotchas:

- **Set only these properties:** `env`, `command`, `args`, `readinessProbe`, `livenessProbe`, `volumeMounts`, `workingDir`, `resources`, `username`, `password`, `platforms`, `connections`, `volumes`, and `secrets`. Leave every other property as the model has it, such as a container's `replicas` or a database's `port`, `tls`, `version`, or `size`. Read a service's host, port, and TLS settings from its outputs instead.
- **Do not build images, run containers, or write test scripts to try the model.** Decide `build.platforms` from the Dockerfile text, as [references/wiring.md](references/wiring.md) says, and each setting from its parser. The deploy workflow builds the images. A local build or run adds minutes to the stage.
- **The app's parser decides each setting.** Find the code that reads each setting. It decides the name, the format (one URL, or separate host and port; the TLS options), and whether the setting is required. A setting that a compose file or `.env` example sets is a hint, not the format.
- **Leave no required setting out.** An unchanged model is not a result. If the app cannot work with what a Recipe provides, wire everything else, and name the gap in your reply.
- **Take each other required setting from the deployment files that the model follows.** A required setting that no model resource provides, such as a mode or profile, keeps their value: another value can turn on code paths that need settings the model lacks.
- **Add a probe only when the deployment files define one.** When the deployment files that the model follows define a health check for a workload, such as a compose `healthcheck` or a Kubernetes probe, copy its path, port, or command. Do not build a probe path from route code: it can miss a prefix, and a wrong probe keeps the workload from becoming ready.
- **Secrets never appear as literals.** A password or key comes from a `@secure()` parameter with no default, or from the secret that a Recipe makes. A container reads it with `secretKeyRef` or a connection's environment variable, or, when the app reads it only from a file, from a secret volume.
- **Know the provider:** `azure`, the default, or `aws`. `azure` needs the model that `radius-app-plan` planned for Azure: if `.radius/app.origin.json` does not record `"provider": "azure"` with `"stage": "plan"` or `"complete"`, run the `radius-app-plan` skill first. Azure's rules for usernames forbid names such as `admin` and `root`. `aws` needs no plan, and no Azure rule or Azure Recipe evidence applies. The provider's managed services require TLS: turn it on in each client's setting, as [references/wiring.md](references/wiring.md) shows.
- **Keep a username that the model already sets.** An existing server cannot rename its admin login, so do not change it. Otherwise, use the username that the app's code fixes, or `myadmin` when the code does not fix one. If the username that the code fixes breaks the provider's rule, report the conflict to the user.
- **Use dot access** for outputs, such as `peer.properties.hosts.web`. Quoted access, such as `hosts['web']`, makes a Bicep warning.

## Workflow

`<skill-dir>` is this skill's base directory. Run the scripts with absolute paths, from the application's directory. If the request supplies `nodeCommand`, run the scripts with it in place of `node`. Never download or install Node.js: if neither runs, stop and ask the user to install Node.js 18 or newer.

1. **Begin.** Run `node <skill-dir>/scripts/promote-app-model.mjs --begin`. It prints a staging directory, `<run>`. Copy the model files from `.radius/` into `<run>`: `app.bicep`, `bicepconfig.json`, and any `custom-types.yaml`, `custom-types.tgz`, `custom-recipe-pack.bicep`, and `*-recipe.bicep`. Do not copy `app.origin.json`. Edit only `<run>/app.bicep`, never `.radius/`.
2. **Find the settings.** For each container, find every setting that it reads at startup or to reach a service: environment variables, command-line flags, and config files. Find the code that parses each one, with the file and line. Find how each client signs in to its service. For an app with many workloads, you can give each workload to a subagent and ask for this list.
3. **Look up what each service provides.** Run `node <skill-dir>/scripts/show-radius-type.mjs --staging <run> <type> ...` once, with every predefined type in the model (not `Radius.Resources/*`), at the API version that the model uses, as `<type>@<version>`. Save its large output to a file outside the repository. Each type's `schema` gives its properties, read-only outputs, and secret keys. For Azure, `recipe.definition` is the Recipe that the Radius release registers for each type, and `recipe.implementation` is the release-pinned module that it deploys. Read the implementation to learn how the Recipe handles an input that is not set, which outputs it sets, such as whether `host` is a full host name, and how it returns secrets. If `recipe.status` is not `available`, or there is no implementation, name the missing evidence in your reply instead of guessing. For AWS, this Azure evidence does not apply: name each Recipe behavior that you could not confirm.
4. **Write the settings.** Read [references/wiring.md](references/wiring.md) first. It shows each pattern: chosen credentials, Recipe-made secrets, connection environment variables, peer addresses, volumes, and the registry secret.
5. **Compare each setting with its parser** once more, and compare `<run>/app.bicep` with `.radius/app.bicep`: no Stage 1 or Stage 2 value, resource, connection, or file may change.
6. **Check.** Run `node <skill-dir>/scripts/validate-bicep.mjs <run>/app.bicep`. It compiles the model and fails on every Bicep warning or error. On exit 1, fix each problem and run it again, up to 5 times. On exit 2, it could not check, or the run used its repairs: run `node <skill-dir>/scripts/promote-app-model.mjs --abort --staging <run>`, which leaves `.radius/` as it was, and report the problems that remain. If the stage fails and the `radius-report-issue` skill is installed, use the `radius-report-issue` skill to offer a report to the Radius team. The user reviews the draft first, and you require separate explicit permission to submit the reviewed draft.
7. **Publish.** When the check exits 0, run `node <skill-dir>/scripts/write-app-origin.mjs <run>/app.bicep --stage complete --provider <provider>`, then `node <skill-dir>/scripts/promote-app-model.mjs --staging <run>`, which publishes the run into `.radius/` and stages it in git. Exit 1 means that nothing was written, and exit 2 that git did not stage the files: report either.
8. **Reply** with the description below.

## Reply

1. **Any gaps first,** each with the reason: a setting that you could not wire, a format that a Recipe output does not fit, or a change that Stage 1 must make. Say plainly that the model deploys with each gap, and which part of the app will not work.
2. **What you added,** for each workload: the settings, with the source file and line of each parser.
3. **The parameters** that the user must supply at deployment, such as passwords and the registry credentials.
4. **Build platforms:** each image whose `build.platforms` you set or changed, the platforms, and the reason.
5. **Assumptions,** each with the reason.
