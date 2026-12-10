// Whether the AWS journey runs its recipe stage: every aws-eks recipe service
// on the main environment, a probe that reaches each one, and an app delete
// that a bucket with objects fails before a retry removes everything (#1102).
//
// It stays off until the Radius Canvas pins an aws-eks recipe pack with those
// recipes (#1374), and Radius edge has the released types their connections
// need (#1373). To turn it on for every run, set the default to true. A run
// can override it with RADIUS_CLOUD_E2E_AWS_RECIPE_STAGE.

export const AWS_RECIPE_STAGE_DEFAULT: boolean = false;

export const AWS_RECIPE_STAGE_ENV = "RADIUS_CLOUD_E2E_AWS_RECIPE_STAGE";

/**
 * Reads the recipe stage from its environment value: "on" or "off", or the
 * default when unset or blank. Anything else fails, so a typo can't quietly
 * run the other profile.
 */
export function resolveAwsRecipeStage(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase() ?? "";
  if (normalized === "") return AWS_RECIPE_STAGE_DEFAULT;
  if (normalized === "on") return true;
  if (normalized === "off") return false;
  throw new Error(
    `${AWS_RECIPE_STAGE_ENV} must be on or off, or unset for the default; got "${value ?? ""}".`
  );
}
