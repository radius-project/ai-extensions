// Which AWS journey a run drives.
//
// - "baseline": the two MySQL databases, as the nightly ran before the
//   recipe stage.
// - "recipes": the recipe stage, which the nightly runs. Every other aws-eks
//   recipe service joins the app on the main environment, and a probe
//   reaches each one (#1102).
// - "s3-case": the recipe stage plus the S3 case. Before the app delete, the
//   app is deleted while its bucket has an object. That delete must fail and
//   keep both, then the test empties the bucket and the retried delete
//   removes everything (radius-project/radius#14106). Radius retries the
//   bucket delete for about 41 minutes first, so it leaves no room for the
//   failed-deploy stages, and it runs only in its own weekly run or when
//   dispatched by hand, never in the nightly.
// - "force-delete-case": the recipe stage, but after the failed deploy the
//   app is deleted without a fixed redeploy. Radius can't confirm what the
//   failed recipe deployment created, so the delete fails
//   (RecipeCleanupInventoryUnavailable); the canvas then offers force, and
//   the forced delete must leave nothing (#1301). It runs in its own weekly
//   run or when dispatched by hand.
//
// The recipe stage is on by default, now that the Radius Canvas pins an
// aws-eks recipe pack with those recipes (#1374) and Radius edge has the
// released types their connections need (#1373). The two cases stay off by
// default. A run overrides each switch with its environment variable.

export const AWS_RECIPE_STAGE_DEFAULT: boolean = true;
export const AWS_S3_CASE_DEFAULT: boolean = false;
export const AWS_FORCE_DELETE_CASE_DEFAULT: boolean = false;

export const AWS_RECIPE_STAGE_ENV = "RADIUS_CLOUD_E2E_AWS_RECIPE_STAGE";
export const AWS_S3_CASE_ENV = "RADIUS_CLOUD_E2E_AWS_S3_CASE";
export const AWS_FORCE_DELETE_CASE_ENV =
  "RADIUS_CLOUD_E2E_AWS_FORCE_DELETE_CASE";

export const AWS_JOURNEY_PROFILES = [
  "baseline",
  "recipes",
  "s3-case",
  "force-delete-case"
] as const;

export type AwsJourneyProfile = (typeof AWS_JOURNEY_PROFILES)[number];

// "on" or "off", or the default when unset or blank. Anything else fails, so
// a typo can't quietly run another profile.
function readSwitch(
  name: string,
  value: string | undefined,
  fallback: boolean
): boolean {
  const normalized = value?.trim().toLowerCase() ?? "";
  if (normalized === "") return fallback;
  if (normalized === "on") return true;
  if (normalized === "off") return false;
  throw new Error(
    `${name} must be on or off, or unset for the default; got "${value ?? ""}".`
  );
}

/**
 * Whether the profile runs the failed deploy: a deploy to the second
 * environment that Kubernetes rejects. The S3 case skips it, because its
 * blocked delete leaves no room in the job; every other profile runs it, then
 * removes the app with exactly one of the two recoveries below.
 */
export function awsRunsFailedDeploy(profile: AwsJourneyProfile): boolean {
  return profile !== "s3-case";
}

/** Whether the failed deploy is followed by its fix and an ordinary delete. */
export function awsRunsFixedRedeploy(profile: AwsJourneyProfile): boolean {
  return profile === "baseline" || profile === "recipes";
}

/** Whether the failed deploy is followed by a refused delete, then force. */
export function awsRunsForceDelete(profile: AwsJourneyProfile): boolean {
  return profile === "force-delete-case";
}

/** The journey a run's environment asks for. */
export function resolveAwsJourneyProfile(
  env: Readonly<Record<string, string | undefined>>
): AwsJourneyProfile {
  const recipeStage = readSwitch(
    AWS_RECIPE_STAGE_ENV,
    env[AWS_RECIPE_STAGE_ENV],
    AWS_RECIPE_STAGE_DEFAULT
  );
  const s3Case = readSwitch(
    AWS_S3_CASE_ENV,
    env[AWS_S3_CASE_ENV],
    AWS_S3_CASE_DEFAULT
  );
  const forceDeleteCase = readSwitch(
    AWS_FORCE_DELETE_CASE_ENV,
    env[AWS_FORCE_DELETE_CASE_ENV],
    AWS_FORCE_DELETE_CASE_DEFAULT
  );
  if (s3Case && !recipeStage)
    throw new Error(
      `${AWS_S3_CASE_ENV} needs the recipe stage, which deploys the bucket. Set ${AWS_RECIPE_STAGE_ENV} to on too.`
    );
  if (forceDeleteCase && !recipeStage)
    throw new Error(
      `${AWS_FORCE_DELETE_CASE_ENV} runs on the recipe stage, as the nightly does. Set ${AWS_RECIPE_STAGE_ENV} to on too.`
    );
  if (s3Case && forceDeleteCase)
    throw new Error(
      `${AWS_S3_CASE_ENV} and ${AWS_FORCE_DELETE_CASE_ENV} don't fit in one job. Turn one off; each runs in its own weekly run.`
    );
  if (s3Case) return "s3-case";
  if (forceDeleteCase) return "force-delete-case";
  return recipeStage ? "recipes" : "baseline";
}
