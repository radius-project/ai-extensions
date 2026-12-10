// The token check: an EKS token lasts 15 minutes, so a deploy that writes to
// Kubernetes after its first token expired proves the token refresher works.
// The API server keeps a token review it accepted for up to 2 minutes, its
// --authentication-token-webhook-cache-ttl default, and EKS doesn't publish
// its own. A token checked just before it expired can still sign a write
// that long after, so the write must come more than 17 minutes in.
// https://kubernetes.io/docs/reference/command-line-tools-reference/kube-apiserver/
//
// The clock starts at the refresher's first line in the deploy run's job log,
// where GitHub prefixes every line with an ISO timestamp. run-rad-commands
// starts refresh-aws-tokens.sh with --prepare, which mints the first EKS
// token for Radius's pods and prints "AWS tokens refreshed."; the watcher
// then prints the same line after each refresh. The line comes after the
// mint, so the clock starts no earlier than the token did.
//
// The write's time is the API server's own: the creationTimestamp of the
// object the fixture writes last. The deploy log can't give it. `rad deploy`
// prints no line per resource when its output is not a terminal, and its
// completion line can come minutes after the last write, so a deploy whose
// writes all used the first token could still finish past 15 minutes.
// Preflight refuses a run while the object is left from an earlier one, so
// its creation is this deploy's write. Kubernetes keeps whole seconds, which
// can only make the write look earlier.

export const AWS_TOKEN_REFRESH_LINE = "AWS tokens refreshed.";
export const EKS_TOKEN_LIFETIME_MINUTES = 15;
const TOKEN_REVIEW_CACHE_MINUTES = 2;
export const TOKEN_REFRESH_PROOF_MINUTES =
  EKS_TOKEN_LIFETIME_MINUTES + TOKEN_REVIEW_CACHE_MINUTES;

export interface JobLogLine {
  readonly at: number;
  readonly timestamp: string;
  readonly text: string;
}

/** A Kubernetes write, at the time the API server recorded for it. */
export interface KubernetesWrite {
  // Such as "Secret default/cloud-e2e-late-write".
  readonly object: string;
  readonly at: number;
  readonly timestamp: string;
}

export interface TokenRefreshGap {
  readonly firstRefreshAt: string;
  readonly writeAt: string;
  readonly write: string;
  readonly gapMinutes: number;
  readonly exceedsTokenLifetime: boolean;
  readonly report: string;
}

// `gh run view --log` adds "job<TAB>step<TAB>" before the timestamp; the
// job logs API doesn't. GitHub writes seven fractional digits.
const LINE_PATTERN =
  /^(?:[^\t]*\t[^\t]*\t)?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z ?(.*)$/;

/** The timestamped lines of a GitHub Actions job log, in order. */
export function readJobLogLines(log: string): JobLogLine[] {
  const lines: JobLogLine[] = [];
  for (const raw of log.split(/\r?\n/)) {
    const match = LINE_PATTERN.exec(raw);
    if (!match) continue;
    const [, seconds, fraction = "", text] = match;
    const milliseconds = fraction.padEnd(3, "0").slice(0, 3);
    lines.push({
      at: Date.parse(`${seconds}.${milliseconds}Z`),
      timestamp: `${seconds}Z`,
      text: text.trim()
    });
  }
  return lines;
}

// RFC 3339 in UTC, as the API server writes metadata times.
const KUBERNETES_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/**
 * When the API server created `kind namespace/name`, from a `kubectl get -o
 * json` listing. Throws when the listing can't be read, the object isn't in
 * it, or its creationTimestamp is missing or malformed, so a write whose time
 * is unknown never counts.
 */
export function readKubernetesCreation(
  payload: unknown,
  kind: string,
  namespace: string,
  name: string
): KubernetesWrite {
  const object = `${kind} ${namespace}/${name}`;
  const items = (payload as { items?: unknown } | null)?.items;
  if (!Array.isArray(items))
    throw new Error(
      `The ${kind} listing carried no "items" array, so ${object}'s write time is unknown.`
    );
  const matches = items.filter((item) => {
    const metadata = (item as { metadata?: Record<string, unknown> } | null)
      ?.metadata;
    return metadata?.namespace === namespace && metadata.name === name;
  });
  if (matches.length !== 1)
    throw new Error(
      matches.length === 0 ?
        `${object} isn't on the cluster, so the deploy's late write can't be timed.`
      : `The listing has ${matches.length} entries for ${object}.`
    );
  const timestamp = (matches[0] as { metadata: Record<string, unknown> })
    .metadata.creationTimestamp;
  const at = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
  if (
    typeof timestamp !== "string" ||
    !KUBERNETES_TIME.test(timestamp) ||
    !Number.isFinite(at)
  )
    throw new Error(
      `${object} has no readable creationTimestamp (${JSON.stringify(timestamp ?? null)}), so its write time is unknown.`
    );
  return { object, at, timestamp };
}

/**
 * The gap between the refresher's first line and `write`, with a sentence
 * saying whether it proves token refresh. Throws when the refresher's line is
 * missing.
 */
export function measureTokenRefreshGap(
  log: string,
  write: KubernetesWrite
): TokenRefreshGap {
  const refresh = readJobLogLines(log).find(
    (line) => line.text === AWS_TOKEN_REFRESH_LINE
  );
  if (!refresh)
    throw new Error(
      `The deploy log has no "${AWS_TOKEN_REFRESH_LINE}" line, so the AWS token refresher never started.`
    );
  const elapsed = write.at - refresh.at;
  const gapMinutes = Math.round(elapsed / 6_000) / 10;
  const exceedsTokenLifetime = elapsed > TOKEN_REFRESH_PROOF_MINUTES * 60_000;
  const timing = `The API server created ${write.object} at ${write.timestamp}, ${gapMinutes} minutes after the first AWS token refresh (${refresh.timestamp})`;
  const verdict =
    exceedsTokenLifetime ?
      `past the ${EKS_TOKEN_LIFETIME_MINUTES}-minute EKS token lifetime and the API server's ${TOKEN_REVIEW_CACHE_MINUTES}-minute token review cache, so the refreshed token kept the deploy signed in.`
    : `not past the ${EKS_TOKEN_LIFETIME_MINUTES}-minute EKS token lifetime and the API server's ${TOKEN_REVIEW_CACHE_MINUTES}-minute token review cache, so this deploy doesn't prove token refresh. The fixture app needs a Kubernetes write later in the deploy.`;
  return {
    firstRefreshAt: refresh.timestamp,
    writeAt: write.timestamp,
    write: write.object,
    gapMinutes,
    exceedsTokenLifetime,
    report: `${timing}, ${verdict}`
  };
}
