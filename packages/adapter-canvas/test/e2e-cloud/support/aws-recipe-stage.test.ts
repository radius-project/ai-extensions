import { describe, expect, it } from "vitest";
import { ACCOUNT, MAIN } from "../../support/aws/cleanup-scenario.js";
import type { RecipeServiceFootprint } from "./aws-recipe-services.js";
import {
  awsJourneyExpectations,
  judgeAppSecrets,
  judgeConnectionsPolicy,
  judgeRecipePods,
  judgeServiceFootprint,
  RECIPE_PODS,
  recipePodSelector,
  selectDeployment,
  serviceFootprintLeft,
  waitForRecipePods
} from "./aws-recipe-stage.js";
import {
  AWS_RECIPE_POD_POLL_MS,
  AWS_RECIPE_POD_WAIT_MS
} from "./aws-timeout-budget.js";

const ENVIRONMENT = "radtest-aws-run1-main";
const OTHER = "radtest-aws-run2-main";
const NAMESPACE = "default";

describe("awsJourneyExpectations", () => {
  it("keeps the baseline's two databases, one container, and two Secrets", () => {
    expect(awsJourneyExpectations("baseline")).toEqual({
      databases: [
        { type: "Radius.Data/mySqlDatabases", name: "cloud-e2e-mysql" },
        { type: "Radius.Data/mySqlDatabases", name: "cloud-e2e-mysql-late" }
      ],
      containers: ["mysql-client"],
      secrets: ["cloud-e2e-late-write", "cloud-e2e-mysql-client"],
      managedSecretOwners: [],
      recipes: false
    });
  });

  it.each(["recipes", "s3-case"] as const)(
    "adds the recipe services for the %s profile",
    (profile) => {
      const expected = awsJourneyExpectations(profile);
      expect(expected.databases.map((item) => item.name)).toEqual([
        "cloud-e2e-mysql",
        "cloud-e2e-mysql-late",
        "cloud-e2e-postgres",
        "cloud-e2e-sqlserver"
      ]);
      expect(expected.containers).toEqual(["mysql-client", "services-client"]);
      expect(expected.secrets).toEqual([
        "cloud-e2e-late-write",
        "cloud-e2e-mysql-client",
        "cloud-e2e-rabbitmq-password"
      ]);
      expect(expected.managedSecretOwners).toEqual(
        expect.arrayContaining(["cloud-e2e-redis", "cloud-e2e-mongo"])
      );
      expect(expected.recipes).toBe(true);
    }
  );
});

describe("judgeAppSecrets", () => {
  const recipes = awsJourneyExpectations("recipes");
  const expected = {
    namespace: NAMESPACE,
    known: recipes.secrets,
    managedSecretOwners: recipes.managedSecretOwners
  };
  const secret = (name: string, namespace = NAMESPACE) => ({ namespace, name });
  const known = recipes.secrets.map((name) => secret(name));

  it("accepts the fixture's Secrets and the managed Secrets of its resources", () => {
    expect(
      judgeAppSecrets(
        [
          ...known,
          secret("cloud-e2e-redis-1a2b3c4d-secrets"),
          secret("cloud-e2e-mongo-0f9e8d7c-secrets")
        ],
        expected
      )
    ).toEqual([]);
  });

  it("names a missing fixture Secret", () => {
    expect(judgeAppSecrets(known.slice(1), expected)).toEqual([
      "Secret default/cloud-e2e-late-write is missing."
    ]);
  });

  it.each([
    ["an unknown owner", secret("cloud-e2e-other-1a2b3c4d-secrets")],
    ["a hash that isn't 8 hex", secret("cloud-e2e-redis-1a2b3c4-secrets")],
    ["another namespace", secret("cloud-e2e-redis-1a2b3c4d-secrets", "other")],
    [
      "a fixture name in another namespace",
      secret("cloud-e2e-late-write", "x")
    ],
    ["an unrelated name", secret("cloud-e2e-redis")]
  ])(
    "fails a Secret tied to none of the app's resources: %s",
    (_case, extra) => {
      expect(judgeAppSecrets([...known, extra], expected)).toEqual([
        `Secret ${extra.namespace}/${extra.name} carries the app's label but isn't one of its Secrets or a managed Secret <resource>-<hash>-secrets of one of its resources in default.`
      ]);
    }
  );

  it("allows no managed Secret for the baseline", () => {
    const baseline = awsJourneyExpectations("baseline");
    expect(
      judgeAppSecrets(
        [
          ...baseline.secrets.map((name) => secret(name)),
          secret("cloud-e2e-mysql-1a2b3c4d-secrets")
        ],
        {
          namespace: NAMESPACE,
          known: baseline.secrets,
          managedSecretOwners: baseline.managedSecretOwners
        }
      )
    ).toHaveLength(1);
  });
});

describe("selectDeployment", () => {
  const item = (kind: string, namespace: string, name: string) => ({
    kind,
    metadata: { namespace, name }
  });

  it("answers the one Deployment with that name in the namespace", () => {
    const wanted = item("Deployment", NAMESPACE, "services-client");
    expect(
      selectDeployment(
        {
          items: [
            item("Service", NAMESPACE, "services-client"),
            item("Deployment", "other", "services-client"),
            wanted
          ]
        },
        NAMESPACE,
        "services-client"
      )
    ).toBe(wanted);
  });

  it.each([
    [{ items: [] }, 0],
    [{}, 0],
    [
      {
        items: [
          item("Deployment", NAMESPACE, "services-client"),
          item("Deployment", NAMESPACE, "services-client")
        ]
      },
      2
    ]
  ])("fails without exactly one (%#)", (payload, count) => {
    expect(() =>
      selectDeployment(payload, NAMESPACE, "services-client")
    ).toThrow(
      `Expected one Deployment default/services-client, found ${count}.`
    );
  });
});

const BUCKET = `objectstorage-abcdefghijklm-${ACCOUNT}-${MAIN.region}-an`;

function footprint(
  overrides: Partial<RecipeServiceFootprint> = {}
): RecipeServiceFootprint {
  const one = (id: string, environment = ENVIRONMENT.toLowerCase()) => [
    { id, status: "available", environment }
  ];
  return {
    docdbInstances: one("mongo-a"),
    docdbClusters: one("mongo-a"),
    docdbSubnetGroups: one("mongo-a"),
    docdbSnapshots: [],
    untaggedDocdbSnapshots: [],
    caches: one("redis-a"),
    domains: [...one("search-a"), ...one("search-other", OTHER)],
    brokers: [{ ...one("rabbitmq-a")[0]!, brokerId: "b-1" }],
    buckets: one(BUCKET),
    unresolved: [],
    deletingCaches: [],
    ...overrides
  };
}

describe("judgeServiceFootprint", () => {
  it("finds one of each service and answers the domain", () => {
    expect(judgeServiceFootprint(footprint(), ENVIRONMENT, BUCKET)).toEqual({
      problems: [],
      domain: "search-a"
    });
  });

  it("names a missing service, an extra one, and a bucket the app doesn't use", () => {
    const result = judgeServiceFootprint(
      footprint({
        brokers: [],
        domains: [
          { id: "search-a", status: "active", environment: ENVIRONMENT },
          { id: "search-b", status: "active", environment: ENVIRONMENT }
        ],
        caches: [
          { id: "redis-a", status: "available", environment: ENVIRONMENT },
          { id: "redis-b", status: "available", environment: ENVIRONMENT }
        ]
      }),
      ENVIRONMENT,
      "objectstorage-other"
    );
    expect(result).toEqual({
      problems: [
        `Expected one ElastiCache serverless cache for environment ${ENVIRONMENT}, found 2: redis-a, redis-b.`,
        `Expected one OpenSearch domain for environment ${ENVIRONMENT}, found 2: search-a, search-b.`,
        `Expected one Amazon MQ broker for environment ${ENVIRONMENT}, found 0.`,
        `The app's storage connection names bucket objectstorage-other, but the environment's bucket is ${BUCKET}.`
      ],
      domain: ""
    });
  });
  it("names every resource whose ownership AWS didn't answer for, since it can't be counted", () => {
    const cache = `ElastiCache serverless cache redis-b (creating) in ${MAIN.region} is listed, but AWS didn't give its tags`;
    const bucket = `S3 bucket objectstorage-b in ${MAIN.region} is listed, but AWS didn't give its tags`;
    expect(
      judgeServiceFootprint(
        footprint({ unresolved: [cache, bucket] }),
        ENVIRONMENT,
        BUCKET
      ).problems
    ).toEqual([
      `${cache}, so it can't be counted for environment ${ENVIRONMENT}.`,
      `${bucket}, so it can't be counted for environment ${ENVIRONMENT}.`
    ]);
  });
});

describe("serviceFootprintLeft", () => {
  it("lists the environment's services but not its final snapshot or other environments'", () => {
    const left = serviceFootprintLeft(
      MAIN.region,
      footprint({
        docdbInstances: [],
        docdbClusters: [],
        docdbSubnetGroups: [],
        caches: [],
        brokers: [],
        buckets: [],
        docdbSnapshots: [
          {
            id: "mongo-a-final-20261117-042300",
            status: "available",
            environment: ENVIRONMENT
          }
        ]
      }),
      ENVIRONMENT
    );
    expect(left).toEqual([
      `OpenSearch domain search-a (available) in ${MAIN.region}`
    ]);
    expect(
      serviceFootprintLeft(
        MAIN.region,
        footprint({ domains: [] }),
        "RADTEST-AWS-NONE"
      )
    ).toEqual([]);
  });

  it("keeps a resource whose ownership AWS didn't answer for, such as a cache it is deleting", () => {
    const deleting = `ElastiCache serverless cache redis-a (deleting) in ${MAIN.region} is listed, but AWS didn't give its tags`;
    const domain = `OpenSearch domain search-a in ${MAIN.region} is listed, but AWS didn't give its tags`;
    const empty = {
      docdbInstances: [],
      docdbClusters: [],
      docdbSubnetGroups: [],
      caches: [],
      domains: [],
      brokers: [],
      buckets: []
    };
    expect(
      serviceFootprintLeft(
        MAIN.region,
        footprint({
          ...empty,
          unresolved: [deleting, domain],
          deletingCaches: ["redis-a"]
        }),
        ENVIRONMENT
      )
    ).toEqual([deleting, domain]);
  });
});

describe("judgeConnectionsPolicy", () => {
  const MODEL = "global.amazon.nova-2-lite-v1:0";
  const expected = {
    accountId: ACCOUNT,
    region: MAIN.region,
    bucket: BUCKET,
    domain: "search-a",
    model: MODEL
  };
  const BUCKET_ARN = `arn:aws:s3:::${BUCKET}`;
  const DOMAIN_ARN = `arn:aws:es:${MAIN.region}:${ACCOUNT}:domain/search-a`;
  const PROFILE_ARN = `arn:aws:bedrock:${MAIN.region}:${ACCOUNT}:inference-profile/${MODEL}`;
  const policy = (resources: Array<string | string[]>) => ({
    Version: "2012-10-17",
    Statement: resources.map((resource) => ({
      Effect: "Allow",
      Action: ["*"],
      Resource: resource
    }))
  });
  const subject = "The services-client app role's connections policy";

  it("accepts a policy that grants the bucket, the domain, and the model", () => {
    expect(
      judgeConnectionsPolicy(
        policy([
          BUCKET_ARN,
          [`${BUCKET_ARN}/*`],
          [DOMAIN_ARN, `${DOMAIN_ARN}/*`],
          [PROFILE_ARN],
          ["arn:aws:bedrock:*::foundation-model/amazon.nova-2-lite-v1:0"]
        ]),
        expected
      )
    ).toEqual([]);
  });

  it("accepts one statement on its own and a foundation model's ARN", () => {
    expect(
      judgeConnectionsPolicy(
        {
          Statement: {
            Effect: "Allow",
            Action: "*",
            Resource: [
              BUCKET_ARN,
              DOMAIN_ARN,
              `arn:aws:bedrock:${MAIN.region}::foundation-model/amazon.nova-2-lite-v1:0`
            ]
          }
        },
        { ...expected, model: "amazon.nova-2-lite-v1:0" }
      )
    ).toEqual([]);
  });

  it.each([
    [{ Statement: [{ Effect: "Deny", Action: "*", Resource: "*" }] }],
    [undefined],
    [{ Statement: [] }]
  ])("names a deny-all policy as missing #1373 (%#)", (document) => {
    expect(judgeConnectionsPolicy(document, expected)).toEqual([
      `${subject} denies everything, so the containers recipe got no awsIamPolicy from its Search, object storage, or models connections. Radius edge's resource types don't have #1373 yet.`
    ]);
  });

  it("names each grant that is missing", () => {
    expect(judgeConnectionsPolicy(policy([[DOMAIN_ARN]]), expected)).toEqual([
      `${subject} doesn't grant ${BUCKET_ARN}, so Radius edge's object storage type may not have #1373's awsIamPolicy yet.`,
      `${subject} doesn't grant ${PROFILE_ARN} or arn:aws:bedrock:${MAIN.region}::foundation-model/${MODEL}, so Radius edge's models type may not have #1373's awsIamPolicy yet.`
    ]);
    expect(
      judgeConnectionsPolicy(policy([[BUCKET_ARN, PROFILE_ARN]]), expected)
    ).toEqual([
      `${subject} doesn't grant ${DOMAIN_ARN}, so Radius edge's Search type may not have #1373's awsIamPolicy yet.`
    ]);
  });
});

type PodState = {
  resource: string;
  name: string;
  phase?: string;
  restarts?: number;
  reason?: string;
};

function pods(...items: PodState[]) {
  return {
    items: items.map((item) => ({
      metadata: {
        name: item.name,
        labels: { "radapp.io/resource": item.resource }
      },
      status: {
        ...(item.phase ? { phase: item.phase } : {}),
        containerStatuses: [
          {
            restartCount: item.restarts ?? 0,
            ...(item.reason !== undefined ?
              {
                lastState: {
                  terminated: { reason: item.reason, exitCode: 1 }
                }
              }
            : {})
          }
        ]
      }
    }))
  };
}

const SQL = {
  resource: "cloud-e2e-sqlserver",
  name: "sqlserver-abc-db-xyz"
};
const QUEUE = {
  resource: "cloud-e2e-rabbitmq",
  name: "rabbitmq-abc-queue-xyz"
};

describe("judgeRecipePods", () => {
  it("passes Pods that succeeded, and ignores Pods of other names", () => {
    expect(
      judgeRecipePods(
        pods(
          { ...SQL, phase: "Succeeded" },
          { ...QUEUE, phase: "Succeeded" },
          { resource: "cloud-e2e-sqlserver", name: "sqlserver-abc-admin" }
        ),
        RECIPE_PODS
      )
    ).toEqual({ failures: [], waiting: [] });
  });

  it("fails a Pod that failed or that has a twin, and waits on one missing or running", () => {
    expect(
      judgeRecipePods(pods({ ...SQL, phase: "Failed" }), RECIPE_PODS)
    ).toEqual({
      failures: [
        "The SQL Server recipe's create-database Pod sqlserver-abc-db-xyz is Failed."
      ],
      waiting: [
        "The RabbitMQ recipe's queue Pod for cloud-e2e-rabbitmq doesn't exist."
      ]
    });
    expect(
      judgeRecipePods(
        pods(
          { ...SQL },
          { ...QUEUE, phase: "Running", restarts: 3, reason: "Error" },
          { ...QUEUE, name: "rabbitmq-abc-queue-old" }
        ),
        RECIPE_PODS
      )
    ).toEqual({
      failures: [
        "The RabbitMQ recipe's queue Pod for cloud-e2e-rabbitmq has 2 Pods, not one."
      ],
      waiting: [
        "The SQL Server recipe's create-database Pod sqlserver-abc-db-xyz is Pending."
      ]
    });
  });

  it("reads a Pod without a status as Pending", () => {
    expect(
      judgeRecipePods(
        {
          items: [
            {
              metadata: {
                name: SQL.name,
                labels: { "radapp.io/resource": SQL.resource }
              }
            },
            ...pods({ ...QUEUE, phase: "Succeeded" }).items
          ]
        },
        RECIPE_PODS
      ).waiting
    ).toEqual([
      "The SQL Server recipe's create-database Pod sqlserver-abc-db-xyz is Pending."
    ]);
  });

  it("says how often a waiting Pod's container restarted", () => {
    expect(
      judgeRecipePods(
        pods(
          { ...SQL, phase: "Running", restarts: 4, reason: "Error" },
          { ...QUEUE, phase: "Running", restarts: 2, reason: "" }
        ),
        RECIPE_PODS
      ).waiting
    ).toEqual([
      "The SQL Server recipe's create-database Pod sqlserver-abc-db-xyz is Running. Its container restarted 4 times, last Error with code 1.",
      "The RabbitMQ recipe's queue Pod rabbitmq-abc-queue-xyz is Running. Its container restarted 2 times, last exiting with code 1."
    ]);
    expect(
      judgeRecipePods(
        pods({ ...SQL, phase: "Running", restarts: 1 }),
        RECIPE_PODS
      ).waiting
    ).toEqual([
      "The SQL Server recipe's create-database Pod sqlserver-abc-db-xyz is Running. Its container restarted 1 times.",
      "The RabbitMQ recipe's queue Pod for cloud-e2e-rabbitmq doesn't exist."
    ]);
  });
});

describe("waitForRecipePods", () => {
  function world(answers: unknown[]) {
    const clock = { now: 0 };
    const selectors: string[] = [];
    return {
      clock,
      selectors,
      ports: {
        kubernetes: {
          listPods: async (
            _cluster: unknown,
            namespace: string,
            selector: string
          ) => {
            selectors.push(`${namespace} ${selector}`);
            return answers.length > 1 ? answers.shift() : answers[0];
          }
        },
        sleep: async (milliseconds: number) => {
          clock.now += milliseconds;
        },
        now: () => clock.now
      }
    };
  }
  const input = {
    cluster: MAIN,
    namespace: NAMESPACE,
    pods: RECIPE_PODS,
    timeoutMs: AWS_RECIPE_POD_WAIT_MS
  };

  it("waits until both Pods succeed", async () => {
    const w = world([
      pods({ ...SQL, phase: "Running" }),
      pods({ ...SQL, phase: "Succeeded" }, { ...QUEUE, phase: "Succeeded" })
    ]);
    expect(await waitForRecipePods(w.ports, input)).toEqual([]);
    expect(w.clock.now).toBe(AWS_RECIPE_POD_POLL_MS);
    expect(w.selectors[0]).toBe(`default ${recipePodSelector(RECIPE_PODS)}`);
    expect(recipePodSelector(RECIPE_PODS)).toBe(
      "radapp.io/resource in (cloud-e2e-sqlserver,cloud-e2e-rabbitmq)"
    );
  });

  it("answers a Pod still pending once the wait is over", async () => {
    const w = world([
      pods({ ...SQL, phase: "Pending" }, { ...QUEUE, phase: "Succeeded" })
    ]);
    expect(await waitForRecipePods(w.ports, input)).toEqual([
      "The SQL Server recipe's create-database Pod sqlserver-abc-db-xyz is Pending. Radius doesn't wait for it; it had 2 more minutes after the deploy."
    ]);
    expect(w.clock.now).toBeGreaterThanOrEqual(AWS_RECIPE_POD_WAIT_MS);
  });

  it("stops at once on a Pod that failed", async () => {
    const w = world([pods({ ...SQL, phase: "Failed" }, { ...QUEUE })]);
    expect(await waitForRecipePods(w.ports, input)).toEqual([
      "The SQL Server recipe's create-database Pod sqlserver-abc-db-xyz is Failed."
    ]);
    expect(w.clock.now).toBe(0);
  });

  it("throws when the Pods can't be listed", async () => {
    await expect(
      waitForRecipePods(
        {
          ...world([]).ports,
          kubernetes: {
            listPods: () => Promise.reject(new Error("Forbidden"))
          }
        },
        input
      )
    ).rejects.toThrow("Forbidden");
  });
});
