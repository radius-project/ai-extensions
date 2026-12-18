---
name: radius-app-model
description: Models an application's source code as a platform-neutral Radius application graph in .radius/app.bicep, with its workloads, images, backing services, routes, and the connections between them. Use when the user asks to model an app for Radius, create or refresh app.bicep, or see the app's Radius application graph. Not for planning the model for a cloud provider or making it deployable.
---

# Model an app for Radius (Stage 1)

Read the application's repository and write `.radius/app.bicep`, which shows the app as a Radius application graph. This is Stage 1 of 3. Stage 2 plans the model for a cloud provider, and Stage 3 makes it deployable. Stage 1 is fast and platform-neutral, so the user can check the graph and correct it while a change is still small.

## What Stage 1 writes

Stage 1 writes the application, the workloads, their image sources and ports, the backing services, routes, persistent volumes, the connections between resources, resource names, and a `codeReference` on each resource except the application.

Leave everything else to Stage 3, even when the source shows it: `Radius.Security/secrets`, environment variables, `command` and `args`, probes, volume mounts, build platforms and build args, and the registry secret. Those settings take most of the time in a full model, and the user may never deploy. The exceptions are the database credentials that the check requires: a type's `username` and `password`, and a MongoDB database's secret.

Gotchas:

- **Do not build images or run containers to check the model.** Read the Dockerfiles and the git checkout instead. The check covers the rest, and the deploy workflow builds the images.
- **Do not stop because deployment looks hard.** Settings, credentials, file permissions, and missing Recipes belong to Stages 2 and 3. Model the graph, and name the concern in your reply. Stop only when the repository has no app to model.
- **Set the credentials that a type requires.** When a database type requires `username` and `password`, the check fails on Bicep's BCP035 warning without them. Set `username` to `myadmin` unless the app's code fixes another name; a name in a connection string or a deployment file is a setting, not a fixed name. Set `password` to a `@secure()` parameter with no default, named `<symbolic name>Password`. Stage 3 wires them into the app.
- **Give each MongoDB database its credentials secret:** a `Radius.Security/secrets` resource named `<database resource name>-mongodb-credentials`, with the database's `codeReference` and a `password` key set as above. Its Recipes read the password from it. Add it to the database's `dependsOn`, so that Radius creates it first.
- **Keep the source's values.** If the source uses a database name that a cloud reserves, such as `postgres`, keep it. Stage 2 fixes cloud limits.
- **An existing model is the start point.** If `.radius/app.bicep` exists, step 3 copies it into the run. Edit that copy: keep its names, its usernames, and any later-stage content, and change only what the source shows is wrong or missing.
- **Ask only when the source cannot decide something that changes the graph,** such as which of two unrelated apps to model. When nobody can answer, choose the most likely answer and state it in your reply. When the request includes a `brief`, follow the brief instead.

## Workflow

`<skill-dir>` is this skill's base directory. Run the scripts with absolute paths, from the application's directory. Never run, install, or replace `rad` or Bicep, or change `RADIUS_RAD_BINARY`: the Radius extension manages them. If `show-radius-type.mjs` fails, except for several API versions, stop as for a check that exits 2, and report its error. If the request supplies `skillVersion`, add `--skill-version <skillVersion>` to the `write-app-origin.mjs` command. Otherwise leave the flag out. The script then warns that the generator version is unknown, which is expected.

1. **Read the repository.** Start with the README, the deployment files (compose files, Kubernetes manifests, Helm charts), the Dockerfiles, the code that starts each process, and the code that reads its configuration. For an app with many services, you can give each service to a subagent and ask for its image, port, the services it connects to, and the file and line of each fact.
2. **Decide** the resources and connections with the rules below.
3. **Start a run and look up the types.** Choose each type with [references/component-catalog.md](references/component-catalog.md). Then run `node <skill-dir>/scripts/show-radius-type.mjs --begin --no-recipes <type> ...` once, with every predefined type that the model uses (not `Radius.Core/applications` or `Radius.Resources/*`). It starts a run and prints its staging directory, `<run>`, first. Then it copies the model files from `.radius/` into the run, except `app.origin.json`, prints a card for each type, and writes `<run>/bicepconfig.json`. Write only in `<run>`, never in `.radius/`: the last step publishes the run, so a run that fails leaves the published model as it was. A type under "Not found" does not exist. If a type has several API versions, run the lookup again with the newest, as `<type>@<version>`, and with `--staging <run>` in place of `--begin`.
4. **Write `<run>/app.bicep`.** Read [references/example.bicep](references/example.bicep) first. It is a complete Stage 1 model, and yours has the same shape. Put the whole model in this one file.
5. **Check and publish** in one command: `node <skill-dir>/scripts/validate-bicep.mjs <run>/app.bicep && node <skill-dir>/scripts/write-app-origin.mjs <run>/app.bicep --stage model && node <skill-dir>/scripts/promote-app-model.mjs --staging <run>`. The check compiles the model, fails on every Bicep warning or error in the model, and checks image sources and source references. When the check passes, the other two scripts publish the run into `.radius/` and stage it in git. If the user asked for more than the model, load the next skill, `radius-app-plan`, in the same turn.
   - Check exit 1: fix each problem in `<run>` and run the command again, up to 5 times.
   - Check exit 2: it could not check, or the run used its repairs. Run `node <skill-dir>/scripts/promote-app-model.mjs --abort --staging <run>`, which leaves `.radius/` as it was, and report the problems. If the stage fails and the `radius-report-issue` skill is installed, use the `radius-report-issue` skill to offer a report to the Radius team. The user reviews the draft first, and you require separate explicit permission to submit the reviewed draft.
   - Publish exit 1 means that nothing was written, and exit 2 that git did not stage the files: report either. If it names a file that it did not publish and that is part of the model, tell the user. Publishing refuses an origin record that does not match the model, so do not compute `appBicepHash` yourself.
6. **Reply** with the description below. If the user asked for more than the model, do not end here: go on with the skill that you loaded.

### A run that the Radius canvas starts

When the request includes `managedAuthoring`, the canvas has started the run: use its `stagingDir` as `<run>`. Copy `.radius/app.bicep`, `bicepconfig.json`, and any `custom-types.yaml` and `custom-types.tgz` into it, and run the lookup of step 3 with `--staging <run>` in place of `--begin`. Do not run `promote-app-model.mjs` in any mode: the canvas publishes this run. Run the check and the `write-app-origin.mjs` command of step 5 as one command, without `promote-app-model.mjs`, and when both pass, call `radius_complete_app_authoring` with the `requestToken` and `outcome: "complete"`. Only `kind: "promoted"` means that the files were written; a nonempty `gitError` means that they were written but not staged in git. To skip or abandon the run, or after any other failure that stops the run, such as a check that exits 2, call it with `outcome: "cancel"`. For a permanent failure, such as an app that cannot be modeled, call `radius_report_modeling_failure` once with the arguments that the request supplies, while the token is still valid, and do not cancel afterwards. If a tool is unavailable or refuses, stop and report the reason; do not publish the run another way.

## Decide the resources

### Workloads

Make one `Radius.Compute/containers` resource for each process that the app runs as its own deployment unit, such as each service in the compose file or each Kubernetes Deployment. Put a sidecar, or an init container (`initContainer: true`), that must run in the same pod in the same resource. Leave out tests, development tools, CI jobs, and examples, and leave out a process that the app runs without, such as a load generator.

### Images

- Build from the repository when its Dockerfile builds the process from source: a `Radius.Compute/containerImages` resource with `build.source` set to `git::https://github.com/<owner>/<repo>.git?ref=<full commit SHA of HEAD>`. HEAD does not need to be on GitHub yet, because the user pushes the branch, which contains HEAD, before a deploy. Do not fetch or query GitHub to check it. When the build context is a folder, add `//<folder>` before `?ref=`. Set `build.dockerfile`, relative to the build context, when the file is not `Dockerfile`. The container's image is `<image>.properties.imageReference`.
- The Recipe builds from a clean checkout of that commit. A Dockerfile that copies a file that is not in git, and that no earlier stage of the same Dockerfile makes, cannot build. `.git` is the exception: Stage 3 keeps it in the build context. Then, or when there is no Dockerfile, use the published image that the README or the deployment files name. A published image is one that a registry serves, with a tag or digest, such as `ghcr.io/org/app:1.4.2`. A compose `image:` value on a service that also has a `build:` section only tags the local build. When no published image exists, keep the build and name the build problem in your reply, for Stage 3.

### Ports

Use the port that the process listens on, from its code, its configuration defaults, or its image. A compose mapping such as `8080:3000` publishes container port 3000.

### Backing services

Model each service that the app's main feature uses, with its Radius type: PostgreSQL, MySQL, SQL Server, MongoDB, Redis, RabbitMQ, Kafka, object storage, an AI model, or a search service. This includes a service that the process can start without but exists to work with, such as the service that the app is a UI, client, or proxy for. Leave out a service that only an optional feature uses, or that the app replaces with a built-in default, such as an embedded SQLite database or local file storage. Name each one in your reply with the setting that turns it on. Set `database` or similar values only when the source names them.

A managed service works only when its client can reach it without a source change. A client can use TLS when its driver turns TLS on through a setting outside the code, such as a URL option (`sslmode`, `rediss://`, `tls=true`), an environment variable (`PGSSLMODE`), or a flag. A MySQL or PostgreSQL client that can't use TLS keeps its type with `tls: 'optional'`, unless the user asks to run the database in the cluster; say in your reply that its connection is not encrypted. When the code fixes the host or password, or a Redis, MongoDB, or SQL Server client can't use TLS, which their managed services require, no managed service works without a source change. Do not change the source. Ask the user whether to run the service in the cluster, which needs no source change but leaves its updates and backups to them, or to change the source so that the cloud runs it. Without an answer, run it in the cluster: a container from the image that the deployment files name, with a `Radius.Compute/persistentVolumes` resource if it keeps data, and names that produce the host that the code fixes, as [Names](#names) says. When no names can, such as a host with no `-`, the app works only after a source change: ask the user before you make it, and name it in your reply.

A custom resource type is rare. Define one only for a service that a deployment must create for the app, when no Radius type fits it and the deployment files do not run it from a published image, such as a managed message broker that the app's SDK calls. See [references/custom-types.md](references/custom-types.md). The platform that the app runs on or manages, such as the Kubernetes API, is not a resource of the app.

When a workload keeps data on its own disk, such as a SQLite file, uploaded files, or repositories, add a `Radius.Compute/persistentVolumes` resource for it, and connect the workload to it.

### Connections

A uses B when A's code or configuration connects to B. Write each connection as `dependsOn: [b]` on A. The image reference and a route's destination already connect their resources. Do not add a connection for start order alone, and avoid cycles. When several instances of object storage, an AI model, search, or a custom type for an IAM-only service come from one resource loop, loop over a literal array, a `range` of fixed numbers, or a variable built only from those, not over a parameter or a variable set from one. On AWS, each workload that uses them needs a connection to each instance, which Stage 3 can write only when the model fixes how many there are.

### Routes

Add a `Radius.Compute/routes` resource only when the app's deployment requires clients outside the cluster to reach a workload. Signs are a Kubernetes Ingress, Gateway API route, or `LoadBalancer` Service; public DNS or load-balancer configuration; or a setting for the app's public URL or domain that a production deployment must change. Compose port publishing, localhost instructions, `EXPOSE`, and the files of other hosting platforms do not require a route. Add a route for each workload that the deployment exposes to outside clients, with the path or host name that its deployment files give it. The routes share one gateway, so no two routes can match the same requests. When the source gives two exposed workloads no distinct path or host name, ask the user how clients tell them apart. Do not invent a host name, and do not drop an exposed workload.

### Names

- Resource names are kebab-case and come from the compose service or manifest name.
- When code or a config file that is built into the image reaches another workload at a fixed host name, and no setting changes it, the names must produce that host. The containers Recipe names each Kubernetes Service `<resource name>-<container key>`, in lower case.
- Symbolic names: `<name>App`, `<name>Container`, `<name>Image`, `<name>Route`, and `<engine>Db`, `<engine>Cache`, or a similar name for a backing service. Container keys are camelCase.

### Source references

Give every resource except the application a `codeReference` to the file and line that define the resource: a container's entry point, an image's Dockerfile, a backing service's client setup or its service in the deployment file, and a route's ingress or public-URL setting. A container never points at a Dockerfile, a compose file, `Chart.yaml`, or `values.yaml`, and the check refuses one. When the repository has no entry point for a container, such as a backing service that runs from a published image, point it at the client setup that reaches it. Use a repository-relative path with forward slashes, such as `src/server.ts#L42`, so the canvas opens the file in the editor.

## Reply

After the check passes, reply in plain words, in this order:

1. **How the app works,** in its own terms, in the form `A <language> <kind of process> on port <port> that <what it does with each service>`.
2. **How you modeled it:** one line for each resource, with its type.
3. **What you left out and assumed,** each with the reason. Include optional services and the setting that turns each on, and any deployment concern for Stage 3.
4. **A request for corrections.** A change now is a small edit. After the later stages add deployment details, the same change takes more work.
