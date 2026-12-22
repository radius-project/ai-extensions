// Serves the in-memory signed-commit GitHub through the selected-account
// executor, so adapter code that commits workflow changes runs against the
// same rule-enforcing fake as the core helper.

import type { SelectedGhExecutor } from "../../src/gh.js";
import {
  createSignedCommitGitHub,
  type SignedCommitGitHub
} from "../../../core/test/support/signed-commit-github.js";

export { gitBlobSha } from "../../../core/test/support/signed-commit-github.js";

export interface SignedCommitExecutor {
  github: SignedCommitGitHub;
  executor: SelectedGhExecutor;
  /** Every `gh` invocation with the options it was given. */
  calls: Array<{ args: string[]; timeout?: number; stdin?: string }>;
}

export function createSignedCommitExecutor(input: {
  repo: string;
  branches: Record<string, Record<string, string>>;
  beforeExecute?: () => void;
}): SignedCommitExecutor {
  const github = createSignedCommitGitHub(input);
  const calls: SignedCommitExecutor["calls"] = [];
  const executor: SelectedGhExecutor = {
    login: "octocat",
    credentialSource: "keyring",
    requiresKeyringSwitch: false,
    scopes: ["repo", "workflow"],
    run: async (args, options) => {
      calls.push({ args, timeout: options?.timeout, stdin: options?.stdin });
      options?.beforeExecute?.();
      input.beforeExecute?.();
      if (args[0] === "api" && args[1] === "graphql") {
        if (args[2] !== "--input" || args[3] !== "-" || !options?.stdin)
          throw new Error(`unmodeled GraphQL call: ${args.join(" ")}`);
        return github.ports.write(options.stdin);
      }
      return github.ports.read(args);
    },
    runOrThrow: () => {
      throw new Error("runOrThrow is not modeled");
    },
    verifyIdentity: () => Promise.resolve(),
    packageCredentials: () => ({
      token: "fixture-token",
      username: "octocat",
      source: "keyring"
    }),
    redact: (value) => value,
    errorMessage: (error) =>
      error instanceof Error ? error.message : String(error)
  };
  return { github, executor, calls };
}
