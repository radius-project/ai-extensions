import { describe, expect, it } from "vitest";
import {
  gcpBucketPrefix,
  gcpDeployPrincipal,
  gcpDeployProviderName,
  gcpDeploySubject,
  gcpGitHubAttributeCondition,
  gcpGitHubAttributeMapping,
  gcpProfileFieldError,
  gcpProviderProjectNumber,
  isGcpProjectId,
  isGcpProjectNumber,
  isGcpRegion
} from "./gcp-identity.js";

describe("GCP identifiers", () => {
  it.each([
    ["contoso-dev", true],
    ["abcdef", true],
    ["a".repeat(30), true],
    ["abcde", false],
    ["a".repeat(31), false],
    ["1contoso", false],
    ["contoso-", false],
    ["Contoso", false],
    ["example.com:p", false],
    [undefined, false]
  ])("project ID %j is valid: %s", (value, valid) => {
    expect(isGcpProjectId(value)).toBe(valid);
  });

  it.each([
    ["123456789012", true],
    ["100000", true],
    ["99999", false],
    ["0123456", false],
    ["12345678901234567890", false],
    [123456789012, false]
  ])("project number %j is valid: %s", (value, valid) => {
    expect(isGcpProjectNumber(value)).toBe(valid);
  });

  it.each([
    ["us-central1", true],
    ["northamerica-northeast1", true],
    ["europe-west10", true],
    ["us", false],
    ["US-CENTRAL1", false],
    ["us-central", false]
  ])("region %j is valid: %s", (value, valid) => {
    expect(isGcpRegion(value)).toBe(valid);
  });
});

describe("GCP deploy federation", () => {
  const provider =
    "projects/123456789012/locations/global/workloadIdentityPools/radius-github/providers/github";

  it("names the provider in the project, and reads the project back", () => {
    expect(gcpDeployProviderName("123456789012")).toBe(provider);
    expect(gcpProviderProjectNumber(provider)).toBe("123456789012");
    expect(() => gcpDeployProviderName("contoso-dev")).toThrow(
      "not a GCP project number"
    );
  });

  it.each([
    "projects/contoso/locations/global/workloadIdentityPools/radius-github/providers/github",
    "projects/123456789012/locations/us/workloadIdentityPools/radius-github/providers/github",
    `${provider}/extra`,
    "",
    undefined
  ])("reads no project number from %j", (name) => {
    expect(gcpProviderProjectNumber(name)).toBeUndefined();
  });

  it("maps the subject from IDs and trusts only the owner's tokens", () => {
    expect(gcpGitHubAttributeMapping()).toBe(
      'google.subject="gh:" + assertion.repository_id + ":" + assertion.environment'
    );
    expect(gcpGitHubAttributeCondition(4242)).toBe(
      "assertion.repository_owner_id == '4242'"
    );
    for (const id of [0, -1, 1.5, Number.NaN])
      expect(() => gcpGitHubAttributeCondition(id)).toThrow("positive integer");
  });

  it("names one environment's deploys with a principal", () => {
    expect(gcpDeployPrincipal("123456789012", 987, "dev")).toBe(
      "principal://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/radius-github/subject/gh:987:dev"
    );
  });

  it("keeps the subject within Google's 127 bytes", () => {
    const repoId = 1234567890123456;
    const fits = "e".repeat(127 - `gh:${repoId}:`.length);
    expect(gcpDeploySubject(repoId, fits)).toHaveLength(127);
    expect(() => gcpDeploySubject(repoId, `${fits}e`)).toThrow("too long");
    expect(() => gcpDeploySubject(repoId, "é".repeat(60))).toThrow("too long");
  });

  it.each(["", "two words", "a/b"])(
    "refuses the environment name %j",
    (environment) => {
      expect(() => gcpDeploySubject(1, environment)).toThrow(
        "must not be empty"
      );
    }
  );

  it("refuses an invalid repository ID or project number", () => {
    expect(() => gcpDeploySubject(0, "dev")).toThrow("positive integer");
    expect(() => gcpDeployPrincipal("p", 1, "dev")).toThrow(
      "not a GCP project number"
    );
  });
});

describe("GCP bucket prefix", () => {
  it.each([
    ["contoso-dev", "dev", "contoso-dev-dev"],
    ["contoso-dev", "Prod_EU", "contoso-dev-prod-eu"],
    ["contoso-dev", "!!!", "contoso-dev-env"],
    ["my-google-proj", "dev", "my-g00gle-proj-dev"],
    ["googly", "dev", "r-googly-dev"]
  ])("%s and %s make %s", (project, environment, prefix) => {
    expect(gcpBucketPrefix(project, environment)).toBe(prefix);
  });

  it("stays within 49 characters and never ends with a hyphen", () => {
    const prefix = gcpBucketPrefix("a".repeat(30), `${"b".repeat(17)}-cdef`);
    expect(prefix.length).toBeLessThanOrEqual(49);
    expect(prefix).toMatch(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/);
  });
});

describe("gcpProfileFieldError", () => {
  const valid = {
    projectId: "contoso-dev",
    projectNumber: "123456789012",
    region: "us-central1"
  };

  it("accepts a valid profile", () => {
    expect(gcpProfileFieldError(valid)).toBe("");
  });

  it.each([
    [{ ...valid, projectId: "Contoso" }, /project ID/],
    [{ ...valid, projectNumber: "12ab" }, /project's number/],
    [{ ...valid, region: "" }, /region such as us-central1/],
    [{ projectId: 1, projectNumber: null, region: undefined }, /project ID/]
  ])("names the first invalid field", (input, message) => {
    expect(gcpProfileFieldError(input)).toMatch(message);
  });
});
