import { DELETE_APP_DISPATCHER_FILE } from "@radius-project/core";
import { parse } from "yaml";

const sha = /^[0-9a-f]{40}$/u;
const workflowDir = ".github/workflows";
const releaseTag = /^radius-delete-workflows-[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/u;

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

export async function resolveApplicationDeleteRevision(
  repo: string,
  expected: Readonly<Record<string, string>>,
  ports: {
    read(path: string): Promise<unknown>;
    file(repo: string, path: string, commit: string): Promise<string | null>;
  }
): Promise<
  { kind: "rollout" } | { kind: "verified"; ref: string; workflowId: number }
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

  const ref = `refs/tags/${tag}`;
  const tagged = object(await ports.read(`${base}/git/ref/tags/${tag}`));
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

  const dispatcher = `${workflowDir}/${DELETE_APP_DISPATCHER_FILE}`;
  const workflow = object(
    await ports.read(`${base}/actions/workflows/${DELETE_APP_DISPATCHER_FILE}`)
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

  const checked = new Set<string>();
  const workflowFiles = Object.keys(expected);
  if (!Object.hasOwn(expected, DELETE_APP_DISPATCHER_FILE))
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
            file !== DELETE_APP_DISPATCHER_FILE &&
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
    if (!actual || !matchesApplicationDeleteWorkflow(file, actual, text))
      throw new Error(
        `The immutable release does not contain the expected ${file}.`
      );
    await checkUses(actual, file === DELETE_APP_DISPATCHER_FILE);
  }
  return { kind: "verified", ref, workflowId };
}
