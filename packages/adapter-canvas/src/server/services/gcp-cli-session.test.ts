import { describe, expect, it } from "vitest";
import {
  gcloudError,
  gcloudSucceeded,
  verifyGcloudSession,
  type GcloudResult
} from "./gcp-cli-session.js";

const INPUT = { projectId: "contoso-dev", projectNumber: "123456789012" };

function ok(stdout: string): GcloudResult {
  return { code: 0, stdout, stderr: "" };
}

function scripted(responses: Record<string, GcloudResult>) {
  const calls: string[][] = [];
  const run = (args: string[]): Promise<GcloudResult> => {
    calls.push(args);
    const response = responses[args.slice(0, 2).join(" ")];
    if (!response) throw new Error(`unscripted gcloud ${args.join(" ")}`);
    return Promise.resolve(response);
  };
  return { run, calls };
}

describe("gcloud results", () => {
  it.each([
    [0, true],
    ["0", true],
    [1, false],
    ["ENOENT", false]
  ])("treats exit code %s as success: %s", (code, expected) => {
    expect(gcloudSucceeded({ code, stdout: "", stderr: "" })).toBe(expected);
  });

  it("reports a timeout, then stderr, then stdout, then the exit code", () => {
    expect(
      gcloudError({ code: 1, stdout: "", stderr: "x", timedOut: true })
    ).toBe("gcloud timed out.");
    expect(gcloudError({ code: 1, stdout: "out", stderr: " err " })).toBe(
      "err"
    );
    expect(gcloudError({ code: 1, stdout: "out", stderr: "" })).toBe("out");
    expect(gcloudError({ code: 2, stdout: "", stderr: "" })).toBe(
      "gcloud exited with 2."
    );
    expect(
      gcloudError({ code: 1, stdout: "", stderr: "e".repeat(700) })
    ).toHaveLength(600);
  });
});

describe("verifyGcloudSession", () => {
  it("confirms the signed-in account and the project's number", async () => {
    const gcloud = scripted({
      "config get-value": ok("me@contoso.dev\n"),
      "projects describe": ok('{"projectNumber":"123456789012"}')
    });
    await expect(verifyGcloudSession(INPUT, gcloud.run)).resolves.toEqual({
      ok: true,
      user: "me@contoso.dev",
      projectNumber: "123456789012"
    });
    expect(gcloud.calls[1]).toEqual([
      "projects",
      "describe",
      "contoso-dev",
      "--format=json",
      "--quiet"
    ]);
  });

  it.each([
    [
      "gcloud can't run",
      { "config get-value": { code: "ENOENT", stdout: "", stderr: "" } },
      "gcloud-unavailable"
    ],
    [
      "no account is signed in",
      { "config get-value": ok("  ") },
      "gcloud-login-required"
    ],
    [
      "the project can't be read",
      {
        "config get-value": ok("me"),
        "projects describe": { code: 1, stdout: "", stderr: "denied" }
      },
      "gcp-project-unreadable"
    ],
    [
      "the project number differs",
      {
        "config get-value": ok("me"),
        "projects describe": ok('{"projectNumber":"999"}')
      },
      "gcp-project-mismatch"
    ],
    [
      "gcloud prints no JSON",
      {
        "config get-value": ok("me"),
        "projects describe": ok("not json")
      },
      "gcp-project-mismatch"
    ],
    [
      "the JSON has no project number",
      { "config get-value": ok("me"), "projects describe": ok("{}") },
      "gcp-project-mismatch"
    ]
  ])("fails when %s", async (_label, responses, code) => {
    const result = await verifyGcloudSession(INPUT, scripted(responses).run);
    expect(result).toMatchObject({ ok: false, code });
  });
});
