import { describeError } from "./cloud-command-port.js";
import {
  runCleanupSteps,
  type CleanupStep
} from "./create-environment-journey.js";

// The AWS journey's afterAll. A run that can't account for its workflows, or
// whose workflows didn't finish, keeps the fixture's state and lease for the
// cleanup workflow. The node groups hold neither, so they stop at once, while
// the rest of teardown runs, and on every path: a release that waits until
// the hook times out must not leave them running.

export interface AwsRunTeardown {
  readonly refreshToken: () => Promise<void>;
  /** Whether a workflow was dispatched without a trustworthy run ID. */
  readonly untracked: boolean;
  /** Waits for every workflow run this run owns to finish. */
  readonly waitForRuns: () => Promise<void>;
  readonly diagnostics: readonly CleanupStep[];
  readonly reclaim: CleanupStep;
  readonly dispose: () => Promise<void>;
  /** Scales the node groups to zero. Safe to call alongside dispose. */
  readonly stopNodeGroups: () => Promise<void>;
}

export const UNTRACKED_RUN_MESSAGE =
  "A workflow was dispatched without a trustworthy run ID, so the fixture's state and lease were left as they are.";

/**
 * Stops the node groups and releases the run's fixture, and waits for both.
 * Throws the release's failure, the stop's, or both together.
 */
export async function tearDownAwsRun(teardown: AwsRunTeardown): Promise<void> {
  let stop: Promise<void>;
  try {
    stop = teardown.stopNodeGroups();
  } catch (error) {
    stop = Promise.reject(error);
  }
  const [released, stopped] = await Promise.allSettled([
    releaseRun(teardown),
    stop
  ]);
  const stopFailure =
    stopped.status === "rejected" ?
      new Error(
        `scale the node groups to zero: ${describeError(stopped.reason)}`,
        { cause: stopped.reason }
      )
    : undefined;
  if (released.status === "rejected") {
    if (!stopFailure) throw released.reason;
    throw new AggregateError(
      [released.reason, stopFailure],
      "The AWS run's teardown failed, and scaling the node groups to zero also failed."
    );
  }
  if (stopFailure) throw stopFailure;
}

async function releaseRun(teardown: AwsRunTeardown): Promise<void> {
  await teardown.refreshToken();
  if (teardown.untracked) throw new Error(UNTRACKED_RUN_MESSAGE);
  try {
    await teardown.waitForRuns();
  } catch (error) {
    await runCleanupSteps(teardown.diagnostics, error);
    throw error;
  }
  await runCleanupSteps([
    ...teardown.diagnostics,
    teardown.reclaim,
    { label: "dispose AWS cloud fixture", run: teardown.dispose }
  ]);
}

export interface VerifiedRunReclaim {
  /** Whether the leftover check proved AWS holds nothing else of the run. */
  readonly leftoversVerified: boolean;
  /** Deletes the fixture-owned namespace; answers with what it deleted. */
  readonly deleteOwnedNamespace: () => Promise<readonly string[]>;
  /** Removes the run's GitHub state; answers with what it removed. */
  readonly reclaimGitHubState: () => Promise<readonly string[]>;
  readonly log: (line: string) => void;
}

/**
 * The teardown's reclaim for a run whose leftover check passed: the
 * fixture-owned namespace first, then the GitHub state. A run whose check
 * didn't pass, or whose namespace stays, keeps everything for the cleanup
 * workflow, whose workflows and records it needs.
 */
export async function reclaimVerifiedRun(
  reclaim: VerifiedRunReclaim
): Promise<void> {
  if (!reclaim.leftoversVerified) return;
  const namespaces = await reclaim.deleteOwnedNamespace();
  if (namespaces.length > 0)
    reclaim.log(`Deleted the run's ${namespaces.join(", ")}.`);
  const reclaimed = await reclaim.reclaimGitHubState();
  if (reclaimed.length > 0)
    reclaim.log(`Cleaned up this run's GitHub state: ${reclaimed.join(", ")}.`);
}
