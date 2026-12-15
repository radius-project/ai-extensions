const MINUTE_MS = 60_000;

// The fixture's GitHub App installation token expires after one hour. A fresh
// token is minted before every serial stage and teardown, so each individual
// ceiling must fit inside that lifetime; the whole suite no longer has to.
export const CLOUD_INSTALLATION_TOKEN_LIFETIME_MS = 60 * MINUTE_MS;
export const CLOUD_MINIMUM_REFRESHED_TOKEN_LIFETIME_MS = 59 * MINUTE_MS;
export const CLOUD_HOOK_TEARDOWN_HEADROOM_MS = 25 * MINUTE_MS;

// Each stage's limit is about twice its longest time in eight passing
// nightly runs (Dec 4 to 10, 2026): create 3.5 minutes, deploy 14.3, the
// live-delete refusal under a minute, the deployment delete 9.0, the
// environment delete 6.1, each refused create under a minute, and the
// re-create 3.2. The deploy and the deployment delete get about 1.4 times
// theirs, so the whole suite fits the Azure share of the job, which also
// runs the AWS suite with its recipe stage. The nightly runs of Dec 11 to 14
// took 31.7 to 34.0 minutes in all.
export const CREATE_OPERATION_TIMEOUT_MS = 5 * MINUTE_MS;
export const CREATE_TEST_TIMEOUT_MS =
  CREATE_OPERATION_TIMEOUT_MS + 3 * MINUTE_MS;

// Also bounds the fixture's cleanup of a leftover app delete, so it stays
// above the longest deployment delete.
export const DELETE_OPERATION_TIMEOUT_MS = 12 * MINUTE_MS;
export const DELETE_POSTCONDITION_TIMEOUT_MS = 2 * MINUTE_MS;
// The environment row may take one window to appear before deletion and one
// window to disappear afterward; neither is concurrent with the operation poll.
export const DELETE_TEST_TIMEOUT_MS =
  DELETE_OPERATION_TIMEOUT_MS +
  2 * DELETE_POSTCONDITION_TIMEOUT_MS +
  2 * MINUTE_MS;

// The deploy poll took 14.1 minutes at most; the checks after it, 0.3.
export const DEPLOYMENT_OPERATION_TIMEOUT_MS = 21 * MINUTE_MS;
export const DEPLOYMENT_TEST_TIMEOUT_MS =
  DEPLOYMENT_OPERATION_TIMEOUT_MS + 2 * MINUTE_MS;
export const DEPLOYMENT_DELETE_OPERATION_TIMEOUT_MS = 13 * MINUTE_MS;
export const DEPLOYMENT_DELETE_TEST_TIMEOUT_MS =
  DEPLOYMENT_DELETE_OPERATION_TIMEOUT_MS + 3 * MINUTE_MS;
export const DELETE_REFUSAL_TEST_TIMEOUT_MS = 3 * MINUTE_MS;

// A create that the product must refuse before it changes anything: signed out
// of Azure, a foreign application, or an orphaned Radius application. Each
// stage runs one short operation, so one ceiling covers all three.
export const PRE_MUTATION_REFUSAL_OPERATION_TIMEOUT_MS = 2 * MINUTE_MS;
export const PRE_MUTATION_REFUSAL_TEST_TIMEOUT_MS =
  PRE_MUTATION_REFUSAL_OPERATION_TIMEOUT_MS + MINUTE_MS;
export const PRE_MUTATION_REFUSAL_TEST_COUNT = 3;
// Re-creating the deleted environment runs the full create again.
export const REUSE_TEST_TIMEOUT_MS = CREATE_TEST_TIMEOUT_MS;

/** The harness host's serial stages, in the order they run. */
export const SERIAL_STAGE_TIMEOUTS_MS = {
  create: CREATE_TEST_TIMEOUT_MS,
  deploy: DEPLOYMENT_TEST_TIMEOUT_MS,
  refuseLiveDelete: DELETE_REFUSAL_TEST_TIMEOUT_MS,
  deleteDeployment: DEPLOYMENT_DELETE_TEST_TIMEOUT_MS,
  deleteEnvironment: DELETE_TEST_TIMEOUT_MS,
  refusedCreates:
    PRE_MUTATION_REFUSAL_TEST_COUNT * PRE_MUTATION_REFUSAL_TEST_TIMEOUT_MS,
  reuse: REUSE_TEST_TIMEOUT_MS
} as const;

export const SERIAL_TEST_TIMEOUT_BUDGET_MS = Object.values(
  SERIAL_STAGE_TIMEOUTS_MS
).reduce((total, limit) => total + limit, 0);
export const CLOUD_SUITE_TIMEOUT_MS =
  SERIAL_TEST_TIMEOUT_BUDGET_MS + CLOUD_HOOK_TEARDOWN_HEADROOM_MS;

// The opt-in Copilot app host adds two stages before the harness stages: the
// worker fixture that installs the extension and starts the app, and the test
// that asks the Radius agent to model the clean fixture.
export const COPILOT_APP_SETUP_TIMEOUT_MS = 15 * MINUTE_MS;
export const MODEL_GENERATION_TIMEOUT_MS = 30 * MINUTE_MS;
export const MODELING_TEST_TIMEOUT_MS =
  MODEL_GENERATION_TIMEOUT_MS + 10 * MINUTE_MS;
export const COPILOT_APP_SERIAL_TEST_TIMEOUT_BUDGET_MS =
  COPILOT_APP_SETUP_TIMEOUT_MS +
  MODELING_TEST_TIMEOUT_MS +
  SERIAL_TEST_TIMEOUT_BUDGET_MS;
export const COPILOT_APP_SUITE_TIMEOUT_MS =
  COPILOT_APP_SERIAL_TEST_TIMEOUT_BUDGET_MS + CLOUD_HOOK_TEARDOWN_HEADROOM_MS;
