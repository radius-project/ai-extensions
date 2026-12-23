import { describe, expect, it } from "vitest";
import {
  AWS_FORCE_DELETE_CASE_DEFAULT,
  AWS_FORCE_DELETE_CASE_ENV,
  AWS_JOURNEY_PROFILES,
  AWS_RECIPE_STAGE_DEFAULT,
  AWS_RECIPE_STAGE_ENV,
  AWS_S3_CASE_DEFAULT,
  AWS_S3_CASE_ENV,
  awsRunsFailedDeploy,
  awsRunsFixedRedeploy,
  awsRunsForceDelete,
  resolveAwsJourneyProfile
} from "./aws-journey-profile.js";

function profile(recipeStage?: string, s3Case?: string, forceCase?: string) {
  return resolveAwsJourneyProfile({
    [AWS_RECIPE_STAGE_ENV]: recipeStage,
    [AWS_S3_CASE_ENV]: s3Case,
    [AWS_FORCE_DELETE_CASE_ENV]: forceCase
  });
}

describe("resolveAwsJourneyProfile", () => {
  it.each([undefined, "", "  "])(
    "uses both defaults when neither switch is set (%j)",
    (value) => {
      const expected =
        AWS_RECIPE_STAGE_DEFAULT ?
          AWS_S3_CASE_DEFAULT ? "s3-case"
          : AWS_FORCE_DELETE_CASE_DEFAULT ? "force-delete-case"
          : "recipes"
        : "baseline";
      expect(profile(value, value, value)).toBe(expected);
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

  it.each([
    ["on", "off", "on"],
    ["on", "", " On "],
    [undefined, undefined, "on"]
  ] as const)(
    "reads recipe stage %j, S3 case %j, and force-delete case %j as the force-delete case",
    (recipeStage, s3Case, forceCase) => {
      expect(profile(recipeStage, s3Case, forceCase)).toBe("force-delete-case");
    }
  );

  it("keeps the recipe profile when the force-delete case is off", () => {
    expect(profile("on", "off", "off")).toBe("recipes");
  });

  it("refuses the force-delete case without the recipe stage the nightly runs", () => {
    expect(() => profile("off", "off", "on")).toThrow(
      `${AWS_FORCE_DELETE_CASE_ENV} runs on the recipe stage, as the nightly does. Set ${AWS_RECIPE_STAGE_ENV} to on too.`
    );
  });

  it("refuses the S3 and force-delete cases together, which don't fit in one job", () => {
    expect(() => profile("on", "on", "on")).toThrow(
      `${AWS_S3_CASE_ENV} and ${AWS_FORCE_DELETE_CASE_ENV} don't fit in one job. Turn one off; each runs in its own weekly run.`
    );
  });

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

  it.each(["true", "yes"])(
    "refuses force-delete case %j rather than run another profile",
    (value) => {
      expect(() => profile("on", "off", value)).toThrow(
        `${AWS_FORCE_DELETE_CASE_ENV} must be on or off, or unset for the default; got "${value}".`
      );
    }
  );
});

describe("what each profile does after the failed deploy", () => {
  it.each([
    ["baseline", true, true, false],
    ["recipes", true, true, false],
    ["s3-case", false, false, false],
    ["force-delete-case", true, false, true]
  ] as const)(
    "%s: failed deploy %s, fixed redeploy %s, force delete %s",
    (journey, failedDeploy, fixedRedeploy, forceDelete) => {
      expect(awsRunsFailedDeploy(journey)).toBe(failedDeploy);
      expect(awsRunsFixedRedeploy(journey)).toBe(fixedRedeploy);
      expect(awsRunsForceDelete(journey)).toBe(forceDelete);
    }
  );

  it.each(AWS_JOURNEY_PROFILES)(
    "removes the failed deploy's app with exactly one recovery when %s runs it",
    (journey) => {
      const recoveries =
        Number(awsRunsFixedRedeploy(journey)) +
        Number(awsRunsForceDelete(journey));
      expect(recoveries).toBe(awsRunsFailedDeploy(journey) ? 1 : 0);
    }
  );
});
