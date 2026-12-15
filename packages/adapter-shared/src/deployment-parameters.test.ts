import { describe, it, expect } from "vitest";
import { parseBicepParams } from "@radius-project/core";
import { autogenValue, resolveDeployParams } from "./deployment-parameters.js";

describe("deployment parameter generation", () => {
  it.each([
    ["int", /^\d+$/],
    ["INT", /^\d+$/],
    ["bool", /^false$/],
    [undefined, /^[A-Za-z0-9_-]{24}$/],
    ["string", /^[A-Za-z0-9_-]{24}$/]
  ])("generates a valid %s value", (type, expected) => {
    expect(autogenValue(type)).toMatch(expected);
  });

  // The MongoDB Recipes pass a generated @secure() password to Amazon
  // DocumentDB, which takes 8 to 99 printable ASCII characters without /, @,
  // ", or spaces (radius-project/radius#14107). This is the AWS Recipe's own
  // list of the characters it allows.
  const documentDbPasswordCharacters =
    "!#$%&'()*+,-.0123456789:;<=>?ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~";

  it("generates a password that Amazon DocumentDB accepts", () => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const password = autogenValue("string");
      expect(password.length).toBeGreaterThanOrEqual(8);
      expect(password.length).toBeLessThanOrEqual(99);
      expect(
        [...password].filter(
          (character) => !documentDbPasswordCharacters.includes(character)
        )
      ).toEqual([]);
    }
  });

  it("binds generation for missing values without replacing user values", () => {
    const parameters = parseBicepParams("param value string");
    expect(resolveDeployParams(parameters).value).toMatch(
      /^[A-Za-z0-9_-]{24}$/
    );
    expect(resolveDeployParams(parameters, { value: "chosen" })).toEqual({
      value: "chosen"
    });
  });
});
