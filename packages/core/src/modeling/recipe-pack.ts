// Recipe-pack parsing and concrete-resource derivation. Pure: no I/O — the
// GitHub-fetching orchestration that feeds these helpers lives in
// ./recipe-resolver (behind the injected GitHub port).
//
// Under the recipe-pack model, the planned graph resolves each abstract Radius
// resource to the concrete cloud/k8s resource its recipe deploys. The authority
// for that mapping is the *default recipe pack* committed in
// radius-project/resource-types-contrib (recipe-packs/<provider>/*.bicep), NOT the
// individual recipe files under <Category>/<type>/recipes/. A pack declares a
// `Radius.Core/recipePacks` resource whose `recipes` map keys each Radius type to
// a recipe { kind, source }. The pack does not enumerate the concrete resources a
// recipe deploys — those live inside the recipe — so we derive ONE primary
// concrete resource per entry from its `source` via the curated map below.

export const RECIPE_PACK_REPO = "radius-project/resource-types-contrib";
export const RECIPE_PACK_REF = "main";

// The AWS deploy workflow, the planned graph, and show-radius-type.mjs (the
// type lookups of radius-app-plan and radius-app-complete) read the `aws-eks`
// recipe pack from this pinned resource-types-contrib commit, the merge of
// resource-types-contrib#588. Its MySQL, PostgreSQL, SQL Server, and MongoDB
// recipes store the Amazon RDS CA bundle in a `<name>-<engine>-rds-ca` Secret
// that radius-app-complete mounts. It also has the search `region` from
// resource-types-contrib#586, the optional MongoDB `password` from
// resource-types-contrib#569, and its containers recipe gives each container an
// IAM role capped by the appPermissionsBoundaryArn the workflow passes. The deploy also pins the pack's
// aws-eks recipes to this commit's image tag, so it must be a main commit that
// published them. #1130 moves this pin to the Radius release catalog.
export const AWS_EKS_RECIPE_PACK = {
  ref: "1e1e5464c68cb629d0548be6f3b1979e2152d2ec",
  path: "recipe-packs/aws-eks/aws-eks.bicep"
} as const;

// The `gcp-kubernetes` pack is a prototype on a resource-types-contrib branch.
// Its Cloud Storage and containers recipes aren't published to GHCR, so the GCP
// deploy workflow publishes them from this commit itself.
export const GCP_KUBERNETES_RECIPE_PACK = {
  ref: "54f4379b862447a5b12750af237f3acae8c7eccb",
  path: "recipe-packs/gcp-kubernetes/gcp-kubernetes.bicep"
} as const;

export const AWS_EKS_RECIPE_PACK_URL = `https://raw.githubusercontent.com/${RECIPE_PACK_REPO}/${AWS_EKS_RECIPE_PACK.ref}/${AWS_EKS_RECIPE_PACK.path}`;

// Provider → committed recipe-pack file and the ref it is read at. Azure reads
// the `azure-aks` pack, AWS the pinned `aws-eks` pack, and GCP the pinned
// `gcp-kubernetes` pack; any plain Kubernetes
// environment uses the committed kubernetes default pack.
const PROVIDER_PACK: Record<string, { path: string; ref: string }> = {
  azure: {
    path: "recipe-packs/azure-aks/azure-aks.bicep",
    ref: RECIPE_PACK_REF
  },
  aws: AWS_EKS_RECIPE_PACK,
  gcp: GCP_KUBERNETES_RECIPE_PACK,
  kubernetes: {
    path: "recipe-packs/kubernetes/default.bicep",
    ref: RECIPE_PACK_REF
  }
};

function recipePackForProvider(provider: string): {
  path: string;
  ref: string;
} {
  return Object.prototype.hasOwnProperty.call(PROVIDER_PACK, provider) ?
      PROVIDER_PACK[provider]
    : PROVIDER_PACK.kubernetes;
}

export function recipePackPathForProvider(provider: string): string {
  return recipePackForProvider(provider).path;
}

// GitHub contents API path for a provider's default recipe pack file.
export function recipePackContentPath(provider: string): string {
  const pack = recipePackForProvider(provider);
  return `/repos/${RECIPE_PACK_REPO}/contents/${pack.path}?ref=${pack.ref}`;
}

// One concrete resource derived from a recipe-pack entry's source.
export interface ConcreteResource {
  name: string;
  type: string;
  displayType: string;
  provider: string;
  apiVersion: string;
}

// A single recipe-pack entry: a Radius resource type mapped to a recipe.
export interface RecipePackEntry {
  resourceType: string;
  kind: string;
  source: string;
  // The recipe's registry is read over plain HTTP, as a local one is.
  plainHttp?: true;
}

// Curated map: normalized recipe source → the primary concrete resource its
// recipe deploys. Seeded from the two committed packs (azure-aks/azure-aks.bicep
// and kubernetes/default.bicep). Azure Verified Modules map 1:1 to an
// ARM resource type; Kubernetes recipes map to their primary workload/object (the
// supporting Secret/Service/etc. a recipe also creates are not modeled here).
// Keys are the source with the registry prefix and version tag stripped — see
// normalizeRecipeSource.
const SOURCE_CONCRETE_MAP: Record<
  string,
  { type: string; displayType: string; provider: string }
> = {
  // Azure Verified Modules (avm/res/<service>/<resource>) → ARM types.
  "avm/res/cache/redis-enterprise": {
    type: "Microsoft.Cache/redisEnterprise",
    displayType: "Azure Cache for Redis Enterprise",
    provider: "azure"
  },
  "avm/res/cognitive-services/account": {
    type: "Microsoft.CognitiveServices/accounts",
    displayType: "Azure AI Services",
    provider: "azure"
  },
  "avm/res/search/search-service": {
    type: "Microsoft.Search/searchServices",
    displayType: "Azure AI Search",
    provider: "azure"
  },
  "avm/res/document-db/database-account": {
    type: "Microsoft.DocumentDB/databaseAccounts",
    displayType: "Azure Cosmos DB",
    provider: "azure"
  },
  "avm/res/db-for-my-sql/flexible-server": {
    type: "Microsoft.DBforMySQL/flexibleServers",
    displayType: "Azure Database for MySQL",
    provider: "azure"
  },
  "avm/res/db-for-postgre-sql/flexible-server": {
    type: "Microsoft.DBforPostgreSQL/flexibleServers",
    displayType: "Azure Database for PostgreSQL",
    provider: "azure"
  },
  "avm/res/sql/server": {
    type: "Microsoft.Sql/servers",
    displayType: "Azure SQL Server",
    provider: "azure"
  },
  "avm/res/service-bus/namespace": {
    type: "Microsoft.ServiceBus/namespaces",
    displayType: "Azure Service Bus",
    provider: "azure"
  },
  "avm/res/event-hub/namespace": {
    type: "Microsoft.EventHub/namespaces",
    displayType: "Azure Event Hubs",
    provider: "azure"
  },
  "avm/res/storage/storage-account": {
    type: "Microsoft.Storage/storageAccounts",
    displayType: "Azure Storage Account",
    provider: "azure"
  },
  // Azure recipes (ghcr.io/radius-project/azure-aks-recipes/<name>) → ARM types.
  // The PostgreSQL recipe wraps the AVM flexible-server module above.
  "azure-aks-recipes/postgresqldatabases": {
    type: "Microsoft.DBforPostgreSQL/flexibleServers",
    displayType: "Azure Database for PostgreSQL",
    provider: "azure"
  },
  // AWS recipes (ghcr.io/radius-project/aws-eks-recipes/<name>) → AWS types.
  "aws-eks-recipes/mysqldatabases": {
    type: "AWS.RDS/DBInstance",
    displayType: "Amazon RDS for MySQL",
    provider: "aws"
  },
  "aws-eks-recipes/postgresqldatabases": {
    type: "AWS.RDS/DBInstance",
    displayType: "Amazon RDS for PostgreSQL",
    provider: "aws"
  },
  "aws-eks-recipes/sqlserverdatabases": {
    type: "AWS.RDS/DBInstance",
    displayType: "Amazon RDS for SQL Server",
    provider: "aws"
  },
  "aws-eks-recipes/rediscaches": {
    type: "AWS.ElastiCache/ServerlessCache",
    displayType: "Amazon ElastiCache",
    provider: "aws"
  },
  "aws-eks-recipes/mongodatabases": {
    type: "AWS.DocDB/DBCluster",
    displayType: "Amazon DocumentDB",
    provider: "aws"
  },
  "aws-eks-recipes/rabbitmq": {
    type: "AWS.AmazonMQ/Broker",
    displayType: "Amazon MQ",
    provider: "aws"
  },
  "aws-eks-recipes/objectstorage": {
    type: "AWS.S3/Bucket",
    displayType: "Amazon S3",
    provider: "aws"
  },
  "aws-eks-recipes/search": {
    type: "AWS.OpenSearchService/Domain",
    displayType: "Amazon OpenSearch Service",
    provider: "aws"
  },
  // The models recipe creates no AWS resource: the app calls a Bedrock model on
  // demand, so the planned graph names the service rather than a resource.
  "aws-eks-recipes/models": {
    type: "AWS.Bedrock/FoundationModel",
    displayType: "Amazon Bedrock",
    provider: "aws"
  },
  // Containers run on the EKS cluster, so the cluster is their AWS resource.
  "aws-eks-recipes/containers": {
    type: "AWS.EKS/Cluster",
    displayType: "Amazon EKS",
    provider: "aws"
  },
  // GCP recipes (ghcr.io/radius-project/gcp-kubernetes-recipes/<name>) → GCP
  // types. Containers run on any Kubernetes cluster, so they stay Deployments.
  "gcp-kubernetes-recipes/objectstorage": {
    type: "GCP.Storage/Bucket",
    displayType: "Cloud Storage bucket",
    provider: "gcp"
  },
  "gcp-kubernetes-recipes/containers": {
    type: "apps/Deployment",
    displayType: "Deployment",
    provider: "kubernetes"
  },
  // Kubernetes recipes (ghcr.io/radius-project/kube-recipes/<name>) → primary K8s object.
  "kube-recipes/containers": {
    type: "apps/Deployment",
    displayType: "Deployment",
    provider: "kubernetes"
  },
  "kube-recipes/mysqldatabases": {
    type: "apps/Deployment",
    displayType: "Deployment",
    provider: "kubernetes"
  },
  "kube-recipes/rediscaches": {
    type: "apps/Deployment",
    displayType: "Deployment",
    provider: "kubernetes"
  },
  "kube-recipes/rabbitmq": {
    type: "apps/Deployment",
    displayType: "Deployment",
    provider: "kubernetes"
  },
  "kube-recipes/persistentvolumes": {
    type: "core/PersistentVolumeClaim",
    displayType: "PersistentVolumeClaim",
    provider: "kubernetes"
  },
  "kube-recipes/secrets": {
    type: "core/Secret",
    displayType: "Secret",
    provider: "kubernetes"
  },
  "kube-recipes/routes": {
    type: "gateway.networking.k8s.io/HTTPRoute",
    displayType: "HTTPRoute",
    provider: "kubernetes"
  },
  "kube-recipes/containerimages": {
    type: "batch/Job",
    displayType: "Image Build Job",
    provider: "kubernetes"
  }
};

// Provider-scoped overrides that win over SOURCE_CONCRETE_MAP for a shared source.
// A recipe source can appear in more than one provider's pack (e.g. the Azure/AKS
// pack reuses the kube-recipes/containers recipe), yet materialize differently: on
// an AKS environment a container runs on the managed cluster itself, so its
// concrete Azure resource is the cluster — not the plain Kubernetes Deployment the
// same recipe emits on a Kubernetes environment. Keys are normalized sources (see
// normalizeRecipeSource); only entries that genuinely differ per provider go here.
const PROVIDER_SOURCE_OVERRIDE: Record<
  string,
  Record<string, { type: string; displayType: string; provider: string }>
> = {
  azure: {
    "kube-recipes/containers": {
      type: "Microsoft.ContainerService/managedClusters",
      displayType: "Azure Kubernetes Service",
      provider: "azure"
    }
  }
};

// Normalize a recipe `source` OCI reference to its lookup key: strip the registry
// host, the leading `bicep/` module namespace Azure uses, and the `:version` tag.
//   mcr.microsoft.com/bicep/avm/res/cache/redis-enterprise:0.5.1 -> avm/res/cache/redis-enterprise
//   ghcr.io/radius-project/kube-recipes/containers:latest        -> kube-recipes/containers
//   ghcr.io/radius-project/aws-eks-recipes/mysqldatabases:latest -> aws-eks-recipes/mysqldatabases
//   ghcr.io/radius-project/azure-aks-recipes/postgresqldatabases:latest -> azure-aks-recipes/postgresqldatabases
export function normalizeRecipeSource(source: string): string {
  if (!source) return "";
  let s = source.trim();
  // Drop an OCI digest (`@sha256:...`) first so it isn't mistaken for a tag.
  const at = s.indexOf("@");
  if (at !== -1) s = s.slice(0, at);
  // Drop version tag (the last ':' segment that is not part of a URL scheme).
  const lastColon = s.lastIndexOf(":");
  if (lastColon > s.lastIndexOf("/")) s = s.slice(0, lastColon);
  // Anchor on the recognized module namespaces regardless of registry host.
  const avmIdx = s.indexOf("avm/res/");
  if (avmIdx !== -1) return s.slice(avmIdx);
  const kubeIdx = s.indexOf("kube-recipes/");
  if (kubeIdx !== -1) return s.slice(kubeIdx);
  const awsIdx = s.indexOf("aws-eks-recipes/");
  if (awsIdx !== -1) return s.slice(awsIdx);
  const azureIdx = s.indexOf("azure-aks-recipes/");
  if (azureIdx !== -1) return s.slice(azureIdx);
  const gcpIdx = s.indexOf("gcp-kubernetes-recipes/");
  if (gcpIdx !== -1) return s.slice(gcpIdx);
  return s;
}

// Derive the primary concrete resource a recipe-pack entry deploys, or null when
// the source is unrecognized (unknown recipes yield no fabricated output). The
// optional provider selects a provider-scoped override for sources that
// materialize differently per environment (see PROVIDER_SOURCE_OVERRIDE).
export function deriveConcreteResource(
  source: string,
  provider?: string
): ConcreteResource | null {
  const key = normalizeRecipeSource(source);
  const hit =
    (provider && PROVIDER_SOURCE_OVERRIDE[provider]?.[key]) ||
    SOURCE_CONCRETE_MAP[key];
  if (!hit) return null;
  // lastIndexOf returns -1 for an unqualified type (e.g. "Secret"), so slice(0)
  // keeps it whole. A type *ending* in "/" would instead yield an empty leaf and
  // a nameless resource; no entry in the maps above ends in "/", so that case is
  // unreachable rather than handled.
  const leaf = hit.type.slice(hit.type.lastIndexOf("/") + 1);
  const withLowerInitialism = leaf.replace(/^[A-Z]+(?=[A-Z][a-z])/, (m) =>
    m.toLowerCase()
  );
  const name =
    withLowerInitialism.charAt(0).toLowerCase() + withLowerInitialism.slice(1);
  return {
    name,
    type: hit.type,
    displayType: hit.displayType,
    provider: hit.provider,
    apiVersion: ""
  };
}

// Parse the `recipes` map of a recipe-pack bicep file into its entries. Each entry
// looks like:
//   'Radius.Data/mySqlDatabases': {
//     kind: 'bicep'
//     source: 'ghcr.io/radius-project/kube-recipes/mysqldatabases:latest'
//     parameters: { ... }   // optional, ignored
//   }
export function parseRecipePack(content: string): RecipePackEntry[] {
  if (!content) return [];
  const entries: RecipePackEntry[] = [];
  const entryRegex = /'(Radius\.[A-Za-z0-9]+\/[A-Za-z0-9]+)'\s*:\s*\{/g;
  let match: RegExpExecArray | null;

  while ((match = entryRegex.exec(content)) !== null) {
    const resourceType = match[1];
    let kind: string | null = null;
    let source: string | null = null;
    let plainHttp = false;

    let i = entryRegex.lastIndex;
    let depth = 1;
    let lineStart = i;
    for (; i < content.length && depth > 0; i++) {
      const ch = content[i];
      if (ch === "{") depth++;
      else if (ch === "}") depth--;

      if (ch === "\n" || i === content.length - 1) {
        if (depth === 1) {
          const line = content.slice(lineStart, i + 1);
          kind ??= line.match(/\bkind\s*:\s*'([^']+)'/)?.[1] ?? null;
          source ??= line.match(/\bsource\s*:\s*'([^']+)'/)?.[1] ?? null;
          plainHttp ||= /^\s*plainHttp\s*:\s*true\b/.test(line);
        }
        lineStart = i + 1;
      }
    }

    if (!source) continue;
    entries.push({
      resourceType,
      kind: kind || "bicep",
      source,
      ...(plainHttp ? { plainHttp } : {})
    });
  }

  return entries;
}
