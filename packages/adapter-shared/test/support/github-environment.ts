import type { DeployCommandResult } from "../../src/deployment-dispatch.js";

// A stateful stand-in for the GitHub environment secrets and variables REST
// API, reached through `gh api` and `gh secret set` argument lists. It applies
// the rules the real service does:
// - names are stored upper case and compared without case;
// - a secret or variable name has only letters, digits, and underscores, does
//   not start with a digit or GITHUB_, else 422;
// - an environment holds at most 100 secrets and 100 variables, else 422;
// - creating a variable that exists is 409; reading or deleting a missing one
//   is 404;
// - listing secrets returns at most `per_page` names, 30 when it is omitted.
// Environment secret and variable calls it doesn't model throw. Any other
// command succeeds with empty output.

const ENVIRONMENT_PATH =
  /^\/repos\/[^/]+\/[^/]+\/environments\/[^/]+\/(secrets|variables)(?:\/([^/?]+))?(?:\?(.*))?$/;
const VALID_NAME = /^(?!GITHUB_)[A-Z_][A-Z0-9_]*$/;
const MAX_ENVIRONMENT_SECRETS = 100;
const MAX_ENVIRONMENT_VARIABLES = 100;

const ok = (stdout = ""): DeployCommandResult => ({
  code: 0,
  stdout,
  stderr: ""
});
const failure = (message: string, status: number): DeployCommandResult => ({
  code: 1,
  stdout: "",
  stderr: `gh: ${message} (HTTP ${status})`
});

export interface GitHubEnvironmentFake {
  readonly secrets: Map<string, string>;
  readonly variables: Map<string, string>;
  readonly calls: string[][];
  runGh(args: string[]): Promise<DeployCommandResult>;
  runGhWithStdin(args: string[], stdin: string): Promise<DeployCommandResult>;
}

export function createGitHubEnvironmentFake(
  options: {
    secrets?: Readonly<Record<string, string>>;
    variables?: Readonly<Record<string, string>>;
    // Runs before the fake handles a call; a result replaces the fake's own.
    intercept?(
      args: string[],
      stdin: string | undefined
    ):
      | DeployCommandResult
      | undefined
      | Promise<DeployCommandResult | undefined>;
  } = {}
): GitHubEnvironmentFake {
  const secrets = new Map(
    Object.entries(options.secrets ?? {}).map(([name, value]) => [
      name.toUpperCase(),
      value
    ])
  );
  const variables = new Map(
    Object.entries(options.variables ?? {}).map(([name, value]) => [
      name.toUpperCase(),
      value
    ])
  );
  const calls: string[][] = [];

  const field = (args: string[], name: string): string | undefined =>
    args
      .flatMap((arg, index) =>
        args[index - 1] === "-f" && arg.startsWith(`${name}=`) ?
          [arg.slice(name.length + 1)]
        : []
      )
      .at(0);

  const api = (args: string[]): DeployCommandResult => {
    const method = args[1] === "-X" ? args[2] : "GET";
    const path = args[1] === "-X" ? args[3] : args[1];
    const unsupported = () => {
      throw new Error(`The fake does not model ${method} ${path}.`);
    };
    const match = ENVIRONMENT_PATH.exec(path);
    if (!match) return ok();
    const [, collection, rawName, query] = match;
    const name = rawName ? decodeURIComponent(rawName).toUpperCase() : null;
    if (collection === "secrets") {
      if (name || method !== "GET") return unsupported();
      const perPage = Number(
        new URLSearchParams(query ?? "").get("per_page") ?? 30
      );
      return ok(
        [...secrets.keys()].sort().slice(0, Math.min(perPage, 100)).join("\n")
      );
    }
    if (!name) {
      if (method !== "POST") return unsupported();
      const created = (field(args, "name") ?? "").toUpperCase();
      if (!VALID_NAME.test(created)) return failure("Invalid name", 422);
      if (variables.has(created))
        return failure("Already exists - Variable already exists", 409);
      if (variables.size >= MAX_ENVIRONMENT_VARIABLES)
        return failure("Variable limit reached", 422);
      variables.set(created, field(args, "value") ?? "");
      return ok();
    }
    if (method !== "GET" && method !== "DELETE") return unsupported();
    if (!variables.has(name)) return failure("Not Found", 404);
    if (method === "DELETE") {
      variables.delete(name);
      return ok();
    }
    return ok(variables.get(name));
  };

  const secretSet = (args: string[], stdin: string): DeployCommandResult => {
    const name = args[2].toUpperCase();
    if (!VALID_NAME.test(name)) return failure("Invalid secret name", 422);
    if (!secrets.has(name) && secrets.size >= MAX_ENVIRONMENT_SECRETS)
      return failure("Secret limit reached", 422);
    secrets.set(name, stdin);
    return ok();
  };

  const handle = async (
    args: string[],
    stdin: string | undefined
  ): Promise<DeployCommandResult> => {
    calls.push(args);
    const replaced = await options.intercept?.(args, stdin);
    if (replaced) return replaced;
    if (args[0] === "api") return api(args);
    if (args[0] === "secret" && args[1] === "set")
      return secretSet(args, stdin ?? "");
    return ok();
  };

  return {
    secrets,
    variables,
    calls,
    runGh: (args) => handle(args, undefined),
    runGhWithStdin: (args, stdin) => handle(args, stdin)
  };
}
