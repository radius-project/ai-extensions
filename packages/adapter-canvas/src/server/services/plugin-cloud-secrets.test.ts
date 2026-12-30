import { parsePluginCloud } from "@radius-project/core";
import { describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { fabrikamDescription } from "../../../test/support/pages/plugin-cloud.js";
import {
  createPluginCloudSecrets,
  kubeconfigProblem,
  kubeconfigServer,
  readPluginCloudSecrets
} from "./plugin-cloud-secrets.js";

const KUBECONFIG = `clusters: [{name: apps, cluster: {server: "https://apps.fabrikam.example:6443"}}]
users: [{name: deploy, user: {token: a-token}}]
`;
const parsed = parsePluginCloud(parseYaml(fabrikamDescription()));
if (!parsed.ok) throw new Error(parsed.error);
const { cloud } = parsed;

describe("kubeconfigProblem", () => {
  it.each([
    ["a usable kubeconfig", KUBECONFIG, ""],
    ["text that isn't YAML", "a: 'b", "must name a cluster and a user"],
    ["no user", "clusters: [{cluster: {}}]", "must name a cluster and a user"],
    [
      "a user that runs a command",
      KUBECONFIG.replace("token: a-token", "exec: {command: sh}"),
      "runs a command"
    ],
    [
      "a key in another file",
      KUBECONFIG.replace("token: a-token", "client-key: /home/me/key"),
      "names files on your computer"
    ],
    [
      "a certificate in another file",
      KUBECONFIG.replace("server:", "certificate-authority: /ca, server:"),
      "names files on your computer"
    ]
  ])("reads %s", (_case, text, problem) => {
    if (problem === "") expect(kubeconfigProblem(text)).toBe("");
    else expect(kubeconfigProblem(text)).toContain(problem);
  });
});

it("names a kubeconfig's cluster by address", () => {
  expect(kubeconfigServer(KUBECONFIG)).toBe("apps.fabrikam.example:6443");
  expect(kubeconfigServer("clusters: []")).toBe("");
});

describe("readPluginCloudSecrets", () => {
  const read = (input: { secrets?: unknown; kubeconfig?: unknown }) =>
    readPluginCloudSecrets(cloud, "apiKey", input);

  it("names each value's GitHub secret", () => {
    const result = read({
      secrets: { key: " a-key\n", other: "ignored" },
      kubeconfig: KUBECONFIG
    });
    expect(result.ok && [...result.values]).toEqual([
      ["RADIUS_CLOUD_FIELD_KEY", "a-key"],
      ["RADIUS_CLOUD_KUBECONFIG", KUBECONFIG]
    ]);
  });

  it.each([
    ["no key", { kubeconfig: KUBECONFIG }, "Enter Key."],
    [
      "a blank key",
      { secrets: { key: " " }, kubeconfig: KUBECONFIG },
      "Enter Key."
    ],
    ["no kubeconfig", { secrets: { key: "a-key" } }, "Enter a kubeconfig."],
    [
      "a kubeconfig that can't work",
      { secrets: { key: "a-key" }, kubeconfig: "{}" },
      "must name a cluster"
    ],
    [
      "a key larger than GitHub takes",
      { secrets: { key: "k".repeat(48 * 1024 + 1) }, kubeconfig: KUBECONFIG },
      "larger than GitHub allows"
    ]
  ])("refuses %s, without quoting it", (_case, input, error) => {
    const result = read(input);
    expect(!result.ok && result.error).toContain(error);
    expect(JSON.stringify(result)).not.toContain("a-key");
  });
});

describe("createPluginCloudSecrets", () => {
  const target = {
    operationId: "op-1",
    repo: "octo/app",
    environment: "dev",
    expected: ["RADIUS_CLOUD_FIELD_KEY"]
  };
  const values = new Map([["RADIUS_CLOUD_FIELD_KEY", "a-key"]]);
  const ok = { code: 0, stdout: "", stderr: "" };

  it("sends each value on stdin, once, and then forgets it", async () => {
    const secrets = createPluginCloudSecrets();
    secrets.hold("op-1", values);
    const run = vi.fn(async (_args: string[], _options?: unknown) => ok);
    await secrets.write(target, run);
    expect(run.mock.calls).toEqual([
      [
        [
          "secret",
          "set",
          "RADIUS_CLOUD_FIELD_KEY",
          "--env",
          "dev",
          "--repo",
          "octo/app"
        ],
        { stdin: "a-key" }
      ]
    ]);
    expect(JSON.stringify(run.mock.calls[0][0])).not.toContain("a-key");

    // A retry of the same setup: GitHub has them now.
    run.mockResolvedValueOnce({ ...ok, stdout: "RADIUS_CLOUD_FIELD_KEY\n" });
    await secrets.write(target, run);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][0].slice(0, 2)).toEqual(["secret", "list"]);
  });

  it.each([
    ["GitHub doesn't list them", { ...ok, stdout: "OTHER\n" }],
    ["GitHub can't list them", { ...ok, code: 1, stderr: "HTTP 403" }]
  ])(
    "asks for the values again when it lost them and %s",
    async (_case, answer) => {
      const secrets = createPluginCloudSecrets();
      secrets.hold("op-1", values);
      secrets.drop("op-1");
      await expect(secrets.write(target, async () => answer)).rejects.toThrow(
        "Create the environment again and enter them again."
      );
    }
  );

  it("keeps the values for a retry when GitHub refuses one", async () => {
    const secrets = createPluginCloudSecrets();
    secrets.hold("op-1", values);
    await expect(
      secrets.write(target, async () => ({
        ...ok,
        code: 1,
        stderr: "HTTP 403: no access"
      }))
    ).rejects.toThrow("GitHub didn't save the secret RADIUS_CLOUD_FIELD_KEY");
    const run = vi.fn(async (_args: string[], _options?: unknown) => ok);
    await secrets.write(target, run);
    expect(run.mock.calls[0][1]).toEqual({ stdin: "a-key" });
  });
});
