import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import {
  parseRecipePack,
  deriveConcreteResource,
  normalizeRecipeSource,
  recipePackPathForProvider,
  recipePackContentPath,
  GCP_KUBERNETES_RECIPE_PACK,
  AWS_EKS_RECIPE_PACK,
  AWS_EKS_RECIPE_PACK_URL
} from "./recipe-pack.js";

// Read a committed recipe-pack snapshot from ./testdata. These are verbatim
// copies of packs in radius-project/resource-types-contrib: the azure-aks pack
// (recipe-packs/azure-aks/azure-aks.bicep) at c559e26e73e1964421e8b9b9c0a551dd47ce3372,
// the commit the Radius v0.63.0 release pins, and as azure-aks-v0.62.0.bicep at
// 0c3eaf14e7acc074420e78fda4d66c51541a8145, the commit Radius v0.62.0 pins; the
// kubernetes default pack (recipe-packs/kubernetes/default.bicep) at main; and
// the aws-eks pack at the commit AWS_EKS_RECIPE_PACK pins. They let the parser be
// exercised against the real pack structure without any network I/O (hermetic).
// To refresh: re-download each file's raw contents over the pinned ref and
// overwrite it here, then update the expected tables below if entries changed.
const readFixture = (name: string): string =>
  readFileSync(
    fileURLToPath(new URL(`./testdata/${name}`, import.meta.url)),
    "utf8"
  );

describe("normalizeRecipeSource", () => {
  it("strips the registry host and version tag from an AVM source", () => {
    expect(
      normalizeRecipeSource(
        "mcr.microsoft.com/bicep/avm/res/cache/redis-enterprise:0.5.1"
      )
    ).toBe("avm/res/cache/redis-enterprise");
  });

  it("strips the registry host and tag from a kube-recipes source", () => {
    expect(
      normalizeRecipeSource(
        "ghcr.io/radius-project/kube-recipes/containers:latest"
      )
    ).toBe("kube-recipes/containers");
  });

  it("handles a source with no version tag", () => {
    expect(normalizeRecipeSource("avm/res/sql/server")).toBe(
      "avm/res/sql/server"
    );
  });

  it("strips an OCI digest before normalizing", () => {
    expect(
      normalizeRecipeSource(
        "mcr.microsoft.com/bicep/avm/res/sql/server:0.1.0@sha256:abc123"
      )
    ).toBe("avm/res/sql/server");
    expect(
      normalizeRecipeSource(
        "mcr.microsoft.com/bicep/avm/res/sql/server@sha256:abc123"
      )
    ).toBe("avm/res/sql/server");
  });

  it("anchors an aws-eks recipe on its namespace", () => {
    expect(
      normalizeRecipeSource(
        "ghcr.io/radius-project/aws-eks-recipes/mysqldatabases:latest"
      )
    ).toBe("aws-eks-recipes/mysqldatabases");
  });

  it("anchors an azure-aks recipe on its namespace", () => {
    expect(
      normalizeRecipeSource(
        "ghcr.io/radius-project/azure-aks-recipes/postgresqldatabases:latest"
      )
    ).toBe("azure-aks-recipes/postgresqldatabases");
  });

  it("returns an empty string for an empty source", () => {
    expect(normalizeRecipeSource("")).toBe("");
  });
});

describe("deriveConcreteResource", () => {
  it("maps an Azure Verified Module to its ARM resource type", () => {
    const c = deriveConcreteResource(
      "mcr.microsoft.com/bicep/avm/res/db-for-my-sql/flexible-server:0.10.3"
    );
    expect(c?.type).toBe("Microsoft.DBforMySQL/flexibleServers");
    expect(c?.provider).toBe("azure");
    expect(c?.name).toBe("flexibleServers");
  });

  // The planned graph labels the Azure PostgreSQL node with this service name.
  it("names the Azure service the azure-aks PostgreSQL recipe deploys", () => {
    expect(
      deriveConcreteResource(
        "ghcr.io/radius-project/azure-aks-recipes/postgresqldatabases:latest",
        "azure"
      )
    ).toEqual({
      name: "flexibleServers",
      type: "Microsoft.DBforPostgreSQL/flexibleServers",
      displayType: "Azure Database for PostgreSQL",
      provider: "azure",
      apiVersion: ""
    });
  });

  it("names Cloud Storage for the gcp-kubernetes object storage recipe", () => {
    expect(
      deriveConcreteResource(
        "ghcr.io/radius-project/gcp-kubernetes-recipes/objectstorage:33c720c0",
        "gcp"
      )
    ).toEqual({
      name: "bucket",
      type: "GCP.Storage/Bucket",
      displayType: "Cloud Storage bucket",
      provider: "gcp",
      apiVersion: ""
    });
  });

  it("keeps a gcp-kubernetes container a Kubernetes Deployment", () => {
    expect(
      deriveConcreteResource(
        "localhost:5000/gcp-kubernetes-recipes/containers:latest",
        "gcp"
      )
    ).toMatchObject({ type: "apps/Deployment", provider: "kubernetes" });
  });

  it("maps a kube-recipe to its primary Kubernetes object", () => {
    expect(
      deriveConcreteResource(
        "ghcr.io/radius-project/kube-recipes/mysqldatabases:latest"
      )?.type
    ).toBe("apps/Deployment");
    expect(
      deriveConcreteResource(
        "ghcr.io/radius-project/kube-recipes/secrets:latest"
      )?.type
    ).toBe("core/Secret");
    expect(
      deriveConcreteResource(
        "ghcr.io/radius-project/kube-recipes/persistentvolumes:latest"
      )?.type
    ).toBe("core/PersistentVolumeClaim");
    expect(
      deriveConcreteResource(
        "ghcr.io/radius-project/kube-recipes/routes:latest"
      )?.type
    ).toBe("gateway.networking.k8s.io/HTTPRoute");
    expect(
      deriveConcreteResource(
        "ghcr.io/radius-project/kube-recipes/rabbitmq:latest"
      )?.type
    ).toBe("apps/Deployment");
  });

  it("returns null for an unrecognized source", () => {
    expect(deriveConcreteResource("ghcr.io/example/unknown:latest")).toBeNull();
  });

  it("maps an Azure container recipe to the AKS managed cluster (provider-scoped)", () => {
    // On an AKS environment the container runs on the managed cluster, so its
    // concrete Azure resource is the cluster — not the Deployment the shared
    // kube-recipes/containers recipe emits on a plain Kubernetes environment.
    const src = "ghcr.io/radius-project/kube-recipes/containers:latest";
    expect(deriveConcreteResource(src, "azure")?.type).toBe(
      "Microsoft.ContainerService/managedClusters"
    );
    // The same source stays a Kubernetes Deployment off Azure and with no provider.
    expect(deriveConcreteResource(src, "kubernetes")?.type).toBe(
      "apps/Deployment"
    );
    expect(deriveConcreteResource(src)?.type).toBe("apps/Deployment");
  });

  it("maps the AWS container recipe to the EKS cluster it runs on", () => {
    expect(
      deriveConcreteResource(
        "ghcr.io/radius-project/aws-eks-recipes/containers:f3717de",
        "aws"
      )
    ).toMatchObject({ type: "AWS.EKS/Cluster", provider: "aws" });
  });

  // The planned graph labels each AWS node with this service name.
  it.each([
    [
      "mysqldatabases",
      "AWS.RDS/DBInstance",
      "Amazon RDS for MySQL",
      "dbInstance"
    ],
    [
      "postgresqldatabases",
      "AWS.RDS/DBInstance",
      "Amazon RDS for PostgreSQL",
      "dbInstance"
    ],
    [
      "sqlserverdatabases",
      "AWS.RDS/DBInstance",
      "Amazon RDS for SQL Server",
      "dbInstance"
    ],
    [
      "rediscaches",
      "AWS.ElastiCache/ServerlessCache",
      "Amazon ElastiCache",
      "serverlessCache"
    ],
    ["mongodatabases", "AWS.DocDB/DBCluster", "Amazon DocumentDB", "dbCluster"],
    ["rabbitmq", "AWS.AmazonMQ/Broker", "Amazon MQ", "broker"],
    ["objectstorage", "AWS.S3/Bucket", "Amazon S3", "bucket"],
    [
      "search",
      "AWS.OpenSearchService/Domain",
      "Amazon OpenSearch Service",
      "domain"
    ],
    [
      "models",
      "AWS.Bedrock/FoundationModel",
      "Amazon Bedrock",
      "foundationModel"
    ]
  ])(
    "names the AWS service the %s recipe deploys",
    (recipe, type, displayType, name) => {
      expect(
        deriveConcreteResource(
          `ghcr.io/radius-project/aws-eks-recipes/${recipe}:1e1e5464c68cb629d0548be6f3b1979e2152d2ec`,
          "aws"
        )
      ).toEqual({ name, type, displayType, provider: "aws", apiVersion: "" });
    }
  );
});

describe("recipePackPathForProvider", () => {
  it("selects the azure pack for the azure provider", () => {
    expect(recipePackPathForProvider("azure")).toBe(
      "recipe-packs/azure-aks/azure-aks.bicep"
    );
  });

  it("selects the aws-eks pack for aws", () => {
    expect(recipePackPathForProvider("aws")).toBe(
      "recipe-packs/aws-eks/aws-eks.bicep"
    );
  });

  it("selects the kubernetes default pack for kubernetes", () => {
    expect(recipePackPathForProvider("kubernetes")).toBe(
      "recipe-packs/kubernetes/default.bicep"
    );
  });

  it.each(["oci", "", "toString"])(
    "falls back to the kubernetes default pack for the unknown provider %j",
    (provider) => {
      expect(recipePackPathForProvider(provider)).toBe(
        "recipe-packs/kubernetes/default.bicep"
      );
    }
  );

  it("reads the gcp-kubernetes pack at its pinned commit", () => {
    expect(GCP_KUBERNETES_RECIPE_PACK.ref).toMatch(/^[0-9a-f]{40}$/);
    expect(recipePackContentPath("gcp")).toBe(
      `/repos/radius-project/resource-types-contrib/contents/recipe-packs/gcp-kubernetes/gcp-kubernetes.bicep?ref=${GCP_KUBERNETES_RECIPE_PACK.ref}`
    );
  });

  it("builds a contents API path pinned to the main ref", () => {
    expect(recipePackContentPath("azure")).toBe(
      "/repos/radius-project/resource-types-contrib/contents/recipe-packs/azure-aks/azure-aks.bicep?ref=main"
    );
  });

  it("reads the aws-eks pack at its pinned commit", () => {
    expect(AWS_EKS_RECIPE_PACK.ref).toMatch(/^[0-9a-f]{40}$/);
    expect(recipePackContentPath("aws")).toBe(
      `/repos/radius-project/resource-types-contrib/contents/recipe-packs/aws-eks/aws-eks.bicep?ref=${AWS_EKS_RECIPE_PACK.ref}`
    );
    expect(AWS_EKS_RECIPE_PACK_URL).toBe(
      `https://raw.githubusercontent.com/radius-project/resource-types-contrib/${AWS_EKS_RECIPE_PACK.ref}/recipe-packs/aws-eks/aws-eks.bicep`
    );
  });
});

describe("parseRecipePack", () => {
  it("returns an empty list for empty input", () => {
    expect(parseRecipePack("")).toEqual([]);
    expect(parseRecipePack("param foo string")).toEqual([]);
  });

  it("extracts each recipe entry's type, kind, and source", () => {
    const pack = `
resource p 'Radius.Core/recipePacks@2025-08-01-preview' = {
  properties: {
    recipes: {
      'Radius.Data/mySqlDatabases': {
        kind: 'bicep'
        source: 'ghcr.io/radius-project/kube-recipes/mysqldatabases:latest'
      }
      'Radius.Compute/routes': {
        kind: 'bicep'
        source: 'ghcr.io/radius-project/kube-recipes/routes:latest'
        parameters: {
          gatewayName: 'radius'
          gatewayNamespace: 'radius-system'
        }
      }
    }
  }
}
`;
    const entries = parseRecipePack(pack);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({
      resourceType: "Radius.Data/mySqlDatabases",
      kind: "bicep",
      source: "ghcr.io/radius-project/kube-recipes/mysqldatabases:latest"
    });
    expect(entries[1].resourceType).toBe("Radius.Compute/routes");
    expect(entries[1].source).toBe(
      "ghcr.io/radius-project/kube-recipes/routes:latest"
    );
  });

  it("marks a recipe read over plain HTTP, but not from its parameters", () => {
    const entry = (extra: string) => `
      'Radius.Messaging/queues': {
        kind: 'bicep'
        source: 'localhost:5000/recipes/queues:1.0.0'
        ${extra}
      }`;
    expect(parseRecipePack(entry("plainHttp: true"))[0].plainHttp).toBe(true);
    for (const other of [
      "plainHttp: false",
      "parameters: {\n plainHttp: true\n }"
    ])
      expect(parseRecipePack(entry(other))[0]).not.toHaveProperty("plainHttp");
  });

  it("captures the top-level kind/source even when parameters contain nested kind keys", () => {
    // AVM entries carry `lock: { kind: 'None' }` and other nested `kind:` values
    // inside their parameters; the parser must not mistake those for the recipe kind.
    const pack = `
resource p 'Radius.Core/recipePacks@2025-08-01-preview' = {
  properties: {
    recipes: {
      'Radius.Data/redisCaches': {
        kind: 'bicep'
        source: 'mcr.microsoft.com/bicep/avm/res/cache/redis-enterprise:0.5.1'
        parameters: {
          name: '{{context.resource.name}}'
          lock: {
            kind: 'None'
          }
        }
      }
    }
  }
}
`;
    const entries = parseRecipePack(pack);
    expect(entries).toHaveLength(1);
    expect(entries[0].kind).toBe("bicep");
    expect(entries[0].source).toBe(
      "mcr.microsoft.com/bicep/avm/res/cache/redis-enterprise:0.5.1"
    );
  });

  it("skips an entry that declares no source", () => {
    const pack = `
    recipes: {
      'Radius.Data/mySqlDatabases': {
        kind: 'bicep'
      }
    }
`;
    expect(parseRecipePack(pack)).toEqual([]);
  });

  it("skips a source-less entry without borrowing the next entry's source", () => {
    // The source-less mySqlDatabases entry must not capture the following
    // containers entry's source: parsing is scoped to each entry's own block.
    const pack = `
    recipes: {
      'Radius.Data/mySqlDatabases': {
        kind: 'bicep'
      }
      'Radius.Compute/containers': {
        kind: 'bicep'
        source: 'ghcr.io/radius-project/kube-recipes/containers:latest'
      }
    }
`;
    const entries = parseRecipePack(pack);
    expect(entries).toHaveLength(1);
    expect(entries[0].resourceType).toBe("Radius.Compute/containers");
    expect(entries[0].source).toBe(
      "ghcr.io/radius-project/kube-recipes/containers:latest"
    );
  });

  it("reads kind/source even when source precedes kind around a parameters block", () => {
    // Order-independence: parameters may appear between source and kind; nested
    // decoys inside it must still be ignored.
    const pack = `
    recipes: {
      'Radius.Data/redisCaches': {
        source: 'mcr.microsoft.com/bicep/avm/res/cache/redis-enterprise:0.5.1'
        parameters: {
          lock: {
            kind: 'None'
          }
        }
        kind: 'bicep'
      }
    }
`;
    const entries = parseRecipePack(pack);
    expect(entries).toHaveLength(1);
    expect(entries[0].kind).toBe("bicep");
    expect(entries[0].source).toBe(
      "mcr.microsoft.com/bicep/avm/res/cache/redis-enterprise:0.5.1"
    );
  });

  it("defaults the kind to bicep when an entry declares only a source", () => {
    const pack = `
    recipes: {
      'Radius.Data/redisCaches': {
        source: 'ghcr.io/radius-project/kube-recipes/rediscaches:latest'
      }
    }
`;
    const entries = parseRecipePack(pack);

    expect(entries).toEqual([
      {
        resourceType: "Radius.Data/redisCaches",
        kind: "bicep",
        source: "ghcr.io/radius-project/kube-recipes/rediscaches:latest"
      }
    ]);
  });

  it("preserves a non-bicep kind", () => {
    const pack = `
    recipes: {
      'Radius.Data/redisCaches': {
        kind: 'terraform'
        source: 'ghcr.io/radius-project/kube-recipes/rediscaches:latest'
      }
    }
`;
    expect(parseRecipePack(pack)[0].kind).toBe("terraform");
  });

  it("ignores a resource type outside the Radius namespace", () => {
    const pack = `
    recipes: {
      'Applications.Core/containers': {
        kind: 'bicep'
        source: 'ghcr.io/radius-project/kube-recipes/containers:latest'
      }
    }
`;
    expect(parseRecipePack(pack)).toEqual([]);
  });

  it("still yields the entry when the pack is truncated before its closing brace", () => {
    // A partially fetched pack ends mid-entry; the final line is still scanned so
    // a truncated file degrades to the entries it did contain rather than none.
    const pack = `recipes: {
      'Radius.Data/redisCaches': {
        kind: 'bicep'
        source: 'ghcr.io/radius-project/kube-recipes/rediscaches:latest'`;

    const entries = parseRecipePack(pack);

    expect(entries).toEqual([
      {
        resourceType: "Radius.Data/redisCaches",
        kind: "bicep",
        source: "ghcr.io/radius-project/kube-recipes/rediscaches:latest"
      }
    ]);
  });
});

// Hermetic regression test against committed snapshots of the real packs. Guards
// the parser + curated map against the actual pack structure (nested parameter
// blocks, comments, real sources) without hitting the network. If upstream pack
// content changes, refresh the fixtures and update the expected tables below; a
// new source that isn't in the curated map surfaces here as an unresolved entry.
describe("committed recipe-pack snapshots", () => {
  // resourceType -> the concrete type each entry must resolve to.
  const AZURE_EXPECTED: Record<string, string> = {
    "Radius.Data/redisCaches": "Microsoft.Cache/redisEnterprise",
    "Radius.AI/models": "Microsoft.CognitiveServices/accounts",
    "Radius.AI/search": "Microsoft.Search/searchServices",
    "Radius.Data/mongoDatabases": "Microsoft.DocumentDB/databaseAccounts",
    "Radius.Data/mySqlDatabases": "Microsoft.DBforMySQL/flexibleServers",
    "Radius.Data/postgreSqlDatabases":
      "Microsoft.DBforPostgreSQL/flexibleServers",
    "Radius.Data/sqlServerDatabases": "Microsoft.Sql/servers",
    "Radius.Messaging/rabbitMQ": "apps/Deployment",
    "Radius.Messaging/kafka": "Microsoft.EventHub/namespaces",
    "Radius.Storage/objectStorage": "Microsoft.Storage/storageAccounts",
    "Radius.Compute/containers": "Microsoft.ContainerService/managedClusters",
    "Radius.Compute/persistentVolumes": "core/PersistentVolumeClaim",
    "Radius.Security/secrets": "core/Secret",
    "Radius.Compute/routes": "gateway.networking.k8s.io/HTTPRoute",
    "Radius.Compute/containerImages": "batch/Job"
  };

  const KUBE_EXPECTED: Record<string, string> = {
    "Radius.Compute/containers": "apps/Deployment",
    "Radius.Compute/persistentVolumes": "core/PersistentVolumeClaim",
    "Radius.Compute/routes": "gateway.networking.k8s.io/HTTPRoute",
    "Radius.Security/secrets": "core/Secret",
    "Radius.Data/mySqlDatabases": "apps/Deployment",
    "Radius.Data/redisCaches": "apps/Deployment",
    "Radius.Messaging/rabbitMQ": "apps/Deployment"
  };

  const AWS_EXPECTED: Record<string, string> = {
    "Radius.Data/mongoDatabases": "AWS.DocDB/DBCluster",
    "Radius.Data/mySqlDatabases": "AWS.RDS/DBInstance",
    "Radius.Data/postgreSqlDatabases": "AWS.RDS/DBInstance",
    "Radius.Data/sqlServerDatabases": "AWS.RDS/DBInstance",
    "Radius.Data/redisCaches": "AWS.ElastiCache/ServerlessCache",
    "Radius.AI/search": "AWS.OpenSearchService/Domain",
    "Radius.AI/models": "AWS.Bedrock/FoundationModel",
    "Radius.Storage/objectStorage": "AWS.S3/Bucket",
    "Radius.Messaging/rabbitMQ": "AWS.AmazonMQ/Broker",
    "Radius.Compute/containers": "AWS.EKS/Cluster",
    "Radius.Compute/persistentVolumes": "core/PersistentVolumeClaim",
    "Radius.Security/secrets": "core/Secret",
    "Radius.Compute/routes": "gateway.networking.k8s.io/HTTPRoute",
    "Radius.Compute/containerImages": "batch/Job"
  };

  it.each([
    {
      provider: "azure",
      fixture: "azure-aks.bicep",
      expected: AZURE_EXPECTED
    },
    // Keeps the AVM PostgreSQL map entry tested: this pack, which Radius
    // v0.62.0 pins, still uses that source.
    {
      provider: "azure",
      fixture: "azure-aks-v0.62.0.bicep",
      expected: AZURE_EXPECTED
    },
    {
      provider: "aws",
      fixture: "aws-eks.bicep",
      expected: AWS_EXPECTED
    },
    {
      provider: "kubernetes",
      fixture: "default.bicep",
      expected: KUBE_EXPECTED
    }
  ])(
    "resolves every entry in the $provider pack $fixture to a concrete resource",
    ({ provider, fixture, expected }) => {
      const source = readFixture(fixture);
      const entries = parseRecipePack(source);

      expect(source).not.toContain("Radius.Core/environments");

      // Every entry the pack declares must derive a concrete resource: an
      // unresolved entry means the curated SOURCE_CONCRETE_MAP is missing a source.
      const unresolved = entries
        .filter((e) => deriveConcreteResource(e.source, provider) === null)
        .map((e) => `${e.resourceType} (${e.source})`);
      expect(
        unresolved,
        `unmapped recipe sources: ${unresolved.join(", ")}`
      ).toEqual([]);

      // The parsed set must match the expected resource types exactly (no drift).
      expect(entries.map((e) => e.resourceType).sort()).toEqual(
        Object.keys(expected).sort()
      );

      // Each entry must derive the specific expected concrete type for this provider.
      for (const entry of entries) {
        expect(deriveConcreteResource(entry.source, provider)?.type).toBe(
          expected[entry.resourceType]
        );
      }
    }
  );
});
