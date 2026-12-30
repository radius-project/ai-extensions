import { isPluginCloudName } from "./platforms/plugin-cloud.js";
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
  // GCP only: see the canvas's EnvironmentTarget.
  gcpProjectId?: string;
  gcpAccess?: string;
  gcpFake?: boolean;
}

interface ActiveDeployment {
  identity?: DeploymentApplicationIdentity;
  app: string;
  status: string;
}

export type EnvironmentDeleteAdmission<Operation> =
  | { kind: "duplicate"; operation: Operation }
  | { kind: "mutation-in-progress" }
  | { kind: "mutation-unreadable"; error: unknown }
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
      provider: string;
      target: EnvironmentDeleteTarget;
    };

export async function admitEnvironmentDelete<Operation>(
  input: {
    repo: string;
    environment: string;
    awsEnabled: boolean;
    // Off unless the composition root turns GCP on.
    gcpEnabled?: boolean;
    // The same for the clouds that Radius plugins add.
    pluginCloudsEnabled?: boolean;
  },
  ports: {
    activeDeleteOperation(repo: string, environment: string): Operation | null;
    // The per-environment claim deploys and application deletes hold while
    // they run. Null when another mutation holds it. Admission only checks
    // the claim; the delete workflow takes it again while it runs.
    reserveMutation(
      repo: string,
      environment: string
    ): Promise<(() => void) | null>;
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
  const { repo, environment } = input;
  const operation = ports.activeDeleteOperation(repo, environment);
  if (operation !== null) return { kind: "duplicate", operation };

  // A deploy writes its first deployment record seconds after it is
  // dispatched, so the record check below cannot see one that just started.
  let release: (() => void) | null;
  try {
    release = await ports.reserveMutation(repo, environment);
  } catch (error) {
    return { kind: "mutation-unreadable", error };
  }
  if (!release) return { kind: "mutation-in-progress" };
  try {
    return await admitUnclaimed(input, ports);
  } finally {
    release();
  }
}

async function admitUnclaimed<Operation>(
  input: {
    repo: string;
    environment: string;
    awsEnabled: boolean;
    gcpEnabled?: boolean;
    pluginCloudsEnabled?: boolean;
  },
  ports: {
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
  if (
    provider === "azure" ||
    (provider === "aws" && awsEnabled) ||
    (provider === "gcp" && input.gcpEnabled === true) ||
    (isPluginCloudName(provider) && input.pluginCloudsEnabled === true)
  ) {
    return { kind: "admitted", provider, target };
  }
  return { kind: "provider-unsupported", provider };
}
