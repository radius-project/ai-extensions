import { describe, expect, it } from "vitest";
import {
  ACCOUNT,
  addAwsEnvironment,
  appBoundary,
  APPLICATION,
  appRoleName,
  containerTags,
  createCleanupScenario,
  MAIN,
  NAMESPACE,
  POD_IDENTITY_TRUST,
  REPO_ID,
  tagList,
  type CleanupScenario
} from "../../support/aws/cleanup-scenario.js";
import { lagging } from "../../support/aws/lagging.js";
import {
  checkAwsPodIdentity,
  readAppRolePolicy,
  type AwsPodIdentityExpectation
} from "./aws-pod-identity.js";
import { AWS_SETTLE_MS, AWS_SETTLE_POLL_MS } from "./aws-timeout-budget.js";

const ENVIRONMENT = "radtest-aws-aaaa11112222";
const OTHER = "radtest-aws-bbbb33334444";
const EXPECTED: AwsPodIdentityExpectation = {
  accountId: ACCOUNT,
  repositoryId: REPO_ID,
  environment: ENVIRONMENT,
  cluster: MAIN,
  namespace: NAMESPACE,
  containers: ["web"]
};

async function deployed(): Promise<CleanupScenario> {
  const s = createCleanupScenario();
  await addAwsEnvironment(s, ENVIRONMENT, { deployed: true });
  return s;
}

function check(
  s: CleanupScenario,
  state: "deployed" | "deleted",
  expected = EXPECTED
) {
  return checkAwsPodIdentity(s.ports, expected, state);
}

function addRole(s: CleanupScenario, name: string, path: string) {
  return s.aws.addRole({
    name,
    trust: POD_IDENTITY_TRUST,
    path,
    boundary: appBoundary(ENVIRONMENT).arn,
    tags: tagList(containerTags(ENVIRONMENT))
  });
}

function association(s: CleanupScenario) {
  const [item] = [
    ...s.aws.clusters.get(`${MAIN.region}:${MAIN.name}`)!.podIdentity.values()
  ];
  return item!;
}

describe("checkAwsPodIdentity", () => {
  it("finds each container's app role and association while deployed, and neither once the app is deleted", async () => {
    const s = await deployed();
    // Names that only start like the Recipe's don't count.
    addRole(
      s,
      "radius-app-web-api-1234567890123",
      appBoundary(ENVIRONMENT).path
    );
    addRole(s, "radius-app-web-UPPERCASE0000", appBoundary(ENVIRONMENT).path);
    expect(await check(s, "deployed")).toEqual([]);

    await s.ports.github.deleteApplication(ENVIRONMENT, APPLICATION);
    s.aws.roles.delete("radius-app-web-api-1234567890123");
    s.aws.roles.delete("radius-app-web-uppercase0000");
    const start = s.clock.now;
    expect(await check(s, "deleted")).toEqual([]);
    expect(s.clock.now - start).toBeLessThan(AWS_SETTLE_POLL_MS);
  });

  it("names the app role and association still there after the app is deleted", async () => {
    const s = await deployed();
    const role = s.aws.role(appRoleName(ENVIRONMENT))!;
    // An association for the container whose role is elsewhere is also left.
    const outside = s.aws.addRole({
      name: "elsewhere",
      trust: POD_IDENTITY_TRUST
    });
    const stray = s.aws.addPodIdentityAssociation(MAIN.region, MAIN.name, {
      namespace: NAMESPACE,
      serviceAccount: "radius-app-api",
      roleArn: outside.Arn
    });
    expect(
      await check(s, "deleted", { ...EXPECTED, containers: ["web", "api"] })
    ).toEqual([
      `App role ${role.Arn} is still there.`,
      `Pod Identity association ${association(s).associationId} (${NAMESPACE}/radius-app-web) on cluster ${MAIN.name} is still there.`,
      `Pod Identity association ${stray.associationId} (${NAMESPACE}/radius-app-api) on cluster ${MAIN.name} is still there.`
    ]);
  });

  it.each([
    [
      "only under another repository's path",
      (s: CleanupScenario) => {
        s.aws.roles.delete(appRoleName(ENVIRONMENT));
        addRole(s, appRoleName(ENVIRONMENT), `/radius/apps/42/${ENVIRONMENT}/`);
        return [
          `Container web has no app role named radius-app-web-<uniqueString> under role${appBoundary(ENVIRONMENT).path}.`
        ];
      }
    ],
    [
      "tagged for another environment",
      (s: CleanupScenario) => {
        const role = s.aws.role(appRoleName(ENVIRONMENT))!;
        role.Tags = tagList(containerTags(OTHER));
        return [
          `App role ${role.Arn} is not tagged radapp.io/environment for ${ENVIRONMENT}.`
        ];
      }
    ],
    [
      "on another environment's boundary",
      (s: CleanupScenario) => {
        const role = s.aws.role(appRoleName(ENVIRONMENT))!;
        role.boundary = appBoundary(OTHER).arn;
        return [
          `App role ${role.Arn} has permissions boundary ${appBoundary(OTHER).arn}, not ${appBoundary(ENVIRONMENT).arn}.`
        ];
      }
    ],
    [
      "without a boundary",
      (s: CleanupScenario) => {
        const role = s.aws.role(appRoleName(ENVIRONMENT))!;
        role.boundary = "";
        return [
          `App role ${role.Arn} has permissions boundary (none), not ${appBoundary(ENVIRONMENT).arn}.`
        ];
      }
    ],
    [
      "with an association that uses another role",
      (s: CleanupScenario) => {
        const item = association(s);
        item.roleArn = `arn:aws:iam::${ACCOUNT}:role/radius-app-web-other`;
        return [
          `Pod Identity association ${item.associationId} (${NAMESPACE}/radius-app-web) on cluster ${MAIN.name} uses ${item.roleArn}, not ${s.aws.role(appRoleName(ENVIRONMENT))!.Arn}.`
        ];
      }
    ],
    [
      "without an association",
      (s: CleanupScenario) => {
        s.aws.clusters.get(`${MAIN.region}:${MAIN.name}`)!.podIdentity.clear();
        return [
          `Cluster ${MAIN.name} has no Pod Identity association for ${NAMESPACE}/radius-app-web.`
        ];
      }
    ],
    [
      "with two roles for one container",
      (s: CleanupScenario) => {
        addRole(
          s,
          "radius-app-web-zzzzzzzzzzzzz",
          appBoundary(ENVIRONMENT).path
        );
        return [
          `Container web has 2 app roles named radius-app-web-<uniqueString> under role${appBoundary(ENVIRONMENT).path}.`
        ];
      }
    ]
  ])("reports a container %s", async (_case, change) => {
    const s = await deployed();
    const differences = change(s);
    expect(await check(s, "deployed")).toEqual(differences);
  });

  it("matches a long container name the way the Recipe shortens its role name", async () => {
    const s = createCleanupScenario();
    await addAwsEnvironment(s, ENVIRONMENT);
    const container = "a".repeat(45);
    const role = addRole(
      s,
      `radius-app-${"a".repeat(39)}-0123456789abc`,
      appBoundary(ENVIRONMENT).path
    );
    s.aws.addPodIdentityAssociation(MAIN.region, MAIN.name, {
      namespace: NAMESPACE,
      serviceAccount: `radius-app-${container}`,
      roleArn: role.Arn
    });
    expect(
      await check(s, "deployed", { ...EXPECTED, containers: [container] })
    ).toEqual([]);
  });

  it("throws when it can't read", async () => {
    const s = await deployed();
    s.aws.refuseOnce("iam list-roles", "AccessDenied");
    await expect(check(s, "deployed")).rejects.toThrow(
      /aws iam list-roles: .*AccessDenied/
    );
    s.aws.refuseOnce("iam get-role", "AccessDenied");
    await expect(check(s, "deployed")).rejects.toThrow(
      /aws iam get-role: .*AccessDenied/
    );
    const noRole = async (args: string[]) =>
      args[1] === "get-role" ?
        { code: 0, stdout: "{}", stderr: "" }
      : s.outside.runAws(args);
    await expect(
      checkAwsPodIdentity({ ...s.ports, runAws: noRole }, EXPECTED, "deployed")
    ).rejects.toThrow(
      `IAM did not describe app role ${appRoleName(ENVIRONMENT)}.`
    );
    // A failed read isn't retried in the settle window.
    const start = s.clock.now;
    s.aws.refuseOnce("eks list-pod-identity-associations", "AccessDenied");
    await expect(check(s, "deleted")).rejects.toThrow(
      /aws eks list-pod-identity-associations: .*AccessDenied/
    );
    expect(s.clock.now - start).toBeLessThan(AWS_SETTLE_POLL_MS);
  });
});

describe("checkAwsPodIdentity after a delete that takes a while to show", () => {
  // The app delete, with the association deleted through EKS so the lag
  // applies, and the list and describe both answering as before it.
  async function deleteSlowly(stale: number) {
    const s = await deployed();
    const lags = [
      lagging(
        s,
        "delete-pod-identity-association",
        "list-pod-identity-associations",
        stale
      ),
      lagging(
        s,
        "delete-pod-identity-association",
        "describe-pod-identity-association",
        stale
      )
    ];
    expect(await check(s, "deployed")).toEqual([]);
    const id = association(s).associationId;
    s.aws.roles.delete(appRoleName(ENVIRONMENT));
    expect(
      s.aws.run([
        "eks",
        "delete-pod-identity-association",
        "--region",
        MAIN.region,
        "--cluster-name",
        MAIN.name,
        "--association-id",
        id
      ]).code
    ).toBe(0);
    return { s, id, lags, start: s.clock.now };
  }

  it("passes once the deleted association stops showing", async () => {
    const { s, lags, start } = await deleteSlowly(3);
    expect(await check(s, "deleted")).toEqual([]);
    expect(lags.map((lag) => lag.left())).toEqual([0, 0]);
    expect(s.clock.now - start).toBeGreaterThanOrEqual(3 * AWS_SETTLE_POLL_MS);
  });

  it("reports the association still there when it outlasts the window", async () => {
    const { s, id, lags, start } = await deleteSlowly(1000);
    expect(await check(s, "deleted")).toEqual([
      `Pod Identity association ${id} (${NAMESPACE}/radius-app-web) on cluster ${MAIN.name} is still there.`
    ]);
    expect(lags[0]!.left()).toBeGreaterThan(0);
    expect(s.clock.now - start).toBeGreaterThanOrEqual(AWS_SETTLE_MS);
  });
});

describe("readAppRolePolicy", () => {
  it("reads one inline policy of the container's app role", async () => {
    const s = await deployed();
    expect(
      await readAppRolePolicy(s.ports, EXPECTED, "web", "connections")
    ).toEqual({ Version: "2012-10-17", Statement: [] });
  });

  it("fails without exactly one app role, or when IAM can't read the policy", async () => {
    const none = createCleanupScenario();
    await expect(
      readAppRolePolicy(none.ports, EXPECTED, "web", "connections")
    ).rejects.toThrow(
      `Container web has 0 app roles named radius-app-web-<uniqueString> under role${appBoundary(ENVIRONMENT).path}, not one.`
    );

    const two = await deployed();
    addRole(two, "radius-app-web-zzzzzzzzzzzzz", appBoundary(ENVIRONMENT).path);
    await expect(
      readAppRolePolicy(two.ports, EXPECTED, "web", "connections")
    ).rejects.toThrow("Container web has 2 app roles");

    const missing = await deployed();
    await expect(
      readAppRolePolicy(missing.ports, EXPECTED, "web", "other")
    ).rejects.toThrow("NoSuchEntity");
  });
});
