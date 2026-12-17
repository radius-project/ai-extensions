import { describe, it, expect } from "vitest";
import { parseBicepParams } from "@radius-project/core";
import {
  autogenValue,
  generatePlannedValue,
  resolveDeployParams
} from "./deployment-parameters.js";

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

  it.each([
    [{ encoding: "text", length: 24, bytes: 18 }, /^[A-Za-z0-9_-]{24}$/],
    [{ encoding: "text", length: 33, bytes: 25 }, /^[A-Za-z0-9_-]{33}$/],
    [{ encoding: "hex", length: 64, bytes: 32 }, /^[0-9a-f]{64}$/],
    [{ encoding: "base64", length: 44, bytes: 33 }, /^[A-Za-z0-9+/]{44}$/],
    [{ encoding: "base64", length: 44, bytes: 32 }, /^[A-Za-z0-9+/]{43}=$/]
  ] as const)("generates %j", (plan, expected) => {
    expect(generatePlannedValue(plan)).toMatch(expected);
  });

  it("decodes a base64 value to the stated number of bytes", () => {
    const value = generatePlannedValue({
      encoding: "base64",
      length: 44,
      bytes: 32
    });
    expect(Buffer.from(value, "base64")).toHaveLength(32);
  });

  // The secrets LibreChat's Complete stage wrote, which deploy filled with 24
  // characters before it read their rules.
  it("generates values that meet each secret's length and format", () => {
    const resolved = resolveDeployParams(
      parseBicepParams(`@secure()
@minLength(64)
@maxLength(64)
@metadata({ format: 'hex' })
param credsKey string
@secure()
@minLength(32)
@maxLength(32)
@metadata({ format: 'hex' })
param credsIv string
@secure()
@minLength(32)
param jwtSecret string
@secure()
@minLength(32)
param adminSessionSecret string
@secure()
param mongoPassword string`)
    );

    expect(resolved.credsKey).toMatch(/^[0-9a-f]{64}$/);
    expect(resolved.credsIv).toMatch(/^[0-9a-f]{32}$/);
    expect(resolved.jwtSecret).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(resolved.adminSessionSecret).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(resolved.mongoPassword).toMatch(/^[A-Za-z0-9_-]{24}$/);
  });
});
