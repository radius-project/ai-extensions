# Editing the Radius app modeling skills

These rules apply to the three app modeling skills in [`skills/`](skills): [`radius-app-model`](skills/radius-app-model), [`radius-app-plan`](skills/radius-app-plan), and [`radius-app-complete`](skills/radius-app-complete), and to the scripts that they run. Read them before you add or change any text, reference, or script that these skills use.

The agent loads a skill's whole `SKILL.md` into its context each time the skill runs, so every sentence costs tokens and attention. A skill grows when each fix adds a rule and nothing removes one. These rules keep the skills small.

## Size

Keep each `SKILL.md` under 500 lines, which the plugin check enforces, and as short as the work allows. Keep references one level deep: `SKILL.md` links to each reference, and references link to no other reference. Measure before and after each change, and give both counts in the pull request:

```sh
wc -w skills/radius-app-*/SKILL.md skills/radius-app-*/references/*
```

If a change makes a skill longer, make room first: delete a rule that no failure needs, move detail into a reference, or move a check into a script.

## Where content goes

- **`SKILL.md`** has the decisions that the agent makes and the workflow. Keep only what the agent needs on every run.
- **A reference** has detail that the agent needs only in some runs, such as an example model or a wiring pattern. `SKILL.md` links to it and says when to read it.
- **A script** does work that has one correct result, such as compiling the model or publishing a run. A script gives the same result for every agent and costs no tokens until it reports a problem.

Before you add a sentence, check these, in order:

1. Can a script check it? Then add the check, and write its problem message so the agent can act on it.
2. Can an existing sentence cover it? Then change that sentence.
3. Does the agent need it only in some runs? Then put it in a reference.
4. Otherwise, add it to `SKILL.md`.

## Evidence for each rule

- Add or change a rule only for a failure that you can show: a benchmark grader reason, a user report, or a deployment error.
- A rule must be general. Support it with the Radius documentation or source, or with the same failure in two or more unrelated apps. Do not add a rule that only one sample needs.
- Do not put a sample's names, images, ports, environment variables, or other values in a skill. Examples use made-up apps, such as the `contoso/shop` app in [`example.bicep`](skills/radius-app-model/references/example.bicep).
- When a rule no longer has a failure that it prevents, delete it.

## Stage ownership

Each fact in the model belongs to one stage. Put a rule in the skill of the stage that owns its fact, and do not copy it into another skill.

| Stage               | Owns                                                                                                                            |
|---------------------|---------------------------------------------------------------------------------------------------------------------------------|
| radius-app-model    | Resources, images, ports, connections, routes, names, source references, custom resource type schemas, and database credentials |
| radius-app-plan     | Values that a provider limits, and Recipes for custom resource types                                                            |
| radius-app-complete | Settings, secrets, probes, volume mounts, build platforms, and the registry secret                                              |

## Scripts

- The three skills run the scripts in [`skills/radius-app-bicep/scripts/`](skills/radius-app-bicep/scripts). [`packages/adapter-canvas/build.mjs`](../../packages/adapter-canvas/build.mjs) copies that folder into each skill when it builds the plugin, because a skill is installed as one folder. A script change applies to all three skills.
- Tell the agent to run scripts as `node <skill-dir>/scripts/<script>.mjs`.
- `write-app-origin.mjs --stage <stage> --provider <provider>` records which stage checked the model, and for which provider. Deploy reads them in `packages/core/src/modeling/deploy-preparation.ts` to decide whether the model still needs `radius-app-plan` or `radius-app-complete`. Change both sides in the same commit.
- The model hash in `.radius/app.origin.json` has three copies: `hashAppBicep` in `write-app-origin.mjs`, in `app-model-staging.mjs`, and in `packages/adapter-canvas/src/app-bicep-hash.ts`. Change all of them in the same commit.

## Work in every agent

- Do not write text for one host in these skills. The skills run the same way in Copilot CLI and the Radius Canvas. Put a host's extra steps in the host. The Canvas adds its steps in its handoff, in `packages/adapter-canvas/src/skill.ts` and `src/runtime/hooks.ts`, and in the Deploy prompt in `src/deploy-tools.ts`.
- A script never asks for input.

## Write for the agent

- Use plain English and one term for each concept.
- Give the reason for a rule once, in a few words. Do not repeat a warning, and do not use capital letters or bold text for emphasis.

## Test each change

- For a script change, add or change a case in the script's tests in [`packages/adapter-canvas/`](../../packages/adapter-canvas): `test/integration/runtime/app-bicep-check.test.ts` for `validate-bicep.mjs`, `src/promote-app-model.test.ts` for `promote-app-model.mjs`, and `src/app-origin-writer.test.ts` for `write-app-origin.mjs`.
- For a change to the text of a modeling skill, run the App modeling benchmark in [radius-project/app-assembly-eval](https://github.com/radius-project/app-assembly-eval) on all the development samples. Before the run, write which result keeps the change. Then push your branch to this repository and start the benchmark:

  ```sh
  gh workflow run benchmark.yml -R radius-project/app-assembly-eval -f head=<branch>
  ```

  It compares your branch with the commit where it branched from `main`. A run starts up to 240 Copilot sessions, and Copilot limits the request rate, so wait for it to finish before you start another. You need write access to app-assembly-eval. Without it, ask a maintainer to run the benchmark.

  For a pull request from a fork, read its changes before you start, because the run executes its code. Then use the pull request number instead of the branch name.

- Do not use the held-out samples in `benchmark/split.json` to choose or tune a change. Do not read their grader reasons.
- In the pull request, give the word count before and after the change, and paste `stats.md` from the run's `benchmark-stats` artifact.
