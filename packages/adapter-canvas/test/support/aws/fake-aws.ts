import type { AwsCommandResult } from "../../../src/server/services/aws-cli-session.js";
import { FakeRds, RDS_WRITES } from "./fake-rds.js";
import {
  FakeElastiCache,
  FakeMq,
  FakeOpenSearch,
  FakeS3,
  SERVICE_WRITES
} from "./fake-recipe-services.js";
import { evaluateIam } from "./iam-policy-evaluator.js";

// A stateful stand-in for the AWS CLI. It keeps the IAM, STS, and EKS state
// Radius reads and writes, and answers each `aws <args>` the way the CLI v2
// does: JSON on stdout, the service's error on stderr with exit code 254.
// Unlike scripted answers, a write changes what later reads see, so a test can
// stop a run anywhere and compare what AWS holds with what Radius saved.

// IAM roles and managed policies follow the IAM API reference:
// - A role's ARN carries its path, `role/<path><name>`, and role names are
//   unique in the account, ignoring case, whatever the path. CreateRole's
//   path defaults to `/`; a boundary that isn't a managed policy is refused.
//   https://docs.aws.amazon.com/IAM/latest/APIReference/API_CreateRole.html
// - DeleteRole refuses a role that still has inline or attached policies
//   (DeleteConflict). Its permissions boundary doesn't block it.
//   https://docs.aws.amazon.com/IAM/latest/APIReference/API_DeleteRole.html
// - ListRoles filters by path prefix and leaves out PermissionsBoundary and
//   Tags; ListRoleTags returns the tags.
//   https://docs.aws.amazon.com/IAM/latest/APIReference/API_ListRoles.html
// - DeletePolicy refuses a policy that is attached to a role, or has versions
//   besides the default (DeleteConflict). It also refuses one a role uses as
//   its permissions boundary: GetPolicy counts those uses in
//   PermissionsBoundaryUsageCount, and the product's environment removal
//   relies on the refusal to keep a boundary an app role still uses.
//   https://docs.aws.amazon.com/IAM/latest/APIReference/API_DeletePolicy.html
//   https://docs.aws.amazon.com/IAM/latest/APIReference/API_Policy.html
// - ListPolicies filters by scope and path prefix and leaves out Description
//   and Tags.
//   https://docs.aws.amazon.com/IAM/latest/APIReference/API_ListPolicies.html
// - IAM is eventually consistent: a role just deleted can still be read. How
//   long isn't documented, so a role deleted through the CLI stays in
//   ListRoles and ListRoleTags for `lingeringReads` ListRoles reads. GetRole
//   and every write already see it gone.
//   https://docs.aws.amazon.com/IAM/latest/UserGuide/troubleshoot_general.html#troubleshoot_general_eventual-consistency
export interface FakeIamRole {
  RoleName: string;
  RoleId: string;
  Arn: string;
  Path: string;
  CreateDate: string;
  Description: string;
  Tags: Array<{ Key: string; Value: string }>;
  AssumeRolePolicyDocument: unknown;
  // The ARN of the role's permissions boundary, or "" for none.
  boundary: string;
  inline: Map<string, unknown>;
  attached: string[];
}

export interface FakeManagedPolicy {
  PolicyName: string;
  PolicyId: string;
  Arn: string;
  Path: string;
  CreateDate: string;
  Description: string;
  Tags: Array<{ Key: string; Value: string }>;
  document: unknown;
  // Versions besides the default, which DeletePolicy refuses to delete.
  extraVersions: number;
}

// An EKS Pod Identity association, as the containers Recipe makes one
// through Cloud Control. ListPodIdentityAssociations leaves out roleArn and
// tags; DescribePodIdentityAssociation and DeletePodIdentityAssociation
// return them, and both answer ResourceNotFoundException for an unknown ID.
// https://docs.aws.amazon.com/eks/latest/APIReference/API_ListPodIdentityAssociations.html
// https://docs.aws.amazon.com/eks/latest/APIReference/API_PodIdentityAssociationSummary.html
// https://docs.aws.amazon.com/eks/latest/APIReference/API_DeletePodIdentityAssociation.html
// Whether a deleted association is still listed for a while isn't
// documented, so one deleted through the CLI stays in the list and its
// describe for `lingeringReads` list reads. Deleting it again is refused.
export interface FakePodIdentityAssociation {
  associationId: string;
  associationArn: string;
  namespace: string;
  serviceAccount: string;
  roleArn: string;
  tags: Record<string, string>;
  createdAt: string;
}

// Not stated by EKS, so taken pessimistically: a new access entry shows in
// DescribeAccessEntry a read after it was created, and a deleted one still
// shows for a read after it was deleted. Until it is gone, creating it again
// is refused as in use.
// https://docs.aws.amazon.com/eks/latest/APIReference/API_DescribeAccessEntry.html
export interface FakeAccessEntry {
  principalArn: string;
  createdAt: string;
  type: string;
  tags: Record<string, string>;
  policies: string[];
  // DescribeAccessEntry reads left before a new entry shows.
  hiddenReads: number;
}

// DescribeCluster returns the control plane's Kubernetes `version`, the
// cluster security group EKS creates (`resourcesVpcConfig.
// clusterSecurityGroupId`), whether the API endpoint is public
// (`endpointPublicAccess`), and `upgradePolicy.supportType`, STANDARD or
// EXTENDED. ListNodegroups answers ResourceNotFoundException for an unknown
// cluster. DescribeAddon answers ResourceNotFoundException for an add-on the
// cluster doesn't have; `podIdentityAgent` null models that.
// https://docs.aws.amazon.com/eks/latest/APIReference/API_DescribeCluster.html
// https://docs.aws.amazon.com/eks/latest/APIReference/API_ListNodegroups.html
// https://docs.aws.amazon.com/eks/latest/APIReference/API_DescribeAddon.html
export interface FakeEksCluster {
  name: string;
  region: string;
  status: string;
  authenticationMode: string;
  vpcId: string;
  version: string;
  endpointPublicAccess: boolean;
  clusterSecurityGroupId: string;
  supportType: string;
  // The eks-pod-identity-agent add-on's status, or null when it is missing.
  podIdentityAgent: string | null;
  // The metrics-server add-on's status. The one-time setup removes it, so
  // null by default.
  metricsServer: string | null;
  entries: Map<string, FakeAccessEntry>;
  // Deleted entries, with the DescribeAccessEntry reads left before they go.
  deletedEntries: Map<string, { entry: FakeAccessEntry; reads: number }>;
  nodegroups: Map<string, FakeNodegroup>;
  podIdentity: Map<string, FakePodIdentityAssociation>;
  // Deleted associations still listed, with the list reads left for each.
  lingering: Map<
    string,
    { association: FakePodIdentityAssociation; reads: number }
  >;
}

// A managed node group. UpdateNodegroupConfig refuses a group that is not
// ACTIVE (ResourceInUseException) and a scaling config outside
// 0 <= min <= desired <= max with max >= 1 (InvalidParameterException).
// https://docs.aws.amazon.com/eks/latest/APIReference/API_UpdateNodegroupConfig.html
// https://docs.aws.amazon.com/eks/latest/APIReference/API_NodegroupScalingConfig.html
// DescribeNodegroup also returns its Kubernetes `version`, AMI
// `releaseVersion`, `labels`, `taints`, and `launchTemplate` (id and
// version) when it was created with one.
// https://docs.aws.amazon.com/eks/latest/APIReference/API_Nodegroup.html
// UpdateNodegroupVersion moves a group to the cluster's version when no
// `version` is given, can't move a group back to an earlier version or past
// the cluster's version (InvalidParameterException), and, like
// UpdateNodegroupConfig, refuses a group that is not ACTIVE
// (ResourceInUseException).
// https://docs.aws.amazon.com/eks/latest/APIReference/API_UpdateNodegroupVersion.html
// Both return an update to follow with DescribeUpdate, whose status is
// InProgress, Failed, Cancelled, or Successful.
// https://docs.aws.amazon.com/eks/latest/APIReference/API_DescribeUpdate.html
// https://docs.aws.amazon.com/eks/latest/APIReference/API_Update.html
// How DescribeNodegroup looks during an update isn't documented, so the
// fake takes the slow side: the first read after an update still shows the
// group ACTIVE at its old values, later reads show UPDATING, and the new
// version and sizes appear only when the update ends `nodegroupUpdateMs`
// later. Until then the group refuses another update.
export interface FakeNodegroupUpdate {
  readonly id: string;
  readonly type: string;
  status: string;
  readonly doneAt: number;
  // Whether the next DescribeNodegroup still shows the group as it was.
  staleRead: boolean;
  readonly next: Partial<
    Pick<
      FakeNodegroup,
      "version" | "releaseVersion" | "minSize" | "maxSize" | "desiredSize"
    >
  >;
  readonly errors: Array<{ errorCode: string; errorMessage: string }>;
}

export interface FakeNodegroup {
  name: string;
  status: string;
  minSize: number;
  maxSize: number;
  desiredSize: number;
  // Describe reads left before a group set UPDATING by a test is ACTIVE
  // again. An update through the CLI uses `update` instead.
  updatingReads: number;
  // The update in progress, if any.
  update: FakeNodegroupUpdate | null;
  version: string;
  releaseVersion: string;
  labels: Record<string, string>;
  taints: Array<{ key: string; value: string; effect: string }>;
  launchTemplate: { id: string; version: string } | null;
}

// An EC2 launch template version, as DescribeLaunchTemplateVersions returns
// it for `--launch-template-id` and `--versions`. An unknown template is
// InvalidLaunchTemplateId.NotFound and an unknown version
// InvalidLaunchTemplateId.VersionNotFound.
// https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DescribeLaunchTemplateVersions.html
// https://docs.aws.amazon.com/AWSEC2/latest/APIReference/errors-overview.html
export interface FakeLaunchTemplateVersion {
  SecurityGroupIds?: string[];
  NetworkInterfaces?: Array<{ Groups?: string[] }>;
}

// What a test compares: everything that exists, in a stable order.
export interface FakeAwsSnapshot {
  roles: Array<{
    RoleName: string;
    RoleId: string;
    Tags: Array<{ Key: string; Value: string }>;
    trust: unknown;
    inline: string[];
    attached: string[];
  }>;
  policies: Array<{ Arn: string; PolicyId: string; Description: string }>;
  oidcProviders: string[];
  entries: Array<{
    cluster: string;
    principalArn: string;
    tags: Record<string, string>;
    policies: string[];
  }>;
}

const GITHUB_PROVIDER_HOST = "token.actions.githubusercontent.com";

// The AWS CLI's own words for each refusal Radius reads.
function serviceError(
  code: string,
  operation: string,
  message: string
): AwsCommandResult {
  return {
    code: 254,
    stdout: "",
    stderr: `\nAn error occurred (${code}) when calling the ${operation} operation: ${message}\n`
  };
}

// The API operation a CLI command calls: `eks update-nodegroup-config` is
// UpdateNodegroupConfig, as the CLI names it in an error.
export function awsOperation(command: string): string {
  return (command.split(" ")[1] ?? "")
    .split("-")
    .map((word) =>
      word === "db" ? "DB" : word.charAt(0).toUpperCase() + word.slice(1)
    )
    .join("");
}

function ok(value?: unknown): AwsCommandResult {
  return {
    code: 0,
    stdout: value === undefined ? "" : `${JSON.stringify(value, null, 4)}\n`,
    stderr: ""
  };
}

// Each list read moves every lingering delete one step closer to gone, and
// returns what is still listed.
function advanceLingering<T extends { reads: number }>(
  lingering: Map<string, T>
): T[] {
  for (const [key, item] of lingering) {
    if (item.reads <= 0) lingering.delete(key);
    else item.reads -= 1;
  }
  return [...lingering.values()];
}

// The value after `--flag`, or "" when the flag is absent.
function flag(args: readonly string[], name: string): string {
  const index = args.indexOf(name);
  return index >= 0 ? (args[index + 1] ?? "") : "";
}

// Every value after `--flag` up to the next flag, as `--tags` takes them.
function flagValues(args: readonly string[], name: string): string[] {
  const index = args.indexOf(name);
  if (index < 0) return [];
  const values: string[] = [];
  for (const value of args.slice(index + 1)) {
    if (value.startsWith("--")) break;
    values.push(value);
  }
  return values;
}

// The commands that change IAM or EKS, named here rather than borrowed from
// production, so a test of "no write after a stop" does not share the code's
// own idea of a write.
const WRITES: ReadonlySet<string> = new Set([
  "iam create-policy",
  "iam delete-policy",
  "iam create-role",
  "iam update-assume-role-policy",
  "iam delete-role",
  "iam put-role-policy",
  "iam delete-role-policy",
  "iam create-open-id-connect-provider",
  "eks create-access-entry",
  "eks delete-access-entry",
  "eks associate-access-policy",
  "eks update-nodegroup-config",
  "eks update-nodegroup-version",
  "eks delete-pod-identity-association",
  ...RDS_WRITES,
  ...SERVICE_WRITES
]);

// `--tags Key=k,Value=v ...`, as create-role and create-policy take them.
function parseTags(
  args: readonly string[]
): Array<{ Key: string; Value: string }> {
  return flagValues(args, "--tags").map((pair) => {
    const match = /^Key=([^,]*),Value=(.*)$/.exec(pair);
    if (!match) throw new Error(`fake aws: unreadable tag ${pair}`);
    return { Key: match[1] ?? "", Value: match[2] ?? "" };
  });
}

export function awsCommand(args: readonly string[]): string {
  return args[0] === "--version" ? "--version" : args.slice(0, 2).join(" ");
}

export function isFakeAwsWrite(args: readonly string[]): boolean {
  return WRITES.has(awsCommand(args));
}

export interface FakeAwsOptions {
  accountId?: string;
  // Milliseconds since the epoch, read for every creation time.
  now?: () => number;
}

export class FakeAws {
  readonly accountId: string;
  readonly roles = new Map<string, FakeIamRole>();
  readonly policies = new Map<string, FakeManagedPolicy>();
  readonly oidcProviders = new Map<string, { clientIds: string[] }>();
  readonly clusters = new Map<string, FakeEksCluster>();
  readonly launchTemplates = new Map<
    string,
    Map<string, FakeLaunchTemplateVersion>
  >();
  readonly rds: FakeRds;
  readonly elasticache: FakeElastiCache;
  readonly opensearch: FakeOpenSearch;
  readonly mq: FakeMq;
  readonly s3: FakeS3;
  // Set to make every call fail the way an expired sign-in does.
  sessionExpired = false;
  // How many DescribeAccessEntry reads a created or deleted entry lags. The
  // Cloud E2E journey and cleanup worlds turn it on. The product's setup
  // tests keep it off: its rollback reads a lagging entry as absent and
  // leaves it, which this fake doesn't yet hold the product to.
  accessEntryLagReads = 0;
  // How many list reads a deleted role or association is still listed for.
  lingeringReads = 2;
  // Deleted roles still listed, with the ListRoles reads left for each.
  private readonly lingeringRoles = new Map<
    string,
    { role: FakeIamRole; reads: number }
  >();
  // IAM is eventually consistent, and how long a delete takes to reach
  // other calls isn't documented. Set this to model the slow side: for that
  // long after a delete, a role still counts an inline policy just deleted
  // (DeleteRole is refused), and a policy still counts a role just deleted
  // that used it as its boundary (DeletePolicy is refused, and GetPolicy
  // counts it). The cleanup and journey scenarios set it; the product's
  // setup tests don't yet.
  // https://docs.aws.amazon.com/IAM/latest/UserGuide/troubleshoot_general.html#troubleshoot_general_eventual-consistency
  iamSettleMs = 0;
  private readonly settlingInline = new Map<string, number>();
  private readonly settlingBoundaryUse: Array<{ arn: string; until: number }> =
    [];
  // How long a node group update takes.
  nodegroupUpdateMs = 90_000;
  // Set to make the next node group update end Failed with this error.
  nodegroupUpdateFailure: { errorCode: string; errorMessage: string } | null =
    null;
  private readonly nodegroupUpdates = new Map<
    string,
    {
      cluster: FakeEksCluster;
      group: FakeNodegroup;
      update: FakeNodegroupUpdate;
    }
  >();
  // Commands refused once each, as AWS refuses a call it throttles.
  private readonly refusals = new Map<string, string>();
  private readonly now: () => number;
  private ids = 0;

  constructor(options: FakeAwsOptions = {}) {
    this.accountId = options.accountId ?? "123456789012";
    let tick = Date.parse("2026-11-01T00:00:00Z");
    // Each creation is a second after the last, so ages always order.
    this.now = options.now ?? (() => (tick += 1000));
    this.rds = new FakeRds(this.accountId, () => this.time());
    this.elasticache = new FakeElastiCache(this.accountId);
    this.opensearch = new FakeOpenSearch(this.accountId);
    this.mq = new FakeMq(this.accountId);
    this.s3 = new FakeS3(this.accountId);
  }

  addCluster(
    name: string,
    region: string,
    authenticationMode = "API_AND_CONFIG_MAP",
    vpcId = `vpc-${name}`
  ): FakeEksCluster {
    const cluster: FakeEksCluster = {
      name,
      region,
      status: "ACTIVE",
      authenticationMode,
      vpcId,
      version: "1.33",
      endpointPublicAccess: true,
      clusterSecurityGroupId: `sg-cluster-${name}`,
      supportType: "STANDARD",
      podIdentityAgent: "ACTIVE",
      metricsServer: null,
      entries: new Map(),
      deletedEntries: new Map(),
      nodegroups: new Map(),
      podIdentity: new Map(),
      lingering: new Map()
    };
    this.clusters.set(`${region}:${name}`, cluster);
    return cluster;
  }

  addNodegroup(
    region: string,
    cluster: string,
    name: string,
    scaling: { minSize: number; maxSize: number; desiredSize: number },
    status = "ACTIVE"
  ): FakeNodegroup {
    const target = this.clusters.get(`${region}:${cluster}`);
    if (!target) throw new Error(`fake aws: no cluster ${region}:${cluster}`);
    const group: FakeNodegroup = {
      name,
      status,
      ...scaling,
      updatingReads: 1,
      update: null,
      version: target.version,
      releaseVersion: `${target.version}.0-20261101`,
      labels: {},
      taints: [],
      launchTemplate: null
    };
    target.nodegroups.set(name, group);
    return group;
  }

  // Versions by number. `$Default` is version 1 and `$Latest` the highest.
  addLaunchTemplate(
    region: string,
    id: string,
    versions: Record<string, FakeLaunchTemplateVersion>
  ): void {
    this.launchTemplates.set(
      `${region}:${id}`,
      new Map(Object.entries(versions))
    );
  }

  addGitHubProvider(): void {
    this.oidcProviders.set(this.providerArn(), {
      clientIds: ["sts.amazonaws.com"]
    });
  }

  // A role that exists before the test starts, such as one another setup made
  // or an app role the containers Recipe made through Cloud Control.
  addRole(input: {
    name: string;
    trust: unknown;
    path?: string;
    boundary?: string;
    tags?: Array<{ Key: string; Value: string }>;
    inline?: Record<string, unknown>;
    attached?: string[];
  }): FakeIamRole {
    const path = input.path ?? "/";
    const role: FakeIamRole = {
      RoleName: input.name,
      RoleId: this.nextId("AROA"),
      Arn: this.roleArn(input.name, path),
      Path: path,
      CreateDate: this.time(),
      Description: "",
      Tags: [...(input.tags ?? [])],
      AssumeRolePolicyDocument: input.trust,
      boundary: input.boundary ?? "",
      inline: new Map(Object.entries(input.inline ?? {})),
      attached: [...(input.attached ?? [])]
    };
    this.roles.set(input.name.toLowerCase(), role);
    return role;
  }

  // A managed policy that exists before the test starts, such as another
  // environment's permissions boundary.
  addManagedPolicy(input: {
    path: string;
    name: string;
    document: unknown;
    tags?: Array<{ Key: string; Value: string }>;
    extraVersions?: number;
  }): FakeManagedPolicy {
    const policy: FakeManagedPolicy = {
      PolicyName: input.name,
      PolicyId: this.nextId("ANPA"),
      Arn: `arn:aws:iam::${this.accountId}:policy${input.path}${input.name}`,
      Path: input.path,
      CreateDate: this.time(),
      Description: "",
      Tags: [...(input.tags ?? [])],
      document: input.document,
      extraVersions: input.extraVersions ?? 0
    };
    this.policies.set(policy.Arn, policy);
    return policy;
  }

  // An association the containers Recipe made through Cloud Control. EKS
  // allows one per service account in a namespace of a cluster.
  // https://docs.aws.amazon.com/eks/latest/APIReference/API_CreatePodIdentityAssociation.html
  addPodIdentityAssociation(
    region: string,
    cluster: string,
    input: {
      namespace: string;
      serviceAccount: string;
      roleArn: string;
      tags?: Record<string, string>;
    }
  ): FakePodIdentityAssociation {
    const target = this.clusters.get(`${region}:${cluster}`);
    if (!target) throw new Error(`fake aws: no cluster ${region}:${cluster}`);
    const taken = [...target.podIdentity.values()].some(
      (item) =>
        item.namespace === input.namespace &&
        item.serviceAccount === input.serviceAccount
    );
    if (taken)
      throw new Error(
        `fake aws: ${input.namespace}/${input.serviceAccount} already has an association`
      );
    this.ids += 1;
    const associationId = `a-${String(this.ids).padStart(17, "0")}`;
    const association: FakePodIdentityAssociation = {
      associationId,
      associationArn: `arn:aws:eks:${region}:${this.accountId}:podidentityassociation/${cluster}/${associationId}`,
      namespace: input.namespace,
      serviceAccount: input.serviceAccount,
      roleArn: input.roleArn,
      tags: { ...(input.tags ?? {}) },
      createdAt: this.time()
    };
    target.podIdentity.set(associationId, association);
    return association;
  }

  addAccessEntry(
    region: string,
    cluster: string,
    principalArn: string,
    tags: Record<string, string> = {},
    policies: string[] = []
  ): void {
    const target = this.clusters.get(`${region}:${cluster}`);
    if (!target) throw new Error(`fake aws: no cluster ${region}:${cluster}`);
    target.entries.set(principalArn, {
      principalArn,
      createdAt: this.time(),
      type: "STANDARD",
      tags: { ...tags },
      policies: [...policies],
      hiddenReads: 0
    });
  }

  /** Refuse the next `command` once with `code`, changing nothing. */
  refuseOnce(command: string, code: string): void {
    this.refusals.set(command, code);
  }

  roleArn(name: string, path = "/"): string {
    return `arn:aws:iam::${this.accountId}:role${path}${name}`;
  }

  providerArn(): string {
    return `arn:aws:iam::${this.accountId}:oidc-provider/${GITHUB_PROVIDER_HOST}`;
  }

  role(name: string): FakeIamRole | undefined {
    return this.roles.get(name.toLowerCase());
  }

  /** Finish every slow delete, as AWS has a day later. */
  settle(): void {
    this.lingeringRoles.clear();
    for (const cluster of this.clusters.values()) cluster.lingering.clear();
    this.rds.settle();
    this.elasticache.settle();
    this.opensearch.settle();
    this.mq.settle();
    this.s3.settle();
  }

  // The lock policies that exist, as Radius names them.
  locks(): FakeManagedPolicy[] {
    return [...this.policies.values()].filter((policy) =>
      policy.PolicyName.startsWith("radius-lock-")
    );
  }

  snapshot(): FakeAwsSnapshot {
    return {
      roles: [...this.roles.values()]
        .map((role) => ({
          RoleName: role.RoleName,
          RoleId: role.RoleId,
          Tags: [...role.Tags],
          trust: role.AssumeRolePolicyDocument,
          inline: [...role.inline.keys()].sort(),
          attached: [...role.attached].sort()
        }))
        .sort((a, b) => a.RoleName.localeCompare(b.RoleName)),
      policies: [...this.policies.values()]
        .map((policy) => ({
          Arn: policy.Arn,
          PolicyId: policy.PolicyId,
          Description: policy.Description
        }))
        .sort((a, b) => a.Arn.localeCompare(b.Arn)),
      oidcProviders: [...this.oidcProviders.keys()].sort(),
      entries: [...this.clusters.values()]
        .flatMap((cluster) =>
          [...cluster.entries.values()].map((entry) => ({
            cluster: `${cluster.region}:${cluster.name}`,
            principalArn: entry.principalArn,
            tags: { ...entry.tags },
            policies: [...entry.policies].sort()
          }))
        )
        .sort((a, b) =>
          `${a.cluster}|${a.principalArn}`.localeCompare(
            `${b.cluster}|${b.principalArn}`
          )
        )
    };
  }

  /** Answer one `aws <args>` call, changing state for a write that succeeds. */
  run(args: readonly string[]): AwsCommandResult {
    const command = awsCommand(args);
    if (command === "--version") {
      return {
        code: 0,
        stdout: "aws-cli/2.17.0 Python/3.11 Linux/6\n",
        stderr: ""
      };
    }
    const refusal = this.refusals.get(command);
    if (refusal !== undefined) {
      this.refusals.delete(command);
      return serviceError(
        refusal,
        awsOperation(command),
        "Refused by the test."
      );
    }
    if (this.sessionExpired) {
      return serviceError(
        "ExpiredToken",
        awsOperation(command),
        "The security token included in the request is expired"
      );
    }
    for (const service of [
      this.rds,
      this.elasticache,
      this.opensearch,
      this.mq,
      this.s3
    ]) {
      const answer = service.run(command, args);
      if (answer) return answer;
    }
    switch (command) {
      case "sts get-caller-identity":
        return ok({
          UserId: "AIDAFAKE",
          Account: this.accountId,
          Arn: `arn:aws:iam::${this.accountId}:user/radius-test`
        });
      case "eks describe-cluster":
        return this.describeCluster(args);
      case "eks describe-addon":
        return this.describeAddon(args);
      case "iam create-policy":
        return this.createPolicy(args);
      case "iam get-policy":
        return this.withPolicy(args, "GetPolicy", (policy) =>
          ok({ Policy: this.policyView(policy) })
        );
      case "iam delete-policy":
        return this.deletePolicy(args);
      case "iam list-policies":
        return this.listPolicies(args);
      case "iam get-policy-version":
        return this.withPolicy(args, "GetPolicyVersion", (policy) => {
          const version = `v${policy.extraVersions + 1}`;
          if (flag(args, "--version-id") !== version) {
            return serviceError(
              "NoSuchEntity",
              "GetPolicyVersion",
              `Policy ${policy.Arn} version ${flag(args, "--version-id")} does not exist or is not attachable.`
            );
          }
          return ok({
            PolicyVersion: {
              Document: policy.document,
              VersionId: version,
              IsDefaultVersion: true,
              CreateDate: policy.CreateDate
            }
          });
        });
      case "iam get-role":
        return this.getRole(args);
      case "iam list-roles":
        return this.listRoles(args);
      case "iam simulate-principal-policy":
        return this.simulatePrincipalPolicy(args);
      case "iam list-role-tags": {
        const tags = (role: FakeIamRole) =>
          ok({
            Tags: role.Tags.map((tag) => ({ ...tag })),
            IsTruncated: false
          });
        const lingering = this.lingeringRoles.get(
          flag(args, "--role-name").toLowerCase()
        );
        return lingering ?
            tags(lingering.role)
          : this.withRole(args, "ListRoleTags", tags);
      }
      case "iam create-role":
        return this.createRole(args);
      case "iam update-assume-role-policy":
        return this.withRole(args, "UpdateAssumeRolePolicy", (role) => {
          role.AssumeRolePolicyDocument = JSON.parse(
            flag(args, "--policy-document")
          );
          return ok();
        });
      case "iam delete-role":
        return this.withRole(args, "DeleteRole", (role) => {
          if (
            role.inline.size > 0 ||
            role.attached.length > 0 ||
            this.settling(this.settlingInline.get(role.RoleName.toLowerCase()))
          ) {
            return serviceError(
              "DeleteConflict",
              "DeleteRole",
              "Cannot delete entity, must delete policies first."
            );
          }
          this.roles.delete(role.RoleName.toLowerCase());
          if (this.lingeringReads > 0)
            this.lingeringRoles.set(role.RoleName.toLowerCase(), {
              role,
              reads: this.lingeringReads
            });
          if (role.boundary)
            this.settlingBoundaryUse.push({
              arn: role.boundary,
              until: this.now() + this.iamSettleMs
            });
          return ok();
        });
      case "iam list-role-policies":
        return this.withRole(args, "ListRolePolicies", (role) =>
          ok({ PolicyNames: [...role.inline.keys()], IsTruncated: false })
        );
      case "iam list-attached-role-policies":
        return this.withRole(args, "ListAttachedRolePolicies", (role) =>
          ok({
            AttachedPolicies: role.attached.map((arn) => ({
              PolicyName: arn.split("/").pop(),
              PolicyArn: arn
            })),
            IsTruncated: false
          })
        );
      case "iam get-role-policy":
        return this.withRole(args, "GetRolePolicy", (role) => {
          const name = flag(args, "--policy-name");
          if (!role.inline.has(name)) {
            return serviceError(
              "NoSuchEntity",
              "GetRolePolicy",
              `The role policy with name ${name} cannot be found.`
            );
          }
          return ok({
            RoleName: role.RoleName,
            PolicyName: name,
            PolicyDocument: role.inline.get(name)
          });
        });
      case "iam put-role-policy":
        return this.withRole(args, "PutRolePolicy", (role) => {
          role.inline.set(
            flag(args, "--policy-name"),
            JSON.parse(flag(args, "--policy-document"))
          );
          return ok();
        });
      case "iam delete-role-policy":
        return this.withRole(args, "DeleteRolePolicy", (role) => {
          const name = flag(args, "--policy-name");
          if (!role.inline.delete(name)) {
            return serviceError(
              "NoSuchEntity",
              "DeleteRolePolicy",
              `The role policy with name ${name} cannot be found.`
            );
          }
          this.settlingInline.set(
            role.RoleName.toLowerCase(),
            this.now() + this.iamSettleMs
          );
          return ok();
        });
      case "iam list-open-id-connect-providers":
        return ok({
          OpenIDConnectProviderList: [...this.oidcProviders.keys()].map(
            (Arn) => ({ Arn })
          )
        });
      case "iam get-open-id-connect-provider": {
        const provider = this.oidcProviders.get(
          flag(args, "--open-id-connect-provider-arn")
        );
        if (!provider) {
          return serviceError(
            "NoSuchEntity",
            "GetOpenIDConnectProvider",
            "OpenIDConnect Provider not found"
          );
        }
        return ok({
          Url: GITHUB_PROVIDER_HOST,
          ClientIDList: [...provider.clientIds],
          ThumbprintList: []
        });
      }
      case "iam create-open-id-connect-provider": {
        const arn = this.providerArn();
        if (this.oidcProviders.has(arn)) {
          return serviceError(
            "EntityAlreadyExists",
            "CreateOpenIDConnectProvider",
            "Provider with url already exists."
          );
        }
        this.oidcProviders.set(arn, {
          clientIds: flagValues(args, "--client-id-list")
        });
        return ok({ OpenIDConnectProviderArn: arn });
      }
      case "eks create-access-entry":
        return this.createAccessEntry(args);
      case "eks describe-access-entry":
        return this.describeAccessEntry(args);
      case "eks delete-access-entry":
        return this.withEntry(args, "DeleteAccessEntry", (cluster, entry) => {
          cluster.entries.delete(entry.principalArn);
          if (this.accessEntryLagReads > 0)
            cluster.deletedEntries.set(entry.principalArn, {
              entry,
              reads: this.accessEntryLagReads
            });
          return ok();
        });
      case "eks associate-access-policy":
        return this.withEntry(args, "AssociateAccessPolicy", (_c, entry) => {
          const policy = flag(args, "--policy-arn");
          if (!entry.policies.includes(policy)) entry.policies.push(policy);
          return ok({ associatedAccessPolicy: { policyArn: policy } });
        });
      case "eks list-pod-identity-associations":
        return this.listPodIdentityAssociations(args);
      case "eks describe-pod-identity-association": {
        const cluster = this.cluster(args);
        const lingering = cluster?.lingering.get(
          flag(args, "--association-id")
        );
        if (cluster && lingering)
          return ok({
            association: this.associationView(cluster, lingering.association)
          });
        return this.withAssociation(
          args,
          "DescribePodIdentityAssociation",
          (found, association) =>
            ok({ association: this.associationView(found, association) })
        );
      }
      case "eks delete-pod-identity-association":
        return this.withAssociation(
          args,
          "DeletePodIdentityAssociation",
          (cluster, association) => {
            cluster.podIdentity.delete(association.associationId);
            if (this.lingeringReads > 0)
              cluster.lingering.set(association.associationId, {
                association,
                reads: this.lingeringReads
              });
            return ok({
              association: this.associationView(cluster, association)
            });
          }
        );
      case "eks describe-nodegroup":
        return this.withNodegroup(
          args,
          "DescribeNodegroup",
          (cluster, group) => {
            const update = this.settleNodegroup(group);
            let status = group.status;
            if (update) {
              status = update.staleRead ? group.status : "UPDATING";
              update.staleRead = false;
            } else if (group.status === "UPDATING") {
              if (group.updatingReads <= 0) group.status = "ACTIVE";
              else group.updatingReads -= 1;
              status = group.status;
            }
            return ok({
              nodegroup: {
                nodegroupName: group.name,
                clusterName: cluster.name,
                status,
                version: group.version,
                releaseVersion: group.releaseVersion,
                scalingConfig: {
                  minSize: group.minSize,
                  maxSize: group.maxSize,
                  desiredSize: group.desiredSize
                },
                labels: { ...group.labels },
                taints: group.taints.map((taint) => ({ ...taint })),
                ...(group.launchTemplate ?
                  { launchTemplate: { ...group.launchTemplate } }
                : {})
              }
            });
          }
        );
      case "eks update-nodegroup-config":
        return this.withNodegroup(
          args,
          "UpdateNodegroupConfig",
          (cluster, group) => this.updateNodegroup(args, cluster, group)
        );
      case "eks list-nodegroups":
        return this.listNodegroups(args);
      case "eks update-nodegroup-version":
        return this.withNodegroup(
          args,
          "UpdateNodegroupVersion",
          (cluster, group) => this.updateNodegroupVersion(args, cluster, group)
        );
      case "eks describe-update":
        return this.describeUpdate(args);
      case "ec2 describe-launch-template-versions":
        return this.describeLaunchTemplateVersions(args);
    }
    throw new Error(`fake aws: no answer for aws ${args.join(" ")}`);
  }

  private nextId(prefix: string): string {
    this.ids += 1;
    return `${prefix}FAKE${String(this.ids).padStart(6, "0")}`;
  }

  private time(): string {
    return new Date(this.now()).toISOString();
  }

  private describeCluster(args: readonly string[]): AwsCommandResult {
    const cluster = this.clusters.get(
      `${flag(args, "--region")}:${flag(args, "--name")}`
    );
    if (!cluster) {
      return serviceError(
        "ResourceNotFoundException",
        "DescribeCluster",
        `No cluster found for name: ${flag(args, "--name")}.`
      );
    }
    return ok({
      cluster: {
        name: cluster.name,
        status: cluster.status,
        version: cluster.version,
        accessConfig: { authenticationMode: cluster.authenticationMode },
        resourcesVpcConfig: {
          vpcId: cluster.vpcId,
          clusterSecurityGroupId: cluster.clusterSecurityGroupId,
          endpointPublicAccess: cluster.endpointPublicAccess
        },
        upgradePolicy: { supportType: cluster.supportType }
      }
    });
  }

  private describeAddon(args: readonly string[]): AwsCommandResult {
    const cluster = this.cluster(args);
    const name = flag(args, "--addon-name");
    const status =
      name === "eks-pod-identity-agent" ? cluster?.podIdentityAgent
      : name === "metrics-server" ? cluster?.metricsServer
      : null;
    if (!cluster || status === null || status === undefined) {
      return serviceError(
        "ResourceNotFoundException",
        "DescribeAddon",
        `No addon: ${name} found in cluster: ${flag(args, "--cluster-name")}`
      );
    }
    return ok({
      addon: {
        addonName: name,
        clusterName: cluster.name,
        status
      }
    });
  }

  private listNodegroups(args: readonly string[]): AwsCommandResult {
    const cluster = this.cluster(args);
    if (!cluster) {
      return serviceError(
        "ResourceNotFoundException",
        "ListNodegroups",
        `No cluster found for name: ${flag(args, "--cluster-name")}.`
      );
    }
    return ok({ nodegroups: [...cluster.nodegroups.keys()] });
  }

  private updateNodegroupVersion(
    args: readonly string[],
    cluster: FakeEksCluster,
    group: FakeNodegroup
  ): AwsCommandResult {
    const busy = this.settleNodegroup(group) !== null;
    if (busy || group.status !== "ACTIVE") {
      return serviceError(
        "ResourceInUseException",
        "UpdateNodegroupVersion",
        `Nodegroup ${group.name} is in ${busy ? "UPDATING" : group.status} state and cannot be updated.`
      );
    }
    const version = flag(args, "--kubernetes-version") || cluster.version;
    const parts = (value: string) => value.split(".").map(Number);
    const [toMajor = 0, toMinor = 0] = parts(version);
    const [fromMajor = 0, fromMinor = 0] = parts(group.version);
    if (toMajor < fromMajor || (toMajor === fromMajor && toMinor < fromMinor)) {
      return serviceError(
        "InvalidParameterException",
        "UpdateNodegroupVersion",
        `Requested Nodegroup version ${version} is older than the current version ${group.version}.`
      );
    }
    const [planeMajor = 0, planeMinor = 0] = parts(cluster.version);
    if (
      toMajor > planeMajor ||
      (toMajor === planeMajor && toMinor > planeMinor)
    ) {
      return serviceError(
        "InvalidParameterException",
        "UpdateNodegroupVersion",
        `Requested Nodegroup version ${version} is newer than the cluster version ${cluster.version}.`
      );
    }
    return this.startNodegroupUpdate(cluster, group, "VersionUpdate", {
      version,
      releaseVersion: `${version}.0-20261101`
    });
  }

  private startNodegroupUpdate(
    cluster: FakeEksCluster,
    group: FakeNodegroup,
    type: string,
    next: FakeNodegroupUpdate["next"]
  ): AwsCommandResult {
    const failure = this.nodegroupUpdateFailure;
    this.nodegroupUpdateFailure = null;
    const update: FakeNodegroupUpdate = {
      id: this.nextId("UPD"),
      type,
      status: "InProgress",
      doneAt: this.now() + this.nodegroupUpdateMs,
      staleRead: true,
      next,
      errors: failure ? [failure] : []
    };
    group.update = update;
    this.nodegroupUpdates.set(update.id, { cluster, group, update });
    return ok({ update: this.updateView(update) });
  }

  // Ends the group's update if its time has come, and returns the update
  // still in progress, if any.
  private settleNodegroup(group: FakeNodegroup): FakeNodegroupUpdate | null {
    const update = group.update;
    if (!update) return null;
    if (this.now() < update.doneAt) return update;
    if (update.errors.length > 0) update.status = "Failed";
    else {
      update.status = "Successful";
      Object.assign(group, update.next);
    }
    group.update = null;
    return null;
  }

  private updateView(update: FakeNodegroupUpdate) {
    return {
      id: update.id,
      status: update.status,
      type: update.type,
      params: [],
      errors: update.errors.map((error) => ({ ...error, resourceIds: [] }))
    };
  }

  private describeUpdate(args: readonly string[]): AwsCommandResult {
    const id = flag(args, "--update-id");
    const found = this.nodegroupUpdates.get(id);
    if (
      !found ||
      found.cluster !==
        this.clusters.get(
          `${flag(args, "--region")}:${flag(args, "--name")}`
        ) ||
      found.group.name !== flag(args, "--nodegroup-name")
    ) {
      return serviceError(
        "ResourceNotFoundException",
        "DescribeUpdate",
        `No update found for ID: ${id}`
      );
    }
    this.settleNodegroup(found.group);
    return ok({ update: this.updateView(found.update) });
  }

  private describeLaunchTemplateVersions(
    args: readonly string[]
  ): AwsCommandResult {
    const id = flag(args, "--launch-template-id");
    const versions = this.launchTemplates.get(
      `${flag(args, "--region")}:${id}`
    );
    if (!versions) {
      return serviceError(
        "InvalidLaunchTemplateId.NotFound",
        "DescribeLaunchTemplateVersions",
        `The specified launch template, with template ID ${id}, does not exist.`
      );
    }
    const numbers = [...versions.keys()].sort((a, b) => Number(a) - Number(b));
    const requested = flagValues(args, "--versions");
    const resolved = (requested.length > 0 ? requested : numbers).map(
      (value) =>
        value === "$Latest" ? (numbers.at(-1) ?? "")
        : value === "$Default" ? "1"
        : value
    );
    const missing = resolved.find((value) => !versions.has(value));
    if (missing !== undefined) {
      return serviceError(
        "InvalidLaunchTemplateId.VersionNotFound",
        "DescribeLaunchTemplateVersions",
        `Could not find launch template version ${missing} for template ${id}.`
      );
    }
    return ok({
      LaunchTemplateVersions: resolved.map((value) => ({
        LaunchTemplateId: id,
        VersionNumber: Number(value),
        DefaultVersion: value === "1",
        LaunchTemplateData: structuredClone(versions.get(value))
      }))
    });
  }

  // How many roles use the policy: attached, or as their boundary.
  private policyUse(policy: FakeManagedPolicy) {
    const roles = [...this.roles.values()];
    return {
      AttachmentCount: roles.filter((role) =>
        role.attached.includes(policy.Arn)
      ).length,
      PermissionsBoundaryUsageCount:
        roles.filter((role) => role.boundary === policy.Arn).length +
        this.settlingBoundaryUse.filter(
          (use) => use.arn === policy.Arn && this.settling(use.until)
        ).length
    };
  }

  // Whether a delete that ends at `until` is still settling.
  private settling(until: number | undefined): boolean {
    return until !== undefined && this.now() < until;
  }

  private policyView(policy: FakeManagedPolicy) {
    return {
      PolicyName: policy.PolicyName,
      PolicyId: policy.PolicyId,
      Arn: policy.Arn,
      Path: policy.Path,
      DefaultVersionId: `v${policy.extraVersions + 1}`,
      ...this.policyUse(policy),
      IsAttachable: true,
      CreateDate: policy.CreateDate,
      Description: policy.Description,
      Tags: policy.Tags.map((tag) => ({ ...tag }))
    };
  }

  private withPolicy(
    args: readonly string[],
    operation: string,
    work: (policy: FakeManagedPolicy) => AwsCommandResult
  ): AwsCommandResult {
    const arn = flag(args, "--policy-arn");
    const policy = this.policies.get(arn);
    if (!policy) {
      return serviceError(
        "NoSuchEntity",
        operation,
        `Policy ${arn} was not found.`
      );
    }
    return work(policy);
  }

  private createPolicy(args: readonly string[]): AwsCommandResult {
    const name = flag(args, "--policy-name");
    // IAM names ignore case and must be unique in the account, whatever the
    // path, so one role always has one lock.
    const taken = [...this.policies.values()].some(
      (policy) => policy.PolicyName.toLowerCase() === name.toLowerCase()
    );
    if (taken) {
      return serviceError(
        "EntityAlreadyExists",
        "CreatePolicy",
        `A policy called ${name} already exists. Duplicate names are not allowed.`
      );
    }
    const path = flag(args, "--path") || "/";
    const policy: FakeManagedPolicy = {
      PolicyName: name,
      PolicyId: this.nextId("ANPA"),
      Arn: `arn:aws:iam::${this.accountId}:policy${path}${name}`,
      Path: path,
      CreateDate: this.time(),
      Description: flag(args, "--description"),
      Tags: parseTags(args),
      document: JSON.parse(flag(args, "--policy-document")),
      extraVersions: 0
    };
    this.policies.set(policy.Arn, policy);
    return ok({ Policy: this.policyView(policy) });
  }

  private deletePolicy(args: readonly string[]): AwsCommandResult {
    return this.withPolicy(args, "DeletePolicy", (policy) => {
      const use = this.policyUse(policy);
      if (use.AttachmentCount > 0 || use.PermissionsBoundaryUsageCount > 0) {
        return serviceError(
          "DeleteConflict",
          "DeletePolicy",
          "Cannot delete a policy attached to entities."
        );
      }
      if (policy.extraVersions > 0) {
        return serviceError(
          "DeleteConflict",
          "DeletePolicy",
          "This policy has more than one version. Before you delete a policy, you must delete the policy's versions. The default version is deleted with the policy."
        );
      }
      this.policies.delete(policy.Arn);
      return ok();
    });
  }

  // Customer managed policies under `--path-prefix`, without Description
  // and Tags. Only `--scope Local` is modeled.
  private listPolicies(args: readonly string[]): AwsCommandResult {
    if (flag(args, "--scope") !== "Local")
      throw new Error("fake aws: list-policies needs --scope Local");
    const prefix = flag(args, "--path-prefix") || "/";
    return ok({
      Policies: [...this.policies.values()]
        .filter((policy) => policy.Path.startsWith(prefix))
        .map((policy) => ({
          PolicyName: policy.PolicyName,
          PolicyId: policy.PolicyId,
          Arn: policy.Arn,
          Path: policy.Path,
          DefaultVersionId: `v${policy.extraVersions + 1}`,
          ...this.policyUse(policy),
          IsAttachable: true,
          CreateDate: policy.CreateDate
        })),
      IsTruncated: false
    });
  }

  private roleView(role: FakeIamRole) {
    return {
      Path: role.Path,
      RoleName: role.RoleName,
      RoleId: role.RoleId,
      Arn: role.Arn,
      CreateDate: role.CreateDate,
      Description: role.Description,
      AssumeRolePolicyDocument: role.AssumeRolePolicyDocument,
      ...(role.boundary ?
        {
          PermissionsBoundary: {
            PermissionsBoundaryType: "Policy",
            PermissionsBoundaryArn: role.boundary
          }
        }
      : {}),
      Tags: role.Tags.map((tag) => ({ ...tag }))
    };
  }

  private getRole(args: readonly string[]): AwsCommandResult {
    return this.withRole(args, "GetRole", (role) =>
      ok({ Role: this.roleView(role) })
    );
  }

  // Roles under `--path-prefix`, without PermissionsBoundary and Tags.
  /**
   * Deletes a role, as DeleteRole or a Cloud Control delete does. Its
   * boundary still counts it for `iamSettleMs`.
   */
  removeRole(name: string): void {
    const role = this.roles.get(name.toLowerCase());
    if (!role) return;
    this.roles.delete(name.toLowerCase());
    if (role.boundary)
      this.settlingBoundaryUse.push({
        arn: role.boundary,
        until: this.now() + this.iamSettleMs
      });
  }

  private listRoles(args: readonly string[]): AwsCommandResult {
    const prefix = flag(args, "--path-prefix") || "/";
    const lingering = advanceLingering(this.lingeringRoles).map(
      (item) => item.role
    );
    return ok({
      Roles: [...this.roles.values(), ...lingering]
        .filter((role) => role.Path.startsWith(prefix))
        .map((role) => ({
          Path: role.Path,
          RoleName: role.RoleName,
          RoleId: role.RoleId,
          Arn: role.Arn,
          CreateDate: role.CreateDate,
          Description: role.Description,
          AssumeRolePolicyDocument: role.AssumeRolePolicyDocument
        })),
      IsTruncated: false
    });
  }

  // Evaluates the role's inline and attached policies and its boundary, as
  // the policy simulator does for a principal with no resource policy.
  // Context entries use the CLI's JSON form.
  // https://docs.aws.amazon.com/IAM/latest/APIReference/API_SimulatePrincipalPolicy.html
  private simulatePrincipalPolicy(args: readonly string[]): AwsCommandResult {
    const source = flag(args, "--policy-source-arn");
    const role = [...this.roles.values()].find((item) => item.Arn === source);
    if (!role) {
      return serviceError(
        "NoSuchEntity",
        "SimulatePrincipalPolicy",
        `Role ${source} not found.`
      );
    }
    const context: Record<string, string> = {};
    const entries = flag(args, "--context-entries");
    for (const entry of entries ? (JSON.parse(entries) as unknown[]) : []) {
      const item = entry as {
        ContextKeyName: string;
        ContextKeyValues: string[];
      };
      context[item.ContextKeyName] = item.ContextKeyValues[0] ?? "";
    }
    const identity = [
      ...role.inline.values(),
      ...role.attached.map((arn) => this.policies.get(arn)?.document)
    ];
    const boundary =
      role.boundary ? this.policies.get(role.boundary)?.document : undefined;
    const resources = flagValues(args, "--resource-arns");
    return ok({
      EvaluationResults: flagValues(args, "--action-names").flatMap((action) =>
        (resources.length > 0 ? resources : ["*"]).map((resource) => ({
          EvalActionName: action,
          EvalResourceName: resource,
          EvalDecision: evaluateIam(
            { action, resource, context },
            identity,
            boundary
          )
        }))
      ),
      IsTruncated: false
    });
  }

  private createRole(args: readonly string[]): AwsCommandResult {
    const name = flag(args, "--role-name");
    if (this.role(name)) {
      return serviceError(
        "EntityAlreadyExists",
        "CreateRole",
        `Role with name ${name} already exists.`
      );
    }
    this.lingeringRoles.delete(name.toLowerCase());
    const path = flag(args, "--path") || "/";
    if (!/^(\/|\/[\u0021-\u007E]+\/)$/.test(path)) {
      return serviceError(
        "ValidationError",
        "CreateRole",
        `The specified value for path is invalid. It must begin and end with / and contain only alphanumeric characters and/or / characters.`
      );
    }
    const boundary = flag(args, "--permissions-boundary");
    if (boundary && !this.policies.has(boundary)) {
      return serviceError(
        "NoSuchEntity",
        "CreateRole",
        `Scope ARN: ${boundary} does not exist or is not attachable.`
      );
    }
    const role: FakeIamRole = {
      RoleName: name,
      RoleId: this.nextId("AROA"),
      Arn: this.roleArn(name, path),
      Path: path,
      CreateDate: this.time(),
      Description: flag(args, "--description"),
      Tags: parseTags(args),
      AssumeRolePolicyDocument: JSON.parse(
        flag(args, "--assume-role-policy-document")
      ),
      boundary,
      inline: new Map(),
      attached: []
    };
    this.roles.set(name.toLowerCase(), role);
    return ok({ Role: this.roleView(role) });
  }

  private withRole(
    args: readonly string[],
    operation: string,
    work: (role: FakeIamRole) => AwsCommandResult
  ): AwsCommandResult {
    const name = flag(args, "--role-name");
    const role = this.role(name);
    if (!role) {
      return serviceError(
        "NoSuchEntity",
        operation,
        `The role with name ${name} cannot be found.`
      );
    }
    return work(role);
  }

  private cluster(args: readonly string[]): FakeEksCluster | undefined {
    return this.clusters.get(
      `${flag(args, "--region")}:${flag(args, "--cluster-name")}`
    );
  }

  private createAccessEntry(args: readonly string[]): AwsCommandResult {
    const cluster = this.cluster(args);
    const principalArn = flag(args, "--principal-arn");
    if (!cluster) {
      return serviceError(
        "ResourceNotFoundException",
        "CreateAccessEntry",
        "No cluster found."
      );
    }
    if (
      cluster.entries.has(principalArn) ||
      cluster.deletedEntries.has(principalArn)
    ) {
      return serviceError(
        "ResourceInUseException",
        "CreateAccessEntry",
        "The specified access entry resource is already in use on this cluster."
      );
    }
    if (!this.role(principalArn.split("/").pop() ?? "")) {
      return serviceError(
        "InvalidParameterException",
        "CreateAccessEntry",
        `The specified principalArn is invalid: invalid principal ${principalArn}`
      );
    }
    const tags: Record<string, string> = {};
    for (const pair of flag(args, "--tags").split(",").filter(Boolean)) {
      const [key = "", ...value] = pair.split("=");
      tags[key] = value.join("=");
    }
    const entry: FakeAccessEntry = {
      principalArn,
      createdAt: this.time(),
      type: flag(args, "--type") || "STANDARD",
      tags,
      policies: [],
      hiddenReads: this.accessEntryLagReads
    };
    cluster.entries.set(principalArn, entry);
    return ok({
      accessEntry: {
        clusterName: cluster.name,
        principalArn,
        createdAt: entry.createdAt,
        type: entry.type,
        tags: { ...tags }
      }
    });
  }

  private withNodegroup(
    args: readonly string[],
    operation: string,
    work: (cluster: FakeEksCluster, group: FakeNodegroup) => AwsCommandResult
  ): AwsCommandResult {
    const cluster = this.cluster(args);
    const group = cluster?.nodegroups.get(flag(args, "--nodegroup-name"));
    if (!cluster || !group) {
      return serviceError(
        "ResourceNotFoundException",
        operation,
        `No node group found for name: ${flag(args, "--nodegroup-name")}.`
      );
    }
    return work(cluster, group);
  }

  private updateNodegroup(
    args: readonly string[],
    cluster: FakeEksCluster,
    group: FakeNodegroup
  ): AwsCommandResult {
    const busy = this.settleNodegroup(group) !== null;
    if (busy || group.status !== "ACTIVE") {
      return serviceError(
        "ResourceInUseException",
        "UpdateNodegroupConfig",
        `Nodegroup ${group.name} is in ${busy ? "UPDATING" : group.status} state and cannot be updated.`
      );
    }
    const requested: Record<string, number> = {};
    for (const pair of flag(args, "--scaling-config")
      .split(",")
      .filter(Boolean)) {
      const [name = "", value = ""] = pair.split("=");
      if (
        !["minSize", "maxSize", "desiredSize"].includes(name) ||
        !/^\d+$/.test(value)
      ) {
        return serviceError(
          "InvalidParameterException",
          "UpdateNodegroupConfig",
          `Unreadable scaling config ${pair}.`
        );
      }
      requested[name] = Number(value);
    }
    const next = {
      minSize: requested.minSize ?? group.minSize,
      maxSize: requested.maxSize ?? group.maxSize,
      desiredSize: requested.desiredSize ?? group.desiredSize
    };
    if (
      next.maxSize < 1 ||
      next.minSize > next.desiredSize ||
      next.desiredSize > next.maxSize
    ) {
      return serviceError(
        "InvalidParameterException",
        "UpdateNodegroupConfig",
        "Minimum capacity must be less than or equal to desired capacity, which must be less than or equal to maximum capacity, and maximum capacity must be at least 1."
      );
    }
    return this.startNodegroupUpdate(cluster, group, "ConfigUpdate", next);
  }

  private listPodIdentityAssociations(
    args: readonly string[]
  ): AwsCommandResult {
    const cluster = this.cluster(args);
    if (!cluster) {
      return serviceError(
        "ResourceNotFoundException",
        "ListPodIdentityAssociations",
        `No cluster found for name: ${flag(args, "--cluster-name")}.`
      );
    }
    const namespace = flag(args, "--namespace");
    const lingering = advanceLingering(cluster.lingering).map(
      (item) => item.association
    );
    return ok({
      associations: [...cluster.podIdentity.values(), ...lingering]
        .filter((item) => !namespace || item.namespace === namespace)
        .map((item) => ({
          clusterName: cluster.name,
          namespace: item.namespace,
          serviceAccount: item.serviceAccount,
          associationArn: item.associationArn,
          associationId: item.associationId
        }))
    });
  }

  private associationView(
    cluster: FakeEksCluster,
    association: FakePodIdentityAssociation
  ) {
    return {
      clusterName: cluster.name,
      namespace: association.namespace,
      serviceAccount: association.serviceAccount,
      roleArn: association.roleArn,
      associationArn: association.associationArn,
      associationId: association.associationId,
      tags: { ...association.tags },
      createdAt: association.createdAt,
      modifiedAt: association.createdAt
    };
  }

  private withAssociation(
    args: readonly string[],
    operation: string,
    work: (
      cluster: FakeEksCluster,
      association: FakePodIdentityAssociation
    ) => AwsCommandResult
  ): AwsCommandResult {
    const cluster = this.cluster(args);
    const association = cluster?.podIdentity.get(
      flag(args, "--association-id")
    );
    if (!cluster || !association) {
      return serviceError(
        "ResourceNotFoundException",
        operation,
        `The specified pod identity association ${flag(args, "--association-id")} could not be found.`
      );
    }
    return work(cluster, association);
  }

  private describeAccessEntry(args: readonly string[]): AwsCommandResult {
    const cluster = this.cluster(args);
    const principalArn = flag(args, "--principal-arn");
    const entry = cluster?.entries.get(principalArn);
    const deleted = cluster?.deletedEntries.get(principalArn);
    if (entry && entry.hiddenReads > 0) {
      entry.hiddenReads -= 1;
      return serviceError(
        "ResourceNotFoundException",
        "DescribeAccessEntry",
        "The specified access entry resource could not be found."
      );
    }
    const shown = entry ?? deleted?.entry;
    if (cluster && deleted) {
      deleted.reads -= 1;
      if (deleted.reads <= 0) cluster.deletedEntries.delete(principalArn);
    }
    if (!cluster || !shown)
      return serviceError(
        "ResourceNotFoundException",
        "DescribeAccessEntry",
        "The specified access entry resource could not be found."
      );
    return ok({
      accessEntry: {
        clusterName: cluster.name,
        principalArn: shown.principalArn,
        createdAt: shown.createdAt,
        type: shown.type,
        tags: { ...shown.tags }
      }
    });
  }

  private withEntry(
    args: readonly string[],
    operation: string,
    work: (cluster: FakeEksCluster, entry: FakeAccessEntry) => AwsCommandResult
  ): AwsCommandResult {
    const cluster = this.cluster(args);
    const entry = cluster?.entries.get(flag(args, "--principal-arn"));
    if (!cluster || !entry) {
      return serviceError(
        "ResourceNotFoundException",
        operation,
        "The specified access entry resource could not be found."
      );
    }
    return work(cluster, entry);
  }
}
