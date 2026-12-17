// The rules deploy uses to generate a value for each parameter that has none.
// validate-bicep.mjs applies them to the compiled model, so a model that
// passes the check is one deploy can fill. The plugin build bundles this file
// with its imports.
export {
  WORKFLOW_MANAGED_PARAMS,
  parseBicepParams,
  planGeneratedValue
} from "../../../../../packages/core/src/deployment-parameters.ts";
