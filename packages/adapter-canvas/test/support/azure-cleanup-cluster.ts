// The shared AKS cluster as the Azure steps of cloud-e2e-cleanup.yml see it,
// and a way to run those steps' scripts as written against it. Radius renders
// the fixture's app into the shared `default` namespace, and reserves
// `default-cloud-e2e`, which cleanup deletes, for nothing.
//
// The scripts run in bash with `kubectl` served from a FakeKubernetes and
// `date` answering from this process's clock, so they need neither GNU date
// nor a cluster, and run the same on Linux, macOS, and Git Bash.

import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import type { FakeKubernetes } from "./aws/fake-kubernetes.js";
import { requireStepBash } from "./bash.js";

export const REPOSITORY_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../.."
);
export const CLUSTER = "aks";
export const FIXTURE_APP = "cloud-e2e";
export const FIXTURE_NAMESPACE = "default-cloud-e2e";
export const STALE_ENVIRONMENT = "radtest-old";
export const NEWER_ENVIRONMENT = "radtest-new";

interface Step {
  readonly id?: string;
  readonly run?: string;
}

interface Job {
  readonly env?: Record<string, string>;
  readonly steps?: readonly Step[];
}

/** A `purge-azure` step by id, and the job's env. */
export async function purgeAzureStep(
  id: string
): Promise<{ run: string; jobEnv: Record<string, string> }> {
  const workflow = parse(
    await readFile(
      path.join(REPOSITORY_ROOT, ".github/workflows/cloud-e2e-cleanup.yml"),
      "utf8"
    )
  ) as { jobs: Record<string, Job> };
  const job = workflow.jobs["purge-azure"];
  const run = job?.steps?.find((step) => step.id === id)?.run;
  if (!run) throw new Error(`purge-azure has no step ${id} with a script.`);
  return { run, jobEnv: job?.env ?? {} };
}

export function iso(milliseconds: number): string {
  return new Date(milliseconds).toISOString().replace(/\.\d+Z$/, "Z");
}

export function hoursAgo(hours: number): string {
  return iso(Date.now() - hours * 3600 * 1000);
}

/**
 * Bash functions every script gets: `date` for the forms the steps use,
 * answered from this process's clock, and, on Windows, a `jq` that writes no
 * carriage returns, as the other workflow tests do.
 */
export function shellPrelude(maxAgeHours: number): string {
  const format = "+%Y-%m-%dT%H:%M:%SZ";
  return [
    "date() {",
    '  case "$*" in',
    `    "-u -d ${maxAgeHours} hours ago ${format}") echo "${hoursAgo(maxAgeHours)}" ;;`,
    `    "-u -d 1 day ${format}") echo "${hoursAgo(-24)}" ;;`,
    `    "-u -d 36 days ago ${format}") echo "${hoursAgo(36 * 24)}" ;;`,
    '    *) echo "date stub: unexpected date $*" >&2; return 99 ;;',
    "  esac",
    "}",
    process.platform === "win32" ? 'jq() { command jq --binary "$@"; }' : ""
  ].join("\n");
}

/** Runs a script in bash without blocking this process. */
export async function runScript(
  input: string,
  env: NodeJS.ProcessEnv
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  requireStepBash();
  const child = spawn("bash", ["--noprofile", "--norc", "-s"], {
    cwd: REPOSITORY_ROOT,
    env
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdin.end(input);
  const status = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  return { status, stdout, stderr };
}

export function radiusLabels(
  environment: string,
  application = FIXTURE_APP
): Record<string, string> {
  return {
    "radapp.io/environment": environment,
    "radapp.io/application": application,
    "radapp.io/resource": "web"
  };
}

// Kubernetes gives every namespace a `default` ServiceAccount, with no labels.
export function addDefaultServiceAccount(
  kube: FakeKubernetes,
  namespace: string
): void {
  kube.addWorkload(CLUSTER, {
    kind: "ServiceAccount",
    name: "default",
    namespace,
    labels: {},
    creationTimestamp: hoursAgo(24 * 30)
  });
}

/** A cluster with both namespaces, each with its `default` ServiceAccount. */
export function clusterWithFixtureNamespace(kube: FakeKubernetes): void {
  kube.addCluster(CLUSTER);
  for (const namespace of ["default", FIXTURE_NAMESPACE])
    addDefaultServiceAccount(kube, namespace);
}

// A stale environment's app: a Deployment, its ReplicaSet, and two Pods.
export function addStaleWorkloads(
  kube: FakeKubernetes,
  options: { deployment: boolean }
): void {
  const add = (
    kind: string,
    name: string,
    owner?: { kind: string; name: string }
  ) =>
    kube.addWorkload(CLUSTER, {
      kind,
      name,
      namespace: "default",
      labels: radiusLabels(STALE_ENVIRONMENT),
      creationTimestamp: hoursAgo(30),
      ...(owner ? { owner } : {})
    });
  if (options.deployment) add("Deployment", "web");
  add("ReplicaSet", "web-7d9", { kind: "Deployment", name: "web" });
  add("Pod", "web-7d9-a", { kind: "ReplicaSet", name: "web-7d9" });
  add("Pod", "web-7d9-b", { kind: "ReplicaSet", name: "web-7d9" });
}

// What Radius's own delete leaves: it deletes in the background, so the
// Deployment is gone while its ReplicaSet and Pods are still terminating.
export function startRadiusBackgroundDelete(
  kube: FakeKubernetes,
  dependentLagReads = 8
): void {
  kube.dependentLagReads = dependentLagReads;
  kube.delete(CLUSTER, "Deployment", "web", "default", "background");
  while (
    kube
      .objects(CLUSTER)
      .some((item) => item.kind === "Deployment" && item.name === "web")
  )
    kube.list(CLUSTER, ["deployments"], "radapp.io/environment");
}

// A newer environment's app, in the same shared namespace.
export function addNewerEnvironment(kube: FakeKubernetes): void {
  const add = (
    kind: string,
    name: string,
    owner?: { kind: string; name: string }
  ) =>
    kube.addWorkload(CLUSTER, {
      kind,
      name,
      namespace: "default",
      labels: radiusLabels(NEWER_ENVIRONMENT),
      creationTimestamp: hoursAgo(1),
      ...(owner ? { owner } : {})
    });
  add("Deployment", "web");
  add("ReplicaSet", "web-5c4", { kind: "Deployment", name: "web" });
  add("Pod", "web-5c4-a", { kind: "ReplicaSet", name: "web-5c4" });
}

/**
 * What `gh api --paginate --slurp repos/<repo>/environments?per_page=100`
 * prints: the stale environment, created 30 hours ago, and the newer one,
 * an hour ago.
 */
export function fixtureEnvironmentPages(): string {
  return JSON.stringify([
    {
      environments: [
        { name: STALE_ENVIRONMENT, created_at: hoursAgo(30) },
        { name: NEWER_ENVIRONMENT, created_at: hoursAgo(1) }
      ]
    }
  ]);
}
