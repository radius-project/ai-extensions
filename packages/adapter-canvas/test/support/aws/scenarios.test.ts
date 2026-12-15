import { afterEach, describe, expect, it } from "vitest";
import {
  configureOperationStore,
  operations
} from "../../../src/operations.js";
import { disabledOperationStore } from "../../../src/operation-store.js";
import { awsEnvironmentPolicyName } from "../../../src/aws-deploy-role-name.js";
import {
  CLUSTER,
  completedSetup,
  createAwsScenario,
  createDeleteOperation,
  deleteWorkflowProblem,
  ENVIRONMENT,
  REGION,
  ROLE,
  ROLE_ARN,
  runDelete,
  type AwsScenario
} from "./scenarios.js";

// The fake delete workflow must refuse what the real one can't get past, or
// a deletion that strips its access first would still pass.

afterEach(async () => {
  operations.clear();
  await configureOperationStore(disabledOperationStore());
});

async function setUp(): Promise<AwsScenario> {
  const s = await createAwsScenario("new");
  await completedSetup(s, "succeeded");
  return s;
}

describe("the fake delete workflow", () => {
  it("runs once setup has given the role what it needs", async () => {
    expect(deleteWorkflowProblem(await setUp())).toBeNull();
  });

  it("can't sign in once the role no longer trusts the environment", async () => {
    const s = await setUp();
    const role = s.aws.role(ROLE);
    if (!role) throw new Error("Setup created no role.");
    role.AssumeRolePolicyDocument = { Version: "2012-10-17", Statement: [] };
    expect(deleteWorkflowProblem(s)).toMatch(/sts:AssumeRoleWithWebIdentity/);
  });

  it("can't sign in to a role that is gone", async () => {
    const s = await setUp();
    s.aws.removeRole(ROLE);
    expect(deleteWorkflowProblem(s)).toMatch(/sts:AssumeRoleWithWebIdentity/);
  });

  it("fails its EKS check once the environment's policy is gone", async () => {
    const s = await setUp();
    s.aws
      .role(ROLE)
      ?.inline.delete(awsEnvironmentPolicyName(s.github.repoId, ENVIRONMENT));
    expect(deleteWorkflowProblem(s)).toMatch(
      /AccessDeniedException.*eks:DescribeCluster/
    );
  });

  it("fails its EKS check once the role's access entry is gone", async () => {
    const s = await setUp();
    s.aws.clusters.get(`${REGION}:${CLUSTER}`)?.entries.delete(ROLE_ARN);
    expect(deleteWorkflowProblem(s)).toMatch(/Unauthorized/);
  });

  it("refuses, as the real guard does, while an app is deployed, and changes nothing", async () => {
    const s = await setUp();
    s.appsDeployed = true;
    const aws = s.aws.snapshot();
    const op = createDeleteOperation(s);
    await runDelete(s, op);
    expect(op.state).toBe("action_required");
    expect(s.aws.snapshot()).toEqual(aws);
    expect(s.github.environment(ENVIRONMENT)).toBeDefined();
  });

  it("fails its preflight before its guard", async () => {
    const s = await setUp();
    s.appsDeployed = true;
    s.aws.clusters.get(`${REGION}:${CLUSTER}`)?.entries.delete(ROLE_ARN);
    const op = createDeleteOperation(s);
    await runDelete(s, op);
    expect(op.failure?.code).toBe("radius-env-delete-failed");
  });
});
