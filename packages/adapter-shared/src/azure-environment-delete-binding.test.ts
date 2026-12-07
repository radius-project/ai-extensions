import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { bindAzureEnvironmentDelete } from "./azure-environment-delete-binding.js";
import { renderDeleteWorkflowBundle } from "./delete-workflow-templates.js";

const target = {
  repo: "octo/project",
  repoId: 10,
  environment: "dev",
  environmentId: 20,
  login: "account",
  clientId: "client",
  tenantId: "tenant"
};
const revision = "a".repeat(40);
const templates = {
  "delete-environment.yml": "dispatcher",
  "delete-environment-azure.yml": "provider"
};
const variables = [
  { name: "AZURE_CLIENT_ID", value: "client" },
  { name: "AZURE_TENANT_ID", value: "tenant" }
];

function fixture() {
  const documents = new Map<string, unknown>([
    ["/repos/octo/project", { id: 10, full_name: "Octo/Project" }],
    ["/repos/octo/project/environments/dev", { id: 20, name: "dev" }],
    [
      "/repos/octo/project/environments/dev/variables?per_page=100",
      { total_count: 2, variables }
    ],
    [
      "/repos/octo/project/actions/workflows/delete-environment.yml",
      {
        id: 30,
        path: ".github/workflows/delete-environment.yml",
        state: "active"
      }
    ]
  ]);
  const ports = {
    login: "account",
    verifyGitHubIdentity: vi.fn(async () => {}),
    readAzureTenant: vi.fn(async () => "tenant"),
    hasActiveDeployment: vi.fn(async () => false),
    defaultBranch: vi.fn<() => Promise<string | null>>(async () => "main"),
    branchHead: vi.fn<() => Promise<string | null>>(async () => revision),
    readWorkflow: vi.fn(async (_repo: string, path: string, sha: string) => {
      if (sha !== revision) throw new Error("Expected a workflow revision");
      const name = path.split("/").pop();
      if (
        name === "delete-environment.yml" ||
        name === "delete-environment-azure.yml"
      )
        return templates[name];
      return null;
    }),
    syncWorkflows: vi.fn(async () => {}),
    workflowTemplates: vi.fn<() => Promise<Record<string, string>>>(
      async () => templates
    ),
    errorMessage: (error: unknown) => String(error),
    readGitHub: vi.fn(async (path: string) => {
      if (!documents.has(path)) throw new Error(`Unexpected read ${path}`);
      return documents.get(path);
    }),
    readProviderJobs: vi.fn(async () => []),
    send: vi.fn(async () => {
      throw new Error("Unexpected mutation");
    })
  };
  return { bound: bindAzureEnvironmentDelete(target, ports), ports, documents };
}

describe("selected Azure environment delete binding", () => {
  it("revalidates exact target and reads both workflow files by commit", async () => {
    const { bound, ports } = fixture();
    await bound.revalidate(target);
    expect(ports.verifyGitHubIdentity).toHaveBeenCalledOnce();
    expect(ports.hasActiveDeployment).toHaveBeenCalledWith(target);
    const workflow = await bound.prepareWorkflow();
    expect(workflow).toEqual({ id: 30, ref: "main", revision });
    expect(ports.syncWorkflows).toHaveBeenCalledWith(
      target.repo,
      target.environment
    );
    expect(ports.readWorkflow.mock.calls).toEqual([
      [target.repo, ".github/workflows/delete-environment.yml", revision],
      [target.repo, ".github/workflows/delete-environment-azure.yml", revision]
    ]);
    await bound.assertWorkflowCurrent(workflow);
    expect(ports.send).not.toHaveBeenCalled();
  });

  it("does not read a target with an unbound executor", async () => {
    const { bound, ports } = fixture();
    await expect(
      bound.revalidate({ ...target, login: "other" })
    ).rejects.toThrow("GitHub account");
    expect(ports.readGitHub).not.toHaveBeenCalled();
  });

  it("rejects repository access when the selected executor belongs to a different account", async () => {
    const { ports } = fixture();
    const bound = bindAzureEnvironmentDelete(target, {
      ...ports,
      login: "other"
    });
    await expect(bound.assertRepository()).rejects.toThrow("GitHub account");
    expect(ports.verifyGitHubIdentity).not.toHaveBeenCalled();
    expect(ports.readGitHub).not.toHaveBeenCalled();
  });

  it("does not trust a workflow chain missing the Azure provider template", async () => {
    const { bound, ports } = fixture();
    ports.workflowTemplates.mockResolvedValueOnce({
      "delete-environment.yml": "dispatcher"
    });
    await expect(bound.prepareWorkflow()).rejects.toThrow(
      "chain is incomplete"
    );
    expect(ports.readWorkflow).not.toHaveBeenCalled();
    expect(ports.send).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "verifies only the environment chain from the rendered bundle (AWS: %s)",
    async (includeAws) => {
      const { bound, ports } = fixture();
      const bundle = await renderDeleteWorkflowBundle(
        target.environment,
        includeAws,
        revision,
        (file) =>
          readFile(
            new URL(`../../../.github/extension/${file}`, import.meta.url),
            "utf8"
          )
      );
      ports.workflowTemplates.mockResolvedValue(bundle);
      ports.readWorkflow.mockImplementation(async (_repo, path, sha) => {
        expect(sha).toBe(revision);
        return bundle[path.replace(".github/workflows/", "")] ?? null;
      });
      await expect(bound.prepareWorkflow()).resolves.toEqual({
        id: 30,
        ref: "main",
        revision
      });
      expect(ports.readWorkflow.mock.calls.map(([, path]) => path)).toEqual([
        ".github/workflows/delete-environment.yml",
        ".github/workflows/delete-environment-azure.yml",
        ...(includeAws ? [".github/workflows/delete-environment-aws.yml"] : [])
      ]);
    }
  );

  it.each(["AZURE_CLIENT_ID", "AZURE_TENANT_ID"])(
    "refuses missing or mismatched %s",
    async (name) => {
      const { bound, ports, documents } = fixture();
      const path =
        "/repos/octo/project/environments/dev/variables?per_page=100";
      const other = variables.filter((variable) => variable.name !== name);
      for (const supplied of [other, [...other, { name, value: "changed" }]]) {
        documents.set(path, {
          total_count: supplied.length,
          variables: supplied
        });
        await expect(bound.revalidate(target)).rejects.toThrow(
          "Azure provider, client or tenant changed"
        );
      }
      expect(ports.hasActiveDeployment).not.toHaveBeenCalled();
      expect(ports.send).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["", { id: 11, full_name: "octo/project" }, "changed"],
    ["/environments/dev", { id: 21, name: "dev" }, "changed"],
    [
      "/environments/dev/variables?per_page=100",
      { total_count: 3, variables },
      "all deployment"
    ],
    [
      "/environments/dev/variables?per_page=100",
      { total_count: 2, variables: [variables[0], variables[0]] },
      "ambiguous"
    ],
    [
      "/environments/dev/variables?per_page=100",
      {
        total_count: 3,
        variables: [...variables, { name: "AWS_ROLE_ARN", value: "role" }]
      },
      "provider"
    ]
  ])("refuses execution if %s changes", async (path, value, message) => {
    const { bound, ports, documents } = fixture();
    documents.set(`/repos/octo/project${path}`, value);
    await expect(bound.revalidate(target)).rejects.toThrow(message);
    expect(ports.send).not.toHaveBeenCalled();
  });

  it("refuses retries on Azure tenant drift or a new live deployment", async () => {
    const { bound, ports } = fixture();
    ports.readAzureTenant.mockResolvedValueOnce("other");
    await expect(bound.revalidate(target)).rejects.toThrow("tenant changed");
    ports.hasActiveDeployment.mockResolvedValueOnce(true);
    await expect(bound.revalidate(target)).rejects.toThrow("still deployed");
  });

  it("refuses a protected branch with stale or missing workflow content", async () => {
    const { bound, ports } = fixture();
    ports.readWorkflow.mockResolvedValueOnce(null);
    await expect(bound.prepareWorkflow()).rejects.toThrow(/not present/i);
    expect(ports.send).not.toHaveBeenCalled();
  });

  it("rejects workflow identity or revision drift", async () => {
    const { bound, ports, documents } = fixture();
    ports.branchHead.mockResolvedValueOnce(null);
    await expect(bound.prepareWorkflow()).rejects.toThrow("workflow revision");
    const workflow = await bound.prepareWorkflow();
    ports.branchHead.mockResolvedValueOnce("b".repeat(40));
    await expect(bound.assertWorkflowCurrent(workflow)).rejects.toThrow(
      "ref changed"
    );
    documents.set(
      "/repos/octo/project/actions/workflows/delete-environment.yml",
      { id: 30, state: "disabled" }
    );
    await expect(bound.prepareWorkflow()).rejects.toThrow("workflow identity");
  });
});
