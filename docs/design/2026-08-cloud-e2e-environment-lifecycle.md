# Cloud end-to-end tests for the environment lifecycle

- **Author**: Nicole James (@nicolejms)
- **Date**: 2026-08

## Overview

The Radius Canvas extension helps a developer model an application and then wires up everything needed to deploy it: it creates an Azure app registration, federates it to GitHub so Actions can authenticate without a stored secret, assigns it a role, creates a GitHub Environment holding the resulting configuration, and commits deployment workflows to the repository. Later it can undo all of that.

Almost every step is an external side effect. Today no test performs any of them for real. Every test layer replaces `gh`, `az`, `rad`, and `kubectl` with a generated fake, so the suite proves the extension _sends_ the right commands, never that Azure and GitHub _accept_ them or that the resulting credential actually works.

This design adds a twelfth test layer, **Cloud E2E**, that runs the existing browser test harness against real GitHub and real Azure. It is opt-in, never a pull request gate, and reuses the Azure subscription and identity automation the Radius functional tests already use.

No production code changes. The work is a mode switch in the test harness, a fixture that owns per-run cloud resources, a spec directory, and a scheduled workflow.

> **Update:** The suite now has an opt-in second canvas host, the GitHub Copilot desktop app on a disposable GitHub-hosted Windows runner. Select `canvas-host=copilot-app` at dispatch, or set the optional repository host variable. Local and self-hosted app runs fail before cloud setup because full desktop storage isolation is not qualified. The test verifies the session checkout, removes the baseline model, and asks the Radius agent to generate `.radius/app.bicep`. It checks the new origin record before publication and then runs the same lifecycle tests in the app. The default remains the harness; the outer workflow timeout covers both hosts. App-mode product operations use the existing bot PAT rather than the fixture installation token. See the [runbook](../eng/CLOUD_E2E_RUNBOOK.md#run-the-journey-in-the-github-copilot-app).

## Terms and definitions

| Term                       | Definition                                                                                                                                                                                   |
|----------------------------|----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| App registration           | An Azure Entra identity. The extension creates or reuses one per repository, with a federated credential for each environment that needs to authenticate to Azure.                           |
| Federated credential (FIC) | A trust rule letting a specific GitHub Actions job exchange its OIDC token for an Azure token, with no stored secret.                                                                        |
| Bootstrap identity         | The identity the test runner signs in as. It stands in for the signed-in developer the extension expects — not for anything the product creates.                                             |
| Fixture repository         | A dedicated GitHub repository playing the role of the user's application repository during a run.                                                                                            |
| Offline                    | A test that touches no network, credential, or mutable external resource. Every layer today is offline.                                                                                      |
| Provenance                 | The extension's record of whether it created a credential or found one already there. It decides whether deletion removes or keeps that credential.                                          |
| `wellknown`                | [`radius-project/wellknown`](https://github.com/radius-project/wellknown), the Terraform repository owning Radius test identities and publishing them into repository secrets and variables. |

## Objectives

> **Issue Reference:** [#581](https://github.com/radius-project/ai-extensions/issues/581) — the missing journey coverage for environment deletion. The feature under test is [#303](https://github.com/radius-project/ai-extensions/issues/303).

### Goals

- Prove the create-environment flow works against the real Microsoft Graph, Azure Resource Manager, and GitHub APIs.
- Establish a harness and fixture that the later deploy and deletion stages plug into without redesign.
- Assert cloud state by querying Azure and GitHub directly, never by reading the extension's own status display.
- Reuse Radius's existing test subscription, identity automation, cleanup jobs, and registry instead of building a parallel estate.
- Never run these tests on pull requests, so an Azure or GitHub outage cannot stop anyone from merging.

Success means one thing: a nightly run that fails when the product breaks the cloud contract, and only then. The run records the checked-out `ai-extensions` commit and fixture baseline, but it does not claim to identify one culprit automatically: [#790](https://github.com/radius-project/ai-extensions/issues/790) tracks failure triangulation from the last successful run to the first failing run.

### Non-goals

- **Testing the agentic modeling flow.** Generating `app.bicep` involves model interaction that is neither deterministic nor cheap. The fixture repository carries a pre-modeled application so the lifecycle stages can be tested in isolation. Modeling keeps its existing offline coverage.
- **Making this a required check.** It is slow, costs money, and depends on Azure and GitHub being up. `live-tests.yml` already sets the opt-in, scheduled, non-blocking precedent.
- **Testing AWS.** Azure is where credential provisioning is most involved. AWS follows once the shape is proven.
- **Replacing offline tests.** This layer covers only facts that require a real cloud.
- **Deploy and deletion stages.** They ship as follow-up pull requests. The deploy and deletion workflows they exercise are already merged, so these stages are sequenced after the create-environment journey for review size, not because they wait on anything.

### User scenarios

#### User story 1

As a maintainer reviewing a change to credential setup, I want evidence that the app registration, federated credential, and role assignment it produces are accepted by Azure and are sufficient for a real workflow to authenticate — not just that the right `az` arguments were assembled.

#### User story 2

As a maintainer reviewing a change to environment deletion, I want evidence that cloud state is genuinely gone, established by querying Azure and GitHub rather than by trusting the extension's completion status.

## User experience (if applicable)

Developer-facing only. The surface is one package script and one environment flag.

**Sample input:**

```bash
# From packages/adapter-canvas. Needs an authenticated `az` session and a GH_TOKEN.
RADIUS_CLOUD_E2E=1 pnpm test:cloud
```

**Which credentials apply where.** The dedicated bootstrap identity described below exists
for _CI_, where there is no human to be signed in. A developer running the command above
uses **their own** `az` session and **their own** `GH_TOKEN`, against **their own**
subscription and **their own** fork of the fixture repository — never the shared test
identity, whose credentials are not extractable from CI anyway. That is not a weaker
configuration: the product is written for a signed-in human, so a local run exercises its
primary path, and CI is the one that needs the service-principal accommodation in step 4.
The consequence to plan for is that a local run and CI are not identical environments, so
an identity-sensitive failure can reproduce in one and not the other. The fork is selected
through the six `RADIUS_CLOUD_E2E_FIXTURE_*` variables described under
[Two product behaviors the fixture must respect](#two-product-behaviors-the-fixture-must-respect);
they are refused when `CI` is set, so they cannot affect the nightly run.

**Sample output:**

```text
Running 1 test using 1 worker
  ✓ [cloud] create environment provisions Azure and GitHub state (214.8s)

  1 passed (3.7m)
```

Without the flag the suite skips rather than fails, so an ordinary `pnpm test` is never broken by absent credentials.

## Design

### High-level design

[`CanvasHarness`](../../packages/adapter-canvas/test/e2e/support/canvas-harness.ts) already owns server lifecycle, temporary directories, credential isolation, `PATH` construction, and `fetch` interception. Going live is therefore not a new harness — it is a switch on the four seams that fake the outside world:

| Seam               | Fake mode (today)                                       | Cloud mode (new)                                          |
|--------------------|---------------------------------------------------------|-----------------------------------------------------------|
| `PATH`             | Prepend a generated fake-CLI directory (`writeFakeCli`) | Use the real `gh`, `az`, `rad`, `kubectl`                 |
| `GH_TOKEN`         | A placeholder string (`PLACEHOLDER_SECRET`)             | Read from the environment (developer or GitHub App token) |
| `globalThis.fetch` | `createHarnessFetch` stubs registry calls               | Pass through                                              |
| Workspace          | An empty temporary directory (`mkdtemp`)                | A clone of the fixture repository                         |

All four seams live in [`canvas-harness.ts`](../../packages/adapter-canvas/test/e2e/support/canvas-harness.ts).

Everything above those seams — browser, renderers, loopback server, route handlers, credential setup — runs unchanged and unmocked. That is what makes this an end-to-end test rather than a second implementation of the product.

A `CloudFixture` sits beside the harness and owns the run's external world: a precreated CI resource group and AKS cluster that it borrows but never deletes, a repository clone, and the assertions that query Azure and GitHub independently. Local runs may still omit the shared-cluster configuration and provision disposable infrastructure in the developer's own subscription.

### Architecture diagram

```mermaid
graph TD
  subgraph runner["GitHub Actions runner"]
    PW["Playwright"] --> CF["CloudFixture<br/>shared AKS target, per-run clone"]
    CF --> CH["CanvasHarness<br/>mode: cloud"]
    CH --> SRV["Canvas server<br/>real routes, unmocked"]
    BR["Chromium"] --> SRV
  end

  subgraph azure["Azure (shared Radius test subscription)"]
    AKS["Precreated AKS<br/>discovery and deployment target"]
    ENTRA["Entra<br/>app registration + FIC"]
  end

  subgraph github["GitHub"]
    FIX["Fixture repo<br/>pinned baseline"]
    ENV["Environment + variables"]
  end

  CF --> AKS
  CF --> FIX
  SRV -->|creates app, FIC, role assignment| ENTRA
  SRV -->|commits workflows, creates environment| ENV
  SRV -->|az aks list| AKS
  CF -.->|independent assertions| ENTRA
  CF -.->|independent assertions| ENV
```

### Detailed design

One decision drives everything else: **what is the test fixture allowed to create?**

A cloud test earns its cost only if the state it asserts could not have been true beforehand. If the fixture pre-creates the app registration, credential, or role assignment, then asserting they exist proves nothing — and later asserting they are gone proves the fixture cleaned up, not that the product did.

#### Option 1: Pre-provision cloud state with Terraform

Model the app registration, credential, role assignment, and GitHub Environment in `wellknown` alongside the existing Radius test identities. The test runs the product against known-good infrastructure.

##### Advantages

- Fast and reliable: no Entra propagation delay, no per-run provisioning failures.
- Fits the existing `wellknown` pattern with no new permissions.
- Cheapest possible run.

##### Disadvantages

- It tests nothing that matters. The artifacts the product is responsible for creating already exist, so the assertions are tautologies.
- Deletion assertions become misleading: a passing test is consistent with the product deleting nothing, because the fixture's own teardown removes the same objects.
- A legitimate change to what the extension provisions requires a Terraform change in another repository before the test can go green.

#### Option 2: The fixture owns only scaffolding

The fixture uses only what the product never creates: a precreated resource group and cluster for discovery and deployment, a repository clone, and a bootstrap identity standing in for the signed-in developer. The shared Azure resources are verified before each CI journey and are never deleted by fixture cleanup. Everything the extension is responsible for is absent at the start, asserted absent, and created solely by the flow under test.

##### Advantages

- Every assertion is a real proof: the artifact was demonstrably absent, then present, and only the product acted in between.
- Deletion assertions stay meaningful in later stages, because the fixture never created what it claims was removed.
- The product's output can change without an infrastructure change in another repository.
- The eventual deploy becomes one high-value assertion: CI authenticates using the credential the product created. A wrong subject, wrong audience, or missing role assignment fails it.

##### Disadvantages

- Entra remains eventually consistent; the extension already retries for this reason and the test inherits that latency.
- Needs one new Azure permission, Microsoft Graph `Application.ReadWrite.OwnedBy`, which no Radius test identity holds today.
- A crashed runner can leak Entra objects, requiring cleanup the existing Radius purge does not cover.

#### Proposed option

**Option 2.** Option 1 optimizes run time, which is not the constraint, at the cost of the only thing this tier exists to provide. The new permission is narrow: `OwnedBy` rather than `.All` limits it to applications the identity itself created, which is exactly what each run creates and deletes.

The resulting boundary:

| Fixture scaffolding                                 | The product creates — the fixture must not     |
|-----------------------------------------------------|------------------------------------------------|
| Precreated resource group, preserved across runs    | App registration and its service principal     |
| Precreated AKS cluster, preserved across runs       | Federated credential                           |
| Per-run fixture repository clone at a pinned commit | Role assignment                                |
| —                                                   | The GitHub Environment and its variables       |
| —                                                   | Generated workflow files on the default branch |

A third category sits outside that table because neither side creates it. The **bootstrap identity** and the runner's **`GH_TOKEN`** are provisioned ahead of any run by `wellknown` Terraform and the App installation, as described under [Upstream `wellknown` changes](#upstream-wellknown-changes).

Two mechanisms enforce the boundary.

**`assertCleanSlate()` runs before the journey starts.** It asserts every repository-scoped and identity-scoped right-hand item is absent. On a disposable resource group it also requires empty role-assignment scopes. On the shared cluster it does not require globally empty scopes because AKS-managed identities and other Terraform baseline assignments legitimately exist there. Later assertions instead identify the product-created service principal and require its exact three assignments.

Exact role-assignment inventories disable Azure CLI principal-name resolution with `--fill-principal-name false`. They still check the assignment ID, principal ID, role name, and scope. The fixture does not use principal names, so these reads need no extra Microsoft Graph name lookup. The assertion keeps its shared time limit across scope reads. A timeout before a complete inventory returns reports unconfirmed assignments, not missing assignments; after a complete read, it reports what was missing in the last completed inventory.

That places a real constraint on cleanup, because the application name is repository-scoped
rather than per-run. [`resolveAzureAutoSetupApplication()`](../../packages/adapter-canvas/src/server/services/azure-auto-setup-application.ts)
derives it as `radius-deploy-<owner>-<repo>` and looks up an existing one by
`displayName eq '<name>'`, with no environment and no unique id in either. Since the
fixture repository is pinned, **every run computes the same name**. So there is no
configuration in which both of the following are true:

| If cleanup…                     | Then…                                                                                                               |
|---------------------------------|---------------------------------------------------------------------------------------------------------------------|
| deletes the application         | `assertCleanSlate()` passes, stage one genuinely proves creation — and the **reuse path is never exercised**        |
| leaves the application in place | the reuse path runs, but `assertCleanSlate()` **fails on run two**, and stage one proves nothing it claims to prove |

This suite takes the first branch deliberately: **cleanup deletes the application, and the
reuse path is out of scope here.** Creation is the path that provisions federated
credentials and role assignments, so it is where a wrong subject or a missing assignment
actually surfaces; reuse mostly skips that work. Reuse is worth its own coverage later.

**The bootstrap identity is dedicated, not shared.** The extension repeatedly asks "does the caller already own this application?" — both in the cross-repo picker ([`handleListAzureAppRegistrations()`](../../packages/adapter-canvas/src/server/routes/azure-discovery.ts) runs `az ad app list --show-mine`) and in the ownership checks the setup route makes before reusing an application. A dedicated identity keeps them scoped to these runs. Note that `--show-mine` is Graph `/me`-backed and so does not apply to a service-principal caller at all; the durable reason for a dedicated identity is the owner comparisons in the setup route, which match against the caller's own object id. Under a service-principal caller the cross-repo picker is non-functional, returning `app-list-failed`. It is opt-in and click-only (the browser module [`discovery.ts`](../../packages/adapter-canvas/src/browser/environment/discovery.ts) is its sole caller, and `handleListAzureAppRegistrations()` backs nothing else), so the create-new journey never reaches it and the Environment page still renders. This suite therefore says nothing about the picker, and a green cloud run must not be read as evidence that it works.

#### Why a dedicated shared AKS cluster

The original design provisioned a cluster per run. The implemented CI configuration instead uses one precreated cluster dedicated to this suite, avoiding repeated regional-capacity and provisioning failures while preserving real Azure discovery and deployment.

No Radius workflow creates an AKS cluster. The cloud functional tests create a **KinD cluster inside the runner** — a Kubernetes distribution that runs locally and costs nothing. The long-running AKS cluster is the only real cluster in the estate; it is Terraform-managed and delete-locked.

Neither pattern works here:

| Pattern                     | Why not                                                                                                                                                                                                                                            |
|-----------------------------|----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| KinD in the runner          | Invisible to `az aks list`. [`discoverResources()`](../../packages/adapter-canvas/src/server/services/discovery.ts) would find no cluster and the extension would have no name to record. Using KinD means stubbing the discovery code under test. |
| An unrelated shared cluster | Long-lived state owned by another test system, contention with its workload, and residue indistinguishable from our own during deletion assertions.                                                                                                |

A dedicated shared cluster tests the Azure discovery path honestly without adding 10-12 minutes of provisioning to every run. The workflow serializes all access, the journey uses a unique application name and Kubernetes labels, and deployment deletion must prove that its workloads are gone before the next run. Before dispatch, the fixture registers that exact application and namespace as its cleanup target. Reclamation may delete only deployments and pods carrying the application's Radius label from the shared `default` workload namespace; it never deletes that namespace or unlabeled resources. After workload reclamation, it deletes the separate fixture-owned `default-cloud-e2e` namespace that Radius reserves for the `cloud-e2e` application. The fixture validates the configured cluster's location, `Succeeded` provisioning state, and `Running` power state at startup but never adds the shared resource group or cluster to its teardown stack.

**The configured resource group does not isolate cluster discovery, so the journey must select by name.** [`discoverResources()`](../../packages/adapter-canvas/src/server/services/discovery.ts) builds `az aks list` with a `--query` projection and an optional `--subscription`, and **no `--resource-group`**, so it returns every cluster visible to the workflow identity. It also projects `id` from the cluster _name_ rather than the ARM resource id, so clusters are identified by name alone.

Three consequences the journey has to honour:

- **Select the configured cluster by its exact `AIEXT_CLOUD_E2E_AKS_CLUSTER_NAME`.** Never "the first result" or "the only result".
- **Assert the created Environment's `AZURE_AKS_CLUSTER_NAME` equals that name.** This is the check that catches selection landing on a foreign cluster, and it is cheap.
- **Do not assert the list has one entry, or a fixed length.** That couples the suite to unrelated tenants' inventory and will go red for reasons that have nothing to do with the product.

#### The fixture repository

A single long-lived repository, with per-run isolation carried by the Environment name and deployment labels. An ephemeral repository per run would isolate better but requires standing organization-wide rights to create and delete repositories, which is too large a grant for a test tier. The cost of the long-lived choice is honest: the extension commits workflows to the default branch, so a crashed run can leave files behind and cleanup must reset that branch.

Its baseline commit carries a committed `.radius/` directory with `app.bicep`, `bicepconfig.json`, and `app.origin.json` — the set [`REQUIRED_STAGED_FILES`](../../packages/core/src/modeling/app-staging.ts) declares.

These are **not** stored in `ai-extensions` and copied in at run time. They are outputs of the modeling flow this suite does not test, so relative to the stages under test they are input, like application source code. Committing them to the fixture repository also tests more:

- The product reads `bicepconfig.json` from the repository's own `.radius/` directory ([`workspaceRadArtifactsDir()`](../../packages/adapter-canvas/src/workspace.ts)), falling back to a built-in default only when none exists. Copying one in from test data would exercise the fallback rather than the path a real user hits.
- `app.origin.json` carries provenance. Fabricating provenance is the one thing this suite must never do, since deletion keys destructive decisions off it.

The cost is cross-repository atomicity: a product change needing an `app.bicep` change cannot land in one pull request. Mitigated by pinning the baseline commit SHA in a single `ai-extensions` constant, so updating the application is a deliberate, reviewable SHA bump — and that SHA doubles as the cleanup reset target. A conformance check asserts the pinned baseline still has the three files and still compiles, so an upstream Radius change cannot silently rot the fixture into an unexplained overnight failure.

Compiling the baseline needs `rad`, and **the runner does not install it**. The check compiles through the product's own [`buildGraphViaRad()`](../../packages/adapter-shared/src/rad.ts), which resolves the extension-managed binary — downloading it when absent via [`ensureRadBinary()`](../../packages/adapter-shared/src/rad.ts) — rather than shelling out to a `rad` the workflow put on `PATH`. So no setup step is required, and more importantly the baseline is proved to compile against **the same `rad` and the same Radius Bicep extension the product would use**, not a separately pinned copy that could drift from it. A workflow-installed `rad` would let the check pass against a version no user runs.

##### What the baseline commit contains

| Path                       | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
|----------------------------|----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `.radius/app.bicep`        | The pre-modeled application. It uses publicly pullable container images and may include secure deployment parameters; the current managed PostgreSQL password is one, so deployment writes `RADIUS_DEPLOY_PARAMS` as an Environment secret. It must render at least one Kubernetes Deployment that reaches ready, because the deploy stage asserts `availableReplicas >= 1` — an application that applies cleanly but can never run would fail the suite for a reason that reads as a product bug. |
| `.radius/bicepconfig.json` | Read from the repository itself ([`workspaceRadArtifactsDir()`](../../packages/adapter-canvas/src/workspace.ts)). A file copied in at run time would exercise the built-in fallback instead of the path a user hits.                                                                                                                                                                                                                                                                               |
| `.radius/app.origin.json`  | Provenance. Deletion keys destructive decisions off it, so it is committed like source, never fabricated.                                                                                                                                                                                                                                                                                                                                                                                          |
| `Dockerfile`               | Builds the fixture's sleeper container from a public base image so the repository remains modelable without an external source tree.                                                                                                                                                                                                                                                                                                                                                               |
| `README.md`                | States that the repository is machine-owned, that `ai-extensions` pins its default-branch SHA, and that any commit or open pull request breaks the suite until that pin is bumped.                                                                                                                                                                                                                                                                                                                 |

Nothing else. In particular the baseline carries no `.github/workflows/` — publishing those is the behavior under test, and a pre-existing copy would let a run pass without the product having done anything — and no `.github/dependabot.yml`.

The fixture repository also needs **no** pre-provisioned GHCR state package, which is worth stating because it is an easy and unsatisfiable thing to add to a prerequisites list. [`stateRegistryForEnvironment`](../../packages/core/src/workflows/state.ts) derives the state repository per environment as `{repo}-radius-state-{env-slug}-{hash}`, hashing the owner, repository, and environment name together — so for a per-run environment the package name does not exist until the run creates it. GHCR brings a repository into being on first push, and the verify step this extension substitutes probes push _permission_ by starting a blob upload and requiring HTTP 202 ([`configureVerifyGhcrProbe`](../../packages/adapter-canvas/src/infra.ts)), which is non-destructive and succeeds for a repository that does not yet exist.

##### Repository settings

Two facts drive most of these. The clean-slate probe compares the default-branch head against the pinned SHA, and it treats **any** open pull request as a leak — `pulls?state=open`, unfiltered by author or branch.

| Setting                                 | Value                                 | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
|-----------------------------------------|---------------------------------------|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Default branch                          | `main`, frozen at the pinned baseline | The probe compares its head to the pinned SHA.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Visibility                              | Private                               | The fixture is mutable test infrastructure rather than a sample application. The dedicated App installation is scoped to this repository.                                                                                                                                                                                                                                                                                                                                      |
| Branch protection and rulesets          | **None** on the default branch        | The product commits workflow files straight to it. Protection would divert every run onto the pull-request fallback, so the suite would quietly stop testing the path it claims to cover. Cleanup also resets the branch to the baseline.                                                                                                                                                                                                                                      |
| Dependabot version and security updates | **Disabled**                          | One Dependabot pull request makes every run report a leak and fail.                                                                                                                                                                                                                                                                                                                                                                                                            |
| Actions                                 | Enabled                               | Deployment dispatches the published workflows. Safe to leave on: the product refuses to publish a workflow triggered by anything but `workflow_dispatch` ([`requireMapping()`](../../packages/adapter-canvas/src/infra.ts)), so committing them starts nothing.                                                                                                                                                                                                                |
| Issues, projects, wiki, discussions     | Disabled                              | Nothing reads them, and they invite human activity the pinned baseline cannot tolerate.                                                                                                                                                                                                                                                                                                                                                                                        |
| Merge queue                             | Disabled                              | It creates refs and runs that the probes would report as leaks.                                                                                                                                                                                                                                                                                                                                                                                                                |
| Automatically delete head branches      | Enabled                               | Cheap insurance against a leaked `radius/setup-*` fallback branch.                                                                                                                                                                                                                                                                                                                                                                                                             |
| Human write access                      | None, except a named maintainer group | A human commit silently breaks every run until someone bumps the pinned SHA. But the baseline is not immutable — updating `app.bicep` for a product change requires a commit, so "nobody may write" is unimplementable. Grant `maintain` to a small named group, and treat a baseline change as a two-part reviewed change: the fixture commit, then the SHA bump in `ai-extensions`. The conformance check is what makes an unannounced human commit loud rather than silent. |

##### GitHub App permissions

The dedicated App is installed on this repository alone. Its installation carries only the union needed by the product and the test harness:

| Permission     | Level | Used for                                                                                                                                     |
|----------------|-------|----------------------------------------------------------------------------------------------------------------------------------------------|
| Actions        | write | Dispatching deploy and delete workflows, polling their runs, and cancelling only runs started by this test.                                  |
| Administration | read  | Reading the fixture repository's OIDC subject customization. No repository setting is changed, so `administration: write` is not permitted.  |
| Contents       | write | Cloning the private repository, creating the lease ref, committing workflows, deleting leaked refs, and resetting `main` to the baseline.    |
| Deployments    | write | Listing GitHub Deployments and marking stale records inactive before deleting them during fixture recovery.                                  |
| Environments   | write | Creating, reading, and deleting the test Environment.                                                                                        |
| Variables      | write | Creating and reading the Environment variables asserted by the journey.                                                                      |
| Secrets        | write | Listing and writing the Environment secret carrying secure Bicep deployment parameters; GitHub never returns the stored value.               |
| Workflows      | write | Authorizing commits that modify `.github/workflows/`; a missing App grant hard-fails workflow publication.                                   |
| Pull requests  | write | Creating the protected-branch fallback when a direct commit fails for another reason, and closing only leaked `radius/setup-*` fallback PRs. |

`administration: read` sounds broad, but for this token it is a read-only repository permission used by one endpoint: `GET /repos/{owner}/{repo}/actions/oidc/customization/sub`. The App is installed only on the fixture repository. Neither the App nor any token requested from it receives `administration: write`. `pull_requests: write` remains necessary even with `workflows: write`: missing workflow permission hard-fails, but branch protection, a conflicting ref update, or another direct-commit 403 or 409 can legitimately activate the product's fallback after it has created a `radius/setup-*` branch. Allowing the fallback to complete preserves the product error and lets cleanup close only that narrowly named PR; read-only access would instead leave an orphan branch behind a second permission failure.

`deployments: write` is required because GitHub deployment records outlive the environments that name them. Fixture teardown and scheduled recovery must mark each stale record inactive before deleting it; GitHub rejects deletion of an active record. The App remains installed only on the fixture repository, and cleanup matches records by the exact generated environment prefix before writing or deleting them.

#### Two product behaviors the fixture must respect

**The application name is repository-scoped, so runs must serialize.** [`resolveAzureAutoSetupApplication()`](../../packages/adapter-canvas/src/server/services/azure-auto-setup-application.ts) derives the Entra application name as `radius-deploy-<owner>-<repo>`, with no environment and no unique id. Two runs against one fixture repository therefore contend for a single application. The fixture must not work around this by making the name unique per run — the product owns that derivation, and overriding it in test would exercise something no user ever runs. Runs serialize through a `concurrency` group, and a `refs/heads/radius/cloud-e2e-lease` marker makes ownership visible in the fixture itself so a manually started or externally orchestrated run cannot overlap silently. Cleanup must never delete an application while another run owns that lease.

A `concurrency` group only serializes runs _within the CI repository_, so it does nothing about a developer running `pnpm test:cloud` while the nightly is mid-flight. Two runs sharing a subscription and a fixture repository would contend for that one application name, and the likely symptom is not a clean failure — it is one run's cleanup deleting the application the other is still using, surfacing as an unrelated Entra error. This is the second reason a local run uses the developer's own subscription and their own fork of the fixture repository, alongside the credential reason above: **different repository, different derived application name, no shared state, no possible contention.**

**How a developer selects their fork.** Six environment variables, which must be set together. The AWS commits were added with the [AWS Cloud E2E design](2026-11-aws-cloud-e2e.md); an Azure run needs them too, because the fixture branch is clean at any of its baselines and one selection serves both clouds.

| Variable                                            | Value                                         |
|-----------------------------------------------------|-----------------------------------------------|
| `RADIUS_CLOUD_E2E_FIXTURE_REPOSITORY`               | `owner/name` of the developer's fork          |
| `RADIUS_CLOUD_E2E_FIXTURE_BASELINE_SHA`             | The baseline commit **in that fork**          |
| `RADIUS_CLOUD_E2E_FIXTURE_AWS_BASELINE_SHA`         | The AWS baseline commit in that fork          |
| `RADIUS_CLOUD_E2E_FIXTURE_AWS_RECIPES_BASELINE_SHA` | The AWS recipes baseline commit in that fork  |
| `RADIUS_CLOUD_E2E_FIXTURE_AWS_FAILED_DEPLOY_SHA`    | The AWS failed-deploy model's commit          |
| `RADIUS_CLOUD_E2E_FIXTURE_AWS_FIXED_DEPLOY_SHA`     | The commit with the failed-deploy model fixed |

Setting only some of them is a hard failure rather than a partial override. A fork's commits are not the upstream commits, so a run pointed at a fork while still carrying the upstream pin would try to reset the fork to a SHA it does not contain. Because that pinned SHA is also the cleanup reset target, the failure would surface during cleanup, after the run had already created cloud resources. Failing at startup instead costs nothing and is unambiguous.

**The suite refuses these variables when `CI` is set**, and fails rather than ignoring them. Ignoring would be worse than either alternative: in CI a stray value could repoint the nightly run at somebody's fork, and locally a silently-ignored override would leave a developer believing they were testing their fork while actually operating on the shared repository — which is precisely the contention this paragraph exists to prevent.

Pointing a local run at the _shared_ fixture repository is therefore unsupported. The runbook must state that and name these variables; it lands with the CI layer rather than this note, so treat it as a requirement on that layer, not something already written down here.

**Workflow publication has two paths, and only one touches the default branch.** A GitHub App token missing `workflows: write` hard-fails workflow publication; it does not silently fall back. With that permission present, another protected-branch-style direct-commit failure can create a `radius/setup-<env>-workflows-<suffix>` branch and open a pull request ([`beginPrFallback()`](../../packages/adapter-canvas/src/server/services/create-environment-workflow-committer.ts)). A clean-slate or leak check that compares only the default-branch head to the pinned baseline therefore reports clean while a branch and an open pull request leak, so those checks and cleanup cover both. The journey still requires the normal result to be workflows committed on `main`; a fallback is observable failure evidence rather than success.

The fallback branch name is only partly derivable, so assert its `radius/setup-<env>-workflows-` prefix rather than an exact name. The suffix is the operation id with its `op_` prefix removed and truncated to twelve characters, but it falls back to a timestamp when no mutation-recovery context is present, and a previously recorded branch takes precedence over the derived one ([`beginPrFallback()`](../../packages/adapter-canvas/src/server/services/create-environment-workflow-committer.ts)).

Keeping GitHub's default OIDC subject means the product creates the immutable repository-ID subject and, unless GitHub explicitly reports that immutable subjects are enforced, retains the mutable repository/environment subject as a compatibility hedge. The journey derives the complete expected set from the repository identity and the live OIDC configuration, then calls `assertFederatedCredentialExists()` for every required subject; observing only part of that set is not sufficient.

#### What the product writes into the GitHub Environment

Stage one asserts these, so they are recorded here rather than rediscovered per layer. [`applySetupProviderConfiguration()`](../../packages/core/src/setup-provider-configuration.ts) writes the Azure environment form values: `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_GROUP`, `AZURE_AKS_CLUSTER_NAME`, `AZURE_AKS_RESOURCE_GROUP`, `AZURE_LOCATION`, and `KUBERNETES_NAMESPACE`.

The lifecycle asserts seven of those eight and deliberately not `AZURE_LOCATION`. The product writes it, but the deployment workflows do not consume it, and `AIEXT_CLOUD_E2E_AZURE_LOCATION` already validates the shared cluster's region before the journey starts. Not asserting a value is different from the product not writing it, so both facts are stated here.

The cluster variable is `AZURE_AKS_CLUSTER_NAME`, not `AKS_CLUSTER_NAME`. The shorter name is an easy assumption to write and a live run is the only thing that would catch it, which is precisely the feedback this tier is slowest to give.

Those eight are not the whole set, and the omission matters beyond bookkeeping. [`configureSetupEnvironment()`](../../packages/core/src/setup-environment.ts) writes four more unconditionally — `RADIUS_MANAGED`, `RADIUS_STATE_BACKEND`, `RADIUS_STATE_REGISTRY`, and `RADIUS_STATE_ARCHIVE` — plus `RADIUS_CREDENTIAL_PROFILE` when the environment was created from a named profile. The three `RADIUS_STATE_*` values form one backend contract and are written in a single mutation attempt for that reason: a backend selected without the registry and archive needed to read it is a broken environment, not a partially configured one.

### API design (if applicable)

No public API change. No route, canvas action, tool, `plugin.json` entry, or `packages/core` export is added or modified. The new surfaces are test-internal. Both harness options below have since **merged to `main`**, so they are recorded here as the shipped contract rather than as a proposal:

```ts
// canvas-harness.ts — additions to CanvasHarnessOptions
/** Defaults to "fake", so every existing suite is unaffected. */
readonly mode?: "fake" | "cloud";
/** Cloud mode only: a real clone to run against. */
readonly workspacePath?: string;
```

```ts
// cloud-fixture.ts
export interface CloudFixture {
  readonly uniqueId: string;
  readonly resourceGroup: string;
  readonly clusterName: string;
  readonly environmentName: string;
  readonly workspacePath: string;

  assertCleanSlate(): Promise<void>;
  assertAppRegistrationExists(): Promise<string>;
  assertFederatedCredentialExists(subject: string): Promise<void>;
  assertRoleAssignmentExists(principalId: string): Promise<void>;
  assertGitHubEnvironmentExists(): Promise<void>;
  dispose(): Promise<void>;
}
```

### Implementation details

#### Core package — packages/core (if applicable)

N/A. No change. `REQUIRED_STAGED_FILES` is read by tests but not modified.

#### Canvas adapter — packages/adapter-canvas (if applicable)

No production change. Test-only:

- `canvas-harness.ts` gains `mode` and `workspacePath`. Cloud mode skips fake-CLI generation, the `PATH` prepend, and `fetch` interception, and takes `GH_TOKEN` from the environment. Credential-store isolation stays active in both modes, so a cloud run still never reads a developer's real credentials.
- `test/e2e-cloud/` holds the fixture, the pinned baseline constant, the conformance check, and the specs. Playwright specs there must be named `*.cloud.spec.ts`. `vitest.config.ts` collects `test/e2e-cloud/**/*.test.ts`, so a spec named `.test.ts` is picked up by Vitest, which cannot run it. The two file sets share a directory and are separated only by this naming rule.
- `playwright.cloud.config.ts` mirrors the existing config with its own output directory, `retries: 0` because later stages are destructive, and a longer timeout. Add it to the `lint` script's file list in the same change — that script enumerates config files by name, so a new one is silently unlinted until it is listed.
- `package.json` gains `test:cloud`.

#### Shared adapter — packages/adapter-shared (if applicable)

N/A. No change.

#### Plugin — plugins/radius (if applicable)

N/A. No change.

#### Build & packaging (if applicable)

- `.github/workflows/cloud-e2e.yml`: `schedule` and `workflow_dispatch`. `merge_group` is deliberately deferred: it would give pre-merge signal but would make the merge queue depend on Azure being up, so an outage would block merges rather than merely lose a night's signal. Adding it later is a one-line change once the tier has a track record. Deliberately not `pull_request_target` — Radius needs it because cloud tests gate its pull requests; ours do not, and omitting it removes the fork supply-chain risk entirely.
- A cleanup workflow for leaked Entra applications, stale Environments, resetting the fixture default branch, and legacy tagged resource groups created before CI adopted the shared cluster.
- The configured shared resource group and AKS cluster are never cleanup targets. The legacy resource-group sweep requires the `radtest-canvas` prefix, the `radius-canvas-e2e=true` ownership tag, a terminal owning workflow run, and an explicit name mismatch with `AIEXT_CLOUD_E2E_RESOURCE_GROUP`.

The published Actions variables are consumed differently, and the difference is deliberate:

- `AIEXT_CLOUD_E2E_AZURE_LOCATION`, `AIEXT_CLOUD_E2E_RESOURCE_GROUP`, and `AIEXT_CLOUD_E2E_AKS_CLUSTER_NAME` select the precreated CI cluster. The resource group and cluster name are required together in CI. The suite resolves the live cluster with `az aks show`, derives its canonical location, and rejects a configured location that disagrees. Local runs may omit both cluster variables and retain the disposable provisioning path.
- `AIEXT_CLOUD_E2E_FIXTURE_REPOSITORY` is **not** an input to the suite. The fixture repository is pinned in source so a mutable Actions variable cannot silently repoint the tests at a different repository; the variable exists as a consistency check against that pin and as the cleanup workflow's signal that there is anything to purge. Changing the suite to read it directly would defeat the pinning, so treat that as a regression rather than a cleanup.

  This is a narrower rule than "the fixture repository can never be overridden", and the distinction is what makes the local-fork workflow above legitimate rather than a contradiction of it. What must never become an input is a **remotely mutable value that CI reads**: an Actions variable can be edited by anyone with repository settings access, and the nightly run would silently begin testing somewhere else with nothing in the diff to show it. The local override is the opposite on every count — it is set explicitly by the person running the suite, it never reaches CI because the suite refuses it when `CI` is set, and it cannot change what the nightly tests. The pin protects CI's inputs from remote mutation; it is not a prohibition on a developer testing their own fork.

#### Upstream `wellknown` changes

The runner's Azure identity and the `AIEXT_CLOUD_E2E_*` variables are published by [`wellknown`](https://github.com/radius-project/wellknown), so they are the one part of this design we cannot land from this repository alone. These changes gate CI only: steps 2 through 5 of the development plan are built and reviewed without them, and steps 2 through 4 need no cloud at all.

**What we reuse.** Nearly everything. `wellknown` already has an `entra` submodule that creates a federated identity and assigns it Azure roles. Reuse its identity, role-assignment, secret-publication, and Graph-grant patterns, but not its mandatory repository OIDC customization; either make that behavior optional or define this one identity beside the module. `wellknown` already fans repository secrets out to more than one repository through an additional-secrets map. Granting Microsoft Graph roles is also an established pattern there: `00-tfbackend` grants five Graph roles to the bootstrap service principal, `Application.ReadWrite.OwnedBy` among them.

**What we add.**

1. **A dedicated bootstrap identity**, declared separately from the shared `github_repositories` map. It federates only the default GitHub subject `repo:radius-project/ai-extensions:ref:refs/heads/main`, so no repository-wide OIDC subject customization is required. A separate identity keeps the Graph grant and Azure resource permissions off the shared Radius identity. Pull-request and merge-queue federation stay off because either would let pre-merge code mint a token.
2. **A purpose-built Azure resource role scoped to the precreated resource group.** The runner no longer creates or deletes current resource groups or AKS clusters. It needs only the resource and credential reads used for discovery, verification, deployment diagnostics, and `az aks get-credentials`. The role remains separate from RBAC delegation so their different blast radii stay visible.
3. **Constrained RBAC delegation scoped to the precreated resource group.** The product creates assignments on that resource group and its AKS cluster. Use `Role Based Access Control Administrator` with an assignment condition that permits only `Contributor`, `Azure Kubernetes Service RBAC Cluster Admin`, and `Locks Contributor` assignments to service principals. Apply the same role-definition restriction to assignment deletion; cleanup may remove those three test-owned roles but reports any unexpected role for manual investigation instead of receiving arbitrary assignment-delete power. Do not grant `Owner`, `User Access Administrator`, or unconstrained RBAC administration.
4. **`ai-extensions` added to the existing additional-secrets map**, which another repository already uses.
5. **An additional-variables map** — the only genuinely new capability in this list. Secrets already fan out to extra repositories, but variables are hard-bound to a single repository, so there is currently no way to publish the four `AIEXT_CLOUD_E2E_*` variables to `ai-extensions` at all.
6. **A legacy-cleanup role at subscription scope.** The scheduled cleanup still enumerates resource groups and can delete only obsolete groups created by earlier suite revisions. Its custom role contains resource-group read and delete actions, not general Contributor access. The workflow further requires the legacy prefix, fixture ownership tag, terminal GitHub run, and explicit exclusion of the configured shared group. Removing the legacy sweep later also removes this subscription-scoped role.

**What must be fixed before the apply can succeed.** Each of these blocks the Terraform apply rather than the pull request proposing it, so they can be reviewed early and fixed in parallel.

- **The Terraform deploy identity cannot grant an app role today.** The established grant set omits `AppRoleAssignment.ReadWrite.All`, and the identity that applies `20-functional-tests` is the same bootstrap service principal, so the new Graph assignment fails with `Authorization_RequestDenied` until that role is added. Adding it is itself a privilege escalation worth reviewing on its own terms, since it permits granting any application permission to any application tenant-wide. The alternative is a tenant admin creating that single assignment out of band and leaving it unmanaged, trading reproducibility for a much smaller blast radius.
- **The GitHub App token used by the Terraform workflow is repository-scoped and excludes `ai-extensions`.** Fanning secrets or variables out to it fails until the repository is added to that list _and_ the App is installed on it. Terraform cannot install an App, so that half is manual and will present as a confusing 404 rather than a permission error. The publishing App needs only the existing secrets and variables permissions; it does not need repository administration because this design retains GitHub's default OIDC subject.
- **The existing `entra` submodule assumes a customized immutable subject.** Do not reuse that behavior unchanged. Add a mode that accepts the explicit default branch subject and skips repository OIDC customization, or define this dedicated identity outside that module. Changing the repository-wide subject is not justified for one scheduled test. [#791](https://github.com/radius-project/ai-extensions/issues/791) remains the gate if a future implementation proposes customization: edge publication and attestation verification must pass before that change lands.

### Error handling

| Scenario                                           | Handling                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
|----------------------------------------------------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Credentials absent or flag unset                   | The suite **skips**, matching the `describe.skipIf` convention in the existing `live-tests.yml` suites. `pnpm test` is never broken.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Fixture repository unpublished                     | The scheduled workflow **skips and passes** rather than failing, and this is deliberately time-boxed. While the upstream prerequisites are outstanding, a nightly failure would be unfixable from inside this repository and would train readers to ignore the alert this tier depends on. A value that is set but malformed still fails, because that is a real mistake rather than an absent prerequisite. **The risk is that a permanent skip is indistinguishable from a permanent pass**, so the skip is tracked by an issue and the workflow's skip branch is removed once the fixture repository exists — the skip is scaffolding for the prerequisites, not a standing feature. Until then the run summary states which prerequisite is missing, so a green result never reads as "the tier ran". |
| `assertCleanSlate()` fails                         | Fail immediately, naming the artifact found. This is leaked state, not a product regression, and the message says so to keep triage honest.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Precreated AKS validation fails                    | Fail before the product journey with the `az aks show` error attached. A missing cluster, inaccessible scope, location mismatch, incomplete provisioning state, or non-running power state is infrastructure failure, not a product regression.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Entra propagation delay                            | The product already retries. Fixture assertions poll with a bounded timeout rather than reading once.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Test crashes mid-run                               | `dispose()` runs from an `always()` teardown. The application cleanup target is registered before deployment dispatch, so teardown first dispatches `delete-application.yml` and waits for Radius to remove the application's Kubernetes and Azure resources, including PostgreSQL. It then removes label-matched Kubernetes residue before identity and GitHub recovery state. If the runner dies outright, scheduled cleanup performs the same recovery-first sequence and deliberately preserves the shared resource group and AKS cluster.                                                                                                                                                                                                                                                            |
| Radius application cleanup fails                   | Stop cleanup and preserve the application registration, service principal, role assignments, GitHub Environment, GHCR state package, generated delete workflow, and repository state. These are recovery inputs, not disposable residue. The error retains the workflow context so a developer can investigate or retry without reconstructing state.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Role-assignment or service-principal cleanup fails | Preserve both the service principal and its parent application registration. Application deletion can cascade-delete the principal; doing that after RBAC cleanup fails would leave an orphaned assignment that no longer has an observable principal. Unexpected assignments are never deleted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Run succeeds without reaching the delete stage     | `dispose()` owns this, not the product. A stage-one-only run leaves an application deployment, application registration, and GitHub Environment that no product code path will remove because nothing asked the product to delete them. `dispose()` therefore invokes the generated Radius deletion workflow before removing identity and GitHub state. This is also why cleanup deletes the application rather than leaving it for reuse.                                                                                                                                                                                                                                                                                                                                                                |
| Fixture branch left dirty                          | Cleanup resets it to the pinned baseline. Runs serialize through a `concurrency` group with `cancel-in-progress: false`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Token permission missing or direct commit rejected | A missing `workflows: write` grant hard-fails workflow publication. Other protected-branch-style 403 or 409 responses may activate the pull-request fallback; the journey treats that as failure because the required workflows are absent from `main`, and cleanup closes only matching `radius/setup-*` PRs and deletes their branches.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## Test plan

This design is itself a test plan, so this section covers how the new test code is validated.

- **Harness cloud mode** is unit-tested offline: `mode` defaults to `"fake"`, fake mode is unchanged, cloud mode skips fake-CLI generation and `PATH` injection, cloud mode leaves `fetch` alone, `GH_TOKEN` comes from the environment, and credential isolation holds in both modes.
- **The conformance check** asserts the pinned baseline contains the required files and compiles.
- **The fixture's assertions** are thin wrappers over `az` and `gh`, so there is little logic to unit test. Their real risk is a false negative, which `assertCleanSlate()` mitigates by proving each assertion can tell present from absent within a single run.
- **The journey spec** is the deliverable, run nightly and on demand.

New challenges this introduces: live credentials in a browser test, eventual consistency in Entra, and a mutable fixture repository. Each is addressed above.

This tier deliberately breaks a rule stated for every change in [the test plan](./2026-08-radius-canvas-test-plan.md): _"Keep tests local and repeatable. Do not use personal credentials, live cloud resources, mutable repositories, or public network assets."_ That rule is right for the eleven offline layers and is not weakened there. It is scoped to those layers with an explicit carve-out here, so the exception is recorded rather than implied.

## Security

| Threat                                              | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
|-----------------------------------------------------|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Fork pull requests exfiltrating credentials         | No `pull_request_target`. Triggers never run untrusted fork code with secrets, and a repository guard stops forks spending our quota.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Long-lived cloud secrets in CI                      | None exist. Azure uses OIDC; GitHub uses a short-lived App installation token, the pattern already used in `release.yml`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Over-broad GitHub privilege                         | A dedicated App is installed only on the fixture repository. Its repository-administration grant is write, which is the permission GitHub requires to create a deployment environment; it has no members, hooks, or organization permissions, and no Packages grant, so no token minted from it can write to GHCR. Contents, Actions, Actions variables, Environments, Secrets, Workflows, and Pull requests are writable only because the lifecycle or its bounded cleanup uses those repository-scoped operations. Scheduled cleanup mints a narrower token still, and reaches GHCR through the separate `rad-ci-bot` package credential rather than through the App.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Over-broad Azure privilege                          | A dedicated identity holds `Application.ReadWrite.OwnedBy`, a purpose-built resource role rather than subscription `Contributor`, and conditional RBAC delegation limited to `Contributor`, `Azure Kubernetes Service RBAC Cluster Admin`, and `Locks Contributor` assignments to service principals. Assignment deletion is restricted to the same role definitions. It is not Owner and cannot assign or delete arbitrary roles.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Customized OIDC subject breaking release provenance | Avoided: the dedicated identity trusts GitHub's default `main`-branch subject and does not change the repository-wide OIDC template. If customization is proposed later, [#791](https://github.com/radius-project/ai-extensions/issues/791) requires an edge publish and attestation verification before it can land.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Runner credentials reaching the fixture repository  | `AZURE_CLIENT_ID` names the bootstrap identity in CI and the product-created application inside the fixture repository. Same name, different repositories, different identities. If the bootstrap value ever reached the fixture Environment, every stage would authenticate as the privileged identity and pass while proving nothing. The journey asserts the Environment's value is the created application and not the bootstrap one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Secrets in test artifacts                           | Partly mitigated, and the residue is stated rather than implied. Traces capture network traffic and upload on failure; existing credential isolation and redaction assertions stay active in cloud mode. **The redaction is not symmetric.** [`redactGhCredentials()`](../../packages/adapter-canvas/src/gh.ts) scrubs `gh` output and has no `az` counterpart, so `az` output uploaded as an artifact is unscrubbed. Three things bound the exposure and one closes it. Bounding: Azure sign-in is OIDC, so there is no long-lived client secret to leak; the OIDC token and any access token minted from it are short-lived and scoped to the dedicated test subscription and resource group; and the identity is a dedicated test principal with no production reach. Closing: `az` invocations in cloud mode must run **without `--debug`**, artifact upload must exclude `~/.azure` — the MSAL token cache lives there and is the one place a reusable token is written to disk — and the artifact step filters `az` stdout and stderr through the same redaction before upload, which means extending redaction to a shared helper rather than leaving it `gh`-only. Treat the shared helper as a prerequisite of enabling artifact upload, not a follow-up. |
| Destructive operations against the wrong scope      | The shared resource group and AKS cluster are borrowed infrastructure and never enter the fixture unwind stack. Product-artifact cleanup uses exact repository-derived names and exact role-assignment scopes; the legacy resource-group sweeper still requires both its dedicated prefix and ownership tag.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

## Compatibility (optional)

The lifecycle work itself changes no product behavior. Running it against real Azure and GitHub did surface three product defects that this work fixes, and those fixes do reach users: the Entra application setup no longer treats a string `"0"` exit code from the tag read as a failure, GitHub App readiness now proves every repository permission the setup flow writes instead of only environments access, and a denied probe names the specific missing permission. All three are backward compatible — they correct false failures and previously missing diagnostics rather than changing a supported contract.

Existing tests are unaffected because `mode` defaults to `"fake"` and every current suite omits it.

One compatibility risk is worth naming: if the Radius purge job's prefix list changes, our safety net disappears silently. The design records the dependency, and the resource group name matches an existing prefix rather than adding one that would need an upstream change.

## Monitoring and logging

- Traces, `az` and `gh` logs, and the failing workflow's logs upload as artifacts on failure.
- A failure-to-issue job files an issue when a scheduled run fails, copying the pattern already used in `canvas-functional.yml`, so overnight failures are not found by accident.
- Job timeout is set above the Playwright timeout, so the trace is written before GitHub cancels the job — otherwise the most useful diagnostic is exactly what gets lost.
- Triage separates three classes, because conflating them destroys the signal: product regression, infrastructure failure, and leaked state.
- Every run records the `ai-extensions` commit, fixture baseline, Radius version, and workflow run URL. [#790](https://github.com/radius-project/ai-extensions/issues/790) will use that evidence and the last successful run to report a suspect commit range; until then root-cause attribution remains a maintainer investigation rather than a claim made by the test.
- Azure cost is monitored out of band because cost-management data is delayed. [#789](https://github.com/radius-project/ai-extensions/issues/789) tracks a reviewed spend envelope and alerting for leaks or unexpected SKU changes.

## Development plan

A stack of pull requests, each independently mergeable and leaving the repository green.

1. **Foundation.** This doc, the test-plan amendment, and the twelfth layer in the architecture doc. No code.
1. **Harness cloud mode.** `mode` and `workspacePath`, fully unit-tested. Offline; no cloud needed to review.
1. **Cloud fixture.** `cloud-fixture.ts`, `assertCleanSlate()`, the pinned baseline, and the conformance check.
1. **Service-principal identity support.** Teach the setup route to resolve a caller that is a service principal as well as one that is a user, with offline tests for both. The only production change in the stack, and a prerequisite for any journey run by a CI runner.
1. **Create-environment journey.** Stage one end to end, plus the Playwright config and script.
1. **CI.** The scheduled workflow, the cleanup workflow, and the runbook. Its Terraform-apply prerequisite keeps the repository's default OIDC subject. If implementation instead requires subject customization, block the apply on the edge publication and attestation validation tracked by [#791](https://github.com/radius-project/ai-extensions/issues/791).
1. **Deploy and delete-deployment journeys.** Stages two and three.
1. **Delete-environment journey.** Stage four.

Upstream `wellknown` changes gate step 6 only. Steps 2 through 5 can be developed against a personal subscription, and steps 2 through 4 need no cloud access at all.

The last two steps are split because the two deletions are independent of each other. They are separate route families: [`createDeploymentsRoutes()`](../../packages/adapter-canvas/src/server/routes/deployments.ts) registers `POST /api/delete-deployment` and [`createEnvironmentsRoutes()`](../../packages/adapter-canvas/src/server/routes/environments.ts) registers `POST /api/delete-environment`, and neither one calls the other. Splitting them keeps each pull request to one route family.

They meet at exactly one point, and the journey order has to respect it: **an environment cannot be deleted while an application is still deployed to it.** Delete-environment checks for an active deployment first and returns HTTP 409 with code `app-deployed` when it finds one, telling the user to delete the application first ([`handleDeleteEnvironment()`](../../packages/adapter-canvas/src/server/routes/environments.ts)). So stage three (delete the deployment) must run before stage four (delete the environment) within a run, even though the two stages ship as separate pull requests in either order. That one-way dependency is worth asserting rather than only avoiding: a stage-four spec that deletes the deployment first and then the environment never exercises the guard, so the guard itself deserves a case that attempts the environment delete while the deployment is live and expects the 409.

No stage in this list waits on unmerged work — the deploy and deletion workflows these stages exercise are already merged.

## Open questions

1. **Is `Application.ReadWrite.OwnedBy` enough when the caller is a service principal rather than a user?** Two risks were folded together here. The identity half is resolved; the permission half is now largely answered from documentation and from the product's own code, leaving a timing risk to validate live. The _identity_ risk is understood: `az ad signed-in-user show` ([`getSignedInUserId()`](../../packages/adapter-canvas/src/server/services/azure-auto-setup-application.ts)) calls Microsoft Graph `/me`, which does not exist for a service principal, and the route fails closed rather than falling back — so Create Environment aborts with `app-owner-lookup-failed`. Step 4 of the development plan fixes that by resolving the principal type from `az account show` and taking the object id from `az ad sp show` for a service principal. On permission, [Microsoft's note for the grant](https://learn.microsoft.com/en-us/graph/permissions-reference) says it allows the same operations as `Application.ReadWrite.All`, but only on applications and service principals the caller owns, and additionally allows tenant-wide `GET /applications` and `GET /servicePrincipals`. A service principal that creates an application is automatically added as its owner, and the route already assumes exactly that: [`buildAppOwnerListArgs()`](../../packages/adapter-canvas/src/azure-oidc.ts) records that creating an app commonly auto-assigns the creator as owner, so the explicit owner-add legitimately reports "already exists" and the owner-list check then confirms it. Every later Entra call in the flow targets that owned application, and the tenant-wide read allowance covers reuse-path lookups and `az ad sp show`. The product's six attempts, approximately 30 seconds, are an initial bound rather than proof that replication always completes in time. Both the service-principal lookup and federated-credential verification must use the same retryable-read classification as `resolveServicePrincipalObjectId()` instead of giving `az ad app show` a one-shot path or retrying only 429 and 5xx responses. The Cloud E2E assertion then supplies the evidence: if the shared six-attempt bound expires on retryable propagation failures, increase one shared policy from observed data rather than adding a separate test-only retry.
1. **Should the fixture repository live in `radius-project` or a test-only organization?** `radius-project` keeps the App installation narrow but puts a deliberately mutable repository beside production ones.

## Alternatives considered

- **Record and replay live traffic.** Capture real responses once, replay offline. Rejected: it proves the extension parses recorded responses, not that the cloud accepts current requests, and recordings rot silently as APIs change. It is a better fake, not an end-to-end test.
- **Test against KinD instead of AKS.** Rejected above: invisible to `az aks list`, so it requires stubbing the code under test.
- **Reuse the long-running cluster.** Rejected: shared state weakens deletion assertions and it is contended by a long daily job.
- **Ephemeral fixture repository per run.** Cleanest isolation, rejected on privilege: it needs standing organization-wide repository administration.
- **Reuse the existing org-wide GitHub App.** Rejected: it would broaden a widely installed App from read scopes to write scopes for one test tier.
- **Reuse the shared Radius service principal.** Rejected on correctness: the setup route's ownership checks would match applications owned by that identity for unrelated repositories.
- **Drive the journey over HTTP instead of a browser.** Faster and less flaky, but it would not close the browser-owned journey gap recorded in [`phase-6-traceability.md`](../../packages/adapter-canvas/test/e2e/phase-6-traceability.md), which is the coverage this work exists to provide.

## Design review notes

<!-- To be completed during design review. -->
