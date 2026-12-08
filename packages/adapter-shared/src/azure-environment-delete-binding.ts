import {
  DELETE_ENV_AZURE_FILE,
  DELETE_ENV_DISPATCHER_FILE,
  verifyWorkflowFilesMatchSource
} from "@radius-project/core";
import {
  deleteApplicationWorkflowFiles,
  deleteEnvironmentWorkflowFiles
} from "./delete-workflow-templates.js";
import {
  readAzureEnvironmentDeleteTarget,
  type AzureEnvironmentDeleteDispatchPorts,
  type AzureEnvironmentDeleteTarget
} from "./azure-environment-delete-dispatch.js";

type DispatchPorts = Pick<
  AzureEnvironmentDeleteDispatchPorts,
  "readGitHub" | "send" | "readProviderJobs"
>;

export interface AzureEnvironmentDeleteBindingPorts extends DispatchPorts {
  readonly login: string;
  verifyGitHubIdentity(): Promise<void>;
  readAzureTenant(): Promise<string>;
  hasActiveDeployment(target: AzureEnvironmentDeleteTarget): Promise<boolean>;
  defaultBranch(repo: string): Promise<string | null>;
  branchHead(repo: string, branch: string): Promise<string | null>;
  readWorkflow(
    repo: string,
    path: string,
    revision: string
  ): Promise<string | null>;
  syncWorkflows(repo: string, environment: string): Promise<void>;
  workflowTemplates(environment: string): Promise<Record<string, string>>;
  errorMessage(error: unknown): string;
}

interface AzureEnvironmentDeleteBinding
  extends
    DispatchPorts,
    Pick<
      AzureEnvironmentDeleteDispatchPorts,
      "prepareWorkflow" | "assertWorkflowCurrent" | "revalidate"
    > {
  assertRepository(): Promise<void>;
  assertEnvironment(): Promise<void>;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ?
      Object.fromEntries(Object.entries(value))
    : {};
}

function equal(a: string, b: unknown): boolean {
  return typeof b === "string" && a.toLowerCase() === b.toLowerCase();
}

export function bindAzureEnvironmentDelete(
  target: AzureEnvironmentDeleteTarget,
  ports: AzureEnvironmentDeleteBindingPorts
): AzureEnvironmentDeleteBinding {
  const repoPath = `/repos/${target.repo}`;
  const environmentPath = `${repoPath}/environments/${encodeURIComponent(target.environment)}`;
  async function assertRepository() {
    if (
      !readAzureEnvironmentDeleteTarget(target) ||
      !equal(target.login, ports.login)
    ) {
      throw new Error("The deletion is not bound to this GitHub account.");
    }
    await ports.verifyGitHubIdentity();
    const repository = record(await ports.readGitHub(repoPath));
    if (
      repository.id !== target.repoId ||
      !equal(target.repo, repository.full_name)
    ) {
      throw new Error(
        "The GitHub repository changed. Radius stopped deletion."
      );
    }
  }
  async function assertEnvironment() {
    await assertRepository();
    const environment = record(await ports.readGitHub(environmentPath));
    if (
      environment.id !== target.environmentId ||
      !equal(target.environment, environment.name)
    ) {
      throw new Error(
        "The GitHub environment changed. Radius stopped deletion."
      );
    }
    const response = record(
      await ports.readGitHub(`${environmentPath}/variables?per_page=100`)
    );
    if (
      !Array.isArray(response.variables) ||
      response.total_count !== response.variables.length
    ) {
      throw new Error(
        "GitHub did not return all deployment environment variables."
      );
    }
    const settings = new Map<string, string>();
    for (const variable of response.variables) {
      const { name, value } = record(variable);
      if (
        typeof name !== "string" ||
        typeof value !== "string" ||
        settings.has(name)
      ) {
        throw new Error("GitHub returned ambiguous deployment configuration.");
      }
      settings.set(name, value);
    }
    if (
      settings.get("AWS_ROLE_ARN") ||
      !equal(target.clientId, settings.get("AZURE_CLIENT_ID")) ||
      !equal(target.tenantId, settings.get("AZURE_TENANT_ID")) ||
      !equal(target.tenantId, await ports.readAzureTenant())
    ) {
      throw new Error(
        "The Azure provider, client or tenant changed. Radius stopped deletion."
      );
    }
  }
  async function revalidate(bound: AzureEnvironmentDeleteTarget) {
    if (
      !equal(target.login, bound.login) ||
      !equal(target.repo, bound.repo) ||
      !equal(target.environment, bound.environment) ||
      target.repoId !== bound.repoId ||
      target.environmentId !== bound.environmentId ||
      !equal(target.clientId, bound.clientId) ||
      !equal(target.tenantId, bound.tenantId)
    ) {
      throw new Error(
        "The deletion is not bound to this GitHub account and target."
      );
    }
    await assertEnvironment();
    if (await ports.hasActiveDeployment(target)) {
      throw new Error(
        "An application is still deployed or being changed. Radius stopped deletion."
      );
    }
  }
  return {
    readGitHub: (path) => ports.readGitHub(path),
    send: (args, options) => ports.send(args, options),
    readProviderJobs: (runId) => ports.readProviderJobs(runId),
    assertRepository,
    assertEnvironment,
    revalidate,
    async prepareWorkflow() {
      await ports.syncWorkflows(target.repo, target.environment);
      const ref = await ports.defaultBranch(target.repo);
      const revision = ref && (await ports.branchHead(target.repo, ref));
      if (!ref || !revision || !/^[a-f0-9]{40}$/u.test(revision)) {
        throw new Error("GitHub returned no trusted delete workflow revision.");
      }
      const templates = await ports.workflowTemplates(target.environment);
      const applicationFiles = deleteApplicationWorkflowFiles(true);
      const environmentFiles = deleteEnvironmentWorkflowFiles(true);
      const files = Object.keys(templates).filter(
        (file) => !applicationFiles.includes(file)
      );
      if (
        !files.includes(DELETE_ENV_DISPATCHER_FILE) ||
        !files.includes(DELETE_ENV_AZURE_FILE) ||
        files.some((file) => !environmentFiles.includes(file))
      ) {
        throw new Error(
          "The expected environment delete workflow chain is incomplete."
        );
      }
      const verified = await verifyWorkflowFilesMatchSource(
        files.map((file) => ({
          file,
          path: `.github/workflows/${file}`,
          expected: templates[file]
        })),
        {
          defaultBranch: async () => revision,
          readFile: (path, sha) => ports.readWorkflow(target.repo, path, sha),
          errorMessage: ports.errorMessage
        }
      );
      if (!verified.ok) throw new Error(verified.detail);
      const workflow = record(
        await ports.readGitHub(
          `${repoPath}/actions/workflows/${DELETE_ENV_DISPATCHER_FILE}`
        )
      );
      if (
        typeof workflow.id !== "number" ||
        !Number.isSafeInteger(workflow.id) ||
        workflow.id <= 0 ||
        workflow.path !== `.github/workflows/${DELETE_ENV_DISPATCHER_FILE}` ||
        workflow.state !== "active"
      ) {
        throw new Error(
          "GitHub did not confirm an active delete workflow identity."
        );
      }
      return { id: workflow.id, ref, revision };
    },
    async assertWorkflowCurrent(workflow) {
      if (
        (await ports.defaultBranch(target.repo)) !== workflow.ref ||
        (await ports.branchHead(target.repo, workflow.ref)) !==
          workflow.revision
      ) {
        throw new Error(
          "The delete workflow ref changed. Radius did not dispatch deletion."
        );
      }
    }
  };
}
