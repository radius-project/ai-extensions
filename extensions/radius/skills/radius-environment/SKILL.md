---
name: radius-environment
description: Create and verify a Radius deploy environment (AWS or Azure) for a GitHub repository. Use when the user asks to set up, configure, verify, or troubleshoot a Radius environment, cloud credentials, or the OIDC trust between GitHub Actions and AWS/Azure.
---

# Radius — Environment Setup

Create a GitHub Environment configured with the cloud credentials and private GHCR state package Radius needs to deploy applications across ephemeral workflow runs. Supports AWS (OIDC via IAM Role) and Azure (OIDC via Workload Identity).

## When to use this skill

- "Create a new Radius environment named X"
- "Set up Azure credentials for deploys"
- "Configure AWS for my Radius app"
- "Verify my deploy environment works"
- "Why is the verification workflow failing?"
- "Add a new environment 'staging' pointing at my AKS cluster"

## Flow

The environment tools and Canvas wizard share one operation owner: collect the environment's cloud settings, create and verify a dedicated private/internal GHCR state package with the selected GitHub account, write the package path and cloud settings as GitHub Environment variables, then commit and dispatch the provider's verification workflow. A package bootstrap, visibility, or repository-linkage failure stops setup before verification. Setup is verify-only: successful verification never deploys an application. Deployment requires a separate explicit action.

### AWS

1. **Form inputs**: env name, IAM role name or existing role ARN, AWS region, account ID, EKS cluster name, the cluster's VPC ID, and comma-separated subnet IDs in that VPC: one subnet in each of at least two standard availability zones. Both role selectors may be supplied; the existing role ARN takes precedence. Setup authorizes the deploy identity and records its resolved role ARN and cloud settings as GitHub Environment variables.
2. **Credential + cluster verification**: commits/updates `.github/workflows/radius-verify-credentials.yml` from the `verify-aws.yml` template and dispatches it. The workflow checks the form of the AWS environment variables, logs into AWS via OIDC, and runs `aws sts get-caller-identity`. It then checks that the subnets are in the cluster's VPC, with one subnet in each of at least two standard availability zones, and that the EKS cluster is ACTIVE, reachable from the runner, accepts the deploy role, and gives it the Kubernetes permissions a deploy needs. A bad variable or subnet set fails verification with an error that names it; rerun environment setup to fix it. Status is polled and shown live in the canvas.

### Azure

1. **Form inputs**: env name, AAD App (client) ID, tenant ID, subscription ID, resource group, AKS cluster name. These are written as GitHub Environment variables.
2. **Credential + cluster verification**: commits/updates `.github/workflows/radius-verify-credentials.yml` from the `verify-azure.yml` template and dispatches it. The workflow runs `azure/login` via OIDC and `az account show`, then `az aks get-credentials` + `kubelogin convert-kubeconfig` + `kubectl cluster-info` to confirm AKS access. Status is polled and shown live in the canvas.

## How to invoke

Use `radius_setup_environment` to start setup without opening a panel. Supply `repo`, `environment`, `provider`, and the provider's required fields. Azure requires `tenantId`, `subscriptionId`, `resourceGroup` and `cluster`; an optional `clientId` uses an existing credential identity, otherwise the existing application selection/creation flow applies. AWS requires `accountId`, `region`, `cluster`, `vpcId`, `subnetIds` and a valid `roleName` or `existingRoleArn`; `vpcId` is the cluster's VPC, and `subnetIds` is a comma-separated string, with no spaces, of subnet IDs in that VPC, one in each of at least two standard availability zones. Don't pick two subnets in the same zone: an Amazon ElastiCache Serverless cache puts a VPC endpoint in them, and a VPC endpoint takes one subnet per zone. Both selectors are retained for the operation's lifetime in this runtime, and `existingRoleArn` takes precedence. The unreleased `roleArn` input is not accepted or aliased. Within the same runtime, Continue/Retry refuses a request without a valid selector rather than authorizing a default role. AWS setup requests are not durably saved: after a runtime restart, Continue/Retry reports the request as missing, so start a new setup. Namespace defaults to `default`. An omitted branch means the current worktree branch only for the session repository; another repository requires an explicit branch.

If AWS is turned off at extension startup, shared admission refuses AWS before account readiness, account choice or setup work. Tool schema, workspace and branch checks happen first, so a missing branch can still require an explicit target. Closing a panel does not stop runtime-owned setup. AWS user Stop remains cooperative and saves known partial progress, but nested AWS commands and subsequent local context/persistence updates are not fully fenced by runtime shutdown. That shutdown correction and wider AWS mutation recovery remain deferred.

The advertised SDK schemas are flat objects for provider compatibility, but accepted inputs remain conditional: do not mix Azure-only and AWS-only fields. Only `resume` accepts and requires `interactionId`, `provider`, `checkpoint` and `answer`; other controls reject those fields. The handler enforces these stricter rules even if the host only validates common required fields.

Setup trims leading and trailing whitespace from the environment name before admission. Poll `radius_environment_status` with the returned `operationId`, `repo` and canonical `environment`; for example, setup input `" dev "` returns `"dev"`. Status and control require that exact saved target rather than accepting a padded alias. `accepted` means the operation was admitted, not that verification succeeded. Status is read-only except for recording observed progress: it never deploys, redispatches, repairs or authorizes cleanup. Treat `unknown`, `expired`, `refused` and `unavailable` as explicit limitations, not permission to retry mutations.

Use `radius_environment_control` only for an action returned as eligible. `continue`, `verify`, `retry-setup`, `retry-cleanup`, `cancel-workflow`, `rollback`, `exit`, `abandon` and `bypass-verification` use the saved operation and its account. `stop` is a local, operation-bound safety request: it does not require fresh GitHub readiness or available credentials, so it can be admitted while setup holds the account lease. It remains subject to target, eligibility, currentness and durable-persistence checks. Stop is cooperative: an already-started write may settle before execution stops at its safe boundary; cancelling the exact saved workflow is a separate command. Rollback only removes proven-owned setup artifacts, not an arbitrary existing environment. Tool bypass requires a positively classified permissions failure.

For a supported Azure input prompt, pass `action: "resume"`, the current `interactionId`, `provider: "azure"`, `checkpoint`, and the typed `answer`. A service-management-reference answer contains its prompt `code` and `serviceManagementReference`. An application-selection answer contains its prompt `code` and either `createNew: true`, or `createNew: false` with `appId`. A replaced or consumed prompt cannot be reused.

For `pull-request-merge` guidance, `interaction.pullRequestUrl` is optional and identifies the validated saved setup pull request. Present that link when supplied; do not invent a link or treat its informational interaction ID as permission to resume. Missing or invalid saved URLs do not authorize verification dispatch. Runtime shutdown stops further verification reconciliation but cannot cancel a request already sent; an uncertain dispatch remains recorded for recovery, not an instruction to dispatch again.

An `app-selection-required` interaction includes `appSelection.candidates` with validated `appId` values, redacted display names of at most 200 characters, and valid UTC `createdDateTime` values when available. Names may be identical: present IDs and creation dates to distinguish applications. At most 20 candidates are returned; `appSelection.truncated` signals omitted candidates or shortened names. A valid saved `defaultAppId` remains in the returned list. This list is guidance, not an authorization allowlist: the existing explicit `appId` and create-new paths still apply and the service checks live ownership. Empty guidance does not authorize creating an identity automatically.

An input prompt can be temporarily unsupported while its execution task settles. Poll status again and use the latest supported handle; eligibility changes replace the handle, and an earlier unsupported handle cannot resume the operation. For `verification-retry-pull-request-open`, follow the `pull-request-merge` guidance and merge the recorded setup PR through the normal review process before requesting verification again. This refusal dispatches no verification workflow.

Only a supported `setup-input` interaction ID is a runtime-held answer handle. IDs on unsupported account-selection, reauthorization, confirmation or other manual requirements are informational: satisfy the requirement through the trusted host or external flow, then invoke the tool again. Those IDs are never consent tokens and cannot be used to resume a setup prompt.

**Do not supply credentials, account proofs, panel selection handles or a `confirmed` boolean.** Multiple eligible GitHub accounts require a trusted host choice. Cleanup, abandonment, workflow cancellation and verification bypass require trusted host confirmation where applicable. Login/consent requirements still need the external authentication flow and subsequent service evidence; a dialog is not proof that authentication succeeded. If the result contains `interaction_required` or an unsupported interaction, follow its manual guidance. Do not automatically open a panel, switch accounts, assume consent or silently substitute another account.

If the user prefers the visual wizard, open Canvas explicitly:

```javascript
open_canvas({
  canvasId: "radius",
  instanceId: "radius-panel",
  input: { page: "environment", repo: "<owner/repo>" }
})
```

For credentials/OIDC setup:

```javascript
open_canvas({
  canvasId: "radius",
  instanceId: "radius-panel",
  input: { page: "credentials", repo: "<owner/repo>" }
})
```

The panel lands directly on the create-environment form. Closing it detaches the view without cancelling shared setup work.

> **Canvas not opening?** If the Radius panel does not appear even though this skill and the Radius plugin are installed, reload extensions (or restart the app) and try again.

## Required variables on the GitHub Environment

The verification workflow reads only GitHub Actions **variables** (`vars`), never secrets. OIDC eliminates the need to store long-lived cloud credentials.

**Common**

- `RADIUS_STATE_BACKEND` — explicitly set to `oci`.
- `RADIUS_STATE_REGISTRY` — package-only, per-environment GHCR path used by `rad startup` and `rad shutdown`, for example `ghcr.io/example/my-app-radius-state-production-1a2b3c4d5e6f`. It does not include `:radius-state`; the extension derives this value and each GitHub Environment receives a different package.
- `RADIUS_STATE_ARCHIVE` — the separate OCI state tag, set to `radius-state`.

**Optional route Gateway policy**

- `RADIUS_ROUTES_EXPOSURE` — applies only to the Radius-managed shared Gateway. Leave unset (or set `private`) for the safe default `ClusterIP` Service with no public IP. Set `public` only after the user explicitly asks and acknowledges that every routes app in this Radius environment will be exposed through the shared `LoadBalancer`.
- `RADIUS_ROUTES_GATEWAY_NAME` — selects a user-managed Gateway instead of the Radius-managed stack. When set, the deploy workflow validates the existing Gateway infrastructure and compatible listeners for all declared route kinds but never installs, changes, or adopts it.
- `RADIUS_ROUTES_GATEWAY_NAMESPACE` — namespace of the user-managed Gateway. Configure it together with `RADIUS_ROUTES_GATEWAY_NAME`.

Do not set `RADIUS_ROUTES_EXPOSURE` together with a user-managed Gateway. New environments do not need an exposure variable: absence intentionally means private. Application evidence such as a source `LoadBalancer` Service does not change this environment policy.

The managed Contour Gateway supports HTTP and TLS routes. TCP and UDP routes require a compatible user-managed Gateway. When multiple repositories target one cluster, exactly one repository should own the managed Gateway lifecycle; configure the others with `RADIUS_ROUTES_GATEWAY_NAME=radius` and `RADIUS_ROUTES_GATEWAY_NAMESPACE=radius-system` so they use it as validation-only BYO infrastructure.

**AWS** — read by `verify-aws.yml`:

- `AWS_ROLE_ARN` — ARN of the IAM role the runner assumes via OIDC
- `AWS_REGION` — AWS region (e.g. `us-west-2`)
- `AWS_ACCOUNT_ID` — the 12-digit account of `AWS_ROLE_ARN`. Verification, deploys, and deletes fail when the role signs in to a different account.
- `AWS_EKS_CLUSTER_NAME` — name of the EKS cluster the workflow verifies access to

**AWS** — also set from the form for deploys (not read by verification):

- `RADIUS_VPC_ID` (the EKS cluster's VPC), `RADIUS_SUBNET_IDS`
- `AWS_APP_BOUNDARY_ARN`, set by setup, is the environment's permissions boundary under `policy/radius/apps/<repoId>/<env>/`, which the containers Recipe attaches to every IAM role it creates for an app. An app role can do at most what the deploy role can do in the environment's region, minus IAM. In any region, it can't change the account's S3 Block Public Access or EC2 snapshot Block Public Access, turn off EBS default encryption or EC2 image Block Public Access, change or reset the default EBS KMS key, stop, delete, or update CloudTrail trails or change their event selectors, delete or update GuardDuty detectors, or create or update GuardDuty filters or trusted IP lists.
- The boundary limits what an app role can do, not who can assume it, and IAM can't limit what the deploy role writes in an app role's trust policy. Teams that need app roles locked to their AWS organization should add an organization-level resource control policy on `arn:aws:iam::*:role/radius/apps/*` that denies `sts:AssumeRoleWithWebIdentity` and `sts:AssumeRoleWithSAML`, and denies `sts:AssumeRole` to principals outside the organization (`aws:PrincipalOrgID`) except AWS service principals (`aws:PrincipalIsAWSService`), so EKS Pod Identity keeps working. Resource control policies don't apply to the organization's management account.

**AWS**, recorded for environment deletion (not read by any workflow):

- Each environment's inline policy is named `radius-deploy-<env>-<repoId>`. Sanitized or truncated environment names also include an eight-character environment-name hash. Radius derives this name from GitHub's verified repository ID, not a saved policy-name variable.
- The role also has one `radius-app-roles-<repoId>` inline policy per repository, which lets deployments manage IAM roles only under `role/radius/apps/<repoId>/` with one of the repository's boundaries and is removed with the repository's last environment on the role.
- Setup tags the environment's permissions boundary with the repository ID, and deleting the environment deletes it unless an app role still uses it, in which case the completion message gives the command to delete it later.
- `AWS_TRUST_SUBJECTS`: JSON array of the GitHub OIDC subjects setup added to the IAM role's trust policy. If a setup failed and the repository was renamed before the retry, the list keeps the subjects for both names. A rerun against the same `AWS_ROLE_ARN` keeps the subjects already saved, and stops if the value isn't a JSON array of subjects. Deleting the environment removes the listed subjects that name this repository by its ID, its current name, or an earlier name GitHub still redirects to it, so an older subject goes even if the repository was renamed. It keeps any other listed subject and warns. It also removes the subjects GitHub resolves for the environment now, which covers any that Repair added. Either way, it removes only subjects that name a repository and this environment. Any other subject, such as `repository_id:<id>` from a custom OIDC template, is presented by other environments or repositories too, so delete keeps it and warns when the role trusts it. It holds the deploy role's lock until the GitHub environment is deleted, so Repair can't add them back in between.
- `RADIUS_ENVIRONMENT_DELETED`: set to `true` by environment deletion once the delete workflow has deleted the Radius environment, before it changes anything in AWS. If that deletion stops part way, a deletion started from any Copilot session skips the delete workflow when this is `true` and the role no longer has the environment's inline policy, and finishes the cleanup. It checks both again once it holds the deploy role's lock, and runs the workflow after all if a setup restored the environment in between. A Retry, or a deletion resumed after a restart, checks the same way once it is past the workflow, and runs the workflow again if the deletion wasn't recorded yet. The workflow can't run by then, because the role has lost the access it needs. Setup sets it to `false`, so after an environment is set up again, deleting it runs the delete workflow again. Deleting the GitHub environment removes the variable. A delete that a Canvas version without this variable stopped after removing the policy has no record, so a new delete still fails at Verify EKS Access. Edit the environment on the Environments page and save it, which runs setup and puts the policy back, then delete it again.

Deleting an AWS environment also reads `AWS_REGION` and `AWS_EKS_CLUSTER_NAME` to find the cluster's access entry. It removes the entry only when Radius created the role for this repository (the role's `radius-repository-id` tag holds this repository's GitHub ID; a name tag doesn't count), setup tagged the entry, no other environment in the repository uses the same role on that cluster (an environment whose `AWS_ROLE_ARN` Radius can't read counts as using it), and the role's trust lets in nothing but the subjects that the repository's environments on other clusters recorded. Otherwise the entry is kept, and the completion message says why.

**Azure** — read by `verify-azure.yml`:

- `AZURE_CLIENT_ID` — AAD application (client) ID
- `AZURE_TENANT_ID` — Azure tenant ID
- `AZURE_SUBSCRIPTION_ID` — Azure subscription ID
- `AZURE_RESOURCE_GROUP` — resource group holding the AKS cluster
- `AZURE_AKS_CLUSTER_NAME` — name of the AKS cluster the workflow verifies access to

The OIDC trust must already exist on the cloud side before the workflow can authenticate (see Prerequisites below).

## Prerequisites on the cloud side

- **Local GitHub authentication:** `gh` must have a stored keyring login with `read:packages` and `write:packages`. The extension deliberately ignores ambient `GH_TOKEN` / `GITHUB_TOKEN` for package creation. If needed, run `gh auth refresh -s read:packages -s write:packages`.
- **Azure:** a federated credential on the AAD app whose subject is exactly `repo:<owner>/<repo>:environment:<environment-name>`, audience `api://AzureADTokenExchange`.
- **AWS:** an IAM role trust policy that allows `sts:AssumeRoleWithWebIdentity` from `token.actions.githubusercontent.com` with audience `sts.amazonaws.com` and the subjects GitHub presents for the environment (see the AWS OIDC entry under Common errors and fixes).

## Common errors and fixes

When setup or verification ends in failure and recovery stops, use the `radius-report-issue` skill to offer a report to the Radius team. State that the user can review the issue before submission. Do not collect extra diagnostics until they agree, and require separate explicit permission to submit the reviewed draft. Pending input, account selection, consent, and expected AWS admission refusal are not terminal bugs.

- **`refusing to allow an OAuth App to create or update workflow .github/workflows/radius-verify-credentials.yml without 'workflow' scope`** — the PAT lacks `workflow` scope. Run `gh auth refresh -s workflow` (the extension auto-prefers a `gh auth token` over `$GITHUB_TOKEN`).
- **"Workflow dispatch accepted, but no new run appeared after 30s"** — usually means GitHub hasn't indexed the just-pushed workflow yet. The extension already retries dispatch with backoff; if it still fails, check the Actions tab in the browser.
- **Azure OIDC fails with `AADSTS70021: No matching federated identity record found`** — the federated credential subject on the AAD app doesn't match. Subject must be exactly `repo:<owner>/<repo>:environment:<env-name>`.
- **AWS OIDC fails with `Not authorized to perform sts:AssumeRoleWithWebIdentity`** — IAM role trust policy missing or wrong audience. Audience should be `sts.amazonaws.com`, and `token.actions.githubusercontent.com:sub` must list the subjects GitHub presents for the environment. With GitHub's default subject these are `repo:<owner>/<repo>:environment:<env-name>` and the ID form `repo:<owner>@<owner-id>/<repo>@<repo-id>:environment:<env-name>`, or only the ID form when the repository uses immutable subjects. With a customized subject it is the one subject built from the customization's `include_claim_keys`, such as `repository_id:<repo-id>:environment:<env-name>`. When a deploy fails this way, the canvas offers **Repair**, which adds the subjects GitHub now presents for this environment back to the deploy role's trust policy and changes nothing else. It only changes a role Radius created for this repository, or one that already trusts another environment of it. If Repair reports the trust is intact, the cause is elsewhere, such as the role's permissions.
- **AWS setup or Repair refuses with `aws-subject-not-repository-specific`** — the repository's OIDC subject customization, set on the repository or its organization, names neither the repository nor its ID, for example only `repository_owner` and `context`. Every repository with the same claim values presents that subject, so setup and Repair refuse to trust it. The refused attempt changed nothing in AWS. Add `repo` or `repository_id` to the customization's `include_claim_keys`, then retry setup or Repair. For example, this makes the subject `repository_id:<repo-id>:environment:<env-name>`:

  ```sh
  gh api -X PUT repos/<owner>/<repo>/actions/oidc/customization/sub \
    --input - <<<'{"use_default":false,"include_claim_keys":["repository_id","context"]}'
  ```

- **AWS setup or deletion waits for "the lock on IAM role …"** — another Radius run is changing the same deploy role's trust policy, so this one waits. The lock is an IAM policy named `radius-lock-<role>`. After 10 minutes the canvas offers **Remove lock**. Use it only after confirming the other run has stopped, because two runs writing the trust policy at once can drop an environment's access.
- **AWS setup stops with "not allowed iam:CreatePolicy"** — the signed-in AWS identity needs `iam:CreatePolicy`, `iam:GetPolicy`, and `iam:DeletePolicy` on `arn:aws:iam::<account>:policy/radius-lock-*` to take the deploy role's lock. Setup changed nothing.
- **AWS setup stops with `aws-role-limit-exceeded`** when the deploy role's inline policies reach IAM's 10,240-character limit. A role holds about 14 environments, so delete an environment that no longer uses the role or pick another role.
- **AWS setup stops with `aws-pod-identity-agent-missing` or `aws-pod-identity-agent-unreadable`** before it changes anything. The first means the cluster has no `eks-pod-identity-agent` add-on, or its status is not ACTIVE or UPDATING. The second means Radius couldn't read the add-on, for example because the signed-in AWS identity lacks `eks:DescribeAddon`, and the message includes the AWS error. Setup skips this check on EKS Auto Mode clusters.
- **AWS setup stops with `aws-app-boundary-denied`** when the signed-in AWS identity lacks `iam:GetPolicy`, `iam:CreatePolicy`, `iam:TagPolicy`, `iam:GetPolicyVersion`, or `iam:DeletePolicy` on `arn:aws:iam::<account>:policy/radius/apps/*`.
- **AWS setup stops with `aws-app-boundary-failed` because the permissions boundary differs from the one setup writes** when the environment's boundary was written for another region or by an earlier version of Radius. Setup changed nothing on it. Delete the environment's apps and the environment, then create it again.
- **GHCR package bootstrap fails** — refresh the stored `gh` credential with `read:packages` and `write:packages`. The extension pushes a harmless retained `bootstrap` artifact with an `org.opencontainers.image.source` annotation, then requires the package to be private/internal and linked to the target repository. It never uses a public repository's `GITHUB_TOKEN` to create the package because that can make the package public.

## Verifying after creation

After the canvas reports success, the new env appears in the **Envs ▾** dropdown tagged with its provider (AWS/AZURE). Its three state variables select OCI, point to a private/internal GHCR package isolated from every other GitHub Environment, and select that package's `radius-state` tag. The package retains the harmless `bootstrap` tag so later workflow runs can add and remove `radius-state` versions without deleting the configured package. The hub's deploy button enables once both an Application and Environment are selected.

## Related files

- `extension.mjs` — the registered environment tools and Canvas use operation-owned direct services, verification workflow generation (`generateVerifyWorkflow`), and environment variable writes via `gh variable set ... --env`. Use the tools or wizard rather than calling private setup endpoints.
- The verification workflow templates are the canonical `verify-aws.yml` / `verify-azure.yml` (both named `Radius - Verify Credentials`) hosted in `radius-project/ai-extensions` at `.github/extension/`. The released extension fetches the matching provider template at the full source commit baked into its build, fills the `verify-ghcr-push` action reference with that same immutable SHA, commits it into the target user repo at `.github/workflows/radius-verify-credentials.yml`, then dispatches it. A fetch failure is a hard error; no generated verification workflow follows a mutable release ref.
