import type { CanvasRequestContext } from "../request-context.js";
import {
  observeDiscoveryCommands,
  type DiscoveryCommandEvent
} from "../services/discovery-diagnostics.js";
import type { RouteHandlerRegistry } from "../route-table.js";
import { GCP_OFF, type GcpSwitch } from "../../gcp-switch.js";
import type { GcloudRunner } from "../services/gcp-cli-session.js";
import { discoverGkeClusters } from "../services/gke-discovery.js";
import {
  discoverResources,
  type DiscoveryDependencies,
  type DiscoveryRequest
} from "../services/discovery.js";

// Shaped exactly like the `runCliCommand` result in `server.ts`. Reproduced
// structurally rather than imported because that interface is module-local to
// the composition root, and widening its visibility would couple this module to
// the facade it is being extracted from. `code` really is `string | number`:
// Node reports a spawn failure as an errno string, and both routes compare it
// to the number 0, so a string code is a failure to them.
export interface AzureCommandResult {
  code: string | number;
  stdout: string;
  stderr: string;
}

export interface AzureAppRegistration {
  appId: unknown;
  displayName: unknown;
  createdDateTime: unknown;
}

// Four seams, two of them I/O. `runAz` is `runCliCommand` bound at the
// composition root, which is what carries the agent-session-stripped `cliExec`
// environment these Azure routes must keep running under; `runCli` is the
// separate `gh.ts` `runCommand` runner that resolves trimmed stdout and rejects
// on a non-zero exit, which is the shape `/api/discover` branches on. The other
// two are the pure `azure-oidc.ts` predicates, injected rather than imported so
// the handler stays free of module-level coupling and the tests can drive each
// branch.
export interface AzureDiscoveryDependencies extends DiscoveryDependencies {
  runAz(command: string, args: string[]): Promise<AzureCommandResult>;
  parseServedReposFromSubjects(subjects: unknown): string[];
  // GKE discovery, offered only while the GCP switch is on.
  runGcloud?: GcloudRunner;
  gcp?: GcpSwitch;
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(Object.entries(value));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// List all App Registrations owned by the signed-in user. Backs the opt-in "use
// an existing application" cross-repo picker on the Environment page.
//
// `--show-mine` scopes the query to apps the signed-in user owns, so the picker
// avoids an O(N) owner lookup across the whole tenant.
//
// The projection is deliberately narrow: `servesRepos` (which repos an app
// already deploys) needs one `az ad app federated-credential list` per app, so
// computing it here made the picker block on N process spawns before any row
// rendered. The client lazy-loads that label per row from
// /api/azure-app-serves-repos instead.
export async function handleListAzureAppRegistrations(
  context: CanvasRequestContext,
  dependencies: AzureDiscoveryDependencies
): Promise<void> {
  try {
    const listRes = await dependencies.runAz("az", [
      "ad",
      "app",
      "list",
      "--show-mine",
      "--query",
      "[].{appId:appId,displayName:displayName,createdDateTime:createdDateTime}",
      "-o",
      "json"
    ]);
    if (listRes.code !== 0) {
      context.json(400, {
        error: "Failed to list App Registrations: " + listRes.stderr,
        code: "app-list-failed",
        azError: listRes.stderr
      });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(listRes.stdout);
    } catch {
      parsed = null;
    }
    // A non-array payload and unparsable output share one response: both mean
    // the CLI answered successfully with something the picker cannot render.
    if (!Array.isArray(parsed)) {
      context.json(400, {
        error: "The App Registration list returned an unexpected result.",
        code: "app-list-parse"
      });
      return;
    }
    const apps = parsed
      .filter((entry) => Boolean(record(entry).appId))
      .map<AzureAppRegistration>((entry) => {
        const app = record(entry);
        return {
          appId: app.appId,
          displayName: app.displayName,
          createdDateTime: app.createdDateTime
        };
      });
    context.json(200, { apps });
  } catch (e) {
    context.json(400, { error: errorMessage(e), code: "app-list-failed" });
  }
}

// Lazy per-app companion to /api/list-azure-app-registrations: computes the
// "already serves" repo label for ONE App Registration from its
// federated-credential subjects. Best-effort by design — any CLI or parse
// failure yields a null label rather than an error the picker row would have to
// surface. Only a malformed appId is reported as an error, because that is a
// caller bug rather than an absent label.
export async function handleAzureAppServesRepos(
  context: CanvasRequestContext,
  dependencies: AzureDiscoveryDependencies
): Promise<void> {
  const appId = context.url.searchParams.get("appId") || "";
  if (!dependencies.isUuid(appId)) {
    context.json(400, {
      error: "A valid appId is required.",
      code: "app-serves-bad-id"
    });
    return;
  }
  // Unlike the list route this one has no surrounding try/catch, so a rejecting
  // runner propagates to the dispatcher instead of becoming a 400.
  let servesRepos: string[] | null = null;
  const ficRes = await dependencies.runAz("az", [
    "ad",
    "app",
    "federated-credential",
    "list",
    "--id",
    appId,
    "--query",
    "[].subject",
    "-o",
    "json"
  ]);
  if (ficRes.code === 0) {
    try {
      servesRepos =
        dependencies.parseServedReposFromSubjects(JSON.parse(ficRes.stdout)) ||
        null;
    } catch {
      servesRepos = null;
    }
  }
  context.json(200, { servesRepos });
}

// HTTP adapter for cloud-resource discovery. Manual stream reading and the
// top-level error envelope stay here; provider orchestration lives in the
// discovery service.
export async function handleDiscover(
  context: CanvasRequestContext,
  dependencies: AzureDiscoveryDependencies
): Promise<void> {
  // Read outside the try, exactly as the legacy arm did: a stream failure
  // propagates to the dispatcher instead of becoming the 200 error payload.
  const body = await context.readTextBody();
  const events: DiscoveryCommandEvent[] = [];
  const diagnostics =
    context.request.headers["x-radius-discovery-diagnostics"] === "1" ?
      { events }
    : undefined;
  const answer = (result: unknown): void =>
    context.json(
      200,
      diagnostics ? { ...record(result), diagnostics } : result
    );
  try {
    // Deliberately not normalized through a `record()` guard: `null` throws
    // when the service reads a property, while bare numbers and strings permit
    // property reads and fall through to AWS discovery, matching the legacy arm.
    const data = JSON.parse(body) as DiscoveryRequest;
    answer(
      await discoverResources(
        data,
        diagnostics ?
          {
            ...dependencies,
            runCli: observeDiscoveryCommands(
              dependencies.runCli,
              events,
              Date.now
            )
          }
        : dependencies
      )
    );
  } catch (e) {
    answer({
      error: errorMessage(e),
      clusters: [],
      resourceGroups: [],
      namespaces: ["default"],
      vpcs: [],
      subnets: []
    });
  }
}

// Lists the GKE clusters a GCP environment can use. A malformed body or a
// switched-off GCP answers 400; everything else answers 200 with the result,
// whose `error` names a failed listing.
export async function handleDiscoverGke(
  context: CanvasRequestContext,
  dependencies: AzureDiscoveryDependencies
): Promise<void> {
  const gcp = dependencies.gcp ?? GCP_OFF;
  const body = await context.readTextBody();
  if (!gcp.enabled || !dependencies.runGcloud) {
    context.json(400, {
      error: "GCP environments aren't turned on.",
      code: "provider-unsupported",
      clusters: []
    });
    return;
  }
  let data: Record<string, unknown>;
  try {
    data = record(JSON.parse(body || "{}"));
  } catch {
    context.json(400, {
      error: "Invalid request body.",
      code: "invalid-json",
      clusters: []
    });
    return;
  }
  context.json(
    200,
    await discoverGkeClusters(
      { projectId: data.projectId, region: data.region },
      { runGcloud: dependencies.runGcloud, fake: gcp.fake }
    )
  );
}

export function createAzureDiscoveryRoutes(
  dependencies: AzureDiscoveryDependencies
): RouteHandlerRegistry {
  return {
    "GET /api/list-azure-app-registrations": (context) =>
      handleListAzureAppRegistrations(context, dependencies),
    "GET /api/azure-app-serves-repos": (context) =>
      handleAzureAppServesRepos(context, dependencies),
    "POST /api/discover": (context) => handleDiscover(context, dependencies),
    "POST /api/discover-gke": (context) =>
      handleDiscoverGke(context, dependencies)
  };
}
