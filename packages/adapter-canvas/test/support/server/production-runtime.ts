import {
  createProductionEnvironmentBinding,
  type ProductionEnvironmentBindingOptions
} from "../../../src/runtime/production-environment-binding.js";
import {
  createProductionCanvasServerRuntime,
  invalidateEnvironmentListCache,
  type ProductionCanvasServerRuntimeOptions
} from "../../../src/server.js";
import { createProductionGitHubAccountContext } from "../../../src/runtime/production-github-account-context.js";
import { createTestDeploymentRuntime } from "./deployment-runtime.js";
import { createTestMutationClaims } from "./mutation-claims.js";

export function createTestCanvasServerRuntime(
  options: Omit<
    ProductionCanvasServerRuntimeOptions,
    | "environment"
    | "accountContext"
    | "deploymentRuntime"
    | "applicationDeleteRecovery"
    | "reserveDeploymentMutation"
  > &
    Partial<
      Pick<
        ProductionCanvasServerRuntimeOptions,
        | "environment"
        | "accountContext"
        | "deploymentRuntime"
        | "applicationDeleteRecovery"
        | "reserveDeploymentMutation"
      >
    > &
    Pick<ProductionEnvironmentBindingOptions, "environmentOperationRunner">
) {
  const mutations = createTestMutationClaims();
  const reserveMutation =
    options.reserveDeploymentMutation ?? mutations.reserveDeploymentMutation;
  const accountContext =
    options.accountContext ?? createProductionGitHubAccountContext();
  const environment =
    options.environment ??
    createProductionEnvironmentBinding({
      ...options,
      accountContext,
      invalidateEnvironmentListing: invalidateEnvironmentListCache,
      get environmentOperationRunner() {
        return options.environmentOperationRunner;
      }
    });
  return {
    ...createProductionCanvasServerRuntime({
      ...options,
      deploymentRuntime:
        options.deploymentRuntime ??
        createTestDeploymentRuntime({ reserveMutation }),
      applicationDeleteRecovery:
        options.applicationDeleteRecovery ??
        mutations.applicationDeleteRecovery,
      reserveDeploymentMutation: reserveMutation,
      accountContext,
      environment,
      serverDependencies: {
        preferredPort: async () => 0,
        prepareIdentity: () => {},
        ...options.serverDependencies
      }
    }),
    environmentBinding: environment
  };
}
