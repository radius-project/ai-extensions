import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  AWS_MANAGED_TAG,
  AWS_REPOSITORY_ID_TAG,
  AWS_REPOSITORY_TAG,
  awsLockPolicyArn,
  buildAwsAppRolesPolicy,
  buildAwsEnvironmentPermissionPolicy,
  buildGitHubTrustPolicy,
  removeGitHubTrustSubject
} from "@radius-project/core";
import { awsAppBoundary } from "../../src/aws-deploy-role-name.js";
import {
  AWS_MAIN_NODE_GROUPS,
  RDS_RECIPE_PREFIXES
} from "../e2e-cloud/support/aws-cloud-cleanup.js";
import { RECIPE_PREFIX } from "../e2e-cloud/support/aws-recipe-names.js";
import { collectAwsPreflightFindings } from "../e2e-cloud/support/aws-cloud-fixture.js";
import { checkAwsFootprint } from "../e2e-cloud/support/aws-footprint.js";
import { WORKLOAD_SELECTOR } from "../e2e-cloud/support/aws-cloud-cleanup-ports.js";
import { RADIUS_CLEANUP_KINDS } from "../e2e-cloud/support/radius-workload-kinds.js";
import {
  scaleAwsNodeGroupsToZero,
  startAwsNodeGroups
} from "../e2e-cloud/support/aws-node-groups.js";
import { checkDeployRoleRegionScope } from "../e2e-cloud/support/aws-policy-simulator-check.js";
import { checkAndDeleteFinalSnapshot } from "../e2e-cloud/support/aws-snapshot-check.js";
import {
  addAwsEnvironment,
  addOrphanedAppRole,
  createCleanupScenario,
  docdbFinalSnapshot,
  MAIN,
  MAIN_VPC,
  recipeTags,
  ROLE_ARN,
  runSweep,
  runVerify,
  SECOND
} from "../support/aws/cleanup-scenario.js";
import { FakeKubernetes } from "../support/aws/fake-kubernetes.js";
import {
  addLiveEnvironment,
  createJourneyWorld,
  liveEnvironment
} from "../support/aws/journey-scenario.js";
import {
  evaluateIam,
  type IamDecision,
  type IamRequest
} from "../support/aws/iam-policy-evaluator.js";

// The one-time AWS setup an administrator runs, committed so it is reviewed
// and can be recreated. The files hold ${NAME} placeholders that envsubst
// fills in (see the AWS section of docs/eng/CLOUD_E2E_RUNBOOK.md). These
// checks keep them in step with what the product and the cleanup sweep
// expect.

const DIRECTORY = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../build/cloud-e2e/aws"
);

const VALUES: Record<string, string> = {
  ACCOUNT: "123456789012",
  CI_REPO: "radius-project/ai-extensions",
  MAIN_REGION: "us-east-2",
  SECOND_REGION: "us-west-1",
  MAIN_CLUSTER: "ai-extensions-e2e-use2",
  SECOND_CLUSTER: "ai-extensions-e2e-usw1",
  DEPLOY_ROLE: "radius-deploy-radius-project-ai-extensions-fixture",
  FIXTURE_REPO: "radius-project/ai-extensions-fixture",
  FIXTURE_REPO_ID: "1361595003",
  BUDGET_EMAIL: "owner@example.com"
};

async function raw(file: string): Promise<string> {
  return readFile(path.join(DIRECTORY, file), "utf8");
}

// What `envsubst` makes of a file.
function render(text: string): string {
  return text.replace(/\$\{([A-Z_]+)\}/g, (_match, name: string) => {
    const value = VALUES[name];
    if (value === undefined) throw new Error(`No value for \${${name}}`);
    return value;
  });
}

async function rendered(file: string): Promise<any> {
  const text = render(await raw(file));
  return file.endsWith(".json") ? JSON.parse(text) : parse(text);
}

interface Statement {
  Sid?: string;
  Effect: string;
  Action: string | string[];
  Resource?: string | string[];
  Condition?: Record<string, Record<string, unknown>>;
}

function list(value: string | string[] | undefined): string[] {
  return (
    value === undefined ? []
    : Array.isArray(value) ? value
    : [value]
  );
}

const IAM = `arn:aws:iam::${VALUES.ACCOUNT}:`;
// IAM is a global service, so its requests name us-east-1.
const GLOBAL = "us-east-1";
const NODEGROUP_ID = "0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d";
const APP_BOUNDARY = awsAppBoundary(
  VALUES.ACCOUNT!,
  Number(VALUES.FIXTURE_REPO_ID),
  "radtest-aws-1"
).arn;
// The containers Recipe puts an app role at its boundary's path.
const APP_ROLE_NAME = "radius-app-web-1";
const APP_ROLE = `${IAM}role${APP_BOUNDARY.slice(`${IAM}policy`.length).replace(/[^/]+$/, "")}${APP_ROLE_NAME}`;
const MAIN_CLUSTER_ARN = `arn:aws:eks:${VALUES.MAIN_REGION}:${VALUES.ACCOUNT}:cluster/${VALUES.MAIN_CLUSTER}`;
const MAIN_ASSOCIATION = `arn:aws:eks:${VALUES.MAIN_REGION}:${VALUES.ACCOUNT}:podidentityassociation/${VALUES.MAIN_CLUSTER}/a-1`;
const CLUSTERS = [
  [VALUES.MAIN_REGION!, VALUES.MAIN_CLUSTER!],
  [VALUES.SECOND_REGION!, VALUES.SECOND_CLUSTER!]
] as const;

function flag(args: readonly string[], name: string): string {
  const index = args.indexOf(name);
  return index >= 0 ? (args[index + 1] ?? "") : "";
}

// `--tags Key=a,Value=b Key=c,Value=d` as aws:RequestTag context keys.
function requestTags(args: readonly string[]): Record<string, string> {
  const index = args.indexOf("--tags");
  const context: Record<string, string> = {};
  if (index < 0) return context;
  for (const item of args.slice(index + 1)) {
    if (item.startsWith("--")) break;
    const match = /^Key=([^,]+),Value=(.*)$/.exec(item);
    if (!match) throw new Error(`Unexpected tag ${item}`);
    context[`aws:RequestTag/${match[1]}`] = match[2]!;
  }
  return context;
}

// The request IAM authorizes for one AWS CLI call: its action, the resource
// it names, and the context keys the committed policies' conditions read.
// A command it doesn't know fails the test, so a new sweep call gets mapped.
// `known` gives the ARN of a role by name, for a role with a path, and the
// tags of a policy by ARN, which conditions on its deletion read.
function cliRequest(
  args: readonly string[],
  known: {
    roles?: ReadonlyMap<string, string>;
    policyTags?: ReadonlyMap<string, readonly { Key: string; Value: string }[]>;
    // Each Amazon MQ broker's name, by ID: its ARN carries both.
    brokers?: ReadonlyMap<string, string>;
  } = {}
): IamRequest {
  const [service, operation] = args;
  const command = `${service} ${operation}`;
  // DocumentDB is authorized as RDS, and OpenSearch as `es`. S3 actions
  // don't follow the CLI's names.
  let action = `${
    service === "docdb" ? "rds"
    : service === "opensearch" ? "es"
    : service === "s3api" ? "s3"
    : service
  }:${operation!.replace(/-/g, "")}`;
  const bucket = `arn:aws:s3:::${flag(args, "--bucket")}`;
  const elasticache = `arn:aws:elasticache:${flag(args, "--region") || GLOBAL}:${VALUES.ACCOUNT}:serverlesscache:`;
  const es = `arn:aws:es:${flag(args, "--region") || GLOBAL}:${VALUES.ACCOUNT}:domain/`;
  const region = flag(args, "--region") || GLOBAL;
  const eks = `arn:aws:eks:${region}:${VALUES.ACCOUNT}:`;
  const rds = `arn:aws:rds:${region}:${VALUES.ACCOUNT}:`;
  const cluster = flag(args, "--cluster-name") || flag(args, "--name");
  const named = (prefix: string, option: string) =>
    flag(args, option) ? `${rds}${prefix}:${flag(args, option)}` : "*";
  let resource: string;
  let context: Record<string, string> = {};
  switch (command) {
    case "sts get-caller-identity":
    case "iam list-roles":
    case "iam list-policies":
    case "ec2 describe-launch-template-versions":
      resource = "*";
      break;
    case "eks describe-cluster":
    case "eks list-nodegroups":
    case "eks list-access-entries":
    case "eks list-pod-identity-associations":
      resource = `${eks}cluster/${cluster}`;
      break;
    case "eks describe-addon":
      resource = `${eks}addon/${cluster}/${flag(args, "--addon-name")}/${NODEGROUP_ID}`;
      break;
    case "eks describe-pod-identity-association":
    case "eks delete-pod-identity-association":
      resource = `${eks}podidentityassociation/${cluster}/${flag(args, "--association-id")}`;
      break;
    case "eks describe-nodegroup":
    case "eks describe-update":
    case "eks update-nodegroup-config":
    case "eks update-nodegroup-version":
      resource = `${eks}nodegroup/${cluster}/${flag(args, "--nodegroup-name")}/${NODEGROUP_ID}`;
      break;
    case "eks describe-access-entry":
    case "eks delete-access-entry":
      resource = `${eks}access-entry/${cluster}/role/${VALUES.ACCOUNT}/${flag(args, "--principal-arn").split("/").pop()}/${NODEGROUP_ID}`;
      break;
    case "rds describe-db-instances":
    case "rds delete-db-instance":
      resource = named("db", "--db-instance-identifier");
      break;
    case "rds describe-db-subnet-groups":
    case "rds delete-db-subnet-group":
      resource = named("subgrp", "--db-subnet-group-name");
      break;
    case "rds describe-db-parameter-groups":
    case "rds delete-db-parameter-group":
      resource = named("pg", "--db-parameter-group-name");
      break;
    case "rds describe-db-snapshots":
    case "rds delete-db-snapshot":
      resource = named("snapshot", "--db-snapshot-identifier");
      break;
    case "docdb delete-db-instance":
      resource = named("db", "--db-instance-identifier");
      break;
    case "docdb delete-db-subnet-group":
      resource = named("subgrp", "--db-subnet-group-name");
      break;
    case "rds describe-db-clusters":
    case "docdb delete-db-cluster":
      resource = named("cluster", "--db-cluster-identifier");
      break;
    case "rds describe-db-cluster-snapshots":
    case "docdb delete-db-cluster-snapshot":
      resource = named("cluster-snapshot", "--db-cluster-snapshot-identifier");
      break;
    case "elasticache describe-serverless-caches":
    case "elasticache delete-serverless-cache":
      resource =
        flag(args, "--serverless-cache-name") ?
          `${elasticache}${flag(args, "--serverless-cache-name")}`
        : "*";
      break;
    case "elasticache list-tags-for-resource":
      resource = flag(args, "--resource-name");
      break;
    case "opensearch list-domain-names":
    case "mq list-brokers":
      resource = "*";
      break;
    case "opensearch describe-domain":
    case "opensearch delete-domain":
      resource = `${es}${flag(args, "--domain-name")}`;
      break;
    case "opensearch list-tags":
      resource = flag(args, "--arn");
      break;
    case "mq describe-broker":
    case "mq delete-broker": {
      const id = flag(args, "--broker-id");
      const name = known.brokers?.get(id);
      if (!name) throw new Error(`No name is known for broker ${id}.`);
      resource = `arn:aws:mq:${region}:${VALUES.ACCOUNT}:broker:${name}:${id}`;
      break;
    }
    case "s3api list-buckets":
      action = "s3:listallmybuckets";
      resource = "*";
      break;
    case "s3api head-bucket":
      action = "s3:listbucket";
      resource = bucket;
      break;
    case "s3api list-object-versions":
      action = "s3:listbucketversions";
      resource = bucket;
      break;
    case "s3api list-multipart-uploads":
      action = "s3:listbucketmultipartuploads";
      resource = bucket;
      break;
    case "s3api get-bucket-tagging":
    case "s3api delete-bucket":
      resource = bucket;
      break;
    case "s3api abort-multipart-upload": {
      const input = JSON.parse(flag(args, "--cli-input-json")) as {
        Bucket: string;
        Key: string;
      };
      resource = `arn:aws:s3:::${input.Bucket}/${input.Key}`;
      break;
    }
    case "rds list-tags-for-resource":
      resource = flag(args, "--resource-name");
      break;
    case "iam get-role":
    case "iam list-role-policies":
    case "iam get-role-policy":
    case "iam put-role-policy":
    case "iam delete-role-policy":
    case "iam update-assume-role-policy":
    case "iam list-role-tags":
    case "iam delete-role":
      resource =
        known.roles?.get(flag(args, "--role-name")) ??
        `${IAM}role/${flag(args, "--role-name")}`;
      break;
    case "iam simulate-principal-policy":
      resource = flag(args, "--policy-source-arn");
      break;
    case "iam get-policy":
    case "iam get-policy-version":
      resource = flag(args, "--policy-arn");
      break;
    case "iam delete-policy":
      resource = flag(args, "--policy-arn");
      for (const tag of known.policyTags?.get(resource) ?? [])
        context[`aws:ResourceTag/${tag.Key}`] = tag.Value;
      break;
    case "iam create-policy":
      resource = `${IAM}policy${flag(args, "--path") || "/"}${flag(args, "--policy-name")}`;
      context = requestTags(args);
      break;
    default:
      throw new Error(`No IAM request is mapped for aws ${command}.`);
  }
  return {
    action,
    resource,
    context: { "aws:RequestedRegion": region, ...context }
  };
}

// Every request IAM authorizes for one AWS CLI call. A call that names
// several resources is authorized for each: DescribeDomains for each domain,
// and DeleteObjects for each key, with s3:DeleteObject and, for a key with a
// version, s3:DeleteObjectVersion too.
function cliRequests(
  args: readonly string[],
  known: Parameters<typeof cliRequest>[1] = {}
): IamRequest[] {
  const region = flag(args, "--region") || GLOBAL;
  const context = { "aws:RequestedRegion": region };
  const values = (name: string) => {
    const index = args.indexOf(name);
    const found: string[] = [];
    for (const value of index < 0 ? [] : args.slice(index + 1)) {
      if (value.startsWith("--")) break;
      found.push(value);
    }
    return found;
  };
  if (args[0] === "opensearch" && args[1] === "describe-domains")
    return values("--domain-names").map((name) => ({
      action: "es:describedomains",
      resource: `arn:aws:es:${region}:${VALUES.ACCOUNT}:domain/${name}`,
      context
    }));
  if (args[0] === "s3api" && args[1] === "delete-objects")
    return (
      JSON.parse(flag(args, "--delete")) as {
        Objects: Array<{ Key: string; VersionId?: string }>;
      }
    ).Objects.flatMap((item) =>
      [
        "s3:deleteobject",
        ...(item.VersionId ? ["s3:deleteobjectversion"] : [])
      ].map((action) => ({
        action,
        resource: `arn:aws:s3:::${flag(args, "--bucket")}/${item.Key}`,
        context
      }))
    );
  return [cliRequest(args, known)];
}

// One request for each action and resource of each `effect` statement of a
// product policy, with the context its condition asks for. A wildcard in a
// resource or condition becomes an app role's environment and name.
function productRequests(
  policy: ReturnType<typeof buildAwsAppRolesPolicy>,
  effect: "Allow" | "Deny"
): IamRequest[] {
  const sample = (pattern: string) =>
    pattern.replace(/\*/g, "radtest-aws-1/radius-app-web-1");
  return policy.Statement.filter((item) => item.Effect === effect).flatMap(
    (statement) => {
      const context: Record<string, string> = {
        "aws:RequestedRegion": GLOBAL
      };
      const condition = (statement.Condition ?? {}) as Record<
        string,
        Record<string, string>
      >;
      for (const [operator, keys] of Object.entries(condition))
        for (const [key, value] of Object.entries(keys)) {
          if (operator !== "ArnLike" && operator !== "StringEquals")
            throw new Error(`No sample value for ${operator}.`);
          context[key] = sample(value);
        }
      return list(statement.Action as string | string[]).flatMap((action) =>
        list(statement.Resource as string | string[]).map((resource) => ({
          action: action.replace(/\*/g, "CreatePolicy"),
          resource: sample(resource),
          context
        }))
      );
    }
  );
}

// What the deploy role's own policies grant while both environments exist.
function deployRoleIdentity(): unknown[] {
  return [
    buildAwsEnvironmentPermissionPolicy(VALUES.MAIN_REGION!),
    buildAwsEnvironmentPermissionPolicy(VALUES.SECOND_REGION!),
    buildAwsAppRolesPolicy(VALUES.ACCOUNT!, Number(VALUES.FIXTURE_REPO_ID))
  ];
}

function request(
  action: string,
  resource: string,
  decision: IamDecision,
  context: Record<string, string> = {}
) {
  return {
    action,
    resource,
    decision,
    context: { "aws:RequestedRegion": GLOBAL, ...context }
  };
}

function inRegion(
  action: string,
  resource: string,
  region: string,
  decision: IamDecision
) {
  return request(action, resource, decision, { "aws:RequestedRegion": region });
}

// The cases `aws iam simulate-custom-policy` was run with on these files
// (see the AWS section of docs/eng/CLOUD_E2E_RUNBOOK.md), with the product's
// policies as the deploy role's own.
const DEPLOY_ROLE_CASES = [
  request("iam:CreateRole", APP_ROLE, "allowed", {
    "iam:PermissionsBoundary": APP_BOUNDARY
  }),
  request("iam:DeleteRole", APP_ROLE, "allowed", {
    "iam:PermissionsBoundary": APP_BOUNDARY
  }),
  request("iam:GetRole", `${IAM}role/${APP_ROLE_NAME}`, "allowed"),
  request("iam:PassRole", APP_ROLE, "allowed", {
    "iam:PassedToService": "pods.eks.amazonaws.com"
  }),
  inRegion(
    "eks:CreatePodIdentityAssociation",
    MAIN_CLUSTER_ARN,
    VALUES.MAIN_REGION!,
    "allowed"
  ),
  inRegion(
    "eks:DeletePodIdentityAssociation",
    MAIN_ASSOCIATION,
    VALUES.MAIN_REGION!,
    "allowed"
  ),
  inRegion("cloudformation:DescribeType", "*", VALUES.MAIN_REGION!, "allowed"),
  inRegion("rds:CreateDBInstance", "*", VALUES.SECOND_REGION!, "allowed"),
  inRegion(
    "elasticache:CreateServerlessCache",
    `arn:aws:elasticache:${VALUES.MAIN_REGION}:${VALUES.ACCOUNT}:serverlesscache:redis-a`,
    VALUES.MAIN_REGION!,
    "allowed"
  ),
  inRegion(
    "elasticache:CreateServerlessCache",
    `arn:aws:elasticache:us-west-2:${VALUES.ACCOUNT}:serverlesscache:redis-a`,
    "us-west-2",
    "implicitDeny"
  ),
  inRegion(
    "es:CreateDomain",
    `arn:aws:es:${VALUES.SECOND_REGION}:${VALUES.ACCOUNT}:domain/search-a`,
    VALUES.SECOND_REGION!,
    "allowed"
  ),
  inRegion("mq:CreateBroker", "*", VALUES.MAIN_REGION!, "allowed"),
  inRegion(
    "ec2:CreateNetworkInterface",
    `arn:aws:ec2:${VALUES.MAIN_REGION}:${VALUES.ACCOUNT}:network-interface/eni-1`,
    VALUES.MAIN_REGION!,
    "allowed"
  ),
  inRegion(
    "ec2:CreateSecurityGroup",
    `arn:aws:ec2:${VALUES.MAIN_REGION}:${VALUES.ACCOUNT}:security-group/sg-1`,
    VALUES.MAIN_REGION!,
    "implicitDeny"
  ),
  inRegion(
    "s3:CreateBucket",
    `arn:aws:s3:::objectstorage-abcdefghijklm-${VALUES.ACCOUNT}-${VALUES.MAIN_REGION}-an`,
    VALUES.MAIN_REGION!,
    "allowed"
  ),
  inRegion(
    "s3:CreateBucket",
    "arn:aws:s3:::other-bucket",
    VALUES.MAIN_REGION!,
    "implicitDeny"
  ),
  request(
    "iam:CreateServiceLinkedRole",
    `${IAM}role/aws-service-role/mq.amazonaws.com/AWSServiceRoleForAmazonMQ`,
    "explicitDeny",
    { "iam:AWSServiceName": "mq.amazonaws.com" }
  ),
  request("iam:CreateRole", APP_ROLE, "explicitDeny"),
  request("iam:CreateRole", APP_ROLE, "explicitDeny", {
    "iam:PermissionsBoundary": `${IAM}policy/radius/apps/42/radtest-aws-1/b`
  }),
  request(
    "iam:CreateRole",
    `${IAM}role/radius/apps/42/radtest-aws-1/radius-app-web-1`,
    "explicitDeny",
    { "iam:PermissionsBoundary": APP_BOUNDARY }
  ),
  request("iam:DeleteRole", `${IAM}role/radius-app-web-1`, "explicitDeny"),
  request("iam:PassRole", APP_ROLE, "explicitDeny", {
    "iam:PassedToService": "ec2.amazonaws.com"
  }),
  request("iam:DeleteRolePermissionsBoundary", APP_ROLE, "explicitDeny", {
    "iam:PermissionsBoundary": APP_BOUNDARY
  }),
  request("iam:CreatePolicy", APP_BOUNDARY, "explicitDeny"),
  request("iam:CreatePolicyVersion", APP_BOUNDARY, "explicitDeny"),
  request("iam:DeletePolicy", APP_BOUNDARY, "explicitDeny"),
  request(
    "iam:PutRolePolicy",
    `${IAM}role/${VALUES.DEPLOY_ROLE}`,
    "explicitDeny"
  ),
  request(
    "iam:CreateServiceLinkedRole",
    `${IAM}role/aws-service-role/rds.amazonaws.com/AWSServiceRoleForRDS`,
    "explicitDeny"
  ),
  inRegion(
    "s3:PutAccountPublicAccessBlock",
    "*",
    VALUES.MAIN_REGION!,
    "explicitDeny"
  ),
  inRegion("rds:CreateDBInstance", "*", "us-west-2", "implicitDeny"),
  inRegion(
    "eks:CreatePodIdentityAssociation",
    `arn:aws:eks:us-west-2:${VALUES.ACCOUNT}:cluster/other`,
    "us-west-2",
    "implicitDeny"
  )
];

// The pinned containers Recipe (resource-types-contrib 581148d9,
// Compute/containers/recipes/aws/bicep/aws-eks-containers.bicep) creates an
// AWS::IAM::Role and an AWS::EKS::PodIdentityAssociation through Cloud
// Control, with the deploy role's credentials. These are the permissions each
// handler lists in AWS's CloudFormation resource schema (`aws cloudformation
// describe-type --type RESOURCE --type-name <type>`). Radius never lists
// either type, so the list handlers are left out. The association's handlers
// also list four iam:*WorkloadIdentity* actions for workload identity
// templates. The Recipe sets none, and the product grants none of them.
const RECIPE_HANDLER_PERMISSIONS: Record<string, readonly string[]> = {
  "AWS::IAM::Role": [
    // create
    "iam:CreateRole",
    "iam:PutRolePolicy",
    "iam:AttachRolePolicy",
    "iam:GetRolePolicy",
    "iam:TagRole",
    "iam:UntagRole",
    "iam:GetRole",
    // read
    "iam:ListAttachedRolePolicies",
    "iam:ListRolePolicies",
    // update
    "iam:UpdateRole",
    "iam:UpdateRoleDescription",
    "iam:UpdateAssumeRolePolicy",
    "iam:DetachRolePolicy",
    "iam:DeleteRolePermissionsBoundary",
    "iam:PutRolePermissionsBoundary",
    "iam:DeleteRolePolicy",
    // delete
    "iam:DeleteRole"
  ],
  "AWS::EKS::PodIdentityAssociation": [
    // create, read, update, and delete
    "eks:CreatePodIdentityAssociation",
    "eks:DescribePodIdentityAssociation",
    "eks:UpdatePodIdentityAssociation",
    "eks:DeletePodIdentityAssociation",
    "eks:TagResource",
    "eks:UntagResource",
    "iam:PassRole",
    "iam:GetRole"
  ]
};

// What Cloud Control's handlers for the aws-eks recipes' other services list
// (`aws cloudformation describe-type`), less what the recipes don't use:
// the Amazon MQ broker's ec2:CreateSecurityGroup (the recipe passes the
// cluster's security group), its route53, ram, and vpc-lattice actions
// (for features the recipe doesn't set), and iam:CreateServiceLinkedRole,
// which the boundary denies, so each service's linked role must already
// exist. The S3 bucket's handler lists many more bucket actions; the
// boundary allows every S3 action on the recipe's buckets only. DocumentDB
// and RDS are `rds:*`, which earlier cases cover.
const RECIPE_SERVICE_HANDLER_PERMISSIONS: Record<string, readonly string[]> = {
  "AWS::ElastiCache::ServerlessCache": [
    "elasticache:CreateServerlessCache",
    "elasticache:DescribeServerlessCaches",
    "elasticache:ModifyServerlessCache",
    "elasticache:DeleteServerlessCache",
    "elasticache:AddTagsToResource",
    "elasticache:ListTagsForResource",
    "elasticache:RemoveTagsFromResource",
    "ec2:CreateTags",
    "ec2:CreateVpcEndpoint",
    "kms:CreateGrant",
    "kms:DescribeKey"
  ],
  "AWS::OpenSearchService::Domain": [
    "es:CreateDomain",
    "es:DescribeDomain",
    "es:DescribeDomainChangeProgress",
    "es:UpdateDomain",
    "es:UpgradeDomain",
    "es:DeleteDomain",
    "es:AddTags",
    "es:ListTags",
    "es:RemoveTags"
  ],
  "AWS::AmazonMQ::Broker": [
    "mq:CreateBroker",
    "mq:CreateTags",
    "mq:CreateUser",
    "mq:DeleteBroker",
    "mq:DeleteTags",
    "mq:DeleteUser",
    "mq:DescribeBroker",
    "mq:DescribeUser",
    "mq:RebootBroker",
    "mq:UpdateBroker",
    "mq:UpdateUser",
    "ec2:CreateNetworkInterface",
    "ec2:CreateNetworkInterfacePermission",
    "ec2:DeleteNetworkInterface",
    "ec2:DeleteNetworkInterfacePermission",
    "ec2:DetachNetworkInterface",
    "ec2:ModifyNetworkInterfaceAttribute",
    "ec2:CreateVpcEndpoint",
    "ec2:DeleteVpcEndpoints",
    "ec2:DescribeSubnets",
    "ec2:DescribeSecurityGroups",
    "ec2:DescribeVpcs",
    "kms:CreateGrant",
    "kms:DescribeKey"
  ],
  "AWS::S3::Bucket": [
    "s3:CreateBucket",
    "s3:PutBucketTagging",
    "s3:PutEncryptionConfiguration",
    "s3:PutBucketPublicAccessBlock",
    "s3:PutBucketOwnershipControls",
    "s3:GetBucketTagging",
    "s3:GetEncryptionConfiguration",
    "s3:ListBucket",
    "s3:DeleteBucket"
  ]
};

// The IAM role actions whose requests carry the role's boundary in
// iam:PermissionsBoundary, from the Service Authorization Reference.
const BOUNDARY_KEY_ACTIONS = new Set([
  "iam:CreateRole",
  "iam:DeleteRole",
  "iam:GetRole",
  "iam:PutRolePolicy",
  "iam:DeleteRolePolicy",
  "iam:AttachRolePolicy",
  "iam:DetachRolePolicy",
  "iam:PutRolePermissionsBoundary",
  "iam:DeleteRolePermissionsBoundary",
  "iam:UpdateRole",
  "iam:UpdateRoleDescription",
  "iam:UpdateAssumeRolePolicy"
]);

// Each handler permission as the Recipe's resources request it on each
// cluster: role actions on the app role at its boundary's path, with that
// boundary, and EKS actions on the cluster or the association in its region.
// Cloud Control also reads the role by name, which IAM checks against the
// role's ARN without its path.
function recipeRequests(): IamRequest[] {
  return CLUSTERS.flatMap(([region, cluster]) =>
    Object.values(RECIPE_HANDLER_PERMISSIONS).flatMap((actions) =>
      actions.flatMap((action): IamRequest[] => {
        if (action.startsWith("eks:")) {
          const eks = `arn:aws:eks:${region}:${VALUES.ACCOUNT}:`;
          return [
            {
              action,
              resource:
                action === "eks:CreatePodIdentityAssociation" ?
                  `${eks}cluster/${cluster}`
                : `${eks}podidentityassociation/${cluster}/a-1`,
              context: { "aws:RequestedRegion": region }
            }
          ];
        }
        const context: Record<string, string> = {
          "aws:RequestedRegion": GLOBAL
        };
        if (BOUNDARY_KEY_ACTIONS.has(action))
          context["iam:PermissionsBoundary"] = APP_BOUNDARY;
        if (action === "iam:PassRole")
          context["iam:PassedToService"] = "pods.eks.amazonaws.com";
        const role = { action, resource: APP_ROLE, context };
        return action === "iam:GetRole" ?
            [role, { ...role, resource: `${IAM}role/${APP_ROLE_NAME}` }]
          : [role];
      })
    )
  );
}

describe("build/cloud-e2e/aws", () => {
  it("parses every file as it is and once rendered, and uses only known placeholders", async () => {
    const files = (await readdir(DIRECTORY)).sort();
    expect(files).toEqual([
      "budget-notifications.json",
      "budget.json",
      "deploy-role-boundary.json",
      "deploy-role-tags.json",
      "deploy-role-trust.json",
      "main-cluster.yaml",
      "second-cluster.yaml",
      "test-role-policy.json",
      "test-role-trust.json"
    ]);
    for (const file of files) {
      const text = await raw(file);
      if (file.endsWith(".json")) expect(() => JSON.parse(text)).not.toThrow();
      else expect(() => parse(text)).not.toThrow();
      expect(render(text)).not.toContain("${");
      // envsubst would also replace a bare $NAME.
      expect(text.replace(/\$\{[A-Z_]+\}/g, "")).not.toContain("$");
      await rendered(file);
    }
  });

  it("tags the deploy role exactly as the product tags a role it creates", async () => {
    expect(await rendered("deploy-role-tags.json")).toEqual([
      { Key: AWS_MANAGED_TAG, Value: "true" },
      { Key: AWS_REPOSITORY_TAG, Value: VALUES.FIXTURE_REPO },
      { Key: AWS_REPOSITORY_ID_TAG, Value: VALUES.FIXTURE_REPO_ID }
    ]);
  });

  it("gives the deploy role the trust policy the product leaves when no environment uses it", async () => {
    const last = `repo:${VALUES.FIXTURE_REPO}:environment:last`;
    expect(await rendered("deploy-role-trust.json")).toEqual(
      removeGitHubTrustSubject(
        buildGitHubTrustPolicy(VALUES.ACCOUNT!, [last]),
        VALUES.ACCOUNT!,
        last
      ).policy
    );
  });

  it("trusts only this repository's main branch for the test role", async () => {
    const trust = await rendered("test-role-trust.json");
    expect(trust.Statement).toHaveLength(1);
    expect(trust.Statement[0].Condition.StringEquals).toEqual({
      "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
      "token.actions.githubusercontent.com:sub":
        "repo:radius-project/ai-extensions:ref:refs/heads/main"
    });
  });

  it("limits the test role's deletes and scaling to what the sweep may touch", async () => {
    const policy = await rendered("test-role-policy.json");
    const statement = (sid: string): Statement =>
      policy.Statement.find((item: Statement) => item.Sid === sid);
    const { ACCOUNT, MAIN_REGION, SECOND_REGION, MAIN_CLUSTER, DEPLOY_ROLE } =
      VALUES;
    expect(list(statement("ScaleAndUpdateMainNodeGroups").Resource)).toEqual(
      AWS_MAIN_NODE_GROUPS.map(
        (name) =>
          `arn:aws:eks:${MAIN_REGION}:${ACCOUNT}:nodegroup/${MAIN_CLUSTER}/${name}/*`
      )
    );
    expect(list(statement("DeployRoleLock").Resource)).toEqual([
      awsLockPolicyArn(ACCOUNT!, DEPLOY_ROLE!)
    ]);
    // Exactly the names the recipes give what they create, in each test
    // region, and nothing else.
    const regions = [MAIN_REGION!, SECOND_REGION!];
    const each = (pattern: (region: string) => string[]) =>
      regions.flatMap(pattern).sort();
    const rds = (region: string, types: string[], prefixes: string[]) =>
      types.flatMap((type) =>
        prefixes.map(
          (prefix) => `arn:aws:rds:${region}:${ACCOUNT}:${type}:${prefix}*`
        )
      );
    const bucket = (region: string) =>
      `arn:aws:s3:::${RECIPE_PREFIX.objectstorage}*-${ACCOUNT}-${region}-an`;
    for (const [sid, expected] of [
      [
        "DeleteRecipeRdsLeftovers",
        each((region) => [
          ...rds(region, ["db", "subgrp", "pg"], [...RDS_RECIPE_PREFIXES]),
          `arn:aws:rds:${region}:${ACCOUNT}:snapshot:rds-snapshot-*`
        ])
      ],
      [
        "DeleteRecipeDocumentDbLeftovers",
        each((region) =>
          rds(
            region,
            ["db", "cluster", "subgrp", "cluster-snapshot"],
            [RECIPE_PREFIX.mongo]
          )
        )
      ],
      [
        "DeleteRecipeCacheLeftovers",
        each((region) => [
          `arn:aws:elasticache:${region}:${ACCOUNT}:serverlesscache:${RECIPE_PREFIX.redis}*`
        ])
      ],
      [
        "DeleteRecipeSearchLeftovers",
        each((region) => [
          `arn:aws:es:${region}:${ACCOUNT}:domain/${RECIPE_PREFIX.search}*`
        ])
      ],
      [
        "DeleteRecipeBrokerLeftovers",
        each((region) => [
          `arn:aws:mq:${region}:${ACCOUNT}:broker:${RECIPE_PREFIX.rabbitmq}*:*`
        ])
      ],
      ["EmptyAndDeleteRecipeBuckets", each((region) => [bucket(region)])],
      ["EmptyRecipeBucketObjects", each((region) => [`${bucket(region)}/*`])]
    ] as const)
      expect({ sid, resources: list(statement(sid).Resource).sort() }).toEqual({
        sid,
        resources: expected
      });
    expect(
      statement("ReadInTestRegions").Condition?.StringEquals?.[
        "aws:RequestedRegion"
      ]
    ).toEqual([MAIN_REGION, SECOND_REGION]);
    const text = JSON.stringify(policy);
    expect(text).not.toContain("us-west-2");
    const oidc = `${IAM}oidc-provider/token.actions.githubusercontent.com`;
    for (const [action, resource, region] of [
      ["iam:CreateRole", APP_ROLE, GLOBAL],
      ["iam:CreateRole", `${IAM}role/${DEPLOY_ROLE}`, GLOBAL],
      ["iam:DeleteRole", `${IAM}role/${DEPLOY_ROLE}`, GLOBAL],
      ["iam:DeleteRole", `${IAM}role/ai-extensions-cloud-e2e`, GLOBAL],
      ["iam:PutRolePermissionsBoundary", APP_ROLE, GLOBAL],
      ["iam:DeleteRolePermissionsBoundary", APP_ROLE, GLOBAL],
      ["iam:CreateOpenIDConnectProvider", oidc, GLOBAL],
      ["iam:DeleteOpenIDConnectProvider", oidc, GLOBAL],
      ["eks:DeleteCluster", MAIN_CLUSTER_ARN, MAIN_REGION],
      [
        "eks:DeleteNodegroup",
        `arn:aws:eks:${MAIN_REGION}:${ACCOUNT}:nodegroup/${MAIN_CLUSTER}/default/${NODEGROUP_ID}`,
        MAIN_REGION
      ],
      [
        "ec2:DeleteVpc",
        `arn:aws:ec2:${MAIN_REGION}:${ACCOUNT}:vpc/vpc-0123456789abcdef0`,
        MAIN_REGION
      ]
    ] as const)
      expect(
        evaluateIam(
          { action, resource, context: { "aws:RequestedRegion": region! } },
          [policy]
        )
      ).toBe("implicitDeny");
  });

  it("lets the test role create, tag, and delete only the fixture repository's app boundaries", async () => {
    const policy = await rendered("test-role-policy.json");
    const owner = (prefix: string, repositoryId = VALUES.FIXTURE_REPO_ID!) => ({
      [`aws:${prefix}/${AWS_MANAGED_TAG}`]: "true",
      [`aws:${prefix}/${AWS_REPOSITORY_ID_TAG}`]: repositoryId
    });
    const decide = (
      action: string,
      resource: string,
      context: Record<string, string> = {},
      statements: unknown[] = policy.Statement
    ) =>
      evaluateIam(
        {
          action,
          resource,
          context: { "aws:RequestedRegion": GLOBAL, ...context }
        },
        [{ ...policy, Statement: statements }]
      );
    // The product tags the boundary it creates with these, and reads it first.
    for (const action of ["iam:CreatePolicy", "iam:TagPolicy"])
      expect(decide(action, APP_BOUNDARY, owner("RequestTag"))).toBe("allowed");
    expect(decide("iam:DeletePolicy", APP_BOUNDARY, owner("ResourceTag"))).toBe(
      "allowed"
    );
    for (const action of ["iam:GetPolicy", "iam:GetPolicyVersion"])
      expect(decide(action, APP_BOUNDARY)).toBe("allowed");
    // The lock policy's grant alone covers none of them.
    const lockOnly = policy.Statement.filter(
      (item: Statement) => item.Sid === "DeployRoleLock"
    );
    expect(
      decide("iam:CreatePolicy", APP_BOUNDARY, owner("RequestTag"), lockOnly)
    ).toBe("implicitDeny");
    expect(
      decide("iam:DeletePolicy", APP_BOUNDARY, owner("ResourceTag"), lockOnly)
    ).toBe("implicitDeny");
    for (const [action, resource, context] of [
      ["iam:CreatePolicy", APP_BOUNDARY, {}],
      ["iam:CreatePolicy", APP_BOUNDARY, owner("RequestTag", "42")],
      [
        "iam:CreatePolicy",
        APP_BOUNDARY,
        {
          [`aws:RequestTag/${AWS_REPOSITORY_ID_TAG}`]: VALUES.FIXTURE_REPO_ID!
        }
      ],
      ["iam:TagPolicy", APP_BOUNDARY, owner("RequestTag", "42")],
      ["iam:DeletePolicy", APP_BOUNDARY, {}],
      ["iam:DeletePolicy", APP_BOUNDARY, owner("ResourceTag", "42")],
      [
        "iam:CreatePolicy",
        `${IAM}policy/radius/apps/42/radtest-aws-1/b`,
        owner("RequestTag")
      ],
      [
        "iam:DeletePolicy",
        `${IAM}policy/ai-extensions-cloud-e2e-deploy-boundary`,
        owner("ResourceTag")
      ],
      ["iam:CreatePolicyVersion", APP_BOUNDARY, owner("ResourceTag")]
    ] as const)
      expect(decide(action, resource, context)).toBe("implicitDeny");
  });

  it("lets the test role delete only the fixture repository's app roles and Pod Identity associations", async () => {
    const policy = await rendered("test-role-policy.json");
    const decide = (action: string, resource: string, region = GLOBAL) =>
      evaluateIam(
        { action, resource, context: { "aws:RequestedRegion": region } },
        [policy]
      );
    for (const action of ["iam:DeleteRolePolicy", "iam:DeleteRole"])
      expect(decide(action, APP_ROLE)).toBe("allowed");
    for (const [region, cluster] of CLUSTERS)
      expect(
        decide(
          "eks:DeletePodIdentityAssociation",
          `arn:aws:eks:${region}:${VALUES.ACCOUNT}:podidentityassociation/${cluster}/a-1`,
          region
        )
      ).toBe("allowed");
    for (const [action, resource] of [
      ["iam:DeleteRole", `${IAM}role/radius/apps/42/radtest-aws-1/web`],
      ["iam:DeleteRole", `${IAM}role/${APP_ROLE_NAME}`],
      ["iam:PutRolePolicy", APP_ROLE]
    ] as const)
      expect(decide(action, resource)).toBe("implicitDeny");
    expect(
      decide(
        "eks:DeletePodIdentityAssociation",
        `arn:aws:eks:us-west-2:${VALUES.ACCOUNT}:podidentityassociation/other/a-1`,
        "us-west-2"
      )
    ).toBe("implicitDeny");
  });

  it("lets the test role delete only recipe resources named the recipes' way, in the test regions", async () => {
    const policy = await rendered("test-role-policy.json");
    const { ACCOUNT, MAIN_REGION, SECOND_REGION } = VALUES;
    const decide = (action: string, resource: string, region: string) =>
      evaluateIam(
        { action, resource, context: { "aws:RequestedRegion": region } },
        [policy]
      );
    const rds = (region: string, type: string, name: string) =>
      `arn:aws:rds:${region}:${ACCOUNT}:${type}:${name}`;
    const bucket = (account: string, region: string) =>
      `arn:aws:s3:::objectstorage-abcdefghijklm-${account}-${region}-an`;
    // Each RDS recipe's instance, subnet group, and parameter group, named
    // as the recipe names them, in both regions.
    for (const prefix of RDS_RECIPE_PREFIXES)
      for (const region of [MAIN_REGION!, SECOND_REGION!])
        for (const [action, type, suffix] of [
          ["rds:DeleteDBInstance", "db", ""],
          ["rds:DeleteDBSubnetGroup", "subgrp", ""],
          ["rds:DeleteDBParameterGroup", "pg", "-16"]
        ] as const) {
          const resource = rds(region, type, `${prefix}abcdefghijklm${suffix}`);
          expect({
            action,
            resource,
            decision: decide(action, resource, region)
          }).toEqual({
            action,
            resource,
            decision: "allowed"
          });
        }
    // A name no recipe gives, such as an earlier guess at PostgreSQL's.
    for (const name of ["postgres-abcdefghijklm", "aurora-abcdefghijklm"])
      expect(
        decide(
          "rds:DeleteDBInstance",
          rds(MAIN_REGION!, "db", name),
          MAIN_REGION!
        )
      ).toBe("implicitDeny");
    for (const [action, resource, region] of [
      [
        "rds:DeleteDBParameterGroup",
        rds(SECOND_REGION!, "pg", "sqlserver-a-16"),
        SECOND_REGION
      ],
      ["rds:DeleteDBInstance", rds(MAIN_REGION!, "db", "mongo-a"), MAIN_REGION],
      [
        "rds:DeleteDBCluster",
        rds(MAIN_REGION!, "cluster", "mongo-a"),
        MAIN_REGION
      ],
      [
        "rds:DeleteDBSubnetGroup",
        rds(MAIN_REGION!, "subgrp", "mongo-a"),
        MAIN_REGION
      ],
      [
        "rds:DeleteDBClusterSnapshot",
        rds(MAIN_REGION!, "cluster-snapshot", "mongo-a-final-20261114-022300"),
        MAIN_REGION
      ],
      [
        "elasticache:DeleteServerlessCache",
        `arn:aws:elasticache:${SECOND_REGION}:${ACCOUNT}:serverlesscache:redis-a`,
        SECOND_REGION
      ],
      [
        "es:DeleteDomain",
        `arn:aws:es:${MAIN_REGION}:${ACCOUNT}:domain/search-a`,
        MAIN_REGION
      ],
      [
        "mq:DeleteBroker",
        `arn:aws:mq:${MAIN_REGION}:${ACCOUNT}:broker:rabbitmq-a:b-1`,
        MAIN_REGION
      ],
      ["s3:DeleteBucket", bucket(ACCOUNT!, MAIN_REGION!), MAIN_REGION],
      [
        "s3:DeleteObjectVersion",
        `${bucket(ACCOUNT!, SECOND_REGION!)}/key`,
        SECOND_REGION
      ],
      [
        "s3:AbortMultipartUpload",
        `${bucket(ACCOUNT!, MAIN_REGION!)}/key`,
        MAIN_REGION
      ]
    ] as const)
      expect({
        action,
        resource,
        decision: decide(action, resource, region!)
      }).toEqual({
        action,
        resource,
        decision: "allowed"
      });
    for (const [action, resource, region] of [
      [
        "rds:DeleteDBCluster",
        rds(MAIN_REGION!, "cluster", "aurora-a"),
        MAIN_REGION
      ],
      [
        "rds:DeleteDBCluster",
        rds("us-west-2", "cluster", "mongo-a"),
        "us-west-2"
      ],
      [
        "rds:DeleteDBInstance",
        rds(MAIN_REGION!, "db", "mariadb-a"),
        MAIN_REGION
      ],
      [
        "elasticache:DeleteServerlessCache",
        `arn:aws:elasticache:${MAIN_REGION}:${ACCOUNT}:serverlesscache:valkey-a`,
        MAIN_REGION
      ],
      [
        "elasticache:DeleteServerlessCache",
        `arn:aws:elasticache:us-west-2:${ACCOUNT}:serverlesscache:redis-a`,
        "us-west-2"
      ],
      [
        "elasticache:DeleteReplicationGroup",
        `arn:aws:elasticache:${MAIN_REGION}:${ACCOUNT}:replicationgroup:redis-a`,
        MAIN_REGION
      ],
      [
        "es:DeleteDomain",
        `arn:aws:es:${MAIN_REGION}:${ACCOUNT}:domain/logs-a`,
        MAIN_REGION
      ],
      [
        "es:DeleteDomain",
        `arn:aws:es:us-west-2:${ACCOUNT}:domain/search-a`,
        "us-west-2"
      ],
      [
        "mq:DeleteBroker",
        `arn:aws:mq:${MAIN_REGION}:${ACCOUNT}:broker:activemq-a:b-1`,
        MAIN_REGION
      ],
      ["s3:DeleteBucket", bucket("999999999999", MAIN_REGION!), MAIN_REGION],
      ["s3:DeleteBucket", bucket(ACCOUNT!, "us-west-2"), "us-west-2"],
      ["s3:DeleteBucket", "arn:aws:s3:::cloud-e2e-state", MAIN_REGION],
      ["s3:PutObject", `${bucket(ACCOUNT!, MAIN_REGION!)}/key`, MAIN_REGION],
      ["s3:PutBucketPolicy", bucket(ACCOUNT!, MAIN_REGION!), MAIN_REGION]
    ] as const)
      expect({
        action,
        resource,
        decision: decide(action, resource, region!)
      }).toEqual({
        action,
        resource,
        decision: "implicitDeny"
      });
  });

  it("keeps the rendered policies within IAM's size limits", async () => {
    // IAM counts a policy's characters without whitespace: an inline role
    // policy may have 10,240, and a managed policy 6,144.
    const size = async (file: string) =>
      JSON.stringify(await rendered(file)).length;
    expect(await size("test-role-policy.json")).toBeLessThanOrEqual(10_240);
    expect(await size("deploy-role-boundary.json")).toBeLessThanOrEqual(6_144);
  });

  it("lets the test role make every AWS call the sweep and its check make", async () => {
    const s = createCleanupScenario();
    await addAwsEnvironment(s, "radtest-aws-aaaa11112222", {
      deployed: true,
      bucketObjects: 2
    });
    await addAwsEnvironment(s, "radtest-aws-bbbb33334444", {
      cluster: "second"
    });
    // The app delete leaves the app role and its Pod Identity association,
    // and an environment that is gone left its app role and boundary.
    s.appDelete.set("radtest-aws-aaaa11112222", "leave");
    s.aws.rds.addSnapshot({
      id: "rds-snapshot-mysql-aaaa11112222",
      region: VALUES.MAIN_REGION!,
      vpcId: MAIN_VPC,
      tags: recipeTags("radtest-aws-aaaa11112222")
    });
    s.aws.rds.addClusterSnapshot({
      id: docdbFinalSnapshot("mongo-aaaa111122220"),
      region: VALUES.MAIN_REGION!,
      vpcId: MAIN_VPC,
      tags: recipeTags("radtest-aws-aaaa11112222")
    });
    addOrphanedAppRole(s, "radtest-aws-cccc55556666");
    const brokers = new Map(
      [...s.aws.mq.brokers.values()].map((item) => [item.id, item.name])
    );
    const roleArns = new Map(
      [...s.aws.roles.values()].map((role) => [role.RoleName, role.Arn])
    );
    const policyTags = new Map(
      [...s.aws.policies.values()].map((item) => [item.Arn, item.Tags])
    );
    s.aws.addNodegroup(VALUES.MAIN_REGION!, VALUES.MAIN_CLUSTER!, "default", {
      minSize: 0,
      maxSize: 2,
      desiredSize: 1
    });
    expect((await runSweep(s)).failures).toEqual([]);
    expect((await runVerify(s)).findings).toEqual([]);
    const policy = await rendered("test-role-policy.json");
    const requests = s.outside.calls
      .filter((call) => call.service === "aws" && call.command !== "--version")
      .flatMap((call) =>
        cliRequests(call.args, { roles: roleArns, policyTags, brokers })
      );
    expect(requests.map((item) => item.action)).toEqual(
      expect.arrayContaining([
        "rds:deletedbinstance",
        "rds:deletedbsnapshot",
        "rds:describedbclusters",
        "rds:describedbclustersnapshots",
        "rds:deletedbcluster",
        "rds:deletedbsubnetgroup",
        "rds:deletedbclustersnapshot",
        "elasticache:describeserverlesscaches",
        "elasticache:listtagsforresource",
        "elasticache:deleteserverlesscache",
        "es:listdomainnames",
        "es:describedomains",
        "es:describedomain",
        "es:listtags",
        "es:deletedomain",
        "mq:listbrokers",
        "mq:describebroker",
        "mq:deletebroker",
        "s3:listallmybuckets",
        "s3:getbuckettagging",
        "s3:listbucketmultipartuploads",
        "s3:abortmultipartupload",
        "s3:listbucketversions",
        "s3:deleteobject",
        "s3:deleteobjectversion",
        "s3:deletebucket",
        "s3:listbucket",
        "eks:updatenodegroupconfig",
        "eks:deleteaccessentry",
        "iam:updateassumerolepolicy",
        "iam:createpolicy",
        "iam:deletepolicy",
        "iam:listpolicies",
        "iam:listroles",
        "iam:listroletags",
        "eks:listpodidentityassociations",
        "eks:describepodidentityassociation"
      ])
    );
    // The product's removal deletes each environment's app boundary, and the
    // sweep deletes the orphaned one.
    expect(
      requests
        .filter(
          (item) =>
            item.action === "iam:deletepolicy" &&
            item.resource.includes(":policy/radius/apps/")
        )
        .map((item) => item.resource.split("/").at(-2))
        .sort()
    ).toEqual([
      "radtest-aws-aaaa11112222",
      "radtest-aws-bbbb33334444",
      "radtest-aws-cccc55556666"
    ]);
    // Each call against the resource it names, in its region.
    expect(
      requests.filter((item) => evaluateIam(item, [policy]) !== "allowed")
    ).toEqual([]);
    // The test role's deletes are limited by resource, so the app role,
    // association, and boundary deletes must name the ones they delete.
    expect(
      requests
        .filter((item) =>
          [
            "iam:deleterole",
            "iam:deletepolicy",
            "eks:deletepodidentityassociation"
          ].includes(item.action)
        )
        .map((item) => item.resource)
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining(":podidentityassociation/"),
        expect.stringMatching(/:role\/radius\/apps\/.*radtest-aws-aaaa/),
        expect.stringMatching(/:role\/radius\/apps\/.*radtest-aws-cccc/),
        expect.stringMatching(/:policy\/radius\/apps\/.*radtest-aws-cccc/)
      ])
    );
  });

  it("lets the test role make every AWS call the journey's checks make", async () => {
    const world = createJourneyWorld();
    const kube = new FakeKubernetes();
    for (const target of [MAIN, SECOND])
      kube.addCluster(`${target.region}/${target.name}`);
    const cluster = world.aws.clusters.get(`${MAIN.region}:${MAIN.name}`);
    if (cluster) cluster.version = "1.34";
    const ports = {
      ...world.ports,
      log: () => {},
      kubernetes: {
        listWorkloads: async (target: { region: string; name: string }) =>
          kube.list(
            `${target.region}/${target.name}`,
            RADIUS_CLEANUP_KINDS,
            WORKLOAD_SELECTOR
          ),
        namespaceExists: async (
          target: { region: string; name: string },
          namespace: string
        ) => kube.namespaceExists(`${target.region}/${target.name}`, namespace),
        listSecrets: async (
          target: { region: string; name: string },
          selector: string
        ) =>
          kube.list(`${target.region}/${target.name}`, ["secrets"], selector),
        // Every desired node is Ready.
        listNodes: async (
          target: { region: string; name: string },
          selector: string
        ) => ({
          items: Array.from(
            {
              length:
                world.aws.clusters
                  .get(`${target.region}:${target.name}`)
                  ?.nodegroups.get(selector.split("=")[1] ?? "")?.desiredSize ??
                0
            },
            () => ({
              status: { conditions: [{ type: "Ready", status: "True" }] }
            })
          )
        })
      }
    };
    const scope = {
      accountId: VALUES.ACCOUNT!,
      repositoryId: Number(VALUES.FIXTURE_REPO_ID),
      deployRoleName: VALUES.DEPLOY_ROLE!,
      clusters: [MAIN, SECOND] as const
    };
    expect(
      await collectAwsPreflightFindings(
        {
          ...scope,
          repository: VALUES.FIXTURE_REPO!,
          application: "cloud-e2e",
          namespace: "default-cloud-e2e",
          environmentPrefix: "radtest-aws-"
        },
        ports
      )
    ).toEqual([]);
    await startAwsNodeGroups(ports, MAIN);
    const environments = [
      liveEnvironment("radtest-aws-run1-main"),
      liveEnvironment("radtest-aws-run1-second", SECOND)
    ];
    for (const count of [0, 1, 2]) {
      const live = environments.slice(0, count);
      if (count > 0) addLiveEnvironment(world, live[count - 1]!);
      expect(await checkAwsFootprint(scope, live, ports)).toEqual([]);
      const { failures } = await checkDeployRoleRegionScope(ports, {
        roleArn: ROLE_ARN,
        testRegions: [MAIN.region, SECOND.region],
        liveRegions: live.map((item) => item.region)
      });
      expect(failures).toEqual([]);
    }
    world.aws.rds.addSnapshot({
      id: "rds-snapshot-mysql-run1main",
      region: MAIN.region,
      instanceId: "mysql-run1main",
      vpcId: MAIN_VPC,
      tags: recipeTags("radtest-aws-run1-main")
    });
    expect(
      (
        await checkAndDeleteFinalSnapshot(ports, {
          scope: {
            region: MAIN.region,
            vpcIds: new Set([MAIN_VPC]),
            prefix: "radtest-aws-"
          },
          instanceId: "mysql-run1main",
          tags: Object.fromEntries(
            recipeTags("radtest-aws-run1-main").map((tag) => [
              tag.Key,
              tag.Value
            ])
          )
        })
      ).failures
    ).toEqual([]);
    await scaleAwsNodeGroupsToZero(ports, MAIN);

    const policy = await rendered("test-role-policy.json");
    const action = (args: readonly string[]) =>
      `${args[0]}:${args[1]?.replace(/-/g, "")}`;
    const actions = [...new Set(world.calls.map(action))].sort();
    expect(actions).toEqual(
      expect.arrayContaining([
        "sts:getcalleridentity",
        "eks:describeaddon",
        "eks:listnodegroups",
        "eks:describeaccessentry",
        "eks:updatenodegroupversion",
        "eks:updatenodegroupconfig",
        "ec2:describelaunchtemplateversions",
        "iam:simulateprincipalpolicy",
        "iam:listpolicies",
        "iam:getpolicy",
        "rds:describedbsnapshots",
        "rds:deletedbsnapshot"
      ])
    );
    const requests = world.calls.flatMap((args) => cliRequests(args));
    expect(
      requests.find((item) => item.action === "iam:simulateprincipalpolicy")
    ).toMatchObject({
      resource: ROLE_ARN,
      context: { "aws:RequestedRegion": GLOBAL }
    });
    expect(
      requests.filter((item) => evaluateIam(item, [policy]) !== "allowed")
    ).toEqual([]);
  });

  it("allows the deploy role every app-role action the product grants it, and nothing it denies", async () => {
    const boundary = await rendered("deploy-role-boundary.json");
    const granted = buildAwsAppRolesPolicy(
      VALUES.ACCOUNT!,
      Number(VALUES.FIXTURE_REPO_ID)
    );
    const allowed = productRequests(granted, "Allow");
    expect(allowed.length).toBeGreaterThan(0);
    for (const request of allowed)
      expect({
        request,
        decision: evaluateIam(request, [granted], boundary)
      }).toEqual({ request, decision: "allowed" });
    for (const request of productRequests(granted, "Deny"))
      expect(evaluateIam(request, [granted], boundary)).toBe("explicitDeny");
  });

  it("allows the deploy role what Cloud Control needs for the pinned containers Recipe", async () => {
    const boundary = await rendered("deploy-role-boundary.json");
    const decisions = recipeRequests().map((request) => ({
      request,
      decision: evaluateIam(request, deployRoleIdentity(), boundary)
    }));
    // Cloud Control removes a boundary only when the Recipe stops setting
    // one, and it always sets one.
    expect(
      decisions.filter(
        ({ request, decision }) =>
          decision !==
          (request.action === "iam:DeleteRolePermissionsBoundary" ?
            "explicitDeny"
          : "allowed")
      )
    ).toEqual([]);
  });

  it.each(DEPLOY_ROLE_CASES)(
    "gives the deploy role $decision for $action on $resource",
    async ({ action, resource, context, decision }) => {
      const boundary = await rendered("deploy-role-boundary.json");
      expect(
        evaluateIam(
          { action, resource, context },
          deployRoleIdentity(),
          boundary
        )
      ).toBe(decision);
    }
  );

  it("allows the deploy role what Cloud Control needs for the aws-eks recipes' services, only in the test regions", async () => {
    const boundary = await rendered("deploy-role-boundary.json");
    const decide = (
      action: string,
      resource: string,
      region: string,
      context: Record<string, string> = {}
    ) =>
      evaluateIam(
        {
          action,
          resource,
          context: { "aws:RequestedRegion": region, ...context }
        },
        deployRoleIdentity(),
        boundary
      );
    const requests = (region: string) =>
      Object.entries(RECIPE_SERVICE_HANDLER_PERMISSIONS).flatMap(
        ([type, actions]) =>
          actions.map((action) => ({
            type,
            action,
            resource:
              action.startsWith("s3:") ?
                `arn:aws:s3:::objectstorage-abcdefghijklm-${VALUES.ACCOUNT}-${region}-an`
              : "*",
            context:
              action.startsWith("kms:") ?
                {
                  "kms:ViaService": `${type === "AWS::AmazonMQ::Broker" ? "mq" : "elasticache"}.${region}.amazonaws.com`
                }
              : ({} as Record<string, string>)
          }))
      );
    for (const [region] of CLUSTERS)
      for (const request of requests(region))
        expect({
          ...request,
          decision: decide(
            request.action,
            request.resource,
            region,
            request.context
          )
        }).toEqual({ ...request, decision: "allowed" });
    for (const request of requests("us-west-2"))
      expect(
        decide(request.action, request.resource, "us-west-2", request.context)
      ).not.toBe("allowed");
    // A bucket the recipe didn't name, or in another account.
    for (const resource of [
      "arn:aws:s3:::cloud-e2e-state",
      `arn:aws:s3:::objectstorage-abcdefghijklm-999999999999-${VALUES.MAIN_REGION}-an`
    ])
      expect(decide("s3:DeleteBucket", resource, VALUES.MAIN_REGION!)).toBe(
        "implicitDeny"
      );
    // The services' linked roles must already exist: the boundary denies
    // creating them.
    for (const service of [
      "elasticache.amazonaws.com",
      "opensearchservice.amazonaws.com",
      "mq.amazonaws.com",
      "rds.amazonaws.com"
    ])
      expect(
        decide(
          "iam:CreateServiceLinkedRole",
          `${IAM}role/aws-service-role/${service}/AWSServiceRole`,
          GLOBAL,
          { "iam:AWSServiceName": service }
        )
      ).toBe("explicitDeny");
  });

  it("limits the deploy role's recipe services to the two test regions", async () => {
    const boundary = await rendered("deploy-role-boundary.json");
    const recipes = boundary.Statement.find(
      (item: Statement) => item.Sid === "RecipeServicesInTestRegions"
    );
    expect(recipes.Condition.StringEquals["aws:RequestedRegion"]).toEqual([
      VALUES.MAIN_REGION,
      VALUES.SECOND_REGION
    ]);
    expect(JSON.stringify(boundary)).not.toContain("us-west-2");
  });

  it("builds the clusters the sweep and the journey expect", async () => {
    const main = await rendered("main-cluster.yaml");
    const second = await rendered("second-cluster.yaml");
    for (const [config, name, region] of [
      [main, VALUES.MAIN_CLUSTER, VALUES.MAIN_REGION],
      [second, VALUES.SECOND_CLUSTER, VALUES.SECOND_REGION]
    ]) {
      expect(config.metadata).toMatchObject({ name, region });
      // The runbook adds a version in standard support at setup time, so a
      // pinned one here would go out of support and give a duplicate key.
      expect(config.metadata.version).toBeUndefined();
      expect(config.accessConfig.authenticationMode).toBe("API");
      expect(config.vpc.clusterEndpoints).toEqual({
        publicAccess: true,
        privateAccess: false
      });
      expect(config.vpc.nat).toEqual({ gateway: "Disable" });
      // Only the listed add-ons, so eksctl never adds metrics-server, which
      // leaves namespace deletes stuck while a cluster has no nodes.
      expect(config.addonsConfig).toEqual({ disableDefaultAddons: true });
      const addons = config.addons.map((addon: { name: string }) => addon.name);
      expect(addons).toEqual(
        expect.arrayContaining(["vpc-cni", "kube-proxy", "coredns"])
      );
      expect(addons).not.toContain("metrics-server");
    }
    expect(main.addons.map((addon: { name: string }) => addon.name)).toContain(
      "eks-pod-identity-agent"
    );
    // The isolated group is added by the runbook, with its own launch template.
    expect(
      main.managedNodeGroups.map((group: { name: string }) => group.name)
    ).toEqual(AWS_MAIN_NODE_GROUPS.filter((name) => name !== "isolated"));
    expect(second.managedNodeGroups).toBeUndefined();
  });

  it("runs the setup runbook's behavior suite in CI", async () => {
    // Steps 1 and 3 of the runbook are executed against stubs in
    // build/scripts/cloud-e2e-aws-runbook_test.sh. If it stops being wired
    // into a workflow it stops running, and nothing else would notice.
    const selftests = await readFile(
      path.resolve(
        DIRECTORY,
        "../../../.github/workflows/extension-selftests.yml"
      ),
      "utf8"
    );

    expect(selftests).toContain("build/scripts/cloud-e2e-aws-runbook_test.sh");
    expect(selftests).toContain("build/scripts/cloud-e2e-aws-runbook*.sh");
  });

  it("budgets $200 for the two test regions with one alert", async () => {
    const budget = await rendered("budget.json");
    expect(budget.BudgetLimit).toEqual({ Amount: "200", Unit: "USD" });
    expect(budget.CostFilters).toEqual({
      Region: [VALUES.MAIN_REGION, VALUES.SECOND_REGION]
    });
    // One alert at actual spend over the budget. Expected spend is near 80%,
    // so an earlier or forecast alert would fire most months.
    expect(await rendered("budget-notifications.json")).toEqual([
      {
        Notification: {
          NotificationType: "ACTUAL",
          ComparisonOperator: "GREATER_THAN",
          Threshold: 100,
          ThresholdType: "PERCENTAGE"
        },
        Subscribers: [
          { SubscriptionType: "EMAIL", Address: VALUES.BUDGET_EMAIL }
        ]
      }
    ]);
  });
});
