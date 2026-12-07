# Contributing to Radius Canvas

Radius Canvas is in preview and under active development. We welcome feedback in the form of issues along with code contributions that follow the guidelines below.

For what this repository is and does, see the [README](./README.md). This guide
covers how to build, test, and contribute to it.

## How to contribute

We welcome pull request contributions from anyone (docs improvements, bug
fixes, features) as long as they follow a few guidelines:

- For very minor changes like correcting a typo, feel free to send a pull
  request.
- For larger changes, please start by [choosing an existing issue](https://github.com/radius-project/ai-extensions/issues),
  or [opening an issue](https://github.com/radius-project/ai-extensions/issues/new/choose)
  to work on.
- The maintainers will respond to your issue. Please work with the maintainers
  to ensure that what you're doing is in scope for the project before writing
  any code.
- If you have any doubt whether a contribution would be valuable, feel free to
  ask.

## Prerequisites

- [Node.js](https://nodejs.org/) 24 (the active major is recorded in [`.node-version`](./.node-version))
- [pnpm](https://pnpm.io/), using the exact version selected by `packageManager` in the root [`package.json`](./package.json)

From the repository root, install the declared package manager with npm. This command works in Bash and PowerShell:

```bash
npm install --global "$(node -p "require('./package.json').packageManager")"
pnpm --version
```

Keep the pnpm version only in the root `packageManager` field; do not duplicate it in installation commands, nested manifests, or documentation. The [npm installation method](https://pnpm.io/installation#using-npm) installs pnpm's native executable. If an existing Corepack shim shadows that executable, run `corepack disable pnpm` before reinstalling. GitHub Actions reads the root field through `pnpm/action-setup` without a `version` input, and the canonical visual Dockerfile reads the same field when installing pnpm.

The deploy-progress artifact uploader has a separate workspace and lockfile, but uses pnpm installed from the root manifest rather than maintaining another pin. After the installation above, run its commands from the repository root with `--dir` to keep its dependencies isolated:

```bash
pnpm --dir .github/extension/actions/deploy-progress/artifact-uploader install --frozen-lockfile --ignore-workspace
pnpm --dir .github/extension/actions/deploy-progress/artifact-uploader run test
pnpm --dir .github/extension/actions/deploy-progress/artifact-uploader run build
```

## Repository layout

This is a [pnpm](https://pnpm.io/) workspace monorepo. Packages live under the
`@radius-project` scope.

| Path                       | npm name                         | Responsibility                                                                  |
|----------------------------|----------------------------------|---------------------------------------------------------------------------------|
| `packages/core/`           | `@radius-project/core`           | Shared, UI-agnostic core: app graph, modeling, compute platforms, workflows.    |
| `packages/adapter-shared/` | `@radius-project/adapter-shared` | Helpers shared across adapters (e.g. building the app graph via `rad`).         |
| `packages/adapter-canvas/` | `@radius-project/adapter-canvas` | Copilot canvas adapter: SDK wiring + loopback HTTP host that backs the webview. |
| `plugins/<name>/`          | —                                | Plugin manifest, catalog readme, and gallery assets.                            |
| `extensions/<name>/`       | `<name>`                         | Canvas extension source: package and skills.                                    |

A plugin is shippable once `plugins/<name>/plugin.json` and `extensions/<name>/package.json` agree on the same ref-safe name and `plugins/<name>/README.md` exists; [`scripts/plugins.mjs`](./scripts/plugins.mjs) discovers it from there and derives every branch, tag, and artifact name. `pnpm build` assembles both source roots into the git-ignored `.artifacts/<name>/`, which is the tree a release publishes. That output cannot be assembled in place, because `extensions/<name>/` means source here and the assembled plugin on a release branch — see [`docs/architecture/plugin-packaging-and-publishing.md`](./docs/architecture/plugin-packaging-and-publishing.md).

The `adapter-` directory prefix is deliberate: it marks a package as an adapter at a glance and is what the core boundary lint rule in [`eslint.config.mjs`](./eslint.config.mjs) matches on to reject relative imports that escape into an adapter. The npm names stay unprefixed, so a directory name and its npm name differ by that prefix.

### The dependency rule

`packages/core` never imports from an adapter, the Copilot SDK, `node:http`, or the
DOM. Anything that touches the outside world goes through a **port**
(`packages/core/src/ports/index.ts`). Reading a repository is the only side
effect core's use-cases need today, so `GitHub` is the only port. Adapters depend
on the core, supply port implementations, and own all UI/transport concerns. This
keeps the product logic testable in isolation and makes adding a second UI a thin
layer rather than a fork.

See [`packages/core/README.md`](./packages/core/README.md) for the architecture and
step-by-step guides for the three most common changes: **adding a compute
platform**, **adding a canvas action/tool**, and **adding a new UI adapter**.

### Agentic skills

Agentic skills live in two places, one directory per skill, each with a
`SKILL.md` (name + description frontmatter and guidance) and optional
`references/`:

- The Canvas-only skills (`radius-app-graph`, `radius-environment`,
  `radius-deploy`, `radius-delete`, `radius-report-issue`) live in
  [`extensions/radius/skills/`](./extensions/radius/skills). They drive the
  same workflows the canvas actions and tools expose.
- The modeling skills (`radius-app-model`, `radius-app-plan`,
  `radius-app-deploy`) live in the
  [`radius-skills`](./plugins/radius-skills) plugin, which ships on its own and
  inside the Canvas plugin. Their scripts share the modules in
  `plugins/radius-skills/shared/` and the Radius rules in
  `packages/core/src/modeling/radius-rules.mjs`, which Radius Canvas also
  uses. The build copies each shared module that
  `plugins/radius-skills/layout.mjs` lists into each skill's `scripts/`
  folder, so a skill folder in `plugins/radius-skills/skills/` does not run on
  its own. Run `pnpm build` and use the copy in `.artifacts/radius-skills/`.

When you change a canvas action, tool, or workflow behavior, update the
matching skill so the agent's guidance stays in sync. A skill name must not
exist in both places; the Canvas build fails if it does.

## Building

```bash
pnpm install
pnpm build           # assembles both plugins -> .artifacts/radius-skills/ and .artifacts/radius/
```

Other useful scripts:

```bash
pnpm watch           # rebuild the canvas bundle on change
pnpm build:install   # assemble, then copy into the local extension directory
pnpm watch:dev       # rebuild and reinstall on change
pnpm typecheck       # typecheck core + shared + canvas
```

> The compiled bundle is a generated artifact and is not committed. `pnpm build`
> (and CI) produces it. The canvas loader resolves the Copilot SDK
> (`@github/copilot-sdk`) at runtime, so the build intentionally leaves it
> unbundled.

### AWS developer switch

AWS environments are hidden from users while they are being built. To work on them, start the Copilot app with `RADIUS_CANVAS_AWS=1` in its environment. The extension reads the switch once at startup. With it on, the canvas offers AWS credential profiles, creates and deletes AWS environments, and commits the AWS workflows to the repository. Any other value, or no value, keeps AWS hidden.

## Testing

Tests live across the workspace packages and run together through the root [Vitest](https://vitest.dev/) projects configuration.

```bash
pnpm test              # run every workspace test project once
pnpm test:watch        # run every workspace test project in watch mode
pnpm coverage          # run every project with unified V8 coverage
```

Before running the workspace tests or coverage, install the pinned Chromium test browser with `pnpm exec playwright install chromium`. The graph component project uses this browser even when running the root coverage command.

POSIX permission and native signal checks run only on platforms that support those semantics; portable filesystem fixtures and injected process boundaries exercise the corresponding failure handling on every platform.

Run a single test file:

```bash
pnpm test -- packages/core/src/graph/diff.test.ts
```

### Canvas visual baselines

Run `pnpm test:visual:canonical` before opening a pull request that can affect Canvas UI. The command works from Linux, macOS, and Windows by building and running the same pinned multi-architecture Ubuntu 24.04, Node.js, pnpm, Playwright, and Chromium container used by **Canvas Functional Tests**. It compares every visual state twice with retries disabled, exits nonzero for a mismatch or unstable repeat, and cannot rewrite the committed PNGs because check mode mounts the baseline directory read-only. Docker Desktop or Docker Engine with a Linux AMD64 or ARM64 engine must be installed and running; the image selects the matching native architecture instead of relying on CPU emulation. The command reports which prerequisite is unavailable before attempting a build.

When a check fails, inspect `packages/adapter-canvas/test-results/visual/` for actual, expected, and diff images or open `packages/adapter-canvas/playwright-visual-report/index.html`. If the UX change is intentional, run `pnpm test:visual:canonical:update`, review every changed file under `packages/adapter-canvas/test/visual/__screenshots__/`, rerun `pnpm test:visual:canonical`, and commit the reviewed PNGs with the product change. Do not use update mode to accept an unexplained rendering difference.

Pull requests run the same comparison as the **Visual comparisons** check whenever they change `packages/**`, the root package manifests, lockfile, or `tsconfig.json`, the extension manifest, the `radius-skills` plugin whose layout the server imports, the canonical runner, or its workflow. When screenshots no longer match, the check comments on the pull request with a link to the diff images. If the change is intended, add the `pr:update-visual-baselines` label instead of running Docker locally: the **Canvas Visual Baselines** workflow regenerates the baselines, commits the changed PNGs to the pull request branch, removes the label, and **Visual comparisons** runs again on the new commit. Review every regenerated image in **Files changed** before approving. The label cannot push to a branch in a fork, so fork pull requests use the local update command.

The container supplies canonical Linux rasterization on every developer host; it does not prove native Canvas functionality on that host. The separate reliability workflow continues to qualify behavioral checks natively on Ubuntu, Windows, and macOS.

## Required merge checks

The `main` ruleset must require these exact check names, with GitHub Actions as their source except for DCO:

- `CI gate`
- `Action shell helpers`
- `Deploy-progress artifact uploader`
- `dependency-review / dependency-review`
- `check / Check registry URLs`
- `Visual comparisons`
- `DCO` (the DCO app)

`CI gate` waits for every job in the Build workflow, including both Chromium shards, Windows checks, coverage, library checks, and every plugin build. It runs even if another job fails. It fails if any dependency fails, is cancelled, or is skipped. When adding a Build job, add it to the gate's `needs` list; the workflow contract test checks this list.

Workflow files do not set required checks in GitHub. After merging a change to this list or to a check name, a repository administrator must update **Settings > Rules > Rulesets > main > Require status checks to pass**. Keep the existing rules, check sources, and the requirement for branches to be up to date. A failed required check blocks a normal merge; the ruleset's existing bypass permissions remain unchanged.

`Visual comparisons` can skip when there are no visual changes. Changeset comments and coverage service reports remain advisory. Live upstream tests, reliability, cloud E2E, modeling, and real-host qualification are not required merge checks.

To check the gate itself, run `pnpm exec vitest run packages/adapter-canvas/test/ci/ci-gate.test.mjs`. The test executes the workflow's Bash step with successful, failed, cancelled, skipped, missing, and unknown job results.

## Before you open a pull request

Use the [radius-pre-pr-review skill](./.github/skills/radius-pre-pr-review/SKILL.md) before opening a pull request. Implementation agents should invoke it; contributors can follow the same workflow with an independent reviewer.

1. Apply the [code-quality test-evidence matrix](./.github/skills/radius-code-quality/SKILL.md#required-pull-request-test-evidence) and [canonical verification commands](./.github/skills/radius-code-quality/SKILL.md#verification) for the change. Use existing suites and avoid duplicate scenarios without dropping required boundary coverage. For prose-only changes, check Markdown and links instead of running product tests.
2. Obtain one fresh-context review using [radius-code-review](./.github/skills/radius-code-review/SKILL.md), address findings, and remove unnecessary code or out-of-scope edits. Record unavailable checks or reviewer access honestly.
3. Run [canonical visual comparisons](#canvas-visual-baselines) when the change can affect Canvas UI, and rerun affected checks after fixes.
4. Assess release impact with [monorepo-changeset](./.github/skills/monorepo-changeset/SKILL.md); add a Changeset only for a notable change to a released product.
5. Fill out the [pull request template](./.github/pull_request_template.md), including exact validation results and applicable test-matrix evidence.

## Changesets

Packages are versioned and changelogged with
[Changesets](https://github.com/changesets/changesets). Add a changeset with
your change:

```bash
pnpm changeset
```

Select the affected packages, the bump level (`patch` / `minor` / `major`), and
write a user-facing summary. Commit the generated `.changeset/*.md` file with
your PR. Do not hand-edit any version: Changesets bumps `extensions/radius/package.json` for the Canvas plugin and `plugins/radius-skills/package.json` for the modeling skills, and `plugin.json` and `marketplace.json` are derived from them by `pnpm run version:sync`, which CI verifies. A change to the modeling skills ships in both plugins, so it needs a changeset for `radius-skills` and one for `radius`. See [`RELEASING.md`](./docs/eng/RELEASING.md) for the version/tag convention and
release flow.

Not every change ships something. A pull request without a changeset is never blocked - CI only leaves a reminder comment. For contributor-only changes, do not add an empty Changeset; propose the `pr:no-changeset` label as directed by [monorepo-changeset](./.github/skills/monorepo-changeset/SKILL.md). An authorized maintainer can apply the label to replace the reminder with a note that it was waived.

## Dependency updates

Dependabot opens grouped dependency pull requests weekly. Some pinned dependencies, such as React Flow, need manual steps before their update can merge. See the [dependency updates runbook](./docs/eng/DEPENDENCY_UPDATES.md) for how to triage a failing update.

## Developer Certificate of Origin

The Radius project follows the [Developer Certificate of Origin](https://developercertificate.org/).
This is a lightweight way for contributors to certify that they wrote or
otherwise have the right to submit the code they are contributing to the
project.

Contributors sign off that they adhere to these requirements by adding a
`Signed-off-by` line to commit messages.

```text
This is my commit message

Signed-off-by: Random J Developer <random@developer.example.org>
```

Git has a `-s` command line option to append this automatically to your commit
message:

```bash
git commit -s -m 'This is my commit message'
```

Visual Studio Code has a setting, `git.alwaysSignOff`, to automatically add a
`Signed-off-by` line to commit messages. Search for "sign-off" in VS Code
settings to find it and enable it.

## Code of conduct

This project has adopted the [Contributor Covenant](https://contributor-covenant.org/).
For more information see the [Radius Community Code of Conduct](https://github.com/radius-project/community/blob/main/CODE-OF-CONDUCT.md).
