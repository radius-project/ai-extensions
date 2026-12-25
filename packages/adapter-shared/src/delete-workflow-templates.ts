import {
  assertTrustedGeneratedWorkflow,
  DELETE_APP_DISPATCHER_FILE,
  DELETE_AWS_FILE,
  DELETE_AZURE_FILE,
  DELETE_ENV_AWS_FILE,
  DELETE_ENV_AZURE_FILE,
  DELETE_ENV_DISPATCHER_FILE,
  generateDeleteWorkflow,
  stripAwsDispatcherJob
} from "@radius-project/core";
import { parse } from "yaml";

export function deleteApplicationWorkflowFiles(): string[] {
  return [DELETE_APP_DISPATCHER_FILE, DELETE_AZURE_FILE, DELETE_AWS_FILE];
}

export function deleteEnvironmentWorkflowFiles(): string[] {
  return [
    DELETE_ENV_DISPATCHER_FILE,
    DELETE_ENV_AZURE_FILE,
    DELETE_ENV_AWS_FILE
  ];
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
  fetchTemplate: (file: string, revision: string) => Promise<string>
): Promise<Record<string, string>> {
  // The immutable "azure" bundle leaves out the AWS provider workflows.
  const included = (file: string) =>
    includeAws || (file !== DELETE_AWS_FILE && file !== DELETE_ENV_AWS_FILE);
  const applicationFiles = deleteApplicationWorkflowFiles().filter(included);
  const environmentFiles = deleteEnvironmentWorkflowFiles().filter(included);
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
  const generated = includeAws ? rendered : azureOnlyDeleteWorkflows(rendered);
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
