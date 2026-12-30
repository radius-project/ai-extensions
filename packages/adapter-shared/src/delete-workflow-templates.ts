import {
  assertTrustedGeneratedWorkflow,
  DELETE_APP_DISPATCHER_FILE,
  DELETE_AWS_FILE,
  DELETE_AZURE_FILE,
  DELETE_ENV_AWS_FILE,
  DELETE_ENV_AZURE_FILE,
  DELETE_ENV_DISPATCHER_FILE,
  DELETE_ENV_GCP_FILE,
  DELETE_ENV_PLUGIN_FILE,
  DELETE_GCP_FILE,
  DELETE_PLUGIN_FILE,
  generateDeleteWorkflow,
  stripAwsDispatcherJob,
  stripGcpDispatcherJob,
  stripPluginDispatcherJob
} from "@radius-project/core";
import { parse } from "yaml";

export function deleteApplicationWorkflowFiles(
  includeAws: boolean,
  includeGcp = false,
  includePlugins = false
): string[] {
  return [
    DELETE_APP_DISPATCHER_FILE,
    DELETE_AZURE_FILE,
    ...(includeAws ? [DELETE_AWS_FILE] : []),
    ...(includeGcp ? [DELETE_GCP_FILE] : []),
    ...(includePlugins ? [DELETE_PLUGIN_FILE] : [])
  ];
}

export function deleteEnvironmentWorkflowFiles(
  includeAws: boolean,
  includeGcp = false,
  includePlugins = false
): string[] {
  return [
    DELETE_ENV_DISPATCHER_FILE,
    DELETE_ENV_AZURE_FILE,
    ...(includeAws ? [DELETE_ENV_AWS_FILE] : []),
    ...(includeGcp ? [DELETE_ENV_GCP_FILE] : []),
    ...(includePlugins ? [DELETE_ENV_PLUGIN_FILE] : [])
  ];
}

// Without the GCP or plugin cloud switch, the dispatchers don't have that job,
// so nothing calls its provider workflow.
function withoutDeleteJobs(
  workflows: Readonly<Record<string, string>>,
  strip: (yaml: string) => string
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [file, content] of Object.entries(workflows)) {
    result[file] =
      (
        file === DELETE_APP_DISPATCHER_FILE ||
        file === DELETE_ENV_DISPATCHER_FILE
      ) ?
        strip(content)
      : content;
  }
  return result;
}

// The delete workflows a release before AWS committed: no AWS provider
// workflows, and dispatchers without their `aws:` job. They still delete Azure
// applications and environments, so an Azure repository whose branch declined
// the update keeps working.
export function azureOnlyDeleteWorkflows(
  workflows: Readonly<Record<string, string>>
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [file, content] of Object.entries(workflows)) {
    if (file === DELETE_AWS_FILE || file === DELETE_ENV_AWS_FILE) continue;
    result[file] =
      (
        file === DELETE_APP_DISPATCHER_FILE ||
        file === DELETE_ENV_DISPATCHER_FILE
      ) ?
        stripAwsDispatcherJob(content)
      : content;
  }
  return result;
}

export async function renderDeleteWorkflowBundle(
  environment: string,
  includeAws: boolean,
  sourceRevision: string,
  fetchTemplate: (file: string, revision: string) => Promise<string>,
  includeGcp = false,
  includePlugins = false
): Promise<Record<string, string>> {
  const applicationFiles = deleteApplicationWorkflowFiles(
    includeAws,
    includeGcp,
    includePlugins
  );
  const environmentFiles = deleteEnvironmentWorkflowFiles(
    includeAws,
    includeGcp,
    includePlugins
  );
  const files = [...applicationFiles, ...environmentFiles];
  const templates = Object.fromEntries(
    await Promise.all(
      files.map(async (file) => [
        file,
        await fetchTemplate(file, sourceRevision)
      ])
    )
  );
  if (!includeAws) {
    templates[DELETE_AWS_FILE] = templates[DELETE_AZURE_FILE];
    templates[DELETE_ENV_AWS_FILE] = templates[DELETE_ENV_AZURE_FILE];
  }
  const rendered = generateDeleteWorkflow(
    environment,
    templates,
    sourceRevision
  );
  const withAws = includeAws ? rendered : azureOnlyDeleteWorkflows(rendered);
  const withGcp =
    includeGcp ? withAws : withoutDeleteJobs(withAws, stripGcpDispatcherJob);
  const generated =
    includePlugins ? withGcp : (
      withoutDeleteJobs(withGcp, stripPluginDispatcherJob)
    );
  for (const [file, workflow] of Object.entries(generated)) {
    const providers =
      file === DELETE_APP_DISPATCHER_FILE ? applicationFiles.slice(1)
      : file === DELETE_ENV_DISPATCHER_FILE ? environmentFiles.slice(1)
      : null;
    assertTrustedGeneratedWorkflow(
      parse,
      workflow,
      providers ? "dispatcher" : "provider",
      `delete workflow "${file}"`,
      providers ?? []
    );
  }
  return generated;
}
