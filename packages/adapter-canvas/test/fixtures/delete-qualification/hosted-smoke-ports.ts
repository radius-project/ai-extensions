import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { joinSession as sdkJoinSession } from "@github/copilot-sdk/extension";
import type { SelectedGhExecutor } from "../../../src/gh.js";
import { successfulSelectedGhExecutor } from "../../support/server/selected-gh.js";

type SessionOptions = NonNullable<Parameters<typeof sdkJoinSession>[0]>;
type Tool = NonNullable<SessionOptions["tools"]>[number];

let displayLogin = "octocat";
let sends = 0;
let reads = 0;

export const getGitHubIdentity = async () => ({ displayLogin });
export const redactGhCredentials = (value: string) => value;

export function createProductionGitHubAccountContext() {
  const run: SelectedGhExecutor["run"] = async (args) => {
    if (args.includes("POST")) {
      sends++;
      throw new Error("The hosted smoke test never sends a delete.");
    }
    reads++;
    const fixture: {
      responses: Record<string, string>;
      progress: Record<string, unknown>;
    } = JSON.parse(
      await readFile(new URL("github.json", import.meta.url), "utf8")
    );
    const [command, endpoint, ...options] = args;
    if (command === "run" && endpoint === "download") {
      const directory = options[options.indexOf("--dir") + 1];
      assert.ok(directory);
      await writeFile(
        join(directory, "deploy-progress.json"),
        JSON.stringify(fixture.progress)
      );
      return { code: 0, stdout: "", stderr: "" };
    }
    assert.equal(command, "api");
    const manifest =
      /^\/repos\/[\w.-]+\/[\w.-]+\/contents\/((?:[\w.-]+\/)*action\.yml)\?ref=([a-f0-9]{40})$/u.exec(
        endpoint
      );
    if (manifest) {
      const body = "runs:\n  using: node24\n  main: index.js";
      return {
        code: 0,
        stdout: JSON.stringify({
          path: manifest[1],
          sha: manifest[2],
          type: "file",
          encoding: "base64",
          size: Buffer.byteLength(body),
          content: Buffer.from(body).toString("base64")
        }),
        stderr: ""
      };
    }
    assert.ok(
      Object.hasOwn(fixture.responses, endpoint),
      `Unexpected read: ${endpoint}`
    );
    const body = fixture.responses[endpoint];
    return {
      code: 0,
      stdout: options.includes("--include") ? `HTTP/2 200\n\n${body}` : body,
      stderr: ""
    };
  };
  return {
    coordinator: {
      async createReadOnlyExecutor(login: string) {
        assert.equal(login, "octocat");
        return successfulSelectedGhExecutor({ login, run });
      }
    }
  };
}

export async function joinSession({ tools }: SessionOptions) {
  assert.ok(tools);
  const tool = (suffix: string): Tool => {
    const name = `radius_qualify_azure_application_${suffix}`;
    const match = tools.find((entry) => entry.name === name);
    assert.ok(match, `Missing tool: ${name}`);
    return match;
  };
  assert.equal(tools.length, 4);
  const deletion = tool("delete");
  const status = tool("delete_status");
  tool("force_result");
  tool("delete_reconcile");
  let prompts = 0;
  setImmediate(async () => {
    const invoke = (entry: Tool, args?: unknown) => {
      assert.ok(entry.handler);
      return entry.handler(args, {
        sessionId: "fixture",
        toolCallId: entry.name,
        toolName: entry.name,
        arguments: args,
        signal: new AbortController().signal
      });
    };
    const fixture: { progress: { runId: number } } = JSON.parse(
      await readFile(new URL("github.json", import.meta.url), "utf8")
    );
    const args = {
      deploymentId: "42",
      runUrl: `https://github.com/octo/todo/actions/runs/${fixture.progress.runId}`,
      runAttempt: 1,
      force: false
    };
    displayLogin = "wrong-login";
    await assert.rejects(
      async () => invoke(deletion, args),
      /selected GitHub login does not match/u
    );
    assert.equal(reads, 0);
    assert.equal(prompts, 0);
    displayLogin = "octocat";
    assert.deepEqual(await invoke(deletion, args), {
      kind: "refused",
      stage: "native-approval",
      phase: "delete",
      reason: "declined",
      error:
        "The delete was declined in the native approval prompt. No delete was dispatched."
    });
    assert.equal(await invoke(status), null);
    assert.equal(prompts, 1);
    assert.equal(sends, 0);
    assert.equal(process.listenerCount("SIGTERM"), 1);
    process.stdout.write("hosted smoke passed\n", () => {
      if (process.platform === "win32") process.emit("SIGTERM");
      else process.kill(process.pid, "SIGTERM");
    });
  });
  return {
    capabilities: { ui: { elicitation: true } },
    ui: {
      async elicitation({ message }: { message: string }) {
        assert.match(message, /^Approve application deletion\?\n/u);
        prompts++;
        return { action: "decline" };
      }
    }
  };
}
