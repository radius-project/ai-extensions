// Generation origin record for the skill-authored application model.
//
// `.radius/app.bicep` is written by the Radius modeling skills. The file still
// exists after the source moves on: a model generated from an older commit, or
// by a different generator, would show a picture of source that has changed if
// a graph view rendered it only because it exists.
//
// Each skill therefore writes a sibling `.radius/app.origin.json` when its check
// passes, recording what the model was generated FROM. The stage skills
// (radius-app-model, radius-app-plan, radius-app-deploy) also record their
// `stage` and, from a plan on, the `provider`. Only the deploy check
// (appModelDeployRefusal) reads them, so a record without them parses the same
// way. This module owns that record's format, the freshness decision made from
// it, and the deploy check. It is pure: callers supply
// the model text, the origin text, the branch head commit, and the current
// generator version, and get back a classification.
//
// Validity is derived from the origin record rather than re-proved by compiling on every
// open. A skill only writes the record after its Bicep check passes, so a
// record whose `appBicepHash` still matches the file on disk is a statement
// that those exact bytes passed that check. When the
// hash does not match (or there is no record at all) the model is simply
// unverified, which this module reports so the caller can route it back through
// the skill instead of rendering a possibly-broken model.

import { compareRadiusVersions } from "./radius-rules.mjs";

// Repo-relative location of the origin record, next to the model it describes.
export const APP_ORIGIN_REPO_PATH = ".radius/app.origin.json";

// Older layouts keep the model at the repository root, and the record is written
// beside whichever model the generator wrote, so readers must check both.
export const APP_ORIGIN_ROOT_PATH = "app.origin.json";

// The stage skill whose check wrote the record.
export type AppModelStage = "model" | "plan" | "deploy";

const APP_MODEL_STAGES: readonly AppModelStage[] = ["model", "plan", "deploy"];

export interface AppOrigin {
  // ISO-8601 timestamp of the generation that produced the model.
  generatedAt: string;
  // Full commit SHA of the source the model was generated from.
  sourceCommit: string;
  // Version of the generator that ran, or "" when the record has none. The
  // stage skills do not write it. The generator-drift check is skipped for an
  // empty value rather than treating "unknown" as a version that differs.
  skillVersion: string;
  // Radius version the app model was checked against: the tag of the Radius
  // Bicep extension in the pin the Bicep checker compiled with, such as `0.60`,
  // `0.61.0-rc1`, or `latest`. Empty when the writer could not read the pin, and
  // in every record written before the field existed. The Radius version check
  // is skipped then, for the same reason as a blank `skillVersion`.
  radiusVersion: string;
  // `sha256:<hex>` fingerprint of app.bicep exactly as the generator wrote it.
  // Re-fingerprinting the file on disk and comparing answers two questions at
  // once: whether a human has edited it since, and (because the generator
  // records only after its Bicep checker passes) whether the bytes now on disk
  // are the ones that were proven to compile.
  appBicepHash: string;
  // Written only by the stage skills. Absent in a record from the older
  // radius-app-bicep skill.
  stage?: AppModelStage;
  // Provider the model was planned for, such as `azure`. Written by
  // radius-app-plan and kept by radius-app-deploy.
  provider?: string;
}

export type AppModelFreshnessStatus =
  // No model on the branch at all. It has to be generated from scratch.
  | "missing"
  // Model exists but carries no usable origin record, so neither its source revision
  // nor its validity can be established.
  | "unrecorded"
  // Model no longer matches the bytes the recorded generation produced, so a
  // human edited it after generation, AND something else already calls for a
  // regeneration. An edit on its own is not reported here: see the ordering
  // note on `evaluateAppModelFreshness`.
  | "manually-edited"
  // Source moved on since the model was generated.
  | "source-changed"
  // A different generator version produced the model.
  | "generator-changed"
  // The installed Radius CLI uses a newer Radius version than the model was
  // checked against, so the model may no longer compile.
  | "radius-version-changed"
  // The installed Radius CLI uses an OLDER Radius version than the model was
  // generated with, usually because this plugin is behind a teammate's. Not
  // stale: a regeneration here could not succeed, and if it could it would move
  // the model back to older types for everyone on the newer plugin.
  | "radius-cli-outdated"
  | "up-to-date";

export interface AppModelFreshness {
  status: AppModelFreshnessStatus;
  // True for every status that warrants regenerating before the model is
  // trusted. `missing` is not stale, since there is nothing to refresh and it
  // has to be generated, so callers can keep the two paths distinct.
  stale: boolean;
  // True when regenerating could destroy work that exists nowhere else, so the
  // user has to approve the overwrite first. Two cases qualify: a model edited
  // after it was generated, and a model with no origin record that git cannot
  // give back. A model with no record that IS committed and clean does not:
  // nothing shows anyone touched it, git still has it, and every model written
  // before records existed would otherwise prompt on its first graph open.
  requiresConfirmation: boolean;
  // Human-readable statement of the evidence, safe to put in an agent prompt.
  reason: string;
  // Fingerprint of the model this verdict describes, or "" when there is none.
  // Not a comparison result: it identifies WHICH model was judged. A recorded
  // model is identified by its record, but an unrecorded one has no record, so
  // this is the only thing that tells two of them apart. See freshnessIdentity.
  appBicepHash: string;
  origin: AppOrigin | null;
}

export interface AppModelFreshnessInput {
  // The model text on the target branch, or null/empty when there is none.
  model: string | null | undefined;
  // Raw `.radius/app.origin.json` text on the target branch, when present.
  originText: string | null | undefined;
  // Head commit of the target branch. Empty when it could not be resolved.
  headCommit?: string | null;
  // Whether the application source actually changed between the recorded commit
  // and the branch head, ignoring the model's own directory. Supplied by callers
  // that can answer it (the local worktree), and left undefined by callers that
  // cannot. A plain head-commit comparison is the fallback then.
  //
  // This exists because head equality alone is not a usable freshness test: the
  // act of committing a freshly generated model advances the head past the
  // commit that model recorded, so every committed model would immediately
  // report itself stale, regenerate, and be stale again on the next commit.
  sourceChanged?: boolean;
  // Current generator version. Empty when it could not be resolved.
  generatorVersion?: string | null;
  // Radius version the installed Radius CLI compiles with, in the same form as
  // `AppOrigin.radiusVersion`. Empty when it could not be resolved.
  radiusVersion?: string | null;
  // Whether the model on disk could be recovered after an overwrite, because it
  // is committed and unmodified. Only consulted when there is no origin record,
  // where it decides whether replacing the file can destroy anything. Undefined
  // means unknown, which is treated as "not recoverable": we would rather ask
  // than overwrite a file we cannot show is safe to overwrite.
  modelRecoverable?: boolean;
  // Fingerprints the model the same way the writer did. Injected because this
  // package must stay free of Node built-ins (see normalizeAppBicep).
  hashAppBicep(content: string): string;
}

function optionalString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export { normalizeAppBicep } from "./radius-rules.mjs";

// Parses an origin record, returning null for anything this module cannot trust:
// malformed JSON, a non-object, or a missing/blank `generatedAt`,
// `sourceCommit`, or `appBicepHash`. Those three are load-bearing: without any
// one of them the record cannot answer the question it exists to answer.
// `skillVersion` and `radiusVersion` are allowed to be blank: an unresolvable
// version is a missing fact, and the writer recording it as such is better than
// refusing to record it at all, which would report every generated model as
// unverified. A record written before `radiusVersion` existed reads as blank.
// `stage` is kept only when it names a stage, and `provider` only when it is
// a nonblank string; any other value reads as absent.
export function parseAppOrigin(text: unknown): AppOrigin | null {
  if (typeof text !== "string" || !text.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const fields = parsed as Record<string, unknown>;
  const stage = APP_MODEL_STAGES.find(
    (candidate) => candidate === optionalString(fields.stage)
  );
  const provider = optionalString(fields.provider);
  const origin: AppOrigin = {
    generatedAt: optionalString(fields.generatedAt),
    sourceCommit: optionalString(fields.sourceCommit),
    skillVersion: optionalString(fields.skillVersion),
    radiusVersion: optionalString(fields.radiusVersion),
    appBicepHash: optionalString(fields.appBicepHash),
    ...(stage ? { stage } : {}),
    ...(provider ? { provider } : {})
  };
  if (!origin.generatedAt || !origin.sourceCommit || !origin.appBicepHash) {
    return null;
  }
  return origin;
}

export interface AppModelDeployInput {
  // The parsed `.radius/app.origin.json` on the deployed branch, or null.
  origin: AppOrigin | null;
  // Fingerprint of `.radius/app.bicep` on the same branch.
  appBicepHash: string;
  branch: string;
  environment: string;
  // The provider of the environment the model deploys to.
  provider: string;
}

const STAGE_SKILL: Record<AppModelStage, string> = {
  model: "radius-app-model",
  plan: "radius-app-plan",
  deploy: "radius-app-deploy"
};

// Why `.radius/app.bicep` on a branch must not deploy, or undefined when it
// may. A model that the stage skills wrote is ready only after
// radius-app-deploy checked those exact bytes for the deploy's provider. A
// record without a stage comes from before the stage skills, so that model
// deploys as it always has.
export function appModelDeployRefusal({
  origin,
  appBicepHash,
  branch,
  environment,
  provider
}: AppModelDeployInput): string | undefined {
  if (!origin?.stage) return undefined;
  const notReady = `The application model on branch \`${branch}\` is not ready to deploy:`;
  const record = "`.radius/app.origin.json`";
  const replan = `Run radius-app-plan for ${provider} and then radius-app-deploy.`;
  const finish =
    "Commit and push `.radius/app.bicep` and `.radius/app.origin.json`, then deploy again. Nothing was deployed.";
  if (origin.appBicepHash !== appBicepHash)
    return `${notReady} \`.radius/app.bicep\` changed after ${STAGE_SKILL[origin.stage]} checked it. ${replan} ${finish}`;
  if (origin.stage === "model")
    return `${notReady} ${record} says that radius-app-model was the last stage to check it. ${replan} ${finish}`;
  if (origin.provider !== provider)
    return `${notReady} ${
      origin.provider ?
        `${record} says that it was planned for ${origin.provider}`
      : `${record} does not record the provider it was planned for`
    }, but environment \`${environment}\` uses ${provider}. ${replan} ${finish}`;
  if (origin.stage === "plan")
    return `${notReady} ${record} says that radius-app-plan was the last stage to check it. Run radius-app-deploy. ${finish}`;
  return undefined;
}

// Canonical serialization: fixed key order, two-space indent, trailing newline.
// The record is machine-written and machine-read, so a stable byte layout keeps
// a regeneration from showing up as a diff when nothing actually changed.
export function serializeAppOrigin(origin: AppOrigin): string {
  return `${JSON.stringify(
    {
      generatedAt: origin.generatedAt,
      sourceCommit: origin.sourceCommit,
      skillVersion: origin.skillVersion,
      radiusVersion: origin.radiusVersion,
      appBicepHash: origin.appBicepHash
    },
    null,
    2
  )}\n`;
}

function freshness(
  status: AppModelFreshnessStatus,
  reason: string,
  origin: AppOrigin | null,
  requiresConfirmation = false,
  appBicepHash = ""
): AppModelFreshness {
  return {
    status,
    stale:
      status !== "up-to-date" &&
      status !== "missing" &&
      status !== "radius-cli-outdated",
    requiresConfirmation,
    reason,
    appBicepHash,
    origin
  };
}

// Identity of one freshness verdict, for callers that report a problem once and
// then stay quiet until it changes. Reporting the same thing on every graph open
// is noise, but sharing a key across two different situations is worse: the
// second one is never reported at all.
//
// A recorded model is identified by the record it carries. An unrecorded model
// has none, so every one of them on a branch would otherwise look identical, and
// swapping the file for a different one would go unnoticed. Its own bytes stand
// in for the record there.
//
// `requiresConfirmation` is part of the identity because it can flip without the
// model changing at all: committing the file, or adding a gitignore rule that
// matches it, changes whether replacing it would destroy anything. Two verdicts
// that call for different actions must never share a key, whatever the model.
export function freshnessIdentity(status: AppModelFreshness): string {
  return [
    status.origin?.sourceCommit ?? "",
    status.origin?.skillVersion ?? "",
    status.origin?.radiusVersion ?? "",
    status.origin ? "" : status.appBicepHash,
    status.requiresConfirmation ? "confirm" : "auto"
  ].join("/");
}

// Classifies the model on a branch. Unknown facts fail OPEN (reported as
// up-to-date) rather than triggering a refresh: regeneration overwrites the
// user's model, so it must be driven by positive evidence of staleness, never by
// our own inability to resolve a commit or a version.
//
// A manual edit is deliberately checked LAST, against the others, rather than
// first. On its own an edit is not a reason to regenerate: if the source and the
// generator both still match, the model describes the current source and the
// only thing we cannot say is that we wrote it. Reporting that would ask the
// user to justify their own edit on every graph open, forever, since an edit is
// permanent and there is no way for them to accept it. So an edit only matters
// once something else already calls for a regeneration, which is exactly when
// the overwrite would cost them work and their answer changes what we do.
//
// The edit is not load-bearing for validity either. `rad app graph` compiles the
// model to build the graph, so a broken edit surfaces its own compile error on
// the graph surface, which is a better signal than a warning we could give.
export function evaluateAppModelFreshness(
  input: AppModelFreshnessInput
): AppModelFreshness {
  const model = typeof input.model === "string" ? input.model : "";
  if (!model.trim()) {
    return freshness("missing", "No application model exists yet.", null);
  }

  const appBicepHash = input.hashAppBicep(model);
  const origin = parseAppOrigin(input.originText);
  if (!origin) {
    // Without a record we cannot tell whether anyone edited this model, so the
    // question we can answer instead is whether overwriting it would cost them
    // anything. A committed, unmodified file survives in git, and regeneration
    // writes only the working tree, so the user can read the diff and undo it.
    // An untracked or already-modified file exists nowhere else, so replacing
    // it is final and is theirs to approve.
    const recoverable = input.modelRecoverable === true;
    const unrecorded = `The model has no usable ${APP_ORIGIN_REPO_PATH} origin record, so the source revision it was generated from and whether it still compiles cannot be established.`;
    // Three distinct answers, and they must not be collapsed. Saying the file
    // is untracked when git simply could not be reached asserts a fact we never
    // established, which is the same mistake as calling an unverifiable model
    // out of date. Both still require confirmation; only the wording differs.
    const detail =
      input.modelRecoverable === false ?
        " It also has uncommitted changes or is untracked, so regenerating it would discard content that exists nowhere else."
      : " Git could not say whether it is committed, so there is no way to show that regenerating it would leave a copy behind.";
    return freshness(
      "unrecorded",
      recoverable ? unrecorded : `${unrecorded}${detail}`,
      null,
      !recoverable,
      appBicepHash
    );
  }

  const edited = origin.appBicepHash !== appBicepHash;

  // Checked before any drift. An older CLI cannot regenerate this model: the
  // pin in bicepconfig.json names the newer Radius version, and the skill
  // refuses to move a pin backwards. Asking for a refresh would only produce a
  // modeling run that fails, and on a shared branch a regeneration that did
  // succeed would move the model back to older types for everyone else.
  const radiusVersion = optionalString(input.radiusVersion);
  const radiusOrder =
    origin.radiusVersion && radiusVersion ?
      compareRadiusVersions(origin.radiusVersion, radiusVersion)
    : null;
  if (radiusOrder !== null && radiusOrder > 0) {
    return freshness(
      "radius-cli-outdated",
      `The model was generated with Radius ${origin.radiusVersion}, but the installed Radius CLI uses the older ${radiusVersion}. Update the Radius plugin to keep working with this model.`,
      origin,
      false,
      appBicepHash
    );
  }

  const headCommit = optionalString(input.headCommit);
  // A caller that could inspect the source answers directly; otherwise fall back
  // to head equality, which is coarse but is all a remote branch can offer.
  const sourceMoved =
    input.sourceChanged ??
    (headCommit ? headCommit !== origin.sourceCommit : false);
  const generatorVersion = optionalString(input.generatorVersion);
  const generatorMoved = Boolean(
    generatorVersion &&
    origin.skillVersion &&
    generatorVersion !== origin.skillVersion
  );
  const radiusMoved = radiusOrder !== null && radiusOrder < 0;

  const drifted: AppModelFreshnessStatus | null =
    sourceMoved ? "source-changed"
    : generatorMoved ? "generator-changed"
    : radiusMoved ? "radius-version-changed"
    : null;
  // A head that still matches the recorded commit means the change is only in
  // the working tree, so naming the head as where the branch "moved" would
  // repeat the recorded commit.
  const sourceChange =
    !headCommit ? "the source has changed since"
    : headCommit === origin.sourceCommit ?
      "the working tree has uncommitted source changes"
    : `the source has changed since (the branch is now at ${headCommit})`;
  const driftReason =
    sourceMoved ?
      `The model was generated from commit ${origin.sourceCommit}, but ${sourceChange}, so it may no longer describe the current source.`
    : generatorMoved ?
      `The model was generated by radius-app-bicep ${origin.skillVersion}, but ${generatorVersion} is installed now.`
    : `The model was generated with Radius ${origin.radiusVersion}, but the installed Radius CLI uses ${radiusVersion}, so it may no longer compile.`;

  if (!drifted) {
    return freshness(
      "up-to-date",
      edited ?
        `The model is current with commit ${origin.sourceCommit}, though it no longer matches the content recorded in ${APP_ORIGIN_REPO_PATH}, so it was edited after it was generated.`
      : `The model is current with commit ${origin.sourceCommit}.`,
      origin,
      false,
      appBicepHash
    );
  }

  if (edited) {
    return freshness(
      "manually-edited",
      `${driftReason} It was also edited after it was generated, so it no longer matches the content recorded in ${APP_ORIGIN_REPO_PATH} and regenerating it would discard those edits.`,
      origin,
      true,
      appBicepHash
    );
  }

  return freshness(drifted, driftReason, origin, false, appBicepHash);
}
