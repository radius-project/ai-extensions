import { describe, expect, it } from "vitest";
import { STAGING_DIR_PREFIX, isStagingDirName } from "./app-staging.js";

describe("staging directory names", () => {
  it.each([
    [`${STAGING_DIR_PREFIX}abc`, true],
    [STAGING_DIR_PREFIX, false],
    ["app.bicep", false],
    [42, false]
  ])("recognizes %s as a staging directory: %s", (name, expected) => {
    expect(isStagingDirName(name)).toBe(expected);
  });
});
