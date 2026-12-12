import type { CloudCommandResult } from "./cloud-command-port.js";

// GitHub's Git database API, as `gh api` reaches it, for the model swap's
// tests. It keeps commits, trees, and branches, and refuses what GitHub
// refuses:
//
// - GET git/ref/heads/<branch>, git/commits/<sha>, git/trees/<sha>: 404 for
//   anything it doesn't have.
// - POST git/trees: `base_tree` must exist; each entry overwrites the base's
//   entry at its path; an entry of type tree needs mode 040000 and an existing
//   tree. https://docs.github.com/rest/git/trees#create-a-tree
// - POST git/commits: the tree and every parent must exist.
//   https://docs.github.com/rest/git/commits#create-a-commit
// - PATCH git/refs/heads/<branch>: `force` is a boolean, false when left
//   out, and then the new commit must have the branch's commit as an
//   ancestor, or it's 422 "Update is not a fast forward".
//   https://docs.github.com/rest/git/refs#update-a-reference
//
// GitHub checks the body's types, so `-f` values stay strings and `-F`
// values are typed as gh types them: true, false, null, and integers.
//
// A test can make any one call fail before GitHub applies it, or lose its
// answer after GitHub applied it, to stop the swap at each write.

export interface FakeTreeEntry {
  readonly path: string;
  readonly mode: string;
  readonly type: "tree" | "blob";
  readonly sha: string;
}

interface FakeCommit {
  readonly tree: string;
  readonly parents: readonly string[];
  readonly message: string;
}

export type FakeGitStop = "fail" | "lose-answer";

export class FakeGitData {
  readonly trees = new Map<string, readonly FakeTreeEntry[]>();
  readonly commits = new Map<string, FakeCommit>();
  readonly branches = new Map<string, string>();
  readonly calls: string[] = [];
  // The next call whose argv includes the key gets the stop.
  readonly stops = new Map<string, FakeGitStop>();
  // Runs just before a PATCH applies, as another writer would.
  beforeRefUpdate: (() => void) | undefined;
  private next = 1;

  constructor(private readonly repository: string) {}

  /** A new object name, unique in this fake. */
  newSha(): string {
    return (this.next++).toString(16).padStart(40, "0");
  }

  addTree(entries: readonly FakeTreeEntry[]): string {
    const sha = this.newSha();
    this.trees.set(sha, entries);
    return sha;
  }

  addCommit(tree: string, parents: readonly string[], message = ""): string {
    const sha = this.newSha();
    this.commits.set(sha, { tree, parents, message });
    return sha;
  }

  /** The tree of `path` in `commit`'s tree, or undefined. */
  directoryTree(commit: string, path: string): string | undefined {
    const tree = this.commits.get(commit)?.tree;
    return this.trees
      .get(tree ?? "")
      ?.find((entry) => entry.path === path && entry.type === "tree")?.sha;
  }

  isAncestor(ancestor: string, commit: string): boolean {
    const seen = new Set<string>();
    const queue = [commit];
    while (queue.length > 0) {
      const current = queue.shift() as string;
      if (current === ancestor) return true;
      if (seen.has(current)) continue;
      seen.add(current);
      queue.push(...(this.commits.get(current)?.parents ?? []));
    }
    return false;
  }

  async runGh(args: readonly string[]): Promise<CloudCommandResult> {
    const line = args.join(" ");
    this.calls.push(line);
    const stop = [...this.stops].find(([key]) => line.includes(key));
    if (stop) this.stops.delete(stop[0]);
    if (stop?.[1] === "fail")
      return error("gh: Something went wrong (HTTP 502)");
    const result = this.apply(args);
    return stop?.[1] === "lose-answer" ?
        error("gh: read: connection reset by peer")
      : result;
  }

  private apply(args: readonly string[]): CloudCommandResult {
    if (args[0] !== "api") throw new Error(`Unexpected gh ${args.join(" ")}`);
    const method = args[1] === "--method" ? args[2] : "GET";
    const path = args[1] === "--method" ? args[3] : args[1];
    const prefix = `repos/${this.repository}/git/`;
    if (!path?.startsWith(prefix))
      throw new Error(`Unexpected gh ${args.join(" ")}`);
    const route = path.slice(prefix.length);
    const body = readFields(args.slice(args[1] === "--method" ? 4 : 2));
    if (method === "GET") return this.read(route);
    if (method === "POST" && route === "trees") return this.createTree(body);
    if (method === "POST" && route === "commits")
      return this.createCommit(body);
    if (method === "PATCH" && route.startsWith("refs/heads/"))
      return this.updateRef(route.slice("refs/heads/".length), body);
    throw new Error(`Unexpected gh ${args.join(" ")}`);
  }

  private read(route: string): CloudCommandResult {
    const [kind, ...rest] = route.split("/");
    const name = rest.join("/");
    if (kind === "ref" && name.startsWith("heads/")) {
      const head = this.branches.get(name.slice("heads/".length));
      return head ? ok({ object: { sha: head } }) : notFound();
    }
    if (kind === "commits") {
      const commit = this.commits.get(name);
      return commit ?
          ok({ sha: name, tree: { sha: commit.tree } })
        : notFound();
    }
    if (kind === "trees") {
      const tree = this.trees.get(name);
      return tree ? ok({ sha: name, tree }) : notFound();
    }
    return notFound();
  }

  private createTree(body: Fields): CloudCommandResult {
    const base = this.trees.get(String(body.base_tree ?? ""));
    if (body.base_tree !== undefined && !base)
      return unprocessable("Invalid tree info");
    const entries = new Map(
      (base ?? []).map((entry) => [entry.path, entry] as const)
    );
    for (const item of Array.isArray(body.tree) ? body.tree : []) {
      if (typeof item !== "object" || item === null)
        return unprocessable("Invalid tree info");
      // The mode must be the string "040000"; `-F` would send a number.
      if (
        item.type !== "tree" ||
        item.mode !== "040000" ||
        typeof item.path !== "string" ||
        !this.trees.has(String(item.sha))
      )
        return unprocessable("Invalid tree info");
      entries.set(item.path, {
        path: item.path,
        mode: item.mode,
        type: item.type,
        sha: String(item.sha)
      });
    }
    return created({ sha: this.addTree([...entries.values()]) });
  }

  private createCommit(body: Fields): CloudCommandResult {
    const tree = typeof body.tree === "string" ? body.tree : "";
    const parents = Array.isArray(body.parents) ? body.parents.map(String) : [];
    if (!this.trees.has(tree) || parents.some((p) => !this.commits.has(p)))
      return unprocessable("Tree SHA does not exist");
    return created({
      sha: this.addCommit(tree, parents, String(body.message ?? ""))
    });
  }

  private updateRef(branch: string, body: Fields): CloudCommandResult {
    this.beforeRefUpdate?.();
    this.beforeRefUpdate = undefined;
    const head = this.branches.get(branch);
    const target = String(body.sha ?? "");
    if (!head) return unprocessable("Reference does not exist");
    if (!this.commits.has(target))
      return unprocessable("Object does not exist");
    if (body.force !== undefined && typeof body.force !== "boolean")
      return unprocessable("Invalid request: force is not a boolean");
    if (body.force !== true && !this.isAncestor(head, target))
      return unprocessable("Update is not a fast forward");
    this.branches.set(branch, target);
    return ok({ object: { sha: target } });
  }
}

type FieldValue = string | number | boolean | null;

type Fields = Record<
  string,
  FieldValue | Array<FieldValue | Record<string, FieldValue>> | undefined
>;

// A `-F` value as gh types it; `-f` values stay strings.
function typed(value: string): FieldValue {
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null") return null;
  return /^-?\d+$/.test(value) ? Number(value) : value;
}

// gh's field syntax: `key=value`, `key[]=value` for an array, and
// `key[][sub]=value` for an array of objects, where a repeated sub-key starts
// the next object.
function readFields(args: readonly string[]): Fields {
  const fields: Fields = {};
  for (let i = 0; i < args.length; i += 2) {
    if (args[i] !== "-f" && args[i] !== "-F")
      throw new Error(`Unexpected gh argument ${args[i]}`);
    const [key, ...value] = (args[i + 1] ?? "").split("=");
    const raw = value.join("=");
    const joined = args[i] === "-F" ? typed(raw) : raw;
    const nested = /^([^[]+)\[\]\[([^\]]+)\]$/.exec(key ?? "");
    const array = /^([^[]+)\[\]$/.exec(key ?? "");
    if (nested) {
      const items = (fields[nested[1]] ??= []) as Array<
        Record<string, FieldValue>
      >;
      const last = items.at(-1);
      if (!last || nested[2] in last) items.push({ [nested[2]]: joined });
      else last[nested[2]] = joined;
    } else if (array) {
      ((fields[array[1]] ??= []) as FieldValue[]).push(joined);
    } else fields[key ?? ""] = joined;
  }
  return fields;
}

function ok(value: unknown): CloudCommandResult {
  return { code: 0, stdout: JSON.stringify(value), stderr: "" };
}

const created = ok;

function error(stderr: string): CloudCommandResult {
  return { code: 1, stdout: "", stderr };
}

function notFound(): CloudCommandResult {
  return error("gh: Not Found (HTTP 404)");
}

function unprocessable(message: string): CloudCommandResult {
  return error(`gh: ${message} (HTTP 422)`);
}
