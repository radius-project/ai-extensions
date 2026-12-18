---
name: radius-delete
description: Delete a Radius application deployment, or delete a deploy environment and clean up its cloud state (Radius environment, Azure federated credential, GitHub environment, and private GHCR state package), via the Radius canvas. Use when the user asks to delete, remove, or tear down a deployed Radius application or a deploy environment.
---

# Radius — Delete a Deployment or Environment

Two distinct teardown flows are available from the Radius canvas:

- **Delete a deployment** dispatches the committed `delete-application.yml` GitHub Actions workflow, which spins up an ephemeral k3d Radius control plane, connects to the target AKS cluster, restores persisted state, runs `rad app delete`, and persists the updated state again before tearing the control plane down. Deleting the deployment also deletes that application's resources (running their recipes' delete path against the target cluster and cloud).
- **Delete an environment** is a tracked async operation that tears down the cloud state behind the environment, not just the GitHub record. For an Azure environment it (1) dispatches the `delete-environment` workflow to delete the Radius environment on the cluster **while the federated credential still exists** (the workflow authenticates with it), (2) removes the per-environment Azure federated credential only when immutable Radius provenance and immediate live revalidation prove that deletion is safe, (3) deletes the **GitHub deploy environment** (its stored variables and secrets) via the GitHub API, and (4) deletes the environment's dedicated private/internal GHCR state package after validating its repository linkage. The Microsoft Entra **app registration is left in place** because it can be shared; the completion acknowledgement links inline to the Azure Portal if it is no longer needed. The flow refuses to start while an application is still deployed. An AWS environment follows the same order; see [AWS environments](#aws-environments).

## When to use this skill

- "Delete my app" / "Remove application X from env Y" / "Tear down the deployment"
- "Delete the environment" / "Remove the dev environment"
- "Retry the environment deletion"

## Prerequisites

Before invoking this skill:

1. A GitHub deploy environment configured with cloud credentials → use the `radius-environment` skill if missing.
2. For a deployment delete: the application was deployed to that environment at least once (the delete restores persisted state to know what to remove).
3. Authenticated `gh` CLI access to dispatch workflows. Application deletion pins the GitHub login from the deployment listing and does not fall back to another account. The selected account needs permission to dispatch and, during rollout, update the repository's workflow files. Environment deletion has its own credential checks.

## How to invoke

Open the canvas hub and use the deployed-application view:

1. Reuse the existing Radius canvas instanceId when one is open; otherwise use `radius-panel`: `open_canvas({ canvasId: "radius", instanceId: "<radius-instance>", input: { page: "environment", repo: "<owner/repo>" } })`
2. Select the environment (and, for a deployment delete, the deployed application).
3. Click **Delete Deployment** to tear down the app, or use **Delete Env** to run the tracked environment cleanup. Live status streams until success / failure / timeout.

If a previous delete of that application failed, the canvas first asks the server whether it failed with one of the two failures below that only force gets past: the stranded-resource conflict, or a failed recipe deployment whose cleanup inventory Radius can't recover. Only when the failed run's `rad-delete-result` artifact proves it does the button offer the **force delete** confirmation, which warns that forcing may orphan cloud resources, lists any recipe deployments Radius named, and dispatches the workflow with `force: true`. The server does not trust that offer: before dispatching, it re-reads the artifact itself and refuses `force` unless the deployment is in the `delete-failed` state **and** the failure is still provably one of these. A delete that failed for credential, network or workflow-configuration reasons cannot be forced, and neither can one whose artifact is missing, expired or unreadable. If the failed run was itself a forced delete, forcing stays available — it is the only escape — but the confirmation says the conflict survived one force already, so leftover provider resources are likely.

Canvas rechecks the confirmed deployment and workflow run before dispatch, and the provider workflow verifies that no newer deployment record intervened before it connects to the cloud. Canvas prefers a verified `radius-delete-workflows-*` immutable release in the deployment repository. If no eligible immutable release exists, it synchronizes the trusted workflow files on the default branch and dispatches there. When GitHub does not acknowledge a dispatch, Radius looks for the exact run without retrying. Check GitHub Actions for the reported correlation ID before taking further action.

## What the deployment-delete workflow does

1. Commits/updates the application-delete workflow files if they've changed — the `delete-application.yml` dispatcher plus the `delete-azure.yml` and `delete-aws.yml` provider workflows. An Azure deployment can still be deleted by the workflows a release before AWS committed, which have no AWS provider workflow and no `aws:` job in the dispatcher, so a protected branch needs no update for it.
2. The dispatcher calls the deployment's provider workflow, which authenticates to the cloud via OIDC and connects to the target AKS or EKS cluster.
3. Installs `k3d` + the `rad` CLI + Terraform and installs Radius on the ephemeral control plane wired to the target cluster (same setup as deploy).
4. Projects GitHub OIDC tokens into the pods and registers the cloud identity with `rad credential register`, so recipe deletes can reach the target cluster and cloud.
5. Authenticates to GHCR with the repository `GITHUB_TOKEN`, exports environment-scoped `RADIUS_STATE_BACKEND`, `RADIUS_STATE_REGISTRY`, and `RADIUS_STATE_ARCHIVE`, then runs `rad startup` to restore the control-plane databases and Terraform recipe-state Secrets persisted by the previous run — this is what tells the delete which environment, recipe packs, resources, and Terraform state exist. Unlike deploy, it does **not** recreate the environment, recipe pack, or registry credentials.
6. Runs `rad app delete <name> --yes` via the `delete-resource` composite action, which writes a `rad-delete-result` artifact (JSON: `outcome`, `exitCode`, `resourceType`, `name`, `forced`, `output`). When the dispatch carries `force: true`, the action adds `--force` and records `forced: true`.
7. After a successful application delete, lists every remaining `Radius.Core` application and its resources. The workflow retains the managed shared Gateway while any application still has a `Radius.Compute/routes` resource. After the last routes app is removed, it deletes only Gateway infrastructure proven to be Radius-owned. Pre-existing resources are never adopted; CRDs are removed only when Radius installed them and no Radius or non-Radius Gateway API objects remain. Before uninstalling Contour, it also inventories Kubernetes Ingresses and objects from all five Contour CRDs managed by the chart, preserving the controller and CRDs if any consumer remains. If discovery is incomplete, cleanup fails closed and preserves the infrastructure. Deploy, application-delete, and environment-delete workflows serialize Gateway lifecycle operations across every Radius environment in the repository.
8. `rad shutdown` (`if: always()`) persists the post-delete control-plane databases and Terraform recipe-state Secrets back to the OCI-backed state archive, pushed to the GHCR repository in `RADIUS_STATE_REGISTRY` under the `RADIUS_STATE_ARCHIVE` tag (default `radius-state`). On failure, logs are uploaded as the `radius-logs` artifact; the k3d cluster is always deleted.

## What the environment-delete flow does

Deleting an environment runs as a tracked operation through the same progress panel as environment creation. Azure-backed and AWS-backed environments are supported; any other provider, or an AWS environment when the extension started with `RADIUS_CANVAS_AWS=0`, is refused up front with a clear message and nothing is torn down. The stages below are for Azure; [AWS environments](#aws-environments) differ in stages 2 and 5.

- Refuses to proceed while an application is still deployed to the environment (its cloud resources would be orphaned), and points you at the deployment-delete flow first. It also refuses while a deploy or deployment delete that Radius started on this machine is still running in the environment, and while the delete workflow runs, Radius refuses new deploys there. The workflow writes no GitHub deployment record, so a refused environment delete never blocks **Delete Deployment**.
- **Stage 1 — Radius environment:** dispatches the `delete-environment` workflow, which connects to the target AKS cluster and runs `rad env delete`. This runs first, while the federated credential still exists, because the workflow authenticates with it. If this cannot be confirmed (dispatch failed, run not found, timeout, or a non-guard failure), the whole deletion **stops fail-closed** and is reported as a retryable partial failure — the credential and GitHub environment a retry needs are left in place. The failure message names the workflow step that failed and links the run.
- **Stage 2 — federated credential:** removes the per-environment Azure federated credential only after immutable tenant, application-object, credential-object, repository, subject-configuration, issuer, and audience evidence proves Radius created it for this consumer and immediate live revalidation still matches. Reused, shared, unproven, changed, or insufficiently scoped custom credentials are retained with guidance; a confirmed-missing credential is an idempotent success.
- **Stage 3 — GitHub environment:** deletes the GitHub deploy environment (its variables and secrets) via the GitHub API.
- **Stage 4 — GHCR state package:** derives the environment-exclusive package path, verifies that the package is private/internal and linked to the target repository, deletes it through the GitHub Packages API, and confirms it is absent. Missing `delete:packages` access stops the operation as a retryable partial failure only after the earlier teardown has completed; grant the scope and retry, or delete the named package manually and retry. Every attempt reloads the active GitHub CLI package credential, so retry uses the token updated by `gh auth refresh` rather than the failed attempt's cached token. An already-absent package is idempotent success. If a GitHub environment with the same name exists again, for example someone set it up again before a Retry, the stage keeps the package, because that environment now uses it, and finishes with a warning. If an earlier attempt may already have sent the package delete, the warning says that environment may have lost its state package; tell the user to set it up again if its deploys fail. If it can't read the repository's environments, it stops as a retryable partial failure without deleting the package.
- **Stage 5 — app registration:** leaves the app registration in place. Radius never deletes a Microsoft Entra app registration; it records an informational step and, after a concluded deletion, includes an inline Azure Portal link in the acknowledgement if the registration is no longer needed.

### AWS environments

Stages 1, 3, and 4 are the same, except that stage 1 connects to the EKS cluster through the deploy role. Instead of the Azure stages 2 and 5:

- **Remove deploy identity trust:** removes only what this environment added to the repository's deploy role: its trust subject, its inline policy, and its EKS access entry when nothing else uses it. A trust subject that doesn't name this one repository and environment is kept, because other environments may present it. If this fails, the GitHub environment is kept so a retry can finish.
- **Review IAM role:** leaves the deploy role and the account's GitHub identity provider in place, because other environments, repositories, or services may use them.

An incomplete deletion exposes only **Retry deletion**. Retry reopens the same durable operation, preserves stages that succeeded or ended in a warning, resets unresolved stages, and resumes through the idempotent runner. Delete operations are not pausable and never expose the create flow's **Stop setup**, Continue setup, rollback, or exit controls. While deletion is in progress, **Delete Env** is disabled and the environment cannot be selected for deployment.

## After a successful delete

- Tell the user it succeeded and include the workflow run URL (for a deployment delete).
- If the delete was forced, tell the user to verify in the cloud provider that no orphaned resources remain: resources in non-terminal states, and resources from recipe deployments the forced delete skipped, may need manual cleanup. The canvas lists the skipped recipe deployments it read from the run's `rad-delete-result` artifact; if it couldn't read them, check the delete workflow run log.
- Note that deleting a deployment removed the app's resources. If it was the last managed routes app, the workflow also removed unused Radius-owned Gateway infrastructure while retaining pre-existing or shared CRDs. For environment deletion, report the operation's actual steps: the Radius environment and GitHub deploy environment were removed, and the private GHCR state package was removed or kept with the warning that explains why; a proven-safe credential was removed or a retained credential was explained; and the Entra app registration was left in place with the acknowledgement's Azure Portal link.

## Common failure modes

When deletion or cleanup ends in failure and recovery stops, use the `radius-report-issue` skill to offer a report to the Radius team. State that the user can review the issue before submission. Do not collect extra diagnostics until they agree, and require separate explicit permission to submit the reviewed draft. Record incomplete cleanup without replaying deletion or removing retained resources to collect evidence.

- **`OCI archive repository is not configured` or GHCR authentication/visibility errors**
  → Recreate or update the deploy environment so `RADIUS_STATE_BACKEND=oci`, package-only `RADIUS_STATE_REGISTRY`, and `RADIUS_STATE_ARCHIVE=radius-state` are present. Confirm the delete workflow logs in to `ghcr.io` before `rad startup`, has `packages: write`, and that the state package is private or internal.

- **Environment deletion cannot delete the GHCR state package**
  → Refresh the active GitHub CLI credential with `gh auth refresh --hostname github.com --scopes delete:packages`, then use **Retry deletion**. Earlier teardown stages are not replayed. Alternatively, delete the package named in the failure manually in GitHub Packages and retry so Radius can confirm it is absent.

- **`The target resource is in progress state: Updating` (409 Conflict) on delete**
  → A resource was stranded in a non-terminal state by a prior run whose control plane was torn down before its async operation finished. The persisted state restores it still `Updating`, and no operation completes it, so every ordinary delete 409s. Press **Retry Delete** and accept the **force delete** confirmation the canvas offers: it reruns the workflow as `rad app delete --force`, which drops the stranded records instead of waiting for an operation that will never finish. Afterwards, tell the user to check the cloud provider for orphaned resources — forcing deletes resources in non-terminal states from Radius, but may leave their external resources behind for manual cleanup.
  → The offer depends on the failed run's `rad-delete-result` artifact, which is retained for one day. If it has expired, the canvas cannot prove the failure and shows only the ordinary confirmation; run the delete once more to produce a fresh result, then force.

- **`RecipeCleanupInventoryUnavailable` on an application delete**
  → A recipe deployment failed earlier, and Radius can no longer read what it created, so it won't confirm a clean delete. The error names the deployment. Either fix the resource and deploy again, which clears the entry, or press **Retry Delete** and accept the **force delete** confirmation, which lists the named deployments. The forced delete removes everything else Radius knows about and skips those deployments; afterwards the canvas lists what Radius skipped. Tell the user to check the cloud provider for resources those deployments created and remove them by hand.
  → The same one-day artifact retention applies as for the 409 conflict above.

- **`RecipeCleanupInventoryUnavailable` on an environment delete**
  → A resource in the environment that isn't part of an application has a failed recipe deployment Radius can't inventory. The environment delete stops fail-closed and its failure names the deployments. Force delete is not offered for environments. Fix and redeploy the failed resource so its recipe succeeds, which clears the entry, then retry the deletion; check the cloud provider for leftover resources from the named deployments.

- **The application was deleted but managed Gateway cleanup failed**
  → Treat the workflow as failed and read the cleanup diagnostic. Discovery and ownership checks are deliberately fail-closed: the workflow retains Gateway infrastructure rather than guessing that no other Radius or non-Radius route uses it. Repair the listed CLI, Kubernetes, Helm, or ownership failure, then rerun cleanup; do not manually delete shared CRDs without first proving that no Gateway API objects remain.

- **Environment deletion stopped partway** → Use **Retry deletion** in the progress panel. Do not start a second deletion or look for **Stop setup**; the existing durable operation resumes only unresolved stages and keeps successful work.

## Related files

- The delete workflow templates are canonical in `radius-project/ai-extensions` at `.github/extension/` — `delete-application.yml` and `delete-environment.yml` (dispatchers), `delete-azure.yml` / `delete-aws.yml` / `delete-environment-azure.yml` (provider `workflow_call` workflows), and `actions/*` (shared composite actions including `setup-control-plane`, `restore-state`, `delete-resource`, Gateway lifecycle management, and `teardown`). A released extension fetches every delete template at its baked source commit and fills every first-party composite-action `uses:` with that same full commit SHA. It commits the dispatchers and Azure provider workflows into the user repo at `.github/workflows/`; no generated action reference follows a mutable branch, channel tag, or local plugin asset.
- Environment deletion orchestration lives in `packages/adapter-canvas/src/server/services/environment-deletion.ts`; operation retry/control policy lives in `packages/adapter-canvas/src/operations.ts` and `packages/adapter-canvas/src/server/routes/operations-control.ts`.
- The implemented safety and sharing boundaries are documented in `docs/design/2026-08-environment-deletion-cloud-cleanup.md`.
