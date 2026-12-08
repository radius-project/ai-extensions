// A `kubectl` for tests that run a workflow step's script as written. Each
// call goes to a FakeKubernetes, so reads honor the kinds, namespaces, and
// selector the call names, deletes cascade as the call asks, and objects
// finish terminating only as later reads come in.
//
// It takes only the commands the Azure cleanup steps make, with the flags
// kubectl documents for them, and refuses anything else, so a script that
// changes a call fails its test instead of reading a default the fake made
// up. https://kubernetes.io/docs/reference/kubectl/generated/kubectl_get/
// https://kubernetes.io/docs/reference/kubectl/generated/kubectl_delete/
//
// `--cascade` defaults to background, as kubectl's does, and `--wait`
// defaults to true: kubectl then blocks until the object is gone, which the
// fake models by reading until it is, and fails as kubectl does when that
// takes too long.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { FakeKubernetes, FakePropagation } from "./aws/fake-kubernetes.js";

export interface FakeKubectlResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** A failure the next matching calls get instead of an answer. */
export interface FakeKubectlFailure {
  readonly matches: (args: readonly string[]) => boolean;
  readonly stderr: string;
  times: number;
}

// The only selector FakeKubernetes.list implements.
const SELECTOR = "radapp.io/environment";
// How many reads a waiting kubectl makes before it gives up.
const WAIT_READS = 50;
const VALUE_FLAGS = new Set([
  "selector",
  "namespace",
  "output",
  "request-timeout",
  "cascade",
  "wait",
  "timeout"
]);
const BOOLEAN_FLAGS = new Set(["all-namespaces", "ignore-not-found"]);

interface ParsedArgs {
  readonly positional: string[];
  readonly flags: Map<string, string>;
}

function parse(args: readonly string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const [name = "", inline] = arg.slice(2).split(/=(.*)/s, 2);
    const known = VALUE_FLAGS.has(name) || BOOLEAN_FLAGS.has(name);
    if (known && inline !== undefined) flags.set(name, inline);
    else if (BOOLEAN_FLAGS.has(name)) flags.set(name, "true");
    else if (VALUE_FLAGS.has(name) && index + 1 < args.length) {
      index += 1;
      flags.set(name, args[index] ?? "");
    } else throw new Error(`fake kubectl does not take ${arg}`);
  }
  return { positional, flags };
}

function allow(flags: Map<string, string>, allowed: readonly string[]): void {
  for (const name of flags.keys())
    if (!allowed.includes(name))
      throw new Error(`fake kubectl does not take --${name} here`);
}

function ok(stdout = ""): FakeKubectlResult {
  return { code: 0, stdout, stderr: "" };
}

function failed(stderr: string): FakeKubectlResult {
  return { code: 1, stdout: "", stderr: `${stderr}\n` };
}

export class FakeKubectl {
  /** Every call, in order, as its arguments. */
  readonly calls: string[][] = [];
  readonly failures: FakeKubectlFailure[] = [];
  // kubectl's docs don't say how a list of several kinds is ordered, so a
  // test can have it come back reversed.
  reverseLists = false;
  // Runs before each call is answered, so a test can change the cluster
  // between a script's reads, as a controller would.
  beforeCall: (args: readonly string[]) => void = () => {};

  constructor(
    readonly kube: FakeKubernetes,
    readonly cluster: string
  ) {}

  run(args: readonly string[]): FakeKubectlResult {
    this.calls.push([...args]);
    this.beforeCall(args);
    const failure = this.failures.find(
      (item) => item.times > 0 && item.matches(args)
    );
    if (failure) {
      failure.times -= 1;
      return failed(failure.stderr);
    }
    const { positional, flags } = parse(args);
    const [verb, resource, name] = positional;
    if (verb === "get" && resource === "namespace" && name)
      return this.getNamespace(name, flags);
    if (verb === "get" && resource && positional.length === 2)
      return this.list(resource, flags);
    if (verb === "delete" && resource === "namespace" && name)
      return this.deleteNamespace(name, flags);
    if (verb === "delete" && resource?.includes("/") && positional.length === 2)
      return this.delete(resource, flags);
    throw new Error(`fake kubectl does not take: ${args.join(" ")}`);
  }

  private list(
    resources: string,
    flags: Map<string, string>
  ): FakeKubectlResult {
    allow(flags, ["all-namespaces", "selector", "request-timeout", "output"]);
    if (flags.get("all-namespaces") !== "true")
      throw new Error("fake kubectl lists only with --all-namespaces");
    if (flags.get("selector") !== SELECTOR)
      throw new Error(`fake kubectl selects only ${SELECTOR}`);
    if (flags.get("output") !== "json")
      throw new Error("fake kubectl lists only --output json");
    try {
      const list = this.kube.list(
        this.cluster,
        resources.split(","),
        SELECTOR
      ) as {
        items: unknown[];
      };
      if (this.reverseLists) list.items.reverse();
      return ok(JSON.stringify(list));
    } catch (error) {
      return failed((error as Error).message);
    }
  }

  private getNamespace(
    name: string,
    flags: Map<string, string>
  ): FakeKubectlResult {
    allow(flags, ["ignore-not-found", "request-timeout", "output"]);
    if (flags.get("output") !== "name")
      throw new Error("fake kubectl reads a namespace only --output name");
    if (this.kube.namespaceExists(this.cluster, name))
      return ok(`namespace/${name}\n`);
    return flags.get("ignore-not-found") === "true" ?
        ok()
      : failed(`Error from server (NotFound): namespaces "${name}" not found`);
  }

  private deleteNamespace(
    name: string,
    flags: Map<string, string>
  ): FakeKubectlResult {
    allow(flags, ["ignore-not-found", "wait", "timeout", "request-timeout"]);
    if (!this.kube.namespaceExists(this.cluster, name))
      return flags.get("ignore-not-found") === "true" ?
          ok()
        : failed(
            `Error from server (NotFound): namespaces "${name}" not found`
          );
    this.kube.deleteNamespace(this.cluster, name);
    if (
      flags.get("wait") === "false" ||
      this.waitUntil(() => !this.kube.namespaceExists(this.cluster, name))
    )
      return ok(`namespace "${name}" deleted\n`);
    return failed("error: timed out waiting for the condition on namespaces");
  }

  private delete(
    target: string,
    flags: Map<string, string>
  ): FakeKubectlResult {
    allow(flags, [
      "namespace",
      "ignore-not-found",
      "cascade",
      "wait",
      "request-timeout"
    ]);
    const namespace = flags.get("namespace");
    if (!namespace)
      throw new Error("fake kubectl deletes a workload only in a --namespace");
    const cascade = flags.get("cascade") ?? "background";
    if (cascade !== "background" && cascade !== "foreground")
      throw new Error(`fake kubectl does not take --cascade=${cascade}`);
    const [resource = "", name = ""] = target.split("/");
    const present = () =>
      this.kube
        .objects(this.cluster)
        .some(
          (item) =>
            item.kind.toLowerCase() === resource &&
            item.name === name &&
            item.namespace === namespace
        );
    if (!present())
      return flags.get("ignore-not-found") === "true" ?
          ok()
        : failed(
            `Error from server (NotFound): ${resource}s "${name}" not found`
          );
    this.kube.delete(
      this.cluster,
      resource,
      name,
      namespace,
      cascade as FakePropagation
    );
    if (
      flags.get("wait") === "false" ||
      this.waitUntil(() => {
        this.kube.list(this.cluster, [`${resource}s`], SELECTOR);
        return !present();
      })
    )
      return ok(`${resource} "${name}" deleted\n`);
    return failed(`error: timed out waiting for the condition on ${resource}s`);
  }

  // Each check is a read, so objects move on while kubectl waits.
  private waitUntil(gone: () => boolean): boolean {
    for (let read = 0; read < WAIT_READS; read += 1) if (gone()) return true;
    return false;
  }
}

const CLIENT = fileURLToPath(
  new URL("./fake-kubectl-client.mjs", import.meta.url)
);

export interface FakeKubectlCommand {
  /**
   * A bash `kubectl` function, to put before a script. A function rather
   * than a file on PATH, so it works the same in every bash, Git Bash
   * included.
   */
  readonly shellFunction: string;
  close(): Promise<void>;
}

/**
 * Serves `kubectl` on 127.0.0.1, so a script run in a child process reaches
 * the fake this process holds. The caller must run that script without
 * blocking this process, or no call is answered.
 */
export async function startFakeKubectl(
  kubectl: FakeKubectl
): Promise<FakeKubectlCommand> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      let result: FakeKubectlResult;
      try {
        // fake-kubectl-client.mjs sends its arguments, all strings.
        const args = JSON.parse(Buffer.concat(chunks).toString()) as string[];
        result = kubectl.run(args);
      } catch (error) {
        // Exit 99, which no step treats as an answer, so the test fails.
        result = {
          code: 99,
          stdout: "",
          stderr: `${(error as Error).message}\n`
        };
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(result));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  const command = [process.execPath, CLIENT, `http://127.0.0.1:${port}/`]
    .map((part) => JSON.stringify(part.replaceAll("\\", "/")))
    .join(" ");
  return {
    shellFunction: `kubectl() { ${command} "$@"; }`,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
