import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { parse } from "yaml";
import { expect, it, vi } from "vitest";
import {
  createApprovalProbe,
  executeNoopDispatch,
  type Preview
} from "../fixtures/delete-qualification/approval.js";
import { buildHostedDeleteQualification } from "../fixtures/delete-qualification/build-hosted.js";

const preview: Preview = {
  accountId: 12,
  repositoryId: 13,
  login: "operator",
  target: { repo: "fixture/demo", environment: "preview", application: "app" },
  identity: {
    deploymentId: "3",
    runId: 4,
    runAttempt: 2,
    runUrl: "https://github.com/fixture/demo/actions/runs/4",
    provider: "azure"
  },
  workflow: {
    ref: "radius-delete-workflows-test",
    commit: "a".repeat(40),
    id: 5
  }
};
const accept = { action: "accept", content: { approve: true } } as const;
const evidence = { ...preview, correlationId: "dep-one" };
type Execute = Parameters<typeof createApprovalProbe>[0]["execute"];

it("loads only the qualification tools in a disposable workspace and rejects invalid requests", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "radius-delete-hosted-"));
  try {
    const extension = join(
      workspace,
      ".github",
      "extensions",
      "radius-delete-qualification"
    );
    await mkdir(extension, { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: workspace });
    execFileSync(
      "git",
      ["remote", "add", "origin", "https://github.com/fixture/demo.git"],
      { cwd: workspace }
    );
    await writeFile(
      join(extension, "target.json"),
      JSON.stringify({
        ...preview.target,
        login: preview.login
      })
    );
    const outfile = join(extension, "extension.mjs");
    await buildHostedDeleteQualification(outfile, "a".repeat(40), [
      {
        name: "host-sdk",
        setup(builder) {
          builder.onResolve(
            { filter: /^@github\/copilot-sdk\/extension$/ },
            (args) => ({
              path: args.path,
              namespace: "mock-sdk"
            })
          );
          builder.onLoad({ filter: /.*/, namespace: "mock-sdk" }, () => ({
            contents: `
              import assert from "node:assert/strict";
              export async function joinSession({ tools, canvases }) {
                assert.equal(canvases, undefined);
                assert.deepEqual(tools.map(({ name }) => name), [
                  "radius_qualify_azure_application_delete",
                  "radius_qualify_azure_application_delete_status",
                  "radius_qualify_azure_application_delete_reconcile"
                ]);
                const invocation = { toolCallId: "test", signal: new AbortController().signal };
                assert.throws(() => tools[0].handler({ force: "true" }, invocation), /explicit force flag/);
                assert.throws(() => tools[2].handler({ runId: "4" }, invocation), /exact GitHub run ID/);
                assert.throws(() => tools[1].handler({}, { toolCallId: "test" }), /cancellation signal/);
                return { capabilities: { ui: { elicitation: false } } };
              }
            `
          }));
        }
      }
    ]);
    execFileSync(process.execPath, [outfile], { cwd: workspace });
    execFileSync(
      "git",
      ["remote", "set-url", "origin", "https://github.com/fixture/other.git"],
      { cwd: workspace }
    );
    const result = spawnSync(process.execPath, [outfile], {
      cwd: workspace,
      encoding: "utf8"
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "origin does not match the qualification repository"
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}, 15_000);

it("shows the binding fields and records the real dispatch boundary with no GitHub I/O", async () => {
  const elicit = vi.fn(async () => accept);
  const probe = createApprovalProbe({
    now: () => 0,
    elicit,
    execute: (target, verify, current) =>
      executeNoopDispatch(target, verify, current, () => "one")
  });
  await expect(probe(preview, "call-one")).resolves.toEqual({
    kind: "recorded",
    recordedDispatches: 1,
    correlationId: "dep-one"
  });
  expect(elicit).toHaveBeenCalledWith(
    expect.objectContaining({
      message: expect.stringContaining(
        `Tag: ${preview.workflow.ref}; commit: ${preview.workflow.commit}; workflow ID: 5`
      )
    })
  );
  expect(elicit).toHaveBeenCalledOnce();
  expect(elicit).toHaveBeenCalledWith(
    expect.objectContaining({
      message: expect.stringMatching(
        /operator \(12\)[\s\S]*fixture\/demo[\s\S]*Deployment: 3; run: 4; attempt: 2/u
      )
    })
  );
});

it.each([
  [{ action: "decline" }, "decline"],
  [{ action: "cancel" }, "cancel"],
  [{ action: "accept", content: { approve: false } }, "not-approved"]
] as const)("does not execute for %j", async (response, kind) => {
  const execute = vi.fn<Execute>();
  const probe = createApprovalProbe({
    now: () => 0,
    elicit: async () => response,
    execute
  });
  await expect(probe(preview, "call")).resolves.toEqual({
    kind,
    recordedDispatches: 0
  });
  expect(execute).not.toHaveBeenCalled();
});

it("never executes on an unsupported or failed prompt", async () => {
  const execute = vi.fn<Execute>();
  const ports = { now: () => 0, execute };
  await expect(
    createApprovalProbe(ports)(preview, "call")
  ).resolves.toMatchObject({ kind: "unsupported" });
  const error = new Error("host interaction failed");
  await expect(
    createApprovalProbe({
      ...ports,
      elicit: async () => {
        throw error;
      }
    })(preview, "call")
  ).rejects.toBe(error);
  expect(execute).not.toHaveBeenCalled();
});

it.each([59_999, 60_000, 60_001, -1, Number.NaN])(
  "consumes approval only once and only within the fixture window at age %s",
  async (age) => {
    let now = 0;
    const valid = age === 59_999;
    const probe = createApprovalProbe({
      now: () => now,
      elicit: async () => accept,
      async execute(_target, verify) {
        now = age;
        expect(await verify(evidence)).toBe(valid);
        expect(await verify({ ...evidence, correlationId: "dep-replay" })).toBe(
          false
        );
        return valid ? evidence.correlationId : undefined;
      }
    });
    await expect(probe(preview, "call")).resolves.toMatchObject({
      recordedDispatches: Number(valid)
    });
  }
);

it.each([
  { ...evidence, accountId: 13 },
  { ...evidence, identity: { ...evidence.identity, runAttempt: 3 } },
  { ...evidence, workflow: { ...evidence.workflow, commit: "b".repeat(40) } }
])("refuses changed authority %j", async (changed) => {
  const probe = createApprovalProbe({
    now: () => 0,
    elicit: async () => accept,
    async execute(_target, verify) {
      expect(await verify(changed)).toBe(false);
      return undefined;
    }
  });
  await expect(probe(preview, "call")).resolves.toMatchObject({
    recordedDispatches: 0
  });
});

it("rejects a superseded prompt response and an aborted invocation", async () => {
  let finish: (result: typeof accept) => void = () => {
    throw new Error("The test prompt was not started.");
  };
  const pending = new Promise<typeof accept>((resolve) => {
    finish = resolve;
  });
  const execute = vi.fn<Execute>();
  const elicit = vi
    .fn()
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce({ action: "cancel" });
  const probe = createApprovalProbe({ now: () => 0, elicit, execute });
  const first = probe(preview, "call");
  await probe(preview, "call");
  finish(accept);
  await expect(first).resolves.toMatchObject({ kind: "stale" });
  await expect(
    probe(preview, "cancelled", AbortSignal.abort())
  ).resolves.toMatchObject({ kind: "cancelled" });
  expect(execute).not.toHaveBeenCalled();
});

it("refuses to report a simulated transport call without matching approval", async () => {
  const probe = createApprovalProbe({
    now: () => 0,
    elicit: async () => accept,
    execute: async () => "dep-unapproved"
  });
  await expect(probe(preview, "call")).rejects.toThrow(
    "without matching approval"
  );
});

it("starts the standalone bundle and exercises the registered probe with a mock SDK", async () => {
  const output = await build({
    entryPoints: [
      fileURLToPath(
        new URL(
          "../fixtures/delete-qualification/extension.ts",
          import.meta.url
        )
      )
    ],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    plugins: [
      {
        name: "mock-extension-sdk",
        setup(builder) {
          builder.onResolve(
            { filter: /^@github\/copilot-sdk\/extension$/ },
            (args) => ({
              path: args.path,
              namespace: "mock-sdk"
            })
          );
          builder.onLoad({ filter: /.*/, namespace: "mock-sdk" }, () => ({
            contents: `
            export async function joinSession({ tools }) {
              if (tools.length !== 1 || tools[0].name !== "radius_qualify_delete_approval_noop")
                throw new Error("Unexpected tool registration");
              const capabilities = { ui: { elicitation: false } };
              setImmediate(async () => {
                const run = async () => tools[0].handler(undefined, { toolCallId: "fixture" });
                const unsupported = await run();
                capabilities.ui.elicitation = true;
                const approved = await run();
                console.log(JSON.stringify([unsupported, approved]));
              });
              return { capabilities, ui: { elicitation: async () => ({
                action: "accept", content: { approve: true }
              }) } };
            }`
          }));
        }
      }
    ]
  });
  const stdout = execFileSync(process.execPath, ["--input-type=module"], {
    input: output.outputFiles[0].text,
    encoding: "utf8",
    timeout: 4_000
  });
  expect(JSON.parse(stdout)).toEqual([
    { kind: "unsupported", recordedDispatches: 0 },
    {
      kind: "recorded",
      recordedDispatches: 1,
      correlationId: expect.stringMatching(/^dep-/u)
    }
  ]);
});

it("mirrors the approved dispatch path without credentials or write permissions", async () => {
  const load = async (path: string) =>
    parse(
      await readFile(new URL(`../../../../${path}`, import.meta.url), "utf8")
    );
  const folder = "scripts/fixtures/delete-qualification/workflows";
  const [production, productionReusable, probe, reusable] = await Promise.all([
    load(".github/extension/delete-application.yml"),
    load(".github/extension/delete-azure.yml"),
    load(`${folder}/qualify-application-delete.yml`),
    load(`${folder}/qualify-application-delete-reusable.yml`)
  ]);
  expect(probe["run-name"]).toBe(production["run-name"]);
  const { approved_force_proof: forceProof, ...nonForceInputs } =
    production.on.workflow_dispatch.inputs;
  expect(forceProof).toBeDefined();
  expect(Object.keys(probe.on.workflow_dispatch.inputs).sort()).toEqual(
    Object.keys(nonForceInputs).sort()
  );
  expect(production.jobs.azure.uses).toBe(
    "./.github/workflows/delete-azure.yml"
  );
  expect(probe.jobs.azure.uses).toBe(
    "./.github/workflows/qualify-application-delete-reusable.yml"
  );
  expect(probe.jobs.azure.needs).toBe(production.jobs.azure.needs);
  for (const key of ["deployment_id", "run_id", "run_attempt", "provider"]) {
    for (const workflow of [production, probe]) {
      expect(workflow.jobs.detect.if).toContain(`inputs.approved_${key} == ''`);
    }
  }
  expect(production.jobs.azure.if).toContain(
    "needs.detect.result == 'skipped'"
  );
  expect(probe.jobs.azure.if).toContain("needs.detect.result == 'skipped'");
  expect(productionReusable.jobs.delete.environment).toBeDefined();
  expect(probe.jobs.detect.environment).toBe("radius-delete-qualification");
  expect(reusable.jobs.delete.environment).toBe(probe.jobs.detect.environment);
  expect(probe.permissions).toEqual({});
  expect(reusable.permissions).toEqual({});
  expect(probe.jobs.azure.secrets).toBeUndefined();
});
