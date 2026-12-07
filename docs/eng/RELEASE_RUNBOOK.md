# Release runbook

The short version, for whoever is cutting the release. [`RELEASING.md`](./RELEASING.md) explains how and why any of this works; this page is only what you do.

## The two channels

| Channel    | Moves when                              | Version looks like   | Users install                  |
|------------|-----------------------------------------|----------------------|--------------------------------|
| **edge**   | automatically, on every merge to `main` | `0.2.0-edge-0b33186` | `radius` (the default for now) |
| **stable** | never - each release is its own ref     | `0.2.0`              | `radius` (after stable launch) |

Edge is the rolling preview: it exists so a change can be tried the moment it lands, and it is never the recommendation for real use. It is the only moving target - branch `releases/<plugin>/edge` and tag `<plugin>@edge`, both force-replaced on every merge.

A stable release is **identified by its version** and nothing about it moves afterwards: it is frozen at `releases/<plugin>/v<version>` with its `<plugin>@<version>` tag on the same orphan commit, and the GitHub release is cut from that tag. There is no `latest` branch or tag to track.

Each marketplace catalog lists one entry per plugin, and each entry's `source.ref` on `main` selects what a plain `marketplace add` installs. The GitHub Copilot catalog, `.github/plugin/marketplace.json`, lists `radius` and `radius-skills`. The Claude Code and Codex catalog, `.claude-plugin/marketplace.json`, lists only `radius-skills`. Today each entry points at `<plugin>@edge`. After a plugin's first stable release, change that field to that release's `<plugin>@<version>`, and re-point it when a newer one ships. Generated edge catalogs continue to point to edge, so the switch does not retire the preview channel.

Plugins release **independently**: cutting `radius` never touches another plugin's refs, and pending changesets for the others stay queued for their own release. The one ordering rule is that `radius-skills` releases before `radius`; see [Release radius-skills before radius](#release-radius-skills-before-radius).

Edge needs nothing from you. The rest of this page is the stable release.

## Before you start

- You do not pick the version or write the changelog. Changesets derives both from the `.changeset/*.md` files that merged since the last release.
- At least one changeset must be pending, or the workflow stops with nothing to release.
- The previous release must have finished. If its run failed partway, re-run that run first - see [If something fails](#if-something-fails).
- Immutable releases are optional. To enforce them later, enable the GitHub setting and set repository variable `REQUIRE_IMMUTABLE_RELEASES=true`.
- The release GitHub App needs Contents and Pull requests write permissions. It writes every release commit and tag ref; GitHub signs the commits, and each tag must resolve to a **Verified** commit. It additionally needs Administration read only when immutable enforcement is enabled.
- You need write access to the repository to start the workflow.
- If the release changes environment creation, confirm that a [Cloud E2E](https://github.com/radius-project/ai-extensions/actions/workflows/cloud-e2e.yml) run on `main` ran the cloud journey and passed after the last such change merged. The nightly run usually covers this; if it has not run since, start it by hand. A green run can skip the journey when the fixture repository is not configured, so check the journey step itself; this prints `success` only when the journey ran and passed:

  ```bash
  gh run view <run-id> --json jobs \
    --jq '.jobs[].steps[] | select(.name == "Run Azure Cloud E2E") | .conclusion'
  ```

  Triage a failure with the [Cloud E2E runbook](./CLOUD_E2E_RUNBOOK.md) before you release.

Environment readiness and the Radius version check below require maintainer review.

### Verify the Radius release pin

1. Compare the [latest stable Radius tag](https://github.com/radius-project/radius/releases/latest) with `tag` in [`radius-release.json`](../../packages/adapter-shared/src/radius-release.json) and `RADIUS_INSTALL_REF` in [`setup-control-plane`](../../.github/extension/actions/setup-control-plane/action.yml).
2. If either pin is behind, run **Actions → Update Radius installer → Run workflow** from `main`, or use its existing automated PR. Review the checks and **merge the update PR before starting the ai-extensions release**.
3. If the update landed after release preparation, rerun **Release** from `main` to refresh the release PR before merging it.

Releases bundle the CLI pin and reference workflow actions at their exact source commit. Later updates on `main` require a new extension release; existing application workflows must also be regenerated and committed.

## Cut the release

1. **Start it.** GitHub → **Actions** → **Release** → **Run workflow**, from `main`. Leave **plugin** empty to release everything with a pending changeset, or type one plugin name to release only that one.
2. **Wait for the release pull request.** Its title names the selected plugin scope and it uses the `changeset-release/main` branch. Only one scope can have an open release PR; a differently scoped dispatch fails instead of overwriting it.
3. **Review it** like any other pull request. It should contain only the selected version bumps, changelog entries, derived manifests, and deletion of the consumed changesets. Read each changelog the way a user would. For a `radius` release, run the [modeling skill parity check](#check-the-modeling-skill-parity) on the release branch before you merge. To include one more change for the same scope, land it on `main` with its changeset and re-run step 1; the same pull request updates in place. Never push a commit to `changeset-release/main` yourself - the branch is rebuilt from `main` on every version run, so a hand-written commit is both lost and outside the changelog Changesets generates.
4. **Merge it, squashing.** This is the point of no return: merging is what publishes. The release is derived from the merge's first-parent diff, so it must land as one commit; a rebase merge of a release pull request that carries more than one commit publishes nothing and fails the run.
5. **Watch the Release run** that the merge triggers. It rebuilds and re-checks that exact commit before it touches anything public.

Nothing has shipped until step 4, so steps 1 to 3 are safe to repeat.

## Release radius-skills before radius

The Canvas plugin `radius` ships the three modeling skills of `radius-skills`: `radius-app-model`, `radius-app-plan`, and `radius-app-deploy`. Before a `radius` publish leg creates any ref, it checks that its bundled copies match `radius-skills` byte for byte. If the same run also releases `radius-skills`, the check uses that run's `radius-skills` build. Otherwise it uses the published `radius-skills@<version>` tag, where `<version>` is the version in `plugins/radius-skills/package.json` at the release commit. A difference or a missing tag fails the `radius` release after its release pull request has merged, so release in this order:

1. **Release `radius-skills`.** Run **Release** with **plugin** set to `radius-skills`, merge its release pull request, and [confirm it shipped](#confirm-it-shipped).
2. **Release `radius`.** Run **Release** with **plugin** set to `radius`. Its release pull request now starts from a `main` that records the released `radius-skills` version. Alternatively, leave **plugin** empty to release both in one run.
3. **Point both catalogs at the stable `radius-skills`.** After each stable `radius-skills` release, open a pull request that sets `source.ref` to `radius-skills@<version>` in both `.github/plugin/marketplace.json` and `.claude-plugin/marketplace.json`. `pnpm run version:check` fails when the two catalogs name a different `source.path` or `source.ref` for a plugin.

Every pull request that changes `plugins/radius-skills/skills/`, `plugins/radius-skills/shared/`, `plugins/radius-skills/layout.mjs`, or `plugins/radius-skills/assemble.mjs` must add changesets for both plugins, so a skill change is never pending for only one of them.

### Check the modeling skill parity

Run the same check that the release workflow runs. From a checkout of the release branch (`changeset-release/main`), build both plugins and compare the bundle with the local `radius-skills` build:

```bash
pnpm install --frozen-lockfile
pnpm --filter radius-skills run build
pnpm --filter @radius-project/adapter-canvas run build
node scripts/skills-parity.mjs --bundle .artifacts/radius/skills \
  --reference .artifacts/radius-skills/skills
```

If the release does not include `radius-skills`, also compare the bundle with the published tag that the workflow uses:

```bash
version="$(node scripts/version.mjs --plugin radius-skills)"
git fetch --no-tags origin "refs/tags/radius-skills@${version}:refs/tags/radius-skills@${version}"
node scripts/skills-parity.mjs --bundle .artifacts/radius/skills \
  --ref "radius-skills@${version}"
```

The script prints the skills that match, or lists each file that differs, is missing, or is on one side only, and exits with status 1. If the tag is missing or the skills differ, do not merge the `radius` release pull request. Release `radius-skills` first, or release both in one run.

To compare two releases that are already published, use git alone. Set `A` to the `radius` version and `B` to the `radius-skills` version, for example `A=0.7.0 B=0.1.0`. Each tag names an orphan commit that publishes the plugin at `plugins/<plugin>/`, so equal tree IDs mean equal skill folders:

```sh
git fetch --no-tags origin "refs/tags/radius@$A:refs/tags/radius@$A" \
  "refs/tags/radius-skills@$B:refs/tags/radius-skills@$B"
for s in radius-app-model radius-app-plan radius-app-deploy; do
  test "$(git rev-parse "radius@$A:plugins/radius/skills/$s")" = \
       "$(git rev-parse "radius-skills@$B:plugins/radius-skills/skills/$s")" || echo "differs: $s"
done
```

The loop prints nothing when the three skill folders match. A tree ID also covers file modes, which `skills-parity.mjs` ignores, so a difference here that the script does not report is a file mode difference.

## Confirm it shipped

The workflow run summary lists every ref it wrote. To check independently:

```bash
gh release view "radius@<version>"
git ls-remote origin "refs/tags/radius@<version>" \
  "refs/heads/releases/radius/v<version>"
```

A stable release publishes exactly one tag, `radius@<version>`, and it points at the artifact commit that `releases/radius/v<version>` holds. Each released plugin gets its own release carrying two static asset names: `<plugin>-plugin.tar.gz` and `<plugin>-plugin.spdx.json`. CI downloads and compares both, then requires the branch, tag, published release, and asset set to verify together before it reports success. Every install branch is also checked to be a zero-parent orphan commit that GitHub signed. Then install or update the plugin from the marketplace and confirm it reports the new version.

Every commit targeted by a release tag should report `verified: true`, attributed to the release GitHub App. The generated tags are lightweight refs, so verification belongs to their target commit. Confirm it from the command line with:

```bash
gh api "repos/{owner}/{repo}/commits/$(git rev-parse "refs/tags/radius@<version>")" \
  --jq .commit.verification
```

## Update the Awesome Copilot listing

After confirming that the stable release shipped, open a pull request in [`github/awesome-copilot`](https://github.com/github/awesome-copilot) to update each released plugin already listed there. Publishing here does not automatically update that marketplace. Use [github/awesome-copilot#3966](https://github.com/github/awesome-copilot/pull/3966), which updated Radius from `0.1.1` to `0.2.0`, as an example.

1. **Resolve the published artifact commit.** Use the commit targeted by the release tag, not the source or release-PR merge commit. For Radius, run `git ls-remote origin "refs/tags/radius@<version>" "refs/tags/radius@<version>^{}"` from this repository; use the peeled `^{}` commit if the tag is annotated, otherwise the tag ref's SHA.
2. **Update the existing entry in `plugins/external.json` in `github/awesome-copilot`.** Set `version` to `<version>`, `source.ref` to `radius@<version>`, and `source.sha` to the full 40-character artifact commit SHA. Keep `source.repo` as `radius-project/ai-extensions` and `source.path` as `plugins/radius`. Substitute the released plugin's name if updating another listing.
3. **Regenerate and check the marketplace output.** Follow that repository's current [contributing guidance](https://github.com/github/awesome-copilot/blob/main/CONTRIBUTING.md#updating-listed-external-plugins-via-pr) and run `npm start` in its checkout. Confirm that the matching entry in `.github/plugin/marketplace.json` has the same version, ref, and SHA, and include both files in the pull request.
4. **Open the version-update pull request against `github/awesome-copilot`'s `main`.** Use a title such as `chore(plugin): update radius plugin to <version>`, link the published GitHub release in the description, and complete the upstream pull request checklist. Follow through on the external-plugin quality checks and review until the update merges.

This updates an existing approved listing; adding a new external plugin follows Awesome Copilot's separate intake process. Do not point the stable listing at `main`, `radius@edge`, or an unpublished version.

## If something fails

Re-run **the same failed run**. Do not push a new commit to force it, and do not create the tags or branches by hand — a human-made ref would be unsigned, and the workflow refuses to reuse an install branch GitHub has not verified. The publish is written to be resumable: it redoes only what did not finish, refuses to overwrite anything already published, and never moves the stable channel back to an older release. A fresh run cannot stand in for the original, because the signed build provenance is tied to the run that produced the artifact.

For a mutable published release, a rerun reconciles assets with `--clobber` before checking them. For any actually immutable release, the workflow reuses its native SBOM and verifies protected assets without modifying them. If that verification fails, fix the problem on `main` and cut the next version.

If the run fails at **Detect a stable release** with `versions no plugin`, the merge did not carry the whole release pull request, so nothing was published and `main` now carries a version that has no release. The event cannot be replayed, so recover by reverting that merge on `main` - which restores the consumed changesets and the previous version - and then repeating [Cut the release](#cut-the-release) from step 1, squashing the merge this time.

If a `radius` run fails at **Check the bundled modeling skills match radius-skills**, the bundled skills do not match the `radius-skills` reference, or the `radius-skills@<version>` tag does not exist. A rerun compares the same commit with the same reference, so it fails again. Recover as for `versions no plugin`: revert the release merge on `main`, release `radius-skills`, and then cut `radius` again.

If a release turns out to be broken, fix it on `main` and cut the next version. Do not rewrite versioned branches or their release tags even while GitHub releases are operating in mutable mode.
