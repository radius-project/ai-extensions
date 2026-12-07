// The Stage 1 checks that model.mjs runs on a compiled model: each image
// build, each source reference, and the resources, connections, and later
// stage content that it prints.

import fs from "node:fs";
import path from "node:path";

import {
  dependencyOf,
  moduleProblems,
  resourcesOf,
  templateValue,
  typeOf
} from "./bicep.mjs";
import { run } from "./common.mjs";

const GIT_SOURCE =
  /^git::https:\/\/github\.com\/([^/]+)\/([^/?]+?)(?:\.git)?(?:\/\/([^?]+))?\?ref=([0-9a-f]{40})$/;
const SOURCE_FOLDER =
  /^git::https:\/\/github\.com\/[^/]+\/[^/?]+?(?:\.git)?\/\/([^?]+)\?/;
// Properties that a later stage owns. Stage 1 leaves them out.
const LATER_STAGE_CONTAINER_KEYS = [
  "env",
  "command",
  "args",
  "readinessProbe",
  "livenessProbe",
  "volumeMounts",
  "workingDir"
];
const EXAMPLE = "such as `src/server.ts#L42`";

function git(cwd, args) {
  // Literal pathspecs, so a path from the model is never read as git magic.
  const result = run("git", ["-C", cwd, "--literal-pathspecs", ...args]);

  return result.status === 0 ? result.stdout.trim() : undefined;
}

/** owner/repo of a GitHub remote URL. */
function gitHubRepo(remote) {
  const match = /github\.com[:/]([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(
    remote ?? ""
  );

  return match ? `${match[1]}/${match[2]}` : undefined;
}

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/** The number of lines in a file, or undefined when it is not a readable file. */
function lineCount(file) {
  try {
    const text = fs.readFileSync(file, "utf8");

    return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  } catch {
    return undefined;
  }
}

/**
 * The git checkout that holds `dir`: its root, the checked-out commit, the
 * GitHub repository of its origin remote, and whether a remote has the
 * commit: a remote-tracking branch contains it, or it is the commit that the
 * last fetch got, as in a CI checkout that fetches one commit by its SHA.
 * Undefined outside a git checkout.
 */
export function gitCheckout(dir) {
  const root = git(dir, ["rev-parse", "--show-toplevel"]);

  if (root === undefined) return undefined;
  const head = git(root, ["rev-parse", "HEAD"]);

  return {
    root,
    head,
    repo: gitHubRepo(git(root, ["remote", "get-url", "origin"])),
    pushed: Boolean(
      head &&
      (git(root, ["branch", "-r", "--contains", head]) ||
        git(root, [
          "rev-parse",
          "--verify",
          "--quiet",
          "FETCH_HEAD^{commit}"
        ]) === head)
    )
  };
}

/** Whether `file`, relative to the root of `checkout`, exists in the repository and does not leave it through a link. */
function inRepository(checkout, base, file) {
  const target = path.join(base, file);

  if (!fs.existsSync(target)) return false;
  const root = fs.realpathSync(checkout.root);
  const real = fs.realpathSync(target);

  return real === root || real.startsWith(`${root}${path.sep}`);
}

/** The problem with a line number for `file`, or undefined. */
function lineProblem(file, base, line) {
  if (!line) return undefined;
  const lines = lineCount(path.join(base, file));

  return (
    lines === undefined ?
      `codeReference ${file}#L${line} names a line in something that is not a file. Fix: point it to a file, or remove #L${line}.`
    : Number(line) > lines ?
      `codeReference line ${line} is past the end of ${file} (${lines} lines). Fix: point it to the line that defines the resource.`
    : undefined
  );
}

/**
 * The problem with a GitHub URL as a codeReference, or undefined. The URL
 * must be a file of this repository at the checked-out commit, and GitHub
 * must have that revision: the file is committed without local changes, and a
 * remote branch has the commit.
 */
function urlProblem(location, line, checkout) {
  let url;

  try {
    url = new URL(location);
  } catch {
    url = undefined;
  }
  const segments = (url?.pathname ?? "").split("/").filter(Boolean);
  let file;

  try {
    file = segments.slice(4).map(decodeURIComponent);
  } catch {
    file = [];
  }

  if (
    url?.protocol !== "https:" ||
    url.hostname.toLowerCase() !== "github.com" ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    segments[2] !== "blob" ||
    file.length === 0 ||
    file.some(
      (segment) => [".", ".."].includes(segment) || segment.includes("/")
    )
  )
    return `codeReference ${location} is not a GitHub file URL. Fix: use a repository-relative path, ${EXAMPLE}.`;

  if (!checkout) return undefined;
  const relative = file.join("/");
  const fix = `Fix: use the repository-relative path \`${relative}${line ? `#L${line}` : ""}\`.`;
  const [owner, name, , commit] = segments;

  if (!checkout.repo || !same(`${owner}/${name}`, checkout.repo))
    return `codeReference ${location} is a file in ${owner}/${name}, not in ${checkout.repo ?? "the repository of this checkout"}. Fix: point it to the file in this repository with a repository-relative path, ${EXAMPLE}.`;

  if (commit !== checkout.head)
    return `codeReference uses ${commit}, not the checked-out commit ${checkout.head}. ${fix}`;

  if (git(checkout.root, ["cat-file", "-e", `HEAD:${relative}`]) === undefined)
    return inRepository(checkout, checkout.root, relative) ?
        `codeReference links ${relative} at ${commit}, but that commit does not have the file. ${fix}`
      : `codeReference file ${relative} does not exist at ${commit}. Fix: point it to the file that defines the resource.`;

  if (
    run("git", [
      "-C",
      checkout.root,
      "--literal-pathspecs",
      "diff",
      "--quiet",
      "HEAD",
      "--",
      relative
    ]).status !== 0
  )
    return `codeReference links ${relative} at ${commit}, but the file has changes that are not committed, so GitHub shows another version. ${fix}`;

  if (!checkout.pushed)
    return `codeReference links ${relative} at ${commit}, but no remote branch has that commit and it was not fetched from a remote, so GitHub may not have it. ${fix}`;

  return lineProblem(relative, checkout.root, line);
}

/**
 * The problem with a resource's codeReference, or undefined. A reference is a
 * path in the repository with an optional #L<line>, or a GitHub URL of a file
 * in this repository at the checked-out commit, when GitHub has that
 * revision. `cwd` is the application's directory, which a path can also
 * start from. Outside a git checkout, only the form is checked.
 */
export function codeReferenceProblem(ref, checkout, cwd) {
  if (ref === undefined)
    return `no codeReference. Fix: point it to the file and line that defines the resource, ${EXAMPLE}.`;

  if (typeof ref !== "string" || !ref.trim())
    return `codeReference is blank or not a string. Fix: point it to the file and line that defines the resource, ${EXAMPLE}.`;

  if (ref.startsWith("[") && ref.endsWith("]") && !ref.startsWith("[["))
    return `codeReference ${ref} is an expression, so the graph cannot link it. Fix: write the path as a literal, ${EXAMPLE}.`;

  if (ref !== ref.trim() || /[\u0000-\u001f\u007f\\]/u.test(ref))
    return `codeReference ${JSON.stringify(ref)} has a space at an end, a control character, or a backslash. Fix: write a repository-relative path with forward slashes, ${EXAMPLE}.`;
  const hash = ref.indexOf("#");
  const location = hash === -1 ? ref : ref.slice(0, hash);
  const line = hash === -1 ? "" : /^#L([1-9]\d*)$/.exec(ref.slice(hash))?.[1];

  if (line === undefined)
    return `codeReference ${ref} ends with ${ref.slice(hash)}, but only #L<line>, with a line from 1, is allowed. Fix: end it with the line that defines the resource, or with nothing.`;

  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(location))
    return urlProblem(location, line, checkout);

  if (
    location.startsWith("/") ||
    location
      .split("/")
      .some((segment) => [".", ".."].includes(segment) || segment.includes(":"))
  )
    return `codeReference ${ref} is not a path inside the repository: it starts with /, or has a . or .. folder, or a colon. Fix: write a repository-relative path, ${EXAMPLE}.`;

  // The registry secret points to the model itself, which a first run has
  // not published yet.
  if (!checkout || location === ".radius/app.bicep") return undefined;
  const base = [checkout.root, cwd].find((dir) =>
    inRepository(checkout, dir, location)
  );

  if (base === undefined)
    return `codeReference path ${location} does not exist in the repository. Fix: point it to the file that defines the resource.`;

  return lineProblem(location, base, line);
}

/** Whether a git ref looks like an abbreviated commit SHA rather than a tag such as a date. */
function isAbbreviatedCommit(ref) {
  return (
    /^[0-9a-f]{7,39}$/iu.test(ref) && (/[a-f]/iu.test(ref) || ref.length === 7)
  );
}

/**
 * The problems with the build of a Radius.Compute/containerImages resource:
 * build.source must be the literal git source of this repository at the
 * checked-out commit, and build.dockerfile must exist in the build context.
 */
export function buildProblems(template, build, checkout) {
  const raw = build?.source;

  if (raw === undefined) return [];
  const literal =
    typeof raw === "string" && !(raw.startsWith("[") && raw.endsWith("]")) ?
      raw
    : undefined;
  const source = literal ?? templateValue(template, raw);
  const match = GIT_SOURCE.exec(literal ?? "");
  const folder = SOURCE_FOLDER.exec(source ?? "")?.[1];
  const expected =
    checkout?.repo && checkout.head ?
      `git::https://github.com/${checkout.repo}.git${folder ? `//${folder}` : ""}?ref=${checkout.head}`
    : "git::https://github.com/<owner>/<repo>.git?ref=<full commit SHA>";
  const ref = new URLSearchParams(String(source).split("?")[1] ?? "").get(
    "ref"
  );

  if (literal === undefined)
    return [
      `build.source is not a literal${source === undefined ? "" : ` (it resolves to '${source}')`}, so a deployment can build another revision. Fix: write it as the literal '${expected}'.`
    ];

  if (!match)
    return [
      ref && isAbbreviatedCommit(ref) ?
        `build.source pins ref '${ref}', which looks like an abbreviated commit SHA. Fix: use '${expected}'.`
      : `build.source is not a git source pinned to a full commit SHA. Fix: use '${expected}', with //<folder> before ?ref= when the build context is a folder.`
    ];
  const problems = [];

  if (
    (checkout?.repo && !same(`${match[1]}/${match[2]}`, checkout.repo)) ||
    (checkout?.head && match[4] !== checkout.head)
  )
    problems.push(
      `build.source is not this repository at the checked-out commit. Fix: use '${expected}'.`
    );
  // build.dockerfile is relative to the build context.
  const dockerfile = build.dockerfile ?? "Dockerfile";

  if (
    checkout &&
    typeof dockerfile === "string" &&
    !fs.existsSync(path.join(checkout.root, match[3] ?? "", dockerfile))
  )
    problems.push(
      `${path.posix.join(match[3] ?? "", dockerfile)} does not exist in the repository. Fix: set build.dockerfile to the Dockerfile's path from the build context.`
    );

  return problems;
}

/**
 * The Stage 1 checks of a compiled model: its problems, the lines that list
 * its resources and connections, and the content that a later stage owns.
 * `checkout` is the model's git checkout, or undefined, and `cwd` the
 * application's directory.
 */
export function checkModel(template, checkout, cwd) {
  const problems = moduleProblems(template);
  const resources = [];
  const connections = [];
  const laterStage = new Set();

  for (const [symbol, resource] of resourcesOf(template)) {
    const type = typeOf(resource);
    const props = resource.properties?.properties ?? {};
    const where = `${symbol} (${type})`;
    const name = resource.properties?.name ?? symbol;
    resources.push(`  ${type} ${name}`);

    if (
      type === "Radius.Core/applications" ||
      type === "Microsoft.Resources/deployments"
    )
      continue;

    for (const entry of resource.dependsOn ?? []) {
      const { symbol: dependency, label } = dependencyOf(entry);
      const target = template.resources[dependency];

      if (typeOf(target) !== "Radius.Core/applications")
        connections.push(
          `  ${name} -> ${label ?? target?.properties?.name ?? dependency}`
        );
    }

    if (type === "Radius.Security/secrets") laterStage.add(`secret ${name}`);

    for (const [key, container] of Object.entries(props.containers ?? {})) {
      for (const later of LATER_STAGE_CONTAINER_KEYS)
        if (container?.[later] !== undefined)
          laterStage.add(`${later} on ${key}`);
      const image = container?.image;

      // The last path segment of a published image names a tag or digest.
      if (
        typeof image === "string" &&
        !image.startsWith("[") &&
        !/[:@]/.test(image.split("/").at(-1))
      )
        problems.push(
          `${where}: image '${image}' on ${key} has no tag or digest. Fix: use the tag that the source publishes. If no registry publishes it, such as a compose image name next to build:, build it with a containerImages resource.`
        );
    }
    const reference = codeReferenceProblem(props.codeReference, checkout, cwd);

    if (reference) problems.push(`${where}: ${reference}`);

    if (type === "Radius.Compute/containerImages")
      problems.push(
        ...buildProblems(template, props.build, checkout).map(
          (problem) => `${where}: ${problem}`
        )
      );
  }

  return { problems, resources, connections, laterStage: [...laterStage] };
}
