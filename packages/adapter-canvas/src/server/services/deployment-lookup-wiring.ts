import {
  createDeploymentIdentityReader,
  createDeploymentLookup,
  createDeploymentObservationBindings,
  createDeploymentRepository
} from "@radius-project/adapter-shared";
export function deploymentLookupFor(
  execute: Parameters<typeof createDeploymentRepository>[0]["execute"],
  redactDiagnostic: (value: string) => string
) {
  const repository = createDeploymentRepository({ execute, redactDiagnostic });
  return createDeploymentLookup({
    repository,
    readApplicationIdentity: createDeploymentIdentityReader({
      ...createDeploymentObservationBindings({ execute, redactDiagnostic }),
      redactDiagnostic
    }),
    ghOrThrow: (args) => repository.ghOrThrow(args, 12000),
    deployWorkflowFile: "run-rad-commands.yml",
    deleteWorkflowFile: "delete-application.yml",
    maxParallelRecords: 10
  });
}
