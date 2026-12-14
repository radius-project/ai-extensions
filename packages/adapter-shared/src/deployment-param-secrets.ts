import { redactCredentials } from "@radius-project/core";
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
  // Generated values keyed by parameter name. Only the ones the environment
  // doesn't have yet are stored.
  secretParams: Readonly<Record<string, string>>;
  log(message: string): void;
  assertCurrent(): void;
}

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

// For workflows from before per-parameter secrets, which read secure
// parameters only from RADIUS_DEPLOY_PARAMS. Writes it when it is absent and
// otherwise leaves it alone, as deploy did before. Resolves to a failure
// message, or null.
export async function provisionLegacyDeployParams(
  dependencies: DeployParamSecretDependencies,
  request: DeployParamSecretRequest & { branch: string }
): Promise<string | null> {
  const { repo, environment, branch, log } = request;
  const names = Object.keys(request.secretParams);
  const updateHint = `Update the Radius deploy workflows on branch "${branch}" (commit the current templates, using a pull request if the branch is protected), then retry.`;
  const present = await listSecretNames(dependencies, request);
  const stored = names.filter((name) =>
    present.has(deployParamSecretName(name))
  );
  // A new RADIUS_DEPLOY_PARAMS value would win over these in every later
  // deploy, replacing a stored password.
  if (stored.length > 0)
    return `The deploy workflows on branch "${branch}" can't read the secrets this environment stores for ${stored.join(", ")}. ${updateHint}`;
  if (present.has(LEGACY_DEPLOY_PARAMS_SECRET)) {
    log(
      `⚠ The deploy workflows on branch "${branch}" read secure parameters only from ${LEGACY_DEPLOY_PARAMS_SECRET}, which can't be changed here. If the deploy fails for a missing parameter (${names.join(", ")}), ${updateHint.charAt(0).toLowerCase()}${updateHint.slice(1)}`
    );
    return null;
  }
  log(
    `Provisioning ${LEGACY_DEPLOY_PARAMS_SECRET} for "${environment}" (${names.join(", ")})...`
  );
  const written = await dependencies.runGhWithStdin(
    [
      "secret",
      "set",
      LEGACY_DEPLOY_PARAMS_SECRET,
      "--env",
      environment,
      "--repo",
      repo
    ],
    JSON.stringify(request.secretParams)
  );
  request.assertCurrent();
  if (written.code !== 0)
    return (
      `Could not provision ${LEGACY_DEPLOY_PARAMS_SECRET} on environment "${environment}": ${reason(written)}. ` +
      `The deploy would fail for a missing required parameter (${names.join(", ")}), so it was not started.` +
      accountHint(dependencies)
    );
  if (
    !(await listSecretNames(dependencies, request)).has(
      LEGACY_DEPLOY_PARAMS_SECRET
    )
  )
    return (
      `${LEGACY_DEPLOY_PARAMS_SECRET} was accepted but is not present on environment "${environment}". ` +
      `The deploy would fail for a missing required parameter (${names.join(", ")}), so it was not started.`
    );
  log(`✅ ${LEGACY_DEPLOY_PARAMS_SECRET} is set on "${environment}".`);
  return null;
}

// Resolves to a failure message, or null when every parameter is stored.
export async function provisionDeployParamSecrets(
  dependencies: DeployParamSecretDependencies,
  request: DeployParamSecretRequest
): Promise<string | null> {
  const { repo, environment, log, assertCurrent } = request;
  const environmentUrl = environmentPath(repo, environment);
  const lockPath = `${environmentUrl}/variables/${DEPLOY_PARAM_LOCK_VARIABLE}`;
  const wanted = Object.keys(request.secretParams).map((parameter) => ({
    parameter,
    secret: deployParamSecretName(parameter)
  }));

  // Leaves the lock set: GitHub may still store the value, and another deploy
  // must not store a different one meanwhile. GitHub ends any REST request
  // after 10 seconds, so a minute later it has settled:
  // https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api#timeouts
  const uncertain = (secrets: string, cause: string): string =>
    `Creating ${secrets} on environment "${environment}" did not finish cleanly (${cause}), so it may still be stored. ` +
    `${DEPLOY_PARAM_LOCK_VARIABLE} stays set so no other deploy stores a different value. ` +
    `Wait a minute, delete the ${DEPLOY_PARAM_LOCK_VARIABLE} variable in the environment's settings, then retry.`;

  const call = async (args: string[]): Promise<DeployCommandResult> => {
    const result = await dependencies.runGh(args);
    assertCurrent();
    return result;
  };

  const missing = async (): Promise<typeof wanted> => {
    const present = await listSecretNames(dependencies, request);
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
            `Could not create ${DEPLOY_PARAM_LOCK_VARIABLE} on environment "${environment}": ${reason(created)}.${accountHint(dependencies)}`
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

  if ((await missing()).length === 0) return null;
  // Created before the first attempt and released in `finally`, so a deploy
  // cancelled right after GitHub created the lock still removes it.
  const token = dependencies.id();
  // Set when a write's outcome is unknown. See `uncertain`.
  let keepLock = false;
  try {
    if (!(await acquire(token))) return null;
    const pending = await missing();
    if (pending.length === 0) return null;
    log(
      `Creating parameter secrets on "${environment}" (${pending
        .map(({ parameter }) => parameter)
        .join(", ")})...`
    );
    for (const { parameter, secret } of pending) {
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
          request.secretParams[parameter]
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
          `The deploy would fail for a missing required parameter (${parameter}), so it was not started.` +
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
    log(`✅ Parameter secrets are set on "${environment}".`);
    return null;
  } finally {
    if (!keepLock) await release(token);
  }
}
