import { assertNoUnresolvedPlaceholders, fillTemplate } from "./template.js";
import { isPluginCloudName } from "../platforms/plugin-cloud.js";
import { RADIUS_REF } from "./deploy.js";
import { AWS_RADIUS_RELEASE_OVERRIDE } from "./aws-radius-release.js";

// Release builds replace this environment read with their exact source commit.
// Source and live-test runs may override it to validate another revision.
export const DELETE_RADIUS_REF = process.env.RADIUS_DELETE_REF || RADIUS_REF;

// Committed delete-workflow file names. The application-delete dispatcher plus
// its reusable provider workflows are committed to the target repo's
// `.github/workflows/`. The dispatcher references both provider files by path
// and the provider is chosen at runtime by its `detect` job, so both must exist.
export const DELETE_APP_DISPATCHER_FILE = "delete-application.yml";
export const DELETE_AZURE_FILE = "delete-azure.yml";
export const DELETE_AWS_FILE = "delete-aws.yml";
// The environment-delete dispatcher. Unlike the application-delete dispatcher
// (which reuses the upstream `delete-azure.yml` provider), the environment-delete
// flow uses its own provider workflow — `delete-environment-azure.yml`, below —
// so it can carry the ai-extensions-owned "no deployed applications" guard step
// (issue #303). Both files are static assets in radius-project/ai-extensions
// (`.github/extension/`), not fetched from radius-project/radius.
export const DELETE_ENV_DISPATCHER_FILE = "delete-environment.yml";
// The environment-delete Azure provider workflow. Static, ai-extensions-owned,
// and committed alongside the environment dispatcher.
export const DELETE_ENV_AZURE_FILE = "delete-environment-azure.yml";
// The environment-delete AWS provider workflow, carrying the same guard.
export const DELETE_ENV_AWS_FILE = "delete-environment-aws.yml";
// The GCP provider workflows, committed only while the GCP switch is on.
export const DELETE_GCP_FILE = "delete-gcp.yml";
export const DELETE_ENV_GCP_FILE = "delete-environment-gcp.yml";
// The provider workflows of every plugin cloud, committed only while the plugin
// cloud switch is on.
export const DELETE_PLUGIN_FILE = "delete-plugin.yml";
export const DELETE_ENV_PLUGIN_FILE = "delete-environment-plugin.yml";

/** The provider workflow that deletes an application from `provider`. */
export function deleteApplicationProviderFile(provider: string): string {
  return isPluginCloudName(provider) ? DELETE_PLUGIN_FILE : (
      `delete-${provider}.yml`
    );
}

/**
 * The value the application-delete dispatcher takes for an approved provider.
 * It refuses a name it doesn't know, so a plugin cloud's name has a prefix.
 */
export function approvedDeleteProvider(provider: string): string {
  return isPluginCloudName(provider) ? `plugin-${provider}` : provider;
}

// The exact name of the guard step inside `delete-environment-azure.yml` that
// fails when applications are still deployed to the environment. The canvas
// extension matches on this step name (via the Actions run's jobs/steps) to tell
// an apps-still-deployed failure apart from any other delete failure, so it must
// stay byte-identical to the `- name:` in the static workflow file.
export const DELETE_ENV_GUARD_STEP_NAME =
  "Guard - environment has no deployed applications";

export type DeleteWorkflowFiles = Record<string, string>;

/**
 * Build the delete GitHub Actions workflows, mirroring the composite-action
 * structure of radius-project/ai-extensions.
 *
 * Returns the files committed to the target repo's `.github/workflows/`: the
 * `delete-application.yml` and `delete-environment.yml` dispatchers plus the
 * reusable provider workflows — `delete-azure.yml` / `delete-aws.yml` for the
 * application-delete path and `delete-environment-azure.yml` /
 * `delete-environment-aws.yml` for the
 * environment-delete path. The dispatchers only fill `{{ENV}}` (the dispatch
 * default); the provider workflows also pin their composite actions to
 * `{{RADIUS_REF}}`, and the AWS ones fill `{{AWS_RADIUS_RELEASE_OVERRIDE}}`.
 *
 * `templates` maps the committed file name to the raw template body fetched
 * from `radius-project/ai-extensions`. The caller must supply every file;
 * there is no fallback, so a missing file is a hard error. The GCP provider
 * workflows are generated only when their templates are supplied.
 */
export function generateDeleteWorkflow(
  env: string,
  templates: DeleteWorkflowFiles,
  sourceRevision = DELETE_RADIUS_REF
): DeleteWorkflowFiles {
  const pick = (file: string): string => {
    const body = templates[file];
    if (!body) {
      throw new Error(
        `Missing delete template "${file}". Templates must be fetched from radius-project/ai-extensions/.github/extension at "${sourceRevision}".`
      );
    }
    return body;
  };
  const files: DeleteWorkflowFiles = {
    [DELETE_APP_DISPATCHER_FILE]: fillTemplate(
      pick(DELETE_APP_DISPATCHER_FILE),
      { ENV: env }
    ),
    [DELETE_ENV_DISPATCHER_FILE]: fillTemplate(
      pick(DELETE_ENV_DISPATCHER_FILE),
      { ENV: env }
    ),
    [DELETE_ENV_AZURE_FILE]: fillTemplate(pick(DELETE_ENV_AZURE_FILE), {
      ENV: env,
      RADIUS_REF: sourceRevision
    }),
    [DELETE_AZURE_FILE]: fillTemplate(pick(DELETE_AZURE_FILE), {
      ENV: env,
      RADIUS_REF: sourceRevision
    }),
    [DELETE_ENV_AWS_FILE]: fillTemplate(pick(DELETE_ENV_AWS_FILE), {
      ENV: env,
      RADIUS_REF: sourceRevision,
      AWS_RADIUS_RELEASE_OVERRIDE
    }),
    [DELETE_AWS_FILE]: fillTemplate(pick(DELETE_AWS_FILE), {
      ENV: env,
      RADIUS_REF: sourceRevision,
      AWS_RADIUS_RELEASE_OVERRIDE
    })
  };
  for (const file of [
    DELETE_GCP_FILE,
    DELETE_ENV_GCP_FILE,
    DELETE_PLUGIN_FILE,
    DELETE_ENV_PLUGIN_FILE
  ]) {
    if (templates[file])
      files[file] = fillTemplate(templates[file], {
        ENV: env,
        RADIUS_REF: sourceRevision
      });
  }
  for (const [file, body] of Object.entries(files)) {
    assertNoUnresolvedPlaceholders(body, `delete workflow "${file}"`);
  }
  return files;
}

// Re-export so callers can pin template fetches to the same ref.
export { RADIUS_REF };
