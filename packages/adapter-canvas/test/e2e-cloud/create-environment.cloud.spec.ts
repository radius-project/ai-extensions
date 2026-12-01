// The cloud journey's environment lifecycle: creating an environment for real,
// then deleting it.
//
// Everything below runs against a real Azure subscription and a real GitHub
// repository. Nothing is faked, which is the point — the fake-CLI suite already
// proves the page's behaviour, and what it cannot prove is that the commands the
// product actually issues are accepted by Azure and GitHub.
//
// Two rules govern the file:
//
// 1. **It never runs unless it can prove something.** Without `RADIUS_CLOUD_E2E`
//    it skips by default. After explicit opt-in, missing fixture provisioning or
//    credentials fail preflight so a broken cloud job cannot pass without
//    executing assertions.
// 2. **It contains no policy logic.** Every decision — the skip gate, the expected
//    federated-credential subjects, which workflow publication path was taken,
//    whether the GitHub Environment names the right identity, whether a delete
//    actually succeeded — lives in `support/create-environment-journey.ts` or
//    `support/delete-environment-journey.ts` behind unit tests, because a rule
//    written here could only ever be checked by a nightly run against real
//    infrastructure. The spec only drives the real UI and gathers evidence.
//
// The stages are ordered and share one fixture, so the describe runs serially:
// create environment, deploy, prove a live environment cannot be deleted, delete
// the deployment, then delete the environment. A failure skips every dependent
// destructive stage rather than acting on state the run never proved exists.
//
// The delete stage proves the inverse of stage one, which is the only reason either
// means much: the same Environment the product created is the one it removes.
// Absence on its own would prove nothing — a product that never created the
// Environment would satisfy it just as readily — so the fixture refuses to make
// an absence assertion until this run has observed the artifact present.
//
// After the delete, four edge-case stages run (issue #1036). Three are creates
// the product must refuse before it changes anything: the Azure CLI is signed
// out (harness host only), the named app registration belongs to someone else,
// and the named app registration is an orphan of an earlier Radius setup. The
// last re-creates the deleted environment and proves the product reuses the
// app registration it made in stage one. The refusals run after the main
// journey, so a failed probe cannot skip it, and before the reuse stage, whose
// environment would otherwise own the namespace they ask for. The two app
// probes need applications an administrator seeds once; without them, each
// probe skips and says why.
//
// `RADIUS_CLOUD_E2E_CANVAS_HOST` selects where the canvas runs. The default,
// "harness", serves this checkout's canvas in headless Chromium and uses the
// fixture's committed model. "copilot-app" starts the GitHub Copilot desktop
// app on Windows and adds a first stage: the Radius agent replaces any
// `.radius/` model in the clean fixture, the spec publishes the new model to
// the default branch (cleanup resets it to the baseline), and the later stages
// drive the Radius canvas inside the app.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFileCredentialProvenanceStore } from "../../src/credential-provenance-store.js";
import { configureCredentialProvenanceStore } from "../../src/credential-provenance.js";
import {
  cloudCanvasHost,
  expect,
  test,
  type CloudCanvasSession
} from "./support/cloud-canvas-test.js";
import {
  createNodeCloudFixturePorts,
  expectSuccess,
  type CloudCommandPort,
  type CloudFixturePorts
} from "./support/cloud-command-port.js";
import {
  type AppRegistrationRecord,
  createCloudFixture,
  type CloudFixture,
  type RoleAssignmentRecord
} from "./support/cloud-fixture.js";
import { configureCloudRadiusRelease } from "./support/cloud-radius-release.js";
import {
  CREATE_OPERATION_TIMEOUT_MS,
  CREATE_TEST_TIMEOUT_MS,
  DELETE_REFUSAL_TEST_TIMEOUT_MS,
  DELETE_OPERATION_TIMEOUT_MS,
  DELETE_POSTCONDITION_TIMEOUT_MS,
  DELETE_TEST_TIMEOUT_MS,
  DEPLOYMENT_OPERATION_TIMEOUT_MS,
  DEPLOYMENT_TEST_TIMEOUT_MS,
  MODEL_GENERATION_TIMEOUT_MS,
  MODELING_TEST_TIMEOUT_MS,
  PRE_MUTATION_REFUSAL_OPERATION_TIMEOUT_MS,
  PRE_MUTATION_REFUSAL_TEST_TIMEOUT_MS,
  REUSE_TEST_TIMEOUT_MS
} from "./support/cloud-timeout-budget.js";
import {
  classifyModelReadiness,
  cloudModelingPrompt,
  describeModelReadiness,
  MODEL_COMMIT_MESSAGE,
  planModelPublication,
  type ModelFileTimes,
  type ModelReadiness
} from "./support/copilot-app-modeling.js";
import { assertCopilotAppRunner } from "./support/copilot-app-host.js";
import {
  prepareModelWorkspace,
  readModelSnapshot
} from "./support/copilot-app-workspace.js";
import {
  ensureFixtureProject,
  pageOf,
  readCurrentSessionStatus,
  readSessionInfo,
  sendSessionPrompt,
  startSessionFromNewPage,
  waitForIdleSession,
  type CanvasTarget
} from "./support/copilot-app-ui.js";
import { readPlaywrightGitHubAppTokenConfig } from "./support/github-app-token.js";
import {
  createGitHubTokenRefresh,
  prepareCloudRun,
  runGhSync
} from "./support/github-sign-in.js";
import {
  awaitRequestOrRefusal,
  classifyWorkflowPublication,
  describeWorkflowPublication,
  environmentVariablesApiPath,
  evaluateCreateEnvironmentGate,
  expectedFederatedCredentialSubjects,
  findEnvironmentIdentityProblems,
  type OperationHttpResponse,
  parseJsonPayload,
  readAzureAccount,
  readEnvironmentVariables,
  readOidcSubjectCustomization,
  readOperationHttpResponse,
  readOperationId,
  readOperationSnapshot,
  readRepositoryIdentity,
  readServicePrincipalObjectId,
  readWorkflowDirectory,
  runCleanupSteps,
  selectFallbackBranches,
  selectFallbackPullRequests,
  workflowFallbackBranchPrefix
} from "./support/create-environment-journey.js";
import {
  assertEnvironmentDeletionIdentityOutcome,
  DELETE_ENVIRONMENT_PATH,
  describeProblems,
  findDeleteEnvironmentSuccessProblems
} from "./support/delete-environment-journey.js";
import {
  deploymentNamespace,
  classifyDeploymentDeletion,
  classifyDeploymentPresence,
  createTolerantProbe,
  DELETE_DEPLOYMENT_WORKFLOW,
  DELETE_ENVIRONMENT_WORKFLOW,
  describeDeployFailure,
  describeProblems as describeDeploymentProblems,
  findDeleteEnvironmentRefusalProblems,
  findDeployedApplicationProblems,
  findSurvivingArtifactProblems,
  isDeploymentDeletionSettled,
  REQUIRED_LIFECYCLE_WORKFLOWS,
  readApplicationNames,
  readDeploymentRows,
  readDeployStatusSnapshot,
  readOptionalDispatchedWorkflowRunId,
  readWorkflowRunStatus,
  quiesceOwnedWorkflowRuns,
  acceptWorkflowCancellation,
  repositoryListingPath,
  requireDeploymentDeleted,
  requireWorkflowRunId,
  requireSingleApplication,
  type DeploymentDeletion
} from "./support/deploy-journey.js";
import {
  describeUnprovisionedFixtureRepository,
  FIXTURE_APPLICATION_NAME,
  FIXTURE_KUBERNETES_NAMESPACE,
  FIXTURE_RADIUS_ENVIRONMENT_NAMESPACE,
  fixtureProjectName,
  isFixtureRepositoryProvisioned,
  resolveFixtureClusterTarget,
  resolveFixtureLocation
} from "./support/fixture-repository.js";
import {
  callerObjectIdArgs,
  classifyGitHubEnvironmentProbe,
  evaluateSeededAppGate,
  findAppReuseProblems,
  findRefusalProblems,
  findSeededAppMutationProblems,
  findSeededAppPreconditionProblems,
  FOREIGN_APP_FAILURE_CODES,
  FOREIGN_APP_NAME_VARIABLE,
  ORPHAN_APP_FAILURE_CODES,
  ORPHAN_APP_NAME_VARIABLE,
  probeEnvironmentName,
  readCallerObjectId,
  readDirectoryObjectIds,
  readFederatedCredentials,
  readOperationFailureCode,
  readOrphanEnvironmentName,
  readSingleAppRegistration,
  SIGNED_OUT_FAILURE_CODES,
  type SeededAppSnapshot,
  withEnvironmentOverride
} from "./support/environment-edge-cases.js";
import {
  findNewWorkflowRunId,
  readWorkflowRunIds
} from "./support/workflow-run-discovery.js";
import { createWorkflowRunObserver } from "./support/workflow-run-observer.js";

const PROFILE_NAME = "cloud-e2e";
// The main create selects its profile by matching PROFILE_NAME, so these names
// must not contain it.
const SIGNED_OUT_PROFILE_NAME = "radius-signed-out-check";
const FOREIGN_APP_PROFILE_NAME = "radius-foreign-app-check";
const ORPHAN_APP_PROFILE_NAME = "radius-orphan-app-check";
const REUSE_PROFILE_NAME = "radius-reuse-check";
const foreignAppGate = evaluateSeededAppGate(
  FOREIGN_APP_NAME_VARIABLE,
  process.env[FOREIGN_APP_NAME_VARIABLE]
);
const orphanAppGate = evaluateSeededAppGate(
  ORPHAN_APP_NAME_VARIABLE,
  process.env[ORPHAN_APP_NAME_VARIABLE]
);
const WORKFLOW_DIRECTORY = ".github/workflows";
// Runs first: a local run against the developer's own fixture copy signs in
// here, before the token variables below are read.
const cloudRun = prepareCloudRun(runGhSync);
const subscriptionId = process.env.AZURE_SUBSCRIPTION_ID?.trim() ?? "";
const githubToken = process.env.GH_TOKEN?.trim() ?? "";
const githubPackagesToken = process.env.GH_PACKAGES_TOKEN?.trim() ?? "";
const githubPackagesUser = process.env.GH_PACKAGES_USER?.trim() ?? "";
const githubAppTokenConfig = readPlaywrightGitHubAppTokenConfig();

const DELETE_TIMEOUT_MS = 5 * 60 * 1000;
const WORKFLOW_QUIESCENCE_TIMEOUT_MS = 10 * 60 * 1000;
const WORKFLOW_DISCOVERY_TIMEOUT_MS = 2 * 60 * 1000;
const gate = evaluateCreateEnvironmentGate({
  cloudE2eFlag: process.env.RADIUS_CLOUD_E2E,
  preparationFailure: cloudRun.failure,
  githubSignIn: cloudRun.signIn,
  fixtureProvisioned: isFixtureRepositoryProvisioned(),
  unprovisionedReason: describeUnprovisionedFixtureRepository(),
  subscriptionId,
  githubToken,
  canvasHost: cloudCanvasHost,
  copilotGithubToken: process.env.COPILOT_GITHUB_TOKEN,
  copilotGithubUser: process.env.COPILOT_GITHUB_USER,
  githubAppClientId: githubAppTokenConfig?.clientId,
  githubAppPrivateKey: githubAppTokenConfig?.privateKey
});
const skipReason =
  !gate.enabled && gate.disposition === "skip" ? gate.reason : "";

const ports: CloudFixturePorts = createNodeCloudFixturePorts({
  packageToken: githubPackagesToken
});

async function runGh(
  commands: CloudCommandPort,
  args: readonly string[],
  context: string
): Promise<unknown> {
  return parseJsonPayload(
    expectSuccess(await commands.runGh(args), context).stdout,
    context
  );
}

async function runAz(
  commands: CloudCommandPort,
  args: readonly string[],
  context: string
): Promise<unknown> {
  return parseJsonPayload(
    expectSuccess(await commands.runAz(args), context).stdout,
    context
  );
}

async function waitForOwnedWorkflowRuns(
  commands: CloudCommandPort,
  repository: string,
  runIds: ReadonlySet<string>
): Promise<void> {
  const deadline = Date.now() + WORKFLOW_QUIESCENCE_TIMEOUT_MS;
  const status = async (runId: string) =>
    readWorkflowRunStatus(
      await runGh(
        commands,
        ["run", "view", runId, "--repo", repository, "--json", "status"],
        `gh run view ${runId}`
      )
    );

  await quiesceOwnedWorkflowRuns(runIds, {
    readStatus: status,
    cancel: async (runId) => {
      acceptWorkflowCancellation(
        await commands.runGh([
          "api",
          "--method",
          "POST",
          `repos/${repository}/actions/runs/${runId}/cancel`
        ]),
        `gh api cancel workflow run ${runId}`
      );
    },
    waitUntilCompleted: async (runId) => {
      await expect
        .poll(() => status(runId), {
          timeout: Math.max(1, deadline - Date.now()),
          intervals: [5_000]
        })
        .toBe("completed");
    }
  });
}

async function listWorkflowRunIds(
  commands: CloudCommandPort,
  repository: string,
  workflow: string
): Promise<ReadonlySet<string>> {
  return readWorkflowRunIds(
    await runGh(
      commands,
      [
        "run",
        "list",
        "--repo",
        repository,
        "--workflow",
        workflow,
        "--event",
        "workflow_dispatch",
        "--limit",
        "100",
        "--json",
        "databaseId"
      ],
      `gh run list ${workflow}`
    )
  );
}

async function discoverNewWorkflowRunId(
  commands: CloudCommandPort,
  repository: string,
  workflow: string,
  before: ReadonlySet<string>,
  readRunIds = () => listWorkflowRunIds(commands, repository, workflow)
): Promise<string> {
  let runId: string | undefined;
  await expect
    .poll(
      async () => {
        runId = findNewWorkflowRunId(before, await readRunIds());
        return runId;
      },
      {
        timeout: WORKFLOW_DISCOVERY_TIMEOUT_MS,
        intervals: [2_000]
      }
    )
    .not.toBeUndefined();
  if (!runId)
    throw new Error(
      `The ${workflow} dispatch did not produce a discoverable workflow run.`
    );
  return runId;
}

/**
 * Creates a credential profile the way a person would.
 *
 * Cloud mode deliberately leaves the credential store empty, so the profile the
 * wizard later selects has to come from the real form and a real
 * `/api/verify-azure-login` round trip against the signed-in Azure CLI. Seeding
 * it directly would skip the first thing a cloud run should catch: a product
 * change that stops the verification path working against a real tenant.
 */
async function createCredentialProfile(
  canvas: CloudCanvasSession,
  account: { tenantId: string; subscriptionId: string },
  profileName: string
): Promise<void> {
  const page = canvas.target;
  await canvas.goto("credentials");
  await page.getByRole("button", { name: "New Credential Profile" }).click();
  await page.getByLabel("Profile Name").fill(profileName);
  await page.getByLabel("Tenant ID").fill(account.tenantId);
  await page.getByLabel("Subscription ID").fill(account.subscriptionId);
  await page.getByRole("button", { name: "Verify Credentials" }).click();

  // The verified line is the product's own report that the real CLI answered.
  await expect(page.locator("#cred-verify-status")).toBeVisible({
    timeout: 120_000
  });
  const save = page.locator("#save-cred-btn:not([disabled])");
  await expect(save).toBeVisible({ timeout: 120_000 });
  await save.click();
  await expect(page.locator("#cred-landing")).toBeVisible();
}

/**
 * Fills the create-environment form the way a person would and submits it.
 *
 * The form is completed while Azure is reachable, because the resource group,
 * cluster, and namespace options come from the product's own discovery. The
 * returned `submit` clicks Create and answers with the raw HTTP response, so a
 * stage can change the CLI's environment around only that click.
 */
async function fillCreateEnvironmentForm(
  canvas: CloudCanvasSession,
  cloud: CloudFixture,
  options: { profileName: string; environmentName: string; appName?: string }
): Promise<() => Promise<OperationHttpResponse>> {
  return canvas.guardDiscovery(() =>
    fillDiscoveredEnvironmentForm(canvas, cloud, options)
  );
}

async function fillDiscoveredEnvironmentForm(
  canvas: CloudCanvasSession,
  cloud: CloudFixture,
  options: { profileName: string; environmentName: string; appName?: string }
): Promise<() => Promise<OperationHttpResponse>> {
  const page = canvas.target;
  await canvas.goto("environment");
  await page.locator("#new-env-btn").click();
  await expect(page.locator("#env-form")).toBeVisible();
  await page.locator("#env-profile-button").click();
  await page
    .locator("#env-profile-menu")
    .getByRole("option", { name: new RegExp(options.profileName) })
    .click();
  await page.locator("#env-step1-next").click();
  await expect(page.locator("#env-step-details")).toBeVisible();

  await page.getByLabel("Environment name").fill(options.environmentName);
  // Selecting by value rather than typing a custom name is deliberate: the
  // option only exists if the product's own `az group list` and `az aks
  // list` discovery found the group and cluster the fixture created.
  await page
    .getByLabel("Resource Group", { exact: true })
    .selectOption(cloud.resourceGroup);
  await page
    .getByLabel("Cluster", { exact: true })
    .selectOption(cloud.clusterName);
  await page
    .locator("#azure-namespace-select")
    .selectOption(FIXTURE_KUBERNETES_NAMESPACE);
  if (options.appName !== undefined)
    await page.locator("#az-app-name-input").fill(options.appName);

  const createEnvironment = page.locator("#deploy-btn:not([disabled])");
  await expect(createEnvironment).toHaveText("Create Environment");
  return async () => {
    const operationResponse = pageOf(page).waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/operations" &&
        response.request().method() === "POST"
    );
    // A form refusal (for example, a leaked environment that already owns
    // the namespace) sends no request. Fail on it at once rather than wait
    // for the whole test timeout.
    const formError = page.locator("#deploy-status.error");
    const refusal = formError
      .waitFor({ state: "visible", timeout: CREATE_TEST_TIMEOUT_MS })
      .then(() => formError.innerText());
    await createEnvironment.click();
    const response = await awaitRequestOrRefusal(
      operationResponse,
      refusal,
      "Create Environment"
    );
    return {
      ok: response.ok(),
      status: response.status(),
      statusText: response.statusText(),
      body: await response.text()
    };
  };
}

/**
 * The operation id from a create response, success or refusal.
 *
 * A refusal answers the POST with a 4xx status, but it still names the
 * operation it recorded, and that record is the evidence a probe reads.
 */
function readSubmittedOperationId(response: OperationHttpResponse): string {
  return readOperationId(
    parseJsonPayload(response.body, "the create operation response")
  );
}

/** Polls `/api/operations/:id` until it is terminal and returns that payload. */
async function waitForTerminalOperation(
  page: CanvasTarget,
  operationId: string,
  timeoutMs: number
): Promise<unknown> {
  const read = async (): Promise<unknown> =>
    readOperationHttpResponse(
      await page.evaluate(async (id) => {
        const response = await fetch(`/api/operations/${id}`);
        return {
          ok: response.ok,
          status: response.status,
          statusText: response.statusText,
          body: await response.text()
        };
      }, operationId)
    );
  await expect
    .poll(async () => readOperationSnapshot(await read()).terminal, {
      timeout: timeoutMs,
      intervals: [5_000]
    })
    .toBe(true);
  return read();
}

async function readGitHubEnvironmentPresence(
  commands: CloudCommandPort,
  repository: string,
  environmentName: string
): Promise<"present" | "absent"> {
  return classifyGitHubEnvironmentProbe(
    await commands.runGh([
      "api",
      `repos/${repository}/environments/${encodeURIComponent(environmentName)}`
    ]),
    environmentName
  );
}

async function readCallerObjectIdFor(
  commands: CloudCommandPort,
  account: ReturnType<typeof readAzureAccount>
): Promise<string> {
  return readCallerObjectId(
    expectSuccess(
      await commands.runAz(callerObjectIdArgs(account)),
      "az read the caller's object id"
    ).stdout
  );
}

/** Reads everything a refusal must leave unchanged on a seeded application. */
async function readSeededAppSnapshot(
  commands: CloudCommandPort,
  appName: string
): Promise<SeededAppSnapshot> {
  const app = readSingleAppRegistration(
    await runAz(
      commands,
      [
        "ad",
        "app",
        "list",
        "--filter",
        `displayName eq '${appName}'`,
        "-o",
        "json"
      ],
      `az ad app list ${appName}`
    ),
    appName
  );
  const ownersContext = `az ad app owner list ${appName}`;
  const credentialsContext = `az ad app federated-credential list ${appName}`;
  return {
    ...app,
    ownerIds: readDirectoryObjectIds(
      await runAz(
        commands,
        ["ad", "app", "owner", "list", "--id", app.objectId, "-o", "json"],
        ownersContext
      ),
      ownersContext
    ),
    federatedCredentials: readFederatedCredentials(
      await runAz(
        commands,
        [
          "ad",
          "app",
          "federated-credential",
          "list",
          "--id",
          app.objectId,
          "-o",
          "json"
        ],
        credentialsContext
      ),
      credentialsContext
    )
  };
}

async function readCanvasJson(
  target: CanvasTarget,
  requestPath: string
): Promise<unknown> {
  return target.evaluate(async (path) => {
    const response = await fetch(path);
    return (await response.json()) as unknown;
  }, requestPath);
}

async function readSignedInAccount(
  commands: CloudCommandPort
): Promise<ReturnType<typeof readAzureAccount>> {
  return readAzureAccount(
    await runAz(commands, ["account", "show", "-o", "json"], "az account show")
  );
}

/**
 * Submits a create the product must refuse, and proves it refused safely.
 *
 * The GitHub Environment is absent before and after: the refusal comes before
 * the product writes anything, so a probe that leaves one behind has found a
 * regression. `around` wraps only the submit and the wait, so a stage can
 * change the CLI's environment for exactly the product's own commands.
 */
async function assertCreateRefused(input: {
  canvas: CloudCanvasSession;
  cloud: CloudFixture;
  account: ReturnType<typeof readAzureAccount>;
  profileName: string;
  environmentName: string;
  appName?: string;
  expectedCodes: readonly string[];
  around?: (run: () => Promise<unknown>) => Promise<unknown>;
  onOperationStarted: () => void;
}): Promise<void> {
  const { canvas, cloud } = input;
  const presence = (): Promise<"present" | "absent"> =>
    readGitHubEnvironmentPresence(
      ports.commands,
      cloud.repository,
      input.environmentName
    );
  expect(
    await presence(),
    `GitHub Environment "${input.environmentName}" must not exist before the probe.`
  ).toBe("absent");

  await createCredentialProfile(canvas, input.account, input.profileName);
  const submit = await fillCreateEnvironmentForm(canvas, cloud, {
    profileName: input.profileName,
    environmentName: input.environmentName,
    appName: input.appName
  });
  const around = input.around ?? ((run) => run());
  await cloud.registerProbeEnvironmentCleanupTarget(input.environmentName);
  input.onOperationStarted();
  const payload = await around(async () => {
    const operationId = readSubmittedOperationId(await submit());
    return waitForTerminalOperation(
      canvas.target,
      operationId,
      PRE_MUTATION_REFUSAL_OPERATION_TIMEOUT_MS
    );
  });

  const finished = readOperationSnapshot(payload);
  const problems = findRefusalProblems({
    state: finished.state,
    failureCode: readOperationFailureCode(payload),
    expectedCodes: input.expectedCodes
  });
  expect(
    problems,
    describeProblems(
      problems,
      `The product did not refuse the create safely (${finished.error || "no error was reported"}):`
    )
  ).toEqual([]);
  expect(
    await presence(),
    `The refused create left GitHub Environment "${input.environmentName}" behind.`
  ).toBe("absent");
}

test.describe("Radius Canvas manages an environment's lifecycle against real cloud", () => {
  test.describe.configure({ mode: "serial" });
  test.skip(!gate.enabled && gate.disposition === "skip", skipReason);

  let fixture: CloudFixture | undefined;
  let productOperationStarted = false;
  let federatedSubjects: readonly string[] = [];
  let appRegistration: AppRegistrationRecord | undefined;
  let servicePrincipalId: string | undefined;
  let roleAssignments: readonly RoleAssignmentRecord[] = [];
  let createdVariables: ReadonlyMap<string, string> = new Map();
  let deployedApplication = "";
  let deployedNamespace = "";
  const ownedWorkflowRunIds = new Set<string>();
  let untrackedWorkflowDispatch = false;
  const workflowObserver = () => {
    if (!fixture) throw new Error("The cloud fixture was not created.");
    return createWorkflowRunObserver(fixture.repository, {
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
  };

  const refreshGitHubToken = createGitHubTokenRefresh(
    cloudRun.signIn,
    githubAppTokenConfig
  );

  test.beforeAll(async () => {
    if (cloudCanvasHost === "copilot-app")
      assertCopilotAppRunner(process.env, process.platform);
    if (!gate.enabled) throw new Error(gate.reason);
    if (!githubPackagesToken)
      throw new Error(
        "GH_PACKAGES_TOKEN is required for the cloud lifecycle journey."
      );
    if (!githubPackagesUser)
      throw new Error(
        "GH_PACKAGES_USER is required for the cloud lifecycle journey."
      );
    const clusterTarget = resolveFixtureClusterTarget(
      process.env.AIEXT_CLOUD_E2E_RESOURCE_GROUP,
      process.env.AIEXT_CLOUD_E2E_AKS_CLUSTER_NAME,
      process.env.CI === "true"
    );
    fixture = await createCloudFixture({
      subscriptionId,
      // CI publishes the region; locally it is absent and the fixture's own
      // default applies. Validated in the helper rather than here, so this file
      // keeps containing no logic a nightly run would be the first to check.
      location: resolveFixtureLocation(
        process.env.AIEXT_CLOUD_E2E_AZURE_LOCATION
      ),
      resourceGroup: clusterTarget?.resourceGroup,
      clusterName: clusterTarget?.clusterName,
      githubRunId: process.env.GITHUB_RUN_ID,
      repository: cloudRun.fixture.repository,
      baselineSha: cloudRun.fixture.baselineSha,
      otherBaselineShas: [cloudRun.fixture.awsBaselineSha],
      ports
    });
    fixture.registerNamespaceCleanupTarget(
      FIXTURE_RADIUS_ENVIRONMENT_NAMESPACE
    );
    // CanvasHarness loads the server directly rather than the extension
    // composition root. Install one durable store inside the disposable clone's
    // git directory so every serial harness sees the same ownership records
    // without touching the developer's user-global store.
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
    await refreshGitHubToken();
    // Turns every assertion below from an observation into a proof: none of the
    // artifacts asserted on existed before the product ran. Only a clean
    // repository has its default branch moved to this run's baseline.
    await fixture.prepareCleanSlate();
  });

  test.beforeEach(refreshGitHubToken);

  test.afterAll(async () => {
    const testInfo = test.info();
    const current = fixture;
    if (!current) return;
    const observer = workflowObserver();
    fixture = undefined;
    await refreshGitHubToken();
    if (untrackedWorkflowDispatch)
      throw new Error(
        "A lifecycle workflow was dispatched without a trustworthy run id; leaving fixture state and its lease intact."
      );
    const diagnosticSteps = [
      ...[...ownedWorkflowRunIds].map((runId) => ({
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
    ];
    try {
      await waitForOwnedWorkflowRuns(
        ports.commands,
        current.repository,
        ownedWorkflowRunIds
      );
    } catch (error) {
      await runCleanupSteps(diagnosticSteps, error);
      throw error;
    }
    await runCleanupSteps([
      ...diagnosticSteps,
      {
        label: "reclaim product-created artifacts",
        run: async () => {
          if (!productOperationStarted) return;
          // The final stage deletes the GitHub Environment and its per-environment
          // credentials. Reclamation then removes the intentionally retained shared
          // app registration and role assignment; after an interrupted run it also
          // removes any environment state the product did not reach.
          const reclaimed = await current.reclaimLeakedProductArtifacts();
          if (reclaimed.length > 0)
            console.info(
              `Cleaned up this run's product-created artifacts: ${reclaimed.join(", ")}.`
            );
        }
      },
      { label: "dispose cloud fixture", run: () => current.dispose() }
    ]);
  });

  // Runs only with the Copilot app host. The harness host uses the model that
  // the fixture already commits.
  if (cloudCanvasHost === "copilot-app")
    test("models the clean fixture through the Copilot app agent", async ({
      cloudCanvas
    }, testInfo) => {
      testInfo.setTimeout(MODELING_TEST_TIMEOUT_MS);
      if (cloudCanvas.host !== "copilot-app")
        throw new Error("The modeling stage needs the Copilot app host.");
      const cloud = fixture;
      if (!cloud) throw new Error("The cloud fixture was not created.");
      const { appPage } = cloudCanvas.app;

      const projectName = fixtureProjectName(cloud.repository);
      await ensureFixtureProject(appPage, cloud.repository, projectName);
      const sessionId = await startSessionFromNewPage(appPage, {
        projectName,
        prompt:
          "Reply Ready and stop. Do not read, change, commit, push, model, or deploy anything. The test will prepare this workspace first."
      });
      await waitForIdleSession(appPage);
      const session = await readSessionInfo(appPage);
      expect(session.sessionId).toBe(sessionId);
      expect(session.baseBranch).toBe(cloud.defaultBranch);
      const git = async (args: readonly string[]): Promise<string> =>
        expectSuccess(
          await ports.commands.runGit(args, session.path),
          `git ${args.join(" ")}`
        ).stdout;
      const startedAtMs = await prepareModelWorkspace(
        {
          workspacePath: session.path,
          profileDir: cloudCanvas.app.profileDir,
          repository: cloud.repository,
          baselineSha: cloud.baselineSha
        },
        git
      );
      await sendSessionPrompt(
        appPage,
        cloudModelingPrompt(FIXTURE_APPLICATION_NAME)
      );

      let previousTimes: ModelFileTimes | undefined;
      let readiness: ModelReadiness | undefined;
      await expect
        .poll(
          async () => {
            const snapshot = await readModelSnapshot(session.path);
            readiness = classifyModelReadiness({
              ...snapshot,
              baselineSha: cloud.baselineSha,
              startedAtMs,
              previousTimes,
              sessionStatus: await readCurrentSessionStatus(appPage)
            });
            previousTimes = snapshot.times;
            return readiness.ready;
          },
          {
            message: "The agent did not finish the Radius application model",
            timeout: MODEL_GENERATION_TIMEOUT_MS,
            intervals: [15_000]
          }
        )
        .toBe(true)
        .catch((error: unknown) => {
          throw new Error(
            `${readiness ? describeModelReadiness(readiness) : "The model was never read."} ${String(error)}`,
            { cause: error }
          );
        });
      await testInfo.attach("app.bicep", {
        path: path.join(session.path, ".radius", "app.bicep"),
        contentType: "text/plain"
      });

      const head = await git(["rev-parse", "HEAD"]);
      await git(["add", "-A", "--", ".radius"]);
      const staged = await ports.commands.runGit(
        ["diff", "--cached", "--quiet"],
        session.path
      );
      if (staged.code > 1)
        throw new Error(`git diff --cached failed: ${staged.stderr}`);
      const plan = planModelPublication({
        head,
        baselineSha: cloud.baselineSha,
        hasStagedChanges: staged.code === 1
      });
      if (plan.action === "commit-and-push") {
        await git([
          "-c",
          "user.name=radius-cloud-e2e",
          "-c",
          "user.email=radius-cloud-e2e@users.noreply.github.com",
          "commit",
          "--no-verify",
          "-m",
          MODEL_COMMIT_MESSAGE
        ]);
        // From here the default branch can differ from the baseline, so the
        // cleanup must reset it even when a later stage never starts.
        productOperationStarted = true;
        await git([
          "-c",
          "credential.helper=",
          "-c",
          "credential.helper=!gh auth git-credential",
          "push",
          "origin",
          `HEAD:refs/heads/${cloud.defaultBranch}`
        ]);
      }

      const target = await cloudCanvas.attach();
      const canvas = await cloudCanvas.open({
        title: "cloud-model-application",
        initialPage: "graph",
        repository: cloud.repository,
        branch: cloud.defaultBranch,
        workspacePath: session.path
      });
      await expect(
        canvas.target.locator(".react-flow__node").first()
      ).toBeVisible({ timeout: 120_000 });
      const applications = readApplicationNames(
        await readCanvasJson(
          target,
          repositoryListingPath("/api/list-applications", cloud.repository)
        )
      );
      expect(applications).toEqual([FIXTURE_APPLICATION_NAME]);
    });

  test("creates the Azure identity, the GitHub Environment, and the workflows", async ({
    cloudCanvas
  }, testInfo) => {
    testInfo.setTimeout(CREATE_TEST_TIMEOUT_MS);
    const cloud = fixture;
    if (!cloud) throw new Error("The cloud fixture was not created.");

    const account = readAzureAccount(
      await runAz(
        ports.commands,
        ["account", "show", "-o", "json"],
        "az account show"
      )
    );
    expect(account.subscriptionId).toBe(cloud.subscriptionId);

    const canvas = await cloudCanvas.open({
      title: "cloud-create-environment",
      initialPage: "credentials",
      repository: cloud.repository,
      branch: cloud.defaultBranch,
      workspacePath: cloud.workspacePath
    });
    const page = canvas.target;

    let primaryError: unknown;
    try {
      await createCredentialProfile(canvas, account, PROFILE_NAME);

      const submit = await fillCreateEnvironmentForm(canvas, cloud, {
        profileName: PROFILE_NAME,
        environmentName: cloud.environmentName
      });
      const operationId = readOperationId(
        readOperationHttpResponse(await submit())
      );
      expect(operationId).toMatch(/^op_/);
      productOperationStarted = true;

      const finished = readOperationSnapshot(
        await waitForTerminalOperation(
          page,
          operationId,
          CREATE_OPERATION_TIMEOUT_MS
        )
      );
      expect(
        finished.state,
        `The create-environment operation ended ${finished.state}: ${finished.error || "no error was reported."}`
      ).toBe("succeeded");

      const app = await cloud.assertAppRegistrationExists();
      appRegistration = app;

      const identity = readRepositoryIdentity(
        await runGh(
          ports.commands,
          ["api", `repos/${cloud.repository}`],
          `gh api repos/${cloud.repository}`
        )
      );
      const customization = readOidcSubjectCustomization(
        await runGh(
          ports.commands,
          ["api", `repos/${cloud.repository}/actions/oidc/customization/sub`],
          "gh api the repository's OIDC subject customization"
        )
      );
      const subjects = expectedFederatedCredentialSubjects({
        fullName: cloud.repository,
        ownerId: identity.ownerId,
        repoId: identity.repoId,
        environmentName: cloud.environmentName,
        customization
      });
      expect(
        subjects.supported,
        subjects.supported ? "" : subjects.reason
      ).toBe(true);
      if (subjects.supported)
        for (const subject of (federatedSubjects = subjects.required))
          await cloud.assertFederatedCredentialExists(subject);

      const principalId = readServicePrincipalObjectId(
        await runAz(
          ports.commands,
          ["ad", "sp", "show", "--id", app.appId, "-o", "json"],
          `az ad sp show --id ${app.appId}`
        )
      );
      servicePrincipalId = principalId;
      roleAssignments = await cloud.assertRoleAssignmentExists(principalId);

      await cloud.assertGitHubEnvironmentExists();
      await configureCloudRadiusRelease(
        ports.commands,
        cloud.repository,
        cloud.environmentName,
        process.env.RADIUS_CLOUD_E2E_RELEASE
      );
      const variables = readEnvironmentVariables(
        await runGh(
          ports.commands,
          [
            "api",
            "--paginate",
            "--slurp",
            environmentVariablesApiPath(cloud.repository, cloud.environmentName)
          ],
          "gh api the environment's variables"
        )
      );
      createdVariables = variables;
      expect(
        findEnvironmentIdentityProblems({
          variables,
          createdAppId: app.appId,
          bootstrapClientId: process.env.AZURE_CLIENT_ID,
          expected: {
            tenantId: account.tenantId,
            subscriptionId: cloud.subscriptionId,
            resourceGroup: cloud.resourceGroup,
            // The fixture creates its AKS cluster in that same resource group.
            clusterResourceGroup: cloud.resourceGroup,
            cluster: cloud.clusterName,
            namespace: FIXTURE_KUBERNETES_NAMESPACE
          }
        })
      ).toEqual([]);

      const publication = classifyWorkflowPublication({
        defaultBranchPaths: readWorkflowDirectory(
          await ports.commands.runGh([
            "api",
            `repos/${cloud.repository}/contents/${WORKFLOW_DIRECTORY}?ref=${cloud.defaultBranch}`
          ]),
          "gh api the default branch's workflow directory"
        ),
        fallbackBranches: selectFallbackBranches(
          await runGh(
            ports.commands,
            [
              "api",
              `repos/${cloud.repository}/git/matching-refs/heads/${workflowFallbackBranchPrefix(cloud.environmentName)}`
            ],
            "gh api this environment's workflow fallback branches"
          ),
          cloud.environmentName
        ),
        openPullRequests: selectFallbackPullRequests(
          await runGh(
            ports.commands,
            [
              "api",
              "--paginate",
              "--slurp",
              `repos/${cloud.repository}/pulls?state=open&per_page=100`
            ],
            "gh api the repository's open pull requests"
          ),
          cloud.environmentName
        ),
        requiredPaths: REQUIRED_LIFECYCLE_WORKFLOWS
      });
      expect(
        publication.outcome,
        describeWorkflowPublication(publication, {
          repository: cloud.repository,
          defaultBranch: cloud.defaultBranch
        })
      ).toBe("committed");
    } catch (error) {
      primaryError = error;
      throw error;
    } finally {
      await runCleanupSteps(
        [{ label: "clean up the Radius canvas", run: () => canvas.cleanup() }],
        primaryError
      );
    }
  });

  test("deploys the application through Canvas and proves it is running on AKS", async ({
    cloudCanvas
  }, testInfo) => {
    testInfo.setTimeout(DEPLOYMENT_TEST_TIMEOUT_MS);
    const cloud = fixture;
    if (!cloud) throw new Error("The cloud fixture was not created.");

    const canvas = await cloudCanvas.open({
      title: "cloud-deploy-application",
      initialPage: "deploying",
      repository: cloud.repository,
      branch: cloud.defaultBranch,
      workspacePath: cloud.workspacePath
    });
    const page = canvas.target;
    const observer = workflowObserver();
    const stageRunIds = new Set<string>();
    let primaryError: unknown;

    try {
      await canvas.goto("deploying");

      const applicationListingPath = repositoryListingPath(
        "/api/list-applications",
        cloud.repository
      );
      const applications = readApplicationNames(
        await page.evaluate(async (path) => {
          const response = await fetch(path);
          return (await response.json()) as unknown;
        }, applicationListingPath)
      );
      deployedApplication = requireSingleApplication(applications);
      deployedNamespace = deploymentNamespace(FIXTURE_KUBERNETES_NAMESPACE);
      cloud.registerApplicationCleanupTarget(
        deployedApplication,
        deployedNamespace
      );

      await page
        .locator("#deploy-app-select")
        .selectOption(deployedApplication);
      await page
        .locator("#deploy-env-select")
        .selectOption(cloud.environmentName);
      // The app session runs on its own worktree branch. Deploy the default
      // branch, which holds the published model.
      if (cloudCanvas.host === "copilot-app")
        await page
          .locator("#deploy-branch-select")
          .selectOption(cloud.defaultBranch);
      await expect(page.locator("#deploy-branch-select")).toHaveValue(
        cloud.defaultBranch
      );

      const deployResponse = pageOf(page).waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/api/deploy" &&
          response.request().method() === "POST"
      );
      const deployButton = page.locator("#deploy-now-btn:not([disabled])");
      await expect(deployButton).toHaveText("Deploy");
      untrackedWorkflowDispatch = true;
      observer.record("dispatch", { workflow: "deploy", action: "click" });
      await deployButton.click();
      const response = await deployResponse;
      observer.record("dispatch", {
        workflow: "deploy",
        status: response.status()
      });
      expect(response.ok()).toBe(true);

      const snapshot = async (): Promise<
        ReturnType<typeof readDeployStatusSnapshot>
      > =>
        readDeployStatusSnapshot(
          await page.evaluate(async () => {
            const response = await fetch("/api/deploy-status");
            return (await response.json()) as unknown;
          })
        );
      const trackedSnapshot = async (): Promise<
        ReturnType<typeof readDeployStatusSnapshot>
      > => {
        const current = await snapshot();
        if (current.runUrl) {
          try {
            const runId = requireWorkflowRunId(
              current.runUrl,
              cloud.repository
            );
            ownedWorkflowRunIds.add(runId);
            stageRunIds.add(runId);
            untrackedWorkflowDispatch = false;
          } catch (error) {
            untrackedWorkflowDispatch = true;
            throw error;
          }
        }
        return current;
      };

      await expect
        .poll(async () => (await trackedSnapshot()).terminal, {
          timeout: DEPLOYMENT_OPERATION_TIMEOUT_MS,
          intervals: [5_000]
        })
        .toBe(true);
      const finished = await trackedSnapshot();
      observer.record("operation", finished);
      try {
        ownedWorkflowRunIds.add(
          requireWorkflowRunId(finished.runUrl, cloud.repository)
        );
        untrackedWorkflowDispatch = false;
      } catch (error) {
        untrackedWorkflowDispatch = true;
        throw error;
      }
      expect(
        finished.succeeded,
        describeDeployFailure(finished, finished.logs)
      ).toBe(true);

      const workloads = await cloud.assertApplicationWorkloadsPresent(
        deployedApplication,
        deployedNamespace
      );
      const deploymentProblems = findDeployedApplicationProblems({
        application: deployedApplication,
        namespace: deployedNamespace,
        namespaceExists: await cloud.namespaceExists(deployedNamespace),
        workloads
      });
      expect(
        deploymentProblems,
        describeDeploymentProblems(
          "The workflow completed but the application was not running on AKS:",
          deploymentProblems
        )
      ).toEqual([]);

      const deploymentListingPath = repositoryListingPath(
        "/api/list-deployments",
        cloud.repository,
        true
      );
      // Read the same way stage three waits: a listing answered while GitHub
      // has not yet attached a status to the deploy's own deployment record is
      // a transient the canvas client absorbs, not a failed deploy.
      const deployPresence = createTolerantProbe(async () => {
        const rows = readDeploymentRows(
          await page.evaluate(async (path) => {
            const response = await fetch(path);
            return (await response.json()) as unknown;
          }, deploymentListingPath)
        );
        return classifyDeploymentPresence(
          rows,
          deployedApplication,
          cloud.environmentName
        ).present;
      });
      try {
        await expect
          .poll(deployPresence.read, {
            timeout: DEPLOYMENT_OPERATION_TIMEOUT_MS,
            intervals: [5_000]
          })
          .toBe(true);
      } catch (error) {
        throw deployPresence.explain(error);
      }
    } catch (error) {
      primaryError = error;
      observer.record("failure", { message: String(error) });
      throw error;
    } finally {
      await runCleanupSteps(
        [
          ...[...stageRunIds].map((runId) => ({
            label: `read deployment workflow timing for ${runId}`,
            run: () => observer.readRunTiming(runId)
          })),
          {
            label: "attach deployment workflow observations",
            run: () =>
              testInfo.attach("deploy-workflow-observations.json", {
                body: observer.serialize(),
                contentType: "application/json"
              })
          },
          { label: "clean up the Radius canvas", run: () => canvas.cleanup() }
        ],
        primaryError
      );
    }
  });

  test("refuses to delete the environment while the deployment is live", async ({
    cloudCanvas
  }, testInfo) => {
    testInfo.setTimeout(DELETE_REFUSAL_TEST_TIMEOUT_MS);
    const cloud = fixture;
    if (!cloud) throw new Error("The cloud fixture was not created.");

    const canvas = await cloudCanvas.open({
      title: "cloud-refuse-live-environment-delete",
      initialPage: "environment",
      repository: cloud.repository,
      branch: cloud.defaultBranch,
      workspacePath: cloud.workspacePath
    });
    const page = canvas.target;
    let primaryError: unknown;

    try {
      await canvas.goto("environment");

      const deleteButton = page.locator(
        `.js-delete-env[data-env="${cloud.environmentName}"]`
      );
      await expect(deleteButton).toBeVisible({ timeout: DELETE_TIMEOUT_MS });
      await deleteButton.click();
      const deleteResponse = pageOf(page).waitForResponse(
        (response) =>
          new URL(response.url()).pathname === DELETE_ENVIRONMENT_PATH &&
          response.request().method() === "POST"
      );
      await page.locator("#env-confirm-ok").click();
      const response = await deleteResponse;
      await cloud.assertGitHubEnvironmentExists();
      const problems = findDeleteEnvironmentRefusalProblems({
        status: response.status(),
        payload: (await response.json()) as unknown,
        application: deployedApplication,
        environmentName: cloud.environmentName,
        environmentExists: true
      });
      expect(
        problems,
        describeDeploymentProblems(
          "The product did not safely refuse the live environment delete:",
          problems
        )
      ).toEqual([]);
      await cloud.assertApplicationWorkloadsPresent(
        deployedApplication,
        deployedNamespace
      );
    } catch (error) {
      primaryError = error;
      throw error;
    } finally {
      await runCleanupSteps(
        [{ label: "clean up the Radius canvas", run: () => canvas.cleanup() }],
        primaryError
      );
    }
  });

  test("deletes the deployment while preserving its environment and identity", async ({
    cloudCanvas
  }, testInfo) => {
    testInfo.setTimeout(DEPLOYMENT_TEST_TIMEOUT_MS);
    const cloud = fixture;
    const appBefore = appRegistration;
    if (!cloud) throw new Error("The cloud fixture was not created.");
    if (!appBefore)
      throw new Error("The product-created application was not observed.");

    const canvas = await cloudCanvas.open({
      title: "cloud-delete-deployment",
      initialPage: "deploying",
      repository: cloud.repository,
      branch: cloud.defaultBranch,
      workspacePath: cloud.workspacePath
    });
    const page = canvas.target;
    let primaryError: unknown;

    try {
      await canvas.goto("deploying");

      const deleteButton = page.locator(
        `.js-del-dep[data-app="${deployedApplication}"][data-env="${cloud.environmentName}"]`
      );
      await expect(deleteButton).toBeVisible({ timeout: DELETE_TIMEOUT_MS });
      await deleteButton.click();
      await page
        .getByRole("button", { name: "I want to delete this deployment" })
        .click();
      await page
        .getByRole("button", { name: /have read and understand/i })
        .click();
      await page
        .locator("#del-confirm-input")
        .fill(`${deployedApplication}/${cloud.environmentName}`);
      const runsBefore = await listWorkflowRunIds(
        ports.commands,
        cloud.repository,
        DELETE_DEPLOYMENT_WORKFLOW
      );

      const deleteResponse = pageOf(page).waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/api/delete-deployment" &&
          response.request().method() === "POST"
      );
      untrackedWorkflowDispatch = true;
      await page.locator("#del-confirm-btn").click();
      const response = await deleteResponse;
      const payload = (await response.json()) as unknown;
      expect(response.ok()).toBe(true);
      try {
        const reportedRunId = readOptionalDispatchedWorkflowRunId(
          payload,
          cloud.repository
        );
        ownedWorkflowRunIds.add(
          reportedRunId ??
            (await discoverNewWorkflowRunId(
              ports.commands,
              cloud.repository,
              DELETE_DEPLOYMENT_WORKFLOW,
              runsBefore
            ))
        );
        untrackedWorkflowDispatch = false;
      } catch (error) {
        untrackedWorkflowDispatch = true;
        throw error;
      }

      // A `delete-failed` row never disappears, so the wait settles on it
      // instead of running out the clock, and the failure names the run.
      let deletion: DeploymentDeletion | undefined;
      const deletionProgress = createTolerantProbe(async () => {
        const rows = readDeploymentRows(
          await page.evaluate(
            async (path) => {
              const response = await fetch(path);
              return (await response.json()) as unknown;
            },
            repositoryListingPath(
              "/api/list-deployments",
              cloud.repository,
              true
            )
          )
        );
        deletion = classifyDeploymentDeletion(
          classifyDeploymentPresence(
            rows,
            deployedApplication,
            cloud.environmentName
          )
        );
        return isDeploymentDeletionSettled(deletion);
      });
      try {
        await expect
          .poll(deletionProgress.read, {
            timeout: DEPLOYMENT_OPERATION_TIMEOUT_MS,
            intervals: [5_000]
          })
          .toBe(true);
      } catch (error) {
        throw deletionProgress.explain(error);
      }
      requireDeploymentDeleted(
        deletion,
        deployedApplication,
        cloud.environmentName
      );

      await cloud.assertApplicationWorkloadsAbsent(
        deployedApplication,
        deployedNamespace
      );
      cloud.recordApplicationDeletionSucceeded(
        deployedApplication,
        deployedNamespace
      );
      await cloud.assertGitHubEnvironmentExists();
      for (const subject of federatedSubjects)
        await cloud.assertFederatedCredentialExists(subject);
      if (!servicePrincipalId)
        throw new Error(
          "The product-created service principal was not observed."
        );
      await cloud.assertRoleAssignmentsExist(roleAssignments);
      const principalAfter = readServicePrincipalObjectId(
        await runAz(
          ports.commands,
          ["ad", "sp", "show", "--id", appBefore.appId, "-o", "json"],
          `az ad sp show --id ${appBefore.appId} after deployment deletion`
        )
      );
      expect(principalAfter).toBe(servicePrincipalId);
      const appAfter = await cloud.assertAppRegistrationExists();
      const variables = readEnvironmentVariables(
        await runGh(
          ports.commands,
          [
            "api",
            "--paginate",
            "--slurp",
            environmentVariablesApiPath(cloud.repository, cloud.environmentName)
          ],
          "gh api the surviving environment's variables"
        )
      );
      const remainingWorkloads = await cloud.readApplicationWorkloads(
        deployedApplication,
        deployedNamespace
      );
      const survivalProblems = findSurvivingArtifactProblems({
        environmentName: cloud.environmentName,
        environmentExists: true,
        expectedVariables: createdVariables,
        variables,
        appIdBefore: appBefore.appId,
        appIdAfter: appAfter.appId,
        federatedSubjects,
        expectedFederatedSubjects: federatedSubjects,
        remainingWorkloads
      });
      expect(
        survivalProblems,
        describeDeploymentProblems(
          "Deleting the deployment damaged state owned by the environment:",
          survivalProblems
        )
      ).toEqual([]);
      await canvas.reload();
      await expect(deleteButton).toHaveCount(0);
    } catch (error) {
      primaryError = error;
      throw error;
    } finally {
      await runCleanupSteps(
        [{ label: "clean up the Radius canvas", run: () => canvas.cleanup() }],
        primaryError
      );
    }
  });

  test("deletes the GitHub Environment it created", async ({
    cloudCanvas
  }, testInfo) => {
    testInfo.setTimeout(DELETE_TEST_TIMEOUT_MS);
    const cloud = fixture;
    const appBefore = appRegistration;
    const principalId = servicePrincipalId;
    if (!cloud) throw new Error("The cloud fixture was not created.");
    if (!appBefore)
      throw new Error("The product-created application was not observed.");
    if (!principalId)
      throw new Error(
        "The product-created service principal was not observed."
      );

    const canvas = await cloudCanvas.open({
      title: "cloud-delete-environment",
      initialPage: "environment",
      repository: cloud.repository,
      branch: cloud.defaultBranch,
      workspacePath: cloud.workspacePath
    });
    const page = canvas.target;
    const observer = workflowObserver();
    const stageRunIds = new Set<string>();

    let primaryError: unknown;
    try {
      await canvas.goto("environment");

      // The row has to come from the product's own `/api/list-environments`.
      // Posting the delete directly would prove the route works while leaving
      // an environment the page cannot even see undeleted.
      const deleteButton = page.locator(
        `.js-delete-env[data-env="${cloud.environmentName}"]`
      );
      await expect(deleteButton).toBeVisible({
        timeout: DELETE_POSTCONDITION_TIMEOUT_MS
      });
      await deleteButton.click();

      await expect(page.locator("#env-confirm-title")).toHaveText(
        "Delete environment?"
      );
      await expect(page.locator("#env-confirm-message")).toContainText(
        cloud.environmentName
      );

      const deleteResponse = pageOf(page).waitForResponse(
        (response) =>
          new URL(response.url()).pathname === DELETE_ENVIRONMENT_PATH &&
          response.request().method() === "POST"
      );
      const runsBefore = await observer.listRunIds(DELETE_ENVIRONMENT_WORKFLOW);
      untrackedWorkflowDispatch = true;
      observer.record("dispatch", {
        workflow: DELETE_ENVIRONMENT_WORKFLOW,
        action: "confirm",
        runIdsBefore: [...runsBefore]
      });
      await page.locator("#env-confirm-ok").click();
      const response = await deleteResponse;
      const payload = (await response.json()) as unknown;
      const problems = findDeleteEnvironmentSuccessProblems({
        status: response.status(),
        payload,
        environmentName: cloud.environmentName
      });
      expect(
        problems,
        describeProblems(
          problems,
          "The product refused to delete a free environment:"
        )
      ).toEqual([]);

      const operationId = readOperationId(payload);
      observer.record("dispatch", { operationId, status: response.status() });
      const snapshot = async (): Promise<
        ReturnType<typeof readOperationSnapshot>
      > =>
        readOperationSnapshot(
          readOperationHttpResponse(
            await page.evaluate(async (id) => {
              const operationResponse = await fetch(`/api/operations/${id}`);
              return {
                ok: operationResponse.ok,
                status: operationResponse.status,
                statusText: operationResponse.statusText,
                body: await operationResponse.text()
              };
            }, operationId)
          )
        );

      await expect
        .poll(async () => (await snapshot()).terminal, {
          timeout: DELETE_OPERATION_TIMEOUT_MS,
          intervals: [5_000]
        })
        .toBe(true);
      const finished = await snapshot();
      observer.record("operation", finished);
      try {
        const runId = await discoverNewWorkflowRunId(
          ports.commands,
          cloud.repository,
          DELETE_ENVIRONMENT_WORKFLOW,
          runsBefore,
          () => observer.listRunIds(DELETE_ENVIRONMENT_WORKFLOW)
        );
        ownedWorkflowRunIds.add(runId);
        stageRunIds.add(runId);
        untrackedWorkflowDispatch = false;
      } catch (error) {
        untrackedWorkflowDispatch = true;
        throw error;
      }
      expect(
        finished.state,
        `The delete-environment operation ended ${finished.state}: ${finished.error || "no error was reported."}`
      ).toBe("succeeded");

      // The browser must also observe the terminal operation and complete the
      // user-visible lifecycle rather than merely accepting the request.
      await expect(page.locator("#env-confirm-title")).toHaveText(
        "Environment deleted",
        { timeout: DELETE_POSTCONDITION_TIMEOUT_MS }
      );
      await expect(page.locator("#env-confirm-message")).toContainText(
        `The environment "${cloud.environmentName}" was deleted.`
      );
      const environmentTable = page.locator("#env-table-body");
      await expect(environmentTable).not.toContainText(
        "Loading environments…",
        { timeout: DELETE_POSTCONDITION_TIMEOUT_MS }
      );
      await expect(environmentTable).not.toContainText(
        "Could not load environments."
      );
      await expect(deleteButton).toHaveCount(0, {
        timeout: DELETE_POSTCONDITION_TIMEOUT_MS
      });

      // The proof. GitHub is asked directly, and the fixture refuses to answer
      // unless stage one observed this same Environment present first.
      await cloud.assertGitHubEnvironmentAbsent();
      await assertEnvironmentDeletionIdentityOutcome({
        assertions: cloud,
        assertServicePrincipalExists: async () => {
          const retainedServicePrincipalId = readServicePrincipalObjectId(
            await runAz(
              ports.commands,
              ["ad", "sp", "show", "--id", appBefore.appId, "-o", "json"],
              `az ad sp show --id ${appBefore.appId}`
            )
          );
          expect(retainedServicePrincipalId).toBe(principalId);
        },
        expectedAppRegistration: appBefore,
        expectedRoleAssignments: roleAssignments,
        federatedSubjects
      });
    } catch (error) {
      primaryError = error;
      observer.record("failure", { message: String(error) });
      throw error;
    } finally {
      await runCleanupSteps(
        [
          ...[...stageRunIds].map((runId) => ({
            label: `read environment-delete workflow timing for ${runId}`,
            run: () => observer.readRunTiming(runId)
          })),
          {
            label: "attach environment-delete workflow observations",
            run: () =>
              testInfo.attach("delete-environment-workflow-observations.json", {
                body: observer.serialize(),
                contentType: "application/json"
              })
          },
          { label: "clean up the Radius canvas", run: () => canvas.cleanup() }
        ],
        primaryError
      );
    }
  });

  test("refuses to create an environment while the Azure CLI is signed out", async ({
    cloudCanvas
  }, testInfo) => {
    test.skip(
      cloudCanvasHost !== "harness",
      "Only the harness host runs the product's Azure CLI in this process, so only it can sign the CLI out for one create."
    );
    testInfo.setTimeout(PRE_MUTATION_REFUSAL_TEST_TIMEOUT_MS);
    const cloud = fixture;
    if (!cloud) throw new Error("The cloud fixture was not created.");
    const account = await readSignedInAccount(ports.commands);

    const canvas = await cloudCanvas.open({
      title: "cloud-signed-out-refusal",
      initialPage: "credentials",
      repository: cloud.repository,
      branch: cloud.defaultBranch,
      workspacePath: cloud.workspacePath
    });
    // An empty configuration directory is a CLI with no sign-in. The profile
    // and the form are completed first, while the CLI is still signed in.
    const signedOutConfig = await mkdtemp(
      path.join(tmpdir(), "radius-cloud-e2e-signed-out-")
    );

    let primaryError: unknown;
    try {
      await assertCreateRefused({
        canvas,
        cloud,
        account,
        profileName: SIGNED_OUT_PROFILE_NAME,
        environmentName: probeEnvironmentName(
          cloud.environmentName,
          "signed-out"
        ),
        expectedCodes: SIGNED_OUT_FAILURE_CODES,
        around: (run) =>
          withEnvironmentOverride("AZURE_CONFIG_DIR", signedOutConfig, run),
        onOperationStarted: () => {
          productOperationStarted = true;
        }
      });
    } catch (error) {
      primaryError = error;
      throw error;
    } finally {
      await runCleanupSteps(
        [
          { label: "clean up the Radius canvas", run: () => canvas.cleanup() },
          {
            label: "remove the signed-out Azure CLI directory",
            run: () => rm(signedOutConfig, { recursive: true, force: true })
          }
        ],
        primaryError
      );
    }
  });

  const seededAppProbes = [
    {
      kind: "foreign" as const,
      gate: foreignAppGate,
      title:
        "refuses to reuse an app registration that the CI identity does not own",
      canvasTitle: "cloud-foreign-app-refusal",
      profileName: FOREIGN_APP_PROFILE_NAME,
      expectedCodes: FOREIGN_APP_FAILURE_CODES
    },
    {
      kind: "orphan" as const,
      gate: orphanAppGate,
      title:
        "refuses to reclaim an orphaned Radius app registration that the CI identity does not own",
      canvasTitle: "cloud-orphan-app-refusal",
      profileName: ORPHAN_APP_PROFILE_NAME,
      expectedCodes: ORPHAN_APP_FAILURE_CODES
    }
  ];
  for (const probe of seededAppProbes)
    test(probe.title, async ({ cloudCanvas }, testInfo) => {
      test.skip(
        !probe.gate.enabled,
        probe.gate.enabled ? "" : probe.gate.reason
      );
      if (!probe.gate.enabled) return;
      testInfo.setTimeout(PRE_MUTATION_REFUSAL_TEST_TIMEOUT_MS);
      const cloud = fixture;
      if (!cloud) throw new Error("The cloud fixture was not created.");
      const { appName } = probe.gate;
      const account = await readSignedInAccount(ports.commands);

      // The seed must be able to prove this guard: owned by someone else, and
      // tagged (or not) so the product takes the path under test.
      const before = await readSeededAppSnapshot(ports.commands, appName);
      const preconditions = findSeededAppPreconditionProblems({
        kind: probe.kind,
        snapshot: before,
        callerObjectId: await readCallerObjectIdFor(ports.commands, account),
        repository: cloud.repository
      });
      expect(
        preconditions,
        describeProblems(
          preconditions,
          `The seeded ${probe.kind} application "${appName}" cannot prove this guard. See docs/eng/CLOUD_E2E_RUNBOOK.md:`
        )
      ).toEqual([]);
      // The product reports an orphan only for the environment its tag names.
      const environmentName =
        probe.kind === "orphan" ?
          readOrphanEnvironmentName(before.tags)
        : probeEnvironmentName(cloud.environmentName, "foreign-app");

      const canvas = await cloudCanvas.open({
        title: probe.canvasTitle,
        initialPage: "credentials",
        repository: cloud.repository,
        branch: cloud.defaultBranch,
        workspacePath: cloud.workspacePath
      });
      let primaryError: unknown;
      try {
        await assertCreateRefused({
          canvas,
          cloud,
          account,
          profileName: probe.profileName,
          environmentName,
          appName,
          expectedCodes: probe.expectedCodes,
          onOperationStarted: () => {
            productOperationStarted = true;
          }
        });
        const mutations = findSeededAppMutationProblems(
          before,
          await readSeededAppSnapshot(ports.commands, appName)
        );
        expect(
          mutations,
          describeProblems(
            mutations,
            `The product changed the seeded ${probe.kind} application "${appName}" while refusing it:`
          )
        ).toEqual([]);
      } catch (error) {
        primaryError = error;
        throw error;
      } finally {
        await runCleanupSteps(
          [
            {
              label: "clean up the Radius canvas",
              run: () => canvas.cleanup()
            }
          ],
          primaryError
        );
      }
    });

  test("re-creates the deleted environment and reuses its app registration", async ({
    cloudCanvas
  }, testInfo) => {
    testInfo.setTimeout(REUSE_TEST_TIMEOUT_MS);
    const cloud = fixture;
    const created = appRegistration;
    if (!cloud) throw new Error("The cloud fixture was not created.");
    if (!created)
      throw new Error("The product-created application was not observed.");
    const account = await readSignedInAccount(ports.commands);

    const canvas = await cloudCanvas.open({
      title: "cloud-reuse-app-registration",
      initialPage: "credentials",
      repository: cloud.repository,
      branch: cloud.defaultBranch,
      workspacePath: cloud.workspacePath
    });
    const page = canvas.target;

    let primaryError: unknown;
    try {
      await createCredentialProfile(canvas, account, REUSE_PROFILE_NAME);
      const submit = await fillCreateEnvironmentForm(canvas, cloud, {
        profileName: REUSE_PROFILE_NAME,
        environmentName: cloud.environmentName
      });
      const operationId = readOperationId(
        readOperationHttpResponse(await submit())
      );
      productOperationStarted = true;
      const finished = readOperationSnapshot(
        await waitForTerminalOperation(
          page,
          operationId,
          CREATE_OPERATION_TIMEOUT_MS
        )
      );
      expect(
        finished.state,
        `The second create-environment operation ended ${finished.state}: ${finished.error || "no error was reported."}`
      ).toBe("succeeded");

      // The fixture fails when more than one application has the product's
      // name, so one match that is the first create's is the reuse proof.
      const reused = await cloud.assertAppRegistrationExists();
      const reuseProblems = findAppReuseProblems(created, reused);
      expect(
        reuseProblems,
        describeProblems(
          reuseProblems,
          "The product did not reuse its app registration:"
        )
      ).toEqual([]);
      // The delete removed this environment's federated credentials, so the
      // second create must have added them back to the same application.
      for (const subject of federatedSubjects)
        await cloud.assertFederatedCredentialExists(subject);

      await cloud.assertGitHubEnvironmentExists();
      await configureCloudRadiusRelease(
        ports.commands,
        cloud.repository,
        cloud.environmentName,
        process.env.RADIUS_CLOUD_E2E_RELEASE
      );
      const variables = readEnvironmentVariables(
        await runGh(
          ports.commands,
          [
            "api",
            "--paginate",
            "--slurp",
            environmentVariablesApiPath(cloud.repository, cloud.environmentName)
          ],
          "gh api the re-created environment's variables"
        )
      );
      expect(
        findEnvironmentIdentityProblems({
          variables,
          createdAppId: created.appId,
          bootstrapClientId: process.env.AZURE_CLIENT_ID,
          expected: {
            tenantId: account.tenantId,
            subscriptionId: cloud.subscriptionId,
            resourceGroup: cloud.resourceGroup,
            clusterResourceGroup: cloud.resourceGroup,
            cluster: cloud.clusterName,
            namespace: FIXTURE_KUBERNETES_NAMESPACE
          }
        })
      ).toEqual([]);
    } catch (error) {
      primaryError = error;
      throw error;
    } finally {
      await runCleanupSteps(
        [{ label: "clean up the Radius canvas", run: () => canvas.cleanup() }],
        primaryError
      );
    }
  });
});
