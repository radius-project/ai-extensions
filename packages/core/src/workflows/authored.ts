import { VERIFY_WORKFLOW_PATH } from "../setup-workflow-publication.js";
import {
  DELETE_APP_DISPATCHER_FILE,
  DELETE_AWS_FILE,
  DELETE_AZURE_FILE,
  DELETE_ENV_AWS_FILE,
  DELETE_ENV_AZURE_FILE,
  DELETE_ENV_DISPATCHER_FILE,
  DELETE_ENV_GCP_FILE,
  DELETE_ENV_PLUGIN_FILE,
  DELETE_GCP_FILE,
  DELETE_PLUGIN_FILE
} from "./delete.js";
import {
  DEPLOY_AWS_FILE,
  DEPLOY_AZURE_FILE,
  DEPLOY_DISPATCHER_FILE,
  DEPLOY_GCP_FILE,
  DEPLOY_PLUGIN_FILE
} from "./deploy.js";

// Removed from target repos so it cannot double-trigger beside the dispatcher.
export const LEGACY_DEPLOY_WORKFLOW_FILE = "radius-deploy.yml";

// Every workflow path Radius writes into a user's repository, including the
// legacy one it removes. Radius rewrites these to match its templates, so a
// change to one of them is not a change to the application.
export const RADIUS_AUTHORED_WORKFLOW_PATHS: readonly string[] = [
  VERIFY_WORKFLOW_PATH,
  ...[
    DEPLOY_DISPATCHER_FILE,
    DEPLOY_AZURE_FILE,
    DEPLOY_AWS_FILE,
    DEPLOY_GCP_FILE,
    DEPLOY_PLUGIN_FILE,
    DELETE_APP_DISPATCHER_FILE,
    DELETE_AZURE_FILE,
    DELETE_AWS_FILE,
    DELETE_GCP_FILE,
    DELETE_PLUGIN_FILE,
    DELETE_ENV_DISPATCHER_FILE,
    DELETE_ENV_AZURE_FILE,
    DELETE_ENV_AWS_FILE,
    DELETE_ENV_GCP_FILE,
    DELETE_ENV_PLUGIN_FILE,
    LEGACY_DEPLOY_WORKFLOW_FILE
  ].map((file) => `.github/workflows/${file}`)
];
