# Plugin packaging and publishing

How the `radius` Copilot plugin and the `radius-skills` plugin are laid out, how the canvas bundle is built from the workspace source, and how CI assembles each plugin into a complete, installable artifact at `.artifacts/<plugin>/` and publishes it at `plugins/<plugin>/` on generated `releases/*` branches without committing build output to `main`.

```mermaid
graph TD
    subgraph Workspace["pnpm workspace (source, tracked)"]
        Core["packages/core<br/>@radius-project/core (src/*.ts)"]
        Shared["packages/adapter-shared<br/>@radius-project/adapter-shared"]
        Canvas["packages/adapter-canvas<br/>@radius-project/adapter-canvas (src/*.ts)"]
        Build["packages/adapter-canvas/build.mjs<br/>(esbuild + assemble)"]
    end

    subgraph PluginSrc["plugins/radius (source, tracked)"]
        Manifest["plugin.json<br/>(Agent Plugins 1.0.0 + canvas metadata)"]
        Readme["README.md"]
        Assets["assets/preview.png"]
    end

    subgraph ExtSrc["extensions/radius (source, tracked)"]
        Pkg["package.json<br/>(type: module, main: canonical Canvas path)"]
        Skills["skills/<br/>(5 Canvas-only SKILL.md trees)"]
        Changelog["CHANGELOG.md<br/>(written by changeset version)"]
    end

    subgraph SkillsSrc["plugins/radius-skills (source, tracked, colocated)"]
        SkillsPkg["package.json + plugin.json<br/>README.md + CHANGELOG.md"]
        Modeling["skills/ + shared/<br/>(3 modeling skills)"]
        Assemble["assemble.mjs + layout.mjs"]
    end

    subgraph Dist[".artifacts/radius (generated, git-ignored)"]
        DistAll["plugin.json + package.json<br/>README.md + skills/ + assets/"]
        CanvasEntry["com.github.copilot/extensions/radius/<br/>extension.mjs (+ .map)"]
    end

    subgraph SkillsDist[".artifacts/radius-skills (generated, git-ignored)"]
        SkillsDistAll["plugin.json + package.json<br/>README.md + LICENSE + skills/"]
    end

    Core -->|workspace:* import| Canvas
    Shared -->|workspace:* import| Canvas
    Canvas -->|entry point| Build
    Build -->|emits bundle| CanvasEntry
    Manifest --> DistAll
    Readme --> DistAll
    Pkg --> DistAll
    Skills --> DistAll
    Assets --> DistAll
    Changelog --> DistAll
    Modeling --> Assemble
    Assemble -->|same 3 skill folders| DistAll
    Assemble -->|same 3 skill folders| SkillsDistAll
    SkillsPkg --> SkillsDistAll
    Dist -->|published verbatim as| PluginPublished["plugins/radius<br/>(external intake root)"]
    SkillsDist -->|published verbatim as| SkillsPublished["plugins/radius-skills"]
```

## Key components

- **`packages/core` (`@radius-project/core`)** — UI-agnostic product logic behind ports. `private`, `main: src/index.ts` (consumed as TypeScript source, not a published package).
- **`packages/adapter-shared` (`@radius-project/adapter-shared`)** — shared adapter utilities (for example, `rad` CLI invocation). Depends on core via `workspace:*`.
- **`packages/adapter-canvas` (`@radius-project/adapter-canvas`)** — the canvas adapter whose entry `src/extension.ts` calls `joinSession` / `createCanvas({ id: "radius" })`. Depends on core and shared via `workspace:*`.
- **`packages/adapter-canvas/build.mjs`** — the esbuild step that bundles the adapter plus its `workspace:*` dependencies into one file, then assembles `.artifacts/radius/`.
- **`plugins/radius/`** — the tracked plugin source and the discovery anchor: `plugin.json`, `README.md`, and the `assets/` tree the canvas contract requires.
- **`extensions/radius/`** — the tracked canvas extension source: `package.json`, the five Canvas-only `skills/`, and the `CHANGELOG.md` Changesets writes beside the package it versions.
- **`plugins/radius-skills/`** — the tracked `radius-skills` plugin in the colocated layout: `package.json`, `plugin.json` without the `canvas` keyword, `README.md`, the `CHANGELOG.md` that Changesets writes, the three modeling skills in `skills/`, the files they share in `shared/`, and `assemble.mjs`, which copies each listed shared file into each skill folder and checks that every folder runs on its own. Its `build.mjs` assembles `.artifacts/radius-skills/`, and the Canvas build calls the same assembler for its bundle.
- **`.artifacts/radius/`** — the generated, installable plugin: both tracked source trees above, the three assembled modeling skills, the Canvas bundle and source map at `com.github.copilot/extensions/radius/`, and a complete `workflows/` copy of `.github/extension/`. Git-ignored, wiped and rebuilt on every build, and published verbatim at `plugins/radius/` rather than under this local name.
- **`.artifacts/radius-skills/`** — the generated `radius-skills` plugin: manifests, readme, license, and the three assembled skill folders. The build also writes `.claude-plugin/plugin.json` from the stamped root `plugin.json` with every field except `$schema`, because Claude Code reads its manifest from there. It has no `workflows/` and no `com.github.copilot/`. Published verbatim at `plugins/radius-skills/`.
- **`.github/plugin/marketplace.json`** — the GitHub Copilot marketplace catalog. Its `radius` entry points installs at `plugins/radius` on `radius@edge`, and its `radius-skills` entry points at `plugins/radius-skills` on `radius-skills@edge`.
- **`.claude-plugin/marketplace.json`** — the second catalog, read by Claude Code and Codex. It lists only `radius-skills`, with a `git-subdir` source that names the same path and ref as the Copilot catalog, and no `version`.
- **`.changeset/config.json`** — Changesets owns released versions. `privatePackages.version` includes private plugins; `privatePackages.tag` is disabled because the workflow creates one scoped tag on the artifact commit instead of running Changesets' all-package source tag scan.
- **`scripts/plugins.mjs`** — the plugin registry: discovers every directory under `plugins/` that pairs a `plugins/<name>/plugin.json` with a `package.json` in `plugins/<name>/` (colocated) or in `extensions/<name>/` (split), fails when both exist, and builds every published ref name from it. It is also the one place that names the layout, exposing `dir`, `extensionDir` (the directory that holds `package.json`), `distDir` (the local `.artifacts/<name>` build output), `packageFile`, `manifestFile`, `changelogFile`, `readmeFile`, and `canvas`, which is true when the manifest has the `canvas` keyword. The single source of the `releases/<plugin>/<channel>`, `<plugin>@edge`, and `<plugin>@<version>` convention; `--json` feeds the workflow matrices and `--env` hands names including `PLUGIN_DIR`, `PLUGIN_DIST`, `PLUGIN_EXTENSION_DIR`, and `PLUGIN_CANVAS` to a job.
- **`scripts/version.mjs`** — derives every other version string from the plugin's `package.json`, the version Changesets owns; `--check` fails CI on drift across all plugins and when the two catalogs name a different `source.path` or `source.ref` for the same plugin, `--set --channel edge` retargets and restamps one plugin's generated edge catalog entry, `--compare` ranks two versions by semver precedence, and `--release-notes` reads that plugin's current Changesets changelog entry. The catalog on `main` is deliberately not derived: only `plugins/<name>/plugin.json` is.
- **`scripts/release-version.mjs`** — invokes Changesets with an argv array for one selected plugin (ignoring the others), then synchronizes all derived manifests. Both stable and snapshot versioning use this boundary.
- **`scripts/release-plan.mjs`** — classifies a merged release PR from git facts: a plugin is released only when its package version changed from the first parent and the matching changelog heading was added in the same diff.
- **`scripts/validate-plugin-dist.mjs`** — validates the generic artifact contract before attestation or push: matching names and versions, the exact source commit, README, license, manifest-declared paths, path confinement, no symlinks, a `SKILL.md` within the 500-line Agent Skills limit in every skill directory (the limit Awesome Copilot's listing gate enforces), and skill folders that run on their own, checked with the `checkSkillFolder` function from `plugins/radius-skills/assemble.mjs`. For a plugin keyworded `canvas` it also enforces the served external-intake manifest, gallery preview, canonical runtime entry, and complete workflow assets, and rejects `.claude-plugin/`. For any other plugin it rejects `workflows/` and `com.github.copilot/`, and requires `.claude-plugin/plugin.json` to be the only file in `.claude-plugin/` and to hold the same JSON as `plugin.json` without `$schema`. The built and source manifests must agree on the keyword.
- **`scripts/skills-parity.mjs`** — compares the three modeling skill folders in a Canvas bundle with a `radius-skills` build or with the tree at a `radius-skills@<version>` tag, byte for byte. A `radius` release runs it before it creates any ref.
- **`scripts/skills-changesets.mjs`** — fails a pull request that changes `plugins/radius-skills/skills/`, `plugins/radius-skills/shared/`, `plugins/radius-skills/layout.mjs`, or `plugins/radius-skills/assemble.mjs` without adding changesets for both `radius-skills` and `radius`.
- **`.github/workflows/build.yml`** — the reusable build: shared checks run once and upload a gate artifact; requested plugins resolve their checked-out full source SHA, bake it into generated workflow fetch/action references and package metadata, then upload disjoint `plugin-dist-<plugin>` artifacts. Publishers require the gate plus their own artifact. The Windows job also runs the `radius-skills` artifact tests, and a separate job with no secrets runs a hash-pinned Claude Code CLI with `claude plugin validate --strict` on the built `radius-skills` directory and on `.claude-plugin/marketplace.json`. In the plugin directory, Claude Code validates `.claude-plugin/plugin.json` against its manifest schema and checks each skill's `SKILL.md` for a frontmatter block.
- **`.github/workflows/changesets.yml`** — non-blocking pull request feedback from the Changesets Action v2 `pr-status` and `pr-comment` sub-actions. The read-only status job inspects pull request files; a separate job owns the pull request write token and only publishes the generated comment. One more read-only job runs `scripts/skills-changesets.mjs` from the trusted base checkout and fails a pull request that changes the modeling skills without changesets for both plugins.
- **`.github/workflows/publish.yml`** — the rolling **edge** channel: on every push to `main`, publishes each plugin's assembled tree to its own `releases/<plugin>/edge` branch and `<plugin>@edge` tag. It adds `.github/extension/` only when `PLUGIN_CANVAS=true`.
- **`.github/workflows/release.yml`** — the **stable** channel: a manual dispatch (optionally naming one plugin) runs `changesets/action` to open a scope-labelled release PR; merging it resolves the exact release plan from the version diff, validates each plugin, publishes its zero-history install branch, places its one `<plugin>@<version>` tag on that branch's commit, cuts the GitHub release and assets from that tag, verifies their downloaded bytes, and requires the whole release to verify. Immutable-release enforcement is opt-in.

## How it works

### 1. The plugin layout: tracked source vs. generated build output

The repository is a [pnpm](https://pnpm.io/) workspace monorepo (`pnpm-workspace.yaml` lists `packages/*`, `extensions/*`, and `plugins/*`). All workspace packages are `private`; the canvas adapter pulls in the core and shared packages through the `workspace:*` protocol rather than from a registry.

Plugin **source** is split in two, the way [`github/awesome-copilot`](https://github.com/github/awesome-copilot) splits it: `plugins/radius/` carries the Agent Plugins manifest, readme, and gallery assets, while `extensions/radius/` carries the canvas extension package and its skills. `plugins/` stays the discovery anchor — a directory there becomes shippable once both halves exist. The **installable** plugin is assembled from both into `.artifacts/radius/`, which is git-ignored, and is published verbatim only at `plugins/radius/` on a release branch:

| Path                                                                   | Origin          | Tracked? | Purpose                                                    |
|------------------------------------------------------------------------|-----------------|----------|------------------------------------------------------------|
| `plugins/radius/plugin.json`                                           | source          | yes      | [Agent Plugins 1.0.0](https://agent-plugins.org) manifest. |
| `plugins/radius/README.md`                                             | source          | yes      | Plugin documentation.                                      |
| `plugins/radius/assets/`                                               | source          | yes      | `preview.png`, which the canvas contract requires.         |
| `extensions/radius/package.json`                                       | source          | yes      | Extension package metadata and canonical `main`.           |
| `extensions/radius/skills/`                                            | source          | yes      | The five skill trees (`SKILL.md` plus `references/`).      |
| `extensions/radius/CHANGELOG.md`                                       | Changesets      | yes      | Release notes, written beside the package it versions.     |
| `.artifacts/radius/`                                                   | built           | no       | The complete installable plugin; git-ignored.              |
| `.artifacts/radius/com.github.copilot/extensions/radius/extension.mjs` | built (esbuild) | no       | The canonical Canvas bundle, plus its `.map`.              |
| `.artifacts/radius/workflows/`                                         | copied          | no       | Complete `.github/extension/` templates, actions, scripts. |

The split is a source-only concern on `main`: `extensions/radius/` remains canvas source, while generated release branches omit that repository-root directory and publish the assembled install unit only at `plugins/radius/`. That is why the build cannot assemble in place, and why `.artifacts/` exists at all.

`radius-skills` uses the **colocated** layout instead: everything is in `plugins/radius-skills/`, which is also its pnpm package. `scripts/plugins.mjs` reads its version from `plugins/radius-skills/package.json` and its release notes from `plugins/radius-skills/CHANGELOG.md`, and fails if a plugin has a `package.json` in both `plugins/<name>/` and `extensions/<name>/`. `plugins/radius/` has no `package.json`, so pnpm does not treat it as a package.

| Path                                                  | Origin     | Tracked? | Purpose                                                                |
|-------------------------------------------------------|------------|----------|------------------------------------------------------------------------|
| `plugins/radius-skills/package.json`                  | source     | yes      | Package metadata, `build` and `test:artifact` scripts, version source. |
| `plugins/radius-skills/plugin.json`                   | source     | yes      | Agent Plugins 1.0.0 manifest without the `canvas` keyword.             |
| `plugins/radius-skills/skills/`                       | source     | yes      | `radius-app-model`, `radius-app-plan`, and `radius-app-deploy`.        |
| `plugins/radius-skills/shared/`                       | source     | yes      | Scripts that `layout.mjs` copies into each skill's `scripts/` folder.  |
| `plugins/radius-skills/CHANGELOG.md`                  | Changesets | yes      | Release notes, written beside the package it versions.                 |
| `.artifacts/radius-skills/`                           | built      | no       | The installable plugin: manifests, readme, license, and `skills/`.     |
| `.artifacts/radius-skills/.claude-plugin/plugin.json` | built      | no       | The stamped root `plugin.json` without `$schema`, for Claude Code.     |

Installers copy one skill folder at a time and never install npm dependencies, so each assembled skill folder must run on its own. The assembler copies a real file for each shared script, and `validate-plugin-dist.mjs` runs the same `checkSkillFolder` check on every skill folder of every built plugin: no symbolic links, and no import other than a `node:` built-in or a file in the same skill folder.

The plugin manifest hardcodes the external Canvas contract consumed by [Awesome Copilot intake](https://github.com/github/awesome-copilot/blob/main/CONTRIBUTING.md#adding-external-plugins): `extensions.com.github.copilot.logo` is `assets/preview.png`. This canonical namespace object also conforms to the Agent Plugins 1.0.0 schema. The build copies that metadata without transforming it; only the release version changes. `com.github.copilot/extensions/radius/extension.mjs` is the compiled runtime entry point, and the root `package.json#main` names that exact file.

### 2. The build: bundling the workspace, then assembling `.artifacts/`

`pnpm run build` delegates to `packages/adapter-canvas/build.mjs`, which invokes esbuild with:

- **entry** `packages/adapter-canvas/src/extension.ts`,
- **outfile** `.artifacts/radius/com.github.copilot/extensions/radius/extension.mjs`,
- **format** `esm`, **target** derived from `.node-version`,
- **minify** with `keepNames` and an external source map, and
- **external** `@github/copilot-sdk` (and `/extension`) — the loader resolves the SDK at runtime, so it is never bundled.

esbuild transpiles the TypeScript core and inlines the `workspace:*` dependencies, producing a single self-contained `extension.mjs` (~700 KB minified). This file is the reason a build step is unavoidable: the plugin cannot ship hand-authored source because the canvas imports the **TypeScript** core via `workspace:*`, which must be transpiled and inlined first.

The script then uses esbuild's `copy` loader to place `plugin.json`, `README.md`, and `assets/` from the plugin directory, and `package.json`, `skills/`, and any `CHANGELOG.md` from the extension directory at the artifact root; it calls the `radius-skills` assembler to add the three modeling skills to `skills/`; it adds the repository `LICENSE` and copies the complete `.github/extension/` tree to `.artifacts/radius/workflows/`. It writes the full checked-out source SHA to `package.json#radiusSourceRef` and compiles that same value into the workflow generator: remote template fetches and every first-party composite-action `uses:` resolve the commit that produced the plugin, never `main`, `edge`, or `latest`. Both the Node bundle and nested browser/resolver builds emit esbuild metafiles; their complete input union drives `THIRD-PARTY-NOTICES.txt`, including packages such as `yaml` that do not appear in the browser-only graph. The generic dist validator checks names, versions, the Agent Plugins manifest schema, source SHA, workflow assets, `package.json#main`, the canonical Canvas entry, the fixed `skills/` location, self-contained skill folders, README, license, confinement, and symlinks before upload or publication.

`pnpm --filter radius-skills run build` runs `plugins/radius-skills/build.mjs`, which uses only Node built-ins. It copies the manifests, readme, any changelog, and the repository `LICENSE`, writes a `package.json` with only the name, version, and `radiusSourceRef`, writes `.claude-plugin/plugin.json` from the stamped `plugin.json` with every field except `$schema`, and assembles `skills/`. It transforms nothing. The root `pnpm run build` builds `radius-skills` and the Canvas.

The whole of `.artifacts/` is git-ignored so `main` never carries large generated files that would cause constant merge conflicts. Because the tree is wiped and rebuilt on every run, the build first asks `git ls-files` whether anything tracked lives there and refuses to wipe it if so — a build can never delete source.

### 3. The publish: shipping the assembled tree on `releases/*`

Because `.artifacts/` is git-ignored and the marketplace installs only git-tracked files with no build step, it would never ship from `main`. Two workflows close that gap, and both delegate the build to `build.yml` so the artifact they publish came from one run of one set of checks.

| Channel    | Workflow      | Trigger                                    | Version                     | Refs written                                                                                                            |
|------------|---------------|--------------------------------------------|-----------------------------|-------------------------------------------------------------------------------------------------------------------------|
| **edge**   | `publish.yml` | every push to `main`                       | `0.1.0-edge-<short-sha>`    | `releases/<plugin>/edge` + `<plugin>@edge`, force-replaced after rejecting stale reruns.                                |
| **stable** | `release.yml` | manual dispatch, then the release PR merge | whatever Changesets decided | versioned `releases/<plugin>/v<version>` + its one `<plugin>@<version>` tag; rolling `releases/<plugin>/latest` branch. |

Every published ref is namespaced by plugin name — `releases/<plugin>/<channel>` for branches, `<plugin>@edge` for the rolling preview tag, and Changesets' `<plugin>@<version>` for a release. A stable release publishes that one tag and points it at the orphan artifact commit, so the tag, the branch, and the GitHub release cut from it all resolve to the same installable tree. Both workflows fan out over `scripts/plugins.mjs --json`, so a new plugin directory joins the matrix without editing a workflow, and each plugin's refs, GitHub release and dispatch are independent of every other plugin's.

The stable channel follows [Changesets v3](https://changesets.dev/guide/versioning-and-publishing), but it does not run `changeset git-tag`: that command scans every eligible package and is unsafe inside an independent plugin matrix. A maintainer dispatches `release.yml`; `scripts/release-version.mjs` scopes `changeset version`, and the v3-compatible Changesets Action v2 opens the PR through the repository automation GitHub App. A second scope cannot overwrite an open release PR. On merge, `scripts/release-plan.mjs` admits only package versions and changelog headings newly added by that merge. Each publish leg then reproduces Changesets' `<package>@<version>` tag name for that plugin only. The `radius` leg first runs the modeling skill parity check: against the `plugin-dist-radius-skills` artifact when the same run releases `radius-skills`, and otherwise against the verified `radius-skills@<version>` tag, where `<version>` comes from `plugins/radius-skills/package.json` at the release commit. A mismatch or a missing reference fails the leg before it writes a ref, so `radius-skills` is released first.

Edge runs are automatic and push-only. `publish.yml` passes the triggering `main` SHA and all discovered plugins to one `build.yml` call. Each build leg adds an ephemeral patch changeset for its plugin and runs the same scoped version wrapper with `--snapshot edge`, so another plugin's pending changesets cannot affect it. `snapshot.prereleaseTemplate` suffixes the calculated version with the seven-character source SHA. Neither synthetic changesets nor snapshot rewrites are committed.

Neither workflow pushes to `main`: its ruleset grants GitHub Actions no bypass. The version bump reaches `main` the same way every other change does — as a reviewed pull request.

```mermaid
graph TD
    Main["main branch<br/>(source, no build output)"]

    subgraph PrepWF["release.yml — prepare (manual dispatch)"]
        VersionPR["changeset version<br/>changelog + versions<br/>open the release pull request"]
    end

    subgraph DetectWF["release.yml — detect (release PR merged)"]
        Decide{"same-repo Bot PR?<br/>expected branch?"}
        Source["resolve exact merge SHA"]
    end

    Main --> VersionPR
    VersionPR -->|a maintainer merges it| Decide
    Decide -->|no| Nothing["do nothing"]
    Decide -->|yes| Source

    subgraph BuildWF["build.yml (reusable)"]
        Checks["shared checks once<br/>upload build-gate"]
        Resolve["plugin matrix<br/>scoped stable or edge version"]
        Artifact["resolve full source SHA<br/>bundle .github/extension<br/>validate .artifacts/ + native pnpm SBOM<br/>upload plugin-dist-plugin + plugin-sbom-plugin"]
    end

    Main -->|edge push SHA| Checks
    Source -->|stable source SHA| Checks
    Checks --> Resolve --> Artifact

    subgraph EdgeWF["publish.yml"]
        EdgePush["attest provenance + SBOM<br/>reject stale source<br/>signed orphan commit<br/>move edge refs"]
    end

    subgraph RelWF["release.yml — artifact"]
        RelPush["deterministic package<br/>attest provenance + SBOM<br/>push zero-history tree<br/>tag plugin@version on it<br/>draft release + assets, then publish<br/>download and compare bytes<br/>verify completion"]
    end

    Artifact --> EdgePush
    Artifact --> RelPush

    EdgePush --> Edge["releases/plugin/edge + plugin@edge<br/>(rolling prerelease)"]
    RelPush --> Pinned["releases/plugin/v&lt;version&gt;<br/>+ plugin@&lt;version&gt; tag<br/>(versioned orphan)"]

    Edge -->|source pins path + ref| MP[".github/plugin/marketplace.json"]
    MP -->|install from the app| Install["GitHub Copilot app<br/>installs complete plugin"]
```

Each published branch is an **orphan**: it shares no history with `main` and contains only `plugins/<plugin>/`, the Copilot marketplace catalog, and for a Canvas plugin `.github/extension/`. The publish workflows add `--path .github/extension` only when `PLUGIN_CANVAS=true`, and `verify-artifact` requires the tree for a Canvas plugin and rejects it for any other plugin. For any other plugin, `verify-artifact` also requires `plugins/<plugin>/.claude-plugin/plugin.json` to be the only file in its directory and to hold the same JSON as `plugins/<plugin>/plugin.json` without `$schema`, and it rejects `plugins/<plugin>/.claude-plugin/` for a Canvas plugin. The plugin root is the complete install unit; a Canvas plugin's internal `com.github.copilot/`, `skills/`, and `workflows/` directories remain beneath `plugins/<plugin>/`. For a Canvas plugin, the root `.github/extension/` tree preserves canonical workflow paths on the self-contained artifact branch and must match the plugin's bundled `workflows/` tree by relative path and Git blob SHA. Generated cross-repository `uses:` paths resolve that canonical path from the immutable source commit recorded by the plugin, not from the orphan commit. [`scripts/verified-git.mjs`](../../scripts/verified-git.mjs) maps `.artifacts/<plugin>/` to `plugins/<plugin>/` and asks the Commits API for a commit with no parents, so unrelated repository source cannot reach the published tree and there is no history to inherit. Verification also requires `package.json#radiusSourceRef` to equal the source recorded by the commit message and rejects a parented or unsigned commit.

Nothing is committed or tagged on the runner. A runner holds no signing key, so every commit and ref this pipeline publishes goes through the GitHub API as the repository automation App. GitHub signs the commits, while the Git tag-object API leaves an App-created annotated tag unsigned. The pipeline therefore writes lightweight tag refs only after GitHub verifies their target commit, and verifies that target again before reusing a tag. Existing signed annotated tags are accepted only when both the tag object and its target commit are verified. Reusing an install branch also re-checks its commit, so a branch left by older automation cannot keep publishing an unsigned commit. The cost is that a branch and a tag no longer move in one atomic push: the branch every install reads lands first, and a rerun reconciles a failure in between.

The trade-off is deliberate: a clone of a published branch contains the plugin artifact, its workflow/action assets, and its catalog, but no monorepo source, node_modules, or history. The exact source SHA lives in both the commit message and built package metadata. Because the edge refs are replaced wholesale each run, superseded bundles become unreferenced objects rather than permanent repository growth.

A release publishes one branch, `releases/<plugin>/v<version>`, whose catalog points `source.ref` at itself. The deterministic tarball contains the complete bundled copy under the plugin's `workflows/` directory. Checks, deterministic tar/zip packaging, native pnpm SBOM generation, validation, and attestation finish before the first push. A retry reconstructs the expected orphan tree and reuses an existing versioned branch only when its tree ID, source pin, workflow copy, and zero-parent invariant match, then reconciles the release tag, the GitHub release, and its asset bytes. Because the one tag is written before the release is published, completion is proved rather than marked: `verify-completion` must still resolve the branch, the tag on its commit, the published release, and its exact asset set together.

GitHub immutable releases are optional. By default, the release remains mutable and a retry reconciles assets with `gh release upload --clobber`. Setting repository variable `REQUIRE_IMMUTABLE_RELEASES=true` activates two fail-closed checks (before PR creation and before publication), requires Administration read on the GitHub App, and requires the published release response to report `immutable: true`. Both modes use draft-first publication; an immutable retry reuses the published native SBOM rather than regenerating pnpm's run-specific document.

The SBOM is native [`pnpm sbom`](https://pnpm.io/cli/sbom) output filtered to the selected plugin. The plugin declares its build adapter as a workspace `devDependency`, so inlined browser packages are present while pnpm retains ownership of document identity, package IDs, timestamps, licenses, and checksums.

`build.yml` generates it beside the bundle and uploads it as its own artifact, so both channels inventory the same build. Placement is load-bearing rather than incidental: pnpm records the workspace's current version as the SBOM's root package, and for edge that version exists only in the build workspace, stamped there by the snapshot step. Generating the document in a publishing job would inventory the unstamped version and describe something other than the artifact it accompanies. It stays out of the dist artifact because that tree is published verbatim as the install branch, and the SBOM describes the release rather than forming part of what gets installed. Stable uploads it as a release asset; edge has no release to attach it to, so it is recorded as an SBOM attestation over the published files and retrieved with `gh attestation verify`.

### 4. The install: resolving the complete artifact

`.github/plugin/marketplace.json` pins the plugin `source` to the object form:

```json
"source": {
  "source": "github",
  "repo": "radius-project/ai-extensions",
    "path": "plugins/radius",
    "ref": "radius@edge"
}
```

The Copilot catalog exposes two plugin identities, `radius` and `radius-skills`, each with its own `source`. Each `source.ref` on `main` selects that plugin's default channel: it pins the rolling `edge` tag during the preview period and changes to a specific `radius@<version>` release ref when stable becomes the default. There is no `latest` tag: Awesome Copilot requires immutable, versioned releases, so the default channel always names one released version rather than a moving alias. The edge publisher rewrites its generated catalog copy back to `edge`, while the stable publisher points each generated catalog at its own release branch, so changing the default does not remove either explicit install target. In every case `path` points at the assembled `dist/` rather than the source directory. Because the Radius canvas can only be hosted by the GitHub Copilot app, the plugin is installed from the app: select **Customize** in the side menu, select **Plugins**, search for `radius`, and install the plugin. Restart your Copilot session so the skills and Radius Canvas become available. After installation, use the plugin's three-dot menu to update or uninstall it.

Claude Code and Codex read `.claude-plugin/marketplace.json` instead. It lists only `radius-skills`, because only GitHub Copilot clients load a Canvas extension, and it uses the `git-subdir` source form:

```json
"source": {
  "source": "git-subdir",
  "url": "https://github.com/radius-project/ai-extensions.git",
  "path": "plugins/radius-skills",
  "ref": "radius-skills@edge"
}
```

When they install `radius-skills`, Claude Code reads `.claude-plugin/plugin.json`, and GitHub Copilot CLI and Codex read the root `plugin.json`. This was verified with isolated installs of Claude Code 2.1.327, Codex 0.169.0, and Copilot CLI 1.0.120. This catalog has no `version` field, and no release script writes one. `pnpm run version:check` fails when the two catalogs name a different `source.path` or `source.ref` for the same plugin, so they always install the same tree. After each stable `radius-skills` release, a pull request points both catalogs at `radius-skills@<version>`.

To pin a specific release instead of tracking edge, add the marketplace at that release's ref — `marketplace add radius-project/ai-extensions#releases/radius/v<version>` or `#radius@<version>`, which name the same orphan commit — whose catalog points `source.ref` at itself.

The repository marketplace and Awesome Copilot intake both resolve `plugins/radius` from the published ref. That one self-contained root contains `plugin.json`, `package.json`, `assets/preview.png`, `com.github.copilot/extensions/radius/extension.mjs` with its source map, the five Canvas-only skills, and the three modeling skills from `radius-skills`.

## Notable details

- **Skills and canvas stay in lockstep.** Both come from the same `main` commit tree that the build job checked out, so a PR that updates a skill and a PR that updates canvas code both land on the published branch together. There is no way for the shipped skills to lag the shipped bundle.
- **The two plugins ship the same modeling skills.** Both builds call one assembler, a pull request that changes the skill sources must add changesets for both plugins, and a `radius` release fails unless its bundled modeling skills match `radius-skills` byte for byte.
- **Published branches are generated — never hand-edit them.** `releases/<plugin>/edge` is force-recreated on every merge; `releases/<plugin>/v<version>` is created once and never moved. `main` remains the single source of truth.
- **Plugin versions are derived everywhere.** Changesets writes each plugin package version and `scripts/version.mjs` derives its manifest. The catalog on `main` is left alone by a release; each publish stamps the version into the throwaway catalog copy it ships. The shared marketplace `metadata.version` is independently managed and is never rewritten by one plugin's release.
- **Release branches are orphaned and retryable.** Every edge and versioned branch points to a GitHub-signed zero-parent commit. Versioned branches and their release tags are never force-pushed; mutable releases reconcile assets, while enforced immutable releases compare protected assets.
- **Every published bundle is attested and inventoried.** [`actions/attest`](https://github.com/actions/attest) records provenance for every edge-tree file. Stable provenance names the deterministic tarball as its subject, and a standard SBOM attestation binds that subject to native pnpm SPDX output. Attestation runs before the first push.
- **The publish gates on the same checks as CI.** `version:check`, `typecheck`, `lint`, `format:check` and `test` all run in `build.yml` before the bundle is assembled, so a broken build never publishes; on failure, the published refs keep pointing at the last good artifact.
- **Ordering is explicit.** Edge queues whole runs with `queue: max` and builds each triggering push SHA, then rejects a manually rerun stale SHA before moving the branch and tag. A rewritten `main` may leave the recorded edge source reachable through another ref after removing it from current branch history, so edge tests membership in `origin/main` and allows only the current tip to rebaseline; unrelated divergence still fails. Stable queues manual dispatches and release-PR merge events, builds the exact merge SHA, and completes the versioned branch, its tag, and the published release with its assets. Nothing about a stable release rolls forward, so ordering between releases is GitHub's own: the release is published with `make_latest: legacy`, which ranks Latest on version and date. Edge ordering comes from queue order and git ancestry, never from version precedence: two edge builds sharing a base version differ only by a commit SHA, which sorts lexically rather than chronologically. Nothing consumes that precedence — installs resolve the moving `edge` ref — so it is deliberately not part of the edge contract.
- **Changeset feedback is non-blocking and privilege-separated, with one blocking rule.** The status job reads pull request files without executing repository code or receiving write access. The modeling skill rule fails a pull request that changes `plugins/radius-skills/skills/`, `plugins/radius-skills/shared/`, `layout.mjs`, or `assemble.mjs` without changesets for `radius-skills` and `radius`. Its job runs the base branch's script with `contents: read`, fetches the pull request head only as Git objects, and does not honor the `pr:no-changeset` label. The comment job has no checkout and receives only the generated comment body plus `pull-requests: write`; release pull requests are exempt because their changesets have already been consumed. The `pr:no-changeset` label skips the status job and rewrites the comment as a waiver, and `labeled`/`unlabeled` are workflow triggers so applying it takes effect without another push.
- **Release pull requests run CI.** The Changesets version action uses a short-lived token from the repository automation GitHub App rather than `GITHUB_TOKEN`, so its pull request triggers the normal `pull_request` build.
- **`build.yml` also uploads the bundle as a read-only CI artifact** for per-PR inspection; only `publish.yml` and `release.yml` write to the published refs.
- **Canvas activation is a separate concern.** This pipeline guarantees a complete, installable plugin. Whether the installed plugin's `extensions` are auto-discovered and the canvas registered is a GitHub App behavior, tracked outside this packaging/publishing flow. See [`docs/design/2026-07-canvas-bundle-publishing.md`](../design/2026-07-canvas-bundle-publishing.md) for the design and scope.
