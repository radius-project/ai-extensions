// Canvas adapter — deciding whether a delete button may offer the forced
// delete, shared by both pages that own a delete control.
//
// A delete can fail in two ways no ordinary retry will ever clear: the control
// plane still holds a resource in a non-terminal state
// (radius-project/ai-extensions#283), or Radius can't confirm what a failed
// recipe deployment created (radius-project/ai-extensions#1302). Forcing is the
// only way out, but it drops records whose external resources may still exist,
// so it is offered only when the server can prove one of those failures. Every
// other answer — a refused probe, an inconclusive one, a transport failure —
// leaves the ordinary delete confirmation in place.

import { isRecord, readBoolean, readString, readStringArray } from "./json.js";
import type { BrowserContext } from "./ports.js";

export const DELETE_CONFLICT_PATH = "/api/delete-conflict";
export const FORCED_DELETE_RESULT_PATH = "/api/forced-delete-result";

/** The status a deployment carries once one of its deletes has failed. */
export const DELETE_FAILED_STATUS = "delete-failed";

/** Told to the user once a forced delete finishes, because it may orphan. */
export const FORCE_DELETE_ORPHAN_NOTICE =
  "This delete was forced, so external resources Radius couldn't clean up may remain in your cloud provider and need manual cleanup.";

/** The caution the `rad` CLI prints for a forced delete, shown before it runs. */
export const FORCE_DELETE_ORPHAN_WARNING =
  "Force deleting an application. Resources in non-terminal states may leave orphaned external resources that require manual cleanup.";

export interface ForceDeletePrompt {
  readonly title: string;
  readonly message: string;
  readonly usageLabel: string;
  readonly usage: readonly string[];
  readonly showUsageWithoutItems: true;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
}

/**
 * The forced-delete question, in the repository's lighter confirmation shape.
 * The full three-step type-to-confirm flow was already answered for the delete
 * that failed, so forcing asks the one thing that is genuinely new: whether to
 * proceed past the failure the server proved.
 */
export function forceDeletePrompt(
  application: string,
  environment: string,
  conflict: Pick<
    DeleteConflictResult,
    | "resourceState"
    | "cleanupInventoryUnavailable"
    | "unrecoverableDeployments"
    | "forced"
  >
): ForceDeletePrompt {
  // A force that hit this same failure says it is holding out longer than one
  // force could clear. Forcing again is still the only way to free the
  // deployment, so it stays on offer — but the user is told the odds changed,
  // because the likely next step is cleaning up in the provider.
  const repeat =
    conflict.forced ?
      " The previous delete was already forced and hit this same conflict, so this one may not clear it either — expect to check your cloud provider for leftover resources."
    : "";
  const prompt = {
    title: "Force delete this deployment?",
    showUsageWithoutItems: true,
    confirmLabel: "Force delete",
    cancelLabel: "Cancel"
  } as const;
  if (!conflict.cleanupInventoryUnavailable) {
    const state =
      conflict.resourceState === "" ?
        "a non-terminal"
      : `the "${conflict.resourceState}"`;
    return {
      ...prompt,
      message: `Deleting "${application}" from "${environment}" failed because the deployment is still in ${state} state, and it may still be updating. Force deleting removes it from Radius without waiting for that update to finish.${repeat}`,
      usageLabel: FORCE_DELETE_ORPHAN_WARNING,
      usage: []
    };
  }
  const stuck =
    conflict.resourceState === "" ?
      ""
    : ` A resource is also still in the "${conflict.resourceState}" state and may still be updating.`;
  const deployments = conflict.unrecoverableDeployments;
  return {
    ...prompt,
    message: `Deleting "${application}" from "${environment}" failed because Radius can't confirm which resources a failed recipe deployment created, so they may still exist.${stuck} Force deleting removes the application from Radius and skips cleanup for that deployment. Check your cloud provider for its leftover resources and remove them by hand.${repeat}`,
    usageLabel:
      deployments.length > 0 ?
        "Radius can't confirm what these recipe deployments created:"
      : FORCE_DELETE_ORPHAN_WARNING,
    usage: deployments
  };
}

export interface DeleteConflictRequest {
  readonly repo: string;
  readonly environment: string;
  readonly application: string;
  readonly deploymentId?: string;
  readonly runUrl?: string;
  readonly deleteLogin?: string;
}

export interface DeleteConflictResult {
  readonly conflict: boolean;
  readonly resourceState: string;
  readonly cleanupInventoryUnavailable: boolean;
  readonly unrecoverableDeployments: readonly string[];
  readonly forced: boolean;
  readonly detail: string;
}

const NO_CONFLICT: DeleteConflictResult = {
  conflict: false,
  resourceState: "",
  cleanupInventoryUnavailable: false,
  unrecoverableDeployments: [],
  forced: false,
  detail: ""
};

export function deleteConflictUrl(request: DeleteConflictRequest): string {
  const query = [
    `repo=${encodeURIComponent(request.repo)}`,
    `environment=${encodeURIComponent(request.environment)}`,
    `application=${encodeURIComponent(request.application)}`,
    ...(request.deploymentId ?
      [`deploymentId=${encodeURIComponent(request.deploymentId)}`]
    : []),
    ...(request.runUrl ? [`runUrl=${encodeURIComponent(request.runUrl)}`] : []),
    ...(request.deleteLogin ?
      [`deleteLogin=${encodeURIComponent(request.deleteLogin)}`]
    : [])
  ].join("&");
  return `${DELETE_CONFLICT_PATH}?${query}`;
}

export function parseDeleteConflict(payload: unknown): DeleteConflictResult {
  if (!isRecord(payload)) return NO_CONFLICT;
  const conflict = readBoolean(payload, "conflict");
  const resourceState = readString(payload, "resourceState");
  const cleanupInventoryUnavailable = readBoolean(
    payload,
    "cleanupInventoryUnavailable"
  );
  // A conflict without the failure that caused it is not the proof this gate
  // needs, so it is treated as no conflict rather than as a nameless one.
  if (!conflict || (resourceState === "" && !cleanupInventoryUnavailable)) {
    return { ...NO_CONFLICT, detail: readString(payload, "detail") };
  }
  return {
    conflict: true,
    resourceState,
    cleanupInventoryUnavailable,
    unrecoverableDeployments:
      cleanupInventoryUnavailable ?
        readStringArray(payload, "unrecoverableDeployments")
      : [],
    forced: readBoolean(payload, "forced"),
    detail: readString(payload, "detail")
  };
}

/**
 * Ask the server whether the last delete of this deployment failed with a
 * conflict only force gets past. Never rejects: an unavailable or refused probe
 * reports no conflict, which keeps the ordinary delete path in place.
 */
export function probeDeleteConflict(
  context: BrowserContext,
  request: DeleteConflictRequest
): Promise<DeleteConflictResult> {
  if (
    request.repo === "" ||
    request.environment === "" ||
    request.application === ""
  ) {
    return Promise.resolve(NO_CONFLICT);
  }
  return context.net
    .fetch(deleteConflictUrl(request))
    .then((response) =>
      response.ok ? response.json() : Promise.resolve(undefined)
    )
    .then((payload) => parseDeleteConflict(payload))
    .catch(() => NO_CONFLICT);
}

export interface ForcedDeleteResultRequest {
  readonly repo: string;
  readonly application: string;
  readonly runUrl: string;
  readonly deleteLogin?: string;
}

export interface ForcedDeleteResult {
  readonly read: boolean;
  readonly skippedDeployments: readonly string[];
  readonly skippedListIncomplete: boolean;
}

const NOTHING_READ: ForcedDeleteResult = {
  read: false,
  skippedDeployments: [],
  skippedListIncomplete: false
};

export function parseForcedDeleteResult(payload: unknown): ForcedDeleteResult {
  if (!isRecord(payload) || !readBoolean(payload, "read")) return NOTHING_READ;
  return {
    read: true,
    skippedDeployments: readStringArray(payload, "skippedDeployments"),
    skippedListIncomplete: readBoolean(payload, "skippedListIncomplete")
  };
}

/**
 * Ask the server which recipe deployments a finished forced delete skipped.
 * Never rejects: anything it can't read reports nothing read, and the caller
 * points the user to the run instead.
 */
export function readForcedDeleteResult(
  context: BrowserContext,
  request: ForcedDeleteResultRequest
): Promise<ForcedDeleteResult> {
  if (request.repo === "" || request.application === "" || !request.runUrl)
    return Promise.resolve(NOTHING_READ);
  const query = [
    `repo=${encodeURIComponent(request.repo)}`,
    `application=${encodeURIComponent(request.application)}`,
    `runUrl=${encodeURIComponent(request.runUrl)}`,
    ...(request.deleteLogin ?
      [`deleteLogin=${encodeURIComponent(request.deleteLogin)}`]
    : [])
  ].join("&");
  return context.net
    .fetch(`${FORCED_DELETE_RESULT_PATH}?${query}`)
    .then((response) =>
      response.ok ? response.json() : Promise.resolve(undefined)
    )
    .then((payload) => parseForcedDeleteResult(payload))
    .catch(() => NOTHING_READ);
}

/**
 * What to tell the user about cleanup Radius skipped, once a forced delete
 * finished. Plain text: the caller escapes it for its output.
 */
export function forcedDeleteSkipNotice(result: ForcedDeleteResult): string {
  if (!result.read)
    return "Check the delete workflow run for recipe deployments Radius skipped.";
  const listed =
    result.skippedDeployments.length > 0 ?
      `Radius skipped, or may have skipped, cleanup for these failed recipe deployments, so resources they created may remain: ${result.skippedDeployments.join(", ")}. Check your cloud provider for them and remove them by hand.`
    : "";
  const unlisted =
    result.skippedListIncomplete ?
      "Not every recipe deployment Radius may have skipped is listed here. Check the delete workflow run for the full list."
    : "";
  return [listed, unlisted].filter((text) => text !== "").join(" ");
}
