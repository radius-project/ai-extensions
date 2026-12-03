import { randomUUID } from "node:crypto";
import {
  createProductionDeploymentRuntime as createSharedDeploymentRuntime,
  createDeploymentRepository,
  type ProductionDeploymentPorts
} from "@radius-project/adapter-shared";
import {
  cliExec,
  createSelectedGhExecutor,
  ghCommandCredentialSource,
  redactGhCredentials
} from "../gh.js";
import { resolveGhCommandPresentation } from "../gh-command-resolution.js";
import { createDeploymentDelivery } from "../server/services/deployment-delivery.js";
import {
  createCanvasDeleteAdmissionStore,
  readDeleteRepository,
  reconcilePendingApplicationDelete
} from "../server/services/guarded-application-delete.js";

export function createProductionDeploymentRuntime(options: {
  awsEnabled: boolean;
  delivery?: ProductionDeploymentPorts["delivery"];
  deleteAdmissionStore?: ReturnType<typeof createCanvasDeleteAdmissionStore>;
}) {
  const delivery = createDeploymentDelivery(options.delivery);
  const store =
    options.deleteAdmissionStore ?? createCanvasDeleteAdmissionStore();
  const repository = createDeploymentRepository({
    execute: cliExec,
    redactDiagnostic: redactGhCredentials
  });
  const runtime = createSharedDeploymentRuntime({
    awsEnabled: options.awsEnabled,
    execute: cliExec,
    ghCommandPresentation: resolveGhCommandPresentation(),
    readProcessEnv: () => process.env,
    ghCredentialSource: ghCommandCredentialSource,
    redactDiagnostic: redactGhCredentials,
    reportDiagnostic: (message) => console.error(message),
    now: () => Date.now(),
    id: randomUUID,
    sleep: (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)),
    beforeDeploymentLookup: async (repo, environment) => {
      const { id } = await readDeleteRepository(repo, async (path) => {
        const result = await repository.readJson(path);
        if (!result.ok)
          throw new Error(
            "Could not verify the repository for pending Radius deletions."
          );
        return result.json;
      });
      const pending = await store.read({
        host: "github.com",
        repositoryId: id,
        environment
      });
      if (!pending) return;
      const executor = await createSelectedGhExecutor(pending.record.account);
      if (
        !(await reconcilePendingApplicationDelete(
          store,
          repo,
          id,
          environment,
          executor
        ))
      )
        throw new Error(
          "An earlier Radius application deletion has not reached a verified terminal outcome."
        );
    },
    delivery: delivery.ports
  });
  return {
    ...runtime,
    setDeployRepairHandoff: delivery.setDeployRepairHandoff,
    setDeployFailureNotice: delivery.setDeployFailureNotice
  };
}
