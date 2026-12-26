# AWS in the Cloud E2E tests

- **Author**: Karishma Chawla (@kachawla)
- **Date**: 2026-11

This amends the [Cloud E2E environment lifecycle](./2026-08-cloud-e2e-environment-lifecycle.md) design: the fixture repository gets a second pinned app, the Cloud E2E job runs AWS after Azure, and cleanup handles both clouds. It also fills in the cloud end-to-end tests in the test plan of the AWS and EKS canvas support design.

## Current state

The Cloud E2E tests run the canvas against real Azure once a day: create an environment, deploy, delete, and check that nothing is left. AWS setup, deploy, and delete are on `main` behind the `RADIUS_CANVAS_AWS` switch, now on by default, but only tests with a fake `aws` CLI cover them. Setup creates one IAM role per repository, called the deploy role, that the repository's GitHub deploy workflows sign in to, and each environment adds its own permissions to it.

A fake CLI can't show that AWS accepts the product's calls, that a pod can reach the database a recipe created, or that delete leaves nothing behind. A change that breaks AWS would reach users silently, and a leak would keep billing until someone noticed.

## Proposal

Run AWS in the daily Cloud E2E job right after Azure, in the Radius project's AWS test account, on two shared EKS clusters created ahead of time, in regions Radius's own tests don't use. It shares the Azure fixture repository with its own pinned app, and the cleanup workflow gets an AWS sweep that can only touch this test's resources.

## Objectives

### Goals

- The AWS test runs in Cloud E2E once a day and on manual dispatch, and never on pull requests.
- The AWS test runs on both canvas hosts, the same as Azure: the default harness, and the opt-in GitHub Copilot app host, where the Radius agent also models the fixture's app.
- The Azure test runs with the AWS switch on, so it catches Azure regressions from the AWS workflows the canvas adds to every repository.
- A pod can reach every managed service in the `aws-eks` recipe pack, and the check catches nodes that can't.
- Deleting both environments leaves only the deploy role and the GitHub identity provider.
- Cleanup removes what a failed run leaves behind, without touching Radius's own test resources.

### Non-goals

- Creating or deleting EKS clusters in the test: the canvas only discovers clusters, the same as for AKS.
- Testing first-time creation of the deploy role in CI: the test role can't create roles in the shared account, so server tests and local runs cover it.

## Design

Each day, the AWS job signs in to `radius-test`, uses the canvas to set up two environments, deploy, and delete, and then checks that nothing is left.

### Where it runs

| What        | Choice                                                           | Why                                                                                                                                          |
| ----------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| AWS account | `radius-test`, the Radius project's AWS functional-test account  | Azure Cloud E2E already reuses the Radius test subscription. The account already has billing and the GitHub identity provider                |
| Regions     | `us-east-2` for the main environment, `us-west-1` for the second | Radius's tests use only `us-west-2`. Neither is `us-east-1`, where IAM and other global services sign their requests                         |
| Workflow    | New steps after Azure's in the existing `cloud-e2e.yml` job      | One run tests both clouds one after the other, which also tests the extension switching between them. It's the smallest change to start with |

Azure runs much faster than its limits allow. Of the last 40 `cloud-e2e.yml` runs, the ones that passed took 28 to 35 minutes, and the longest run took 72 minutes. So AWS fits in the same job:

- The AWS steps run after Azure's, even if Azure fails, so one cloud's failure doesn't hide the other's result.
- They have their own step names, `Run Azure Cloud E2E` and `Run AWS Cloud E2E`. The run summary and the scheduled failure issue name the cloud that failed.
- The AWS steps run on the same host as Azure. On the app host, the agent models the AWS app too, from source in the AWS baseline.

This changes `cloud-e2e.yml`: the job gets the AWS sign-in, test, and diagnostics steps, its timeout goes from 340 to 360 minutes, and Azure's test time limits come down (see [Time budget](#time-budget)). Moving AWS into its own chained job later is a small change, if time or clarity calls for it.

### The fixture repository

The fixture repository is the GitHub repository the test runs the canvas against. It holds a ready-made app, and setup commits its workflows there, the same as in a user's repository. AWS reuses Azure's, `radius-project/ai-extensions-fixture`, because setting up a fixture repository and its GitHub App isn't simple, and one repository is one thing to maintain.

The AWS app gets its own baseline commit in that repository, with a `.radius/` directory produced by the real modeling flow and then edited by hand for the token check, and these resources:

- A `Radius.Data/mySqlDatabases` resource, which the `aws-eks` pack deploys on Amazon RDS.
- A `Radius.Compute/containers` resource that signs in to that database over TLS and runs `SELECT 1` in a loop, and is ready only after that query succeeds.
- A second `Radius.Data/mySqlDatabases` resource that depends on the container, so its RDS create starts only after the client is deployed.
- A `Radius.Security/secrets` resource that depends on the second database, so its Kubernetes `Secret` is the deploy's last write.

Each database's password is a fixed test value in the private fixture model, with its own secure parameter. The instances are private to the cluster's VPC and live for less than an hour.

The AWS baseline is pinned in `fixture-repository.ts` next to `FIXTURE_BASELINE_SHA`, so a change to it shows up in a code review. A branch, `baselines/aws`, keeps it reachable, because cleanup force-resets `main` and would otherwise leave it unreferenced. The branch also keeps the two models of the failed deploy (see below), pinned the same way. The recipe stage's baseline is pinned the same way, and `baselines/aws-recipes` keeps it reachable.

Today a run requires `main` to be at the Azure baseline before it starts. With more than one baseline, a run starts in this order:

1. Takes the fixture's lease, as today.
2. Checks `main` and everything else the clean-slate check covers. `main` is clean at any pinned baseline; anything else fails the run and leaves `main` as it is, so the dirty state and any workflows a retry needs stay in place.
3. Only then moves `main` to its own baseline.

Its teardown leaves `main` at its own baseline. Cleanup resets a dirty `main` to the Azure baseline, so its reset doesn't depend on which cloud runs next.

### How the test signs in to AWS

The test uses two IAM roles, because it plays two parts: the developer who runs setup in the canvas, and the GitHub workflows that deploy the app.

| Role                                                              | Who uses it                                                                                | What it stands in for                                                                                         |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| Test role, `ai-extensions-cloud-e2e`                              | The Cloud E2E job in this repository, to run setup in the canvas and to check and clean up | The developer's own AWS sign-in                                                                               |
| Deploy role, `radius-deploy-radius-project-ai-extensions-fixture` | The deploy workflows that setup commits to the fixture repository                          | The role setup creates for each repository in real use, which the AWS canvas design calls the deploy identity |

An account administrator creates both once.

**The test role.** The Cloud E2E job signs in to it with GitHub's OIDC token. It trusts only `repo:radius-project/ai-extensions:ref:refs/heads/main`, so no pull request or branch can use it. The job doesn't use a GitHub environment, because that would change the subject GitHub sends. The role can:

- Read EKS, EC2, RDS, ElastiCache, OpenSearch, Amazon MQ, and the S3 buckets the object storage recipe names, and run `kubectl` on the two clusters.
- Scale and update the two node groups on the main cluster.
- Change only the deploy role's trust policy and inline policies, its lock policy, and access entries on the two clusters.
- Create, read, and delete the app permissions boundaries setup writes for each environment, under `policy/radius/apps/<fixture repository ID>/`. It may create or delete one only when it carries the tags Radius uses to mark the fixture repository's policies.
- Delete only what the `aws-eks` recipes name: RDS instances and groups named `mysql-*`, `postgresql-*`, and `sqlserver-*` and snapshots named `rds-snapshot-*`, DocumentDB resources named `mongo-*`, ElastiCache Serverless caches named `redis-*`, OpenSearch domains named `search-*`, Amazon MQ brokers named `rabbitmq-*`, and the objects and buckets named `objectstorage-*-<account>-<region>-an`. Also app roles under `role/radius/apps/<fixture repository ID>/`, and EKS Pod Identity associations on the two clusters.

Everything except IAM is limited to the two regions. The test role can't create roles, delete any role outside the app role path, change a permissions boundary, or create an identity provider. Its session lasts 6 hours, as long as the job, because AWS's default is 1 hour and the job signs in only once.

**The deploy role.** Setup gives it permissions by writing inline policies on it, so whoever runs setup controls what it can do. In an account shared with Radius's tests, that must be capped, so the administrator creates it ahead of time with:

- The tags setup puts on a role it creates, including `radius-repository-id` with the fixture repository's GitHub ID, so setup reuses it instead of creating one.
- The trust policy setup leaves when no environment uses the role: one deny statement, `RadiusNoTrustedEnvironments`.
- A permissions boundary, which is the most the deploy role itself can ever do, whatever its own policies say. It allows only the services the recipes use (Cloud Control, RDS and DocumentDB, ElastiCache, OpenSearch, Amazon MQ, the S3 buckets the object storage recipe names, the network interfaces and VPC endpoints Amazon MQ and ElastiCache create, EKS Pod Identity associations on the two clusters, and a few EKS and EC2 reads), only in the two regions. For the IAM role the containers recipe gives each app through EKS Pod Identity, it allows exactly what the product's app-roles policy grants: roles under `role/radius/apps/<fixture repository ID>/` that carry one of the repository's app boundaries, passed only to EKS Pod Identity. It denies all other IAM, account settings, and `s3:PutAccountPublicAccessBlock`. Each new recipe adds its service. A unit test checks that the boundary allows everything the product's app-roles policy grants, so a product change fails in a pull request instead of in the daily run.

The boundary lists services instead of allowing everything in the two regions, because a region condition limits where a request is sent, not what it changes. For example, `s3:PutAccountPublicAccessBlock` sent to `us-east-2` turns off S3 Block Public Access for every bucket in the account, including Radius's.

A boundary caps only the role it's on, not the roles that role creates. The app roles the deploy role creates are capped by the product's app boundary instead, which allows nearly everything in the environment's region except IAM and account-wide security settings ([#1278](https://github.com/radius-project/ai-extensions/pull/1278)), and the deploy role writes their trust policies. IAM has no condition on a new role's trust or on a new policy's content, so neither role's policies can close this:

- The deploy role can create an app role that acts outside its own boundary in the two regions, or that trusts another account.
- The test role must create the app boundaries setup writes, so it can write one that allows everything and have the deploy role create an app role under it. In effect, this repository's `main` CI can become an administrator of the account.

This is an accepted risk for the shared test account, because the account already allows broader access to other CI. [#1276](https://github.com/radius-project/ai-extensions/issues/1276) is the fast follow that removes it: the deploy identity stops creating IAM roles. An organization-level guard on `role/radius/apps/*`, such as a service control policy that denies those roles IAM, `sts:AssumeRole`, organizations, account, and `s3:PutAccountPublicAccessBlock`, would harden it further, but isn't a prerequisite.

The product's deploy policy allows creating service-linked roles only for RDS (which DocumentDB also uses), ElastiCache, OpenSearch, and Amazon MQ, but this deploy role's boundary denies all of them. Each service's role must already exist in the test account, so an administrator creates them once (step 5 of the runbook's AWS one-time setup). If the deploy role is missing, setup stops and changes nothing, because the test role can't create roles.

### The clusters

The main cluster, in `us-east-2`, has two node groups. The default one has up to two `t3.medium` nodes. The isolated one has one `t3.small` node whose launch template sets its own security group, so EKS doesn't add it to the cluster security group, and nothing allows TCP 3306 from it. A taint keeps app pods off it.

The second cluster, in `us-west-1`, has no nodes. The run only creates an environment on it, deploys an app that fails before any pod is scheduled, and deletes it.

Both clusters use authentication mode `API` and a public endpoint, so GitHub-hosted runners can reach them. Nodes use public subnets, so no NAT gateway is needed, and RDS uses private subnets.

Both node groups stay at zero nodes between runs. The test scales them up at the start and back to zero at the end, even when the run fails, and cleanup scales them down if a run was cut off. This adds about 5 minutes to a run.

The ai-extensions maintainers own both clusters, and upgrades are automated. Each cluster's upgrade policy is `STANDARD`, so when its Kubernetes version leaves EKS standard support, AWS upgrades the control plane itself instead of moving it to extended support, which costs six times as much. Managed node groups don't upgrade themselves, so the test updates a node group to the control plane's version while it's still at zero nodes. Each run records the cluster's version, so a failure right after an automatic upgrade is easy to trace.

### What the test does

Each step runs in the canvas, in order, with the AWS switch on.

1. **Preflight.** The account, both clusters, and the isolated node group are as expected, and both clusters' upgrade policy is `STANDARD`. Nothing from an earlier run is left. The node groups are updated if needed and scaled up.
2. **Create the main environment.** Setup reuses the deploy role, and adds exactly the trust subjects GitHub's format and the fixture's own OIDC settings give for the environment, one inline policy, and one access entry. Verify succeeds. The IAM policy simulator allows the deploy role RDS and EKS actions in `us-east-2` and denies them in `us-west-1`.
3. **Create the second environment.** It uses the same deploy role, which now has two of each. The simulator allows both regions.
4. **Failed deploy.** An app whose one secret Kubernetes rejects deploys to the second environment. The deploy fails on that key, the deployed graph shows the secret as failed, and nothing of the environment is in AWS or on its cluster.
5. **Fix and delete.** The fixed app deploys to the same environment without entering credentials again, and its `Secret` is there. Then an ordinary delete, never a forced one, removes the app, and nothing of it is left. In the force-delete case, step 5 is replaced: an ordinary delete of the failed app, without a redeploy, must fail with `RecipeCleanupInventoryUnavailable` on step 4's recipe deployment. The canvas then offers Retry Delete, its force dialog names that deployment, and the forced delete removes the app. The Deployments page lists the deployment as skipped, and nothing of the app is left.
6. **Deploy.** The baseline app deploys to the main environment, and the API server creates its late `Secret` more than 17 minutes after the deploy got its first EKS token.
7. **Connection check.** The app's container is ready. A probe pod on the default nodes signs in to each managed service. The same probe on the isolated node times out, and the check names the service.
8. **Delete the app.** Both RDS instances and their groups are gone, and exactly one final RDS snapshot of each exists. The test deletes them. The app's workloads and both `Secret`s are gone too. The secrets recipe labels its `Secret`s only `app` and `resource`, so the test finds them by both labels in every namespace, and the deploy stage first checks that this finds both in `default`. Preflight refuses to start while one is left, so an earlier run's can't pass that check.
9. **Delete the second environment,** whose app step 5 deleted. Its subject, policy, and access entry are removed, the main environment still passes verify, and the simulator denies `us-west-1` again.
10. **Delete the main environment** the same way. The simulator denies both regions.
11. **Leftovers.** The node groups are scaled to zero. Only the deploy role, with no policies or trusted subjects, and the GitHub identity provider are left. No app role, app boundary, or Pod Identity association is left. The app's `default-cloud-e2e` namespace may remain only if it's empty: the deploy workflow creates it, and no product delete removes it, so the fixture owns it, as in the Azure journey. Only then does teardown delete that namespace, remove the run's deployment records and state packages, and reset `main` to the AWS baseline; a failed run leaves them for cleanup, which also deletes the namespace.

Why some steps work the way they do:

- **17 minutes:** an EKS token lasts 15 minutes, and the API server keeps a token review it accepted for up to 2 more, its default cache time, so a Kubernetes write more than 17 minutes in proves token refresh works. The clock starts at the refresher's first log line, and the write's time is the late `Secret`'s `creationTimestamp`, set by the API server. The deploy log can't time a write: `rad deploy` prints nothing per resource in a workflow, and its completion line can come minutes after the last write. The deploy stage measures the gap, and a last stage after the leftover check fails the run if it's too short, so a run that can't prove it still cleans up after itself. With one database, the local runs' last write came 12.7 and 12.8 minutes after the first token, so the fixture app adds a second database: its RDS create starts after the client is deployed, and a secret that depends on it is written after that, about 20 minutes into the deploy. Holding the client's readiness back doesn't work: Radius finishes a container once its Deployment is applied, without waiting for it to be ready, so a resource that depends on the container is written at once. Only real work, here a second RDS create, can delay a write.
- **Failed deploy:** the failing app is a secret whose key Kubernetes rejects, with its value from a `@secure()` parameter, because the canvas refuses to graph a secret whose value is a literal. It is a secret, not a container, because since #1216 the containers recipe creates an IAM role and a Pod Identity association before Kubernetes rejects the Deployment. The stage checks the deploy's log for the API server's refusal of that key, so a deploy that fails for another reason doesn't pass. After a recipe fails, Radius keeps the failed deployment's ID and refuses an ordinary delete until it can read what the deployment created, which the GitHub-hosted control plane can't restore (#1301). A successful redeploy clears that ID (radius-project/radius#13841), so step 5 redeploys the fixed app, `FIXTURE_AWS_FIXED_DEPLOY_SHA`, before its ordinary delete. The nightly never forces it: a forced delete would hide the failure step 5 exists to catch. A user who doesn't redeploy has to force the delete instead (#1401), which only the force-delete case tests. Each step commits its model's `.radius/` onto `main` for the deploy, without force, and puts the baseline's back after it. The S3 case skips steps 4 and 5, to fit its blocked delete in the job.
- **Final snapshots:** AWS Cloud Control always takes one when it deletes an RDS instance, also a known Radius issue, and Radius takes a `<cluster>-final-<time>` cluster snapshot when it deletes the MongoDB recipe's DocumentDB cluster. The pinned recipes copy the app's tags to them, so the test finds each one by its source instance or cluster, checks its tags, and deletes it.
- **Radius build:** the AWS workflows use Radius `edge` on purpose, because no Radius release has the fixes AWS needs yet. A planned change moves AWS to that release before AWS ships. Each run records the Radius versions it used.
- **Probe pods:** Kubernetes Jobs in the app's namespace with the app's Radius labels, so the lifecycle design's cleanup rule covers them. A probe that can't start, or can't try the connect because its image lacks a tool or the node can't resolve the name, fails the test instead of passing as a timeout. The probe image needs `getent`, `nc`, and `date`, so BusyBox doesn't work and Alpine does.

Each managed service in the pack gets a row in the connection check and a resource in the fixture app.

**Recipe stage.** The pack's other services join behind one switch, `AWS_RECIPE_STAGE_DEFAULT` in `support/aws-journey-profile.ts`. It is on by default, now that the canvas pins an `aws-eks` pack with their recipes (#1374) and Radius edge has the released types their connections need (#1373), so the nightly runs it. A dispatched run can turn it on or off with the `aws-recipe-stage` input. With it on, the fixture app adds PostgreSQL, SQL Server, Redis, MongoDB, RabbitMQ, Search, object storage, and models to the main environment, each connected to one container. The connection check also signs requests to Search, S3, and Bedrock with that container's Pod Identity role, and removes the object it writes, so the nightly's app delete stays an ordinary one. DocumentDB isn't offered in `us-west-1`, which is fine, because the app deploys only to the main environment. The app comes from the fixture's `baselines/aws-recipes` commit, pinned as `FIXTURE_AWS_RECIPES_BASELINE_SHA` in `support/fixture-repository.ts`, and a run with the recipe stage refuses to start while that pin is all zeros. Once pinned, both clouds' clean-slate checks accept it as a baseline. The deploy stage also checks one of each service in AWS, that the container's app role grants the bucket, the domain, and the Bedrock model (a deny-all role is what Radius edge without #1373 gives), and that the SQL Server and RabbitMQ recipes' Pods succeeded. Besides the fixture's own Secrets, it accepts only the managed Secrets Radius makes for recipe secrets, `<resource>-<hash>-secrets`, of the app's own resources.

**S3 case.** A second switch, off by default and set by its own weekly run or the `aws-s3-case` input of a dispatched run, never by the nightly. It needs the recipe stage. Before the app delete, the probe's object stays in the bucket and a new stage deletes the app. That delete must fail and keep the bucket and the object. The test then empties the bucket, and the app delete is retried from the failed row and removes everything (radius-project/radius#14106). The retry must be an ordinary delete: the test never forces one, and if either stage fails, the cleanup workflow removes what is left. Radius retries the bucket delete for about 41 minutes first, which is why the nightly doesn't run it.

**Force-delete case.** A third switch, off by default and set by its own weekly run or the `aws-force-delete-case` input of a dispatched run. It runs on the recipe stage, as the nightly does, and replaces step 5, as above, so it costs no more time than the nightly. It proves the path #1301 tracks: a user whose Recipe deploy failed, and who doesn't redeploy, can still delete the app and then the environment. It can't run with the S3 case, because the two together don't fit in the job.

**Weekly runs.** Switches that only a dispatched run sets go untested for weeks, so both cases run weekly, each in its own run: together they'd need about 386 minutes, past the job's 360. Both are scheduled early on Monday in `America/Los_Angeles` time, the force-delete case at 03:32 and the S3 case at 03:42, and the shared concurrency group runs the second after the first. The force-delete run takes about 2 hours 5 minutes and the S3 run about 2 hours 20, so both finish about 8:00 AM Pacific, in daylight or standard time, well after the 04:23 UTC nightly and before the 02:23 UTC cleanup. A weekly run always uses the harness host, and its failure issue is its own, so a passing nightly doesn't close it; it also fails when its AWS journey didn't run.

### Cleanup

Sharing the fixture with Azure changes `cloud-e2e-cleanup.yml` in two ways. Its 02:23 UTC schedule, two hours before the 04:23 run, covers both clouds, and its 6-hour age cutoff still works: even a run that takes the full 360 minutes ends 16 hours before the next cleanup.

**Every selection belongs to one cloud.** AWS environment names start with `radtest-aws-`. Today the Azure job selects every `radtest-` environment, and also the app deletes, GHCR state packages, and deployment records that go with them. Each of these now takes only its own cloud's environments, so neither job can delete the other's retry inputs. Fallback branches and pull requests can't be tied to one cloud, so the final step below handles them.

**One final step resets the fixture.** Today the Azure job checks for leftovers and resets `main` at its end. That moves to a final job that runs after both clouds' jobs. It checks for leftovers from both clouds, then resets `main` once. If either cloud's job failed, it keeps `main` and its workflows, so the next run can retry.

For each AWS test environment, the AWS job follows the same order as the Azure job:

1. Asks the product to delete the app, and waits.
2. Sweeps the environment's leftover recipe resources (RDS, DocumentDB, ElastiCache, OpenSearch, Amazon MQ, and S3) and Kubernetes resources.
3. Checks nothing is left.
4. Only then removes the environment's trust subject, inline policy, app boundary, access entry, GitHub environment, and state.

If step 2 or 3 fails, it keeps everything in step 4, so the next run can retry, and the job fails. This is the lifecycle design's rule that cleanup never removes what a retry needs. If step 1 fails, the job fails too, but, as in the Azure job, when the delete's run finished without succeeding the environment still goes on to step 4 if steps 2 and 3 pass and fresh reads of AWS and both clusters list none of its recipe resources, app roles, Pod Identity associations, or workloads. A Radius delete that fails the same way every day would otherwise keep the environment's access forever. The AWS job also scales the node groups to zero if a run left them up.

It deletes an AWS resource only if it's in one of the two regions, named the way its recipe names it, tagged with a test environment, and in one of the clusters' VPCs or using a cluster's security group. An S3 bucket's name must carry the account and the region, and the sweep empties it first. An environment's app boundary goes in step 4 with the product's removal. The removal keeps a boundary it can't read or that an app role still uses, yet deletes the GitHub environment, so the job's final check lists every managed policy under the fixture repository's app path, and the fixture isn't reset while one is left. Kubernetes workloads follow the lifecycle design's label rule. The recipe's `Secret`s carry no environment label, and every run's have the same names, so the sweep deletes them, like the fixture namespace, only when no other AWS test environment is left. It never deletes the deploy role, the test role, the identity provider, a cluster, or a VPC, and a failed read stops that sweep without deleting.

Like the Azure sweep, which also deletes in a subscription shared with Radius, it has no dry run. Its rules are unit-tested against resources shaped like Radius's.

### Radius's cleanup job

Radius's daily cleanup job in the same account deletes RDS, S3, and log resources in `us-west-2` tagged `RadiusCreationTimestamp` and older than 6 hours. It can't touch this test: wrong region, a tag the MySQL recipe doesn't set, and a job that finishes in under 6 hours. This test can't touch Radius's resources either, because neither role can act in `us-west-2`.

### Time budget

Each test stage has a time limit, and the suite's limits must add up to less than the job's timeout, so Playwright stops first and saves its trace. A test in the repo checks this. GitHub allows at most 360 minutes per job, so Azure's limits come down to fit both clouds, and again to fit AWS's recipe stage:

| Host     | Azure limits | AWS limits | Setup, teardown, and diagnostics | Job timeout |
| -------- | ------------ | ---------- | -------------------------------- | ----------- |
| Harness  | 112          | 208        | 40                               | 360         |
| App host | 165          | Not run    | 47                               | 360         |

Azure's 110 minutes give each stage about twice its longest time in the eight nightly runs from December 4 to 10, 2026, except the deploy and the deployment delete. Their waits get about 1.4 times theirs (21 minutes for 14.3, and 13 for 9.0), which frees 8 minutes for AWS. The nightly runs from December 11 to 14 took 31.7 to 34.0 minutes in all.

AWS has four sets of limits, one per profile. They come from the dispatched runs [48875317528](https://github.com/radius-project/ai-extensions/actions/runs/48875317528) (recipe stage) and [48949511319](https://github.com/radius-project/ai-extensions/actions/runs/48949511319) (S3 case), and the baseline run [49363037112](https://github.com/radius-project/ai-extensions/actions/runs/49363037112). A stage that waits on a deploy or a delete is built from that wait and a reserve for the rest of the stage, and its limit is their sum, so cutting a stage can't silently shorten its wait. Each wait gets at least 1.4 times its longest measured time, and each reserve 1.4 times the rest of the stage's, in whole minutes; a test checks both against the measured times kept beside the limits. Either environment's delete waits 9 minutes (measured up to 5.9), so the second environment's delete gets 11 and the main one's 10. Each leftover check gets 4 (measured about 1, plus 2 for a read that lags a delete). The baseline's add up to 193 minutes: the failed deploy gets 12 and the fix and delete 19, because each deploy or delete workflow takes about 5 minutes to start its control plane and save its state, its deploy waits 40 of its 45 (measured 27.9), and its connection check gets 6, as measured runs take a minute. The recipe stage's add up to 197: its deploy waits 41 of 43 (measured 29.3), because the new services deploy beside the two databases, which stay the longest chain, and its app delete waits 30 of 34 (measured 21.4), because Radius deletes the app's resources in parallel and OpenSearch's delete takes 16 minutes. The S3 case's add up to 201: it skips the failed deploy, and its retried delete, which only removes the emptied bucket, waits 10 of 12. Its blocked delete can't get 1.4 times its 47.5 minutes inside the 59 a refreshed token lasts, so its stage gets 8 minutes over the measured 48.3 instead: 57, of which the wait gets 54. The force-delete case's add up to 197, the recipe stage's: its refused and forced deletes wait 8 minutes each and its stage gets 19, the same as the fix and delete it replaces. Until a force-delete run measures them, each delete's wait carries the fixed redeploy's ordinary delete (5.37 minutes), the closest delete measured.

The worst case counts every step, not only the suites. Every step but the two suites has its own time limit, each a few times what it takes today, and each suite counts as Playwright's global timeout plus 2 minutes to start and write its report. On the harness that is 5 minutes for the runner, 35 for the other steps, and Azure's 110 plus 2, then AWS's limits plus 2: 347 of 360 minutes for the baseline, 351 for the recipe stage and the force-delete case, and 355 for the S3 case. A test sums the workflow's own limits with AWS's longest set, and fails when they don't fit. The app host runs only Azure, with the app start and a modeling stage added: 5 minutes for the runner, 42 for the other steps, and Azure's 165 plus 2, so 214 of 360 minutes. The local run sets AWS's limits from measured times.

### Rollout

1. This design is reviewed.
2. Administrators create the two roles and clusters in `radius-test`, and the `ai-extensions` secrets and variables. No repository or GitHub App install is needed.
3. The AWS cleanup lands first, so AWS never runs in the daily job without cleanup.
4. The AWS steps land in `cloud-e2e.yml`, with Azure's lower limits, after a local run in the developer's own AWS account and a fork of the fixture repository, as the lifecycle design allows.
5. On `main`, a manual cleanup run, then a manual Cloud E2E run on each host. Until the AWS variables are set, the AWS steps skip and the job runs Azure only.

Until the AWS variables are set, the AWS steps and cleanup skip and say why, as the lifecycle design does for an unpublished fixture.

### Cost

About $160 a month: $73 for each cluster's control plane, about $13 for nodes that run only during the test, and about $1 for RDS.

## Error handling

| Scenario                                      | What happens                                                                                            |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Signing in to AWS fails                       | The job fails before the test starts. The runbook points to the trust policy, which accepts only `main` |
| Preflight finds the account or clusters wrong | The job fails before any write, reported as an infrastructure failure                                   |
| A cluster's upgrade policy isn't `STANDARD`   | Preflight fails and names the cluster, because it would move to extended support and cost more          |
| Nodes don't become ready after scaling up     | Preflight fails as an infrastructure failure, and the nodes are scaled back to zero                     |
| Preflight finds something from an earlier run | The job fails and names it, and points to the cleanup workflow. It doesn't delete it                    |
| The isolated probe connects                   | The connection check fails, because the isolated node no longer tests a missing network rule            |

## Test plan

- **Unit tests:** the cleanup rules, which never select resources shaped like Radius's. Cleanup keeping retry inputs when a step fails. The connection, snapshot, and 15-minute checks.
- **Workflow tests:** the AWS steps never run on pull requests, use no GitHub environment, run after Azure's even when Azure fails, and skip when the AWS variables are unset. Both suites' limits plus setup fit under the 360-minute job timeout on each host. The failure issue names the failed cloud. Cleanup's final job runs after both clouds' jobs.
- **Fixture and cleanup tests:** `main` at either pinned baseline is clean and anything else isn't. A dirty `main` fails the run before it moves. Each cloud's job selects only its own environments, app deletes, packages, and records. The final job resets `main` only when both clouds' jobs succeeded.
- **Local run:** the full test in the developer's own AWS account, plus a check that the deploy role's boundary refuses `s3:PutAccountPublicAccessBlock`, IAM, and RDS in `us-west-2`.

## Alternatives considered

- **A new AWS account only for these tests.** Cleaner, but needs someone with organization rights. Separate regions and a permissions boundary give enough separation.
- **Running in `us-west-2` with Radius's tests.** Rejected: shared regional quotas and Radius's cleanup region.
- **A cluster per run.** About $25 a month instead of about $160. Rejected: 30 to 40 more minutes a run, rights to create clusters, VPCs, and roles, and a leaked cluster costs $73 a month until someone finds it.
- **AWS in its own job, or its own workflow and schedule.** Each would give AWS its own 6-hour limit, result, and runner, and leave Azure's limits alone. Rejected for now: one job is the smallest change, and runs take far less than their limits. Moving AWS into a chained job later is simple.
- **A separate AWS fixture repository.** It would let the two clouds fail independently. Rejected: another repository and GitHub App install to set up and maintain. The cost of sharing is that a dirty fixture blocks both clouds until cleanup runs, which happens before each cloud's run.
- **Letting the product create the deploy role in CI.** Rejected in a shared account: the test role could then create a role with any permissions.
- **Trusting a protected GitHub environment so branches can run the AWS job before merge.** Rejected: a permanent second way to get the CI credential. Local runs cover the test before merge.
