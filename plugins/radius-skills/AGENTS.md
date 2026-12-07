# Editing the Radius modeling skills

These rules apply to the three modeling skills in [`skills/`](skills): [`radius-app-model`](skills/radius-app-model), [`radius-app-plan`](skills/radius-app-plan), and [`radius-app-deploy`](skills/radius-app-deploy), and to the scripts in [`shared/`](shared) that they use. Read them before you add or change any text, reference, script, or the [`layout.mjs`](layout.mjs) list.

The agent loads a skill's whole `SKILL.md` into its context each time the skill runs, so every sentence costs tokens and attention. A skill grows when each fix adds a rule and nothing removes one. These rules keep the skills small.

## Size budgets

| Item                                     | Budget                                                                                   |
|------------------------------------------|------------------------------------------------------------------------------------------|
| `SKILL.md`                               | 2,000 words                                                                              |
| One reference file                       | 1,000 words                                                                              |
| `SKILL.md` and all its references        | 3,500 words                                                                              |
| `description` in the `SKILL.md` metadata | 600 characters                                                                           |
| Reference depth                          | One level: `SKILL.md` links to each reference, and references link to no other reference |

The [Agent Skills specification](https://agentskills.io/specification) recommends a `SKILL.md` under 500 lines and 5,000 tokens. These budgets are lower so that a skill has room to grow. From this folder, measure before and after each change:

```sh
wc -w skills/radius-app-*/SKILL.md skills/radius-app-*/references/*
```

If a change goes over a budget, make room before you add anything: delete a rule that no failure needs, move detail into a reference, or move a check into a script.

## Where content goes

- `SKILL.md` has the decisions that the agent makes and the workflow. Keep only what the agent needs on every run.
- A reference has detail that the agent needs only in some runs, such as an example model or a wiring pattern. `SKILL.md` links to it and says when to read it.
- A script does work that has one correct result, such as compiling the model, comparing it with the start model, or checking a value against a provider rule. A script gives the same result for every agent and costs no tokens until it reports a problem.

Before you add a sentence, check these, in order:

1. Can a script check it? Then add the check, and write its problem message so the agent can act on it.
2. Can an existing sentence cover it? Then change that sentence.
3. Does the agent need it only in some runs? Then put it in a reference.
4. Otherwise, add it to `SKILL.md`.

## Evidence for each rule

- Add or change a rule only for a failure that you can show: a benchmark grader reason, a user report, or a deployment error.
- A rule must be general. Support it with the Radius documentation or source, or with the same failure in two or more unrelated apps. Do not add a rule that only one sample needs.
- Do not put a sample's names, images, ports, environment variables, or other values in a skill. Examples use made-up apps, such as the `contoso/shop` app in [`example.bicep`](skills/radius-app-model/references/example.bicep).
- When a rule no longer prevents a failure, delete it.

## Stage ownership

Each fact in the model belongs to one stage. Put a rule in the skill of the stage that owns its fact, and do not copy it into another skill.

| Stage             | Owns                                                                                                      |
|-------------------|-----------------------------------------------------------------------------------------------------------|
| radius-app-model  | Resources, images, ports, connections, routes, names, source references, and custom resource type schemas |
| radius-app-plan   | Values that a provider limits, and Recipes for custom resource types                                      |
| radius-app-deploy | Settings, credentials, secrets, probes, volume mounts, build platforms, and the registry secret           |

## Shared scripts

- [`shared/`](shared) has the only copy of each script that more than one skill uses. Change a shared script there, never in a built skill.
- The Radius rules that Radius Canvas also applies live in one file, [`radius-rules.mjs`](../../packages/core/src/modeling/radius-rules.mjs) in `@radius-project/core`: the Radius Bicep extension for a release, the order of Radius versions, the model normalization that the origin hash covers, the Bicep CLI that restores from GHCR, and the folder of the managed binaries. Change a rule there, and both the Canvas and the skills use it. Keep the file free of imports, because it runs in the browser, in Node.js 18, and as a skill script. Put a skill-only rule in `shared/` instead.
- [`layout.mjs`](layout.mjs) lists the shared files that each skill gets. The build copies them into the skill's `scripts/` folder, so each installed skill runs on its own. When a skill starts to use a shared file, add the file to that skill's list. Also list a file that `SKILL.md` runs as a command, such as `types.mjs`, because no import names it.
- A skill folder in `skills/` does not run on its own, because it does not have its shared files. To run a skill by hand, run `pnpm --filter radius-skills run build` and use the copy in `.artifacts/radius-skills/skills/`.
- Do not give a file in a skill's `scripts/` folder the name of a shared file.
- Scripts import only Node.js built-in modules (`node:fs`) and files in their own `scripts/` folder (`./common.mjs`). Installers copy one skill folder at a time and install no npm packages. Do not add symbolic links. [`assemble.mjs`](assemble.mjs) refuses a skill that breaks these rules.
- The Radius Canvas plugin ships the same assembled skills. Do not add a modeling skill to `extensions/radius/skills/`. The Canvas build fails when a skill name is in both places.

## Work in every agent

- Do not write text for one host in these skills. The skills run the same way in Copilot CLI, Claude Code, Codex, and Radius Canvas. Put a host's extra steps in the host. Radius Canvas adds its steps in its handoff, in [`packages/adapter-canvas/src/skill.ts`](../../packages/adapter-canvas/src/skill.ts) and [`src/runtime/hooks.ts`](../../packages/adapter-canvas/src/runtime/hooks.ts).
- Tell the agent to run scripts as `node <skill-dir>/scripts/<script>.mjs`.

## Write for the agent

- Use plain English and one term for each concept.
- Give the reason for a rule once, in a few words. Do not repeat a warning, and do not use capital letters or bold text for emphasis.
- Write script output as a list of problems, each in the form `<what is wrong>. Fix: <what to do>.`, followed by a `Next:` line. A script exits with code 0 when the check passes and 1 when it finds problems. A script never asks for input.
- In script comments, describe the current design and the reason for it. Do not describe earlier versions or what a change replaced; the pull request and the changeset record that.

## Test each change

- For a script change, add or change a case in the stage-skill tests in [`test/`](test): `stage-skill-model.test.ts`, `stage-skill-plan.test.ts`, `stage-skill-deploy.test.ts`, or `stage-skill-types.test.ts`. Then run `pnpm exec vitest run --project radius-skills`. The tests run the scripts as the build assembles them, with fake `rad`, `bicep`, and network. Radius Canvas tests what it reads from the skills, the run folder and the origin record, in [`stage-skill-contract.test.ts`](../../packages/adapter-canvas/test/integration/runtime/stage-skill-contract.test.ts). Run it too when a change touches either one.
- For a change to `radius-rules.mjs`, also run `pnpm exec vitest run packages/core/src/modeling packages/adapter-shared/src`.
- For a change to `layout.mjs`, `assemble.mjs`, or `build.mjs`, run `pnpm exec vitest run --project radius-skills`, then `pnpm --filter radius-skills run build` and `pnpm --filter radius-skills run test:artifact`.
- For a change to the text of a modeling skill, run the App modeling benchmark in [radius-project/app-assembly-eval](https://github.com/radius-project/app-assembly-eval) on the development samples that the change affects, with 3 or more trials. Compare the result with the previous run of the same samples. Before the run, write which result keeps the change.
- Do not use the held-out samples in `benchmark/split.json` to choose or tune a change. Do not read their grader reasons.
- In the pull request, give the word count before and after the change, and the benchmark run links.

## Release each change

- A change to `skills/`, `shared/`, `layout.mjs`, `assemble.mjs`, or `radius-rules.mjs` changes both this plugin and the Radius Canvas plugin, which ships the same skills. Add a changeset for `radius-skills` and one for `radius`. CI fails a pull request that has only one.
- Do not edit a version by hand. Changesets sets `package.json`, and `pnpm run version:sync` copies it into `plugin.json`.
