---
name: radius-app-graph
description: Build and visualize the Radius application graph for a repository. Use when the user asks to see, build, refresh, or compare the application graph (single branch or PR diff mode), or when they want to understand the resources in their Radius app.
---

# Radius — App Graph

Build and display the Radius application graph for a repo. The graph is assembled from `app.bicep` with the same `rad app graph <app.bicep> --include-icons` path used by the Radius CLI, then rendered in the `radius` canvas using React Flow.

## Execution boundary

- When graph rendering ends in failure and recovery stops, use the `radius-report-issue` skill to offer a report to the Radius team. State that the user can review the issue before submission. Do not collect extra diagnostics until they agree, and require separate explicit permission to submit the reviewed draft. A graph waiting for its model-authoring handoff is not a terminal failure.
- Never invoke `rad` or `rad.exe` directly from PowerShell, a shell, a subprocess, or a delegated agent. Do not ask another agent to run or troubleshoot the CLI.
- Perform every Radius graph operation through the Radius canvas or its tools. For interactive graphs, open `canvasId: "radius"` with `instanceId: "radius-panel"`, pass the current session repository as `repo` in `owner/repo` form, and treat the current Copilot worktree branch as the graph branch. For PR-description graph diffs, use `radius_generate_pr_diff_markdown` without opening a Canvas. The Radius extension is the only component allowed to run `rad` internally.
- After opening the canvas, do not inspect the workspace for `app.bicep` or poll `get_graph_resources` to detect a missing model. Do not start missing-model generation independently through the `radius-app-model` skill, `radius_generate_app`, or a delegated agent. You may call `get_graph_resources` once to inspect an already-ready graph for missing source references; if it returns `ready: false`, stop the reference check without waiting or retrying. Continue with any other part of the user's request, or end the turn. When the model is missing, the canvas shows a **Generate model** button and starts modeling only when the user selects it. Do not ask whether to generate one; say once that the user can select **Generate model** or ask you to create the model.
- The extension honors `RADIUS_RAD_BINARY` when it names an existing binary. Otherwise it uses its managed binary at `%USERPROFILE%\.radius\ai-extensions\bin\rad.exe` on Windows or `$HOME/.radius/ai-extensions/bin/rad` on macOS/Linux. On extension load it downloads the managed binary at the plugin's pinned Radius release when absent, and replaces it when it is not that release (offline/API failures keep the installed binary) unless `RADIUS_RAD_SKIP_VERSION_CHECK` is set. It never resolves `rad` from `PATH` or the separate user CLI installation under `.rad/bin`.
- Diagnose graph failures only through the Radius extension log (use extension inspection to locate and read it). Do not reproduce a failure by running `rad` directly.

## When to use this skill

- "Show me the app graph"
- "What resources are in my Radius app?"
- "Compare the graph for PR #N"
- "Refresh the graph after my latest deploy"
- "What changed in the graph between branches?"

## Data flow

1. The canvas looks for `.radius/app.bicep` first, then `app.bicep`, trying the second path only when the first is confirmed absent. When the selected repository and branch both match the authorized current workspace, it reads the saved working-tree model; other selections read a resolved GitHub revision. Missing, empty, or unreadable local files never cause a GitHub fallback. If both model paths are confirmed absent for a graph or planned view, the canvas does **not** generate one directly: it returns `modelMissing` and shows a **Generate model** button. When the user selects it, the canvas returns `needsAppBicep` and hands off to Copilot to run the `radius-app-model` skill and author the definition. A modeling run that is already under way is waited for instead. Empty, unreadable, or invalid definitions produce diagnostics instead of missing-model authoring. App model generation is owned solely by that skill. See [Rendering a branch that has no model yet](#rendering-a-branch-that-has-no-model-yet) for source-selection and graph-diff rules.
2. The shared graph runner inside the Radius extension invokes offline `rad app graph <app.bicep> --include-icons` and writes `app-graph.json` locally. The modeled Bicep path must not pass `--application`: that flag switches the CLI to the deployed-application API and does not write `app-graph.json`. The required `--include-icons` flag embeds the resource icon metadata used by the canvas. The runner honors an existing `RADIUS_RAD_BINARY`; otherwise it uses the managed binary under `~/.radius/ai-extensions/bin`, downloading it when absent and replacing it when it is not the pinned Radius release. It never resolves `rad` from `PATH` or `~/.rad/bin`.
3. `packages/core` converts the `rad` application graph output into the canvas `ApplicationGraphResource` shape and re-adds inbound connections so all views use the same resource model.
4. The graph, planned graph, auto-open graph diff, and `radius_generate_pr_diff_markdown` share graph build coordination; both comparison entry points use the existing `computeGraphDiff` algorithm and tag resources `added | removed | modified | unchanged`. Canvas branch comparisons can include saved workspace edits independently on either matching side. The PR-description tool always resolves the requested base and head branches through GitHub to committed SHAs, pins each model and its supporting config and artifacts to that SHA, and returns both source identities. It never reads workspace edits.
5. Each non-application node can carry a **source-code reference** (`codeReference` → node `codeRef`) that deep-links the node to where the resource is defined or initialized in the repo. The `radius-app-model` skill owns discovering and authoring this metadata; this skill consumes it from `app.bicep`.
6. After deployment, the workflow captures the live deployed graph with `rad app graph -a "$APP_NAME" -o json --include-icons` for deployed-resource status views. The deployed path requires `--include-icons`.

## Rendering features

The renderer ports the production improvements from `radius-project/github-extension@brooke-hamilton/graph-dev`:

- **Diff coloring** — `added` (green), `removed` (red), `modified` (yellow), `unchanged` (grey). Node border + subtle bg fill.
- **Deployment-state styling** — `provisioningState` overrides diff color so a live deploy is visible:
  - `Queued` → dashed grey border, 55% opacity
  - `InProgress` → bold yellow border + yellow fill
  - `Failed` → bold red border + red fill
  - `Succeeded` → falls back to diff coloring
- **Configurable line type** — `radiusRenderGraph(..., { lineType })` accepts React Flow edge types (`default` bezier, `straight`, `step`, `smoothstep`). Legacy aliases (`taxi`, `segments`) map to `smoothstep`. Defaults to `default` (bezier).
- **Source-code links** — a node with a `codeReference` renders a clickable deep link to where the resource is defined/initialized in the repo (path + optional `#L<line>`). See [Source-code references](#source-code-references).

## Source-code references

The `codeReference` on each non-application resource is what makes a graph node link back to its definition/initialization site in the source (e.g. the file that opens the MySQL connection). Generated models store it durably in `app.bicep` as either a current-worktree-relative path or an exact GitHub branch/file URL; the graph consumes that authored metadata.

- The `radius-app-model` skill discovers and authors `codeReference` into `.radius/app.bicep` before publishing the model.
- If a generated graph lacks a reference, repair the model through that skill. Do not treat the instance-scoped `update_source_refs` compatibility action as completion because its changes do not survive rebuilding the graph.

### Missing-reference repair workflow

After the graph canvas is opened and the graph has been built, inspect whether a generated model is missing source-code references:

1. **Get resources needing references** — call the `get_graph_resources` canvas action to retrieve resources missing `codeReference`:

```javascript
invoke_canvas_action({
  instanceId: "radius-panel",
  actionName: "get_graph_resources",
  input: { missingOnly: true }
})
```

If `ready` is `false`, stop the reference check without waiting or retrying, and do not infer that the model is missing. Continue with any other part of the user's request, or end the turn. The canvas will either finish building the existing model or offer **Generate model**. Inspect missing references only in a later turn after the graph is ready. A ready response includes the exact graph context (`repo`, branch fields, `view`, and `contextToken`) plus resources (each with `name`, `type`, `id`). Keep the returned `contextToken`; it prevents references discovered for one repo, branch, or graph view from being applied to another.

1. If the action returns any resources, run the `radius-app-model` skill as a repair of the existing model. That skill owns categorization, source discovery, line selection, validation, and atomic publication of the repaired `app.bicep`.
2. Rebuild the graph and call `get_graph_resources` again. Completion requires an empty missing-resource list from the rebuilt `app.bicep`.

## How to invoke

For an interactive request to see, build, refresh, or compare the application graph, **open the canvas straight to the graph view**:

```javascript
open_canvas({
  canvasId: "radius",
  instanceId: "radius-panel",
  input: { page: "graph", repo: "<owner/repo>" }
})
```

For an interactive branch comparison, including a PR's branches:

```javascript
open_canvas({
  canvasId: "radius",
  instanceId: "radius-panel",
  input: { page: "graph-diff", repo: "<owner/repo>", baseBranch: "main", headBranch: "<pr-branch>" }
})
```

For a graph diff to embed in a PR description, call `radius_generate_pr_diff_markdown` with explicit `repo`, `baseBranch`, and `headBranch` only when the user asks for an application graph diff. The tool reads the commits currently pushed to GitHub. An unpublished branch cannot be compared; a published branch with unpushed changes is compared at its current pushed SHA. If the normal PR workflow already authorizes pushing the intended head, complete that push before requesting the diff. Do not push solely to obtain a diff. The interactive Canvas comparison can still use saved worktree edits.

The tool returns `Base source` and `Head source` as `repo@SHA` when resolved and labels unresolved refs separately. Typed consumers also receive `sources.base` and `sources.head`, with the requested branch in `ref`, the commit SHA in `revision` when resolved, and the selected `definitionPath`. Use the exact returned `textResultForLlm` at the top of the PR description only when it contains a diff; do not prepend source metadata to that Markdown. If the tool reports an unavailable diff or fails, create any separately requested PR without a graph section, report the reason, and do not open the graph-diff Canvas or start authoring to manufacture committed models.

> **Canvas not opening?** If the Radius panel does not appear even though this skill and the Radius plugin are installed, reload extensions (or restart the app) and try again.

After `open_canvas` succeeds, do not poll the graph, search for `app.bicep`, or start missing-model generation yourself. Call `get_graph_resources` at most once if the ready graph needs a missing-reference check. If the response is not ready, stop the reference check without waiting or retrying. Continue with any other part of the user's request, or end the turn. The canvas renders an existing model immediately, or offers **Generate model** when the model is missing.

The canvas will:

- Build the graph from the saved `.radius/app.bicep` or `app.bicep` in the matching workspace, or from the model on the selected GitHub branch for another repository or branch.
- Use `rad app graph <app.bicep> --include-icons` as the modeled graph assembly source of truth, matching the CLI model instead of maintaining a separate parser. Do not pass `--application` with a Bicep file for the modeled graph.
- Show that no application model exists (`modelMissing`) when no app definition can be read for the graph selection. It does not infer one from the repo: when the user selects **Generate model**, it hands off to Copilot to generate one with the `radius-app-model` skill, then refreshes the graph. See [Rendering a branch that has no model yet](#rendering-a-branch-that-has-no-model-yet) for where the model must be available.

## Rendering a branch that has no model yet

For graph and planned views, when no `.radius/app.bicep` or `app.bicep` can be read for the selection, the canvas offers **Generate model**. When the user selects it, the canvas returns `needsAppBicep` and hands off to Copilot to author one with the `radius-app-model` skill. That skill models the working tree. Where the canvas reads the model depends on both the selected repository and branch:

- **Repository and branch match the current workspace:** saving `.radius/app.bicep` or `app.bicep` to disk is enough to preview the graph. Graph and planned views, and the matching side of a graph diff, prefer this saved model. No commit or push is required. Unsaved editor-buffer changes are not read by the model loader.
- **Repository or branch differs from the current workspace:** the canvas reads the selected branch on GitHub. Its model must describe that branch's code and already be committed and pushed there; a local-only commit is not enough. Publishing is a separate step, not a requirement for a current-workspace preview. Prefer opening a pull request into the target branch rather than committing directly to it, and never push a generated model straight to a protected branch such as `main` without the user's explicit confirmation.

The selected source lookup tries `.radius/app.bicep`, then `app.bicep` only after confirmed absence of the preferred path. Deleting both local model paths makes a matching workspace selection report a missing model even if GitHub still has an older committed model. An empty or unreadable preferred file does not select the root model or another source. Invalid nonempty Bicep retains the compiler diagnostic; it is not treated as absence.

Canvas graph diffs apply this source policy independently to the explicit base and head selections. A confirmed-absent model on one side contributes no resources, so the other side can still show additions or removals. If both models are absent, the Canvas comparison workflow can request authoring. The `radius_generate_pr_diff_markdown` tool instead uses committed GitHub sources for both sides and reports an unavailable diff when both definitions are absent. Read or compilation failures are explicit errors, never added or removed applications. The tool does not open a Canvas or request authoring.

Keep the graph, planned, or graph-diff view open while the Canvas is generating a missing model. All three views retry automatically and update once the saved model is available to the selected repository and branch, while the automatic wait remains active. The wait ends after 5 minutes if no modeling run has been observed for that selection, or after 30 minutes total. If either limit is reached, check the Copilot conversation for the modeling status, then select **Refresh** to try again. Use Refresh or reopen after manual model edits. For a remote selection, the model must be available on GitHub.

## Prerequisites

- For the **modeled graph**: a saved `.radius/app.bicep` or `app.bicep` when the selected repository and branch match the current workspace; otherwise, a model available on that branch on GitHub. A current-workspace preview needs no commit or push. If no model can be read, open the canvas without waiting for the model and follow the continuation rule in [How to invoke](#how-to-invoke); the canvas offers **Generate model**.
- For the **deployed graph**: at least one successful Radius deploy run so the workflow can capture `rad app graph -a "$APP_NAME" -o json --include-icons`.
- `RADIUS_RAD_BINARY` may override the binary path. Without that override, extension startup downloads `rad` into `~/.radius/ai-extensions/bin` when absent or replaces it when it is not the plugin's pinned Radius release. `RADIUS_RAD_SHA256` may pin the checksum of the managed download.

## Troubleshooting

- **Empty graph**: an empty view alone does not prove that a committed model is missing. Check the canvas status and selected repository and branch. If it reports `modelMissing` or `needsAppBicep`, leave missing-model authoring to the canvas and follow the continuation rule in [How to invoke](#how-to-invoke). Do not start a second authoring path or commit merely to preview a saved workspace model.
- **Graph build fails**: inspect the Radius extension log and report the failure without modifying the selected Radius CLI. Never download, install, upgrade, downgrade, copy, move, rename, back up, delete, or replace a `rad` binary; never change or unset `RADIUS_RAD_BINARY` or `RADIUS_RAD_SKIP_VERSION_CHECK`; and never search `PATH`, `.rad/bin`, or another location for a fallback. The extension alone owns its managed binary lifecycle. Never run `rad app graph` locally to reproduce the failure. Do not add `--application` to this modeled command. On Windows, the extension keeps its managed `rad.exe` attached and hidden, then terminates the process tree after a valid graph artifact or timeout.
- **Stale graph**: save model edits to disk, then click Refresh for a matching workspace selection. For another repository or branch, Refresh reads the model available on GitHub, not local-only changes.
- **PR diff doesn't appear**: check which comparison was requested. An interactive Canvas comparison uses the [workspace-aware model lookup rules](#rendering-a-branch-that-has-no-model-yet); the PR-description tool always uses committed GitHub content and includes the compared `repo@SHA` identities in its returned text. One confirmed-absent model is allowed and contributes no resources. If the PR-description tool reports the diff unavailable or fails, omit the graph diff section, report the reason, and do not open the graph-diff Canvas or commit and push the worktree just to obtain a diff. Neither side needs a previous deployment.

## Related files

- `extension.mjs` — React Flow rendering + styling (`radiusRenderGraph`)
- `extension.mjs` — provisioning/diff styling applied during render (`diffMode`, `provisioningState`)
- `packages/adapter-shared/src/rad.ts` — modeled graph build via the real `rad app graph <app.bicep> --include-icons` CLI (`buildGraphViaRad`, downloads/caches the `rad` binary on first use). Exported from the shared adapter package `@radius-project/adapter-shared`.
- `packages/core/src/graph/appgraph.ts` — converts `rad` application graph output into canvas resources (`applicationGraphToResources`), carrying `codeReference`/`definitionFile`/`definitionLine` through to the node
- `packages/core/src/graph-orchestration.ts` — source-independent graph compilation and comparison coordination
- `packages/adapter-shared/src/graph-source-bindings.ts` — typed workspace and commit-pinned GitHub reads
- `packages/adapter-shared/src/graph-artifacts.ts` — source-consistent configuration and extension-artifact staging
- `packages/adapter-canvas/src/runtime/create-radius-tools.ts` — committed-only PR graph diff tool and source metadata
- `packages/adapter-canvas/src/server/routes/graph-workflows.ts` — Canvas graph workflows, including `/api/diff-branches`
- `extension.mjs` — graph + diff pages (`graphPage`, `graphDiffPage`) and shared repo/branch dropdown logic
