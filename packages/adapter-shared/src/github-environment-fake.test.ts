import { describe, expect, it } from "vitest";
import { createGitHubEnvironmentFake } from "../test/support/github-environment.js";

const ENV = "/repos/acme/widgets/environments/dev";

const createVariable = (name: string, value = "v") => [
  "api",
  "-X",
  "POST",
  `${ENV}/variables`,
  "-f",
  `name=${name}`,
  "-f",
  `value=${value}`
];
const setSecret = (name: string) => [
  "secret",
  "set",
  name,
  "--env",
  "dev",
  "--repo",
  "acme/widgets"
];

// The fake stands in for GitHub in the deploy parameter tests, so it has to
// refuse what GitHub refuses.
describe("the GitHub environment fake", () => {
  it("creates a variable once and answers 409 for any case of the same name", async () => {
    const github = createGitHubEnvironmentFake();

    expect((await github.runGh(createVariable("Lock", "a"))).code).toBe(0);
    expect(await github.runGh(createVariable("LOCK", "b"))).toEqual({
      code: 1,
      stdout: "",
      stderr: "gh: Already exists - Variable already exists (HTTP 409)"
    });
    expect(Object.fromEntries(github.variables)).toEqual({ LOCK: "a" });
  });

  it("reads and deletes a variable, and answers 404 once it is gone", async () => {
    const github = createGitHubEnvironmentFake({ variables: { lock: "a" } });

    expect(await github.runGh(["api", `${ENV}/variables/LOCK`])).toEqual({
      code: 0,
      stdout: "a",
      stderr: ""
    });
    expect(
      (await github.runGh(["api", "-X", "DELETE", `${ENV}/variables/lock`]))
        .code
    ).toBe(0);
    for (const args of [
      ["api", `${ENV}/variables/LOCK`],
      ["api", "-X", "DELETE", `${ENV}/variables/LOCK`]
    ])
      expect((await github.runGh(args)).stderr).toBe(
        "gh: Not Found (HTTP 404)"
      );
  });

  it.each(["GITHUB_TOKEN", "1ABC", "A-B", ""])(
    "rejects the name %j with 422",
    async (name) => {
      const github = createGitHubEnvironmentFake();

      expect((await github.runGh(createVariable(name))).stderr).toContain(
        "(HTTP 422)"
      );
      expect(
        (await github.runGhWithStdin(setSecret(name || "-"), "x")).stderr
      ).toContain("(HTTP 422)");
    }
  );

  it("stores secret names in upper case and lists 30 unless asked for up to 100", async () => {
    const github = createGitHubEnvironmentFake({
      secrets: Object.fromEntries(
        Array.from({ length: 99 }, (_, index) => [
          `s${String(index).padStart(2, "0")}`,
          "x"
        ])
      )
    });
    expect((await github.runGhWithStdin(setSecret("last"), "v")).code).toBe(0);
    expect(github.secrets.get("LAST")).toBe("v");

    const list = async (query: string) =>
      (await github.runGh(["api", `${ENV}/secrets${query}`])).stdout.split(
        "\n"
      );
    expect(await list("")).toHaveLength(30);
    expect(await list("?per_page=500")).toHaveLength(100);
  });

  it("refuses a 101st secret or variable but replaces an existing secret", async () => {
    const full = (prefix: string) =>
      Object.fromEntries(
        Array.from({ length: 100 }, (_, index) => [`${prefix}${index}`, "x"])
      );
    const github = createGitHubEnvironmentFake({
      secrets: full("S"),
      variables: full("V")
    });

    expect(
      (await github.runGhWithStdin(setSecret("EXTRA"), "v")).stderr
    ).toContain("(HTTP 422)");
    expect((await github.runGhWithStdin(setSecret("S0"), "new")).code).toBe(0);
    expect(github.secrets.get("S0")).toBe("new");
    expect((await github.runGh(createVariable("EXTRA"))).stderr).toContain(
      "(HTTP 422)"
    );
  });

  it("lets a test replace a response and records every call", async () => {
    const github = createGitHubEnvironmentFake({
      intercept: (args) =>
        args[0] === "secret" ?
          { code: 1, stdout: "", stderr: "denied" }
        : undefined
    });

    expect((await github.runGhWithStdin(setSecret("A"), "v")).stderr).toBe(
      "denied"
    );
    expect(github.secrets.size).toBe(0);
    expect((await github.runGh(["workflow", "run", "x.yml"])).code).toBe(0);
    expect(github.calls.map((args) => args[0])).toEqual(["secret", "workflow"]);
  });

  it.each([
    ["api", "-X", "PUT", `${ENV}/secrets/A`],
    ["api", `${ENV}/variables`],
    ["api", "-X", "PATCH", `${ENV}/variables/A`]
  ])("refuses a call it doesn't model: %j", async (...args) => {
    const github = createGitHubEnvironmentFake();

    await expect(github.runGh(args)).rejects.toThrow("The fake does not model");
  });
});
