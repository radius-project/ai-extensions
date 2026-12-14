# Dependency updates runbook

This runbook is for whoever triages dependency pull requests, including the on-call engineer. It covers how Dependabot updates arrive and which dependencies need more than a passing CI run before they merge.

## How updates arrive

Dependabot is configured by [`.github/dependabot.yml`](../../.github/dependabot.yml). That file is synced from [`radius-project/.github`](https://github.com/radius-project/.github), so do not edit it here: changes are overwritten by the next sync. It opens one weekly pull request per ecosystem after a 7-day cooldown. Every npm version update lands in the single `javascript-deps` group, so one dependency that needs manual work blocks the whole group until someone completes that work.

## Triage a failing Dependabot pull request

1. Open the failing check and find the first assertion failure.
2. Match the failure to a row below and follow the linked section. If nothing matches, treat the failure as a normal regression in the updated dependency.
3. Check out the Dependabot branch, apply the required changes, and push them to the same pull request. Once someone else pushes to it, Dependabot stops rebasing that pull request; comment `@dependabot recreate` only if you want to discard your commits and start over.
4. Run [`pnpm changeset`](../../CONTRIBUTING.md#changesets) when the update changes a released package, as described in the section you followed.

| Failure                                                                                  | Section                                                     |
|------------------------------------------------------------------------------------------|-------------------------------------------------------------|
| Playwright reports that the installed version does not match the container               | [Playwright](#playwright)                                   |
| `flow.css does not match the pinned @xyflow/react`                                       | [React Flow](#react-flow-xyflowreact)                       |
| `React Flow no longer ships <hook>, which hosts may style`                               | [React Flow](#react-flow-xyflowreact)                       |
| `The Headlamp fixture must use react-graph's @xyflow/react pin`                          | [React Flow](#react-flow-xyflowreact)                       |
| A `THIRD-PARTY-NOTICES.txt` marker is missing after a bundled dependency changes version | [Bundled third-party notices](#bundled-third-party-notices) |

## GitHub Actions

Keep action pins in workflow and action YAML, not in test expectations. Workflow tests should check the expected action and require a full 40-character commit SHA without copying its value. Keep assertions for behavior that matters, such as checkout trust, credentials, and required inputs. A Dependabot update that only changes an action pin should not require a test edit.

## pnpm

The root [`package.json`](../../package.json)'s `packageManager` field is the only pnpm version pin. Update that field when upgrading pnpm; do not add a second pin to a nested package, workflow, container, or documentation. GitHub Actions omits `pnpm/action-setup`'s `version` input, the canonical visual Dockerfile reads the root manifest, and local installation reads the same field as described in [Prerequisites](../../CONTRIBUTING.md#prerequisites).

After changing the pin, run these commands from the repository root:

```bash
npm install --global "$(node -p "require('./package.json').packageManager")"
pnpm --version
pnpm install --frozen-lockfile
pnpm --dir .github/extension/actions/deploy-progress/artifact-uploader install --frozen-lockfile
```

The reported version must match the root declaration. Preserve the uploader's independent workspace and lockfile while invoking pnpm from the repository root with `--dir`. If the upgrade requires a lockfile migration, regenerate the affected lockfile with the declared pnpm version, review its changes, and confirm frozen installs succeed before running the repository checks. Do not update unrelated dependency versions just to upgrade the package manager.

## Playwright

The Playwright package version must match the browser image used by Chromium CI and canonical visual tests. When updating Playwright, update the image tag and verified multi-platform image-index digest in `.github/workflows/build.yml` and `packages/adapter-canvas/test/visual/Dockerfile`, then update `CANONICAL_VISUAL_IMAGE` in `scripts/canvas-visual.mjs`; `canvas-visual.test.mjs` verifies that the image versions match the lockfile. Run the Chromium and canonical visual checks after the image is updated. Do not regenerate visual baselines to resolve a browser/image version mismatch.

## React Flow (`@xyflow/react`)

`@radius-project/react-graph` pins `@xyflow/react` to an exact version in `packages/react-graph/package.json`. That pin is the source of truth: the stylesheet generator, the packed-manifest check, and the notice test all read it, and a test fails until the Headlamp fixture matches it. Dependabot updates the pin for you; the manual work is regenerating the stylesheet, updating the Headlamp fixture, and reviewing what the new version changes:

- **Vendored stylesheet.** `packages/react-graph/src/flow.css` is a scoped copy of React Flow's `dist/style.css`, stamped with the version it was generated from. It is checked into source and must be regenerated, and reviewed, whenever the pin changes.
- **Public styling hooks.** Hosts may style `.radius-graph__edge .react-flow__edge-path`, `.react-flow__controls`, `.react-flow__controls-button`, `.react-flow__background`, and the `--xy-background-pattern-color` custom property. A test fails if the vendored stylesheet loses one of them; that change requires a react-graph major release. See [Styling contract](../../packages/react-graph/README.md#styling-contract) in the react-graph README for the full contract.

To unblock a Dependabot pull request that bumps `@xyflow/react`:

1. Check out the Dependabot branch and run `pnpm install`.
2. Run `node scripts/graph-vendor-styles.mjs` to regenerate `packages/react-graph/src/flow.css`.
3. Set `@xyflow/react` to the new version in `scripts/fixtures/headlamp/package.json` and in `TOOL_VERSIONS` in `scripts/fixtures/headlamp/contracts.mjs`. Dependabot does not update this fixture, and the Headlamp qualification must run the React Flow version react-graph ships: it extracts react-graph into the fixture without installing react-graph's dependencies, so both use the fixture's copy.
4. Review the `flow.css` diff alongside the React Flow release notes. Look for changes to the supported hooks above, node and handle markup, `Controls`, `Background`, and viewport behavior.
5. Run `pnpm run coverage`, `pnpm run test:integration:libraries`, `pnpm run test:component`, and `pnpm run test:chromium`. If **Visual comparisons** then reports an intended rendering change, follow [Canvas visual baselines](../../CONTRIBUTING.md#canvas-visual-baselines).
6. Run the **Headlamp Compatibility** workflow on the Dependabot branch. It is not a pull request check, so start it manually.
7. Commit `flow.css` and the fixture changes to the Dependabot branch. Add a [changeset](../../CONTRIBUTING.md#changesets) when the update changes shipped graph behavior or appearance; a removed or renamed supported hook is a major change.

## Bundled third-party notices

The build writes `THIRD-PARTY-NOTICES.txt` from the packages actually bundled into Canvas, and `packages/adapter-canvas/test/integration/artifact/built-extension.test.ts` reads the expected versions from the installed packages. A routine version bump of `react`, `react-dom`, `@xyflow/react`, `@xyflow/system`, `dagre`, `graphlib`, `lodash`, or `yaml` therefore needs no test change.

If that test fails, the bundle no longer includes one of those packages, or the notice is missing its license file. Run `pnpm run build`, open `.artifacts/radius/THIRD-PARTY-NOTICES.txt`, and confirm whether the dependency was intentionally removed or replaced. A license change needs maintainer review before the update merges.
