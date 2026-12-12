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

// Resolves to a failure message, or null when every parameter is stored.
export async function provisionDeployParamSecrets(
  dependencies: DeployParamSecretDependencies,
  request: DeployParamSecretRequest
): Promise<string | null> {
  const { repo, environment, log, assertCurrent } = request;
  const environmentPath = `/repos/${repo}/environments/${encodeURIComponent(
    environment
  )}`;
  const lockPath = `${environmentPath}/variables/${DEPLOY_PARAM_LOCK_VARIABLE}`;
  const wanted = Object.keys(request.secretParams).map((parameter) => ({
    parameter,
    secret: deployParamSecretName(parameter)
  }));

  const accountHint = (): string => {
    const env = dependencies.readProcessEnv();
    return env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() ?
        " The Copilot session token may not be allowed to write this repository's environment secrets and variables; pick the GitHub account to act as in the Create Environment dialog, then retry."
      : "";
  };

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

  // A failed read is an error, never "absent": treating it as absent would
  // write a new value over one a deploy already used.
  const missing = async (): Promise<typeof wanted> => {
    const result = await call([
      "api",
      `${environmentPath}/secrets?per_page=100`,
      "--jq",
      ".secrets[].name"
    ]);
    if (result.code !== 0)
      throw new Error(
        `Could not list the secrets on environment "${environment}": ${reason(result)}. Retry the deploy.`
      );
    const present = new Set(
      result.stdout
        .split("\n")
        .map((name) => name.trim().toUpperCase())
        .filter(Boolean)
    );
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
        `${environmentPath}/variables`,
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
            `Could not create ${DEPLOY_PARAM_LOCK_VARIABLE} on environment "${environment}": ${reason(created)}.${accountHint()}`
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
          accountHint()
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
