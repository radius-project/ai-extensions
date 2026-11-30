# Editing the Radius app modeling skills

These rules apply only to the three app modeling skills in [`skills/`](skills): [`radius-app-model`](skills/radius-app-model), [`radius-app-plan`](skills/radius-app-plan), and [`radius-app-complete`](skills/radius-app-complete). Read them before you add or change any text, reference, or script in one of these skills.

The agent loads a skill's whole `SKILL.md` into its context each time the skill runs, so every sentence costs tokens and attention. A skill grows when each fix adds a rule and nothing removes one. These rules keep the skills small.

## Size budgets

| Item                                     | Budget                                                                                   |
|------------------------------------------|------------------------------------------------------------------------------------------|
| `SKILL.md`                               | 2,000 words                                                                              |
| One reference file                       | 1,000 words                                                                              |
| `SKILL.md` and all its references        | 3,500 words                                                                              |
| `description` in the `SKILL.md` metadata | 600 characters                                                                           |
| Reference depth                          | One level: `SKILL.md` links to each reference, and references link to no other reference |

The [Agent Skills specification](https://agentskills.io/specification) recommends a `SKILL.md` under 500 lines and 5,000 tokens. These budgets are lower so that a skill has room to grow. Measure before and after each change:

```sh
wc -w skills/radius-app-*/SKILL.md skills/radius-app-*/references/*
```

If a change goes over a budget, make room before you add anything: delete a rule that no failure needs, move detail into a reference, or move a check into a script.

## Where content goes

- **`SKILL.md`** has the decisions that the agent makes and the workflow. Keep only what the agent needs on every run.
- **A reference** has detail that the agent needs only in some runs, such as an example model or a wiring pattern. `SKILL.md` links to it and says when to read it.
- **A script** does work that has one correct result, such as compiling the model, comparing it with the start model, or checking a value against a provider rule. A script gives the same result for every agent and costs no tokens until it reports a problem.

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

| Stage               | Owns                                                                                                      |
|---------------------|-----------------------------------------------------------------------------------------------------------|
| radius-app-model    | Resources, images, ports, connections, routes, names, source references, and custom resource type schemas |
| radius-app-plan     | Values that a provider limits, and Recipes for custom resource types                                      |
| radius-app-complete | Settings, credentials, secrets, probes, volume mounts, build platforms, and the registry secret           |

## Work in every agent

- Do not write text for one host in these skills. The skills run the same way in Copilot CLI, Claude Code, Codex, and the Radius canvas. Put a host's extra steps in the host. The canvas adds its steps in its handoff, in `packages/adapter-canvas/src/skill.ts` and `src/runtime/hooks.ts`.
- Tell the agent to run scripts as `node <skill-dir>/scripts/<script>.mjs`. Scripts import only Node.js built-in modules and files in their own skill.
- `common.mjs` is the same file in the three modeling skills, and `types.mjs` is the same file in `radius-app-model` and `radius-app-complete`. Each skill must work when it is installed alone, so keep the copies. Change all copies in the same commit. A test fails when the copies differ.

## Write for the agent

- Use plain English and one term for each concept.
- Give the reason for a rule once, in a few words. Do not repeat a warning, and do not use capital letters or bold text for emphasis.
- Write script output as a list of problems, each in the form `<what is wrong>. Fix: <what to do>.`, followed by a `Next:` line. A script exits with code 0 when the check passes and 1 when it finds problems. A script never asks for input.

## Test each change

- For a script change, add or change a case in [`stage-skill-scripts.test.ts`](../../packages/adapter-canvas/test/integration/runtime/stage-skill-scripts.test.ts), then run `pnpm --filter @radius-project/adapter-canvas exec vitest run test/integration/runtime/stage-skill`.
- For a change to the text of a modeling skill, run the App modeling benchmark in [radius-project/app-assembly-eval](https://github.com/radius-project/app-assembly-eval) on the development samples that the change affects, with 3 or more trials. Compare the result with the previous run of the same samples. Before the run, write which result keeps the change.
- Do not use the held-out samples in `benchmark/split.json` to choose or tune a change. Do not read their grader reasons.
- In the pull request, give the word count before and after the change, and the benchmark run links.
