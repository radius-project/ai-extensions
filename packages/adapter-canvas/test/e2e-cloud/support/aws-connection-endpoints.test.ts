import { describe, expect, it } from "vitest";
import { readConnectionTargets } from "./aws-connection-endpoints.js";

const CONTAINER = "services-client";
const SEARCH_HOST = "vpc-search-abc123-xyz.us-east-2.es.amazonaws.com";

// The variables Radius renders into the services client's Deployment for
// each connection, as `kubectl get deployment -o json` returns them.
const VALUES: Record<string, string> = {
  CONNECTION_POSTGRES_HOST: "postgresql-abc.rds.amazonaws.com",
  CONNECTION_POSTGRES_PORT: "5432",
  CONNECTION_POSTGRES_DATABASE: "cloude2e",
  CONNECTION_SQLSERVER_HOST: "sqlserver-abc.rds.amazonaws.com",
  CONNECTION_SQLSERVER_PORT: "1433",
  CONNECTION_REDIS_HOST: "redis-abc.serverless.use2.cache.amazonaws.com",
  CONNECTION_REDIS_PORT: "6379",
  CONNECTION_RABBITMQ_HOST: "b-abc.mq.us-east-2.on.aws",
  CONNECTION_RABBITMQ_PORT: "5671",
  CONNECTION_MONGO_ENDPOINT:
    "mongodb://mongo-abc.cluster-x.us-east-2.docdb.amazonaws.com:27017",
  CONNECTION_SEARCH_ENDPOINT: `https://${SEARCH_HOST}`,
  CONNECTION_SEARCH_REGION: "us-east-2",
  CONNECTION_STORAGE_CONTAINERNAME: "objectstorage-abc123",
  CONNECTION_STORAGE_ENDPOINT: "https://s3.us-east-2.amazonaws.com",
  CONNECTION_STORAGE_REGION: "us-east-2",
  CONNECTION_MODELS_MODEL: "global.amazon.nova-2-lite-v1:0",
  CONNECTION_MODELS_ENDPOINT: "https://bedrock-runtime.us-east-2.amazonaws.com",
  CONNECTION_MODELS_REGION: "us-east-2"
};

function deployment(
  values: Readonly<Record<string, string | undefined>> = VALUES,
  extra: readonly Record<string, unknown>[] = []
) {
  return {
    spec: {
      template: {
        spec: {
          containers: [
            { name: "sidecar", env: [{ name: "CONNECTION_POSTGRES_PORT" }] },
            {
              name: CONTAINER,
              env: [
                ...Object.entries(values)
                  .filter(([, value]) => value !== undefined)
                  .map(([name, value]) => ({ name, value })),
                // Values from a Secret, which the reader never needs.
                {
                  name: "CONNECTION_REDIS_URL",
                  valueFrom: { secretKeyRef: { name: "redis", key: "url" } }
                },
                {
                  name: "CONNECTION_MONGO_CONNECTIONSTRING",
                  valueFrom: { secretKeyRef: { name: "mongo", key: "cs" } }
                },
                ...extra
              ]
            }
          ]
        }
      }
    }
  };
}

const read = (
  values?: Readonly<Record<string, string | undefined>>,
  extra?: readonly Record<string, unknown>[]
) => readConnectionTargets(deployment(values, extra), CONTAINER);

describe("readConnectionTargets", () => {
  it("reads each service's host and port, and the S3, OpenSearch, and Bedrock targets", () => {
    expect(read()).toEqual({
      services: [
        {
          type: "Radius.Data/postgreSqlDatabases",
          name: "postgres",
          host: "postgresql-abc.rds.amazonaws.com",
          port: 5432
        },
        {
          type: "Radius.Data/sqlServerDatabases",
          name: "sqlserver",
          host: "sqlserver-abc.rds.amazonaws.com",
          port: 1433
        },
        {
          type: "Radius.Data/redisCaches",
          name: "redis",
          host: "redis-abc.serverless.use2.cache.amazonaws.com",
          port: 6379
        },
        {
          type: "Radius.Messaging/rabbitMQ",
          name: "rabbitmq",
          host: "b-abc.mq.us-east-2.on.aws",
          port: 5671
        },
        {
          type: "Radius.Data/mongoDatabases",
          name: "mongo",
          host: "mongo-abc.cluster-x.us-east-2.docdb.amazonaws.com",
          port: 27017
        },
        {
          type: "Radius.AI/search",
          name: "search",
          host: SEARCH_HOST,
          port: 443
        }
      ],
      storage: {
        bucket: "objectstorage-abc123",
        endpoint: "https://s3.us-east-2.amazonaws.com",
        region: "us-east-2"
      },
      search: {
        host: SEARCH_HOST,
        endpoint: `https://${SEARCH_HOST}`,
        region: "us-east-2"
      },
      models: {
        model: "global.amazon.nova-2-lite-v1:0",
        endpoint: "https://bedrock-runtime.us-east-2.amazonaws.com",
        region: "us-east-2"
      }
    });
  });

  it("uses the last of a repeated variable, as Kubernetes does, and an explicit search port", () => {
    const targets = read(
      { ...VALUES, CONNECTION_SEARCH_ENDPOINT: `https://${SEARCH_HOST}:9200` },
      [{ name: "CONNECTION_REDIS_PORT", value: "6380" }]
    );
    expect(targets.services.map((service) => service.port)).toEqual([
      5432, 1433, 6380, 5671, 27017, 9200
    ]);
    // The signed requests go to the same port as the TCP check.
    expect(targets.search.endpoint).toBe(`https://${SEARCH_HOST}:9200`);
  });

  it("returns each rendered endpoint as it is, wrong hosts included, so the probes call it", () => {
    const targets = read({
      ...VALUES,
      CONNECTION_STORAGE_ENDPOINT: "https://wrong-storage.invalid/",
      CONNECTION_MODELS_ENDPOINT: "https://wrong-model.invalid",
      CONNECTION_SEARCH_ENDPOINT: "https://wrong-search.invalid",
      CONNECTION_SEARCH_REGION: "us-west-1"
    });
    expect(targets.storage.endpoint).toBe("https://wrong-storage.invalid");
    expect(targets.models.endpoint).toBe("https://wrong-model.invalid");
    // The probe signs with the rendered Region, not one read from the host.
    expect(targets.search).toEqual({
      host: "wrong-search.invalid",
      endpoint: "https://wrong-search.invalid",
      region: "us-west-1"
    });
  });

  it.each([
    [
      "a missing variable",
      { CONNECTION_SQLSERVER_HOST: undefined },
      "Container services-client has no CONNECTION_SQLSERVER_HOST variable."
    ],
    [
      "an empty value",
      { CONNECTION_STORAGE_REGION: " " },
      "Container services-client's CONNECTION_STORAGE_REGION is empty."
    ],
    [
      "a port of zero",
      { CONNECTION_POSTGRES_PORT: "0" },
      'Container services-client\'s postgres connection has port "0", not 1 to 65535.'
    ],
    [
      "a port above 65535",
      { CONNECTION_RABBITMQ_PORT: "65536" },
      'rabbitmq connection has port "65536"'
    ],
    [
      "a port that isn't a number",
      { CONNECTION_REDIS_PORT: "6379/tcp" },
      'redis connection has port "6379/tcp"'
    ],
    [
      "a MongoDB endpoint without a port",
      {
        CONNECTION_MONGO_ENDPOINT:
          "mongodb://mongo-abc.cluster-x.us-east-2.docdb.amazonaws.com"
      },
      'mongo connection has port ""'
    ],
    [
      "a MongoDB endpoint that isn't a URL",
      { CONNECTION_MONGO_ENDPOINT: "mongo-abc:27017" },
      'CONNECTION_MONGO_ENDPOINT is "mongo-abc:27017", not a mongodb://host[:port] URL.'
    ],
    [
      "a search endpoint with another scheme",
      { CONNECTION_SEARCH_ENDPOINT: `http://${SEARCH_HOST}` },
      "not a https://host[:port] URL."
    ],
    [
      "a missing search region",
      { CONNECTION_SEARCH_REGION: undefined },
      "Container services-client has no CONNECTION_SEARCH_REGION variable."
    ],
    [
      "a malformed storage endpoint",
      { CONNECTION_STORAGE_ENDPOINT: "https://" },
      'CONNECTION_STORAGE_ENDPOINT is "https://", not a https://host[:port] URL.'
    ],
    [
      "a storage endpoint with a path",
      {
        CONNECTION_STORAGE_ENDPOINT: "https://s3.us-east-2.amazonaws.com/bucket"
      },
      'CONNECTION_STORAGE_ENDPOINT is "https://s3.us-east-2.amazonaws.com/bucket", not a https://host[:port] URL.'
    ],
    [
      "a models endpoint with a query",
      {
        CONNECTION_MODELS_ENDPOINT:
          "https://bedrock-runtime.us-east-2.amazonaws.com?x=1"
      },
      "CONNECTION_MODELS_ENDPOINT"
    ],
    [
      "a search endpoint with a fragment",
      { CONNECTION_SEARCH_ENDPOINT: `https://${SEARCH_HOST}#x` },
      "CONNECTION_SEARCH_ENDPOINT"
    ],
    [
      "a storage endpoint with a user",
      {
        CONNECTION_STORAGE_ENDPOINT:
          "https://key:secret@s3.us-east-2.amazonaws.com"
      },
      "CONNECTION_STORAGE_ENDPOINT"
    ],
    [
      "a models endpoint without a host",
      { CONNECTION_MODELS_ENDPOINT: "bedrock-runtime" },
      "CONNECTION_MODELS_ENDPOINT"
    ]
  ])("fails on %s", (_case, change, message) => {
    expect(() => read({ ...VALUES, ...change })).toThrow(message);
  });

  it("fails on a needed value that comes from a Secret", () => {
    expect(() =>
      read({ ...VALUES, CONNECTION_POSTGRES_HOST: undefined }, [
        {
          name: "CONNECTION_POSTGRES_HOST",
          valueFrom: { secretKeyRef: { name: "pg", key: "host" } }
        }
      ])
    ).toThrow(
      "Container services-client takes CONNECTION_POSTGRES_HOST from a reference, not a value."
    );
  });

  it("fails when the Deployment has no such container", () => {
    expect(() => readConnectionTargets(deployment(), "web")).toThrow(
      "The Deployment has no container web; it has sidecar, services-client."
    );
    expect(() => readConnectionTargets({}, "web")).toThrow(
      "The Deployment has no container web; it has none."
    );
  });
});
