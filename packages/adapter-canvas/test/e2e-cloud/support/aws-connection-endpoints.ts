import type {
  ManagedServiceEndpoint,
  ModelsTarget,
  SearchTarget,
  StorageTarget
} from "./aws-connection-probe.js";
import { asRecord, list, text } from "./aws-journey-support.js";

// The connection check's targets, read from what the app container sees: the
// `CONNECTION_<NAME>_<PROPERTY>` variables Radius renders into its
// Deployment for each connection. Only plain values are read. Values Radius
// takes from a Secret, such as Redis's URL and MongoDB's connection string,
// are never needed and never read.

// The recipe fixture's connections, by the name the app container gives each.
const HOST_PORT_CONNECTIONS = [
  { connection: "postgres", type: "Radius.Data/postgreSqlDatabases" },
  { connection: "sqlserver", type: "Radius.Data/sqlServerDatabases" },
  { connection: "redis", type: "Radius.Data/redisCaches" },
  { connection: "rabbitmq", type: "Radius.Messaging/rabbitMQ" }
] as const;
const MONGO = { connection: "mongo", type: "Radius.Data/mongoDatabases" };
const SEARCH = { connection: "search", type: "Radius.AI/search" };
// An OpenSearch Service endpoint names its region:
// `<search|vpc>-<domain>-<id>.<region>.es.amazonaws.com`.
const SEARCH_HOST_REGION = /\.([a-z]{2}(?:-[a-z]+)+-\d)\.es\.amazonaws\.com$/;

export interface ConnectionTargets {
  // PostgreSQL, SQL Server, Redis, RabbitMQ, MongoDB, and Search, in that
  // order, each reached over TCP.
  readonly services: ManagedServiceEndpoint[];
  readonly storage: StorageTarget;
  readonly search: SearchTarget;
  readonly models: ModelsTarget;
}

function containerEnv(
  deployment: unknown,
  container: string
): ReadonlyMap<string, unknown> {
  const containers = list(
    asRecord(asRecord(asRecord(asRecord(deployment)?.spec)?.template)?.spec)
      ?.containers
  ).map(asRecord);
  const match = containers.find((item) => text(item?.name) === container);
  if (!match)
    throw new Error(
      `The Deployment has no container ${container}; it has ${containers.map((item) => text(item?.name)).join(", ") || "none"}.`
    );
  // Kubernetes uses the last entry when a name repeats.
  return new Map(
    list(match.env)
      .map(asRecord)
      .map((item): [string, unknown] => [text(item?.name), item])
  );
}

/**
 * Reads the recipe fixture's connection targets from a rendered Deployment
 * (`kubectl get deployment -o json`) for `container`. A missing variable, a
 * value from a Secret, a bad port, or a malformed URL fails with the
 * variable's name.
 */
export function readConnectionTargets(
  deployment: unknown,
  container: string
): ConnectionTargets {
  const env = containerEnv(deployment, container);
  const value = (connection: string, property: string): string => {
    const name = `CONNECTION_${connection.toUpperCase()}_${property}`;
    const entry = asRecord(env.get(name));
    if (!entry)
      throw new Error(`Container ${container} has no ${name} variable.`);
    if (entry.value === undefined && entry.valueFrom !== undefined)
      throw new Error(
        `Container ${container} takes ${name} from a reference, not a value.`
      );
    const found = text(entry.value).trim();
    if (!found) throw new Error(`Container ${container}'s ${name} is empty.`);
    return found;
  };
  const port = (connection: string, raw: string): number => {
    const number = /^\d{1,5}$/.test(raw) ? Number(raw) : 0;
    if (number < 1 || number > 65535)
      throw new Error(
        `Container ${container}'s ${connection} connection has port "${raw}", not 1 to 65535.`
      );
    return number;
  };
  // The probes call each endpoint by its origin, so a URL with anything more
  // (a path, a query, a fragment, or a user) is refused rather than quietly
  // trimmed. Every recipe renders `<scheme>://<host>[:<port>]`.
  const url = (connection: string, property: string, scheme: string): URL => {
    const raw = value(connection, property);
    const parsed = URL.canParse(raw) ? new URL(raw) : null;
    if (
      !parsed ||
      parsed.protocol !== `${scheme}:` ||
      !parsed.hostname ||
      !["", "/"].includes(parsed.pathname) ||
      parsed.search ||
      parsed.hash ||
      parsed.username ||
      parsed.password
    )
      throw new Error(
        `Container ${container}'s CONNECTION_${connection.toUpperCase()}_${property} is "${raw}", not a ${scheme}://host[:port] URL.`
      );
    return parsed;
  };

  const hostPort = HOST_PORT_CONNECTIONS.map(({ connection, type }) => ({
    type,
    name: connection,
    host: value(connection, "HOST"),
    port: port(connection, value(connection, "PORT"))
  }));
  const mongo = url(MONGO.connection, "ENDPOINT", "mongodb");
  const search = url(SEARCH.connection, "ENDPOINT", "https");
  const searchRegion = SEARCH_HOST_REGION.exec(search.hostname)?.[1];
  if (!searchRegion)
    throw new Error(
      `Container ${container}'s CONNECTION_SEARCH_ENDPOINT host ${search.hostname} is not an OpenSearch Service endpoint (<name>.<region>.es.amazonaws.com).`
    );
  const storage = url("storage", "ENDPOINT", "https");
  const models = url("models", "ENDPOINT", "https");
  return {
    services: [
      ...hostPort,
      {
        type: MONGO.type,
        name: MONGO.connection,
        host: mongo.hostname,
        port: port(MONGO.connection, mongo.port)
      },
      {
        type: SEARCH.type,
        name: SEARCH.connection,
        host: search.hostname,
        port: search.port ? port(SEARCH.connection, search.port) : 443
      }
    ],
    storage: {
      bucket: value("storage", "CONTAINERNAME"),
      endpoint: storage.origin,
      region: value("storage", "REGION")
    },
    search: {
      host: search.hostname,
      endpoint: search.origin,
      region: searchRegion
    },
    models: {
      model: value("models", "MODEL"),
      endpoint: models.origin,
      region: value("models", "REGION")
    }
  };
}
