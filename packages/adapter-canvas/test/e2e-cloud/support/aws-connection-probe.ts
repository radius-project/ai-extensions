import type { AwsCleanupCluster } from "./aws-cloud-cleanup.js";
import { deploymentNamespace } from "./deploy-journey.js";
import {
  asRecord,
  list,
  text,
  type AwsJourneyPorts
} from "./aws-journey-support.js";
import { describeError } from "./cloud-command-port.js";
import { NODE_POOL_LABEL } from "./aws-node-groups.js";
import {
  AWS_IAM_PROBE_RUN_TIMEOUT_MS,
  AWS_PROBE_CONNECT_TIMEOUT_SECONDS,
  AWS_PROBE_POLL_MS,
  AWS_PROBE_RUN_TIMEOUT_MS,
  AWS_PROBE_START_TIMEOUT_MS
} from "./aws-timeout-budget.js";

// The connection check: a probe pod on the default nodes must reach each
// managed service the app uses, and the same probe on the isolated node, which
// is outside the cluster security group, must time out. A probe is a
// Kubernetes Job in the app's namespace with the app's Radius labels, so the
// cleanup's label rule removes one a run leaves. It resolves names with the
// node's resolver (`dnsPolicy: Default`), because the isolated node can't
// reach CoreDNS, so only the TCP connect is what times out.
//
// With an app role probe, two more Jobs run on the default nodes. One runs as
// an app container's service account, so EKS Pod Identity gives it that
// container's app role, and makes real S3, OpenSearch, and Bedrock calls. The
// other runs as a container with no AWS connections, whose role the
// containers recipe makes deny-all, and must be denied.
//
// A probe that can't start, or a refused connection where a timeout is
// expected, fails the check: neither shows the network rule is missing.

export type ProbePool = "default" | "isolated";

export const ISOLATED_TAINT_KEY = "radius-e2e/isolated";
export const PROBE_RESULT_MARKER = "RADIUS_PROBE";

// How many probe Jobs run at once on each pool. The isolated pool is one
// t3.small with 8 free pod slots, so two waves of 4 fit even while the first
// wave's finished pods still hold theirs. The default pool is two t3.medium.
export const PROBE_POOL_CAPS: Readonly<Record<ProbePool, number>> = {
  default: 8,
  isolated: 4
};

// AWS CLI 2.43.7 on Amazon Linux 2023, with curl 8.21.0 (`--aws-sigv4` came
// in 7.75) and `aws bedrock-runtime converse` (2.15), for linux/amd64 and
// linux/arm64: public.ecr.aws/aws-cli/aws-cli:2.43.7.
export const AWS_APP_ROLE_PROBE_IMAGE =
  "public.ecr.aws/aws-cli/aws-cli@sha256:7c55c4b0a46756763006bc78766dcbcbb30f1642f26a5ec73b31af255bff12bd";

// Reasons a pod waits that mean it will never start on its own.
const CANNOT_START = new Set([
  "ErrImagePull",
  "ImagePullBackOff",
  "InvalidImageName",
  "CreateContainerConfigError",
  "CreateContainerError"
]);
// What the API server answers `kubectl logs` for a container that never ran.
const NEVER_STARTED = /container "[^"]*" in pod "[^"]*" is waiting to start.*/;
const IMAGE_DIGEST_PATTERN = /^[^\s@]+@sha256:[0-9a-f]{64}$/;
// A service account name is a DNS subdomain.
const SERVICE_ACCOUNT_PATTERN = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
const PROBE_TTL_SECONDS = 600;

// The probe's shell script. The host, port, and timeout arrive as positional
// arguments, never in the script text. It reports "untested" when it can't try
// the connect: the image lacks a tool, or the node's resolver can't resolve the
// name (a slow lookup that fails must never read as a TCP timeout). It
// resolves to an IPv4 address, as the IPv4 cluster reaches it (`getent hosts`
// may answer an IPv6 one), then connects to the address and tells a timeout
// from a refusal by how long the connect took, so it works with any `nc` that
// has `-z` and `-w`.
export const PROBE_SCRIPT = [
  'host="$1"; port="$2"; wait="$3"',
  "for tool in getent nc date; do",
  '  command -v "$tool" >/dev/null 2>&1 ||',
  `    { echo "${PROBE_RESULT_MARKER} untested: the probe image has no $tool"; exit 0; }`,
  "done",
  'address=$(getent ahostsv4 "$host" </dev/null)',
  'address="${address%%[[:space:]]*}"',
  'if [ -z "$address" ]; then',
  `  echo "${PROBE_RESULT_MARKER} untested: could not resolve $host"; exit 0`,
  "fi",
  "start=$(date +%s)",
  'error=$(nc -z -w "$wait" "$address" "$port" 2>&1 </dev/null)',
  "code=$?",
  "took=$(( $(date +%s) - start ))",
  `if [ "$code" -eq 0 ]; then echo "${PROBE_RESULT_MARKER} connected";`,
  `elif [ "$took" -ge "$wait" ]; then echo "${PROBE_RESULT_MARKER} timeout after \${took}s";`,
  `else echo "${PROBE_RESULT_MARKER} failed: exit $code after \${took}s: $error"; fi`
].join("\n");

// What both AWS probe scripts share. Each prints one result line per check in
// `$checks`: "<marker> <check> passed", or "denied:", "failed:", or
// "untested:" and a detail. A missing tool or an AWS CLI without the command
// is "untested". A call is "denied" only when the service itself refused the
// named operation: an AWS CLI error for a failure before the request, such as
// getting the role's credentials, can carry AccessDenied too, so those are
// checked first and are "failed", like the core AWS CLI error classifier.
const AWS_PROBE_HELPERS = [
  `report() { echo "${PROBE_RESULT_MARKER} $1 $2"; }`,
  'work="${TMPDIR:-/tmp}"',
  "for tool in aws tr cut cat; do",
  '  command -v "$tool" >/dev/null 2>&1 || {',
  '    for check in $checks; do report "$check" "untested: the probe image has no $tool"; done',
  "    exit 0",
  "  }",
  "done",
  "oneline() { printf '%s' \"$1\" | tr -s '\\r\\n\\t' '   ' | cut -c1-400; }",
  'call() { out=$(aws --cli-connect-timeout 5 --cli-read-timeout 15 "$@" 2>&1 </dev/null); }',
  "verdict() {",
  '  case "$2" in',
  '    *"Invalid choice"*) report "$1" "untested: $(oneline "$2")" ;;',
  '    *"Error when retrieving credentials"*|*"Unable to locate credentials"*|*"Partial credentials found"*|*"Error loading SSO Token"*|*"Error when retrieving token"*|*ExpiredToken*|*"Token has expired"*|*InvalidClientTokenId*|*UnrecognizedClientException*|*InvalidIdentityToken*|*"security token included in the request is"*)',
  '      report "$1" "failed: the probe got no working credentials: $(oneline "$2")" ;;',
  '    *"An error occurred (AccessDenied) when calling the $3 operation"*|*"An error occurred (AccessDeniedException) when calling the $3 operation"*)',
  '      report "$1" "denied: $(oneline "$2")" ;;',
  '    *) report "$1" "failed: $(oneline "$2")" ;;',
  "  esac",
  "}"
];

// The app role probe. Every value arrives as a positional argument, and each
// call goes to the endpoint the app's connection renders. S3 writes an object,
// reads it back, and lists it, then deletes it and checks it is gone, unless
// the last argument is "keep". Files go to $TMPDIR. OpenSearch takes the
// role's credentials from the AWS CLI and signs with curl, which reads them
// from stdin rather than its arguments. Bedrock answers one short Converse
// call.
export const APP_ROLE_PROBE_SCRIPT = [
  'run="$1"; key="$2"; bucket="$3"; s3_region="$4"; s3_endpoint="$5"; search_endpoint="$6"; search_region="$7"; model="$8"; model_region="$9"; model_endpoint="${10}"; keep="${11}"',
  'checks="s3 search models"',
  ...AWS_PROBE_HELPERS,
  "s3_list() {",
  '  call s3api list-objects-v2 --bucket "$bucket" --prefix "$key" --query "Contents[].Key" --output text --region "$s3_region" --endpoint-url "$s3_endpoint"',
  "}",
  "check_s3() {",
  '  printf \'radius cloud e2e probe %s\\n\' "$run" >"$work/probe-put" ||',
  '    { report s3 "untested: could not write $work/probe-put"; return; }',
  '  call s3api put-object --bucket "$bucket" --key "$key" --body "$work/probe-put" --region "$s3_region" --endpoint-url "$s3_endpoint" ||',
  '    { verdict s3 "put-object $key: $out" PutObject; return; }',
  '  call s3api get-object --bucket "$bucket" --key "$key" --region "$s3_region" --endpoint-url "$s3_endpoint" "$work/probe-got" ||',
  '    { verdict s3 "get-object $key: $out" GetObject; return; }',
  // Command substitution strips trailing newlines, so each read ends with a
  // sentinel and the comparison sees every byte.
  '  [ "$(cat "$work/probe-got"; echo .)" = "$(cat "$work/probe-put"; echo .)" ] ||',
  '    { report s3 "failed: get-object $key returned other bytes than put-object wrote"; return; }',
  '  s3_list || { verdict s3 "list-objects-v2: $out" ListObjectsV2; return; }',
  '  case "$out" in',
  '    *"$key"*) ;;',
  '    *) report s3 "failed: list-objects-v2 did not return $key: $(oneline "$out")"; return ;;',
  "  esac",
  '  if [ "$keep" = keep ]; then report s3 passed; return; fi',
  '  call s3api delete-object --bucket "$bucket" --key "$key" --region "$s3_region" --endpoint-url "$s3_endpoint" ||',
  '    { verdict s3 "delete-object $key: $out" DeleteObject; return; }',
  '  s3_list || { verdict s3 "list-objects-v2 after delete-object $key: $out" ListObjectsV2; return; }',
  '  case "$out" in',
  '    *"$key"*) report s3 "failed: list-objects-v2 still returned $key after delete-object"; return ;;',
  "  esac",
  "  report s3 passed",
  "}",
  "signed() {",
  '  status=$(printf \'user = "%s:%s"\\nheader = "x-amz-security-token: %s"\\n\' "$key_id" "$secret" "$token" |',
  '    curl --config - --silent --show-error --max-time 20 --aws-sigv4 "aws:amz:$search_region:es" \\',
  '      --request "$1" --header "Content-Type: application/json" ${3:+--data-binary "$3"} \\',
  '      --output "$work/search-body" --write-out "%{http_code}" "$search_endpoint$2" 2>"$work/search-error")',
  "  code=$?",
  '  if [ "$code" -ne 0 ]; then',
  '    error=$(cat "$work/search-error")',
  '    case "$error" in',
  '      *"is unknown"*) report search "untested: curl can\'t sign the request: $(oneline "$error")" ;;',
  '      *) report search "failed: $1 $2: curl exit $code: $(oneline "$error")" ;;',
  "    esac",
  "    return 1",
  "  fi",
  '  case "$status" in',
  "    2??) return 0 ;;",
  // OpenSearch answers 403 for a bad signature or token too, so only its
  // authorization refusal is a denial.
  '    403) body=$(cat "$work/search-body")',
  '      case "$body" in',
  '        *"is not authorized to perform"*) report search "denied: $1 $2 returned 403: $(oneline "$body")" ;;',
  '        *) report search "failed: $1 $2 returned 403 without refusing the role: $(oneline "$body")" ;;',
  "      esac ;;",
  '    *) report search "failed: $1 $2 returned $status: $(oneline "$(cat "$work/search-body")")" ;;',
  "  esac",
  "  return 1",
  "}",
  "check_search() {",
  '  command -v curl >/dev/null 2>&1 || { report search "untested: the probe image has no curl"; return; }',
  "  call configure export-credentials --format env-no-export ||",
  '    { verdict search "export-credentials: $out"; return; }',
  "  key_id=; secret=; token=",
  "  while IFS= read -r line; do",
  '    case "$line" in',
  '      AWS_ACCESS_KEY_ID=*) key_id="${line#*=}" ;;',
  '      AWS_SECRET_ACCESS_KEY=*) secret="${line#*=}" ;;',
  '      AWS_SESSION_TOKEN=*) token="${line#*=}" ;;',
  "    esac",
  "  done <<EOF",
  "$out",
  "EOF",
  '  [ -n "$key_id" ] && [ -n "$secret" ] && [ -n "$token" ] ||',
  '    { report search "failed: export-credentials gave no temporary credentials"; return; }',
  "  signed GET /_cluster/health || return",
  '  signed PUT /cloud-e2e-probe/_doc/1 "{\\"run\\":\\"$run\\"}" || return',
  "  report search passed",
  "}",
  "check_models() {",
  '  call bedrock-runtime converse --model-id "$model" --messages \'[{"role":"user","content":[{"text":"Reply with OK."}]}]\' --inference-config maxTokens=8 --region "$model_region" --endpoint-url "$model_endpoint" ||',
  '    { verdict models "converse: $out" Converse; return; }',
  '  case "$out" in',
  "    *stopReason*) report models passed ;;",
  '    *) report models "failed: converse gave no stopReason: $(oneline "$out")" ;;',
  "  esac",
  "}",
  "check_s3",
  "check_search",
  "check_models"
].join("\n");

// The deny-all probe: the bucket, region, and endpoint arrive as positional
// arguments. It passes only when S3 itself refuses ListObjectsV2.
export const DENY_ALL_PROBE_SCRIPT = [
  'bucket="$1"; region="$2"; endpoint="$3"',
  'checks="s3-denied"',
  ...AWS_PROBE_HELPERS,
  'if call s3api list-objects-v2 --bucket "$bucket" --max-items 1 --region "$region" --endpoint-url "$endpoint"; then',
  "  report s3-denied passed",
  "else",
  '  verdict s3-denied "list-objects-v2: $out" ListObjectsV2',
  "fi"
].join("\n");

/** One managed service the app reaches, as one row of the check. */
export interface ManagedServiceEndpoint {
  // The Radius resource type, such as Radius.Data/mySqlDatabases.
  readonly type: string;
  readonly name: string;
  readonly host: string;
  readonly port: number;
}

/** The S3 bucket an app container's objectStorage connection names. */
export interface StorageTarget {
  readonly bucket: string;
  readonly endpoint: string;
  readonly region: string;
}

/** The OpenSearch domain an app container's search connection names. */
export interface SearchTarget {
  readonly host: string;
  // The rendered endpoint's origin, `https://<host>[:<port>]`.
  readonly endpoint: string;
  readonly region: string;
}

/** The Bedrock model an app container's models connection names. */
export interface ModelsTarget {
  readonly model: string;
  readonly endpoint: string;
  readonly region: string;
}

export interface AppRoleProbeInput {
  // Pinned by digest, with AWS CLI 2.15 or later and curl 7.75 or later, such
  // as AWS_APP_ROLE_PROBE_IMAGE.
  readonly image: string;
  // The app container's service account, `radius-app-<container>`, whose Pod
  // Identity association gives the probe that container's app role.
  readonly serviceAccount: string;
  // The service account of a container with no AWS connections, whose role
  // the containers recipe makes deny-all.
  readonly denyAllServiceAccount: string;
  readonly storage: StorageTarget;
  readonly search: SearchTarget;
  readonly models: ModelsTarget;
  // Leaves the probe's object in the bucket, for the case whose app delete a
  // bucket with objects fails. Without it, the probe deletes the object and
  // checks it is gone.
  readonly keepObject?: boolean;
}

export interface ConnectionProbeJob {
  readonly apiVersion: "batch/v1";
  readonly kind: "Job";
  readonly metadata: {
    readonly name: string;
    readonly namespace: string;
    readonly labels: Readonly<Record<string, string>>;
  };
  readonly spec: Readonly<Record<string, unknown>>;
}

export interface AwsProbeKubernetes {
  createJob(cluster: AwsCleanupCluster, job: ConnectionProbeJob): Promise<void>;
  // `kubectl get pods --selector batch.kubernetes.io/job-name=<job> -o json`.
  listJobPods(
    cluster: AwsCleanupCluster,
    namespace: string,
    job: string
  ): Promise<unknown>;
  readPodLog(
    cluster: AwsCleanupCluster,
    namespace: string,
    pod: string
  ): Promise<string>;
  // Deletes the Job and, in the background, its pods.
  deleteJob(
    cluster: AwsCleanupCluster,
    namespace: string,
    job: string
  ): Promise<void>;
}

export interface ConnectionProbeInput {
  readonly cluster: AwsCleanupCluster;
  // The environment's namespace, where Radius renders the app.
  readonly namespace: string;
  readonly application: string;
  readonly environment: string;
  // Pinned by digest. It needs `getent` with `ahostsv4` (glibc or musl, as in
  // Alpine; BusyBox has none), `nc` with `-z` and `-w`, and `date`.
  readonly image: string;
  // Makes the Job names unique to the run.
  readonly runId: string;
  readonly services: readonly ManagedServiceEndpoint[];
  // Adds the app role and deny-all probes.
  readonly appRole?: AppRoleProbeInput;
}

export type ProbeOutcome =
  | { readonly kind: "connected" }
  | { readonly kind: "timeout"; readonly detail: string }
  | { readonly kind: "failed"; readonly detail: string }
  // The probe ran but never tried the connect.
  | { readonly kind: "untested"; readonly detail: string }
  | { readonly kind: "cannot-start"; readonly detail: string };

/** How one AWS call of an app role or deny-all probe ended. */
export type AwsCallOutcome =
  | { readonly kind: "passed" }
  | { readonly kind: "denied"; readonly detail: string }
  | { readonly kind: "failed"; readonly detail: string }
  // The probe ran but never made the call.
  | { readonly kind: "untested"; readonly detail: string }
  | { readonly kind: "cannot-start"; readonly detail: string };

export interface ConnectionRow {
  readonly service: string;
  readonly pool: ProbePool;
  readonly outcome: ProbeOutcome["kind"] | AwsCallOutcome["kind"];
  readonly passed: boolean;
  readonly message: string;
}

export interface ConnectionCheck {
  readonly rows: ConnectionRow[];
  // Empty when every row passed and every probe was deleted.
  readonly failures: string[];
}

export function describeService(service: ManagedServiceEndpoint): string {
  return `${service.type} ${service.name} at ${service.host}:${service.port}`;
}

function probeRunId(runId: string): string {
  const id = runId.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!id) throw new Error("A probe needs a run ID with a letter or digit.");
  return id;
}

/** A Job name Kubernetes accepts: lowercase, at most 63 characters. */
export function probeJobName(
  runId: string,
  pool: ProbePool,
  index: number
): string {
  return `radius-probe-${pool}-${index}-${probeRunId(runId)}`.slice(0, 63);
}

/** The name of the app role or deny-all probe's Job. */
export function awsProbeJobName(
  runId: string,
  probe: "app-role" | "deny-all"
): string {
  return `radius-probe-${probe}-${probeRunId(runId)}`.slice(0, 63);
}

/** The key of the object the app role probe writes to the bucket. */
export function probeObjectKey(runId: string): string {
  return `cloud-e2e/probe-${probeRunId(runId)}.txt`;
}

function requireDigest(image: string): void {
  if (!IMAGE_DIGEST_PATTERN.test(image))
    throw new Error(
      `The probe image must be pinned by digest (name@sha256:<64 hex>); got "${image}".`
    );
}

const PROBE_SECURITY_CONTEXT = {
  allowPrivilegeEscalation: false,
  readOnlyRootFilesystem: true,
  runAsNonRoot: true,
  runAsUser: 65534,
  capabilities: { drop: ["ALL"] }
};

function probeJob(input: {
  readonly name: string;
  readonly namespace: string;
  readonly application: string;
  readonly environment: string;
  readonly pool: ProbePool;
  // The `radius-e2e/probe` label: the pool, or the AWS probe's kind.
  readonly probe: string;
  readonly runTimeoutMs: number;
  readonly pod: Readonly<Record<string, unknown>>;
  readonly container: Readonly<Record<string, unknown>>;
}): ConnectionProbeJob {
  const labels = {
    "radapp.io/application": input.application,
    "radapp.io/environment": input.environment,
    "radius-e2e/probe": input.probe
  };
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: {
      name: input.name,
      namespace: deploymentNamespace(input.namespace),
      labels
    },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds:
        (AWS_PROBE_START_TIMEOUT_MS + input.runTimeoutMs) / 1000,
      ttlSecondsAfterFinished: PROBE_TTL_SECONDS,
      template: {
        metadata: { labels },
        spec: {
          restartPolicy: "Never",
          dnsPolicy: "Default",
          automountServiceAccountToken: false,
          nodeSelector: { [NODE_POOL_LABEL]: input.pool },
          tolerations:
            input.pool === "isolated" ?
              [
                {
                  key: ISOLATED_TAINT_KEY,
                  operator: "Equal",
                  value: "true",
                  effect: "NoSchedule"
                }
              ]
            : [],
          ...input.pod,
          containers: [
            {
              name: "probe",
              ...input.container,
              securityContext: PROBE_SECURITY_CONTEXT
            }
          ]
        }
      }
    }
  };
}

export function connectionProbeJob(input: {
  readonly name: string;
  readonly namespace: string;
  readonly application: string;
  readonly environment: string;
  readonly pool: ProbePool;
  readonly image: string;
  readonly service: ManagedServiceEndpoint;
}): ConnectionProbeJob {
  requireDigest(input.image);
  const { port } = input.service;
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error(`${describeService(input.service)} has no valid port.`);
  return probeJob({
    ...input,
    probe: input.pool,
    runTimeoutMs: AWS_PROBE_RUN_TIMEOUT_MS,
    pod: {},
    container: {
      image: input.image,
      command: [
        "/bin/sh",
        "-c",
        PROBE_SCRIPT,
        "probe",
        input.service.host,
        String(port),
        String(AWS_PROBE_CONNECT_TIMEOUT_SECONDS)
      ],
      resources: {
        requests: { cpu: "10m", memory: "16Mi" },
        limits: { memory: "64Mi" }
      }
    }
  });
}

/**
 * A Job on the default nodes that runs `script` as `serviceAccount`, so EKS
 * Pod Identity gives it that account's role. The AWS CLI writes to HOME and
 * the temporary directory, so both are an emptyDir, and the root filesystem
 * stays read-only.
 */
export function awsProbeJob(input: {
  readonly name: string;
  readonly namespace: string;
  readonly application: string;
  readonly environment: string;
  readonly probe: "app-role" | "deny-all";
  readonly image: string;
  readonly serviceAccount: string;
  readonly script: string;
  readonly args: readonly string[];
}): ConnectionProbeJob {
  requireDigest(input.image);
  if (!SERVICE_ACCOUNT_PATTERN.test(input.serviceAccount))
    throw new Error(
      `The ${input.probe} probe needs a Kubernetes service account name; got "${input.serviceAccount}".`
    );
  const empty = input.args.findIndex((arg) => arg.trim() === "");
  if (empty >= 0)
    throw new Error(
      `The ${input.probe} probe's argument ${empty + 1} is empty.`
    );
  return probeJob({
    ...input,
    pool: "default",
    runTimeoutMs: AWS_IAM_PROBE_RUN_TIMEOUT_MS,
    pod: {
      serviceAccountName: input.serviceAccount,
      volumes: [{ name: "tmp", emptyDir: { sizeLimit: "16Mi" } }]
    },
    container: {
      image: input.image,
      command: ["/bin/sh", "-c", input.script, "probe", ...input.args],
      env: [
        { name: "HOME", value: "/tmp" },
        { name: "TMPDIR", value: "/tmp" },
        { name: "AWS_PAGER", value: "" },
        { name: "AWS_RETRY_MODE", value: "standard" },
        { name: "AWS_MAX_ATTEMPTS", value: "2" },
        // Only Pod Identity may answer, never the node's instance role.
        { name: "AWS_EC2_METADATA_DISABLED", value: "true" }
      ],
      volumeMounts: [{ name: "tmp", mountPath: "/tmp" }],
      resources: {
        requests: { cpu: "50m", memory: "64Mi" },
        limits: { memory: "256Mi" }
      }
    }
  });
}

function lastMarkedLine(log: string, prefix: string): string | null {
  const line = log
    .split(/\r?\n/)
    .reverse()
    .find((item) => item.startsWith(prefix));
  return line === undefined ? null : line.slice(prefix.length).trim();
}

/** The probe's result line, or null when it printed none. */
export function parseProbeOutcome(log: string): ProbeOutcome | null {
  const result = lastMarkedLine(log, `${PROBE_RESULT_MARKER} `);
  if (result === null) return null;
  if (result === "connected") return { kind: "connected" };
  if (result.startsWith("timeout")) return { kind: "timeout", detail: result };
  if (result.startsWith("untested:"))
    return { kind: "untested", detail: result.replace(/^untested:\s*/, "") };
  return { kind: "failed", detail: result.replace(/^failed:\s*/, "") };
}

/** One check's result line of an AWS probe, or null when it printed none. */
export function parseAwsCallOutcome(
  log: string,
  check: string
): AwsCallOutcome | null {
  const result = lastMarkedLine(log, `${PROBE_RESULT_MARKER} ${check} `);
  if (result === null) return null;
  if (result === "passed") return { kind: "passed" };
  for (const kind of ["denied", "untested"] as const)
    if (result.startsWith(`${kind}:`))
      return { kind, detail: result.slice(kind.length + 1).trim() };
  return { kind: "failed", detail: result.replace(/^failed:\s*/, "") };
}

interface ProbePod {
  readonly name: string;
  readonly phase: string;
  readonly waitingReason: string;
  readonly waiting: string;
  readonly unschedulable: string;
}

function readPods(payload: unknown): ProbePod[] {
  const items = asRecord(payload)?.items;
  if (!Array.isArray(items))
    throw new Error("kubectl get pods did not return an items list.");
  return items.map((entry) => {
    const pod = asRecord(entry);
    const status = asRecord(pod?.status);
    const waiting = list(status?.containerStatuses)
      .map((item) => asRecord(asRecord(asRecord(item)?.state)?.waiting))
      .find((item) => item !== null);
    const scheduled = list(status?.conditions)
      .map(asRecord)
      .find((item) => item?.type === "PodScheduled" && item.status === "False");
    return {
      name: text(asRecord(pod?.metadata)?.name),
      phase: text(status?.phase),
      waitingReason: text(waiting?.reason),
      waiting:
        waiting ?
          [text(waiting.reason), text(waiting.message)]
            .filter(Boolean)
            .join(": ")
        : "",
      unschedulable:
        scheduled ?
          [text(scheduled.reason), text(scheduled.message)]
            .filter(Boolean)
            .join(": ")
        : ""
    };
  });
}

// How a probe's pod ended: with a log to read, or without running.
type PodEnd =
  | {
      readonly kind: "finished";
      readonly log: string;
      // "succeeded" or "failed".
      readonly ended: string;
    }
  | { readonly kind: "cannot-start"; readonly detail: string }
  | { readonly kind: "untested"; readonly detail: string };

type ProbePorts = Pick<AwsJourneyPorts, "sleep" | "now"> & {
  readonly kubernetes: AwsProbeKubernetes;
};

// Null when the check stopped while it waited.
async function waitForJob(
  ports: ProbePorts,
  cluster: AwsCleanupCluster,
  namespace: string,
  job: string,
  runTimeoutMs: number,
  stopped: () => boolean
): Promise<PodEnd | null> {
  const startBy = ports.now() + AWS_PROBE_START_TIMEOUT_MS;
  const finishBy = startBy + runTimeoutMs;
  const startMinutes = AWS_PROBE_START_TIMEOUT_MS / 60_000;
  while (!stopped()) {
    const [pod] = readPods(
      await ports.kubernetes.listJobPods(cluster, namespace, job)
    );
    const late = ports.now() >= startBy;
    if (!pod) {
      if (late)
        return {
          kind: "cannot-start",
          detail: `the Job made no pod in ${startMinutes} minutes`
        };
    } else if (pod.phase === "Succeeded" || pod.phase === "Failed") {
      const ended = pod.phase.toLowerCase();
      try {
        const log = await ports.kubernetes.readPodLog(
          cluster,
          namespace,
          pod.name
        );
        return { kind: "finished", log, ended };
      } catch (error) {
        // A pod that ended before its container started, such as one the
        // Job's deadline stopped while it pulled the image, has no log.
        const waiting = NEVER_STARTED.exec(describeError(error));
        if (!waiting) throw error;
        return {
          kind: "cannot-start",
          detail: `pod ${pod.name} ${ended} before its container started (${waiting[0]})`
        };
      }
    } else if (pod.phase === "Pending" || pod.phase === "") {
      if (CANNOT_START.has(pod.waitingReason))
        return { kind: "cannot-start", detail: pod.waiting };
      if (late)
        return {
          kind: "cannot-start",
          detail: `pod ${pod.name} was still Pending after ${startMinutes} minutes (${pod.unschedulable || pod.waiting || "no reason given"})`
        };
    } else if (ports.now() >= finishBy) {
      return {
        kind: "untested",
        detail: `pod ${pod.name} was still ${pod.phase} after ${(AWS_PROBE_START_TIMEOUT_MS + runTimeoutMs) / 60_000} minutes`
      };
    }
    await ports.sleep(AWS_PROBE_POLL_MS);
  }
  return null;
}

function logTail(log: string): string {
  return log.trim().slice(-300) || "(no output)";
}

function tcpOutcome(end: PodEnd): ProbeOutcome {
  if (end.kind !== "finished") return end;
  return (
    parseProbeOutcome(end.log) ?? {
      kind: "untested",
      detail: `the probe ${end.ended} without a result: ${logTail(end.log)}`
    }
  );
}

function awsCallOutcome(end: PodEnd, check: string): AwsCallOutcome {
  if (end.kind !== "finished") return end;
  return (
    parseAwsCallOutcome(end.log, check) ?? {
      kind: "untested",
      detail: `the probe ${end.ended} without a result for ${check}: ${logTail(end.log)}`
    }
  );
}

function judge(
  service: ManagedServiceEndpoint,
  pool: ProbePool,
  outcome: ProbeOutcome
): ConnectionRow {
  const target = describeService(service);
  const row = (passed: boolean, message: string): ConnectionRow => ({
    service: target,
    pool,
    outcome: outcome.kind,
    passed,
    message
  });
  if (outcome.kind === "cannot-start")
    return row(
      false,
      `The ${pool} probe for ${target} couldn't start: ${outcome.detail}. A probe that never ran proves nothing about the network.`
    );
  if (outcome.kind === "untested")
    return row(
      false,
      `The ${pool} probe for ${target} didn't test the connection: ${outcome.detail}. A probe that never tried to connect proves nothing about the network.`
    );
  if (pool === "default")
    return outcome.kind === "connected" ?
        row(true, `The default nodes connected to ${target}.`)
      : row(
          false,
          `The default nodes couldn't connect to ${target}: ${outcome.detail}. The app's pods can't reach the service either.`
        );
  if (outcome.kind === "timeout")
    return row(
      true,
      `The isolated node timed out connecting to ${target}, as it should.`
    );
  return outcome.kind === "connected" ?
      row(
        false,
        `The isolated node connected to ${target}, so it no longer tests a missing network rule. Check that the isolated node group's launch template keeps its own security group (step 2 of the AWS setup in docs/eng/CLOUD_E2E_RUNBOOK.md).`
      )
    : row(
        false,
        `The isolated node got "${outcome.detail}" from ${target} instead of a timeout, so it didn't test a missing network rule.`
      );
}

function judgeAppRole(
  target: string,
  serviceAccount: string,
  passedMessage: string,
  outcome: AwsCallOutcome
): ConnectionRow {
  const row = (passed: boolean, message: string): ConnectionRow => ({
    service: `${target} as ${serviceAccount}`,
    pool: "default",
    outcome: outcome.kind,
    passed,
    message
  });
  switch (outcome.kind) {
    case "passed":
      return row(true, passedMessage);
    case "denied":
      return row(
        false,
        `The app role of ${serviceAccount} is denied ${target}: ${outcome.detail}. The containers recipe didn't grant the connection, which is what a Radius edge without the types of radius-project/ai-extensions#1373 does.`
      );
    case "failed":
      return row(
        false,
        `The app role of ${serviceAccount} couldn't use ${target}: ${outcome.detail}.`
      );
    case "untested":
      return row(
        false,
        `The app role probe didn't test ${target}: ${outcome.detail}. A probe that never made the call proves nothing about the app role.`
      );
    case "cannot-start":
      return row(
        false,
        `The app role probe for ${target} couldn't start: ${outcome.detail}. A probe that never ran proves nothing about the app role.`
      );
  }
}

function judgeDenyAll(
  target: string,
  serviceAccount: string,
  outcome: AwsCallOutcome
): ConnectionRow {
  const row = (passed: boolean, message: string): ConnectionRow => ({
    service: `${target} as ${serviceAccount}`,
    pool: "default",
    outcome: outcome.kind,
    passed,
    message
  });
  switch (outcome.kind) {
    case "denied":
      return row(
        true,
        `The role of ${serviceAccount}, which has no AWS connections, was denied listing ${target}, as it should be.`
      );
    case "passed":
      return row(
        false,
        `The role of ${serviceAccount}, which has no AWS connections, listed ${target}, so a container's AWS access doesn't come only from its connections.`
      );
    case "failed":
      return row(
        false,
        `The deny-all probe as ${serviceAccount} got "${outcome.detail}" from ${target} instead of AccessDenied, so it didn't test the deny-all role.`
      );
    case "untested":
      return row(
        false,
        `The deny-all probe as ${serviceAccount} didn't test ${target}: ${outcome.detail}. A probe that never made the call proves nothing about the deny-all role.`
      );
    case "cannot-start":
      return row(
        false,
        `The deny-all probe as ${serviceAccount} couldn't start: ${outcome.detail}. A probe that never ran proves nothing about the deny-all role.`
      );
  }
}

// One Job of the check, and how its end becomes rows.
interface PlannedProbe {
  readonly pool: ProbePool;
  readonly job: ConnectionProbeJob;
  readonly runTimeoutMs: number;
  readonly rows: (end: PodEnd) => ConnectionRow[];
}

function awsProbes(
  input: ConnectionProbeInput,
  appRole: AppRoleProbeInput,
  namespace: string
): PlannedProbe[] {
  const { storage, search, models, serviceAccount } = appRole;
  const keep = appRole.keepObject === true;
  const key = probeObjectKey(input.runId);
  const bucket = `S3 bucket ${storage.bucket}`;
  const domain = `OpenSearch domain ${search.host}`;
  const model = `Bedrock model ${models.model} in ${models.region}`;
  const common = {
    namespace,
    application: input.application,
    environment: input.environment,
    image: appRole.image
  };
  const checks = [
    {
      check: "s3",
      target: bucket,
      passed:
        keep ?
          `The app role of ${serviceAccount} wrote, read, and listed ${key} in ${bucket}, and left it there.`
        : `The app role of ${serviceAccount} wrote, read, listed, and deleted ${key} in ${bucket}.`
    },
    {
      check: "search",
      target: domain,
      passed: `The app role of ${serviceAccount} read the cluster health of ${domain} and wrote a document to it.`
    },
    {
      check: "models",
      target: model,
      passed: `The app role of ${serviceAccount} called Converse on ${model}.`
    }
  ];
  return [
    {
      pool: "default",
      runTimeoutMs: AWS_IAM_PROBE_RUN_TIMEOUT_MS,
      job: awsProbeJob({
        ...common,
        name: awsProbeJobName(input.runId, "app-role"),
        probe: "app-role",
        serviceAccount,
        script: APP_ROLE_PROBE_SCRIPT,
        args: [
          probeRunId(input.runId),
          key,
          storage.bucket,
          storage.region,
          storage.endpoint,
          search.endpoint,
          search.region,
          models.model,
          models.region,
          models.endpoint,
          keep ? "keep" : "delete"
        ]
      }),
      rows: (end) =>
        checks.map((item) =>
          judgeAppRole(
            item.target,
            serviceAccount,
            item.passed,
            awsCallOutcome(end, item.check)
          )
        )
    },
    {
      pool: "default",
      runTimeoutMs: AWS_IAM_PROBE_RUN_TIMEOUT_MS,
      job: awsProbeJob({
        ...common,
        name: awsProbeJobName(input.runId, "deny-all"),
        probe: "deny-all",
        serviceAccount: appRole.denyAllServiceAccount,
        script: DENY_ALL_PROBE_SCRIPT,
        args: [storage.bucket, storage.region, storage.endpoint]
      }),
      rows: (end) => [
        judgeDenyAll(
          bucket,
          appRole.denyAllServiceAccount,
          awsCallOutcome(end, "s3-denied")
        )
      ]
    }
  ];
}

// Runs `work` on each item, at most `cap` at a time, and takes no new item
// once `stopped` is true. `work` must not throw.
async function runCapped<T>(
  items: readonly T[],
  cap: number,
  work: (item: T) => Promise<void>,
  stopped: () => boolean
): Promise<void> {
  let next = 0;
  const worker = async () => {
    for (let item = items[next]; item !== undefined && !stopped();) {
      next += 1;
      await work(item);
      item = items[next];
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(cap, items.length) }, worker)
  );
}

/**
 * Probe every managed service from the default nodes and from the isolated
 * node, and with `appRole`, the app role and deny-all calls from the default
 * nodes. The Jobs run at the same time, at most PROBE_POOL_CAPS per pool.
 * Every Job is deleted at the end, also when a probe or a read fails; a failed
 * read stops the check and starts no more Jobs.
 */
export async function runConnectionCheck(
  ports: ProbePorts,
  input: ConnectionProbeInput
): Promise<ConnectionCheck> {
  if (input.services.length === 0)
    throw new Error("The connection check needs at least one managed service.");
  const namespace = deploymentNamespace(input.namespace);
  // Every manifest is built first, so a bad input creates no Job.
  const probes: PlannedProbe[] = [
    ...input.services.flatMap((service, index) =>
      (["default", "isolated"] as const).map((pool): PlannedProbe => ({
        pool,
        runTimeoutMs: AWS_PROBE_RUN_TIMEOUT_MS,
        job: connectionProbeJob({
          name: probeJobName(input.runId, pool, index),
          namespace,
          application: input.application,
          environment: input.environment,
          pool,
          image: input.image,
          service
        }),
        rows: (end) => [judge(service, pool, tcpOutcome(end))]
      }))
    ),
    ...(input.appRole ? awsProbes(input, input.appRole, namespace) : [])
  ];
  const results: ConnectionRow[][] = probes.map(() => []);
  const created: string[] = [];
  const state: { thrown?: { readonly error: unknown } } = {};
  const stopped = () => state.thrown !== undefined;
  const run = async ({
    probe,
    index
  }: {
    probe: PlannedProbe;
    index: number;
  }) => {
    const { job } = probe;
    created.push(job.metadata.name);
    try {
      // A Job Kubernetes refused is a probe that can't start. A failed read
      // while it runs stops the check.
      const end = await ports.kubernetes.createJob(input.cluster, job).then(
        () =>
          waitForJob(
            ports,
            input.cluster,
            namespace,
            job.metadata.name,
            probe.runTimeoutMs,
            stopped
          ),
        (error: unknown): PodEnd => ({
          kind: "cannot-start",
          detail: `creating Job ${job.metadata.name} failed: ${describeError(error)}`
        })
      );
      if (end) results[index] = probe.rows(end);
    } catch (error) {
      state.thrown ??= { error };
    }
  };
  const planned = probes.map((probe, index) => ({ probe, index }));
  await Promise.all(
    (["default", "isolated"] as const).map((pool) =>
      runCapped(
        // The longest probes start first, so they don't run in a last wave.
        planned
          .filter((item) => item.probe.pool === pool)
          .sort((a, b) => b.probe.runTimeoutMs - a.probe.runTimeoutMs),
        PROBE_POOL_CAPS[pool],
        run,
        stopped
      )
    )
  );
  const kept = (
    await Promise.all(
      created.map(async (name) => {
        try {
          await ports.kubernetes.deleteJob(input.cluster, namespace, name);
          return null;
        } catch (error) {
          return `Deleting probe Job ${namespace}/${name} failed: ${describeError(error)}. The cleanup workflow removes it by its Radius labels.`;
        }
      })
    )
  ).filter((message): message is string => message !== null);
  if (state.thrown)
    throw new Error(
      [
        `The connection check stopped: ${describeError(state.thrown.error)}`,
        ...kept
      ].join(" "),
      { cause: state.thrown.error }
    );
  const rows = results.flat();
  return {
    rows,
    failures: [
      ...rows.filter((row) => !row.passed).map((row) => row.message),
      ...kept
    ]
  };
}
