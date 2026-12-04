import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { FakeKubernetes } from "./aws/fake-kubernetes.js";
import { FakeKubectl, startFakeKubectl } from "./fake-kubectl.js";

const CLUSTER = "aks";
const CREATED = "2026-01-01T00:00:00Z";
const LIST = [
  "--all-namespaces",
  "--selector",
  "radapp.io/environment",
  "--request-timeout=30s",
  "--output",
  "json"
];

function cluster(): { kube: FakeKubernetes; kubectl: FakeKubectl } {
  const kube = new FakeKubernetes();
  kube.addCluster(CLUSTER);
  const labels = { "radapp.io/environment": "radtest-a" };
  const add = (
    kind: string,
    name: string,
    owner?: { kind: string; name: string },
    itemLabels: Record<string, string> = labels
  ) =>
    kube.addWorkload(CLUSTER, {
      kind,
      name,
      namespace: "default",
      labels: itemLabels,
      creationTimestamp: CREATED,
      ...(owner ? { owner } : {})
    });
  add("Pod", "web-1-a", { kind: "ReplicaSet", name: "web-1" });
  add("ReplicaSet", "web-1", { kind: "Deployment", name: "web" });
  add("Deployment", "web");
  add("ServiceAccount", "default", undefined, {});
  return { kube, kubectl: new FakeKubectl(kube, CLUSTER) };
}

function listed(kubectl: FakeKubectl, kinds: string): string[] {
  const result = kubectl.run(["get", kinds, ...LIST]);
  expect(result.code).toBe(0);
  const parsed = JSON.parse(result.stdout) as {
    items: { kind: string; metadata: { name: string } }[];
  };
  return parsed.items.map((item) => `${item.kind}/${item.metadata.name}`);
}

describe("FakeKubectl", () => {
  it("lists only the kinds asked for, in that order, and only labelled objects", () => {
    const { kubectl } = cluster();

    expect(listed(kubectl, "deployments,replicasets,pods")).toEqual([
      "Deployment/web",
      "ReplicaSet/web-1",
      "Pod/web-1-a"
    ]);
    expect(listed(kubectl, "pods")).toEqual(["Pod/web-1-a"]);
    expect(listed(kubectl, "serviceaccounts")).toEqual([]);
  });

  it("can list several kinds in reverse", () => {
    const { kubectl } = cluster();
    kubectl.reverseLists = true;

    expect(listed(kubectl, "deployments,replicasets,pods")).toEqual([
      "Pod/web-1-a",
      "ReplicaSet/web-1",
      "Deployment/web"
    ]);
  });

  it("answers a kind the server doesn't serve as kubectl does", () => {
    const { kubectl } = cluster();

    expect(kubectl.run(["get", "widgets", ...LIST])).toEqual({
      code: 1,
      stdout: "",
      stderr: 'error: the server doesn\'t have a resource type "widgets"\n'
    });
  });

  it.each([
    [
      "another selector",
      [
        "get",
        "pods",
        "--all-namespaces",
        "--selector",
        "app=web",
        "--output",
        "json"
      ]
    ],
    [
      "one namespace",
      ["get", "pods", "--selector", "radapp.io/environment", "--output", "json"]
    ],
    [
      "another output",
      [
        "get",
        "pods",
        "--all-namespaces",
        "--selector",
        "radapp.io/environment",
        "--output",
        "yaml"
      ]
    ],
    ["an unknown flag", ["get", "pods", "--watch"]],
    ["a flag with no value", ["get", "pods", "--selector"]],
    [
      "an orphaning delete",
      ["delete", "pod/web-1-a", "--namespace", "default", "--cascade=orphan"]
    ],
    ["a delete with no namespace", ["delete", "pod/web-1-a"]],
    [
      "a flag the command doesn't take",
      ["delete", "pod/web-1-a", "--namespace", "default", "--all-namespaces"]
    ],
    ["another verb", ["apply", "-f", "app.yaml"]]
  ])("refuses %s", (_case, args) => {
    const { kubectl } = cluster();

    expect(() => kubectl.run(args)).toThrow(/fake kubectl/);
  });

  it("reads a namespace by name", () => {
    const { kube, kubectl } = cluster();
    kube.addNamespace(CLUSTER, "default-cloud-e2e");
    const read = (name: string, ...flags: string[]) =>
      kubectl.run([
        "get",
        "namespace",
        name,
        ...flags,
        "--request-timeout=30s",
        "--output",
        "name"
      ]);

    expect(read("default-cloud-e2e", "--ignore-not-found").stdout).toBe(
      "namespace/default-cloud-e2e\n"
    );
    expect(read("missing", "--ignore-not-found")).toEqual({
      code: 0,
      stdout: "",
      stderr: ""
    });
    expect(read("missing")).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('namespaces "missing" not found')
    });
    expect(() =>
      kubectl.run(["get", "namespace", "default", "--output", "json"])
    ).toThrow(/--output name/);
  });

  it("deletes in the background and waits by default, leaving the dependents", () => {
    const { kube, kubectl } = cluster();

    expect(
      kubectl.run(["delete", "deployment/web", "--namespace", "default"])
    ).toEqual({ code: 0, stdout: 'deployment "web" deleted\n', stderr: "" });
    expect(
      kube.objects(CLUSTER).map((item) => `${item.kind}/${item.name}`)
    ).toEqual(["Pod/web-1-a", "ReplicaSet/web-1", "ServiceAccount/default"]);
  });

  it("keeps a foreground delete's owner listed until its dependents are gone", () => {
    const { kubectl } = cluster();

    expect(
      kubectl.run([
        "delete",
        "deployment/web",
        "--namespace",
        "default",
        "--ignore-not-found",
        "--cascade=foreground",
        "--wait=false",
        "--request-timeout=60s"
      ]).code
    ).toBe(0);
    expect(listed(kubectl, "deployments")).toEqual(["Deployment/web"]);
    expect(listed(kubectl, "deployments,replicasets,pods")).toEqual([
      "Deployment/web",
      "ReplicaSet/web-1",
      "Pod/web-1-a"
    ]);
    expect(listed(kubectl, "deployments,replicasets,pods")).toEqual([]);
  });

  it("fails a waiting delete that doesn't finish, as kubectl times out", () => {
    const { kube, kubectl } = cluster();
    kube.terminatingReads = 1000;

    expect(
      kubectl.run(["delete", "pod/web-1-a", "--namespace", "default"])
    ).toEqual({
      code: 1,
      stdout: "",
      stderr: "error: timed out waiting for the condition on pods\n"
    });
  });

  it("answers a missing object as not found unless told to ignore it", () => {
    const { kubectl } = cluster();
    const remove = (...flags: string[]) =>
      kubectl.run(["delete", "pod/gone", "--namespace", "default", ...flags]);

    expect(remove("--ignore-not-found")).toEqual({
      code: 0,
      stdout: "",
      stderr: ""
    });
    expect(remove()).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('pods "gone" not found')
    });
  });

  it("deletes a namespace and its contents, waiting unless told not to", () => {
    const { kube, kubectl } = cluster();
    kube.addNamespace(CLUSTER, "a");
    kube.addNamespace(CLUSTER, "b");
    const remove = (name: string, ...flags: string[]) =>
      kubectl.run(["delete", "namespace", name, ...flags]);

    expect(remove("a", "--wait=true", "--timeout=5m").code).toBe(0);
    expect(kube.namespaceExists(CLUSTER, "a")).toBe(false);
    expect(remove("b", "--wait=false").code).toBe(0);
    expect(kube.namespaceExists(CLUSTER, "b")).toBe(true);
    expect(remove("missing", "--ignore-not-found=true").code).toBe(0);
    expect(remove("missing").code).toBe(1);
    kube.terminatingReads = 1000;
    expect(remove("default")).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("timed out")
    });
  });

  it("fails a matching call as many times as asked, and records every call", () => {
    const { kubectl } = cluster();
    kubectl.failures.push({
      matches: (args) => args[0] === "get",
      stderr: "Unable to connect to the server",
      times: 1
    });

    expect(kubectl.run(["get", "pods", ...LIST])).toEqual({
      code: 1,
      stdout: "",
      stderr: "Unable to connect to the server\n"
    });
    expect(kubectl.run(["get", "pods", ...LIST]).code).toBe(0);
    expect(kubectl.calls).toHaveLength(2);
  });
});

describe("startFakeKubectl", () => {
  async function run(
    shellFunction: string,
    args: readonly string[]
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    const child = spawn("bash", ["--noprofile", "--norc", "-s"]);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const quoted = args.map((arg) => `'${arg}'`).join(" ");
    child.stdin.end(`${shellFunction}\nkubectl ${quoted}\n`);
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    return { code, stdout, stderr };
  }

  it("answers a script's kubectl from the fake, and stops answering once closed", async () => {
    const { kubectl } = cluster();
    const command = await startFakeKubectl(kubectl);
    try {
      const listedPods = await run(command.shellFunction, [
        "get",
        "pods",
        ...LIST
      ]);
      expect(listedPods.code).toBe(0);
      expect(JSON.parse(listedPods.stdout)).toMatchObject({
        items: [{ kind: "Pod", metadata: { name: "web-1-a" } }]
      });

      const missing = await run(command.shellFunction, [
        "delete",
        "pod/gone",
        "--namespace",
        "default"
      ]);
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain('pods "gone" not found');

      // A call the fake refuses exits 99, which no step takes as an answer.
      expect(await run(command.shellFunction, ["apply", "-f", "x"])).toEqual({
        code: 99,
        stdout: "",
        stderr: "fake kubectl does not take: apply -f x\n"
      });
    } finally {
      await command.close();
    }
    const after = await run(command.shellFunction, ["get", "pods", ...LIST]);
    expect(after.code).not.toBe(0);
    expect(kubectl.calls).toHaveLength(3);
  });

  it("calls beforeCall with each call's arguments before answering it", () => {
    const { kube, kubectl } = cluster();
    const seen: string[] = [];
    kubectl.beforeCall = (args) => {
      seen.push(args.join(" "));
      kube.delete(CLUSTER, "Pod", "web-1-a", "default");
      kube.settle();
    };

    expect(listed(kubectl, "pods")).toEqual([]);
    expect(seen).toEqual([["get", "pods", ...LIST].join(" ")]);
  });
});
