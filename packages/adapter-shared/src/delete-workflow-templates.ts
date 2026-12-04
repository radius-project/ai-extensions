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

export function deleteApplicationWorkflowFiles(includeAws: boolean): string[] {
  return includeAws ?
      [DELETE_APP_DISPATCHER_FILE, DELETE_AZURE_FILE, DELETE_AWS_FILE]
    : [DELETE_APP_DISPATCHER_FILE, DELETE_AZURE_FILE];
}

export function deleteEnvironmentWorkflowFiles(includeAws: boolean): string[] {
  return includeAws ?
      [DELETE_ENV_DISPATCHER_FILE, DELETE_ENV_AZURE_FILE, DELETE_ENV_AWS_FILE]
    : [DELETE_ENV_DISPATCHER_FILE, DELETE_ENV_AZURE_FILE];
}

export async function renderDeleteWorkflowBundle(
  environment: string,
  includeAws: boolean,
  sourceRevision: string,
  fetchTemplate: (file: string, revision: string) => Promise<string>
): Promise<Record<string, string>> {
  const applicationFiles = deleteApplicationWorkflowFiles(includeAws);
  const environmentFiles = deleteEnvironmentWorkflowFiles(includeAws);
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
  const generated = generateDeleteWorkflow(
    environment,
    templates,
    sourceRevision
  );
  if (!includeAws) {
    delete generated[DELETE_AWS_FILE];
    delete generated[DELETE_ENV_AWS_FILE];
    for (const dispatcher of [
      DELETE_APP_DISPATCHER_FILE,
      DELETE_ENV_DISPATCHER_FILE
    ]) {
      generated[dispatcher] = stripAwsDispatcherJob(generated[dispatcher]);
    }
  }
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
