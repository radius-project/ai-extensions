import { describe, expect, it } from "vitest";
import {
  AWS_RECIPE_STAGE_DEFAULT,
  AWS_RECIPE_STAGE_ENV,
  resolveAwsRecipeStage
} from "./aws-recipe-stage.js";

describe("resolveAwsRecipeStage", () => {
  it.each([undefined, "", "  "])("uses the default for %j", (value) => {
    expect(resolveAwsRecipeStage(value)).toBe(AWS_RECIPE_STAGE_DEFAULT);
  });

  it.each([
    ["on", true],
    [" ON ", true],
    ["off", false],
    ["Off", false]
  ])("reads %j as %s", (value, expected) => {
    expect(resolveAwsRecipeStage(value)).toBe(expected);
  });

  it.each(["true", "1", "yes", "default"])(
    "refuses %j rather than run the other profile",
    (value) => {
      expect(() => resolveAwsRecipeStage(value)).toThrow(
        `${AWS_RECIPE_STAGE_ENV} must be on or off, or unset for the default; got "${value}".`
      );
    }
  );
});
