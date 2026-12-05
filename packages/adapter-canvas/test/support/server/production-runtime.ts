import {
  createProductionCanvasServerRuntime,
  type ProductionCanvasServerRuntimeOptions
} from "../../../src/server.js";
import { createProductionGitHubAccountContext } from "../../../src/runtime/production-github-account-context.js";
import { createTestDeploymentRuntime } from "./deployment-runtime.js";
import { createTestMutationClaims } from "./mutation-claims.js";

export function createTestCanvasServerRuntime(
  options: Omit<
    ProductionCanvasServerRuntimeOptions,
    | "accountContext"
    | "awsEnabled"
    | "deploymentRuntime"
    | "applicationDeleteRecovery"
    | "reserveDeploymentMutation"
  > &
    Partial<
      Pick<
        ProductionCanvasServerRuntimeOptions,
        | "accountContext"
        | "awsEnabled"
        | "deploymentRuntime"
        | "applicationDeleteRecovery"
        | "reserveDeploymentMutation"
      >
    >
) {
  const mutations = createTestMutationClaims();
  const reserveMutation =
    options.reserveDeploymentMutation ?? mutations.reserveDeploymentMutation;
  return createProductionCanvasServerRuntime({
    ...options,
    // Tests see what users see unless they turn the AWS switch on.
    awsEnabled: options.awsEnabled ?? false,
    deploymentRuntime:
      options.deploymentRuntime ??
      createTestDeploymentRuntime({ reserveMutation }),
    applicationDeleteRecovery:
      options.applicationDeleteRecovery ?? mutations.applicationDeleteRecovery,
    reserveDeploymentMutation: reserveMutation,
    accountContext:
      options.accountContext ?? createProductionGitHubAccountContext(),
    get environmentOperationRunner() {
      return options.environmentOperationRunner;
    },
    serverDependencies: {
      preferredPort: async () => 0,
      prepareIdentity: () => {},
      ...options.serverDependencies
    }
  });
}
