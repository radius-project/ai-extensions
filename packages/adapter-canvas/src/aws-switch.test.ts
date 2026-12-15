import { describe, expect, it } from "vitest";
import { AWS_SWITCH_VARIABLE, readAwsSwitch } from "./aws-switch.js";

describe("readAwsSwitch", () => {
  it("is off only when the variable is exactly 0", () => {
    expect(readAwsSwitch({ [AWS_SWITCH_VARIABLE]: "0" })).toBe(false);
  });

  it.each([undefined, "", "1", "false", "no", " 0", "0 "])(
    "stays on for %j",
    (value) => {
      expect(readAwsSwitch({ [AWS_SWITCH_VARIABLE]: value })).toBe(true);
    }
  );

  it("stays on when the variable is absent", () => {
    expect(readAwsSwitch({})).toBe(true);
  });
});
