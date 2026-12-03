// Runs the shared cluster sweep of cloud-e2e-cleanup.yml as written, against
// a FakeKubernetes behind a fake `kubectl`. The sweep's success is what lets
// identity and GitHub recovery run, so each case checks when it may pass.
// It runs in the scheduled reliability run on every platform.

import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FakeKubernetes } from "../support/aws/fake-kubernetes.js";
import {
  CLUSTER,
  FIXTURE_APP,
  FIXTURE_NAMESPACE,
  NEWER_ENVIRONMENT,
  STALE_ENVIRONMENT,
  addNewerEnvironment,
  addStaleWorkloads,
  clusterWithFixtureNamespace,
  fixtureEnvironmentPages,
  hoursAgo,
  purgeAzureStep,
  radiusLabels,
  runScript,
  shellPrelude,
  startRadiusBackgroundDelete
} from "../support/azure-cleanup-cluster.js";
import { FakeKubectl, startFakeKubectl } from "../support/fake-kubectl.js";

const REPOSITORY = "owner/fixture";
const ENVIRONMENTS_CALL = `api --paginate --slurp repos/${REPOSITORY}/environments?per_page=100`;

interface SweepOptions {
  configure?: (kubectl: FakeKubectl) => void;
  // What the GitHub environment list prints, or "fail" when it fails.
  environments?: string;
  // How far each sleep moves the waits' clock. More than asked for stands in
  // for slow reads, so a wait that is bound to fail ends sooner.
  secondsPerSleep?: string;
}

async function runSweep(kube: FakeKubernetes, options: SweepOptions = {}) {
  const { run, jobEnv } = await purgeAzureStep("cluster-workload-cleanup");
  const kubectl = new FakeKubectl(kube, CLUSTER);
  options.configure?.(kubectl);
  const command = await startFakeKubectl(kubectl);
  const directory = await mkdtemp(path.join(tmpdir(), "cluster-sweep-"));
  const environments = options.environments ?? fixtureEnvironmentPages();
  const stubs = [
    shellPrelude(6),
    command.shellFunction,
    'az() { [[ "$1 $2" == "aks get-credentials" ]] || return 99; }',
    environments === "fail" ?
      `gh() { echo "gh: Bad credentials (HTTP 401)" >&2; return 1; }`
    : `gh() { [[ "$*" == "${ENVIRONMENTS_CALL}" ]] || return 99; echo '${environments}'; }`,
    // The waits read SECONDS, so a sleep moves it on instead of waiting.
    `sleep() { SECONDS=$((SECONDS + ${options.secondsPerSleep ?? "$1"})); }`
  ].join("\n");
  try {
    const result = await runScript(`${stubs}\n${run}`, {
      PATH: process.env.PATH,
      RUNNER_TEMP: directory,
      GITHUB_STEP_SUMMARY: path.join(directory, "summary.md"),
      CLEANUP_CUTOFF: hoursAgo(6),
      ENVIRONMENT_PREFIX: "radtest-",
      RADIUS_CLEANUP_KINDS: jobEnv.RADIUS_CLEANUP_KINDS,
      FIXTURE_APPLICATION: FIXTURE_APP,
      FIXTURE_REPOSITORY: REPOSITORY,
      GH_TOKEN: "app-token",
      RADIUS_ENVIRONMENT_NAMESPACE: FIXTURE_NAMESPACE,
      AKS_CLUSTER_NAME: CLUSTER,
      RESOURCE_GROUP: "shared-group",
      SUBSCRIPTION_ID: "subscription"
    });
    const deletes = kubectl.calls.filter(
      (args) => args[0] === "delete" && args[1] !== "namespace"
    );
    return { ...result, deletes };
  } finally {
    await command.close();
    await rm(directory, { recursive: true, force: true });
  }
}

function cluster(): FakeKubernetes {
  const kube = new FakeKubernetes();
  clusterWithFixtureNamespace(kube);
  return kube;
}

function present(kube: FakeKubernetes, name: string): boolean {
  return kube.objects(CLUSTER).some((item) => item.name === name);
}

// A Pod made an hour ago whose ReplicaSet and Deployment Radius's background
// delete has removed, before the garbage collector has started on the Pod.
function addOrphanedRecentPod(kube: FakeKubernetes, environment: string): void {
  kube.addWorkload(CLUSTER, {
    kind: "Pod",
    name: "web-7d9-c",
    namespace: "default",
    labels: radiusLabels(environment),
    creationTimestamp: hoursAgo(1),
    owner: { kind: "ReplicaSet", name: "web-7d9" }
  });
}

// The step runs on ubuntu-24.04, whose bash is 5, and uses bash 4 features
// such as `${kind,,}`. macOS runners ship bash 3.2.57, per
// https://github.com/actions/runner-images/blob/main/images/macos/macos-26-arm64-Readme.md
// so the suite runs only where `bash` is 4 or later.
const BASH_MAJOR = Number(
  spawnSync("bash", ["-c", "echo ${BASH_VERSINFO[0]}"], {
    encoding: "utf8"
  }).stdout.trim()
);

describe.skipIf(!(BASH_MAJOR >= 4))(
  "cloud-e2e-cleanup.yml shared cluster sweep",
  () => {
    it("waits for the Pods of a deleted Deployment and keeps a newer environment's", async () => {
      const kube = cluster();
      addStaleWorkloads(kube, { deployment: true });
      startRadiusBackgroundDelete(kube);
      addNewerEnvironment(kube);
      for (const [name, labels] of [
        ["other-app", radiusLabels(STALE_ENVIRONMENT, "other")],
        ["unlabelled", {}]
      ] as const)
        kube.addWorkload(CLUSTER, {
          kind: "Pod",
          name,
          namespace: "default",
          labels,
          creationTimestamp: hoursAgo(30)
        });

      const result = await runSweep(kube);

      expect(result.stderr).not.toMatch(/error|unbound/i);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("still present: Pod default/web-7d9-a");
      expect(result.stdout).not.toContain(NEWER_ENVIRONMENT);
      expect(result.deletes.map((args) => args[1])).toEqual([
        "replicaset/web-7d9",
        "pod/web-7d9-a",
        "pod/web-7d9-b"
      ]);
      for (const args of result.deletes)
        expect(args).toEqual(
          expect.arrayContaining(["--cascade=foreground", "--wait=false"])
        );
      expect(kube.snapshot()).toEqual([
        "aks Deployment default/web",
        "aks Pod default/other-app",
        "aks Pod default/unlabelled",
        "aks Pod default/web-5c4-a",
        "aks ReplicaSet default/web-5c4",
        "aks ServiceAccount default/default"
      ]);
      expect(kube.namespaceExists(CLUSTER, "default")).toBe(true);
      expect(kube.namespaceExists(CLUSTER, FIXTURE_NAMESPACE)).toBe(false);
    });

    it("deletes a Deployment the Radius delete left before its ReplicaSet and Pods", async () => {
      const kube = cluster();
      addStaleWorkloads(kube, { deployment: true });

      // Owners still go first when the list comes back in another order.
      const result = await runSweep(kube, {
        configure: (kubectl) => {
          kubectl.reverseLists = true;
        }
      });

      expect(result.stderr).not.toMatch(/error|unbound/i);
      expect(result.status).toBe(0);
      // In the foreground it stays listed until its Pods are gone.
      expect(result.stdout).toContain("still present: Deployment default/web");
      expect(result.deletes.map((args) => args[1])).toEqual([
        "deployment/web",
        "replicaset/web-7d9",
        "pod/web-7d9-b",
        "pod/web-7d9-a"
      ]);
      expect(kube.snapshot()).toEqual(["aks ServiceAccount default/default"]);
    });

    // The Pod is too recent to delete, and nothing has marked it for deletion
    // yet, but its environment isn't a current one, so the later steps can
    // remove its state: an expired environment's by name, and a deleted one's
    // packages, records, and identity by their own age.
    it.each([
      {
        case: "an expired environment, and passes once the garbage collector takes it",
        environment: STALE_ENVIRONMENT,
        collectAtList: 3,
        status: 0
      },
      {
        case: "an expired environment, and fails while it stays",
        environment: STALE_ENVIRONMENT,
        collectAtList: undefined,
        status: 1
      },
      {
        case: "an environment gone from GitHub, and passes once the garbage collector takes it",
        environment: "radtest-gone",
        collectAtList: 3,
        status: 0
      },
      {
        case: "an environment gone from GitHub, and fails while it stays",
        environment: "radtest-gone",
        collectAtList: undefined,
        status: 1
      }
    ])(
      "waits, deleting nothing, for a recent Pod of $case",
      async ({ environment, collectAtList, status }) => {
        const kube = cluster();
        addOrphanedRecentPod(kube, environment);

        let lists = 0;
        const result = await runSweep(kube, {
          configure: (kubectl) => {
            kubectl.beforeCall = (args) => {
              if (args[0] !== "get" || args[1] === "namespace") return;
              lists += 1;
              if (lists === collectAtList)
                kube.delete(CLUSTER, "Pod", "web-7d9-c", "default");
            };
          },
          secondsPerSleep: status === 0 ? "$1" : "60"
        });

        expect(result.stderr).not.toMatch(/unbound/i);
        expect(result.status).toBe(status);
        expect(result.deletes).toEqual([]);
        expect(result.stdout).toContain("still present: Pod default/web-7d9-c");
        expect(present(kube, "web-7d9-c")).toBe(status === 1);
      }
    );

    // The same Pod in an environment recovery keeps doesn't hold it up.
    it("doesn't wait for a recent Pod of a newer environment", async () => {
      const kube = cluster();
      addOrphanedRecentPod(kube, NEWER_ENVIRONMENT);

      const result = await runSweep(kube);

      expect(result.stderr).not.toMatch(/error|unbound/i);
      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain("still present");
      expect(present(kube, "web-7d9-c")).toBe(true);
    });

    it.each([
      {
        case: "Pods that never finish terminating",
        lagReads: 1000,
        failure: undefined,
        message: "verify leaked Radius workloads are gone"
      },
      {
        case: "a read that keeps failing",
        lagReads: 8,
        failure:
          "Unable to connect to the server: net/http: TLS handshake timeout",
        message: "verify leaked Radius workloads are gone"
      },
      {
        case: "a read the cluster refuses",
        lagReads: 8,
        failure:
          'Error from server (Forbidden): pods is forbidden: User "cleanup" cannot list resource "pods"',
        message: "Could not verify that every leaked Radius workload is gone"
      }
    ])(
      "fails, so recovery waits, on $case",
      async ({ lagReads, failure, message }) => {
        const kube = cluster();
        addStaleWorkloads(kube, { deployment: true });
        startRadiusBackgroundDelete(kube, lagReads);

        let lists = 0;
        const result = await runSweep(kube, {
          configure: (kubectl) => {
            if (failure)
              kubectl.failures.push({
                // The first list, which picks what to delete, works.
                matches: (args) =>
                  args[0] === "get" && args[1] !== "namespace" && ++lists > 1,
                stderr: failure,
                times: Number.POSITIVE_INFINITY
              });
          },
          secondsPerSleep: "60"
        });

        expect(result.status).toBe(1);
        expect(`${result.stdout}${result.stderr}`).toContain(message);
        expect(present(kube, "web-7d9-a")).toBe(true);
      }
    );

    // Its deletes still run: they don't depend on GitHub.
    it("fails, so recovery waits, when it can't list the environments", async () => {
      const kube = cluster();
      addStaleWorkloads(kube, { deployment: true });

      const result = await runSweep(kube, { environments: "fail" });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `list environments in ${REPOSITORY}, so recovery cannot tell which workloads it may leave`
      );
      expect(result.deletes.map((args) => args[1])).toContain("deployment/web");
      expect(kube.snapshot()).toEqual(["aks ServiceAccount default/default"]);
    });
  }
);
