interface CleanupDirectoryObject {
  readonly id: string;
}

interface CleanupPullRequest {
  readonly number: number;
  readonly headRef: string;
}

interface CleanupApplication {
  readonly id: string;
  readonly appId: string;
}

interface CleanupServicePrincipal {
  readonly id: string;
  readonly appId: string;
}

interface CleanupResourceGroup {
  readonly name: string;
  readonly runId: string;
}

export interface CleanupRoleAssignment {
  readonly id: string;
  readonly roleDefinitionName: string;
  readonly scope: string;
}

export interface ExpectedRoleAssignment {
  readonly roleDefinitionName: string;
  readonly scope: string;
}

const ISO_INSTANT_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,7}))?Z$/;
const GENERATED_FALLBACK_BRANCH_PATTERN =
  /^radius\/setup-[a-z0-9][a-z0-9-]*-workflows-\d+$/;
const RADIUS_MANAGED_APP_TAG = "radius-managed";
const RADIUS_REPO_APP_TAG_PREFIX = "radius-repo:";
const RADIUS_ENVIRONMENT_APP_TAG_PREFIX = "radius-environment:";
const RADIUS_ENVIRONMENT_LABEL = "radapp.io/environment";
const RADIUS_APPLICATION_LABEL = "radapp.io/application";
// `radius-system` holds the control plane this suite installs, so an object
// mislabelled into it must be refused rather than reclaimed.
const SYSTEM_NAMESPACES = new Set([
  "kube-system",
  "kube-public",
  "kube-node-lease",
  "radius-system"
]);
// The writer appends the environment slug and twelve hex characters of the
// environment identity, so a package sharing only the prefix is not state.
const STATE_PACKAGE_SUFFIX = /^[a-z0-9-]+-[0-9a-f]{12}$/;
// Azure reports resource types in mixed case, so comparisons are lowercased.
const MANAGED_CLUSTER_TYPE = "microsoft.containerservice/managedclusters";
// The same values as ENVIRONMENT_NAME_PREFIX and AWS_ENVIRONMENT_NAME_PREFIX in
// fixture-repository.ts. The cleanup workflow loads this module with plain
// `node`, which cannot resolve a sibling import, so a test keeps them equal.
export const SHARED_ENVIRONMENT_NAME_PREFIX = "radtest-";
export const AWS_ENVIRONMENT_NAME_PREFIX = "radtest-aws-";
const AWS_ENVIRONMENT_NAME_EXTENSION = AWS_ENVIRONMENT_NAME_PREFIX.slice(
  SHARED_ENVIRONMENT_NAME_PREFIX.length
);

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ?
      (value as Record<string, unknown>)
    : null;
}

function requireArray(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value))
    throw new Error(`${context} did not return a JSON array.`);
  return value;
}

function requireCutoff(cutoff: string): number {
  const milliseconds = parseInstant(cutoff);
  if (milliseconds === null)
    throw new Error(`Cleanup cutoff "${cutoff}" is not a valid UTC timestamp.`);
  return milliseconds;
}

function parseInstant(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = ISO_INSTANT_PATTERN.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, millisecond = "0"] = match;
  const millisecondValue = Number(millisecond.padEnd(3, "0").slice(0, 3));
  const milliseconds = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
    millisecondValue
  );
  const parsed = new Date(milliseconds);
  if (
    parsed.getUTCFullYear() !== Number(year) ||
    parsed.getUTCMonth() !== Number(month) - 1 ||
    parsed.getUTCDate() !== Number(day) ||
    parsed.getUTCHours() !== Number(hour) ||
    parsed.getUTCMinutes() !== Number(minute) ||
    parsed.getUTCSeconds() !== Number(second) ||
    parsed.getUTCMilliseconds() !== millisecondValue
  )
    return null;
  return Number.isFinite(milliseconds) ? milliseconds : null;
}

function requireString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Whether a name, label, or package belongs to the cloud a prefix selects.
 *
 * AWS environment names extend the shared `radtest-` prefix with `aws-`, so
 * anything selected through a prefix ending in `radtest-` (the Azure
 * environments, or a state package prefix built from them) excludes values
 * that continue with `aws-`. Azure names are `radtest-` plus up to twelve
 * alphanumerics, so none of them does. A prefix ending in `radtest-aws-`
 * selects only AWS values, and no cloud's sweep can select the other's state.
 */
function ownedByPrefix(value: string, prefix: string): boolean {
  if (!value.startsWith(prefix)) return false;
  if (!prefix.endsWith(SHARED_ENVIRONMENT_NAME_PREFIX)) return true;
  return !value.startsWith(AWS_ENVIRONMENT_NAME_EXTENSION, prefix.length);
}

function hasRadiusAppProvenance(
  value: unknown,
  repository: string,
  environmentPrefix: string
): boolean {
  if (!Array.isArray(value)) return false;
  const tags = value.filter((tag): tag is string => typeof tag === "string");
  return (
    tags.includes(RADIUS_MANAGED_APP_TAG) &&
    tags.includes(`${RADIUS_REPO_APP_TAG_PREFIX}${repository}`) &&
    tags.some((tag) =>
      tag.startsWith(`${RADIUS_ENVIRONMENT_APP_TAG_PREFIX}${environmentPrefix}`)
    )
  );
}

function generatedFallbackBranch(value: string, prefix: string): boolean {
  return (
    value.startsWith(prefix) && GENERATED_FALLBACK_BRANCH_PATTERN.test(value)
  );
}

export function selectOpenPullRequestHeadRefs(
  payload: unknown,
  fixtureRepository: string
): string[] {
  const refs = new Set<string>();
  for (const entry of flattenPages(payload, "GitHub pull requests")) {
    const item = asRecord(entry);
    const head = asRecord(item?.head);
    const repo = asRecord(head?.repo);
    const ref = requireString(head?.ref);
    if (repo?.full_name === fixtureRepository && ref) refs.add(ref);
  }
  return [...refs];
}

function expired(value: unknown, cutoff: number): boolean {
  const milliseconds = parseInstant(value);
  return milliseconds !== null && milliseconds < cutoff;
}

function flattenPages(payload: unknown, context: string): unknown[] {
  return requireArray(payload, context).flatMap((page) =>
    Array.isArray(page) ? page : [page]
  );
}

export function selectExpiredDirectoryObjects(
  payload: unknown,
  displayName: string,
  cutoff: string
): CleanupDirectoryObject[] {
  const cutoffMilliseconds = requireCutoff(cutoff);
  const candidates: CleanupDirectoryObject[] = [];
  for (const entry of requireArray(payload, "Microsoft Graph")) {
    const item = asRecord(entry);
    if (
      item?.displayName === displayName &&
      typeof item.id === "string" &&
      item.id !== "" &&
      expired(item.createdDateTime, cutoffMilliseconds)
    )
      candidates.push({ id: item.id });
  }
  return candidates;
}

export function selectExpiredApplications(
  payload: unknown,
  displayName: string,
  repository: string,
  environmentPrefix: string,
  cutoff: string
): CleanupApplication[] {
  const cutoffMilliseconds = requireCutoff(cutoff);
  const applications: CleanupApplication[] = [];
  for (const entry of requireArray(payload, "Microsoft Graph applications")) {
    const item = asRecord(entry);
    if (
      item?.displayName === displayName &&
      typeof item.id === "string" &&
      item.id !== "" &&
      typeof item.appId === "string" &&
      item.appId !== "" &&
      hasRadiusAppProvenance(item.tags, repository, environmentPrefix) &&
      expired(item.createdDateTime, cutoffMilliseconds)
    )
      applications.push({ id: item.id, appId: item.appId });
  }
  return applications;
}

/**
 * Every Entra application with the fixture's display name, whatever its age
 * or tags.
 *
 * `selectExpiredApplications` deletes only an application that has Radius
 * provenance tags. Setup can stop after it creates the application and before
 * it adds the tags, so an untagged application can remain. The fixture's
 * clean-slate check finds that application by name and refuses to start. A
 * check that deletes nothing must therefore report it too.
 */
export function selectNamedApplications(
  payload: unknown,
  displayName: string
): CleanupApplication[] {
  if (!displayName.trim())
    throw new Error(
      "An application display name is required to select applications."
    );
  return requireArray(payload, "Microsoft Graph applications")
    .map(asRecord)
    .filter((item) => item?.displayName === displayName)
    .map((item) => ({
      id: requireString(item?.id) || "(no id)",
      appId: requireString(item?.appId) || "(no appId)"
    }));
}

export function selectExpiredServicePrincipals(
  payload: unknown,
  displayName: string,
  applicationAppIds: readonly string[],
  cutoff: string
): CleanupServicePrincipal[] {
  const cutoffMilliseconds = requireCutoff(cutoff);
  const allowedAppIds = new Set(applicationAppIds);
  const principals: CleanupServicePrincipal[] = [];
  for (const entry of requireArray(
    payload,
    "Microsoft Graph service principals"
  )) {
    const item = asRecord(entry);
    if (
      item?.displayName === displayName &&
      typeof item.id === "string" &&
      item.id !== "" &&
      typeof item.appId === "string" &&
      allowedAppIds.has(item.appId) &&
      expired(item.createdDateTime, cutoffMilliseconds)
    )
      principals.push({ id: item.id, appId: item.appId });
  }
  return principals;
}

/**
 * The appIds whose application must not be deleted because a matching service
 * principal was never selected for deletion.
 *
 * `selectExpiredServicePrincipals` deliberately excludes a principal whose own
 * creation time is newer than the cutoff or was not returned by Graph. Deleting
 * the parent application anyway cascade-deletes that principal, which strands
 * its role assignments with no object left to match them against. Fail closed
 * on the raw inventory rather than on the selection.
 */
export function selectAppIdsWithUnprocessedServicePrincipals(
  payload: unknown,
  displayName: string,
  applicationAppIds: readonly string[],
  selectedPrincipals: readonly CleanupServicePrincipal[]
): string[] {
  const candidateAppIds = new Set(applicationAppIds);
  const selectedIds = new Set(selectedPrincipals.map((entry) => entry.id));
  const blocked = new Set<string>();
  for (const entry of requireArray(
    payload,
    "Microsoft Graph service principals"
  )) {
    const item = asRecord(entry);
    if (
      item?.displayName === displayName &&
      typeof item.id === "string" &&
      item.id !== "" &&
      typeof item.appId === "string" &&
      candidateAppIds.has(item.appId) &&
      !selectedIds.has(item.id)
    )
      blocked.add(item.appId);
  }
  return [...blocked];
}

function prefixedEnvironmentEntries(
  payload: unknown,
  prefix: string
): Array<{ readonly name: string; readonly createdAt: unknown }> {
  if (!prefix.trim())
    throw new Error(
      "An environment prefix is required to select environments."
    );
  const entries: Array<{ readonly name: string; readonly createdAt: unknown }> =
    [];
  for (const page of requireArray(payload, "GitHub Environments")) {
    const environments = asRecord(page)?.environments;
    if (!Array.isArray(environments))
      throw new Error(
        "GitHub Environments page did not include an environments array."
      );
    for (const entry of environments) {
      const item = asRecord(entry);
      if (typeof item?.name === "string" && ownedByPrefix(item.name, prefix))
        entries.push({ name: item.name, createdAt: item.created_at });
    }
  }
  return entries;
}

export function selectExpiredEnvironments(
  payload: unknown,
  prefix: string,
  cutoff: string
): string[] {
  const cutoffMilliseconds = requireCutoff(cutoff);
  return prefixedEnvironmentEntries(payload, prefix)
    .filter((entry) => expired(entry.createdAt, cutoffMilliseconds))
    .map((entry) => entry.name);
}

/**
 * Every GitHub Environment the prefix selects, whatever its age. A prefix
 * ending in `radtest-` skips AWS names (see `ownedByPrefix`), so callers that
 * need every cloud's environments ask once per cloud prefix.
 *
 * The Canvas wizard refuses to create an environment in a namespace that a
 * listed environment already owns. So one leaked `radtest-*` environment blocks
 * every later run, and the clean-slate check and the cleanup's final
 * verification must see all of them, not only expired ones.
 */
export function selectPrefixedEnvironments(
  payload: unknown,
  prefix: string
): string[] {
  return prefixedEnvironmentEntries(payload, prefix).map((entry) => entry.name);
}

// The title delete-application.yml gives each run: `run-name` there starts
// with the environment, then the application marker.
const DELETE_RUN_TITLE = /^Radius - Delete (\S+) \[/;

/**
 * The delete-application.yml runs for environments the prefix selects that
 * have not finished, whatever environments still exist.
 *
 * `pages` is the `gh api --paginate --slurp` output of the workflow's runs
 * API, filtered to the runs created since GitHub could still run one. The
 * list is ordered by creation, so a status change can't move a run out of
 * it, but it must be complete: a listing with fewer runs than its
 * `total_count`, or one at the `limit` the API can return for a filtered
 * query, throws. A run with no readable title can't be shown to be another
 * cloud's, so it counts.
 */
export function selectUnfinishedDeleteRuns(
  pages: unknown,
  prefix: string,
  limit: number
): string[] {
  if (!prefix.trim())
    throw new Error(
      "An environment prefix is required to select unfinished delete runs."
    );
  let total = 0;
  const listed = new Set<string>();
  const runs: (Record<string, unknown> | null)[] = [];
  for (const entry of requireArray(pages, "The workflow run listing")) {
    const page = asRecord(entry);
    const count = page?.total_count;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
      throw new Error("A workflow run listing page has no valid total_count.");
    total = Math.max(total, count);
    for (const value of requireArray(
      page?.workflow_runs,
      "A workflow run listing page"
    )) {
      const run = asRecord(value);
      listed.add(runId(run?.id) ?? `entry ${runs.length}`);
      runs.push(run);
    }
  }
  if (total >= limit)
    throw new Error(
      `${total} delete-application.yml runs are listed, and a filtered listing returns at most ${limit}, so some may be missing.`
    );
  if (listed.size < total)
    throw new Error(
      `Only ${listed.size} of ${total} delete-application.yml runs were listed, so some may be missing.`
    );
  const ids = new Set<string>();
  for (const run of runs) {
    if (run?.status === "completed") continue;
    const environment = DELETE_RUN_TITLE.exec(
      requireString(run?.display_title)
    )?.[1];
    if (environment !== undefined && !ownedByPrefix(environment, prefix))
      continue;
    ids.add(runId(run?.id) ?? "with no ID");
  }
  return [...ids];
}

function runId(id: unknown): string | undefined {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ?
      String(id)
    : undefined;
}

// Deleting a GitHub Environment does not delete the deployment records that
// reference it: the link is the environment *name*, not an id, so the records
// outlive the environment and accumulate forever. The extension never deletes
// them either, since a deployment record is history the product has no reason
// to revoke. Only the suite that created them can, so sweep them by the same
// prefix and age gate used for the environments themselves.
export function selectExpiredDeployments(
  payload: unknown,
  prefix: string,
  cutoff: string
): number[] {
  const cutoffMilliseconds = requireCutoff(cutoff);
  const ids: number[] = [];
  for (const entry of flattenPages(payload, "GitHub deployments")) {
    const item = asRecord(entry);
    if (
      typeof item?.environment === "string" &&
      ownedByPrefix(item.environment, prefix) &&
      typeof item.id === "number" &&
      Number.isInteger(item.id) &&
      expired(item.created_at, cutoffMilliseconds)
    )
      ids.push(item.id);
  }
  return ids;
}

export function selectTestResourceGroups(
  payload: unknown,
  prefix: string,
  excludedResourceGroup?: string
): CleanupResourceGroup[] {
  const excluded = excludedResourceGroup?.trim().toLowerCase();
  const groups: CleanupResourceGroup[] = [];
  for (const entry of requireArray(payload, "Azure resource groups")) {
    const item = asRecord(entry);
    const tags = asRecord(item?.tags);
    const runId = requireString(tags?.["github-run-id"]);
    if (
      typeof item?.name === "string" &&
      item.name.startsWith(prefix) &&
      item.name.toLowerCase() !== excluded &&
      tags?.["radius-canvas-e2e"] === "true" &&
      /^\d+$/.test(runId)
    )
      groups.push({ name: item.name, runId });
  }
  return groups;
}

export function selectExpectedRoleAssignments(
  payload: unknown,
  principalId: string,
  expected: readonly ExpectedRoleAssignment[]
): CleanupRoleAssignment[] {
  const normalizedPrincipalId = principalId.trim().toLowerCase();
  if (!normalizedPrincipalId)
    throw new Error("A service-principal id is required for RBAC cleanup.");
  const expectedKeys = new Set(
    expected.map(
      (assignment) =>
        `${assignment.scope.toLowerCase()}\n${assignment.roleDefinitionName.toLowerCase()}`
    )
  );
  const assignments: CleanupRoleAssignment[] = [];
  for (const [index, entry] of requireArray(
    payload,
    "Azure role assignments"
  ).entries()) {
    const item = asRecord(entry);
    if (
      requireString(item?.principalId).toLowerCase() !== normalizedPrincipalId
    )
      continue;
    const assignment = {
      id: requireString(item?.id),
      roleDefinitionName: requireString(item?.roleDefinitionName),
      scope: requireString(item?.scope)
    };
    if (!assignment.id || !assignment.roleDefinitionName || !assignment.scope)
      throw new Error(
        `Azure role assignment ${index} did not include id, roleDefinitionName, and scope.`
      );
    const key = `${assignment.scope.toLowerCase()}\n${assignment.roleDefinitionName.toLowerCase()}`;
    if (!expectedKeys.has(key))
      throw new Error(
        `Refusing to delete unexpected role assignment "${assignment.roleDefinitionName}" at ${assignment.scope} for principal ${principalId}.`
      );
    assignments.push(assignment);
  }
  return assignments;
}

export function selectExpiredFallbackPullRequests(
  payload: unknown,
  branchPrefix: string,
  fixtureRepository: string,
  defaultBranch: string,
  cutoff: string
): CleanupPullRequest[] {
  const cutoffMilliseconds = requireCutoff(cutoff);
  const pulls: CleanupPullRequest[] = [];
  for (const entry of flattenPages(payload, "GitHub pull requests")) {
    const item = asRecord(entry);
    const head = asRecord(item?.head);
    const headRepo = asRecord(head?.repo);
    const base = asRecord(item?.base);
    const baseRepo = asRecord(base?.repo);
    const headRef = requireString(head?.ref);
    if (
      typeof item?.number === "number" &&
      Number.isInteger(item.number) &&
      item.number > 0 &&
      generatedFallbackBranch(headRef, branchPrefix) &&
      headRepo?.full_name === fixtureRepository &&
      baseRepo?.full_name === fixtureRepository &&
      base?.ref === defaultBranch &&
      expired(item.created_at, cutoffMilliseconds)
    )
      pulls.push({ number: item.number, headRef });
  }
  return pulls;
}

export function selectExpiredFallbackBranches(
  payload: unknown,
  branchPrefix: string,
  cutoff: string,
  protectedHeadRefs: readonly string[] = []
): string[] {
  const cutoffMilliseconds = requireCutoff(cutoff);
  const protectedRefs = new Set(protectedHeadRefs);
  const branches: string[] = [];
  for (const entry of flattenPages(payload, "GitHub fallback branches")) {
    const item = asRecord(entry);
    const ref =
      typeof item?.ref === "string" ?
        item.ref.replace(/^refs\/heads\//, "")
      : "";
    if (
      generatedFallbackBranch(ref, branchPrefix) &&
      !protectedRefs.has(ref) &&
      expired(item?.created_at, cutoffMilliseconds)
    )
      branches.push(ref);
  }
  return branches;
}

/**
 * Every stale GHCR state package under `prefix` that the fixture has left
 * behind.
 *
 * The other state sweep walks the fixture's GitHub Environments and derives the
 * package name from each one, so it can only ever see state whose environment
 * still exists. A journey deletes its environment during teardown and can then
 * fail before deleting the package, and because the name ends in twelve hex
 * characters of the environment identity, the name is unrecoverable once the
 * environment is gone. That state is then unreachable forever.
 *
 * Cleanup returns the fixture to a pristine baseline and no run shares it, so
 * anything older than the threshold is simply reclaimed: there is no live state
 * worth keeping. The age check exists only so a sweep cannot delete state out
 * from under a run that is still going. The name must match the full shape the
 * writer produces - prefix, environment slug, then twelve hex characters -
 * because an unrelated package may share the prefix. A package with no readable
 * `updated_at` is skipped rather than deleted: an unparseable timestamp must
 * fail towards keeping data.
 */
export function selectStaleStatePackages(
  payload: unknown,
  prefix: string,
  cutoff: string
): string[] {
  if (!prefix.trim())
    throw new Error(
      "A state package prefix is required to select stale state packages."
    );
  const cutoffMilliseconds = requireCutoff(cutoff);
  const names: string[] = [];
  for (const entry of flattenPages(payload, "GHCR packages")) {
    const item = asRecord(entry);
    const name = requireString(item?.name);
    if (
      ownedByPrefix(name, prefix) &&
      STATE_PACKAGE_SUFFIX.test(name.slice(prefix.length)) &&
      expired(item?.updated_at, cutoffMilliseconds)
    )
      names.push(name);
  }
  return names;
}

/**
 * Every GHCR state package under `prefix` that the fixture has left behind,
 * whatever its age.
 *
 * `selectStaleStatePackages` keeps a package whose `updated_at` cannot be
 * read, so a check that only asks it with a future cutoff can miss state that
 * remains. This selector applies the same name checks and ignores the
 * timestamp.
 */
export function selectStatePackages(
  payload: unknown,
  prefix: string
): string[] {
  if (!prefix.trim())
    throw new Error("A state package prefix is required to select packages.");
  return flattenPages(payload, "GHCR packages")
    .map((entry) => requireString(asRecord(entry)?.name))
    .filter(
      (name) =>
        ownedByPrefix(name, prefix) &&
        STATE_PACKAGE_SUFFIX.test(name.slice(prefix.length))
    );
}

export interface ReclaimableGroupResource {
  readonly id: string;
  readonly name: string;
  readonly type: string;
}

/**
 * Everything in the shared resource group except the cluster itself.
 *
 * A recipe provisions real Azure resources - the suite's Postgres becomes a
 * flexible server - into whichever resource group the environment names. When
 * that is a per-run `radtest-*` group, deleting the group reclaims them. When
 * it is the long-lived group that holds the cluster, nothing does: Radius tags
 * none of them, so no sweep can tell one apart from an unrelated resource, and
 * a failed application delete strands it there indefinitely.
 *
 * This group exists only to run the Cloud E2E suite, so its contents are
 * reclaimed wholesale rather than identified individually. Age is not consulted
 * for the same reason the per-run groups are deleted on sight: the shared
 * concurrency group means a purge never runs beside a journey, so anything
 * still here is left over from one that has already finished.
 *
 * The cluster is refused, and so is every other managed cluster, since deleting
 * one would strand its node resource group and break every later run. The
 * configured cluster must actually be present: a group without it is not the
 * group this sweep was pointed at, and emptying it would destroy something
 * nobody intended.
 */
export function selectReclaimableGroupResources(
  payload: unknown,
  clusterName: string
): ReclaimableGroupResource[] {
  if (!clusterName.trim())
    throw new Error(
      "A cluster name is required to select reclaimable resource group contents."
    );
  const reclaimable: ReclaimableGroupResource[] = [];
  let clusterFound = false;
  for (const entry of requireArray(payload, "Azure resources")) {
    const item = asRecord(entry);
    const id = requireString(item?.id);
    const name = requireString(item?.name);
    const type = requireString(item?.type);
    if (!id || !name || !type)
      throw new Error(
        "An Azure resource in the shared resource group is missing an id, name or type."
      );
    if (type.toLowerCase() === MANAGED_CLUSTER_TYPE) {
      if (name === clusterName) clusterFound = true;
      continue;
    }
    reclaimable.push({ id, name, type });
  }
  if (!clusterFound)
    throw new Error(
      `The resource group does not contain cluster "${clusterName}", so it is not the shared Cloud E2E ` +
        "group; refusing to delete any of its contents."
    );
  return reclaimable;
}

export interface LeakedClusterWorkload {
  readonly kind: string;
  readonly name: string;
  readonly namespace: string;
  readonly environment: string;
}

/**
 * Radius-rendered objects the fixture has left running on the shared cluster.
 *
 * Deleting the Radius application is meant to remove these, and when that
 * fails, nothing else does: no other sweep reads the cluster, so a rendered
 * workload outlives its run indefinitely and keeps consuming shared capacity.
 * Worse, a later run rendering the same application reuses the same object, so
 * a single leak silently absorbs every subsequent run instead of showing up as
 * a new one - which is exactly how one Deployment survived three runs.
 *
 * An object qualifies on identity, not on whether its environment still exists:
 * the fixture's environment prefix and its exact application label. Nothing
 * else on this cluster carries both, and no run shares the fixture, so every
 * match is the fixture's to reclaim. Age is the only thing that protects a run
 * in flight, and a reused object keeps the creation timestamp of the run that
 * first rendered it, so a leak stays reclaimable no matter how often it is
 * rolled. An object with no readable `creationTimestamp` is left alone. System
 * namespaces are refused outright; nothing this suite creates belongs in one,
 * so a match there means the label is being misread.
 */
export function selectLeakedClusterWorkloads(
  payload: unknown,
  environmentPrefix: string,
  application: string,
  cutoff: string
): LeakedClusterWorkload[] {
  if (!environmentPrefix.trim())
    throw new Error(
      "An environment prefix is required to select leaked cluster workloads."
    );
  if (!application.trim())
    throw new Error(
      "An application name is required to select leaked cluster workloads."
    );
  const cutoffMilliseconds = requireCutoff(cutoff);
  const items = asRecord(payload)?.items;
  const leaked: LeakedClusterWorkload[] = [];
  for (const entry of requireArray(items, "Kubernetes objects")) {
    const item = asRecord(entry);
    const metadata = asRecord(item?.metadata);
    const labels = asRecord(metadata?.labels);
    const environment = requireString(labels?.[RADIUS_ENVIRONMENT_LABEL]);
    if (!ownedByPrefix(environment, environmentPrefix)) continue;
    if (requireString(labels?.[RADIUS_APPLICATION_LABEL]) !== application)
      continue;
    if (!expired(metadata?.creationTimestamp, cutoffMilliseconds)) continue;

    const kind = requireString(item?.kind);
    const name = requireString(metadata?.name);
    const namespace = requireString(metadata?.namespace);
    if (!kind || !name || !namespace)
      throw new Error(
        `Kubernetes object labelled for environment "${environment}" is missing a kind, name or namespace.`
      );
    if (SYSTEM_NAMESPACES.has(namespace))
      throw new Error(
        `Refusing to reclaim ${kind} "${name}" from system namespace "${namespace}".`
      );
    leaked.push({ kind, name, namespace, environment });
  }
  return leaked;
}
