import { GCP_WORKLOAD_IDENTITY_PROVIDER_VARIABLE } from "./platforms/gcp.js";
import {
  GCP_ACCESS_VARIABLE,
  GCP_GKE_CLUSTER_VARIABLE,
  GCP_GKE_LOCATION_VARIABLE,
  GCP_GKE_RBAC_USER_VARIABLE
} from "./platforms/gcp-gke.js";
import {
  PLUGIN_CLOUD_CLUSTER_VARIABLE,
  PLUGIN_CLOUD_CREDENTIAL_VARIABLE,
  PLUGIN_CLOUD_FIELDS_VARIABLE,
  PLUGIN_CLOUD_IMAGE_VARIABLE,
  PLUGIN_CLOUD_PACK_VARIABLE,
  PLUGIN_CLOUD_SCOPE_VARIABLE,
  PLUGIN_CLOUD_VARIABLE,
  type PluginCloudSettings
} from "./platforms/plugin-cloud.js";

export const AWS_TRUST_SUBJECTS_VARIABLE = "AWS_TRUST_SUBJECTS";
// The permissions boundary the containers Recipe puts on every app role.
export const AWS_APP_BOUNDARY_ARN_VARIABLE = "AWS_APP_BOUNDARY_ARN";
// "true" once an AWS environment's deletion has deleted its Radius
// environment, set right before the deletion removes the environment's AWS
// access. Setup sets it to "false".
export const RADIUS_ENVIRONMENT_DELETED_VARIABLE = "RADIUS_ENVIRONMENT_DELETED";

export interface SetupProviderConfigurationInput {
  clientId?: string;
  tenantId?: string;
  subscriptionId?: string;
  resourceGroup?: string;
  clusterResourceGroup?: string;
  cluster?: string;
  location?: string;
  namespace?: string;
  roleArn?: string;
  region?: string;
  accountId?: string;
  vpcId?: string;
  subnetIds?: string;
  // AWS only: the GitHub OIDC subjects setup added to the role's trust.
  trustSubjects?: readonly string[];
  // AWS only: the environment's app-role permissions boundary.
  appBoundaryArn?: string;
  // GCP only.
  projectId?: string;
  projectNumber?: string;
  workloadIdentityProvider?: string;
  bucketPrefix?: string;
  // Where workloads run: "gke", a GKE cluster in the project; "kind", a
  // cluster a self-hosted runner shares a Docker network with; or "runner",
  // the control plane's own cluster.
  gcpCluster?: string;
  // GKE only: the cluster, and the Kubernetes user setup bound cluster-admin.
  gkeCluster?: string;
  gkeLocation?: string;
  gkeRbacUser?: string;
  // The grants setup made, as a GcpAccessRecord's JSON, so environment delete
  // removes them. Empty when setup made none, as in fake mode.
  gcpAccess?: string;
  // True when deploys call the prototype's GCP fake instead of Google.
  gcpFake?: boolean;
  // Plugin clouds only. The secret values are never part of the setup data:
  // see `writeEnvironmentSecrets`.
  pluginCloud?: PluginCloudSettings;
}

export interface SetupProviderCredentialPorts {
  azureCredential(): {
    clientId?: unknown;
    tenantId?: unknown;
    subscriptionId?: unknown;
  };
  awsCredential(): { region?: unknown; accountId?: unknown };
  optionalString(value: unknown): string;
}

export interface SetupProviderCredentialStatus {
  provider: string;
  credentialsComplete: boolean;
}

export type SetupProviderConfigurationEvent =
  | { kind: "configuration-started" }
  | { kind: "azure-values-configured"; count: number }
  | { kind: "credentials-missing"; provider: string }
  | { kind: "azure-role-guidance"; assignee: string; scope: string };

export interface SetupProviderConfigurationPorts extends SetupProviderCredentialPorts {
  setEnvironmentVariable(name: string, value: unknown): Promise<boolean>;
  // Saves the values a person entered for a plugin cloud as secrets on the
  // GitHub environment. They reach nothing else.
  writeEnvironmentSecrets(): Promise<void>;
  report(event: SetupProviderConfigurationEvent): void;
}

export function cloudCredentialsComplete(
  provider: string,
  creds: {
    clientId?: string;
    tenantId?: string;
    subscriptionId?: string;
    roleArn?: string;
    workloadIdentityProvider?: string;
  }
): boolean {
  if (provider === "azure") {
    return !!(creds.clientId && creds.tenantId && creds.subscriptionId);
  }
  if (provider === "gcp") return !!creds.workloadIdentityProvider;
  return !!creds.roleArn;
}

export function setupProviderCredentialStatus(
  provider: string,
  data: SetupProviderConfigurationInput,
  ports: SetupProviderCredentialPorts
): SetupProviderCredentialStatus {
  if (provider === "azure") {
    const azureCreds = ports.azureCredential();
    return {
      provider: "azure",
      credentialsComplete: cloudCredentialsComplete("azure", {
        clientId: data.clientId || ports.optionalString(azureCreds.clientId),
        tenantId: data.tenantId || ports.optionalString(azureCreds.tenantId),
        subscriptionId:
          data.subscriptionId || ports.optionalString(azureCreds.subscriptionId)
      })
    };
  }
  if (provider === "gcp") {
    return {
      provider: "gcp",
      credentialsComplete: cloudCredentialsComplete("gcp", {
        workloadIdentityProvider: data.workloadIdentityProvider || ""
      })
    };
  }
  if (data.pluginCloud) return { provider, credentialsComplete: true };
  return {
    provider: "aws",
    credentialsComplete: cloudCredentialsComplete("aws", {
      roleArn: data.roleArn || ""
    })
  };
}

export function azureRoleScope(
  subscriptionId: string,
  resourceGroup?: string
): string {
  const rg = (resourceGroup || "").trim();
  return rg ?
      `/subscriptions/${subscriptionId}/resourceGroups/${rg}`
    : `/subscriptions/${subscriptionId}`;
}

export async function applySetupProviderConfiguration(
  provider: string,
  data: SetupProviderConfigurationInput,
  ports: SetupProviderConfigurationPorts
): Promise<SetupProviderCredentialStatus> {
  ports.report({ kind: "configuration-started" });
  // Preserve legacy read order, including the independent readiness read.
  const azureCreds = ports.azureCredential();
  const awsCreds = ports.awsCredential();
  const status = setupProviderCredentialStatus(provider, data, ports);

  if (provider === "azure") {
    const clientId = data.clientId || ports.optionalString(azureCreds.clientId);
    const tenantId = data.tenantId || ports.optionalString(azureCreds.tenantId);
    const subscriptionId =
      data.subscriptionId || ports.optionalString(azureCreds.subscriptionId);
    const rg = data.resourceGroup || "";
    const clusterRg = data.clusterResourceGroup || "";
    const k8s = data.cluster || "";

    await ports.setEnvironmentVariable("AZURE_CLIENT_ID", clientId);
    await ports.setEnvironmentVariable("AZURE_TENANT_ID", tenantId);
    await ports.setEnvironmentVariable("AZURE_SUBSCRIPTION_ID", subscriptionId);
    await ports.setEnvironmentVariable("AZURE_RESOURCE_GROUP", rg);
    await ports.setEnvironmentVariable("AZURE_AKS_CLUSTER_NAME", k8s);
    await ports.setEnvironmentVariable("AZURE_AKS_RESOURCE_GROUP", clusterRg);
    await ports.setEnvironmentVariable("AZURE_LOCATION", data.location);
    await ports.setEnvironmentVariable("KUBERNETES_NAMESPACE", data.namespace);

    ports.report({
      kind: "azure-values-configured",
      count: [
        clientId,
        tenantId,
        subscriptionId,
        rg,
        k8s,
        clusterRg,
        data.location,
        data.namespace
      ].filter(Boolean).length
    });
    if (!status.credentialsComplete) {
      ports.report({ kind: "credentials-missing", provider: "azure" });
    } else {
      ports.report({
        kind: "azure-role-guidance",
        assignee: clientId,
        scope: azureRoleScope(subscriptionId, rg)
      });
    }
    return status;
  }

  if (provider === "gcp") {
    // The marker first, as AWS writes its role first: a setup that stops
    // part way leaves an environment that still reads as GCP, and the GCP
    // workflows' input check names what is missing.
    await ports.setEnvironmentVariable(
      GCP_WORKLOAD_IDENTITY_PROVIDER_VARIABLE,
      data.workloadIdentityProvider || ""
    );
    await ports.setEnvironmentVariable("GCP_PROJECT_ID", data.projectId);
    await ports.setEnvironmentVariable(
      "GCP_PROJECT_NUMBER",
      data.projectNumber
    );
    await ports.setEnvironmentVariable("GCP_REGION", data.region);
    await ports.setEnvironmentVariable("GCP_BUCKET_PREFIX", data.bucketPrefix);
    await ports.setEnvironmentVariable(
      "RADIUS_GCP_CLUSTER",
      data.gcpCluster || "kind"
    );
    // Written for every cluster, so moving an environment off GKE clears them.
    const gke = data.gcpCluster === "gke";
    await ports.setEnvironmentVariable(
      GCP_GKE_CLUSTER_VARIABLE,
      gke ? data.gkeCluster || "" : ""
    );
    await ports.setEnvironmentVariable(
      GCP_GKE_LOCATION_VARIABLE,
      gke ? data.gkeLocation || "" : ""
    );
    await ports.setEnvironmentVariable(
      GCP_GKE_RBAC_USER_VARIABLE,
      gke ? data.gkeRbacUser || "" : ""
    );
    await ports.setEnvironmentVariable(
      GCP_ACCESS_VARIABLE,
      data.gcpAccess || ""
    );
    await ports.setEnvironmentVariable(
      "RADIUS_GCP_FAKE",
      data.gcpFake === true ? "true" : "false"
    );
    await ports.setEnvironmentVariable("KUBERNETES_NAMESPACE", data.namespace);
    await ports.setEnvironmentVariable(
      RADIUS_ENVIRONMENT_DELETED_VARIABLE,
      "false"
    );
    if (!status.credentialsComplete) {
      ports.report({ kind: "credentials-missing", provider: "gcp" });
    }
    return status;
  }

  if (data.pluginCloud) {
    const settings = data.pluginCloud;
    // The marker first, as GCP does.
    await ports.setEnvironmentVariable(PLUGIN_CLOUD_VARIABLE, provider);
    await ports.setEnvironmentVariable(
      PLUGIN_CLOUD_IMAGE_VARIABLE,
      settings.image
    );
    await ports.setEnvironmentVariable(
      PLUGIN_CLOUD_SCOPE_VARIABLE,
      settings.scope
    );
    await ports.setEnvironmentVariable(
      PLUGIN_CLOUD_CREDENTIAL_VARIABLE,
      settings.credential
    );
    await ports.setEnvironmentVariable(
      PLUGIN_CLOUD_FIELDS_VARIABLE,
      settings.fields.join(",")
    );
    await ports.setEnvironmentVariable(
      PLUGIN_CLOUD_PACK_VARIABLE,
      settings.recipePack
    );
    await ports.setEnvironmentVariable(
      PLUGIN_CLOUD_CLUSTER_VARIABLE,
      data.cluster || ""
    );
    await ports.setEnvironmentVariable("KUBERNETES_NAMESPACE", data.namespace);
    await ports.setEnvironmentVariable(
      RADIUS_ENVIRONMENT_DELETED_VARIABLE,
      "false"
    );
    await ports.writeEnvironmentSecrets();
    return status;
  }

  const roleArn = data.roleArn || "";
  const region =
    data.region || ports.optionalString(awsCreds.region) || "us-east-1";
  const accountId = data.accountId || ports.optionalString(awsCreds.accountId);
  const k8s = data.cluster || "";

  await ports.setEnvironmentVariable("AWS_ROLE_ARN", roleArn);
  await ports.setEnvironmentVariable(
    AWS_APP_BOUNDARY_ARN_VARIABLE,
    data.appBoundaryArn || ""
  );
  await ports.setEnvironmentVariable("AWS_REGION", region);
  await ports.setEnvironmentVariable("AWS_ACCOUNT_ID", accountId);
  await ports.setEnvironmentVariable("AWS_EKS_CLUSTER_NAME", k8s);
  await ports.setEnvironmentVariable("RADIUS_VPC_ID", data.vpcId);
  await ports.setEnvironmentVariable("RADIUS_SUBNET_IDS", data.subnetIds);
  await ports.setEnvironmentVariable("KUBERNETES_NAMESPACE", data.namespace);
  // The exact subjects setup trusted, so environment deletion removes those even
  // after the repository is renamed.
  if (data.trustSubjects && data.trustSubjects.length > 0) {
    await ports.setEnvironmentVariable(
      AWS_TRUST_SUBJECTS_VARIABLE,
      JSON.stringify(data.trustSubjects)
    );
  }
  // Setting up an environment whose deletion stopped part way clears that
  // deletion's record, so deleting it again runs the delete workflow and its
  // check for deployed applications. Deletion reads it only for an
  // environment with a deploy role.
  if (roleArn) {
    await ports.setEnvironmentVariable(
      RADIUS_ENVIRONMENT_DELETED_VARIABLE,
      "false"
    );
  }
  if (!status.credentialsComplete) {
    ports.report({ kind: "credentials-missing", provider: "aws" });
  }
  return status;
}
