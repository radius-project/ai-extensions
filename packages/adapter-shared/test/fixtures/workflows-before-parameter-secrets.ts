import { readFileSync } from "node:fs";
import {
  DEPLOY_AWS_FILE,
  DEPLOY_AZURE_FILE,
  DEPLOY_DISPATCHER_FILE
} from "@radius-project/core";

// The deploy workflow templates and command action exactly as they shipped at
// 0ba37fbf, before per-parameter secrets. They read secure parameters only
// from RADIUS_DEPLOY_PARAMS. A branch that declined the workflow update still
// runs these.
const read = (path: string): string =>
  readFileSync(
    new URL(`./workflows-before-parameter-secrets/${path}`, import.meta.url),
    "utf8"
  );

export const workflowsBeforeParameterSecrets: Readonly<Record<string, string>> =
  {
    [DEPLOY_DISPATCHER_FILE]: read(DEPLOY_DISPATCHER_FILE),
    [DEPLOY_AZURE_FILE]: read(DEPLOY_AZURE_FILE),
    [DEPLOY_AWS_FILE]: read(DEPLOY_AWS_FILE)
  };

export const commandActionBeforeParameterSecrets = new URL(
  "./workflows-before-parameter-secrets/actions/run-rad-commands/",
  import.meta.url
);
