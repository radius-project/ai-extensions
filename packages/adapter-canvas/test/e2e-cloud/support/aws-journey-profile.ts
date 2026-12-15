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
//   bucket delete for about 41 minutes first, so this runs only when a run
//   is dispatched by hand, never in the nightly.
//
// The recipe stage is on by default, now that the Radius Canvas pins an
// aws-eks recipe pack with those recipes (#1374) and Radius edge has the
// released types their connections need (#1373). The S3 case stays off by
// default. A run overrides either switch with its environment variable.

export const AWS_RECIPE_STAGE_DEFAULT: boolean = true;
export const AWS_S3_CASE_DEFAULT: boolean = false;

export const AWS_RECIPE_STAGE_ENV = "RADIUS_CLOUD_E2E_AWS_RECIPE_STAGE";
export const AWS_S3_CASE_ENV = "RADIUS_CLOUD_E2E_AWS_S3_CASE";

export const AWS_JOURNEY_PROFILES = ["baseline", "recipes", "s3-case"] as const;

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
 * Whether the profile runs the failed-deploy stages: a deploy to the second
 * environment that Kubernetes rejects, then its fix and an ordinary delete.
 * The S3 case skips them, because its blocked delete leaves no room for them
 * in the job; the nightly's profile runs them.
 */
export function awsRunsFailedDeploy(profile: AwsJourneyProfile): boolean {
  return profile !== "s3-case";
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
  if (s3Case && !recipeStage)
    throw new Error(
      `${AWS_S3_CASE_ENV} needs the recipe stage, which deploys the bucket. Set ${AWS_RECIPE_STAGE_ENV} to on too.`
    );
  if (s3Case) return "s3-case";
  return recipeStage ? "recipes" : "baseline";
}
