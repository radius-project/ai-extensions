import { describe, expect, it } from "vitest";
import {
  AWS_RECIPE_STAGE_DEFAULT,
  AWS_RECIPE_STAGE_ENV,
  AWS_S3_CASE_DEFAULT,
  AWS_S3_CASE_ENV,
  resolveAwsJourneyProfile
} from "./aws-journey-profile.js";

function profile(recipeStage?: string, s3Case?: string) {
  return resolveAwsJourneyProfile({
    [AWS_RECIPE_STAGE_ENV]: recipeStage,
    [AWS_S3_CASE_ENV]: s3Case
  });
}

describe("resolveAwsJourneyProfile", () => {
  it.each([undefined, "", "  "])(
    "uses both defaults when neither switch is set (%j)",
    (value) => {
      const expected =
        AWS_RECIPE_STAGE_DEFAULT ?
          AWS_S3_CASE_DEFAULT ? "s3-case"
          : "recipes"
        : "baseline";
      expect(profile(value, value)).toBe(expected);
    }
  );

  it.each([
    ["off", "off", "baseline"],
    ["on", "off", "recipes"],
    [" ON ", "", "recipes"],
    ["on", "on", "s3-case"],
    ["On", " on", "s3-case"]
  ] as const)(
    "reads recipe stage %j and S3 case %j as %s",
    (recipeStage, s3Case, expected) => {
      expect(profile(recipeStage, s3Case)).toBe(expected);
    }
  );

  it("refuses the S3 case without the recipe stage, which deploys the bucket", () => {
    expect(() => profile("off", "on")).toThrow(
      `${AWS_S3_CASE_ENV} needs the recipe stage, which deploys the bucket. Set ${AWS_RECIPE_STAGE_ENV} to on too.`
    );
  });

  it.each([
    ["true", "off", AWS_RECIPE_STAGE_ENV, "true"],
    ["default", "off", AWS_RECIPE_STAGE_ENV, "default"],
    ["on", "yes", AWS_S3_CASE_ENV, "yes"],
    ["on", "1", AWS_S3_CASE_ENV, "1"]
  ])(
    "refuses recipe stage %j with S3 case %j rather than run another profile",
    (recipeStage, s3Case, name, value) => {
      expect(() => profile(recipeStage, s3Case)).toThrow(
        `${name} must be on or off, or unset for the default; got "${value}".`
      );
    }
  );
});
