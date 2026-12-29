// The AWS environment lifecycle against a real AWS account, on two EKS
// clusters made ahead of time. See docs/design/2026-11-aws-cloud-e2e.md.
//
// The stages run in order and share one fixture, so the describe is serial:
//
//  1. Preflight: the account, both clusters, the isolated node group, and the
//     deploy role are as expected, nothing is left from an earlier run, and
//     the node groups are updated if needed and started.
//  2. Create the main environment. Setup reuses the deploy role and adds one
//     trust subject, inline policy, app boundary, and access entry. The
//     policy simulator allows the deploy role in the main region only.
//  3. Create the second environment, on the second cluster. The simulator
//     now allows both regions.
//     3a. Deploy a model whose one secret Kubernetes rejects to the second
//         environment. The run fails on that key, the deployed graph shows
//         the secret as failed, and nothing of the environment is in AWS or
//         on its cluster.
//     3b. Deploy the fixed model to it. It succeeds and its Secret is there.
//         Then an ordinary delete, never a forced one, removes the app,
//         which Radius allows only because the successful redeploy cleared
//         the failed deploy's pending recipe deployment
//         (radius-project/radius#13841). Nothing of it is left. In the
//         force-delete case, this replaces it:
//     3c. Delete the app without a redeploy. Radius refuses the ordinary
//         delete, because it can't confirm what 3a's recipe deployment
//         created (RecipeCleanupInventoryUnavailable), and the canvas
//         offers Retry Delete. The retry offers force and names that
//         deployment; the forced delete removes the app, and the Deployments
//         page lists the deployment as skipped (#1301). Nothing of it is
//         left.
//     Each model is committed onto the fixture's default branch for its
//     deploy, and the profile's baseline model is put back after it.
//  4. Deploy the fixture's app to the main environment. Its client container
//     is ready only after a TLS query to the first RDS database succeeded,
//     and its app role and Pod Identity association are in place. A second
//     database, created after the client, delays the deploy's last
//     Kubernetes write past the EKS token's lifetime. With the recipe stage,
//     every other aws-eks recipe service is there too, one of each: two
//     more RDS databases, DocumentDB, ElastiCache, OpenSearch, Amazon MQ, and
//     S3. Their container's app role grants the bucket, the domain, and the
//     Bedrock model, and the SQL Server and RabbitMQ recipes' Pods succeeded.
//  5. The connection check: a probe on the default nodes reaches each
//     database, and the same probe on the isolated node times out. With the
//     recipe stage, it reaches every service, and makes real S3, OpenSearch,
//     and Bedrock calls as the services' container's app role.
//  6. Delete the app. Every RDS instance and its groups are gone, and exactly
//     one final snapshot of each, with the app's tags, is left, which the
//     stage deletes. With the recipe stage, every other service is gone, and
//     so is DocumentDB's one tagged final snapshot, once the stage deletes
//     it. In the S3 case, two stages replace this one:
//     6a. Delete the app while the bucket has the connection check's object.
//         Radius fails after about 41 minutes of retries and keeps the bucket
//         and the object, and the canvas offers Retry Delete. The stage then
//         empties the bucket.
//     6b. Retry the delete, as an ordinary delete, with stage 6's checks.
//  7. Delete the second environment, whose app stage 3b deleted. Its access
//     is gone, the main environment still verifies, and the simulator denies
//     the second region.
//  8. Delete the main environment.
//  9. Nothing the run made is left in AWS, read from AWS itself.
// 10. The deploy proved EKS token refresh: the API server created its late
//     Secret more than 17 minutes after its first token, past the token's 15
//     minutes and the API server's 2-minute token review cache. Checked last,
//     so a run that can't prove it still cleans up after itself.
//
// The journey profile (support/aws-journey-profile.ts) picks the baseline,
// the recipe stage, the recipe stage with the S3 case, or the recipe stage
// with the force-delete case. Each case runs in its own weekly run or when
// dispatched by hand. The S3 case skips stages 3a to 3c; the force-delete
// case runs 3c in place of 3b. Only 3c forces a delete: when a delete stage
// fails, the later stages skip and the Cloud E2E cleanup workflow removes
// what is left.
//
// Only the harness host runs it for now. The spec deploys the fixture's
// committed model; the Copilot app host's modeling stage comes later.
//
// Like the Azure journey, the spec contains no policy logic: each check
// lives in a support module behind unit tests, and the spec drives the real
// canvas and gathers evidence. A failed stage skips the rest and leaves its
// state for the Cloud E2E cleanup workflow, which knows how to remove it.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { TestInfo } from "@playwright/test";
import { createFileCredentialProvenanceStore } from "../../src/credential-provenance-store.js";
import { configureCredentialProvenanceStore } from "../../src/credential-provenance.js";
import {
  createAwsCloudFixture,
  type AwsCloudFixture
} from "./support/aws-cloud-fixture.js";
import {
  deleteOwnedNamespace,
  findAwsLeftovers,
  readEnvironmentFootprint,
  readRdsFootprint,
  rdsLabels,
  rdsScopes,
  readRecipeSecrets,
  recipeSecretLabel,
  recipeSecretSelector,
  type AwsCleanupCluster
} from "./support/aws-cloud-cleanup.js";
import {
  checkBucketKept,
  emptyRecipeBucket,
  judgeBlockedDeleteRun
} from "./support/aws-bucket-case.js";
import { createAwsCleanupPorts } from "./support/aws-cloud-cleanup-main.js";
import {
  commitDirectoryFrom,
  deployedResourceStatus,
  FAILED_DEPLOY_RESOURCE,
  judgeFailedDeployRun,
  judgeForcedDeleteRun,
  judgeInventoryRefusedDeleteRun,
  readDeleteResult,
  readFailedRecipeDeploymentId,
  syncCloneToCommit,
  type FinishedDeleteRun
} from "./support/aws-failed-deploy.js";
import {
  createKubectlCleanupKubernetes,
  runCommand,
  temporaryDirectory
} from "./support/aws-cloud-cleanup-ports.js";
import {
  AWS_JOURNEY_VARIABLES,
  AWS_REQUIRED_LIFECYCLE_WORKFLOWS,
  readAwsEnvironment,
  readRecipeDatabases,
  readRecipeDocDbCluster,
  resolveAwsJourneyConfig,
  type AwsJourneyConfig,
  type RecipeDatabase,
  type RecipeDocDbCluster
} from "./support/aws-environment-journey.js";
import {
  checkAwsFootprint,
  type AwsLiveEnvironment
} from "./support/aws-footprint.js";
import { createKubectlJourneyKubernetes } from "./support/aws-journey-ports.js";
import type { AwsJourneyPorts } from "./support/aws-journey-support.js";
import { readAwsRunVersions } from "./support/aws-node-groups.js";
import {
  awsRunsFailedDeploy,
  awsRunsFixedRedeploy,
  awsRunsForceDelete,
  resolveAwsJourneyProfile,
  type AwsJourneyProfile
} from "./support/aws-journey-profile.js";
import {
  checkAwsPodIdentity,
  readAppRolePolicy
} from "./support/aws-pod-identity.js";
import { checkDeployRoleRegionScope } from "./support/aws-policy-simulator-check.js";
import {
  readConnectionTargets,
  type ConnectionTargets
} from "./support/aws-connection-endpoints.js";
import {
  AWS_APP_ROLE_PROBE_IMAGE,
  probeObjectKey,
  runConnectionCheck
} from "./support/aws-connection-probe.js";
import { readServiceFootprint } from "./support/aws-recipe-services.js";
import {
  awsJourneyExpectations,
  judgeAppSecrets,
  judgeConnectionsPolicy,
  judgeServiceFootprint,
  MONGO_RESOURCE,
  MYSQL_CLIENT,
  RECIPE_PODS,
  selectDeployment,
  SERVICES_CLIENT,
  SERVICES_CLIENT_CONTAINER,
  serviceFootprintLeft,
  waitForRecipePods
} from "./support/aws-recipe-stage.js";
import {
  APP_TAG_KEYS,
  checkAndDeleteDocDbFinalSnapshot,
  checkAndDeleteFinalSnapshot
} from "./support/aws-snapshot-check.js";
import {
  AWS_FAILED_DEPLOY_TIMEOUTS_MS,
  AWS_FIXED_REDEPLOY_TIMEOUTS_MS,
  AWS_FORCE_DELETE_TIMEOUTS_MS,
  AWS_RECIPE_POD_WAIT_MS,
  AWS_S3_CASE_TIMEOUTS_MS,
  AWS_TEARDOWN_RUN_WAIT_MS,
  AWS_WAITS,
  awsAppDeleteTimeoutMs,
  awsDeployWaitMs,
  awsStageTimeouts
} from "./support/aws-timeout-budget.js";
import {
  measureTokenRefreshGap,
  readKubernetesCreation,
  type TokenRefreshGap
} from "./support/aws-token-refresh-check.js";
import {
  cloudCanvasHost,
  expect,
  test,
  type CloudCanvas,
  type CloudCanvasPage,
  type CloudCanvasSession
} from "./support/cloud-canvas-test.js";
import {
  beginTrackedDispatch,
  createWorkflowRunLedger,
  deleteDeploymentThroughCanvas,
  deleteEnvironmentThroughCanvas,
  deployThroughCanvas,
  discoverNewWorkflowRunId,
  expectRetryDeleteOffered,
  forceDeleteDeploymentThroughCanvas,
  listWorkflowRunIds,
  readCanvasJson,
  runGhJson,
  submitEnvironmentForm,
  waitForDeploymentListed,
  waitForOwnedWorkflowRuns,
  waitForTerminalOperation
} from "./support/cloud-canvas-steps.js";
import {
  createNodeCloudFixturePorts,
  describeError,
  expectSuccess,
  type CloudFixturePorts
} from "./support/cloud-command-port.js";
import { configureCloudRadiusRelease } from "./support/cloud-radius-release.js";
import {
  classifyWorkflowPublication,
  describeWorkflowPublication,
  environmentVariablesApiPath,
  evaluateCloudJourneyGate,
  expectedFederatedCredentialSubjects,
  readEnvironmentVariables,
  readOperationHttpResponse,
  readOperationId,
  readOperationSnapshot,
  readOidcSubjectCustomization,
  readRepositoryIdentity,
  readWorkflowDirectory,
  runCleanupSteps,
  selectFallbackBranches,
  selectFallbackPullRequests,
  workflowFallbackBranchPrefix
} from "./support/create-environment-journey.js";
import {
  createTolerantProbe,
  describeDeployFailure,
  describeProblems,
  findDeployedApplicationProblems,
  selectRenderedWorkloads,
  readApplicationNames,
  readKubernetesWorkloads,
  readWorkflowRunStatus,
  repositoryListingPath,
  requireSingleApplication
} from "./support/deploy-journey.js";
import { classifyGitHubEnvironmentProbe } from "./support/environment-edge-cases.js";
import {
  describeUnprovisionedFixtureRepository,
  FIXTURE_APPLICATION_NAME,
  FIXTURE_AWS_LATE_WRITE_SECRET,
  FIXTURE_KUBERNETES_NAMESPACE,
  FIXTURE_RADIUS_DIRECTORY,
  FIXTURE_RADIUS_ENVIRONMENT_NAMESPACE,
  isContinuousIntegration,
  isFixtureRepositoryProvisioned,
  otherFixtureBaselines,
  selectAwsBaselineSha
} from "./support/fixture-repository.js";
import {
  mintGitHubAppToken,
  readPlaywrightGitHubAppTokenConfig
} from "./support/github-app-token.js";
import {
  createGitHubTokenRefresh,
  prepareCloudRun,
  runGhSync
} from "./support/github-sign-in.js";
import {
  reclaimVerifiedRun,
  tearDownAwsRun
} from "./support/aws-run-teardown.js";
import { readLocalSleepRisks } from "./support/local-sleep-warning.js";
import { createWorkflowRunObserver } from "./support/workflow-run-observer.js";

// Each environment's credential profile carries its region.
const PROFILE_NAMES = ["cloud-e2e-aws-main", "cloud-e2e-aws-second"] as const;
// Has getent, nc with -z and -w, and date, and runs as any user on a
// read-only root. Pinned by digest.
const PROBE_IMAGE =
  "public.ecr.aws/docker/library/alpine@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f";
const VERIFY_WORKFLOW = "radius-verify-credentials.yml";
const FAILED_MODEL_MESSAGE = "Cloud E2E: deploy the failed-deploy model";
const FIXED_MODEL_MESSAGE = "Cloud E2E: deploy the fixed failed-deploy model";
const BASELINE_MODEL_MESSAGE = "Cloud E2E: restore the AWS baseline model";
const FAILED_DEPLOY_SKIP =
  "The S3 case skips the failed deploy, so its blocked delete fits in the job.";
const FIXED_REDEPLOY_SKIP =
  "Only the baseline and the recipe stage fix the failed deploy and delete it ordinarily.";
const FORCE_DELETE_SKIP =
  "Only the force-delete case forces the failed deploy's delete; set RADIUS_CLOUD_E2E_AWS_FORCE_DELETE_CASE to on.";
const BUTTON_TIMEOUT_MS = 5 * 60 * 1000;
const POSTCONDITION_TIMEOUT_MS = 2 * 60 * 1000;
const CHECK_POLL_MS = 15_000;
const MINUTE_MS = 60_000;

// Runs first: a local run against the developer's own fixture copy signs in
// here, before the token variables below are read.
const cloudRun = prepareCloudRun(runGhSync);
const githubToken = process.env.GH_TOKEN?.trim() ?? "";
const githubPackagesToken = process.env.GH_PACKAGES_TOKEN?.trim() ?? "";
const githubPackagesUser = process.env.GH_PACKAGES_USER?.trim() ?? "";
const githubAppTokenConfig = readPlaywrightGitHubAppTokenConfig();

let awsConfig: AwsJourneyConfig | null = null;
let awsFailure: string | undefined;
let profile: AwsJourneyProfile = "baseline";
try {
  profile = resolveAwsJourneyProfile(process.env);
  awsConfig = resolveAwsJourneyConfig(
    process.env,
    cloudRun.fixture.repository,
    Date.now()
  );
  if (!awsConfig)
    awsFailure = `Set ${AWS_JOURNEY_VARIABLES.join(", ")}, and sign in to the AWS test role, to run the AWS journey. See docs/eng/CLOUD_E2E_RUNBOOK.md.`;
} catch (error) {
  awsFailure = describeError(error);
}

const timeouts = awsStageTimeouts(profile);
const expected = awsJourneyExpectations(profile);

const gate = evaluateCloudJourneyGate(
  {
    cloudE2eFlag: process.env.RADIUS_CLOUD_E2E,
    preparationFailure: cloudRun.failure,
    githubSignIn: cloudRun.signIn,
    fixtureProvisioned: isFixtureRepositoryProvisioned(),
    unprovisionedReason: describeUnprovisionedFixtureRepository(),
    githubToken,
    githubAppClientId: githubAppTokenConfig?.clientId,
    githubAppPrivateKey: githubAppTokenConfig?.privateKey
  },
  awsFailure
);
const skipReason =
  !gate.enabled && gate.disposition === "skip" ? gate.reason : "";

const ports: CloudFixturePorts = createNodeCloudFixturePorts({
  packageToken: githubPackagesToken
});
const workDirectory = temporaryDirectory("radius-aws-journey-");
const kubernetes = {
  ...createKubectlCleanupKubernetes({
    run: runCommand,
    directory: workDirectory
  }),
  ...createKubectlJourneyKubernetes({
    run: runCommand,
    directory: workDirectory,
    writeFile: (file, contents) => writeFile(file, contents)
  })
};
const awsPorts: AwsJourneyPorts & {
  readonly kubernetes: typeof kubernetes;
  log(line: string): void;
} = {
  runAws: (args) => runCommand("aws", args),
  sleep: (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds)),
  now: () => Date.now(),
  log: (line) => console.info(line),
  kubernetes
};

/** Polls `read` until it answers no problems, then answers the last list. */
async function settle(
  read: () => Promise<string[]>,
  timeoutMs: number
): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const problems = await read();
    if (problems.length === 0 || Date.now() >= deadline) return problems;
    await awsPorts.sleep(CHECK_POLL_MS);
  }
}

test.describe("Radius Canvas manages AWS environments against real AWS", () => {
  test.describe.configure({ mode: "serial" });
  test.skip(!gate.enabled && gate.disposition === "skip", skipReason);
  test.skip(
    cloudCanvasHost !== "harness",
    "The AWS journey runs on the harness host. The Copilot app host's AWS modeling stage comes in a later change."
  );

  let fixture: AwsCloudFixture | undefined;
  const runs = createWorkflowRunLedger();
  const live = new Map<string, AwsLiveEnvironment>();
  let databases: RecipeDatabase[] = [];
  // The recipe stage's: what services-client is connected to, and the
  // MongoDB recipe's DocumentDB cluster.
  let targets: ConnectionTargets | undefined;
  let docdbCluster: RecipeDocDbCluster | undefined;
  let tokenGap: TokenRefreshGap | string | undefined;
  // The recipe deployment the failed deploy left pending, for 3c.
  let failedRecipeDeployment = "";
  let leftoversVerified = false;

  const refreshGitHubToken = createGitHubTokenRefresh(
    cloudRun.signIn,
    githubAppTokenConfig
  );
  const workflowObserver = (repository: string) =>
    createWorkflowRunObserver(repository, {
      commands: ports.commands,
      now: ports.now,
      wait: ports.wait,
      credentials: [
        githubToken,
        process.env.GH_TOKEN,
        githubPackagesToken,
        githubAppTokenConfig?.privateKey
      ]
    });

  function requireRun(): { cloud: AwsCloudFixture; config: AwsJourneyConfig } {
    if (!fixture || !awsConfig)
      throw new Error("The AWS cloud fixture was not created.");
    return { cloud: fixture, config: awsConfig };
  }

  async function openCanvas(
    cloudCanvas: CloudCanvas,
    title: string,
    initialPage: CloudCanvasPage
  ): Promise<CloudCanvasSession> {
    const { cloud } = requireRun();
    return cloudCanvas.open({
      title,
      initialPage,
      repository: cloud.repository,
      branch: cloud.defaultBranch,
      workspacePath: cloud.workspacePath,
      aws: true
    });
  }

  async function withCanvas(
    session: CloudCanvasSession,
    work: (session: CloudCanvasSession) => Promise<void>,
    cleanup: Array<{ label: string; run: () => Promise<void> }> = []
  ): Promise<void> {
    let primaryError: unknown;
    try {
      await work(session);
    } catch (error) {
      primaryError = error;
      throw error;
    } finally {
      await runCleanupSteps(
        [
          ...cleanup,
          { label: "clean up the Radius canvas", run: () => session.cleanup() }
        ],
        primaryError
      );
    }
  }

  async function expectFootprint(): Promise<void> {
    const { cloud, config } = requireRun();
    // The check gives eventually consistent reads time to settle.
    const differences = await checkAwsFootprint(
      {
        accountId: cloud.accountId,
        repositoryId: cloud.repositoryId,
        deployRoleName: cloud.deployRoleName,
        clusters: config.cleanup.clusters
      },
      [...live.values()],
      awsPorts
    );
    expect(
      differences,
      describeProblems(
        "The deploy role and clusters don't match the live environments:",
        differences
      )
    ).toEqual([]);
  }

  async function expectRegionScope(testInfo: TestInfo): Promise<void> {
    const { cloud, config } = requireRun();
    const check = await checkDeployRoleRegionScope(awsPorts, {
      roleArn: cloud.deployRoleArn,
      testRegions: config.cleanup.clusters.map((cluster) => cluster.region),
      liveRegions: [...live.values()].map((item) => item.region)
    });
    await testInfo.attach("policy-simulator.json", {
      body: JSON.stringify(check.decisions, null, 2),
      contentType: "application/json"
    });
    expect(
      check.failures,
      describeProblems(
        "The deploy role's region scope is wrong:",
        check.failures
      )
    ).toEqual([]);
  }

  async function createAwsCredentialProfile(
    canvas: CloudCanvasSession,
    profile: { name: string; accountId: string; region: string }
  ): Promise<void> {
    const page = canvas.target;
    await canvas.goto("credentials");
    await page.locator("#new-cred-btn").click();
    await page.locator("#cred-provider-select").selectOption("aws");
    await page.locator("#cred-name-input").fill(profile.name);
    await page.locator("#aws-account-id").fill(profile.accountId);
    await page.locator("#aws-region").fill(profile.region);
    // The product checks the signed-in AWS CLI against the account.
    await page.locator("#btn-verify-aws").click();
    await expect(page.locator("#cred-verify-status")).toContainText(
      "Credentials verified",
      { timeout: 120_000 }
    );
    const save = page.locator("#save-cred-btn:not([disabled])");
    await expect(save).toBeVisible();
    await save.click();
    await expect(page.locator("#cred-success-banner")).toContainText(
      `Successfully created credential profile ${profile.name}`
    );
  }

  async function fillAwsEnvironmentForm(
    canvas: CloudCanvasSession,
    input: {
      profileName: string;
      environmentName: string;
      cluster: AwsCleanupCluster;
      deployRoleName: string;
    }
  ): Promise<void> {
    await canvas.guardDiscovery(async () => {
      const page = canvas.target;
      await canvas.goto("environment");
      await page.locator("#new-env-btn").click();
      await expect(page.locator("#env-form")).toBeVisible();
      await page.locator("#env-profile-button").click();
      await page
        .locator("#env-profile-menu")
        .getByRole("option", { name: new RegExp(input.profileName) })
        .click();
      await page.locator("#env-step1-next").click();
      await expect(page.locator("#env-step-details")).toBeVisible();
      await page.getByLabel("Environment name").fill(input.environmentName);
      // Setup must reuse the role the administrator made, not create one.
      await expect(page.getByLabel("IAM role")).toHaveValue(
        input.deployRoleName
      );
      // Selecting by value means the product's own discovery found the
      // cluster and its namespace.
      await page
        .getByLabel("EKS Cluster", { exact: true })
        .selectOption(input.cluster.name, { timeout: 120_000 });
      await page
        .locator("#aws-namespace-select")
        .selectOption(FIXTURE_KUBERNETES_NAMESPACE, { timeout: 120_000 });
      // The form preselects one private subnet in each zone. RDS needs two
      // zones, and Create stays off while there are fewer.
      await expect(page.locator("#aws-subnets-error")).toBeHidden();
    });
  }

  // From GitHub's subject format and the fixture's own identity and OIDC
  // settings, never from what the product derived, so a product that trusts
  // the wrong repository can't agree with itself.
  async function expectedTrustSubjects(
    environmentName: string
  ): Promise<readonly string[]> {
    const { cloud } = requireRun();
    const identity = readRepositoryIdentity(
      await runGhJson(
        ports.commands,
        ["api", `repos/${cloud.repository}`],
        `gh api repos/${cloud.repository}`
      )
    );
    const subjects = expectedFederatedCredentialSubjects({
      fullName: cloud.repository,
      ownerId: identity.ownerId,
      repoId: identity.repoId,
      environmentName,
      customization: readOidcSubjectCustomization(
        await runGhJson(
          ports.commands,
          ["api", `repos/${cloud.repository}/actions/oidc/customization/sub`],
          "gh api the repository's OIDC subject customization"
        )
      )
    });
    if (!subjects.supported) throw new Error(subjects.reason);
    return subjects.required;
  }

  async function createEnvironment(
    cloudCanvas: CloudCanvas,
    index: 0 | 1,
    timeoutMs: number
  ): Promise<void> {
    const { cloud, config } = requireRun();
    const environmentName = cloud.environmentNames[index];
    const cluster = config.cleanup.clusters[index];
    const canvas = await openCanvas(
      cloudCanvas,
      `aws-create-${index === 0 ? "main" : "second"}`,
      "credentials"
    );
    await withCanvas(canvas, async ({ target: page }) => {
      await createAwsCredentialProfile(canvas, {
        name: PROFILE_NAMES[index],
        accountId: cloud.accountId,
        region: cluster.region
      });
      await fillAwsEnvironmentForm(canvas, {
        profileName: PROFILE_NAMES[index],
        environmentName,
        cluster,
        deployRoleName: cloud.deployRoleName
      });
      const operationId = readOperationId(
        readOperationHttpResponse(await submitEnvironmentForm(page, timeoutMs))
      );
      const finished = readOperationSnapshot(
        await waitForTerminalOperation(page, operationId, timeoutMs)
      );
      expect(
        finished.state,
        `The create-environment operation for ${environmentName} ended ${finished.state}: ${finished.error || "no error was reported."}`
      ).toBe("succeeded");

      await configureCloudRadiusRelease(
        ports.commands,
        cloud.repository,
        environmentName,
        process.env.RADIUS_CLOUD_E2E_RELEASE
      );
      const environment = readAwsEnvironment(
        {
          name: environmentName,
          accountId: cloud.accountId,
          repositoryId: cloud.repositoryId,
          repository: cloud.repository,
          deployRoleArn: cloud.deployRoleArn,
          cluster,
          namespace: FIXTURE_KUBERNETES_NAMESPACE,
          trustSubjects: await expectedTrustSubjects(environmentName)
        },
        readEnvironmentVariables(
          await runGhJson(
            ports.commands,
            [
              "api",
              "--paginate",
              "--slurp",
              environmentVariablesApiPath(cloud.repository, environmentName)
            ],
            `gh api the variables of ${environmentName}`
          )
        )
      );
      expect(
        environment.problems,
        describeProblems(
          "The environment's GitHub variables are wrong:",
          environment.problems
        )
      ).toEqual([]);
      live.set(environmentName, environment.live);

      const publication = classifyWorkflowPublication({
        defaultBranchPaths: readWorkflowDirectory(
          await ports.commands.runGh([
            "api",
            `repos/${cloud.repository}/contents/.github/workflows?ref=${cloud.defaultBranch}`
          ]),
          "gh api the default branch's workflow directory"
        ),
        fallbackBranches: selectFallbackBranches(
          await runGhJson(
            ports.commands,
            [
              "api",
              `repos/${cloud.repository}/git/matching-refs/heads/${workflowFallbackBranchPrefix(environmentName)}`
            ],
            "gh api this environment's workflow fallback branches"
          ),
          environmentName
        ),
        openPullRequests: selectFallbackPullRequests(
          await runGhJson(
            ports.commands,
            [
              "api",
              "--paginate",
              "--slurp",
              `repos/${cloud.repository}/pulls?state=open&per_page=100`
            ],
            "gh api the repository's open pull requests"
          ),
          environmentName
        ),
        requiredPaths: AWS_REQUIRED_LIFECYCLE_WORKFLOWS
      });
      expect(
        publication.outcome,
        describeWorkflowPublication(publication, {
          repository: cloud.repository,
          defaultBranch: cloud.defaultBranch
        })
      ).toBe("committed");
    });
  }

  async function expectGitHubEnvironmentAbsent(name: string): Promise<void> {
    const { cloud } = requireRun();
    expect(
      classifyGitHubEnvironmentProbe(
        await ports.commands.runGh([
          "api",
          `repos/${cloud.repository}/environments/${encodeURIComponent(name)}`
        ]),
        name
      ),
      `GitHub environment ${name} is still there after its delete.`
    ).toBe("absent");
  }

  async function readApplication(page: CloudCanvasSession["target"]) {
    const { cloud } = requireRun();
    const application = requireSingleApplication(
      readApplicationNames(
        await readCanvasJson(
          page,
          repositoryListingPath("/api/list-applications", cloud.repository)
        )
      )
    );
    expect(application).toBe(FIXTURE_APPLICATION_NAME);
    return application;
  }

  // The Secrets the app's `Radius.Security/secrets` resources render, and
  // the managed ones Radius makes for recipe secrets, read as the cleanup
  // reads them: in every namespace.
  async function readSecretList(cluster: AwsCleanupCluster) {
    return readRecipeSecrets(
      await kubernetes.listSecrets(
        cluster,
        recipeSecretSelector(FIXTURE_APPLICATION_NAME)
      )
    );
  }

  // The same, as `namespace/name`.
  async function readAppSecrets(cluster: AwsCleanupCluster) {
    return (await readSecretList(cluster)).map(recipeSecretLabel);
  }

  // The main region's recipe scope: its clusters' VPCs and security groups.
  async function mainScope() {
    const { config } = requireRun();
    const [scope] = (await rdsScopes(config.cleanup, awsPorts)).filter(
      (item) => item.region === config.cleanup.clusters[0].region
    );
    return scope;
  }

  // Commits another model onto the fixture's default branch, which the deploy
  // workflow reads, and brings the clone the canvas reads it from to that
  // commit.
  async function useModelFrom(sourceSha: string, message: string) {
    const { cloud } = requireRun();
    const committed = await commitDirectoryFrom(ports.commands, {
      repository: cloud.repository,
      branch: cloud.defaultBranch,
      sourceSha,
      directory: FIXTURE_RADIUS_DIRECTORY,
      message
    });
    await syncCloneToCommit(ports.commands, {
      workspacePath: cloud.workspacePath,
      branch: cloud.defaultBranch,
      directory: FIXTURE_RADIUS_DIRECTORY,
      committed
    });
  }

  // Puts the profile's baseline model back, once, whether the stage passed or
  // not, so a later stage never deploys the failed-deploy models.
  function baselineModelRestore(): () => Promise<void> {
    let restored = false;
    return async () => {
      if (restored) return;
      await useModelFrom(
        requireRun().cloud.baselineSha,
        BASELINE_MODEL_MESSAGE
      );
      restored = true;
    };
  }

  // Swaps in another model, then opens the canvas on it, so the canvas reads
  // that model from the start. If either fails, the baseline model goes back;
  // after that, the stage's own cleanup puts it back.
  async function openCanvasOnModel(
    cloudCanvas: CloudCanvas,
    title: string,
    sourceSha: string,
    message: string,
    restore: () => Promise<void>
  ): Promise<CloudCanvasSession> {
    try {
      await useModelFrom(sourceSha, message);
      return await openCanvas(cloudCanvas, title, "deploying");
    } catch (error) {
      await runCleanupSteps(
        [{ label: "restore the AWS baseline model", run: restore }],
        error
      );
      throw error;
    }
  }

  // The failed deploy's secret, as the deployed graph shows it.
  async function expectFailedDeployStatus(
    page: CloudCanvasSession["target"],
    environment: string,
    application: string,
    status: "failed" | "success"
  ): Promise<void> {
    const { cloud } = requireRun();
    const graphPath = `/api/deployed-graph?repo=${encodeURIComponent(cloud.repository)}&environment=${encodeURIComponent(environment)}&application=${encodeURIComponent(application)}`;
    const probe = createTolerantProbe(async () =>
      deployedResourceStatus(
        await readCanvasJson(page, graphPath),
        FAILED_DEPLOY_RESOURCE
      )
    );
    try {
      await expect
        .poll(probe.read, { timeout: 2 * MINUTE_MS, intervals: [5_000] })
        .toBe(status);
    } catch (error) {
      throw probe.explain(error);
    }
  }

  // A workflow run's conclusion and log, once GitHub reports it completed.
  async function readFinishedRun(runId: string) {
    const { cloud } = requireRun();
    const view = async () =>
      (await runGhJson(
        ports.commands,
        [
          "run",
          "view",
          runId,
          "--repo",
          cloud.repository,
          "--json",
          "status,conclusion"
        ],
        `gh run view ${runId}`
      )) as { conclusion?: string };
    await expect
      .poll(async () => readWorkflowRunStatus(await view()), {
        timeout: 2 * MINUTE_MS,
        intervals: [10_000]
      })
      .toBe("completed");
    const log = expectSuccess(
      await ports.commands.runGh([
        "run",
        "view",
        runId,
        "--repo",
        cloud.repository,
        "--log"
      ]),
      `gh run view ${runId} --log`
    ).stdout;
    return { conclusion: (await view()).conclusion ?? "", log };
  }

  // A finished delete run's conclusion and its rad-delete-result.json, which
  // decides what rad did; its log also prints the delete action's script.
  async function readDeleteRun(runId: string): Promise<FinishedDeleteRun> {
    const { cloud } = requireRun();
    const { conclusion } = await readFinishedRun(runId);
    return {
      runId,
      conclusion,
      result: await readDeleteResult(ports.commands, cloud.repository, runId)
    };
  }

  // Nothing of the environment in AWS or on its cluster: what the cleanup
  // reads before it removes an environment whose app delete failed, and the
  // app's Secrets in every namespace, which nothing labels with the
  // environment.
  async function expectNothingOf(
    environment: string,
    cluster: AwsCleanupCluster,
    heading: string
  ): Promise<void> {
    const { cloud, config } = requireRun();
    const left = [
      ...(await readEnvironmentFootprint(
        config.cleanup,
        awsPorts,
        cloud.repositoryId,
        environment
      )),
      ...(await settle(
        async () =>
          (await readAppSecrets(cluster)).map((name) => `Secret ${name}`),
        2 * MINUTE_MS
      ))
    ];
    expect(left, describeProblems(heading, left)).toEqual([]);
  }

  async function readWorkloads(cluster: AwsCleanupCluster) {
    const payload = (await kubernetes.listWorkloads(cluster)) as {
      items?: Array<{ metadata?: { namespace?: string } }>;
    };
    return readKubernetesWorkloads({
      items: (payload.items ?? []).filter(
        (item) => item.metadata?.namespace === FIXTURE_KUBERNETES_NAMESPACE
      )
    });
  }

  test.beforeAll(async () => {
    if (!gate.enabled) throw new Error(gate.reason);
    if (!awsConfig) throw new Error(awsFailure);
    // The recipe stage refuses to start until its baseline is pinned.
    const baselineSha = selectAwsBaselineSha(cloudRun.fixture, profile);
    if (!githubPackagesToken)
      throw new Error("GH_PACKAGES_TOKEN is required for the AWS journey.");
    if (!githubPackagesUser)
      throw new Error("GH_PACKAGES_USER is required for the AWS journey.");
    // Only a warning: a sleeping Mac fails a stage without saying why.
    for (const warning of await readLocalSleepRisks(
      runCommand,
      process.platform,
      isContinuousIntegration()
    ))
      console.warn(`Warning: ${warning}`);
    // In CI the job's first token can be more than an hour old by now,
    // because the Azure journey runs first.
    await refreshGitHubToken();
    fixture = await createAwsCloudFixture({
      ports,
      aws: awsPorts,
      testRoleArn: awsConfig.testRoleArn,
      clusters: awsConfig.cleanup.clusters,
      repository: cloudRun.fixture.repository,
      baselineSha,
      otherBaselineShas: otherFixtureBaselines(cloudRun.fixture, baselineSha),
      githubRunId: process.env.GITHUB_RUN_ID
    });
    // CanvasHarness loads the server directly rather than the extension's
    // composition root, so one store in the disposable clone serves every
    // stage without touching the developer's own.
    await configureCredentialProvenanceStore(
      createFileCredentialProvenanceStore({
        directory: path.join(
          fixture.workspacePath,
          ".git",
          "radius-cloud-e2e",
          "credential-provenance"
        )
      })
    );
  });

  test.beforeEach(refreshGitHubToken);

  test.afterAll(async () => {
    const testInfo = test.info();
    const current = fixture;
    if (!current) return;
    fixture = undefined;
    const observer = workflowObserver(current.repository);
    await tearDownAwsRun({
      refreshToken: refreshGitHubToken,
      untracked: runs.untracked,
      waitForRuns: () =>
        waitForOwnedWorkflowRuns(
          ports.commands,
          current.repository,
          runs.owned,
          { letRunsFinish: { timeoutMs: AWS_TEARDOWN_RUN_WAIT_MS } }
        ),
      diagnostics: [
        ...[...runs.owned].map((runId) => ({
          label: `read final workflow timing for ${runId}`,
          run: () => observer.readRunTiming(runId)
        })),
        {
          label: "attach final workflow timing",
          run: () =>
            testInfo.attach("workflow-cleanup-timing.json", {
              body: observer.serialize(),
              contentType: "application/json"
            })
        }
      ],
      reclaim: {
        label: "reclaim the run's namespace and GitHub state",
        run: () =>
          reclaimVerifiedRun({
            leftoversVerified,
            deleteOwnedNamespace: () => {
              if (!awsConfig) throw new Error(awsFailure);
              return deleteOwnedNamespace(
                awsConfig.cleanup,
                awsPorts,
                FIXTURE_RADIUS_ENVIRONMENT_NAMESPACE
              );
            },
            reclaimGitHubState: () => current.reclaimGitHubState(),
            log: (line) => console.info(line)
          })
      },
      dispose: () => current.dispose(),
      stopNodeGroups: () => current.stopNodeGroups()
    });
  });

  // eslint-disable-next-line no-empty-pattern -- Playwright reads fixtures from the pattern
  test("preflight finds the account, clusters, and deploy role as expected, then starts the nodes", async ({}, testInfo) => {
    testInfo.setTimeout(timeouts.preflight);
    const { cloud, config } = requireRun();
    await cloud.prepareCleanSlate();
    await cloud.startNodeGroups();
    await testInfo.attach("aws-run-versions.json", {
      body: JSON.stringify(
        await readAwsRunVersions(
          awsPorts,
          config.cleanup.clusters,
          process.env.RADIUS_CLOUD_E2E_RELEASE
        ),
        null,
        2
      ),
      contentType: "application/json"
    });
  });

  test("creates the main environment, which reuses the deploy role and is allowed only its region", async ({
    cloudCanvas
  }, testInfo) => {
    testInfo.setTimeout(timeouts.createMainEnvironment);
    await createEnvironment(cloudCanvas, 0, AWS_WAITS.environmentCreate.ms);
    await expectFootprint();
    await expectRegionScope(testInfo);
  });

  test("creates the second environment on the second cluster, and the deploy role is allowed both regions", async ({
    cloudCanvas
  }, testInfo) => {
    testInfo.setTimeout(timeouts.createSecondEnvironment);
    await createEnvironment(cloudCanvas, 1, AWS_WAITS.environmentCreate.ms);
    await expectFootprint();
    await expectRegionScope(testInfo);
  });

  test("shows a deploy that Kubernetes rejects as failed, and it creates nothing in AWS or on the cluster", async ({
    cloudCanvas
  }, testInfo) => {
    test.skip(!awsRunsFailedDeploy(profile), FAILED_DEPLOY_SKIP);
    testInfo.setTimeout(AWS_FAILED_DEPLOY_TIMEOUTS_MS.failedDeploy);
    const { cloud, config } = requireRun();
    const environment = cloud.environmentNames[1];
    const observer = workflowObserver(cloud.repository);
    const stageRunIds = new Set<string>();
    const restore = baselineModelRestore();
    const canvas = await openCanvasOnModel(
      cloudCanvas,
      "aws-failed-deploy",
      cloudRun.fixture.awsFailedDeploySha,
      FAILED_MODEL_MESSAGE,
      restore
    );
    await withCanvas(
      canvas,
      async ({ target: page }) => {
        await canvas.goto("deploying");
        const application = await readApplication(page);
        const finished = await deployThroughCanvas(page, {
          repository: cloud.repository,
          application,
          environment,
          branch: cloud.defaultBranch,
          selectBranch: false,
          runs,
          stageRunIds,
          observer,
          timeoutMs: AWS_WAITS.failedDeploy.ms
        });
        expect(
          finished.succeeded,
          "The failed-deploy model deployed, but Kubernetes should reject its secret's key."
        ).toBe(false);
        const [runId] = stageRunIds;
        if (runId === undefined)
          throw new Error(
            `The failed deploy reported no workflow run: ${describeDeployFailure(finished, finished.logs)}`
          );
        const finishedRun = await readFinishedRun(runId);
        const failed = judgeFailedDeployRun({ runId, ...finishedRun });
        expect(
          failed,
          describeProblems(
            "The deploy didn't fail on the rejected key:",
            failed
          )
        ).toEqual([]);
        // The force-delete case's delete must name this deployment.
        if (awsRunsForceDelete(profile))
          failedRecipeDeployment = readFailedRecipeDeploymentId(
            runId,
            finishedRun.log
          );
        await expectFailedDeployStatus(
          page,
          environment,
          application,
          "failed"
        );
        await restore();
      },
      [
        { label: "restore the AWS baseline model", run: restore },
        {
          label: "attach failed-deploy workflow observations",
          run: () =>
            testInfo.attach("failed-deploy-workflow-observations.json", {
              body: observer.serialize(),
              contentType: "application/json"
            })
        }
      ]
    );
    await expectNothingOf(
      environment,
      config.cleanup.clusters[1],
      "The failed deploy created:"
    );
  });

  test("redeploys the fixed app without new credentials, and an ordinary delete then leaves nothing of it", async ({
    cloudCanvas
  }, testInfo) => {
    test.skip(!awsRunsFixedRedeploy(profile), FIXED_REDEPLOY_SKIP);
    testInfo.setTimeout(AWS_FIXED_REDEPLOY_TIMEOUTS_MS.fixedRedeployAndDelete);
    const { cloud, config } = requireRun();
    const environment = cloud.environmentNames[1];
    const second = config.cleanup.clusters[1];
    const observer = workflowObserver(cloud.repository);
    const stageRunIds = new Set<string>();
    const restore = baselineModelRestore();
    const canvas = await openCanvasOnModel(
      cloudCanvas,
      "aws-fixed-deploy",
      cloudRun.fixture.awsFixedDeploySha,
      FIXED_MODEL_MESSAGE,
      restore
    );
    await withCanvas(
      canvas,
      async ({ target: page }) => {
        await canvas.goto("deploying");
        const application = await readApplication(page);
        const finished = await deployThroughCanvas(page, {
          repository: cloud.repository,
          application,
          environment,
          branch: cloud.defaultBranch,
          selectBranch: false,
          runs,
          stageRunIds,
          observer,
          timeoutMs: AWS_WAITS.fixedRedeploy.ms
        });
        expect(
          finished.succeeded,
          describeDeployFailure(finished, finished.logs)
        ).toBe(true);
        await waitForDeploymentListed(page, {
          repository: cloud.repository,
          application,
          environment,
          timeoutMs: 2 * MINUTE_MS
        });
        await expectFailedDeployStatus(
          page,
          environment,
          application,
          "success"
        );
        // The delete below proves the Secret goes, so first prove the read
        // finds it, and nothing else, on the second cluster.
        const expectedSecrets = [
          `${FIXTURE_KUBERNETES_NAMESPACE}/${FAILED_DEPLOY_RESOURCE}`
        ];
        let secrets: string[] = [];
        await settle(async () => {
          secrets = await readAppSecrets(second);
          return secrets.join() === expectedSecrets.join() ? [] : ["waiting"];
        }, 2 * MINUTE_MS);
        expect(
          secrets,
          `The fixed deploy's Secrets on cluster ${second.name} are wrong.`
        ).toEqual(expectedSecrets);

        await restore();
        // The Deployments page lists the redeploy afresh.
        await canvas.goto("deploying");
        // An ordinary delete. Radius refuses one while the failed deploy's
        // pending recipe deployment is there, and the helper fails the stage
        // if the canvas offers or sends force.
        await deleteDeploymentThroughCanvas(page, {
          commands: ports.commands,
          repository: cloud.repository,
          application: FIXTURE_APPLICATION_NAME,
          environment,
          runs,
          buttonTimeoutMs: BUTTON_TIMEOUT_MS,
          timeoutMs: AWS_WAITS.fixedAppDelete.ms
        });
      },
      [
        { label: "restore the AWS baseline model", run: restore },
        {
          label: "attach fixed-deploy workflow observations",
          run: () =>
            testInfo.attach("fixed-deploy-workflow-observations.json", {
              body: observer.serialize(),
              contentType: "application/json"
            })
        }
      ]
    );
    await expectNothingOf(environment, second, "The ordinary delete left:");
  });

  test("deletes the failed app without a redeploy: Radius refuses the ordinary delete, and a forced one leaves nothing of it", async ({
    cloudCanvas
  }, testInfo) => {
    test.skip(!awsRunsForceDelete(profile), FORCE_DELETE_SKIP);
    testInfo.setTimeout(AWS_FORCE_DELETE_TIMEOUTS_MS.forceDelete);
    const { cloud, config } = requireRun();
    const environment = cloud.environmentNames[1];
    const second = config.cleanup.clusters[1];
    const deploymentId = failedRecipeDeployment;
    if (deploymentId === "")
      throw new Error(
        "The failed-deploy stage recorded no recipe deployment, so the forced delete can't be checked against it."
      );
    const canvas = await openCanvas(
      cloudCanvas,
      "aws-force-delete",
      "deploying"
    );
    await withCanvas(canvas, async ({ target: page }) => {
      await canvas.goto("deploying");
      const { runId: refusedRunId } = await deleteDeploymentThroughCanvas(
        page,
        {
          commands: ports.commands,
          repository: cloud.repository,
          application: FIXTURE_APPLICATION_NAME,
          environment,
          runs,
          buttonTimeoutMs: BUTTON_TIMEOUT_MS,
          timeoutMs: AWS_WAITS.refusedAppDelete.ms,
          expect: "failed"
        }
      );
      const refused = judgeInventoryRefusedDeleteRun(
        await readDeleteRun(refusedRunId),
        FIXTURE_APPLICATION_NAME,
        deploymentId
      );
      expect(
        refused,
        describeProblems(
          "Radius didn't refuse the ordinary delete on the failed deploy's recipe deployment:",
          refused
        )
      ).toEqual([]);

      await expectRetryDeleteOffered(page, {
        application: FIXTURE_APPLICATION_NAME,
        environment,
        timeoutMs: 2 * MINUTE_MS
      });
      const forcedRunId = await forceDeleteDeploymentThroughCanvas(page, {
        commands: ports.commands,
        repository: cloud.repository,
        application: FIXTURE_APPLICATION_NAME,
        environment,
        deploymentId,
        runs,
        buttonTimeoutMs: BUTTON_TIMEOUT_MS,
        timeoutMs: AWS_WAITS.forcedAppDelete.ms
      });
      const forced = judgeForcedDeleteRun(
        await readDeleteRun(forcedRunId),
        FIXTURE_APPLICATION_NAME,
        deploymentId
      );
      expect(
        forced,
        describeProblems(
          "The forced delete didn't report the failed deploy's recipe deployment as skipped:",
          forced
        )
      ).toEqual([]);
    });
    await expectNothingOf(environment, second, "The forced delete left:");
  });

  test("deploys the app to the main environment, where its client reaches RDS and has its Pod Identity role", async ({
    cloudCanvas
  }, testInfo) => {
    testInfo.setTimeout(timeouts.deploy);
    const { cloud, config } = requireRun();
    const environment = cloud.environmentNames[0];
    const main = config.cleanup.clusters[0];
    const observer = workflowObserver(cloud.repository);
    const stageRunIds = new Set<string>();
    const canvas = await openCanvas(cloudCanvas, "aws-deploy", "deploying");
    await withCanvas(
      canvas,
      async ({ target: page }) => {
        await canvas.goto("deploying");
        const application = await readApplication(page);
        const finished = await deployThroughCanvas(page, {
          repository: cloud.repository,
          application,
          environment,
          branch: cloud.defaultBranch,
          selectBranch: false,
          runs,
          stageRunIds,
          observer,
          timeoutMs: awsDeployWaitMs(profile)
        });
        // Measured before any assertion, and judged in the last stage. The
        // write's time is the API server's, read before the app delete
        // removes the Secret.
        const [runId] = stageRunIds;
        try {
          if (runId === undefined)
            throw new Error("The deploy reported no workflow run.");
          tokenGap = measureTokenRefreshGap(
            expectSuccess(
              await ports.commands.runGh([
                "run",
                "view",
                runId,
                "--repo",
                cloud.repository,
                "--log"
              ]),
              `gh run view ${runId} --log`
            ).stdout,
            readKubernetesCreation(
              await kubernetes.listSecrets(
                main,
                recipeSecretSelector(FIXTURE_APPLICATION_NAME)
              ),
              "Secret",
              FIXTURE_KUBERNETES_NAMESPACE,
              FIXTURE_AWS_LATE_WRITE_SECRET
            )
          );
          await testInfo.attach("token-refresh.txt", {
            body: tokenGap.report,
            contentType: "text/plain"
          });
        } catch (error) {
          tokenGap = describeError(error);
        }
        expect(
          finished.succeeded,
          describeDeployFailure(finished, finished.logs)
        ).toBe(true);
        await waitForDeploymentListed(page, {
          repository: cloud.repository,
          application,
          environment,
          timeoutMs: 2 * MINUTE_MS
        });

        const scope = await mainScope();
        databases = await readRecipeDatabases(
          awsPorts,
          scope,
          environment,
          expected.databases.map((item) => item.name)
        );
        await testInfo.attach("rds-instances.json", {
          body: JSON.stringify(
            databases.map(({ resource, id, host, port }) => ({
              resource,
              id,
              host,
              port
            })),
            null,
            2
          ),
          contentType: "application/json"
        });

        // The client is ready only while its last TLS query succeeded.
        let running: string[] = [];
        await expect
          .poll(
            async () =>
              (running = findDeployedApplicationProblems({
                application,
                namespace: FIXTURE_KUBERNETES_NAMESPACE,
                namespaceExists: true,
                workloads: selectRenderedWorkloads(await readWorkloads(main))
              })),
            { timeout: 3 * MINUTE_MS, intervals: [10_000] }
          )
          .toEqual([])
          .catch((error: unknown) => {
            throw new Error(
              describeProblems(
                "The app deployed but its client is not running on EKS:",
                running
              ),
              { cause: error }
            );
          });

        // The delete stage proves these go, so first prove the read finds
        // them: the recipe's own labels select them, not Radius's.
        const secrets = judgeAppSecrets(await readSecretList(main), {
          namespace: FIXTURE_KUBERNETES_NAMESPACE,
          known: expected.secrets,
          managedSecretOwners: expected.managedSecretOwners
        });
        expect(
          secrets,
          describeProblems("The app's Secrets are wrong:", secrets)
        ).toEqual([]);

        const appIdentity = {
          accountId: cloud.accountId,
          repositoryId: cloud.repositoryId,
          environment,
          cluster: main,
          namespace: FIXTURE_KUBERNETES_NAMESPACE
        };
        const identity = await checkAwsPodIdentity(
          awsPorts,
          { ...appIdentity, containers: expected.containers },
          "deployed"
        );
        expect(
          identity,
          describeProblems(
            "The app's Pod Identity role or association is wrong:",
            identity
          )
        ).toEqual([]);
        if (!expected.recipes) return;

        // What services-client sees is what the connection check probes.
        const connections = readConnectionTargets(
          selectDeployment(
            await kubernetes.listWorkloads(main),
            FIXTURE_KUBERNETES_NAMESPACE,
            SERVICES_CLIENT
          ),
          SERVICES_CLIENT_CONTAINER
        );
        targets = connections;
        await testInfo.attach("connection-targets.json", {
          body: JSON.stringify(connections, null, 2),
          contentType: "application/json"
        });
        const services = judgeServiceFootprint(
          await readServiceFootprint(awsPorts, scope),
          environment,
          connections.storage.bucket
        );
        expect(
          services.problems,
          describeProblems(
            "The recipe services in AWS are wrong:",
            services.problems
          )
        ).toEqual([]);
        docdbCluster = await readRecipeDocDbCluster(
          awsPorts,
          scope,
          environment,
          MONGO_RESOURCE
        );
        const grants = judgeConnectionsPolicy(
          await readAppRolePolicy(
            awsPorts,
            appIdentity,
            SERVICES_CLIENT,
            "connections"
          ),
          {
            accountId: cloud.accountId,
            region: main.region,
            bucket: connections.storage.bucket,
            domain: services.domain,
            model: connections.models.model
          }
        );
        expect(
          grants,
          describeProblems("The services' app role is wrong:", grants)
        ).toEqual([]);
        const pods = await waitForRecipePods(awsPorts, {
          cluster: main,
          namespace: FIXTURE_KUBERNETES_NAMESPACE,
          pods: RECIPE_PODS,
          timeoutMs: AWS_RECIPE_POD_WAIT_MS
        });
        expect(
          pods,
          describeProblems("A recipe's Pod didn't succeed:", pods)
        ).toEqual([]);
      },
      [
        {
          label: "attach deploy workflow observations",
          run: () =>
            testInfo.attach("deploy-workflow-observations.json", {
              body: observer.serialize(),
              contentType: "application/json"
            })
        }
      ]
    );
  });

  // eslint-disable-next-line no-empty-pattern -- Playwright reads fixtures from the pattern
  test("connects to each database from the default nodes and times out from the isolated node", async ({}, testInfo) => {
    testInfo.setTimeout(timeouts.connectionCheck);
    const { cloud, config } = requireRun();
    if (databases.length === 0)
      throw new Error("The deploy stage found no databases.");
    if (expected.recipes && !targets)
      throw new Error("The deploy stage read no connection targets.");
    // MySQL's rows come from RDS, as the MySQL client takes its values from
    // its own variables; services-client's connections give the rest.
    const mysql = databases.flatMap((database, index) => {
      const resource = expected.databases[index];
      return resource?.type === "Radius.Data/mySqlDatabases" ?
          [{ ...resource, host: database.host, port: database.port }]
        : [];
    });
    const check = await runConnectionCheck(awsPorts, {
      cluster: config.cleanup.clusters[0],
      namespace: FIXTURE_KUBERNETES_NAMESPACE,
      application: FIXTURE_APPLICATION_NAME,
      environment: cloud.environmentNames[0],
      image: PROBE_IMAGE,
      runId: cloud.uniqueId,
      services: [...mysql, ...(targets?.services ?? [])],
      ...(targets && {
        appRole: {
          image: AWS_APP_ROLE_PROBE_IMAGE,
          serviceAccount: `radius-app-${SERVICES_CLIENT}`,
          denyAllServiceAccount: `radius-app-${MYSQL_CLIENT}`,
          storage: targets.storage,
          search: targets.search,
          models: targets.models,
          // The S3 case's delete needs the bucket to have an object.
          keepObject: profile === "s3-case"
        }
      })
    });
    await testInfo.attach("connection-check.json", {
      body: JSON.stringify(check.rows, null, 2),
      contentType: "application/json"
    });
    expect(
      check.failures,
      describeProblems("The connection check failed:", check.failures)
    ).toEqual([]);
  });

  test("deleting the app fails while its bucket has an object, and keeps the bucket and the object", async ({
    cloudCanvas
  }, testInfo) => {
    test.skip(
      profile !== "s3-case",
      "Only the S3 case deletes the app while its bucket has an object; set RADIUS_CLOUD_E2E_AWS_S3_CASE to on in a dispatched run."
    );
    testInfo.setTimeout(AWS_S3_CASE_TIMEOUTS_MS.deleteBlockedByBucket);
    const { cloud } = requireRun();
    if (!targets)
      throw new Error("The deploy stage read no connection targets.");
    const { bucket } = targets.storage;
    const mainEnvironment = cloud.environmentNames[0];
    let runId = "";
    const canvas = await openCanvas(
      cloudCanvas,
      "aws-delete-app-blocked",
      "deploying"
    );
    await withCanvas(canvas, async ({ target: page }) => {
      await canvas.goto("deploying");
      ({ runId } = await deleteDeploymentThroughCanvas(page, {
        commands: ports.commands,
        repository: cloud.repository,
        application: FIXTURE_APPLICATION_NAME,
        environment: mainEnvironment,
        runs,
        buttonTimeoutMs: BUTTON_TIMEOUT_MS,
        timeoutMs: AWS_WAITS.blockedAppDelete.ms,
        expect: "failed"
      }));
      await expectRetryDeleteOffered(page, {
        application: FIXTURE_APPLICATION_NAME,
        environment: mainEnvironment,
        timeoutMs: 2 * MINUTE_MS
      });
    });

    const run = (await runGhJson(
      ports.commands,
      [
        "run",
        "view",
        runId,
        "--repo",
        cloud.repository,
        "--json",
        "conclusion"
      ],
      `gh run view ${runId}`
    )) as { conclusion?: string };
    const log = expectSuccess(
      await ports.commands.runGh([
        "run",
        "view",
        runId,
        "--repo",
        cloud.repository,
        "--log"
      ]),
      `gh run view ${runId} --log`
    ).stdout;
    const blocked = judgeBlockedDeleteRun({
      runId,
      conclusion: run.conclusion ?? "",
      log,
      bucket
    });
    expect(
      blocked,
      describeProblems("The app delete didn't fail on the bucket:", blocked)
    ).toEqual([]);

    const scope = await mainScope();
    const kept = await checkBucketKept(
      awsPorts,
      scope,
      bucket,
      probeObjectKey(cloud.uniqueId)
    );
    expect(
      kept,
      describeProblems("The failed delete didn't keep the bucket:", kept)
    ).toEqual([]);
    const emptied = await emptyRecipeBucket(awsPorts, scope, bucket);
    expect(
      emptied,
      describeProblems("Emptying the bucket failed:", emptied)
    ).toEqual([]);
  });

  test(
    profile === "s3-case" ?
      "the retried delete removes the emptied bucket and every other recipe service, and leaves one final snapshot of each database to delete"
    : expected.recipes ?
      "deletes the app, which removes every recipe service and leaves one final snapshot of each database to delete"
    : "deletes the app, which removes both databases and leaves one final snapshot of each to delete",
    async ({ cloudCanvas }, testInfo) => {
      testInfo.setTimeout(timeouts.deleteApplication);
      const { cloud, config } = requireRun();
      if (databases.length === 0)
        throw new Error("The deploy stage found no databases.");
      if (expected.recipes && !docdbCluster)
        throw new Error("The deploy stage found no DocumentDB cluster.");
      const instances = databases;
      const cluster = docdbCluster;
      const mainEnvironment = cloud.environmentNames[0];
      const main = config.cleanup.clusters[0];
      const canvas = await openCanvas(
        cloudCanvas,
        "aws-delete-app",
        "deploying"
      );
      await withCanvas(canvas, async ({ target: page }) => {
        await canvas.goto("deploying");
        // In the S3 case this is Retry Delete on the failed row, and it must
        // be an ordinary delete.
        await deleteDeploymentThroughCanvas(page, {
          commands: ports.commands,
          repository: cloud.repository,
          application: FIXTURE_APPLICATION_NAME,
          environment: mainEnvironment,
          runs,
          buttonTimeoutMs: BUTTON_TIMEOUT_MS,
          timeoutMs: awsAppDeleteTimeoutMs(profile)
        });
      });

      const scope = await mainScope();
      const left = await settle(
        async () => [
          ...rdsLabels(scope.region, await readRdsFootprint(awsPorts, scope))
            .filter(
              (item) =>
                item.environment === mainEnvironment.toLowerCase() &&
                !item.label.startsWith("RDS DB snapshot")
            )
            .map((item) => item.label),
          ...(expected.recipes ?
            serviceFootprintLeft(
              scope.region,
              await readServiceFootprint(awsPorts, scope),
              mainEnvironment
            )
          : [])
        ],
        5 * MINUTE_MS
      );
      expect(
        left,
        describeProblems("The app delete left the recipes' resources:", left)
      ).toEqual([]);

      // Each snapshot is checked on its own, at the same time.
      const snapshots = await Promise.all([
        ...instances.map((instance) =>
          checkAndDeleteFinalSnapshot(awsPorts, {
            scope,
            instanceId: instance.id,
            tags: Object.fromEntries(
              APP_TAG_KEYS.map((key) => [key, instance.tags[key] ?? ""])
            )
          })
        ),
        ...(cluster ?
          [
            checkAndDeleteDocDbFinalSnapshot(awsPorts, {
              scope,
              clusterId: cluster.id,
              tags: Object.fromEntries(
                APP_TAG_KEYS.map((key) => [key, cluster.tags[key] ?? ""])
              )
            })
          ]
        : [])
      ]);
      const snapshotFailures = snapshots.flatMap((item) => item.failures);
      expect(
        snapshotFailures,
        describeProblems("The final snapshot check failed:", snapshotFailures)
      ).toEqual([]);

      const identity = await checkAwsPodIdentity(
        awsPorts,
        {
          accountId: cloud.accountId,
          repositoryId: cloud.repositoryId,
          environment: mainEnvironment,
          cluster: main,
          namespace: FIXTURE_KUBERNETES_NAMESPACE,
          containers: expected.containers
        },
        "deleted"
      );
      expect(
        identity,
        describeProblems(
          "The app delete left its Pod Identity role or association:",
          identity
        )
      ).toEqual([]);
      const workloads = await settle(
        async () =>
          (await readWorkloads(main))
            .filter(
              (workload) =>
                workload.application.toLowerCase() === FIXTURE_APPLICATION_NAME
            )
            .map((workload) => `${workload.kind} ${workload.name}`),
        2 * MINUTE_MS
      );
      expect(
        workloads,
        describeProblems("The app delete left workloads on EKS:", workloads)
      ).toEqual([]);
      const secrets = await settle(
        async () =>
          (await readAppSecrets(main)).map((name) => `Secret ${name}`),
        2 * MINUTE_MS
      );
      expect(
        secrets,
        describeProblems("The app delete left Secrets on EKS:", secrets)
      ).toEqual([]);
    }
  );

  test("deletes the second environment, and the main one still verifies and is allowed only its region", async ({
    cloudCanvas
  }, testInfo) => {
    testInfo.setTimeout(timeouts.deleteSecondEnvironment);
    const { cloud } = requireRun();
    const [mainEnvironment, secondEnvironment] = cloud.environmentNames;
    const observer = workflowObserver(cloud.repository);
    const stageRunIds = new Set<string>();
    const canvas = await openCanvas(
      cloudCanvas,
      "aws-delete-second",
      "environment"
    );
    await withCanvas(canvas, async ({ target: page }) => {
      await canvas.goto("environment");
      await deleteEnvironmentThroughCanvas(page, {
        commands: ports.commands,
        repository: cloud.repository,
        environment: secondEnvironment,
        runs,
        stageRunIds,
        observer,
        operationTimeoutMs: AWS_WAITS.environmentDelete.ms,
        postconditionTimeoutMs: POSTCONDITION_TIMEOUT_MS
      });
    });
    live.delete(secondEnvironment);
    await expectGitHubEnvironmentAbsent(secondEnvironment);
    await expectFootprint();

    // The main environment's deploy identity still signs in and reaches its
    // cluster, as its own verify workflow checks.
    const before = await listWorkflowRunIds(
      ports.commands,
      cloud.repository,
      VERIFY_WORKFLOW
    );
    const dispatch = beginTrackedDispatch(runs);
    expectSuccess(
      await ports.commands.runGh([
        "workflow",
        "run",
        VERIFY_WORKFLOW,
        "--repo",
        cloud.repository,
        "--ref",
        cloud.defaultBranch,
        "-f",
        `environment=${mainEnvironment}`
      ]),
      `gh workflow run ${VERIFY_WORKFLOW}`
    );
    const runId = await dispatch.track(() =>
      discoverNewWorkflowRunId(
        ports.commands,
        cloud.repository,
        VERIFY_WORKFLOW,
        before
      )
    );
    const view = async () =>
      (await runGhJson(
        ports.commands,
        [
          "run",
          "view",
          runId,
          "--repo",
          cloud.repository,
          "--json",
          "status,conclusion"
        ],
        `gh run view ${runId}`
      )) as { conclusion?: string };
    await expect
      .poll(async () => readWorkflowRunStatus(await view()), {
        timeout: 3 * MINUTE_MS,
        intervals: [10_000]
      })
      .toBe("completed");
    expect(
      (await view()).conclusion,
      `The main environment's verify run ${runId} didn't succeed after the second environment was deleted.`
    ).toBe("success");
    await expectRegionScope(testInfo);
  });

  test("deletes the main environment, and the deploy role is allowed no test region", async ({
    cloudCanvas
  }, testInfo) => {
    testInfo.setTimeout(timeouts.deleteMainEnvironment);
    const { cloud } = requireRun();
    const [mainEnvironment] = cloud.environmentNames;
    const observer = workflowObserver(cloud.repository);
    const stageRunIds = new Set<string>();
    const canvas = await openCanvas(
      cloudCanvas,
      "aws-delete-main",
      "environment"
    );
    await withCanvas(canvas, async ({ target: page }) => {
      await canvas.goto("environment");
      await deleteEnvironmentThroughCanvas(page, {
        commands: ports.commands,
        repository: cloud.repository,
        environment: mainEnvironment,
        runs,
        stageRunIds,
        observer,
        operationTimeoutMs: AWS_WAITS.environmentDelete.ms,
        postconditionTimeoutMs: POSTCONDITION_TIMEOUT_MS
      });
    });
    live.delete(mainEnvironment);
    await expectGitHubEnvironmentAbsent(mainEnvironment);
    await expectFootprint();
    await expectRegionScope(testInfo);
  });

  // eslint-disable-next-line no-empty-pattern -- Playwright reads fixtures from the pattern
  test("leaves nothing in AWS but the deploy role and the identity provider", async ({}, testInfo) => {
    testInfo.setTimeout(timeouts.leftovers);
    const { cloud, config } = requireRun();
    // Nothing after the connection check needs nodes. The teardown shares
    // this stop, so it doesn't scale them again.
    await cloud.stopNodeGroups();
    const { findings, warnings } = await findAwsLeftovers(
      config.cleanup,
      createAwsCleanupPorts(config.cleanup, {
        // The GitHub App's key has left this process, so the check reads
        // with the token the stage just renewed.
        env: {
          ...process.env,
          CLOUD_E2E_BOT_CLIENT_ID: "",
          CLOUD_E2E_BOT_INSTALLATION_ID: "",
          CLOUD_E2E_BOT_PRIVATE_KEY: ""
        },
        run: runCommand,
        sleep: awsPorts.sleep,
        now: awsPorts.now,
        mintAppToken: (appConfig, permissions) =>
          mintGitHubAppToken(appConfig, undefined, permissions),
        log: awsPorts.log,
        summary: () => Promise.resolve(),
        output: () => Promise.resolve()
      }),
      // The fixture owns the app's namespace and deletes it at teardown.
      { ownedNamespace: FIXTURE_RADIUS_ENVIRONMENT_NAMESPACE }
    );
    if (warnings.length > 0)
      await testInfo.attach("leftover-warnings.txt", {
        body: warnings.join("\n"),
        contentType: "text/plain"
      });
    expect(
      findings,
      describeProblems("The AWS run left state behind:", findings)
    ).toEqual([]);
    leftoversVerified = true;
  });

  // eslint-disable-next-line no-empty-pattern -- Playwright reads fixtures from the pattern
  test("refreshed the EKS token during the deploy", async ({}, testInfo) => {
    testInfo.setTimeout(timeouts.tokenRefresh);
    if (typeof tokenGap === "string" || tokenGap === undefined)
      throw new Error(
        `The deploy's token refresh couldn't be measured: ${tokenGap ?? "the deploy stage didn't run."}`
      );
    // The measured gap goes in the job log and on this stage whether it
    // passes or fails, so every run records the late write's real time.
    console.info(tokenGap.report);
    await testInfo.attach("token-refresh.txt", {
      body: tokenGap.report,
      contentType: "text/plain"
    });
    expect(tokenGap.exceedsTokenLifetime, tokenGap.report).toBe(true);
  });
});
