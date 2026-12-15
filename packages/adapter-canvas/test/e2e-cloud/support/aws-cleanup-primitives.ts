import type { AwsCommandResult } from "../../../src/server/services/aws-cli-session.js";

// What the AWS Cloud E2E cleanup's readers and sweeps share: reading the AWS
// CLI's answers, the recipes' ownership tags, and waiting for AWS to finish.

export const ENVIRONMENT_TAG = "radapp.io/environment";
// The tag Radius's own cleanup job matches. A resource carrying it is
// Radius's, whatever else it looks like.
export const RADIUS_CREATION_TAG = "RadiusCreationTimestamp";
const ENVIRONMENT_ID_PATTERN = /\/providers\/[^/]+\/environments\/([^/]+)$/i;

export interface AwsRunPorts {
  runAws(args: string[]): Promise<AwsCommandResult>;
}

export interface AwsClockPorts {
  sleep(milliseconds: number): Promise<void>;
  now(): number;
}

/** Where a sweep reports, as GitHub annotations, in the order things happen. */
export interface SweepReport {
  fail(line: string): void;
  warn(line: string): void;
  did(line: string): void;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ?
      (value as Record<string, unknown>)
    : null;
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function succeeded(result: AwsCommandResult): boolean {
  return result.code === 0 || result.code === "0";
}

export function awsDetail(result: AwsCommandResult): string {
  return (result.stderr || result.stdout).trim() || `exit ${result.code}`;
}

export function awsError(result: AwsCommandResult, code: string): boolean {
  return result.stderr.includes(`(${code})`);
}

export class ReadFailure extends Error {}

export function requireList(payload: unknown, field: string, context: string) {
  const list = asRecord(payload)?.[field];
  if (!Array.isArray(list))
    throw new Error(`${context} did not include a ${field} array.`);
  return list;
}

/** Tags in AWS's list form, `[{ Key, Value }]`, as a map. */
export function readTags(value: unknown): Map<string, string> {
  const tags = new Map<string, string>();
  if (!Array.isArray(value)) return tags;
  for (const entry of value) {
    const tag = asRecord(entry);
    if (typeof tag?.Key === "string") tags.set(tag.Key, text(tag.Value));
  }
  return tags;
}

/** Tags in a service's map form, `{ key: value }`, in AWS's list form. */
export function tagMapList(
  value: unknown
): Array<{ Key: string; Value: string }> {
  return Object.entries(asRecord(value) ?? {}).map(([Key, Value]) => ({
    Key,
    Value: text(Value)
  }));
}

/**
 * The environment a `radapp.io/environment` tag names, when it is an AWS
 * test environment. Each recipe tags its resources with the Radius
 * environment's resource ID, whose last segment is the GitHub environment's
 * name.
 */
export function awsEnvironmentFromTag(
  value: unknown,
  prefix: string
): string | null {
  const match = ENVIRONMENT_ID_PATTERN.exec(text(value));
  const name = match?.[1]?.toLowerCase() ?? "";
  return name.startsWith(prefix.toLowerCase()) ? name : null;
}

/**
 * The AWS test environment a resource's tags name, or null when the tags
 * don't name one, or carry Radius's own cleanup tag.
 */
export function recipeEnvironment(
  tagList: unknown,
  prefix: string
): string | null {
  const tags = readTags(tagList);
  if (tags.has(RADIUS_CREATION_TAG)) return null;
  return awsEnvironmentFromTag(tags.get(ENVIRONMENT_TAG), prefix);
}

/** Whether tags carry Radius's own cleanup tag, which makes a resource Radius's. */
export function radiusTagged(tagList: unknown): boolean {
  return readTags(tagList).has(RADIUS_CREATION_TAG);
}

export function parseAwsJson(
  result: AwsCommandResult,
  args: string[]
): unknown {
  if (!succeeded(result))
    throw new ReadFailure(
      `aws ${args.slice(0, 2).join(" ")}: ${awsDetail(result)}`
    );
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new ReadFailure(
      `aws ${args.slice(0, 2).join(" ")} did not return JSON.`
    );
  }
}

export async function readAws(
  ports: AwsRunPorts,
  args: string[]
): Promise<unknown> {
  return parseAwsJson(await ports.runAws([...args, "--output", "json"]), args);
}

// As readAws, but undefined when AWS answers `notFound`: the resource is
// already gone. JSON never parses to undefined.
export async function readAwsIfFound(
  ports: AwsRunPorts,
  args: string[],
  notFound: string
): Promise<unknown> {
  const result = await ports.runAws([...args, "--output", "json"]);
  return awsError(result, notFound) ? undefined : parseAwsJson(result, args);
}

export async function waitFor(
  ports: AwsClockPorts,
  timeoutMs: number,
  pollMs: number,
  done: () => Promise<boolean>
): Promise<boolean> {
  const deadline = ports.now() + timeoutMs;
  for (;;) {
    if (await done()) return true;
    if (ports.now() >= deadline) return false;
    await ports.sleep(pollMs);
  }
}

/** A delete AWS accepted, and how to tell it has finished. */
export interface PendingDelete {
  // What was deleted, such as `RDS DB instance mysql-x in us-east-2`.
  readonly label: string;
  gone(): Promise<boolean>;
}

export interface StartedDeletes {
  readonly clean: boolean;
  readonly pending: PendingDelete[];
}

// Starts one delete: one already being deleted is only waited on, as is one
// AWS no longer has. A refusal is reported, unless the resource turns out to
// be deleting already, as when the app delete started one after the read.
export async function startDelete(
  item: {
    label: string;
    deleting: boolean;
    send(): Promise<AwsCommandResult>;
    notFound: string;
    invalidState?: string;
    readStatus?: () => Promise<string>;
    deletingStatus?: string;
    gone(): Promise<boolean>;
  },
  report: SweepReport
): Promise<PendingDelete | null> {
  const pending = { label: item.label, gone: item.gone };
  if (item.deleting) return pending;
  const result = await item.send();
  if (succeeded(result) || awsError(result, item.notFound)) return pending;
  if (
    item.invalidState &&
    item.readStatus &&
    awsError(result, item.invalidState) &&
    (await item.readStatus()) === item.deletingStatus
  )
    return pending;
  report.fail(`Deleting ${item.label}: ${awsDetail(result)}`);
  return null;
}

export async function startAll(
  starts: Array<() => Promise<PendingDelete | null>>
): Promise<StartedDeletes> {
  const pending: PendingDelete[] = [];
  let clean = true;
  for (const start of starts) {
    const started = await start();
    if (started) pending.push(started);
    else clean = false;
  }
  return { clean, pending };
}

/**
 * Wait for every accepted delete to finish, under one deadline for all of
 * them rather than one each, so a sweep of many resources still fits its
 * job. Reports each as deleted or as still there, and answers whether all
 * are gone. A read that fails throws.
 */
export async function waitUntilGone(
  ports: AwsClockPorts,
  timeoutMs: number,
  pollMs: number,
  pending: readonly PendingDelete[],
  report: SweepReport,
  // How a delete that didn't finish is described.
  stillThere = "was still there"
): Promise<boolean> {
  let left = [...pending];
  await waitFor(ports, timeoutMs, pollMs, async () => {
    const still: PendingDelete[] = [];
    for (const item of left) if (!(await item.gone())) still.push(item);
    left = still;
    return left.length === 0;
  });
  for (const item of pending)
    if (left.includes(item)) {
      report.fail(
        `${item.label} ${stillThere} after ${timeoutMs / 60000} minutes.`
      );
    } else {
      report.did(`Deleted ${item.label}`);
    }
  return left.length === 0;
}
