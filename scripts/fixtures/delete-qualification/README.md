# Stage 6 delete qualification

Copilot will be able to delete a Radius application from chat, without the Canvas panel, only after two manual checks pass:

1. **Copilot approval.** Copilot asks the user to approve the deletion and acts only on an explicit yes.
2. **GitHub protected tag.** GitHub holds the delete workflow until a different person approves it.

The Stage 6 checks below do not ship anything or touch a cloud provider. Their Copilot extension and workflows are no-ops. The separate Stage 7 check can delete a real application and requires separate authorization.

## Before you start

- Use a disposable Copilot workspace and separate GitHub authentication.
- Use an approved GitHub repository that the project controls. Runs in a contributor's own account or in a production deployment repository do not count.
- Run the two checks separately.

## Check 1: Copilot approval

Set `QUALIFICATION_EXTENSION_DIR` to `.github/extensions/radius-delete-qualification` inside the disposable workspace. Do not point it at this repository or at the production Radius install location. The Copilot app loads extensions from that directory when extensions are enabled and the workspace is trusted. Build the extension there:

```sh
test -n "${QUALIFICATION_EXTENSION_DIR:?Set a dedicated extension directory}" &&
pnpm exec esbuild packages/adapter-canvas/test/fixtures/delete-qualification/extension.ts \
  --bundle --platform=node --format=esm --external:@github/copilot-sdk/extension \
  --outfile="$QUALIFICATION_EXTENSION_DIR/extension.mjs"
```

Then:

1. Load the extension with the Copilot app's local extension loader, not through the Radius plugin.
2. With no Canvas open, invoke `radius_qualify_delete_approval_noop`.
3. Check that the form shows the synthetic account, deployment attempt, and workflow revision.
4. Check the approval box and submit.
5. Invoke the tool three more times. Decline once, cancel once, and once submit without checking the box.
6. Record the Copilot app build and SDK version.
7. Unload the extension.

The check passes if explicit approval records one no-op dispatch and each other outcome records none. If the app does not support `ui.elicitation`, the check fails.

The tool uses made-up preview values and dispatches nothing. It tests the approval form and what the tool records afterward, not binding to a real account or deployment. Offline tests cover approvals that expire, are superseded, or are reused, and evidence that changes after the preview.

## Stage 7: standalone Azure application deletion

The Stage 7 extension is separate from the no-op probe. It uses the real selected-account executor, immutable delete workflow, native approval, and durable recovery. It can dispatch a real Azure application deletion. Do not install it in a normal Radius workspace or publish it as part of the plugin. It does not expose AWS or Azure environment deletion.

Build from a clean, reviewed source revision whose workflow templates are available from the upstream GitHub repository at that SHA. Put the bundle in staging first, outside any extension discovery directory:

```sh
test -z "$(git status --porcelain)" &&
test "$(git rev-parse HEAD)" = "${SOURCE_COMMIT:?}" &&
node packages/adapter-canvas/test/fixtures/delete-qualification/build-hosted.ts \
  "${STAGED_BUNDLE:?}" "$SOURCE_COMMIT"
```

Record the bundle SHA-256, source commit, desktop app build, and SDK version. For the approved disposable workspace only, put the bundle at `.github/extensions/radius-delete-qualification/extension.mjs` and put `target.json` beside it. Set `repo`, `environment`, `application`, and `login` to the approved values. Do not put credentials in the file. The workspace's GitHub origin and the selected login must match the configuration. Use the same host user and claim store across restart.

Verify discovery without opening Canvas before any destructive call. The qualification tools are `radius_qualify_azure_application_delete`, `radius_qualify_azure_application_delete_status`, and `radius_qualify_azure_application_delete_reconcile`. A missing native approval capability or invocation cancellation signal is not a pass. Unload the extension when the authorized work ends.

Get separate authorization for each disposable target and live scenario, including cleanup. The GitHub workflow reviewer must be a different person from the requester. Run ordinary deletion, force after a genuine supported conflict, and interrupted-receipt recovery on independently approved targets. For force, record the failed attempt-one artifact ID and digest and require the separate native force approval. For receipt recovery, show the send intent persisted and GitHub received the dispatch before the host recorded the receipt. After restart, status must not settle or resend, and exact-run reconciliation must not resend. Retain the claim if the evidence is uncertain. Do not redeploy or run cleanup around an unresolved claim.

Have the independent reviewer corroborate GitHub run, attempt, workflow, and dispatch evidence and Azure target state. Record only redacted approval and claim evidence. If a case cannot be induced or verified, record it as unqualified. The existing original-deployment retry gate still applies: missing exact-retry evidence means no live retry and no registration, even if the other hosted cases pass.

## Check 2: GitHub protected tag

### Set up the test repository

1. Copy only the files in `workflows/` to `.github/workflows/` on the default branch, where `workflow_dispatch` can find them. Publish the exact LF bytes committed here. An editor copy or a checkout that converts line endings will fail the byte check.
2. Create the `radius-delete-qualification` environment with required reviewers, self-review blocked, no administrator bypass, and a custom tag rule for `radius-delete-workflows-*`.
3. Do not add repository or environment secrets.
4. Publish an immutable, non-draft release for the reviewed commit. Confirm in GitHub that the release exists and its tag points to that commit.
5. Look up the numeric workflow ID for `qualify-application-delete.yml`.

As in production, the approved dispatch skips the provider detection job, so only the reusable workflow's job reaches the protected environment. This repository is a test fixture, not a production Radius bundle.

### Keep the requester and reviewer separate

Three identities matter:

- The **requester** is the person who starts the check through an approved non-personal dispatcher.
- The **dispatch actor** is the account GitHub records on the protected run.
- The **reviewer** approves or rejects that run.

When a bot dispatches the run, GitHub records the bot as the actor, and the no-self-review rule compares the reviewer with the bot rather than the requester. That rule alone will not stop requesters from approving their own runs. The reviewer must be a different person from the requester. Record all three identities, along with the launcher run ID and its `triggering_actor`, and confirm the reviewer with the approvals API.

This is a manual check, not a pull request gate.

### Dispatch

Set `FIXTURE_REPOSITORY`, `FIXTURE_WORKFLOW_ID`, `FIXTURE_TAG`, and `FIXTURE_COMMIT` to the approved repository's values. Set `FIXTURE_CORRELATION_ID` to a fresh `dep-<uuid>`, and set `SOURCE_COMMIT` to the full SHA of the reviewed source commit. Record the newest deployment ID, then run the script from the source checkout.

The script checks the source commit, the workflow path, the release, and both workflow files byte for byte before it dispatches. The approved IDs in the request are placeholders and are not production admission evidence.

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

### Verify

Record the dispatch response and the exact run ID, ref, and SHA. Record the deployment list before and after every run. Then run three cases:

1. **Approve.** Confirm that detection was skipped and that the protected step waited until the reviewer approved it.
2. **Reject.** On a separate run, have the reviewer reject it. Record the final conclusion and confirm that the protected step did not run.
3. **Branch-only policy.** Switch the environment to a branch-only policy and confirm that the tag cannot run the protected step. Restore the tag policy afterward.

Do not replay a dispatch whose outcome is unclear. A run ID returned before review means GitHub accepted the run and is holding it. It does not prove that anything was deleted.

### Check recovery after a rejection

Feed the sanitized deployment records into the existing claim reconciliation and newest-deployment check, using the fixture's bindings. Expect two separate results. The rejection should settle the original claim without sending again. The newer deployment record that the rejected run created may still block a new request.

## Record the results

Add the results to the Stage 6 migration inventory. The delete tool stays unregistered until Copilot approval, protected-tag dispatch, and safe recovery after rejection are all proven. Each production deployment repository also needs a verified bundle for its trusted source revision and an environment policy that allows its immutable tag.

Neither check tests a real cloud deletion or a forced deletion from chat.

## Exploratory run

An exploratory run used a contributor-owned repository and the launcher [`dispatch-delete-qualification.yml`](https://github.com/nellshamrell/deployment-provenance-public-fixture/blob/504b169b40dfab6160552f6b343841f8779b3c2b/.github/workflows/dispatch-delete-qualification.yml). A person started the launcher on `main`. The launcher checked the release and commit and compared both workflow files with pinned hashes. It then used its repository-scoped `GITHUB_TOKEN`, which had `actions: write`, to dispatch the tagged workflow. GitHub recorded `github-actions[bot]` as the dispatch actor.

The same person started the launcher and reviewed the runs, so the results do not qualify. The [replacement tag](https://github.com/nellshamrell/deployment-provenance-public-fixture/releases/tag/radius-delete-workflows-qualification-20261207) contains the byte-exact LF workflow files from source commit `e7a0301649205942d3eb597468cd7832d88c481c`. Nothing has been dispatched from it.
