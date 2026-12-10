import {
  DELETE_APP_DISPATCHER_FILE,
  DELETE_ENV_AZURE_FILE,
  DELETE_ENV_DISPATCHER_FILE,
  DELETE_RADIUS_REF,
  RADIUS_WORKFLOW_DIR,
  RADIUS_WORKFLOW_REPO
} from "@radius-project/core";
import { parse } from "yaml";
import { renderDeleteWorkflowBundle } from "./delete-workflow-templates.js";

const sha = /^[0-9a-f]{40}$/u;
const workflowDir = ".github/workflows";
const releaseTag = /^radius-delete-workflows-[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/u;
const canonicalEnvironment = "radius-delete-bundle-default";

export async function resolveDeleteTemplateCommit(
  read: (path: string) => Promise<unknown>,
  ref = DELETE_RADIUS_REF
): Promise<string> {
  if (sha.test(ref)) return ref;
  const value = await read(
    `/repos/${RADIUS_WORKFLOW_REPO}/commits/${encodeURIComponent(ref)}`
  );
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("GitHub returned invalid application deletion evidence.");
  const commit = "sha" in value ? value.sha : undefined;
  if (typeof commit !== "string" || !sha.test(commit))
    throw new Error(
      "Could not resolve the trusted Radius delete templates to a commit."
    );
  return commit;
}

type BundleVariant = "azure" | "azure-aws";
type RevisionPorts = {
  read(path: string): Promise<unknown>;
  file(repo: string, path: string, commit: string): Promise<string | null>;
};
type BundleInput = {
  repo: string;
  sourceRevision: string;
  variant: BundleVariant;
};

export class ImmutableDeleteBundleError extends Error {
  constructor(
    readonly kind:
      "release-missing-or-inaccessible" | "invalid-or-unreadable-evidence",
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
  }
}

export function immutableDeleteBundleTag(
  sourceRevision: string,
  variant: BundleVariant
): string {
  if (!sha.test(sourceRevision))
    throw new Error(
      "Delete workflow verification requires a full Radius source commit."
    );
  if (variant !== "azure" && variant !== "azure-aws")
    throw new Error("Specify an Azure or Azure/AWS delete workflow bundle.");
  return `radius-delete-bundle-${sourceRevision}-${variant}`;
}

export async function renderImmutableDeleteBundle(
  environment: string,
  sourceRevision: string,
  variant: BundleVariant,
  file: RevisionPorts["file"]
): Promise<{ tag: string; workflows: Record<string, string> }> {
  const tag = immutableDeleteBundleTag(sourceRevision, variant);
  if (!/^[a-zA-Z0-9_. -]{1,255}$/u.test(environment))
    throw new Error(
      "The generated default environment must use letters, numbers, underscores, dots, spaces, or hyphens."
    );
  const workflows = await renderDeleteWorkflowBundle(
    environment,
    variant === "azure-aws",
    sourceRevision,
    async (name, revision) => {
      const body = await file(
        RADIUS_WORKFLOW_REPO,
        `${RADIUS_WORKFLOW_DIR}/${name}`,
        revision
      );
      if (!body)
        throw new Error(
          `The trusted delete workflow template ${name} is unavailable.`
        );
      return body;
    }
  );
  if (
    !workflows[DELETE_APP_DISPATCHER_FILE].includes(
      "      approved_provider:"
    ) ||
    !workflows[DELETE_ENV_DISPATCHER_FILE].includes(
      "EXPECTED_PROVIDER: ${{ inputs.expected_provider }}"
    ) ||
    !workflows[DELETE_ENV_DISPATCHER_FILE].includes(
      "expected_provider: ${{ inputs.expected_provider }}"
    ) ||
    !workflows[DELETE_ENV_AZURE_FILE].includes(
      "EXPECTED_PROVIDER: ${{ inputs.expected_provider }}"
    )
  )
    throw new Error(
      "The trusted delete dispatchers lack the required provider guards."
    );
  return { tag, workflows };
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(
      "GitHub returned malformed workflow verification evidence."
    );
  return Object.fromEntries(Object.entries(value));
}

function actionUses(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(actionUses);
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) =>
    key === "uses" ? [child] : actionUses(child)
  );
}

function normalizeWorkflow(name: string, text: string): string {
  const lf = text.replaceAll("\r\n", "\n");
  if (name !== DELETE_APP_DISPATCHER_FILE) return lf;
  const defaultValue = /^ {8}default: '([a-zA-Z0-9_.-]+)'$/m.exec(lf)?.[1];
  if (!defaultValue) return lf;
  return lf
    .replace(`        default: '${defaultValue}'`, "        default: '{{ENV}}'")
    .replaceAll(
      `\${{ inputs.environment || '${defaultValue}' }}`,
      "${{ inputs.environment || '{{ENV}}' }}"
    );
}

export function matchesApplicationDeleteWorkflow(
  name: string,
  actual: string,
  expected: string
): boolean {
  return normalizeWorkflow(name, actual) === normalizeWorkflow(name, expected);
}

// `expected` lists the workflow sets the release may hold, in order of
// preference. The release's dispatcher decides which set is verified.
export async function resolveApplicationDeleteRevision(
  repo: string,
  expected: readonly [
    Readonly<Record<string, string>>,
    ...Readonly<Record<string, string>>[]
  ],
  ports: RevisionPorts
): Promise<
  | { kind: "rollout" }
  | { kind: "verified"; ref: string; commit: string; workflowId: number }
> {
  const base = `/repos/${repo}`;
  let tag: string | undefined;
  for (let page = 1; page <= 10; page++) {
    const releases = await ports.read(
      `${base}/releases?per_page=100&page=${page}`
    );
    if (!Array.isArray(releases) || releases.length > 100)
      throw new Error("GitHub returned an invalid release inventory.");
    for (const release of releases) {
      const { tag_name, draft, immutable } = object(release);
      if (typeof tag_name !== "string" || typeof draft !== "boolean")
        throw new Error("GitHub returned invalid release metadata.");
      if (!draft && releaseTag.test(tag_name)) {
        if (typeof immutable !== "boolean")
          throw new Error(
            "GitHub did not report whether the delete workflow release is immutable."
          );
        if (immutable) {
          tag = tag_name;
          break;
        }
      }
    }
    if (tag) break;
    if (releases.length < 100) return { kind: "rollout" };
  }
  if (!tag)
    throw new Error("The delete workflow release inventory is incomplete.");

  const { ref, commit } = await readTag(base, tag, ports);
  const workflowId = await readRegistration(
    base,
    DELETE_APP_DISPATCHER_FILE,
    ports
  );
  const dispatcher =
    expected.length > 1 ?
      await ports.file(
        repo,
        `${workflowDir}/${DELETE_APP_DISPATCHER_FILE}`,
        commit
      )
    : null;
  const selected =
    expected.find(
      (set) =>
        dispatcher !== null &&
        typeof set[DELETE_APP_DISPATCHER_FILE] === "string" &&
        matchesApplicationDeleteWorkflow(
          DELETE_APP_DISPATCHER_FILE,
          dispatcher,
          set[DELETE_APP_DISPATCHER_FILE]
        )
    ) ?? expected[0];
  await verifyWorkflows(
    repo,
    commit,
    selected,
    [DELETE_APP_DISPATCHER_FILE],
    ports,
    matchesApplicationDeleteWorkflow
  );
  return { kind: "verified", ref, commit, workflowId };
}

function createBundleMatcher(): typeof matchesApplicationDeleteWorkflow {
  let bundleDefault: string | undefined;
  return (name, actual, expected) => {
    const content = actual.replaceAll("\r\n", "\n");
    const normalized = expected.replaceAll("\r\n", "\n");
    if (
      name !== DELETE_APP_DISPATCHER_FILE &&
      name !== DELETE_ENV_DISPATCHER_FILE
    )
      return content === normalized;
    const environment = /^ {8}default: '([a-zA-Z0-9_. -]{1,255})'$/m.exec(
      content
    )?.[1];
    if (
      !environment ||
      (bundleDefault !== undefined && environment !== bundleDefault)
    )
      return false;
    bundleDefault = environment;
    const rendered = normalized.replace(
      /^(\s*(?:default:|(?:environment|name): \$\{\{ inputs\.(?:environment_name \|\| inputs\.)?environment \|\|) ')radius-delete-bundle-default('(?: \}\})?)$/gm,
      (_match, prefix: string, suffix: string) =>
        `${prefix}${environment}${suffix}`
    );
    return content === rendered;
  };
}

function bundleRepository(repo: string): string {
  if (
    !/^[\w.-]+\/[\w.-]+$/u.test(repo) ||
    repo.split("/").some((part) => part === "." || part === "..")
  )
    throw new Error("Specify a GitHub repository as owner/repo.");
  return `/repos/${repo}`;
}

/**
 * Dispatch only the qualified ref and the selected numeric workflow ID.
 * Corroborate the resulting run's commit; head_branch alone is ambiguous.
 * The selected-account release reader returns null for HTTP 404 only.
 */
export async function resolveImmutableDeleteBundle(
  input: BundleInput,
  ports: RevisionPorts & { readRelease(path: string): Promise<unknown> }
): Promise<
  BundleInput & {
    ref: string;
    commit: string;
    workflowIds: { application: number; environment: number };
  }
> {
  const { repo, sourceRevision, variant } = input;
  const base = bundleRepository(repo);
  const tag = immutableDeleteBundleTag(sourceRevision, variant);
  try {
    const raw = await ports.readRelease(`${base}/releases/tags/${tag}`);
    if (raw === null)
      throw new ImmutableDeleteBundleError(
        "release-missing-or-inaccessible",
        `Delete workflow bundle release "${tag}" is missing or inaccessible to the selected GitHub account.`
      );
    const release = object(raw);
    if (
      release.tag_name !== tag ||
      release.draft !== false ||
      release.immutable !== true
    )
      throw new Error(
        "The exact delete workflow bundle release is not published and immutable."
      );
    const { ref, commit } = await readTag(base, tag, ports);
    const verified = await verifyDeleteBundleCommit(
      { ...input, commit },
      ports
    );
    return { ...verified, ref };
  } catch (error) {
    if (error instanceof ImmutableDeleteBundleError) throw error;
    throw new ImmutableDeleteBundleError(
      "invalid-or-unreadable-evidence",
      error instanceof Error ?
        error.message
      : "The delete workflow evidence could not be verified.",
      { cause: error }
    );
  }
}

/** Checks a candidate before publishing. Does not grant a dispatch ref. */
export async function verifyDeleteBundleCommit(
  input: BundleInput & { commit: string },
  ports: RevisionPorts
): Promise<
  BundleInput & {
    commit: string;
    workflowIds: { application: number; environment: number };
  }
> {
  const { repo, sourceRevision, variant, commit } = input;
  const base = bundleRepository(repo);
  if (!sha.test(commit))
    throw new Error("Specify the full deployment repository commit.");
  const { workflows: expected } = await renderImmutableDeleteBundle(
    canonicalEnvironment,
    sourceRevision,
    variant,
    ports.file
  );
  const [application, environment] = await Promise.all([
    readRegistration(base, DELETE_APP_DISPATCHER_FILE, ports),
    readRegistration(base, DELETE_ENV_DISPATCHER_FILE, ports)
  ]);
  await verifyWorkflows(
    repo,
    commit,
    expected,
    [DELETE_APP_DISPATCHER_FILE, DELETE_ENV_DISPATCHER_FILE],
    ports,
    createBundleMatcher()
  );
  return {
    repo,
    commit,
    sourceRevision,
    variant,
    workflowIds: { application, environment }
  };
}

/** Checks a draft and any already-created tag immediately before publication. */
export async function verifyDeleteBundleDraft(
  input: BundleInput & { commit: string; releaseId: string },
  ports: Pick<RevisionPorts, "read"> & {
    readTagRef(path: string): Promise<unknown>;
  }
): Promise<void> {
  const { repo, sourceRevision, variant, commit, releaseId } = input;
  const base = bundleRepository(repo);
  const tag = immutableDeleteBundleTag(sourceRevision, variant);
  if (!sha.test(commit))
    throw new Error("Specify the full deployment repository commit.");
  if (
    !/^[1-9][0-9]*$/u.test(releaseId) ||
    !Number.isSafeInteger(Number(releaseId))
  )
    throw new Error("Specify the numeric draft release ID.");
  const draft = object(await ports.read(`${base}/releases/${releaseId}`));
  if (
    draft.id !== Number(releaseId) ||
    draft.draft !== true ||
    draft.tag_name !== tag
  )
    throw new Error(
      "GitHub did not return the expected draft delete bundle release."
    );
  const tagPath = `${base}/git/ref/tags/${tag}`;
  const tagged = await ports.readTagRef(tagPath);
  // An existing tag wins over target_commitish when a draft is published.
  const target =
    tagged === null ?
      draft.target_commitish
    : (await readTag(base, tag, ports, tagged)).commit;
  if (target !== commit)
    throw new Error(
      "The draft delete bundle release does not target the verified workflow commit."
    );
}

async function readTag(
  base: string,
  tag: string,
  ports: Pick<RevisionPorts, "read">,
  knownRef?: unknown
) {
  const ref = `refs/tags/${tag}`;
  const tagged = object(
    knownRef ?? (await ports.read(`${base}/git/ref/tags/${tag}`))
  );
  if (tagged.ref !== ref)
    throw new Error("GitHub did not resolve the exact delete workflow tag.");
  let target = object(tagged.object);
  for (let hop = 0; target.type === "tag" && hop < 4; hop++) {
    if (typeof target.sha !== "string" || !sha.test(target.sha))
      throw new Error("The delete workflow tag has an invalid object ID.");
    const annotation = object(
      await ports.read(`${base}/git/tags/${target.sha}`)
    );
    if (annotation.sha !== target.sha)
      throw new Error("The delete workflow tag annotation does not match.");
    target = object(annotation.object);
  }
  if (
    target.type !== "commit" ||
    typeof target.sha !== "string" ||
    !sha.test(target.sha)
  )
    throw new Error("The delete workflow tag does not identify a full commit.");
  const commit = target.sha;
  return { ref, commit };
}

async function readRegistration(
  base: string,
  name: string,
  ports: RevisionPorts
) {
  const dispatcher = `${workflowDir}/${name}`;
  const workflow = object(
    await ports.read(`${base}/actions/workflows/${name}`)
  );
  const workflowId = workflow.id;
  if (
    workflow.path !== dispatcher ||
    workflow.state !== "active" ||
    typeof workflowId !== "number" ||
    !Number.isSafeInteger(workflowId) ||
    workflowId <= 0
  )
    throw new Error(
      "The delete dispatcher is not registered and active on the default branch."
    );
  const registration = object(
    await ports.read(`${base}/contents/${dispatcher}`)
  );
  if (registration.type !== "file" || registration.path !== dispatcher)
    throw new Error(
      "The delete dispatcher is missing from the default branch."
    );
  return workflowId;
}

async function verifyWorkflows(
  repo: string,
  commit: string,
  expected: Readonly<Record<string, string>>,
  dispatchers: readonly string[],
  ports: RevisionPorts,
  matches: typeof matchesApplicationDeleteWorkflow
): Promise<void> {
  const checked = new Set<string>();
  const workflowFiles = Object.keys(expected);
  if (!dispatchers.every((file) => Object.hasOwn(expected, file)))
    throw new Error("The expected delete dispatcher was not supplied.");
  async function checkUses(
    text: string,
    allowProviders: boolean
  ): Promise<void> {
    for (const refValue of actionUses(parse(text))) {
      if (typeof refValue !== "string")
        throw new Error("The delete workflow has an invalid action reference.");
      if (
        allowProviders &&
        workflowFiles.some(
          (file) =>
            !dispatchers.includes(file) &&
            refValue === `./${workflowDir}/${file}`
        )
      )
        continue;
      const match =
        /^([\w.-]+\/[\w.-]+)(?:\/([\w./-]+))?@([0-9a-f]{40})$/u.exec(refValue);
      if (
        !match ||
        match[2]
          ?.split("/")
          .some((part) => !part || part === "." || part === "..")
      )
        throw new Error(
          "A delete workflow action is not pinned to a full commit."
        );
      if (checked.has(refValue)) continue;
      if (checked.size >= 64)
        throw new Error(
          "The delete workflow action chain could not be verified completely."
        );
      checked.add(refValue);
      const [, actionRepo, subpath, actionCommit] = match;
      const prefix = subpath ? `${subpath}/` : "";
      const manifest =
        (await ports.file(actionRepo, `${prefix}action.yml`, actionCommit)) ??
        (await ports.file(actionRepo, `${prefix}action.yaml`, actionCommit));
      if (!manifest)
        throw new Error(
          "A pinned delete workflow action manifest could not be verified."
        );
      await checkUses(manifest, false);
    }
  }
  for (const [file, text] of Object.entries(expected)) {
    const actual = await ports.file(repo, `${workflowDir}/${file}`, commit);
    if (!actual || !matches(file, actual, text))
      throw new Error(
        `The immutable release does not contain the expected ${file}.`
      );
    await checkUses(actual, dispatchers.includes(file));
  }
}
