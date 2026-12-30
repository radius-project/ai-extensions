import {
  PLUGIN_CLOUD_KUBECONFIG_SECRET,
  pluginCloudFieldSecret,
  type PluginCloud
} from "@radius-project/core";
import { parse as parseYaml } from "yaml";

// The key and kubeconfig a person enters for a plugin cloud. They go to GitHub
// as secrets on the environment, and to nothing else: they are never part of an
// operation, which is saved to a file, and are dropped once GitHub has them.

/** The largest value GitHub accepts for a secret. */
const MAX_SECRET_BYTES = 48 * 1024;

export type PluginCloudSecretValues = ReadonlyMap<string, string>;

export type PluginCloudSecretsResult =
  { ok: true; values: PluginCloudSecretValues } | { ok: false; error: string };

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ?
      Object.fromEntries(Object.entries(value))
    : {};
}

// Why the workflows couldn't use a kubeconfig, or "". plugin-cloud.sh checks the
// same things, but only after the environment exists.
export function kubeconfigProblem(text: string): string {
  let config: Record<string, unknown>;
  try {
    config = record(parseYaml(text));
  } catch {
    config = {};
  }
  const entries = (name: string, field: string) =>
    (Array.isArray(config[name]) ? config[name] : []).map((entry) =>
      record(record(entry)[field])
    );
  const clusters = entries("clusters", "cluster");
  const users = entries("users", "user");
  if (clusters.length === 0 || users.length === 0)
    return "The kubeconfig must name a cluster and a user.";
  if (users.some((user) => "exec" in user || "auth-provider" in user))
    return "The kubeconfig runs a command to sign in, which GitHub can't do. Use one that holds a token or a client certificate.";
  if (
    users.some((user) =>
      ["tokenFile", "client-certificate", "client-key"].some(
        (field) => field in user
      )
    ) ||
    clusters.some((cluster) => "certificate-authority" in cluster)
  )
    return "The kubeconfig names files on your computer. Create it with kubectl config view --raw --flatten.";
  return "";
}

/** The host and port of the cluster a kubeconfig names, which isn't secret. */
export function kubeconfigServer(text: string): string {
  const config = record(parseYaml(text));
  const clusters = Array.isArray(config.clusters) ? config.clusters : [];
  const server = record(record(clusters[0]).cluster).server;
  return typeof server === "string" && URL.canParse(server) ?
      new URL(server).host
    : "";
}

/** Checks what a person entered, without ever quoting it. */
export function readPluginCloudSecrets(
  cloud: PluginCloud,
  credential: string,
  input: { secrets?: unknown; kubeconfig?: unknown }
): PluginCloudSecretsResult {
  const entered = record(input.secrets);
  const signIn = cloud.signIns.find((entry) => entry.kind === credential);
  const values = new Map<string, string>();
  for (const field of signIn?.fields ?? []) {
    const value = entered[field.name];
    if (typeof value !== "string" || value.trim() === "")
      return { ok: false, error: `Enter ${field.label}.` };
    values.set(pluginCloudFieldSecret(field.name), value.trim());
  }
  if (typeof input.kubeconfig !== "string" || input.kubeconfig.trim() === "")
    return { ok: false, error: "Enter a kubeconfig." };
  const problem = kubeconfigProblem(input.kubeconfig);
  if (problem) return { ok: false, error: problem };
  values.set(PLUGIN_CLOUD_KUBECONFIG_SECRET, input.kubeconfig);
  for (const value of values.values()) {
    if (Buffer.byteLength(value, "utf8") > MAX_SECRET_BYTES)
      return {
        ok: false,
        error: "A key or the kubeconfig is larger than GitHub allows, 48 KB."
      };
  }
  return { ok: true, values };
}

interface CommandResult {
  code: string | number;
  stdout: string;
  stderr: string;
}

export interface PluginCloudSecrets {
  /** Keeps the values in memory until `write`, for one operation. */
  hold(operationId: string, values: PluginCloudSecretValues): void;
  drop(operationId: string): void;
  /** Saves the values on the GitHub environment. */
  write(
    input: {
      operationId: string;
      repo: string;
      environment: string;
      expected: readonly string[];
    },
    run: (
      args: string[],
      options?: { stdin?: string }
    ) => Promise<CommandResult>
  ): Promise<void>;
}

export function createPluginCloudSecrets(): PluginCloudSecrets {
  const held = new Map<string, PluginCloudSecretValues>();
  return {
    hold: (operationId, values) => {
      held.set(operationId, values);
    },
    drop: (operationId) => {
      held.delete(operationId);
    },
    async write({ operationId, repo, environment, expected }, run) {
      const target = ["--env", environment, "--repo", repo];
      const values = held.get(operationId);
      if (!values) {
        // A retry after the values were saved, or after the Canvas restarted.
        const listed = await run([
          "secret",
          "list",
          ...target,
          "--json",
          "name",
          "--jq",
          ".[].name"
        ]);
        const saved = new Set(listed.stdout.split(/\r?\n/));
        if (
          Number(listed.code) === 0 &&
          expected.every((name) => saved.has(name))
        )
          return;
        throw new Error(
          "The key and kubeconfig weren't saved, and the Canvas doesn't keep them. Create the environment again and enter them again."
        );
      }
      for (const [name, value] of values) {
        const result = await run(["secret", "set", name, ...target], {
          stdin: value
        });
        if (Number(result.code) !== 0)
          throw new Error(
            `GitHub didn't save the secret ${name} on environment "${environment}": ${(result.stderr || result.stdout).trim() || "no reason given"}`
          );
      }
      held.delete(operationId);
    }
  };
}
