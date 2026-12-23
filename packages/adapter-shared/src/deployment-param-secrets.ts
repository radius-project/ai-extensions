import {
  BARE_GH_COMMAND_PRESENTATION,
  displayGhCommand,
  redactCredentials
} from "@radius-project/core";
import type {
  DeployCommandOptions,
  DeployCommandResult
} from "./deployment-dispatch.js";

// Each generated @secure() parameter is stored as its own environment secret,
// so a later deploy can add a parameter without reading the others back (a
// GitHub secret can't be read). The deploy workflow passes these only to the
// secure parameters the template declares.
export const DEPLOY_PARAM_SECRET_PREFIX = "RADIUS_PARAM_";

// A create-only environment variable that lets one deploy at a time create
// parameter secrets. GitHub answers 409 when the variable already exists.
export const DEPLOY_PARAM_LOCK_VARIABLE = "RADIUS_PARAM_LOCK";

// The single JSON secret older deploy workflows read secure parameters from.
export const LEGACY_DEPLOY_PARAMS_SECRET = "RADIUS_DEPLOY_PARAMS";

// A deploy that holds the lock finishes in seconds. A lock held longer
// belongs to a deploy that stopped. It is never taken over automatically:
// GitHub has no compare-and-delete, so two deploys taking over the same lock
// could both write.
export const DEPLOY_PARAM_LOCK_WAIT_MS = 120_000;
export const DEPLOY_PARAM_LOCK_POLL_MS = 5_000;

// GitHub stores secret names in upper case, so the name ignores the
// parameter's case.
export function deployParamSecretName(parameter: string): string {
  return DEPLOY_PARAM_SECRET_PREFIX + parameter.toUpperCase();
}

// Two secure parameters that differ only by case would share one secret.
export function findDeployParamSecretCollision(
  parameters: readonly string[]
): { secret: string; parameters: [string, string] } | null {
  const seen = new Map<string, string>();
  for (const parameter of parameters) {
    const secret = deployParamSecretName(parameter);
    const other = seen.get(secret);
    if (other !== undefined && other !== parameter)
      return { secret, parameters: [other, parameter] };
    seen.set(secret, parameter);
  }
  return null;
}

export interface DeployParamSecretDependencies {
  id(): string;
  runGh(
    args: string[],
    options?: DeployCommandOptions
  ): Promise<DeployCommandResult>;
  runGhWithStdin(
    args: string[],
    stdin: string,
    options?: DeployCommandOptions
  ): Promise<DeployCommandResult>;
  readProcessEnv(): NodeJS.ProcessEnv;
  sleep(ms: number): Promise<void>;
}

export interface DeployParamSecretRequest {
  repo: string;
  environment: string;
  // The branch whose workflows the deploy runs, named in messages.
  branch: string;
  // Whether those workflows read RADIUS_PARAM_* secrets. Workflows from before
  // them read secure parameters only from RADIUS_DEPLOY_PARAMS.
  parameterSecrets: boolean;
  // Generated values keyed by parameter name. Only the ones the environment
  // doesn't have yet are stored.
  secretParams: Readonly<Record<string, string>>;
  // Secure parameters deploy can't generate, each with the reason. The deploy
  // stops unless the environment already stores each one.
  unsatisfied?: Readonly<Record<string, string>>;
  log(message: string): void;
  assertCurrent(): void;
}

// A refusal to write, reported to the user as is.
class Refusal extends Error {}

// gh reports an HTTP error as "HTTP <status>: …" (cli/go-gh pkg/api/errors.go).
const REJECTED = /\bHTTP 4\d\d\b/;

const reason = (result: DeployCommandResult): string =>
  redactCredentials(result.stderr).trim() || "unknown error";

const environmentPath = (repo: string, environment: string): string =>
  `/repos/${repo}/environments/${encodeURIComponent(environment)}`;

const accountHint = (dependencies: DeployParamSecretDependencies): string => {
  const env = dependencies.readProcessEnv();
  return env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() ?
      " The Copilot session token may not be allowed to write this repository's environment secrets and variables; pick the GitHub account to act as in the Create Environment dialog, then retry."
    : "";
};

// The environment's secret names, upper case. A failed read is an error, never
// "absent": treating it as absent would write a new value over one a deploy
// already used.
async function listSecretNames(
  dependencies: DeployParamSecretDependencies,
  request: DeployParamSecretRequest
): Promise<Set<string>> {
  const result = await dependencies.runGh([
    "api",
    `${environmentPath(request.repo, request.environment)}/secrets?per_page=100`,
    "--jq",
    ".secrets[].name"
  ]);
  request.assertCurrent();
  if (result.code !== 0)
    throw new Error(
      `Could not list the secrets on environment "${request.environment}": ${reason(result)}. Retry the deploy.`
    );
  return new Set(
    result.stdout
      .split("\n")
      .map((name) => name.trim().toUpperCase())
      .filter(Boolean)
  );
}

// Stores the secure parameters the environment doesn't have yet, in the form
// the branch's workflows read: one RADIUS_PARAM_<NAME> secret each, or, for
// workflows from before those, RADIUS_DEPLOY_PARAMS when it is absent, as
// deploy did before. Never changes a stored value. Resolves to a failure
// message, or null.
export async function provisionDeployParamSecrets(
  dependencies: DeployParamSecretDependencies,
  request: DeployParamSecretRequest
): Promise<string | null> {
  const { repo, environment, branch, log, assertCurrent } = request;
  const environmentUrl = environmentPath(repo, environment);
  const lockPath = `${environmentUrl}/variables/${DEPLOY_PARAM_LOCK_VARIABLE}`;
  const names = Object.keys(request.secretParams);
  const unsatisfied = Object.entries(request.unsatisfied ?? {});
  const legacy = !request.parameterSecrets;
  const missingParameter = (parameter: string) =>
    `The deploy would fail for a missing required parameter (${parameter}), so it was not started.`;
  const wanted =
    legacy ?
      [
        {
          label: names.join(", "),
          secret: LEGACY_DEPLOY_PARAMS_SECRET,
          value: JSON.stringify(request.secretParams),
          consequence: missingParameter(names.join(", "))
        }
      ]
    : [
        // Written first. Canvas versions from before parameter secrets check
        // only whether RADIUS_DEPLOY_PARAMS exists, and would otherwise write
        // new values into it that win over the stored ones in every later
        // deploy. With `{}` they write nothing, and their deploy fails for the
        // missing parameter instead.
        {
          label: `${LEGACY_DEPLOY_PARAMS_SECRET} marker`,
          secret: LEGACY_DEPLOY_PARAMS_SECRET,
          value: "{}",
          consequence:
            "Without it, a Radius version from before parameter secrets would replace this environment's stored values, so the deploy was not started."
        },
        ...names.map((parameter) => ({
          label: parameter,
          secret: deployParamSecretName(parameter),
          value: request.secretParams[parameter],
          consequence: missingParameter(parameter)
        }))
      ];
  const updateHint = `update the Radius deploy workflows on branch "${branch}" (commit the current templates, using a pull request if the branch is protected), then retry.`;
  const cannotGenerate = (parameter: string, problem: string): string =>
    `Deploy can't generate a value for the secure parameter "${parameter}": ${problem}.`;
  const storeYourself = (parameter: string): string => {
    const secret = deployParamSecretName(parameter);
    const command = displayGhCommand(BARE_GH_COMMAND_PRESENTATION, [
      "secret",
      "set",
      secret,
      "--env",
      environment,
      "--repo",
      repo
    ]);
    return `Store a value that meets its rules as the environment secret ${secret} (${command}), or fix the parameter's rules in the model, then retry.`;
  };

  // Leaves the lock set: GitHub may still store the value, and another deploy
  // must not store a different one meanwhile. GitHub ends any REST request
  // after 10 seconds, so a minute later it has settled:
  // https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api#timeouts
  const uncertain = (secrets: string, cause: string): string =>
    `Creating ${secrets} on environment "${environment}" did not finish cleanly (${cause}), so it may still be stored. ` +
    `${DEPLOY_PARAM_LOCK_VARIABLE} stays set so no other deploy stores a different value. ` +
    `Wait a minute, delete the ${DEPLOY_PARAM_LOCK_VARIABLE} variable in the environment's settings, then retry.`;

  // Every value is already stored. For workflows that read only
  // RADIUS_DEPLOY_PARAMS, that secret can't be read or changed here.
  const nothingToWrite = (): null => {
    if (legacy)
      log(
        `⚠ The deploy workflows on branch "${branch}" read secure parameters only from ${LEGACY_DEPLOY_PARAMS_SECRET}, which can't be changed here. If the deploy fails for a missing parameter (${[...names, ...unsatisfied.map(([name]) => name)].join(", ")}), ${updateHint}`
      );
    return null;
  };

  const call = async (args: string[]): Promise<DeployCommandResult> => {
    const result = await dependencies.runGh(args);
    assertCurrent();
    return result;
  };

  const missing = async (): Promise<typeof wanted> => {
    const present = await listSecretNames(dependencies, request);
    // A new RADIUS_DEPLOY_PARAMS would win over these in every later deploy,
    // replacing a stored value.
    const stored =
      legacy && !present.has(LEGACY_DEPLOY_PARAMS_SECRET) ?
        names.filter((name) => present.has(deployParamSecretName(name)))
      : [];
    if (stored.length > 0)
      throw new Refusal(
        `The deploy workflows on branch "${branch}" can't read the secrets this environment stores for ${stored.join(", ")}. To deploy, ${updateHint}`
      );
    // Without a stored value, the deploy would fail for the missing parameter.
    const refusals =
      legacy ?
        present.has(LEGACY_DEPLOY_PARAMS_SECRET) ?
          []
        : unsatisfied.map(
            ([parameter, problem]) =>
              `${cannotGenerate(parameter, problem)} The deploy workflows on branch "${branch}" read secure parameters only from ${LEGACY_DEPLOY_PARAMS_SECRET}, so fix the parameter's rules in the model, or ${updateHint}`
          )
      : unsatisfied
          .filter(
            ([parameter]) => !present.has(deployParamSecretName(parameter))
          )
          .map(
            ([parameter, problem]) =>
              `${cannotGenerate(parameter, problem)} ${storeYourself(parameter)}`
          );
    if (refusals.length > 0)
      throw new Refusal(`${refusals.join(" ")} The deploy was not started.`);
    return wanted.filter(({ secret }) => !present.has(secret));
  };

  const readLock = async (
    run: (args: string[]) => Promise<DeployCommandResult>
  ): Promise<string | null> => {
    const result = await run(["api", lockPath, "--jq", ".value"]);
    if (result.code === 0) return result.stdout.trim();
    if (/HTTP 404/.test(result.stderr)) return null;
    throw new Error(
      `Could not read ${DEPLOY_PARAM_LOCK_VARIABLE} on environment "${environment}": ${reason(result)}. Retry the deploy.`
    );
  };
  const lockHolder = () => readLock(call);

  // Resolves to true once we hold the lock, or false when another deploy
  // stored every missing parameter while we waited.
  const acquire = async (token: string): Promise<boolean> => {
    let waited = 0;
    let freeRetries = 3;
    let announced = false;
    for (;;) {
      const created = await call([
        "api",
        "-X",
        "POST",
        `${environmentUrl}/variables`,
        "-f",
        `name=${DEPLOY_PARAM_LOCK_VARIABLE}`,
        "-f",
        `value=${token}`
      ]);
      if (created.code === 0) return true;
      // A timed-out create may still have landed.
      const current = await lockHolder();
      if (current === token) return true;
      if (current === null) {
        if (!/HTTP 409/.test(created.stderr) || --freeRetries <= 0)
          throw new Error(
            `Could not create ${DEPLOY_PARAM_LOCK_VARIABLE} on environment "${environment}": ${reason(created)}.` +
              (/\bHTTP 422\b/.test(created.stderr) ?
                " GitHub allows 100 variables per environment. If the environment is full, remove one it doesn't use, then retry."
              : accountHint(dependencies))
          );
        continue;
      }
      if ((await missing()).length === 0) return false;
      if (waited >= DEPLOY_PARAM_LOCK_WAIT_MS)
        throw new Error(
          `Another deploy to "${environment}" has been creating parameter secrets for over ${DEPLOY_PARAM_LOCK_WAIT_MS / 60_000} minutes. If no other deploy to "${environment}" is running, delete the ${DEPLOY_PARAM_LOCK_VARIABLE} variable in the environment's settings, then retry.`
        );
      if (!announced) {
        log(
          `Waiting for another deploy to "${environment}" to finish creating parameter secrets...`
        );
        announced = true;
      }
      await dependencies.sleep(DEPLOY_PARAM_LOCK_POLL_MS);
      assertCurrent();
      waited += DEPLOY_PARAM_LOCK_POLL_MS;
    }
  };

  // Runs even after a cancelled deploy, so it doesn't check for cancellation.
  const release = async (token: string): Promise<void> => {
    try {
      if ((await readLock((args) => dependencies.runGh(args))) !== token)
        return;
      const removed = await dependencies.runGh([
        "api",
        "-X",
        "DELETE",
        lockPath
      ]);
      if (removed.code !== 0)
        log(
          `⚠ Could not remove ${DEPLOY_PARAM_LOCK_VARIABLE} on "${environment}": ${reason(removed)}. Delete it in the environment's settings, or later deploys that add a parameter will wait for it.`
        );
    } catch (error) {
      log(
        `⚠ Could not remove ${DEPLOY_PARAM_LOCK_VARIABLE} on "${environment}": ${error instanceof Error ? error.message : String(error)}`
      );
    }
  };

  let initial: typeof wanted;
  try {
    initial = await missing();
  } catch (error) {
    if (error instanceof Refusal) return error.message;
    throw error;
  }
  if (initial.length === 0) return nothingToWrite();
  // Created before the first attempt and released in `finally`, so a deploy
  // cancelled right after GitHub created the lock still removes it.
  const token = dependencies.id();
  // Set when a write's outcome is unknown. See `uncertain`.
  let keepLock = false;
  try {
    if (!(await acquire(token))) return nothingToWrite();
    const pending = await missing();
    if (pending.length === 0) return nothingToWrite();
    log(
      `Creating ${legacy ? LEGACY_DEPLOY_PARAMS_SECRET : "parameter secrets"} on "${environment}" (${pending
        .map(({ label }) => label)
        .join(", ")})...`
    );
    for (const { secret, value, consequence } of pending) {
      // Checked again right before each write, so a deploy that lost the lock
      // or raced another one never replaces a stored value.
      if ((await lockHolder()) !== token)
        throw new Error(
          `${DEPLOY_PARAM_LOCK_VARIABLE} on environment "${environment}" changed owner before ${secret} was created. Retry the deploy.`
        );
      if (!(await missing()).some((entry) => entry.secret === secret)) continue;
      let written: DeployCommandResult;
      try {
        written = await dependencies.runGhWithStdin(
          ["secret", "set", secret, "--env", environment, "--repo", repo],
          value
        );
      } catch (error) {
        keepLock = true;
        throw error;
      }
      // Only a 4xx answer proves GitHub refused the write. A timeout, a 5xx,
      // or a dropped connection leaves it unknown, so the lock stays.
      if (written.code !== 0 && !REJECTED.test(written.stderr)) {
        keepLock = true;
        return uncertain(
          secret,
          written.timedOut ? "timed out" : reason(written)
        );
      }
      assertCurrent();
      if (written.code !== 0)
        return (
          `Could not create ${secret} on environment "${environment}": ${reason(written)}. ` +
          consequence +
          accountHint(dependencies)
        );
    }
    const absent = await missing();
    if (absent.length > 0) {
      // GitHub accepted these writes, so they may still appear.
      keepLock = true;
      return uncertain(
        absent.map(({ secret }) => secret).join(", "),
        "GitHub accepted the write but does not list the secret yet"
      );
    }
    log(
      `✅ ${legacy ? LEGACY_DEPLOY_PARAMS_SECRET + " is" : "Parameter secrets are"} set on "${environment}".`
    );
    return null;
  } catch (error) {
    if (error instanceof Refusal) return error.message;
    throw error;
  } finally {
    if (!keepLock) await release(token);
  }
}
