import {
  AWS_TRUST_SUBJECTS_VARIABLE,
  GCP_ACCESS_VARIABLE,
  RADIUS_ENVIRONMENT_DELETED_VARIABLE
} from "@radius-project/core";
import type { GitHubJsonRunner } from "../../azure-oidc.js";
import {
  confirmGitHubEnvironmentAbsent,
  type GitHubEnvironmentDeletionPorts
} from "./github-environment.js";
import {
  classifyProvider,
  parseGitHubEnvironmentVariables,
  type ClassifiedProvider
} from "../../provider-classification.js";

// What environment deletion needs to know about a GitHub environment: its
// provider, and the identity cleanup targets for it.
export interface EnvironmentTarget {
  provider: string;
  clientId: string;
  tenantId: string;
  repoId: number;
  // AWS only: the shared deploy role the environment's trust lives on.
  roleArn: string;
  // AWS only: the subjects setup added to that role's trust. Empty for an
  // environment created before setup recorded them; deletion then resolves
  // them from the repository. Null when the variable is not a JSON list of
  // subjects, which deletion refuses rather than lose them.
  trustSubjects: string[] | null;
  // AWS only: the cluster whose access entry deletion may remove. Empty for an
  // environment that did not record it.
  region: string;
  cluster: string;
  // GCP only: the project, and the grants setup recorded there
  // (RADIUS_GCP_ACCESS), which deletion removes. Empty when none were
  // recorded. True for a fake environment, which granted nothing.
  gcpProjectId?: string;
  gcpAccess?: string;
  gcpFake?: boolean;
}

// Null when `value` is not a JSON list of subjects.
export function readTrustSubjects(value: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return (
        Array.isArray(parsed) &&
          parsed.every((subject) => typeof subject === "string" && subject)
      ) ?
        parsed
      : null;
  } catch {
    return null;
  }
}

export function parseTrustSubjects(value: string | undefined): string[] {
  if (!value) return [];
  return readTrustSubjects(value) ?? [];
}

export type EnvironmentTargetCommandRunner = (
  command: string,
  args: string[],
  options: { timeout: number }
) => Promise<string>;

async function readEnvironmentVariables(
  runCommand: EnvironmentTargetCommandRunner,
  repo: string,
  environment: string
): Promise<Record<string, string>> {
  return parseGitHubEnvironmentVariables(
    await runCommand(
      "gh",
      [
        "api",
        `/repos/${repo}/environments/${encodeURIComponent(
          environment
        )}/variables?per_page=100`,
        "--jq",
        '.variables[] | .name + "\\t" + (.value // "")'
      ],
      { timeout: 15000 }
    )
  );
}

/**
 * Reads the provider whose job the dispatcher workflows run. They test the
 * marker variables with `-n`, so empty values are ignored here too. Throws on
 * an API or permission failure.
 */
export function createEnvironmentProviderReader(
  runCommand: EnvironmentTargetCommandRunner
): (repo: string, environment: string) => Promise<ClassifiedProvider> {
  return async (repo, environment) => {
    const vars = await readEnvironmentVariables(runCommand, repo, environment);
    return classifyProvider(
      Object.fromEntries(Object.entries(vars).filter(([, value]) => value))
    );
  };
}

/**
 * Reads the environment's stored GitHub variables to determine its provider and
 * the identity the delete cleanup targets. Throws on an API or permission
 * failure so the delete route fails closed.
 */
export function createEnvironmentTargetReader(
  runCommand: EnvironmentTargetCommandRunner
): (repo: string, environment: string) => Promise<EnvironmentTarget> {
  return async (repo, environment) => {
    const vars = await readEnvironmentVariables(runCommand, repo, environment);
    // Classify the provider by the presence of a canonical, exact-named
    // configuration variable (see classifyProvider) rather than a regex over
    // every variable name, and share that logic with the environment listing so
    // the two paths never disagree about the same environment.
    const provider = classifyProvider(vars);
    // Cleanup targets this repository by ID, which a rename doesn't change.
    let repoId = 0;
    if (provider === "azure" || provider === "aws") {
      const repoIdOutput = await runCommand(
        "gh",
        ["api", `/repos/${repo}`, "--jq", ".id"],
        { timeout: 15000 }
      );
      repoId = Number(repoIdOutput.trim());
      if (!Number.isFinite(repoId) || repoId <= 0) {
        throw new Error("GitHub returned an invalid repository id.");
      }
    }
    return {
      provider,
      clientId: vars.AZURE_CLIENT_ID || "",
      tenantId: vars.AZURE_TENANT_ID || "",
      repoId,
      roleArn: vars.AWS_ROLE_ARN || "",
      trustSubjects:
        vars[AWS_TRUST_SUBJECTS_VARIABLE] === undefined ?
          []
        : readTrustSubjects(vars[AWS_TRUST_SUBJECTS_VARIABLE]),
      region: vars.AWS_REGION || "",
      cluster: vars.AWS_EKS_CLUSTER_NAME || "",
      ...(provider === "gcp" ?
        {
          gcpProjectId: vars.GCP_PROJECT_ID || "",
          gcpAccess: vars[GCP_ACCESS_VARIABLE] || "",
          gcpFake: vars.RADIUS_GCP_FAKE === "true"
        }
      : {})
    };
  };
}

/**
 * Records on the GitHub environment that its Radius environment is deleted.
 * A GitHub environment that is gone needs no record, because no deletion can
 * start for it. GitHub also answers 404 for an environment the account can't
 * see, so a 404 counts as gone only when the environment list, read the same
 * way, confirms it. Throws otherwise, so the deletion stops before any AWS
 * change.
 */
export function createRadiusEnvironmentDeletedRecorder(
  runGh: GitHubEnvironmentDeletionPorts["runGh"]
): (input: {
  repo: string;
  environment: string;
}) => Promise<"recorded" | "environment_missing"> {
  return async ({ repo, environment }) => {
    const result = await runGh([
      "variable",
      "set",
      RADIUS_ENVIRONMENT_DELETED_VARIABLE,
      "--body",
      "true",
      "--env",
      environment,
      "--repo",
      repo
    ]);
    if (result.code === 0 || result.code === "0") return "recorded";
    const detail = (result.stderr || result.stdout || "").trim();
    if (!/HTTP 404/.test(detail)) {
      throw new Error(detail || "gh variable set failed");
    }
    const absence = await confirmGitHubEnvironmentAbsent(repo, environment, {
      runGh
    });
    if (absence.absent) return "environment_missing";
    throw new Error([detail, absence.detail].filter(Boolean).join(" "));
  };
}

/**
 * Whether the GitHub environment records that an earlier deletion deleted its
 * Radius environment, read from GitHub now. A variable that isn't there reads
 * as not recorded, so the deletion runs its workflow. A GitHub environment
 * that is gone, which another deletion finishing does, reads as such, but
 * only when the environment list confirms it, since GitHub also answers 404
 * for one the account can't see. Throws when GitHub can't be read.
 */
export function createRadiusEnvironmentDeletedReader(
  readJson: GitHubJsonRunner,
  runGh: GitHubEnvironmentDeletionPorts["runGh"]
): (input: {
  repo: string;
  environment: string;
}) => Promise<"recorded" | "not_recorded" | "environment_missing"> {
  return async ({ repo, environment }) => {
    const response = await readJson(
      `/repos/${repo}/environments/${encodeURIComponent(
        environment
      )}/variables/${RADIUS_ENVIRONMENT_DELETED_VARIABLE}`
    );
    if (response.ok) {
      return response.json?.value === "true" ? "recorded" : "not_recorded";
    }
    if (response.status !== 404) {
      throw new Error(
        response.stderr || `HTTP ${response.status ?? "unknown"}`
      );
    }
    const absence = await confirmGitHubEnvironmentAbsent(repo, environment, {
      runGh
    });
    return absence.absent ? "environment_missing" : "not_recorded";
  };
}
