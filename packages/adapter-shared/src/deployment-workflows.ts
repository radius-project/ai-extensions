import {
  DEPLOY_AWS_FILE,
  DEPLOY_AZURE_FILE,
  DEPLOY_DISPATCHER_FILE,
  DEPLOY_GCP_FILE,
  DEPLOY_PLUGIN_FILE,
  deployWorkflowFiles,
  isPluginCloudName,
  requireCurrentAwsWorkflows,
  synchronizeWorkflowCandidates,
  type WorkflowCandidate,
  type WorkflowCommitFailure,
  type WorkflowEnvironmentProvider
} from "@radius-project/core";
import {
  createDeploymentTemplates,
  type DeploymentTemplatePorts
} from "./deployment-templates.js";
import { parse } from "yaml";

function workflowRecord(
  value: unknown,
  message = "Invalid deployment workflow contract."
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(message);
  return Object.fromEntries(Object.entries(value));
}

export interface DeploymentWorkflowPorts extends DeploymentTemplatePorts {
  ghOrThrow(args: string[], timeout?: number): Promise<string>;
  readFile(repo: string, path: string, branch: string): Promise<string | null>;
  defaultBranch(repo: string): Promise<string | null>;
  branchHead(repo: string, branch: string): Promise<string | null>;
  commitFile(
    repo: string,
    path: string,
    content: string,
    branch: string,
    message: string
  ): Promise<boolean>;
  environmentProvider(
    repo: string,
    environment: string
  ): Promise<WorkflowEnvironmentProvider>;
  reportDiagnostic(message: string): void;
}

// Teardown runs only after the identity preflight passed. The AWS workflow
// also skips it when its own preflight stopped the run before the control
// plane started.
const TEARDOWN_CONDITIONS = new Set([
  "${{ always() && steps.identity.outcome == 'success' }}",
  "${{ always() && steps.identity.outcome == 'success' && (steps.setup-control-plane.outcome == 'success' || steps.setup-control-plane.outcome == 'failure') }}"
]);

// What the branch's deploy workflows can read. Workflows from before
// per-parameter secrets read secure parameters only from RADIUS_DEPLOY_PARAMS.
export interface DeployWorkflowContract {
  parameterSecrets: boolean;
}

const PARAM_SECRETS_FILE = "${{ steps.param-secrets.outputs.file }}";
// Conditions GitHub applies to a step without `if`.
const IMPLICIT_CONDITIONS = new Set(["success()", "${{ success() }}"]);

// True when the run-rad-commands step at `index` gets its secure parameters
// from the collect step, which must run unconditionally in the same job before
// it. The caller has already checked that the runner has a `with` block.
function readsParameterSecrets(steps: readonly unknown[], index: number) {
  const runner = workflowRecord(steps[index]);
  if (workflowRecord(runner.with)["param-secrets-file"] !== PARAM_SECRETS_FILE)
    return false;
  return steps.slice(0, index).some((value) => {
    const step = workflowRecord(value);
    return (
      step.id === "param-secrets" &&
      step.uses === undefined &&
      (step.if === undefined || IMPLICIT_CONDITIONS.has(String(step.if))) &&
      workflowRecord(step.env ?? {}).RADIUS_SECRETS === "${{ toJSON(secrets) }}"
    );
  });
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// The deploy workflows of clouds behind a switch, by the providers that run them.
const SWITCHED_DEPLOY_FILES: Readonly<
  Record<string, (provider: string) => boolean>
> = {
  [DEPLOY_AWS_FILE]: (provider) => provider === "aws",
  [DEPLOY_GCP_FILE]: (provider) => provider === "gcp",
  [DEPLOY_PLUGIN_FILE]: isPluginCloudName
};

export function createDeploymentWorkflows(
  includeAws: boolean,
  ports: DeploymentWorkflowPorts,
  includeGcp = false,
  includePlugins = false
) {
  const generate = createDeploymentTemplates(ports);
  const files = deployWorkflowFiles(includeAws, includeGcp, includePlugins);
  const routesTo = (jobs: Record<string, unknown>[], file: string) =>
    jobs.filter((job) => job.uses === `./.github/workflows/${file}`);
  // A dispatcher committed before one of these clouds has no job for it. It still
  // deploys Azure, so a branch that declined the update keeps working until an
  // environment saved for that cloud needs the job.
  // A known deploy provider stands in for the environment's saved one.
  const switchedFileUnneeded = async (
    file: string,
    dispatcherJobs: Record<string, unknown>[],
    repo: string,
    environment: string,
    provider = ""
  ) => {
    const runsOn = SWITCHED_DEPLOY_FILES[file];
    return (
      runsOn !== undefined &&
      !routesTo(dispatcherJobs, file).length &&
      !runsOn(provider || (await ports.environmentProvider(repo, environment)))
    );
  };
  const jobsOf = (workflow: Record<string, unknown>) =>
    Object.values(workflowRecord(workflow.jobs)).map((value) =>
      workflowRecord(value)
    );
  async function verifyAppFileInput(
    repo: string,
    branch: string,
    environment: string,
    provider = ""
  ): Promise<DeployWorkflowContract> {
    // Per provider workflow file: whether it reads RADIUS_PARAM_* secrets.
    const reads = new Map<string, boolean>();
    const readWorkflow = async (file: string) => {
      const source = await ports.readFile(
        repo,
        `.github/workflows/${file}`,
        branch
      );
      if (!source?.trim())
        throw new Error(`Cannot read ${file} on "${branch}".`);
      const workflow = workflowRecord(parse(source));
      const trigger =
        file === DEPLOY_DISPATCHER_FILE ? "workflow_dispatch" : "workflow_call";
      const inputError = `${file} must accept the string app_file input in ${trigger}. Update the Radius workflows.`;
      const input = workflowRecord(
        workflowRecord(
          workflowRecord(
            workflowRecord(workflow.on, inputError)[trigger],
            inputError
          ).inputs,
          inputError
        ).app_file,
        inputError
      );
      if (input.type !== "string") throw new Error(inputError);
      const application = workflowRecord(
        workflowRecord(
          workflowRecord(workflowRecord(workflow.on)[trigger]).inputs
        ).application,
        inputError
      );
      if (application.type !== "string")
        throw new Error(
          `${file} must accept the string application input. Update the Radius workflows.`
        );
      return workflow;
    };
    const dispatcher = await readWorkflow(DEPLOY_DISPATCHER_FILE);
    const dispatchInputs = workflowRecord(
      workflowRecord(workflowRecord(dispatcher.on).workflow_dispatch).inputs
    );
    const correlationError =
      "The dispatcher must accept the string correlation_id input and expose it in its run-name. Update the Radius workflows.";
    if (
      workflowRecord(dispatchInputs.correlation_id, correlationError).type !==
        "string" ||
      dispatcher["run-name"] !==
        "Radius - Deploy ${{ inputs.environment }} [radius:v1 app=${{ inputs.application || 'unknown' }}] ${{ inputs.correlation_id }}" ||
      workflowRecord(dispatchInputs.application, correlationError).type !==
        "string"
    )
      throw new Error(correlationError);
    // Every deploy but Azure's sends expected_provider, and GitHub rejects an
    // input the dispatcher doesn't declare. Azure deploys don't send it, so a
    // dispatcher from before the input still deploys Azure.
    const providerInput = dispatchInputs.expected_provider;
    const switched =
      provider === "aws" || provider === "gcp" || isPluginCloudName(provider);
    if (
      switched &&
      !(
        typeof providerInput === "object" &&
        providerInput !== null &&
        "type" in providerInput &&
        providerInput.type === "string"
      )
    )
      throw new Error(
        `The dispatcher must accept the string expected_provider input to deploy to ${provider === "aws" || provider === "gcp" ? provider.toUpperCase() : provider}. Update the Radius workflows.`
      );
    const jobs = jobsOf(dispatcher);
    for (const file of files.slice(1)) {
      const routes = routesTo(jobs, file);
      if (await switchedFileUnneeded(file, jobs, repo, environment)) continue;
      if (
        !routes.length ||
        routes.some(
          (job) =>
            workflowRecord(job.with).app_file !== "${{ inputs.app_file }}" ||
            workflowRecord(job.with).application !==
              "${{ inputs.application || 'unknown' }}"
        )
      )
        throw new Error(`The dispatcher must forward app_file to ${file}.`);
      const provider = await readWorkflow(file);
      const effective = workflowRecord(provider.env).APP_FILE;
      if (
        typeof effective !== "string" ||
        !/^\$\{\{\s*inputs\.app_file\s*\|\|\s*'[A-Za-z0-9._/-]+'\s*\}\}$/.test(
          effective
        )
      )
        throw new Error(`${file} must use app_file as its effective APP_FILE.`);
      const providerJobs = Object.values(workflowRecord(provider.jobs)).map(
        (value) => workflowRecord(value)
      );
      let consumes = false;
      reads.set(file, true);
      for (const job of providerJobs) {
        if (job.env && "APP_FILE" in workflowRecord(job.env))
          throw new Error(`${file} overrides APP_FILE at job scope.`);
        if (!Array.isArray(job.steps)) continue;
        const preflight = workflowRecord(job.steps[1]);
        if (
          preflight.id !== "identity" ||
          typeof preflight.uses !== "string" ||
          !preflight.uses.startsWith(
            "radius-project/ai-extensions/.github/extension/actions/validate-deployment-identity@"
          ) ||
          preflight.if !== undefined ||
          workflowRecord(preflight.with).application !==
            "${{ inputs.application || 'unknown' }}" ||
          workflowRecord(preflight.with)["app-file"] !==
            "${{ env.APP_FILE }}" ||
          workflowRecord(preflight.with)["rad-commands"] !==
            "${{ inputs.rad_commands || vars.RADIUS_RAD_COMMANDS }}"
        )
          throw new Error(
            `${file} must validate declared identity immediately after checkout and before cloud work.`
          );
        for (const [index, value] of job.steps.entries()) {
          const step = workflowRecord(value);
          if (
            typeof step.uses === "string" &&
            step.uses.includes("/actions/teardown@") &&
            !TEARDOWN_CONDITIONS.has(String(step.if))
          )
            throw new Error(
              `${file} must not run teardown after identity preflight refuses.`
            );
          if (step.env && "APP_FILE" in workflowRecord(step.env))
            throw new Error(`${file} overrides APP_FILE at step scope.`);
          if (
            typeof step.uses === "string" &&
            step.uses.startsWith(
              "radius-project/ai-extensions/.github/extension/actions/run-rad-commands@"
            )
          ) {
            if (workflowRecord(step.with)["app-file"] !== "${{ env.APP_FILE }}")
              throw new Error(
                `${file} must pass APP_FILE to the command runner.`
              );
            consumes = true;
            if (!readsParameterSecrets(job.steps, index))
              reads.set(file, false);
          }
        }
      }
      if (!consumes)
        throw new Error(`${file} has no model-aware command runner.`);
    }
    // Every workflow that may run must read the secrets, unless the job that
    // runs is known. An AWS deploy binds the dispatcher to AWS. Otherwise the
    // dispatcher picks the environment's provider, read only when the answer
    // matters.
    const values = [...reads.values()];
    if (values.every(Boolean)) return { parameterSecrets: true };
    if (!values.some(Boolean) || provider === "")
      return { parameterSecrets: false };
    const providerFile: Readonly<Record<string, string>> = {
      azure: DEPLOY_AZURE_FILE,
      aws: DEPLOY_AWS_FILE,
      gcp: DEPLOY_GCP_FILE
    };
    if (switched)
      return {
        parameterSecrets:
          reads.get(providerFile[provider] ?? DEPLOY_PLUGIN_FILE) === true
      };
    const environmentProvider = await ports
      .environmentProvider(repo, environment)
      .catch(() => null);
    if (environmentProvider)
      return {
        parameterSecrets:
          reads.get(providerFile[environmentProvider] ?? DEPLOY_PLUGIN_FILE) ===
          true
      };
    // Guessing could store the values in a format that stays after the
    // read recovers.
    throw new Error(
      `Could not tell which provider "${environment}" deploys with, and the Azure and AWS deploy workflows on "${branch}" read secure parameters differently. Retry the deploy, or commit the current Radius deploy workflows on "${branch}".`
    );
  }
  async function ensureOnBranch(
    repo: string,
    branch: string,
    environment: string,
    log: (message: string) => void,
    onWorkflowWritten: (file: string) => void,
    provider = ""
  ): Promise<void> {
    if (!repo || !branch) return;
    const presence = await Promise.all(
      files.map(async (file) => {
        try {
          return !!(
            await ports.ghOrThrow(
              [
                "api",
                `/repos/${repo}/contents/.github/workflows/${file}?ref=${encodeURIComponent(branch)}`,
                "--jq",
                ".sha"
              ],
              15000
            )
          ).trim();
        } catch {
          // Preserve the preflight presence probe; publication surfaces write failures.
          return false;
        }
      })
    );
    let missing = files.filter((_, index) => !presence[index]);
    // GitHub validates every workflow the dispatcher calls, so a switched
    // cloud's file is needed when the dispatcher is published here or already calls
    // it. When unsure, publish it: a refused write only warns.
    for (const file of Object.keys(SWITCHED_DEPLOY_FILES)) {
      if (!missing.includes(file) || missing.includes(DEPLOY_DISPATCHER_FILE))
        continue;
      const unneeded = await ports
        .readFile(repo, `.github/workflows/${DEPLOY_DISPATCHER_FILE}`, branch)
        .then(
          (source) =>
            !!source?.trim() &&
            switchedFileUnneeded(
              file,
              jobsOf(workflowRecord(parse(source))),
              repo,
              environment,
              provider
            )
        )
        .catch(() => false);
      if (unneeded) missing = missing.filter((other) => other !== file);
    }
    if (missing.length === 0) return;
    log(
      `Publishing deploy workflow(s) to branch "${branch}": ${missing.join(", ")}`
    );
    const generated = await generate(environment, ".radius/app.bicep", {
      includeAws,
      includeGcp,
      includePlugins
    });
    // Providers first: GitHub rejects a dispatcher that references a missing
    // provider, so a failed provider commit must stop before the dispatcher.
    const ordered = [
      ...missing.filter((file) => file !== DEPLOY_DISPATCHER_FILE),
      ...missing.filter((file) => file === DEPLOY_DISPATCHER_FILE)
    ];
    for (const file of ordered) {
      if (
        await ports.commitFile(
          repo,
          `.github/workflows/${file}`,
          generated[file],
          branch,
          `Add Radius deploy workflow (${file}) to ${branch} for worktree-consistent deploy`
        )
      )
        onWorkflowWritten(file);
    }
  }

  async function ensureCurrent(
    repo: string,
    environment: string,
    provider: string,
    only: string[],
    workingBranch = ""
  ): Promise<{
    created: string[];
    updated: string[];
    failed: WorkflowCommitFailure[];
  }> {
    let result: {
      created: string[];
      updated: string[];
      failed: WorkflowCommitFailure[];
    } = {
      created: [],
      updated: [],
      failed: []
    };
    if (!repo || !environment || only.length === 0) return result;
    const log = (message: string) =>
      ports.reportDiagnostic(`[radius workflow-presync] ${repo}: ${message}`);
    try {
      const defaultBranch = await ports.defaultBranch(repo);
      if (!defaultBranch)
        throw new Error(
          "Could not determine the default branch for deployment workflow synchronization."
        );
      const branches = [
        ...new Set([defaultBranch, workingBranch.trim()].filter(Boolean))
      ];
      const generated = await generate(environment, ".radius/app.bicep", {
        includeAws,
        includeGcp,
        includePlugins
      });
      const selected = new Set(only.map((file) => file.split("/").pop()));
      const candidates = new Map<string, WorkflowCandidate[]>();
      for (const [file, content] of Object.entries(generated)) {
        if (selected.has(file))
          candidates.set(`.github/workflows/${file}`, [
            { content, provider: null, environment: null }
          ]);
      }
      const synced = await synchronizeWorkflowCandidates(
        {
          repo,
          branches,
          candidates,
          dispatcherProviders: new Map([
            [DEPLOY_DISPATCHER_FILE, files.slice(1)]
          ]),
          createMissing: true
        },
        {
          readFile: ports.readFile,
          branchExists: async (repository, branch) =>
            !!(await ports.branchHead(repository, branch)),
          commitFile: ports.commitFile,
          log,
          errorMessage
        }
      );
      if (synced.updated.length || synced.created.length)
        log(
          `${[...synced.updated, ...synced.created].join(", ")} before dispatch`
        );
      result = {
        created: [
          ...new Set([...synced.created, ...(synced.registrationPending ?? [])])
        ],
        updated: synced.updated,
        failed: synced.failed
      };
    } catch (error) {
      // Azure retains its logged best-effort sync; AWS additionally requires readback below.
      log(errorMessage(error));
    }
    if (includeAws) {
      await requireCurrentAwsWorkflows(
        { provider, files: only, workingBranch },
        {
          environmentProvider: () =>
            ports.environmentProvider(repo, environment),
          defaultBranch: () => ports.defaultBranch(repo),
          templates: () =>
            generate(environment, ".radius/app.bicep", {
              includeAws,
              includeGcp,
              includePlugins
            }),
          readFile: (path, branch) => ports.readFile(repo, path, branch),
          errorMessage
        }
      );
    }
    return result;
  }
  return { files, generate, ensureOnBranch, ensureCurrent, verifyAppFileInput };
}
