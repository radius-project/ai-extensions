import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mock } from "node:test";
import type { joinSession as sdkJoinSession } from "@github/copilot-sdk/extension";
import type { SelectedGhExecutor } from "../../../src/gh.js";
import { successfulSelectedGhExecutor } from "../../support/server/selected-gh.js";

type SessionOptions = NonNullable<Parameters<typeof sdkJoinSession>[0]>;
type Tool = NonNullable<SessionOptions["tools"]>[number];

let displayLogin = "octocat";
let sends = 0;
let reads = 0;
let completedHolds = 0;
const mode = process.argv[2];
const deleteRunId = 99;
let checkAdmission: (() => Promise<void>) | undefined;

async function holdAcrossShutdown() {
  process.emit("SIGTERM");
  assert.equal(process.listenerCount("SIGTERM"), 1);
  assert.equal(process.listenerCount("SIGINT"), 1);
  process.emit("SIGTERM");
  assert.ok(checkAdmission);
  await checkAdmission();
  // An early exit runs before this I/O turn and cannot report settlement.
  await new Promise<void>((resolve) => setImmediate(resolve));
  completedHolds++;
}

export const getGitHubIdentity = async () => ({ displayLogin });
export const redactGhCredentials = (value: string) => value;

export function createProductionGitHubAccountContext() {
  const run: SelectedGhExecutor["run"] = async (args) => {
    if (args.includes("POST")) {
      sends++;
      assert.ok(
        mode === "receipt" || mode === "lost-receipt",
        "Unexpected send"
      );
      await holdAcrossShutdown();
      if (mode === "lost-receipt")
        throw new Error("The offline sender lost its response.");
      return {
        code: 0,
        stdout: `HTTP/2 200\n\n${JSON.stringify({ workflow_run_id: deleteRunId })}`,
        stderr: ""
      };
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
    if (
      mode === "reconcile" &&
      endpoint.endsWith(`/actions/runs/${deleteRunId}`)
    )
      await holdAcrossShutdown();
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
  const reconcile = tool("delete_reconcile");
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
    checkAdmission = async () => {
      await assert.rejects(async () => invoke(status), {
        message: "Qualification shutdown is not accepting new tool calls."
      });
    };
    if (mode === "receipt" || mode === "lost-receipt") {
      const result = await invoke(deletion, args);
      if (mode === "receipt")
        assert.partialDeepStrictEqual(result, {
          kind: "accepted",
          runId: deleteRunId
        });
      else assert.partialDeepStrictEqual(result, { kind: "uncertain" });
      assert.equal(sends, 1);
      assert.equal(completedHolds, 1);
      writeSync(1, "hosted send drained\n");
      return;
    }
    if (mode === "reconcile") {
      try {
        await invoke(reconcile, { runId: deleteRunId });
      } catch (error) {
        assert.match(String(error), /runtime has shut down/u);
        assert.equal(sends, 0);
        assert.equal(completedHolds, 1);
        writeSync(1, "hosted reconciliation drained\n");
        return;
      }
      assert.fail("Reconciliation must refuse settlement during shutdown.");
    }
    if (mode === "reconcile-after-restart") {
      assert.partialDeepStrictEqual(
        await invoke(reconcile, { runId: deleteRunId }),
        { settled: true }
      );
      assert.equal(sends, 0);
      process.emit("SIGTERM");
      return;
    }
    if (mode === "stuck-approval") {
      await invoke(deletion, args);
      assert.fail("A stuck approval must not succeed.");
    }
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
        if (mode === "stuck-approval") {
          mock.timers.enable({ apis: ["setTimeout"] });
          process.emit("SIGTERM");
          mock.timers.tick(30_000);
          assert.fail("Shutdown must exit nonzero at its deadline.");
        }
        return mode === "receipt" || mode === "lost-receipt" ?
            { action: "accept", content: { approve: true } }
          : { action: "decline" };
      }
    }
  };
}
