# AWS and EKS support in the Radius canvas

- **Author**: Karishma Chawla (@kachawla)
- **Date**: 2026-10

## Summary

The Radius canvas deploys apps to Azure. A developer whose team runs on AWS and Amazon EKS needs to connect an account, create an environment, and deploy from the canvas the same way. Until AWS is turned on for users, the provider list shows "AWS (coming soon)".

This design adds AWS as a second provider with the same journey and screens as Azure: connect an account, create an environment on an existing EKS cluster, deploy, see the deployed graph, and delete. The hard part is the IAM role GitHub Actions uses to deploy, called the deploy identity: AWS has no per-environment object like Azure's federated credential, so environments share one role, its size limits, and its trust policy. Apps also need AWS credentials for services such as Amazon S3, which a recipe can't hand back as a key, so each container gets its own IAM role through EKS Pod Identity.

AWS launches on Radius `edge`, with the canvas pinning the installer, the recipe pack, and the types app models compile against. Moving to a Radius release comes after launch.

This is the engineering design for the [functional spec](./2026-09-aws-support-canvas.md). The cloud end-to-end tests have [their own design](./2026-11-aws-cloud-e2e.md).

## Background

### How an Azure environment works today

The canvas runs on the developer's machine and uses their `az` and `gh` sessions. Creating an environment makes an app registration for the repository, a federated credential and role assignments for each environment, and a GitHub environment with the IDs the deploy workflow needs. The workflow signs in with GitHub's OIDC token, so nothing secret is stored, and deploys the app with the `azure-aks` recipe pack from `resource-types-contrib`. Anything this doc doesn't describe works the same on AWS as it does on Azure.

### What changes on AWS

| What it's for                                        | Azure                                     | AWS                                                                                     |
|------------------------------------------------------|-------------------------------------------|-----------------------------------------------------------------------------------------|
| Where the environment lives                          | Subscription                              | Account and region                                                                      |
| The identity GitHub Actions signs in as to deploy    | App registration                          | IAM role, the deploy identity                                                           |
| Lets one GitHub environment sign in as that identity | Federated credential, one per environment | One or two subjects in the role's trust policy. All environments share one trust policy |
| What the deploy is allowed to change                 | Role assignment, one per environment      | An inline policy on the role. All environments share the role's size limit              |
| Admin access to the cluster's Kubernetes API         | AKS RBAC Cluster Admin                    | An EKS access entry with `AmazonEKSClusterAdminPolicy`                                  |
| What the canvas discovers to deploy into             | Resource group and AKS cluster            | EKS cluster, VPC, and subnets                                                           |
| Maps each Radius type to the recipe that creates it  | `azure-aks` recipe pack                   | `aws-eks` recipe pack                                                                   |
| How the app reaches a backing service                | A key the recipe returns                  | A key for some services, and an IAM role per container for the rest                     |

The rows about the cluster, discovery, and the recipe pack are close matches. The first rows are where AWS differs: the per-environment objects Azure creates become edits to one shared role.

### Terms

- **Subject**: the text in GitHub's OIDC token that names the repository and environment. A new repository's subject uses the owner's and repository's IDs, such as `repo:contoso@1001/storefront@2002:environment:dev`. An older repository can also use the name-based form, such as `repo:contoso/storefront:environment:dev`.
- **Repository ID**: the number GitHub gives a repository, `2002` in the example. It stays the same when the repository is renamed or transferred, and a new repository at the old name gets a different one.
- **GitHub identity provider**: the account-level IAM object that lets AWS accept GitHub's OIDC tokens. One serves every repository in the account.
- **Recipe pack**: the list that maps each Radius resource type to the recipe that creates it.
- **App role**: an IAM role the containers recipe creates for one containers resource, so its pods get AWS credentials.
- **Permissions boundary**: an IAM managed policy that caps what a role can do, whatever its own policies grant. Each environment has one, and every app role in that environment carries it.

## Problem

This example is used through the rest of the doc. The repository `contoso/storefront`, repository ID `2002`, has an app with a container, a MySQL database, and an S3 bucket the container reads. The team wants two environments in AWS account `111122223333`: `dev` in `us-west-2` on the EKS cluster `storefront-dev`, and `prod` in `us-east-1` on `storefront-prod`.

Both environments use one deploy identity, `radius-deploy-contoso-storefront`. The repository is new, so its trust policy lists one subject per environment:

```json
{
  "Effect": "Allow",
  "Principal": { "Federated": "arn:aws:iam::111122223333:oidc-provider/token.actions.githubusercontent.com" },
  "Action": "sts:AssumeRoleWithWebIdentity",
  "Condition": {
    "StringEquals": {
      "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
      "token.actions.githubusercontent.com:sub": [
        "repo:contoso@1001/storefront@2002:environment:dev",
        "repo:contoso@1001/storefront@2002:environment:prod"
      ]
    }
  }
}
```

Sharing one role causes problems that Azure's separate objects avoid:

**Two setups can overwrite each other.** Setup reads the trust policy, adds its subjects, and writes the policy back. If `dev` and `prod` are set up at the same moment, both read the policy before either writes, and the later write drops the other's subjects. IAM has no conditional write to prevent this. The lost environment's deploys then fail to sign in.

**Permissions must be scoped per environment.** `dev` should deploy only to `us-west-2`, and `prod` only to `us-east-1`. Attaching AWS's `PowerUserAccess` policy would allow every region. Adding a deny for other regions per environment doesn't work either, because denies add up: `dev`'s deny of `us-east-1` would also block `prod`.

**Deletes must remove only one environment's changes.** Deleting `dev` must leave `prod` working. If a platform team gave the developer an existing role that other repositories also use, deleting must not touch what those repositories need.

**IAM size limits are shared.** A role's inline policies share 10,240 characters, and the trust policy allows 2,048 characters by default. Every environment uses some of both.

**Deploys outlive their tokens.** Creating the RDS database takes about 15 to 20 minutes. GitHub's token lasts 5 minutes and an EKS token lasts 15, so the deploy fails at the next step unless both are refreshed.

**Some apps can't get AWS credentials.** On Azure, a storage recipe returns a key the app uses. Amazon S3 and Amazon Bedrock accept only IAM credentials, which a recipe can't hand back as a key. The container needs its own IAM role, and the deploy identity must be able to create that role without being able to create one with more access than itself.

**A bad target fails late.** A typo in a cluster name, two subnets in one availability zone, or a cluster the runner can't reach would otherwise pass setup and fail in the middle of a deploy, after the control plane has started and resources have changed.

## Goals and non-goals

### Goals

- A developer can connect an AWS account, create an environment on an existing EKS cluster, deploy, see the deployed graph, and delete.
- A developer can model an app for AWS, including custom types, against the same recipes the deploy uses.
- A developer can use an IAM role their platform team owns, and Radius never deletes it.
- A second environment in the same account reuses the repository's deploy identity and leaves the first one working, even when both are set up at once.
- A deploy runs the app's backing services as AWS managed services.
- A container gets short-lived AWS credentials for only the resources it connects to, with no stored keys.
- A deploy that runs longer than the GitHub and EKS token lifetimes still succeeds.
- A bad AWS target fails before anything changes, with an error that names the fix.
- Deleting an environment removes only what that environment added in AWS.
- Setup that stops part way can be rolled back or retried.

### Non-goals

- AWS resource coverage in Radius Bicep. That's the full AWS coverage design.
- Creating or changing EKS clusters, VPCs, or subnets. The canvas only discovers them, the same as for AKS.
- Deploying to a VPC other than the cluster's. Each recipe puts its service in the cluster's security group, which belongs to the cluster's VPC.
- Clusters whose API is reachable only from a private network. GitHub's hosted runners can't reach them.
- AWS GovCloud and China regions. They use other IAM partitions, and setup refuses them before it changes anything.
- Force deleting an environment. Its apps are deleted one at a time first, where the canvas can say what each one leaves behind.

## Design overview

Each AWS environment adds four things to AWS, and shares three more with the rest of the repository or account:

| What                                                                       | Shared by                                          | Removed when the environment is deleted                                          |
|----------------------------------------------------------------------------|----------------------------------------------------|----------------------------------------------------------------------------------|
| The environment's subjects in the deploy identity's trust policy           | Nothing, one set per environment                   | Yes                                                                              |
| An inline policy with the environment's permissions, limited to its region | Nothing, one per environment                       | Yes                                                                              |
| A permissions boundary for the environment's app roles                     | Nothing, one per environment                       | Yes, once its app roles are gone                                                 |
| An access entry on the environment's EKS cluster                           | Environments in the repository on the same cluster | When no other environment uses it, and only for a deploy identity Radius created |
| An inline policy that lets the deploy identity manage app roles            | All environments in the repository                 | With the repository's last environment on the role                               |
| The deploy identity                                                        | All environments in the repository                 | Never                                                                            |
| The GitHub identity provider                                               | The whole account                                  | Never                                                                            |

```mermaid
flowchart LR
  C["Canvas<br/>(developer's aws and gh)"] -- "deploy identity, trust,<br/>policies, boundary,<br/>access entry" --> I[AWS IAM and EKS]
  C -- "environment variables<br/>AWS workflows" --> G[GitHub repository]
  G -- "workflow assumes the<br/>deploy identity with GitHub OIDC" --> I
  G -- "checks the target, runs Radius on the runner,<br/>deploys with the aws-eks pack" --> A[EKS and AWS services]
  A -- "app roles through<br/>EKS Pod Identity" --> I
  R[resource-types-contrib] -- "aws-eks recipe pack" --> G
```

In the example, `prod`'s setup finds the role `dev` created, adds its own subject, a policy limited to `us-east-1`, and its own boundary, and adds an access entry on `storefront-prod`. Deleting `dev` later removes only `dev`'s four, and `prod` keeps working. A deploy runs MySQL as an Amazon RDS instance, the bucket in Amazon S3, and the container on the cluster with an app role that can use only that bucket.

## Detailed design

### Connecting an AWS account

A credential profile holds an AWS account ID and a region, and no role. **Verify Credentials** runs `aws sts get-caller-identity` on the developer's machine:

- **Signed in to the profile's account:** verified, and Save is enabled.
- **Signed in to a different account:** verification fails and Save stays blocked, naming both accounts and saying nothing changed.
- **No credentials, or an expired SSO session:** the canvas shows **Sign in to AWS CLI**, which runs `aws sso login`.
- **Other expired or invalid credentials:** the canvas tells the developer to refresh the credentials their AWS CLI profile uses, because only they know where those come from.
- **CLI missing, or older than 2.15.3:** stops, naming the installed and required versions and linking to the installer. Access entries need 2.15.3 or later.

Setup checks the CLI session's account again before it changes anything, because the developer can switch sessions after saving the profile. The profile stores no secrets. Deleting a profile never changes anything in AWS, and environments keep working, because each environment keeps its own copy of the values.

### The deploy identity

**One per repository per AWS account.** A second environment in the same account adds itself to the existing deploy identity instead of creating another. An IAM role can't be used from another account, so environments in different accounts get one deploy identity each.

**Name.** The default name is `radius-deploy-<owner>-<repo>`. IAM role names allow at most 64 characters. A longer name keeps its first 57 characters, then adds `-` and the first 6 characters of a SHA-256 hash of the lowercase `owner/repo`. The hash keeps two long repository names from being shortened to the same role name. The developer can type another name.

**How Radius knows a role is its own.** Radius tags a role it creates with:

- `radius-managed=true`
- `radius-repository-id=<repository ID>`, which proves which repository owns the role
- `radius-repository=<owner>/<repo>`, a readable label only
- `radius-operation=<operation ID>`, naming the setup that created it

Ownership goes by repository ID, not name. A renamed repository keeps its ID, so it keeps its role. A new repository created at the old name gets another ID, so it can't take over the old repository's role. The operation tag covers a restart: if Radius restarts before AWS answers `create-role`, the next run records the role as created by that setup only if it carries that setup's tag. A creation time can't prove this, because a role another setup creates later under the same name dates after the request too.

- **No role has the proposed name:** setup creates it with these tags.
- **A role tagged with this repository's ID has it:** setup reuses it.
- **A role tagged with another repository's ID has it:** setup stops and names that repository.
- **A role without the tags has it:** setup stops and changes nothing, because the role belongs to someone else. The developer can pick it on purpose instead.

**Picking an existing role.** "use an existing role…" opens a picker. It lists the IAM roles the signed-in identity can read, except AWS service-linked roles, which GitHub can't assume. Each row shows the role name and the repositories its trust policy already accepts. Roles that already trust GitHub are listed first. The picker refuses two kinds of roles:

- A role in another account, because it can't be used from this one.
- A role Radius tagged for another repository ID, because that repository's environment delete could remove cluster access this one still uses.

Radius never tags or deletes a picked role, and only adds and removes what each environment needs.

### Which GitHub environments can use the deploy identity

Setup adds the environment's subjects to the trust policy and leaves every statement that doesn't name the GitHub identity provider unchanged. It extends a GitHub statement whose only subject condition is an exact list, as in the example under [Problem](#problem). When the existing ones use patterns or conditions Radius can't read, it leaves them as they are and adds a new statement with only the subject condition. Creating the environment is the developer's explicit choice to trust it, so this can grant the subject more than an existing statement did, for example without a source IP condition.

Setup asks GitHub how the repository's subject is built, and builds the subjects with Azure's code:

| Repository                                               | Subjects setup adds                                                          | Why                                                                                                                                                            |
|----------------------------------------------------------|------------------------------------------------------------------------------|----------------------------------------------------------------------------------------------------------------------------------------------------------------|
| GitHub reports it uses the ID form                       | One, `repo:owner@<ownerId>/repo@<repoId>:environment:<env>`                  | GitHub sends only this form                                                                                                                                    |
| Older, with the default subject                          | Two, the name-based `repo:owner/repo:environment:<env>` and the ID-based one | GitHub moves a repository to the ID-based form when it's renamed or transferred. Trusting only the name-based form would break every AWS deploy after a rename |
| A custom subject that includes `repo` or `repository_id` | One, exactly what GitHub sends                                               | The subject still names one repository. If it leaves out the environment, every workflow in the repository can sign in, and environment delete keeps it        |
| A custom subject without `repo` or `repository_id`       | None. Setup stops                                                            | Every repository with the same claim values, such as the same owner, sends the same subject, so trusting it would let their workflows sign in                  |

**Recording the subjects.** Setup writes the exact subjects it added to the GitHub environment variable `AWS_TRUST_SUBJECTS`, a JSON list. Environment delete removes those, so a repository renamed since setup still loses its old name-based subject.

**Repair.** Someone can still change the trust policy by hand, outside Radius. The verify workflow fails when GitHub can't assume the deploy identity, and a deploy that fails for the same reason offers **Repair**, which takes the lock below and adds the missing subjects back. Repair only restores trust that setup added, because anyone who can edit the GitHub environment's variables could otherwise point a new environment at the role. It refuses when:

- The role was created by Radius for another repository.
- The environment's policy isn't on the role, so setup never ran for it there.
- A picked role no longer trusts the environment in any form, so Radius can't tell this repository set it up.
- The subject is still covered under conditions Radius can't check, so adding it back would widen access.
- The subject doesn't name the repository, the same as setup.

If the trust policy can't be read, setup and Repair stop without writing, so they never replace a policy they couldn't see.

### Changing the deploy identity safely

Two locks keep runs from getting in each other's way: one in AWS for the deploy identity, and one on the developer's machine for the GitHub CLI account.

**The lock on the deploy identity.** Setup, delete, rollback, and **Repair** each take a lock on the deploy identity before they read its trust policy. Setup holds it until **Configure environment** has written the GitHub environment, so a delete or rollback that checks which environments use a cluster always sees an environment that's being set up. The lock is an IAM policy named `radius-lock-<role>`: AWS refuses to create a policy whose name already exists, so only one holder can create it, and deleting it releases the lock. It lives in AWS, so every repository that uses the role shares it, even when the role was picked. Taking and releasing it needs `iam:CreatePolicy`, `iam:GetPolicy`, and `iam:DeletePolicy` on `arn:aws:iam::<account>:policy/radius-lock-*`. A second setup waits for the lock, and shows who holds it and since when.

**A lock that isn't released.** A setup that crashes leaves its lock behind. Radius never takes over another run's lock on its own, because a setup that only paused, for example on a sleeping laptop, could resume after the takeover and send a write it had already prepared. The waiting setup offers **Remove lock**, which the developer uses after confirming the other setup has stopped:

- **The holder is a setup this canvas knows has stopped**, such as an earlier attempt of the same environment: offered at once.
- **Any other holder:** offered once the lock is 10 minutes old.

The one lock a run takes back by itself is its own. Setup records the ID AWS gave its lock, and AWS gives every new policy a new ID, even when its name is reused. A setup that restarts and finds its own lock, with that ID and naming that setup, takes it back.

The holder also checks that the lock still has its ID before each write to the deploy identity and before releasing it. A setup that resumes after its lock was removed stops without writing, and can't delete the next holder's lock. This narrows the gap but doesn't close it, because IAM reads are eventually consistent: a write already past its check still lands. See [Open questions](#open-questions).

**The GitHub account lease.** The canvas can be signed in to several GitHub accounts, and each run switches the `gh` CLI to the account it needs. Only one run at a time may hold that switch, called the GitHub account lease. Setup gives up the lease before it waits for the AWS lock, so other runs, such as GitHub readiness checks or a verify run being cancelled, can finish in the meantime. It takes the lease back after the AWS changes are done, before **Configure environment**. Azure setup never waits for an AWS lock, so it keeps the lease throughout.

### What the deploy identity can change in AWS

**The environment's policy.** Each environment adds an inline policy named `radius-deploy-<environment>-<repository ID>`, such as `radius-deploy-dev-2002`. Two repositories that share a picked role, each with a `dev` environment, get different names, and a renamed repository keeps its policy. GitHub environment names ignore case and allow characters IAM doesn't, so a name IAM can't hold as it is, or one too long for IAM's 128-character limit, gets the first 8 characters of a SHA-256 hash of the lowercase name.

The policy has the statements of AWS's `PowerUserAccess`, with every action limited to the environment's region by the `aws:RequestedRegion` condition. A few global reads stay unlimited: account information, the region list, listing IAM roles, and describing the organization. A deploy identity Radius created can therefore act in exactly the regions its environments use, and deleting an environment removes that region again. A picked role keeps whatever permissions it already had: Radius adds and removes only its own policies, and the platform team that owns the role decides the rest.

Two kinds of actions aren't granted:

| Actions                                                                                                                                                           | How                                                                                                                                                                                                                                                                                                                                                                                                          | Why                                                                                                              |
|-------------------------------------------------------------------------------------------------------------------------------------------------------------------|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|------------------------------------------------------------------------------------------------------------------|
| `iam:*`, `organizations:*`, `account:*`                                                                                                                           | Not granted, except the global reads above, `iam:CreateServiceLinkedRole`, and the app-role rights below. The service-linked role right is limited to Amazon RDS, ElastiCache, OpenSearch Service, and Amazon MQ, which need one the first time they're used in an account. DocumentDB uses RDS's. `iam:DeleteServiceLinkedRole` isn't granted, because a service-linked role is shared by the whole account | The deploy identity can't change IAM directly                                                                    |
| EKS access entry actions (`eks:CreateAccessEntry`, `eks:UpdateAccessEntry`, `eks:DeleteAccessEntry`, `eks:AssociateAccessPolicy`, `eks:DisassociateAccessPolicy`) | Not granted. They're left out of the policy's allowed actions, not denied, because a deny on a picked role would also block other repositories that use that role to manage access entries                                                                                                                                                                                                                   | Otherwise `PowerUserAccess` would let the deploy identity make itself cluster-admin on any cluster in the region |

The environment's policy has no deny statements at all, for the same reason: on a picked role, a deny would also take away access the platform team granted.

**Why not narrower.** Within its region, the deploy identity can create any AWS service, the same breadth Azure gives it with Contributor on the environment's resource group. Like Contributor, it can also use roles that already exist in the account through services that run code, for example by updating a Lambda function whose role has more access. Teams that need to rule that out use a separate AWS account for each environment. The narrower options don't work:

- **Limiting by tag:** many AWS create calls can't be limited by a tag condition, and every recipe would have to tag everything it creates.
- **A permissions boundary on the deploy identity:** it caps what the role can do, but doesn't narrow it below `PowerUserAccess` on its own.
- **A policy that lists only the pack's services:** it would break the repository's own custom recipes, which can use any AWS type.

**App roles.** The containers recipe creates an IAM role for each containers resource (see [How apps get AWS credentials](#how-apps-get-aws-credentials)), so the deploy identity needs some IAM rights after all. Two objects keep those rights from becoming a way around the rules above:

- **The app-roles policy**, one inline policy per repository on the deploy identity, `radius-app-roles-<repository ID>`. It lets the deploy identity create, change, and delete roles only under the path `/radius/apps/<repository ID>/`, and only while they carry one of the repository's permissions boundaries. It can pass those roles only to EKS Pod Identity (`pods.eks.amazonaws.com`). It denies removing a boundary from an app role and any change to a policy under `/radius/apps/`, so the deploy identity can't loosen a boundary. All of a repository's environments on the role share it.
- **The permissions boundary**, one IAM managed policy per environment, `radius-app-boundary-<repository ID>-<environment>` under `/radius/apps/<repository ID>/<environment>/`. It allows what the environment's policy allows in the region, never IAM. It also allows Amazon Bedrock models in other regions, but only through an inference profile in the environment's region. It denies changes to account-wide security settings, because a region condition limits where a request goes, not what it changes: S3 Block Public Access for the account, default EBS encryption and its key, image and snapshot Block Public Access, CloudTrail trails and their event selectors, and GuardDuty detectors, filters, and IP lists. Setup records its ARN in the GitHub environment variable `AWS_APP_BOUNDARY_ARN`.

A boundary is fixed for its environment. If one already exists with the name, setup reuses it only when this repository created it and its document matches. Otherwise it stops and asks the developer to delete the environment and create it again.

**Limits.** Two IAM size limits cap how many environments one deploy identity holds. The limit of 20 attached managed policies per role doesn't apply, because the deploy identity's policies are inline.

- **Inline policies:** a role's inline policies share 10,240 characters, and AWS can't raise it. The environments' policies and the one app-roles policy fit about 14 environments when no other inline policies use the space.
- **Trust policy:** it allows 2,048 characters by default. That holds about 20 environments for a repository with one subject each, and about 12 for one with two. A quota increase raises it to 8,192 characters.

When either limit is reached, setup stops at that step, names the limit, and quotes AWS's error. The trust policy is written first, so at the trust limit nothing on the role has changed. At the inline limit the new subjects are already in the trust policy, and **Roll back** removes them. Each environment keeps its own policy, so adding or deleting one never changes another's permissions. Raising the limit, for example by splitting environments across roles, is a question for both clouds. See [Open questions](#open-questions).

### Access to the EKS cluster

Setup adds an access entry for the deploy identity on the selected cluster, with AWS's `AmazonEKSClusterAdminPolicy`. Setup tags the access entry it creates with `radius-managed=true`, which needs `eks:TagResource`, so delete can tell it from one someone else made. It also tags it with `radius-operation=<operation ID>`, for the same restart check as the role.

Setup grants cluster access while running as the developer, so the deploy workflow never needs the EKS access entry actions above. A new access entry is retried for up to a minute, because a new role takes time to spread through IAM. Access entries need a cluster whose authentication mode is `API` or `API_AND_CONFIG_MAP`.

### Infrastructure discovery

Discovery runs the developer's `aws` CLI with `--region` set to the profile's region.

- **EKS cluster:** from `eks list-clusters`, then `describe-cluster` for each. A cluster can be selected only when its status is `ACTIVE` or `UPDATING` and its authentication mode accepts access entries. Others are listed but can't be selected, and say why: a `CONFIG_MAP` cluster shows the `aws eks update-cluster-config` command its owner runs, and a cluster that couldn't be described shows the error.
- **Namespace:** the cluster's namespaces, or a typed name. A typed name is recorded and created on the first deploy.
- **VPC:** always the cluster's VPC. Other VPCs aren't offered.
- **Subnets:** from `ec2 describe-subnets` and `describe-route-tables` for the cluster's VPC. Each subnet shows its availability zone, and is labeled public if its route table reaches an internet gateway. Picking a public subnet shows a warning.

The selection must have exactly one subnet in each of at least two standard availability zones:

- **At least two zones:** Amazon RDS and DocumentDB subnet groups require it.
- **One per zone:** the Redis recipe uses ElastiCache Serverless, which puts a VPC endpoint in the subnets, and a VPC endpoint takes one subnet per zone. A second subnet in a zone is an error on the Subnets field.
- **Standard zones only:** Local Zone, Wavelength Zone, and Outpost subnets are listed but can't be selected, because RDS doesn't accept them in a subnet group that spans zones.

The form checks one private subnet per zone by default, the lowest subnet ID in each. If the cluster's private subnets don't span two standard zones, the form says so and leaves Subnets empty. Any of these errors keeps **Create Environment** disabled.

Setup also checks that the cluster name follows EKS's rule, 1 to 100 letters, digits, hyphens, and underscores starting with a letter or digit, before it claims the GitHub account. A malformed name would otherwise reach the GitHub environment and fail later in a workflow.

### Creating an environment

```mermaid
sequenceDiagram
  participant C as Canvas
  participant AWS as AWS IAM and EKS
  participant GH as GitHub
  C->>C: Check region, CLI version, account, cluster, subnets, GitHub environment
  C->>AWS: Check the Pod Identity Agent add-on
  C->>AWS: Take the lock on the deploy identity
  C->>AWS: Read the role, and stop if Radius doesn't own it
  C->>AWS: Create GitHub identity provider if missing
  C->>AWS: Create, reuse, or use picked deploy identity
  C->>AWS: Read trust policy, add subjects, write it
  C->>AWS: Write the app-roles policy and the environment's policy
  C->>AWS: Create the permissions boundary
  C->>AWS: Create or reuse the access entry
  C->>GH: Write environment variables, commit AWS workflows
  C->>AWS: Release the lock
  C->>GH: Run verify-aws.yml
  GH->>AWS: Assume deploy identity, check the target
```

Setup runs in three stages:

1. **Authorize deploy identity** makes the AWS changes.
2. **Configure environment** writes the GitHub environment variables and commits the AWS workflows. The variables are `AWS_ROLE_ARN`, `AWS_APP_BOUNDARY_ARN`, `AWS_REGION`, `AWS_ACCOUNT_ID`, `AWS_EKS_CLUSTER_NAME`, `RADIUS_VPC_ID`, `RADIUS_SUBNET_IDS`, `KUBERNETES_NAMESPACE`, and `AWS_TRUST_SUBJECTS`, plus the state settings every environment gets.
3. **Verify credentials** runs `verify-aws.yml`, which runs the checks under [Checking the target before anything changes](#checking-the-target-before-anything-changes) and checks it can push to GHCR.

The checks that don't need the role run before the lock, which is the first write to AWS. The role and its trust policy are read under the lock, and a role Radius doesn't own stops setup before anything else is written. The checks before the lock include the EKS Pod Identity Agent add-on, which app roles need: setup reads it with `eks describe-addon`, accepts `ACTIVE` and `UPDATING`, and otherwise stops with the `aws eks create-addon` command. Clusters in EKS Auto Mode include the agent, so setup skips the check for them.

The AWS workflows are committed only when the repository creates its first AWS environment. The deploy and delete dispatchers pick the Azure or AWS workflow from the environment's variables.

**Setup record.** Setup records each AWS change in the existing setup operation record before it makes it: role created, subjects added, policies written, boundary created, access entry created. If a step fails after earlier steps wrote to AWS, the **Setup didn't finish** card lists what was created, and **Roll back** undoes those steps in reverse order. Rollback runs as its own operation under the lock, so another environment's setup can finish in between. It removes an access entry, a trust subject, or the app-roles policy only by the same rules as environment delete, so it never removes one that another environment now uses. Rollback never deletes the GitHub identity provider, or a role Radius didn't create.

If the app restarts during setup, the setup is marked interrupted, and **Continue setup** runs **Authorize deploy identity** again under the lock. That stage only adds what's missing and re-reads the role and trust policy, which may have changed while setup was stopped. Setup then continues from the stage that stopped. A failed verify run is retried as a new run.

### Modeling an app for AWS

The Radius agent models an app in three stages, the same for both clouds:

1. **Stage 1, `radius-app-model`,** describes the app with Radius types. It has no cloud.
2. **Stage 2, `radius-app-plan`,** checks the model against the cloud's recipes.
3. **Stage 3, `radius-app-complete`,** wires each container to what its resources return.

Plan and Complete use the cloud the developer names, or else the one the model recorded in `.radius/app.origin.json`, or else Azure. A deploy to an AWS environment needs both, as on Azure.

**Recipes.** Plan for AWS looks up each type in the same `aws-eks` pack the deploy uses, `AWS_EKS_RECIPE_PACK`, not the older pack a Radius release pins. Otherwise Plan would report services the deploy provides as missing. A type the pack doesn't have is reported as a gap. Plan also runs a check that flags values the AWS recipes reject, such as a MySQL database named `mysql` or a PostgreSQL username `admin`, so the model fails in seconds instead of in the deploy. Complete reads only the outputs each AWS recipe returns, because some AWS recipes return no key.

**Types.** AWS app models compile against Radius main's types at a pinned commit, with the Radius Bicep extension pinned by digest, `AWS_RADIUS_TYPES`, so the types don't change under a model. The release's types don't have AWS outputs such as `region` and `awsIamPolicy`, so a model that reads them wouldn't compile. Azure models stay on the release's types. Stage 1 has no cloud, so it doesn't change the types, and a new model starts on the release's.

### Custom types

A developer can add a type the packs don't have. Plan writes its recipe and publishes it, and the deploy registers it.

**One pack per cloud.** Custom recipes go in `.radius/custom-recipe-pack.bicep` for Azure and `.radius/custom-recipe-pack-aws.bicep` for AWS, and the deploy registers the one for the environment's cloud. An AWS recipe uses Bicep's `aws` extension and is published to `recipes/<type>-aws`, so it doesn't replace an Azure recipe for the same type. A recipe that needs the network declares `eksClusterName` and `subnetIds` in the AWS pack, and the deploy fills them in from the environment.

**Services that accept only IAM credentials.** A custom recipe for such a service returns `awsIamPolicy`, the same as the built-in S3 recipe, and its type declares that output. A container gets those permissions only if it lists the resource in its `connections`, as described under [How apps get AWS credentials](#how-apps-get-aws-credentials). So Complete's `aws-iam-connection` check requires every container that uses such a resource to connect to it. When the resource is created in a loop whose size is known only at deploy, Bicep can't show a connection to each one, so the check sends the model back to Stage 1 to change the loop. A loop with a fixed size passes with a connection to each resource.

**Published recipes are private.** GHCR makes a newly published package private, even in a public repository, and the deploy pulls recipes without signing in. So the developer makes the package public before deploying. This is the same on Azure, and is accepted for launch.

### Checking the target before anything changes

The verify, deploy, and delete workflows run the same checks, as shared actions, before Radius starts. The delete workflows run all of them except the subnet check. Each check only reads, has its own time limit, and fails with a coded error that names the problem and the fix:

| Check                     | What it checks                                                                                                                                                                                                                          | Example error code                                                 |
|---------------------------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|--------------------------------------------------------------------|
| AWS environment settings  | The form of each AWS variable, that the role is in `AWS_ACCOUNT_ID`, and that the cluster name follows EKS's rule. It reports every bad variable in one run, without calling AWS. Deploy also checks the recipe pack pin and its inputs | `AWS_INPUT_INVALID`                                                |
| The deploy role's account | After signing in, the role's account from `aws sts get-caller-identity` equals `AWS_ACCOUNT_ID`                                                                                                                                         | Names both accounts                                                |
| Subnets                   | Every subnet exists in the cluster's VPC and a standard zone, and the set has one subnet in each of at least two zones                                                                                                                  | `AWS_SUBNET_SHARED_ZONE`                                           |
| EKS access                | The cluster is `ACTIVE` (`UPDATING` only warns) and accepts access entries, the runner can reach its API server, the server accepts the deploy identity's token, and the deploy identity has the Kubernetes permissions a deploy needs  | `EKS_ENDPOINT_NOT_ALLOWED`, `EKS_UNAUTHORIZED`, `EKS_RBAC_MISSING` |
| GHCR push                 | The workflow token can push the state archive                                                                                                                                                                                           | Names the package                                                  |

A deploy with missing AWS settings fails at these checks. It doesn't fall back to the runner's temporary cluster, because a deploy there looks like it worked and then disappears when the run ends.

In verify, the canvas reads which step failed. A bad variable, account, or subnet set can't be skipped, and the fix is to run environment setup again. An unreachable cluster or a missing Kubernetes permission can be skipped, because a self-hosted runner in the cluster's VPC may still reach it.

### Deploying

`run-rad-commands.yml` sends an environment with `AWS_ROLE_ARN` set to `run-rad-commands-aws.yml`. That workflow:

1. Assumes the deploy identity with GitHub's OIDC token, and runs the checks above.
2. Starts the Radius control plane on the runner, and gives it the GitHub token and a kubeconfig for the EKS cluster.
3. Restores the environment's Radius state, and registers the AWS credentials with Radius.
4. Creates the Radius environment with its AWS account and region, and attaches the `aws-eks` recipe pack with the environment's parameters.
5. Deploys the app.
6. Publishes the deployed graph and status, including after a failure, and saves the Radius state.

**Tokens.** Every 2 minutes, a background script on the runner gets a new GitHub token and updates the Kubernetes secret the control plane reads it from. It then uses that token to get a new EKS token, and writes it in two places, because Radius's Kubernetes clients read tokens in two ways. The Go clients (applications-rp, dynamic-rp, and the Terraform Kubernetes provider) keep their client for the whole deploy and re-read a token file every minute, so the kubeconfig points at the file with `tokenFile`. bicep-de's C# client ignores `tokenFile` but re-reads the kubeconfig on every operation, so the kubeconfig also holds the token inline, and the script updates it too. If the first refresh fails, the deploy stops. After a later failure, the script retries every 15 seconds. Azure's token refresh retries the same way.

**Radius version.** Azure deploys install a Radius release. AWS launches on Radius `edge`, because no release yet has what AWS needs: the fix that keeps request secrets, such as an RDS master password, out of AWS responses, the `aws-eks` catalog entry, and AWS outputs such as `region` and `awsIamPolicy`. The canvas pins what it can:

- The `edge` installer, by commit and checksum. That also fixes the contrib catalog it loads.
- The `aws-eks` recipe pack, `AWS_EKS_RECIPE_PACK`. See [Recipes](#recipes).
- The types AWS app models compile against, `AWS_RADIUS_TYPES`. See [Modeling an app for AWS](#modeling-an-app-for-aws).

The CLI and control plane images still follow Radius main. Moving AWS to the first Radius release with all of these, and reading the pack from its catalog like Azure, comes after launch.

**Secure parameters.** Before a deploy, the canvas generates a value for each `@secure()` parameter that has no default, such as a database password. Each value is its own GitHub environment secret, `RADIUS_PARAM_<NAME>`, created only when it's missing and never replaced, so an app that adds a secure parameter after its first deploy gets a value too. A GitHub secret can't be read back, so values can't be merged into one JSON secret. One deploy at a time creates them, holding a create-only variable, `RADIUS_PARAM_LOCK`, as a lock. Values the developer sets stay in `RADIUS_DEPLOY_PARAMS`, and win over a generated one with the same name. Two cases keep older pieces working:

- **An older canvas.** The canvas writes `{}` to `RADIUS_DEPLOY_PARAMS` when it's missing. An older canvas then sees the environment as set up and, in the usual case, doesn't generate values in the old format. Its deploy stops for the missing parameter instead of replacing stored values. Every canvas that deploys to a shared environment still needs updating.
- **Older workflows.** If the branch's deploy workflow predates `RADIUS_PARAM_*`, the canvas writes generated values into `RADIUS_DEPLOY_PARAMS` as before, and refuses one that would give a stored parameter a second value.

**Unchanged values aren't resent.** Radius records a hash, called a fingerprint, of each write-only value such as a database password, so an unchanged redeploy doesn't send it to AWS again. Some services reject a resent value: Amazon MQ fails every redeploy. The key for these fingerprints lives in the control plane, which every deploy creates new on the runner. So the deploy keeps the key in the environment's state package, a private GHCR package:

1. Before Radius is installed, the deploy restores the saved key. An environment with no saved key gets a new one.
2. After the state is restored and before anything deploys, it checks that every restored fingerprint was made with that key, and only then saves the key.

- If the saved key is corrupted or can't be read, the deploy fails. It never replaces a saved key, because the state may have fingerprints made with it.
- If the restored state has fingerprints made with another key, the deploy fails before it changes anything. An environment deployed before Radius saved the key can't get it back, so the fix is to delete the environment's AWS apps and deploy again.

Deletes send no write-only values, so they don't need the key.

### Recipes

**The pack.** The `aws-eks` recipe pack lives in `resource-types-contrib` next to the other packs, and is versioned and published the same way. Its recipes are Bicep:

| Radius type                       | AWS service                                     |
|-----------------------------------|-------------------------------------------------|
| `Radius.Data/mySqlDatabases`      | Amazon RDS for MySQL                            |
| `Radius.Data/postgreSqlDatabases` | Amazon RDS for PostgreSQL                       |
| `Radius.Data/sqlServerDatabases`  | Amazon RDS for SQL Server                       |
| `Radius.Data/redisCaches`         | Amazon ElastiCache Serverless                   |
| `Radius.Data/mongoDatabases`      | Amazon DocumentDB                               |
| `Radius.Messaging/rabbitMQ`       | Amazon MQ for RabbitMQ                          |
| `Radius.AI/search`                | Amazon OpenSearch Service                       |
| `Radius.Storage/objectStorage`    | Amazon S3                                       |
| `Radius.AI/models`                | Amazon Bedrock                                  |
| `Radius.Compute/containers`       | The EKS cluster, with an app role per container |

The routes, secrets, persistent volume, and container image types use the Kubernetes recipes, the same as on Azure.

The pack's parameters come from the environment: the EKS cluster name, the subnet IDs, the permissions boundary ARN, and the routes gateway and image registry that the Kubernetes recipes need. The AWS account and region come from the Radius environment.

**How the canvas pins the pack.** Radius's contrib catalog pins each pack's version, and the Azure deploy reads its pack from there. The `aws-eks` pack is released as v0.4.0, and Radius main's catalog pins it, but no Radius release does yet. So AWS launches with the canvas's own pin, `AWS_EKS_RECIPE_PACK`, a `resource-types-contrib` commit that Plan, the planned graph, and the deploy all read, so they agree on which recipes exist. The pack's recipes point at `:latest` images. So the deploy rewrites each `aws-eks-recipes` image to the tag published for the pinned commit, and each Kubernetes recipe to the catalog's pinned version, and refuses a pack with any reference it can't pin. Otherwise a recipe published after the pin could deploy with a pack it doesn't match. After launch, moving AWS to a Radius release removes the pin and the rewrite: the deploy then reads the pack from that release's catalog, like Azure.

**Network access.** Each recipe that creates a VPC-based service builds a subnet group, or an endpoint, from the environment's subnets, and adds the service to the cluster's security group. Pods reach the service only if their traffic is allowed into that group: the nodes must be members of the cluster security group, or have rules that allow the service's port. EKS adds managed nodes to the cluster security group, except when a launch template sets its own security groups. Self-managed nodes, and pods with their own security groups, need the membership or rules set up by their owner. A security group of its own, open only on the service's port, would be tighter. But AWS generates a security group's ID, so Radius would create a new one on every redeploy. Each service moves to its own security group once the full AWS coverage work lets Radius redeploy resources whose ID AWS generates.

**Types the pack doesn't have.** The canvas doesn't block a deploy that uses one. Plan reports the type as a gap, and the planned graph shows its node as unresolved. If the developer deploys anyway, that resource fails with Radius's error, the deployed graph marks it failed, and the rest of the app still deploys. A check before deploy would also block types that the repository's own custom recipes supply.

### How apps get AWS credentials

On Azure, a recipe returns a key, such as a storage account key, and the app uses it. Amazon S3, Amazon Bedrock, and Amazon OpenSearch Service accept only IAM credentials, which a recipe can't hand back as a key. So the containers recipe gives each containers resource its own IAM role through **EKS Pod Identity**. In the example, the storefront container gets a role that can list the bucket and read, write, and delete its objects, and can't reach any other bucket.

For each containers resource, the recipe creates:

1. An app role named `radius-app-<name>-<hash>`, under the boundary's path and with the boundary attached. Its trust policy accepts only the Pod Identity service, for this cluster, namespace, and service account.
2. A Kubernetes service account, and a Pod Identity association between it and the role.
3. The Deployment, which runs as that service account and waits for the association, because a pod started before it gets no credentials.

**Which region to call.** The S3 and Bedrock recipes return the service's `region`, and the app reads it. The OpenSearch recipe gets the same output in the next pack update the canvas pins. Until then, the app signs OpenSearch requests with `AWS_REGION`, which EKS sets to the cluster's region, the same region as the domain.

**What the role can do.** A resource type whose apps need IAM credentials declares an `awsIamPolicy` output: a JSON policy scoped to the resource its recipe created. The S3 recipe returns one that allows the object API on its bucket. The containers recipe copies the statements of every connected resource into one inline policy on the app role. A container with no such connections gets a policy that denies everything. Removing a connection removes its statements on the next deploy. The boundary caps whatever these statements grant.

Pod Identity stores no secret. The app's AWS SDK finds the short-lived credentials through its default credential chain, so most apps need no code change. It's AWS's recommended way for pods to reach AWS services, and it matches the passwordless model the canvas already uses for deploys. It needs:

- **The EKS Pod Identity Agent add-on**, installed once per cluster. Setup checks for it. Clusters in EKS Auto Mode include it.
- **Linux pods on EC2 nodes.** Pods on Fargate or Windows nodes get no credentials.
- **The app-roles policy and the boundary** on the deploy identity, described under [What the deploy identity can change in AWS](#what-the-deploy-identity-can-change-in-aws).

The deployed graph shows the Pod Identity association and the app role under the container's Deployment.

### Application graph

The planned graph reads the pinned `aws-eks` recipe pack, and shows each node backed by an AWS recipe with its AWS service name, such as "Amazon RDS for MySQL". A container's node is the EKS cluster it runs on. Types that use Kubernetes recipes show their Kubernetes object, and a recipe the canvas doesn't recognize shows as unresolved.

The deployed graph shows each resource's status from the deploy, including the resource's own error when it fails. A deployed AWS resource links to its service's list in the AWS console, in the environment's region, for example the RDS databases list. The link opens the list, not the resource: the developer finds the resource there by its name, such as `mysql-<hash>`, which the details panel shows. AWS has no link format that opens a single resource for every service, and building one per service would mean keeping each service's own address and identifier rules current. GovCloud regions use the GovCloud console. Kubernetes resources, unknown types, and regions in China get no link, because a link to the wrong page is worse than none.

Unlike Azure, whose portal opens any resource from its ID, each AWS service has its own console address, so `aws-console.ts` in core maps each AWS type to its console list. Each new AWS recipe adds its types to that mapping and its service name to the planned graph. A type that's missing gets no link, not a wrong one.

### Deleting an app

Application delete works the same as on Azure: the shared dispatcher, `delete-application.yml`, runs `delete-aws.yml` for an AWS environment, after the same sign-in and account check as a deploy. Radius deletes AWS resources through the AWS Cloud Control API.

**Database snapshots.** When Radius deletes an RDS database, AWS first takes a final snapshot, which needs `rds:CreateDBSnapshot`, and the environment's policy grants it. The snapshot keeps the database's data and the recipe's tags, and AWS bills for it until someone deletes it. Nothing removes it, because it's the only copy of the data. The delete confirmation names each resource it deletes, and environment delete says where to find the snapshots. Letting a delete skip the snapshot needs a change in Radius.

**S3 buckets.** Radius doesn't empty a bucket before it deletes it, and S3 deletes only empty buckets. If the bucket has objects, the delete retries for about 41 minutes and then fails, and the bucket and its resource stay. The developer empties the bucket, or copies what they want to keep, and deletes again.

**Force delete.** After a recipe deploy fails, Radius may not know what that deploy created, so it refuses to delete the app with `RecipeCleanupInventoryUnavailable` rather than leave resources it can't see. The canvas then offers **Force delete**, which names the failed deployments. Force delete removes the app from Radius and skips cleanup for those deployments. Afterwards the canvas lists what Radius skipped and asks the developer to check for leftover AWS resources. This covers both clouds, which share the delete path.

### Deleting an environment

`delete-environment-aws.yml` refuses while apps are still deployed, names them, and tells the developer to delete them first. There's no force option for an environment: a force delete there would skip every app's cleanup at once. When an environment delete fails because of a failed recipe deployment, the message names the deployment and says that a successful redeploy of the failed resource clears it.

After the Radius environment is gone, the canvas takes the lock on the deploy identity and removes what the environment added:

- **Trust subjects:** the ones listed in `AWS_TRUST_SUBJECTS`. Trust statements Radius didn't add stay as they are. If removing the subjects leaves no statements, the canvas writes a single deny statement, because IAM rejects an empty trust policy. If the variable isn't a JSON list of subjects, delete stops before changing anything and asks the developer to restore it, rather than guess which trust to remove.
- **The environment's policy.**
- **The permissions boundary**, when this repository created it. IAM refuses to delete a boundary an app role still uses, and then the canvas warns, names the role, and gives the command to delete the app.
- **The app-roles policy**, when no other environment policy of the repository is left on the role. If the canvas can't list the role's policies, it keeps the app-roles policy and warns.
- **The access entry**, by the rules in the table below.

It keeps the deploy identity and the GitHub identity provider, because other environments or services may use them.

| Deploy identity         | Access entry on delete                                                                                                                                          | Why                                                                                                                               |
|-------------------------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------|-----------------------------------------------------------------------------------------------------------------------------------|
| Created by Radius       | Removed when no remaining environment in the repository uses that cluster and the trust policy names no other repository. Only an entry setup tagged is removed | The picker refuses this role for other repositories, and the repository's GitHub environments say which clusters are still in use |
| Picked by the developer | Always kept                                                                                                                                                     | Another repository may use the same role on the same cluster, and Radius can't see that repository's environments                 |

**Finishing a stopped delete.** After the delete workflow removes the Radius environment, the canvas sets the GitHub environment variable `RADIUS_ENVIRONMENT_DELETED` before it removes any AWS access. If the delete stops, a later delete from any session or machine skips the workflow it already ran when the variable is set and the environment's policy is already gone. A set variable with the policy still on the role means the environment may have been set up again, so the workflow runs again. It checks both again under the deploy identity lock, because setup may run in between. If it can't rule that out, the workflow runs again first, with its check for deployed apps. If the variable can't be read, the delete stops.

**Retrying after setup reused the name.** The environment's state package is found by name. If setup created a new environment with the same name before a Retry of the delete reaches the state package, the Retry keeps the package, which the new environment now uses, and warns.

The completion message names what was removed and what was kept, and where to find the final database snapshots. Once the last environment is gone, the trust policy accepts none of the subjects setup added for an environment, so no workflow in its GitHub environments can assume the deploy identity or use a kept access entry. Subjects setup added that don't name one environment stay, and the completion message names them. Trust a platform team added to a picked role also stays.

### Repositories set up before AWS

Turning on AWS adds AWS workflows and an AWS job to the shared dispatchers. Many repositories already have the Azure-only workflows, and some can't take new ones without a pull request, because their default branch is protected. Application delete can also run from a fixed release of the delete workflows made before AWS. These repositories keep working:

- **An Azure environment** deploys and deletes with the Azure-only workflows. The canvas doesn't require the AWS ones, and doesn't commit anything.
- **An AWS environment** needs the current `run-rad-commands-aws.yml` and `delete-aws.yml` on the default branch and the working branch, because older ones try to manage EKS access the deploy identity no longer has. The canvas updates them before it runs the workflow, and reads them back. If they still don't match, for example on a protected branch, it stops and asks for them to be committed through a pull request.
- **AWS deploys, and environment deletes for either cloud,** tell the dispatcher which cloud the environment was set up for. Azure deploys don't, so older canvases keep working. If the GitHub environment changed clouds after the delete started, or has both Azure and AWS settings, the dispatcher fails instead of skipping a job and reporting success.
- **A repository-level `AZURE_CLIENT_ID`.** The dispatchers pick Azure when they see `AZURE_CLIENT_ID`, and a repository variable is visible in every GitHub environment. So an AWS deploy or environment delete stops with `AZURE_CLIENT_ID_SET` and asks the developer to move `AZURE_CLIENT_ID` onto each Azure GitHub environment, where the canvas sets it.
- **Committing workflows:** the canvas commits the provider workflows before the dispatcher, so a failed commit never leaves a dispatcher that points at a missing workflow.

### Hidden until it ships

The changes land in small pull requests, with AWS hidden from users until a final change turns it on.

- The provider list keeps "AWS (coming soon)", and **Create Env** stays disabled on AWS profiles.
- The server refuses to create or delete an AWS environment, and **Repair** runs no AWS command.
- The AWS workflows aren't committed to any repository.
- A developer-only switch, the `RADIUS_CANVAS_AWS=1` environment variable read when the extension starts, lifts all three, so the team can test against real AWS.
- Hidden changes carry no release notes. The change that turns AWS on announces it. AWS launches on Radius `edge`, as described under [Deploying](#deploying).

## Failure handling

Two rules run through every case. Checks run before the writes they protect, and the checks that don't need the role run before the lock, the first write to AWS. A read that fails never leads to a write, so setup never replaces something it couldn't see.

The checks and their messages are in each section above: the CLI and account checks, cluster and subnet rules, role ownership, refused subjects, the picker, the deploy identity lock, the Pod Identity add-on, **Repair**, token retries, the checks before a deploy, and resources that fail at deploy. The cases below appear only here.

**Stopped before anything changes in AWS.**

- If discovery is denied or finds nothing, each list says whether the account has none, has none that can be used, or the signed-in identity can't read them. The namespace still accepts a typed name.
- If the GitHub environment is already set up for Azure, setup asks for another environment name.
- If the lock can't be created because the signed-in identity lacks `iam:CreatePolicy`, setup names the missing permission.
- If the lock is held, setup waits, shows who holds it and since when, and offers **Remove lock** as described above.
- If the Pod Identity Agent add-on can't be read, setup quotes AWS's error, and on access denied asks for `eks:DescribeAddon`.

**Stopped part way.** The **Setup didn't finish** card lists what was created, and offers **Roll back** and **Retry**.

- If the GitHub identity provider can't be created, setup shows the `aws iam create-open-id-connect-provider` command for an IAM administrator.
- If role creation is denied, setup suggests picking an existing role or asking for `iam:CreateRole`.
- If the signed-in identity can't change a picked role, setup names the change that was denied, and leaves the role as it was.
- If the boundary can't be created, setup names the five IAM actions it needs: `GetPolicy`, `CreatePolicy`, `TagPolicy`, `GetPolicyVersion`, and `DeletePolicy`.
- If the GitHub write fails after the AWS steps succeeded, it's reported as a failure of the **Configure environment** stage. Retry continues from there.

**Found after setup.**

- If verify fails, the canvas names the failed check and its coded error, and links to the run. A cluster reachable only from a private network fails here.
- If a deploy fails its checks, nothing has started or changed. The canvas shows the coded error and the fix.

**At delete.**

- If the trust policy can't be read, the canvas stops without writing, and tells the developer to remove the subjects by hand.
- If removing the subjects or a policy fails, the canvas says which one is left, and **Retry** removes what's still there.
- If the deploy identity is already gone, it's reported as already gone, and the delete continues.

## Security

- **No stored cloud credentials.** Deploys use GitHub's OIDC token, apps use Pod Identity's short-lived credentials, and the profile holds only IDs. The only secrets in the GitHub environment are the app's secure parameters.
- **Scoped trust.** Each default subject names one repository and one GitHub environment, so a workflow in another repository, or outside a GitHub environment, can't assume the deploy identity. Setup refuses custom subjects that don't name the repository. A custom subject that names the repository but not the environment lets every workflow in the repository sign in, the same as that customization does on Azure.
- **Ownership survives renames.** Roles, policies, and boundaries are tied to the repository ID, so a new repository at an old name can't take over another repository's role.
- **Shared reach.** One deploy identity per repository means a workflow running in `dev` also has `prod`'s permissions and cluster access. Azure works the same way, because all environments share one app registration. Teams that need separation use separate AWS accounts, which get separate deploy identities.
- **App roles can't escape the boundary.** The deploy identity can create roles only under the repository's path and only with one of its boundaries, can pass them only to Pod Identity, and can't change or remove a boundary. The containers recipe sets each role's trust to Pod Identity, but IAM doesn't require it, so a role's trust is only as narrow as the recipe makes it. The boundary denies changes to account-wide security settings.
- **Pod Identity doesn't block the node's role.** Unless the nodes require IMDSv2 with a hop limit of 1, a pod can still reach the node's instance role through the instance metadata service. The `aws-eks` pack's README tells cluster owners to set this.
- **The fingerprint key is kept like state.** It's stored in the same private GHCR package as the environment's Radius state, and deleted with the environment.
- **The lock is not access control.** It only orders Radius's own changes to the deploy identity. Anyone who can change the role in IAM can still change its trust policy.

## Test plan

- **Unit tests**
  - Role, policy, and boundary names, including the hash for long names and case.
  - Adding and removing subjects, keeping statements Radius didn't add, refusing subjects that don't name the repository, and the deny-only trust policy.
  - One ID-based subject, both forms, and custom subjects, and delete removing exactly the recorded subjects.
  - The environment's policy, the app-roles policy, and the boundary: the region condition, the service-linked role list, the actions left out, and the denies.
  - Subnet rules, cluster usability, and the cluster name rule.
  - Console links for each type, including GovCloud and China regions.
- **Server tests**, with a fake `aws` runner
  - Each case under [Failure handling](#failure-handling), and that no write happens before the checks pass.
  - Setup, rollback, **Repair**, and delete stopped at every AWS call, then retried or rolled back.
  - The deploy identity lock, including a setup that pauses, has its lock removed and taken by another setup, then resumes: it stops without writing, and the new holder's lock stays.
  - The GitHub account lease given up during the lock wait and taken back after.
  - The access entry, boundary, and app-roles policy rules at environment delete, for a Radius-created and a picked deploy identity.
- **Browser tests**: the deploy identity section, the role picker, cluster and subnet rules, and that AWS stays hidden with the switch off.
- **Workflow tests**: the checks before a deploy with real scripts and faked AWS, the token refresher, the fingerprint key, the delete guard in `delete-environment-aws.yml`, and the Azure-only workflow sets.
- **Cloud end-to-end tests**: AWS runs in the daily Cloud E2E job, as described in [AWS in the Cloud E2E tests](./2026-11-aws-cloud-e2e.md). At launch:
  - The nightly deploys every recipe in the pack, and checks that a pod can connect to each service.
  - A failed deploy shows the failed resource in the graph, and the fixed app redeploys and deletes without force.
  - The S3 case, a delete blocked by a bucket with objects, runs only when started by hand, because Radius retries that delete for about 41 minutes.
  - Each stage's time limit is its named waits plus a reserve, each at least 1.4 times its longest measured time. The S3 case's blocked delete is the one exception: it gets less, to finish inside the 59 minutes a refreshed token lasts.
  - The Azure journey runs with the AWS switch on.
  - AWS on the Copilot app host comes after launch. That host runs only Azure.

## Known gaps at launch

- **The DocumentDB CA bundle.** For an app that uses MongoDB on AWS, Complete passes the public Amazon RDS CA bundle as a `@secure()` parameter with no default. The deploy fills it with a random value, so the app fails TLS verification and restarts, while the canvas reports the deploy as successful. The fix is still being worked out.
- **The connection check only opens a TCP connection.** Cloud E2E's check for databases proves the network path, not TLS, credentials, or the database protocol. A problem like the CA bundle passes it.

## Open questions

- **IAM's eventual consistency.** The lock's ID check and the write after it are separate calls, and so are listing the role's policies and removing the app-roles policy. A run can act on a read that's already out of date, for example removing the app-roles policy right after another environment's setup added its policy. Every known case fails closed: the next deploy fails with access denied, and setup again fixes it. Is that enough, or does the lock need a strongly consistent store?
- **More environments than a role holds.** A deploy identity holds about 14 environments, and Azure's app registration has a similar limit. Should Radius split environments across roles, or is the limit acceptable for both clouds?
- **Clusters reachable only from a private network.** Verify fails for them on GitHub's hosted runners, and the developer can skip that check for a self-hosted runner. Should setup ask which runner the environment uses?

## Alternatives considered

### One deploy identity per environment

Create a new IAM role for each environment, so each has its own trust policy and permissions.

|                                                  | One per environment                                | One per repository (this design)                                   |
|--------------------------------------------------|----------------------------------------------------|--------------------------------------------------------------------|
| Roles in the example                             | `radius-deploy-contoso-storefront-dev` and `-prod` | `radius-deploy-contoso-storefront`                                 |
| Two setups at once                               | No conflict                                        | A lock on the deploy identity                                      |
| Size limits                                      | Per role                                           | Shared: about 14 environments per role, 12 for an older repository |
| Rights the developer needs for a new environment | `iam:CreateRole` every time                        | `iam:CreateRole` once                                              |
| A role from the platform team                    | One per environment to request                     | One for the repository                                             |
| Matches Azure                                    | No                                                 | Yes, one app registration per repository                           |

One role per environment avoids the lock and the shared limits. But every new environment needs rights to create IAM roles, which many developers don't have, and a platform team that hands out roles would have to create one per environment. The functional spec chose one per repository to match Azure, and the lock and the policy names make sharing safe.

### How apps get AWS credentials

|                       | EKS Pod Identity (this design)                  | IAM roles for service accounts (IRSA)                                    | Access keys the recipe returns          |
|-----------------------|-------------------------------------------------|--------------------------------------------------------------------------|-----------------------------------------|
| Stored secret         | None                                            | None                                                                     | A long-lived key in a Kubernetes secret |
| Cluster setup         | The Pod Identity Agent add-on, once per cluster | An IAM OIDC provider per cluster                                         | None                                    |
| Role trust            | The Pod Identity service                        | Each cluster's OIDC issuer, so the trust policy grows with every cluster | Not a role                              |
| Deploy identity needs | Create roles under a path with a boundary       | The same                                                                 | Create IAM users and access keys        |

Access keys never expire, copies end up in recipe state, a Kubernetes secret, and the app, and the deploy identity would need rights to create IAM users. IRSA works, but each cluster needs its own IAM OIDC provider, and each role's trust policy grows with every cluster. Pod Identity is AWS's recommended way, and the only cluster requirement is an add-on that EKS Auto Mode already includes.

### Other alternatives

- **One shared policy per deploy identity for the statements every environment repeats:** the inline policies would hold more environments, but the trust policy would still stop a deploy identity at about 20, or 12 for an older repository. It also adds one more object that setup, rollback, and delete have to manage, and that every environment depends on.
- **One managed policy per environment:** managed policy names are unique across the account, so two repositories with a `dev` environment would need longer names. A role also holds at most 20 managed policies, and `PowerUserAccess` would use one.
- **Owning roles and policies by repository name:** a rename would orphan them, and a new repository created at the old name would take them over. The repository ID stays with the repository.
- **Rebuilding the trust subjects at delete instead of recording them:** after a rename, delete would build the new name and leave the old name-based subject in the trust policy. Recording them costs one GitHub variable.
- **Taking over a stale lock automatically after a timeout:** a setup that only paused, for example on a sleeping laptop, could resume and overwrite the new holder's changes. A person confirming the holder stopped is slower but safe.
- **Selecting every private subnet:** ElastiCache Serverless's VPC endpoint takes one subnet per zone, so a VPC with two private subnets in one zone failed the Redis recipe. One per zone works for every recipe in the pack.
- **Falling back to the runner's temporary cluster when AWS settings are missing:** the deploy looks like it worked, and the app disappears when the run ends. Failing with the missing setting is clearer.
- **A new fingerprint key on every deploy:** Radius would resend every write-only value, which Amazon MQ rejects. Keeping the key in the state package costs one more item there, protected the same way as the state.
- **Force delete for environments:** it would skip cleanup for every app at once, with no list of what's left. Deleting the apps first keeps each force delete to one app and its named deployments.
- **Blocking deploys of types the pack doesn't have:** it would also block types the repository's own custom recipes supply. The resource fails at deploy with Radius's error instead, and the rest of the app deploys.
- **Requiring the AWS workflows in every repository once AWS is on:** Azure repositories with protected branches would stop deploying until someone merged new workflows. Requiring them only for AWS environments keeps those repositories working.
- **Keeping the AWS recipes in ai-extensions and publishing them to each user's registry at deploy:** this needs a registry secret copied into the control plane, and a hard-coded recipe list for the planned graph. One versioned pack in `resource-types-contrib` is how the other packs work.
