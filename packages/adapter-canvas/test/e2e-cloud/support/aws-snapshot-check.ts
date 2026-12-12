import {
  awsDetail,
  awsError,
  readAws,
  selectFinalSnapshots,
  succeeded,
  waitFor,
  type AwsRdsScope
} from "./aws-cloud-cleanup.js";
import {
  docdbSnapshotTarget,
  selectDocDbClusterSnapshots,
  type AwsRecipeScope,
  type FinalSnapshotTarget
} from "./aws-recipe-services.js";
import {
  asRecord,
  list,
  text,
  type AwsJourneyPorts
} from "./aws-journey-support.js";
import {
  AWS_RDS_POLL_MS,
  AWS_SNAPSHOT_GONE_TIMEOUT_MS,
  AWS_SNAPSHOT_READY_TIMEOUT_MS,
  AWS_SNAPSHOT_TAGS_SETTLE_MS
} from "./aws-timeout-budget.js";

// After the app delete, AWS Cloud Control has taken a final snapshot of each
// RDS recipe's DB instance, a known Radius issue, and Radius a final cluster
// snapshot of the MongoDB recipe's DocumentDB cluster. The pinned recipes copy
// the app's tags to them. The check finds exactly one manual `rds-snapshot-*`
// snapshot of that instance carrying those tags (waiting a while for the
// snapshot and its copied tags to show), waits while it is being
// created, deletes it, and confirms it is gone. A snapshot something else
// deleted first, or is deleting, still counts. The cleanup's own selector
// limits the search to the test's region, VPCs, and environments.

/** The tags the RDS and MongoDB recipes put on the app's resources. */
export const APP_TAG_KEYS = [
  "radapp.io/application",
  "radapp.io/environment",
  "radapp.io/resource"
] as const;

export interface FinalSnapshotInput {
  readonly scope: AwsRdsScope;
  readonly instanceId: string;
  // Each of APP_TAG_KEYS with the value the snapshot must carry.
  readonly tags: Readonly<Record<string, string>>;
}

export interface FinalSnapshotCheck {
  // The snapshot that was found, or null when there wasn't exactly one.
  readonly snapshot: string | null;
  readonly failures: string[];
}

interface Candidate {
  readonly id: string;
  readonly status: string;
  readonly environment: string;
  // The instance or cluster it was taken of.
  readonly ownerId: string;
  readonly tags: ReadonlyMap<string, string>;
}

function tagMap(value: unknown): Map<string, string> {
  const tags = new Map<string, string>();
  for (const tag of list(value).map(asRecord))
    tags.set(text(tag?.Key), text(tag?.Value));
  return tags;
}

async function readCandidates(
  ports: Pick<AwsJourneyPorts, "runAws">,
  scope: AwsRdsScope
): Promise<Candidate[]> {
  const payload = await readAws(ports, [
    "rds",
    "describe-db-snapshots",
    "--region",
    scope.region,
    "--snapshot-type",
    "manual"
  ]);
  const raw = new Map(
    list(asRecord(payload)?.DBSnapshots).map((entry) => {
      const item = asRecord(entry);
      return [text(item?.DBSnapshotIdentifier), item] as const;
    })
  );
  return selectFinalSnapshots(payload, scope).tagged.map((snapshot) => {
    const item = raw.get(snapshot.id);
    return {
      ...snapshot,
      ownerId: text(item?.DBInstanceIdentifier),
      tags: tagMap(item?.TagList)
    };
  });
}

async function readDocDbCandidates(
  ports: Pick<AwsJourneyPorts, "runAws">,
  scope: AwsRecipeScope
): Promise<Candidate[]> {
  const payload = await readAws(ports, [
    "rds",
    "describe-db-cluster-snapshots",
    "--region",
    scope.region,
    "--snapshot-type",
    "manual",
    "--filters",
    "Name=engine,Values=docdb"
  ]);
  const raw = new Map(
    list(asRecord(payload)?.DBClusterSnapshots).map((entry) => {
      const item = asRecord(entry);
      return [text(item?.DBClusterSnapshotIdentifier), item] as const;
    })
  );
  return selectDocDbClusterSnapshots(payload, scope).tagged.map((snapshot) => {
    const item = raw.get(snapshot.id);
    return {
      ...snapshot,
      ownerId: text(item?.DBClusterIdentifier),
      tags: tagMap(item?.TagList)
    };
  });
}

function describeTags(tags: ReadonlyMap<string, string>): string {
  return APP_TAG_KEYS.map((key) => `${key}=${tags.get(key) ?? "(none)"}`).join(
    ", "
  );
}

// Where the final snapshots of one instance or cluster come from, and how
// one is deleted.
interface SnapshotSource {
  // Such as `RDS DB instance mysql-x in us-east-2`.
  readonly where: string;
  // Why exactly one is expected, said when none is found.
  readonly expectation: string;
  readonly ownerId: string;
  read(): Promise<Candidate[]>;
  // How the snapshot is deleted, and the errors that say something else got
  // there first.
  target(
    snapshot: Candidate
  ): Pick<FinalSnapshotTarget, "delete" | "notFound" | "invalidState">;
}

function requireTags(tags: Readonly<Record<string, string>>): void {
  const missing = APP_TAG_KEYS.filter((key) => !tags[key]);
  if (missing.length > 0)
    throw new Error(
      `The snapshot check needs the app's ${missing.join(", ")} tag values.`
    );
}

async function checkAndDelete(
  ports: AwsJourneyPorts,
  source: SnapshotSource,
  expectedTags: Readonly<Record<string, string>>
): Promise<FinalSnapshotCheck> {
  requireTags(expectedTags);
  const { where } = source;
  let fromOwner: Candidate[] = [];
  let ours: Candidate[] = [];
  const read = async () => {
    fromOwner = (await source.read()).filter(
      (item) => item.ownerId === source.ownerId
    );
    ours = fromOwner.filter((item) =>
      APP_TAG_KEYS.every((key) => item.tags.get(key) === expectedTags[key])
    );
    return ours.length > 0;
  };
  // The snapshot, and the tags copied to it, can show a little after the
  // delete. More than one is final, so only none waits.
  await waitFor(ports, AWS_SNAPSHOT_TAGS_SETTLE_MS, AWS_RDS_POLL_MS, read);
  const [snapshot, ...extra] = ours;
  if (!snapshot || extra.length > 0) {
    const others = fromOwner
      .filter((item) => !ours.includes(item))
      .map(
        (item) => ` ${item.id} is from it, but has ${describeTags(item.tags)}.`
      )
      .join("");
    return {
      snapshot: null,
      failures: [
        !snapshot ?
          `No final snapshot of ${where} carries the app's tags. ${source.expectation}${others}`
        : `${where} has ${ours.length} final snapshots with the app's tags (${ours.map((item) => item.id).join(", ")}), not one. None was deleted; the Cloud E2E cleanup workflow removes them.`
      ]
    };
  }
  const fail = (line: string): FinalSnapshotCheck => ({
    snapshot: snapshot.id,
    failures: [line]
  });
  const status = async () =>
    (await source.read()).find((item) => item.id === snapshot.id)?.status ??
    "gone";

  let current = snapshot.status;
  if (current === "creating") {
    const ready = await waitFor(
      ports,
      AWS_SNAPSHOT_READY_TIMEOUT_MS,
      AWS_RDS_POLL_MS,
      async () => (current = await status()) !== "creating"
    );
    if (!ready)
      return fail(
        `Final snapshot ${snapshot.id} of ${where} was still being created after ${AWS_SNAPSHOT_READY_TIMEOUT_MS / 60_000} minutes.`
      );
  }
  if (current !== "available")
    return fail(
      `Final snapshot ${snapshot.id} of ${where} is ${current}, and only an available snapshot can be deleted. The Cloud E2E cleanup workflow removes it.`
    );
  const target = source.target(snapshot);
  const result = await target.delete();
  // Something else deleted it first, or is deleting it now.
  const raced =
    awsError(result, target.notFound) ||
    (awsError(result, target.invalidState) &&
      ["deleting", "gone"].includes(await status()));
  if (!succeeded(result) && !raced)
    return fail(
      `Deleting final snapshot ${snapshot.id} of ${where} failed: ${awsDetail(result)}`
    );
  const gone = await waitFor(
    ports,
    AWS_SNAPSHOT_GONE_TIMEOUT_MS,
    AWS_RDS_POLL_MS,
    async () => (await status()) === "gone"
  );
  if (!gone)
    return fail(
      `Final snapshot ${snapshot.id} of ${where} was still there ${AWS_SNAPSHOT_GONE_TIMEOUT_MS / 60_000} minutes after it was deleted.`
    );
  return { snapshot: snapshot.id, failures: [] };
}

/**
 * Check the app delete left exactly one final snapshot of the instance with
 * the app's tags, then delete it. Throws only when a read fails.
 */
export async function checkAndDeleteFinalSnapshot(
  ports: AwsJourneyPorts,
  input: FinalSnapshotInput
): Promise<FinalSnapshotCheck> {
  const { region } = input.scope;
  return checkAndDelete(
    ports,
    {
      where: `RDS DB instance ${input.instanceId} in ${region}`,
      expectation:
        "Cloud Control takes one when it deletes the instance, and the RDS recipes copy the app's tags to it.",
      ownerId: input.instanceId,
      read: () => readCandidates(ports, input.scope),
      target: (snapshot) => ({
        delete: () =>
          ports.runAws([
            "rds",
            "delete-db-snapshot",
            "--region",
            region,
            "--db-snapshot-identifier",
            snapshot.id
          ]),
        notFound: "DBSnapshotNotFound",
        invalidState: "InvalidDBSnapshotState"
      })
    },
    input.tags
  );
}

export interface DocDbFinalSnapshotInput {
  readonly scope: AwsRecipeScope;
  readonly clusterId: string;
  // Each of APP_TAG_KEYS with the value the snapshot must carry.
  readonly tags: Readonly<Record<string, string>>;
}

/**
 * Check the app delete left exactly one final cluster snapshot of the
 * MongoDB recipe's DocumentDB cluster, `<cluster>-final-<time>`, with the
 * app's tags, then delete it as the cleanup sweep does. Throws only when a
 * read fails.
 */
export async function checkAndDeleteDocDbFinalSnapshot(
  ports: AwsJourneyPorts,
  input: DocDbFinalSnapshotInput
): Promise<FinalSnapshotCheck> {
  return checkAndDelete(
    ports,
    {
      where: `DocumentDB cluster ${input.clusterId} in ${input.scope.region}`,
      expectation:
        "Radius takes one when it deletes the cluster, and the MongoDB recipe copies the app's tags to it.",
      ownerId: input.clusterId,
      read: () => readDocDbCandidates(ports, input.scope),
      target: (snapshot) => docdbSnapshotTarget(ports, input.scope, snapshot)
    },
    input.tags
  );
}
