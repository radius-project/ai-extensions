import type {
  SelectedGhCredentialSource,
  SelectedGhExecutor
} from "../../../src/gh.js";

export function successfulSelectedGhExecutor(
  options: {
    login?: string;
    credentialSource?: SelectedGhCredentialSource;
    requiresKeyringSwitch?: boolean;
    scopes?: string[];
    run?: SelectedGhExecutor["run"];
  } = {}
): SelectedGhExecutor {
  const login = options.login || "octocat";
  const execute: SelectedGhExecutor["run"] =
    options.run ||
    (async () => ({
      code: 0,
      stdout: "",
      stderr: ""
    }));
  const run: SelectedGhExecutor["run"] = (...args) => {
    args[1]?.beforeExecute?.();
    return execute(...args);
  };
  const runOrThrow: SelectedGhExecutor["runOrThrow"] = async (
    args,
    message,
    commandOptions
  ) => {
    const result = await run(args, commandOptions);
    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      throw new Error(detail ? `${message}: ${detail}` : message);
    }
    return result;
  };
  return {
    login,
    credentialSource: options.credentialSource || "keyring",
    requiresKeyringSwitch:
      options.requiresKeyringSwitch ??
      (options.credentialSource || "keyring") === "keyring",
    scopes: options.scopes || ["repo", "workflow", "write:packages"],
    run,
    runOrThrow,
    verifyIdentity: async () => {},
    packageCredentials: () => ({
      username: login,
      token: "synthetic-package-credential",
      source: "keyring"
    }),
    redact: (value) => value,
    errorMessage: (error) =>
      error instanceof Error ? error.message : String(error)
  };
}

/**
 * GitHub's answer to setup's empty-repository preflight read,
 * `api repos/<repo>/commits?per_page=1`, for a repository that has history.
 */
export function repositoryHistory(): {
  code: number;
  stdout: string;
  stderr: string;
} {
  return {
    code: 0,
    stdout: JSON.stringify([{ sha: "1".repeat(40) }]),
    stderr: ""
  };
}
