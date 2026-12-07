# Stage 6 delete qualification

This fixture does not register a shipped tool, delete anything, or access a cloud provider. Run the two checks separately. Use a disposable Copilot workspace, isolated GitHub authentication, and an approved project-controlled GitHub fixture. A run against a contributor's account or a production deployment repository does not qualify.

## Copilot app: request-bound approval

Set `QUALIFICATION_EXTENSION_DIR` to `.github/extensions/radius-delete-qualification` inside a separate disposable workspace, not this source worktree. The Copilot app discovers the module in that directory when extensions are enabled and the workspace is trusted. Do not use the production Radius install target.

```sh
test -n "${QUALIFICATION_EXTENSION_DIR:?Set a dedicated extension directory}" &&
pnpm exec esbuild packages/adapter-canvas/test/fixtures/delete-qualification/extension.ts \
  --bundle --platform=node --format=esm --external:@github/copilot-sdk/extension \
  --outfile="$QUALIFICATION_EXTENSION_DIR/extension.mjs"
```

Load the isolated extension through the Copilot app's local extension loader, not the Radius plugin. With no Canvas open, invoke `radius_qualify_delete_approval_noop`. Check that the form identifies the synthetic account, deployment attempt and workflow revision. Submit a checked approval once, then invoke again to decline, cancel and submit an unchecked form. Evidence should show one recorded no-op dispatch for explicit acceptance and zero for each other outcome. Note the actual app build and SDK version; an unavailable `ui.elicitation` capability is a no-go. Unload the test extension afterward. The host probe uses synthetic preview values and a no-op transport; it measures elicitation and the resulting local dispatch boundary, not live account or deployment binding. Offline tests cover expiry, supersession, reuse and evidence drift.

## GitHub: protected tag dispatch

1. Copy only the files in `workflows/` to `.github/workflows/` in the approved fixture. Publish the exact LF bytes committed in the source repository, not an editor copy or a checkout with line-ending conversion. Keep the files on the default branch for `workflow_dispatch` registration. Configure `radius-delete-qualification` with required reviewers, no self-review, no administrator bypass, and a custom tag rule for `radius-delete-workflows-*`. Use a fixture without repository or environment secrets.
2. Publish an immutable, non-draft release for the reviewed fixture commit and verify the release and tag-to-commit mapping in GitHub. Resolve the numeric workflow ID for `qualify-application-delete.yml`. The approved dispatch skips the provider detection job, as production does. Only the job in the reusable workflow reaches the protected environment on this path. The fixture is not itself a production Radius bundle.
3. A human requester starts the probe using an approved non-personal dispatcher; it is not a live PR gate. Record the human requester, the downstream dispatch actor, and the reviewer separately. For bot dispatch, record the launcher run ID and its `triggering_actor` and corroborate the downstream reviewer with the approvals API. GitHub's no-self-review setting compares the reviewer to the downstream actor, not the human who started the launcher. The reviewer must still be a different person from the requester. Set `FIXTURE_REPOSITORY`, `FIXTURE_WORKFLOW_ID`, `FIXTURE_TAG`, and `FIXTURE_COMMIT` to the approved fixture values. Use a fresh `dep-<uuid>` for `FIXTURE_CORRELATION_ID` and record the newest deployment ID before dispatch. Run from the source checkout and set `SOURCE_COMMIT` to the reviewed full source SHA. The preflight checks the source revision, workflow path, release, and both harmless workflow blobs byte for byte. The synthetic approved IDs are not production admission evidence.

   ```sh
   set -eu
   api="/repos/${FIXTURE_REPOSITORY:?}"
   workflow="$api/actions/workflows/${FIXTURE_WORKFLOW_ID:?}"
   files="scripts/fixtures/delete-qualification/workflows"
   test "$(git rev-parse HEAD)" = "${SOURCE_COMMIT:?}"
   test "$(gh api "$workflow" --jq .path)" = ".github/workflows/qualify-application-delete.yml"
   test "$(gh api "$api/releases/tags/${FIXTURE_TAG:?}" --jq '.immutable and (.draft | not)')" = true
   test "$(gh api "$api/commits/$FIXTURE_TAG" --jq .sha)" = "${FIXTURE_COMMIT:?}"
   for file in qualify-application-delete.yml qualify-application-delete-reusable.yml; do
     expected="$(git rev-parse --verify "HEAD:$files/$file")"
     test "$(gh api "$api/contents/.github/workflows/$file?ref=$FIXTURE_COMMIT" --jq .sha)" \
       = "$expected"
   done
   jq -n --arg ref "$FIXTURE_TAG" --arg id "$FIXTURE_CORRELATION_ID" \
     '{ref: $ref, return_run_details: true, inputs: {
       application: "qualification", environment: "radius-delete-qualification",
       correlation_id: $id, force: false, approved_provider: "azure",
       approved_deployment_id: "1", approved_run_id: "1", approved_run_attempt: "1"
     }}' |
     gh api --include --method POST "$workflow/dispatches" \
       -H 'X-GitHub-Api-Version: 2026-03-10' --input -
   ```

4. Record the dispatch response and exact run ID, ref, and SHA. Verify that detection was skipped and the reusable workflow's protected step did not run before the distinct reviewer approved it. On a separate run, reject that review, record the terminal conclusion, and verify the protected step did not run. Repeat with a branch-only policy, verify the tag cannot run the protected step, then restore the fixture policy. Do not replay an ambiguous dispatch.
5. Record the deployment list before and after each run. Use sanitized observations to exercise the existing claim reconciliation and latest-deployment check with fixture bindings. Terminal rejection should settle the original claim without another send; a newer deployment record may still prevent a new request. Treat those as separate results. A run ID that arrives before review is accepted and pending, not proof of deletion.

Record the result in the Stage 6 migration inventory. The tool stays unregistered if host approval, protected-tag dispatch, or safe rejection recovery is unproven. Production deployment repositories also need a verified bundle for their trusted source revision and an environment policy allowing its immutable tag. This fixture qualifies neither a live cloud deletion nor panel-free force.

### Exploratory launcher

The contributor-owned fixture used [`dispatch-delete-qualification.yml`](https://github.com/nellshamrell/deployment-provenance-public-fixture/blob/504b169b40dfab6160552f6b343841f8779b3c2b/.github/workflows/dispatch-delete-qualification.yml). A human started the launcher on `main`; the launcher checked the release and commit, compared both workflow blobs against pinned hashes, then used its repository-scoped `GITHUB_TOKEN` with `actions: write` to dispatch the harmless tagged workflow. GitHub recorded `github-actions[bot]` as the downstream actor. The same human started the launcher and reviewed the downstream runs, so those results are exploratory. The [replacement tag](https://github.com/nellshamrell/deployment-provenance-public-fixture/releases/tag/radius-delete-workflows-qualification-20261207) contains the byte-exact LF workflow blobs from source commit `e7a0301649205942d3eb597468cd7832d88c481c`; it was not dispatched.
