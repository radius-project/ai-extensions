import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DELETE_RESULT_ARTIFACT,
  DELETE_RESULT_FILE,
  evaluateDeleteConflictEvidence,
  evaluateForcedDeleteResult
} from "@radius-project/core";
import { asRecord, list, text } from "./aws-journey-support.js";
import {
  expectSuccess,
  parseJsonObject,
  type CloudCommandPort
} from "./cloud-command-port.js";
import { GH_GIT_CREDENTIAL_ARGS } from "./github-fixture.js";

// The failed-deploy stages' rules. The stages deploy a model whose one secret
// Kubernetes rejects to the second environment. Then either its fix deploys
// and an ordinary delete removes the app, or, in the force-delete case, an
// ordinary delete is refused and a forced one removes the app. Each model is
// committed onto the fixture's default branch for the deploy, and the
// profile's baseline model put back after it.

/** The failed deploy's one resource, a `Radius.Security/secrets`. */
export const FAILED_DEPLOY_RESOURCE = "rejected";
/** The key Kubernetes rejects in that secret's data. */
export const FAILED_DEPLOY_KEY = "not a valid key";
/**
 * How the API server words its refusal of a Secret key outside
 * `[-._a-zA-Z0-9]+` (apimachinery's `IsConfigMapKey`).
 */
export const KUBERNETES_KEY_REJECTION =
  "a valid config key must consist of alphanumeric characters";

/**
 * The deploy status of the resource named `name` in a `/api/deployed-graph`
 * payload, or "absent" when the graph doesn't have it.
 */
export function deployedResourceStatus(payload: unknown, name: string): string {
  const resources = asRecord(payload)?.resources;
  if (!Array.isArray(resources))
    throw new Error("The deployed graph carried no resources array.");
  const resource = resources
    .map(asRecord)
    .find((item) => text(item?.name) === name);
  if (!resource) return "absent";
  return text(resource.deployStatus) || "unknown";
}

/**
 * How the failed deploy's workflow run differs from one that failed on the
 * rejected key: it must have concluded `failure`, and its log must carry the
 * API server's refusal of that key. A deploy that failed for another reason,
 * such as EKS access, would otherwise pass as the expected failure.
 */
export function judgeFailedDeployRun(input: {
  readonly runId: string;
  readonly conclusion: string;
  readonly log: string;
}): string[] {
  const run = `Deploy workflow run ${input.runId}`;
  if (input.conclusion !== "failure")
    return [
      `${run} concluded ${input.conclusion || "with no conclusion"}, not failure.`
    ];
  return [
    ...(input.log.includes(FAILED_DEPLOY_KEY) ?
      []
    : [`${run}'s log doesn't name the key "${FAILED_DEPLOY_KEY}".`]),
    ...(input.log.includes(KUBERNETES_KEY_REJECTION) ?
      []
    : [
        `${run}'s log doesn't say "${KUBERNETES_KEY_REJECTION}", so the deploy failed for another reason.`
      ])
  ];
}

// A Bicep recipe deployment's full ID, as Radius names it in a failed deploy
// and in the delete that can't inventory it.
const RECIPE_DEPLOYMENT_ID =
  /\/planes\/radius\/local\/resourceGroups\/[\w.-]+\/providers\/Microsoft\.Resources\/deployments\/recipe\d+/g;

/**
 * The one recipe deployment the failed deploy left pending, read from its
 * run's log. It throws when the log names none, or more than one, because the
 * force-delete case then can't tell which deployment the delete must name.
 */
export function readFailedRecipeDeploymentId(
  runId: string,
  log: string
): string {
  const ids = [...new Set(log.match(RECIPE_DEPLOYMENT_ID) ?? [])];
  if (ids.length !== 1)
    throw new Error(
      `Deploy workflow run ${runId}'s log names ${ids.length === 0 ? "no recipe deployment" : `${ids.length} recipe deployments (${ids.join(", ")})`}; the failed deploy should leave exactly one.`
    );
  return ids[0] as string;
}

/** The code Radius refuses a delete with when it can't inventory a deployment. */
export const CLEANUP_INVENTORY_UNAVAILABLE =
  "RecipeCleanupInventoryUnavailable";

/** What a delete run reports about itself, read once it finished. */
export interface FinishedDeleteRun {
  readonly runId: string;
  readonly conclusion: string;
  /**
   * The run's `rad-delete-result.json`, or undefined when the run uploaded
   * none. The run log can't decide anything: GitHub prints each step's
   * script there, and the delete action's script names both
   * `RecipeCleanupInventoryUnavailable` and its "Forcing the delete:" line,
   * forced or not.
   */
  readonly result: string | undefined;
  /**
   * Why `result` is undefined, such as the error `gh run download` printed,
   * so a GitHub problem can be told apart from a product one.
   */
  readonly resultProblem?: string;
}

/** What `readDeleteResult` found, ready to spread into a `FinishedDeleteRun`. */
export type DeleteResultRead = Pick<
  FinishedDeleteRun,
  "result" | "resultProblem"
>;

/**
 * Downloads a delete run's `rad-delete-result.json`. Answers no result, with
 * the reason, when the download fails or the artifact has no such file, so
 * the judge reports it missing and says why.
 */
export async function readDeleteResult(
  commands: Pick<CloudCommandPort, "runGh">,
  repository: string,
  runId: string
): Promise<DeleteResultRead> {
  const directory = await mkdtemp(path.join(tmpdir(), "rad-delete-result-"));
  try {
    const download = await commands.runGh([
      "run",
      "download",
      runId,
      "--name",
      DELETE_RESULT_ARTIFACT,
      "--dir",
      directory,
      "--repo",
      repository
    ]);
    if (download.code !== 0)
      return {
        result: undefined,
        resultProblem: `gh run download failed: ${download.stderr.trim() || download.stdout.trim() || `exit code ${download.code}`}`
      };
    return await readFile(path.join(directory, DELETE_RESULT_FILE), "utf8")
      .then((result) => ({ result }))
      .catch(() => ({
        result: undefined,
        resultProblem: `the ${DELETE_RESULT_ARTIFACT} artifact has no ${DELETE_RESULT_FILE}`
      }));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const missingResult = (subject: string, run: FinishedDeleteRun) =>
  `${subject}'s ${DELETE_RESULT_FILE} is missing or unreadable${run.resultProblem ? ` (${run.resultProblem})` : ""}.`;

/**
 * How the ordinary delete after the failed deploy differs from one Radius
 * refused because it can't inventory that deploy's recipe deployment
 * (radius-project/radius#13841): it must have concluded `failure`, without
 * force, on that code and that deployment. Reads the run's result artifact
 * with the canvas's own parser, as the force prompt does.
 */
export function judgeInventoryRefusedDeleteRun(
  run: FinishedDeleteRun,
  application: string,
  deploymentId: string
): string[] {
  const subject = `Delete workflow run ${run.runId}`;
  if (run.conclusion !== "failure")
    return [
      `${subject} concluded ${run.conclusion || "with no conclusion"}, not failure.${run.conclusion === "success" ? " Radius deleted the app without inventorying the failed deploy's recipe deployment; check whether radius-project/radius#13841's refusal changed." : ""}`
    ];
  const evidence = evaluateDeleteConflictEvidence(run.result, application);
  if (evidence.state === "unreadable") return [missingResult(subject, run)];
  if (evidence.state === "wrong-application")
    return [`${subject}'s ${DELETE_RESULT_FILE} is for another application.`];
  if (evidence.state === "clear" || !evidence.cleanupInventoryUnavailable)
    return [
      `${subject}'s rad output doesn't say "${CLEANUP_INVENTORY_UNAVAILABLE}", so the delete failed for another reason.`
    ];
  return [
    ...(evidence.forced ?
      [
        `${subject} forced the delete; the first delete must be an ordinary one.`
      ]
    : []),
    ...(evidence.unrecoverableDeployments.includes(deploymentId) ?
      []
    : [
        `${subject}'s refusal names ${evidence.unrecoverableDeployments.join(", ") || "no recipe deployment"}, not the failed deploy's ${deploymentId}.`
      ])
  ];
}

/**
 * How the forced delete differs from one that went through and reported the
 * failed deploy's recipe deployment as skipped: it must have concluded
 * `success`, with force, and `rad` must have named that deployment.
 */
export function judgeForcedDeleteRun(
  run: FinishedDeleteRun,
  application: string,
  deploymentId: string
): string[] {
  const subject = `Delete workflow run ${run.runId}`;
  if (run.conclusion !== "success")
    return [
      `${subject} concluded ${run.conclusion || "with no conclusion"}, not success.`
    ];
  const evidence = evaluateForcedDeleteResult(run.result, application);
  if (evidence.state === "unreadable") return [missingResult(subject, run)];
  if (evidence.state === "wrong-application")
    return [`${subject}'s ${DELETE_RESULT_FILE} is for another application.`];
  if (evidence.state === "not-forced-success")
    return [
      `${subject}'s ${DELETE_RESULT_FILE} doesn't record a forced delete that succeeded.`
    ];
  return evidence.skippedDeployments.includes(deploymentId) ?
      []
    : [
        `${subject}'s rad output reports ${evidence.skippedDeployments.join(", ") || "no recipe deployment"} as skipped, not the failed deploy's ${deploymentId}.`
      ];
}

/** A commit the model swap made, and the directory tree it carries. */
export interface CommittedDirectory {
  readonly commit: string;
  readonly tree: string;
}

const SHA_PATTERN = /^[0-9a-f]{40}$/i;

function ghJson(
  result: Awaited<ReturnType<CloudCommandPort["runGh"]>>,
  context: string
): Record<string, unknown> {
  return parseJsonObject(expectSuccess(result, context), context);
}

function sha(value: unknown, context: string): string {
  const found = text(asRecord(value)?.sha);
  if (!SHA_PATTERN.test(found))
    throw new Error(`${context} returned no commit or tree SHA.`);
  return found.toLowerCase();
}

/**
 * Commits `directory` as it is at `sourceSha` on top of `branch`, through
 * GitHub's Git database API, and moves the branch without force. Everything
 * else on the branch, such as the workflows setup committed, stays. A branch
 * that moved meanwhile fails the update rather than losing the other commit.
 * Nothing is written before the source's directory is found.
 */
export async function commitDirectoryFrom(
  commands: Pick<CloudCommandPort, "runGh">,
  input: {
    readonly repository: string;
    readonly branch: string;
    readonly sourceSha: string;
    readonly directory: string;
    readonly message: string;
  }
): Promise<CommittedDirectory> {
  const repo = `repos/${input.repository}`;
  const read = async (path: string, context: string) =>
    ghJson(await commands.runGh(["api", `${repo}/${path}`]), context);
  const head = sha(
    (await read(`git/ref/heads/${input.branch}`, `Reading ${input.branch}`))
      .object,
    `Reading ${input.branch}`
  );
  const treeOf = async (commit: string) =>
    sha(
      (await read(`git/commits/${commit}`, `Reading commit ${commit}`)).tree,
      `Reading commit ${commit}`
    );
  const sourceTree = await read(
    `git/trees/${await treeOf(input.sourceSha)}`,
    `Reading the tree of ${input.sourceSha}`
  );
  const entry = list(sourceTree.tree)
    .map(asRecord)
    .find(
      (item) => text(item?.path) === input.directory && item?.type === "tree"
    );
  if (!entry)
    throw new Error(
      `Commit ${input.sourceSha} has no ${input.directory} directory.`
    );
  const directoryTree = sha(entry, `The ${input.directory} entry`);
  const write = async (args: readonly string[], context: string) =>
    ghJson(await commands.runGh(["api", "--method", ...args]), context);
  const tree = sha(
    await write(
      [
        "POST",
        `${repo}/git/trees`,
        "-f",
        `base_tree=${await treeOf(head)}`,
        "-f",
        `tree[][path]=${input.directory}`,
        "-f",
        "tree[][mode]=040000",
        "-f",
        "tree[][type]=tree",
        "-f",
        `tree[][sha]=${directoryTree}`
      ],
      "Creating the tree"
    ),
    "Creating the tree"
  );
  const commit = sha(
    await write(
      [
        "POST",
        `${repo}/git/commits`,
        "-f",
        `message=${input.message}`,
        "-f",
        `tree=${tree}`,
        "-f",
        `parents[]=${head}`
      ],
      "Creating the commit"
    ),
    "Creating the commit"
  );
  const context = `Moving ${input.branch} to ${commit}`;
  const moved = sha(
    (
      await write(
        [
          "PATCH",
          `${repo}/git/refs/heads/${input.branch}`,
          "-f",
          `sha=${commit}`,
          "-F",
          "force=false"
        ],
        context
      )
    ).object,
    context
  );
  if (moved !== commit)
    throw new Error(`${context} reported ${moved} instead.`);
  return { commit, tree: directoryTree };
}

/**
 * Brings the run's clone to the branch the model swap just moved, and checks
 * that it is that commit with that directory. The canvas reads the model from
 * the clone, and the deploy workflow from the branch, so a branch that moved
 * again since the swap fails here instead of deploying another model.
 */
export async function syncCloneToCommit(
  commands: Pick<CloudCommandPort, "runGit">,
  input: {
    readonly workspacePath: string;
    readonly branch: string;
    readonly directory: string;
    readonly committed: CommittedDirectory;
  }
): Promise<void> {
  const git = async (args: readonly string[]) =>
    expectSuccess(
      await commands.runGit(args, input.workspacePath),
      `git ${args.join(" ")}`
    ).stdout.trim();
  await git([...GH_GIT_CREDENTIAL_ARGS, "fetch", "origin", input.branch]);
  const fetched = (await git(["rev-parse", "FETCH_HEAD"])).toLowerCase();
  if (fetched !== input.committed.commit)
    throw new Error(
      `${input.branch} is at ${fetched || "no commit"}, not the model swap's ${input.committed.commit}, so something else moved it.`
    );
  await git(["reset", "--hard", fetched]);
  const tree = (
    await git(["rev-parse", `HEAD:${input.directory}`])
  ).toLowerCase();
  if (tree !== input.committed.tree)
    throw new Error(
      `The clone's ${input.directory} is ${tree || "missing"}, not the model swap's ${input.committed.tree}.`
    );
}
