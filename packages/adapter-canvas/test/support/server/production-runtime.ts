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
    | "awsEnabled"
    | "deploymentRuntime"
    | "applicationDeleteRecovery"
    | "reserveDeploymentMutation"
  > &
    Partial<
      Pick<
        ProductionCanvasServerRuntimeOptions,
        | "environment"
        | "accountContext"
        | "awsEnabled"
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
      awsEnabled: options.awsEnabled ?? false,
      invalidateEnvironmentListing: invalidateEnvironmentListCache,
      get environmentOperationRunner() {
        return options.environmentOperationRunner;
      }
    });
  return {
    ...createProductionCanvasServerRuntime({
      ...options,
      // Off unless a test turns it on, so the rollback path, AWS off, stays
      // covered. Suites that test AWS turn it on.
      awsEnabled: options.awsEnabled ?? false,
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
