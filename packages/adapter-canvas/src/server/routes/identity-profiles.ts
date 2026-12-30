import type { GitHubIdentity } from "../../gh.js";
import type { GitHubAccountReadiness } from "../services/github-account-readiness.js";
import type {
  CredentialProfile,
  CredentialProfileInput
} from "../../shared.js";
import type { CanvasRequestContext } from "../request-context.js";
import type { RouteHandlerRegistry } from "../route-table.js";
import {
  verifyAwsCliSession,
  type AwsCliRunner
} from "../services/aws-cli-session.js";
import {
  gcpProfileFieldError,
  isPluginCloudName,
  pluginCloudSettings
} from "@radius-project/core";
import type { PluginCloudSource } from "../../plugin-clouds.js";
import {
  verifyGcloudSession,
  type GcloudRunner
} from "../services/gcp-cli-session.js";
import { GCP_OFF, type GcpSwitch } from "../../gcp-switch.js";

// Every seam is a single narrow function lifted from `server.ts`, injected
// rather than moved: `preflightRepoAdmin` and `errorMessage` stay defined there
// and are handed in, so this module owns no `gh` spawning, no disk I/O, and no
// access to the instance map. The list is wider than earlier slices only
// because five routes are in scope, not because the surface per route grew.
export interface IdentityProfilesDependencies {
  runAws: AwsCliRunner;
  runGcloud: GcloudRunner;
  // Off unless the composition root turns GCP on. In fake mode a GCP profile
  // is checked for shape only, because deploys call the GCP fake.
  gcp?: GcpSwitch;
  // Off unless the composition root turns plugin clouds on.
  pluginClouds?: PluginCloudSource;
  listCredentialProfiles(repo: string): CredentialProfile[];
  saveCredentialProfile(
    repo: string,
    profile: CredentialProfileInput
  ): CredentialProfile | null;
  deleteCredentialProfile(repo: string, name: string): boolean;
  getGitHubIdentity(): Promise<GitHubIdentity>;
  resetGhIdentityCache(): void;
  prepareGitHubAccount(input: {
    instanceId: string;
    repo: string;
    environment: string;
    login: string;
  }): Promise<{
    readiness: GitHubAccountReadiness;
    selectionHandle?: string;
    expiresAt?: number;
  }>;
  preflightRepoAdmin(repo: string): Promise<string>;
  isValidRepoSlug(value: unknown): boolean;
  errorMessage(error: unknown): string;
}

// NOTE: there is deliberately no shared `trimmed()` helper for the
// `(x || "").trim()` reads below, even though the expression repeats four
// times. Extracting it is NOT behavior-neutral: a truthy non-string field
// throws a TypeError whose message V8 builds from the *source text* of the
// failing expression, and each handler serializes that message into its
// response body via `errorMessage`. Through a helper every route answers
// `(value || "").trim is not a function`; inlined, they answer
// `(data.login || "")...`, `(data.repo || "")...` and so on, exactly as legacy
// did. The reads are also typed as `string` rather than `unknown` so no cast is
// needed, which keeps the compiled expression byte-for-byte what legacy emitted.

// List the saved credential profiles for a repo.
//
// Three pre-existing shapes are preserved verbatim. The repo is read from the
// query string, not the body. A falsy repo answers `{profiles: []}` without
// calling the store at all. And there is no try/catch: a throwing store
// propagates out of the handler rather than degrading to an empty list.
export function handleCredentialProfiles(
  context: CanvasRequestContext,
  dependencies: IdentityProfilesDependencies
): void {
  const { response } = context;
  const repo = context.url.searchParams.get("repo") || "";
  response.setHeader("Content-Type", "application/json");
  response.writeHead(200);
  response.end(
    JSON.stringify({
      profiles: repo ? dependencies.listCredentialProfiles(repo) : []
    })
  );
}

// Report the GitHub identity setup will act as, plus switchable accounts.
// Used by the Create Environment dialog to warn when the acting account
// differs from the one the host UI shows, or lacks the workflow scope.
//
// `Content-Type` is set once *before* the try, so it is present on the error
// path too — unlike `save-`/`delete-credential-profile`, which set it per
// branch. The catch answers 200, not a 5xx: a pre-existing success fallback,
// preserved because turning it into an error status would be observable
// hardening.
export async function handleGitHubIdentity(
  context: CanvasRequestContext,
  dependencies: IdentityProfilesDependencies
): Promise<void> {
  const { response } = context;
  response.setHeader("Content-Type", "application/json");
  try {
    // A re-check (?fresh=1) means the user just changed their gh auth
    // out-of-band (e.g. ran `gh auth refresh` to add write:packages). The
    // snapshot is memoized for the process, so drop it first and force `gh
    // auth status` to be re-read; otherwise we'd return the stale pre-refresh
    // scopes and the warning would never clear.
    if (context.url.searchParams.get("fresh") === "1") {
      dependencies.resetGhIdentityCache();
    }
    // Resolve identity FIRST — this primes the token strategy, so the repo
    // preflight below acts as the same account setup will. That ordering is
    // observable through the ports and must not be reversed. When the dialog
    // passes its repo, fold in the admin/read preflight so a non-admin account
    // is surfaced here, at dialog open, instead of only after submit. The
    // preflight is advisory: an invalid or missing repo silently skips it and
    // a throwing preflight is swallowed, because the identity response must
    // still render.
    const identity = await dependencies.getGitHubIdentity();
    const repoParam = (context.url.searchParams.get("repo") || "").trim();
    if (repoParam && dependencies.isValidRepoSlug(repoParam)) {
      try {
        const accessMsg = await dependencies.preflightRepoAdmin(repoParam);
        if (accessMsg) identity.repoAccess = accessMsg;
      } catch {
        /* preflight is advisory here; never fail identity on it */
      }
    }
    response.writeHead(200);
    response.end(JSON.stringify(identity));
  } catch (e) {
    response.writeHead(200);
    response.end(
      JSON.stringify({ error: dependencies.errorMessage(e), accounts: [] })
    );
  }
}

// Check the selected GitHub account and mint an operation-selection handle.
export async function handleGitHubAccount(
  context: CanvasRequestContext,
  dependencies: IdentityProfilesDependencies
): Promise<void> {
  const { response } = context;
  const body = await context.readTextBody();
  response.setHeader("Content-Type", "application/json");
  try {
    // `body || "{}"` means an empty body yields `{}` and `login` becomes ""
    // rather than throwing.
    const data = JSON.parse(body || "{}") as {
      login?: string;
      repo?: string;
      environment?: string;
    };
    const login = (data.login || "").trim();
    const repo = (data.repo || "").trim();
    const environment = (data.environment || "").trim();
    if (!login || !environment || !dependencies.isValidRepoSlug(repo)) {
      response.writeHead(400);
      response.end(
        JSON.stringify({
          error:
            "A GitHub login, environment, and valid repository are required."
        })
      );
      return;
    }
    dependencies.resetGhIdentityCache();
    const prepared = await dependencies.prepareGitHubAccount({
      instanceId: context.instanceId,
      repo,
      environment,
      login
    });
    response.writeHead(200);
    response.end(
      JSON.stringify({
        success: true,
        ...prepared
      })
    );
  } catch (e) {
    response.writeHead(400);
    response.end(JSON.stringify({ error: dependencies.errorMessage(e) }));
  }
}

type GcpVerification =
  | {
      ok: true;
      user: string;
      projectId: string;
      projectNumber: string;
      region: string;
    }
  | { ok: false; status: number; code: string; error: string };

// A GCP profile's project, number, and region, checked against the
// developer's gcloud, or for shape only in fake mode.
async function verifyGcpProfile(
  data: Record<string, unknown>,
  dependencies: IdentityProfilesDependencies
): Promise<GcpVerification> {
  const gcp = dependencies.gcp ?? GCP_OFF;
  if (!gcp.enabled)
    return {
      ok: false,
      status: 400,
      code: "provider-unsupported",
      error: "GCP credential profiles aren't turned on."
    };
  const input = {
    projectId: typeof data.projectId === "string" ? data.projectId.trim() : "",
    projectNumber:
      typeof data.projectNumber === "string" ? data.projectNumber.trim() : "",
    region: typeof data.region === "string" ? data.region.trim() : ""
  };
  const fieldError = gcpProfileFieldError(input);
  if (fieldError)
    return {
      ok: false,
      status: 400,
      code: "gcp-input-invalid",
      error: fieldError
    };
  if (gcp.fake) return { ok: true, user: "GCP fake", ...input };
  const session = await verifyGcloudSession(input, dependencies.runGcloud);
  return session.ok ?
      { ok: true, user: session.user, ...input }
    : { ok: false, status: 400, code: session.code, error: session.message };
}

// Verify a GCP profile before it is saved. Like the AWS check, a failed
// verification answers 200 with the error, and the browser reads its code.
export async function handleVerifyGcpLogin(
  context: CanvasRequestContext,
  dependencies: IdentityProfilesDependencies
): Promise<void> {
  const { response } = context;
  const body = await context.readTextBody();
  response.setHeader("Content-Type", "application/json");
  let data: unknown;
  try {
    data = JSON.parse(body || "{}");
  } catch {
    data = null;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    response.writeHead(400);
    response.end(
      JSON.stringify({
        code: "gcp-input-invalid",
        error: "GCP verification requires a JSON object."
      })
    );
    return;
  }
  const verified = await verifyGcpProfile(
    Object.fromEntries(Object.entries(data)),
    dependencies
  );
  if (!verified.ok) {
    response.writeHead(verified.code === "provider-unsupported" ? 400 : 200);
    response.end(
      JSON.stringify({ code: verified.code, error: verified.error })
    );
    return;
  }
  const { ok, ...fields } = verified;
  response.writeHead(200);
  response.end(JSON.stringify({ success: ok, ...fields }));
}

// Recheck AWS identity at the write boundary, not just in the browser.
//
// Unlike the two GET routes, `Content-Type` is set separately inside each
// branch immediately before its `writeHead`. The set order is identical in the
// end but the placement is not, and reproducing the placement is what keeps a
// future refactor from accidentally dropping the header on one branch.
export async function handleSaveCredentialProfile(
  context: CanvasRequestContext,
  dependencies: IdentityProfilesDependencies
): Promise<void> {
  const { response } = context;
  const body = await context.readTextBody();
  try {
    const data = JSON.parse(body || "{}") as CredentialProfileInput & {
      repo?: string;
    };
    const repo = (data.repo || "").trim();
    const name = (data.name || "").trim();
    if (!repo || !name) {
      response.setHeader("Content-Type", "application/json");
      response.writeHead(400);
      response.end(JSON.stringify({ error: "repo and name are required." }));
      return;
    }
    let profile = data;
    const pluginCloud =
      data.provider && isPluginCloudName(data.provider) ?
        await dependencies.pluginClouds?.find(data.provider)
      : null;
    if (data.provider && isPluginCloudName(data.provider)) {
      const settings =
        pluginCloud ?
          pluginCloudSettings(pluginCloud, {
            scope: { ...data.scope },
            credential: String(data.credential || "")
          })
        : {
            ok: false as const,
            error: `Radius Canvas doesn't know the cloud "${data.provider}".`
          };
      if (!settings.ok) {
        response.setHeader("Content-Type", "application/json");
        response.writeHead(400);
        response.end(
          JSON.stringify({
            code: "plugin-cloud-input-invalid",
            error: settings.error
          })
        );
        return;
      }
      // Only these: a profile is a file on this computer, so never a key.
      const parts = settings.settings.scope.split("/");
      profile = {
        name,
        provider: data.provider,
        credential: settings.settings.credential,
        scope: Object.fromEntries(
          parts.flatMap((part, index) =>
            index % 2 === 0 ? [[part, parts[index + 1]]] : []
          )
        )
      };
    } else if (data.provider === "gcp") {
      const verified = await verifyGcpProfile({ ...data }, dependencies);
      if (!verified.ok) {
        response.setHeader("Content-Type", "application/json");
        response.writeHead(verified.status);
        response.end(
          JSON.stringify({ code: verified.code, error: verified.error })
        );
        return;
      }
      profile = {
        ...data,
        projectId: verified.projectId,
        projectNumber: verified.projectNumber,
        region: verified.region,
        user: verified.user
      };
    } else if (data.provider === "aws") {
      if (
        typeof data.accountId !== "string" ||
        typeof data.region !== "string"
      ) {
        response.setHeader("Content-Type", "application/json");
        response.writeHead(400);
        response.end(
          JSON.stringify({
            code: "aws-input-invalid",
            error: "AWS account ID and region must be strings."
          })
        );
        return;
      }
      const verified = await verifyAwsCliSession(
        { accountId: data.accountId, region: data.region },
        dependencies.runAws
      );
      if (!verified.ok) {
        response.setHeader("Content-Type", "application/json");
        response.writeHead(400);
        response.end(
          JSON.stringify({
            code: verified.code,
            error: verified.message,
            remediation: verified.remediation
          })
        );
        return;
      }
      profile = {
        ...data,
        accountId: verified.accountId,
        region: data.region.trim(),
        user: verified.user
      };
    }
    const saved = dependencies.saveCredentialProfile(repo, profile);
    response.setHeader("Content-Type", "application/json");
    response.writeHead(200);
    response.end(JSON.stringify({ success: true, profile: saved }));
  } catch (e) {
    response.setHeader("Content-Type", "application/json");
    response.writeHead(400);
    response.end(JSON.stringify({ error: dependencies.errorMessage(e) }));
  }
}

// Delete a credential profile.
//
// Deliberately asymmetric with `save`: there is no repo/name validation here,
// so an empty body reaches the store with two empty strings and answers 200
// `{success: true, removed: false}`. Adding the missing guard would be
// observable hardening, so the asymmetry stands.
export async function handleDeleteCredentialProfile(
  context: CanvasRequestContext,
  dependencies: IdentityProfilesDependencies
): Promise<void> {
  const { response } = context;
  const body = await context.readTextBody();
  try {
    const data = JSON.parse(body || "{}") as { repo?: string; name?: string };
    const repo = (data.repo || "").trim();
    const name = (data.name || "").trim();
    const removed = dependencies.deleteCredentialProfile(repo, name);
    response.setHeader("Content-Type", "application/json");
    response.writeHead(200);
    response.end(JSON.stringify({ success: true, removed }));
  } catch (e) {
    response.setHeader("Content-Type", "application/json");
    response.writeHead(400);
    response.end(JSON.stringify({ error: dependencies.errorMessage(e) }));
  }
}

export function createIdentityProfilesRoutes(
  dependencies: IdentityProfilesDependencies
): RouteHandlerRegistry {
  return {
    "GET /api/credential-profiles": (context) =>
      handleCredentialProfiles(context, dependencies),
    "GET /api/github-identity": (context) =>
      handleGitHubIdentity(context, dependencies),
    "POST /api/github-account": (context) =>
      handleGitHubAccount(context, dependencies),
    "POST /api/save-credential-profile": (context) =>
      handleSaveCredentialProfile(context, dependencies),
    "POST /api/delete-credential-profile": (context) =>
      handleDeleteCredentialProfile(context, dependencies),
    "POST /api/verify-gcp-login": (context) =>
      handleVerifyGcpLogin(context, dependencies)
  };
}
