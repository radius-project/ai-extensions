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
//  4. Deploy the baseline app to the main environment. Its client container
//     is ready only after a TLS query to the first RDS database succeeded,
//     and its app role and Pod Identity association are in place. A second
//     database, created after the client, delays the deploy's last
//     Kubernetes write past the EKS token's lifetime.
//  5. The connection check: a probe on the default nodes reaches each
//     database, and the same probe on the isolated node times out.
//  6. Delete the app. Both RDS instances and their groups are gone, and
//     exactly one final snapshot of each, with the app's tags, is left, which
//     the stage deletes.
//  7. Delete the second environment, which was never deployed to. Its access
//     is gone, the main environment still verifies, and the simulator denies
//     the second region.
//  8. Delete the main environment.
//  9. Nothing the run made is left in AWS, read from AWS itself.
// 10. The deploy proved EKS token refresh: the API server created its late
//     Secret more than 17 minutes after its first token, past the token's 15
//     minutes and the API server's 2-minute token review cache. Checked last,
//     so a run that can't prove it still cleans up after itself.
//
// The design's failed deploy is out until #1301: Radius can't delete an app
// whose recipe failed once its control plane is restored, so the failed app
// would block both environment deletes. The failed-deploy commits stay on
// the fixture's baselines/aws branch for when the stage comes back.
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
  readRdsFootprint,
  rdsLabels,
  rdsScopes,
  readRecipeSecrets,
  recipeSecretLabel,
  recipeSecretSelector,
  type AwsCleanupCluster
} from "./support/aws-cloud-cleanup.js";
import { createAwsCleanupPorts } from "./support/aws-cloud-cleanup-main.js";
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
  resolveAwsJourneyConfig,
  type AwsJourneyConfig,
  type RecipeDatabase
} from "./support/aws-environment-journey.js";
import {
  checkAwsFootprint,
  type AwsLiveEnvironment
} from "./support/aws-footprint.js";
import { createKubectlJourneyKubernetes } from "./support/aws-journey-ports.js";
import type { AwsJourneyPorts } from "./support/aws-journey-support.js";
import { readAwsRunVersions } from "./support/aws-node-groups.js";
import { resolveAwsJourneyProfile } from "./support/aws-journey-profile.js";
import { checkAwsPodIdentity } from "./support/aws-pod-identity.js";
import { checkDeployRoleRegionScope } from "./support/aws-policy-simulator-check.js";
import { runConnectionCheck } from "./support/aws-connection-probe.js";
import {
  APP_TAG_KEYS,
  checkAndDeleteFinalSnapshot
} from "./support/aws-snapshot-check.js";
import {
  AWS_APP_DELETE_TIMEOUT_MS,
  AWS_STAGE_TIMEOUTS_MS,
  AWS_TEARDOWN_RUN_WAIT_MS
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
  FIXTURE_AWS_SECRET_NAMES,
  FIXTURE_KUBERNETES_NAMESPACE,
  FIXTURE_RADIUS_ENVIRONMENT_NAMESPACE,
  isContinuousIntegration,
  isFixtureRepositoryProvisioned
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
// The fixture's resources: the two databases, in the order they're created,
// and the client of the first.
const DATABASES = [
  { type: "Radius.Data/mySqlDatabases", name: "cloud-e2e-mysql" },
  { type: "Radius.Data/mySqlDatabases", name: "cloud-e2e-mysql-late" }
] as const;
const CLIENT_CONTAINER = "mysql-client";
const VERIFY_WORKFLOW = "radius-verify-credentials.yml";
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
try {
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
  let tokenGap: TokenRefreshGap | string | undefined;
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

  // The Secrets the app's `Radius.Security/secrets` resources render, as
  // `namespace/name`, read as the cleanup reads them: in every namespace.
  async function readAppSecrets(cluster: AwsCleanupCluster) {
    return readRecipeSecrets(
      await kubernetes.listSecrets(
        cluster,
        recipeSecretSelector(FIXTURE_APPLICATION_NAME)
      )
    ).map(recipeSecretLabel);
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
    // The recipe stage and the S3 case aren't in this spec yet, so a run that
    // asks for either fails rather than passing without them.
    const profile = resolveAwsJourneyProfile(process.env);
    if (profile !== "baseline")
      throw new Error(
        `The run asks for the AWS journey's ${profile} profile, which this spec doesn't have yet. Unset RADIUS_CLOUD_E2E_AWS_RECIPE_STAGE and RADIUS_CLOUD_E2E_AWS_S3_CASE to run the journey.`
      );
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
      baselineSha: cloudRun.fixture.awsBaselineSha,
      otherBaselineShas: [cloudRun.fixture.baselineSha],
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
    testInfo.setTimeout(AWS_STAGE_TIMEOUTS_MS.preflight);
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
    testInfo.setTimeout(AWS_STAGE_TIMEOUTS_MS.createMainEnvironment);
    await createEnvironment(
      cloudCanvas,
      0,
      AWS_STAGE_TIMEOUTS_MS.createMainEnvironment - 3 * MINUTE_MS
    );
    await expectFootprint();
    await expectRegionScope(testInfo);
  });

  test("creates the second environment on the second cluster, and the deploy role is allowed both regions", async ({
    cloudCanvas
  }, testInfo) => {
    testInfo.setTimeout(AWS_STAGE_TIMEOUTS_MS.createSecondEnvironment);
    await createEnvironment(
      cloudCanvas,
      1,
      AWS_STAGE_TIMEOUTS_MS.createSecondEnvironment - 3 * MINUTE_MS
    );
    await expectFootprint();
    await expectRegionScope(testInfo);
  });

  test("deploys the app to the main environment, where its client reaches RDS and has its Pod Identity role", async ({
    cloudCanvas
  }, testInfo) => {
    testInfo.setTimeout(AWS_STAGE_TIMEOUTS_MS.deploy);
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
          timeoutMs: AWS_STAGE_TIMEOUTS_MS.deploy - 8 * MINUTE_MS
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

        const [scope] = (await rdsScopes(config.cleanup, awsPorts)).filter(
          (item) => item.region === main.region
        );
        databases = await readRecipeDatabases(
          awsPorts,
          scope,
          environment,
          DATABASES.map((item) => item.name)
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
        expect(await readAppSecrets(main)).toEqual(
          FIXTURE_AWS_SECRET_NAMES.map(
            (name) => `${FIXTURE_KUBERNETES_NAMESPACE}/${name}`
          )
        );

        const identity = await checkAwsPodIdentity(
          awsPorts,
          {
            accountId: cloud.accountId,
            repositoryId: cloud.repositoryId,
            environment,
            cluster: main,
            namespace: FIXTURE_KUBERNETES_NAMESPACE,
            containers: [CLIENT_CONTAINER]
          },
          "deployed"
        );
        expect(
          identity,
          describeProblems(
            "The app's Pod Identity role or association is wrong:",
            identity
          )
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
    testInfo.setTimeout(AWS_STAGE_TIMEOUTS_MS.connectionCheck);
    const { cloud, config } = requireRun();
    if (databases.length === 0)
      throw new Error("The deploy stage found no databases.");
    const check = await runConnectionCheck(awsPorts, {
      cluster: config.cleanup.clusters[0],
      namespace: FIXTURE_KUBERNETES_NAMESPACE,
      application: FIXTURE_APPLICATION_NAME,
      environment: cloud.environmentNames[0],
      image: PROBE_IMAGE,
      runId: cloud.uniqueId,
      services: databases.map((database, index) => ({
        ...DATABASES[index],
        host: database.host,
        port: database.port
      }))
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

  test("deletes the app, which removes both databases and leaves one final snapshot of each to delete", async ({
    cloudCanvas
  }, testInfo) => {
    testInfo.setTimeout(AWS_STAGE_TIMEOUTS_MS.deleteApplication);
    const { cloud, config } = requireRun();
    if (databases.length === 0)
      throw new Error("The deploy stage found no databases.");
    const instances = databases;
    const mainEnvironment = cloud.environmentNames[0];
    const main = config.cleanup.clusters[0];
    const canvas = await openCanvas(cloudCanvas, "aws-delete-app", "deploying");
    await withCanvas(canvas, async ({ target: page }) => {
      await canvas.goto("deploying");
      await deleteDeploymentThroughCanvas(page, {
        commands: ports.commands,
        repository: cloud.repository,
        application: FIXTURE_APPLICATION_NAME,
        environment: mainEnvironment,
        runs,
        buttonTimeoutMs: BUTTON_TIMEOUT_MS,
        timeoutMs: AWS_APP_DELETE_TIMEOUT_MS
      });
    });

    const [scope] = (await rdsScopes(config.cleanup, awsPorts)).filter(
      (item) => item.region === main.region
    );
    const left = await settle(
      async () =>
        rdsLabels(scope.region, await readRdsFootprint(awsPorts, scope))
          .filter(
            (item) =>
              item.environment === mainEnvironment.toLowerCase() &&
              !item.label.startsWith("RDS DB snapshot")
          )
          .map((item) => item.label),
      5 * MINUTE_MS
    );
    expect(
      left,
      describeProblems("The app delete left the recipe's RDS resources:", left)
    ).toEqual([]);

    // Each instance's snapshot is checked on its own, at the same time.
    const snapshots = await Promise.all(
      instances.map((instance) =>
        checkAndDeleteFinalSnapshot(awsPorts, {
          scope,
          instanceId: instance.id,
          tags: Object.fromEntries(
            APP_TAG_KEYS.map((key) => [key, instance.tags[key] ?? ""])
          )
        })
      )
    );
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
        containers: [CLIENT_CONTAINER]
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
      async () => (await readAppSecrets(main)).map((name) => `Secret ${name}`),
      2 * MINUTE_MS
    );
    expect(
      secrets,
      describeProblems("The app delete left Secrets on EKS:", secrets)
    ).toEqual([]);
  });

  test("deletes the second environment, and the main one still verifies and is allowed only its region", async ({
    cloudCanvas
  }, testInfo) => {
    testInfo.setTimeout(AWS_STAGE_TIMEOUTS_MS.deleteSecondEnvironment);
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
        operationTimeoutMs:
          AWS_STAGE_TIMEOUTS_MS.deleteSecondEnvironment - 4 * MINUTE_MS,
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
    testInfo.setTimeout(AWS_STAGE_TIMEOUTS_MS.deleteMainEnvironment);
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
        operationTimeoutMs:
          AWS_STAGE_TIMEOUTS_MS.deleteMainEnvironment - 4 * MINUTE_MS,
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
    testInfo.setTimeout(AWS_STAGE_TIMEOUTS_MS.leftovers);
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
        summary: () => Promise.resolve()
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
    testInfo.setTimeout(AWS_STAGE_TIMEOUTS_MS.tokenRefresh);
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
