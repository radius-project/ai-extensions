import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const script = "scripts/immutable-delete-bundle.ts";
const builder = "scripts/build-immutable-delete-bundle.mjs";
const sha = "a".repeat(40);
const commit = "b".repeat(40);
const repo = "octo/todo";
const tag = `radius-delete-bundle-${sha}-azure`;
const dirs = [];

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "radius-delete-operator-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function file(path, text) {
  const bytes = Buffer.from(text);
  return {
    path,
    type: "file",
    encoding: "base64",
    size: bytes.length,
    content: bytes.toString("base64").replace(/.{8}/gu, "$&\r\n")
  };
}

function operator() {
  const dir = scratch();
  const bundle = join(dir, "operator.cjs");
  const config = join(dir, "replies.json");
  const log = join(dir, "requests");
  const gh = join(dir, "gh");
  writeFileSync(
    gh,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const prefix = ["api", "--hostname", "github.com", "--method", "GET", "-H", "X-GitHub-Api-Version: 2022-11-28"];
if (JSON.stringify(args.slice(0, -1)) !== JSON.stringify(prefix)) process.exit(2);
const path = args.at(-1);
fs.appendFileSync(process.env.TEST_LOG, path + "\\n");
const replies = JSON.parse(fs.readFileSync(process.env.TEST_REPLIES, "utf8"));
const reply = replies[path];
if (Object.hasOwn(replies, path)) {
  if (reply?.stderr) { console.error(reply.stderr); process.exit(1); }
  process.stdout.write(reply?.raw ?? JSON.stringify(reply));
} else if (/^\\/repos\\/[\\w.-]+\\/[\\w.-]+\\/contents\\/(?:[\\w.-]+\\/)*action\\.yml\\?ref=[a-f0-9]{40}$/.test(path)) {
  const content = Buffer.from("runs:\\n  using: node24\\n  main: index.js");
  console.log(JSON.stringify({ type: "file", path: path.split("/contents/")[1].split("?")[0],
    encoding: "base64", size: content.length, content: content.toString("base64") }));
} else { console.error("Unexpected request: " + path); process.exit(2); }
`
  );
  chmodSync(gh, 0o700);
  const replies = {};
  for (const name of [
    "delete-application.yml",
    "delete-azure.yml",
    "delete-environment.yml",
    "delete-environment-azure.yml"
  ]) {
    const path = `.github/extension/${name}`;
    replies[`/repos/radius-project/ai-extensions/contents/${path}?ref=${sha}`] =
      file(path, `${readFileSync(join(root, path), "utf8")}\n# résumé\n`);
  }
  const exactTag = `/repos/${repo}/git/ref/tags/${tag}`;
  const release = `/repos/${repo}/releases/tags/${tag}`;
  const draft = `/repos/${repo}/releases/42`;
  const missing = { stderr: "gh: Not Found (HTTP 404)" };
  replies[exactTag] = missing;
  replies[draft] = {
    id: 42,
    tag_name: tag,
    draft: true,
    target_commitish: commit
  };
  const compile = (stamp = sha) =>
    buildSync({
      absWorkingDir: root,
      entryPoints: [script],
      bundle: true,
      format: "cjs",
      platform: "node",
      outfile: bundle,
      define:
        stamp ?
          { RADIUS_DELETE_BUNDLE_BUILD_SOURCE: JSON.stringify(stamp) }
        : {}
    });
  compile();
  const run = (...args) => {
    writeFileSync(config, JSON.stringify(replies));
    writeFileSync(log, "");
    const result = spawnSync(process.execPath, [bundle, ...args], {
      cwd: dir,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        PATH: dir,
        GH_CONFIG_DIR: dir,
        TEST_REPLIES: config,
        TEST_LOG: log
      }
    });
    if (result.error) throw result.error;
    return {
      ...result,
      requests: readFileSync(log, "utf8").trim().split("\n").filter(Boolean)
    };
  };
  return { compile, replies, run, exactTag, release, draft, missing };
}

describe.skipIf(process.platform === "win32")(
  "immutable delete operator subprocess",
  () => {
    it("renders, verifies the candidate and draft, and resolves a published ref", () => {
      const { run, replies, exactTag, release, draft } = operator();
      const rendered = run("render", sha, "azure", "staging");
      expect(rendered.status, rendered.stderr).toBe(0);
      const { workflows } = JSON.parse(rendered.stdout);
      expect(workflows["delete-environment.yml"]).toContain("# résumé");
      for (const [name, text] of Object.entries(workflows)) {
        const path = `.github/workflows/${name}`;
        replies[`/repos/${repo}/contents/${path}?ref=${commit}`] = file(
          path,
          text
        );
        if (
          name === "delete-application.yml" ||
          name === "delete-environment.yml"
        ) {
          replies[`/repos/${repo}/contents/${path}`] = { path, type: "file" };
          replies[`/repos/${repo}/actions/workflows/${name}`] = {
            id: name === "delete-application.yml" ? 1 : 2,
            path,
            state: "active"
          };
        }
      }
      const candidate = run("verify-commit", sha, "azure", repo, commit);
      expect(candidate.status, candidate.stderr).toBe(0);
      expect(JSON.parse(candidate.stdout)).toMatchObject({ commit, tag });
      expect(JSON.parse(candidate.stdout)).not.toHaveProperty("ref");
      expect(candidate.requests.at(-1)).toBe(exactTag);
      const checkedDraft = run(
        "verify-draft",
        sha,
        "azure",
        repo,
        commit,
        "42"
      );
      expect(checkedDraft.status, checkedDraft.stderr).toBe(0);
      expect(checkedDraft.stdout).toContain(
        "targets the verified workflow commit"
      );
      expect(checkedDraft.requests).toEqual([draft, exactTag]);
      replies[exactTag] = {
        ref: `refs/tags/${tag}`,
        object: { type: "commit", sha: commit }
      };
      const collision = run("verify-commit", sha, "azure", repo, commit);
      expect(collision.status).toBe(1);
      expect(collision.stderr).toContain("already exists");
      expect(collision.stdout).toBe("");
      replies[release] = { tag_name: tag, draft: false, immutable: true };
      const verified = run("verify", sha, "azure", repo);
      expect(verified.status, verified.stderr).toBe(0);
      expect(JSON.parse(verified.stdout)).toMatchObject({
        ref: `refs/tags/${tag}`,
        commit,
        workflowIds: { application: 1, environment: 2 }
      });
      expect(verified.requests.slice(0, 2)).toEqual([release, exactTag]);
    });

    it("rejects invalid arguments, moving commits, and missing or stale stamps before reading", () => {
      const { compile, run } = operator();
      for (const [args, message] of [
        [["verify-draft", sha, "azure", repo, commit], "Usage:"],
        [
          ["verify-commit", sha, "azure", repo, "main"],
          "full deployment repository commit"
        ],
        [["verify", commit, "azure", repo], "This verifier was built for"]
      ]) {
        const result = run(...args);
        expect(result).toMatchObject({ status: 1, stdout: "", requests: [] });
        expect(result.stderr).toContain(message);
      }
      compile("");
      const unstamped = run("render", sha, "azure", "production");
      expect(unstamped).toMatchObject({ status: 1, stdout: "", requests: [] });
      expect(unstamped.stderr).toContain("Build this verifier with");
    });

    it("distinguishes missing exact release from failed or malformed responses", () => {
      const { run, replies, release, missing } = operator();
      for (const [response, message] of [
        [missing, "missing or inaccessible"],
        [{ stderr: "gh: Forbidden (HTTP 403)" }, "Unable to read"],
        [
          { stderr: "gh: Not Found (HTTP 404) followed by a transport error" },
          "Unable to read"
        ],
        [{ raw: "{" }, "JSON"]
      ]) {
        replies[release] = response;
        const result = run("verify", sha, "azure", repo);
        expect(result).toMatchObject({
          status: 1,
          stdout: "",
          requests: [release]
        });
        expect(result.stderr).toContain(message);
      }
    });

    it("rejects malformed or incomplete contents before emitting a bundle", () => {
      const { run, replies } = operator();
      const key = Object.keys(replies)[0];
      const valid = replies[key];
      for (const [fields, message] of [
        [{ size: -1 }, "expected file"],
        [{ size: 2 ** 53 }, "expected file"],
        [{ encoding: "none" }, "expected file"],
        [{ content: "YQ$=", size: 1 }, "invalid base64"],
        [{ content: "YR==", size: 1 }, "invalid base64"],
        [{ content: "YQ==", size: 2 }, "invalid base64"],
        [{ content: "/w==", size: 1 }, "invalid UTF-8"]
      ]) {
        replies[key] = { ...valid, ...fields };
        const result = run("render", sha, "azure", "production");
        expect(result.status).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain(message);
      }
    });
  }
);

describe("immutable delete operator builder", () => {
  it.each(["clean", "dirty", "tracked", "untracked", "head"])(
    "publishes the correct artifact only from stable clean input (%s)",
    (mode) => {
      const dir = scratch();
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))
      );
      Object.assign(env, {
        GIT_CONFIG_GLOBAL: join(dir, "empty-config"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid"
      });
      const git = (...args) => {
        const result = spawnSync("git", args, {
          cwd: dir,
          env,
          encoding: "utf8"
        });
        if (result.status !== 0)
          throw new Error(result.stderr || String(result.error));
        return result.stdout.trim();
      };
      mkdirSync(join(dir, "scripts"));
      const wrapper = join(dir, "node_modules", "esbuild");
      mkdirSync(wrapper, { recursive: true });
      writeFileSync(join(dir, ".gitignore"), "/node_modules/\n");
      writeFileSync(join(dir, builder), readFileSync(join(root, builder)));
      writeFileSync(
        join(dir, script),
        "console.log(RADIUS_DELETE_BUNDLE_BUILD_SOURCE);\n"
      );
      writeFileSync(
        join(wrapper, "package.json"),
        '{"type":"module","exports":"./index.js"}'
      );
      writeFileSync(
        join(wrapper, "index.js"),
        `
import { appendFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { build as realBuild } from ${JSON.stringify(import.meta.resolve("esbuild"))};
export async function build(options) {
  const result = await realBuild(options);
  if (process.env.MUTATION === "tracked")
    appendFileSync(${JSON.stringify(join(dir, script))}, "// changed\\n");
  if (process.env.MUTATION === "untracked")
    writeFileSync(${JSON.stringify(join(dir, "new-file"))}, "changed");
  if (process.env.MUTATION === "head")
    execFileSync("git", ["commit", "--allow-empty", "-m", "advance"], { cwd: options.absWorkingDir });
  return result;
}
`
      );
      git("init");
      git("config", "commit.gpgsign", "false");
      git("config", "core.autocrlf", "false");
      git("add", ".");
      git("commit", "-m", "fixture");
      const source = git("rev-parse", "HEAD");
      const out = join(
        dir,
        "node_modules",
        ".cache",
        "immutable-delete-bundle.cjs"
      );
      if (mode === "dirty") writeFileSync(join(dir, "dirty"), "changes");
      if (mode === "tracked") {
        mkdirSync(join(dir, "node_modules", ".cache"));
        writeFileSync(out, "previous artifact");
      }
      const result = spawnSync(process.execPath, [join(dir, builder)], {
        cwd: dir,
        env: { ...env, MUTATION: mode },
        encoding: "utf8",
        timeout: 15_000
      });
      if (result.error) throw result.error;
      if (mode === "clean") {
        expect(result.status, result.stderr).toBe(0);
        const built = spawnSync(process.execPath, [out], { encoding: "utf8" });
        expect(built.status, built.stderr).toBe(0);
        expect(built.stdout.trim()).toBe(source);
      } else {
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          mode === "head" ? "checkout changed" : "clean source checkout"
        );
        if (mode === "tracked")
          expect(readFileSync(out, "utf8")).toBe("previous artifact");
        else expect(() => readFileSync(out)).toThrow(/ENOENT/u);
      }
    }
  );
});
