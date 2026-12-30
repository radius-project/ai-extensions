# Cloud E2E runbook

The short version, for whoever picks up a red **Cloud E2E** run. The [design note](../design/2026-08-cloud-e2e-environment-lifecycle.md) explains why the tier exists and how it is built; this page is only what you do.

## Read this before you read the log

A red run here is one of three completely different things, and they need three different responses:

| Class                      | What it means                                                                           | Who fixes it                              |
|----------------------------|-----------------------------------------------------------------------------------------|-------------------------------------------|
| **Product regression**     | The product issued a command that real Azure, Entra, or GitHub rejected                 | The author of the change                  |
| **Infrastructure failure** | The cloud, the identity, or the runner did not cooperate; the product is not implicated | Whoever is on call; often nobody - re-run |
| **Leaked state**           | An earlier run did not clean up, so this one refused to start                           | Cleanup, not the product                  |

**Classify before you debug.** Every other tier in this repository is hermetic, so a red run there means exactly one thing. This one does not, and the failure text of all three looks like "the cloud test failed". Treating an Azure capacity error as a product regression wastes a day; treating a real regression as flake ships the bug. If you take nothing else from this page, take the first triage step below.

## First triage step

Open the run, open the failing step, and answer one question: **did the product's own command fail, or did something around it?**

The job runs the Azure journey, then the AWS journey, even when Azure failed. Their steps are `Run Azure Cloud E2E` and `Run AWS Cloud E2E`, and the scheduled failure issue names each cloud's result. Both journeys run with the `RADIUS_CANVAS_AWS` switch on, its default, so the Azure journey also checks that Azure keeps working when the canvas adds the AWS workflows to a repository. For an AWS failure, see also [AWS journey failures](#aws-journey-failures).

1. Read the top of the failure. `assertCleanSlate()` naming a leftover artifact is **leaked state** - stop, jump to [Leaked state](#leaked-state).
2. If the failure is an `az` or Graph error before the journey reaches the product, it is **infrastructure** - jump to [Infrastructure failure](#infrastructure-failure).
3. If the journey drove the product and an assertion about what the product produced failed, it is a **product regression** - jump to [Product regression](#product-regression).

Then download the `cloud-e2e-diagnostics` artifact. It is uploaded on success as well as failure, so a passing run's artifact is the baseline you read the failing one against.

### Discovery failures

Open the `cloud-discovery-diagnostics` JSON attachment in the Playwright report or under `test-results/cloud/`. It stays in the existing `cloud-e2e-diagnostics` artifact with the same access rules and 14-day retention. Each file names the test and retry. Shared correlation IDs and operation/workflow links are not part of this capture.

Read `discovery.commands` for the step name, UTC start time, duration, timeout limit, exit code, termination signal, timeout flag, and available redacted error text. A nonzero exit is not a timeout. A missing executable can have a string exit code such as `ENOENT`. An unknown exit code stays `null`; do not infer authentication or network failure from empty output. Successful command output and command arguments are not saved.

An explicit discovery error stops the form test at once instead of waiting for the 30-minute test limit. The first error and `failure-snapshot` retain the selected resource group, cluster, namespace, available namespace options, and selector state before retries or cleanup change them. `beforeRequest` holds the state before the request was sent; `atFailure` holds the state after the error arrived. This preserves the selected target even if response rendering clears the selectors. Snapshot capture has a five-second limit. Later responses do not replace the first evidence. A `capture-error` record or an attachment write error means the evidence is incomplete and needs investigation.

Credentials are redacted before text is retained or written. Each text field is limited to 2,000 characters plus a truncation marker. Command lists have at most 16 entries, option lists have at most 100 entries, and the event count is limited to 64. `droppedEvents` reports the number of records lost at that limit. The first failure keeps its command evidence even at that limit. Do not add tokens, raw kubeconfigs, environment dumps, authentication headers, or unrestricted CLI debug output to these files. This capture makes no extra cluster queries and does not start child-workflow monitoring.

### Operation failures

Environment deletion uses one 30-minute limit for run discovery and completion after GitHub accepts the dispatch. While the run is not yet visible, Radius keeps the operation active and looks for the same correlation ID. It does not dispatch another deletion. If the run cannot be found or does not finish successfully, Radius stops before it removes credentials or GitHub state. A later successful child run does not turn the failed parent test into a pass.

For a service-principal creation failure, read the terminal operation's `failure.message` in the Playwright trace. While the create outcome is unknown, the browser does not receive the diagnostic. The operation coordinator invokes the Azure setup service directly, so the trace has no setup-endpoint `202` body. Radius shows the diagnostic in `failure.message` only when reconciliation ends. Radius preserves the command exit code, timeout flag, and available error output, even if later reads find no principal. It redacts credentials and limits each saved diagnostic to 2,000 characters, plus a truncation marker. Diagnostic text alone never authorizes a retry. Runs recorded before this fix can contain only the generic service-principal error; that missing output cannot be recovered from the trace.

After an uncertain service-principal create, Radius makes up to six reads with bounded delays. A not-found response can reflect directory propagation, so it does not prove the create failed. If the outcome stays unknown, Radius neither repeats the create nor starts cleanup. Only a definite temporary rejection, such as throttling or an application-not-found rejection, permits another create, with at most six create attempts. Stop is checked before and after each retry delay. Failure cleanup uses the operation's selected GitHub account for variable rollback, environment identity checks, and deletion. A missing account, an unreadable identity, or a replacement environment cannot authorize deletion.

Federated credential creation uses the same six-attempt Azure budget. After a definite propagation or throttling rejection, Radius uses default delays of 2, 4, 6, 8, then 10 seconds between attempts. It honors `Retry-After` values up to 10 seconds; a longer value ends the retry rather than sending a request too early. Stop is checked before the delay and before the next write. A lost or uncertain response must be reconciled first; a later not-found read alone does not authorize another write. An authorization rejection ends setup without a retry. The terminal operation retains the final Azure error if all attempts fail.

| File                               | Answers                                                         |
|------------------------------------|-----------------------------------------------------------------|
| `test-results/cloud/`              | The Playwright trace. The single most useful file here          |
| `playwright-report-cloud/`         | The HTML report, if you would rather start there                |
| `test-results/cloud-aws/`          | The AWS journey's trace and attachments                         |
| `playwright-report-cloud-aws/`     | The AWS journey's HTML report                                   |
| `aws-*.json`                       | What the AWS journey left: nodes, RDS, app roles, associations  |
| `az-account.json`                  | Which tenant and subscription the run actually authenticated to |
| `az-leftover-resource-groups.json` | Groups the run left behind                                      |
| `az-leftover-applications.json`    | Entra applications the run left behind                          |
| `gh-environments.json`             | Environments on the fixture repository                          |
| `gh-branches.json`                 | Whether the fixture branch is dirty                             |
| `gh-fixture-run-*.log`             | The **fixture repository's** failing workflow logs              |

That last one matters more than it looks. The product commits a deploy workflow to the fixture repository and dispatches it. That workflow runs _there_, not here, so its failure is invisible in this job's own log.

## Product regression

The thing the tier exists to catch: the product built a request that real Azure, Entra, or GitHub rejected, and no hermetic test could have known.

| Symptom                                                                                    | Likely cause                                                                    | First thing to do                                                                                                                                          |
|--------------------------------------------------------------------------------------------|---------------------------------------------------------------------------------|------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Graph rejects the application or federated credential the product created                  | A request shape changed - a field name, an audience, a subject claim            | Open the trace, find the request, compare it to the Graph API reference                                                                                    |
| The deploy workflow exists as a pull request rather than on the default branch             | A protected-branch-style direct commit failed after the token was minted        | Inspect the direct-commit 403 or 409. A missing `workflows: write` grant fails token creation or workflow publication instead of activating this fallback. |
| Role assignment succeeds but the deployment is denied                                      | Scope or role definition changed                                                | `az role assignment list --scope /subscriptions/<sub>/resourceGroups/<configured-resource-group>`                                                          |
| The environment exists but a variable is absent or wrong                                   | The product's variable-writing path changed                                     | `gh api repos/<fixture>/environments/radtest-<uid>/variables`                                                                                              |
| Deploy reaches `failed` instead of terminal state `complete`                               | The real dispatcher or Azure deploy workflow rejected the request               | Open the reported workflow run and use the final deploy log lines to find the first failing product command                                                |
| Deploy reaches `complete` but no ready labelled workload exists on AKS                     | The workflow went green without landing a runnable Radius application           | Fetch a fresh explicit kubeconfig with `az aks get-credentials --file <path>`, then query `radapp.io/application=<app>` with `kubectl --kubeconfig <path>` |
| The environments page never shows the environment stage one created                        | `/api/list-environments` stopped reporting it, so nothing can be deleted        | `gh api repos/<fixture>/environments` - if GitHub has it and the page does not, the regression is in the product                                           |
| `/api/delete-environment` does not answer 409 `app-deployed` for the live app              | `resolveEnvDeployment` failed to recognize the real deployment record           | Check the response's `code`, `app`, and message, then inspect `gh api repos/<fixture>/deployments`                                                         |
| `/api/delete-environment` answers 503                                                      | The deployment check threw, so the handler failed closed - by design            | The 503 body carries the underlying error. This is correct behavior for an unreadable state, not a bug in itself                                           |
| A deleted deployment remains in Canvas or leaves labelled workloads on AKS                 | The delete workflow or deployment resolver reported completion too early        | Compare `/api/list-deployments?fresh=1` with the independent `kubectl get deployments` result                                                              |
| Deployment deletion removes the GitHub Environment or product-created identity             | The delete crossed the deployment/environment ownership boundary                | Inspect the Environment variables and Entra application before attempting the final environment deletion                                                   |
| The delete returns 202 but the Environment is still on GitHub                              | The handler accepted the operation without the `gh api --method DELETE` landing | `gh api repos/<fixture>/environments/radtest-<uid>` - a 200 from GitHub after the product's 202 is a real regression                                       |
| A `Refusing to assert that ... is absent` error                                            | An absence assertion ran without the matching presence assertion                | Not a product failure. Stage one did not reach the presence assertion; fix that failure first and re-read this run                                         |
| The signed-out probe does not fail with `az-subscription-set-failed` or `az-not-logged-in` | The product no longer checks the Azure CLI sign-in before it acts               | Open the trace and find the first Azure CLI command the product ran after Create                                                                           |
| The foreign app probe does not fail with `app-registration-not-owned`                      | The product reused or changed an app registration that it does not own          | Compare the seeded app's owners, tags, and federated credentials with the values in the test failure                                                       |
| The orphan app probe does not fail with `app-registration-radius-orphaned`                 | The product no longer reads the Radius tags on an app that it does not own      | Check the seed's tags first (see [Seeded app registrations](#seeded-app-registrations)); the probe stops early if they are wrong                           |
| A refusal probe leaves a GitHub Environment behind                                         | The product wrote to GitHub before it checked Azure                             | `gh api repos/<fixture>/environments/<probe-name>`. Delete it, then find the write that moved before the check                                             |
| The second create makes a new app registration                                             | The product no longer finds the app registration that it made in stage one      | `az ad app list --filter "displayName eq 'radius-deploy-<owner>-<name>'"`. More than one match is the regression                                           |

The last of these is the failure mode with the most expensive false negative. Missing `workflows: write` fails token creation or workflow publication, while another protected-branch-style direct-commit failure can still create a fallback pull request. A journey that only checked "a workflow file exists" could therefore pass while the product never wrote to the default branch. The spec asserts the files are **on the default branch** precisely so this fails loudly. If you are tempted to relax that assertion, do not.

**Fix it in the product, with a hermetic test that would have caught it** where one can exist. A regression that can only be caught by a nightly cloud run is one nobody sees for a day.

## Infrastructure failure

The product is not implicated. Establish that, then decide whether to re-run or wait.

| Symptom                                          | Cause                                                                         | What to do                                                                                                                                                                                                                                      |
|--------------------------------------------------|-------------------------------------------------------------------------------|-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| The configured AKS cluster cannot be read        | The cluster was removed, renamed, stopped, or the runner lost access          | Verify `AIEXT_CLOUD_E2E_RESOURCE_GROUP` and `AIEXT_CLOUD_E2E_AKS_CLUSTER_NAME`, then run `az aks show` with the workflow identity                                                                                                               |
| The configured AKS location does not match       | `AIEXT_CLOUD_E2E_AZURE_LOCATION` disagrees with the live cluster              | Set the variable to the cluster's canonical Azure location, such as `centralus`, not its display name                                                                                                                                           |
| A Graph read finds nothing that was just written | Entra propagation delay                                                       | Nothing. The product retries and the fixture polls. If it fails anyway, the bound is too tight - widen it, do not add a sleep                                                                                                                   |
| `azure/login` fails                              | The federated credential does not match, or the identity was changed upstream | Compare `az-account.json` against the identity `radius-project/wellknown` publishes. The credential is federated on the default branch only                                                                                                     |
| The job is cancelled at 360 minutes              | The run genuinely hung                                                        | This should not happen: Playwright caps each stage and each cloud's suite (Azure at most 112 minutes, AWS at most 208), writing the trace first. If GitHub cancelled first, the ordering is broken - see the timeout comment in `cloud-e2e.yml` |

**Re-run rather than investigate** when the error is clearly Azure's and the same run passed yesterday. **Do not re-run repeatedly** to make a red run green: the shared cluster may retain evidence from the failed deployment, and a run that only passes sometimes is telling you something.

## Leaked state

A previous run did not clean up, so this one refused to start rather than asserting against someone else's leftovers. This is the failure the clean-slate probe exists to produce, and it is working correctly when you see it.

The cleanup workflow runs automatically once daily, two hours before the scheduled Cloud E2E run. For each expired test environment, it first dispatches the fixture repository's `delete-application.yml` workflow and waits for Radius to delete the Kubernetes and Azure resources in the application, including the Azure-backed PostgreSQL resource. Cleanup also sweeps the fixture-labelled Kubernetes workloads and stale resources in the shared Azure resource group itself, so a missing or failed dispatcher strands nothing. Labelled workloads are the kinds Radius renders, Jobs, ServiceAccounts, and the ReplicaSets and Pods made from them, which carry the same labels. Radius deletes in the background, so its delete can succeed while a Deployment's Pods still run. The workload sweep deletes owners first, in the foreground, and waits until nothing it deleted is listed, and nothing of the fixture whatever its age, unless it is labelled for a current GitHub Environment, one not yet old enough to delete. It fails, so recovery waits, when it can't list the fixture's GitHub Environments. Identity and GitHub recovery continue only after the workload sweep succeeds and either the Radius delete workflow or the shared resource group sweep succeeds. It deletes the run's Entra identity, Azure role assignments, GitHub deployment records, GitHub Environment, and GHCR state package. It also retains the legacy sweep for tagged per-run resource groups created by older workflow revisions. The sweep explicitly excludes `AIEXT_CLOUD_E2E_RESOURCE_GROUP`, even if that group later matches the legacy prefix and tags. It never deletes the configured shared resource group or AKS cluster.

Cleanup runs as four jobs. `scope` reads the pinned fixture and checks the published variable. Each cloud's job then reclaims only its own environments: `purge-azure` selects `radtest-` names and skips `radtest-aws-` names, which belong to `purge-aws` (see [AWS leaked state](#aws-leaked-state)). `reset-fixture` runs only when every cloud's job reports that all its resources are gone. It deletes the generated workflow branches and their pull requests, which can't be tied to one cloud, and then resets the fixture default branch. A cloud's job can fail because a Radius application delete failed and still report that all its resources are gone: the direct sweeps deleted them, and the job's last check found nothing left. Then the job still fails, so the failed delete stays visible, but the reset runs. On Azure, this is true only when every delete workflow run that cleanup started has finished and GitHub lists no other unfinished Azure delete run, such as one that an earlier cleanup started for an environment it then deleted. A run that cleanup cannot find, or that is still running, can still change resources, so the reset waits for a later cleanup run. Then `purge-azure` also fails, and its log names the unfinished runs, or tells that it could not list them. When no delete run can still be running and the cluster and shared resource group sweeps pass, cleanup also deletes the GHCR state of the environments it selected, because a failed delete run saves that state again as it ends. After a failed Radius delete, the legacy resource group sweep does not run, and it deletes groups without waiting. The last check of `purge-azure` therefore lists the legacy resource groups too, and a group that is still deleting holds back the reset until a later run finds it gone. If a cloud's job leaves any resource, or any other step fails, both stay in place so the next run can retry. **Run it by hand rather than deleting things yourself**:

```bash
gh workflow run cloud-e2e-cleanup.yml --repo radius-project/ai-extensions
```

By default, cleanup deletes only state that is older than 6 hours. To delete all leaked state, whatever its age, set `max_age_hours` to `0`. Do this only when no Cloud E2E run is in progress. The value must be a whole number from 0 to 720:

```bash
gh workflow run cloud-e2e-cleanup.yml --repo radius-project/ai-extensions -f max_age_hours=0
```

Cleanup verifies each delete:

| Delete                                  | Verification                                                           | Timeout     |
|-----------------------------------------|------------------------------------------------------------------------|-------------|
| Radius workloads on the shared cluster  | The labelled workloads are gone, except those of a current environment | 180 seconds |
| `default-cloud-e2e` namespace           | The namespace is gone                                                  | 120 seconds |
| Resources in the shared resource group  | Only the AKS cluster remains                                           | 300 seconds |
| Entra service principal                 | Microsoft Graph returns `Request_ResourceNotFound`                     | 60 seconds  |
| Entra application                       | Microsoft Graph returns `Request_ResourceNotFound`                     | 60 seconds  |
| GitHub deployment record                | The REST API returns `404`                                             | 60 seconds  |
| Radius environment (GitHub Environment) | The REST API returns `404`                                             | 60 seconds  |
| GHCR state package                      | The package cannot be read                                             | 12 seconds  |
| Fallback pull request and branch        | The pull request is closed and the branch is gone                      | 60 seconds  |

Each check call gets only the time that remains before its timeout. If a call stalls, cleanup stops it and its child processes, and the wait between calls never passes the timeout.

A failure that a retry cannot fix stops the step at once. Examples are HTTP `400`, `401`, `403`, `405`, `409`, `410`, or `422` from GitHub (but not a rate limit), `Forbidden` from Kubernetes, `AuthorizationFailed` from Azure, and `Authorization_RequestDenied` from Microsoft Graph. A `422` from the `delete-application.yml` dispatch means that the workflow is not on the fixture default branch, for example after a reset. In that case, Radius cannot delete the application, so the independent Kubernetes and Azure sweeps must reclaim the resources. GitHub started no run, so if no other delete run is unfinished and the Kubernetes and Azure sweeps pass, the later steps delete the environment, its GHCR state, its Entra identity, and its deployment records, and the first run can reset the branch. If a delete run is still unfinished, the branch is not reset, and a later run finishes the work. Do not delete the environment by hand.

Before cleanup resets the fixture default branch, it checks for leaked state of any age in two places. The last step of `purge-azure` checks the Entra application, legacy per-run resource groups, labelled cluster workloads, and the `default-cloud-e2e` namespace, and the last step of `purge-aws` checks the AWS stage's state. It finds the Entra application by name, also when it has no Radius tags. Then `reset-fixture` checks the GitHub Environments and GHCR state packages for both clouds' prefixes, `radtest-` and `radtest-aws-`, and it finds a state package also when its update time cannot be read. Every environment the suite creates starts with `radtest-`, so no cleanup step deletes or reports an environment or state package with any other name. The orphan probe takes its environment name from its seed, so it checks that the seed's `radius-environment` tag starts with `radtest-` and stops before the probe if it does not (see [Seeded app registrations](#seeded-app-registrations)). If either check finds anything, cleanup does not reset the branch. A reset removes the generated `delete-application.yml`, so a reset while an environment remains makes that environment harder to delete. Run cleanup again with `max_age_hours=0` to clear recent state.

The Cloud E2E run also stops at once on leaked state of any age. For example, if an earlier environment still owns the `default` namespace, the create wizard refuses the request, and the test fails at once instead of waiting for its timeout.

If you must inspect first:

```bash
# The Entra application - one per repository, not one per run
az ad app list --filter "displayName eq 'radius-deploy-<owner>-<name>'" \
  --query '[].{id:id,displayName:displayName,createdDateTime:createdDateTime}'

# Per-run environments on the fixture repository
gh api "repos/<fixture>/environments" --jq '.environments[].name'

# Legacy per-run resource groups created by older suite revisions
az group list --query "[?starts_with(name, 'radtest-canvas')].{name:name,tags:tags}"

# Whether the fixture branch is at a pinned baseline, Azure's or AWS's
gh api "repos/<fixture>/git/ref/heads/<default-branch>" --jq .object.sha
```

Two boundaries worth knowing before you go looking for a gap:

- **The shared AKS cluster is fixture scaffolding, not disposable test output.** CI requires the cluster to report provisioning state `Succeeded` and power state `Running`, then uses it for discovery and deployment. Neither fixture teardown nor scheduled cleanup deletes it. Radius application deletion removes the application's Azure and Kubernetes resources first. A label-scoped Kubernetes deletion then removes residual application workloads from the shared `default` workload namespace without deleting that namespace or unrelated workloads. After workload reclamation, cleanup deletes the separate fixture-owned `default-cloud-e2e` namespace that Radius reserves for the `cloud-e2e` application.
- **The Entra application is repository-scoped, not run-scoped.** The product derives its name from the repository alone, with no per-run uniqueness. That is why both workflows share one `concurrency` group with `cancel-in-progress: false`: two concurrent runs would contend for one Entra object, and a cancelled run strands cloud state that turns into tomorrow's leaked-state failure.
- **Product deletion and fixture reclamation own different artifacts.** Deployment deletion preserves the GitHub Environment, its variables, the repository-scoped Entra application, its federated credentials, and its role assignments so the environment can deploy again. Final environment deletion removes the GitHub Environment and its per-environment federated credentials, as implemented by `radius-project/ai-extensions#398`, while deliberately retaining the shared Entra application and role assignments. After assertions, `reclaimLeakedProductArtifacts()` runs Radius application deletion before removing identity or recovery state, then removes only the three expected assignments for the product-created service principal at the configured resource-group and AKS scopes.
- **A deployment record outlives the environment that names it.** GitHub links a deployment to its environment by name rather than by id, so deleting the environment strands its records instead of removing them, and the product never deletes them — to it, a deployment record is history, not an owned resource. Only the suite that created them can, so both fixture teardown and scheduled cleanup delete them explicitly, before the environment. Each deletion is two calls: mark the record `inactive`, then `DELETE` it. GitHub rejects deleting an active record, and a record whose job never reported a status is active by default. If any record cannot be reclaimed, both paths hold the environment back rather than deleting it, so the next sweep can still find the records by name and retry.
- **Cleanup fails closed.** If the Kubernetes workload sweep fails, or Radius application deletion and the Azure resource sweep both fail, cleanup preserves the Entra identity, role assignments, GitHub Environment, GHCR state package, generated delete workflow, and repository state so a developer can retry or investigate. If the independent sweeps prove the workload and Azure resources are gone, cleanup can reclaim the remaining identity and GitHub artifacts even when a prior teardown removed the dispatcher. If a role assignment is unexpected or cannot be removed, cleanup preserves both the service principal and its parent application registration; deleting the application would cascade-delete the principal and leave an orphaned role assignment. A successful delete command is treated as a request rather than proof: teardown and scheduled recovery poll Entra until the application registration is absent, and retry by application/client ID when deletion by object ID reports resource-not-found. GHCR cleanup likewise verifies that a package is unreadable after deletion; a DELETE `404` while the same credential can still read the package is reported as insufficient effective `delete:packages` access. Exact-name, age-qualified orphan packages may have no repository association after their source environment or repository metadata disappears, but a non-empty association to another repository is always refused.

### AWS leaked state

`purge-aws` runs the sweep in [`aws-cloud-cleanup.ts`](../../packages/adapter-canvas/test/e2e-cloud/support/aws-cloud-cleanup.ts). Until `AIEXT_CLOUD_E2E_AWS_ROLE_ARN` is set, the job succeeds with a notice and does nothing. For each AWS environment older than the age threshold, in order, it:

1. Dispatches `delete-application.yml` with a unique `correlation_id`, finds the run titled with it, and waits for it to succeed.
2. Deletes the `aws-eks` recipes' leftovers, owners before what they use, each step in both regions under one deadline: first the `mysql-*`, `postgresql-*`, and `sqlserver-*` RDS DB instances (with `--skip-final-snapshot`), the `mongo-*` DocumentDB instances, the `redis-*` ElastiCache Serverless caches, the `search-*` OpenSearch domains, the `rabbitmq-*` Amazon MQ brokers, and the `objectstorage-*` S3 buckets, each emptied first of every object version, delete marker, and unfinished multipart upload; then the `mongo-*` DocumentDB clusters (with `--skip-final-snapshot`); then the RDS DB subnet and parameter groups and the DocumentDB subnet groups; then the final `rds-snapshot-*` RDS snapshots and `mongo-*-final-*` DocumentDB cluster snapshots that carry an AWS test environment's tag. A step that fails keeps everything after it. The Bedrock models recipe creates no AWS resource. It also deletes the containers Recipe's Pod Identity associations and then its app roles, each only when its role is in the environment's folder under `/radius/apps/<fixture repository ID>/` and its `radapp.io/environment` tag names the same environment, and labelled workloads and the `default-cloud-e2e` namespace on both clusters. Labelled workloads are the kinds Radius renders, the probe Jobs, the containers Recipe's ServiceAccount, and the ReplicaSets and Pods made from them, which carry the same labels. A delete in the background, as Radius's own, removes a Deployment before its Pods, so the sweep reads and deletes the Pods too. It deletes each workload in the foreground, so the workload stays listed until its Pods are gone. It also deletes the secrets recipe's `Secret`s, those labelled `app=cloud-e2e` with a `resource` label in any namespace, but only when no other `radtest-aws-` environment is left. Like the `default-cloud-e2e` namespace, they carry no environment label, and every run's have the same names, so the sweep can't tell which environment wrote them. It never deletes a `Secret` without both labels.
3. Checks that nothing of that environment is left.
4. Deletes its deployment records and GHCR state package, then, under the deploy role's lock, removes its trust subjects, inline policy, app boundary, and access entry with the product's own removal code, and deletes its GitHub environment.

If step 2 or 3 fails, the environment keeps everything step 4 removes, so the next run can retry. If step 1 fails, the job fails. If the delete's run finished without succeeding, then, as in the Azure sweep, the environment still goes on to step 4 when steps 2 and 3 pass and fresh reads of AWS and both clusters list none of its recipe resources, app roles, Pod Identity associations, or workloads. Those reads don't take the sweep's own deletes on trust: they wait up to 2 minutes for IAM, EKS, and Kubernetes to stop listing what the sweep deleted, including a role or association a list still shows after its describe stops finding it. If anything is still listed, or can't be read, the environment keeps everything and the job names what is left. So an app delete that fails the same way every day, such as `RecipeDeletionFailed`, fails one run instead of keeping the environment's access forever. When the failed app deletes are the sweep's only failures, the sweep still fails, but it reports that all AWS resources are gone, so the fixture branch can be reset in the same run. If the sweep couldn't dispatch the run, find it, read it, or see it finish within an hour, or another `delete-application.yml` run for the environment is still going, a delete may still be using the environment's access, so the environment keeps everything for the next run. That last check also holds back an environment whose own delete succeeded. The sweep also deletes deployment records, state packages, and app boundaries of AWS environments that no longer exist, scales the main cluster's `default` and `isolated` node groups to zero, and removes a lock on the deploy role once it is 10 or more minutes old, the same rule the product uses.

It deletes a recipe resource only when it is in the account and one of the two test regions, named the way its recipe names it, tagged with a `radtest-aws-` environment, and not tagged `RadiusCreationTimestamp`. It must also be tied to a test cluster: RDS and DocumentDB instances, subnet groups, clusters, and snapshots and OpenSearch domains must be in one of the clusters' VPCs, and ElastiCache caches and Amazon MQ brokers must use a cluster's security group, which the recipes attach. An S3 bucket is in no VPC, so its name must be `objectstorage-<13 characters>-<account>-<region>-an` for the account and a test region, and every S3 call passes `--expected-bucket-owner`. It never deletes a group that another instance or cluster uses, the deploy or test role, the identity provider, a cluster, a node group, or a VPC. A read that fails stops that sweep before it deletes anything: it reads every recipe resource in both regions, and what each bucket holds, first. DocumentDB isn't offered in every region (not in us-west-1), and there RDS answers the DocumentDB reads with `InvalidParameterValue` (`Unrecognized engine name: docdb`). The sweep reads that answer, and only that one, as no DocumentDB in that region. If AWS lists a recipe resource but won't give its tags or details, the sweep can't tell whose it is: it deletes nothing of it, and every environment keeps its access until a later run can read it. A cache ElastiCache is already deleting is the exception: the sweep only waits for it to go. Deletes finish in the background, so after each delete the sweep waits for the resource to be gone, and a run that finds a resource or snapshot already being deleted waits for it instead of deleting it again. The sweep can run longer than the hour its GitHub App token lives, so it mints a new token with the same permissions every 45 minutes.

The job's last step checks, whatever their age, every recipe resource kind above, the app roles and every managed policy under the fixture repository's app path (`/radius/apps/<fixture repository ID>/`) and the Pod Identity associations whose role is under it, workloads, the recipe's `Secret`s, and the namespace on both clusters, the node groups' size, the deploy role's lock, and the deploy role's trust subjects, inline policies, and access entries. Step 4 keeps an app boundary it can't read or that an app role still uses, but deletes the GitHub environment anyway, so this check is what keeps the fixture from being reset while that boundary remains.

| Error in the job log                                                                                               | What to do                                                                                                                                                                                                                                                                                                                      |
|--------------------------------------------------------------------------------------------------------------------|---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `Deleting the Radius application in <env> failed`                                                                  | Open the fixture's `delete-application.yml` run to see why Radius couldn't delete the app. If the run finished and the sweep found nothing of `<env>` left, it removed `<env>` anyway, and the next run doesn't retry. If the message ends `A delete run may still be going`, `<env>` keeps everything and the next run retries |
| `The Radius application delete in <env> failed, and it still has ...`                                              | The environment keeps everything, and the next run retries. If the same item stays, such as an app role in the environment's folder without its `radapp.io/environment` tag, check it with the reads below and delete it by hand if it is the suite's. The next run then finishes                                               |
| `Removing <env> from deploy role ... failed` or `Removed <env>'s access, but kept its GitHub environment`          | The role is partly cleaned up and the app delete can no longer sign in. The next run's delete fails, but the sweep finishes step 4 if nothing of `<env>` is left. If it doesn't, finish it by hand, below                                                                                                                       |
| `RDS DB snapshot <id> ... has no environment tag` or `DocumentDB cluster snapshot <id> ... has no environment tag` | A warning only. The sweep can't tie the snapshot to the suite. Check its source and creation time, and delete it by hand if it is the suite's: `aws rds delete-db-snapshot --region <region> --db-snapshot-identifier <id>` or `aws docdb delete-db-cluster-snapshot --region <region> --db-cluster-snapshot-identifier <id>`   |
| `... was still there after <n> minutes` or `... snapshot <id> ... was still being deleted after 20 minutes`        | AWS hasn't finished the delete. The environment keeps its retry inputs, so the next sweep waits again. If it repeats, check the resource's status with the reads below                                                                                                                                                          |
| `<resource> ... is listed, but AWS didn't give its tags`                                                           | AWS listed the resource but answered that it is gone, or can't give its tags in its state. Every environment keeps its access. Check the resource with the reads below; the next run retries                                                                                                                                    |
| `Emptying S3 bucket <name> ...` or `Deleting S3 bucket <name> ...: ... (BucketNotEmpty)`                           | S3 kept an object, or something wrote to the bucket while the sweep emptied it, such as an app still running. The environment keeps everything, and the next sweep empties the bucket again                                                                                                                                     |
| `permissions boundary arn:aws:iam::<account>:policy/radius/apps/...` or `Kept permissions boundary ...`            | Step 4 kept an environment's app boundary. If IAM says it is in use, find the app roles that use it (`aws iam list-roles --path-prefix <the boundary's path>`), delete them, then run `aws iam delete-policy --policy-arn <arn>`                                                                                                |
| `The lock on <role> ... is less than 10 minutes old`                                                               | A run stopped while it held the lock. The next sweep removes it                                                                                                                                                                                                                                                                 |
| `<env>: Kept the access entry ...`                                                                                 | The removal couldn't read the entry twice. The message ends with the exact `aws eks delete-access-entry` command; run it once you have checked nothing else uses the entry                                                                                                                                                      |

To finish a partial step 4 by hand, first confirm that the environment has no app resources left, with the RDS and `kubectl` reads below. Then delete its inline policy (`aws iam delete-role-policy --role-name <role> --policy-name <policy>`), remove its subjects from the role's trust policy (`aws iam update-assume-role-policy`), delete its access entry if no other environment uses that cluster, and delete the GitHub environment. The next sweep reclaims its records and state package.

```bash
# Recipe leftovers in a test region
aws rds describe-db-instances --region <region> \
  --query "DBInstances[?starts_with(DBInstanceIdentifier, 'mysql-')].[DBInstanceIdentifier,DBInstanceStatus,DBSubnetGroup.VpcId]"
aws rds describe-db-snapshots --region <region> --snapshot-type manual \
  --query "DBSnapshots[?starts_with(DBSnapshotIdentifier, 'rds-snapshot-')].[DBSnapshotIdentifier,Status,VpcId]"
aws rds describe-db-clusters --region <region> --filters Name=engine,Values=docdb \
  --query "DBClusters[].[DBClusterIdentifier,Status,DBSubnetGroup]"
aws rds describe-db-cluster-snapshots --region <region> --snapshot-type manual --filters Name=engine,Values=docdb \
  --query "DBClusterSnapshots[].[DBClusterSnapshotIdentifier,Status,VpcId]"
aws elasticache describe-serverless-caches --region <region> --query "ServerlessCaches[].[ServerlessCacheName,Status]"
aws opensearch list-domain-names --region <region> --engine-type OpenSearch
aws mq list-brokers --region <region> --query "BrokerSummaries[].[BrokerName,BrokerId,BrokerState]"
aws s3api list-buckets --region <region> --bucket-region <region> --prefix objectstorage-

# What the deploy role still grants
aws iam list-role-policies --role-name <role>
aws iam get-role --role-name <role> --query Role.AssumeRolePolicyDocument
aws iam get-policy --policy-arn arn:aws:iam::<account>:policy/radius-lock-<role>
```

### AWS journey failures

The AWS journey's stages run in order, and a failed stage skips the rest. It leaves its state for `purge-aws`, which removes it. Each stage's failure names what is wrong; the attachments in `test-results/cloud-aws/` hold the evidence.

| Failing stage         | Likely cause                                                                                                                                                                | First thing to do                                                                                                                                                                                        |
|-----------------------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------|----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Preflight             | The account or clusters changed, or an earlier run left state                                                                                                               | Each finding says what to fix. For leftovers, run the cleanup workflow                                                                                                                                   |
| Create an environment | The product's AWS setup changed, or the test role lacks a permission setup now needs                                                                                        | Read the operation's error. For `AccessDenied`, find the call in CloudTrail and compare it with `build/cloud-e2e/aws/test-role-policy.json`                                                              |
| Policy simulator      | The region scope setup writes on the deploy role changed                                                                                                                    | Read `policy-simulator.json`                                                                                                                                                                             |
| Failed deploy         | The failed-deploy model deployed, failed for a reason other than its rejected key, or created something                                                                     | Read the fixture's deploy run log. The stage names what it found of the second environment in AWS or on its cluster                                                                                      |
| Fixed redeploy        | The fixed model didn't deploy, or Radius refused the ordinary delete with `RecipeCleanupInventoryUnavailable`                                                               | The refusal means the redeploy no longer clears the failed deploy's pending recipe deployment (radius-project/radius#13841, #1301). Never force the delete; the cleanup workflow removes the environment |
| Forced delete         | Radius didn't refuse the ordinary delete on the failed deploy's recipe deployment, the canvas didn't offer or send force, or the page didn't list the deployment as skipped | Only the force-delete case runs this stage. Read the two delete runs' logs and the failure, which names what differed. Never force by hand; the cleanup workflow removes the environment                 |
| Deploy                | The deploy workflow failed, or the client never reached the database                                                                                                        | Read the fixture's `gh-fixture-run-*.log` and `rds-instances.json`                                                                                                                                       |
| Connection check      | The default nodes can't reach a database, or the isolated node can                                                                                                          | Read `connection-check.json`. An isolated node that connects means its launch template lost its own security group                                                                                       |
| Delete the app        | RDS left an instance or its groups, or other than one final snapshot per instance, or a workload or `Secret` stayed                                                         | Read `aws-rds-*.json`                                                                                                                                                                                    |
| Delete an environment | The product's removal left a trust subject, inline policy, app boundary, or access entry                                                                                    | The failure lists each difference from what the live environments need                                                                                                                                   |
| Leftovers             | A stage left state behind                                                                                                                                                   | The failure lists it. Run the cleanup workflow with `max_age_hours=0`                                                                                                                                    |
| EKS token refresh     | The API server created the late `Secret` 17 minutes or less after the deploy's first token, or its time couldn't be read                                                    | Read `token-refresh.txt`. The fixture app needs a later Kubernetes write                                                                                                                                 |

The leftover check accepts the app's `default-cloud-e2e` namespace only while it holds nothing: the deploy workflow creates it and no product delete removes it, so the fixture owns it. Only a run whose leftover check passed deletes that namespace, removes its deployment records and state packages, and resets the fixture's `main` to the AWS baseline. Any other run leaves them, and its generated workflows, for the cleanup workflow.

### Weekly extended runs

Two AWS cases don't fit in the nightly, so each has its own weekly run on Monday morning, Pacific time: the force-delete case (#1301) at 03:32 and the S3 case at 03:42. The shared concurrency group runs the second after the first, and both finish about 8:00 AM. A weekly run always uses the harness host, and its run name says which case it ran: `Cloud E2E (weekly force-delete case)` or `Cloud E2E (weekly S3 case)`. Its failure goes to its own issue, `Cloud E2E weekly force-delete case failure` or `Cloud E2E weekly S3 case failure`, which only that case's next passing run closes. If its AWS journey didn't run and pass, its `Scheduled cloud alert` job reports the failure and then fails the run, even when the journey job passed.

To run either case by hand, dispatch the workflow with `aws-force-delete-case=true` or `aws-s3-case=true`, not both. Locally, set `RADIUS_CLOUD_E2E_AWS_FORCE_DELETE_CASE=on` or `RADIUS_CLOUD_E2E_AWS_S3_CASE=on`.

The two runs share the fixture with each other and with the nightly, and every run refuses another run's leftovers. So a failed weekly run can fail the one after it in preflight, and Tuesday's nightly too. When the force-delete stage fails after Radius refused the ordinary delete, the app is left with a failed delete that `purge-aws` can't remove without force, and it never forces. It still removes the environment once its reads find nothing of it, and reports the refused delete as a failure. When nothing else failed, cleanup resets the fixture in the same run. To recover the same day, dispatch the cleanup workflow with `max_age_hours=0`, then dispatch the case by hand.

## When a run is cancelled

Do not cancel a Cloud E2E run. Cancelling mid-flight can strand a deployment, an Entra application, and GitHub state, converting one slow run into a failure on the next one. The workflow is configured never to cancel itself for this reason. If a CI run must be stopped, dispatch the cleanup workflow after cancellation completes. If cleanup reports that Radius deletion failed, do not remove its retained identity or GitHub state manually; those are the recovery inputs needed to retry deletion. Cleanup always preserves the shared resource group and AKS cluster.

The AWS suite's teardown follows the same rule for the workflows it started: it never cancels one. A deploy or delete cancelled part way leaves its resource "Updating" in the saved Radius state, and every later change to it fails with a 409 `Conflict`. Teardown waits up to 15 minutes for a run still in flight. If it's still running then, teardown fails naming the run and keeps the run's state and lease. Let that run end, then dispatch the cleanup workflow, or leave it to the daily cleanup run.

## Select a Radius version

Set the optional `radius-version` dispatch input to an exact published Radius tag. Stable releases and release candidates are supported:

```bash
gh workflow run cloud-e2e.yml --repo radius-project/ai-extensions -f radius-version=v0.63.0-rc.1
```

Omit the input, or leave it blank, to use the checked-in Radius pin. Scheduled runs keep that pin. Combine `radius-version` with `canvas-host=copilot-app` to test the same version in the desktop app.

The workflow resolves the tag to its commit, downloads the installer from that commit, and computes its SHA-256 checksum. A missing release, draft release, invalid tag, or failed download stops version selection. It does not fall back to another version. The run summary records the selected tag, commit, and checksum.

Selection changes only the runner checkout and the test environment. The local managed CLI uses the selected pin. After the product creates the GitHub Environment, the fixture adds `RADIUS_RELEASE_OVERRIDE` with the selected tag, commit, and checksum. The deploy and delete runners use that value to install the matching CLI and control plane, verify the installer checksum, and load the recipe catalog from the same commit. The fixture sets the value again after environment recreation. Environment deletion removes it. No repository-wide variable or source commit is changed.

The cloud workflow pins remote templates and actions to its own source commit, so both hosts use the matching workflow support. Older Radius versions must still support the commands, chart options, recipes, and application model used by the journey. Version selection does not add compatibility for removed or missing Radius features.

## Run the journey locally

A local run uses your own Azure subscription and your own copy of the fixture repository. Never point it at `radius-project/ai-extensions-fixture`: a local run and a CI run on one repository would share the product's app registration and delete each other's state.

1. Copy the fixture. Create a private repository, keep GitHub Actions enabled on it, and push the shared fixture's `main`, `baselines/aws`, and `baselines/aws-recipes` branches to it. The copy then has the pinned commits under the same SHAs:

   ```bash
   gh repo create <you>/ai-extensions-fixture --private
   git clone https://github.com/radius-project/ai-extensions-fixture.git
   cd ai-extensions-fixture
   git fetch origin baselines/aws:baselines/aws baselines/aws-recipes:baselines/aws-recipes
   git push https://github.com/<you>/ai-extensions-fixture.git main baselines/aws baselines/aws-recipes
   ```

2. Sign in with your own GitHub CLI session. Then add the scopes a fresh login doesn't have: `workflow` to commit the generated workflows, and the package scopes to push, check, and remove the state package:

   ```bash
   gh auth login -h github.com
   gh auth refresh -h github.com -s workflow,read:packages,write:packages,delete:packages
   ```

   The run reads this session itself with `gh auth token`, and ignores any `GH_TOKEN` or `GITHUB_TOKEN` you have set. It never writes the token to the log.

   The session must not expire, because the run uses the token it read at the start for hours. Before it starts, the run calls `GET /user` once and refuses a token whose response has a `GitHub-Authentication-Token-Expiration` header, or a response it can't read. A web-browser `gh auth login` gives a session that doesn't expire; a fine-grained or expiring personal access token is refused.

3. Sign in to Azure with `az login`, then run the suite from `packages/adapter-canvas`:

   ```bash
   export RADIUS_CLOUD_E2E=1
   export AZURE_SUBSCRIPTION_ID=<your-subscription>
   export RADIUS_CLOUD_E2E_FIXTURE_REPOSITORY=<you>/ai-extensions-fixture
   export RADIUS_CLOUD_E2E_FIXTURE_BASELINE_SHA=<FIXTURE_BASELINE_SHA>
   export RADIUS_CLOUD_E2E_FIXTURE_AWS_BASELINE_SHA=<FIXTURE_AWS_BASELINE_SHA>
   export RADIUS_CLOUD_E2E_FIXTURE_AWS_RECIPES_BASELINE_SHA=<FIXTURE_AWS_RECIPES_BASELINE_SHA>
   export RADIUS_CLOUD_E2E_FIXTURE_AWS_FAILED_DEPLOY_SHA=<FIXTURE_AWS_FAILED_DEPLOY_SHA>
   export RADIUS_CLOUD_E2E_FIXTURE_AWS_FIXED_DEPLOY_SHA=<FIXTURE_AWS_FIXED_DEPLOY_SHA>
   pnpm test:cloud
   ```

   Copy the five SHAs from [`fixture-repository.ts`](../../packages/adapter-canvas/test/e2e-cloud/support/fixture-repository.ts), or use your own commits if your copy has different ones.

4. To run the AWS journey instead, set up your own account as in [AWS one-time setup](#aws-one-time-setup), and sign in to the test role through an AWS CLI profile, so the run proves the role's policy is enough. Then select AWS with `RADIUS_CLOUD_E2E_CLOUD` and name the role and clusters with the same variables CI reads, keeping the six fixture variables from step 3:

   ```bash
   export AWS_PROFILE=<a profile that assumes the test role>
   export RADIUS_CLOUD_E2E_CLOUD=aws
   export AIEXT_CLOUD_E2E_AWS_ROLE_ARN=arn:aws:iam::<account>:role/ai-extensions-cloud-e2e
   export AIEXT_CLOUD_E2E_AWS_REGION=us-east-2 AIEXT_CLOUD_E2E_AWS_EKS_CLUSTER_NAME=<main cluster>
   export AIEXT_CLOUD_E2E_AWS_SECOND_REGION=us-west-1 AIEXT_CLOUD_E2E_AWS_SECOND_EKS_CLUSTER_NAME=<second cluster>
   pnpm test:cloud
   ```

   The run takes over an hour, so keep the Mac plugged in with the lid open, and start it under `caffeinate -dims`. A Mac that sleeps stops the canvas's polling while the cloud carries on, and the stage it was in fails without saying why. The run logs a warning at the start when it is on battery power or not under `caffeinate`.

   The AWS run writes its traces to `test-results/cloud-aws/` and `playwright-report-cloud-aws/`. A run that fails leaves its state for the cleanup sweep; run it locally with the same variables, as `node packages/adapter-canvas/test/e2e-cloud/support/aws-cloud-cleanup-bundle.ts <file>` then `node <file> sweep`, with the `AWS_*` and `FIXTURE_*` variables the `purge-aws` job sets.

The run stops before it changes anything when:

- Only some of the six `RADIUS_CLOUD_E2E_FIXTURE_*` variables are set. Set all six or none.
- Any of them is set while `CI` is set. They are for local runs only.

The run signs in with your `gh` session only when `CI` isn't set and your copy's owner isn't `radius-project`. Otherwise it needs the fixture's GitHub App, which only CI has. No personal access token is used anywhere.

## Run the journey in the GitHub Copilot app

By default, the suite drives this checkout's canvas in headless Chromium on Linux. This is the production path. Scheduled runs use it unless the optional host variable selects the app. The workflow gives both hosts 360 minutes. The AWS journey runs only on the harness for now; on the app host its steps skip and say why. The app host runs the Azure journey with the AWS switch on too, because the app reads the switch from its own environment, which the host doesn't set.

You can also drive the same journey through the GitHub Copilot desktop app on a disposable GitHub-hosted Windows runner. This host is opt-in. It adds one test that runs first. The test opens a preparation session and waits for an explicit Idle status. It verifies that the session belongs to the disposable profile, points to the fixture repository and baseline, and has no edits. It then removes the old `.radius` directory before sending the modeling prompt. The Radius agent generates a new model from source. The test requires stable files, an explicit Idle status, and a fresh origin record with the correct source commit and model hash. The suite publishes that model, then runs the lifecycle and edge-case tests in the app's Radius canvas. The signed-out probe skips on this host, because the product's Azure CLI runs in the app and not in the test process.

Use one of these methods to select the app host:

| Method          | How                                                                        |
|-----------------|----------------------------------------------------------------------------|
| Manual dispatch | Set the `canvas-host` input to `copilot-app`                               |
| Scheduled runs  | Set the repository variable `AIEXT_CLOUD_E2E_CANVAS_HOST` to `copilot-app` |

The dispatch input wins over the variable. An unset or blank value selects `harness`. An unknown value stops the suite before any test starts.

App mode must run without human approval. A stored GitHub CLI PAT and the token environment variables have not completed desktop authorization on the hosted runner. Until the app provides a supported unattended authentication interface, the fixture fails explicitly on a sign-in, device-authorization, or onboarding screen. It does not start interactive sign-in, print device codes, or wait for a person. The harness host remains the unattended default.

With the app host, the job runs on `windows-2025` and installs the app with `winget`. The test builds this checkout with `build.mjs --install` and installs its extension, skills, manifest, and workflow assets under a temporary profile's `.copilot/extensions/radius` directory. It sets `USERPROFILE`, `HOME`, `APPDATA`, `LOCALAPPDATA`, `COPILOT_HOME`, the WebView2 data folder, and the Radius credential file to paths in that profile. The Azure CLI deliberately retains the disposable runner's `azure/login` configuration. Teardown stops the app before it removes the profile; a failed stop retains the profile for diagnosis.

Before app launch, the fixture runs `gh auth login --hostname github.com --git-protocol https --with-token` in the same disposable profile. It supplies the bot PAT through standard input, not command arguments. Login and verification omit token environment overrides so they use the stored account in that profile's `GH_CONFIG_DIR`. The fixture requires `gh auth status` to pass and the stored account login to match `CLOUD_E2E_PACKAGES_USER`; a mismatch stops app launch. The PAT needs the GitHub CLI login scopes (`repo`, `read:org`, and `gist`) as well as the app and package permissions described below. The credential store belongs to the disposable runner and is not copied from a developer machine.

The hosted Windows runner starts the app with elevated rights. WebView2 150 and later ignore the debugging environment variable in an elevated process. The workflow therefore sets `HKLM\SOFTWARE\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments`, with the value name `github.exe` and data `--remote-debugging-port=9222`. It refuses to replace an existing value. An always-run cleanup step removes only the value that this run created. The policy applies only to the app on the disposable runner, not to all WebView2 applications. Do not set it on a local or self-hosted machine. See the [WebView2 elevation requirement](https://github.com/MicrosoftEdge/WebView2Feedback/issues/5645#issuecomment-4934355430).

The CDP endpoint can answer before the app page leaves `about:blank`. After connecting, the fixture checks all browser contexts for up to three minutes until an app page is available. It then requires the signed-in shell without changing authentication or onboarding state. A page timeout reports the last target URLs; a lost browser connection stops the wait. Neither condition skips app cleanup, whose error message includes the failed cleanup operation's cause.

**Local and self-hosted app runs are refused before cloud setup.** The desktop can use Windows native storage paths that ignore environment overrides. `COPILOT_HOME` alone does not prove full desktop isolation. Until that boundary is qualified, use the existing harness locally and use a disposable GitHub-hosted Windows runner for app mode. The guard uses GitHub's built-in `GITHUB_ACTIONS` and `RUNNER_ENVIRONMENT` values; do not set these by hand to bypass it. The test also refuses to start if `github.exe` is already running.

The optional `AIEXT_CLOUD_E2E_CANVAS_HOST` variable is new; no new secret is required. App sign-in, extension discovery, loaded-bundle identity, and the project-add UI still need qualification on the runner. The suite uses UI controls for mutations, direct canvas navigation and API reads for assertions, and Git for model publication. A passing unit test or test-list command does not prove that desktop journey.

## Required configuration

The workflow reads these repository Actions variables:

| Variable                             | Current value                          | Purpose                                           |
|--------------------------------------|----------------------------------------|---------------------------------------------------|
| `AIEXT_CLOUD_E2E_FIXTURE_REPOSITORY` | `radius-project/ai-extensions-fixture` | Confirms the repository pinned by the test source |
| `AIEXT_CLOUD_E2E_AZURE_LOCATION`     | `centralus`                            | Confirms the live cluster's Azure location        |
| `AIEXT_CLOUD_E2E_RESOURCE_GROUP`     | `ai_extensions_test`                   | Selects the precreated resource group             |
| `AIEXT_CLOUD_E2E_AKS_CLUSTER_NAME`   | `ai_extensions_aks`                    | Selects the precreated AKS cluster                |
| `AIEXT_CLOUD_E2E_FOREIGN_APP_NAME`   | Not set                                | Optional. Names the seeded foreign app            |
| `AIEXT_CLOUD_E2E_ORPHAN_APP_NAME`    | Not set                                | Optional. Names the seeded orphan app             |

The fixture repository is pinned by [`FIXTURE_BASELINE_SHA`](../../packages/adapter-canvas/test/e2e-cloud/support/fixture-repository.ts). The AWS baseline is pinned next to it, and the fixture's `baselines/aws` branch keeps it reachable, along with the two failed-deploy models, pinned as `FIXTURE_AWS_FAILED_DEPLOY_SHA` and `FIXTURE_AWS_FIXED_DEPLOY_SHA`. The failed-deploy stages commit each model's `.radius/` onto the fixture branch for their deploy, then put the baseline's back; teardown and cleanup reset the branch as usual. The AWS recipe stage's baseline is pinned there too, and the fixture's `baselines/aws-recipes` branch keeps it reachable. A run starts only when the fixture branch is at one of the pinned baselines, and moves it to its own baseline after the rest of the clean-slate check passes. If the fixture repository doesn't have the pinned commit, the run stops right after cloning, before it changes anything, and names the branch to push it to: `main` for the Azure baseline, `baselines/aws` for the AWS one, and `baselines/aws-recipes` for the AWS recipes one. Cleanup resets the branch to the Azure baseline. CI requires both cluster variables, verifies the cluster through `az aks show`, and fails before the product journey if either value is absent, malformed, inaccessible, in a different location, not fully provisioned, or stopped. Local runs may omit both variables to provision disposable infrastructure in the developer's own subscription.

### AWS configuration

The AWS stage and its cleanup read these repository Actions variables. None of them is secret: the jobs sign in with OIDC. Setting `AIEXT_CLOUD_E2E_AWS_ROLE_ARN` turns the AWS steps on; until then they skip with a notice. Set all five together.

| Variable                                      | Value in `radius-test`                                   | Purpose                                     |
|-----------------------------------------------|----------------------------------------------------------|---------------------------------------------|
| `AIEXT_CLOUD_E2E_AWS_ROLE_ARN`                | `arn:aws:iam::179022619019:role/ai-extensions-cloud-e2e` | The test role the job signs in to           |
| `AIEXT_CLOUD_E2E_AWS_REGION`                  | `us-east-2`                                              | The main cluster's region                   |
| `AIEXT_CLOUD_E2E_AWS_EKS_CLUSTER_NAME`        | `ai-extensions-e2e-use2`                                 | The main cluster, which has the node groups |
| `AIEXT_CLOUD_E2E_AWS_SECOND_REGION`           | `us-west-1`                                              | The second cluster's region                 |
| `AIEXT_CLOUD_E2E_AWS_SECOND_EKS_CLUSTER_NAME` | `ai-extensions-e2e-usw1`                                 | The second cluster, which has no nodes      |

Neither region may be `us-west-2`, which Radius's own tests and their cleanup job use.

### AWS one-time setup

An account administrator creates the clusters, the two roles, the deploy role's boundary, and a spend alarm once, from the files in [`build/cloud-e2e/aws/`](../../build/cloud-e2e/aws/). The test role can't create or delete roles, so setup fails rather than creating a deploy role if this hasn't been done. Run each block from the repository root with `eksctl` 0.226 or later. Steps 1 and 3 run in a subshell, so a failed command stops the step without closing your shell. `build/scripts/cloud-e2e-aws-runbook_test.sh` runs both against stubs on every pull request:

```bash
export ACCOUNT=179022619019 CI_REPO=radius-project/ai-extensions
export FIXTURE_REPO=radius-project/ai-extensions-fixture FIXTURE_REPO_ID=1361595003
export MAIN_REGION=us-east-2 MAIN_CLUSTER=ai-extensions-e2e-use2
export SECOND_REGION=us-west-1 SECOND_CLUSTER=ai-extensions-e2e-usw1
# The name the product's defaultAwsDeployRoleName gives the fixture repository.
export DEPLOY_ROLE=radius-deploy-radius-project-ai-extensions-fixture
export BUDGET_EMAIL=<alert address>
WORK=$(mktemp -d)
for file in build/cloud-e2e/aws/*; do envsubst <"$file" >"$WORK/${file##*/}"; done
```

1. Create the clusters on EKS's default Kubernetes version, only while that version is in standard support. eksctl's own default can be past standard support, and EKS won't move a cluster on such a version to standard support. eksctl refuses `--version` with `-f`, so the block writes the version into the rendered copies, and the files in `build/cloud-e2e/aws/` stay unpinned. It then puts both clusters on standard support, and stops if either doesn't get there, so a cluster never sits on extended support unnoticed. The main cluster starts with one node so eksctl's add-on wait doesn't depend on CoreDNS starting with no nodes. `--write-kubeconfig=false` leaves your kubeconfig alone.

   ```bash
   (
     set -eu
     K8S_VERSION=$(aws eks describe-cluster-versions --region "$MAIN_REGION" --default-only \
       --query "clusterVersions[?versionStatus=='STANDARD_SUPPORT'].clusterVersion | [0]" --output text)
     case "$K8S_VERSION" in
       "" | None)
         echo "EKS's default Kubernetes version isn't in standard support. List the ones that are with: aws eks describe-cluster-versions --region $MAIN_REGION --version-status STANDARD_SUPPORT" >&2
         exit 1 ;;
     esac
     for file in main-cluster second-cluster; do
       envsubst <"build/cloud-e2e/aws/$file.yaml" \
         | awk -v version="$K8S_VERSION" '{ print } /^metadata:$/ { print "  version: \"" version "\"" }' \
         >"$WORK/$file.yaml"
       grep -qx "  version: \"$K8S_VERSION\"" "$WORK/$file.yaml" || {
         echo "Couldn't set the Kubernetes version in $WORK/$file.yaml." >&2
         exit 1
       }
     done
     eksctl create cluster -f "$WORK/main-cluster.yaml" --write-kubeconfig=false
     eksctl create cluster -f "$WORK/second-cluster.yaml" --without-nodegroup --write-kubeconfig=false
     # The configs install only the add-ons they list, so eksctl doesn't add
     # metrics-server: with no nodes its API has no endpoints, and Kubernetes
     # then can't finish deleting a namespace. Preflight refuses a cluster that
     # has it. On a cluster made before this, delete it:
     #   aws eks delete-addon --cluster-name <cluster> --region <region> --addon-name metrics-server
     aws eks create-addon --cluster-name "$SECOND_CLUSTER" --region "$SECOND_REGION" \
       --addon-name eks-pod-identity-agent --tags ai-extensions-cloud-e2e=infrastructure
     for c in "$MAIN_CLUSTER:$MAIN_REGION" "$SECOND_CLUSTER:$SECOND_REGION"; do
       name=${c%%:*} region=${c##*:}
       update=$(aws eks update-cluster-config --name "$name" --region "$region" \
         --upgrade-policy supportType=STANDARD --query update.id --output text) || {
         echo "EKS refused to put $name on standard support. Don't go on until it is." >&2
         exit 1
       }
       # The update finishes asynchronously. Wait up to five minutes.
       for _ in $(seq 30); do
         update_status=$(aws eks describe-update --name "$name" --region "$region" \
           --update-id "$update" --query update.status --output text)
         [ "$update_status" = InProgress ] || break
         sleep 10
       done
       support=$(aws eks describe-cluster --name "$name" --region "$region" \
         --query cluster.upgradePolicy.supportType --output text)
       if [ "$update_status" != Successful ] || [ "$support" != STANDARD ]; then
         echo "Putting $name on standard support didn't finish: update $update is $update_status, and its support type is $support. Don't go on until it's STANDARD." >&2
         exit 1
       fi
     done
   )
   ```

   With no nodes, CoreDNS on the second cluster reports `DEGRADED`, which is expected.

2. Add the isolated node group. Its launch template sets its own security group, so EKS doesn't add the node to the cluster security group and nothing allows TCP 3306 from it. Then scale the default group to zero, where it stays between runs.

   ```bash
   VPC_ID=$(aws eks describe-cluster --name "$MAIN_CLUSTER" --region "$MAIN_REGION" --query cluster.resourcesVpcConfig.vpcId --output text)
   CLUSTER_SG=$(aws eks describe-cluster --name "$MAIN_CLUSTER" --region "$MAIN_REGION" --query cluster.resourcesVpcConfig.clusterSecurityGroupId --output text)
   ISOLATED_SG=$(aws ec2 create-security-group --region "$MAIN_REGION" --vpc-id "$VPC_ID" \
     --group-name ai-extensions-e2e-isolated-nodes \
     --description "Cloud E2E isolated nodes, outside the EKS cluster security group" \
     --tag-specifications "ResourceType=security-group,Tags=[{Key=ai-extensions-cloud-e2e,Value=infrastructure}]" \
     --query GroupId --output text)
   aws ec2 authorize-security-group-ingress --region "$MAIN_REGION" --group-id "$ISOLATED_SG" \
     --ip-permissions "IpProtocol=-1,UserIdGroupPairs=[{GroupId=$CLUSTER_SG}]"
   LT_ID=$(aws ec2 create-launch-template --region "$MAIN_REGION" \
     --launch-template-name ai-extensions-e2e-isolated \
     --launch-template-data "{\"SecurityGroupIds\":[\"$ISOLATED_SG\"],\"MetadataOptions\":{\"HttpTokens\":\"required\",\"HttpPutResponseHopLimit\":2}}" \
     --tag-specifications "ResourceType=launch-template,Tags=[{Key=ai-extensions-cloud-e2e,Value=infrastructure}]" \
     --query LaunchTemplate.LaunchTemplateId --output text)
   NODE_ROLE=$(aws eks describe-nodegroup --cluster-name "$MAIN_CLUSTER" --nodegroup-name default --region "$MAIN_REGION" --query nodegroup.nodeRole --output text)
   PUBLIC_SUBNETS=$(aws ec2 describe-subnets --region "$MAIN_REGION" \
     --filters "Name=vpc-id,Values=$VPC_ID" "Name=map-public-ip-on-launch,Values=true" \
     --query 'Subnets[].SubnetId' --output text)
   aws eks create-nodegroup --region "$MAIN_REGION" --cluster-name "$MAIN_CLUSTER" \
     --nodegroup-name isolated --node-role "$NODE_ROLE" --subnets $PUBLIC_SUBNETS \
     --launch-template "id=$LT_ID,version=1" --instance-types t3.small \
     --scaling-config minSize=0,maxSize=1,desiredSize=0 \
     --labels radius-e2e/pool=isolated \
     --taints key=radius-e2e/isolated,value=true,effect=NO_SCHEDULE \
     --tags ai-extensions-cloud-e2e=infrastructure
   aws eks wait nodegroup-active --region "$MAIN_REGION" --cluster-name "$MAIN_CLUSTER" --nodegroup-name isolated
   aws eks update-nodegroup-config --region "$MAIN_REGION" --cluster-name "$MAIN_CLUSTER" \
     --nodegroup-name default --scaling-config minSize=0,maxSize=2,desiredSize=0
   ```

3. Create the test role. It trusts only this repository's `main` branch, and its sessions last six hours. For a few seconds after IAM creates the role, EKS can refuse it as `invalid principal`, so the block waits for the role and retries that one error for up to a minute.

   ```bash
   (
     set -eu
     aws iam create-role --role-name ai-extensions-cloud-e2e --max-session-duration 21600 \
       --description "ai-extensions Cloud E2E: runs canvas setup, checks, and cleanup" \
       --assume-role-policy-document "file://$WORK/test-role-trust.json" \
       --tags Key=ai-extensions-cloud-e2e,Value=infrastructure
     aws iam put-role-policy --role-name ai-extensions-cloud-e2e --policy-name cloud-e2e \
       --policy-document "file://$WORK/test-role-policy.json"
     aws iam wait role-exists --role-name ai-extensions-cloud-e2e
     for c in "$MAIN_CLUSTER:$MAIN_REGION" "$SECOND_CLUSTER:$SECOND_REGION"; do
       attempt=1
       until output=$(aws eks create-access-entry --cluster-name "${c%%:*}" --region "${c##*:}" \
         --principal-arn "arn:aws:iam::$ACCOUNT:role/ai-extensions-cloud-e2e" \
         --tags ai-extensions-cloud-e2e=infrastructure 2>&1); do
         case "$output" in
           *"invalid principal"*) [ "$attempt" -lt 6 ] ;;
           *) false ;;
         esac || {
           echo "$output" >&2
           exit 1
         }
         attempt=$((attempt + 1))
         sleep 10
       done
       aws eks associate-access-policy --cluster-name "${c%%:*}" --region "${c##*:}" \
         --principal-arn "arn:aws:iam::$ACCOUNT:role/ai-extensions-cloud-e2e" \
         --policy-arn arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy --access-scope type=cluster
     done
   )
   ```

4. Create the deploy role, with the boundary, the trust policy the product leaves when no environment uses the role, and the three tags the product puts on a role it creates, so setup reuses it.

   ```bash
   aws iam create-policy --policy-name ai-extensions-cloud-e2e-deploy-boundary \
     --policy-document "file://$WORK/deploy-role-boundary.json" \
     --description "Most the ai-extensions Cloud E2E deploy role can ever do" \
     --tags Key=ai-extensions-cloud-e2e,Value=infrastructure
   aws iam create-role --role-name "$DEPLOY_ROLE" \
     --description "Radius deploy identity for $FIXTURE_REPO" \
     --assume-role-policy-document "file://$WORK/deploy-role-trust.json" \
     --permissions-boundary "arn:aws:iam::$ACCOUNT:policy/ai-extensions-cloud-e2e-deploy-boundary" \
     --tags "file://$WORK/deploy-role-tags.json"
   ```

5. Create the service-linked roles the recipes' services use. The deploy role's boundary denies creating them, so the first deploy of a service fails without its role. An existing role answers `InvalidInput` (`has been taken in this account`), which is fine. DocumentDB uses RDS's role.

   ```bash
   for service in rds elasticache opensearchservice mq; do
     aws iam create-service-linked-role --aws-service-name "$service.amazonaws.com"
   done
   ```

   They are `AWSServiceRoleForRDS`, `AWSServiceRoleForElastiCache`, `AWSServiceRoleForAmazonOpenSearchService`, and `AWSServiceRoleForAmazonMQ`.

6. Create the spend alarm: a $200 monthly budget for the two test regions, with one email alert when actual spend passes $200. Expected spend is about $155, near 80% of the budget, so an earlier or forecast alert would fire most months.

   ```bash
   aws budgets create-budget --account-id "$ACCOUNT" --budget "file://$WORK/budget.json" \
     --notifications-with-subscribers "file://$WORK/budget-notifications.json"
   ```

7. Set the [AWS variables](#aws-configuration).

The deploy role's boundary caps only the deploy role. The app roles it creates through EKS Pod Identity are capped by the product's app boundary, and the test role can write that boundary, because IAM can't limit what a policy contains. This is an accepted risk for the shared test account, because the account already allows broader access to other CI. [#1276](https://github.com/radius-project/ai-extensions/issues/1276) is the fast follow that removes it: the deploy identity stops creating IAM roles. For further hardening, an organization administrator can add a service control policy that denies `iam:*`, `sts:AssumeRole`, `organizations:*`, `account:*`, and `s3:PutAccountPublicAccessBlock` to principals matching `arn:aws:iam::*:role/radius/apps/*` (an `ArnLike` condition on `aws:PrincipalArn`). See [How the test signs in to AWS](../design/2026-11-aws-cloud-e2e.md#how-the-test-signs-in-to-aws).

Before applying a change to a policy file, validate it. These calls are read-only:

```bash
for file in test-role-policy deploy-role-boundary; do
  aws accessanalyzer validate-policy --policy-type IDENTITY_POLICY --policy-document "file://$WORK/$file.json"
done
for file in test-role-trust deploy-role-trust; do
  aws accessanalyzer validate-policy --policy-type RESOURCE_POLICY \
    --validate-policy-resource-type AWS::IAM::AssumeRolePolicyDocument --policy-document "file://$WORK/$file.json"
done
# For example, the test role can't delete a cluster. The policy must be
# compact JSON here; a pretty-printed file is refused.
aws iam simulate-custom-policy --policy-input-list "$(jq -c . "$WORK/test-role-policy.json")" \
  --action-names eks:DeleteCluster \
  --resource-arns "arn:aws:eks:$MAIN_REGION:$ACCOUNT:cluster/$MAIN_CLUSTER"
# And the deploy role can't create an app role without its boundary, even
# with an identity policy that allows everything.
aws iam simulate-custom-policy \
  --policy-input-list '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"*","Resource":"*"}]}' \
  --permissions-boundary-policy-input-list "$(jq -c . "$WORK/deploy-role-boundary.json")" \
  --action-names iam:CreateRole \
  --resource-arns "arn:aws:iam::$ACCOUNT:role/radius/apps/$FIXTURE_REPO_ID/radtest-aws-1/radius-app-web"
```

`packages/adapter-canvas/test/ci/cloud-e2e-aws-setup.test.ts` checks the same allow and deny cases on every pull request, with the product's own policies as the deploy role's.

For a local run in your own account, use your account, your copy of the fixture, and the deploy role name the product gives it. Also add a statement to the test role's trust policy that lets your own IAM user assume the role, and sign in through it, so the run proves the policy is enough. Don't set the variables there.

To apply a changed policy file to an existing setup, render the files as above, then:

```bash
# A managed policy keeps at most five versions. Delete the oldest
# non-default one first if it already has five.
aws iam create-policy-version \
  --policy-arn "arn:aws:iam::$ACCOUNT:policy/ai-extensions-cloud-e2e-deploy-boundary" \
  --policy-document "file://$WORK/deploy-role-boundary.json" --set-as-default
aws iam put-role-policy --role-name ai-extensions-cloud-e2e --policy-name cloud-e2e \
  --policy-document "file://$WORK/test-role-policy.json"
```

If you can't create a policy version, recreate the deploy role and its boundary instead: delete the role, delete the boundary, then run step 4 again. Do this only while the deploy role is empty: no environment uses it, so it has the deny-only trust policy, no inline policies, no access entries, and no lock. Otherwise environments lose their access.

### Seeded app registrations

Two refusal probes need an Entra app registration that the CI identity does not own. CI cannot make these apps, because an app that the CI identity creates is owned by it. An administrator makes them one time. If a variable is not set, its probe skips and gives the reason. The other tests still run.

Use an identity that is **not** the CI service principal. That identity can stay the owner, or you can remove all owners. Do not add the CI service principal as an owner.

Before enabling either probe, an administrator must give the bootstrap identity Microsoft Graph **Application.Read.All** application permission and grant tenant admin consent. In Entra, open the app registration whose client ID is stored in `AZURE_CLIENT_ID`, then select **API permissions > Add a permission > Microsoft Graph > Application permissions > Application.Read.All** and grant admin consent. Keep `Application.ReadWrite.OwnedBy` for changes to apps that CI owns; do not grant `Application.ReadWrite.All`. The extra grant permits read-only snapshots of seed apps that CI does not own. This repository change does not apply that tenant grant.

1. Make the foreign app. Give it a unique name and no tags.

   ```bash
   az ad app create --display-name radius-cloud-e2e-foreign-app
   ```

2. Make the orphan app. Give it the tags that Radius writes for the fixture repository. Use an environment name that starts with `radtest-` and that no run uses.

   ```bash
   az ad app create --display-name radius-cloud-e2e-orphan-app
   az rest --method PATCH \
     --url "https://graph.microsoft.com/v1.0/applications(appId='<orphan-app-id>')" \
     --body '{"tags":["radius-managed","radius-repo:radius-project/ai-extensions-fixture","radius-environment:radtest-orphan-probe"]}'
   ```

3. Add a sentinel federated credential to **each** seed. Replace `<seed-app-id>` with the app's client ID and run this command once for each app.

   ```bash
   az rest --method POST \
     --url "https://graph.microsoft.com/v1.0/applications(appId='<seed-app-id>')/federatedIdentityCredentials" \
     --body '{"name":"radius-cloud-e2e-sentinel","issuer":"https://sentinel.invalid","subject":"radius-cloud-e2e:never-a-workflow","audiences":["api://AzureADTokenExchange"]}'
   ```

   The reserved `.invalid` issuer cannot issue real workflow tokens, and the subject is not a GitHub workflow subject. Do not replace these values with a real issuer or repository. This credential proves that refusal preserves an existing credential, not just an empty list.

4. With the bootstrap identity signed in, verify that `az ad app owner list --id <seed-app-id>` and `az ad app federated-credential list --id <seed-app-id>` succeed for each seed. If either command fails, correct the read grant before enabling the probes. Do not add CI as an owner.

5. Set `AIEXT_CLOUD_E2E_FOREIGN_APP_NAME` and `AIEXT_CLOUD_E2E_ORPHAN_APP_NAME` to the two display names.

Each probe reads its app before it starts. It stops with a clear message if the sentinel is missing or has different trust settings, if the CI identity owns the app, if the foreign app has the `radius-managed` tag, or if the orphan app does not have the correct tags. After the refusal, the probe reads the app again and fails if its tags, owners, or any credential's ID, name, issuer, subject, or audiences changed. The fixture registers a probe environment for teardown only after it verifies that the environment is absent, before submission. If a probe fails and leaves that environment behind, guarded teardown removes it. It does not register pre-existing environments or delete seeded Entra apps. The scheduled cleanup deletes apps only by the product's name, `radius-deploy-<owner>-<name>`, so it does not delete the seeded apps.

Credential checks can leave GitHub deployment records even when create is refused. For every registered probe name, teardown lists all pages of records, marks each record inactive, and deletes it before deleting the environment. It clears these records even when the environment is already absent. If listing, deactivation, or record deletion fails, teardown reports the failure and retains any existing environment for recovery. Other registered probes still receive cleanup.

The dedicated Cloud E2E GitHub App must remain installed only on the fixture repository with `actions: write`, `actions_variables: write`, `administration: write`, `contents: write`, `deployments: write`, `environments: write`, `pull_requests: write`, `secrets: write`, and `workflows: write`. Two of those are easy to get wrong. `administration: write` is what GitHub requires to create a deployment environment, so `read` is not enough. The API name for environment variable management is `actions_variables`, not `variables`. Grant no Packages permission: scheduled cleanup reaches GHCR through `GH_RAD_CI_BOT_PAT` instead, because the journey mints its token without permission inputs and would otherwise inherit package write. Store its client ID and private key as `CLOUD_E2E_BOT_CLIENT_ID` and `CLOUD_E2E_BOT_PRIVATE_KEY`.

The organization-level `GH_RAD_CI_BOT_PAT` secret is already visible to all organization repositories. It belongs to `rad-ci-bot` and needs `read:packages`, `write:packages`, and `delete:packages`. `CLOUD_E2E_PACKAGES_USER` stores only the account login. In harness mode, repository and workflow APIs use the short-lived fixture-scoped GitHub App token.

In app mode, that existing PAT also supplies `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, and `GITHUB_TOKEN` to the desktop and its extension. The account therefore also needs a Copilot entitlement and access to the fixture repository, environment management, and workflow publication and dispatch. Package scopes alone are not sufficient. The test runner still uses its renewable installation token for fixture setup, assertions, model publication, and cleanup. This is a different product authentication path from the harness; do not infer the PAT's permissions from its secret name.

The first dispatched run reached Azure login and GitHub App token creation, then exposed a Playwright worker handoff defect before any lifecycle stage ran. That defect was corrected in #812. **Create, deploy, deployment deletion, and environment deletion still require a successful real-cloud run.**
