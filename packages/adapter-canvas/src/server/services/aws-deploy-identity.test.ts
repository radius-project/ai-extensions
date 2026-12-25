import { describe, expect, it } from "vitest";
import {
  buildAwsAppBoundaryPolicy,
  buildAwsAppRolesPolicy,
  buildAwsAppRolesPolicyName,
  buildGitHubTrustPolicy,
  trustedGitHubSubjects,
  parsePolicyDocument,
  repositoryLessSubjectMessage
} from "@radius-project/core";
import {
  CLUSTER_ACTIVE_WAIT_DELAYS_MS,
  readAwsEnvironmentPolicy,
  removeAwsEnvironmentFromRole,
  repairAwsEnvironmentTrust,
  rollbackAwsSetupChanges,
  setupAwsDeployIdentity,
  type AwsCommandResult,
  type AwsSetupChange,
  type AwsSetupRollbackOutcome,
  type AwsSetupRollbackTarget,
  type AwsDeployIdentityRequest,
  type AwsDeployIdentityRemovalRequest,
  type AwsEnvironmentListing,
  type AwsLockResult,
  type AwsRepositoryIdLookup
} from "./aws-deploy-identity.js";
import {
  awsAppBoundary,
  awsEnvironmentPolicyName
} from "../../aws-deploy-role-name.js";

const ACCOUNT = "123456789012";
const ROLE = "radius-deploy-octo-shop";
const ROLE_ARN = `arn:aws:iam::${ACCOUNT}:role/${ROLE}`;
const OTHER_ROLE_ARN = `arn:aws:iam::${ACCOUNT}:role/${ROLE}-docs`;
const DEV = "repo:octo/shop:environment:dev";
const PROD = "repo:octo/shop:environment:prod";
// The ID-based form a repository without immutable subjects also presents.
const DEV_ID = "repository_owner_id:11:repository_id:22:environment:dev";
// GitHub's ID for octo/shop.
const REPO_ID = 22;
// The tags Radius puts on a role it creates for a repository.
const radiusTags = (repo: string, repoId: number | null) => [
  { Key: "radius-managed", Value: "true" },
  { Key: "radius-repository", Value: repo },
  ...(repoId === null ?
    []
  : [{ Key: "radius-repository-id", Value: String(repoId) }])
];
const POLICY = awsEnvironmentPolicyName(REPO_ID, "dev");
const APP_ROLES_POLICY = buildAwsAppRolesPolicyName(REPO_ID);
const BOUNDARY = awsAppBoundary(ACCOUNT, REPO_ID, "dev");
const NO_BOUNDARY: AwsCommandResult = {
  code: 254,
  stdout: "",
  stderr:
    "An error occurred (NoSuchEntity) when calling the GetPolicy operation"
};

const ok = (stdout: unknown = ""): AwsCommandResult => ({
  code: 0,
  stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout),
  stderr: ""
});
const fail = (stderr: string): AwsCommandResult => ({
  code: 254,
  stdout: "",
  stderr
});

const request: AwsDeployIdentityRequest = {
  repo: "octo/shop",
  repoId: REPO_ID,
  environment: "dev",
  accountId: ACCOUNT,
  region: "us-west-2",
  cluster: "shop",
  roleName: ROLE,
  existingRoleArn: "",
  subjects: [DEV]
};

const ROLE_CREATED_AT = "2026-10-01T00:00:00+00:00";

const unexpectedListing = async (): Promise<never> => {
  throw new Error("unexpected environment listing");
};

// A delete request for `dev` on cluster shop, and the answer for a cluster
// with no access entry for the role.
const removalRequest: AwsDeployIdentityRemovalRequest = {
  repo: "octo/shop",
  repoId: REPO_ID,
  roleArn: ROLE_ARN,
  environment: "dev",
  subjects: [DEV],
  region: "us-west-2",
  cluster: "shop"
};
const NO_ACCESS_ENTRY: AwsCommandResult = {
  code: 254,
  stdout: "",
  stderr:
    "An error occurred (ResourceNotFoundException) when calling DescribeAccessEntry"
};
const entryCreatedAt = (createdAt: string) =>
  ok({ accessEntry: { principalArn: ROLE_ARN, createdAt } });

const managedRole = (subjects: string[]) => ({
  Role: {
    Arn: ROLE_ARN,
    CreateDate: ROLE_CREATED_AT,
    AssumeRolePolicyDocument: buildGitHubTrustPolicy(ACCOUNT, subjects),
    Tags: radiusTags("octo/shop", REPO_ID)
  }
});

// A list answers successive calls in order, repeating its last entry.
type Script = Record<string, AwsCommandResult | AwsCommandResult[]>;

// Answers each `aws` command by its first three words, and throws on any
// command the scenario did not script.
// After a successful trust update, `iam get-role` shows the written trust, as
// IAM does once the write is visible. `staleReads` delays that by that many
// reads, the way an eventually consistent read can.
function fakeAws(
  script: Script,
  lockResult: AwsLockResult = { ok: true },
  { staleReads = 0 }: { staleReads?: number } = {}
) {
  let writtenTrust: unknown = undefined;
  let stale = staleReads;
  const calls: string[][] = [];
  const steps: string[] = [];
  const sleeps: number[] = [];
  // The roles locked, and how many AWS commands had run before each lock.
  const locks: Array<{ roleName: string; after: number }> = [];
  return {
    calls,
    steps,
    sleeps,
    locks,
    ports: {
      listOtherEnvironments: unexpectedListing,
      async acquireLock(role: { accountId: string; roleName: string }) {
        expect(role.accountId).toBe(ACCOUNT);
        locks.push({ roleName: role.roleName, after: calls.length });
        return lockResult;
      },
      async runAws(args: string[]) {
        calls.push(args);
        const key = args.slice(0, 2).join(" ");
        const scripted = script[key];
        const result =
          Array.isArray(scripted) ?
            scripted.length > 1 ?
              scripted.shift()
            : scripted[0]
          : scripted;
        if (!result) throw new Error(`unexpected aws ${args.join(" ")}`);
        if (key === "iam update-assume-role-policy" && result.code === 0) {
          writtenTrust = JSON.parse(
            args[args.indexOf("--policy-document") + 1] ?? "null"
          );
          stale = staleReads;
          return result;
        }
        if (key === "iam get-role" && writtenTrust !== undefined) {
          if (stale > 0) {
            stale -= 1;
            return result;
          }
          const record = JSON.parse(result.stdout || "{}");
          return ok({
            ...record,
            Role: { ...record.Role, AssumeRolePolicyDocument: writtenTrust }
          });
        }
        return result;
      },
      step(text: string) {
        steps.push(text);
      },
      async sleep(milliseconds: number) {
        sleeps.push(milliseconds);
      }
    },
    find(command: string) {
      return calls.find((args) => args.slice(0, 2).join(" ") === command);
    }
  };
}

const freeChecks: Script = {
  "--version": ok("aws-cli/2.17.0 Python/3.11 Darwin/23"),
  "sts get-caller-identity": ok({ Account: ACCOUNT }),
  "eks describe-cluster": ok({
    cluster: {
      status: "ACTIVE",
      accessConfig: { authenticationMode: "API_AND_CONFIG_MAP" }
    }
  }),
  "eks describe-addon": ok({ addon: { status: "ACTIVE" } })
};

const PROVIDER_ARN = `arn:aws:iam::${ACCOUNT}:oidc-provider/token.actions.githubusercontent.com`;

const existingProvider: Script = {
  "iam list-open-id-connect-providers": ok({
    OpenIDConnectProviderList: [{ Arn: PROVIDER_ARN }]
  }),
  "iam get-open-id-connect-provider": ok({
    ClientIDList: ["sts.amazonaws.com"]
  })
};

const happyPath: Script = {
  ...freeChecks,
  "iam get-role": fail("An error occurred (NoSuchEntity) when calling GetRole"),
  "iam list-open-id-connect-providers": ok({ OpenIDConnectProviderList: [] }),
  "iam create-open-id-connect-provider": ok(),
  "iam create-role": ok({ Role: { Arn: ROLE_ARN } }),
  "iam put-role-policy": ok(),
  "iam get-policy": NO_BOUNDARY,
  "iam create-policy": ok({ Policy: { Arn: BOUNDARY.arn } }),
  "eks create-access-entry": ok(),
  "eks associate-access-policy": ok()
};

describe("setupAwsDeployIdentity", () => {
  it.each([
    ["create", happyPath],
    [
      "update",
      {
        ...happyPath,
        ...existingProvider,
        "iam get-role": ok(managedRole([PROD])),
        "iam update-assume-role-policy": ok()
      }
    ]
  ])(
    "doesn't %s the trust when the journal can't be saved",
    async (_label, script) => {
      const aws = fakeAws(script);
      await expect(
        setupAwsDeployIdentity(request, {
          ...aws.ports,
          write: async () => {
            throw new Error("Disk full");
          }
        })
      ).rejects.toThrow("Disk full");
      expect(aws.find("iam create-role")).toBeUndefined();
      expect(aws.find("iam update-assume-role-policy")).toBeUndefined();
    }
  );

  it("creates the provider, role, policy, and cluster access on a fresh account", async () => {
    const aws = fakeAws(happyPath);
    const result = await setupAwsDeployIdentity(request, aws.ports);
    expect(result).toEqual({
      ok: true,
      roleArn: ROLE_ARN,
      roleCreated: true,
      appBoundaryArn: BOUNDARY.arn
    });
    expect(aws.steps).toEqual([
      "✅ AWS CLI 2.17.0 meets the 2.15.3 minimum.",
      "✅ Cluster shop accepts access entries (API_AND_CONFIG_MAP).",
      "✅ Cluster shop runs the EKS Pod Identity Agent.",
      `✅ Created the GitHub identity provider in account ${ACCOUNT}.`,
      `ℹ️ Deploy identity will trust ${DEV}`,
      `✅ Created IAM role ${ROLE}.`,
      `✅ Attached policy ${APP_ROLES_POLICY}, which lets the role create app roles only under a permissions boundary.`,
      `✅ Attached deploy permission policy ${POLICY}, limited to us-west-2.`,
      `✅ Created permissions boundary ${BOUNDARY.arn} for the environment's app roles.`,
      "✅ Granted the role cluster-admin on shop."
    ]);
    const putPolicies = aws.calls.filter(
      (args) => args[1] === "put-role-policy"
    );
    expect(
      putPolicies.map((args) => [
        args[args.indexOf("--policy-name") + 1],
        JSON.parse(args[args.indexOf("--policy-document") + 1] ?? "null")
      ])
    ).toEqual([
      [APP_ROLES_POLICY, buildAwsAppRolesPolicy(ACCOUNT, REPO_ID)],
      [POLICY, expect.anything()]
    ]);
    const createPolicy = aws.find("iam create-policy") ?? [];
    const arg = (name: string) => createPolicy[createPolicy.indexOf(name) + 1];
    expect(arg("--path")).toBe(BOUNDARY.path);
    expect(arg("--policy-name")).toBe(BOUNDARY.name);
    expect(JSON.parse(arg("--policy-document") ?? "null")).toEqual(
      buildAwsAppBoundaryPolicy(ACCOUNT, "us-west-2")
    );
    expect(createPolicy).toEqual(
      expect.arrayContaining([
        "Key=radius-managed,Value=true",
        "Key=radius-repository,Value=octo/shop",
        `Key=radius-repository-id,Value=${REPO_ID}`
      ])
    );
    const createRole = aws.find("iam create-role");
    expect(createRole).toContain("Key=radius-managed,Value=true");
    expect(createRole).toContain("Key=radius-repository,Value=octo/shop");
    expect(createRole).toContain(`Key=radius-repository-id,Value=${REPO_ID}`);
    const trust = parsePolicyDocument(
      JSON.parse(
        createRole?.[createRole.indexOf("--assume-role-policy-document") + 1] ??
          "{}"
      )
    );
    expect(trustedGitHubSubjects(trust, ACCOUNT)).toEqual([DEV]);
    expect(aws.find("eks create-access-entry")).toEqual(
      expect.arrayContaining([
        "--principal-arn",
        ROLE_ARN,
        "--region",
        "us-west-2"
      ])
    );
    const createEntry = aws.find("eks create-access-entry") ?? [];
    expect(createEntry[createEntry.indexOf("--tags") + 1]).toBe(
      "radius-managed=true"
    );
  });

  it("tags the role and access entry it creates with the setup's operation", async () => {
    const aws = fakeAws(happyPath);
    await setupAwsDeployIdentity(
      { ...request, operationId: "op_1" },
      aws.ports
    );
    expect(aws.find("iam create-role")).toContain(
      "Key=radius-operation,Value=op_1"
    );
    const createEntry = aws.find("eks create-access-entry") ?? [];
    expect(createEntry[createEntry.indexOf("--tags") + 1]).toBe(
      "radius-managed=true,radius-operation=op_1"
    );
  });

  it("reuses the Radius-managed role and merges the new subject", async () => {
    const aws = fakeAws({
      ...happyPath,
      "iam get-role": ok(managedRole([PROD])),
      ...existingProvider,
      "iam update-assume-role-policy": ok(),
      "eks create-access-entry": fail("ResourceInUseException: exists"),
      "eks describe-access-entry": entryCreatedAt("2026-10-02T00:00:00Z"),
      "eks associate-access-policy": fail("ResourceInUseException: exists")
    });
    const result = await setupAwsDeployIdentity(request, aws.ports);
    expect(result).toEqual({
      ok: true,
      roleArn: ROLE_ARN,
      roleCreated: false,
      appBoundaryArn: BOUNDARY.arn
    });
    // The entry is newer than the role, so it is the role's own and stays.
    expect(aws.find("eks delete-access-entry")).toBeUndefined();
    expect(aws.steps).toContain(
      `✅ Reusing the Radius-managed IAM role ${ROLE}`
    );
    expect(aws.steps).toContain(
      "ℹ️ Keeping 1 subject(s) already trusted by this role"
    );
    expect(aws.find("iam create-role")).toBeUndefined();
    expect(aws.find("iam create-open-id-connect-provider")).toBeUndefined();
    const update = aws.find("iam update-assume-role-policy") ?? [];
    const merged = parsePolicyDocument(
      JSON.parse(update[update.indexOf("--policy-document") + 1] ?? "{}")
    );
    expect(trustedGitHubSubjects(merged, ACCOUNT)).toEqual([PROD, DEV]);
  });

  it("reuses this repository's role after the repository was renamed", async () => {
    const aws = fakeAws({
      ...happyPath,
      "iam get-role": ok({
        Role: {
          ...managedRole([PROD]).Role,
          Tags: radiusTags("octo/old-shop", REPO_ID)
        }
      }),
      ...existingProvider,
      "iam update-assume-role-policy": ok(),
      "eks create-access-entry": ok(),
      "eks associate-access-policy": ok()
    });
    const result = await setupAwsDeployIdentity(request, aws.ports);
    expect(result).toMatchObject({ ok: true, roleCreated: false });
    expect(aws.steps).toContain(
      `✅ Reusing the Radius-managed IAM role ${ROLE}`
    );
  });

  // Ownership is the repository ID tag alone: a role found by the default
  // name is reused only when it carries this repository's ID.
  it.each([
    [
      "another repository's ID under this repository's name",
      radiusTags("octo/shop", 99),
      `An IAM role named ${ROLE} already exists, but Radius created it for octo/shop (repository ID 99), not for octo/shop (repository ID ${REPO_ID}). That can be a repository that used this name before. No change was made. Choose a different name.`
    ],
    [
      "only the name tag an earlier build wrote",
      radiusTags("octo/shop", null),
      `An IAM role named ${ROLE} already exists, but Radius did not create it for octo/shop. No change was made. Either select that role deliberately with "use an existing role…", or choose a different name.`
    ],
    [
      "this repository's ID without the managed tag",
      [{ Key: "radius-repository-id", Value: String(REPO_ID) }],
      `An IAM role named ${ROLE} already exists, but Radius did not create it for octo/shop. No change was made. Either select that role deliberately with "use an existing role…", or choose a different name.`
    ]
  ])(
    "refuses a role found by name that has %s, before any write",
    async (_label, tags, message) => {
      const aws = fakeAws({
        ...freeChecks,
        "iam get-role": ok({
          Role: { ...managedRole([DEV]).Role, Tags: tags }
        })
      });
      const result = await setupAwsDeployIdentity(request, aws.ports);
      expect(result).toEqual({
        ok: false,
        code: "aws-role-not-radius-managed",
        message,
        created: []
      });
      expect(aws.calls.map((args) => args.slice(0, 2).join(" "))).toEqual([
        "--version",
        "sts get-caller-identity",
        "eks describe-cluster",
        "eks describe-addon",
        "iam get-role"
      ]);
    }
  );

  it("adds to a role an earlier build tagged only by name when it is picked deliberately", async () => {
    const aws = fakeAws({
      ...happyPath,
      ...existingProvider,
      "iam get-role": ok({
        Role: {
          ...managedRole([PROD]).Role,
          Tags: radiusTags("octo/api", null)
        }
      }),
      "iam update-assume-role-policy": ok()
    });
    const result = await setupAwsDeployIdentity(
      { ...request, existingRoleArn: ROLE_ARN },
      aws.ports
    );
    expect(result).toMatchObject({ ok: true, roleCreated: false });
    expect(aws.steps).toContain(`✅ Using the selected IAM role ${ROLE}.`);
  });

  it("trusts every subject the environment may present on a new role", async () => {
    const aws = fakeAws(happyPath);
    const result = await setupAwsDeployIdentity(
      { ...request, subjects: [DEV, DEV_ID] },
      aws.ports
    );
    expect(result).toEqual({
      ok: true,
      roleArn: ROLE_ARN,
      roleCreated: true,
      appBoundaryArn: BOUNDARY.arn
    });
    expect(aws.steps).toContain(
      `ℹ️ Deploy identity will trust ${DEV}, ${DEV_ID}`
    );
    const createRole = aws.find("iam create-role") ?? [];
    const trust = parsePolicyDocument(
      JSON.parse(
        createRole[createRole.indexOf("--assume-role-policy-document") + 1] ??
          "{}"
      )
    );
    expect(trustedGitHubSubjects(trust, ACCOUNT)).toEqual([DEV, DEV_ID]);
  });

  it("adds only the subjects a reused role does not trust yet", async () => {
    const aws = fakeAws({
      ...happyPath,
      "iam get-role": ok(managedRole([PROD, DEV])),
      ...existingProvider,
      "iam update-assume-role-policy": ok()
    });
    const result = await setupAwsDeployIdentity(
      { ...request, subjects: [DEV, DEV_ID] },
      aws.ports
    );
    expect(result).toMatchObject({ ok: true });
    expect(aws.steps).toContain(
      "ℹ️ Keeping 1 subject(s) already trusted by this role"
    );
    const update = aws.find("iam update-assume-role-policy") ?? [];
    const merged = parsePolicyDocument(
      JSON.parse(update[update.indexOf("--policy-document") + 1] ?? "{}")
    );
    expect(trustedGitHubSubjects(merged, ACCOUNT)).toEqual([PROD, DEV, DEV_ID]);
  });

  it("leaves a role that already trusts every subject unchanged", async () => {
    const aws = fakeAws({
      ...happyPath,
      "iam get-role": ok(managedRole([DEV, DEV_ID])),
      ...existingProvider
    });
    const result = await setupAwsDeployIdentity(
      { ...request, subjects: [DEV, DEV_ID] },
      aws.ports
    );
    expect(result).toMatchObject({ ok: true });
    expect(aws.find("iam update-assume-role-policy")).toBeUndefined();
  });

  it("adds to a picked existing role without requiring Radius tags", async () => {
    const aws = fakeAws({
      ...happyPath,
      "iam get-role": ok({
        Role: {
          Arn: `arn:aws:iam::${ACCOUNT}:role/platform-deploy`,
          AssumeRolePolicyDocument: { Statement: [] }
        }
      }),
      "iam update-assume-role-policy": ok()
    });
    const result = await setupAwsDeployIdentity(
      {
        ...request,
        existingRoleArn: `arn:aws:iam::${ACCOUNT}:role/platform-deploy`
      },
      aws.ports
    );
    expect(result).toMatchObject({ ok: true, roleCreated: false });
    expect(aws.steps).toContain(
      "✅ Using the selected IAM role platform-deploy."
    );
    expect(aws.find("iam get-role")).toContain("platform-deploy");
  });

  it("never modifies a same-named role Radius did not create", async () => {
    const aws = fakeAws({
      ...freeChecks,
      "iam get-role": ok({ Role: { Arn: ROLE_ARN, Tags: [] } })
    });
    const result = await setupAwsDeployIdentity(request, aws.ports);
    expect(result).toEqual({
      ok: false,
      code: "aws-role-not-radius-managed",
      message: expect.stringContaining(
        `An IAM role named ${ROLE} already exists, but Radius did not create it for octo/shop. No change was made.`
      ),
      created: []
    });
    expect(aws.calls.map((args) => args[1])).not.toContain(
      "update-assume-role-policy"
    );
  });

  it.each([
    [
      "an old CLI",
      { "--version": ok("aws-cli/2.7.31 Python/3.9") },
      "aws-cli-unsupported",
      "AWS CLI 2.7.31 is installed"
    ],
    [
      "a CLI that cannot run",
      { "--version": fail("spawn aws ENOENT") },
      "aws-cli-unsupported",
      "The AWS CLI executable is not available"
    ],
    [
      "no CLI session",
      {
        "--version": freeChecks["--version"],
        "sts get-caller-identity": fail("Token has expired")
      },
      "aws-verification-failed",
      "The AWS credentials have expired"
    ],
    [
      "a sign-in check that timed out",
      {
        "--version": freeChecks["--version"],
        "sts get-caller-identity": {
          code: 1,
          stdout: "",
          stderr: "",
          timedOut: true
        }
      },
      "aws-verification-failed",
      "The AWS CLI call timed out"
    ],
    [
      "a sign-in check that timed out after printing",
      {
        "--version": freeChecks["--version"],
        "sts get-caller-identity": {
          code: 1,
          stdout: "",
          stderr: "partial",
          timedOut: true
        }
      },
      "aws-verification-failed",
      "The AWS CLI call timed out"
    ],
    [
      "a session in another account",
      {
        "--version": freeChecks["--version"],
        "sts get-caller-identity": ok({ Account: "999988887777" })
      },
      "aws-account-mismatch",
      "signed in to account 999988887777, but the requested account is 123456789012"
    ],
    [
      "a CONFIG_MAP cluster",
      {
        "--version": freeChecks["--version"],
        "sts get-caller-identity": freeChecks["sts get-caller-identity"],
        "eks describe-cluster": ok({
          cluster: {
            status: "ACTIVE",
            accessConfig: { authenticationMode: "CONFIG_MAP" }
          }
        })
      },
      "aws-cluster-config-map",
      "Cluster shop uses CONFIG_MAP authentication"
    ],
    [
      "a cluster that is being deleted",
      {
        "--version": freeChecks["--version"],
        "sts get-caller-identity": freeChecks["sts get-caller-identity"],
        "eks describe-cluster": ok({
          cluster: {
            status: "DELETING",
            accessConfig: { authenticationMode: "API" }
          }
        })
      },
      "aws-cluster-not-active",
      "Cluster shop in us-west-2 is DELETING. Setup needs an ACTIVE cluster"
    ],
    [
      "an unreadable cluster",
      {
        "--version": freeChecks["--version"],
        "sts get-caller-identity": freeChecks["sts get-caller-identity"],
        "eks describe-cluster": fail("ResourceNotFoundException")
      },
      "aws-cluster-unreadable",
      "Could not read EKS cluster shop in us-west-2"
    ]
  ])(
    "stops before writing anything for %s",
    async (_label, script, code, message) => {
      const aws = fakeAws(script);
      const result = await setupAwsDeployIdentity(request, aws.ports);
      expect(result).toMatchObject({
        ok: false,
        code,
        message: expect.stringContaining(message),
        created: []
      });
      expect(aws.sleeps).toEqual([]);
      expect(aws.locks).toEqual([]);
    }
  );

  it("hands over the provider command when the identity cannot create it", async () => {
    const aws = fakeAws({
      ...happyPath,
      "iam create-open-id-connect-provider": fail(
        "AccessDenied: not authorized to perform iam:CreateOpenIDConnectProvider"
      )
    });
    const result = await setupAwsDeployIdentity(request, aws.ports);
    expect(result).toMatchObject({
      ok: false,
      code: "aws-oidc-provider-denied",
      message: expect.stringContaining(
        "aws iam create-open-id-connect-provider --url https://token.actions.githubusercontent.com"
      )
    });
  });

  it("offers the existing-role path when role creation is denied", async () => {
    const aws = fakeAws({
      ...happyPath,
      "iam create-role": fail("AccessDenied: iam:CreateRole")
    });
    const result = await setupAwsDeployIdentity(request, aws.ports);
    expect(result).toMatchObject({
      ok: false,
      code: "aws-role-create-denied",
      message: expect.stringContaining(
        "The signed-in AWS identity is not permitted to create IAM roles."
      )
    });
  });

  it("retries the access entry while EKS cannot see the new role yet", async () => {
    const aws = fakeAws(happyPath);
    let attempts = 0;
    const runAws = aws.ports.runAws;
    aws.ports.runAws = async (args: string[]) => {
      if (args[1] === "create-access-entry" && attempts++ < 2) {
        return fail(
          "An error occurred (InvalidParameterException) when calling the CreateAccessEntry operation: The specified principalArn is invalid: invalid principal"
        );
      }
      return runAws(args);
    };
    const result = await setupAwsDeployIdentity(request, aws.ports);
    expect(result).toMatchObject({ ok: true, roleCreated: true });
    expect(aws.sleeps).toEqual([2000, 4000]);
    expect(aws.steps).toContain(
      `ℹ️ EKS does not see role ${ROLE} yet. Retrying in 2s.`
    );
  });

  it("gives up after the last retry and names what it created", async () => {
    const aws = fakeAws({
      ...happyPath,
      "eks create-access-entry": fail(
        "InvalidParameterException: invalid principal"
      )
    });
    const result = await setupAwsDeployIdentity(request, aws.ports);
    expect(result).toMatchObject({
      ok: false,
      code: "aws-access-entry-failed",
      created: [
        `the GitHub identity provider in account ${ACCOUNT}`,
        `IAM role ${ROLE}`,
        `policy ${APP_ROLES_POLICY} on ${ROLE}`,
        `policy ${POLICY} on ${ROLE}`,
        `permissions boundary ${BOUNDARY.arn}`
      ]
    });
    expect(aws.sleeps).toEqual([2000, 4000, 8000, 15000, 30000]);
  });

  it("does not retry other access entry failures", async () => {
    const aws = fakeAws({
      ...happyPath,
      "eks create-access-entry": fail("AccessDeniedException")
    });
    const result = await setupAwsDeployIdentity(request, aws.ports);
    expect(result).toMatchObject({
      ok: false,
      code: "aws-access-entry-failed"
    });
    expect(aws.sleeps).toEqual([]);
  });

  it("names what it created when a later step fails", async () => {
    const aws = fakeAws({
      ...happyPath,
      "eks associate-access-policy": fail("AccessDeniedException")
    });
    const result = await setupAwsDeployIdentity(request, aws.ports);
    expect(result).toEqual({
      ok: false,
      code: "aws-access-entry-failed",
      message: "Failed to grant cluster-admin on shop: AccessDeniedException",
      created: [
        `the GitHub identity provider in account ${ACCOUNT}`,
        `IAM role ${ROLE}`,
        `policy ${APP_ROLES_POLICY} on ${ROLE}`,
        `policy ${POLICY} on ${ROLE}`,
        `permissions boundary ${BOUNDARY.arn}`,
        `access entry for ${ROLE} on shop`
      ]
    });
  });

  it.each([
    ["not-an-arn", "aws-role-invalid"],
    ["arn:aws:iam::999988887777:role/other", "aws-role-wrong-account"]
  ])("rejects the picked role %s", async (existingRoleArn, code) => {
    const aws = fakeAws(freeChecks);
    const result = await setupAwsDeployIdentity(
      { ...request, existingRoleArn },
      aws.ports
    );
    expect(result).toMatchObject({ ok: false, code });
  });

  it("reports a picked role that does not exist", async () => {
    const aws = fakeAws({
      ...freeChecks,
      "iam get-role": fail("NoSuchEntity")
    });
    const result = await setupAwsDeployIdentity(
      { ...request, existingRoleArn: `arn:aws:iam::${ACCOUNT}:role/gone` },
      aws.ports
    );
    expect(result).toMatchObject({ ok: false, code: "aws-role-missing" });
  });

  it("refuses a picked role Radius created for another repository", async () => {
    const other = `arn:aws:iam::${ACCOUNT}:role/radius-deploy-octo-api`;
    const aws = fakeAws({
      ...freeChecks,
      "iam get-role": ok({
        Role: {
          Arn: other,
          AssumeRolePolicyDocument: buildGitHubTrustPolicy(ACCOUNT, [
            "repo:octo/api:environment:dev"
          ]),
          Tags: [
            { Key: "Radius-Managed", Value: "true" },
            { Key: "radius-repository", Value: "octo/api" },
            { Key: "radius-repository-id", Value: "33" }
          ]
        }
      })
    });
    const result = await setupAwsDeployIdentity(
      { ...request, existingRoleArn: other },
      aws.ports
    );
    expect(result).toEqual({
      ok: false,
      code: "aws-role-other-repository",
      message:
        "Radius created IAM role radius-deploy-octo-api for octo/api (repository ID 33), so it cannot be used for octo/shop (repository ID 22). Nothing was changed. Pick another role or let Radius create one.",
      created: []
    });
    expect(aws.calls.map((args) => args.slice(0, 2).join(" "))).toEqual([
      "--version",
      "sts get-caller-identity",
      "eks describe-cluster",
      "eks describe-addon",
      "iam get-role"
    ]);
  });

  it("accepts a picked role Radius created for this repository under its old name", async () => {
    const aws = fakeAws({
      ...freeChecks,
      ...existingProvider,
      "iam get-role": ok({
        Role: {
          ...managedRole([PROD]).Role,
          Tags: radiusTags("octo/old-shop", REPO_ID)
        }
      }),
      "iam update-assume-role-policy": ok(),
      "iam put-role-policy": ok(),
      "iam get-policy": NO_BOUNDARY,
      "iam create-policy": ok(),
      "eks create-access-entry": ok(),
      "eks associate-access-policy": ok()
    });
    const result = await setupAwsDeployIdentity(
      { ...request, existingRoleArn: ROLE_ARN },
      aws.ports
    );
    expect(result).toMatchObject({ ok: true, roleCreated: false });
  });
});

describe("setupAwsDeployIdentity failure paths", () => {
  const raw = (
    stdout: string,
    code: number | string = 0
  ): AwsCommandResult => ({ code, stdout, stderr: "" });
  const managedRoleWithout = (
    patch: Record<string, unknown>
  ): AwsCommandResult => ok({ Role: { ...managedRole([DEV]).Role, ...patch } });

  it.each<[string, Script, string, string]>([
    [
      "the CLI exits non-zero after printing a supported version",
      { "--version": raw("aws-cli/2.17.0 Python/3.11", 1) },
      "aws-cli-unsupported",
      "AWS CLI verification failed."
    ],
    [
      "the CLI session answers no readable account",
      {
        "--version": freeChecks["--version"],
        "sts get-caller-identity": raw("not json")
      },
      "aws-identity-invalid",
      "did not return a valid account ID"
    ],
    [
      "the cluster reports no access configuration",
      {
        "--version": freeChecks["--version"],
        "sts get-caller-identity": freeChecks["sts get-caller-identity"],
        "eks describe-cluster": ok({ cluster: { status: "ACTIVE" } })
      },
      "aws-cluster-config-map",
      "shop"
    ],
    [
      "the role cannot be read for a reason other than its absence",
      { ...freeChecks, "iam get-role": raw("", 254) },
      "aws-role-unreadable",
      `Could not read IAM role ${ROLE}: no output`
    ],
    [
      "the identity providers cannot be listed",
      {
        ...happyPath,
        "iam list-open-id-connect-providers": fail("Throttling")
      },
      "aws-oidc-provider-unreadable",
      "Throttling"
    ],
    [
      "the identity provider cannot be created",
      {
        ...happyPath,
        "iam create-open-id-connect-provider": fail("LimitExceeded")
      },
      "aws-oidc-provider-failed",
      "LimitExceeded"
    ],
    [
      "the identity is denied creating the identity provider",
      {
        ...happyPath,
        "iam create-open-id-connect-provider": fail("AccessDenied")
      },
      "aws-oidc-provider-denied",
      "Ask an IAM administrator to run"
    ],
    [
      "the role cannot be created",
      { ...happyPath, "iam create-role": fail("MalformedPolicyDocument") },
      "aws-role-create-failed",
      `Failed to create IAM role ${ROLE}: MalformedPolicyDocument`
    ],
    [
      "the existing role's trust policy is unreadable",
      {
        ...happyPath,
        "iam get-role": managedRoleWithout({
          AssumeRolePolicyDocument: "{not json"
        })
      },
      "aws-role-trust-unreadable",
      `Could not read the trust policy of IAM role ${ROLE}`
    ],
    [
      "the existing role's trust cannot be updated",
      {
        ...happyPath,
        "iam get-role": ok(managedRole([PROD])),
        "iam update-assume-role-policy": fail("AccessDenied")
      },
      "aws-role-trust-denied",
      "Failed to update the role's trust policy: AccessDenied"
    ],
    [
      "the app-roles policy cannot be attached",
      {
        ...happyPath,
        "iam put-role-policy": fail("MalformedPolicyDocument: bad")
      },
      "aws-role-policy-failed",
      `Failed to put policy ${APP_ROLES_POLICY} on IAM role ${ROLE}: MalformedPolicyDocument`
    ],
    [
      "the deploy permission policy cannot be attached",
      {
        ...happyPath,
        "iam put-role-policy": [ok(), fail("MalformedPolicyDocument: bad")]
      },
      "aws-role-policy-failed",
      `Failed to put policy ${POLICY} on IAM role ${ROLE}: MalformedPolicyDocument`
    ]
  ])("fails when %s", async (_label, script, code, message) => {
    const aws = fakeAws(script);
    const result = await setupAwsDeployIdentity(request, aws.ports);
    expect(result).toMatchObject({ ok: false, code });
    expect(!result.ok && result.message).toContain(message);
  });

  describe("a role at IAM's size limits", () => {
    it.each([[[DEV]], [[DEV, DEV_ID]]])(
      "reports a full trust policy with next steps and writes nothing else (subjects %j)",
      async (subjects) => {
        const aws = fakeAws({
          ...happyPath,
          "iam get-role": ok(managedRole([PROD])),
          ...existingProvider,
          "iam update-assume-role-policy": fail(
            "An error occurred (LimitExceeded) when calling the UpdateAssumeRolePolicy operation: Cannot exceed quota for ACLSizePerRole: 2048"
          )
        });
        const result = await setupAwsDeployIdentity(
          { ...request, subjects },
          aws.ports
        );
        expect(result).toMatchObject({
          ok: false,
          code: "aws-role-limit-exceeded",
          created: []
        });
        const message = !result.ok ? result.message : "";
        expect(message).toContain(
          `IAM role ${ROLE} cannot trust another environment`
        );
        expect(message).toContain("ACLSizePerRole: 2048");
        expect(message).toContain(
          "Delete an environment that no longer uses this role"
        );
        expect(message).toContain("choose another role");
        expect(message).toContain(
          '"Role trust policy length" quota (up to 8,192 characters)'
        );
        expect(aws.find("iam put-role-policy")).toBeUndefined();
      }
    );

    it("reports full inline policies after naming the trust it already added", async () => {
      const aws = fakeAws({
        ...happyPath,
        "iam get-role": ok(managedRole([PROD])),
        ...existingProvider,
        "iam update-assume-role-policy": ok(),
        "iam put-role-policy": fail(
          "An error occurred (LimitExceeded) when calling the PutRolePolicy operation: Maximum policy size of 10240 bytes exceeded for role radius-deploy-octo-shop"
        )
      });
      const result = await setupAwsDeployIdentity(request, aws.ports);
      expect(result).toMatchObject({
        ok: false,
        code: "aws-role-limit-exceeded",
        created: [`trust for ${DEV} on ${ROLE}`]
      });
      const message = !result.ok ? result.message : "";
      expect(message).toContain(
        `IAM role ${ROLE} has reached the 10,240-character inline-policy limit`
      );
      expect(message).toContain(
        "10,240-character inline-policy limit, which cannot be raised"
      );
      expect(message).toContain("about 14 environments");
      expect(message).toContain("Maximum policy size of 10240 bytes exceeded");
      expect(message).toContain(
        "Delete an unused environment or choose another role."
      );
      expect(aws.find("eks create-access-entry")).toBeUndefined();
    });
  });

  describe("an access entry that already exists", () => {
    const inUse = fail(
      "ResourceInUseException: The specified access entry resource is already in use on this cluster."
    );

    it("replaces the entry left by an earlier role when setup created the role", async () => {
      const aws = fakeAws({
        ...happyPath,
        "eks create-access-entry": [inUse, ok()],
        "eks delete-access-entry": ok()
      });
      const result = await setupAwsDeployIdentity(request, aws.ports);
      expect(result).toEqual({
        ok: true,
        roleArn: ROLE_ARN,
        roleCreated: true,
        appBoundaryArn: BOUNDARY.arn
      });
      expect(aws.find("eks describe-access-entry")).toBeUndefined();
      expect(aws.find("eks delete-access-entry")).toEqual(
        expect.arrayContaining([
          "--principal-arn",
          ROLE_ARN,
          "--region",
          "us-west-2"
        ])
      );
      expect(
        aws.calls.filter((args) => args[1] === "create-access-entry")
      ).toHaveLength(2);
      expect(aws.steps).toContain(
        `ℹ️ Deleted the access entry on shop left by an earlier IAM role named ${ROLE}.`
      );
      expect(aws.steps.at(-1)).toBe(
        "✅ Granted the role cluster-admin on shop."
      );
    });

    it("replaces an entry older than an existing role", async () => {
      const aws = fakeAws({
        ...happyPath,
        "iam get-role": ok(managedRole([DEV])),
        ...existingProvider,
        "eks create-access-entry": [inUse, ok()],
        "eks describe-access-entry": entryCreatedAt("2026-09-01T00:00:00.000Z"),
        "eks delete-access-entry": ok()
      });
      const result = await setupAwsDeployIdentity(request, aws.ports);
      expect(result).toMatchObject({ ok: true, roleCreated: false });
      expect(aws.find("eks delete-access-entry")).toBeDefined();
      expect(aws.steps).toContain(
        `ℹ️ Deleted the access entry on shop left by an earlier IAM role named ${ROLE}.`
      );
    });

    it.each([
      ["the entry cannot be read", fail("AccessDeniedException")],
      ["the entry has no creation time", ok({ accessEntry: {} })]
    ])("does not report success when %s", async (_label, describeEntry) => {
      const aws = fakeAws({
        ...happyPath,
        "iam get-role": ok(managedRole([DEV])),
        ...existingProvider,
        "eks create-access-entry": inUse,
        "eks describe-access-entry": describeEntry
      });
      const result = await setupAwsDeployIdentity(request, aws.ports);
      expect(result).toMatchObject({
        ok: false,
        code: "aws-access-entry-unverified"
      });
      expect(!result.ok && result.message).toContain(
        `aws eks delete-access-entry --cluster-name shop --principal-arn ${ROLE_ARN} --region us-west-2`
      );
      expect(aws.find("eks delete-access-entry")).toBeUndefined();
      expect(aws.find("eks associate-access-policy")).toBeUndefined();
    });

    it("does not report success when a role without a creation time finds an entry", async () => {
      const role = managedRole([DEV]);
      const aws = fakeAws({
        ...happyPath,
        "iam get-role": ok({ Role: { ...role.Role, CreateDate: undefined } }),
        ...existingProvider,
        "eks create-access-entry": inUse,
        "eks describe-access-entry": entryCreatedAt("2026-10-02T00:00:00Z")
      });
      expect(await setupAwsDeployIdentity(request, aws.ports)).toMatchObject({
        ok: false,
        code: "aws-access-entry-unverified"
      });
    });

    it("stops when the stale entry cannot be deleted", async () => {
      const aws = fakeAws({
        ...happyPath,
        "eks create-access-entry": inUse,
        "eks delete-access-entry": fail("AccessDeniedException: denied")
      });
      const result = await setupAwsDeployIdentity(request, aws.ports);
      expect(result).toMatchObject({
        ok: false,
        code: "aws-access-entry-failed"
      });
      expect(!result.ok && result.message).toContain(
        `left by an earlier IAM role named ${ROLE}, and Radius could not delete it: AccessDeniedException: denied`
      );
    });

    it("stops when an entry is still in use after the stale one was deleted", async () => {
      const aws = fakeAws({
        ...happyPath,
        "eks create-access-entry": inUse,
        "eks delete-access-entry": ok()
      });
      const result = await setupAwsDeployIdentity(request, aws.ports);
      expect(result).toMatchObject({
        ok: false,
        code: "aws-access-entry-failed"
      });
      expect(aws.find("eks associate-access-policy")).toBeUndefined();
    });
  });

  it("does not write the role's trust when it already trusts the environment", async () => {
    const aws = fakeAws({
      ...happyPath,
      "iam get-role": ok(managedRole([DEV]))
    });
    const result = await setupAwsDeployIdentity(request, aws.ports);
    expect(result).toEqual({
      ok: true,
      roleArn: ROLE_ARN,
      roleCreated: false,
      appBoundaryArn: BOUNDARY.arn
    });
    expect(aws.find("iam update-assume-role-policy")).toBeUndefined();
  });

  it("derives the role ARN when IAM does not report one", async () => {
    const created = fakeAws({ ...happyPath, "iam create-role": ok({}) });
    expect(await setupAwsDeployIdentity(request, created.ports)).toMatchObject({
      ok: true,
      roleArn: ROLE_ARN
    });
    const reused = fakeAws({
      ...happyPath,
      "iam get-role": managedRoleWithout({ Arn: undefined })
    });
    expect(await setupAwsDeployIdentity(request, reused.ports)).toMatchObject({
      ok: true,
      roleArn: ROLE_ARN
    });
  });
});

describe("setupAwsDeployIdentity safety gates", () => {
  const MUTATIONS = new Set([
    "create-open-id-connect-provider",
    "create-role",
    "update-assume-role-policy",
    "put-role-policy",
    "create-policy",
    "create-access-entry",
    "associate-access-policy"
  ]);
  const writes = (calls: string[][]): string[] =>
    calls.map((args) => args[1]).filter((command) => MUTATIONS.has(command));

  it.each(["us-gov-west-1", "cn-north-1"])(
    "refuses region %s before running the AWS CLI",
    async (region) => {
      const aws = fakeAws({});
      const result = await setupAwsDeployIdentity(
        { ...request, region },
        aws.ports
      );
      expect(result).toMatchObject({
        ok: false,
        code: "aws-partition-unsupported",
        created: []
      });
      expect(aws.calls).toEqual([]);
    }
  );

  it("refuses a picked role outside the commercial partition", async () => {
    const aws = fakeAws(freeChecks);
    const result = await setupAwsDeployIdentity(
      {
        ...request,
        existingRoleArn: `arn:aws-us-gov:iam::${ACCOUNT}:role/${ROLE}`
      },
      aws.ports
    );
    expect(result).toMatchObject({
      ok: false,
      code: "aws-partition-unsupported"
    });
    expect(writes(aws.calls)).toEqual([]);
  });

  it("reads an existing role's trust before creating the identity provider", async () => {
    const aws = fakeAws({
      ...happyPath,
      "iam get-role": ok({
        Role: { ...managedRole([DEV]).Role, AssumeRolePolicyDocument: "{bad" }
      })
    });
    const result = await setupAwsDeployIdentity(request, aws.ports);
    expect(result).toMatchObject({
      ok: false,
      code: "aws-role-trust-unreadable",
      created: []
    });
    expect(writes(aws.calls)).toEqual([]);
    expect(aws.find("iam list-open-id-connect-providers")).toBeUndefined();
  });

  it.each([
    ["empty output", ok("")],
    ["malformed output", ok("not json")],
    ["no provider list", ok({ Providers: [] })]
  ])(
    "stops on an unreadable provider inventory with %s",
    async (_label, answer) => {
      const aws = fakeAws({
        ...happyPath,
        "iam list-open-id-connect-providers": answer
      });
      const result = await setupAwsDeployIdentity(request, aws.ports);
      expect(result).toMatchObject({
        ok: false,
        code: "aws-oidc-provider-unreadable"
      });
      expect(writes(aws.calls)).toEqual([]);
    }
  );

  it("changes nothing when IAM answers with no role", async () => {
    const removal = fakeAws({
      "--version": freeChecks["--version"],
      "sts get-caller-identity": ok({ Account: ACCOUNT }),
      "iam get-role": ok({})
    });
    expect(
      await removeAwsEnvironmentFromRole(removalRequest, {
        ...removal.ports,
        listOtherEnvironments: unexpectedListing
      })
    ).toMatchObject({ ok: false });
    expect(removal.calls).toHaveLength(3);
  });

  it("does not claim a provider another setup created first", async () => {
    const aws = fakeAws({
      ...happyPath,
      "iam create-open-id-connect-provider": fail("EntityAlreadyExists")
    });
    const result = await setupAwsDeployIdentity(request, aws.ports);
    expect(result).toMatchObject({ ok: true });
    const failing = fakeAws({
      ...happyPath,
      "iam create-open-id-connect-provider": fail("EntityAlreadyExists"),
      "iam put-role-policy": fail("MalformedPolicyDocument")
    });
    expect(await setupAwsDeployIdentity(request, failing.ports)).toMatchObject({
      ok: false,
      created: [`IAM role ${ROLE}`]
    });
  });

  it("recognizes only this account's GitHub provider", async () => {
    const aws = fakeAws({
      ...happyPath,
      "iam list-open-id-connect-providers": ok({
        OpenIDConnectProviderList: [
          {
            Arn: "arn:aws:iam::999988887777:oidc-provider/token.actions.githubusercontent.com"
          },
          { Arn: `${PROVIDER_ARN}/enterprise` }
        ]
      })
    });
    await setupAwsDeployIdentity(request, aws.ports);
    expect(aws.find("iam create-open-id-connect-provider")).toBeDefined();
  });

  it.each([
    [
      "does not accept GitHub's AWS audience",
      ok({ ClientIDList: ["custom"] }),
      "aws-oidc-provider-audience"
    ],
    ["cannot be read", fail("AccessDenied"), "aws-oidc-provider-unreadable"],
    ["answers no client list", ok({}), "aws-oidc-provider-unreadable"]
  ])("stops when the existing provider %s", async (_label, answer, code) => {
    const aws = fakeAws({
      ...happyPath,
      ...existingProvider,
      "iam get-open-id-connect-provider": answer
    });
    const result = await setupAwsDeployIdentity(request, aws.ports);
    expect(result).toMatchObject({ ok: false, code, created: [] });
    expect(writes(aws.calls)).toEqual([]);
    if (code === "aws-oidc-provider-audience") {
      expect(!result.ok && result.message).toContain(
        `aws iam add-client-id-to-open-id-connect-provider --open-id-connect-provider-arn ${PROVIDER_ARN} --client-id sts.amazonaws.com`
      );
    }
  });

  it("trusts the environment on a picked role that restricts the subject with two operators", async () => {
    const restricted = {
      Effect: "Allow",
      Principal: { Federated: PROVIDER_ARN },
      Action: "sts:AssumeRoleWithWebIdentity",
      Condition: {
        StringEquals: {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": PROD
        },
        StringLike: { "token.actions.githubusercontent.com:sub": PROD }
      }
    };
    const aws = fakeAws({
      ...happyPath,
      ...existingProvider,
      "iam get-role": ok({
        Role: {
          Arn: ROLE_ARN,
          AssumeRolePolicyDocument: {
            Version: "2012-10-17",
            Statement: [restricted]
          }
        }
      }),
      "iam update-assume-role-policy": ok()
    });
    const result = await setupAwsDeployIdentity(
      { ...request, existingRoleArn: ROLE_ARN },
      aws.ports
    );
    expect(result).toMatchObject({ ok: true });
    const update = aws.find("iam update-assume-role-policy") ?? [];
    const written = JSON.parse(
      update[update.indexOf("--policy-document") + 1] ?? "{}"
    );
    expect(written.Statement).toEqual([
      restricted,
      {
        Effect: "Allow",
        Principal: { Federated: PROVIDER_ARN },
        Action: "sts:AssumeRoleWithWebIdentity",
        Condition: {
          StringEquals: {
            "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
            "token.actions.githubusercontent.com:sub": [DEV]
          }
        }
      }
    ]);
  });

  it("adds trust to a picked role whose existing statement uses another audience", async () => {
    const picked = {
      Role: {
        Arn: ROLE_ARN,
        AssumeRolePolicyDocument: {
          Version: "2012-10-17",
          Statement: [
            {
              Effect: "Allow",
              Principal: { Federated: PROVIDER_ARN },
              Action: "sts:AssumeRoleWithWebIdentity",
              Condition: {
                StringEquals: {
                  "token.actions.githubusercontent.com:aud": "custom",
                  "token.actions.githubusercontent.com:sub": DEV
                }
              }
            }
          ]
        }
      }
    };
    const aws = fakeAws({
      ...happyPath,
      ...existingProvider,
      "iam get-role": ok(picked),
      "iam update-assume-role-policy": ok()
    });
    const result = await setupAwsDeployIdentity(
      { ...request, existingRoleArn: ROLE_ARN },
      aws.ports
    );
    expect(result).toMatchObject({ ok: true });
    const update = aws.find("iam update-assume-role-policy") ?? [];
    const written = JSON.parse(
      update[update.indexOf("--policy-document") + 1] ?? "{}"
    );
    expect(written.Statement).toHaveLength(2);
    expect(written.Statement[1].Condition.StringEquals).toEqual({
      "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
      "token.actions.githubusercontent.com:sub": [DEV]
    });
  });
});

describe("removeAwsEnvironmentFromRole", () => {
  const removal = removalRequest;
  const KEPT = [`IAM role ${ROLE}`, "the account's GitHub identity provider"];
  const ENTRY = `the access entry for ${ROLE} on shop`;
  const BY_HAND = `If nothing else uses it, run: aws eks delete-access-entry --cluster-name shop --principal-arn ${ROLE_ARN} --region us-west-2`;
  const OTHER_REPO = "repo:octo/other:environment:dev";
  const signedIn: Script = {
    "--version": freeChecks["--version"],
    "sts get-caller-identity": ok({ Account: ACCOUNT }),
    "eks describe-access-entry": NO_ACCESS_ENTRY,
    "iam list-role-policies": ok({ PolicyNames: [] }),
    "iam get-policy": NO_BOUNDARY
  };
  const taggedEntry: Script = {
    "eks describe-access-entry": ok({
      accessEntry: {
        principalArn: ROLE_ARN,
        tags: { "radius-managed": "true" }
      }
    })
  };
  const prod = {
    name: "prod",
    accountId: ACCOUNT,
    region: "us-east-1",
    cluster: "storefront",
    roleArn: ROLE_ARN,
    trustSubjects: [PROD]
  };

  function remove(
    aws: ReturnType<typeof fakeAws>,
    listing: AwsEnvironmentListing | null = null,
    request: Partial<typeof removal> = {}
  ) {
    return removeAwsEnvironmentFromRole(
      { ...removal, ...request },
      {
        ...aws.ports,
        listOtherEnvironments: listing ? async () => listing : unexpectedListing
      }
    );
  }

  function writtenTrust(aws: ReturnType<typeof fakeAws>) {
    const update = aws.find("iam update-assume-role-policy") ?? [];
    return parsePolicyDocument(
      JSON.parse(update[update.indexOf("--policy-document") + 1] ?? "{}")
    );
  }

  it.each([REPO_ID, 123456789012])(
    "removes only this environment's subject and policy for repository %i",
    async (repoId) => {
      const policyName = awsEnvironmentPolicyName(repoId, "dev");
      const { Role: role } = managedRole([DEV, PROD]);
      const aws = fakeAws({
        ...signedIn,
        "iam get-role": ok({
          Role: { ...role, Tags: radiusTags("octo/shop", repoId) }
        }),
        "iam update-assume-role-policy": ok(),
        "iam delete-role-policy": ok()
      });
      expect(await remove(aws, null, { repoId })).toEqual({
        ok: true,
        removed: [`trust subject ${DEV}`, `policy ${policyName}`],
        kept: KEPT,
        warnings: []
      });
      expect(trustedGitHubSubjects(writtenTrust(aws), ACCOUNT)).toEqual([PROD]);
      expect(aws.calls.map((args) => args[1])).not.toContain("delete-role");
      expect(
        aws.calls
          .filter((args) => args[1] === "delete-role-policy")
          .map((args) => args[args.indexOf("--policy-name") + 1])
      ).toEqual([policyName]);
    }
  );

  it("removes every subject the environment recorded in one update", async () => {
    const aws = fakeAws({
      ...signedIn,
      "iam get-role": ok(managedRole([DEV, PROD, DEV_ID])),
      "iam update-assume-role-policy": ok(),
      "iam delete-role-policy": ok()
    });
    const result = await remove(aws, null, { subjects: [DEV, DEV_ID] });
    expect(result).toMatchObject({
      ok: true,
      removed: [
        `trust subject ${DEV}`,
        `trust subject ${DEV_ID}`,
        `policy ${POLICY}`
      ]
    });
    expect(
      aws.calls.filter((args) => args[1] === "update-assume-role-policy")
    ).toHaveLength(1);
    expect(trustedGitHubSubjects(writtenTrust(aws), ACCOUNT)).toEqual([PROD]);
  });

  it.each([
    [ok(), `Removed policy ${POLICY}. `],
    [fail("NoSuchEntity"), ""]
  ])(
    "says what is still there when the trust update fails after deleting the policy: %j",
    async (deletion, prefix) => {
      const aws = fakeAws({
        ...signedIn,
        "iam delete-role-policy": deletion,
        "iam get-role": ok(managedRole([DEV_ID, PROD])),
        "iam update-assume-role-policy": fail("AccessDenied")
      });
      expect(await remove(aws, null, { subjects: [DEV, DEV_ID] })).toEqual({
        ok: false,
        message: `${prefix}Could not update the trust policy of IAM role ${ROLE} (AccessDenied). Trust subjects were retained so deletion can be retried.`
      });
      expect(aws.find("iam delete-role-policy")).toContain(POLICY);
    }
  );

  it("retains trust evidence when the policy delete fails", async () => {
    const aws = fakeAws({
      ...signedIn,
      "iam get-role": ok(managedRole([DEV, PROD])),
      "iam update-assume-role-policy": ok(),
      "iam delete-role-policy": fail("AccessDenied")
    });
    expect(await remove(aws)).toEqual({
      ok: false,
      message: `Failed to delete policy ${POLICY} from ${ROLE}: AccessDenied. Trust subjects were retained so deletion can be retried.`
    });
    expect(aws.find("iam update-assume-role-policy")).toBeUndefined();
  });

  it("removes only what is still there on a retry", async () => {
    const aws = fakeAws({
      ...signedIn,
      "iam get-role": ok(managedRole([PROD])),
      "iam delete-role-policy": ok()
    });
    expect(await remove(aws)).toMatchObject({
      ok: true,
      removed: [`policy ${POLICY}`]
    });
    expect(aws.find("iam update-assume-role-policy")).toBeUndefined();
  });

  it("warns that a role already gone held nothing, and continues", async () => {
    const aws = fakeAws({
      ...signedIn,
      "iam get-role": fail("NoSuchEntity")
    });
    expect(await remove(aws)).toEqual({
      ok: true,
      removed: [],
      kept: [],
      warnings: [
        `IAM role ${ROLE} was already gone, so there was nothing to remove from it.`
      ]
    });
  });

  // EKS keeps an access entry after its role is deleted. It grants nothing,
  // since a role created later with the same name is a new principal.
  describe("when the role is already gone", () => {
    const GONE = `IAM role ${ROLE} was already gone, so there was nothing to remove from it.`;
    const ORPHAN = `It grants nothing now that the role is gone. To remove it, run: aws eks delete-access-entry --cluster-name shop --principal-arn ${ROLE_ARN} --region us-west-2`;
    const roleGone: Script = {
      ...signedIn,
      "iam get-role": fail("NoSuchEntity")
    };

    it("removes the entry setup tagged on the environment's cluster", async () => {
      const aws = fakeAws({
        ...roleGone,
        ...taggedEntry,
        "eks delete-access-entry": ok()
      });
      expect(await remove(aws)).toEqual({
        ok: true,
        removed: [`access entry for ${ROLE} on shop`],
        kept: [],
        warnings: [GONE]
      });
      expect(aws.find("eks delete-access-entry")).toContain(ROLE_ARN);
    });

    it.each([
      [
        "it has no Radius tag",
        ok({ accessEntry: { tags: {} } }),
        `Kept ${ENTRY}, because it doesn't have the Radius tag. ${ORPHAN}`
      ],
      [
        "it can't be read",
        fail("AccessDeniedException"),
        `Kept ${ENTRY}, because Radius couldn't read it (AccessDeniedException). ${ORPHAN}`
      ]
    ])(
      "keeps the entry and says how to remove it when %s",
      async (_label, described, warning) => {
        const aws = fakeAws({
          ...roleGone,
          "eks describe-access-entry": described
        });
        expect(await remove(aws)).toEqual({
          ok: true,
          removed: [],
          kept: [],
          warnings: [GONE, warning]
        });
        expect(aws.find("eks delete-access-entry")).toBeUndefined();
      }
    );

    it("doesn't look for an entry when the environment recorded no cluster", async () => {
      const aws = fakeAws(roleGone);
      await remove(aws, null, { cluster: "" });
      expect(aws.find("eks describe-access-entry")).toBeUndefined();
    });

    it("says the entry is still there when deleting it fails", async () => {
      const aws = fakeAws({
        ...roleGone,
        ...taggedEntry,
        "eks delete-access-entry": fail("AccessDeniedException")
      });
      expect(await remove(aws)).toEqual({
        ok: false,
        message: `Could not delete ${ENTRY} (AccessDeniedException). Nothing was removed. Still there: ${ENTRY}. Retry removes what's still there.`
      });
    });
  });

  describe("a subject other environments or repositories present too", () => {
    const SHARED = "repository_id:22";
    const sharedWarning = (subject: string) =>
      `Kept trust subject ${subject}, because it doesn't name one repository and the environment dev, so other environments or repositories may present it too. If nothing else needs it, remove it from the role's trust policy by hand.`;

    it.each([
      ["has no environment", SHARED],
      ["has no repository", "repository_owner:octo:environment:dev"],
      ["names another environment", "repo:octo/shop:environment:prod"],
      ["is a wildcard", "repo:octo/shop:environment:*"]
    ])(
      "keeps a trusted subject that %s, and warns",
      async (_label, subject) => {
        const aws = fakeAws({
          ...signedIn,
          "iam get-role": ok(managedRole([DEV, subject])),
          "iam update-assume-role-policy": ok(),
          "iam delete-role-policy": ok()
        });
        const result = await remove(aws, null, { subjects: [DEV, subject] });
        expect(result).toMatchObject({
          ok: true,
          removed: [`trust subject ${DEV}`, `policy ${POLICY}`],
          warnings: [sharedWarning(subject)]
        });
        expect(trustedGitHubSubjects(writtenTrust(aws), ACCOUNT)).toEqual([
          subject
        ]);
      }
    );

    it("doesn't change the trust or warn about a shared subject the role doesn't trust", async () => {
      const aws = fakeAws({
        ...signedIn,
        "iam get-role": ok(managedRole([PROD])),
        "iam delete-role-policy": ok()
      });
      expect(await remove(aws, null, { subjects: [SHARED] })).toMatchObject({
        ok: true,
        removed: [`policy ${POLICY}`],
        warnings: []
      });
      expect(aws.find("iam update-assume-role-policy")).toBeUndefined();
    });

    it("removes a subject from before a rename that names this environment", async () => {
      const renamed = "repo:octo/old-shop:environment:DEV";
      const aws = fakeAws({
        ...signedIn,
        "iam get-role": ok(managedRole([renamed, PROD])),
        "iam update-assume-role-policy": ok(),
        "iam delete-role-policy": ok()
      });
      expect(await remove(aws, null, { subjects: [renamed] })).toMatchObject({
        ok: true,
        removed: [`trust subject ${renamed}`, `policy ${POLICY}`]
      });
    });

    it("names only this environment's subjects to remove by hand when the trust policy is unreadable", async () => {
      const aws = fakeAws({
        ...signedIn,
        "iam get-role": ok({
          Role: { Arn: ROLE_ARN, AssumeRolePolicyDocument: "{not json" }
        })
      });
      const result = await remove(aws, null, { subjects: [SHARED] });
      expect(!result.ok && result.message).toMatch(
        new RegExp(`retry, or by hand delete its policy ${POLICY}\\.$`)
      );
    });
  });

  it("stops without writing and names what to remove by hand when the trust policy is unreadable", async () => {
    const aws = fakeAws({
      ...signedIn,
      "iam get-role": ok({
        Role: { Arn: ROLE_ARN, AssumeRolePolicyDocument: "{not json" }
      })
    });
    const result = await remove(aws, null, { subjects: [DEV, DEV_ID] });
    expect(result).toMatchObject({ ok: false });
    expect(!result.ok && result.message).toMatch(
      new RegExp(
        `^Could not read the trust policy of IAM role ${ROLE} \\(.+\\)\\. Nothing was changed\\.`
      )
    );
    expect(!result.ok && result.message).toContain(
      `by hand remove ${DEV}, ${DEV_ID} from its trust policy and delete its policy ${POLICY}.`
    );
    expect(aws.calls.map((args) => args.slice(0, 2).join(" "))).toEqual([
      "--version",
      "sts get-caller-identity",
      "iam get-role"
    ]);
  });

  it.each([
    ["signed in to another account", ok({ Account: "999988887777" })],
    ["not signed in", fail("Unable to locate credentials")],
    ["answering no account", ok("not json")]
  ])("changes nothing when the CLI session is %s", async (_label, identity) => {
    const aws = fakeAws({
      "--version": freeChecks["--version"],
      "sts get-caller-identity": identity,
      "iam get-role": ok(managedRole([DEV]))
    });
    expect(await remove(aws)).toMatchObject({ ok: false });
    expect(aws.calls.map((args) => args.slice(0, 2).join(" "))).toEqual([
      "--version",
      "sts get-caller-identity"
    ]);
  });

  it.each([
    ["a role in another account", `arn:aws:iam::999988887777:role/${ROLE}`],
    ["a differently named role", `arn:aws:iam::${ACCOUNT}:role/other`],
    ["no role ARN", undefined],
    ["a malformed role ARN", "role/radius-deploy-octo-shop"]
  ])("changes nothing when IAM returns %s", async (_label, arn) => {
    const aws = fakeAws({
      ...signedIn,
      "iam get-role": ok({ Role: { ...managedRole([DEV]).Role, Arn: arn } })
    });
    expect(await remove(aws)).toMatchObject({ ok: false });
    expect(aws.calls.map((args) => args.slice(0, 2).join(" "))).toEqual([
      "--version",
      "sts get-caller-identity",
      "iam get-role"
    ]);
  });

  it("accepts the role ARN IAM returns with a path and different case", async () => {
    const aws = fakeAws({
      ...signedIn,
      "iam get-role": ok({
        Role: {
          ...managedRole([PROD]).Role,
          Arn: `arn:aws:iam::${ACCOUNT}:role/team/${ROLE.toUpperCase()}`
        }
      }),
      "iam delete-role-policy": ok()
    });
    expect(await remove(aws)).toMatchObject({ ok: true });
  });

  it("refuses a role outside the commercial partition without calling AWS", async () => {
    const aws = fakeAws({});
    expect(
      await remove(aws, null, {
        roleArn: `arn:aws-us-gov:iam::${ACCOUNT}:role/${ROLE}`
      })
    ).toMatchObject({ ok: false });
    expect(aws.calls).toEqual([]);
  });

  it("treats a missing policy as already removed", async () => {
    const aws = fakeAws({
      ...signedIn,
      "iam get-role": ok(managedRole([PROD])),
      "iam delete-role-policy": fail("NoSuchEntity")
    });
    expect(await remove(aws)).toMatchObject({ ok: true, removed: [] });
  });

  it("changes nothing when the role is unreadable", async () => {
    const aws = fakeAws({
      ...signedIn,
      "iam get-role": fail("AccessDenied")
    });
    expect(await remove(aws)).toEqual({
      ok: false,
      message: `Could not read IAM role ${ROLE} (AccessDenied). Nothing was changed.`
    });
  });

  it("refuses a value that is not a role ARN", async () => {
    const aws = fakeAws({});
    expect(await remove(aws, null, { roleArn: "" })).toMatchObject({
      ok: false
    });
    expect(aws.calls).toEqual([]);
  });

  describe("the access entry", () => {
    const lastEnvironment: Script = {
      ...signedIn,
      ...taggedEntry,
      "iam get-role": ok(managedRole([DEV, PROD])),
      "iam update-assume-role-policy": ok(),
      "iam delete-role-policy": ok(),
      "eks delete-access-entry": ok()
    };

    it("removes a tagged entry that no other environment or repository uses", async () => {
      const aws = fakeAws(lastEnvironment);
      expect(await remove(aws, { ok: true, environments: [prod] })).toEqual({
        ok: true,
        removed: [
          `trust subject ${DEV}`,
          `policy ${POLICY}`,
          `access entry for ${ROLE} on shop`
        ],
        kept: KEPT,
        warnings: []
      });
      expect(aws.find("eks delete-access-entry")).toEqual([
        "eks",
        "delete-access-entry",
        "--cluster-name",
        "shop",
        "--principal-arn",
        ROLE_ARN,
        "--region",
        "us-west-2"
      ]);
    });

    it("removes the entry when the last environment leaves only the deny statement", async () => {
      const aws = fakeAws({
        ...lastEnvironment,
        "iam get-role": ok(managedRole([DEV]))
      });
      expect(await remove(aws, { ok: true, environments: [] })).toMatchObject({
        ok: true,
        removed: expect.arrayContaining([`access entry for ${ROLE} on shop`])
      });
    });

    it("addresses the entry by the role ARN IAM returns", async () => {
      const pathArn = `arn:aws:iam::${ACCOUNT}:role/team/${ROLE}`;
      const aws = fakeAws({
        ...lastEnvironment,
        "iam get-role": ok({
          Role: { ...managedRole([DEV]).Role, Arn: pathArn }
        })
      });
      await remove(aws, { ok: true, environments: [] });
      const deleteEntry = aws.find("eks delete-access-entry") ?? [];
      expect(deleteEntry[deleteEntry.indexOf("--principal-arn") + 1]).toBe(
        pathArn
      );
    });

    it.each([
      ["the same cluster", prod.accountId, "us-west-2", "shop"],
      ["the same cluster named in another case", ACCOUNT, "US-WEST-2", "Shop"],
      ["a cluster with no recorded account", "", "us-west-2", "shop"],
      ["a cluster with no recorded region", ACCOUNT, "", "shop"]
    ])(
      "keeps the entry while another environment uses %s",
      async (_label, accountId, region, cluster) => {
        const aws = fakeAws(lastEnvironment);
        const result = await remove(aws, {
          ok: true,
          environments: [{ ...prod, accountId, region, cluster }]
        });
        expect(result).toMatchObject({
          ok: true,
          kept: [
            ...KEPT,
            `${ENTRY}, because environment prod still uses this role on that cluster`
          ]
        });
        expect(aws.find("eks delete-access-entry")).toBeUndefined();
      }
    );

    it("names every environment that still uses the cluster", async () => {
      const aws = fakeAws(lastEnvironment);
      const onShop = { ...prod, region: "us-west-2", cluster: "shop" };
      const result = await remove(aws, {
        ok: true,
        environments: [onShop, { ...onShop, name: "qa" }]
      });
      expect(result.ok && result.kept).toContain(
        `${ENTRY}, because environments prod, qa still use this role on that cluster`
      );
    });

    it.each([
      [
        "the role named in another case",
        `arn:aws:iam::${ACCOUNT}:role/${ROLE.toUpperCase()}`,
        "this role on that cluster"
      ],
      [
        "the role under a path",
        `arn:aws:iam::${ACCOUNT}:role/team/${ROLE}`,
        "this role on that cluster"
      ],
      ["no role", "", "that cluster with an AWS_ROLE_ARN Radius can't read"],
      [
        "a role ARN Radius can't read",
        ROLE,
        "that cluster with an AWS_ROLE_ARN Radius can't read"
      ]
    ])(
      "keeps the entry while another environment on the cluster records %s",
      async (_label, roleArn, reason) => {
        const aws = fakeAws({
          ...lastEnvironment,
          "iam get-role": ok(managedRole([DEV]))
        });
        const result = await remove(aws, {
          ok: true,
          environments: [
            { ...prod, region: "us-west-2", cluster: "shop", roleArn }
          ]
        });
        expect(result.ok && result.kept).toContain(
          `${ENTRY}, because environment prod still uses ${reason}`
        );
        expect(aws.find("eks delete-access-entry")).toBeUndefined();
      }
    );

    it("names the environments that use this role before those whose role Radius can't read", async () => {
      const aws = fakeAws(lastEnvironment);
      const onShop = { ...prod, region: "us-west-2", cluster: "shop" };
      const result = await remove(aws, {
        ok: true,
        environments: [{ ...onShop, name: "qa", roleArn: "" }, onShop]
      });
      expect(result.ok && result.kept).toContain(
        `${ENTRY}, because environment prod still uses this role on that cluster`
      );
    });

    it.each([
      ["another role", `arn:aws:iam::${ACCOUNT}:role/${ROLE}-docs`],
      [
        "a role of this name in another account",
        `arn:aws:iam::210987654321:role/${ROLE}`
      ],
      [
        "a role of this name in another partition",
        `arn:aws-us-gov:iam::${ACCOUNT}:role/${ROLE}`
      ]
    ])(
      "removes the entry when the other environment on the cluster uses %s",
      async (_label, roleArn) => {
        const aws = fakeAws({
          ...lastEnvironment,
          "iam get-role": ok(managedRole([DEV]))
        });
        const result = await remove(aws, {
          ok: true,
          environments: [
            { ...prod, region: "us-west-2", cluster: "shop", roleArn }
          ]
        });
        expect(result).toMatchObject({
          ok: true,
          removed: expect.arrayContaining([`access entry for ${ROLE} on shop`])
        });
        expect(aws.find("eks delete-access-entry")).toBeDefined();
      }
    );

    it("keeps the entry while the role still trusts an environment on the cluster that uses another role", async () => {
      const aws = fakeAws(lastEnvironment);
      const result = await remove(aws, {
        ok: true,
        environments: [
          {
            ...prod,
            cluster: "shop",
            region: "us-west-2",
            roleArn: OTHER_ROLE_ARN
          }
        ]
      });
      expect(result.ok && result.kept).toContain(
        `${ENTRY}, because the role's trust policy still lets in environment prod, which uses that cluster with another deploy role. ${BY_HAND}`
      );
      expect(aws.find("eks delete-access-entry")).toBeUndefined();
    });

    it("names only the environments on the cluster with another role that the role still trusts", async () => {
      const QA = "repo:octo/shop:environment:qa";
      const aws = fakeAws({
        ...lastEnvironment,
        "iam get-role": ok(managedRole([DEV, PROD, QA]))
      });
      const onShop = {
        ...prod,
        cluster: "shop",
        region: "us-west-2",
        roleArn: OTHER_ROLE_ARN
      };
      const result = await remove(aws, {
        ok: true,
        environments: [
          onShop,
          { ...onShop, name: "qa", trustSubjects: [QA] },
          {
            ...onShop,
            name: "test",
            trustSubjects: ["repo:octo/shop:environment:test"]
          }
        ]
      });
      expect(result.ok && result.kept).toContain(
        `${ENTRY}, because the role's trust policy still lets in environments prod, qa, which use that cluster with another deploy role. ${BY_HAND}`
      );
    });

    it.each([
      ["another role", OTHER_ROLE_ARN],
      ["a role ARN Radius can't read", ROLE]
    ])(
      "removes the entry while the role still trusts an environment on another cluster with %s",
      async (_label, roleArn) => {
        const aws = fakeAws(lastEnvironment);
        const result = await remove(aws, {
          ok: true,
          environments: [{ ...prod, roleArn }]
        });
        expect(result).toMatchObject({
          ok: true,
          removed: expect.arrayContaining([`access entry for ${ROLE} on shop`])
        });
      }
    );

    it.each([
      [
        "a subject from another repository",
        managedRole([DEV, PROD, OTHER_REPO]),
        [prod]
      ],
      [
        "a subject an older environment did not record",
        managedRole([DEV, PROD]),
        [{ ...prod, trustSubjects: [] }]
      ],
      [
        "another principal",
        {
          Role: {
            ...managedRole([DEV]).Role,
            AssumeRolePolicyDocument: {
              Version: "2012-10-17",
              Statement: [
                ...buildGitHubTrustPolicy(ACCOUNT, [DEV]).Statement,
                {
                  Effect: "Allow",
                  Principal: { Service: "ec2.amazonaws.com" },
                  Action: "sts:AssumeRole"
                }
              ]
            }
          }
        },
        []
      ]
    ])(
      "keeps the entry while the trust lets in %s",
      async (_label, role, environments) => {
        const aws = fakeAws({ ...lastEnvironment, "iam get-role": ok(role) });
        const result = await remove(aws, { ok: true, environments });
        expect(result.ok && result.kept).toContain(
          `${ENTRY}, because the role's trust policy lets in more than this repository's other environments. ${BY_HAND}`
        );
        expect(aws.find("eks delete-access-entry")).toBeUndefined();
      }
    );

    it.each([
      ["has no tags", { accessEntry: { principalArn: ROLE_ARN } }],
      [
        "is tagged by someone else",
        { accessEntry: { tags: { "radius-managed": "false" } } }
      ],
      ["answers no entry", {}]
    ])(
      "keeps an entry that %s, without reading the environments",
      async (_label, described) => {
        const aws = fakeAws({
          ...lastEnvironment,
          "eks describe-access-entry": ok(described)
        });
        const result = await remove(aws);
        expect(result.ok && result.kept).toContain(
          `${ENTRY}, because it doesn't have the Radius tag. Entries created before Radius tagged them are kept too. ${BY_HAND}`
        );
        expect(aws.find("eks delete-access-entry")).toBeUndefined();
      }
    );

    it.each([
      ["a picked role with no tags", { Arn: ROLE_ARN }],
      [
        "a role Radius created for another repository with this name",
        { Arn: ROLE_ARN, Tags: radiusTags("octo/shop", 99) }
      ],
      [
        "a role an earlier build tagged only by name",
        { Arn: ROLE_ARN, Tags: radiusTags("octo/shop", null) }
      ]
    ])("never touches the entry of %s", async (_label, role) => {
      const aws = fakeAws({
        ...lastEnvironment,
        "iam get-role": ok({
          Role: {
            ...role,
            AssumeRolePolicyDocument: buildGitHubTrustPolicy(ACCOUNT, [DEV])
          }
        })
      });
      const result = await remove(aws);
      expect(result.ok && result.kept).toContain(
        `any access entry for ${ROLE} on shop, because Radius didn't create this role for octo/shop, and other repositories may use it`
      );
      expect(
        aws.calls.filter((args) => args[0] === "eks").map((args) => args[1])
      ).toEqual([]);
    });

    it("never touches the entry of a picked role whose environment recorded no cluster", async () => {
      const aws = fakeAws({
        ...lastEnvironment,
        "iam get-role": ok({
          Role: {
            Arn: ROLE_ARN,
            AssumeRolePolicyDocument: buildGitHubTrustPolicy(ACCOUNT, [DEV])
          }
        })
      });
      const result = await remove(aws, null, { cluster: "" });
      expect(result.ok && result.kept).toContain(
        `any access entry for ${ROLE}, because Radius didn't create this role for octo/shop, and other repositories may use it`
      );
    });

    it.each([
      ["cluster", { cluster: "" }],
      ["region", { region: " " }]
    ])(
      "keeps the entry and warns when the environment recorded no %s",
      async (_label, request) => {
        const aws = fakeAws(lastEnvironment);
        expect(await remove(aws, null, request)).toMatchObject({
          ok: true,
          warnings: [
            `Kept any access entry for ${ROLE}, because this environment doesn't record its cluster. Remove it in the EKS console if nothing else uses it.`
          ]
        });
        expect(aws.find("eks describe-access-entry")).toBeUndefined();
      }
    );

    it("keeps the entry and warns when it can't be read", async () => {
      const aws = fakeAws({
        ...lastEnvironment,
        "eks describe-access-entry": fail("AccessDeniedException")
      });
      expect(await remove(aws)).toMatchObject({
        ok: true,
        warnings: [
          `Kept ${ENTRY}, because Radius couldn't read it (AccessDeniedException). ${BY_HAND}`
        ]
      });
    });

    it("keeps the entry and warns when the environments can't be read", async () => {
      const aws = fakeAws(lastEnvironment);
      expect(
        await remove(aws, { ok: false, reason: "HTTP 403" })
      ).toMatchObject({
        ok: true,
        warnings: [
          `Kept ${ENTRY}, because Radius couldn't read this repository's environments (HTTP 403). ${BY_HAND}`
        ]
      });
      expect(aws.find("eks delete-access-entry")).toBeUndefined();
    });

    it("reports nothing about an entry that doesn't exist", async () => {
      const aws = fakeAws({
        ...lastEnvironment,
        ...signedIn
      });
      expect(await remove(aws)).toEqual({
        ok: true,
        removed: [`trust subject ${DEV}`, `policy ${POLICY}`],
        kept: KEPT,
        warnings: []
      });
    });

    it("treats an entry deleted meanwhile as gone", async () => {
      const aws = fakeAws({
        ...lastEnvironment,
        "eks delete-access-entry": fail("ResourceNotFoundException")
      });
      expect(await remove(aws, { ok: true, environments: [prod] })).toEqual({
        ok: true,
        removed: [`trust subject ${DEV}`, `policy ${POLICY}`],
        kept: KEPT,
        warnings: []
      });
    });

    it("says what is still there when the entry delete fails", async () => {
      const aws = fakeAws({
        ...lastEnvironment,
        "eks delete-access-entry": fail("AccessDeniedException")
      });
      expect(await remove(aws, { ok: true, environments: [prod] })).toEqual({
        ok: false,
        message: `Could not delete ${ENTRY} (AccessDeniedException). Removed trust subject ${DEV}, policy ${POLICY}. Still there: ${ENTRY}. Retry removes what's still there.`
      });
    });
  });
});

describe("deploy identity lock order", () => {
  const LOCK_DENIED: AwsLockResult = {
    ok: false,
    code: "aws-lock-denied",
    message: "not allowed iam:CreatePolicy"
  };

  it("locks the role after the read-only checks and before reading its trust policy", async () => {
    const aws = fakeAws(happyPath);
    await setupAwsDeployIdentity(request, aws.ports);
    expect(aws.locks).toEqual([{ roleName: ROLE, after: 4 }]);
    expect(
      aws.calls.slice(0, 4).map((args) => args.slice(0, 2).join(" "))
    ).toEqual([
      "--version",
      "sts get-caller-identity",
      "eks describe-cluster",
      "eks describe-addon"
    ]);
    expect(aws.calls[4]?.slice(0, 2)).toEqual(["iam", "get-role"]);
  });

  it("locks the picked role by its own name", async () => {
    const aws = fakeAws({
      ...happyPath,
      "iam get-role": ok({
        Role: {
          Arn: `arn:aws:iam::${ACCOUNT}:role/platform/team-deployer`,
          AssumeRolePolicyDocument: buildGitHubTrustPolicy(ACCOUNT, [PROD])
        }
      }),
      ...existingProvider,
      "iam update-assume-role-policy": ok()
    });
    await setupAwsDeployIdentity(
      {
        ...request,
        existingRoleArn: `arn:aws:iam::${ACCOUNT}:role/platform/team-deployer`
      },
      aws.ports
    );
    expect(aws.locks.map(({ roleName }) => roleName)).toEqual([
      "team-deployer"
    ]);
  });

  it("stops with nothing created when the lock cannot be taken", async () => {
    const aws = fakeAws(happyPath, LOCK_DENIED);
    const result = await setupAwsDeployIdentity(request, aws.ports);
    expect(result).toEqual({
      ok: false,
      code: "aws-lock-denied",
      message: "not allowed iam:CreatePolicy",
      created: []
    });
    expect(aws.calls).toHaveLength(4);
  });

  it.each([
    ["the CLI is too old", { "--version": ok("aws-cli/2.7.0 Python/3") }],
    [
      "the session is in another account",
      { "sts get-caller-identity": ok({ Account: "999999999999" }) }
    ],
    [
      "the cluster uses CONFIG_MAP",
      { "eks describe-cluster": ok({ cluster: { status: "ACTIVE" } }) }
    ]
  ])("takes no lock when %s", async (_label, override) => {
    const aws = fakeAws({ ...happyPath, ...override });
    expect((await setupAwsDeployIdentity(request, aws.ports)).ok).toBe(false);
    expect(aws.locks).toEqual([]);
  });

  it("takes no lock for a picked role in another account", async () => {
    const aws = fakeAws(happyPath);
    const result = await setupAwsDeployIdentity(
      { ...request, existingRoleArn: "arn:aws:iam::999999999999:role/other" },
      aws.ports
    );
    expect(result).toMatchObject({ ok: false, code: "aws-role-wrong-account" });
    expect(aws.locks).toEqual([]);
  });

  it("locks delete after the account check and before reading the role", async () => {
    const aws = fakeAws({
      "--version": freeChecks["--version"],
      "sts get-caller-identity": ok({ Account: ACCOUNT }),
      "iam get-role": ok(managedRole([DEV, PROD])),
      "iam update-assume-role-policy": ok(),
      "iam delete-role-policy": ok(),
      "iam list-role-policies": ok({ PolicyNames: [] }),
      "iam get-policy": NO_BOUNDARY,
      "eks describe-access-entry": NO_ACCESS_ENTRY
    });
    await removeAwsEnvironmentFromRole(removalRequest, {
      ...aws.ports,
      listOtherEnvironments: unexpectedListing
    });
    expect(aws.locks).toEqual([{ roleName: ROLE, after: 2 }]);
  });

  it("changes nothing on delete when the lock cannot be taken", async () => {
    const aws = fakeAws(
      {
        "--version": freeChecks["--version"],
        "sts get-caller-identity": ok({ Account: ACCOUNT })
      },
      LOCK_DENIED
    );
    expect(
      await removeAwsEnvironmentFromRole(removalRequest, {
        ...aws.ports,
        listOtherEnvironments: unexpectedListing
      })
    ).toEqual({ ok: false, message: "not allowed iam:CreatePolicy" });
    expect(aws.calls).toHaveLength(2);
  });

  it("takes no delete lock when the session is in another account", async () => {
    const aws = fakeAws({
      "--version": freeChecks["--version"],
      "sts get-caller-identity": ok({ Account: "999999999999" })
    });
    await removeAwsEnvironmentFromRole(removalRequest, {
      ...aws.ports,
      listOtherEnvironments: unexpectedListing
    });
    expect(aws.locks).toEqual([]);
  });
});

describe("waiting for an ACTIVE cluster", () => {
  const described = (status: string, authenticationMode: string) =>
    ok({ cluster: { status, accessConfig: { authenticationMode } } });

  it("waits while the cluster switches to access entries, then sets it up", async () => {
    const aws = fakeAws({
      ...happyPath,
      "eks describe-cluster": [
        described("UPDATING", "CONFIG_MAP"),
        described("UPDATING", "API_AND_CONFIG_MAP"),
        described("ACTIVE", "API_AND_CONFIG_MAP")
      ]
    });

    const result = await setupAwsDeployIdentity(request, aws.ports);

    expect(result.ok).toBe(true);
    expect(
      aws.calls.slice(0, 6).map((args) => args.slice(0, 2).join(" "))
    ).toEqual([
      "--version",
      "sts get-caller-identity",
      "eks describe-cluster",
      "eks describe-cluster",
      "eks describe-cluster",
      "eks describe-addon"
    ]);
    expect(aws.locks).toEqual([{ roleName: ROLE, after: 6 }]);
    expect(aws.sleeps).toEqual([15000, 15000]);
    expect(aws.steps).toContain(
      "ℹ️ Cluster shop is UPDATING. Setup waits for it to be ACTIVE before it changes anything."
    );
  });

  it("changes nothing when the cluster stays UPDATING", async () => {
    const aws = fakeAws({
      ...happyPath,
      "eks describe-cluster": described("UPDATING", "API")
    });

    const result = await setupAwsDeployIdentity(request, aws.ports);

    expect(result).toEqual({
      ok: false,
      code: "aws-cluster-not-active",
      message:
        "Cluster shop in us-west-2 is UPDATING. Setup needs an ACTIVE cluster, so nothing was changed. Retry when the cluster is ACTIVE.",
      created: []
    });
    expect(aws.sleeps).toEqual(CLUSTER_ACTIVE_WAIT_DELAYS_MS);
    expect(aws.locks).toEqual([]);
    expect(aws.calls.some((args) => args[0] === "iam")).toBe(false);
  });

  it("changes nothing when the cluster can't be read during the wait", async () => {
    const aws = fakeAws({
      ...happyPath,
      "eks describe-cluster": [
        described("UPDATING", "API"),
        fail("ThrottlingException")
      ]
    });

    const result = await setupAwsDeployIdentity(request, aws.ports);

    expect(result).toMatchObject({
      ok: false,
      code: "aws-cluster-unreadable",
      created: []
    });
    expect(aws.locks).toEqual([]);
  });
});

describe("waiting for IAM to show a trust policy write", () => {
  const reusedRole: Script = {
    ...happyPath,
    "iam get-role": ok(managedRole([PROD])),
    ...existingProvider,
    "iam update-assume-role-policy": ok(),
    "eks create-access-entry": fail("ResourceInUseException: exists"),
    "eks describe-access-entry": entryCreatedAt("2026-10-02T00:00:00Z"),
    "eks associate-access-policy": fail("ResourceInUseException: exists")
  };
  const getRoleCount = (aws: ReturnType<typeof fakeAws>) =>
    aws.calls.filter((args) => args[1] === "get-role").length;

  it("rereads the role until IAM shows the write before setup goes on", async () => {
    const aws = fakeAws(reusedRole, { ok: true }, { staleReads: 2 });

    const result = await setupAwsDeployIdentity(request, aws.ports);

    expect(result).toMatchObject({ ok: true });
    expect(aws.sleeps).toEqual([1000, 2000]);
    // One read before the write, then two stale reads and the fresh one.
    expect(getRoleCount(aws)).toBe(4);
    const commands = aws.calls.map((args) => args.slice(0, 2).join(" "));
    expect(commands.indexOf("iam put-role-policy")).toBeGreaterThan(
      commands.lastIndexOf("iam get-role")
    );
  });

  it("stops setup when IAM never shows the write", async () => {
    const aws = fakeAws(reusedRole, { ok: true }, { staleReads: 99 });

    const result = await setupAwsDeployIdentity(request, aws.ports);

    expect(result).toMatchObject({
      ok: false,
      code: "aws-role-trust-unconfirmed",
      message: `IAM did not show the updated trust policy of IAM role ${ROLE} after the update, so Radius stopped. Retry setup.`,
      created: [`trust for ${DEV} on ${ROLE}`]
    });
    expect(aws.sleeps).toEqual([1000, 2000, 4000, 8000]);
    expect(aws.find("iam put-role-policy")).toBeUndefined();
  });

  it("keeps waiting when a reread fails or returns no trust policy", async () => {
    const aws = fakeAws(
      {
        ...reusedRole,
        "iam get-role": [
          ok(managedRole([PROD])),
          fail("Throttling"),
          ok({ Role: { AssumeRolePolicyDocument: "%7Bnot json" } }),
          ok(managedRole([PROD]))
        ]
      },
      { ok: true },
      { staleReads: 2 }
    );

    const result = await setupAwsDeployIdentity(request, aws.ports);

    expect(result).toMatchObject({ ok: true });
    expect(aws.sleeps).toEqual([1000, 2000]);
  });

  it("waits on delete too, and stops the deletion when IAM never shows the write", async () => {
    const script: Script = {
      "--version": freeChecks["--version"],
      "sts get-caller-identity": ok({ Account: ACCOUNT }),
      "iam get-role": ok(managedRole([DEV, PROD])),
      "iam update-assume-role-policy": ok(),
      "iam delete-role-policy": ok(),
      "iam list-role-policies": ok({ PolicyNames: [] }),
      "iam get-policy": NO_BOUNDARY,
      "eks describe-access-entry": NO_ACCESS_ENTRY
    };
    const remove = (aws: ReturnType<typeof fakeAws>) =>
      removeAwsEnvironmentFromRole(removalRequest, {
        ...aws.ports,
        listOtherEnvironments: unexpectedListing
      });

    const settled = fakeAws(script, { ok: true }, { staleReads: 1 });
    expect(await remove(settled)).toMatchObject({ ok: true });
    expect(settled.sleeps).toEqual([1000]);

    const never = fakeAws(script, { ok: true }, { staleReads: 99 });
    expect(await remove(never)).toEqual({
      ok: false,
      message: `Removed policy ${POLICY}. IAM did not show the updated trust policy of IAM role ${ROLE} after the update, so Radius stopped. Retry the deletion.`
    });
    expect(never.find("iam delete-role-policy")).toContain(POLICY);
  });
});

describe("repairAwsEnvironmentTrust", () => {
  const repair = {
    repo: "octo/shop",
    repoId: REPO_ID,
    environment: "dev",
    roleArn: ROLE_ARN,
    subjects: [DEV, DEV_ID],
    subjectConfig: { useDefault: true }
  };
  const ready: Script = {
    "sts get-caller-identity": ok({ Account: ACCOUNT }),
    "iam get-open-id-connect-provider": ok({
      ClientIDList: ["sts.amazonaws.com"]
    }),
    "iam get-role": ok(managedRole([PROD, DEV])),
    // The permission policy setup wrote for this environment.
    "iam get-role-policy": ok({ PolicyName: POLICY }),
    "iam update-assume-role-policy": ok()
  };
  const written = (aws: ReturnType<typeof fakeAws>) => {
    const update = aws.find("iam update-assume-role-policy") ?? [];
    return parsePolicyDocument(
      JSON.parse(update[update.indexOf("--policy-document") + 1] ?? "{}")
    );
  };

  it("adds back only the missing subjects and keeps everything else", async () => {
    const aws = fakeAws(ready);

    const result = await repairAwsEnvironmentTrust(repair, aws.ports);

    expect(result).toEqual({ ok: true, roleName: ROLE, added: [DEV_ID] });
    expect(trustedGitHubSubjects(written(aws), ACCOUNT)).toEqual([
      PROD,
      DEV,
      DEV_ID
    ]);
    // Read-only checks first, then the lock, then the role.
    expect(aws.calls.map((args) => args.slice(0, 2).join(" "))).toEqual([
      "sts get-caller-identity",
      "iam get-open-id-connect-provider",
      "iam get-role",
      "iam get-role-policy",
      "iam update-assume-role-policy",
      "iam get-role"
    ]);
    expect(aws.find("iam get-role-policy")).toEqual([
      "iam",
      "get-role-policy",
      "--role-name",
      ROLE,
      "--policy-name",
      POLICY,
      "--output",
      "json"
    ]);
    expect(aws.locks).toEqual([{ roleName: ROLE, after: 2 }]);
  });

  it("keeps trust statements Radius did not add", async () => {
    const other = {
      Effect: "Allow",
      Principal: { Service: "ec2.amazonaws.com" },
      Action: "sts:AssumeRole"
    };
    const role = managedRole([PROD]);
    role.Role.AssumeRolePolicyDocument.Statement.push(other);
    const aws = fakeAws({ ...ready, "iam get-role": ok(role) });

    await repairAwsEnvironmentTrust(repair, aws.ports);

    expect(written(aws).Statement).toContainEqual(other);
  });

  const unmanagedRole = (subjects: string[]) => ({
    Role: {
      Arn: ROLE_ARN,
      AssumeRolePolicyDocument: buildGitHubTrustPolicy(ACCOUNT, subjects)
    }
  });

  it("repairs a picked role that still trusts this environment", async () => {
    const aws = fakeAws({
      ...ready,
      "iam get-role": ok(unmanagedRole([DEV]))
    });
    expect(await repairAwsEnvironmentTrust(repair, aws.ports)).toMatchObject({
      ok: true,
      added: [DEV_ID]
    });
    expect(aws.find("iam get-role-policy")).toContain(POLICY);
  });

  it("adds to a role Radius created for this repository even when it trusts nothing", async () => {
    const role = managedRole([]);
    const aws = fakeAws({ ...ready, "iam get-role": ok(role) });
    expect(await repairAwsEnvironmentTrust(repair, aws.ports)).toMatchObject({
      ok: true,
      added: [DEV, DEV_ID]
    });
  });

  // An environment pointed at a role it was never set up on, such as rv-c at
  // the role that rv-b of the same repository uses.
  it.each([
    [
      "another environment of this repository",
      unmanagedRole(["repo:mallory/evil:environment:dev", PROD])
    ],
    [
      "only another repository",
      unmanagedRole(["repo:mallory/evil:environment:dev"])
    ],
    ["no GitHub subject", unmanagedRole([])],
    [
      "another environment, with only an earlier build's name tag",
      {
        Role: {
          ...unmanagedRole([PROD]).Role,
          Tags: radiusTags("octo/shop", null)
        }
      }
    ]
  ])(
    "refuses a role Radius did not tag that trusts %s but not this environment",
    async (_label, role) => {
      const aws = fakeAws({ ...ready, "iam get-role": ok(role) });

      expect(await repairAwsEnvironmentTrust(repair, aws.ports)).toEqual({
        ok: false,
        code: "aws-role-not-this-repository",
        message: `IAM role ${ROLE} was not created by Radius for octo/shop, and it no longer trusts environment dev in any form, so Radius cannot tell that this repository set the environment up on it. Nothing was changed. If environment dev should deploy with this role, set it up on the Environments page, which adds its trust and permissions.`
      });
      expect(aws.find("iam get-role-policy")).toBeUndefined();
      expect(aws.find("iam update-assume-role-policy")).toBeUndefined();
    }
  );

  it("refuses a role Radius created for another repository, even one that trusts this environment", async () => {
    const role = {
      Role: {
        ...managedRole([DEV]).Role,
        // The name is this repository's: another repository had it first.
        Tags: radiusTags("octo/shop", 99)
      }
    };
    const aws = fakeAws({ ...ready, "iam get-role": ok(role) });

    expect(await repairAwsEnvironmentTrust(repair, aws.ports)).toEqual({
      ok: false,
      code: "aws-role-not-this-repository",
      message: `Radius created IAM role ${ROLE} for octo/shop (repository ID 99), not octo/shop (repository ID ${REPO_ID}), so Repair will not add trust to it. Nothing was changed. Check that the environment's AWS_ROLE_ARN names the right role.`
    });
    expect(aws.find("iam update-assume-role-policy")).toBeUndefined();
  });

  it.each([
    ["its own role", managedRole([PROD])],
    ["a role Radius did not tag", unmanagedRole([DEV])]
  ])(
    "refuses an environment setup never ran for on %s",
    async (_label, role) => {
      const aws = fakeAws({
        ...ready,
        "iam get-role": ok(role),
        "iam get-role-policy": fail(
          "NoSuchEntity: The role policy was not found"
        )
      });

      expect(await repairAwsEnvironmentTrust(repair, aws.ports)).toEqual({
        ok: false,
        code: "aws-environment-not-set-up",
        message: `IAM role ${ROLE} has no permission policy ${POLICY} for environment dev, so setup never ran for it on this role, and Repair only restores trust that setup added. Nothing was changed. If environment dev should deploy with this role, set it up on the Environments page, which adds its trust and permissions.`
      });
      expect(aws.find("iam update-assume-role-policy")).toBeUndefined();
    }
  );

  it("changes nothing when the environment's permission policy cannot be read", async () => {
    const aws = fakeAws({
      ...ready,
      "iam get-role-policy": fail("AccessDenied: iam:GetRolePolicy")
    });

    expect(await repairAwsEnvironmentTrust(repair, aws.ports)).toEqual({
      ok: false,
      code: "aws-role-policy-unreadable",
      message: `Could not read permission policy ${POLICY} on IAM role ${ROLE}, so Radius cannot tell that setup ran for environment dev on it: AccessDenied: iam:GetRolePolicy. Nothing was changed.`
    });
    expect(aws.find("iam update-assume-role-policy")).toBeUndefined();
  });

  it("refuses a role whose ARN has another path than AWS_ROLE_ARN", async () => {
    const moved = `arn:aws:iam::${ACCOUNT}:role/new/${ROLE}`;
    const role = managedRole([PROD]);
    const aws = fakeAws({
      ...ready,
      "iam get-role": ok({ Role: { ...role.Role, Arn: moved } })
    });

    expect(await repairAwsEnvironmentTrust(repair, aws.ports)).toEqual({
      ok: false,
      code: "aws-role-arn-mismatch",
      message: `This environment's AWS_ROLE_ARN is ${ROLE_ARN}, but the IAM role named ${ROLE} is ${moved}, so deploys cannot sign in to it whatever it trusts. Nothing was changed. Set AWS_ROLE_ARN to the role's ARN.`
    });
    expect(aws.find("iam update-assume-role-policy")).toBeUndefined();
  });

  it("refuses a subject that does not name the repository, even on its own role", async () => {
    const shared = "repository_owner:octo:environment:dev";
    const aws = fakeAws({ ...ready, "iam get-role": ok(managedRole([PROD])) });

    const subjectConfig = {
      useDefault: false,
      includeClaimKeys: ["repository_owner", "context"]
    };

    const result = await repairAwsEnvironmentTrust(
      { ...repair, subjects: [shared], subjectConfig },
      aws.ports
    );

    // The same refusal setup gives, with the same fix.
    expect(result).toEqual({
      ok: false,
      code: "aws-subject-not-repository-specific",
      message: repositoryLessSubjectMessage(
        [shared],
        "octo/shop",
        subjectConfig
      )
    });
    expect(aws.find("iam update-assume-role-policy")).toBeUndefined();
  });

  it("refuses to widen a subject the role covers by a pattern under a source IP condition", async () => {
    const role = managedRole([PROD]);
    role.Role.AssumeRolePolicyDocument.Statement.push({
      Effect: "Allow",
      Principal: {
        Federated: `arn:aws:iam::${ACCOUNT}:oidc-provider/token.actions.githubusercontent.com`
      },
      Action: "sts:AssumeRoleWithWebIdentity",
      Condition: {
        StringEquals: {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com"
        },
        StringLike: {
          "token.actions.githubusercontent.com:sub":
            "repo:octo/shop:environment:*"
        },
        IpAddress: { "aws:SourceIp": "203.0.113.0/24" }
      }
    });
    const aws = fakeAws({ ...ready, "iam get-role": ok(role) });

    expect(
      await repairAwsEnvironmentTrust({ ...repair, subjects: [DEV] }, aws.ports)
    ).toMatchObject({ ok: false, code: "aws-role-trust-restricted" });
    expect(aws.find("iam update-assume-role-policy")).toBeUndefined();
  });

  it("refuses to widen a subject the role names under conditions it cannot check", async () => {
    const role = managedRole([PROD]);
    role.Role.AssumeRolePolicyDocument.Statement.push({
      Effect: "Allow",
      Principal: {
        Federated: `arn:aws:iam::${ACCOUNT}:oidc-provider/token.actions.githubusercontent.com`
      },
      Action: "sts:AssumeRoleWithWebIdentity",
      Condition: {
        StringEquals: {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": [DEV, DEV_ID]
        },
        IpAddress: { "aws:SourceIp": "203.0.113.0/24" }
      }
    });
    const aws = fakeAws({ ...ready, "iam get-role": ok(role) });

    expect(await repairAwsEnvironmentTrust(repair, aws.ports)).toEqual({
      ok: false,
      code: "aws-role-trust-restricted",
      message: `IAM role ${ROLE} still covers ${DEV}, ${DEV_ID} in its trust policy, under conditions Radius cannot check, so Repair would widen access rather than restore it. Nothing was changed. Check those conditions in the role's trust policy.`
    });
    expect(aws.find("iam update-assume-role-policy")).toBeUndefined();
  });

  it("does not count a subject the role names but excludes with another condition", async () => {
    const role = unmanagedRole([PROD]);
    const statement = role.Role.AssumeRolePolicyDocument.Statement[0] as {
      Condition: Record<string, unknown>;
    };
    statement.Condition.StringLike = {
      "token.actions.githubusercontent.com:sub": "repo:octo/web:*"
    };
    const aws = fakeAws({ ...ready, "iam get-role": ok(role) });

    expect(await repairAwsEnvironmentTrust(repair, aws.ports)).toMatchObject({
      ok: false,
      code: "aws-role-not-this-repository"
    });
  });

  it("does not count a subject without an environment as this repository's", async () => {
    const aws = fakeAws({
      ...ready,
      "iam get-role": ok(unmanagedRole(["repo:octo/shop:ref:refs/heads/main"]))
    });
    expect(await repairAwsEnvironmentTrust(repair, aws.ports)).toMatchObject({
      ok: false,
      code: "aws-role-not-this-repository"
    });
  });

  it("changes nothing when the role already trusts every subject", async () => {
    const aws = fakeAws({
      ...ready,
      "iam get-role": ok(managedRole([DEV, DEV_ID]))
    });
    expect(await repairAwsEnvironmentTrust(repair, aws.ports)).toEqual({
      ok: true,
      roleName: ROLE,
      added: []
    });
    expect(aws.find("iam update-assume-role-policy")).toBeUndefined();
  });

  it.each([
    [
      "an ARN that is not a role",
      { ...repair, roleArn: "not-an-arn" },
      ready,
      "aws-role-invalid"
    ],
    [
      "a role outside the commercial partition",
      { ...repair, roleArn: `arn:aws-cn:iam::${ACCOUNT}:role/${ROLE}` },
      ready,
      "aws-partition-unsupported"
    ],
    [
      "no AWS CLI session",
      repair,
      {
        ...ready,
        "sts get-caller-identity": fail("Unable to locate credentials")
      },
      "aws-cli-login-required"
    ],
    [
      "a session in another account",
      repair,
      { ...ready, "sts get-caller-identity": ok({ Account: "999999999999" }) },
      "aws-account-mismatch"
    ],
    [
      "no GitHub identity provider",
      repair,
      {
        ...ready,
        "iam get-open-id-connect-provider": fail("NoSuchEntity: gone")
      },
      "aws-oidc-provider-missing"
    ],
    [
      "an unreadable GitHub identity provider",
      repair,
      { ...ready, "iam get-open-id-connect-provider": fail("AccessDenied") },
      "aws-oidc-provider-unreadable"
    ],
    [
      "a provider without the AWS audience",
      repair,
      {
        ...ready,
        "iam get-open-id-connect-provider": ok({ ClientIDList: ["other"] })
      },
      "aws-oidc-provider-audience"
    ],
    [
      "a provider that answers without a client list",
      repair,
      { ...ready, "iam get-open-id-connect-provider": ok("{") },
      "aws-oidc-provider-audience"
    ]
  ])("stops before the lock for %s", async (_label, request, script, code) => {
    const aws = fakeAws(script);
    expect(await repairAwsEnvironmentTrust(request, aws.ports)).toMatchObject({
      ok: false,
      code
    });
    expect(aws.locks).toEqual([]);
    expect(aws.find("iam update-assume-role-policy")).toBeUndefined();
  });

  it("names the command that adds the missing provider", async () => {
    const aws = fakeAws({
      ...ready,
      "iam get-open-id-connect-provider": fail("NoSuchEntity: gone")
    });
    const result = await repairAwsEnvironmentTrust(repair, aws.ports);
    expect("message" in result && result.message).toContain(
      "aws iam create-open-id-connect-provider --url https://token.actions.githubusercontent.com"
    );
  });

  it("stops when the lock cannot be taken", async () => {
    const aws = fakeAws(ready, {
      ok: false,
      code: "aws-lock-busy",
      message: "busy"
    });
    expect(await repairAwsEnvironmentTrust(repair, aws.ports)).toEqual({
      ok: false,
      code: "aws-lock-busy",
      message: "busy"
    });
    expect(aws.find("iam get-role")).toBeUndefined();
  });

  it.each([
    [fail("NoSuchEntity: no role"), "aws-role-missing"],
    [fail("Throttling"), "aws-role-unreadable"],
    [
      ok({ Role: { Arn: ROLE_ARN, AssumeRolePolicyDocument: "%7Bnot json" } }),
      "aws-role-trust-unreadable"
    ],
    [ok({ Role: { Arn: ROLE_ARN } }), "aws-role-trust-unreadable"],
    [ok({}), "aws-role-arn-mismatch"]
  ])("changes nothing when the role reads as %j", async (answer, code) => {
    const aws = fakeAws({ ...ready, "iam get-role": answer });
    expect(await repairAwsEnvironmentTrust(repair, aws.ports)).toMatchObject({
      ok: false,
      code
    });
    expect(aws.find("iam update-assume-role-policy")).toBeUndefined();
  });

  it.each([
    [fail("LimitExceeded: too long"), "aws-role-limit-exceeded"],
    [fail("AccessDenied"), "aws-role-trust-denied"]
  ])("reports a refused trust update as %s", async (answer, code) => {
    const aws = fakeAws({ ...ready, "iam update-assume-role-policy": answer });
    expect(await repairAwsEnvironmentTrust(repair, aws.ports)).toMatchObject({
      ok: false,
      code
    });
  });

  it("waits for IAM to show the update, and stops when it never does", async () => {
    const settled = fakeAws(ready, { ok: true }, { staleReads: 1 });
    expect(
      await repairAwsEnvironmentTrust(repair, settled.ports)
    ).toMatchObject({ ok: true, added: [DEV_ID] });
    expect(settled.sleeps).toEqual([1000]);

    const never = fakeAws(ready, { ok: true }, { staleReads: 99 });
    expect(await repairAwsEnvironmentTrust(repair, never.ports)).toEqual({
      ok: false,
      code: "aws-role-trust-unconfirmed",
      message: `IAM did not show the updated trust policy of IAM role ${ROLE} after the update, so Radius stopped. Run Repair again.`
    });
  });
});

describe("the changes setup records", () => {
  // Records each change it is asked to write, then runs it.
  function recording(aws: ReturnType<typeof fakeAws>) {
    const changes: AwsSetupChange[] = [];
    return {
      changes,
      ports: {
        ...aws.ports,
        write: async (change: AwsSetupChange, args: string[]) => {
          changes.push(change);
          return aws.ports.runAws(args);
        }
      }
    };
  }

  it("names the role, its policy, and its access entry on a fresh account", async () => {
    const aws = fakeAws({
      ...happyPath,
      "iam create-role": ok({ Role: { Arn: ROLE_ARN, RoleId: "AROA1" } })
    });
    const recorded = recording(aws);

    expect(await setupAwsDeployIdentity(request, recorded.ports)).toMatchObject(
      { ok: true }
    );

    expect(recorded.changes).toEqual([
      {
        kind: "aws_role.create",
        accountId: ACCOUNT,
        roleArn: ROLE_ARN,
        roleName: ROLE,
        subjects: [DEV]
      },
      {
        kind: "aws_role_policy.put",
        accountId: ACCOUNT,
        roleArn: ROLE_ARN,
        roleName: ROLE,
        roleId: "AROA1",
        policyName: APP_ROLES_POLICY
      },
      {
        kind: "aws_role_policy.put",
        accountId: ACCOUNT,
        roleArn: ROLE_ARN,
        roleName: ROLE,
        roleId: "AROA1",
        policyName: POLICY
      },
      {
        kind: "aws_app_boundary.create",
        accountId: ACCOUNT,
        roleArn: ROLE_ARN,
        roleName: ROLE,
        roleId: "AROA1",
        policyArn: BOUNDARY.arn
      },
      {
        kind: "aws_access_entry.create",
        accountId: ACCOUNT,
        roleArn: ROLE_ARN,
        roleName: ROLE,
        roleId: "AROA1",
        cluster: "shop",
        region: "us-west-2"
      }
    ]);
  });

  it("records the environment's policy on a reused role", async () => {
    const aws = fakeAws({
      ...happyPath,
      ...existingProvider,
      "iam get-role": ok({
        Role: { ...managedRole([DEV, PROD]).Role, RoleId: "AROA1" }
      }),
      "iam update-assume-role-policy": ok()
    });
    const recorded = recording(aws);

    expect(await setupAwsDeployIdentity(request, recorded.ports)).toMatchObject(
      { ok: true }
    );

    expect(
      aws.calls
        .filter((args) => args[1] === "put-role-policy")
        .map((args) => args[args.indexOf("--policy-name") + 1])
    ).toEqual([APP_ROLES_POLICY, POLICY]);
    expect(aws.find("iam delete-role-policy")).toBeUndefined();
    expect(recorded.changes.map((change) => change.kind)).toEqual([
      "aws_role_policy.put",
      "aws_role_policy.put",
      "aws_app_boundary.create",
      "aws_access_entry.create"
    ]);
  });

  it("names only the subjects a reused role did not trust", async () => {
    const aws = fakeAws({
      ...happyPath,
      "iam get-role": ok({
        Role: { ...managedRole([DEV]).Role, RoleId: "AROA7" }
      }),
      "iam update-assume-role-policy": ok()
    });
    const recorded = recording(aws);

    await setupAwsDeployIdentity(
      { ...request, subjects: [DEV, DEV_ID] },
      recorded.ports
    );

    expect(recorded.changes[0]).toEqual({
      kind: "aws_trust.add",
      accountId: ACCOUNT,
      roleArn: ROLE_ARN,
      roleName: ROLE,
      roleId: "AROA7",
      subjects: [DEV_ID]
    });
  });

  it("writes each retried access entry through the same change", async () => {
    const aws = fakeAws({
      ...happyPath,
      "eks create-access-entry": [
        fail("An error occurred (InvalidParameterException): no principal"),
        ok()
      ]
    });
    const recorded = recording(aws);

    await setupAwsDeployIdentity(request, recorded.ports);

    expect(
      recorded.changes.filter(
        (change) => change.kind === "aws_access_entry.create"
      )
    ).toHaveLength(2);
  });

  it("records each policy it puts once", async () => {
    const aws = fakeAws(happyPath);
    const recorded = recording(aws);
    await setupAwsDeployIdentity(request, recorded.ports);
    expect(
      recorded.changes.flatMap((change) =>
        change.kind === "aws_role_policy.put" ? [change.policyName] : []
      )
    ).toEqual([APP_ROLES_POLICY, POLICY]);
  });
});

describe("rollbackAwsSetupChanges", () => {
  const OTHER = "repo:octo/shop:environment:prod";
  const targets = {
    entry: {
      key: "entry",
      artifactType: "aws_access_entry" as const,
      roleArn: ROLE_ARN,
      roleName: ROLE,
      roleId: "AROA1",
      cluster: "shop",
      region: "us-west-2"
    },
    policy: {
      key: "policy",
      artifactType: "aws_role_policy" as const,
      roleArn: ROLE_ARN,
      roleName: ROLE,
      roleId: "AROA1",
      policyName: "radius-deploy-dev-1"
    },
    subject: {
      key: "subject",
      artifactType: "aws_trust_subject" as const,
      roleArn: ROLE_ARN,
      roleName: ROLE,
      roleId: "AROA1",
      subject: DEV
    },
    role: {
      key: "role",
      artifactType: "aws_role" as const,
      roleArn: ROLE_ARN,
      roleName: ROLE,
      roleId: "AROA1"
    }
  };
  const all = Object.values(targets);
  const createdRole = (subjects: string[]) =>
    ok({
      Role: {
        ...managedRole(subjects).Role,
        RoleId: "AROA1"
      }
    });
  const tagged = ok({
    accessEntry: {
      createdAt: "2026-09-01T00:00:00+00:00",
      tags: { "radius-managed": "true" }
    }
  });
  const fullRollback: Script = {
    "--version": ok("aws-cli/2.17.0"),
    "sts get-caller-identity": ok({ Account: ACCOUNT }),
    "iam get-role": createdRole([DEV]),
    "eks describe-access-entry": tagged,
    "eks delete-access-entry": ok(),
    "iam delete-role-policy": ok(),
    "iam update-assume-role-policy": ok(),
    "iam list-role-policies": ok({ PolicyNames: [] }),
    "iam list-attached-role-policies": ok({ AttachedPolicies: [] }),
    "iam delete-role": ok()
  };
  const noOtherEnvironments = async (): Promise<AwsEnvironmentListing> => ({
    ok: true,
    environments: []
  });
  const rollback = (
    aws: ReturnType<typeof fakeAws>,
    which: readonly AwsSetupRollbackTarget[] = all,
    listOtherEnvironments = noOtherEnvironments,
    repository: AwsRepositoryIdLookup = { ok: true, repoId: REPO_ID }
  ) =>
    rollbackAwsSetupChanges(
      {
        repo: "octo/shop",
        repository,
        environment: "dev",
        roleArn: ROLE_ARN,
        targets: which
      },
      { ...aws.ports, listOtherEnvironments }
    );
  const outcomes = (result: AwsSetupRollbackOutcome[]) =>
    Object.fromEntries(result.map((entry) => [entry.key, entry.outcome]));
  const writes = (aws: ReturnType<typeof fakeAws>) =>
    aws.calls
      .map((args) => args.slice(0, 2).join(" "))
      .filter((key) => /^(iam|eks) (delete|update)-/.test(key));

  it("undoes every change in reverse order, under the lock, and deletes the role", async () => {
    const aws = fakeAws(fullRollback);

    const result = await rollback(aws);

    expect(outcomes(result)).toEqual({
      entry: "deleted",
      policy: "deleted",
      subject: "deleted",
      role: "deleted"
    });
    expect(writes(aws)).toEqual([
      "eks delete-access-entry",
      "iam delete-role-policy",
      "iam update-assume-role-policy",
      "iam delete-role"
    ]);
    expect(aws.locks).toEqual([{ roleName: ROLE, after: 2 }]);
  });

  it.each([
    ["an AWS service", { Service: "ec2.amazonaws.com" }],
    ["another account", { AWS: "arn:aws:iam::999999999999:root" }],
    [
      "another identity provider",
      {
        Federated: "arn:aws:iam::123456789012:oidc-provider/token.example.com"
      }
    ]
  ])(
    "keeps a created role whose trust still lets in %s",
    async (_label, principal) => {
      const trust = buildGitHubTrustPolicy(ACCOUNT, [DEV]);
      const aws = fakeAws({
        ...fullRollback,
        "iam get-role": ok({
          Role: {
            ...managedRole([DEV]).Role,
            RoleId: "AROA1",
            AssumeRolePolicyDocument: {
              ...trust,
              Statement: [
                ...trust.Statement,
                {
                  Effect: "Allow",
                  Principal: principal,
                  Action: "sts:AssumeRole"
                }
              ]
            }
          }
        })
      });

      const result = await rollback(aws);

      expect(outcomes(result)).toMatchObject({
        subject: "deleted",
        role: "skipped"
      });
      expect(result.find((entry) => entry.key === "role")?.detail).toBe(
        `Kept IAM role ${ROLE}, because its trust policy still lets other principals assume it. Delete it in the IAM console if nothing needs it.`
      );
      expect(writes(aws)).not.toContain("iam delete-role");
    }
  );

  it("keeps a created role another environment now trusts", async () => {
    const aws = fakeAws({
      ...fullRollback,
      "iam get-role": createdRole([DEV, OTHER])
    });

    const result = await rollback(aws);

    expect(outcomes(result)).toMatchObject({
      subject: "deleted",
      role: "skipped"
    });
    expect(result.find((entry) => entry.key === "role")?.detail).toBe(
      `Kept IAM role ${ROLE}, because its trust policy still lets other principals assume it. Delete it in the IAM console if nothing needs it.`
    );
    expect(writes(aws)).not.toContain("iam delete-role");
  });

  it.each([
    [
      "other inline policies",
      { "iam list-role-policies": ok({ PolicyNames: ["other"] }) },
      "it has other inline policies"
    ],
    [
      "attached policies",
      {
        "iam list-attached-role-policies": ok({
          AttachedPolicies: [{ PolicyName: "PowerUserAccess" }]
        })
      },
      "it has other attached policies"
    ]
  ])("keeps a created role with %s", async (_label, script, reason) => {
    const aws = fakeAws({ ...fullRollback, ...script });
    const result = await rollback(aws);
    expect(result.find((entry) => entry.key === "role")).toEqual({
      key: "role",
      outcome: "skipped",
      detail: `Kept IAM role ${ROLE}, because ${reason}. Delete it in the IAM console if nothing needs it.`
    });
  });

  // A warning, not a skip, so Retry deletion tries the role again.
  it.each([
    [
      "policies it cannot list",
      { "iam list-role-policies": fail("AccessDenied") },
      "Radius could not list its inline policies (AccessDenied)"
    ],
    [
      "a policy it could not delete",
      { "iam delete-role-policy": fail("AccessDenied") },
      "Radius could not remove everything this setup added to it"
    ],
    [
      "a trust update IAM refused",
      { "iam update-assume-role-policy": fail("AccessDenied") },
      "Radius could not remove everything this setup added to it"
    ]
  ])(
    "keeps a created role for a retry with %s",
    async (_label, script, reason) => {
      const aws = fakeAws({ ...fullRollback, ...script });
      const result = await rollback(aws);
      expect(result.find((entry) => entry.key === "role")).toEqual({
        key: "role",
        outcome: "warning",
        detail: `Kept IAM role ${ROLE}, because ${reason}. Retry deletion to try again.`
      });
    }
  );

  it("reports a role IAM will not delete", async () => {
    const aws = fakeAws({
      ...fullRollback,
      "iam delete-role": fail("An error occurred (DeleteConflict)")
    });
    expect(
      (await rollback(aws)).find((entry) => entry.key === "role")
    ).toMatchObject({ outcome: "warning" });
  });

  it.each([
    ["the role", { "iam delete-role": fail("NoSuchEntity") }, "role"],
    ["the policy", { "iam delete-role-policy": fail("NoSuchEntity") }, "policy"]
  ])("treats %s already gone as removed", async (_label, script, key) => {
    const aws = fakeAws({ ...fullRollback, ...script });
    expect(outcomes(await rollback(aws))[key]).toBe("not_found");
  });

  it("keeps an access entry another environment on the cluster uses", async () => {
    const aws = fakeAws(fullRollback);
    const result = await rollback(aws, all, async () => ({
      ok: true,
      environments: [
        {
          name: "prod",
          accountId: ACCOUNT,
          region: "us-west-2",
          cluster: "shop",
          roleArn: ROLE_ARN,
          trustSubjects: [OTHER]
        }
      ]
    }));
    expect(result.find((entry) => entry.key === "entry")).toMatchObject({
      outcome: "skipped",
      detail: expect.stringContaining("environment prod still uses")
    });
    expect(writes(aws)).not.toContain("eks delete-access-entry");
  });

  it("removes an access entry when the other environment on the cluster uses another role", async () => {
    const aws = fakeAws(fullRollback);
    const result = await rollback(aws, all, async () => ({
      ok: true,
      environments: [
        {
          name: "prod",
          accountId: ACCOUNT,
          region: "us-west-2",
          cluster: "shop",
          roleArn: `arn:aws:iam::${ACCOUNT}:role/${ROLE}-docs`,
          trustSubjects: [OTHER]
        }
      ]
    }));
    expect(outcomes(result).entry).toBe("deleted");
    expect(writes(aws)).toContain("eks delete-access-entry");
  });

  it("keeps an access entry while the role still trusts an environment on the cluster that uses another role", async () => {
    const aws = fakeAws({
      ...fullRollback,
      "iam get-role": createdRole([DEV, OTHER])
    });
    const result = await rollback(aws, all, async () => ({
      ok: true,
      environments: [
        {
          name: "prod",
          accountId: ACCOUNT,
          region: "us-west-2",
          cluster: "shop",
          roleArn: OTHER_ROLE_ARN,
          trustSubjects: [OTHER]
        }
      ]
    }));
    expect(result.find((entry) => entry.key === "entry")).toMatchObject({
      outcome: "skipped",
      detail: expect.stringContaining(
        "still lets in environment prod, which uses that cluster with another deploy role"
      )
    });
    expect(writes(aws)).not.toContain("eks delete-access-entry");
  });

  it("reports an access entry already gone", async () => {
    const aws = fakeAws({
      ...fullRollback,
      "eks describe-access-entry": NO_ACCESS_ENTRY
    });
    expect(outcomes(await rollback(aws, [targets.entry]))).toEqual({
      entry: "not_found"
    });
  });

  it("reports an access entry EKS would not delete", async () => {
    const aws = fakeAws({
      ...fullRollback,
      "eks delete-access-entry": fail("AccessDeniedException")
    });
    expect(
      (await rollback(aws, [targets.subject, targets.entry])).find(
        (entry) => entry.key === "entry"
      )
    ).toMatchObject({ outcome: "warning" });
  });

  it("changes nothing when IAM does not describe the role", async () => {
    const aws = fakeAws({ ...fullRollback, "iam get-role": ok("not json") });
    expect(await rollback(aws)).toEqual(
      all.map((target) => ({
        key: target.key,
        outcome: "warning",
        detail: `IAM did not describe role ${ROLE}, so Radius changed nothing.`
      }))
    );
    expect(writes(aws)).toEqual([]);
  });

  it("keeps the access entry when the environments cannot be read", async () => {
    const aws = fakeAws(fullRollback);
    const result = await rollback(aws, [targets.entry], async () => ({
      ok: false,
      reason: "GitHub is down"
    }));
    expect(result).toEqual([
      expect.objectContaining({ key: "entry", outcome: "warning" })
    ]);
  });

  it("keeps only the access entry, for Retry deletion, when the repository's ID can't be read", async () => {
    const aws = fakeAws(fullRollback);
    const result = await rollback(aws, all, unexpectedListing, {
      ok: false,
      reason: "HTTP 502"
    });
    expect(outcomes(result)).toEqual({
      entry: "warning",
      policy: "deleted",
      subject: "deleted",
      role: "deleted"
    });
    expect(result.find((entry) => entry.key === "entry")?.detail).toBe(
      `Kept any access entry for ${ROLE} on shop, because Radius couldn't read octo/shop's repository ID from GitHub (HTTP 502), so it can't tell whether Radius created this role for it. Retry deletion to try again.`
    );
    expect(writes(aws)).not.toContain("eks delete-access-entry");
    expect(aws.find("eks describe-access-entry")).toBeUndefined();
  });

  it("keeps the access entry of a role without the ID tag for its real reason when the repository's ID can't be read", async () => {
    const aws = fakeAws({
      ...fullRollback,
      "iam get-role": ok({
        Role: {
          ...managedRole([DEV]).Role,
          RoleId: "AROA1",
          Tags: radiusTags("octo/shop", null)
        }
      })
    });
    const result = await rollback(aws, [targets.entry], unexpectedListing, {
      ok: false,
      reason: "HTTP 502"
    });
    expect(result).toEqual([
      expect.objectContaining({
        key: "entry",
        outcome: "skipped",
        detail: `Kept any access entry for ${ROLE} on shop, because Radius didn't create this role for octo/shop, and other repositories may use it.`
      })
    ]);
    expect(aws.calls.some((args) => args[0] === "eks")).toBe(false);
  });

  it("keeps the access entry of a role tagged with this repository's name but another repository's ID", async () => {
    const aws = fakeAws({
      ...fullRollback,
      "iam get-role": ok({
        Role: {
          ...managedRole([DEV]).Role,
          RoleId: "AROA1",
          Tags: radiusTags("octo/shop", 99)
        }
      })
    });
    const result = await rollback(aws, [targets.entry], unexpectedListing);
    expect(result).toEqual([
      expect.objectContaining({
        key: "entry",
        outcome: "skipped",
        detail: `Kept any access entry for ${ROLE} on shop, because Radius didn't create this role for octo/shop, and other repositories may use it.`
      })
    ]);
    expect(aws.calls.some((args) => args[0] === "eks")).toBe(false);
  });

  it("does nothing when another run holds the lock", async () => {
    const aws = fakeAws(fullRollback, {
      ok: false,
      code: "aws-lock-busy",
      message: "Another run holds the lock."
    });
    expect(await rollback(aws)).toEqual(
      all.map((target) => ({
        key: target.key,
        outcome: "warning",
        detail: "Another run holds the lock."
      }))
    );
    expect(writes(aws)).toEqual([]);
  });

  it("does nothing when the CLI is in another account", async () => {
    const aws = fakeAws({
      ...fullRollback,
      "sts get-caller-identity": ok({ Account: "999999999999" })
    });
    const result = await rollback(aws);
    expect(new Set(result.map((entry) => entry.outcome))).toEqual(
      new Set(["warning"])
    );
    expect(aws.locks).toEqual([]);
  });

  it("does nothing for a role ARN outside the commercial partition", async () => {
    const aws = fakeAws(fullRollback);
    const result = await rollbackAwsSetupChanges(
      {
        repo: "octo/shop",
        repository: { ok: true, repoId: REPO_ID },
        environment: "dev",
        roleArn: "arn:aws-cn:iam::123456789012:role/x",
        targets: all
      },
      { ...aws.ports, listOtherEnvironments: noOtherEnvironments }
    );
    expect(result.every((entry) => entry.outcome === "warning")).toBe(true);
    expect(aws.calls).toEqual([]);
  });

  it("does nothing when the role cannot be read", async () => {
    const aws = fakeAws({
      ...fullRollback,
      "iam get-role": fail("AccessDenied")
    });
    const result = await rollback(aws);
    expect(result.every((entry) => entry.outcome === "warning")).toBe(true);
    expect(writes(aws)).toEqual([]);
  });

  it("removes only the orphaned entry when the role is gone", async () => {
    const aws = fakeAws({
      ...fullRollback,
      "iam get-role": fail("An error occurred (NoSuchEntity)")
    });
    expect(outcomes(await rollback(aws))).toEqual({
      entry: "deleted",
      policy: "not_found",
      subject: "not_found",
      role: "not_found"
    });
    expect(writes(aws)).toEqual(["eks delete-access-entry"]);
  });

  it("leaves a role created again under the same name, removing only the old role's entry", async () => {
    const aws = fakeAws({
      ...fullRollback,
      "iam get-role": ok({
        Role: { ...managedRole([DEV]).Role, RoleId: "AROA9" }
      })
    });
    const result = await rollback(aws);
    expect(outcomes(result)).toEqual({
      entry: "deleted",
      policy: "skipped",
      subject: "skipped",
      role: "skipped"
    });
    expect(writes(aws)).toEqual(["eks delete-access-entry"]);
  });

  it.each([
    [
      "created after the new role",
      "2026-10-02T00:00:00+00:00",
      ROLE_CREATED_AT
    ],
    ["with no creation time", undefined, ROLE_CREATED_AT],
    [
      "when the new role has no creation time",
      "2026-09-01T00:00:00+00:00",
      undefined
    ]
  ])(
    "keeps an access entry %s, because it may be the new role's",
    async (_label, createdAt, roleCreatedAt) => {
      const aws = fakeAws({
        ...fullRollback,
        "iam get-role": ok({
          Role: {
            ...managedRole([DEV]).Role,
            RoleId: "AROA9",
            CreateDate: roleCreatedAt
          }
        }),
        "eks describe-access-entry": ok({
          accessEntry: { createdAt, tags: { "radius-managed": "true" } }
        })
      });
      const result = await rollback(aws, [targets.entry, targets.role]);
      expect(result.find((entry) => entry.key === "entry")).toEqual({
        key: "entry",
        outcome: "skipped",
        detail: `Kept the access entry for ${ROLE} on shop, because IAM role ${ROLE} was created again and Radius can't show this entry is older than it, so it may be the new role's. If nothing uses it, run: aws eks delete-access-entry --cluster-name shop --principal-arn ${ROLE_ARN} --region us-west-2.`
      });
      expect(writes(aws)).toEqual([]);
    }
  );

  it("changes nothing for a created role whose IAM ID was not recorded", async () => {
    const aws = fakeAws(fullRollback);
    const result = await rollback(aws, [
      ...all.filter((target) => target.key !== "role"),
      { ...targets.role, roleId: null }
    ]);
    expect(result.every((entry) => entry.outcome === "skipped")).toBe(true);
    expect(result[0]?.detail).toBe(
      `Radius didn't record IAM's ID for role ${ROLE}, so it can't tell whether the role there now is the one this setup created. Nothing was changed. Check the role in the IAM console and remove what this setup added by hand.`
    );
    expect(aws.calls).toEqual([]);
    expect(aws.locks).toEqual([]);
  });

  it("keeps a recorded subject other environments may present, and the role with it", async () => {
    // A custom OIDC template that names no environment.
    const SHARED = "repository_owner_id:11:repository_id:22";
    const aws = fakeAws({
      ...fullRollback,
      "iam get-role": createdRole([DEV, SHARED])
    });
    const result = await rollback(aws, [
      targets.subject,
      { ...targets.subject, key: "shared", subject: SHARED },
      targets.role
    ]);
    expect(outcomes(result)).toEqual({
      subject: "deleted",
      shared: "skipped",
      role: "skipped"
    });
    expect(result.find((entry) => entry.key === "shared")?.detail).toBe(
      `Kept trust subject ${SHARED}, because it doesn't name one repository and the environment dev, so other environments or repositories may present it too. If nothing else needs it, remove it from the role's trust policy by hand.`
    );
    const update = aws.find("iam update-assume-role-policy") ?? [];
    expect(
      trustedGitHubSubjects(
        parsePolicyDocument(JSON.parse(update[update.length - 1] ?? "{}")),
        ACCOUNT
      )
    ).toEqual([SHARED]);
    expect(writes(aws)).not.toContain("iam delete-role");
  });

  it.each([
    ["a policy and trust subject", ["policy", "subject"]],
    ["an access entry and policy", ["entry", "policy"]]
  ])(
    "leaves %s on a reused role created again under the same name",
    async (_label, keys) => {
      const aws = fakeAws({
        ...fullRollback,
        "iam get-role": ok({
          Role: { ...managedRole([DEV]).Role, RoleId: "AROA9" }
        }),
        "eks describe-access-entry": ok({
          accessEntry: {
            createdAt: "2026-10-02T00:00:00+00:00",
            tags: { "radius-managed": "true" }
          }
        })
      });
      const result = await rollback(
        aws,
        all.filter((target) => keys.includes(target.key))
      );
      expect(result.every((entry) => entry.outcome === "skipped")).toBe(true);
      expect(writes(aws)).toEqual([]);
    }
  );

  it("changes nothing for a change whose role id was not recorded", async () => {
    const aws = fakeAws(fullRollback);
    const result = await rollback(aws, [
      targets.policy,
      { ...targets.subject, roleId: null }
    ]);
    expect(result.every((entry) => entry.outcome === "skipped")).toBe(true);
    expect(aws.calls).toEqual([]);
  });

  it("does nothing when the trust policy cannot be read", async () => {
    const aws = fakeAws({
      ...fullRollback,
      "iam get-role": ok({
        Role: {
          ...managedRole([DEV]).Role,
          RoleId: "AROA1",
          AssumeRolePolicyDocument: "%7Bnot json"
        }
      })
    });
    const result = await rollback(aws);
    expect(result.every((entry) => entry.outcome === "warning")).toBe(true);
    expect(writes(aws)).toEqual([]);
  });

  it("reports a subject the role no longer trusts as already gone", async () => {
    const aws = fakeAws({
      ...fullRollback,
      "iam get-role": createdRole([OTHER])
    });
    expect(outcomes(await rollback(aws, [targets.subject]))).toEqual({
      subject: "not_found"
    });
    expect(writes(aws)).toEqual([]);
  });

  it("removes a reused role's subjects and policy but never the role", async () => {
    const aws = fakeAws(fullRollback);
    await rollback(aws, [targets.policy, targets.subject]);
    expect(writes(aws)).toEqual([
      "iam delete-role-policy",
      "iam update-assume-role-policy"
    ]);
  });
});

// The environment's app boundary as `aws iam get-policy` describes it when
// Radius created it for octo/shop.
const ownedBoundary = (policy: Record<string, unknown> = {}) =>
  ok({
    Policy: {
      Arn: BOUNDARY.arn,
      PolicyId: "ANPA1",
      DefaultVersionId: "v1",
      Tags: radiusTags("octo/shop", REPO_ID),
      ...policy
    }
  });
const boundaryVersion = (region: string) =>
  ok({
    PolicyVersion: {
      VersionId: "v1",
      IsDefaultVersion: true,
      Document: buildAwsAppBoundaryPolicy(ACCOUNT, region)
    }
  });
const ENTITY_ALREADY_EXISTS = fail(
  "An error occurred (EntityAlreadyExists) when calling the CreatePolicy operation"
);
const iamWrites = (aws: ReturnType<typeof fakeAws>) =>
  aws.calls
    .filter((args) => args[0] === "iam" && !/^(get|list)-/.test(args[1] ?? ""))
    .map((args) => args[1]);

describe("setupAwsDeployIdentity and the EKS Pod Identity Agent", () => {
  it("doesn't look for the add-on on an EKS Auto Mode cluster", async () => {
    const aws = fakeAws({
      ...happyPath,
      "eks describe-cluster": ok({
        cluster: {
          status: "ACTIVE",
          accessConfig: { authenticationMode: "API" },
          computeConfig: { enabled: true }
        }
      })
    });
    expect(await setupAwsDeployIdentity(request, aws.ports)).toMatchObject({
      ok: true
    });
    expect(aws.find("eks describe-addon")).toBeUndefined();
    expect(aws.steps).toContain(
      "✅ Cluster shop runs the EKS Pod Identity Agent."
    );
  });

  it("accepts an add-on that is updating", async () => {
    const aws = fakeAws({
      ...happyPath,
      "eks describe-addon": ok({ addon: { status: "UPDATING" } })
    });
    expect(await setupAwsDeployIdentity(request, aws.ports)).toMatchObject({
      ok: true
    });
    expect(aws.find("eks describe-addon")).toEqual([
      "eks",
      "describe-addon",
      "--cluster-name",
      "shop",
      "--addon-name",
      "eks-pod-identity-agent",
      "--region",
      "us-west-2",
      "--output",
      "json"
    ]);
  });

  it.each([
    [
      "is missing",
      fail(
        "An error occurred (ResourceNotFoundException) when calling the DescribeAddon operation"
      ),
      "aws-pod-identity-agent-missing",
      "Cluster shop doesn't have the EKS Pod Identity Agent add-on, which gives app containers their AWS permissions. Nothing was changed. Install it, then retry: aws eks create-addon --cluster-name shop --addon-name eks-pod-identity-agent --region us-west-2"
    ],
    [
      "can't be read",
      fail(
        "An error occurred (AccessDeniedException) when calling the DescribeAddon operation"
      ),
      "aws-pod-identity-agent-unreadable",
      "Allow eks:DescribeAddon on the cluster, then retry. AWS reported: An error occurred (AccessDeniedException)"
    ],
    [
      "fails to load",
      fail(
        "An error occurred (ThrottlingException) when calling the DescribeAddon operation"
      ),
      "aws-pod-identity-agent-unreadable",
      "Fix the cause, then retry. AWS reported: An error occurred (ThrottlingException)"
    ],
    [
      "isn't active",
      ok({ addon: { status: "DEGRADED" } }),
      "aws-pod-identity-agent-missing",
      "The EKS Pod Identity Agent add-on on cluster shop is DEGRADED"
    ]
  ])(
    "stops before the lock and any write when the add-on %s",
    async (_case, addon, code, message) => {
      const aws = fakeAws({ ...happyPath, "eks describe-addon": addon });
      const result = await setupAwsDeployIdentity(request, aws.ports);
      expect(result).toMatchObject({ ok: false, code, created: [] });
      expect(result.ok ? "" : result.message).toContain(message);
      expect(aws.locks).toEqual([]);
      expect(aws.calls.filter((args) => args[0] === "iam")).toEqual([]);
    }
  );
});

describe("setupAwsDeployIdentity and the environment's app boundary", () => {
  it("leaves a boundary it created that is up to date", async () => {
    const aws = fakeAws({
      ...happyPath,
      "iam get-policy": ownedBoundary(),
      "iam get-policy-version": boundaryVersion("us-west-2")
    });
    expect(await setupAwsDeployIdentity(request, aws.ports)).toMatchObject({
      ok: true,
      appBoundaryArn: BOUNDARY.arn
    });
    expect(aws.find("iam get-policy-version")).toEqual([
      "iam",
      "get-policy-version",
      "--policy-arn",
      BOUNDARY.arn,
      "--version-id",
      "v1",
      "--output",
      "json"
    ]);
    expect(iamWrites(aws)).not.toContain("create-policy");
    expect(aws.steps).toContain(
      `✅ Permissions boundary ${BOUNDARY.arn} is up to date.`
    );
  });

  it.each([
    [
      "written for another region",
      buildAwsAppBoundaryPolicy(ACCOUNT, "us-east-1")
    ],
    [
      "written before setup denied account-wide security settings",
      {
        ...buildAwsAppBoundaryPolicy(ACCOUNT, "us-west-2"),
        Statement: buildAwsAppBoundaryPolicy(
          ACCOUNT,
          "us-west-2"
        ).Statement.filter((statement) => statement.Effect === "Allow")
      }
    ]
  ])("stops without changing a boundary %s", async (_case, document) => {
    const aws = fakeAws({
      ...happyPath,
      "iam get-policy": ownedBoundary(),
      "iam get-policy-version": ok({
        PolicyVersion: {
          VersionId: "v1",
          IsDefaultVersion: true,
          Document: document
        }
      })
    });
    const result = await setupAwsDeployIdentity(request, aws.ports);
    expect(result).toMatchObject({
      ok: false,
      code: "aws-app-boundary-failed"
    });
    expect(result.ok ? "" : result.message).toBe(
      `Permissions boundary ${BOUNDARY.arn} differs from the one setup writes for region us-west-2, so nothing was changed on it. It was written for another region or by an earlier version of Radius. Delete the environment's apps and the environment, then create it again.`
    );
    expect(iamWrites(aws)).not.toContain("create-policy");
  });

  it.each([
    [
      "no default version",
      ownedBoundary({ DefaultVersionId: null }),
      boundaryVersion("us-west-2"),
      "aws-app-boundary-unreadable"
    ],
    [
      "a version IAM fails to read",
      ownedBoundary(),
      fail(
        "An error occurred (ServiceFailure) when calling the GetPolicyVersion operation"
      ),
      "aws-app-boundary-failed"
    ],
    [
      "a version without a document",
      ownedBoundary(),
      ok({}),
      "aws-app-boundary-failed"
    ]
  ])(
    "stops without changing a boundary with %s",
    async (_label, policy, version, code) => {
      const aws = fakeAws({
        ...happyPath,
        "iam get-policy": policy,
        "iam get-policy-version": version
      });
      expect(await setupAwsDeployIdentity(request, aws.ports)).toMatchObject({
        ok: false,
        code
      });
      expect(iamWrites(aws)).not.toContain("create-policy");
    }
  );

  it.each([
    ["another repository", radiusTags("octo/other", 99)],
    ["no Radius tags", []]
  ])(
    "stops before any write when a policy with %s is at the boundary's ARN",
    async (_label, tags) => {
      const aws = fakeAws({
        ...happyPath,
        "iam get-policy": ownedBoundary({ Tags: tags })
      });
      const result = await setupAwsDeployIdentity(request, aws.ports);
      expect(result).toMatchObject({
        ok: false,
        code: "aws-app-boundary-not-owned",
        created: []
      });
      expect(result.ok ? "" : result.message).toContain(
        `IAM policy ${BOUNDARY.arn} already exists, but Radius did not create it for octo/shop (repository ID ${REPO_ID}).`
      );
      expect(iamWrites(aws)).toEqual([]);
    }
  );

  it("stops before any write when it can't read the boundary", async () => {
    const aws = fakeAws({
      ...happyPath,
      "iam get-policy": fail(
        "An error occurred (AccessDenied) when calling the GetPolicy operation"
      )
    });
    const result = await setupAwsDeployIdentity(request, aws.ports);
    expect(result).toMatchObject({
      ok: false,
      code: "aws-app-boundary-denied",
      created: []
    });
    expect(result.ok ? "" : result.message).toContain(
      `iam:GetPolicy, iam:CreatePolicy, iam:TagPolicy, iam:GetPolicyVersion, and iam:DeletePolicy on arn:aws:iam::${ACCOUNT}:policy/radius/apps/*.`
    );
    expect(iamWrites(aws)).toEqual([]);
  });

  it.each([
    [
      "IAM fails the read",
      fail(
        "An error occurred (ServiceFailure) when calling the GetPolicy operation"
      )
    ],
    ["IAM doesn't describe the boundary", ok({})]
  ])("stops before any write when %s", async (_label, read) => {
    const aws = fakeAws({ ...happyPath, "iam get-policy": read });
    expect(await setupAwsDeployIdentity(request, aws.ports)).toMatchObject({
      ok: false,
      code: "aws-app-boundary-unreadable",
      created: []
    });
    expect(iamWrites(aws)).toEqual([]);
  });

  it("asks for a retry when another run creates the boundary after the read", async () => {
    const aws = fakeAws({
      ...happyPath,
      "iam create-policy": ENTITY_ALREADY_EXISTS
    });
    const result = await setupAwsDeployIdentity(request, aws.ports);
    expect(result).toMatchObject({
      ok: false,
      code: "aws-app-boundary-failed"
    });
    expect(result.ok ? "" : result.message).toContain("Retry setup.");
    expect(result.ok ? [] : result.created).not.toContain(
      `permissions boundary ${BOUNDARY.arn}`
    );
  });

  it("names the permissions it needs when IAM refuses the create", async () => {
    const aws = fakeAws({
      ...happyPath,
      "iam create-policy": fail(
        "An error occurred (AccessDenied) when calling the CreatePolicy operation"
      )
    });
    const result = await setupAwsDeployIdentity(request, aws.ports);
    expect(result).toMatchObject({
      ok: false,
      code: "aws-app-boundary-denied"
    });
    expect(result.ok ? "" : result.message).toContain(
      `Could not create permissions boundary ${BOUNDARY.arn}`
    );
    expect(result.ok ? [] : result.created).not.toContain(
      `permissions boundary ${BOUNDARY.arn}`
    );
  });
});

describe("removeAwsEnvironmentFromRole and the app resources", () => {
  const PROD_POLICY = awsEnvironmentPolicyName(REPO_ID, "prod");
  const ENTRY = `the access entry for ${ROLE} on shop`;
  const BOUNDARY_LABEL = `permissions boundary ${BOUNDARY.arn}`;
  const unusedBoundary: Script = {
    "iam get-policy": ownedBoundary(),
    "iam delete-policy": ok()
  };
  const roleThere: Script = {
    "--version": freeChecks["--version"],
    "sts get-caller-identity": ok({ Account: ACCOUNT }),
    "eks describe-access-entry": NO_ACCESS_ENTRY,
    "iam get-role": ok(managedRole([DEV, PROD])),
    "iam update-assume-role-policy": ok(),
    "iam delete-role-policy": ok(),
    "iam list-role-policies": ok({ PolicyNames: [POLICY, APP_ROLES_POLICY] }),
    ...unusedBoundary
  };
  const remove = (aws: ReturnType<typeof fakeAws>) =>
    removeAwsEnvironmentFromRole(removalRequest, aws.ports);
  const deletedPolicies = (aws: ReturnType<typeof fakeAws>) =>
    aws.calls
      .filter((args) => args[1] === "delete-role-policy")
      .map((args) => args[args.indexOf("--policy-name") + 1]);

  it("removes the app-roles policy and the unused boundary with the repository's last environment", async () => {
    const aws = fakeAws(roleThere);
    expect(await remove(aws)).toEqual({
      ok: true,
      removed: [
        `trust subject ${DEV}`,
        `policy ${POLICY}`,
        `policy ${APP_ROLES_POLICY}`,
        BOUNDARY_LABEL
      ],
      kept: [`IAM role ${ROLE}`, "the account's GitHub identity provider"],
      warnings: []
    });
    expect(deletedPolicies(aws)).toEqual([POLICY, APP_ROLES_POLICY]);
    expect(aws.find("iam delete-policy")).toEqual([
      "iam",
      "delete-policy",
      "--policy-arn",
      BOUNDARY.arn
    ]);
  });

  it("keeps the app-roles policy while another environment of the repository uses the role", async () => {
    const aws = fakeAws({
      ...roleThere,
      "iam list-role-policies": ok({
        PolicyNames: [
          POLICY,
          PROD_POLICY,
          awsEnvironmentPolicyName(99, "dev"),
          APP_ROLES_POLICY
        ]
      })
    });
    const result = await remove(aws);
    expect(result).toMatchObject({
      ok: true,
      kept: expect.arrayContaining([
        `policy ${APP_ROLES_POLICY} on ${ROLE}, because other environments of this repository still use the role`
      ])
    });
    expect(deletedPolicies(aws)).toEqual([POLICY]);
  });

  it("removes the app-roles policy when only other repositories' policies remain", async () => {
    const aws = fakeAws({
      ...roleThere,
      "iam list-role-policies": ok({
        PolicyNames: [awsEnvironmentPolicyName(99, "dev"), APP_ROLES_POLICY]
      })
    });
    await remove(aws);
    expect(deletedPolicies(aws)).toEqual([POLICY, APP_ROLES_POLICY]);
  });

  it("keeps the app-roles policy, with a warning, when it can't list the role's policies", async () => {
    const aws = fakeAws({
      ...roleThere,
      "iam list-role-policies": fail(
        "An error occurred (AccessDenied) when calling the ListRolePolicies operation"
      )
    });
    const result = await remove(aws);
    expect(result.ok).toBe(true);
    expect(result.ok ? result.warnings : []).toEqual([
      expect.stringContaining(
        `Kept policy ${APP_ROLES_POLICY} on ${ROLE}, because Radius couldn't list the role's policies`
      )
    ]);
    expect(deletedPolicies(aws)).toEqual([POLICY]);
  });

  it("keeps the app-roles policy, with a warning, when IAM lists no policy names", async () => {
    const aws = fakeAws({ ...roleThere, "iam list-role-policies": ok({}) });
    const result = await remove(aws);
    expect(result.ok ? result.warnings : []).toEqual([
      expect.stringContaining("(IAM returned no policy names)")
    ]);
    expect(deletedPolicies(aws)).toEqual([POLICY]);
  });

  it("goes on when the app-roles policy is gone before the delete", async () => {
    const aws = fakeAws({
      ...roleThere,
      "iam delete-role-policy": [
        ok(),
        fail(
          "An error occurred (NoSuchEntity) when calling the DeleteRolePolicy operation"
        )
      ]
    });
    expect(await remove(aws)).toMatchObject({
      ok: true,
      removed: [`trust subject ${DEV}`, `policy ${POLICY}`, BOUNDARY_LABEL]
    });
  });

  it("stops and says what is still there when the app-roles delete fails", async () => {
    const aws = fakeAws({
      ...roleThere,
      "iam delete-role-policy": [
        ok(),
        fail(
          "An error occurred (ServiceFailure) when calling the DeleteRolePolicy operation"
        )
      ]
    });
    const result = await remove(aws);
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.message).toContain(
      `Still there: policy ${APP_ROLES_POLICY}, ${BOUNDARY_LABEL}, ${ENTRY}.`
    );
    expect(aws.find("iam delete-policy")).toBeUndefined();
  });

  it("goes on when the boundary is gone before the delete", async () => {
    const aws = fakeAws({
      ...roleThere,
      "iam delete-policy": fail(
        "An error occurred (NoSuchEntity) when calling the DeletePolicy operation"
      )
    });
    const result = await remove(aws);
    expect(result).toMatchObject({ ok: true, warnings: [] });
    expect(result.ok ? result.removed : []).not.toContain(BOUNDARY_LABEL);
  });

  it("keeps a policy at the boundary's ARN that Radius did not create for the repository", async () => {
    const aws = fakeAws({
      ...roleThere,
      "iam get-policy": ownedBoundary({ Tags: radiusTags("octo/other", 99) })
    });
    const result = await remove(aws);
    expect(result).toMatchObject({
      ok: true,
      kept: expect.arrayContaining([
        `${BOUNDARY_LABEL}, because Radius did not create it for octo/shop`
      ])
    });
    expect(aws.find("iam delete-policy")).toBeUndefined();
  });

  it("warns when IAM reports the boundary is still in use", async () => {
    const aws = fakeAws({
      ...roleThere,
      "iam delete-policy": fail(
        "An error occurred (DeleteConflict) when calling the DeletePolicy operation: Cannot delete a policy attached to entities."
      )
    });
    const result = await remove(aws);
    expect(result.ok).toBe(true);
    expect(result.ok ? result.warnings : []).toEqual([
      expect.stringContaining(
        `Kept ${BOUNDARY_LABEL}, because IAM reported it is still in use`
      )
    ]);
  });

  it("warns when it can't read the boundary", async () => {
    const aws = fakeAws({
      ...roleThere,
      "iam get-policy": fail(
        "An error occurred (AccessDenied) when calling the GetPolicy operation"
      )
    });
    const result = await remove(aws);
    expect(result.ok).toBe(true);
    expect(result.ok ? result.warnings : []).toEqual([
      expect.stringContaining(`Kept ${BOUNDARY_LABEL}. Could not read`)
    ]);
    expect(aws.find("iam delete-policy")).toBeUndefined();
  });

  it("stops and says what is still there when the boundary delete fails", async () => {
    const aws = fakeAws({
      ...roleThere,
      "iam delete-policy": fail(
        "An error occurred (ServiceFailure) when calling the DeletePolicy operation"
      )
    });
    const result = await remove(aws);
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.message).toContain(
      `Still there: ${BOUNDARY_LABEL}, ${ENTRY}. Retry removes what's still there.`
    );
    expect(aws.find("eks describe-access-entry")).toBeUndefined();
  });

  it("removes the boundary when the role is already gone", async () => {
    const aws = fakeAws({
      ...roleThere,
      "iam get-role": fail(
        "An error occurred (NoSuchEntity) when calling the GetRole operation"
      )
    });
    expect(await remove(aws)).toEqual({
      ok: true,
      removed: [BOUNDARY_LABEL],
      kept: [],
      warnings: [
        `IAM role ${ROLE} was already gone, so there was nothing to remove from it.`
      ]
    });
  });

  it("keeps another repository's policy at the boundary's ARN when the role is already gone", async () => {
    const aws = fakeAws({
      ...roleThere,
      "iam get-role": fail(
        "An error occurred (NoSuchEntity) when calling the GetRole operation"
      ),
      "iam get-policy": ownedBoundary({ Tags: radiusTags("octo/other", 99) })
    });
    expect(await remove(aws)).toMatchObject({
      ok: true,
      removed: [],
      kept: [
        `${BOUNDARY_LABEL}, because Radius did not create it for octo/shop`
      ]
    });
    expect(aws.find("iam delete-policy")).toBeUndefined();
  });

  it("stops when the boundary delete fails after the role is gone", async () => {
    const aws = fakeAws({
      ...roleThere,
      "iam get-role": fail(
        "An error occurred (NoSuchEntity) when calling the GetRole operation"
      ),
      "iam delete-policy": fail(
        "An error occurred (ServiceFailure) when calling the DeletePolicy operation"
      )
    });
    const result = await remove(aws);
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.message).toContain(
      `Still there: ${BOUNDARY_LABEL}, ${ENTRY}.`
    );
    expect(aws.find("eks describe-access-entry")).toBeUndefined();
  });
});

describe("rollbackAwsSetupChanges and the app boundary", () => {
  const boundaryTarget: AwsSetupRollbackTarget = {
    key: "boundary",
    artifactType: "aws_app_boundary",
    roleArn: ROLE_ARN,
    roleName: ROLE,
    roleId: "AROA1",
    policyArn: BOUNDARY.arn,
    policyId: "ANPA1"
  };
  const script: Script = {
    "--version": ok("aws-cli/2.17.0"),
    "sts get-caller-identity": ok({ Account: ACCOUNT }),
    "iam get-role": ok({
      Role: { ...managedRole([PROD]).Role, RoleId: "AROA1" }
    }),
    "iam get-policy": ownedBoundary(),
    "iam delete-policy": ok()
  };
  const rollback = (
    aws: ReturnType<typeof fakeAws>,
    target: AwsSetupRollbackTarget = boundaryTarget
  ) =>
    rollbackAwsSetupChanges(
      {
        repo: "octo/shop",
        repository: { ok: true, repoId: REPO_ID },
        environment: "dev",
        roleArn: ROLE_ARN,
        targets: [target]
      },
      {
        ...aws.ports,
        listOtherEnvironments: async () => ({ ok: true, environments: [] })
      }
    );

  it("deletes the boundary it created", async () => {
    const aws = fakeAws(script);
    expect(await rollback(aws)).toEqual([
      expect.objectContaining({ key: "boundary", outcome: "deleted" })
    ]);
    expect(aws.find("iam delete-policy")).toEqual([
      "iam",
      "delete-policy",
      "--policy-arn",
      BOUNDARY.arn
    ]);
  });

  it("deletes the boundary it created when the role is gone", async () => {
    const aws = fakeAws({
      ...script,
      "iam get-role": fail(
        "An error occurred (NoSuchEntity) when calling GetRole"
      )
    });
    expect(await rollback(aws)).toEqual([
      expect.objectContaining({ key: "boundary", outcome: "deleted" })
    ]);
  });

  it("keeps a boundary that was created again", async () => {
    const aws = fakeAws({
      ...script,
      "iam get-policy": ownedBoundary({ PolicyId: "ANPA2" })
    });
    const [result] = await rollback(aws);
    expect(result).toMatchObject({ key: "boundary", outcome: "skipped" });
    expect(result?.detail).toContain(
      "because it was deleted and created again after this setup"
    );
    expect(aws.find("iam delete-policy")).toBeUndefined();
  });

  it("warns when IAM reports the boundary is still in use", async () => {
    const aws = fakeAws({
      ...script,
      "iam delete-policy": fail(
        "An error occurred (DeleteConflict) when calling the DeletePolicy operation"
      )
    });
    const [result] = await rollback(aws);
    expect(result).toMatchObject({ key: "boundary", outcome: "warning" });
    expect(result?.detail).toContain(
      `Could not delete permissions boundary ${BOUNDARY.arn}`
    );
  });

  it.each([
    ["at the read", { "iam get-policy": NO_BOUNDARY }],
    [
      "at the delete",
      {
        "iam delete-policy": fail(
          "An error occurred (NoSuchEntity) when calling the DeletePolicy operation"
        )
      }
    ]
  ])("reports a boundary that is already gone %s", async (_label, gone) => {
    const aws = fakeAws({ ...script, ...gone });
    expect(await rollback(aws)).toEqual([
      expect.objectContaining({ key: "boundary", outcome: "not_found" })
    ]);
  });

  it("warns without deleting when it can't read the boundary", async () => {
    const aws = fakeAws({
      ...script,
      "iam get-policy": fail(
        "An error occurred (AccessDenied) when calling the GetPolicy operation"
      )
    });
    const [result] = await rollback(aws);
    expect(result).toMatchObject({ key: "boundary", outcome: "warning" });
    expect(result?.detail).toContain(
      `Could not read permissions boundary ${BOUNDARY.arn}`
    );
    expect(aws.find("iam delete-policy")).toBeUndefined();
  });
});

describe("rollbackAwsSetupChanges and the app-roles policy", () => {
  const policyTarget = (key: string, policyName: string) => ({
    key,
    artifactType: "aws_role_policy" as const,
    roleArn: ROLE_ARN,
    roleName: ROLE,
    roleId: "AROA1",
    policyName
  });
  // Setup journals the app-roles policy first, even when it already existed.
  const targets = [
    policyTarget("appRoles", APP_ROLES_POLICY),
    policyTarget("policy", POLICY)
  ];
  const script: Script = {
    "--version": ok("aws-cli/2.17.0"),
    "sts get-caller-identity": ok({ Account: ACCOUNT }),
    "iam get-role": ok({
      Role: { ...managedRole([PROD]).Role, RoleId: "AROA1" }
    }),
    "iam delete-role-policy": ok()
  };
  const rollback = (aws: ReturnType<typeof fakeAws>) =>
    rollbackAwsSetupChanges(
      {
        repo: "octo/shop",
        repository: { ok: true, repoId: REPO_ID },
        environment: "dev",
        roleArn: ROLE_ARN,
        targets
      },
      {
        ...aws.ports,
        listOtherEnvironments: async () => ({ ok: true, environments: [] })
      }
    );
  const outcomes = (result: AwsSetupRollbackOutcome[]) =>
    Object.fromEntries(result.map((entry) => [entry.key, entry.outcome]));
  const deletedPolicies = (aws: ReturnType<typeof fakeAws>) =>
    aws.calls
      .filter((args) => args[1] === "delete-role-policy")
      .map((args) => args[args.indexOf("--policy-name") + 1]);

  it("removes a policy another setup put once this setup's environment policy is gone", async () => {
    // IAM may still list the environment policy just deleted.
    const aws = fakeAws({
      ...script,
      "iam list-role-policies": ok({ PolicyNames: [APP_ROLES_POLICY, POLICY] })
    });
    expect(outcomes(await rollback(aws))).toEqual({
      policy: "deleted",
      appRoles: "deleted"
    });
    expect(deletedPolicies(aws)).toEqual([POLICY, APP_ROLES_POLICY]);
  });

  it("keeps the policy while another environment of the repository remains", async () => {
    const aws = fakeAws({
      ...script,
      "iam list-role-policies": ok({
        PolicyNames: [
          APP_ROLES_POLICY,
          awsEnvironmentPolicyName(REPO_ID, "prod")
        ]
      })
    });
    expect(outcomes(await rollback(aws))).toEqual({
      policy: "deleted",
      appRoles: "skipped"
    });
    expect(deletedPolicies(aws)).toEqual([POLICY]);
  });

  it("keeps the policy when this setup's environment policy couldn't be deleted", async () => {
    const aws = fakeAws({
      ...script,
      "iam delete-role-policy": fail("AccessDenied")
    });
    const result = await rollback(aws);
    expect(outcomes(result)).toEqual({
      policy: "warning",
      appRoles: "warning"
    });
    expect(result.find((entry) => entry.key === "appRoles")?.detail).toBe(
      `Kept policy ${APP_ROLES_POLICY} on IAM role ${ROLE}, because Radius couldn't delete policy ${POLICY} first.`
    );
    expect(deletedPolicies(aws)).toEqual([POLICY]);
  });
});

describe("readAwsEnvironmentPolicy", () => {
  const signedIn: Script = {
    "--version": freeChecks["--version"],
    "sts get-caller-identity": ok({ Account: ACCOUNT })
  };
  const read = (aws: ReturnType<typeof fakeAws>, roleArn = ROLE_ARN) =>
    readAwsEnvironmentPolicy(
      { roleArn, repoId: REPO_ID, environment: "dev" },
      aws.ports
    );

  it("finds the environment's policy on the role", async () => {
    const aws = fakeAws({
      ...signedIn,
      "iam get-role-policy": ok({ RoleName: ROLE, PolicyName: POLICY })
    });
    expect(await read(aws)).toEqual({ ok: true, present: true });
    expect(aws.find("iam get-role-policy")).toEqual([
      "iam",
      "get-role-policy",
      "--role-name",
      ROLE,
      "--policy-name",
      POLICY,
      "--output",
      "json"
    ]);
  });

  it.each([
    [
      "the policy",
      "An error occurred (NoSuchEntity) when calling the GetRolePolicy operation: The role policy with name x cannot be found."
    ],
    [
      "the role",
      "An error occurred (NoSuchEntity) when calling the GetRolePolicy operation: The role with name x cannot be found."
    ]
  ])("reports no policy when IAM has no %s", async (_label, stderr) => {
    const aws = fakeAws({ ...signedIn, "iam get-role-policy": fail(stderr) });
    expect(await read(aws)).toEqual({ ok: true, present: false });
  });

  it("reports a read IAM refused", async () => {
    const aws = fakeAws({
      ...signedIn,
      "iam get-role-policy": fail(
        "An error occurred (AccessDenied) when calling the GetRolePolicy operation"
      )
    });
    expect(await read(aws)).toEqual({
      ok: false,
      message: expect.stringMatching(
        new RegExp(
          `^Could not read policy ${POLICY} on IAM role ${ROLE} \\(.*AccessDenied`
        )
      )
    });
  });

  it("reads nothing in another account", async () => {
    const aws = fakeAws({
      ...signedIn,
      "sts get-caller-identity": ok({ Account: "210987654321" })
    });
    expect(await read(aws)).toEqual({
      ok: false,
      message: expect.stringContaining(
        "Your AWS CLI session is signed in to account 210987654321"
      )
    });
    expect(aws.find("iam get-role-policy")).toBeUndefined();
  });

  it.each([
    ["not a role ARN", "radius-deploy-octo-shop"],
    [
      "outside the commercial partition",
      `arn:aws-us-gov:iam::${ACCOUNT}:role/${ROLE}`
    ]
  ])("reads nothing for a role ARN %s", async (_label, roleArn) => {
    const aws = fakeAws({});
    expect(await read(aws, roleArn)).toEqual({
      ok: false,
      message: `"${roleArn}" is not an IAM role ARN in the commercial AWS partition.`
    });
    expect(aws.calls).toEqual([]);
  });
});
