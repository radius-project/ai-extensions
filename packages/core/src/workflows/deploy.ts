import { assertNoUnresolvedPlaceholders, fillTemplate } from "./template.js";
import {
  AWS_EKS_RECIPE_PACK,
  AWS_EKS_RECIPE_PACK_URL,
  GCP_KUBERNETES_RECIPE_PACK,
  RECIPE_PACK_REPO
} from "../modeling/recipe-pack.js";
import { AWS_RADIUS_RELEASE_OVERRIDE } from "./aws-radius-release.js";

// Production builds replace this environment read with the exact source commit
// so fetched templates and every generated composite-action reference agree.
export const RADIUS_REF = process.env.RADIUS_SOURCE_REF || "main";

// The canonical home of the workflow templates in radius-project/ai-extensions.
// Released extensions fetch the source revision baked into their build.
export const RADIUS_WORKFLOW_REPO = "radius-project/ai-extensions";
export const RADIUS_WORKFLOW_DIR = ".github/extension";

// Committed workflow file names. All three are always committed to the target
// repo's .github/workflows/: the dispatcher references both provider workflows
// by path, and the provider is selected at runtime by the dispatcher's `detect`
// job — so both provider files must exist regardless of the environment's cloud.
export const DEPLOY_DISPATCHER_FILE = "run-rad-commands.yml";
export const DEPLOY_AZURE_FILE = "run-rad-commands-azure.yml";
export const DEPLOY_AWS_FILE = "run-rad-commands-aws.yml";
// Committed only while the GCP switch is on. The dispatcher's `gcp` job is
// stripped otherwise, so nothing references it.
export const DEPLOY_GCP_FILE = "run-rad-commands-gcp.yml";
// Every cloud that a Radius plugin adds shares this one. Committed only while
// the plugin cloud switch is on, with the dispatcher's `plugin` job.
export const DEPLOY_PLUGIN_FILE = "run-rad-commands-plugin.yml";

export const DEPLOY_TEMPLATE_VAR_TARGET_CLUSTER_ARCH_MODE =
  "TARGET_CLUSTER_ARCH_MODE";
export const DEPLOY_TEMPLATE_VAR_TARGET_CLUSTER_ARCH_FALLBACK_PLATFORMS =
  "TARGET_CLUSTER_ARCH_FALLBACK_PLATFORMS";
export const DEFAULT_TARGET_CLUSTER_ARCH_MODE = "detect";
export const DEFAULT_TARGET_CLUSTER_ARCH_FALLBACK_PLATFORMS =
  "linux/amd64,linux/arm64";

// GitHub Actions repository variables a repo can set to override the baked-in
// architecture defaults per-environment, without editing the committed workflow.
export const RADIUS_BUILD_ARCH_MODE_VAR = "RADIUS_BUILD_ARCH_MODE";
export const RADIUS_BUILD_PLATFORMS_VAR = "RADIUS_BUILD_PLATFORMS";

export type DeployWorkflowFiles = Record<string, string>;
export type DeployWorkflowTemplateVars = Record<string, string>;

export interface DeployWorkflowOptions {
  templateVars?: DeployWorkflowTemplateVars;
}

// Build a GitHub Actions expression that reads an override repository variable
// and falls back to a baked-in default: `${{ vars.<NAME> || '<default>' }}`.
function ghVarWithDefault(varName: string, fallback: string): string {
  return `\${{ vars.${varName} || '${fallback}' }}`;
}

export function defaultDeployTemplateVars(): DeployWorkflowTemplateVars {
  return {
    [DEPLOY_TEMPLATE_VAR_TARGET_CLUSTER_ARCH_MODE]: ghVarWithDefault(
      RADIUS_BUILD_ARCH_MODE_VAR,
      DEFAULT_TARGET_CLUSTER_ARCH_MODE
    ),
    [DEPLOY_TEMPLATE_VAR_TARGET_CLUSTER_ARCH_FALLBACK_PLATFORMS]:
      ghVarWithDefault(
        RADIUS_BUILD_PLATFORMS_VAR,
        DEFAULT_TARGET_CLUSTER_ARCH_FALLBACK_PLATFORMS
      )
  };
}

/**
 * Build the application-deploy GitHub Actions workflows, mirroring the
 * composite-action structure of radius-project/ai-extensions.
 *
 * Returns the three files that get committed to the target repo's
 * `.github/workflows/`: the unified `run-rad-commands.yml` dispatcher plus the
 * reusable `run-rad-commands-azure.yml` / `run-rad-commands-aws.yml` provider
 * workflows. The provider-agnostic phases live in composite actions referenced
 * from `radius-project/ai-extensions@{{RADIUS_REF}}` and are never copied here. Core
 * always fills the reserved `{{ENV}}`, `{{APP_FILE}}`, `{{RADIUS_REF}}`,
 * `{{AWS_EKS_RECIPE_PACK_URL}}`, `{{AWS_EKS_RECIPE_PACK_REF}}`, and
 * `{{AWS_RADIUS_RELEASE_OVERRIDE}}` placeholders. It also fills the architecture-aware
 * `{{TARGET_CLUSTER_ARCH_MODE}}` and
 * `{{TARGET_CLUSTER_ARCH_FALLBACK_PLATFORMS}}` placeholders with runtime
 * GitHub-variable defaults. Callers may also supply additional
 * `{{UPPER_SNAKE}}` template vars for upstream workflow features that this repo
 * needs to thread through, and may override the architecture defaults.
 *
 * `templates` maps the committed file name to the raw template body fetched
 * from `radius-project/ai-extensions`. The caller must supply all three files;
 * there is no bundled fallback, so a missing file is a hard error. The GCP
 * provider workflow is generated only when its template is supplied, and core
 * then also fills `{{GCP_KUBERNETES_RECIPE_PACK_REPO}}` and
 * `{{GCP_KUBERNETES_RECIPE_PACK_REF}}`.
 */
export function generateDeployWorkflow(
  env: string,
  appFile: string,
  templates: DeployWorkflowFiles,
  options: DeployWorkflowOptions = {}
): DeployWorkflowFiles {
  const pick = (file: string): string => {
    const body = templates[file];
    if (!body) {
      throw new Error(
        `Missing deploy template "${file}". Templates must be fetched from ${RADIUS_WORKFLOW_REPO}/${RADIUS_WORKFLOW_DIR} at "${RADIUS_REF}".`
      );
    }
    return body;
  };
  const templateVars: DeployWorkflowTemplateVars = {
    ...defaultDeployTemplateVars(),
    ...(options.templateVars || {}),
    ENV: env,
    APP_FILE: appFile,
    RADIUS_REF,
    AWS_EKS_RECIPE_PACK_URL,
    AWS_EKS_RECIPE_PACK_REF: AWS_EKS_RECIPE_PACK.ref,
    AWS_RADIUS_RELEASE_OVERRIDE,
    GCP_KUBERNETES_RECIPE_PACK_REPO: RECIPE_PACK_REPO,
    GCP_KUBERNETES_RECIPE_PACK_REF: GCP_KUBERNETES_RECIPE_PACK.ref
  };
  const fill = (file: string): string => fillTemplate(pick(file), templateVars);
  const files: DeployWorkflowFiles = {
    [DEPLOY_DISPATCHER_FILE]: fill(DEPLOY_DISPATCHER_FILE),
    [DEPLOY_AZURE_FILE]: fill(DEPLOY_AZURE_FILE),
    [DEPLOY_AWS_FILE]: fill(DEPLOY_AWS_FILE)
  };
  for (const file of [DEPLOY_GCP_FILE, DEPLOY_PLUGIN_FILE]) {
    if (templates[file]) files[file] = fill(file);
  }
  for (const [file, body] of Object.entries(files)) {
    assertNoUnresolvedPlaceholders(body, `deploy workflow "${file}"`);
  }
  return files;
}
