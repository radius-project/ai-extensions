import { describe, expect, it } from "vitest";
import { appParams, partitionParams } from "@radius-project/core";
import { createDeployDispatchService as createOlderDispatch } from "../test/fixtures/canvas-before-parameter-secrets/deployment-dispatch.js";
import { createDeployDispatchService } from "./deployment-dispatch.js";
import { resolveDeployParams } from "./deployment-parameters.js";
import { createGitHubEnvironmentFake } from "../test/support/github-environment.js";

// AzureMike's #1477 finding: a Canvas from before parameter secrets checks
// only whether RADIUS_DEPLOY_PARAMS exists. On an environment that only this
// version provisioned, it wrote new values there, which win in every later
// deploy. These run that older Canvas code against what this version leaves.

const MODEL = [
  "@secure()",
  "param postgresPassword string",
  "@secure()",
  "param mongoDbPassword string",
  "resource app 'Radius.Core/applications@2025-08-01-preview' = { name: 'todo' }"
].join("\n");

type Fake = ReturnType<typeof createGitHubEnvironmentFake>;

// The dependencies both versions share. The newer Canvas also reports the
// workflow contract.
function shared(github: Fake) {
  return {
    id: () => "deploy",
    environmentProvider: async () => "aws" as const,
    deployWorkflowFile: "run-rad-commands.yml",
    deployWorkflowFiles: ["run-rad-commands.yml", "run-rad-commands-azure.yml"],
    branchNotPushedKind: "branch-not-pushed" as const,
    oidcSubjectMissingKind: "oidc-subject-missing" as const,
    oidcSubjectCaseMismatchKind: "oidc-subject-case-mismatch" as const,
    getBranchHeadSha: async () => "sha",
    getDefaultBranch: async () => "main",
    runGh: github.runGh,
    runGhWithStdin: github.runGhWithStdin,
    runAz: async () => ({ code: 1, stdout: "", stderr: "" }),
    runGitHubJson: async () => ({ ok: false, status: 404, json: null }),
    readProcessEnv: () => ({}),
    ghCredentialSource: () => "keyring" as const,
    fetchFileForSelection: async () => MODEL,
    appParams,
    resolveDeployParams,
    partitionParams,
    extractAppName: () => "todo",
    buildDeployRadCommand: () => "deploy .radius/app.bicep",
    buildAppGraphRadCommand: () => "app graph --application todo",
    ensureDeployWorkflowsOnBranch: async () => {},
    ensureWorkflowsCurrent: async () => ({ created: [], updated: [] }),
    sleep: async () => {},
    latestWorkflowRunId: async () => null,
    classifyDeployDispatchFailure: () => "run-unconfirmed" as const,
    uncommittedGeneratedPaths: async () => [],
    invalidateDeployListCache: () => {},
    errorMessage: String,
    now: () => 0
  };
}

const deployRequest = (logs: string[] = []) => ({
  appFile: ".radius/app.bicep",
  entry: { state: {} },
  repo: "acme/widgets",
  branch: "main",
  provider: "aws",
  requestedEnvironment: "dev",
  log: (message: string) => logs.push(message)
});

async function deployWithThisVersion(github: Fake) {
  const service = createDeployDispatchService({
    ...shared(github),
    verifyAppFileInput: async () => ({ parameterSecrets: true })
  });
  expect(await service.prepareAndDispatch(deployRequest())).toMatchObject({
    dispatched: true
  });
}

async function deployWithOlderCanvas(github: Fake) {
  const logs: string[] = [];
  const service = createOlderDispatch({
    ...shared(github),
    verifyAppFileInput: async () => {}
  });
  const outcome = await service.prepareAndDispatch(deployRequest(logs));
  return { outcome, logs };
}

describe("an older Canvas deploying to an environment this version provisioned", () => {
  it("writes nothing, so the stored values stay in effect", async () => {
    const github = createGitHubEnvironmentFake();
    await deployWithThisVersion(github);
    const stored = Object.fromEntries(github.secrets);
    const writes = github.calls.filter((args) => args[0] === "secret").length;

    const { outcome } = await deployWithOlderCanvas(github);

    expect(outcome).toMatchObject({ dispatched: true });
    expect(github.calls.filter((args) => args[0] === "secret")).toHaveLength(
      writes
    );
    expect(Object.fromEntries(github.secrets)).toEqual(stored);
    expect(stored.RADIUS_DEPLOY_PARAMS).toBe("{}");
    expect(Object.keys(stored).sort()).toEqual([
      "RADIUS_DEPLOY_PARAMS",
      "RADIUS_PARAM_MONGODBPASSWORD",
      "RADIUS_PARAM_POSTGRESPASSWORD"
    ]);
  });

  it("would replace every value without the marker", async () => {
    // What a build without the marker left behind: parameter secrets only.
    const github = createGitHubEnvironmentFake({
      secrets: {
        RADIUS_PARAM_POSTGRESPASSWORD: "stored",
        RADIUS_PARAM_MONGODBPASSWORD: "stored"
      }
    });

    const { logs } = await deployWithOlderCanvas(github);

    expect(logs).toContain(
      'Provisioning RADIUS_DEPLOY_PARAMS for "dev" (postgresPassword, mongoDbPassword)...'
    );
    expect(
      JSON.parse(github.secrets.get("RADIUS_DEPLOY_PARAMS") ?? "{}")
    ).toEqual({
      postgresPassword: expect.not.stringMatching(/^stored$/),
      mongoDbPassword: expect.not.stringMatching(/^stored$/)
    });
  });

  it("adds the marker the next time this version deploys to such an environment", async () => {
    const github = createGitHubEnvironmentFake({
      secrets: {
        RADIUS_PARAM_POSTGRESPASSWORD: "stored",
        RADIUS_PARAM_MONGODBPASSWORD: "stored"
      }
    });
    await deployWithThisVersion(github);
    const writes = github.calls.filter((args) => args[0] === "secret").length;

    await deployWithOlderCanvas(github);

    expect(github.calls.filter((args) => args[0] === "secret")).toHaveLength(
      writes
    );
    expect(github.secrets.get("RADIUS_DEPLOY_PARAMS")).toBe("{}");
    expect(github.secrets.get("RADIUS_PARAM_POSTGRESPASSWORD")).toBe("stored");
  });
});
