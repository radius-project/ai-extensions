import {
  pendingRunRefusal,
  type DeploymentApplicationIdentity
} from "./deployment-lookup-policy.js";

export interface EnvironmentDeleteTarget {
  provider: string;
  clientId: string;
  tenantId: string;
  repoId: number;
  roleArn?: string;
  trustSubjects?: string[] | null;
  region?: string;
  cluster?: string;
}

interface ActiveDeployment {
  identity?: DeploymentApplicationIdentity;
  app: string;
  status: string;
}

export type EnvironmentDeleteAdmission<Operation> =
  | { kind: "duplicate"; operation: Operation }
  | { kind: "deployment-unreadable"; error: unknown }
  | { kind: "identity-unavailable"; readFailed: boolean; reason?: string }
  | {
      kind: "app-deployed";
      app: string;
      state: "deleting" | "delete-failed" | "deployed";
    }
  | { kind: "target-unreadable"; error: unknown }
  | { kind: "provider-unsupported"; provider: string }
  | {
      kind: "admitted";
      provider: "azure" | "aws";
      target: EnvironmentDeleteTarget;
    };

export async function admitEnvironmentDelete<Operation>(
  input: { repo: string; environment: string; awsEnabled: boolean },
  ports: {
    activeDeleteOperation(repo: string, environment: string): Operation | null;
    readActiveDeployment(
      repo: string,
      environment: string
    ): Promise<ActiveDeployment | null>;
    discoverEnvironmentTarget(
      repo: string,
      environment: string
    ): Promise<EnvironmentDeleteTarget>;
  }
): Promise<EnvironmentDeleteAdmission<Operation>> {
  const { repo, environment, awsEnabled } = input;
  const operation = ports.activeDeleteOperation(repo, environment);
  if (operation !== null) return { kind: "duplicate", operation };

  let deployment: ActiveDeployment | null;
  try {
    deployment = await ports.readActiveDeployment(repo, environment);
  } catch (error) {
    return { kind: "deployment-unreadable", error };
  }
  if (deployment) {
    const { identity, app, status } = deployment;
    if (identity?.state !== "known") {
      return {
        kind: "identity-unavailable",
        readFailed:
          identity?.state === "unavailable" && identity.readFailed === true,
        reason:
          identity?.state === "pending" ?
            pendingRunRefusal("The environment was not deleted.")
          : identity?.reason
      };
    }
    return {
      kind: "app-deployed",
      app,
      state:
        status === "deleting" || status === "delete-failed" ?
          status
        : "deployed"
    };
  }

  let target: EnvironmentDeleteTarget;
  try {
    target = await ports.discoverEnvironmentTarget(repo, environment);
  } catch (error) {
    return { kind: "target-unreadable", error };
  }
  const { provider } = target;
  if (provider === "azure" || (provider === "aws" && awsEnabled)) {
    return { kind: "admitted", provider, target };
  }
  return { kind: "provider-unsupported", provider };
}
