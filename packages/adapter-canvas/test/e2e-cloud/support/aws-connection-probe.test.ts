import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAIN } from "../../support/aws/cleanup-scenario.js";
import {
  KUBECTL_FORBIDDEN,
  KUBECTL_LOGS_WAITING,
  type RecordedError
} from "../../support/aws/recorded-errors.js";
import {
  APP_ROLE_PROBE_SCRIPT,
  AWS_APP_ROLE_PROBE_IMAGE,
  awsProbeJob,
  awsProbeJobName,
  connectionProbeJob,
  DENY_ALL_PROBE_SCRIPT,
  describeService,
  parseAwsCallOutcome,
  parseProbeOutcome,
  PROBE_POOL_CAPS,
  type AwsCallOutcome,
  type ProbeOutcome,
  probeJobName,
  probeObjectKey,
  PROBE_SCRIPT,
  runConnectionCheck,
  type AppRoleProbeInput,
  type AwsProbeKubernetes,
  type ConnectionProbeJob,
  type ManagedServiceEndpoint,
  type ProbePool
} from "./aws-connection-probe.js";
import {
  AWS_IAM_PROBE_RUN_TIMEOUT_MS,
  AWS_PROBE_POLL_MS,
  AWS_PROBE_RUN_TIMEOUT_MS,
  AWS_PROBE_START_TIMEOUT_MS
} from "./aws-timeout-budget.js";

const START_MINUTES = AWS_PROBE_START_TIMEOUT_MS / 60_000;
const DEADLINE_MINUTES =
  (AWS_PROBE_START_TIMEOUT_MS + AWS_PROBE_RUN_TIMEOUT_MS) / 60_000;
import { createKubectlJourneyKubernetes } from "./aws-journey-ports.js";
import { selectLeakedClusterWorkloads } from "./cloud-cleanup.js";

const IMAGE = `ghcr.io/radius-project/mirror/alpine@sha256:${"a".repeat(64)}`;
const NAMESPACE = "default";
const APPLICATION = "cloud-e2e";
const ENVIRONMENT = "radtest-aws-run1-main";
const DB: ManagedServiceEndpoint = {
  type: "Radius.Data/mySqlDatabases",
  name: "db",
  host: "mysql-run1.abc.us-east-2.rds.amazonaws.com",
  port: 3306
};
const DB_TEXT = `Radius.Data/mySqlDatabases db at ${DB.host}:3306`;
const APP_ROLE: AppRoleProbeInput = {
  image: AWS_APP_ROLE_PROBE_IMAGE,
  serviceAccount: "radius-app-services-client",
  denyAllServiceAccount: "radius-app-mysql-client",
  storage: {
    bucket: "objectstorage-abc123",
    endpoint: "https://s3.us-east-2.amazonaws.com",
    region: "us-east-2"
  },
  search: {
    host: "vpc-search-abc.us-east-2.es.amazonaws.com",
    endpoint: "https://vpc-search-abc.us-east-2.es.amazonaws.com",
    region: "us-east-2"
  },
  models: {
    model: "global.amazon.nova-2-lite-v1:0",
    endpoint: "https://bedrock-runtime.us-east-2.amazonaws.com",
    region: "us-east-2"
  }
};
const KEY = "cloud-e2e/probe-run1.txt";
const BUCKET_TEXT = "S3 bucket objectstorage-abc123";
const APP_ROLE_PASSES = [
  "RADIUS_PROBE s3 passed",
  "RADIUS_PROBE search passed",
  "RADIUS_PROBE models passed"
].join("\n");
const DENIED =
  "RADIUS_PROBE s3-denied denied: list-objects-v2: An error occurred (AccessDenied) when calling the ListObjectsV2 operation: User is not authorized";

interface ProbeCluster {
  readonly jobs: Map<string, ConnectionProbeJob>;
  readonly deleted: string[];
  // Pools with Ready nodes.
  pools: Set<string>;
  // What a connect from each pool does when it is not a timeout.
  connects: Partial<Record<ProbePool, "connected" | "refused">>;
  image: "pulls" | "fails";
  // Reads of each Job that list no pod before its pod shows.
  podless: number;
  // A pod that never leaves Pending, or a listing kubectl can't explain.
  stuck: "creating" | "bare" | "malformed" | null;
  // Reads before a started pod finishes; Infinity keeps it Running.
  runningReads: number;
  log: ((pool: ProbePool) => string) | null;
  // What the app role and deny-all probes print.
  awsLog: Record<"app-role" | "deny-all", string>;
  // The probes running on each pool now, and the most there ever were.
  readonly active: Record<ProbePool, number>;
  readonly peak: Record<ProbePool, number>;
  // List reads that succeed before every later one fails.
  failListAfter: number;
  // A Job whose every list read fails.
  failListFor: string | null;
  failCreate: boolean;
  failList: boolean;
  failDelete: boolean;
  readonly now: { value: number };
  ports: {
    kubernetes: AwsProbeKubernetes;
    sleep(milliseconds: number): Promise<void>;
    now(): number;
  };
}

function podSpec(job: ConnectionProbeJob): Record<string, any> {
  return (job.spec.template as { spec: Record<string, any> }).spec;
}

function pool(job: ConnectionProbeJob): ProbePool {
  return podSpec(job).nodeSelector["radius-e2e/pool"] === "isolated" ?
      "isolated"
    : "default";
}

// A cluster that schedules, pulls, and connects the way the main cluster
// does: the isolated node is tainted, outside the cluster security group, and
// can't reach CoreDNS.
function probeCluster(): ProbeCluster {
  const reads = new Map<string, number>();
  const podlessReads = new Map<string, number>();
  let lists = 0;
  const now = { value: Date.parse("2026-11-17T05:00:00Z") };
  const cluster: ProbeCluster = {
    jobs: new Map(),
    deleted: [],
    pools: new Set(["default", "isolated"]),
    connects: { default: "connected" },
    image: "pulls",
    podless: 0,
    stuck: null,
    runningReads: 1,
    log: null,
    awsLog: { "app-role": APP_ROLE_PASSES, "deny-all": DENIED },
    active: { default: 0, isolated: 0 },
    peak: { default: 0, isolated: 0 },
    failListAfter: Infinity,
    failListFor: null,
    failCreate: false,
    failList: false,
    failDelete: false,
    now,
    ports: {
      sleep: async (milliseconds) => {
        now.value += milliseconds;
      },
      now: () => now.value,
      kubernetes: {
        createJob: async (target, job) => {
          expect(target).toEqual(MAIN);
          if (cluster.failCreate) throw new Error("admission webhook denied");
          cluster.jobs.set(job.metadata.name, job);
          const from = pool(job);
          cluster.active[from] += 1;
          cluster.peak[from] = Math.max(
            cluster.peak[from],
            cluster.active[from]
          );
        },
        listJobPods: async (_target, namespace, name) => {
          lists += 1;
          if (
            cluster.failList ||
            lists > cluster.failListAfter ||
            name === cluster.failListFor
          )
            throw new Error("kubectl: connection refused");
          const job = cluster.jobs.get(name);
          if (!job || job.metadata.namespace !== namespace)
            throw new Error(`No Job ${namespace}/${name}`);
          const empty = podlessReads.get(name) ?? 0;
          if (empty < cluster.podless) {
            podlessReads.set(name, empty + 1);
            return { items: [] };
          }
          if (cluster.stuck === "malformed") return {};
          const spec = podSpec(job);
          const tolerated = (spec.tolerations as any[]).some(
            (item) =>
              item.key === "radius-e2e/isolated" && item.effect === "NoSchedule"
          );
          const wanted = spec.nodeSelector["radius-e2e/pool"];
          const pod = (status: Record<string, unknown>) => ({
            items: [{ metadata: { name: `${name}-pod` }, status }]
          });
          if (
            !cluster.pools.has(wanted) ||
            (wanted === "isolated" && !tolerated)
          )
            return pod({
              phase: "Pending",
              conditions: [
                {
                  type: "PodScheduled",
                  status: "False",
                  reason: "Unschedulable",
                  message: "0/2 nodes are available"
                }
              ]
            });
          if (cluster.image === "fails")
            return pod({
              phase: "Pending",
              containerStatuses: [
                {
                  state: {
                    waiting: {
                      reason: "ErrImagePull",
                      message: "manifest unknown"
                    }
                  }
                }
              ]
            });
          if (cluster.stuck === "bare") return pod({ phase: "Pending" });
          const count =
            cluster.stuck === "creating" ? 0 : (reads.get(name) ?? 0);
          reads.set(name, count + 1);
          if (count === 0)
            return pod({
              phase: "Pending",
              containerStatuses: [
                { state: { waiting: { reason: "ContainerCreating" } } }
              ]
            });
          if (count <= cluster.runningReads) return pod({ phase: "Running" });
          return pod({ phase: "Succeeded" });
        },
        readPodLog: async (_target, _namespace, podName) => {
          const job = cluster.jobs.get(podName.replace(/-pod$/, ""));
          if (!job) throw new Error(`No pod ${podName}`);
          const from = pool(job);
          cluster.active[from] -= 1;
          const probe = job.metadata.labels["radius-e2e/probe"];
          if (probe === "app-role" || probe === "deny-all")
            return cluster.awsLog[probe];
          if (cluster.log) return cluster.log(from);
          if (from === "isolated" && podSpec(job).dnsPolicy !== "Default")
            return `RADIUS_PROBE failed: exit 1 after 0s: nc: bad address '${DB.host}'`;
          const connect = cluster.connects[from];
          return (
            connect === "connected" ? "RADIUS_PROBE connected\n"
            : connect === "refused" ?
              "RADIUS_PROBE failed: exit 1 after 0s: Connection refused\n"
            : "RADIUS_PROBE timeout after 10s\n"
          );
        },
        deleteJob: async (_target, namespace, name) => {
          if (cluster.failDelete) throw new Error("forbidden");
          cluster.deleted.push(`${namespace}/${name}`);
        }
      }
    }
  };
  return cluster;
}

function check(
  cluster: ProbeCluster,
  services: readonly ManagedServiceEndpoint[] = [DB],
  image = IMAGE,
  appRole?: AppRoleProbeInput
) {
  return runConnectionCheck(cluster.ports, {
    cluster: MAIN,
    namespace: NAMESPACE,
    application: APPLICATION,
    environment: ENVIRONMENT,
    image,
    runId: "Run-1",
    services,
    ...(appRole ? { appRole } : {})
  });
}

function job(pool: ProbePool) {
  return connectionProbeJob({
    name: probeJobName("run1", pool, 0),
    namespace: NAMESPACE,
    application: APPLICATION,
    environment: ENVIRONMENT,
    pool,
    image: IMAGE,
    service: DB
  });
}

describe("connectionProbeJob", () => {
  it("is a one-shot Job on the default pool, with the app's labels and the node's resolver", () => {
    const manifest = job("default");
    expect(manifest.metadata).toEqual({
      name: "radius-probe-default-0-run1",
      namespace: NAMESPACE,
      labels: {
        "radapp.io/application": APPLICATION,
        "radapp.io/environment": ENVIRONMENT,
        "radius-e2e/probe": "default"
      }
    });
    expect(manifest.spec).toMatchObject({
      backoffLimit: 0,
      activeDeadlineSeconds:
        (AWS_PROBE_START_TIMEOUT_MS + AWS_PROBE_RUN_TIMEOUT_MS) / 1000,
      ttlSecondsAfterFinished: 600,
      template: {
        metadata: { labels: manifest.metadata.labels },
        spec: {
          restartPolicy: "Never",
          dnsPolicy: "Default",
          automountServiceAccountToken: false,
          nodeSelector: { "radius-e2e/pool": "default" },
          tolerations: [],
          containers: [
            {
              image: IMAGE,
              command: [
                "/bin/sh",
                "-c",
                PROBE_SCRIPT,
                "probe",
                DB.host,
                "3306",
                "10"
              ]
            }
          ]
        }
      }
    });
  });

  it("tolerates the isolated taint only on the isolated pool", () => {
    expect(job("isolated").spec).toMatchObject({
      template: {
        spec: {
          nodeSelector: { "radius-e2e/pool": "isolated" },
          tolerations: [
            {
              key: "radius-e2e/isolated",
              operator: "Equal",
              value: "true",
              effect: "NoSchedule"
            }
          ]
        }
      }
    });
  });

  it("carries labels the cleanup's workload rule reclaims", () => {
    const manifest = job("isolated");
    expect(
      selectLeakedClusterWorkloads(
        {
          items: [
            {
              kind: manifest.kind,
              metadata: {
                ...manifest.metadata,
                creationTimestamp: "2026-11-17T05:00:00Z"
              }
            }
          ]
        },
        "radtest-aws-",
        APPLICATION,
        "2026-11-18T00:00:00Z"
      )
    ).toEqual([
      {
        kind: "Job",
        name: manifest.metadata.name,
        namespace: NAMESPACE,
        environment: ENVIRONMENT
      }
    ]);
  });

  it.each([
    ["an image pinned by tag", { image: "busybox:1.36" }, "pinned by digest"],
    ["a port of zero", { service: { ...DB, port: 0 } }, "has no valid port"],
    ["a port above 65535", { service: { ...DB, port: 65536 } }, "port"],
    [
      "a namespace Kubernetes would reject",
      { namespace: "n".repeat(64) },
      "Kubernetes rejects anything longer than 63"
    ]
  ])("refuses %s", (_case, change, message) => {
    expect(() =>
      connectionProbeJob({
        name: "probe",
        namespace: NAMESPACE,
        application: APPLICATION,
        environment: ENVIRONMENT,
        pool: "default",
        image: IMAGE,
        service: DB,
        ...change
      })
    ).toThrow(message);
  });
});

describe("probeJobName", () => {
  it("is lowercase, unique per pool and service, and fits Kubernetes' limit", () => {
    expect(probeJobName("Run_1!", "isolated", 2)).toBe(
      "radius-probe-isolated-2-run1"
    );
    expect(probeJobName("x".repeat(80), "default", 0)).toHaveLength(63);
    expect(() => probeJobName("--", "default", 0)).toThrow(
      "A probe needs a run ID"
    );
  });
});

describe("parseProbeOutcome", () => {
  it.each([
    ["RADIUS_PROBE connected", { kind: "connected" }],
    [
      "noise\nRADIUS_PROBE timeout after 10s\n",
      { kind: "timeout", detail: "timeout after 10s" }
    ],
    [
      "RADIUS_PROBE failed: exit 1 after 0s: Connection refused",
      { kind: "failed", detail: "exit 1 after 0s: Connection refused" }
    ],
    [
      "RADIUS_PROBE untested: could not resolve db.example.internal",
      { kind: "untested", detail: "could not resolve db.example.internal" }
    ],
    [
      "RADIUS_PROBE timeout after 10s\nRADIUS_PROBE connected",
      { kind: "connected" }
    ],
    ["no marker here", null]
  ])("reads %j", (log, outcome) => {
    expect(parseProbeOutcome(log)).toEqual(outcome);
  });
});

describe("runConnectionCheck", () => {
  it("passes when the default nodes connect and the isolated node times out, then deletes both Jobs", async () => {
    const cluster = probeCluster();
    expect(await check(cluster)).toEqual({
      rows: [
        {
          service: DB_TEXT,
          pool: "default",
          outcome: "connected",
          passed: true,
          message: `The default nodes connected to ${DB_TEXT}.`
        },
        {
          service: DB_TEXT,
          pool: "isolated",
          outcome: "timeout",
          passed: true,
          message: `The isolated node timed out connecting to ${DB_TEXT}, as it should.`
        }
      ],
      failures: []
    });
    expect(cluster.deleted).toEqual([
      "default/radius-probe-default-0-run1",
      "default/radius-probe-isolated-0-run1"
    ]);
  });

  it("probes each managed service, one row per service and pool", async () => {
    const cache = { ...DB, type: "Radius.Data/redisCaches", name: "cache" };
    const { rows } = await check(probeCluster(), [DB, cache]);
    expect(rows.map((row) => `${row.pool} ${row.service}`)).toEqual([
      `default ${DB_TEXT}`,
      `isolated ${DB_TEXT}`,
      `default ${describeService(cache)}`,
      `isolated ${describeService(cache)}`
    ]);
  });

  it("fails when the isolated node connects, naming the service", async () => {
    const cluster = probeCluster();
    cluster.connects.isolated = "connected";
    expect((await check(cluster)).failures).toEqual([
      `The isolated node connected to ${DB_TEXT}, so it no longer tests a missing network rule. Check that the isolated node group's launch template keeps its own security group (step 2 of the AWS setup in docs/eng/CLOUD_E2E_RUNBOOK.md).`
    ]);
  });

  it("fails when the isolated node is refused instead of timing out", async () => {
    const cluster = probeCluster();
    cluster.connects.isolated = "refused";
    expect((await check(cluster)).failures).toEqual([
      `The isolated node got "exit 1 after 0s: Connection refused" from ${DB_TEXT} instead of a timeout, so it didn't test a missing network rule.`
    ]);
  });

  it("fails when the default nodes can't connect", async () => {
    const cluster = probeCluster();
    cluster.connects.default = "refused";
    expect((await check(cluster)).failures).toEqual([
      `The default nodes couldn't connect to ${DB_TEXT}: exit 1 after 0s: Connection refused. The app's pods can't reach the service either.`
    ]);
  });

  it("fails a probe whose image can't be pulled, rather than passing it as a timeout", async () => {
    const cluster = probeCluster();
    cluster.image = "fails";
    const { rows, failures } = await check(cluster);
    expect(rows.map((row) => row.outcome)).toEqual([
      "cannot-start",
      "cannot-start"
    ]);
    expect(failures[1]).toBe(
      `The isolated probe for ${DB_TEXT} couldn't start: ErrImagePull: manifest unknown. A probe that never ran proves nothing about the network.`
    );
    expect(cluster.deleted).toHaveLength(2);
  });

  it("fails a probe that stays Pending past its start deadline", async () => {
    const cluster = probeCluster();
    cluster.pools.delete("isolated");
    const start = cluster.now.value;
    const { failures } = await check(cluster);
    expect(failures).toEqual([
      `The isolated probe for ${DB_TEXT} couldn't start: pod radius-probe-isolated-0-run1-pod was still Pending after ${START_MINUTES} minutes (Unschedulable: 0/2 nodes are available). A probe that never ran proves nothing about the network.`
    ]);
    expect(cluster.now.value - start).toBeGreaterThanOrEqual(
      AWS_PROBE_START_TIMEOUT_MS
    );
  });

  it.each([
    ["waiting on its container", "creating", "(ContainerCreating)"],
    ["with no reason", "bare", "(no reason given)"]
  ] as const)("fails a pod stuck Pending %s", async (_case, stuck, reason) => {
    const cluster = probeCluster();
    cluster.stuck = stuck;
    expect((await check(cluster)).failures[0]).toContain(
      `was still Pending after ${START_MINUTES} minutes ${reason}`
    );
  });

  it("stops when kubectl lists no pods array", async () => {
    const cluster = probeCluster();
    cluster.stuck = "malformed";
    await expect(check(cluster)).rejects.toThrow(
      "The connection check stopped: kubectl get pods did not return an items list."
    );
  });

  it("fails a Job that makes no pod, and one Kubernetes refuses", async () => {
    const podless = probeCluster();
    podless.podless = Infinity;
    expect((await check(podless)).failures[0]).toContain(
      `couldn't start: the Job made no pod in ${START_MINUTES} minutes.`
    );
    const refused = probeCluster();
    refused.failCreate = true;
    const result = await check(refused);
    expect(result.failures[0]).toContain(
      "couldn't start: creating Job radius-probe-default-0-run1 failed: admission webhook denied."
    );
    expect(refused.deleted).toHaveLength(2);
  });

  it("waits for a Job that makes its pod late", async () => {
    const cluster = probeCluster();
    cluster.podless = 2;
    const start = cluster.now.value;
    const { rows, failures } = await check(cluster);
    expect(failures).toEqual([]);
    expect(rows.map((row) => row.outcome)).toEqual(["connected", "timeout"]);
    // Each probe: two reads with no pod, Pending, Running, then Succeeded.
    expect(cluster.now.value - start).toBe(2 * 4 * AWS_PROBE_POLL_MS);
  });

  describe("reading a finished pod's log through kubectl", () => {
    // The journey's kubectl port, over a cluster whose probe pods have all
    // failed, and whose `kubectl logs` answers `logs`.
    function failedPods(logs: RecordedError) {
      const now = { value: 0 };
      const calls: string[] = [];
      const kubernetes = createKubectlJourneyKubernetes({
        run: async (command, args) => {
          calls.push(`${command} ${args[2] ?? ""}`);
          if (command === "kubectl" && args.includes("logs")) return logs;
          if (command === "kubectl" && args.includes("pods")) {
            const job = (args[args.indexOf("--selector") + 1] ?? "").replace(
              "batch.kubernetes.io/job-name=",
              ""
            );
            return {
              code: 0,
              stderr: "",
              stdout: JSON.stringify({
                items: [
                  {
                    metadata: { name: `${job}-tptv8` },
                    status: {
                      phase: "Failed",
                      reason: "DeadlineExceeded",
                      containerStatuses: [
                        {
                          state: { waiting: { reason: "ContainerCreating" } }
                        }
                      ]
                    }
                  }
                ]
              })
            };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
        directory: async () => "/work/kube",
        writeFile: async () => {}
      });
      const ports = {
        kubernetes,
        sleep: async (milliseconds: number) => {
          now.value += milliseconds;
        },
        now: () => now.value
      };
      return {
        calls,
        run: () =>
          runConnectionCheck(ports, {
            cluster: MAIN,
            namespace: NAMESPACE,
            application: APPLICATION,
            environment: ENVIRONMENT,
            image: IMAGE,
            runId: "Run-1",
            services: [DB]
          })
      };
    }

    it("fails a probe whose container never started as one that couldn't start", async () => {
      const { calls, run } = failedPods(KUBECTL_LOGS_WAITING);
      const { rows, failures } = await run();
      expect(rows.map((row) => row.outcome)).toEqual([
        "cannot-start",
        "cannot-start"
      ]);
      expect(failures[0]).toBe(
        `The default probe for ${DB_TEXT} couldn't start: pod radius-probe-default-0-run1-tptv8 failed before its container started (container "radius-probe-default-0-run1" in pod "radius-probe-default-0-run1-tptv8" is waiting to start: trying and failing to pull image). A probe that never ran proves nothing about the network.`
      );
      expect(calls.filter((call) => call === "kubectl delete")).toHaveLength(2);
    });

    it("stops on any other log error, still deleting the Job", async () => {
      const { calls, run } = failedPods(KUBECTL_FORBIDDEN);
      await expect(run()).rejects.toThrow(
        `The connection check stopped: Reading the log of pod radius-probe-default-0-run1-tptv8 on ${MAIN.name}: Error from server (Forbidden)`
      );
      // Both probes started together, so both Jobs are deleted.
      expect(calls.filter((call) => call === "kubectl delete")).toHaveLength(2);
    });
  });

  it.each(["default", "isolated"] as const)(
    "fails a %s probe that couldn't test the connection without blaming the network",
    async (from) => {
      const cluster = probeCluster();
      cluster.log = (pool) =>
        pool === from ? `RADIUS_PROBE untested: could not resolve ${DB.host}\n`
        : pool === "default" ? "RADIUS_PROBE connected\n"
        : "RADIUS_PROBE timeout after 10s\n";
      const { rows, failures } = await check(cluster);
      expect(rows.find((row) => row.pool === from)?.outcome).toBe("untested");
      expect(failures).toEqual([
        `The ${from} probe for ${DB_TEXT} didn't test the connection: could not resolve ${DB.host}. A probe that never tried to connect proves nothing about the network.`
      ]);
    }
  );

  it("fails a probe that finishes without a result, or never finishes", async () => {
    const silent = probeCluster();
    silent.log = () => "sh: nc: not found\n";
    expect((await check(silent)).failures[0]).toBe(
      `The default probe for ${DB_TEXT} didn't test the connection: the probe succeeded without a result: sh: nc: not found. A probe that never tried to connect proves nothing about the network.`
    );
    const empty = probeCluster();
    empty.log = () => "";
    expect((await check(empty)).failures[0]).toContain(
      "without a result: (no output)"
    );
    const stuck = probeCluster();
    stuck.runningReads = Infinity;
    const result = await check(stuck);
    expect(result.rows[0]?.outcome).toBe("untested");
    expect(result.failures[0]).toContain(
      `pod radius-probe-default-0-run1-pod was still Running after ${DEADLINE_MINUTES} minutes`
    );
  });

  it("reports a Job it couldn't delete", async () => {
    const cluster = probeCluster();
    cluster.failDelete = true;
    expect((await check(cluster)).failures).toEqual([
      "Deleting probe Job default/radius-probe-default-0-run1 failed: forbidden. The cleanup workflow removes it by its Radius labels.",
      "Deleting probe Job default/radius-probe-isolated-0-run1 failed: forbidden. The cleanup workflow removes it by its Radius labels."
    ]);
  });

  it("stops on a failed read, still deleting the Job, and keeps a failed delete in the error", async () => {
    const cluster = probeCluster();
    cluster.failList = true;
    await expect(check(cluster)).rejects.toThrow(
      "The connection check stopped: kubectl: connection refused"
    );
    expect(cluster.deleted).toEqual([
      "default/radius-probe-default-0-run1",
      "default/radius-probe-isolated-0-run1"
    ]);
    cluster.failDelete = true;
    await expect(check(cluster)).rejects.toThrow(
      "The connection check stopped: kubectl: connection refused Deleting probe Job default/radius-probe-default-0-run1 failed: forbidden. The cleanup workflow removes it by its Radius labels. Deleting probe Job default/radius-probe-isolated-0-run1 failed: forbidden."
    );
  });

  it("refuses a check with no service or an unpinned image before creating any Job", async () => {
    const cluster = probeCluster();
    await expect(check(cluster, [])).rejects.toThrow(
      "The connection check needs at least one managed service."
    );
    await expect(check(cluster, [DB], "busybox:latest")).rejects.toThrow(
      "pinned by digest"
    );
    expect(cluster.jobs.size).toBe(0);
  });

  it("keeps the baseline's four rows for its two MySQL databases", async () => {
    const late = {
      ...DB,
      name: "late",
      host: "mysql-late.abc.rds.amazonaws.com"
    };
    const cluster = probeCluster();
    const { rows, failures } = await check(cluster, [DB, late]);
    expect(failures).toEqual([]);
    expect(
      rows.map((row) => [row.pool, row.service, row.outcome, row.passed])
    ).toEqual([
      ["default", DB_TEXT, "connected", true],
      ["isolated", DB_TEXT, "timeout", true],
      ["default", describeService(late), "connected", true],
      ["isolated", describeService(late), "timeout", true]
    ]);
    expect(cluster.deleted).toHaveLength(4);
  });

  it("runs the probes at once, never more than each pool's cap, and deletes every Job", async () => {
    const services = Array.from({ length: 10 }, (_, index) => ({
      ...DB,
      name: `db${index}`
    }));
    const cluster = probeCluster();
    const { rows, failures } = await check(cluster, services, IMAGE, APP_ROLE);
    expect(failures).toEqual([]);
    expect(rows).toHaveLength(services.length * 2 + 4);
    expect(cluster.peak).toEqual(PROBE_POOL_CAPS);
    expect(cluster.active).toEqual({ default: 0, isolated: 0 });
    const names = [...cluster.jobs.keys()];
    expect(names).toHaveLength(services.length * 2 + 2);
    expect([...cluster.deleted].sort()).toEqual(
      names.map((name) => `${NAMESPACE}/${name}`).sort()
    );
    // The AWS probes may run longest, so they start in the first wave.
    expect(names.slice(0, 2)).toEqual([
      awsProbeJobName("run1", "app-role"),
      awsProbeJobName("run1", "deny-all")
    ]);
  });

  it("starts no more probes once a read fails mid-wave, and deletes every Job it started", async () => {
    const services = Array.from({ length: 10 }, (_, index) => ({
      ...DB,
      name: `db${index}`
    }));
    const cluster = probeCluster();
    cluster.failListAfter = 3;
    await expect(check(cluster, services, IMAGE, APP_ROLE)).rejects.toThrow(
      "The connection check stopped: kubectl: connection refused"
    );
    // Only the first wave started: a full default pool and isolated pool.
    expect(cluster.jobs.size).toBe(
      PROBE_POOL_CAPS.default + PROBE_POOL_CAPS.isolated
    );
    expect([...cluster.deleted].sort()).toEqual(
      [...cluster.jobs.keys()].map((name) => `${NAMESPACE}/${name}`).sort()
    );
  });

  it("stops a probe that is still waiting when another probe's read fails", async () => {
    const cluster = probeCluster();
    cluster.runningReads = Infinity;
    cluster.failListFor = "radius-probe-isolated-0-run1";
    const start = cluster.now.value;
    await expect(check(cluster)).rejects.toThrow(
      "The connection check stopped: kubectl: connection refused"
    );
    // The default probe stopped at its next poll, not at its deadline.
    expect(cluster.now.value - start).toBeLessThan(AWS_PROBE_START_TIMEOUT_MS);
    expect(cluster.deleted).toHaveLength(2);
  });

  describe("with the app role probes", () => {
    const AS_APP = "as radius-app-services-client";
    const SEARCH_TEXT = `OpenSearch domain ${APP_ROLE.search.host}`;
    const MODEL_TEXT = `Bedrock model ${APP_ROLE.models.model} in us-east-2`;

    function command(cluster: ProbeCluster, probe: "app-role" | "deny-all") {
      const manifest = cluster.jobs.get(awsProbeJobName("run1", probe));
      if (!manifest) throw new Error(`No ${probe} Job was created.`);
      return podSpec(manifest).containers[0].command as string[];
    }

    it("passes the app role's S3, OpenSearch, and Bedrock calls and the denied deny-all call, after the services' rows", async () => {
      const cluster = probeCluster();
      const { rows, failures } = await check(cluster, [DB], IMAGE, APP_ROLE);
      expect(failures).toEqual([]);
      expect(rows.slice(2)).toEqual([
        {
          service: `${BUCKET_TEXT} ${AS_APP}`,
          pool: "default",
          outcome: "passed",
          passed: true,
          message: `The app role of radius-app-services-client wrote, read, listed, and deleted ${KEY} in ${BUCKET_TEXT}.`
        },
        {
          service: `${SEARCH_TEXT} ${AS_APP}`,
          pool: "default",
          outcome: "passed",
          passed: true,
          message: `The app role of radius-app-services-client read the cluster health of ${SEARCH_TEXT} and wrote a document to it.`
        },
        {
          service: `${MODEL_TEXT} ${AS_APP}`,
          pool: "default",
          outcome: "passed",
          passed: true,
          message: `The app role of radius-app-services-client called Converse on ${MODEL_TEXT}.`
        },
        {
          service: `${BUCKET_TEXT} as radius-app-mysql-client`,
          pool: "default",
          outcome: "denied",
          passed: true,
          message: `The role of radius-app-mysql-client, which has no AWS connections, was denied listing ${BUCKET_TEXT}, as it should be.`
        }
      ]);
      expect(command(cluster, "app-role").slice(3)).toEqual([
        "probe",
        "run1",
        KEY,
        "objectstorage-abc123",
        "us-east-2",
        APP_ROLE.storage.endpoint,
        APP_ROLE.search.endpoint,
        "us-east-2",
        APP_ROLE.models.model,
        "us-east-2",
        APP_ROLE.models.endpoint,
        "delete"
      ]);
      expect(command(cluster, "deny-all").slice(3)).toEqual([
        "probe",
        "objectstorage-abc123",
        "us-east-2",
        APP_ROLE.storage.endpoint
      ]);
      expect(cluster.deleted).toHaveLength(4);
    });

    it("gives the Jobs the rendered endpoints, whatever their hosts and ports", async () => {
      const cluster = probeCluster();
      const rendered = {
        ...APP_ROLE,
        storage: {
          ...APP_ROLE.storage,
          endpoint: "https://wrong-storage.invalid"
        },
        search: {
          ...APP_ROLE.search,
          endpoint: `${APP_ROLE.search.endpoint}:9200`
        },
        models: { ...APP_ROLE.models, endpoint: "https://wrong-model.invalid" }
      };
      await check(cluster, [DB], IMAGE, rendered);
      const args = command(cluster, "app-role");
      expect(args).toContain("https://wrong-storage.invalid");
      expect(args).toContain(`${APP_ROLE.search.endpoint}:9200`);
      expect(args).toContain("https://wrong-model.invalid");
      expect(command(cluster, "deny-all").at(-1)).toBe(
        "https://wrong-storage.invalid"
      );
    });

    it("keeps the probe's object when asked, and says so", async () => {
      const cluster = probeCluster();
      const { rows } = await check(cluster, [DB], IMAGE, {
        ...APP_ROLE,
        keepObject: true
      });
      expect(rows[2]?.message).toBe(
        `The app role of radius-app-services-client wrote, read, and listed ${KEY} in ${BUCKET_TEXT}, and left it there.`
      );
      expect(command(cluster, "app-role").at(-1)).toBe("keep");
    });

    const OTHERS = ["RADIUS_PROBE search passed", "RADIUS_PROBE models passed"];
    it.each([
      [
        "denied",
        `RADIUS_PROBE s3 denied: put-object ${KEY}: An error occurred (AccessDenied)`,
        `The app role of radius-app-services-client is denied ${BUCKET_TEXT}: put-object ${KEY}: An error occurred (AccessDenied). The containers recipe didn't grant the connection, which is what a Radius edge without the types of radius-project/ai-extensions#1373 does.`
      ],
      [
        "failed",
        `RADIUS_PROBE s3 failed: delete-object ${KEY}: read timeout`,
        `The app role of radius-app-services-client couldn't use ${BUCKET_TEXT}: delete-object ${KEY}: read timeout.`
      ],
      [
        "untested for a missing tool",
        "RADIUS_PROBE s3 untested: the probe image has no aws",
        `The app role probe didn't test ${BUCKET_TEXT}: the probe image has no aws. A probe that never made the call proves nothing about the app role.`
      ],
      [
        "untested without a result line",
        "",
        `The app role probe didn't test ${BUCKET_TEXT}: the probe succeeded without a result for s3: ${OTHERS.join("\n")}. A probe that never made the call proves nothing about the app role.`
      ]
    ])("fails an app role call that is %s", async (_case, line, message) => {
      const cluster = probeCluster();
      cluster.awsLog["app-role"] = [line, ...OTHERS].join("\n");
      expect((await check(cluster, [DB], IMAGE, APP_ROLE)).failures).toEqual([
        message
      ]);
    });

    it.each([
      [
        "allowed",
        "RADIUS_PROBE s3-denied passed",
        `The role of radius-app-mysql-client, which has no AWS connections, listed ${BUCKET_TEXT}, so a container's AWS access doesn't come only from its connections.`
      ],
      [
        "refused another way",
        "RADIUS_PROBE s3-denied failed: list-objects-v2: Unable to locate credentials",
        `The deny-all probe as radius-app-mysql-client got "list-objects-v2: Unable to locate credentials" from ${BUCKET_TEXT} instead of AccessDenied, so it didn't test the deny-all role.`
      ],
      [
        "untested",
        "RADIUS_PROBE s3-denied untested: the probe image has no aws",
        `The deny-all probe as radius-app-mysql-client didn't test ${BUCKET_TEXT}: the probe image has no aws. A probe that never made the call proves nothing about the deny-all role.`
      ]
    ])("fails a deny-all call that is %s", async (_case, line, message) => {
      const cluster = probeCluster();
      cluster.awsLog["deny-all"] = line;
      expect((await check(cluster, [DB], IMAGE, APP_ROLE)).failures).toEqual([
        message
      ]);
    });

    it("fails every app role and deny-all row whose probe can't start, and still deletes the Jobs", async () => {
      const cluster = probeCluster();
      cluster.image = "fails";
      const { rows, failures } = await check(cluster, [DB], IMAGE, APP_ROLE);
      expect(rows.map((row) => row.outcome)).toEqual(
        Array.from({ length: 6 }, () => "cannot-start")
      );
      expect(failures.slice(2)).toEqual([
        `The app role probe for ${BUCKET_TEXT} couldn't start: ErrImagePull: manifest unknown. A probe that never ran proves nothing about the app role.`,
        `The app role probe for ${SEARCH_TEXT} couldn't start: ErrImagePull: manifest unknown. A probe that never ran proves nothing about the app role.`,
        `The app role probe for ${MODEL_TEXT} couldn't start: ErrImagePull: manifest unknown. A probe that never ran proves nothing about the app role.`,
        "The deny-all probe as radius-app-mysql-client couldn't start: ErrImagePull: manifest unknown. A probe that never ran proves nothing about the deny-all role."
      ]);
      expect(cluster.deleted).toHaveLength(4);
    });

    it("gives the AWS probes their longer run time", async () => {
      const cluster = probeCluster();
      cluster.runningReads = Infinity;
      const { failures } = await check(cluster, [DB], IMAGE, APP_ROLE);
      expect(failures[2]).toContain(
        `was still Running after ${(AWS_PROBE_START_TIMEOUT_MS + AWS_IAM_PROBE_RUN_TIMEOUT_MS) / 60_000} minutes`
      );
    });

    it("refuses an app role probe with a bad service account before creating any Job", async () => {
      const cluster = probeCluster();
      await expect(
        check(cluster, [DB], IMAGE, {
          ...APP_ROLE,
          denyAllServiceAccount: "Radius_App"
        })
      ).rejects.toThrow(
        'The deny-all probe needs a Kubernetes service account name; got "Radius_App".'
      );
      expect(cluster.jobs.size).toBe(0);
    });
  });
});

describe("awsProbeJob", () => {
  function awsJob(change: Partial<Parameters<typeof awsProbeJob>[0]> = {}) {
    return awsProbeJob({
      name: awsProbeJobName("run1", "app-role"),
      namespace: NAMESPACE,
      application: APPLICATION,
      environment: ENVIRONMENT,
      probe: "app-role",
      image: AWS_APP_ROLE_PROBE_IMAGE,
      serviceAccount: "radius-app-services-client",
      script: APP_ROLE_PROBE_SCRIPT,
      args: ["run1", KEY],
      ...change
    });
  }

  it("runs as the service account on the default pool, hardened, with a writable /tmp and no instance role", () => {
    const manifest = awsJob();
    expect(manifest.metadata.labels["radius-e2e/probe"]).toBe("app-role");
    expect(manifest.spec).toMatchObject({
      activeDeadlineSeconds:
        (AWS_PROBE_START_TIMEOUT_MS + AWS_IAM_PROBE_RUN_TIMEOUT_MS) / 1000,
      template: {
        spec: {
          serviceAccountName: "radius-app-services-client",
          automountServiceAccountToken: false,
          nodeSelector: { "radius-e2e/pool": "default" },
          tolerations: [],
          volumes: [{ name: "tmp", emptyDir: { sizeLimit: "16Mi" } }],
          containers: [
            {
              image: AWS_APP_ROLE_PROBE_IMAGE,
              command: [
                "/bin/sh",
                "-c",
                APP_ROLE_PROBE_SCRIPT,
                "probe",
                "run1",
                KEY
              ],
              volumeMounts: [{ name: "tmp", mountPath: "/tmp" }],
              securityContext: {
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                runAsNonRoot: true,
                runAsUser: 65534,
                capabilities: { drop: ["ALL"] }
              }
            }
          ]
        }
      }
    });
    expect(podSpec(manifest).containers[0].env).toEqual(
      expect.arrayContaining([
        { name: "HOME", value: "/tmp" },
        { name: "TMPDIR", value: "/tmp" },
        { name: "AWS_EC2_METADATA_DISABLED", value: "true" }
      ])
    );
  });

  it.each([
    [
      "an image pinned by tag",
      { image: "amazon/aws-cli:2.43.7" },
      "pinned by digest"
    ],
    [
      "a service account Kubernetes would reject",
      { serviceAccount: "radius-app-" + "x".repeat(250) },
      "needs a Kubernetes service account name"
    ],
    ["an empty argument", { args: ["run1", " "] }, "argument 2 is empty"]
  ])("refuses %s", (_case, change, message) => {
    expect(() => awsJob(change)).toThrow(message);
  });

  it("names the Jobs and the object after the run", () => {
    expect(awsProbeJobName("Run_1", "deny-all")).toBe(
      "radius-probe-deny-all-run1"
    );
    expect(awsProbeJobName("x".repeat(80), "app-role")).toHaveLength(63);
    expect(probeObjectKey("Run-1")).toBe(KEY);
  });
});

describe("parseAwsCallOutcome", () => {
  it.each([
    ["RADIUS_PROBE s3 passed", "s3", { kind: "passed" }],
    [
      "RADIUS_PROBE s3 denied: An error occurred (AccessDenied)",
      "s3",
      { kind: "denied", detail: "An error occurred (AccessDenied)" }
    ],
    [
      "RADIUS_PROBE models untested: Invalid choice",
      "models",
      { kind: "untested", detail: "Invalid choice" }
    ],
    [
      "RADIUS_PROBE search failed: GET /_cluster/health returned 500",
      "search",
      { kind: "failed", detail: "GET /_cluster/health returned 500" }
    ],
    // Another check's line, even one whose name starts the same, is not it.
    ["RADIUS_PROBE s3-denied passed", "s3", null],
    [
      "RADIUS_PROBE s3 failed: x\nRADIUS_PROBE s3 passed",
      "s3",
      { kind: "passed" }
    ]
  ] satisfies [string, string, AwsCallOutcome | null][])(
    "reads %j for %s",
    (log, name, outcome) => {
      expect(parseAwsCallOutcome(log, name)).toEqual(outcome);
    }
  );
});

// The probe script itself, run by /bin/sh with fake `getent`, `nc`, and
// `date` as the only commands on PATH. Each `date` call is `step` seconds
// after the last, so a test chooses how long each command seems to take. A
// fake can move the clock itself through the file named by $CLOCK.
describe.skipIf(process.platform === "win32")("PROBE_SCRIPT", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });

  interface Tools {
    readonly getent?: string;
    readonly nc?: string;
    readonly date?: false;
    readonly step: number;
  }

  function runProbe(tools: Tools): {
    result: ProbeOutcome | null;
    nc: string;
  } {
    const directory = mkdtempSync(path.join(tmpdir(), "radius-probe-"));
    directories.push(directory);
    const clock = path.join(directory, "clock");
    const tool = (name: string, body: string) => {
      const file = path.join(directory, name);
      writeFileSync(file, `#!/bin/sh\n${body}\n`);
      chmodSync(file, 0o755);
    };
    writeFileSync(clock, "1000");
    if (tools.date !== false)
      tool(
        "date",
        `read now < "$CLOCK"; echo $((now + ${tools.step})) > "$CLOCK"; echo "$now"`
      );
    if (tools.nc !== undefined)
      tool("nc", `echo "$@" > "${directory}/nc-args"\n${tools.nc}`);
    if (tools.getent !== undefined) tool("getent", tools.getent);
    const run = spawnSync(
      "/bin/sh",
      ["-c", PROBE_SCRIPT, "probe", "db.example.internal", "3306", "10"],
      { env: { PATH: directory, CLOCK: clock }, encoding: "utf8" }
    );
    const nc = spawnSync("/bin/sh", ["-c", `cat "${directory}/nc-args"`], {
      encoding: "utf8"
    }).stdout.trim();
    return { result: parseProbeOutcome(run.stdout), nc };
  }

  // Only an IPv4 lookup answers; `getent hosts` may give an IPv6 address
  // first, which the IPv4 cluster can't reach. `getent ahostsv4` prints each
  // address once per socket type, and a name may have several addresses.
  const resolves = [
    '[ "$1" = ahostsv4 ] || exit 2',
    'echo "10.0.1.5        STREAM db.example.internal"',
    'echo "10.0.1.5        DGRAM"',
    'echo "10.0.2.9        STREAM"',
    'echo "10.0.2.9        DGRAM"'
  ].join("\n");

  it("connects to the first address the name resolves to", () => {
    expect(runProbe({ getent: resolves, nc: "exit 0", step: 1 })).toEqual({
      result: { kind: "connected" },
      nc: "-z -w 10 10.0.1.5 3306"
    });
  });

  it("reports a connect that runs out the wait as a timeout", () => {
    expect(
      runProbe({ getent: resolves, nc: "exit 1", step: 10 }).result
    ).toEqual({ kind: "timeout", detail: "timeout after 10s" });
  });

  it("reports a refused connect as a failure, not a timeout", () => {
    expect(
      runProbe({
        getent: resolves,
        nc: 'echo "Connection refused" >&2; exit 1',
        step: 1
      }).result
    ).toEqual({
      kind: "failed",
      detail: "exit 1 after 1s: Connection refused"
    });
  });

  it("leaves a slow lookup out of the connect's time", () => {
    // The lookup takes 30s, more than the 10s wait; only the connect counts.
    expect(
      runProbe({
        getent: `read now < "$CLOCK"; echo $((now + 30)) > "$CLOCK"\n${resolves}`,
        nc: 'echo "Connection refused" >&2; exit 1',
        step: 1
      }).result
    ).toEqual({
      kind: "failed",
      detail: "exit 1 after 1s: Connection refused"
    });
  });

  it("reports a name that doesn't resolve as untested, however long the lookup takes, without connecting", () => {
    // A slow lookup that fails must not read as a TCP timeout.
    expect(runProbe({ getent: "exit 2", nc: "exit 1", step: 30 })).toEqual({
      result: {
        kind: "untested",
        detail: "could not resolve db.example.internal"
      },
      nc: ""
    });
  });

  it.each([
    ["getent", { nc: "exit 0", step: 1 }],
    ["nc", { getent: resolves, step: 1 }],
    ["date", { getent: resolves, nc: "exit 0", date: false, step: 1 }]
  ] as const)(
    "reports an image without %s as untested, without connecting",
    (missing, tools: Tools) => {
      expect(runProbe(tools)).toEqual({
        result: {
          kind: "untested",
          detail: `the probe image has no ${missing}`
        },
        nc: ""
      });
    }
  );
});

// The AWS probe scripts, run by /bin/sh with fake `aws` and `curl` and the
// real `tr`, `cut`, and `cat` as the only commands on PATH. The fake `aws` is
// a tiny S3: put-object stores the object, delete-object removes it, and
// list-objects-v2 lists it. It answers only the regional S3 and Bedrock
// Runtime endpoints and fails a call to any other, as DNS would. A test
// replaces one operation by writing
// `<operation>.sh` to the state directory, which the fake sources first.
describe.skipIf(process.platform === "win32")("the AWS probe scripts", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });

  const FAKE_AWS = [
    'echo "$*" >> "$STATE/aws-calls"',
    "op=; body=; key=; prev=; last=; endpoint=",
    "for arg; do",
    '  case "$prev" in --body) body="$arg" ;; --key) key="$arg" ;; --endpoint-url) endpoint="$arg" ;; esac',
    '  case "$arg" in put-object|get-object|list-objects-v2|delete-object|export-credentials|converse) op="$arg" ;; esac',
    '  prev="$arg"; last="$arg"',
    "done",
    '[ -f "$STATE/$op.sh" ] && . "$STATE/$op.sh"',
    'case "$endpoint" in',
    '  ""|https://s3.us-east-2.amazonaws.com|https://bedrock-runtime.us-east-2.amazonaws.com) ;;',
    '  *) echo "Could not connect to the endpoint URL: $endpoint/" >&2; exit 255 ;;',
    "esac",
    'case "$op" in',
    '  put-object) /bin/cat "$body" > "$STATE/object"; printf "%s" "$key" > "$STATE/object-key"; echo "{}" ;;',
    '  get-object) /bin/cat "$STATE/object" > "$last"; echo "{}" ;;',
    '  list-objects-v2) if [ -f "$STATE/object" ]; then /bin/cat "$STATE/object-key"; echo; else echo None; fi ;;',
    '  delete-object) /bin/rm -f "$STATE/object" ;;',
    "  export-credentials) printf 'AWS_ACCESS_KEY_ID=test-key-id\\nAWS_SECRET_ACCESS_KEY=test/secret+value\\nAWS_SESSION_TOKEN=test-token==\\nAWS_CREDENTIAL_EXPIRATION=2026-12-10T21:00:00+00:00\\n' ;;",
    '  converse) echo \'{"output":{"message":{"content":[{"text":"OK"}]}},"stopReason":"max_tokens"}\' ;;',
    "esac"
  ].join("\n");
  const FAKE_CURL = [
    'echo "$*" >> "$STATE/curl-calls"',
    '/bin/cat >> "$STATE/curl-config"',
    "out=; method=; prev=",
    "for arg; do",
    '  case "$prev" in --output) out="$arg" ;; --request) method="$arg" ;; esac',
    '  prev="$arg"',
    "done",
    "status=200",
    '[ -f "$STATE/curl.sh" ] && . "$STATE/curl.sh"',
    'echo \'{"status":"green"}\' > "$out"',
    'printf "%s" "$status"'
  ].join("\n");

  function runScript(
    script: string,
    args: readonly string[],
    overrides: Readonly<Record<string, string>> = {},
    missing: readonly string[] = []
  ) {
    const directory = mkdtempSync(path.join(tmpdir(), "radius-aws-probe-"));
    directories.push(directory);
    const bin = path.join(directory, "bin");
    const state = path.join(directory, "state");
    const work = path.join(directory, "work");
    for (const folder of [bin, state, work]) spawnSync("/bin/mkdir", [folder]);
    const tool = (name: string, body: string) => {
      if (missing.includes(name)) return;
      const file = path.join(bin, name);
      writeFileSync(file, `#!/bin/sh\n${body}\n`);
      chmodSync(file, 0o755);
    };
    tool("aws", FAKE_AWS);
    tool("curl", FAKE_CURL);
    for (const name of ["tr", "cut", "cat"]) {
      const real = spawnSync("/bin/sh", ["-c", `command -v ${name}`], {
        encoding: "utf8"
      }).stdout.trim();
      tool(name, `exec ${real} "$@"`);
    }
    for (const [name, body] of Object.entries(overrides))
      writeFileSync(path.join(state, `${name}.sh`), `${body}\n`);
    const run = spawnSync("/bin/sh", ["-c", script, "probe", ...args], {
      env: { PATH: bin, STATE: state, TMPDIR: work },
      encoding: "utf8"
    });
    // A file the fakes never wrote, such as a deleted object, reads as empty.
    const read = (name: string) => {
      const file = path.join(state, name);
      return existsSync(file) ? readFileSync(file, "utf8") : "";
    };
    return {
      lines: run.stdout.trim().split("\n"),
      aws: read("aws-calls").trim().split("\n"),
      curl: read("curl-calls").trim().split("\n"),
      config: read("curl-config"),
      objectLeft: read("object") !== ""
    };
  }

  const S3_ENDPOINT = "https://s3.us-east-2.amazonaws.com";
  const SEARCH_ENDPOINT = "https://vpc-search-abc.us-east-2.es.amazonaws.com";
  const MODELS_ENDPOINT = "https://bedrock-runtime.us-east-2.amazonaws.com";
  const appArgs = (
    keep: "keep" | "delete",
    endpoints: {
      s3?: string;
      search?: string;
      models?: string;
    } = {}
  ) => [
    "run1",
    KEY,
    "objectstorage-abc123",
    "us-east-2",
    endpoints.s3 ?? S3_ENDPOINT,
    endpoints.search ?? SEARCH_ENDPOINT,
    "us-east-2",
    "global.amazon.nova-2-lite-v1:0",
    "us-east-2",
    endpoints.models ?? MODELS_ENDPOINT,
    keep
  ];
  const appRole = (
    keep: "keep" | "delete",
    overrides?: Record<string, string>,
    missing?: string[]
  ) => runScript(APP_ROLE_PROBE_SCRIPT, appArgs(keep), overrides, missing);
  const PASSED = ["s3 passed", "search passed", "models passed"].map(
    (line) => `RADIUS_PROBE ${line}`
  );
  const deny = (code: string) => `echo "${code}" >&2; exit 254`;

  it("makes every call with the values it was given, then deletes the object and checks it is gone", () => {
    const result = appRole("delete");
    expect(result.lines).toEqual(PASSED);
    expect(result.objectLeft).toBe(false);
    const s3 = (operation: string) =>
      result.aws.filter((call) => call.includes(` ${operation} `));
    expect(s3("put-object")).toEqual([
      expect.stringContaining(
        `--bucket objectstorage-abc123 --key ${KEY} --body`
      )
    ]);
    expect(s3("delete-object")).toHaveLength(1);
    expect(s3("list-objects-v2")).toHaveLength(2);
    // Every S3 call goes to the endpoint the connection renders.
    for (const call of result.aws.filter((item) => item.includes("s3api")))
      expect(call).toContain(`--endpoint-url ${S3_ENDPOINT}`);
    expect(result.aws).toContain(
      `--cli-connect-timeout 5 --cli-read-timeout 15 bedrock-runtime converse --model-id global.amazon.nova-2-lite-v1:0 --messages [{"role":"user","content":[{"text":"Reply with OK."}]}] --inference-config maxTokens=8 --region us-east-2 --endpoint-url ${MODELS_ENDPOINT}`
    );
    // curl signs for OpenSearch in the domain's region, and reads the
    // credentials from stdin rather than its arguments.
    expect(result.curl).toEqual([
      expect.stringMatching(
        /--aws-sigv4 aws:amz:us-east-2:es --request GET .* https:\/\/vpc-search-abc\.us-east-2\.es\.amazonaws\.com\/_cluster\/health$/
      ),
      expect.stringMatching(
        /--request PUT .*--data-binary \{"run":"run1"\} .* https:\/\/vpc-search-abc\.us-east-2\.es\.amazonaws\.com\/cloud-e2e-probe\/_doc\/1$/
      )
    ]);
    expect(result.curl.join(" ")).not.toContain("test/secret+value");
    expect(result.config).toContain('user = "test-key-id:test/secret+value"');
    expect(result.config).toContain(
      'header = "x-amz-security-token: test-token=="'
    );
  });

  it("leaves the object in the bucket when asked to keep it", () => {
    const result = appRole("keep");
    expect(result.lines).toEqual(PASSED);
    expect(result.objectLeft).toBe(true);
    expect(result.aws.join("\n")).not.toContain("delete-object");
  });

  it.each([
    [
      "a denied put-object",
      {
        "put-object": deny(
          "An error occurred (AccessDenied) when calling the PutObject operation"
        )
      },
      `s3 denied: put-object ${KEY}: An error occurred (AccessDenied) when calling the PutObject operation`
    ],
    [
      "other bytes from get-object",
      { "get-object": 'echo other > "$last"; echo "{}"; exit 0' },
      `s3 failed: get-object ${KEY} returned other bytes than put-object wrote`
    ],
    [
      "a get-object missing the final newline",
      {
        "get-object":
          'printf "%s" "$(/bin/cat "$STATE/object")" > "$last"; echo "{}"; exit 0'
      },
      `s3 failed: get-object ${KEY} returned other bytes than put-object wrote`
    ],
    [
      "a get-object with an extra newline at the end",
      {
        "get-object":
          '{ /bin/cat "$STATE/object"; echo; } > "$last"; echo "{}"; exit 0'
      },
      `s3 failed: get-object ${KEY} returned other bytes than put-object wrote`
    ],
    [
      "a listing without the object",
      { "list-objects-v2": "echo None; exit 0" },
      `s3 failed: list-objects-v2 did not return ${KEY}: None`
    ],
    [
      "a failed delete-object",
      { "delete-object": deny("Read timeout on endpoint URL") },
      `s3 failed: delete-object ${KEY}: Read timeout on endpoint URL`
    ],
    [
      "a delete-object that leaves the object listed",
      { "delete-object": "exit 0" },
      `s3 failed: list-objects-v2 still returned ${KEY} after delete-object`
    ]
  ])("fails S3 on %s", (_case, overrides, line) => {
    expect(appRole("delete", overrides).lines).toEqual([
      `RADIUS_PROBE ${line}`,
      ...PASSED.slice(1)
    ]);
  });

  it.each([
    [
      "an AWS CLI without export-credentials",
      {
        "export-credentials": deny(
          "aws: error: argument operation: Invalid choice"
        )
      },
      "search untested: export-credentials: aws: error: argument operation: Invalid choice"
    ],
    [
      "no session token",
      {
        "export-credentials":
          "printf 'AWS_ACCESS_KEY_ID=a\\nAWS_SECRET_ACCESS_KEY=b\\n'; exit 0"
      },
      "search failed: export-credentials gave no temporary credentials"
    ],
    [
      "a curl without --aws-sigv4",
      { curl: 'echo "curl: option --aws-sigv4: is unknown" >&2; exit 2' },
      "search untested: curl can't sign the request: curl: option --aws-sigv4: is unknown"
    ],
    [
      "a 403",
      {
        curl: 'status=403; echo \'{"Message":"User: arn:aws:sts::1:assumed-role/r/s is not authorized to perform: es:ESHttpGet"}\' > "$out"; printf "%s" "$status"; exit 0'
      },
      'search denied: GET /_cluster/health returned 403: {"Message":"User: arn:aws:sts::1:assumed-role/r/s is not authorized to perform: es:ESHttpGet"}'
    ],
    [
      "a 403 for a bad token, which isn't a refusal of the role",
      {
        curl: 'status=403; echo \'{"message":"The security token included in the request is invalid."}\' > "$out"; printf "%s" "$status"; exit 0'
      },
      'search failed: GET /_cluster/health returned 403 without refusing the role: {"message":"The security token included in the request is invalid."}'
    ],
    [
      "a failed write",
      {
        curl: '[ "$method" = PUT ] && { echo oops > "$out"; printf 500; exit 0; }'
      },
      "search failed: PUT /cloud-e2e-probe/_doc/1 returned 500: oops"
    ],
    [
      "a curl that times out",
      { curl: 'echo "curl: (28) Operation timed out" >&2; exit 28' },
      "search failed: GET /_cluster/health: curl exit 28: curl: (28) Operation timed out"
    ]
  ])("reports OpenSearch with %s", (_case, overrides, line) => {
    expect(appRole("delete", overrides).lines).toEqual([
      PASSED[0],
      `RADIUS_PROBE ${line}`,
      PASSED[2]
    ]);
  });

  it.each([
    [
      "denied",
      {
        converse: deny(
          "An error occurred (AccessDeniedException) when calling the Converse operation"
        )
      },
      "models denied: converse: An error occurred (AccessDeniedException) when calling the Converse operation"
    ],
    [
      "answered without a stopReason",
      { converse: "echo '{}'; exit 0" },
      "models failed: converse gave no stopReason: {}"
    ],
    [
      "missing from the AWS CLI",
      { converse: deny("aws: error: argument command: Invalid choice") },
      "models untested: converse: aws: error: argument command: Invalid choice"
    ]
  ])("reports a Bedrock call that is %s", (_case, overrides, line) => {
    expect(appRole("delete", overrides).lines).toEqual([
      ...PASSED.slice(0, 2),
      `RADIUS_PROBE ${line}`
    ]);
  });

  it("reports every check as untested without the AWS CLI, and only OpenSearch without curl", () => {
    expect(appRole("delete", {}, ["aws"]).lines).toEqual(
      ["s3", "search", "models"].map(
        (check) => `RADIUS_PROBE ${check} untested: the probe image has no aws`
      )
    );
    expect(appRole("delete", {}, ["curl"]).lines).toEqual([
      PASSED[0],
      "RADIUS_PROBE search untested: the probe image has no curl",
      PASSED[2]
    ]);
  });

  const CREDENTIALS_ERROR =
    "Error when retrieving credentials from container-role: Error retrieving metadata: Received non 200 response 403 from container metadata: AccessDeniedException: Not authorized to assume the role";

  it("calls the endpoints the connections render, so a wrong host fails its check", () => {
    const result = runScript(
      APP_ROLE_PROBE_SCRIPT,
      appArgs("delete", {
        s3: "https://wrong-storage.invalid",
        models: "https://wrong-model.invalid"
      })
    );
    expect(result.lines).toEqual([
      `RADIUS_PROBE s3 failed: put-object ${KEY}: Could not connect to the endpoint URL: https://wrong-storage.invalid/`,
      PASSED[1],
      "RADIUS_PROBE models failed: converse: Could not connect to the endpoint URL: https://wrong-model.invalid/"
    ]);
  });

  it("signs the OpenSearch requests for the rendered endpoint, port included", () => {
    const result = runScript(
      APP_ROLE_PROBE_SCRIPT,
      appArgs("delete", { search: `${SEARCH_ENDPOINT}:9200` })
    );
    expect(result.lines).toEqual(PASSED);
    expect(result.curl).toEqual([
      expect.stringMatching(
        / https:\/\/vpc-search-abc\.us-east-2\.es\.amazonaws\.com:9200\/_cluster\/health$/
      ),
      expect.stringMatching(
        / https:\/\/vpc-search-abc\.us-east-2\.es\.amazonaws\.com:9200\/cloud-e2e-probe\/_doc\/1$/
      )
    ]);
  });

  it.each([
    [
      "the role's credentials, whose error names AccessDenied",
      deny(CREDENTIALS_ERROR),
      `s3-denied failed: the probe got no working credentials: list-objects-v2: ${CREDENTIALS_ERROR}`
    ],
    [
      "an AccessDenied from another operation than ListObjectsV2",
      deny(
        "An error occurred (AccessDenied) when calling the AssumeRoleWithWebIdentity operation: Not authorized"
      ),
      "s3-denied failed: list-objects-v2: An error occurred (AccessDenied) when calling the AssumeRoleWithWebIdentity operation: Not authorized"
    ],
    [
      "an expired token, which S3 answers but doesn't refuse the role for",
      deny(
        "An error occurred (ExpiredToken) when calling the ListObjectsV2 operation: The provided token has expired."
      ),
      "s3-denied failed: the probe got no working credentials: list-objects-v2: An error occurred (ExpiredToken) when calling the ListObjectsV2 operation: The provided token has expired."
    ],
    [
      "a wrong endpoint",
      "",
      "s3-denied failed: list-objects-v2: Could not connect to the endpoint URL: https://wrong-storage.invalid/"
    ]
  ])(
    "fails the deny-all list on %s, which S3 never refused",
    (_case, listObjects, line) => {
      const endpoint =
        listObjects === "" ? "https://wrong-storage.invalid" : S3_ENDPOINT;
      expect(
        runScript(
          DENY_ALL_PROBE_SCRIPT,
          ["objectstorage-abc123", "us-east-2", endpoint],
          listObjects === "" ? {} : { "list-objects-v2": listObjects }
        ).lines
      ).toEqual([`RADIUS_PROBE ${line}`]);
    }
  );

  it.each([
    [
      "S3",
      { "put-object": deny(CREDENTIALS_ERROR) },
      0,
      `s3 failed: the probe got no working credentials: put-object ${KEY}: ${CREDENTIALS_ERROR}`
    ],
    [
      "OpenSearch",
      { "export-credentials": deny(CREDENTIALS_ERROR) },
      1,
      `search failed: the probe got no working credentials: export-credentials: ${CREDENTIALS_ERROR}`
    ],
    [
      "Bedrock",
      { converse: deny(CREDENTIALS_ERROR) },
      2,
      `models failed: the probe got no working credentials: converse: ${CREDENTIALS_ERROR}`
    ]
  ] as const)(
    "reports a credentials failure in the %s check as failed, not denied",
    (_case, overrides, index, line) => {
      const lines = [...PASSED];
      lines[index] = `RADIUS_PROBE ${line}`;
      expect(appRole("delete", overrides).lines).toEqual(lines);
    }
  );

  it("reports the deny-all list as denied, or as passed when the role may list", () => {
    const denied = runScript(
      DENY_ALL_PROBE_SCRIPT,
      ["objectstorage-abc123", "us-east-2", S3_ENDPOINT],
      {
        "list-objects-v2": deny(
          "An error occurred (AccessDenied) when calling the ListObjectsV2 operation"
        )
      }
    );
    expect(denied.lines).toEqual([
      "RADIUS_PROBE s3-denied denied: list-objects-v2: An error occurred (AccessDenied) when calling the ListObjectsV2 operation"
    ]);
    expect(denied.aws).toEqual([
      `--cli-connect-timeout 5 --cli-read-timeout 15 s3api list-objects-v2 --bucket objectstorage-abc123 --max-items 1 --region us-east-2 --endpoint-url ${S3_ENDPOINT}`
    ]);
    expect(
      runScript(DENY_ALL_PROBE_SCRIPT, [
        "objectstorage-abc123",
        "us-east-2",
        S3_ENDPOINT
      ]).lines
    ).toEqual(["RADIUS_PROBE s3-denied passed"]);
  });
});
